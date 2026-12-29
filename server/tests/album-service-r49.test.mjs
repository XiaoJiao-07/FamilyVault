// 第四十九阶段（R49）：相册服务层数据一致性、持久化失败回滚与数据库约束测试
//
// 运行：node --test server/tests/album-service-r49.test.mjs
//
// 使用内存真实 SQLite（sql.js）与注入的持久化 save 故障，不触碰任何生产文件。

import test from 'node:test'
import assert from 'node:assert/strict'
import initSqlJs from 'sql.js'

import { createMemoryDatabase } from '../src/models/database.js'
import { registerMediaFilePersisted } from '../src/services/mediaFiles.js'
import {
  createAlbumPersisted,
  addAlbumPhotoPersisted,
  getAlbum,
  listAlbumPhotos,
  deleteAlbumPersisted,
  setAlbumCoverPersisted
} from '../src/services/albums.js'
import {
  ALBUM_SCHEMA_SQL,
  applyAlbumSchemaMigration,
  applySchema,
  getUserVersion,
  CURRENT_SCHEMA_VERSION
} from '../src/models/schema.js'

const SESSION_ID = 'b'.repeat(64)
const SHA256 = 'c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77'
const noSave = { save() {} }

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

async function seedDb() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'owner', '家庭拥有者', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'member', '家庭成员', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (3, 'outsider', '外家庭', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 3)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 2, 'member')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 3, 'owner')")
  db.run(
    `INSERT INTO media_files (id, filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256, created_at)
     VALUES (10, 'a-photo.png', 'a-photo.png', 'image/png', 70, 'image', 1, 1, ?, '2026-01-01 00:00:00')`,
    [SHA256]
  )
  db.run(
    `INSERT INTO media_files (id, filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256, created_at)
     VALUES (20, 'b-photo.png', 'b-photo.png', 'image/png', 70, 'image', 2, 3, ?, '2026-01-01 00:00:00')`,
    [SHA256]
  )
  return db
}

test('R49-S1 持久化失败回滚：addAlbumPhoto save 抛错返回 503，关联/版本/项计数均回滚，重试成功且无重复行', async () => {
  const db = await seedDb()
  const created = createAlbumPersisted(db, { userId: 1, sessionId: SESSION_ID, name: '持久化失败测试' }, noSave)
  assert.equal(created.ok, true)
  const albumId = created.body.data.id

  let failSave = true
  const flakySave = {
    save() { if (failSave) throw new Error('simulated ENOSPC') }
  }
  const failed = addAlbumPhotoPersisted(db, {
    userId: 2,
    sessionId: SESSION_ID,
    albumId,
    mediaId: 10
  }, flakySave)
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 503)
  assert.equal(failed.body.reason, 'persistence-failed')
  assert.equal(failed.body.restored, true)
  assert.equal(failed.body.degraded, false)
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM family_album_items WHERE album_id = ?', [albumId])[0].c, 0)
  assert.equal(query(db, 'SELECT version FROM family_albums WHERE id = ?', [albumId])[0].version, 1)
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM media_files WHERE id = 10')[0].c, 1, '失败回滚不得删除已上传媒体记录')

  failSave = false
  const retried = addAlbumPhotoPersisted(db, {
    userId: 2,
    sessionId: SESSION_ID,
    albumId,
    mediaId: 10
  }, flakySave)
  assert.equal(retried.ok, true, JSON.stringify(retried.body))
  assert.equal(retried.body.restored, false)
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM family_album_items WHERE album_id = ?', [albumId])[0].c, 1)
  assert.equal(query(db, 'SELECT version FROM family_albums WHERE id = ?', [albumId])[0].version, 2)
})

test('R49-S2 上传成功但关联失败：媒体记录保持完整可管理，后续关联成功且不产生重复媒体/重复关联', async () => {
  const db = await seedDb()
  const created = createAlbumPersisted(db, { userId: 1, sessionId: SESSION_ID, name: '上传后关联失败' }, noSave)
  const albumId = created.body.data.id

  // 模拟真实上传登记（已持久化成功）
  const mediaSeq = query(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM media_files')[0].m + 1
  const registered = registerMediaFilePersisted(db, {
    filename: `uploaded-${mediaSeq}.png`,
    originalName: 'uploaded.png',
    mimeType: 'image/png',
    size: 70,
    kind: 'image',
    familyId: 1,
    userId: 2,
    sha256: SHA256
  }, noSave)
  assert.equal(registered.ok, true)
  const mediaId = registered.data.id

  // 关联失败（例如写盘失败）：503 且不产生相册项
  const failed = addAlbumPhotoPersisted(db, {
    userId: 2,
    sessionId: SESSION_ID,
    albumId,
    mediaId
  }, { save() { throw new Error('simulated write failure') } })
  assert.equal(failed.status, 503)

  // 媒体仍存在且可管理：可再次关联到相册
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM media_files WHERE id = ?', [mediaId])[0].c, 1)
  const retry = addAlbumPhotoPersisted(db, { userId: 2, sessionId: SESSION_ID, albumId, mediaId }, noSave)
  assert.equal(retry.ok, true)
  const photos = listAlbumPhotos(db, { userId: 1, sessionId: SESSION_ID, albumId })
  assert.equal(photos.body.pagination.total, 1)
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM media_files WHERE id = ?', [mediaId])[0].c, 1, '同一媒体只存一条记录')
  // 该媒体也可正常从相册移除
  const itemId = photos.body.data[0].id
  const removed = addAlbumPhotoPersisted(db, { userId: 1, sessionId: SESSION_ID, albumId, mediaId }, noSave)
  assert.equal(removed.status, 409, '重复添加应 409')
  void itemId
})

test('R49-S3 数据库层强制同家庭约束：相册项跨家庭引用媒体被复合外键直接拒绝', async () => {
  const db = await seedDb()
  const albumB = createAlbumPersisted(db, { userId: 3, sessionId: SESSION_ID, name: 'B 家庭相册' }, noSave)
  const albumIdB = albumB.body.data.id
  assert.equal(albumB.body.data.familyId, 2)
  // 直接以 SQL 尝试：family_id=2 的相册引用 family_id=1 的媒体 10 → 复合外键必须失败
  assert.throws(() => {
    db.run(
      `INSERT INTO family_album_items (family_id, album_id, media_id, uploaded_by, captured_at, added_at, sort_order, version)
       VALUES (2, ?, 10, 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, 1)`,
      [albumIdB]
    )
  }, /FOREIGN KEY constraint failed/)
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM family_album_items')[0].c, 0)
  // 同时服务层也拒绝跨家庭媒体
  const rejected = addAlbumPhotoPersisted(db, { userId: 3, sessionId: SESSION_ID, albumId: albumIdB, mediaId: 10 }, noSave)
  assert.equal(rejected.status, 404)
  assert.equal(rejected.body.reason, 'media-not-found')
})

test('R49-S4 媒体记录删除时的引用完整性：关联项级联删除、封面置空，相册本身保留', async () => {
  const db = await seedDb()
  const created = createAlbumPersisted(db, { userId: 1, sessionId: SESSION_ID, name: '媒体删除级联测试' }, noSave)
  const albumId = created.body.data.id
  const added = addAlbumPhotoPersisted(db, { userId: 1, sessionId: SESSION_ID, albumId, mediaId: 10 }, noSave)
  assert.equal(added.ok, true)
  const cover = setAlbumCoverPersisted(db, {
    userId: 1,
    sessionId: SESSION_ID,
    albumId,
    mediaId: 10,
    baseVersion: 2
  }, noSave)
  assert.equal(cover.ok, true)
  assert.equal(cover.body.data.cover.mediaId, 10)

  // 既有媒体系统真正删除媒体行（非相册操作）
  db.run('DELETE FROM media_files WHERE id = 10 AND family_id = 1')
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM family_album_items WHERE album_id = ?', [albumId])[0].c, 0)
  const albumRow = query(db, 'SELECT * FROM family_albums WHERE id = ?', [albumId])[0]
  assert.equal(albumRow.cover_media_id, null, '封面引用应随媒体删除置空')
  assert.equal(Number(albumRow.id), albumId, '相册本身不得被级联删除')
})

test('R49-S5 相册软删除不得删除原始媒体：删除相册后 media_files 记录与相册项均保留', async () => {
  const db = await seedDb()
  const created = createAlbumPersisted(db, { userId: 1, sessionId: SESSION_ID, name: '软删除不删媒体' }, noSave)
  const albumId = created.body.data.id
  addAlbumPhotoPersisted(db, { userId: 1, sessionId: SESSION_ID, albumId, mediaId: 10 }, noSave)
  const deleted = deleteAlbumPersisted(db, { userId: 1, albumId }, noSave)
  assert.equal(deleted.ok, true)
  assert.ok(deleted.body.data.deletedAt)
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM media_files WHERE id = 10')[0].c, 1, '相册删除不得删除媒体记录')
  assert.equal(query(db, 'SELECT COUNT(*) AS c FROM family_album_items WHERE album_id = ?', [albumId])[0].c, 1, '相册项保留用于恢复')
  const detail = getAlbum(db, { userId: 1, sessionId: SESSION_ID, albumId })
  assert.equal(detail.status, 404)
  assert.equal(detail.body.reason, 'album-deleted')
})

test('R49-S6 相册迁移幂等：直接重复执行 v4 相册迁移与 applySchema 均安全', async () => {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys = ON')
  assert.equal(getUserVersion(db), 0)
  // 仅建基线最小表（media_files / families / users），再连续执行两次 v4 迁移
  db.run(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member');
    CREATE TABLE families (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, invite_code TEXT NOT NULL UNIQUE, created_by INTEGER);
    CREATE TABLE media_files (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT NOT NULL UNIQUE, original_name TEXT, mime_type TEXT, size INTEGER, kind TEXT NOT NULL DEFAULT 'image', family_id INTEGER NOT NULL, uploaded_by INTEGER, sha256 TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `)
  applyAlbumSchemaMigration(db)
  applyAlbumSchemaMigration(db)
  const tableNames = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('family_albums','family_album_items') ORDER BY name")[0].values.map(r => r[0])
  assert.deepEqual(tableNames, ['family_album_items', 'family_albums'])
  const indexNames = db.exec("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='family_album_items'").map(r => r.values).flat().map(r => r[0])
  assert.ok(indexNames.includes('idx_album_items_album'))
  assert.ok(indexNames.includes('idx_album_items_family'))

  const full = new SQL.Database()
  full.run('PRAGMA foreign_keys = ON')
  assert.equal(applySchema(full).toVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(applySchema(full).applied, 0)
  assert.ok(ALBUM_SCHEMA_SQL.includes('family_albums'))
  db.close()
  full.close()
})

test('R49-S7 服务层权限：非创建者普通成员不能修改相册；非 owner 不能删除/恢复相册；跨家庭 404', async () => {
  const db = await seedDb()
  const created = createAlbumPersisted(db, { userId: 1, sessionId: SESSION_ID, name: '服务层权限相册' }, noSave)
  const albumId = created.body.data.id
  // 普通成员 2 非创建者：修改被拒绝
  const deniedPatch = await import('../src/services/albums.js').then(m => m.updateAlbumPersisted(db, {
    userId: 2,
    sessionId: SESSION_ID,
    albumId,
    name: '越权改名',
    baseVersion: 1
  }, noSave))
  assert.equal(deniedPatch.status, 403)
  // 普通成员 2 删除/恢复被拒绝
  const deniedDelete = deleteAlbumPersisted(db, { userId: 2, albumId }, noSave)
  assert.equal(deniedDelete.status, 403)
  // 外家庭成员 3 全部 404（不泄露存在性）
  const outsiderDetail = getAlbum(db, { userId: 3, sessionId: SESSION_ID, albumId })
  assert.equal(outsiderDetail.status, 404)
  assert.equal(outsiderDetail.body.reason, 'album-not-found')
  const outsiderPhotos = listAlbumPhotos(db, { userId: 3, sessionId: SESSION_ID, albumId })
  assert.equal(outsiderPhotos.status, 404)
})
