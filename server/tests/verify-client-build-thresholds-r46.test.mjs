// 第四十六阶段（P3-6）：verify-client-build 阈值由源码/产物清单派生（非硬编码）
//
// 运行：node --test server/tests/verify-client-build-thresholds-r46.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { deriveClientBuildThresholds, listPrecacheCandidates, verifyClientDist } from '../../scripts/verify-client-build.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')

function makeSynthetic({ sourcePages = 2, cssPages = 1 } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r46-verify-build-'))
  const src = path.join(base, 'src')
  const dist = path.join(base, 'dist')
  fs.mkdirSync(path.join(src, 'router'), { recursive: true })
  fs.mkdirSync(path.join(src, 'pages'), { recursive: true })
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true })
  fs.mkdirSync(path.join(dist, 'icons'), { recursive: true })
  const pages = []
  for (let i = 0; i < sourcePages; i += 1) pages.push(`Page${String.fromCharCode(65 + i)}`)
  const imports = pages.map(p => `    component: () => import('@/pages/${p}.vue')`).join(',\n')
  fs.writeFileSync(path.join(src, 'router', 'index.js'), `const routes = [\n  {\n${imports}\n  }\n]\n`)
  pages.forEach((p, i) => {
    fs.writeFileSync(path.join(src, 'pages', `${p}.vue`), i < cssPages ? '<template><div /></template>\n<style scoped>.a{color:red}</style>\n' : '<template><div /></template>\n')
  })

  // 构建产物：入口 + 每页一个 JS chunk；CSS 取带样式页面数
  fs.writeFileSync(path.join(dist, 'assets', 'index-AAA111.js'), 'console.log(1)')
  fs.writeFileSync(path.join(dist, 'assets', 'index-BBB222.css'), 'body{}')
  pages.forEach((p, i) => fs.writeFileSync(path.join(dist, 'assets', `${p}-chunk${i}.js`), 'export default {}'))
  for (let i = 1; i < cssPages; i += 1) fs.writeFileSync(path.join(dist, 'assets', `page-style-${i}.css`), '.b{}')
  fs.writeFileSync(path.join(dist, 'icons', 'icon-192.png'), 'png')
  fs.writeFileSync(path.join(dist, 'registerSW.js'), 'register')
  fs.writeFileSync(path.join(dist, 'privacy.html'), '<html>privacy</html>')
  fs.writeFileSync(path.join(dist, 'workbox-abc123.js'), '// workbox runtime')
  fs.writeFileSync(path.join(dist, 'manifest.webmanifest'), JSON.stringify({ name: 'Synthetic', start_url: './', icons: [{ src: 'icons/icon-192.png' }, { src: 'icons/icon-192.png' }] }))
  fs.writeFileSync(path.join(dist, 'index.html'), '<html><div id="app"></div><script src="/assets/index-AAA111.js"></script><link rel="stylesheet" href="/assets/index-BBB222.css"><script src="/registerSW.js"></script></html>')

  const precache = listPrecacheCandidates(dist)
  const sw = `self.addEventListener('install', e => { precacheAndRoute([${precache.map(u => `{url:"${u}"}`).join(',')}]) }); importScripts("workbox-abc123.js");`
  fs.writeFileSync(path.join(dist, 'sw.js'), sw)
  return { base, src, dist, pages, precache }
}

test('P3-6：阈值由路由动态页面与带样式页面派生；无硬编码 JS>=10 / CSS>=5 / precache>=30', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/verify-client-build.mjs'), 'utf8')
  assert.doesNotMatch(src, /js\.length < 10/, '不得保留硬编码 JS>=10')
  assert.doesNotMatch(src, /css\.length < 5/, '不得保留硬编码 CSS>=5')
  assert.doesNotMatch(src, /precacheUrls\.length < 30/, '不得保留硬编码 precache>=30')
  assert.match(src, /deriveClientBuildThresholds/, '阈值必须由源码派生')

  const fx = makeSynthetic({ sourcePages: 3, cssPages: 2 })
  try {
    const th = deriveClientBuildThresholds({ sourceDir: fx.src })
    assert.equal(th.source.pages, 3)
    assert.equal(th.source.pagesWithStyle, 2)
    assert.equal(th.minJsAssets, 4, 'minJs = 动态页面数 + 1 入口')
    assert.equal(th.minCssAssets, 2, 'minCss = 带样式页面数')
    const ok = verifyClientDist(fx.dist, { sourceDir: fx.src })
    assert.equal(ok.ok, true, JSON.stringify(ok.errors))
    assert.equal(ok.info.thresholds.minJsAssets, 4)
    assert.equal(ok.info.precacheCandidates, fx.precache.length)
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true })
  }
})

test('P3-6：产物缺失/未 precache/来源不可派生时 fail-closed', () => {
  // 1. JS 产物低于派生下限（删除一个页面 chunk）
  {
    const fx = makeSynthetic({ sourcePages: 2, cssPages: 1 })
    try {
      fs.rmSync(path.join(fx.dist, 'assets', 'PageA-chunk0.js'))
      const r = verifyClientDist(fx.dist, { sourceDir: fx.src })
      assert.equal(r.ok, false)
      assert.ok(r.errors.some(e => /低于由源码派生的下限/.test(e)), JSON.stringify(r.errors))
    } finally {
      fs.rmSync(fx.base, { recursive: true, force: true })
    }
  }
  // 2. sw.js precache 漏掉某个实际产物
  {
    const fx = makeSynthetic({ sourcePages: 2, cssPages: 1 })
    try {
      const swPath = path.join(fx.dist, 'sw.js')
      const sw = fs.readFileSync(swPath, 'utf8').replace('{url:"assets/PageB-chunk1.js"},', '')
      fs.writeFileSync(swPath, sw)
      const r = verifyClientDist(fx.dist, { sourceDir: fx.src })
      assert.equal(r.ok, false)
      assert.ok(r.errors.some(e => /precache 未覆盖全部构建产物/.test(e) && e.includes('assets/PageB-chunk1.js')), JSON.stringify(r.errors))
    } finally {
      fs.rmSync(fx.base, { recursive: true, force: true })
    }
  }
  // 3. sw.js precache 引用不存在的产物
  {
    const fx = makeSynthetic({ sourcePages: 2, cssPages: 1 })
    try {
      const swPath = path.join(fx.dist, 'sw.js')
      fs.writeFileSync(swPath, fs.readFileSync(swPath, 'utf8').replace('{url:"index.html"}', '{url:"index.html"},{url:"assets/ghost.js"}'))
      const r = verifyClientDist(fx.dist, { sourceDir: fx.src })
      assert.equal(r.ok, false)
      assert.ok(r.errors.some(e => /引用了不存在的产物/.test(e) && e.includes('assets/ghost.js')), JSON.stringify(r.errors))
    } finally {
      fs.rmSync(fx.base, { recursive: true, force: true })
    }
  }
  // 4. 来源不可派生（缺少 router）→ fail-closed，报错而非跳过阈值校验
  {
    const fx = makeSynthetic({ sourcePages: 2, cssPages: 1 })
    try {
      fs.rmSync(path.join(fx.src, 'router', 'index.js'))
      const r = verifyClientDist(fx.dist, { sourceDir: fx.src })
      assert.equal(r.ok, false)
      assert.ok(r.errors.some(e => /无法派生构建校验阈值/.test(e)), JSON.stringify(r.errors))
    } finally {
      fs.rmSync(fx.base, { recursive: true, force: true })
    }
  }
})

test('P3-6：真实仓库源码可派生阈值（页面数 > 0），CLI 对缺失目录失败退出', () => {
  const th = deriveClientBuildThresholds()
  assert.ok(th.source.pages >= 10, `真实仓库应解析到至少 10 个动态页面（实际 ${th.source.pages}）`)
  assert.equal(th.minJsAssets, th.source.pages + 1)
  assert.ok(th.minCssAssets >= 1)
  const missing = path.join(os.tmpdir(), `fv-r46-no-such-dist-${Date.now()}`)
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts/verify-client-build.mjs'), missing], { encoding: 'utf8', timeout: 30000, windowsHide: true })
  assert.notEqual(res.status, 0, '不存在的 dist 必须失败退出')
  assert.match(res.stdout, /CLIENT_BUILD_RESULT=\{"ok":false/)
})
