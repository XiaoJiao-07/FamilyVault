// 第二十阶段 P2：媒体公网来源（第三方 ASR 媒体下载 URL）代理头信任边界验收测试
//
// 运行：node --test server/tests/public-media-origin.test.mjs
//
// 覆盖：
// - 生产环境优先使用严格校验的 PUBLIC_BASE_URL；非法 PUBLIC_BASE_URL 直接拒绝（不回退请求头）；
// - 未配置 PUBLIC_BASE_URL 时动态来源必须受 Express trust proxy 控制：
//   默认忽略 X-Forwarded-Host / X-Forwarded-Proto；仅显式 trust proxy 后才采信；
// - Host 头严格语法校验 + ALLOWED_HOSTS 白名单；生产环境未配置白名单拒绝动态来源；
// - 伪造 Host / X-Forwarded-Host / X-Forwarded-Proto 无法让服务端把第三方 ASR 媒体下载 URL
//   指向攻击者指定的域名；
// - 保留 Docker / 反向代理（PUBLIC_BASE_URL 或 allowed host + trust proxy）与本地开发/移动端兼容。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import express from 'express'
import jwt from 'jsonwebtoken'

import { createMemoryDatabase } from '../src/models/database.js'
import { getJwtSecret } from '../src/config/env.js'
import { createAuthSession } from '../src/services/authSessions.js'
import {
  parsePublicBaseUrl,
  normalizeHostHeader,
  parseAllowedHosts,
  resolveMediaPublicOrigin
} from '../src/config/httpPolicy.js'
import { createUploadRouter } from '../src/routes/upload.js'

const WAV = Buffer.concat([
  Buffer.from('524946462400000057415645666d7420100000000100010040 1f0000803e0000020010006461746100000000'.replace(/\s/g, ''), 'hex'),
  Buffer.alloc(64)
])

const SID = '7'.repeat(64)

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-public-origin-'))
}

async function setup({ env = {}, trustProxy = false } = {}) {
  const root = tmpRoot()
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })

  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', 'U1', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  createAuthSession(db, 1, { sid: SID })
  const token = jwt.sign({ sub: '1', username: 'u1', role: 'member', sid: SID }, getJwtSecret(), {
    algorithm: 'HS256',
    expiresIn: '1h',
    issuer: 'familyvault',
    audience: 'familyvault-api'
  })

  const calls = []
  const transcribeAudio = async input => {
    calls.push(input)
    return { text: 'mock-transcript', demo: false, provider: 'mock' }
  }

  const app = express()
  app.use(express.json())
  if (trustProxy !== false) app.set('trust proxy', trustProxy)
  app.use('/api/upload', createUploadRouter({
    getDatabase: async () => db,
    getUploadDir: () => uploadDir,
    getBackupDir: () => backupDir,
    persistenceOptions: { save() {} },
    env,
    transcribeAudio
  }))
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, message: err.message })
  })

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const port = server.address().port
  return {
    root,
    port,
    token,
    calls,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(resolve)
      fs.rmSync(root, { recursive: true, force: true })
    })
  }
}

function multipartAudio(duration = '1.0') {
  const boundary = `----fv-origin-${crypto.randomBytes(6).toString('hex')}`
  const chunks = []
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="duration"\r\n\r\n${duration}\r\n`
  ))
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="voice.wav"\r\nContent-Type: audio/wav\r\n\r\n`
  ))
  chunks.push(WAV)
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`))
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}

function rawJson(port, { method = 'POST', pathname, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      headers: { ...headers, ...(body ? { 'Content-Length': body.length } : {}) }
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function uploadAudio(port, token, { hostHeader = null, extraHeaders = {} } = {}) {
  const { body, contentType } = multipartAudio('1.0')
  const headers = {
    Authorization: `Bearer ${token}`,
    'X-Auth-Token': token,
    'Content-Type': contentType,
    ...(hostHeader ? { Host: hostHeader } : {}),
    ...extraHeaders
  }
  return rawJson(port, { pathname: '/api/upload/audio', headers, body })
}

test('公网来源解析器：PUBLIC_BASE_URL 严格校验，Host 严格校验，ALLOWED_HOSTS 拒绝通配与非法项', () => {
  assert.deepEqual(parsePublicBaseUrl('https://vault.example.com'), { ok: true, base: 'https://vault.example.com' })
  assert.deepEqual(parsePublicBaseUrl('https://vault.example.com:8443/'), { ok: true, base: 'https://vault.example.com:8443' })
  assert.deepEqual(parsePublicBaseUrl('http://127.0.0.1:3000'), { ok: true, base: 'http://127.0.0.1:3000' })
  for (const bad of [
    '',
    'ftp://vault.example.com',
    'https://user:pass@vault.example.com',
    'https://vault.example.com/path',
    'https://vault.example.com/?x=1',
    'https://vault.example.com/#frag',
    'https://*.example.com',
    'javascript:alert(1)'
  ]) {
    assert.equal(parsePublicBaseUrl(bad).ok, false, `应拒绝 PUBLIC_BASE_URL=${bad}`)
  }

  assert.equal(normalizeHostHeader('vault.example.com:8443'), 'vault.example.com:8443')
  assert.equal(normalizeHostHeader('LOCALHOST:3000'), 'localhost:3000')
  assert.equal(normalizeHostHeader('[::1]:3000'), '[::1]:3000')
  for (const bad of [
    '',
    'evil.example@vault.example.com',
    'vault.example.com/path',
    'vault.example.com\\path',
    'evil.example:99999',
    '*.example.com',
    'vault.example.com, evil.example',
    'vault example.com',
    'https://vault.example.com'
  ]) {
    assert.equal(normalizeHostHeader(bad), null, `应拒绝 Host=${bad}`)
  }

  assert.deepEqual(parseAllowedHosts('vault.example.com, 10.0.0.5:8080'), {
    ok: true,
    hosts: ['vault.example.com', '10.0.0.5:8080']
  })
  assert.equal(parseAllowedHosts('*').ok, false)
  assert.equal(parseAllowedHosts('vault.example.com/path').ok, false)
  assert.equal(parseAllowedHosts('https://vault.example.com').ok, false)
})

test('生产环境 + 合法 PUBLIC_BASE_URL：伪造 Host / X-Forwarded-Host / X-Forwarded-Proto 均无法改变 ASR 下载域名', async () => {
  const ctx = await setup({
    env: { NODE_ENV: 'production', PUBLIC_BASE_URL: 'https://vault.example.com' }
  })
  try {
    const res = await uploadAudio(ctx.port, ctx.token, {
      hostHeader: 'attacker.example',
      extraHeaders: {
        'X-Forwarded-Host': 'attacker.example:8443',
        'X-Forwarded-Proto': 'http'
      }
    })
    assert.equal(res.status, 200, res.text)
    assert.equal(ctx.calls.length, 1, '应使用合法 PUBLIC_BASE_URL 构造公网 URL 并调用转写')
    const publicUrl = new URL(ctx.calls[0].publicUrl)
    assert.equal(publicUrl.origin, 'https://vault.example.com')
    assert.equal(publicUrl.pathname.startsWith('/api/upload/'), true)
    assert.equal(ctx.calls[0].publicUrl.includes('attacker.example'), false)
    assert.match(publicUrl.searchParams.get('sid'), /^[a-f0-9]{64}$/)
  } finally {
    await ctx.close()
  }
})

test('生产环境 + 非法 PUBLIC_BASE_URL：fail-closed 跳过外部转写，不回退到可伪造请求头', async () => {
  for (const bad of ['https://vault.example.com/path?x=1', 'ftp://vault.example.com', 'https://*.example.com']) {
    const ctx = await setup({ env: { NODE_ENV: 'production', PUBLIC_BASE_URL: bad } })
    try {
      const res = await uploadAudio(ctx.port, ctx.token, {
        hostHeader: 'vault.example.com',
        extraHeaders: { 'X-Forwarded-Host': 'attacker.example', 'X-Forwarded-Proto': 'https' }
      })
      assert.equal(res.status, 200, res.text)
      assert.equal(ctx.calls.length, 0, `非法 PUBLIC_BASE_URL=${bad} 不得回退请求头调用 ASR`)
    } finally {
      await ctx.close()
    }
  }
})

test('生产环境无 PUBLIC_BASE_URL：默认忽略 X-Forwarded-* 且无 ALLOWED_HOSTS 时拒绝动态来源', async () => {
  const ctx = await setup({ env: { NODE_ENV: 'production' } })
  try {
    // 无白名单：即使 Host 语法合法也拒绝，避免客户端用 Host 头指定第三方域名
    const noAllow = await uploadAudio(ctx.port, ctx.token, {
      hostHeader: 'attacker.example',
      extraHeaders: { 'X-Forwarded-Host': 'attacker.example', 'X-Forwarded-Proto': 'https' }
    })
    assert.equal(noAllow.status, 200, noAllow.text)
    assert.equal(ctx.calls.length, 0, '生产环境未配置 PUBLIC_BASE_URL/ALLOWED_HOSTS 时必须跳过外部转写')
  } finally {
    await ctx.close()
  }
})

test('生产环境 + ALLOWED_HOSTS：Host 必须命中白名单；默认 trust proxy=false 忽略 X-Forwarded-Host/Proto', async () => {
  const ctx = await setup({
    env: { NODE_ENV: 'production', ALLOWED_HOSTS: 'vault.example.com, internal:8080' }
  })
  try {
    // 未命中白名单 + 伪造 X-Forwarded-Host 指向白名单域名（trust proxy=false 必须忽略）
    const forged = await uploadAudio(ctx.port, ctx.token, {
      hostHeader: 'attacker.example',
      extraHeaders: { 'X-Forwarded-Host': 'vault.example.com', 'X-Forwarded-Proto': 'https' }
    })
    assert.equal(forged.status, 200, forged.text)
    assert.equal(ctx.calls.length, 0, 'X-Forwarded-Host 在未信任代理时不得参与解析')

    // 命中白名单：协议取真实连接协议 http，忽略伪造的 X-Forwarded-Proto=https
    const allowed = await uploadAudio(ctx.port, ctx.token, {
      hostHeader: 'vault.example.com',
      extraHeaders: { 'X-Forwarded-Host': 'attacker.example', 'X-Forwarded-Proto': 'https' }
    })
    assert.equal(allowed.status, 200, allowed.text)
    assert.equal(ctx.calls.length, 1)
    const publicUrl = new URL(ctx.calls[0].publicUrl)
    assert.equal(publicUrl.origin, 'http://vault.example.com', '未信任代理时必须使用真实连接协议')
    assert.equal(ctx.calls[0].publicUrl.includes('attacker.example'), false)
  } finally {
    await ctx.close()
  }
})

test('生产环境 + ALLOWED_HOSTS + 显式 trust proxy：仅采信可信代理的 X-Forwarded-Host/Proto，且仍受白名单约束', async () => {
  const ctx = await setup({
    env: { NODE_ENV: 'production', ALLOWED_HOSTS: 'vault.example.com' },
    trustProxy: 1
  })
  try {
    const ok = await uploadAudio(ctx.port, ctx.token, {
      hostHeader: 'internal:8080',
      extraHeaders: { 'X-Forwarded-Host': 'vault.example.com', 'X-Forwarded-Proto': 'https' }
    })
    assert.equal(ok.status, 200, ok.text)
    assert.equal(ctx.calls.length, 1)
    assert.equal(new URL(ctx.calls[0].publicUrl).origin, 'https://vault.example.com')

    // 可信代理后仍不能指定白名单外的第三方域名
    const evil = await uploadAudio(ctx.port, ctx.token, {
      hostHeader: 'internal:8080',
      extraHeaders: { 'X-Forwarded-Host': 'attacker.example', 'X-Forwarded-Proto': 'https' }
    })
    assert.equal(evil.status, 200, evil.text)
    assert.equal(ctx.calls.length, 1, 'X-Forwarded-Host 不在 ALLOWED_HOSTS 时必须拒绝')
  } finally {
    await ctx.close()
  }
})

test('非生产环境：仅允许回环动态来源（本地开发/移动端调试），伪造第三方 Host/Forwarded 头仍被拒绝', async () => {
  const ctx = await setup({ env: { NODE_ENV: 'development' } })
  try {
    const ok = await uploadAudio(ctx.port, ctx.token, {
      hostHeader: `127.0.0.1:${ctx.port}`,
      extraHeaders: { 'X-Forwarded-Host': 'attacker.example', 'X-Forwarded-Proto': 'https' }
    })
    assert.equal(ok.status, 200, ok.text)
    assert.equal(ctx.calls.length, 1)
    assert.equal(new URL(ctx.calls[0].publicUrl).origin, `http://127.0.0.1:${ctx.port}`)

    const evil = await uploadAudio(ctx.port, ctx.token, {
      hostHeader: 'attacker.example',
      extraHeaders: { 'X-Forwarded-Host': '127.0.0.1', 'X-Forwarded-Proto': 'https' }
    })
    assert.equal(evil.status, 200, evil.text)
    assert.equal(ctx.calls.length, 1, '非回环 Host 不得用于构造外部 ASR URL')
  } finally {
    await ctx.close()
  }
})

test('resolveMediaPublicOrigin：显式 PBU 请求对象与非法配置返回明确原因', () => {
  const fakeReq = (overrides = {}) => ({
    protocol: 'http',
    headers: { host: 'vault.example.com' },
    app: { get: () => false },
    ...overrides
  })
  assert.deepEqual(
    resolveMediaPublicOrigin(fakeReq(), { PUBLIC_BASE_URL: 'https://vault.example.com' }),
    { ok: true, base: 'https://vault.example.com', source: 'public-base-url' }
  )
  assert.equal(resolveMediaPublicOrigin(fakeReq(), { NODE_ENV: 'production' }).ok, false)
  assert.deepEqual(
    resolveMediaPublicOrigin(fakeReq(), { NODE_ENV: 'production', ALLOWED_HOSTS: 'vault.example.com' }),
    { ok: true, base: 'http://vault.example.com', source: 'request' }
  )
  // 伪造的 Forwarded 头在 trust proxy=false 时完全不参与
  assert.equal(
    resolveMediaPublicOrigin(fakeReq({
      headers: { host: 'evil.example', 'x-forwarded-host': 'vault.example.com' },
      app: { get: () => false }
    }), { NODE_ENV: 'production', ALLOWED_HOSTS: 'vault.example.com' }).ok,
    false
  )
  // 非法协议（即使是可信代理传入）也拒绝
  assert.equal(
    resolveMediaPublicOrigin(fakeReq({ protocol: 'javascript' }), { NODE_ENV: 'development' }).ok,
    false
  )
})
