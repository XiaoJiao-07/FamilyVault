// 第九阶段任务 3：进程重启恢复验收
//
// 运行：cd server && node --test tests/release-restart-recovery.test.mjs
//
// 覆盖：
// - 真实服务进程 1：启动、登录、PUT 成功落盘 v1，然后停止进程；
// - 独立进程对同一数据库文件执行写盘失败（ENOSPC）：API 契约级返回 503 且回滚，文件保持 v1；
// - 真实服务进程 2（重启）：重新加载磁盘数据库，读取到的是 v1（无失败写入的半完成值），
//   随后新的 PUT v2 成功并可读回；
// - .bak 与正式数据库文件均可被新 SQL 连接正常打开，确认崩溃/重启后无损坏与内存/磁盘不一致。
//
// 所有读写仅在系统临时目录与随机端口，不触碰生产数据与生产媒体。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import initSqlJs from 'sql.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_URL = pathToFileURL(path.join(__dirname, '../src/app.js')).href
const DB_MODULE_URL = pathToFileURL(path.join(__dirname, '../src/models/database.js')).href
const SERVICE_URL = pathToFileURL(path.join(__dirname, '../src/services/familyData.js')).href

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-release-restart-'))
}

function serverEnv(root) {
  return {
    ...process.env,
    NODE_ENV: 'production',
    JWT_SECRET: 'restart-jwt-secret-0123456789abcdef',
    MEDIA_SECRET: 'restart-media-secret-0123456789abcdef',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'restart-password-123',
    INITIAL_INVITATION_CODE: 'RSTINV01',
    DATABASE_PATH: path.join(root, 'database.sqlite'),
    UPLOAD_DIR: path.join(root, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(root, 'media-archive')
  }
}

function startServerProcess(root) {
  const script = `
    const { startServer } = await import(${JSON.stringify(APP_URL)})
    const server = await startServer(0)
    process.stdout.write('\\n__FV_READY__' + JSON.stringify({ port: server.address().port }) + '\\n')
    const stop = () => { try { server.close(() => process.exit(0)) } catch { process.exit(0) }; setTimeout(() => process.exit(0), 500).unref?.() }
    process.on('SIGTERM', stop)
    process.on('SIGINT', stop)
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: serverEnv(root),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  let err = ''
  child.stdout.on('data', chunk => { out += chunk.toString('utf8') })
  child.stderr.on('data', chunk => { err += chunk.toString('utf8') })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server start timeout\nstdout:\n${out}\nstderr:\n${err}`)), 20000)
    const check = () => {
      const m = /__FV_READY__(\{.*\})/.exec(out)
      if (m) {
        clearTimeout(timer)
        resolve(JSON.parse(m[1]))
      }
    }
    child.stdout.on('data', check)
    child.on('exit', code => {
      clearTimeout(timer)
      reject(new Error(`server exited before ready code=${code}\nstdout:\n${out}\nstderr:\n${err}`))
    })
  })
  const exited = new Promise(resolve => child.on('exit', () => resolve()))
  return { child, ready, exited, logs: () => ({ out, err }) }
}

async function stopServerProcess(proc) {
  proc.child.kill('SIGTERM')
  await Promise.race([
    proc.exited,
    new Promise(resolve => setTimeout(resolve, 3000))
  ])
  if (proc.child.exitCode == null) {
    proc.child.kill('SIGKILL')
    await Promise.race([proc.exited, new Promise(resolve => setTimeout(resolve, 2000))])
  }
}

async function api(base, pathname, { token, method = 'GET', body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  })
  let json = null
  try { json = await res.json() } catch { /* ignore */ }
  return { status: res.status, json }
}

async function readProbeFromFile(dbFile) {
  const SQL = await initSqlJs()
  const db = new SQL.Database(fs.readFileSync(dbFile))
  try {
    const result = db.exec("SELECT value, version FROM family_data WHERE data_key = 'restart_probe'")
    if (!result.length || !result[0].values.length) return null
    return { value: JSON.parse(result[0].values[0][0]), version: result[0].values[0][1] }
  } finally {
    db.close()
  }
}

test('真实服务进程重启：写盘失败已回滚不落盘，重启后只看到上次成功提交并继续正常写入', async () => {
  const root = tempRoot()
  let proc1 = null
  let proc2 = null
  try {
    // ---------- 进程 1：写入 v1（真实服务 + 真实磁盘） ----------
    proc1 = startServerProcess(root)
    const { port: port1 } = await proc1.ready
    const base1 = `http://127.0.0.1:${port1}`
    const login1 = await api(base1, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'restart-password-123' }
    })
    assert.equal(login1.status, 200, JSON.stringify(login1.json))
    const token1 = login1.json.token
    const familyId = login1.json.user.familyId
    assert.ok(familyId > 0)

    const put1 = await api(base1, '/api/data/restart_probe', {
      token: token1,
      method: 'PUT',
      body: { value: { step: 'v1' }, baseVersion: null, expectedFamilyId: familyId }
    })
    assert.equal(put1.status, 200, JSON.stringify(put1.json))
    assert.equal(put1.json.success, true)
    const versionV1 = put1.json.version
    assert.ok(versionV1)

    const get1 = await api(base1, '/api/data/restart_probe', { token: token1 })
    assert.equal(get1.status, 200)
    assert.deepEqual(get1.json.data, { step: 'v1' })

    await stopServerProcess(proc1)
    proc1 = null

    // ---------- 独立进程：尝试 v2 但落盘失败（磁盘写入 ENOSPC），必须返回失败并回滚 ----------
    const dbFile = path.join(root, 'database.sqlite')
    const failScript = `
      import fs from 'node:fs'
      const { getDatabase, saveSnapshotToFile } = await import(${JSON.stringify(DB_MODULE_URL)})
      const { writeFamilyDataPersisted } = await import(${JSON.stringify(SERVICE_URL)})
      const db = await getDatabase()
      const membership = db.exec("SELECT family_id, user_id FROM family_memberships ORDER BY id LIMIT 1")[0].values[0]
      const row = db.exec("SELECT version FROM family_data WHERE data_key = 'restart_probe'")[0].values[0]
      const failingFs = {
        ...fs,
        writeSync() {
          throw Object.assign(new Error('ENOSPC: simulated disk full in child process'), { code: 'ENOSPC' })
        }
      }
      const result = writeFamilyDataPersisted(db, {
        familyId: Number(membership[0]),
        userId: Number(membership[1]),
        key: 'restart_probe',
        body: { value: { step: 'v2-failed' }, baseVersion: row[0], expectedFamilyId: Number(membership[0]) }
      }, {
        save(handle) {
          saveSnapshotToFile(handle.captureSnapshot(), ${JSON.stringify(dbFile)}, { fsImpl: failingFs })
        }
      })
      process.stdout.write('__FV_RESULT__' + JSON.stringify({ status: result.status, body: result.body }) + '\\n')
    `
    const failedChild = spawnSync(process.execPath, ['--input-type=module', '-e', failScript], {
      env: serverEnv(root),
      encoding: 'utf8',
      timeout: 30000
    })
    assert.equal(failedChild.status, 0, `failed-write child exit=${failedChild.status}\nstdout:\n${failedChild.stdout}\nstderr:\n${failedChild.stderr}`)
    const m = /__FV_RESULT__(\{.*\})/.exec(failedChild.stdout)
    assert.ok(m, `missing result marker\nstdout:\n${failedChild.stdout}`)
    const failedResult = JSON.parse(m[1])
    assert.equal(failedResult.status, 503)
    assert.equal(failedResult.body.success, false)
    assert.equal(failedResult.body.reason, 'persistence-failed')
    assert.equal(failedResult.body.restored, true)

    // 磁盘仍是 v1，failed v2 未落盘
    const diskAfterFailure = await readProbeFromFile(dbFile)
    assert.deepEqual(diskAfterFailure, { value: { step: 'v1' }, version: versionV1 })

    // ---------- 进程 2：重启后从磁盘恢复，只能看到 v1，并继续写入 v2 ----------
    proc2 = startServerProcess(root)
    const { port: port2 } = await proc2.ready
    const base2 = `http://127.0.0.1:${port2}`
    const login2 = await api(base2, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'restart-password-123' }
    })
    assert.equal(login2.status, 200, JSON.stringify(login2.json))
    const token2 = login2.json.token
    assert.equal(login2.json.user.familyId, familyId, '重启后家庭归属/账号仍一致')

    const get2 = await api(base2, '/api/data/restart_probe', { token: token2 })
    assert.equal(get2.status, 200)
    assert.deepEqual(get2.json.data, { step: 'v1' }, '重启后不得看到失败写入的半完成值')
    assert.equal(get2.json.version, versionV1)

    const put2 = await api(base2, '/api/data/restart_probe', {
      token: token2,
      method: 'PUT',
      body: { value: { step: 'v2' }, baseVersion: versionV1, expectedFamilyId: familyId }
    })
    assert.equal(put2.status, 200, JSON.stringify(put2.json))
    assert.equal(put2.json.success, true)
    const versionV2 = put2.json.version
    assert.notEqual(versionV2, versionV1)

    const get3 = await api(base2, '/api/data/restart_probe', { token: token2 })
    assert.deepEqual(get3.json.data, { step: 'v2' })
    assert.equal(get3.json.version, versionV2)

    await stopServerProcess(proc2)
    proc2 = null

    // 重启后落盘的数据与磁盘一致；.bak 也必须是可打开的完整 SQLite
    assert.deepEqual(await readProbeFromFile(dbFile), { value: { step: 'v2' }, version: versionV2 })
    assert.ok(fs.existsSync(`${dbFile}.bak`), '原子保存应保留 .bak 备份')
    const bakProbe = await readProbeFromFile(`${dbFile}.bak`)
    assert.ok(bakProbe, '.bak 应可被新 SQL 连接正常打开并含有上一有效数据')
    assert.deepEqual(bakProbe.value, { step: 'v1' })
    assert.deepEqual(fs.readdirSync(root).filter(name => name.includes('.tmp-')), [], '重启后不得残留临时文件')
  } finally {
    if (proc1) await stopServerProcess(proc1)
    if (proc2) await stopServerProcess(proc2)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
