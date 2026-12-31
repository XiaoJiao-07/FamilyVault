import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { StorageManager, ACTIVE_FAMILY_KEY } from '../src/utils/storage.js'

function makeStore() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: (k) => { m.delete(k) },
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size },
    clear: () => m.clear()
  }
}

test('W11 导入恢复避让：并发 hydrate 共享单次 GET，whenHydrated 等其完成后再放行', async () => {
  const store = makeStore()
  store.setItem('familyvault_auth_token', 'w11-unit-token')
  store.setItem(ACTIVE_FAMILY_KEY, '7')
  let calls = 0
  let release
  const gate = new Promise((r) => { release = r })
  const fetchImpl = async (url, opts) => {
    calls += 1
    await gate
    return {
      ok: true,
      status: 200,
      json: async () => ({ familyId: 7, data: { heirlooms: { value: [{ id: 1, title: '云端原有' }], version: 'v1' } } })
    }
  }
  const sm = new StorageManager({ storage: store, fetchImpl, uploadTimeoutMs: 2000 })
  const h1 = sm.hydrate(true)
  const h2 = sm.hydrate(false)
  let whenDone = false
  const w = sm.whenHydrated().then(() => { whenDone = true })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls, 1, '并发 hydrate 只应发出一次 GET')
  assert.equal(whenDone, false, 'hydrate 未完成时 whenHydrated 不得提前 resolve')
  release()
  const [r1, r2] = await Promise.all([h1, h2, w])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(whenDone, true)
  assert.equal(sm.hydrateInFlight, null)
  assert.deepEqual(sm.get('heirlooms'), [{ id: 1, title: '云端原有' }])
  sm.cancelAllTimers()
})

test('W11 hydrate 去重保护：force=true 遇到非强制 hydrate 在途时链式补拉而非复用旧结果', async () => {
  const store = makeStore()
  store.setItem('familyvault_auth_token', 'w11-unit-token')
  store.setItem(ACTIVE_FAMILY_KEY, '7')
  let calls = 0
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  const fetchImpl = async () => {
    calls += 1
    if (calls === 1) await firstGate
    return { ok: true, status: 200, json: async () => ({ familyId: 7, data: { heirlooms: { value: [{ id: calls }], version: 'v' + calls } } }) }
  }
  const sm = new StorageManager({ storage: store, fetchImpl, uploadTimeoutMs: 2000 })
  const p1 = sm.hydrate(false)
  const p2 = sm.hydrate(true)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls, 1, '非强制在途时 force 调用应先等待')
  releaseFirst()
  await Promise.all([p1, p2])
  assert.equal(calls, 2, '在途非强制 hydrate 结束后必须补发一次强制 hydrate')
  assert.equal(sm.hydrateInFlightForce, false)
  sm.cancelAllTimers()
})

test('W11 覆盖恢复 overwrite=true 遇 409 冲突以备份快照为准，普通 push 仍保留并集保护', async () => {
  const store = makeStore()
  store.setItem('familyvault_auth_token', 'w11-unit-token')
  store.setItem(ACTIVE_FAMILY_KEY, '7')
  const bodies = []
  let serverVersion = 'v2'
  const serverValue = [{ id: 1, title: 'A' }, { id: 2, title: '备份后新增B' }]
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body)
    bodies.push(body)
    if (body.baseVersion !== serverVersion) {
      return { ok: false, status: 409, json: async () => ({ success: false, conflict: true, data: serverValue, version: serverVersion }) }
    }
    serverVersion = 'v3'
    return { ok: true, status: 200, json: async () => ({ success: true, version: 'v3' }) }
  }
  const sm = new StorageManager({ storage: store, fetchImpl, uploadTimeoutMs: 2000 })
  const r = await sm.push('heirlooms', [{ id: 1, title: 'A' }], false, { overwrite: true })
  assert.equal(r.ok, true)
  assert.equal(bodies.length, 2)
  assert.deepEqual(bodies[1].value, [{ id: 1, title: 'A' }], 'overwrite 重试不得把备份后新增项并集回来')
  assert.equal(bodies[1].baseVersion, 'v2')
  assert.equal(bodies[1].expectedFamilyId, '7')

  // 普通 push（默认 overwrite 非 true）仍保留原有并集合并语义
  const calls2 = []
  const sm2Fetch = async (url, opts) => {
    const body = JSON.parse(opts.body)
    calls2.push(body)
    if (calls2.length === 1) return { ok: false, status: 409, json: async () => ({ conflict: true, data: [{ id: 9, title: '家人新增' }], version: 'srv9' }) }
    return { ok: true, status: 200, json: async () => ({ success: true, version: 'srv10' }) }
  }
  const sm2 = new StorageManager({ storage: store, fetchImpl: sm2Fetch, uploadTimeoutMs: 2000 })
  sm2.set('stories', [{ id: 1, title: '本地故事' }])
  const r2 = await sm2.push('stories', [{ id: 1, title: '本地故事' }])
  assert.equal(r2.ok, true)
  assert.equal(calls2[1].value.length, 2, '普通同步 409 仍应按 id 合并家人新增数据')
  sm.cancelAllTimers()
  sm2.cancelAllTimers()
})

test('W11 AboutPage 导入与云恢复共用 applyBackupRestore：等 hydrate、清缺失键、校验 ok（仅 script 逻辑）', () => {
  const src = readFileSync(new URL('../src/pages/AboutPage.vue', import.meta.url), 'utf8')
  const helper = src.slice(src.indexOf('const applyBackupRestore = async'), src.indexOf('const handleCloudRestore = async'))
  assert.match(helper, /await storage\.whenHydrated\(\)/)
  assert.match(helper, /storage\.setAll\(/)
  assert.ok(helper.indexOf('whenHydrated') < helper.indexOf('storage.setAll'), '必须先等 hydrate 再 setAll')
  assert.match(helper, /missingKeys/)
  assert.match(helper, /\{ overwrite: true \}/)
  assert.match(helper, /r\.ok !== true/)
  const fn = src.slice(src.indexOf('const handleFileSelect = async'), src.indexOf('const clearData = async'))
  assert.match(fn, /await applyBackupRestore\(data\)/)
  assert.match(fn, /failedCount.*尚未恢复完成/)
})
