// 第七轮 P1-1：媒体二进制真实备份与恢复验收测试
//
// 运行：cd server && node --test tests/media-backup.test.mjs
//
// 覆盖：
// - 备份前校验源文件 SHA-256 / 大小；临时文件完整写入 + fsync + 哈希校验 + 不覆盖原子落位；
// - 已有备份：一致则幂等不重写；不一致返回 backup-conflict 且原文件不被覆盖；
// - 写入/fync 失败：明确失败、清理临时文件、不产生目标文件、源文件不变；
// - 恢复：先校验备份 SHA-256，拒绝覆盖不同内容的目标文件，缺失时正确恢复；
// - 家庭归档：备份失败必须失败且不切换 membership；备份成功可恢复丢失的媒体；
// - HTTP /api/upload/backup 与 /restore：认证、成功与失败明确返回。
//
// 所有文件读写仅在系统临时目录进行，绝不触碰生产 uploads / media-archive。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import express from 'express'
import jwt from 'jsonwebtoken'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import { getJwtSecret } from '../src/config/env.js'
import {
  backupMediaFileSync,
  restoreMediaFileSync,
  backupFamilyMediaSync,
  restoreFamilyMediaSync,
  sha256FileSync
} from '../src/services/mediaIntegrity.js'
import { joinFamily, restoreMembershipArchive, listMembershipArchives } from '../src/services/familyJoin.js'
import { createUploadRouter } from '../src/routes/upload.js'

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

function tempRoot(prefix = 'fv-media-backup-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function writeMedia(dir, filename, content) {
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, filename)
  fs.writeFileSync(filePath, content)
  return { filePath, sha256: sha256(content), size: content.length }
}

function backupPathFor(root, familyId, sha, filename) {
  return path.join(root, String(familyId), sha, filename)
}

function tempArtifactsIn(dir) {
  if (!fs.existsSync(dir)) return []
  const found = []
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.includes('.tmp-')) found.push(full)
    }
  }
  walk(dir)
  return found
}

test('备份真实复制二进制：校验源/临时文件 SHA-256，临时文件原子落位且源文件只读不变；重复备份幂等不重写', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    const content = Buffer.from('binary-backup-content-v1')
    const { filePath, sha256: digest, size } = writeMedia(uploadDir, 'photo.jpg', content)

    const first = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest,
      size
    })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.created, true)
    assert.equal(first.alreadyPresent, false)
    assert.equal(first.verified, true)
    assert.equal(first.noOverwrite, true)
    assert.equal(first.sha256, digest)
    assert.equal(first.backupRelativePath, `media-archive/1/${digest}/photo.jpg`)

    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    assert.equal(fs.existsSync(dest), true)
    assert.deepEqual(fs.readFileSync(dest), content)
    assert.equal(sha256FileSync(dest), digest)
    assert.equal(tempArtifactsIn(backupDir).length, 0, '成功后不得残留临时文件')
    assert.deepEqual(fs.readFileSync(filePath), content, '源媒体文件必须保持只读、原位不变')

    // 幂等：已有正确备份不被重写（mtime 不变）
    const oldTime = new Date('2020-01-02T03:04:05Z')
    fs.utimesSync(dest, oldTime, oldTime)
    const mtimeBefore = fs.statSync(dest).mtimeMs
    const second = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest,
      size
    })
    assert.equal(second.ok, true)
    assert.equal(second.created, false)
    assert.equal(second.alreadyPresent, true)
    assert.equal(second.noOverwrite, true)
    assert.equal(fs.statSync(dest).mtimeMs, mtimeBefore, '已有备份文件不得被覆盖或重写')
    assert.deepEqual(fs.readFileSync(filePath), content)

    const family = backupFamilyMediaSync(await createMemoryDatabaseWithMedia(digest, size), 1, {
      uploadDir,
      backupDir
    })
    assert.equal(family.ok, true, JSON.stringify(family))
    assert.equal(family.summary.total, 1)
    assert.equal(family.summary.alreadyPresent, 1)
    assert.equal(family.summary.backedUp, 0)
    assert.equal(family.summary.failed, 0)
    assert.equal(family.items[0].verified, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

async function createMemoryDatabaseWithMedia(sha256Value, size, { familyId = 1, filename = 'photo.jpg' } = {}) {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  db.run(
    'INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [filename, filename, 'image/jpeg', size, 'image', familyId, 1, sha256Value]
  )
  return db
}

test('备份失败明确返回：源文件缺失/哈希不匹配/大小不匹配/无记录哈希均失败，不创建目标文件', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    const content = Buffer.from('source-content')
    const { filePath, sha256: digest, size } = writeMedia(uploadDir, 'photo.jpg', content)

    const wrongSha = '0'.repeat(64)
    const mismatch = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: wrongSha,
      size
    })
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.status, 409)
    assert.equal(mismatch.reason, 'source-hash-mismatch')
    assert.equal(mismatch.actualSha256, digest)
    assert.equal(fs.existsSync(backupPathFor(backupDir, 1, wrongSha, 'photo.jpg')), false)

    const sizeMismatch = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest,
      size: size + 99
    })
    assert.equal(sizeMismatch.ok, false)
    assert.equal(sizeMismatch.reason, 'source-size-mismatch')

    const missing = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'missing.jpg',
      familyId: 1,
      expectedSha256: digest
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.status, 404)
    assert.equal(missing.reason, 'source-missing')
    assert.equal(fs.existsSync(backupPathFor(backupDir, 1, digest, 'missing.jpg')), false)

    // 历史记录无 sha256：必须明确失败，不能宣称已校验备份
    const legacyDb = await createMemoryDatabase()
    legacyDb.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
    legacyDb.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
    legacyDb.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
    legacyDb.run("INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES ('photo.jpg', 'photo.jpg', 'image/jpeg', ?, 'image', 1, 1)", [size])
    const family = backupFamilyMediaSync(legacyDb, 1, { uploadDir, backupDir })
    assert.equal(family.ok, false)
    assert.equal(family.status, 409)
    assert.equal(family.summary.failed, 1)
    assert.equal(family.items[0].reason, 'missing-recorded-sha256')
    assert.equal(fs.existsSync(path.join(backupDir, '1')), false)

    // 所有失败后源文件仍保持原样
    assert.deepEqual(fs.readFileSync(filePath), content)
    assert.equal(tempArtifactsIn(root).length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('已有目标文件绝不覆盖：内容不一致返回 backup-conflict，已有文件与源文件均保持原样', () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    const content = Buffer.from('new-valid-source-content')
    const { filePath, sha256: digest, size } = writeMedia(uploadDir, 'photo.jpg', content)
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const existingContent = Buffer.from('existing-different-file-must-not-be-overwritten')
    fs.writeFileSync(dest, existingContent)

    const result = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest,
      size
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal(result.reason, 'backup-conflict')
    assert.equal(result.noOverwrite, true)
    assert.deepEqual(fs.readFileSync(dest), existingContent, '冲突时已有目标文件不得被覆盖')
    assert.deepEqual(fs.readFileSync(filePath), content)
    assert.equal(tempArtifactsIn(backupDir).length, 0)

    // 非法路径参数也不会写盘
    const bad = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: '../escape.jpg',
      familyId: 1,
      expectedSha256: digest
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.reason, 'invalid-backup-arguments')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('写入/fsync 故障注入：备份返回 backup-io-error，不产生目标文件并清理临时文件；源文件不动', () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    const content = Buffer.from('io-failure-source-content')
    const { filePath, sha256: digest, size } = writeMedia(uploadDir, 'photo.jpg', content)
    const failingFs = {
      ...fs,
      fsyncSync() { throw new Error('simulated fsync EIO') }
    }
    const result = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest,
      size,
      fsImpl: failingFs
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 503)
    assert.equal(result.reason, 'backup-io-error')
    assert.match(result.error, /simulated fsync EIO/)
    assert.equal(fs.existsSync(backupPathFor(backupDir, 1, digest, 'photo.jpg')), false, '失败时不得落位目标文件')
    assert.equal(tempArtifactsIn(backupDir).length, 0, '失败时必须清理本次临时文件')
    assert.deepEqual(fs.readFileSync(filePath), content, '源媒体文件不得被修改或删除')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('恢复校验 SHA-256：备份损坏时拒绝恢复；目标缺失才写入；目标已有不同内容绝不覆盖；恢复本身不删备份', () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  const restoreDir = path.join(root, 'restored')
  try {
    const content = Buffer.from('restore-source-content')
    const { filePath, sha256: digest, size } = writeMedia(uploadDir, 'photo.jpg', content)
    const backup = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest,
      size
    })
    assert.equal(backup.ok, true)
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')

    // 1) 目标缺失：从备份恢复并校验哈希
    const restored = restoreMediaFileSync({
      backupDir,
      uploadDir: restoreDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest
    })
    assert.equal(restored.ok, true, JSON.stringify(restored))
    assert.equal(restored.restored, true)
    assert.equal(restored.verified, true)
    const restoredPath = path.join(restoreDir, 'photo.jpg')
    assert.deepEqual(fs.readFileSync(restoredPath), content)
    assert.equal(sha256FileSync(restoredPath), digest)
    assert.deepEqual(fs.readFileSync(dest), content, '恢复不得移动/删除备份副本')

    // 2) 目标已存在且一致：幂等，不重写
    const oldTime = new Date('2021-05-06T07:08:09Z')
    fs.utimesSync(restoredPath, oldTime, oldTime)
    const mtimeBefore = fs.statSync(restoredPath).mtimeMs
    const again = restoreMediaFileSync({
      backupDir,
      uploadDir: restoreDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest
    })
    assert.equal(again.ok, true)
    assert.equal(again.restored, false)
    assert.equal(again.alreadyPresent, true)
    assert.equal(fs.statSync(restoredPath).mtimeMs, mtimeBefore)

    // 3) 目标已有不同内容：明确失败且绝不覆盖
    const conflictDir = path.join(root, 'conflict')
    fs.mkdirSync(conflictDir, { recursive: true })
    const conflictPath = path.join(conflictDir, 'photo.jpg')
    const existing = Buffer.from('existing-different-target')
    fs.writeFileSync(conflictPath, existing)
    const conflict = restoreMediaFileSync({
      backupDir,
      uploadDir: conflictDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest
    })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.status, 409)
    assert.equal(conflict.reason, 'restore-target-conflict')
    assert.deepEqual(fs.readFileSync(conflictPath), existing, '恢复不得覆盖已有目标文件')
    assert.equal(tempArtifactsIn(conflictDir).length, 0)

    // 4) 备份内容被篡改：严格校验 SHA-256 失败，不写任何目标文件
    fs.writeFileSync(dest, Buffer.from('tampered-backup-bytes'))
    const verifyFailed = restoreMediaFileSync({
      backupDir,
      uploadDir: path.join(root, 'fresh-target'),
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest
    })
    assert.equal(verifyFailed.ok, false)
    assert.equal(verifyFailed.status, 409)
    assert.equal(verifyFailed.reason, 'backup-hash-mismatch')
    assert.equal(fs.existsSync(path.join(root, 'fresh-target', 'photo.jpg')), false, '哈希校验失败不得写入目标文件')
    assert.equal(tempArtifactsIn(root).length, 0)

    // 原上传文件全程未被删除
    assert.deepEqual(fs.readFileSync(filePath), content)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('家庭归档：源哈希不匹配时明确失败不切换 membership；成功后备份可用于恢复丢失的媒体；冲突恢复不覆盖已有文件', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    const content = Buffer.from('family-archive-media-v1')
    const { filePath, sha256: digest, size } = writeMedia(uploadDir, 'a-photo.jpg', content)
    const db = await createMemoryDatabaseWithMedia(digest, size, { filename: 'a-photo.jpg' })

    // 篡改源文件模拟磁盘损坏：备份必须失败且不能写归档/切换家庭
    const corruptedSameSize = Buffer.alloc(content.length, 0x58)
    fs.writeFileSync(filePath, corruptedSameSize)
    const failed = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.reason, 'media-backup-failed')
    assert.equal(failed.status, 409)
    assert.equal(failed.backup.items[0].reason, 'source-hash-mismatch')
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0)
    assert.equal(fs.existsSync(path.join(backupDir, '1')), false)
    assert.deepEqual(fs.readFileSync(filePath), corruptedSameSize)

    // 恢复正确源内容后归档成功并产生真实备份
    fs.writeFileSync(filePath, content)
    const joined = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(joined.ok, true, JSON.stringify(joined))
    const backupFile = backupPathFor(backupDir, 1, digest, 'a-photo.jpg')
    assert.deepEqual(fs.readFileSync(backupFile), content)
    const snapshot = JSON.parse(all(db, 'SELECT snapshot FROM family_join_archives WHERE user_id = 1')[0].snapshot)
    assert.equal(snapshot.mediaBackup.ok, true)
    assert.equal(snapshot.mediaBackup.summary.backedUp, 1)

    // 模拟上传文件丢失：恢复成员身份时先校验备份 SHA-256，再将缺失媒体恢复到上传目录
    fs.unlinkSync(filePath)
    const archiveId = listMembershipArchives(db, 1)[0].id
    const restored = restoreMembershipArchive(db, {
      userId: 1,
      archiveId,
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(restored.ok, true, JSON.stringify(restored))
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
    assert.equal(fs.existsSync(filePath), true)
    assert.deepEqual(fs.readFileSync(filePath), content, '应从已校验备份恢复丢失的媒体')
    assert.deepEqual(fs.readFileSync(backupFile), content, '恢复不得移动或消耗备份')
    assert.equal(tempArtifactsIn(root).length, 0)

    // 再次加入 B 后把 A 的上传文件改成不同内容；恢复 A 必须明确失败且不覆盖已有文件
    const joinedAgain = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(joinedAgain.ok, true, JSON.stringify(joinedAgain))
    const corruptedContent = Buffer.from('different-upload-content')
    fs.writeFileSync(filePath, corruptedContent)
    const archiveCountBefore = listMembershipArchives(db, 1).length
    const latestArchive = listMembershipArchives(db, 1).find(a => a.fromFamilyId === 1)
    const failedRestore = restoreMembershipArchive(db, {
      userId: 1,
      archiveId: latestArchive.id,
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(failedRestore.ok, false)
    assert.equal(failedRestore.reason, 'media-restore-failed')
    assert.equal(failedRestore.status, 409)
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2, '恢复失败不得切换家庭')
    assert.deepEqual(fs.readFileSync(filePath), corruptedContent, '存在不同内容的目标文件绝不能被备份覆盖')
    assert.equal(listMembershipArchives(db, 1).length, archiveCountBefore, '失败恢复不得追加归档')
    assert.deepEqual(fs.readFileSync(backupFile), content, '备份文件保持不变')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('HTTP 媒体备份/恢复接口：必须登录；成功返回摘要；源损坏/备份缺失明确返回失败', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  try {
    const content = Buffer.from('http-backup-media-content')
    const { filePath, sha256: digest, size } = writeMedia(uploadDir, 'a-photo.jpg', content)
    const db = await createMemoryDatabaseWithMedia(digest, size, { filename: 'a-photo.jpg' })

    const app = express()
    app.use(express.json())
    app.use('/api/upload', createUploadRouter({
      getDatabase: async () => db,
      getUploadDir: () => uploadDir,
      getBackupDir: () => backupDir,
      persistenceOptions: { save() {} }
    }))
    app.use((err, req, res, next) => res.status(err.status || 500).json({ success: false, message: err.message }))

    const server = await new Promise((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
      s.on('error', reject)
    })
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`
    try {
      const token = jwt.sign({ sub: '1', username: 'u1', role: 'member' }, getJwtSecret(), { expiresIn: '1h' })

      const anon = await fetch(`${base}/api/upload/backup`, { method: 'POST' })
      assert.equal(anon.status, 401)
      const anonRestore = await fetch(`${base}/api/upload/restore`, { method: 'POST' })
      assert.equal(anonRestore.status, 401)

      const backupRes = await fetch(`${base}/api/upload/backup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      })
      assert.equal(backupRes.status, 200)
      const backupBody = await backupRes.json()
      assert.equal(backupBody.success, true)
      assert.equal(backupBody.data.summary.backedUp, 1)
      const backupFile = backupPathFor(backupDir, 1, digest, 'a-photo.jpg')
      assert.deepEqual(fs.readFileSync(backupFile), content)

      // 上传文件丢失 → restore 接口校验备份后恢复
      fs.unlinkSync(filePath)
      const restoreRes = await fetch(`${base}/api/upload/restore`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      })
      assert.equal(restoreRes.status, 200)
      const restoreBody = await restoreRes.json()
      assert.equal(restoreBody.success, true)
      assert.equal(restoreBody.data.summary.restored, 1)
      assert.deepEqual(fs.readFileSync(filePath), content)

      // 源文件被篡改 → backup 明确 409 失败，已有正确备份不被覆盖
      const tamperedSameSize = Buffer.alloc(content.length, 0x59)
      fs.writeFileSync(filePath, tamperedSameSize)
      const corruptBackup = await fetch(`${base}/api/upload/backup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      })
      assert.equal(corruptBackup.status, 409)
      const corruptBackupBody = await corruptBackup.json()
      assert.equal(corruptBackupBody.success, false)
      assert.equal(corruptBackupBody.reason, 'media-backup-failed')
      assert.equal(corruptBackupBody.data.items[0].reason, 'source-hash-mismatch')
      assert.deepEqual(fs.readFileSync(backupFile), content)

      // 目标已有不同内容 → restore 明确 409 失败，不覆盖目标文件
      const corruptRestore = await fetch(`${base}/api/upload/restore`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      })
      assert.equal(corruptRestore.status, 409)
      const corruptRestoreBody = await corruptRestore.json()
      assert.equal(corruptRestoreBody.success, false)
      assert.equal(corruptRestoreBody.reason, 'media-restore-failed')
      assert.deepEqual(fs.readFileSync(filePath), tamperedSameSize)
      assert.equal(tempArtifactsIn(root).length, 0)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
