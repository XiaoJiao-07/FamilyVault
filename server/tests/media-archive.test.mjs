// 媒体归档完整性 —— 第五轮 P1-2 评估与特征化测试
//
// 运行：cd server && node --test tests/media-archive.test.mjs
//
// 本轮不复制、不移动、不删除任何生产媒体文件；测试只在系统临时目录创建夹具文件，
// 并使用内存 SQLite 验证 familyJoin 归档/恢复不会触碰物理文件。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createMemoryDatabase } from '../src/models/database.js'
import { joinFamily, restoreMembershipArchive, listMembershipArchives } from '../src/services/familyJoin.js'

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

async function seed() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-1', 1)")
  db.run("INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES ('a-photo.jpg', '老照片.jpg', 'image/jpeg', 11, 'image', 1, 1)")
  return db
}

test('特征化现状：归档快照包含 media_files 元数据行，但不含二进制副本或 sha256 字段', async () => {
  const db = await seed()
  const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
  assert.equal(joined.ok, true)

  const row = all(db, 'SELECT snapshot FROM family_join_archives WHERE user_id = 1')[0]
  const snapshot = JSON.parse(row.snapshot)
  assert.equal(snapshot.mediaFiles.length, 1)
  assert.equal(snapshot.mediaFiles[0].filename, 'a-photo.jpg')
  assert.equal(snapshot.mediaFiles[0].family_id, 1)
  // 当前缺口：没有哈希、没有存在性、没有副本位置
  assert.equal('sha256' in snapshot.mediaFiles[0], false)
  assert.equal('storageKey' in snapshot.mediaFiles[0], false)
  assert.equal('binary' in snapshot.mediaFiles[0], false)
})

test('特征化现状：加入 B 再恢复 A 期间，旧家庭 media_files 行与物理文件均未被删除/移动/改写', async () => {
  const db = await seed()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-media-'))
  const file = path.join(dir, 'a-photo.jpg')
  const original = Buffer.from('fake-jpeg-01')
  fs.writeFileSync(file, original)
  try {
    const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
    assert.equal(joined.ok, true)
    assert.equal(fs.readFileSync(file).toString('hex'), original.toString('hex'))
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)

    const archiveId = listMembershipArchives(db, 1)[0].id
    const restored = restoreMembershipArchive(db, { userId: 1, archiveId, confirmArchive: true })
    assert.equal(restored.ok, true)
    assert.equal(fs.readFileSync(file).toString('hex'), original.toString('hex'))
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files')[0].c, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('源码核查：家庭加入/恢复服务不执行媒体文件删除、移动、复制操作', () => {
  const service = readFileSync(path.join(__dirname, '../src/services/familyJoin.js'), 'utf8')
  for (const op of ['unlinkSync', 'renameSync', 'copyFileSync', 'rmSync', 'DELETE FROM media_files']) {
    assert.equal(service.includes(op), false, `familyJoin 不应包含 ${op}`)
  }
  assert.equal(service.includes('media_files'), true, '归档快照应包含 media_files 元数据查询')
})

test('已知风险特征化：删除媒体路由仍为先 unlink 物理文件、后删记录与 autoSave', () => {
  const upload = readFileSync(path.join(__dirname, '../src/routes/upload.js'), 'utf8')
  const unlinkAt = upload.indexOf('fs.unlinkSync(filePath)')
  const deleteAt = upload.indexOf("DELETE FROM media_files WHERE id = ?")
  const saveAt = upload.indexOf('autoSave()', deleteAt)
  assert.ok(unlinkAt > 0 && deleteAt > unlinkAt, '现状确认：物理文件删除早于 DB 记录删除')
  assert.ok(saveAt > deleteAt, '现状确认：DB 删除后调用 autoSave，持久化失败可能留下永久缺失文件（待后续两阶段删除方案修复）')
  assert.ok(upload.includes('UPLOAD_DIR'), '媒体使用单一全局上传目录')
})
