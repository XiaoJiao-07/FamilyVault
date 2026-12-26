// 第十五阶段：Multer 安全升级与上传链路专项审计测试
//
// 运行：node --test server/tests/upload-chain-audit.test.mjs
//
// 覆盖：
// - Multer 实际安装版本 >= 2.5.0（package.json / package-lock / node_modules 一致，且无 1.x 弃用标记）；
// - 图片/音频合法上传、SHA-256、签名下载、完整性、真实备份、缺失恢复全链路；
// - 扩展名/MIME/魔数非法类型拒绝与本次新文件清理；
// - 文件大小超限 413、超限不残留磁盘文件；
// - 恶意 multipart：错误字段名、重复文件、超量字段、超大字段值、超长/嵌套/大数组下标字段名、
//   __proto__/constructor 原型污染尝试、畸形 boundary/part header、非 multipart 请求；
// - 客户端上传中断（客户端断开）后部分写入文件被清理、数据库无记录、服务仍可继续上传；
// - 持久化落盘失败 503 时清理本次新文件。
//
// 所有文件读写仅在系统临时目录；不触碰生产数据/媒体，不操作真实用户进程。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import express from 'express'
import jwt from 'jsonwebtoken'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import { getJwtSecret } from '../src/config/env.js'
import { createAuthSession } from '../src/services/authSessions.js'
import { createUploadRouter } from '../src/routes/upload.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '../..')
const require = createRequire(import.meta.url)
const SID_U1 = '1'.repeat(64)

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG = Buffer.concat([
  PNG_MAGIC,
  Buffer.from('0000000d49484452000000010000000108060000001f15c489', 'hex'),
  Buffer.from('0000000049454e44ae426082', 'hex')
])
const WAV = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVE', 'latin1'),
  Buffer.from('fmt ', 'latin1')
])

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function tempDir(prefix = 'fv-upload-audit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

async function seed() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  createAuthSession(db, 1, { sid: SID_U1 })
  return db
}

function tokenFor(userId = 1) {
  return jwt.sign(
    { sub: String(userId), username: `u${userId}`, role: 'member', sid: SID_U1 },
    getJwtSecret(),
    {
      algorithm: 'HS256',
      expiresIn: '1h',
      issuer: 'familyvault',
      audience: 'familyvault-api'
    }
  )
}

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

function mediaCount(db) {
  return all(db, 'SELECT COUNT(*) AS c FROM media_files')[0].c
}

function mountUpload(db, uploadDir, backupDir, persistenceOptions = { save() {} }) {
  const app = express()
  app.get('/health', (req, res) => res.json({ status: 'ok' }))
  app.use('/api/upload', createUploadRouter({
    getDatabase: async () => db,
    getUploadDir: () => uploadDir,
    getBackupDir: () => backupDir,
    persistenceOptions
  }))
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err)
    res.status(err.status || 500).json({ success: false, message: err.message || 'error' })
  })
  return app
}

async function withServer(app, fn) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`, port)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
}

async function uploadForm(base, token, { field = 'image', bytes = PNG, filename = 'photo.png', type = 'image/png', extraFields = [] } = {}) {
  const form = new FormData()
  for (const [k, v] of extraFields) form.append(k, v)
  form.append(field, new Blob([bytes], { type }), filename)
  const res = await fetch(`${base}/api/upload/image`, {
    method: 'POST',
    headers: authHeaders(token),
    body: form
  })
  let body = null
  try { body = await res.json() } catch { /* ignore */ }
  return { res, body }
}

async function jsonApi(base, token, pathname, method = 'GET') {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: authHeaders(token)
  })
  let body = null
  try { body = await res.json() } catch { /* ignore */ }
  return { status: res.status, body }
}

function rawHttpRequest(port, { method = 'POST', pathname = '/api/upload/image', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, res => {
      const chunks = []
      res.on('data', d => chunks.push(d))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* ignore */ }
        resolve({ status: res.statusCode, text, json })
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function waitFor(predicate, timeoutMs = 5000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  return false
}

test('Multer 已升级到 >= 2.5.0，锁文件/依赖声明/实际安装一致且无 1.x 弃用标记', () => {
  const serverPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'server/package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'))
  const installed = require('multer/package.json')

  assert.match(serverPkg.dependencies.multer, /^\^?2\.\d+\.\d+$/, 'server/package.json 应声明 Multer 2.x')
  const minFromRange = serverPkg.dependencies.multer.replace(/^[^\d]*/, '')
  const cmp = (a, b) => {
    const pa = a.split('.').map(Number)
    const pb = b.split('.').map(Number)
    for (let i = 0; i < 3; i += 1) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
    }
    return 0
  }
  assert.ok(cmp(minFromRange, '2.5.0') >= 0, `Multer 声明下限不得低于 2.5.0，实际 ${serverPkg.dependencies.multer}`)
  assert.ok(cmp(installed.version, '2.5.0') >= 0, `实际安装 Multer 不得低于 2.5.0，实际 ${installed.version}`)
  assert.equal(lock.packages['node_modules/multer'].version, installed.version, '锁文件与 node_modules 中 Multer 版本必须一致')
  assert.equal(lock.packages.server.dependencies.multer, serverPkg.dependencies.multer, '锁文件 server workspace 声明必须与 package.json 一致')
  assert.equal(lock.packages['node_modules/multer'].deprecated, undefined, 'Multer 不得再带 1.x 安全弃用标记')
  assert.equal(require('multer/package.json').version, installed.version)
  for (const oldDep of ['concat-stream', 'mkdirp', 'xtend', 'object-assign']) {
    assert.equal(lock.packages['node_modules/multer'].dependencies[oldDep], undefined, `Multer 2.x 不应再依赖旧传递包 ${oldDep}`)
  }

  const uploadSource = fs.readFileSync(path.join(REPO_ROOT, 'server/src/routes/upload.js'), 'utf8')
  assert.match(uploadSource, /multer\.diskStorage\(/, '应继续使用 diskStorage')
  assert.match(uploadSource, /limits:\s*\{/, '必须显式配置上传限制')
  assert.match(uploadSource, /fileFilter:/, '必须保留 MIME/扩展名过滤')
  assert.match(uploadSource, /upload\.single\('image'\)/, '图片上传路由不得被关闭')
  assert.match(uploadSource, /upload\.single\('audio'\)/, '音频上传路由不得被关闭')
  assert.doesNotMatch(uploadSource, /\.none\(\)/, '不得以关闭上传的方式规避测试')
})

test('合法上传链路：图片/音频上传、SHA-256、签名下载、完整性、备份与缺失恢复', async () => {
  const db = await seed()
  const root = tempDir()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })
  const digest = sha256(PNG)
  try {
    await withServer(mountUpload(db, uploadDir, backupDir), async (base) => {
      const token = tokenFor(1)

      const up = await uploadForm(base, token, { filename: 'chain-photo.png', type: 'image/png' })
      assert.equal(up.res.status, 200, JSON.stringify(up.body))
      const data = up.body.data
      assert.equal(up.body.success, true)
      assert.equal(data.sha256, digest)
      assert.equal(data.size, PNG.length)
      assert.equal(data.kind, 'image')
      assert.equal(data.familyId, 1)
      assert.match(data.filename, /^[0-9]+-[0-9a-f-]+\.png$/, '服务端应随机命名，不使用客户端文件名')
      assert.deepEqual(fs.readdirSync(uploadDir), [data.filename])
      assert.deepEqual(fs.readFileSync(path.join(uploadDir, data.filename)), PNG)
      assert.equal(all(db, 'SELECT sha256, kind, size FROM media_files WHERE filename = ?', [data.filename])[0].sha256, digest)
      assert.equal(mediaCount(db), 1)

      // 签名下载与完整性响应头
      const dl = await fetch(`${base}${data.url}`)
      assert.equal(dl.status, 200)
      assert.equal(dl.headers.get('x-media-sha256'), digest)
      assert.equal(dl.headers.get('x-media-integrity'), 'verified')
      assert.deepEqual(Buffer.from(await dl.arrayBuffer()), PNG)

      // 完整性检查
      const integrity = await jsonApi(base, token, '/api/upload/integrity')
      assert.equal(integrity.status, 200)
      assert.equal(integrity.body.data.summary.ok, 1)
      assert.equal(integrity.body.data.summary.integrityFailed, 0)

      // 真实备份
      const backup = await jsonApi(base, token, '/api/upload/backup', 'POST')
      assert.equal(backup.status, 200, JSON.stringify(backup.body))
      assert.equal(backup.body.data.ok, true)
      const backupFile = path.join(backupDir, '1', digest, data.filename)
      assert.equal(fs.existsSync(backupFile), true)
      assert.deepEqual(fs.readFileSync(backupFile), PNG)

      // 模拟源文件丢失 → 完整性报缺失、下载 404 → 从校验过的备份恢复
      fs.unlinkSync(path.join(uploadDir, data.filename))
      const missing = await jsonApi(base, token, '/api/upload/integrity')
      assert.equal(missing.body.data.summary.missing, 1)
      const missingDl = await fetch(`${base}${data.url}`)
      assert.equal(missingDl.status, 404)
      const restore = await jsonApi(base, token, '/api/upload/restore', 'POST')
      assert.equal(restore.status, 200, JSON.stringify(restore.body))
      assert.equal(restore.body.data.summary.restored, 1)
      assert.deepEqual(fs.readFileSync(path.join(uploadDir, data.filename)), PNG)
      const afterRestore = await fetch(`${base}${data.url}`)
      assert.equal(afterRestore.status, 200)
      assert.equal(afterRestore.headers.get('x-media-sha256'), digest)
      assert.deepEqual(Buffer.from(await afterRestore.arrayBuffer()), PNG)

      // 音频上传（duration < 0.8s 跳过外部 ASR，不触发网络请求）
      const wavDigest = sha256(WAV)
      const audioForm = new FormData()
      audioForm.append('duration', '0.5')
      audioForm.append('audio', new Blob([WAV], { type: 'audio/wav' }), 'voice.wav')
      const audioUp = await fetch(`${base}/api/upload/audio`, {
        method: 'POST',
        headers: authHeaders(token),
        body: audioForm
      })
      const audioBody = await audioUp.json()
      assert.equal(audioUp.status, 200, JSON.stringify(audioBody))
      assert.equal(audioBody.data.sha256, wavDigest)
      assert.equal(audioBody.data.kind, 'audio')
      assert.equal(audioBody.data.transcription, '')
      assert.match(audioBody.data.filename, /\.wav$/)
      assert.equal(fs.existsSync(path.join(uploadDir, audioBody.data.filename)), true)
      const audioDl = await fetch(`${base}${audioBody.data.url}`)
      assert.equal(audioDl.status, 200)
      assert.equal(audioDl.headers.get('x-media-sha256'), wavDigest)
      assert.deepEqual(Buffer.from(await audioDl.arrayBuffer()), WAV)

      // 磁盘文件数与数据库记录数一致（无孤儿/残留文件）
      assert.equal(fs.readdirSync(uploadDir).length, mediaCount(db))
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('非法类型与伪造内容：扩展名/MIME 不匹配、魔数不符均 4xx 拒绝且不残留文件', async () => {
  const db = await seed()
  const root = tempDir()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })
  try {
    await withServer(mountUpload(db, uploadDir, backupDir), async (base) => {
      const token = tokenFor(1)
      const cases = [
        { filename: 'evil.exe', type: 'image/png', bytes: PNG, expectStatus: 415, expectReason: 'unsupported-media-type' },
        { filename: 'photo.png', type: 'image/jpeg', bytes: PNG, expectStatus: 415, expectReason: 'unsupported-media-type' },
        { filename: 'note.txt', type: 'text/plain', bytes: Buffer.from('plain'), expectStatus: 415, expectReason: 'unsupported-media-type' },
        { filename: 'fake.png', type: 'image/png', bytes: Buffer.from('<html>not an image</html>'), expectStatus: 415, expectReason: 'media-type-mismatch' },
        { filename: 'fake.jpg', type: 'image/jpeg', bytes: PNG, expectStatus: 415, expectReason: 'media-type-mismatch' },
        { filename: 'empty.png', type: 'image/png', bytes: Buffer.alloc(0), expectStatus: 415, expectReason: 'media-type-mismatch' }
      ]
      for (const item of cases) {
        const r = await uploadForm(base, token, item)
        assert.equal(r.res.status, item.expectStatus, `${item.filename}: ${JSON.stringify(r.body)}`)
        assert.equal(r.body.reason, item.expectReason, `${item.filename} reason`)
        assert.deepEqual(fs.readdirSync(uploadDir), [], `${item.filename} 不应残留任何上传文件`)
        assert.equal(mediaCount(db), 0, `${item.filename} 不应登记媒体记录`)
      }
      // 上方所有错误请求后服务仍正常
      const health = await fetch(`${base}/health`)
      assert.equal(health.status, 200)
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('文件大小限制：超过 MAX_FILE_SIZE 返回 413 并清理已写入的部分文件；限制内正常通过', async () => {
  const db = await seed()
  const root = tempDir()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })
  const prev = process.env.MAX_FILE_SIZE
  process.env.MAX_FILE_SIZE = '2048'
  try {
    const big = Buffer.concat([PNG_MAGIC, Buffer.alloc(4096, 0x41)])
    const okBytes = Buffer.concat([PNG_MAGIC, Buffer.alloc(1024, 0x42)])
    await withServer(mountUpload(db, uploadDir, backupDir), async (base) => {
      const token = tokenFor(1)
      const tooBig = await uploadForm(base, token, { filename: 'big.png', type: 'image/png', bytes: big })
      assert.equal(tooBig.res.status, 413, JSON.stringify(tooBig.body))
      assert.equal(tooBig.body.reason, 'file-too-large')
      assert.deepEqual(fs.readdirSync(uploadDir), [], '超限上传不得残留部分写入文件')
      assert.equal(mediaCount(db), 0)

      const within = await uploadForm(base, token, { filename: 'ok.png', type: 'image/png', bytes: okBytes })
      assert.equal(within.res.status, 200, JSON.stringify(within.body))
      assert.equal(within.body.data.size, okBytes.length)
      assert.equal(fs.readdirSync(uploadDir).length, 1)
    })
  } finally {
    if (prev === undefined) delete process.env.MAX_FILE_SIZE
    else process.env.MAX_FILE_SIZE = prev
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('恶意 multipart 与异常字段：错误字段名/重复文件/超量字段/超长字段/畸形请求均安全 4xx，不崩溃不残留', async () => {
  const db = await seed()
  const root = tempDir()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })
  try {
    await withServer(mountUpload(db, uploadDir, backupDir), async (base, port) => {
      const token = tokenFor(1)
      const auth = authHeaders(token)
      const assertClean = (label) => {
        assert.deepEqual(fs.readdirSync(uploadDir), [], `${label}: 不应残留上传文件`)
        assert.equal(mediaCount(db), 0, `${label}: 不应登记媒体记录`)
      }

      // 1) 错误文件字段名（期望 image，实际 file）
      const wrongField = await uploadForm(base, token, { field: 'file', filename: 'wrong.png' })
      assert.equal(wrongField.res.status, 400, JSON.stringify(wrongField.body))
      assert.equal(wrongField.body.reason, 'upload-error')
      assertClean('wrong-field')

      // 2) 同一字段重复上传两个文件（single 只允许 1 个，已写入的首个文件必须清理）
      const multiForm = new FormData()
      multiForm.append('image', new Blob([PNG], { type: 'image/png' }), 'one.png')
      multiForm.append('image', new Blob([PNG], { type: 'image/png' }), 'two.png')
      const multi = await fetch(`${base}/api/upload/image`, { method: 'POST', headers: auth, body: multiForm })
      assert.equal(multi.status, 400, `重复文件应被拒绝，实际 ${multi.status}`)
      assert.equal((await multi.json()).reason, 'upload-error')
      assertClean('duplicate-file')

      // 3) 超量文本字段（fields 上限 20）
      const manyFields = new FormData()
      for (let i = 0; i < 24; i += 1) manyFields.append(`f${i}`, 'x')
      manyFields.append('image', new Blob([PNG], { type: 'image/png' }), 'many.png')
      const manyRes = await fetch(`${base}/api/upload/image`, { method: 'POST', headers: auth, body: manyFields })
      assert.equal(manyRes.status, 400, `超量字段应被拒绝，实际 ${manyRes.status}`)
      assertClean('many-fields')

      // 4) 超大字段值（fieldSize 上限 64KB）
      const bigField = await uploadForm(base, token, {
        filename: 'bigfield.png',
        extraFields: [['note', 'A'.repeat(70 * 1024)]]
      })
      assert.equal(bigField.res.status, 400, JSON.stringify(bigField.body))
      assert.equal(bigField.body.reason, 'upload-error')
      assertClean('big-field')

      // 5) 超长字段名（fieldNameSize 上限 100）
      const longName = await uploadForm(base, token, {
        filename: 'longname.png',
        extraFields: [['n'.repeat(160), 'x']]
      })
      assert.equal(longName.res.status, 400, JSON.stringify(longName.body))
      assertClean('long-field-name')

      // 6) 嵌套过深与超大数组下标字段名（Multer 2.5.0 新增限制）
      const deep = await uploadForm(base, token, {
        filename: 'deep.png',
        extraFields: [['a[b][c][d][e][f]', 'x']]
      })
      assert.equal(deep.res.status, 400, JSON.stringify(deep.body))
      assertClean('deep-field-name')

      const hugeIndex = await uploadForm(base, token, {
        filename: 'index.png',
        extraFields: [['tags[999999999]', 'x']]
      })
      assert.equal(hugeIndex.res.status, 400, JSON.stringify(hugeIndex.body))
      assertClean('huge-array-index')

      // 7) 原型污染尝试字段名：绝不污染 Object.prototype，响应非 5xx，文件与记录保持一致
      for (const payload of [
        ['__proto__[polluted]', 'yes'],
        ['constructor[prototype][polluted]', 'yes']
      ]) {
        const polluted = await uploadForm(base, token, {
          filename: 'proto.png',
          extraFields: [payload]
        })
        assert.ok(polluted.res.status < 500, `原型污染字段名不应导致 5xx，实际 ${polluted.res.status}`)
        assert.equal(({}).polluted, undefined, 'Object.prototype 不得被污染')
        assert.equal(Object.prototype.polluted, undefined, 'Object.prototype 不得被污染')
        assert.equal(fs.readdirSync(uploadDir).length, mediaCount(db), '文件数与媒体记录数必须一致')
        // 若被接受则清理生成记录/文件，保持后续断言干净
        if (polluted.res.status === 200) {
          for (const f of fs.readdirSync(uploadDir)) fs.unlinkSync(path.join(uploadDir, f))
          db.run('DELETE FROM media_files')
        }
        assertClean(`prototype-pollution-${payload[0]}`)
      }

      // 8) 畸形 multipart：boundary 存在但 body 不是合法 multipart
      const malformedBody = 'not-multipart'
      const malformed = await rawHttpRequest(port, {
        pathname: '/api/upload/image',
        headers: { ...auth, 'Content-Type': 'multipart/form-data; boundary=----broken', 'Content-Length': String(Buffer.byteLength(malformedBody)) },
        body: malformedBody
      })
      assert.equal(malformed.status, 400, malformed.text)
      assert.equal(malformed.json?.reason, 'malformed-multipart')
      assertClean('malformed-boundary')

      // 9) 缺少 boundary 的 multipart 头
      const noBoundary = await rawHttpRequest(port, {
        pathname: '/api/upload/image',
        headers: { ...auth, 'Content-Type': 'multipart/form-data', 'Content-Length': '5' },
        body: 'hello'
      })
      assert.equal(noBoundary.status, 400, noBoundary.text)
      assert.equal(noBoundary.json?.reason, 'malformed-multipart')
      assertClean('missing-boundary')

      // 10) 畸形 part header
      const malformedPart = '--b\r\nBadHeaderWithoutColon\r\n\r\nxx\r\n--b--\r\n'
      const badPart = await rawHttpRequest(port, {
        pathname: '/api/upload/image',
        headers: {
          ...auth,
          'Content-Type': 'multipart/form-data; boundary=b',
          'Content-Length': String(Buffer.byteLength(malformedPart))
        },
        body: malformedPart
      })
      assert.equal(badPart.status, 400, badPart.text)
      assert.equal(badPart.json?.reason, 'malformed-multipart')
      assertClean('malformed-part-header')

      // 11) 非 multipart 请求（JSON）→ 未上传文件 400，而非崩溃
      const jsonRes = await fetch(`${base}/api/upload/image`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: 'x' })
      })
      assert.equal(jsonRes.status, 400)
      assertClean('non-multipart')

      // 12) 路径穿越式文件名：服务端随机命名且绝不写到 uploadDir 之外
      const traversal = await uploadForm(base, token, { filename: '../../escape.png', type: 'image/png' })
      assert.equal(traversal.res.status, 200, JSON.stringify(traversal.body))
      assert.match(traversal.body.data.filename, /^[0-9]+-[0-9a-f-]+\.png$/)
      assert.equal(traversal.body.data.filename.includes('..'), false)
      assert.equal(fs.existsSync(path.join(root, 'escape.png')), false)
      assert.equal(fs.existsSync(path.join(path.dirname(root), 'escape.png')), false)
      assert.deepEqual(fs.readdirSync(uploadDir), [traversal.body.data.filename])
      assert.equal(mediaCount(db), 1)

      // 所有异常请求后服务仍健康、仍能处理合法上传
      const health = await fetch(`${base}/health`)
      assert.equal(health.status, 200)
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('上传中断：客户端中途断开后部分写入文件被清理、无媒体记录、服务可继续处理新上传', async () => {
  const db = await seed()
  const root = tempDir()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })
  try {
    await withServer(mountUpload(db, uploadDir, backupDir), async (base, port) => {
      const token = tokenFor(1)
      const abortOnce = async () => {
        const boundary = `----abort${crypto.randomBytes(4).toString('hex')}`
        const prefix = Buffer.from(
          `--${boundary}\r\n` +
          'Content-Disposition: form-data; name="image"; filename="abort.png"\r\n' +
          'Content-Type: image/png\r\n\r\n'
        )
        const declaredTotal = 8 * 1024 * 1024
        const req = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/upload/image',
          headers: {
            ...authHeaders(token),
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(declaredTotal)
          }
        })
        req.on('error', () => { /* 客户端主动断开产生的错误忽略 */ })
        req.write(prefix)
        req.write(Buffer.concat([PNG_MAGIC, Buffer.alloc(128 * 1024, 0x43)]))

        // 确认部分文件确实已落到 uploadDir（证明中断发生在写入过程中）
        const sawPartial = await waitFor(() => fs.existsSync(uploadDir) && fs.readdirSync(uploadDir).length > 0, 5000, 20)
        assert.equal(sawPartial, true, '测试前置：服务端应已开始写入部分文件')

        req.destroy()
        const cleaned = await waitFor(() => fs.readdirSync(uploadDir).length === 0, 8000, 50)
        assert.equal(cleaned, true, '客户端中断后部分写入文件必须被清理')
        assert.equal(mediaCount(db), 0, '中断的上传不得登记媒体记录')
      }

      // 连续多次中断，确认不会累积残留文件并保持服务可用
      await abortOnce()
      await abortOnce()
      assert.deepEqual(fs.readdirSync(uploadDir), [])
      assert.equal(mediaCount(db), 0)

      const health = await fetch(`${base}/health`)
      assert.equal(health.status, 200)

      const ok = await uploadForm(base, token, { filename: 'after-abort.png', type: 'image/png' })
      assert.equal(ok.res.status, 200, JSON.stringify(ok.body))
      assert.equal(ok.body.data.sha256, sha256(PNG))
      assert.equal(fs.readdirSync(uploadDir).length, 1)
      assert.equal(mediaCount(db), 1)
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('持久化落盘失败：返回 503 并清理本次新文件，不留孤儿文件', async () => {
  const db = await seed()
  const root = tempDir()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })
  try {
    const app = mountUpload(db, uploadDir, backupDir, {
      save() { throw new Error('ENOSPC: simulated write failure') }
    })
    await withServer(app, async (base) => {
      const token = tokenFor(1)
      const r = await uploadForm(base, token, { filename: 'fail.png', type: 'image/png' })
      assert.equal(r.res.status, 503, JSON.stringify(r.body))
      assert.equal(r.body.reason, 'persistence-failed')
      assert.equal(r.body.restored, true)
      assert.deepEqual(fs.readdirSync(uploadDir), [], '持久化失败必须清理本次新上传文件')
      assert.equal(mediaCount(db), 0)
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
