#!/usr/bin/env node
/**
 * 客户端构建产物验收（第十六阶段：Vite 8 + vite-plugin-pwa 2.0.0 + glob 15 override）
 *
 * 校验 client/dist：
 * - index.html 引用带 hash 的 /assets/index-*.js 与 css，且挂载 #app
 * - assets 目录包含 JS/CSS 构建产物（数量下限由 client/src 路由与页面源码派生，见 deriveClientBuildThresholds）
 * - PWA 产物：sw.js（precacheAndRoute 覆盖全部可预缓存构建产物）、workbox-*.js、
 *   registerSW.js、manifest.webmanifest（有效 JSON、start_url、icons）
 * - client/dist 不残留源码或开发态文件
 *
 * 第三十四/四十六阶段（P3-6）：移除硬编码阈值（JS>=10、CSS>=5、precache>=30），
 * 改为从构建输入（路由动态导入的页面清单、页面 <style> 数量）与构建产物清单派生下限：
 * - JS 产物数 >= 动态页面数 + 1（入口 chunk + 每个按路由分割的页面）；
 * - CSS 产物数 >= 带样式的页面数；
 * - sw.js precache 必须覆盖 dist 中所有匹配 Workbox globPatterns 的产物（sw.js 与 workbox 运行时自身除外）。
 * 派生来源缺失/不可解析时 fail-closed（报错而非跳过校验）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_DIST = path.resolve(__dirname, '../client/dist')
const DEFAULT_CLIENT_SRC = path.resolve(__dirname, '../client/src')
// 与 client/vite.config.* 的 workbox.globPatterns 保持一致：['**\/*.{js,css,html,ico,png,svg,woff,woff2}']
const PRECACHE_GLOB_EXT = /\.(js|css|html|ico|png|svg|woff|woff2)$/i
const WORKBOX_RUNTIME_RE = /^workbox-[a-z0-9]+\.js$/i
const SERVICE_WORKER_FILE = 'sw.js'

function listFilesRecursive(dir, rel = '') {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...listFilesRecursive(path.join(dir, entry.name), next))
    else out.push(next)
  }
  return out
}

/** 从 client/src 派生构建校验下限；无法派生时抛错（调用方 fail-closed） */
export function deriveClientBuildThresholds({ sourceDir = DEFAULT_CLIENT_SRC } = {}) {
  const routerPath = path.join(sourceDir, 'router', 'index.js')
  if (!fs.existsSync(routerPath)) {
    throw new Error(`无法派生构建校验阈值：缺少路由文件 ${routerPath}`)
  }
  const router = fs.readFileSync(routerPath, 'utf8')
  const pageNames = [...router.matchAll(/import\(\s*['"]@\/pages\/([A-Za-z0-9_]+)\.vue['"]\s*\)/g)].map(m => m[1])
  const uniquePages = [...new Set(pageNames)]
  if (uniquePages.length === 0) {
    throw new Error('无法派生构建校验阈值：路由中未解析到任何动态页面导入（@/pages/*.vue）')
  }
  const pagesDir = path.join(sourceDir, 'pages')
  const pagesWithStyle = uniquePages.filter(name => {
    const file = path.join(pagesDir, `${name}.vue`)
    if (!fs.existsSync(file)) {
      throw new Error(`无法派生构建校验阈值：路由引用的页面不存在 ${file}`)
    }
    return /<style[\s>]/i.test(fs.readFileSync(file, 'utf8'))
  }).length
  return {
    source: { router: 'router/index.js', pages: uniquePages.length, pagesWithStyle },
    minJsAssets: uniquePages.length + 1,
    minCssAssets: pagesWithStyle,
    requirePrecacheCoverage: true
  }
}

/** dist 中应被 Workbox precache 覆盖的文件（与 globPatterns 对齐；排除 service worker 自身与 workbox 运行时） */
export function listPrecacheCandidates(distDir) {
  return listFilesRecursive(distDir)
    .filter(rel => PRECACHE_GLOB_EXT.test(rel) && rel !== SERVICE_WORKER_FILE && !(rel.indexOf('/') === -1 && WORKBOX_RUNTIME_RE.test(rel)))
    .sort()
}

export function verifyClientDist(distDir = DEFAULT_DIST, { sourceDir = DEFAULT_CLIENT_SRC } = {}) {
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

  let thresholds = null
  try {
    thresholds = deriveClientBuildThresholds({ sourceDir })
    info.thresholds = thresholds
  } catch (error) {
    errors.push(error.message)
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
    if (thresholds) {
      if (js.length < thresholds.minJsAssets) {
        errors.push(`assets JS 产物数量低于由源码派生的下限（实际 ${js.length} < 派生下限 ${thresholds.minJsAssets} = 动态页面 ${thresholds.source.pages} + 1 入口）`)
      }
      if (css.length < thresholds.minCssAssets) {
        errors.push(`assets CSS 产物数量低于由源码派生的下限（实际 ${css.length} < 派生下限 ${thresholds.minCssAssets} = 带样式页面 ${thresholds.source.pagesWithStyle}）`)
      }
    }
  }

  const swPath = mustFile('sw.js')
  if (swPath) {
    const sw = fs.readFileSync(swPath, 'utf8')
    if (!sw.includes('precacheAndRoute')) errors.push('sw.js 缺少 Workbox precacheAndRoute')
    const precacheUrls = [...sw.matchAll(/\{url:"([^"]+)"/g)].map(m => m[1])
    info.precacheCount = precacheUrls.length
    if (thresholds && thresholds.requirePrecacheCoverage) {
      const candidates = listPrecacheCandidates(distDir)
      info.precacheCandidates = candidates.length
      if (candidates.length === 0) {
        errors.push('未发现任何可预缓存构建产物（无法验证 precache 覆盖）')
      }
      const missing = candidates.filter(rel => !precacheUrls.includes(rel))
      if (missing.length > 0) {
        const head = missing.slice(0, 5).join(', ')
        errors.push(`sw.js precache 未覆盖全部构建产物（缺失 ${missing.length}/${candidates.length} 项）：${head}${missing.length > 5 ? ' …' : ''}`)
      }
      const unknown = precacheUrls.filter(u => !candidates.includes(u))
      if (unknown.length > 0) {
        const head = unknown.slice(0, 5).join(', ')
        errors.push(`sw.js precache 引用了不存在的产物（${unknown.length} 项）：${head}${unknown.length > 5 ? ' …' : ''}`)
      }
    }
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
  console.log('[verify-client-build] 客户端构建产物校验（Vite 8 + PWA Workbox，阈值由源码/产物清单派生）')
  console.log(`  dist=${distArg}`)
  if (result.info.thresholds) {
    console.log(`  派生下限: source=${JSON.stringify(result.info.thresholds.source)} minJs=${result.info.thresholds.minJsAssets} minCss=${result.info.thresholds.minCssAssets} precacheCoverage=required`)
  }
  if (result.info.html) console.log(`  index.html: js=${result.info.html.jsRefs.join(',')} css=${result.info.html.cssRefs.join(',')}`)
  if (result.info.assets) console.log(`  assets: total=${result.info.assets.total} js=${result.info.assets.js} css=${result.info.assets.css}`)
  if (result.info.manifest) console.log(`  manifest: name=${result.info.manifest.name} icons=${result.info.manifest.icons}`)
  console.log(`  PWA precache entries: ${result.info.precacheCount ?? 0} / candidates=${result.info.precacheCandidates ?? 'n/a'}`)
  for (const e of result.errors) console.log(`  [FAIL] ${e}`)
  console.log(`CLIENT_BUILD_RESULT=${JSON.stringify({ ok: result.ok, errors: result.errors.length, precacheCount: result.info.precacheCount ?? 0, precacheCandidates: result.info.precacheCandidates ?? null, thresholds: result.info.thresholds ? { minJs: result.info.thresholds.minJsAssets, minCss: result.info.thresholds.minCssAssets, pages: result.info.thresholds.source.pages } : null })}`)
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
