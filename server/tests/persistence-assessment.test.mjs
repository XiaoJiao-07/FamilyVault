// 持久化可靠性评估与验收 —— 第三十五阶段迁移为真实行为测试
//
// 运行：node --test server/tests/persistence-assessment.test.mjs
//
// 第三十五阶段说明：
// - 原第 1–3 项通过读取 database.js / family.js / data.js 源码字符串断言业务行为，
//   属于「静态源码代理行为」；本阶段改为真实文件系统、真实 SQLite、真实 HTTP 验证：
//   1) 真实临时目录 + saveSnapshotToFile 验证原子写盘与 .bak 轮换；
//   2) 真实内存 SQLite + writeFamilyDataPersisted 注入写盘失败，验证 503 与内存回滚；
//   3) 真实 HTTP 服务写入后，用独立 SQLite 实例从磁盘数据库文件读回；
// - 原第 4–6 项（整库导出/重载、截断损坏、foreign_keys 默认值）本就是真实 sql.js 行为，保留。
// - 既有 join/restore 写盘失败 503 的真实测试位于 persistence-failure.test.mjs / release-persistence-failure.test.mjs。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import initSqlJs from 'sql.js'

import {
  createMemoryDatabase,
  saveSnapshotToFile
} from '../src/models/database.js'
import { writeFamilyDataPersisted } from '../src/services/familyData.js'
import { startRealServer } from '../../tests/helpers/real-server.mjs'

function all(db, sql) {
  const result = db.exec(sql)
  if (!result.length) return []
  const [first] = result
  return first.values.map(row => {
    const obj = {}
    first.columns.forEach((col, i) => { obj[col] = row[i] })
    return obj
  })
}

test('真实文件系统：saveSnapshotToFile 原子写盘（临时文件 + 备份轮换 + rename），旧版本进入 .bak 且无临时残留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r35-persist-'))
  const target = path.join(dir, 'database.sqlite')
  try {
    const v1 = Buffer.from('snapshot-version-1')
    const v2 = Buffer.from('snapshot-version-2-longer')

    saveSnapshotToFile(v1, target)
    assert.deepEqual(fs.readFileSync(target), v1)
    assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false, '成功后不得残留临时文件')

    saveSnapshotToFile(v2, target)
    assert.deepEqual(fs.readFileSync(target), v2, '正式文件必须是原子替换后的新快照')
    assert.deepEqual(fs.readFileSync(`${target}.bak`), v1, '.bak 必须保留上一个有效版本')
    assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('真实 SQLite：writeFamilyDataPersisted 写盘失败返回 503 persistence-failed 并回滚内存，成功后才返回 200', async () => {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-A-1', 1)")

  const failed = writeFamilyDataPersisted(db, {
    familyId: 1,
    userId: 1,
    key: 'family_members',
    body: { value: [{ id: 1, name: '写盘失败不应生效' }], baseVersion: 'v-A-1', expectedFamilyId: '1' }
  }, { save: () => { throw new Error('simulated disk full') } })

  assert.equal(failed.status, 503)
  assert.equal(failed.body.reason, 'persistence-failed')
  assert.equal(failed.body.success, false)
  assert.equal(failed.body.restored, true)
  assert.equal(failed.body.degraded, false)
  const rolledBack = all(db, "SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")
  assert.equal(rolledBack[0].version, 'v-A-1', '写盘失败后内存必须回滚到写前版本')
  assert.equal(JSON.parse(rolledBack[0].value)[0].name, 'A家祖父')

  const ok = writeFamilyDataPersisted(db, {
    familyId: 1,
    userId: 1,
    key: 'family_members',
    body: { value: [{ id: 1, name: 'A家祖父（已落盘）' }], baseVersion: 'v-A-1', expectedFamilyId: '1' }
  }, { save: () => {} })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.success, true)
  const persisted = all(db, "SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")
  assert.equal(persisted[0].version, ok.body.version)
  assert.equal(JSON.parse(persisted[0].value)[0].name, 'A家祖父（已落盘）')
})

test('真实 HTTP + 真实磁盘文件：PUT /api/data 写入后用独立 SQLite 实例从 database.sqlite 读回', async () => {
  const srv = await startRealServer()
  try {
    const user = await srv.register('persist')
    const key = 'r35_persist_http'
    const put = await fetch(`${srv.base}/api/data/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: srv.jsonHeaders(user.token),
      body: JSON.stringify({ value: { note: 'HTTP 落盘验证', count: 3 }, baseVersion: null, expectedFamilyId: user.family.id })
    })
    const putBody = await put.json()
    assert.equal(put.status, 200, JSON.stringify(putBody))

    const dbFile = path.join(srv.root, 'database.sqlite')
    assert.ok(fs.existsSync(dbFile), '真实数据库文件必须存在')
    const SQL = await initSqlJs()
    const diskDb = new SQL.Database(fs.readFileSync(dbFile))
    try {
      const res = diskDb.exec(`SELECT value, version, updated_by FROM family_data WHERE family_id = ${Number(user.family.id)} AND data_key = '${key}'`)
      assert.equal(res.length, 1)
      assert.equal(res[0].values.length, 1)
      assert.equal(res[0].values[0][1], putBody.version)
      assert.deepEqual(JSON.parse(res[0].values[0][0]), { note: 'HTTP 落盘验证', count: 3 })
      assert.equal(res[0].values[0][2], Number(user.user.id))
    } finally {
      diskDb.close()
    }
  } finally {
    await srv.close()
  }
})

test('整库导出/重载往返数据保持一致', async () => {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1}]', 'v-1', 1)")
  const buffer = Buffer.from(db.export())

  const SQL = await initSqlJs()
  const reloaded = new SQL.Database(buffer)
  const result = reloaded.exec("SELECT value FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")
  assert.equal(result.length, 1)
  assert.deepEqual(JSON.parse(result[0].values[0][0]), [{ id: 1 }])
})

test('整库文件截断损坏后重载失败（说明直接覆盖写需要原子替换与备份）', async () => {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  const buffer = Buffer.from(db.export())
  const truncated = buffer.subarray(0, Math.max(16, Math.floor(buffer.length / 2)))

  const SQL = await initSqlJs()
  // sql.js 构造阶段不报错，首次访问数据库页面时才抛出损坏错误
  assert.throws(() => {
    const reloaded = new SQL.Database(truncated)
    reloaded.exec('SELECT count(*) FROM sqlite_master')
  }, /database disk image is malformed|file is not a database/i)
})

test('重载后 foreign_keys 默认恢复为 OFF，必须每次打开显式启用', async () => {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  const buffer = Buffer.from(db.export())

  const SQL = await initSqlJs()
  const reloaded = new SQL.Database(buffer)
  const before = reloaded.exec('PRAGMA foreign_keys')
  assert.equal(before[0].values[0][0], 0, 'PRAGMA 不随库文件持久化')
  reloaded.run('PRAGMA foreign_keys = ON')
  const after = reloaded.exec('PRAGMA foreign_keys')
  assert.equal(after[0].values[0][0], 1)
})
