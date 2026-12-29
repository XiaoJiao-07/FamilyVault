// 第四十阶段：客户端认证传输方式辅助（默认 bearer 行为不变）
//
// 说明：
// - bearer（默认）：localStorage 保存 JWT，请求头携带 X-Auth-Token / Authorization；
// - both：服务端同时返回 token 与 HttpOnly Cookie；客户端仍优先使用 Bearer，兼容旧行为；
// - cookie：服务端只通过 HttpOnly Cookie 下发会话凭据，响应体不返回 JWT；
//   客户端仅在 localStorage 保存非凭据的会话标记（cookie-session:<sessionTag>）与 CSRF 双提交令牌，
//   请求不携带 Authorization / X-Auth-Token，改由浏览器自动携带 HttpOnly Cookie。
// - CSRF 令牌不是会话凭据（XSS 已可发起同源请求），但绝不能放入会话 Cookie 或当凭据使用。

export const AUTH_TRANSPORT_STORAGE_KEY = 'familyvault_auth_transport'
export const CSRF_TOKEN_STORAGE_KEY = 'familyvault_csrf_token'
export const CSRF_COOKIE_NAME_STORAGE_KEY = 'familyvault_csrf_cookie_name'
export const COOKIE_SESSION_MARKER_PREFIX = 'cookie-session:'
export const DEFAULT_CSRF_COOKIE_NAME = '__Host-fv_csrf'

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

function resolveStore(storageImpl) {
  if (storageImpl) return storageImpl
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function getAuthTransportMode(storageImpl) {
  const store = resolveStore(storageImpl)
  if (!store) return 'bearer'
  try {
    const raw = String(store.getItem(AUTH_TRANSPORT_STORAGE_KEY) || '').trim().toLowerCase()
    if (raw === 'cookie' || raw === 'both') return raw
    return 'bearer'
  } catch {
    return 'bearer'
  }
}

export function isCookieOnlyMode(storageImpl) {
  return getAuthTransportMode(storageImpl) === 'cookie'
}

export function setCookieTransportMetadata({ mode = 'cookie', csrfToken = '', csrfCookieName = '' } = {}, storageImpl) {
  const store = resolveStore(storageImpl)
  if (!store) return
  try {
    if (mode === 'cookie' || mode === 'both') store.setItem(AUTH_TRANSPORT_STORAGE_KEY, mode)
    if (csrfToken) store.setItem(CSRF_TOKEN_STORAGE_KEY, String(csrfToken))
    if (csrfCookieName) store.setItem(CSRF_COOKIE_NAME_STORAGE_KEY, String(csrfCookieName))
  } catch { /* 存储不可写时不阻断登录；CSRF Cookie 仍可由浏览器携带 */ }
}

export function clearAuthTransportMetadata(storageImpl) {
  const store = resolveStore(storageImpl)
  if (!store) return
  for (const key of [AUTH_TRANSPORT_STORAGE_KEY, CSRF_TOKEN_STORAGE_KEY, CSRF_COOKIE_NAME_STORAGE_KEY]) {
    try { store.removeItem(key) } catch { /* 清理失败不影响后续安全流程 */ }
  }
}

export function makeCookieSessionMarker(sessionTag) {
  const tag = String(sessionTag || '').trim() || 'v1'
  return `${COOKIE_SESSION_MARKER_PREFIX}${tag}`
}

export function parseCookieSessionMarker(marker) {
  const text = String(marker || '')
  if (!text.startsWith(COOKIE_SESSION_MARKER_PREFIX)) return null
  const tag = text.slice(COOKIE_SESSION_MARKER_PREFIX.length).trim()
  return tag || null
}

function readDocumentCookie(name) {
  if (!name || typeof document === 'undefined' || typeof document.cookie !== 'string') return ''
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    if (part.slice(0, eq).trim() !== name) continue
    const raw = part.slice(eq + 1).trim()
    try { return decodeURIComponent(raw) } catch { return raw }
  }
  return ''
}

export function getCsrfToken(storageImpl) {
  const store = resolveStore(storageImpl)
  let cookieName = ''
  if (store) {
    try { cookieName = String(store.getItem(CSRF_COOKIE_NAME_STORAGE_KEY) || '') } catch { cookieName = '' }
  }
  if (!cookieName && getAuthTransportMode(store) !== 'bearer') cookieName = DEFAULT_CSRF_COOKIE_NAME
  const fromDocument = cookieName ? readDocumentCookie(cookieName) : ''
  if (fromDocument) return fromDocument
  if (!store) return ''
  try { return String(store.getItem(CSRF_TOKEN_STORAGE_KEY) || '') } catch { return '' }
}

/** 为 Cookie/双轨模式生成 CSRF 请求头（仅状态变更方法需要） */
export function getCsrfHeaders(method, storageImpl) {
  const upper = String(method || 'GET').toUpperCase()
  if (!UNSAFE_METHODS.has(upper)) return {}
  const mode = getAuthTransportMode(storageImpl)
  if (mode === 'bearer') return {}
  const token = getCsrfToken(storageImpl)
  return token ? { 'X-CSRF-Token': token } : {}
}

/** storage.js 原生 fetch 的凭据策略：cookie/both 模式显式携带同源 Cookie */
export function getFetchCredentials(storageImpl) {
  const mode = getAuthTransportMode(storageImpl)
  return mode === 'cookie' || mode === 'both' ? 'include' : 'same-origin'
}

/** 为 storage.js 的 fetch 请求生成认证头：bearer 模式保持原逻辑；cookie 模式不携带 Bearer */
export function buildFetchAuthHeaders(method, token, storageImpl, contentType = false) {
  const mode = getAuthTransportMode(storageImpl)
  const headers = {}
  if (contentType) headers['Content-Type'] = 'application/json'
  if (mode === 'cookie') {
    Object.assign(headers, getCsrfHeaders(method, storageImpl))
    return headers
  }
  if (token) {
    headers['X-Auth-Token'] = token
    headers.Authorization = `Bearer ${token}`
  }
  if (mode === 'both') Object.assign(headers, getCsrfHeaders(method, storageImpl))
  return headers
}
