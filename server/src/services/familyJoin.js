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

function buildSnapshot(db, membership, { reason, toFamilyId = null, now }) {
  const familyId = membership.family_id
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
    mediaFiles: queryAll(db, 'SELECT * FROM media_files WHERE family_id = ?', [familyId]),
    toFamilyId,
    reason,
    archivedAt: now
  }
}

function writeArchive(db, { userId, membership, reason, toFamilyId = null, now }) {
  const snapshot = buildSnapshot(db, membership, { reason, toFamilyId, now })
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
 * 用邀请码加入家庭。
 * 返回：{ ok, status?, familyId?, role?, archivedFrom?, confirmationRequired? }
 */
export function joinFamily(db, { userId, code, confirmArchive = false, now = new Date().toISOString() }) {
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

  try {
    return transaction(db, () => {
      if (membership) {
        writeArchive(db, {
          userId,
          membership,
          reason: 'join-family',
          toFamilyId: Number(target.id),
          now
        })
        // 只删除 membership 关联，不删除 families / family_data / media_files
        db.run('DELETE FROM family_memberships WHERE id = ?', [membership.id])
      }

      db.run(
        "INSERT INTO family_memberships (family_id, user_id, role) VALUES (?, ?, 'member')",
        [target.id, userId]
      )

      return {
        ok: true,
        familyId: Number(target.id),
        role: 'member',
        archivedFrom: membership ? Number(membership.family_id) : null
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
      memberCount: (snapshot.members || []).length
    }
  })
}

/**
 * 恢复某个归档的 membership。
 * 归档快照本身不会被删除；family_data / media_files 一直留在数据库里。
 */
export function restoreMembershipArchive(db, { userId, archiveId, confirmArchive = false, now = new Date().toISOString() }) {
  const archive = queryOne(db, 'SELECT * FROM family_join_archives WHERE id = ? AND user_id = ?', [archiveId, userId])
  if (!archive) return { ok: false, status: 404, message: '归档不存在' }

  const family = queryOne(db, 'SELECT * FROM families WHERE id = ?', [archive.from_family_id])
  if (!family) {
    return { ok: false, status: 409, message: '原家庭已不存在，仅归档快照可导出，无法恢复成员身份' }
  }

  const membership = queryOne(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [userId])
  if (membership && Number(membership.family_id) === Number(archive.from_family_id)) {
    return { ok: true, familyId: Number(archive.from_family_id), alreadyRestored: true }
  }
  if (membership && confirmArchive !== true) {
    return {
      ok: false,
      status: 409,
      confirmationRequired: true,
      message: '恢复后你会离开当前家庭（当前家庭数据不会删除，仅归档成员身份）。请确认后继续。'
    }
  }

  try {
    return transaction(db, () => {
      if (membership) {
        writeArchive(db, {
          userId,
          membership,
          reason: 'restore-archive',
          toFamilyId: Number(archive.from_family_id),
          now
        })
        db.run('DELETE FROM family_memberships WHERE id = ?', [membership.id])
      }
      db.run(
        'INSERT INTO family_memberships (family_id, user_id, role) VALUES (?, ?, ?)',
        [archive.from_family_id, userId, archive.role || 'member']
      )
      return { ok: true, familyId: Number(archive.from_family_id), alreadyRestored: false }
    })
  } catch (error) {
    console.error('restore membership failed:', error)
    return { ok: false, status: 500, message: '恢复失败，请稍后重试' }
  }
}
