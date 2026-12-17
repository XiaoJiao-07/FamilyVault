// 家庭切换数据隔离 —— 回归测试（第二/三轮整改）
//
// 运行：node --test tests/family-scope.test.mjs
//
// 说明：
// - mock 服务端直接使用真实服务端守卫 isStaleWrite()，并暴露真实 PUT handler 供集成测试调用；
// - 测试驱动真实 StorageManager 与 joinFamilySafely 编排，不复制业务实现；
// - 覆盖跨家庭泄漏、冲刷失败、归档失败、冲突未解决、多任务并发等故障场景。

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
import { joinFamilySafely } from '../src/utils/familySwitch.js'
import { isStaleWrite } from '../../server/src/utils/dataGuard.js'

/* ------------------------------ 测试夹具 ------------------------------ */

class MemoryStorage {
  constructor() {
    this.map = new Map()
    this.failKeys = []
  }
  getItem(k) { return this.map.has(String(k)) ? this.map.get(String(k)) : null }
  setItem(k, v) {
    const key = String(k)
    if (this.failKeys.some(prefix => key.startsWith(prefix))) {
      throw new Error('QuotaExceededError: simulated localStorage write failure')
    }
    this.map.set(key, String(v))
  }
  removeItem(k) { this.map.delete(String(k)) }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
  clear() { this.map.clear() }
}

/**
 * 模拟 /api/data 服务端：按 familyId 隔离，冲突判定与真实 data.js 一致。
 */
function createServer(initial = {}) {
  const data = {}
  for (const [fid, payload] of Object.entries(initial)) {
    data[fid] = {}
    for (const [key, value] of Object.entries(payload)) {
      data[fid][key] = { value, version: `v-${fid}-${key}-1` }
    }
  }
  const writes = []
  let seq = 0

  const state = {
    data,
    writes,
    networkFail: false,
    conflictAlways: false,
    failPutKeys: new Set(),
    json(status, body) {
      return Promise.resolve({ status, ok: status >= 200 && status < 300, json: async () => body })
    },
    /** 真实 PUT 处理逻辑（供集成测试直接调用） */
    putHandler(bucket, key, body) {
      const current = bucket[key]
      if (state.conflictAlways || isStaleWrite(current, body.baseVersion ?? null)) {
        return {
          status: 409,
          body: {
            success: false,
            conflict: true,
            reason: body.baseVersion ? 'version-mismatch' : 'missing-base-version',
            data: current ? current.value : null,
            version: current ? current.version : null
          }
        }
      }
      const version = `w-${++seq}`
      bucket[key] = { value: body.value, version }
      return { status: 200, body: { success: true, version } }
    },
    async fetchImpl(url, options = {}) {
      if (url === '/api/data' && (!options.method || options.method === 'GET')) {
        const fid = fixture.tokenFamily[options.headers?.['X-Auth-Token']]
        if (!fid) return state.json(401, { success: false })
        return state.json(200, { success: true, familyId: Number(fid), data: data[fid] || {} })
      }
      const put = url.match(/^\/api\/data\/(.+)$/)
      if (put && options.method === 'PUT') {
        const key = decodeURIComponent(put[1])
        const token = options.headers?.['X-Auth-Token']
        const fid = fixture.tokenFamily[token]
        if (!fid) return state.json(401, { success: false })
        const body = JSON.parse(options.body || '{}')
        writes.push({ familyId: Number(fid), key, value: body.value, baseVersion: body.baseVersion })
        if (state.networkFail || state.failPutKeys.has(key)) throw new Error('simulated network failure')
        const bucket = (data[fid] ||= {})
        const result = state.putHandler(bucket, key, body)
        return state.json(result.status, result.body)
      }
      return state.json(404, { success: false })
    }
  }
  return state
}

const fixture = { tokenFamily: {} }

function newClient(store, server, token, familyId) {
  fixture.tokenFamily[token] = familyId
  store.setItem('familyvault_auth_token', token)
  return new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
}

function makeJoinApi(token, targetFamilyId) {
  return {
    calls: 0,
    lastOptions: null,
    async join(code, options = {}) {
      this.calls += 1
      this.lastOptions = options
      fixture.tokenFamily[token] = targetFamilyId
      return { success: true, family: { id: targetFamilyId, name: 'B 家' }, role: 'member' }
    }
  }
}

const A_DATA = {
  family_members: [{ id: 1, name: 'A家祖父' }],
  time_capsules: [{ id: 9, title: 'A 家的胶囊' }],
  interviewees: [{ id: 3, name: 'A家奶奶' }]
}
const B_DATA = {
  family_members: [{ id: 2, name: 'B家成员' }]
}

/* ------------------------------ 纯函数与 PUT handler 集成 ------------------------------ */

test('作用域键按 familyId 隔离，不同家庭的数据键互不重叠', () => {
  const kA = scopeKey(1, 'family_members')
  const kB = scopeKey(2, 'family_members')
  assert.notEqual(kA, kB)
  assert.equal(isScopedDataKey(kA), true)
  assert.equal(isScopedDataKey('familyvault_welcome_shown'), false)
  assert.equal(scopedMetaKey(1) === scopedMetaKey(2), false)
})

test('PUT handler 集成：已存在数据但缺少 baseVersion 返回 409', () => {
  const server = createServer({ 1: A_DATA })
  const result = server.putHandler(server.data[1], 'family_members', { value: [], baseVersion: null })
  assert.equal(result.status, 409)
  assert.deepEqual(result.body.data, A_DATA.family_members)
  assert.deepEqual(server.data[1].family_members.value, A_DATA.family_members)
})

test('PUT handler 集成：baseVersion 正确允许更新', () => {
  const server = createServer({ 1: A_DATA })
  const current = server.data[1].family_members
  const result = server.putHandler(server.data[1], 'family_members', { value: ['new'], baseVersion: current.version })
  assert.equal(result.status, 200)
  assert.deepEqual(server.data[1].family_members.value, ['new'])
})

test('PUT handler 集成：baseVersion 过期返回 409', () => {
  const server = createServer({ 1: A_DATA })
  const result = server.putHandler(server.data[1], 'family_members', { value: ['new'], baseVersion: 'stale' })
  assert.equal(result.status, 409)
  assert.deepEqual(server.data[1].family_members.value, A_DATA.family_members)
})

test('PUT handler 集成：首次写入允许', () => {
  const server = createServer({ 1: {} })
  const result = server.putHandler(server.data[1], 'brand_new', { value: { ok: true }, baseVersion: null })
  assert.equal(result.status, 200)
  assert.deepEqual(server.data[1].brand_new.value, { ok: true })
})

/* ------------------------------ 第二阶段原有场景（回归） ------------------------------ */

test('场景1：家庭 A 有独有数据，家庭 B 没有这些数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)

  await client.hydrate(true)
  assert.deepEqual(client.get('family_members'), A_DATA.family_members)
  assert.deepEqual(client.get('time_capsules'), A_DATA.time_capsules)
  assert.deepEqual(server.data[2], {})
})

test('场景2：A 的成员加入 B 后，B 不得收到 A 的独有数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const joined = await joinFamilySafely({
    code: 'B-INVITE',
    storage: client,
    familyAPI: makeJoinApi('token-A', 2)
  })
  assert.equal(joined.ok, true, JSON.stringify(joined))

  assert.equal(server.data[2].family_members, undefined)
  assert.equal(server.data[2].time_capsules, undefined)
  assert.equal(server.data[2].interviewees, undefined)
  assert.equal(client.get('family_members'), null)
  assert.equal(client.get('time_capsules'), null)
})

test('场景3：A 的本地数据不得在加入 B 后自动上传', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: makeJoinApi('token-A', 2) })

  const writesToB = server.writes.filter(w => w.familyId === 2)
  assert.equal(writesToB.length, 0, `不应向 B 写入，实际写入：${JSON.stringify(writesToB)}`)
})

test('场景4：B 原有数据正常保留', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: makeJoinApi('token-A', 2) })

  assert.deepEqual(client.get('family_members'), B_DATA.family_members)
  assert.deepEqual(server.data[2].family_members.value, B_DATA.family_members)
})

test('场景5：旧家庭数据归档完整，包含数据、版本元数据与身份/家庭归属', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  store.setItem('familyvault_current_user', JSON.stringify({ id: 7, username: 'A-member' }))
  await client.hydrate(true)

  await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: makeJoinApi('token-A', 2) })

  assert.deepEqual(client.getScopeSnapshot(1), {})
  assert.equal(client.get('family_members'), null)
  const archives = client.listArchives()
  assert.ok(archives.length >= 1)
  const latest = archives[archives.length - 1]
  assert.equal(latest.familyId, '1')
  assert.equal(latest.userId, 7, '归档必须包含身份归属')
  assert.deepEqual(latest.data.family_members, A_DATA.family_members)
  assert.ok(latest.meta.family_members, '归档必须包含同步版本元数据')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '2')
})

test('场景6：退出 A 账号后登录 B 账号，不得显示或上传 A 的数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const clientA = newClient(store, server, 'token-A', 1)
  await clientA.hydrate(true)

  const cleared = clientA.onSessionCleared()
  assert.equal(cleared.ok, true)
  store.removeItem('familyvault_auth_token')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), null)

  const clientB = newClient(store, server, 'token-B', 2)
  await clientB.hydrate(true)

  assert.deepEqual(clientB.get('family_members'), B_DATA.family_members)
  assert.equal(clientB.get('time_capsules'), null)
  assert.equal(server.writes.filter(w => w.familyId === 2).length, 0)
})

test('场景7：家庭切换后刷新页面，数据归属仍正确', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: makeJoinApi('token-A', 2) })

  const reloaded = new StorageManager({ storage: store, fetchImpl: server.fetchImpl })
  await reloaded.hydrate(true)

  assert.equal(reloaded.getActiveFamilyId(), '2')
  assert.deepEqual(reloaded.get('family_members'), B_DATA.family_members)
  assert.equal(reloaded.get('time_capsules'), null)
  assert.equal(server.writes.filter(w => w.familyId === 2).length, 0)
})

test('附加：同家庭内正常编辑仍可同步，baseVersion 使用当前家庭元数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const updated = [{ id: 1, name: 'A家祖父（已改名）' }]
  client.set('family_members', updated)
  const flushed = await client.flushPending()
  assert.equal(flushed.ok, true)

  const writesToA = server.writes.filter(w => w.familyId === 1 && w.key === 'family_members')
  assert.equal(writesToA.length, 1)
  assert.deepEqual(writesToA[0].value, updated)
  assert.ok(writesToA[0].baseVersion, '同家庭写入必须携带 baseVersion')
})

/* ------------------------------ 第三轮新增故障场景 ------------------------------ */

test('故障1：A 有未上传修改，冲刷成功后才加入 B，A 收到改动且 B 不收到 A 数据', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const updated = [{ id: 1, name: 'A家祖母（改名后）' }]
  client.set('family_members', updated)
  const api = makeJoinApi('token-A', 2)
  const result = await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(api.calls, 1)
  assert.deepEqual(server.data[1].family_members.value, updated, '未同步改动应先写入 A 家庭')
  assert.equal(server.data[2].family_members, undefined)
  assert.equal(server.data[2].time_capsules, undefined)
  assert.equal(server.writes.filter(w => w.familyId === 2).length, 0)
})

test('故障2：A 有未上传修改但冲刷失败，不允许加入 B', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  client.set('family_members', [{ id: 1, name: '未同步改动' }])
  server.networkFail = true
  const api = makeJoinApi('token-A', 2)
  const result = await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })

  assert.equal(result.ok, false)
  assert.equal(result.stage, 'flush')
  assert.equal(api.calls, 0, '冲刷失败时不得调用 join')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')
  assert.deepEqual(server.data[1].family_members.value, A_DATA.family_members)
  assert.equal(server.writes.filter(w => w.familyId === 2).length, 0)
})

test('故障3：归档写入失败，不允许切换，旧数据仍可读取', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  store.failKeys.push('familyvault__archive_')
  const api = makeJoinApi('token-A', 2)
  const result = await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })

  assert.equal(result.ok, false)
  assert.equal(result.stage, 'archive')
  assert.equal(api.calls, 0)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')
  assert.deepEqual(client.getScopeSnapshot(1), A_DATA)
  assert.deepEqual(client.get('family_members'), A_DATA.family_members)
})

test('故障4：409 冲突未解决时，冲刷失败并阻止加入', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  client.set('family_members', [{ id: 1, name: '冲突改动' }])
  server.conflictAlways = true
  const api = makeJoinApi('token-A', 2)
  const result = await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })

  assert.equal(result.ok, false)
  assert.equal(result.stage, 'flush')
  assert.ok(result.detail.failures.some(f => f.reason === 'conflict-unresolved'))
  assert.equal(api.calls, 0)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')
})

test('故障5：多个待同步任务时逐项报告，任一失败即阻止加入且无跨家庭写入', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  client.set('family_members', [{ id: 1, name: '可同步改动' }])
  client.set('time_capsules', [{ id: 9, title: '会失败的改动' }])
  server.failPutKeys.add('time_capsules')
  const api = makeJoinApi('token-A', 2)
  const result = await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })

  assert.equal(result.ok, false)
  assert.equal(result.stage, 'flush')
  assert.equal(result.detail.total, 2)
  assert.equal(result.detail.failures.length, 1)
  assert.equal(result.detail.failures[0].key, 'time_capsules')
  assert.equal(api.calls, 0)
  assert.deepEqual(server.data[1].family_members.value, [{ id: 1, name: '可同步改动' }])
  assert.deepEqual(server.data[1].time_capsules.value, A_DATA.time_capsules)
  assert.equal(server.writes.filter(w => w.familyId === 2).length, 0)
})

test('故障6：重复归档不会覆盖已有快照', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const first = client.prepareArchive()
  const second = client.prepareArchive()
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.notEqual(first.key, second.key)
  assert.equal(client.listArchives().length, 2)
  assert.deepEqual(JSON.parse(store.getItem(first.key)).data, A_DATA)
})
