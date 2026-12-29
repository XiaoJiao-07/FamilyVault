// 第十九阶段 P1：数据库 .bak 灾备恢复与故障注入验收测试
//
// 运行：node --test server/tests/database-backup-recovery.test.mjs
//
// 覆盖：
// - 启动校验：独立 SQLite 实例执行 integrity_check + 核心 Schema/列 + user_version 检查；
// - 主库损坏 + 有效 .bak：先保留损坏主库为 .corrupt-* 证据，再临时文件+fsync+原子替换恢复；
// - 主库损坏 + 备份损坏 / 备份缺失：fail-closed 拒绝启动，不创建空库，不覆盖/删除主库与备份；
// - 恢复过程中断（注入 rename 失败）：原主库/备份/证据保留、无临时残留，重试可成功恢复；
// - 恢复后真实进程再次启动：正常加载恢复结果，证据文件与 .bak 不被自动删除；
// - 恢复日志只含时间/来源/结果等安全字段，不包含用户数据、密钥或密码。
//
// 所有数据库均在内存或系统临时目录，不触碰任何生产数据。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import initSqlJs from 'sql.js'
import bcrypt from 'bcryptjs'

import {
  openDatabaseForPath,
  inspectDatabaseBuffer,
  getDatabaseRecoveryState,
  resetDatabaseRecoveryStateForTests
} from '../src/models/database.js'
import { SCHEMA_SQL } from '../src/models/schema.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_URL = pathToFileURL(path.join(__dirname, '../src/app.js')).href
const DB_MODULE_URL = pathToFileURL(path.join(__dirname, '../src/models/database.js')).href
const LEGACY_FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'legacy-schema-v1.sql'), 'utf8')
const USER_MARKER = 'SECRET_USER_DATA_MARKER_2026_DO_NOT_LOG'
const ADMIN_PASSWORD = 'Recovery-Admin-Passw0rd-2026!'

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-db-recovery-'))
}

function makeValidDbBuffer(SQL, { marker = USER_MARKER, userVersion = 2, includeAllTables = true } = {}) {
  const db = new SQL.Database()
  if (includeAllTables) {
    db.run(SCHEMA_SQL)
  } else {
    db.run('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT \'member\')')
  }
  db.run(`PRAGMA user_version = ${userVersion}`)
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'recovery_admin', '恢复管理员', 'x', 'admin')")
  if (includeAllTables) {
    db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, '恢复测试家庭', 'RECOV111', 1)")
    db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
    db.run(
      "INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'recovery_probe', ?, 'v1', 1)",
      [JSON.stringify({ marker })]
    )
  }
  const buffer = Buffer.from(db.export())
  db.close()
  return buffer
}

function corruptBuffer(buffer) {
  const bad = Buffer.from(buffer)
  // 保留大部分 JSON 明文内容，但破坏 SQLite 文件头与页结构，确保校验失败且日志绝不回显内容
  for (let i = 0; i < Math.min(64, bad.length); i += 1) bad[i] = 0xff
  return bad
}

function tempFilesIn(dir) {
  return fs.readdirSync(dir).filter(name => name.includes('.tmp-') || name.includes('.recover.tmp-'))
}

function evidenceFilesIn(dir) {
  return fs.readdirSync(dir).filter(name => name.includes('.corrupt-'))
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

test.beforeEach(() => resetDatabaseRecoveryStateForTests())

test('inspectDatabaseBuffer：有效库通过；空文件、乱码、缺表/缺列、版本过高分别识别且不修改字节', async () => {
  const SQL = await initSqlJs()
  const valid = makeValidDbBuffer(SQL)
  const validCopy = Buffer.from(valid)
  const ok = inspectDatabaseBuffer(SQL, valid)
  assert.equal(ok.ok, true)
  assert.equal(ok.schemaVersion, 2)
  assert.equal(Buffer.compare(valid, validCopy), 0, '校验不得修改输入字节')

  assert.equal(inspectDatabaseBuffer(SQL, Buffer.alloc(0)).reason, 'empty-file')
  assert.equal(inspectDatabaseBuffer(SQL, Buffer.from('definitely not a sqlite database file')).ok, false)
  assert.equal(inspectDatabaseBuffer(SQL, corruptBuffer(valid)).ok, false)

  const incomplete = makeValidDbBuffer(SQL, { includeAllTables: false })
  const incompleteResult = inspectDatabaseBuffer(SQL, incomplete)
  assert.equal(incompleteResult.ok, false)
  assert.equal(incompleteResult.reason, 'schema-incomplete')
  assert.match(incompleteResult.detail, /missing-table/)

  const tooNew = makeValidDbBuffer(SQL, { userVersion: 99 })
  const tooNewResult = inspectDatabaseBuffer(SQL, tooNew)
  assert.equal(tooNewResult.ok, false)
  assert.equal(tooNewResult.reason, 'schema-version-unsupported')
  assert.equal(tooNewResult.recoveryAllowed, false)

  const legacy = new SQL.Database()
  legacy.run(LEGACY_FIXTURE)
  const legacyBuffer = Buffer.from(legacy.export())
  legacy.close()
  const legacyResult = inspectDatabaseBuffer(SQL, legacyBuffer)
  assert.equal(legacyResult.ok, true, '旧版 v1 fixture 核心表齐全应允许启动升级')
  assert.equal(legacyResult.schemaVersion, 0)
})

test('主库损坏 + 有效 .bak：保留损坏主库证据、原子恢复并记录时间/来源/结果，日志不含用户数据', async () => {
  const SQL = await initSqlJs()
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const validBytes = makeValidDbBuffer(SQL, { marker: USER_MARKER })
    const corruptBytes = corruptBuffer(validBytes)
    fs.writeFileSync(dbPath, corruptBytes)
    fs.writeFileSync(bakPath, validBytes)

    const { result, text } = captureLogs(() => openDatabaseForPath(SQL, dbPath, {
      now: () => new Date('2026-12-21T12:00:00.000Z')
    }))
    try {
      assert.equal(result.recovery.recovered, true)
      assert.equal(result.recovery.result, 'recovered')
      assert.equal(result.recovery.source, 'backup')
      assert.equal(result.recovery.at, '2026-12-21T12:00:00.000Z')
      assert.equal(result.recovery.backupSchemaVersion, 2)
      assert.ok(result.recovery.quarantineFile)

      const query = result.raw.exec("SELECT value FROM family_data WHERE data_key = 'recovery_probe'")[0].values[0][0]
      assert.equal(JSON.parse(query).marker, USER_MARKER)

      // 恢复后正式文件与 .bak 内容一致；.bak 未被修改/删除
      assert.equal(Buffer.compare(fs.readFileSync(dbPath), validBytes), 0)
      assert.equal(Buffer.compare(fs.readFileSync(bakPath), validBytes), 0, '.bak 内容必须保留不变')

      // 损坏主库作为证据被完整保留且字节不变
      const evidencePath = path.join(root, result.recovery.quarantineFile)
      assert.equal(fs.existsSync(evidencePath), true, '必须保留损坏主库证据')
      assert.equal(Buffer.compare(fs.readFileSync(evidencePath), corruptBytes), 0)
      assert.equal(tempFilesIn(root).length, 0, '恢复成功后不得残留临时文件')

      // 状态与日志：记录恢复事件但不包含任何用户数据/密码
      const state = getDatabaseRecoveryState()
      assert.equal(state.recovered, true)
      assert.equal(state.quarantineFile, result.recovery.quarantineFile)
      assert.match(text, /"event":"database_recovered"/)
      assert.equal(text.includes(USER_MARKER), false, '恢复日志不得包含用户数据')
      assert.equal(text.includes('recovery_admin'), false, '恢复日志不得包含用户名')
    } finally {
      result.raw.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('主库损坏 + 旧版 v1 .bak：独立实例校验通过核心 Schema 后允许恢复', async () => {
  const SQL = await initSqlJs()
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const legacy = new SQL.Database()
    legacy.run(LEGACY_FIXTURE)
    const legacyBytes = Buffer.from(legacy.export())
    legacy.close()
    fs.writeFileSync(dbPath, Buffer.from('broken-main-database'))
    fs.writeFileSync(bakPath, legacyBytes)

    const { result } = captureLogs(() => openDatabaseForPath(SQL, dbPath))
    try {
      assert.equal(result.recovery.recovered, true)
      assert.equal(result.recovery.backupSchemaVersion, 0)
      const users = result.raw.exec('SELECT username FROM users ORDER BY id')[0].values.map(row => row[0])
      assert.deepEqual(users, ['legacy_admin', 'legacy_member'])
      assert.equal(Buffer.compare(fs.readFileSync(bakPath), legacyBytes), 0)
      assert.equal(evidenceFilesIn(root).length, 1)
    } finally {
      result.raw.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('主库与备份都损坏：fail-closed 拒绝启动，不创建空库，不覆盖/删除任何文件，错误与日志不含用户数据', async () => {
  const SQL = await initSqlJs()
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const validBytes = makeValidDbBuffer(SQL)
    const corruptMain = corruptBuffer(validBytes)
    const corruptBak = Buffer.concat([Buffer.from('corrupt backup '), validBytes.subarray(100)])
    fs.writeFileSync(dbPath, corruptMain)
    fs.writeFileSync(bakPath, corruptBak)

    let thrown = null
    const { logs } = captureLogs(() => {
      try {
        openDatabaseForPath(SQL, dbPath)
      } catch (error) {
        thrown = error
      }
    })
    assert.ok(thrown, '主库与备份均无效时必须抛错拒绝启动')
    assert.match(thrown.message, /fail-closed|拒绝启动/)
    assert.equal(thrown.message.includes(USER_MARKER), false)
    assert.equal(logs.join('\n').includes(USER_MARKER), false)
    assert.match(logs.join('\n'), /"event":"database_recovery_refused"/)
    assert.match(logs.join('\n'), /"result":"refused"/)

    assert.equal(Buffer.compare(fs.readFileSync(dbPath), corruptMain), 0, '主库字节必须保持不变')
    assert.equal(Buffer.compare(fs.readFileSync(bakPath), corruptBak), 0, '.bak 字节必须保持不变')
    assert.equal(evidenceFilesIn(root).length, 0, '备份未通过校验前不得移动/隔离主库')
    assert.equal(tempFilesIn(root).length, 0)
    assert.deepEqual(fs.readdirSync(root).sort(), ['database.sqlite', 'database.sqlite.bak'])

    const state = getDatabaseRecoveryState()
    assert.equal(state.recovered, false)
    assert.equal(state.result, 'refused')
    assert.equal(state.source, 'none')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('主库损坏且备份缺失、主库结构不完整：分别 fail-closed 或从有效备份恢复，不创建空数据库冒充成功', async () => {
  const SQL = await initSqlJs()
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const corrupt = corruptBuffer(makeValidDbBuffer(SQL))
    fs.writeFileSync(dbPath, corrupt)
    assert.throws(() => captureLogs(() => openDatabaseForPath(SQL, dbPath)).result, /fail-closed|拒绝启动/)
    assert.equal(Buffer.compare(fs.readFileSync(dbPath), corrupt), 0)
    assert.equal(fs.existsSync(`${dbPath}.bak`), false, '不得凭空创建 .bak')
    assert.equal(evidenceFilesIn(root).length, 0)
    resetDatabaseRecoveryStateForTests()

    // 主库是结构不完整的 SQLite（仅 users 表）：备份有效时应恢复并保留该故障文件作为证据
    const incomplete = makeValidDbBuffer(SQL, { includeAllTables: false })
    const validBackup = makeValidDbBuffer(SQL)
    fs.writeFileSync(dbPath, incomplete)
    fs.writeFileSync(`${dbPath}.bak`, validBackup)
    const { result } = captureLogs(() => openDatabaseForPath(SQL, dbPath))
    try {
      assert.equal(result.recovery.recovered, true)
      assert.equal(result.recovery.mainStatus, 'schema-incomplete')
      assert.equal(Buffer.compare(fs.readFileSync(dbPath), validBackup), 0)
      const evidence = fs.readdirSync(root).find(name => name.includes('.corrupt-'))
      assert.ok(evidence)
      assert.equal(Buffer.compare(fs.readFileSync(path.join(root, evidence)), incomplete), 0)
    } finally {
      result.raw.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('主库 Schema 版本高于当前支持：拒绝降级启动且不自动回退到较旧备份，原文件保持不变', async () => {
  const SQL = await initSqlJs()
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const tooNew = makeValidDbBuffer(SQL, { userVersion: 99 })
    const olderBackup = makeValidDbBuffer(SQL, { userVersion: 2, marker: 'OLDER_BACKUP_MARKER' })
    fs.writeFileSync(dbPath, tooNew)
    fs.writeFileSync(bakPath, olderBackup)

    let thrown = null
    const { logs, text } = captureLogs(() => {
      try {
        openDatabaseForPath(SQL, dbPath)
      } catch (error) {
        thrown = error
      }
    })
    assert.ok(thrown)
    assert.match(thrown.message, /Schema 版本高于当前代码支持版本|拒绝降级启动/)
    assert.equal(text.includes(USER_MARKER), false)
    assert.equal(Buffer.compare(fs.readFileSync(dbPath), tooNew), 0, '高版本主库不得被覆盖')
    assert.equal(Buffer.compare(fs.readFileSync(bakPath), olderBackup), 0, '较旧备份不得被用于自动回退')
    assert.equal(evidenceFilesIn(root).length, 0)
    assert.match(logs.join('\n'), /refused-incompatible/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('恢复过程中断（rename 失败）：主库/备份/证据保留、无临时残留、状态记录中断，重试后恢复成功', async () => {
  const SQL = await initSqlJs()
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const validBytes = makeValidDbBuffer(SQL)
    const corruptBytes = corruptBuffer(validBytes)
    fs.writeFileSync(dbPath, corruptBytes)
    fs.writeFileSync(bakPath, validBytes)

    const failingFs = {
      ...fs,
      renameSync(src, dest) {
        if (String(src).includes('.recover.tmp-') && String(dest) === dbPath) {
          throw new Error('simulated crash before atomic recovery rename')
        }
        return fs.renameSync(src, dest)
      }
    }
    let thrown = null
    const { logs } = captureLogs(() => {
      try {
        openDatabaseForPath(SQL, dbPath, { fsImpl: failingFs })
      } catch (error) {
        thrown = error
      }
    })
    assert.ok(thrown)
    assert.match(thrown.message, /恢复中断/)
    assert.match(logs.join('\n'), /"result":"recovery-interrupted"/)
    assert.equal(logs.join('\n').includes(USER_MARKER), false)

    assert.equal(Buffer.compare(fs.readFileSync(dbPath), corruptBytes), 0, '中断后损坏主库应回到原位供取证/重试')
    assert.equal(Buffer.compare(fs.readFileSync(bakPath), validBytes), 0, '中断后 .bak 必须保持不变')
    assert.equal(tempFilesIn(root).length, 0, '中断后不得残留恢复临时文件')
    assert.equal(evidenceFilesIn(root).length, 0, '回滚成功后不得残留隔离副本')
    assert.equal(getDatabaseRecoveryState().result, 'recovery-interrupted')
    assert.equal(getDatabaseRecoveryState().recovered, false)

    // 故障解除后重试：正常恢复并保留损坏主库证据
    const retry = captureLogs(() => openDatabaseForPath(SQL, dbPath))
    try {
      assert.equal(retry.result.recovery.recovered, true)
      assert.equal(Buffer.compare(fs.readFileSync(dbPath), validBytes), 0)
      assert.equal(evidenceFilesIn(root).length, 1)
      const value = retry.result.raw.exec("SELECT value FROM family_data WHERE data_key = 'recovery_probe'")[0].values[0][0]
      assert.equal(JSON.parse(value).marker, USER_MARKER)
    } finally {
      retry.result.raw.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('全新部署（主库与备份均不存在）：创建新内存库；主库缺失但存在有效 .bak 时从备份恢复', async () => {
  const SQL = await initSqlJs()
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const fresh = openDatabaseForPath(SQL, dbPath)
    try {
      assert.equal(fresh.recovery.result, 'fresh')
      assert.equal(fresh.recovery.recovered, false)
      assert.equal(fresh.raw.exec('SELECT COUNT(*) FROM sqlite_master')[0].values[0][0], 0)
      assert.equal(fs.existsSync(dbPath), false, '打开全新库不写盘（由 initDatabase 落盘）')
    } finally {
      fresh.raw.close()
    }

    const validBytes = makeValidDbBuffer(SQL, { marker: 'MISSING_MAIN_BACKUP' })
    fs.writeFileSync(`${dbPath}.bak`, validBytes)
    const recovered = captureLogs(() => openDatabaseForPath(SQL, dbPath))
    try {
      assert.equal(recovered.result.recovery.recovered, true)
      assert.equal(recovered.result.recovery.mainStatus, 'missing')
      assert.equal(Buffer.compare(fs.readFileSync(dbPath), validBytes), 0)
      assert.equal(fs.existsSync(`${dbPath}.bak`), true)
      assert.equal(evidenceFilesIn(root).length, 0)
    } finally {
      recovered.result.raw.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})

test('真实服务进程：损坏主库启动自动从 .bak 恢复并可读写，再次启动正常加载且保留证据与备份', async () => {
  const SQL = await initSqlJs()
  const root = tempRoot()
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 4)
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const bakPath = `${dbPath}.bak`
    const validDb = makeValidDbBuffer(SQL, { marker: USER_MARKER })
    // 用真实 bcrypt 哈希替换用户密码，便于真实登录验证
    const seed = new SQL.Database(validDb)
    seed.run('UPDATE users SET password_hash = ? WHERE username = ?', [passwordHash, 'recovery_admin'])
    const validBytes = Buffer.from(seed.export())
    seed.close()
    const corruptBytes = corruptBuffer(validBytes)
    fs.writeFileSync(dbPath, corruptBytes)
    fs.writeFileSync(bakPath, validBytes)

    const env = {
      ...process.env,
      NODE_ENV: 'production',
      JWT_SECRET: 'recovery-jwt-secret-0123456789abcdef',
      MEDIA_SECRET: 'recovery-media-secret-0123456789abcdef',
      DATABASE_PATH: dbPath,
      UPLOAD_DIR: path.join(root, 'uploads'),
      MEDIA_BACKUP_DIR: path.join(root, 'media-archive')
    }
    for (const key of ['ADMIN_PASSWORD', 'INITIAL_INVITATION_CODE']) delete env[key]

    const serveScript = `
      const { startServer } = await import(${JSON.stringify(APP_URL)})
      const { getDatabaseRecoveryState } = await import(${JSON.stringify(DB_MODULE_URL)})
      const server = await startServer(0)
      const port = server.address().port
      const login = await fetch('http://127.0.0.1:' + port + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'recovery_admin', password: ${JSON.stringify(ADMIN_PASSWORD)} })
      })
      const loginBody = await login.json()
      const data = await fetch('http://127.0.0.1:' + port + '/api/data/recovery_probe', {
        headers: { Authorization: 'Bearer ' + loginBody.token, 'X-Auth-Token': loginBody.token }
      })
      const dataBody = await data.json()
      const expectedMarker = ${JSON.stringify(USER_MARKER)}
      console.log('__RECOVERY_START__' + JSON.stringify({ loginStatus: login.status, dataStatus: data.status, markerOk: dataBody?.data?.marker === expectedMarker, recovery: getDatabaseRecoveryState() }))
      await new Promise(resolve => server.close(resolve))
      process.exit(0)
    `
    const run = () => spawnSync(process.execPath, ['--input-type=module', '-e', serveScript], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 30000
    })

    // 第一次启动：主库损坏 → 从 .bak 自动恢复
    const first = run()
    const firstOut = `${first.stdout}\n${first.stderr}`
    assert.equal(first.status, 0, firstOut)
    const firstMarker = /__RECOVERY_START__(\{.*\})/.exec(firstOut)
    assert.ok(firstMarker, firstOut)
    const firstResult = JSON.parse(firstMarker[1])
    assert.equal(firstResult.loginStatus, 200)
    assert.equal(firstResult.dataStatus, 200)
    assert.equal(firstResult.markerOk, true)
    assert.equal(firstResult.recovery.recovered, true)
    assert.equal(firstResult.recovery.result, 'recovered')
    assert.ok(firstResult.recovery.quarantineFile)
    assert.equal(firstOut.includes(USER_MARKER), false, '启动/恢复日志不得输出用户数据内容')
    assert.equal(firstOut.includes(ADMIN_PASSWORD), false)

    const evidence = evidenceFilesIn(root)
    assert.equal(evidence.length, 1)
    assert.equal(Buffer.compare(fs.readFileSync(path.join(root, evidence[0])), corruptBytes), 0, '损坏主库证据必须保留')
    // 启动流程会在恢复后的库上执行 Schema 校验/落盘（.bak 轮换），因此断言主库可读且数据完整、备份未被删除
    const SQLCheck = await initSqlJs()
    const restoredCheck = new SQLCheck.Database(fs.readFileSync(dbPath))
    try {
      const restoredValue = restoredCheck.exec("SELECT value FROM family_data WHERE data_key = 'recovery_probe'")[0].values[0][0]
      assert.equal(JSON.parse(restoredValue).marker, USER_MARKER)
    } finally {
      restoredCheck.close()
    }
    assert.equal(fs.existsSync(bakPath), true, '.bak 不得被自动删除')
    assert.equal(tempFilesIn(root).length, 0)

    // 第二次启动：直接加载恢复后的主库，不重复恢复，证据与 .bak 均不被自动删除
    const second = run()
    const secondOut = `${second.stdout}\n${second.stderr}`
    assert.equal(second.status, 0, secondOut)
    const secondMarker = /__RECOVERY_START__(\{.*\})/.exec(secondOut)
    assert.ok(secondMarker, secondOut)
    const secondResult = JSON.parse(secondMarker[1])
    assert.equal(secondResult.loginStatus, 200)
    assert.equal(secondResult.dataStatus, 200)
    assert.equal(secondResult.markerOk, true)
    assert.equal(secondResult.recovery.recovered, false, '恢复后再次启动不应重复恢复')
    assert.equal(secondResult.recovery.result, 'not-needed')
    assert.equal(secondOut.includes(USER_MARKER), false)
    assert.equal(fs.existsSync(path.join(root, evidence[0])), true, '证据文件不得被自动删除')
    assert.equal(fs.existsSync(bakPath), true, '旧备份不得被自动删除')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    resetDatabaseRecoveryStateForTests()
  }
})
