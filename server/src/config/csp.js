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

/** 读取源码与构建产物中的内联脚本 hash（构建产物优先，源码兜底） */
export function resolveInlineScriptHashes({ root = REPO_ROOT } = {}) {
  const paths = [
    path.join(root, 'client/dist/index.html'),
    path.join(root, 'client/index.html')
  ]
  const hashes = []
  for (const file of paths) {
    try {
      if (fs.existsSync(file)) hashes.push(...inlineScriptHashes(fs.readFileSync(file, 'utf8')))
    } catch { /* 读取失败时继续尝试下一个路径 */ }
  }
  return [...new Set(hashes)]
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
    // 未找到 index.html 时 fail-closed：不放行任何内联脚本，也不回退到 unsafe-inline
    throw new Error('CSP 无法计算内联脚本 hash：缺少 client/index.html 或 client/dist/index.html')
  }
  const directives = [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://webrd1.is.autonavi.com https://webrd2.is.autonavi.com https://webrd3.is.autonavi.com https://webrd4.is.autonavi.com https://familyvault.app.workbuddy.host",
    "connect-src 'self' https://familyvault.app.workbuddy.host https://www.workbuddy.cn",
    // Vant 图标字体通过协议相对 URL 引用 at.alicdn.com（本地 http 与生产 https 均需放行）
    "font-src 'self' data: https://fonts.gstatic.com http://at.alicdn.com https://at.alicdn.com",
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
