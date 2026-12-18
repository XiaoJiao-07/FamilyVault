// 媒体归档完整性 —— 第六轮整改验收测试
//
// 运行：cd server && node --test tests/media-archive.test.mjs
//
// 本轮不复制、不移动、不删除任何生产媒体文件；测试只在系统临时目录创建夹具文件，
// 并使用内存 SQLite 验证 familyJoin 归档/恢复不会触碰物理文件。
// 第六轮起：归档清单包含已持久化的 SHA-256、存在性与备份相对路径；缺失文件明确标记但不阻断归档。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

test('归档快照包含 mediaFiles.sha256 与 mediaManifest（存在性/大小/备份路径），且不含二进制副本', async () => {
  const dir = tempMediaDir()
  try {
    const content = Buffer.from('fake-jpeg-01')
    const file = path.join(dir, 'a-photo.jpg')
    fs.writeFileSync(file, content)
    const sha256 = await sha256File(file)

    const db = await seed(sha256)
    const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true, mediaDir: dir })
    assert.equal(joined.ok, true)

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
    assert.equal(item.filename, 'a-photo.jpg')
    assert.equal(item.recordedSha256, sha256)
    assert.equal(item.existsAtArchiveTime, true)
    assert.equal(item.sizeAtArchiveTime, content.length)
    assert.equal(item.storageKey, 'uploads/a-photo.jpg')
    assert.equal(item.backupRelativePath, `media-archive/1/${sha256}/a-photo.jpg`)

    // 归档只读：原文件内容不变
    assert.deepEqual(fs.readFileSync(file), content)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('缺失媒体文件不阻断归档：清单明确标记 missing，归档列表暴露 mediaMissingCount', async () => {
  const dir = tempMediaDir()
  try {
    const db = await seed('a'.repeat(64))
    const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true, mediaDir: dir })
    assert.equal(joined.ok, true, '单个媒体文件缺失不应阻断账号加入新家庭')

    const snapshot = JSON.parse(all(db, 'SELECT snapshot FROM family_join_archives WHERE user_id = 1')[0].snapshot)
    assert.equal(snapshot.mediaManifest.summary.missing, 1)
    assert.equal(snapshot.mediaManifest.items[0].existsAtArchiveTime, false)
    assert.equal(snapshot.mediaManifest.items[0].status, 'missing')
    assert.equal(snapshot.mediaManifest.items[0].backupRelativePath, `media-archive/1/${'a'.repeat(64)}/a-photo.jpg`)

    const archives = listMembershipArchives(db, 1)
    assert.equal(archives.length, 1)
    assert.equal(archives[0].mediaMissingCount, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('加入 B 再恢复 A 期间，旧家庭 media_files 行与物理文件均未被删除/移动/改写', async () => {
  const dir = tempMediaDir()
  try {
    const content = Buffer.from('fake-jpeg-02')
    const file = path.join(dir, 'a-photo.jpg')
    fs.writeFileSync(file, content)
    const sha256 = await sha256File(file)
    const db = await seed(sha256)

    const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true, mediaDir: dir })
    assert.equal(joined.ok, true)
    assert.deepEqual(fs.readFileSync(file), content)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)

    const archiveId = listMembershipArchives(db, 1)[0].id
    const restored = restoreMembershipArchive(db, {
      userId: 1,
      archiveId,
      confirmArchive: true,
      mediaDir: dir
    })
    assert.equal(restored.ok, true)
    assert.deepEqual(fs.readFileSync(file), content)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files')[0].c, 1)

    // 恢复 A 时归档的是离开的 B（B 没有媒体）；原 A 归档快照保持不变
    const restoreArchive = all(db, 'SELECT snapshot, from_family_id FROM family_join_archives WHERE user_id = 1 ORDER BY id DESC')[0]
    assert.equal(restoreArchive.from_family_id, 2)
    const restoreSnapshot = JSON.parse(restoreArchive.snapshot)
    assert.equal(restoreSnapshot.mediaManifest.summary.total, 0)
    const aArchive = JSON.parse(all(db, 'SELECT snapshot FROM family_join_archives WHERE user_id = 1 AND from_family_id = 1')[0].snapshot)
    assert.equal(aArchive.mediaManifest.items[0].existsAtArchiveTime, true)
    assert.equal(aArchive.mediaManifest.items[0].recordedSha256, sha256)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('源码核查：家庭加入/恢复服务不执行媒体文件删除、移动、复制操作，且生成只读媒体归档清单', () => {
  const service = readFileSync(path.join(__dirname, '../src/services/familyJoin.js'), 'utf8')
  for (const op of ['unlinkSync', 'renameSync', 'copyFileSync', 'rmSync', 'DELETE FROM media_files']) {
    assert.equal(service.includes(op), false, `familyJoin 不应包含 ${op}`)
  }
  assert.equal(service.includes('media_files'), true, '归档快照应包含 media_files 元数据查询')
  assert.equal(service.includes('mediaManifest'), true, '归档快照应携带只读媒体清单')
  assert.equal(service.includes('buildMediaArchiveManifest'), true)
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
    'cleanupFailedUpload'
  ]) {
    assert.ok(upload.includes(needle), `媒体路由应接入 ${needle}`)
  }
})
