/**
 * W13 身份与亲属关系模型数据访问层（sql.js 参数化查询）。
 *
 * 模型（所有业务表都带 family_id，跨家庭严格隔离）：
 * - Account：既有 users 表（登录账户，display_name 是账号昵称）；
 * - Family：既有 families 表；
 * - FamilyMembership：既有 family_memberships 表（账户在家庭中的成员资格与角色）；
 * - Person：persons 表（家庭人物档案：姓名/性别/出生日期/是否已故等，独立于账号昵称）；
 * - PersonAccountLink：person_account_links 表（人物与账户关联，带 link_status：unconfirmed/confirmed，
 *   未经确认绝不自动绑定；同一账户在同一家庭最多关联一个人物；不同家庭各自独立）；
 * - Relationship：person_relationships 表（人物之间关系，家庭作用域）；
 * - PersonalAlias：personal_aliases 表（当前用户对某个人物的私人称呼，仅 owner 可见）。
 */

export const RELATION_TYPES = Object.freeze(['parent', 'adoptive_parent', 'step_parent', 'spouse', 'sibling'])
const RELATION_TYPE_SET = new Set(RELATION_TYPES)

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

export function normalizeGenderForStorage(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (raw === 'male' || raw === 'm' || raw === '男' || raw === '男性') return 'male'
  if (raw === 'female' || raw === 'f' || raw === '女' || raw === '女性') return 'female'
  if (!raw || raw === 'unknown' || raw === '未知' || raw === '未填') return null
  return null
}

function mapPerson(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    familyId: Number(row.family_id),
    displayName: row.display_name,
    gender: row.gender || null,
    birthDate: row.birth_date || null,
    deathDate: row.death_date || null,
    isDeceased: Boolean(row.is_deceased),
    hometown: row.hometown || null,
    occupation: row.occupation || null,
    bio: row.bio || null,
    avatar: row.avatar || null,
    legacyMemberId: row.legacy_member_id ?? null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  }
}

function mapRelationship(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    familyId: Number(row.family_id),
    fromPersonId: Number(row.from_person_id),
    toPersonId: Number(row.to_person_id),
    relationType: row.relation_type,
    status: row.status || 'confirmed',
    source: row.source || 'manual',
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  }
}

export function listFamilyPersons(db, familyId) {
  return queryAll(db, 'SELECT * FROM persons WHERE family_id = ? ORDER BY id ASC', [Number(familyId)]).map(mapPerson)
}

export function getFamilyPerson(db, familyId, personId) {
  const row = queryOne(
    db,
    'SELECT * FROM persons WHERE family_id = ? AND id = ?',
    [Number(familyId), Number(personId)]
  )
  return mapPerson(row)
}

export function listFamilyRelationships(db, familyId) {
  return queryAll(
    db,
    'SELECT * FROM person_relationships WHERE family_id = ? ORDER BY id ASC',
    [Number(familyId)]
  ).map(mapRelationship)
}

export function listFamilyAccountLinks(db, familyId) {
  const rows = queryAll(
    db,
    `SELECT l.id, l.family_id, l.person_id, l.user_id, l.link_status, l.source, l.linked_by,
            l.created_at, l.linked_at, l.updated_at, u.username, u.display_name
     FROM person_account_links l
     JOIN users u ON u.id = l.user_id
     WHERE l.family_id = ?
     ORDER BY l.id ASC`,
    [Number(familyId)]
  )
  return rows.map(r => ({
    id: Number(r.id),
    familyId: Number(r.family_id),
    personId: Number(r.person_id),
    userId: Number(r.user_id),
    linkStatus: r.link_status,
    source: r.source || 'manual',
    username: r.username,
    displayName: r.display_name || r.username,
    createdAt: r.created_at || null,
    linkedAt: r.linked_at || null,
    updatedAt: r.updated_at || null
  }))
}

export function getViewerLink(db, familyId, userId) {
  const row = queryOne(
    db,
    'SELECT * FROM person_account_links WHERE family_id = ? AND user_id = ?',
    [Number(familyId), Number(userId)]
  )
  if (!row) return null
  return {
    id: Number(row.id),
    familyId: Number(row.family_id),
    personId: Number(row.person_id),
    userId: Number(row.user_id),
    linkStatus: row.link_status,
    source: row.source || 'manual',
    linkedAt: row.linked_at || null
  }
}

export function listAliasesForUser(db, familyId, userId) {
  return queryAll(
    db,
    'SELECT * FROM personal_aliases WHERE family_id = ? AND owner_user_id = ? ORDER BY target_person_id ASC',
    [Number(familyId), Number(userId)]
  ).map(r => ({
    personId: Number(r.target_person_id),
    targetPersonId: Number(r.target_person_id),
    ownerUserId: Number(r.owner_user_id),
    alias: r.alias,
    locale: r.locale || null,
    createdAt: r.created_at || null,
    updatedAt: r.updated_at || null
  }))
}

export function getAliasValue(db, familyId, userId, targetPersonId) {
  const row = queryOne(
    db,
    'SELECT alias FROM personal_aliases WHERE family_id = ? AND owner_user_id = ? AND target_person_id = ?',
    [Number(familyId), Number(userId), Number(targetPersonId)]
  )
  return row ? row.alias : null
}

/** 写入/更新私人称呼（调用方负责放在 runPersistedMutation 中） */
export function upsertAlias(db, { familyId, userId, targetPersonId, alias, locale = null }) {
  const existing = queryOne(
    db,
    'SELECT id FROM personal_aliases WHERE family_id = ? AND owner_user_id = ? AND target_person_id = ?',
    [Number(familyId), Number(userId), Number(targetPersonId)]
  )
  if (existing) {
    db.run(
      `UPDATE personal_aliases SET alias = ?, locale = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [alias, locale, Number(existing.id)]
    )
  } else {
    db.run(
      `INSERT INTO personal_aliases (family_id, owner_user_id, target_person_id, alias, locale)
       VALUES (?, ?, ?, ?, ?)`,
      [Number(familyId), Number(userId), Number(targetPersonId), alias, locale]
    )
  }
  return queryOne(
    db,
    'SELECT * FROM personal_aliases WHERE family_id = ? AND owner_user_id = ? AND target_person_id = ?',
    [Number(familyId), Number(userId), Number(targetPersonId)]
  )
}

/** 删除当前用户的私人称呼，返回是否真的删除了行 */
export function deleteAlias(db, { familyId, userId, targetPersonId }) {
  db.run(
    'DELETE FROM personal_aliases WHERE family_id = ? AND owner_user_id = ? AND target_person_id = ?',
    [Number(familyId), Number(userId), Number(targetPersonId)]
  )
  return db.getRowsModified() > 0
}

/**
 * 当前账号确认与某个家庭人物的关联：
 * - 只允许本人确认自己账号与当前家庭人物的关联，绝不代他人确认；
 * - 同一家庭一个账号只允许关联一个人物；已有不同人物的关联返回 409 link-conflict，需先解除；
 * - 同一家庭一个人物只允许被一个账号 confirmed 认领：已被其他账号确认返回 409 person-already-linked；
 *   存在其他账号的 unconfirmed 迁移关联返回 409 person-claim-pending（未经确认不自动绑定，也不允许被抢占）；
 * - 已故人物不允许认领，返回 409 person-not-claimable（人物关联 ≠ 家庭权限，确认关联不会改变 membership 角色）；
 * - 已有同人物的未确认迁移关联 → 升级为 confirmed；不存在 → 新建 confirmed；
 * - 并发确认由上述查询 + 部分唯一索引 idx_person_links_one_confirmed 双重兜底，输家返回 409。
 * 返回 { ok, status, code?, message?, link? }。
 */
export function confirmPersonLink(db, { familyId, userId, personId }) {
  const person = getFamilyPerson(db, familyId, personId)
  if (!person) return { ok: false, status: 404, code: 'person-not-found', message: '人物不存在或不属于当前家庭' }

  const existing = queryOne(
    db,
    'SELECT * FROM person_account_links WHERE family_id = ? AND user_id = ?',
    [Number(familyId), Number(userId)]
  )
  if (existing) {
    if (Number(existing.person_id) !== Number(personId)) {
      return {
        ok: false,
        status: 409,
        code: 'link-conflict',
        message: '当前账号在本家庭已关联其他人物，请先解除原有关联再确认',
        existingPersonId: Number(existing.person_id)
      }
    }
    if (existing.link_status === 'confirmed') {
      return { ok: true, status: 200, alreadyConfirmed: true, link: getViewerLink(db, familyId, userId) }
    }
  }

  // 已故人物不允许被任何账号认领
  if (person.isDeceased) {
    return {
      ok: false,
      status: 409,
      code: 'person-not-claimable',
      message: '已故人物不能认领为本人账号关联'
    }
  }

  // 同一人物是否已被其他账号关联
  const others = queryAll(
    db,
    'SELECT user_id, link_status FROM person_account_links WHERE family_id = ? AND person_id = ? AND user_id <> ?',
    [Number(familyId), Number(personId), Number(userId)]
  )
  if (others.some(row => row.link_status === 'confirmed')) {
    return {
      ok: false,
      status: 409,
      code: 'person-already-linked',
      message: '该人物已由其他账号确认关联，不能重复认领'
    }
  }
  if (others.some(row => row.link_status === 'unconfirmed')) {
    return {
      ok: false,
      status: 409,
      code: 'person-claim-pending',
      message: '该人物存在待本人确认的账号关联，其他账号不能提前认领'
    }
  }

  try {
    if (existing) {
      db.run(
        `UPDATE person_account_links
         SET link_status = 'confirmed', linked_by = ?, linked_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ?`,
        [Number(userId), Number(existing.id)]
      )
      return { ok: true, status: 200, confirmed: true, link: getViewerLink(db, familyId, userId) }
    }

    db.run(
      `INSERT INTO person_account_links (family_id, person_id, user_id, link_status, source, linked_by, linked_at)
       VALUES (?, ?, ?, 'confirmed', 'manual', ?, datetime('now'))`,
      [Number(familyId), Number(personId), Number(userId), Number(userId)]
    )
    return { ok: true, status: 200, created: true, link: getViewerLink(db, familyId, userId) }
  } catch (error) {
    // 并发确认竞态：数据库唯一索引兜底，绝不产生两个 confirmed 关联
    if (/UNIQUE constraint failed|idx_person_links_one_confirmed/i.test(String(error?.message || ''))) {
      return {
        ok: false,
        status: 409,
        code: 'person-already-linked',
        message: '该人物已由其他账号确认关联，不能重复认领'
      }
    }
    throw error
  }
}

/** 解除当前账号在当前家庭的人物关联（不删除人物，也不影响其他家庭） */
export function removePersonLink(db, { familyId, userId }) {
  db.run(
    'DELETE FROM person_account_links WHERE family_id = ? AND user_id = ?',
    [Number(familyId), Number(userId)]
  )
  return db.getRowsModified() > 0
}

/**
 * 新建家庭人物（供 M13 人物 CRUD 与 W13 测试/迁移使用）：
 * 姓名、性别、出生日期独立存储；gender 仅接受明确值，其余归一化为 NULL（未知），绝不推断。
 */
export function createPerson(db, {
  familyId,
  displayName,
  gender = null,
  birthDate = null,
  deathDate = null,
  isDeceased = false,
  hometown = null,
  occupation = null,
  bio = null,
  avatar = null,
  legacyMemberId = null
}) {
  const name = String(displayName == null ? '' : displayName).trim().slice(0, 60)
  if (!name) throw new Error('person displayName is required')
  db.run(
    `INSERT INTO persons (family_id, display_name, gender, birth_date, death_date, is_deceased,
                          hometown, occupation, bio, avatar, legacy_member_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(familyId), name, normalizeGenderForStorage(gender),
      birthDate ? String(birthDate) : null,
      deathDate ? String(deathDate) : null,
      isDeceased ? 1 : 0,
      hometown, occupation, bio, avatar,
      legacyMemberId == null ? null : String(legacyMemberId)
    ]
  )
  const row = queryOne(db, 'SELECT last_insert_rowid() AS id')
  return getFamilyPerson(db, familyId, Number(row.id))
}

/**
 * 新增人物关系（家庭内校验 + 禁止自关联 + 幂等去重）。
 * 方向约定：parent/adoptive_parent/step_parent 为 from 是 to 的父母；spouse/sibling 对称（仍按传入方向存一行）。
 */
export function addRelationship(db, { familyId, fromPersonId, toPersonId, relationType, source = 'manual' }) {
  const type = String(relationType || '').trim()
  if (!RELATION_TYPE_SET.has(type)) throw new Error('invalid relationType')
  const from = Number(fromPersonId)
  const to = Number(toPersonId)
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from <= 0 || to <= 0) throw new Error('invalid person id')
  if (from === to) throw new Error('self relationship is not allowed')
  if (!getFamilyPerson(db, familyId, from) || !getFamilyPerson(db, familyId, to)) {
    throw new Error('persons must belong to the same family')
  }
  const existing = queryOne(
    db,
    `SELECT * FROM person_relationships
     WHERE family_id = ? AND from_person_id = ? AND to_person_id = ? AND relation_type = ?`,
    [Number(familyId), from, to, type]
  )
  if (existing) return mapRelationship(existing)
  db.run(
    `INSERT INTO person_relationships (family_id, from_person_id, to_person_id, relation_type, source)
     VALUES (?, ?, ?, ?, ?)`,
    [Number(familyId), from, to, type, source]
  )
  const row = queryOne(db, 'SELECT last_insert_rowid() AS id')
  return mapRelationship(queryOne(db, 'SELECT * FROM person_relationships WHERE id = ?', [Number(row.id)]))
}

/** 更新当前家庭人物资料（仅显式传入字段，绝不自动推断性别/出生日期/关系） */
export function updatePerson(db, { familyId, personId, displayName, gender, birthDate, deathDate, isDeceased, hometown, occupation, bio, avatar }) {
  const existing = getFamilyPerson(db, familyId, personId)
  if (!existing) return null
  const name = displayName === undefined ? existing.displayName : String(displayName).trim().slice(0, 60)
  if (!name) throw new Error('person displayName is required')
  const nextGender = gender === undefined ? existing.gender : normalizeGenderForStorage(gender)
  const nextBirth = birthDate === undefined ? existing.birthDate : (birthDate ? String(birthDate).trim().slice(0, 20) : null)
  const nextDeath = deathDate === undefined ? existing.deathDate : (deathDate ? String(deathDate).trim().slice(0, 20) : null)
  const nextDeceased = isDeceased === undefined ? existing.isDeceased : Boolean(isDeceased)
  db.run(
    `UPDATE persons
     SET display_name = ?, gender = ?, birth_date = ?, death_date = ?, is_deceased = ?,
         hometown = ?, occupation = ?, bio = ?, avatar = ?, updated_at = datetime('now')
     WHERE id = ? AND family_id = ?`,
    [
      name, nextGender, nextBirth, nextDeath, nextDeceased ? 1 : 0,
      hometown === undefined ? existing.hometown : (hometown ? String(hometown).slice(0, 120) : null),
      occupation === undefined ? existing.occupation : (occupation ? String(occupation).slice(0, 120) : null),
      bio === undefined ? existing.bio : (bio ? String(bio).slice(0, 2000) : null),
      avatar === undefined ? existing.avatar : (avatar ? String(avatar).slice(0, 300) : null),
      Number(personId), Number(familyId)
    ]
  )
  return getFamilyPerson(db, familyId, personId)
}

/** 删除当前家庭的一条关系边（只解除关系，不删除人物资料） */
export function deleteRelationship(db, { familyId, fromPersonId, toPersonId, relationType }) {
  const from = Number(fromPersonId)
  const to = Number(toPersonId)
  const type = String(relationType || '').trim()
  if (!RELATION_TYPE_SET.has(type)) return false
  const existing = queryOne(
    db,
    `SELECT * FROM person_relationships WHERE family_id = ? AND from_person_id = ? AND to_person_id = ? AND relation_type = ?`,
    [Number(familyId), from, to, type]
  )
  if (!existing) return false
  db.run('DELETE FROM person_relationships WHERE id = ? AND family_id = ?', [Number(existing.id), Number(familyId)])
  return true
}

export function insertMigrationAudit(db, familyId, action, detail = null) {
  db.run(
    'INSERT INTO kinship_migration_audit (family_id, action, detail) VALUES (?, ?, ?)',
    [Number(familyId), action, detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail))]
  )
}

export function listMigrationAudit(db, familyId = null) {
  const rows = familyId == null
    ? queryAll(db, 'SELECT * FROM kinship_migration_audit ORDER BY id ASC')
    : queryAll(db, 'SELECT * FROM kinship_migration_audit WHERE family_id = ? ORDER BY id ASC', [Number(familyId)])
  return rows.map(r => ({
    id: Number(r.id),
    familyId: Number(r.family_id),
    action: r.action,
    detail: r.detail || null,
    createdAt: r.created_at || null
  }))
}
