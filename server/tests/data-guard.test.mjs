// 服务端数据写入守卫 —— 回归测试
//
// 运行：node --test tests/*.test.mjs（Node 内置 test runner，无需新增依赖）
//
// 覆盖：
//   1. data.js 在缺少 baseVersion 时不得静默覆盖已存在的记录（返回 409）
//   2. 携带正确 baseVersion 时允许写入
//   3. 首次写入（记录不存在）不要求 baseVersion
//   4. database.js 中已显式启用外键约束（静态核查）

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { isStaleWrite } from '../src/utils/dataGuard.js'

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

test('data.js 调用统一守卫函数，且不再允许缺 baseVersion 直接覆盖', () => {
  const src = readFileSync(path.join(__dirname, '../src/routes/data.js'), 'utf8')
  assert.equal(src.includes('isStaleWrite'), true, 'data.js 应导入并调用 isStaleWrite 守卫')
  assert.equal(src.includes('current && baseVersion && baseVersion !== current.version'), false,
    '旧写法在 baseVersion 缺失时跳过冲突检测，必须移除')
})

test('database.js 显式启用 SQLite 外键约束', () => {
  const src = readFileSync(path.join(__dirname, '../src/models/database.js'), 'utf8')
  assert.equal(/PRAGMA\s+foreign_keys\s*=\s*ON/i.test(src), true,
    'database.js 必须在初始化时执行 PRAGMA foreign_keys = ON')
})
