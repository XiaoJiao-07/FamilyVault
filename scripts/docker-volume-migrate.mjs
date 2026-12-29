#!/usr/bin/env node
/**
 * FamilyVault 既有 root-owned 数据卷显式迁移（第二十八/二十九/三十/三十一/三十二阶段）
 *
 * 只能在服务停止后、由运维显式执行（容器内 root 用户）：
 *   docker run --rm --user root \
 *     -e FAMILYVAULT_MIGRATION_HELPER=1 -e FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1 \
 *     -v familyvault-data:/app/data -v familyvault-backup:/backup \
 *     <image> node scripts/docker-volume-migrate.mjs \
 *     --data-dir /app/data --backup-dir /backup \
 *     --expected-uid 10001 --expected-gid 10001 --yes
 *
 * 安全约束：
 * - 不在容器启动时执行；入口脚本只做只读权限检查，权限不足直接失败；
 * - 迁移前以 realpath/lstat 逐级校验数据目录与备份目录（拒绝符号链接、祖先符号链接、
 *   真实路径嵌套、不安全备份目录权限、与数据卷未独立挂载），任何不满足都在数据修改前拒绝；
 * - 备份严格持久化：每个备份文件写入后 fsync + 严格 close；备份目录及新建子目录 fsync；
 *   MANIFEST.json 与 BACKUP_VERIFIED.json 采用「临时文件写入 → 文件 fsync → 严格 close →
 *   原子 rename → 父目录 fsync」；全部持久化完成前禁止 applyOwnership() 修改原始数据；
 * - 迁移标记严格持久化：完整写入 → fsync → 严格 close → 设置 UID/GID 与权限 → 原子 rename →
 *   父目录 fsync；rename 后发生失败时清理本次新建标记并回滚属主，绝不误删既有成功标记；
 * - 权限元数据严格持久化（第三十一阶段）：普通文件 chown/chmod 后分别严格 fsync 文件并检查
 *   close；所有目录（含根目录）chown/chmod 后严格 fsync；全部文件与目录元数据同步完成前，
 *   不得提交迁移成功标记；
 * - 回滚严格持久化（第三十一阶段）：恢复每个文件/目录的 UID/GID/mode 后严格 fsync（含根目录），
 *   fsync/close 失败一律报告 rollback-incomplete；区分 rollback-complete、cleanup-failed 与
 *   rollback-incomplete；
 * - 迁移标记删除严格持久化（第三十一阶段）：unlink 后必须严格 fsync 父目录；unlink 成功但父目录
 *   fsync 失败必须报告清理失败，绝不报告成功；失败路径绝不误删既有成功标记；
 * - 迁移锁记录 PID、创建时间与随机 nonce，写入后 fsync 并校验读回内容；异常中断残留的陈旧锁可被安全重试恢复，
 *   接管采用「rename 隔离 → 比对内容 → 独占创建」避免并发接管误删活动锁；
 * - 路径与 TOCTOU 约束（第三十二阶段）：POSIX 上权限迁移/回滚通过 O_NOFOLLOW(+O_DIRECTORY) 打开 fd，
 *   校验 fstat dev/ino 与 lstat 一致后使用 fchown/fchmod/fsync/close，阻断 lstat 与实际修改之间的符号链接/替换竞争；
 *   Windows NTFS 无 POSIX 权限位仍保留路径实现（残余竞争见 RUNBOOK 第 25 节）；标记临时文件以 O_EXCL 创建并在
 *   关闭前通过 fd 设置属主/权限；Linux 挂载表同时校验设备与挂载根路径，拒绝同设备嵌套挂载造成的备份/数据重叠；
 * - 明确区分迁移成功、成功但清理失败、失败清理失败、失败且回滚成功、失败且回滚不完整、前置拒绝；
 * - 回滚不完整或清理失败时输出可执行人工恢复步骤；保留独立备份，不自动删除原始数据。
 *
 * 故障注入仅供 CI 验收：需同时设置环境变量 FAMILYVAULT_MIGRATION_FAULT_INJECTION=1
 * 与显式 --fault <name>；生产环境不得设置该变量。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { syncDirectoryStrict } from '../server/src/utils/durableDirectorySync.js'

export const DEFAULT_UID = 10001
export const DEFAULT_GID = 10001
export const MIGRATION_MARKER = 'familyvault-volume-migrated.json'
export const LOCK_FILE = '.familyvault-migration.lock'
export const FAULT_INJECTION_ENV = 'FAMILYVAULT_MIGRATION_FAULT_INJECTION'

export const MIGRATION_STATUS = {
  SUCCESS: 'migration-success',
  SUCCESS_CLEANUP_FAILED: 'migration-success-cleanup-failed',
  FAILED_ROLLBACK_SUCCESS: 'migration-failed-rollback-success',
  FAILED_ROLLBACK_NOT_NEEDED: 'migration-failed-rollback-not-needed',
  FAILED_ROLLBACK_INCOMPLETE: 'migration-failed-rollback-incomplete',
  FAILED_CLEANUP_FAILED: 'migration-failed-cleanup-failed',
  PREFLIGHT_REJECTED: 'migration-preflight-rejected'
}

/** 回滚状态：明确区分回滚完整、清理失败与回滚不完整。 */
export const ROLLBACK_STATUS = {
  NOT_NEEDED: 'not-needed',
  COMPLETE: 'rollback-complete',
  CLEANUP_FAILED: 'cleanup-failed',
  INCOMPLETE: 'rollback-incomplete'
}

export const FAULT_NAMES = new Set([
  'backup-file-fsync',
  'backup-file-close',
  'backup-dir-fsync',
  'manifest-write',
  'manifest-fsync',
  'manifest-close',
  'backup-verified-write',
  'backup-verified-fsync',
  'backup-verified-close',
  'marker-create',
  'marker-write',
  'marker-fsync',
  'marker-close',
  'marker-chown',
  'marker-chmod',
  'marker-parent-fsync',
  'marker-unlink',
  'marker-unlink-parent-fsync',
  'lock-unlink',
  'ownership-midway',
  'ownership-file-chown-fsync',
  'ownership-file-chmod-fsync',
  'ownership-file-close',
  'ownership-dir-fsync',
  'ownership-dir-close',
  'rollback-failure',
  'rollback-file-fsync',
  'rollback-file-close',
  'rollback-dir-fsync',
  'rollback-dir-close',
  'interrupt-after-backup',
  'interrupt-before-marker-commit',
  'interrupt-after-ownership',
  'interrupt-during-marker-unlink',
  'interrupt-during-rollback'
])

export function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new Error(`未知参数：${token}`)
    const key = token.slice(2)
    if (key === 'yes') {
      options.yes = true
      continue
    }
    const value = argv[i + 1]
    if (!value || value.startsWith('--')) throw new Error(`参数 ${token} 缺少值`)
    options[key] = value
    i += 1
  }
  if (!options['data-dir']) throw new Error('必须提供 --data-dir')
  if (!options['backup-dir']) throw new Error('必须提供 --backup-dir')
  if (options.yes !== true) throw new Error('必须显式提供 --yes 确认已停止服务并了解迁移后果')
  if (options.fault !== undefined) {
    if (process.env[FAULT_INJECTION_ENV] !== '1') {
      throw new Error('--fault 仅允许在受控故障注入验收环境使用')
    }
    if (!FAULT_NAMES.has(options.fault)) throw new Error(`未知的故障注入点：${options.fault}`)
  }
  return {
    dataDir: path.resolve(options['data-dir']),
    backupDir: path.resolve(options['backup-dir']),
    expectedUid: numberOption(options['expected-uid'], DEFAULT_UID),
    expectedGid: numberOption(options['expected-gid'], DEFAULT_GID),
    fault: options.fault || null
  }
}

function numberOption(raw, fallback) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw new Error(`无效的 UID/GID：${raw}`)
  return value
}

/** 严格检查 close 结果：保留首个失败原因，close 失败同样视为持久化失败。 */
function closeFdStrict(fsImpl, fd, primaryError = null) {
  let closeError = null
  try {
    fsImpl.closeSync(fd)
  } catch (error) {
    closeError = error
  }
  if (primaryError) throw primaryError
  if (closeError) throw closeError
}

function setStage(state, stage) {
  if (!state) return
  state.stage = stage
  if (state.inCleanup) state.cleanupStage = stage
}

function writeAllSync(fd, buffer, fsImpl) {
  let offset = 0
  while (offset < buffer.length) {
    const written = fsImpl.writeSync(fd, buffer, offset, buffer.length - offset)
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error('文件写入未推进，无法保证完整写入')
    }
    offset += written
  }
  if (offset !== buffer.length) throw new Error('文件写入不完整')
}

/**
 * 严格持久化写入：完整写入 → fsync →（可选）fd 级属主/权限 + 元数据 fsync → 严格 close。
 * 调用方应先建临时文件；任一步失败都抛出，绝不吞掉 close 失败。
 * ownership 通过已打开的 fd 设置（避免 close 后按路径 chown 被符号链接替换劫持），
 * 且仅在 fd 仍指向本次独占创建的文件时生效。
 */
export function durableWriteFile(filePath, data, fsImpl = fs, { mode = 0o600, state = null, stage = 'durable-write', ownership = null } = {}) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data)
  setStage(state, `${stage}:write`)
  const fd = fsImpl.openSync(filePath, 'wx', mode)
  let primary = null
  try {
    writeAllSync(fd, buffer, fsImpl)
    setStage(state, `${stage}:fsync`)
    fsImpl.fsyncSync(fd)
    if (ownership) {
      setStage(state, `${stage}:chown`)
      if (typeof fsImpl.fchownSync === 'function') fsImpl.fchownSync(fd, ownership.uid, ownership.gid)
      else fsImpl.chownSync(filePath, ownership.uid, ownership.gid)
      setStage(state, `${stage}:chmod`)
      if (typeof fsImpl.fchmodSync === 'function') fsImpl.fchmodSync(fd, ownership.mode)
      else fsImpl.chmodSync(filePath, ownership.mode)
      setStage(state, `${stage}:meta-fsync`)
      fsImpl.fsyncSync(fd)
    }
    setStage(state, `${stage}:close`)
  } catch (error) {
    primary = error
  }
  closeFdStrict(fsImpl, fd, primary)
}

/** 严格持久化复制：分块读取 → 完整写入 → fsync → 严格 close；源 fd close 同样严格检查。 */
export function copyFileDurable(src, dest, fsImpl = fs, { mode = 0o600, state = null, stage = 'backup-file' } = {}) {
  const srcFd = fsImpl.openSync(src, 'r')
  let primary = null
  try {
    const destFd = fsImpl.openSync(dest, 'wx', mode)
    let destPrimary = null
    try {
      const chunk = Buffer.allocUnsafe(64 * 1024)
      setStage(state, `${stage}:write`)
      while (true) {
        const read = fsImpl.readSync(srcFd, chunk, 0, chunk.length, null)
        if (read === 0) break
        if (read < 0) throw new Error(`备份文件读取异常：${src}`)
        writeAllSync(destFd, chunk.subarray(0, read), fsImpl)
      }
      setStage(state, `${stage}:fsync`)
      fsImpl.fsyncSync(destFd)
      setStage(state, `${stage}:close`)
    } catch (error) {
      destPrimary = error
    }
    closeFdStrict(fsImpl, destFd, destPrimary)
  } catch (error) {
    primary = error
  }
  closeFdStrict(fsImpl, srcFd, primary)
}

/** 严格目录 fsync：POSIX 用 O_RDONLY|O_DIRECTORY，Windows 用 O_RDWR（FlushFileBuffers）。 */
export function fsyncDirStrict(dirPath, fsImpl = fs, state = null, stage = 'dir-fsync') {
  setStage(state, stage)
  return syncDirectoryStrict(fsImpl, dirPath)
}

/**
 * 严格同步普通文件（权限元数据持久化）：
 * open('r+'，Windows 只读句柄 FlushFileBuffers 会 EPERM) → fsync → 严格检查 close 结果。
 * open/fsync/close 任一步失败均抛出，不吞错、不降级。
 */
export function fsyncFileStrict(filePath, fsImpl = fs, state = null, stage = 'file-fsync') {
  setStage(state, stage)
  // POSIX 使用 O_NOFOLLOW 阻断末级符号链接替换；Windows 只读句柄 FlushFileBuffers 会 EPERM，保留 'r+'
  const flags = process.platform === 'win32'
    ? 'r+'
    : ((fsImpl.constants || fs.constants).O_RDONLY | ((fsImpl.constants || fs.constants).O_NOFOLLOW || 0))
  const fd = fsImpl.openSync(filePath, flags)
  let primary = null
  try {
    setStage(state, `${stage}:fsync`)
    fsImpl.fsyncSync(fd)
    setStage(state, `${stage}:close`)
  } catch (error) {
    primary = error
  }
  closeFdStrict(fsImpl, fd, primary)
}

/** 创建缺失目录并逐级 fsync 新建目录及其父目录，确保目录项持久化。 */
export function mkdirDurable(dirPath, fsImpl = fs, state = null, stage = 'mkdir') {
  const chain = inspectPathChain(dirPath, fsImpl)
  const missing = chain.missing.filter(item => item !== chain.root)
  setStage(state, `${stage}:mkdir`)
  fsImpl.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  const targets = missing.length ? [path.dirname(missing[0]), ...missing] : []
  for (const target of targets) {
    fsyncDirStrict(target, fsImpl, state, `${stage}:fsync:${path.basename(target)}`)
  }
}

/**
 * 原子持久化 JSON 提交：临时文件写入 → 文件 fsync → 严格 close →
 * 可选 chown/chmod → 原子 rename → 父目录 fsync。失败时清理本次临时文件。
 */
function commitDurableJson(filePath, payload, fsImpl, state, {
  stage = 'durable-json',
  mode = 0o600,
  ownership = null,
  tempPath = null
} = {}) {
  const targetTempPath = tempPath || `${filePath}.tmp-${crypto.randomBytes(6).toString('hex')}`
  try {
    durableWriteFile(targetTempPath, JSON.stringify(payload, null, 2), fsImpl, { mode, state, stage, ownership })
    if (state && state.markerTempPath === targetTempPath) state.markerTempStatus = 'created'
    setStage(state, `${stage}:rename`)
    fsImpl.renameSync(targetTempPath, filePath)
    // rename 已发生但父目录尚未 fsync：立即记录真实文件状态，
    // 使后续失败清理能够安全移除本次新建的正式标记并回滚属主。
    if (state && state.markerTempPath === targetTempPath) {
      state.markerRenamedByThisRun = true
      state.markerStatus = 'present'
      state.markerTempStatus = 'renamed'
    }
    fsyncDirStrict(path.dirname(filePath), fsImpl, state, `${stage}:parent-fsync`)
    return targetTempPath
  } catch (error) {
    const failureStage = state ? state.stage : null
    let unlinked = false
    try {
      fsImpl.unlinkSync(targetTempPath)
      unlinked = true
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        if (state) state.cleanupErrors.push(`${stage}-temp-unlink:${cleanupError.code || cleanupError.message}`)
        if (state && state.markerTempPath === targetTempPath) state.markerTempStatus = 'cleanup-failed'
      }
    }
    if (unlinked) {
      try {
        // 删除临时文件后同样严格 fsync 父目录，确保删除持久化
        fsyncDirStrict(path.dirname(targetTempPath), fsImpl, state, `${stage}-temp-unlink-parent-fsync`)
        if (state && state.markerTempPath === targetTempPath) state.markerTempStatus = 'removed'
      } catch (fsyncError) {
        if (state) state.cleanupErrors.push(`${stage}-temp-unlink-parent-fsync:${fsyncError.code || fsyncError.message}`)
        if (state && state.markerTempPath === targetTempPath) state.markerTempStatus = 'cleanup-failed'
      }
    }
    if (state && failureStage) state.stage = failureStage
    throw error
  }
}

/** 构造可追踪 fd 与 stage 的虚拟 fs，用于受控故障注入（fsync / close / write）。 */
function instrumentFs(fsImpl, faults, state) {
  const base = typeof faults.wrapFs === 'function' ? faults.wrapFs(fsImpl, state) : fsImpl
  if (typeof faults.beforeFsync !== 'function' &&
      typeof faults.beforeClose !== 'function' &&
      typeof faults.beforeWrite !== 'function') {
    return base
  }
  const fdTargets = new Map()
  return {
    ...base,
    openSync(target, flags, ...rest) {
      const fd = base.openSync(target, flags, ...rest)
      fdTargets.set(fd, { target: path.resolve(target), flags })
      return fd
    },
    fsyncSync(fd) {
      if (typeof faults.beforeFsync === 'function') {
        faults.beforeFsync({ fd, ...(fdTargets.get(fd) || {}), stage: state.stage })
      }
      return base.fsyncSync(fd)
    },
    closeSync(fd) {
      const meta = fdTargets.get(fd) || {}
      if (typeof faults.beforeClose === 'function') {
        try {
          faults.beforeClose({ fd, ...meta, stage: state.stage })
        } catch (error) {
          fdTargets.delete(fd)
          // 故障注入不泄漏 OS 句柄（尤其 Windows 文件锁），但向调用方报告 close 失败
          try { base.closeSync(fd) } catch { /* 已保留注入错误 */ }
          throw error
        }
      }
      try {
        return base.closeSync(fd)
      } finally {
        fdTargets.delete(fd)
      }
    },
    writeSync(fd, buffer, offset, length, position) {
      if (typeof faults.beforeWrite === 'function') {
        faults.beforeWrite({ fd, ...(fdTargets.get(fd) || {}), stage: state.stage }, base)
      }
      return base.writeSync(fd, buffer, offset, length, position)
    }
  }
}

export function isInside(child, parent) {
  const rel = path.relative(parent, child)
  // 仅当相对路径不是父级本身、且不以 ".." 段开头时视为位于内部；
  // 合法名称以 ".." 开头的子项（如 "..foo"）不得被误判为越界（P3-3）。
  if (rel === '') return true
  if (rel === '..') return false
  if (rel.startsWith(`..${path.sep}`)) return false
  if (path.isAbsolute(rel)) return false
  return true
}

export function assertBackupLocation(dataDir, backupDir) {
  if (isInside(backupDir, dataDir)) throw new Error('备份目录不得位于数据目录内部，否则迁移会污染备份')
  if (isInside(dataDir, backupDir)) throw new Error('数据目录不得位于备份目录内部')
  if (dataDir === backupDir) throw new Error('数据目录与备份目录不得相同')
}

/**
 * 逐级 lstat 路径组件：任何祖先或末级为符号链接都记录，不能只依赖 path.resolve。
 */
export function inspectPathChain(targetPath, fsImpl = fs) {
  const resolved = path.resolve(targetPath)
  const root = path.parse(resolved).root
  const rel = resolved.slice(root.length)
  const segments = rel ? rel.split(path.sep).filter(Boolean) : []
  const chain = [{ path: root, isRoot: true }]
  let current = root
  for (const segment of segments) {
    current = path.join(current, segment)
    chain.push({ path: current, isRoot: false })
  }
  const symlinks = []
  const missing = []
  for (const item of chain) {
    let stat
    try {
      stat = fsImpl.lstatSync(item.path)
    } catch (error) {
      if (error.code === 'ENOENT') {
        missing.push(item.path)
        continue
      }
      throw error
    }
    if (stat.isSymbolicLink()) symlinks.push(item.path)
  }
  return { resolved, root, chain, symlinks, missing, exists: missing.length === 0 }
}

function realPathOf(targetPath, fsImpl) {
  return typeof fsImpl.realpathSync?.native === 'function'
    ? fsImpl.realpathSync.native(targetPath)
    : fsImpl.realpathSync(targetPath)
}

/**
 * Linux 挂载表解析：用于判断数据卷与备份卷是否真正是独立挂载点。
 * 第三十二阶段补充 dev（major:minor）与挂载根路径（mount root），
 * 用于识别「同一设备上嵌套/相同的挂载根」导致的备份/数据重叠。
 */
export function parseMountInfo(text) {
  const mounts = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    // mountID parentID major:minor root mountPoint ...
    if (fields.length < 5) continue
    const id = Number(fields[0])
    const mountPoint = fields[4].replace(/\\040/g, ' ')
    const dev = fields[2]
    const mountRoot = fields[3].replace(/\\040/g, ' ')
    if (Number.isInteger(id)) mounts.push({ id, dev, root: mountRoot, mountPoint })
  }
  return mounts
}

/** 判断两个挂载根路径是否相同或存在包含关系（同设备时意味着挂载视图重叠）。 */
function mountRootsOverlap(a, b) {
  if (!a || !b) return false
  const isNested = (child, parent) => {
    if (parent === '/') return true
    return child === parent || child.startsWith(`${parent}/`)
  }
  return isNested(a, b) || isNested(b, a)
}

function longestMount(mounts, realPath) {
  let best = null
  for (const mount of mounts) {
    if (isInside(realPath, mount.mountPoint) && (!best || mount.mountPoint.length > best.mountPoint.length)) {
      best = mount
    }
  }
  return best
}

/**
 * 备份目录真实路径安全检查：在任何数据修改前调用。
 * 覆盖：末级/祖先符号链接、真实路径嵌套、不安全权限、非独立挂载（Linux 容器）。
 */
export function assertBackupRealPaths(dataDir, backupDir, fsImpl = fs, { requireIndependentMounts = null } = {}) {
  assertBackupLocation(dataDir, backupDir)
  const dataChain = inspectPathChain(dataDir, fsImpl)
  const backupChain = inspectPathChain(backupDir, fsImpl)
  if (backupChain.symlinks.length) {
    throw new Error(`备份目录路径包含符号链接，拒绝迁移：${backupChain.symlinks.join(' -> ')}`)
  }
  if (dataChain.symlinks.length) {
    throw new Error(`数据目录路径包含符号链接，拒绝迁移：${dataChain.symlinks.join(' -> ')}`)
  }
  if (!backupChain.exists) throw new Error(`备份目录不存在：${backupDir}`)
  if (!dataChain.exists) throw new Error(`数据目录不存在：${dataDir}`)

  const dataStat = fsImpl.lstatSync(dataDir)
  const backupStat = fsImpl.lstatSync(backupDir)
  if (!dataStat.isDirectory()) throw new Error('数据目录不是真实目录')
  if (!backupStat.isDirectory()) throw new Error('备份目录不是真实目录')

  const realData = realPathOf(dataDir, fsImpl)
  const realBackup = realPathOf(backupDir, fsImpl)
  if (realData === realBackup) throw new Error('数据目录与备份目录解析为同一真实路径')
  if (isInside(realBackup, realData)) throw new Error('备份目录真实路径位于数据目录内部')
  if (isInside(realData, realBackup)) throw new Error('数据目录真实路径位于备份目录内部')
  // 第四十七阶段：64 位文件索引（Windows ReFS/NTFS 等场景 lstat().ino 常 > 2^53）转为 JS Number 时会发生
  // IEEE-754 低比特舍入，两个不同目录的 Number(ino) 可能因精度损失相等（本机全量并行测试实测误报一次，
  // 隔离连跑 15 次均正常）。当且仅当 ino 为非安全整数且 Number 值相同时，追加 bigint 精确比对复核：
  // 既不因浮点精度损失误拒两个独立目录，也绝不放行真实同一文件系统对象。
  let sameFsObject = dataStat.dev === backupStat.dev && dataStat.ino === backupStat.ino
  if (sameFsObject && (!Number.isSafeInteger(dataStat.ino) || !Number.isSafeInteger(backupStat.ino))) {
    const bigData = fsImpl.lstatSync(dataDir, { bigint: true })
    const bigBackup = fsImpl.lstatSync(backupDir, { bigint: true })
    sameFsObject = bigData.dev === bigBackup.dev && bigData.ino === bigBackup.ino
  }
  if (sameFsObject) {
    throw new Error('备份目录与数据目录指向同一文件系统对象')
  }

  const backupMode = backupStat.mode & 0o7777
  // Windows NTFS 不映射 POSIX 组/其他写位（stat.mode 恒为 0o666），改以可写属性与非只读校验；
  // POSIX（Linux/macOS）仍严格禁止组/其他写权限。
  if (process.platform === 'win32') {
    if (backupMode & 0o111) {
      throw new Error(`备份目录权限不安全：0o${(backupMode & 0o777).toString(8)}（禁止执行属性）`)
    }
    fsImpl.accessSync(backupDir, fsImpl.constants.W_OK)
  } else {
    if ((backupMode & 0o022) !== 0) {
      throw new Error(`备份目录权限不安全：0o${(backupMode & 0o777).toString(8)}（禁止组/其他写权限）`)
    }
    if (typeof process.getuid === 'function' && backupStat.uid !== process.getuid()) {
      throw new Error(`备份目录属主非当前迁移用户：${backupStat.uid} != ${process.getuid()}`)
    }
  }

  const needMountCheck = requireIndependentMounts === null
    ? process.env.FAMILYVAULT_REQUIRE_INDEPENDENT_MOUNTS === '1' || fsImpl.existsSync('/.dockerenv')
    : requireIndependentMounts
  let mountCheck = 'unavailable'
  if (needMountCheck) {
    const mountInfoPath = '/proc/self/mountinfo'
    if (fsImpl.existsSync(mountInfoPath)) {
      const mounts = parseMountInfo(fsImpl.readFileSync(mountInfoPath, 'utf8'))
      const mountData = longestMount(mounts, realData)
      const mountBackup = longestMount(mounts, realBackup)
      if (!mountData || !mountBackup) {
        throw new Error('无法从挂载表确认数据目录与备份目录的独立挂载点')
      }
      if (mountData.id === mountBackup.id) {
        throw new Error(`备份目录与数据目录共享同一挂载点（mountId=${mountData.id}），不是独立备份卷`)
      }
      // 同设备且挂载根存在嵌套：典型为把数据卷内子目录 bind mount 成 /backup，
      // 备份写入会落回数据卷被一同迁移/覆盖，必须在修改数据前拒绝。
      // 同设备且挂载根完全相同（非根 '/'）：两个挂载点暴露同一文件系统子树，同样拒绝；
      // 双方均为 '/' 时无法从挂载表进一步区分（记录为残余限制，见 RUNBOOK 第 25 节）。
      if (mountData.dev && mountData.dev === mountBackup.dev) {
        if (mountData.root !== mountBackup.root && mountRootsOverlap(mountData.root, mountBackup.root)) {
          throw new Error(`备份目录与数据目录挂载根重叠（dev=${mountData.dev}, dataRoot=${mountData.root}, backupRoot=${mountBackup.root}）`)
        }
        if (mountData.root === mountBackup.root && mountData.root !== '/') {
          throw new Error(`备份目录与数据目录挂载根相同（dev=${mountData.dev}, root=${mountData.root}）`)
        }
      }
      mountCheck = `independent:${mountData.id}!==${mountBackup.id}`
    } else if (requireIndependentMounts === true) {
      throw new Error('要求独立挂载校验但当前系统无 /proc/self/mountinfo')
    } else {
      mountCheck = 'unavailable-non-linux'
    }
  }

  return {
    realData,
    realBackup,
    backupMode: `0o${(backupMode & 0o777).toString(8)}`,
    backupUidGid: `${backupStat.uid}:${backupStat.gid}`,
    mountCheck
  }
}

export function hashFile(filePath, fsImpl = fs) {
  return crypto.createHash('sha256').update(fsImpl.readFileSync(filePath)).digest('hex')
}

/** 递归清点普通文件/目录；符号链接与特殊文件一律拒绝。 */
export function inventoryTree(root, fsImpl = fs, ignore = new Set([LOCK_FILE, MIGRATION_MARKER])) {
  const entries = []
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()
    const stat = fsImpl.lstatSync(current)
    const rel = path.relative(root, current) || '.'
    if (stat.isSymbolicLink()) throw new Error(`拒绝迁移符号链接：${rel}`)
    if (!stat.isDirectory() && !stat.isFile()) throw new Error(`拒绝迁移特殊文件：${rel}`)
    entries.push({
      rel,
      type: stat.isDirectory() ? 'dir' : 'file',
      uid: stat.uid,
      gid: stat.gid,
      mode: stat.mode & 0o7777,
      size: stat.isFile() ? stat.size : null,
      sha256: stat.isFile() ? hashFile(current, fsImpl) : null
    })
    if (stat.isDirectory()) {
      for (const name of fsImpl.readdirSync(current).sort()) {
        if (rel === '.' && ignore.has(name)) continue
        stack.push(path.join(current, name))
      }
    }
  }
  entries.sort((a, b) => a.rel.localeCompare(b.rel))
  return entries
}

export function manifestHash(entries) {
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

/** 迁移前后都按目标属主/mode 归一化，哈希比较只反映路径、类型、大小与文件内容。 */
export function normalizedForComparison(entries, uid, gid) {
  return entries.map(entry => ({
    ...entry,
    uid,
    gid,
    mode: entry.type === 'dir' ? 0o750 : 0o640
  }))
}

/**
 * 严格持久化备份整棵树：
 * - 每个新建目录逐级 fsync 并 fsync 其父目录（目录项持久化）；
 * - 每个文件复制后 fsync + 严格 close，并 fsync 所在目录（文件目录项持久化）；
 * - 任一步失败立即抛出，调用方在 backupPersisted=true 之前绝不修改原始数据卷。
 */
function copyTreeForBackup(root, backupRoot, entries, fsImpl, state) {
  for (const entry of entries) {
    const dest = targetFor(backupRoot, entry.rel)
    if (entry.type === 'dir') {
      mkdirDurable(dest, fsImpl, state, `backup-dir:${entry.rel}`)
      continue
    }
    const parent = path.dirname(dest)
    mkdirDurable(parent, fsImpl, state, `backup-dir:${path.relative(backupRoot, parent) || '.'}`)
    copyFileDurable(path.join(root, entry.rel), dest, fsImpl, {
      mode: 0o600,
      state,
      stage: `backup-file:${entry.rel}`
    })
    fsyncDirStrict(parent, fsImpl, state, `backup-parent-dir-fsync:${entry.rel}`)
  }
  fsyncDirStrict(backupRoot, fsImpl, state, 'backup-root-fsync')
}

function verifyBackup(backupRoot, entries, fsImpl = fs) {
  for (const entry of entries) {
    if (entry.type !== 'file') continue
    const actual = hashFile(path.join(backupRoot, entry.rel), fsImpl)
    if (actual !== entry.sha256) throw new Error(`备份校验失败：${entry.rel}`)
  }
}

function targetFor(root, rel) {
  return rel === '.' ? root : path.join(root, rel)
}

function ownershipOrder(entries, reverseDirs = true) {
  const dirs = entries.filter(e => e.type === 'dir')
  if (reverseDirs) dirs.reverse()
  return [...entries.filter(e => e.type === 'file'), ...dirs]
}

/**
 * 修改单个条目的属主/权限并严格同步其元数据：
 * - POSIX（第三十二阶段 TOCTOU 加固）：O_NOFOLLOW(+O_DIRECTORY) 打开真实目标 fd，
 *   校验 fstat 的 dev/ino/类型与打开前 lstat 一致后，使用 fchown/fchmod/fsync/close；
 *   符号链接替换（ELOOP）或文件被替换（inode 不一致）均立即失败，不会 chown/chmod 到目录外目标；
 * - 普通文件：chown → fsync → chmod → fsync → 严格 close；目录：chown → chmod → fsync → 严格 close（含根目录 `.`）；
 * - Windows NTFS：无 POSIX 属主语义，保留路径实现（fchown ENOSYS），见 RUNBOOK 第 25 节残余风险。
 */
function fdOwnershipSupported(io) {
  return process.platform !== 'win32' &&
    typeof io.fchownSync === 'function' &&
    typeof io.fchmodSync === 'function' &&
    typeof io.fstatSync === 'function'
}

function openOwnedFd(target, isDir, io, state, stage) {
  const constants = io.constants || fs.constants
  const flags = (constants.O_RDONLY || 0) |
    (constants.O_NOFOLLOW || 0) |
    (isDir ? (constants.O_DIRECTORY || 0) : 0)
  setStage(state, stage)
  return io.openSync(target, flags)
}

function applyEntryOwnership(root, entry, uid, gid, state, io) {
  const target = targetFor(root, entry.rel)
  const stat = io.lstatSync(target)
  if (stat.isSymbolicLink()) throw new Error(`迁移期间出现符号链接：${entry.rel}`)
  if (fdOwnershipSupported(io)) {
    const isFile = entry.type === 'file'
    const stage = isFile ? `ownership-file-chown:${entry.rel}` : `ownership-dir:${entry.rel}`
    const fd = openOwnedFd(target, !isFile, io, state, stage)
    let primary = null
    try {
      const opened = io.fstatSync(fd)
      if (opened.dev !== stat.dev || opened.ino !== stat.ino ||
          (isFile ? !opened.isFile() : !opened.isDirectory())) {
        throw new Error(`迁移期间条目被替换或类型改变，拒绝修改：${entry.rel}`)
      }
      if (isFile) {
        io.fchownSync(fd, uid, gid)
        setStage(state, `ownership-file-chown:${entry.rel}:fsync`)
        io.fsyncSync(fd)
        setStage(state, `ownership-file-chmod:${entry.rel}`)
        io.fchmodSync(fd, 0o640)
        setStage(state, `ownership-file-chmod:${entry.rel}:fsync`)
        io.fsyncSync(fd)
        setStage(state, `ownership-file-close:${entry.rel}`)
      } else {
        io.fchownSync(fd, uid, gid)
        io.fchmodSync(fd, 0o750)
        // 保持阶段名 ownership-dir:<rel>（含根目录 .），覆盖定向故障注入
        setStage(state, `ownership-dir:${entry.rel}`)
        io.fsyncSync(fd)
        setStage(state, `ownership-dir:${entry.rel}:close`)
      }
    } catch (error) {
      primary = error
    }
    closeFdStrict(io, fd, primary)
    return
  }
  if (entry.type === 'file') {
    io.chownSync(target, uid, gid)
    fsyncFileStrict(target, io, state, `ownership-file-chown:${entry.rel}`)
    io.chmodSync(target, 0o640)
    fsyncFileStrict(target, io, state, `ownership-file-chmod:${entry.rel}`)
  } else {
    io.chownSync(target, uid, gid)
    io.chmodSync(target, 0o750)
    fsyncDirStrict(target, io, state, `ownership-dir:${entry.rel}`)
  }
}

function applyOwnership(root, entries, uid, gid, state, io, faults = {}) {
  const ordered = ownershipOrder(entries, true)
  let index = 0
  for (const entry of ordered) {
    setStage(state, `ownership-entry:${entry.rel}`)
    if (typeof faults.beforeOwnershipEntry === 'function') {
      faults.beforeOwnershipEntry(entry, index, state)
    }
    applyEntryOwnership(root, entry, uid, gid, state, io)
    state.changedEntries += 1
    index += 1
  }
  return state.changedEntries
}

function newInterruptError(message) {
  const error = new Error(message)
  error.code = 'EINTR'
  error.cleanupInterrupted = true
  return error
}

async function cleanupCheckpoint(name, state, faults, isAborted) {
  if (typeof faults?.beforeCleanupStep === 'function') {
    await faults.beforeCleanupStep(name, state)
  }
  await new Promise(resolve => setImmediate(resolve))
  if (typeof isAborted === 'function' && isAborted()) {
    throw newInterruptError(`清理被中断：${name}`)
  }
}

/**
 * 严格持久化删除文件：unlink → 严格 fsync 父目录。
 * unlink 成功而父目录 fsync 失败必须抛出（cleanupFailure 标明失败标签），不得报告删除成功。
 */
async function unlinkDurableFile(filePath, fsImpl, state, {
  stage,
  unlinkLabel,
  fsyncLabel,
  faults = {},
  isAborted = null
}) {
  setStage(state, `${stage}:unlink`)
  try {
    fsImpl.unlinkSync(filePath)
  } catch (error) {
    if (error.code !== 'ENOENT') {
      error.cleanupFailure = unlinkLabel
      throw error
    }
  }
  try {
    await cleanupCheckpoint(`${stage}:parent-fsync`, state, faults, isAborted)
    fsyncDirStrict(path.dirname(filePath), fsImpl, state, `${stage}:parent-fsync`)
  } catch (error) {
    error.cleanupFailure = fsyncLabel
    throw error
  }
}

/**
 * 回滚权限：逐项恢复 UID/GID/mode 后严格 fsync（文件与目录，含根目录）。
 * fsync/close 失败逐项记录并报告 rollback-incomplete；不把部分回滚报告为完整回滚。
 */
async function rollbackOwnership(root, entries, state, io, faults = {}, isAborted = () => false) {
  const restored = []
  const errors = []
  const ordered = ownershipOrder(entries, true)
  let index = 0
  let interrupted = false
  for (const entry of ordered) {
    if (interrupted) break
    const target = targetFor(root, entry.rel)
    const kind = entry.type === 'file' ? 'file' : 'dir'
    try {
      setStage(state, `rollback-${kind}:${entry.rel}:ownership`)
      if (typeof faults.beforeRollbackEntry === 'function') {
        await faults.beforeRollbackEntry(entry, index, state)
      }
      await new Promise(resolve => setImmediate(resolve))
      if (typeof isAborted === 'function' && isAborted()) {
        throw newInterruptError(`回滚被中断：${entry.rel}`)
      }
      if (fdOwnershipSupported(io)) {
        const isDir = entry.type !== 'file'
        const stat = io.lstatSync(target)
        if (stat.isSymbolicLink()) throw new Error(`回滚期间出现符号链接：${entry.rel}`)
        const baseStage = `rollback-${kind}:${entry.rel}`
        const fd = openOwnedFd(target, isDir, io, state, `${baseStage}:ownership`)
        let primary = null
        try {
          const opened = io.fstatSync(fd)
          if (opened.dev !== stat.dev || opened.ino !== stat.ino ||
              (isDir ? !opened.isDirectory() : !opened.isFile())) {
            throw new Error(`回滚期间条目被替换或类型改变，拒绝修改：${entry.rel}`)
          }
          io.fchownSync(fd, entry.uid, entry.gid)
          io.fchmodSync(fd, entry.mode)
          setStage(state, `${baseStage}:fsync`)
          io.fsyncSync(fd)
          setStage(state, `${baseStage}:close`)
        } catch (error) {
          primary = error
        }
        closeFdStrict(io, fd, primary)
      } else {
        io.chownSync(target, entry.uid, entry.gid)
        io.chmodSync(target, entry.mode)
        if (entry.type === 'file') {
          fsyncFileStrict(target, io, state, `rollback-file:${entry.rel}`)
        } else {
          fsyncDirStrict(target, io, state, `rollback-dir:${entry.rel}`)
        }
      }
      restored.push(entry.rel)
    } catch (error) {
      const stage = state.stage || ''
      let phase = 'ownership'
      if (error.code === 'EINTR' || error.cleanupInterrupted) phase = 'interrupted'
      else if (error.directorySyncFailed) phase = error.directorySyncStage === 'close' ? 'fsync-close' : 'fsync'
      else if (/:close$/.test(stage)) phase = 'fsync-close'
      else if (/:fsync$/.test(stage)) phase = 'fsync'
      errors.push({ rel: entry.rel, phase, stage, error: error.code || error.message })
      if (error.code === 'EINTR' || error.cleanupInterrupted) {
        interrupted = true
        state.cleanupInterrupted = true
      }
    }
    index += 1
  }
  for (const entry of entries) {
    if (entry.type !== 'file') continue
    try {
      if (hashFile(targetFor(root, entry.rel), io) !== entry.sha256) {
        errors.push({ rel: entry.rel, phase: 'hash', error: 'hash-mismatch-after-rollback' })
      }
    } catch (error) {
      errors.push({ rel: entry.rel, phase: 'hash', error: error.code || error.message })
    }
  }
  return {
    status: errors.length ? ROLLBACK_STATUS.INCOMPLETE : ROLLBACK_STATUS.COMPLETE,
    restored: restored.length,
    total: ordered.length,
    errors,
    interrupted
  }
}

/**
 * 校验既有迁移标记与数据卷归属是否一致，避免失败清理残留的标记被误判为迁移已完成。
 * 根目录下的迁移锁与临时标记属于「清理失败」证据（由锁状态/清理错误单独报告），
 * 残留 root 属主锁不应使一个数据已完整迁移的成功标记被误判为 inconsistent。
 */
function markerOwnershipConsistent(root, uid, gid, fsImpl) {
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()
    let stat
    try {
      stat = fsImpl.lstatSync(current)
    } catch {
      return false
    }
    if (stat.isSymbolicLink()) return false
    if (!stat.isDirectory() && !stat.isFile()) return false
    if (stat.uid !== uid || stat.gid !== gid) return false
    if (stat.isDirectory()) {
      let names
      try {
        names = fsImpl.readdirSync(current)
      } catch {
        return false
      }
      for (const name of names) {
        if (current === root && (name === LOCK_FILE || name.startsWith(`${MIGRATION_MARKER}.tmp-`))) continue
        stack.push(path.join(current, name))
      }
    }
  }
  return true
}

function assertSqliteHeader(filePath, fsImpl = fs) {
  const fd = fsImpl.openSync(filePath, 'r')
  try {
    const header = Buffer.alloc(16)
    const read = fsImpl.readSync(fd, header, 0, 16, 0)
    if (read !== 16 || header.toString('latin1') !== 'SQLite format 3\0') {
      throw new Error('database.sqlite 不是有效的 SQLite 数据库文件')
    }
  } finally {
    fsImpl.closeSync(fd)
  }
}

async function checkpoint(name, state, faults, isAborted) {
  state.stage = name
  if (typeof faults.beforeStep === 'function') {
    await faults.beforeStep(name, state)
  }
  if (isAborted()) throw new Error(`迁移被信号中断：${name}`)
  await new Promise(resolve => setImmediate(resolve))
  if (isAborted()) throw new Error(`迁移被信号中断：${name}`)
}

function isPidAlive(pid, fsImpl) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function acquireLock(lockPath, io, state) {
  const nonce = crypto.randomBytes(8).toString('hex')
  const payload = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), nonce })
  const createExclusive = () => {
    const fd = io.openSync(lockPath, 'wx', 0o600)
    let primary = null
    try {
      writeAllSync(fd, Buffer.from(payload), io)
      io.fsyncSync(fd)
    } catch (error) {
      primary = error
    }
    closeFdStrict(io, fd, primary)
    let readBack = null
    try { readBack = JSON.parse(io.readFileSync(lockPath, 'utf8')) } catch { /* below */ }
    if (!readBack || readBack.pid !== process.pid || readBack.nonce !== nonce) {
      throw new Error('迁移锁写入后校验失败：锁文件内容与本次进程不一致，拒绝继续')
    }
  }
  try {
    createExclusive()
    state.lockCreated = true
    state.lockStatus = 'held'
    return
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  let existing = ''
  try { existing = io.readFileSync(lockPath, 'utf8') } catch { /* treat as stale */ }
  let meta = null
  try { meta = JSON.parse(existing) } catch { /* treat as stale */ }
  if (meta && isPidAlive(meta.pid)) {
    throw new Error(`已有活动迁移进程持有锁（pid=${meta.pid}），拒绝并发迁移`)
  }
  if (typeof process.getuid === 'function' && io.lstatSync(lockPath).uid !== process.getuid()) {
    throw new Error('迁移锁属主不是当前用户，拒绝接管')
  }
  // 原子接管：先把观察到的陈旧锁 rename 到唯一隔离名并核对内容，
  // 若 rename 得到的是别的进程刚创建的活动锁（内容不同），立即放回并拒绝，
  // 避免「读陈旧内容 → 直接 unlink」窗口误删并发迁移进程的新锁。
  const tomb = `${lockPath}.stale-${process.pid}-${nonce}`
  try {
    io.renameSync(lockPath, tomb)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let moved = null
  try { moved = io.readFileSync(tomb, 'utf8') } catch { /* ENOENT */ }
  if (existing && moved !== null && moved !== existing) {
    try {
      if (!io.existsSync(lockPath)) io.renameSync(tomb, lockPath)
    } catch { /* 保留现场并拒绝 */ }
    throw new Error('陈旧锁接管检测到并发迁移进程已创建新锁，拒绝继续')
  }
  if (moved !== null) {
    try { io.unlinkSync(tomb) } catch { /* 隔离文件清理由运维处理 */ }
  }
  try {
    createExclusive()
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('陈旧锁接管竞争失败：另一迁移进程已创建锁，拒绝并发迁移')
    throw error
  }
  state.staleLockRecovered = true
  state.lockCreated = true
  state.lockStatus = 'held'
}

export function buildManualRecoverySteps(state, options) {
  const steps = []
  const dataArg = options.dataDir === '/app/data' ? '<data-volume>:/app/data' : `${options.dataDir}:${options.dataDir}`
  const backupArg = options.backupDir === '/backup' ? '<backup-volume>:/backup' : `${options.backupDir}:${options.backupDir}`
  const helperEnv = '-e FAMILYVAULT_MIGRATION_HELPER=1 -e FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1'

  if (state.backupRoot && !state.backupPersisted) {
    steps.push(`本次备份未严格持久化（失败阶段：${state.failureStage || state.stage}），禁止将其作为恢复依据：${state.backupRoot}；确认后可由运维人工清理，脚本不会自动删除备份或原始数据。`)
  }
  if (state.rollback.status === ROLLBACK_STATUS.INCOMPLETE) {
    const failed = state.rollback.errors.map(e => `${e.rel}(${e.phase}:${e.error})`).join('、')
    steps.push(`保持服务停止；独立备份已保留于 ${state.backupRoot || options.backupDir}（含 MANIFEST.json/BACKUP_VERIFIED.json），不得删除。`)
    if (state.rollback.interrupted) steps.push('回滚过程曾被中断，后续条目未完成恢复；必须按备份逐项核对全部文件与目录。')
    steps.push(`按 MANIFEST.json 逐文件恢复原属主/权限与内容；失败项：${failed || '见回滚输出'}`)
    steps.push(`离线恢复示例：docker run --rm --user root ${helperEnv} -v ${dataArg} -v ${backupArg} <image> node -e "const fs=require('fs'),p=require('path');const b='${state.backupRoot || '/backup/<backup-dir>'}';for(const n of fs.readdirSync(b))if(!['MANIFEST.json','BACKUP_VERIFIED.json'].includes(n))fs.cpSync(p.join(b,n),p.join('/app/data',n),{recursive:true,force:true});"`)
  } else if (state.rollback.status === ROLLBACK_STATUS.CLEANUP_FAILED) {
    steps.push(`数据属主/权限回滚已完成，但清理未获得持久化确认（${state.cleanupErrors.join('；') || '见 cleanupErrors'}）；独立备份保留于 ${state.backupRoot || options.backupDir}（含 MANIFEST.json/BACKUP_VERIFIED.json），不得删除。`)
  }
  if (state.lockStatus === 'cleanup-failed') {
    steps.push(`手工清理残留迁移锁（确认无活动迁移进程后）：docker run --rm --user root ${helperEnv} -v ${dataArg} <image> node -e "require('fs').rmSync('/app/data/${LOCK_FILE}',{force:true})"`)
  }
  if (state.markerTempStatus === 'cleanup-failed' && state.markerTempPath) {
    steps.push(`手工清理残留临时标记：${state.markerTempPath}（删除后需确认父目录已持久化）`)
  }
  if (state.markerStatus === 'cleanup-failed') {
    const detail = state.markerFilePresent === true
      ? '标记文件仍存在'
      : (state.markerFilePresent === false ? '标记文件已删除但父目录 fsync 未确认' : '标记清理未确认')
    steps.push(`迁移标记清理失败（${detail}）：${state.markerPath}；不得将其视为迁移完成标记，确认数据属主/权限与独立备份后手工清理并重新执行迁移。`)
  }
  if (state.markerStatus === 'inconsistent') {
    steps.push(`检测到不一致迁移标记：${state.markerPath}（数据卷未处于迁移完成状态）；按 MANIFEST.json 与独立备份核对后手工移除该标记，再重新执行迁移。`)
  }
  if (state.cleanupInterrupted && state.markerStatus !== 'cleanup-failed' && state.rollback.status !== ROLLBACK_STATUS.INCOMPLETE) {
    steps.push('清理阶段曾被中断：请确认无残留迁移锁、临时标记或不完整回滚后再启动服务。')
  }
  steps.push(`确认数据卷属主/权限与哈希后，重新显式执行迁移：docker run --rm --user root ${helperEnv} -v ${dataArg} -v ${backupArg} <image> node scripts/docker-volume-migrate.mjs --data-dir /app/data --backup-dir /backup --expected-uid ${options.expectedUid} --expected-gid ${options.expectedGid} --yes`)
  steps.push('以固定 10001:10001 启动服务，确认日志无 FAMILYVAULT_DATA_PERMISSION / FAMILYVAULT_IDENTITY_MISMATCH，并复核 /api/upload/integrity')
  return steps
}

/**
 * 执行一次完整迁移；所有故障注入通过 faults 钩子（wrapFs / beforeStep /
 * beforeOwnershipEntry / beforeRollbackEntry / markerWritePartial）进入。
 */
export async function runMigration(options, { fsImpl = fs, faults = {}, processUid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  const state = {
    stage: 'preflight',
    failureStage: null,
    cleanupStage: null,
    inCleanup: false,
    cleanupInterrupted: false,
    status: MIGRATION_STATUS.PREFLIGHT_REJECTED,
    lockPath: null,
    lockCreated: false,
    lockStatus: 'not-created',
    markerPath: path.join(options.dataDir, MIGRATION_MARKER),
    markerTempPath: null,
    markerTempStatus: 'not-created',
    markerStatus: 'absent',
    markerFilePresent: null,
    markerCommitted: false,
    markerPreexisting: false,
    markerRenamedByThisRun: false,
    cleanupErrors: [],
    backupRoot: '',
    backupPersisted: false,
    chownStarted: false,
    changedEntries: 0,
    realPaths: null,
    staleLockRecovered: false,
    warnings: [],
    rollback: { status: ROLLBACK_STATUS.NOT_NEEDED, restored: 0, total: 0, errors: [], interrupted: false },
    manualRecovery: []
  }
  let originalEntriesForRollback = []
  let baselineManifestHashForRollback = null
  let postHashForResult = null
  let sqliteVerified = false
  let backupVerified = false
  let hashesVerified = false
  let ownershipVerified = false
  const io = instrumentFs(fsImpl, faults, state)
  let aborted = false
  let cleanupAborted = false
  let cleanupPhase = false
  const onSignal = () => {
    if (cleanupPhase) cleanupAborted = true
    else aborted = true
  }
  const handleSignals = faults.handleSignals !== false
  if (handleSignals) {
    process.on('SIGTERM', onSignal)
    process.on('SIGINT', onSignal)
  }
  let error = null
  try {
    if (processUid !== 0) {
      throw new Error('旧卷迁移必须以 root 显式执行（--user root），服务运行时不得使用 root')
    }
    if (options.expectedUid === 0 || options.expectedGid === 0) {
      // P3-3：允许显式回迁 root 的排障场景，但必须留下可见警告；非 root 服务入口随后会以 FAMILYVAULT_IDENTITY_MISMATCH 拒绝启动
      const warning = `--expected-uid/--expected-gid 含 0（root）：迁移后数据卷属主将为 root，非 root 服务启动会被权限门禁拒绝；仅限显式回迁排障场景使用`
      state.warnings.push(warning)
      console.error(`[WARN] ${warning}`)
    }
    state.realPaths = assertBackupRealPaths(options.dataDir, options.backupDir, io)
    await checkpoint('preflight-realpaths', state, faults, () => aborted)

    setStage(state, 'preflight-marker')
    // 第四十六阶段：应用实例锁（.familyvault-instance.lock）是运行时互斥状态，不属于迁移数据。
    // 存在该目录说明应用可能仍在运行或异常退出后残留实例锁；若被当作数据递归迁移会破坏锁权限/把旧属主带到新卷，
    // 导致后续服务启动被实例锁门禁拒绝（INSECURE_PERMISSIONS / HELD_OTHER_HOST）。必须在改动任何数据前拒绝迁移。
    const instanceLockDir = path.join(options.dataDir, '.familyvault-instance.lock')
    if (fsImpl.existsSync(instanceLockDir)) {
      throw new Error('数据卷存在应用实例锁目录 .familyvault-instance.lock（应用可能正在运行或异常退出残留），拒绝迁移；请先停止服务并确认实例锁已释放（见运行手册第 34 节）后再执行迁移')
    }
    if (fsImpl.existsSync(state.markerPath)) {
      state.markerPreexisting = true
      const consistent = markerOwnershipConsistent(options.dataDir, options.expectedUid, options.expectedGid, io)
      state.markerStatus = consistent ? 'present' : 'inconsistent'
      if (consistent) throw new Error('该卷已存在迁移标记，拒绝重复迁移')
      throw new Error('该卷已存在迁移标记，但数据卷未处于迁移完成状态（可能为失败清理残留），拒绝误判为已完成迁移；请按人工恢复步骤核查后处理')
    }
    state.lockPath = path.join(options.dataDir, LOCK_FILE)
    acquireLock(state.lockPath, io, state)
    await checkpoint('lock-acquired', state, faults, () => aborted)

    const databasePath = path.join(options.dataDir, 'database.sqlite')
    if (!io.existsSync(databasePath)) throw new Error('缺少 database.sqlite，拒绝迁移空卷或不完整卷')
    assertSqliteHeader(databasePath, io)
    for (const rel of ['uploads', 'media-archive']) {
      const stat = io.lstatSync(path.join(options.dataDir, rel))
      if (!stat.isDirectory()) throw new Error(`${rel} 不是真实目录，拒绝迁移`)
    }

    const originalEntries = inventoryTree(options.dataDir, io)
    originalEntriesForRollback = originalEntries
    const baselineHash = manifestHash(normalizedForComparison(originalEntries, options.expectedUid, options.expectedGid))
    baselineManifestHashForRollback = baselineHash
    const originalManifestHash = manifestHash(originalEntries)
    await checkpoint('inventory', state, faults, () => aborted)

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
    state.backupRoot = path.join(options.backupDir, `familyvault-volume-backup-${timestamp}-${crypto.randomBytes(4).toString('hex')}`)
    mkdirDurable(state.backupRoot, io, state, 'backup-root-mkdir')
    const realBackupRoot = realPathOf(state.backupRoot, io)
    if (isInside(realBackupRoot, state.realPaths.realData) || realBackupRoot === state.realPaths.realData) {
      throw new Error('备份目标真实路径落入数据目录，拒绝继续')
    }
    copyTreeForBackup(options.dataDir, state.backupRoot, originalEntries, io, state)
    verifyBackup(state.backupRoot, originalEntries, io)
    backupVerified = true
    commitDurableJson(path.join(state.backupRoot, 'MANIFEST.json'), {
      createdAt: new Date().toISOString(),
      source: options.dataDir,
      originalManifestHash,
      entries: originalEntries
    }, io, state, { stage: 'manifest' })
    commitDurableJson(path.join(state.backupRoot, 'BACKUP_VERIFIED.json'), {
      ok: true,
      createdAt: new Date().toISOString(),
      source: options.dataDir,
      manifestHash: baselineHash,
      originalManifestHash,
      entries: originalEntries.length
    }, io, state, { stage: 'backup-verified' })
    fsyncDirStrict(state.backupRoot, io, state, 'backup-final-dir-fsync')
    state.backupPersisted = true
    await checkpoint('after-backup-verified', state, faults, () => aborted)

    state.chownStarted = true
    applyOwnership(options.dataDir, originalEntries, options.expectedUid, options.expectedGid, state, io, faults)
    await checkpoint('ownership-applied', state, faults, () => aborted)

    const afterEntries = inventoryTree(options.dataDir, io)
    const postHash = manifestHash(normalizedForComparison(afterEntries, options.expectedUid, options.expectedGid))
    postHashForResult = postHash
    if (postHash !== baselineHash) throw new Error('迁移后文件内容哈希与迁移前不一致')
    hashesVerified = true
    for (const entry of afterEntries) {
      if (entry.uid !== options.expectedUid || entry.gid !== options.expectedGid) {
        throw new Error(`迁移后所有权不符：${entry.rel}`)
      }
    }
    ownershipVerified = true
    assertSqliteHeader(databasePath, io)
    sqliteVerified = true
    await checkpoint('verification', state, faults, () => aborted)

    await checkpoint('before-marker-commit', state, faults, () => aborted)

    // 严格持久化迁移标记：临时文件完整写入 → fsync → 严格 close →
    // 设置正确 UID/GID 与权限 → 原子 rename → 父目录 fsync
    state.markerTempPath = path.join(options.dataDir, `${MIGRATION_MARKER}.tmp-${crypto.randomBytes(6).toString('hex')}`)
    commitDurableJson(state.markerPath, {
      ok: true,
      migratedAt: new Date().toISOString(),
      fromUidGid: `${originalEntries[0].uid}:${originalEntries[0].gid}`,
      toUidGid: `${options.expectedUid}:${options.expectedGid}`,
      baselineManifestHash: baselineHash,
      backupDir: state.backupRoot,
      changedEntries: state.changedEntries
    }, io, state, {
      stage: 'marker',
      mode: 0o600,
      tempPath: state.markerTempPath,
      ownership: { uid: options.expectedUid, gid: options.expectedGid, mode: 0o640 }
    })
    state.markerCommitted = true
    state.markerFilePresent = true
    await checkpoint('marker-committed', state, faults, () => aborted)

    if (state.lockCreated) {
      try {
        await unlinkDurableFile(state.lockPath, io, state, {
          stage: 'lock-cleanup',
          unlinkLabel: 'lock-unlink',
          fsyncLabel: 'lock-unlink-parent-fsync',
          faults
        })
        state.lockStatus = 'removed'
      } catch (lockError) {
        state.lockStatus = 'cleanup-failed'
        state.cleanupErrors.push(`${lockError.cleanupFailure || 'lock-unlink'}:${lockError.code || lockError.message}`)
      }
    }
  } catch (caught) {
    error = caught
    if (!state.failureStage) state.failureStage = state.stage
  }

  // 失败清理：临时标记、rename 后失败的新建标记、回滚与锁清理，全部如实记录。
  // 清理阶段的信号中断会被捕获为 cleanup-failed，绝不被误报为迁移或回滚成功。
  state.inCleanup = true
  cleanupPhase = true
  try {
    if (error && state.markerTempStatus === 'created' && state.markerTempPath && io.existsSync(state.markerTempPath)) {
      try {
        await unlinkDurableFile(state.markerTempPath, io, state, {
          stage: 'marker-temp-cleanup',
          unlinkLabel: 'marker-temp-unlink',
          fsyncLabel: 'marker-temp-unlink-parent-fsync',
          faults
        })
        state.markerTempStatus = 'removed'
      } catch (cleanupError) {
        state.markerTempStatus = 'cleanup-failed'
        state.cleanupErrors.push(`${cleanupError.cleanupFailure || 'marker-temp-unlink'}:${cleanupError.code || cleanupError.message}`)
      }
    }
    // 仅清理本次运行已 rename 的正式标记；既有成功标记绝不因重复迁移被拒绝而删除。
    // 删除标记后必须严格 fsync 父目录；unlink 成功但父目录 fsync 失败按清理失败报告。
    if (error && !state.markerCommitted && state.markerRenamedByThisRun && !state.markerPreexisting) {
      try {
        await unlinkDurableFile(state.markerPath, io, state, {
          stage: 'marker-cleanup',
          unlinkLabel: 'marker-unlink',
          fsyncLabel: 'marker-unlink-parent-fsync',
          faults,
          isAborted: () => cleanupAborted
        })
        state.markerStatus = 'removed'
        state.markerRenamedByThisRun = false
      } catch (cleanupError) {
        state.markerStatus = 'cleanup-failed'
        state.cleanupErrors.push(`${cleanupError.cleanupFailure || 'marker-unlink'}:${cleanupError.code || cleanupError.message}`)
        if (cleanupError.cleanupInterrupted || cleanupError.code === 'EINTR') {
          state.cleanupInterrupted = true
          cleanupAborted = false
        }
      }
      state.markerFilePresent = io.existsSync(state.markerPath)
    }
    if (error && state.chownStarted && !state.markerCommitted) {
      try {
        state.rollback = await rollbackOwnership(options.dataDir, originalEntriesForRollback, state, io, faults, () => cleanupAborted)
      } catch (rollbackError) {
        state.rollback = {
          status: ROLLBACK_STATUS.INCOMPLETE,
          restored: 0,
          total: 0,
          errors: [{ rel: '<rollback>', phase: 'exception', stage: state.cleanupStage, error: rollbackError.code || rollbackError.message }],
          interrupted: false
        }
      }
      cleanupAborted = false
    }
    if (error && state.lockCreated && state.lockStatus !== 'removed') {
      try {
        await unlinkDurableFile(state.lockPath, io, state, {
          stage: 'lock-cleanup',
          unlinkLabel: 'lock-unlink',
          fsyncLabel: 'lock-unlink-parent-fsync',
          faults
        })
        state.lockStatus = 'removed'
      } catch (cleanupError) {
        state.lockStatus = 'cleanup-failed'
        state.cleanupErrors.push(`${cleanupError.cleanupFailure || 'lock-unlink'}:${cleanupError.code || cleanupError.message}`)
      }
    }
  } finally {
    cleanupPhase = false
    state.inCleanup = false
    if (handleSignals) {
      process.off('SIGTERM', onSignal)
      process.off('SIGINT', onSignal)
    }
  }

  // 回滚状态明确区分：rollback-complete / cleanup-failed / rollback-incomplete
  if (error && state.cleanupErrors.length > 0 &&
      (state.rollback.status === ROLLBACK_STATUS.COMPLETE || state.rollback.status === ROLLBACK_STATUS.NOT_NEEDED)) {
    state.rollback.status = ROLLBACK_STATUS.CLEANUP_FAILED
  }

  if (!error) {
    state.status = state.lockStatus === 'cleanup-failed'
      ? MIGRATION_STATUS.SUCCESS_CLEANUP_FAILED
      : MIGRATION_STATUS.SUCCESS
  } else if (state.markerCommitted) {
    state.status = MIGRATION_STATUS.SUCCESS_CLEANUP_FAILED
  } else if (state.rollback.status === ROLLBACK_STATUS.INCOMPLETE) {
    state.status = MIGRATION_STATUS.FAILED_ROLLBACK_INCOMPLETE
  } else if (state.rollback.status === ROLLBACK_STATUS.CLEANUP_FAILED) {
    state.status = MIGRATION_STATUS.FAILED_CLEANUP_FAILED
  } else if (state.rollback.status === ROLLBACK_STATUS.COMPLETE) {
    state.status = MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS
  } else {
    state.status = state.lockCreated
      ? MIGRATION_STATUS.FAILED_ROLLBACK_NOT_NEEDED
      : MIGRATION_STATUS.PREFLIGHT_REJECTED
  }

  const ok = state.status === MIGRATION_STATUS.SUCCESS
  if (!ok) state.manualRecovery = buildManualRecoverySteps(state, options)

  return {
    ok,
    status: state.status,
    code: ok ? null : (
      state.status === MIGRATION_STATUS.SUCCESS_CLEANUP_FAILED ? 'VOLUME_MIGRATION_CLEANUP_FAILED'
        : state.status === MIGRATION_STATUS.FAILED_CLEANUP_FAILED ? 'VOLUME_MIGRATION_CLEANUP_FAILED'
          : state.status === MIGRATION_STATUS.FAILED_ROLLBACK_INCOMPLETE ? 'VOLUME_MIGRATION_ROLLBACK_INCOMPLETE'
            : state.status === MIGRATION_STATUS.PREFLIGHT_REJECTED ? 'VOLUME_MIGRATION_PREFLIGHT_REJECTED'
              : 'VOLUME_MIGRATION_FAILED'
    ),
    stage: state.failureStage || state.stage,
    message: error ? error.message : (ok ? null : '迁移已完成但清理失败，需按人工恢复步骤处理残留'),
    dataDir: options.dataDir,
    backupDir: state.backupRoot || null,
    baselineManifestHash: baselineManifestHashForRollback,
    postMigrationHash: postHashForResult,
    changedEntries: state.changedEntries,
    verified: {
      sqlite: sqliteVerified,
      backup: backupVerified,
      durableBackup: state.backupPersisted,
      durableMarker: state.markerCommitted,
      hashes: hashesVerified,
      ownership: ownershipVerified,
      realPaths: Boolean(state.realPaths),
      mountCheck: state.realPaths?.mountCheck || 'unavailable'
    },
    marker: {
      name: MIGRATION_MARKER,
      status: state.markerStatus,
      tempStatus: state.markerTempStatus,
      committed: state.markerCommitted,
      filePresent: state.markerFilePresent
    },
    lock: {
      name: LOCK_FILE,
      status: state.lockStatus,
      staleLockRecovered: state.staleLockRecovered
    },
    rollback: state.rollback,
    cleanup: {
      stage: state.cleanupStage,
      interrupted: state.cleanupInterrupted,
      errors: state.cleanupErrors
    },
    cleanupErrors: state.cleanupErrors,
    warnings: state.warnings,
    manualRecovery: state.manualRecovery
  }
}

export function createFaultHooks(faultName) {
  const faults = {}
  if (!faultName) return faults
  const inject = (code, label) => {
    const err = new Error(`FAULT:${faultName} ${label}`)
    err.code = code
    return err
  }
  const stageStarts = (stage, prefixes) =>
    typeof stage === 'string' && prefixes.some(prefix => stage.startsWith(prefix))
  const triggerInterrupt = label => {
    if (typeof faults.onInterrupt === 'function') {
      faults.onInterrupt()
      return
    }
    throw inject('EINTR', label)
  }

  // 严格持久化各阶段（写入/fsync/close）的受控故障注入，按 state.stage 精确命中
  const persistenceFaults = {
    'backup-file-fsync': { hook: 'beforeFsync', prefixes: ['backup-file:'] },
    'backup-file-close': { hook: 'beforeClose', prefixes: ['backup-file:'] },
    'backup-dir-fsync': {
      hook: 'beforeFsync',
      prefixes: ['backup-dir:', 'backup-parent-dir-fsync:', 'backup-root-mkdir:fsync:', 'backup-root-fsync', 'backup-final-dir-fsync']
    },
    'manifest-write': { hook: 'beforeWrite', prefixes: ['manifest:write'] },
    'manifest-fsync': { hook: 'beforeFsync', prefixes: ['manifest:fsync'] },
    'manifest-close': { hook: 'beforeClose', prefixes: ['manifest:close'] },
    'backup-verified-write': { hook: 'beforeWrite', prefixes: ['backup-verified:write'] },
    'backup-verified-fsync': { hook: 'beforeFsync', prefixes: ['backup-verified:fsync'] },
    'backup-verified-close': { hook: 'beforeClose', prefixes: ['backup-verified:close'] },
    'marker-write': { hook: 'beforeWrite', prefixes: ['marker:write'] },
    'marker-fsync': { hook: 'beforeFsync', prefixes: ['marker:fsync'] },
    'marker-close': { hook: 'beforeClose', prefixes: ['marker:close'] },
    'marker-parent-fsync': { hook: 'beforeFsync', prefixes: ['marker:parent-fsync'] },
    'ownership-file-chown-fsync': { hook: 'beforeFsync', prefixes: ['ownership-file-chown:'] },
    'ownership-file-chmod-fsync': { hook: 'beforeFsync', prefixes: ['ownership-file-chmod:'] },
    'ownership-file-close': { hook: 'beforeClose', prefixes: ['ownership-file-'] },
    'ownership-dir-fsync': { hook: 'beforeFsync', prefixes: ['ownership-dir:'] },
    'ownership-dir-close': { hook: 'beforeClose', prefixes: ['ownership-dir:'] },
    'rollback-file-fsync': { hook: 'beforeFsync', prefixes: ['rollback-file:'] },
    'rollback-file-close': { hook: 'beforeClose', prefixes: ['rollback-file:'] },
    'rollback-dir-fsync': { hook: 'beforeFsync', prefixes: ['rollback-dir:'] },
    'rollback-dir-close': { hook: 'beforeClose', prefixes: ['rollback-dir:'] }
  }
  const rollbackPersistenceFaults = new Set([
    'rollback-file-fsync', 'rollback-file-close', 'rollback-dir-fsync', 'rollback-dir-close'
  ])
  if (rollbackPersistenceFaults.has(faultName)) {
    const { hook, prefixes } = persistenceFaults[faultName]
    faults.beforeOwnershipEntry = (entry, index) => {
      if (index === 2) throw inject('EIO', '模拟权限迁移中途失败以触发回滚')
    }
    faults[hook] = (ctx, io) => {
      if (!stageStarts(ctx.stage, prefixes)) return
      if (hook === 'beforeWrite') {
        try { io.writeSync(ctx.fd, Buffer.from('{"partial":')) } catch { /* 保留注入错误 */ }
        throw inject('EIO', `模拟${faultName}写入中途失败（stage=${ctx.stage}）`)
      }
      throw inject('EIO', `模拟${faultName}失败（stage=${ctx.stage}）`)
    }
    return faults
  }
  if (persistenceFaults[faultName]) {
    const { hook, prefixes } = persistenceFaults[faultName]
    faults[hook] = (ctx, io) => {
      if (!stageStarts(ctx.stage, prefixes)) return
      if (hook === 'beforeWrite') {
        // 真实写入部分内容后失败，模拟写入中途失败
        try { io.writeSync(ctx.fd, Buffer.from('{"partial":')) } catch { /* 保留注入错误 */ }
        throw inject('EIO', `模拟${faultName}写入中途失败（stage=${ctx.stage}）`)
      }
      throw inject('EIO', `模拟${faultName}失败（stage=${ctx.stage}）`)
    }
    return faults
  }

  if (faultName === 'marker-create') {
    faults.wrapFs = (base, state) => ({
      ...base,
      openSync(target, flags, mode) {
        if (target === state.markerTempPath) {
          throw inject('EACCES', '模拟迁移标记创建失败')
        }
        return base.openSync(target, flags, mode)
      }
    })
  } else if (faultName === 'marker-chown' || faultName === 'marker-chmod') {
    // 第三十二阶段：标记临时文件通过已打开 fd 设置属主/权限，故障注入同时覆盖 fd 与路径两种调用
    const wantChown = faultName === 'marker-chown'
    faults.wrapFs = (base, state) => {
      const fdTargets = new Map()
      const isMarkerTempPath = target => Boolean(state.markerTempPath) && path.resolve(target) === path.resolve(state.markerTempPath)
      return {
        ...base,
        openSync(target, flags, ...rest) {
          const fd = base.openSync(target, flags, ...rest)
          fdTargets.set(fd, path.resolve(target))
          return fd
        },
        closeSync(fd) {
          fdTargets.delete(fd)
          return base.closeSync(fd)
        },
        ...(wantChown ? {
          chownSync(target, uid, gid) {
            if (isMarkerTempPath(target)) throw inject('EPERM', '模拟标记 chown 失败')
            return base.chownSync(target, uid, gid)
          },
          fchownSync(fd, uid, gid) {
            const target = fdTargets.get(fd)
            if (target && isMarkerTempPath(target)) throw inject('EPERM', '模拟标记 chown 失败')
            return base.fchownSync(fd, uid, gid)
          }
        } : {
          chmodSync(target, mode) {
            if (isMarkerTempPath(target)) throw inject('EPERM', '模拟标记 chmod 失败')
            return base.chmodSync(target, mode)
          },
          fchmodSync(fd, mode) {
            const target = fdTargets.get(fd)
            if (target && isMarkerTempPath(target)) throw inject('EPERM', '模拟标记 chmod 失败')
            return base.fchmodSync(fd, mode)
          }
        })
      }
    }
  } else if (faultName === 'marker-unlink') {
    // 标记 rename 后父目录 fsync 失败触发清理；清理阶段删除标记本身失败，标记残留为证据
    faults.beforeFsync = ctx => {
      if (stageStarts(ctx.stage, ['marker:parent-fsync'])) {
        throw inject('EIO', '模拟标记父目录 fsync 失败触发清理')
      }
    }
    faults.wrapFs = (base, state) => ({
      ...base,
      unlinkSync(target) {
        if (target === state.markerPath) throw inject('EBUSY', '模拟迁移标记删除失败')
        return base.unlinkSync(target)
      }
    })
  } else if (faultName === 'marker-unlink-parent-fsync') {
    // 标记 rename 后父目录 fsync 失败触发清理；清理时 unlink 成功但父目录 fsync 失败
    faults.beforeFsync = ctx => {
      if (stageStarts(ctx.stage, ['marker:parent-fsync'])) {
        throw inject('EIO', '模拟标记父目录 fsync 失败触发清理')
      }
      if (stageStarts(ctx.stage, ['marker-cleanup:parent-fsync'])) {
        throw inject('EIO', '模拟标记删除后父目录 fsync 失败')
      }
    }
  } else if (faultName === 'interrupt-during-marker-unlink') {
    // 标记 rename 后父目录 fsync 失败触发清理；清理 unlink 成功后、父目录 fsync 前进程中断
    faults.beforeFsync = ctx => {
      if (stageStarts(ctx.stage, ['marker:parent-fsync'])) {
        throw inject('EIO', '模拟标记父目录 fsync 失败触发清理')
      }
    }
    faults.beforeCleanupStep = name => {
      if (name !== 'marker-cleanup:parent-fsync') return
      triggerInterrupt('模拟标记删除过程中进程中断')
    }
  } else if (faultName === 'interrupt-during-rollback') {
    faults.beforeOwnershipEntry = (entry, index) => {
      if (index === 2) throw inject('EIO', '模拟权限迁移中途失败以触发回滚')
    }
    faults.beforeRollbackEntry = (entry, index) => {
      if (index !== 1) return
      triggerInterrupt('模拟回滚过程中进程中断')
    }
  } else if (faultName === 'lock-unlink') {
    faults.wrapFs = (base, state) => ({
      ...base,
      unlinkSync(target) {
        if (target === state.lockPath) throw inject('EBUSY', '模拟迁移锁删除失败')
        return base.unlinkSync(target)
      }
    })
  } else if (faultName === 'ownership-midway') {
    faults.beforeOwnershipEntry = (entry, index) => {
      if (index === 2) throw inject('EIO', '模拟权限迁移中途失败')
    }
  } else if (faultName === 'rollback-failure') {
    faults.beforeOwnershipEntry = (entry, index) => {
      if (index === 2) throw inject('EIO', '模拟权限迁移中途失败')
    }
    faults.beforeRollbackEntry = (entry, index) => {
      if (index === 1) throw inject('EIO', '模拟回滚再次失败')
    }
  } else if (faultName.startsWith('interrupt-')) {
    const checkpointName = {
      'interrupt-after-backup': 'after-backup-verified',
      'interrupt-before-marker-commit': 'before-marker-commit',
      'interrupt-after-ownership': 'ownership-applied'
    }[faultName]
    faults.beforeStep = name => {
      if (name !== checkpointName) return
      triggerInterrupt('模拟信号中断')
    }
  }
  return faults
}

async function main() {
  let options = null
  try {
    options = parseArgs(process.argv.slice(2))
    const faultHooks = createFaultHooks(options.fault)
    if (options.fault && options.fault.startsWith('interrupt-')) {
      faultHooks.onInterrupt = () => process.kill(process.pid, 'SIGTERM')
    }
    const result = await runMigration(options, { faults: faultHooks })
    const output = JSON.stringify(result)
    if (result.ok) console.log(output)
    else console.error(output)
    if (!result.ok) process.exitCode = 1
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      status: MIGRATION_STATUS.PREFLIGHT_REJECTED,
      code: 'VOLUME_MIGRATION_PREFLIGHT_REJECTED',
      stage: 'preflight',
      message: error.message,
      dataDir: options?.dataDir || null,
      backupDir: null,
      marker: { name: MIGRATION_MARKER, status: 'absent', tempStatus: 'not-created', committed: false },
      lock: { name: LOCK_FILE, status: 'not-created', staleLockRecovered: false },
      rollback: { status: 'not-needed', restored: 0, total: 0, errors: [] },
      cleanupErrors: [],
      manualRecovery: []
    }))
    process.exitCode = 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
