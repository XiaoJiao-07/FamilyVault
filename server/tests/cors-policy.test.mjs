// 第十九阶段 P2：CORS 来源白名单与移动端/预检访问验收测试
//
// 运行：node --test server/tests/cors-policy.test.mjs
//
// 覆盖：
// - 生产默认仅允许最小移动端可信来源（https://localhost / capacitor://localhost），
//   明文 http://localhost 与本地开发来源仅开发环境显式配置可用；
// - CORS_ALLOWED_ORIGINS 显式追加跨域来源（规范化去重），拒绝通配符 *、非法 URL、带路径/凭据的来源；
// - PUBLIC_BASE_URL 经严格校验后其 origin 自动允许，非法配置直接报错；
// - 合法来源 GET/POST 回显精确 Origin；非法来源不回显任何 CORS 响应头；无 Origin（curl/同源/服务端）正常访问；
// - 预检请求（OPTIONS）：白名单来源 204 + Allow-Origin/Methods/Headers/Max-Age；非法来源无 CORS 头且不返回 204；
// - 移动端 Capacitor 来源预检与访问正常；生产配置不依赖通配；
// - 源码回归：app.js 不再直接 `cors()` 默认通配，并显式配置 trust proxy。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import cors from 'cors'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_MOBILE_ORIGINS,
  DEV_ORIGINS,
  parseOriginList,
  resolveCorsPolicy,
  buildCorsOptions
} from '../src/config/httpPolicy.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_SRC = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8')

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

test('来源解析：规范化去重；拒绝通配符、非法协议、带路径/查询/凭据的来源', () => {
  assert.deepEqual(
    parseOriginList('https://app.example.com, https://app.example.com/, http://localhost:8080'),
    ['https://app.example.com', 'http://localhost:8080']
  )
  assert.deepEqual(parseOriginList(''), [])
  for (const bad of [
    '*',
    'https://*.example.com',
    'not-a-url',
    'ftp://example.com',
    'https://app.example.com/path',
    'https://app.example.com/?x=1',
    'https://user:pass@app.example.com',
    'javascript:alert(1)',
    'null'
  ]) {
    assert.throws(() => parseOriginList(bad), /CORS_ALLOWED_ORIGINS|非法来源|通配符|仅支持|凭据|只包含|不得包含/, `应拒绝 ${bad}`)
  }
})

test('策略解析：生产仅最小移动端来源；开发额外允许本地来源；配置来源与 PUBLIC_BASE_URL 严格生效', () => {
  const prod = resolveCorsPolicy({ NODE_ENV: 'production' })
  assert.equal(prod.production, true)
  assert.deepEqual([...prod.allowedOrigins].sort(), [...DEFAULT_MOBILE_ORIGINS].sort())
  assert.equal(prod.allowedOrigins.includes('http://localhost'), false, '生产不得默认信任明文 http://localhost')
  for (const devOrigin of DEV_ORIGINS) {
    assert.equal(prod.allowedOrigins.includes(devOrigin), false, `生产默认不得允许开发来源 ${devOrigin}`)
  }

  const dev = resolveCorsPolicy({ NODE_ENV: 'development' })
  assert.equal(dev.production, false)
  for (const origin of [...DEFAULT_MOBILE_ORIGINS, ...DEV_ORIGINS]) {
    assert.equal(dev.allowedOrigins.includes(origin), true, `开发环境应允许 ${origin}`)
  }

  const configured = resolveCorsPolicy({
    NODE_ENV: 'production',
    CORS_ALLOWED_ORIGINS: 'https://app.example.com,https://admin.example.com/',
    PUBLIC_BASE_URL: 'https://vault.example.com'
  })
  assert.ok(configured.allowedOrigins.includes('https://app.example.com'))
  assert.ok(configured.allowedOrigins.includes('https://admin.example.com'))
  assert.ok(configured.allowedOrigins.includes('https://vault.example.com'))
  assert.equal(configured.allowedOrigins.includes('https://evil.example'), false)

  assert.throws(() => resolveCorsPolicy({ NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: '*' }), /通配符/)
  for (const bad of [
    'https://vault.example.com/share?x=1',
    'https://vault.example.com/#frag',
    'https://user:pass@vault.example.com',
    'https://*.example.com',
    'ftp://vault.example.com',
    'http://localhost',
    'https://bad..example.com',
    'not-a-url'
  ]) {
    assert.throws(
      () => resolveCorsPolicy({ NODE_ENV: 'production', PUBLIC_BASE_URL: bad }),
      /PUBLIC_BASE_URL/,
      `生产 PUBLIC_BASE_URL=${bad} 必须明确报错`
    )
  }
})

test('CORS 中间件：合法来源回显精确 Origin、非法来源不回显头、无 Origin 请求正常、POST 携带响应头', async () => {
  const env = {
    NODE_ENV: 'production',
    CORS_ALLOWED_ORIGINS: 'https://app.example.com',
    PUBLIC_BASE_URL: 'https://vault.example.com'
  }
  const corsApp = express()
  corsApp.use(express.json())
  corsApp.use(cors(buildCorsOptions(env)))
  corsApp.get('/api/health', (req, res) => res.json({ status: 'ok' }))
  corsApp.post('/api/echo', (req, res) => res.json({ ok: true, body: req.body }))

  await withServer(corsApp, async base => {
    const allowed = await fetch(`${base}/api/health`, { headers: { Origin: 'https://app.example.com' } })
    assert.equal(allowed.status, 200)
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example.com')
    assert.match(allowed.headers.get('vary') || '', /Origin/i)
    assert.equal(allowed.headers.get('access-control-allow-credentials'), null, '不启用跨域凭证')

    const publicBase = await fetch(`${base}/api/health`, { headers: { Origin: 'https://vault.example.com' } })
    assert.equal(publicBase.headers.get('access-control-allow-origin'), 'https://vault.example.com')

    const post = await fetch(`${base}/api/echo`, {
      method: 'POST',
      headers: { Origin: 'https://app.example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' })
    })
    assert.equal(post.status, 200)
    assert.equal(post.headers.get('access-control-allow-origin'), 'https://app.example.com')
    assert.deepEqual(await post.json(), { ok: true, body: { hello: 'world' } })

    const evil = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } })
    assert.equal(evil.status, 200, '非浏览器强制同源策略由浏览器执行；服务端不返回 CORS 许可头')
    assert.equal(evil.headers.get('access-control-allow-origin'), null)
    assert.equal(evil.headers.get('access-control-allow-credentials'), null)

    const noOrigin = await fetch(`${base}/api/health`)
    assert.equal(noOrigin.status, 200)
    assert.equal(noOrigin.headers.get('access-control-allow-origin'), null, '无 Origin 请求不得被赋予通配许可')
  })
})

test('预检请求：白名单/移动端来源 204 且返回方法头与允许头；非法来源不返回 204 且无 CORS 头', async () => {
  const { createApp } = await import('../src/app.js')
  const app = createApp({
    env: {
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.example.com'
    }
  })
  await withServer(app, async base => {
    // 白名单来源预检
    const preflight = await fetch(`${base}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.example.com',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization,x-auth-token'
      }
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://app.example.com')
    assert.match(preflight.headers.get('access-control-allow-methods') || '', /POST/)
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /Authorization/i)
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /Content-Type/i)
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /X-Auth-Token/i)
    assert.equal(preflight.headers.get('access-control-max-age'), '600')

    // 生产可信移动端来源预检（默认白名单）
    for (const mobileOrigin of ['https://localhost', 'capacitor://localhost']) {
      const mobilePreflight = await fetch(`${base}/api/auth/login`, {
        method: 'OPTIONS',
        headers: {
          Origin: mobileOrigin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type,authorization'
        }
      })
      assert.equal(mobilePreflight.status, 204, `${mobileOrigin} 预检应通过`)
      assert.equal(mobilePreflight.headers.get('access-control-allow-origin'), mobileOrigin)
      assert.match(mobilePreflight.headers.get('access-control-allow-methods') || '', /POST/)
    }

    // 生产环境明文 http://localhost 不得获得 CORS 回显
    const httpLocalPreflight = await fetch(`${base}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization'
      }
    })
    assert.equal(httpLocalPreflight.headers.get('access-control-allow-origin'), null)
    assert.notEqual(httpLocalPreflight.status, 204)

    // 非法来源预检
    const badPreflight = await fetch(`${base}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization'
      }
    })
    assert.notEqual(badPreflight.status, 204)
    assert.equal(badPreflight.headers.get('access-control-allow-origin'), null)
    assert.equal(badPreflight.headers.get('access-control-allow-methods'), null)

    // 开发来源在默认生产策略下不被允许
    const devPreflight = await fetch(`${base}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST'
      }
    })
    assert.equal(devPreflight.headers.get('access-control-allow-origin'), null)

    // 同源实际 GET 正常返回（无 CORS 头也能工作）
    const health = await fetch(`${base}/api/health`, { headers: { Origin: 'http://127.0.0.1' } })
    assert.equal(health.status, 200)
  })
})

test('开发环境 CORS 策略：本地 Vite 前端来源在预检与请求中被允许', async () => {
  const app = express()
  app.use(buildCorsMiddlewareForTest({ NODE_ENV: 'development' }))
  app.post('/api/echo', (req, res) => res.json({ ok: true }))
  await withServer(app, async base => {
    const preflight = await fetch(`${base}/api/echo`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization'
      }
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173')
    const res = await fetch(`${base}/api/echo`, {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
      body: '{}'
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:5173')
  })
})

test('源码回归：app.js 不再使用 cors() 默认通配，显式配置 trust proxy 与来源白名单', () => {
  assert.equal(/app\.use\(cors\(\)\)/.test(APP_SRC), false, '不得保留 cors() 默认通配')
  assert.ok(APP_SRC.includes('buildCorsOptions(env'))
  assert.ok(APP_SRC.includes('resolveTrustProxy(env.TRUST_PROXY)'))
  assert.ok(APP_SRC.includes("app.set('trust proxy'"))
  assert.ok(APP_SRC.includes('app.use(cors('))
})

function buildCorsMiddlewareForTest(env) {
  return cors(buildCorsOptions(env))
}
