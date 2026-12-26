// 第六轮安全配置与旧接口下线验收测试
//
// 运行：cd server && node --test tests/security-config.test.mjs
//
// 覆盖：
// - 旧 /api/graph、/api/capsule 已下线（410 Gone，不导入数据库、不执行 SQL）；
// - 生产环境 JWT_SECRET / MEDIA_SECRET 必须显式强密钥，缺失/弱密钥/相同密钥拒绝启动；
// - 开发环境未配置时不回退公开默认值（临时随机 JWT、域分离派生 MEDIA）；
// - dotenv 在模块导入时加载，早于业务模块读取密钥；
// - docker-compose / .env.example 不提供弱密钥默认值；
// - 邀请码/验证码/初始管理员密码使用加密安全随机数，不再使用 FAMILY2026 或 Math.random。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import express from 'express'

import graphRoutes from '../src/routes/graph.js'
import capsuleRoutes from '../src/routes/capsule.js'
import {
  isProductionEnv,
  isWeakSecret,
  getJwtSecret,
  getMediaSecret,
  assertSecurityConfig,
  resetEnvSecretCacheForTests
} from '../src/config/env.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ENV_KEYS = ['NODE_ENV', 'JWT_SECRET', 'MEDIA_SECRET']

function snapshotEnv() {
  const snap = {}
  for (const key of ENV_KEYS) snap[key] = process.env[key]
  return snap
}

function restoreEnv(snap) {
  for (const key of ENV_KEYS) {
    if (snap[key] === undefined) delete process.env[key]
    else process.env[key] = snap[key]
  }
}

function withEnv(values, fn) {
  const snap = snapshotEnv()
  try {
    for (const key of ENV_KEYS) {
      if (values[key] === undefined) delete process.env[key]
      else process.env[key] = values[key]
    }
    return fn()
  } finally {
    restoreEnv(snap)
  }
}

async function withServer(app, fn) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('旧接口下线：/api/graph 与 /api/capsule 任意路径返回 410 Gone，不依赖数据库', async () => {
  for (const file of ['graph.js', 'capsule.js']) {
    const src = fs.readFileSync(path.join(__dirname, '../src/routes', file), 'utf8')
    assert.equal(/getDatabase|database\.js|db\.(prepare|exec|run)|SELECT |INSERT |UPDATE |DELETE FROM/.test(src), false, `${file} 不得访问数据库或执行 SQL`)
    assert.equal(/cron\.schedule|node-cron/.test(src), false, `${file} 不得注册定时任务`)
    assert.ok(src.includes('410'), `${file} 必须返回 410 Gone`)
  }
  const app = express()
  app.use('/api/graph', graphRoutes)
  app.use('/api/capsule', capsuleRoutes)
  await withServer(app, async base => {
    for (const route of ['/api/graph/members', '/api/graph/relationships', '/api/capsule/list', '/api/capsule/1']) {
      const res = await fetch(`${base}${route}`, { method: 'GET' })
      assert.equal(res.status, 410, `${route} 必须返回 410`)
      const body = await res.json()
      assert.equal(body.success, false)
      assert.equal(body.reason, 'legacy-endpoint-disabled')
    }
    const write = await fetch(`${base}/api/graph/members`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(write.status, 410)
  })
})

test('app.js 挂载旧路由以返回 410（而非落到 SPA/404），且客户端不再封装旧 API', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8')
  assert.ok(appSrc.includes("app.use('/api/graph', graphRoutes)"))
  assert.ok(appSrc.includes("app.use('/api/capsule', capsuleRoutes)"))
  const apiSrc = fs.readFileSync(path.join(__dirname, '../../client/src/services/api.js'), 'utf8')
  assert.equal(/export\s+(const|function)\s+graphApi/.test(apiSrc), false)
  assert.equal(/export\s+(const|function)\s+capsuleApi/.test(apiSrc), false)
  assert.equal(/\/api\/graph|\/api\/capsule/.test(apiSrc), false)
})

test('生产环境未配置密钥：JWT_SECRET / MEDIA_SECRET 抛错并拒绝启动，无默认回退', () => {
  withEnv({ NODE_ENV: 'production', JWT_SECRET: undefined, MEDIA_SECRET: undefined }, () => {
    assert.equal(isProductionEnv(), true)
    assert.throws(() => getJwtSecret(), /JWT_SECRET/)
    assert.throws(() => getMediaSecret(), /MEDIA_SECRET/)
    assert.throws(() => assertSecurityConfig(), /JWT_SECRET/)
  })
})

test('生产环境弱密钥/占位值/过短密钥被拒绝（含旧公开默认值）', () => {
  const weakValues = [
    'ci-secret',
    'change-me',
    'please-change-me-in-production',
    'familyvault-dev-secret-change-me',
    'replace_with_openssl_rand_hex_32',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'short'
  ]
  for (const weak of weakValues) {
    assert.equal(isWeakSecret(weak), true, `应识别为弱密钥: ${weak}`)
    withEnv({ NODE_ENV: 'production', JWT_SECRET: weak, MEDIA_SECRET: 'b'.repeat(64) }, () => {
      assert.throws(() => getJwtSecret(), /JWT_SECRET/)
    })
    withEnv({ NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(64), MEDIA_SECRET: weak }, () => {
      assert.throws(() => getMediaSecret(), /MEDIA_SECRET/)
    })
  }
})

test('生产环境 JWT_SECRET 与 MEDIA_SECRET 相同也拒绝启动', () => {
  const shared = 'f1e2d3c4b5a697887766554433221100'.repeat(2)
  withEnv({ NODE_ENV: 'production', JWT_SECRET: shared, MEDIA_SECRET: shared }, () => {
    assert.equal(isWeakSecret(shared), false)
    assert.throws(() => assertSecurityConfig(), /MEDIA_SECRET/)
  })
})

test('生产环境显式强密钥通过启动门禁', () => {
  withEnv({
    NODE_ENV: 'production',
    JWT_SECRET: 'a1b2c3d4e5f60718293a4b5c6d7e8f90'.repeat(2),
    MEDIA_SECRET: '0f9e8d7c6b5a4938271605f4e3d2c1b0'.repeat(2)
  }, () => {
    const result = assertSecurityConfig()
    assert.equal(result.production, true)
    assert.equal(result.jwtSecretConfigured, true)
    assert.equal(result.mediaSecretConfigured, true)
    assert.equal(result.jwtSecretEphemeral, false)
    assert.equal(result.mediaSecretDerived, false)
  })
})

test('开发/测试环境未配置：临时随机 JWT 与域分离派生 MEDIA，不使用公开默认值', () => {
  withEnv({ NODE_ENV: 'development', JWT_SECRET: undefined, MEDIA_SECRET: undefined }, () => {
    resetEnvSecretCacheForTests()
    const first = getJwtSecret()
    assert.match(first, /^[a-f0-9]{64}$/)
    assert.equal(getJwtSecret(), first, '同进程内临时密钥保持稳定')
    const media = getMediaSecret()
    assert.match(media, /^[a-f0-9]{64}$/)
    assert.notEqual(media, first, 'MEDIA 密钥必须与 JWT 密钥分离')
    for (const legacy of ['familyvault-dev-secret-change-me', 'please-change-me-in-production', 'your_jwt_secret_change_this_in_production']) {
      assert.notEqual(first, legacy)
      assert.notEqual(media, legacy)
    }
    const config = assertSecurityConfig()
    assert.equal(config.jwtSecretEphemeral, true)
    assert.equal(config.mediaSecretDerived, true)

    resetEnvSecretCacheForTests()
    assert.notEqual(getJwtSecret(), first, '重置后应生成新的临时密钥')
  })
})

test('dotenv 加载时序：导入 env.js 即读取工作目录 .env，早于任何业务模块读取密钥', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8')
  const envImportAt = appSrc.indexOf("import './config/env.js'")
  const firstRouteImportAt = appSrc.indexOf("from './routes/")
  assert.ok(envImportAt >= 0, 'app.js 必须以前置 import 加载 config/env.js')
  assert.ok(firstRouteImportAt > envImportAt, 'config/env.js 必须早于所有路由模块导入')

  const authSrc = fs.readFileSync(path.join(__dirname, '../src/routes/auth.js'), 'utf8')
  assert.ok(authSrc.includes("from '../config/env.js'"))
  assert.equal(authSrc.includes('familyvault-dev-secret-change-me'), false)
  assert.equal(authSrc.includes('please-change-me-in-production'), false)
  assert.ok(authSrc.includes('getJwtSecret()'))

  // 子进程中验证：只有 .env 文件（无进程环境变量注入），导入 env.js 后可直接读取密钥
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-env-'))
  try {
    const jwt = '4a1f9c2e7b3d8056f1e2a9c4b7d06385c2f5a8e1b4d7c0936f2a5e8c1b4d7f09'
    const media = '9d2b7e4c1a8f3056b7c4e1a8f2d5b0c3e7f4a1d8c2b5e9f06a3d7c0b4e8f1a5d'
    fs.writeFileSync(path.join(dir, '.env'), [
      'NODE_ENV=production',
      `JWT_SECRET=${jwt}`,
      `MEDIA_SECRET=${media}`,
      ''
    ].join('\n'))
    const envModuleUrl = pathToFileURL(path.join(__dirname, '../src/config/env.js')).href
    const script = [
      `import { getJwtSecret, getMediaSecret, isProductionEnv } from ${JSON.stringify(envModuleUrl)}`,
      'console.log(JSON.stringify({ production: isProductionEnv(), jwt: getJwtSecret(), media: getMediaSecret() }))'
    ].join('\n')
    const cleanEnv = { ...process.env }
    delete cleanEnv.NODE_ENV
    delete cleanEnv.JWT_SECRET
    delete cleanEnv.MEDIA_SECRET
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir,
      env: cleanEnv,
      encoding: 'utf8'
    })
    const parsed = JSON.parse(output.trim().split(/\r?\n/).pop())
    assert.equal(parsed.production, true)
    assert.equal(parsed.jwt, jwt)
    assert.equal(parsed.media, media)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('部署配置：docker-compose 生产必填强密钥且无弱默认值；.env.example 占位值会被识别为弱密钥', () => {
  const compose = fs.readFileSync(path.join(__dirname, '../../docker-compose.yml'), 'utf8')
  assert.ok(compose.includes('NODE_ENV=production'))
  assert.ok(compose.includes('JWT_SECRET=${JWT_SECRET:?'))
  assert.ok(compose.includes('MEDIA_SECRET=${MEDIA_SECRET:?'))
  assert.equal(/JWT_SECRET=\$\{JWT_SECRET:-/.test(compose), false, 'JWT_SECRET 不得提供默认值')
  assert.equal(/MEDIA_SECRET=\$\{MEDIA_SECRET:-/.test(compose), false, 'MEDIA_SECRET 不得提供默认值')
  const composeCode = compose.split(/\r?\n/).filter(line => !line.trim().startsWith('#')).join('\n')
  assert.equal(composeCode.includes('please-change-me-in-production'), false)
  assert.equal(composeCode.includes('familyvault-dev-secret-change-me'), false)
  assert.equal(composeCode.includes('FAMILY2026'), false)
  assert.equal(/ADMIN_PASSWORD=\$\{ADMIN_PASSWORD:-[^}\r\n]/.test(compose), false, '管理员密码不得提供固定默认值')

  const example = fs.readFileSync(path.join(__dirname, '../.env.example'), 'utf8')
  const jwtLine = example.split(/\r?\n/).find(line => line.startsWith('JWT_SECRET='))
  const mediaLine = example.split(/\r?\n/).find(line => line.startsWith('MEDIA_SECRET='))
  assert.ok(jwtLine && mediaLine)
  assert.equal(isWeakSecret(jwtLine.slice('JWT_SECRET='.length)), true, '.env.example 占位值必须被生产门禁拒绝')
  assert.equal(isWeakSecret(mediaLine.slice('MEDIA_SECRET='.length)), true)
  assert.equal(example.includes('FAMILY2026'), false)

  const readme = fs.readFileSync(path.join(__dirname, '../../README.md'), 'utf8')
  assert.ok(readme.includes('openssl rand -hex 32'))
})

test('随机数：邀请码使用 crypto 安全随机；初始管理员密码/初始邀请码不得随机生成后打印日志（第十九阶段）', () => {
  const authSrc = fs.readFileSync(path.join(__dirname, '../src/routes/auth.js'), 'utf8')
  const dbSrc = fs.readFileSync(path.join(__dirname, '../src/models/database.js'), 'utf8')
  assert.ok(authSrc.includes('crypto.randomInt'))
  assert.equal(authSrc.includes('Math.random'), false)
  assert.ok(dbSrc.includes('crypto.randomInt'))
  assert.ok(dbSrc.includes('crypto.randomBytes'), '数据库恢复证据文件名等仍需 crypto 随机数')
  assert.equal(dbSrc.includes('Math.random'), false)
  assert.equal(/['"]FAMILY2026['"]/.test(dbSrc), false, '不得把 FAMILY2026 作为固定邀请码')
  // 旧实现：未配置 ADMIN_PASSWORD 时随机生成并 console.log 密码/邀请码；新实现必须显式配置且不得打印凭证
  assert.equal(dbSrc.includes('crypto.randomBytes(12)'), false, '不得保留随机生成管理员密码的旧路径')
  assert.equal(/console\.(log|warn|error)\([^\n]*adminPassword/.test(dbSrc), false, '日志不得输出管理员密码')
  assert.equal(/console\.(log|warn|error)\([^\n]*(inviteCode|\$\{code\}|限制[^\n]*code)/.test(dbSrc), false, '日志不得输出初始邀请码')
  assert.ok(dbSrc.includes('resolveInitialAdminCredentials'), '首次初始化必须走显式凭证校验')
  assert.ok(dbSrc.includes('resolveInitialInvitationCode'), '首次初始化必须走显式初始邀请码校验')
  assert.ok(dbSrc.includes('ADMIN_PASSWORD') && dbSrc.includes('INITIAL_INVITATION_CODE'))
  assert.ok(dbSrc.includes('randomInviteCode'), '家庭邀请码仍使用 crypto 安全随机')
})
