/**
 * W13 Schema v5 旧数据迁移（旧图谱 family_members / family_relationships → 新身份与关系模型）。
 *
 * 原则：
 * 1. 只新增表与派生记录，绝不 UPDATE/DELETE 任何旧表或旧 family_data 行；
 * 2. 旧人物性别/出生日期只按原字段显式值归一化，空值/'未知' 一律保持 NULL，不从关系标签推断性别；
 * 3. 旧数据中若显式带账号 id（userId/user_id/accountId），仅创建 unconfirmed 关联（需本人调用确认接口后才生效），
 *    绝不未经确认自动绑定真人账号与人物；
 * 4. 无法识别的旧关系类型/缺失端点跳过并写入 kinship_migration_audit，便于人工确认；
 * 5. 幂等：persons(family_id, legacy_member_id) 与 person_relationships 唯一键保证重复迁移不产生重复数据；
 * 6. 本函数不做事务控制（由 applySchema 的迁移事务或调用方事务包裹）；
 * 7. rollbackKinshipMigration() 仅删除 v5 新增表并回退 user_version，旧表与旧 family_data 始终原样保留，
 *    回滚后可再次迁移（回滚会丢弃 v5 新表内的个人称呼/确认关联等新数据，执行前应备份）。
 */
import { insertMigrationAudit } from './repository.js'

export const KINSHIP_SCHEMA_VERSION = 5
export const PREVIOUS_SCHEMA_VERSION = 4

function queryAll(database, sql, params = []) {
  const stmt = database.prepare(sql)
  const rows = []
  try {
    stmt.bind(params)
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

function queryOne(database, sql, params = []) {
  const stmt = database.prepare(sql)
  try {
    stmt.bind(params)
    if (stmt.step()) return stmt.getAsObject()
    return null
  } finally {
    stmt.free()
  }
}

function normalizeBirthValue(value) {
  if (value == null) return null
  const raw = String(value).trim()
  if (!raw) return null
  if (/^\d{4}$/.test(raw)) return raw
  if (/^\d{4}-\d{2}$/.test(raw)) return raw
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  return null
}

function normalizeLegacyGender(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (raw === 'male' || raw === 'm' || raw === '男' || raw === '男性') return 'male'
  if (raw === 'female' || raw === 'f' || raw === '女' || raw === '女性') return 'female'
  return null
}

function legacyAccountIdOf(node) {
  const candidate = node.userId ?? node.user_id ?? node.accountId ?? node.account_id
  if (candidate == null) return null
  const n = Number(candidate)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function legacyIdOf(value) {
  if (value == null) return null
  if (typeof value === 'object') {
    const v = value.id ?? value.source ?? value.target
    return v == null ? null : String(v)
  }
  return String(value)
}

/**
 * 旧图谱关系标签 → 新稳定关系类型。
 * 方向约定与旧 GraphPage 家谱树解析保持一致：父子/父女/母子/母女 的 source 为父母、target 为子女。
 */
export function mapLegacyRelationType(edge) {
  const raw = String(edge?.label ?? edge?.relationship_type ?? edge?.relation_type ?? edge?.type ?? '').trim()
  if (!raw) return null
  if (['父子', '父女', '母子', '母女', '父母', '亲子', 'parent'].includes(raw)) return 'parent'
  if (['夫妻', '配偶', 'spouse', 'husband', 'wife'].includes(raw)) return 'spouse'
  if (['兄弟', '姐妹', 'sibling', 'brother', 'sister'].includes(raw)) return 'sibling'
  if (['养父', '养母', '收养', 'adoptive_parent', 'adopted_child', 'adoptive_child'].includes(raw)) return 'adoptive_parent'
  if (['继父', '继母', '继亲', 'step_parent', 'stepfather', 'stepmother'].includes(raw)) return 'step_parent'
  return null
}

function isValidPersonNode(node) {
  if (!node || typeof node !== 'object') return false
  const name = String(node.name ?? node.display_name ?? node.displayName ?? '').trim()
  return Boolean(name)
}

/**
 * 迁移所有家庭的旧图谱数据（在 v5 迁移事务内调用）。
 * 返回聚合统计（便于测试/日志，不包含任何敏感数据）。
 */
export function migrateLegacyKinshipData(database) {
  const rows = queryAll(
    database,
    `SELECT family_id, data_key, value FROM family_data
     WHERE data_key IN ('family_members', 'family_relationships')
     ORDER BY family_id ASC, data_key ASC`
  )
  const byFamily = new Map()
  for (const row of rows) {
    const familyId = Number(row.family_id)
    if (!byFamily.has(familyId)) byFamily.set(familyId, {})
    byFamily.get(familyId)[row.data_key] = row.value
  }

  const stats = {
    familiesScanned: byFamily.size,
    personsCreated: 0,
    personsSkippedExisting: 0,
    invalidMembers: 0,
    unconfirmedLinksCreated: 0,
    linksSkipped: 0,
    relationshipsCreated: 0,
    relationshipsSkipped: 0,
    unknownRelationTypes: [],
    invalidJsonKeys: 0
  }

  for (const [familyId, payload] of byFamily.entries()) {
    // 家庭必须存在（外键约束），否则跳过并审计
    const familyRow = queryOne(database, 'SELECT id FROM families WHERE id = ?', [familyId])
    if (!familyRow) {
      insertMigrationAudit(database, familyId, 'family_missing_skipped', null)
      continue
    }

    let members = []
    let edges = []
    let membersOk = true
    let edgesOk = true
    if (payload.family_members != null) {
      try {
        const parsed = JSON.parse(payload.family_members)
        members = Array.isArray(parsed) ? parsed : []
      } catch {
        membersOk = false
        stats.invalidJsonKeys += 1
        insertMigrationAudit(database, familyId, 'invalid_json_family_members', null)
      }
    }
    if (payload.family_relationships != null) {
      try {
        const parsed = JSON.parse(payload.family_relationships)
        edges = Array.isArray(parsed) ? parsed : []
      } catch {
        edgesOk = false
        stats.invalidJsonKeys += 1
        insertMigrationAudit(database, familyId, 'invalid_json_family_relationships', null)
      }
    }

    const familyStat = {
      membersSeen: members.length,
      personsCreated: 0,
      personsSkippedExisting: 0,
      invalidMembers: 0,
      unconfirmedLinksCreated: 0,
      linksSkipped: 0,
      relationshipsSeen: edges.length,
      relationshipsCreated: 0,
      relationshipsSkipped: 0,
      unknownRelationTypes: []
    }

    // 1) 人物
    if (membersOk) {
      for (const node of members) {
        if (!isValidPersonNode(node)) {
          stats.invalidMembers += 1
          familyStat.invalidMembers += 1
          insertMigrationAudit(database, familyId, 'invalid_member_skipped', { id: legacyIdOf(node) })
          continue
        }
        const legacyId = node.id != null ? String(node.id) : `legacy-${familyStat.personsCreated + stats.invalidMembers}-${String(node.name || '').slice(0, 12)}`
        const existing = queryOne(
          database,
          'SELECT id FROM persons WHERE family_id = ? AND legacy_member_id = ?',
          [familyId, legacyId]
        )
        let personId
        if (existing) {
          personId = Number(existing.id)
          stats.personsSkippedExisting += 1
          familyStat.personsSkippedExisting += 1
        } else {
          const gender = normalizeLegacyGender(node.gender)
          const birthDate = normalizeBirthValue(node.birthDate ?? node.birth_date ?? node.birth ?? node.birthYear ?? node.birth_year)
          const deathDate = normalizeBirthValue(node.deathDate ?? node.death_date ?? node.deathYear ?? node.death_year)
          const isDeceased = Boolean(
            deathDate || node.isDeceased === true || node.deceased === true ||
            node.kind === 'deceased' || node.role === '已故'
          )
          database.run(
            `INSERT INTO persons (family_id, display_name, gender, birth_date, death_date, is_deceased,
                                  hometown, occupation, bio, avatar, legacy_member_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              familyId,
              String(node.name ?? node.display_name ?? node.displayName).trim().slice(0, 60),
              gender,
              birthDate,
              deathDate,
              isDeceased ? 1 : 0,
              node.hometown ? String(node.hometown).slice(0, 60) : null,
              node.occupation ? String(node.occupation).slice(0, 60) : null,
              node.bio ? String(node.bio).slice(0, 2000) : null,
              node.avatar ? String(node.avatar).slice(0, 500) : null,
              legacyId
            ]
          )
          const inserted = queryOne(database, 'SELECT last_insert_rowid() AS id')
          personId = Number(inserted.id)
          stats.personsCreated += 1
          familyStat.personsCreated += 1
        }

        // 仅显式带账号 id 的旧人物创建 unconfirmed 关联，等待本人人工确认；绝不自动 confirmed
        const accountId = legacyAccountIdOf(node)
        if (accountId) {
          const userRow = queryOne(database, 'SELECT id FROM users WHERE id = ?', [accountId])
          const linkByUser = queryOne(
            database,
            'SELECT id, person_id FROM person_account_links WHERE family_id = ? AND user_id = ?',
            [familyId, accountId]
          )
          const linkByPersonUser = queryOne(
            database,
            'SELECT id FROM person_account_links WHERE family_id = ? AND person_id = ? AND user_id = ?',
            [familyId, personId, accountId]
          )
          const personRow = queryOne(database, 'SELECT is_deceased FROM persons WHERE id = ?', [personId])
          const skipReason = !userRow
            ? 'user_not_found'
            : (linkByUser || linkByPersonUser)
              ? 'link_already_exists'
              : (personRow && personRow.is_deceased)
                ? 'person_deceased'
                : null
          if (skipReason) {
            stats.linksSkipped += 1
            familyStat.linksSkipped += 1
            insertMigrationAudit(database, familyId, 'legacy_link_skipped', {
              legacyMemberId: legacyId,
              reason: skipReason
            })
          } else {
            database.run(
              `INSERT INTO person_account_links (family_id, person_id, user_id, link_status, source)
               VALUES (?, ?, ?, 'unconfirmed', 'legacy_migration')`,
              [familyId, personId, accountId]
            )
            stats.unconfirmedLinksCreated += 1
            familyStat.unconfirmedLinksCreated += 1
            insertMigrationAudit(database, familyId, 'legacy_link_unconfirmed', { legacyMemberId: legacyId, userId: accountId })
          }
        }
      }
    }

    // 2) 关系
    if (edgesOk && edges.length) {
      const personRows = queryAll(
        database,
        'SELECT id, legacy_member_id FROM persons WHERE family_id = ? AND legacy_member_id IS NOT NULL',
        [familyId]
      )
      const legacyToPersonId = new Map(personRows.map(r => [String(r.legacy_member_id), Number(r.id)]))
      for (const edge of edges) {
        if (!edge || typeof edge !== 'object') {
          stats.relationshipsSkipped += 1
          familyStat.relationshipsSkipped += 1
          continue
        }
        const sourceLegacy = legacyIdOf(edge.source)
        const targetLegacy = legacyIdOf(edge.target)
        const fromId = sourceLegacy ? legacyToPersonId.get(sourceLegacy) : null
        const toId = targetLegacy ? legacyToPersonId.get(targetLegacy) : null
        const type = mapLegacyRelationType(edge)
        if (!type) {
          const raw = String(edge.label ?? edge.relationship_type ?? edge.relation_type ?? edge.type ?? '')
          stats.relationshipsSkipped += 1
          familyStat.relationshipsSkipped += 1
          if (raw && !stats.unknownRelationTypes.includes(raw)) stats.unknownRelationTypes.push(raw)
          if (raw && !familyStat.unknownRelationTypes.includes(raw)) familyStat.unknownRelationTypes.push(raw)
          insertMigrationAudit(database, familyId, 'legacy_relationship_unknown_type', { type: raw })
          continue
        }
        if (!fromId || !toId || fromId === toId) {
          stats.relationshipsSkipped += 1
          familyStat.relationshipsSkipped += 1
          insertMigrationAudit(database, familyId, 'legacy_relationship_missing_endpoint', {
            source: sourceLegacy, target: targetLegacy
          })
          continue
        }
        const existing = queryOne(
          database,
          `SELECT id FROM person_relationships
           WHERE family_id = ? AND from_person_id = ? AND to_person_id = ? AND relation_type = ?`,
          [familyId, fromId, toId, type]
        )
        if (existing) {
          stats.relationshipsSkipped += 1
          familyStat.relationshipsSkipped += 1
          continue
        }
        database.run(
          `INSERT INTO person_relationships (family_id, from_person_id, to_person_id, relation_type, source)
           VALUES (?, ?, ?, ?, 'legacy_migration')`,
          [familyId, fromId, toId, type]
        )
        stats.relationshipsCreated += 1
        familyStat.relationshipsCreated += 1
      }
    }

    insertMigrationAudit(database, familyId, 'family_migrated', familyStat)
  }

  // 3) 旧数据里没有任何人物/关系记录时无需写入审计（familiesScanned=0 表示无旧图谱数据）
  return stats
}

/**
 * 回滚 Schema v5（仅删 v5 新增表 + 移除迁移记录 + user_version 回到 4）。
 * 旧表（users/families/family_memberships/family_data/media_files 等）与旧数据完全不动。
 */
export function rollbackKinshipMigration(database) {
  const versionRow = queryOne(database, 'PRAGMA user_version')
  const currentVersion = versionRow ? Number(versionRow.user_version ?? Object.values(versionRow)[0]) : 0
  const pragma = database.exec('PRAGMA user_version')
  const version = pragma.length && pragma[0].values.length ? Number(pragma[0].values[0][0]) : currentVersion
  if (version !== KINSHIP_SCHEMA_VERSION) {
    throw new Error(`仅支持从 schema v${KINSHIP_SCHEMA_VERSION} 回滚（当前 v${version}）`)
  }
  database.run('BEGIN IMMEDIATE')
  try {
    database.run(`
      DROP TABLE IF EXISTS personal_aliases;
      DROP TABLE IF EXISTS person_relationships;
      DROP TABLE IF EXISTS person_account_links;
      DROP TABLE IF EXISTS kinship_migration_audit;
      DROP TABLE IF EXISTS persons;
      DELETE FROM schema_migrations WHERE version = ${KINSHIP_SCHEMA_VERSION};
      PRAGMA user_version = ${PREVIOUS_SCHEMA_VERSION};
    `)
    database.run('COMMIT')
    return {
      ok: true,
      fromVersion: KINSHIP_SCHEMA_VERSION,
      toVersion: PREVIOUS_SCHEMA_VERSION,
      legacyTablesTouched: false
    }
  } catch (error) {
    try { database.run('ROLLBACK') } catch { /* 保留原始错误 */ }
    throw error
  }
}
