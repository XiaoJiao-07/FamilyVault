// 第三十五阶段：数据持久化健康状态与健康检查（真实 HTTP + 真实 sql.js）
//
// 覆盖：
// 1. 正常状态 /api/health 200，返回持久化健康字段且 no-store；
// 2. 写盘失败（healthy=false）时 /api/health 返回 503 degraded，恢复成功后回到 200；
// 3. 回滚失败进入只读降级（degraded=true）时 /api/health 503，后续写请求在修改前被拒绝（503），数据不变；
// 4. 健康检查不泄漏内部错误详情（lastError/路径不出现在响应）。

import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { startRealServer } from '../../tests/helpers/real-server.mjs'
import {
  createMemoryDatabase,
  runPersistedMutation,
  resetPersistenceStateForTests,
  getPersistenceState
} from '../src/models/database.js'

let srv = null

before(async () => { srv = await startRealServer() })
beforeEach(() => { resetPersistenceStateForTests() })
after(async () => {
  resetPersistenceStateForTests()
  if (srv) await srv.close()
})

async function health() {
  const res = await fetch(`${srv.base}/api/health`)
  const body = await res.json().catch(() => null)
  return { status: res.status, body, cacheControl: res.headers.get('cache-control') }
}

test('健康检查正常状态：200 ok、persistence 字段完整、Cache-Control no-store', async () => {
  const res = await health()
  assert.equal(res.status, 200)
  assert.equal(res.body.status, 'ok')
  assert.equal(res.body.version, '1.0.0')
  assert.ok(Number.isFinite(Date.parse(res.body.timestamp)))
  assert.equal(res.body.persistence.healthy, true)
  assert.equal(res.body.persistence.degraded, false)
  assert.equal(res.body.persistence.failureCount, 0)
  assert.equal(res.body.persistence.lastFailureAt, null)
  assert.equal(res.cacheControl, 'no-store')
  assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'lastError'), false)
})

test('持久化写盘失败反映到健康检查（503 degraded），下一次成功写入后恢复 200', async () => {
  const user = await srv.register('health_a')
  const fid = user.family.id
  const key = 'r35_health_note'
  const first = await fetch(`${srv.base}/api/data/${key}`, {
    method: 'PUT',
    headers: srv.jsonHeaders(user.token),
    body: JSON.stringify({ value: { step: 1 }, baseVersion: null, expectedFamilyId: fid })
  })
  const firstBody = await first.json()
  assert.equal(first.status, 200, JSON.stringify(firstBody))

  // 用真实内存 SQLite + 注入写盘失败触发全局 persistenceState.healthy=false（模拟真实写盘失败路径）
  const mem = await createMemoryDatabase()
  const failed = runPersistedMutation(mem, () => ({ ok: true }), {
    save: () => { throw new Error('simulated EIO: disk write failed at C:/secret/path/database.sqlite') }
  })
  assert.equal(failed.ok, false)
  const stateAfterFail = getPersistenceState()
  assert.equal(stateAfterFail.healthy, false)
  assert.equal(stateAfterFail.degraded, false)

  const bad = await health()
  assert.equal(bad.status, 503)
  assert.equal(bad.body.status, 'degraded')
  assert.equal(bad.body.persistence.healthy, false)
  assert.equal(bad.body.persistence.degraded, false)
  assert.ok(bad.body.persistence.failureCount >= 1)
  assert.ok(Number.isFinite(Date.parse(bad.body.persistence.lastFailureAt)))
  const raw = JSON.stringify(bad.body)
  assert.equal(raw.includes('secret/path'), false, '健康响应不得泄漏内部错误路径/详情')

  // 通过真实 HTTP 写入成功：markPersistSuccess 恢复 healthy，健康检查回到 200
  const second = await fetch(`${srv.base}/api/data/${key}`, {
    method: 'PUT',
    headers: srv.jsonHeaders(user.token),
    body: JSON.stringify({ value: { step: 2 }, baseVersion: firstBody.version, expectedFamilyId: fid })
  })
  assert.equal(second.status, 200)
  const good = await health()
  assert.equal(good.status, 200)
  assert.equal(good.body.status, 'ok')
  assert.equal(good.body.persistence.healthy, true)
  assert.equal(good.body.persistence.degraded, false)
  assert.equal(good.body.persistence.lastFailureAt, null)
  assert.ok(good.body.persistence.failureCount >= 1, '失败计数保留用于审计')
})

test('只读降级（回滚失败）时健康检查 503 degraded，写请求在修改前被拒绝且数据不变', async () => {
  const user = await srv.register('health_b')
  const fid = user.family.id
  const key = 'r35_degraded_note'
  const first = await fetch(`${srv.base}/api/data/${key}`, {
    method: 'PUT',
    headers: srv.jsonHeaders(user.token),
    body: JSON.stringify({ value: { stable: true }, baseVersion: null, expectedFamilyId: fid })
  })
  const firstBody = await first.json()
  assert.equal(first.status, 200)
  const version = firstBody.version

  // 写盘失败 + 内存回滚也失败 -> 进入 degraded 只读降级
  const brokenHandle = {
    captureSnapshot: () => Buffer.from('before-snapshot'),
    restoreSnapshot: () => { throw new Error('restore snapshot failed') }
  }
  const degradedResult = runPersistedMutation(brokenHandle, () => ({ ok: true }), {
    save: () => { throw new Error('disk write failed') }
  })
  assert.equal(degradedResult.ok, false)
  assert.equal(degradedResult.degraded, true)
  const state = getPersistenceState()
  assert.equal(state.degraded, true)
  assert.equal(state.healthy, false)

  const bad = await health()
  assert.equal(bad.status, 503)
  assert.equal(bad.body.status, 'degraded')
  assert.equal(bad.body.persistence.degraded, true)
  assert.equal(bad.body.persistence.healthy, false)
  const raw = JSON.stringify(bad.body)
  assert.equal(raw.includes('restore snapshot failed'), false, '健康响应不得泄漏回滚错误详情')

  // 写请求被预检拒绝，不修改数据
  const blocked = await fetch(`${srv.base}/api/data/${key}`, {
    method: 'PUT',
    headers: srv.jsonHeaders(user.token),
    body: JSON.stringify({ value: { stable: false, hacked: true }, baseVersion: version, expectedFamilyId: fid })
  })
  const blockedBody = await blocked.json()
  assert.equal(blocked.status, 503)
  assert.equal(blockedBody.success, false)
  assert.equal(blockedBody.reason, 'persistence-failed')
  assert.equal(blockedBody.degraded, true)
  assert.equal(blockedBody.restored, false)

  const readBack = await fetch(`${srv.base}/api/data/${key}`, { headers: srv.jsonHeaders(user.token) })
  const readBody = await readBack.json()
  assert.equal(readBody.version, version)
  assert.deepEqual(readBody.data, { stable: true }, '只读降级期间数据不得改变')
})

test('重置持久化状态后健康检查恢复 200（测试隔离，不代表生产自动恢复）', async () => {
  resetPersistenceStateForTests()
  const res = await health()
  assert.equal(res.status, 200)
  assert.equal(res.body.status, 'ok')
})
