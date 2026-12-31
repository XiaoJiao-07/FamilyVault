// W13 旧图谱数据迁移（Schema v5）兼容性、幂等、失败回滚与可回滚测试。
// 仅使用隔离的内存 SQLite（createMemoryDatabase / rollbackKinshipMigration），绝不触碰真实家庭数据库文件。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryDatabase } from '../server/src/models/database.js'
import {
  CURRENT_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  applyKinshipSchemaMigration,
  applySchema,
  getUserVersion
} from '../server/src/models/schema.js'
import {
  KINSHIP_SCHEMA_VERSION,
  mapLegacyRelationType,
  migrateLegacyKinshipData,
  rollbackKinshipMigration
} from '../server/src/services/kinship/migration.js'
import { listMigrationAudit } from '../server/src/services/kinship/repository.js'

const FIVE_V5_TABLES = ['persons', 'person_account_links', 'person_relationships', 'personal_aliases', 'kinship_migration_audit']

async function createV4MemoryDatabase() {
  const db = await createMemoryDatabase()
  assert.equal(getUserVersion(db), 5)
  const rolled = rollbackKinshipMigration(db)
  assert.equal(rolled.ok, true)
  assert.equal(getUserVersion(db), 4)
  return db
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

function tableExists(db, name) {
  const rows = queryAll(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name])
  return rows.length > 0
}

function insertFamily(db, id, name, inviteCode) {
  db.run('INSERT INTO families (id, name, invite_code, created_by) VALUES (?, ?, ?, 1)', [id, name, inviteCode])
}

function insertUser(db, id, username, displayName = username) {
  db.run(
    'INSERT INTO users (id, username, display_name, password_hash, role) VALUES (?, ?, ?, ?, ?)',
    [id, username, displayName, 'not-a-real-hash', 'member']
  )
}

function putFamilyData(db, familyId, key, value, version = 'v1') {
  db.run(
    'INSERT INTO family_data (family_id, data_key, value, version) VALUES (?, ?, ?, ?)',
    [familyId, key, typeof value === 'string' ? value : JSON.stringify(value), version]
  )
}

function familyDataSnapshot(db, familyId) {
  return queryAll(db, 'SELECT id, family_id, data_key, value, version FROM family_data WHERE family_id = ? ORDER BY id', [familyId])
}

function seedLegacyFamily(db, { familyId = 1, accountUserId = 10 } = {}) {
  insertFamily(db, familyId, '旧数据测试家庭', 'W13LEGACY1')
  insertUser(db, accountUserId, 'w13_legacy_user', '旧账号')
  putFamilyData(db, familyId, 'family_members', [
    { id: 'm1', name: '陈建国', gender: '男', birthYear: 1960, hometown: '杭州', occupation: '教师' },
    { id: 'm2', name: '李秀兰', gender: '女', birthYear: 1962, userId: accountUserId },
    { id: 'm3', name: '陈小军', gender: '未知', birthYear: '1990-05-01' },
    { id: 'm4', name: '无账号人物' },
    { id: 'm5', name: '已故长辈', gender: 'male', deathYear: '2010' },
    { id: 'm6', name: '账号不存在的人物', gender: 'f', userId: 999999 },
    { name: '' }
  ])
  putFamilyData(db, familyId, 'family_relationships', [
    { source: 'm1', target: 'm3', label: '父子' },
    { source: 'm2', target: 'm3', label: '母子' },
    { source: 'm1', target: 'm2', label: '夫妻' },
    { source: 'm3', target: 'm4', label: '兄弟' },
    { source: 'm1', target: 'm4', label: '养父' },
    { source: 'm2', target: 'm4', label: '继母' },
    { source: 'm1', target: 'mX', label: '父子' },
    { source: 'm3', target: 'm4', label: '神秘关系' }
  ])
  // 同一家庭的其他既有数据：迁移必须完全不动
  putFamilyData(db, familyId, 'stories', [{ id: 's1', title: '老照片的故事' }])
  putFamilyData(db, familyId, 'time_capsules', [{ id: 'c1', content: '给未来的信', unlock_date: '2030-01-01' }])
}

test('W13 迁移标签映射：旧图谱关系标签只映射到稳定关系类型，未知返回 null', () => {
  assert.equal(mapLegacyRelationType({ label: '父子' }), 'parent')
  assert.equal(mapLegacyRelationType({ label: '父女' }), 'parent')
  assert.equal(mapLegacyRelationType({ label: '母子' }), 'parent')
  assert.equal(mapLegacyRelationType({ label: '母女' }), 'parent')
  assert.equal(mapLegacyRelationType({ label: '夫妻' }), 'spouse')
  assert.equal(mapLegacyRelationType({ label: '兄弟' }), 'sibling')
  assert.equal(mapLegacyRelationType({ label: '姐妹' }), 'sibling')
  assert.equal(mapLegacyRelationType({ label: '养父' }), 'adoptive_parent')
  assert.equal(mapLegacyRelationType({ label: '继母' }), 'step_parent')
  assert.equal(mapLegacyRelationType({ label: '神秘关系' }), null)
  assert.equal(mapLegacyRelationType({}), null)
  assert.equal(mapLegacyRelationType(null), null)
})

test('W13 迁移：只读派生旧人物/关系，旧 family_data 与旧表原样保留', async () => {
  const db = await createV4MemoryDatabase()
  try {
    seedLegacyFamily(db)
    const before = familyDataSnapshot(db, 1)
    const beforeCounts = {
      families: queryAll(db, 'SELECT COUNT(*) AS c FROM families')[0].c,
      users: queryAll(db, 'SELECT COUNT(*) AS c FROM users')[0].c,
      memberships: queryAll(db, 'SELECT COUNT(*) AS c FROM family_memberships')[0].c,
      familyData: queryAll(db, 'SELECT COUNT(*) AS c FROM family_data')[0].c
    }

    const result = applySchema(db)
    assert.equal(result.fromVersion, 4)
    assert.equal(result.toVersion, 5)
    assert.equal(result.applied, 1)
    assert.equal(getUserVersion(db), CURRENT_SCHEMA_VERSION)
    assert.equal(KINSHIP_SCHEMA_VERSION, 5)
    for (const table of FIVE_V5_TABLES) assert.ok(tableExists(db, table), `缺少 v5 表 ${table}`)

    // 旧数据完全不变（逐行比对 value/version/id）
    assert.deepEqual(familyDataSnapshot(db, 1), before)
    const afterCounts = {
      families: queryAll(db, 'SELECT COUNT(*) AS c FROM families')[0].c,
      users: queryAll(db, 'SELECT COUNT(*) AS c FROM users')[0].c,
      memberships: queryAll(db, 'SELECT COUNT(*) AS c FROM family_memberships')[0].c,
      familyData: queryAll(db, 'SELECT COUNT(*) AS c FROM family_data')[0].c
    }
    assert.deepEqual(afterCounts, beforeCounts)

    // 人物：6 个有效节点，1 个无效节点跳过；性别只按显式值归一化，未知/空为 NULL
    const persons = queryAll(db, 'SELECT * FROM persons WHERE family_id = 1 ORDER BY legacy_member_id')
    assert.equal(persons.length, 6)
    const byLegacy = new Map(persons.map(p => [p.legacy_member_id, p]))
    assert.equal(byLegacy.get('m1').display_name, '陈建国')
    assert.equal(byLegacy.get('m1').gender, 'male')
    assert.equal(byLegacy.get('m1').birth_date, '1960')
    assert.equal(byLegacy.get('m1').is_deceased, 0)
    assert.equal(byLegacy.get('m1').hometown, '杭州')

    assert.equal(byLegacy.get('m2').gender, 'female')
    assert.equal(byLegacy.get('m3').gender, null, "'未知' 必须保持 NULL，绝不推断性别")
    assert.equal(byLegacy.get('m3').birth_date, '1990-05-01')
    assert.equal(byLegacy.get('m4').gender, null)
    assert.equal(byLegacy.get('m4').birth_date, null)
    assert.equal(byLegacy.get('m5').is_deceased, 1)
    assert.equal(byLegacy.get('m5').death_date, '2010')
    assert.equal(byLegacy.get('m6').gender, 'female')

    // 账号-人物关联：只有显式带存在账号 id 的 m2 生成 unconfirmed 关联（等待本人确认）
    const links = queryAll(db, 'SELECT * FROM person_account_links WHERE family_id = 1')
    assert.equal(links.length, 1)
    assert.equal(links[0].link_status, 'unconfirmed')
    assert.equal(links[0].source, 'legacy_migration')
    assert.equal(Number(links[0].user_id), 10)
    assert.equal(Number(links[0].person_id), Number(byLegacy.get('m2').id))
    assert.equal(links[0].linked_at, null)

    // 关系：6 条成功、1 条未知类型跳过、1 条端点缺失跳过；方向与旧 GraphPage 约定一致（父→子）
    const rels = queryAll(db, 'SELECT * FROM person_relationships WHERE family_id = 1 ORDER BY id')
    assert.equal(rels.length, 6)
    const idOf = (legacyId) => Number(byLegacy.get(legacyId).id)
    const relKeys = new Set(rels.map(r => `${r.from_person_id}>${r.to_person_id}:${r.relation_type}`))
    assert.ok(relKeys.has(`${idOf('m1')}>${idOf('m3')}:parent`))
    assert.ok(relKeys.has(`${idOf('m2')}>${idOf('m3')}:parent`))
    assert.ok(relKeys.has(`${idOf('m1')}>${idOf('m2')}:spouse`))
    assert.ok(relKeys.has(`${idOf('m3')}>${idOf('m4')}:sibling`))
    assert.ok(relKeys.has(`${idOf('m1')}>${idOf('m4')}:adoptive_parent`))
    assert.ok(relKeys.has(`${idOf('m2')}>${idOf('m4')}:step_parent`))
    assert.ok(rels.every(r => r.source === 'legacy_migration' && r.status === 'confirmed'))

    // 审计：跳过/待确认项全部留痕，便于人工确认
    const audit = listMigrationAudit(db, 1)
    const actions = audit.map(a => a.action)
    for (const expected of [
      'family_migrated',
      'invalid_member_skipped',
      'legacy_link_unconfirmed',
      'legacy_link_skipped',
      'legacy_relationship_unknown_type',
      'legacy_relationship_missing_endpoint'
    ]) {
      assert.ok(actions.includes(expected), `迁移审计缺少 ${expected}`)
    }
    const skippedLink = audit.find(a => a.action === 'legacy_link_skipped')
    assert.match(skippedLink.detail, /user_not_found/)
    const unknown = audit.find(a => a.action === 'legacy_relationship_unknown_type')
    assert.match(unknown.detail, /神秘关系/)
    const migrated = audit.find(a => a.action === 'family_migrated')
    const stats = JSON.parse(migrated.detail)
    assert.equal(stats.personsCreated, 6)
    assert.equal(stats.invalidMembers, 1)
    assert.equal(stats.relationshipsCreated, 6)
    assert.equal(stats.relationshipsSkipped, 2)
    assert.equal(stats.unconfirmedLinksCreated, 1)
  } finally {
    db.close()
  }
})

test('W13 迁移：重复执行幂等，不产生重复人物/关系/关联', async () => {
  const db = await createMemoryDatabase()
  try {
    // 在 v5 库上直接构造旧数据并执行迁移（模拟迁移函数被再次触发）
    seedLegacyFamily(db)
    const first = migrateLegacyKinshipData(db)
    assert.equal(first.personsCreated, 6)
    assert.equal(first.relationshipsCreated, 6)
    assert.equal(first.unconfirmedLinksCreated, 1)

    const personsAfterFirst = queryAll(db, 'SELECT id, legacy_member_id FROM persons WHERE family_id = 1 ORDER BY id')
    const relsAfterFirst = queryAll(db, 'SELECT id FROM person_relationships WHERE family_id = 1 ORDER BY id')
    const linksAfterFirst = queryAll(db, 'SELECT id FROM person_account_links WHERE family_id = 1 ORDER BY id')

    const second = migrateLegacyKinshipData(db)
    assert.equal(second.personsCreated, 0)
    assert.equal(second.relationshipsCreated, 0)
    assert.equal(second.unconfirmedLinksCreated, 0)
    assert.equal(second.personsSkippedExisting, 6)
    // 第二次执行：m2 关联已存在跳过 + m6 账号不存在跳过 = 2，不会重复创建或重复关联
    assert.equal(second.linksSkipped, 2)

    assert.deepEqual(queryAll(db, 'SELECT id, legacy_member_id FROM persons WHERE family_id = 1 ORDER BY id'), personsAfterFirst)
    assert.deepEqual(queryAll(db, 'SELECT id FROM person_relationships WHERE family_id = 1 ORDER BY id'), relsAfterFirst)
    assert.deepEqual(queryAll(db, 'SELECT id FROM person_account_links WHERE family_id = 1 ORDER BY id'), linksAfterFirst)
  } finally {
    db.close()
  }
})

test('W13 迁移：非法 JSON、无旧数据家庭与缺失家庭不阻断迁移，记录审计', async () => {
  const db = await createMemoryDatabase()
  try {
    insertFamily(db, 2, '损坏数据家庭', 'W13BAD2')
    putFamilyData(db, 2, 'family_members', '{not-valid-json')
    putFamilyData(db, 2, 'family_relationships', '{"also":"not-array"}')
    insertFamily(db, 3, '无旧数据家庭', 'W13EMPTY3')

    const stats = migrateLegacyKinshipData(db)
    assert.equal(stats.familiesScanned, 1, '仅扫描存在旧图谱数据的家庭（无旧数据的家庭 3 不计入）')
    assert.equal(stats.invalidJsonKeys, 1, 'family_relationships 是合法 JSON 但非数组时按空列表处理')
    const persons = queryAll(db, 'SELECT COUNT(*) AS c FROM persons')[0].c
    assert.equal(persons, 0, '损坏/空数据不生成任何人物')
    const audit2 = listMigrationAudit(db, 2).map(a => a.action)
    assert.ok(audit2.includes('invalid_json_family_members'))
    assert.ok(audit2.includes('family_migrated'))
    // 家庭 3 没有任何旧图谱行，不写审计
    assert.equal(listMigrationAudit(db, 3).length, 0)
  } finally {
    db.close()
  }
})

test('W13 可回滚：rollbackKinshipMigration 仅删除 v5 表并回退版本，旧数据保持原样', async () => {
  const db = await createMemoryDatabase()
  try {
    seedLegacyFamily(db)
    const before = familyDataSnapshot(db, 1)
    migrateLegacyKinshipData(db)
    // 额外写入 v5 新数据（个人称呼等）：回滚会丢弃它们，不影响旧表
    const personId = Number(queryAll(db, "SELECT id FROM persons WHERE family_id = 1 AND legacy_member_id = 'm1'")[0].id)
    db.run("INSERT INTO personal_aliases (family_id, owner_user_id, target_person_id, alias) VALUES (1, 10, ?, '老爸')", [personId])
    assert.equal(queryAll(db, 'SELECT COUNT(*) AS c FROM personal_aliases')[0].c, 1)

    const rolled = rollbackKinshipMigration(db)
    assert.deepEqual(rolled, { ok: true, fromVersion: 5, toVersion: 4, legacyTablesTouched: false })
    assert.equal(getUserVersion(db), 4)
    for (const table of FIVE_V5_TABLES) assert.equal(tableExists(db, table), false, `回滚后不应存在 v5 表 ${table}`)
    const migrationRows = queryAll(db, 'SELECT version FROM schema_migrations ORDER BY version').map(r => Number(r.version))
    assert.equal(migrationRows.includes(5), false, '回滚后 schema_migrations 不应保留 v5')
    assert.equal(migrationRows.includes(4), true)
    // 旧数据原样保留
    assert.deepEqual(familyDataSnapshot(db, 1), before)
    assert.equal(queryAll(db, 'SELECT COUNT(*) AS c FROM families')[0].c, 1)
    assert.equal(queryAll(db, 'SELECT COUNT(*) AS c FROM users')[0].c, 1)
    // 非 v5 状态不允许回滚
    assert.throws(() => rollbackKinshipMigration(db), /仅支持从 schema v5 回滚/)
    // 回滚后可重新迁移（v4 → v5）
    const reapplied = applySchema(db)
    assert.equal(reapplied.fromVersion, 4)
    assert.equal(reapplied.toVersion, 5)
    assert.equal(queryAll(db, 'SELECT COUNT(*) AS c FROM persons WHERE family_id = 1')[0].c, 6)
  } finally {
    db.close()
  }
})

test('W13 迁移失败回滚：注入迁移异常 → 整体 ROLLBACK，版本与旧数据不变，不产生半完成数据', async () => {
  const db = await createV4MemoryDatabase()
  try {
    seedLegacyFamily(db)
    const before = familyDataSnapshot(db, 1)
    const failingMigrations = [
      ...SCHEMA_MIGRATIONS.filter(m => m.version < 5),
      {
        version: 5,
        description: '注入失败：迁移中途抛错',
        up(database) {
          // 先真实执行一部分迁移（建表 + 写入 persons/audit），再抛错
          applyKinshipSchemaMigration(database)
          assert.ok(queryAll(database, 'SELECT COUNT(*) AS c FROM persons')[0].c > 0)
          throw new Error('injected-w13-migration-failure')
        }
      }
    ]
    assert.throws(
      () => applySchema(db, { migrations: failingMigrations }),
      /已回滚.*injected-w13-migration-failure/
    )
    assert.equal(getUserVersion(db), 4, '失败后 user_version 必须保持 4')
    for (const table of FIVE_V5_TABLES) {
      assert.equal(tableExists(db, table), false, `失败回滚后不应残留 v5 表 ${table}`)
    }
    assert.deepEqual(familyDataSnapshot(db, 1), before, '失败回滚后旧 family_data 必须完全不变')
    const versions = queryAll(db, 'SELECT version FROM schema_migrations').map(r => Number(r.version))
    assert.equal(versions.includes(5), false)

    // 故障解除后正常升级仍可成功，且数据完整
    const ok = applySchema(db)
    assert.equal(ok.fromVersion, 4)
    assert.equal(ok.toVersion, 5)
    assert.equal(getUserVersion(db), 5)
    assert.equal(queryAll(db, 'SELECT COUNT(*) AS c FROM persons WHERE family_id = 1')[0].c, 6)
    assert.equal(queryAll(db, 'SELECT COUNT(*) AS c FROM person_relationships WHERE family_id = 1')[0].c, 6)
    assert.deepEqual(familyDataSnapshot(db, 1), before)
  } finally {
    db.close()
  }
})

test('W13 Schema 版本保护：数据库版本高于代码支持版本时拒绝降级启动', async () => {
  const db = await createMemoryDatabase()
  try {
    // 模拟当前代码仅支持 v4，而数据库已是 v5
    assert.throws(
      () => applySchema(db, {
        targetVersion: 4,
        migrations: SCHEMA_MIGRATIONS.filter(m => m.version <= 4)
      }),
      /高于当前代码支持的 4/
    )
    assert.equal(getUserVersion(db), 5, '拒绝降级不应修改版本或数据')
  } finally {
    db.close()
  }
})
