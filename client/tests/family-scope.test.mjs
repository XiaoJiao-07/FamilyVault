// 家庭切换数据隔离 —— 回归测试
//
// 运行：node --test tests/*.test.mjs（Node 18+ 内置 test runner，无需新增依赖）
//
// 覆盖场景（对应第二阶段任务「二、必须增加的自动化测试」）：
//   1. 家庭 A 有独有数据，家庭 B 没有这些数据
//   2. A 的成员加入 B 后，B 不得收到 A 的独有数据
//   3. A 的本地数据不得在加入 B 后自动上传
//   4. B 原有数据正常保留
//   5. 旧家庭数据按设计得到备份/隔离
//   6. 退出 A 账号后登录 B 账号，不得显示或上传 A 的数据
//   7. 家庭切换后刷新页面，数据归属仍正确
//
// 测试驱动的是真实的 StorageManager（通过注入内存 localStorage 与 mock fetch），
// 不是对实现的复制。断言覆盖「服务端收到什么」「本地显示什么」「归档保留什么」。

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  StorageManager,
  scopeKey,
  scopedMetaKey,
  ACTIVE_FAMILY_KEY,
  archiveKeyFor,
  isScopedDataKey
} from '../src/utils/storage.js'

/* ------------------------------ 测试夹具 ------------------------------ */

class MemoryStorage {
  constructor() { this.map = new Map() }
  getItem(k) { return this.map.has(String(k)) ? this.map.get(String(k)) : null }
  setItem(k, v) { this.map.set(String(k), String(v)) }
  removeItem(k) { this.map.delete(String(k)) }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
  clear() { this.map.clear() }
}

/**
 * 模拟 /api/data 的服务端：按 familyId 隔离存储，带 version 冲突检测。
 * 记录所有写入请求，便于断言「A 的数据没有被上传到 B」。
 */
function createServer(initial = {}) {
  const data = {}           // { [familyId]: { [key]: { value, version } } }
  for (const [fid, payload] of Object.entries(initial)) {
    data[fid] = {}
    for (const [key, value] of Object.entries(payload)) {
      data[fid][key] = { value, version: `v-${fid}-${key}-1` }
    }
  }
  const writes = []         // { familyId, key, value, baseVersion }
  let seq = 0

  async function fetchImpl(url, options = {}) {
    if (url === '/api/data' && (!options.method || options.method === 'GET')) {
      const token = options.headers?.['X-Auth-Token']
      const fid = fixture.tokenFamily[token]
      if (!fid) return json(401, { success: false })
      return json(200, { success: true, familyId: Number(fid), data: data[fid] || {} })
    }
    const put = url.match(/^\/api\/data\/(.+)$/)
    if (put && options.method === 'PUT') {
      const key = decodeURIComponent(put[1])
      const token = options.headers?.['X-Auth-Token']
      const fid = fixture.tokenFamily[token]
      if (!fid) return json(401, { success: false })
      const body = JSON.parse(options.body || '{}')
      writes.push({ familyId: Number(fid), key, value: body.value, baseVersion: body.baseVersion })
      const bucket = (data[fid] ||= {})
      const current = bucket[key]
      if (current && body.baseVersion && body.baseVersion !== current.version) {
        return json(409, { success: false, conflict: true, data: current.value, version: current.version })
      }
      const version = `w-${++seq}`
      bucket[key] = { value: body.value, version }
      return json(200, { success: true, version })
    }
    return json(404, { success: false })
  }

  function json(status, body) {
    return Promise.resolve({ status, ok: status >= 200 && status < 300, json: async () => body })
  }

  return { data, writes, fetchImpl, json }
}

const fixture = { tokenFamily: {} }

function newClient(store, server, token, familyId) {
  fixture.tokenFamily[token] = familyId
  store.setItem('familyvault_auth_token', token)
  const mgr = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  return mgr
}

const A_DATA = {
  family_members: [{ id: 1, name: 'A家祖父' }],
  time_capsules: [{ id: 9, title: 'A 家的胶囊' }],
  interviewees: [{ id: 3, name: 'A家奶奶' }]
}
const B_DATA = {
  family_members: [{ id: 2, name: 'B家成员' }]
}

/* ------------------------------ 纯函数断言 ------------------------------ */

test('作用域键按 familyId 隔离，不同家庭的数据键互不重叠', () => {
  const kA = scopeKey(1, 'family_members')
  const kB = scopeKey(2, 'family_members')
  assert.notEqual(kA, kB)
  assert.equal(isScopedDataKey(kA), true)
  assert.equal(isScopedDataKey('familyvault_welcome_shown'), false)
  assert.equal(scopedMetaKey(1) === scopedMetaKey(2), false)
})

/* ------------------------------ 场景 1 ------------------------------ */

test('场景1：家庭 A 有独有数据，家庭 B 没有这些数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)

  await client.hydrate(true)
  assert.deepEqual(client.get('family_members'), A_DATA.family_members)
  assert.deepEqual(client.get('time_capsules'), A_DATA.time_capsules)
  assert.deepEqual(client.get('interviewees'), A_DATA.interviewees)
  // B 家庭在服务端确实没有这些数据
  assert.deepEqual(server.data[2], {})
})

/* ------------------------------ 场景 2 ------------------------------ */

test('场景2：A 的成员加入 B 后，B 不得收到 A 的独有数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)

  await client.hydrate(true)
  // 加入前先把 A 的未同步数据冲刷到 A（模拟 AboutPage.joinFamily 的第一步）
  await client.flushPending()

  // 服务端 membership 切换到 B；前端拿到 join 响应中的 family.id = 2
  fixture.tokenFamily['token-A'] = 2
  await client.switchFamily(2)
  await client.hydrate(true)

  // 服务端 B 侧不应出现 A 的任何独有键
  assert.equal(server.data[2].family_members, undefined)
  assert.equal(server.data[2].time_capsules, undefined)
  assert.equal(server.data[2].interviewees, undefined)
  // 客户端在 B 家庭视角下读取不到 A 的数据
  assert.equal(client.get('family_members'), null)
  assert.equal(client.get('time_capsules'), null)
})

/* ------------------------------ 场景 3 ------------------------------ */

test('场景3：A 的本地数据不得在加入 B 后自动上传', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)

  await client.hydrate(true)
  await client.flushPending()
  const writesBeforeJoin = server.writes.length
  assert.ok(writesBeforeJoin >= 0)

  fixture.tokenFamily['token-A'] = 2
  await client.switchFamily(2)
  await client.hydrate(true)

  // 加入 B 之后，不应产生任何针对家庭 B 的写入请求
  const writesToB = server.writes.filter(w => w.familyId === 2)
  assert.equal(writesToB.length, 0, `不应向 B 写入，实际写入：${JSON.stringify(writesToB)}`)
})

/* ------------------------------ 场景 4 ------------------------------ */

test('场景4：B 原有数据正常保留', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const client = newClient(store, server, 'token-A', 1)

  await client.hydrate(true)
  fixture.tokenFamily['token-A'] = 2
  await client.switchFamily(2)
  await client.hydrate(true)

  assert.deepEqual(client.get('family_members'), B_DATA.family_members)
  assert.deepEqual(server.data[2].family_members.value, B_DATA.family_members)
})

/* ------------------------------ 场景 5 ------------------------------ */

test('场景5：旧家庭数据按设计得到备份/隔离，不被静默删除', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  fixture.tokenFamily['token-A'] = 2
  await client.switchFamily(2)

  // 活动作用域里 A 的数据已隔离（get 不再读到），但归档副本完整保留（未删除）
  assert.deepEqual(client.getScopeSnapshot(1), {})
  assert.equal(client.get('family_members'), null)
  const archives = client.listArchives()
  assert.ok(archives.length >= 1)
  const latest = archives[archives.length - 1]
  assert.equal(latest.familyId, '1')
  assert.deepEqual(latest.data.family_members, A_DATA.family_members)
  assert.equal(typeof archiveKeyFor(1, latest.archivedAt), 'string')
  // 活动家庭指针已切换到 B
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '2')
})

/* ------------------------------ 场景 6 ------------------------------ */

test('场景6：退出 A 账号后登录 B 账号，不得显示或上传 A 的数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const clientA = newClient(store, server, 'token-A', 1)
  await clientA.hydrate(true)

  // 退出登录：清空会话作用域（归档而非删除）
  clientA.onSessionCleared()
  store.removeItem('familyvault_auth_token')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), null)

  // 以 B 账号登录（同一设备、同一 localStorage）
  const clientB = newClient(store, server, 'token-B', 2)
  await clientB.hydrate(true)

  assert.deepEqual(clientB.get('family_members'), B_DATA.family_members)
  assert.equal(clientB.get('time_capsules'), null)
  assert.equal(clientB.get('interviewees'), null)
  const writesToB = server.writes.filter(w => w.familyId === 2)
  assert.equal(writesToB.length, 0)
})

/* ------------------------------ 场景 7 ------------------------------ */

test('场景7：家庭切换后刷新页面，数据归属仍正确', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  fixture.tokenFamily['token-A'] = 2
  await client.switchFamily(2)
  await client.hydrate(true)

  // 模拟刷新：销毁实例，用同一 localStorage 构造新实例
  const reloaded = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  await reloaded.hydrate(true)

  assert.equal(reloaded.getActiveFamilyId(), '2')
  assert.deepEqual(reloaded.get('family_members'), B_DATA.family_members)
  assert.equal(reloaded.get('time_capsules'), null)
  const writesToB = server.writes.filter(w => w.familyId === 2)
  assert.equal(writesToB.length, 0)
})

/* ------------------------------ 场景 8（附加）------------------------------ */

test('附加：同家庭内正常编辑仍可同步，baseVersion 使用当前家庭元数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const updated = [{ id: 1, name: 'A家祖父（已改名）' }]
  client.set('family_members', updated)
  await client.flushPending()

  const writesToA = server.writes.filter(w => w.familyId === 1 && w.key === 'family_members')
  assert.equal(writesToA.length, 1)
  assert.deepEqual(writesToA[0].value, updated)
  assert.ok(writesToA[0].baseVersion, '同家庭写入必须携带 baseVersion')
})
