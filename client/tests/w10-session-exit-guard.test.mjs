// W10：会话主动退出守卫（纯逻辑）与新版退出控制器 cancelled 分支单测
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  registerSessionExitGuard,
  runSessionExitGuards,
  clearSessionExitGuardsForTest
} from '../src/utils/sessionExitGuard.js'
import { createLogoutHandler } from '../src/yingqin/shell/logout.js'

test('W10-G1 未注册守卫时退出守卫直接放行', async () => {
  clearSessionExitGuardsForTest()
  const r = await runSessionExitGuards('logout')
  assert.deepEqual(r, { ok: true })
})

test('W10-G2 守卫返回 false/ok:false 时拦截退出，注销后恢复放行', async () => {
  clearSessionExitGuardsForTest()
  const un1 = registerSessionExitGuard(() => ({ ok: true }))
  const un2 = registerSessionExitGuard(() => ({ ok: false, reason: 'upload-in-progress' }))
  const r1 = await runSessionExitGuards('logout')
  assert.equal(r1.ok, false)
  assert.equal(r1.reason, 'upload-in-progress')
  un2()
  assert.deepEqual(await runSessionExitGuards('logout'), { ok: true })
  un1()
})

test('W10-G3 守卫抛异常时 fail-closed 拦截，绝不静默放行退出', async () => {
  clearSessionExitGuardsForTest()
  const un = registerSessionExitGuard(() => { throw new Error('boom') })
  try {
    const r = await runSessionExitGuards('logout')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'guard-error')
  } finally { un() }
})

test('W10-G4 用户取消退出（cancelled）时 createLogoutHandler 原地停留、不跳隔离失败页也不跳登录页', async () => {
  const calls = []
  const h = createLogoutHandler({
    logout: async () => ({ success: false, cancelled: true, tokenCleared: false, reason: 'audio-exit-unresolved' }),
    replace: (t) => calls.push(['replace', t]),
    push: (t) => calls.push(['push', t])
  })
  const r = await h()
  assert.equal(r.cancelled, true)
  assert.deepEqual(calls, [], '取消退出后不得发生任何路由跳转')
  // 后续再次点击退出仍可正常执行（inFlight 已复位）
  const r2 = await h()
  assert.equal(r2.cancelled, true)
  assert.equal(calls.length, 0)
})

test('W10-G5 原有归档失败跳隔离页、成功跳登录页契约不变', async () => {
  const calls = []
  const bad = createLogoutHandler({
    logout: async () => ({ success: false, reason: 'archive-failed' }),
    replace: (t) => calls.push(['replace', t]),
    push: (t) => calls.push(['push', t])
  })
  await bad()
  const ok = createLogoutHandler({
    logout: async () => ({ success: true }),
    replace: (t) => calls.push(['replace', t]),
    push: (t) => calls.push(['push', t])
  })
  await ok()
  assert.deepEqual(calls, [['replace', { path: '/isolation-failure', query: { reason: 'archive-failed' } }], ['push', '/login']])
})
