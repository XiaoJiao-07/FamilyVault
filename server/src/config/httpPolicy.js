/**
 * HTTP 边界策略（第十九阶段 P1/P2）：
 * - Express trust proxy 显式配置：默认不信任 X-Forwarded-For，只有明确配置 TRUST_PROXY 才信任指定反向代理；
 * - CORS 来源白名单：不再使用 cors() 默认通配；默认允许同源部署与 Capacitor 本地/移动端来源，
 *   其余跨域来源必须通过 CORS_ALLOWED_ORIGINS 显式列出（拒绝通配符 *）。
 */

import net from 'node:net'

/** Capacitor 本地 WebView 来源（androidScheme: https -> https://localhost；iOS -> capacitor://localhost） */
export const DEFAULT_MOBILE_ORIGINS = [
  'https://localhost',
  'http://localhost',
  'capacitor://localhost'
]

/** 本地开发/预览前端来源（仅非生产环境默认允许；开发态通常经 Vite 代理同源访问，无需 CORS） */
export const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173'
]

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
 * 解析 CORS 白名单策略：
 * - 始终允许 Capacitor 本地移动端来源；
 * - 非生产环境额外允许本地开发/预览来源；
 * - CORS_ALLOWED_ORIGINS 显式追加跨域来源；
 * - PUBLIC_BASE_URL 的 origin 自动允许（同源部署本身不依赖 CORS，但便于反向代理/外部客户端）。
 */
export function resolveCorsPolicy(env = process.env) {
  const production = isProductionEnv(env)
  const configured = parseOriginList(env.CORS_ALLOWED_ORIGINS)
  const allowed = new Set(DEFAULT_MOBILE_ORIGINS)
  if (!production) {
    for (const origin of DEV_ORIGINS) allowed.add(origin)
  }
  for (const origin of configured) allowed.add(origin)
  const publicBase = String(env.PUBLIC_BASE_URL || '').trim()
  if (publicBase) {
    try {
      const origin = new URL(publicBase).origin
      if (origin && origin !== 'null') allowed.add(origin)
    } catch { /* 非法 PUBLIC_BASE_URL 不影响启动，仅忽略 */ }
  }
  return {
    production,
    configured,
    allowedOrigins: [...allowed].sort()
  }
}

/** 生成 express cors 中间件选项：仅对白名单来源回显精确 Origin，其余不回显 CORS 响应头 */
export function buildCorsOptions(env = process.env, options = {}) {
  const policy = resolveCorsPolicy(env)
  const allowed = new Set(policy.allowedOrigins)
  for (const origin of options.extraOrigins || []) {
    if (typeof origin === 'string' && origin) allowed.add(origin)
  }
  // 第四十阶段：Cookie/双轨模式下跨域请求需要 credentials + CSRF 自定义头；
  // 默认 bearer 模式保持原样（不启用 credentials，不新增允许头）。
  const transportRaw = String(env?.AUTH_TRANSPORT || '').trim().toLowerCase()
  const cookieTransport = transportRaw === 'cookie' || transportRaw === 'both'
  const baseHeaders = ['Content-Type', 'Authorization', 'X-Auth-Token']
  return {
    origin(origin, callback) {
      if (!origin) return callback(null, false)
      const normalized = String(origin).trim()
      return callback(null, allowed.has(normalized) ? normalized : false)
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

/**
 * 严格校验 PUBLIC_BASE_URL（第二十阶段 P2）：
 * - 仅接受 http/https，禁止凭据、路径（根路径除外）、查询串、片段与通配主机；
 * - 返回规范化 origin（无尾部斜杠），供第三方 ASR 拉取媒体 URL 使用。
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
  if (!url.hostname || url.hostname.includes('*')) return { ok: false, reason: 'invalid-public-base-url' }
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
