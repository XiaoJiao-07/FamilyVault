// 服务端数据写入守卫 —— 回归测试
//
// 运行：node --test tests/*.test.mjs（Node 内置 test runner，无需新增依赖）
//
// 覆盖：
//   1. data.js 在缺少 baseVersion 时不得静默覆盖已存在的记录（返回 409）
//   2. 携带正确 baseVersion 时允许写入
//   3. 首次写入（记录不存在）不要求 baseVersion
//   4. database.js 中已显式启用外键约束（静态核查）
//   5. expectedFamilyId 一致性校验（缺失/不匹配拒绝，且绝不作授权依据）

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { isStaleWrite, isFamilyScopeMismatch } from '../src/utils/dataGuard.js'
import { createMemoryDatabase } from '../src/models/database.js'
import { startRealServer } from '../../tests/helpers/real-server.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

test('缺少 baseVersion 时判定为冲突（拒绝覆盖已存在记录）', () => {
  const current = { version: 'v-123', value: '{"x":1}' }
  assert.equal(isStaleWrite(current, null), true)
  assert.equal(isStaleWrite(current, undefined), true)
  assert.equal(isStaleWrite(current, ''), true)
})

test('携带正确 baseVersion 时允许写入', () => {
  const current = { version: 'v-123', value: '{"x":1}' }
  assert.equal(isStaleWrite(current, 'v-123'), false)
})

test('baseVersion 过期时判定为冲突', () => {
  const current = { version: 'v-200', value: '{"x":1}' }
  assert.equal(isStaleWrite(current, 'v-123'), true)
})

test('首次写入（无已存在记录）不要求 baseVersion', () => {
  assert.equal(isStaleWrite(null, null), false)
  assert.equal(isStaleWrite(undefined, null), false)
})

test('家庭作用域校验：缺失 expectedFamilyId 一律视为不一致（fail-closed）', () => {
  assert.equal(isFamilyScopeMismatch(1, null), true)
  assert.equal(isFamilyScopeMismatch(1, undefined), true)
  assert.equal(isFamilyScopeMismatch(1, ''), true)
  assert.equal(isFamilyScopeMismatch(null, '1'), true)
  assert.equal(isFamilyScopeMismatch(undefined, '1'), true)
})

test('家庭作用域校验：不匹配为 true，匹配（字符串/数字等价）为 false', () => {
  assert.equal(isFamilyScopeMismatch(2, '1'), true)
  assert.equal(isFamilyScopeMismatch(1, '2'), true)
  assert.equal(isFamilyScopeMismatch(1, '1'), false)
  assert.equal(isFamilyScopeMismatch(1, 1), false)
  assert.equal(isFamilyScopeMismatch('2', 2), false)
})

// 第三十五阶段迁移：原第 7 项读取 data.js / familyData.js 源码字符串判断授权与写入目标，
// 改为真实 HTTP 行为验证；原第 8 项读取 database.js 源码判断 PRAGMA，改为真实 SQLite 行为验证。
test('真实 HTTP：写入目标只来自认证用户 membership，伪造 body.familyId/expectedFamilyId 不能越权写他家庭', async () => {
  const srv = await startRealServer()
  try {
    const alice = await srv.register('guard_a')
    const bob = await srv.register('guard_b')
    const aliceFid = alice.family.id
    const bobFid = bob.family.id
    const key = 'r35_guard_scope'

    const put = async (user, body) => {
      const res = await fetch(`${srv.base}/api/data/${key}`, {
        method: 'PUT',
        headers: srv.jsonHeaders(user.token),
        body: JSON.stringify(body)
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }
    const get = async (user) => {
      const res = await fetch(`${srv.base}/api/data/${key}`, { headers: srv.jsonHeaders(user.token) })
      return { status: res.status, body: await res.json().catch(() => null) }
    }

    // 请求体伪造 familyId=bob 家庭，但 expectedFamilyId 与 alice 的 membership 一致：只能写入 alice 家庭
    const ok = await put(alice, { value: { owner: 'alice' }, baseVersion: null, expectedFamilyId: aliceFid, familyId: bobFid })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.deepEqual((await get(alice)).body.data, { owner: 'alice' })
    assert.equal((await get(bob)).body.data, null, '不得写入 bob 家庭')

    // expectedFamilyId 指向 bob 家庭：409 拒绝，两个家庭均不新增数据
    const cross = await put(alice, { value: { evil: true }, baseVersion: null, expectedFamilyId: bobFid })
    assert.equal(cross.status, 409)
    assert.equal(cross.body.reason, 'family-scope-mismatch')
    assert.equal((await get(bob)).body.data, null)
    assert.deepEqual((await get(alice)).body.data, { owner: 'alice' })

    // 缺失 expectedFamilyId：fail-closed 409，不写入
    const missing = await put(alice, { value: { noScope: true }, baseVersion: ok.body.version })
    assert.equal(missing.status, 409)
    assert.equal(missing.body.reason, 'family-scope-mismatch')
    assert.deepEqual((await get(alice)).body.data, { owner: 'alice' })
  } finally {
    await srv.close()
  }
})

test('真实 SQLite：内存数据库打开即启用外键约束，孤儿 family_data 写入被拒绝', async () => {
  const db = await createMemoryDatabase()
  const fk = db.exec('PRAGMA foreign_keys')
  assert.equal(fk[0].values[0][0], 1, 'createMemoryDatabase 必须显式启用 PRAGMA foreign_keys = ON')
  assert.throws(() => {
    db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (99999, 'orphan', '1', 'v-1', 1)")
  }, /FOREIGN KEY constraint failed/i, '不存在的 family_id 不得写入 family_data')
  assert.equal(db.exec("SELECT COUNT(*) FROM family_data WHERE data_key = 'orphan'")[0].values[0][0], 0)
})
