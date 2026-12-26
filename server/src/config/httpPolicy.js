/**
 * HTTP 边界策略（第十九阶段 P1/P2）：
 * - Express trust proxy 显式配置：默认不信任 X-Forwarded-For，只有明确配置 TRUST_PROXY 才信任指定反向代理；
 * - CORS 来源白名单：不再使用 cors() 默认通配；默认允许同源部署与 Capacitor 本地/移动端来源，
 *   其余跨域来源必须通过 CORS_ALLOWED_ORIGINS 显式列出（拒绝通配符 *）。
 */

import net from 'node:net'

/**
 * 生产环境可信移动端 WebView 来源（精确匹配）：
 * - Android Capacitor androidScheme: https -> https://localhost；
 * - iOS Capacitor WebView -> capacitor://localhost；
 * - 生产环境绝不默认信任明文 http://localhost。
 */
export const DEFAULT_MOBILE_ORIGINS = Object.freeze([
  'https://localhost',
  'capacitor://localhost'
])

/** 明文 HTTP 回环来源：仅开发环境显式配置可用，生产环境不得默认放行 */
export const DEV_MOBILE_ORIGINS = Object.freeze(['http://localhost'])

/** 本地开发/预览前端来源（仅非生产环境默认允许；开发态通常经 Vite 代理同源访问，无需 CORS） */
export const DEV_ORIGINS = Object.freeze([
  ...DEV_MOBILE_ORIGINS,
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173'
])

/**
 * 可信自定义 scheme 来源（精确匹配）：
 * - iOS Capacitor WebView 的 Origin 为 capacitor://localhost，其 URL.origin 在 Node/浏览器中返回 'null'；
 * - 因此不得依赖 URL.origin 判定，须以精确白名单 + 严格解析处理；
 * - 其他任意自定义 scheme（含相似域名、带端口/路径变体）一律拒绝。
 */
export const TRUSTED_CUSTOM_SCHEME_ORIGINS = Object.freeze(['capacitor://localhost'])

/**
 * 严格解析单个可信 Origin（CORS 与 Cookie Origin 校验共用的唯一解析器）：
 * - 拒绝 null、逗号、空白、路径/查询/片段、凭据、通配符；
 * - http/https 要求 URL.origin 与规范化输入完全一致；
 * - 仅精确放行 TRUSTED_CUSTOM_SCHEME_ORIGINS 中的自定义 scheme 来源。
 */
export function parseTrustedOrigin(raw) {
  const token = String(raw ?? '').trim()
  if (!token || token === 'null' || token.includes(',') || /[\s?#@\\*]/.test(token)) return null
  if (TRUSTED_CUSTOM_SCHEME_ORIGINS.includes(token)) return token
  const schemeMatch = token.match(/^([a-z][a-z0-9+.-]*):\/\/([^/]+)$/i)
  if (schemeMatch && !['http', 'https'].includes(schemeMatch[1].toLowerCase())) {
    const canonical = `${schemeMatch[1].toLowerCase()}://${schemeMatch[2].toLowerCase()}`
    return TRUSTED_CUSTOM_SCHEME_ORIGINS.includes(canonical) ? canonical : null
  }
  let url
  try { url = new URL(token) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) return null
  if (url.origin === 'null' || url.origin !== token) return null
  if (url.hostname.includes('*')) return null
  return url.origin
}

function isProductionEnv(env) {
  return String(env?.NODE_ENV || '').trim().toLowerCase() === 'production'
}

/**
 * 解析 TRUST_PROXY：
 * - 未设置 / false / 0 / off / no -> false（不信任 X-Forwarded-For，直接使用 socket 对端地址）
 * - 正整数 1-10 -> 信任的代理跳数
 * - 逗号分隔的 IP/CIDR/预设（loopback、linklocal、uniquelocal）-> 显式代理列表
 * - true / on / yes / * 等盲信值直接拒绝
 */
export function resolveTrustProxy(raw) {
  const value = String(raw ?? '').trim()
  if (!value || /^(false|0|off|no)$/i.test(value)) return false
  if (/^(true|on|yes|\*)$/i.test(value)) {
    throw new Error('TRUST_PROXY 不能设置为 true/*：只信任明确配置的反向代理（跳数或 IP/CIDR 列表）')
  }
  if (/^\d+$/.test(value)) {
    const hops = Number(value)
    if (hops >= 1 && hops <= 10) return hops
    throw new Error('TRUST_PROXY 跳数必须为 1-10 的整数，或明确的 IP/CIDR 列表')
  }
  const tokens = value.split(',').map(item => item.trim()).filter(Boolean)
  if (!tokens.length) return false
  for (const token of tokens) {
    if (['loopback', 'linklocal', 'uniquelocal'].includes(token.toLowerCase())) continue
    const parts = token.split('/')
    if (parts.length > 2) throw new Error(`TRUST_PROXY 包含无法识别的代理项：${token}`)
    const [addr, prefix] = parts
    const family = net.isIP(addr)
    if (!family) throw new Error(`TRUST_PROXY 包含无法识别的代理项：${token}`)
    if (prefix !== undefined) {
      const bits = Number(prefix)
      const max = family === 4 ? 32 : 128
      if (!/^\d+$/.test(prefix) || !Number.isInteger(bits) || bits < 0 || bits > max) {
        throw new Error(`TRUST_PROXY CIDR 前缀无效：${token}`)
      }
    }
  }
  return tokens.join(',')
}

/** 解析逗号分隔的来源列表；仅接受精确 http/https 来源，拒绝 * 与带路径/查询/凭据的值 */
export function parseOriginList(raw, name = 'CORS_ALLOWED_ORIGINS') {
  const text = String(raw ?? '').trim()
  if (!text) return []
  const origins = []
  for (const part of text.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') {
      throw new Error(`${name} 不允许使用通配符 *：请显式列出来源（如 https://app.example.com）`)
    }
    // 精确匹配受信任的自定义 scheme 来源（如 capacitor://localhost）；其余自定义 scheme 继续走下方严格拒绝流程
    const trusted = parseTrustedOrigin(token)
    if (trusted) {
      origins.push(trusted)
      continue
    }
    let url
    try {
      url = new URL(token)
    } catch {
      throw new Error(`${name} 包含非法来源：${token}`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`${name} 仅支持 http/https 来源：${token}`)
    }
    if (url.username || url.password) {
      throw new Error(`${name} 来源不得包含凭据信息：${token}`)
    }
    if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
      throw new Error(`${name} 来源必须只包含协议、主机与端口（不得带路径/查询/片段）：${token}`)
    }
    if (url.origin === 'null') {
      throw new Error(`${name} 包含非法来源：${token}`)
    }
    if (url.hostname.includes('*')) {
      throw new Error(`${name} 不允许通配符主机名：${token}`)
    }
    origins.push(url.origin)
  }
  return [...new Set(origins)]
}

/**
 * 统一可信来源定义（唯一事实源）：CORS 白名单与 Cookie Origin 校验共用同一集合与解析器。
 * - 生产环境仅包含最小移动端可信来源（https://localhost、capacitor://localhost，精确匹配）；
 * - 非生产环境额外允许本地明文 HTTP 回环与开发/预览来源（DEV_ORIGINS）；生产环境绝不依赖开发环境白名单；
 * - CORS_ALLOWED_ORIGINS 显式追加跨域来源（禁止 * 与任意自定义 scheme）；
 * - PUBLIC_BASE_URL 必须经 parsePublicBaseUrl 严格校验；生产环境还要求 https，
 *   非法配置直接抛错（拒绝启动/请求），绝不静默忽略或放宽信任范围。
 */
export function resolveTrustedOrigins(env = process.env) {
  const production = isProductionEnv(env)
  const allowed = new Set()
  for (const origin of DEFAULT_MOBILE_ORIGINS) {
    const canonical = parseTrustedOrigin(origin)
    if (canonical) allowed.add(canonical)
  }
  const configured = parseOriginList(env.CORS_ALLOWED_ORIGINS)
  for (const origin of configured) allowed.add(origin)
  if (!production) {
    for (const origin of DEV_ORIGINS) allowed.add(origin)
  }
  const publicBaseRaw = String(env.PUBLIC_BASE_URL ?? '').trim()
  if (publicBaseRaw) {
    const publicBase = parsePublicBaseUrl(publicBaseRaw)
    if (!publicBase.ok) {
      throw new Error('PUBLIC_BASE_URL 配置非法：仅允许规范化的 http/https origin（禁止凭据、通配符、路径、查询与片段）')
    }
    if (production && !publicBase.base.startsWith('https://')) {
      throw new Error('生产环境 PUBLIC_BASE_URL 必须使用 https:// 协议')
    }
    allowed.add(publicBase.base)
  }
  return {
    production,
    configured,
    allowedOrigins: [...allowed].sort()
  }
}

/** 解析 CORS 白名单策略：与 Cookie Origin 校验共用 resolveTrustedOrigins */
export function resolveCorsPolicy(env = process.env) {
  return resolveTrustedOrigins(env)
}

/** 生成 express cors 中间件选项：仅对统一可信来源回显精确 Origin，其余不回显 CORS 响应头 */
export function buildCorsOptions(env = process.env, options = {}) {
  const policy = resolveCorsPolicy(env)
  const allowed = new Set(policy.allowedOrigins)
  for (const origin of options.extraOrigins || []) {
    const canonical = parseTrustedOrigin(origin)
    if (canonical) allowed.add(canonical)
  }
  // 第四十阶段：Cookie/双轨模式下跨域请求需要 credentials + CSRF 自定义头；
  // 默认 bearer 模式保持原样（不启用 credentials，不新增允许头）。
  const transportRaw = String(env?.AUTH_TRANSPORT || '').trim().toLowerCase()
  const cookieTransport = transportRaw === 'cookie' || transportRaw === 'both'
  const baseHeaders = ['Content-Type', 'Authorization', 'X-Auth-Token']
  return {
    origin(origin, callback) {
      if (!origin) return callback(null, false)
      const canonical = parseTrustedOrigin(origin)
      return callback(null, canonical && allowed.has(canonical) ? canonical : false)
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: cookieTransport
      ? [...baseHeaders, 'X-CSRF-Token', 'X-Session-Tag']
      : baseHeaders,
    exposedHeaders: ['X-Media-SHA256', 'X-Media-Integrity'],
    maxAge: 600,
    optionsSuccessStatus: 204,
    ...(cookieTransport ? { credentials: true } : {})
  }
}

/** 严格校验主机名/IPv4/IPv6：拒绝通配、空标签、非法字符与尾点 */
function isStrictHostname(hostname) {
  const host = String(hostname || '').toLowerCase()
  if (!host || host.length > 253) return false
  if (host.startsWith('[') && host.endsWith(']')) {
    return net.isIP(host.slice(1, -1)) === 6
  }
  if (net.isIP(host)) return true
  if (host.endsWith('.') || host.includes('..')) return false
  const labels = host.split('.')
  if (labels.length > 127) return false
  return labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

/**
 * 严格校验 PUBLIC_BASE_URL（第二十阶段 P2 / 第四十阶段第三轮补修）：
 * - 仅接受 http/https，禁止凭据、通配符、非法域名、路径（根路径除外）、查询串与片段；
 * - 返回规范化 origin（无尾部斜杠），供第三方 ASR 拉取媒体 URL 与可信来源白名单使用。
 */
export function parsePublicBaseUrl(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { ok: false, reason: 'unset' }
  let url
  try {
    url = new URL(text)
  } catch {
    return { ok: false, reason: 'invalid-public-base-url' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'invalid-public-base-url' }
  }
  if (url.username || url.password) return { ok: false, reason: 'invalid-public-base-url' }
  if (url.pathname && url.pathname !== '/') return { ok: false, reason: 'invalid-public-base-url' }
  if (url.search || url.hash) return { ok: false, reason: 'invalid-public-base-url' }
  if (!isStrictHostname(url.hostname)) return { ok: false, reason: 'invalid-public-base-url' }
  return { ok: true, base: url.origin }
}

/**
 * 严格校验单个 Host 头：仅允许 主机名/IPv4/[IPv6] 加可选端口；
 * 拒绝空白、用户信息（@）、路径、查询、通配符、逗号、反斜杠与非法端口。
 */
export function normalizeHostHeader(raw) {
  const host = String(raw ?? '').trim().toLowerCase()
  if (!host || host.length > 255) return null
  if (/[\s/\\@?#,*"']/.test(host)) return null
  if (!/^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/.test(host)) return null
  const portMatch = host.match(/:(\d{1,5})$/)
  if (portMatch) {
    const port = Number(portMatch[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  }
  let url
  try {
    url = new URL(`http://${host}/`)
  } catch {
    return null
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
  if (!url.host || url.host.includes('*')) return null
  return url.host.toLowerCase()
}

/** 解析动态 Host 白名单 ALLOWED_HOSTS（逗号分隔 host[:port]），拒绝通配与非法项 */
export function parseAllowedHosts(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { ok: true, hosts: [] }
  const hosts = []
  for (const part of text.split(',')) {
    const token = part.trim()
    if (!token) continue
    const normalized = normalizeHostHeader(token)
    if (!normalized) return { ok: false, hosts: [], reason: 'invalid-allowed-hosts' }
    hosts.push(normalized)
  }
  return { ok: true, hosts: [...new Set(hosts)] }
}

function isLoopbackHost(normalizedHost) {
  const hostname = normalizedHost.startsWith('[')
    ? normalizedHost.slice(0, normalizedHost.indexOf(']') + 1)
    : normalizedHost.split(':')[0]
  if (hostname === 'localhost' || hostname === '[::1]') return true
  return /^127(?:\.\d{1,3}){3}$/.test(hostname)
}

/**
 * 解析服务端自有的公网来源（用于拼接第三方 ASR 媒体下载 URL，第二十阶段 P2）：
 *
 * 旧实现直接读取 X-Forwarded-Host / X-Forwarded-Proto，绕过 Express trust proxy，
 * 客户端可伪造请求头让服务端把媒体 URL 指向任意第三方域名。
 *
 * 新规则（fail-closed，绝不回退到未校验的请求头）：
 * 1. 若配置 PUBLIC_BASE_URL：必须通过 parsePublicBaseUrl 严格校验后使用；配置非法则拒绝；
 * 2. 未配置 PUBLIC_BASE_URL 时动态解析：
 *    - 协议使用 req.protocol（仅当 Express trust proxy 允许时才采信 X-Forwarded-Proto），
 *      且必须为 http/https；
 *    - Host 仅在 trust proxy 为真时采信 X-Forwarded-Host 的首个值，否则只读 Host 头，
 *      并做严格语法校验；
 *    - 配置 ALLOWED_HOSTS 时必须精确命中白名单；
 *    - 生产环境未配置 ALLOWED_HOSTS 时拒绝动态来源（必须显式配置 PUBLIC_BASE_URL 或 ALLOWED_HOSTS）；
 *    - 非生产环境仅允许回环地址（localhost/127.0.0.0/8/[::1]）动态来源。
 */
export function resolveMediaPublicOrigin(req, env = process.env) {
  const rawBase = String(env.PUBLIC_BASE_URL ?? '').trim()
  if (rawBase) {
    const parsed = parsePublicBaseUrl(rawBase)
    if (!parsed.ok) return { ok: false, reason: 'invalid-public-base-url' }
    return { ok: true, base: parsed.base, source: 'public-base-url' }
  }

  const production = isProductionEnv(env)
  const allowed = parseAllowedHosts(env.ALLOWED_HOSTS)
  if (!allowed.ok) return { ok: false, reason: allowed.reason }

  const proto = String(req?.protocol || '').toLowerCase()
  if (proto !== 'http' && proto !== 'https') {
    return { ok: false, reason: 'invalid-protocol' }
  }

  const trustProxy = Boolean(req?.app && typeof req.app.get === 'function' && req.app.get('trust proxy'))
  const hostHeader = String(req?.headers?.host || '').trim()
  let rawHost = hostHeader
  if (trustProxy) {
    const forwardedHost = String(req?.headers?.['x-forwarded-host'] || '').split(',')[0].trim()
    if (forwardedHost) rawHost = forwardedHost
  }
  const host = normalizeHostHeader(rawHost)
  if (!host) return { ok: false, reason: 'invalid-host' }

  if (allowed.hosts.length > 0) {
    if (!allowed.hosts.includes(host)) return { ok: false, reason: 'host-not-allowed' }
  } else if (production) {
    return { ok: false, reason: 'host-allowlist-required' }
  } else if (!isLoopbackHost(host)) {
    return { ok: false, reason: 'host-not-allowed' }
  }

  return { ok: true, base: `${proto}://${host}`, source: 'request' }
}
