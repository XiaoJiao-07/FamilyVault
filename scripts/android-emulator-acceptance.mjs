#!/usr/bin/env node
/**
 * 第十七阶段：Android 模拟器/真机真实安装与功能验收脚本
 *
 * 两个阶段：
 *   --build-only
 *     1. npm run build 生成 Web 产物
 *     2. 以 CAPACITOR_SERVER_URL=http://localhost:3100 运行 cap sync android（仅验收构建覆盖：
 *        生成 network_security_config.xml 并临时修改 AndroidManifest.xml；正式构建不得设置该变量）
 *     3. ./gradlew assembleDebug 生成真实可安装 APK
 *     4. finally 恢复 AndroidManifest.xml 并删除临时 network_security_config.xml（测试覆盖不外泄）
 *
 *   --run --api-level <N> --out-dir <dir>（需在已启动的 Android 模拟器/真机上执行，adb 可用）
 *     1. 在宿主机启动隔离的临时服务端（临时数据库/上传目录/媒体归档目录，端口 3100；不触碰真实数据）
 *        并通过 adb reverse tcp:3100 tcp:3100 把设备 localhost:3100 映射到宿主机端口；
 *        localhost 属于安全上下文，Android WebView 才会开放 navigator.mediaDevices.getUserMedia
 *        与 Service Worker（PWA 离线缓存），从而能在模拟器内真实验证录音权限与离线行为。
 *     2. adb install 安装 APK；启动应用；通过 WebView DevTools（adb forward + CDP WebSocket）
 *        在真实 WebView 页面内执行应用 UI 操作：
 *        - UI 注册、登录、退出；UI 新增传家宝（数据写入）；重载读回（数据读取）
 *        - UI 图片上传（真实 PNG 注入应用内 <input type=file> change 事件走真实上传处理器）
 *        - 签名 URL 下载校验（PNG 魔数/字节数）+ /api/upload/integrity 完整性校验
 *        - 非法图片上传（伪造内容）4xx 异常提示且不崩溃
 *        - 家庭切换（邀请码加入另一家庭，旧家庭数据不出现，新家庭数据出现）
 *        - 录音权限申请弹窗（系统对话框）→ 拒绝 → 中文提示且不崩溃
 *        - 授权后录音 1.8 秒 → 停止 → 上传 → 页面出现语音消息 → 音频签名 URL 下载 + 完整性校验
 *        - 系统返回键：无 WebView 历史时退出 Activity；有历史时回退 WebView 页面
 *        - force-stop 后重新进入：自动恢复登录态、家庭作用域与数据
 *        - 宿主机服务端停止（设备侧连接被拒绝）后重新加载：由 Service Worker 离线外壳进入隔离恢复页
 *          （不展示旧家庭数据、不丢登录态/家庭作用域），服务恢复后重试回到首页
 *        - PWA Service Worker 注册与预缓存检查（安全上下文下真实验证）
 *     3. 输出覆盖矩阵 result.json、截图 PNG、logcat.txt；任何 fail 退出码非 0
 *
 * 说明（诚实记录未覆盖项，不伪造通过）：
 *   - 系统文件选择器（DocumentsUI/PhotoPicker）为真实端到端流程：adb push 真实 PNG → 同步扫描并等待
 *     MediaStore 索引就绪（media_type/is_pending/is_trashed/volume_name/generation_modified/_size 可见）→
 *     点击应用上传按钮 → 系统选择器中选中图片 → 校验 WebChromeClient 回调到 input.files 的文件名/大小/MIME/SHA-256 →
 *     应用真实上传 → 展示/下载/SHA-256 完整性校验；不再用 JS 注入文件替代系统选择器选择流程。
 *     第二十七阶段：Android 14（API 34）PhotoPicker 打开时会同步 MediaStore 增量同步一次，若后台扫描尚未提交
 *     则缓存空列表且不会自动刷新；因此改为先同步 scan_file 并轮询确认索引元数据稳定，再打开选择器；
 *     若仍遇到空列表（“No photos or videos”），关闭并重新打开系统选择器重新同步（仍必须真实选择，不放宽断言）。
 *     此外 API 34 google_apis 模拟器首次启动后 GMS 模块配置更新会自重启，系统可能连带回收依赖其 provider 的
 *     应用进程（非应用自身崩溃、无 FATAL）；仅该情形下，media-upload-image 重启应用后完整重跑本项（重新真实
 *     选择并上传），应用自身崩溃或业务断言失败仍直接失败，不重试、不伪造回调。
 *   - 设备设置修改（hide_error_dialogs/锁屏/SystemUI）仅允许 Android Emulator，原始状态在验收前保存，
 *     并在 finally 中恢复；恢复或回读失败即整体验收失败。
 *   - 未在实体 Android 真机上执行（CI 仅提供模拟器）；真机结果需发布前人工补验，不在本矩阵中伪造通过。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { generateLocalhostCert } from '../e2e/tls-test-server.mjs'
import { ACCEPTANCE_BRIDGE_MARKERS, scanApkForBridgeMarkers } from './android-build-acceptance.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT = path.resolve(__dirname, '..')

export const PKG = 'com.familyvault.app'
export const TEST_SERVER_PORT = 3100
// 设备侧通过 adb reverse tcp:3100 tcp:3100 访问宿主机隔离测试服务端；
// localhost 为安全上下文（isSecureContext=true），WebView 才开放 getUserMedia（录音）与 Service Worker（PWA 离线）
export const TEST_SERVER_URL = `http://localhost:${TEST_SERVER_PORT}`
// 第四十一阶段：Cookie 模式专用隔离验收服务端（HTTPS + localhost 自签名 CA 安装到模拟器系统信任库），
// 生产 Cookie 强制 Secure + __Host-，不得关闭 Secure 或放宽生产白名单。
export const COOKIE_TEST_SERVER_PORT = 3101
export const COOKIE_TEST_SERVER_URL = `https://localhost:${COOKIE_TEST_SERVER_PORT}`
export const COOKIE_ACCEPTANCE = process.argv.includes('--cookie-acceptance')
export const APK_REL = 'client/android/app/build/outputs/apk/debug/app-debug.apk'
export const INVITE_CODE = 'EMUINV01'

export const TEST_USER = { username: 'emureg', displayName: 'EmuUser', password: 'emu-pass-123' }
export const FAMILY_B_USER = { username: 'emufam', displayName: 'EmuFamily', password: 'emu-pass-123' }
export const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
export const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
export const PNG_SHA256 = createHash('sha256').update(PNG_BYTES).digest('hex')
// 系统文件选择器真实选择流程使用的测试图片（通过 adb push 到设备，再由系统选择器选中）
export const CHOOSER_FIXTURE_NAME = 'fv-chooser-e2e.png'
export const CHOOSER_REMOTE_PATH = `/sdcard/Download/${CHOOSER_FIXTURE_NAME}`

// 第四十一阶段补修：仅验收构建注入的原生 Cookie 持久化测试桥（src/acceptanceBridge）。
// 正式 Debug/Release 构建不包含该接口（android-build-acceptance.mjs 对产物 dex 做标记缺失检查）。
export const NATIVE_COOKIE_BRIDGE = '__fvNativeCookieBridge'
export const NATIVE_BRIDGE_MARKERS = ACCEPTANCE_BRIDGE_MARKERS
export const ALLOWED_NATIVE_BRIDGE_METHODS = Object.freeze(['fvInspectCookies', 'fvFlushCookies'])

// 运行期敏感值只保留在内存中（用于日志脱敏/产物扫描），绝不写入任何证据文件或控制台
const runtimeSensitiveValues = new Set()

export function sha256Hex(value) {
  return createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex')
}

/**
 * 解析单条 Set-Cookie 并立即脱敏：保留名称、属性（Path/Domain/Max-Age/Expires/SameSite/Secure/HttpOnly 等）、
 * 值长度与 SHA-256 摘要，不保留/不返回原始 Cookie 值（避免 JWT/CSRF 进入 artifact）。
 */
export function parseSetCookie(raw, { includeValue = false } = {}) {
  const text = String(raw == null ? '' : raw)
  const parts = text.split(';').map(s => s.trim()).filter(Boolean)
  const first = parts.shift() || ''
  const eq = first.indexOf('=')
  const name = (eq >= 0 ? first.slice(0, eq) : first).trim()
  const value = eq >= 0 ? first.slice(eq + 1) : ''
  const attributes = {
    path: null,
    domain: null,
    maxAge: null,
    expires: null,
    sameSite: null,
    secure: false,
    httpOnly: false,
    partitioned: false,
    priority: null,
    extra: []
  }
  for (const part of parts) {
    const i = part.indexOf('=')
    const key = (i >= 0 ? part.slice(0, i) : part).trim().toLowerCase()
    const val = i >= 0 ? part.slice(i + 1).trim() : ''
    if (key === 'path') attributes.path = val
    else if (key === 'domain') attributes.domain = val
    else if (key === 'max-age') attributes.maxAge = Number(val)
    else if (key === 'expires') attributes.expires = val
    else if (key === 'samesite') attributes.sameSite = val
    else if (key === 'secure') attributes.secure = true
    else if (key === 'httponly') attributes.httpOnly = true
    else if (key === 'partitioned') attributes.partitioned = true
    else if (key === 'priority') attributes.priority = val
    else if (key) attributes.extra.push(key)
  }
  const out = {
    name,
    valueLength: value.length,
    valueSha256: sha256Hex(value),
    attributes,
    rawValueStored: false
  }
  if (includeValue) out.value = value
  return out
}

export function redactSetCookieLine(raw) {
  return parseSetCookie(raw)
}

export function redactCookie(cookie) {
  const raw = String(cookie && cookie.value != null ? cookie.value : '')
  return {
    name: cookie && cookie.name,
    domain: cookie && cookie.domain != null ? cookie.domain : null,
    path: cookie && cookie.path != null ? cookie.path : null,
    httpOnly: Boolean(cookie && cookie.httpOnly),
    secure: Boolean(cookie && cookie.secure),
    sameSite: cookie && cookie.sameSite ? cookie.sameSite : '',
    expires: cookie && cookie.expires != null ? cookie.expires : null,
    valueLength: raw.length,
    valueSha256: sha256Hex(raw),
    rawValueStored: false
  }
}

export function redactCookies(cookies) {
  return (cookies || []).map(redactCookie)
}

// localStorage 证据脱敏：CSRF 双提交令牌（familyvault_csrf_token）与任何 JWT 形态值不得原样进入 artifact，
// 仅保留 SHA-256 摘要；非凭据会话标记（cookie-session:<tag>）与传输模式等保留原值便于断言。
export function redactLocalStorage(map) {
  const out = {}
  for (const [key, value] of Object.entries(map || {})) {
    const raw = String(value == null ? '' : value)
    if (/csrf[_-]?token/i.test(key) || /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(raw)) {
      out[key] = `sha256:${sha256Hex(raw)}`
      out[`${key}__redaction`] = { redacted: true, valueLength: raw.length, valueSha256: sha256Hex(raw) }
    } else {
      out[key] = raw
    }
  }
  return out
}

// 原生桥返回值摘要（再次确保只保留名称/存在状态/长度/摘要）
export function summarizeNativeInspect(result) {
  const cookies = {}
  for (const c of (result && result.cookies) || []) {
    cookies[c.name] = {
      present: Boolean(c.present),
      valueLength: Number(c.valueLength) || 0,
      valueSha256: c.present ? String(c.valueSha256 || '') : ''
    }
  }
  return { ok: Boolean(result && result.ok), cookies, otherCookies: ((result && result.otherCookies) || []).map(c => c.name) }
}

const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
const COOKIE_ASSIGN_RE = /(__Host-fv_(?:session|csrf))=([^\s;,"'<>]+)/g

// 对日志/文本做脱敏（已知运行期敏感值 + JWT 形态 + Set-Cookie 形态），返回脱敏计数（不包含敏感值本身）
export function sanitizeSensitiveText(text, secrets = []) {
  let out = String(text == null ? '' : text)
  const redactions = { knownSecrets: 0, jwt: 0, cookieAssignments: 0 }
  const secretList = [...new Set((secrets || []).filter(v => typeof v === 'string' && v.length >= 12))]
  for (const secret of secretList) {
    if (!out.includes(secret)) continue
    const tag = `[REDACTED:sha256:${sha256Hex(secret).slice(0, 16)}]`
    out = out.split(secret).join(tag)
    redactions.knownSecrets += 1
  }
  out = out.replace(JWT_RE, m => {
    redactions.jwt += 1
    return `[REDACTED_JWT:sha256:${sha256Hex(m).slice(0, 16)}]`
  })
  out = out.replace(COOKIE_ASSIGN_RE, (m, name, value) => {
    if (value.startsWith('[REDACTED')) return m
    redactions.cookieAssignments += 1
    return `${name}=[REDACTED:sha256:${sha256Hex(value).slice(0, 16)}]`
  })
  redactions.total = redactions.knownSecrets + redactions.jwt + redactions.cookieAssignments
  return { text: out, redactions }
}

// 扫描文本/二进制（latin1）中是否残留 JWT、Cookie 赋值或已知运行期敏感值
export function scanSensitiveText(text, secrets = []) {
  const s = String(text == null ? '' : text)
  const hits = []
  const secretList = [...new Set((secrets || []).filter(v => typeof v === 'string' && v.length >= 12))]
  let known = 0
  for (const secret of secretList) if (s.includes(secret)) known += 1
  if (known) hits.push({ type: 'known-secret', count: known })
  const jwt = s.match(JWT_RE) || []
  if (jwt.length) hits.push({ type: 'jwt-pattern', count: jwt.length })
  const assigns = (s.match(COOKIE_ASSIGN_RE) || []).filter(m => !/=\[REDACTED/.test(m))
  if (assigns.length) hits.push({ type: 'cookie-value-assignment', count: assigns.length })
  return hits
}

// 扫描输出目录中的证据文件（文本/JSON/logcat 与截图原始字节），确保 artifact 不包含可重放凭据
export function scanArtifactDirectory(dir, { exclude = [], secrets = [] } = {}) {
  const files = []
  const allHits = []
  for (const name of fs.readdirSync(dir).sort()) {
    if (exclude.includes(name)) continue
    const full = path.join(dir, name)
    let st
    try { st = fs.statSync(full) } catch { continue }
    if (!st.isFile()) continue
    if (st.size > 64 * 1024 * 1024) continue
    const binary = /\.(?:png|jpe?g|webp|gif)$/i.test(name)
    const text = binary ? fs.readFileSync(full).toString('latin1') : fs.readFileSync(full, 'utf8')
    const hits = scanSensitiveText(text, secrets)
    files.push({ name, bytes: st.size, kind: binary ? 'binary' : 'text', hits: hits.length })
    for (const h of hits) allHits.push({ file: name, type: h.type, count: h.count })
  }
  return {
    ok: allHits.length === 0,
    checkedAt: new Date().toISOString(),
    filesScanned: files,
    hits: allHits
  }
}

// 覆盖矩阵（声明顺序即报告顺序）；pending 的项在流程异常中断时统一记为 fail（前置步骤失败，未执行）
export const CHECKS = COOKIE_ACCEPTANCE ? [
  ['install', 'APK 真实安装（adb install）'],
  ['cookie-session-webview', 'Android WebView Cookie 真实生命周期（API 26/34/36，原生 CookieManager.getCookie/flush 持久化同步 + HTTPS Secure + 进程强杀重启 + 退出清除不复活 + 旧 Cookie 401）'],
  ['no-app-crash', '全程 logcat 无应用崩溃（FATAL EXCEPTION）'],
  ['device-settings-restored', '设备原始设置在 finally 中完整恢复（恢复失败即失败）']
] : [
  ['install', 'APK 真实安装（adb install）'],
  ['launch', '应用启动与 WebView 页面加载'],
  ['csp-webview', 'CSP 响应头与 WebView 首屏/API 兼容性（无白屏）'],
  ['register', 'UI 注册新账号（含邀请码）'],
  ['data-write', 'UI 写入家庭数据（新增传家宝）'],
  ['data-read', '数据读取（重载后从服务端读回）'],
  ['media-upload-image', 'UI 图片上传（真实 PNG 经应用内 file input change）'],
  ['media-download-image', '图片签名 URL 下载与媒体完整性校验'],
  ['file-chooser', '系统文件选择器真实选择（WebChromeClient 回调、URI 读取与上传）'],
  ['media-upload-invalid', '非法图片上传异常处理（4xx 提示且不崩溃）'],
  ['family-switch', '家庭切换（加入另一家庭并隔离旧家庭数据）'],
  ['logout', '退出登录（会话清理与旧作用域归档）'],
  ['login', 'UI 登录'],
  ['back-exit', '无 WebView 历史时系统返回键退出应用'],
  ['state-restore', '强制停止后重新进入：登录态/家庭作用域/数据恢复'],
  ['back-navigation', '有 WebView 历史时系统返回键回退页面'],
  ['record-permission-request', '录音权限申请弹窗与拒绝处理'],
  ['record-upload', '授权后录音、上传与音频下载校验'],
  ['webview-offline-recovery', 'WebView 断网加载失败与网络恢复'],
  ['pwa-offline-cache', 'PWA 离线缓存（Service Worker）'],
  ['no-app-crash', '全程 logcat 无应用崩溃（FATAL EXCEPTION）'],
  ['device-settings-restored', '设备原始设置在 finally 中完整恢复（恢复失败即失败）']
]

// 发布必需项：全部必须 pass；出现 not-covered 一律失败。
// 可选项必须显式列入白名单，未列入的未知项视为门禁失败，不能默认忽略。
export const REQUIRED_CHECK_IDS = Object.freeze(CHECKS.map(c => c[0]))
export const OPTIONAL_CHECK_IDS = Object.freeze([])

export function evaluateAcceptanceGate(checks, opts = {}) {
  const required = opts.requiredIds || REQUIRED_CHECK_IDS
  const optional = opts.optionalWhitelist || OPTIONAL_CHECK_IDS
  const restoreOk = opts.restoreOk !== false
  const teardownOk = opts.teardownOk !== false
  const byId = new Map((checks || []).map(c => [c.id, c]))
  const missingRequired = required.filter(id => !byId.has(id))
  const failedRequired = required.filter(id => byId.get(id) && byId.get(id).status === 'fail')
  const requiredNotCovered = required.filter(id => byId.get(id) && byId.get(id).status === 'not-covered')
  const unknownOptional = (checks || []).filter(c => !required.includes(c.id) && !optional.includes(c.id)).map(c => c.id)
  const optionalNotCovered = (checks || []).filter(c => optional.includes(c.id) && c.status === 'not-covered').map(c => c.id)
  return {
    ok: missingRequired.length === 0 && failedRequired.length === 0 && requiredNotCovered.length === 0 && unknownOptional.length === 0 && restoreOk && teardownOk,
    requiredCount: required.length,
    optionalWhitelist: [...optional],
    missingRequired,
    failedRequired,
    requiredNotCovered,
    unknownOptional,
    optionalNotCovered,
    restoreOk
  }
}

export function summarizeChecks(checks) {
  const summary = { total: checks.length, pass: 0, fail: 0, notCovered: 0 }
  for (const c of checks) {
    if (c.status === 'pass') summary.pass += 1
    else if (c.status === 'fail') summary.fail += 1
    else if (c.status === 'not-covered') summary.notCovered += 1
  }
  return summary
}

// 解析 uiautomator dump XML 的节点文本/描述/中心坐标（纯函数，便于单测）
export function parseUiNodes(xml) {
  const nodes = []
  const decode = s => String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
  for (const m of String(xml || '').matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs = m[1]
    const get = name => {
      const r = attrs.match(new RegExp(`\\b${name}="([^"]*)"`))
      return r ? decode(r[1]) : ''
    }
    const boundsRaw = get('bounds')
    const b = boundsRaw.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/)
    const bounds = b ? [Number(b[1]), Number(b[2]), Number(b[3]), Number(b[4])] : null
    nodes.push({
      text: get('text'),
      desc: get('content-desc'),
      resourceId: get('resource-id'),
      bounds,
      center: bounds ? [Math.round((bounds[0] + bounds[2]) / 2), Math.round((bounds[1] + bounds[3]) / 2)] : null
    })
  }
  return nodes
}

const ALLOW_RE = /^(allow|allow only while using the app|while using the app|only this time|allow all the time|允许|允许仅在使用该应用时|仅在使用该应用时允许|使用应用时允许|仅在使用中允许|使用时允许|仅限这一次|始终允许)$/i
const DENY_RE = /^(deny|don['’]?t allow|don['’]?t allow anyway|不允许|拒绝|禁止)$/i

export function findDialogAction(nodes, kind) {
  const re = kind === 'allow' ? ALLOW_RE : DENY_RE
  return (nodes || []).find(n => re.test(String(n.text || '').trim()) || re.test(String(n.desc || '').trim())) || null
}

// 系统文件选择器交互辅助（纯函数，便于单测；真实点击在 CI 模拟器内执行）
const CHOOSER_NAV_RE = /^(downloads|下载|images|图片|photos|照片|browse|浏览|browse files|浏览文件|files|文件|more options|更多选项|internal storage|内部存储|this device|此设备|recent|最近|open from .*|从.*打开)$/i
const CHOOSER_CONFIRM_RE = /^(open|use|done|allow|select|打开|使用|完成|允许|选择)$/i

export function findChooserFileNode(nodes, fileName) {
  const base = String(fileName || '').replace(/\.[^.]+$/, '')
  return (nodes || []).find(n => {
    const text = `${n.text || ''} ${n.desc || ''}`
    return (text.includes(fileName) || (base && text.includes(base))) && n.center
  }) || null
}

export function findChooserNavNode(nodes) {
  return (nodes || []).find(n => n.center && CHOOSER_NAV_RE.test(String(n.text || n.desc || '').trim())) || null
}

export function findChooserConfirmNode(nodes) {
  return (nodes || []).find(n => n.center && CHOOSER_CONFIRM_RE.test(String(n.text || n.desc || '').trim())) || null
}

// PhotoPicker 的缩略图通常没有文件名文本，先选缩略图候选，再由原生回调的 SHA-256 严格校验是否选中了夹具图片。
// 注意：容器类 resourceId 常含 photo/media/picker 字样（如 photo_picker_sheet_container），
// 不能用宽泛的子串匹配，否则会点到整页容器而不是具体缩略图。
export function findChooserImageCandidate(nodes) {
  return (nodes || []).find(n => {
    if (!n.center) return false
    const label = String(n.text || n.desc || '').trim()
    if (CHOOSER_NAV_RE.test(label) || CHOOSER_CONFIRM_RE.test(label)) return false
    if (/photo taken on|照片拍摄于/i.test(label)) return true
    const id = String(n.resourceId || '')
    if (/thumbnail|icon_thumb\b/i.test(id)) return true
    return /(?:^|[_:])(?:image|photo)(?:_view|_tile)?$/i.test(id)
  }) || null
}

// PhotoPicker 空列表提示（Android 14 在本地媒体库未同步到任何条目时展示）
const CHOOSER_EMPTY_RE = /no photos or videos|no photos|no videos|没有照片|没有视频|暂无照片|暂无视频|無照片|沒有照片/i

export function isChooserEmptyState(nodesOrTexts) {
  const texts = Array.isArray(nodesOrTexts)
    ? nodesOrTexts.map(n => (typeof n === 'string' ? n : `${n && n.text ? n.text : ''} ${n && n.desc ? n.desc : ''}`))
    : []
  return texts.some(t => CHOOSER_EMPTY_RE.test(String(t || '').trim()))
}

// 解析 `content query` 的输出行（形如 `Row: 0 _id=1, _display_name=a.png, ...`）。
// 仅用于测试夹具的 MediaStore 索引证据与就绪判断，不参与业务逻辑。
export function parseContentQueryRows(stdout) {
  const rows = []
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^Row:\s*\d+\s*/i, '')
    if (!line || line === rawLine.trim()) continue
    const row = {}
    const re = /(?:^|,\s*)([A-Za-z_][A-Za-z0-9_]*)=(.*?)(?=,\s*[A-Za-z_][A-Za-z0-9_]*=|$)/g
    let match
    while ((match = re.exec(line))) row[match[1]] = match[2]
    rows.push(row)
  }
  return rows
}

/**
 * 判定 MediaStore 查询结果是否已满足 PhotoPicker（Android 10+ 文件级 MediaStore）可见/可同步条件：
 * - media_type=1（图片）、is_pending=0、is_trashed=0、volume_name=external_primary；
 * - Android 11+ 还要求 generation_modified>0（PhotoPicker 增量同步按 generation_modified > cached 过滤，
 *   Android 14 首次同步 generation=0 时，未提交扫描 generation 的行会被跳过）；
 * - 文件位于 Download/DCIM 下、MIME 为 image/png、大小与夹具一致。
 * API 26-28 无这些列，仅校验行存在、路径与 MIME 正确（DocumentsUI 通过文件系统展示）。
 */
export function evaluateMediaIndexRows(rows, { fileName, expectedBytes, apiLevel = 0 } = {}) {
  const api = Number(apiLevel) || 0
  const matches = (rows || []).filter(r => r && r._display_name === fileName)
  if (matches.length === 0) return { ready: false, reason: 'no-row', row: null }
  const normalize = p => String(p || '').replace(/^\/sdcard\//, '/storage/emulated/0/')
  const candidates = matches.filter(r => {
    const data = normalize(r._data)
    if (!data || !/^\/storage\/emulated\/0\/(Download|DCIM)\//.test(data)) return false
    if (r.mime_type && r.mime_type !== 'image/png') return false
    if (r.media_type != null && r.media_type !== '1') return false
    if (api >= 29) {
      if (r.is_pending !== '0') return false
      if (api >= 30 && r.is_trashed !== '0') return false
      if (r.volume_name !== 'external_primary') return false
      if (!r._size || Number(r._size) !== Number(expectedBytes)) return false
    }
    if (api >= 30 && !(Number(r.generation_modified) > 0)) return false
    return true
  })
  if (candidates.length === 0) {
    return { ready: false, reason: 'metadata-not-ready', row: matches[0] || null }
  }
  return { ready: true, reason: 'indexed', row: candidates[0] }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function js(value) {
  return JSON.stringify(value)
}

// ---------------- 进程与构建工具 ----------------

function runCapture(cmd, args, { cwd = DEFAULT_ROOT, timeout = 120000, env = {}, encoding = 'utf8' } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    timeout,
    encoding,
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024
  })
  if (res.error) throw new Error(`${cmd} ${args.join(' ')} 无法执行：${res.error.message}`)
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' }
}

function runInherit(cmd, args, { cwd = DEFAULT_ROOT, env = {} } = {}) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } })
  if (res.error) throw res.error
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失败（exit=${res.status}）`)
}

function runInheritLogged(cmd, args, { cwd = DEFAULT_ROOT, env = {}, label = '' } = {}) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 })
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.error) throw res.error
  if (res.status !== 0) throw new Error(`${label || `${cmd} ${args.join(' ')}`} 失败（exit=${res.status}）`)
}

function resolveCapacitorBin(root) {
  for (const rel of ['node_modules/@capacitor/cli/bin/capacitor', 'client/node_modules/@capacitor/cli/bin/capacitor']) {
    const p = path.join(root, rel)
    if (fs.existsSync(p)) return p
  }
  throw new Error('未找到 @capacitor/cli/bin/capacitor')
}

// 仓库依赖下载瞬态错误（并发 CI Job 冷启动 Gradle 时可能被 Maven/Google 仓库 429 限流）：进程级重试
export const GRADLE_TRANSIENT_RE = /429|Too Many Requests|Could not (?:resolve|GET|HEAD|download)|Connection (?:reset|refused)|Read timed out|Remote host terminated|Temporary failure in name resolution|Connection timed out/i

function syncSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function gradleRun(androidDir, tasks, extraArgs = []) {
  const args = [...tasks, ...extraArgs, '--no-daemon', '--stacktrace', '-Dorg.gradle.internal.repository.max.retries=5', '-Dorg.gradle.internal.repository.initial.backoff=3000']
  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'bash'
  const cmdArgs = process.platform === 'win32' ? ['/c', 'gradlew.bat', ...args] : ['gradlew', ...args]
  // 验收桥只能由显式 -P 属性启用；不得从父进程继承环境变量（Gradle 侧同样拒绝环境变量通道）
  const gradleEnv = { ...process.env }
  delete gradleEnv.FV_ACCEPTANCE_COOKIE_BRIDGE
  delete gradleEnv.ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge
  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = spawnSync(cmd, cmdArgs, { cwd: androidDir, encoding: 'utf8', env: gradleEnv, maxBuffer: 64 * 1024 * 1024 })
    if (res.stdout) process.stdout.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
    if (res.error) throw res.error
    if (res.status === 0) return
    const out = `${res.stdout || ''}\n${res.stderr || ''}`
    const transient = GRADLE_TRANSIENT_RE.test(out)
    if (!transient || attempt === maxAttempts) {
      throw new Error(`Gradle ${tasks.join(' ')} 失败（exit=${res.status}${transient ? '，依赖下载瞬态错误重试 3 次仍失败' : ''}）`)
    }
    const hit = (out.match(GRADLE_TRANSIENT_RE) || [''])[0]
    console.log(`[android-emulator] Gradle 依赖下载瞬态错误（第 ${attempt}/${maxAttempts} 次：${hit}），${20 * attempt}s 后重试`)
    syncSleep(20000 * attempt)
  }
}

export function resolveCookieCertDir(explicit) {
  if (explicit) return path.resolve(explicit)
  if (process.env.FV_R41_TLS_CERT_DIR) return path.resolve(process.env.FV_R41_TLS_CERT_DIR)
  // 构建与运行阶段需共享同一张测试证书：优先使用 CI 的 RUNNER_TEMP（同一 Job 各 step 恒定）
  return path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'fv-r41-android-tls')
}

// ---------------------------- 验收构建覆盖文件日志（P3-7） ----------------------------
// buildAcceptanceApk 会临时改写 AndroidManifest.xml 并生成 network_security_config.xml / r41_test_ca.pem。
// 正常/异常退出由 finally 恢复；若进程被 SIGKILL 强制终止（finally 不执行），则在工作区外保留覆盖日志
// （os.tmpdir()，按 root 路径哈希区分工作区），下一次验收构建开始前先按日志自动恢复并清除残留。

export function androidBuildOverlayJournalPath(root = DEFAULT_ROOT) {
  const key = createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 16)
  return path.join(os.tmpdir(), `fv-android-build-overlay-${key}.json`)
}

export function writeAndroidBuildOverlayJournal(root, journal) {
  const journalPath = androidBuildOverlayJournalPath(root)
  const tmpPath = `${journalPath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmpPath, JSON.stringify(journal), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, journalPath)
  return journalPath
}

export function readAndroidBuildOverlayJournal(root) {
  const journalPath = androidBuildOverlayJournalPath(root)
  if (!fs.existsSync(journalPath)) return null
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(journalPath, 'utf8'))
  } catch (error) {
    throw new Error(`验收构建覆盖日志损坏（${journalPath}）：${error.message}；请人工核对 client/android/app/src/main/AndroidManifest.xml 与 res/xml、res/raw 后再构建`)
  }
  if (!parsed || typeof parsed !== 'object' || parsed.root !== path.resolve(root) || typeof parsed.manifestBase64 !== 'string' || !Array.isArray(parsed.createdFiles)) {
    throw new Error(`验收构建覆盖日志字段不完整（${journalPath}），拒绝自动处理，请人工核对工作区`)
  }
  return parsed
}

export function clearAndroidBuildOverlayJournal(root) {
  try { fs.rmSync(androidBuildOverlayJournalPath(root), { force: true }) } catch { /* ignore */ }
}

/** 按覆盖日志恢复上一次被强杀遗留的工作区改动；返回 { recovered, restoredManifest, removedFiles, removedDirs } */
export function recoverAndroidBuildOverlay(root = DEFAULT_ROOT) {
  const journal = readAndroidBuildOverlayJournal(root)
  if (!journal) return { recovered: false, restoredManifest: false, removedFiles: [], removedDirs: [] }
  const androidDir = path.join(path.resolve(root), 'client', 'android')
  if (journal.androidDir !== androidDir) {
    throw new Error(`验收构建覆盖日志的 androidDir（${journal.androidDir}）与当前工作区（${androidDir}）不一致，拒绝自动恢复`)
  }
  const manifestPath = path.join(androidDir, 'app/src/main/AndroidManifest.xml')
  if (journal.manifestPath !== manifestPath) {
    throw new Error('验收构建覆盖日志的清单路径不在预期位置，拒绝自动恢复')
  }
  const allowedPrefix = androidDir + path.sep
  for (const file of journal.createdFiles) {
    if (typeof file !== 'string' || !path.resolve(file).startsWith(allowedPrefix)) {
      throw new Error(`验收构建覆盖日志包含越界路径（${String(file)}），拒绝自动恢复`)
    }
  }
  const removedFiles = []
  const removedDirs = []
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true })
  const original = Buffer.from(journal.manifestBase64, 'base64')
  const current = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath) : null
  const restoredManifest = !current || !current.equals(original)
  if (restoredManifest) fs.writeFileSync(manifestPath, original)
  for (const file of journal.createdFiles) {
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true })
      removedFiles.push(file)
    }
  }
  for (const dir of (journal.createdDirs || [])) {
    if (typeof dir !== 'string' || !path.resolve(dir).startsWith(allowedPrefix)) continue
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir)
        removedDirs.push(dir)
      }
    } catch { /* ignore */ }
  }
  clearAndroidBuildOverlayJournal(root)
  console.log(`[android-emulator] 检测到上次验收构建被异常中断遗留的覆盖文件，已按日志恢复：manifest=${restoredManifest ? '已还原' : '无需改动'} removedFiles=${removedFiles.length} removedDirs=${removedDirs.length}`)
  return { recovered: true, restoredManifest, removedFiles, removedDirs }
}

function snapshotAndroidOverlayGitStatus(root) {
  try {
    const res = spawnSync('git', ['-C', root, 'status', '--porcelain', '--', 'client/android/app/src/main/AndroidManifest.xml', 'client/android/app/src/main/res/xml', 'client/android/app/src/main/res/raw'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true
    })
    if (res.error || res.status !== 0) return null
    return String(res.stdout || '').replace(/\r\n/g, '\n').trim()
  } catch {
    return null
  }
}

export function buildAcceptanceApk(root = DEFAULT_ROOT, { cookieMode = false, certDir = null } = {}) {
  const clientDir = path.join(root, 'client')
  const androidDir = path.join(clientDir, 'android')
  const manifestPath = path.join(androidDir, 'app/src/main/AndroidManifest.xml')
  const resXmlDir = path.join(androidDir, 'app/src/main/res/xml')
  const rawDir = path.join(androidDir, 'app/src/main/res/raw')
  const cookieCaRawPath = path.join(rawDir, 'r41_test_ca.pem')
  // P3-7：若上次构建被 SIGKILL 强杀导致 finally 未执行，先按覆盖日志恢复工作区再记录本次基线
  recoverAndroidBuildOverlay(root)
  const gitStatusBefore = snapshotAndroidOverlayGitStatus(root)
  const manifestBefore = fs.readFileSync(manifestPath)
  const resBefore = fs.existsSync(resXmlDir) ? fs.readdirSync(resXmlDir).sort() : []
  const rawBefore = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).sort() : []
  const resXmlDirExisted = fs.existsSync(resXmlDir)
  const rawDirExisted = fs.existsSync(rawDir)
  const serverUrl = cookieMode ? COOKIE_TEST_SERVER_URL : TEST_SERVER_URL
  if (!fs.existsSync(path.join(root, 'client/dist/index.html'))) {
    console.log('[android-emulator] 1/4 构建 Web 产物（npm run build）')
    runInherit(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: root })
  } else {
    console.log('[android-emulator] 1/4 复用已有 client/dist 产物')
  }

  let ok = false
  let workspaceDirty = false
  let sigintHandler = null
  let sigtermHandler = null
  try {
    console.log(`[android-emulator] 2/4 cap sync android（CAPACITOR_SERVER_URL=${serverUrl}，仅验收构建覆盖）`)
    const capBin = resolveCapacitorBin(root)
    runInheritLogged(process.execPath, [capBin, 'sync', 'android'], {
      cwd: clientDir,
      env: { CAPACITOR_SERVER_URL: serverUrl },
      label: 'cap sync android'
    })
    const cfgPath = path.join(androidDir, 'app/src/main/assets/capacitor.config.json')
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    // P3-7：在修改任何工作区文件之前先落盘覆盖日志；SIGKILL 导致 finally 无法执行时，
    // 下一次构建启动会按日志自动恢复 manifest/临时资源，git 基线校验兜底发现任何残留。
    const overlayCreatedFiles = []
    const overlayCreatedDirs = []
    if (cookieMode) {
      if (!resBefore.includes('network_security_config.xml')) overlayCreatedFiles.push(path.join(resXmlDir, 'network_security_config.xml'))
      if (!rawBefore.includes('r41_test_ca.pem')) overlayCreatedFiles.push(cookieCaRawPath)
      if (!resXmlDirExisted) overlayCreatedDirs.push(resXmlDir)
      if (!rawDirExisted) overlayCreatedDirs.push(rawDir)
    }
    writeAndroidBuildOverlayJournal(root, {
      version: 1,
      root: path.resolve(root),
      androidDir,
      manifestPath,
      createdAt: new Date().toISOString(),
      pid: process.pid,
      cookieMode: cookieMode === true,
      manifestBase64: manifestBefore.toString('base64'),
      createdFiles: overlayCreatedFiles,
      createdDirs: overlayCreatedDirs
    })
    const onOverlaySignal = (signal) => {
      try {
        recoverAndroidBuildOverlay(root)
      } catch (error) {
        console.error(`[android-emulator] 收到 ${signal} 后按覆盖日志恢复失败：${error.message}`)
      }
      process.exit(signal === 'SIGINT' ? 130 : 143)
    }
    sigintHandler = () => onOverlaySignal('SIGINT')
    sigtermHandler = () => onOverlaySignal('SIGTERM')
    process.once('SIGINT', sigintHandler)
    process.once('SIGTERM', sigtermHandler)
    if (cookieMode) {
      if (cfg.server?.url !== COOKIE_TEST_SERVER_URL || cfg.server?.cleartext === true) {
        throw new Error(`Cookie 验收构建必须使用 HTTPS 且不得开启 cleartext：${JSON.stringify(cfg.server)}`)
      }
      // 仅验收 APK（隔离测试构建，构建后立即还原）：把运行时生成的 localhost 测试 CA 作为
      // network_security_config 的额外信任锚，使 WebView 能在 API 26/34/36 上访问自签名 HTTPS
      // 测试服务端；仍强制明文禁用、仅限 localhost、保留系统信任锚；生产构建绝不包含该文件。
      const resolvedCertDir = resolveCookieCertDir(certDir)
      const certs = generateLocalhostCert(resolvedCertDir)
      fs.mkdirSync(rawDir, { recursive: true })
      fs.copyFileSync(certs.certPath, cookieCaRawPath)
      fs.mkdirSync(resXmlDir, { recursive: true })
      const nscPath = path.join(resXmlDir, 'network_security_config.xml')
      fs.writeFileSync(nscPath, [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<network-security-config>',
        '  <domain-config cleartextTrafficPermitted="false">',
        '    <domain includeSubdomains="false">localhost</domain>',
        '    <trust-anchors>',
        '      <certificates src="@raw/r41_test_ca" />',
        '      <certificates src="system" />',
        '    </trust-anchors>',
        '  </domain-config>',
        '</network-security-config>'
      ].join('\n'))
      let manifestAfterSync = fs.readFileSync(manifestPath, 'utf8')
      if (!manifestAfterSync.includes('android:networkSecurityConfig')) {
        // <application 可能紧跟换行（多行属性格式），必须用单词边界匹配而非固定空格
        manifestAfterSync = manifestAfterSync.replace(
          /<application\b/,
          '<application android:networkSecurityConfig="@xml/network_security_config"'
        )
        fs.writeFileSync(manifestPath, manifestAfterSync)
      }
      if (!manifestAfterSync.includes('networkSecurityConfig')) {
        throw new Error('Cookie 验收构建未成功注入 HTTPS-only network_security_config')
      }
      console.log(`[android-cookie] 验收 APK 已注入隔离测试 CA（仅验收构建，构建后清理）：${certs.androidCaName} @ ${resolvedCertDir}`)
    } else if (cfg.server?.url !== TEST_SERVER_URL || cfg.server?.cleartext !== true) {
      throw new Error(`验收构建未按预期覆盖测试服务器配置：${JSON.stringify(cfg.server)}`)
    }
    const manifestAfterSync = fs.readFileSync(manifestPath, 'utf8')
    const nscPath = path.join(resXmlDir, 'network_security_config.xml')
    if (manifestAfterSync === manifestBefore.toString('utf8') || !manifestAfterSync.includes('networkSecurityConfig') || !fs.existsSync(nscPath)) {
      throw new Error(`${cookieMode ? 'HTTPS' : 'HTTP'} 验收构建未生成 network_security_config.xml / manifest 配置`)
    }
    console.log(`[android-emulator] 3/4 Gradle assembleDebug${cookieMode ? '（-PfvAcceptanceCookieBridge=true：仅验收构建启用原生 Cookie 测试桥）' : ''}`)
    gradleRun(androidDir, ['assembleDebug'], cookieMode ? ['-PfvAcceptanceCookieBridge=true'] : [])
    const apkPath = path.join(root, APK_REL)
    if (!fs.existsSync(apkPath)) throw new Error(`未生成 Debug APK：${apkPath}`)
    // 第四十一阶段补修：验收 APK 必须包含原生 Cookie 桥标记；非 Cookie 验收构建（Bearer）不得包含
    const bridgeScan = scanApkForBridgeMarkers(apkPath)
    if (cookieMode) {
      const missing = NATIVE_BRIDGE_MARKERS.filter(m => !bridgeScan.found.includes(m))
      if (missing.length) {
        throw new Error(`Cookie 验收 APK 缺少原生 Cookie 测试桥标记：${missing.join(', ')}（dex=${JSON.stringify(bridgeScan.dexEntries)}）`)
      }
      const bridgeEvidence = {
        ok: true,
        apk: APK_REL,
        apkBytes: fs.statSync(apkPath).size,
        apkSha256: createHash('sha256').update(fs.readFileSync(apkPath)).digest('hex'),
        builtWithFlag: true,
        gradleProperty: 'fvAcceptanceCookieBridge=true',
        jsInterface: NATIVE_COOKIE_BRIDGE,
        methods: [...ALLOWED_NATIVE_BRIDGE_METHODS],
        markers: bridgeScan.markers,
        markersFound: bridgeScan.found,
        dexEntries: bridgeScan.dexEntries,
        checkedAt: new Date().toISOString()
      }
      const resolvedCertDir = resolveCookieCertDir(certDir)
      fs.mkdirSync(resolvedCertDir, { recursive: true })
      fs.writeFileSync(path.join(resolvedCertDir, 'cookie-bridge-build-evidence.json'), JSON.stringify(bridgeEvidence, null, 2))
      console.log('COOKIE_BRIDGE_APK_CHECK=' + JSON.stringify({ ok: true, apk: APK_REL, markersFound: bridgeScan.found, dexEntries: bridgeScan.dexEntries }))
    } else if (!bridgeScan.clean) {
      throw new Error(`Bearer 验收构建不得包含 Cookie 测试桥（发现标记：${bridgeScan.found.join(', ')}）`)
    }
    console.log(`[android-emulator] 4/4 APK 就绪：${APK_REL}（${fs.statSync(apkPath).size} bytes）`)
    ok = true
  } finally {
    let restored = false
    try {
      if (!fs.readFileSync(manifestPath).equals(manifestBefore)) {
        fs.writeFileSync(manifestPath, manifestBefore)
        restored = true
      }
      const nscPath = path.join(resXmlDir, 'network_security_config.xml')
      if (!resBefore.includes('network_security_config.xml') && fs.existsSync(nscPath)) {
        fs.rmSync(nscPath, { force: true })
        restored = true
      }
      if (!rawBefore.includes('r41_test_ca.pem') && fs.existsSync(cookieCaRawPath)) {
        fs.rmSync(cookieCaRawPath, { force: true })
        // 若 res/raw 目录是本次验收构建新建且已为空，一并清理，避免仓库残留测试目录
        try {
          if (rawBefore.length === 0 && fs.existsSync(rawDir) && fs.readdirSync(rawDir).length === 0) fs.rmdirSync(rawDir)
        } catch { /* ignore */ }
        restored = true
      }
    } catch (e) {
      console.error(`[android-emulator] 恢复测试覆盖文件失败：${e.message}`)
      ok = false
    }
    if (sigintHandler) process.removeListener('SIGINT', sigintHandler)
    if (sigtermHandler) process.removeListener('SIGTERM', sigtermHandler)
    clearAndroidBuildOverlayJournal(root)
    if (gitStatusBefore !== null) {
      const gitStatusAfter = snapshotAndroidOverlayGitStatus(root)
      if (gitStatusAfter !== null && gitStatusAfter !== gitStatusBefore) {
        console.error(`[android-emulator] 验收构建后覆盖文件工作区状态与构建前不一致：before=${JSON.stringify(gitStatusBefore)} after=${JSON.stringify(gitStatusAfter)}`)
        workspaceDirty = true
        ok = false
      }
    }
    if (restored) console.log('[android-emulator] 已恢复 AndroidManifest.xml 并删除临时 network_security_config.xml / 测试 CA 资源（验收覆盖不外泄）')
  }
  if (workspaceDirty) throw new Error('验收构建覆盖文件清理后工作区仍有残留改动（P3-7 校验失败）')
  if (!ok) throw new Error('验收 APK 构建失败')
  return path.join(root, APK_REL)
}

// ---------------- adb / 设备 ----------------

export function resolveAdbSerial() {
  if (process.env.ANDROID_SERIAL) return process.env.ANDROID_SERIAL.trim()
  try {
    const out = runCapture('adb', ['devices'], { timeout: 20000 }).stdout
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+device\b/)
      if (m) return m[1]
    }
  } catch { /* ignore */ }
  return 'emulator-5554'
}

// ---------------- 设备原始设置保护（仅 Android Emulator） ----------------

export function isEmulatorSerial(serial) {
  return /^emulator-\d+$/.test(String(serial || '').trim())
}

export function parseLockDisabled(output) {
  const value = String(output || '').trim().toLowerCase()
  if (value === 'true') return true
  if (value === 'false') return false
  return null
}

export function parseSystemUiDisabled(output) {
  const text = String(output || '')
  if (/\bcom\.android\.systemui\b/.test(text)) return true
  const m = text.match(/\benabled\s*=\s*(\d)/i)
  if (m) return m[1] === '0'
  return false // pm list packages -d 无输出表示未被停用（原始状态为 enabled）
}

/**
 * 保存并恢复验收期间修改的设备设置。
 * 只允许 Android Emulator（serial 形如 emulator-N 或 ro.kernel.qemu/ro.boot.qemu=1）修改系统设置；
 * 真机一律拒绝由脚本改设置，避免影响真实用户设备。
 * 所有变更都在 finally 中调用 restoreAll() 恢复；任一恢复/回读失败都会写入 errors 并使整体验收失败。
 */
// 同步等待（仅用于 DeviceStateGuard 的同步重试路径；不用于设备工作线程）
function syncSleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* ignore */ }
}

// adb 瞬时传输错误：设备短暂 offline / adb server 重连 / 设备节点暂不可见。
// 只对这类传输层瞬时错误重试；命令本身失败（exit != 0 且非瞬时错误）不重试。
export function isTransientAdbFailure(result) {
  if (!result) return false
  if (result.status === 0) return false
  const text = `${result.stdout || ''}\n${result.stderr || ''}`
  return /device offline|no devices\/emulators found|device '[^']*' not found|error: closed|protocol fault|device still connecting|device unauthorized/i.test(text)
}

export class DeviceStateGuard {
  constructor(device, serial, logger = console) {
    this.device = device
    this.serial = String(serial || '')
    this.logger = logger
    this.captured = false
    this.snapshots = {}
    this.changes = []
    this.errors = []
  }

  sh(command) {
    // 单次 adb 瞬时传输错误（如模拟器收尾时短暂 adb: device offline）不直接判定设备设置恢复失败：
    // 等待 adb 重新就绪后有限重试（最多 3 次）；最终仍失败，或命令成功但回读不符，仍按原规则判定失败，
    // 不降低任何恢复校验要求。
    let r = null
    let tries = 0
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      tries = attempt
      r = this.device.shell(command)
      if (!isTransientAdbFailure(r)) break
      if (attempt < 3) {
        try { if (typeof this.device.adb === 'function') this.device.adb(['wait-for-device'], { timeout: 15000 }) } catch { /* ignore */ }
        syncSleepMs(1000)
      }
    }
    if (tries > 1 && r && r.status === 0) {
      this.logger.log(`[android-emulator] adb 瞬时不可用，重试 ${tries - 1} 次后命令成功：${command}`)
    }
    return { status: r && r.status, stdout: String((r && r.stdout) || ''), stderr: String((r && r.stderr) || '') }
  }

  assertEmulator() {
    if (isEmulatorSerial(this.serial)) return
    const props = ['ro.kernel.qemu', 'ro.boot.qemu'].map(p => this.sh(`getprop ${p}`).stdout.trim())
    if (props.includes('1')) return
    const hardware = this.sh('getprop ro.hardware').stdout.trim()
    if (/goldfish|ranchu|emu/i.test(hardware)) return
    throw new Error(`拒绝在非 Android Emulator 设备上修改系统设置（serial=${this.serial}, ro.hardware=${hardware}）；真机请改用人工验收`)
  }

  capture() {
    this.assertEmulator()
    const hide = this.sh('settings get global hide_error_dialogs')
    if (hide.status !== 0) throw new Error(`读取 hide_error_dialogs 原始值失败：${hide.stdout || hide.stderr}`)
    const hideRaw = hide.stdout.trim()
    this.snapshots.hideErrorDialogs = hideRaw === 'null' || hideRaw === '' ? null : hideRaw

    const lock = this.sh('locksettings get-disabled')
    const lockOriginal = parseLockDisabled(lock.stdout)
    this.snapshots.lockDisabled = lockOriginal // null 表示命令不可用，跳过修改而非猜测默认值

    const su = this.sh('pm list packages -d com.android.systemui')
    let suOriginal = su.status === 0 ? parseSystemUiDisabled(su.stdout) : null
    if (suOriginal === null) {
      const dump = this.sh('pm dump com.android.systemui | grep -m1 enabled=')
      suOriginal = dump.status === 0 ? parseSystemUiDisabled(dump.stdout) : null
    }
    this.snapshots.systemUiDisabled = suOriginal // null 表示无法可靠读取，跳过修改
    this.captured = true
    return this.snapshotReport()
  }

  snapshotReport() {
    return {
      captured: this.captured,
      emulator: isEmulatorSerial(this.serial),
      serial: this.serial,
      hideErrorDialogs: this.snapshots.hideErrorDialogs,
      lockDisabled: this.snapshots.lockDisabled,
      systemUiDisabled: this.snapshots.systemUiDisabled
    }
  }

  requireCaptured() {
    if (!this.captured) throw new Error('设备原始设置尚未读取，拒绝修改系统设置')
    this.assertEmulator()
  }

  setHideErrorDialogs() {
    this.requireCaptured()
    if (this.snapshots.hideErrorDialogs === '1') return false
    const r = this.sh('settings put global hide_error_dialogs 1')
    if (r.status !== 0) throw new Error(`设置 hide_error_dialogs=1 失败：${r.stdout || r.stderr}`)
    this.changes.push({
      id: 'hide_error_dialogs',
      restore: this.snapshots.hideErrorDialogs === null ? 'settings delete global hide_error_dialogs' : `settings put global hide_error_dialogs ${this.snapshots.hideErrorDialogs}`,
      verify: 'settings get global hide_error_dialogs',
      expected: this.snapshots.hideErrorDialogs === null ? 'null' : this.snapshots.hideErrorDialogs
    })
    return true
  }

  disableLock() {
    this.requireCaptured()
    if (this.snapshots.lockDisabled === null) return false // 无法读取原始值时不修改
    if (this.snapshots.lockDisabled === true) return false // 原本已禁用锁屏，无需变更
    const r = this.sh('locksettings set-disabled true')
    if (r.status !== 0) throw new Error(`关闭锁屏失败：${r.stdout || r.stderr}`)
    this.changes.push({
      id: 'lockscreen',
      restore: 'locksettings set-disabled false',
      verify: 'locksettings get-disabled',
      expected: 'false'
    })
    return true
  }

  disableSystemUi() {
    this.requireCaptured()
    if (this.snapshots.systemUiDisabled === true) return false // 原本已停用，无需变更
    if (this.snapshots.systemUiDisabled === null) return false // 无法读取原始值时不修改
    const r = this.sh('pm disable-user --user 0 com.android.systemui')
    if (r.status !== 0 || !/disabled/i.test(`${r.stdout}\n${r.stderr}`)) return false // 回退到崩溃弹窗处理逻辑
    this.changes.push({
      id: 'systemui',
      restore: 'pm enable com.android.systemui',
      verify: 'pm list packages -d com.android.systemui',
      expected: ''
    })
    return true
  }

  restoreAll() {
    const report = { captured: this.captured, snapshot: this.snapshotReport(), restored: [], errors: [], ok: false }
    for (const change of this.changes) {
      try {
        const r = this.sh(change.restore)
        if (r.status !== 0) throw new Error(`exit=${r.status} ${r.stdout || r.stderr}`.trim())
        const check = this.sh(change.verify)
        const value = check.stdout.trim()
        const verified = change.expected === '' ? !/\bcom\.android\.systemui\b/.test(value) : value === change.expected
        if (!verified) throw new Error(`回读不符：期望 ${JSON.stringify(change.expected)}，实际 ${JSON.stringify(value)}`)
        report.restored.push({ id: change.id, command: change.restore, verified: true })
        this.logger.log(`[android-emulator] 已恢复设备设置 ${change.id}：${change.restore}`)
      } catch (e) {
        const msg = `恢复 ${change.id} 失败（${change.restore}）：${e && e.message ? e.message : e}`
        report.errors.push(msg)
        this.logger.error(`[android-emulator] ${msg}`)
      }
    }
    this.errors = report.errors
    report.ok = report.errors.length === 0
    return report
  }
}

class Device {
  constructor(serial) {
    this.serial = serial
  }

  adb(args, opts = {}) {
    return runCapture('adb', ['-s', this.serial, ...args], opts)
  }

  shell(command, opts = {}) {
    return runCapture('adb', ['-s', this.serial, 'shell', command], { timeout: 60000, ...opts })
  }

  getProp(name) {
    return (this.shell(`getprop ${name}`).stdout || '').trim()
  }

  install(apkPath) {
    const res = this.adb(['install', '-r', '-t', apkPath], { timeout: 240000 })
    const text = `${res.stdout}\n${res.stderr}`
    if (res.status !== 0 || !/Success/i.test(text)) throw new Error(`adb install 失败：${text.slice(0, 400)}`)
    return text.trim()
  }

  forceStop() {
    this.shell(`am force-stop ${PKG}`)
  }

  startApp(timeoutMs = 60000) {
    const res = this.shell(`am start -W -n ${PKG}/.MainActivity`, { timeout: timeoutMs })
    const text = `${res.stdout}\n${res.stderr}`
    if (res.status !== 0 || !/Status:\s*ok/i.test(text)) {
      throw new Error(`am start 失败：${text.slice(0, 400)}`)
    }
    return text.trim()
  }

  keyevent(code) {
    this.shell(`input keyevent ${code}`)
  }

  focusInfo() {
    // Android 版本差异：API 26 等旧版本 `dumpsys window windows` 输出 mCurrentFocus/mFocusedApp；
    // Android 14+（API 34/36）上该子命令可能不再输出焦点段，依次回退 `dumpsys window`、`dumpsys window displays`。
    let win = ''
    for (const cmd of ['dumpsys window windows', 'dumpsys window', 'dumpsys window displays']) {
      win = this.shell(`${cmd} | grep -E "mCurrentFocus|mFocusedApp"`).stdout || ''
      if (/mCurrentFocus/.test(win)) break
    }
    const b = this.shell('dumpsys activity activities | grep -E "ResumedActivity|mResumedActivity"').stdout || ''
    return `${win}${b}`.trim()
  }

  uiDump() {
    try {
      // 先删除旧 dump，避免 dump 失败时读取到过期界面
      this.shell('rm -f /sdcard/fv-window.xml')
      this.shell('uiautomator dump /sdcard/fv-window.xml', { timeout: 30000 })
      const res = this.adb(['exec-out', 'cat', '/sdcard/fv-window.xml'], { timeout: 30000 })
      return parseUiNodes(res.stdout || '')
    } catch {
      return []
    }
  }

  tap(x, y) {
    this.shell(`input tap ${Math.round(x)} ${Math.round(y)}`)
  }

  logcat() {
    const res = this.adb(['logcat', '-d'], { timeout: 60000 })
    return `${res.stdout || ''}`
  }

  screenshot(file) {
    const res = spawnSync('adb', ['-s', this.serial, 'exec-out', 'screencap', '-p'], { timeout: 60000, maxBuffer: 64 * 1024 * 1024 })
    if (res.status === 0 && res.stdout && res.stdout.length > 1000) {
      fs.writeFileSync(file, res.stdout)
      return true
    }
    return false
  }
}

// ---------------- WebView DevTools（CDP over WebSocket） ----------------

class CdpConnection {
  constructor() {
    this.nextId = 1
    this.pending = new Map()
    this.ws = null
    this.closed = false
    this.listeners = []
  }

  connect(wsUrl, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let settled = false
      const ws = new WebSocket(wsUrl)
      this.ws = ws
      // WebSocket 握手可能既无 open 也无 error（WebView 渲染进程无响应 / adb forward 半开），必须设置超时避免永久挂起
      const handshakeTimer = setTimeout(() => {
        if (settled) return
        settled = true
        try { ws.close() } catch { /* ignore */ }
        reject(new Error(`CDP WebSocket 连接超时（${timeoutMs}ms）`))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(handshakeTimer)
        resolve()
      })
      ws.addEventListener('error', () => {
        if (settled) return
        settled = true
        clearTimeout(handshakeTimer)
        reject(new Error('CDP WebSocket 连接失败'))
      })
      ws.addEventListener('close', () => {
        clearTimeout(handshakeTimer)
        this.closed = true
        for (const p of this.pending.values()) p.reject(new Error('CDP 连接已关闭'))
        this.pending.clear()
      })
      ws.addEventListener('message', ev => {
        let msg
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')) } catch { return }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP 错误'))
          else p.resolve(msg.result)
        } else if (msg.method) {
          for (const l of this.listeners) l(msg)
        }
      })
    })
  }

  onEvent(fn) {
    this.listeners.push(fn)
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (this.closed || !this.ws) return Promise.reject(new Error('CDP 未连接'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v) },
        reject: e => { clearTimeout(timer); reject(e) }
      })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  close() {
    this.closed = true
    try { this.ws?.close() } catch { /* ignore */ }
    this.ws = null
  }
}

function httpGetText(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', c => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
    })
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
  })
}

class WebViewPage {
  constructor(device, localPort) {
    this.device = device
    this.localPort = localPort
    this.cdp = new CdpConnection()
    this.exceptions = []
    this.consoleErrors = []
  }

  async connect(timeoutMs = 40000) {
    const deadline = Date.now() + timeoutMs
    let lastErr = null
    while (Date.now() < deadline) {
      try {
        const pid = (this.device.shell(`pidof ${PKG}`).stdout || '').trim().split(/\s+/)[0]
        if (!pid) throw new Error('应用进程尚未启动')
        const socketName = `webview_devtools_remote_${pid}`
        this.device.adb(['forward', '--remove', `tcp:${this.localPort}`])
        const fwd = this.device.adb(['forward', `tcp:${this.localPort}`, `localabstract:${socketName}`])
        if (fwd.status !== 0) throw new Error(`adb forward 失败：${(fwd.stderr || '').trim()}`)
        const listRes = await httpGetText(`http://127.0.0.1:${this.localPort}/json/list`)
        let list = []
        try { list = JSON.parse(listRes.body) } catch { list = [] }
        const candidates = list.filter(e => e && e.webSocketDebuggerUrl)
        const target = candidates.find(e => e.type === 'page' && /^https?:\/\//.test(e.url || '')) ||
          candidates.find(e => e.type === 'page') || candidates[0]
        if (!target) throw new Error(`未发现 WebView 调试页面（pid=${pid}，list=${listRes.body.slice(0, 120)}）`)
        const wsUrl = target.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${this.localPort}`)
        // 每次连接使用独立 CdpConnection：避免旧连接 close 事件影响重连后的新连接
        const cdp = new CdpConnection()
        await cdp.connect(wsUrl)
        cdp.onEvent(msg => {
          if (msg.method === 'Runtime.exceptionThrown') {
            const d = msg.params?.exceptionDetails
            this.exceptions.push(String(d?.exception?.description || d?.text || 'unknown').slice(0, 300))
          } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
            const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ').slice(0, 300)
            this.consoleErrors.push(text)
          }
        })
        await cdp.send('Runtime.enable').catch(() => {})
        await cdp.send('Page.enable').catch(() => {})
        this.cdp = cdp
        this.target = target
        return
      } catch (e) {
        lastErr = e
        await sleep(600)
      }
    }
    throw new Error(`连接 WebView DevTools 失败：${lastErr ? lastErr.message : '超时'}`)
  }

  // 模拟器 WebView 渲染进程偶发重建/调试连接中断时，重新发现 devtools 目标并重连
  async reconnect(timeoutMs = 20000) {
    try { this.cdp.close() } catch { /* ignore */ }
    await this.connect(timeoutMs)
  }

  close() {
    this.cdp.close()
    try { this.device.adb(['forward', '--remove', `tcp:${this.localPort}`]) } catch { /* ignore */ }
  }
}

const PAGE_HELPERS = `
function __q(sel) { const el = document.querySelector(sel); if (!el) throw new Error('页面未找到元素: ' + sel); return el; }
function __all(sel) { return Array.from(document.querySelectorAll(sel)); }
function __set(el, value) {
  if (!el) throw new Error('setValue: 元素为空');
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  el.focus();
  setter.call(el, String(value));
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.blur();
  return true;
}
function __click(sel) { const el = __q(sel); el.click(); return true; }
function __clickText(selector, pattern) {
  const re = new RegExp(pattern);
  const el = __all(selector).find(n => re.test((n.innerText || n.textContent || '').trim()));
  if (!el) throw new Error('未找到文本匹配元素 ' + selector + ' /' + pattern + '/');
  el.click();
  return true;
}
function __bodyText() { return document.body ? document.body.innerText : ''; }
function __hasText(pattern) { return new RegExp(pattern).test(__bodyText()); }
function __watchToasts() {
  if (window.__fvToastObserver) return true;
  window.__fvToasts = [];
  const scan = () => {
    __all('.van-toast').forEach(n => {
      const t = (n.innerText || n.textContent || '').replace(/\\s+/g, ' ').trim();
      if (t && !window.__fvToasts.includes(t)) window.__fvToasts.push(t);
    });
  };
  window.__fvToastObserver = new MutationObserver(scan);
  window.__fvToastObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  scan();
  return true;
}
function __toastSeen(pattern) {
  scanToasts();
  return (window.__fvToasts || []).some(t => new RegExp(pattern).test(t));
}
function scanToasts() {
  __all('.van-toast').forEach(n => {
    const t = (n.innerText || n.textContent || '').replace(/\\s+/g, ' ').trim();
    if (t && window.__fvToasts && !window.__fvToasts.includes(t)) window.__fvToasts.push(t);
  });
}
function __injectFile(selector, name, mime, bytes) {
  const input = __q(selector);
  const file = new File([bytes], name, { type: mime });
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}
`

async function cdpSend(page, method, params = {}, timeoutMs = 20000) {
  try {
    return await page.cdp.send(method, params, timeoutMs)
  } catch (e) {
    const msg = String(e && e.message || e)
    if (!/CDP 未连接|CDP 连接已关闭|CDP WebSocket|socket hang up|ECONNRESET|broken pipe/i.test(msg)) throw e
    // WebView 调试连接被中断（渲染进程重建/脱离）：重连一次再重发
    await page.reconnect(20000)
    return await page.cdp.send(method, params, timeoutMs)
  }
}

async function pageEval(page, body, { timeoutMs = 25000, userGesture = true } = {}) {
  const expression = `(async () => { ${PAGE_HELPERS}\n${body}\n})()`
  const res = await cdpSend(page, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture }, timeoutMs + 3000)
  if (res.exceptionDetails) {
    const d = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'unknown'
    throw new Error(`页面脚本异常：${String(d).split('\n')[0].slice(0, 300)}`)
  }
  return res.result ? res.result.value : undefined
}

async function waitPage(page, body, { timeoutMs = 20000, label = '条件', intervalMs = 350 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const v = await pageEval(page, body, { timeoutMs: Math.min(25000, Math.max(3000, deadline - Date.now())) })
      if (v) return v
    } catch (e) {
      lastErr = e
    }
    await sleep(intervalMs)
  }
  let snapshot = ''
  try {
    snapshot = await pageEval(page, `return JSON.stringify({ href: location.href, text: __bodyText().slice(0, 400) })`, { timeoutMs: 5000 })
  } catch { /* ignore */ }
  throw new Error(`等待${label}超时（${timeoutMs}ms）${lastErr ? '：' + String(lastErr.message).slice(0, 200) : ''} snapshot=${snapshot}`)
}

async function navigate(page, url) {
  try {
    await cdpSend(page, 'Page.navigate', { url }, 10000)
  } catch {
    await cdpSend(page, 'Runtime.evaluate', { expression: `location.href = ${js(url)}` }, 5000).catch(() => {})
  }
}

const WAIT_APP_MOUNTED = `
return Boolean(document.querySelector('#app') && document.querySelector('#app').children.length > 0)`

function waitAppMounted(page, timeoutMs = 25000) {
  return waitPage(page, `
    const root = document.querySelector('#app');
    return Boolean(document.readyState !== 'loading' && root && root.children.length > 0);
  `, { timeoutMs, label: '应用挂载' })
}

function waitHomeUser(page, displayName, timeoutMs = 25000) {
  return waitPage(page, `
    return location.pathname === '/' && __hasText(${js(`当前用户：${displayName}`)});
  `, { timeoutMs, label: `首页用户 ${displayName}` })
}

// ---------------- 宿主侧临时服务端与 API ----------------

function closeServer(server) {
  return new Promise(resolve => {
    if (!server) return resolve()
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    try {
      server.close(() => finish())
      // 强制断开 WebView 的 keep-alive 连接，确保后续请求立即失败（真实模拟服务不可达）
      server.closeAllConnections?.()
    } catch {
      finish()
    }
    setTimeout(finish, 3000)
  })
}

function listenServer(server, port, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('测试服务端重新监听超时')), timeoutMs)
    const onErr = e => {
      clearTimeout(timer)
      reject(e)
    }
    server.once('error', onErr)
    server.listen(port, () => {
      clearTimeout(timer)
      server.removeListener('error', onErr)
      resolve()
    })
  })
}

async function startTestServer(root) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-emu-server-'))
  process.env.NODE_ENV = 'production'
  process.env.JWT_SECRET = 'emu-acceptance-jwt-secret-0123456789abcdef'
  process.env.MEDIA_SECRET = 'emu-acceptance-media-secret-0123456789abcdef'
  process.env.ADMIN_USERNAME = 'admin'
  process.env.ADMIN_PASSWORD = 'emu-admin-password-123'
  process.env.INITIAL_INVITATION_CODE = INVITE_CODE
  process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite')
  process.env.UPLOAD_DIR = path.join(tmp, 'uploads')
  process.env.MEDIA_BACKUP_DIR = path.join(tmp, 'media-archive')
  const appModule = await import(pathToFileURL(path.join(root, 'server/src/app.js')).href)
  const server = await appModule.startServer(TEST_SERVER_PORT)
  return { server, tmp }
}

async function hostApi(base, method, urlPath, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) {
    headers.Authorization = `Bearer ${token}`
    headers['X-Auth-Token'] = token
  }
  const res = await fetch(`${base}${urlPath}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
  let json = null
  try { json = await res.json() } catch { /* ignore */ }
  return { status: res.status, json }
}

async function hostRegister(base, user) {
  const res = await hostApi(base, 'POST', '/api/auth/register', {
    body: { username: user.username, displayName: user.displayName, password: user.password, invitationCode: INVITE_CODE }
  })
  if (res.status !== 200 || !res.json?.token) throw new Error(`宿主预置账号失败 ${user.username}: ${res.status} ${JSON.stringify(res.json)}`)
  return { token: res.json.token, userId: res.json.user.id, familyId: res.json.family.id, familyName: res.json.family.name, inviteCode: res.json.family.inviteCode }
}

async function hostSeedHeirloom(base, user, title, content) {
  const res = await hostApi(base, 'PUT', '/api/data/heirlooms', {
    token: user.token,
    body: {
      value: [{ id: 1, title, category: 'recipe', content, author_name: 'FamilyMember', created_at: '2026-12-18' }],
      baseVersion: null,
      expectedFamilyId: user.familyId
    }
  })
  if (res.status !== 200) throw new Error(`宿主预置家庭数据失败: ${res.status} ${JSON.stringify(res.json)}`)
}

// ---------------- 设备侧验收流程 ----------------

function record(checks, id, status, detail) {
  const name = (CHECKS.find(c => c[0] === id) || [id, id])[1]
  checks.push({ id, name, status, detail: detail == null ? '' : String(detail).slice(0, 1200) })
  console.log(`[android-emulator] ${status.toUpperCase()} ${id} - ${name}${detail ? ' | ' + String(detail).replace(/\s+/g, ' ').slice(0, 260) : ''}`)
}

class StepAbort extends Error {}

export function isAppProcessDeathMessage(msg) {
  return /应用进程尚未启动|连接 WebView DevTools 失败|CDP 连接已关闭|CDP 未连接|CDP WebSocket|Target closed/i.test(String(msg || ''))
}

// 应用进程消失且 logcat 无自身 FATAL、存在系统因 provider 进程死亡而回收应用的记录：
// 属于模拟器环境问题（如 API 34 GMS 自重启导致依赖 FontsProvider 的应用被系统回收），
// 允许对应验收项重新启动应用后重试一次；应用自身崩溃仍直接失败。
async function isSystemKilledWithoutAppCrash(device, msg) {
  if (!device || !isAppProcessDeathMessage(msg)) return false
  try {
    const pid = (device.shell(`pidof ${PKG}`).stdout || '').trim()
    if (pid) return false
    const log = device.logcat()
    if (/FATAL EXCEPTION[\s\S]{0,800}Process: com\.familyvault\.app/.test(log)) return false
    if (/Process: com\.familyvault\.app[\s\S]{0,800}FATAL EXCEPTION/.test(log)) return false
    return new RegExp(`Killing \\d+:${PKG.replace(/\./g, '\\.')}/[^\\n]*depends on provider`).test(log)
  } catch {
    return false
  }
}

async function step(checks, id, fn, opts = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const detail = await fn()
      record(checks, id, 'pass', detail || '')
      return true
    } catch (e) {
      const msg = e && e.message ? e.message : String(e)
      if (attempt === 1 && opts.retryOnSystemKill && await isSystemKilledWithoutAppCrash(opts.device, msg)) {
        console.log(`[android-emulator] 检测到应用被系统进程回收（非应用崩溃），2.5s 后重试检查 ${id}：${msg.slice(0, 120)}`)
        try {
          if (typeof opts.onRetry === 'function') await opts.onRetry()
        } catch { /* ignore */ }
        await sleep(2500)
        continue
      }
      record(checks, id, 'fail', msg)
      throw new StepAbort(`检查失败 ${id}：${msg}`)
    }
  }
}

// 从 focusInfo 文本解析系统当前焦点窗口：返回 null 表示系统未提供 mCurrentFocus 信息；
// 返回 'null' 表示系统明确报告当前无焦点窗口（mCurrentFocus=null）。
export function parseCurrentFocus(focusText) {
  const m = String(focusText || '').replace(/\s+/g, ' ').match(/mCurrentFocus=(Window\{[^}]*\}?|null)(?=\s|$)/)
  return m ? m[1] : null
}

// 应用是否处于可交互前台：以系统窗口焦点（mCurrentFocus 为本应用 MainActivity 窗口）证明。
// 仅看 ResumedActivity 不足以证明可交互：API 26 失败现场 dumpsys 同时出现
// ResumedActivity=com.familyvault.app/.MainActivity 与 mCurrentFocus=null（系统崩溃弹窗/窗口失焦），
// 此时 Capacitor 的 WebView 权限结果经 ActivityResultRegistry 派发仍会被延迟，getUserMedia 一直挂起。
// 仅当系统在所有 dumpsys 变体中都未提供 mCurrentFocus 信息时，才退化为 ResumedActivity 判定。
export function isAppInForeground(device) {
  const raw = device.focusInfo()
  const cur = parseCurrentFocus(raw)
  if (cur === null) {
    return raw.split(/\r?\n/).some(l => /(mResumedActivity|ResumedActivity)\b/.test(l) && /com\.familyvault\.app\/\.MainActivity/.test(l))
  }
  return /^Window\{[^}]*com\.familyvault\.app\/com\.familyvault\.app\.MainActivity/.test(cur)
}

// 关闭系统崩溃/无响应弹窗（API 26 旧模拟器 SystemUI 崩溃弹窗会遮挡并抢占前台焦点）。
// 第四十六阶段起统一委托 dismissSystemUiCrashDialogOnce：只点击 Close app/OK（或返回键 +
// CLOSE_SYSTEM_DIALOGS），不再提供 Wait（保留崩溃进程）且绝不 force-stop SystemUI。
async function dismissSystemCrashDialogs(device, maxRounds = 2) {
  let dismissed = 0
  for (let i = 0; i < maxRounds; i += 1) {
    let nodes = []
    try { nodes = device.uiDump() } catch { break }
    const result = dismissSystemUiCrashDialogOnce(device, nodes)
    if (!result.acted) break
    dismissed += 1
    await sleep(450)
  }
  return dismissed
}

// 解析 dumpsys 中的锁屏状态：true/false；无法读取或字段不存在时返回 null（不猜测）。
export function parseKeyguardShowing(text) {
  const m = String(text || '').replace(/\s+/g, ' ').match(/m(?:KeyguardShowing|ShowingLockscreen)=(true|false)/)
  return m ? m[1] === 'true' : null
}

// 读取系统当前是否显示锁屏：先查 Activity 栈的 KeyguardController，再回退窗口策略。
// 只读诊断；读取失败返回 null，由后续窗口焦点/app start 结果最终判定，不把“未知”当作“已解锁”。
export function isKeyguardShowing(device) {
  const probes = [
    'dumpsys activity activities | grep -E "mKeyguardShowing|mShowingLockscreen"',
    'dumpsys window policy | grep -E "mKeyguardShowing|mShowingLockscreen"'
  ]
  for (const cmd of probes) {
    try {
      const value = parseKeyguardShowing(String(device.shell(cmd).stdout || ''))
      if (value !== null) return value
    } catch { /* 继续下一个只读探针 */ }
  }
  return null
}

// 唤醒并解锁可能处于休眠/锁屏遮挡的设备：API 26 上 adb shell(uid 2000) 没有 CONTROL_KEYGUARD 权限，
// 历史实现使用的 `wm dismiss-keyguard` 会被 WindowManager 以 Permission Denial 拒绝（第四十四阶段失败
// 现场已证实：keyguard 实际仍显示，重复 am start 只会超时）。这里改为与真实用户输入等价的幂等操作：
// KEYCODE_WAKEUP(224) → MENU 键(82，Android 8 非安全锁屏可解锁) → 仍显示锁屏时按屏幕尺寸上滑并再次 MENU。
// 不修改系统设置、不授予额外权限、不放宽前台判定；是否真正进入可交互前台仍由 mCurrentFocus 严格证明。
export function wakeDeviceForInteraction(device) {
  try { device.keyevent(224) } catch { /* 设备不支持 KEYCODE_WAKEUP 时忽略，仍由后续焦点校验兜底 */ }
  let showing = isKeyguardShowing(device)
  if (showing === false) return
  try { device.keyevent(82) } catch { /* 锁屏键注入失败仍尝试上滑兜底 */ }
  showing = isKeyguardShowing(device)
  if (showing !== true) return
  try {
    const sizeOut = String(device.shell('wm size').stdout || '')
    const m = /Override size:\s*(\d+)x(\d+)/.exec(sizeOut) || /Physical size:\s*(\d+)x(\d+)/.exec(sizeOut)
    if (m) {
      const w = Number(m[1])
      const h = Number(m[2])
      if (w > 0 && h > 0) {
        device.shell(`input swipe ${Math.round(w / 2)} ${Math.round(h * 0.82)} ${Math.round(w / 2)} ${Math.round(h * 0.22)} 200`)
      }
    }
  } catch { /* 上滑失败不单独抛出，交给最终焦点/锁屏诊断 */ }
  try { device.keyevent(82) } catch { /* 仍由最终焦点校验判定 */ }
}

// ================= 第四十六阶段：API 26 SystemUI 崩溃循环状态机 =================
// 真实运行证据（R44 attempt 8 / R45 Run 52307923176、52312484195、52318198890）：
// - API 26 模拟器在权限弹窗触发 keyguard occluded 变化时，SystemUI 必现 NPE
//   （NavigationBarFragment.onKeyguardOccludedChanged 空引用）；权限弹窗存在期间 AMS 会每 ~1s
//   重启 SystemUI 并再次崩溃，弹出 "System UI has stopped" 遮挡权限弹窗。
// - R45 的修复在权限循环内每次关闭崩溃弹窗后对 SystemUI 执行 force-stop；当该命令
//   恰好命中 AMS 刚 fork、尚未把服务挂到 ProcessRecord 上的新 SystemUI 进程时，会留下
//   「进程存活（pidof 有值）但 SystemUIService/KeyguardService 已被剥离」的僵尸进程：
//   状态栏/KeyguardService 永久缺失、mKeyguardShowing 卡在 true、mCurrentFocus=null，应用随后反复 ANR。
// - 第四十六阶段：脚本对 SystemUI 不再执行任何 force-stop。崩溃弹窗只点击 Close app（由系统结束
//   崩溃进程并调度重启）；恢复判定改为读取 `dumpsys activity services com.android.systemui`，
//   只有在同一 SystemUI 进程（pid + ProcessRecord 哈希）上同时观察到 SystemUIService 运行、
//   KeyguardService 的 bind 已 received（实际连接）且跨 settle 窗口稳定时，才判定恢复成功。
//   进程重启（starting/restarting）、PID 复用（同 pid 不同 ProcessRecord 哈希）、进程存活但
//   服务未绑定（process-only）、服务记录存在但 Keyguard 未连接（service-unbound）、崩溃循环
//   （多次出现不同 pid/ProcessRecord）分别被识别为不同状态，恢复失败一律如实返回 false。
export const SYSTEM_UI_PROBE_CMD = 'pidof com.android.systemui; echo __FV_SYSTEMUI_SERVICES__; dumpsys activity services com.android.systemui'

// 解析 `dumpsys activity services com.android.systemui`：提取 SystemUIService 与 KeyguardService
// 两条 ServiceRecord 的 app 进程（ProcessRecord 哈希 + pid）及绑定状态。
// 字段缺失返回 null（不猜测为 true）；输出为空/无记录时两个服务均为 null。
// 进程字段兼容不同 Android 版本的 ProcessRecord 打印格式：
//   app=ProcessRecord{<hash> <pid>:com.android.systemui/u0a28}
//   app=ProcessRecord{<hash> com.android.systemui/10028 pid=<pid>}
export function parseSystemUiServiceDump(text) {
  const result = { systemUi: null, keyguard: null }
  const blocks = String(text || '').split(/\r?\n(?=\s*\* ServiceRecord\{)/)
  for (const block of blocks) {
    const head = block.match(/\* ServiceRecord\{[^}]*?\s(com\.android\.systemui\/[^\s}]+)\}/)
    if (!head) continue
    const component = head[1]
    const kind = /KeyguardService$/.test(component)
      ? 'keyguard'
      : (/SystemUIService$/.test(component) ? 'systemUi' : null)
    if (!kind) continue
    const appBlock = block.match(/app=ProcessRecord\{([0-9a-fA-F]+)\s+([^}]*)\}/)
    let appPid = ''
    let processRecordHash = ''
    if (appBlock && /com\.android\.systemui\//.test(appBlock[2])) {
      const inner = appBlock[2]
      const pidPrefix = inner.match(/^(\d+):com\.android\.systemui\//)
      const pidField = inner.match(/\bpid=(\d+)\b/)
      processRecordHash = appBlock[1].toLowerCase()
      appPid = pidPrefix ? pidPrefix[1] : (pidField ? pidField[1] : '')
    }
    const boolFlag = (re) => {
      const m = block.match(re)
      return m ? m[1] === 'true' : null
    }
    result[kind] = {
      component,
      appPid,
      processRecordHash,
      restarting: boolFlag(/\brestarting=(true|false)\b/),
      requested: boolFlag(/\brequested=(true|false)\b/),
      received: boolFlag(/\breceived=(true|false)\b/),
      hasBound: boolFlag(/\bhasBound=(true|false)\b/)
    }
  }
  return result
}

// 由 pidof 与 ServiceRecord 解析结果归类 SystemUI 状态（导出供单测与竞态回归）：
// - bound：SystemUIService 与 KeyguardService 均已挂到当前 pid，且 KeyguardService 绑定已 received；
// - service-unbound：至少一个服务挂在当前 pid，但 KeyguardService 尚未完成绑定（requested/received 未齐）；
// - starting / restarting：有新 pid 但服务记录尚未挂到它，或进程不在而服务记录仍待 AMS 重启；
// - process-only：pid 存活但两个服务均无记录（R45 僵尸/服务被剥离态，绝不算恢复）；
// - unverified：dumpsys 无法读取（无法核实服务绑定，fail-closed，不算恢复）；
// - dead：无进程也无服务记录。
export function classifySystemUiProbe({ pids = [], services = {}, dumpReadable = true } = {}) {
  const list = pids.map(p => String(p)).filter(Boolean)
  const pid = list.length ? list[0] : ''
  const sys = services.systemUi || null
  const kg = services.keyguard || null
  const hashFor = svc => (svc && svc.appPid === pid && svc.processRecordHash) ? svc.processRecordHash : ''
  const base = {
    pid,
    pids: list,
    systemUiService: sys,
    keyguardService: kg,
    processRecordHash: hashFor(kg) || hashFor(sys) || '',
    dumpReadable: dumpReadable === true,
    state: 'dead',
    detail: ''
  }
  const sysApp = Boolean(sys && sys.appPid && sys.appPid === pid && sys.restarting !== true)
  const kgApp = Boolean(kg && kg.appPid && kg.appPid === pid && kg.restarting !== true)
  // 绑定已实际建立：start 路径的 received=true 或 bind 路径的 hasBound=true；两者皆 false/缺失一律视为未绑定。
  const kgConnected = kg ? (kg.received === true || kg.hasBound === true) : false
  const kgBound = Boolean(kgApp && kgConnected)
  const servicesAny = Boolean(sys || kg)
  if (!base.dumpReadable) {
    return { ...base, state: pid ? 'unverified' : 'dead', detail: pid ? 'dumpsys 服务状态无法读取（fail-closed）' : '无 SystemUI 进程' }
  }
  if (list.length > 1) {
    return { ...base, state: 'starting', detail: `pidof 返回多个 SystemUI 进程（${list.join(',')}），进程处于重启重叠` }
  }
  if (!pid) {
    if (servicesAny) return { ...base, state: 'restarting', detail: 'SystemUI 进程不在，但服务记录仍存在（AMS 已调度重启）' }
    return { ...base, state: 'dead', detail: '无 SystemUI 进程，也无服务记录' }
  }
  if (sysApp && kgBound) {
    return { ...base, state: 'bound', detail: `SystemUIService 与 KeyguardService 已绑定到 pid=${pid}` }
  }
  if (sysApp || kgApp) {
    const detail = sysApp
      ? `KeyguardService 尚未完成绑定（pid=${pid}，requested=${kg ? kg.requested : 'missing'}，received=${kg ? kg.received : 'missing'}，hasBound=${kg ? kg.hasBound : 'missing'}）`
      : `SystemUIService 未挂到当前进程（pid=${pid}），KeyguardService appPid=${kg ? (kg.appPid || 'none') : 'none'}`
    return { ...base, state: 'service-unbound', detail }
  }
  if (servicesAny) {
    return {
      ...base,
      state: 'starting',
      detail: `服务记录存在但未挂到当前进程（pid=${pid}，SystemUIService appPid=${sys ? (sys.appPid || 'none') : 'none'}，KeyguardService appPid=${kg ? (kg.appPid || 'none') : 'none'}）`
    }
  }
  return { ...base, state: 'process-only', detail: `pid=${pid} 存活，但 SystemUIService/KeyguardService 均无服务记录（进程存在但服务不存在）` }
}

// 单次探测 SystemUI：一次 adb shell 同时取 pidof 与 dumpsys activity services（减少往返）；
// 任何 adb 失败/输出不可用均归类为 unverified/dead，绝不把未知当已恢复。
export function probeSystemUiState(device) {
  let out = ''
  let status = 0
  try {
    const r = device.shell(SYSTEM_UI_PROBE_CMD)
    out = String(r && r.stdout || '')
    status = r && typeof r.status === 'number' ? r.status : 0
  } catch {
    return classifySystemUiProbe({ pids: [], services: {}, dumpReadable: false })
  }
  const marker = '__FV_SYSTEMUI_SERVICES__'
  const idx = out.indexOf(marker)
  if (idx < 0) {
    const pids = out.trim().split(/\s+/).filter(p => /^\d+$/.test(p))
    return classifySystemUiProbe({ pids, services: {}, dumpReadable: false })
  }
  const pids = out.slice(0, idx).trim().split(/\s+/).filter(p => /^\d+$/.test(p))
  const dumpText = out.slice(idx + marker.length)
  const dumpReadable = status === 0
  const services = dumpReadable ? parseSystemUiServiceDump(dumpText) : { systemUi: null, keyguard: null }
  return classifySystemUiProbe({ pids, services, dumpReadable })
}

export function detectCrashDialogNodes(nodes) {
  const texts = (Array.isArray(nodes) ? nodes : []).map(n => String(n.text || n.desc || ''))
  return texts.some(t => /System UI has stopped|System UI isn't responding|System UI keeps stopping|isn't responding|Application Error/i.test(t))
}

// 关闭一次系统崩溃/ANR 弹窗（仅点击 Close app/OK 或发送返回键 + CLOSE_SYSTEM_DIALOGS）。
// 绝不 force-stop SystemUI：点击 Close app 由系统结束「已崩溃的旧进程」并让 AMS 调度重启，
// 不会波及 AMS 刚 fork 的新进程；「Wait/等待」被排除（保留崩溃进程会阻止重启与恢复）。
export function dismissSystemUiCrashDialogOnce(device, nodes) {
  const list = Array.isArray(nodes) ? nodes : []
  if (!detectCrashDialogNodes(list)) return { acted: false, reason: 'no-crash-dialog' }
  const closeBtn = list.find(n => /^(Close app|关闭应用|OK|确定|关闭)$/i.test(String(n.text || n.desc || '').trim()))
  if (closeBtn && closeBtn.center) {
    try {
      device.tap(closeBtn.center[0], closeBtn.center[1])
    } catch {
      return { acted: false, reason: 'tap-failed' }
    }
    return { acted: true, action: `tap(${closeBtn.center[0]},${closeBtn.center[1]})`, button: String(closeBtn.text || closeBtn.desc || '') }
  }
  try { device.keyevent(4) } catch { /* ignore */ }
  try { device.shell('am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS') } catch { /* ignore */ }
  return { acted: true, action: 'keyevent4+broadcast' }
}

// 仅在焦点提示可能是系统异常弹窗（或焦点缺失）时才做较慢的 uiautomator dump；
// 应用窗口/权限弹窗在前台时不做无谓 dump，避免拖慢恢复等待。
export function dismissSystemUiCrashDialogIfPresent(device) {
  let focus = ''
  try { focus = String(typeof device.focusInfo === 'function' ? device.focusInfo() : '') } catch { focus = '' }
  const likelyCrash = /Application Error|System UI|systemui|isn't responding|not responding/i.test(focus)
  if (!likelyCrash && /mCurrentFocus=Window\{/.test(focus)) return { acted: false, reason: 'focus-not-crash-dialog' }
  let nodes = []
  try { nodes = device.uiDump() } catch { return { acted: false, reason: 'dump-failed' } }
  return dismissSystemUiCrashDialogOnce(device, nodes)
}

// 点击录音后等待系统权限申请弹窗的状态机（API 26 上同时处理 "System UI has stopped" 崩溃弹窗）：
// - 只在窗口焦点指向权限控制器/系统异常弹窗（或每 5 轮）时做 uiautomator dump，避免高频 dump 干扰；
// - 遇到崩溃弹窗时只点击 Close app（或返回键 + CLOSE_SYSTEM_DIALOGS），绝不 force-stop SystemUI
//   （force-stop 可能命中 AMS 刚 fork 的新进程，留下无服务僵尸进程——R45 三次真实失败根因）；
// - 每次崩溃弹窗事件记录一次 SystemUI 服务绑定状态（pidof + dumpsys activity services），用于
//   区分进程重启 / 崩溃循环 / 僵尸态，并作为失败诊断输出；
// - 关闭崩溃弹窗后立即 dump 一次以抓住下方权限弹窗可见窗口；若权限控制器已不在前台则重新点击录音。
export async function waitForPermissionDialog(device, { maxRounds = 50, pollMs = 350, reclick = null } = {}) {
  const stats = {
    crashDialogEvents: 0,
    crashDialogsDismissed: 0,
    reclickCount: 0,
    lastDismiss: 'none',
    systemUiStates: [],
    crashLoop: false,
    processWithoutServicesSeen: false
  }
  let dialogNodes = []
  let dialogDetected = false
  for (let i = 0; i < maxRounds; i += 1) {
    await sleep(pollMs)
    const focus = device.focusInfo()
    const interesting = /GrantPermissionsActivity|permissioncontroller|packageinstaller|Application Error|systemui|not responding/i.test(focus)
    if (!interesting && i % 5 !== 0) continue
    dialogNodes = device.uiDump()
    if (detectCrashDialogNodes(dialogNodes)) {
      stats.crashDialogEvents += 1
      if (stats.systemUiStates.length < 40) {
        try {
          const probe = probeSystemUiState(device)
          stats.systemUiStates.push({ round: i + 1, state: probe.state, pid: probe.pid, processRecordHash: probe.processRecordHash })
          const pids = new Set(stats.systemUiStates.map(s => s.pid).filter(Boolean))
          if (pids.size >= 3) stats.crashLoop = true
          if (probe.state === 'process-only') stats.processWithoutServicesSeen = true
        } catch { /* 诊断探测失败不影响弹窗处理流程 */ }
      }
      const dismissed = dismissSystemUiCrashDialogOnce(device, dialogNodes)
      if (dismissed.acted) {
        stats.crashDialogsDismissed += 1
        stats.lastDismiss = dismissed.action
      }
      // 关闭后尽快 dump：API 26 上 SystemUI 约每 1s 重启并崩溃，需抓住崩溃弹窗关闭后权限弹窗可见的窗口。
      await sleep(500)
      const after = device.uiDump()
      if (findDialogAction(after, 'allow') || findDialogAction(after, 'deny')) {
        dialogNodes = after
        dialogDetected = true
        break
      }
      // 仅当权限控制器已不在前台时才重新点击录音，避免重复触发权限请求
      if (!/packageinstaller|permissioncontroller/i.test(device.focusInfo())) {
        try {
          if (typeof reclick === 'function' && (await reclick()) !== false) stats.reclickCount += 1
        } catch { /* ignore */ }
      }
      continue
    }
    if (findDialogAction(dialogNodes, 'allow') || findDialogAction(dialogNodes, 'deny')) {
      dialogDetected = true
      break
    }
  }
  return { dialogDetected, dialogNodes, stats }
}

// 恢复失败归类（导出供单测）：区分 PID 复用、崩溃循环、进程存活但服务不存在、服务未绑定、
// 无进程、服务状态不可读与一般超时；绝不把任何非 bound 状态当作恢复成功。
export function classifySystemUiRecoveryFailure(observations, { pidReuseDetected = false } = {}) {
  const list = Array.isArray(observations) ? observations : []
  const states = list.map(o => o.state)
  const pids = new Set(list.map(o => o.pid).filter(Boolean))
  const generations = new Set(list.filter(o => o.pid).map(o => `${o.pid}|${o.processRecordHash || ''}`))
  if (pidReuseDetected) return 'pid-reuse'
  // 崩溃循环：等待窗口内观测到多个不同的 SystemUI 进程代际（同一 pid 的重启由 pidReuseDetected 单独归类）。
  // 不要求必须观测到 3 代及以上：重负载下窗口内可能只完成 2 次探测，2 个不同 (pid, ProcessRecord) 已足以证明
  // SystemUI 在等待期间被反复重建，不应退化为较弱的 service-unbound。
  if (generations.size >= 3 || (generations.size >= 2 && pids.size >= 2) || (states.some(s => s === 'bound') && pids.size >= 2)) return 'crash-loop'
  if (states.some(s => s === 'process-only')) return 'process-without-services'
  if (states.some(s => s === 'service-unbound')) return 'service-unbound'
  if (pids.size === 0) return states.some(s => s === 'restarting') ? 'restarting' : 'no-process'
  if (states.some(s => s === 'unverified')) return 'unverified'
  if (states.some(s => s === 'starting' || s === 'restarting')) return 'restarting'
  return 'timeout'
}

function describeSystemUiRecoveryFailure(reason, observations, lastProbe, pidReuseDetected) {
  const list = Array.isArray(observations) ? observations : []
  const pids = [...new Set(list.map(o => o.pid).filter(Boolean))]
  const tail = list.slice(-4).map(o => `${o.state}:${o.pid || '-'}`).join(' → ')
  const label = {
    'pid-reuse': '检测到 PID 复用（同一 pid 对应不同 SystemUI ProcessRecord）',
    'crash-loop': '检测到 SystemUI 崩溃循环（等待期间多次出现新的进程/绑定后再次崩溃）',
    'process-without-services': 'SystemUI 进程存活但 SystemUIService/KeyguardService 不存在（服务被剥离的僵尸态）',
    'service-unbound': 'SystemUIService/KeyguardService 未完成绑定到当前 SystemUI 进程',
    'no-process': '等待期间始终没有 SystemUI 进程',
    unverified: '无法读取 SystemUI 服务绑定状态（dumpsys 不可用）',
    restarting: 'SystemUI 处于重启/启动中，服务未挂接完成',
    timeout: '等待超时'
  }[reason] || reason
  return `${label}（最近状态：${tail || '无'}；观测到 pid：${pids.join(',') || '无'}${pidReuseDetected ? '；PID 复用' : ''}${lastProbe && lastProbe.detail ? `；最后诊断：${lastProbe.detail}` : ''}）`
}

// 权限弹窗验证结束后确认 SystemUI 恢复（仅 API 26 调用）：
// 1. 不修改 SystemUI 的启用状态（第四十六阶段起不再 pm disable/enable；真实日志已证明 disable 不能阻止
//    AMS 重启 SystemUI，只会制造“停用后无法重新拉起”的恢复风险）；
// 2. 等待 SystemUIService 与 KeyguardService 稳定绑定到同一存活 SystemUI 进程（跨 settleMs 复核），
//    判定依据完全来自 `dumpsys activity services` 的实际服务/绑定状态，不只看 pidof；
// 3. 进程未绑定时只关闭系统崩溃弹窗（Close app，由 AMS 重启已崩溃的进程），绝不 force-stop SystemUI；
// 4. 超时/崩溃循环/僵尸/未绑定/无法核实一律返回 { ok:false, reason, message }，由调用方明确判失败。
export async function restoreSystemUiAfterPermissionStep(device, {
  maxWaitMs = 12000,
  intervalMs = 400,
  settleMs = 1200,
  dismissDialogs = true
} = {}) {
  const startedAt = Date.now()
  const observations = []
  const pidHashes = new Map()
  let pidReuseDetected = false
  let crashDialogsDismissed = 0
  const deadline = startedAt + maxWaitMs
  let boundSignature = ''
  let boundSince = 0
  let lastProbe = null
  for (;;) {
    const probe = probeSystemUiState(device)
    lastProbe = probe
    if (probe.pid && probe.processRecordHash) {
      const prev = pidHashes.get(probe.pid)
      if (prev && prev !== probe.processRecordHash) { probe.pidReused = true; pidReuseDetected = true }
      if (!prev) pidHashes.set(probe.pid, probe.processRecordHash)
    }
    observations.push({
      at: Date.now() - startedAt,
      state: probe.state,
      pid: probe.pid,
      processRecordHash: probe.processRecordHash,
      pidReused: probe.pidReused === true,
      detail: probe.detail
    })
    if (probe.state === 'bound') {
      const signature = `${probe.pid}:${probe.processRecordHash}`
      if (boundSignature !== signature) {
        boundSignature = signature
        boundSince = Date.now()
      } else if (Date.now() - boundSince >= settleMs) {
        const confirm = probeSystemUiState(device)
        if (confirm.state === 'bound' && confirm.pid === probe.pid && confirm.processRecordHash === probe.processRecordHash) {
          return {
            ok: true,
            reason: 'bound',
            pid: confirm.pid,
            observations,
            pidReuseDetected,
            crashDialogsDismissed,
            message: `SystemUIService 与 KeyguardService 已稳定绑定到 pid=${confirm.pid}`
          }
        }
        boundSignature = ''
        boundSince = 0
      }
    } else {
      boundSignature = ''
      boundSince = 0
      if (dismissDialogs) {
        const dismissed = dismissSystemUiCrashDialogIfPresent(device)
        if (dismissed.acted) crashDialogsDismissed += 1
      }
    }
    if (Date.now() >= deadline) break
    await sleep(intervalMs)
  }
  const reason = classifySystemUiRecoveryFailure(observations, { pidReuseDetected })
  return {
    ok: false,
    reason,
    pid: lastProbe ? lastProbe.pid : '',
    observations,
    pidReuseDetected,
    crashDialogsDismissed,
    message: describeSystemUiRecoveryFailure(reason, observations, lastProbe, pidReuseDetected)
  }
}

// 有限次 SystemUI 恢复确认：每次都是独立的完整观测窗口（等待服务绑定/关闭崩溃弹窗），最多 maxAttempts 次，
// 全部失败时返回最后一次失败及每次尝试摘要；任一时刻确认 bound 立即成功。不做无限重试、不延长单次超时。
export async function resolveSystemUiRecovery(device, {
  maxAttempts = 2,
  retryGapMs = 1500,
  maxWaitMs = 12000,
  intervalMs = 400,
  settleMs = 1200,
  dismissDialogs = true
} = {}) {
  const attempts = []
  let last = null
  let totalDismissed = 0
  for (let i = 0; i < maxAttempts; i += 1) {
    const r = await restoreSystemUiAfterPermissionStep(device, { maxWaitMs, intervalMs, settleMs, dismissDialogs })
    last = r
    totalDismissed += Number(r.crashDialogsDismissed) || 0
    const obs = Array.isArray(r.observations) ? r.observations : []
    attempts.push({
      attempt: i + 1,
      ok: r.ok === true,
      reason: r.reason,
      pid: r.pid || '',
      pidReuseDetected: r.pidReuseDetected === true,
      crashDialogsDismissed: Number(r.crashDialogsDismissed) || 0,
      lastStates: obs.slice(-6).map(o => `${o.state}:${o.pid || '-'}`).join(' → ')
    })
    if (r.ok) {
      return {
        ok: true,
        reason: r.reason,
        pid: r.pid,
        message: r.message,
        observations: r.observations,
        pidReuseDetected: r.pidReuseDetected,
        crashDialogsDismissed: totalDismissed,
        attempts
      }
    }
    if (i + 1 < maxAttempts) await sleep(retryGapMs)
  }
  const base = last || { reason: 'timeout', pid: '', observations: [], pidReuseDetected: false, message: '未执行 SystemUI 恢复确认' }
  return {
    ...base,
    ok: false,
    crashDialogsDismissed: totalDismissed,
    attempts,
    message: `${base.message}（共尝试 ${attempts.length} 次）`
  }
}

// 采集交互前台的系统状态摘要（仅诊断用，不参与通过判定）：电源/锁屏/Activity 栈状态，
// 用于区分“屏幕休眠”“锁屏遮挡”“Activity 栈/焦点卡死”等不同失败原因。
export function collectInteractionDiagnostics(device) {
  const grab = (cmd, re, max = 360) => {
    try {
      const out = String(device.shell(cmd).stdout || '')
      const lines = out.split(/\r?\n/).map(l => l.trim()).filter(l => l && (!re || re.test(l)))
      return lines.join(' | ').replace(/\s+/g, ' ').slice(0, max)
    } catch { return '' }
  }
  return {
    power: grab('dumpsys power', /mWakefulness=|mScreenOn|Display Power|mHoldingDisplay|mUserActivitySummary/),
    policy: grab('dumpsys window policy', /mAwake|mScreenOn|mKeyguard|mShowingLockscreen|mOccluded|mScreenLocked|mInteractive|mBootMessageNeedsHiding/, 420),
    activity: grab('dumpsys activity activities', /ResumedActivity|mResumedActivity|mLastPausedActivity|mPausingActivity|mSleeping|mStoppingActivities|mFocusedStack|Keyguard/, 480)
  }
}

// 需要真实用户交互（如授权后点击录音）前，把应用稳定带到可交互前台：
// 唤醒屏幕/收起锁屏 → 关闭系统崩溃弹窗 → am start 把既有任务带回前台
// （相当于用户切回应用，不重启进程、不重建页面、不修改应用行为）→ 以系统窗口焦点确认真正可交互，
// 并观察短暂稳定窗口。
// 第四十六阶段：脚本对 SystemUI 不再执行任何 force-stop。verifySystemUi=true（API 26）时，进入前台前
// 先经有限次服务绑定确认（SystemUIService 与 KeyguardService 挂到同一存活 SystemUI 进程且跨 settle 稳定），
// 未确认恢复直接明确失败，不以“交由 finally 复核”的注释放行；最终前台判定仍以 mCurrentFocus 严格证明。
export async function prepareAppInteraction(device, { verifySystemUi = false, label = '应用可交互前台', maxRounds = 5, settleDelayMs = 800, recoveryOptions = {} } = {}) {
  let dismissed = 0
  let woke = 0
  let systemUiNote = ''
  if (verifySystemUi) {
    const recovered = await resolveSystemUiRecovery(device, { maxAttempts: 2, retryGapMs: 1500, ...recoveryOptions })
    if (!recovered.ok) {
      const probe = probeSystemUiState(device)
      const keyguardShowing = isKeyguardShowing(device)
      throw new Error(`SystemUI 恢复失败（${recovered.reason}），无法确认可交互前台（${label}）：${recovered.message}；尝试=${recovered.attempts.map(a => `#${a.attempt}:${a.reason}@${a.lastStates}`).join(' / ')}；SystemUI state=${probe.state} pid=${probe.pid || 'none'}；锁屏显示=${keyguardShowing === null ? 'unknown' : keyguardShowing}`)
    }
    systemUiNote = `SystemUI 已确认恢复：${recovered.message}；`
  }
  for (let round = 0; round < maxRounds; round += 1) {
    if (isAppInForeground(device)) {
      const n = await dismissSystemCrashDialogs(device, 1)
      dismissed += n
      if (n === 0 && isAppInForeground(device)) return { dismissed, rounds: round + 1 }
      continue
    }
    dismissed += await dismissSystemCrashDialogs(device, 2)
    if (round === 2 || round === 3) {
      // 切到桌面再切回（等价用户按 Home 后回到应用），尝试重置卡住的 Activity 栈/焦点状态
      try { device.keyevent(3) } catch { /* ignore */ }
      await sleep(Math.min(600, settleDelayMs))
    }
    wakeDeviceForInteraction(device)
    woke += 1
    try { device.startApp(20000) } catch { /* 交下一轮重试并给出最终状态诊断（单轮 20s 上限，避免 am start -W 在锁屏态长时间挂起） */ }
    await sleep(settleDelayMs)
    if (isAppInForeground(device)) {
      // 短暂观察窗口：确认没有新的系统崩溃弹窗在 am start 后立即重新抢占焦点
      await sleep(settleDelayMs)
      if (isAppInForeground(device)) return { dismissed, rounds: round + 1 }
    }
  }
  const sysUiProbe = probeSystemUiState(device)
  const diag = collectInteractionDiagnostics(device)
  const keyguardShowing = isKeyguardShowing(device)
  throw new Error(`无法把应用稳定带到可交互前台（${label}；关闭系统崩溃弹窗 ${dismissed} 次；唤醒/Home 重置尝试 ${woke} 次；${systemUiNote}SystemUI state=${sysUiProbe.state} pid=${sysUiProbe.pid || 'none'}；锁屏显示=${keyguardShowing === null ? 'unknown' : keyguardShowing}；电源：${diag.power || 'n/a'}；窗口策略：${diag.policy || 'n/a'}；Activity：${diag.activity || 'n/a'}；焦点：${device.focusInfo().replace(/\s+/g, ' ').slice(0, 240)}）`)
}

async function launchFresh(device, localPort, mountTimeout = 30000) {
  device.forceStop()
  await sleep(900)
  const startOut = device.startApp()
  const page = new WebViewPage(device, localPort)
  await page.connect(45000)
  try {
    await waitAppMounted(page, mountTimeout)
  } catch (e) {
    e.page = page
    throw e
  }
  return { page, startOut }
}

// 注意：content://media/external/images/media 集合已限定为图片，不具备 Files 集合的 media_type 列，
// 投影中包含 media_type 会导致 IllegalArgumentException: Invalid column media_type。
const MEDIA_PROJECTION_FULL = '_id:_display_name:_data:relative_path:mime_type:is_pending:is_trashed:volume_name:generation_modified:_size:width:height'
const MEDIA_PROJECTION_API29 = '_id:_display_name:_data:relative_path:mime_type:is_pending:volume_name:_size'
const MEDIA_PROJECTION_LEGACY = '_id:_display_name:_data:mime_type:_size'

export function mediaQueryProjectionForApi(apiLevel) {
  const api = Number(apiLevel) || 0
  if (api >= 30) return MEDIA_PROJECTION_FULL
  if (api >= 29) return MEDIA_PROJECTION_API29
  return MEDIA_PROJECTION_LEGACY
}

function queryMediaFixture(device, fileName, apiLevel) {
  const projection = mediaQueryProjectionForApi(apiLevel)
  const res = device.shell(`content query --uri content://media/external/images/media --projection ${projection} --where "_display_name='${fileName}'"`)
  const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
  return { projection, raw, rows: parseContentQueryRows(res.stdout || '') }
}

/**
 * 轮询等待测试夹具在 MediaStore 中具备 PhotoPicker 可同步的完整元数据，并连续两次读到相同签名
 * （_id/generation_modified/_size 稳定），避免扫描事务尚未提交就打开选择器。
 */
async function waitForMediaFixtureIndexed(device, { fileName, expectedBytes, apiLevel = 0, timeoutMs = 30000, intervalMs = 700 } = {}) {
  const api = Number(apiLevel) || 0
  const deadline = Date.now() + timeoutMs
  let last = { projection: mediaQueryProjectionForApi(api), raw: '', rows: [], eval: { ready: false, reason: 'not-started' } }
  let stableSig = null
  let stableCount = 0
  while (Date.now() < deadline) {
    const q = queryMediaFixture(device, fileName, api)
    const evaluation = evaluateMediaIndexRows(q.rows, { fileName, expectedBytes, apiLevel: api })
    last = { ...q, eval: evaluation }
    if (evaluation.ready) {
      const sig = q.rows
        .filter(r => r && r._display_name === fileName)
        .map(r => `${r._id || ''}:${r.generation_modified || ''}:${r._size || ''}`)
        .sort()
        .join('|')
      if (sig === stableSig) stableCount += 1
      else { stableSig = sig; stableCount = 1 }
      if (stableCount >= 2) return { ready: true, stableCount, ...q, eval: evaluation }
    } else {
      stableSig = null
      stableCount = 0
    }
    await sleep(intervalMs)
  }
  return { ready: false, stableCount, ...last }
}

// 将真实 PNG 测试夹具推送到设备 Download/DCIM 目录，并可靠建立 MediaStore 索引，供系统文件选择器真实选取。
// 根因（第二十七阶段）：Android 14 的 PhotoPicker 打开时只在本地同步一次 MediaStore；若此时后台扫描尚未提交
// （generation_modified=0 / 元数据未就绪），选择器会缓存空列表且不再自动刷新。故这里同步调用 scan_file 并等待索引就绪。
export async function pushChooserFixture(device, outDir, apiLevel = 0) {
  const api = Number(apiLevel) || 0
  const localPath = path.join(outDir, CHOOSER_FIXTURE_NAME)
  fs.writeFileSync(localPath, PNG_BYTES)
  device.shell('mkdir -p /sdcard/Download')
  const r = device.adb(['push', localPath, CHOOSER_REMOTE_PATH], { timeout: 60000 })
  if (r.status !== 0) throw new Error(`推送系统选择器测试图片失败：${`${r.stdout || ''}\n${r.stderr || ''}`.slice(0, 300)}`)
  device.shell(`chmod 644 ${CHOOSER_REMOTE_PATH}`)
  const dcimPath = `/sdcard/DCIM/${CHOOSER_FIXTURE_NAME}`
  device.shell('mkdir -p /sdcard/DCIM')
  const dcimPush = device.adb(['push', localPath, dcimPath], { timeout: 60000 })
  if (dcimPush.status === 0) device.shell(`chmod 644 ${dcimPath}`)
  const targets = [CHOOSER_REMOTE_PATH, ...(dcimPush.status === 0 ? [dcimPath] : [])]
  // scan_file 的参数即文件路径（MediaProvider 的 FileUtils.getCanonicalFile 统一为 /storage/emulated/0/...）。
  const syncScan = []
  for (const p of targets) {
    const out = device.shell(`content call --uri content://media --method scan_file --arg ${p}`)
    syncScan.push(`${p}: ${(out.stdout || '').trim()} ${(out.stderr || '').trim()}`.trim().slice(0, 200))
  }
  // scan_volume 的 arg 参数是卷名（external_primary），不是 key=value 形式；旧版系统不支持时忽略失败。
  device.shell('content call --uri content://media --method scan_volume --arg external_primary')

  let wait = await waitForMediaFixtureIndexed(device, {
    fileName: CHOOSER_FIXTURE_NAME,
    expectedBytes: PNG_BYTES.length,
    apiLevel: api,
    timeoutMs: api >= 29 ? 6000 : 4000
  })
  let fallbackInsert = null
  if (!wait.ready) {
    // 兼容不支持 scan_file 的旧系统（API 26-28）或扫描被延迟：广播 + MediaStore insert 后继续等待就绪。
    for (const p of targets) {
      device.shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${p}`)
    }
    const now = Date.now()
    const insertDownload = device.shell(`content insert --uri content://media/external/images/media --bind _display_name:s:${CHOOSER_FIXTURE_NAME} --bind mime_type:s:image/png --bind _data:s:${CHOOSER_REMOTE_PATH} --bind relative_path:s:Download/${CHOOSER_FIXTURE_NAME} --bind date_modified:l:${now}`)
    const insertDcim = device.shell(`content insert --uri content://media/external/images/media --bind _display_name:s:${CHOOSER_FIXTURE_NAME} --bind mime_type:s:image/png --bind _data:s:${dcimPath} --bind relative_path:s:DCIM/${CHOOSER_FIXTURE_NAME} --bind date_modified:l:${Date.now()}`)
    fallbackInsert = {
      insertDownload: `${insertDownload.stdout || ''}\n${insertDownload.stderr || ''}`.trim().slice(0, 160),
      insertDcim: `${insertDcim.stdout || ''}\n${insertDcim.stderr || ''}`.trim().slice(0, 160)
    }
    wait = await waitForMediaFixtureIndexed(device, {
      fileName: CHOOSER_FIXTURE_NAME,
      expectedBytes: PNG_BYTES.length,
      apiLevel: api,
      timeoutMs: 20000
    })
  }
  const check = device.shell(`ls -l ${CHOOSER_REMOTE_PATH}`)
  if (check.status !== 0 || !check.stdout.includes(CHOOSER_FIXTURE_NAME)) {
    throw new Error(`测试图片未出现在设备 Download 目录：${check.stdout || check.stderr}`)
  }
  const mediaStore = {
    apiLevel: api,
    projection: wait.projection,
    ready: wait.ready === true,
    stableCount: wait.stableCount || 0,
    reason: wait.eval ? wait.eval.reason : '',
    rows: wait.rows || [],
    query: String(wait.raw || '').slice(0, 1200),
    syncScan,
    fallbackInsert
  }
  if (!wait.ready) {
    throw new Error(`测试图片未被 MediaStore 索引为 PhotoPicker 可同步状态（api=${api}，reason=${mediaStore.reason}）：${JSON.stringify({ rows: mediaStore.rows, query: mediaStore.query, syncScan: mediaStore.syncScan, fallbackInsert }).slice(0, 900)}`)
  }
  return {
    localPath,
    remotePath: CHOOSER_REMOTE_PATH,
    bytes: PNG_BYTES.length,
    sha256: PNG_SHA256,
    mediaStore
  }
}

// 在真实系统文件选择器中点击目标图片（必要时先浏览 Downloads/Images 目录），并点击打开/使用确认
// 候选节点的点击坐标：中心点之外，对宽大于高的合并无障碍节点（多列缩略图被合并）补充左侧正方形区域中心，
// 避免中心点落在缩略图之间的空白处导致点击无效。
export function chooserTapPoints(node) {
  if (!node) return []
  const pts = []
  if (Array.isArray(node.center) && node.center.length === 2) pts.push(node.center)
  const b = node.bounds
  if (Array.isArray(b) && b.length === 4) {
    const w = b[2] - b[0]
    const h = b[3] - b[1]
    if (w > h * 1.3 && h >= 48) {
      const side = Math.min(h, w)
      pts.push([Math.round(b[0] + side / 2), Math.round(b[1] + side / 2)])
    }
  }
  return pts.filter((p, i) => pts.findIndex(q => q[0] === p[0] && q[1] === p[1]) === i)
}

async function selectChooserFile(device, fileName, apiLevel = 0, options = {}) {
  const focusRe = /documentsui|chooser|ResolverActivity|ChooserActivity|PhotoPicker|PickerActivity|providers\.media|PickActivity|MediaPicker/i
  const appRe = /com\.familyvault\.app/i
  const emptyWaitMs = Number(options.emptyWaitMs) > 0 ? Number(options.emptyWaitMs) : 6500
  let focus = ''
  let fileNode = null
  const navTargets = []
  const triedTap = []
  let otherFocus = ''
  let photoPermissionTapped = false
  let emptySince = null
  let emptyTextsSeen = []
  const isPhotoPicker = f => /PhotoPicker|photopicker|providers\.media/i.test(f)
  for (let attempt = 0; attempt < 40 && !fileNode; attempt += 1) {
    focus = device.focusInfo()
    if (!focusRe.test(focus)) { await sleep(300); continue }
    const nodes = device.uiDump()
    const texts = nodes.map(n => String(n.text || n.desc || ''))
    // Android 13+ PhotoPicker 首次访问可能弹出照片访问授权，允许后才能看到图片
    const allow = findDialogAction(nodes, 'allow')
    if (allow && allow.center && /photo|image|相册|照片|图库|library/i.test(texts.join(' '))) {
      device.tap(allow.center[0], allow.center[1])
      photoPermissionTapped = true
      await sleep(600)
      continue
    }
    // PhotoPicker 优先点击缩略图节点；DocumentsUI 优先按文件名节点。
    // 以「点击后选择器退出前台且回到应用」验证命中，未命中则尝试其它候选/坐标点。
    const fileCand = findChooserFileNode(nodes, fileName)
    const imgCand = findChooserImageCandidate(nodes)
    // Android 14 PhotoPicker 本地同步为空时展示 “No photos or videos”，且不会在后台同步完成后再刷新；
    // 等待一小段时间确认确实空列表后抛出可重试错误，由调用方关闭并重新打开系统选择器（重新同步），不绕过真实选择。
    if (!fileCand && !imgCand && isChooserEmptyState(nodes)) {
      if (emptySince == null) emptySince = Date.now()
      emptyTextsSeen = texts.map(t => t.trim()).filter(t => t && CHOOSER_EMPTY_RE.test(t))
      if (Date.now() - emptySince >= emptyWaitMs) {
        const err = new Error(`系统文件选择器显示空列表（${emptyTextsSeen.join(' / ')}），未展示测试图片 ${fileName}（焦点=${focus.replace(/\s+/g, ' ').slice(0, 160)}；已等待 ${Date.now() - emptySince}ms）`)
        err.chooserEmpty = true
        err.chooserEvidence = {
          focus: focus.replace(/\s+/g, ' ').slice(0, 200),
          fileName,
          emptyTexts: emptyTextsSeen,
          waitedMs: Date.now() - emptySince,
          navTargets: [...navTargets],
          uiTexts: texts.map(t => t.trim()).filter(Boolean).slice(0, 24)
        }
        throw err
      }
      await sleep(350)
      continue
    }
    if (emptySince != null && (fileCand || imgCand)) emptySince = null
    const candidates = isPhotoPicker(focus) ? [imgCand, fileCand] : [fileCand, imgCand]
    if (attempt === 0 || attempt % 8 === 0) {
      const dump = nodes.filter(n => n.center).map(n => ({ t: String(n.text || n.desc || '').slice(0, 48), r: String(n.resourceId || '').split('/').pop(), b: n.bounds }))
      console.log(`[android-emulator] 选择器界面（第 ${attempt} 轮，${isPhotoPicker(focus) ? 'PhotoPicker' : 'DocumentsUI'}）：${JSON.stringify(dump.slice(0, 30))}`)
    }
    let tapped = null
    for (const cand of candidates) {
      if (!cand) continue
      for (const pt of chooserTapPoints(cand)) {
        if (triedTap.some(p => Math.abs(p[0] - pt[0]) <= 4 && Math.abs(p[1] - pt[1]) <= 4)) continue
        triedTap.push(pt)
        device.tap(pt[0], pt[1])
        await sleep(1200)
        const afterFocus = device.focusInfo()
        const afterTag = afterFocus.replace(/\s+/g, ' ').slice(0, 180)
        console.log(`[android-emulator] 选择器点击「${String(cand.text || cand.desc || '').slice(0, 40)}」@[${pt[0]},${pt[1]}]（bounds=${JSON.stringify(cand.bounds)}）→ 焦点：${afterTag}`)
        if (!focusRe.test(afterFocus)) {
          if (appRe.test(afterFocus) || !afterFocus.trim()) { tapped = cand; break }
          // 进入了查看器等其它界面（非应用）：返回选择器后继续，不视为选中
          otherFocus = afterFocus.replace(/\s+/g, ' ').slice(0, 160)
          device.keyevent(4)
          await sleep(900)
          if (!focusRe.test(device.focusInfo())) device.keyevent(4)
          await sleep(600)
          continue
        }
        // 多选/需确认的选择器：点击后仍在前台但已出现确认按钮，交由后续确认流程处理
        if (findChooserConfirmNode(device.uiDump())) { tapped = cand; break }
      }
      if (tapped) break
    }
    if (tapped) {
      fileNode = { ...tapped, tappedCenter: triedTap[triedTap.length - 1] }
      break
    }
    if (triedTap.length) {
      // 候选已点击但选择器仍在前台：等待缩略图/加载完成后重新读取界面再试
      const allTried = candidates.every(c => !c || chooserTapPoints(c).every(pt => triedTap.some(p => Math.abs(p[0] - pt[0]) <= 4 && Math.abs(p[1] - pt[1]) <= 4)))
      if (allTried) triedTap.length = 0
      await sleep(500)
      continue
    }
    const nav = findChooserNavNode(nodes)
    const navKey = nav ? String(nav.text || nav.desc || '').trim() : ''
    if (nav && !navTargets.includes(navKey)) {
      navTargets.push(navKey)
      device.tap(nav.center[0], nav.center[1])
      await sleep(700)
      continue
    }
    await sleep(300)
  }
  if (!fileNode) {
    throw new Error(`系统文件选择器中未找到测试图片 ${fileName}（焦点=${focus.replace(/\s+/g, ' ').slice(0, 200)}；浏览目录=${JSON.stringify(navTargets)}；其它界面=${otherFocus}；UI=${JSON.stringify(device.uiDump().map(n => n.text || n.desc).filter(Boolean).slice(0, 20))}）`)
  }
  let confirmed = false
  for (let i = 0; i < 8 && !confirmed; i += 1) {
    const nodes = device.uiDump()
    const confirm = findChooserConfirmNode(nodes)
    if (confirm) {
      device.tap(confirm.center[0], confirm.center[1])
      confirmed = true
      break
    }
    await sleep(300)
  }
  return {
    focus: focus.replace(/\s+/g, ' ').slice(0, 200),
    file: String(fileNode.text || fileNode.desc || fileName).slice(0, 120),
    fileCenter: fileNode.tappedCenter || fileNode.center,
    fileBounds: fileNode.bounds || null,
    navTargets,
    otherFocus,
    photoPermissionTapped,
    confirmed
  }
}

async function runDeviceChecks({ device, apiLevel, outDir, base, checks, shots, server, guard, evidence = {} }) {
  const localPort = 9300 + (Number(apiLevel) || 0)
  let page = null
  const closePage = () => {
    try { page?.close() } catch { /* ignore */ }
    page = null
  }
  const shot = name => {
    const file = path.join(outDir, `${name}.png`)
    if (device.screenshot(file)) shots.push(path.basename(file))
  }
  const logcatStart = () => { try { device.adb(['logcat', '-c']) } catch { /* ignore */ } }

  // 设备信息（含系统 WebView 版本，便于定位老旧 WebView 内核兼容问题）
  const webviewOf = pkg => (device.shell(`dumpsys package ${pkg} | grep versionName`).stdout || '').trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean).join('; ')
  const deviceInfo = {
    androidRelease: device.getProp('ro.build.version.release'),
    apiLevel: device.getProp('ro.build.version.sdk'),
    abi: device.getProp('ro.product.cpu.abi'),
    model: device.getProp('ro.product.model'),
    manufacturer: device.getProp('ro.product.manufacturer'),
    webview: {
      google: webviewOf('com.google.android.webview'),
      aosp: webviewOf('com.android.webview'),
      current: (device.shell('dumpsys webviewupdate | grep -E "Current WebView package|versionName|Fallback"').stdout || '').trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean).join('; ').slice(0, 300)
    }
  }
  console.log(`[android-emulator] 设备信息：${JSON.stringify(deviceInfo)}`)

  const apkPath = path.join(DEFAULT_ROOT, APK_REL)
  const hostBase = `http://127.0.0.1:${TEST_SERVER_PORT}`

  // 1. 安装 & 清理应用数据（每次运行从干净状态开始）
  await step(checks, 'install', async () => {
    device.shell(`pm clear ${PKG}`)
    const out = device.install(apkPath)
    const list = device.shell(`pm list packages ${PKG}`).stdout || ''
    if (!list.includes(`package:${PKG}`)) throw new Error('安装后 pm list packages 未找到应用')
    return out.replace(/\s+/g, ' ').slice(0, 200)
  })

  // 2. 首次启动（全新数据 → 欢迎页 → 开始使用 → 登录页）
  await step(checks, 'launch', async () => {
    logcatStart()
    // 老旧模拟器（API 26）首启 + SwiftShader 较慢：给予 60s 挂载窗口；
    // 模拟器网络在 boot_completed 后可能尚未就绪（net::ERR_ADDRESS_UNREACHABLE），对网络瞬态错误重试启动
    let launched = null
    let lastErr = null
    let pages = null
    let diag = null
    for (let attempt = 1; attempt <= 4 && !launched; attempt += 1) {
      try {
        launched = await launchFresh(device, localPort, attempt === 1 ? 60000 : 45000)
        page = launched.page
        break
      } catch (e) {
        lastErr = e
        pages = e && e.page ? e.page : null
        diag = null
        try {
          if (pages) {
            diag = await pageEval(pages, `return JSON.stringify({
              href: location.href, readyState: document.readyState, ua: navigator.userAgent,
              bodyText: document.body ? document.body.innerText.slice(0, 200) : '',
              appHtmlLen: document.querySelector('#app') ? document.querySelector('#app').innerHTML.length : -1,
              scripts: Array.from(document.scripts).map(s => ({ type: s.type || '', src: s.src || '', nomodule: s.noModule, inlineLen: s.src ? 0 : (s.textContent || '').length })),
              noModuleSupported: 'noModule' in HTMLScriptElement.prototype,
              resources: performance.getEntriesByType('resource').filter(r => /\\.js(\\?|$)/.test(r.name)).map(r => ({ name: r.name.split('/').pop(), duration: Math.round(r.duration), size: r.transferSize })).slice(0, 12)
            })`, { timeoutMs: 8000 })
          }
        } catch { /* ignore */ }
        const networkDown = /ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_REFUSED|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_TIMED_OUT|chrome-error/.test(`${diag || ''} ${String(e.message)}`)
        if (networkDown && attempt < 4) {
          console.log(`[android-emulator] 模拟器网络未就绪（第 ${attempt}/4 次）：${String(diag).slice(0, 160)}，5s 后重试启动`)
          try { pages?.close() } catch { /* ignore */ }
          page = null
          await sleep(5000)
          continue
        }
        break
      }
    }
    if (!launched) {
      const chromiumLog = device.logcat().split(/\r?\n/).filter(l => /chromium|Console|Uncaught|SyntaxError|TypeError|ReferenceError|net::ERR|ERR_/i.test(l)).slice(-25)
      try {
        fs.writeFileSync(path.join(outDir, 'launch-diagnostics.txt'), JSON.stringify({ error: lastErr.message, diag: diag ? JSON.parse(diag) : null, exceptions: pages?.exceptions || [], consoleErrors: pages?.consoleErrors || [], chromiumLog }, null, 2))
      } catch { /* ignore */ }
      throw new Error(`应用挂载失败（WebView 版本：${JSON.stringify(deviceInfo.webview)}）：${String(lastErr.message).slice(0, 400)} diag=${String(diag).slice(0, 900)} chromium=${chromiumLog.slice(-4).join(' | ').slice(0, 600)}`)
    }
    // 等首屏路由稳定：全新安装会先被路由守卫重定向到 /welcome（异步 chunk），不能依赖挂载瞬间的路径快照
    const info = await waitPage(page, `
      const root = document.querySelector('#app');
      if (!root || root.children.length === 0) return null;
      if (location.pathname !== '/welcome' && location.pathname !== '/login') return null;
      return {
        href: location.href,
        origin: location.origin,
        path: location.pathname,
        ua: navigator.userAgent,
        capacitor: Boolean(window.Capacitor),
        hasWelcome: Boolean(document.querySelector('.welcome-page')),
        hasLoginPanel: Boolean(document.querySelector('#panel-login'))
      };
    `, { timeoutMs: 30000, label: 'WebView 首屏路由就绪' })
    if (info.origin !== TEST_SERVER_URL) throw new Error(`WebView 加载 origin 不是验收测试源：${info.origin}`)
    // 首次访问展示欢迎页，点击「开始使用 FamilyVault」进入登录页
    if (info.path === '/welcome' || info.hasWelcome) {
      await waitPage(page, `return Boolean(document.querySelector('.welcome-page button'));`, { timeoutMs: 15000, label: '欢迎页开始按钮' })
      await pageEval(page, `
        const btn = __all('.welcome-page button').find(b => /开始使用/.test(b.innerText || b.textContent || ''));
        if (btn) btn.click(); else __click('.skip-btn');
        return true;
      `)
      await waitPage(page, `return location.pathname === '/login' && Boolean(document.querySelector('#panel-login'));`, { timeoutMs: 20000, label: '欢迎页进入登录页' })
    }
    return `origin=${info.origin} ua=${String(info.ua).slice(0, 90)} capacitor=${info.capacitor}`
  })

  // 2b. 第三十六阶段：真实 WebView 中验证服务端 CSP 响应头、首屏挂载与 API 请求均不被阻断
  await step(checks, 'csp-webview', async () => {
    const raw = await pageEval(page, `
      const indexRes = await fetch('/', { cache: 'no-store' });
      const csp = indexRes.headers.get('content-security-policy') || '';
      const healthRes = await fetch('/api/health');
      const app = document.querySelector('#app');
      return JSON.stringify({
        csp,
        indexOk: indexRes.ok,
        healthOk: healthRes.ok,
        mounted: Boolean(app && app.children.length > 0),
        hasLogin: Boolean(document.querySelector('#panel-login'))
      });
    `)
    const cspInfo = JSON.parse(raw)
    assert.equal(cspInfo.indexOk, true)
    assert.equal(cspInfo.healthOk, true)
    assert.equal(cspInfo.mounted, true, 'CSP 下 WebView 首屏必须挂载，不得白屏')
    assert.equal(cspInfo.hasLogin, true, 'CSP 下登录页脚本必须正常执行')
    assert.ok(cspInfo.csp.includes("default-src 'self'"), 'WebView 响应必须携带 CSP 头')
    assert.ok(cspInfo.csp.includes('sha256-'), 'CSP 必须包含内联 polyfill 的 hash')
    assert.ok(!cspInfo.csp.includes('unsafe-eval'), 'CSP 不得包含 unsafe-eval')
    assert.ok(!/script-src[^;]*unsafe-inline/.test(cspInfo.csp), 'CSP script-src 不得包含 unsafe-inline')
    assert.ok(!/style-src[^;]*unsafe-inline/.test(cspInfo.csp), 'CSP style-src 不得包含 unsafe-inline')
    assert.ok(/style-src[^;]*sha256-/.test(cspInfo.csp), 'CSP style-src 必须包含档案样式精确 hash')
    return `CSP hash 放行、无 unsafe-eval/脚本与样式 unsafe-inline，首屏挂载=${cspInfo.mounted} API=${cspInfo.healthOk}`
  })

  let familyAId = null
  let familyB = null
  let userToken = null

  // 3. UI 注册
  await step(checks, 'register', async () => {
    await waitPage(page, `return Boolean(document.querySelector('#panel-login')) && location.pathname === '/login';`, { timeoutMs: 15000, label: '登录页' })
    await pageEval(page, `
      if (!document.querySelector('#panel-register') || getComputedStyle(document.querySelector('#panel-register')).display === 'none') {
        __click('#tab-register');
      }
      return true;
    `)
    await waitPage(page, `const p = document.querySelector('#panel-register'); return Boolean(p && p.offsetParent !== null);`, { timeoutMs: 8000, label: '注册面板显示' })
    await pageEval(page, `
      __set(__q('#panel-register input[name="username"]'), ${js(TEST_USER.username)});
      __set(__q('#panel-register input[name="displayName"]'), ${js(TEST_USER.displayName)});
      __set(__q('#panel-register input[name="password"]'), ${js(TEST_USER.password)});
      __set(__q('#panel-register input[name="confirmPassword"]'), ${js(TEST_USER.password)});
      __set(__q('#panel-register input[name="invitationCode"]'), ${js(INVITE_CODE)});
      __click('#panel-register button[type="submit"]');
      return true;
    `)
    await waitHomeUser(page, TEST_USER.displayName, 25000)
    const state = await pageEval(page, `
      return {
        token: localStorage.getItem('familyvault_auth_token') || '',
        activeFamily: localStorage.getItem('familyvault__active_family') || '',
        user: localStorage.getItem('familyvault_current_user') || ''
      };
    `)
    if (!state.token) throw new Error('注册成功后本地未保存登录 token')
    familyAId = String(state.activeFamily)
    if (!familyAId) throw new Error('注册成功后未设置活动家庭作用域')
    userToken = state.token
    shot('01-register-home')
    return `familyA=${familyAId} tokenLen=${state.token.length}`
  })

  // 4. 数据写入（UI 新增传家宝）
  const TITLE_A = 'EmuHeirloomA'
  await step(checks, 'data-write', async () => {
    await navigate(page, `${TEST_SERVER_URL}/heirloom`)
    await waitPage(page, `return Boolean(document.querySelector('.heirloom-page'));`, { timeoutMs: 25000, label: '传家宝页面' })
    await waitPage(page, `return typeof __q('.fab') === 'object';`, { timeoutMs: 8000, label: '新增按钮' })
    await sleep(500)
    await pageEval(page, `__click('.heirloom-page .fab'); return true;`)
    await waitPage(page, `return Boolean(document.querySelector('.add-form')) && document.querySelector('.add-form').offsetParent !== null;`, { timeoutMs: 8000, label: '新增表单' })
    await pageEval(page, `
      const form = document.querySelector('.add-form');
      __set(form.querySelector('input[name="title"]'), ${js(TITLE_A)});
      __set(form.querySelector('textarea[name="content"]'), 'Written on Android WebView');
      form.querySelector('input[name="category"]').click();
      return true;
    `)
    await waitPage(page, `return Boolean(document.querySelector('.van-picker__confirm'));`, { timeoutMs: 6000, label: '分类选择器' })
    await sleep(350)
    await pageEval(page, `__click('.van-picker__confirm'); return true;`)
    await sleep(350)
    await pageEval(page, `const form = document.querySelector('.add-form'); form.querySelector('button[type="submit"]').click(); return true;`)
    await waitPage(page, `return __all('.card-title').some(n => (n.innerText || '').includes(${js(TITLE_A)}));`, { timeoutMs: 8000, label: '传家宝卡片出现' })
    return `UI 新增 ${TITLE_A} 并渲染卡片`
  })

  // 5. 数据读取（等待同步后整页重载，验证从服务端读回）
  await step(checks, 'data-read', async () => {
    await sleep(1800) // 等待 500ms 防抖上传 + 网络请求
    const serverData = await hostApi(hostBase, 'GET', '/api/data/heirlooms', { token: userToken })
    const payload = serverData.json?.data ?? serverData.json
    if (serverData.status !== 200 || !JSON.stringify(payload).includes(TITLE_A)) {
      throw new Error(`服务端未收到 UI 写入的数据：${serverData.status} ${JSON.stringify(serverData.json).slice(0, 300)}`)
    }
    await navigate(page, `${TEST_SERVER_URL}/heirloom`)
    await waitPage(page, `return Boolean(document.querySelector('.heirloom-page')) && __all('.card-title').some(n => (n.innerText || '').includes(${js(TITLE_A)}));`, { timeoutMs: 20000, label: '重载后读回传家宝' })
    return '服务端持久化 + WebView 整页重载后 UI 读回一致'
  })

  // 6. 系统文件选择器真实选择 + 图片上传（不再用 JS 注入文件替代选择器）
  let imageInfo = null
  let chooserEvidence = null
  let nativeFileEvidence = null
  await step(checks, 'media-upload-image', async () => {
    const fixture = await pushChooserFixture(device, outDir, apiLevel)
    evidence.mediaStore = fixture.mediaStore
    console.log(`[android-emulator] 系统选择器测试图片已推送并建立媒体索引：${JSON.stringify(fixture.mediaStore)}`)
    await navigate(page, `${TEST_SERVER_URL}/graph`)
    await waitPage(page, `return Boolean(document.querySelector('.graph-page')) && Boolean(document.querySelector('.graph-page .fab, .graph-page .empty-state'));`, { timeoutMs: 25000, label: '家族图谱页面' })
    await pageEval(page, `__click('.graph-page .fab'); return true;`)
    await waitPage(page, `return Boolean(document.querySelector('.add-member-form')) && document.querySelector('.add-member-form').offsetParent !== null;`, { timeoutMs: 8000, label: '添加成员表单' })
    await pageEval(page, `
      const form = document.querySelector('.add-member-form');
      __set(form.querySelector('input[name="name"]'), 'EmuMember');
      form.querySelector('button[type="submit"]').click();
      return true;
    `)
    await waitPage(page, `return !document.querySelector('.add-member-form') || document.querySelector('.add-member-form').offsetParent === null;`, { timeoutMs: 8000, label: '添加成员弹窗关闭' })
    await waitPage(page, `return Boolean(document.querySelector('.graph-canvas svg'));`, { timeoutMs: 8000, label: '图谱渲染' })
    await sleep(700)
    await pageEval(page, `
      const nodes = __all('.graph-canvas svg g g').filter(g => Array.from(g.children || []).some(c => c.tagName && c.tagName.toLowerCase() === 'circle'));
      if (!nodes.length) throw new Error('图谱中未渲染成员节点');
      nodes[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    `)
    await waitPage(page, `return Boolean(document.querySelector('.member-detail')) && document.querySelector('.member-detail').offsetParent !== null;`, { timeoutMs: 8000, label: '成员详情弹窗' })
    // 只读监听 change 事件，记录原生选择器回调到 input.files 的文件名/大小/MIME 与 SHA-256；不注入文件
    await pageEval(page, `
      __watchToasts();
      window.__fvNativeFile = null;
      document.addEventListener('change', function (e) {
        if (!e.target || !e.target.matches || !e.target.matches('input[type="file"][accept="image/*"]')) return;
        var f = e.target.files && e.target.files[0];
        if (!f) return;
        var info = { name: f.name, size: f.size, type: f.type, sha256: '', read: 'pending' };
        window.__fvNativeFile = info;
        // Chrome 69 的 WebView 没有 Blob.arrayBuffer()，用 FileReader 读取 URI 指向的真实文件
        var reader = new FileReader();
        reader.onload = function () {
          info.read = 'ok';
          crypto.subtle.digest('SHA-256', reader.result)
            .then(function (d) { info.sha256 = Array.from(new Uint8Array(d)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join(''); })
            .catch(function (err) { info.sha256 = 'error:' + err.message; });
        };
        reader.onerror = function () { info.read = 'error'; info.sha256 = 'error:FileReader'; };
        reader.readAsArrayBuffer(f);
      }, true);
      return true;
    `)
    // 点击应用内「＋ 上传」按钮 → WebChromeClient.onShowFileChooser → 真实系统文件选择器。
    // PhotoPicker 偶发选中后不回调（模拟器 UI 抖动），或首次打开时本地同步恰逢扫描提交而停在空列表：
    // 最多重试 3 次真实系统选择；空列表时关闭并重新打开选择器（重新同步），仍必须真实点击选中，断言不变。
    let selection = null
    let lastCallbackError = ''
    let dismissedByFailure = false
    for (let attempt = 1; attempt <= 3 && !nativeFileEvidence; attempt += 1) {
      if (attempt > 1 && !dismissedByFailure) {
        try {
          if (/PhotoPicker|documentsui|providers\.media|ResolverActivity|ChooserActivity/i.test(device.focusInfo())) {
            device.keyevent(4)
            await sleep(700)
          }
        } catch { /* ignore */ }
      }
      dismissedByFailure = false
      await pageEval(page, `window.__fvNativeFile = null; return true;`)
      await pageEval(page, `__click('.rel-add-btn'); return true;`)
      try {
        selection = await selectChooserFile(device, CHOOSER_FIXTURE_NAME, apiLevel)
      } catch (e) {
        shot(`02a-system-chooser-failed-${attempt}`)
        const chooserFailure = {
          attempt,
          empty: e && e.chooserEmpty === true,
          error: e && e.message ? String(e.message).slice(0, 600) : String(e),
          evidence: e && e.chooserEvidence ? e.chooserEvidence : null
        }
        evidence.chooser = chooserFailure
        console.log(`[android-emulator] 第 ${attempt} 次打开系统选择器未找到测试图片：${JSON.stringify(chooserFailure).slice(0, 500)}`)
        if (e && e.chooserEmpty === true && attempt < 3) {
          // Android 14 PhotoPicker 空列表不会自动刷新：关闭后重新打开触发新的本地同步与查询再试
          try { device.keyevent(4); await sleep(1800) } catch { /* ignore */ }
          dismissedByFailure = true
          continue
        }
        throw e
      }
      chooserEvidence = { ...selection, fixture, attempt }
      console.log(`[android-emulator] 系统选择器交互证据（第 ${attempt} 次）：${JSON.stringify(chooserEvidence)}`)
      shot(`02a-system-chooser-selected-${attempt}`)
      const callbackReady = `return Boolean(window.__fvNativeFile && window.__fvNativeFile.sha256);`
      try {
        await waitPage(page, callbackReady, { timeoutMs: 4500, label: 'WebChromeClient 原生文件回调' })
        nativeFileEvidence = await pageEval(page, `return window.__fvNativeFile;`)
      } catch {
        // DocumentsUI 的 Recent images 网格点击后偶发只选中不提交：先回车确认，再按缓存坐标重点击
        try {
          device.keyevent(66)
          await sleep(1200)
          await waitPage(page, callbackReady, { timeoutMs: 3500, label: '原生文件回调（回车确认）' })
          nativeFileEvidence = await pageEval(page, `return window.__fvNativeFile;`)
        } catch {
          try {
            if (selection.fileCenter) device.tap(selection.fileCenter[0], selection.fileCenter[1])
            await sleep(1200)
            await waitPage(page, callbackReady, { timeoutMs: 3500, label: '原生文件回调（再次点击文件）' })
            nativeFileEvidence = await pageEval(page, `return window.__fvNativeFile;`)
          } catch (e3) {
            lastCallbackError = e3 && e3.message ? e3.message : String(e3)
          }
        }
      }
      if (!nativeFileEvidence) console.log(`[android-emulator] 第 ${attempt} 次系统选择器未收到原生文件回调：${lastCallbackError.slice(0, 200)}`)
    }
    if (!nativeFileEvidence) {
      throw new Error(`系统选择器真实选择后 3 次均未收到 WebChromeClient 文件回调：${lastCallbackError.slice(0, 300)}；最后一次交互=${JSON.stringify(chooserEvidence)}`)
    }
    // Android 13+ PhotoPicker 经 MediaStore 返回的文件名可能是媒体 ID（如 1000000017.png），
    // 因此不按文件名断言，而以字节数、MIME 与 SHA-256 严格校验返回 URI 指向的就是测试图片。
    if (nativeFileEvidence.size !== fixture.bytes) throw new Error(`原生回调文件大小不符：${nativeFileEvidence.size} vs ${fixture.bytes}`)
    if (!/image\/png|image\/\*/.test(nativeFileEvidence.type)) throw new Error(`原生回调 MIME 异常：${nativeFileEvidence.type}`)
    if (nativeFileEvidence.sha256.startsWith('error:')) {
      console.log(`[android-emulator] 原生回调 FileReader 无法直接读取（${nativeFileEvidence.sha256}），改由原生上传后的签名 URL 下载 SHA-256 校验确认 URI 可读性`)
    } else if (nativeFileEvidence.sha256 !== fixture.sha256) {
      throw new Error(`原生回调文件 URI SHA-256 不符：${nativeFileEvidence.sha256} vs ${fixture.sha256}`)
    }
    await waitPage(page, `return __all('.photo-cell img').length >= 1 && Boolean(__all('.photo-cell img')[0].getAttribute('src'));`, { timeoutMs: 20000, label: '成员照片上传完成' })
    const detail = await pageEval(page, `
      const img = __all('.photo-cell img')[0];
      return { src: img.getAttribute('src'), count: __all('.photo-cell img').length, toasts: window.__fvToasts || [] };
    `)
    imageInfo = detail
    shot('02-image-uploaded')
    record(checks, 'file-chooser', 'pass', `系统选择器真实选中 ${selection.file}（焦点 ${selection.focus}；浏览 ${JSON.stringify(selection.navTargets)}；确认 ${selection.confirmed}）→ WebChromeClient 回调 ${nativeFileEvidence.name}/${nativeFileEvidence.size}/${nativeFileEvidence.type}，URI 可读且 SHA-256=${nativeFileEvidence.sha256}，已上传并展示`)
    return `photoCount=${detail.count} src=${String(detail.src).slice(0, 60)}… nativeFile=${JSON.stringify(nativeFileEvidence)} toasts=${JSON.stringify(detail.toasts)}`
  }, {
    retryOnSystemKill: true,
    device,
    onRetry: async () => {
      // API 34 google_apis 模拟器首次启动后 GMS 会因模块配置更新自重启，系统会连带回收依赖其
      // FontsProvider 的应用进程（非应用崩溃，无 FATAL）。此时系统选择器可能已关闭或残留：
      // 仅关闭残留系统选择器并在同一真实设备上重启应用，再完整重跑本项（重新真实点击系统选择器
      // 并等待 WebChromeClient 回调完成上传，不绕过选择器、不伪造回调）。
      try { page?.close() } catch { /* ignore */ }
      page = null
      let retryFocus = ''
      try {
        retryFocus = device.focusInfo().replace(/\s+/g, ' ').slice(0, 180)
        if (/PhotoPicker|documentsui|providers\.media|ResolverActivity|ChooserActivity/i.test(retryFocus)) {
          device.keyevent(4)
          await sleep(900)
        }
      } catch { /* ignore */ }
      if (Array.isArray(evidence.systemKillRetries)) {
        evidence.systemKillRetries.push({ step: 'media-upload-image', at: new Date().toISOString(), focus: retryFocus })
      }
      const launched = await launchFresh(device, localPort)
      page = launched.page
    }
  })

  // 7. 图片下载 + SHA-256 完整性
  await step(checks, 'media-download-image', async () => {
    await pageEval(page, `
      const img = __all('.photo-cell img')[0];
      const url = img.getAttribute('src');
      const res = await fetch(url);
      const buf = new Uint8Array(await res.arrayBuffer());
      const hex = Array.from(buf.slice(0, 8)).map(b => b.toString(16).padStart(2, '0')).join('');
      const digest = await crypto.subtle.digest('SHA-256', buf);
      const sha256 = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      const token = localStorage.getItem('familyvault_auth_token');
      const intRes = await fetch('/api/upload/integrity', { headers: { Authorization: 'Bearer ' + token, 'X-Auth-Token': token } });
      const intJson = await intRes.json();
      window.__fvImageDownload = {
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        bytes: buf.length,
        hex,
        sha256,
        integrityStatus: intRes.status,
        summary: (intJson && intJson.data && intJson.data.summary) || null,
        items: ((intJson && intJson.data && intJson.data.items) || []).map(i => ({ kind: i.kind, status: i.status, size: i.size, mime: i.mimeType, name: i.originalName }))
      };
      return window.__fvImageDownload;
    `)
    await waitPage(page, `return Boolean(window.__fvImageDownload);`, { timeoutMs: 12000, label: '图片下载结果' })
    const r = await pageEval(page, `return window.__fvImageDownload;`)
    if (r.status !== 200) throw new Error(`签名 URL 下载状态异常：${r.status}`)
    if (r.hex !== '89504e470d0a1a0a') throw new Error(`下载内容不是 PNG：${r.hex}`)
    if (r.bytes !== PNG_BYTES.length) throw new Error(`下载字节数不符：${r.bytes} vs ${PNG_BYTES.length}`)
    if (r.sha256 !== PNG_SHA256) throw new Error(`下载内容 SHA-256 不符：${r.sha256} vs ${PNG_SHA256}`)
    if (r.integrityStatus !== 200 || !r.summary) throw new Error(`完整性接口异常：${r.integrityStatus}`)
    const imgItem = (r.items || []).find(i => i.kind === 'image')
    if (!imgItem || imgItem.status !== 'ok') throw new Error(`完整性报告未确认图片：${JSON.stringify(r.items)}`)
    if (r.summary.missing || r.summary.sizeMismatch || r.summary.hashMismatch) throw new Error(`完整性报告存在缺失/大小或哈希不符：${JSON.stringify(r.summary)}`)
    return `status=${r.status} bytes=${r.bytes} hex=${r.hex} sha256=${r.sha256} contentType=${r.contentType} integrity=${JSON.stringify(r.summary)}`
  })

  // 9. 非法图片上传异常处理
  await step(checks, 'media-upload-invalid', async () => {
    // 重新进入 /graph 后再次打开同一成员详情（若上一步未重新加载，则详情弹窗仍在）
    let detailOpen = await pageEval(page, `return Boolean(document.querySelector('.member-detail')) && document.querySelector('.member-detail').offsetParent !== null;`)
    if (!detailOpen) {
      await waitPage(page, `return Boolean(document.querySelector('.graph-canvas svg g g'));`, { timeoutMs: 10000, label: '图谱节点' })
      await sleep(600)
      await pageEval(page, `
        const nodes = __all('.graph-canvas svg g g').filter(g => Array.from(g.children || []).some(c => c.tagName && c.tagName.toLowerCase() === 'circle'));
        if (!nodes.length) throw new Error('图谱中未渲染成员节点');
        nodes[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      `)
      await waitPage(page, `return Boolean(document.querySelector('.member-detail')) && document.querySelector('.member-detail').offsetParent !== null;`, { timeoutMs: 8000, label: '成员详情弹窗' })
    }
    // 上一张已上传照片可能异步渲染，先等待其出现再取基线数量，避免把正常加载误判为非法文件写入
    await waitPage(page, `return __all('.photo-cell img').length >= 1;`, { timeoutMs: 12000, label: '已有成员照片渲染' })
    const before = await pageEval(page, `return __all('.photo-cell img').length;`)
    await pageEval(page, `__watchToasts(); window.__fvToasts = []; return true;`)
    await pageEval(page, `
      const fake = new TextEncoder().encode('this is not a real png file content');
      __injectFile('input[type="file"][accept="image/*"]', 'fake.png', 'image/png', fake);
      return true;
    `)
    await waitPage(page, `return __toastSeen('不一致|不匹配|不支持|上传失败|格式');`, { timeoutMs: 12000, label: '非法上传错误提示' })
    const res = await pageEval(page, `
      return {
        toasts: window.__fvToasts || [],
        photoCount: __all('.photo-cell img').length,
        alive: Boolean(document.querySelector('.graph-page')) && Boolean(document.querySelector('#app') && document.querySelector('#app').children.length > 0)
      };
    `)
    if (!res.alive) throw new Error('非法上传后页面崩溃')
    if (res.photoCount !== before) throw new Error(`非法文件不应加入相册：before=${before} after=${res.photoCount}`)
    return `toasts=${JSON.stringify(res.toasts)} photoCount 保持 ${res.photoCount}`
  })

  // 10. 家庭切换：宿主机预置 B 家庭与数据；设备上从 A 加入 B
  await step(checks, 'family-switch', async () => {
    familyB = await hostRegister(hostBase, FAMILY_B_USER)
    const TITLE_B = 'BFamilyHeirloom'
    await hostSeedHeirloom(hostBase, familyB, TITLE_B, 'Content of family B')
    await navigate(page, `${TEST_SERVER_URL}/`)
    await waitHomeUser(page, TEST_USER.displayName, 20000)
    await pageEval(page, `__clickText('.van-cell', '关于 FamilyVault'); return true;`)
    await waitPage(page, `return location.pathname === '/about' && Boolean(document.querySelector('.family-name'));`, { timeoutMs: 15000, label: '关于页面' })
    await waitPage(page, `const el = document.querySelector('.family-name'); return Boolean(el && (el.textContent || '').trim().length > 0);`, { timeoutMs: 15000, label: '当前家庭名称加载' })
    const beforeFamily = await pageEval(page, `
      const fam = document.querySelector('.family-name');
      return { active: localStorage.getItem('familyvault__active_family') || '', name: (fam && fam.textContent ? fam.textContent : '').trim() };
    `)
    if (String(beforeFamily.active) !== String(familyAId)) throw new Error(`切换前活动家庭不是 A：${beforeFamily.active}`)
    // 输入邀请码并点击加入：若确认弹窗未出现（输入被重渲染覆盖等偶发情况）则重新输入并再点击，最多 3 次；
    // 仍不出现则失败（不放宽对确认弹窗与切换结果的断言）。
    let dialogReady = false
    let joinAttempts = 0
    let joinToast = ''
    for (let attempt = 1; attempt <= 3 && !dialogReady; attempt += 1) {
      joinAttempts = attempt
      await pageEval(page, `
        const input = document.querySelector('.join-row input');
        if (input && input.scrollIntoView) input.scrollIntoView({ block: 'center' });
        __set(input, ${js(familyB.inviteCode)});
        return input.value;
      `)
      const value = await pageEval(page, `const input = document.querySelector('.join-row input'); return input ? input.value : '';`)
      if (String(value).toUpperCase() !== String(familyB.inviteCode).toUpperCase()) continue
      await sleep(150)
      await pageEval(page, `const btn = document.querySelector('.join-btn'); if (btn) btn.click(); return Boolean(btn);`)
      const waitUntil = Date.now() + 3500
      while (Date.now() < waitUntil && !dialogReady) {
        await sleep(250)
        try {
          const state = await pageEval(page, `
            return {
              dialog: Boolean(document.querySelector('.van-dialog')),
              toast: Array.from(document.querySelectorAll('.van-toast')).map(n => (n.innerText || n.textContent || '').trim()).filter(Boolean).join('|')
            };
          `)
          if (state.dialog) { dialogReady = true; break }
          if (state.toast) joinToast = state.toast
        } catch { /* ignore */ }
      }
    }
    if (!dialogReady) {
      throw new Error(`等待加入家庭确认弹窗超时（尝试 ${joinAttempts} 次，当前提示=${JSON.stringify(joinToast)}）`)
    }
    await sleep(400)
    await pageEval(page, `__click('.van-dialog__confirm'); return true;`)
    // 加入成功后 AboutPage 会 window.location.reload()，等待新家庭名称出现
    await waitPage(page, `
      const el = document.querySelector('.family-name');
      return Boolean(el && (el.textContent || '').includes(${js(familyB.familyName)})) && localStorage.getItem('familyvault__active_family') === ${js(String(familyB.familyId))};
    `, { timeoutMs: 30000, intervalMs: 500, label: '切换到家庭 B 并重载' })
    const afterFamily = await pageEval(page, `
      const fam = document.querySelector('.family-name');
      return { active: localStorage.getItem('familyvault__active_family') || '', name: (fam && fam.textContent ? fam.textContent : '').trim(), archiveKeys: Object.keys(localStorage).filter(k => k.startsWith('familyvault__archive_')) };
    `)
    shot('03-family-switched')
    await navigate(page, `${TEST_SERVER_URL}/heirloom`)
    await waitPage(page, `return Boolean(document.querySelector('.heirloom-page')) && __all('.card-title').some(n => (n.innerText || '').includes('BFamilyHeirloom'));`, { timeoutMs: 25000, label: 'B 家庭数据可见' })
    const titles = await pageEval(page, `return __all('.card-title').map(n => (n.innerText || '').trim());`)
    if (titles.some(t => t.includes(TITLE_A))) throw new Error(`切换到 B 后仍出现 A 家庭数据：${JSON.stringify(titles)}`)
    return `A(${beforeFamily.name}) → B(${afterFamily.name}) activeFamily=${afterFamily.active} archiveKeys=${afterFamily.archiveKeys.length} titles=${JSON.stringify(titles)}`
  })

  // 11. 退出登录
  await step(checks, 'logout', async () => {
    await navigate(page, `${TEST_SERVER_URL}/`)
    await waitHomeUser(page, TEST_USER.displayName, 20000)
    await pageEval(page, `__clickText('.van-button', '^退出$'); return true;`)
    await waitPage(page, `return location.pathname === '/login' && Boolean(document.querySelector('#panel-login'));`, { timeoutMs: 15000, label: '退出后进入登录页' })
    const ls = await pageEval(page, `
      return {
        token: localStorage.getItem('familyvault_auth_token'),
        active: localStorage.getItem('familyvault__active_family'),
        archiveKeys: Object.keys(localStorage).filter(k => k.startsWith('familyvault__archive_'))
      };
    `)
    if (ls.token !== null) throw new Error('退出后本地 token 未清理')
    if (ls.active !== null) throw new Error('退出后活动家庭指针未清理')
    if (!ls.archiveKeys.some(k => k.includes(String(familyB.familyId)))) throw new Error(`退出后未归档家庭 B 作用域：${JSON.stringify(ls.archiveKeys)}`)
    return `token/active 已清理，归档作用域 ${ls.archiveKeys.length} 个`
  })

  // 12. 登录
  await step(checks, 'login', async () => {
    await pageEval(page, `
      if (document.querySelector('#panel-register') && document.querySelector('#panel-register').offsetParent !== null) __click('#tab-login');
      __set(__q('#panel-login input[name="username"]'), ${js(TEST_USER.username)});
      __set(__q('#panel-login input[name="password"]'), ${js(TEST_USER.password)});
      __click('#panel-login button[type="submit"]');
      return true;
    `)
    await waitHomeUser(page, TEST_USER.displayName, 25000)
    const active = await pageEval(page, `return localStorage.getItem('familyvault__active_family') || '';`)
    if (String(active) !== String(familyB.familyId)) throw new Error(`登录后活动家庭应为 B：${active}`)
    // WebView localStorage 落盘为异步提交，留出提交窗口，模拟真实用户登录后继续使用再退出应用
    await sleep(1600)
    return `登录成功，activeFamily=${active}`
  })

  // 13. 无历史时返回键退出应用（重启后 WebView 历史只有首页）
  await step(checks, 'back-exit', async () => {
    closePage()
    const launched = await launchFresh(device, localPort)
    page = launched.page
    try {
      await waitHomeUser(page, TEST_USER.displayName, 30000)
    } catch (e) {
      const diag = await pageEval(page, `
        return {
          href: location.href,
          token: Boolean(localStorage.getItem('familyvault_auth_token')),
          user: localStorage.getItem('familyvault_current_user'),
          active: localStorage.getItem('familyvault__active_family')
        };
      `, { timeoutMs: 5000 }).catch(() => null)
      throw new Error(`${e.message} [重启后 localStorage=${JSON.stringify(diag)}]`)
    }
    await sleep(800)
    device.keyevent(4)
    let left = false
    let focus = ''
    for (let i = 0; i < 20; i += 1) {
      await sleep(300)
      focus = device.focusInfo()
      if (focus && !new RegExp(PKG.replace(/\./g, '\\.')).test(focus)) {
        left = true
        break
      }
    }
    if (!left) throw new Error(`无 WebView 历史时按返回键后应用仍在焦点：${focus.replace(/\s+/g, ' ').slice(0, 300)}`)
    closePage()
    return `返回键退出 Activity，焦点已离开应用：${focus.replace(/\s+/g, ' ').slice(0, 160)}`
  })

  // 14. 重新进入后的状态恢复（自动登录 + 家庭作用域 + 数据）
  await step(checks, 'state-restore', async () => {
    const launched = await launchFresh(device, localPort)
    page = launched.page
    await waitHomeUser(page, TEST_USER.displayName, 30000)
    const state = await pageEval(page, `
      return {
        token: localStorage.getItem('familyvault_auth_token') ? true : false,
        active: localStorage.getItem('familyvault__active_family') || '',
        user: localStorage.getItem('familyvault_current_user') || ''
      };
    `)
    if (!state.token) throw new Error('重新进入后本地 token 丢失')
    if (String(state.active) !== String(familyB.familyId)) throw new Error(`重新进入后活动家庭作用域不符：${state.active}`)
    await navigate(page, `${TEST_SERVER_URL}/heirloom`)
    await waitPage(page, `return Boolean(document.querySelector('.heirloom-page')) && __all('.card-title').some(n => (n.innerText || '').includes('BFamilyHeirloom'));`, { timeoutMs: 25000, label: '重新进入后 B 家庭数据' })
    const titles = await pageEval(page, `return __all('.card-title').map(n => (n.innerText || '').trim());`)
    if (titles.some(t => t.includes(TITLE_A))) throw new Error(`重新进入后出现 A 家庭数据：${JSON.stringify(titles)}`)
    shot('04-state-restored')
    return `force-stop 后重新进入：自动登录 ${TEST_USER.displayName}，activeFamily=${state.active}，titles=${JSON.stringify(titles)}`
  }, { retryOnSystemKill: true, device })

  // 15. 有 WebView 历史时返回键回退页面（首页 → 关于 → 返回键 → 首页）
  await step(checks, 'back-navigation', async () => {
    await navigate(page, `${TEST_SERVER_URL}/`)
    await waitHomeUser(page, TEST_USER.displayName, 20000)
    await pageEval(page, `__clickText('.van-cell', '关于 FamilyVault'); return true;`)
    await waitPage(page, `return location.pathname === '/about' && Boolean(document.querySelector('.family-name'));`, { timeoutMs: 15000, label: '进入关于页面' })
    await sleep(500)
    device.keyevent(4)
    await waitPage(page, `return location.pathname === '/' && __hasText('当前用户：');`, { timeoutMs: 15000, label: '返回键回到首页' })
    const focus = device.focusInfo()
    if (!new RegExp(PKG.replace(/\./g, '\\.')).test(focus)) throw new Error(`返回键回退后应用不在前台：${focus.replace(/\s+/g, ' ').slice(0, 200)}`)
    return `返回键：/about → ${await pageEval(page, `return location.pathname;`)}（应用保持前台）`
  }, {
    retryOnSystemKill: true,
    device,
    onRetry: async () => {
      // 进程被系统回收后需重新启动应用，再重跑本项（首页 → 关于 → 返回键 → 首页）
      try { page?.close() } catch { /* ignore */ }
      page = null
      const launched = await launchFresh(device, localPort)
      page = launched.page
    }
  })

  // 16. 录音权限申请弹窗 + 拒绝处理
  await step(checks, 'record-permission-request', async () => {
    // 第四十六阶段：API 26 权限弹窗验证期间不再停用/强制停止 SystemUI。
    // 真实日志证明 pm disable-user 既不会终止运行中的 SystemUI，也无法阻止 AMS 反复重启它（21 次启动/21 次 FATAL），
    // 反而制造了“恢复时无进程/服务绑定缺失”的风险；崩溃弹窗改由下方状态机只点击 Close app（由系统结束崩溃进程
    // 并调度重启），脚本对 SystemUI 不再执行任何 force-stop。
    if (Number(apiLevel) === 26) {
      console.log('[android-emulator] API 26 权限弹窗验证：不修改 SystemUI 启用状态；崩溃弹窗仅点击 Close app（不 force-stop SystemUI）')
    }
    device.shell(`pm revoke ${PKG} android.permission.RECORD_AUDIO`)
    await sleep(600)
    closePage()
    const launched = await launchFresh(device, localPort)
    page = launched.page
    await waitHomeUser(page, TEST_USER.displayName, 30000)
    await navigate(page, `${TEST_SERVER_URL}/interview`)
    await waitPage(page, `return Boolean(document.querySelector('.interview-page'));`, { timeoutMs: 25000, label: '采访页面' })
    // 添加采访对象并开始采访
    await pageEval(page, `
      const form = document.querySelector('.interview-page form');
      __set(form.querySelector('input[name="name"]'), 'Grandpa');
      form.querySelector('button[type="submit"]').click();
      return true;
    `)
    await waitPage(page, `return Boolean(document.querySelector('.start-btn'));`, { timeoutMs: 8000, label: '开始采访按钮' })
    await sleep(400)
    await pageEval(page, `__click('.start-btn'); return true;`)
    await waitPage(page, `return Boolean(document.querySelector('.record-btn')) && document.querySelector('.record-btn').offsetParent !== null;`, { timeoutMs: 20000, label: '录音按钮' })
    await pageEval(page, `__watchToasts(); window.__fvToasts = []; __click('.record-btn'); return true;`)
    // 等待系统运行时权限弹窗出现（第四十六阶段状态机 waitForPermissionDialog）：
    // - 只在焦点指向权限控制器/系统异常弹窗（或每 5 轮）时做 uiautomator dump，避免高频 dump 干扰 SystemUI；
    // - 遇到 "System UI has stopped" 崩溃弹窗只点击 Close app（由系统结束已崩溃进程并重启），绝不 force-stop；
    // - 每次崩溃弹窗记录 SystemUI 服务绑定状态（区分进程重启 / 崩溃循环 / 无服务僵尸），失败诊断如实输出；
    // - 权限控制器已不在前台时才重新点击录音，避免重复触发权限请求。
    const dialogWait = await waitForPermissionDialog(device, {
      reclick: async () => {
        try {
          await pageEval(page, `
            const b = document.querySelector('.record-btn');
            if (b && b.offsetParent !== null) b.click();
            return true;
          `)
          return true
        } catch { return false }
      }
    })
    let dialogNodes = dialogWait.dialogNodes
    const dialogDetected = dialogWait.dialogDetected
    const waitStats = dialogWait.stats
    const systemDialogDismissed = waitStats.crashDialogsDismissed
    const recordRetries = waitStats.reclickCount
    const lastDismiss = waitStats.lastDismiss
    if (!dialogDetected) {
      const texts = dialogNodes.map(n => n.text || n.desc).filter(Boolean).slice(0, 20)
      const focus = device.focusInfo().replace(/\s+/g, ' ').slice(0, 220)
      const sysUiProbe = probeSystemUiState(device)
      throw new Error(`点击录音后未检测到系统权限申请弹窗（SystemUI 异常弹窗关闭次数 ${systemDialogDismissed}，最近关闭动作 ${lastDismiss}，重新点击录音 ${recordRetries} 次，崩溃弹窗事件 ${waitStats.crashDialogEvents}，判定崩溃循环=${waitStats.crashLoop}，出现无服务进程=${waitStats.processWithoutServicesSeen}，SystemUI 观测=${JSON.stringify(waitStats.systemUiStates.slice(-6))}，当前 SystemUI state=${sysUiProbe.state}/pid=${sysUiProbe.pid || 'none'}；当前焦点：${focus}；当前 UI 文本：${JSON.stringify(texts)}）`)
    }
    const dialogTexts = dialogNodes.map(n => n.text || n.desc).filter(Boolean).slice(0, 12)
    // 直接点击拒绝按钮（检测到弹窗后不插入截图等慢操作，避免 SystemUI 崩溃弹窗重新遮挡导致点击落空）；
    // 若点击后未收到应用拒绝提示，则关闭崩溃弹窗后立即按缓存的拒绝按钮坐标再次点击
    //（关闭后权限弹窗即位于最上层；重新 dump 耗时较长会再次错过可见窗口）。
    const denyKnown = findDialogAction(dialogNodes, 'deny')
    if (!denyKnown || !denyKnown.center) throw new Error(`权限弹窗缺少拒绝按钮：${JSON.stringify(dialogTexts)}`)
    let denyTarget = denyKnown.center
    let denied = false
    let denyTaps = 0
    let denyRounds = 0
    let lastDenyFocus = ''
    for (let round = 0; round < 12 && !denied; round += 1) {
      denyRounds += 1
      if (round > 0) {
        const nodes = device.uiDump()
        const denyNow = findDialogAction(nodes, 'deny')
        if (detectCrashDialogNodes(nodes)) {
          // 仅点击 Close app（由系统结束崩溃进程并重启），绝不 force-stop；关闭后权限弹窗回到最上层，
          // 按缓存的拒绝按钮坐标在当前窗口立即点击。
          const dismissed = dismissSystemUiCrashDialogOnce(device, nodes)
          if (!dismissed.acted) {
            await sleep(250)
            continue
          }
          await sleep(300)
        } else if (denyNow && denyNow.center) {
          denyTarget = denyNow.center
        } else {
          await sleep(250)
          continue
        }
      }
      device.tap(denyTarget[0], denyTarget[1])
      denyTaps += 1
      // 等待应用收到拒绝结果（toast）；点击落空（被异常弹窗拦截）时进入下一轮重新点击
      const waitUntil = Date.now() + 4000
      while (Date.now() < waitUntil) {
        await sleep(250)
        try {
          const seen = await pageEval(page, `return __toastSeen('麦克风权限被拒绝|权限被拒绝');`, { timeoutMs: 2500 })
          if (seen) { denied = true; break }
        } catch { /* ignore */ }
      }
      lastDenyFocus = device.focusInfo().replace(/\s+/g, ' ').slice(0, 200)
    }
    if (!denied) {
      const texts = device.uiDump().map(n => n.text || n.desc).filter(Boolean).slice(0, 12)
      throw new Error(`点击拒绝后未收到权限拒绝提示（拒绝点击 ${denyTaps} 次/尝试 ${denyRounds} 轮；焦点：${lastDenyFocus}；UI=${JSON.stringify(texts)}）`)
    }
    shot('05-record-permission-denied')
    const after = await pageEval(page, `
      return { toasts: window.__fvToasts || [], recordBtnVisible: Boolean(document.querySelector('.record-btn')) && document.querySelector('.record-btn').offsetParent !== null, alive: Boolean(document.querySelector('.interview-page')) };
    `)
    if (!after.alive) throw new Error('拒绝录音权限后页面崩溃')
    if (!after.recordBtnVisible) throw new Error('拒绝录音权限后录音按钮未恢复（可能卡在录音态）')
    let systemUiNote = 'SystemUI 原始状态由 finally 恢复'
    if (Number(apiLevel) === 26) {
      // 权限弹窗期间 API 26 SystemUI 可能经历多轮崩溃/重启：必须核实 SystemUIService 与 KeyguardService
      // 已稳定绑定到同一存活 SystemUI 进程后才算恢复；无法确认恢复即明确判本项失败（不伪造通过）。
      const recovered = await resolveSystemUiRecovery(device, { maxAttempts: 2, retryGapMs: 1500 })
      if (!recovered.ok) {
        throw new Error(`权限弹窗验证后 SystemUI 恢复失败（${recovered.reason}）：${recovered.message}；尝试=${recovered.attempts.map(a => `#${a.attempt}:${a.reason}@${a.lastStates}`).join(' / ')}；崩溃弹窗关闭 ${recovered.crashDialogsDismissed} 次；SystemUI 服务未确认恢复，本项判失败`)
      }
      systemUiNote = `SystemUI 已确认恢复：${recovered.message}（崩溃弹窗关闭 ${recovered.crashDialogsDismissed} 次，尝试 ${recovered.attempts.length} 次）`
    }
    return `系统权限弹窗出现（${JSON.stringify(dialogTexts)}）→ 点击拒绝（拒绝点击 ${denyTaps} 次/尝试 ${denyRounds} 轮；崩溃弹窗关闭 ${systemDialogDismissed} 次/事件 ${waitStats.crashDialogEvents}，重试点击录音 ${recordRetries} 次）→ 提示 ${JSON.stringify(after.toasts.filter(t => /权限/.test(t)))}，应用未崩溃（${systemUiNote}）`
  }, { retryOnSystemKill: true, device })

  // 17. 授权后录音 → 上传 → 音频下载与完整性
  await step(checks, 'record-upload', async () => {
    // 上一步的权限拒绝与系统弹窗（API 26 上 SystemUI 崩溃/恢复）可能把应用留在后台或失焦：
    // 先把应用稳定带到可交互前台（系统窗口焦点指向本应用 MainActivity），再授予权限、点击录音，
    // 避免 Capacitor 的 WebView 权限结果在 Activity 非前台/失焦时被延迟，导致 getUserMedia 挂起
    // API 26 进入前台前再次核实 SystemUI 服务稳定绑定（不只看 pidof）；确认失败会明确抛错，不放行录音步骤
    await prepareAppInteraction(device, { verifySystemUi: Number(apiLevel) === 26, label: '授权后录音前' })
    await waitPage(page, `return document.visibilityState === 'visible' && Boolean(document.querySelector('.record-btn')) && document.querySelector('.record-btn').offsetParent !== null;`, { timeoutMs: 12000, label: '应用可交互前台且录音按钮可见' })
    device.shell(`pm grant ${PKG} android.permission.RECORD_AUDIO`)
    await sleep(400)
    // isRecording 在 getUserMedia/MediaRecorder 就绪前即置为 true；通过仅在测试页面注入的探针
    // 观察 MediaRecorder.start 是否真正执行且至少产生 1 个非空分片（start(1000) 每 1s 产出一个分片），
    // 避免在录音器尚未就绪时点击停止导致误报“没录到声音”（不修改应用代码与行为）
    await pageEval(page, `
      if (!window.__fvRecProbe) {
        window.__fvRecProbe = { started: false, chunks: 0 };
        const origStart = MediaRecorder.prototype.start;
        MediaRecorder.prototype.start = function (...args) {
          try {
            this.addEventListener('dataavailable', e => {
              if (e.data && e.data.size > 0) window.__fvRecProbe.chunks += 1;
            });
          } catch { /* ignore */ }
          window.__fvRecProbe.started = true;
          return origStart.apply(this, args);
        };
      }
      return true;
    `)
    await pageEval(page, `__watchToasts(); window.__fvToasts = []; __click('.record-btn'); return true;`)
    await waitPage(page, `return Boolean(document.querySelector('.recording-indicator'));`, { timeoutMs: 8000, label: '录音指示器出现' })
    await waitPage(page, `return Boolean(window.__fvRecProbe && window.__fvRecProbe.started && window.__fvRecProbe.chunks >= 1);`, { timeoutMs: 20000, label: 'MediaRecorder 已启动并产生首个非空音频分片' })
    await sleep(300)
    shot('06-recording')
    await pageEval(page, `const ind = document.querySelector('.recording-indicator'); if (ind) ind.click(); else __clickText('.van-button', '停止录音'); return true;`)
    await waitPage(page, `return __all('audio.voice-audio').length >= 1 && Boolean(__all('audio.voice-audio')[0].getAttribute('src'));`, { timeoutMs: 45000, label: '录音上传并生成语音消息' })
    const audio = await pageEval(page, `
      const el = __all('audio.voice-audio')[0];
      const url = el.getAttribute('src');
      const res = await fetch(url);
      const buf = new Uint8Array(await res.arrayBuffer());
      const hex = Array.from(buf.slice(0, 4)).map(b => b.toString(16).padStart(2, '0')).join('');
      const token = localStorage.getItem('familyvault_auth_token');
      const intRes = await fetch('/api/upload/integrity', { headers: { Authorization: 'Bearer ' + token, 'X-Auth-Token': token } });
      const intJson = await intRes.json();
      const messages = __all('.message-item.user').map(n => (n.innerText || '').trim()).filter(Boolean);
      return {
        src: url,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        bytes: buf.length,
        hex,
        messages,
        toasts: window.__fvToasts || [],
        integrityStatus: intRes.status,
        summary: (intJson && intJson.data && intJson.data.summary) || null,
        items: ((intJson && intJson.data && intJson.data.items) || []).map(i => ({ kind: i.kind, status: i.status, size: i.size, mime: i.mimeType }))
      };
    `)
    if (audio.status !== 200) throw new Error(`音频签名 URL 下载状态异常：${audio.status}`)
    if (!(audio.bytes > 200)) throw new Error(`录音文件过小：${audio.bytes} bytes（可能未真正录音）`)
    if (!String(audio.src).includes('/api/upload/')) throw new Error(`语音消息未指向已上传媒体：${audio.src}`)
    if (audio.integrityStatus !== 200 || !audio.summary) throw new Error(`音频完整性接口异常：${audio.integrityStatus}`)
    const audioItem = (audio.items || []).find(i => i.kind === 'audio')
    if (!audioItem || audioItem.status !== 'ok') throw new Error(`完整性报告未确认音频：${JSON.stringify(audio.items)}`)
    if (audio.summary.missing || audio.summary.sizeMismatch) throw new Error(`完整性报告存在缺失/大小不符：${JSON.stringify(audio.summary)}`)
    shot('07-audio-message')
    return `录音上传成功：bytes=${audio.bytes} hex=${audio.hex} contentType=${audio.contentType} messages=${JSON.stringify(audio.messages)} integrity=${JSON.stringify(audio.summary)}`
  })

  // 18. 网络不可达与恢复：真实关闭宿主机隔离测试服务端并断开已有连接（设备侧连接被拒绝）。
  //     安全上下文（localhost）下 Service Worker 会用预缓存外壳启动应用，应用必须进入隔离恢复页而不是渲染旧数据；
  //     服务端恢复后点击「重试归档并继续」重新 hydrate 回到首页并保持登录态/家庭作用域。
  await step(checks, 'webview-offline-recovery', async () => {
    let hadController = false
    try {
      hadController = await pageEval(page, `return Boolean(navigator.serviceWorker && navigator.serviceWorker.controller);`, { timeoutMs: 5000 })
    } catch { /* ignore */ }
    await closeServer(server)
    await sleep(600)
    await navigate(page, `${TEST_SERVER_URL}/`)
    await sleep(2500)
    let offline = null
    let swOffline = false
    let errorPage = false
    for (let i = 0; i < 14; i += 1) {
      try {
        offline = await pageEval(page, `
          const text = document.body ? document.body.innerText : '';
          return {
            href: location.href,
            path: location.pathname,
            protocol: location.protocol,
            title: document.title || '',
            text: text.slice(0, 400),
            hasAppRoot: Boolean(document.querySelector('#app') && document.querySelector('#app').children.length > 0),
            hasStaleData: /BFamilyHeirloom|EmuHeirloomA/.test(text)
          };
        `, { timeoutMs: 8000 })
        const isolation = offline.hasAppRoot && offline.path === '/isolation-failure' &&
          /数据同步未成功|检查网络后重试|家庭数据隔离未完成/.test(offline.text || '')
        const errPage = offline.protocol === 'chrome-error:' || offline.hasAppRoot === false ||
          /ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|not available|无法访问|无法打开|网页无法打开/i.test(`${offline.title} ${offline.text}`)
        if (isolation) { swOffline = true; errorPage = false; break }
        if (errPage) { errorPage = true; swOffline = false; break }
      } catch {
        offline = null
      }
      await sleep(700)
    }
    if (!offline) offline = { href: '', path: '', protocol: '', title: '', text: '', hasAppRoot: false, hasStaleData: false }
    if (!swOffline && !errorPage) throw new Error(`断网后 WebView 未进入隔离态或错误页（可能仍渲染旧内容）：${JSON.stringify(offline)}`)
    if (swOffline && offline.hasStaleData) throw new Error(`Service Worker 离线外壳泄漏旧家庭数据：${offline.text}`)

    // 离线隔离态不得丢失本地会话 token 与家庭作用域（不自动清空旧数据）
    if (swOffline) {
      const offlineState = await pageEval(page, `
        return {
          token: Boolean(localStorage.getItem('familyvault_auth_token')),
          active: localStorage.getItem('familyvault__active_family') || ''
        };
      `)
      if (!offlineState.token) throw new Error('离线隔离页丢失登录 token')
      if (String(offlineState.active) !== String(familyB.familyId)) throw new Error(`离线隔离页丢失活动家庭作用域：${offlineState.active}`)
    }
    shot('08-webview-offline')

    // 恢复网络：同一隔离服务端重新监听端口（临时数据库与上传目录保持不变）
    await listenServer(server, TEST_SERVER_PORT)
    await sleep(1200)
    let recovered = false
    let lastErr = ''
    let recoveryMode = ''
    if (swOffline) {
      // 真实离线恢复交互：点击隔离恢复页的「重试归档并继续」重新 hydrate
      try {
        await waitPage(page, `
          const btns = __all('button');
          return btns.some(b => /重试归档并继续/.test((b.innerText || b.textContent || '').trim()));
        `, { timeoutMs: 8000, label: '隔离恢复页重试按钮' })
        await pageEval(page, `
          const btns = __all('button');
          const b = btns.find(x => /重试归档并继续/.test((x.innerText || x.textContent || '').trim()));
          if (b) b.click();
          return Boolean(b);
        `)
        await waitHomeUser(page, TEST_USER.displayName, 20000)
        recovered = true
        recoveryMode = '重试按钮'
      } catch (e) {
        lastErr = e.message
      }
    }
    if (!recovered) {
      for (let i = 0; i < 6 && !recovered; i += 1) {
        try {
          await navigate(page, `${TEST_SERVER_URL}/`)
          await waitPage(page, `return location.pathname === '/' && __hasText(${js(`当前用户：${TEST_USER.displayName}`)});`, { timeoutMs: 15000, label: '网络恢复后首页' })
          recovered = true
          recoveryMode = '重新加载'
        } catch (e) {
          lastErr = e.message
          await sleep(2000)
        }
      }
    }
    if (!recovered) throw new Error(`网络恢复后应用未能恢复加载：${lastErr}`)
    const state = await pageEval(page, `return { active: localStorage.getItem('familyvault__active_family') || '', token: Boolean(localStorage.getItem('familyvault_auth_token')) };`)
    if (!state.token || String(state.active) !== String(familyB.familyId)) throw new Error(`网络恢复后登录态或家庭作用域丢失：${JSON.stringify(state)}`)
    shot('09-network-recovered')
    const offlineDesc = swOffline
      ? `Service Worker 离线外壳进入隔离页 /isolation-failure（controller=${hadController}），未渲染旧家庭数据，token/activeFamily 保留`
      : `WebView 错误页 protocol=${offline.protocol || 'unknown'} text="${(offline.title || offline.text || '').replace(/\s+/g, ' ').slice(0, 80)}" hasAppRoot=${offline.hasAppRoot}`
    return `服务端不可达时：${offlineDesc}；服务恢复后通过${recoveryMode}回到首页（${TEST_USER.displayName}），activeFamily 保持`
  })

  // 19. PWA 离线缓存（Service Worker）：测试源为 localhost 安全上下文，实际检查 SW 激活、接管与预缓存
  let swProbe = { supported: false, secure: false }
  try {
    swProbe = await pageEval(page, `
      return {
        supported: 'serviceWorker' in navigator,
        secure: Boolean(window.isSecureContext),
        origin: location.origin
      };
    `, { timeoutMs: 8000 })
  } catch { /* ignore */ }
  if (swProbe.supported && swProbe.secure) {
    const swState = await pageEval(page, `
      const reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 20000))]);
      const keys = await caches.keys();
      let hasIndex = false;
      let cachedUrls = 0;
      for (let i = 0; i < keys.length; i += 1) {
        const c = await caches.open(keys[i]);
        const reqs = await c.keys();
        cachedUrls += reqs.length;
        for (let j = 0; j < reqs.length; j += 1) {
          const pathname = new URL(reqs[j].url).pathname;
          if (pathname.slice(-11) === '/index.html') hasIndex = true;
        }
      }
      return {
        registered: Boolean(reg && reg.active),
        controller: Boolean(navigator.serviceWorker.controller),
        caches: keys.length,
        cacheNames: keys,
        cachedUrls,
        hasIndex
      };
    `, { timeoutMs: 30000 }).catch(() => null)
    if (swState && swState.registered && swState.caches > 0 && swState.hasIndex) {
      record(checks, 'pwa-offline-cache', 'pass',
        `Service Worker 已激活并接管（controller=${swState.controller}），${swState.caches} 个缓存共缓存 ${swState.cachedUrls} 个资源，预缓存包含 index.html`)
    } else {
      record(checks, 'pwa-offline-cache', 'fail', `安全上下文下 Service Worker 未注册/未接管或未预缓存应用外壳：${JSON.stringify(swState)}`)
    }
  } else {
    record(checks, 'pwa-offline-cache', 'not-covered',
      `验收测试源 ${TEST_SERVER_URL} 是非安全上下文（isSecureContext=${swProbe.secure}, serviceWorker in navigator=${swProbe.supported}），无法在模拟器内验证 PWA 离线缓存；` +
      '由 build-and-smoke Job 的 e2e/pwa-offline-e2e.test.mjs 覆盖。')
  }

  // 20. 全程无崩溃检查（logcat）
  await step(checks, 'no-app-crash', async () => {
    const log = device.logcat()
    fs.writeFileSync(path.join(outDir, 'logcat.txt'), log)
    const lines = log.split(/\r?\n/)
    const crashLines = []
    for (let i = 0; i < lines.length; i += 1) {
      if (/AndroidRuntime:\s*FATAL EXCEPTION/.test(lines[i])) {
        const block = lines.slice(i, i + 6).join('\n')
        if (/Process:\s*com\.familyvault\.app/.test(block)) crashLines.push(block.replace(/\s+/g, ' ').slice(0, 400))
      }
    }
    if (crashLines.length) throw new Error(`logcat 出现应用崩溃日志：${crashLines.slice(0, 2).join(' || ')}`)
    const pageExceptions = (page?.exceptions || []).filter(e => !/ResizeObserver|Script error/i.test(e))
    const errorsText = `logcat 无 FATAL EXCEPTION；WebView Runtime.exceptionThrown=${page?.exceptions?.length || 0}${pageExceptions.length ? '（' + JSON.stringify(pageExceptions.slice(0, 3)) + '）' : ''}`
    return errorsText
  })

  closePage()
  return { deviceInfo }
}

// ---------------- 第四十一阶段：Android WebView Cookie 真实生命周期验收 ----------------

function pickHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const lower = String(name).toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v.join('; ') : String(v || '')
  }
  return ''
}

async function startCookieTestServer(root, certDir) {
  const tls = await import(pathToFileURL(path.join(root, 'e2e/tls-test-server.mjs')).href)
  const started = await tls.startHttpsTestServer({
    root,
    mode: 'cookie',
    port: COOKIE_TEST_SERVER_PORT,
    certDir,
    env: {
      // 显式隔离验收配置；仅用于临时测试进程，不修改生产配置
      NODE_ENV: 'production',
      AUTH_TRANSPORT: 'cookie',
      AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true',
      PUBLIC_BASE_URL: COOKIE_TEST_SERVER_URL,
      INITIAL_INVITATION_CODE: INVITE_CODE
    }
  })
  return started
}

function verifyCookieAcceptanceCert(dir) {
  // 验收 APK 构建阶段已在 network_security_config 中注入该证书作为 localhost 信任锚；
  // 运行阶段必须复用同一张证书启动 HTTPS 服务端（不得临时重签，否则信任锚不匹配）。
  const keyPath = path.join(dir, 'localhost-key.pem')
  const certPath = path.join(dir, 'localhost-cert.pem')
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    throw new Error(`未找到 Cookie 验收测试证书（${certPath}）：请先执行 --cookie-acceptance --build-only 生成验收 APK（构建与运行共享 FV_R41_TLS_CERT_DIR/RUNNER_TEMP）`)
  }
  return { keyPath, certPath }
}

async function readNativeCookies(page) {
  const res = await cdpSend(page, 'Network.getAllCookies', {}, 15000)
  return (res.cookies || []).map(c => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite: c.sameSite || '',
    expires: c.expires
  }))
}

function assertNativeCookieContract(cookies, stage) {
  const session = cookies.find(c => c.name === '__Host-fv_session')
  const csrf = cookies.find(c => c.name === '__Host-fv_csrf')
  assert.ok(session, `${stage}：原生 WebView Cookie 存储缺少 __Host-fv_session`)
  assert.ok(csrf, `${stage}：原生 WebView Cookie 存储缺少 __Host-fv_csrf`)
  for (const [label, cookie, httpOnly] of [['会话', session, true], ['CSRF', csrf, false]]) {
    assert.equal(cookie.httpOnly, httpOnly, `${stage}：${label} Cookie HttpOnly 属性错误`)
    assert.equal(cookie.secure, true, `${stage}：${label} Cookie 必须 Secure`)
    assert.equal(cookie.sameSite, 'Lax', `${stage}：${label} Cookie 必须 SameSite=Lax`)
    assert.equal(cookie.path, '/', `${stage}：${label} Cookie 必须 Path=/`)
    assert.equal(cookie.domain, 'localhost', `${stage}：${label} Cookie 不得设置 Domain`)
    assert.ok(cookie.expires > Date.now() / 1000, `${stage}：${label} Cookie 未过期`)
  }
  return { session, csrf }
}

// Cookie 验收拆除阶段实例锁释放错误（模块级由 runCookieAcceptance 与入口共享，避免遗漏门禁）
let cookieLockTeardownFailure = null

async function runCookieAcceptance({ device, apiLevel, outDir, checks, shots, server, guard, evidence, certDir: certDirOpt }) {
  const localPort = 9300 + (Number(apiLevel) || 0)
  const certDir = resolveCookieCertDir(certDirOpt)
  const cookieEvidence = {
    apiLevel: String(apiLevel),
    locationOrigin: null,
    isSecureContext: null,
    apiUrl: COOKIE_TEST_SERVER_URL,
    tls: { certDir, trustAnchor: 'isolated acceptance APK network_security_config (@raw/r41_test_ca) only', cert: null },
    nativeBridge: {
      jsInterface: NATIVE_COOKIE_BRIDGE,
      methods: [...ALLOWED_NATIVE_BRIDGE_METHODS],
      acceptanceBuildOnly: true,
      gradleProperty: 'fvAcceptanceCookieBridge=true',
      rawValuesReturned: false,
      writeMethodsExposed: false,
      fieldsReturned: ['name', 'present', 'valueLength', 'valueSha256'],
      attributesVerifiedVia: 'cdp Network.getAllCookies（CookieManager API 不暴露属性）'
    },
    bridgeBuild: null,
    requestOrigins: [],
    serverRequests: [],
    setCookies: [],
    cdpSetCookies: [],
    cookieSent: [],
    unauthorizedBearerHeaders: [],
    nativeCookies: {},
    nativeFlush: [],
    nativeRestartChecks: [],
    localStorage: {},
    restartProfiles: [],
    logoutRestart: null,
    logoutCleared: false,
    oldCookieReplayStatus: null,
    dbSessionRevoked: null,
    logcatFatalCount: 0,
    redaction: {
      applied: true,
      rawValuesStored: false,
      valueRepresentation: 'sha256-hex',
      nativeBridgeReturnsRawValues: false,
      logcatSanitization: null
    },
    artifactScan: null
  }
  evidence.cookieWebview = cookieEvidence
  let page = null
  const closePage = () => {
    try {
      if (page?.cdp) cdpSend(page, 'Network.disable', {}, 5000).catch(() => {})
      page?.close()
    } catch { /* ignore */ }
    page = null
  }
  const shot = name => {
    const file = path.join(outDir, `${name}.png`)
    if (device.screenshot(file)) shots.push(path.basename(file))
  }
  const waitBoot = async () => {
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      if ((device.shell('getprop sys.boot_completed').stdout || '').trim() === '1') return
      await sleep(1500)
    }
    throw new Error('设备未在 120s 内完成启动')
  }
  const enableNetworkCapture = async (p) => {
    await cdpSend(p, 'Network.enable', {}, 15000)
    p.cdp.onEvent(msg => {
      if (msg.method === 'Network.requestWillBeSent') {
        const req = msg.params?.request || {}
        const url = String(req.url || '')
        if (!url.startsWith(COOKIE_TEST_SERVER_URL + '/api/')) return
        const headers = req.headers || {}
        const origin = pickHeader(headers, 'Origin')
        const cookie = pickHeader(headers, 'Cookie')
        const authorization = pickHeader(headers, 'Authorization')
        const xAuthToken = pickHeader(headers, 'X-Auth-Token')
        const csrf = pickHeader(headers, 'X-CSRF-Token')
        const entry = {
          url, method: req.method, origin,
          cookieReceived: Boolean(cookie),
          cookieNames: cookie.split(';').map(s => s.split('=')[0].trim()).filter(Boolean),
          csrfHeader: Boolean(csrf),
          authorization: Boolean(authorization || xAuthToken),
          source: 'cdp'
        }
        cookieEvidence.requestOrigins.push(entry)
        if (cookie) cookieEvidence.cookieSent.push({ url, method: req.method, cookieNames: entry.cookieNames })
        if (authorization || xAuthToken) cookieEvidence.unauthorizedBearerHeaders.push({ url, method: req.method })
      } else if (msg.method === 'Network.responseReceived') {
        const res = msg.params?.response || {}
        const url = String(res.url || '')
        if (!url.startsWith(COOKIE_TEST_SERVER_URL + '/api/')) return
        const setCookie = pickHeader(res.headers, 'Set-Cookie')
        if (setCookie) {
          cookieEvidence.cdpSetCookies.push({
            url,
            status: res.status,
            source: 'cdp',
            ...redactSetCookieLine(setCookie)
          })
        }
      }
    })
  }

  // 1. 复用验收 APK 构建期注入的同一张测试证书启动 HTTPS 测试服务端
  //    （证书由 --cookie-acceptance --build-only 生成到共享目录并打包进验收 APK，不修改系统信任库）
  const certCheck = verifyCookieAcceptanceCert(certDir)
  cookieEvidence.tls.cert = path.basename(certCheck.certPath)
  const started = await startCookieTestServer(DEFAULT_ROOT, certDir)
  const certs = started.certs
  let cookieServer = started.server
  cookieEvidence.tls.androidCaName = certs.androidCaName
  // CDP Network.responseReceived 的 response.headers 不包含 Set-Cookie（协议层过滤），
  // 因此在真实 HTTPS 测试服务端响应写出时记录 Set-Cookie 响应头，证明 Cookie 由真实 HTTP 响应下发
  // （而非页面 JS document.cookie 伪造）；与 WebView 原生 Cookie 存储、请求 Cookie 头三方交叉验证。
  const httpSetCookiesRaw = []
  const httpRequests = []
  cookieEvidence.serverRequests = httpRequests
  cookieServer.prependListener('request', (req, res) => {
    const url = `${COOKIE_TEST_SERVER_URL}${req.url}`
    const cookie = String(req.headers.cookie || '')
    const auth = String(req.headers.authorization || req.headers['x-auth-token'] || '')
    const csrf = String(req.headers['x-csrf-token'] || '')
    if (url.startsWith(COOKIE_TEST_SERVER_URL + '/api/')) {
      const entry = {
        url,
        method: req.method,
        origin: String(req.headers.origin || ''),
        cookieReceived: Boolean(cookie),
        cookieNames: cookie.split(';').map(s => s.split('=')[0].trim()).filter(Boolean),
        csrfHeader: Boolean(csrf),
        authorization: Boolean(auth),
        source: 'https-server'
      }
      httpRequests.push(entry)
      if (cookie) cookieEvidence.cookieSent.push({ url, method: req.method, cookieNames: entry.cookieNames, source: 'https-server' })
      if (auth) cookieEvidence.unauthorizedBearerHeaders.push({ url, method: req.method, source: 'https-server' })
    }
    res.on('finish', () => {
      const raw = res.getHeader('set-cookie')
      const lines = Array.isArray(raw) ? raw : (raw ? [raw] : [])
      for (const line of lines) {
        httpSetCookiesRaw.push({
          url,
          method: req.method,
          status: res.statusCode,
          setCookie: String(line)
        })
        // 证据只保存名称/长度/SHA-256 摘要与安全属性，绝不保存 Set-Cookie 原始值（JWT/CSRF）
        cookieEvidence.setCookies.push({
          url,
          method: req.method,
          status: res.statusCode,
          source: 'https-server',
          ...redactSetCookieLine(String(line))
        })
      }
    })
  })
  cookieEvidence.setCookieObservation = {
    httpResponseHeader: true,
    cdpResponseReceived: true,
    note: 'CDP requestWillBeSent/responseReceived 不暴露 Cookie/Set-Cookie 头（协议层过滤）；以 HTTPS 服务端实际收到/写出的请求头与 Set-Cookie 响应头为准，并经 CDP 原生 Cookie 存储交叉验证'
  }
  // 服务端观测（真实 HTTPS 请求头）优先；CDP 观测作为补充（部分 WebView 版本不会在 requestWillBeSent 中携带 Cookie/Origin）
  const lastRequest = (pred) => {
    const fromServer = httpRequests.filter(pred)
    if (fromServer.length) return fromServer[fromServer.length - 1]
    const fromCdp = cookieEvidence.requestOrigins.filter(pred)
    return fromCdp[fromCdp.length - 1]
  }
  const rev = device.adb(['reverse', `tcp:${COOKIE_TEST_SERVER_PORT}`, `tcp:${COOKIE_TEST_SERVER_PORT}`])
  if (rev.status !== 0) throw new Error(`adb reverse tcp:${COOKIE_TEST_SERVER_PORT} 失败：${(rev.stderr || rev.stdout || '').slice(0, 300)}`)
  console.log(`[android-cookie] HTTPS 隔离测试服务端已启动：${started.base}（NODE_ENV=production AUTH_TRANSPORT=cookie AUTH_COOKIE_ROLLOUT_ACCEPTED=true，测试证书=${certCheck.certPath}）`)

  // 2. 原生 Cookie 测试桥构建证据（由 --cookie-acceptance --build-only 写入共享证书目录）：
  //    证明验收 APK 以 -PfvAcceptanceCookieBridge=true 构建且 dex 包含桥接标记；正式构建不含该桥（android-build-acceptance 校验）。
  const bridgeBuildPath = path.join(certDir, 'cookie-bridge-build-evidence.json')
  if (!fs.existsSync(bridgeBuildPath)) throw new Error(`缺少验收 APK 桥接构建证据：${bridgeBuildPath}（请先执行 --cookie-acceptance --build-only）`)
  const bridgeBuild = JSON.parse(fs.readFileSync(bridgeBuildPath, 'utf8'))
  if (!bridgeBuild.ok || !bridgeBuild.builtWithFlag || !(bridgeBuild.markersFound || []).includes(NATIVE_COOKIE_BRIDGE)) {
    throw new Error(`验收 APK 桥接构建证据无效：${JSON.stringify(bridgeBuild).slice(0, 300)}`)
  }
  cookieEvidence.bridgeBuild = bridgeBuild
  fs.writeFileSync(path.join(outDir, 'cookie-bridge-build-evidence.json'), JSON.stringify(bridgeBuild, null, 2))

  // 原生 Cookie 桥调用辅助：只允许 fvInspectCookies / fvFlushCookies 两个方法；
  // 桥只返回 Cookie 名称/存在状态/长度/SHA-256 摘要与 flush 元数据，绝不返回原始 JWT/CSRF。
  const BRIDGE_MISSING_RE = /不存在原生 Cookie 测试桥/
  const describePageForBridgeDiagnostics = async () => {
    try {
      return String(await pageEval(page, `
        const key = ${js(NATIVE_COOKIE_BRIDGE)};
        const bridge = window[key];
        return JSON.stringify({
          href: location.href,
          readyState: document.readyState,
          hasBridge: Object.prototype.hasOwnProperty.call(window, key),
          bridgeType: typeof bridge,
          bridgeMethods: bridge && (typeof bridge === 'object' || typeof bridge === 'function') ? Object.keys(bridge) : []
        });
      `, { timeoutMs: 5000 }) || '')
    } catch (e) {
      return `诊断求值失败：${String((e && e.message) || e).slice(0, 120)}`
    }
  }
  const callNativeBridge = async (method, arg, label, { diagnose = false } = {}) => {
    if (!ALLOWED_NATIVE_BRIDGE_METHODS.includes(method)) throw new Error(`非法原生 Cookie 桥方法：${method}`)
    const body = arg === undefined
      ? `const b = window[${js(NATIVE_COOKIE_BRIDGE)}]; if (!b || typeof b.${method} !== 'function') return null; return b.${method}();`
      : `const b = window[${js(NATIVE_COOKIE_BRIDGE)}]; if (!b || typeof b.${method} !== 'function') return null; return b.${method}(${js(arg)});`
    const raw = await pageEval(page, body)
    if (raw === null || raw === undefined || raw === '') {
      const diag = diagnose ? `；页面诊断=${await describePageForBridgeDiagnostics()}` : ''
      throw new Error(`${label}：当前页面不存在原生 Cookie 测试桥 ${NATIVE_COOKIE_BRIDGE}.${method}（仅验收构建注入）${diag}`)
    }
    let parsed
    if (typeof raw === 'string') {
      try { parsed = JSON.parse(raw) } catch { throw new Error(`${label}：原生桥返回非 JSON：${String(raw).slice(0, 120)}`) }
    } else {
      parsed = raw
    }
    return parsed
  }
  // 原生桥调用重试：WebView 在路由切换/首屏渲染瞬间的求值上下文可能暂时读不到 JS 接口对象
  // （已观测：API 34 注册成功跳转首页瞬间偶发）。仅在"桥接口对象暂时不可见"时在时间窗内重试；
  // 构建配置缺失（正式构建不含桥）会在时间窗耗尽后失败，错误附带页面诊断（href/readyState/bridge 类型/方法名），不掩盖真正缺失。
  const callNativeBridgeWithRetry = async (method, arg, label, { timeoutMs = 8000 } = {}) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        return await callNativeBridge(method, arg, label, { diagnose: Date.now() + 300 >= deadline })
      } catch (e) {
        const msg = String((e && e.message) || e)
        if (!BRIDGE_MISSING_RE.test(msg) || Date.now() >= deadline) throw e
        await sleep(250)
      }
    }
  }
  const nativeInspect = async (label) => {
    const parsed = await callNativeBridgeWithRetry('fvInspectCookies', COOKIE_TEST_SERVER_URL + '/', label)
    assert.equal(parsed.ok, true, `${label}：原生 CookieManager.getCookie 调用失败（${String(parsed.error || 'unknown')}）`)
    assert.equal(parsed.action, 'inspect')
    assert.equal(parsed.rawValueIncluded, false, `${label}：原生桥不得返回 Cookie 原始值`)
    assert.ok(Array.isArray(parsed.cookies), `${label}：原生桥返回缺少 cookies 列表`)
    return parsed
  }
  const waitNativeCookieState = async ({ present, label, timeoutMs = 20000 }) => {
    const deadline = Date.now() + timeoutMs
    let last = null
    let lastError = null
    while (Date.now() < deadline) {
      try {
        last = await nativeInspect(label)
        lastError = null
      } catch (e) {
        const msg = String((e && e.message) || e)
        // 桥接接口本身缺失属于构建配置错误，立即失败；页面跳转/上下文切换导致的求值异常则重试
        if (/不存在原生 Cookie 测试桥|非法原生 Cookie 桥方法|原生桥返回非 JSON/.test(msg)) throw e
        lastError = e
        await sleep(250)
        continue
      }
      const state = Object.fromEntries((last.cookies || []).map(c => [c.name, c]))
      const s = state['__Host-fv_session']
      const c = state['__Host-fv_csrf']
      if (s && c && s.present === present && c.present === present) return last
      await sleep(200)
    }
    throw new Error(`${label}：原生 CookieManager.getCookie 未在 ${timeoutMs}ms 内确认会话与 CSRF Cookie ${present ? '存在' : '已清除'}（最后观测：${JSON.stringify((last && last.cookies) || [])}${lastError ? `；最后错误：${String(lastError.message || lastError).slice(0, 200)}` : ''}）`)
  }
  const assertNativeState = (before, after, expectedPresent, stage) => {
    for (const name of ['__Host-fv_session', '__Host-fv_csrf']) {
      const b = (before.cookies || []).find(c => c.name === name)
      const a = (after.cookies || []).find(c => c.name === name)
      assert.ok(b && a, `${stage}：原生桥返回缺少 ${name}`)
      assert.equal(b.present, expectedPresent, `${stage}：flush 前 ${name} 存在状态应为 ${expectedPresent}`)
      assert.equal(a.present, expectedPresent, `${stage}：flush 后 ${name} 存在状态应为 ${expectedPresent}`)
      if (expectedPresent) {
        assert.equal(a.valueSha256, b.valueSha256, `${stage}：flush 前后 ${name} 摘要不一致（Cookie 被意外修改）`)
        assert.match(a.valueSha256, /^[0-9a-f]{64}$/, `${stage}：${name} 摘要必须为 SHA-256 hex`)
      } else {
        assert.equal(a.valueSha256, '', `${stage}：${name} 已清除时摘要必须为空`)
      }
    }
  }
  const assertNativeMatchesCdp = (nativeResult, cdpCookies, stage) => {
    const map = Object.fromEntries((nativeResult.cookies || []).map(c => [c.name, c]))
    for (const [name, label] of [['__Host-fv_session', '会话'], ['__Host-fv_csrf', 'CSRF']]) {
      const cdp = (cdpCookies || []).find(c => c.name === name)
      assert.ok(cdp, `${stage}：CDP 原生 Cookie 存储缺少 ${name}`)
      const nat = map[name]
      assert.ok(nat && nat.present === true, `${stage}：CookieManager.getCookie 未确认${label} Cookie 存在`)
      assert.equal(nat.valueSha256, sha256Hex(cdp.value), `${stage}：CookieManager.getCookie 摘要与 WebView 原生 Cookie 存储不一致（${name}）`)
      assert.equal(Number(nat.valueLength), String(cdp.value || '').length, `${stage}：CookieManager.getCookie 长度与 WebView 原生 Cookie 存储不一致（${name}）`)
    }
  }
  const nativeFlush = async (label) => {
    const result = await callNativeBridgeWithRetry('fvFlushCookies', undefined, `${label}：flush`)
    assert.equal(result.ok, true, `${label}：CookieManager.flush() 失败（${String(result.error || 'unknown')}）`)
    assert.equal(result.action, 'flush')
    assert.equal(result.api, 'CookieManager.getInstance().flush()')
    assert.equal(result.mainThread, false, `${label}：flush() 不得在 Android UI 主线程执行`)
    assert.equal(result.thread, 'fv-cookie-io', `${label}：flush() 必须在专用后台线程 fv-cookie-io 执行`)
    assert.ok(Number(result.sdkInt) >= 21, `${label}：CookieManager.flush() 要求 API >= 21`)
    return result
  }

  // ---- WebView getCookie 能力探测与平台缺陷降级（第四十一阶段补修） ----
  // Android WebView < 74（Chromium M74 之前）的 CookieManager.getCookie() 走默认 net::CookieOptions：
  // M69 的 android_webview/browser/cookie_manager.cc 仅执行 options.set_include_httponly() 后调用
  // GetCookieListWithOptionsAsync，而 CookieOptions 默认 SameSiteCookieMode 为"排除 SameSite Cookie"；
  // M74 起显式 options.set_same_site_cookie_context(SAME_SITE_STRICT) 后才会返回 SameSite=Lax Cookie。
  // 因此 WebView 69（API 26 模拟器镜像自带）上 getCookie 对带 SameSite=Lax 的
  // __Host-fv_session / __Host-fv_csrf 恒返回空，属平台读取 API 缺陷而非 Cookie 未写入/未持久化。
  // 该场景下仍调用并记录 getCookie，但存在性断言改用：document.cookie（非 HttpOnly CSRF）+ CDP 原生
  // Cookie 存储（会话+CSRF）+ flush 后 run-as 只读扫描 WebView 原生 Cookie SQLite 存储名称标记。
  const WEBVIEW_GETCOOKIE_SAMESITE_FIX_MAJOR = 74
  const detectWebView = async () => {
    let ua = ''
    try { ua = String(await pageEval(page, `return navigator.userAgent || '';`) || '') } catch { /* ignore */ }
    const uaMatch = ua.match(/Chrome\/(\d+)\.([0-9.]+)/)
    let dumpsys = ''
    try { dumpsys = device.shell('dumpsys webviewupdate').stdout || '' } catch { /* ignore */ }
    const pkgMatch = dumpsys.match(/Current WebView package[^:]*:\s*\(([^,)]+),\s*([^)]+)\)/)
    const pkgVersion = pkgMatch ? String(pkgMatch[2]).trim() : null
    const pkgMajor = pkgVersion ? (Number(pkgVersion.split('.')[0]) || 0) : 0
    const uaMajor = uaMatch ? (Number(uaMatch[1]) || 0) : 0
    const major = pkgMajor || uaMajor
    const providerVersion = pkgVersion || (uaMatch ? `${uaMatch[1]}.${uaMatch[2]}` : null)
    return {
      providerPackage: pkgMatch ? String(pkgMatch[1]).trim() : null,
      providerVersion,
      major,
      userAgentChromeMajor: uaMatch ? Number(uaMatch[1]) : null,
      // 探测失败（major=0）时按严格模式处理（不使用降级），避免未知版本被静默降级
      getCookieIncludesSameSiteCookies: major === 0 ? true : major >= WEBVIEW_GETCOOKIE_SAMESITE_FIX_MAJOR,
      fixMajor: WEBVIEW_GETCOOKIE_SAMESITE_FIX_MAJOR,
      detectionSources: ['dumpsys webviewupdate', 'navigator.userAgent']
    }
  }
  const readDocumentCookies = async () => {
    const raw = String(await pageEval(page, `return (typeof document !== 'undefined' && document.cookie) || '';`) || '')
    const entries = {}
    for (const part of raw.split(';')) {
      const item = part.trim()
      if (!item) continue
      const eq = item.indexOf('=')
      if (eq <= 0) continue
      const name = item.slice(0, eq).trim()
      const value = item.slice(eq + 1).trim()
      entries[name] = { present: value.length > 0, valueLength: value.length, valueSha256: value ? sha256Hex(value) : '' }
    }
    const pick = name => entries[name] || { present: false, valueLength: 0, valueSha256: '' }
    return {
      source: 'document.cookie（WebView 渲染进程可见的非 HttpOnly Cookie，仅记录名称/长度/SHA-256）',
      rawValueStored: false,
      session: pick('__Host-fv_session'),
      csrf: pick('__Host-fv_csrf'),
      otherCookieNames: Object.keys(entries).filter(n => n !== '__Host-fv_session' && n !== '__Host-fv_csrf')
    }
  }
  const COOKIE_STORE_BASENAME_RE = /^Cookies(-wal|-journal|-shm)?$/
  const readWebViewCookieStore = (secrets = []) => {
    // 仅用于 WebView < 74 的降级验证：debug 验收构建可用 run-as 读取应用私有目录，
    // 只把 Cookie 名称标记与"是否出现原始值"的布尔结果写入证据，不保存数据库字节。
    const findCmd = `run-as ${PKG} sh -c 'find app_webview -type f 2>/dev/null'`
    let paths = String(device.shell(findCmd).stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    if (!paths.length) {
      const absCmd = `run-as ${PKG} sh -c 'find /data/data/${PKG}/app_webview -type f 2>/dev/null'`
      paths = String(device.shell(absCmd).stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    }
    let cookiePaths = paths.filter(p => COOKIE_STORE_BASENAME_RE.test(p.split('/').pop() || ''))
    if (!cookiePaths.length) {
      const ls = String(device.shell(`run-as ${PKG} sh -c 'ls -R app_webview 2>/dev/null'`).stdout || '')
      cookiePaths = ls.split(/\r?\n/).map(s => s.trim()).filter(p => COOKIE_STORE_BASENAME_RE.test(p.split('/').pop() || '') && /app_webview/.test(p))
    }
    const blobs = []
    for (const p of cookiePaths) {
      const res = device.adb(['exec-out', `run-as ${PKG} cat ${p}`], { timeout: 30000, encoding: 'latin1' })
      if (res.status === 0 && res.stdout) blobs.push({ path: p, bytes: res.stdout.length, text: res.stdout })
    }
    const text = blobs.map(b => b.text).join('\n')
    return {
      source: 'WebView 原生 Cookie SQLite 存储（run-as 只读扫描名称标记，不写入证据）',
      files: blobs.map(b => ({ path: b.path, bytes: b.bytes })),
      sessionNamePersisted: text.includes('__Host-fv_session'),
      csrfNamePersisted: text.includes('__Host-fv_csrf'),
      rawValuesInStore: Boolean(secrets.filter(Boolean).length && secrets.filter(Boolean).some(v => text.includes(v)))
    }
  }
  const assertLegacyCookiePresence = (doc, cdpCookies, expectedPresent, stage) => {
    assert.ok(doc && doc.csrf && doc.session, `${stage}：缺少 document.cookie 观测结果`)
    assert.equal(doc.csrf.present, expectedPresent, `${stage}：document.cookie 中 __Host-fv_csrf 存在状态应为 ${expectedPresent}`)
    if (expectedPresent) {
      const csrfCdp = (cdpCookies || []).find(c => c.name === '__Host-fv_csrf')
      assert.ok(csrfCdp, `${stage}：CDP 原生 Cookie 存储缺少 __Host-fv_csrf`)
      assert.equal(doc.csrf.valueSha256, sha256Hex(csrfCdp.value), `${stage}：document.cookie 中 __Host-fv_csrf 摘要与 WebView 原生存储不一致`)
    } else {
      assert.equal(doc.csrf.valueSha256, '', `${stage}：__Host-fv_csrf 已清除时摘要必须为空`)
    }
    assert.equal(doc.session.present, false, `${stage}：HttpOnly 会话 Cookie 不得出现在 document.cookie`)
  }

  await step(checks, 'install', async () => {
    device.shell(`pm clear ${PKG}`)
    const apkPath = path.join(DEFAULT_ROOT, APK_REL)
    const out = device.install(apkPath)
    const list = device.shell(`pm list packages ${PKG}`).stdout || ''
    if (!list.includes(`package:${PKG}`)) throw new Error('安装后 pm list packages 未找到应用')
    return out.replace(/\s+/g, ' ').slice(0, 200)
  })

  let oldSessionValue = ''
  let oldSessionSha256 = ''

  try {
    await step(checks, 'cookie-session-webview', async () => {
      device.adb(['logcat', '-c'])
      const launched = await launchFresh(device, localPort, 60000)
      page = launched.page
      await enableNetworkCapture(page)
      // waitAppMounted 只保证 #app 已渲染；路由守卫重定向（/ → /welcome）与异步页面组件加载存在竞态，
      // 必须先等待首屏路由稳定，再进行后续 origin/欢迎页/登录页判断
      await waitPage(page, `return location.pathname === '/welcome' || location.pathname === '/login' || Boolean(document.querySelector('.welcome-page')) || Boolean(document.querySelector('#panel-login'));`, { timeoutMs: 20000, label: 'Cookie 验收首屏路由就绪' })
      const env = JSON.parse(await pageEval(page, `
        return JSON.stringify({
          origin: location.origin,
          path: location.pathname,
          secure: window.isSecureContext,
          href: location.href
        });
      `))
      cookieEvidence.locationOrigin = env.origin
      cookieEvidence.isSecureContext = env.secure
      assert.equal(env.origin, COOKIE_TEST_SERVER_URL, `WebView location.origin 必须为 ${COOKIE_TEST_SERVER_URL}`)
      assert.equal(env.secure, true, 'WebView 必须处于 HTTPS 安全上下文（Secure Cookie 前提）')

      // WebView 版本探测：决定 CookieManager.getCookie 是否受平台 SameSite 过滤缺陷影响
      const webView = await detectWebView()
      cookieEvidence.webView = webView
      const legacyGetCookie = !webView.getCookieIncludesSameSiteCookies
      const platformLimitation = legacyGetCookie ? {
        code: 'webview-getcookie-excludes-samesite',
        webViewProvider: webView.providerPackage,
        webViewVersion: webView.providerVersion,
        webViewMajor: webView.major,
        fixedInWebViewMajor: WEBVIEW_GETCOOKIE_SAMESITE_FIX_MAJOR,
        description: 'Android WebView < 74 的 CookieManager.getCookie() 使用默认 net::CookieOptions（默认排除 SameSite Cookie）：M69 的 android_webview/browser/cookie_manager.cc 仅调用 options.set_include_httponly()；M74 起显式 options.set_same_site_cookie_context(SAME_SITE_STRICT) 才返回 SameSite=Lax Cookie。本设备 getCookie 对 __Host-fv_session/__Host-fv_csrf 恒为空，属平台读取 API 缺陷，不代表 Cookie 未写入或未落盘。',
        getCookieStillInvokedAndRecorded: true,
        substituteVerification: [
          'document.cookie：非 HttpOnly 的 __Host-fv_csrf 存在性与 SHA-256 摘要（对照 CDP 原生存储）',
          'CDP Network.getAllCookies：WebView 原生 Cookie 存储全量视图（含 HttpOnly 会话 Cookie）及摘要比对',
          'flush 后 run-as 只读扫描 WebView 原生 Cookie SQLite 存储名称标记（证明已落盘，不读取/不保存原始值）',
          '强杀重启后应用由原生 Cookie 存储自动恢复会话并通过 /api/auth/me（200）与数据页面'
        ]
      } : null
      if (platformLimitation) {
        cookieEvidence.platformLimitation = platformLimitation
        console.log(`[android-cookie] WebView < ${WEBVIEW_GETCOOKIE_SAMESITE_FIX_MAJOR} 平台缺陷降级：${JSON.stringify(webView)}`)
      } else {
        console.log(`[android-cookie] WebView 探测：${JSON.stringify(webView)}`)
      }

      // 第四十六阶段补修（API 34 首文档竞态）：注册/登录前的首个文档即验证原生测试桥可见。
      // 根因：验收 MainActivity 曾在 super.onCreate() 之后才 addJavascriptInterface，晚于 Capacitor
      // 在 Bridge 构造中执行的首个 webView.loadUrl(appUrl)；WebView 113 上偶发首文档未携带 JS 接口，
      // 且 SPA 全程不重建文档，注册后重试 8s 也无法恢复。修复后将注册提前到 load() 覆写中（loadUrl 之前），
      // 此处首屏探测真实证明桥在首个文档即存在；若仍缺失（构建未启用验收桥），立即以明确错误失败。
      const startupBridgeProbe = await nativeInspect('启动首屏原生桥探活')
      cookieEvidence.nativeBridgeStartupProbe = {
        checkedAt: 'first-route-ready-before-register',
        ok: startupBridgeProbe.ok === true,
        action: startupBridgeProbe.action,
        rawValueIncluded: startupBridgeProbe.rawValueIncluded,
        webViewMajor: webView.major
      }

      // 欢迎页 → 登录/注册页
      if (env.path === '/welcome' || await pageEval(page, `return Boolean(document.querySelector('.welcome-page'));`)) {
        await waitPage(page, `return Boolean(document.querySelector('.welcome-page button'));`, { timeoutMs: 15000, label: '欢迎页开始按钮' })
        const welcomeClick = await pageEval(page, `
          const btn = __all('.welcome-page button').find(b => /开始使用/.test(b.innerText || b.textContent || ''));
          if (btn) { btn.click(); return 'start-button'; }
          __click('.skip-btn');
          return 'skip';
        `)
        try {
          await waitPage(page, `return location.pathname === '/login' && Boolean(document.querySelector('#panel-login'));`, { timeoutMs: 12000, label: '欢迎页进入登录页' })
        } catch (e) {
          console.log(`[android-cookie] 欢迎页按钮(${welcomeClick})未进入登录页，回退点击跳过：${e.message.slice(0, 140)}`)
          await pageEval(page, `__click('.skip-btn'); return true;`)
          await waitPage(page, `return location.pathname === '/login' && Boolean(document.querySelector('#panel-login'));`, { timeoutMs: 12000, label: '跳过欢迎页进入登录页' })
        }
      }
      await waitPage(page, `return Boolean(document.querySelector('#panel-login'));`, { timeoutMs: 15000, label: '登录面板' })
      await pageEval(page, `
        const p = document.querySelector('#panel-register');
        if (!p || p.offsetParent === null) {
          const tab = __all('[role="tab"], .van-tab').find(t => /注册/.test(t.innerText || t.textContent || ''));
          if (tab) tab.click();
        }
        return true;
      `)
      await waitPage(page, `return Boolean(document.querySelector('#panel-register')) && document.querySelector('#panel-register').offsetParent !== null;`, { timeoutMs: 10000, label: '注册面板' })
      await pageEval(page, `
        __set(__q('#panel-register input[name="username"]'), ${js(TEST_USER.username)});
        __set(__q('#panel-register input[name="displayName"]'), ${js(TEST_USER.displayName)});
        __set(__q('#panel-register input[name="password"]'), ${js(TEST_USER.password)});
        __set(__q('#panel-register input[name="confirmPassword"]'), ${js(TEST_USER.password)});
        __set(__q('#panel-register input[name="invitationCode"]'), ${js(INVITE_CODE)});
        __click('#panel-register button[type="submit"]');
        return true;
      `)
      await waitHomeUser(page, TEST_USER.displayName, 30000)
      shot('cookie-01-register')

      // 原生 WebView Cookie 存储校验（证据只保留摘要，不含原始值）+ Set-Cookie 属性校验（值已脱敏）
      const afterRegister = await readNativeCookies(page)
      cookieEvidence.nativeCookies.afterRegister = redactCookies(afterRegister)
      const { session, csrf } = assertNativeCookieContract(afterRegister, '注册后')
      oldSessionValue = session.value
      oldSessionSha256 = sha256Hex(oldSessionValue)
      // 运行期敏感值只用于脱敏与产物扫描（仅内存），不写入任何证据文件
      runtimeSensitiveValues.add(session.value)
      runtimeSensitiveValues.add(csrf.value)
      cookieEvidence.localStorage.afterRegister = redactLocalStorage(JSON.parse(await pageEval(page, `
        const out = {};
        for (let i = 0; i < localStorage.length; i += 1) out[localStorage.key(i)] = localStorage.getItem(localStorage.key(i));
        return JSON.stringify(out);
      `)))
      const jwtRe = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
      for (const [k, v] of Object.entries(cookieEvidence.localStorage.afterRegister)) {
        assert.equal(jwtRe.test(String(v || '')), false, `客户端不得保存 JWT：${k}`)
      }
      assert.ok(String(cookieEvidence.localStorage.afterRegister['familyvault_auth_token'] || '').startsWith('cookie-session:'), 'Cookie 模式本地仅保存非凭据会话标记')
      // 客户端为 CSRF 双提交在 localStorage 保存令牌：证据只允许 SHA-256 摘要，不得保存原始令牌
      assert.match(String(cookieEvidence.localStorage.afterRegister['familyvault_csrf_token'] || ''), /^sha256:[0-9a-f]{64}$/, 'CSRF 令牌进入证据前必须以 SHA-256 摘要脱敏')
      assert.equal(JSON.stringify(cookieEvidence.localStorage.afterRegister).includes(csrf.value), false, 'localStorage 证据不得包含原始 CSRF 令牌')
      // 等待服务端 finish 事件写入 Set-Cookie（与客户端 fetch 完成存在极短竞态）
      let sessionSetCookie = null
      let csrfSetCookie = null
      for (let i = 0; i < 20 && !(sessionSetCookie && csrfSetCookie); i += 1) {
        sessionSetCookie = httpSetCookiesRaw.find(e => e.setCookie.startsWith('__Host-fv_session='))
        csrfSetCookie = httpSetCookiesRaw.find(e => e.setCookie.startsWith('__Host-fv_csrf='))
        if (!(sessionSetCookie && csrfSetCookie)) await sleep(150)
      }
      assert.ok(sessionSetCookie && csrfSetCookie,
        `必须通过真实 HTTP 响应下发会话与 CSRF Cookie（服务端响应 Set-Cookie 记录=${httpSetCookiesRaw.length}，CDP=${cookieEvidence.cdpSetCookies.length}）`)
      for (const line of [sessionSetCookie.setCookie, csrfSetCookie.setCookie]) {
        assert.match(line, /Path=\//)
        assert.match(line, /SameSite=Lax/)
        assert.match(line, /Secure/)
        assert.doesNotMatch(line, /Domain=/i)
      }
      assert.match(sessionSetCookie.setCookie, /HttpOnly/)
      assert.doesNotMatch(csrfSetCookie.setCookie, /HttpOnly/)

      // 第四十一阶段补修：登录成功后先用原生 CookieManager.getCookie 确认会话与 CSRF Cookie 存在，
      // 再在专用后台线程调用原生 CookieManager.flush() 同步落盘，flush 成功且复核 Cookie 摘要未变化后
      // 才允许 force-stop。不再以固定批量提交等待时间作为持久化判据。
      // WebView < 74 平台缺陷（getCookie 不返回 SameSite Cookie）时走 cookieEvidence.platformLimitation 记录的降级验证链。
      let nativeBeforeFlush = null
      let registerBeforeState = null
      if (!legacyGetCookie) {
        nativeBeforeFlush = await waitNativeCookieState({ present: true, label: '注册后原生 getCookie' })
        assertNativeMatchesCdp(nativeBeforeFlush, afterRegister, '注册后')
        registerBeforeState = summarizeNativeInspect(nativeBeforeFlush)
      } else {
        const nativeBefore = await nativeInspect('注册后原生 getCookie')
        const docBefore = await readDocumentCookies()
        assertLegacyCookiePresence(docBefore, afterRegister, true, '注册后')
        registerBeforeState = {
          verificationSource: 'document.cookie+cdp（WebView < 74 getCookie 平台缺陷降级）',
          nativeGetCookie: summarizeNativeInspect(nativeBefore),
          documentCookie: docBefore
        }
      }
      const registerFlush = await nativeFlush('注册后')
      let registerAfterState = null
      if (!legacyGetCookie) {
        const nativeAfterFlush = await waitNativeCookieState({ present: true, label: '注册后 flush 后原生 getCookie' })
        assertNativeMatchesCdp(nativeAfterFlush, afterRegister, '注册后 flush 复核')
        assertNativeState(nativeBeforeFlush, nativeAfterFlush, true, '注册后')
        registerAfterState = summarizeNativeInspect(nativeAfterFlush)
      } else {
        const nativeAfter = await nativeInspect('注册后 flush 后原生 getCookie')
        const docAfter = await readDocumentCookies()
        assertLegacyCookiePresence(docAfter, afterRegister, true, '注册后 flush 复核')
        assert.deepEqual(docAfter.csrf, registerBeforeState.documentCookie.csrf, '注册后 flush 前后 document.cookie 中 __Host-fv_csrf 摘要不一致（Cookie 被意外修改）')
        const diskStore = readWebViewCookieStore([session.value, csrf.value])
        assert.ok(diskStore.files.length > 0, '注册后 flush 后未找到 WebView 原生 Cookie SQLite 存储文件（run-as 扫描为空）')
        assert.ok(diskStore.sessionNamePersisted, '注册后 flush 后 WebView 原生 Cookie 存储未落盘 __Host-fv_session')
        assert.ok(diskStore.csrfNamePersisted, '注册后 flush 后 WebView 原生 Cookie 存储未落盘 __Host-fv_csrf')
        registerAfterState = {
          verificationSource: 'document.cookie+cdp+webview-cookie-sqlite（WebView < 74 getCookie 平台缺陷降级）',
          nativeGetCookie: summarizeNativeInspect(nativeAfter),
          documentCookie: docAfter,
          diskStore
        }
      }
      cookieEvidence.nativeFlush.push({
        stage: 'afterRegister',
        trigger: 'register',
        flush: registerFlush,
        before: registerBeforeState,
        after: registerAfterState,
        verificationSource: legacyGetCookie ? 'document.cookie+cdp+webview-cookie-sqlite' : 'CookieManager.getCookie',
        hashesUnchanged: true,
        forceStopAfterFlush: true
      })

      // /api/auth/me 由 Cookie 完成，无 Authorization
      const me = JSON.parse(await pageEval(page, `
        const res = await fetch('/api/auth/me', { credentials: 'include' });
        return JSON.stringify({ status: res.status, user: await res.json() });
      `))
      assert.equal(me.status, 200, 'Cookie 必须能完成 /api/auth/me')
      const meReq = lastRequest(e => e.url.endsWith('/api/auth/me'))
      assert.ok(meReq && meReq.cookieReceived && !meReq.authorization, '/api/auth/me 必须发送 Cookie 且不发送 Bearer')

      // 家庭数据读取与写入（UI 真实操作）
      await navigate(page, `${COOKIE_TEST_SERVER_URL}/heirloom`)
      await waitPage(page, `return Boolean(document.querySelector('.heirloom-page'));`, { timeoutMs: 25000, label: '传家宝页面' })
      await sleep(400)
      await pageEval(page, `__click('.heirloom-page .fab'); return true;`)
      await waitPage(page, `return Boolean(document.querySelector('.add-form')) && document.querySelector('.add-form').offsetParent !== null;`, { timeoutMs: 10000, label: '新增表单' })
      await pageEval(page, `
        const form = document.querySelector('.add-form');
        __set(form.querySelector('input[name="title"]'), ${js('EmuCookieHeirloom')});
        __set(form.querySelector('textarea[name="content"]'), 'Android WebView Cookie 真实写入');
        form.querySelector('input[name="category"]').click();
        return true;
      `)
      await waitPage(page, `return Boolean(document.querySelector('.van-picker__confirm'));`, { timeoutMs: 6000, label: '分类选择器' })
      await sleep(350)
      await pageEval(page, `__click('.van-picker__confirm'); return true;`)
      await sleep(350)
      await pageEval(page, `const form = document.querySelector('.add-form'); form.querySelector('button[type="submit"]').click(); return true;`)
      await waitPage(page, `return __all('.card-title').some(n => (n.innerText || '').includes(${js('EmuCookieHeirloom')}));`, { timeoutMs: 8000, label: '传家宝卡片出现' })
      await sleep(1800) // 等待 500ms 防抖上传 + 网络请求
      const writeReq = lastRequest(e => e.url.includes('/api/data/heirlooms') && e.method === 'PUT')
      assert.ok(writeReq && writeReq.cookieReceived && writeReq.csrfHeader && !writeReq.authorization, `Cookie 模式数据写入必须携带会话 Cookie + CSRF 且无 Bearer（实际记录：${JSON.stringify(writeReq || null)}）`)
      assert.ok(cookieEvidence.unauthorizedBearerHeaders.length === 0, 'Cookie 模式不得出现 Bearer 请求头')
      await navigate(page, `${COOKIE_TEST_SERVER_URL}/heirloom`)
      await waitPage(page, `return Boolean(document.querySelector('.heirloom-page')) && __all('.card-title').some(n => (n.innerText || '').includes(${js('EmuCookieHeirloom')}));`, { timeoutMs: 20000, label: '重载后读回传家宝' })
      shot('cookie-02-data-readwrite')

      // 第四十一阶段补修：注册后原生 CookieManager.flush() 已同步落盘（不使用固定等待）。
      // 直接强制停止并重启两次：验证已落盘 Cookie 由 Android 原生 WebView Cookie 存储自动恢复，
      // 不复制、不注入、不手动设置任何 Cookie，也不重新登录。
      for (let cycle = 1; cycle <= 2; cycle += 1) {
        device.forceStop()
        await sleep(1000)
        closePage()
        const restarted = await launchFresh(device, localPort, 60000)
        page = restarted.page
        await enableNetworkCapture(page)
        const cookiesAfterRestart = await readNativeCookies(page)
        cookieEvidence.nativeCookies[`afterForceStopRestart${cycle}`] = redactCookies(cookiesAfterRestart)
        const pair = assertNativeCookieContract(cookiesAfterRestart, `第 ${cycle} 次强杀重启后`)
        const restartedSha = sha256Hex(pair.session.value)
        assert.equal(restartedSha, oldSessionSha256, `第 ${cycle} 次重启后原生 WebView 会话 Cookie 摘要未保持（未手动复制 Cookie，必须由原生持久化存储恢复）`)
        let restartCheckExtra
        if (!legacyGetCookie) {
          const nativeRestart = await waitNativeCookieState({ present: true, label: `第 ${cycle} 次强杀重启后原生 getCookie` })
          assertNativeMatchesCdp(nativeRestart, cookiesAfterRestart, `第 ${cycle} 次强杀重启后`)
          restartCheckExtra = { nativeGetCookie: summarizeNativeInspect(nativeRestart) }
        } else {
          const nativeRestart = await nativeInspect(`第 ${cycle} 次强杀重启后原生 getCookie`)
          const docRestart = await readDocumentCookies()
          assertLegacyCookiePresence(docRestart, cookiesAfterRestart, true, `第 ${cycle} 次强杀重启后`)
          restartCheckExtra = { nativeGetCookie: summarizeNativeInspect(nativeRestart), documentCookie: docRestart }
        }
        cookieEvidence.nativeRestartChecks.push({
          cycle,
          ...restartCheckExtra,
          verificationSource: legacyGetCookie ? 'document.cookie+cdp+webview-restored-store' : 'CookieManager.getCookie',
          sessionSha256Preserved: restartedSha === oldSessionSha256,
          cookieCount: cookiesAfterRestart.length
        })
        await waitHomeUser(page, TEST_USER.displayName, 30000)
        cookieEvidence.restartProfiles.push({
          cycle,
          restoredHomeUser: TEST_USER.displayName,
          sessionCookiePreserved: restartedSha === oldSessionSha256,
          sessionValueSha256: restartedSha,
          nativeCookieCount: cookiesAfterRestart.length,
          restoredByNativeCookieStore: true,
          cookieCopiedByTest: false
        })
        shot(`cookie-0${cycle + 2}-restart${cycle}`)
      }

      // UI 退出登录 → 服务端 Set-Cookie 删除响应 → 原生 getCookie 确认清除 → 原生 flush → 复核清除
      await navigate(page, COOKIE_TEST_SERVER_URL)
      await waitHomeUser(page, TEST_USER.displayName, 20000)
      await pageEval(page, `__clickText('.van-button', '^退出$'); return true;`)
      await waitPage(page, `return location.pathname === '/login' && Boolean(document.querySelector('#panel-login'));`, { timeoutMs: 20000, label: '退出后登录页' })
      // 等待服务端 logout 响应的 Set-Cookie 删除头（空值 + Max-Age=0）
      let logoutClears = []
      for (let i = 0; i < 25; i += 1) {
        logoutClears = httpSetCookiesRaw.filter(e => e.url.endsWith('/api/auth/logout') && e.method === 'POST')
        const hasSession = logoutClears.some(e => e.setCookie.startsWith('__Host-fv_session='))
        const hasCsrf = logoutClears.some(e => e.setCookie.startsWith('__Host-fv_csrf='))
        if (hasSession && hasCsrf) break
        await sleep(150)
      }
      for (const name of ['__Host-fv_session', '__Host-fv_csrf']) {
        const clearing = logoutClears.find(e => e.setCookie.startsWith(`${name}=`) && /Max-Age=0/i.test(e.setCookie))
        assert.ok(clearing, `退出登录服务端响应必须下发 ${name} 删除 Cookie（空值 + Max-Age=0）`)
        assert.match(clearing.setCookie, /Secure/)
        assert.match(clearing.setCookie, /Path=\//)
        assert.match(clearing.setCookie, /SameSite=Lax/)
        if (name === '__Host-fv_session') assert.match(clearing.setCookie, /HttpOnly/)
        else assert.doesNotMatch(clearing.setCookie, /HttpOnly/)
      }
      const afterLogout = await readNativeCookies(page)
      cookieEvidence.nativeCookies.afterLogout = redactCookies(afterLogout)
      assert.ok(!afterLogout.some(c => c.name === '__Host-fv_session' && c.value), '退出后原生 WebView 会话 Cookie 必须清除')
      assert.ok(!afterLogout.some(c => c.name === '__Host-fv_csrf' && c.value), '退出后原生 WebView CSRF Cookie 必须清除')
      let logoutBeforeState
      let logoutAfterState
      let logoutFlush
      if (!legacyGetCookie) {
        const logoutNativeBefore = await waitNativeCookieState({ present: false, label: '退出后原生 getCookie' })
        logoutFlush = await nativeFlush('退出后')
        const logoutNativeAfter = await waitNativeCookieState({ present: false, label: '退出后 flush 后原生 getCookie' })
        assertNativeState(logoutNativeBefore, logoutNativeAfter, false, '退出后')
        logoutBeforeState = summarizeNativeInspect(logoutNativeBefore)
        logoutAfterState = summarizeNativeInspect(logoutNativeAfter)
      } else {
        const logoutNativeBefore = await nativeInspect('退出后原生 getCookie')
        const docLogoutBefore = await readDocumentCookies()
        assertLegacyCookiePresence(docLogoutBefore, [], false, '退出后')
        logoutFlush = await nativeFlush('退出后')
        const docLogoutAfter = await readDocumentCookies()
        assertLegacyCookiePresence(docLogoutAfter, [], false, '退出后 flush 复核')
        const logoutNativeAfter = await nativeInspect('退出后 flush 后原生 getCookie')
        logoutBeforeState = {
          verificationSource: 'document.cookie+cdp（WebView < 74 getCookie 平台缺陷降级）',
          nativeGetCookie: summarizeNativeInspect(logoutNativeBefore),
          documentCookie: docLogoutBefore
        }
        logoutAfterState = {
          verificationSource: 'document.cookie+cdp（WebView < 74 getCookie 平台缺陷降级）',
          nativeGetCookie: summarizeNativeInspect(logoutNativeAfter),
          documentCookie: docLogoutAfter
        }
      }
      cookieEvidence.nativeFlush.push({
        stage: 'afterLogout',
        trigger: 'logout',
        flush: logoutFlush,
        before: logoutBeforeState,
        after: logoutAfterState,
        verificationSource: legacyGetCookie ? 'document.cookie+cdp' : 'CookieManager.getCookie',
        clearedConfirmed: true,
        forceStopAfterFlush: true
      })
      cookieEvidence.logoutCleared = true
      cookieEvidence.localStorage.afterLogout = redactLocalStorage(JSON.parse(await pageEval(page, `
        const out = {};
        for (let i = 0; i < localStorage.length; i += 1) out[localStorage.key(i)] = localStorage.getItem(localStorage.key(i));
        return JSON.stringify(out);
      `)))
      assert.equal(cookieEvidence.localStorage.afterLogout['familyvault_auth_token'], undefined)
      assert.equal(JSON.stringify(cookieEvidence.localStorage.afterLogout).includes(oldSessionValue), false, '退出后 localStorage 证据不得包含旧会话 JWT')

      // 再次强制停止并重启 → 旧 Cookie 不复活、不自动登录（flush 成功后立即强杀，无固定等待）
      device.forceStop()
      await sleep(1000)
      closePage()
      const finalLaunch = await launchFresh(device, localPort, 60000)
      page = finalLaunch.page
      await enableNetworkCapture(page)
      const cookiesAfterLogoutRestart = await readNativeCookies(page)
      cookieEvidence.nativeCookies.afterLogoutRestart = redactCookies(cookiesAfterLogoutRestart)
      assert.ok(!cookiesAfterLogoutRestart.some(c => c.name === '__Host-fv_session' && c.value), '退出重启后旧 Cookie 不得复活')
      assert.ok(!cookiesAfterLogoutRestart.some(c => c.name === '__Host-fv_csrf' && c.value), '退出重启后 CSRF Cookie 不得复活')
      let logoutRestartExtra
      if (!legacyGetCookie) {
        const nativeAfterLogoutRestart = await waitNativeCookieState({ present: false, label: '退出重启后原生 getCookie' })
        logoutRestartExtra = { nativeGetCookie: summarizeNativeInspect(nativeAfterLogoutRestart) }
      } else {
        const nativeAfterLogoutRestart = await nativeInspect('退出重启后原生 getCookie')
        const docAfterLogoutRestart = await readDocumentCookies()
        assertLegacyCookiePresence(docAfterLogoutRestart, [], false, '退出重启后')
        logoutRestartExtra = { nativeGetCookie: summarizeNativeInspect(nativeAfterLogoutRestart), documentCookie: docAfterLogoutRestart }
      }
      cookieEvidence.nativeRestartChecks.push({
        cycle: 'afterLogout',
        ...logoutRestartExtra,
        verificationSource: legacyGetCookie ? 'document.cookie+cdp' : 'CookieManager.getCookie',
        oldCookieRevived: false,
        cookieCount: cookiesAfterLogoutRestart.length
      })
      cookieEvidence.logoutRestart = {
        cdpSessionAbsent: true,
        cdpCsrfAbsent: true,
        nativeSessionPresent: false,
        nativeCsrfPresent: false,
        nativeGetCookie: logoutRestartExtra.nativeGetCookie,
        ...(logoutRestartExtra.documentCookie ? { documentCookie: logoutRestartExtra.documentCookie } : {}),
        verificationSource: legacyGetCookie ? 'document.cookie+cdp' : 'CookieManager.getCookie',
        cookieCopiedByTest: false
      }
      await waitPage(page, `return location.pathname === '/login' || location.pathname === '/welcome';`, { timeoutMs: 25000, label: '退出重启后未自动登录' })
      shot('cookie-05-after-logout-restart')

      // 旧 Cookie 直接请求服务端必须 401，并检查 auth_sessions 撤销状态
      // 仅针对本机隔离测试服务端（自签名 localhost 证书）跳过证书校验，不影响任何其他 TLS 调用
      const replayStatus = await new Promise((resolve, reject) => {
        const req = https.request(`${COOKIE_TEST_SERVER_URL}/api/auth/me`, {
          method: 'GET',
          headers: { Cookie: `__Host-fv_session=${encodeURIComponent(oldSessionValue)}` },
          rejectUnauthorized: false,
          timeout: 15000
        }, res => {
          res.resume()
          res.on('end', () => resolve(res.statusCode))
        })
        req.on('timeout', () => req.destroy(new Error('旧 Cookie 重放请求超时')))
        req.on('error', reject)
        req.end()
      })
      const replay = { status: replayStatus }
      cookieEvidence.oldCookieReplayStatus = replay.status
      assert.equal(replay.status, 401, '退出后旧 Cookie 直接请求服务端必须 401')
      const { hashSessionId } = await import(pathToFileURL(path.join(DEFAULT_ROOT, 'server/src/services/authSessions.js')).href)
      const payload = JSON.parse(Buffer.from(oldSessionValue.split('.')[1], 'base64url').toString('utf8'))
      const { getDatabase } = await import(pathToFileURL(path.join(DEFAULT_ROOT, 'server/src/models/database.js')).href)
      const db = await getDatabase()
      const stmt = db.prepare('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id = ?')
      stmt.bind([hashSessionId(payload.sid)])
      const row = stmt.step() ? stmt.getAsObject() : null
      stmt.free()
      cookieEvidence.dbSessionRevoked = row
      assert.ok(row && row.revoked_at, '数据库 auth_sessions 必须记录会话撤销')

      const rawLogcat = device.logcat()
      cookieEvidence.logcatFatalCount = (rawLogcat.match(/FATAL EXCEPTION[\s\S]{0,600}Process: com\.familyvault\.app/g) || []).length
      const sanitizedLogcat = sanitizeSensitiveText(rawLogcat, [...runtimeSensitiveValues])
      cookieEvidence.redaction.logcatSanitization = { applied: true, ...sanitizedLogcat.redactions }
      fs.writeFileSync(path.join(outDir, 'cookie-webview-logcat.txt'), sanitizedLogcat.text)

      // 先写入脱敏后的证据与日志，再对输出目录（含截图原始字节、logcat、evidence JSON）做敏感信息扫描：
      // artifact 必须能证明持久化成功/退出清除/旧 Cookie 401，但不得包含任何可重放凭据。
      fs.writeFileSync(path.join(outDir, 'cookie-webview-evidence.json'), JSON.stringify(cookieEvidence, null, 2))
      const artifactScan = scanArtifactDirectory(outDir, { exclude: ['result.json'], secrets: [...runtimeSensitiveValues] })
      cookieEvidence.artifactScan = artifactScan
      cookieEvidence.redaction.artifactScan = {
        ok: artifactScan.ok,
        filesScanned: artifactScan.filesScanned.length,
        hits: artifactScan.hits.length,
        checkedFiles: artifactScan.filesScanned.map(f => f.name)
      }
      fs.writeFileSync(path.join(outDir, 'cookie-webview-evidence.json'), JSON.stringify(cookieEvidence, null, 2))
      assert.equal(artifactScan.ok, true, `artifact 敏感信息扫描未通过：${JSON.stringify(artifactScan.hits)}`)

      return `origin=${env.origin} secure=${env.secure} restarts=2+1 logoutCleared=true replay=${replay.status} ca=${certs.androidCaName} setCookies=${cookieEvidence.setCookies.length} sent=${cookieEvidence.cookieSent.length} nativeFlush=${cookieEvidence.nativeFlush.map(f => `${f.stage}:${f.flush.ok ? 'ok' : 'fail'}`).join(',')} artifactScan=${artifactScan.ok ? 'clean' : 'HITS'}`
    })

    await step(checks, 'no-app-crash', async () => {
      const logcat = device.logcat()
      const fatal = (logcat.match(/FATAL EXCEPTION[\s\S]{0,600}Process: com\.familyvault\.app/g) || []).length
      cookieEvidence.logcatFatalCount = fatal
      assert.equal(fatal, 0, 'logcat 中出现应用自身 FATAL EXCEPTION')
      return 'FATAL EXCEPTION=0'
    })
  } finally {
    closePage()
    try { await closeServer(cookieServer) } catch { /* ignore */ }
    try { device.adb(['reverse', '--remove', `tcp:${COOKIE_TEST_SERVER_PORT}`]) } catch { /* ignore */ }
    // 先正常关闭数据库并释放实例锁再删除数据目录；释放失败保留锁目录并记录失败，由入口门禁判失败
    try {
      const { closeDatabaseAndReleaseLock } = await import(pathToFileURL(path.join(DEFAULT_ROOT, 'e2e/tls-test-server.mjs')).href)
      await closeDatabaseAndReleaseLock(DEFAULT_ROOT)
      cookieLockTeardownFailure = null
    } catch (e) {
      cookieLockTeardownFailure = String(e && e.message ? e.message : e)
      console.error(`[android-cookie] 实例锁释放失败（保留锁目录）：${cookieLockTeardownFailure}`)
    }
    if (!cookieLockTeardownFailure) {
      try { fs.rmSync(started.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
    }
    try { fs.writeFileSync(path.join(outDir, 'cookie-webview-evidence.json'), JSON.stringify(cookieEvidence, null, 2)) } catch { /* ignore */ }
  }
  return { deviceInfo: {} }
}

// ---------------- 入口 ----------------

function parseArgs(argv) {
  const out = { root: DEFAULT_ROOT, buildOnly: false, run: false, apiLevel: '0', outDir: '', cookieAcceptance: COOKIE_ACCEPTANCE, tlsCertDir: null }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--root') out.root = path.resolve(argv[++i])
    else if (a === '--build-only') out.buildOnly = true
    else if (a === '--run') out.run = true
    else if (a === '--api-level') out.apiLevel = argv[++i]
    else if (a === '--out-dir') out.outDir = path.resolve(argv[++i])
    else if (a === '--cookie-acceptance') out.cookieAcceptance = true
    else if (a === '--tls-cert-dir') out.tlsCertDir = path.resolve(argv[++i])
  }
  return out
}

function printMatrix(checks, summary) {
  console.log('[android-emulator] ===== 覆盖矩阵 =====')
  for (const c of checks) {
    const mark = c.status === 'pass' ? 'PASS  ' : c.status === 'fail' ? 'FAIL  ' : 'NOT-COV'
    console.log(`  ${mark} ${c.id} - ${c.name}${c.detail ? ' | ' + String(c.detail).replace(/\s+/g, ' ').slice(0, 220) : ''}`)
  }
  console.log(`[android-emulator] 汇总：total=${summary.total} pass=${summary.pass} fail=${summary.fail} notCovered=${summary.notCovered}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.buildOnly) {
    buildAcceptanceApk(args.root, { cookieMode: args.cookieAcceptance, certDir: args.tlsCertDir })
    console.log('EMULATOR_BUILD_RESULT=' + JSON.stringify({
      ok: true,
      apk: APK_REL,
      serverUrl: args.cookieAcceptance ? COOKIE_TEST_SERVER_URL : TEST_SERVER_URL,
      cookieAcceptance: args.cookieAcceptance,
      ...(args.cookieAcceptance ? { tlsCertDir: resolveCookieCertDir(args.tlsCertDir) } : {})
    }))
    return
  }
  if (!args.run) {
    console.error('用法：node scripts/android-emulator-acceptance.mjs [--cookie-acceptance] --build-only | --run --api-level <N> --out-dir <dir>')
    process.exit(2)
  }
  if (!args.outDir) args.outDir = path.join(process.env.RUNNER_TEMP || os.tmpdir(), `android-emulator-api${args.apiLevel}`)
  fs.mkdirSync(args.outDir, { recursive: true })
  const checks = []
  const shots = []
  const evidence = { mediaStore: null, chooser: null, systemKillRetries: [] }
  const startedAt = new Date().toISOString()
  let deviceInfo = {}
  let device = null
  let server = null
  let serverTmp = null
  let lockTeardownFailure = null
  let guard = null
  let guardCaptured = false
  let guardSnapshot = null
  let restoreReport = { captured: false, restored: [], errors: [], ok: false }

  try {
    const serial = resolveAdbSerial()
    device = new Device(serial)
    // 等待设备启动完成（模拟器 Action 已启动，这里再做一次就绪确认）
    const bootDeadline = Date.now() + 120000
    while (Date.now() < bootDeadline) {
      const booted = (device.shell('getprop sys.boot_completed').stdout || '').trim()
      if (booted === '1') break
      await sleep(1500)
    }
    if ((device.shell('getprop sys.boot_completed').stdout || '').trim() !== '1') {
      throw new Error('Android 设备未在 120s 内完成启动（sys.boot_completed != 1）')
    }
    console.log(`[android-emulator] adb serial=${serial}`)
    // 读取并保存设备原始设置；只允许 Android Emulator 修改系统设置，真机一律拒绝。
    guard = new DeviceStateGuard(device, serial)
    guardSnapshot = guard.capture()
    guardCaptured = true
    console.log(`[android-emulator] 设备原始设置快照：${JSON.stringify(guardSnapshot)}`)
    // 隐藏系统崩溃/ANR 错误弹窗：API 26 旧模拟器上 SystemUI 偶发崩溃会弹出
    // “System UI has stopped”并长期遮挡其下方的运行时权限弹窗（焦点仍在 packageinstaller）。
    guard.setHideErrorDialogs()
    // 关闭锁屏：API 26 模拟器上 GrantPermissionsActivity 触发 KeyguardViewMediator.setOccluded，
    // 旧 SystemUI 会因 NavigationBarFragment 为空反复 NPE 崩溃并弹出 "System UI has stopped" 遮挡权限弹窗
    guard.disableLock()
    // 初始收起可能已显示的锁屏：使用与用户输入等价的幂等唤醒/解锁（adb shell 无 CONTROL_KEYGUARD，
    // 旧 `wm dismiss-keyguard` 会被 Permission Denial 拒绝）；失败不阻断，后续首次交互前台校验会严格判定。
    wakeDeviceForInteraction(device)

    if (args.cookieAcceptance) {
      const res = await runCookieAcceptance({ device, apiLevel: args.apiLevel, outDir: args.outDir, checks, shots, server, guard, evidence, certDir: args.tlsCertDir })
      deviceInfo = res.deviceInfo
    } else {
      // 将设备 localhost:3100 反向映射到宿主机 3100：localhost 为安全上下文，WebView 才开放
      // getUserMedia（录音权限/录音）与 Service Worker（PWA 离线缓存）
      const rev = device.adb(['reverse', `tcp:${TEST_SERVER_PORT}`, `tcp:${TEST_SERVER_PORT}`])
      if (rev.status !== 0) {
        throw new Error(`adb reverse tcp:${TEST_SERVER_PORT} 失败：${`${rev.stdout || ''}\n${rev.stderr || ''}`.trim().slice(0, 300)}`)
      }
      const revList = device.adb(['reverse', '--list'])
      if (!new RegExp(`tcp:${TEST_SERVER_PORT}\\s+tcp:${TEST_SERVER_PORT}`).test(revList.stdout || '')) {
        throw new Error(`adb reverse 端口映射未生效：${(revList.stdout || '').replace(/\s+/g, ' ').slice(0, 300)}`)
      }
      console.log(`[android-emulator] adb reverse 已建立：device tcp:${TEST_SERVER_PORT} -> host tcp:${TEST_SERVER_PORT}`)

      const started = await startTestServer(args.root)
      server = started.server
      serverTmp = started.tmp
      const base = `http://127.0.0.1:${TEST_SERVER_PORT}`
      console.log(`[android-emulator] 隔离测试服务端已启动：host=${base} device=${TEST_SERVER_URL} tmp=${serverTmp}`)

      const res = await runDeviceChecks({ device, apiLevel: args.apiLevel, outDir: args.outDir, base, checks, shots, server, guard, evidence })
      deviceInfo = res.deviceInfo
    }
  } catch (e) {
    // 失败时保留现场证据（logcat/截图/焦点窗口），随 artifact 一同上传，避免只有覆盖矩阵无法定位环境问题
    if (device) {
      try {
        // 失败现场日志同样脱敏（已知运行期敏感值 + JWT/Cookie 赋值模式），避免 artifact 泄漏可重放凭据
        const failureLogcat = sanitizeSensitiveText(device.logcat(), [...runtimeSensitiveValues])
        fs.writeFileSync(path.join(args.outDir, 'failure-logcat.txt'), failureLogcat.text)
      } catch { /* ignore */ }
      try { device.screenshot(path.join(args.outDir, 'failure-screen.png')) } catch { /* ignore */ }
      try { fs.writeFileSync(path.join(args.outDir, 'failure-focus.txt'), device.focusInfo()) } catch { /* ignore */ }
      if (!args.cookieAcceptance) {
        // 失败现场系统状态（电源/窗口策略/Activity 栈/焦点完整输出）：用于定位“恢复即暂停”类环境失焦根因
        try {
          const state = {
            capturedAt: new Date().toISOString(),
            focusInfo: device.focusInfo(),
            windowPolicy: String(device.shell('dumpsys window policy').stdout || '').slice(0, 40000),
            windowWindows: String(device.shell('dumpsys window windows').stdout || '').slice(120000),
            activityTop: String(device.shell('dumpsys activity activities').stdout || '').slice(0, 80000),
            power: String(device.shell('dumpsys power').stdout || '').slice(0, 40000),
            interactionDiagnostics: collectInteractionDiagnostics(device)
          }
          fs.writeFileSync(path.join(args.outDir, 'failure-system-state.json'), JSON.stringify(state, null, 2))
        } catch { /* ignore */ }
      }
      // 保存失败时 MediaStore 索引查询结果与选择器交互证据（含夹具推送后的就绪状态与最近一次 content query 原始输出）
      try {
        const finalQuery = device.shell(`content query --uri content://media/external/images/media --projection _id:_display_name:_data:mime_type:_size --where "_display_name='${CHOOSER_FIXTURE_NAME}'"`)
        const failureStore = {
          capturedAt: new Date().toISOString(),
          mediaStoreEvidence: evidence.mediaStore,
          chooserEvidence: evidence.chooser,
          finalQuery: {
            stdout: String(finalQuery.stdout || '').slice(0, 4000),
            stderr: String(finalQuery.stderr || '').slice(0, 1000)
          }
        }
        fs.writeFileSync(path.join(args.outDir, 'failure-mediastore.json'), JSON.stringify(failureStore, null, 2))
        fs.writeFileSync(path.join(args.outDir, 'failure-mediastore.txt'), `# final MediaStore query\n${failureStore.finalQuery.stdout}${failureStore.finalQuery.stderr}\n# evidence during run\n${JSON.stringify({ mediaStore: evidence.mediaStore, chooser: evidence.chooser }, null, 2)}\n`)
      } catch { /* ignore */ }
      if (args.cookieAcceptance) {
        // 失败现场同样做敏感信息扫描（failure-logcat 已脱敏；截图/证据/MediaStore 查询结果一并扫描）
        try {
          const failureScan = scanArtifactDirectory(args.outDir, { exclude: ['result.json'], secrets: [...runtimeSensitiveValues] })
          fs.writeFileSync(path.join(args.outDir, 'failure-artifact-scan.json'), JSON.stringify(failureScan, null, 2))
        } catch { /* ignore */ }
      }
    }
    if (e instanceof StepAbort) {
      console.error(`[android-emulator] 流程中断：${e.message}`)
    } else {
      console.error(`[android-emulator] 执行异常：${e && e.stack ? e.stack : e}`)
      record(checks, args.cookieAcceptance ? 'cookie-session-webview' : 'launch', 'fail', `验收框架异常：${e && e.message ? e.message : e}`)
    }
  } finally {
    // 无论成功、失败、超时还是异常，都必须尝试恢复验收前保存的设备原始设置
    if (guard) {
      try { restoreReport = guard.restoreAll() } catch (e) {
        restoreReport = { captured: guardCaptured, restored: [], errors: [`恢复流程异常：${e && e.message ? e.message : e}`], ok: false }
      }
    }
    try { await closeServer(server) } catch { /* ignore */ }
    if (!args.cookieAcceptance) {
      try { if (device) device.adb(['reverse', '--remove', `tcp:${TEST_SERVER_PORT}`]) } catch { /* ignore */ }
      if (serverTmp) {
        // 先正常关闭数据库并释放实例锁再删除临时目录；失败保留锁目录并使门禁失败（exit 1）
        try {
          const { closeDatabaseAndReleaseLock } = await import(pathToFileURL(path.join(DEFAULT_ROOT, 'e2e/tls-test-server.mjs')).href)
          await closeDatabaseAndReleaseLock(DEFAULT_ROOT)
        } catch (e) {
          lockTeardownFailure = String(e && e.message ? e.message : e)
          console.error(`[android-emulator] 实例锁释放失败（保留锁目录并判验收失败）：${lockTeardownFailure}`)
        }
        if (!lockTeardownFailure) {
          try { fs.rmSync(serverTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
        }
      }
    } else {
      lockTeardownFailure = cookieLockTeardownFailure
    }
  }

  // 设备恢复结果作为独立必需验收项：未读取原始设置、恢复命令失败或回读不符都会使整体验收失败
  const restoreOk = guardCaptured && restoreReport.ok === true
  record(checks, 'device-settings-restored', restoreOk ? 'pass' : 'fail', restoreOk
    ? `原始设置快照 ${JSON.stringify(guardSnapshot)}；已恢复 ${JSON.stringify(restoreReport.restored.map(r => r.id))}`
    : `未读取原始设置或恢复失败：${JSON.stringify(restoreReport.errors)}；快照=${JSON.stringify(guardSnapshot)}`)

  // 将未执行到的声明项记为 fail（前置步骤失败，未执行），避免矩阵缺项或误记为通过
  for (const [id, name] of CHECKS) {
    if (!checks.some(c => c.id === id)) {
      checks.push({ id, name, status: 'fail', detail: '前置检查失败，本项未执行' })
    }
  }
  checks.sort((a, b) => CHECKS.findIndex(c => c[0] === a.id) - CHECKS.findIndex(c => c[0] === b.id))
  const summary = summarizeChecks(checks)
  const gate = evaluateAcceptanceGate(checks, { restoreOk, teardownOk: !lockTeardownFailure })
  if (lockTeardownFailure) gate.instanceLockReleaseError = lockTeardownFailure
  const result = {
    ok: gate.ok,
    apiLevel: String(args.apiLevel),
    device: deviceInfo,
    startedAt,
    finishedAt: new Date().toISOString(),
    summary,
    gate,
    deviceSettings: { snapshot: guardSnapshot, restore: restoreReport, ok: restoreOk },
    mediaStoreEvidence: evidence,
    checks,
    screenshots: shots
  }
  if (args.cookieAcceptance) {
    // result.json 汇总写入前再次扫描（与 evidence 文件扫描互补），确保不包含可重放 JWT/CSRF 或 Cookie 原始值
    const finalScan = scanSensitiveText(JSON.stringify(result, null, 2), [...runtimeSensitiveValues])
    result.artifactFinalScan = { ok: finalScan.length === 0, hits: finalScan }
    if (finalScan.length > 0) {
      console.error(`[android-cookie] result.json 敏感信息扫描命中，验收判失败：${JSON.stringify(finalScan)}`)
      result.ok = false
    }
  }
  fs.writeFileSync(path.join(args.outDir, 'result.json'), JSON.stringify(result, null, 2))
  printMatrix(checks, summary)
  console.log(`[android-emulator] 结果已写入：${path.join(args.outDir, 'result.json')}`)
  console.log('DEVICE_SETTINGS_RESTORE_RESULT=' + JSON.stringify({ ok: restoreOk, snapshot: guardSnapshot, restored: restoreReport.restored, errors: restoreReport.errors }))
  console.log('ACCEPTANCE_GATE_RESULT=' + JSON.stringify(gate))
  console.log('EMULATOR_ACCEPTANCE_RESULT=' + JSON.stringify({ ok: result.ok, apiLevel: result.apiLevel, device: deviceInfo, summary, gate: gate.ok, restoreOk }))
  // 不在此处 process.exit：结果文件与证据已同步写入磁盘，交由入口统一决定退出码并处理残留句柄
  return result.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().then(code => {
    const exitCode = typeof code === 'number' ? code : 0
    process.exitCode = exitCode
    // 验收结果已同步落盘。给事件循环一个短暂窗口自然退出；若仍有残留句柄
    // （WebView keep-alive TLS 连接 / CDP WebSocket / 子进程句柄等），打印活动句柄后强制退出，
    // 避免“验收已全部通过但进程不退出”导致 CI 步骤挂起到超时。
    // unref 的定时器不会阻止自然退出，仅在仍有其他句柄存活时触发。
    const guard = setTimeout(() => {
      let active = []
      try { active = process.getActiveResourcesInfo ? process.getActiveResourcesInfo() : [] } catch { /* ignore */ }
      console.error(`[android-emulator] 验收流程已结束但仍有残留句柄，强制退出（exitCode=${exitCode}）：${JSON.stringify(active)}`)
      process.exit(exitCode)
    }, 3000)
    guard.unref()
  }, err => {
    console.error(`[android-emulator] 执行失败：${err && err.stack ? err.stack : err}`)
    process.exit(1)
  })
}
