// 第三十三阶段：JWT 算法安全加固、会话撤销与媒体/家庭访问边界回归测试
//
// 运行：node --test server/tests/auth-jwt-hardening-r33.test.mjs
//
// 覆盖矩阵（真实 Express HTTP 服务 + 真实 sql.js 数据库，不依赖前端隐藏按钮）：
// - JWT 算法显式固定 HS256 + issuer/audience/exp/iat/sid 校验；
// - 错误签名、过期、不允许算法（HS384/HS512）、无签名（alg:none）、缺失/非法 sid、
//   缺失 exp、错误 issuer/audience、篡改 Token 全部 401；
// - 未登录读取/修改家庭数据 401；跨家庭读取/写入拒绝；家庭切换后旧家庭数据与媒体拒绝；
// - 退出登录后旧 JWT/旧媒体链接 401；撤销会话不能通过已签名媒体 URL 绕过；
// - 媒体签名篡改（filename/f/u/sid/e/s）与过期链接拒绝；跨家庭签名不通用；
// - 备份/恢复必须登录、仅作用于自己的家庭，备份目录异常明确失败；
// - 服务真实子进程重启后会话与撤销状态保持；
// - 密钥轮换后旧 Token 失效。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import express from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'

import { createMemoryDatabase, resetPersistenceStateForTests } from '../src/models/database.js'
import {
  createAuthRouter,
  TOKEN_ALGORITHM,
  TOKEN_ISSUER,
  TOKEN_AUDIENCE,
  TOKEN_TTL_SECONDS,
  verifyAuthToken
} from '../src/routes/auth.js'
import { createDataRouter } from '../src/routes/data.js'
import { createUploadRouter } from '../src/routes/upload.js'
import { signMediaPath } from '../src/services/mediaAccess.js'
import { getJwtSecret } from '../src/config/env.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_URL = pathToFileURL(path.join(__dirname, '../src/app.js')).href
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const INVITE = 'R33INVITE'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function decodePart(token, index) {
  return JSON.parse(Buffer.from(String(token).split('.')[index], 'base64url').toString('utf8'))
}

function b64urlJson(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function forgeToken(payload, options = {}, secret = getJwtSecret()) {
  return jwt.sign(payload, secret, {
    algorithm: TOKEN_ALGORITHM,
    expiresIn: '1h',
    issuer: TOKEN_ISSUER,
    audience: TOKEN_AUDIENCE,
    ...options
  })
}

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r33-auth-'))
  const uploadDir = path.join(root, 'uploads')
  let backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })
  const db = await createMemoryDatabase()
  db.run(
    'INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active) VALUES (?, NULL, 100, 0, NULL, 1)',
    [INVITE]
  )
  const persistenceOptions = { save() {} }

  const app = express()
  app.use(express.json())
  app.use('/api/auth', createAuthRouter({
    getDatabase: async () => db,
    persistenceOptions,
    limiterOptions: { ipMaxFails: 1000, maxEntries: 1000 }
  }))
  app.use('/api/data', createDataRouter({ getDatabase: async () => db, persistenceOptions }))
  app.use('/api/upload', createUploadRouter({
    getDatabase: async () => db,
    getUploadDir: () => uploadDir,
    getBackupDir: () => backupDir,
    persistenceOptions
  }))
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, message: err.message || 'error' })
  })

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const base = `http://127.0.0.1:${server.address().port}`

  async function register(prefix) {
    const username = `${prefix}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 20)
    const password = 'r33-pass-12345'
    const res = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        displayName: username,
        password,
        invitationCode: INVITE
      })
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    return { token: body.token, user: body.user, family: body.family, username, password }
  }

  async function login(username, password) {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    })
    const body = await res.json().catch(() => null)
    return { status: res.status, body }
  }

  async function upload(token, name = 'r33.png') {
    const form = new FormData()
    form.append('image', new Blob([PNG], { type: 'image/png' }), name)
    const res = await fetch(`${base}/api/upload/image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token },
      body: form
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    return body.data
  }

  async function logout(token) {
    const res = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
    })
    const body = await res.json().catch(() => null)
    return { status: res.status, body }
  }

  function authHeaders(token) {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
  }

  async function me(token) {
    return fetch(`${base}/api/auth/me`, { headers: authHeaders(token) })
  }

  async function getData(token, key) {
    const res = await fetch(`${base}/api/data${key ? `/${key}` : ''}`, { headers: authHeaders(token) })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function putData(token, key, value, expectedFamilyId, baseVersion = null) {
    const res = await fetch(`${base}/api/data/${key}`, {
      method: 'PUT',
      headers: authHeaders(token),
      body: JSON.stringify({ value, baseVersion, expectedFamilyId })
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  return {
    root,
    db,
    base,
    uploadDir,
    setBackupDir(next) { backupDir = next },
    register,
    login,
    upload,
    logout,
    me,
    authHeaders,
    getData,
    putData,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(() => {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        resolve()
      })
    })
  }
}

test('第三十三阶段：JWT 显式使用 HS256 与 iss/aud/exp/iat/sid，正常登录与受保护接口成功', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('jwtok')
    const header = decodePart(user.token, 0)
    const payload = decodePart(user.token, 1)
    assert.equal(header.alg, 'HS256', '签发 Header 必须固定 HS256')
    assert.equal(payload.iss, TOKEN_ISSUER)
    assert.equal(payload.aud, TOKEN_AUDIENCE)
    assert.equal(payload.sub, String(user.user.id))
    assert.match(payload.sid, /^[a-f0-9]{64}$/)
    assert.equal(payload.exp - payload.iat, TOKEN_TTL_SECONDS)
    assert.equal(verifyAuthToken(user.token).ok, true)

    // Bearer 与 X-Auth-Token 两种客户端头均可访问受保护接口
    assert.equal((await ctx.me(user.token)).status, 200)
    const viaX = await fetch(`${ctx.base}/api/auth/me`, { headers: { 'X-Auth-Token': user.token } })
    assert.equal(viaX.status, 200)

    const put = await ctx.putData(user.token, 'jwt_key', { hello: 'world' }, user.family.id)
    assert.equal(put.status, 200, JSON.stringify(put.body))
    const got = await ctx.getData(user.token, 'jwt_key')
    assert.equal(got.status, 200)
    assert.deepEqual(got.body.data, { hello: 'world' })
  } finally {
    await ctx.close()
  }
})

test('第三十三阶段：JWT 算法混淆/无签名/错误签名/过期/缺失声明全部 401', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('jwtbad')
    const decoded = decodePart(user.token, 1)
    const userRow = user.user
    const validClaims = {
      sub: String(userRow.id),
      username: userRow.username,
      role: 'member',
      sid: decoded.sid
    }
    const secret = getJwtSecret()

    const cases = [
      ['错误签名', forgeToken(validClaims, {}, 'wrong-secret-0123456789abcdef-0123456789abcdef'), 'invalid'],
      ['HS384 不允许算法', forgeToken(validClaims, { algorithm: 'HS384' }), 'invalid'],
      ['HS512 不允许算法', forgeToken(validClaims, { algorithm: 'HS512' }), 'invalid'],
      ['无签名 alg:none', `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson({
        ...validClaims,
        iss: TOKEN_ISSUER,
        aud: TOKEN_AUDIENCE,
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000)
      })}.`, 'invalid'],
      ['无签名 alg:none 带伪造签名', `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson({
        ...validClaims,
        iss: TOKEN_ISSUER,
        aud: TOKEN_AUDIENCE,
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000)
      })}.AAAA`, 'invalid'],
      ['过期 Token', forgeToken(validClaims, { expiresIn: -3600 }), 'expired'],
      ['缺失 sid', forgeToken({ sub: validClaims.sub, username: 'u', role: 'member' }), 'invalid-sid'],
      ['非法 sid 格式', forgeToken({ ...validClaims, sid: 'A'.repeat(64) }), 'invalid-sid'],
      ['sid 长度不足', forgeToken({ ...validClaims, sid: 'a'.repeat(63) }), 'invalid-sid'],
      ['缺失 exp', jwt.sign(validClaims, secret, {
        algorithm: TOKEN_ALGORITHM,
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE
      }), 'invalid'],
      ['错误 issuer', forgeToken(validClaims, { issuer: 'evil-issuer' }), 'invalid'],
      ['错误 audience', forgeToken(validClaims, { audience: 'other-aud' }), 'invalid'],
      ['非法 sub', forgeToken({ ...validClaims, sub: '0' }), 'invalid']
    ]

    for (const [label, token, expectedReason] of cases) {
      const verified = verifyAuthToken(token)
      assert.equal(verified.ok, false, `${label} 不应通过 verifyAuthToken`)
      if (verified.ok) throw new Error(label)
      assert.equal(verified.reason, expectedReason, `${label} reason 不符`)

      const res = await ctx.me(token)
      assert.equal(res.status, 401, `${label} 必须返回 401`)
      const body = await res.json()
      assert.equal(body.success, false)
    }

    // 篡改有效 Token 的签名/载荷任意字符 -> 401
    const parts = user.token.split('.')
    for (const index of [1, 2]) {
      const original = parts[index]
      const flipped = (original[0] === 'a' ? 'b' : 'a') + original.slice(1)
      const tampered = parts.map((p, i) => (i === index ? flipped : p)).join('.')
      const res = await ctx.me(tampered)
      assert.equal(res.status, 401, `篡改 JWT 第 ${index} 段必须 401`)
    }

    // 缺失 Token / 非法格式
    assert.equal((await fetch(`${ctx.base}/api/auth/me`)).status, 401)
    assert.equal((await ctx.me('not-a-jwt')).status, 401)
    assert.equal((await ctx.me(`${user.token.slice(0, -2)}xx`)).status, 401)

    // 有效 Token 仍然可用（确认上述拒绝不是中间件整体拒绝）
    assert.equal((await ctx.me(user.token)).status, 200)
  } finally {
    await ctx.close()
  }
})

test('第三十三阶段：JWT 密钥轮换后旧 Token 失效，新密钥签发可正常使用', async () => {
  const ctx = await setup()
  const original = process.env.JWT_SECRET
  const oldSecret = 'r33-rotation-old-secret-0123456789abcdef'
  const newSecret = 'r33-rotation-new-secret-0123456789abcdef'
  try {
    process.env.JWT_SECRET = oldSecret
    const registered = await ctx.register('rotate')
    const oldToken = registered.token
    assert.equal(decodePart(oldToken, 1).iss, TOKEN_ISSUER)
    assert.equal((await ctx.me(oldToken)).status, 200)

    process.env.JWT_SECRET = newSecret
    assert.equal((await ctx.me(oldToken)).status, 401, '密钥轮换后旧 Token 必须失效')
    const login = await ctx.login(registered.username, registered.password)
    assert.equal(login.status, 200, JSON.stringify(login.body))
    const newToken = login.body.token
    assert.equal((await ctx.me(newToken)).status, 200, '新密钥签发 Token 必须可用')
    assert.equal((await ctx.me(oldToken)).status, 401, '旧 Token 持续失效')
  } finally {
    if (original === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = original
    await ctx.close()
  }
})

test('第三十三阶段：未登录/跨家庭/家庭切换后数据与媒体访问边界拒绝（fail-closed）', async () => {
  const ctx = await setup()
  try {
    const alice = await ctx.register('alice')
    const bob = await ctx.register('bob')

    // 未登录读取和修改家庭数据均 401
    assert.equal((await fetch(`${ctx.base}/api/data`)).status, 401)
    assert.equal((await fetch(`${ctx.base}/api/data/secret_key`)).status, 401)
    const anonPut = await fetch(`${ctx.base}/api/data/secret_key`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { x: 1 }, baseVersion: null, expectedFamilyId: alice.family.id })
    })
    assert.equal(anonPut.status, 401)
    assert.equal((await fetch(`${ctx.base}/api/upload/sign?names=x.png`)).status, 401)
    assert.equal((await fetch(`${ctx.base}/api/upload/backup`, { method: 'POST' })).status, 401)
    assert.equal((await fetch(`${ctx.base}/api/upload/restore`, { method: 'POST' })).status, 401)

    const alicePut = await ctx.putData(alice.token, 'secret_key', { owner: 'alice' }, alice.family.id)
    assert.equal(alicePut.status, 200, JSON.stringify(alicePut.body))

    // 跨家庭读取：bob 只能看到自己家庭作用域，无法读取 alice 的数据
    const bobAll = await ctx.getData(bob.token)
    assert.equal(bobAll.status, 200)
    assert.equal(bobAll.body.familyId, bob.family.id)
    assert.equal(Object.prototype.hasOwnProperty.call(bobAll.body.data || {}, 'secret_key'), false)
    const bobGet = await ctx.getData(bob.token, 'secret_key')
    assert.equal(bobGet.status, 200)
    assert.equal(bobGet.body.data, null)

    // 跨家庭写入：即使正文声明 alice 家庭，也按 bob 当前 membership 校验并拒绝
    const bobForgePut = await ctx.putData(bob.token, 'secret_key', { owner: 'hacked' }, alice.family.id)
    assert.equal(bobForgePut.status, 409)
    assert.equal(bobForgePut.body.reason, 'family-scope-mismatch')
    const bobOwnPut = await ctx.putData(bob.token, 'secret_key', { owner: 'bob' }, bob.family.id)
    assert.equal(bobOwnPut.status, 200)
    const aliceGetAfter = await ctx.getData(alice.token, 'secret_key')
    assert.deepEqual(aliceGetAfter.body.data, { owner: 'alice' }, 'bob 的写入不得影响 alice 家庭数据')

    // 媒体上传与签名边界
    const photo = await ctx.upload(alice.token, 'alice.png')
    const photo2 = await ctx.upload(alice.token, 'alice2.png')
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)
    const bobSign = await fetch(`${ctx.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
      headers: ctx.authHeaders(bob.token)
    })
    assert.equal(bobSign.status, 200)
    const bobUrls = await bobSign.json()
    assert.equal(Object.prototype.hasOwnProperty.call(bobUrls.urls, photo.filename), false, 'bob 不能为 alice 媒体换取签名链接')

    // 修改媒体签名任意绑定参数均拒绝（403 media-link-invalid）
    const tamperCases = [
      ['familyId', u => u.searchParams.set('f', String(bob.family.id))],
      ['userId', u => u.searchParams.set('u', String(bob.user.id))],
      ['sessionId', u => u.searchParams.set('sid', 'f'.repeat(64))],
      ['expires', u => u.searchParams.set('e', String(Number(u.searchParams.get('e')) + 3600000))],
      ['signature', u => u.searchParams.set('s', 'AAAA')],
      ['path filename', u => { u.pathname = `/api/upload/${encodeURIComponent(photo2.filename)}` }]
    ]
    for (const [label, mutate] of tamperCases) {
      const url = new URL(`${ctx.base}${photo.url}`)
      mutate(url)
      const res = await fetch(url)
      assert.equal(res.status, 403, `媒体签名篡改 ${label} 必须 403`)
      const body = await res.json()
      assert.equal(body.reason, 'media-link-invalid', `${label} reason`)
    }
    for (const param of ['f', 'u', 'sid', 'e', 's']) {
      const url = new URL(`${ctx.base}${photo.url}`)
      url.searchParams.delete(param)
      const res = await fetch(url)
      assert.equal(res.status, 403, `缺少 ${param} 参数必须 403`)
    }

    // 已过期签名链接（有效会话仍在）拒绝
    const expiredUrl = signMediaPath(photo.filename, {
      familyId: alice.family.id,
      userId: alice.user.id,
      sessionId: decodePart(alice.token, 1).sid,
      ttl: 1
    })
    await new Promise(r => setTimeout(r, 15))
    const expiredRes = await fetch(`${ctx.base}${expiredUrl}`)
    assert.equal(expiredRes.status, 403)
    assert.equal((await expiredRes.json()).reason, 'media-link-invalid')

    // 备份/恢复仅作用于当前家庭
    const aliceBackup = await fetch(`${ctx.base}/api/upload/backup`, { method: 'POST', headers: ctx.authHeaders(alice.token) })
    assert.equal(aliceBackup.status, 200)
    const aliceBackupBody = await aliceBackup.json()
    assert.equal(aliceBackupBody.data.summary.total, 2)
    const bobBackup = await fetch(`${ctx.base}/api/upload/backup`, { method: 'POST', headers: ctx.authHeaders(bob.token) })
    assert.equal(bobBackup.status, 200)
    const bobBackupBody = await bobBackup.json()
    assert.equal(bobBackupBody.data.summary.total, 0, 'bob 的备份不得包含 alice 家庭媒体')
    assert.equal(bobBackupBody.data.items.some(i => i.filename === photo.filename), false)
    const bobRestore = await fetch(`${ctx.base}/api/upload/restore`, { method: 'POST', headers: ctx.authHeaders(bob.token) })
    assert.equal(bobRestore.status, 200)

    // 家庭切换（membership 迁移到 bob 家庭）：旧媒体 URL 与旧家庭数据立即不可访问
    ctx.db.run('UPDATE family_memberships SET family_id = ? WHERE user_id = ?', [bob.family.id, alice.user.id])
    const oldMedia = await fetch(`${ctx.base}${photo.url}`)
    assert.equal(oldMedia.status, 403)
    assert.equal((await oldMedia.json()).reason, 'media-family-membership-required')
    const oldData = await ctx.getData(alice.token, 'secret_key')
    assert.equal(oldData.status, 200)
    assert.deepEqual(oldData.body.data, { owner: 'bob' }, '切换家庭后只能访问新家庭数据')
    const oldFamilyWrite = await ctx.putData(alice.token, 'secret_key', { x: 1 }, alice.family.id)
    assert.equal(oldFamilyWrite.status, 409)
    assert.equal(oldFamilyWrite.body.reason, 'family-scope-mismatch')
  } finally {
    await ctx.close()
  }
})

test('第三十三阶段：退出登录撤销会话后旧 Token/旧媒体链接 401，签名不可跨会话复用；备份目录异常明确失败', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('revoke')
    const photo = await ctx.upload(user.token, 'revoke.png')
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)

    const out = await ctx.logout(user.token)
    assert.equal(out.status, 200)
    assert.equal(out.body.revoked, true)
    assert.equal((await ctx.me(user.token)).status, 401)
    assert.equal((await ctx.getData(user.token)).status, 401)

    const oldMedia = await fetch(`${ctx.base}${photo.url}`)
    assert.equal(oldMedia.status, 401)
    assert.equal(oldMedia.headers.get('cache-control'), 'private, no-store')
    assert.equal((await oldMedia.json()).reason, 'media-session-revoked')

    // 重新登录不会恢复旧会话或旧链接
    const rel = await ctx.login(user.username, user.password)
    assert.equal(rel.status, 200)
    const newToken = rel.body.token
    assert.notEqual(decodePart(newToken, 1).sid, decodePart(user.token, 1).sid)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 401)
    const signRes = await fetch(`${ctx.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
      headers: ctx.authHeaders(newToken)
    })
    const signBody = await signRes.json()
    const newUrl = signBody.urls[photo.filename]
    assert.equal((await fetch(`${ctx.base}${newUrl}`)).status, 200)

    // 新会话的签名不能被篡改 sid 复用为旧会话/其他会话
    const hijack = new URL(`${ctx.base}${newUrl}`)
    hijack.searchParams.set('sid', decodePart(user.token, 1).sid)
    assert.equal((await fetch(hijack)).status, 403)

    // 备份目录异常（被普通文件占用）必须明确失败，不报告成功
    const blocked = path.join(ctx.root, 'blocked-backup-root')
    fs.writeFileSync(blocked, 'not-a-directory')
    ctx.setBackupDir(blocked)
    const backupFail = await fetch(`${ctx.base}/api/upload/backup`, { method: 'POST', headers: ctx.authHeaders(newToken) })
    assert.equal(backupFail.status, 503)
    const backupFailBody = await backupFail.json()
    assert.equal(backupFailBody.success, false)
    assert.equal(backupFailBody.reason, 'media-backup-failed')
    const restoreFail = await fetch(`${ctx.base}/api/upload/restore`, { method: 'POST', headers: ctx.authHeaders(newToken) })
    assert.equal(restoreFail.status, 503)
    assert.equal((await restoreFail.json()).reason, 'media-restore-failed')
  } finally {
    await ctx.close()
  }
})

test('第三十三阶段：服务真实重启后会话与撤销状态保持（真实子进程）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r33-restart-'))
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    JWT_SECRET: 'r33-restart-jwt-secret-0123456789abcdef',
    MEDIA_SECRET: 'r33-restart-media-secret-0123456789abcdef',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'R33-Restart-Admin-Passw0rd-2026!',
    INITIAL_INVITATION_CODE: 'R33RESTART',
    DATABASE_PATH: path.join(root, 'database.sqlite'),
    UPLOAD_DIR: path.join(root, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(root, 'media-archive')
  }
  const statePath = path.join(root, 'state.json')
  const run = script => spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 60000
  })
  const helpers = `
const headers = token => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'X-Auth-Token': token })
async function login(base) {
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: ${JSON.stringify(env.ADMIN_PASSWORD)} }) })
  return { status: res.status, body: await res.json().catch(() => null) }
}
async function me(base, token) {
  const res = await fetch(base + '/api/auth/me', { headers: headers(token) })
  return { status: res.status, body: await res.json().catch(() => null) }
}
async function uploadPhoto(base, token) {
  const png = Buffer.from(${JSON.stringify(PNG.toString('base64'))}, 'base64')
  const form = new FormData()
  form.append('image', new Blob([png], { type: 'image/png' }), 'r33-restart.png')
  const res = await fetch(base + '/api/upload/image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'X-Auth-Token': token }, body: form })
  return { status: res.status, body: await res.json().catch(() => null) }
}
function mediaUrl(base, target) { const u = new URL(target, base); return new URL(u.pathname + u.search, base).toString() }
`
  try {
    const p1 = run(`
import fs from 'node:fs'
${helpers}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const loginRes = await login(base)
if (loginRes.status !== 200) throw new Error('login failed ' + loginRes.status)
const token = loginRes.body.token
const photo = await uploadPhoto(base, token)
if (photo.status !== 200 || !photo.body?.data?.url) throw new Error('upload failed ' + photo.status + ' ' + JSON.stringify(photo.body))
fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify({ token, url: photo.body.data.url, filename: photo.body.data.filename }))
console.log('__P1__' + JSON.stringify({ loginStatus: loginRes.status, uploadStatus: photo.status }))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`)
    assert.equal(p1.status, 0, `第一次启动失败：\n${p1.stdout}\n${p1.stderr}`)
    assert.match(p1.stdout, /__P1__/)
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))

    const p2 = run(`
import fs from 'node:fs'
${helpers}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const state = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const meBefore = await me(base, state.token)
const mediaBefore = await fetch(mediaUrl(base, state.url))
const logoutRes = await fetch(base + '/api/auth/logout', { method: 'POST', headers: headers(state.token) })
const logoutBody = await logoutRes.json().catch(() => null)
console.log('__P2__' + JSON.stringify({
  meBefore: meBefore.status,
  mediaBefore: mediaBefore.status,
  logoutStatus: logoutRes.status,
  revoked: logoutBody?.revoked
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`)
    assert.equal(p2.status, 0, `第二次启动失败：\n${p2.stdout}\n${p2.stderr}`)
    const p2Match = /__P2__(\{.*\})/.exec(p2.stdout)
    assert.ok(p2Match, p2.stdout)
    const p2Data = JSON.parse(p2Match[1])
    assert.equal(p2Data.meBefore, 200, '重启后有效会话应保持')
    assert.equal(p2Data.mediaBefore, 200, '重启后旧媒体链接应保持有效')
    assert.equal(p2Data.logoutStatus, 200)
    assert.equal(p2Data.revoked, true)

    const p3 = run(`
import fs from 'node:fs'
${helpers}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const state = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const meOld = await me(base, state.token)
const mediaOld = await fetch(mediaUrl(base, state.url))
const mediaOldBody = await mediaOld.json().catch(() => null)
const loginRes = await login(base)
const newToken = loginRes.body?.token || ''
const meNew = newToken ? await me(base, newToken) : { status: null }
const signRes = await fetch(base + '/api/upload/sign?names=' + encodeURIComponent(state.filename), { headers: headers(newToken) })
const signBody = await signRes.json().catch(() => null)
const newUrl = signBody?.urls?.[state.filename] || ''
const mediaNew = newUrl ? await fetch(mediaUrl(base, newUrl)) : { status: null }
console.log('__P3__' + JSON.stringify({
  meOld: meOld.status,
  mediaOld: mediaOld.status,
  mediaOldReason: mediaOldBody?.reason || null,
  loginStatus: loginRes.status,
  meNew: meNew.status,
  mediaNew: mediaNew.status
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`)
    assert.equal(p3.status, 0, `第三次启动失败：\n${p3.stdout}\n${p3.stderr}`)
    const p3Match = /__P3__(\{.*\})/.exec(p3.stdout)
    assert.ok(p3Match, p3.stdout)
    const p3Data = JSON.parse(p3Match[1])
    assert.equal(p3Data.meOld, 401, '重启后已撤销旧 Token 必须 401')
    assert.equal(p3Data.mediaOld, 401, '重启后已撤销会话的旧媒体链接必须 401')
    assert.equal(p3Data.mediaOldReason, 'media-session-revoked')
    assert.equal(p3Data.loginStatus, 200)
    assert.equal(p3Data.meNew, 200)
    assert.equal(p3Data.mediaNew, 200)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
