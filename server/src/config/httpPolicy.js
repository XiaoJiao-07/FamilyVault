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
  return {
    origin(origin, callback) {
      if (!origin) return callback(null, false)
      const normalized = String(origin).trim()
      return callback(null, allowed.has(normalized) ? normalized : false)
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Auth-Token'],
    exposedHeaders: ['X-Media-SHA256', 'X-Media-Integrity'],
    maxAge: 600,
    optionsSuccessStatus: 204
  }
}
