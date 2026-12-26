/**
 * 第四十阶段：认证传输模式配置与 Cookie 安全属性（默认保持 Bearer 现状）。
 *
 * 模式：
 * - bearer（默认，兼容别名 header）：仅接受 Authorization / X-Auth-Token 请求头；
 * - cookie：仅接受 HttpOnly 会话 Cookie，不接受 Bearer 头；
 * - both：双轨过渡模式，同时支持 Cookie 与 Bearer，但两者同时出现时要求同一用户且同一会话。
 *
 * 安全边界：
 * - 默认生产配置为 bearer，不改变现有行为（不设置 Cookie、不要求 CSRF）；
 * - 生产环境启用 cookie/both 必须显式设置 AUTH_COOKIE_ROLLOUT_ACCEPTED=true，
 *   未完成跨平台验收前不会因配置遗漏而意外启用；
 * - Cookie 固定 Secure（生产强制）、SameSite=Lax、Path=/、不设置 Domain；
 *   Secure 且使用 __Host- 前缀（要求 Secure + Path=/ + 无 Domain）。
 * - CSRF Cookie 是双提交令牌，必须非 HttpOnly（供前端 JS 写入 X-CSRF-Token 头），
 *   与会话 Cookie 严格分离。
 */

import crypto from 'node:crypto'
import { parseOriginList, parsePublicBaseUrl, DEV_ORIGINS } from './httpPolicy.js'

export const AUTH_TRANSPORT_MODES = Object.freeze(['bearer', 'cookie', 'both'])
export const SESSION_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
export const CSRF_COOKIE_MAX_AGE_SECONDS = SESSION_COOKIE_MAX_AGE_SECONDS
const MODE_ALIASES = Object.freeze({
  '': 'bearer',
  bearer: 'bearer',
  header: 'bearer',
  cookie: 'cookie',
  both: 'both'
})

export function normalizeAuthTransport(raw) {
  const key = String(raw ?? '').trim().toLowerCase()
  const mode = MODE_ALIASES[key]
  if (!mode) {
    throw new Error(`AUTH_TRANSPORT 配置无效：仅支持 bearer/cookie/both（收到 ${raw}）`)
  }
  return mode
}

function isProduction(env) {
  return String(env?.NODE_ENV || '').trim().toLowerCase() === 'production'
}

function buildAllowedOrigins(env) {
  const origins = new Set()
  const configuredRaw = String(env?.CORS_ALLOWED_ORIGINS || '').trim()
  if (configuredRaw) {
    for (const item of parseOriginList(configuredRaw)) origins.add(item)
  }
  const production = isProduction(env)
  if (!production) {
    for (const item of DEV_ORIGINS) origins.add(item)
  }
  const publicBase = parsePublicBaseUrl(env?.PUBLIC_BASE_URL)
  if (publicBase.ok) origins.add(publicBase.base)
  return [...origins].sort()
}

/**
 * 解析并校验认证传输配置；配置非法时抛错（启动/请求 fail-closed，不回退到弱配置）。
 */
export function resolveAuthTransportConfig(env = process.env) {
  const production = isProduction(env)
  const mode = normalizeAuthTransport(env?.AUTH_TRANSPORT)
  const acceptedRaw = String(env?.AUTH_COOKIE_ROLLOUT_ACCEPTED || '').trim().toLowerCase()
  const rolloutAccepted = acceptedRaw === 'true'

  if (production && mode !== 'bearer' && !rolloutAccepted) {
    throw new Error(
      '生产环境当前不允许启用 Cookie 认证模式（cookie/both）：' +
      '需先完成跨平台验收并显式设置 AUTH_COOKIE_ROLLOUT_ACCEPTED=true'
    )
  }

  let secure = true
  const secureRaw = String(env?.AUTH_COOKIE_SECURE ?? '').trim().toLowerCase()
  if (secureRaw === 'false' || secureRaw === '0') {
    if (production) {
      throw new Error('生产环境 AUTH_COOKIE_SECURE 不得关闭：Cookie 必须仅通过 HTTPS 传输')
    }
    secure = false
  } else if (secureRaw && !['true', '1'].includes(secureRaw)) {
    throw new Error('AUTH_COOKIE_SECURE 配置无效：仅支持 true/false')
  }

  const prefix = secure ? '__Host-' : ''
  const cookieEnabled = mode === 'cookie' || mode === 'both'
  return {
    mode,
    production,
    secure,
    rollOutAccepted: rolloutAccepted,
    cookieEnabled,
    sessionCookieName: `${prefix}fv_session`,
    csrfCookieName: `${prefix}fv_csrf`,
    csrfHeaderName: 'x-csrf-token',
    sessionTagHeaderName: 'x-session-tag',
    path: '/',
    sameSite: 'Lax',
    maxAgeSeconds: SESSION_COOKIE_MAX_AGE_SECONDS,
    csrfMaxAgeSeconds: CSRF_COOKIE_MAX_AGE_SECONDS,
    allowedOrigins: buildAllowedOrigins(env)
  }
}

/** 生成 256 位随机 CSRF 双提交令牌（十六进制，无编码问题） */
export function generateCsrfToken() {
  return crypto.randomBytes(32).toString('hex')
}

function cookieAttributes({ httpOnly, maxAge, expired, config }) {
  const attrs = [
    `Path=${config.path}`,
    `Max-Age=${expired ? 0 : maxAge}`,
    `Expires=${expired ? 'Thu, 01 Jan 1970 00:00:00 GMT' : new Date(Date.now() + maxAge * 1000).toUTCString()}`,
    `SameSite=${config.sameSite}`
  ]
  if (httpOnly) attrs.push('HttpOnly')
  if (config.secure) attrs.push('Secure')
  // 明确不设置 Domain：Cookie 仅绑定当前主机，避免子域覆盖/跨子域泄露
  return attrs.join('; ')
}

export function buildSessionCookie(config, token) {
  return `${config.sessionCookieName}=${encodeURIComponent(token)}; ${cookieAttributes({
    httpOnly: true,
    maxAge: config.maxAgeSeconds,
    expired: false,
    config
  })}`
}

export function buildCsrfCookie(config, csrfToken) {
  return `${config.csrfCookieName}=${encodeURIComponent(csrfToken)}; ${cookieAttributes({
    httpOnly: false,
    maxAge: config.csrfMaxAgeSeconds,
    expired: false,
    config
  })}`
}

export function buildExpiredSessionCookie(config) {
  return `${config.sessionCookieName}=; ${cookieAttributes({
    httpOnly: true,
    maxAge: 0,
    expired: true,
    config
  })}`
}

export function buildExpiredCsrfCookie(config) {
  return `${config.csrfCookieName}=; ${cookieAttributes({
    httpOnly: false,
    maxAge: 0,
    expired: true,
    config
  })}`
}

export function appendAuthCookies(res, config, { token, csrfToken }) {
  res.append('Set-Cookie', buildSessionCookie(config, token))
  res.append('Set-Cookie', buildCsrfCookie(config, csrfToken))
}

export function appendClearedAuthCookies(res, config) {
  res.append('Set-Cookie', buildExpiredSessionCookie(config))
  res.append('Set-Cookie', buildExpiredCsrfCookie(config))
}
