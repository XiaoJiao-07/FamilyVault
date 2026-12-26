/**
 * 环境变量加载与密钥校验（单一入口）。
 *
 * 背景（第一阶段审计 P0-4 / P0-5）：
 * - 原实现依赖 `app.js` 模块体中的 `dotenv.config()`，但 ESM 静态 import 会先于
 *   模块体求值，导致 `auth.js` / `upload.js` 在 `.env` 加载前读取密钥并回退到公开默认值。
 * - 现在由本模块作为 side-effect 在导入时完成 dotenv 加载，任何需要读取密钥的模块
 *   都先导入本模块（config 函数内部也会读取实时 process.env），彻底消除时序依赖。
 *
 * 密钥策略：
 * - 生产环境（NODE_ENV=production）：JWT_SECRET 与 MEDIA_SECRET 必须显式配置为强密钥，
 *   缺失、过短或命中已知占位/公开默认值时直接抛错，拒绝启动，不再回退公开默认值。
 * - 开发/测试环境：未配置时使用进程内随机临时密钥（JWT）或由 JWT 密钥域分离派生
 *   （MEDIA），绝不使用仓库内硬编码字符串作为密钥；生产环境不会走该分支。
 */

import dotenv from 'dotenv'
import crypto from 'crypto'
import path from 'path'
import { fileURLToPath } from 'url'
import { resolveAuthTransportConfig } from './authTransport.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadDotenvFiles() {
  // 先保持历史行为：当前工作目录下的 .env；再补充 server/.env（README 推荐位置）。
  // dotenv 默认不覆盖已存在的 process.env（进程注入优先）。
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(__dirname, '../../.env')
  ]
  for (const envPath of candidates) {
    try {
      dotenv.config({ path: envPath, override: false })
    } catch {
      /* 文件不存在或不可读时忽略，环境变量仍可从进程环境注入 */
    }
  }
}

// 导入即加载：必须在任何业务模块顶层读取密钥之前完成
loadDotenvFiles()

const MIN_SECRET_LENGTH = 16
const KNOWN_WEAK_SECRETS = new Set([
  'familyvault-dev-secret-change-me',
  'please-change-me-in-production',
  'your_jwt_secret_change_this_in_production',
  'replace_with_openssl_rand_hex_32',
  'secret',
  'password',
  'changeme',
  'change-me',
  'ci-secret'
])

const ephemeral = {
  jwt: null
}

export function isProductionEnv() {
  return String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production'
}

function rawSecret(name) {
  const value = process.env[name]
  return typeof value === 'string' ? value.trim() : ''
}

/** 判断密钥是否属于弱密钥/公开占位值（用于生产门禁） */
export function isWeakSecret(value) {
  const secret = String(value || '').trim()
  if (secret.length < MIN_SECRET_LENGTH) return true
  const lower = secret.toLowerCase()
  if (KNOWN_WEAK_SECRETS.has(lower)) return true
  if (/(change[-_ ]?me|replace[-_ ]?(with|me)|your[-_ ]?(jwt|media)[-_ ]?secret|example|placeholder|in[-_ ]?production)/i.test(secret)) {
    return true
  }
  if (new Set(secret).size < 4) return true
  return false
}

function productionSecretError(name) {
  return new Error(
    `${name} 未配置或使用了弱/占位密钥：生产环境必须显式提供至少 ${MIN_SECRET_LENGTH} 位的强随机密钥` +
    `（例如 openssl rand -hex 32），拒绝使用默认值启动`
  )
}

/** 读取 JWT 签名密钥（生产缺失/弱密钥直接抛错；开发缺失使用进程内随机临时密钥） */
export function getJwtSecret() {
  const configured = rawSecret('JWT_SECRET')
  if (configured) {
    if (isProductionEnv() && isWeakSecret(configured)) {
      throw productionSecretError('JWT_SECRET')
    }
    return configured
  }
  if (isProductionEnv()) {
    throw productionSecretError('JWT_SECRET')
  }
  if (!ephemeral.jwt) {
    ephemeral.jwt = crypto.randomBytes(32).toString('hex')
    console.warn(
      '[security] JWT_SECRET 未设置：开发模式使用进程内临时随机密钥（重启后 token 失效）；生产环境必须显式配置强密钥'
    )
  }
  return ephemeral.jwt
}

/**
 * 读取媒体签名密钥：
 * - 生产环境必须显式配置 MEDIA_SECRET（不与 JWT_SECRET 共用，也不回退公开默认值）；
 * - 开发/测试环境未配置时从 JWT 密钥做域分离派生（若 JWT 也是临时密钥则同样不可预测）。
 */
export function getMediaSecret() {
  const configured = rawSecret('MEDIA_SECRET')
  if (configured) {
    if (isProductionEnv() && isWeakSecret(configured)) {
      throw productionSecretError('MEDIA_SECRET')
    }
    return configured
  }
  if (isProductionEnv()) {
    throw productionSecretError('MEDIA_SECRET')
  }
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update('familyvault:media-link-signing:v1')
    .digest('hex')
}

/** 启动门禁：生产环境缺失/弱 JWT_SECRET 或 MEDIA_SECRET 时拒绝启动 */
export function assertSecurityConfig() {
  const jwt = getJwtSecret()
  const media = getMediaSecret()
  const production = isProductionEnv()
  if (production && jwt === media) {
    throw new Error('MEDIA_SECRET 不得与 JWT_SECRET 相同：请为媒体签名配置独立密钥')
  }
  // 第四十阶段：认证传输配置也必须通过启动门禁（非法模式/生产未验收 Cookie 模式/关闭 Secure 均拒绝启动）
  const authTransport = resolveAuthTransportConfig(process.env)
  return {
    production,
    jwtSecretConfigured: Boolean(rawSecret('JWT_SECRET')),
    mediaSecretConfigured: Boolean(rawSecret('MEDIA_SECRET')),
    jwtSecretEphemeral: !rawSecret('JWT_SECRET') && !production,
    mediaSecretDerived: !rawSecret('MEDIA_SECRET') && !production,
    authTransport: {
      mode: authTransport.mode,
      cookieEnabled: authTransport.cookieEnabled,
      secure: authTransport.secure
    }
  }
}

/** 仅测试使用：清除开发临时密钥缓存 */
export function resetEnvSecretCacheForTests() {
  ephemeral.jwt = null
}
