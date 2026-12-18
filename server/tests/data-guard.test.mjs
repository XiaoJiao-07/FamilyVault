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

test('data.js 委托给 familyData 服务，服务使用统一守卫且不使用 expectedFamilyId 作为授权/查询条件', () => {
  const route = readFileSync(path.join(__dirname, '../src/routes/data.js'), 'utf8')
  const service = readFileSync(path.join(__dirname, '../src/services/familyData.js'), 'utf8')

  assert.equal(route.includes('writeFamilyData'), true, 'data.js 应调用可测试的写入服务')
  assert.equal(service.includes('isStaleWrite'), true, '写入服务应使用 isStaleWrite 守卫')
  assert.equal(service.includes('isFamilyScopeMismatch'), true, '写入服务应校验 expectedFamilyId')

  const oldSkip = 'current && baseVersion && baseVersion !== current.version'
  assert.equal(route.includes(oldSkip), false, '旧写法在 baseVersion 缺失时跳过冲突检测，必须移除')
  assert.equal(service.includes(oldSkip), false)

  // 授权仍来自 JWT membership：requireFamily 查询 family_memberships 并写入 req.familyId
  assert.equal(/SELECT \* FROM family_memberships WHERE user_id = \?/.test(route), true)
  assert.equal(/req\.familyId\s*=\s*Number\(membership\.family_id\)/.test(route), true)
  // 写入目标只来自 req.familyId，绝不能取自请求体
  assert.equal(/familyId:\s*req\.familyId/.test(route), true)
  assert.equal(/familyId:\s*req\.body/.test(route), false)
  // 服务中 SQL 查询使用传入的真实 actualFamilyId，而非 expectedFamilyId
  assert.equal(/WHERE family_id = \?/.test(service), true)
  assert.equal(/family_id\s*=\s*\?[^\n]*expectedFamilyId/.test(service), false)
})

test('database.js 显式启用 SQLite 外键约束', () => {
  const src = readFileSync(path.join(__dirname, '../src/models/database.js'), 'utf8')
  assert.equal(/PRAGMA\s+foreign_keys\s*=\s*ON/i.test(src), true,
    'database.js 必须在初始化时执行 PRAGMA foreign_keys = ON')
})
