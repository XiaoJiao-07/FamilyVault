// 第三十四阶段：认证、家庭数据与媒体访问安全回归（真实 Express HTTP + 真实 sql.js 内存数据库）
//
// 运行：node --test server/tests/auth-security-regression-r34.test.mjs
//
// 显式对应第三十四阶段任务书“任务3”十项验证要求：
//   1. 未登录请求返回 401
//   2. 伪造 JWT、错误签名、过期 Token 被拒绝
//   3. HS384、HS512、alg:none 被拒绝
//   4. 已撤销 sid 无法继续访问
//   5. 退出登录后旧 Token 失效
//   6. 退出登录后旧媒体链接失效
//   7. 跨家庭数据访问被拒绝
//   8. 缺失 expectedFamilyId 被拒绝
//   9. 媒体签名篡改后无法下载
//  10. 备份恢复失败不能返回虚假成功
//
// 全部验证均通过真实 HTTP 请求与真实服务端实现完成（非源码字符串断言、非前端隐藏）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import express from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'

import { createMemoryDatabase, resetPersistenceStateForTests } from '../src/models/database.js'
import {
  createAuthRouter,
  verifyAuthToken,
  TOKEN_ALGORITHM,
  TOKEN_ISSUER,
  TOKEN_AUDIENCE
} from '../src/routes/auth.js'
import { createDataRouter } from '../src/routes/data.js'
import { createUploadRouter } from '../src/routes/upload.js'
import { signMediaPath } from '../src/services/mediaAccess.js'
import { getJwtSecret } from '../src/config/env.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const INVITE = 'R34INVITE'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function decodePart(token, index) {
  return JSON.parse(Buffer.from(String(token).split('.')[index], 'base64url').toString('utf8'))
}

function b64urlJson(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r34-auth-'))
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
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance))
    instance.on('error', reject)
  })
  const base = `http://127.0.0.1:${server.address().port}`

  async function register(prefix) {
    const username = `${prefix}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 20)
    const password = 'r34-pass-12345'
    const res = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, displayName: username, password, invitationCode: INVITE })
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
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function upload(token, name = 'r34.png') {
    const form = new FormData()
    form.append('image', new Blob([PNG], { type: 'image/png' }), name)
    const res = await fetch(`${base}/api/upload/image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token },
      body: form
    })
    const body = await res.json().catch(() => null)
    assert.equal(res.status, 200, JSON.stringify(body))
    return body.data
  }

  function authHeaders(token) {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
  }

  async function me(token) {
    return fetch(`${base}/api/auth/me`, { headers: authHeaders(token) })
  }

  async function putData(token, key, body) {
    const res = await fetch(`${base}/api/data/${key}`, {
      method: 'PUT',
      headers: authHeaders(token),
      body: JSON.stringify(body)
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function getData(token, key) {
    const res = await fetch(`${base}/api/data${key ? `/${key}` : ''}`, { headers: authHeaders(token) })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function logout(token) {
    const res = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: authHeaders(token) })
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
    me,
    putData,
    getData,
    logout,
    authHeaders,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(() => {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        resolve()
      })
    })
  }
}

test('任务3-1/2/3/4：未登录 401；伪造/错误签名/过期/HS384/HS512/alg:none 全部 401（真实 HTTP）', async () => {
  const ctx = await setup()
  try {
    // 未登录
    for (const url of ['/api/auth/me', '/api/data', '/api/upload/sign?names=x.png']) {
      const res = await fetch(`${ctx.base}${url}`)
      assert.equal(res.status, 401, `未登录 ${url} 必须 401`)
    }

    const user = await ctx.register('authz')
    const payload = decodePart(user.token, 1)
    const secret = getJwtSecret()
    const claims = { sub: String(user.user.id), username: user.user.username, role: 'member', sid: payload.sid }
    const now = Math.floor(Date.now() / 1000)

    const cases = [
      ['错误签名', jwt.sign(claims, 'wrong-secret-0123456789abcdef-0123456789abcdef', {
        algorithm: TOKEN_ALGORITHM, expiresIn: '1h', issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE
      })],
      ['HS384', jwt.sign(claims, secret, { algorithm: 'HS384', expiresIn: '1h', issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE })],
      ['HS512', jwt.sign(claims, secret, { algorithm: 'HS512', expiresIn: '1h', issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE })],
      ['alg:none 无签名', `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson({
        ...claims, iss: TOKEN_ISSUER, aud: TOKEN_AUDIENCE, iat: now, exp: now + 3600
      })}.`],
      ['alg:none 伪造签名', `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson({
        ...claims, iss: TOKEN_ISSUER, aud: TOKEN_AUDIENCE, iat: now, exp: now + 3600
      })}.AAAA`],
      ['过期 Token', jwt.sign(claims, secret, { algorithm: TOKEN_ALGORITHM, expiresIn: -3600, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE })],
      ['缺失 sid', jwt.sign({ sub: String(user.user.id), username: user.user.username }, secret, {
        algorithm: TOKEN_ALGORITHM, expiresIn: '1h', issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE
      })],
      ['篡改签名段', `${user.token.split('.')[0]}.${user.token.split('.')[1]}.${user.token.split('.')[2].slice(0, -2)}xx`]
    ]

    for (const [label, token] of cases) {
      const verified = verifyAuthToken(token)
      assert.equal(verified.ok, false, `${label} verifyAuthToken 不应通过`)
      const res = await ctx.me(token)
      assert.equal(res.status, 401, `${label} 访问 /api/auth/me 必须 401`)
      const body = await res.json()
      assert.equal(body.success, false)
    }

    // 有效 Token 仍可访问，确认拒绝针对异常令牌而非整组失效
    assert.equal((await ctx.me(user.token)).status, 200)
  } finally {
    await ctx.close()
  }
})

test('任务3-7/8：缺失或错误 expectedFamilyId 409；缺失/过期 baseVersion 409；跨家庭读写隔离（真实 HTTP）', async () => {
  const ctx = await setup()
  try {
    const alice = await ctx.register('scopeA')
    const bob = await ctx.register('scopeB')

    // 缺失 expectedFamilyId：即使首次写入也拒绝
    const noScope = await ctx.putData(alice.token, 'r34_scope', { value: { secret: 'x' }, baseVersion: null })
    assert.equal(noScope.status, 409)
    assert.equal(noScope.body.conflict, true)
    assert.equal(noScope.body.reason, 'family-scope-mismatch')
    assert.equal((await ctx.getData(alice.token, 'r34_scope')).body.data, null)

    // 错误 expectedFamilyId（声明他人家庭）：拒绝且目标家庭/自己家庭均无数据
    const wrongScope = await ctx.putData(alice.token, 'r34_scope', {
      value: { secret: 'x' }, baseVersion: null, expectedFamilyId: bob.family.id
    })
    assert.equal(wrongScope.status, 409)
    assert.equal(wrongScope.body.reason, 'family-scope-mismatch')

    // 正确 expectedFamilyId 首次写入成功
    const created = await ctx.putData(alice.token, 'r34_scope', {
      value: { owner: 'alice' }, baseVersion: null, expectedFamilyId: alice.family.id
    })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const v1 = created.body.version
    assert.ok(v1)

    // 已存在记录缺少 baseVersion -> 409 missing-base-version 且不覆盖
    const missingBase = await ctx.putData(alice.token, 'r34_scope', {
      value: { owner: 'overwrite' }, expectedFamilyId: alice.family.id
    })
    assert.equal(missingBase.status, 409)
    assert.equal(missingBase.body.conflict, true)
    assert.equal(missingBase.body.reason, 'missing-base-version')
    assert.deepEqual(missingBase.body.data, { owner: 'alice' })
    assert.equal(missingBase.body.version, v1)

    // 版本过期 -> 409 version-mismatch 并返回服务端值/版本
    const stale = await ctx.putData(alice.token, 'r34_scope', {
      value: { owner: 'stale' }, baseVersion: 'stale-version', expectedFamilyId: alice.family.id
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.reason, 'version-mismatch')
    assert.deepEqual(stale.body.data, { owner: 'alice' })
    assert.deepEqual((await ctx.getData(alice.token, 'r34_scope')).body.data, { owner: 'alice' })

    // 正确 baseVersion 才允许更新
    const updated = await ctx.putData(alice.token, 'r34_scope', {
      value: { owner: 'alice-v2' }, baseVersion: v1, expectedFamilyId: alice.family.id
    })
    assert.equal(updated.status, 200)
    assert.notEqual(updated.body.version, v1)

    // 跨家庭读取：bob 单条为 null、全量数据不含 alice 的 key
    assert.equal((await ctx.getData(bob.token, 'r34_scope')).body.data, null)
    const bobAll = await ctx.getData(bob.token)
    assert.equal(bobAll.body.familyId, bob.family.id)
    assert.equal(Object.prototype.hasOwnProperty.call(bobAll.body.data || {}, 'r34_scope'), false)
  } finally {
    await ctx.close()
  }
})

test('任务3-7：家庭切换后旧家庭数据与旧媒体立即不可访问（真实 HTTP）', async () => {
  const ctx = await setup()
  try {
    const alice = await ctx.register('switchA')
    const bob = await ctx.register('switchB')
    const photo = await ctx.upload(alice.token, 'switch.png')
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)

    const created = await ctx.putData(alice.token, 'r34_switch', {
      value: { family: 'A' }, baseVersion: null, expectedFamilyId: alice.family.id
    })
    assert.equal(created.status, 200)

    // 把 alice 的 membership 切换到 bob 的家庭（模拟家庭切换）
    ctx.db.run('UPDATE family_memberships SET family_id = ? WHERE user_id = ?', [bob.family.id, alice.user.id])

    // 旧家庭媒体链接立即 403（当前用户不再属于该媒体家庭）
    const oldMedia = await fetch(`${ctx.base}${photo.url}`)
    assert.equal(oldMedia.status, 403)
    assert.equal((await oldMedia.json()).reason, 'media-family-membership-required')

    // 旧家庭数据不可读（新家庭视图中没有旧 key），旧家庭写入被 409 拒绝
    const oldRead = await ctx.getData(alice.token, 'r34_switch')
    assert.equal(oldRead.status, 200)
    assert.equal(oldRead.body.data, null)
    const oldWrite = await ctx.putData(alice.token, 'r34_switch', {
      value: { family: 'A2' }, baseVersion: null, expectedFamilyId: alice.family.id
    })
    assert.equal(oldWrite.status, 409)
    assert.equal(oldWrite.body.reason, 'family-scope-mismatch')

    // bob 备份不包含 alice 的媒体；bob 不能为 alice 媒体换取签名
    const bobBackup = await fetch(`${ctx.base}/api/upload/backup`, { method: 'POST', headers: ctx.authHeaders(bob.token) })
    assert.equal(bobBackup.status, 200)
    const bobBackupBody = await bobBackup.json()
    assert.equal(bobBackupBody.data.items.some(item => item.filename === photo.filename), false)
    const bobSign = await fetch(`${ctx.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
      headers: ctx.authHeaders(bob.token)
    })
    assert.equal((await bobSign.json()).urls[photo.filename], undefined)
  } finally {
    await ctx.close()
  }
})

test('任务3-4/5/6：退出登录撤销会话后旧 Token 与旧媒体链接失效，已撤销 sid 不能继续访问（真实 HTTP）', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('revoke')
    const photo = await ctx.upload(user.token, 'revoke.png')
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)

    const out = await ctx.logout(user.token)
    assert.equal(out.status, 200)
    assert.equal(out.body.revoked, true)

    // 旧 Token 失效（/me、/api/data 均 401）
    assert.equal((await ctx.me(user.token)).status, 401)
    assert.equal((await ctx.getData(user.token)).status, 401)

    // 旧媒体链接失效且不可缓存
    const oldMedia = await fetch(`${ctx.base}${photo.url}`)
    assert.equal(oldMedia.status, 401)
    assert.equal(oldMedia.headers.get('cache-control'), 'private, no-store')
    assert.equal((await oldMedia.json()).reason, 'media-session-revoked')

    // 重新登录创建新会话：旧会话/旧链接仍失效，新签名链接可用
    const relogin = await ctx.login(user.username, user.password)
    assert.equal(relogin.status, 200)
    const newToken = relogin.body.token
    assert.notEqual(decodePart(newToken, 1).sid, decodePart(user.token, 1).sid)
    assert.equal((await ctx.me(newToken)).status, 200)
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 401)

    const signRes = await fetch(`${ctx.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
      headers: ctx.authHeaders(newToken)
    })
    const signBody = await signRes.json()
    const newUrl = signBody.urls[photo.filename]
    assert.ok(newUrl)
    assert.equal((await fetch(`${ctx.base}${newUrl}`)).status, 200)

    // 新链接篡改 sid 复用旧会话 -> 签名校验失败 403
    const hijack = new URL(`${ctx.base}${newUrl}`)
    hijack.searchParams.set('sid', decodePart(user.token, 1).sid)
    assert.equal((await fetch(hijack)).status, 403)
  } finally {
    await ctx.close()
  }
})

test('任务3-9：媒体签名篡改/缺参数/过期不可下载，其他家庭无法换取签名（真实 HTTP）', async () => {
  const ctx = await setup()
  try {
    const alice = await ctx.register('mediaA')
    const bob = await ctx.register('mediaB')
    const photo = await ctx.upload(alice.token, 'a.png')
    const photo2 = await ctx.upload(alice.token, 'a2.png')

    const tamperCases = [
      ['s 签名', (u) => u.searchParams.set('s', 'AAAA')],
      ['f 家庭', (u) => u.searchParams.set('f', String(bob.family.id))],
      ['u 用户', (u) => u.searchParams.set('u', String(bob.user.id))],
      ['sid 会话', (u) => u.searchParams.set('sid', 'f'.repeat(64))],
      ['e 过期时间', (u) => u.searchParams.set('e', String(Number(u.searchParams.get('e')) + 3600000))],
      ['文件名路径', (u) => { u.pathname = `/api/upload/${encodeURIComponent(photo2.filename)}` }]
    ]
    for (const [label, mutate] of tamperCases) {
      const url = new URL(`${ctx.base}${photo.url}`)
      mutate(url)
      const res = await fetch(url)
      assert.equal(res.status, 403, `篡改${label}必须 403`)
      assert.equal((await res.json()).reason, 'media-link-invalid')
    }
    for (const param of ['f', 'u', 'sid', 'e', 's']) {
      const url = new URL(`${ctx.base}${photo.url}`)
      url.searchParams.delete(param)
      const res = await fetch(url)
      assert.equal(res.status, 403, `缺少参数 ${param} 必须 403`)
      assert.equal((await res.json()).reason, 'media-link-invalid')
    }

    // 过期签名（真实签名函数 ttl=1ms，等待超过 TTL）-> 403
    const expiredUrl = signMediaPath(photo.filename, {
      familyId: alice.family.id,
      userId: alice.user.id,
      sessionId: decodePart(alice.token, 1).sid,
      ttl: 1
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const expiredRes = await fetch(`${ctx.base}${expiredUrl}`)
    assert.equal(expiredRes.status, 403)
    assert.equal((await expiredRes.json()).reason, 'media-link-invalid')

    // 其他家庭（bob）不能为 alice 的媒体换取签名链接
    const bobSign = await fetch(`${ctx.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
      headers: ctx.authHeaders(bob.token)
    })
    assert.equal(bobSign.status, 200)
    assert.equal(Object.prototype.hasOwnProperty.call((await bobSign.json()).urls, photo.filename), false)
  } finally {
    await ctx.close()
  }
})

test('任务3-10：备份/恢复失败必须明确返回 503，不得返回虚假成功且不得破坏原媒体（真实 HTTP）', async () => {
  const ctx = await setup()
  try {
    const user = await ctx.register('backup')
    const photo = await ctx.upload(user.token, 'keep.png')
    assert.equal((await fetch(`${ctx.base}${photo.url}`)).status, 200)

    // 让备份根目录被普通文件占用（真实 I/O 异常）
    const blocked = path.join(ctx.root, 'blocked-backup')
    fs.writeFileSync(blocked, 'not-a-directory')
    ctx.setBackupDir(blocked)

    const backupFail = await fetch(`${ctx.base}/api/upload/backup`, {
      method: 'POST',
      headers: ctx.authHeaders(user.token)
    })
    assert.equal(backupFail.status, 503)
    const backupBody = await backupFail.json()
    assert.equal(backupBody.success, false)
    assert.equal(backupBody.reason, 'media-backup-failed')

    const restoreFail = await fetch(`${ctx.base}/api/upload/restore`, {
      method: 'POST',
      headers: ctx.authHeaders(user.token)
    })
    assert.equal(restoreFail.status, 503)
    const restoreBody = await restoreFail.json()
    assert.equal(restoreBody.success, false)
    assert.equal(restoreBody.reason, 'media-restore-failed')

    // 失败后原媒体记录与文件保持可用（没有因失败回滚丢失）
    const manifest = await fetch(`${ctx.base}/api/upload/manifest`, { headers: ctx.authHeaders(user.token) })
    assert.equal(manifest.status, 200)
    const manifestBody = await manifest.json()
    assert.equal(manifestBody.data.items.some(item => item.filename === photo.filename), true)
    const stillThere = await fetch(`${ctx.base}${photo.url}`)
    assert.equal(stillThere.status, 200)
    assert.deepEqual(Buffer.from(await stillThere.arrayBuffer()), PNG)
  } finally {
    await ctx.close()
  }
})
