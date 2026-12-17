// 家庭切换数据隔离与并发上传 —— 回归测试（第二/三/四轮整改）
//
// 运行：node --test tests/family-scope.test.mjs
//
// 说明：
// - mock 服务端直接使用真实服务端守卫 isStaleWrite() 与 isFamilyScopeMismatch()；
// - mock 服务端在请求真正到达时读取当前 membership，用于模拟延迟上传跨越家庭切换；
// - 测试驱动真实 StorageManager 与 joinFamilySafely 编排，不复制业务实现；
// - 覆盖跨家庭泄漏、冲刷失败、归档失败、冲突未解决、并发/在途上传、超时、同 key 连续编辑、
//   切换期间新编辑、服务端 expectedFamilyId 拒绝等场景。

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
import { isStaleWrite, isFamilyScopeMismatch } from '../../server/src/utils/dataGuard.js'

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

const fixture = { tokenFamily: {} }

function tick(ms = 0) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(predicate, { tries = 200, interval = 1 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return true
    await tick(interval)
  }
  return false
}

/**
 * 模拟 /api/data 服务端：按 familyId 隔离，冲突判定与真实 data.js 一致。
 * 请求的 familyId 在到达服务端时按 token 当前 membership 解析，
 * 并强制校验 body.expectedFamilyId 与当前 membership 是否一致。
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
  const attempts = []
  const putHolds = new Map()
  const getHolds = []
  let seq = 0

  const state = {
    data,
    writes,
    attempts,
    networkFail: false,
    conflictAlways: false,
    failPutKeys: new Set(),
    /** 为下一次匹配 key 的 PUT 注册延迟闸门；服务端处理发生在 release 之后 */
    holdPut(key) {
      const gate = {}
      gate.promise = new Promise(resolve => { gate.resolve = resolve })
      const queue = putHolds.get(key) || []
      queue.push(gate)
      putHolds.set(key, queue)
      return gate
    },
    /** 为下一次 GET /api/data 注册延迟闸门 */
    holdGet() {
      const gate = {}
      gate.promise = new Promise(resolve => { gate.resolve = resolve })
      getHolds.push(gate)
      return gate
    },
    json(status, body) {
      return Promise.resolve({ status, ok: status >= 200 && status < 300, json: async () => body })
    },
    /** 真实 PUT 业务判定（供集成测试直接调用）：先校验家庭作用域，再校验版本 */
    putHandler(actualFamilyId, bucket, key, body) {
      if (isFamilyScopeMismatch(actualFamilyId, body.expectedFamilyId)) {
        return {
          status: 409,
          body: {
            success: false,
            conflict: true,
            reason: 'family-scope-mismatch',
            message: '上传请求声明的家庭与当前账号所属家庭不一致，已拒绝写入',
            currentFamilyId: Number(actualFamilyId),
            expectedFamilyId: body.expectedFamilyId == null ? null : String(body.expectedFamilyId)
          }
        }
      }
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
        const token = options.headers?.['X-Auth-Token']
        if (getHolds.length) {
          const gate = getHolds.shift()
          await gate.promise
        }
        const fid = fixture.tokenFamily[token]
        if (!fid) return state.json(401, { success: false })
        return state.json(200, { success: true, familyId: Number(fid), data: data[fid] || {} })
      }
      const put = url.match(/^\/api\/data\/(.+)$/)
      if (put && options.method === 'PUT') {
        const key = decodeURIComponent(put[1])
        const token = options.headers?.['X-Auth-Token']
        const body = JSON.parse(options.body || '{}')
        const queue = putHolds.get(key)
        if (queue && queue.length) {
          // 请求已发出但尚未到达服务端：等待测试放行，期间 membership 可能已切换
          const gate = queue.shift()
          const result = await gate.promise
          if (result && result.fail) throw new Error('simulated delayed network failure')
        }
        // 关键：到达服务端时读取当前 membership，而不是发起时的 membership
        const fid = fixture.tokenFamily[token]
        if (!fid) return state.json(401, { success: false })
        attempts.push({
          familyId: Number(fid),
          key,
          value: body.value,
          baseVersion: body.baseVersion,
          expectedFamilyId: body.expectedFamilyId
        })
        if (state.networkFail || state.failPutKeys.has(key)) throw new Error('simulated network failure')
        const bucket = (data[fid] ||= {})
        const result = state.putHandler(Number(fid), bucket, key, body)
        if (result.status === 200) {
          writes.push({
            familyId: Number(fid),
            key,
            value: body.value,
            baseVersion: body.baseVersion,
            expectedFamilyId: body.expectedFamilyId,
            version: result.body.version
          })
        }
        return state.json(result.status, result.body)
      }
      return state.json(404, { success: false })
    }
  }
  return state
}

function newClient(store, server, token, familyId, options = {}) {
  fixture.tokenFamily[token] = familyId
  store.setItem('familyvault_auth_token', token)
  return new StorageManager({ storage: store, fetchImpl: server.fetchImpl, ...options })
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
  const result = server.putHandler(1, server.data[1], 'family_members', {
    value: [], baseVersion: null, expectedFamilyId: '1'
  })
  assert.equal(result.status, 409)
  assert.equal(result.body.reason, 'missing-base-version')
  assert.deepEqual(result.body.data, A_DATA.family_members)
  assert.deepEqual(server.data[1].family_members.value, A_DATA.family_members)
})

test('PUT handler 集成：baseVersion 正确允许更新', () => {
  const server = createServer({ 1: A_DATA })
  const current = server.data[1].family_members
  const result = server.putHandler(1, server.data[1], 'family_members', {
    value: ['new'], baseVersion: current.version, expectedFamilyId: '1'
  })
  assert.equal(result.status, 200)
  assert.deepEqual(server.data[1].family_members.value, ['new'])
})

test('PUT handler 集成：baseVersion 过期返回 409', () => {
  const server = createServer({ 1: A_DATA })
  const result = server.putHandler(1, server.data[1], 'family_members', {
    value: ['new'], baseVersion: 'stale', expectedFamilyId: '1'
  })
  assert.equal(result.status, 409)
  assert.equal(result.body.reason, 'version-mismatch')
  assert.deepEqual(server.data[1].family_members.value, A_DATA.family_members)
})

test('PUT handler 集成：首次写入允许', () => {
  const server = createServer({ 1: {} })
  const result = server.putHandler(1, server.data[1], 'brand_new', {
    value: { ok: true }, baseVersion: null, expectedFamilyId: '1'
  })
  assert.equal(result.status, 200)
  assert.deepEqual(server.data[1].brand_new.value, { ok: true })
})

test('PUT handler 集成：缺少 expectedFamilyId 返回 409 family-scope-mismatch 且不写入', () => {
  const server = createServer({ 1: A_DATA })
  const result = server.putHandler(1, server.data[1], 'new_key', {
    value: ['x'], baseVersion: null
  })
  assert.equal(result.status, 409)
  assert.equal(result.body.reason, 'family-scope-mismatch')
  assert.equal(server.data[1].new_key, undefined)
  assert.deepEqual(server.data[1].family_members.value, A_DATA.family_members)
})

test('PUT handler 集成：expectedFamilyId 与真实家庭不匹配返回 409 family-scope-mismatch，双方数据均不变', () => {
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const beforeA = JSON.stringify(server.data[1])
  const beforeB = JSON.stringify(server.data[2])
  const result = server.putHandler(2, server.data[2], 'time_capsules', {
    value: A_DATA.time_capsules, baseVersion: null, expectedFamilyId: '1'
  })
  assert.equal(result.status, 409)
  assert.equal(result.body.reason, 'family-scope-mismatch')
  assert.equal(JSON.stringify(server.data[1]), beforeA)
  assert.equal(JSON.stringify(server.data[2]), beforeB)
  assert.equal(server.data[2].time_capsules, undefined)
  assert.equal(isFamilyScopeMismatch(2, '1'), true)
  assert.equal(isFamilyScopeMismatch(1, '1'), false)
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

test('附加：同家庭内正常编辑仍可同步，携带 baseVersion 与 expectedFamilyId', async () => {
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
  assert.equal(writesToA[0].expectedFamilyId, '1', '每次 PUT 必须携带发起时的 expectedFamilyId')
})

/* ------------------------------ 第三轮故障场景（回归） ------------------------------ */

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
  assert.equal(client.switching, false, '失败后必须释放切换屏障')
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
  assert.equal(client.switching, false)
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

/* ------------------------------ 第四轮：并发上传 / 屏障 / 延迟请求 ------------------------------ */

test('并发1：上传请求已发出但尚未完成时，flushPending 必须等待该请求', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const gate = server.holdPut('family_members')
  const task = client.push('family_members', [{ id: 1, name: '在途修改' }])
  await tick()
  assert.equal(client.inFlight.size, 1, '已发出的上传必须登记到 in-flight 集合')

  let flushSettled = false
  const flushPromise = client.flushPending().then(res => {
    flushSettled = true
    return res
  })
  await tick(10)
  assert.equal(flushSettled, false, 'flushPending 在在途请求完成前不得返回')
  assert.equal(server.writes.length, 0)

  gate.resolve()
  await task
  const flushed = await flushPromise
  assert.equal(flushed.ok, true, JSON.stringify(flushed))
  assert.equal(flushed.total, 1)
  assert.equal(flushed.succeeded, 1)
  assert.equal(server.writes.length, 1)
  assert.deepEqual(server.data[1].family_members.value, [{ id: 1, name: '在途修改' }])
  await waitFor(() => client.inFlight.size === 0)
  assert.equal(client.inFlight.size, 0, '任务结束后必须从 in-flight 集合移除')
})

test('并发2：在途上传失败时必须禁止加入新家庭', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const gate = server.holdPut('family_members')
  const task = client.push('family_members', [{ id: 1, name: '在途失败修改' }])
  await tick()
  assert.equal(client.inFlight.size, 1)

  const api = makeJoinApi('token-A', 2)
  const joinPromise = joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })
  await tick(10)
  assert.equal(api.calls, 0, '在途上传未完成前不得调用 join')

  gate.resolve({ fail: true })
  const taskResult = await task
  assert.equal(taskResult.ok, false)
  const result = await joinPromise
  assert.equal(result.ok, false)
  assert.equal(result.stage, 'flush')
  assert.ok(result.detail.failures.some(f => f.reason === 'network-error'))
  assert.equal(api.calls, 0, '上传失败时禁止加入新家庭')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')
  assert.equal(server.writes.filter(w => w.familyId === 2).length, 0)
  assert.equal(client.switching, false)
})

test('并发3：多个上传同时进行时，所有请求完成后才允许切换', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const gate1 = server.holdPut('family_members')
  const gate2 = server.holdPut('time_capsules')
  client.set('family_members', [{ id: 1, name: '修改1' }])
  client.set('time_capsules', [{ id: 9, title: '修改2' }])

  const api = makeJoinApi('token-A', 2)
  const joinPromise = joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })
  await waitFor(() => client.inFlight.size === 2)
  assert.equal(client.inFlight.size, 2, '两个上传任务应同时处于在途状态')
  assert.equal(api.calls, 0)

  gate1.resolve()
  await tick(10)
  assert.equal(api.calls, 0, '只完成一个上传时仍不得切换')
  const stillPending = await Promise.race([
    joinPromise.then(() => false),
    tick(10).then(() => true)
  ])
  assert.equal(stillPending, true)

  gate2.resolve()
  const result = await joinPromise
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(api.calls, 1)
  assert.equal(server.writes.filter(w => w.familyId === 2).length, 0)
  assert.equal(server.writes.filter(w => w.familyId === 1).length, 2)
})

test('并发4：A 家庭上传延迟，用户已加入 B 后旧请求到达服务端必须被拒绝且不写入 B', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const gate = server.holdPut('time_capsules')
  const oldTask = client.push('time_capsules', [{ id: 99, title: 'A 的迟到数据' }])
  await tick()
  assert.equal(client.inFlight.size, 1)

  // 模拟用户已经在服务端切换到 B，本地作用域指针也已切到 B
  fixture.tokenFamily['token-A'] = 2
  store.setItem(ACTIVE_FAMILY_KEY, '2')

  gate.resolve()
  const result = await oldTask

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'family-scope-mismatch')
  assert.equal(result.status, 409)
  assert.equal(server.attempts.length, 1, '作用域不一致不得重试')
  assert.equal(server.data[2].time_capsules, undefined, 'A 的迟到数据绝不能写入 B')
  assert.deepEqual(server.data[1].time_capsules.value, A_DATA.time_capsules)
  assert.equal(client.get('time_capsules'), null, '不得把 A 的迟到数据合并进 B 的本地缓存')
  assert.equal(JSON.stringify(server.data[2]), JSON.stringify({ family_members: { value: B_DATA.family_members, version: 'v-2-family_members-1' } }))
})

test('并发5：同一 key 连续编辑两次，不会漏掉最后一次修改', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const v1 = [{ id: 1, name: '第一次修改' }]
  const v2 = [{ id: 1, name: '第二次修改' }]
  const gate = server.holdPut('family_members')

  client.set('family_members', v1)
  const flush1 = client.flushPending()
  await tick()
  assert.equal(client.inFlight.size, 1, '第一次修改已发出')

  client.set('family_members', v2)
  const flush2 = client.flushPending()
  await tick(10)
  assert.equal(server.writes.length, 0, '第一次修改仍在途')

  gate.resolve()
  const [r1, r2] = await Promise.all([flush1, flush2])
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r2.ok, true, JSON.stringify(r2))

  const writes = server.writes.filter(w => w.familyId === 1 && w.key === 'family_members')
  assert.equal(writes.length, 2, '两次修改都应成功上传且不重复')
  assert.deepEqual(writes[0].value, v1)
  assert.deepEqual(writes[1].value, v2, '最后一次修改必须最终落库')
  assert.equal(writes[1].baseVersion, writes[0].version, '第二次上传必须基于第一次返回的新版本')
  assert.deepEqual(server.data[1].family_members.value, v2)
  assert.deepEqual(client.get('family_members'), v2)
})

test('并发6：多次重复 flushPending 不会重复上传且都返回成功', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  client.set('family_members', [{ id: 1, name: '只应上传一次' }])
  const [r1, r2] = await Promise.all([client.flushPending(), client.flushPending()])

  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  const writes = server.writes.filter(w => w.familyId === 1 && w.key === 'family_members')
  assert.equal(writes.length, 1)
  assert.deepEqual(server.data[1].family_members.value, [{ id: 1, name: '只应上传一次' }])
})

test('并发7：上传超时必须按失败返回并阻止加入', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1, { uploadTimeoutMs: 25 })
  await client.hydrate(true)

  const gate = server.holdPut('family_members')
  client.set('family_members', [{ id: 1, name: '超时修改' }])

  const api = makeJoinApi('token-A', 2)
  const result = await joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })

  assert.equal(result.ok, false)
  assert.equal(result.stage, 'flush')
  assert.ok(result.detail.failures.some(f => f.reason === 'timeout'), JSON.stringify(result.detail.failures))
  assert.equal(api.calls, 0)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1')

  // 清理挂起 gate，避免残留未决 Promise
  gate.resolve()
  await tick()
})

test('并发8：切换期间（join 尚未返回）的新编辑不进入旧家庭上传队列，且被完整归档', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: {} })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const updated = [{ id: 1, name: '加入前修改' }]
  client.set('family_members', updated)

  let releaseJoin
  const joinGate = new Promise(resolve => { releaseJoin = resolve })
  const api = {
    calls: 0,
    async join() {
      this.calls += 1
      await joinGate
      fixture.tokenFamily['token-A'] = 2
      return { success: true, family: { id: 2, name: 'B 家' }, role: 'member' }
    }
  }

  const joinPromise = joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })
  await waitFor(() => api.calls === 1)
  assert.equal(api.calls, 1)
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '1', 'join 返回前作用域仍为 A')

  // 切换屏障期间的本地编辑：应落本地、被延后，绝不进入旧家庭上传队列
  client.set('heirlooms', [{ id: 77, title: '切换期间编辑' }])
  assert.equal(client.timers.size, 0, '屏障期间不得为旧作用域创建上传定时器')
  assert.equal(client.deferredWrites.has('heirlooms'), true)

  releaseJoin()
  const result = await joinPromise
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '2')

  assert.equal(server.writes.filter(w => w.key === 'heirlooms').length, 0, '不得上传到旧家庭或新家庭')
  assert.equal(server.data[1].heirlooms, undefined)
  assert.equal(server.data[2].heirlooms, undefined)
  assert.equal(client.get('heirlooms'), null, '旧家庭编辑不进入新家庭活动缓存')

  const archives = client.listArchives().filter(a => a.familyId === '1')
  assert.ok(archives.length >= 1)
  const archivedData = archives.map(a => a.data.heirlooms).filter(Boolean)
  assert.ok(
    archivedData.some(list => list.some(item => item.id === 77)),
    '切换期间的新编辑必须进入旧家庭归档，不得丢失'
  )
})

test('并发9：切换期间（指针已到 B、hydrate 未返回）的新编辑进入新家庭而非旧家庭', async () => {
  const store = new MemoryStorage()
  const server = createServer({ 1: A_DATA, 2: B_DATA })
  const client = newClient(store, server, 'token-A', 1)
  await client.hydrate(true)

  const getGate = server.holdGet()
  const api = makeJoinApi('token-A', 2)
  const joinPromise = joinFamilySafely({ code: 'B-INVITE', storage: client, familyAPI: api })
  await waitFor(() => store.getItem(ACTIVE_FAMILY_KEY) === '2')
  assert.equal(store.getItem(ACTIVE_FAMILY_KEY), '2')
  await tick()

  const editedB = [{ id: 2, name: 'B家成员' }, { id: 3, name: 'B 切换期间新增' }]
  client.set('family_members', editedB)
  await tick()
  assert.equal(server.writes.filter(w => w.familyId === 1).length, 0, '不得触发旧家庭上传')

  getGate.resolve()
  const result = await joinPromise
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(client.get('family_members'), editedB, 'hydrate 不得覆盖切换期间的新编辑')

  const flushed = await client.flushPending()
  assert.equal(flushed.ok, true, JSON.stringify(flushed))
  assert.deepEqual(server.data[2].family_members.value, editedB)
  assert.deepEqual(server.data[1].family_members.value, A_DATA.family_members, 'A 家庭数据不应被改动')
  const writesA = server.writes.filter(w => w.familyId === 1)
  assert.equal(writesA.length, 0, '切换期间新编辑不得写入旧家庭')
  const writesB = server.writes.filter(w => w.familyId === 2 && w.key === 'family_members')
  assert.equal(writesB.length, 1)
  assert.equal(writesB[0].expectedFamilyId, '2')
})
