// 第二十四阶段：恢复标记异常路径与 Windows NTFS 持久化边界验收测试
//
// 运行：node --test server/tests/recovery-marker-edge-cases.test.mjs
//
// 覆盖（全部使用系统临时目录，不触碰任何生产数据/备份）：
// A. 标记文件不存在（恢复已持久化标记但清理时缺失）→ fail-closed 拒绝启动（未监听端口），
//    已落盘的撤销不回滚，标记缺失不阻塞后续正常启动；
// B. 标记文件 unlink 失败 → fail-closed，记录 markerCleanupStage=unlink / EPERM，标记保留，
//    下次启动重新撤销并清理；
// C. 恢复标记创建阶段父目录 fsync 失败且清理也失败（unlink 失败 / 清理目录 fsync 失败两种变体）→
//    中止恢复、不隔离/替换主库，日志如实记录 markerCleanupStage；
// D. 标记创建阶段持久化失败清理失败（真实进程，Windows NTFS 目录句柄）→ 拒绝启动且主库保持原样，
//    故障解除后重启完成恢复并撤销旧会话。
//
// 其余边界由既有测试持续覆盖：
// - unlink 成功 + 目录 fsync 失败 / 清理失败后重启：recovery-marker-cleanup-durability.test.mjs B；
// - 标记清理成功后连续重启新会话保持有效：recovery-marker-cleanup-durability.test.mjs G、
//   recovery-marker-durability.test.mjs F；
// - 正常启动无标记不触发撤销：recovery-marker-cleanup-durability.test.mjs E / recovery-marker-durability.test.mjs G；
// - 标记写入失败等创建失败场景：recovery-marker-durability.test.mjs A/B/C/D。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import initSqlJs from 'sql.js'

import {
  openDatabaseForPath,
  resetDatabaseRecoveryStateForTests,
  getDatabaseRecoveryState
} from '../src/models/database.js'
import { SCHEMA_SQL } from '../src/models/schema.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_URL = pathToFileURL(path.join(__dirname, '../src/app.js')).href
const DB_MODULE_URL = pathToFileURL(path.join(__dirname, '../src/models/database.js')).href

const ADMIN_PASSWORD = 'Recovery-Edge-Admin-Passw0rd-2026!'
const JWT_SECRET = 'recovery-edge-jwt-secret-0123456789abcdef'
const MEDIA_SECRET = 'recovery-edge-media-secret-0123456789abcdef'
const INITIAL_INVITATION_CODE = 'RECOVER24'
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const FAMILY_DATA_KEY = 'edge_marker'
const FAMILY_MARKER = 'RECOVERY_EDGE_FAMILY_2026'
const REDISCOVERY_BASENAME = 'backup-with-session.sqlite'

const SQL_PROMISE = initSqlJs()

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-recovery-edge-'))
}

function makeValidDbBuffer(SQL) {
  const db = new SQL.Database()
  try {
    db.run(SCHEMA_SQL)
    db.run('PRAGMA user_version = 2')
    db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'edge_admin', '边界管理员', 'x', 'admin')")
    db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, '边界测试家庭', 'EDGE1111', 1)")
    db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
    db.run(
      "INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'edge_probe', ?, 'v1', 1)",
      [JSON.stringify({ marker: 'EDGE_DURABILITY_MARKER' })]
    )
    return Buffer.from(db.export())
  } finally {
    db.close()
  }
}

function corruptBuffer(buffer) {
  const bad = Buffer.from(buffer)
  for (let i = 0; i < Math.min(128, bad.length); i += 1) bad[i] = 0xff
  return bad
}

function evidenceFiles(root) {
  return fs.readdirSync(root).filter(name => name.includes('.corrupt-'))
}

function tempFiles(root) {
  return fs.readdirSync(root).filter(name => name.includes('.tmp-') || name.includes('.recover.tmp-'))
}

function captureLogs(fn) {
  const logs = []
  const origWarn = console.warn
  const origError = console.error
  console.warn = (...args) => logs.push(args.map(String).join(' '))
  console.error = (...args) => logs.push(args.map(String).join(' '))
  try {
    const result = fn()
    return { result, logs, text: logs.join('\n') }
  } finally {
    console.warn = origWarn
    console.error = origError
  }
}

function setupRecoverable(root, SQL) {
  const dbPath = path.join(root, 'database.sqlite')
  const validBytes = makeValidDbBuffer(SQL)
  const corruptBytes = corruptBuffer(validBytes)
  fs.writeFileSync(dbPath, corruptBytes)
  fs.writeFileSync(`${dbPath}.bak`, validBytes)
  return { dbPath, validBytes, corruptBytes }
}

function openDbFile(dbPath) {
  return SQL_PROMISE.then(SQL => {
    const db = new SQL.Database(fs.readFileSync(dbPath))
    return {
      one(sql, params = []) {
        const stmt = db.prepare(sql)
        try {
          stmt.bind(params)
          return stmt.step() ? stmt.getAsObject() : null
        } finally {
          stmt.free()
        }
      },
      close() { db.close() }
    }
  })
}

// ---------------------------------------------------------------------------
// 真实进程辅助
// ---------------------------------------------------------------------------

function makeEnv(root, extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'production',
    JWT_SECRET,
    MEDIA_SECRET,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD,
    INITIAL_INVITATION_CODE,
    DATABASE_PATH: path.join(root, 'database.sqlite'),
    UPLOAD_DIR: path.join(root, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(root, 'media-archive'),
    ...extra
  }
}

function runChild(root, script, env, timeout = 40000) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout
  })
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    out: `${res.stdout || ''}\n${res.stderr || ''}`
  }
}

function parseMarker(out, name) {
  const match = new RegExp(`__${name}__(\\{.*\\})`).exec(out)
  assert.ok(match, `缺少 ${name} 输出：\n${out}`)
  return JSON.parse(match[1])
}

const FETCH_HELPERS = `
const jsonHeaders = (token) => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'X-Auth-Token': token })
async function login(base, password) {
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) })
  return { status: res.status, body: await res.json().catch(() => null) }
}
async function me(base, token) {
  const res = await fetch(base + '/api/auth/me', { headers: { Authorization: 'Bearer ' + token, 'X-Auth-Token': token } })
  return { status: res.status, body: await res.json().catch(() => null) }
}
async function putFamilyData(base, token, familyId, key, value) {
  const res = await fetch(base + '/api/data/' + key, { method: 'PUT', headers: jsonHeaders(token), body: JSON.stringify({ value, baseVersion: null, expectedFamilyId: familyId }) })
  return { status: res.status, body: await res.json().catch(() => null) }
}
async function uploadPhoto(base, token, filename) {
  const png = Buffer.from(${JSON.stringify(PNG_BYTES.toString('base64'))}, 'base64')
  const form = new FormData()
  form.append('image', new Blob([png], { type: 'image/png' }), filename)
  const res = await fetch(base + '/api/upload/image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'X-Auth-Token': token }, body: form })
  return { status: res.status, body: await res.json().catch(() => null) }
}
function relativeMediaUrl(base, target) {
  const parsed = new URL(target, base)
  return new URL(parsed.pathname + parsed.search, base).toString()
}
`

function seedSessionScript(root) {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = ${JSON.stringify(root)}
const dbPath = path.join(root, 'database.sqlite')
const backupPath = path.join(root, ${JSON.stringify(REDISCOVERY_BASENAME)})
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
if (loginRes.status !== 200 || !loginRes.body?.token) throw new Error('login failed ' + loginRes.status)
const token = loginRes.body.token
const familyId = loginRes.body.user?.familyId
if (!familyId) throw new Error('missing familyId')
const put = await putFamilyData(base, token, familyId, ${JSON.stringify(FAMILY_DATA_KEY)}, { marker: ${JSON.stringify(FAMILY_MARKER)} })
if (put.status !== 200) throw new Error('put family data failed ' + put.status)
const photo = await uploadPhoto(base, token, 'edge-photo.png')
if (photo.status !== 200 || !photo.body?.data?.url) throw new Error('upload failed ' + photo.status)
fs.copyFileSync(dbPath, backupPath)
const sid = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sid
fs.writeFileSync(path.join(root, 'session-state.json'), JSON.stringify({ token, sid, mediaUrl: photo.body.data.url, filename: photo.body.data.filename, familyId }, null, 2))
console.log('__SEED__' + JSON.stringify({ loginStatus: loginRes.status, putStatus: put.status, uploadStatus: photo.status, sidLen: sid.length }))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

function seedBaseRoot() {
  const root = tempRoot()
  const env = makeEnv(root)
  const res = runChild(root, seedSessionScript(root), env)
  assert.equal(res.status, 0, res.out)
  const seed = parseMarker(res.out, 'SEED')
  assert.equal(seed.loginStatus, 200)
  assert.equal(seed.putStatus, 200)
  assert.equal(seed.uploadStatus, 200)
  const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
  return { root, state, seed }
}

function cloneCorruptedScenario(base) {
  const root = tempRoot()
  fs.rmSync(root, { recursive: true, force: true })
  fs.cpSync(base.root, root, { recursive: true })
  const dbPath = path.join(root, 'database.sqlite')
  const backupPath = path.join(root, REDISCOVERY_BASENAME)
  const backupBytes = fs.readFileSync(backupPath)
  const corruptBytes = corruptBuffer(backupBytes)
  fs.writeFileSync(dbPath, corruptBytes)
  fs.writeFileSync(`${dbPath}.bak`, backupBytes)
  return { root, env: makeEnv(root), dbPath, backupBytes, corruptBytes }
}

function assertNoSecretsInOutput(output, state, label) {
  for (const [name, value] of [
    ['sid', state.sid],
    ['JWT', state.token],
    ['ADMIN_PASSWORD', ADMIN_PASSWORD],
    ['mediaUrl', state.mediaUrl],
    ['sid query', `sid=${state.sid}`]
  ]) {
    if (!value) continue
    assert.equal(output.includes(value), false, `${label} 输出不得包含 ${name}`)
  }
  assert.equal(output.includes('s='), false, `${label} 输出不得包含媒体签名参数`)
  assert.equal(output.includes(PNG_BYTES.toString('base64').slice(0, 24)), false, `${label} 输出不得包含媒体内容`)
}

/** 启动失败（fail-closed）脚本模板：包装 fs 注入故障，期望 startServer 抛错且未监听端口 */
function failClosedStartScript(injection, label) {
  return `
import fs from 'node:fs'
import path from 'node:path'
${injection}
const { startServer } = await import(${JSON.stringify(APP_URL)})
try {
  const server = await startServer(0)
  console.log('__UNEXPECTED_LISTEN__' + JSON.stringify({ label: ${JSON.stringify(label)}, port: server.address().port }))
  await new Promise(resolve => server.close(resolve))
  process.exitCode = 0
} catch (error) {
  console.log('__FAILCLOSED__' + JSON.stringify({
    label: ${JSON.stringify(label)},
    started: false,
    message: String(error?.message || error),
    code: String(error?.cause?.code || error?.code || ''),
    markerExistsAfterFailure: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
  }))
  process.exitCode = 1
}
`
}

/** 正常重启校验脚本：旧 JWT/旧媒体持续 401，新登录可用，家庭数据完整 */
function restartVerifyScript() {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = process.cwd()
const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const oldMe = await me(base, state.token)
const oldMedia = await fetch(relativeMediaUrl(base, state.mediaUrl))
const oldMediaBody = await oldMedia.json().catch(() => null)
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
const freshToken = loginRes.body?.token || ''
if (freshToken) fs.writeFileSync(path.join(root, 'session-state.json'), JSON.stringify({ ...state, freshToken }, null, 2))
const dataRes = freshToken ? await fetch(base + '/api/data/${FAMILY_DATA_KEY}', { headers: jsonHeaders(freshToken) }) : { status: null }
const dataBody = dataRes.status === 200 ? await dataRes.json().catch(() => null) : null
console.log('__RESTART__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  loginStatus: loginRes.status,
  freshMeStatus: freshToken ? (await me(base, freshToken)).status : null,
  familyDataStatus: dataRes.status,
  familyMarkerOk: dataBody?.data?.marker === ${JSON.stringify(FAMILY_MARKER)},
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

// ---------------------------------------------------------------------------
// A. 标记文件不存在（清理时缺失）→ fail-closed；缺失标记不阻塞下一次正常启动
// ---------------------------------------------------------------------------

test('A. 清理时标记文件不存在：不得宣称清理成功，撤销已落盘且拒绝启动（未监听端口）；下次正常启动不重复撤销（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath } = cloneCorruptedScenario(base)
    const markerPath = `${dbPath}.recovery-pending`
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const script = `
import fs from 'node:fs'
import path from 'node:path'
const db = await import(${JSON.stringify(DB_MODULE_URL)})
const markerPath = process.env.DATABASE_PATH + '.recovery-pending'
db.setRecoveryFlowHookForTests((stage) => {
  if (stage === 'marker-persisted') fs.unlinkSync(markerPath)
})
const { startServer } = await import(${JSON.stringify(APP_URL)})
try {
  const server = await startServer(0)
  console.log('__UNEXPECTED_LISTEN__' + JSON.stringify({ port: server.address().port }))
  await new Promise(resolve => server.close(resolve))
  process.exitCode = 0
} catch (error) {
  console.log('__FAILCLOSED__' + JSON.stringify({
    started: false,
    message: String(error?.message || error),
    markerExistsAfterFailure: fs.existsSync(markerPath)
  }))
  process.exitCode = 1
}
`
      const failed = runChild(root, script, env)
      assert.notEqual(failed.status, 0, `标记缺失时必须 fail-closed 非零退出：\n${failed.out}`)
      assert.match(failed.out, /__FAILCLOSED__/)
      const info = parseMarker(failed.out, 'FAILCLOSED')
      assert.equal(info.started, false)
      assert.equal(info.markerExistsAfterFailure, false, '标记已在清理前被移除')
      assert.match(info.message, /标记未能可靠清除|拒绝启动/)
      assert.equal(failed.out.includes('__UNEXPECTED_LISTEN__'), false, '不得监听端口')
      assert.equal(failed.out.includes('Server running'), false, '不得输出服务已启动日志')
      assert.match(failed.out, /"event":"recovery_sessions_revoked"/)
      assert.match(failed.out, /"markerCleared":false/)
      assert.equal(failed.out.includes('"markerCleared":true'), false, '标记缺失不得报告清理成功')
      assert.match(failed.out, /"markerCleanupCleared":false/)
      assert.match(failed.out, /"markerCleanupStage":"missing"/)
      assert.match(failed.out, /"event":"recovery_marker_cleanup_failed"/)
      assert.match(failed.out, /"markerStage":"missing"/)
      assert.match(failed.out, /"result":"refused-startup"/)
      assertNoSecretsInOutput(failed.out, state, 'A 标记缺失清理')
      assert.equal(fs.existsSync(markerPath), false)
      assert.equal(evidenceFiles(root).length, 1, '恢复已替换主库并保留隔离证据')
      assert.equal(tempFiles(root).length, 0)

      // 已确认的撤销必须已落盘，不因标记缺失回滚
      const dbAfter = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const row = dbAfter.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(row && row.revoked_at, '撤销结果必须已持久化')
        assert.equal(row.revoke_reason, 'database-backup-recovery')
      } finally {
        dbAfter.close()
      }

      // 下次启动：主库已有效且无标记 → 正常启动，不再触发撤销；旧会话仍失效
      const restart = runChild(root, restartVerifyScript(), env)
      assert.equal(restart.status, 0, restart.out)
      const rr = parseMarker(restart.out, 'RESTART')
      assert.equal(rr.oldMeStatus, 401, '旧 JWT 必须仍然失效')
      assert.equal(rr.oldMediaStatus, 401, '旧媒体 URL 必须仍然失效')
      assert.equal(rr.oldMediaReason, 'media-session-revoked')
      assert.equal(rr.loginStatus, 200)
      assert.equal(rr.freshMeStatus, 200)
      assert.equal(rr.familyDataStatus, 200)
      assert.equal(rr.familyMarkerOk, true)
      assert.equal(rr.markerExists, false)
      assert.equal(restart.out.includes('"event":"recovery_sessions_revoked"'), false, '下次正常启动不应重复撤销')
      assert.equal(restart.out.includes('"event":"database_recovered"'), false, '主库已有效不应再次恢复')
      assertNoSecretsInOutput(restart.out, state, 'A 下次启动')
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------------------
// B. 标记文件 unlink 失败 → fail-closed，标记保留；下次启动重新撤销并清理
// ---------------------------------------------------------------------------

test('B. 标记 unlink 失败：fail-closed 拒绝启动（未监听端口），记录 unlink/EPERM，标记保留；重启重新撤销并清理（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath } = cloneCorruptedScenario(base)
    const markerPath = `${dbPath}.recovery-pending`
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const injection = `
const markerPath = process.env.DATABASE_PATH + '.recovery-pending'
const origUnlinkSync = fs.unlinkSync
fs.unlinkSync = function (target) {
  if (String(target) === markerPath) {
    throw Object.assign(new Error('simulated marker unlink EPERM'), { code: 'EPERM' })
  }
  return origUnlinkSync.apply(this, arguments)
}
`
      const failed = runChild(root, failClosedStartScript(injection, 'unlink-failure'), env)
      assert.notEqual(failed.status, 0, `unlink 失败必须非零退出：\n${failed.out}`)
      const info = parseMarker(failed.out, 'FAILCLOSED')
      assert.equal(info.started, false)
      assert.equal(info.markerExistsAfterFailure, true, 'unlink 失败必须保留标记')
      assert.equal(failed.out.includes('__UNEXPECTED_LISTEN__'), false, '不得监听端口')
      assert.match(failed.out, /"event":"recovery_sessions_revoked"/)
      assert.match(failed.out, /"markerCleared":false/)
      assert.equal(failed.out.includes('"markerCleared":true'), false)
      assert.match(failed.out, /"markerCleanupCleared":false/)
      assert.match(failed.out, /"markerCleanupStage":"unlink"/)
      assert.match(failed.out, /"markerCleanupErrorCode":"EPERM"/)
      assert.match(failed.out, /"event":"recovery_marker_cleanup_failed"/)
      assert.match(failed.out, /"markerStage":"unlink"/)
      assert.match(failed.out, /"markerErrorCode":"EPERM"/)
      assert.match(failed.out, /"result":"refused-startup"/)
      assert.equal(fs.existsSync(markerPath), true)
      assertNoSecretsInOutput(failed.out, state, 'B unlink 失败')
      assert.equal(tempFiles(root).length, 0)

      const dbAfter = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const row = dbAfter.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(row && row.revoked_at, '撤销结果必须已持久化且不回滚')
        assert.equal(row.revoke_reason, 'database-backup-recovery')
      } finally {
        dbAfter.close()
      }

      // 故障解除后的下次启动：残留标记触发再次撤销并成功清理
      const restart = runChild(root, restartVerifyScript(), env)
      assert.equal(restart.status, 0, restart.out)
      const rr = parseMarker(restart.out, 'RESTART')
      assert.equal(rr.oldMeStatus, 401)
      assert.equal(rr.oldMediaStatus, 401)
      assert.equal(rr.oldMediaReason, 'media-session-revoked')
      assert.equal(rr.loginStatus, 200)
      assert.equal(rr.freshMeStatus, 200)
      assert.equal(rr.familyDataStatus, 200)
      assert.equal(rr.familyMarkerOk, true)
      assert.equal(rr.markerExists, false, '重启撤销成功后必须清理标记')
      assert.match(restart.out, /"event":"recovery_sessions_revoked"/)
      assert.match(restart.out, /"trigger":"recovery-pending-marker"/)
      assert.match(restart.out, /"markerCleared":true/)
      assert.equal(restart.out.includes('"event":"database_recovered"'), false, '主库已恢复，不应再次触发 .bak 恢复')

      // 再次正常启动：不再重复撤销
      const followup = runChild(root, `import fs from 'node:fs'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const state = JSON.parse(fs.readFileSync('session-state.json', 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
console.log('__FOLLOWUP__' + JSON.stringify({ freshMeStatus: (await me(base, state.freshToken)).status }))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`, env)
      assert.equal(followup.status, 0, followup.out)
      assert.equal(parseMarker(followup.out, 'FOLLOWUP').freshMeStatus, 200)
      assert.equal(followup.out.includes('"event":"recovery_sessions_revoked"'), false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------------------
// C. 标记创建阶段持久化失败 + 清理失败（单元级，真实临时目录）
// ---------------------------------------------------------------------------

function makeCreationCleanupFaultFs(dbPath, variant) {
  const dir = path.dirname(dbPath)
  const markerPath = `${dbPath}.recovery-pending`
  const dirFds = new Set()
  let dirFsyncCalls = 0
  const events = []
  const fsImpl = {
    ...fs,
    openSync(target, flags, mode) {
      const fd = mode === undefined ? fs.openSync(target, flags) : fs.openSync(target, flags, mode)
      if (path.resolve(String(target)) === path.resolve(dir)) dirFds.add(fd)
      return fd
    },
    closeSync(fd) {
      dirFds.delete(fd)
      return fs.closeSync(fd)
    },
    fsyncSync(fd) {
      if (dirFds.has(fd)) {
        dirFsyncCalls += 1
        events.push(`dir-fsync-${dirFsyncCalls}`)
        if (dirFsyncCalls === 1 || (variant === 'cleanup-dir-fsync-failure' && dirFsyncCalls === 2)) {
          throw Object.assign(new Error(`simulated marker dir fsync EIO #${dirFsyncCalls}`), { code: 'EIO' })
        }
      }
      return fs.fsyncSync(fd)
    },
    unlinkSync(target) {
      if (variant === 'cleanup-unlink-failure' && String(target) === markerPath) {
        events.push('marker-unlink-failed')
        throw Object.assign(new Error('simulated marker cleanup unlink EPERM'), { code: 'EPERM' })
      }
      if (String(target) === markerPath) events.push('marker-unlink')
      return fs.unlinkSync(target)
    }
  }
  return { fsImpl, markerPath, events }
}

test('C. 标记创建阶段父目录 fsync 失败且清理失败：中止恢复、不隔离/替换主库，如实记录清理失败阶段', async () => {
  const SQL = await SQL_PROMISE
  for (const variant of ['cleanup-unlink-failure', 'cleanup-dir-fsync-failure']) {
    const root = tempRoot()
    try {
      resetDatabaseRecoveryStateForTests()
      const { dbPath, validBytes, corruptBytes } = setupRecoverable(root, SQL)
      const { fsImpl, markerPath, events } = makeCreationCleanupFaultFs(dbPath, variant)
      let thrown = null
      const { logs } = captureLogs(() => {
        try { openDatabaseForPath(SQL, dbPath, { fsImpl }) } catch (error) { thrown = error }
      })
      const text = logs.join('\n')
      assert.ok(thrown, `${variant} 必须抛错中止恢复`)
      assert.match(thrown.message, /无法可靠持久化恢复待处理标记|已中止恢复/)
      assert.equal(getDatabaseRecoveryState().recovered, false)
      assert.equal(getDatabaseRecoveryState().result, 'recovery-marker-failed')
      assert.equal(Buffer.compare(fs.readFileSync(dbPath), corruptBytes), 0, `${variant} 损坏主库必须保持原样`)
      assert.equal(Buffer.compare(fs.readFileSync(`${dbPath}.bak`), validBytes), 0, `${variant} .bak 必须保持原样`)
      assert.equal(evidenceFiles(root).length, 0, `${variant} 不得隔离主库`)
      assert.equal(tempFiles(root).length, 0, `${variant} 不得残留临时文件`)
      assert.match(text, /"event":"database_recovery_failed"/)
      assert.match(text, /"result":"recovery-marker-failed"/)
      assert.match(text, /"markerStage":"directory-fsync"/)
      assert.match(text, /"markerErrorCode":"EIO"/)
      assert.match(text, /"markerCleanupCleared":false/)
      if (variant === 'cleanup-unlink-failure') {
        assert.match(text, /"markerCleanupStage":"unlink"/)
        assert.match(text, /"markerCleanupErrorCode":"EPERM"/)
        assert.equal(fs.existsSync(markerPath), true, '清理 unlink 失败后标记保留')
        assert.equal(events.includes('marker-unlink-failed'), true)
      } else {
        assert.match(text, /"markerCleanupStage":"directory-fsync"/)
        assert.match(text, /"markerCleanupErrorCode":"EIO"/)
        assert.equal(fs.existsSync(markerPath), false, 'unlink 成功但目录 fsync 失败：标记已 unlink 未获确认')
        assert.equal(events.includes('marker-unlink'), true)
      }
      assert.equal(text.includes('"markerCleanupCleared":true'), false)
      assert.equal(text.includes('"event":"database_recovered"'), false)

      // 故障排除后重新打开：恢复照常完成，标记为待撤销会话保留
      const reopened = openDatabaseForPath(SQL, dbPath)
      try {
        assert.equal(reopened.recovery.recovered, true, `${variant} 故障解除后应可恢复`)
        assert.equal(fs.existsSync(markerPath), true, '恢复完成后标记应保留待撤销会话清理')
        assert.equal(Buffer.compare(fs.readFileSync(dbPath), validBytes), 0)
      } finally {
        reopened.raw.close()
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      resetDatabaseRecoveryStateForTests()
    }
  }
})

// ---------------------------------------------------------------------------
// D. 标记创建阶段持久化失败清理失败（真实进程）→ 拒绝启动；故障解除后重启完成恢复并撤销
// ---------------------------------------------------------------------------

test('D. 标记创建阶段目录 fsync 失败且清理也失败（真实进程）：拒绝启动且主库保持损坏原样；故障解除后重启恢复并撤销旧会话', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath, corruptBytes, backupBytes } = cloneCorruptedScenario(base)
    const markerPath = `${dbPath}.recovery-pending`
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const injection = `
const dir = path.resolve(path.dirname(process.env.DATABASE_PATH))
const dirFds = new Set()
const origOpenSync = fs.openSync
const origFsyncSync = fs.fsyncSync
let dirFsyncCalls = 0
fs.openSync = function (target, flags, mode) {
  const fd = mode === undefined ? origOpenSync.call(fs, target, flags) : origOpenSync.call(fs, target, flags, mode)
  if (path.resolve(String(target)) === dir) dirFds.add(fd)
  return fd
}
fs.fsyncSync = function (fd) {
  if (dirFds.has(fd)) {
    dirFsyncCalls += 1
    if (dirFsyncCalls <= 2) {
      throw Object.assign(new Error('simulated directory fsync EIO #' + dirFsyncCalls), { code: 'EIO' })
    }
  }
  return origFsyncSync.call(fs, fd)
}
`
      const failed = runChild(root, failClosedStartScript(injection, 'creation-cleanup-failure'), env)
      assert.notEqual(failed.status, 0, `标记创建+清理均失败必须非零退出：\n${failed.out}`)
      assert.equal(failed.out.includes('__UNEXPECTED_LISTEN__'), false, '不得监听端口')
      assert.equal(failed.out.includes('Server running'), false, '不得输出服务已启动日志')
      assert.match(failed.out, /"event":"database_recovery_failed"/)
      assert.match(failed.out, /"result":"recovery-marker-failed"/)
      assert.match(failed.out, /"markerStage":"directory-fsync"/)
      assert.match(failed.out, /"markerErrorCode":"EIO"/)
      assert.match(failed.out, /"markerCleanupCleared":false/)
      assert.match(failed.out, /"markerCleanupStage":"directory-fsync"/)
      assert.match(failed.out, /"markerCleanupErrorCode":"EIO"/)
      assert.equal(failed.out.includes('"event":"database_recovered"'), false, '不得宣称恢复成功')
      assert.equal(failed.out.includes('"markerCleared":true'), false)
      assertNoSecretsInOutput(failed.out, state, 'D 创建失败清理失败')
      assert.equal(Buffer.compare(fs.readFileSync(dbPath), corruptBytes), 0, '损坏主库不得被修改或隔离')
      assert.equal(Buffer.compare(fs.readFileSync(`${dbPath}.bak`), backupBytes), 0, '.bak 必须保持原样')
      assert.equal(evidenceFiles(root).length, 0, '不得创建隔离证据')
      assert.equal(fs.existsSync(markerPath), false, 'marker 已被 unlink（目录 fsync 未获确认）')
      assert.equal(tempFiles(root).length, 0)

      // 故障解除后重启：重新完成 .bak 恢复、撤销旧会话并可靠清理标记
      const restart = runChild(root, restartVerifyScript(), env)
      assert.equal(restart.status, 0, restart.out)
      const rr = parseMarker(restart.out, 'RESTART')
      assert.equal(rr.oldMeStatus, 401, '旧 JWT 必须失效')
      assert.equal(rr.oldMediaStatus, 401, '旧媒体 URL 必须失效')
      assert.equal(rr.oldMediaReason, 'media-session-revoked')
      assert.equal(rr.loginStatus, 200)
      assert.equal(rr.freshMeStatus, 200)
      assert.equal(rr.familyDataStatus, 200)
      assert.equal(rr.familyMarkerOk, true)
      assert.equal(rr.markerExists, false)
      assert.match(restart.out, /"event":"database_recovered"/)
      assert.match(restart.out, /"event":"recovery_sessions_revoked"/)
      assert.match(restart.out, /"markerCleared":true/)
      assert.equal(evidenceFiles(root).length, 1)
      assert.equal(tempFiles(root).length, 0)
      assertNoSecretsInOutput(restart.out, state, 'D 故障解除后重启')
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
