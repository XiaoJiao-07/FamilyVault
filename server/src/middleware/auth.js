/**
 * 第四十阶段：认证传输中间件辅助（Cookie/CSRF/Origin 与凭证提取）。
 *
 * 说明：本仓库原有认证守卫位于 server/src/routes/auth.js（createAuthGuard）并保持导出兼容；
 * 本模块承载新增的 Cookie/Bearer 双轨凭证提取、Origin 白名单与 CSRF 双提交校验，
 * 由 routes/auth.js 的守卫与登录/退出路由复用，默认 bearer 模式行为不变。
 */

import crypto from 'node:crypto'
import { normalizeHostHeader, parseTrustedOrigin } from '../config/httpPolicy.js'
import { resolveAuthTransportConfig } from '../config/authTransport.js'

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** 从请求头提取 Bearer 令牌：优先 X-Auth-Token，其次 Authorization: Bearer */
export function extractBearerToken(req) {
  let token = req?.headers?.['x-auth-token'] || ''
  if (!token) {
    const header = req?.headers?.authorization || ''
    token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  }
  return String(token || '').trim()
}

/** 解析指定 Cookie；重复且值不同的同名 Cookie 视为歧义并 fail-closed */
export function getCookieValue(req, name) {
  const header = req?.headers?.cookie
  if (typeof header !== 'string' || !header.trim()) return { ok: true, value: '' }
  const matched = []
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    if (key !== name) continue
    const raw = part.slice(eq + 1).trim()
    let value = raw
    try { value = decodeURIComponent(raw) } catch { /* 保持原始值，交由 JWT 校验拒绝 */ }
    matched.push(value)
  }
  if (matched.length === 0) return { ok: true, value: '' }
  const unique = new Set(matched)
  if (unique.size > 1) return { ok: false, value: '', reason: 'ambiguous-cookie-credential' }
  return { ok: true, value: matched[0] }
}

export function readPresentedCredentials(req, config) {
  const bearer = extractBearerToken(req)
  const cookieResult = getCookieValue(req, config.sessionCookieName)
  const csrfResult = getCookieValue(req, config.csrfCookieName)
  return {
    bearer,
    cookie: cookieResult.ok ? cookieResult.value : '',
    cookieError: cookieResult.ok ? null : cookieResult.reason,
    csrfCookie: csrfResult.ok ? csrfResult.value : ''
  }
}

export function isUnsafeMethod(req) {
  return UNSAFE_METHODS.has(String(req?.method || 'GET').toUpperCase())
}

function requestSameOrigin(req) {
  const host = normalizeHostHeader(req?.headers?.host)
  if (!host) return null
  const protocol = String(req?.protocol || '').toLowerCase()
  if (protocol !== 'http' && protocol !== 'https') return null
  return `${protocol}://${host}`
}

/**
 * 校验单个 Origin 是否在统一可信来源内（与 CORS 共用 httpPolicy.parseTrustedOrigin/resolveTrustedOrigins）：
 * - capacitor://localhost 等受信任自定义 scheme 通过精确匹配与严格解析放行，不因 URL.origin 返回 null 而误判；
 * - 生产环境仅信任 https://localhost 与 capacitor://localhost，明文 http://localhost 仅开发环境显式配置可用；
 * - 始终拒绝 Origin: null、逗号拼接、任意自定义 scheme、相似域名与不规范来源；
 * - 保留请求同源校验（protocol://Host）。
 */
export function isOriginAllowed(req, config, originHeader) {
  const canonical = parseTrustedOrigin(originHeader)
  if (!canonical) return false
  const allowed = new Set(config.allowedOrigins || [])
  const sameOrigin = requestSameOrigin(req)
  if (sameOrigin) allowed.add(sameOrigin)
  return allowed.has(canonical)
}

/**
 * Origin 校验：
 * - required=true：缺失 Origin 即拒绝（纯 Cookie 模式的登录/注册/状态变更）；
 * - required=false：缺失允许（兼容无 Origin 的非浏览器 Bearer 调用），但出现非法 Origin 一律拒绝。
 */
export function validateOrigin(req, config, { required = false } = {}) {
  const raw = req?.headers?.origin
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (required) {
      return { ok: false, status: 403, reason: 'origin-required', message: '请求缺少 Origin，已拒绝 Cookie 认证请求' }
    }
    return { ok: true }
  }
  if (typeof raw !== 'string' || !isOriginAllowed(req, config, raw)) {
    return { ok: false, status: 403, reason: 'origin-not-allowed', message: '请求来源不在允许列表中' }
  }
  return { ok: true }
}

/** 双提交 CSRF 校验：X-CSRF-Token 必须存在且与独立 CSRF Cookie 常量时间一致 */
export function verifyCsrfToken(req, config, csrfCookieValue) {
  const headerRaw = req?.headers?.[config.csrfHeaderName] || req?.headers?.['x-csrf-token'] || ''
  if (typeof headerRaw !== 'string' || !headerRaw.trim()) {
    return { ok: false, status: 403, reason: 'csrf-token-missing', message: '缺少 CSRF 令牌' }
  }
  const cookieValue = String(csrfCookieValue || '')
  if (!cookieValue) {
    return { ok: false, status: 403, reason: 'csrf-token-missing', message: '缺少 CSRF Cookie' }
  }
  const a = Buffer.from(headerRaw.trim(), 'utf8')
  const b = Buffer.from(cookieValue, 'utf8')
  if (a.length !== b.length || a.length < 32 || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 403, reason: 'csrf-token-invalid', message: 'CSRF 令牌校验失败' }
  }
  return { ok: true }
}

/**
 * Cookie 认证请求的 CSRF/Origin 组合校验：
 * - 状态变更方法（POST/PUT/PATCH/DELETE）：必须同时通过 Origin 白名单与 CSRF 双提交；
 * - 安全方法：若携带 Origin 则同样必须合法（防止跨源读取路径被滥用）。
 */
export function enforceCookieCsrf(req, config, { csrfCookieValue = '' } = {}) {
  const unsafe = isUnsafeMethod(req)
  const origin = validateOrigin(req, config, { required: unsafe })
  if (!origin.ok) return origin
  if (!unsafe) return { ok: true }
  return verifyCsrfToken(req, config, csrfCookieValue)
}

/** 解析本次请求使用的认证传输配置：路由注入优先，其次 app.env，最后进程环境 */
export function resolveRequestTransportConfig(req, option) {
  if (option !== undefined && option !== null) {
    if (typeof option === 'string') {
      return resolveAuthTransportConfig({ NODE_ENV: 'test', AUTH_TRANSPORT: option })
    }
    return option
  }
  const appEnv = req?.app?.locals?.familyvaultAuthEnv
  if (appEnv && typeof appEnv === 'object') return resolveAuthTransportConfig(appEnv)
  return resolveAuthTransportConfig(process.env)
}
