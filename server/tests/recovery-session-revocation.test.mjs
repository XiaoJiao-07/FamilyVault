// 第二十一阶段 P1：数据库从 .bak 恢复后强制撤销全部历史会话（真实进程故障注入验收）
//
// 运行：node --test server/tests/recovery-session-revocation.test.mjs
//
// 覆盖三个真实子进程场景（全部在系统临时目录，不触碰生产数据/媒体）：
// 场景 A：用户登录 → 上传照片 + 写入家庭数据 → 保存含有效会话的数据库备份 → 退出登录
//        → 主库损坏 → 用退出前备份作为 .bak 恢复 → 旧 JWT 401、旧媒体 URL 401、
//          家庭数据/媒体记录/照片完整，重新登录与重新签名下载可用，审计日志不含敏感值。
// 场景 B：恢复后撤销会话写盘失败（故障注入）→ 服务拒绝启动、不监听端口、不留下对外服务实例；
//        遗留的 .recovery-pending 标记使故障解除后的重启仍会撤销会话并成功启动。
// 场景 C：恢复后重复正常重启 → 已撤销会话不被重新激活、已撤销旧令牌/旧链接持续 401、
//        恢复后新登录的会话在正常重启后仍可用、重新登录始终可用。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import initSqlJs from 'sql.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_URL = pathToFileURL(path.join(__dirname, '../src/app.js')).href
const DB_MODULE_URL = pathToFileURL(path.join(__dirname, '../src/models/database.js')).href

const ADMIN_PASSWORD = 'Recovery-Session-Admin-Passw0rd-2026!'
const JWT_SECRET = 'recovery-session-jwt-secret-0123456789abcdef'
const MEDIA_SECRET = 'recovery-session-media-secret-0123456789abcdef'
const INITIAL_INVITATION_CODE = 'RECOVER21'
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const PNG_SHA256 = crypto.createHash('sha256').update(PNG_BYTES).digest('hex')
const FAMILY_MARKER = 'RECOVERY_SESSION_FAMILY_MARKER_2026'

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-recovery-session-'))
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

function runChild(root, script, env = makeEnv(root), timeout = 40000) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout
  })
  return { status: res.status, signal: res.signal, stdout: res.stdout || '', stderr: res.stderr || '', out: `${res.stdout || ''}\n${res.stderr || ''}` }
}

function parseMarker(out, name) {
  const match = new RegExp(`__${name}__(\\{.*\\})`).exec(out)
  assert.ok(match, `缺少 ${name} 输出：\n${out}`)
  return JSON.parse(match[1])
}

function corruptBuffer(buffer) {
  const bad = Buffer.from(buffer)
  for (let i = 0; i < Math.min(128, bad.length); i += 1) bad[i] = 0xff
  return bad
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function prepareEnvWithSecrets(root, extra = {}) {
  const env = makeEnv(root, extra)
  delete env.TEST_FAIL_RECOVERY_REVOCATION
  return env
}

/** 只打印状态码/布尔值的检查脚本片段公共函数：不把 token/URL 写入 stdout */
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
function absoluteUrl(base, target) {
  return new URL(target, base).toString()
}
function relativeMediaUrl(base, target) {
  const parsed = new URL(target, base)
  return new URL(parsed.pathname + parsed.search, base).toString()
}
`

/** 子进程 1：全新部署 → 登录 → 写入家庭数据 + 上传照片 → 保存含有效会话的备份 → 退出登录 */
function p1Script(root, { logout = true } = {}) {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = ${JSON.stringify(root)}
const dbPath = path.join(root, 'database.sqlite')
const statePath = path.join(root, 'session-state.json')
const backupPath = path.join(root, 'backup-with-session.sqlite')
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
if (loginRes.status !== 200 || !loginRes.body?.token) throw new Error('login failed ' + loginRes.status)
const token = loginRes.body.token
if (!loginRes.body.user?.familyId) throw new Error('missing familyId')
const familyId = loginRes.body.user.familyId
const put = await putFamilyData(base, token, familyId, 'recovery_session_marker', { marker: ${JSON.stringify(FAMILY_MARKER)} })
if (put.status !== 200) throw new Error('put family data failed ' + put.status + ' ' + JSON.stringify(put.body))
const photo = await uploadPhoto(base, token, 'recovery-photo.png')
if (photo.status !== 200 || !photo.body?.data?.url) throw new Error('upload failed ' + photo.status + ' ' + JSON.stringify(photo.body))
const filename = photo.body.data.filename
const mediaUrl = photo.body.data.url
// 备份包含“有效会话 + 家庭数据 + 媒体记录”的数据库
fs.copyFileSync(dbPath, backupPath)
const sid = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sid
let logoutStatus = null
let logoutRevoked = null
if (${logout}) {
  const res = await fetch(base + '/api/auth/logout', { method: 'POST', headers: jsonHeaders(token) })
  logoutStatus = res.status
  const body = await res.json().catch(() => null)
  logoutRevoked = body?.revoked
}
const afterLogoutMe = (${logout}) ? (await me(base, token)).status : null
const afterLogoutMedia = (${logout}) ? await fetch(absoluteUrl(base, mediaUrl)) : null
const afterLogoutMediaBody = afterLogoutMedia ? await afterLogoutMedia.json().catch(() => null) : null
fs.writeFileSync(statePath, JSON.stringify({ token, sid, mediaUrl, filename, familyId, backupPath }, null, 2))
console.log('__P1__' + JSON.stringify({
  loginStatus: loginRes.status,
  familyId,
  putStatus: put.status,
  uploadStatus: photo.status,
  filename,
  backupBytes: fs.statSync(backupPath).size,
  logoutStatus,
  logoutRevoked,
  afterLogoutMe,
  afterLogoutMediaStatus: afterLogoutMedia ? afterLogoutMedia.status : null,
  afterLogoutMediaReason: afterLogoutMediaBody?.reason || null
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 子进程 2：在已损坏主库 + 退出前 .bak 的环境中启动，校验恢复后会话撤销与数据完整性 */
function p2VerifyScript(root) {
  return `
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = ${JSON.stringify(root)}
const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const oldMe = await me(base, state.token)
const oldMedia = await fetch(relativeMediaUrl(base, state.mediaUrl))
const oldMediaBody = await oldMedia.json().catch(() => null)
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
const newToken = loginRes.body?.token || ''
const dataRes = await fetch(base + '/api/data/recovery_session_marker', { headers: jsonHeaders(newToken) })
const dataBody = await dataRes.json().catch(() => null)
const integrityRes = await fetch(base + '/api/upload/integrity', { headers: jsonHeaders(newToken) })
const integrityBody = await integrityRes.json().catch(() => null)
const signRes = await fetch(base + '/api/upload/sign?names=' + encodeURIComponent(state.filename), { headers: jsonHeaders(newToken) })
const signBody = await signRes.json().catch(() => null)
const newUrl = signBody?.urls?.[state.filename] || ''
let mediaOk = false
let mediaSha = null
let newMediaStatus = null
if (newUrl) {
  const mediaRes = await fetch(relativeMediaUrl(base, newUrl))
  newMediaStatus = mediaRes.status
  const buf = Buffer.from(await mediaRes.arrayBuffer())
  mediaSha = crypto.createHash('sha256').update(buf).digest('hex')
  mediaOk = mediaRes.status === 200 && mediaSha === ${JSON.stringify(PNG_SHA256)}
}
console.log('__P2__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  newLoginStatus: loginRes.status,
  newLoginHasToken: Boolean(newToken),
  familyDataStatus: dataRes.status,
  familyMarkerOk: dataBody?.data?.marker === ${JSON.stringify(FAMILY_MARKER)},
  integrityStatus: integrityRes.status,
  integrityFailed: integrityBody?.data?.summary?.integrityFailed,
  integrityOk: integrityBody?.data?.summary?.ok,
  signStatus: signRes.status,
  newMediaStatus,
  mediaOk,
  mediaSha
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 场景 B 故障注入子进程：恢复后撤销会话的落盘必然失败，必须拒绝启动且不得监听端口 */
function failingStartScript(root, port) {
  return `
const db = await import(${JSON.stringify(DB_MODULE_URL)})
db.setRecoverySessionRevocationSaveHookForTests(() => { throw new Error('simulated disk-full during recovery session revocation') })
const { startServer } = await import(${JSON.stringify(APP_URL)})
let started = false
try {
  const server = await startServer(${Number(port)})
  started = true
  console.log('__LISTENING__' + JSON.stringify({ port: server.address().port }))
  await new Promise(resolve => server.close(resolve))
  process.exitCode = 0
} catch (error) {
  console.log('__START_FAILED__' + JSON.stringify({ started, message: String(error?.message || error) }))
  process.exitCode = 1
}
`
}

/** 场景 B 故障解除后的重启校验：应识别遗留待撤销标记并成功启动，旧令牌仍 401 */
function retryVerifyScript(root) {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = ${JSON.stringify(root)}
const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const oldMe = await me(base, state.token)
const oldMedia = await fetch(relativeMediaUrl(base, state.mediaUrl))
const oldMediaBody = await oldMedia.json().catch(() => null)
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
console.log('__RETRY__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  newLoginStatus: loginRes.status,
  newLoginHasToken: Boolean(loginRes.body?.token)
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 场景 C 重复正常重启校验：旧令牌/旧链接持续 401；恢复后新会话保持有效；重新登录可用 */
function normalRestartScript(root) {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = ${JSON.stringify(root)}
const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const oldMe = await me(base, state.token)
const oldMedia = await fetch(relativeMediaUrl(base, state.mediaUrl))
const oldMediaBody = await oldMedia.json().catch(() => null)
const restoredNewMe = await me(base, state.recoveryToken)
const fresh = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
const freshToken = fresh.body?.token || ''
const freshMe = freshToken ? await me(base, freshToken) : { status: null }
console.log('__RESTART__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  recoveryTokenMeStatus: restoredNewMe.status,
  freshLoginStatus: fresh.status,
  freshMeStatus: freshMe.status
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

function openDbFile(dbPath) {
  return initSqlJs().then(SQL => {
    const db = new SQL.Database(fs.readFileSync(dbPath))
    return {
      db,
      one(sql, params = []) {
        const stmt = db.prepare(sql)
        try {
          stmt.bind(params)
          return stmt.step() ? stmt.getAsObject() : null
        } finally {
          stmt.free()
        }
      },
      all(sql, params = []) {
        const stmt = db.prepare(sql)
        try {
          stmt.bind(params)
          const rows = []
          while (stmt.step()) rows.push(stmt.getAsObject())
          return rows
        } finally {
          stmt.free()
        }
      },
      close() { db.close() }
    }
  })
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

test('场景 A：主库损坏后从退出前备份恢复 → 旧 JWT 与旧媒体 URL 均 401，家庭数据/媒体记录/照片完整（真实进程）', async () => {
  const root = tempRoot()
  try {
    const env = prepareEnvWithSecrets(root)
    const p1 = runChild(root, p1Script(root, { logout: true }), env)
    assert.equal(p1.status, 0, p1.out)
    const s1 = parseMarker(p1.out, 'P1')
    assert.equal(s1.loginStatus, 200)
    assert.equal(s1.putStatus, 200)
    assert.equal(s1.uploadStatus, 200)
    assert.equal(s1.logoutStatus, 200)
    assert.equal(s1.logoutRevoked, true)
    assert.equal(s1.afterLogoutMe, 401)
    assert.equal(s1.afterLogoutMediaStatus, 401)
    assert.equal(s1.afterLogoutMediaReason, 'media-session-revoked')

    const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const backupBytes = fs.readFileSync(path.join(root, 'backup-with-session.sqlite'))
    // 模拟灾备：主库损坏；备份取“退出登录之前”的版本（其中旧会话仍未撤销）
    const corruptBytes = corruptBuffer(backupBytes)
    fs.writeFileSync(dbPath, corruptBytes)
    fs.writeFileSync(bakPath, backupBytes)

    const p2 = runChild(root, p2VerifyScript(root), env)
    assert.equal(p2.status, 0, p2.out)
    const s2 = parseMarker(p2.out, 'P2')
    assert.equal(s2.oldMeStatus, 401, '恢复后旧 JWT 必须 401')
    assert.equal(s2.oldMediaStatus, 401, '恢复后旧媒体 URL 必须 401')
    assert.equal(s2.oldMediaReason, 'media-session-revoked')
    assert.equal(s2.newLoginStatus, 200, '恢复后重新登录应成功')
    assert.equal(s2.newLoginHasToken, true)
    assert.equal(s2.familyDataStatus, 200, '家庭数据应完整保留')
    assert.equal(s2.familyMarkerOk, true)
    assert.equal(s2.integrityStatus, 200)
    assert.equal(s2.integrityFailed, 0)
    assert.ok(Number(s2.integrityOk) >= 1, '媒体记录完整性应通过')
    assert.equal(s2.signStatus, 200)
    assert.equal(s2.newMediaStatus, 200, '重新签名后的媒体应可正常下载')
    assert.equal(s2.mediaOk, true)
    assert.equal(s2.mediaSha, PNG_SHA256, '恢复后照片内容字节必须完整一致')

    // 安全审计日志：记录恢复与撤销事件，但不含 sid/JWT/密码/媒体 URL
    assert.match(p2.out, /"event":"database_recovered"/)
    assert.match(p2.out, /"event":"recovery_sessions_revoked"/)
    assert.match(p2.out, /"reason":"database-backup-recovery"/)
    assert.match(p2.out, /"revokedSessions":\d+/)
    assertNoSecretsInOutput(p2.out, state, '恢复启动')

    // 磁盘数据库核对：旧会话已持久化撤销、家庭数据/媒体记录/备份/证据保留、待处理标记已清理
    const db = await openDbFile(dbPath)
    try {
      const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
      const oldSession = db.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
      assert.ok(oldSession, '旧会话记录必须仍存在（不删除用户/会话历史）')
      assert.ok(oldSession.revoked_at, '旧会话必须在磁盘上持久化撤销（revoked_at 非空）')
      assert.equal(oldSession.revoke_reason, 'database-backup-recovery')
      const familyRow = db.one('SELECT value FROM family_data WHERE data_key = ?', ['recovery_session_marker'])
      assert.ok(familyRow && String(familyRow.value).includes(FAMILY_MARKER), '家庭数据必须完整保留')
      const mediaRows = db.all('SELECT filename, family_id FROM media_files WHERE filename = ?', [state.filename])
      assert.equal(mediaRows.length, 1, '媒体记录必须保留且未清空')
      assert.equal(Number(mediaRows[0].family_id), Number(state.familyId))
    } finally {
      db.close()
    }
    assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false, '撤销成功落盘后必须清理恢复待处理标记')
    assert.equal(fs.existsSync(bakPath), true, '已有 .bak 不得被删除')
    const evidence = fs.readdirSync(root).filter(name => name.includes('.corrupt-'))
    assert.equal(evidence.length, 1, '损坏主库证据必须保留')
    assert.equal(Buffer.compare(fs.readFileSync(path.join(root, evidence[0])), corruptBytes), 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('场景 B：恢复后撤销会话写盘失败 → 服务拒绝启动且不监听端口；故障解除重启后仍强制撤销（真实进程故障注入）', async () => {
  const root = tempRoot()
  try {
    const env = prepareEnvWithSecrets(root)
    const p1 = runChild(root, p1Script(root, { logout: false }), env)
    assert.equal(p1.status, 0, p1.out)
    const s1 = parseMarker(p1.out, 'P1')
    assert.equal(s1.loginStatus, 200)
    assert.equal(s1.uploadStatus, 200)
    const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))

    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const backupBytes = fs.readFileSync(path.join(root, 'backup-with-session.sqlite'))
    fs.writeFileSync(dbPath, corruptBuffer(backupBytes))
    fs.writeFileSync(bakPath, backupBytes)

    const port = await freePort()
    const failed = runChild(root, failingStartScript(root, port), env)
    assert.notEqual(failed.status, 0, `撤销落盘失败必须拒绝启动退出非 0：\n${failed.out}`)
    assert.match(failed.out, /__START_FAILED__/)
    const failedInfo = parseMarker(failed.out, 'START_FAILED')
    assert.equal(failedInfo.started, false)
    assert.match(failedInfo.message, /撤销历史会话失败|拒绝启动/)
    assert.equal(failed.out.includes('__LISTENING__'), false, '不得在撤销未落盘时监听端口')
    assert.equal(failed.out.includes('Server running'), false, '不得对外提供服务')
    assert.match(failed.out, /"event":"recovery_session_revocation_failed"/)
    assert.match(failed.out, /"result":"refused-startup"/)
    assertNoSecretsInOutput(failed.out, state, '撤销失败启动')
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`), /ECONNREFUSED|fetch failed|socket hang up/i, '失败启动后端口不得可用')

    assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), true, '撤销未落盘时必须保留待撤销标记供下次启动重试')
    const dbBefore = await openDbFile(dbPath)
    try {
      const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
      const row = dbBefore.one('SELECT revoked_at FROM auth_sessions WHERE id = ?', [sidHash])
      assert.ok(row, '备份中的会话应存在')
      assert.equal(row.revoked_at, null, '写盘失败已回滚内存修改，磁盘会话尚未撤销')
    } finally {
      dbBefore.close()
    }

    // 故障解除后重启：主库已有效（不会重新触发 .bak 恢复），但必须凭遗留标记强制撤销并持久化
    const retry = runChild(root, retryVerifyScript(root), env)
    assert.equal(retry.status, 0, retry.out)
    const sRetry = parseMarker(retry.out, 'RETRY')
    assert.equal(sRetry.oldMeStatus, 401, '遗留标记重启后旧 JWT 必须 401')
    assert.equal(sRetry.oldMediaStatus, 401, '遗留标记重启后旧媒体 URL 必须 401')
    assert.equal(sRetry.oldMediaReason, 'media-session-revoked')
    assert.equal(sRetry.newLoginStatus, 200)
    assert.equal(sRetry.newLoginHasToken, true)
    assert.match(retry.out, /"event":"recovery_sessions_revoked"/)
    assert.match(retry.out, /"trigger":"recovery-pending-marker"/)
    assertNoSecretsInOutput(retry.out, state, '故障解除后重启')
    assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false, '重试撤销成功落盘后必须清理标记')

    const dbAfter = await openDbFile(dbPath)
    try {
      const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
      const row = dbAfter.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
      assert.ok(row && row.revoked_at, '重试后旧会话必须持久化撤销')
      assert.equal(row.revoke_reason, 'database-backup-recovery')
    } finally {
      dbAfter.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('场景 C：恢复后重复重启不重新激活已撤销会话；新登录会话正常保留；重新登录持续可用（真实进程）', async () => {
  const root = tempRoot()
  try {
    const env = prepareEnvWithSecrets(root)
    const p1 = runChild(root, p1Script(root, { logout: true }), env)
    assert.equal(p1.status, 0, p1.out)
    const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const backupBytes = fs.readFileSync(path.join(root, 'backup-with-session.sqlite'))
    fs.writeFileSync(dbPath, corruptBuffer(backupBytes))
    fs.writeFileSync(bakPath, backupBytes)

    // 第一次启动：恢复并撤销；脚本改写状态文件记录“恢复后新登录”的会话令牌
    const recoveryScript = `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const { startServer } = await import(${JSON.stringify(APP_URL)})
const root = ${JSON.stringify(root)}
const statePath = path.join(root, 'session-state.json')
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const server = await startServer(0)
const base = 'http://127.0.0.1:' + server.address().port
const oldMe = await me(base, state.token)
const first = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
const recoveryToken = first.body?.token || ''
if (!recoveryToken) throw new Error('recovery login failed ' + first.status)
fs.writeFileSync(statePath, JSON.stringify({ ...state, recoveryToken }, null, 2))
console.log('__RECOVERY__' + JSON.stringify({ oldMeStatus: oldMe.status, loginStatus: first.status, hasToken: Boolean(recoveryToken) }))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
    const recovery = runChild(root, recoveryScript, env)
    assert.equal(recovery.status, 0, recovery.out)
    const sRec = parseMarker(recovery.out, 'RECOVERY')
    assert.equal(sRec.oldMeStatus, 401)
    assert.equal(sRec.loginStatus, 200)

    const db = await openDbFile(dbPath)
    let revokedAtBefore = null
    try {
      const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
      const row = db.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
      assert.ok(row && row.revoked_at)
      assert.equal(row.revoke_reason, 'database-backup-recovery')
      revokedAtBefore = row.revoked_at
    } finally {
      db.close()
    }

    // 重复正常重启 3 次：旧会话保持撤销、恢复后新会话继续可用、重新登录始终成功
    for (let i = 1; i <= 3; i += 1) {
      const restart = runChild(root, normalRestartScript(root), env)
      assert.equal(restart.status, 0, `第 ${i} 次重启失败：${restart.out}`)
      const sr = parseMarker(restart.out, 'RESTART')
      assert.equal(sr.oldMeStatus, 401, `第 ${i} 次重启后旧 JWT 不得复活`)
      assert.equal(sr.oldMediaStatus, 401, `第 ${i} 次重启后旧媒体 URL 不得复活`)
      assert.equal(sr.oldMediaReason, 'media-session-revoked')
      assert.equal(sr.recoveryTokenMeStatus, 200, `第 ${i} 次重启后恢复后新登录会话应保持可用`)
      assert.equal(sr.freshLoginStatus, 200, `第 ${i} 次重启后重新登录必须可用`)
      assert.equal(sr.freshMeStatus, 200)
      assert.equal(restart.out.includes('"event":"database_recovered"'), false, `第 ${i} 次正常重启不应再次触发 .bak 恢复`)
      assert.equal(restart.out.includes('"event":"recovery_sessions_revoked"'), false, `第 ${i} 次正常重启不应再次撤销会话`)
      assertNoSecretsInOutput(restart.out, state, `第 ${i} 次重启`)
    }

    const db2 = await openDbFile(dbPath)
    try {
      const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
      const row = db2.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
      assert.ok(row && row.revoked_at)
      assert.equal(row.revoked_at, revokedAtBefore, '重复重启不得修改已撤销会话的 revoked_at')
      assert.equal(row.revoke_reason, 'database-backup-recovery')
      const stillValid = db2.one('SELECT COUNT(*) AS c FROM auth_sessions WHERE revoked_at IS NULL')
      assert.ok(Number(stillValid.c) >= 1, '恢复后重新登录的会话应保持未撤销')
    } finally {
      db2.close()
    }
    assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
