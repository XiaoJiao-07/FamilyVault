/**
 * 媒体签名链接与当前家庭归属校验（第六轮 P1 / 第二十阶段 P1）。
 *
 * 旧实现只用 HMAC(filename + expires) 签名；第六轮绑定 filename + familyId + userId + expires，
 * 下载时校验 media_files 归属与当前 membership。但仍遗留一个问题：
 * 登录令牌无状态、退出登录不撤销任何服务端状态，泄漏的签名 URL 在 1 小时 TTL 内
 * 只要 membership 还在就仍可下载，仅靠 Cache-Control: no-store 无法阻止直接回源。
 *
 * 第二十阶段改为「会话绑定 + 可撤销」：
 * - 登录/注册时创建服务端会话（auth_sessions，见 services/authSessions.js），JWT 仅携带随机 sid 声明；
 * - 媒体签名绑定 filename + familyId + userId + sessionId + expires（任一字段被改都会验签失败）；
 * - 媒体 URL 仅携带随机 sid（64 位十六进制），不放入完整 JWT 登录令牌；
 * - 下载时实时校验：签名有效 + 会话存在/未撤销/未过期/属于该 userId + media_files 归属家庭
 *   + 该 userId 的当前 membership 仍属于该家庭；
 * - 退出登录撤销当前会话后，旧媒体链接立即返回 401（media-session-revoked）；会话失效/过期同理；
 * - 链接仍属于 URL 能力凭证（<img>/音频标签无法带 Authorization 头），因此保留短 TTL 限制暴露窗口；
 * - 数据结构中的会话 id 只存 sha256(sid)，数据库泄露无法直接还原 URL 中的 sid。
 */

import crypto from 'crypto'
import { getMediaSecret } from '../config/env.js'
import { getAuthSession, isSessionIdFormat } from './authSessions.js'

export const DEFAULT_SIGN_TTL = 60 * 60 * 1000 // 链接有效期 1 小时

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

function normalizePositiveInt(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isInteger(num) || num <= 0) return null
  return num
}

function normalizeSessionId(value) {
  const sid = typeof value === 'string' ? value : ''
  return isSessionIdFormat(sid) ? sid : null
}

function signatureFor(filename, familyId, userId, sessionId, expires) {
  return crypto
    .createHmac('sha256', getMediaSecret())
    .update(`${filename}:${familyId}:${userId}:${sessionId}:${expires}`)
    .digest('base64url')
}

/**
 * 生成绑定家庭、用户与会话的签名媒体路径。
 * sessionId 必填（fail-closed）：缺少有效会话标识会抛错，避免生成无法撤销的旧式链接。
 */
export function signMediaPath(filename, options = {}) {
  const opts = typeof options === 'number' ? { ttl: options } : (options || {})
  const familyId = normalizePositiveInt(opts.familyId)
  const userId = normalizePositiveInt(opts.userId)
  const sessionId = normalizeSessionId(opts.sessionId)
  if (!filename || familyId === null || userId === null || sessionId === null) {
    throw new Error('signMediaPath requires filename, familyId, userId and sessionId')
  }
  const ttl = Number.isFinite(Number(opts.ttl)) && Number(opts.ttl) > 0
    ? Number(opts.ttl)
    : DEFAULT_SIGN_TTL
  const expires = Date.now() + ttl
  const signature = signatureFor(String(filename), familyId, userId, sessionId, expires)
  return (
    `/api/upload/${encodeURIComponent(filename)}` +
    `?f=${familyId}&u=${userId}&sid=${sessionId}&e=${expires}&s=${signature}`
  )
}

export function verifyMediaSignature({
  filename,
  familyId,
  userId,
  sessionId,
  expires,
  signature
} = {}) {
  const f = normalizePositiveInt(familyId)
  const u = normalizePositiveInt(userId)
  const sid = normalizeSessionId(sessionId)
  const exp = Number(expires)
  if (!filename || f === null || u === null || sid === null || !Number.isFinite(exp) || !signature) return false
  if (Date.now() > exp) return false
  const expected = signatureFor(String(filename), f, u, sid, exp)
  const actual = Buffer.from(String(signature))
  const expectedBuf = Buffer.from(expected)
  return actual.length === expectedBuf.length && crypto.timingSafeEqual(actual, expectedBuf)
}

/**
 * 授权一次签名媒体读取：验签 + 会话实时有效（未撤销/未过期/归属一致）+ 记录家庭一致
 * + 请求用户当前仍属于该家庭。不触碰物理文件；文件完整性与存在性由调用方使用 mediaIntegrity 检查。
 */
export function authorizeMediaAccess(db, params = {}, options = {}) {
  const filename = String(params.filename || '')
  const familyId = normalizePositiveInt(params.familyId)
  const userId = normalizePositiveInt(params.userId)
  const sessionId = normalizeSessionId(params.sessionId)
  if (!verifyMediaSignature({ ...params, filename, familyId, userId, sessionId })) {
    return { ok: false, status: 403, reason: 'media-link-invalid', message: '链接无效或已过期' }
  }

  // 第二十阶段：会话绑定撤销校验。退出登录/会话过期后，旧链接即使签名与 membership 仍有效也立即拒绝。
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const session = getAuthSession(db, sessionId, { userId, now })
  if (!session.ok) {
    if (session.reason === 'revoked') {
      return {
        ok: false,
        status: 401,
        reason: 'media-session-revoked',
        message: '登录会话已退出，媒体链接已失效'
      }
    }
    return {
      ok: false,
      status: 401,
      reason: 'media-session-invalid',
      message: '登录会话无效或已过期，媒体链接已失效'
    }
  }

  const row = queryOne(
    db,
    'SELECT * FROM media_files WHERE filename = ? AND family_id = ?',
    [filename, familyId]
  )
  if (!row) {
    return { ok: false, status: 404, reason: 'media-not-found', message: '文件不存在' }
  }

  const membership = queryOne(
    db,
    'SELECT id FROM family_memberships WHERE user_id = ? AND family_id = ?',
    [userId, familyId]
  )
  if (!membership) {
    return {
      ok: false,
      status: 403,
      reason: 'media-family-membership-required',
      message: '当前账号已不属于该媒体所属家庭，链接已失效'
    }
  }

  return { ok: true, row, familyId, userId, sessionId }
}
