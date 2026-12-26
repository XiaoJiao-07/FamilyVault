// 第三十八阶段任务 2：跨标签页极端故障场景（单元层面确定性回归）
//
// 覆盖：
// 1. 归档失败同时 Token 清理失败且隔离阻断标记无法写入 localStorage：本标签页仍 fail-closed（内存阻断）；
// 2. BroadcastChannel 即时通报：阻断标记未持久化时，其他标签页采纳内存阻断副本、跳转阻断页并拒绝写入；
// 3. 标签页休眠漏收 storage 事件后恢复：比对待共享存储中的阻断标记/Token 并失效旧页面；
// 4. 恢复可见时服务端会话复核：旧 Token 已被撤销时离开旧页面；
// 5. 广播消息不盲信：接收方最终仍以共享状态为准（持久化阻断标记存在时即使消息未标记阻断也进入阻断态）。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  StorageManager,
  ACTIVE_FAMILY_KEY,
  ISOLATION_BLOCK_KEY,
  scopeKey,
  scopedMetaKey
} from '../src/utils/storage.js'
import { clearSessionWithGuard, TOKEN_KEY, USER_KEY, ISOLATION_PATH } from '../src/utils/sessionGuard.js'
import { installSessionSync } from '../src/utils/sessionSync.js'

class SharedStore {
  constructor() { this.map = new Map() }
}

class TabStorage {
  constructor(shared, faults = {}) {
    this.shared = shared
    this.faults = faults
  }
  getItem(k) {
    const key = String(k)
    if (this.faults.getItem && this.faults.getItem(key)) throw new Error('getItem failed')
    return this.shared.map.has(key) ? this.shared.map.get(key) : null
  }
  setItem(k, v) {
    const key = String(k)
    if (this.faults.setItem && this.faults.setItem(key, String(v))) {
      const error = new Error('QuotaExceededError')
      error.name = 'QuotaExceededError'
      throw error
    }
    this.shared.map.set(key, String(v))
  }
  removeItem(k) {
    const key = String(k)
    if (this.faults.removeItem && this.faults.removeItem(key)) throw new Error('removeItem failed')
    this.shared.map.delete(key)
  }
  key(i) { return [...this.shared.map.keys()][i] ?? null }
  get length() { return this.shared.map.size }
}

function seed(shared, { token = 'token-A', user = { id: 1, username: 'A' }, familyId = '11' } = {}) {
  shared.map.set(TOKEN_KEY, token)
  shared.map.set(USER_KEY, JSON.stringify(user))
  shared.map.set(ACTIVE_FAMILY_KEY, familyId)
  shared.map.set(scopeKey(familyId, 'family_members'), JSON.stringify([{ id: 1, name: 'A 家庭记录' }]))
  shared.map.set(scopedMetaKey(familyId), JSON.stringify({ family_members: 'v1' }))
}

function makeRouter() {
  const calls = []
  const router = {
    currentRoute: { value: { path: '/heirloom', query: {} } },
    replace(target) {
      calls.push(target)
      router.currentRoute.value = { path: target.path, query: target.query || {} }
    }
  }
  return { router, calls }
}

function makeWindow(impl) {
  return {
    localStorage: impl,
    addEventListener() {},
    removeEventListener() {}
  }
}

function flush() {
  return new Promise(resolve => setTimeout(resolve, 15))
}

class FakeChannelBus {
  constructor() { this.channels = new Set() }
  factory() {
    const bus = this
    return function FakeBroadcastChannel(name) {
      const ch = {
        name,
        onmessage: null,
        closed: false,
        postMessage(data) {
          const copy = JSON.parse(JSON.stringify(data))
          for (const target of bus.channels) {
            if (target === ch || target.closed) continue
            setTimeout(() => {
              if (!target.closed && typeof target.onmessage === 'function') target.onmessage({ data: copy })
            }, 0)
          }
        },
        close() {
          ch.closed = true
          bus.channels.delete(ch)
        }
      }
      bus.channels.add(ch)
      return ch
    }
  }
}

test('极端场景 1：归档失败 + Token 移除失败 + 阻断标记写入失败，本标签页仍以内存阻断保持 fail-closed', () => {
  const shared = new SharedStore()
  seed(shared)
  const tab = new TabStorage(shared, {
    setItem: key => key.startsWith('familyvault__archive_') || key === ISOLATION_BLOCK_KEY,
    removeItem: key => key === TOKEN_KEY
  })
  const manager = new StorageManager({ storage: tab, fetchImpl: null })
  const { router, calls } = makeRouter()
  const dispose = installSessionSync({ router, storageImpl: manager, windowImpl: makeWindow(tab) })
  try {
    const result = clearSessionWithGuard({ storage: manager, storageImpl: tab, reason: 'logout' })
    assert.equal(result.ok, false)
    assert.equal(result.tokenCleared, false, 'Token 清理失败必须如实报告')
    assert.equal(result.blockPersisted, false, '阻断标记写入失败必须如实报告')
    assert.equal(manager.isIsolationBlocked(), true, '内存阻断必须立即可见')
    assert.equal(shared.map.has(ISOLATION_BLOCK_KEY), false)
    assert.equal(shared.map.get(TOKEN_KEY), 'token-A', 'Token 物理残留用于验证内存阻断兜底')
    assert.equal(manager.set('heirlooms', [{ id: 9, title: '阻断期间禁止写入' }]), false)
    assert.equal(manager.uploadGuard('11', 'token-A', manager.sessionEpoch), 'isolation-blocked')
    assert.equal(shared.map.has(scopeKey('11', 'heirlooms')), false, '阻断期间不得污染待归档的唯一副本')
    assert.equal(calls.at(-1).path, ISOLATION_PATH)
  } finally {
    dispose()
  }
})

test('极端场景 2：阻断标记无法持久化且 Token 残留时，BroadcastChannel 使另一标签页立即进入阻断态并拒绝写数据', async () => {
  const shared = new SharedStore()
  seed(shared)
  const bus = new FakeChannelBus()
  const Channel = bus.factory()
  const tabA = new TabStorage(shared, {
    setItem: key => key.startsWith('familyvault__archive_') || key === ISOLATION_BLOCK_KEY,
    removeItem: key => key === TOKEN_KEY
  })
  const tabB = new TabStorage(shared)
  const managerA = new StorageManager({ storage: tabA, fetchImpl: null })
  const managerB = new StorageManager({ storage: tabB, fetchImpl: null })
  const a = makeRouter()
  const b = makeRouter()
  const disposeA = installSessionSync({ router: a.router, storageImpl: managerA, windowImpl: makeWindow(tabA), BroadcastChannelImpl: Channel })
  const disposeB = installSessionSync({ router: b.router, storageImpl: managerB, windowImpl: makeWindow(tabB), BroadcastChannelImpl: Channel })
  try {
    const result = clearSessionWithGuard({ storage: managerA, storageImpl: tabA, reason: 'logout' })
    assert.equal(result.ok, false)
    assert.equal(result.blockPersisted, false)
    await flush()

    // 共享存储中确实没有任何阻断标记；另一标签页仅凭广播也必须 fail-closed
    assert.equal(shared.map.has(ISOLATION_BLOCK_KEY), false)
    assert.equal(managerB.isIsolationBlocked(), true, '其他标签页必须采纳内存阻断副本')
    assert.equal(b.calls.at(-1).path, ISOLATION_PATH, '其他标签页必须跳转隔离阻断页')
    assert.equal(managerB.set('heirlooms', [{ id: 10, title: '旧页面继续编辑' }]), false)
    assert.equal(managerB.uploadGuard('11', 'token-A', managerB.sessionEpoch), 'isolation-blocked')
    assert.equal(shared.map.has(scopeKey('11', 'heirlooms')), false)
    assert.equal(shared.map.get(scopeKey('11', 'family_members')), JSON.stringify([{ id: 1, name: 'A 家庭记录' }]), '旧数据唯一副本必须保留')
  } finally {
    disposeA()
    disposeB()
  }
})

test('极端场景 3：标签页休眠漏收 storage 事件，恢复可见时比对待共享存储并失效旧页面', () => {
  const shared = new SharedStore()
  seed(shared)
  const tab = new TabStorage(shared)
  const manager = new StorageManager({ storage: tab, fetchImpl: null })
  const { router, calls } = makeRouter()
  const dispose = installSessionSync({ router, storageImpl: manager, windowImpl: makeWindow(tab) })
  try {
    // 其他标签页归档失败：持久化阻断标记存在、Token 因清理失败仍残留；本标签页未收到 storage 事件
    shared.map.set(ISOLATION_BLOCK_KEY, JSON.stringify({ reason: 'archive-failed', source: 'logout', familyId: '11' }))
    assert.equal(manager.isIsolationBlocked(), true, '读取共享存储即可发现持久化阻断标记')
    const outcome = manager.revalidateSessionState()
    assert.equal(outcome, 'isolation-blocked')
    assert.equal(calls.at(-1).path, ISOLATION_PATH)

    // 再次恢复且状态未变化：不得重复触发失效/跳转循环
    const before = calls.length
    assert.equal(manager.revalidateSessionState(), null)
    assert.equal(calls.length, before)

    // 另一种休眠场景：其他标签页清除了 Token，本标签页漏收 token-deleted 事件
    const shared2 = new SharedStore()
    seed(shared2)
    const tab2 = new TabStorage(shared2)
    const manager2 = new StorageManager({ storage: tab2, fetchImpl: null })
    const r2 = makeRouter()
    const dispose2 = installSessionSync({ router: r2.router, storageImpl: manager2, windowImpl: makeWindow(tab2) })
    try {
      shared2.map.delete(TOKEN_KEY)
      assert.equal(manager2.revalidateSessionState(), 'token-deleted')
      assert.equal(r2.calls.at(-1).path, '/login')
    } finally {
      dispose2()
    }
  } finally {
    dispose()
  }
})

test('极端场景 4：恢复可见时服务端会话复核发现旧 Token 已撤销 → 离开旧业务页面', async () => {
  const shared = new SharedStore()
  seed(shared)
  const tab = new TabStorage(shared)
  const manager = new StorageManager({ storage: tab, fetchImpl: null })
  const { router, calls } = makeRouter()
  let verifyCalls = 0
  const dispose = installSessionSync({
    router,
    storageImpl: manager,
    windowImpl: makeWindow(tab),
    verifySession: async () => {
      verifyCalls += 1
      return { loggedIn: false, isolationBlocked: false }
    }
  })
  try {
    manager.runResumeHooks('visibility')
    await flush()
    assert.equal(verifyCalls, 1)
    assert.equal(calls.at(-1).path, '/login', '旧 Token 已在服务端撤销时必须离开旧页面')
  } finally {
    dispose()
  }
})

test('极端场景 5：广播不盲信——接收方最终以本地持久化阻断状态为准，广播失败时仍由恢复复核兜底', async () => {
  const shared = new SharedStore()
  seed(shared)
  const bus = new FakeChannelBus()
  const Channel = bus.factory()
  const tabB = new TabStorage(shared)
  const managerB = new StorageManager({ storage: tabB, fetchImpl: null })
  const b = makeRouter()
  const disposeB = installSessionSync({ router: b.router, storageImpl: managerB, windowImpl: makeWindow(tabB), BroadcastChannelImpl: Channel })
  try {
    // 恶意/过期广播声称未阻断，但共享存储里已有持久化阻断标记
    shared.map.set(ISOLATION_BLOCK_KEY, JSON.stringify({ reason: 'archive-failed', source: 'logout', familyId: '11' }))
    const sender = new Channel('test')
    sender.postMessage({ type: 'familyvault:session-invalidated', reason: 'logout', blocked: false })
    sender.close()
    await flush()
    assert.equal(managerB.isIsolationBlocked(), true, '不得因广播 blocked=false 而忽略持久化阻断标记')
    assert.equal(b.calls.at(-1).path, ISOLATION_PATH)
  } finally {
    disposeB()
  }
})
