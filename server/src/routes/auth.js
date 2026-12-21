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

const TOKEN_TTL = '7d'
const BCRYPT_ROUNDS = 10

const USERNAME_RE = /^[a-zA-Z0-9_]{4,20}$/
const MIN_PASSWORD_LENGTH = 6
const MAX_PASSWORD_LENGTH = 72 // bcrypt 输入上限

// 登录失败限流：同一 IP + 用户名，10 分钟内最多 5 次失败
// 内存记录必须有界（第十九阶段 P1）：Map 上限 + 过期清理 + 可预测淘汰，避免高基数用户名耗尽内存
const WINDOW_MS = 10 * 60 * 1000
const MAX_FAILS = 5
export const LOGIN_FAILURE_MAX_ENTRIES = 10000
export const LOGIN_FAILURE_WINDOW_MS = WINDOW_MS
export const LOGIN_MAX_FAILS = MAX_FAILS
const LOGIN_FAILURE_SWEEP_EVERY = 256
const MAX_FAIL_KEY_USERNAME_LENGTH = 64

/**
 * 有界登录失败记录存储。
 * - 键为 `${ip}|${username 前 64 字符小写}`，单条记录仅包含次数与时间戳；
 * - 访问时按阈值批量清理过期记录，记录达到上限时先全量清理过期项；
 * - 仍满时按可预测策略淘汰：失败次数最少者优先，其次最久未尝试者（count 相同按 last 最旧），
 *   因此高基数攻击者的单次失败记录会先被淘汰，已有用户/攻击目标的阻断记录保持有效；
 * - 所有记录（含已阻断）仍受 maxEntries 硬上限约束，内存不会无限增长。
 */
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
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.sweepEvery = Number.isInteger(options.sweepEvery) && options.sweepEvery > 0
      ? options.sweepEvery
      : LOGIN_FAILURE_SWEEP_EVERY
    this.entries = new Map()
    this.operations = 0
    this.expiredRemovals = 0
    this.evictions = 0
    this.lastSweepAt = 0
  }

  get size() {
    return this.entries.size
  }

  stats() {
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      windowMs: this.windowMs,
      maxFails: this.maxFails,
      expiredRemovals: this.expiredRemovals,
      evictions: this.evictions,
      lastSweepAt: this.lastSweepAt
    }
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
      return entry.count
    }
    if (this.entries.size >= this.maxEntries) {
      this.sweep(now)
      if (this.entries.size >= this.maxEntries) this.evictOne()
    }
    this.entries.set(key, { count: 1, first: now, last: now })
    return 1
  }

  /** 可预测淘汰：失败次数最少优先，其次最久未尝试（last 最小）优先 */
  evictOne() {
    let victimKey = null
    let victim = null
    for (const [key, entry] of this.entries) {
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
    this.lastSweepAt = 0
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

function signToken(user) {
  return jwt.sign(
    { sub: String(user.id), username: user.username, role: user.role || 'member' },
    getJwtSecret(),
    { expiresIn: TOKEN_TTL }
  )
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name || user.displayName,
    role: user.role || 'member'
  }
}

/** 读取用户所属家庭，附带身份，用于登录/me 返回 */
function familyOf(db, userId) {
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

export function authRequired(req, res, next) {
  // 优先读自定义头：部分托管网关会改写 Authorization，X-Auth-Token 可绕开
  let token = req.headers['x-auth-token'] || ''
  if (!token) {
    const header = req.headers.authorization || ''
    token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  }
  token = String(token).trim()
  if (!token) {
    return res.status(401).json({ success: false, message: '请先登录' })
  }
  try {
    req.user = jwt.verify(token, getJwtSecret())
    next()
  } catch {
    return res.status(401).json({ success: false, message: '登录已过期，请重新登录' })
  }
}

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
          db.run('COMMIT')
          return { ok: true, status: 200, user, family }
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

      const { user, family } = result
      return res.json({
        success: true,
        token: signToken(user),
        user: { ...publicUser(user), ...familyOf(db, user.id) },
        family
      })
    } catch (error) {
      console.error('register failed:', error)
      return res.status(500).json({ success: false, message: '注册失败，请稍后重试' })
    }
  })

  // 登录：last_login_at 更新走持久化边界，写盘失败会回滚内存并明确返回 503
  router.post('/login', async (req, res) => {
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
        db.run('UPDATE users SET last_login_at = datetime(\'now\') WHERE id = ?', [user.id])
        return { ok: true }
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
      return res.json({
        success: true,
        token: signToken(user),
        user: { ...publicUser(user), ...familyOf(db, user.id) }
      })
    } catch (error) {
      console.error('login failed:', error)
      return res.status(500).json({ success: false, message: '登录失败，请稍后重试' })
    }
  })

  // 退出登录（JWT 无状态，客户端丢弃 token 即可）
  router.post('/logout', (req, res) => {
    res.json({ success: true })
  })

  // 当前登录用户
  router.get('/me', authRequired, async (req, res) => {
    try {
      const db = await resolveDb()
      const user = queryOne(db, 'SELECT * FROM users WHERE id = ?', [Number(req.user.sub)])
      if (!user) {
        return res.status(401).json({ success: false, message: '账号不存在' })
      }
      return res.json({ success: true, user: { ...publicUser(user), ...familyOf(db, user.id) } })
    } catch (error) {
      console.error('me failed:', error)
      return res.status(500).json({ success: false, message: '获取用户信息失败' })
    }
  })

  // 生成邀请码（已登录用户可用）：同样经持久化边界，失败回滚不留下未落盘邀请码
  router.post('/invitation-codes', authRequired, async (req, res) => {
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
