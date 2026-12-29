// 第四十阶段：客户端认证传输（bearer / cookie / both）真实 HTTP 集成测试
//
// 运行：node --test client/tests/auth-transport-r40.test.mjs
//
// 使用真实 Axios 实例与拦截器、真实 Node HTTP 服务（真实 Set-Cookie/Cookie/CSRF/Origin 校验），
// 通过测试侧 Cookie Jar 拦截器模拟浏览器对 HttpOnly Cookie 的自动保存与发送；
// 验证默认 Bearer 兼容、Cookie 模式不把凭据写入 JS 可读存储、登录/刷新/退出/401 清理、
// 双轨模式兼容、CSRF 头自动携带以及 Android WebView 协议层 Cookie 流程。

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import axios from 'axios'

const PASSWORD = 'R40-Client-Pass!'
const SESSION_COOKIE = '__Host-fv_session'
const CSRF_COOKIE = '__Host-fv_csrf'

class FakeLocalStorage {
  constructor() { this.map = new Map(); this.faults = {} }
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
  reset() { this.map.clear(); this.faults = {} }
}

const fake = new FakeLocalStorage()
globalThis.localStorage = fake
globalThis.window = { location: { replace() {} } }

/* ---------------- 测试 HTTP 服务：真实 Cookie/CSRF/Origin 语义 ---------------- */

const state = {
  mode: 'bearer',
  users: new Map(),
  sessions: new Map(),
  familyData: new Map(),
  requests: [],
  seq: 1,
  userAgent: null,
  offline: false,
  meGate: null
}

function resetServer(mode) {
  state.mode = mode
  state.users.clear()
  state.sessions.clear()
  state.familyData.clear()
  state.requests.length = 0
  state.seq = 1
  state.userAgent = null
  state.offline = false
  state.meGate = null
  addUser({ id: 1, username: 'alice', displayName: 'Alice', familyId: '11' })
  addUser({ id: 2, username: 'bob', displayName: 'Bob', familyId: '22' })
  state.familyData.set('11', { heirlooms: [{ id: 'a1', title: 'A 家庭传家宝' }] })
  state.familyData.set('22', { heirlooms: [{ id: 'b1', title: 'B 家庭传家宝' }] })
}

function addUser({ id, username, displayName, familyId, password = PASSWORD }) {
  state.users.set(username, { id, username, displayName, familyId, password })
}

function publicUser(user) {
  return { id: user.id, username: user.username, displayName: user.displayName, familyId: user.familyId }
}

function issueSession(user) {
  const n = state.seq++
  const token = `fv-token-${user.username}-${n}-${crypto.randomBytes(6).toString('hex')}`
  const csrf = crypto.randomBytes(32).toString('hex')
  const sessionTag = crypto.randomBytes(16).toString('hex')
  const session = { token, username: user.username, userId: user.id, familyId: user.familyId, csrf, sessionTag, valid: true }
  state.sessions.set(token, session)
  return session
}

function parseCookies(header) {
  const out = {}
  if (typeof header !== 'string') return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    let value = part.slice(idx + 1).trim()
    try { value = decodeURIComponent(value) } catch { /* keep */ }
    out[name] = value
  }
  return out
}

function cookieHeader(pairs) {
  return pairs.map(([k, v]) => `${k}=${v}`).join('; ')
}

function sessionCookieLine(token) {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax`
}

function csrfCookieLine(csrf) {
  return `${CSRF_COOKIE}=${csrf}; Path=/; Max-Age=604800; Secure; SameSite=Lax`
}

function clearCookieLines() {
  return [
    `${SESSION_COOKIE}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`,
    `${CSRF_COOKIE}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Lax`
  ]
}

function sendJson(res, status, body, setCookies = []) {
  const text = JSON.stringify(body)
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text)
  }
  if (setCookies.length) headers['Set-Cookie'] = setCookies
  res.writeHead(status, headers)
  res.end(text)
}

function bearerFromReq(req) {
  const x = req.headers['x-auth-token']
  if (typeof x === 'string' && x.trim()) return x.trim()
  const auth = req.headers.authorization
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim()
  return ''
}

function originFromReq(req) {
  return `http://${req.headers.host}`
}

function originAllowed(req) {
  const origin = req.headers.origin
  return typeof origin === 'string' && origin === originFromReq(req)
}

function cookieAuthUnsafeCheck(req, session) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method).toUpperCase())) return { ok: true }
  if (!originAllowed(req)) return { ok: false, status: 403, reason: 'origin-not-allowed' }
  const cookies = parseCookies(req.headers.cookie)
  const header = req.headers['x-csrf-token']
  if (!header || header !== cookies[CSRF_COOKIE] || header !== session.csrf) {
    return { ok: false, status: 403, reason: 'csrf-token-invalid' }
  }
  return { ok: true }
}

/** 解析请求认证，返回 { ok, session, via } 或 { ok:false, status, reason } */
function resolveAuth(req) {
  const bearer = bearerFromReq(req)
  const cookies = parseCookies(req.headers.cookie)
  const cookieToken = cookies[SESSION_COOKIE] || ''
  const bearerSession = bearer ? state.sessions.get(bearer) : null
  const cookieSession = cookieToken ? state.sessions.get(cookieToken) : null
  const bearerValid = Boolean(bearerSession && bearerSession.valid)
  const cookieValid = Boolean(cookieSession && cookieSession.valid)

  if (state.mode === 'bearer') {
    if (!bearerValid) return { ok: false, status: 401, reason: 'unauthorized' }
    return { ok: true, session: bearerSession, via: 'bearer' }
  }
  if (state.mode === 'cookie') {
    if (bearer) return { ok: false, status: 401, reason: 'auth-transport-mismatch' }
    if (!cookieValid) return { ok: false, status: 401, reason: 'unauthorized' }
    const check = cookieAuthUnsafeCheck(req, cookieSession)
    if (!check.ok) return check
    return { ok: true, session: cookieSession, via: 'cookie' }
  }
  // both
  if (bearer && cookieToken) {
    if (!bearerValid || !cookieValid) return { ok: false, status: 401, reason: 'auth-credential-invalid' }
    if (bearerSession.token !== cookieSession.token) return { ok: false, status: 401, reason: 'auth-credential-conflict' }
    return { ok: true, session: bearerSession, via: 'bearer' }
  }
  if (bearer) {
    if (!bearerValid) return { ok: false, status: 401, reason: 'unauthorized' }
    return { ok: true, session: bearerSession, via: 'bearer' }
  }
  if (cookieToken) {
    if (!cookieValid) return { ok: false, status: 401, reason: 'unauthorized' }
    const check = cookieAuthUnsafeCheck(req, cookieSession)
    if (!check.ok) return check
    return { ok: true, session: cookieSession, via: 'cookie' }
  }
  return { ok: false, status: 401, reason: 'unauthorized' }
}

function handleLogin(req, res, body) {
  if (state.mode !== 'bearer' && !originAllowed(req)) {
    return sendJson(res, 403, { success: false, reason: 'origin-not-allowed' })
  }
  const user = state.users.get(body?.username)
  if (!user || user.password !== body?.password) {
    return sendJson(res, 401, { success: false, message: '用户名或密码错误' })
  }
  const session = issueSession(user)
  if (state.mode === 'bearer') {
    return sendJson(res, 200, { success: true, token: session.token, user: publicUser(user) })
  }
  const cookies = [sessionCookieLine(session.token), csrfCookieLine(session.csrf)]
  const payload = {
    success: true,
    transport: state.mode,
    csrfToken: session.csrf,
    csrfCookieName: CSRF_COOKIE,
    sessionTag: session.sessionTag,
    user: publicUser(user)
  }
  if (state.mode === 'both') payload.token = session.token
  return sendJson(res, 200, payload, cookies)
}

function handleRegister(req, res, body) {
  if (state.mode !== 'bearer' && !originAllowed(req)) {
    return sendJson(res, 403, { success: false, reason: 'origin-not-allowed' })
  }
  const username = String(body?.username || '')
  if (!username || state.users.has(username)) return sendJson(res, 409, { success: false })
  const id = 100 + state.users.size
  const familyId = String(1000 + id)
  const user = { id, username, displayName: body?.displayName || username, familyId, password: body?.password || '' }
  state.users.set(username, user)
  state.familyData.set(familyId, {})
  const session = issueSession(user)
  const family = { id: familyId, name: `${username} 的家` }
  if (state.mode === 'bearer') {
    return sendJson(res, 200, { success: true, token: session.token, user: publicUser(user), family })
  }
  const cookies = [sessionCookieLine(session.token), csrfCookieLine(session.csrf)]
  const payload = {
    success: true,
    transport: state.mode,
    csrfToken: session.csrf,
    csrfCookieName: CSRF_COOKIE,
    sessionTag: session.sessionTag,
    user: publicUser(user),
    family
  }
  if (state.mode === 'both') payload.token = session.token
  return sendJson(res, 200, payload, cookies)
}

function handleLogout(req, res) {
  const bearer = bearerFromReq(req)
  const cookies = parseCookies(req.headers.cookie)
  const cookieToken = cookies[SESSION_COOKIE] || ''
  const bearerSession = bearer ? state.sessions.get(bearer) : null
  const cookieSession = cookieToken ? state.sessions.get(cookieToken) : null

  if (state.mode === 'cookie' && bearer) {
    return sendJson(res, 401, { success: false, reason: 'auth-transport-mismatch' })
  }
  if (state.mode === 'both' && bearer && cookieToken) {
    if (bearerSession?.valid && cookieSession?.valid && bearerSession.token !== cookieSession.token) {
      return sendJson(res, 401, { success: false, reason: 'auth-credential-conflict' })
    }
  }
  const via = (state.mode === 'cookie' || (state.mode === 'both' && !bearer)) ? 'cookie' : 'bearer'
  const session = via === 'cookie'
    ? (cookieSession?.valid ? cookieSession : null)
    : (bearerSession?.valid ? bearerSession : null)

  if (via === 'cookie' && session) {
    const check = cookieAuthUnsafeCheck(req, session)
    if (!check.ok) return sendJson(res, check.status, { success: false, reason: check.reason })
    const tag = req.headers['x-session-tag']
    if (typeof tag === 'string' && tag.trim() && tag.trim() !== session.sessionTag) {
      return sendJson(res, 200, { success: true, revoked: false, sessionChanged: true })
    }
  }
  if (session) session.valid = false
  const clear = state.mode === 'bearer' && !cookieToken ? [] : clearCookieLines()
  return sendJson(res, 200, { success: true, revoked: Boolean(session) }, clear)
}

function handleDataGet(req, res) {
  const auth = resolveAuth(req)
  if (!auth.ok) return sendJson(res, auth.status, { success: false, reason: auth.reason })
  const familyData = state.familyData.get(auth.session.familyId) || {}
  const data = {}
  for (const [key, value] of Object.entries(familyData)) {
    data[key] = { value, version: 'v1' }
  }
  return sendJson(res, 200, { success: true, familyId: auth.session.familyId, data })
}

function handleDataPut(req, res, key, body) {
  const auth = resolveAuth(req)
  if (!auth.ok) return sendJson(res, auth.status, { success: false, reason: auth.reason })
  if (body?.expectedFamilyId != null && String(body.expectedFamilyId) !== String(auth.session.familyId)) {
    return sendJson(res, 409, { success: false, reason: 'family-scope-mismatch' })
  }
  const familyData = state.familyData.get(auth.session.familyId) || {}
  familyData[key] = body?.value
  state.familyData.set(auth.session.familyId, familyData)
  return sendJson(res, 200, { success: true, version: `v-${Date.now()}` })
}

let baseOrigin = ''

const server = http.createServer((req, res) => {
  if (state.offline) {
    req.socket.destroy()
    return
  }
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = null
    try { body = raw ? JSON.parse(raw) : null } catch { body = null }
    const url = new URL(req.url, baseOrigin)
    const record = {
      method: req.method.toUpperCase(),
      path: url.pathname,
      headers: req.headers,
      body
    }
    state.requests.push(record)
    if (state.userAgent) req.headers['user-agent'] = state.userAgent

    if (url.pathname === '/api/auth/login' && req.method === 'POST') return handleLogin(req, res, body)
    if (url.pathname === '/api/auth/register' && req.method === 'POST') return handleRegister(req, res, body)
    if (url.pathname === '/api/auth/logout' && req.method === 'POST') return handleLogout(req, res)
    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      return (async () => {
        if (state.meGate) await state.meGate
        const auth = resolveAuth(req)
        if (!auth.ok) return sendJson(res, auth.status, { success: false, reason: auth.reason })
        const user = state.users.get(auth.session.username)
        return sendJson(res, 200, { success: true, user: publicUser(user) })
      })().catch(() => { try { res.destroy() } catch { /* ignore */ } })
    }
    if (url.pathname === '/api/data' && req.method === 'GET') return handleDataGet(req, res)
    const dataMatch = url.pathname.match(/^\/api\/data\/([^/]+)$/)
    if (dataMatch && req.method === 'PUT') return handleDataPut(req, res, decodeURIComponent(dataMatch[1]), body)
    if (dataMatch && req.method === 'GET') {
      const auth = resolveAuth(req)
      if (!auth.ok) return sendJson(res, auth.status, { success: false, reason: auth.reason })
      const familyData = state.familyData.get(auth.session.familyId) || {}
      return sendJson(res, 200, { success: true, data: familyData[decodeURIComponent(dataMatch[1])] ?? null, version: 'v1' })
    }
    return sendJson(res, 404, { success: false, message: 'not found' })
  })
})

await new Promise((resolve, reject) => {
  server.listen(0, '127.0.0.1', resolve)
  server.on('error', reject)
})
baseOrigin = `http://127.0.0.1:${server.address().port}`

/* ---------------- Axios 包装：真实 Cookie Jar 拦截器（模拟浏览器 Cookie 行为） ---------------- */

const jar = new Map()

function cookieHeaderFromJar() {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

function applySetCookie(rawSetCookie) {
  if (!rawSetCookie) return
  const list = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie]
  for (const raw of list) {
    const parts = String(raw).split(';').map(s => s.trim())
    const pair = parts[0] || ''
    const idx = pair.indexOf('=')
    if (idx <= 0) continue
    const name = pair.slice(0, idx).trim()
    let value = pair.slice(idx + 1)
    try { value = decodeURIComponent(value) } catch { /* keep */ }
    const maxAgePart = parts.find(p => /^max-age=/i.test(p))
    const maxAge = maxAgePart ? Number(maxAgePart.split('=')[1]) : null
    if (value === '' || maxAge === 0) jar.delete(name)
    else jar.set(name, value)
  }
}

const originalCreate = axios.create
axios.create = function patchedCreate(config = {}) {
  const instance = originalCreate({ ...config, baseURL: `${baseOrigin}/api` })
  instance.interceptors.request.use((cfg) => {
    const headers = cfg.headers
    const set = (name, value) => {
      if (headers && typeof headers.set === 'function') headers.set(name, value)
      else if (headers) headers[name] = value
    }
    if (jar.size > 0 && !(headers && (headers.Cookie || headers.cookie))) {
      set('Cookie', cookieHeaderFromJar())
    }
    if (!(headers && (headers.Origin || headers.origin))) set('Origin', baseOrigin)
    if (state.userAgent) set('User-Agent', state.userAgent)
    return cfg
  })
  instance.interceptors.response.use(
    (res) => {
      applySetCookie(res.headers?.['set-cookie'])
      return res
    },
    (error) => {
      if (error.response) applySetCookie(error.response.headers?.['set-cookie'])
      return Promise.reject(error)
    }
  )
  return instance
}

const { authAPI, dataAPI, syncAPI } = await import('../src/utils/api.js')
const {
  default: storage,
  ACTIVE_FAMILY_KEY,
  scopedMetaKey
} = await import('../src/utils/storage.js')
const { TOKEN_KEY, USER_KEY } = await import('../src/utils/sessionGuard.js')
const {
  AUTH_TRANSPORT_STORAGE_KEY,
  CSRF_TOKEN_STORAGE_KEY,
  CSRF_COOKIE_NAME_STORAGE_KEY
} = await import('../src/utils/authTransport.js')

function resetWorld(mode) {
  resetServer(mode)
  fake.reset()
  jar.clear()
  storage.store = fake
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
  storage.fetchImpl = (url, options = {}) => {
    const headers = { ...(options.headers || {}) }
    if (jar.size > 0 && !headers.Cookie) headers.Cookie = cookieHeaderFromJar()
    if (!headers.Origin) headers.Origin = baseOrigin
    if (state.userAgent) headers['User-Agent'] = state.userAgent
    return fetch(url.startsWith('http') ? url : `${baseOrigin}${url}`, { ...options, headers })
  }
  storage.lastObservedSession = storage.captureSessionState()
}

function parseStoredUser() {
  const raw = fake.getItem(USER_KEY)
  return raw ? JSON.parse(raw) : null
}

function archiveKeys() {
  return [...fake.map.keys()].filter(k => k.startsWith('familyvault__archive_')).sort()
}

function requestsTo(pathname, method = null) {
  return state.requests.filter(r => r.path === pathname && (!method || r.method === method))
}

async function loginCookieUser(username) {
  const res = await authAPI.login(username, PASSWORD)
  assert.equal(res.success, true, `login failed: ${JSON.stringify(res)}`)
  return res
}

test.after(async () => {
  axios.create = originalCreate
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
})

test('1. 默认 Bearer 模式完全兼容：token 存 localStorage、请求头携带、无需 CSRF、退出清理', async () => {
  resetWorld('bearer')
  const login = await authAPI.login('alice', PASSWORD)
  assert.equal(login.success, true)
  const token = fake.getItem(TOKEN_KEY)
  assert.ok(token && !token.startsWith('cookie-session:'))
  assert.equal(fake.getItem(AUTH_TRANSPORT_STORAGE_KEY), null, 'bearer 模式不得写入 Cookie 传输标记')
  assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), null)
  assert.deepEqual(parseStoredUser(), { id: 1, username: 'alice', displayName: 'Alice', familyId: '11' })

  const data = await dataAPI.getAll()
  assert.equal(data.success, true)
  assert.equal(data.familyId, '11')
  const getReq = requestsTo('/api/data', 'GET').at(-1)
  assert.equal(getReq.headers.authorization, `Bearer ${token}`)
  assert.equal(getReq.headers['x-auth-token'], token)
  assert.equal(getReq.headers.cookie, undefined, 'bearer 模式请求不依赖 Cookie')
  assert.equal(getReq.headers['x-csrf-token'], undefined)

  const hydrated = await storage.hydrate(true)
  assert.equal(hydrated.ok, true, JSON.stringify(hydrated))
  const put = await syncAPI.uploadData('heirlooms', [{ id: 'a1', title: '更新' }])
  assert.equal(put.success, true, JSON.stringify(put))
  const putReq = requestsTo('/api/data/heirlooms', 'PUT').at(-1)
  assert.equal(putReq.headers.authorization, `Bearer ${token}`)
  assert.equal(putReq.headers['x-csrf-token'], undefined)

  const logout = await authAPI.logout()
  assert.equal(logout.success, true)
  assert.equal(fake.getItem(TOKEN_KEY), null)
  assert.equal(fake.getItem(USER_KEY), null)
  const logoutReq = requestsTo('/api/auth/logout', 'POST').at(-1)
  assert.equal(logoutReq.headers.authorization, `Bearer ${token}`)
  assert.equal(state.sessions.get(token).valid, false)
})

test('2. Cookie 模式登录：凭据只存在 HttpOnly Cookie，JS 可读存储仅保存非凭据会话标记与 CSRF 令牌', async () => {
  resetWorld('cookie')
  const login = await loginCookieUser('alice')
  assert.equal(login.transport, 'cookie')

  const marker = fake.getItem(TOKEN_KEY)
  assert.match(marker, /^cookie-session:[a-f0-9]{32}$/, 'Cookie 模式仅保存非凭据会话标记')
  assert.equal(marker.includes('.'), false, '不得将 JWT 写入 localStorage')
  assert.equal(fake.getItem(AUTH_TRANSPORT_STORAGE_KEY), 'cookie')
  assert.match(fake.getItem(CSRF_TOKEN_STORAGE_KEY), /^[a-f0-9]{64}$/)
  assert.equal(fake.getItem(CSRF_COOKIE_NAME_STORAGE_KEY), CSRF_COOKIE)
  assert.deepEqual(parseStoredUser(), { id: 1, username: 'alice', displayName: 'Alice', familyId: '11' })

  // 登录响应设置的会话 Cookie 为 HttpOnly，且不允许 JS 读取（浏览器语义）
  // 测试 HTTP 服务模拟 Set-Cookie，Cookie Jar 中存在独立会话与 CSRF Cookie
  assert.ok(jar.get(SESSION_COOKIE), 'Cookie Jar 应保存会话 Cookie')
  assert.ok(jar.get(CSRF_COOKIE), 'Cookie Jar 应保存 CSRF Cookie')
  const loginReq = requestsTo('/api/auth/login', 'POST').at(-1)
  assert.equal(loginReq.headers.authorization, undefined)
  assert.equal(loginReq.headers['x-auth-token'], undefined)

  // 读取数据：只带 Cookie，不带 Authorization / X-Auth-Token
  const data = await dataAPI.getAll()
  assert.equal(data.success, true, JSON.stringify(data))
  assert.equal(data.familyId, '11')
  const getReq = requestsTo('/api/data', 'GET').at(-1)
  assert.ok(getReq.headers.cookie.includes(`${SESSION_COOKIE}=`))
  assert.equal(getReq.headers.authorization, undefined)
  assert.equal(getReq.headers['x-auth-token'], undefined)

  // 数据层 StorageManager（fetch 路径）同样按 Cookie 模式工作：hydrate 不带 Bearer
  const hydrated = await storage.hydrate(true)
  assert.equal(hydrated.ok, true, JSON.stringify(hydrated))
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '11')
  const hydrateReq = requestsTo('/api/data', 'GET').at(-1)
  assert.ok(hydrateReq.headers.cookie.includes(`${SESSION_COOKIE}=`))
  assert.equal(hydrateReq.headers.authorization, undefined)

  // 状态变更：自动附加 X-CSRF-Token，服务端校验通过
  const put = await syncAPI.uploadData('heirlooms', [{ id: 'a1', title: 'Cookie 上传' }])
  assert.equal(put.success, true, JSON.stringify(put))
  const putReq = requestsTo('/api/data/heirlooms', 'PUT').at(-1)
  assert.ok(putReq.headers.cookie.includes(`${SESSION_COOKIE}=`))
  assert.equal(putReq.headers.authorization, undefined)
  assert.equal(putReq.headers['x-auth-token'], undefined)
  assert.equal(putReq.headers['x-csrf-token'], fake.getItem(CSRF_TOKEN_STORAGE_KEY))
  assert.equal(putReq.headers.origin, baseOrigin)
  assert.deepEqual(state.familyData.get('11').heirlooms, [{ id: 'a1', title: 'Cookie 上传' }])
})

test('3. Cookie 模式退出：携带 Cookie+CSRF+会话标签撤销服务端会话并清除 Cookie；旧 Cookie 失效', async () => {
  resetWorld('cookie')
  await loginCookieUser('alice')
  assert.equal((await storage.hydrate(true)).ok, true)
  const oldCookie = jar.get(SESSION_COOKIE)
  assert.ok(oldCookie)

  const logout = await authAPI.logout()
  assert.equal(logout.success, true, JSON.stringify(logout))
  const logoutReq = requestsTo('/api/auth/logout', 'POST').at(-1)
  assert.ok(logoutReq.headers.cookie.includes(`${SESSION_COOKIE}=`))
  assert.match(logoutReq.headers['x-csrf-token'], /^[a-f0-9]{64}$/)
  assert.match(logoutReq.headers['x-session-tag'], /^[a-f0-9]{32}$/)
  assert.equal(logoutReq.headers.authorization, undefined)

  assert.equal(state.sessions.get(oldCookie).valid, false, '服务端会话必须被撤销')
  assert.equal(jar.has(SESSION_COOKIE), false, '退出后 Cookie Jar 不应保留会话 Cookie')
  assert.equal(jar.has(CSRF_COOKIE), false)
  assert.equal(fake.getItem(TOKEN_KEY), null)
  assert.equal(fake.getItem(USER_KEY), null)
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null)
  assert.equal(fake.getItem(AUTH_TRANSPORT_STORAGE_KEY), null)
  assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), null)
  assert.equal(fake.getItem(CSRF_COOKIE_NAME_STORAGE_KEY), null)
  assert.equal(storage.isIsolationBlocked(), false, '归档成功不应误触发隔离阻断')
  assert.equal(archiveKeys().length, 1, '退出时应归档旧家庭作用域')

  // 退出后旧 Cookie 重放（真实 HTTP）必须 401
  const replay = await fetch(`${baseOrigin}/api/auth/me`, {
    headers: { Cookie: `${SESSION_COOKIE}=${oldCookie}`, Origin: baseOrigin }
  })
  assert.equal(replay.status, 401)
})

test('4. Cookie 模式 401 清理与归档：服务端会话失效后 checkAuth 返回未登录且不留可读凭据', async () => {
  resetWorld('cookie')
  await loginCookieUser('alice')
  assert.equal((await storage.hydrate(true)).ok, true)
  const token = jar.get(SESSION_COOKIE)
  state.sessions.get(token).valid = false

  const result = await authAPI.checkAuth()
  assert.equal(result.loggedIn, false)
  const meReq = requestsTo('/api/auth/me', 'GET').at(-1)
  assert.ok(meReq.headers.cookie.includes(`${SESSION_COOKIE}=`))
  assert.equal(meReq.headers.authorization, undefined)
  assert.equal(meReq.headers['x-auth-token'], undefined)

  assert.equal(fake.getItem(TOKEN_KEY), null)
  assert.equal(fake.getItem(USER_KEY), null)
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null)
  assert.equal(storage.isIsolationBlocked(), false)
  assert.equal(archiveKeys().length, 1, '401 清理应安全归档旧家庭数据')
})

test('5. Cookie 模式注册与已有会话保护：登录失败不得清除已有 Cookie 会话或本地状态', async () => {
  resetWorld('cookie')
  const registered = await authAPI.register({
    username: 'carol',
    displayName: 'Carol',
    password: PASSWORD,
    invitationCode: 'ANY'
  })
  assert.equal(registered.success, true, JSON.stringify(registered))
  assert.equal(registered.transport, 'cookie')
  assert.match(fake.getItem(TOKEN_KEY), /^cookie-session:/)
  const existingMarker = fake.getItem(TOKEN_KEY)
  const existingUser = parseStoredUser()
  const existingCookie = jar.get(SESSION_COOKIE)

  // 已有有效会话时登录失败（401）：不得清除本地状态与服务端 Cookie 会话
  const failed = await authAPI.login('carol', 'wrong-password')
  assert.equal(failed.success, false)
  assert.equal(fake.getItem(TOKEN_KEY), existingMarker)
  assert.deepEqual(parseStoredUser(), existingUser)
  assert.equal(jar.get(SESSION_COOKIE), existingCookie)
  assert.equal(state.sessions.get(existingCookie).valid, true)
  assert.equal((await authAPI.checkAuth()).loggedIn, true)
})

test('6. 双轨模式 both：返回 token 并设置 Cookie；Bearer 路径兼容、退出同时清理两种凭据', async () => {
  resetWorld('both')
  const login = await authAPI.login('alice', PASSWORD)
  assert.equal(login.success, true)
  assert.equal(login.transport, 'both')
  const token = fake.getItem(TOKEN_KEY)
  assert.ok(token && !token.startsWith('cookie-session:'), 'both 模式保留 Bearer 兼容')
  assert.equal(fake.getItem(AUTH_TRANSPORT_STORAGE_KEY), 'both')
  assert.ok(jar.get(SESSION_COOKIE), 'both 模式应下发 Cookie')
  assert.ok(jar.get(CSRF_COOKIE))

  const data = await dataAPI.getAll()
  assert.equal(data.success, true)
  const getReq = requestsTo('/api/data', 'GET').at(-1)
  assert.equal(getReq.headers.authorization, `Bearer ${token}`)
  assert.ok(getReq.headers.cookie.includes(`${SESSION_COOKIE}=`))

  const logout = await authAPI.logout()
  assert.equal(logout.success, true)
  const logoutReq = requestsTo('/api/auth/logout', 'POST').at(-1)
  assert.equal(logoutReq.headers.authorization, `Bearer ${token}`)
  assert.equal(state.sessions.get(token).valid, false)
  assert.equal(jar.has(SESSION_COOKIE), false)
  assert.equal(fake.getItem(TOKEN_KEY), null)
  assert.equal(fake.getItem(AUTH_TRANSPORT_STORAGE_KEY), null)

  const oldCookie = token
  const replay = await fetch(`${baseOrigin}/api/auth/me`, {
    headers: { Cookie: `${SESSION_COOKIE}=${oldCookie}`, Origin: baseOrigin }
  })
  assert.equal(replay.status, 401)
})

test('7. 双轨/Android WebView 协议层兼容：WebView UA 下 Cookie 登录、CSRF 写入与退出清理正常，真实设备验收另行标记', async () => {
  resetWorld('cookie')
  state.userAgent = 'Mozilla/5.0 (Linux; Android 14; sdk_gphone64_x86_64; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36'
  const login = await loginCookieUser('alice')
  assert.equal(login.transport, 'cookie')
  const data = await dataAPI.getAll()
  assert.equal(data.success, true)
  const getReq = requestsTo('/api/data', 'GET').at(-1)
  assert.match(getReq.headers['user-agent'], /Android 14.*\bwv\b/, '请求应保持 Android WebView UA')
  assert.ok(getReq.headers.cookie.includes(`${SESSION_COOKIE}=`))
  assert.equal(getReq.headers.authorization, undefined)

  const hydrated = await storage.hydrate(true)
  assert.equal(hydrated.ok, true, JSON.stringify(hydrated))
  const put = await syncAPI.uploadData('heirlooms', [{ id: 'a1', title: 'WebView 写入' }])
  assert.equal(put.success, true, JSON.stringify(put))
  const putReq = requestsTo('/api/data/heirlooms', 'PUT').at(-1)
  assert.equal(putReq.headers['x-csrf-token'], fake.getItem(CSRF_TOKEN_STORAGE_KEY))
  assert.ok(putReq.headers.cookie.includes(`${SESSION_COOKIE}=`))

  const logout = await authAPI.logout()
  assert.equal(logout.success, true)
  assert.equal(jar.size, 0)
  assert.equal(fake.getItem(TOKEN_KEY), null)
})

// ---------------- 第四十三阶段任务五：Cookie 模式认证异常恢复 ----------------

test('8. Cookie 被系统清理：路由守卫优雅回到登录页、清理本地标记/归档/旧 CSRF 元数据，且不产生 401 循环', async () => {
  resetWorld('cookie')
  await loginCookieUser('alice')
  assert.equal((await storage.hydrate(true)).ok, true)
  assert.ok(fake.getItem(TOKEN_KEY))
  assert.ok(fake.getItem(CSRF_TOKEN_STORAGE_KEY))
  const { evaluateRouteAccess } = await import('../src/utils/sessionGuard.js')

  // 模拟浏览器/系统清空 Cookie 存储（HttpOnly 会话 Cookie 与非 HttpOnly CSRF Cookie 均消失）
  jar.delete(SESSION_COOKIE)
  jar.delete(CSRF_COOKIE)
  const access = await evaluateRouteAccess(
    { path: '/heirloom', meta: { requiresAuth: true } },
    { authAPI, storage, storageImpl: fake }
  )
  assert.equal(access.action, 'redirect')
  assert.equal(access.path, '/login')
  assert.equal(requestsTo('/api/auth/me', 'GET').length, 1, '仅发起一次 /auth/me 并收到 401')

  assert.equal(fake.getItem(TOKEN_KEY), null, '本地会话标记必须清理')
  assert.equal(fake.getItem(USER_KEY), null, '本地用户必须清理')
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null, '活动家庭指针必须清理')
  assert.equal(fake.getItem(AUTH_TRANSPORT_STORAGE_KEY), null, 'cookie 模式传输标记必须清理')
  assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), null, '旧 CSRF 令牌元数据必须清理')
  assert.equal(fake.getItem(CSRF_COOKIE_NAME_STORAGE_KEY), null, '旧 CSRF Cookie 名必须清理')
  assert.equal(storage.isIsolationBlocked(), false, '正常清理不应误触隔离阻断')
  assert.equal(archiveKeys().length, 1, '旧家庭作用域应归档而不是删除')

  // 登录页与再次访问受保护路由都不应再发起任何 /auth/me（无 401 循环）
  const loginAccess = await evaluateRouteAccess(
    { path: '/login', meta: { requiresAuth: false } },
    { authAPI, storage, storageImpl: fake }
  )
  assert.equal(loginAccess.action, 'proceed')
  const retryAccess = await evaluateRouteAccess(
    { path: '/', meta: { requiresAuth: true } },
    { authAPI, storage, storageImpl: fake }
  )
  assert.equal(retryAccess.action, 'redirect')
  assert.equal(retryAccess.path, '/login')
  const countBefore = state.requests.length
  const dataAfter = await dataAPI.getAll()
  assert.equal(dataAfter.success, false)
  assert.equal(dataAfter.reason, 'session-invalidated', '无当前会话时的旧请求 401 被识别为已失效会话而非再次触发清理循环')
  assert.equal(state.requests.length, countBefore + 1, '无会话时业务请求最多失败一次而非循环重试')
  assert.equal(requestsTo('/api/auth/me', 'GET').length, 1, '全过程仅一次 401 认证检查')
})

test('9. Cookie 模式多标签页/多 WebView：旧页面迟到 401 不得清理已切换的新账号与会话元数据', async () => {
  resetWorld('cookie')
  await loginCookieUser('alice')
  const markerA = fake.getItem(TOKEN_KEY)
  const cookieA = jar.get(SESSION_COOKIE)
  let releaseMe
  state.meGate = new Promise(resolve => { releaseMe = resolve })
  const pendingCheck = authAPI.checkAuth()
  // 等待旧页面的 /auth/me 已经发出（携带 A 的 Cookie）
  while (requestsTo('/api/auth/me', 'GET').length < 1) await new Promise(r => setTimeout(r, 10))

  // 另一标签页/WebView 完成 B 登录：Cookie 与本地标记/CSRF 元数据切换为 B
  await loginCookieUser('bob')
  const markerB = fake.getItem(TOKEN_KEY)
  const csrfB = fake.getItem(CSRF_TOKEN_STORAGE_KEY)
  assert.notEqual(markerB, markerA)
  assert.equal(jar.get(SESSION_COOKIE), state.sessions.get([...state.sessions.keys()].find(t => state.sessions.get(t).username === 'bob')).token)
  // 旧会话在服务端被撤销后释放迟到响应：A 请求得到 401
  state.sessions.get(cookieA).valid = false
  releaseMe()
  state.meGate = null
  const result = await pendingCheck

  assert.equal(result.loggedIn, true, '迟到 401 不应让调用方误判当前会话失效')
  assert.equal(result.user.username, 'bob')
  assert.equal(result.sessionChanged, true)
  assert.equal(fake.getItem(TOKEN_KEY), markerB, 'B 的本地会话标记必须保留')
  assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), csrfB, 'B 的 CSRF 元数据必须保留')
  assert.equal(parseStoredUser().username, 'bob')
  assert.equal(storage.isIsolationBlocked(), false)
  assert.equal(jar.get(SESSION_COOKIE) !== undefined, true)
  const meAfter = await authAPI.checkAuth()
  assert.equal(meAfter.loggedIn, true)
  assert.equal(meAfter.user.username, 'bob')
})

test('10. Cookie 模式账号切换：旧账号数据归档隔离，新账号不继承旧数据与旧 CSRF 元数据', async () => {
  resetWorld('cookie')
  await loginCookieUser('alice')
  assert.equal((await storage.hydrate(true)).ok, true)
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '11')
  const { scopeKey } = await import('../src/utils/storage.js')
  assert.match(fake.getItem(scopeKey('11', 'heirlooms')), /A 家庭传家宝/)
  const csrfA = fake.getItem(CSRF_TOKEN_STORAGE_KEY)

  // 不先退出，直接登录 B（账号切换）
  await loginCookieUser('bob')
  const markerB = fake.getItem(TOKEN_KEY)
  const cookieB = jar.get(SESSION_COOKIE)
  assert.match(markerB, /^cookie-session:/)
  assert.notEqual(fake.getItem(CSRF_TOKEN_STORAGE_KEY), csrfA, 'B 的 CSRF 令牌必须刷新')
  assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), state.sessions.get(cookieB).csrf)
  assert.equal(archiveKeys().length, 1, 'A 的作用域必须归档')
  assert.match(fake.getItem(archiveKeys()[0]), /A 家庭传家宝/)
  assert.equal(fake.getItem(scopeKey('11', 'heirlooms')), null, '旧作用域数据不得留在活动存储中')

  const checkB = await authAPI.checkAuth()
  assert.equal(checkB.loggedIn, true)
  assert.equal(checkB.user.username, 'bob')
  assert.equal((await storage.hydrate(true)).ok, true)
  assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '22')
  assert.match(fake.getItem(scopeKey('22', 'heirlooms')), /B 家庭传家宝/)
  assert.doesNotMatch(fake.getItem(scopeKey('22', 'heirlooms')) || '', /A 家庭传家宝/)
  assert.equal(parseStoredUser().username, 'bob')
})

test('11. Cookie 模式网络中断/恢复与后台唤醒：离线不误清会话，恢复后复核有效；会话被撤销时唤醒回到登录页且无循环', async () => {
  resetWorld('cookie')
  await loginCookieUser('alice')
  assert.equal((await storage.hydrate(true)).ok, true)
  const marker = fake.getItem(TOKEN_KEY)
  const csrf = fake.getItem(CSRF_TOKEN_STORAGE_KEY)
  const { installSessionSync } = await import('../src/utils/sessionSync.js')
  const redirects = []
  const router = {
    currentRoute: { value: { path: '/heirloom', query: {} } },
    replace: (loc) => { redirects.push(loc) }
  }
  const dispose = installSessionSync({
    router,
    storageImpl: storage,
    windowImpl: { localStorage: fake, BroadcastChannel: null },
    verifySession: () => authAPI.checkAuth()
  })
  try {
    // 网络中断：checkAuth 返回网络错误但不清除本地会话、不归档、不跳转
    state.offline = true
    const offline = await authAPI.checkAuth()
    assert.equal(offline.loggedIn, true)
    assert.equal(offline.networkError, true)
    assert.equal(fake.getItem(TOKEN_KEY), marker)
    assert.equal(fake.getItem(USER_KEY) !== null, true)
    assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), '11')
    assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), csrf)
    assert.equal(archiveKeys().length, 0)
    assert.equal(storage.isIsolationBlocked(), false)

    // 后台唤醒（网络仍不可用）：复核异常不得登出
    storage.runResumeHooks('visibility')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(redirects.length, 0, '离线唤醒复核不得跳转登录页或阻断页')
    assert.equal(fake.getItem(TOKEN_KEY), marker)
    assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), csrf)

    // 网络恢复：复核成功，会话保持
    state.offline = false
    const online = await authAPI.checkAuth()
    assert.equal(online.loggedIn, true)
    assert.equal(online.user.username, 'alice')
    assert.equal(fake.getItem(TOKEN_KEY), marker)
    assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), csrf)

    // 后台期间服务端会话被撤销：唤醒复核 401 → 清理并回登录页，无重复跳转/401 循环
    state.sessions.get(jar.get(SESSION_COOKIE)).valid = false
    const reqBefore = state.requests.length
    storage.runResumeHooks('visibility')
    for (let i = 0; i < 100; i += 1) {
      if (redirects.length > 0) break
      await new Promise(r => setTimeout(r, 20))
    }
    await new Promise(r => setTimeout(r, 200))
    assert.equal(redirects.length, 1, '唤醒复核失效只跳转一次')
    assert.equal(redirects[0].path, '/login')
    assert.equal(fake.getItem(TOKEN_KEY), null)
    assert.equal(fake.getItem(USER_KEY), null)
    assert.equal(fake.getItem(ACTIVE_FAMILY_KEY), null)
    assert.equal(fake.getItem(AUTH_TRANSPORT_STORAGE_KEY), null)
    assert.equal(fake.getItem(CSRF_TOKEN_STORAGE_KEY), null)
    assert.equal(archiveKeys().length, 1)
    assert.ok(state.requests.length - reqBefore <= 1, '唤醒复核只应产生一次 /auth/me 请求')
  } finally {
    dispose()
    state.offline = false
  }
})
