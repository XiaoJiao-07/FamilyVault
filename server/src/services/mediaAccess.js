/**
 * 媒体签名链接与当前家庭归属校验（第六轮 P1）。
 *
 * 旧实现只用 HMAC(filename + expires) 签名，下载路由不校验请求者当前家庭归属，
 * 链接在 TTL 内等同于纯 bearer 凭证。现改为：
 * - 签名绑定 filename + familyId + userId + expires（任一字段被改都会验签失败）；
 * - 下载时还要求数据库 media_files 行归属该 familyId，且该 userId 的当前 membership
 *   仍属于该 familyId（用户切换家庭后旧链接立即失效）；
 * - 链接仍属于 URL 能力凭证（<img>/音频标签无法带 Authorization 头），因此同时保留
 *   短 TTL；不在 URL 中放入完整登录 token。
 */

import crypto from 'crypto'
import { getMediaSecret } from '../config/env.js'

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

function signatureFor(filename, familyId, userId, expires) {
  return crypto
    .createHmac('sha256', getMediaSecret())
    .update(`${filename}:${familyId}:${userId}:${expires}`)
    .digest('base64url')
}

/**
 * 生成绑定家庭与用户的签名媒体路径。
 * 兼容旧调用形式：第二参数传数字时视为 ttl，但缺少 familyId/userId 会抛错（fail-closed）。
 */
export function signMediaPath(filename, options = {}) {
  const opts = typeof options === 'number' ? { ttl: options } : (options || {})
  const familyId = normalizePositiveInt(opts.familyId)
  const userId = normalizePositiveInt(opts.userId)
  if (!filename || familyId === null || userId === null) {
    throw new Error('signMediaPath requires filename, familyId and userId')
  }
  const ttl = Number.isFinite(Number(opts.ttl)) && Number(opts.ttl) > 0
    ? Number(opts.ttl)
    : DEFAULT_SIGN_TTL
  const expires = Date.now() + ttl
  const signature = signatureFor(String(filename), familyId, userId, expires)
  return (
    `/api/upload/${encodeURIComponent(filename)}` +
    `?f=${familyId}&u=${userId}&e=${expires}&s=${signature}`
  )
}

export function verifyMediaSignature({
  filename,
  familyId,
  userId,
  expires,
  signature
} = {}) {
  const f = normalizePositiveInt(familyId)
  const u = normalizePositiveInt(userId)
  const exp = Number(expires)
  if (!filename || f === null || u === null || !Number.isFinite(exp) || !signature) return false
  if (Date.now() > exp) return false
  const expected = signatureFor(String(filename), f, u, exp)
  const actual = Buffer.from(String(signature))
  const expectedBuf = Buffer.from(expected)
  return actual.length === expectedBuf.length && crypto.timingSafeEqual(actual, expectedBuf)
}

/**
 * 授权一次签名媒体读取：验签 + 记录家庭一致 + 请求用户当前仍属于该家庭。
 * 不触碰物理文件；文件完整性与存在性由调用方使用 mediaIntegrity 检查。
 */
export function authorizeMediaAccess(db, params = {}) {
  const filename = String(params.filename || '')
  const familyId = normalizePositiveInt(params.familyId)
  const userId = normalizePositiveInt(params.userId)
  if (!verifyMediaSignature({ ...params, filename, familyId, userId })) {
    return { ok: false, status: 403, reason: 'media-link-invalid', message: '链接无效或已过期' }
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

  return { ok: true, row, familyId, userId }
}
