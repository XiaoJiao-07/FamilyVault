// 账号隔离、归档失败闭锁与安全阻断页 —— 第五轮 P0-1 回归测试
//
// 运行：node --test tests/session-isolation.test.mjs
//
// 使用真实 StorageManager / sessionGuard，不依赖 Vue 运行时；
// mock 只模拟服务端 /api/data 的家庭归属与 localStorage 配额异常。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  StorageManager,
  ACTIVE_FAMILY_KEY,
  ISOLATION_BLOCK_KEY,
  scopeKey
} from '../src/utils/storage.js'
import {
  clearSessionWithGuard,
  persistSessionUserSafely,
  evaluateRouteAccess,
  TOKEN_KEY,
  USER_KEY,
  ISOLATION_PATH
} from '../src/utils/sessionGuard.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

class MemoryStorage {
  constructor() {
    this.map = new Map()
    this.failKeys = []
  }
  getItem(k) { return this.map.has(String(k)) ? this.map.get(String(k)) : null }
  setItem(k, v) {
    const key = String(k)
    if (this.failKeys.some(prefix => key.startsWith(prefix))) {
      throw new Error('QuotaExceededError: simulated localStorage quota failure')
    }
    this.map.set(key, String(v))
  }
  removeItem(k) { this.map.delete(String(k)) }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
}

const A_DATA = {
  family_members: [{ id: 1, name: 'A家祖父' }],
  time_capsules: [{ id: 9, title: 'A家的胶囊' }]
}
const B_DATA = {
  family_members: [{ id: 2, name: 'B家成员' }]
}
const A_USER = { id: 1, username: 'user_a', displayName: '账号 A' }
const B_USER = { id: 2, username: 'user_b', displayName: '账号 B' }

/** 直接读取 localStorage 中某家庭的原始作用域缓存（绕过 StorageManager 内存态） */
function rawScope(store, fid) {
  const prefix = scopeKey(String(fid), '')
  const out = {}
  for (let i = 0; i < store.length; i += 1) {
    const key = store.key(i)
    if (key && key.startsWith(prefix)) {
      out[key.substring(prefix.length)] = JSON.parse(store.getItem(key))
    }
  }
  return out
}

function entriesOf(data) {
  const out = {}
  for (const [k, value] of Object.entries(data)) {
    out[k] = { value, version: `v-${k}-1` }
  }
  return out
}

function createDataServer() {
  const data = {
    1: entriesOf(A_DATA),
    2: entriesOf(B_DATA)
  }
  const familyByToken = { 'token-A': 1, 'token-B': 2 }
  const state = {
    data,
    familyByToken,
    hydrateCalls: 0,
    failHydrate: false,
    failHydrateStatus: null,
    fetchImpl(url, options = {}) {
      if (url === '/api/data') {
        state.hydrateCalls += 1
        if (state.failHydrate) return Promise.reject(new Error('simulated network error'))
        if (state.failHydrateStatus) {
          return Promise.resolve({ status: state.failHydrateStatus, ok: false, json: async () => ({ success: false }) })
        }
        const token = options.headers?.['X-Auth-Token']
        const fid = familyByToken[token]
        if (!fid) return Promise.resolve({ status: 401, ok: false, json: async () => ({ success: false }) })
        return Promise.resolve({
          status: 200,
          ok: true,
          json: async () => ({ success: true, familyId: fid, data: data[fid] || {} })
        })
      }
      return Promise.resolve({ status: 404, ok: false, json: async () => ({ success: false }) })
    }
  }
  return state
}

async function setupA() {
  const store = new MemoryStorage()
  const server = createDataServer()
  store.setItem(TOKEN_KEY, 'token-A')
  store.setItem(USER_KEY, JSON.stringify(A_USER))
  store.setItem(ACTIVE_FAMILY_KEY, '1')
  const storage = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  const hydrated = await storage.hydrate(true)
  assert.equal(hydrated.ok, true)
  assert.deepEqual(storage.get('family_members'), A_DATA.family_members)
  return { store, server, storage }
}

function authStub(user, extra = {}) {
  return {
    calls: 0,
    async checkAuth() {
      this.calls += 1
      return { loggedIn: true, user }
    },
    ...extra
  }
}

/* ------------------------------ 验收场景 ------------------------------ */

test('A 退出归档成功 → B 登录 → 只读取 B 数据，A 数据保留在归档中', async () => {
  const { store, server, storage } = await setupA()

  const cleared = clearSessionWithGuard({ storage, storageImpl: store, reason: 'logout' })
  assert.equal(cleared.ok, true)
  assert.equal(store.getItem(TOKEN_KEY), null)
  assert.equal(store.getItem(USER_KEY), null)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), null)
  assert.equal(storage.isIsolationBlocked(), false)
  assert.equal(storage.getScopeSnapshot('1').family_members, undefined, '活动缓存已清空')
  const archives = storage.listArchives().filter(a => a.familyId === '1')
  assert.equal(archives.length, 1)
  assert.equal(archives[0].userId, 1)
  assert.deepEqual(archives[0].data.family_members, A_DATA.family_members)

  const loginB = persistSessionUserSafely({
    storage,
    storageImpl: store,
    token: 'token-B',
    user: B_USER,
    reason: 'login'
  })
  assert.equal(loginB.ok, true)
  assert.equal(store.getItem(TOKEN_KEY), 'token-B')
  assert.equal(JSON.parse(store.getItem(USER_KEY)).id, 2)

  const access = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI: authStub(B_USER), storage, storageImpl: store }
  )
  assert.equal(access.action, 'proceed')
  assert.equal(storage.getActiveFamilyId(), '2')
  assert.deepEqual(storage.get('family_members'), B_DATA.family_members)
  assert.equal(storage.get('time_capsules'), null, 'B 不得读到 A 的独有数据')
  assert.equal(store.getItem(scopeKey('2', 'time_capsules')), null)
  assert.equal(storage.listArchives().filter(a => a.familyId === '1')[0].data.time_capsules.length, 1, 'A 归档数据未丢')
})

test('A 退出归档失败 → onSessionCleared 返回失败、旧数据不删、B 登录被拒且刷新仍阻断业务页', async () => {
  const { store, server, storage } = await setupA()
  store.failKeys.push('familyvault__archive_')

  const cleared = clearSessionWithGuard({ storage, storageImpl: store, reason: 'logout' })
  assert.equal(cleared.ok, false)
  assert.equal(cleared.isolationBlocked, true)
  assert.equal(cleared.reason, 'archive-failed')
  assert.equal(store.getItem(TOKEN_KEY), null, '认证 token 已移除，停止当前会话')
  assert.equal(JSON.parse(store.getItem(USER_KEY)).id, 1, '保留旧用户线索用于归档恢复')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1', '归档失败不得清除活动指针')
  assert.deepEqual(rawScope(store, '1'), A_DATA, '归档失败不得删除旧作用域唯一副本')
  assert.ok(store.getItem(ISOLATION_BLOCK_KEY), '阻断标记已持久化')

  // B 登录尝试：必须拒绝写入 B 会话
  const loginB = persistSessionUserSafely({
    storage,
    storageImpl: store,
    token: 'token-B',
    user: B_USER,
    reason: 'login'
  })
  assert.equal(loginB.ok, false)
  assert.equal(loginB.isolationBlocked, true)
  assert.equal(store.getItem(TOKEN_KEY), null)
  assert.equal(JSON.parse(store.getItem(USER_KEY)).id, 1)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')

  // 刷新后（新 StorageManager，仅共享 localStorage）阻断态仍生效：守卫在认证/hydrate 前就重定向
  const reloaded = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  const auth = authStub(B_USER)
  const access = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI: auth, storage: reloaded, storageImpl: store }
  )
  assert.equal(access.action, 'redirect')
  assert.equal(access.path, ISOLATION_PATH)
  assert.equal(access.query.reason, 'isolation-pending')
  assert.equal(auth.calls, 0, '阻断态下不得先 hydrate/进入业务页')
  assert.equal(server.hydrateCalls, 1, '除初始 A hydrate 外没有新的 B hydrate')

  // 释放存储空间后重试：归档成功 → 清活动作用域 → 需要重新登录
  store.failKeys = []
  const retry = await reloaded.retryIsolationRecovery()
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(retry.requiresLogin, true)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), null)
  assert.equal(reloaded.isIsolationBlocked(), false)
  assert.deepEqual(reloaded.getScopeSnapshot('1'), {})
  const recoveredArchive = reloaded.listArchives().filter(a => a.familyId === '1').pop()
  assert.deepEqual(recoveredArchive.data, A_DATA)
  assert.equal(recoveredArchive.userId, 1, '归档仍需保留正确身份归属')

  const loginBAgain = persistSessionUserSafely({
    storage: reloaded,
    storageImpl: store,
    token: 'token-B',
    user: B_USER,
    reason: 'login'
  })
  assert.equal(loginBAgain.ok, true)
  const accessAfter = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI: authStub(B_USER), storage: reloaded, storageImpl: store }
  )
  assert.equal(accessAfter.action, 'proceed')
  assert.deepEqual(reloaded.get('family_members'), B_DATA.family_members)
  assert.equal(reloaded.get('time_capsules'), null)
})

test('hydrate 失败（网络错误）不得放行旧活动作用域，刷新后进入安全阻断页', async () => {
  const { store, server, storage } = await setupA()
  server.failHydrate = true

  // 模拟浏览器刷新：新 StorageManager 未 hydrate，但旧活动缓存仍在 localStorage
  const reloaded = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  const access = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI: authStub(A_USER), storage: reloaded, storageImpl: store }
  )
  assert.equal(access.action, 'redirect')
  assert.equal(access.path, ISOLATION_PATH)
  assert.equal(access.query.reason, 'network-error')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')
  assert.deepEqual(storage.getScopeSnapshot('1'), A_DATA, '失败不清理唯一数据副本')

  // 网络恢复后，从阻断页重试：归档成功后重新拉取当前账号 A 数据
  server.failHydrate = false
  const retry = await reloaded.retryIsolationRecovery()
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(reloaded.getActiveFamilyId(), '1')
  assert.deepEqual(reloaded.get('family_members'), A_DATA.family_members)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')
})

test('hydrate 发现家庭变化但归档失败：不放行、不写入新家庭数据，保留旧作用域与阻断态', async () => {
  const { store, server, storage } = await setupA()
  store.failKeys.push('familyvault__archive_')
  // 同一 token 的 membership 在服务端变为家庭 2，模拟跨设备加入/账号归属变化
  server.familyByToken['token-A'] = 2

  const reloaded = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  const access = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI: authStub(A_USER), storage: reloaded, storageImpl: store }
  )
  assert.equal(access.action, 'redirect')
  assert.equal(access.path, ISOLATION_PATH)
  assert.equal(access.query.reason, 'archive-failed')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1', '归档失败不切换作用域指针')
  assert.deepEqual(storage.getScopeSnapshot('1'), A_DATA)
  assert.equal(store.getItem(scopeKey('2', 'family_members')), null, '不得把 B 数据写入本地新家庭缓存')
  assert.equal(reloaded.isIsolationBlocked(), true)
})

test('localStorage 配额异常（归档与阻断标记都写失败）仍不能绕过隔离检查', async () => {
  const { store, server, storage } = await setupA()
  store.failKeys = ['familyvault__archive_', 'familyvault__isolation_block']

  const cleared = clearSessionWithGuard({ storage, storageImpl: store, reason: 'logout' })
  assert.equal(cleared.ok, false)
  assert.equal(cleared.isolationBlocked, true)
  assert.equal(store.getItem(ISOLATION_BLOCK_KEY), null, '配额满导致阻断标记也无法持久化')
  assert.equal(storage.isIsolationBlocked(), true, '内存阻断标记仍生效')
  assert.equal(store.getItem(TOKEN_KEY), null)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')
  assert.deepEqual(rawScope(store, '1'), A_DATA)
  assert.equal(JSON.parse(store.getItem(USER_KEY)).id, 1)

  // 刷新后内存阻断丢失：新登录仍必须因旧作用域归档失败而被拒绝
  const reloaded = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  assert.equal(reloaded.isIsolationBlocked(), false)
  const loginB = persistSessionUserSafely({
    storage: reloaded,
    storageImpl: store,
    token: 'token-B',
    user: B_USER,
    reason: 'login'
  })
  assert.equal(loginB.ok, false)
  assert.equal(loginB.isolationBlocked, true)
  assert.equal(store.getItem(TOKEN_KEY), null)
  assert.equal(JSON.parse(store.getItem(USER_KEY)).id, 1)

  // 极端假设：任何路径已把 B 的 token/user 写入，只要旧活动作用域仍在且归档失败，守卫仍阻断。
  // 重新创建一个新的 StorageManager 模拟再次刷新（阻断标记因配额未持久化，但活动旧作用域仍在）。
  const forcedReload = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  store.setItem(TOKEN_KEY, 'token-B')
  store.setItem(USER_KEY, JSON.stringify(B_USER))
  const access = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI: authStub(B_USER), storage: forcedReload, storageImpl: store }
  )
  assert.equal(access.action, 'redirect')
  assert.equal(access.path, ISOLATION_PATH)
  assert.equal(access.query.reason, 'archive-failed')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')
  assert.deepEqual(rawScope(store, '1'), A_DATA, 'A 的唯一副本仍在')
  assert.equal(store.getItem(scopeKey('2', 'family_members')), null, 'B 数据未写入本地，旧数据未泄漏')
  assert.equal(forcedReload.isIsolationBlocked(), true, 'hydrate 归档失败已重新写入内存阻断')
})

test('401/认证检查失败若归档失败，checkAuth 结果必须标记 isolationBlocked 并转阻断页', async () => {
  const access = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    {
      authAPI: { async checkAuth() { return { loggedIn: false, isolationBlocked: true, reason: 'archive-failed' } } },
      storage: new StorageManager({ storage: new MemoryStorage(), fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) }),
      storageImpl: new MemoryStorage()
    }
  )
  assert.equal(access.action, 'redirect')
  assert.equal(access.path, ISOLATION_PATH)
  assert.equal(access.query.reason, 'archive-failed')
})

test('路由与 API 接线核查：守卫检查 evaluateRouteAccess 与 hydrate 结果，页面具备恢复入口', () => {
  const router = readFileSync(path.join(__dirname, '../src/router/index.js'), 'utf8')
  const api = readFileSync(path.join(__dirname, '../src/utils/api.js'), 'utf8')
  const page = readFileSync(path.join(__dirname, '../src/pages/IsolationFailurePage.vue'), 'utf8')

  assert.ok(router.includes('evaluateRouteAccess'))
  assert.ok(router.includes("path: '/isolation-failure'"))
  assert.ok(router.includes('allowWhenIsolationBlocked: true'))
  assert.equal(router.includes('storage.onSessionCleared()'), false, '守卫不得忽略 onSessionCleared 返回值')
  assert.equal(router.includes('await storage.hydrate()'), false, '守卫不得直接忽略 hydrate 返回值')
  assert.ok(api.includes('clearSessionWithGuard'))
  assert.equal(/try \{ storage\.onSessionCleared\(\) \} catch/.test(api), false, 'clearSession 不得吞掉归档失败')
  assert.ok(page.includes('retryIsolationRecovery'))
  assert.ok(page.includes('exportPendingScope'))
})
