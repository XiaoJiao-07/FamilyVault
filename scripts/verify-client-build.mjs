#!/usr/bin/env node
/**
 * 客户端构建产物验收（第十六阶段：Vite 8 + vite-plugin-pwa 2.0.0 + glob 15 override）
 *
 * 校验 client/dist：
 * - index.html 引用带 hash 的 /assets/index-*.js 与 css，且挂载 #app
 * - assets 目录包含 JS/CSS 构建产物
 * - PWA 产物：sw.js（precacheAndRoute 中包含 index.html 与 assets/ 条目）、workbox-*.js、
 *   registerSW.js、manifest.webmanifest（有效 JSON、start_url、icons）
 * - client/dist 不残留源码或开发态文件
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_DIST = path.resolve(__dirname, '../client/dist')

export function verifyClientDist(distDir = DEFAULT_DIST) {
  const errors = []
  const info = {}
  const mustFile = rel => {
    const p = path.join(distDir, rel)
    if (!fs.existsSync(p)) {
      errors.push(`缺少构建产物 ${rel}`)
      return null
    }
    return p
  }

  const indexPath = mustFile('index.html')
  if (indexPath) {
    const html = fs.readFileSync(indexPath, 'utf8')
    if (!html.includes('<div id="app">')) errors.push('index.html 缺少 #app 挂载点')
    const jsRefs = [...html.matchAll(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/g)].map(m => m[1])
    const cssRefs = [...html.matchAll(/\/assets\/(index-[A-Za-z0-9_-]+\.css)/g)].map(m => m[1])
    if (jsRefs.length === 0) errors.push('index.html 未引用带 hash 的 /assets/index-*.js')
    if (cssRefs.length === 0) errors.push('index.html 未引用带 hash 的 /assets/index-*.css')
    info.html = { jsRefs, cssRefs }
    for (const ref of [...jsRefs, ...cssRefs]) {
      if (!fs.existsSync(path.join(distDir, 'assets', ref))) errors.push(`index.html 引用的产物不存在：assets/${ref}`)
    }
    if (!html.includes('registerSW.js')) errors.push('index.html 缺少 PWA registerSW.js 注入')
    if (/\/src\/|@vite\/client|localhost:5173/.test(html)) errors.push('index.html 残留开发态引用')
  }

  const assetsDir = path.join(distDir, 'assets')
  if (!fs.existsSync(assetsDir)) {
    errors.push('缺少 assets/ 构建目录')
  } else {
    const files = fs.readdirSync(assetsDir)
    const js = files.filter(f => f.endsWith('.js'))
    const css = files.filter(f => f.endsWith('.css'))
    info.assets = { total: files.length, js: js.length, css: css.length }
    if (js.length < 10) errors.push(`assets JS 产物数量异常（${js.length}）`)
    if (css.length < 5) errors.push(`assets CSS 产物数量异常（${css.length}）`)
  }

  const swPath = mustFile('sw.js')
  if (swPath) {
    const sw = fs.readFileSync(swPath, 'utf8')
    if (!sw.includes('precacheAndRoute')) errors.push('sw.js 缺少 Workbox precacheAndRoute')
    const precacheUrls = [...sw.matchAll(/\{url:"([^"]+)"/g)].map(m => m[1])
    info.precacheCount = precacheUrls.length
    if (precacheUrls.length < 30) errors.push(`sw.js precache 条目过少（${precacheUrls.length}）`)
    if (!precacheUrls.includes('index.html')) errors.push('sw.js precache 缺少 index.html')
    if (!precacheUrls.some(u => /^assets\/index-[A-Za-z0-9_-]+\.js$/.test(u))) errors.push('sw.js precache 缺少主 JS 产物')
    if (!precacheUrls.some(u => /^assets\/.+\.css$/.test(u))) errors.push('sw.js precache 缺少 CSS 产物')
    if (!precacheUrls.some(u => /^icons\/.+\.png$/.test(u))) errors.push('sw.js precache 缺少图标资源')
    // 引用的 workbox 运行时文件必须实际存在
    const wbRefs = [...sw.matchAll(/workbox-[a-z0-9]+/g)].map(m => m[0])
    for (const ref of new Set(wbRefs)) {
      if (!fs.existsSync(path.join(distDir, `${ref}.js`))) errors.push(`sw.js 引用的 ${ref}.js 不存在`)
    }
  }

  const manifestPath = mustFile('manifest.webmanifest')
  if (manifestPath) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      if (!manifest.name || !manifest.start_url) errors.push('manifest.webmanifest 缺少 name/start_url')
      if (!Array.isArray(manifest.icons) || manifest.icons.length < 2) errors.push('manifest.webmanifest 图标不足')
      info.manifest = { name: manifest.name, icons: (manifest.icons || []).length }
    } catch (e) {
      errors.push(`manifest.webmanifest 不是有效 JSON：${e.message}`)
    }
  }
  mustFile('registerSW.js')
  mustFile('privacy.html')
  if (fs.existsSync(path.join(distDir, 'service-worker.js'))) errors.push('不应出现旧版 service-worker.js')

  return { ok: errors.length === 0, errors, info }
}

function main() {
  const distArg = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : DEFAULT_DIST
  const result = verifyClientDist(distArg)
  console.log('[verify-client-build] 客户端构建产物校验（Vite 8 + PWA Workbox）')
  console.log(`  dist=${distArg}`)
  if (result.info.html) console.log(`  index.html: js=${result.info.html.jsRefs.join(',')} css=${result.info.html.cssRefs.join(',')}`)
  if (result.info.assets) console.log(`  assets: total=${result.info.assets.total} js=${result.info.assets.js} css=${result.info.assets.css}`)
  if (result.info.manifest) console.log(`  manifest: name=${result.info.manifest.name} icons=${result.info.manifest.icons}`)
  console.log(`  PWA precache entries: ${result.info.precacheCount ?? 0}`)
  for (const e of result.errors) console.log(`  [FAIL] ${e}`)
  console.log(`CLIENT_BUILD_RESULT=${JSON.stringify({ ok: result.ok, errors: result.errors.length, precacheCount: result.info.precacheCount ?? 0 })}`)
  if (!result.ok) process.exit(1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main()
  } catch (err) {
    console.error(`[verify-client-build] 执行失败：${err.message}`)
    process.exit(1)
  }
}
