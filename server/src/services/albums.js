/**
 * 第四十九阶段（R49）：家庭共享相册后端服务。
 *
 * 安全与一致性边界：
 * 1. 家庭归属与角色永远由服务端从当前登录用户的 family_memberships 实时解析，
 *    绝不采信客户端提交的 familyId / uploadedBy / role / createdBy；请求体中的 expectedFamilyId
 *    仅用于一致性校验（与当前 membership 家庭不一致立即拒绝）。
 * 2. 所有相册、相册项、媒体查询都带 family_id 条件：跨家庭访问统一返回 404（不泄露资源是否存在）。
 * 3. 角色映射严格服从现有权限体系：仅 family_memberships.role='owner' 为家庭拥有者；
 *    现有系统不存在家庭级 admin 角色，本阶段不新增/扩大角色体系，其余成员一律按普通成员处理。
 * 4. 复用现有媒体系统：相册只引用 media_files 中同家庭的图片记录，不重复存储原始媒体；
 *    相册/相册项删除均为软删除，绝不删除 media_files 记录或物理文件。
 * 5. 所有写操作通过 runPersistedMutation 持久化边界提交，写盘失败回滚内存并返回 503。
 */

import { runPersistedMutation } from '../models/database.js'
import { signMediaPath, DEFAULT_SIGN_TTL } from './mediaAccess.js'
import { getAuthSession } from './authSessions.js'
import { FAMILY_HOME_COVER_KEY } from './familyData.js'
import { randomUUID } from 'node:crypto'

export const ALBUM_LIMITS = {
  nameMaxLength: 60,
  descriptionMaxLength: 500,
  defaultPageSize: 20,
  maxPageSize: 100,
  maxPage: 100000
}

const PHOTO_SORTS = {
  captured_desc: 'i.captured_at DESC, i.id DESC',
  captured_asc: 'i.captured_at ASC, i.id ASC',
  added_desc: 'i.added_at DESC, i.id DESC',
  added_asc: 'i.added_at ASC, i.id ASC'
}
const DEFAULT_PHOTO_SORT = 'captured_desc'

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

function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql)
  const rows = []
  try {
    stmt.bind(params)
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

function lastInsertRowId(db) {
  const result = db.exec('SELECT last_insert_rowid() AS id')
  return result.length && result[0].values.length ? Number(result[0].values[0][0]) : null
}

function nowIso() {
  return new Date().toISOString()
}

function ok(data, extra = {}) {
  return { ok: true, status: 200, body: { success: true, data, ...extra } }
}

function fail(status, reason, message, extra = {}) {
  return { ok: false, status, body: { success: false, reason, message, ...extra } }
}

function persistenceFailureResult(error, info) {
  return {
    ok: false,
    status: 503,
    body: {
      success: false,
      reason: 'persistence-failed',
      message: '操作失败：数据未能安全落盘，本次修改已回滚，请稍后重试',
      retryable: info.restored === true && info.degraded !== true,
      restored: info.restored === true,
      degraded: info.degraded === true
    }
  }
}

function persist(db, mutate, options = {}) {
  return runPersistedMutation(db, mutate, {
    save: options.save,
    shouldPersist: result => Boolean(result && result.ok === true),
    failureResult: persistenceFailureResult
  })
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 解析严格正整数（数字或纯数字字符串）；拒绝 0、负数、小数、前导零与非数字 */
export function parsePositiveId(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? value : null
  }
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null
  const num = Number(value)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

function parsePaginationValue(raw, fallback, max) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: fallback }
  let num
  if (typeof raw === 'number') {
    num = raw
  } else if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw)) {
    num = Number(raw)
  } else {
    return { ok: false }
  }
  if (!Number.isInteger(num) || num <= 0 || num > max) return { ok: false }
  return { ok: true, value: num }
}

/** 解析并校验分页参数：非法值明确 400，不静默截断或回退默认值 */
export function parsePagination(pageRaw, pageSizeRaw) {
  const page = parsePaginationValue(pageRaw, 1, ALBUM_LIMITS.maxPage)
  const pageSize = parsePaginationValue(pageSizeRaw, ALBUM_LIMITS.defaultPageSize, ALBUM_LIMITS.maxPageSize)
  if (!page.ok || !pageSize.ok) {
    return {
      ok: false,
      result: fail(400, 'invalid-pagination', `分页参数无效：page 必须为 1-${ALBUM_LIMITS.maxPage} 的整数，pageSize 必须为 1-${ALBUM_LIMITS.maxPageSize} 的整数`)
    }
  }
  return { ok: true, page: page.value, pageSize: pageSize.value }
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value)
}

function normalizeAlbumName(raw) {
  if (typeof raw !== 'string') return { ok: false }
  const value = raw.trim()
  if (!value || value.length > ALBUM_LIMITS.nameMaxLength || hasControlChars(value)) return { ok: false }
  return { ok: true, value }
}

function normalizeAlbumDescription(raw) {
  if (raw === undefined) return { ok: true, provided: false, value: null }
  if (raw === null) return { ok: true, provided: true, value: null }
  if (typeof raw !== 'string' || raw.includes('\u0000')) return { ok: false }
  const value = raw.trim()
  if (value.length > ALBUM_LIMITS.descriptionMaxLength) return { ok: false }
  return { ok: true, provided: true, value: value === '' ? null : value }
}

function normalizeCapturedAt(raw) {
  if (raw === undefined || raw === null) return { ok: true, provided: false, value: null }
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false }
  const time = Date.parse(raw)
  if (!Number.isFinite(time)) return { ok: false }
  // 允许历史老照片（1900 年以后）与当前时间，拒绝明显未来日期（> 24h）
  if (time < Date.parse('1900-01-01T00:00:00.000Z') || time > Date.now() + 24 * 60 * 60 * 1000) return { ok: false }
  return { ok: true, provided: true, value: new Date(time).toISOString() }
}

function mediaCreatedAtToIso(value) {
  const raw = String(value || '').trim()
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) return `${raw.replace(' ', 'T')}Z`
  const time = Date.parse(raw)
  return Number.isFinite(time) ? new Date(time).toISOString() : nowIso()
}

function resolveMembership(db, userId) {
  const uid = parsePositiveId(userId)
  if (!uid) return null
  const row = queryOne(
    db,
    'SELECT user_id, family_id, role FROM family_memberships WHERE user_id = ?',
    [uid]
  )
  if (!row) return null
  const familyId = parsePositiveId(Number(row.family_id))
  if (!familyId) return null
  return {
    userId: uid,
    familyId,
    role: row.role === 'owner' ? 'owner' : 'member'
  }
}

function membershipRequired() {
  return fail(403, 'family-membership-required', '当前账号未归属任何家庭，无法访问家庭共享相册')
}

function checkExpectedFamily(payload, membership) {
  if (!isPlainObject(payload)) return null
  const expected = payload.expectedFamilyId
  if (expected === undefined || expected === null || expected === '') return null
  if (String(expected) !== String(membership.familyId)) {
    return fail(409, 'family-scope-mismatch', '请求声明的家庭与当前账号所属家庭不一致，已拒绝操作', {
      conflict: true,
      reason: 'family-scope-mismatch'
    })
  }
  return null
}

function isOwner(membership) {
  return membership.role === 'owner'
}

function signedMediaUrl(ctx, filename, familyId) {
  if (!filename || !ctx || !ctx.sessionId) return null
  try {
    return signMediaPath(filename, {
      familyId,
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      ttl: DEFAULT_SIGN_TTL
    })
  } catch {
    return null
  }
}

const ALBUM_SELECT_SQL = `
  SELECT a.*,
         u.username AS creator_username,
         u.display_name AS creator_display_name,
         m.filename AS cover_filename,
         m.mime_type AS cover_mime_type,
         m.size AS cover_size,
         m.sha256 AS cover_sha256,
         (SELECT COUNT(*) FROM family_album_items i
           WHERE i.album_id = a.id AND i.family_id = a.family_id AND i.deleted_at IS NULL) AS active_item_count
  FROM family_albums a
  JOIN users u ON u.id = a.created_by
  LEFT JOIN media_files m ON m.id = a.cover_media_id AND m.family_id = a.family_id
`

function loadAlbumRow(db, familyId, albumId) {
  return queryOne(db, `${ALBUM_SELECT_SQL} WHERE a.id = ? AND a.family_id = ?`, [albumId, familyId])
}

function loadActiveAlbum(db, familyId, albumId) {
  const row = loadAlbumRow(db, familyId, albumId)
  if (!row) return { error: fail(404, 'album-not-found', '相册不存在') }
  if (row.deleted_at) return { error: fail(404, 'album-deleted', '相册已删除，可在回收站中恢复') }
  return { album: row }
}

function serializeAlbum(row, ctx) {
  const familyId = Number(row.family_id)
  const hasCover = Boolean(row.cover_media_id) && Boolean(row.cover_filename)
  return {
    id: Number(row.id),
    familyId,
    name: row.name,
    description: row.description || '',
    cover: hasCover
      ? {
          mediaId: Number(row.cover_media_id),
          filename: row.cover_filename,
          mimeType: row.cover_mime_type || null,
          size: row.cover_size === null || row.cover_size === undefined ? null : Number(row.cover_size),
          sha256: row.cover_sha256 || null,
          url: signedMediaUrl(ctx, row.cover_filename, familyId)
        }
      : null,
    createdBy: {
      id: Number(row.created_by),
      username: row.creator_username || '',
      displayName: row.creator_display_name || row.creator_username || ''
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at || null,
    version: Number(row.version),
    itemCount: Number(row.active_item_count || 0)
  }
}

const ITEM_SELECT_SQL = `
  SELECT i.*,
         m.filename AS media_filename,
         m.original_name AS media_original_name,
         m.mime_type AS media_mime_type,
         m.size AS media_size,
         m.sha256 AS media_sha256,
         m.kind AS media_kind,
         m.created_at AS media_created_at,
         u.username AS uploader_username,
         u.display_name AS uploader_display_name
  FROM family_album_items i
  JOIN media_files m ON m.id = i.media_id AND m.family_id = i.family_id
  JOIN users u ON u.id = i.uploaded_by
`

function serializeItem(row, ctx) {
  const familyId = Number(row.family_id)
  return {
    id: Number(row.id),
    familyId,
    albumId: Number(row.album_id),
    mediaId: Number(row.media_id),
    capturedAt: row.captured_at || null,
    addedAt: row.added_at,
    sortOrder: Number(row.sort_order || 0),
    deletedAt: row.deleted_at || null,
    version: Number(row.version),
    uploadedBy: {
      id: Number(row.uploaded_by),
      username: row.uploader_username || '',
      displayName: row.uploader_display_name || row.uploader_username || ''
    },
    media: {
      id: Number(row.media_id),
      filename: row.media_filename,
      originalName: row.media_original_name || '',
      mimeType: row.media_mime_type || '',
      size: row.media_size === null || row.media_size === undefined ? null : Number(row.media_size),
      sha256: row.media_sha256 || null,
      kind: row.media_kind || 'image',
      createdAt: row.media_created_at || null,
      url: signedMediaUrl(ctx, row.media_filename, familyId)
    }
  }
}

function loadItemRow(db, familyId, albumId, itemId) {
  return queryOne(
    db,
    `${ITEM_SELECT_SQL} WHERE i.id = ? AND i.album_id = ? AND i.family_id = ?`,
    [itemId, albumId, familyId]
  )
}

function albumVersionConflict(album, message = '相册已被其他成员更新，请刷新后重试') {
  return fail(409, 'version-conflict', message, {
    conflict: true,
    currentVersion: Number(album.version),
    updatedAt: album.updated_at
  })
}

function checkBaseVersion(album, raw, { required }) {
  if (raw === undefined || raw === null || raw === '') {
    return required
      ? fail(409, 'missing-base-version', '请求缺少 baseVersion，请先获取最新相册版本后再修改', {
          conflict: true,
          currentVersion: Number(album.version)
        })
      : null
  }
  const version = parsePositiveId(raw)
  if (version === null) {
    return fail(400, 'invalid-base-version', 'baseVersion 必须为正整数')
  }
  if (version !== Number(album.version)) return albumVersionConflict(album)
  return null
}

function bumpAlbum(db, albumId, familyId, { coverMediaId, hasCoverChange = false, at = nowIso() } = {}) {
  if (hasCoverChange) {
    db.run(
      `UPDATE family_albums SET cover_media_id = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND family_id = ?`,
      [coverMediaId, at, albumId, familyId]
    )
  } else {
    db.run(
      `UPDATE family_albums SET version = version + 1, updated_at = ? WHERE id = ? AND family_id = ?`,
      [at, albumId, familyId]
    )
  }
}

/** 获取当前家庭共享相册列表（分页，排除已删除相册） */
export function listAlbums(db, params = {}) {
  const membership = resolveMembership(db, params.userId)
  if (!membership) return membershipRequired()
  const scopeError = checkExpectedFamily(params, membership)
  if (scopeError) return scopeError
  const paging = parsePagination(params.page, params.pageSize)
  if (!paging.ok) return paging.result

  const { page, pageSize } = paging
  const totalRow = queryOne(
    db,
    'SELECT COUNT(*) AS c FROM family_albums WHERE family_id = ? AND deleted_at IS NULL',
    [membership.familyId]
  )
  const rows = queryAll(
    db,
    `${ALBUM_SELECT_SQL}
     WHERE a.family_id = ? AND a.deleted_at IS NULL
     ORDER BY a.updated_at DESC, a.id DESC
     LIMIT ? OFFSET ?`,
    [membership.familyId, pageSize, (page - 1) * pageSize]
  )
  const ctx = { userId: membership.userId, sessionId: params.sessionId }
  return ok(
    rows.map(row => serializeAlbum(row, ctx)),
    {
      familyId: membership.familyId,
      pagination: { page, pageSize, total: Number(totalRow?.c || 0) }
    }
  )
}

/** 创建家庭共享相册（任意家庭成员；created_by 由服务端写入当前登录用户） */
export function createAlbumPersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    const scopeError = checkExpectedFamily(params, membership)
    if (scopeError) return scopeError

    const name = normalizeAlbumName(params.name)
    if (!name.ok) {
      return fail(400, 'invalid-album-name', `相册名称不能为空、不能包含控制字符，且不超过 ${ALBUM_LIMITS.nameMaxLength} 个字符`)
    }
    const description = normalizeAlbumDescription(params.description)
    if (!description.ok) {
      return fail(400, 'invalid-album-description', `相册描述必须为字符串且不超过 ${ALBUM_LIMITS.descriptionMaxLength} 个字符`)
    }

    const now = nowIso()
    db.run(
      `INSERT INTO family_albums
         (family_id, name, description, cover_media_id, created_by, created_at, updated_at, version)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 1)`,
      [membership.familyId, name.value, description.value, membership.userId, now, now]
    )
    const albumId = lastInsertRowId(db)
    const row = loadAlbumRow(db, membership.familyId, albumId)
    const ctx = { userId: membership.userId, sessionId: params.sessionId }
    return ok(serializeAlbum(row, ctx))
  }, options)
}

/** 获取相册详情（当前家庭成员；跨家庭与不存在统一 404） */
export function getAlbum(db, params = {}) {
  const membership = resolveMembership(db, params.userId)
  if (!membership) return membershipRequired()
  const albumId = parsePositiveId(params.albumId)
  if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')
  const loaded = loadActiveAlbum(db, membership.familyId, albumId)
  if (loaded.error) return loaded.error
  const ctx = { userId: membership.userId, sessionId: params.sessionId }
  return ok(serializeAlbum(loaded.album, ctx), { familyId: membership.familyId })
}

function assertAlbumManager(membership, album) {
  if (isOwner(membership)) return null
  if (Number(album.created_by) !== membership.userId) {
    return fail(403, 'album-manage-forbidden', '只有相册创建者或家庭拥有者可以修改该相册')
  }
  return null
}

/** 修改相册名称/描述（创建者或 owner；必须携带 baseVersion 乐观锁） */
export function updateAlbumPersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    const scopeError = checkExpectedFamily(params, membership)
    if (scopeError) return scopeError
    const albumId = parsePositiveId(params.albumId)
    if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')

    const loaded = loadActiveAlbum(db, membership.familyId, albumId)
    if (loaded.error) return loaded.error
    const album = loaded.album
    const forbidden = assertAlbumManager(membership, album)
    if (forbidden) return forbidden

    const hasName = Object.prototype.hasOwnProperty.call(params, 'name') && params.name !== undefined
    const hasDescription = Object.prototype.hasOwnProperty.call(params, 'description') && params.description !== undefined
    if (!hasName && !hasDescription) {
      return fail(400, 'empty-update', '未提供可修改字段（name / description）')
    }
    const conflict = checkBaseVersion(album, params.baseVersion, { required: true })
    if (conflict) return conflict

    let nextName = album.name
    if (hasName) {
      const name = normalizeAlbumName(params.name)
      if (!name.ok) {
        return fail(400, 'invalid-album-name', `相册名称不能为空、不能包含控制字符，且不超过 ${ALBUM_LIMITS.nameMaxLength} 个字符`)
      }
      nextName = name.value
    }
    let nextDescription = album.description
    if (hasDescription) {
      const description = normalizeAlbumDescription(params.description)
      if (!description.ok) {
        return fail(400, 'invalid-album-description', `相册描述必须为字符串且不超过 ${ALBUM_LIMITS.descriptionMaxLength} 个字符`)
      }
      nextDescription = description.value
    }

    const now = nowIso()
    db.run(
      `UPDATE family_albums
       SET name = ?, description = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND family_id = ? AND deleted_at IS NULL`,
      [nextName, nextDescription, now, albumId, membership.familyId]
    )
    const row = loadAlbumRow(db, membership.familyId, albumId)
    const ctx = { userId: membership.userId, sessionId: params.sessionId }
    return ok(serializeAlbum(row, ctx))
  }, options)
}

/** 删除相册（仅家庭 owner；软删除，不触碰相册项与媒体文件） */
export function deleteAlbumPersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    const scopeError = checkExpectedFamily(params, membership)
    if (scopeError) return scopeError
    const albumId = parsePositiveId(params.albumId)
    if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')

    const loaded = loadActiveAlbum(db, membership.familyId, albumId)
    if (loaded.error) return loaded.error
    const album = loaded.album
    if (!isOwner(membership)) {
      return fail(403, 'album-delete-forbidden', '只有家庭拥有者可以删除共享相册（普通成员不得通过删除相册绕过照片管理权限）')
    }
    const conflict = checkBaseVersion(album, params.baseVersion, { required: false })
    if (conflict) return conflict

    const now = nowIso()
    db.run(
      `UPDATE family_albums
       SET deleted_at = ?, deleted_by = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND family_id = ? AND deleted_at IS NULL`,
      [now, membership.userId, now, albumId, membership.familyId]
    )
    const row = loadAlbumRow(db, membership.familyId, albumId)
    const ctx = { userId: membership.userId, sessionId: params.sessionId }
    return ok(serializeAlbum(row, ctx))
  }, options)
}

/** 恢复已删除相册（仅家庭 owner；重新校验当前 membership 与家庭归属） */
export function restoreAlbumPersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    const scopeError = checkExpectedFamily(params, membership)
    if (scopeError) return scopeError
    const albumId = parsePositiveId(params.albumId)
    if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')
    // 先按当前家庭作用域定位相册：跨家庭一律 404，不泄露资源存在性；命中后再判定角色
    const row = loadAlbumRow(db, membership.familyId, albumId)
    if (!row) return fail(404, 'album-not-found', '相册不存在')
    if (!isOwner(membership)) {
      return fail(403, 'album-restore-forbidden', '只有家庭拥有者可以恢复共享相册')
    }
    if (!row.deleted_at) return fail(409, 'album-not-deleted', '相册未被删除，无需恢复')

    const now = nowIso()
    db.run(
      `UPDATE family_albums
       SET deleted_at = NULL, deleted_by = NULL, version = version + 1, updated_at = ?
       WHERE id = ? AND family_id = ? AND deleted_at IS NOT NULL`,
      [now, albumId, membership.familyId]
    )
    const restored = loadAlbumRow(db, membership.familyId, albumId)
    const ctx = { userId: membership.userId, sessionId: params.sessionId }
    return ok(serializeAlbum(restored, ctx))
  }, options)
}

/** 获取相册照片列表（分页 + 拍摄/添加时间排序） */
export function listAlbumPhotos(db, params = {}) {
  const membership = resolveMembership(db, params.userId)
  if (!membership) return membershipRequired()
  const scopeError = checkExpectedFamily(params, membership)
  if (scopeError) return scopeError
  const albumId = parsePositiveId(params.albumId)
  if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')

  const loaded = loadActiveAlbum(db, membership.familyId, albumId)
  if (loaded.error) return loaded.error

  const paging = parsePagination(params.page, params.pageSize)
  if (!paging.ok) return paging.result
  const { page, pageSize } = paging

  const sortKey = params.sort === undefined || params.sort === null || params.sort === ''
    ? DEFAULT_PHOTO_SORT
    : String(params.sort)
  const orderBy = PHOTO_SORTS[sortKey]
  if (!orderBy) {
    return fail(400, 'invalid-sort', `排序参数无效，仅支持：${Object.keys(PHOTO_SORTS).join(', ')}`)
  }

  const totalRow = queryOne(
    db,
    `SELECT COUNT(*) AS c FROM family_album_items
     WHERE album_id = ? AND family_id = ? AND deleted_at IS NULL`,
    [albumId, membership.familyId]
  )
  const rows = queryAll(
    db,
    `${ITEM_SELECT_SQL}
     WHERE i.album_id = ? AND i.family_id = ? AND i.deleted_at IS NULL
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`,
    [albumId, membership.familyId, pageSize, (page - 1) * pageSize]
  )
  const ctx = { userId: membership.userId, sessionId: params.sessionId }
  return ok(
    rows.map(row => serializeItem(row, ctx)),
    {
      familyId: membership.familyId,
      albumId,
      sort: sortKey,
      pagination: { page, pageSize, total: Number(totalRow?.c || 0) }
    }
  )
}

/* ==========================================================================
   R51.1：家庭级「全部照片」统一分页查询
   --------------------------------------------------------------------------
   背景：客户端「全部照片」原先需要按相册逐个拉取（每相册只取第一页），
   相册数多时既产生无上限并发请求，也只能看到每个相册的前 100 张。

   语义（全部带 family_id 约束，跨家庭不可见）：
   - 只统计：未删除相册（a.deleted_at IS NULL）+ 未移除关联（i.deleted_at IS NULL）；
   - 以媒体（media_id）去重：同一照片关联多个相册时只返回一条，并在 albums[] 中
     保留全部实际相册关联（itemId / albumId / albumName / addedAt / uploadedBy）；
   - 分页：page / pageSize 复用 parsePagination（1–100，非法值 400，不静默截断）；
   - 排序白名单：added_desc（最近添加优先）/ added_asc（最早添加优先），
     同一媒体取 MAX(added_at)，并以 media_id 作确定性次级排序，翻页稳定不重不漏；
   - 只返回短时签名 URL，不返回物理路径，不读取媒体文件本体。
   ========================================================================== */

const FAMILY_PHOTO_SORTS = {
  added_desc: 'last_added_at DESC, media_id DESC',
  added_asc: 'first_added_at ASC, media_id ASC'
}
const DEFAULT_FAMILY_PHOTO_SORT = 'added_desc'

const FAMILY_PHOTO_GROUPS_SQL = `
  SELECT m.id AS media_id,
         MAX(i.added_at) AS last_added_at,
         MIN(i.added_at) AS first_added_at,
         COUNT(*) AS association_count
  FROM family_album_items i
  JOIN family_albums a ON a.id = i.album_id AND a.family_id = i.family_id AND a.deleted_at IS NULL
  JOIN media_files m ON m.id = i.media_id AND m.family_id = i.family_id
  WHERE i.family_id = ? AND i.deleted_at IS NULL
  GROUP BY m.id
`

const FAMILY_PHOTO_ITEMS_SQL = `${ITEM_SELECT_SQL.replace('SELECT i.*,', 'SELECT i.*, a.name AS album_name,')}
  JOIN family_albums a ON a.id = i.album_id AND a.family_id = i.family_id AND a.deleted_at IS NULL
  WHERE i.family_id = ? AND i.deleted_at IS NULL AND i.media_id IN
`

// Personal favorites are stored in the existing private user_data namespace.
// The family prefix prevents reuse after a membership change; no shared
// family_data write or new schema version is needed.
const favoritePrefix = familyId => 'yingqin.album.favorite:' + familyId + ':'
const favoriteKey = (familyId, mediaId) => favoritePrefix(familyId) + mediaId

export function setPhotoFavoritePersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    if (!getAuthSession(db, params.sessionId, {userId:membership.userId}).ok) return fail(401,'unauthorized','登录已失效')
    if (parsePositiveId(params.expectedFamilyId) !== membership.familyId) return fail(409,'family-scope-mismatch','当前家庭已切换，请刷新')
    const mediaId = parsePositiveId(params.mediaId)
    if (!mediaId || typeof params.favorite !== 'boolean') return fail(400,'invalid-favorite','照片标识或收藏状态无效')
    const visible = queryOne(db, `SELECT i.id FROM family_album_items i
      JOIN family_albums a ON a.id=i.album_id AND a.family_id=i.family_id AND a.deleted_at IS NULL
      JOIN media_files m ON m.id=i.media_id AND m.family_id=i.family_id
      WHERE i.family_id=? AND i.media_id=? AND i.deleted_at IS NULL AND m.kind='image' LIMIT 1`,[membership.familyId,mediaId])
    if (!visible) return fail(404,'media-not-found','照片不存在')
    const key = favoriteKey(membership.familyId,mediaId)
    if (params.favorite) db.run(`INSERT INTO user_data(user_id,data_key,value,synced_at)
      VALUES(?,?, 'true',?) ON CONFLICT(user_id,data_key) DO UPDATE SET value='true',synced_at=excluded.synced_at`,[membership.userId,key,nowIso()])
    else db.run('DELETE FROM user_data WHERE user_id=? AND data_key=?',[membership.userId,key])
    return ok({familyId:membership.familyId,mediaId,favorite:params.favorite})
  },options)
}

/** 家庭级全部照片（跨相册分页、按媒体去重、保留相册关联） */
export function listFamilyPhotos(db, params = {}) {
  const membership = resolveMembership(db, params.userId)
  if (!membership) return membershipRequired()
  const scopeError = checkExpectedFamily(params, membership)
  if (scopeError) return scopeError
  const paging = parsePagination(params.page, params.pageSize)
  if (!paging.ok) return paging.result
  const { page, pageSize } = paging

  const sortKey = params.sort === undefined || params.sort === null || params.sort === ''
    ? DEFAULT_FAMILY_PHOTO_SORT
    : String(params.sort)
  const orderBy = FAMILY_PHOTO_SORTS[sortKey]
  if (!orderBy) {
    return fail(400, 'invalid-sort', `排序参数无效，仅支持：${Object.keys(FAMILY_PHOTO_SORTS).join(', ')}`)
  }

  if (params.favoriteOnly !== undefined && params.favoriteOnly !== '1' && params.favoriteOnly !== '0') {
    return fail(400,'invalid-favorite-filter','收藏筛选参数无效')
  }
  const favoriteOnly = params.favoriteOnly === '1'
  const prefix = favoritePrefix(membership.familyId)
  const filter = favoriteOnly ? " AND EXISTS (SELECT 1 FROM user_data f WHERE f.user_id=? AND f.data_key=(? || i.media_id) AND f.value='true')" : ''
  const args = favoriteOnly ? [membership.familyId,membership.userId,prefix] : [membership.familyId]
  const totalRow = queryOne(
    db,
    `SELECT COUNT(DISTINCT i.media_id) AS c
     FROM family_album_items i
     JOIN family_albums a ON a.id = i.album_id AND a.family_id = i.family_id AND a.deleted_at IS NULL
     WHERE i.family_id = ? AND i.deleted_at IS NULL${filter}`,
    args
  )
  const groupRows = queryAll(
    db,
    `${FAMILY_PHOTO_GROUPS_SQL.replace('GROUP BY m.id',filter+' GROUP BY m.id')}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize]
  )
  const mediaIds = groupRows.map(row => Number(row.media_id))
  const ctx = { userId: membership.userId, sessionId: params.sessionId }

  const associationsByMedia = new Map()
  if (mediaIds.length) {
    const placeholders = mediaIds.map(() => '?').join(', ')
    const itemRows = queryAll(
      db,
      `${FAMILY_PHOTO_ITEMS_SQL} (${placeholders})
       ORDER BY i.added_at DESC, i.id DESC`,
      [membership.familyId, ...mediaIds]
    )
    for (const row of itemRows) {
      const key = Number(row.media_id)
      const list = associationsByMedia.get(key) || []
      const serialized = { ...serializeItem(row, ctx), albumName: row.album_name || '' }
      list.push(serialized)
      associationsByMedia.set(key, list)
    }
  }

  const photos = []
  for (const group of groupRows) {
    const mediaId = Number(group.media_id)
    const links = associationsByMedia.get(mediaId) || []
    if (!links.length) continue
    const primary = links[0]
    photos.push({
      ...primary,
      favorite: Boolean(queryOne(db,"SELECT id FROM user_data WHERE user_id=? AND data_key=? AND value='true'",[membership.userId,favoriteKey(membership.familyId,mediaId)])),
      albumName: primary.albumName,
      lastAddedAt: group.last_added_at,
      firstAddedAt: group.first_added_at,
      albumCount: links.length,
      albums: links.map(link => ({
        itemId: link.id,
        albumId: link.albumId,
        albumName: link.albumName,
        addedAt: link.addedAt,
        capturedAt: link.capturedAt,
        uploadedBy: link.uploadedBy
      }))
    })
  }

  return ok(photos, {
    familyId: membership.familyId,
    sort: sortKey,
    dedupe: 'media',
    pagination: { page, pageSize, total: Number(totalRow?.c || 0) }
  })
}

function validateMediaId(raw) {
  // 接受正整数或纯数字字符串；拒绝 0、负数、小数与其他类型
  const num = parsePositiveId(raw)
  return num
}

/** 添加已有同家庭媒体到相册（去重：活跃重复 409；软删除记录恢复复用） */
export function addAlbumPhotoPersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    const scopeError = checkExpectedFamily(params, membership)
    if (scopeError) return scopeError
    const albumId = parsePositiveId(params.albumId)
    if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')

    const loaded = loadActiveAlbum(db, membership.familyId, albumId)
    if (loaded.error) return loaded.error

    const mediaId = validateMediaId(params.mediaId)
    if (mediaId === null) return fail(400, 'invalid-media-id', 'mediaId 必须为正整数')
    const captured = normalizeCapturedAt(params.capturedAt)
    if (!captured.ok) return fail(400, 'invalid-captured-at', 'capturedAt 必须为有效日期时间字符串')

    const media = queryOne(
      db,
      'SELECT * FROM media_files WHERE id = ? AND family_id = ?',
      [mediaId, membership.familyId]
    )
    if (!media) return fail(404, 'media-not-found', '媒体文件不存在')
    if (media.kind !== 'image') return fail(400, 'media-not-image', '只有图片可以添加到共享相册')

    const existing = queryOne(
      db,
      'SELECT * FROM family_album_items WHERE album_id = ? AND family_id = ? AND media_id = ?',
      [albumId, membership.familyId, mediaId]
    )
    const now = nowIso()
    const ctx = { userId: membership.userId, sessionId: params.sessionId }

    if (existing && !existing.deleted_at) {
      return fail(409, 'album-item-duplicate', '该照片已在本相册中', {
        itemId: Number(existing.id),
        albumId,
        mediaId
      })
    }

    if (existing && existing.deleted_at) {
      const nextCaptured = captured.provided ? captured.value : existing.captured_at
      db.run(
        `UPDATE family_album_items
         SET deleted_at = NULL, deleted_by = NULL, captured_at = ?,
             version = version + 1, added_at = added_at
         WHERE id = ? AND family_id = ? AND album_id = ?`,
        [nextCaptured, existing.id, membership.familyId, albumId]
      )
      bumpAlbum(db, albumId, membership.familyId, { at: now })
      const row = loadItemRow(db, membership.familyId, albumId, existing.id)
      return ok(serializeItem(row, ctx), { restored: true })
    }

    const nextSortRow = queryOne(
      db,
      'SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM family_album_items WHERE album_id = ? AND family_id = ?',
      [albumId, membership.familyId]
    )
    const nextSort = Number(nextSortRow?.max_order || 0) + 1
    const capturedAt = captured.provided ? captured.value : mediaCreatedAtToIso(media.created_at)
    db.run(
      `INSERT INTO family_album_items
         (family_id, album_id, media_id, uploaded_by, captured_at, added_at, sort_order, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [membership.familyId, albumId, mediaId, membership.userId, capturedAt, now, nextSort]
    )
    const itemId = lastInsertRowId(db)
    bumpAlbum(db, albumId, membership.familyId, { at: now })
    const row = loadItemRow(db, membership.familyId, albumId, itemId)
    return ok(serializeItem(row, ctx), { restored: false })
  }, options)
}

/** 移除相册照片（owner 可移除任意；普通成员仅可移除自己贡献的照片；软删除并清理封面） */
export function removeAlbumPhotoPersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    const scopeError = checkExpectedFamily(params, membership)
    if (scopeError) return scopeError
    const albumId = parsePositiveId(params.albumId)
    if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')
    const itemId = parsePositiveId(params.itemId)
    if (!itemId) return fail(400, 'invalid-item-id', '相册照片 ID 无效')

    const loaded = loadActiveAlbum(db, membership.familyId, albumId)
    if (loaded.error) return loaded.error
    const album = loaded.album

    const item = loadItemRow(db, membership.familyId, albumId, itemId)
    if (!item || item.deleted_at) return fail(404, 'album-item-not-found', '相册照片不存在')
    if (!isOwner(membership) && Number(item.uploaded_by) !== membership.userId) {
      return fail(403, 'album-item-forbidden', '只能移除自己贡献的照片')
    }
    const conflict = checkBaseVersion(album, params.baseVersion, { required: false })
    if (conflict) return conflict

    const now = nowIso()
    db.run(
      `UPDATE family_album_items
       SET deleted_at = ?, deleted_by = ?, version = version + 1
       WHERE id = ? AND family_id = ? AND album_id = ? AND deleted_at IS NULL`,
      [now, membership.userId, itemId, membership.familyId, albumId]
    )
    const coverCleared = Number(album.cover_media_id) === Number(item.media_id)
    bumpAlbum(db, albumId, membership.familyId, {
      at: now,
      hasCoverChange: coverCleared,
      coverMediaId: coverCleared ? null : album.cover_media_id
    })
    const updatedAlbum = loadAlbumRow(db, membership.familyId, albumId)
    const ctx = { userId: membership.userId, sessionId: params.sessionId }
    return ok(serializeItem({ ...item, deleted_at: now, deleted_by: membership.userId, version: Number(item.version) + 1 }, ctx), {
      coverCleared,
      album: serializeAlbum(updatedAlbum, ctx)
    })
  }, options)
}

/** 恢复已移除的相册照片（owner 可恢复任意；普通成员仅可恢复自己贡献的照片） */
export function restoreAlbumPhotoPersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    const scopeError = checkExpectedFamily(params, membership)
    if (scopeError) return scopeError
    const albumId = parsePositiveId(params.albumId)
    if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')
    const itemId = parsePositiveId(params.itemId)
    if (!itemId) return fail(400, 'invalid-item-id', '相册照片 ID 无效')

    const loaded = loadActiveAlbum(db, membership.familyId, albumId)
    if (loaded.error) return loaded.error

    const item = loadItemRow(db, membership.familyId, albumId, itemId)
    if (!item) return fail(404, 'album-item-not-found', '相册照片不存在')
    if (!item.deleted_at) return fail(409, 'album-item-not-deleted', '照片未被移除，无需恢复')
    if (!isOwner(membership) && Number(item.uploaded_by) !== membership.userId) {
      return fail(403, 'album-item-forbidden', '只能恢复自己贡献的照片')
    }

    const now = nowIso()
    db.run(
      `UPDATE family_album_items
       SET deleted_at = NULL, deleted_by = NULL, version = version + 1
       WHERE id = ? AND family_id = ? AND album_id = ? AND deleted_at IS NOT NULL`,
      [itemId, membership.familyId, albumId]
    )
    bumpAlbum(db, albumId, membership.familyId, { at: now })
    const row = loadItemRow(db, membership.familyId, albumId, itemId)
    const ctx = { userId: membership.userId, sessionId: params.sessionId }
    return ok(serializeItem(row, ctx))
  }, options)
}

/** 设置/清空相册封面（创建者或 owner；封面必须是本相册中未移除的照片） */
export function setAlbumCoverPersisted(db, params = {}, options = {}) {
  return persist(db, () => {
    const membership = resolveMembership(db, params.userId)
    if (!membership) return membershipRequired()
    const scopeError = checkExpectedFamily(params, membership)
    if (scopeError) return scopeError
    const albumId = parsePositiveId(params.albumId)
    if (!albumId) return fail(400, 'invalid-album-id', '相册 ID 无效')

    const loaded = loadActiveAlbum(db, membership.familyId, albumId)
    if (loaded.error) return loaded.error
    const album = loaded.album
    const forbidden = assertAlbumManager(membership, album)
    if (forbidden) return forbidden
    const conflict = checkBaseVersion(album, params.baseVersion, { required: true })
    if (conflict) return conflict

    if (!Object.prototype.hasOwnProperty.call(params, 'mediaId')) {
      return fail(400, 'invalid-media-id', '请求缺少 mediaId（清空封面请显式传 null）')
    }
    let nextCoverId = null
    if (params.mediaId !== null) {
      const mediaId = validateMediaId(params.mediaId)
      if (mediaId === null) return fail(400, 'invalid-media-id', 'mediaId 必须为正整数或 null')
      const item = queryOne(
        db,
        `SELECT i.id FROM family_album_items i
         JOIN media_files m ON m.id = i.media_id AND m.family_id = i.family_id
         WHERE i.album_id = ? AND i.family_id = ? AND i.media_id = ?
           AND i.deleted_at IS NULL AND m.kind = 'image'`,
        [albumId, membership.familyId, mediaId]
      )
      if (!item) {
        return fail(404, 'album-item-not-found', '封面照片必须是本相册中未被移除的照片')
      }
      nextCoverId = mediaId
    }

    const currentCover = album.cover_media_id === null || album.cover_media_id === undefined
      ? null
      : Number(album.cover_media_id)
    const ctx = { userId: membership.userId, sessionId: params.sessionId }
    if (currentCover === nextCoverId) {
      return ok(serializeAlbum(album, ctx))
    }

    const now = nowIso()
    db.run(
      `UPDATE family_albums
       SET cover_media_id = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND family_id = ? AND deleted_at IS NULL`,
      [nextCoverId, now, albumId, membership.familyId]
    )
    const row = loadAlbumRow(db, membership.familyId, albumId)
    return ok(serializeAlbum(row, ctx))
  }, options)
}

// Home cover is independent of every album cover, and the original is never cropped on disk.
function visibleCoverMedia(db,familyId,mediaId) {
  return queryOne(db,`SELECT m.* FROM media_files m WHERE m.family_id=? AND m.id=? AND m.kind='image'
    AND EXISTS (SELECT 1 FROM family_album_items i
      JOIN family_albums a ON a.id=i.album_id AND a.family_id=i.family_id AND a.deleted_at IS NULL
      WHERE i.family_id=m.family_id AND i.media_id=m.id AND i.deleted_at IS NULL)`,[familyId,mediaId])
}
function homeCoverRecord(db,familyId) {
  return queryOne(db,'SELECT value,version FROM family_data WHERE family_id=? AND data_key=?',[familyId,FAMILY_HOME_COVER_KEY])
}
function serializeHomeCover(db,membership,sessionId,record) {
  let value=null
  try{value=JSON.parse(record?.value||'null')}catch{}
  const mediaId=parsePositiveId(value?.mediaId)
  const position=Number.isInteger(value?.position)&&value.position>=0&&value.position<=100?value.position:50
  const row=mediaId?visibleCoverMedia(db,membership.familyId,mediaId):null
  const url=row?signedMediaUrl({userId:membership.userId,sessionId},row.filename,membership.familyId):null
  return {
    familyId:membership.familyId,version:record?.version??null,position,
    cover:row&&url?{mediaId:Number(row.id),title:row.original_name||'家庭封面',url,createdAt:row.created_at}:null
  }
}
export function getFamilyHomeCover(db,params={}) {
  const membership=resolveMembership(db,params.userId)
  if(!membership)return membershipRequired()
  if(parsePositiveId(params.expectedFamilyId)!==membership.familyId)return fail(409,'family-scope-mismatch','家庭已切换，请刷新')
  return ok(serializeHomeCover(db,membership,params.sessionId,homeCoverRecord(db,membership.familyId)))
}
export function setFamilyHomeCoverPersisted(db,params={},options={}) {
  return persist(db,()=>{
    const membership=resolveMembership(db,params.userId)
    if(!membership)return membershipRequired()
    if(!getAuthSession(db,params.sessionId,{userId:membership.userId}).ok)return fail(401,'unauthorized','登录已失效')
    if(parsePositiveId(params.expectedFamilyId)!==membership.familyId)return fail(409,'family-scope-mismatch','家庭已切换，请刷新')
    if(!isOwner(membership))return fail(403,'home-cover-forbidden','仅家庭拥有者可修改首页封面')
    const record=homeCoverRecord(db,membership.familyId)
    if(!Object.hasOwn(params,'baseVersion')||params.baseVersion!==(record?.version??null))return fail(409,'version-mismatch','首页封面已被修改，请刷新后重试')
    const mediaId=params.mediaId===null?null:parsePositiveId(params.mediaId)
    if((params.mediaId!==null&&!mediaId)||!Number.isInteger(params.position)||params.position<0||params.position>100)return fail(400,'invalid-home-cover','封面照片或裁剪位置无效')
    if(mediaId&&!visibleCoverMedia(db,membership.familyId,mediaId))return fail(404,'media-not-found','封面必须是当前家庭共享相册中的照片')
    const version=randomUUID(),value=JSON.stringify({mediaId,position:params.position})
    db.run(`INSERT INTO family_data(family_id,data_key,value,version,updated_by,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(family_id,data_key) DO UPDATE SET value=excluded.value,version=excluded.version,
      updated_by=excluded.updated_by,updated_at=excluded.updated_at`,[membership.familyId,FAMILY_HOME_COVER_KEY,value,version,membership.userId,nowIso()])
    return ok(serializeHomeCover(db,membership,params.sessionId,{value,version}))
  },options)
}

/** 相册回收站：owner 可见全部已删除相册/照片；普通成员仅可见自己创建/贡献的已删除内容 */
export function getAlbumTrash(db, params = {}) {
  const membership = resolveMembership(db, params.userId)
  if (!membership) return membershipRequired()
  const scopeError = checkExpectedFamily(params, membership)
  if (scopeError) return scopeError
  const paging = parsePagination(params.page, params.pageSize)
  if (!paging.ok) return paging.result
  const { page, pageSize } = paging
  const offset = (page - 1) * pageSize
  const ctx = { userId: membership.userId, sessionId: params.sessionId }

  const albumFilter = isOwner(membership)
    ? 'a.family_id = ? AND a.deleted_at IS NOT NULL'
    : 'a.family_id = ? AND a.deleted_at IS NOT NULL AND a.created_by = ?'
  const albumFilterParams = isOwner(membership) ? [membership.familyId] : [membership.familyId, membership.userId]

  const albumTotalRow = queryOne(
    db,
    `SELECT COUNT(*) AS c FROM family_albums a WHERE ${albumFilter}`,
    albumFilterParams
  )
  const albumRows = queryAll(
    db,
    `${ALBUM_SELECT_SQL}
     WHERE ${albumFilter}
     ORDER BY a.deleted_at DESC, a.id DESC
     LIMIT ? OFFSET ?`,
    [...albumFilterParams, pageSize, offset]
  )

  const itemFilter = isOwner(membership)
    ? 'i.family_id = ? AND i.deleted_at IS NOT NULL'
    : 'i.family_id = ? AND i.deleted_at IS NOT NULL AND i.uploaded_by = ?'
  const itemFilterParams = isOwner(membership) ? [membership.familyId] : [membership.familyId, membership.userId]
  const itemTotalRow = queryOne(
    db,
    `SELECT COUNT(*) AS c FROM family_album_items i WHERE ${itemFilter}`,
    itemFilterParams
  )
  const itemRows = queryAll(
    db,
    `${ITEM_SELECT_SQL}
     WHERE ${itemFilter}
     ORDER BY i.deleted_at DESC, i.id DESC
     LIMIT ? OFFSET ?`,
    [...itemFilterParams, pageSize, offset]
  )

  return ok(
    {
      albums: albumRows.map(row => serializeAlbum(row, ctx)),
      items: itemRows.map(row => serializeItem(row, ctx))
    },
    {
      familyId: membership.familyId,
      pagination: { page, pageSize, albumTotal: Number(albumTotalRow?.c || 0), itemTotal: Number(itemTotalRow?.c || 0) }
    }
  )
}
