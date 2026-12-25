// 第九阶段任务 3：持久化故障注入验收（磁盘写入/临时文件/rename/数据库备份失败）
//
// 运行：cd server && node --test tests/release-persistence-failure.test.mjs
//
// 覆盖：
// - 磁盘写入失败（writeSync ENOSPC）：HTTP PUT 返回 503（绝不假成功），内存回滚、磁盘正式文件与 .bak 均不变、临时文件清理；
// - 临时文件写入失败（openSync 失败）：同上；
// - rename 失败（新快照 -> 正式数据库）：同上；
// - 数据库备份失败（.bak.tmp 写入失败、.bak 原子轮换失败）：同上；
// - 失败后修复落盘，重试成功并真实更新内存与磁盘；新进程/新 SQL 连接从磁盘读取到一致数据。
//
// 所有文件读写仅在系统临时目录，数据库使用内存 SQLite 或临时文件，绝不触碰生产数据。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import jwt from 'jsonwebtoken'
import initSqlJs from 'sql.js'

import {
  createMemoryDatabase,
  saveSnapshotToFile,
  getPersistenceState,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import { getJwtSecret } from '../src/config/env.js'
import { writeFamilyDataPersisted } from '../src/services/familyData.js'
import { createAuthSession } from '../src/services/authSessions.js'
import { createDataRouter } from '../src/routes/data.js'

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

async function seed() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-A-1', 1)")
  return db
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-release-persist-'))
}

function listTemps(dir) {
  return fs.readdirSync(dir).filter(name => name.includes('.tmp-'))
}

async function readFamilyMembersFromFile(target) {
  const SQL = await initSqlJs()
  const loaded = new SQL.Database(fs.readFileSync(target))
  try {
    const result = loaded.exec("SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")
    assert.equal(result.length, 1)
    return { value: JSON.parse(result[0].values[0][0]), version: result[0].values[0][1] }
  } finally {
    loaded.close()
  }
}

function makeFailingFs(failure) {
  return {
    ...fs,
    openSync(file, ...args) {
      if (failure.open && failure.open(String(file), args)) {
        const error = failure.openError || new Error('simulated temp file open failure')
        error.code = error.code || 'EACCES'
        throw error
      }
      return fs.openSync(file, ...args)
    },
    writeSync(fd, ...args) {
      if (failure.write) {
        const error = failure.writeError || new Error('ENOSPC: no space left on device')
        error.code = error.code || 'ENOSPC'
        throw error
      }
      return fs.writeSync(fd, ...args)
    },
    renameSync(src, dest) {
      if (failure.rename && failure.rename(String(src), String(dest))) {
        const error = failure.renameError || new Error('simulated rename failure')
        error.code = error.code || 'EPERM'
        throw error
      }
      return fs.renameSync(src, dest)
    }
  }
}

async function withHttpDataRoute(db, save, fn) {
  const app = express()
  app.use(express.json())
  app.use('/api/data', createDataRouter({
    getDatabase: async () => db,
    persistenceOptions: { save }
  }))
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, message: err.message })
  })
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const sid = '1'.repeat(64)
  createAuthSession(db, 1, { sid })
  const token = jwt.sign({ sub: '1', username: 'u1', role: 'member', sid }, getJwtSecret(), {
    algorithm: 'HS256',
    expiresIn: '1h',
    issuer: 'familyvault',
    audience: 'familyvault-api'
  })
  try {
    return await fn({ base, token })
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

async function prepareBaseline() {
  const root = tempRoot()
  const target = path.join(root, 'database.sqlite')
  const db = await seed()
  const baseline = db.captureSnapshot()
  saveSnapshotToFile(baseline, target)
  // 第二次保存：产生 .bak（内容仍是基线），并确保 target/.bak 都存在
  saveSnapshotToFile(baseline, target)
  assert.deepEqual(fs.readFileSync(target), baseline)
  assert.deepEqual(fs.readFileSync(`${target}.bak`), baseline)
  return { root, target, db, baseline }
}

async function assertFailureAndRollback({ root, target, db, baseline }, failure, expectedMessage) {
  const failingFs = makeFailingFs(failure)
  let saveCalls = 0
  const save = (handle) => {
    saveCalls += 1
    saveSnapshotToFile(handle.captureSnapshot(), target, { fsImpl: failingFs })
  }

  // 直接落盘也必须抛错，不得静默成功
  assert.throws(() => save(db), expectedMessage, '注入的落盘故障必须抛出')

  let response
  let body
  await withHttpDataRoute(db, save, async ({ base, token }) => {
    const res = await fetch(`${base}/api/data/family_members`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        value: [{ id: 1, name: '不应落盘的修改' }],
        baseVersion: 'v-A-1',
        expectedFamilyId: 1
      })
    })
    response = res
    body = await res.json()
  })

  assert.equal(saveCalls, 2, '直接调用 + HTTP PUT 各触发一次落盘尝试')
  assert.equal(response.status, 503, '写盘失败不得向 API 调用方返回成功')
  assert.equal(body.success, false)
  assert.equal(body.reason, 'persistence-failed')
  assert.equal(body.restored, true)
  assert.equal(body.degraded, false)
  assert.equal(body.token, undefined)

  // 内存回滚：仍是最初版本
  const row = all(db, "SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")[0]
  assert.equal(row.version, 'v-A-1')
  assert.deepEqual(JSON.parse(row.value), [{ id: 1, name: 'A家祖父' }])

  // 磁盘正式文件与 .bak 均保持不变，临时文件清理干净
  assert.deepEqual(fs.readFileSync(target), baseline, '正式数据库文件必须保持上一个有效版本')
  assert.deepEqual(fs.readFileSync(`${target}.bak`), baseline, '.bak 备份必须保持原样')
  assert.deepEqual(listTemps(root), [], '失败后不得残留临时文件')
  const persisted = await readFamilyMembersFromFile(target)
  assert.equal(persisted.version, 'v-A-1')
  assert.deepEqual(persisted.value, [{ id: 1, name: 'A家祖父' }])

  const state = getPersistenceState()
  assert.equal(state.healthy, false, '最近一次持久化失败必须被记录')
  assert.equal(state.degraded, false)
  assert.equal(state.restored ?? false, false)
  return { saveCalls }
}

test('磁盘写入失败（writeSync ENOSPC）：HTTP PUT 返回 503 并回滚，内存/正式文件/.bak 一致，无临时文件残留', async () => {
  const ctx = await prepareBaseline()
  try {
    await assertFailureAndRollback(ctx, {
      write: true,
      writeError: Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }, /ENOSPC/)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('临时文件写入失败（openSync EACCES/ENOSPC）：HTTP PUT 返回 503 并回滚，不产生半截目标文件', async () => {
  const ctx = await prepareBaseline()
  try {
    await assertFailureAndRollback(ctx, {
      open: (file) => file.startsWith(`${ctx.target}.tmp-`),
      openError: Object.assign(new Error('EACCES: simulated temp file creation failure'), { code: 'EACCES' })
    }, /simulated temp file creation failure/)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('rename 失败（新快照 -> 正式数据库）：HTTP PUT 返回 503 并回滚，旧正式文件不变且清理临时文件', async () => {
  const ctx = await prepareBaseline()
  try {
    await assertFailureAndRollback(ctx, {
      rename: (src, dest) => dest === ctx.target && src.startsWith(`${ctx.target}.tmp-`) && !src.includes('.bak.tmp-'),
      renameError: Object.assign(new Error('EPERM: simulated rename failure'), { code: 'EPERM' })
    }, /simulated rename failure/)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('数据库备份失败（.bak 临时文件写入失败）：HTTP PUT 返回 503 并回滚，正式文件与旧 .bak 均不被破坏', async () => {
  const ctx = await prepareBaseline()
  try {
    await assertFailureAndRollback(ctx, {
      open: (file) => file.startsWith(`${ctx.target}.bak.tmp-`),
      openError: Object.assign(new Error('ENOSPC: simulated database backup write failure'), { code: 'ENOSPC' })
    }, /simulated database backup write failure/)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('数据库备份失败（.bak 轮换 rename 失败）：HTTP PUT 返回 503 并回滚，旧 .bak 保持原内容', async () => {
  const ctx = await prepareBaseline()
  try {
    await assertFailureAndRollback(ctx, {
      rename: (src, dest) => dest === `${ctx.target}.bak` && src.startsWith(`${ctx.target}.bak.tmp-`),
      renameError: Object.assign(new Error('EIO: simulated database backup rename failure'), { code: 'EIO' })
    }, /simulated database backup rename failure/)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('写盘失败后恢复：重试成功才返回 200，内存与磁盘一起更新为新值，且新连接从磁盘读取一致', async () => {
  const ctx = await prepareBaseline()
  try {
    const params = {
      familyId: 1,
      userId: 1,
      key: 'family_members',
      body: { value: [{ id: 1, name: '修复后落盘的值' }], baseVersion: 'v-A-1', expectedFamilyId: 1 }
    }
    let fail = true
    const flakyFs = makeFailingFs({
      write: true,
      writeError: Object.assign(new Error('ENOSPC: transient disk full'), { code: 'ENOSPC' })
    })
    const failed = writeFamilyDataPersisted(ctx.db, params, {
      save(handle) {
        if (fail) saveSnapshotToFile(handle.captureSnapshot(), ctx.target, { fsImpl: flakyFs })
        else saveSnapshotToFile(handle.captureSnapshot(), ctx.target)
      }
    })
    assert.equal(failed.status, 503)
    assert.equal(failed.body.restored, true)
    assert.deepEqual(fs.readFileSync(ctx.target), ctx.baseline)

    // 故障修复：同一请求重试成功
    fail = false
    const retry = writeFamilyDataPersisted(ctx.db, params, {
      save(handle) {
        saveSnapshotToFile(handle.captureSnapshot(), ctx.target)
      }
    })
    assert.equal(retry.status, 200)
    assert.equal(retry.body.success, true)
    const memory = all(ctx.db, "SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")[0]
    assert.deepEqual(JSON.parse(memory.value), [{ id: 1, name: '修复后落盘的值' }])
    const disk = await readFamilyMembersFromFile(ctx.target)
    assert.deepEqual(disk, { value: memory.value ? JSON.parse(memory.value) : null, version: memory.version })
    assert.equal(disk.version, memory.version)
    assert.deepEqual(listTemps(ctx.root), [])
    assert.equal(getPersistenceState().healthy, true)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})
