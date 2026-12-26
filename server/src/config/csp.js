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
 * - style-src 'self' 'unsafe-inline'：Vue :style 与 Vant Toast/Popup 内联样式属性无法用 hash 放行，
 *   仅样式放宽，脚本保持严格；
 * - img-src：同源、data: 缩略图、blob: 预览、高德地图瓦片与云存储签名 URL；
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
  const directives = [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://webrd1.is.autonavi.com https://webrd2.is.autonavi.com https://webrd3.is.autonavi.com https://webrd4.is.autonavi.com https://familyvault.app.workbuddy.host",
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
