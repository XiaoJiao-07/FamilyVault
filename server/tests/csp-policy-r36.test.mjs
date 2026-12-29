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
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { startRealServer } from '../../tests/helpers/real-server.mjs'
import { buildContentSecurityPolicy, inlineScriptHashes, KNOWN_INLINE_SCRIPT_HASHES, archiveStyleHashes, KNOWN_INLINE_STYLE_HASHES } from '../src/config/csp.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const SOURCE_INDEX = path.join(ROOT, 'client/index.html')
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
  // CI 服务端测试运行于前端构建之前，此时仅 client/index.html 存在；构建后需同时核对 dist 产物
  const htmlFiles = [SOURCE_INDEX, ...(fs.existsSync(DIST_INDEX) ? [DIST_INDEX] : [])]
  const expectedHashes = new Set()
  for (const file of htmlFiles) {
    const hashes = inlineScriptHashes(fs.readFileSync(file, 'utf8'))
    assert.ok(hashes.length >= 1, `${file} 必须包含内联 polyfill 脚本`)
    for (const hash of hashes) expectedHashes.add(hash)
  }
  assert.equal(expectedHashes.size, 1, '源码与构建产物内联脚本 hash 必须完全一致')
  assert.deepEqual([...expectedHashes], KNOWN_INLINE_SCRIPT_HASHES, '内联脚本 hash 必须与授权白名单一致')

  const hasDist = fs.existsSync(DIST_INDEX)
  const urls = hasDist
    ? ['/', '/login', '/heirloom', '/api/health', '/sw.js', '/registerSW.js']
    : ['/', '/api/health']
  for (const url of urls) {
    const res = await fetch(`${srv.base}${url}`)
    const csp = res.headers.get('content-security-policy') || ''
    if (!hasDist && url === '/') {
      // CI 服务端测试先于前端构建：Express 对无产物 SPA 返回严格 404 CSP（default-src 'none'）
      assert.equal(res.status, 404)
      assert.equal(csp, "default-src 'none'")
      continue
    }
    assert.ok(csp.startsWith("default-src 'self'"), `${url} 缺少 CSP default-src self`)
    assert.equal(csp.includes('unsafe-eval'), false, `${url} 不得放行 unsafe-eval`)
    assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false, `${url} 的 script-src 不得放行 unsafe-inline`)
    for (const hash of expectedHashes) {
      assert.ok(csp.includes(hash), `${url} 的 CSP 必须精确包含内联脚本 hash ${hash}`)
    }
  }
  if (hasDist) {
    const rootRes = await fetch(`${srv.base}/`)
    assert.match(rootRes.headers.get('cache-control') || '', /no-cache|no-store/)
  }
})

test('CSP 指令覆盖 Vue/Vite/PWA/媒体/地图/云服务所需来源且无任意脚本 hash', async () => {
  const res = await fetch(`${srv.base}/api/health`)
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
  // 第三十八阶段：高德地图瓦片实际子域为两位零填充 webrd01..04，必须逐个精确放行
  for (const host of ['webrd01', 'webrd02', 'webrd03', 'webrd04']) {
    assert.ok(d.get('img-src').includes(`https://${host}.is.autonavi.com`), `img-src 缺少 ${host}`)
  }
  assert.equal(d.get('img-src').includes('https://webrd1.is.autonavi.com'), false)
  assert.ok(d.get('img-src').includes('https://familyvault.app.workbuddy.host'))
  assert.ok(d.get('connect-src').includes('https://familyvault.app.workbuddy.host'))
  // 第三十八阶段：style-src 移除 unsafe-inline，仅精确放行家族档案静态样式 hash
  assert.equal(csp.includes('style-src') && /style-src[^;]*unsafe-inline/.test(csp), false, 'style-src 不得放行 unsafe-inline')
  assert.deepEqual(d.get('style-src'), ["'self'", ...KNOWN_INLINE_STYLE_HASHES])
  assert.deepEqual(archiveStyleHashes(), KNOWN_INLINE_STYLE_HASHES, '档案样式 hash 必须与白名单一致')
  // 第三十七阶段：来源最小化，移除明文 HTTP 字体与未实际使用的 OAuth/Google Fonts connect-src
  assert.ok(d.get('font-src').includes('https://at.alicdn.com'))
  assert.equal(csp.includes('http://at.alicdn.com'), false, 'CSP 不得放行明文 HTTP 字体来源')
  assert.equal(csp.includes('https://www.workbuddy.cn'), false, 'OAuth 整页导航不需要 connect-src 授权')
  assert.equal(csp.includes('https://fonts.gstatic.com'), false, '应用未引用 Google Fonts')

  const evilHash = `'sha256-${crypto.createHash('sha256').update('window.evil=1', 'utf8').digest('base64')}'`
  assert.equal(csp.includes(evilHash), false, 'CSP 不得包含未授权脚本 hash')
  assert.equal(buildContentSecurityPolicy({ inlineHashes: ["'sha256-test'"] }).includes(evilHash), false)
})

test('第三十七阶段 CSP 最小权限：构建产物不含协议相对/明文 HTTP 字体 URL，脚本规则不放宽', async () => {
  const cssDir = path.join(ROOT, 'client/dist/assets')
  const cssFiles = fs.existsSync(cssDir) ? fs.readdirSync(cssDir).filter(f => f.endsWith('.css')) : []
  if (cssFiles.length > 0) {
    for (const file of cssFiles) {
      const css = fs.readFileSync(path.join(cssDir, file), 'utf8')
      assert.equal(/url\(\/\/at\.alicdn\.com\//i.test(css), false, `${file} 不得保留协议相对 HTTP 字体回退`)
      assert.equal(/http:\/\/at\.alicdn\.com/i.test(css), false, `${file} 不得保留明文 HTTP 字体 URL`)
    }
  }
  const res = await fetch(`${srv.base}/api/health`)
  const csp = res.headers.get('content-security-policy') || ''
  assert.equal(csp.includes('unsafe-eval'), false)
  assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false)
  assert.ok(csp.includes(KNOWN_INLINE_SCRIPT_HASHES[0]), '保留精确 SHA-256 内联脚本授权')
})

test('CSP 生成失败时 fail-closed：无内联 hash 不得回退到 unsafe-inline', () => {
  assert.throws(() => buildContentSecurityPolicy({ inlineHashes: [] }), /无法计算内联脚本 hash/)
  assert.throws(() => buildContentSecurityPolicy({ styleHashes: [] }), /无法计算内联样式 hash/)
  assert.deepEqual(inlineScriptHashes('<script src="/assets/index.js"></script>'), [])
})

test('独立 Staging release 目录（无 client HTML）按精确白名单下发 CSP，磁盘新增脚本不自动放行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-csp-'))
  try {
    const root = path.join(dir, 'release')
    fs.mkdirSync(path.join(root, 'server', 'src'), { recursive: true })
    const csp = buildContentSecurityPolicy({ root })
    assert.equal(csp.includes('unsafe-eval'), false)
    assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false)
    assert.equal(/style-src[^;]*unsafe-inline/.test(csp), false)
    for (const hash of KNOWN_INLINE_SCRIPT_HASHES) assert.ok(csp.includes(hash))
    for (const hash of KNOWN_INLINE_STYLE_HASHES) assert.ok(csp.includes(hash))

    fs.mkdirSync(path.join(root, 'client'), { recursive: true })
    fs.writeFileSync(path.join(root, 'client', 'index.html'), '<script>window.evil=1</script>')
    assert.throws(() => buildContentSecurityPolicy({ root }), /与授权白名单不一致/)

    // 档案源码被注入未授权内联 <style> 时同样 fail-closed，不自动放行
    fs.rmSync(path.join(root, 'client', 'index.html'))
    fs.mkdirSync(path.join(root, 'client', 'src', 'utils'), { recursive: true })
    fs.writeFileSync(path.join(root, 'client', 'src', 'utils', 'archive.js'), 'const html = `<style>body{background:red}</style>`')
    assert.throws(() => buildContentSecurityPolicy({ root }), /内联样式 hash 与授权白名单不一致/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
