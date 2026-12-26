// 第八轮任务 3：历史媒体 SHA-256 迁移与家庭切换兼容性验收测试
//
// 运行：cd server && node --test tests/media-switch-compat.test.mjs
//
// 覆盖：
// - 模拟旧版本数据库（已有媒体记录但 sha256 为 NULL）执行迁移后补齐哈希；
// - 迁移后真实媒体备份成功，加入新家庭成功；原媒体文件仍在原位置，备份文件内容一致；
// - 对于确实缺失的历史媒体文件，迁移明确失败且家庭切换仍被阻断，绝不假装备份成功；
// - 部分记录可回填、部分缺失时，切换仍被阻断且原家庭数据/成员身份不变。
//
// 所有文件读写仅在系统临时目录进行，数据库使用内存 SQLite，绝不触碰生产 uploads。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import { backfillHistoricalMediaHashes } from '../src/services/mediaHashMigration.js'
import { joinFamily, listMembershipArchives } from '../src/services/familyJoin.js'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function all(db, sql, params = []) {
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

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-switch-compat-'))
}

/** 模拟旧版本数据库：media_files 已存在，历史记录未记录 sha256 */
async function seedLegacyFamily() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-A-1', 1)")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (2, 'family_members', '[{\"id\":2,\"name\":\"B家成员\"}]', 'v-B-1', 2)")
  return db
}

function insertLegacyMedia(db, { filename, size, familyId = 1, uploadedBy = 1 }) {
  db.run(
    `INSERT INTO media_files
       (filename, original_name, mime_type, size, kind, family_id, uploaded_by)
     VALUES (?, ?, 'image/jpeg', ?, 'image', ?, ?)`,
    [filename, '老照片.jpg', size, familyId, uploadedBy]
  )
  return all(db, 'SELECT * FROM media_files WHERE filename = ?', [filename])[0]
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return []
  const result = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else result.push(full)
    }
  }
  walk(dir)
  return result
}

test('旧库历史媒体：迁移补齐 SHA-256 后真实备份成功并可加入新家庭；原文件原位不变、备份内容一致', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('legacy-family-photo-binary-v8')
    const originalPath = path.join(uploadDir, 'legacy-photo.jpg')
    fs.writeFileSync(originalPath, content)
    const expectedSha = sha256(content)

    const db = await seedLegacyFamily()
    const legacy = insertLegacyMedia(db, { filename: 'legacy-photo.jpg', size: content.length })
    assert.equal(legacy.sha256, null, '旧版本记录初始 sha256 为 NULL')
    assert.equal(fs.existsSync(backupDir), false)

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      save() { saveCalls += 1 }
    })
    assert.equal(report.ok, true, JSON.stringify(report))
    assert.equal(saveCalls, 1)
    assert.equal(report.summary.updated, 1)
    assert.equal(report.summary.failed, 0)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['legacy-photo.jpg'])[0].sha256, expectedSha)
    assert.equal(fs.existsSync(backupDir), false, '迁移本身只读源文件，不创建备份/不移动文件')

    // 迁移后执行真实媒体备份
    const joined = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(joined.ok, true, JSON.stringify(joined))
    assert.equal(joined.archivedFrom, 1)

    // 切换成功：membership 到 B 家，旧家庭数据/媒体记录仍保留
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)

    // 原媒体文件仍在原位置且内容不变
    assert.equal(fs.existsSync(originalPath), true, '原媒体文件不得被移动或删除')
    assert.deepEqual(fs.readFileSync(originalPath), content)
    assert.equal(fs.statSync(originalPath).size, content.length)

    // 备份文件真实存在且内容一致
    const backupPath = path.join(backupDir, '1', expectedSha, 'legacy-photo.jpg')
    assert.equal(fs.existsSync(backupPath), true, '归档前必须生成真实二进制备份')
    assert.deepEqual(fs.readFileSync(backupPath), content)
    const backupFiles = listFilesRecursive(backupDir)
    assert.deepEqual(backupFiles, [backupPath], '备份目录只包含校验一致的不可变副本')
    assert.equal(backupFiles.some(file => file.includes('.tmp-')), false, '备份后不得残留临时文件')

    // 服务端归档快照记录备份成功与已持久化 SHA-256
    const archives = listMembershipArchives(db, 1)
    assert.equal(archives.length, 1)
    assert.equal(archives[0].fromFamilyId, 1)
    assert.equal(archives[0].mediaCount, 1)
    assert.equal(archives[0].mediaBackupOk, true)
    const archiveRow = all(db, 'SELECT snapshot FROM family_join_archives WHERE user_id = 1')[0]
    const snapshot = JSON.parse(archiveRow.snapshot)
    assert.equal(snapshot.mediaFiles[0].sha256, expectedSha)
    assert.equal(snapshot.mediaBackup.ok, true)
    assert.equal(snapshot.mediaBackup.items[0].status, 'backed-up')
    assert.equal(snapshot.mediaBackup.items[0].verified, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('历史媒体文件确实缺失：迁移明确失败，家庭切换仍被阻断，不假装备份成功', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const db = await seedLegacyFamily()
    insertLegacyMedia(db, { filename: 'missing-legacy.jpg', size: 42 })

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      save() { saveCalls += 1 }
    })
    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(saveCalls, 0)
    assert.equal(report.summary.updated, 0)
    assert.equal(report.summary.failed, 1)
    assert.equal(report.items[0].reason, 'source-missing')
    assert.equal(report.items[0].verified, false)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['missing-legacy.jpg'])[0].sha256, null)

    const joined = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(joined.ok, false)
    assert.equal(joined.reason, 'media-backup-failed')
    assert.equal(joined.backup.ok, false)
    assert.equal(joined.backup.summary.failed, 1)

    // 切换必须被阻断：成员身份、归档、旧家庭数据均不变；没有产生任何备份文件
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['missing-legacy.jpg'])[0].sha256, null)
    assert.deepEqual(listFilesRecursive(backupDir), [], '缺失文件不得生成任何伪造/空备份')
    assert.deepEqual(fs.readdirSync(uploadDir), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('部分历史媒体可回填、部分缺失：缺失项保持未验证并阻断切换，已成功回填项的原文件不受影响', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const goodContent = Buffer.from('partial-history-good-photo')
    const goodPath = path.join(uploadDir, 'present.jpg')
    fs.writeFileSync(goodPath, goodContent)
    const expectedGoodSha = sha256(goodContent)

    const db = await seedLegacyFamily()
    insertLegacyMedia(db, { filename: 'present.jpg', size: goodContent.length })
    insertLegacyMedia(db, { filename: 'absent.jpg', size: 100 })

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      save() { saveCalls += 1 }
    })
    assert.equal(report.ok, false)
    assert.equal(saveCalls, 1)
    assert.equal(report.summary.updated, 1)
    assert.equal(report.summary.failed, 1)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['present.jpg'])[0].sha256, expectedGoodSha)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['absent.jpg'])[0].sha256, null)

    const joined = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(joined.ok, false)
    assert.equal(joined.reason, 'media-backup-failed')
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0)
    assert.deepEqual(fs.readFileSync(goodPath), goodContent, '已回填成功的原媒体文件仍原位不动')

    // 缺失项绝不会被标记为已验证或写入伪造哈希
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['absent.jpg'])[0].sha256, null)
    const backupFiles = listFilesRecursive(backupDir)
    assert.equal(backupFiles.some(file => file.includes('absent.jpg')), false, '缺失文件不得出现伪造备份')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
