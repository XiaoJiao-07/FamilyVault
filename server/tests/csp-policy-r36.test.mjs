// 第三十六阶段：CSP 响应头、精确 hash 与静态资源兼容性（真实 HTTP）
//
// 覆盖：
// 1. index.html / SPA fallback / 静态资源 / API 响应均携带 CSP，且不含 unsafe-eval 与脚本 unsafe-inline；
// 2. script-src 精确包含构建产物内联 polyfill 脚本的 SHA-256 hash，且不包含任意脚本 hash；
// 3. 必要指令（default-src/script-src/style-src/img-src/connect-src/font-src/object-src/base-uri/
//    frame-ancestors/form-action/worker-src/manifest-src）齐全，PWA 与签名媒体来源被显式放行。

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { startRealServer } from '../../tests/helpers/real-server.mjs'
import { buildContentSecurityPolicy, inlineScriptHashes } from '../src/config/csp.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const DIST_INDEX = path.join(ROOT, 'client/dist/index.html')

let srv = null
before(async () => { srv = await startRealServer() })
after(async () => { if (srv) await srv.close() })

function directivesOf(csp) {
  return new Map(csp.split(';').map(part => {
    const [name, ...values] = part.trim().split(/\s+/)
    return [name, values]
  }))
}

test('首页、SPA fallback、静态资源与 API 响应均下发 CSP 且不退化 unsafe-eval', async () => {
  assert.ok(fs.existsSync(DIST_INDEX), '构建产物 client/dist/index.html 必须存在')
  const html = fs.readFileSync(DIST_INDEX, 'utf8')
  const expectedHashes = inlineScriptHashes(html)
  assert.ok(expectedHashes.length >= 1, '构建产物必须包含内联 polyfill 脚本')

  for (const url of ['/', '/login', '/heirloom', '/api/health', '/sw.js', '/registerSW.js']) {
    const res = await fetch(`${srv.base}${url}`)
    const csp = res.headers.get('content-security-policy') || ''
    assert.ok(csp.startsWith("default-src 'self'"), `${url} 缺少 CSP default-src self`)
    assert.equal(csp.includes('unsafe-eval'), false, `${url} 不得放行 unsafe-eval`)
    assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false, `${url} 的 script-src 不得放行 unsafe-inline`)
    for (const hash of expectedHashes) {
      assert.ok(csp.includes(hash), `${url} 的 CSP 必须精确包含内联脚本 hash ${hash}`)
    }
  }
  const rootRes = await fetch(`${srv.base}/`)
  assert.match(rootRes.headers.get('cache-control') || '', /no-cache|no-store/)
})

test('CSP 指令覆盖 Vue/Vite/PWA/媒体/地图/云服务所需来源且无任意脚本 hash', async () => {
  const res = await fetch(`${srv.base}/`)
  const csp = res.headers.get('content-security-policy') || ''
  const d = directivesOf(csp)
  for (const name of [
    'default-src', 'script-src', 'style-src', 'img-src', 'connect-src', 'font-src',
    'media-src', 'worker-src', 'child-src', 'manifest-src', 'object-src',
    'base-uri', 'frame-ancestors', 'form-action'
  ]) {
    assert.ok(d.has(name), `缺少 CSP 指令 ${name}`)
  }
  assert.deepEqual(d.get('object-src'), ["'none'"])
  assert.deepEqual(d.get('frame-ancestors'), ["'none'"])
  assert.deepEqual(d.get('base-uri'), ["'self'"])
  assert.deepEqual(d.get('form-action'), ["'self'"])
  assert.ok(d.get('script-src').some(v => v.startsWith("'sha256-")))
  assert.ok(d.get('img-src').includes('data:') && d.get('img-src').includes('blob:'))
  assert.ok(d.get('img-src').includes('https://webrd1.is.autonavi.com'))
  assert.ok(d.get('img-src').includes('https://familyvault.app.workbuddy.host'))
  assert.ok(d.get('connect-src').includes('https://familyvault.app.workbuddy.host'))
  assert.ok(d.get('connect-src').includes('https://www.workbuddy.cn'))
  assert.ok(d.get('font-src').includes('http://at.alicdn.com'))

  const evilHash = `'sha256-${crypto.createHash('sha256').update('window.evil=1', 'utf8').digest('base64')}'`
  assert.equal(csp.includes(evilHash), false, 'CSP 不得包含未授权脚本 hash')
  assert.equal(buildContentSecurityPolicy({ inlineHashes: ["'sha256-test'"] }).includes(evilHash), false)
})

test('CSP 生成失败时 fail-closed：无内联 hash 不得回退到 unsafe-inline', () => {
  assert.throws(() => buildContentSecurityPolicy({ inlineHashes: [] }), /无法计算内联脚本 hash/)
  assert.deepEqual(inlineScriptHashes('<script src="/assets/index.js"></script>'), [])
})
