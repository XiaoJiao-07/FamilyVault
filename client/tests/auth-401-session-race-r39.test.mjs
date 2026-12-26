// 第三十九阶段任务 2：401 认证竞态与跨标签页会话保护（真实 Axios + 真实 HTTP 测试服务）
//
// 覆盖任务书要求：
// 1. A 请求发出后切换到 B，A 返回 401 不清除 B 会话；
// 2. A 的显式 Token 撤销请求返回 401，B 已登录时不清除 B 会话；
// 3. 两个标签页并发登录不同账号，最终本地身份/家庭/归档与服务端会话一致；
// 4. 旧账号请求晚于新账号登录完成返回 401，不污染 B Token/USER/家庭/元数据；
// 5. 当前有效账号请求返回 401，清理会话并安全归档；
// 6. 当前 Token 被服务端撤销，401 清理会话并归档；
// 7. 账号切换时多个旧请求同时返回 401，B 会话不受影响；
// 8. 401 到达时 localStorage 清理失败，fail-closed 阻断并重定向隔离页；
// 9. 请求取消与 401 同时发生，结果 session-invalidated 且不误清当前会话；
// 10. 登录失败 401 不能清除已有有效会话；
// 附加审计回归：checkAuth 旧响应不得覆盖新账号、logout 期间登录 B 不得清除 B、
// downloadData 元数据写入失败必须如实返回、旧 Token 撤销网络异常不得冒充成功且可重试恢复。

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import axios from 'axios'

const PASSWORD = 'Passw0rd-Stage39!'

class FakeLocalStorage {
  constructor() {
    this.map = new Map()
    this.faults = {}
  }
  getItem(k) {
    const key = String(k)
    if (this.faults.getItem && this.faults.getItem(key)) throw new Error('getItem failed')
    return this.map.has(key) ? this.map.get(key) : null
  }
  setItem(k, v) {
    const key = String(k)
    if (this.faults.setItem && this.faults.setItem(key, String(v))) {
      const error = new Error('QuotaExceededError')
      error.name = 'QuotaExceededError'
      throw error
    }
    this.map.set(key, String(v))
  }
  removeItem(k) {
    const key = String(k)
    if (this.faults.removeItem && this.faults.removeItem(key)) throw new Error('removeItem failed')
    this.map.delete(key)
  }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
  reset() {
    this.map.clear()
    this.faults = {}
  }
}

const fake = new FakeLocalStorage()
globalThis.localStorage = fake
const redirects = []
globalThis.window = {
  location: { replace(url) { redirects.push(String(url)) } }
}

/* ---------------- 可控 HTTP 测试服务：真实会话、真实撤销、可挂起/注入 401/断网 ---------------- */

const state = {
  users: new Map(),
  sessions: new Map(),
  familyData: new Map(),
  requests: [],
  interceptors: [],
  networkFaults: [],
  nextUserId: 10,
  nextToken: 1,
  nextVersion: 1
}

function resetServer() {
  state.users.clear()
  state.sessions.clear()
  state.familyData.clear()
  state.requests.length = 0
  state.interceptors.length = 0
  state.networkFaults.length = 0
  state.nextToken = 1
  state.nextVersion = 1
  addUser({ id: 1, username: 'alice', displayName: 'Alice', familyId: '11' })
  addUser({ id: 2, username: 'bob', displayName: 'Bob', familyId: '22' })
  addUser({ id: 3, username: 'carol', displayName: 'Carol', familyId: '33' })
  setFamilyRecord('11', 'heirlooms', [{ id: 'a1', title: 'A 家庭传家宝' }], 'v1')
  setFamilyRecord('22', 'heirlooms', [{ id: 'b1', title: 'B 家庭传家宝' }], 'v1')
  setFamilyRecord('22', 'family_members', [{ id: 'bm1', name: 'B 成员' }], 'v1')
}

function addUser({ id, username, displayName, familyId, password = PASSWORD }) {
  state.users.set(username, { id, username, displayName, familyId, password })
}

function setFamilyRecord(familyId, key, value, version) {
  if (!state.familyData.has(familyId)) state.familyData.set(familyId, new Map())
  state.familyData.get(familyId).set(key, { value, version })
}

function publicUser(user) {
  return { id: user.id, username: user.username, displayName: user.displayName }
}

function issueToken(username) {
  const user = state.users.get(username)
  const token = `fv-token-${username}-${state.nextToken++}-${Math.random().toString(16).slice(2)}`
  state.sessions.set(token, { userId: user.id, username, valid: true })
  return token
}

function revokeServerToken(token) {
  const session = state.sessions.get(token)
  if (session) session.valid = false
}

function sessionValid(token) {
  return Boolean(state.sessions.get(token)?.valid)
}

function tokenFromHeaders(headers) {
  const x = headers['x-auth-token']
  if (typeof x === 'string' && x.trim()) return x.trim()
  const auth = headers.authorization
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim()
  return ''
}

function currentUser(ctx) {
  if (!ctx.token) return null
  const session = state.sessions.get(ctx.token)
  if (!session || session.valid !== true) return null
  return state.users.get(session.username) || null
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text)
  })
  res.end(text)
}

function holdRequest(matcher) {
  let done = false
  let arrivedResolve
  let releaseResolve
  const arrived = new Promise(resolve => { arrivedResolve = resolve })
  const handler = async (ctx) => {
    if (done || !matcher(ctx)) return null
    done = true
    arrivedResolve(ctx)
    const result = await new Promise(resolve => { releaseResolve = resolve })
    return result || null
  }
  state.interceptors.push(handler)
  return {
    arrived,
    release(result = null) {
      const idx = state.interceptors.indexOf(handler)
      if (idx >= 0) state.interceptors.splice(idx, 1)
      if (releaseResolve) releaseResolve(result)
    }
  }
}

function authServerHandler(req, res, bodyText) {
  const parseUrl = new URL(req.url, 'http://127.0.0.1')
  const ctx = {
    method: req.method.toUpperCase(),
    path: parseUrl.pathname,
    url: req.url,
    body: (() => { try { return bodyText ? JSON.parse(bodyText) : null } catch { return null } })(),
    headers: req.headers,
    token: tokenFromHeaders(req.headers),
    status: null
  }
  state.requests.push(ctx)

  ;(async () => {
    if (state.networkFaults.some(fn => fn(ctx))) {
      ctx.status = 'network-error'
      req.socket.destroy()
      return
    }
    for (const fn of [...state.interceptors]) {
      const override = await fn(ctx)
      if (override) {
        ctx.status = override.status ?? 200
        sendJson(res, ctx.status, override.body ?? {})
        return
      }
    }
    route(ctx, res)
  })().catch((error) => {
    if (!res.headersSent) sendJson(res, 500, { success: false, message: error.message })
  })
}

function route(ctx, res) {
  const { method, path } = ctx
  const user = currentUser(ctx)

  if (path === '/api/auth/login' && method === 'POST') {
    const entry = state.users.get(ctx.body?.username)
    if (!entry || entry.password !== ctx.body?.password) {
      ctx.status = 401
      sendJson(res, 401, { success: false, message: '用户名或密码错误' })
      return
    }
    const token = issueToken(entry.username)
    ctx.status = 200
    sendJson(res, 200, { success: true, token, user: publicUser(entry) })
    return
  }

  if (path === '/api/auth/register' && method === 'POST') {
    if (state.users.has(ctx.body?.username)) {
      ctx.status = 409
      sendJson(res, 409, { success: false, message: '用户名已存在' })
      return
    }
    const id = state.nextUserId++
    const familyId = String(100 + id)
    addUser({
      id,
      username: ctx.body.username,
      displayName: ctx.body.displayName || ctx.body.username,
      familyId
    })
    const token = issueToken(ctx.body.username)
    ctx.status = 200
    sendJson(res, 200, { success: true, token, user: publicUser(state.users.get(ctx.body.username)) })
    return
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    const session = state.sessions.get(ctx.token)
    if (session && session.valid === true) {
      session.valid = false
      ctx.status = 200
      sendJson(res, 200, { success: true })
      return
    }
    ctx.status = 401
    sendJson(res, 401, { success: false, message: '会话已失效', reason: 'unauthorized' })
    return
  }

  if (path === '/api/auth/me' && method === 'GET') {
    if (!user) {
      ctx.status = 401
      sendJson(res, 401, { success: false, message: '未登录', reason: 'unauthorized' })
      return
    }
    ctx.status = 200
    sendJson(res, 200, { success: true, user: publicUser(user) })
    return
  }

  if (path.startsWith('/api/family') && user) {
    ctx.status = 200
    sendJson(res, 200, { success: true, data: { id: user.familyId, name: `Family ${user.familyId}` }, role: 'owner' })
    return
  }

  if (path === '/api/data' && method === 'GET') {
    if (!user) {
      ctx.status = 401
      sendJson(res, 401, { success: false, message: '未登录', reason: 'unauthorized' })
      return
    }
    const data = {}
    for (const [key, record] of (state.familyData.get(user.familyId) || new Map())) {
      data[key] = { value: record.value, version: record.version }
    }
    ctx.status = 200
    sendJson(res, 200, { success: true, data, familyId: user.familyId })
    return
  }

  if (path.startsWith('/api/data/')) {
    if (!user) {
      ctx.status = 401
      sendJson(res, 401, { success: false, message: '未登录', reason: 'unauthorized' })
      return
    }
    const key = decodeURIComponent(path.slice('/api/data/'.length))
    const family = state.familyData.get(user.familyId) || new Map()
    if (method === 'GET') {
      const record = family.get(key)
      ctx.status = 200
      sendJson(res, 200, {
        success: true,
        data: record ? record.value : null,
        version: record ? record.version : null,
        familyId: user.familyId
      })
      return
    }
    if (method === 'PUT') {
      if (String(ctx.body?.expectedFamilyId ?? '') !== String(user.familyId)) {
        ctx.status = 409
        sendJson(res, 409, { success: false, reason: 'family-scope-mismatch', message: '家庭作用域不一致' })
        return
      }
      const existing = family.get(key)
      if (existing && ctx.body?.baseVersion !== existing.version) {
        ctx.status = 409
        sendJson(res, 409, { success: false, reason: 'version-mismatch', message: '版本冲突' })
        return
      }
      const version = `srv-${state.nextVersion++}`
      setFamilyRecord(user.familyId, key, ctx.body?.value, version)
      ctx.status = 200
      sendJson(res, 200, { success: true, version })
      return
    }
  }

  if (path.startsWith('/api/geo')) {
    ctx.status = 200
    sendJson(res, 200, { success: true, data: [] })
    return
  }

  if (path.startsWith('/api/')) {
    if (!user) {
      ctx.status = 401
      sendJson(res, 401, { success: false, message: '未登录', reason: 'unauthorized' })
      return
    }
    ctx.status = 200
    sendJson(res, 200, { success: true, data: {} })
    return
  }

  ctx.status = 404
  sendJson(res, 404, { success: false, message: 'not found' })
}

resetServer()
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => authServerHandler(req, res, Buffer.concat(chunks).toString('utf8')))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const origin = `http://127.0.0.1:${port}`

// 保留真实 Axios 请求/响应拦截器与真实 HTTP 适配器，仅将 baseURL 指向可控测试服务
const originalCreate = axios.create
axios.create = function patchedCreate(config = {}) {
  const patched = { ...config, proxy: false }
  if (patched.baseURL === '/api') patched.baseURL = `${origin}/api`
  return originalCreate.call(axios, patched)
}

const { authAPI, dataAPI, familyAPI, syncAPI } = await import('../src/utils/api.js')
const {
  default: storage,
  ACTIVE_FAMILY_KEY,
  ISOLATION_BLOCK_KEY,
  scopeKey,
  scopedMetaKey
} = await import('../src/utils/storage.js')
const { TOKEN_KEY, USER_KEY, evaluateRouteAccess } = await import('../src/utils/sessionGuard.js')
const { installSessionSync } = await import('../src/utils/sessionSync.js')

storage.fetchImpl = (url, options) => fetch(url.startsWith('http') ? url : `${origin}${url}`, options)

function resetWorld() {
  resetServer()
  fake.reset()
  redirects.length = 0
  storage.store = fake
  storage.isolationBlockMemory = null
  storage.sessionEpoch = 0
  storage.activeControllers.clear()
  storage.cancelAllTimers()
  storage.deferredWrites.clear()
  storage.switching = false
  storage.hydrated = false
  storage.lastSyncedAt = null
  storage.status = 'idle'
  storage.fetchImpl = (url, options) => fetch(url.startsWith('http') ? url : `${origin}${url}`, options)
  storage.lastObservedSession = storage.captureSessionState()
}

function parseStoredUser() {
  const raw = fake.getItem(USER_KEY)
  return raw ? JSON.parse(raw) : null
}

function archiveKeys() {
  return [...fake.map.keys()].filter(k => k.startsWith('familyvault__archive_')).sort()
}

function readMeta(familyId) {
  const raw = fake.getItem(scopedMetaKey(familyId))
  return raw ? JSON.parse(raw) : null
}

async function loginAndHydrate(username) {
  const result = await authAPI.login(username, PASSWORD)
  assert.equal(result.success, true, `login ${username} failed: ${JSON.stringify(result)}`)
  const hydrated = await storage.hydrate(true)
  assert.equal(hydrated.ok, true, `hydrate ${username} failed: ${JSON.stringify(hydrated)}`)
  return {
    token: fake.getItem(TOKEN_KEY),
    user: parseStoredUser(),
    familyId: fake.getItem(ACTIVE_FAMILY_KEY)
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 20))

test('1. A 请求发出后切换到 B，A 返回 401 不清除 B 的 Token/USER/活动家庭/归档', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hold = holdRequest(ctx => ctx.path === '/api/family' && ctx.token === alice.token)
  const pending = familyAPI.get()
  await hold.arrived

  const bob = await loginAndHydrate('bob')
  assert.equal(bob.user.username, 'bob')
  assert.equal(bob.familyId, '22')
  const archivesBefore = archiveKeys()
  assert.equal(archivesBefore.length, 1, 'A 加入 B 登录时旧家庭应归档一次')

  // 服务端撤销 A 会话，A 的迟到请求返回 401
  revokeServerToken(alice.token)
  hold.release(null)
  const result = await pending
  assert.equal(result.success, false)
  await flush()

  assert.equal(fake.getItem(TOKEN_KEY), bob.token, 'B Token 不得被 A 的 401 清除')
  assert.deepEqual(parseStoredUser(), { id: 2, username: 'bob', displayName: 'Bob' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.deepEqual(archiveKeys(), archivesBefore, 'A 的 401 不得新增/删除归档')
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(storage.isIsolationBlocked(), false)
  assert.equal(readMeta('22').heirlooms, 'v1')
  assert.equal(sessionValid(bob.token), true)
  assert.equal(sessionValid(alice.token), false)
})

test('2. A 的显式 Token 撤销请求返回 401，B 已登录时不得清除 B 会话', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hold = holdRequest(ctx => ctx.path === '/api/auth/logout' && ctx.token === alice.token)
  const logoutPromise = authAPI.logout()
  await hold.arrived

  const bob = await loginAndHydrate('bob')
  const archivesBefore = archiveKeys()
  revokeServerToken(alice.token)
  hold.release(null) // 服务端 /auth/logout 对已失效的 A 返回 401
  const logoutResult = await logoutPromise
  await flush()

  assert.equal(logoutResult.sessionChanged, true)
  assert.equal(fake.getItem(TOKEN_KEY), bob.token, '旧 Token 撤销 401 不得清除 B Token')
  assert.deepEqual(parseStoredUser(), { id: 2, username: 'bob', displayName: 'Bob' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.deepEqual(archiveKeys(), archivesBefore)
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(storage.isIsolationBlocked(), false)
  assert.equal(sessionValid(bob.token), true)
})

test('3. 两个标签页并发登录不同账号：两种完成顺序最终本地身份与服务端会话保持一致', async () => {
  for (const order of [['alice', 'bob'], ['bob', 'alice']]) {
    resetWorld()
    const holds = {
      alice: holdRequest(ctx => ctx.path === '/api/auth/login' && ctx.body?.username === 'alice'),
      bob: holdRequest(ctx => ctx.path === '/api/auth/login' && ctx.body?.username === 'bob')
    }
    const logins = {
      alice: authAPI.login('alice', PASSWORD),
      bob: authAPI.login('bob', PASSWORD)
    }
    await Promise.all([holds.alice.arrived, holds.bob.arrived])

    // 第一个标签页完成登录并加载自己的家庭
    holds[order[0]].release(null)
    const first = await logins[order[0]]
    assert.equal(first.success, true, JSON.stringify(first))
    const firstToken = fake.getItem(TOKEN_KEY)
    const firstHydrate = await storage.hydrate(true)
    assert.equal(firstHydrate.ok, true, JSON.stringify(firstHydrate))
    const firstFamily = fake.getItem(ACTIVE_FAMILY_KEY)
    assert.ok(firstFamily === '11' || firstFamily === '22')

    // 第二个标签页登录响应稍后到达：必须归档前一账号作用域并写入一致的新身份
    holds[order[1]].release(null)
    const second = await logins[order[1]]
    assert.equal(second.success, true, JSON.stringify(second))
    const secondHydrate = await storage.hydrate(true)
    assert.equal(secondHydrate.ok, true, JSON.stringify(secondHydrate))
    await flush()

    const expectedFamily = order[1] === 'alice' ? '11' : '22'
    const token = fake.getItem(TOKEN_KEY)
    const storedUser = parseStoredUser()
    assert.equal(storedUser.username, order[1], '最终 Token 与 USER_KEY 必须属于同一账号')
    assert.equal(storedUser.displayName, order[1] === 'alice' ? 'Alice' : 'Bob')
    assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), expectedFamily)
    assert.equal(storage.getActiveFamilyId(), expectedFamily)
    assert.ok(storage.token() === token)
    assert.equal(state.sessions.get(token)?.username, order[1], '最终 Token 必须对应服务端真实会话')
    assert.equal(sessionValid(token), true)
    assert.equal(state.sessions.get(firstToken)?.username, order[0], '先登录账号的服务端会话保持独立')
    assert.equal(archiveKeys().length, 1, '被覆盖账号的作用域必须安全归档一次')
    const archive = JSON.parse(fake.getItem(archiveKeys()[0]))
    assert.equal(archive.familyId, firstFamily)
    assert.equal(String(archive.userId), String(order[0] === 'alice' ? 1 : 2))
    assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
    assert.equal(readMeta(expectedFamily).heirlooms, 'v1')
    assert.equal(JSON.parse(fake.getItem(scopeKey(expectedFamily, 'heirlooms')))[0].title,
      order[1] === 'alice' ? 'A 家庭传家宝' : 'B 家庭传家宝')
  }
})

test('4. 旧账号请求晚于新账号登录完成并返回 401：不得污染 B Token/USER/家庭/同步元数据', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hold = holdRequest(ctx => ctx.path === '/api/family' && ctx.token === alice.token)
  const stalePending = familyAPI.get()
  await hold.arrived

  const bob = await loginAndHydrate('bob')
  const archivesBefore = archiveKeys()
  const metaBefore = readMeta('22')
  const dataBefore = fake.getItem(scopeKey('22', 'heirlooms'))

  revokeServerToken(alice.token)
  hold.release({ status: 401, body: { success: false, message: '旧会话已撤销' } })
  const staleResult = await stalePending
  await flush()

  assert.equal(staleResult.success, false)
  assert.equal(fake.getItem(TOKEN_KEY), bob.token)
  assert.deepEqual(parseStoredUser(), { id: 2, username: 'bob', displayName: 'Bob' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.deepEqual(archiveKeys(), archivesBefore)
  assert.deepEqual(readMeta('22'), metaBefore)
  assert.equal(fake.getItem(scopeKey('22', 'heirlooms')), dataBefore)
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(sessionValid(bob.token), true)
})

test('5. 当前有效账号请求返回 401：清理本地会话并安全归档旧家庭数据', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hold = holdRequest(ctx => ctx.path === '/api/family' && ctx.token === alice.token)
  const pending = familyAPI.get()
  await hold.arrived
  hold.release({ status: 401, body: { success: false, message: 'unauthorized' } })
  const result = await pending
  await flush()

  assert.equal(result.success, false)
  assert.equal(fake.getItem(TOKEN_KEY), null)
  assert.equal(fake.getItem(USER_KEY), null)
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null)
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(storage.isIsolationBlocked(), false)
  assert.equal(archiveKeys().length, 1)
  const archive = JSON.parse(fake.getItem(archiveKeys()[0]))
  assert.equal(archive.familyId, '11')
  assert.equal(String(archive.userId), '1')
  assert.equal(redirects.length, 0)
})

test('6. 当前 Token 被服务端撤销：401 清理会话并归档，checkAuth 返回未登录', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  revokeServerToken(alice.token)
  const me = await authAPI.checkAuth()
  await flush()

  assert.equal(me.loggedIn, false)
  assert.equal(me.isolationBlocked, false)
  assert.equal(fake.getItem(TOKEN_KEY), null)
  assert.equal(fake.getItem(USER_KEY), null)
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null)
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(archiveKeys().length, 1)
  assert.equal(sessionValid(alice.token), false)
})

test('7. 账号切换时多个旧请求同时返回 401：B 会话与同步元数据不受影响且只归档一次', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hFamily = holdRequest(ctx => ctx.path === '/api/family' && ctx.token === alice.token)
  const hMe = holdRequest(ctx => ctx.path === '/api/auth/me' && ctx.token === alice.token)
  const hData = holdRequest(ctx => ctx.path.startsWith('/api/data/') && ctx.token === alice.token)
  const pFamily = familyAPI.get()
  const pMe = authAPI.checkAuth()
  const pData = syncAPI.downloadData('heirlooms')
  await Promise.all([hFamily.arrived, hMe.arrived, hData.arrived])

  const bob = await loginAndHydrate('bob')
  const archivesBefore = archiveKeys()
  const metaBefore = readMeta('22')
  revokeServerToken(alice.token)
  hFamily.release(null)
  hMe.release(null)
  hData.release(null)
  const [rFamily, rMe, rData] = await Promise.all([pFamily, pMe, pData])
  await flush()

  assert.equal(rFamily.success, false)
  assert.equal(rData.success, false)
  assert.equal(rData.reason, 'session-invalidated')
  assert.equal(rMe.loggedIn, true, '旧账号 checkAuth 的 401 不得把已登录的 B 判为未登录')
  assert.equal(rMe.user.username, 'bob')
  assert.equal(fake.getItem(TOKEN_KEY), bob.token)
  assert.deepEqual(parseStoredUser(), { id: 2, username: 'bob', displayName: 'Bob' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.deepEqual(archiveKeys(), archivesBefore)
  assert.equal(archiveKeys().length, 1)
  assert.deepEqual(readMeta('22'), metaBefore)
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(sessionValid(bob.token), true)
})

test('8. 401 到达时 localStorage 清理失败：fail-closed 阻断、保留归档并重定向隔离页', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  fake.faults.removeItem = key => key === TOKEN_KEY
  const hold = holdRequest(ctx => ctx.path === '/api/family' && ctx.token === alice.token)
  const pending = familyAPI.get()
  await hold.arrived
  hold.release({ status: 401, body: { success: false, message: 'unauthorized' } })
  const result = await pending
  await flush()

  assert.equal(result.success, false)
  assert.equal(fake.getItem(TOKEN_KEY), alice.token, '故障注入下 Token 物理残留')
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null, '旧家庭归档成功后活动指针应清理')
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY) !== null, true, '必须写入隔离阻断标记')
  assert.equal(storage.isIsolationBlocked(), true)
  assert.equal(archiveKeys().length, 1, '旧家庭数据必须已安全归档')
  const archive = JSON.parse(fake.getItem(archiveKeys()[0]))
  assert.equal(archive.familyId, '11')
  assert.equal(redirects.at(-1), '/isolation-failure?reason=session-clear-failed')
})

test('9. 请求取消与 401 同时发生：返回 session-invalidated 且不误清当前新账号会话', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hold = holdRequest(ctx => ctx.path.startsWith('/api/data/') && ctx.token === alice.token)
  const pending = syncAPI.downloadData('heirlooms')
  await hold.arrived

  const bob = await loginAndHydrate('bob')
  // 切换账号已触发会话失效与请求取消；同时服务端返回 401
  revokeServerToken(alice.token)
  hold.release({ status: 401, body: { success: false, message: 'unauthorized' } })
  const result = await pending
  await flush()

  assert.equal(result.success, false)
  assert.equal(result.reason, 'session-invalidated')
  assert.equal(fake.getItem(TOKEN_KEY), bob.token)
  assert.deepEqual(parseStoredUser(), { id: 2, username: 'bob', displayName: 'Bob' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(archiveKeys().length, 1)
  assert.equal(readMeta('22').heirlooms, 'v1')
})

test('10. 登录失败 401 不能清除已有有效会话', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const archivesBefore = archiveKeys()
  const dataBefore = fake.getItem(scopeKey('11', 'heirlooms'))
  const metaBefore = readMeta('11')

  const failed = await authAPI.login('alice', 'wrong-password')
  await flush()

  assert.equal(failed.success, false)
  assert.match(failed.message, /用户名或密码错误/)
  assert.equal(fake.getItem(TOKEN_KEY), alice.token)
  assert.deepEqual(parseStoredUser(), { id: 1, username: 'alice', displayName: 'Alice' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '11')
  assert.equal(fake.getItem(scopeKey('11', 'heirlooms')), dataBefore)
  assert.deepEqual(readMeta('11'), metaBefore)
  assert.deepEqual(archiveKeys(), archivesBefore)
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(sessionValid(alice.token), true)
})

test('附加 1. checkAuth 旧响应晚于 B 登录：路由守卫不得用旧账号覆盖 B 身份', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hold = holdRequest(ctx => ctx.path === '/api/auth/me' && ctx.token === alice.token)
  const accessPromise = evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI, storage, storageImpl: fake }
  )
  await hold.arrived

  const bob = await loginAndHydrate('bob')
  const archivesBefore = archiveKeys()
  hold.release(null) // A 的 /auth/me 服务端仍返回 200（旧账号用户）
  const access = await accessPromise
  await flush()

  assert.equal(access.action, 'proceed', JSON.stringify(access))
  assert.equal(fake.getItem(TOKEN_KEY), bob.token)
  assert.deepEqual(parseStoredUser(), { id: 2, username: 'bob', displayName: 'Bob' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.deepEqual(archiveKeys(), archivesBefore)
  assert.equal(archiveKeys().length, 1)
  assert.equal(readMeta('22').heirlooms, 'v1')
  assert.equal(JSON.parse(fake.getItem(scopeKey('22', 'heirlooms')))[0].title, 'B 家庭传家宝')
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
})

test('附加 2. logout 请求期间另一标签页登录 B：旧 logout 完成后不得清除 B 会话', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hold = holdRequest(ctx => ctx.path === '/api/auth/logout' && ctx.token === alice.token)
  const logoutPromise = authAPI.logout()
  await hold.arrived

  const bob = await loginAndHydrate('bob')
  const archivesBefore = archiveKeys()
  hold.release(null) // A 的 logout 服务端成功
  const result = await logoutPromise
  await flush()

  assert.equal(result.success, true)
  assert.equal(result.sessionChanged, true)
  assert.equal(fake.getItem(TOKEN_KEY), bob.token)
  assert.deepEqual(parseStoredUser(), { id: 2, username: 'bob', displayName: 'Bob' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.deepEqual(archiveKeys(), archivesBefore)
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(sessionValid(bob.token), true)
})

test('附加 3. syncAPI.downloadData 元数据写入失败必须明确返回 meta-write-failed', async () => {
  resetWorld()
  await loginAndHydrate('alice')
  const metaBefore = fake.getItem(scopedMetaKey('11'))
  fake.faults.setItem = key => key === scopedMetaKey('11')
  const result = await syncAPI.downloadData('heirlooms')
  assert.equal(result.success, false)
  assert.equal(result.reason, 'meta-write-failed')
  assert.equal(fake.getItem(scopedMetaKey('11')), metaBefore, '写入失败时不得假装元数据已更新')
})

test('附加 4. 旧 Token 撤销遇网络异常不得冒充成功，阻断态保留且联网后重试可撤销服务端会话', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  fake.faults.removeItem = key => key === TOKEN_KEY
  state.networkFaults.push(ctx => ctx.path === '/api/auth/logout')

  const failedLogout = await authAPI.logout()
  assert.equal(failedLogout.success, false)
  assert.equal(failedLogout.isolationBlocked, true)
  assert.equal(failedLogout.tokenCleared, false)
  assert.equal(fake.getItem(TOKEN_KEY), alice.token, 'Token 清理失败应物理残留并由阻断态兜底')
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY) !== null, true)
  assert.equal(storage.isIsolationBlocked(), true)
  assert.equal(archiveKeys().length, 1, '旧家庭数据已归档保留')
  assert.equal(sessionValid(alice.token), true, '网络异常时不得把服务端会话当作已撤销')

  // 恢复网络并解除存储故障后重试：先显式撤销旧 Token，再完成本地清理
  state.networkFaults.length = 0
  fake.faults.removeItem = null
  const recovered = await authAPI.logout()
  assert.equal(recovered.success, true)
  assert.equal(fake.getItem(TOKEN_KEY), null)
  assert.equal(fake.getItem(USER_KEY), null)
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null)
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
  assert.equal(storage.isIsolationBlocked(), false)
  assert.equal(archiveKeys().length, 1, '恢复过程中不得删除既有归档')
  assert.equal(sessionValid(alice.token), false, '恢复联网后旧会话必须被服务端撤销')
})

test('附加 5. 导出备份统一走受保护 dataAPI：旧账号迟到成功响应被丢弃且不污染 B 数据', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  const hold = holdRequest(ctx => ctx.path === '/api/data' && ctx.token === alice.token)
  const pending = dataAPI.getAll()
  await hold.arrived

  const bob = await loginAndHydrate('bob')
  const archivesBefore = archiveKeys()
  const metaBefore = readMeta('22')
  hold.release(null) // A 的 GET /api/data 返回 200 与 A 家庭数据
  const result = await pending
  await flush()

  assert.equal(result.success, false)
  assert.equal(result.reason, 'session-invalidated')
  assert.equal(fake.getItem(TOKEN_KEY), bob.token)
  assert.deepEqual(parseStoredUser(), { id: 2, username: 'bob', displayName: 'Bob' })
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.deepEqual(archiveKeys(), archivesBefore)
  assert.deepEqual(readMeta('22'), metaBefore)
  assert.equal(JSON.parse(fake.getItem(scopeKey('22', 'heirlooms')))[0].title, 'B 家庭传家宝')
  assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
})

test('附加 6. 恢复联网时自动撤销阻断态下残留的旧 Token，撤销失败保持阻断可重试', async () => {
  resetWorld()
  const alice = await loginAndHydrate('alice')
  fake.faults.removeItem = key => key === TOKEN_KEY
  state.networkFaults.push(ctx => ctx.path === '/api/auth/logout')

  const failedLogout = await authAPI.logout()
  assert.equal(failedLogout.isolationBlocked, true)
  assert.equal(fake.getItem(TOKEN_KEY), alice.token)
  assert.equal(storage.isIsolationBlocked(), true)
  assert.equal(sessionValid(alice.token), true)

  const fakeWindow = {
    localStorage: fake,
    addEventListener() {},
    removeEventListener() {}
  }
  const router = {
    currentRoute: { value: { path: '/isolation-failure', query: { reason: 'isolation-pending' } } },
    replace() {}
  }
  const dispose = installSessionSync({
    router,
    storageImpl: storage,
    windowImpl: fakeWindow,
    verifySession: () => authAPI.checkAuth(),
    recoverBlockedSession: () => authAPI.logout()
  })
  try {
    assert.equal(storage.onlineHooks.size, 1, '恢复联网钩子应注册到 StorageManager 单例生命周期')
    // 网络仍断开时触发恢复联网：不得冒充撤销成功，阻断态与残留 Token 保留
    storage.runOnlineHooks()
    await flush()
    assert.equal(sessionValid(alice.token), true)
    assert.equal(fake.getItem(TOKEN_KEY), alice.token)
    assert.equal(storage.isIsolationBlocked(), true)

    // 恢复网络并解除存储故障后再次上线：自动撤销旧会话并完成本地清理
    state.networkFaults.length = 0
    fake.faults.removeItem = null
    storage.runOnlineHooks()
    await flush()
    assert.equal(sessionValid(alice.token), false, '恢复联网后旧会话必须被服务端撤销')
    assert.equal(fake.getItem(TOKEN_KEY), null)
    assert.equal(fake.getItem(USER_KEY), null)
    assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null)
    assert.equal(fake.getItem(ISOLATION_BLOCK_KEY), null)
    assert.equal(storage.isIsolationBlocked(), false)
    assert.equal(archiveKeys().length, 1)
  } finally {
    dispose()
    assert.equal(storage.onlineHooks.size, 0, '卸载后不得残留恢复联网钩子')
  }
})

test.after(async () => {
  axios.create = originalCreate
  await new Promise(resolve => server.close(resolve))
  server.closeAllConnections?.()
})
