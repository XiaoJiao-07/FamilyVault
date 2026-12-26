// 第四十阶段：Cookie/双轨认证安全机制真实 HTTP 测试
//
// 运行：node --test server/tests/auth-cookie-security-r40.test.mjs
//
// 全部通过真实 Express 路由、真实 sql.js 内存数据库与真实 HTTP 请求验证；
// 覆盖：Cookie 签发与属性、HttpOnly/Secure/SameSite/Path/无 Domain/Max-Age、Cookie 过期、
// 主动清除、退出后 Cookie 失效、CSRF 缺头/错头拒绝、非法/缺失 Origin 拒绝、
// Cookie 与 Bearer 跨用户/跨会话冲突拒绝、旧 Token 撤销、双轨登录退出、原 Bearer 模式兼容、
// CORS credentials、生产门禁 fail-closed，以及 Android WebView 协议层 Cookie 流程模拟。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import express from 'express'
import cors from 'cors'
import jwt from 'jsonwebtoken'

import { createMemoryDatabase, resetPersistenceStateForTests } from '../src/models/database.js'
import {
  createAuthRouter,
  TOKEN_ALGORITHM,
  TOKEN_ISSUER,
  TOKEN_AUDIENCE,
  TOKEN_TTL_SECONDS,
  verifyAuthToken
} from '../src/routes/auth.js'
import { createDataRouter } from '../src/routes/data.js'
import { createUploadRouter } from '../src/routes/upload.js'
import { resolveAuthTransportConfig } from '../src/config/authTransport.js'
import { hashSessionId, deriveSessionTag } from '../src/services/authSessions.js'
import { getJwtSecret } from '../src/config/env.js'
import { buildCorsOptions, resolveTrustedOrigins, DEV_ORIGINS } from '../src/config/httpPolicy.js'

const INVITE = 'R40INVITE'
const PASSWORD = 'R40-pass-12345'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function decodePart(token, index) {
  return JSON.parse(Buffer.from(String(token).split('.')[index], 'base64url').toString('utf8'))
}

function parseSetCookie(raw) {
  const parts = String(raw).split(';').map(item => item.trim())
  const pair = parts[0] || ''
  const eq = pair.indexOf('=')
  const name = eq >= 0 ? pair.slice(0, eq).trim() : ''
  let value = eq >= 0 ? pair.slice(eq + 1) : ''
  try { value = decodeURIComponent(value) } catch { /* 保持原值 */ }
  const attrs = {}
  for (const part of parts.slice(1)) {
    const idx = part.indexOf('=')
    if (idx < 0) attrs[part.toLowerCase()] = true
    else attrs[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim()
  }
  return {
    raw: String(raw),
    name,
    value,
    attrs,
    hasFlag(flag) { return Object.prototype.hasOwnProperty.call(attrs, flag.toLowerCase()) }
  }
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
    const {
      method = 'GET',
      body,
      headers: extraHeaders = {},
      origin,
      withOrigin = true,
      withCookie = true,
      withCsrf = true,
      csrfToken = null,
      bearer = null,
      bearerHeader = 'both'
    } = options
    const headers = {}
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (withCookie && jar.size > 0) {
      headers.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ')
    }
    if (withOrigin) headers.Origin = origin || base
    if (bearer) {
      if (bearerHeader === 'both' || bearerHeader === 'authorization') headers.Authorization = `Bearer ${bearer}`
      if (bearerHeader === 'both' || bearerHeader === 'x-auth-token') headers['X-Auth-Token'] = bearer
    }
    if (withCsrf) {
      const token = csrfToken !== null ? csrfToken : (jar.get(config.csrfCookieName) || '')
      if (token) headers['X-CSRF-Token'] = token
    }
    Object.assign(headers, extraHeaders)

    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { json = null }
    const rawSetCookies = setCookiesOf(res)
    const parsed = rawSetCookies.map(parseSetCookie)
    state.lastSetCookies = parsed
    for (const cookie of parsed) {
      if (!cookie.name) continue
      if (cookie.value === '' || cookie.attrs['max-age'] === '0') jar.delete(cookie.name)
      else jar.set(cookie.name, cookie.value)
    }
    return {
      status: res.status,
      headers: res.headers,
      body: json,
      text,
      setCookies: parsed
    }
  }

  return {
    jar,
    state,
    request,
    getCookie(name) { return jar.get(name) || '' },
    setCookie(name, value) { jar.set(name, value) },
    deleteCookie(name) { jar.delete(name) },
    clearCookies() { jar.clear() }
  }
}

async function setup(mode = 'cookie', envExtra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `fv-r40-${mode}-`))
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })

  const env = {
    NODE_ENV: 'test',
    AUTH_TRANSPORT: mode,
    ...envExtra
  }
  const config = resolveAuthTransportConfig(env)
  const db = await createMemoryDatabase()
  db.run(
    'INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active) VALUES (?, NULL, 500, 0, NULL, 1)',
    [INVITE]
  )
  const persistenceOptions = { save() {} }

  const app = express()
  app.use(cors(buildCorsOptions(env)))
  app.use(express.json())
  app.use('/api/auth', createAuthRouter({
    getDatabase: async () => db,
    persistenceOptions,
    authTransport: config,
    limiterOptions: { ipMaxFails: 5000, maxEntries: 5000 }
  }))
  app.use('/api/data', createDataRouter({
    getDatabase: async () => db,
    persistenceOptions,
    authTransport: config
  }))
  app.use('/api/upload', createUploadRouter({
    getDatabase: async () => db,
    persistenceOptions,
    authTransport: config,
    getUploadDir: () => uploadDir,
    getBackupDir: () => backupDir
  }))
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(err.status || 500).json({ success: false, message: err.message || 'error' })
  })

  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance))
    instance.on('error', reject)
  })
  const base = `http://127.0.0.1:${server.address().port}`

  let seq = 0
  async function register(session, prefix = 'user', options = {}) {
    seq += 1
    const username = `${prefix}_${seq}_${crypto.randomBytes(2).toString('hex')}`.slice(0, 20)
    const res = await session.request('/api/auth/register', {
      method: 'POST',
      origin: options.origin,
      withOrigin: options.withOrigin,
      body: {
        username,
        displayName: username,
        password: PASSWORD,
        invitationCode: INVITE
      }
    })
    assert.equal(res.status, 200, `register failed: ${JSON.stringify(res.body)}`)
    return { username, password: PASSWORD, usernameValue: username, res }
  }

  function sessionTokenFromCookie(session) {
    return session.getCookie(config.sessionCookieName)
  }

  return {
    root,
    db,
    base,
    config,
    app,
    sessionTokenFromCookie,
    createSession: () => createSession(base, config),
    register,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(() => {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        resolve()
      })
    })
  }
}

test('1. 传输配置：默认 bearer 不变；生产启用 cookie/both 需显式验收开关；非法配置 fail-closed', () => {
  const defaultConfig = resolveAuthTransportConfig({ NODE_ENV: 'production' })
  assert.equal(defaultConfig.mode, 'bearer')
  assert.equal(defaultConfig.cookieEnabled, false)
  assert.equal(defaultConfig.secure, true)

  assert.equal(resolveAuthTransportConfig({ NODE_ENV: 'test', AUTH_TRANSPORT: 'header' }).mode, 'bearer')
  assert.equal(resolveAuthTransportConfig({ NODE_ENV: 'test', AUTH_TRANSPORT: 'cookie' }).mode, 'cookie')
  assert.equal(resolveAuthTransportConfig({ NODE_ENV: 'test', AUTH_TRANSPORT: 'both' }).mode, 'both')

  assert.throws(
    () => resolveAuthTransportConfig({ NODE_ENV: 'production', AUTH_TRANSPORT: 'cookie' }),
    /AUTH_COOKIE_ROLLOUT_ACCEPTED/
  )
  assert.throws(
    () => resolveAuthTransportConfig({ NODE_ENV: 'production', AUTH_TRANSPORT: 'both' }),
    /AUTH_COOKIE_ROLLOUT_ACCEPTED/
  )
  const accepted = resolveAuthTransportConfig({
    NODE_ENV: 'production',
    AUTH_TRANSPORT: 'cookie',
    AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true'
  })
  assert.equal(accepted.mode, 'cookie')
  assert.equal(accepted.secure, true)
  assert.match(accepted.sessionCookieName, /^__Host-/)
  assert.match(accepted.csrfCookieName, /^__Host-/)

  assert.throws(
    () => resolveAuthTransportConfig({
      NODE_ENV: 'production',
      AUTH_TRANSPORT: 'cookie',
      AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true',
      AUTH_COOKIE_SECURE: 'false'
    }),
    /AUTH_COOKIE_SECURE/
  )
  assert.throws(() => resolveAuthTransportConfig({ NODE_ENV: 'test', AUTH_TRANSPORT: 'invalid' }), /AUTH_TRANSPORT/)
})

test('2. Cookie 正确签发与安全属性：HttpOnly/Secure/SameSite=Lax/Path=/、无 Domain、Max-Age、CSRF 独立 Cookie', async () => {
  const ctx = await setup('cookie')
  try {
    const session = ctx.createSession()
    const { res } = await ctx.register(session, 'cookie')
    assert.equal(res.body.transport, 'cookie')
    assert.equal(res.body.token, undefined, 'cookie 模式响应不得返回 JWT 会话凭据')
    assert.match(res.body.csrfToken, /^[a-f0-9]{64}$/)

    const sessionCookie = res.setCookies.find(c => c.name === ctx.config.sessionCookieName)
    const csrfCookie = res.setCookies.find(c => c.name === ctx.config.csrfCookieName)
    assert.ok(sessionCookie, '必须签发会话 Cookie')
    assert.ok(csrfCookie, '必须签发 CSRF Cookie')
    assert.ok(ctx.config.sessionCookieName.startsWith('__Host-'), 'Secure 模式应使用 __Host- 前缀')
    assert.equal(sessionCookie.hasFlag('HttpOnly'), true, '会话 Cookie 必须 HttpOnly')
    assert.equal(sessionCookie.hasFlag('Secure'), true, '会话 Cookie 必须 Secure')
    assert.equal(sessionCookie.attrs.samesite, 'Lax')
    assert.equal(sessionCookie.attrs.path, '/')
    assert.equal(Object.prototype.hasOwnProperty.call(sessionCookie.attrs, 'domain'), false, '不得设置 Domain')
    assert.equal(sessionCookie.attrs['max-age'], String(TOKEN_TTL_SECONDS))
    assert.ok(sessionCookie.attrs.expires, '应包含 Expires')

    assert.equal(csrfCookie.hasFlag('HttpOnly'), false, 'CSRF 双提交 Cookie 必须允许 JS 读取')
    assert.equal(csrfCookie.hasFlag('Secure'), true)
    assert.equal(csrfCookie.attrs.samesite, 'Lax')
    assert.equal(csrfCookie.attrs.path, '/')
    assert.equal(Object.prototype.hasOwnProperty.call(csrfCookie.attrs, 'domain'), false)
    assert.equal(csrfCookie.attrs['max-age'], String(TOKEN_TTL_SECONDS))
    assert.equal(csrfCookie.value, res.body.csrfToken)

    // Cookie 中实际为合法 HS256 JWT，保持 iss/aud/sid 校验
    const header = decodePart(sessionCookie.value, 0)
    const payload = decodePart(sessionCookie.value, 1)
    assert.equal(header.alg, TOKEN_ALGORITHM)
    assert.equal(payload.iss, TOKEN_ISSUER)
    assert.equal(payload.aud, TOKEN_AUDIENCE)
    assert.match(payload.sid, /^[a-f0-9]{64}$/)
    assert.equal(verifyAuthToken(sessionCookie.value).ok, true)
    assert.equal(res.body.sessionTag, deriveSessionTag(payload.sid))
    assert.equal(String(res.body.user.id), payload.sub)

    const me = await session.request('/api/auth/me')
    assert.equal(me.status, 200)
    assert.equal(me.body.user.username, res.body.user.username)

    const noCookie = ctx.createSession()
    const anonymous = await noCookie.request('/api/auth/me')
    assert.equal(anonymous.status, 401, 'Cookie 认证失败不得降级为匿名访问')

    // cookie 模式不接受 Bearer（不静默回退）
    const viaBearer = await ctx.createSession().request('/api/auth/me', {
      bearer: sessionCookie.value,
      withCookie: false
    })
    assert.equal(viaBearer.status, 401)
    assert.equal(viaBearer.body.reason, 'auth-transport-mismatch')
  } finally {
    await ctx.close()
  }
})

test('3. Cookie 过期/被篡改/服务端会话过期均 401 fail-closed', async () => {
  const ctx = await setup('cookie')
  try {
    const session = ctx.createSession()
    const { res } = await ctx.register(session, 'expire')
    const token = ctx.sessionTokenFromCookie(session)
    const payload = decodePart(token, 1)
    const claims = {
      sub: payload.sub,
      username: payload.username,
      role: payload.role,
      sid: payload.sid
    }
    const expired = jwt.sign(claims, getJwtSecret(), {
      algorithm: TOKEN_ALGORITHM,
      expiresIn: -60,
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE
    })
    session.setCookie(ctx.config.sessionCookieName, expired)
    const expiredRes = await session.request('/api/auth/me')
    assert.equal(expiredRes.status, 401, '过期 Cookie 必须 401')

    // 服务端会话过期（即使 JWT 未过期）也必须 401
    session.setCookie(ctx.config.sessionCookieName, token)
    ctx.db.run('UPDATE auth_sessions SET expires_at = ? WHERE id = ?', [Date.now() - 1000, hashSessionId(payload.sid)])
    const sessionExpired = await session.request('/api/auth/me')
    assert.equal(sessionExpired.status, 401, '已过期的服务端会话必须 401')

    // 篡改 Cookie
    session.setCookie(ctx.config.sessionCookieName, `${token.slice(0, -2)}xx`)
    const tampered = await session.request('/api/auth/me')
    assert.equal(tampered.status, 401)
    assert.equal(tampered.body.success, false)
  } finally {
    await ctx.close()
  }
})

test('4. CSRF 与 Origin：缺头/错头/非法 Origin 拒绝且不写数据；合法请求成功；登录/退出同样受防护', async () => {
  const ctx = await setup('cookie')
  try {
    const session = ctx.createSession()
    const { res } = await ctx.register(session, 'csrf')
    const familyId = res.body.family?.id ?? res.body.user.familyId
    assert.ok(familyId)

    const putBody = { value: { note: 'csrf-test' }, baseVersion: null, expectedFamilyId: familyId }

    const noCsrf = await session.request('/api/data/note', { method: 'PUT', body: putBody, withCsrf: false })
    assert.equal(noCsrf.status, 403)
    assert.equal(noCsrf.body.reason, 'csrf-token-missing')

    const wrongCsrf = await session.request('/api/data/note', {
      method: 'PUT',
      body: putBody,
      csrfToken: 'f'.repeat(64)
    })
    assert.equal(wrongCsrf.status, 403)
    assert.equal(wrongCsrf.body.reason, 'csrf-token-invalid')

    const evilOrigin = await session.request('/api/data/note', {
      method: 'PUT',
      body: putBody,
      origin: 'https://evil.example'
    })
    assert.equal(evilOrigin.status, 403)
    assert.equal(evilOrigin.body.reason, 'origin-not-allowed')

    const noOrigin = await session.request('/api/data/note', {
      method: 'PUT',
      body: putBody,
      withOrigin: false
    })
    assert.equal(noOrigin.status, 403)
    assert.equal(noOrigin.body.reason, 'origin-required')

    // 以上拒绝均不得写入数据
    const before = await session.request('/api/data/note')
    assert.equal(before.status, 200)
    assert.equal(before.body.data, null, '被 CSRF/Origin 拒绝的写入不得落库')

    const ok = await session.request('/api/data/note', { method: 'PUT', body: putBody })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    const after = await session.request('/api/data/note')
    assert.equal(after.status, 200)
    assert.deepEqual(after.body.data, { note: 'csrf-test' })

    // 登录 CSRF：cookie 模式登录必须带合法 Origin
    const loginNoOrigin = await session.request('/api/auth/login', {
      method: 'POST',
      withOrigin: false,
      body: { username: 'nobody', password: 'wrong-pass' }
    })
    assert.equal(loginNoOrigin.status, 403)
    assert.equal(loginNoOrigin.body.reason, 'origin-required')

    const loginEvil = await session.request('/api/auth/login', {
      method: 'POST',
      origin: 'https://evil.example',
      body: { username: 'nobody', password: 'wrong-pass' }
    })
    assert.equal(loginEvil.status, 403)
    assert.equal(loginEvil.body.reason, 'origin-not-allowed')

    // 退出 CSRF：缺 CSRF 不得撤销会话/清除 Cookie
    const logoutNoCsrf = await session.request('/api/auth/logout', { method: 'POST', withCsrf: false })
    assert.equal(logoutNoCsrf.status, 403)
    assert.equal(logoutNoCsrf.body.reason, 'csrf-token-missing')
    assert.equal((await session.request('/api/auth/me')).status, 200, '被拒绝的退出不得注销会话')
  } finally {
    await ctx.close()
  }
})

test('5. Origin 白名单与 CORS 凭证配置：配置来源可访问；凭证模式回显 Credentials 与 CSRF 允许头；Bearer 默认不启用', async () => {
  const allowedOrigin = 'https://app.example.com'
  const ctx = await setup('cookie', { CORS_ALLOWED_ORIGINS: allowedOrigin })
  try {
    assert.equal(ctx.config.allowedOrigins.includes(allowedOrigin), true)
    const session = ctx.createSession()
    const { res } = await ctx.register(session, 'origin', { origin: allowedOrigin })
    assert.equal(res.status, 200)
    assert.equal((await session.request('/api/auth/me', { origin: allowedOrigin })).status, 200)

    const preflight = await fetch(`${ctx.base}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: allowedOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-csrf-token'
      }
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), allowedOrigin)
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true')
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /X-CSRF-Token/i)

    const evilPreflight = await fetch(`${ctx.base}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST'
      }
    })
    assert.notEqual(evilPreflight.status, 204)
    assert.equal(evilPreflight.headers.get('access-control-allow-origin'), null)
    assert.equal(evilPreflight.headers.get('access-control-allow-credentials'), null)

    const bearerCors = buildCorsOptions({ NODE_ENV: 'production' })
    assert.equal(bearerCors.credentials, undefined, '默认 bearer 模式不启用 CORS credentials')
    assert.equal(bearerCors.allowedHeaders.includes('X-CSRF-Token'), false)
  } finally {
    await ctx.close()
  }
})

test('6. 主动清除 Cookie 与退出后失效：Max-Age=0/Expires 1970；旧 Cookie 401；会话标签不一致不误撤销新会话', async () => {
  const ctx = await setup('cookie')
  try {
    const session = ctx.createSession()
    await ctx.register(session, 'logout')
    const oldToken = ctx.sessionTokenFromCookie(session)
    assert.ok(oldToken)

    // 带错误会话标签：模拟另一标签页已切换会话；不得撤销当前会话/清除 Cookie
    const staleTag = await session.request('/api/auth/logout', {
      method: 'POST',
      headers: { 'X-Session-Tag': 'not-the-current-session' }
    })
    assert.equal(staleTag.status, 200)
    assert.equal(staleTag.body.sessionChanged, true)
    assert.equal(staleTag.body.revoked, false)
    assert.equal(staleTag.setCookies.length, 0, '会话标签不一致时不得清除新会话 Cookie')
    assert.equal((await session.request('/api/auth/me')).status, 200)

    const logout = await session.request('/api/auth/logout', { method: 'POST' })
    assert.equal(logout.status, 200, JSON.stringify(logout.body))
    assert.equal(logout.body.revoked, true)

    const clearedSession = logout.setCookies.find(c => c.name === ctx.config.sessionCookieName)
    const clearedCsrf = logout.setCookies.find(c => c.name === ctx.config.csrfCookieName)
    assert.ok(clearedSession && clearedCsrf)
    for (const cookie of [clearedSession, clearedCsrf]) {
      assert.equal(cookie.value, '')
      assert.equal(cookie.attrs['max-age'], '0')
      assert.match(cookie.attrs.expires, /^Thu, 01 Jan 1970 00:00:00 GMT$/)
      assert.equal(cookie.attrs.path, '/')
      assert.equal(cookie.attrs.samesite, 'Lax')
      assert.equal(cookie.hasFlag('Secure'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(cookie.attrs, 'domain'), false)
    }
    assert.equal(clearedSession.hasFlag('HttpOnly'), true)
    assert.equal(clearedCsrf.hasFlag('HttpOnly'), false)
    assert.equal(session.jar.size, 0, '清除后客户端 Cookie Jar 不应残留认证 Cookie')

    // 退出后旧 Cookie 立即失效
    session.setCookie(ctx.config.sessionCookieName, oldToken)
    const afterLogout = await session.request('/api/auth/me')
    assert.equal(afterLogout.status, 401, '退出后旧 Cookie 必须 401')
  } finally {
    await ctx.close()
  }
})

test('7. 双轨模式 Cookie 与 Bearer 冲突拒绝：不同用户、不同会话、任一无效均不静默选择', async () => {
  const ctx = await setup('both')
  try {
    const sessionA = ctx.createSession()
    const { res: regA } = await ctx.register(sessionA, 'bothA')
    const tokenA = regA.body.token
    const cookieTokenA = ctx.sessionTokenFromCookie(sessionA)
    assert.ok(tokenA && cookieTokenA)
    assert.equal(tokenA, cookieTokenA, 'both 模式同一登录的 Bearer 与 Cookie 应指向同一 sid')

    const sessionB = ctx.createSession()
    const { res: regB } = await ctx.register(sessionB, 'bothB')
    const tokenB = regB.body.token

    // 跨用户冲突：Cookie A + Bearer B
    const conflictMe = await sessionA.request('/api/auth/me', { bearer: tokenB })
    assert.equal(conflictMe.status, 401)
    assert.equal(conflictMe.body.reason, 'auth-credential-conflict')

    const familyA = regA.body.family?.id ?? regA.body.user.familyId
    const conflictWrite = await sessionA.request('/api/data/conflict', {
      method: 'PUT',
      bearer: tokenB,
      body: { value: { attacker: true }, baseVersion: null, expectedFamilyId: familyA }
    })
    assert.equal(conflictWrite.status, 401)
    assert.equal(conflictWrite.body.reason, 'auth-credential-conflict')

    // 同用户不同会话冲突：A 再次登录得到新 sid，与旧 Cookie A 同时提交应拒绝
    const sessionA2 = ctx.createSession()
    const loginAgain = await sessionA2.request('/api/auth/login', {
      method: 'POST',
      body: { username: regA.body.user.username, password: PASSWORD }
    })
    assert.equal(loginAgain.status, 200)
    const tokenA2 = loginAgain.body.token
    assert.notEqual(decodePart(tokenA2, 1).sid, decodePart(tokenA, 1).sid)
    const sameUserConflict = await sessionA.request('/api/auth/me', { bearer: tokenA2 })
    assert.equal(sameUserConflict.status, 401)
    assert.equal(sameUserConflict.body.reason, 'auth-credential-conflict')

    // 任一凭证无效：不得回退到另一方
    const invalidBearer = await sessionA.request('/api/auth/me', { bearer: `${tokenA}tampered` })
    assert.equal(invalidBearer.status, 401)
    assert.equal(invalidBearer.body.reason, 'auth-credential-invalid')
    assert.equal((await sessionA.request('/api/auth/me')).status, 200, '冲突/无效请求不得影响原有效 Cookie 会话')

    const sessionC = ctx.createSession()
    const { res: regC } = await ctx.register(sessionC, 'bothC')
    sessionC.setCookie(ctx.config.sessionCookieName, `${ctx.sessionTokenFromCookie(sessionC)}x`)
    const invalidCookie = await sessionC.request('/api/auth/me', { bearer: regC.body.token })
    assert.equal(invalidCookie.status, 401)
    assert.equal(invalidCookie.body.reason, 'auth-credential-invalid')

    // 同一 sid 的 Bearer + Cookie 合法：Bearer 为准，旧 Bearer 客户端无需 CSRF 也可写入
    const original = await sessionA.request('/api/data/same', {
      method: 'PUT',
      bearer: tokenA,
      withCsrf: false,
      body: { value: { ok: true }, baseVersion: null, expectedFamilyId: familyA }
    })
    assert.equal(original.status, 200, JSON.stringify(original.body))

    // both 模式仅 Cookie 访问时，仍必须 CSRF + Origin
    sessionA.deleteCookie(ctx.config.sessionCookieName)
    const cookieOnlyNoCsrf = await sessionA.request('/api/data/cookieonly', {
      method: 'PUT',
      withCsrf: false,
      body: { value: { ok: true }, baseVersion: null, expectedFamilyId: familyA }
    })
    assert.equal(cookieOnlyNoCsrf.status, 401, '无 Bearer 头且无 Cookie 时应 401')
    sessionA.setCookie(ctx.config.sessionCookieName, cookieTokenA)
    const cookieOnly = await sessionA.request('/api/data/cookieonly', {
      method: 'PUT',
      withCsrf: false,
      body: { value: { ok: true }, baseVersion: null, expectedFamilyId: familyA }
    })
    assert.equal(cookieOnly.status, 403, 'both 模式仅 Cookie 认证必须要求 CSRF')
    assert.equal(cookieOnly.body.reason, 'csrf-token-missing')
  } finally {
    await ctx.close()
  }
})

test('8. 双轨模式登录/退出：返回 token 且设置 Cookie；仅 Cookie 与仅 Bearer 均可访问；退出同时撤销并清除；Bearer 模式保持兼容', async () => {
  const ctx = await setup('both')
  try {
    const session = ctx.createSession()
    const { res } = await ctx.register(session, 'bothflow')
    assert.equal(res.body.transport, 'both')
    assert.ok(res.body.token)
    assert.match(res.body.csrfToken, /^[a-f0-9]{64}$/)
    assert.ok(res.setCookies.some(c => c.name === ctx.config.sessionCookieName))
    assert.ok(res.setCookies.some(c => c.name === ctx.config.csrfCookieName))
    const token = res.body.token
    const familyId = res.body.family?.id ?? res.body.user.familyId

    // 仅 Bearer（不带 Cookie）
    const bearerOnly = await ctx.createSession().request('/api/auth/me', { bearer: token })
    assert.equal(bearerOnly.status, 200)

    // 仅 Cookie（不带 Bearer）
    const cookieOnly = await ctx.createSession()
    cookieOnly.setCookie(ctx.config.sessionCookieName, ctx.sessionTokenFromCookie(session))
    cookieOnly.setCookie(ctx.config.csrfCookieName, res.body.csrfToken)
    assert.equal((await cookieOnly.request('/api/auth/me')).status, 200)
    const writeWithCookie = await cookieOnly.request('/api/data/bothnote', {
      method: 'PUT',
      body: { value: { by: 'cookie' }, baseVersion: null, expectedFamilyId: familyId }
    })
    assert.equal(writeWithCookie.status, 200)

    // 仅 Cookie 退出缺少 CSRF 应拒绝
    const badLogout = await cookieOnly.request('/api/auth/logout', { method: 'POST', withCsrf: false })
    assert.equal(badLogout.status, 403)
    assert.equal((await cookieOnly.request('/api/auth/me')).status, 200)

    // 通过 Bearer（同时带 Cookie）退出：撤销同一 sid 并清除 Cookie
    const logout = await session.request('/api/auth/logout', { method: 'POST', bearer: token })
    assert.equal(logout.status, 200)
    assert.equal(logout.body.revoked, true)
    assert.ok(logout.setCookies.some(c => c.name === ctx.config.sessionCookieName && c.attrs['max-age'] === '0'))
    assert.equal((await cookieOnly.request('/api/auth/me')).status, 401, '退出后旧 Cookie 必须失效')
    assert.equal((await ctx.createSession().request('/api/auth/me', { bearer: token })).status, 401, '退出后旧 Bearer 必须失效')
  } finally {
    await ctx.close()
  }

  const bearerCtx = await setup('bearer')
  try {
    const session = bearerCtx.createSession()
    const { res } = await bearerCtx.register(session, 'bearer')
    assert.ok(res.body.token)
    assert.equal(res.body.transport, undefined, 'bearer 模式保持原响应结构')
    assert.equal(res.body.csrfToken, undefined)
    assert.equal(res.setCookies.length, 0, 'bearer 模式默认不签发 Cookie')
    assert.equal(bearerCtx.config.cookieEnabled, false)

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${res.body.token}`,
      'X-Auth-Token': res.body.token
    }
    const familyId = res.body.family?.id ?? res.body.user.familyId
    const put = await fetch(`${bearerCtx.base}/api/data/bearernote`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ value: { legacy: true }, baseVersion: null, expectedFamilyId: familyId })
    })
    assert.equal(put.status, 200, '原有 Bearer 客户端无需 Origin/CSRF 即可写入')

    const logoutRes = await fetch(`${bearerCtx.base}/api/auth/logout`, {
      method: 'POST',
      headers
    })
    assert.equal(logoutRes.status, 200)
    assert.equal((await logoutRes.json()).revoked, true)
    const old = await fetch(`${bearerCtx.base}/api/auth/me`, { headers })
    assert.equal(old.status, 401, 'Bearer 模式退出后旧 Token 必须 401')
  } finally {
    await bearerCtx.close()
  }
})

test('9. Android WebView 协议层 Cookie 流程模拟（真实 HTTP）：同等 Cookie/Secure/CSRF 行为、重启后 Cookie 持久与退出清除', async () => {
  const ctx = await setup('cookie')
  try {
    const webviewHeaders = {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 14; sdk_gphone64_x86_64; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
      'X-Requested-With': 'com.familyvault.app'
    }
    const first = ctx.createSession()
    const { res } = await ctx.register(first, 'webview')
    assert.equal(res.body.transport, 'cookie')
    const sessionCookie = res.setCookies.find(c => c.name === ctx.config.sessionCookieName)
    assert.equal(sessionCookie.hasFlag('HttpOnly'), true)
    assert.equal(sessionCookie.hasFlag('Secure'), true)
    assert.equal(sessionCookie.attrs.samesite, 'Lax')
    const csrfToken = res.body.csrfToken
    const familyId = res.body.family?.id ?? res.body.user.familyId

    // 模拟 WebView 进程重启后重新加载：新会话对象只保留 Cookie Jar（WebView CookieManager 持久化）
    const restarted = ctx.createSession()
    restarted.setCookie(ctx.config.sessionCookieName, first.getCookie(ctx.config.sessionCookieName))
    restarted.setCookie(ctx.config.csrfCookieName, csrfToken)
    const me = await restarted.request('/api/auth/me', { headers: webviewHeaders })
    assert.equal(me.status, 200, 'WebView Cookie 持久化后应仍可访问 /auth/me')
    const write = await restarted.request('/api/data/webview', {
      method: 'PUT',
      headers: webviewHeaders,
      body: { value: { platform: 'android-webview' }, baseVersion: null, expectedFamilyId: familyId }
    })
    assert.equal(write.status, 200)
    const logout = await restarted.request('/api/auth/logout', {
      method: 'POST',
      headers: { ...webviewHeaders, 'X-Session-Tag': res.body.sessionTag }
    })
    assert.equal(logout.status, 200)
    assert.equal(logout.body.revoked, true)
    restarted.setCookie(ctx.config.sessionCookieName, first.getCookie(ctx.config.sessionCookieName))
    const after = await restarted.request('/api/auth/me', { headers: webviewHeaders })
    assert.equal(after.status, 401, 'WebView 退出后旧 Cookie 必须失效')
  } finally {
    await ctx.close()
  }
})

// 第四十阶段补修辅助：直接读取 auth_sessions 表，验证会话真实撤销状态（不仅依赖 HTTP 状态码）
function authSessionRow(db, token) {
  const sid = decodePart(token, 1).sid
  const stmt = db.prepare('SELECT id, user_id, revoked_at, expires_at FROM auth_sessions WHERE id = ?')
  try {
    stmt.bind([hashSessionId(sid)])
    return stmt.step() ? stmt.getAsObject() : null
  } finally {
    stmt.free()
  }
}

function isAuthSessionActive(db, token) {
  const row = authSessionRow(db, token)
  return Boolean(row && !row.revoked_at && Number(row.expires_at) > Date.now())
}

function expiredTokenOf(token) {
  const payload = decodePart(token, 1)
  return jwt.sign(
    { sub: payload.sub, username: payload.username, role: payload.role, sid: payload.sid },
    getJwtSecret(),
    {
      algorithm: TOKEN_ALGORITHM,
      expiresIn: -60,
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE
    }
  )
}

test('10. 第四十阶段补修：both 模式退出竞态（含数据库 auth_sessions 状态校验与 Cookie B 重放）', async () => {
  const ctx = await setup('both')
  try {
    // A 的 Bearer 有效 + Cookie A 有效：正常退出 A
    const sessionA = ctx.createSession()
    const { res: regA } = await ctx.register(sessionA, 'raceA')
    const tokenA = regA.body.token
    const cookieA = ctx.sessionTokenFromCookie(sessionA)
    assert.equal(tokenA, cookieA)
    assert.equal(isAuthSessionActive(ctx.db, tokenA), true, '注册后 A 会话应在数据库中有效')
    const logoutA = await sessionA.request('/api/auth/logout', { method: 'POST', bearer: tokenA })
    assert.equal(logoutA.status, 200, JSON.stringify(logoutA.body))
    assert.equal(logoutA.body.revoked, true)
    assert.equal(isAuthSessionActive(ctx.db, tokenA), false, '数据库 auth_sessions 中 A 必须已撤销')

    // 建立 B 的独立会话（用于后续所有拒绝场景）
    const sessionB = ctx.createSession()
    const { res: regB } = await ctx.register(sessionB, 'raceB')
    const tokenB = regB.body.token
    const cookieB = ctx.sessionTokenFromCookie(sessionB)
    const familyB = regB.body.family?.id ?? regB.body.user.familyId
    assert.equal(tokenB, cookieB)
    assert.equal(isAuthSessionActive(ctx.db, cookieB), true)

    // 另一个有效用户 C 的 Bearer（用于构造无效/过期/跨用户冲突场景）
    const sessionC = ctx.createSession()
    const { res: regC } = await ctx.register(sessionC, 'raceC')
    const tokenC = regC.body.token
    assert.equal(isAuthSessionActive(ctx.db, tokenC), true)

    // C 的 Bearer 被篡改（无效）+ Cookie B 有效：拒绝，不撤销 B、不清 B Cookie
    const invalidBearerLogout = await sessionB.request('/api/auth/logout', {
      method: 'POST',
      bearer: `${tokenC}tampered`
    })
    assert.equal(invalidBearerLogout.status, 401)
    assert.equal(invalidBearerLogout.body.success, false)
    assert.equal(invalidBearerLogout.body.reason, 'auth-credential-invalid')
    assert.equal(invalidBearerLogout.setCookies.length, 0, '拒绝退出不得下发清除 Cookie 指令')
    assert.equal(isAuthSessionActive(ctx.db, cookieB), true, '数据库 auth_sessions 中 B 必须仍有效')
    assert.equal((await sessionB.request('/api/auth/me')).status, 200, '拒绝退出后重放 Cookie B 仍有效')
    const replayB = await sessionB.request('/api/data/replay-after-reject', {
      method: 'PUT',
      body: { value: { replay: true }, baseVersion: null, expectedFamilyId: familyB }
    })
    assert.equal(replayB.status, 200, '拒绝退出后 Cookie B 仍能正常写入数据')

    // C 的 Bearer 已过期 + Cookie B 有效：拒绝，不撤销 B
    const expiredBearerLogout = await sessionB.request('/api/auth/logout', {
      method: 'POST',
      bearer: expiredTokenOf(tokenC)
    })
    assert.equal(expiredBearerLogout.status, 401)
    assert.equal(expiredBearerLogout.body.reason, 'auth-credential-invalid')
    assert.equal(expiredBearerLogout.setCookies.length, 0)
    assert.equal(isAuthSessionActive(ctx.db, cookieB), true, '过期 Bearer 不得撤销 B')
    assert.equal((await sessionB.request('/api/auth/me')).status, 200)

    // 服务端已撤销的 Bearer A（数据库失效但 JWT 未过期）+ Cookie B 有效：拒绝，不撤销 B
    const revokedBearerLogout = await sessionB.request('/api/auth/logout', {
      method: 'POST',
      bearer: tokenA
    })
    assert.equal(revokedBearerLogout.status, 401)
    assert.equal(revokedBearerLogout.body.reason, 'auth-credential-invalid')
    assert.equal(isAuthSessionActive(ctx.db, cookieB), true, '服务端已撤销 Bearer 不得降级到 Cookie B')

    // C 的 Bearer 有效且与 B 的 Cookie 身份不同：拒绝，B 与 C 均不受影响
    const crossUserLogout = await sessionB.request('/api/auth/logout', { method: 'POST', bearer: tokenC })
    assert.equal(crossUserLogout.status, 401)
    assert.equal(crossUserLogout.body.reason, 'auth-credential-conflict')
    assert.equal(crossUserLogout.setCookies.length, 0)
    assert.equal(isAuthSessionActive(ctx.db, cookieB), true)
    assert.equal(isAuthSessionActive(ctx.db, tokenC), true)

    // 同用户不同 sid：B 再次登录得到新 sid，作为 Bearer 与旧 Cookie B 同时提交必须拒绝，且两条会话均不撤销
    const sessionB2 = ctx.createSession()
    const loginB2 = await sessionB2.request('/api/auth/login', {
      method: 'POST',
      body: { username: regB.body.user.username, password: PASSWORD }
    })
    assert.equal(loginB2.status, 200)
    const tokenB2 = loginB2.body.token
    assert.notEqual(decodePart(tokenB2, 1).sid, decodePart(cookieB, 1).sid)
    assert.equal(isAuthSessionActive(ctx.db, tokenB2), true)
    const sameUserDiffSidLogout = await sessionB.request('/api/auth/logout', {
      method: 'POST',
      bearer: tokenB2
    })
    assert.equal(sameUserDiffSidLogout.status, 401)
    assert.equal(sameUserDiffSidLogout.body.reason, 'auth-credential-conflict')
    assert.equal(sameUserDiffSidLogout.setCookies.length, 0)
    assert.equal(isAuthSessionActive(ctx.db, cookieB), true, '同用户不同 sid 冲突不得撤销 Cookie 会话')
    assert.equal(isAuthSessionActive(ctx.db, tokenB2), true, '同用户不同 sid 冲突不得撤销 Bearer 会话')
    assert.equal((await sessionB.request('/api/auth/me')).status, 200, '重放 Cookie B 仍有效')

    // 仅 Cookie B：必须通过 Origin + CSRF 验证后才能退出 B
    const noCsrfLogout = await sessionB.request('/api/auth/logout', { method: 'POST', withCsrf: false })
    assert.equal(noCsrfLogout.status, 403)
    assert.equal(noCsrfLogout.body.reason, 'csrf-token-missing')
    assert.equal(isAuthSessionActive(ctx.db, cookieB), true)
    const wrongCsrfLogout = await sessionB.request('/api/auth/logout', {
      method: 'POST',
      csrfToken: 'f'.repeat(64)
    })
    assert.equal(wrongCsrfLogout.status, 403)
    assert.equal(wrongCsrfLogout.body.reason, 'csrf-token-invalid')
    const badOriginLogout = await sessionB.request('/api/auth/logout', {
      method: 'POST',
      origin: 'https://evil.example'
    })
    assert.equal(badOriginLogout.status, 403)
    assert.equal(badOriginLogout.body.reason, 'origin-not-allowed')
    assert.equal(isAuthSessionActive(ctx.db, cookieB), true, 'CSRF/Origin 拒绝不得撤销 B')
    const cookieOnlyLogout = await sessionB.request('/api/auth/logout', { method: 'POST' })
    assert.equal(cookieOnlyLogout.status, 200, JSON.stringify(cookieOnlyLogout.body))
    assert.equal(cookieOnlyLogout.body.revoked, true)
    assert.equal(isAuthSessionActive(ctx.db, cookieB), false, '通过 CSRF 的仅 Cookie 退出必须撤销 B')

    // 仅 Bearer C：保持兼容退出
    const bearerOnlyLogout = await ctx.createSession().request('/api/auth/logout', {
      method: 'POST',
      bearer: tokenC
    })
    assert.equal(bearerOnlyLogout.status, 200, JSON.stringify(bearerOnlyLogout.body))
    assert.equal(bearerOnlyLogout.body.revoked, true)
    assert.equal(isAuthSessionActive(ctx.db, tokenC), false, '仅 Bearer 退出必须撤销对应会话')
  } finally {
    await ctx.close()
  }
})

test('11. 第四十阶段补修：生产配置下移动端 Origin 真实 HTTP 验收（Android https://localhost、iOS capacitor://localhost 与严格拒绝）', async () => {
  const prodEnv = {
    NODE_ENV: 'production',
    AUTH_TRANSPORT: 'cookie',
    AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true',
    CORS_ALLOWED_ORIGINS: 'https://app.example.com, capacitor://localhost'
  }
  const ctx = await setup('cookie', prodEnv)
  try {
    // CORS 与 Cookie Origin 必须使用同一可信来源定义；生产不得依赖 DEV_ORIGINS
    assert.deepEqual(ctx.config.allowedOrigins, resolveTrustedOrigins(prodEnv).allowedOrigins)
    assert.ok(ctx.config.allowedOrigins.includes('https://localhost'))
    assert.ok(ctx.config.allowedOrigins.includes('capacitor://localhost'))
    assert.ok(ctx.config.allowedOrigins.includes('https://app.example.com'))
    assert.equal(ctx.config.allowedOrigins.includes('http://localhost:5173'), false, '生产不得依赖开发环境白名单')
    for (const devOrigin of DEV_ORIGINS) {
      assert.equal(ctx.config.allowedOrigins.includes(devOrigin), false, `生产不得放行开发来源 ${devOrigin}`)
    }
    assert.equal(ctx.config.secure, true)
    assert.ok(ctx.config.sessionCookieName.startsWith('__Host-'))
    assert.ok(ctx.config.csrfCookieName.startsWith('__Host-'))

    const androidOrigin = 'https://localhost'
    const iosOrigin = 'capacitor://localhost'

    // Android https://localhost Cookie 登录
    const android = ctx.createSession()
    const { res: regAndroid } = await ctx.register(android, 'android', { origin: androidOrigin })
    assert.equal(regAndroid.status, 200)
    assert.equal(regAndroid.body.transport, 'cookie')
    const sessionCookie = regAndroid.setCookies.find(c => c.name === ctx.config.sessionCookieName)
    assert.ok(sessionCookie)
    assert.equal(sessionCookie.hasFlag('HttpOnly'), true)
    assert.equal(sessionCookie.hasFlag('Secure'), true)
    assert.equal(sessionCookie.attrs.samesite, 'Lax')
    assert.equal(sessionCookie.attrs.path, '/')
    assert.equal(Object.prototype.hasOwnProperty.call(sessionCookie.attrs, 'domain'), false)
    const familyId = regAndroid.body.family?.id ?? regAndroid.body.user.familyId

    // Android https://localhost Cookie 数据写入与读取
    const androidWrite = await android.request('/api/data/android-note', {
      method: 'PUT',
      origin: androidOrigin,
      body: { value: { platform: 'android-webview' }, baseVersion: null, expectedFamilyId: familyId }
    })
    assert.equal(androidWrite.status, 200, JSON.stringify(androidWrite.body))
    const androidRead = await android.request('/api/data/android-note', { origin: androidOrigin })
    assert.equal(androidRead.status, 200)
    assert.deepEqual(androidRead.body.data, { platform: 'android-webview' })

    // iOS capacitor://localhost 精确匹配（URL.origin 返回 null 的自定义 scheme）
    const ios = ctx.createSession()
    const { res: regIos } = await ctx.register(ios, 'ios', { origin: iosOrigin })
    assert.equal(regIos.status, 200, `iOS capacitor://localhost 登录应通过：${JSON.stringify(regIos.body)}`)
    const iosFamilyId = regIos.body.family?.id ?? regIos.body.user.familyId
    assert.equal((await ios.request('/api/auth/me', { origin: iosOrigin })).status, 200)
    const iosWrite = await ios.request('/api/data/ios-note', {
      method: 'PUT',
      origin: iosOrigin,
      body: { value: { platform: 'ios-wkwebview' }, baseVersion: null, expectedFamilyId: iosFamilyId }
    })
    assert.equal(iosWrite.status, 200, JSON.stringify(iosWrite.body))
    assert.deepEqual((await ios.request('/api/data/ios-note', { origin: iosOrigin })).body.data, { platform: 'ios-wkwebview' })

    // CORS 预检与 Cookie Origin 对移动端来源保持一致
    for (const origin of [androidOrigin, iosOrigin]) {
      const preflight = await fetch(`${ctx.base}/api/auth/login`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type,x-csrf-token'
        }
      })
      assert.equal(preflight.status, 204, `${origin} 预检应通过`)
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin)
      assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true')
    }

    // 未授权来源、Origin: null、相似域名、恶意自定义 Scheme、开发来源全部拒绝
    const rejectedOrigins = [
      'https://evil.example',
      'null',
      'https://localhost.evil.example',
      'https://capacitor.localhost',
      'https://localhost:8080',
      'evilcapacitor://localhost',
      'capacitor://localhost.evil',
      'capacitor://localhost:1337',
      'capacitor://localhost/path',
      'capacitor://localhost?x=1',
      'custom://localhost',
      'http://localhost:5173'
    ]
    for (const origin of rejectedOrigins) {
      const rejectedLogin = await ctx.createSession().request('/api/auth/login', {
        method: 'POST',
        origin,
        body: { username: regAndroid.body.user.username, password: PASSWORD }
      })
      assert.equal(rejectedLogin.status, 403, `Origin ${origin} 的登录必须被拒绝`)
      assert.equal(rejectedLogin.body.reason, 'origin-not-allowed', `Origin ${origin} 必须按来源拒绝`)
      const rejectedWrite = await android.request('/api/data/evil', {
        method: 'PUT',
        origin,
        body: { value: { evil: true }, baseVersion: null, expectedFamilyId: familyId }
      })
      assert.equal(rejectedWrite.status, 403, `Origin ${origin} 的写入必须被拒绝`)
      assert.equal(rejectedWrite.body.reason, 'origin-not-allowed')
      const evilPreflight = await fetch(`${ctx.base}/api/auth/login`, {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' }
      })
      assert.equal(evilPreflight.headers.get('access-control-allow-origin'), null, `Origin ${origin} 不得获得 CORS 回显`)
    }

    // 合法移动端 Origin 下 CSRF 令牌错误仍然拒绝，且数据不落库
    const badCsrfWrite = await ios.request('/api/data/ios-csrf', {
      method: 'PUT',
      origin: iosOrigin,
      csrfToken: 'f'.repeat(64),
      body: { value: { evil: true }, baseVersion: null, expectedFamilyId: iosFamilyId }
    })
    assert.equal(badCsrfWrite.status, 403)
    assert.equal(badCsrfWrite.body.reason, 'csrf-token-invalid')
    assert.equal((await ios.request('/api/data/ios-csrf', { origin: iosOrigin })).body.data, null)

    // 合法移动端 Origin 下 Cookie 模式出现 Bearer 仍拒绝（认证传输不降级）
    const mismatch = await ios.request('/api/auth/me', {
      origin: iosOrigin,
      bearer: regIos.body.sessionTag ? ctx.sessionTokenFromCookie(ios) : ''
    })
    assert.equal(mismatch.status, 401)
    assert.equal(mismatch.body.reason, 'auth-transport-mismatch')
  } finally {
    await ctx.close()
  }

  // 生产 both 模式下的 Cookie 凭证冲突仍然拒绝，且不撤销任何会话
  const bothEnv = {
    NODE_ENV: 'production',
    AUTH_TRANSPORT: 'both',
    AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true',
    PUBLIC_BASE_URL: 'https://vault.example.com'
  }
  const bothCtx = await setup('both', bothEnv)
  try {
    assert.deepEqual(bothCtx.config.allowedOrigins, resolveTrustedOrigins(bothEnv).allowedOrigins)
    assert.ok(bothCtx.config.allowedOrigins.includes('https://localhost'))
    assert.ok(bothCtx.config.allowedOrigins.includes('capacitor://localhost'))
    assert.equal(bothCtx.config.allowedOrigins.includes('http://localhost:5173'), false)

    const sessionA = bothCtx.createSession()
    const { res: regA } = await bothCtx.register(sessionA, 'prodA', { origin: 'https://localhost' })
    const sessionB = bothCtx.createSession()
    const { res: regB } = await bothCtx.register(sessionB, 'prodB', { origin: 'capacitor://localhost' })
    assert.equal(regA.status, 200)
    assert.equal(regB.status, 200)
    assert.equal(isAuthSessionActive(bothCtx.db, regA.body.token), true)
    assert.equal(isAuthSessionActive(bothCtx.db, regB.body.token), true)

    const conflict = await sessionB.request('/api/auth/me', {
      origin: 'capacitor://localhost',
      bearer: regA.body.token
    })
    assert.equal(conflict.status, 401)
    assert.equal(conflict.body.reason, 'auth-credential-conflict')
    assert.equal(isAuthSessionActive(bothCtx.db, regA.body.token), true)
    assert.equal(isAuthSessionActive(bothCtx.db, regB.body.token), true)
    assert.equal((await sessionB.request('/api/auth/me', { origin: 'capacitor://localhost' })).status, 200)
  } finally {
    await bothCtx.close()
  }
})
