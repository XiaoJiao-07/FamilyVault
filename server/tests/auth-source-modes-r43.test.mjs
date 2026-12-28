// 第四十三阶段任务三：iOS/Android 来源形态与 Cookie/Origin/CSRF/白名单合同（真实 HTTP）
//
// 来源形态 A：远程 HTTPS 页面（生产默认 server.url=https://familyvault.app.workbuddy.host/?sharecode=...）
// 来源形态 B：本地打包资源（无 server.url，iOS 为 capacitor://localhost，Android 为 https://localhost）
// 本文件只验证服务端 HTTP 合同与静态配置边界；iOS WKWebView 在 capacitor://localhost 下的实际 Cookie
// 存储/持久化未在本阶段实测，报告中必须标记未验证，且不得扩大 DEFAULT_MOBILE_ORIGINS。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import express from 'express'
import cors from 'cors'

import { createMemoryDatabase, resetPersistenceStateForTests } from '../src/models/database.js'
import { createAuthRouter } from '../src/routes/auth.js'
import { createDataRouter } from '../src/routes/data.js'
import { resolveAuthTransportConfig } from '../src/config/authTransport.js'
import {
  DEFAULT_MOBILE_ORIGINS,
  TRUSTED_CUSTOM_SCHEME_ORIGINS,
  buildCorsOptions,
  resolveTrustedOrigins
} from '../src/config/httpPolicy.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const INVITE = 'R43INVITE'
const PASSWORD = 'R43-pass-12345'
const REMOTE_HTTPS_ORIGIN = 'https://familyvault.app.workbuddy.host'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function parseSetCookie(raw) {
  const parts = String(raw).split(';').map(s => s.trim())
  const pair = parts[0] || ''
  const eq = pair.indexOf('=')
  const name = eq >= 0 ? pair.slice(0, eq).trim() : ''
  let value = eq >= 0 ? pair.slice(eq + 1) : ''
  try { value = decodeURIComponent(value) } catch { /* keep */ }
  const attrs = {}
  for (const part of parts.slice(1)) {
    const idx = part.indexOf('=')
    if (idx < 0) attrs[part.toLowerCase()] = true
    else attrs[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim()
  }
  return { name, value, attrs }
}

function setCookiesOf(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie()
  const single = res.headers.get('set-cookie')
  return single ? [single] : []
}

function createSession(base, config) {
  const jar = new Map()
  const state = { lastSetCookies: [] }
  async function request(urlPath, options = {}) {
    const { method = 'GET', body, headers: extra = {}, origin, withCookie = true, withCsrf = true, csrfToken = null } = options
    const headers = {}
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (withCookie && jar.size) headers.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ')
    if (origin) headers.Origin = origin
    if (withCsrf) {
      const token = csrfToken !== null ? csrfToken : (jar.get(config.csrfCookieName) || '')
      if (token) headers['X-CSRF-Token'] = token
    }
    Object.assign(headers, extra)
    const res = await fetch(`${base}${urlPath}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    const parsed = setCookiesOf(res).map(parseSetCookie)
    state.lastSetCookies = parsed
    for (const c of parsed) {
      if (!c.name) continue
      if (c.value === '' || c.attrs['max-age'] === '0') jar.delete(c.name)
      else jar.set(c.name, c.value)
    }
    return { status: res.status, headers: res.headers, body: json, setCookies: parsed }
  }
  return { jar, state, request, getCookie: name => jar.get(name) || '' }
}

async function setup(mode, envExtra) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `fv-r43-${mode}-`))
  fs.mkdirSync(path.join(root, 'uploads'), { recursive: true })
  fs.mkdirSync(path.join(root, 'media-archive'), { recursive: true })
  const env = { NODE_ENV: 'test', AUTH_TRANSPORT: mode, ...envExtra }
  const config = resolveAuthTransportConfig(env)
  const db = await createMemoryDatabase()
  db.run('INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active) VALUES (?, NULL, 500, 0, NULL, 1)', [INVITE])
  const persistenceOptions = { save() {} }
  const app = express()
  app.use(cors(buildCorsOptions(env)))
  app.use(express.json())
  app.use('/api/auth', createAuthRouter({ getDatabase: async () => db, persistenceOptions, authTransport: config, limiterOptions: { ipMaxFails: 5000, maxEntries: 5000 } }))
  app.use('/api/data', createDataRouter({ getDatabase: async () => db, persistenceOptions, authTransport: config }))
  app.use((err, req, res, next) => { next; res.status(err.status || 500).json({ success: false, message: err.message || 'error' }) })
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance))
    instance.on('error', reject)
  })
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    root, db, base, config,
    createSession: () => createSession(base, config),
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); resolve() })
    })
  }
}

function assertCookieContract(res, config) {
  const session = res.setCookies.find(c => c.name === config.sessionCookieName)
  const csrf = res.setCookies.find(c => c.name === config.csrfCookieName)
  assert.ok(session, '必须下发会话 Cookie')
  assert.ok(csrf, '必须下发 CSRF Cookie')
  assert.ok(config.sessionCookieName.startsWith('__Host-'))
  assert.ok(config.csrfCookieName.startsWith('__Host-'))
  for (const [label, cookie, httpOnly] of [['会话', session, true], ['CSRF', csrf, false]]) {
    assert.equal(Object.prototype.hasOwnProperty.call(cookie.attrs, 'httponly'), httpOnly, `${label} HttpOnly 属性`)
    assert.equal(Object.prototype.hasOwnProperty.call(cookie.attrs, 'secure'), true, `${label} 必须 Secure`)
    assert.equal(cookie.attrs.samesite, 'Lax', `${label} 必须 SameSite=Lax`)
    assert.equal(cookie.attrs.path, '/', `${label} 必须 Path=/`)
    assert.equal(cookie.attrs.domain, undefined, `${label} 不得设置 Domain`)
    assert.ok(Number(cookie.attrs['max-age']) > 0)
  }
}

async function exerciseOrigin(ctx, origin, label) {
  const session = ctx.createSession()
  const username = `u_${label}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 20)
  const reg = await session.request('/api/auth/register', {
    method: 'POST', origin,
    body: { username, displayName: username, password: PASSWORD, invitationCode: INVITE }
  })
  assert.equal(reg.status, 200, `${label} 注册应通过：${JSON.stringify(reg.body)}`)
  assert.equal(reg.body.transport, 'cookie')
  assert.equal(reg.body.token, undefined, 'cookie 模式响应体不得返回 JWT')
  assertCookieContract(reg, ctx.config)

  const me = await session.request('/api/auth/me', { origin })
  assert.equal(me.status, 200)
  assert.equal(me.body.user.username, username)

  const familyId = reg.body.family?.id ?? reg.body.user.familyId
  const key = `r43_${label}`
  const noCsrf = await session.request(`/api/data/${key}`, {
    method: 'PUT', origin, withCsrf: false, body: { value: { label }, baseVersion: null, expectedFamilyId: familyId }
  })
  assert.equal(noCsrf.status, 403)
  assert.equal(noCsrf.body.reason, 'csrf-token-missing')
  const badCsrf = await session.request(`/api/data/${key}`, {
    method: 'PUT', origin, csrfToken: '0'.repeat(64), body: { value: { label }, baseVersion: null, expectedFamilyId: familyId }
  })
  assert.equal(badCsrf.status, 403)
  assert.equal(badCsrf.body.reason, 'csrf-token-invalid')
  const okWrite = await session.request(`/api/data/${key}`, {
    method: 'PUT', origin, body: { value: { label }, baseVersion: null, expectedFamilyId: familyId }
  })
  assert.equal(okWrite.status, 200, `${label} 合法 CSRF+Origin 写入应成功：${JSON.stringify(okWrite.body)}`)
  const readBack = await session.request(`/api/data/${key}`, { origin })
  assert.equal(readBack.status, 200)
  assert.deepEqual(readBack.body.data, { label })

  const evilWrite = await session.request(`/api/data/${key}`, {
    method: 'PUT', origin: 'https://evil.example', body: { value: { evil: true }, baseVersion: null, expectedFamilyId: familyId }
  })
  assert.equal(evilWrite.status, 403)
  assert.equal(evilWrite.body.reason, 'origin-not-allowed')

  const preflight = await fetch(`${ctx.base}/api/auth/login`, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,x-csrf-token,x-session-tag'
    }
  })
  assert.equal(preflight.status, 204, `${label} 合法来源预检应 204`)
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin, '必须精确回显来源')
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true')
  assert.match(String(preflight.headers.get('access-control-allow-headers') || ''), /X-CSRF-Token/i)

  const csrf = session.getCookie(ctx.config.csrfCookieName)
  const sessionTag = reg.body.sessionTag
  const logout = await session.request('/api/auth/logout', {
    method: 'POST', origin,
    headers: { 'X-Session-Tag': sessionTag, 'X-CSRF-Token': csrf }
  })
  assert.equal(logout.status, 200)
  assert.equal(logout.body.revoked, true)
  const oldCookie = reg.setCookies.find(c => c.name === ctx.config.sessionCookieName).value
  const replay = await fetch(`${ctx.base}/api/auth/me`, { headers: { Cookie: `${ctx.config.sessionCookieName}=${encodeURIComponent(oldCookie)}`, Origin: origin } })
  assert.equal(replay.status, 401, '退出后旧 Cookie 重放必须 401')
}

test('1. 静态边界：当前发布仍为远程 HTTPS server.url 形态，默认来源白名单与最低部署版本未被扩大/提高', () => {
  const cfg = read('client/capacitor.config.ts')
  assert.ok(cfg.includes("url: 'https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY'"), '默认生产 server.url 必须保持远程 HTTPS')
  assert.ok(cfg.includes('cleartext: false'))
  assert.equal(cfg.includes('webDir') && /server:\s*\{/.test(cfg), false, '不得改成本地打包资源形态作为当前默认发布配置')
  assert.ok(cfg.includes('CAPACITOR_SERVER_URL'), '仅验收环境变量可临时覆盖 server.url')
  assert.equal(cfg.includes('iosScheme'), false, '不得擅自改写 iOS scheme')

  assert.deepEqual([...DEFAULT_MOBILE_ORIGINS], ['https://localhost', 'capacitor://localhost'])
  assert.deepEqual([...TRUSTED_CUSTOM_SCHEME_ORIGINS], ['capacitor://localhost'])
  const prod = resolveTrustedOrigins({ NODE_ENV: 'production' })
  assert.deepEqual([...prod.allowedOrigins].sort(), ['capacitor://localhost', 'https://localhost'], '生产默认白名单不得扩大')
  assert.equal(resolveAuthTransportConfig({ NODE_ENV: 'production' }).mode, 'bearer', '生产默认仍为 bearer')
  assert.throws(() => resolveAuthTransportConfig({ NODE_ENV: 'production', AUTH_TRANSPORT: 'cookie' }), /AUTH_COOKIE_ROLLOUT_ACCEPTED/)
  const pbx = read('client/ios/App/App.xcodeproj/project.pbxproj')
  assert.ok(pbx.includes('IPHONEOS_DEPLOYMENT_TARGET = 16.0;'), '最低 iOS 部署版本保持 16.0')
})

test('2. 来源形态 A（远程 HTTPS server.url）：生产来源白名单下 Cookie/Origin/CSRF/退出旧 Cookie 401 全部成立', async () => {
  const env = {
    NODE_ENV: 'production',
    AUTH_TRANSPORT: 'cookie',
    AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true',
    PUBLIC_BASE_URL: REMOTE_HTTPS_ORIGIN
  }
  const ctx = await setup('cookie', env)
  try {
    assert.ok(ctx.config.allowedOrigins.includes(REMOTE_HTTPS_ORIGIN), '远程 HTTPS 页面来源必须通过 PUBLIC_BASE_URL 显式加入')
    assert.ok(ctx.config.allowedOrigins.includes('https://localhost'))
    assert.ok(ctx.config.allowedOrigins.includes('capacitor://localhost'))
    assert.equal(ctx.config.allowedOrigins.includes('http://localhost'), false)
    assert.equal(ctx.config.allowedOrigins.includes('https://evil.example'), false)
    await exerciseOrigin(ctx, REMOTE_HTTPS_ORIGIN, 'remote_https')
    const s = ctx.createSession()
    const noOrigin = await s.request('/api/auth/register', {
      method: 'POST', body: { username: 'no_origin_user', displayName: 'x', password: PASSWORD, invitationCode: INVITE }
    })
    assert.equal(noOrigin.status, 403)
    assert.equal(noOrigin.body.reason, 'origin-required')
  } finally {
    await ctx.close()
  }
})

test('3. 来源形态 B（本地打包资源源 capacitor://localhost）：服务端合同按精确白名单成立，但仅 HTTP 层验证不替代 WKWebView 实测', async () => {
  const env = { NODE_ENV: 'production', AUTH_TRANSPORT: 'cookie', AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true' }
  const ctx = await setup('cookie', env)
  try {
    assert.deepEqual([...ctx.config.allowedOrigins].sort(), ['capacitor://localhost', 'https://localhost'], '未设置 PUBLIC_BASE_URL 时生产仅允许两个默认移动端来源')
    await exerciseOrigin(ctx, 'capacitor://localhost', 'local_bundle_ios')
    await exerciseOrigin(ctx, 'https://localhost', 'local_bundle_android')

    for (const bad of ['capacitor://evil', 'capacitor://localhost.evil', 'capacitor://localhost:1337', 'http://localhost', 'null', 'https://localhost.evil.example']) {
      const s = ctx.createSession()
      const res = await s.request('/api/auth/register', {
        method: 'POST', origin: bad,
        body: { username: `bad_${Math.random().toString(16).slice(2, 8)}`, displayName: 'bad', password: PASSWORD, invitationCode: INVITE }
      })
      assert.equal(res.status, 403, `来源 ${bad} 必须拒绝`)
      assert.equal(res.body.reason, 'origin-not-allowed')
      assert.equal(res.setCookies.length, 0, `来源 ${bad} 不得获得 Set-Cookie`)
      const pre = await fetch(`${ctx.base}/api/auth/login`, {
        method: 'OPTIONS', headers: { Origin: bad, 'Access-Control-Request-Method': 'POST' }
      })
      assert.equal(pre.headers.get('access-control-allow-origin'), null, `来源 ${bad} 不得获得 CORS 回显`)
    }
  } finally {
    await ctx.close()
  }
})

test('4. 两种来源形态共享同一服务端配置事实源，且不引入新的通配或额外生产来源', () => {
  const prodRemote = resolveTrustedOrigins({ NODE_ENV: 'production', PUBLIC_BASE_URL: REMOTE_HTTPS_ORIGIN })
  const prodLocal = resolveTrustedOrigins({ NODE_ENV: 'production' })
  assert.deepEqual([...prodLocal.allowedOrigins].sort(), ['capacitor://localhost', 'https://localhost'])
  assert.deepEqual([...prodRemote.allowedOrigins].sort(), ['capacitor://localhost', REMOTE_HTTPS_ORIGIN, 'https://localhost'])
  for (const origin of [...prodRemote.allowedOrigins, ...prodLocal.allowedOrigins]) {
    assert.equal(origin.includes('*'), false)
    assert.equal(/localhost/.test(origin) || origin === REMOTE_HTTPS_ORIGIN, true)
  }
  const cfg = read('client/capacitor.config.ts')
  assert.equal(cfg.includes('capacitor://'), false, '客户端配置不得自行声明/扩大本地来源白名单')
})
