// 第十一阶段 P1：数据库 Schema 版本控制与跨版本升级兼容性测试
//
// 运行：node --test server/tests/schema-migration-compat.test.mjs
//
// 覆盖：
// - 明确当前 Schema 版本（CURRENT_SCHEMA_VERSION=5）、user_version 与 schema_migrations 审计表；
// - 旧版本数据库 fixture（schema v1：无 sha256 列、无 family_join_archives、无 auth_sessions、user_version=0）升级到当前版本；
// - v2 旧库（无 auth_sessions 表）升级到 v3 自动补齐会话表；
// - 旧用户/家庭/家庭数据/历史媒体记录完整保留；
// - 重复启动（多次 applySchema）不重复执行迁移、数据不变；
// - 迁移失败整体回滚，不产生半完成数据库（内存与磁盘原文件均不变）；
// - 数据库版本高于当前代码支持版本时拒绝降级启动。
//
// 所有数据库均在内存或系统临时目录 fixture 中操作，不访问生产数据库。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import initSqlJs from 'sql.js'

import {
  CURRENT_SCHEMA_VERSION,
  BASELINE_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  SCHEMA_SQL,
  applySchema,
  getUserVersion
} from '../src/models/schema.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_SQL = fs.readFileSync(path.join(__dirname, 'fixtures', 'legacy-schema-v1.sql'), 'utf8')

function query(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    stmt.bind(params)
    const rows = []
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

function columns(db, table) {
  return db.exec(`PRAGMA table_info(${table})`)[0]?.values.map(row => row[1]) || []
}

function tableExists(db, table) {
  return query(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]).length > 0
}

async function loadLegacyFixture() {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys = ON')
  db.run(FIXTURE_SQL)
  return { SQL, db }
}

test('Schema 版本机制：全新库创建后记录当前版本、审计表与重复启动幂等', async () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 5)
  assert.equal(BASELINE_SCHEMA_VERSION, 1)
  assert.deepEqual(SCHEMA_MIGRATIONS.map(m => m.version), [2, 3, 4, 5])

  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys = ON')
  assert.equal(getUserVersion(db), 0)

  const first = applySchema(db)
  assert.equal(first.fromVersion, 0)
  assert.equal(first.toVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(first.applied, 4)
  assert.equal(getUserVersion(db), CURRENT_SCHEMA_VERSION)
  assert.ok(columns(db, 'media_files').includes('sha256'))
  assert.equal(tableExists(db, 'family_join_archives'), true)
  assert.equal(tableExists(db, 'auth_sessions'), true)
  assert.equal(tableExists(db, 'family_albums'), true)
  assert.equal(tableExists(db, 'family_album_items'), true)
    for (const table of ['persons', 'person_account_links', 'person_relationships', 'personal_aliases', 'kinship_migration_audit']) {
      assert.equal(tableExists(db, table), true, `v5 missing ${table}`)
    }
  assert.equal(tableExists(db, 'schema_migrations'), true)
  const appliedRows = query(db, 'SELECT version, description FROM schema_migrations ORDER BY version')
  assert.equal(appliedRows.length, 4)
  assert.deepEqual(appliedRows.map(r => r.version), [2, 3, 4, 5])

  // 重复启动：版本已达标，不再执行迁移、不重复插入审计记录
  const second = applySchema(db)
  assert.equal(second.fromVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(second.applied, 0)
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations')[0].c, 4)
  assert.equal(getUserVersion(db), CURRENT_SCHEMA_VERSION)
  db.close()
})

test('旧版本 fixture（v1，user_version=0）升级到当前版本：旧用户/家庭/家庭数据/媒体记录完整保留', async () => {
  const { SQL, db } = await loadLegacyFixture()
  try {
    // fixture 初始状态确实为旧版本：无 sha256 列、无 family_join_archives、无版本记录
    assert.equal(tableExists(db, 'users'), true)
    assert.equal(columns(db, 'media_files').includes('sha256'), false)
    assert.equal(tableExists(db, 'family_join_archives'), false)
    assert.equal(tableExists(db, 'auth_sessions'), false)
    assert.equal(tableExists(db, 'schema_migrations'), false)
    assert.equal(getUserVersion(db), 0)

    const beforeUsers = query(db, 'SELECT id, username, display_name, password_hash, role FROM users ORDER BY id')
    const beforeFamilies = query(db, 'SELECT id, name, invite_code, created_by FROM families ORDER BY id')
    const beforeMemberships = query(db, 'SELECT family_id, user_id, role FROM family_memberships ORDER BY id')
    const beforeData = query(db, 'SELECT family_id, data_key, value, version, updated_by FROM family_data ORDER BY id')
    const beforeMedia = query(db, 'SELECT id, filename, original_name, mime_type, size, kind, family_id, uploaded_by FROM media_files ORDER BY id')

    const result = applySchema(db)
    assert.equal(result.fromVersion, 0)
    assert.equal(result.toVersion, CURRENT_SCHEMA_VERSION)
    assert.equal(result.applied, 4)
    assert.equal(getUserVersion(db), CURRENT_SCHEMA_VERSION)

    // 迁移新增的结构
    assert.ok(columns(db, 'media_files').includes('sha256'))
    assert.equal(tableExists(db, 'family_join_archives'), true)
    assert.equal(tableExists(db, 'auth_sessions'), true)
    assert.equal(tableExists(db, 'family_albums'), true)
    assert.equal(tableExists(db, 'family_album_items'), true)
    for (const table of ['persons', 'person_account_links', 'person_relationships', 'personal_aliases', 'kinship_migration_audit']) {
      assert.equal(tableExists(db, table), true, `v5 missing ${table}`)
    }
    assert.equal(tableExists(db, 'interviewees'), true, '缺失的基线表应由 SCHEMA_SQL 补齐')
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 2')[0].c, 1)
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 3')[0].c, 1)
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 4')[0].c, 1)
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 5')[0].c, 1)

    // 旧数据完整保留，字段不丢失
    assert.deepEqual(query(db, 'SELECT id, username, display_name, password_hash, role FROM users ORDER BY id'), beforeUsers)
    assert.deepEqual(query(db, 'SELECT id, name, invite_code, created_by FROM families ORDER BY id'), beforeFamilies)
    assert.deepEqual(query(db, 'SELECT family_id, user_id, role FROM family_memberships ORDER BY id'), beforeMemberships)
    assert.deepEqual(query(db, 'SELECT family_id, data_key, value, version, updated_by FROM family_data ORDER BY id'), beforeData)
    assert.deepEqual(
      query(db, 'SELECT id, filename, original_name, mime_type, size, kind, family_id, uploaded_by FROM media_files ORDER BY id'),
      beforeMedia
    )
    // 历史媒体 sha256 保持 NULL（Schema 迁移本身不伪造哈希，由启动回填任务校验真实文件后写入）
    assert.equal(query(db, 'SELECT sha256 FROM media_files WHERE id = 1')[0].sha256, null)

    // 重复启动：不重复执行迁移、不重复记录，数据保持不变
    const again = applySchema(db)
    assert.equal(again.fromVersion, CURRENT_SCHEMA_VERSION)
    assert.equal(again.applied, 0)
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations')[0].c, 4)
    assert.deepEqual(query(db, 'SELECT family_id, data_key, value, version, updated_by FROM family_data ORDER BY id'), beforeData)
    assert.deepEqual(
      query(db, 'SELECT id, filename, size, sha256 FROM media_files ORDER BY id'),
      [{ id: 1, filename: 'legacy-photo.png', size: 68, sha256: null }]
    )
  } finally {
    db.close()
  }
})

test('重复启动不重复执行迁移函数（自定义迁移计数器在版本达标后不再调用）', async () => {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  let calls = 0
  const migrations = [{
    version: 2,
    description: 'counter-migration',
    up() { calls += 1 }
  }]
  try {
    applySchema(db, { migrations })
    assert.equal(calls, 1)
    applySchema(db, { migrations })
    applySchema(db, { migrations })
    assert.equal(calls, 1, '版本达标后的重复启动不得再次执行迁移')
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 2')[0].c, 1)
  } finally {
    db.close()
  }
})

test('迁移失败整体回滚：不产生半完成数据库，磁盘原文件字节不变', async () => {
  const SQL = await initSqlJs()
  const fixtureDb = new SQL.Database()
  fixtureDb.run(FIXTURE_SQL)
  const originalBytes = Buffer.from(fixtureDb.export())
  fixtureDb.close()

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-schema-failure-'))
  const dbFile = path.join(root, 'database.sqlite')
  try {
    fs.writeFileSync(dbFile, originalBytes)
    const diskBefore = fs.readFileSync(dbFile)

    const db = new SQL.Database(originalBytes)
    const memoryBefore = Buffer.from(db.export())
    const failingMigrations = [{
      version: 2,
      description: 'injected-failure',
      up(handle) {
        // 先执行部分 DDL，再抛错，验证整个事务回滚
        handle.run('ALTER TABLE media_files ADD COLUMN half_done TEXT')
        handle.run('CREATE TABLE half_done_table (id INTEGER PRIMARY KEY)')
        throw new Error('injected migration failure')
      }
    }]

    assert.throws(
      () => applySchema(db, { migrations: failingMigrations }),
      /数据库 Schema 迁移失败|injected migration failure/
    )

    // 内存数据库必须完全回滚到迁移前
    assert.equal(getUserVersion(db), 0)
    assert.equal(tableExists(db, 'half_done_table'), false, '迁移中新建的表必须回滚')
    assert.equal(tableExists(db, 'family_join_archives'), false, 'SCHEMA_SQL 建表必须随事务回滚')
    assert.equal(tableExists(db, 'schema_migrations'), false, '迁移审计表必须回滚')
    assert.equal(columns(db, 'media_files').includes('sha256'), false)
    assert.equal(columns(db, 'media_files').includes('half_done'), false)
    assert.equal(query(db, 'SELECT filename, size FROM media_files')[0].filename, 'legacy-photo.png')
    const memoryAfter = Buffer.from(db.export())
    assert.equal(Buffer.compare(memoryAfter, memoryBefore), 0, '回滚后内存数据库应与迁移前字节一致')

    // 迁移失败不会触发保存，磁盘原文件保持原样（未产生半完成数据库）
    assert.equal(fs.readFileSync(dbFile).equals(diskBefore), true)
    assert.equal(fs.existsSync(`${dbFile}.tmp`), false)
    db.close()

    // 重新从磁盘原文件恢复并执行正式迁移仍可成功，证明失败未污染原库
    const db2 = new SQL.Database(fs.readFileSync(dbFile))
    const applied = applySchema(db2)
    assert.equal(applied.applied, 4)
    assert.equal(getUserVersion(db2), CURRENT_SCHEMA_VERSION)
    assert.ok(columns(db2, 'media_files').includes('sha256'))
    assert.equal(tableExists(db2, 'auth_sessions'), true)
    assert.equal(query(db2, 'SELECT COUNT(*) AS c FROM users')[0].c, 2)
    db2.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('v2 旧库（user_version=2、无 auth_sessions/相册表）升级到 v5：自动补齐会话表与相册表且旧数据完整保留', async () => {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys = ON')
  db.run(SCHEMA_SQL)
  db.run('DROP TABLE family_album_items')
  db.run('DROP TABLE family_albums')
  db.run('DROP TABLE auth_sessions')
  db.run('PRAGMA user_version = 2')
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'legacy', '旧用户', 'x', 'admin')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, '旧家庭', 'LEGACY01', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  const beforeUsers = query(db, 'SELECT id, username, display_name, password_hash, role FROM users')
  const beforeFamilies = query(db, 'SELECT id, name, invite_code, created_by FROM families')
  try {
    assert.equal(tableExists(db, 'auth_sessions'), false)
    assert.equal(tableExists(db, 'family_albums'), false)
    assert.equal(tableExists(db, 'family_album_items'), false)
    const result = applySchema(db)
    assert.equal(result.fromVersion, 2)
    assert.equal(result.toVersion, CURRENT_SCHEMA_VERSION)
    assert.equal(result.applied, 3)
    assert.equal(getUserVersion(db), CURRENT_SCHEMA_VERSION)
    assert.equal(tableExists(db, 'auth_sessions'), true)
    assert.ok(columns(db, 'auth_sessions').includes('revoked_at'))
    assert.equal(tableExists(db, 'family_albums'), true)
    assert.equal(tableExists(db, 'family_album_items'), true)
    for (const table of ['persons', 'person_account_links', 'person_relationships', 'personal_aliases', 'kinship_migration_audit']) {
      assert.equal(tableExists(db, table), true, `v5 missing ${table}`)
    }
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 3')[0].c, 1)
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 4')[0].c, 1)
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 5')[0].c, 1)
    assert.deepEqual(query(db, 'SELECT id, username, display_name, password_hash, role FROM users'), beforeUsers)
    assert.deepEqual(query(db, 'SELECT id, name, invite_code, created_by FROM families'), beforeFamilies)
  } finally {
    db.close()
  }
})

test('v3 旧库（user_version=3、无相册表）升级到 v5：新增相册表且旧数据与媒体记录完整保留、重复启动幂等', async () => {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys = ON')
  db.run(SCHEMA_SQL)
  db.run('DROP TABLE family_album_items')
  db.run('DROP TABLE family_albums')
  db.run('PRAGMA user_version = 3')
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'legacy', '旧用户', 'x', 'owner')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, '旧家庭', 'LEGACY03', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO media_files (id, filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES (1, 'old.png', 'old.png', 'image/png', 70, 'image', 1, 1)")
  const beforeMedia = query(db, 'SELECT id, filename, family_id, kind FROM media_files')
  try {
    assert.equal(tableExists(db, 'family_albums'), false)
    assert.equal(tableExists(db, 'family_album_items'), false)
    const result = applySchema(db)
    assert.equal(result.fromVersion, 3)
    assert.equal(result.toVersion, 5)
    assert.equal(result.applied, 2)
    assert.equal(getUserVersion(db), 5)
    assert.equal(tableExists(db, 'family_albums'), true)
    assert.equal(tableExists(db, 'family_album_items'), true)
    for (const table of ['persons', 'person_account_links', 'person_relationships', 'personal_aliases', 'kinship_migration_audit']) {
      assert.equal(tableExists(db, table), true, `v5 missing ${table}`)
    }
    assert.equal(tableExists(db, 'auth_sessions'), true, 'v3 既有会话表不得丢失')
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 4')[0].c, 1)
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 5')[0].c, 1)
    assert.deepEqual(query(db, 'SELECT id, filename, family_id, kind FROM media_files'), beforeMedia)
    const again = applySchema(db)
    assert.equal(again.applied, 0)
    assert.equal(getUserVersion(db), 5)
    // 该库由 SCHEMA_SQL 直接构造，既有迁移历史未被写入，故此处仅本次 v4/v5 迁移留痕 2 条
    assert.equal(query(db, 'SELECT COUNT(*) AS c FROM schema_migrations')[0].c, 2)
    assert.deepEqual(query(db, 'SELECT id, filename, family_id, kind FROM media_files'), beforeMedia)
  } finally {
    db.close()
  }
})

test('数据库版本高于当前代码支持版本：拒绝降级启动且不修改数据库', async () => {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  try {
    db.run('PRAGMA user_version = 99')
    assert.throws(
      () => applySchema(db),
      /高于当前代码支持|拒绝降级启动/
    )
    assert.equal(getUserVersion(db), 99)
    assert.equal(tableExists(db, 'users'), false)
  } finally {
    db.close()
  }
})
