// 第七轮 P1-3：认证路由持久化事务与故障注入验收测试
//
// 运行：cd server && node --test tests/auth-persistence.test.mjs
//
// 覆盖：
// - 注册：用户、邀请码消耗、默认家庭在同一个事务内创建，只触发一次落盘；
// - 注册写盘失败：503 persistence-failed + 内存回滚，不出现「邀请码已消耗但无用户/家庭」；
// - 注册中途 SQL 失败：完整回滚，不产生半完成数据；
// - 登录：last_login_at 更新走持久化边界；写盘失败回滚时间戳并明确 503，重试成功；
// - 生成邀请码：写盘失败回滚，不留下未落盘记录。
//
// 所有测试使用内存 SQLite 与故障注入 save 驱动，不触碰任何生产数据。

import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests,
  getPersistenceState
} from '../src/models/database.js'
import { getJwtSecret } from '../src/config/env.js'
import { createAuthSession } from '../src/services/authSessions.js'
import { createAuthRouter } from '../src/routes/auth.js'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function all(db, sql, params = []) {
  const stmt = db.prepare(sql)
  const rows = []
  try {
    stmt.bind(params)
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

function mountAuth(db, persistenceOptions) {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', createAuthRouter({
    getDatabase: async () => db,
    persistenceOptions
  }))
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, message: err.message })
  })
  return app
}

async function withServer(app, fn) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

async function seedInvitation(db, code = 'INVITE01', maxUses = 1) {
  db.run(
    'INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active) VALUES (?, NULL, ?, 0, NULL, 1)',
    [code, maxUses]
  )
  return code
}

async function seedUser(db, { username = 'alice', password = 'secret123', lastLoginAt = null } = {}) {
  const hash = await bcrypt.hash(password, 4)
  db.run(
    'INSERT INTO users (username, display_name, password_hash, role, last_login_at) VALUES (?, ?, ?, ?, ?)',
    [username, '爱丽丝', hash, 'member', lastLoginAt]
  )
  return all(db, 'SELECT * FROM users WHERE username = ?', [username])[0]
}

async function postJson(base, pathname, body) {
  return fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
}

test('注册成功：用户/邀请码消耗/默认家庭在同一事务内完成，只调用一次落盘', async () => {
  const db = await createMemoryDatabase()
  await seedInvitation(db, 'INVITE01', 2)
  let saveCalls = 0

  await withServer(mountAuth(db, {
    save() { saveCalls += 1 }
  }), async base => {
    const res = await postJson(base, '/api/auth/register', {
      username: 'alice',
      displayName: '爱丽丝',
      password: 'secret123',
      invitationCode: 'invite01'
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.success, true)
    assert.ok(body.token)
    assert.equal(body.user.username, 'alice')
    assert.equal(body.user.role, 'member')
    assert.ok(body.user.familyId > 0)
    assert.equal(body.family.id, body.user.familyId)

    const users = all(db, 'SELECT * FROM users')
    assert.equal(users.length, 1)
    assert.equal(users[0].invitation_code_used, 'INVITE01')
    const codeRow = all(db, 'SELECT * FROM invitation_codes WHERE code = ?', ['INVITE01'])[0]
    assert.equal(codeRow.current_uses, 1)
    assert.equal(codeRow.is_active, 1, 'max_uses=2 时未用尽仍可用')
    const families = all(db, 'SELECT * FROM families')
    assert.equal(families.length, 1)
    assert.equal(families[0].created_by, users[0].id)
    const memberships = all(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [users[0].id])
    assert.equal(memberships.length, 1)
    assert.equal(memberships[0].family_id, families[0].id)
    assert.equal(memberships[0].role, 'owner')
    assert.equal(saveCalls, 1, '注册只能有一次原子落盘，不能分两次 autoSave 留下半完成状态')
  })
})

test('注册写盘失败：返回 503 persistence-failed 并回滚内存，邀请码不消耗、用户/家庭/成员均不创建；修复后重试成功', async () => {
  const db = await createMemoryDatabase()
  await seedInvitation(db, 'INVITE01', 1)
  let failSave = true
  let saveCalls = 0

  await withServer(mountAuth(db, {
    save() {
      saveCalls += 1
      if (failSave) throw new Error('ENOSPC: simulated register persist failure')
    }
  }), async base => {
    const payload = {
      username: 'alice',
      displayName: '爱丽丝',
      password: 'secret123',
      invitationCode: 'INVITE01'
    }
    const failed = await postJson(base, '/api/auth/register', payload)
    assert.equal(failed.status, 503)
    const body = await failed.json()
    assert.equal(body.success, false)
    assert.equal(body.reason, 'persistence-failed')
    assert.equal(body.restored, true)
    assert.equal(body.degraded, false)
    assert.equal(body.token, undefined)
    assert.equal(saveCalls, 1)

    // 写盘失败后内存必须完整回滚：绝不出现邀请码已消耗但用户/家庭未创建
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM users')[0].c, 0)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM families')[0].c, 0)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships')[0].c, 0)
    const codeRow = all(db, 'SELECT * FROM invitation_codes WHERE code = ?', ['INVITE01'])[0]
    assert.equal(codeRow.current_uses, 0)
    assert.equal(codeRow.is_active, 1, '失败的注册不得使邀请码失效')
    assert.equal(getPersistenceState().healthy, false)
    assert.equal(getPersistenceState().degraded, false)

    // 修复落盘后重试：同一个邀请码仍可成功注册，数据完整
    failSave = false
    const retry = await postJson(base, '/api/auth/register', payload)
    assert.equal(retry.status, 200)
    const retryBody = await retry.json()
    assert.equal(retryBody.success, true)
    assert.ok(retryBody.token)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM users')[0].c, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM families')[0].c, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE role = ?', ['owner'])[0].c, 1)
    const consumed = all(db, 'SELECT * FROM invitation_codes WHERE code = ?', ['INVITE01'])[0]
    assert.equal(consumed.current_uses, 1)
    assert.equal(consumed.is_active, 0, '用尽后应停用')
    assert.equal(saveCalls, 2)
  })
})

test('注册事务中途 SQL 失败：完整回滚，不留下用户/邀请码消耗/家庭等半完成数据', async () => {
  const db = await createMemoryDatabase()
  await seedInvitation(db, 'INVITE01', 1)
  let failOnce = true
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'run') {
        return (sql, params) => {
          if (failOnce && String(sql).startsWith('INSERT INTO families')) {
            failOnce = false
            throw new Error('forced failure at default family insert')
          }
          return target.run(sql, params)
        }
      }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  let saveCalls = 0

  await withServer(mountAuth(proxy, {
    save() { saveCalls += 1 }
  }), async base => {
    const res = await postJson(base, '/api/auth/register', {
      username: 'alice',
      displayName: '爱丽丝',
      password: 'secret123',
      invitationCode: 'INVITE01'
    })
    assert.equal(res.status, 500)
    assert.equal((await res.json()).success, false)
    assert.equal(saveCalls, 0, '事务内抛错时不得落盘半完成状态')

    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM users')[0].c, 0)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM families')[0].c, 0)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships')[0].c, 0)
    const codeRow = all(db, 'SELECT * FROM invitation_codes WHERE code = ?', ['INVITE01'])[0]
    assert.equal(codeRow.current_uses, 0)
    assert.equal(codeRow.is_active, 1)

    // 故障解除后同一请求可正常完成（验证内存数据库仍可写且无残留）
    const retry = await postJson(base, '/api/auth/register', {
      username: 'alice',
      displayName: '爱丽丝',
      password: 'secret123',
      invitationCode: 'INVITE01'
    })
    assert.equal(retry.status, 200)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM users')[0].c, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM families')[0].c, 1)
    assert.equal(saveCalls, 1)
  })
})

test('登录成功：last_login_at 更新经持久化边界并落盘一次', async () => {
  const db = await createMemoryDatabase()
  const user = await seedUser(db, { username: 'alice', password: 'secret123' })
  assert.equal(user.last_login_at, null)
  let saveCalls = 0

  await withServer(mountAuth(db, {
    save() { saveCalls += 1 }
  }), async base => {
    const res = await postJson(base, '/api/auth/login', { username: 'alice', password: 'secret123' })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.success, true)
    assert.ok(body.token)
    assert.equal(saveCalls, 1)
    const row = all(db, 'SELECT last_login_at FROM users WHERE id = ?', [user.id])[0]
    assert.ok(row.last_login_at, '登录成功后应持久化 last_login_at')
  })
})

test('登录更新 last_login_at 写盘失败：503 persistence-failed 且时间戳回滚，不出现内存/磁盘不一致；重试成功', async () => {
  const db = await createMemoryDatabase()
  const user = await seedUser(db, { username: 'alice', password: 'secret123' })
  assert.equal(user.last_login_at, null)
  let failSave = true
  let saveCalls = 0

  await withServer(mountAuth(db, {
    save() {
      saveCalls += 1
      if (failSave) throw new Error('EIO: simulated login timestamp persist failure')
    }
  }), async base => {
    const failed = await postJson(base, '/api/auth/login', { username: 'alice', password: 'secret123' })
    assert.equal(failed.status, 503)
    const body = await failed.json()
    assert.equal(body.success, false)
    assert.equal(body.reason, 'persistence-failed')
    assert.equal(body.restored, true)
    assert.equal(body.token, undefined)
    assert.equal(saveCalls, 1)

    // 内存中的 last_login_at 必须回到写前状态，用户数据保持不变
    const rowAfterFail = all(db, 'SELECT username, last_login_at, password_hash FROM users WHERE id = ?', [user.id])[0]
    assert.equal(rowAfterFail.last_login_at, null, '写盘失败的登录不得在内存中留下已更新的时间戳')
    assert.equal(rowAfterFail.username, 'alice')
    assert.equal(rowAfterFail.password_hash, user.password_hash)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM users')[0].c, 1)

    // 修复落盘后重试登录成功
    failSave = false
    const retry = await postJson(base, '/api/auth/login', { username: 'alice', password: 'secret123' })
    assert.equal(retry.status, 200)
    assert.equal((await retry.json()).success, true)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM users')[0].c, 1)
    assert.ok(all(db, 'SELECT last_login_at FROM users WHERE id = ?', [user.id])[0].last_login_at)
    assert.equal(saveCalls, 2)
  })
})

test('生成邀请码写盘失败：回滚不留下未落盘记录；重试成功后仅保留一条', async () => {
  const db = await createMemoryDatabase()
  const user = await seedUser(db, { username: 'alice', password: 'secret123' })
  const sid = 'a'.repeat(64)
  createAuthSession(db, user.id, { sid })
  const token = jwt.sign({ sub: String(user.id), username: 'alice', role: 'member', sid }, getJwtSecret(), {
    algorithm: 'HS256',
    expiresIn: '1h',
    issuer: 'familyvault',
    audience: 'familyvault-api'
  })
  let failSave = true
  let saveCalls = 0

  await withServer(mountAuth(db, {
    save() {
      saveCalls += 1
      if (failSave) throw new Error('ENOSPC: simulated invitation code persist failure')
    }
  }), async base => {
    const call = () => fetch(`${base}/api/auth/invitation-codes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ maxUses: 3, expiresDays: 0 })
    })
    const failed = await call()
    assert.equal(failed.status, 503)
    const body = await failed.json()
    assert.equal(body.success, false)
    assert.equal(body.reason, 'persistence-failed')
    assert.equal(body.restored, true)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM invitation_codes')[0].c, 0, '写盘失败的邀请码必须回滚')
    assert.equal(saveCalls, 1)

    failSave = false
    const retry = await call()
    assert.equal(retry.status, 200)
    const retryBody = await retry.json()
    assert.equal(retryBody.success, true)
    assert.ok(retryBody.code)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM invitation_codes')[0].c, 1)
    assert.equal(saveCalls, 2)
  })
})
