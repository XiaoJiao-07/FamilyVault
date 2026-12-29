#!/usr/bin/env node
/**
 * FamilyVault 隔离 Staging 生命周期脚本
 *
 * 设计目标：
 * - 每次都在系统临时目录下创建唯一 root（前缀 familyvault-staging-），拥有独立的
 *   SQLite 数据库、uploads、media-archive、JWT_SECRET、MEDIA_SECRET 与管理员/邀请码；
 * - 启动前强制校验所有路径都位于本次 staging root 内，且不指向仓库/生产数据目录；
 * - 支持 init / start / health / stop / status / clean；
 * - clean 只允许删除带本次创建标记、位于系统临时目录且 basename 前缀匹配的目录，
 *   不使用通配符/模糊路径删除；删除前先停止该目录记录的进程。
 *
 * 用法：
 *   OUT=$(node scripts/staging.mjs init)
 *   ROOT=$(printf '%s\n' "$OUT" | sed -n 's/^STAGING_ROOT=//p')
 *   node scripts/staging.mjs start --root "$ROOT"
 *   node scripts/staging.mjs health --root "$ROOT"
 *   node scripts/staging.mjs stop --root "$ROOT"
 *   node scripts/staging.mjs clean --root "$ROOT"
 *
 * 也可用环境变量 STAGING_ROOT 替代 --root。脚本不会读取仓库根目录或 server/.env 的密钥，
 * 子进程环境由 staging state 显式注入，避免误连生产密钥/数据库。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export const REPO_ROOT = path.resolve(__dirname, '..')
export const STAGING_PREFIX = 'familyvault-staging-'
export const MARKER_NAME = '.familyvault-staging-root.json'
export const STATE_NAME = '.staging-state.json'
const MARKER_KIND = 'familyvault-staging-root'
const STAGING_ENV_TOKEN = 'FAMILYVAULT_STAGING_INSTANCE_TOKEN'
const STAGING_ENV_RELEASE = 'FAMILYVAULT_STAGING_RELEASE_ID'
const STAGING_ENV_ROOT = 'FAMILYVAULT_STAGING_ROOT'
const STAGING_IDENTITY_PATH = '/api/staging/identity'

function normalizeForCompare(p) {
  const s = path.resolve(p)
  return process.platform === 'win32' ? s.toLowerCase() : s
}

function isInsideOrEqual(child, parent) {
  const c = normalizeForCompare(child)
  const p = normalizeForCompare(parent)
  const rel = path.relative(p, c)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

/** 解析路径（尽可能穿过已存在祖先做 realpath，避免符号链接绕过） */
export function canonicalizePath(target) {
  const abs = path.resolve(String(target))
  const tail = []
  let cur = abs
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    tail.unshift(path.basename(cur))
    cur = parent
  }
  let real = cur
  try { real = fs.realpathSync(cur) } catch { /* 保留解析结果 */ }
  return path.join(real, ...tail)
}

export function productionDataRoots() {
  const candidates = [
    path.join(REPO_ROOT, 'data'),
    '/app/data'
  ]
  for (const key of ['PRODUCTION_DATA_DIR', 'PRODUCTION_DATABASE_PATH', 'PRODUCTION_UPLOAD_DIR', 'PRODUCTION_MEDIA_BACKUP_DIR']) {
    const value = String(process.env[key] || '').trim()
    if (!value) continue
    candidates.push(key === 'PRODUCTION_DATA_DIR' ? value : path.dirname(value))
  }
  for (const key of ['DATABASE_PATH', 'UPLOAD_DIR', 'MEDIA_BACKUP_DIR']) {
    const value = String(process.env[key] || '').trim()
    if (!value) continue
    candidates.push(key === 'DATABASE_PATH' ? path.dirname(value) : value)
  }
  const out = []
  for (const candidate of candidates) {
    const canon = canonicalizePath(candidate)
    if (!out.some(item => normalizeForCompare(item) === normalizeForCompare(canon))) out.push(canon)
  }
  return out
}

export function assertNotProductionPath(candidate, label = 'path') {
  const canon = canonicalizePath(candidate)
  for (const prod of productionDataRoots()) {
    if (isInsideOrEqual(canon, prod)) {
      throw new Error(`${label} 指向仓库/生产数据目录（${prod}），拒绝 Staging 操作: ${candidate}`)
    }
  }
  return canon
}

function assertSafeTempRoot(root, { requireExists = true } = {}) {
  if (!root || typeof root !== 'string') throw new Error('缺少 staging root 路径')
  if (/[*?[\]{}]/.test(root)) throw new Error(`staging root 不得包含通配符/模糊路径: ${root}`)
  const abs = path.resolve(root)
  if (abs === path.parse(abs).root) throw new Error('拒绝把文件系统根目录作为 staging root')
  assertNotProductionPath(abs, 'staging root')
  if (requireExists) {
    let lst
    try { lst = fs.lstatSync(abs) } catch {
      throw new Error(`staging root 不存在: ${abs}`)
    }
    if (lst.isSymbolicLink()) throw new Error(`staging root 不得是符号链接: ${abs}`)
    if (!lst.isDirectory()) throw new Error(`staging root 不是目录: ${abs}`)
  }
  const tmpRoot = fs.realpathSync(os.tmpdir())
  const canon = fs.existsSync(abs) ? fs.realpathSync(abs) : canonicalizePath(abs)
  if (!isInsideOrEqual(canon, tmpRoot) || normalizeForCompare(canon) === normalizeForCompare(tmpRoot)) {
    throw new Error(`staging root 必须位于系统临时目录内: ${canon}`)
  }
  if (!path.basename(canon).startsWith(STAGING_PREFIX)) {
    throw new Error(`staging root 目录名前缀必须为 ${STAGING_PREFIX}: ${path.basename(canon)}`)
  }
  if (isInsideOrEqual(canon, REPO_ROOT) || isInsideOrEqual(REPO_ROOT, canon)) {
    throw new Error('staging root 不得与仓库目录重叠或包含仓库目录')
  }
  return canon
}

function writePrivateJson(filePath, value) {
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch { /* 平台不支持时忽略 */ }
  fs.renameSync(tmp, filePath)
  try { fs.chmodSync(filePath, 0o600) } catch { /* 平台不支持时忽略 */ }
}

function expectedPaths(root) {
  return {
    database: path.join(root, 'data', 'database.sqlite'),
    uploads: path.join(root, 'data', 'uploads'),
    mediaArchive: path.join(root, 'data', 'media-archive')
  }
}

export function loadStagingState(root) {
  const canon = assertSafeTempRoot(root)
  const markerPath = path.join(canon, MARKER_NAME)
  const statePath = path.join(canon, STATE_NAME)
  if (!fs.existsSync(markerPath)) throw new Error(`staging root 缺少创建标记 ${MARKER_NAME}，拒绝操作: ${canon}`)
  if (!fs.existsSync(statePath)) throw new Error(`staging root 缺少状态文件 ${STATE_NAME}: ${canon}`)
  let marker
  let state
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  } catch (error) {
    throw new Error(`staging 状态文件损坏: ${error.message}`)
  }
  if (marker?.marker !== MARKER_KIND || !marker?.token) throw new Error('staging 标记无效，拒绝操作')
  if (state?.token !== marker.token) throw new Error('staging 状态 token 与创建标记不匹配，拒绝操作')
  if (normalizeForCompare(state.root || '') !== normalizeForCompare(canon)) {
    throw new Error('staging 状态 root 与当前路径不一致，拒绝操作')
  }
  const expected = expectedPaths(canon)
  for (const key of ['database', 'uploads', 'mediaArchive']) {
    const actual = path.resolve(String(state.paths?.[key] || ''))
    if (normalizeForCompare(actual) !== normalizeForCompare(expected[key])) {
      throw new Error(`staging ${key} 路径必须位于本次 staging root 内: ${actual}`)
    }
    if (!isInsideOrEqual(actual, canon)) throw new Error(`staging ${key} 路径越界: ${actual}`)
    assertNotProductionPath(actual, `staging ${key}`)
  }
  const { jwt, media } = state.secrets || {}
  if (typeof jwt !== 'string' || typeof media !== 'string' || jwt.length < 32 || media.length < 32) {
    throw new Error('staging 密钥状态无效')
  }
  if (jwt === media) throw new Error('staging JWT_SECRET 与 MEDIA_SECRET 不得相同')
  if (normalizeForCompare(String(state.logFile || '')) !== normalizeForCompare(path.join(canon, 'logs', 'server.log'))) {
    throw new Error('staging 日志路径必须位于本次 staging root 内')
  }
  return { root: canon, marker, state, markerPath, statePath }
}

/** 创建全新的隔离 staging root，返回 state 与路径信息（不启动服务） */
export function initStaging(options = {}) {
  let root
  if (options.root) {
    const requested = path.resolve(options.root)
    if (fs.existsSync(requested)) throw new Error(`指定 staging root 已存在，拒绝复用/覆盖: ${requested}`)
    if (!path.basename(requested).startsWith(STAGING_PREFIX)) {
      throw new Error(`staging root 目录名前缀必须为 ${STAGING_PREFIX}`)
    }
    const parent = path.dirname(requested)
    const tmpRoot = fs.realpathSync(os.tmpdir())
    const canonParent = canonicalizePath(parent)
    if (!isInsideOrEqual(canonParent, tmpRoot)) throw new Error('staging root 必须创建在系统临时目录内')
    assertNotProductionPath(requested, 'staging root')
    fs.mkdirSync(requested, { recursive: false, mode: 0o700 })
    root = requested
  } else {
    const tmpRoot = fs.realpathSync(os.tmpdir())
    root = fs.mkdtempSync(path.join(tmpRoot, STAGING_PREFIX))
  }
  try { fs.chmodSync(root, 0o700) } catch { /* Windows 忽略 */ }
  root = assertSafeTempRoot(root)
  const paths = expectedPaths(root)
  for (const dir of [path.dirname(paths.database), paths.uploads, paths.mediaArchive, path.join(root, 'logs'), path.join(root, 'releases'), path.join(root, 'snapshots')]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  let jwt = crypto.randomBytes(32).toString('hex')
  let media = crypto.randomBytes(32).toString('hex')
  while (media === jwt) media = crypto.randomBytes(32).toString('hex')
  const token = crypto.randomBytes(24).toString('hex')
  const marker = {
    marker: MARKER_KIND,
    version: 1,
    token,
    createdAt: new Date().toISOString()
  }
  writePrivateJson(path.join(root, MARKER_NAME), marker)
  const state = {
    schemaVersion: 1,
    kind: MARKER_KIND,
    token,
    root,
    createdAt: marker.createdAt,
    updatedAt: marker.createdAt,
    paths,
    secrets: { jwt, media },
    admin: {
      username: 'staging_admin',
      password: `Stg-${crypto.randomBytes(18).toString('base64url')}`
    },
    inviteCode: `STG${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
    activeRelease: null,
    releases: [],
    port: null,
    pid: null,
    // 当前运行实例的可验证身份（PID + 唯一 token + release 入口 + Node 可执行文件 + 启动时间标记）
    processIdentity: null,
    logFile: path.join(root, 'logs', 'server.log')
  }
  writePrivateJson(path.join(root, STATE_NAME), state)
  return { root, state }
}

function saveState(root, state) {
  assertSafeTempRoot(root)
  state.updatedAt = new Date().toISOString()
  writePrivateJson(path.join(root, STATE_NAME), state)
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return false
  fs.cpSync(src, dest, { recursive: true })
  return true
}

/** 从当前仓库复制出一份独立 release 目录（只复制服务端源码/必要产物，依赖通过受控链接解析） */
export function prepareRelease(root, options = {}) {
  const { state } = loadStagingState(root)
  const label = String(options.label || 'release').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 40)
  const releaseId = `${label}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  const releaseDir = path.join(root, 'releases', releaseId)
  const serverSrc = path.join(REPO_ROOT, 'server', 'src')
  if (!fs.existsSync(path.join(serverSrc, 'app.js'))) throw new Error('未找到 server/src/app.js，无法准备 staging release')
  fs.mkdirSync(path.join(releaseDir, 'server'), { recursive: true, mode: 0o700 })
  copyDir(serverSrc, path.join(releaseDir, 'server', 'src'))
  fs.copyFileSync(path.join(REPO_ROOT, 'server', 'package.json'), path.join(releaseDir, 'server', 'package.json'))
  const clientDist = path.join(REPO_ROOT, 'client', 'dist')
  let hasClientDist = false
  if (fs.existsSync(path.join(clientDist, 'index.html'))) {
    hasClientDist = copyDir(clientDist, path.join(releaseDir, 'client', 'dist'))
  }
  // 第三十六阶段：release 同步携带 client/index.html，供 CSP 校验内联 polyfill hash（尚未构建前端时亦可用）
  const clientSourceIndex = path.join(REPO_ROOT, 'client', 'index.html')
  if (fs.existsSync(clientSourceIndex)) {
    fs.mkdirSync(path.join(releaseDir, 'client'), { recursive: true })
    fs.copyFileSync(clientSourceIndex, path.join(releaseDir, 'client', 'index.html'))
  }
  const nodeModules = path.join(REPO_ROOT, 'node_modules')
  if (!fs.existsSync(nodeModules)) throw new Error('未找到 node_modules，请先执行 npm ci')
  fs.symlinkSync(nodeModules, path.join(releaseDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  const entry = path.join(releaseDir, 'server', 'src', 'app.js')
  if (!fs.existsSync(entry)) throw new Error('release entry 创建失败')
  const release = {
    id: releaseId,
    label,
    dir: releaseDir,
    entry,
    createdAt: new Date().toISOString(),
    hasClientDist
  }
  writePrivateJson(path.join(releaseDir, '.release.json'), release)
  state.releases = [...(state.releases || []), release]
  state.activeRelease = releaseId
  saveState(root, state)
  return release
}

function activeReleaseOf(state) {
  const active = (state.releases || []).find(r => r.id === state.activeRelease)
  if (!active) throw new Error(`staging activeRelease 不存在: ${state.activeRelease}`)
  if (!fs.existsSync(active.entry)) throw new Error(`release entry 不存在: ${active.entry}`)
  return active
}

/** 切换当前活动 release（用于升级/回滚演练；要求 release 由本 staging root 创建） */
export function activateRelease(root, releaseId) {
  const { root: canon, state } = loadStagingState(root)
  const release = (state.releases || []).find(r => r.id === releaseId)
  if (!release) throw new Error(`staging release 不存在: ${releaseId}`)
  if (!isInsideOrEqual(release.dir, canon)) throw new Error('staging release 目录越界')
  if (!fs.existsSync(release.entry)) throw new Error(`release entry 不存在: ${release.entry}`)
  state.activeRelease = releaseId
  saveState(canon, state)
  return release
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function clearProcessIdentity(state) {
  state.pid = null
  state.processIdentity = null
}

function basenameLower(p) {
  return path.basename(String(p || '')).toLowerCase()
}

/**
 * 读取 PID 的操作系统级进程信息（best-effort，仅只读）：
 * - Linux：/proc/<pid>/exe、cmdline、stat（启动时间字段）、可由调用方读取 environ；
 * - Windows：PowerShell CIM（Win32_Process）查询可执行文件路径、完整命令行与创建时间（启动标记）；
 * - macOS：ps 查询可执行文件路径、参数与启动时间。
 * 无法获取时返回 available:false，由调用方 fail-closed 拒绝发送信号。
 */
function readOsProcessInfo(pid) {
  if (process.platform === 'linux') {
    const procDir = `/proc/${pid}`
    try {
      if (!fs.existsSync(procDir)) return { available: true, exists: false, platform: 'linux' }
      const executablePath = fs.readlinkSync(path.join(procDir, 'exe'))
      const rawArgs = fs.readFileSync(path.join(procDir, 'cmdline'), 'utf8')
      const argv = rawArgs.split('\0')
      if (argv.length && argv[argv.length - 1] === '') argv.pop()
      const stat = fs.readFileSync(path.join(procDir, 'stat'), 'utf8')
      const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const startMarker = tail[19] && /^\d+$/.test(tail[19]) ? tail[19] : null
      return { available: true, exists: true, platform: 'linux', executablePath, argv, startMarker }
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ESRCH') {
        return { available: true, exists: false, platform: 'linux' }
      }
      return { available: false, reason: `无法读取 /proc/${pid}: ${error?.message || error}` }
    }
  }
  if (process.platform === 'win32') {
    // 第三十四/四十六阶段（P3-5）：优先使用 CIM（Win32_Process）读取可执行文件路径、完整命令行与创建时间，
    // 使 Windows 也具备与 Linux/macOS 对等的“入口参数 + 启动时刻”进程身份证据；CIM 不可用时 fail-closed。
    const psScript = [
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}'`,
      'if ($null -eq $p) { Write-Output "null" } else {',
      '  $c = ""',
      '  if ($p.CreationDate) { $c = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds().ToString() }',
      '  [pscustomobject]@{ ProcessId = [int]$p.ProcessId; ExecutablePath = [string]$p.ExecutablePath; CommandLine = [string]$p.CommandLine; CreationDateMs = $c } | ConvertTo-Json -Compress',
      '}'
    ].join('\n')
    try {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
        encoding: 'utf8',
        timeout: 12000,
        windowsHide: true
      })
      if (result.error) return { available: false, reason: `PowerShell CIM 查询不可用: ${result.error.message}` }
      const raw = String(result.stdout || '').trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop() || ''
      if (result.status !== 0 || !raw) {
        return { available: false, reason: `PowerShell CIM 查询失败（exit=${result.status}）: ${String(result.stderr || '').slice(0, 300)}` }
      }
      if (raw === 'null') return { available: true, exists: false, platform: 'win32' }
      const info = JSON.parse(raw)
      if (!info || Number(info.ProcessId) !== Number(pid)) return { available: true, exists: false, platform: 'win32' }
      const executablePath = String(info.ExecutablePath || '')
      const startMarker = /^\d+$/.test(String(info.CreationDateMs || '')) ? String(info.CreationDateMs) : null
      return {
        available: true,
        exists: true,
        platform: 'win32',
        executableName: basenameLower(executablePath),
        executablePath: executablePath || null,
        argv: null,
        argvText: String(info.CommandLine || ''),
        startMarker
      }
    } catch (error) {
      return { available: false, reason: `Windows 进程身份探测失败: ${error?.message || error}` }
    }
  }
  if (process.platform === 'darwin') {
    try {
      const result = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'comm=', '-o', 'args=', '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 4000
      })
      const text = String(result.stdout || '').trim()
      if (!text) return { available: true, exists: false, platform: 'darwin' }
      const firstLine = text.split(/\r?\n/)[0]
      const parts = firstLine.trim().split(/\s+/)
      const executablePath = parts[0]
      const startMarker = parts.slice(-5).join(' ')
      return { available: true, exists: true, platform: 'darwin', executablePath, argvText: firstLine, startMarker }
    } catch (error) {
      return { available: false, reason: `ps 查询失败: ${error?.message || error}` }
    }
  }
  return { available: false, reason: `当前平台 ${process.platform} 不支持进程身份探测` }
}

function probeIsNode(probe, identity) {
  const expected = canonicalizePath(identity.nodeExecutable)
  const expectedBase = basenameLower(expected)
  if (!/^node(\.exe)?$/i.test(expectedBase)) return false
  if (probe.platform === 'win32') {
    const actualPath = probe.executablePath ? canonicalizePath(probe.executablePath) : null
    if (actualPath) return normalizeForCompare(actualPath) === normalizeForCompare(expected)
    return basenameLower(probe.executableName) === expectedBase
  }
  if (!probe.executablePath) return false
  const actual = canonicalizePath(probe.executablePath)
  if (normalizeForCompare(actual) === normalizeForCompare(expected)) return true
  return /^node(\.exe)?$/i.test(basenameLower(actual)) && basenameLower(actual) === expectedBase
}

function normalizePathTextForMatch(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
}

/** 命令行文本中是否以独立参数（引号/空白边界）出现指定路径（大小写不敏感、统一分隔符）；避免子串误匹配 */
function commandLineMentionsPath(commandLine, expectedPath) {
  const text = normalizePathTextForMatch(commandLine)
  const target = normalizePathTextForMatch(expectedPath)
  if (!target) return false
  let from = 0
  while (from <= text.length) {
    const idx = text.indexOf(target, from)
    if (idx < 0) return false
    const before = idx === 0 ? '' : text[idx - 1]
    const after = text[idx + target.length]
    const boundary = c => c === undefined || c === '' || c === ' ' || c === '"' || c === "'" || c === '\t'
    if (boundary(before) && boundary(after)) return true
    from = idx + 1
  }
  return false
}

async function fetchStagingIdentity(port, nonce, timeoutMs = 1500) {
  if (!Number.isInteger(port) || port <= 0) return { ok: false, reason: '端口未记录或无效' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}${STAGING_IDENTITY_PATH}?nonce=${encodeURIComponent(nonce)}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' }
    })
    if (!res.ok) return { ok: false, reason: `身份端点 HTTP ${res.status}` }
    const json = await res.json()
    return { ok: true, json }
  } catch (error) {
    const causeInfo = error?.cause && (error.cause.code || error.cause.message)
    return { ok: false, reason: `${error?.message || String(error)}${causeInfo ? ` (${causeInfo})` : ''}` }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 校验 PID 对应的进程确实是当前 staging 实例：
 * 1. PID 不存在 -> status=dead（可由调用方安全清理状态，不发送信号）；
 * 2. 状态中的 processIdentity（PID、唯一实例 token、releaseId、入口、Node 路径）完整且与当前 active release 一致；
 * 3. OS 探测：进程存在且是 Node.js、命令行入口指向当前 release、启动时间标记未变化（Linux/macOS）；
 * 4. 进程通过本机回环身份端点返回 HMAC(实例 token, [nonce,pid,entry,execPath,releaseId,root]) 证明其持有本次实例 token；
 *    响应中的 pid/entry/execPath/releaseId/root 必须与记录及当前 staging root 完全一致。
 * 任一环节不可用或不匹配均返回 verified:false，调用方必须拒绝发送任何信号（fail-closed）。
 */
export async function verifyStagingProcess(root, options = {}) {
  // 仅对纯传输层“身份端点不可达”（瞬时 ECONNRESET/超时/连接未就绪）做有界重试：
  // 默认总窗口 4000ms（可用 options.identityRetryWindowMs 调整，0 表示单次不等待），每次重新执行全部 OS 身份校验并更换 nonce。
  // token-mismatch / pid-reused / entry-mismatch / identity-invalid 等任何身份不符仍立即返回，绝不重试放行。
  const windowMs = Number.isFinite(Number(options.identityRetryWindowMs)) ? Math.max(0, Number(options.identityRetryWindowMs)) : 4000
  const deadline = Date.now() + windowMs
  for (;;) {
    const remaining = deadline - Date.now()
    const attemptOpts = remaining > 0
      ? { ...options, _attemptTimeoutMs: Math.max(200, Math.min(Number(options.identityTimeoutMs) || 1500, remaining)) }
      : options
    const result = await verifyStagingProcessOnce(root, attemptOpts)
    if (result.status !== 'identity-unreachable' || result.alive !== true) return result
    if (Date.now() >= deadline) return result
    await delay(Math.min(150, Math.max(10, deadline - Date.now())))
  }
}

async function verifyStagingProcessOnce(root, options = {}) {
  const loaded = loadStagingState(root)
  const { root: canon, state } = loaded
  const pid = state.pid
  if (!Number.isInteger(pid) || pid <= 0) {
    return { verified: false, alive: false, status: 'no-pid', reason: '未记录 staging PID' }
  }
  if (!isPidAlive(pid)) {
    return { verified: false, alive: false, status: 'dead', reason: `PID ${pid} 不存在` }
  }
  const identity = state.processIdentity
  if (!identity || typeof identity !== 'object' || identity.pid !== pid ||
      typeof identity.token !== 'string' || identity.token.length < 16 ||
      typeof identity.releaseId !== 'string' || typeof identity.entry !== 'string' ||
      typeof identity.nodeExecutable !== 'string') {
    return { verified: false, alive: true, status: 'identity-missing', reason: '进程身份记录缺失或损坏' }
  }
  const active = (state.releases || []).find(r => r.id === state.activeRelease)
  if (!active || identity.releaseId !== state.activeRelease) {
    return { verified: false, alive: true, status: 'release-mismatch', reason: '进程身份 release 与当前 active release 不一致' }
  }
  const expectedEntry = canonicalizePath(active.entry)
  const recordedEntry = canonicalizePath(identity.entry)
  if (normalizeForCompare(recordedEntry) !== normalizeForCompare(expectedEntry)) {
    return { verified: false, alive: true, status: 'entry-mismatch', reason: '记录的进程入口与当前 release 不一致' }
  }
  const probe = readOsProcessInfo(pid)
  if (!probe.available) {
    return { verified: false, alive: true, status: 'os-probe-unavailable', reason: probe.reason }
  }
  if (probe.exists === false) {
    return { verified: false, alive: false, status: 'dead', reason: `PID ${pid} 在验证期间已不存在` }
  }
  if (!probeIsNode(probe, identity)) {
    return { verified: false, alive: true, status: 'not-node', reason: `PID ${pid} 不是预期的 Node.js 进程` }
  }
  if (identity.osStartMarker && probe.startMarker && String(identity.osStartMarker) !== String(probe.startMarker)) {
    return { verified: false, alive: true, status: 'pid-reused', reason: `PID ${pid} 启动时间与记录不一致（疑似 PID 被复用）` }
  }
  if (probe.platform === 'linux') {
    const argvEntry = Array.isArray(probe.argv) ? probe.argv[1] : null
    if (!argvEntry || normalizeForCompare(canonicalizePath(argvEntry)) !== normalizeForCompare(expectedEntry)) {
      return { verified: false, alive: true, status: 'entry-mismatch', reason: `PID ${pid} 命令行入口不是当前 staging release` }
    }
    try {
      const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8')
      const tokenEntry = envRaw.split('\0').find(item => item.startsWith(`${STAGING_ENV_TOKEN}=`))
      const actualToken = tokenEntry ? tokenEntry.slice(STAGING_ENV_TOKEN.length + 1) : ''
      if (!actualToken || actualToken !== identity.token) {
        return { verified: false, alive: true, status: 'token-mismatch', reason: `PID ${pid} 环境中的 staging 实例令牌不匹配` }
      }
    } catch (error) {
      return { verified: false, alive: true, status: 'os-probe-unavailable', reason: `无法读取 PID ${pid} 环境变量: ${error?.message || error}` }
    }
  } else if (probe.platform === 'darwin') {
    if (!probe.argvText || !commandLineMentionsPath(probe.argvText, expectedEntry)) {
      return { verified: false, alive: true, status: 'entry-mismatch', reason: `PID ${pid} 参数未指向当前 staging release` }
    }
  } else if (probe.platform === 'win32') {
    if (!probe.argvText || !commandLineMentionsPath(probe.argvText, expectedEntry)) {
      return { verified: false, alive: true, status: 'entry-mismatch', reason: `PID ${pid} 命令行未指向当前 staging release` }
    }
    if (!identity.osStartMarker || !probe.startMarker) {
      return { verified: false, alive: true, status: 'os-probe-unavailable', reason: `PID ${pid} 缺少进程创建时间标记，无法证明未发生 PID 复用` }
    }
    if (String(identity.osStartMarker) !== String(probe.startMarker)) {
      return { verified: false, alive: true, status: 'pid-reused', reason: `PID ${pid} 创建时间与记录不一致（疑似 PID 被复用）` }
    }
  }
  const nonce = crypto.randomBytes(16).toString('hex')
  const identityResponse = await fetchStagingIdentity(state.port, nonce, Number(options._attemptTimeoutMs) || Number(options.identityTimeoutMs) || 1500)
  if (!identityResponse.ok) {
    return { verified: false, alive: true, status: 'identity-unreachable', reason: `实例身份端点不可用: ${identityResponse.reason}` }
  }
  const payload = identityResponse.json || {}
  if (payload.service !== 'familyvault-staging' || payload.nonce !== nonce) {
    return { verified: false, alive: true, status: 'identity-invalid', reason: '实例身份端点响应格式/随机数不匹配' }
  }
  const expectedProof = crypto.createHmac('sha256', identity.token)
    .update(JSON.stringify([nonce, payload.pid, payload.entry, payload.execPath, payload.releaseId, payload.root]))
    .digest()
  let actualProof
  try { actualProof = Buffer.from(String(payload.proof || ''), 'hex') } catch { actualProof = Buffer.alloc(0) }
  if (actualProof.length !== expectedProof.length || !crypto.timingSafeEqual(actualProof, expectedProof)) {
    return { verified: false, alive: true, status: 'token-mismatch', reason: '实例身份 HMAC 验证失败（token 不匹配）' }
  }
  if (payload.pid !== pid) {
    return { verified: false, alive: true, status: 'pid-mismatch', reason: `身份端点 PID ${payload.pid} 与记录 PID ${pid} 不一致` }
  }
  if (payload.releaseId !== identity.releaseId) {
    return { verified: false, alive: true, status: 'release-mismatch', reason: '身份端点 release 与记录不一致' }
  }
  if (normalizeForCompare(canonicalizePath(String(payload.entry || ''))) !== normalizeForCompare(expectedEntry)) {
    return { verified: false, alive: true, status: 'entry-mismatch', reason: '身份端点入口与当前 release 不一致' }
  }
  if (normalizeForCompare(canonicalizePath(String(payload.execPath || ''))) !== normalizeForCompare(canonicalizePath(identity.nodeExecutable))) {
    return { verified: false, alive: true, status: 'not-node', reason: '身份端点 node 可执行文件与记录不一致' }
  }
  if (normalizeForCompare(canonicalizePath(String(payload.root || ''))) !== normalizeForCompare(canon)) {
    return { verified: false, alive: true, status: 'root-mismatch', reason: '身份端点 root 与当前 staging root 不一致' }
  }
  return { verified: true, alive: true, status: 'verified', pid, reason: 'ok' }
}

function buildStagingEnv(state, release, identity) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('FAMILYVAULT_STAGING_')) delete env[key]
  }
  const overrideKeys = [
    'NODE_ENV', 'PORT', 'DATABASE_PATH', 'UPLOAD_DIR', 'MEDIA_BACKUP_DIR',
    'JWT_SECRET', 'MEDIA_SECRET', 'ADMIN_USERNAME', 'ADMIN_PASSWORD',
    'INITIAL_INVITATION_CODE', 'PUBLIC_BASE_URL', 'SHARE_CODE'
  ]
  for (const key of overrideKeys) delete env[key]
  Object.assign(env, {
    NODE_ENV: 'production',
    PORT: String(state.port),
    DATABASE_PATH: state.paths.database,
    UPLOAD_DIR: state.paths.uploads,
    MEDIA_BACKUP_DIR: state.paths.mediaArchive,
    JWT_SECRET: state.secrets.jwt,
    MEDIA_SECRET: state.secrets.media,
    ADMIN_USERNAME: state.admin.username,
    ADMIN_PASSWORD: state.admin.password,
    INITIAL_INVITATION_CODE: state.inviteCode,
    [STAGING_ENV_TOKEN]: identity.token,
    [STAGING_ENV_RELEASE]: release.id,
    [STAGING_ENV_ROOT]: state.root
  })
  return env
}

async function fetchHealth(port, timeoutMs = 2000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal })
    if (!res.ok) return { ok: false, status: res.status }
    const json = await res.json()
    return { ok: json?.status === 'ok', status: res.status, json }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
  } finally {
    clearTimeout(timer)
  }
}

function logTail(file, lines = 20) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    return text.trimEnd().split(/\r?\n/).slice(-lines).join('\n')
  } catch {
    return ''
  }
}

/** 启动 staging 服务（守护进程，日志写入 root/logs/server.log），并记录可验证的进程身份 */
export async function startStaging(root, options = {}) {
  const loaded = loadStagingState(root)
  const { root: canon, state } = loaded
  if (state.pid) {
    const existing = await verifyStagingProcess(canon, options)
    if (existing.status === 'dead') {
      clearProcessIdentity(state)
      saveState(canon, state)
    } else if (!existing.verified) {
      throw new Error(
        `拒绝启动：已记录的 PID ${state.pid} 仍存活但无法验证为当前 staging 实例` +
        `（${existing.status}: ${existing.reason}）；不会覆盖现有状态或向其发送信号`
      )
    } else {
      const health = await fetchHealth(state.port)
      if (health.ok) {
        return { root: canon, port: state.port, pid: state.pid, url: `http://127.0.0.1:${state.port}`, releaseId: state.activeRelease, alreadyRunning: true, logFile: state.logFile }
      }
      throw new Error(`staging 记录的进程 ${state.pid} 仍存活但健康检查失败；请先 stop 后重试`)
    }
  }
  let release
  if (!state.activeRelease) {
    release = prepareRelease(canon, { label: 'initial' })
    Object.assign(state, loadStagingState(canon).state)
  } else {
    release = activeReleaseOf(state)
  }
  if (!isInsideOrEqual(release.dir, canon) || !isInsideOrEqual(release.entry, canon)) {
    throw new Error('staging release 路径越界，拒绝启动')
  }
  for (const dir of [path.dirname(state.paths.database), state.paths.uploads, state.paths.mediaArchive, path.dirname(state.logFile)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const port = await findFreePort()
  state.port = port
  const processIdentity = {
    pid: 0,
    token: crypto.randomBytes(24).toString('hex'),
    releaseId: release.id,
    entry: canonicalizePath(release.entry),
    nodeExecutable: canonicalizePath(process.execPath),
    startedAt: new Date().toISOString(),
    osStartMarker: null
  }
  const env = buildStagingEnv(state, release, processIdentity)
  const logFd = fs.openSync(state.logFile, 'a', 0o600)
  let child
  try {
    child = spawn(process.execPath, [release.entry], {
      cwd: canon,
      env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true
    })
  } finally {
    fs.closeSync(logFd)
  }
  if (!child.pid) throw new Error('staging 进程启动失败：未获得 pid')
  child.unref()
  processIdentity.pid = child.pid
  state.pid = child.pid
  state.processIdentity = processIdentity
  state.lastStartedAt = processIdentity.startedAt
  saveState(canon, state)

  const timeoutMs = Number(options.timeoutMs) || 30000
  const deadline = Date.now() + timeoutMs
  let healthy = false
  while (Date.now() < deadline) {
    if (!isPidAlive(child.pid)) {
      const tail = logTail(state.logFile)
      clearProcessIdentity(state)
      saveState(canon, state)
      throw new Error(`staging 进程提前退出。日志尾部:\n${tail}`)
    }
    const health = await fetchHealth(port)
    if (health.ok) {
      healthy = true
      break
    }
    await delay(150)
  }
  if (!healthy) {
    const tail = logTail(state.logFile)
    throw new Error(`staging 启动健康检查超时（${timeoutMs}ms）。日志尾部:\n${tail}`)
  }
  const probe = readOsProcessInfo(child.pid)
  if (probe.available && probe.exists && probe.startMarker) {
    processIdentity.osStartMarker = String(probe.startMarker)
  }
  saveState(canon, state)
  // 建立并核验实例身份后再返回；身份端点不可用/不匹配时拒绝把启动报告为成功
  const verification = await verifyStagingProcess(canon, options)
  if (!verification.verified) {
    throw new Error(
      `staging 启动后进程身份核验失败（${verification.status}: ${verification.reason}）；` +
      '已保留状态用于人工排查，不会自动向无法验证的进程发送信号'
    )
  }
  return {
    root: canon,
    port,
    pid: child.pid,
    url: `http://127.0.0.1:${port}`,
    releaseId: release.id,
    alreadyRunning: false,
    logFile: state.logFile
  }
}

export async function healthStaging(root, options = {}) {
  const { root: canon, state } = loadStagingState(root)
  if (!state.pid) throw new Error('staging 服务未运行')
  const verification = await verifyStagingProcess(canon, options)
  if (!verification.verified) {
    if (verification.status === 'dead') throw new Error('staging 服务未运行')
    throw new Error(`staging 进程身份验证失败（${verification.status}: ${verification.reason}）`)
  }
  const timeoutMs = Number(options.timeoutMs) || 5000
  const health = await fetchHealth(state.port, timeoutMs)
  if (!health.ok) throw new Error(`staging 健康检查失败: ${health.status || health.error || 'unknown'}`)
  return { root: canon, port: state.port, pid: state.pid, url: `http://127.0.0.1:${state.port}`, health: health.json }
}

export async function stopStaging(root, options = {}) {
  const { root: canon, state } = loadStagingState(root)
  if (!state.pid) {
    return { root: canon, stopped: false, alreadyStopped: true, pid: null, forced: false, clearedStalePid: false }
  }
  const pid = state.pid
  if (!isPidAlive(pid)) {
    clearProcessIdentity(state)
    saveState(canon, state)
    return { root: canon, stopped: false, alreadyStopped: true, pid, forced: false, clearedStalePid: true }
  }
  const verdict = await verifyStagingProcess(canon, options)
  if (verdict.status === 'dead') {
    clearProcessIdentity(state)
    saveState(canon, state)
    return { root: canon, stopped: false, alreadyStopped: true, pid, forced: false, clearedStalePid: true }
  }
  if (!verdict.verified) {
    throw new Error(
      `拒绝向 PID ${pid} 发送停止信号：无法验证其为当前 staging 实例` +
      `（${verdict.status}: ${verdict.reason}）；请勿手动按 PID/进程名终止，先人工确认`
    )
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if (error?.code === 'ESRCH') {
      clearProcessIdentity(state)
      saveState(canon, state)
      return { root: canon, stopped: false, alreadyStopped: true, pid, forced: false, clearedStalePid: true }
    }
    throw error
  }
  const timeoutMs = Number(options.timeoutMs) || 10000
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && isPidAlive(pid)) await delay(100)
  let forced = false
  if (isPidAlive(pid)) {
    // 发送 SIGKILL 前必须重新核验身份：等待期间原进程可能已退出且 PID 被复用
    const recheck = await verifyStagingProcess(canon, options)
    if (recheck.status === 'dead') {
      clearProcessIdentity(state)
      saveState(canon, state)
      return { root: canon, stopped: true, alreadyStopped: false, pid, forced: false, clearedStalePid: false }
    }
    if (!recheck.verified) {
      throw new Error(
        `拒绝向 PID ${pid} 发送 SIGKILL：等待期间身份复核失败` +
        `（${recheck.status}: ${recheck.reason}），疑似进程已退出且 PID 被复用`
      )
    }
    try { process.kill(pid, 'SIGKILL') } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
    forced = true
    const forceDeadline = Date.now() + 3000
    while (Date.now() < forceDeadline && isPidAlive(pid)) await delay(100)
  }
  if (isPidAlive(pid)) throw new Error(`无法停止 staging 进程 ${pid}`)
  clearProcessIdentity(state)
  saveState(canon, state)
  if (state.port) {
    const health = await fetchHealth(state.port, 800)
    if (health.ok) throw new Error(`staging 进程 ${pid} 已停止但端口 ${state.port} 仍响应健康检查`)
  }
  return { root: canon, stopped: true, pid, forced, alreadyStopped: false, clearedStalePid: false }
}

/** 只清理本次脚本创建且带有效标记的临时 staging root；先验证并停止记录的进程，再精确删除该目录 */
export async function cleanStaging(root) {
  const loaded = loadStagingState(root)
  const { root: canon, marker, state } = loaded
  // 双重校验：系统临时目录内、前缀正确、不是根/仓库、无通配符、标记 token 一致
  assertSafeTempRoot(canon)
  if (path.basename(canon) === STAGING_PREFIX || !path.basename(canon).startsWith(STAGING_PREFIX)) {
    throw new Error(`拒绝清理非 staging 目录: ${canon}`)
  }
  if (marker.token !== state.token) throw new Error('拒绝清理：标记 token 不一致')
  // 只要记录了 PID 就交给 stopStaging：进程不存在时安全清理状态；身份无法验证时抛错并拒绝清理
  if (state.pid) {
    await stopStaging(canon)
  }
  // 停止后重新读取确认路径仍指向同一带标记目录
  const reloaded = loadStagingState(canon)
  if (reloaded.marker.token !== marker.token) throw new Error('拒绝清理：目录标记在停止后发生变化')
  if (reloaded.state.pid) throw new Error('拒绝清理：停止后仍残留 PID 记录')
  // Windows 上刚被终止的子进程释放文件句柄存在短暂延迟，递归删除可能瞬时 EPERM/EBUSY；
  // 仅对可重试错误做有限次重试（重试耗尽仍抛错），随后仍强制校验目录必须不存在。
  fs.rmSync(canon, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 })
  if (fs.existsSync(canon)) throw new Error(`清理后目录仍存在: ${canon}`)
  return { root: canon, cleaned: true }
}

export function describeStaging(root) {
  const { root: canon, state } = loadStagingState(root)
  const active = (state.releases || []).find(r => r.id === state.activeRelease) || null
  return {
    root: canon,
    running: Boolean(state.pid && isPidAlive(state.pid)),
    pid: state.pid || null,
    processIdentityRecorded: Boolean(state.processIdentity && state.processIdentity.pid === state.pid),
    port: state.port || null,
    url: state.port ? `http://127.0.0.1:${state.port}` : null,
    database: state.paths.database,
    uploads: state.paths.uploads,
    mediaArchive: state.paths.mediaArchive,
    activeRelease: active ? { id: active.id, label: active.label, entry: active.entry } : null,
    releases: (state.releases || []).map(r => ({ id: r.id, label: r.label })),
    logFile: state.logFile,
    adminUsername: state.admin.username,
    inviteCode: state.inviteCode
  }
}

function parseArgs(argv) {
  const command = argv[0] || ''
  const opts = {}
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--root' || arg === '--label' || arg === '--timeout-ms') {
      opts[arg.slice(2)] = argv[++i]
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }
  return { command, opts }
}

function line(key, value) {
  return `${key}=${value}`
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2))
  const root = opts.root || process.env.STAGING_ROOT
  if (command === 'init') {
    const { root: createdRoot, state } = initStaging({ root: opts.root })
    console.log(line('STAGING_ROOT', createdRoot))
    console.log(line('DATABASE_PATH', state.paths.database))
    console.log(line('UPLOAD_DIR', state.paths.uploads))
    console.log(line('MEDIA_BACKUP_DIR', state.paths.mediaArchive))
    console.log(line('INVITE_CODE', state.inviteCode))
    return
  }
  if (!root) throw new Error(`${command || 'command'} 需要 --root <staging-root> 或 STAGING_ROOT`)
  if (command === 'start') {
    const info = await startStaging(root, { timeoutMs: opts['timeout-ms'] })
    console.log(line('STAGING_ROOT', info.root))
    console.log(line('STAGING_URL', info.url))
    console.log(line('STAGING_PID', info.pid))
    console.log(line('RELEASE_ID', info.releaseId))
    console.log(line('LOG_FILE', info.logFile))
    return
  }
  if (command === 'health') {
    const info = await healthStaging(root, { timeoutMs: opts['timeout-ms'] })
    console.log(line('STAGING_ROOT', info.root))
    console.log(line('STAGING_URL', info.url))
    console.log(line('STAGING_HEALTH', info.health?.status || 'unknown'))
    return
  }
  if (command === 'stop') {
    const info = await stopStaging(root, { timeoutMs: opts['timeout-ms'] })
    console.log(line('STAGING_ROOT', info.root))
    console.log(line('STAGING_STOPPED', String(info.stopped)))
    return
  }
  if (command === 'status') {
    console.log(JSON.stringify(describeStaging(root), null, 2))
    return
  }
  if (command === 'clean') {
    const info = await cleanStaging(root)
    console.log(line('STAGING_ROOT', info.root))
    console.log(line('STAGING_CLEANED', String(info.cleaned)))
    return
  }
  throw new Error(`未知命令: ${command || '(空)'}；支持 init/start/health/stop/status/clean`)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename
if (isMain) {
  main().catch(error => {
    console.error(`STAGING_ERROR: ${error?.message || error}`)
    process.exitCode = 1
  })
}
