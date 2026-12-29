#!/usr/bin/env node
/**
 * 第四十一阶段任务七：bearer → both → cookie 迁移与回滚隔离演练
 *
 * 仅在系统临时目录的隔离 SQLite 数据库与 HTTPS localhost 测试服务中执行；
 * 不修改生产配置、不真实灰度、不撤销真实用户会话、不操作真实备份。
 * 输出证据 JSON（默认 <out-dir>/migration-rollback-drill.json）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { generateLocalhostCert, closeDatabaseAndReleaseLock } from '../e2e/tls-test-server.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

function parseArgs(argv) {
  const out = { outDir: path.join(os.tmpdir(), 'fv-r41-migration-drill') }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out-dir') out.outDir = path.resolve(argv[++i])
  }
  return out
}

async function startMode(mode, commonEnv, certs) {
  for (const [k, v] of Object.entries(commonEnv)) process.env[k] = v
  process.env.AUTH_TRANSPORT = mode
  process.env.AUTH_COOKIE_ROLLOUT_ACCEPTED = 'true'
  const appModule = await import(pathToFileURL(path.join(ROOT, 'server/src/app.js')).href)
  const { assertSecurityConfig } = await import(pathToFileURL(path.join(ROOT, 'server/src/config/env.js')).href)
  const { initDatabase } = await import(pathToFileURL(path.join(ROOT, 'server/src/models/database.js')).href)
  assertSecurityConfig()
  await initDatabase()
  const https = await import('node:https')
  const server = https.createServer({ key: certs.key, cert: certs.cert }, appModule.createApp({ env: process.env }))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, resolve)
  })
  return { server, base: `https://localhost:${server.address().port}`, mode }
}

async function stopMode(s) {
  await new Promise(resolve => {
    s.server.close(resolve)
    s.server.closeAllConnections?.()
  })
}

function cookieOf(res, name) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean)
  return raw.map(line => String(line).split(';')[0]).find(pair => pair.startsWith(`${name}=`)) || ''
}

function cookieValue(res, name) {
  const pair = cookieOf(res, name)
  return pair ? pair.slice(name.length + 1) : ''
}

function csrfOf(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean)
  const line = raw.find(l => l.startsWith('__Host-fv_csrf='))
  const pair = line ? line.split(';')[0] : ''
  return pair ? decodeURIComponent(pair.slice('__Host-fv_csrf='.length)) : ''
}

async function register(base, username) {
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, displayName: username, password: 'r41-drill-pass', invitationCode: 'R41DRILL' })
  })
  if (res.status !== 200) throw new Error(`register failed: ${res.status} ${await res.text()}`)
  const body = await res.json()
  return { body, session: cookieValue(res, '__Host-fv_session'), csrf: csrfOf(res), setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [] }
}

async function login(base, username) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'r41-drill-pass' })
  })
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`)
  const body = await res.json()
  return { body, session: cookieValue(res, '__Host-fv_session'), csrf: csrfOf(res), setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [] }
}

async function writeData(base, { token, session, csrf, key, value, familyId }) {
  const headers = { Origin: base, 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  if (session) headers.Cookie = `__Host-fv_session=${encodeURIComponent(session)}${csrf ? `; __Host-fv_csrf=${encodeURIComponent(csrf)}` : ''}`
  if (csrf) headers['X-CSRF-Token'] = csrf
  const res = await fetch(`${base}/api/data/${key}`, {
    method: 'PUT', headers,
    body: JSON.stringify({ value, baseVersion: null, expectedFamilyId: familyId })
  })
  const body = await res.json().catch(() => null)
  return { status: res.status, body }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  fs.mkdirSync(args.outDir, { recursive: true })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r41-drill-'))
  const certs = generateLocalhostCert(path.join(tmp, 'certs'))
  const { getDatabase } = await import(pathToFileURL(path.join(ROOT, 'server/src/models/database.js')).href)
  const { hashSessionId, revokeAllActiveAuthSessions } = await import(pathToFileURL(path.join(ROOT, 'server/src/services/authSessions.js')).href)
  const commonEnv = {
    NODE_ENV: 'production',
    JWT_SECRET: 'r41-drill-jwt-secret-0123456789abcdef',
    MEDIA_SECRET: 'r41-drill-media-secret-0123456789abcdef',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'r41-drill-admin-password',
    INITIAL_INVITATION_CODE: 'R41DRILL',
    DATABASE_PATH: path.join(tmp, 'database.sqlite'),
    UPLOAD_DIR: path.join(tmp, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(tmp, 'media-archive')
  }
  const report = {
    startedAt: new Date().toISOString(),
    isolated: true,
    productionModified: false,
    realUserSessionsRevoked: false,
    phases: {},
    rollback: {},
    fullRevocationRiskDrill: {}
  }

  let s = null
  try {
    // 1. bearer 阶段
    s = await startMode('bearer', commonEnv, certs)
    const bearerUser = await register(s.base, 'drill_bearer')
    assert.ok(bearerUser.body.token)
    assert.equal(bearerUser.session, '', 'bearer 阶段不得签发 Cookie')
    const bearerWrite = await writeData(s.base, {
      token: bearerUser.body.token, key: 'drill_bearer_key',
      value: 'bearer-data', familyId: bearerUser.body.user.familyId
    })
    assert.equal(bearerWrite.status, 200)
    report.phases.bearer = { ok: true, cookieIssued: false, writeStatus: bearerWrite.status, user: bearerUser.body.user.username }
    await stopMode(s); s = null

    // 2. both 阶段（同一隔离数据库）
    s = await startMode('both', commonEnv, certs)
    const bothUser = await login(s.base, bearerUser.body.user.username)
    assert.ok(bothUser.body.token && bothUser.session && bothUser.csrf, 'both 必须同时下发 Bearer 与 Cookie')
    const bearerOnly = await fetch(`${s.base}/api/auth/me`, { headers: { Authorization: `Bearer ${bothUser.body.token}` } })
    assert.equal(bearerOnly.status, 200)
    const cookieOnly = await fetch(`${s.base}/api/auth/me`, { headers: { Cookie: `__Host-fv_session=${encodeURIComponent(bothUser.session)}` } })
    assert.equal(cookieOnly.status, 200)
    const dual = await fetch(`${s.base}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${bothUser.body.token}`,
        Cookie: `__Host-fv_session=${encodeURIComponent(bothUser.session)}`
      }
    })
    assert.equal(dual.status, 200)
    const conflict = await fetch(`${s.base}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${bearerUser.body.token}`,
        Cookie: `__Host-fv_session=${encodeURIComponent(bothUser.session)}`
      }
    })
    assert.equal(conflict.status, 401)
    assert.equal((await conflict.json()).reason, 'auth-credential-conflict')
    report.phases.both = {
      ok: true, bearerOnly: bearerOnly.status, cookieOnly: cookieOnly.status,
      dual: dual.status, crossSessionConflict: conflict.status
    }
    await stopMode(s); s = null

    // 3. cookie 阶段（同一隔离数据库）
    s = await startMode('cookie', commonEnv, certs)
    const cookieUser = await login(s.base, bearerUser.body.user.username)
    assert.equal(cookieUser.body.token, undefined, 'cookie 阶段响应体不得包含 JWT')
    assert.ok(cookieUser.session && cookieUser.csrf)
    const cookieWrite = await writeData(s.base, {
      session: cookieUser.session, csrf: cookieUser.csrf,
      key: 'drill_cookie_key', value: 'cookie-data', familyId: cookieUser.body.user.familyId
    })
    assert.equal(cookieWrite.status, 200, JSON.stringify(cookieWrite.body))
    const cookieNoBearer = await fetch(`${s.base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${bearerUser.body.token}`, Cookie: `__Host-fv_session=${encodeURIComponent(cookieUser.session)}` }
    })
    assert.equal(cookieNoBearer.status, 401)
    assert.equal((await cookieNoBearer.json()).reason, 'auth-transport-mismatch')
    const oldCookieFromBoth = bothUser.session
    report.phases.cookie = {
      ok: true, jwtInBody: false, writeStatus: cookieWrite.status,
      bearerRejected: cookieNoBearer.status,
      bothPhaseCookieStillValid: (await fetch(`${s.base}/api/auth/me`, {
        headers: { Cookie: `__Host-fv_session=${encodeURIComponent(oldCookieFromBoth)}` }
      })).status
    }
    await stopMode(s); s = null

    // 4. 回滚演练：cookie → both → bearer
    const cookieSessionBeforeRollback = cookieUser.session
    s = await startMode('both', commonEnv, certs)
    const cookieStillWorksInBoth = await fetch(`${s.base}/api/auth/me`, {
      headers: { Cookie: `__Host-fv_session=${encodeURIComponent(cookieSessionBeforeRollback)}` }
    })
    assert.equal(cookieStillWorksInBoth.status, 200, '回滚到 both 后现有 Cookie 会话应继续有效')
    const bearerRestored = await fetch(`${s.base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${(await login(s.base, bearerUser.body.user.username)).body.token}` }
    })
    assert.equal(bearerRestored.status, 200, '回滚到 both 后 Bearer 必须恢复')
    report.rollback.toBoth = { ok: true, existingCookieStatus: cookieStillWorksInBoth.status, bearerRestoredStatus: bearerRestored.status }
    await stopMode(s); s = null

    s = await startMode('bearer', commonEnv, certs)
    const oldCookieInBearer = await fetch(`${s.base}/api/auth/me`, {
      headers: { Cookie: `__Host-fv_session=${encodeURIComponent(cookieSessionBeforeRollback)}` }
    })
    assert.equal(oldCookieInBearer.status, 401, '回滚到 bearer 后旧 Cookie 必须失效（不接受 Cookie）')
    const bearerAfterRollback = await login(s.base, bearerUser.body.user.username)
    assert.ok(bearerAfterRollback.body.token)
    const dataStillReadable = await fetch(`${s.base}/api/data/drill_bearer_key`, {
      headers: { Authorization: `Bearer ${bearerAfterRollback.body.token}` }
    })
    assert.equal(dataStillReadable.status, 200)
    // 验证切换模式并未撤销数据库会话（仅传输层拒绝 Cookie，不误伤用户会话）
    const payload = JSON.parse(Buffer.from(cookieSessionBeforeRollback.split('.')[1], 'base64url').toString('utf8'))
    const db = await getDatabase()
    const stmt = db.prepare('SELECT revoked_at FROM auth_sessions WHERE id = ?')
    stmt.bind([hashSessionId(payload.sid)])
    const row = stmt.step() ? stmt.getAsObject() : null
    stmt.free()
    assert.ok(row && !row.revoked_at, '仅回滚传输模式不应撤销有效会话')
    report.rollback.toBearer = {
      ok: true, oldCookieStatus: oldCookieInBearer.status,
      bearerLoginRestored: Boolean(bearerAfterRollback.body.token),
      dataStillReadable: dataStillReadable.status,
      sessionNotRevokedByModeSwitch: true
    }
    await stopMode(s); s = null

    // 5. 全量撤销风险演练（仅在隔离 DB 中）
    s = await startMode('cookie', commonEnv, certs)
    const drillDb = await getDatabase()
    const revokedCount = Number(revokeAllActiveAuthSessions(drillDb, { reason: 'r41-isolated-drill' })) || 0
    assert.ok(revokedCount > 0)
    const afterMassRevoke = await fetch(`${s.base}/api/auth/me`, {
      headers: { Cookie: `__Host-fv_session=${encodeURIComponent(cookieSessionBeforeRollback)}` }
    })
    assert.equal(afterMassRevoke.status, 401)
    report.fullRevocationRiskDrill = {
      ok: true,
      isolatedSessionsRevoked: revokedCount,
      oldCookieAfterRevocation: afterMassRevoke.status,
      applicableOnlyWhen: '疑似服务端会话凭据大规模泄露且需立即强制全端重登；会导致所有设备立即退出，禁止在生产常规回滚中使用'
    }
  } finally {
    if (s) await stopMode(s).catch(() => {})
    // 正常关闭数据库并释放实例锁后再删除临时目录（释放失败抛错进入 main().catch 非零退出，不删除锁目录）
    await closeDatabaseAndReleaseLock(ROOT)
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }

  report.finishedAt = new Date().toISOString()
  report.ok = true
  const evidencePath = path.join(args.outDir, 'migration-rollback-drill.json')
  fs.writeFileSync(evidencePath, JSON.stringify(report, null, 2))
  console.log('MIGRATION_ROLLBACK_DRILL_RESULT=' + JSON.stringify({ ok: true, evidencePath, phases: Object.keys(report.phases), rollback: Object.keys(report.rollback) }))
}

main().catch(err => {
  console.error('MIGRATION_ROLLBACK_DRILL_FAILED=' + (err && err.stack ? err.stack : String(err)))
  process.exit(1)
})
