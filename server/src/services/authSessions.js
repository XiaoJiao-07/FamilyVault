/**
 * 认证会话服务（第二十阶段 P1）：
 *
 * 背景：登录令牌是无状态 JWT（7 天有效），退出登录原本只清理客户端 localStorage。
 * 一旦媒体签名 URL（1 小时有效）泄漏，即使退出登录/切换账号，只要家庭 membership 还在，
 * 旧链接在 TTL 内仍可下载媒体；仅靠 Cache-Control: no-store 只能阻止浏览器缓存复用，
 * 无法阻止持有 URL 的一方直接回源。
 *
 * 设计（会话绑定 + 可撤销）：
 * - 登录/注册时在 auth_sessions 表创建一条会话记录，JWT 只携带随机 sid 声明（不放入 URL）；
 * - 媒体签名除 filename + familyId + userId + expires 外，再绑定 sid；
 * - 媒体 URL 仅携带随机 sid（64 位十六进制），绝不包含完整 JWT 登录令牌；
 * - 数据库中只保存 sha256(sid)，不保存 sid 明文；
 * - 退出登录时撤销当前会话（revoked_at 落库），媒体下载时实时校验会话：
 *   会话被撤销、过期、不存在或与 userId 不匹配 -> 401，旧链接立即失效；
 * - 每个登录会话独立撤销，不影响同一账号的其他设备会话；
 * - 媒体下载仍保留实时 media_files 归属检查与 family_memberships 校验。
 */

import crypto from 'crypto'

export const AUTH_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const SESSION_ID_BYTES = 32

const SESSION_ID_RE = /^[a-f0-9]{64}$/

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

/** 会话标识格式校验：仅接受 64 位小写十六进制随机串（防止 SQL/日志注入与超长参数） */
export function isSessionIdFormat(sid) {
  return typeof sid === 'string' && SESSION_ID_RE.test(sid)
}

/** 数据库存储的会话主键 = sha256(sid)，数据库文件泄露无法直接还原 URL 中的 sid */
export function hashSessionId(sid) {
  if (!isSessionIdFormat(sid)) throw new Error('invalid session id')
  return crypto.createHash('sha256').update(sid).digest('hex')
}

/**
 * 第四十阶段：会话标签（非凭据）：
 * - 仅由 sid 做域分离哈希派生，不能反推 sid，也不能单独用于认证；
 * - 下发给 Cookie 模式客户端用于退出时确认“退出的是发起时的会话”，
 *   避免同浏览器另一标签页已切换账号后，旧标签页的退出请求误撤销新账号 Cookie 会话。
 */
export function deriveSessionTag(sid) {
  if (!isSessionIdFormat(sid)) throw new Error('invalid session id')
  return crypto
    .createHash('sha256')
    .update(`familyvault:session-tag:v1:${sid}`)
    .digest('hex')
    .slice(0, 32)
}

/**
 * 创建登录会话记录（同步写入，不负责落盘）：
 * 调用方必须在 runPersistedMutation / 事务内调用，使会话记录与登录状态一起持久化/回滚。
 */
export function createAuthSession(db, userId, options = {}) {
  const uid = Number(userId)
  if (!Number.isInteger(uid) || uid <= 0) throw new Error('createAuthSession requires a valid userId')
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const ttlMs = Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) > 0
    ? Number(options.ttlMs)
    : AUTH_SESSION_TTL_MS
  const sid = options.sid === undefined
    ? crypto.randomBytes(SESSION_ID_BYTES).toString('hex')
    : String(options.sid)
  if (!isSessionIdFormat(sid)) {
    throw new Error('createAuthSession requires a 64-char lowercase hex session id')
  }
  const idHash = hashSessionId(sid)
  const expiresAt = now + ttlMs
  // 机会式清理过期会话，避免会话表无限增长；不清理未过期/已撤销但未过期的记录
  db.run('DELETE FROM auth_sessions WHERE expires_at <= ?', [now])
  db.run(
    `INSERT INTO auth_sessions (id, user_id, created_at, expires_at)
     VALUES (?, ?, ?, ?)`,
    [idHash, uid, new Date(now).toISOString(), expiresAt]
  )
  return { sid, sessionIdHash: idHash, expiresAt, createdAt: now, userId: uid }
}

/**
 * 实时校验会话是否可用于当前请求/媒体访问：
 * - 格式非法/不存在/用户不匹配 -> { ok:false, reason:'invalid' }
 * - 已撤销 -> { ok:false, reason:'revoked' }
 * - 已过期 -> { ok:false, reason:'expired' }
 */
export function getAuthSession(db, sid, options = {}) {
  if (!isSessionIdFormat(sid)) return { ok: false, reason: 'invalid' }
  const idHash = hashSessionId(sid)
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const row = queryOne(db, 'SELECT * FROM auth_sessions WHERE id = ?', [idHash])
  if (!row) return { ok: false, reason: 'invalid' }
  if (options.userId !== undefined && options.userId !== null) {
    if (Number(row.user_id) !== Number(options.userId)) return { ok: false, reason: 'invalid' }
  }
  if (row.revoked_at) return { ok: false, reason: 'revoked', session: row }
  if (!Number.isFinite(Number(row.expires_at)) || Number(row.expires_at) <= now) {
    return { ok: false, reason: 'expired', session: row }
  }
  return { ok: true, session: row }
}

/**
 * 撤销指定会话（幂等）：
 * 只允许撤销属于该 userId 的会话；返回是否实际从“有效”变为“已撤销”。
 */
export function revokeAuthSession(db, sid, options = {}) {
  if (!isSessionIdFormat(sid)) return false
  const idHash = hashSessionId(sid)
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const reason = String(options.reason || 'logout').slice(0, 64)
  if (options.userId !== undefined && options.userId !== null) {
    db.run(
      `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
       WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      [new Date(now).toISOString(), reason, idHash, Number(options.userId)]
    )
  } else {
    db.run(
      `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
       WHERE id = ? AND revoked_at IS NULL`,
      [new Date(now).toISOString(), reason, idHash]
    )
  }
  const changes = typeof db.getRowsModified === 'function' ? Number(db.getRowsModified()) : 0
  return changes > 0
}

/** 撤销某用户的全部活跃会话（供密码重置/管理员封禁等后续扩展使用） */
export function revokeAllAuthSessions(db, userId, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const reason = String(options.reason || 'revoked').slice(0, 64)
  db.run(
    `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
     WHERE user_id = ? AND revoked_at IS NULL`,
    [new Date(now).toISOString(), reason, Number(userId)]
  )
  return typeof db.getRowsModified === 'function' ? Number(db.getRowsModified()) : 0
}

/**
 * 撤销全部未撤销会话（第二十一阶段：数据库从 .bak 恢复后强制全端重新登录）：
 * - 跨全部用户生效，只更新 revoked_at IS NULL 的记录（幂等）；
 * - 调用方必须通过 runPersistedMutation 等持久化边界落盘，并只在落盘成功后继续启动；
 * - 返回本次实际由“未撤销”变为“已撤销”的行数。
 */
export function revokeAllActiveAuthSessions(db, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const reason = String(options.reason || 'revoked').slice(0, 64)
  db.run(
    `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
     WHERE revoked_at IS NULL`,
    [new Date(now).toISOString(), reason]
  )
  return typeof db.getRowsModified === 'function' ? Number(db.getRowsModified()) : 0
}

/** 清理已过期会话（供启动/维护任务调用），返回删除数量 */
export function pruneExpiredAuthSessions(db, now = Date.now()) {
  db.run('DELETE FROM auth_sessions WHERE expires_at <= ?', [now])
  return typeof db.getRowsModified === 'function' ? Number(db.getRowsModified()) : 0
}
