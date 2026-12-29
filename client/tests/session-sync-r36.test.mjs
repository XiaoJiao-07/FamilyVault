// 第三十六阶段任务 2：多标签页会话同步、监听器去重与旧页面失效单元测试
//
// 真实浏览器双页面同步由 e2e/session-csp-r36.test.mjs 验证；
// 本文件针对 storage 事件语义、上传取消、跳转去重与生命周期清理做确定性回归。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  StorageManager,
  ACTIVE_FAMILY_KEY,
  ISOLATION_BLOCK_KEY,
  scopeKey,
  scopedMetaKey
} from '../src/utils/storage.js'
import { clearSessionWithGuard, persistSessionUserSafely, TOKEN_KEY, USER_KEY } from '../src/utils/sessionGuard.js'
import { installSessionSync } from '../src/utils/sessionSync.js'

class MemoryStorage {
  constructor() { this.map = new Map() }
  getItem(k) { return this.map.has(String(k)) ? this.map.get(String(k)) : null }
  setItem(k, v) { this.map.set(String(k), String(v)) }
  removeItem(k) { this.map.delete(String(k)) }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
}

function createEnv({ fetchImpl = null } = {}) {
  const impl = new MemoryStorage()
  const manager = new StorageManager({ storage: impl, fetchImpl })
  const listeners = new Map()
  const windowImpl = {
    localStorage: impl,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event)
    },
    listenerCount(type) { return listeners.get(type)?.size || 0 }
  }
  const documentImpl = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {}
  }
  const routerCalls = []
  const router = {
    currentRoute: { value: { path: '/', query: {} } },
    replace(target) {
      routerCalls.push(target)
      this.currentRoute.value = { path: target.path, query: target.query || {} }
    }
  }
  const disposeSync = installSessionSync({ router, storageImpl: manager, windowImpl })
  return { impl, manager, windowImpl, documentImpl, router, routerCalls, disposeSync }
}

function seedSession(impl, { token = 'token-A', user = { id: 1, username: 'A' }, familyId = '11' } = {}) {
  impl.setItem(TOKEN_KEY, token)
  impl.setItem(USER_KEY, JSON.stringify(user))
  impl.setItem(ACTIVE_FAMILY_KEY, familyId)
  impl.setItem(scopeKey(familyId, 'family_members'), JSON.stringify([{ id: 1, name: 'A 家庭记录' }]))
  impl.setItem(scopedMetaKey(familyId), JSON.stringify({ family_members: 'v1' }))
}

function pendingFetch() {
  let onStart
  const started = new Promise(resolve => { onStart = resolve })
  const calls = []
  return {
    calls,
    started,
    fetchImpl(url, options) {
      calls.push({ url, options })
      onStart()
      return new Promise((_, reject) => {
        options.signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        }, { once: true })
      })
    }
  }
}

test('storage 监听只注册一次，页面卸载后完整移除；普通数据键变化不打断正常编辑', async () => {
  const network = pendingFetch()
  const { impl, manager, windowImpl, documentImpl, routerCalls, disposeSync } = createEnv({ fetchImpl: network.fetchImpl })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = windowImpl
  globalThis.document = documentImpl
  try {
    manager.bindLifecycle()
    manager.bindLifecycle()
    assert.equal(windowImpl.listenerCount('storage'), 1, '重复调用 bindLifecycle 不得重复注册 storage 监听')
    seedSession(impl)
    const task = manager.push('family_members', [{ id: 1, name: '正常编辑' }])
    await network.started
    assert.equal(manager.inFlight.size, 1)

    // 另一标签页更新了家庭数据键（非会话键）：不得触发会话失效，不得中断上传
    impl.setItem(scopeKey('11', 'heirlooms'), JSON.stringify([{ id: 8, title: '新传家宝' }]))
    windowImpl.dispatch('storage', { key: scopeKey('11', 'heirlooms'), oldValue: null, newValue: '[]' })
    assert.equal(manager.inFlight.size, 1)
    assert.equal(routerCalls.length, 0)
    assert.equal(manager.set('heirlooms', [{ id: 8, title: '本地编辑' }]), true)
    assert.equal(manager.timers.size, 1, '正常编辑的防抖上传仍应保留')

    manager.unbindLifecycle()
    assert.equal(windowImpl.listenerCount('storage'), 0)
    assert.equal(windowImpl.listenerCount('pagehide'), 0)
    assert.equal(windowImpl.listenerCount('online'), 0)
    await task
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    disposeSync()
  }
})

test('其他标签页删除 Token：立即终止旧会话上传并跳转登录，不循环跳转', async () => {
  const network = pendingFetch()
  const { impl, manager, windowImpl, documentImpl, routerCalls, disposeSync } = createEnv({ fetchImpl: network.fetchImpl })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = windowImpl
  globalThis.document = documentImpl
  try {
    manager.bindLifecycle()
    seedSession(impl)
    const task = manager.push('family_members', [{ id: 2, name: '未完成的旧上传' }])
    await network.started
    const epochBefore = manager.sessionEpoch

    impl.removeItem(TOKEN_KEY)
    windowImpl.dispatch('storage', { key: TOKEN_KEY, oldValue: 'token-A', newValue: null })
    const result = await task
    assert.equal(result.reason, 'session-invalidated')
    assert.ok(manager.sessionEpoch > epochBefore)
    assert.equal(manager.inFlight.size, 0)
    assert.equal(routerCalls.at(-1).path, '/login')
    assert.equal(impl.getItem(scopeKey('11', 'family_members')), JSON.stringify([{ id: 1, name: 'A 家庭记录' }]), '同步不得删除本地家庭数据')

    // 重复/连续同类事件不应产生循环跳转
    const count = routerCalls.length
    windowImpl.dispatch('storage', { key: TOKEN_KEY, oldValue: 'token-A', newValue: null })
    assert.equal(routerCalls.length, count)
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    disposeSync()
  }
})

test('其他标签页替换 Token：禁止继续使用旧账号缓存并取消上传', async () => {
  const network = pendingFetch()
  const { impl, manager, windowImpl, documentImpl, routerCalls, disposeSync } = createEnv({ fetchImpl: network.fetchImpl })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = windowImpl
  globalThis.document = documentImpl
  try {
    manager.bindLifecycle()
    seedSession(impl)
    const task = manager.push('family_members', [{ id: 3, name: '旧账号上传' }])
    await network.started
    impl.setItem(TOKEN_KEY, 'token-B')
    windowImpl.dispatch('storage', { key: TOKEN_KEY, oldValue: 'token-A', newValue: 'token-B' })
    assert.equal((await task).reason, 'session-invalidated')
    assert.equal(routerCalls.at(-1).path, '/login')
    assert.equal(manager.token(), 'token-B')
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    disposeSync()
  }
})

test('活动家庭指针变化：旧家庭页面失效、上传取消、本地编辑数据保留', async () => {
  const network = pendingFetch()
  const { impl, manager, windowImpl, documentImpl, router, routerCalls, disposeSync } = createEnv({ fetchImpl: network.fetchImpl })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = windowImpl
  globalThis.document = documentImpl
  try {
    manager.bindLifecycle()
    seedSession(impl)
    router.currentRoute.value = { path: '/heirloom', query: { focus: 'x' } }
    const task = manager.push('family_members', [{ id: 4, name: '旧家庭上传' }])
    await network.started
    impl.setItem(ACTIVE_FAMILY_KEY, '22')
    windowImpl.dispatch('storage', { key: ACTIVE_FAMILY_KEY, oldValue: '11', newValue: '22' })
    assert.equal((await task).reason, 'session-invalidated')
    assert.equal(routerCalls.at(-1).path, '/heirloom', '应重跑当前路由守卫而非直接登出')
    assert.equal(impl.getItem(scopeKey('11', 'family_members')), JSON.stringify([{ id: 1, name: 'A 家庭记录' }]))
    assert.equal(manager.getActiveFamilyId(), '22')
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    disposeSync()
  }
})

test('当前标签页自身会话变化：退出跳登录、账号切换成功不踢出、隔离阻断跳阻断页', () => {
  const { impl, manager, windowImpl, documentImpl, routerCalls, disposeSync } = createEnv()
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = windowImpl
  globalThis.document = documentImpl
  manager.bindLifecycle()
  try {
    seedSession(impl)
    const logout = clearSessionWithGuard({ storage: manager, storageImpl: impl })
    assert.equal(logout.ok, true)
    assert.equal(routerCalls.at(-1).path, '/login')

    // 同一账号相同 token 的常规路由检查不触发会话失效
    seedSession(impl)
    const epoch = manager.sessionEpoch
    const unchanged = persistSessionUserSafely({
      storage: manager,
      storageImpl: impl,
      user: { id: 1, username: 'A' },
      reason: 'route-check'
    })
    assert.equal(unchanged.ok, true)
    assert.equal(manager.sessionEpoch, epoch)
    assert.equal(routerCalls.length, 1)

    // 账号切换成功（新 token 写入）不应把用户踢回登录页
    const switched = persistSessionUserSafely({
      storage: manager,
      storageImpl: impl,
      token: 'token-B',
      user: { id: 2, username: 'B' },
      reason: 'login'
    })
    assert.equal(switched.ok, true)
    assert.ok(manager.sessionEpoch > epoch)
    assert.equal(routerCalls.length, 1)

    // 隔离阻断态写入后当前标签页刷新导航应被导向阻断页
    manager.markIsolationBlock({ reason: 'archive-failed' })
    windowImpl.dispatch('storage', { key: ISOLATION_BLOCK_KEY, oldValue: null, newValue: '{}' })
    assert.equal(routerCalls.at(-1).path, '/isolation-failure')
  } finally {
    manager.unbindLifecycle()
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    disposeSync()
  }
})
