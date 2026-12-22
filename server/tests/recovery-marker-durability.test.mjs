// 第二十二阶段：恢复待撤销标记的崩溃持久化加固验收测试
//
// 运行：node --test server/tests/recovery-marker-durability.test.mjs
//
// 覆盖（全部使用系统临时目录，不触碰任何生产数据/备份）：
// A. 标记文件写入失败 → 中止恢复，不得隔离主库或替换正式数据库；
// B. 标记文件 fsync 失败 → 同上；
// C. 标记文件 rename 失败 → 同上；
// D. 标记父目录 fsync 失败（含错误码 EIO 与 ENOTSUP 不支持）→ 同上；
// 持久化顺序：标记写入 → fsync 文件 → rename → fsync 父目录 → 隔离损坏主库并 fsync 父目录 →
//            写入恢复临时文件 → fsync → rename 替换主库 → fsync 父目录；
// 隔离/替换阶段目录 fsync 失败 → fail-closed 且保留证据与标记，不得宣称恢复成功；
// E. 恢复过程中模拟进程崩溃（marker-persisted / quarantine-persisted / database-replaced 三个阶段），
//    重启后仍识别待处理标记并撤销旧会话（旧 JWT/旧媒体 URL 401）；
// F. 恢复成功后连续重启，旧 JWT 与旧媒体 URL 始终不能重新生效；
// G. 正常数据库启动不误触发恢复流程，现有会话保持有效；
// I. 标记清除失败（第二十三阶段起 fail-closed）：撤销结果不回滚但拒绝启动（未监听端口），
//    标记保留；故障解除后重启再次撤销并清理标记，旧会话始终不复活。
// 原有场景 A/B/C 由 recovery-session-revocation.test.mjs 持续覆盖（H）。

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

const ADMIN_PASSWORD = 'Recovery-Session-Admin-Passw0rd-2026!'
const JWT_SECRET = 'recovery-session-jwt-secret-0123456789abcdef'
const MEDIA_SECRET = 'recovery-session-media-secret-0123456789abcdef'
const INITIAL_INVITATION_CODE = 'RECOVER22'
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const PNG_SHA256 = crypto.createHash('sha256').update(PNG_BYTES).digest('hex')
const FAMILY_MARKER = 'RECOVERY_MARKER_DURABILITY_FAMILY_2026'
const REDISCOVERY_BASENAME = 'backup-with-session.sqlite'

const SQL_PROMISE = initSqlJs()

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-recovery-marker-'))
}

function makeValidDbBuffer(SQL, { marker = 'DURABILITY_MARKER' } = {}) {
  const db = new SQL.Database()
  db.run(SCHEMA_SQL)
  db.run('PRAGMA user_version = 2')
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'marker_admin', '标记管理员', 'x', 'admin')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, '标记测试家庭', 'MARK1111', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run(
    "INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'marker_probe', ?, 'v1', 1)",
    [JSON.stringify({ marker })]
  )
  const buffer = Buffer.from(db.export())
  db.close()
  return buffer
}

function corruptBuffer(buffer) {
  const bad = Buffer.from(buffer)
  for (let i = 0; i < Math.min(128, bad.length); i += 1) bad[i] = 0xff
  return bad
}

function listNames(root, predicate) {
  return fs.readdirSync(root).filter(predicate)
}

function tempFiles(root) {
  return listNames(root, name => name.includes('.tmp-') || name.includes('.recover.tmp-'))
}

function evidenceFiles(root) {
  return listNames(root, name => name.includes('.corrupt-'))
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

/**
 * 包装真实 fs 以注入特定故障，并按顺序记录恢复流程的持久化事件。
 * 仅在测试进程内使用；不会修改真实文件系统实现。
 */
function makeFaultFs(dbPath, fault = {}) {
  const dir = path.dirname(dbPath)
  const markerPath = `${dbPath}.recovery-pending`
  const markerTmpFds = new Set()
  const recoverTmpFds = new Set()
  const dirFds = new Set()
  const events = []
  let dirFsyncCalls = 0
  const fsImpl = {
    ...fs,
    openSync(target, flags, mode) {
      const fd = mode === undefined ? fs.openSync(target, flags) : fs.openSync(target, flags, mode)
      const value = String(target)
      if (value.startsWith(`${markerPath}.tmp-`)) {
        markerTmpFds.add(fd)
        events.push('marker-open')
      }
      if (value.includes('.recover.tmp-')) {
        recoverTmpFds.add(fd)
        events.push('recover-open')
      }
      if (path.resolve(value) === path.resolve(dir)) dirFds.add(fd)
      return fd
    },
    closeSync(fd) {
      markerTmpFds.delete(fd)
      recoverTmpFds.delete(fd)
      dirFds.delete(fd)
      return fs.closeSync(fd)
    },
    writeSync(fd, ...args) {
      if (markerTmpFds.has(fd)) {
        events.push('marker-write')
        if (fault.onMarkerWrite) fault.onMarkerWrite()
      }
      if (recoverTmpFds.has(fd)) {
        events.push('recover-write')
        if (fault.onRecoverWrite) fault.onRecoverWrite()
      }
      return fs.writeSync(fd, ...args)
    },
    fsyncSync(fd) {
      if (markerTmpFds.has(fd)) {
        events.push('marker-file-fsync')
        if (fault.onMarkerFileFsync) fault.onMarkerFileFsync()
      }
      if (recoverTmpFds.has(fd)) {
        events.push('recover-file-fsync')
        if (fault.onRecoverFileFsync) fault.onRecoverFileFsync()
      }
      if (dirFds.has(fd)) {
        dirFsyncCalls += 1
        events.push(`dir-fsync-${dirFsyncCalls}`)
        if (fault.onDirFsync) fault.onDirFsync(dirFsyncCalls)
      }
      return fs.fsyncSync(fd)
    },
    renameSync(src, dest) {
      const s = String(src)
      const d = String(dest)
      if (s.startsWith(`${markerPath}.tmp-`) && d === markerPath) {
        events.push('marker-rename')
        if (fault.onMarkerRename) fault.onMarkerRename()
      } else if (d.includes('.corrupt-')) {
        events.push('quarantine-rename')
        if (fault.onQuarantineRename) fault.onQuarantineRename()
      } else if (s.includes('.recover.tmp-')) {
        events.push('recover-rename')
        if (fault.onRecoverRename) fault.onRecoverRename()
      }
      return fs.renameSync(src, dest)
    }
  }
  return { fsImpl, events, markerPath, dir, getDirFsyncCalls: () => dirFsyncCalls }
}

function collapseWrites(events) {
  return events.filter((event, index) => !(event.endsWith('-write') && events[index - 1] === event))
}

test.beforeEach(() => resetDatabaseRecoveryStateForTests())

function assertAbortedBeforeReplacement(root, dbPath, corruptBytes, validBytes, thrown, logs, stage) {
  assert.ok(thrown, '必须抛错中止恢复')
  assert.match(thrown.message, /无法可靠持久化恢复待处理标记|已中止恢复/)
  assert.equal(Buffer.compare(fs.readFileSync(dbPath), corruptBytes), 0, '损坏主库必须保持原样（不得隔离/替换）')
  assert.equal(Buffer.compare(fs.readFileSync(`${dbPath}.bak`), validBytes), 0, '.bak 必须保持原样')
  assert.equal(evidenceFiles(root).length, 0, '不得创建损坏主库隔离证据')
  assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false, '失败后不得残留恢复标记')
  assert.equal(tempFiles(root).length, 0, '不得残留临时文件')
  const state = getDatabaseRecoveryState()
  assert.equal(state.recovered, false, '不得标记为已恢复')
  assert.equal(state.result, 'recovery-marker-failed')
  assert.match(logs, /"event":"database_recovery_failed"/)
  assert.match(logs, /"result":"recovery-marker-failed"/)
  assert.ok(logs.includes(`"markerStage":"${stage}"`), `日志应记录失败阶段 ${stage}：${logs}`)
}

test('A. 标记文件写入失败：不得隔离主库或进入数据库替换流程', async () => {
  const SQL = await SQL_PROMISE
  const root = tempRoot()
  try {
    const { dbPath, validBytes, corruptBytes } = setupRecoverable(root, SQL)
    const { fsImpl } = makeFaultFs(dbPath, {
      onMarkerWrite() { throw Object.assign(new Error('simulated marker write failure'), { code: 'ENOSPC' }) }
    })
    let thrown = null
    const { logs } = captureLogs(() => {
      try { openDatabaseForPath(SQL, dbPath, { fsImpl }) } catch (error) { thrown = error }
    })
    assertAbortedBeforeReplacement(root, dbPath, corruptBytes, validBytes, thrown, logs.join('\n'), 'write')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('B. 标记文件 fsync 失败：不得隔离主库或进入数据库替换流程', async () => {
  const SQL = await SQL_PROMISE
  const root = tempRoot()
  try {
    const { dbPath, validBytes, corruptBytes } = setupRecoverable(root, SQL)
    const { fsImpl } = makeFaultFs(dbPath, {
      onMarkerFileFsync() { throw Object.assign(new Error('simulated marker fsync EIO'), { code: 'EIO' }) }
    })
    let thrown = null
    const { logs } = captureLogs(() => {
      try { openDatabaseForPath(SQL, dbPath, { fsImpl }) } catch (error) { thrown = error }
    })
    assertAbortedBeforeReplacement(root, dbPath, corruptBytes, validBytes, thrown, logs.join('\n'), 'file-fsync')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('C. 标记文件 rename 失败：不得隔离主库或进入数据库替换流程', async () => {
  const SQL = await SQL_PROMISE
  const root = tempRoot()
  try {
    const { dbPath, validBytes, corruptBytes } = setupRecoverable(root, SQL)
    const { fsImpl } = makeFaultFs(dbPath, {
      onMarkerRename() { throw Object.assign(new Error('simulated marker rename failure'), { code: 'EPERM' }) }
    })
    let thrown = null
    const { logs } = captureLogs(() => {
      try { openDatabaseForPath(SQL, dbPath, { fsImpl }) } catch (error) { thrown = error }
    })
    assertAbortedBeforeReplacement(root, dbPath, corruptBytes, validBytes, thrown, logs.join('\n'), 'rename')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('D. 标记父目录 fsync 失败：不得隔离主库或进入数据库替换流程；不支持目录 fsync 同样 fail-closed', async () => {
  const SQL = await SQL_PROMISE
  for (const scenario of [
    { code: 'EIO', unsupported: false },
    { code: 'ENOTSUP', unsupported: true },
    { code: 'EINVAL', unsupported: true }
  ]) {
    const root = tempRoot()
    try {
      resetDatabaseRecoveryStateForTests()
      const { dbPath, validBytes, corruptBytes } = setupRecoverable(root, SQL)
      const { fsImpl } = makeFaultFs(dbPath, {
        onDirFsync(call) {
          if (call === 1) throw Object.assign(new Error(`simulated dir fsync ${scenario.code}`), { code: scenario.code })
        }
      })
      let thrown = null
      const { logs } = captureLogs(() => {
        try { openDatabaseForPath(SQL, dbPath, { fsImpl }) } catch (error) { thrown = error }
      })
      const text = logs.join('\n')
      assertAbortedBeforeReplacement(root, dbPath, corruptBytes, validBytes, thrown, text, 'directory-fsync')
      assert.equal(text.includes(`"markerErrorCode":"${scenario.code}"`), true, text)
      assert.equal(text.includes(`"directorySyncUnsupported":${scenario.unsupported}`), true, text)
      if (scenario.unsupported) {
        assert.match(thrown.message, /不支持目录 fsync/)
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
      resetDatabaseRecoveryStateForTests()
    }
  }
})

test('持久化顺序：标记文件 fsync → rename → 父目录 fsync 均完成后才允许隔离主库与替换正式数据库', async () => {
  const SQL = await SQL_PROMISE
  const root = tempRoot()
  try {
    const { dbPath, validBytes } = setupRecoverable(root, SQL)
    const { fsImpl, events, markerPath } = makeFaultFs(dbPath)
    const { result } = captureLogs(() => openDatabaseForPath(SQL, dbPath, { fsImpl }))
    try {
      assert.equal(result.recovery.recovered, true)
      assert.equal(Buffer.compare(fs.readFileSync(dbPath), validBytes), 0)
      assert.equal(fs.existsSync(markerPath), true, '完成后标记保留待 initDatabase 撤销会话后清理')
    } finally {
      result.raw.close()
    }
    assert.deepEqual(collapseWrites(events), [
      'marker-open',
      'marker-write',
      'marker-file-fsync',
      'marker-rename',
      'dir-fsync-1',
      'quarantine-rename',
      'dir-fsync-2',
      'recover-open',
      'recover-write',
      'recover-file-fsync',
      'recover-rename',
      'dir-fsync-3'
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('隔离主库阶段父目录 fsync 失败：中止恢复、回滚隔离并使标记不残留，不替换正式数据库', async () => {
  const SQL = await SQL_PROMISE
  const root = tempRoot()
  try {
    const { dbPath, validBytes, corruptBytes } = setupRecoverable(root, SQL)
    const { fsImpl } = makeFaultFs(dbPath, {
      onDirFsync(call) {
        if (call === 2) throw Object.assign(new Error('simulated quarantine dir fsync EIO'), { code: 'EIO' })
      }
    })
    let thrown = null
    const { logs } = captureLogs(() => {
      try { openDatabaseForPath(SQL, dbPath, { fsImpl }) } catch (error) { thrown = error }
    })
    assert.ok(thrown)
    assert.match(thrown.message, /隔离重命名的父目录 fsync 失败|未替换正式数据库/)
    const text = logs.join('\n')
    assert.match(text, /"result":"quarantine-failed"/)
    assert.ok(text.includes('"quarantineStage":"directory-fsync"'), text)
    assert.equal(Buffer.compare(fs.readFileSync(dbPath), corruptBytes), 0, '正式数据库不得被替换')
    assert.equal(Buffer.compare(fs.readFileSync(`${dbPath}.bak`), validBytes), 0)
    assert.equal(evidenceFiles(root).length, 0, '回滚后不得残留隔离副本')
    assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false)
    assert.equal(tempFiles(root).length, 0)
    assert.equal(getDatabaseRecoveryState().result, 'quarantine-failed')
    assert.equal(getDatabaseRecoveryState().recovered, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('替换正式数据库后父目录 fsync 失败：不得宣称恢复成功，保留标记/证据/备份并拒绝启动', async () => {
  const SQL = await SQL_PROMISE
  const root = tempRoot()
  try {
    const { dbPath, validBytes, corruptBytes } = setupRecoverable(root, SQL)
    const { fsImpl, markerPath } = makeFaultFs(dbPath, {
      onDirFsync(call) {
        if (call === 3) throw Object.assign(new Error('simulated replace dir fsync EIO'), { code: 'EIO' })
      }
    })
    let thrown = null
    const { logs } = captureLogs(() => {
      try { openDatabaseForPath(SQL, dbPath, { fsImpl }) } catch (error) { thrown = error }
    })
    assert.ok(thrown)
    assert.match(thrown.message, /父目录 fsync 失败|重新撤销历史会话/)
    const text = logs.join('\n')
    assert.match(text, /"result":"recovery-replace-durability-failed"/)
    assert.ok(text.includes('"directorySyncStage":"after-database-replace"'), text)
    assert.equal(text.includes('"event":"database_recovered"'), false, '目录持久化未确认时不得记录恢复成功')
    const state = getDatabaseRecoveryState()
    assert.equal(state.recovered, false)
    assert.equal(state.result, 'recovery-replace-durability-failed')
    assert.equal(fs.existsSync(markerPath), true, '必须保留恢复待撤销标记供下次启动撤销会话')
    assert.equal(Buffer.compare(fs.readFileSync(dbPath), validBytes), 0, '正式数据库文件已替换为恢复内容')
    assert.equal(Buffer.compare(fs.readFileSync(`${dbPath}.bak`), validBytes), 0)
    const evidence = evidenceFiles(root)
    assert.equal(evidence.length, 1, '必须保留损坏主库隔离证据')
    assert.equal(Buffer.compare(fs.readFileSync(path.join(root, evidence[0])), corruptBytes), 0)
    assert.equal(tempFiles(root).length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

// ---------------------------------------------------------------------------
// 真实进程场景（E/F/G/I）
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
function absoluteUrl(base, target) {
  return new URL(target, base).toString()
}
function relativeMediaUrl(base, target) {
  const parsed = new URL(target, base)
  return new URL(parsed.pathname + parsed.search, base).toString()
}
`

/** 建库 + 登录 + 写家庭数据 + 上传照片 + 保存含有效会话的数据库快照（退出前备份） */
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
const put = await putFamilyData(base, token, familyId, 'durability_marker', { marker: ${JSON.stringify(FAMILY_MARKER)} })
if (put.status !== 200) throw new Error('put family data failed ' + put.status)
const photo = await uploadPhoto(base, token, 'durability-photo.png')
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

/** 模拟恢复过程中进程崩溃：在指定持久化阶段直接 exit(137)，不打印任何敏感数据 */
function crashDuringRecoveryScript(stage) {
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

/** 崩溃后重启：校验旧 JWT 与旧媒体 URL 均 401、重新登录成功、标记被清理 */
function verifyAfterCrashScript() {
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
const dataRes = loginRes.body?.token
  ? await fetch(base + '/api/data/durability_marker', { headers: jsonHeaders(loginRes.body.token) })
  : { status: null, json: async () => null }
const dataBody = await dataRes.json().catch(() => null)
console.log('__VERIFY__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  loginStatus: loginRes.status,
  familyDataStatus: dataRes.status,
  familyMarkerOk: dataBody?.data?.marker === ${JSON.stringify(FAMILY_MARKER)},
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/**
 * 首次恢复启动：校验旧会话 401、记录恢复后新登录令牌，并检查标记已清理。
 */
function firstRecoveryRunScript() {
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
if (freshToken) {
  fs.writeFileSync(statePath, JSON.stringify({ ...state, freshToken }, null, 2))
}
console.log('__FIRST_RECOVERY__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  loginStatus: loginRes.status,
  freshMeStatus: freshToken ? (await me(base, freshToken)).status : null,
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 首次恢复但注入标记 unlink 失败：第二十三阶段起必须 fail-closed 拒绝启动（不得监听端口） */
function firstRecoveryCleanupFailureScript() {
  return `
import fs from 'node:fs'
import path from 'node:path'
${FETCH_HELPERS}
const markerPath = process.env.DATABASE_PATH + '.recovery-pending'
const origUnlink = fs.unlinkSync
fs.unlinkSync = function (target) {
  if (String(target) === markerPath) {
    throw Object.assign(new Error('simulated marker cleanup failure'), { code: 'EPERM' })
  }
  return origUnlink.apply(this, arguments)
}
const { startServer } = await import(${JSON.stringify(APP_URL)})
try {
  const server = await startServer(0)
  console.log('__UNEXPECTED_LISTEN__' + JSON.stringify({ port: server.address().port }))
  await new Promise(resolve => server.close(resolve))
  process.exitCode = 0
} catch (error) {
  console.log('__CLEANUP_START_FAILED__' + JSON.stringify({ started: false, message: String(error?.message || error) }))
  process.exitCode = 1
}
`
}

/** 正常重启校验：旧令牌/旧媒体持续 401，恢复后新会话保持可用，重新登录可用，不重复恢复/撤销 */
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
const freshMe = state.freshToken ? await me(base, state.freshToken) : { status: null }
const loginRes = await login(base, ${JSON.stringify(ADMIN_PASSWORD)})
console.log('__RESTART__' + JSON.stringify({
  oldMeStatus: oldMe.status,
  oldMediaStatus: oldMedia.status,
  oldMediaReason: oldMediaBody?.reason || null,
  freshTokenMeStatus: freshMe.status,
  loginStatus: loginRes.status,
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
}

/** 正常（健康）启动校验：现有会话保持有效，不得触发恢复流程 */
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
console.log('__HEALTHY__' + JSON.stringify({
  meStatus: meRes.status,
  recoveryResult: dbModule.getDatabaseRecoveryState().result,
  recovered: dbModule.getDatabaseRecoveryState().recovered,
  markerExists: fs.existsSync(process.env.DATABASE_PATH + '.recovery-pending')
}))
await new Promise(resolve => server.close(resolve))
process.exit(0)
`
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

/** 将已建库的基础目录复制为新场景目录并布置“主库损坏 + .bak 为退出前备份” */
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

async function assertCrashRecycled(base, stage) {
  const scenario = cloneCorruptedScenario(base)
  const { root, env, dbPath } = scenario
  try {
    const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
    const crash = runChild(root, crashDuringRecoveryScript(stage), env)
    assert.equal(crash.status, 137, `阶段 ${stage} 应在注入点崩溃退出：\n${crash.out}`)
    assert.equal(crash.out.includes('__NO_CRASH__'), false, `阶段 ${stage} 不得继续完成启动：\n${crash.out}`)
    assert.equal(crash.out.includes('__CRASH_START_ERROR__'), false, `阶段 ${stage} 不得被当作普通启动错误吞掉：\n${crash.out}`)

    const markerPath = `${dbPath}.recovery-pending`
    assert.equal(fs.existsSync(markerPath), true, `阶段 ${stage} 崩溃后必须保留恢复待处理标记`)
    if (stage === 'marker-persisted') {
      assert.equal(evidenceFiles(root).length, 0, '标记持久化后尚未隔离主库')
      assert.equal(fs.statSync(dbPath).isFile(), true)
    } else if (stage === 'quarantine-persisted') {
      assert.equal(evidenceFiles(root).length, 1, '隔离重命名已持久化')
      assert.equal(fs.existsSync(dbPath), false, '替换主库前崩溃时正式库文件位置应为空')
    } else if (stage === 'database-replaced') {
      assert.equal(evidenceFiles(root).length, 1, '隔离证据必须保留')
      assert.equal(fs.existsSync(dbPath), true, '恢复后的正式数据库文件已落位')
      assert.equal(Buffer.compare(fs.readFileSync(dbPath), scenario.backupBytes), 0)
    }
    assert.equal(tempFiles(root).length, 0, '崩溃后不得残留临时文件')

    const verify = runChild(root, verifyAfterCrashScript(), env)
    assert.equal(verify.status, 0, verify.out)
    const result = parseMarker(verify.out, 'VERIFY')
    assert.equal(result.oldMeStatus, 401, `阶段 ${stage} 重启后旧 JWT 必须 401`)
    assert.equal(result.oldMediaStatus, 401, `阶段 ${stage} 重启后旧媒体 URL 必须 401`)
    assert.equal(result.oldMediaReason, 'media-session-revoked')
    assert.equal(result.loginStatus, 200, `阶段 ${stage} 重启后重新登录必须可用`)
    assert.equal(result.familyDataStatus, 200)
    assert.equal(result.familyMarkerOk, true)
    assert.equal(result.markerExists, false, `阶段 ${stage} 重启撤销成功后必须清理标记`)
    assert.match(verify.out, /"event":"recovery_sessions_revoked"/)
    assert.match(verify.out, /"reason":"database-backup-recovery"/)
    if (stage === 'database-replaced') {
      assert.equal(verify.out.includes('"event":"database_recovered"'), false, '替换已完成的场景不应再次恢复')
      assert.match(verify.out, /"trigger":"recovery-pending-marker"/)
    } else {
      assert.match(verify.out, /"trigger":"backup-recovery"/)
    }
    assertNoSecretsInOutput(verify.out, state, `崩溃阶段 ${stage} 重启`)

    const db = await openDbFile(dbPath)
    try {
      const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
      const row = db.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
      assert.ok(row && row.revoked_at, '旧会话必须在磁盘上持久化撤销')
      assert.equal(row.revoke_reason, 'database-backup-recovery')
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('E. 恢复过程中进程崩溃（三个持久化边界）：重启后仍识别标记并撤销旧会话（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    for (const stage of ['marker-persisted', 'quarantine-persisted', 'database-replaced']) {
      await assertCrashRecycled(base, stage)
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('F. 恢复成功后连续重启：旧 JWT 与旧媒体 URL 始终不能重新生效；新会话与重新登录可用（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath } = cloneCorruptedScenario(base)
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const first = runChild(root, firstRecoveryRunScript(), env)
      assert.equal(first.status, 0, first.out)
      const r0 = parseMarker(first.out, 'FIRST_RECOVERY')
      assert.equal(r0.oldMeStatus, 401)
      assert.equal(r0.oldMediaStatus, 401)
      assert.equal(r0.oldMediaReason, 'media-session-revoked')
      assert.equal(r0.loginStatus, 200)
      assert.equal(r0.freshMeStatus, 200)
      assert.equal(r0.markerExists, false)
      assert.match(first.out, /"event":"recovery_sessions_revoked"/)
      assertNoSecretsInOutput(first.out, state, '首次恢复')

      let revokedAtBefore = null
      const dbFirst = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const row = dbFirst.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(row && row.revoked_at)
        assert.equal(row.revoke_reason, 'database-backup-recovery')
        revokedAtBefore = row.revoked_at
      } finally {
        dbFirst.close()
      }

      for (let i = 1; i <= 3; i += 1) {
        const restart = runChild(root, restartVerifyScript(), env)
        assert.equal(restart.status, 0, `第 ${i} 次重启失败：${restart.out}`)
        const rr = parseMarker(restart.out, 'RESTART')
        assert.equal(rr.oldMeStatus, 401, `第 ${i} 次重启后旧 JWT 不得复活`)
        assert.equal(rr.oldMediaStatus, 401, `第 ${i} 次重启后旧媒体 URL 不得复活`)
        assert.equal(rr.oldMediaReason, 'media-session-revoked')
        assert.equal(rr.freshTokenMeStatus, 200, `第 ${i} 次重启后恢复后新会话应保持可用`)
        assert.equal(rr.loginStatus, 200)
        assert.equal(rr.markerExists, false)
        assert.equal(restart.out.includes('"event":"database_recovered"'), false, `第 ${i} 次正常重启不应再次触发 .bak 恢复`)
        assert.equal(restart.out.includes('"event":"recovery_sessions_revoked"'), false, `第 ${i} 次正常重启不应再次撤销会话`)
        assertNoSecretsInOutput(restart.out, state, `第 ${i} 次重启`)
      }

      const dbLast = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const row = dbLast.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(row && row.revoked_at)
        assert.equal(row.revoked_at, revokedAtBefore)
        assert.equal(row.revoke_reason, 'database-backup-recovery')
      } finally {
        dbLast.close()
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('G. 正常数据库启动不误触发恢复流程：现有会话保持有效、不写恢复标记（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const env = makeEnv(base.root)
    const dbPath = path.join(base.root, 'database.sqlite')
    const start = runChild(base.root, healthyStartScript(), env)
    assert.equal(start.status, 0, start.out)
    const result = parseMarker(start.out, 'HEALTHY')
    assert.equal(result.meStatus, 200, '正常启动不得撤销或破坏现有会话')
    assert.equal(result.recovered, false)
    assert.equal(result.recoveryResult, 'not-needed')
    assert.equal(result.markerExists, false)
    for (const forbidden of ['database_recovered', 'recovery_sessions_revoked', 'database_recovery_failed', 'database_recovery_refused']) {
      assert.equal(start.out.includes(`"event":"${forbidden}"`), false, `正常启动不应输出恢复事件 ${forbidden}`)
    }
    assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false)
    assert.equal(evidenceFiles(base.root).length, 0)
    assert.equal(tempFiles(base.root).length, 0)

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

test('I. 标记清除失败：撤销已落盘不回滚但拒绝启动（未监听端口），标记保留；故障解除后重启再次撤销并清理（真实进程）', async () => {
  const base = seedBaseRoot()
  try {
    const { root, env, dbPath } = cloneCorruptedScenario(base)
    const markerPath = `${dbPath}.recovery-pending`
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8'))
      const first = runChild(root, firstRecoveryCleanupFailureScript(), env)
      assert.notEqual(first.status, 0, `标记清理失败必须拒绝启动并非零退出：\n${first.out}`)
      assert.match(first.out, /__CLEANUP_START_FAILED__/)
      const failed = parseMarker(first.out, 'CLEANUP_START_FAILED')
      assert.equal(failed.started, false)
      assert.match(failed.message, /标记未能可靠清除|拒绝启动/)
      assert.equal(first.out.includes('__UNEXPECTED_LISTEN__'), false, '不得监听端口')
      assert.equal(first.out.includes('Server running'), false, '不得输出服务已启动日志')
      assert.equal(first.out.includes('__FIRST_RECOVERY__'), false)
      assert.match(first.out, /"event":"recovery_sessions_revoked"/)
      assert.match(first.out, /"markerCleared":false/)
      assert.equal(first.out.includes('"markerCleared":true'), false, '清理未获确认时不得报告清理成功')
      assert.match(first.out, /"event":"recovery_marker_cleanup_failed"/)
      assert.match(first.out, /"result":"refused-startup"/)
      assert.equal(fs.existsSync(markerPath), true, 'unlink 失败必须保留标记')
      assertNoSecretsInOutput(first.out, state, '标记清理失败启动')

      // 第二十三阶段：撤销结果必须已可靠落盘，不能因标记清理失败被回滚
      const dbAfterFirst = await openDbFile(dbPath)
      try {
        const sidHash = crypto.createHash('sha256').update(state.sid).digest('hex')
        const row = dbAfterFirst.one('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?', [sidHash])
        assert.ok(row && row.revoked_at, '撤销结果必须已持久化到磁盘')
        assert.equal(row.revoke_reason, 'database-backup-recovery')
      } finally {
        dbAfterFirst.close()
      }

      // 故障解除后下一次启动：因标记仍在，会再次撤销所有活动会话并成功清理标记
      const restart = runChild(root, restartVerifyScript(), env)
      assert.equal(restart.status, 0, restart.out)
      const rr = parseMarker(restart.out, 'RESTART')
      assert.equal(rr.oldMeStatus, 401, '后续启动旧 JWT 不得复活')
      assert.equal(rr.oldMediaStatus, 401, '后续启动旧媒体 URL 不得复活')
      assert.equal(rr.oldMediaReason, 'media-session-revoked')
      assert.equal(rr.loginStatus, 200, '重新登录必须可用')
      assert.equal(rr.markerExists, false, '本次成功撤销与清理后标记移除')
      assert.match(restart.out, /"event":"recovery_sessions_revoked"/)
      assert.match(restart.out, /"trigger":"recovery-pending-marker"/)
      assert.match(restart.out, /"markerCleared":true/)
      assertNoSecretsInOutput(restart.out, state, '标记清理失败后的后续启动')

      // 再下一次正常启动：标记已清理，不再重复撤销
      const after = runChild(root, healthyStartScript(), env)
      assert.equal(after.status, 0, after.out)
      assert.equal(after.out.includes('"event":"recovery_sessions_revoked"'), false)
      assert.equal(fs.existsSync(markerPath), false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
