// 第十九阶段 P1：管理员初始化凭证安全验收测试
//
// 运行：node --test server/tests/seed-credential-security.test.mjs
//
// 覆盖：
// - 首次初始化成功：显式 ADMIN_PASSWORD / INITIAL_INVITATION_CODE 创建管理员与邀请码，
//   启动输出、错误输出不得包含管理员密码或初始邀请码明文；
// - 缺少 ADMIN_PASSWORD、弱/占位密码、缺少 INITIAL_INVITATION_CODE：拒绝启动且不落盘空库/半初始化库，
//   错误输出不含已提供的密码/邀请码明文；
// - 已有用户数据库（含旧版 fixture）：不要求 ADMIN_PASSWORD/INITIAL_INVITATION_CODE，正常启动升级；
// - 无可用邀请码的已有库：不自动生成/打印不可交付的匿名邀请码。
//
// 所有子进程只使用系统临时目录与随机端口，不触碰生产数据。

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
  resolveInitialAdminCredentials,
  resolveInitialInvitationCode
} from '../src/models/database.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_URL = pathToFileURL(path.join(__dirname, '../src/app.js')).href
const DB_MODULE_URL = pathToFileURL(path.join(__dirname, '../src/models/database.js')).href
const LEGACY_FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'legacy-schema-v1.sql'), 'utf8')

const ADMIN_PASSWORD = 'Seed-Admin-Strong-Passw0rd-2026!'
const INVITE_CODE = 'SEEDINV2026'

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fv-seed-cred-'))
}

function cleanEnv(overrides = {}) {
  const env = { ...process.env }
  for (const key of [
    'NODE_ENV', 'JWT_SECRET', 'MEDIA_SECRET', 'ADMIN_USERNAME', 'ADMIN_PASSWORD',
    'INITIAL_INVITATION_CODE', 'DATABASE_PATH', 'UPLOAD_DIR', 'MEDIA_BACKUP_DIR',
    'PUBLIC_BASE_URL', 'SHARE_CODE', 'TRUST_PROXY', 'CORS_ALLOWED_ORIGINS'
  ]) {
    delete env[key]
  }
  return { ...env, ...overrides }
}

function baseEnv(root, overrides = {}) {
  return cleanEnv({
    NODE_ENV: 'production',
    JWT_SECRET: 'seed-test-jwt-secret-0123456789abcdef',
    MEDIA_SECRET: 'seed-test-media-secret-0123456789abcdef',
    ADMIN_USERNAME: 'admin',
    DATABASE_PATH: path.join(root, 'database.sqlite'),
    UPLOAD_DIR: path.join(root, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(root, 'media-archive'),
    ...overrides
  })
}

function runModule(root, env, script, timeout = 30000) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout
  })
}

function assertNoSecretLeak(output, secrets) {
  for (const secret of secrets) {
    assert.equal(output.includes(secret), false, `输出泄漏了敏感凭证: ${secret.slice(0, 6)}…`)
  }
}

test('凭证解析：缺失/弱/占位密码被拒绝，生产强密码与合法邀请码通过且不修改凭证值', () => {
  assert.throws(() => resolveInitialAdminCredentials({ NODE_ENV: 'production' }), /ADMIN_PASSWORD/)
  assert.throws(() => resolveInitialAdminCredentials({ NODE_ENV: 'production', ADMIN_PASSWORD: 'short' }), /ADMIN_PASSWORD/)
  for (const weak of [
    'replace_with_a_strong_password',
    'please-change-me-in-production',
    'aaaaaaaaaaaaaaaaaaaaaaaa',
    'familyvault-dev-secret-change-me'
  ]) {
    assert.throws(
      () => resolveInitialAdminCredentials({ NODE_ENV: 'production', ADMIN_PASSWORD: weak }),
      /ADMIN_PASSWORD/
    )
  }
  const ok = resolveInitialAdminCredentials({
    NODE_ENV: 'production',
    ADMIN_USERNAME: 'rootadmin',
    ADMIN_PASSWORD: ADMIN_PASSWORD
  })
  assert.equal(ok.adminUsername, 'rootadmin')
  assert.equal(ok.adminPassword, ADMIN_PASSWORD)

  assert.throws(() => resolveInitialInvitationCode({ NODE_ENV: 'production' }), /INITIAL_INVITATION_CODE/)
  assert.throws(() => resolveInitialInvitationCode({ NODE_ENV: 'production', INITIAL_INVITATION_CODE: '*' }), /INITIAL_INVITATION_CODE/)
  assert.equal(
    resolveInitialInvitationCode({ NODE_ENV: 'production', INITIAL_INVITATION_CODE: ' seedinv2026 ' }),
    'SEEDINV2026'
  )
})

test('首次初始化成功：创建管理员与初始邀请码，输出不含密码与邀请码明文', async () => {
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const env = baseEnv(root, { ADMIN_PASSWORD, INITIAL_INVITATION_CODE: INVITE_CODE })
    const script = `
      const { initDatabase } = await import(${JSON.stringify(DB_MODULE_URL)})
      await initDatabase()
      console.log('__SEED_DONE__')
      process.exit(0)
    `
    const res = runModule(root, env, script)
    const output = `${res.stdout}\n${res.stderr}`
    assert.equal(res.status, 0, output)
    assert.ok(output.includes('__SEED_DONE__'))
    assert.ok(output.includes('首次部署已完成'), '非敏感初始化完成标记应保留')
    assertNoSecretLeak(output, [ADMIN_PASSWORD, INVITE_CODE])
    assert.equal(/密\s*码\s*[：:]/.test(output), false, '初始化输出不得打印密码字段')
    assert.equal(/邀请码\s*[：:]/.test(output), false, '初始化输出不得打印邀请码字段')
    assert.ok(fs.existsSync(dbPath))

    const SQL = await initSqlJs()
    const db = new SQL.Database(fs.readFileSync(dbPath))
    try {
      const users = db.exec('SELECT username, password_hash, role FROM users')[0]?.values || []
      assert.equal(users.length, 1)
      assert.equal(users[0][0], 'admin')
      assert.equal(users[0][2], 'admin')
      assert.equal(await bcrypt.compare(ADMIN_PASSWORD, String(users[0][1])), true)
      const codes = db.exec('SELECT code, max_uses, current_uses, is_active FROM invitation_codes')[0]?.values || []
      assert.deepEqual(codes, [[INVITE_CODE, 50, 0, 1]])
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('缺少 ADMIN_PASSWORD：拒绝启动，不创建数据库文件，错误输出给出配置指引且不泄漏邀请码', () => {
  const root = tempRoot()
  try {
    const env = baseEnv(root, { INITIAL_INVITATION_CODE: INVITE_CODE })
    const script = `
      const { startServer } = await import(${JSON.stringify(APP_URL)})
      await startServer(0)
      console.log('__UNEXPECTED_START__')
      process.exit(0)
    `
    const res = runModule(root, env, script)
    const output = `${res.stdout}\n${res.stderr}`
    assert.notEqual(res.status, 0, '缺少 ADMIN_PASSWORD 必须拒绝启动')
    assert.equal(output.includes('__UNEXPECTED_START__'), false)
    assert.match(output, /ADMIN_PASSWORD/, '错误信息应指明需要配置 ADMIN_PASSWORD')
    assert.equal(fs.existsSync(path.join(root, 'database.sqlite')), false, '拒绝启动不得落盘空库或半初始化库')
    assertNoSecretLeak(output, [INVITE_CODE])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('弱/占位 ADMIN_PASSWORD 与缺少邀请码：拒绝启动且错误日志不回显提供的密码/邀请码明文', () => {
  const root = tempRoot()
  try {
    const weakPassword = 'replace_with_a_strong_password'
    const weakEnv = baseEnv(root, { ADMIN_PASSWORD: weakPassword, INITIAL_INVITATION_CODE: INVITE_CODE })
    const script = `
      const { initDatabase } = await import(${JSON.stringify(DB_MODULE_URL)})
      await initDatabase()
      console.log('__UNEXPECTED_INIT__')
      process.exit(0)
    `
    const weak = runModule(root, weakEnv, script)
    const weakOut = `${weak.stdout}\n${weak.stderr}`
    assert.notEqual(weak.status, 0)
    assert.equal(weakOut.includes('__UNEXPECTED_INIT__'), false)
    assert.match(weakOut, /ADMIN_PASSWORD/)
    assertNoSecretLeak(weakOut, [weakPassword, INVITE_CODE])
    assert.equal(fs.existsSync(path.join(root, 'database.sqlite')), false)

    const noInviteEnv = baseEnv(root, { ADMIN_PASSWORD })
    const noInvite = runModule(root, noInviteEnv, script)
    const noInviteOut = `${noInvite.stdout}\n${noInvite.stderr}`
    assert.notEqual(noInvite.status, 0)
    assert.match(noInviteOut, /INITIAL_INVITATION_CODE/)
    assertNoSecretLeak(noInviteOut, [ADMIN_PASSWORD])
    assert.equal(fs.existsSync(path.join(root, 'database.sqlite')), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('已有用户数据库重启（无 ADMIN_PASSWORD/INITIAL_INVITATION_CODE）：正常启动、旧密码可登录、日志无凭证泄漏', () => {
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const firstEnv = baseEnv(root, { ADMIN_PASSWORD, INITIAL_INVITATION_CODE: INVITE_CODE })
    const initScript = `
      const { initDatabase } = await import(${JSON.stringify(DB_MODULE_URL)})
      await initDatabase()
      process.exit(0)
    `
    const first = runModule(root, firstEnv, initScript)
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
    assertNoSecretLeak(`${first.stdout}\n${first.stderr}`, [ADMIN_PASSWORD, INVITE_CODE])

    const restartEnv = baseEnv(root)
    delete restartEnv.ADMIN_PASSWORD
    delete restartEnv.INITIAL_INVITATION_CODE
    const serveScript = `
      const { startServer } = await import(${JSON.stringify(APP_URL)})
      const server = await startServer(0)
      const port = server.address().port
      const res = await fetch('http://127.0.0.1:' + port + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: ${JSON.stringify(ADMIN_PASSWORD)} })
      })
      const body = await res.json()
      console.log('__RESTART_RESULT__' + JSON.stringify({ status: res.status, success: body.success, hasToken: Boolean(body.token) }))
      await new Promise(resolve => server.close(resolve))
      process.exit(0)
    `
    const restart = runModule(root, restartEnv, serveScript)
    const out = `${restart.stdout}\n${restart.stderr}`
    assert.equal(restart.status, 0, out)
    const marker = /__RESTART_RESULT__(\{.*\})/.exec(out)
    assert.ok(marker, out)
    const result = JSON.parse(marker[1])
    assert.equal(result.status, 200)
    assert.equal(result.success, true)
    assert.equal(result.hasToken, true)
    assertNoSecretLeak(out, [ADMIN_PASSWORD, INVITE_CODE])
    assert.ok(fs.existsSync(dbPath))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('旧版数据库 fixture（已有用户）升级启动：无需 ADMIN_PASSWORD/初始邀请码，旧管理员可登录', async () => {
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const SQL = await initSqlJs()
    const legacy = new SQL.Database()
    legacy.run(LEGACY_FIXTURE)
    fs.writeFileSync(dbPath, Buffer.from(legacy.export()))
    legacy.close()

    const env = baseEnv(root)
    const script = `
      const { startServer } = await import(${JSON.stringify(APP_URL)})
      const server = await startServer(0)
      const port = server.address().port
      const res = await fetch('http://127.0.0.1:' + port + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'legacy_admin', password: 'legacy-pass-123' })
      })
      const body = await res.json()
      console.log('__LEGACY_RESULT__' + JSON.stringify({ status: res.status, success: body.success, familyId: body.user?.familyId }))
      await new Promise(resolve => server.close(resolve))
      process.exit(0)
    `
    const res = runModule(root, env, script)
    const out = `${res.stdout}\n${res.stderr}`
    assert.equal(res.status, 0, out)
    const marker = /__LEGACY_RESULT__(\{.*\})/.exec(out)
    assert.ok(marker, out)
    const result = JSON.parse(marker[1])
    assert.equal(result.status, 200)
    assert.equal(result.success, true)
    assert.equal(result.familyId, 1)
    assert.match(out, /首次部署已完成|Database initialized successfully/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('已有用户但无可用邀请码且未配置 INITIAL_INVITATION_CODE：不打印/不生成匿名邀请码，仅给出安全提示', async () => {
  const root = tempRoot()
  try {
    const dbPath = path.join(root, 'database.sqlite')
    const SQL = await initSqlJs()
    const db = new SQL.Database()
    // 使用当前 Schema 建库并写入一个用户（本用例不校验该密码）
    const { SCHEMA_SQL } = await import('../src/models/schema.js')
    db.run(SCHEMA_SQL)
    db.run('PRAGMA user_version = 2')
    db.run(
      "INSERT INTO users (username, display_name, password_hash, role) VALUES ('existing', '已有用户', ?, 'admin')",
      [await bcrypt.hash('existing-pass-123', 4)]
    )
    fs.writeFileSync(dbPath, Buffer.from(db.export()))
    db.close()

    const env = baseEnv(root)
    const script = `
      const { initDatabase } = await import(${JSON.stringify(DB_MODULE_URL)})
      await initDatabase()
      process.exit(0)
    `
    const res = runModule(root, env, script)
    const out = `${res.stdout}\n${res.stderr}`
    assert.equal(res.status, 0, out)
    assert.match(out, /没有可用邀请码/, '应提示管理员登录后生成邀请码')
    assert.equal(/邀请码\s*[：:]\s*[A-Z0-9]{6,}/.test(out), false, '不得在日志打印邀请码值')

    const verify = new SQL.Database(fs.readFileSync(dbPath))
    try {
      const codes = verify.exec('SELECT COUNT(*) FROM invitation_codes')[0]?.values?.[0]?.[0] || 0
      assert.equal(Number(codes), 0, '未配置时不得写入无法交付的匿名邀请码')
    } finally {
      verify.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
