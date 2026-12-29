// 第三十六阶段：FamilyVault 内容安全策略（CSP）
//
// 目标：通过服务端 HTTP 响应头统一下发 CSP，不使用 unsafe-eval，不为脚本放行 unsafe-inline；
// 对 client/index.html 中 Android 8 WebView 运行时补齐内联脚本使用精确 SHA-256 hash 放行。
// 策略在 Staging / 真实浏览器 / PWA / Android WebView 中验证后再作为正式策略。

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '../../..')

/** 提取 HTML 中所有无 src 的内联 <script> 正文，计算 CSP SHA-256 hash（精确匹配标签内字节） */
export function inlineScriptHashes(html) {
  if (typeof html !== 'string') return []
  const hashes = []
  const pattern = /<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi
  let match
  while ((match = pattern.exec(html)) !== null) {
    const body = match[1]
    if (!body || !body.trim()) continue
    hashes.push(`'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`)
  }
  return [...new Set(hashes)]
}

/**
 * 精确授权的内联脚本 SHA-256 hash 白名单（来源：client/index.html 与 client/dist/index.html
 * 中的 Android 8 WebView 兼容 polyfill）。Staging 独立 release 目录仅拷贝服务端与 client/dist，
 * 在尚未构建前端时两者均不存在；此时按本白名单精确放行，不回退 unsafe-inline/unsafe-eval。
 * 只要磁盘上存在 client HTML，其内联脚本 hash 必须与本白名单完全一致，否则 fail-closed 抛错，
 * 防止磁盘上被新增的内联脚本自动获得放行。修改 client/index.html 内联脚本必须同步更新本常量。
 */
export const KNOWN_INLINE_SCRIPT_HASHES = ["'sha256-fOSuFLb68a6HK5yIWMxlGRIQr9XS1YTHWSvN0/uKk2M='"]

/**
 * 第三十八阶段：家族档案预览使用 iframe srcdoc 内联 <style>（client/src/utils/archive.js 中静态 CSS），
 * 预览文档继承父页面 CSP，因此使用精确 SHA-256 hash 放行该样式块，移除 style-src 'unsafe-inline'。
 * 动态样式均通过 CSSOM/Vue style 绑定或 CSS 变量设置，不依赖 unsafe-inline（真实浏览器 E2E 校验零违规）。
 * 修改档案样式必须同步更新本白名单，否则服务端测试与 CSP 生成 fail-closed。
 */
export const KNOWN_INLINE_STYLE_HASHES = ["'sha256-SMAbMnxR5/K4yJ11p0eElUjmdzQf3kWmjUpknGweE10='"]

/** 提取 client/src/utils/archive.js 中 <style> 元素正文（精确字节，包含首尾换行） */
export function archiveStyleHashes({ root = REPO_ROOT } = {}) {
  const file = path.join(root, 'client', 'src', 'utils', 'archive.js')
  try {
    if (!fs.existsSync(file)) return []
    const source = fs.readFileSync(file, 'utf8')
    const hashes = []
    const pattern = /<style>([\s\S]*?)<\/style>/gi
    let match
    while ((match = pattern.exec(source)) !== null) {
      const body = match[1]
      if (!body) continue
      hashes.push(`'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`)
    }
    return [...new Set(hashes)]
  } catch {
    return []
  }
}

/** 读取档案样式 hash 并与授权白名单严格核对（磁盘存在源码时必须完全一致，否则 fail-closed） */
export function resolveInlineStyleHashes({ root = REPO_ROOT } = {}) {
  const diskHashes = archiveStyleHashes({ root })
  if (diskHashes.length === 0) return [...KNOWN_INLINE_STYLE_HASHES]
  for (const hash of diskHashes) {
    if (!KNOWN_INLINE_STYLE_HASHES.includes(hash)) {
      throw new Error(`CSP 内联样式 hash 与授权白名单不一致：${hash}；请同步更新 KNOWN_INLINE_STYLE_HASHES`)
    }
  }
  return [...diskHashes]
}

/** 读取源码与构建产物中的内联脚本 hash，并与授权白名单严格核对 */
export function resolveInlineScriptHashes({ root = REPO_ROOT } = {}) {
  const paths = [
    path.join(root, 'client/dist/index.html'),
    path.join(root, 'client/index.html')
  ]
  const diskHashes = new Set()
  for (const file of paths) {
    try {
      if (fs.existsSync(file)) {
        for (const hash of inlineScriptHashes(fs.readFileSync(file, 'utf8'))) diskHashes.add(hash)
      }
    } catch { /* 读取失败时继续尝试下一个路径 */ }
  }
  if (diskHashes.size === 0) return [...KNOWN_INLINE_SCRIPT_HASHES]
  for (const hash of diskHashes) {
    if (!KNOWN_INLINE_SCRIPT_HASHES.includes(hash)) {
      throw new Error(`CSP 内联脚本 hash 与授权白名单不一致：${hash}；请同步更新 KNOWN_INLINE_SCRIPT_HASHES`)
    }
  }
  return [...diskHashes]
}

/**
 * 生成 CSP 策略字符串：
 * - default-src 'self'：仅同源资源；
 * - script-src 'self' + 精确 hash：禁止 unsafe-eval / unsafe-inline，Vite 产物、PWA registerSW 同源；
 * - style-src 'self' + 精确档案样式 hash：不再使用 unsafe-inline；模板内联样式已迁移为 class/CSS 变量，
 *   Vue/Vant 动态样式通过 CSSOM 设置且家族档案 iframe 的静态 <style> 精确 hash 放行；
 * - img-src：同源、data: 缩略图、blob: 预览、高德地图瓦片（实际子域 webrd01..04）与云存储签名 URL；
 * - connect-src：同源 API、WorkBuddy 云服务与 OAuth 中继；
 * - object-src 'none' / base-uri 'self' / frame-ancestors 'none' / form-action 'self'：
 *   阻止插件对象、base 标签劫持、点击劫持与表单外发。
 */
export function buildContentSecurityPolicy(options = {}) {
  const hashes = options.inlineHashes || resolveInlineScriptHashes({ root: options.root })
  if (hashes.length === 0) {
    // 无授权 hash 时 fail-closed：不放行任何内联脚本，也不回退到 unsafe-inline
    throw new Error('CSP 无法计算内联脚本 hash：缺少授权白名单与 client/index.html')
  }
  const styleHashes = options.styleHashes || resolveInlineStyleHashes({ root: options.root })
  if (styleHashes.length === 0) {
    // 缺少档案样式授权 hash 时 fail-closed：不回退到 style-src unsafe-inline
    throw new Error('CSP 无法计算内联样式 hash：缺少授权白名单与 client/src/utils/archive.js')
  }
  const directives = [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')}`,
    `style-src 'self' ${styleHashes.join(' ')}`,
    "img-src 'self' data: blob: https://webrd01.is.autonavi.com https://webrd02.is.autonavi.com https://webrd03.is.autonavi.com https://webrd04.is.autonavi.com https://familyvault.app.workbuddy.host",
    // 第三十七阶段：OAuth 中继仅用于 location.assign 整页导航（非 connect-src），无需放行 www.workbuddy.cn
    "connect-src 'self' https://familyvault.app.workbuddy.host",
    // 第三十七阶段：Vant 图标字体回退地址由 Vite 插件统一改写为 HTTPS，移除明文 http 与未使用的 fonts.gstatic.com
    "font-src 'self' data: https://at.alicdn.com",
    "media-src 'self' blob: data: https://familyvault.app.workbuddy.host",
    "worker-src 'self'",
    "child-src 'self'",
    "manifest-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'"
  ]
  return directives.join('; ')
}

export const CSP_HEADER = 'Content-Security-Policy'
