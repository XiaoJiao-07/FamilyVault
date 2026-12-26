// 第三十六阶段任务 1：退出登录异常分支与旧 Token 清理真实回归
//
// 覆盖：正常退出、归档异常（onSessionCleared 抛异常）、localStorage 配额耗尽、
// Token 清理失败、用户信息清理失败、退出期间存在未完成上传、退出后后台任务继续上传。
// 使用真实 StorageManager / sessionGuard；通过可控故障注入的真实存储接口模拟异常。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  StorageManager,
  ACTIVE_FAMILY_KEY,
  ISOLATION_BLOCK_KEY,
  scopeKey,
  scopedMetaKey
} from '../src/utils/storage.js'
import {
  clearSessionWithGuard,
  evaluateRouteAccess,
  TOKEN_KEY,
  USER_KEY
} from '../src/utils/sessionGuard.js'

class FaultyStorage {
  constructor() {
    this.map = new Map()
    this.faults = { setItem: null, removeItem: null, getItem: null }
  }
  getItem(k) {
    if (this.faults.getItem && this.faults.getItem(String(k))) throw new Error('getItem failed')
    return this.map.has(String(k)) ? this.map.get(String(k)) : null
  }
  setItem(k, v) {
    if (this.faults.setItem && this.faults.setItem(String(k), String(v))) {
      const error = new Error('QuotaExceededError')
      error.name = 'QuotaExceededError'
      throw error
    }
    this.map.set(String(k), String(v))
  }
  removeItem(k) {
    if (this.faults.removeItem && this.faults.removeItem(String(k))) throw new Error('removeItem failed')
    this.map.delete(String(k))
  }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
}

const USER = { id: 11, username: 'logout_user', displayName: '退出用户' }
const FAMILY = '77'

function setup({ fetchImpl = null } = {}) {
  const impl = new FaultyStorage()
  const manager = new StorageManager({ storage: impl, fetchImpl })
  impl.setItem(TOKEN_KEY, 'old-token-r36')
  impl.setItem(USER_KEY, JSON.stringify(USER))
  impl.setItem(ACTIVE_FAMILY_KEY, FAMILY)
  impl.setItem(scopeKey(FAMILY, 'family_members'), JSON.stringify([{ id: 1, name: '祖父' }]))
  impl.setItem(scopedMetaKey(FAMILY), JSON.stringify({ family_members: 'v1' }))
  return { impl, manager }
}

function archivesOf(impl) {
  return [...impl.map.keys()].filter(k => k.startsWith('familyvault__archive_'))
}

test('正常退出：旧作用域归档、活动指针/token/user 清理且无隔离阻断', () => {
  const { impl, manager } = setup()
  const result = clearSessionWithGuard({ storage: manager, storageImpl: impl, reason: 'logout' })
  assert.equal(result.ok, true)
  assert.equal(result.tokenCleared, true)
  assert.equal(result.userCleared, true)
  assert.equal(impl.getItem(TOKEN_KEY), null)
  assert.equal(impl.getItem(USER_KEY), null)
  assert.equal(impl.getItem(ACTIVE_FAMILY_KEY), null)
  assert.equal(impl.getItem(scopeKey(FAMILY, 'family_members')), null)
  assert.equal(impl.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(manager.isIsolationBlocked(), false)
  assert.equal(archivesOf(impl).length, 1)
  assert.ok(manager.sessionEpoch >= 1)
})

test('归档异常：onSessionCleared 抛异常仍清除 Token，保留旧家庭数据与阻断态', async () => {
  const { impl, manager } = setup()
  manager.onSessionCleared = () => { throw new Error('archive unexpected boom') }
  const result = clearSessionWithGuard({ storage: manager, storageImpl: impl, reason: 'logout' })
  assert.equal(result.ok, false)
  assert.equal(result.isolationBlocked, true)
  assert.equal(result.reason, 'archive-failed')
  assert.equal(result.tokenCleared, true)
  assert.match(result.message, /归档异常/)
  assert.equal(impl.getItem(TOKEN_KEY), null, '即使归档抛异常，旧 Token 也必须清除')
  assert.equal(impl.getItem(scopeKey(FAMILY, 'family_members')), JSON.stringify([{ id: 1, name: '祖父' }]))
  assert.equal(impl.getItem(ACTIVE_FAMILY_KEY), FAMILY)
  assert.equal(manager.isIsolationBlocked(), true)
  assert.equal(archivesOf(impl).length, 0)
  // 隔离阻断页仍可进入；业务页被阻断；不得允许新账号进入旧家庭作用域
  const blocked = await evaluateRouteAccess({ path: '/', meta: { requiresAuth: true } }, {
    authAPI: { checkAuth: async () => ({ loggedIn: false }) },
    storage: manager,
    storageImpl: impl
  })
  assert.equal(blocked.action, 'redirect')
  assert.equal(blocked.path, '/isolation-failure')
  const allowed = await evaluateRouteAccess({ path: '/isolation-failure', meta: { allowWhenIsolationBlocked: true } }, {
    authAPI: { checkAuth: async () => ({ loggedIn: false }) },
    storage: manager,
    storageImpl: impl
  })
  assert.equal(allowed.action, 'proceed')
})

test('localStorage 配额耗尽：归档写入失败不删旧数据、清除 Token 并阻断', () => {
  const { impl, manager } = setup()
  impl.faults.setItem = (k) => k.startsWith('familyvault__archive_')
  const result = clearSessionWithGuard({ storage: manager, storageImpl: impl, reason: 'logout' })
  assert.equal(result.ok, false)
  assert.equal(result.isolationBlocked, true)
  assert.equal(result.reason, 'archive-failed')
  assert.equal(result.tokenCleared, true)
  assert.equal(result.blockPersisted, true, '仅归档键配额耗尽时隔离阻断标记仍可落盘')
  assert.ok(impl.getItem(ISOLATION_BLOCK_KEY))
  assert.equal(impl.getItem(TOKEN_KEY), null)
  assert.equal(impl.getItem(scopeKey(FAMILY, 'family_members')), JSON.stringify([{ id: 1, name: '祖父' }]))
  assert.equal(impl.getItem(ACTIVE_FAMILY_KEY), FAMILY)
  assert.equal(manager.isIsolationBlocked(), true)
  assert.equal(archivesOf(impl).length, 0)
})

test('Token 清理失败：返回结构化 session-clear-failed，不清除阻断标记、不伪装成功', () => {
  const { impl, manager } = setup()
  impl.faults.removeItem = (k) => k === TOKEN_KEY
  const result = clearSessionWithGuard({ storage: manager, storageImpl: impl, reason: 'logout' })
  assert.equal(result.ok, false)
  assert.equal(result.isolationBlocked, true)
  assert.equal(result.reason, 'session-clear-failed')
  assert.equal(result.tokenCleared, false)
  assert.equal(result.blockPersisted, true)
  assert.equal(impl.getItem(TOKEN_KEY), 'old-token-r36')
  assert.equal(manager.isIsolationBlocked(), true)
  assert.ok(impl.getItem(ISOLATION_BLOCK_KEY), '失败时不得清除隔离阻断标记来伪装退出成功')
  assert.equal(impl.getItem(scopeKey(FAMILY, 'family_members')), null, '归档成功后旧作用域已安全归档')
  assert.equal(archivesOf(impl).length, 1)
})

test('用户信息清理失败：Token 已清但返回结构化错误并保持隔离阻断', () => {
  const { impl, manager } = setup()
  impl.faults.removeItem = (k) => k === USER_KEY
  const result = clearSessionWithGuard({ storage: manager, storageImpl: impl, reason: 'logout' })
  assert.equal(result.ok, false)
  assert.equal(result.isolationBlocked, true)
  assert.equal(result.reason, 'session-clear-failed')
  assert.equal(result.tokenCleared, true)
  assert.equal(result.userCleared, false)
  assert.equal(impl.getItem(TOKEN_KEY), null)
  assert.equal(impl.getItem(USER_KEY), JSON.stringify(USER))
  assert.equal(manager.isIsolationBlocked(), true)
  assert.equal(archivesOf(impl).length, 1)
})

test('退出期间存在未完成上传：中止在途请求并标记 session-invalidated', async () => {
  let fetchStarted
  const started = new Promise(resolve => { fetchStarted = resolve })
  const calls = []
  const fetchImpl = (url, options) => {
    calls.push({ url, headers: options.headers || {} })
    fetchStarted()
    return new Promise((_, reject) => {
      options.signal?.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      }, { once: true })
    })
  }
  const { impl, manager } = setup({ fetchImpl })
  const task = manager.push('family_members', [{ id: 2, name: '新记录' }])
  await started
  assert.equal(manager.inFlight.size, 1)
  assert.equal(manager.activeControllers.size, 1)

  const result = clearSessionWithGuard({ storage: manager, storageImpl: impl, reason: 'logout' })
  assert.equal(result.ok, true)
  const pushResult = await task
  assert.equal(pushResult.ok, false)
  assert.equal(pushResult.reason, 'session-invalidated')
  assert.equal(manager.inFlight.size, 0)
  assert.equal(manager.activeControllers.size, 0)
  assert.equal(impl.getItem(TOKEN_KEY), null)
  const flushed = await manager.flushPending()
  assert.equal(flushed.ok, true)
  assert.equal(flushed.total, 0)
})

test('退出之后后台任务尝试继续上传：不再使用旧 Token 发起网络请求', async () => {
  const calls = []
  const fetchImpl = (url, options) => {
    calls.push({ url, headers: options.headers || {} })
    return Promise.resolve({ status: 200, ok: true, json: async () => ({ success: true, version: 'v2' }) })
  }
  const { impl, manager } = setup({ fetchImpl })
  const result = clearSessionWithGuard({ storage: manager, storageImpl: impl, reason: 'logout' })
  assert.equal(result.ok, true)

  // 模拟页面残留代码在退出后继续编辑、定时推送、后台 hydrate 与 flush
  assert.equal(manager.set('heirlooms', [{ id: 9, title: '旧页面残留' }]), true)
  const pushResult = await manager.push('heirlooms', [{ id: 9, title: '旧页面残留' }])
  assert.equal(pushResult.ok, false)
  assert.equal(pushResult.reason, 'no-upload-channel')
  const hydrateResult = await manager.hydrate(true)
  assert.equal(hydrateResult.ok, false)
  assert.equal(hydrateResult.reason, 'no-upload-channel')
  const flushed = await manager.flushPending()
  assert.equal(flushed.ok, true)
  assert.equal(flushed.total, 0)
  assert.equal(calls.length, 0, '退出后不得再发出任何携带旧 Token 的请求')
  assert.equal(impl.getItem(TOKEN_KEY), null)
})
