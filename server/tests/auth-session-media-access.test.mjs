// 第二十阶段 P1：会话绑定媒体凭证与撤销机制验收测试
//
// 运行：node --test server/tests/auth-session-media-access.test.mjs
//
// 覆盖：
// - 注册/登录签发带随机 sid 的服务端会话（auth_sessions），JWT 不暴露到媒体 URL；
// - 媒体签名绑定 filename + familyId + userId + sessionId + expires，缺少/非法 sid 拒绝签发；
// - 退出登录撤销当前会话：旧令牌 401、旧媒体链接立即 401（media-session-revoked），
//   不再依赖 Cache-Control: no-store，也不再受 1 小时 TTL 能力凭证窗口限制；
// - 多设备会话独立撤销；会话过期/不存在 -> 401（media-session-invalid）；登录后旧会话不自动恢复；
// - 成员被移除后旧链接 403；正常媒体播放/下载保持 200；
// - 数据库仅保存 sha256(sid)，不保存 sid 明文；
// - 登录/退出登录落盘失败时事务回滚（不留下半完成会话状态，撤销失败返回 503）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import express from 'express'
import bcrypt from 'bcryptjs'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import { createAuthRouter } from '../src/routes/auth.js'
import { createUploadRouter } from '../src/routes/upload.js'
import { signMediaPath, authorizeMediaAccess } from '../src/services/mediaAccess.js'
import { hashSessionId } from '../src/services/authSessions.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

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

function decodeToken(token) {
  return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))
}

async function setup(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-session-media-'))
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })
  const db = await createMemoryDatabase()
  const saveState = options.saveState || { fail: false, calls: 0 }
  const persistenceOptions = {
    save() {
      saveState.calls += 1
      if (saveState.fail) throw new Error('ENOSPC: simulated persistence failure')
    }
  }

  if (options.seedUser) {
    const hash = await bcrypt.hash(options.seedUser.password, 4)
    db.run(
      'INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)',
      [options.seedUser.username, options.seedUser.username, hash, 'member']
    )
    const user = all(db, 'SELECT * FROM users WHERE username = ?', [options.seedUser.username])[0]
    db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', ?)", [user.id])
    db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, ?, 'owner')", [user.id])
  } else {
    db.run(
      "INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active) VALUES ('SESSINV1', NULL, 100, 0, NULL, 1)"
    )
  }

  const app = express()
  app.use(express.json())
  app.use('/api/auth', createAuthRouter({
    getDatabase: async () => db,
    persistenceOptions,
    limiterOptions: { ipMaxFails: 1000, maxEntries: 1000 }
  }))
  app.use('/api/upload', createUploadRouter({
    getDatabase: async () => db,
    getUploadDir: () => uploadDir,
    getBackupDir: () => backupDir,
    persistenceOptions
  }))
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, message: err.message || 'error' })
  })

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const base = `http://127.0.0.1:${server.address().port}`

  async function register(prefix = 'user') {
    const username = `${prefix}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 20)
    const res = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        displayName: username,
        password: 'session-pass-123',
        invitationCode: compositeInviteCode(options)
      })
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    return { token: body.token, user: body.user, family: body.family, username }
  }

  async function login(username, password) {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    })
    const body = await res.json()
    return { status: res.status, body }
  }

  async function upload(token) {
    const form = new FormData()
    form.append('image', new Blob([PNG], { type: 'image/png' }), 'session.png')
    const res = await fetch(`${base}/api/upload/image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token },
      body: form
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    return body.data
  }

  async function logout(token) {
    const res = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
    })
    let body = null
    try { body = await res.json() } catch { /* ignore */ }
    return { status: res.status, body }
  }

  async function me(token) {
    return fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })
  }

  return {
    root,
    db,
    base,
    saveState,
    register,
    login,
    upload,
    logout,
    me,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(resolve)
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
  }
}

function compositeInviteCode(options) {
  return options.inviteCodeOverride || 'SESSINV1'
}

test('注册签发会话：媒体 URL 仅含随机 sid（不含 JWT），签名绑定会话且正常访问 200', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('norm')
    const payload = decodeToken(user.token)
    assert.match(payload.sid, /^[a-f0-9]{64}$/, 'JWT 必须携带随机会话 id')
    assert.equal(user.token.includes(payload.sid), false, 'sid 不应作为 JWT 字符串子串出现')

    const photo = await ctx.upload(user.token)
    const parsed = new URL(photo.url, 'http://localhost')
    assert.equal(parsed.searchParams.get('f'), String(user.family.id))
    assert.equal(parsed.searchParams.get('u'), String(user.user.id))
    assert.equal(parsed.searchParams.get('sid'), payload.sid)
    assert.ok(Number(parsed.searchParams.get('e')) > Date.now())
    assert.ok(parsed.searchParams.get('s'))
    assert.equal(photo.url.includes(user.token), false, '媒体 URL 绝不能包含完整 JWT')
    const jwtParts = user.token.split('.')
    assert.equal(photo.url.includes(jwtParts[1]), false, '媒体 URL 绝不能包含 JWT 载荷')
    assert.equal(photo.url.includes(jwtParts[2]), false, '媒体 URL 绝不能包含 JWT 签名')

    const dl = await fetch(`${ctx.base}${photo.url}`)
    assert.equal(dl.status, 200)
    assert.equal(dl.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), PNG)

    const signed = await fetch(`${ctx.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
      headers: { Authorization: `Bearer ${user.token}` }
    })
    const signedBody = await signed.json()
    assert.equal(signed.status, 200)
    assert.equal(new URL(signedBody.urls[photo.filename], 'http://localhost').searchParams.get('sid'), payload.sid)

    // 数据库只保存 sha256(sid)，不保存 sid 明文
    const rows = all(ctx.db, 'SELECT id, user_id, revoked_at FROM auth_sessions')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, hashSessionId(payload.sid))
    assert.notEqual(rows[0].id, payload.sid)
    assert.equal(rows[0].revoked_at, null)

    // 缺少 sessionId 无法签发（fail-closed）
    assert.throws(
      () => signMediaPath(photo.filename, { familyId: user.family.id, userId: user.user.id }),
      /requires filename, familyId, userId and sessionId/
    )
  } finally {
    await ctx.close()
  }
})

test('退出登录撤销会话：旧令牌 401、旧媒体链接立即 401（不再受 1 小时 TTL 能力窗口保护）', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('logout')
    const photo = await ctx.upload(user.token)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)

    const out = await ctx.logout(user.token)
    assert.equal(out.status, 200)
    assert.equal(out.body.success, true)
    assert.equal(out.body.revoked, true)

    // 旧 JWT 也立即失效（会话校验）
    assert.equal((await ctx.me(user.token)).status, 401)

    // 旧媒体链接：有效签名 + membership 仍在，但会话已撤销 -> 401
    const old = await fetch(`${ctx.base}${photo.url}`)
    assert.equal(old.status, 401, '退出登录后旧媒体链接必须立即失效')
    assert.equal(old.headers.get('cache-control'), 'private, no-store')
    const body = await old.json()
    assert.equal(body.success, false)
    assert.equal(body.reason, 'media-session-revoked')

    // 幂等：再次退出返回 success/revoked=false，链接仍不可访问
    const again = await ctx.logout(user.token)
    assert.equal(again.status, 200)
    assert.equal(again.body.revoked, false)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 401)

    // 数据库记录保留撤销时间与原因（不删除审计痕迹）
    const rows = all(ctx.db, 'SELECT revoked_at, revoke_reason FROM auth_sessions')
    assert.equal(rows.length, 1)
    assert.ok(rows[0].revoked_at)
    assert.equal(rows[0].revoke_reason, 'logout')
  } finally {
    await ctx.close()
  }
})

test('会话失效与多设备独立：重新登录不恢复旧链接；撤销当前会话不影响其他设备会话；过期/不存在 401', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('multi')
    const sid1 = decodeToken(user.token).sid
    const photo = await ctx.upload(user.token)

    const second = await ctx.login(user.username, 'session-pass-123')
    assert.equal(second.status, 200)
    const sid2 = decodeToken(second.body.token).sid
    assert.notEqual(sid1, sid2, '每次登录应创建独立会话')
    const token2 = second.body.token

    // 第二个会话可正常获取同一媒体，但 URL 绑定自己的 sid
    const sign2 = await fetch(`${ctx.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
      headers: { Authorization: `Bearer ${token2}` }
    })
    const url2 = (await sign2.json()).urls[photo.filename]
    assert.equal(new URL(url2, 'http://localhost').searchParams.get('sid'), sid2)
    assert.equal((await fetch(`${ctx.base}${url2}`)).status, 200)

    // 撤销会话 1：URL1 立即 401；URL2 仍 200，token2 仍有效
    assert.equal((await ctx.logout(user.token)).body.revoked, true)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 401)
    assert.equal((await fetch(`${ctx.base}${url2}`)).status, 200)
    assert.equal((await ctx.me(token2)).status, 200)

    // 再次登录得到新会话，旧会话链接不会恢复
    const third = await ctx.login(user.username, 'session-pass-123')
    const token3 = third.body.token
    const sid3 = decodeToken(token3).sid
    assert.notEqual(sid3, sid1)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 401)
    const sign3 = await fetch(`${ctx.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
      headers: { Authorization: `Bearer ${token3}` }
    })
    const url3 = (await sign3.json()).urls[photo.filename]
    assert.equal((await fetch(`${ctx.base}${url3}`)).status, 200)

    // 会话 2 过期：媒体链接 401 media-session-invalid，API 401
    ctx.db.run('UPDATE auth_sessions SET expires_at = ? WHERE id = ?', [Date.now() - 1000, hashSessionId(sid2)])
    const expired = await fetch(`${ctx.base}${url2}`)
    assert.equal(expired.status, 401)
    assert.equal((await expired.json()).reason, 'media-session-invalid')
    assert.equal((await ctx.me(token2)).status, 401)

    // 签名格式合法但会话不存在 -> 401；篡改 sid -> 验签失败 403
    const ghostSid = 'f'.repeat(64)
    const ghost = signMediaPath(photo.filename, {
      familyId: user.family.id,
      userId: user.user.id,
      sessionId: ghostSid
    })
    const ghostRes = await fetch(`${ctx.base}${ghost}`)
    assert.equal(ghostRes.status, 401)
    assert.equal((await ghostRes.json()).reason, 'media-session-invalid')

    const tampered = new URL(`${ctx.base}${photo.url}`)
    tampered.searchParams.set('sid', sid3)
    const tamperedRes = await fetch(tampered)
    assert.equal(tamperedRes.status, 403)
    assert.equal((await tamperedRes.json()).reason, 'media-link-invalid')

    // 旧式无 sid 链接（即使移除 sid 保留原签名）验签失败
    const legacy = new URL(`${ctx.base}${photo.url}`)
    legacy.searchParams.delete('sid')
    assert.equal((await fetch(legacy)).status, 403)

    // 旧令牌 / 无令牌调用撤销接口：不泄露会话信息，安全返回
    const noToken = await fetch(`${ctx.base}/api/auth/logout`, { method: 'POST' })
    assert.equal(noToken.status, 200)
    assert.equal((await noToken.json()).revoked, false)
  } finally {
    await ctx.close()
  }
})

test('成员被移除：有效会话下旧媒体链接立即 403 membership-required；恢复成员后恢复可读', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('member')
    const photo = await ctx.upload(user.token)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)

    ctx.db.run('DELETE FROM family_memberships WHERE user_id = ?', [user.user.id])
    const removed = await fetch(`${ctx.base}${photo.url}`)
    assert.equal(removed.status, 403)
    assert.equal(removed.headers.get('cache-control'), 'private, no-store')
    assert.equal((await removed.json()).reason, 'media-family-membership-required')

    // 会话本身仍有效（/me 可返回用户但家庭为空），媒体访问因实时 membership 被拒
    assert.equal((await ctx.me(user.token)).status, 200)

    ctx.db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (?, ?, 'member')", [user.family.id, user.user.id])
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)
  } finally {
    await ctx.close()
  }
})

test('authorizeMediaAccess 纯函数校验：会话撤销/过期/用户不匹配/会话不存在均返回 401', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('unit')
    const photo = await ctx.upload(user.token)
    const sid = decodeToken(user.token).sid
    const parsed = new URL(photo.url, 'http://localhost')
    const params = {
      filename: photo.filename,
      familyId: parsed.searchParams.get('f'),
      userId: parsed.searchParams.get('u'),
      sessionId: parsed.searchParams.get('sid'),
      expires: parsed.searchParams.get('e'),
      signature: parsed.searchParams.get('s')
    }
    assert.equal(authorizeMediaAccess(ctx.db, params).ok, true)

    // 会话过期（数据库 expires_at 已过）-> 401 media-session-invalid
    ctx.db.run('UPDATE auth_sessions SET expires_at = ? WHERE id = ?', [Date.now() - 1000, hashSessionId(sid)])
    const expiredSession = authorizeMediaAccess(ctx.db, params)
    assert.equal(expiredSession.status, 401)
    assert.equal(expiredSession.reason, 'media-session-invalid')
    ctx.db.run('UPDATE auth_sessions SET expires_at = ? WHERE id = ?', [Date.now() + 60000, hashSessionId(sid)])

    // 会话属于用户 1，但签名 URL 绑定用户 2 -> 会话与 userId 不匹配，返回 401 invalid
    ctx.db.run(
      "INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'other_user', 'other', 'x', 'member')"
    )
    const mismatchUrl = signMediaPath(photo.filename, {
      familyId: user.family.id,
      userId: 2,
      sessionId: sid
    })
    const mismatchParsed = new URL(mismatchUrl, 'http://localhost')
    const mismatch = authorizeMediaAccess(ctx.db, {
      filename: photo.filename,
      familyId: mismatchParsed.searchParams.get('f'),
      userId: mismatchParsed.searchParams.get('u'),
      sessionId: mismatchParsed.searchParams.get('sid'),
      expires: mismatchParsed.searchParams.get('e'),
      signature: mismatchParsed.searchParams.get('s')
    })
    assert.equal(mismatch.status, 401)
    assert.equal(mismatch.reason, 'media-session-invalid')

    ctx.db.run('UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ? WHERE id = ?', [
      new Date().toISOString(),
      'logout',
      hashSessionId(sid)
    ])
    const revoked = authorizeMediaAccess(ctx.db, params)
    assert.equal(revoked.status, 401)
    assert.equal(revoked.reason, 'media-session-revoked')
  } finally {
    await ctx.close()
  }
})

test('持久化故障注入：登录写盘失败回滚不留下会话；退出登录撤销写盘失败返回 503 且会话保持有效，重试成功', async () => {
  const saveState = { fail: false, calls: 0 }
  const ctx = await setup({
    seedUser: { username: 'persist_user', password: 'persist-pass-123' },
    saveState
  })
  try {
    // 登录写盘失败：会话与 last_login_at 一起回滚，不产生不可撤销的“半登录”会话
    saveState.fail = true
    const failedLogin = await ctx.login('persist_user', 'persist-pass-123')
    assert.equal(failedLogin.status, 503)
    assert.equal(failedLogin.body.reason, 'persistence-failed')
    assert.equal(all(ctx.db, 'SELECT COUNT(*) AS c FROM auth_sessions')[0].c, 0)
    assert.equal(all(ctx.db, "SELECT last_login_at FROM users WHERE username = 'persist_user'")[0].last_login_at, null)
    saveState.fail = false

    const login = await ctx.login('persist_user', 'persist-pass-123')
    assert.equal(login.status, 200)
    const token = login.body.token
    const sid = decodeToken(token).sid
    assert.equal(all(ctx.db, 'SELECT COUNT(*) AS c FROM auth_sessions')[0].c, 1)

    // 通过 /api/upload/sign 取得绑定会话的媒体 URL（需要先上传一份媒体）
    const photo = await ctx.upload(token)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)

    // 退出登录撤销写盘失败：503 + 内存回滚（revoked_at 仍为 NULL），旧链接仍可访问（诚实暴露失败）
    saveState.fail = true
    const failLogout = await ctx.logout(token)
    assert.equal(failLogout.status, 503)
    assert.equal(failLogout.body.reason, 'persistence-failed')
    assert.equal(all(ctx.db, 'SELECT revoked_at FROM auth_sessions WHERE id = ?', [hashSessionId(sid)])[0].revoked_at, null)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)
    saveState.fail = false

    // 修复落盘后重试撤销成功，旧链接立即 401
    const retry = await ctx.logout(token)
    assert.equal(retry.status, 200)
    assert.equal(retry.body.revoked, true)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 401)
    assert.ok(all(ctx.db, 'SELECT revoked_at FROM auth_sessions WHERE id = ?', [hashSessionId(sid)])[0].revoked_at)
  } finally {
    await ctx.close()
  }
})
