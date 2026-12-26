// 第十九阶段 P1：家庭媒体缓存策略与撤销机制验收测试
//
// 运行：node --test server/tests/media-cache-headers.test.mjs
//
// 覆盖：
// - 图片/音频/视频签名响应默认 Cache-Control: private, no-store（禁止浏览器/中间缓存复用），
//   响应字节、Content-Type、完整性头正常（不破坏展示/播放/下载）；
// - 签名仍绑定 filename + familyId + userId + expires（任一参数篡改/缺失均 403）；
// - 家庭 membership 实时检查保留：成员退出/切换家庭后同一有效签名链接立即 403；
// - 过期签名、跨家庭链接、未知文件均拒绝且失败响应同样 no-store；
// - 源码回归断言：不存在旧的 private, max-age=3600 缓存头。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import express from 'express'
import { fileURLToPath } from 'node:url'

import { createMemoryDatabase, resetPersistenceStateForTests } from '../src/models/database.js'
import { createUploadRouter } from '../src/routes/upload.js'
import { signMediaPath, verifyMediaSignature } from '../src/services/mediaAccess.js'
import { createAuthSession, revokeAuthSession } from '../src/services/authSessions.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SID_A = 'a'.repeat(64)
const SID_B = 'b'.repeat(64)

const FIXTURES = [
  {
    filename: 'cache-photo.png',
    mime: 'image/png',
    kind: 'image',
    bytes: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
  },
  {
    filename: 'cache-voice.wav',
    mime: 'audio/wav',
    kind: 'audio',
    // 44 字节 WAV 头 + 静音采样
    bytes: Buffer.concat([
      Buffer.from('524946462400000057415645666d7420100000000100010040 1f0000803e0000020010006461746100000000'.replace(/\s/g, ''), 'hex'),
      Buffer.alloc(64)
    ])
  },
  {
    filename: 'cache-clip.mp4',
    mime: 'video/mp4',
    kind: 'video',
    bytes: Buffer.from('00000018667479706d703432000000006d70343269736f6d0000000866726565', 'hex')
  }
]

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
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

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-media-cache-'))
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })

  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'alice', 'A', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'bob', 'B', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  // 第二十阶段：媒体签名绑定登录会话，先为用户 1 / 2 创建有效会话
  createAuthSession(db, 1, { sid: SID_A })
  createAuthSession(db, 2, { sid: SID_B })

  for (const fixture of FIXTURES) {
    fs.writeFileSync(path.join(uploadDir, fixture.filename), fixture.bytes)
    db.run(
      `INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256)
       VALUES (?, ?, ?, ?, ?, 1, 1, ?)`,
      [fixture.filename, fixture.filename, fixture.mime, fixture.bytes.length, fixture.kind, sha256(fixture.bytes)]
    )
  }

  const app = express()
  app.use(express.json())
  app.use('/api/upload', createUploadRouter({
    getDatabase: async () => db,
    getUploadDir: () => uploadDir,
    getBackupDir: () => backupDir
  }))
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, message: err.message })
  })
  return { root, db, app }
}

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

test('图片/音频/视频响应头：Cache-Control 固定 private, no-store、Pragma no-cache，内容与完整性头正常', async () => {
  const { root, app } = await setup()
  try {
    await withServer(app, async base => {
      for (const fixture of FIXTURES) {
        const url = signMediaPath(fixture.filename, { familyId: 1, userId: 1, sessionId: SID_A, ttl: 60_000 })
        const res = await fetch(`${base}${url}`)
        assert.equal(res.status, 200, `${fixture.kind} 应可正常读取`)
        assert.equal(res.headers.get('cache-control'), 'private, no-store', `${fixture.kind} 必须禁止缓存`)
        assert.equal(/max-age|public|immutable/i.test(res.headers.get('cache-control') || ''), false)
        assert.equal(res.headers.get('pragma'), 'no-cache')
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
        assert.equal(res.headers.get('content-type'), fixture.mime)
        assert.equal(res.headers.get('x-media-sha256'), sha256(fixture.bytes))
        assert.equal(res.headers.get('x-media-integrity'), 'verified')
        const body = Buffer.from(await res.arrayBuffer())
        assert.deepEqual(body, fixture.bytes, `${fixture.kind} 内容必须完好`)

        // 签名同时绑定 filename + familyId + userId + sessionId + expires
        const parsed = new URL(`${base}${url}`)
        assert.ok(parsed.searchParams.get('f'))
        assert.ok(parsed.searchParams.get('u'))
        assert.ok(parsed.searchParams.get('sid'))
        assert.ok(parsed.searchParams.get('e'))
        assert.ok(parsed.searchParams.get('s'))
        assert.equal(verifyMediaSignature({
          filename: fixture.filename,
          familyId: parsed.searchParams.get('f'),
          userId: parsed.searchParams.get('u'),
          sessionId: parsed.searchParams.get('sid'),
          expires: parsed.searchParams.get('e'),
          signature: parsed.searchParams.get('s')
        }), true)
      }
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('签名参数篡改/缺失、过期、跨家庭与成员退出：全部拒绝且失败响应仍为 no-store', async () => {
  const { root, db, app } = await setup()
  try {
    await withServer(app, async base => {
      const fixture = FIXTURES[0]
      const url = signMediaPath(fixture.filename, { familyId: 1, userId: 1, sessionId: SID_A, ttl: 60_000 })
      const parsed = new URL(`${base}${url}`)

      // 篡改 f / u / sid / e / s 任一字段
      const mutations = [
        ['f', '2'],
        ['u', '2'],
        ['sid', 'c'.repeat(64)],
        ['e', String(Number(parsed.searchParams.get('e')) + 60_000)],
        ['s', `${parsed.searchParams.get('s').slice(0, -1)}x`]
      ]
      for (const [key, value] of mutations) {
        const tampered = new URL(parsed)
        tampered.searchParams.set(key, value)
        const res = await fetch(tampered)
        assert.equal(res.status, 403, `篡改 ${key} 必须被拒绝`)
        assert.equal(res.headers.get('cache-control'), 'private, no-store')
        assert.equal((await res.json()).reason, 'media-link-invalid')
      }
      const missingSig = await fetch(`${base}/api/upload/${encodeURIComponent(fixture.filename)}`)
      assert.equal(missingSig.status, 403)
      assert.equal(missingSig.headers.get('cache-control'), 'private, no-store')

      // 跨家庭：用 B 家庭/用户签发访问 A 家庭文件 -> 签名有效但记录归属不匹配
      const cross = signMediaPath(fixture.filename, { familyId: 2, userId: 2, sessionId: SID_B, ttl: 60_000 })
      const crossRes = await fetch(`${base}${cross}`)
      assert.equal(crossRes.status, 404)
      assert.equal(crossRes.headers.get('cache-control'), 'private, no-store')
      assert.equal((await crossRes.json()).reason, 'media-not-found')

      // 过期签名
      const shortLived = signMediaPath(fixture.filename, { familyId: 1, userId: 1, sessionId: SID_A, ttl: 25 })
      await new Promise(resolve => setTimeout(resolve, 60))
      const expiredRes = await fetch(`${base}${shortLived}`)
      assert.equal(expiredRes.status, 403)
      assert.equal(expiredRes.headers.get('cache-control'), 'private, no-store')
      assert.equal((await expiredRes.json()).reason, 'media-link-invalid')

      // membership 实时检查：用户 1 退出/切换家庭后，原本有效的签名链接立即 403
      const liveUrl = signMediaPath(fixture.filename, { familyId: 1, userId: 1, sessionId: SID_A, ttl: 60_000 })
      const before = await fetch(`${base}${liveUrl}`)
      assert.equal(before.status, 200)
      assert.equal(before.headers.get('cache-control'), 'private, no-store')

      db.run('UPDATE family_memberships SET family_id = 2 WHERE user_id = 1')
      const afterSwitch = await fetch(`${base}${liveUrl}`)
      assert.equal(afterSwitch.status, 403, '切换家庭后旧签名链接必须立即失效')
      assert.equal(afterSwitch.headers.get('cache-control'), 'private, no-store')
      assert.equal((await afterSwitch.json()).reason, 'media-family-membership-required')

      // 重新加入原家庭后同一链接恢复有效（证明检查实时读取 membership，不依赖缓存）
      db.run('UPDATE family_memberships SET family_id = 1 WHERE user_id = 1')
      const afterReturn = await fetch(`${base}${liveUrl}`)
      assert.equal(afterReturn.status, 200)
      assert.equal(afterReturn.headers.get('cache-control'), 'private, no-store')

      // 第二十阶段：撤销登录会话后，旧签名链接立即 401，失败响应仍为 no-store
      assert.equal(revokeAuthSession(db, SID_A, { userId: 1, reason: 'logout' }), true)
      const afterRevoke = await fetch(`${base}${liveUrl}`)
      assert.equal(afterRevoke.status, 401, '退出登录/会话撤销后旧媒体链接必须立即失效')
      assert.equal(afterRevoke.headers.get('cache-control'), 'private, no-store')
      assert.equal((await afterRevoke.json()).reason, 'media-session-revoked')
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('源码回归：媒体路由不再使用 max-age 缓存，且仍通过 authorizeMediaAccess 做签名+membership 校验', () => {
  const uploadSrc = fs.readFileSync(path.join(__dirname, '../src/routes/upload.js'), 'utf8')
  const mediaAccessSrc = fs.readFileSync(path.join(__dirname, '../src/services/mediaAccess.js'), 'utf8')
  assert.equal(uploadSrc.includes('max-age=3600'), false, '必须移除旧的 private, max-age=3600')
  assert.ok(uploadSrc.includes("MEDIA_CACHE_CONTROL = 'private, no-store'"))
  assert.ok(uploadSrc.includes('authorizeMediaAccess(db, {'))
  assert.ok(mediaAccessSrc.includes('filename}:${familyId}:${userId}:${sessionId}:${expires}'), '签名输入绑定五字段（含会话）')
  assert.ok(mediaAccessSrc.includes('family_memberships WHERE user_id = ? AND family_id = ?'), 'membership 实时检查必须保留')
  assert.ok(uploadSrc.includes('DEFAULT_SIGN_TTL'), '签名 TTL 机制保持原样，不通过延长有效期规避问题')
})
