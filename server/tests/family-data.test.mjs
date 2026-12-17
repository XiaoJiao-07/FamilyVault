// 家庭数据写入服务（真实 SQLite）—— 第四轮 P0-2 回归测试
//
// 运行：cd server && node --test tests/family-data.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMemoryDatabase } from '../src/models/database.js'
import { writeFamilyData } from '../src/services/familyData.js'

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

async function seed() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-A-1', 1)")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (2, 'family_members', '[{\"id\":2,\"name\":\"B家成员\"}]', 'v-B-1', 2)")
  return db
}

test('真实 SQLite：expectedFamilyId 不匹配立即返回 409 family-scope-mismatch，双方数据均不变', async () => {
  const db = await seed()
  const beforeA = JSON.stringify(all(db, 'SELECT family_id, data_key, value, version FROM family_data WHERE family_id = 1 ORDER BY id'))
  const beforeB = JSON.stringify(all(db, 'SELECT family_id, data_key, value, version FROM family_data WHERE family_id = 2 ORDER BY id'))

  // 用户 1 的 membership 指向家庭 1，却声称 expectedFamilyId=2（或反之）
  const result = writeFamilyData(db, {
    familyId: 1,
    userId: 1,
    key: 'time_capsules',
    body: { value: [{ id: 9, title: '旧家庭迟到数据' }], baseVersion: null, expectedFamilyId: '2' }
  })

  assert.equal(result.status, 409)
  assert.equal(result.body.success, false)
  assert.equal(result.body.conflict, true)
  assert.equal(result.body.reason, 'family-scope-mismatch')
  assert.equal(all(db, "SELECT * FROM family_data WHERE family_id = 1 AND data_key = 'time_capsules'").length, 0)
  assert.equal(all(db, "SELECT * FROM family_data WHERE family_id = 2 AND data_key = 'time_capsules'").length, 0)
  assert.equal(JSON.stringify(all(db, 'SELECT family_id, data_key, value, version FROM family_data WHERE family_id = 1 ORDER BY id')), beforeA)
  assert.equal(JSON.stringify(all(db, 'SELECT family_id, data_key, value, version FROM family_data WHERE family_id = 2 ORDER BY id')), beforeB)
})

test('真实 SQLite：缺少 expectedFamilyId 一律拒绝（即使是首次写入）', async () => {
  const db = await seed()
  const result = writeFamilyData(db, {
    familyId: 1,
    userId: 1,
    key: 'brand_new',
    body: { value: { ok: true }, baseVersion: null }
  })
  assert.equal(result.status, 409)
  assert.equal(result.body.reason, 'family-scope-mismatch')
  assert.equal(result.body.expectedFamilyId, null)
  assert.equal(all(db, "SELECT * FROM family_data WHERE data_key = 'brand_new'").length, 0)
})

test('真实 SQLite：expectedFamilyId 匹配但缺少 baseVersion 时拒绝覆盖已存在记录', async () => {
  const db = await seed()
  const result = writeFamilyData(db, {
    familyId: 1,
    userId: 1,
    key: 'family_members',
    body: { value: [{ id: 1, name: '覆盖尝试' }], baseVersion: null, expectedFamilyId: '1' }
  })
  assert.equal(result.status, 409)
  assert.equal(result.body.reason, 'missing-base-version')
  assert.deepEqual(result.body.data, [{ id: 1, name: 'A家祖父' }])
  assert.equal(JSON.parse(all(db, "SELECT value FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")[0].value)[0].name, 'A家祖父')
})

test('真实 SQLite：expectedFamilyId 匹配但 baseVersion 过期时拒绝写入', async () => {
  const db = await seed()
  const result = writeFamilyData(db, {
    familyId: 1,
    userId: 1,
    key: 'family_members',
    body: { value: [{ id: 1, name: '过期写入' }], baseVersion: 'v-A-0', expectedFamilyId: '1' }
  })
  assert.equal(result.status, 409)
  assert.equal(result.body.reason, 'version-mismatch')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
})

test('真实 SQLite：expectedFamilyId 匹配且 baseVersion 正确时允许更新，版本更新且归属家庭不变', async () => {
  const db = await seed()
  const result = writeFamilyData(db, {
    familyId: 1,
    userId: 1,
    key: 'family_members',
    body: { value: [{ id: 1, name: 'A家祖父（更新）' }], baseVersion: 'v-A-1', expectedFamilyId: 1 }
  })
  assert.equal(result.status, 200)
  assert.equal(result.body.success, true)
  assert.ok(result.body.version && result.body.version !== 'v-A-1')

  const rows = all(db, "SELECT * FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")
  assert.equal(rows.length, 1)
  assert.equal(rows[0].version, result.body.version)
  assert.equal(rows[0].updated_by, 1)
  assert.deepEqual(JSON.parse(rows[0].value), [{ id: 1, name: 'A家祖父（更新）' }])
  // 家庭 2 数据完全不受影响
  assert.deepEqual(JSON.parse(all(db, "SELECT value FROM family_data WHERE family_id = 2 AND data_key = 'family_members'")[0].value), [{ id: 2, name: 'B家成员' }])
})

test('真实 SQLite：expectedFamilyId 匹配且首次写入时允许插入，只写入真实 familyId', async () => {
  const db = await seed()
  const result = writeFamilyData(db, {
    familyId: 2,
    userId: 2,
    key: 'time_capsules',
    body: { value: [{ id: 5, title: 'B 新胶囊' }], baseVersion: null, expectedFamilyId: '2' }
  })
  assert.equal(result.status, 200)
  const rows = all(db, "SELECT * FROM family_data WHERE data_key = 'time_capsules'")
  assert.equal(rows.length, 1)
  assert.equal(rows[0].family_id, 2)
  assert.equal(rows[0].updated_by, 2)
})

test('真实 SQLite：写入目标始终是传入的真实 familyId，即使请求体包含伪造 familyId 字段', async () => {
  const db = await seed()
  const result = writeFamilyData(db, {
    familyId: 1,
    userId: 1,
    key: 'heirlooms',
    body: {
      value: [{ id: 3, title: '传家宝' }],
      baseVersion: null,
      expectedFamilyId: '1',
      familyId: 2
    }
  })
  assert.equal(result.status, 200)
  const rows = all(db, "SELECT * FROM family_data WHERE data_key = 'heirlooms'")
  assert.equal(rows.length, 1)
  assert.equal(rows[0].family_id, 1, '写入目标只能来自认证用户 membership 解析出的 familyId')
})
