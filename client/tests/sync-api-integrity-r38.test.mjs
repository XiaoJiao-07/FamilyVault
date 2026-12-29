// 第三十八阶段任务 4：同步 API 完整性（客户端真实行为测试，axios 适配器捕获真实请求配置）
//
// 覆盖：
// 1. uploadData 必须携带服务端契约要求的 expectedFamilyId 与 baseVersion，并在成功后更新作用域元数据；
// 2. syncAllData 逐键携带 baseVersion/expectedFamilyId 并更新元数据；
// 3. downloadData 按服务端响应形态返回 data.data 并同步 version 元数据；
// 4. 在途同步请求登记到 StorageManager 会话取消集合，会话失效时被中止并返回 session-invalidated；
// 5. 服务端 409 family-scope-mismatch 拒绝时返回失败且不污染元数据；
// 6. 隔离阻断态下不发请求。

import test from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'

class FakeLocalStorage {
  constructor() { this.map = new Map() }
  getItem(k) { return this.map.has(String(k)) ? this.map.get(String(k)) : null }
  setItem(k, v) { this.map.set(String(k), String(v)) }
  removeItem(k) { this.map.delete(String(k)) }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
}

const fake = new FakeLocalStorage()
globalThis.localStorage = fake

// 在 api.js 模块求值前替换 axios 适配器，捕获 syncAPI 真正发出的请求配置
let handler = async () => ({ status: 200, data: { success: true } })
const captured = []
const originalCreate = axios.create
axios.create = function patchedCreate(config) {
  const instance = originalCreate.call(axios, config)
  instance.defaults.adapter = async (config) => {
    captured.push({
      method: String(config.method || '').toLowerCase(),
      url: config.url,
      data: typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
      headers: config.headers,
      signal: config.signal
    })
    const result = await handler(config)
    return { status: 200, statusText: 'OK', headers: {}, config, ...result }
  }
  return instance
}

const { syncAPI } = await import('../src/utils/api.js')
const { default: storage } = await import('../src/utils/storage.js')
const { TOKEN_KEY, USER_KEY } = await import('../src/utils/sessionGuard.js')

const FAMILY = '11'
const META_KEY = 'familyvault_sm_11'

function resetSession(meta = {}) {
  fake.map.clear()
  captured.length = 0
  storage.store = fake
  storage.isolationBlockMemory = null
  storage.sessionEpoch = 0
  storage.activeControllers.clear()
  fake.setItem(TOKEN_KEY, 'token-A')
  fake.setItem(USER_KEY, JSON.stringify({ id: 1, username: 'A' }))
  fake.setItem('familyvault__active_family', FAMILY)
  fake.setItem(META_KEY, JSON.stringify(meta))
}

function axiosError(status, data) {
  const error = new Error(data?.message || `HTTP ${status}`)
  error.response = { status, data }
  return error
}

test('uploadData 携带 expectedFamilyId 与 baseVersion 并更新元数据（符合服务端写入契约）', async () => {
  resetSession({ heirlooms: 'v1' })
  handler = async () => ({ status: 200, data: { success: true, version: 'v2', updatedAt: '2026-12-26T00:00:00.000Z' } })
  const result = await syncAPI.uploadData('heirlooms', [{ id: 1, title: '传家宝' }])
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(captured.length, 1)
  const req = captured[0]
  assert.equal(req.method, 'put')
  assert.equal(req.url, '/data/heirlooms')
  assert.deepEqual(req.data, {
    value: [{ id: 1, title: '传家宝' }],
    baseVersion: 'v1',
    expectedFamilyId: FAMILY
  })
  assert.equal(JSON.parse(fake.getItem(META_KEY)).heirlooms, 'v2', '成功后必须按响应 version 更新元数据')
})

test('syncAllData 逐键携带 baseVersion 与 expectedFamilyId，任一键失败如实返回', async () => {
  resetSession({ heirlooms: 'v1', stories: 's1' })
  let call = 0
  handler = async () => {
    call += 1
    if (call === 2) throw axiosError(409, { success: false, reason: 'version-mismatch', message: '数据已被家人更新' })
    return { status: 200, data: { success: true, version: 'n1' } }
  }
  const result = await syncAPI.syncAllData({ heirlooms: [{ id: 1 }], stories: [{ id: 2 }] })
  assert.equal(result.success, false)
  assert.equal(captured.length, 2)
  assert.equal(captured[0].data.expectedFamilyId, FAMILY)
  assert.equal(captured[0].data.baseVersion, 'v1')
  assert.equal(captured[1].data.baseVersion, 's1')
  const meta = JSON.parse(fake.getItem(META_KEY))
  assert.equal(meta.heirlooms, 'n1', '已成功写入的键应更新版本')
  assert.equal(meta.stories, 's1', '失败的键不得更新版本')
})

test('downloadData 返回服务端 data.data 并同步 version 元数据', async () => {
  resetSession({})
  handler = async () => ({ status: 200, data: { success: true, data: [{ id: 1, title: '服务端数据' }], version: 'v9' } })
  const result = await syncAPI.downloadData('heirlooms')
  assert.equal(result.success, true)
  assert.deepEqual(result.data, [{ id: 1, title: '服务端数据' }])
  assert.equal(captured[0].method, 'get')
  assert.equal(captured[0].url, '/data/heirlooms')
  assert.equal(JSON.parse(fake.getItem(META_KEY)).heirlooms, 'v9', '下载后应记录服务端版本作为下次写入 baseVersion')
})

test('在途 syncAPI 请求纳入会话失效取消机制：退出/阻断时中止并返回 session-invalidated', async () => {
  resetSession({})
  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  handler = (config) => new Promise((_, reject) => {
    started()
    config.signal?.addEventListener('abort', () => {
      const error = new Error('canceled')
      error.code = 'ERR_CANCELED'
      error.name = 'CanceledError'
      reject(error)
    }, { once: true })
  })
  const pending = syncAPI.uploadData('heirlooms', [{ id: 1 }])
  await startedPromise
  assert.equal(storage.activeControllers.size, 1, '在途请求必须登记到会话取消集合')
  const [controller] = [...storage.activeControllers]
  storage.emitSessionInvalidation({ source: 'session-cleared', reason: 'logout' })
  assert.equal(controller.signal.aborted, true, '会话失效必须中止在途同步请求')
  const result = await pending
  assert.equal(result.success, false)
  assert.equal(result.reason, 'session-invalidated')
  assert.equal(storage.activeControllers.size, 0, '请求结束后必须移除控制器登记')
})

test('服务端 409 family-scope-mismatch 拒绝时返回失败且不污染元数据', async () => {
  resetSession({ heirlooms: 'v1' })
  handler = async () => {
    throw axiosError(409, { success: false, reason: 'family-scope-mismatch', message: '上传请求声明的家庭与当前账号所属家庭不一致，已拒绝写入' })
  }
  const result = await syncAPI.uploadData('heirlooms', [{ id: 1 }])
  assert.equal(result.success, false)
  assert.match(result.message, /不一致|拒绝/)
  assert.equal(JSON.parse(fake.getItem(META_KEY)).heirlooms, 'v1', '被拒绝的写入不得更新本地版本元数据')
})

test('隔离阻断态下 syncAPI 不发出任何请求', async () => {
  resetSession({})
  storage.isolationBlockMemory = { reason: 'archive-failed' }
  const upload = await syncAPI.uploadData('heirlooms', [{ id: 1 }])
  const all = await syncAPI.syncAllData({ heirlooms: [{ id: 1 }] })
  const down = await syncAPI.downloadData('heirlooms')
  for (const result of [upload, all, down]) {
    assert.equal(result.success, false)
    assert.equal(result.reason, 'isolation-blocked')
  }
  assert.equal(captured.length, 0)
})

test.after(() => { axios.create = originalCreate })
