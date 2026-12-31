import express from 'express'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import crypto from 'crypto'
// 先导入配置模块：确保 .env 在读取密钥前已加载（修复 ESM 下 dotenv 时序缺陷）
import { getJwtSecret } from '../config/env.js'
import {
  getDatabase,
  createFamilyForUser,
  runPersistedMutation
} from '../models/database.js'
import {
  createAuthSession,
  getAuthSession,
  revokeAuthSession,
  isSessionIdFormat,
  deriveSessionTag
} from '../services/authSessions.js'
import {
  appendAuthCookies,
  appendClearedAuthCookies,
  buildCsrfCookie,
  generateCsrfToken
} from '../config/authTransport.js'
import {
  extractBearerToken,
  readPresentedCredentials,
  resolveRequestTransportConfig,
  validateOrigin,
  enforceCookieCsrf
} from '../middleware/auth.js'

export const TOKEN_ALGORITHM = 'HS256'
const TOKEN_TTL = '7d'
export const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60
export const TOKEN_ISSUER = 'familyvault'
export const TOKEN_AUDIENCE = 'familyvault-api'
const BCRYPT_ROUNDS = 10

const USERNAME_RE = /^[a-zA-Z0-9_]{4,20}$/
const MIN_PASSWORD_LENGTH = 6
const MAX_PASSWORD_LENGTH = 72 // bcrypt 输入上限

// 登录失败限流：同一 IP + 用户名，10 分钟内最多 5 次失败
// 同时维护独立的 IP 级失败限流（同一 IP 10 分钟内累计失败 50 次即阻断该 IP 所有用户名尝试），
// 用于在账号键存储饱和时仍能限制高基数用户名洪泛。
const WINDOW_MS = 10 * 60 * 1000
const MAX_FAILS = 5
export const LOGIN_FAILURE_MAX_ENTRIES = 10000
export const LOGIN_FAILURE_WINDOW_MS = WINDOW_MS
export const LOGIN_MAX_FAILS = MAX_FAILS
export const LOGIN_IP_MAX_ENTRIES = 2000
export const LOGIN_IP_MAX_FAILS = 50
const LOGIN_FAILURE_SWEEP_EVERY = 256
const MAX_FAIL_KEY_USERNAME_LENGTH = 64

/**
 * 有界失败记录存储（第二十阶段修正）：
 * - 每条记录仅包含次数与时间戳，Map 严格受 maxEntries 硬上限约束；
 * - 访问时按阈值批量清理过期记录，达到容量上限时先清理过期项；
 * - 淘汰保护：**已达到 maxFails 的阻断记录永不参与淘汰**，只有未阻断记录（count < maxFails）
 *   才可能按“失败次数最少优先、同次数最久未尝试优先”被淘汰；
 * - 当所有记录都已达到 maxFails（完全饱和）时，不再淘汰任何阻断记录，新的失败键不写入
 *   （计入 saturatedDrops），已有目标账号的阻断记录保持有效，攻击者无法通过高基数用户名
 *   让被阻断账号重新获得尝试机会；
 * - 饱和期间的新增失败由独立的 IP 级限流继续约束（见 LoginFailureLimiter.ipEntries）。
 */
class FailureMap {
  constructor({ maxEntries, windowMs, maxFails, now, sweepEvery }) {
    this.maxEntries = maxEntries
    this.windowMs = windowMs
    this.maxFails = maxFails
    this.now = now
    this.sweepEvery = sweepEvery
    this.entries = new Map()
    this.operations = 0
    this.expiredRemovals = 0
    this.evictions = 0
    this.saturatedDrops = 0
    this.lastSweepAt = 0
  }

  isExpired(entry, now) {
    return now - entry.first > this.windowMs
  }

  sweep(now = this.now()) {
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (this.isExpired(entry, now)) {
        this.entries.delete(key)
        removed += 1
      }
    }
    this.expiredRemovals += removed
    this.operations = 0
    this.lastSweepAt = now
    return removed
  }

  maybeSweep(now) {
    this.operations += 1
    if (this.operations >= this.sweepEvery) this.sweep(now)
  }

  isBlocked(key, now = this.now()) {
    this.maybeSweep(now)
    const entry = this.entries.get(key)
    if (!entry) return false
    if (this.isExpired(entry, now)) {
      this.entries.delete(key)
      this.expiredRemovals += 1
      return false
    }
    return entry.count >= this.maxFails
  }

  recordFailure(key, now = this.now()) {
    this.maybeSweep(now)
    let entry = this.entries.get(key)
    if (entry && this.isExpired(entry, now)) {
      this.entries.delete(key)
      this.expiredRemovals += 1
      entry = undefined
    }
    if (entry) {
      entry.count = Math.min(entry.count + 1, this.maxFails)
      entry.last = now
      return { count: entry.count, stored: true, saturated: false }
    }
    if (this.entries.size >= this.maxEntries) {
      this.sweep(now)
      if (this.entries.size >= this.maxEntries) {
        if (!this.evictOne()) {
          // 所有槽位都是有效阻断记录：绝不淘汰，拒收新键（fail-closed 于已有阻断记录）
          this.saturatedDrops += 1
          return { count: 0, stored: false, saturated: true }
        }
      }
    }
    this.entries.set(key, { count: 1, first: now, last: now })
    return { count: 1, stored: true, saturated: false }
  }

  /**
   * 可预测淘汰（仅未阻断记录）：失败次数最少优先，其次最久未尝试（last 最小）优先。
   * 已阻断记录（count >= maxFails）被跳过；无未阻断记录时返回 false，不淘汰任何阻断记录。
   */
  evictOne() {
    let victimKey = null
    let victim = null
    for (const [key, entry] of this.entries) {
      if (entry.count >= this.maxFails) continue
      if (!victim || entry.count < victim.count || (entry.count === victim.count && entry.last < victim.last)) {
        victimKey = key
        victim = entry
      }
    }
    if (victimKey === null) return false
    this.entries.delete(victimKey)
    this.evictions += 1
    return true
  }

  clear(key) {
    return this.entries.delete(key)
  }

  reset() {
    this.entries.clear()
    this.operations = 0
    this.expiredRemovals = 0
    this.evictions = 0
    this.saturatedDrops = 0
    this.lastSweepAt = 0
  }
}

function ipFromKey(key) {
  const text = String(key || '')
  const idx = text.indexOf('|')
  return idx > 0 ? text.slice(0, idx) : null
}

export class LoginFailureLimiter {
  constructor(options = {}) {
    this.maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
      ? options.maxEntries
      : LOGIN_FAILURE_MAX_ENTRIES
    this.windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0
      ? options.windowMs
      : WINDOW_MS
    this.maxFails = Number.isInteger(options.maxFails) && options.maxFails > 0
      ? options.maxFails
      : MAX_FAILS
    this.ipMaxEntries = Number.isInteger(options.ipMaxEntries) && options.ipMaxEntries > 0
      ? options.ipMaxEntries
      : LOGIN_IP_MAX_ENTRIES
    this.ipMaxFails = Number.isInteger(options.ipMaxFails) && options.ipMaxFails > 0
      ? options.ipMaxFails
      : LOGIN_IP_MAX_FAILS
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.sweepEvery = Number.isInteger(options.sweepEvery) && options.sweepEvery > 0
      ? options.sweepEvery
      : LOGIN_FAILURE_SWEEP_EVERY

    const shared = {
      windowMs: this.windowMs,
      now: this.now,
      sweepEvery: this.sweepEvery
    }
    this.userMap = new FailureMap({
      ...shared,
      maxEntries: this.maxEntries,
      maxFails: this.maxFails
    })
    // 独立 IP 级限流：同一 IP 跨用户名累计失败受限；同样有界且保护已阻断 IP 记录
    this.ipMap = new FailureMap({
      ...shared,
      maxEntries: this.ipMaxEntries,
      maxFails: this.ipMaxFails
    })
    // 兼容既有访问方式：entries 始终指向「IP|用户名」键的有界 Map
    this.entries = this.userMap.entries
    this.ipEntries = this.ipMap.entries
  }

  get size() {
    return this.userMap.entries.size
  }

  stats() {
    return {
      size: this.userMap.entries.size,
      maxEntries: this.maxEntries,
      windowMs: this.windowMs,
      maxFails: this.maxFails,
      expiredRemovals: this.userMap.expiredRemovals,
      evictions: this.userMap.evictions,
      saturatedDrops: this.userMap.saturatedDrops,
      lastSweepAt: this.userMap.lastSweepAt,
      ipSize: this.ipMap.entries.size,
      ipMaxEntries: this.ipMaxEntries,
      ipMaxFails: this.ipMaxFails,
      ipExpiredRemovals: this.ipMap.expiredRemovals,
      ipEvictions: this.ipMap.evictions,
      ipSaturatedDrops: this.ipMap.saturatedDrops,
      ipLastSweepAt: this.ipMap.lastSweepAt
    }
  }

  sweep(now = this.now()) {
    const userRemoved = this.userMap.sweep(now)
    const ipRemoved = this.ipMap.sweep(now)
    return userRemoved + ipRemoved
  }

  isBlocked(key, now = this.now()) {
    if (this.userMap.isBlocked(key, now)) return true
    const ip = ipFromKey(key)
    if (!ip) return false
    return this.ipMap.isBlocked(ip, now)
  }

  recordFailure(key, now = this.now()) {
    const result = this.userMap.recordFailure(key, now)
    const ip = ipFromKey(key)
    if (ip) this.ipMap.recordFailure(ip, now)
    return result.count
  }

  clear(key) {
    // 成功登录只清除该「IP + 用户名」失败记录；不清除 IP 级累计失败，防止用已知正确账号重置 IP 限流
    return this.userMap.clear(key)
  }

  reset() {
    this.userMap.reset()
    this.ipMap.reset()
  }
}

// sql.js 查询辅助
function queryOne(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    stmt.bind(params)
    if (stmt.step()) return stmt.getAsObject()
    return null
  } finally {
    stmt.free()
  }
}

/**
 * 签发登录令牌（第三十三阶段 JWT 安全加固）：
 * - 显式固定 HS256，不依赖 jsonwebtoken 默认算法；
 * - 显式声明 issuer / audience 与 7 天过期时间，验证端必须同时校验；
 * - 仅携带随机会话 id（sid），完整 JWT 永不写入媒体 URL；缺少/非法 sid 拒绝签发。
 */
export function signAuthToken(user, sessionId) {
  if (!user || !Number.isInteger(Number(user.id)) || Number(user.id) <= 0) {
    throw new Error('signAuthToken requires a valid user')
  }
  if (!isSessionIdFormat(sessionId)) throw new Error('signAuthToken requires a valid session id')
  return jwt.sign(
    { sub: String(user.id), username: user.username, role: user.role || 'member', sid: sessionId },
    getJwtSecret(),
    {
      algorithm: TOKEN_ALGORITHM,
      expiresIn: TOKEN_TTL,
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE
    }
  )
}

const signToken = signAuthToken

/**
 * 统一 JWT 验证（fail-closed）：
 * - 显式固定允许算法仅 HS256（拒绝 HS384/HS512 与 alg:none，防止仅按 Token Header 选择算法）；
 * - 校验 issuer / audience / exp / iat；
 * - sid 必须为 64 位小写十六进制，sub 必须为正整数用户 id；
 * - 任何异常（错误签名、畸形/无签名 Token、算法不允许、过期）均返回 { ok:false }。
 * 返回的 payload 仍需由调用方按 sid 实时校验服务端会话（撤销/过期/归属）。
 */
export function verifyAuthToken(token) {
  if (typeof token !== 'string' || !token.trim()) return { ok: false, reason: 'missing' }
  let payload
  try {
    payload = jwt.verify(token.trim(), getJwtSecret(), {
      algorithms: [TOKEN_ALGORITHM],
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE
    })
  } catch (error) {
    return { ok: false, reason: error?.name === 'TokenExpiredError' ? 'expired' : 'invalid' }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'invalid' }
  }
  if (typeof payload.sub !== 'string' || !/^[1-9]\d{0,15}$/.test(payload.sub)) {
    return { ok: false, reason: 'invalid' }
  }
  if (!Number.isSafeInteger(Number(payload.sub)) || Number(payload.sub) <= 0) {
    return { ok: false, reason: 'invalid' }
  }
  if (typeof payload.sid !== 'string' || !isSessionIdFormat(payload.sid)) {
    return { ok: false, reason: 'invalid-sid' }
  }
  if (!Number.isFinite(payload.exp) || !Number.isFinite(payload.iat)) {
    return { ok: false, reason: 'invalid' }
  }
  return { ok: true, payload }
}

export function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name || user.displayName,
    role: user.role || 'member'
  }
}

/** 读取用户所属家庭，附带身份，用于登录/me 返回 */
export function familyOf(db, userId) {
  const stmt = db.prepare(
    'SELECT family_id, role FROM family_memberships WHERE user_id = ?'
  )
  try {
    stmt.bind([userId])
    if (!stmt.step()) return { familyId: null, familyRole: null }
    const row = stmt.getAsObject()
    return { familyId: row.family_id, familyRole: row.role }
  } finally {
    stmt.free()
  }
}

/** 从请求头提取登录令牌：优先 X-Auth-Token（部分网关会改写 Authorization），其次 Authorization: Bearer */
export function extractAuthToken(req) {
  return extractBearerToken(req)
}

function authConfigInvalid(res) {
  return res.status(503).json({
    success: false,
    reason: 'auth-config-invalid',
    message: '认证传输配置无效，服务已拒绝请求'
  })
}

/**
 * 登录/注册端点的 Origin 前置校验（Cookie 传输模式）：
 * - cookie 模式：必须携带合法 Origin（防登录 CSRF；SameSite 之外的第二层）；
 * - both 模式：携带 Origin 时必须合法，缺失时允许非浏览器旧客户端（仍可用 Bearer，不自动获得 Cookie 之外的匿名访问）；
 * - bearer 模式：不启用 Cookie，保持现状不校验 Origin。
 */
function validateAuthEndpointOrigin(req, res, config) {
  if (config.mode === 'bearer') return true
  const required = config.mode === 'cookie'
  const result = validateOrigin(req, config, { required })
  if (!result.ok) {
    res.status(result.status || 403).json({
      success: false,
      reason: result.reason,
      message: result.message
    })
    return false
  }
  return true
}

/**
 * 401 认证中间件（第二十/三十三/四十阶段）：
 * - 固定 HS256 + issuer/audience/exp/iat/sid 验签，并实时校验服务端 auth_sessions；
 * - bearer 模式：只接受请求头 Token，忽略 Cookie；
 * - cookie 模式：只接受 HttpOnly 会话 Cookie，出现 Bearer 头一律拒绝（不静默回退）；
 * - both 模式：同时出现 Cookie 与 Bearer 时两者都必须有效且属于同一用户与同一 sid，
 *   任一无效或身份不一致即拒绝，绝不静默挑选不同身份的凭证；
 * - Cookie 认证的状态变更请求必须同时通过 Origin 白名单与 CSRF 双提交校验；
 * - Cookie 认证失败一律 401 fail-closed，不降级为匿名访问。
 */
export function createAuthGuard(resolveDb = getDatabase, guardOptions = {}) {
  return async function authRequired(req, res, next) {
    let config
    try {
      config = resolveRequestTransportConfig(req, guardOptions.transport)
    } catch {
      return authConfigInvalid(res)
    }
    const presented = readPresentedCredentials(req, config)
    if (presented.cookieError) {
      return res.status(401).json({
        success: false,
        reason: 'auth-cookie-invalid',
        message: '登录凭据无效，请重新登录'
      })
    }
    const mode = config.mode
    if (mode === 'bearer') {
      if (!presented.bearer) return res.status(401).json({ success: false, message: '请先登录' })
    } else if (mode === 'cookie') {
      if (presented.bearer) {
        return res.status(401).json({
          success: false,
          reason: 'auth-transport-mismatch',
          message: '当前认证模式不接受 Bearer 凭证，请重新登录'
        })
      }
      if (!presented.cookie) return res.status(401).json({ success: false, message: '请先登录' })
    } else if (!presented.bearer && !presented.cookie) {
      return res.status(401).json({ success: false, message: '请先登录' })
    }

    try {
      const db = await resolveDb()
      const authenticate = async (token) => {
        const verified = verifyAuthToken(token)
        if (!verified.ok) {
          return {
            ok: false,
            message: verified.reason === 'expired' ? '登录已过期，请重新登录' : '登录已失效，请重新登录'
          }
        }
        const payload = verified.payload
        const session = getAuthSession(db, payload.sid, { userId: Number(payload.sub) })
        if (!session.ok) {
          return {
            ok: false,
            message: session.reason === 'revoked' ? '登录会话已退出，请重新登录' : '登录已失效，请重新登录'
          }
        }
        return { ok: true, payload, sid: payload.sid }
      }

      let chosen = null
      let via = null
      if (mode === 'bearer') {
        const result = await authenticate(presented.bearer)
        if (!result.ok) return res.status(401).json({ success: false, message: result.message })
        chosen = result
        via = 'bearer'
      } else if (mode === 'cookie') {
        const result = await authenticate(presented.cookie)
        if (!result.ok) return res.status(401).json({ success: false, message: result.message })
        chosen = result
        via = 'cookie'
      } else if (presented.bearer && presented.cookie) {
        const bearerResult = await authenticate(presented.bearer)
        if (!bearerResult.ok) {
          return res.status(401).json({ success: false, reason: 'auth-credential-invalid', message: bearerResult.message })
        }
        const cookieResult = await authenticate(presented.cookie)
        if (!cookieResult.ok) {
          return res.status(401).json({ success: false, reason: 'auth-credential-invalid', message: cookieResult.message })
        }
        if (
          String(bearerResult.payload.sub) !== String(cookieResult.payload.sub) ||
          bearerResult.payload.sid !== cookieResult.payload.sid
        ) {
          return res.status(401).json({
            success: false,
            reason: 'auth-credential-conflict',
            message: 'Cookie 与 Bearer 凭证身份不一致，已拒绝请求'
          })
        }
        chosen = bearerResult
        via = 'bearer'
      } else if (presented.bearer) {
        const result = await authenticate(presented.bearer)
        if (!result.ok) return res.status(401).json({ success: false, message: result.message })
        chosen = result
        via = 'bearer'
      } else {
        const result = await authenticate(presented.cookie)
        if (!result.ok) return res.status(401).json({ success: false, message: result.message })
        chosen = result
        via = 'cookie'
      }

      // 仅当本次请求由 Cookie 认证（未提供有效 Bearer）时才要求 Origin/CSRF：
      // 旧 Bearer 客户端在 both 模式下继续兼容；Cookie 状态变更不能仅依赖 SameSite。
      if (via === 'cookie') {
        const csrfCheck = enforceCookieCsrf(req, config, { csrfCookieValue: presented.csrfCookie })
        if (!csrfCheck.ok) {
          return res.status(csrfCheck.status || 403).json({
            success: false,
            reason: csrfCheck.reason,
            message: csrfCheck.message
          })
        }
      }

      req.user = chosen.payload
      req.authSessionId = chosen.sid
      req.authVia = via
      req.authTransportMode = mode
      return next()
    } catch (error) {
      return next(error)
    }
  }
}

export const authRequired = createAuthGuard()

function invitationCodeError(code) {
  if (!code || !code.is_active) return '邀请码无效或已失效'
  if (code.expires_at && new Date(code.expires_at).getTime() < Date.now()) {
    return '邀请码已过期'
  }
  if (Number(code.current_uses) >= Number(code.max_uses)) {
    return '邀请码使用次数已用尽'
  }
  return null
}

function authPersistenceFailure(message) {
  return (error, info) => {
    const restored = info.restored === true
    const degraded = info.degraded === true
    const retryable = restored && !degraded
    return {
      ok: false,
      status: 503,
      reason: 'persistence-failed',
      restored,
      degraded,
      retryable,
      message,
      body: {
        success: false,
        reason: 'persistence-failed',
        message,
        restored,
        degraded,
        retryable
      }
    }
  }
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function randomCode(length = 8) {
  let code = ''
  for (let i = 0; i < length; i += 1) {
    code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]
  }
  return code
}

/**
 * 认证路由工厂：默认使用生产数据库与落盘驱动；测试可注入内存数据库、
 * persistenceOptions.save（用于故障注入）与独立的限流状态。
 */
export function createAuthRouter(deps = {}) {
  const resolveDb = deps.getDatabase || getDatabase
  const persistenceOptions = deps.persistenceOptions || {}
  const router = express.Router()
  const failures = deps.failureLimiter || new LoginFailureLimiter(deps.limiterOptions)
  const requireAuth = createAuthGuard(resolveDb, { transport: deps.authTransport })

  function transportConfigFor(req) {
    return resolveRequestTransportConfig(req, deps.authTransport)
  }

  /** 构造登录/注册成功响应：默认 bearer 保持原响应；cookie/both 同时或仅通过 Cookie 下发会话 */
  function sendAuthSuccess(req, res, config, { user, authSession, db, extra = {} }) {
    const token = signToken(user, authSession.sid)
    const userPayload = { ...publicUser(user), ...familyOf(db, user.id) }
    if (config.mode === 'bearer') {
      // 回滚安全：bearer 模式不签发 Cookie；若客户端仍携带旧认证 Cookie 则顺手过期清理
      const presented = readPresentedCredentials(req, config)
      if (presented.cookie || presented.csrfCookie) {
        appendClearedAuthCookies(res, config)
      }
      return res.json({
        success: true,
        token,
        user: userPayload,
        ...extra
      })
    }
    const csrfToken = generateCsrfToken()
    appendAuthCookies(res, config, { token, csrfToken })
    const sessionTag = deriveSessionTag(authSession.sid)
    res.set('Cache-Control', 'no-store')
    const body = {
      success: true,
      transport: config.mode,
      csrfToken,
      csrfCookieName: config.csrfCookieName,
      sessionTag,
      user: userPayload,
      ...extra
    }
    if (config.mode === 'both') body.token = token
    return res.json(body)
  }

  function failKey(req, username) {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown')
    const normalized = String(username || '').toLowerCase().slice(0, MAX_FAIL_KEY_USERNAME_LENGTH)
    return `${ip}|${normalized}`
  }

  function isBlocked(key) {
    return failures.isBlocked(key)
  }

  function recordFailure(key) {
    failures.recordFailure(key)
  }

  function clearFailures(key) {
    failures.clear(key)
  }

  // 注册（需要邀请码）：用户、邀请码消耗、默认家庭在同一个 SQLite 事务内创建，
  // 由 runPersistedMutation 统一落盘；任一步失败（包括写盘失败）回滚内存，不产生半完成状态。
  router.post('/register', async (req, res) => {
    let config
    try {
      config = transportConfigFor(req)
    } catch {
      return authConfigInvalid(res)
    }
    if (!validateAuthEndpointOrigin(req, res, config)) return
    try {
      const username = String(req.body.username || '').trim()
      const displayName = String(req.body.displayName || '').trim()
      const password = String(req.body.password || '')
      const invitationCode = String(req.body.invitationCode || '').trim().toUpperCase()

      if (!USERNAME_RE.test(username)) {
        return res.status(400).json({ success: false, message: '用户名需为 4-20 位字母、数字或下划线' })
      }
      if (!displayName || displayName.length > 20) {
        return res.status(400).json({ success: false, message: '昵称不能为空且不超过 20 个字' })
      }
      if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
        return res.status(400).json({ success: false, message: '密码长度需为 6-72 位' })
      }
      if (!invitationCode) {
        return res.status(400).json({ success: false, message: '请填写邀请码' })
      }

      const db = await resolveDb()

      // 预检查（bcrypt 是异步的；真正生效的校验在持久化事务内重新执行）
      if (queryOne(db, 'SELECT id FROM users WHERE username = ?', [username])) {
        return res.status(409).json({ success: false, message: '该用户名已被使用' })
      }
      const previewCode = queryOne(db, 'SELECT * FROM invitation_codes WHERE code = ?', [invitationCode])
      const previewError = invitationCodeError(previewCode)
      if (previewError) {
        return res.status(400).json({ success: false, message: previewError })
      }

      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS)

      const result = runPersistedMutation(db, () => {
        if (queryOne(db, 'SELECT id FROM users WHERE username = ?', [username])) {
          return { ok: false, status: 409, body: { success: false, message: '该用户名已被使用' } }
        }
        const code = queryOne(db, 'SELECT * FROM invitation_codes WHERE code = ?', [invitationCode])
        const codeError = invitationCodeError(code)
        if (codeError) {
          return { ok: false, status: 400, body: { success: false, message: codeError } }
        }

        db.run('BEGIN TRANSACTION')
        try {
          db.run(
            `INSERT INTO users (username, display_name, password_hash, role, invitation_code_used)
             VALUES (?, ?, ?, 'member', ?)`,
            [username, displayName, passwordHash, invitationCode]
          )
          const user = queryOne(db, 'SELECT * FROM users WHERE username = ?', [username])

          const nextUses = Number(code.current_uses) + 1
          db.run('UPDATE invitation_codes SET current_uses = ?, is_active = ? WHERE id = ?', [
            nextUses,
            nextUses >= Number(code.max_uses) ? 0 : 1,
            code.id
          ])

          // 每个新账号自动拥有一个家庭，后续可用家庭邀请码加入别人的家
          const family = createFamilyForUser(db, user)
          // 第二十阶段：注册即签发登录会话（与用户/家庭/邀请码消耗同一事务落盘）
          const authSession = createAuthSession(db, user.id)
          db.run('COMMIT')
          return { ok: true, status: 200, user, family, authSession }
        } catch (error) {
          try { db.run('ROLLBACK') } catch { /* 回滚失败不覆盖原始错误，外层快照仍会兜底 */ }
          throw error
        }
      }, {
        ...persistenceOptions,
        shouldPersist: outcome => Boolean(outcome && outcome.ok === true),
        failureResult: authPersistenceFailure('注册数据未能安全落盘，本次注册已回滚，请稍后重试')
      })

      if (!result.ok) {
        return res.status(result.status || 500).json(
          result.body || { success: false, message: result.message || '注册失败，请稍后重试' }
        )
      }

      const { user, family, authSession } = result
      res.set('Cache-Control', 'no-store')
      return sendAuthSuccess(req, res, config, { user, authSession, db, extra: { family } })
    } catch (error) {
      console.error('register failed:', error)
      return res.status(500).json({ success: false, message: '注册失败，请稍后重试' })
    }
  })

  // 登录：last_login_at 更新走持久化边界，写盘失败会回滚内存并明确返回 503
  router.post('/login', async (req, res) => {
    let config
    try {
      config = transportConfigFor(req)
    } catch {
      return authConfigInvalid(res)
    }
    if (!validateAuthEndpointOrigin(req, res, config)) return
    try {
      const username = String(req.body.username || '').trim()
      const password = String(req.body.password || '')
      const key = failKey(req, username)

      if (!username || !password) {
        return res.status(400).json({ success: false, message: '请填写用户名和密码' })
      }
      if (isBlocked(key)) {
        return res.status(429).json({ success: false, message: '尝试次数过多，请 10 分钟后再试' })
      }

      const db = await resolveDb()
      const user = queryOne(db, 'SELECT * FROM users WHERE username = ?', [username])

      // 统一的失败文案，避免账号枚举
      const invalid = () => {
        recordFailure(key)
        return res.status(401).json({ success: false, message: '用户名或密码错误' })
      }

      if (!user) return invalid()

      const matched = await bcrypt.compare(password, user.password_hash)
      if (!matched) return invalid()

      const saved = runPersistedMutation(db, () => {
        // 第二十阶段：每次登录创建独立会话（多设备互不影响），与 last_login_at 同一事务落盘
        const authSession = createAuthSession(db, user.id)
        db.run('UPDATE users SET last_login_at = datetime(\'now\') WHERE id = ?', [user.id])
        return { ok: true, authSession }
      }, {
        ...persistenceOptions,
        shouldPersist: outcome => Boolean(outcome && outcome.ok === true),
        failureResult: authPersistenceFailure('登录状态未能安全落盘，本次登录已回滚，请稍后重试')
      })
      if (!saved.ok) {
        return res.status(saved.status || 503).json(
          saved.body || { success: false, message: saved.message || '登录失败，请稍后重试' }
        )
      }

      clearFailures(key)
      res.set('Cache-Control', 'no-store')
      return sendAuthSuccess(req, res, config, { user, authSession: saved.authSession, db })
    } catch (error) {
      console.error('login failed:', error)
      return res.status(500).json({ success: false, message: '登录失败，请稍后重试' })
    }
  })

  // 退出登录（第二十/四十阶段及补修）：撤销当前会话并持久化，清除 Cookie，旧媒体签名链接与旧令牌立即失效。
  // 幂等：无凭证或单凭证无效/已撤销时返回成功（revoked=false），不泄露任何信息。
  // 第四十阶段补修：both 模式同时提供 Bearer 与 Cookie 时必须两者均有效（含 auth_sessions）、
  // 同一用户且同一 sid；任一不满足即 401 拒绝，不撤销任何会话、不清除 Cookie，禁止降级到 Cookie。
  // Cookie 模式：校验 Origin + CSRF；cookie/both 模式清除会话与 CSRF Cookie；
  // 若请求携带 X-Session-Tag 且与当前 Cookie 会话不一致（另一标签页已切换账号），不得撤销新会话也不清除 Cookie。
  router.post('/logout', async (req, res) => {
    let config
    try {
      config = transportConfigFor(req)
    } catch {
      return authConfigInvalid(res)
    }
    try {
      const presented = readPresentedCredentials(req, config)
      if (presented.cookieError) {
        return res.status(401).json({
          success: false,
          reason: 'auth-cookie-invalid',
          message: '登录凭据无效，请重新登录'
        })
      }
      const bearer = presented.bearer
      const cookie = presented.cookie
      const mode = config.mode
      let chosenToken = ''
      let via = null

      if (mode === 'bearer') {
        chosenToken = bearer
        via = 'bearer'
      } else if (mode === 'cookie') {
        if (bearer) {
          return res.status(401).json({
            success: false,
            reason: 'auth-transport-mismatch',
            message: '当前认证模式不接受 Bearer 凭证'
          })
        }
        chosenToken = cookie
        via = 'cookie'
      } else if (bearer && cookie) {
        // 第四十阶段补修：both 模式同时提供 Bearer 与 Cookie 时，必须同时验证两者，
        // 且均须为有效 Token + 服务端 auth_sessions 有效、同一用户、同一 sid；
        // 绝不因 Bearer 无效/过期/已撤销而自动降级到 Cookie，避免旧账号退出撤销新账号会话。
        const db = await resolveDb()
        const authenticateLogoutCredential = (token) => {
          const verified = verifyAuthToken(token)
          if (!verified.ok) return { ok: false, reason: verified.reason }
          const session = getAuthSession(db, verified.payload.sid, { userId: Number(verified.payload.sub) })
          if (!session.ok) return { ok: false, reason: session.reason }
          return { ok: true, payload: verified.payload }
        }
        const bearerResult = authenticateLogoutCredential(bearer)
        if (!bearerResult.ok) {
          return res.status(401).json({
            success: false,
            reason: 'auth-credential-invalid',
            message: 'Bearer 凭证无效，已拒绝退出请求'
          })
        }
        const cookieResult = authenticateLogoutCredential(cookie)
        if (!cookieResult.ok) {
          return res.status(401).json({
            success: false,
            reason: 'auth-credential-invalid',
            message: 'Cookie 凭证无效，已拒绝退出请求'
          })
        }
        if (
          String(bearerResult.payload.sub) !== String(cookieResult.payload.sub) ||
          bearerResult.payload.sid !== cookieResult.payload.sid
        ) {
          return res.status(401).json({
            success: false,
            reason: 'auth-credential-conflict',
            message: 'Cookie 与 Bearer 凭证身份不一致，已拒绝退出请求'
          })
        }
        chosenToken = bearer
        via = 'bearer'
      } else if (bearer) {
        chosenToken = bearer
        via = 'bearer'
      } else if (cookie) {
        chosenToken = cookie
        via = 'cookie'
      } else {
        via = config.cookieEnabled ? 'cookie' : 'bearer'
      }

      const verified = chosenToken ? verifyAuthToken(chosenToken) : { ok: false }
      const payload = verified.ok ? verified.payload : null

      // Cookie 认证的退出必须有合法 Origin + CSRF（防止跨站强制退出/会话撤销）
      if (via === 'cookie' && config.cookieEnabled) {
        if (payload) {
          const csrfCheck = enforceCookieCsrf(req, config, { csrfCookieValue: presented.csrfCookie })
          if (!csrfCheck.ok) {
            return res.status(csrfCheck.status || 403).json({
              success: false,
              reason: csrfCheck.reason,
              message: csrfCheck.message
            })
          }
        } else {
          const originCheck = validateOrigin(req, config, { required: false })
          if (!originCheck.ok) {
            return res.status(originCheck.status || 403).json({
              success: false,
              reason: originCheck.reason,
              message: originCheck.message
            })
          }
        }
      }

      // 退出请求若明确声明了发起时的会话标签，且当前 Cookie 已切换到另一会话：
      // 只告知客户端会话已变更，不撤销新会话、不清除新 Cookie。
      if (payload && via === 'cookie') {
        const tagHeader = req.headers[config.sessionTagHeaderName]
        if (typeof tagHeader === 'string' && tagHeader.trim()) {
          let expectedTag = ''
          try { expectedTag = deriveSessionTag(payload.sid) } catch { expectedTag = '' }
          if (!expectedTag || tagHeader.trim() !== expectedTag) {
            res.set('Cache-Control', 'no-store')
            return res.json({ success: true, revoked: false, sessionChanged: true })
          }
        }
      }

      let result = { ok: true, revoked: false }
      if (payload) {
        const sid = payload.sid
        const db = await resolveDb()
        result = runPersistedMutation(db, () => {
          const revoked = revokeAuthSession(db, sid, {
            userId: Number(payload.sub),
            reason: 'logout'
          })
          return { ok: true, revoked }
        }, {
          ...persistenceOptions,
          shouldPersist: outcome => Boolean(outcome && outcome.ok === true && outcome.revoked === true),
          failureResult: authPersistenceFailure('退出登录状态未能安全落盘，请稍后重试')
        })
        if (!result.ok) {
          return res.status(result.status || 503).json(
            result.body || { success: false, message: result.message || '退出登录失败，请稍后重试' }
          )
        }
      }

      // Cookie/双轨模式始终清理 Cookie；bearer 模式仅在客户端确实携带旧认证 Cookie 时清理残留
      if (config.cookieEnabled || cookie || presented.csrfCookie) {
        appendClearedAuthCookies(res, config)
      }
      res.set('Cache-Control', 'no-store')
      return res.json({ success: true, revoked: result.revoked === true })
    } catch (error) {
      console.error('logout failed:', error)
      return res.status(500).json({ success: false, message: '退出登录失败，请稍后重试' })
    }
  })

  // 当前登录用户
  router.get('/me', requireAuth, async (req, res) => {
    try {
      const db = await resolveDb()
      const user = queryOne(db, 'SELECT * FROM users WHERE id = ?', [Number(req.user.sub)])
      if (!user) {
        return res.status(401).json({ success: false, message: '账号不存在' })
      }
      res.set('Cache-Control', 'no-store')
      return res.json({ success: true, user: { ...publicUser(user), ...familyOf(db, user.id) } })
    } catch (error) {
      console.error('me failed:', error)
      return res.status(500).json({ success: false, message: '获取用户信息失败' })
    }
  })

  // 第四十一阶段：显式 CSRF 令牌轮换（最小必要扩展，不改变认证架构）。
  // 契约：仅 cookie/both 模式且请求实际由 Cookie 认证时可用；requireAuth 已强制
  // 校验合法 Origin + 旧 CSRF 双提交令牌（both 双凭据同时要求同用户同 sid）。
  // 轮换只重签 __Host-fv_csrf Cookie，绝不触碰会话 Cookie 或 auth_sessions，
  // 因此轮换失败/令牌错误不会清除有效会话；多标签页通过共享 CSRF Cookie 自动保持一致。
  router.post('/csrf/rotate', requireAuth, async (req, res) => {
    let config
    try {
      config = transportConfigFor(req)
    } catch {
      return authConfigInvalid(res)
    }
    if (!config.cookieEnabled) {
      return res.status(404).json({
        success: false,
        reason: 'csrf-rotation-unavailable',
        message: '当前认证模式不提供 CSRF 轮换'
      })
    }
    if (req.authVia !== 'cookie') {
      return res.status(409).json({
        success: false,
        reason: 'csrf-rotation-requires-cookie',
        message: '仅 Cookie 认证请求可轮换 CSRF 令牌'
      })
    }
    const csrfToken = generateCsrfToken()
    res.append('Set-Cookie', buildCsrfCookie(config, csrfToken))
    res.set('Cache-Control', 'no-store')
    return res.json({
      success: true,
      rotated: true,
      csrfToken,
      csrfCookieName: config.csrfCookieName,
      sessionTag: deriveSessionTag(req.authSessionId)
    })
  })

  // 生成邀请码（已登录用户可用）：同样经持久化边界，失败回滚不留下未落盘邀请码
  router.post('/invitation-codes', requireAuth, async (req, res) => {
    try {
      const maxUses = Math.min(Math.max(Number(req.body.maxUses) || 1, 1), 100)
      const expiresDays = Math.min(Math.max(Number(req.body.expiresDays) || 7, 0), 365)
      const db = await resolveDb()

      const created = runPersistedMutation(db, () => {
        const creator = queryOne(db, 'SELECT id FROM users WHERE id = ?', [Number(req.user.sub)])
        if (!creator) {
          return { ok: false, status: 401, body: { success: false, message: '账号不存在' } }
        }

        let code = ''
        for (let i = 0; i < 5; i += 1) {
          const candidate = randomCode()
          if (!queryOne(db, 'SELECT id FROM invitation_codes WHERE code = ?', [candidate])) {
            code = candidate
            break
          }
        }
        if (!code) {
          return { ok: false, status: 500, body: { success: false, message: '邀请码生成失败，请重试' } }
        }

        const expiresAt = expiresDays > 0
          ? new Date(Date.now() + expiresDays * 24 * 60 * 60 * 1000).toISOString()
          : null

        db.run(
          `INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active)
           VALUES (?, ?, ?, 0, ?, 1)`,
          [code, creator.id, maxUses, expiresAt]
        )
        return { ok: true, status: 200, code, expiresAt, maxUses }
      }, {
        ...persistenceOptions,
        shouldPersist: outcome => Boolean(outcome && outcome.ok === true),
        failureResult: authPersistenceFailure('邀请码未能安全落盘，本次生成已回滚，请稍后重试')
      })

      if (!created.ok) {
        return res.status(created.status || 500).json(
          created.body || { success: false, message: created.message || '生成失败，请稍后重试' }
        )
      }
      return res.json({
        success: true,
        code: created.code,
        expiresAt: created.expiresAt,
        maxUses: created.maxUses
      })
    } catch (error) {
      console.error('generate invitation code failed:', error)
      return res.status(500).json({ success: false, message: '生成失败，请稍后重试' })
    }
  })

  return router
}

const defaultRouter = createAuthRouter()

export default defaultRouter
