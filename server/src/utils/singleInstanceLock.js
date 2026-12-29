/**
 * 第四十六阶段：SQLite/sql.js 单实例进程级互斥锁。
 *
 * 背景：sql.js 将整库载入进程内存、每次写操作整库快照写回文件；两个进程同时写同一数据目录
 * 必然出现后写覆盖（丢数据/会话撤销被覆盖/数据库损坏）。部署编排约束（单容器、replicas=1）
 * 之外，本模块在应用层建立真正的跨进程互斥：数据库初始化前原子获得数据目录独占锁，
 * 持有期间对每次写盘复核锁仍属于当前进程，正常关闭（先落盘并关闭数据库）后才释放锁。
 *
 * 锁协议（原子目录锁）：
 * 1. 原子获取：`mkdir(<dataDir>/.familyvault-instance.lock)`（POSIX/Windows 均原子，EEXIST 即冲突），
 *    目录权限 0700；随后以 `owner.json.tmp-*`（O_EXCL, 0600）写入属主身份并 fsync → rename →
 *    读回复核 nonce/pid，再 fsync 锁目录（目录 fsync 不支持时标记 durability=unconfirmed）。
 * 2. 可验证身份：owner.json 记录 pid、hostname、platform、bootId、进程启动时刻/`/proc/<pid>/stat`
 *    第 22 字段（starttime）、随机 32 位 hex nonce、获取/心跳时间、databasePath/dataDir、appVersion、
 *    uid、文件系统探测结果。锁持有者身份必须能被独立核实，而非仅凭 PID。
 * 3. 存活判定（不把“PID 不存在”当作唯一依据）：
 *    - 同 hostname 才考虑自动接管（共享卷/其他容器/其他主机 hostname 不同 → 一律拒绝，要求人工确认）；
 *    - Linux 读取 `/proc/<pid>/stat` 校验 starttime 与 bootId：进程不存在、僵尸态、boot 改变、
 *      或同 pid 的 starttime 不同（PID 被复用）才判定旧属主已死亡；无法核实（如缺少字段）按仍占用处理；
 *    - 非 Linux 平台：无法跨进程验证启动身份时按仍占用处理（fail-closed）；仅当进程不存在
 *      且心跳超过 staleGraceMs 才判定陈旧锁；
 *    - 即使确认旧属主死亡，仍要等到 owner.json 心跳过期（staleGraceMs）后，才执行陈旧锁接管。
 * 4. 安全接管（防误删/防并发误接管）：读取并校验旧 owner.json 为完整合法的锁记录 → 观察身份与
 *    心跳 → `rename(lockDir, lockDir.stale-<pid>-<nonce>)` 原子隔离 → 复核隔离目录中的 owner.json
 *    与观察到的 nonce/pid/acquiredAtMs 完全一致（若期间已被新进程替换则恢复原位并拒绝）→
 *    再次原子 mkdir 获取新锁（并发者仅一个成功）→ 清理隔离目录。绝不直接 unlink 他人锁路径。
 * 5. 篡改/替换拒绝启动：锁路径为文件/符号链接、owner.json 缺失/损坏/缺字段、属主记录 dataDir 不符、
 *    属主权限位/所有权异常（POSIX）一律明确拒绝，不自动删除或覆盖；由人工核实后处理。
 * 6. 心脏搏动：持有期间定时原子更新 owner.json 的 heartbeatAtMs；写心跳失败记录错误，
 *    下一次写盘复核/健康检查会发现锁丢失并进入只读降级。
 * 7. 释放：只在数据库正常关闭后调用 `releaseInstanceLock`；释放前以 lstat + owner.json 复核锁仍为本进程
 *    所有（nonce/pid/hostname 一致），删除后复核路径确实不存在；任何失败（锁被替换/缺失/删除失败）
 *    都返回结构化失败并记录错误日志，绝不伪报成功。异常退出（SIGKILL/断电）不触发释放，
 *    由下一次启动经安全接管流程恢复。
 * 8. 文件系统：Linux 读取 `/proc/mounts` 定位数据目录挂载点，已知网络/共享文件系统（NFS/SMB/CIFS/
 *    Ceph/GlusterFS/FUSE 等）明确拒绝启动；无法判定（非 Linux 或挂载表不可读）在锁记录与启动日志中
 *    标记为 unverified，由部署保证使用本地块存储。
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { syncDirectoryStrict } from './durableDirectorySync.js'

export const INSTANCE_LOCK_DIR_NAME = '.familyvault-instance.lock'
export const INSTANCE_LOCK_OWNER_FILE = 'owner.json'
export const INSTANCE_LOCK_KIND = 'familyvault-instance-lock'
export const INSTANCE_LOCK_SCHEMA = 1
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 1000
// 心跳过期宽限：sql.js 初始化/整库落盘为同步阻塞操作，期间事件循环可能无法刷新心跳；
// 取 3s（3 个心跳周期）降低「初始化慢于宽限」时被并发第二进程误接管的窗口（可用 FAMILYVAULT_LOCK_STALE_MS 调整）。
export const DEFAULT_STALE_GRACE_MS = 3000
// mkdir 成功到 owner.json 原子落盘之间存在一个极短窗口：此时竞争者会看到“锁目录存在但缺少属主文件”。
// 仅在该状态首次被观察到后的窗口内视为“对方正在获取锁”并短暂复核；超过窗口仍缺失则按崩溃残留/篡改拒绝启动。
export const OWNER_INITIALIZING_WINDOW_MS = 1500
export const OWNER_INITIALIZING_POLL_MS = 40

export const LOCK_ERROR_CODES = {
  LOCK_HELD: 'INSTANCE_LOCK_HELD',
  LOCK_HELD_OTHER_HOST: 'INSTANCE_LOCK_HELD_OTHER_HOST',
  LOCK_HELD_UNVERIFIED: 'INSTANCE_LOCK_HELD_UNVERIFIED',
  LOCK_PATH_INVALID: 'INSTANCE_LOCK_PATH_INVALID',
  LOCK_OWNER_MISSING: 'INSTANCE_LOCK_OWNER_MISSING',
  LOCK_OWNER_CORRUPT: 'INSTANCE_LOCK_OWNER_CORRUPT',
  LOCK_FOREIGN_DATA_DIR: 'INSTANCE_LOCK_FOREIGN_DATA_DIR',
  LOCK_INSECURE_PERMISSIONS: 'INSTANCE_LOCK_INSECURE_PERMISSIONS',
  LOCK_UNSUPPORTED_FILESYSTEM: 'INSTANCE_LOCK_UNSUPPORTED_FILESYSTEM',
  LOCK_CREATE_FAILED: 'INSTANCE_LOCK_CREATE_FAILED',
  LOCK_WRITE_FAILED: 'INSTANCE_LOCK_WRITE_FAILED',
  LOCK_VERIFY_FAILED: 'INSTANCE_LOCK_VERIFY_FAILED',
  LOCK_STALE_TAKEOVER_FAILED: 'INSTANCE_LOCK_STALE_TAKEOVER_FAILED',
  LOCK_TAKEOVER_CONFLICT: 'INSTANCE_LOCK_TAKEOVER_CONFLICT',
  LOCK_CONTENDED: 'INSTANCE_LOCK_CONTENDED',
  LOCK_MISSING: 'INSTANCE_LOCK_MISSING',
  LOCK_NOT_OWNED: 'INSTANCE_LOCK_NOT_OWNED',
  LOCK_RELEASE_FAILED: 'INSTANCE_LOCK_RELEASE_FAILED',
  LOCK_ALREADY_RELEASED: 'INSTANCE_LOCK_ALREADY_RELEASED'
}

export class InstanceLockError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'InstanceLockError'
    this.code = code
    this.details = details
  }
}

/**
 * 判断两个目录路径是否指向同一物理目录：
 * - POSIX：比较 st.dev + st.ino（能识别 bind mount/路径别名）；stat 失败时退回 realpath 比较；
 * - Windows：st.ino 可能不可靠，使用 realpath 规范化比较。
 */
function directoriesReferToSamePhysicalDir(dirA, dirB, fsImpl) {
  const normA = normalizeForCompare(dirA)
  const normB = normalizeForCompare(dirB)
  if (normA === normB) return true
  const identity = (dir) => {
    try {
      const st = fsImpl.statSync(dir)
      if (!st || !st.isDirectory()) return null
      if (process.platform !== 'win32' && typeof st.dev === 'number' && typeof st.ino === 'number' && st.ino !== 0) {
        return `inode:${st.dev}:${st.ino}`
      }
      return null
    } catch { return null }
  }
  const idA = identity(dirA)
  const idB = identity(dirB)
  if (idA && idB) return idA === idB
  try {
    return normalizeForCompare(fsImpl.realpathSync(dirA)) === normalizeForCompare(fsImpl.realpathSync(dirB))
  } catch { return false }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

function normalizeForCompare(p) {
  const resolved = path.resolve(String(p || ''))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function envPositiveInt(env, name, fallback) {
  const raw = String((env && env[name]) || '').trim()
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

// ---------------------------- 文件系统支持探测 ----------------------------

const UNSUPPORTED_SHARED_FS_TYPES = new Set([
  'nfs', 'nfs4', 'cifs', 'smb3', 'smbfs', 'ceph', 'cephfs', 'glusterfs',
  'afs', '9p', 'v9fs', 'vboxsf', 'davfs', 'fusedav', 'fuse.sshfs',
  'fuse.rclone', 'fuse.s3fs', 'fuse.gcsfuse', 'fuse.glusterfs', 'fuse.ceph',
  'fuse.curlftpfs', 'fuse.davfs', 'fuse.obsfs', 'fuse.afts', 'coda', 'ncpfs'
])

export function isUnsupportedSharedFilesystemType(type) {
  const t = String(type || '').trim().toLowerCase()
  if (!t) return false
  if (UNSUPPORTED_SHARED_FS_TYPES.has(t)) return true
  // 其余 fuse.* 自定义挂载（可能为对象存储/网络挂载）无法保证锁语义 → 一律按不支持处理
  if (t.startsWith('fuse.')) return true
  return false
}

function unescapeMountField(value) {
  // /proc/mounts 仅对空格/制表符/换行/反斜杠做八进制转义（\040 \011 \012 \134）；
  // 其余 \NNN 序列是路径原文（例如 Windows 路径 C:\Users），不得按八进制解码。
  return String(value || '').replace(/\\(040|011|012|134)/g, (_, oct) => {
    if (oct === '040') return ' '
    if (oct === '011') return '\t'
    if (oct === '012') return '\n'
    return '\\'
  })
}

export function parseProcMounts(text) {
  const entries = []
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split(' ')
    if (parts.length < 3) continue
    entries.push({
      device: unescapeMountField(parts[0]),
      mountPoint: unescapeMountField(parts[1]),
      type: parts[2].toLowerCase()
    })
  }
  return entries
}

export function findMountForPath(mounts, targetPath) {
  // /proc/mounts 使用 POSIX 路径；在非 POSIX 平台上做单元测试/注入时按 POSIX 字符串比较，
  // 避免宿主平台的 path.resolve 改写挂载路径语义。
  const posixMode = Array.isArray(mounts) && mounts.some(m => typeof m.mountPoint === 'string' && m.mountPoint.startsWith('/'))
  const rawTarget = String(targetPath || '')
  const target = posixMode ? rawTarget.replace(/\\/g, '/') : path.resolve(rawTarget)
  let best = null
  for (const m of mounts || []) {
    const mpRaw = m.mountPoint
    if (!mpRaw) continue
    const mp = posixMode ? String(mpRaw).replace(/\\/g, '/') : path.resolve(String(mpRaw))
    const normalized = mp.length > 1 && mp.endsWith('/') ? mp.slice(0, -1) : mp
    const sep = posixMode ? '/' : path.sep
    const match = normalized === '/' || target === normalized || target.startsWith(normalized + sep) || (normalized === '/' && target.startsWith('/'))
    if (!match) continue
    if (!best || normalized.length > best.mountPoint.length) best = { ...m, mountPoint: normalized }
  }
  return best
}

export function probeDataDirFilesystem(dataDir, { platform = process.platform, readFileSync = fs.readFileSync, mountsPath = '/proc/mounts' } = {}) {
  if (platform !== 'linux') {
    return { supported: true, verified: false, type: 'unverified', mountPoint: null, reason: 'platform-unverified', source: null }
  }
  let text
  try {
    text = String(readFileSync(mountsPath, 'utf8'))
  } catch (error) {
    // 无法读取挂载表时明确标记为未验证（不误报为已支持），由锁记录与启动日志留痕
    return { supported: true, verified: false, type: 'unverified', mountPoint: null, reason: 'mount-table-unreadable', source: mountsPath, error: error?.code || error?.message || String(error) }
  }
  const mount = findMountForPath(parseProcMounts(text), dataDir)
  if (!mount) {
    return { supported: true, verified: false, type: 'unverified', mountPoint: null, reason: 'mount-not-found', source: mountsPath }
  }
  const unsupported = isUnsupportedSharedFilesystemType(mount.type)
  return {
    supported: !unsupported,
    verified: true,
    type: mount.type,
    mountPoint: mount.mountPoint,
    reason: unsupported ? 'unsupported-shared-filesystem' : null,
    source: mountsPath
  }
}

// ---------------------------- 进程身份 / 存活判定 ----------------------------

export function parseProcStat(text) {
  const raw = String(text || '')
  const open = raw.indexOf('(')
  const close = raw.lastIndexOf(')')
  if (open < 0 || close < 0 || close <= open) return null
  const rest = raw.slice(close + 1).trim().split(/\s+/)
  // `pid (comm) state ppid ...`：rest[0] 为 state（字段 3），字段 22 starttime 对应 rest[19]
  if (rest.length < 20) return null
  const state = rest[0]
  const startTicks = rest[19]
  if (!/^\d+$/.test(startTicks)) return null
  return { state, startTicks }
}

export function defaultProbeProcessIdentity(pid, { platform = process.platform, readFileSync = fs.readFileSync } = {}) {
  const numericPid = Number(pid)
  if (!Number.isInteger(numericPid) || numericPid <= 0) return { method: 'invalid-pid', exists: null }
  if (platform === 'linux') {
    try {
      const text = String(readFileSync(`/proc/${numericPid}/stat`, 'utf8'))
      const parsed = parseProcStat(text)
      if (!parsed) return { method: 'procfs', exists: null, error: 'unparseable-stat' }
      return { method: 'procfs', exists: true, state: parsed.state, startTicks: parsed.startTicks }
    } catch (error) {
      const code = error?.code || null
      if (code === 'ENOENT' || code === 'ESRCH') return { method: 'procfs', exists: false }
      return { method: 'procfs', exists: null, error: code || error?.message || 'proc-read-failed' }
    }
  }
  return { method: 'unsupported', exists: null }
}

function killZeroProbe(pid) {
  try {
    process.kill(Number(pid), 0)
    return { exists: true }
  } catch (error) {
    if (error?.code === 'ESRCH') return { exists: false }
    if (error?.code === 'EPERM') return { exists: true }
    return { exists: null, error: error?.code || error?.message || String(error) }
  }
}

function readBootIdLinux(readFileSync = fs.readFileSync) {
  try { return String(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')).trim() || null } catch { return null }
}

/**
 * 评估现有锁属主是否仍存活。返回 { alive, reason, detail }：
 * - alive=true 表示不能安全认定旧属主已死亡（应按锁被占用处理，fail-closed）；
 * - alive=false 仅当有可验证证据表明旧属主进程已不存在/已死亡/PID 被复用/系统已重启。
 */
export function evaluateOwnerLiveness(record, {
  platform = process.platform,
  hostname = os.hostname(),
  readFileSync = fs.readFileSync,
  probeProcessIdentity = defaultProbeProcessIdentity,
  pidProbe = killZeroProbe
} = {}) {
  const pid = Number(record && record.pid)
  if (!Number.isInteger(pid) || pid <= 0) {
    return { alive: false, reason: 'invalid-owner-pid', detail: `锁记录 pid 非法：${record && record.pid}` }
  }
  if (record.platform && record.platform !== platform) {
    return { alive: true, reason: 'platform-mismatch', detail: `锁属主平台 ${record.platform} 与当前平台 ${platform} 不同，无法核实身份` }
  }
  if (record.hostname !== hostname) {
    return { alive: true, reason: 'other-host', detail: `锁属主主机 ${record.hostname} 与当前主机 ${hostname} 不同` }
  }
  let identity
  try {
    identity = probeProcessIdentity(pid, { platform, readFileSync })
  } catch (error) {
    identity = { method: 'probe-error', exists: null, error: error?.message || String(error) }
  }
  if (!identity) identity = { method: 'probe-empty', exists: null }
  if (identity.exists === false) {
    return { alive: false, reason: 'process-not-found', detail: `进程 ${pid} 不存在` }
  }
  if (identity.exists === true) {
    if (identity.state === 'Z' || identity.state === 'X') {
      return { alive: false, reason: 'zombie-or-dead', detail: `进程 ${pid} 处于 ${identity.state} 状态，无法持有锁` }
    }
    if (identity.method === 'procfs') {
      const currentBootId = readBootIdLinux(readFileSync)
      if (record.bootId && currentBootId && record.bootId !== currentBootId) {
        return { alive: false, reason: 'boot-changed', detail: '系统 boot_id 已变化（旧锁来自上一次启动）' }
      }
      if (record.processStartTicks && identity.startTicks) {
        if (String(record.processStartTicks) === String(identity.startTicks)) {
          return { alive: true, reason: 'identity-match', detail: `进程 ${pid} 启动时刻与锁记录一致` }
        }
        return { alive: false, reason: 'pid-reused', detail: `PID ${pid} 已被其他进程复用（启动时刻 ${identity.startTicks} != ${record.processStartTicks}）` }
      }
      // 旧记录缺少可核实的启动时刻：不能通过“pid 存在”就认定存活，但也不能自动抢占 → fail-closed 按存活处理
      return { alive: true, reason: 'identity-unverified', detail: `无法核实进程 ${pid} 的启动身份（锁记录缺少 processStartTicks）` }
    }
    // 非 Linux 平台：无法跨进程读取启动身份（fail-closed，按仍存活处理）
    // 若注入的探针明确给出 sameProcess=false 则按 PID 复用处理（供单元测试/平台扩展）
    if (identity.sameProcess === false) {
      return { alive: false, reason: 'pid-reused', detail: `PID ${pid} 已被其他进程复用（探针判定 identity-mismatch）` }
    }
    return { alive: true, reason: 'identity-unverified', detail: `平台 ${platform} 无法核实进程 ${pid} 启动身份，按仍被占用处理` }
  }
  // exists === null：拿不到 /proc 身份 → 用 kill(pid, 0) 做存活探测；存活或不确定均 fail-closed
  const probe = pidProbe(pid)
  if (probe.exists === false) {
    return { alive: false, reason: 'process-not-found', detail: `进程 ${pid} 不存在（kill 0 探测）` }
  }
  if (probe.exists === true) {
    return { alive: true, reason: 'identity-unverified', detail: `进程 ${pid} 存在但无法核实启动身份` }
  }
  return { alive: true, reason: 'liveness-unknown', detail: `无法判定进程 ${pid} 存活状态：${probe.error || identity.error || 'unknown'}` }
}

// ---------------------------- 锁记录校验 ----------------------------

function lstatOrNull(fsImpl, target) {
  try { return fsImpl.lstatSync(target) } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

export function validateOwnerRecord(record) {
  const errors = []
  const isObj = record && typeof record === 'object' && !Array.isArray(record)
  if (!isObj) return { ok: false, errors: ['not-object'] }
  if (record.kind !== INSTANCE_LOCK_KIND) errors.push('kind')
  if (record.schema !== INSTANCE_LOCK_SCHEMA) errors.push('schema')
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) errors.push('pid')
  if (typeof record.hostname !== 'string' || !record.hostname.trim()) errors.push('hostname')
  if (typeof record.platform !== 'string' || !record.platform.trim()) errors.push('platform')
  if (typeof record.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(record.nonce)) errors.push('nonce')
  if (typeof record.acquiredAtMs !== 'number' || !Number.isFinite(record.acquiredAtMs) || record.acquiredAtMs <= 0) errors.push('acquiredAtMs')
  if (typeof record.heartbeatAtMs !== 'number' || !Number.isFinite(record.heartbeatAtMs) || record.heartbeatAtMs <= 0) errors.push('heartbeatAtMs')
  if (typeof record.dataDir !== 'string' || !record.dataDir.trim()) errors.push('dataDir')
  if (typeof record.databasePath !== 'string' || !record.databasePath.trim()) errors.push('databasePath')
  if (typeof record.appVersion !== 'string' || !record.appVersion.trim()) errors.push('appVersion')
  if (record.heartbeatAtMs < record.acquiredAtMs) errors.push('heartbeat-before-acquired')
  return { ok: errors.length === 0, errors }
}

/** 校验 POSIX 锁文件/目录权限位必须“恰好”为 0600/0700：既不能缺少属主读写/执行位，也不得向组/其他用户开放任何位。 */
export function lockPermissionProblem(mode, isDir) {
  if (typeof mode !== 'number' || !Number.isFinite(mode)) return null
  const required = isDir ? 0o700 : 0o600
  const perms = mode & 0o777
  if ((perms & required) !== required || (perms & ~required) !== 0) {
    return { required, actual: perms }
  }
  return null
}

function inspectPosixOwnership(stat, fsImpl, expectedUid, { isDir, label }) {
  if (process.platform === 'win32') return null
  const getuid = typeof process.getuid === 'function' ? process.getuid() : null
  if (expectedUid != null && typeof stat.uid === 'number' && getuid != null && stat.uid !== getuid) {
    return { code: LOCK_ERROR_CODES.LOCK_INSECURE_PERMISSIONS, message: `${label} 属主 UID ${stat.uid} 与当前进程 UID ${getuid} 不一致（可能被其他用户篡改/替换），拒绝自动处理` }
  }
  const permProblem = lockPermissionProblem(stat.mode, isDir)
  if (permProblem) {
    return { code: LOCK_ERROR_CODES.LOCK_INSECURE_PERMISSIONS, message: `${label} 权限位 ${permProblem.actual.toString(8)} 必须恰好为 0${permProblem.required.toString(8)}（不得向组/其他用户开放，也不得缺少属主权限），拒绝自动处理` }
  }
  return null
}

/**
 * 读取并校验现有锁目录。返回：
 * - { kind:'valid', record, dirStat, ownerStat }
 * - { kind:'missing' }
 * - { kind:'invalid', code, message, details }
 */
export function inspectExistingLock(lockDir, { fsImpl = fs, checkPermissions = true } = {}) {
  let dirStat
  try {
    dirStat = lstatOrNull(fsImpl, lockDir)
  } catch (error) {
    return { kind: 'invalid', code: LOCK_ERROR_CODES.LOCK_PATH_INVALID, message: `无法 stat 实例锁路径 ${lockDir}：${error?.message || error}`, details: { lockDir, error: error?.code || null } }
  }
  if (!dirStat) return { kind: 'missing' }
  if (dirStat.isSymbolicLink()) {
    return { kind: 'invalid', code: LOCK_ERROR_CODES.LOCK_PATH_INVALID, message: `实例锁路径 ${lockDir} 是符号链接（拒绝跟随/自动处理，请人工核实）`, details: { lockDir } }
  }
  if (!dirStat.isDirectory()) {
    return { kind: 'invalid', code: LOCK_ERROR_CODES.LOCK_PATH_INVALID, message: `实例锁路径 ${lockDir} 不是目录而是文件/其他对象（可能被篡改，拒绝启动）`, details: { lockDir } }
  }
  if (checkPermissions) {
    const permProblem = inspectPosixOwnership(dirStat, fsImpl, dirStat.uid, { isDir: true, label: `实例锁目录 ${lockDir}` })
    if (permProblem) return { kind: 'invalid', ...permProblem, details: { lockDir, ownerProblem: true } }
  }
  const ownerPath = path.join(lockDir, INSTANCE_LOCK_OWNER_FILE)
  let ownerStat
  try {
    ownerStat = lstatOrNull(fsImpl, ownerPath)
  } catch (error) {
    return { kind: 'invalid', code: LOCK_ERROR_CODES.LOCK_OWNER_CORRUPT, message: `无法读取实例锁属主文件 ${ownerPath}：${error?.message || error}`, details: { lockDir, ownerPath } }
  }
  if (!ownerStat) {
    return { kind: 'invalid', code: LOCK_ERROR_CODES.LOCK_OWNER_MISSING, message: `实例锁目录存在但缺少属主文件 ${ownerPath}（可能为崩溃残留或篡改，拒绝自动接管，请人工核实）`, details: { lockDir, ownerPath } }
  }
  if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) {
    return { kind: 'invalid', code: LOCK_ERROR_CODES.LOCK_OWNER_CORRUPT, message: `实例锁属主文件 ${ownerPath} 不是普通文件（符号链接/目录等），拒绝启动`, details: { lockDir, ownerPath } }
  }
  if (checkPermissions) {
    const permProblem = inspectPosixOwnership(ownerStat, fsImpl, dirStat.uid, { isDir: false, label: `实例锁属主文件 ${ownerPath}` })
    if (permProblem) return { kind: 'invalid', ...permProblem, details: { lockDir, ownerPath } }
  }
  let record
  try {
    record = JSON.parse(String(fsImpl.readFileSync(ownerPath, 'utf8')))
  } catch (error) {
    return { kind: 'invalid', code: LOCK_ERROR_CODES.LOCK_OWNER_CORRUPT, message: `实例锁属主文件 ${ownerPath} 无法解析：${error?.message || error}（可能被篡改，拒绝启动）`, details: { lockDir, ownerPath } }
  }
  const validation = validateOwnerRecord(record)
  if (!validation.ok) {
    return { kind: 'invalid', code: LOCK_ERROR_CODES.LOCK_OWNER_CORRUPT, message: `实例锁属主记录字段不完整/非法（${validation.errors.join(',')}），拒绝启动`, details: { lockDir, ownerPath, errors: validation.errors } }
  }
  return { kind: 'valid', record, dirStat, ownerStat, ownerPath }
}

// ---------------------------- 属主文件写入 ----------------------------

function writeOwnerAtomic(fsImpl, lockDir, ownerPath, record, { fsync = true } = {}) {
  const content = JSON.stringify(record)
  const tmpPath = `${ownerPath}.tmp-${process.pid}-${record.nonce.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  let fd = null
  try {
    fd = fsImpl.openSync(tmpPath, 'wx', 0o600)
    const buffer = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < buffer.length) {
      const written = fsImpl.writeSync(fd, buffer, offset, buffer.length - offset, null)
      if (!written) throw new Error('short write while persisting instance lock owner')
      offset += written
    }
    if (fsync) fsImpl.fsyncSync(fd)
    fsImpl.closeSync(fd)
    fd = null
    fsImpl.renameSync(tmpPath, ownerPath)
    if (fsync) {
      try { syncDirectoryStrict(fsImpl, lockDir) } catch { /* 目录 fsync 不支持在获取阶段单独报告为 durability=unconfirmed */ }
    }
  } catch (error) {
    if (fd != null) { try { fsImpl.closeSync(fd) } catch { /* ignore */ } }
    try { fsImpl.unlinkSync(tmpPath) } catch { /* ignore */ }
    throw error
  }
}

function readBackOwner(fsImpl, ownerPath) {
  try {
    return JSON.parse(String(fsImpl.readFileSync(ownerPath, 'utf8')))
  } catch { return null }
}

// ---------------------------- 运行时句柄注册表 ----------------------------

const activeLocks = new Set()
let exitHookInstalled = false

function installExitFallbackHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    // 仅释放非数据库托管的独立锁；数据库托管的锁必须由 closeDatabase() 在落盘并关闭数据库后释放，
    // 进程退出/崩溃时不得自动释放（否则“数据库未正常关闭前不能释放锁”会被绕过）。
    for (const handle of [...activeLocks]) {
      if (handle.managedByDatabase) continue
      try { releaseInstanceLock(handle, { silent: true }) } catch { /* 退出阶段仅尽力释放，失败保留锁供下次安全接管 */ }
    }
  })
}

export function getActiveInstanceLocks() {
  return [...activeLocks].map(h => ({ lockDir: h.lockDir, pid: h.record.pid, nonce: h.record.nonce, released: h.released === true }))
}

// ---------------------------- 获取锁 ----------------------------

/**
 * 异步获取数据目录实例锁；成功返回句柄（含 record、lockDir、非持久定时器心跳），失败抛 InstanceLockError。
 * 同一进程重复获取同一锁路径时由上层（database.js）复用句柄；本函数每次调用都会新建锁。
 */
export async function acquireInstanceLock({
  databasePath,
  env = process.env,
  appVersion = '1.0.0',
  heartbeatIntervalMs,
  staleGraceMs,
  maxStaleWaitMs,
  fsImpl = fs,
  platform = process.platform,
  hostname = os.hostname(),
  filesystemProbe = null,
  probeProcessIdentity = defaultProbeProcessIdentity,
  logger = console,
  now = () => Date.now(),
  maxAttempts = 8
} = {}) {
  if (!databasePath || typeof databasePath !== 'string') {
    throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_CREATE_FAILED, 'acquireInstanceLock 需要 databasePath')
  }
  const dbPath = path.resolve(databasePath)
  const dataDir = path.dirname(dbPath)
  const lockDir = path.join(dataDir, INSTANCE_LOCK_DIR_NAME)
  const ownerPath = path.join(lockDir, INSTANCE_LOCK_OWNER_FILE)
  const heartbeatMs = Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0
    ? heartbeatIntervalMs
    : envPositiveInt(env, 'FAMILYVAULT_LOCK_HEARTBEAT_MS', DEFAULT_HEARTBEAT_INTERVAL_MS)
  const graceMs = Number.isFinite(staleGraceMs) && staleGraceMs >= 0
    ? staleGraceMs
    : envPositiveInt(env, 'FAMILYVAULT_LOCK_STALE_MS', DEFAULT_STALE_GRACE_MS)
  const maxWait = Number.isFinite(maxStaleWaitMs) && maxStaleWaitMs >= 0 ? maxStaleWaitMs : Math.max(graceMs + 1000, 1000)

  try {
    if (!fsImpl.existsSync(dataDir)) fsImpl.mkdirSync(dataDir, { recursive: true })
  } catch (error) {
    throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_CREATE_FAILED, `无法创建数据目录 ${dataDir}：${error?.message || error}`, { dataDir, cause: error?.code || null })
  }

  const filesystem = typeof filesystemProbe === 'function'
    ? filesystemProbe(dataDir, { platform, readFileSync: fsImpl.readFileSync.bind(fsImpl) })
    : probeDataDirFilesystem(dataDir, { platform, readFileSync: fsImpl.readFileSync.bind(fsImpl) })
  if (!filesystem.supported) {
    throw new InstanceLockError(
      LOCK_ERROR_CODES.LOCK_UNSUPPORTED_FILESYSTEM,
      `数据目录 ${dataDir} 位于不受支持的共享/网络文件系统（${filesystem.type || 'unknown'}，挂载点 ${filesystem.mountPoint || 'unknown'}）：锁与整库快照写回在共享文件系统上语义不可靠，明确拒绝启动`,
      { dataDir, filesystem }
    )
  }

  let staleInfo = null
  const foreignLockCleanups = []
  let ownerMissingSince = null
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let created = false
    try {
      fsImpl.mkdirSync(lockDir, { mode: 0o700 })
      created = true
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_CREATE_FAILED, `创建实例锁目录 ${lockDir} 失败：${error?.message || error}`, { lockDir, cause: error?.code || null })
      }
    }

    if (created) {
      const nonce = crypto.randomBytes(16).toString('hex')
      const acquiredAtMs = now()
      const selfIdentity = collectSelfIdentity({ platform, fsImpl })
      const record = {
        kind: INSTANCE_LOCK_KIND,
        schema: INSTANCE_LOCK_SCHEMA,
        pid: process.pid,
        hostname,
        platform,
        dataDir,
        databasePath: dbPath,
        nonce,
        acquiredAt: new Date(acquiredAtMs).toISOString(),
        acquiredAtMs,
        heartbeatAtMs: acquiredAtMs,
        heartbeatSeq: 0,
        processStartTicks: selfIdentity.processStartTicks,
        bootId: selfIdentity.bootId,
        processStartMs: selfIdentity.processStartMs,
        identityMethod: selfIdentity.method,
        appVersion: String(appVersion),
        uid: typeof process.getuid === 'function' ? process.getuid() : null,
        filesystem: {
          type: filesystem.type || 'unknown',
          mountPoint: filesystem.mountPoint || null,
          supported: filesystem.supported === true,
          verified: filesystem.verified === true,
          reason: filesystem.reason || null
        }
      }
      let directorySync = { ok: true }
      try {
        try {
          writeOwnerAtomic(fsImpl, lockDir, ownerPath, record, { fsync: true })
        } catch (firstError) {
          throw firstError
        }
        // 读回复核：确认落盘的 owner.json 确实属于本进程本次获取（防止被并发替换/半写入）
        const readBack = readBackOwner(fsImpl, ownerPath)
        if (!readBack || readBack.nonce !== nonce || readBack.pid !== record.pid || readBack.acquiredAtMs !== acquiredAtMs) {
          throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_VERIFY_FAILED, `实例锁写入后回读校验失败：${ownerPath} 内容与本次获取不一致`, { lockDir, ownerPath })
        }
        try {
          syncDirectoryStrict(fsImpl, lockDir)
        } catch (dirError) {
          directorySync = { ok: false, code: dirError?.code || 'EDIRFSYNC', message: dirError?.message || String(dirError) }
        }
      } catch (error) {
        // 清理本次自己创建的锁目录（仅当目录属主仍为本进程 nonce 时尽力删除；失败不覆盖原始错误）
        try {
          const probeOwner = readBackOwner(fsImpl, ownerPath)
          if (!probeOwner || probeOwner.nonce === nonce) fsImpl.rmSync(lockDir, { recursive: true, force: true })
        } catch { /* ignore */ }
        if (error instanceof InstanceLockError) throw error
        throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_WRITE_FAILED, `写入实例锁属主文件失败：${error?.message || error}`, { lockDir, ownerPath, cause: error?.code || null })
      }
      const handle = {
        lockDir,
        ownerPath,
        dataDir,
        databasePath: dbPath,
        record,
        fsImpl,
        platform,
        hostname,
        heartbeatIntervalMs: heartbeatMs,
        staleGraceMs: graceMs,
        recoveredStale: Boolean(staleInfo),
        previousOwner: staleInfo ? staleInfo.previousOwner : null,
        staleReason: staleInfo ? staleInfo.reason : null,
        foreignLockCleanups: foreignLockCleanups.slice(),
        directorySync,
        released: false,
        releaseFailure: null,
        heartbeatTimer: null,
        heartbeatFailures: 0,
        lastHeartbeatError: null,
        managedByDatabase: false
      }
      startHeartbeat(handle, { logger, now })
      activeLocks.add(handle)
      installExitFallbackHook()
      return handle
    }

    // EEXIST：检查现有锁
    const inspected = inspectExistingLock(lockDir, { fsImpl })
    if (inspected.kind === 'missing') continue // 竞争方刚刚释放，重试原子创建
    if (inspected.kind === 'invalid') {
      if (inspected.code === LOCK_ERROR_CODES.LOCK_OWNER_MISSING) {
        if (ownerMissingSince === null) ownerMissingSince = now()
        const missingFor = now() - ownerMissingSince
        if (missingFor < OWNER_INITIALIZING_WINDOW_MS) {
          // 另一实例刚完成 mkdir、属主文件尚未落盘：不误判为篡改、也绝不接管或清理，只等待并重新检查
          await sleep(OWNER_INITIALIZING_POLL_MS)
          attempt -= 1
          continue
        }
        throw new InstanceLockError(
          LOCK_ERROR_CODES.LOCK_OWNER_MISSING,
          `实例锁目录存在但持续 ${Math.round(missingFor)}ms 缺少属主文件 ${lockDir}（崩溃残留或篡改，拒绝自动接管，请人工核实）`,
          { lockDir, ownerPath, waitedMs: Math.round(missingFor) }
        )
      }
      throw new InstanceLockError(inspected.code, inspected.message, inspected.details || { lockDir })
    }
    ownerMissingSince = null
    const existing = inspected.record
    if (normalizeForCompare(existing.dataDir) !== normalizeForCompare(dataDir)) {
      // 锁记录指向另一个数据目录：可能是数据目录被复制/恢复到新路径时连同锁目录一并复制。
      // - 若两个路径实际指向同一物理目录（挂载别名/路径迁移且旧实例可能仍持有）：拒绝启动，必须人工核实；
      // - 若确为不同物理目录（或旧目录已不存在）：该锁并不保护当前目录，隔离清理复制残留后重新获取。
      if (directoriesReferToSamePhysicalDir(existing.dataDir, dataDir, fsImpl)) {
        throw new InstanceLockError(
          LOCK_ERROR_CODES.LOCK_FOREIGN_DATA_DIR,
          `实例锁记录的数据目录 ${existing.dataDir} 与当前数据目录 ${dataDir} 指向同一物理目录（路径别名/挂载变化），无法排除旧实例仍在写入，拒绝启动，请人工核实`,
          { lockDir, ownerDataDir: existing.dataDir, dataDir }
        )
      }
      const foreignTombstone = `${lockDir}.foreign-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
      try {
        fsImpl.renameSync(lockDir, foreignTombstone)
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'EEXIST')) continue
        throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_STALE_TAKEOVER_FAILED, `隔离复制残留实例锁失败（${lockDir} → ${foreignTombstone}）：${error?.message || error}`, { lockDir, foreignTombstone, cause: error?.code || null })
      }
      const foreignCheck = inspectExistingLock(foreignTombstone, { fsImpl })
      if (foreignCheck.kind !== 'valid' ||
          foreignCheck.record.nonce !== existing.nonce ||
          foreignCheck.record.pid !== existing.pid ||
          foreignCheck.record.acquiredAtMs !== existing.acquiredAtMs) {
        try {
          if (!fsImpl.existsSync(lockDir)) fsImpl.renameSync(foreignTombstone, lockDir)
        } catch { /* 恢复失败保留隔离目录证据 */ }
        throw new InstanceLockError(
          LOCK_ERROR_CODES.LOCK_TAKEOVER_CONFLICT,
          `复制残留锁隔离冲突：隔离出的锁内容与观察到的记录不一致（可能并发的新进程刚创建了锁），已尝试恢复原路径并拒绝启动`,
          { lockDir, foreignTombstone }
        )
      }
      let foreignCleanup = 'removed'
      try {
        fsImpl.rmSync(foreignTombstone, { recursive: true, force: true })
      } catch (error) {
        foreignCleanup = `failed:${error?.code || error?.message || 'unknown'}`
      }
      foreignLockCleanups.push({
        previousDataDir: existing.dataDir,
        previousPid: existing.pid,
        previousHostname: existing.hostname,
        previousNonce: existing.nonce,
        cleanup: foreignCleanup
      })
      try {
        logger.warn && logger.warn(`[instance-lock] 已隔离清理复制到当前数据目录的实例锁残留（原 dataDir=${existing.dataDir}, 原 pid=${existing.pid}, 清理=${foreignCleanup}）；该锁原本不保护当前目录 ${dataDir}`)
      } catch { /* ignore */ }
      continue
    }
    if (existing.hostname !== hostname) {
      // 同一内核启动（boot_id 相同）+ 同平台 Linux：通常意味着同一台主机上的容器被重建
      // （容器 hostname 默认等于容器 ID，重建后变化）。此情况不直接放行，而是交给存活判定：
      // 容器 PID 命名空间内旧记录 pid 对应的启动时刻必然不同（PID 复用）或被判定不可核实，
      // 只有能证明旧属主已死亡且心跳超过 staleGraceMs 后才允许安全接管；否则一律 fail-closed。
      const currentBootId = platform === 'linux' ? readBootIdLinux(fsImpl.readFileSync.bind(fsImpl)) : null
      const sameKernelBoot = Boolean(
        platform === 'linux' &&
        existing.platform === 'linux' &&
        existing.bootId &&
        currentBootId &&
        existing.bootId === currentBootId
      )
      if (!sameKernelBoot) {
        throw new InstanceLockError(
          LOCK_ERROR_CODES.LOCK_HELD_OTHER_HOST,
          `数据目录 ${dataDir} 正被其他主机/容器持有实例锁（hostname=${existing.hostname}, pid=${existing.pid}, acquiredAt=${existing.acquiredAt}）：共享卷/多实例不受支持，拒绝启动；请确认旧实例已停止并人工清理锁目录`,
          { lockDir, owner: { pid: existing.pid, hostname: existing.hostname, acquiredAt: existing.acquiredAt, nonce: existing.nonce }, hostname }
        )
      }
      try {
        logger.warn && logger.warn(`[instance-lock] 检测到不同 hostname（${existing.hostname} != ${hostname}）但同一内核启动（boot_id 相同），疑似同机容器重建；仅在证明旧属主死亡且心跳过期后才允许接管`)
      } catch { /* ignore */ }
    }
    // hostname 不同但已确认同机同内核启动时，存活判定不再以 hostname 差异直接拒绝（使用 existing.hostname 跳过主机差异分支）
    const liveness = evaluateOwnerLiveness(existing, {
      platform,
      hostname: existing.hostname === hostname ? hostname : existing.hostname,
      readFileSync: fsImpl.readFileSync.bind(fsImpl),
      probeProcessIdentity
    })
    if (liveness.alive) {
      const code = liveness.reason === 'identity-unverified' || liveness.reason === 'liveness-unknown' || liveness.reason === 'platform-mismatch'
        ? LOCK_ERROR_CODES.LOCK_HELD_UNVERIFIED
        : LOCK_ERROR_CODES.LOCK_HELD
      throw new InstanceLockError(
        code,
        `数据目录 ${dataDir} 已被另一实例持有实例锁（pid=${existing.pid}, hostname=${existing.hostname}, acquiredAt=${existing.acquiredAt}，判定：${liveness.reason}—${liveness.detail}），拒绝启动`,
        { lockDir, owner: { pid: existing.pid, hostname: existing.hostname, acquiredAt: existing.acquiredAt, nonce: existing.nonce }, liveness }
      )
    }

    // 已证明旧属主死亡：仍等待心跳超过 staleGraceMs（避免误接管仍可能在刷新的锁），再原子隔离接管。
    // 使用有界循环而非单次 sleep：setTimeout 可能提前 1~2ms 唤醒（Linux CI 实际复现：sleep(250) 后 age=249ms），
    // 提前唤醒时只要心跳没有被刷新就继续等到真正超过宽限期；若期间心跳前进（锁被续期）则按仍被占用拒绝，
    // 若期间锁被释放/替换则重新进入外层获取流程；总等待不超过 maxWait。
    const waitStartedAt = now()
    let observedHeartbeat = Number(existing.heartbeatAtMs || 0)
    let lockReplacedDuringWait = false
    while (now() - observedHeartbeat < graceMs) {
      const elapsed = now() - waitStartedAt
      const remaining = graceMs - (now() - observedHeartbeat)
      if (elapsed >= maxWait) {
        throw new InstanceLockError(
          LOCK_ERROR_CODES.LOCK_HELD,
          `实例锁 ${lockDir} 在等待陈旧确认期间心跳仍在有效期内（age=${Math.max(0, Math.round(now() - observedHeartbeat))}ms < ${graceMs}ms，已等待 ${Math.round(elapsed)}ms，上限 ${maxWait}ms），按仍被占用处理，拒绝启动`,
          { lockDir, owner: { pid: existing.pid, hostname: existing.hostname, nonce: existing.nonce } }
        )
      }
      // 多睡 5ms 抵消定时器提前唤醒/毫秒取整；受 maxWait 约束
      const waitMs = Math.max(5, Math.min(remaining + 5, maxWait - elapsed))
      await sleep(waitMs)
      const recheck = inspectExistingLock(lockDir, { fsImpl })
      if (recheck.kind === 'missing') { lockReplacedDuringWait = true; break }
      if (recheck.kind === 'invalid') {
        throw new InstanceLockError(recheck.code, recheck.message, recheck.details || { lockDir })
      }
      const current = recheck.record
      // 期间锁被替换/续期为另一把锁：不基于过期观察接管，重新进入外层获取流程
      if (current.nonce !== existing.nonce || current.acquiredAtMs !== existing.acquiredAtMs) {
        lockReplacedDuringWait = true
        break
      }
      const currentHeartbeat = Number(current.heartbeatAtMs || 0)
      if (currentHeartbeat > observedHeartbeat) {
        throw new InstanceLockError(
          LOCK_ERROR_CODES.LOCK_HELD,
          `实例锁 ${lockDir} 在等待陈旧确认期间心跳被刷新（age=${Math.max(0, Math.round(now() - currentHeartbeat))}ms < ${graceMs}ms），按仍被占用处理，拒绝启动`,
          { lockDir, owner: { pid: current.pid, hostname: current.hostname, nonce: current.nonce } }
        )
      }
      // 心跳未前进：仅定时器提前唤醒，继续等待直至超过宽限期
    }
    if (lockReplacedDuringWait) continue

    const tombstone = `${lockDir}.stale-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    try {
      fsImpl.renameSync(lockDir, tombstone)
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'EEXIST')) continue // 其他进程已释放/接管，重新进入创建循环
      throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_STALE_TAKEOVER_FAILED, `隔离陈旧实例锁失败（${lockDir} → ${tombstone}）：${error?.message || error}`, { lockDir, tombstone, cause: error?.code || null })
    }
    // 复核隔离出来的目录确实是刚才观察到的陈旧锁（若不是：期间已有新进程创建合法新锁，恢复原位并拒绝）
    const tombInspected = inspectExistingLock(tombstone, { fsImpl })
    if (tombInspected.kind !== 'valid' ||
        tombInspected.record.nonce !== existing.nonce ||
        tombInspected.record.pid !== existing.pid ||
        tombInspected.record.acquiredAtMs !== existing.acquiredAtMs) {
      try {
        if (!fsImpl.existsSync(lockDir)) fsImpl.renameSync(tombstone, lockDir)
      } catch { /* 恢复失败保留 tombstone 证据 */ }
      throw new InstanceLockError(
        LOCK_ERROR_CODES.LOCK_TAKEOVER_CONFLICT,
        `陈旧锁接管冲突：隔离出的锁内容与观察到的陈旧锁不一致（可能并发的另一进程刚创建了新锁），已尝试恢复原锁路径并拒绝接管`,
        { lockDir, tombstone, expectedNonce: existing.nonce, actualNonce: tombInspected.kind === 'valid' ? tombInspected.record.nonce : null }
      )
    }
    let tombstoneCleanup = 'removed'
    try {
      fsImpl.rmSync(tombstone, { recursive: true, force: true })
    } catch (error) {
      tombstoneCleanup = `failed:${error?.code || error?.message || 'unknown'}`
      try { logger.warn && logger.warn(`[instance-lock] 陈旧锁隔离目录清理失败（保留证据）：${tombstone}：${error?.message || error}`) } catch { /* ignore */ }
    }
    staleInfo = {
      previousOwner: {
        pid: existing.pid,
        hostname: existing.hostname,
        nonce: existing.nonce,
        acquiredAt: existing.acquiredAt,
        heartbeatAtMs: existing.heartbeatAtMs,
        databasePath: existing.databasePath
      },
      reason: liveness.reason,
      detail: liveness.detail,
      tombstoneCleanup
    }
    try {
      logger.warn && logger.warn(`[instance-lock] 已安全接管陈旧实例锁：旧属主 pid=${existing.pid}（${liveness.reason}：${liveness.detail}），隔离清理=${tombstoneCleanup}`)
    } catch { /* ignore */ }
    continue
  }
  throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_CONTENDED, `多次尝试获取实例锁 ${lockDir} 仍竞争失败（可能多个进程同时启动），拒绝启动`, { lockDir })
}

function collectSelfIdentity({ platform = process.platform, fsImpl = fs } = {}) {
  const processStartMs = Date.now() - Math.round(process.uptime() * 1000)
  if (platform === 'linux') {
    try {
      const parsed = parseProcStat(String(fsImpl.readFileSync('/proc/self/stat', 'utf8')))
      if (parsed) {
        return { processStartTicks: parsed.startTicks, bootId: readBootIdLinux(fsImpl.readFileSync.bind(fsImpl)), processStartMs, method: 'procfs' }
      }
    } catch { /* fallthrough */ }
  }
  return { processStartTicks: null, bootId: null, processStartMs, method: 'uptime-estimate' }
}

function startHeartbeat(handle, { logger = console, now = () => Date.now() } = {}) {
  if (!(handle.heartbeatIntervalMs > 0)) return
  const timer = setInterval(() => {
    if (handle.released) return
    const record = { ...handle.record, heartbeatAtMs: now(), heartbeatSeq: (Number(handle.record.heartbeatSeq) || 0) + 1 }
    try {
      writeOwnerAtomic(handle.fsImpl, handle.lockDir, handle.ownerPath, record, { fsync: false })
      handle.record.heartbeatAtMs = record.heartbeatAtMs
      handle.record.heartbeatSeq = record.heartbeatSeq
      if (handle.heartbeatFailures > 0) {
        handle.lastHeartbeatError = null
      }
    } catch (error) {
      handle.heartbeatFailures += 1
      if (!handle.lastHeartbeatError || handle.lastHeartbeatError !== (error?.code || error?.message)) {
        handle.lastHeartbeatError = error?.code || error?.message || String(error)
        try {
          logger.error(JSON.stringify({
            level: 'error',
            scope: 'single-instance-lock',
            event: 'heartbeat_failed',
            lockDir: handle.lockDir,
            pid: handle.record.pid,
            message: error?.message || String(error),
            failures: handle.heartbeatFailures
          }))
        } catch { /* ignore */ }
      }
    }
  }, handle.heartbeatIntervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  handle.heartbeatTimer = timer
}

// ---------------------------- 校验 / 释放 ----------------------------

export function verifyInstanceLockHeld(handle) {
  if (!handle || handle.released) {
    return { ok: false, code: LOCK_ERROR_CODES.LOCK_ALREADY_RELEASED, message: '实例锁已释放或句柄无效' }
  }
  const fsImpl = handle.fsImpl || fs
  let dirStat
  try {
    dirStat = lstatOrNull(fsImpl, handle.lockDir)
  } catch (error) {
    return { ok: false, code: LOCK_ERROR_CODES.LOCK_RELEASE_FAILED, message: `无法检查实例锁目录：${error?.message || error}` }
  }
  if (!dirStat) {
    return { ok: false, code: LOCK_ERROR_CODES.LOCK_MISSING, message: `实例锁目录 ${handle.lockDir} 已不存在（被删除/移动或被并发清理）` }
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, code: LOCK_ERROR_CODES.LOCK_NOT_OWNED, message: `实例锁路径 ${handle.lockDir} 已被替换为非目录/符号链接` }
  }
  let owner
  try {
    owner = JSON.parse(String(fsImpl.readFileSync(handle.ownerPath, 'utf8')))
  } catch (error) {
    return { ok: false, code: LOCK_ERROR_CODES.LOCK_NOT_OWNED, message: `实例锁属主文件不可读/损坏：${error?.message || error}` }
  }
  if (!owner || owner.nonce !== handle.record.nonce || owner.pid !== handle.record.pid ||
      owner.hostname !== handle.record.hostname || owner.acquiredAtMs !== handle.record.acquiredAtMs) {
    return { ok: false, code: LOCK_ERROR_CODES.LOCK_NOT_OWNED, message: '实例锁属主记录与当前进程不一致（锁已被其他进程替换/篡改）' }
  }
  return { ok: true, code: null, record: owner, heartbeatAgeMs: Math.max(0, Date.now() - Number(owner.heartbeatAtMs || 0)) }
}

export function releaseInstanceLock(handle, { logger = console, silent = false, now = () => Date.now() } = {}) {
  if (!handle) return { ok: true, alreadyReleased: true, code: null }
  if (handle.released) return { ok: true, alreadyReleased: true, code: null }
  if (handle.heartbeatTimer) {
    clearInterval(handle.heartbeatTimer)
    handle.heartbeatTimer = null
  }
  const fsImpl = handle.fsImpl || fs
  const fail = (code, message, extra = {}) => {
    const result = { ok: false, code, message, lockDir: handle.lockDir, pid: handle.record.pid, nonce: handle.record.nonce, attemptedAt: new Date(now()).toISOString(), ...extra }
    handle.releaseFailure = result
    activeLocks.add(handle)
    if (!silent) {
      try {
        logger.error(JSON.stringify({
          level: 'error',
          scope: 'single-instance-lock',
          event: 'lock_release_failed',
          lockDir: handle.lockDir,
          pid: handle.record.pid,
          code,
          message
        }))
      } catch { /* ignore */ }
    }
    return result
  }
  // 释放前必须复核锁仍归本进程所有：否则不能删除（避免删除他人刚接管的新锁）
  const verify = verifyInstanceLockHeld(handle)
  if (!verify.ok) {
    return fail(verify.code || LOCK_ERROR_CODES.LOCK_NOT_OWNED, `拒绝释放实例锁：${verify.message}`)
  }
  try {
    fsImpl.rmSync(handle.lockDir, { recursive: true, force: true })
  } catch (error) {
    return fail(LOCK_ERROR_CODES.LOCK_RELEASE_FAILED, `删除实例锁目录 ${handle.lockDir} 失败：${error?.message || error}`, { cause: error?.code || null })
  }
  // 复核路径确实已移除，未确认前绝不宣告成功
  let stillThere = false
  try { stillThere = fsImpl.existsSync(handle.lockDir) } catch { stillThere = true }
  if (stillThere) {
    return fail(LOCK_ERROR_CODES.LOCK_RELEASE_FAILED, `删除实例锁目录 ${handle.lockDir} 后复核仍存在，释放未确认`)
  }
  handle.released = true
  handle.releaseFailure = null
  activeLocks.delete(handle)
  const result = { ok: true, code: null, lockDir: handle.lockDir, pid: handle.record.pid, nonce: handle.record.nonce, releasedAtMs: now(), recoveredStale: handle.recoveredStale === true }
  if (!silent) {
    try {
      logger.log(`[instance-lock] 已释放实例锁：${handle.lockDir}（pid=${handle.record.pid}, nonce=${handle.record.nonce.slice(0, 8)}…）`)
    } catch { /* ignore */ }
  }
  return result
}

/** 仅测试使用：清理注册表（不触碰磁盘锁文件） */
export function resetInstanceLockRegistryForTests() {
  for (const h of activeLocks) {
    if (h.heartbeatTimer) { clearInterval(h.heartbeatTimer); h.heartbeatTimer = null }
  }
  activeLocks.clear()
}

function isLockDirFresh(fsImpl, lockDir, nowMs = Date.now(), windowMs = OWNER_INITIALIZING_WINDOW_MS) {
  try {
    const st = fsImpl.statSync(lockDir)
    const newest = Math.max(Number(st.mtimeMs) || 0, Number(st.ctimeMs) || 0, Number(st.birthtimeMs) || 0)
    return newest > 0 && nowMs - newest <= windowMs
  } catch {
    return false
  }
}

/** 预检入口（供 runtimeDataGate 在数据库初始化前调用）：不创建锁，只校验数据目录文件系统与锁路径安全性 */
export function preflightInstanceLockEnvironment({ databasePath, env = process.env, fsImpl = fs, platform = process.platform, filesystemProbe = null } = {}) {
  if (String(env && env.FAMILYVAULT_DISABLE_INSTANCE_LOCK || '').trim() === '1') {
    throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_CREATE_FAILED, '不允许通过 FAMILYVAULT_DISABLE_INSTANCE_LOCK 关闭单实例互斥锁（该开关不存在）')
  }
  const dbPath = path.resolve(databasePath)
  const dataDir = path.dirname(dbPath)
  try {
    if (!fsImpl.existsSync(dataDir)) fsImpl.mkdirSync(dataDir, { recursive: true })
  } catch (error) {
    throw new InstanceLockError(LOCK_ERROR_CODES.LOCK_CREATE_FAILED, `无法创建数据目录 ${dataDir}：${error?.message || error}`)
  }
  const filesystem = typeof filesystemProbe === 'function'
    ? filesystemProbe(dataDir, { platform, readFileSync: fsImpl.readFileSync.bind(fsImpl) })
    : probeDataDirFilesystem(dataDir, { platform, readFileSync: fsImpl.readFileSync.bind(fsImpl) })
  if (!filesystem.supported) {
    throw new InstanceLockError(
      LOCK_ERROR_CODES.LOCK_UNSUPPORTED_FILESYSTEM,
      `数据目录 ${dataDir} 位于不受支持的共享/网络文件系统（${filesystem.type || 'unknown'}，挂载点 ${filesystem.mountPoint || 'unknown'}），拒绝启动`,
      { dataDir, filesystem }
    )
  }
  const lockDir = path.join(dataDir, INSTANCE_LOCK_DIR_NAME)
  const inspected = inspectExistingLock(lockDir, { fsImpl })
  if (inspected.kind === 'invalid') {
    if (inspected.code === LOCK_ERROR_CODES.LOCK_OWNER_MISSING && isLockDirFresh(fsImpl, lockDir, Date.now())) {
      // 另一实例正在获取锁（mkdir 与 owner.json 落盘之间的窗口）：预检不阻断，交由获取阶段等待并复核
      return { ok: true, dataDir, lockDir, filesystem, existingLock: { kind: 'initializing' } }
    }
    throw new InstanceLockError(inspected.code, inspected.message, inspected.details || { lockDir })
  }
  return { ok: true, dataDir, lockDir, filesystem, existingLock: inspected.kind === 'valid' ? { kind: 'valid', pid: inspected.record.pid, hostname: inspected.record.hostname } : { kind: 'absent' } }
}
