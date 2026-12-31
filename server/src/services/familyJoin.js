/**
 * 家庭加入 / 恢复的服务层（可脱离 HTTP 单独测试）
 *
 * 设计原则（P0-1 整改）：
 * 1. 加入新家庭不再删除旧家庭的 family_data / families / media_files。
 * 2. 一个用户同一时间仍只有一个 active membership（受现有唯一约束限制），
 *    但旧 membership 会先在【服务端】完整归档，再把 membership 指向新家庭。
 * 3. 归档 + 删除旧 membership + 写入新 membership 放在同一个 SQLite 事务内，
 *    任一步失败全部回滚，不会出现「数据删了但加入失败」的中间状态。
 * 4. 归档保存 family 元数据、membership、family_data、media_files 快照，
 *    可通过 restoreMembershipArchive() 恢复，不依赖浏览器 localStorage。
 */

import { generateFamilyCode, runPersistedMutation } from '../models/database.js'
import {
  buildMediaArchiveManifest,
  backupFamilyMediaSync,
  restoreFamilyMediaSync
} from './mediaIntegrity.js'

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

function transaction(db, fn) {
  db.run('BEGIN TRANSACTION')
  try {
    const result = fn()
    db.run('COMMIT')
    return result
  } catch (error) {
    try { db.run('ROLLBACK') } catch { /* 回滚失败不覆盖原始错误 */ }
    throw error
  }
}

function buildSnapshot(db, membership, { reason, toFamilyId = null, now, mediaDir, mediaBackup = null } = {}) {
  const familyId = membership.family_id
  const mediaFiles = queryAll(db, 'SELECT * FROM media_files WHERE family_id = ?', [familyId])
  return {
    schemaVersion: 1,
    family: queryOne(db, 'SELECT * FROM families WHERE id = ?', [familyId]),
    membership,
    members: queryAll(
      db,
      `SELECT m.*, u.username, u.display_name
       FROM family_memberships m JOIN users u ON u.id = m.user_id
       WHERE m.family_id = ?`,
      [familyId]
    ),
    familyData: queryAll(db, 'SELECT * FROM family_data WHERE family_id = ?', [familyId]),
    // media_files 通过 family_id 外键引用 families：本方案保留 family 行，
    // 因此这些引用不会变成孤儿，也不会触发外键失败。
    mediaFiles,
    // 第六轮：归档清单记录已持久化的 sha256、归档时存在性与大小、storageKey/备份目标路径；
    // 不在 SQLite 事务内做文件哈希 I/O，也不删除/移动任何媒体二进制。
    mediaManifest: buildMediaArchiveManifest(mediaFiles, { uploadDir: mediaDir, now }),
    // 第七轮：归档前实际复制二进制到不可变备份目录的结果（失败不会进入归档事务）
    mediaBackup: mediaBackup ?? null,
    toFamilyId,
    reason,
    archivedAt: now
  }
}

function writeArchive(db, { userId, membership, reason, toFamilyId = null, now, mediaDir, mediaBackup = null }) {
  const snapshot = buildSnapshot(db, membership, { reason, toFamilyId, now, mediaDir, mediaBackup })
  db.run(
    `INSERT INTO family_join_archives
       (user_id, from_family_id, to_family_id, role, joined_at, archived_at, reason, snapshot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      membership.family_id,
      toFamilyId,
      membership.role,
      membership.joined_at ?? null,
      now,
      reason,
      JSON.stringify(snapshot)
    ]
  )
  return Number(db.exec('SELECT last_insert_rowid() AS id')[0].values[0][0])
}

/**
 * 保证家庭不因 owner 离开而永久失去管理能力：
 * - 家庭仍有成员但没有 owner 时，按加入顺序（joined_at, id）把最早成员提升为 owner；
 * - 没有任何成员时返回 null（家庭与数据保留，原 owner 恢复归档时恢复 owner 角色）。
 * 必须在同一事务内调用。
 */
function ensureFamilyOwner(db, familyId, preferredUserId = null) {
  const members = queryAll(
    db,
    'SELECT * FROM family_memberships WHERE family_id = ? ORDER BY joined_at ASC, id ASC',
    [familyId]
  )
  if (!members.length) return null
  if (members.some(m => m.role === 'owner')) return null
  const successor = preferredUserId != null
    ? (members.find(m => Number(m.user_id) === Number(preferredUserId)) || members[0])
    : members[0]
  db.run("UPDATE family_memberships SET role = 'owner' WHERE id = ?", [successor.id])
  return Number(successor.user_id)
}

/** 归档快照/响应只保留相对备份路径与校验摘要，不内联绝对路径或二进制 */
function summarizeMediaDiagnostics(item) {
  return {
    ...(item.directorySymlinkRejected === true ? { directorySymlinkRejected: true } : {}),
    ...(item.directoryNotDirectory === true ? { directoryNotDirectory: true } : {}),
    ...(item.directoryNotReal === true ? { directoryNotReal: true } : {}),
    ...(item.tempCreated !== undefined ? { tempCreated: item.tempCreated } : {}),
    ...(item.tempCleaned !== undefined ? { tempCleaned: item.tempCleaned } : {}),
    ...(item.tempCleanupFailed === true ? {
      tempCleanupFailed: true,
      ...(item.tempCleanupError ? { tempCleanupError: item.tempCleanupError } : {}),
      ...(item.tempCleanupErrorCode ? { tempCleanupErrorCode: item.tempCleanupErrorCode } : {})
    } : {}),
    ...(item.fileCloseFailed === true ? {
      fileCloseFailed: true,
      ...(item.fileCloseError ? { fileCloseError: item.fileCloseError } : {}),
      ...(item.fileCloseErrorCode ? { fileCloseErrorCode: item.fileCloseErrorCode } : {}),
      ...(item.fileCloseContext ? { fileCloseContext: item.fileCloseContext } : {})
    } : {}),
    ...(item.destinationRolledBack !== undefined ? { destinationRolledBack: item.destinationRolledBack } : {}),
    ...(item.destinationRollbackFailed === true ? {
      destinationRollbackFailed: true,
      ...(item.destinationRollbackError ? { destinationRollbackError: item.destinationRollbackError } : {}),
      ...(item.destinationRollbackErrorCode ? { destinationRollbackErrorCode: item.destinationRollbackErrorCode } : {})
    } : {})
  }
}

function summarizeMediaBackup(result) {
  if (!result) return null
  return {
    ok: result.ok === true,
    generatedAt: result.generatedAt || null,
    backupRoot: result.backupRoot || 'media-archive/',
    ...(result.reason ? { reason: result.reason } : {}),
    summary: result.summary || { total: 0, backedUp: 0, alreadyPresent: 0, verified: 0, failed: 0 },
    items: (result.items || []).map(item => ({
      filename: item.filename,
      familyId: item.familyId,
      size: item.size ?? null,
      sha256: item.sha256 || null,
      status: item.status,
      verified: item.verified === true,
      created: item.created === true,
      alreadyPresent: item.alreadyPresent === true,
      backupRelativePath: item.backupRelativePath || null,
      ...(item.reason ? { reason: item.reason } : {}),
      ...(item.error ? { error: item.error } : {}),
      ...(item.errorCode ? { errorCode: item.errorCode } : {}),
      ...(item.directorySyncFailed === true ? { directorySyncFailed: true } : {}),
      ...(item.directorySyncUnsupported === true ? { directorySyncUnsupported: true } : {}),
      ...(item.directorySyncStage ? { directorySyncStage: item.directorySyncStage } : {}),
      ...summarizeMediaDiagnostics(item)
    }))
  }
}

function summarizeMediaRestore(result) {
  if (!result) return null
  return {
    ok: result.ok === true,
    generatedAt: result.generatedAt || null,
    summary: result.summary || { total: 0, restored: 0, alreadyPresent: 0, verified: 0, failed: 0 },
    items: (result.items || []).map(item => ({
      filename: item.filename,
      familyId: item.familyId,
      sha256: item.sha256 || null,
      status: item.status,
      verified: item.verified === true,
      restored: item.restored === true,
      alreadyPresent: item.alreadyPresent === true,
      backupRelativePath: item.backupRelativePath || null,
      ...(item.reason ? { reason: item.reason } : {}),
      ...(item.error ? { error: item.error } : {}),
      ...(item.errorCode ? { errorCode: item.errorCode } : {}),
      ...(item.directorySyncFailed === true ? { directorySyncFailed: true } : {}),
      ...(item.directorySyncUnsupported === true ? { directorySyncUnsupported: true } : {}),
      ...(item.directorySyncStage ? { directorySyncStage: item.directorySyncStage } : {}),
      ...summarizeMediaDiagnostics(item)
    }))
  }
}

/** 离开家庭前实际备份媒体二进制；失败返回明确失败结果，不进行任何 DB 修改 */
function backupBeforeLeaving(db, membership, { now, mediaDir, backupDir, fsImpl = undefined }) {
  if (!membership) return { ok: true, backup: null }
  const backup = backupFamilyMediaSync(db, membership.family_id, {
    uploadDir: mediaDir,
    backupDir,
    now,
    fsImpl
  })
  if (!backup.ok) {
    return {
      ok: false,
      result: {
        ok: false,
        status: backup.status || 503,
        reason: 'media-backup-failed',
        message: '离开家庭前的媒体二进制备份失败，已取消操作；原家庭数据、媒体记录与现有文件均保持不变',
        backup: summarizeMediaBackup(backup)
      }
    }
  }
  return { ok: true, backup: summarizeMediaBackup(backup) }
}

/**
 * 用邀请码加入家庭。
 * 返回：{ ok, status?, familyId?, role?, archivedFrom?, confirmationRequired? }
 */
export function joinFamily(db, { userId, code, confirmArchive = false, now = new Date().toISOString(), mediaDir = undefined, backupDir = undefined, fsImpl = undefined }) {
  const target = queryOne(db, 'SELECT * FROM families WHERE invite_code = ?', [code])
  if (!target) return { ok: false, status: 404, message: '邀请码无效' }

  const membership = queryOne(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [userId])
  if (membership && Number(membership.family_id) === Number(target.id)) {
    return { ok: false, status: 400, message: '你已在这个家庭中' }
  }

  // 旧家庭数据一律不被删除，但 membership 的变更属于需要用户知晓的操作：
  // 服务端强制要求显式确认，避免误点邀请码就切换家庭上下文。
  if (membership && confirmArchive !== true) {
    return {
      ok: false,
      status: 409,
      confirmationRequired: true,
      archivedFrom: Number(membership.family_id),
      message: '加入新家庭会归档你当前家庭的成员身份；旧家庭数据会完整保留在服务端，可随时恢复。请确认后继续。'
    }
  }

  // 第七轮：离开旧家庭前先真正备份媒体二进制并校验 SHA-256；
  // 备份失败必须明确失败，不能写入归档事务或切换 membership。
  const prepared = backupBeforeLeaving(db, membership, { now, mediaDir, backupDir, fsImpl })
  if (!prepared.ok) return prepared.result

  try {
    return transaction(db, () => {
      let ownerSuccessorId = null
      if (membership) {
        writeArchive(db, {
          userId,
          membership,
          reason: 'join-family',
          toFamilyId: Number(target.id),
          now,
          mediaDir,
          mediaBackup: prepared.backup
        })
        // 只删除 membership 关联，不删除 families / family_data / media_files
        const leaving = membership
        db.run('DELETE FROM family_memberships WHERE id = ?', [membership.id])
        // owner 离开后原家庭仍可能有其他成员：必须确保仍有 owner 管理家庭
        if (leaving.role === 'owner') {
          ownerSuccessorId = ensureFamilyOwner(db, leaving.family_id)
        }
      }

      db.run(
        "INSERT INTO family_memberships (family_id, user_id, role) VALUES (?, ?, 'member')",
        [target.id, userId]
      )
      // 若目标家庭历史上没有任何 owner（例如原 owner 离开后成为空家庭），
      // 由加入者承担 owner，避免家庭永久无人可管理。
      ensureFamilyOwner(db, target.id, userId)
      const inserted = queryOne(
        db,
        'SELECT role FROM family_memberships WHERE family_id = ? AND user_id = ?',
        [target.id, userId]
      )

      return {
        ok: true,
        familyId: Number(target.id),
        role: inserted ? inserted.role : 'member',
        archivedFrom: membership ? Number(membership.family_id) : null,
        ownerSuccessorId
      }
    })
  } catch (error) {
    console.error('join family transaction failed:', error)
    return { ok: false, status: 500, message: '加入失败，请稍后重试' }
  }
}

/** 归档列表（只返回摘要，避免把大快照下发到前端） */
export function listMembershipArchives(db, userId) {
  return queryAll(
    db,
    `SELECT id, from_family_id, to_family_id, role, joined_at, archived_at, reason, snapshot
     FROM family_join_archives WHERE user_id = ? ORDER BY archived_at DESC, id DESC`,
    [userId]
  ).map(row => {
    let snapshot = {}
    try { snapshot = JSON.parse(row.snapshot) || {} } catch { snapshot = {} }
    return {
      id: row.id,
      fromFamilyId: row.from_family_id,
      toFamilyId: row.to_family_id,
      familyName: snapshot.family?.name || null,
      role: row.role,
      archivedAt: row.archived_at,
      reason: row.reason,
      dataCount: (snapshot.familyData || []).length,
      mediaCount: (snapshot.mediaFiles || []).length,
      mediaMissingCount: snapshot.mediaManifest?.summary?.missing ?? null,
      mediaBackupOk: snapshot.mediaBackup?.ok ?? null,
      memberCount: (snapshot.members || []).length
    }
  })
}

/**
 * 恢复某个归档的 membership。
 * 归档快照本身不会被删除；family_data / media_files 一直留在数据库里。
 */
export function restoreMembershipArchive(db, { userId, archiveId, confirmArchive = false, now = new Date().toISOString(), mediaDir = undefined, backupDir = undefined, fsImpl = undefined }) {
  const archive = queryOne(db, 'SELECT * FROM family_join_archives WHERE id = ? AND user_id = ?', [archiveId, userId])
  if (!archive) return { ok: false, status: 404, message: '归档不存在' }

  const family = queryOne(db, 'SELECT * FROM families WHERE id = ?', [archive.from_family_id])
  if (!family) {
    return { ok: false, status: 409, message: '原家庭已不存在，仅归档快照可导出，无法恢复成员身份' }
  }

  const membership = queryOne(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [userId])
  if (membership && Number(membership.family_id) === Number(archive.from_family_id)) {
    return {
      ok: true,
      familyId: Number(archive.from_family_id),
      role: membership.role,
      alreadyRestored: true
    }
  }
  if (membership && confirmArchive !== true) {
    return {
      ok: false,
      status: 409,
      confirmationRequired: true,
      message: '恢复后你会离开当前家庭（当前家庭数据不会删除，仅归档成员身份）。请确认后继续。'
    }
  }

  const restoredRole = archive.role === 'owner' ? 'owner' : 'member'

  // 离开当前家庭前同样先备份其媒体；失败则取消恢复
  const prepared = backupBeforeLeaving(db, membership, { now, mediaDir, backupDir, fsImpl })
  if (!prepared.ok) return prepared.result

  // 恢复前校验目标归档家庭媒体的 SHA-256：已有且一致不改写，缺失则从已校验备份恢复；
  // 内容不一致/无备份等失败明确返回，不覆盖任何已有文件。
  const targetMedia = restoreFamilyMediaSync(db, archive.from_family_id, {
    uploadDir: mediaDir,
    backupDir,
    now,
    fsImpl
  })
  if (!targetMedia.ok) {
    return {
      ok: false,
      status: targetMedia.status || 409,
      reason: 'media-restore-failed',
      message: '归档家庭的媒体未能通过 SHA-256 校验或恢复，已取消成员身份恢复；原文件未被覆盖',
      mediaRestore: summarizeMediaRestore(targetMedia)
    }
  }

  try {
    return transaction(db, () => {
      let ownerSuccessorId = null
      if (membership) {
        writeArchive(db, {
          userId,
          membership,
          reason: 'restore-archive',
          toFamilyId: Number(archive.from_family_id),
          now,
          mediaDir,
          mediaBackup: prepared.backup
        })
        const leaving = membership
        // 只删除当前用户自己的 membership，绝不触碰当前家庭其他成员
        db.run('DELETE FROM family_memberships WHERE id = ?', [membership.id])
        if (leaving.role === 'owner') {
          ownerSuccessorId = ensureFamilyOwner(db, leaving.family_id)
        }
      }
      db.run(
        'INSERT INTO family_memberships (family_id, user_id, role) VALUES (?, ?, ?)',
        [archive.from_family_id, userId, restoredRole]
      )
      // 兜底：若原家庭当前没有任何 owner（例如历史数据或原 owner 尚未恢复），
      // 由恢复者承担 owner，确保家庭不会永久失去管理能力。
      ensureFamilyOwner(db, archive.from_family_id, userId)
      const restored = queryOne(
        db,
        'SELECT role FROM family_memberships WHERE family_id = ? AND user_id = ?',
        [archive.from_family_id, userId]
      )
      return {
        ok: true,
        familyId: Number(archive.from_family_id),
        role: restored ? restored.role : restoredRole,
        ownerSuccessorId,
        alreadyRestored: false
      }
    })
  } catch (error) {
    console.error('restore membership failed:', error)
    return { ok: false, status: 500, message: '恢复失败，请稍后重试' }
  }
}

function persistenceFailureResult(error, info) {
  return {
    ok: false,
    status: 503,
    reason: 'persistence-failed',
    persisted: false,
    retryable: info.restored === true && info.degraded !== true,
    restored: info.restored === true,
    degraded: info.degraded === true,
    message: '操作未能安全落盘，本次修改已回滚，请稍后重试'
  }
}

/**
 * 带持久化边界的加入家庭（路由必须调用本函数）。
 * 事务提交后写盘失败时，恢复写前整库快照，绝不返回 success；
 * 未确认/邀请码无效等未修改内存的结果不触发写盘。
 */
export function joinFamilyPersisted(db, params, options = {}) {
  return runPersistedMutation(db, () => joinFamily(db, params), {
    save: options.save,
    shouldPersist: result => Boolean(result && result.ok === true),
    failureResult: persistenceFailureResult
  })
}

/**
 * 带持久化边界的归档恢复（路由必须调用本函数）。
 * alreadyRestored=true 未修改数据库，不触发写盘；其余成功修改必须落盘后才返回成功。
 */
export function restoreMembershipArchivePersisted(db, params, options = {}) {
  return runPersistedMutation(db, () => restoreMembershipArchive(db, params), {
    save: options.save,
    shouldPersist: result => Boolean(result && result.ok === true && result.alreadyRestored !== true),
    failureResult: persistenceFailureResult
  })
}

/** 生成当前库内唯一的家庭邀请码（同一事务内调用） */
function uniqueFamilyCode(db) {
  for (let i = 0; i < 10; i += 1) {
    const code = generateFamilyCode()
    if (!queryOne(db, 'SELECT id FROM families WHERE invite_code = ?', [code])) return code
  }
  throw new Error('无法生成唯一的家庭邀请码')
}

/**
 * 为当前账号创建新家庭并设为 owner（W14 真实首次流程）。
 * 若用户已有活跃家庭，沿用与 joinFamily 相同的归档策略：显式确认后完整归档旧身份/数据，
 * 再切换 membership；旧家庭数据一律保留，不删除任何 family_data / media_files。
 */
export function createFamily(db, { userId, name, confirmArchive = false, now = new Date().toISOString(), mediaDir = undefined, backupDir = undefined, fsImpl = undefined }) {
  const familyName = String(name || '').trim().slice(0, 30)
  if (!familyName) return { ok: false, status: 400, message: '家庭名称不能为空' }
  const membership = queryOne(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [userId])
  if (membership && confirmArchive !== true) {
    return {
      ok: false,
      status: 409,
      confirmationRequired: true,
      archivedFrom: Number(membership.family_id),
      message: '创建新家庭会归档你当前家庭的成员身份；旧家庭数据会完整保留在服务端，可随时恢复。请确认后继续。'
    }
  }
  const prepared = backupBeforeLeaving(db, membership, { now, mediaDir, backupDir, fsImpl })
  if (!prepared.ok) return prepared.result
  try {
    return transaction(db, () => {
      let ownerSuccessorId = null
      if (membership) {
        writeArchive(db, {
          userId,
          membership,
          reason: 'create-family',
          toFamilyId: null,
          now,
          mediaDir,
          mediaBackup: prepared.backup
        })
        db.run('DELETE FROM family_memberships WHERE id = ?', [membership.id])
        if (membership.role === 'owner') ownerSuccessorId = ensureFamilyOwner(db, membership.family_id)
      }
      const code = uniqueFamilyCode(db)
      db.run('INSERT INTO families (name, invite_code, created_by) VALUES (?, ?, ?)', [familyName, code, userId])
      const familyId = Number(db.exec('SELECT last_insert_rowid() AS id')[0].values[0][0])
      db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (?, ?, 'owner')", [familyId, userId])
      return { ok: true, familyId, role: 'owner', inviteCode: code, archivedFrom: membership ? Number(membership.family_id) : null, ownerSuccessorId }
    })
  } catch (error) {
    console.error('create family transaction failed:', error)
    return { ok: false, status: 500, message: '创建家庭失败，请稍后重试' }
  }
}

/** 带持久化边界的创建家庭（路由必须调用本函数） */
export function createFamilyPersisted(db, params, options = {}) {
  return runPersistedMutation(db, () => createFamily(db, params), {
    save: options.save,
    shouldPersist: result => Boolean(result && result.ok === true),
    failureResult: persistenceFailureResult
  })
}
