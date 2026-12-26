// 第三十五阶段：Token 存储与退出登录回归、多标签页会话状态、客户端值大小预检
//
// 使用真实 StorageManager / sessionGuard 模块（Node 环境下不依赖 Vue），
// localStorage 以共享的 MemoryStorage 模拟同一浏览器源的多个标签页。
// 威胁模型与 Cookie 迁移设计见 docs/security/TOKEN_STORAGE_THREAT_MODEL.md。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  StorageManager,
  ACTIVE_FAMILY_KEY,
  MAX_FAMILY_VALUE_BYTES,
  familyValueByteLength,
  scopeKey
} from '../src/utils/storage.js'
import {
  clearSessionWithGuard,
  persistSessionUserSafely,
  evaluateRouteAccess,
  TOKEN_KEY,
  USER_KEY
} from '../src/utils/sessionGuard.js'

class MemoryStorage {
  constructor() { this.map = new Map() }
  getItem(k) { return this.map.has(String(k)) ? this.map.get(String(k)) : null }
  setItem(k, v) { this.map.set(String(k), String(v)) }
  removeItem(k) { this.map.delete(String(k)) }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
}

const USER_A = { id: 1, username: 'user_a', displayName: '账号 A' }

function sessionEntries(familyId) {
  const data = {
    family_members: [{ id: 7, name: '祖父' }],
    interview_sessions: [{ id: 's1', title: '小时候过年' }]
  }
  const out = {}
  for (const [k, value] of Object.entries(data)) out[k] = { value, version: `v-${familyId}-${k}` }
  return out
}

function createFetch(state) {
  state.calls = []
  return (url, options = {}) => {
    state.calls.push({ url, method: options.method || 'GET', headers: options.headers || {} })
    if (url === '/api/data') {
      return Promise.resolve({
        status: 200,
        ok: true,
        json: async () => ({ success: true, familyId: String(state.familyId), data: state.entries })
      })
    }
    return Promise.resolve({ status: 200, ok: true, json: async () => ({ success: true, version: `v-${state.familyId}-${state.calls.length}` }) })
  }
}

function authAPIReadingStore(store, user = USER_A) {
  return {
    async checkAuth() {
      if (!store.getItem(TOKEN_KEY)) return { loggedIn: false }
      return { loggedIn: true, user }
    }
  }
}

test('退出登录彻底清理本地认证状态：token/user/活动家庭指针清除、旧作用域归档、后续请求无令牌', async () => {
  const store = new MemoryStorage()
  store.setItem(TOKEN_KEY, 'token-A')
  store.setItem(USER_KEY, JSON.stringify(USER_A))
  store.setItem(ACTIVE_FAMILY_KEY, '1')
  const state = { familyId: 1, entries: sessionEntries(1) }
  const storage = new StorageManager({ storage: store, fetchImpl: createFetch(state) })
  const hydrated = await storage.hydrate(true)
  assert.equal(hydrated.ok, true)
  assert.deepEqual(storage.get('family_members'), [{ id: 7, name: '祖父' }])

  const cleared = clearSessionWithGuard({ storage, storageImpl: store, reason: 'logout' })
  assert.equal(cleared.ok, true)
  assert.equal(store.getItem(TOKEN_KEY), null, '令牌必须从本地存储清除')
  assert.equal(store.getItem(USER_KEY), null, '用户信息必须清除')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), null, '活动家庭指针必须清除')
  assert.equal(store.getItem(scopeKey('1', 'family_members')), null, '活动作用域缓存必须清理')
  assert.equal(storage.isIsolationBlocked(), false)
  assert.equal(storage.token(), '')
  assert.equal(storage.get('family_members'), null)
  const archives = storage.listArchives().filter(a => a.familyId === '1')
  assert.equal(archives.length, 1, '退出前数据必须保留归档副本（不丢数据）')
  assert.equal(archives[0].userId, 1)

  // 退出后任何数据请求/路由都应视为未登录，不能继续使用旧令牌
  const afterLogoutHydrate = await storage.hydrate(true)
  assert.equal(afterLogoutHydrate.ok, false)
  assert.equal(afterLogoutHydrate.reason, 'no-upload-channel')
  const access = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI: authAPIReadingStore(store), storage, storageImpl: store }
  )
  assert.equal(access.action, 'redirect')
  assert.equal(access.path, '/login')
})

test('多标签页共享存储：A 标签退出后 B 标签令牌/数据立即不可用，下一次鉴权路由必须回登录页', async () => {
  const sharedStore = new MemoryStorage()
  sharedStore.setItem(TOKEN_KEY, 'token-A')
  sharedStore.setItem(USER_KEY, JSON.stringify(USER_A))
  sharedStore.setItem(ACTIVE_FAMILY_KEY, '1')
  const stateA = { familyId: 1, entries: sessionEntries(1) }
  const fetchA = createFetch(stateA)
  const stateB = { familyId: 1, entries: sessionEntries(1) }
  const fetchB = createFetch(stateB)
  // 两个标签页各自拥有 StorageManager 实例，但共享同一 localStorage（同一浏览器源）
  const tabA = new StorageManager({ storage: sharedStore, fetchImpl: fetchA })
  const tabB = new StorageManager({ storage: sharedStore, fetchImpl: fetchB })
  assert.equal((await tabA.hydrate(true)).ok, true)
  assert.equal((await tabB.hydrate(true)).ok, true)
  assert.deepEqual(tabB.get('family_members'), [{ id: 7, name: '祖父' }])

  // A 标签退出：清除共享令牌/活动指针并归档旧作用域
  const cleared = clearSessionWithGuard({ storage: tabA, storageImpl: sharedStore, reason: 'logout' })
  assert.equal(cleared.ok, true)
  assert.equal(sharedStore.getItem(TOKEN_KEY), null)

  // B 标签的每次读取/请求都基于共享存储中的当前令牌：已无令牌
  assert.equal(tabB.token(), '')
  assert.equal(tabB.get('family_members'), null, 'B 标签不得继续读到已清理的活动家庭数据')
  assert.equal(tabB.currentUser(), null)
  const bPush = await tabB.push('family_members', [{ id: 99 }])
  assert.equal(bPush.ok, false)
  assert.equal(bPush.reason, 'no-upload-channel')
  assert.equal(stateB.calls.some(c => String(c.url).startsWith('/api/data/')), false, '无令牌时 B 标签不得发起写入请求')

  const accessB = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI: authAPIReadingStore(sharedStore), storage: tabB, storageImpl: sharedStore }
  )
  assert.equal(accessB.action, 'redirect')
  assert.equal(accessB.path, '/login', 'B 标签下一次路由鉴权必须跳转登录页')

  // 说明：本阶段未监听 window storage 事件主动通知/清理其它标签页的已渲染 DOM/内存状态；
  // 该残余风险（退出后其它标签页已显示内容不会瞬时消失，直到路由/请求/刷新）记录在威胁模型中。
})

test('客户端值大小预检：超过 2 MiB 的数据不发起网络请求并返回 payload-too-large；正常值可上传', async () => {
  assert.equal(MAX_FAMILY_VALUE_BYTES, 2 * 1024 * 1024)
  assert.equal(familyValueByteLength('汉'), Buffer.byteLength(JSON.stringify('汉'), 'utf8'))

  const store = new MemoryStorage()
  store.setItem(TOKEN_KEY, 'token-A')
  store.setItem(USER_KEY, JSON.stringify(USER_A))
  store.setItem(ACTIVE_FAMILY_KEY, '1')
  const state = { familyId: 1, entries: sessionEntries(1) }
  const fetchImpl = createFetch(state)
  const storage = new StorageManager({ storage: store, fetchImpl })
  assert.equal(storage.getActiveFamilyId(), '1')

  const tooBig = 'a'.repeat(MAX_FAMILY_VALUE_BYTES) // 序列化后超过 2 MiB
  const rejected = await storage.push('oversize_key', tooBig)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'payload-too-large')
  assert.equal(rejected.status, 413)
  assert.equal(state.calls.filter(c => c.method === 'PUT').length, 0, '超限数据不得发起 PUT 请求')
  assert.equal(storage.get('oversize_key'), null, '未通过 set 的假数据不应落本地')

  const okResult = await storage.push('family_members', [{ id: 7, name: '祖父' }])
  assert.equal(okResult.ok, true)
  assert.equal(state.calls.filter(c => c.method === 'PUT').length, 1)
})
