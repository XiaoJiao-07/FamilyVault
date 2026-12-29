// 第六轮媒体文件完整性、签名归属与持久化边界验收测试
//
// 运行：cd server && node --test tests/media-integrity.test.mjs
//
// 所有测试只在系统临时目录创建夹具文件，不触碰生产 data/uploads；
// 覆盖：
// - SHA-256 / 存在性 / 大小检查与完整性汇总、只读备份清单；
// - 旧库迁移：media_files 幂等新增 sha256 列，不删改既有数据；
// - 签名绑定 filename+familyId+userId+expires，下载时校验当前 membership；
// - 上传登记/删除记录走持久化边界：写盘失败返回 503、回滚记录、不删除既有文件；
// - 删除先持久化成功再清理物理文件；上传失败只清理本次新上传文件；
// - HTTP 路由：上传/读取/完整性/清单/删除/签名失效/内容篡改 409。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import express from 'express'
import jwt from 'jsonwebtoken'
import initSqlJs from 'sql.js'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import { applySchemaMigrations } from '../src/models/schema.js'
import { getJwtSecret } from '../src/config/env.js'
import {
  isSafeMediaFilename,
  resolveMediaPath,
  sha256File,
  inspectMediaFile,
  verifyFamilyMedia,
  buildFamilyMediaManifest,
  buildMediaArchiveManifest
} from '../src/services/mediaIntegrity.js'
import {
  signMediaPath,
  verifyMediaSignature,
  authorizeMediaAccess
} from '../src/services/mediaAccess.js'
import {
  registerMediaFilePersisted,
  deleteMediaFilePersisted
} from '../src/services/mediaFiles.js'
import { createAuthSession } from '../src/services/authSessions.js'
import { createUploadRouter } from '../src/routes/upload.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const JPEG_PREFIX = Buffer.from([0xff, 0xd8, 0xff, 0xe0])

function sidFor(userId) {
  return Number(userId).toString(16).padStart(64, '0')
}

function jpegBytes(text) {
  return Buffer.concat([JPEG_PREFIX, Buffer.from(String(text))])
}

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

function tempDir(prefix = 'fv-media-int-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function seed(db) {
  if (!db) db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  // 第二十阶段：认证与媒体签名绑定服务端会话
  createAuthSession(db, 1, { sid: sidFor(1) })
  createAuthSession(db, 2, { sid: sidFor(2) })
  return db
}

function tokenFor(userId = 1) {
  return jwt.sign(
    { sub: String(userId), username: `u${userId}`, role: 'member', sid: sidFor(userId) },
    getJwtSecret(),
    {
      algorithm: 'HS256',
      expiresIn: '1h',
      issuer: 'familyvault',
      audience: 'familyvault-api'
    }
  )
}

async function withServer(app, fn) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('文件名与路径防护：拒绝穿越、绝对路径、反斜杠、空字节与超长名称', () => {
  for (const bad of ['', '../a.jpg', 'a/b.jpg', 'a\\b.jpg', '..', 'a..jpg', 'name\0.jpg', 'x'.repeat(256), '.hidden/']) {
    assert.equal(isSafeMediaFilename(bad), false, `应拒绝 ${JSON.stringify(bad)}`)
    assert.equal(resolveMediaPath('/tmp/uploads', bad), null)
  }
  assert.equal(isSafeMediaFilename('1734512345678-abcd-1234.jpg'), true)
  const base = path.resolve('/tmp/uploads')
  const resolved = resolveMediaPath(base, 'photo-1.jpg')
  assert.equal(resolved, path.join(base, 'photo-1.jpg'))
  assert.ok(resolved.startsWith(base + path.sep))
})

test('SHA-256 与 inspectMediaFile：ok / unverified / size-mismatch / hash-mismatch / missing', async () => {
  const dir = tempDir()
  try {
    const content = Buffer.from('media-binary-content-v1')
    const file = path.join(dir, 'a.jpg')
    fs.writeFileSync(file, content)
    const digest = await sha256File(file)
    assert.equal(digest, crypto.createHash('sha256').update(content).digest('hex'))

    const ok = await inspectMediaFile(file, { sha256: digest, size: content.length })
    assert.equal(ok.status, 'ok')
    assert.equal(ok.exists, true)
    assert.equal(ok.actualSha256, digest)

    const unverified = await inspectMediaFile(file, { sha256: null, size: content.length })
    assert.equal(unverified.status, 'unverified')
    assert.equal(unverified.recordedSha256, null)

    const sizeMismatch = await inspectMediaFile(file, { sha256: null, size: content.length + 9 })
    assert.equal(sizeMismatch.status, 'size-mismatch')

    const hashMismatch = await inspectMediaFile(file, { sha256: 'f'.repeat(64), size: content.length })
    assert.equal(hashMismatch.status, 'hash-mismatch')

    const missing = await inspectMediaFile(path.join(dir, 'missing.jpg'), { sha256: digest, size: content.length })
    assert.equal(missing.status, 'missing')
    assert.equal(missing.exists, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyFamilyMedia 与 buildFamilyMediaManifest 只读汇总完整性并生成备份清单', async () => {
  const dir = tempDir()
  try {
    const content = Buffer.from('image-bytes')
    const digest = crypto.createHash('sha256').update(content).digest('hex')
    fs.writeFileSync(path.join(dir, 'ok.jpg'), content)
    const db = await seed()

    db.run(
      'INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ['ok.jpg', 'ok.jpg', 'image/jpeg', content.length, 'image', 1, 1, digest]
    )
    db.run(
      'INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ['gone.jpg', 'gone.jpg', 'image/jpeg', 10, 'image', 1, 1, 'a'.repeat(64)]
    )
    db.run(
      'INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['legacy.jpg', 'legacy.jpg', 'image/jpeg', 5, 'image', 1, 1]
    )
    fs.writeFileSync(path.join(dir, 'legacy.jpg'), '12345')

    const report = await verifyFamilyMedia(db, 1, { uploadDir: dir })
    assert.equal(report.summary.total, 3)
    assert.equal(report.summary.ok, 1)
    assert.equal(report.summary.missing, 1)
    assert.equal(report.summary.unverified, 1)
    assert.equal(report.summary.integrityFailed, 1)
    const byName = Object.fromEntries(report.items.map(i => [i.filename, i]))
    assert.equal(byName['ok.jpg'].status, 'ok')
    assert.equal(byName['gone.jpg'].status, 'missing')
    assert.equal(byName['legacy.jpg'].status, 'unverified')
    assert.deepEqual(fs.readdirSync(dir).sort(), ['legacy.jpg', 'ok.jpg'], '完整性检查不得创建/删除文件')

    const manifest = await buildFamilyMediaManifest(db, 1, { uploadDir: dir })
    assert.equal(manifest.manifestVersion, 1)
    assert.equal(manifest.summary.total, 3)
    assert.equal(manifest.summary.backupPending, 2)
    const okItem = manifest.items.find(i => i.filename === 'ok.jpg')
    assert.equal(okItem.storageKey, 'uploads/ok.jpg')
    assert.equal(okItem.backupRelativePath, `media-archive/1/${digest}/ok.jpg`)
    assert.equal(okItem.backupRequired, false)
    const missingItem = manifest.items.find(i => i.filename === 'gone.jpg')
    assert.equal(missingItem.backupRequired, true)
    assert.equal(missingItem.exists, false)

    const archiveView = buildMediaArchiveManifest(all(db, 'SELECT * FROM media_files WHERE family_id = 1'), { uploadDir: dir })
    assert.equal(archiveView.summary.total, 3)
    assert.equal(archiveView.summary.existsAtArchiveTime, 2)
    assert.equal(archiveView.summary.missing, 1)
    assert.equal(archiveView.summary.withRecordedSha256, 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('schema 迁移：旧库 media_files 无 sha256 列时幂等补列，既有记录与数据不变', async () => {
  const SQL = await initSqlJs()
  const raw = new SQL.Database()
  raw.run('CREATE TABLE media_files (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT NOT NULL UNIQUE, original_name TEXT, mime_type TEXT, size INTEGER, kind TEXT NOT NULL DEFAULT \'image\', family_id INTEGER NOT NULL, uploaded_by INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)')
  raw.run("INSERT INTO media_files (filename, family_id, uploaded_by, size) VALUES ('legacy.jpg', 1, 1, 123)")
  assert.equal(raw.exec('PRAGMA table_info(media_files)')[0].values.some(r => r[1] === 'sha256'), false)

  applySchemaMigrations(raw)
  applySchemaMigrations(raw) // 幂等
  const cols = raw.exec('PRAGMA table_info(media_files)')[0].values.map(r => r[1])
  assert.ok(cols.includes('sha256'))
  assert.equal(raw.exec('SELECT filename, size, sha256 FROM media_files')[0].values[0][0], 'legacy.jpg')
  assert.equal(raw.exec('SELECT filename, size, sha256 FROM media_files')[0].values[0][1], 123)
  assert.equal(raw.exec('SELECT filename, size, sha256 FROM media_files')[0].values[0][2], null)

  const fresh = await createMemoryDatabase()
  assert.ok(all(fresh, 'PRAGMA table_info(media_files)').some(c => c.name === 'sha256'))
})

test('签名链接：绑定 filename+familyId+userId+expires，篡改任一字段或过期均失败', async () => {
  const db = await seed()
  const dir = tempDir()
  try {
    assert.throws(() => signMediaPath('a.jpg'), /requires filename, familyId, userId and sessionId/)
    assert.throws(() => signMediaPath('a.jpg', { familyId: 1 }), /requires filename, familyId, userId and sessionId/)
    assert.throws(() => signMediaPath('a.jpg', { familyId: 1, userId: 1 }), /requires filename, familyId, userId and sessionId/)

    const url = signMediaPath('a.jpg', { familyId: 1, userId: 1, sessionId: sidFor(1), ttl: 60000 })
    const parsed = new URL(url, 'http://localhost')
    const q = parsed.searchParams
    const params = {
      filename: 'a.jpg',
      familyId: q.get('f'),
      userId: q.get('u'),
      sessionId: q.get('sid'),
      expires: q.get('e'),
      signature: q.get('s')
    }
    assert.equal(verifyMediaSignature(params), true)
    assert.equal(verifyMediaSignature({ ...params, filename: 'b.jpg' }), false)
    assert.equal(verifyMediaSignature({ ...params, familyId: '2' }), false)
    assert.equal(verifyMediaSignature({ ...params, userId: '2' }), false)
    assert.equal(verifyMediaSignature({ ...params, sessionId: 'f'.repeat(64) }), false)
    assert.equal(verifyMediaSignature({ ...params, expires: String(Number(params.expires) + 1000) }), false)
    assert.equal(verifyMediaSignature({ ...params, signature: params.signature.slice(0, -1) + 'x' }), false)
    assert.equal(verifyMediaSignature({ ...params, expires: String(Date.now() - 1000) }), false)

    db.run("INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES ('a.jpg', 'a.jpg', 'image/jpeg', 3, 'image', 1, 1)")
    const ok = authorizeMediaAccess(db, params)
    assert.equal(ok.ok, true)
    assert.equal(ok.familyId, 1)
    assert.equal(ok.userId, 1)
    assert.equal(ok.row.filename, 'a.jpg')

    // 记录不存在（签名本身有效，但 media_files 无对应记录）→ 404
    const otherUrl = new URL(signMediaPath('other.jpg', { familyId: 1, userId: 1, sessionId: sidFor(1) }), 'http://localhost')
    const absent = authorizeMediaAccess(db, {
      filename: 'other.jpg',
      familyId: otherUrl.searchParams.get('f'),
      userId: otherUrl.searchParams.get('u'),
      sessionId: otherUrl.searchParams.get('sid'),
      expires: otherUrl.searchParams.get('e'),
      signature: otherUrl.searchParams.get('s')
    })
    assert.equal(absent.ok, false)
    assert.equal(absent.status, 404)
    assert.equal(absent.reason, 'media-not-found')

    // 切换家庭后：原签名仍有效，但当前 membership 已不属于该家庭 → 403
    db.run('UPDATE family_memberships SET family_id = 2 WHERE user_id = 1')
    const left = authorizeMediaAccess(db, params)
    assert.equal(left.ok, false)
    assert.equal(left.status, 403)
    assert.equal(left.reason, 'media-family-membership-required')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('registerMediaFilePersisted：成功落盘含 SHA-256；重复 409；参数校验 400；写盘失败 503 且回滚', async () => {
  const db = await seed()
  const sha256 = 'b'.repeat(64)
  const base = {
    filename: 'new-photo.jpg',
    originalName: '新照片.jpg',
    mimeType: 'image/jpeg',
    size: 10,
    kind: 'image',
    familyId: 1,
    userId: 1,
    sha256
  }

  const invalidName = registerMediaFilePersisted(db, { ...base, filename: '../evil.jpg' }, { save() {} })
  assert.equal(invalidName.ok, false)
  assert.equal(invalidName.status, 400)

  const invalidSha = registerMediaFilePersisted(db, { ...base, sha256: 'xyz' }, { save() {} })
  assert.equal(invalidSha.ok, false)
  assert.equal(invalidSha.status, 400)

  const created = registerMediaFilePersisted(db, base, { save() {} })
  assert.equal(created.ok, true)
  assert.equal(created.data.sha256, sha256)
  assert.equal(all(db, "SELECT sha256, family_id FROM media_files WHERE filename = 'new-photo.jpg'")[0].sha256, sha256)

  const duplicate = registerMediaFilePersisted(db, base, { save() {} })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.status, 409)
  assert.equal(all(db, "SELECT COUNT(*) AS c FROM media_files WHERE filename = 'new-photo.jpg'")[0].c, 1)

  const failed = registerMediaFilePersisted(db, { ...base, filename: 'failed-photo.jpg' }, {
    save() { throw new Error('ENOSPC: simulated write failure') }
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 503)
  assert.equal(failed.body.reason, 'persistence-failed')
  assert.equal(failed.body.restored, true)
  assert.equal(all(db, "SELECT COUNT(*) AS c FROM media_files WHERE filename = 'failed-photo.jpg'")[0].c, 0, '写盘失败必须回滚媒体记录')
})

test('deleteMediaFilePersisted：成功才删除记录；写盘失败 503 且记录保留；不存在 404', async () => {
  const db = await seed()
  db.run("INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES ('del.jpg', 'del.jpg', 'image/jpeg', 3, 'image', 1, 1)")

  const notFound = deleteMediaFilePersisted(db, { filename: 'nope.jpg', familyId: 1 }, { save() {} })
  assert.equal(notFound.ok, false)
  assert.equal(notFound.status, 404)

  const failed = deleteMediaFilePersisted(db, { filename: 'del.jpg', familyId: 1 }, {
    save() { throw new Error('EIO: simulated disk failure') }
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 503)
  assert.equal(failed.body.reason, 'persistence-failed')
  assert.equal(all(db, "SELECT COUNT(*) AS c FROM media_files WHERE filename = 'del.jpg'")[0].c, 1, '写盘失败不得删除记录')

  const deleted = deleteMediaFilePersisted(db, { filename: 'del.jpg', familyId: 1 }, { save() {} })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.row.filename, 'del.jpg')
  assert.equal(all(db, "SELECT COUNT(*) AS c FROM media_files WHERE filename = 'del.jpg'")[0].c, 0)
})

function mountUpload(db, dir, persistenceOptions = { save() {} }) {
  const app = express()
  app.use(express.json())
  app.use('/api/upload', createUploadRouter({
    getDatabase: async () => db,
    getUploadDir: () => dir,
    persistenceOptions
  }))
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, message: err.message })
  })
  return app
}

async function uploadImage(base, token, content, filename = 'photo.jpg', mime = 'image/jpeg') {
  const form = new FormData()
  form.append('image', new Blob([content], { type: mime }), filename)
  return fetch(`${base}/api/upload/image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form
  })
}

test('上传→读取→完整性→清单→删除 全链路：SHA-256 落库，读取校验归属与内容，删除先持久化后清理', async () => {
  const db = await seed()
  const dir = tempDir()
  const content = jpegBytes('real-jpeg-bytes-round6')
  const digest = crypto.createHash('sha256').update(content).digest('hex')
  try {
    await withServer(mountUpload(db, dir), async base => {
      const token = tokenFor(1)
      const res = await uploadImage(base, token, content)
      assert.equal(res.status, 200)
      const uploaded = (await res.json()).data
      assert.equal(uploaded.sha256, digest)
      assert.equal(uploaded.familyId, 1)
      assert.match(uploaded.url, /^\/api\/upload\/.+\?f=1&u=1&sid=[a-f0-9]{64}&e=\d+&s=/)
      assert.equal(fs.existsSync(path.join(dir, uploaded.filename)), true)
      assert.equal(all(db, 'SELECT sha256, size FROM media_files WHERE filename = ?', [uploaded.filename])[0].sha256, digest)

      // 读取：有效签名 → 200 且带完整性响应头
      const download = await fetch(`${base}${uploaded.url}`)
      assert.equal(download.status, 200)
      assert.equal(download.headers.get('x-media-sha256'), digest)
      assert.equal(download.headers.get('x-media-integrity'), 'verified')
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), content)

      // 无认证不能下载/列表（上传接口必须认证）
      const anonUpload = await fetch(`${base}/api/upload/image`, { method: 'POST', body: new FormData() })
      assert.equal(anonUpload.status, 401)
      const anonIntegrity = await fetch(`${base}/api/upload/integrity`)
      assert.equal(anonIntegrity.status, 401)

      // 完整性接口
      const integrityRes = await fetch(`${base}/api/upload/integrity`, { headers: { Authorization: `Bearer ${token}` } })
      assert.equal(integrityRes.status, 200)
      const integrity = (await integrityRes.json()).data
      assert.equal(integrity.summary.ok, 1)
      assert.equal(integrity.summary.integrityFailed, 0)

      // 备份清单接口
      const manifestRes = await fetch(`${base}/api/upload/manifest`, { headers: { Authorization: `Bearer ${token}` } })
      assert.equal(manifestRes.status, 200)
      const manifest = (await manifestRes.json()).data
      assert.equal(manifest.summary.total, 1)
      assert.equal(manifest.summary.backupPending, 0)
      assert.equal(manifest.items[0].backupRelativePath, `media-archive/1/${digest}/${uploaded.filename}`)

      // 签名换取仅限本家庭文件
      const signRes = await fetch(`${base}/api/upload/sign?names=${encodeURIComponent(uploaded.filename)}`, {
        headers: { Authorization: `Bearer ${token}` }
      })
      assert.equal(signRes.status, 200)
      const signBody = await signRes.json()
      assert.ok(signBody.urls[uploaded.filename])

      // 删除：持久化成功 → 200，记录与物理文件都移除
      const del = await fetch(`${base}/api/upload/${encodeURIComponent(uploaded.filename)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
      })
      assert.equal(del.status, 200)
      const delBody = await del.json()
      assert.equal(delBody.data.fileRemoved, true)
      assert.equal(delBody.data.cleanupPending, false)
      assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE filename = ?', [uploaded.filename])[0].c, 0)
      assert.equal(fs.existsSync(path.join(dir, uploaded.filename)), false)
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('下载校验：文件内容被篡改返回 409 且不删除文件；切换家庭后签名链接 403', async () => {
  const db = await seed()
  const dir = tempDir()
  const content = jpegBytes('original-picture')
  const digest = crypto.createHash('sha256').update(content).digest('hex')
  try {
    await withServer(mountUpload(db, dir), async base => {
      const token = tokenFor(1)
      const uploaded = (await (await uploadImage(base, token, content)).json()).data
      const filePath = path.join(dir, uploaded.filename)

      // 篡改物理内容
      fs.writeFileSync(filePath, jpegBytes('tampered-picture-different'))
      const tampered = await fetch(`${base}${uploaded.url}`)
      assert.equal(tampered.status, 409)
      const body = await tampered.json()
      assert.equal(body.reason, 'media-integrity-failed')
      assert.equal(body.status, 'hash-mismatch')
      assert.equal(fs.existsSync(filePath), true, '校验失败不得删除文件')

      // 恢复内容，切换到 B 家后旧签名链接失效
      fs.writeFileSync(filePath, content)
      db.run('UPDATE family_memberships SET family_id = 2 WHERE user_id = 1')
      const left = await fetch(`${base}${uploaded.url}`)
      assert.equal(left.status, 403)
      assert.equal((await left.json()).reason, 'media-family-membership-required')

      // 篡改签名 → 403
      db.run('UPDATE family_memberships SET family_id = 1 WHERE user_id = 1')
      const bad = await fetch(`${base}${uploaded.url.replace(/s=[^&]+/, 's=invalid')}`)
      assert.equal(bad.status, 403)
      assert.equal((await bad.json()).reason, 'media-link-invalid')
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('持久化失败边界：上传写盘失败返回 503、清理本次新文件且不影响既有文件；删除写盘失败 503 且文件/记录保留', async () => {
  const db = await seed()
  const dir = tempDir()
  const existingContent = Buffer.from('existing-prod-media')
  const existingName = 'existing-prod.jpg'
  fs.writeFileSync(path.join(dir, existingName), existingContent)
  db.run(
    'INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [existingName, existingName, 'image/jpeg', existingContent.length, 'image', 1, 1]
  )
  try {
    // 上传写盘失败
    await withServer(mountUpload(db, dir, {
      save() { throw new Error('ENOSPC: simulated upload persist failure') }
    }), async base => {
      const token = tokenFor(1)
      const res = await uploadImage(base, token, jpegBytes('new-upload-bytes'))
      assert.equal(res.status, 503)
      const body = await res.json()
      assert.equal(body.reason, 'persistence-failed')
      assert.equal(body.restored, true)

      // 仅剩既有生产文件，本次失败上传的新文件已清理
      assert.deepEqual(fs.readdirSync(dir), [existingName])
      assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files')[0].c, 1)
      assert.deepEqual(fs.readFileSync(path.join(dir, existingName)), existingContent)
    })
    resetPersistenceStateForTests()

    // 删除写盘失败：记录与文件都保留
    await withServer(mountUpload(db, dir, {
      save() { throw new Error('EIO: simulated delete persist failure') }
    }), async base => {
      const res = await fetch(`${base}/api/upload/${existingName}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenFor(1)}` }
      })
      assert.equal(res.status, 503)
      const body = await res.json()
      assert.equal(body.reason, 'persistence-failed')
      assert.equal(fs.existsSync(path.join(dir, existingName)), true, '记录删除未落盘时不得清理物理文件')
      assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE filename = ?', [existingName])[0].c, 1)
      assert.deepEqual(fs.readFileSync(path.join(dir, existingName)), existingContent)
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-2 魔数校验：正常图片通过；伪造 MIME、伪造扩展名、错误魔数均 415 拒绝，仅本次新文件被清理且不伤及既有媒体', async () => {
  const db = await seed()
  const dir = tempDir()
  const pngPrefix = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const pngBytes = text => Buffer.concat([pngPrefix, Buffer.from(String(text))])
  const mp3Prefix = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1')
  const mp3Bytes = text => Buffer.concat([mp3Prefix, Buffer.from(String(text))])
  try {
    await withServer(mountUpload(db, dir), async base => {
      const token = tokenFor(1)

      // 合法 JPEG 与 PNG：扩展名、MIME、魔数三者一致 → 登记成功
      const okJpeg = await uploadImage(base, token, jpegBytes('valid-jpeg'), 'ok.jpg', 'image/jpeg')
      assert.equal(okJpeg.status, 200)
      const jpegData = (await okJpeg.json()).data
      assert.equal(jpegData.kind, 'image')

      const okPng = await uploadImage(base, token, pngBytes('valid-png'), 'ok.png', 'image/png')
      assert.equal(okPng.status, 200)
      const pngData = (await okPng.json()).data
      assert.equal(pngData.sha256, crypto.createHash('sha256').update(pngBytes('valid-png')).digest('hex'))

      const filesAfterValid = fs.readdirSync(dir).sort()
      assert.equal(filesAfterValid.length, 2)
      assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files')[0].c, 2)
      const existingJpeg = fs.readFileSync(path.join(dir, jpegData.filename))

      // 1) 伪造 MIME：真实 JPEG 内容 + .jpg 扩展名，但声明 image/png
      const forgedMime = await uploadImage(base, token, jpegBytes('mime-forged'), 'mime.jpg', 'image/png')
      assert.equal(forgedMime.status, 415)
      const forgedMimeBody = await forgedMime.json()
      assert.equal(forgedMimeBody.success, false)
      assert.equal(forgedMimeBody.reason, 'unsupported-media-type')
      assert.deepEqual(fs.readdirSync(dir).sort(), filesAfterValid, '伪造 MIME 不应留下新文件')

      // 2) 伪造扩展名：真实 PNG 内容伪装成 .jpg + image/jpeg
      const forgedExt = await uploadImage(base, token, pngBytes('ext-forged'), 'fake.jpg', 'image/jpeg')
      assert.equal(forgedExt.status, 415)
      const forgedExtBody = await forgedExt.json()
      assert.equal(forgedExtBody.reason, 'media-type-mismatch')
      assert.equal(forgedExtBody.expected, 'jpeg')
      assert.equal(forgedExtBody.detected, 'png')
      assert.deepEqual(fs.readdirSync(dir).sort(), filesAfterValid, '魔数不匹配时必须清理本次新上传文件')

      // 3) 错误/无魔数：纯文本伪装成 .jpg + image/jpeg
      const wrongMagic = await uploadImage(base, token, Buffer.from('plain text not a jpeg'), 'text.jpg', 'image/jpeg')
      assert.equal(wrongMagic.status, 415)
      const wrongMagicBody = await wrongMagic.json()
      assert.equal(wrongMagicBody.reason, 'media-type-mismatch')
      assert.equal(wrongMagicBody.detected, null)
      assert.deepEqual(fs.readdirSync(dir).sort(), filesAfterValid)

      // 4) 音频路径同样校验：PNG 字节伪装成 .mp3 + audio/mpeg
      const forgedAudioForm = new FormData()
      forgedAudioForm.append('audio', new Blob([pngBytes('audio-forged')], { type: 'audio/mpeg' }), 'voice.mp3')
      const forgedAudio = await fetch(`${base}/api/upload/audio`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: forgedAudioForm
      })
      assert.equal(forgedAudio.status, 415)
      assert.equal((await forgedAudio.json()).reason, 'media-type-mismatch')
      assert.deepEqual(fs.readdirSync(dir).sort(), filesAfterValid)

      // 5) 合法 MP3：扩展名/MIME/魔数一致；duration 过短跳过 ASR，不访问外部服务
      const form = new FormData()
      form.append('duration', '0.1')
      form.append('audio', new Blob([mp3Bytes('valid-mp3')], { type: 'audio/mpeg' }), 'voice.mp3')
      const okAudio = await fetch(`${base}/api/upload/audio`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form
      })
      assert.equal(okAudio.status, 200)
      const audioData = (await okAudio.json()).data
      assert.equal(audioData.kind, 'audio')

      // 所有失败尝试都未触碰既有合法媒体文件与登记记录
      assert.equal(fs.readFileSync(path.join(dir, jpegData.filename)).equals(existingJpeg), true)
      assert.equal(fs.existsSync(path.join(dir, pngData.filename)), true)
      assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files')[0].c, 3)
      assert.deepEqual(
        fs.readdirSync(dir).sort(),
        [...filesAfterValid, audioData.filename].sort()
      )
      assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false)
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
