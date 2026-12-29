#!/usr/bin/env node
/**
 * 第四十二阶段：iOS WKWebView HttpOnly Cookie 生命周期真实验收（仅 macOS + Xcode + iOS Simulator）
 *
 * 目的：在不启用生产 Cookie 模式的前提下，真实确认 FamilyVault 在 iOS WKWebView 中能否安全、稳定地
 * 使用 `__Host-fv_session`（HttpOnly）与 `__Host-fv_csrf`（非 HttpOnly，双提交）Cookie：
 *
 *  1. 构建验收 App（`--build-only` / 随 `--run` 自动执行）：
 *     - `npm run build` + `CAPACITOR_SERVER_URL=https://localhost:3101 cap sync ios`（仅生成物，
 *       不改变默认生产配置；构建后自动还原生产配置并校验）；
 *     - 通过 xcodebuild 命令行 `SWIFT_ACTIVE_COMPILATION_CONDITIONS="DEBUG SWIFT_PACKAGE FV_ACCEPTANCE_COOKIE_BRIDGE"`
 *       构建验收专用 App（工程文件不包含该条件）；命令行覆盖会替换 SwiftPM 依赖目标的默认条件，
 *       因此显式保留 `SWIFT_PACKAGE`（Capacitor 依赖该条件 `@_exported import CapacitorObjC` 导出 ObjC/UIKit 符号）。
 *       同时构建不带条件的普通 Debug 与 Release App，
 *       对三者 `.app` 包内全部文件（含 Mach-O 二进制）做桥标记扫描：
 *         · 验收构建必须包含桥标记；
 *         · 普通 Debug / Release 必须完全不包含任何桥标记（证明验收桥不进入正式构建/Release）。
 *  2. 模拟器真实生命周期（`--run`）：
 *     - 启动隔离 HTTPS 测试服务端（`AUTH_TRANSPORT=cookie`，自签名 localhost 测试 CA）；
 *     - 仅在模拟器信任库中安装该测试 CA（`xcrun simctl keychain <udid> add-root-cert`），
 *       不关闭 ATS、不修改生产 TLS 信任、不放宽 Origin 白名单、不关闭 Secure/SameSite/HttpOnly；
 *     - 安装验收 App，写入阶段配置（`Documents/fv-ios-acceptance/config.json`），由验收桥内
 *       原生代码驱动真实页面 UI（原生 value setter + input/change + 真实按钮 click）：
 *         login → 强杀进程 → restore-1（重启自动恢复 + /api/auth/me 200）→ 强杀进程 →
 *         restore-2-logout（再次重启自动恢复 + 真实 UI 退出 + 原生 getAllCookies 确认清除 +
 *         旧会话 Cookie 经原生 ephemeral URLSession 重放必须 401）→ 强杀进程 →
 *         post-logout（重启后不恢复登录、旧 Cookie 已清除）。
 *     - 原生 Cookie 观测只通过 `WKHTTPCookieStore.getAllCookies(completionHandler:)` 异步完成回调
 *       与 `WKHTTPCookieStoreObserver.cookiesDidChange`（记录 Cookie 名称/存在性/长度/SHA-256 摘要与
 *       属性），绝不返回原始 JWT/CSRF/Cookie 值，也不提供任何写入/删除/注入 Cookie 的接口；
 *     - 服务端侧记录真实收到的请求（Origin、Cookie 头名称、CSRF 头、是否携带 Bearer、响应状态）
 *       与 Set-Cookie 响应头（值仅 SHA-256 摘要），并核对 `auth_sessions` 撤销记录；
 *     - 额外在服务端复核安全边界（CSRF 缺失/错误 403、跨 Origin 拒绝、退出会话标签不匹配不撤销新会话）；
 *     - 所有日志与 artifact 在写入后做递归敏感信息扫描，命中 JWT/Cookie 赋值/已知凭据即判失败。
 *
 * 说明：
 *  - 本机非 macOS 时无法执行构建/模拟器（脚本会明确报错），单元测试只覆盖纯函数与静态配置断言；
 *  - iOS 真机未在 CI 中可用，证据中明确标记未验证，不以模拟器结果冒充真机结果。
 */

import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  sha256Hex,
  redactSetCookieLine,
  sanitizeSensitiveText,
  scanSensitiveText
} from './android-emulator-acceptance.mjs'
import { trackRequestLifecycle, summarizeRequestLifecycle } from './request-lifecycle-diagnostics.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
export const DEFAULT_ROOT = path.resolve(__dirname, '..')

export const IOS_BUNDLE_ID = 'com.familyvault.app'
export const IOS_ACCEPTANCE_PORT = 3101
export const IOS_ACCEPTANCE_BASE_URL = `https://localhost:${IOS_ACCEPTANCE_PORT}`
export const IOS_ACCEPTANCE_INVITE_CODE = 'IOSINV01'
export const IOS_PRODUCTION_SERVER_URL = 'https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY'
export const IOS_BRIDGE_CONDITION = 'FV_ACCEPTANCE_COOKIE_BRIDGE'
export const IOS_PHASES = Object.freeze(['login', 'restore-1', 'restore-2-logout', 'post-logout'])
export const IOS_ALLOWED_BRIDGE_METHODS = Object.freeze(['fvInspectCookies', 'fvStoreState', 'fvReplayOldSession', 'fvLog', 'fvFinish'])
export const IOS_ACCEPTANCE_MARKERS = Object.freeze([
  'FV_ACCEPTANCE_IOS_COOKIE_BRIDGE',
  '__fvNativeCookieBridge',
  'FvAcceptanceCookieBridge',
  'FvAcceptanceBridgeViewController',
  'fvInspectCookies',
  '__fvNativeBridgeResolve'
])
export const IOS_REQUIRED_ACCEPTANCE_MARKERS = Object.freeze([
  '__fvNativeCookieBridge',
  'FV_ACCEPTANCE_IOS_COOKIE_BRIDGE',
  'fvInspectCookies'
])
export const IOS_TEST_USER = Object.freeze({ username: 'iosuser', displayName: 'IosUser', password: 'ios-pass-12345' })
export const IOS_GUARD_USER = Object.freeze({ username: 'iosguard', displayName: 'IosGuard', password: 'ios-guard-12345' })

// ---------------------------------------------------------------------------
// 纯函数（可单元测试；不依赖 macOS）
// ---------------------------------------------------------------------------

export function parseArgs(argv = process.argv.slice(2), root = DEFAULT_ROOT) {
  const args = { root, buildOnly: false, run: false, outDir: '', tlsCertDir: '', device: '', help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--build-only') args.buildOnly = true
    else if (a === '--run') args.run = true
    else if (a === '--out-dir') args.outDir = argv[++i] || ''
    else if (a === '--tls-cert-dir') args.tlsCertDir = argv[++i] || ''
    else if (a === '--device') args.device = argv[++i] || ''
    else if (a === '--help' || a === '-h') args.help = true
    else throw new Error(`未知参数：${a}`)
  }
  if (args.buildOnly && args.run) throw new Error('--build-only 与 --run 不能同时使用')
  if (!args.buildOnly && !args.run) args.run = true
  if (!args.help) {
    args.workDir = path.join(root, 'client/ios/App/build/fv-acceptance')
    args.outDir = args.outDir ? path.resolve(args.outDir) : path.join(args.workDir, 'out')
    args.tlsCertDir = args.tlsCertDir ? path.resolve(args.tlsCertDir) : path.join(args.workDir, 'tls-cert')
  }
  return args
}

/** 扫描 `.app` 包内所有文件（二进制按 latin1）是否包含指定标记；用于验收桥构建隔离证明 */
export function scanBundleForMarkers(bundleDir, markers = IOS_ACCEPTANCE_MARKERS) {
  const hits = []
  const matchedFiles = []
  let filesScanned = 0
  const walk = (dir, depth) => {
    if (depth > 14) return
    let names = []
    try { names = fs.readdirSync(dir).sort() } catch { return }
    for (const name of names) {
      const full = path.join(dir, name)
      let st
      try { st = fs.lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) { walk(full, depth + 1); continue }
      if (!st.isFile() || st.size > 128 * 1024 * 1024) continue
      filesScanned += 1
      const rel = path.relative(bundleDir, full).split(path.sep).join('/')
      const text = fs.readFileSync(full).toString('latin1')
      const found = []
      for (const marker of markers) {
        let idx = text.indexOf(marker)
        let count = 0
        while (idx >= 0) {
          count += 1
          idx = text.indexOf(marker, idx + marker.length)
        }
        if (count > 0) {
          found.push({ marker, count })
          hits.push({ file: rel, marker, count })
        }
      }
      if (found.length) matchedFiles.push({ file: rel, bytes: st.size, markers: found.map(f => f.marker) })
    }
  }
  if (!fs.existsSync(bundleDir)) return { ok: false, bundleDir, markers: [...markers], filesScanned: 0, hits: [], matchedFiles: [], error: 'bundle-missing' }
  walk(bundleDir, 0)
  return { ok: hits.length === 0, bundleDir, markers: [...markers], filesScanned, hits, matchedFiles }
}

/** 验收构建边界：验收构建必须含桥标记；普通 Debug / Release 不得含任何桥标记；工程文件不得写入条件 */
export function evaluateBuildBoundary({ acceptanceScan, controlDebugScan, controlReleaseScan, projectCondition = false } = {}) {
  const errors = []
  const found = new Set((acceptanceScan?.hits || []).map(h => h.marker))
  for (const marker of IOS_REQUIRED_ACCEPTANCE_MARKERS) {
    if (!found.has(marker)) errors.push(`验收构建缺少桥标记 ${marker}`)
  }
  if (!controlDebugScan || controlDebugScan.ok !== true) {
    errors.push(`普通 Debug 构建包含验收桥标记：${JSON.stringify((controlDebugScan?.hits || []).slice(0, 5))}`)
  }
  if (!controlReleaseScan || controlReleaseScan.ok !== true) {
    errors.push(`Release 构建包含验收桥标记：${JSON.stringify((controlReleaseScan?.hits || []).slice(0, 5))}`)
  }
  if (projectCondition) errors.push('工程文件（project.pbxproj）不得包含验收桥编译条件 FV_ACCEPTANCE_COOKIE_BRIDGE')
  return { ok: errors.length === 0, errors }
}

/**
 * 校验服务端 Set-Cookie 响应头（已脱敏条目：name + attributes）：
 * 会话 HttpOnly、CSRF 非 HttpOnly；两者 Secure / SameSite=Lax / Path=/ / 无 Domain。
 */
export function evaluateSetCookieContract(entries, { expectCleared = false } = {}) {
  const errors = []
  const list = Array.isArray(entries) ? entries : []
  const session = list.find(e => e && e.name === '__Host-fv_session') || null
  const csrf = list.find(e => e && e.name === '__Host-fv_csrf') || null
  if (!session) errors.push('缺少 __Host-fv_session Set-Cookie')
  if (!csrf) errors.push('缺少 __Host-fv_csrf Set-Cookie')
  for (const [label, entry, httpOnly] of [['会话', session, true], ['CSRF', csrf, false]]) {
    if (!entry) continue
    const a = entry.attributes || {}
    if (a.httpOnly !== httpOnly) errors.push(`${label} Cookie HttpOnly 属性错误：${a.httpOnly}`)
    if (a.secure !== true) errors.push(`${label} Cookie 必须 Secure`)
    if (String(a.sameSite || '').toLowerCase() !== 'lax') errors.push(`${label} Cookie 必须 SameSite=Lax，实际 ${a.sameSite}`)
    if (a.path !== '/') errors.push(`${label} Cookie 必须 Path=/，实际 ${a.path}`)
    if (a.domain) errors.push(`${label} Cookie 不得设置 Domain，实际 ${a.domain}`)
    if (expectCleared) {
      if (Number(a.maxAge) !== 0) errors.push(`${label} 清除 Cookie 必须 Max-Age=0，实际 ${a.maxAge}`)
    } else {
      if (!(Number(a.maxAge) > 0)) errors.push(`${label} Cookie 必须设置正数 Max-Age，实际 ${a.maxAge}`)
      if (entry.valueLength !== 0 && !/^[0-9a-f]{64}$/.test(String(entry.valueSha256 || ''))) errors.push(`${label} Cookie 缺少有效摘要`)
    }
  }
  return { ok: errors.length === 0, errors, session, csrf }
}

/** 校验原生 WKHTTPCookieStore 快照（只含摘要/属性，不含原始值）：存在性、HttpOnly/Secure/Path/Domain/过期/SameSite */
export function evaluateCookieSnapshot(snapshot, { expectPresent = true, now = Date.now() } = {}) {
  const errors = []
  const tracked = (snapshot && snapshot.tracked) || []
  if (!snapshot || snapshot.rawValueIncluded !== false) errors.push('原生 Cookie 快照必须声明 rawValueIncluded:false')
  for (const [name, httpOnly] of [['__Host-fv_session', true], ['__Host-fv_csrf', false]]) {
    const c = tracked.find(x => x && x.name === name)
    if (!c) { errors.push(`原生 Cookie 快照缺少 ${name}`); continue }
    if (expectPresent) {
      if (c.present !== true) { errors.push(`${name} 应存在但原生 WKHTTPCookieStore 未找到`); continue }
      if (c.isHTTPOnly !== httpOnly) errors.push(`${name} HttpOnly 属性错误：${c.isHTTPOnly}`)
      if (c.isSecure !== true) errors.push(`${name} 必须 Secure`)
      if (String(c.path || '') !== '/') errors.push(`${name} 必须 Path=/，实际 ${c.path}`)
      if (String(c.domain || '').toLowerCase() !== 'localhost') errors.push(`${name} Domain 应为 localhost，实际 ${c.domain}`)
      if (!(Number(c.expiresAt) * 1000 > now)) errors.push(`${name} 未设置持久过期时间（expiresAt=${c.expiresAt}）`)
      if (c.sameSiteExposed === true && String(c.sameSite || '').toLowerCase().indexOf('lax') < 0) {
        errors.push(`${name} SameSite 应为 Lax，实际 ${c.sameSite}`)
      }
      if (!(Number(c.valueLength) > 0) || !/^[0-9a-f]{64}$/.test(String(c.valueSha256 || ''))) errors.push(`${name} 缺少有效长度或 SHA-256 摘要`)
    } else if (c.present !== false) {
      errors.push(`${name} 应已清除但原生 WKHTTPCookieStore 仍存在`)
    }
  }
  return { ok: errors.length === 0, errors, tracked }
}

/** 校验 WKWebsiteDataStore 持久化默认存储（不得使用非持久化临时存储） */
export function evaluateStoreState(store) {
  const errors = []
  if (!store || store.available !== true) errors.push('未取得 WKWebsiteDataStore 状态')
  else {
    if (store.isPersistent !== true) errors.push('WKWebView websiteDataStore 必须为持久化存储（isPersistent=true）')
    if (store.isDefaultStore !== true) errors.push('WKWebView 必须使用 WKWebsiteDataStore.default()（非临时存储）')
    if (store.defaultStoreIsPersistent !== true) errors.push('WKWebsiteDataStore.default() 必须为持久化存储')
  }
  return { ok: errors.length === 0, errors }
}

/** 递归扫描输出目录全部文件（文本/二进制）是否残留 JWT/Cookie 赋值/已知运行期凭据 */
export function scanArtifactTree(dir, secrets = []) {
  const files = []
  const hits = []
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name)
      let st
      try { st = fs.lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) { walk(full); continue }
      if (!st.isFile() || st.size > 64 * 1024 * 1024) continue
      const rel = path.relative(dir, full).split(path.sep).join('/')
      const isBinary = /\.(?:png|jpe?g|webp|gif|zip|app)$/i.test(name)
      const text = isBinary ? fs.readFileSync(full).toString('latin1') : fs.readFileSync(full, 'utf8')
      const found = scanSensitiveText(text, secrets)
      files.push({ file: rel, bytes: st.size, hits: found.length })
      for (const h of found) hits.push({ file: rel, type: h.type, count: h.count })
    }
  }
  walk(dir)
  return { ok: hits.length === 0, checkedAt: new Date().toISOString(), filesScanned: files.length, hits }
}

// ---------------------------------------------------------------------------
// 进程 / Xcode / 模拟器辅助
// ---------------------------------------------------------------------------

// 第三十四/四十六阶段（P3-4）：子进程默认不继承宿主环境中的验收覆盖变量（CAPACITOR_SERVER_URL 会把 cap sync
// 生成物指向验收测试服务端）；只有调用点显式传入 env 时才生效，避免宿主环境污染构建/验收产物。
const IOS_CHILD_ENV_STRIPPED = ['CAPACITOR_SERVER_URL']
function childEnvWith(overrides) {
  const base = { ...process.env }
  for (const key of IOS_CHILD_ENV_STRIPPED) delete base[key]
  // 仅在调用点显式传入时（如验收 cap sync 传 IOS_ACCEPTANCE_BASE_URL、生产还原传 ''）才重新写入
  return { ...base, ...(overrides || {}) }
}

function runCmd(cmd, cmdArgs, { cwd, env, timeout = 900000, allowFailure = false } = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    env: childEnvWith(env),
    encoding: 'utf8',
    timeout,
    maxBuffer: 128 * 1024 * 1024
  })
  const out = { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error || null }
  if (!allowFailure) {
    if (res.error) throw new Error(`${cmd} ${cmdArgs.join(' ')} 执行失败：${res.error.message}`)
    if (res.status !== 0) {
      const tail = sanitizeSensitiveText(`${res.stdout || ''}\n${res.stderr || ''}`).text.slice(-1200)
      throw new Error(`${cmd} ${cmdArgs.join(' ')} 退出码 ${res.status}：${tail}`)
    }
  }
  return out
}

function xcrun(simctlArgs, opts = {}) {
  return runCmd('xcrun', ['simctl', ...simctlArgs], opts)
}

function findAppBundle(derivedRoot) {
  const stack = [[derivedRoot, 0]]
  while (stack.length) {
    const [dir, depth] = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const full = path.join(dir, e.name)
      if (e.name === 'App.app' && fs.existsSync(path.join(full, 'Info.plist'))) return full
      if (depth < 8) stack.push([full, depth + 1])
    }
  }
  return null
}

export function selectSimulatorFromList(listJson, deviceFilter = '') {
  const candidates = []
  for (const [runtime, devices] of Object.entries((listJson && listJson.devices) || {})) {
    if (!/\.iOS-/.test(runtime)) continue
    for (const d of devices || []) {
      if (!d || !d.isAvailable) continue
      if (!/iPhone/i.test(String(d.name || ''))) continue
      if (deviceFilter && !String(d.name || '').toLowerCase().includes(deviceFilter.toLowerCase())) continue
      candidates.push({ udid: d.udid, name: d.name, runtime, state: d.state || '' })
    }
  }
  candidates.sort((a, b) => String(b.runtime).localeCompare(String(a.runtime)) || String(a.name).localeCompare(String(b.name)))
  return candidates.length ? candidates[0] : null
}

/**
 * 第四十三阶段任务四：最低 iOS 版本兼容性探测（纯函数）。
 * - 只读取 Xcode 已安装的模拟器运行时清单，绝不下载/安装或声称兼容通过；
 * - 未发现 iOS 16.x 运行时（例如 Xcode 26 runner 仅带 iOS 26.x 运行时）时明确标记 ios16Verified=false；
 * - deploymentTarget 来自工程文件（当前 16.0），未擅自提高。
 */
export function evaluateRuntimeCompatibility({ runtimesJson = null, devicesJson = null, deploymentTarget = '16.0' } = {}) {
  const runtimes = Array.isArray(runtimesJson?.runtimes) ? runtimesJson.runtimes : []
  const installedRuntimes = runtimes
    .filter(r => r && /com\.apple\.CoreSimulator\.SimRuntime\.iOS-/.test(String(r.identifier || '')))
    .map(r => ({
      identifier: String(r.identifier || ''),
      name: String(r.name || ''),
      version: String(r.version || ''),
      isAvailable: r.isAvailable === true
    }))
    .sort((a, b) => String(b.version).localeCompare(String(a.version), undefined, { numeric: true }))
  const ios16Runtime = installedRuntimes.find(r => /^iOS[ -]?16(\.|$)/i.test(r.name) || /\.iOS-16[-.]/.test(r.identifier)) || null
  const latestRuntime = installedRuntimes.find(r => r.isAvailable) || installedRuntimes[0] || null
  const deviceCounts = {}
  for (const [runtime, devices] of Object.entries((devicesJson && devicesJson.devices) || {})) {
    if (!/\.iOS-/.test(runtime)) continue
    deviceCounts[runtime] = (devices || []).filter(d => d && d.isAvailable === true && /iPhone/i.test(String(d.name || ''))).length
  }
  const ios16DeviceCount = ios16Runtime ? (deviceCounts[ios16Runtime.identifier] || 0) : 0
  const ios16RuntimeAvailable = Boolean(ios16Runtime && ios16Runtime.isAvailable)
  return {
    deploymentTarget: String(deploymentTarget || '16.0'),
    deploymentTargetRaised: false,
    installedRuntimes,
    installedIosRuntimeCount: installedRuntimes.length,
    ios16RuntimeAvailable,
    ios16Runtime: ios16Runtime ? ios16Runtime.identifier : null,
    ios16DeviceCount,
    latestRuntime: latestRuntime ? { identifier: latestRuntime.identifier, name: latestRuntime.name, version: latestRuntime.version } : null,
    ios16Attempted: false,
    ios16Verified: false,
    ios16Status: ios16RuntimeAvailable ? 'available-not-executed-in-r43' : 'runtime-unavailable-on-runner',
    reason: ios16RuntimeAvailable
      ? 'runner 已安装 iOS 16 运行时，但本阶段验收脚本未在 iOS 16 运行时上执行完整生命周期，不能声称兼容通过'
      : 'runner 未安装 iOS 16.x 模拟器运行时；无法在 iOS 16 模拟器上执行，最低版本兼容性保持未验证（不提高最低部署版本）',
    note: 'Windows 本机无 Xcode 无法探测；探测在 macOS CI 运行阶段执行并把已安装运行时清单写入证据，未安装即明确标记未验证'
  }
}

export function parseDeploymentTarget(pbxprojText, fallback = '16.0') {
  const matches = [...String(pbxprojText || '').matchAll(/IPHONEOS_DEPLOYMENT_TARGET\s*=\s*([0-9]+(?:\.[0-9]+)*)\s*;/g)]
  return matches.length ? matches[0][1] : fallback
}

// ---------------------------------------------------------------------------
// 构建（macOS + Xcode）
// ---------------------------------------------------------------------------

export async function buildIosApps(args) {
  if (process.platform !== 'darwin') {
    throw new Error(`iOS 验收构建仅支持 macOS + Xcode（当前平台 ${process.platform}）；请在 macOS runner 或本机执行`)
  }
  fs.mkdirSync(args.outDir, { recursive: true })
  fs.mkdirSync(args.workDir, { recursive: true })
  fs.mkdirSync(args.tlsCertDir, { recursive: true })
  const logDir = path.join(args.outDir, 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  const writeLog = (name, text) => {
    const sanitized = sanitizeSensitiveText(text)
    fs.writeFileSync(path.join(logDir, name), sanitized.text.slice(-400000))
  }

  const tls = await import(pathToFileURL(path.join(args.root, 'e2e/tls-test-server.mjs')).href)
  const certs = tls.generateLocalhostCert(args.tlsCertDir)

  const webBuild = runCmd('npm', ['run', 'build'], { cwd: args.root, timeout: 600000 })
  writeLog('npm-build.log', `${webBuild.stdout}\n${webBuild.stderr}`)

  const clientDir = path.join(args.root, 'client')
  const capBin = path.join(args.root, 'node_modules/@capacitor/cli/bin/capacitor')
  if (!fs.existsSync(capBin)) throw new Error(`未找到 Capacitor CLI：${capBin}（请先 npm ci）`)
  const nodeMajor = Number(String(process.versions.node).split('.')[0])
  if (!(nodeMajor >= 24)) throw new Error(`Capacitor CLI 9 需要 Node >= 24（当前 ${process.version}）`)

  const syncAcceptance = runCmd(process.execPath, [capBin, 'sync', 'ios'], {
    cwd: clientDir,
    env: { CAPACITOR_SERVER_URL: IOS_ACCEPTANCE_BASE_URL },
    timeout: 300000
  })
  writeLog('cap-sync-acceptance.log', `${syncAcceptance.stdout}\n${syncAcceptance.stderr}`)
  const generatedCfgPath = path.join(clientDir, 'ios/App/App/capacitor.config.json')
  const acceptanceCfg = JSON.parse(fs.readFileSync(generatedCfgPath, 'utf8'))
  const acceptanceServerUrl = String(acceptanceCfg?.server?.url || '')
  if (acceptanceServerUrl !== IOS_ACCEPTANCE_BASE_URL) {
    throw new Error(`cap sync ios 验收配置 server.url 必须为 ${IOS_ACCEPTANCE_BASE_URL}（实际：${acceptanceServerUrl}）`)
  }

  const xcodeVersion = runCmd('xcodebuild', ['-version'], { cwd: args.root, allowFailure: true })
  const xcodeVersionText = `${xcodeVersion.stdout || ''}${xcodeVersion.stderr || ''}`.trim()
  const builds = {}
  const variants = [
    // xcodebuild 命令行 SWIFT_ACTIVE_COMPILATION_CONDITIONS 会整体替换所有目标（含 SwiftPM 依赖 Capacitor）
    // 的编译条件；Capacitor 的 CapacitorObjCExports.swift 依赖 `#if SWIFT_PACKAGE` 导出 CapacitorObjC
    // （ObjC/UIKit 符号），缺少 SWIFT_PACKAGE 会导致 Capacitor 模块整体无法编译，因此必须显式保留。
    ['acceptance', 'Debug', `DEBUG SWIFT_PACKAGE ${IOS_BRIDGE_CONDITION}`],
    ['controlDebug', 'Debug', ''],
    ['controlRelease', 'Release', '']
  ]
  for (const [name, configuration, conditions] of variants) {
    const derived = path.join(args.workDir, `derived-${name}`)
    fs.rmSync(derived, { recursive: true, force: true })
    // 只编译 runner 本机架构（Apple Silicon 为 arm64），避免 generic 目的地在模拟器上同时编译
    // 非本机切片（x86_64）增加无用构建时间与跨架构差异。
    const targetArch = process.arch === 'arm64' ? 'arm64' : 'x86_64'
    const xbArgs = [
      '-project', 'ios/App/App.xcodeproj',
      '-scheme', 'App',
      '-configuration', configuration,
      '-sdk', 'iphonesimulator',
      '-destination', 'generic/platform=iOS Simulator',
      '-derivedDataPath', derived,
      `ARCHS=${targetArch}`,
      'ONLY_ACTIVE_ARCH=YES'
    ]
    if (conditions) xbArgs.push(`SWIFT_ACTIVE_COMPILATION_CONDITIONS=${conditions}`)
    xbArgs.push('build')
    const res = runCmd('xcodebuild', xbArgs, { cwd: clientDir, timeout: 1800000, allowFailure: true })
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`
    writeLog(`xcodebuild-${name}.log`, combined)
    if (res.error || res.status !== 0) {
      const tail = sanitizeSensitiveText(combined).text.slice(-1600)
      throw new Error(`xcodebuild ${name}（${configuration}${conditions ? `，条件 ${conditions}` : '，无条件'}）构建失败（退出码 ${res.status}）：${tail}`)
    }
    const appPath = findAppBundle(derived)
    if (!appPath) throw new Error(`xcodebuild ${name} 构建成功但未在 ${derived} 找到 App.app`)
    builds[name] = { configuration, conditions: conditions || null, derivedDataPath: derived, appPath }
  }

  const acceptanceScan = scanBundleForMarkers(builds.acceptance.appPath)
  const controlDebugScan = scanBundleForMarkers(builds.controlDebug.appPath)
  const controlReleaseScan = scanBundleForMarkers(builds.controlRelease.appPath)
  const pbxproj = fs.readFileSync(path.join(clientDir, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8')
  const projectCondition = pbxproj.includes(IOS_BRIDGE_CONDITION)
  const boundary = evaluateBuildBoundary({ acceptanceScan, controlDebugScan, controlReleaseScan, projectCondition })

  // 无论构建还是运行模式，都还原默认生产配置（不设置 CAPACITOR_SERVER_URL）并校验 server.url 回到生产地址，
  // 避免验收配置残留在生成物中，也证明验收环境变量不影响默认生产配置。
  {
    const syncProduction = runCmd(process.execPath, [capBin, 'sync', 'ios'], {
      cwd: clientDir,
      env: { CAPACITOR_SERVER_URL: '' },
      timeout: 300000
    })
    writeLog('cap-sync-production.log', `${syncProduction.stdout}\n${syncProduction.stderr}`)
  }
  const restoredCfg = JSON.parse(fs.readFileSync(generatedCfgPath, 'utf8'))
  const productionServerUrl = String(restoredCfg?.server?.url || '')
  const productionCapConfigRestored = productionServerUrl === IOS_PRODUCTION_SERVER_URL

  const evidence = {
    ok: boundary.ok && productionCapConfigRestored,
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    xcodeVersion: xcodeVersionText,
    bridgeCondition: IOS_BRIDGE_CONDITION,
    conditionInjectedVia: 'xcodebuild 命令行 SWIFT_ACTIVE_COMPILATION_CONDITIONS（仅验收构建；工程文件不写入该条件）',
    projectCondition,
    markers: [...IOS_ACCEPTANCE_MARKERS],
    requiredAcceptanceMarkers: [...IOS_REQUIRED_ACCEPTANCE_MARKERS],
    builds: {
      acceptance: { configuration: builds.acceptance.configuration, conditions: builds.acceptance.conditions, scan: acceptanceScan },
      controlDebug: { configuration: builds.controlDebug.configuration, conditions: builds.controlDebug.conditions, scan: controlDebugScan },
      controlRelease: { configuration: builds.controlRelease.configuration, conditions: builds.controlRelease.conditions, scan: controlReleaseScan }
    },
    boundary,
    acceptanceConfigServerUrl: acceptanceServerUrl,
    productionCapConfigRestored,
    productionServerUrl,
    tlsCertDir: args.tlsCertDir,
    tlsCertSha256: sha256Hex(fs.readFileSync(certs.certPath, 'utf8'))
  }
  fs.writeFileSync(path.join(args.workDir, 'ios-bridge-build-evidence.json'), JSON.stringify(evidence, null, 2))
  fs.writeFileSync(path.join(args.outDir, 'ios-bridge-build-evidence.json'), JSON.stringify(evidence, null, 2))
  fs.writeFileSync(path.join(args.workDir, 'ios-build-paths.json'), JSON.stringify({
    acceptanceAppPath: builds.acceptance.appPath,
    controlDebugAppPath: builds.controlDebug.appPath,
    controlReleaseAppPath: builds.controlRelease.appPath,
    builtAt: evidence.generatedAt
  }, null, 2))
  if (!evidence.ok) {
    throw new Error(`iOS 验收构建边界校验失败：${JSON.stringify(boundary.errors)}；生产配置恢复=${productionCapConfigRestored}`)
  }
  return evidence
}

// ---------------------------------------------------------------------------
// 隔离 HTTPS 测试服务端（cookie 模式）与 Node 侧 HTTP 辅助
// ---------------------------------------------------------------------------

function parseCookieNames(cookieHeader) {
  return String(cookieHeader || '').split(';').map(s => s.split('=')[0].trim()).filter(Boolean)
}

function httpsRequest({ method = 'GET', path: reqPath, headers = {}, body = null, origin = IOS_ACCEPTANCE_BASE_URL, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const finalHeaders = {}
    if (origin !== null && origin !== undefined) finalHeaders.Origin = origin
    if (payload) {
      finalHeaders['Content-Type'] = 'application/json'
      finalHeaders['Content-Length'] = String(payload.length)
    }
    for (const [k, v] of Object.entries(headers || {})) {
      if (v === undefined || v === null) continue
      finalHeaders[k] = String(v)
    }
    const req = https.request({
      host: 'localhost',
      port: IOS_ACCEPTANCE_PORT,
      path: reqPath,
      method,
      rejectUnauthorized: false,
      timeout: timeoutMs,
      agent: false,
      headers: finalHeaders
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* ignore */ }
        resolve({ status: res.statusCode, body: json, bodyText: text, setCookies: res.headers['set-cookie'] || [] })
      })
    })
    req.on('timeout', () => req.destroy(new Error('隔离测试服务端请求超时')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function absorbCookies(jar, setCookies) {
  for (const line of setCookies || []) {
    const parts = String(line).split(';').map(s => s.trim())
    const nv = parts[0] || ''
    const eq = nv.indexOf('=')
    if (eq <= 0) continue
    const name = nv.slice(0, eq)
    const value = nv.slice(eq + 1)
    const maxAgeAttr = parts.slice(1).find(a => /^max-age=/i.test(a)) || ''
    if (maxAgeAttr && /=\s*0\s*$/.test(maxAgeAttr)) delete jar.cookies[name]
    else if (value) jar.cookies[name] = value
  }
  return jar
}

function cookieHeaderOf(jar) {
  return Object.entries(jar.cookies).map(([k, v]) => `${k}=${v}`).join('; ')
}

function queryRows(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    stmt.bind(params)
    const rows = []
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

// ---------------------------------------------------------------------------
// 模拟器验收主流程
// ---------------------------------------------------------------------------

async function runIosAcceptance(args, preloadedBuildEvidence = null) {
  if (process.platform !== 'darwin') {
    throw new Error(`iOS 模拟器验收仅支持 macOS + Xcode + iOS Simulator（当前平台 ${process.platform}）`)
  }
  const outDir = args.outDir
  const logDir = path.join(outDir, 'logs')
  const phaseDir = path.join(outDir, 'phases')
  fs.mkdirSync(logDir, { recursive: true })
  fs.mkdirSync(phaseDir, { recursive: true })
  const runtimeSecrets = new Set([IOS_TEST_USER.password, IOS_GUARD_USER.password])

  // 1. 构建或复用构建产物
  const buildEvidencePath = path.join(args.workDir, 'ios-bridge-build-evidence.json')
  const buildPathsPath = path.join(args.workDir, 'ios-build-paths.json')
  let buildEvidence = preloadedBuildEvidence
  if (!buildEvidence) {
    if (fs.existsSync(buildEvidencePath) && fs.existsSync(buildPathsPath)) {
      buildEvidence = JSON.parse(fs.readFileSync(buildEvidencePath, 'utf8'))
    } else {
      buildEvidence = await buildIosApps(args)
    }
  }
  if (!buildEvidence || buildEvidence.ok !== true) throw new Error('iOS 验收构建证据无效（边界校验未通过），拒绝执行模拟器验收')
  fs.writeFileSync(path.join(outDir, 'ios-bridge-build-evidence.json'), JSON.stringify(buildEvidence, null, 2))
  const buildPaths = JSON.parse(fs.readFileSync(buildPathsPath, 'utf8'))
  const appPath = buildPaths.acceptanceAppPath
  if (!appPath || !fs.existsSync(appPath)) throw new Error(`未找到验收 App：${appPath}`)

  // 2. 选择并启动模拟器
  const listRes = xcrun(['list', 'devices', 'available', '-j'], { timeout: 60000 })
  const sim = selectSimulatorFromList(JSON.parse(listRes.stdout), args.device)
  if (!sim) throw new Error(`未找到可用的 iPhone 模拟器${args.device ? `（--device ${args.device}）` : ''}；请确认 Xcode 已安装 iOS Simulator Runtime`)
  xcrun(['boot', sim.udid], { allowFailure: true, timeout: 120000 })
  const bootStartedAt = Date.now()
  xcrun(['bootstatus', sim.udid, '-b'], { timeout: 420000 })
  const bootElapsedMs = Date.now() - bootStartedAt

  // 3. 仅在模拟器信任库安装测试 CA（与服务端同一张证书），不关闭 ATS、不改生产信任
  const certPath = path.join(args.tlsCertDir, 'localhost-cert.pem')
  if (!fs.existsSync(certPath)) throw new Error(`未找到测试证书 ${certPath}（请先执行构建阶段生成/信任同一张 localhost 测试证书）`)
  const kcStartedAt = Date.now()
  const kc = xcrun(['keychain', sim.udid, 'add-root-cert', certPath], { allowFailure: true, timeout: 60000 })
  if (kc.error || kc.status !== 0) {
    // 诊断信息包含 bootstatus/keychain 耗时与退出码/错误对象（不含证书内容或任何敏感值）；
    // 失败仍直接抛出，不做自动重试、不降低信任门槛。
    const detail = sanitizeSensitiveText(`${kc.stderr || ''}${kc.stdout || ''}`).text.slice(-400)
    throw new Error(`向 iOS 模拟器信任库安装 localhost 测试 CA 失败（xcrun simctl keychain add-root-cert；bootElapsedMs=${bootElapsedMs}, keychainElapsedMs=${Date.now() - kcStartedAt}, status=${kc.status}, error=${kc.error ? kc.error.message : 'null'}）：${detail}`)
  }

  // 4. 安装验收 App（先卸载确保全新容器与存储）
  xcrun(['terminate', sim.udid, IOS_BUNDLE_ID], { allowFailure: true, timeout: 30000 })
  xcrun(['uninstall', sim.udid, IOS_BUNDLE_ID], { allowFailure: true, timeout: 60000 })
  xcrun(['install', sim.udid, appPath], { timeout: 120000 })
  const container = xcrun(['get_app_container', sim.udid, IOS_BUNDLE_ID, 'data'], { timeout: 60000 }).stdout.trim()
  if (!container || !fs.existsSync(container)) throw new Error(`无法获取 App 数据容器：${container}`)
  const stateDir = path.join(container, 'Documents', 'fv-ios-acceptance')
  fs.mkdirSync(stateDir, { recursive: true })

  // 5. 启动隔离 HTTPS 测试服务端（cookie 模式，生产安全配置）
  const tls = await import(pathToFileURL(path.join(args.root, 'e2e/tls-test-server.mjs')).href)
  const started = await tls.startHttpsTestServer({
    root: args.root,
    mode: 'cookie',
    port: IOS_ACCEPTANCE_PORT,
    certDir: args.tlsCertDir,
    env: {
      NODE_ENV: 'production',
      AUTH_TRANSPORT: 'cookie',
      AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true',
      PUBLIC_BASE_URL: IOS_ACCEPTANCE_BASE_URL,
      INITIAL_INVITATION_CODE: IOS_ACCEPTANCE_INVITE_CODE
    }
  })
  const serverRequests = []
  const serverSetCookies = []
  started.server.prependListener('request', (req, res) => {
    // Express 路由处理过程中会改写 req.url（剥离挂载前缀），必须在进入时固化完整路径供 finish 回调使用
    const reqPath = String(req.url || '').split('?')[0]
    const isApi = reqPath.startsWith('/api/')
    const entry = {
      at: Date.now(),
      path: reqPath,
      method: req.method,
      origin: String(req.headers.origin || ''),
      cookieNames: parseCookieNames(req.headers.cookie),
      cookieReceived: Boolean(req.headers.cookie),
      csrfHeader: Boolean(req.headers['x-csrf-token']),
      sessionTagHeader: Boolean(req.headers['x-session-tag']),
      authorization: Boolean(req.headers.authorization || req.headers['x-auth-token']),
      source: 'https-server'
    }
    if (isApi) serverRequests.push(entry)
    // 第四十七阶段（OBS-46-5）：非侵入请求生命周期诊断——区分请求头到达后 body 未读完、客户端中止/断连、
    // 响应未 finish 即 close 等情况；不读取/记录 body、密码、Token 或 Cookie 原值，不改变任何超时门槛。
    trackRequestLifecycle(req, res, entry, { logger: console, stallMs: 5000 })
    res.on('finish', () => {
      entry.status = res.statusCode
      const raw = res.getHeader('set-cookie')
      const lines = Array.isArray(raw) ? raw : (raw ? [String(raw)] : [])
      const now = Date.now()
      for (const line of lines) {
        const redacted = redactSetCookieLine(String(line))
        serverSetCookies.push({ at: now, path: reqPath, method: req.method, status: res.statusCode, source: 'https-server', ...redacted })
      }
    })
  })

  const runtimeProbe = xcrun(['list', 'runtimes', '-j'], { allowFailure: true, timeout: 60000 })
  const runtimeDevicesProbe = xcrun(['list', 'devices', 'available', '-j'], { allowFailure: true, timeout: 60000 })
  const parseJsonSafe = (text) => { try { return JSON.parse(text) } catch { return null } }
  const pbxprojText = fs.readFileSync(path.join(args.root, 'client/ios/App/App.xcodeproj/project.pbxproj'), 'utf8')
  const deploymentTarget = parseDeploymentTarget(pbxprojText)
  const runtimeCompatibility = evaluateRuntimeCompatibility({
    runtimesJson: parseJsonSafe(runtimeProbe.stdout),
    devicesJson: parseJsonSafe(runtimeDevicesProbe.stdout),
    deploymentTarget
  })
  runtimeCompatibility.probeCommand = 'xcrun simctl list runtimes -j'
  runtimeCompatibility.probeExitStatus = runtimeProbe.status
  runtimeCompatibility.probeAvailable = Boolean(parseJsonSafe(runtimeProbe.stdout))

  const evidence = {
    startedAt: new Date().toISOString(),
    platform: 'ios',
    runtime: 'WKWebView (iOS Simulator)',
    bundleId: IOS_BUNDLE_ID,
    baseUrl: IOS_ACCEPTANCE_BASE_URL,
    simulator: { udid: sim.udid, name: sim.name, runtime: sim.runtime, simulatorApp: true },
    physicalDevice: {
      verified: false,
      reason: 'CI 仅提供 macOS runner + Xcode iOS Simulator，没有可用 iOS 真机设备；未在真机上执行，不以模拟器结果冒充真机结果'
    },
    runtimeCompatibility,
    sourceModes: {
      currentReleaseMode: 'remote-https-server-url',
      productionServerUrl: buildEvidence.productionServerUrl || IOS_PRODUCTION_SERVER_URL,
      testedSource: {
        mode: 'remote-https-server-url（隔离等价来源）',
        pageOrigin: IOS_ACCEPTANCE_BASE_URL,
        verified: true,
        note: '验收经 CAPACITOR_SERVER_URL=https://localhost:3101 覆盖 server.url；页面 Origin 为 HTTPS 源，与生产远程 HTTPS server.url 同属 HTTPS 来源形态'
      },
      bundledLocalMode: {
        mode: 'bundled-local-capacitor-scheme',
        pageOrigin: 'capacitor://localhost',
        tested: false,
        verified: false,
        note: '本阶段未在 iOS 模拟器/真机上运行无 server.url 的本地打包模式；仅服务端 Origin/CSRF 合同由 server 测试覆盖，不能据此声称 WKWebView 下 Secure/__Host- Cookie 可用'
      }
    },
    tls: {
      cert: path.basename(certPath),
      certSha256: sha256Hex(fs.readFileSync(certPath, 'utf8')),
      trustAnchor: 'xcrun simctl keychain <udid> add-root-cert（仅模拟器信任库；不改生产 TLS 配置、不关闭 ATS/Secure）'
    },
    serverEnv: {
      NODE_ENV: started.env.NODE_ENV,
      AUTH_TRANSPORT: started.env.AUTH_TRANSPORT,
      AUTH_COOKIE_ROLLOUT_ACCEPTED: started.env.AUTH_COOKIE_ROLLOUT_ACCEPTED,
      PUBLIC_BASE_URL: started.env.PUBLIC_BASE_URL,
      https: true
    },
    buildEvidence: {
      ok: buildEvidence.ok,
      bridgeCondition: buildEvidence.bridgeCondition,
      conditionInjectedVia: buildEvidence.conditionInjectedVia,
      acceptanceMarkersFound: buildEvidence.builds.acceptance.scan.hits.map(h => h.marker),
      controlDebugClean: buildEvidence.builds.controlDebug.scan.ok,
      controlReleaseClean: buildEvidence.builds.controlRelease.scan.ok,
      productionCapConfigRestored: buildEvidence.productionCapConfigRestored
    },
    nativeBridge: {
      jsInterface: '__fvNativeCookieBridge',
      methods: [...IOS_ALLOWED_BRIDGE_METHODS],
      acceptanceBuildOnly: true,
      rawValuesReturned: false,
      writeMethodsExposed: false,
      cookieApi: 'WKHTTPCookieStore.getAllCookies(completionHandler:) 异步完成回调 + WKHTTPCookieStoreObserver.cookiesDidChange',
      cookieStore: 'WKWebsiteDataStore.default()（持久化默认存储，不使用 nonPersistent 临时存储）',
      note: 'iOS 无 Android CookieManager.flush() 等价接口：以 getAllCookies 完成回调 + cookiesDidChange 观测 + 进程终止重启后自动恢复作为持久化判据，不使用固定等待时间'
    },
    phases: {},
    events: [],
    serverRequests,
    serverSetCookies,
    serverLogBoundary: null,
    replay: null,
    securityBoundary: null,
    dbSessions: null,
    logoutCleared: false,
    artifactScan: null,
    redaction: { applied: true, rawValuesStored: false, valueRepresentation: 'sha256-hex', runtimeSecretsInMemoryOnly: true }
  }

  const checks = []
  const record = (id, name, ok, detail) => {
    checks.push({ id, name, status: ok ? 'pass' : 'fail', detail: String(detail).slice(0, 600) })
    if (!ok) throw new Error(`${name}：${detail}`)
  }
  const eventsPath = path.join(stateDir, 'events.json')
  const readEvents = () => {
    try {
      const raw = fs.readFileSync(eventsPath, 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch { return [] }
  }
  const captureLog = (phase) => {
    const res = runCmd('xcrun', ['simctl', 'spawn', sim.udid, 'log', 'show', '--last', '4m', '--style', 'compact', '--predicate', 'process == "App"'], { allowFailure: true, timeout: 120000 })
    const text = `${res.stdout || ''}${res.stderr || ''}`
    const sanitized = sanitizeSensitiveText(text, [...runtimeSecrets])
    fs.writeFileSync(path.join(logDir, `simulator-${phase}.log`), sanitized.text.slice(-300000))
    // OBS-46-5 补充：单独采集 WKWebView 网络进程 com.apple.WebKit.Networking 的默认/错误级系统日志
    // （不开启 --info/--debug，避免请求体明细；同样做敏感值脱敏，供后续若再次发生 body 传输停滞时定位 NetworkProcess 侧 socket/TLS 状态）
    const netRes = runCmd('xcrun', ['simctl', 'spawn', sim.udid, 'log', 'show', '--last', '4m', '--style', 'compact', '--predicate', 'process == "com.apple.WebKit.Networking"'], { allowFailure: true, timeout: 120000 })
    const netSan = sanitizeSensitiveText(`${netRes.stdout || ''}${netRes.stderr || ''}`, [...runtimeSecrets])
    fs.writeFileSync(path.join(logDir, `simulator-network-${phase}.log`), netSan.text.slice(-300000))
    return sanitized.redactions
  }
  const terminateApp = () => {
    const res = xcrun(['terminate', sim.udid, IOS_BUNDLE_ID], { allowFailure: true, timeout: 30000 })
    return res.status === 0
  }
  const launchSeq = []
  const runPhase = async (phase, timeoutMs = 180000) => {
    const resultPath = path.join(stateDir, 'phase-result.json')
    try { fs.rmSync(resultPath, { force: true }) } catch { /* ignore */ }
    const config = {
      phase,
      baseUrl: IOS_ACCEPTANCE_BASE_URL,
      timeoutMs: 45000,
      user: { username: IOS_TEST_USER.username, displayName: IOS_TEST_USER.displayName, password: IOS_TEST_USER.password }
    }
    fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify(config, null, 2))
    const launchRes = xcrun(['launch', sim.udid, IOS_BUNDLE_ID], { timeout: 60000 })
    const pidMatch = String(launchRes.stdout || '').match(/:\s*(\d+)\s*$/)
    const pid = pidMatch ? Number(pidMatch[1]) : null
    const launchedAt = new Date().toISOString()
    const deadline = Date.now() + timeoutMs
    let result = null
    while (Date.now() < deadline) {
      if (fs.existsSync(resultPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
          if (parsed && parsed.phase === phase) { result = parsed; break }
        } catch { /* 文件可能仍在写入，下一轮重试 */ }
      }
      await new Promise(r => setTimeout(r, 500))
    }
    if (!result) {
      captureLog(`${phase}-timeout`)
      throw new Error(`阶段 ${phase} 在 ${timeoutMs}ms 内未产出 phase-result.json（launch pid=${pid}，events=${readEvents().length}）`)
    }
    launchSeq.push({ phase, pid, launchedAt, launchId: result.launchId || '', launchCounter: result.launchCounter || 0 })
    fs.writeFileSync(path.join(phaseDir, `${phase}.json`), JSON.stringify(result, null, 2))
    const allEvents = readEvents()
    const launchEvents = allEvents.filter(e => result.launchId && e.launchId === result.launchId)
    evidence.phases[phase] = {
      pid,
      launchedAt,
      launchId: result.launchId || '',
      launchCounter: result.launchCounter || 0,
      ok: result.ok === true,
      error: result.error || '',
      steps: result.steps || [],
      store: result.store || null,
      simulator: result.simulator === true,
      launchEventCount: launchEvents.length,
      cookiesEventCount: launchEvents.filter(e => e.type === 'cookies').length,
      observerEventCount: launchEvents.filter(e => e.type === 'cookiesDidChange').length
    }
    captureLog(phase)
    return { result, events: launchEvents }
  }
  const stepOf = (phaseResult, stepName) => ((phaseResult && phaseResult.steps) || []).find(s => s && s.step === stepName) || null
  const cookieSnapshotOf = (eventsList, trigger) => {
    const ev = (eventsList || []).filter(e => e && e.type === 'cookies' && e.trigger === trigger && e.snapshot).pop()
    return ev ? ev.snapshot : null
  }

  let securityBoundary = null
  let dbSessions = null
  try {
    // 6. 账号准备（Node 侧 HTTPS，仅用于创建测试账号；真实登录由 App UI 完成）
    const regUser = await httpsRequest({
      method: 'POST',
      path: '/api/auth/register',
      body: { username: IOS_TEST_USER.username, displayName: IOS_TEST_USER.displayName, password: IOS_TEST_USER.password, invitationCode: IOS_ACCEPTANCE_INVITE_CODE }
    })
    if (!(regUser.status === 200 || regUser.status === 201) || !regUser.body || regUser.body.transport !== 'cookie') {
      throw new Error(`测试账号准备（cookie 模式注册）失败：status=${regUser.status} body=${redactJsonForLog(regUser.body)}`)
    }
    if (typeof regUser.body.csrfToken === 'string') runtimeSecrets.add(regUser.body.csrfToken)
    const setupJar = absorbCookies({ cookies: {} }, regUser.setCookies)
    for (const v of Object.values(setupJar.cookies)) runtimeSecrets.add(String(v))
    const setupLogout = await httpsRequest({
      method: 'POST',
      path: '/api/auth/logout',
      headers: {
        Cookie: cookieHeaderOf(setupJar),
        'X-CSRF-Token': String(regUser.body.csrfToken || ''),
        'X-Session-Tag': String(regUser.body.sessionTag || '')
      }
    })
    if (setupLogout.status !== 200 || !setupLogout.body || setupLogout.body.revoked !== true) {
      throw new Error(`测试账号准备会话撤销失败：status=${setupLogout.status} body=${redactJsonForLog(setupLogout.body)}`)
    }
    record('account-setup', '隔离测试账号准备（cookie 模式注册 + 撤销准备会话）', true, `user=${IOS_TEST_USER.username} setupRevoked=true`)

    // 7. 安全边界（服务端真实 HTTP 复核，独立账号 iosguard，避免干扰 UI 账号的 auth_sessions 断言）
    securityBoundary = await runSecurityBoundaryChecks(runtimeSecrets)
    record('security-boundary', '服务端安全边界复核（CSRF 缺失/错误、跨 Origin、会话标签不匹配不撤销新会话）', securityBoundary.ok === true, JSON.stringify(securityBoundary.summary))

    // 8. 阶段一：真实 UI 登录（首次启动 → 欢迎页 → 登录页 → 提交）
    const uiStartAt = Date.now()
    const login = await runPhase('login')
    evidence.phases.login.ok = login.result.ok === true
    if (login.result.ok !== true) throw new Error(`阶段 login 失败：${login.result.error || 'unknown'}；steps=${JSON.stringify(login.result.steps || []).slice(0, 500)}`)
    record('ios-login-ui', '真实 UI 登录并进入首页', Boolean(stepOf(login.result, 'home-visible-after-login')), 'home-visible-after-login')
    const loginMe = stepOf(login.result, 'me-check')
    record('ios-login-me-200', '登录后 /api/auth/me 返回 200', loginMe && loginMe.detail && loginMe.detail.status === 200, JSON.stringify(loginMe && loginMe.detail))
    const docAudit = stepOf(login.result, 'document-cookie-boundary')
    record('ios-js-cannot-read-session', 'JavaScript 无法读取会话 Cookie（document.cookie 仅可见非 HttpOnly 的 CSRF Cookie）',
      docAudit && docAudit.detail && docAudit.detail.sessionReadableByJs === false && docAudit.detail.csrfReadableByJs === true,
      JSON.stringify(docAudit && docAudit.detail))
    const lsAudit = stepOf(login.result, 'local-storage-audit')
    record('ios-localstorage-no-jwt', 'Cookie 模式 localStorage 不保存 JWT（仅非凭据会话标记与 CSRF 令牌）',
      lsAudit && lsAudit.detail && lsAudit.detail.authTokenHasCookieSessionPrefix === true && lsAudit.detail.authTokenLooksLikeJwt === false && lsAudit.detail.csrfTokenStored === true,
      JSON.stringify(lsAudit && lsAudit.detail))
    const storeLogin = evaluateStoreState(login.result.store)
    record('ios-persistent-store', 'WKWebView 使用持久化默认存储 WKWebsiteDataStore.default()（非临时存储）', storeLogin.ok, JSON.stringify(login.result.store || null) + ' ' + storeLogin.errors.join(';'))
    const loginLaunch = login.events.find(e => e.type === 'launch')
    record('ios-bridge-installed', '验收桥在验收构建中安装（只读方法清单 / 不返回原始值 / 不暴露写方法）',
      Boolean(login.events.find(e => e.type === 'bridgeInstalled')) && loginLaunch && loginLaunch.store && loginLaunch.store.isPersistent === true && loginLaunch.store.isDefaultStore === true,
      JSON.stringify(loginLaunch && loginLaunch.store))
    const loginAppLaunchSnap = cookieSnapshotOf(login.events, 'app-launch')
    record('ios-login-no-pre-cookie', '首次登录启动前原生 Cookie 存储无会话 Cookie（Cookie 来自真实登录响应而非预注入）',
      evaluateCookieSnapshot(loginAppLaunchSnap, { expectPresent: false }).ok, JSON.stringify(loginAppLaunchSnap && loginAppLaunchSnap.tracked))
    const loginSnap = cookieSnapshotOf(login.events, 'after-login')
    const loginSnapEval = evaluateCookieSnapshot(loginSnap, { expectPresent: true })
    record('ios-native-cookie-contract', 'WKHTTPCookieStore 原生存储校验：会话 HttpOnly、CSRF 非 HttpOnly、均 Secure/SameSite=Lax/Path=/、Domain=localhost、未过期',
      loginSnapEval.ok, JSON.stringify(loginSnapEval.errors) + ' tracked=' + JSON.stringify((loginSnap && loginSnap.tracked) || []))
    const loginSetCookies = serverSetCookies.filter(s => s.at >= uiStartAt && s.path === '/api/auth/login')
    const loginSetCookieEval = evaluateSetCookieContract(loginSetCookies)
    record('ios-server-set-cookie', '服务端登录响应真实下发 __Host-fv_session 与 __Host-fv_csrf（属性符合安全契约）',
      loginSetCookieEval.ok && loginSetCookies.every(s => s.status === 200), `${loginSetCookieEval.errors.join(';')} setCookies=${loginSetCookies.length}`)
    const loginApiRequests = serverRequests.filter(r => r.at >= uiStartAt && r.status !== undefined)
    const loginMeReq = loginApiRequests.filter(r => r.path === '/api/auth/me' && r.method === 'GET' && r.status === 200).pop()
    record('ios-login-me-request', '/api/auth/me 由 Cookie 认证完成（携带会话+CSRF Cookie，无 Authorization/Bearer）',
      Boolean(loginMeReq) && loginMeReq.cookieNames.includes('__Host-fv_session') && loginMeReq.cookieNames.includes('__Host-fv_csrf') && loginMeReq.authorization === false && loginMeReq.csrfHeader === false,
      JSON.stringify(loginMeReq || null))
    record('ios-no-bearer', 'Cookie 模式验收期间不存在任何 Bearer/Authorization 请求头', serverRequests.every(r => r.authorization === false),
      JSON.stringify(serverRequests.filter(r => r.authorization).slice(0, 3)))
    record('ios-login-pid', '登录阶段应用进程已启动', Boolean(launchSeq[0] && launchSeq[0].pid), JSON.stringify(launchSeq[0] || null))

    // 9. 强制结束进程 → 阶段二：重启自动恢复登录
    record('ios-terminate-after-login', '登录后强制结束 App 进程（xcrun simctl terminate）', terminateApp(), 'terminate')
    await sleepMs(1200)
    const restoreStart1 = Date.now()
    const restore1 = await runPhase('restore-1')
    if (restore1.result.ok !== true) throw new Error(`阶段 restore-1 失败：${restore1.result.error || 'unknown'}；steps=${JSON.stringify(restore1.result.steps || []).slice(0, 500)}`)
    evidence.phases['restore-1'].ok = true
    record('ios-restore-1-ui', '强制结束重启后自动恢复登录（首页显示当前用户，无需重新登录）', Boolean(stepOf(restore1.result, 'restored-home-visible')), 'restored-home-visible')
    const r1Me = stepOf(restore1.result, 'me-check')
    record('ios-restore-1-me-200', '重启恢复后 /api/auth/me 返回 200', r1Me && r1Me.detail && r1Me.detail.status === 200, JSON.stringify(r1Me && r1Me.detail))
    const r1LaunchSnap = cookieSnapshotOf(restore1.events, 'app-launch')
    const r1LaunchEval = evaluateCookieSnapshot(r1LaunchSnap, { expectPresent: true })
    record('ios-restore-1-launch-cookie', '重启进程启动时（页面脚本执行前）Cookie 已由原生持久化存储自动恢复',
      r1LaunchEval.ok, JSON.stringify(r1LaunchEval.errors) + ' tracked=' + JSON.stringify((r1LaunchSnap && r1LaunchSnap.tracked) || []))
    const r1Snap = cookieSnapshotOf(restore1.events, 'after-restore-1')
    record('ios-restore-1-cookie-contract', '重启后 Cookie 属性与摘要保持一致（原生 getAllCookies 完成回调）',
      evaluateCookieSnapshot(r1Snap, { expectPresent: true }).ok, JSON.stringify(r1Snap && r1Snap.tracked))
    const r1Requests = serverRequests.filter(r => r.at >= restoreStart1)
    const r1MeReq = r1Requests.filter(r => r.path === '/api/auth/me' && r.method === 'GET' && r.status === 200).pop()
    record('ios-restore-1-server-request', '重启后 /api/auth/me 请求由 Cookie 认证（无 Bearer、未重新登录）',
      Boolean(r1MeReq) && r1MeReq.cookieNames.includes('__Host-fv_session') && r1MeReq.authorization === false && !r1Requests.some(r => r.path === '/api/auth/login'),
      JSON.stringify(r1MeReq || null))
    record('ios-restore-1-new-process', '重启后为新进程（pid 与上次启动不同）',
      Boolean(launchSeq[1] && launchSeq[0] && launchSeq[1].pid && launchSeq[0].pid && launchSeq[1].pid !== launchSeq[0].pid), JSON.stringify(launchSeq.map(s => ({ phase: s.phase, pid: s.pid }))))

    // 10. 再次强制结束进程 → 阶段三：再次自动恢复 + 真实 UI 退出 + 旧 Cookie 重放 401
    record('ios-terminate-after-restore1', '第一次重启恢复后再次强制结束 App 进程', terminateApp(), 'terminate')
    await sleepMs(1200)
    const restore2Start = Date.now()
    const restore2 = await runPhase('restore-2-logout', 240000)
    if (restore2.result.ok !== true) throw new Error(`阶段 restore-2-logout 失败：${restore2.result.error || 'unknown'}；steps=${JSON.stringify(restore2.result.steps || []).slice(0, 500)}`)
    evidence.phases['restore-2-logout'].ok = true
    const r2Me = stepOf(restore2.result, 'me-check')
    const r2SnapBefore = cookieSnapshotOf(restore2.events, 'after-restore-2-logout')
    record('ios-restore-2-stable', '第二次强制结束重启后仍自动恢复登录且 /api/auth/me 200（持久化稳定）',
      Boolean(stepOf(restore2.result, 'restored-home-visible')) && r2Me && r2Me.detail && r2Me.detail.status === 200 && evaluateCookieSnapshot(r2SnapBefore, { expectPresent: true }).ok,
      `me=${JSON.stringify(r2Me && r2Me.detail)}`)
    record('ios-logout-ui', '通过真实 UI 退出登录并返回登录页', Boolean(stepOf(restore2.result, 'logout-flow-complete')), JSON.stringify(stepOf(restore2.result, 'logout-flow-complete') && stepOf(restore2.result, 'logout-flow-complete').detail))
    const r2LoginEvents = restore2.events.filter(e => e.type === 'cookies' && e.trigger === 'wait-cleared')
    const clearedSnap = r2LoginEvents.length ? r2LoginEvents[r2LoginEvents.length - 1].snapshot : null
    const clearedEval = evaluateCookieSnapshot(clearedSnap, { expectPresent: false })
    record('ios-logout-cleared', '退出后 WKHTTPCookieStore.getAllCookies 异步完成回调确认两个 Cookie 均已清除',
      clearedEval.ok && Boolean(clearedSnap), JSON.stringify(clearedEval.errors) + ' tracked=' + JSON.stringify((clearedSnap && clearedSnap.tracked) || []))
    const observerEvents = readEvents().filter(e => e.type === 'cookiesDidChange')
    // WKHTTPCookieStoreObserver 对网络栈 Set-Cookie 变更的回调在 WebKit 中不作保证；
    // 持久化/清除判据严格为 WKHTTPCookieStore.getAllCookies 异步完成回调确认 + 强杀重启后原生存储实测（不使用固定等待）。
    evidence.cookieObserver = {
      registeredVia: 'WKHTTPCookieStore.add(self)',
      eventsObserved: observerEvents.length,
      sourceVerified: observerEvents.every(e => e.source === 'WKHTTPCookieStoreObserver'),
      usedAsPassCriterion: false,
      note: 'cookiesDidChange 仅作附加诊断指标（WebKit 不保证所有网络 Cookie 变更触发 observer 回调）；清除确认以 getAllCookies 异步完成回调轮询状态达成与强杀重启后快照为准'
    }
    const logoutSetCookies = serverSetCookies.filter(s => s.path === '/api/auth/logout' && s.at >= restore2Start)
    const clearedContract = evaluateSetCookieContract(logoutSetCookies, { expectCleared: true })
    record('ios-logout-set-cookie', '退出登录服务端响应下发清除 Cookie（空值 + Max-Age=0，Secure/Path=//SameSite=Lax 保持）',
      clearedContract.ok && logoutSetCookies.some(s => s.status === 200), `${clearedContract.errors.join(';')} setCookies=${logoutSetCookies.length}`)
    const replayStep = stepOf(restore2.result, 'old-cookie-replay')
    const replayEvent = restore2.events.filter(e => e.type === 'replay').pop()
    evidence.logoutCleared = true
    evidence.replay = {
      phase: 'restore-2-logout',
      method: 'GET',
      path: '/api/auth/me',
      transport: '原生 URLSession(ephemeral) + 仅旧 __Host-fv_session Cookie（不入 WKWebView 存储）',
      status: restore2.result.replayStatus || (replayEvent && replayEvent.status) || null,
      reportedStatus: replayStep && replayStep.detail ? replayStep.detail.status : null,
      cookieValueSha256: replayEvent ? replayEvent.cookieValueSha256 : null,
      rawValueIncluded: false,
      appJsReadCookie: false
    }
    record('ios-old-cookie-replay-401', '退出后旧会话 Cookie 重放 /api/auth/me 返回 401',
      restore2.result.replayStatus === 401 && replayStep && replayStep.detail && replayStep.detail.status === 401 && replayStep.detail.sha256Matched === true && replayEvent && replayEvent.status === 401,
      JSON.stringify(evidence.replay))
    const r2Requests = serverRequests.filter(r => r.at >= restore2Start && r.status !== undefined)
    const logoutReqIdx = r2Requests.findIndex(r => r.path === '/api/auth/logout' && r.method === 'POST' && r.status === 200)
    const logoutReq = logoutReqIdx >= 0 ? r2Requests[logoutReqIdx] : null
    record('ios-logout-request', '退出请求携带 Cookie + CSRF + X-Session-Tag 且无 Bearer',
      Boolean(logoutReq) && logoutReq.cookieNames.includes('__Host-fv_session') && logoutReq.csrfHeader === true && logoutReq.sessionTagHeader === true && logoutReq.authorization === false,
      JSON.stringify(logoutReq || null))
    const replayReq = logoutReqIdx >= 0 ? r2Requests.slice(logoutReqIdx + 1).find(r => r.path === '/api/auth/me' && r.method === 'GET' && r.status === 401) : null
    evidence.serverLogBoundary = {
      replayServerRequest: replayReq ? { path: replayReq.path, method: replayReq.method, status: replayReq.status, cookieNames: replayReq.cookieNames, authorization: replayReq.authorization, csrfHeader: replayReq.csrfHeader, origin: replayReq.origin } : null,
      logoutRequest: logoutReq ? { path: logoutReq.path, method: logoutReq.method, status: logoutReq.status, cookieNames: logoutReq.cookieNames, csrfHeader: logoutReq.csrfHeader, sessionTagHeader: logoutReq.sessionTagHeader, authorization: logoutReq.authorization } : null
    }
    record('ios-old-cookie-replay-server-log', '服务端真实记录到退出后的旧 Cookie 重放请求并返回 401（仅携带旧会话 Cookie、无 CSRF、无 Bearer）',
      Boolean(replayReq) && replayReq.status === 401 && replayReq.cookieNames.length === 1 && replayReq.cookieNames[0] === '__Host-fv_session' && replayReq.csrfHeader === false && replayReq.authorization === false,
      JSON.stringify(replayReq || null))
    record('ios-restore-2-new-process', '第二次重启为独立新进程且 launchCounter 递增',
      Boolean(launchSeq[2] && launchSeq[1] && launchSeq[2].pid !== launchSeq[1].pid && launchSeq[2].launchCounter > launchSeq[1].launchCounter),
      JSON.stringify(launchSeq.map(s => ({ phase: s.phase, pid: s.pid, launchCounter: s.launchCounter }))))

    // 11. 强制结束进程 → 阶段四：退出后重启不得恢复旧会话
    record('ios-terminate-after-logout', '退出并确认 Cookie 清除后强制结束 App 进程', terminateApp(), 'terminate')
    await sleepMs(1200)
    const postStart = Date.now()
    const postLogout = await runPhase('post-logout')
    if (postLogout.result.ok !== true) throw new Error(`阶段 post-logout 失败：${postLogout.result.error || 'unknown'}；steps=${JSON.stringify(postLogout.result.steps || []).slice(0, 500)}`)
    evidence.phases['post-logout'].ok = true
    const postDocAudit = stepOf(postLogout.result, 'document-cookie-boundary')
    record('ios-post-logout-not-restored', '退出后重启不再自动登录（未进入首页），document.cookie 中不再出现任何认证 Cookie',
      Boolean(stepOf(postLogout.result, 'not-restored-after-logout')) && postDocAudit && postDocAudit.detail && postDocAudit.detail.sessionReadableByJs === false && postDocAudit.detail.csrfReadableByJs === false,
      JSON.stringify(postDocAudit && postDocAudit.detail))
    const postLaunchSnap = cookieSnapshotOf(postLogout.events, 'app-launch')
    const postLaunchEval = evaluateCookieSnapshot(postLaunchSnap, { expectPresent: false })
    const postSnap = cookieSnapshotOf(postLogout.events, 'after-post-logout-restart')
    const postSnapEval = evaluateCookieSnapshot(postSnap, { expectPresent: false })
    record('ios-post-logout-cookies-absent', '退出后重启进程启动时原生 Cookie 存储无会话/CSRF Cookie（旧 Cookie 不复活）',
      postLaunchEval.ok && postSnapEval.ok,
      `${postLaunchEval.errors.join(';')} | ${postSnapEval.errors.join(';')} tracked=${JSON.stringify((postSnap && postSnap.tracked) || [])}`)
    const postRequests = serverRequests.filter(r => r.at >= postStart && r.status !== undefined)
    record('ios-post-logout-server', '退出后重启不存在任何 Cookie 认证成功的请求（/api/auth/me 无 200，且未重新登录）',
      !postRequests.some(r => r.path === '/api/auth/me' && r.status === 200) && !postRequests.some(r => r.path === '/api/auth/login'),
      JSON.stringify(postRequests.map(r => ({ path: r.path, method: r.method, status: r.status, cookieNames: r.cookieNames, authorization: r.authorization })).slice(0, 12)))

    // 12. 数据库 auth_sessions 撤销记录
    const { getDatabase } = await import(pathToFileURL(path.join(args.root, 'server/src/models/database.js')).href)
    const db = await getDatabase()
    const sessionAgg = (username) => {
      const rows = queryRows(db, `SELECT COUNT(*) AS total,
        SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked,
        SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN revoke_reason = 'logout' THEN 1 ELSE 0 END) AS logout_reason,
        MAX(revoked_at) AS last_revoked_at
        FROM auth_sessions WHERE user_id = (SELECT id FROM users WHERE username = ?)`, [username])
      const r = rows[0] || {}
      return {
        user: username,
        total: Number(r.total || 0),
        revoked: Number(r.revoked || 0),
        active: Number(r.active || 0),
        logoutReason: Number(r.logout_reason || 0),
        lastRevokedAt: r.last_revoked_at || null
      }
    }
    const iosuserSessions = sessionAgg(IOS_TEST_USER.username)
    const iosguardSessions = sessionAgg(IOS_GUARD_USER.username)
    dbSessions = {
      iosuser: iosuserSessions,
      iosguard: iosguardSessions,
      sessionsRevokedRecorded: iosuserSessions.total >= 2 && iosuserSessions.revoked === iosuserSessions.total && iosuserSessions.active === 0 && iosuserSessions.logoutReason >= 1,
      otherAccountUnaffectedBeforeLogout: iosuserSessions.total >= 2
    }
    evidence.dbSessions = dbSessions
    record('ios-auth-sessions-revoked', '服务端 auth_sessions 记录了退出撤销（无活跃会话残留），准备会话与 UI 登录会话均已撤销',
      dbSessions.sessionsRevokedRecorded, JSON.stringify(iosuserSessions))
    record('ios-guard-sessions-revoked', '安全边界复核账号的所有会话均已正确撤销',
      iosguardSessions.total >= 2 && iosguardSessions.active === 0 && iosguardSessions.revoked === iosguardSessions.total, JSON.stringify(iosguardSessions))

    // 13. 汇总事件与日志（脱敏后写入）+ 递归 artifact 敏感信息扫描
    const allEvents = readEvents()
    const sanitizedEvents = sanitizeSensitiveText(JSON.stringify(allEvents, null, 2), [...runtimeSecrets])
    evidence.events = allEvents
    evidence.eventRedaction = sanitizedEvents.redactions
    fs.writeFileSync(path.join(outDir, 'ios-webview-events.json'), sanitizedEvents.text)
    const resultSummary = {
      ok: true,
      kind: 'ios-wkwebview-cookie-acceptance',
      simulator: sim,
      physicalDevice: evidence.physicalDevice,
      runtimeCompatibility: {
        deploymentTarget: runtimeCompatibility.deploymentTarget,
        installedRuntimes: runtimeCompatibility.installedRuntimes,
        ios16RuntimeAvailable: runtimeCompatibility.ios16RuntimeAvailable,
        ios16Verified: runtimeCompatibility.ios16Verified,
        ios16Status: runtimeCompatibility.ios16Status,
        latestRuntime: runtimeCompatibility.latestRuntime
      },
      sourceModes: evidence.sourceModes,
      phases: Object.fromEntries(Object.entries(evidence.phases).map(([k, v]) => [k, { ok: v.ok, pid: v.pid, launchCounter: v.launchCounter, launchId: v.launchId }])),
      replayStatus: evidence.replay ? evidence.replay.status : null,
      dbSessions,
      checks,
      finishedAt: new Date().toISOString()
    }
    fs.writeFileSync(path.join(outDir, 'ios-runtime-compatibility.json'), JSON.stringify(runtimeCompatibility, null, 2))
    evidence.checks = checks
    evidence.requestLifecycle = summarizeRequestLifecycle(serverRequests)
    fs.writeFileSync(path.join(outDir, 'ios-webview-evidence.json'), JSON.stringify(evidence, null, 2))
    fs.writeFileSync(path.join(outDir, 'ios-acceptance-result.json'), JSON.stringify(resultSummary, null, 2))
    const scan = scanArtifactTree(outDir, [...runtimeSecrets])
    evidence.artifactScan = scan
    resultSummary.artifactScan = { ok: scan.ok, filesScanned: scan.filesScanned, hits: scan.hits }
    fs.writeFileSync(path.join(outDir, 'ios-webview-evidence.json'), JSON.stringify(evidence, null, 2))
    fs.writeFileSync(path.join(outDir, 'ios-acceptance-result.json'), JSON.stringify(resultSummary, null, 2))
    if (!scan.ok) {
      throw new Error(`iOS artifact 敏感信息扫描命中（禁止保存原始 JWT/CSRF/Cookie）：${JSON.stringify(scan.hits.slice(0, 5))}`)
    }
    record('ios-artifact-scan', 'artifact 与日志递归敏感信息扫描通过（无原始 JWT/CSRF/Cookie 值）', true, `files=${scan.filesScanned}`)
    // artifactScan 记录更新到最终 result
    resultSummary.checks = checks
    fs.writeFileSync(path.join(outDir, 'ios-acceptance-result.json'), JSON.stringify(resultSummary, null, 2))
    return { ok: true, evidence, result: resultSummary }
  } finally {
    try { terminateApp() } catch { /* ignore */ }
    try { await started.close() } catch { /* ignore */ }
    // 未捕获异常时也尽量落盘已收集证据（脱敏 + 扫描后写入，避免把敏感值带入 artifact）
    try {
      evidence.serverRequests = serverRequests
      evidence.serverSetCookies = serverSetCookies
      // 在 started.close() 之后重新汇总：拆除强制关闭残留半开 socket 触发的 req aborted/close、res close 也会如实记录
      evidence.requestLifecycle = summarizeRequestLifecycle(serverRequests)
      if (evidence.requestLifecycle.unfinishedCount > 0) {
        console.error('[ios-cookie] 未完成服务端请求生命周期摘要（OBS-46-5 诊断，不含 body/Cookie/Token）：' + JSON.stringify(evidence.requestLifecycle))
      }
      if (!evidence.events || evidence.events.length === 0) evidence.events = readEvents()
      evidence.securityBoundary = securityBoundary
      evidence.dbSessions = dbSessions
      evidence.checks = checks
      const safe = sanitizeSensitiveText(JSON.stringify(evidence, null, 2), [...runtimeSecrets])
      fs.writeFileSync(path.join(outDir, 'ios-webview-evidence.json'), safe.text)
    } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 服务端安全边界复核（Node HTTPS，独立测试账号）
// ---------------------------------------------------------------------------

async function runSecurityBoundaryChecks(runtimeSecrets) {
  const result = {
    ok: false,
    summary: {},
    csrfMissing: null,
    csrfInvalid: null,
    crossOriginLogout: null,
    staleSessionTag: null,
    validLogout: null,
    loginOriginChecks: null
  }
  const errors = []
  const expect = (cond, message) => { if (!cond) errors.push(message) }

  const reg = await httpsRequest({
    method: 'POST',
    path: '/api/auth/register',
    body: { username: IOS_GUARD_USER.username, displayName: IOS_GUARD_USER.displayName, password: IOS_GUARD_USER.password, invitationCode: IOS_ACCEPTANCE_INVITE_CODE }
  })
  expect(reg.status === 200 || reg.status === 201, `守卫账号注册失败：${reg.status}`)
  const jarA = absorbCookies({ cookies: {} }, reg.setCookies)
  const csrfA = String(reg.body?.csrfToken || '')
  const tagA = String(reg.body?.sessionTag || '')
  expect(csrfA.length >= 32 && tagA.length > 0, '守卫账号注册响应缺少 csrfToken/sessionTag')
  if (csrfA) runtimeSecrets.add(csrfA)
  for (const v of Object.values(jarA.cookies)) runtimeSecrets.add(String(v))

  // 第二次登录 → 新会话 B（用于验证旧标签退出不误撤销新会话 / 跨账号不受影响）
  const loginB = await httpsRequest({
    method: 'POST',
    path: '/api/auth/login',
    body: { username: IOS_GUARD_USER.username, password: IOS_GUARD_USER.password }
  })
  expect(loginB.status === 200 && loginB.body?.transport === 'cookie', `守卫账号二次登录失败：${loginB.status}`)
  const jarB = absorbCookies({ cookies: {} }, loginB.setCookies)
  const csrfB = String(loginB.body?.csrfToken || '')
  const tagB = String(loginB.body?.sessionTag || '')
  if (csrfB) runtimeSecrets.add(csrfB)
  for (const v of Object.values(jarB.cookies)) runtimeSecrets.add(String(v))

  // 1) CSRF 缺失 → 403
  const noCsrf = await httpsRequest({
    method: 'POST', path: '/api/auth/logout',
    headers: { Cookie: cookieHeaderOf(jarA), 'X-Session-Tag': tagA }
  })
  result.csrfMissing = { status: noCsrf.status, reason: noCsrf.body?.reason || null }
  expect(noCsrf.status === 403 && noCsrf.body?.reason === 'csrf-token-missing', `CSRF 缺失应 403 csrf-token-missing，实际 ${noCsrf.status}/${noCsrf.body?.reason}`)

  // 2) CSRF 错误 → 403
  const badCsrf = await httpsRequest({
    method: 'POST', path: '/api/auth/logout',
    headers: { Cookie: cookieHeaderOf(jarA), 'X-CSRF-Token': 'x'.repeat(48), 'X-Session-Tag': tagA }
  })
  result.csrfInvalid = { status: badCsrf.status, reason: badCsrf.body?.reason || null }
  expect(badCsrf.status === 403 && badCsrf.body?.reason === 'csrf-token-invalid', `CSRF 错误应 403 csrf-token-invalid，实际 ${badCsrf.status}/${badCsrf.body?.reason}`)

  // 3) 跨 Origin 退出 → 403（不撤销、不清 Cookie）
  const evilLogout = await httpsRequest({
    method: 'POST', path: '/api/auth/logout', origin: 'https://evil.example',
    headers: { Cookie: cookieHeaderOf(jarA), 'X-CSRF-Token': csrfA, 'X-Session-Tag': tagA }
  })
  result.crossOriginLogout = { status: evilLogout.status, reason: evilLogout.body?.reason || null, clearedCookies: (evilLogout.setCookies || []).length > 0 }
  expect(evilLogout.status === 403 && evilLogout.body?.reason === 'origin-not-allowed' && (evilLogout.setCookies || []).length === 0,
    `跨 Origin 退出应 403 origin-not-allowed 且不清 Cookie，实际 ${evilLogout.status}/${evilLogout.body?.reason}`)

  // 4) 会话标签不匹配（旧标签退出）→ 不撤销新会话、不清 Cookie；两会话仍有效
  const staleTagLogout = await httpsRequest({
    method: 'POST', path: '/api/auth/logout',
    headers: { Cookie: cookieHeaderOf(jarA), 'X-CSRF-Token': csrfA, 'X-Session-Tag': tagB }
  })
  const aStill = await httpsRequest({ method: 'GET', path: '/api/auth/me', headers: { Cookie: cookieHeaderOf(jarA) } })
  const bStill = await httpsRequest({ method: 'GET', path: '/api/auth/me', headers: { Cookie: cookieHeaderOf(jarB) } })
  result.staleSessionTag = {
    status: staleTagLogout.status,
    body: { success: staleTagLogout.body?.success === true, revoked: staleTagLogout.body?.revoked === true, sessionChanged: staleTagLogout.body?.sessionChanged === true },
    clearedCookies: (staleTagLogout.setCookies || []).length > 0,
    sessionAStillValid: aStill.status === 200,
    sessionBStillValid: bStill.status === 200
  }
  expect(staleTagLogout.status === 200 && staleTagLogout.body?.revoked === false && staleTagLogout.body?.sessionChanged === true && (staleTagLogout.setCookies || []).length === 0 && aStill.status === 200 && bStill.status === 200,
    `会话标签不匹配退出不应撤销会话/清 Cookie，实际 ${JSON.stringify(result.staleSessionTag)}`)

  // 5) 正确退出 A → revoked=true + 清除 Cookie；A 旧 Cookie 401；B 不受影响 200
  const logoutA = await httpsRequest({
    method: 'POST', path: '/api/auth/logout',
    headers: { Cookie: cookieHeaderOf(jarA), 'X-CSRF-Token': csrfA, 'X-Session-Tag': tagA }
  })
  const clearedEval = evaluateSetCookieContract((logoutA.setCookies || []).map(l => redactSetCookieLine(l)), { expectCleared: true })
  const aAfter = await httpsRequest({ method: 'GET', path: '/api/auth/me', headers: { Cookie: cookieHeaderOf(jarA) } })
  const bAfter = await httpsRequest({ method: 'GET', path: '/api/auth/me', headers: { Cookie: cookieHeaderOf(jarB) } })
  result.validLogout = {
    status: logoutA.status,
    revoked: logoutA.body?.revoked === true,
    clearCookiesOk: clearedEval.ok,
    clearCookieErrors: clearedEval.errors,
    oldCookieAfterLogout: aAfter.status,
    otherSessionStillValid: bAfter.status
  }
  expect(logoutA.status === 200 && logoutA.body?.revoked === true && clearedEval.ok && aAfter.status === 401 && bAfter.status === 200,
    `正确退出 A 应撤销并清除且不影响 B，实际 ${JSON.stringify(result.validLogout)}`)

  // 6) 正确退出 B → 200 revoked=true；B 旧 Cookie 401
  const logoutB = await httpsRequest({
    method: 'POST', path: '/api/auth/logout',
    headers: { Cookie: cookieHeaderOf(jarB), 'X-CSRF-Token': csrfB, 'X-Session-Tag': tagB }
  })
  const bAfterLogout = await httpsRequest({ method: 'GET', path: '/api/auth/me', headers: { Cookie: cookieHeaderOf(jarB) } })
  expect(logoutB.status === 200 && logoutB.body?.revoked === true && bAfterLogout.status === 401,
    `正确退出 B 应撤销并 401，实际 ${logoutB.status}/${logoutB.body?.revoked}/${bAfterLogout.status}`)

  // 7) 登录来源校验：缺失 Origin → 403；跨 Origin → 403
  const noOriginLogin = await httpsRequest({
    method: 'POST', path: '/api/auth/login', origin: null,
    body: { username: IOS_GUARD_USER.username, password: IOS_GUARD_USER.password }
  })
  const evilLogin = await httpsRequest({
    method: 'POST', path: '/api/auth/login', origin: 'https://evil.example',
    body: { username: IOS_GUARD_USER.username, password: IOS_GUARD_USER.password }
  })
  result.loginOriginChecks = {
    missingOrigin: { status: noOriginLogin.status, reason: noOriginLogin.body?.reason || null },
    crossOrigin: { status: evilLogin.status, reason: evilLogin.body?.reason || null }
  }
  expect(noOriginLogin.status === 403 && evilLogin.status === 403, `登录来源校验应拒绝缺失/跨 Origin，实际 ${noOriginLogin.status}/${evilLogin.status}`)

  result.errors = errors
  result.ok = errors.length === 0
  result.summary = {
    csrfMissing: result.csrfMissing,
    csrfInvalid: result.csrfInvalid,
    crossOriginLogout: result.crossOriginLogout,
    staleSessionTagRejected: result.staleSessionTag ? result.staleSessionTag.body.sessionChanged && result.staleSessionTag.sessionBStillValid : false,
    validLogoutRevoked: result.validLogout ? result.validLogout.revoked && result.validLogout.oldCookieAfterLogout === 401 && result.validLogout.otherSessionStillValid === 200 : false,
    loginOriginChecks: result.loginOriginChecks
  }
  return result
}

function redactJsonForLog(obj) {
  if (!obj) return String(obj)
  try {
    const copy = JSON.parse(JSON.stringify(obj))
    for (const key of Object.keys(copy)) {
      if (/token|csrf|cookie|password/i.test(key)) copy[key] = '[REDACTED]'
    }
    return JSON.stringify(copy).slice(0, 400)
  } catch { return '[unserializable]' }
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs()
  if (args.help) {
    console.log(`用法：
  node scripts/ios-cookie-acceptance.mjs --build-only [--out-dir <dir>] [--tls-cert-dir <dir>]
  node scripts/ios-cookie-acceptance.mjs --run [--out-dir <dir>] [--tls-cert-dir <dir>] [--device <name>]
说明：
  --build-only  仅构建验收 App / 普通 Debug / Release 并扫描桥标记边界（需 macOS + Xcode + Node >= 24）
  --run         构建（如未构建）并在 iOS Simulator 执行完整 Cookie 生命周期验收（需 macOS + Xcode）`)
    return 0
  }
  if (args.buildOnly) {
    const evidence = await buildIosApps(args)
    console.log('IOS_BUILD_BOUNDARY_RESULT=' + JSON.stringify({
      ok: evidence.ok,
      acceptanceMarkers: evidence.builds.acceptance.scan.hits.map(h => h.marker),
      controlDebugClean: evidence.builds.controlDebug.scan.ok,
      controlReleaseClean: evidence.builds.controlRelease.scan.ok,
      productionCapConfigRestored: evidence.productionCapConfigRestored
    }))
    return evidence.ok ? 0 : 1
  }
  const { evidence, result } = await runIosAcceptance(args)
  console.log('IOS_ACCEPTANCE_RESULT=' + JSON.stringify({
    ok: result.ok,
    simulator: result.simulator,
    physicalDeviceVerified: false,
    runtimeCompatibility: result.runtimeCompatibility,
    sourceModes: result.sourceModes,
    replayStatus: result.replayStatus,
    dbSessions: result.dbSessions,
    artifactScan: result.artifactScan,
    checks: result.checks.map(c => `${c.id}:${c.status}`)
  }))
  console.log(`[ios-cookie] 证据已写入：${path.join(args.outDir, 'ios-webview-evidence.json')}`)
  return result.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().then(code => {
    process.exitCode = typeof code === 'number' ? code : 0
    const guard = setTimeout(() => {
      process.exit(process.exitCode || 0)
    }, 3000)
    guard.unref()
  }).catch(err => {
    console.error(`[ios-cookie] 执行失败：${err && err.stack ? sanitizeSensitiveText(err.stack).text : err}`)
    process.exit(1)
  })
}
