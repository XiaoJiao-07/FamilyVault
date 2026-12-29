// 媒体归档完整性 —— 第六/七轮整改验收测试
//
// 运行：cd server && node --test tests/media-archive.test.mjs
//
// 第七轮起：归档前会真实备份媒体二进制（校验源 SHA-256、临时文件+fsync+校验+不覆盖原子落位），
// 备份失败必须明确失败且不切换 membership；恢复时校验 SHA-256。
// 测试只在系统临时目录创建夹具文件，并使用内存 SQLite，不触碰生产 uploads。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createMemoryDatabase } from '../src/models/database.js'
import { joinFamily, restoreMembershipArchive, listMembershipArchives } from '../src/services/familyJoin.js'
import { sha256File } from '../src/services/mediaIntegrity.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function all(db, sql) {
  const result = db.exec(sql)
  if (!result.length) return []
  const [first] = result
  return first.values.map(row => {
    const obj = {}
    first.columns.forEach((col, i) => { obj[col] = row[i] })
    return obj
  })
}

async function seed(sha256 = null) {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-1', 1)")
  if (sha256) {
    db.run(
      "INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256) VALUES ('a-photo.jpg', '老照片.jpg', 'image/jpeg', 12, 'image', 1, 1, ?)",
      [sha256]
    )
  } else {
    db.run("INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES ('a-photo.jpg', '老照片.jpg', 'image/jpeg', 12, 'image', 1, 1)")
  }
  return db
}

function tempMediaDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-media-'))
}

test('归档前真实备份：校验源 SHA-256 并复制到不可变备份路径，快照含 mediaFiles.sha256 与备份结果', async () => {
  const dir = tempMediaDir()
  const backupDir = path.join(dir, 'backup')
  try {
    const content = Buffer.from('fake-jpeg-01')
    const file = path.join(dir, 'a-photo.jpg')
    fs.writeFileSync(file, content)
    const sha256 = await sha256File(file)

    const db = await seed(sha256)
    const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true, mediaDir: dir, backupDir })
    assert.equal(joined.ok, true, JSON.stringify(joined))

    // 真正产生了二进制备份副本，且内容/哈希一致
    const backupPath = path.join(backupDir, '1', sha256, 'a-photo.jpg')
    assert.equal(fs.existsSync(backupPath), true, '归档前必须真实复制媒体二进制')
    assert.deepEqual(fs.readFileSync(backupPath), content)
    assert.equal(fs.readdirSync(path.dirname(backupPath)).some(name => name.includes('.tmp-')), false, '备份后不得残留临时文件')

    const row = all(db, 'SELECT snapshot FROM family_join_archives WHERE user_id = 1')[0]
    const snapshot = JSON.parse(row.snapshot)
    assert.equal(snapshot.mediaFiles.length, 1)
    assert.equal(snapshot.mediaFiles[0].filename, 'a-photo.jpg')
    assert.equal(snapshot.mediaFiles[0].family_id, 1)
    assert.equal(snapshot.mediaFiles[0].sha256, sha256, '归档快照必须保留持久化 SHA-256')
    assert.equal('binary' in snapshot.mediaFiles[0], false, '归档快照不得内联二进制内容')

    assert.equal(snapshot.mediaManifest.manifestVersion, 1)
    assert.equal(snapshot.mediaManifest.summary.total, 1)
    assert.equal(snapshot.mediaManifest.summary.existsAtArchiveTime, 1)
    assert.equal(snapshot.mediaManifest.summary.missing, 0)
    assert.equal(snapshot.mediaManifest.summary.withRecordedSha256, 1)
    const item = snapshot.mediaManifest.items[0]
    assert.equal(item.recordedSha256, sha256)
    assert.equal(item.backupRelativePath, `media-archive/1/${sha256}/a-photo.jpg`)

    // 第七轮：快照记录实际备份成功结果，且不含绝对路径
    assert.equal(snapshot.mediaBackup.ok, true)
    assert.equal(snapshot.mediaBackup.summary.total, 1)
    assert.equal(snapshot.mediaBackup.summary.backedUp, 1)
    assert.equal(snapshot.mediaBackup.summary.failed, 0)
    assert.equal(snapshot.mediaBackup.items[0].status, 'backed-up')
    assert.equal(snapshot.mediaBackup.items[0].verified, true)
    assert.equal(snapshot.mediaBackup.items[0].created, true)
    assert.equal(snapshot.mediaBackup.items[0].backupRelativePath, `media-archive/1/${sha256}/a-photo.jpg`)
    assert.equal(JSON.stringify(snapshot.mediaBackup).includes(dir), false, '快照不得写入服务器绝对路径')

    // 归档只读源文件：原文件内容不变，记录仍在
    assert.deepEqual(fs.readFileSync(file), content)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('备份失败必须明确失败：源文件缺失时 joinFamily 返回 media-backup-failed，不写归档/不切换 membership', async () => {
  const dir = tempMediaDir()
  const backupDir = path.join(dir, 'backup')
  try {
    const db = await seed('a'.repeat(64))
    const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true, mediaDir: dir, backupDir })
    assert.equal(joined.ok, false)
    assert.equal(joined.reason, 'media-backup-failed')
    assert.equal(joined.status, 409)
    assert.equal(joined.backup.ok, false)
    assert.equal(joined.backup.summary.failed, 1)
    assert.equal(joined.backup.items[0].reason, 'source-missing')

    // 没有任何半完成状态：membership / 数据 / 归档均不变
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
    assert.equal(fs.existsSync(path.join(backupDir, '1')), false, '备份失败不得产生伪造备份文件')
    assert.equal(fs.existsSync(path.join(dir, 'a-photo.jpg')), false, '源文件缺失时不得凭空创建源文件')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('加入 B 再恢复 A：旧家庭 media_files 行与物理文件不被删除/移动/改写，恢复校验哈希并保留备份', async () => {
  const dir = tempMediaDir()
  const backupDir = path.join(dir, 'backup')
  try {
    const content = Buffer.from('fake-jpeg-02')
    const file = path.join(dir, 'a-photo.jpg')
    fs.writeFileSync(file, content)
    const sha256 = await sha256File(file)
    const db = await seed(sha256)

    const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true, mediaDir: dir, backupDir })
    assert.equal(joined.ok, true, JSON.stringify(joined))
    assert.deepEqual(fs.readFileSync(file), content)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)

    const archiveId = listMembershipArchives(db, 1)[0].id
    const restored = restoreMembershipArchive(db, {
      userId: 1,
      archiveId,
      confirmArchive: true,
      mediaDir: dir,
      backupDir
    })
    assert.equal(restored.ok, true, JSON.stringify(restored))
    assert.deepEqual(fs.readFileSync(file), content, '恢复只校验已有文件，不得覆盖/改写原文件')
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files')[0].c, 1)
    assert.equal(fs.existsSync(path.join(backupDir, '1', sha256, 'a-photo.jpg')), true, '备份副本必须保留')

    // 恢复 A 时归档的是离开的 B（B 没有媒体）；原 A 归档快照保持不变
    const restoreArchive = all(db, 'SELECT snapshot, from_family_id FROM family_join_archives WHERE user_id = 1 ORDER BY id DESC')[0]
    assert.equal(restoreArchive.from_family_id, 2)
    const restoreSnapshot = JSON.parse(restoreArchive.snapshot)
    assert.equal(restoreSnapshot.mediaManifest.summary.total, 0)
    const aArchive = JSON.parse(all(db, 'SELECT snapshot FROM family_join_archives WHERE user_id = 1 AND from_family_id = 1')[0].snapshot)
    assert.equal(aArchive.mediaManifest.items[0].existsAtArchiveTime, true)
    assert.equal(aArchive.mediaManifest.items[0].recordedSha256, sha256)
    assert.equal(aArchive.mediaBackup.ok, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('源码核查：家庭加入/恢复服务不直接执行媒体删除/移动，归档前调用真实备份与校验恢复', () => {
  const service = readFileSync(path.join(__dirname, '../src/services/familyJoin.js'), 'utf8')
  for (const op of ['unlinkSync', 'renameSync', 'copyFileSync', 'rmSync', 'DELETE FROM media_files']) {
    assert.equal(service.includes(op), false, `familyJoin 不应直接包含 ${op}`)
  }
  assert.equal(service.includes('media_files'), true, '归档快照应包含 media_files 元数据查询')
  assert.equal(service.includes('mediaManifest'), true, '归档快照应携带只读媒体清单')
  assert.equal(service.includes('mediaBackup'), true, '归档快照应记录真实备份结果')
  for (const needle of ['backupFamilyMediaSync', 'restoreFamilyMediaSync', 'buildMediaArchiveManifest', 'media-backup-failed', 'media-restore-failed']) {
    assert.equal(service.includes(needle), true, `familyJoin 应接入 ${needle}`)
  }
})

test('源码核查：媒体删除必须先持久化删除记录成功，再执行物理文件清理；上传失败只清理本次新文件', () => {
  const upload = readFileSync(path.join(__dirname, '../src/routes/upload.js'), 'utf8')
  const persistAt = upload.indexOf('deleteMediaFilePersisted(')
  const unlinkAt = upload.indexOf('fs.unlinkSync(filePath)', persistAt)
  assert.ok(persistAt > 0 && unlinkAt > persistAt, '物理文件清理必须位于持久化删除成功之后')
  assert.equal(upload.includes('autoSave'), false, '媒体路由不得绕过持久化边界调用 autoSave')
  assert.equal(upload.includes('MEDIA_SECRET'), false, '媒体路由不得自行读取/回退 MEDIA_SECRET')
  for (const needle of [
    'registerMediaFilePersisted',
    'deleteMediaFilePersisted',
    'inspectMediaFile',
    'authorizeMediaAccess',
    'cleanupFailedUpload',
    'backupFamilyMediaSync',
    'restoreFamilyMediaSync',
    'detectMediaSignatureFromFile'
  ]) {
    assert.ok(upload.includes(needle), `媒体路由应接入 ${needle}`)
  }
})
