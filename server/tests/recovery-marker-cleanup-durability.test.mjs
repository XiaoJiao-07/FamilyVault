// 第二十三阶段：恢复待撤销标记清理的持久化闭环验收测试
//
// 运行：node --test server/tests/recovery-marker-cleanup-durability.test.mjs
//
// 覆盖（全部使用系统临时目录，不触碰任何生产数据/备份）：
// A. unlink 成功 + 父目录 fsync 成功 → markerCleared=true，且目录 fsync 发生在 unlink 之后；
// B. unlink 成功 + 父目录 fsync 失败 → 不得报告清理成功，撤销已落盘不回滚，拒绝启动（不监听端口）；
//    标记重新出现（模拟断电后未确认删除未持久化）时下次启动再次撤销；
// C. 清理阶段进程崩溃（revocation-persisted / marker-unlinked / marker-cleared）：
//    重启后旧 JWT 与旧媒体 URL 始终失效，连续重启亦不复活；
// D. 标记残留后再次启动：重复撤销安全，不损坏家庭数据与媒体，重新登录/下载可用；
// E. 正常启动不触发无意义的会话撤销；
// F. 标记写入失败与恢复替换失败的既有测试由 recovery-marker-durability.test.mjs 继续覆盖并通过；
// G. 恢复后创建的新会话，在标记可靠清除后连续重启仍然有效。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import initSqlJs from 'sql.js'

import { SCHEMA_SQL } from '../src/models/schema.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_URL = pathToFileURL(path.join(__dirname, '../src/app.js')).href
const DB_MODULE_URL = pathToFileURL(path.join(__dirname, '../src/models/database.js')).href

const ADMIN_PASSWORD = 'Recovery-Session-Admin-Passw0rd-2026!'
const JWT_SECRET = 'recovery-session-jwt-secret-0123456789abcdef'
const MEDIA_SECRET = 'recovery-session-media-secret-0123456789abcdef'
const INITIAL_INVITATION_CODE = 'RECOVER23'
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const PNG_SHA256 = crypto.createHash('sha256').update(PNG_BYTES).digest('hex')
const FAMILY_DATA_KEY = 'cleanup_marker'
const FAMILY_MARKER = 'RECOVERY_MARKER_CLEANUP_FAMILY_2026'
const FAMILY_NOTE = 'family-data-must-survive-repeated-revocation'
const REDISCOVERY_BASENAME = 'backup-with-session.sqlite'

const SQL_PROMISE = initSqlJs()

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-recovery-cleanup-'))
}

function makeValidDbBuffer(SQL) {
  const db = new SQL.Database()
  try {
    db.run(SCHEMA_SQL)
    db.run('PRAGMA user_version = 2')
    db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'cleanup_admin', '清理管理员', 'x', 'admin')")
    db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, '清理测试家庭', 'CLEAN111', 1)")
    db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
    db.run(
      "INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'marker_probe', ?, 'v1', 1)",
      [JSON.stringify({ marker: 'CLEANUP_DURABILITY_MARKER' })]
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
import crypto from 'node:crypto'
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
function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}
`

/** 建库 + 登录 + 写家庭数据 + 上传照片 + 保存含有效会话的退出前备份 */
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
const put = await putFamilyData(base, token, familyId, ${JSON.stringify(FAMILY_DATA_KEY)}, { marker: ${JSON.stringify(FAMILY_MARKER)}, note: ${JSON.stringify(FAMILY_NOTE)} })
if (put.status !== 200) throw new Error('put family data failed ' + put.status)
const photo = await uploadPhoto(base, token, 'cleanup-photo.png')
if (photo.status !== 200 || !photo.body?.data?.url) throw new Error('upload failed ' + photo.status)
const filename = photo.body.data.filename
const mediaUrl = photo.body.data.url
fs.copyFileSync(dbPath, backupPath)
const sid = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sid
fs.writeFileSync(path.join(root, 'session-state.json'), JSON.stringify({ token, sid, mediaUrl, filename, familyId }, null, 2))
console.log('__SEED__' + JSON.stringify({ loginStatus: loginRes.status, putStatus: put.status, uploadStatus: photo.status, filename, sidLen: sid.length }))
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
  assert.ok(seed.sidLen > 0)
  const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
  return { root, state, seed }
}

/** 复制基础目录并布置“主库损坏 + .bak 为退出前备份” */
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

function assertNoSecretsInOutput(output, state, label, extraSecrets = []) {
  const secrets = [
    ['sid', state.sid],
    ['JWT', state.token],
    ['ADMIN_PASSWORD', ADMIN_PASSWORD],
    ['mediaUrl', state.mediaUrl],
    ['sid query', state.sid ? `sid=${state.sid}` : ''],
    ...extraSecrets
  ]
  for (const [name, value] of secrets) {
    if (!value) continue
    assert.equal(output.includes(value), false, `${label} 输出不得包含 ${name}`)
  }
  assert.equal(output.includes('s='), false, `${label} 输出不得包含媒体签名参数`)
  assert.equal(output.includes(PNG_BYTES.toString('base64').slice(0, 24)), false, `${label} 输出不得包含媒体内容`)
}

// ---------------------------------------------------------------------------
// 子进程脚本
// ---------------------------------------------------------------------------

/** 首次恢复启动：可选包装 fs 记录“unlink 前/后目录 fsync”顺序；保存恢复后新登录令牌 */
function firstRecoveryScript({ instrument = false } = {}) {
  const instrumentation = instrument
    ? `
const dbDir = path.resolve(path.dirname(process.env.DATABASE_PATH))
const markerPath = process.env.DATABASE_PATH + '.recovery-pending'
const dirFds = new Set()
const events = []
let markerUnlinked = false
const origOpenSync = fs.openSync
const origFsyncSync = fs.fsyncSync
const origCloseSync = fs.closeSync
const origUnlinkSync = fs.unlinkSync
fs.openSync = function (target, flags, mode) {
  const fd = mode === undefined ? origOpenSync.call(fs, target, flags) : origOpenSync.call(fs, target, flags, mode)
  if (path.resolve(String(target)) === dbDir) dirFds.add(fd)
  return fd
}
fs.closeSync = function (fd) {
  if (dirFds.has(fd)) dirFds.delete(fd)
  return origCloseSync.call(fs, fd)
}
fs.fsyncSync = function (fd) {
  if (dirFds.has(fd)) events.push(markerUnlinked ? 'dir-fsync-after-marker-unlink' : 'dir-fsync-before-marker-unlink')
  return origFsyncSync.call(fs, fd)
}
fs.unlinkSync = function (target) {
  if (String(target) === markerPath) {
    markerUnlinked = true
    events.push('marker-unlink')
  }
  return origUnlinkSync.apply(fs, arguments)
}
`
    : ''
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
${instrumentation}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = process.cwd()
const statePath = path.join(root, 'session-state.json')
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const oldMe = await me(base, state.token)
const oldMedia = await fetch(relativeMediaUrl(base, state.mediaUrl))
const oldMediaBody = await oldMedia.json().catch(() => null)
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
const freshToken = loginRes.body?.token || ''
if (freshToken) {
  fs.writeFileSync(statePath, JSON.stringify({ ...state, freshToken }, null, 2))
}
console.log('__FIRST__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  loginStatus: loginRes.status,
  freshMeStatus: freshToken ? (await me(base, freshToken)).status : null,
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')${instrument ? ',\n  events' : ''}
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 注入：标记 unlink 成功后，清理阶段父目录 fsync 抛 EIO；启动必须失败且不得监听端口 */
function cleanupDirFsyncFailureScript() {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const dbDir = path.resolve(path.dirname(process.env.DATABASE_PATH))
const markerPath = process.env.DATABASE_PATH + '.recovery-pending'
const dirFds = new Set()
const events = []
let markerUnlinked = false
const origOpenSync = fs.openSync
const origFsyncSync = fs.fsyncSync
const origCloseSync = fs.closeSync
const origUnlinkSync = fs.unlinkSync
fs.openSync = function (target, flags, mode) {
  const fd = mode === undefined ? origOpenSync.call(fs, target, flags) : origOpenSync.call(fs, target, flags, mode)
  if (path.resolve(String(target)) === dbDir) dirFds.add(fd)
  return fd
}
fs.closeSync = function (fd) {
  if (dirFds.has(fd)) dirFds.delete(fd)
  return origCloseSync.call(fs, fd)
}
fs.fsyncSync = function (fd) {
  if (dirFds.has(fd)) {
    events.push(markerUnlinked ? 'dir-fsync-after-marker-unlink' : 'dir-fsync-before-marker-unlink')
    if (markerUnlinked) {
      throw Object.assign(new Error('simulated cleanup directory fsync EIO'), { code: 'EIO' })
    }
  }
  return origFsyncSync.call(fs, fd)
}
fs.unlinkSync = function (target) {
  if (String(target) === markerPath) {
    markerUnlinked = true
    events.push('marker-unlink')
  }
  return origUnlinkSync.apply(fs, arguments)
}
const { startServer } = await import(${JSON.stringify(APP_URL)})
try {
  const server = await startServer(0)
  console.log('__UNEXPECTED_LISTEN__' + JSON.stringify({ port: server.address().port, events }))
  await new Promise(resolve => server.close(resolve))
  process.exitCode = 0
} catch (error) {
  console.log('__CLEANUP_START_FAILED__' + JSON.stringify({
    started: false,
    message: String(error?.message || error),
    code: String(error?.cause?.code || error?.code || ''),
    events
  }))
  process.exitCode = 1
}
`
}

/** 清理阶段模拟进程崩溃（revocation-persisted / marker-unlinked / marker-cleared） */
function crashDuringCleanupScript(stage) {
  return `
const db = await import(${JSON.stringify(DB_MODULE_URL)})
db.setRecoveryFlowHookForTests((current) => {
  if (current === ${JSON.stringify(stage)}) process.exit(137)
})
const { startServer } = await import(${JSON.stringify(APP_URL)})
try {
  const server = await startServer(0)
  console.log('__NO_CRASH__' + JSON.stringify({ stage: ${JSON.stringify(stage)}, port: server.address().port }))
  await new Promise(resolve => server.close(resolve))
  process.exitCode = 0
} catch (error) {
  console.log('__CRASH_START_ERROR__' + JSON.stringify({ stage: ${JSON.stringify(stage)}, message: String(error?.message || error) }))
  process.exitCode = 1
}
`
}

/** 崩溃后重启校验：旧会话始终 401、登录 200、家庭数据完整；保存本次新登录令牌 */
function restartAfterCrashScript() {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = process.cwd()
const statePath = path.join(root, 'session-state.json')
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const oldMe = await me(base, state.token)
const oldMedia = await fetch(relativeMediaUrl(base, state.mediaUrl))
const oldMediaBody = await oldMedia.json().catch(() => null)
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
const freshToken = loginRes.body?.token || ''
if (freshToken) fs.writeFileSync(statePath, JSON.stringify({ ...state, freshToken }, null, 2))
const dataRes = freshToken ? await fetch(base + '/api/data/${FAMILY_DATA_KEY}', { headers: jsonHeaders(freshToken) }) : { status: null }
const dataBody = dataRes.status === 200 ? await dataRes.json().catch(() => null) : null
console.log('__RESTART__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  loginStatus: loginRes.status,
  freshMeStatus: freshToken ? (await me(base, freshToken)).status : null,
  familyDataStatus: dataRes.status,
  familyMarkerOk: dataBody?.data?.marker === ${JSON.stringify(FAMILY_MARKER)} && dataBody?.data?.note === ${JSON.stringify(FAMILY_NOTE)},
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 再次正常重启：旧 JWT/旧媒体持续 401，恢复后已存在的新会话保持 200，不重复恢复/撤销 */
function followupRestartScript() {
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
const freshMe = state.freshToken ? await me(base, state.freshToken) : { status: null }
console.log('__FOLLOWUP__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  freshTokenMeStatus: freshMe.status,
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 标记残留（模拟断电后未确认删除重新出现）后启动：重复撤销、数据/媒体完整、重新登录可用 */
function residualMarkerRestartScript() {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = process.cwd()
const statePath = path.join(root, 'session-state.json')
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const oldMe = await me(base, state.token)
const oldMedia = await fetch(relativeMediaUrl(base, state.mediaUrl))
const oldMediaBody = await oldMedia.json().catch(() => null)
const previousFreshMe = state.freshToken ? await me(base, state.freshToken) : { status: null }
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
const freshToken = loginRes.body?.token || ''
if (freshToken) fs.writeFileSync(statePath, JSON.stringify({ ...state, freshToken }, null, 2))
const freshMe = freshToken ? await me(base, freshToken) : { status: null }
const dataRes = freshToken ? await fetch(base + '/api/data/${FAMILY_DATA_KEY}', { headers: jsonHeaders(freshToken) }) : { status: null }
const dataBody = dataRes.status === 200 ? await dataRes.json().catch(() => null) : null
let integrityStatus = null
let integrityFailed = null
let integrityOk = null
let signStatus = null
let mediaStatus = null
let mediaShaOk = false
if (freshToken) {
  const integrity = await fetch(base + '/api/upload/integrity', { headers: jsonHeaders(freshToken) })
  integrityStatus = integrity.status
  const integrityBody = await integrity.json().catch(() => null)
  integrityFailed = integrityBody?.data?.summary?.integrityFailed
  integrityOk = integrityBody?.data?.summary?.ok
  const signed = await fetch(base + '/api/upload/sign?names=' + encodeURIComponent(state.filename), { headers: jsonHeaders(freshToken) })
  signStatus = signed.status
  const signedBody = await signed.json().catch(() => null)
  const mediaUrl = signedBody?.urls?.[state.filename]
  if (mediaUrl) {
    const download = await fetch(relativeMediaUrl(base, mediaUrl))
    mediaStatus = download.status
    if (download.status === 200) {
      const buffer = Buffer.from(await download.arrayBuffer())
      mediaShaOk = sha256Hex(buffer) === ${JSON.stringify(PNG_SHA256)}
    }
  }
}
console.log('__RESIDUAL__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  previousFreshMeStatus: previousFreshMe.status,
  loginStatus: loginRes.status,
  freshMeStatus: freshMe.status,
  familyDataStatus: dataRes.status,
  familyMarkerOk: dataBody?.data?.marker === ${JSON.stringify(FAMILY_MARKER)} && dataBody?.data?.note === ${JSON.stringify(FAMILY_NOTE)},
  integrityStatus,
  integrityFailed,
  integrityOk,
  signStatus,
  mediaStatus,
  mediaShaOk,
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 健康启动：现有会话保持 200，不得触发恢复或撤销 */
function healthyStartScript() {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const dbModule = await import(${JSON.stringify(DB_MODULE_URL)})
const root = process.cwd()
const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const meRes = await me(base, state.token)
const recoveryState = dbModule.getDatabaseRecoveryState()
console.log('__HEALTHY__' + JSON.stringify({
  meStatus: meRes.status,
  recoveryResult: recoveryState.result,
  recovered: recoveryState.recovered,
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

// ---------------------------------------------------------------------------
// A：unlink + 父目录 fsync 均成功 → markerCleared=true
// ---------------------------------------------------------------------------

test('A. unlink 成功且父目录 fsync 成功：markerCleared=true，且目录 fsync 发生在 unlink 之后（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath } = cloneCorruptedScenario(base)
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const res = runChild(root, firstRecoveryScript({ instrument: true }), env)
      assert.equal(res.status, 0, res.out)
      const result = parseMarker(res.out, 'FIRST')
      assert.equal(result.oldMeStatus, 401)
      assert.equal(result.oldMediaStatus, 401)
      assert.equal(result.oldMediaReason, 'media-session-revoked')
      assert.equal(result.loginStatus, 200)
      assert.equal(result.freshMeStatus, 200)
      assert.equal(result.markerExists, false, '标记必须已清理')
      assert.ok(Array.isArray(result.events), '应输出 fs 事件序列')
      const unlinkIndex = result.events.indexOf('marker-unlink')
      const afterIndex = result.events.indexOf('dir-fsync-after-marker-unlink')
      const beforeIndex = result.events.indexOf('dir-fsync-before-marker-unlink')
      assert.ok(unlinkIndex >= 0, `应执行标记 unlink：${JSON.stringify(result.events)}`)
      assert.ok(afterIndex > unlinkIndex, `标记 unlink 后必须执行父目录 fsync：${JSON.stringify(result.events)}`)
      assert.ok(beforeIndex >= 0, `撤销落盘应先有目录 fsync：${JSON.stringify(result.events)}`)
      assert.match(res.out, /"event":"recovery_sessions_revoked"/)
      assert.match(res.out, /"markerCleared":true/)
      assert.equal(res.out.includes('"event":"recovery_marker_cleanup_failed"'), false)
      assertNoSecretsInOutput(res.out, state, 'A 首次恢复')

      const db = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const row = db.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(row && row.revoked_at)
        assert.equal(row.revoke_reason, 'database-backup-recovery')
      } finally {
        db.close()
      }
      assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false)
      assert.equal(fs.existsSync(`${dbPath}.bak`), true)
      assert.equal(evidenceFiles(root).length, 1)
      assert.equal(tempFiles(root).length, 0)
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------------------
// B：unlink 成功、父目录 fsync 失败 → 不得报告清理成功，fail-closed 拒绝启动
// ---------------------------------------------------------------------------

test('B. unlink 成功但父目录 fsync 失败：不得报告清理成功，撤销不回滚且拒绝启动（未监听端口），下次启动重新检查（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath } = cloneCorruptedScenario(base)
    const markerPath = `${dbPath}.recovery-pending`
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const failed = runChild(root, cleanupDirFsyncFailureScript(), env)
      assert.notEqual(failed.status, 0, `清理目录 fsync 失败必须非零退出：\n${failed.out}`)
      assert.match(failed.out, /__CLEANUP_START_FAILED__/)
      const info = parseMarker(failed.out, 'CLEANUP_START_FAILED')
      assert.equal(info.started, false)
      assert.match(info.message, /标记未能可靠清除|拒绝启动/)
      assert.equal(info.events.includes('marker-unlink'), true, `应执行过 unlink：${JSON.stringify(info.events)}`)
      assert.equal(info.events.includes('dir-fsync-after-marker-unlink'), true, '应尝试过清理后的目录 fsync')
      assert.equal(failed.out.includes('__UNEXPECTED_LISTEN__'), false, '不得监听端口')
      assert.equal(failed.out.includes('Server running'), false, '不得输出服务已启动日志')
      assert.match(failed.out, /"event":"recovery_sessions_revoked"/)
      assert.match(failed.out, /"markerCleared":false/)
      assert.equal(failed.out.includes('"markerCleared":true'), false, 'unlink 成功但目录 fsync 失败不得报告清理成功')
      assert.match(failed.out, /"event":"recovery_marker_cleanup_failed"/)
      assert.match(failed.out, /"result":"refused-startup"/)
      assert.match(failed.out, /"markerCleanupStage":"directory-fsync"/)
      assert.match(failed.out, /"markerCleanupErrorCode":"EIO"/)
      assertNoSecretsInOutput(failed.out, state, 'B 清理失败启动')
      assert.equal(fs.existsSync(markerPath), false, 'unlink 已执行（删除持久化未获确认）')

      // 已确认的撤销结果不得被回滚：磁盘上旧会话必须已撤销
      const dbAfterFailure = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const row = dbAfterFailure.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(row && row.revoked_at, '标记清理失败不得回滚已落盘的撤销结果')
        assert.equal(row.revoke_reason, 'database-backup-recovery')
      } finally {
        dbAfterFailure.close()
      }

      // 模拟断电后“未确认的删除未持久化”：标记在重启时重新出现 → 下次启动重新检查并再次撤销
      fs.writeFileSync(markerPath, JSON.stringify({ version: 1, at: new Date().toISOString(), reason: 'simulated-unpersisted-deletion' }))
      const restart = runChild(root, restartAfterCrashScript(), env)
      assert.equal(restart.status, 0, restart.out)
      const rr = parseMarker(restart.out, 'RESTART')
      assert.equal(rr.oldMeStatus, 401, '旧 JWT 必须仍然失效')
      assert.equal(rr.oldMediaStatus, 401, '旧媒体 URL 必须仍然失效')
      assert.equal(rr.oldMediaReason, 'media-session-revoked')
      assert.equal(rr.loginStatus, 200, '重新登录必须可用')
      assert.equal(rr.freshMeStatus, 200)
      assert.equal(rr.familyDataStatus, 200)
      assert.equal(rr.familyMarkerOk, true)
      assert.equal(rr.markerExists, false, '重新检查撤销成功后清理标记')
      assert.match(restart.out, /"event":"recovery_sessions_revoked"/)
      assert.match(restart.out, /"trigger":"recovery-pending-marker"/)
      assert.match(restart.out, /"markerCleared":true/)
      assertNoSecretsInOutput(restart.out, state, 'B 下次启动重新检查')

      const after = runChild(root, followupRestartScript(), env)
      assert.equal(after.status, 0, after.out)
      const fr = parseMarker(after.out, 'FOLLOWUP')
      assert.equal(fr.oldMeStatus, 401)
      assert.equal(fr.oldMediaStatus, 401)
      assert.equal(fr.freshTokenMeStatus, 200, '重新登录后的新会话应保持有效')
      assert.equal(after.out.includes('"event":"recovery_sessions_revoked"'), false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------------------
// C：清理阶段进程崩溃 → 重启后旧 JWT/旧媒体始终失效
// ---------------------------------------------------------------------------

test('C. 清理阶段进程崩溃（撤销已落盘/标记已 unlink/标记已清理）：重启后旧 JWT 与旧媒体 URL 始终失效（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    for (const stage of ['revocation-persisted', 'marker-unlinked', 'marker-cleared']) {
      const { root, env, dbPath } = cloneCorruptedScenario(base)
      const markerPath = `${dbPath}.recovery-pending`
      try {
        const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
        const crash = runChild(root, crashDuringCleanupScript(stage), env)
        assert.equal(crash.status, 137, `阶段 ${stage} 应在清理边界崩溃退出：\n${crash.out}`)
        assert.equal(crash.out.includes('__NO_CRASH__'), false, `阶段 ${stage} 不得继续完成启动：\n${crash.out}`)
        assert.equal(crash.out.includes('__CRASH_START_ERROR__'), false, `阶段 ${stage} 不得被当作普通启动错误吞掉：\n${crash.out}`)
        assert.equal(fs.existsSync(markerPath), stage === 'revocation-persisted', `阶段 ${stage} 标记存在状态应正确`)
        assert.equal(evidenceFiles(root).length, 1)
        assert.equal(tempFiles(root).length, 0)

        const dbAfterCrash = await openDbFile(dbPath)
        try {
          const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
          const row = dbAfterCrash.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
          assert.ok(row && row.revoked_at, `阶段 ${stage} 崩溃时撤销必须已持久化`)
          assert.equal(row.revoke_reason, 'database-backup-recovery')
        } finally {
          dbAfterCrash.close()
        }

        const restart = runChild(root, restartAfterCrashScript(), env)
        assert.equal(restart.status, 0, `阶段 ${stage} 重启失败：\n${restart.out}`)
        const rr = parseMarker(restart.out, 'RESTART')
        assert.equal(rr.oldMeStatus, 401, `阶段 ${stage} 重启后旧 JWT 必须 401`)
        assert.equal(rr.oldMediaStatus, 401, `阶段 ${stage} 重启后旧媒体 URL 必须 401`)
        assert.equal(rr.oldMediaReason, 'media-session-revoked')
        assert.equal(rr.loginStatus, 200)
        assert.equal(rr.freshMeStatus, 200)
        assert.equal(rr.familyDataStatus, 200)
        assert.equal(rr.familyMarkerOk, true)
        assert.equal(rr.markerExists, false)
        if (stage === 'revocation-persisted') {
          assert.match(restart.out, /"event":"recovery_sessions_revoked"/)
          assert.match(restart.out, /"trigger":"recovery-pending-marker"/)
          assert.match(restart.out, /"markerCleared":true/)
        } else {
          assert.equal(restart.out.includes('"event":"recovery_sessions_revoked"'), false, `阶段 ${stage} 标记已移除，重启不应重复撤销`)
        }
        assert.equal(restart.out.includes('"event":"database_recovered"'), false, `阶段 ${stage} 不应再次触发 .bak 恢复`)
        assertNoSecretsInOutput(restart.out, state, `C 阶段 ${stage} 重启`)

        const followup = runChild(root, followupRestartScript(), env)
        assert.equal(followup.status, 0, `阶段 ${stage} 二次重启失败：\n${followup.out}`)
        const fr = parseMarker(followup.out, 'FOLLOWUP')
        assert.equal(fr.oldMeStatus, 401, `阶段 ${stage} 二次重启后旧 JWT 仍应 401`)
        assert.equal(fr.oldMediaStatus, 401, `阶段 ${stage} 二次重启后旧媒体 URL 仍应 401`)
        assert.equal(fr.oldMediaReason, 'media-session-revoked')
        assert.equal(fr.freshTokenMeStatus, 200, `阶段 ${stage} 重启后新会话应保持有效`)
        assert.equal(followup.out.includes('"event":"recovery_sessions_revoked"'), false)
      } finally {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------------------
// D：标记残留后再次启动 → 重复撤销安全，不损坏家庭数据与媒体
// ---------------------------------------------------------------------------

test('D. 标记残留后再次启动：重复撤销所有活动会话安全，家庭数据与媒体完整（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath } = cloneCorruptedScenario(base)
    const markerPath = `${dbPath}.recovery-pending`
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const first = runChild(root, firstRecoveryScript(), env)
      assert.equal(first.status, 0, first.out)
      const r0 = parseMarker(first.out, 'FIRST')
      assert.equal(r0.markerExists, false)
      assert.match(first.out, /"markerCleared":true/)
      const firstFresh = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8')).freshToken
      assert.ok(firstFresh, '首次恢复后应已创建新会话')
      assert.equal(r0.freshMeStatus, 200)

      // 模拟标记残留（例如断电后已删除目录项未持久化而重新出现，或人工创建的残留标记）
      fs.writeFileSync(markerPath, JSON.stringify({ version: 1, at: new Date().toISOString(), reason: 'simulated-residual-marker' }))
      const residual = runChild(root, residualMarkerRestartScript(), env)
      assert.equal(residual.status, 0, residual.out)
      const rr = parseMarker(residual.out, 'RESIDUAL')
      assert.equal(rr.oldMeStatus, 401, '原始旧 JWT 不得复活')
      assert.equal(rr.oldMediaStatus, 401, '原始旧媒体 URL 不得复活')
      assert.equal(rr.oldMediaReason, 'media-session-revoked')
      assert.equal(rr.previousFreshMeStatus, 401, '标记残留时再次撤销应包含恢复后新登录的活动会话')
      assert.equal(rr.loginStatus, 200, '重新登录必须可用')
      assert.equal(rr.freshMeStatus, 200)
      assert.equal(rr.familyDataStatus, 200)
      assert.equal(rr.familyMarkerOk, true, '重复撤销不得损坏家庭数据')
      assert.equal(rr.integrityStatus, 200)
      assert.equal(rr.integrityFailed, 0, '重复撤销不得损坏媒体记录')
      assert.ok(rr.integrityOk >= 1, '媒体记录应完整可校验')
      assert.equal(rr.signStatus, 200)
      assert.equal(rr.mediaStatus, 200)
      assert.equal(rr.mediaShaOk, true, '重复撤销后媒体内容必须完整一致')
      assert.equal(rr.markerExists, false, '重复撤销成功后清理标记')
      assert.match(residual.out, /"event":"recovery_sessions_revoked"/)
      assert.match(residual.out, /"trigger":"recovery-pending-marker"/)
      assert.match(residual.out, /"markerCleared":true/)
      assert.equal(residual.out.includes('"event":"database_recovered"'), false, '标记残留重启不应再次触发 .bak 恢复')
      assertNoSecretsInOutput(residual.out, state, 'D 标记残留启动', [['freshToken', firstFresh]])

      const after = runChild(root, followupRestartScript(), env)
      assert.equal(after.status, 0, after.out)
      const fr = parseMarker(after.out, 'FOLLOWUP')
      assert.equal(fr.oldMeStatus, 401)
      assert.equal(fr.oldMediaStatus, 401)
      assert.equal(fr.freshTokenMeStatus, 200, '重复撤销后重新登录的会话应保持有效')
      assert.equal(after.out.includes('"event":"recovery_sessions_revoked"'), false)

      const db = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const oldRow = db.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(oldRow && oldRow.revoked_at)
        assert.equal(oldRow.revoke_reason, 'database-backup-recovery')
        const active = db.one('SELECT COUNT(*) AS c FROM auth_sessions WHERE revoked_at IS NULL')
        assert.ok(Number(active.c) >= 1, '重新登录的会话应处于活动有效状态')
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------------------
// E：正常启动不触发无意义的会话撤销
// ---------------------------------------------------------------------------

test('E. 正常数据库启动不触发无意义的恢复或会话撤销（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const env = makeEnv(base.root)
    const dbPath = path.join(base.root, 'database.sqlite')
    const start = runChild(base.root, healthyStartScript(), env)
    assert.equal(start.status, 0, start.out)
    const result = parseMarker(start.out, 'HEALTHY')
    assert.equal(result.meStatus, 200, '正常启动不得撤销或破坏现有会话')
    assert.equal(result.recoveryResult, 'not-needed')
    assert.equal(result.recovered, false)
    assert.equal(result.markerExists, false)
    for (const forbidden of [
      'database_recovered',
      'recovery_sessions_revoked',
      'recovery_marker_cleanup_failed',
      'database_recovery_failed',
      'database_recovery_refused'
    ]) {
      assert.equal(start.out.includes(`"event":"${forbidden}"`), false, `正常启动不应输出恢复事件 ${forbidden}`)
    }
    assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false)
    assert.equal(evidenceFiles(base.root).length, 0)
    assert.equal(tempFiles(base.root).length, 0)
    assertNoSecretsInOutput(start.out, base.state, 'E 正常启动')

    const db = await openDbFile(dbPath)
    try {
      const sidHash = crypto.createHash('sha256').update(base.state.sid).digest('hex')
      const row = db.one('SELECT revoked_at FROM auth_sessions WHERE id = ?', [sidHash])
      assert.ok(row)
      assert.equal(row.revoked_at, null, '正常启动不得修改会话撤销状态')
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------------------
// G：恢复后新会话在标记可靠清除后连续重启仍然有效
// ---------------------------------------------------------------------------

test('G. 恢复后创建的新会话在标记可靠清除后连续重启仍然有效（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath } = cloneCorruptedScenario(base)
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const first = runChild(root, firstRecoveryScript(), env)
      assert.equal(first.status, 0, first.out)
      const r0 = parseMarker(first.out, 'FIRST')
      assert.equal(r0.oldMeStatus, 401)
      assert.equal(r0.oldMediaStatus, 401)
      assert.equal(r0.oldMediaReason, 'media-session-revoked')
      assert.equal(r0.loginStatus, 200)
      assert.equal(r0.freshMeStatus, 200)
      assert.equal(r0.markerExists, false)
      assert.match(first.out, /"event":"recovery_sessions_revoked"/)
      assert.match(first.out, /"markerCleared":true/)
      assertNoSecretsInOutput(first.out, state, 'G 首次恢复')

      const freshToken = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8')).freshToken
      assert.ok(freshToken)

      for (let i = 1; i <= 3; i += 1) {
        const restart = runChild(root, followupRestartScript(), env)
        assert.equal(restart.status, 0, `第 ${i} 次重启失败：\n${restart.out}`)
        const fr = parseMarker(restart.out, 'FOLLOWUP')
        assert.equal(fr.oldMeStatus, 401, `第 ${i} 次重启后旧 JWT 不得复活`)
        assert.equal(fr.oldMediaStatus, 401, `第 ${i} 次重启后旧媒体 URL 不得复活`)
        assert.equal(fr.oldMediaReason, 'media-session-revoked')
        assert.equal(fr.freshTokenMeStatus, 200, `第 ${i} 次重启后恢复后新会话应持续有效`)
        assert.equal(fr.markerExists, false)
        assert.equal(restart.out.includes('"event":"recovery_sessions_revoked"'), false, `第 ${i} 次重启不应重复撤销`)
        assert.equal(restart.out.includes('"event":"database_recovered"'), false, `第 ${i} 次重启不应重复恢复`)
        assertNoSecretsInOutput(restart.out, state, `G 第 ${i} 次重启`, [['freshToken', freshToken]])
      }
      const db = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const row = db.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(row && row.revoked_at)
        assert.equal(row.revoke_reason, 'database-backup-recovery')
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
