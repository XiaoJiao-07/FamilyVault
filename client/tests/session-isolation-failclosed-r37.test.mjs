// 第三十七阶段任务 1/2/3：会话阻断彻底闭环与上传系统硬门禁真实回归
//
// 使用真实 StorageManager / sessionGuard / api.syncAPI；通过可控故障注入的真实存储接口模拟异常，
// 覆盖账号切换归档失败、Token 残留、阻断态所有上传入口、配额耗尽、恢复后重新登录与正常同步。

import test from 'node:test'
import assert from 'node:assert/strict'

import storageSingleton, {
  StorageManager,
  ACTIVE_FAMILY_KEY,
  ISOLATION_BLOCK_KEY,
  scopeKey,
  scopedMetaKey
} from '../src/utils/storage.js'
import {
  clearSessionWithGuard,
  evaluateRouteAccess,
  persistSessionUserSafely,
  ISOLATION_PATH,
  TOKEN_KEY,
  USER_KEY
} from '../src/utils/sessionGuard.js'
import { syncAPI } from '../src/utils/api.js'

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

const USER_A = { id: 1, username: 'userA', displayName: 'A 账号' }
const USER_B = { id: 2, username: 'userB', displayName: 'B 账号' }
const FAMILY_A = '11'
const FAMILY_B = '22'
const A_DATA = [{ id: 1, name: '祖父' }]

function setup({ fetchImpl = null, onFetch = null } = {}) {
  const impl = new FaultyStorage()
  const calls = []
  const fetch = fetchImpl || ((url, options) => {
    calls.push({ url, options })
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, version: 'v2', familyId: FAMILY_B, data: {} }) })
  })
  const manager = new StorageManager({ storage: impl, fetchImpl: fetch })
  impl.setItem(TOKEN_KEY, 'token-A')
  impl.setItem(USER_KEY, JSON.stringify(USER_A))
  impl.setItem(ACTIVE_FAMILY_KEY, FAMILY_A)
  impl.setItem(scopeKey(FAMILY_A, 'family_members'), JSON.stringify(A_DATA))
  impl.setItem(scopedMetaKey(FAMILY_A), JSON.stringify({ family_members: 'v1' }))
  if (onFetch) onFetch(manager, impl)
  return { impl, manager, calls }
}

function failArchive(impl) {
  impl.faults.setItem = (k) => k.startsWith('familyvault__archive_')
}

function blockByFailedSwitch(impl, manager) {
  failArchive(impl)
  const result = persistSessionUserSafely({
    storage: manager,
    storageImpl: impl,
    token: 'token-B',
    user: USER_B,
    reason: 'login'
  })
  assert.equal(result.ok, false)
  assert.equal(result.isolationBlocked, true)
  assert.equal(manager.isIsolationBlocked(), true)
  return result
}

function archiveKeys(impl) {
  return [...impl.map.keys()].filter(k => k.startsWith('familyvault__archive_'))
}

// api.js 使用 storage 单例；Node 环境下需将其后端绑定到本用例的故障注入存储，
// 与真实浏览器中「单例 store === window.localStorage」的接线保持一致。
async function withGlobalLocalStorage(impl, fn, manager = null) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage')
  const previous = globalThis.localStorage
  const prevStore = storageSingleton.store
  const prevMemory = storageSingleton.isolationBlockMemory
  globalThis.localStorage = impl
  storageSingleton.store = impl
  storageSingleton.isolationBlockMemory = manager ? manager.isolationBlockMemory : null
  try { return await fn() } finally {
    if (had) globalThis.localStorage = previous
    else delete globalThis.localStorage
    storageSingleton.store = prevStore
    storageSingleton.isolationBlockMemory = prevMemory
  }
}

test('复合场景 1-5：A 登录态切换 B 且 A 归档写入失败 → 旧 Token 清除、B Token 不写入、A 数据完整保留、阻断页可达', async () => {
  const { impl, manager } = setup()
  const result = blockByFailedSwitch(impl, manager)
  assert.equal(result.reason, 'archive-failed')
  assert.equal(result.tokenCleared, true)
  assert.equal(result.userCleared, false)
  assert.equal(result.blockPersisted, true)
  assert.equal(impl.getItem(TOKEN_KEY), null, '旧 Token 必须清除，不得留在本地')
  assert.equal(JSON.parse(impl.getItem(USER_KEY)).id, USER_A.id, '保留旧 USER_KEY 供恢复')
  assert.equal(impl.getItem(ACTIVE_FAMILY_KEY), FAMILY_A, '保留活动家庭指针')
  assert.equal(impl.getItem(scopeKey(FAMILY_A, 'family_members')), JSON.stringify(A_DATA), 'A 的唯一数据副本必须保留')
  assert.equal(archiveKeys(impl).length, 0, '归档失败不得写入残缺归档')
  assert.equal(impl.getItem(ISOLATION_BLOCK_KEY) != null, true)

  const blocked = await evaluateRouteAccess({ path: '/', meta: { requiresAuth: true } }, {
    authAPI: { checkAuth: async () => ({ loggedIn: false }) },
    storage: manager,
    storageImpl: impl
  })
  assert.equal(blocked.action, 'redirect')
  assert.equal(blocked.path, ISOLATION_PATH)
  assert.equal(blocked.query.reason, 'isolation-pending')
  const recovery = await evaluateRouteAccess({ path: ISOLATION_PATH, meta: { allowWhenIsolationBlocked: true } }, {
    authAPI: { checkAuth: async () => ({ loggedIn: false }) },
    storage: manager,
    storageImpl: impl
  })
  assert.equal(recovery.action, 'proceed', '隔离恢复页必须可进入')
})

test('账号切换时 onSessionCleared 抛异常 → 清理旧 Token、保留 A 数据与阻断态、拒绝 B Token', () => {
  const { impl, manager } = setup()
  manager.onSessionCleared = () => { throw new Error('archive unexpected boom') }
  const result = persistSessionUserSafely({
    storage: manager,
    storageImpl: impl,
    token: 'token-B',
    user: USER_B,
    reason: 'login'
  })
  assert.equal(result.ok, false)
  assert.equal(result.isolationBlocked, true)
  assert.equal(result.reason, 'archive-failed')
  assert.equal(result.tokenCleared, true)
  assert.equal(impl.getItem(TOKEN_KEY), null)
  assert.equal(JSON.parse(impl.getItem(USER_KEY)).id, USER_A.id)
  assert.equal(impl.getItem(ACTIVE_FAMILY_KEY), FAMILY_A)
  assert.equal(impl.getItem(scopeKey(FAMILY_A, 'family_members')), JSON.stringify(A_DATA))
  assert.equal(manager.isIsolationBlocked(), true)
})

test('阻断状态下调用 storage.set()：拒绝写入本地数据且不创建上传任务', () => {
  const { impl, manager, calls } = setup()
  blockByFailedSwitch(impl, manager)
  assert.equal(manager.set('heirlooms', [{ id: 9, title: '阻断期编辑' }]), false)
  assert.equal(impl.getItem(scopeKey(FAMILY_A, 'heirlooms')), null)
  assert.equal(manager.timers.size, 0)
  assert.equal(manager.inFlight.size, 0)
  assert.equal(calls.length, 0)
})

test('阻断状态下调用 schedule()：不创建定时上传、不进入 deferredWrites', async () => {
  const { impl, manager, calls } = setup()
  blockByFailedSwitch(impl, manager)
  manager.schedule('family_members', A_DATA)
  assert.equal(manager.timers.size, 0)
  assert.equal(manager.deferredWrites.size, 0)
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(calls.length, 0)
})

test('阻断状态下调用 push()：数据层直接拒绝，不发起网络请求', async () => {
  const { impl, manager, calls } = setup()
  blockByFailedSwitch(impl, manager)
  const result = await manager.push('family_members', A_DATA)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'isolation-blocked')
  assert.equal(calls.length, 0)
})

test('阻断状态下调用 hydrate()：数据层 fail-closed，不发起 GET /api/data', async () => {
  const { impl, manager, calls } = setup()
  blockByFailedSwitch(impl, manager)
  const result = await manager.hydrate(true)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'isolation-blocked')
  assert.equal(calls.length, 0)
})

test('阻断状态下调用 flushPending()：取消既有定时任务且不补发旧上传', async () => {
  const { impl, manager, calls } = setup()
  // 先在正常态排入定时上传，再触发阻断
  manager.schedule('family_members', A_DATA)
  assert.equal(manager.timers.size, 1)
  blockByFailedSwitch(impl, manager)
  const result = await manager.flushPending()
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'isolation-blocked')
  assert.equal(manager.timers.size, 0)
  assert.equal(calls.length, 0)
})

test('旧页面异步回调在阻断后尝试上传：在途请求中止、后续 set/push/syncAPI 均被阻止', async () => {
  let abortResolve
  const aborted = new Promise(resolve => { abortResolve = resolve })
  const calls = []
  const fetchImpl = (url, options) => {
    calls.push({ url, options })
    return new Promise((_, reject) => {
      options.signal?.addEventListener('abort', () => {
        abortResolve()
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      }, { once: true })
    })
  }
  const { impl, manager } = setup({ fetchImpl })
  const task = manager.push('family_members', A_DATA)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(manager.activeControllers.size, 1)
  blockByFailedSwitch(impl, manager)
  await aborted
  const pushed = await task
  assert.equal(pushed.ok, false)
  assert.ok(['session-invalidated', 'isolation-blocked'].includes(pushed.reason))

  await withGlobalLocalStorage(impl, async () => {
    assert.equal(manager.set('heirlooms', [{ id: 9, title: '旧页面回调' }]), false)
    const p = await manager.push('heirlooms', [{ id: 9, title: '旧页面回调' }])
    assert.equal(p.reason, 'isolation-blocked')
    const h = await manager.hydrate(true)
    assert.equal(h.reason, 'isolation-blocked')
    const f = await manager.flushPending()
    assert.equal(f.reason, 'isolation-blocked')
    const apiUpload = await syncAPI.uploadData('heirlooms', [{ id: 9, title: '旧页面回调' }])
    assert.equal(apiUpload.success, false)
    assert.equal(apiUpload.reason, 'isolation-blocked')
    const apiAll = await syncAPI.syncAllData({ heirlooms: [{ id: 9 }] })
    assert.equal(apiAll.success, false)
    assert.equal(apiAll.reason, 'isolation-blocked')
  })
  assert.equal(calls.length, 1, '阻断后不得再发出任何新请求')
})

test('Token 清理失败时仍返回结构化错误，且后台任何上传路径均被阻止', async () => {
  const { impl, manager, calls } = setup()
  impl.faults.removeItem = (k) => k === TOKEN_KEY
  failArchive(impl)
  const result = persistSessionUserSafely({
    storage: manager,
    storageImpl: impl,
    token: 'token-B',
    user: USER_B,
    reason: 'login'
  })
  assert.equal(result.ok, false)
  assert.equal(result.isolationBlocked, true)
  assert.equal(result.reason, 'session-clear-failed')
  assert.equal(result.tokenCleared, false)
  assert.equal(impl.getItem(TOKEN_KEY), 'token-A', 'Token 清理失败时如实反映，不伪装成功')
  assert.equal(manager.isIsolationBlocked(), true, '内存阻断仍生效')
  assert.equal(impl.getItem(scopeKey(FAMILY_A, 'family_members')), JSON.stringify(A_DATA))

  await withGlobalLocalStorage(impl, async () => {
    assert.equal(manager.set('heirlooms', [{ id: 9 }]), false)
    manager.schedule('family_members', A_DATA)
    assert.equal((await manager.push('family_members', A_DATA)).reason, 'isolation-blocked')
    assert.equal((await manager.hydrate(true)).reason, 'isolation-blocked')
    assert.equal((await manager.flushPending()).reason, 'isolation-blocked')
    assert.equal((await syncAPI.uploadData('family_members', A_DATA)).reason, 'isolation-blocked')
  })
  assert.equal(calls.length, 0)
})

test('localStorage 配额耗尽：阻断标记无法落盘时仍保持内存阻断，禁止一切上传', async () => {
  const { impl, manager, calls } = setup()
  impl.faults.setItem = () => true
  const result = persistSessionUserSafely({
    storage: manager,
    storageImpl: impl,
    token: 'token-B',
    user: USER_B,
    reason: 'login'
  })
  assert.equal(result.ok, false)
  assert.equal(result.blockPersisted, false)
  assert.equal(result.tokenCleared, true)
  assert.equal(impl.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(manager.isIsolationBlocked(), true, '内存阻断兜底必须生效')
  assert.equal(impl.getItem(TOKEN_KEY), null)
  assert.equal(impl.getItem(scopeKey(FAMILY_A, 'family_members')), JSON.stringify(A_DATA))
  await withGlobalLocalStorage(impl, async () => {
    assert.equal(manager.set('heirlooms', [{ id: 9 }]), false)
    assert.equal((await manager.push('family_members', A_DATA)).reason, 'isolation-blocked')
    assert.equal((await manager.hydrate(true)).reason, 'isolation-blocked')
    assert.equal((await manager.flushPending()).reason, 'isolation-blocked')
    assert.equal((await syncAPI.uploadData('family_members', A_DATA)).reason, 'isolation-blocked')
  }, manager)
  assert.equal(calls.length, 0)
})

test('syncAPI 硬门禁：阻断后 uploadData/syncAllData/downloadData 全部拒绝且不发请求', async () => {
  const { impl, manager, calls } = setup()
  blockByFailedSwitch(impl, manager)
  await withGlobalLocalStorage(impl, async () => {
    const upload = await syncAPI.uploadData('family_members', A_DATA)
    assert.equal(upload.success, false)
    assert.equal(upload.reason, 'isolation-blocked')
    const all = await syncAPI.syncAllData({ family_members: A_DATA, heirlooms: [] })
    assert.equal(all.success, false)
    assert.equal(all.reason, 'isolation-blocked')
    const download = await syncAPI.downloadData('family_members')
    assert.equal(download.success, false)
    assert.equal(download.reason, 'isolation-blocked')
    assert.equal(calls.length, 0, '阻断后 axios 不得再发出任何家庭数据请求')
  }, manager)
})

test('隔离恢复成功后重新登录：B 会话 hydrate 与正常上传恢复', async () => {
  const { impl, manager, calls } = setup()
  blockByFailedSwitch(impl, manager)
  impl.faults.setItem = null
  const retry = await manager.retryIsolationRecovery()
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(retry.requiresLogin, true, '恢复后必须重新登录')
  assert.equal(manager.isIsolationBlocked(), false)
  assert.equal(impl.getItem(TOKEN_KEY), null)
  assert.equal(impl.getItem(ACTIVE_FAMILY_KEY), null)
  const archive = archiveKeys(impl).map(k => JSON.parse(impl.getItem(k))).find(a => a.familyId === FAMILY_A)
  assert.deepEqual(archive.data.family_members, A_DATA, 'A 的旧家庭数据完整归档')

  const loginB = persistSessionUserSafely({
    storage: manager,
    storageImpl: impl,
    token: 'token-B',
    user: USER_B,
    reason: 'login'
  })
  assert.equal(loginB.ok, true)
  assert.equal(impl.getItem(TOKEN_KEY), 'token-B')
  const hydrated = await manager.hydrate(true)
  assert.equal(hydrated.ok, true)
  assert.equal(manager.getActiveFamilyId(), FAMILY_B)
  assert.equal(manager.set('heirlooms', [{ id: 9, title: '恢复后正常编辑' }]), true)
  const flushed = await manager.flushPending()
  assert.equal(flushed.ok, true)
  assert.ok(calls.some(c => c.url === '/api/data' && c.options.headers['X-Auth-Token'] === 'token-B'), '恢复后使用新 Token hydrate')
  assert.ok(calls.some(c => c.url === '/api/data/heirlooms' && c.options.headers['X-Auth-Token'] === 'token-B'), '恢复后使用新 Token 上传')
})

test('401 / 退出 / 注册登录 / 路由守卫在阻断态下行为一致', async () => {
  const { impl, manager } = setup()
  blockByFailedSwitch(impl, manager)

  // 401 与退出共用 clearSessionWithGuard：不得清除旧数据或伪装成功
  const cleared = clearSessionWithGuard({ storage: manager, storageImpl: impl, reason: 'unauthorized' })
  assert.equal(cleared.ok, false)
  assert.equal(cleared.isolationBlocked, true)
  assert.equal(cleared.reason, 'archive-failed')
  assert.equal(impl.getItem(scopeKey(FAMILY_A, 'family_members')), JSON.stringify(A_DATA))

  // 登录/注册共用 persistSessionUserSafely：阻断态下拒绝写入
  const login = persistSessionUserSafely({ storage: manager, storageImpl: impl, token: 'token-C', user: { id: 3 }, reason: 'login' })
  assert.equal(login.ok, false)
  assert.equal(login.isolationBlocked, true)
  assert.equal(impl.getItem(TOKEN_KEY), null)

  // 路由守卫：业务页重定向阻断页，阻断页可进入
  const business = await evaluateRouteAccess({ path: '/heirloom', meta: { requiresAuth: true } }, {
    authAPI: { checkAuth: async () => ({ loggedIn: false, isolationBlocked: true }) },
    storage: manager,
    storageImpl: impl
  })
  assert.equal(business.action, 'redirect')
  assert.equal(business.path, ISOLATION_PATH)
  const recovery = await evaluateRouteAccess({ path: ISOLATION_PATH, meta: { allowWhenIsolationBlocked: true } }, {
    authAPI: { checkAuth: async () => ({ loggedIn: false }) },
    storage: manager,
    storageImpl: impl
  })
  assert.equal(recovery.action, 'proceed')
})

test('切换屏障期间：已发出的旧家庭在途上传允许完成并被 flushPending 等待，新上传入口仍被拒绝', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let fetchCalls = 0
  const { impl, manager } = setup({
    fetchImpl: async () => {
      fetchCalls += 1
      await gate
      return { ok: true, status: 200, json: async () => ({ success: true, version: 'v2' }) }
    }
  })
  const pending = manager.push('family_members', [{ id: 2 }])
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(fetchCalls, 1, '旧上传应已在切换前发出')
  assert.equal(manager.beginSwitch().ok, true)
  // 切换屏障开启后新的上传入口仍必须被数据层拒绝
  const blockedNew = await manager.push('heirlooms', [{ id: 3 }])
  assert.equal(blockedNew.ok, false)
  assert.equal(blockedNew.reason, 'switch-in-progress')
  // 加入家庭流程通过 flushPending(allowDuringSwitch) 等待既有旧上传完成，不得误判为失败
  const flushing = manager.flushPending({ allowDuringSwitch: true })
  release()
  const flushed = await flushing
  assert.equal(flushed.ok, true, JSON.stringify(flushed))
  assert.equal(flushed.succeeded, 1)
  const done = await pending
  assert.equal(done.ok, true, JSON.stringify(done))
  manager.endSwitch()
  assert.equal(fetchCalls, 1, '屏障期间新 push 不得发出网络请求')
  assert.equal(impl.getItem(TOKEN_KEY), 'token-A')
})
