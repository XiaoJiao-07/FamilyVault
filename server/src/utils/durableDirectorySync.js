/**
 * 严格目录持久化与目录安全保障（第二十五阶段抽取、第二十六阶段增强）。
 *
 * 语义：
 * - `syncDirectoryStrict()` 对目录句柄执行真实 fsync，open/fsync/close 任一步失败都抛出
 *   带 `directorySyncFailed` 标记的错误，不吞错、不降级为 best-effort；
 * - `ensureDirectoryDurableSync()` 递归创建目录，并对本次新建的每一级目录按其创建顺序
 *   逐一确认目录项持久化（父目录 fsync → 各新建目录 fsync），任一步失败抛错；
 * - 第二十六阶段：路径解析不再仅凭 lstat 成功即认定目录安全。逐级 lstat 检查绝对路径的
 *   每一级组件，任何符号链接（含 Windows junction）或非目录组件一律拒绝，新建后再次校验，
 *   防止备份/恢复路径通过符号链接偏离预期目录。
 *
 * 平台差异：
 * - POSIX：O_RDONLY（如可用则附带 O_DIRECTORY）打开目录后 fsync；
 * - Windows：Node/libuv 对只读目录句柄执行 fsync 返回 EPERM，因此使用 O_RDWR 打开目录句柄，
 *   fsync 映射为 FlushFileBuffers。
 * - 文件系统不支持目录 fsync 时（EINVAL/ENOTSUP/EOPNOTSUPP/ENOSYS/EPERM/EACCES/EBADF/EISDIR/EROFS）
 *   标记 `directorySyncUnsupported: true`，调用方必须 fail-closed。
 */

import fs from 'fs'
import path from 'path'

// 目录 fsync 不被支持或拒绝的错误码分类：一律按“持久化未获确认”处理。
export const DIRECTORY_FSYNC_UNSUPPORTED_CODES = new Set([
  'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EBADF', 'EISDIR', 'EPERM', 'EACCES', 'EROFS'
])

/**
 * 严格同步单个目录项（不吞错、不退化为 best-effort）。
 * 成功返回 `{ ok: true, platform }`；任何 open/fsync/close 失败都抛错，错误带：
 * - `directorySyncFailed: true`
 * - `directorySyncUnsupported`：错误码是否属于“不支持目录 fsync”
 * - `directorySyncStage`：open | fsync | close
 * - `directorySyncTarget`：目标目录路径
 * - `code`：原始错误码或 EDIRFSYNC
 */
export function syncDirectoryStrict(fsImpl, dirPath, options = {}) {
  const platform = options.platform || process.platform
  const constants = fs.constants || {}
  const flags = platform === 'win32'
    ? (typeof constants.O_RDWR === 'number' ? constants.O_RDWR : 'r+')
    : ((typeof constants.O_RDONLY === 'number' ? constants.O_RDONLY : 0) | (constants.O_DIRECTORY || 0))
  let fd = null
  let stage = 'open'
  try {
    fd = fsImpl.openSync(dirPath, flags)
    stage = 'fsync'
    fsImpl.fsyncSync(fd)
    stage = 'close'
    fsImpl.closeSync(fd)
    fd = null
    return { ok: true, platform }
  } catch (error) {
    if (fd != null) { try { fsImpl.closeSync(fd) } catch { /* 原始错误已保留 */ } }
    const code = error?.code || null
    const wrapped = new Error(`directory fsync failed during ${stage}: ${error?.message || error}`)
    wrapped.code = code || 'EDIRFSYNC'
    wrapped.cause = error
    wrapped.directorySyncFailed = true
    wrapped.directorySyncUnsupported = DIRECTORY_FSYNC_UNSUPPORTED_CODES.has(code)
    wrapped.directorySyncStage = stage
    wrapped.directorySyncTarget = dirPath
    throw wrapped
  }
}

function createSymlinkRejectedError(componentPath) {
  const wrapped = new Error(`目录路径包含符号链接，拒绝操作: ${componentPath}`)
  wrapped.code = 'ESYMLINK'
  wrapped.directorySymlinkRejected = true
  wrapped.directorySymlinkPath = componentPath
  wrapped.directoryTarget = componentPath
  wrapped.directorySyncFailed = false
  wrapped.directorySyncUnsupported = false
  wrapped.directoryNotReal = true
  return wrapped
}

function createNotDirectoryError(componentPath) {
  const wrapped = new Error(`目录路径包含非目录条目，拒绝操作: ${componentPath}`)
  wrapped.code = 'ENOTDIR'
  wrapped.directoryNotDirectory = true
  wrapped.directoryNotReal = true
  wrapped.directoryTarget = componentPath
  wrapped.directorySyncFailed = false
  wrapped.directorySyncUnsupported = false
  return wrapped
}

function createInspectFailedError(error, target) {
  const wrapped = new Error(`inspect directory failed: ${error?.message || error}`)
  wrapped.code = error?.code || 'EDIRINSPECT'
  wrapped.cause = error
  wrapped.directoryInspectFailed = true
  wrapped.directoryTarget = target
  wrapped.directorySyncFailed = false
  wrapped.directorySyncUnsupported = false
  return wrapped
}

/**
 * 逐级检查单个路径组件：必须存在且是真实目录（不能是符号链接/junction/普通文件）。
 * 不存在返回 `{ exists: false }`；其他错误抛出带诊断标记的错误。
 */
function inspectDirectoryComponent(fsImpl, componentPath) {
  let stat
  try {
    stat = fsImpl.lstatSync(componentPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false }
    throw createInspectFailedError(error, componentPath)
  }
  if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
    throw createSymlinkRejectedError(componentPath)
  }
  if (typeof stat.isDirectory === 'function' && !stat.isDirectory()) {
    throw createNotDirectoryError(componentPath)
  }
  return { exists: true, isDirectory: true, stat }
}

/**
 * 校验绝对路径链：从根到目标目录逐级 lstat。
 * - 已存在组件：必须是真实目录，符号链接/junction/非目录立即拒绝；
 * - 遇到首个缺失组件后，后续组件一并记为缺失链（不可能存在）。
 * 返回 `{ resolved, chain, missing, exists }`。
 */
function inspectDirectoryChain(fsImpl, dirPath) {
  const resolved = path.resolve(dirPath)
  const root = path.parse(resolved).root
  const remainder = resolved.slice(root.length)
  const parts = remainder.split(path.sep).filter(Boolean)
  const components = []
  let cursor = root
  for (const part of parts) {
    cursor = path.join(cursor, part)
    components.push(cursor)
  }
  const chain = [root, ...components]
  const missing = []
  let startedMissing = false
  for (const component of chain) {
    if (startedMissing) {
      missing.push(component)
      continue
    }
    const info = inspectDirectoryComponent(fsImpl, component)
    if (!info.exists) {
      startedMissing = true
      missing.push(component)
    }
  }
  return { resolved, chain, missing, exists: missing.length === 0 }
}

/**
 * 只读校验目录路径：已有层级必须全部为真实目录，拒绝符号链接/非目录。
 * `options.allowMissing !== false` 时允许尾部目录缺失（供创建前/幂等分支前校验）。
 */
export function assertDirectoryPathRealSync(fsImpl, dirPath, options = {}) {
  const info = inspectDirectoryChain(fsImpl, dirPath)
  if (info.exists) return { ok: true, resolved: info.resolved, exists: true, missing: [] }
  if (options.allowMissing === false) {
    const wrapped = new Error(`目录不存在，无法校验: ${info.resolved}`)
    wrapped.code = 'ENOENT'
    wrapped.directoryMissing = true
    wrapped.directoryTarget = info.resolved
    wrapped.directorySyncFailed = false
    wrapped.directorySyncUnsupported = false
    throw wrapped
  }
  return { ok: true, resolved: info.resolved, exists: false, missing: info.missing }
}

/**
 * 递归确保目录存在，并严格持久化本次新建的目录项。
 *
 * 顺序：先按自上而下逐级 lstat 校验（拒绝符号链接/非目录）并找出缺失目录链
 *   [top, ..., destDir] → mkdirSync(recursive) → 再次逐级校验（防止创建期间被替换为符号链接）
 *   → 依次执行 fsync(parent(top)) → fsync(top) → ... → fsync(destDir)。
 * 这样每一级新建目录在其父目录中的目录项都获得持久化确认，最后 destDir 自身也完成 fsync；
 * 调用方随后在 destDir 内创建文件时，还必须在落位后再次对 destDir 执行 `syncDirectoryStrict()`。
 *
 * 已存在目录不重复执行目录 created 持久化（调用方仍需在文件落位后同步该目录），但必须验证为真实目录。
 * 返回 `{ ok: true, createdDirectories }`；失败抛出（保留 directory* 诊断字段）。
 */
export function ensureDirectoryDurableSync(fsImpl, dirPath, options = {}) {
  const before = inspectDirectoryChain(fsImpl, dirPath)
  const createdDirectories = before.missing.slice()

  if (createdDirectories.length > 0) {
    try {
      fsImpl.mkdirSync(before.resolved, { recursive: true })
    } catch (error) {
      const wrapped = new Error(`创建目录失败: ${error?.message || error}`)
      wrapped.code = error?.code || 'EDIRMKDIR'
      wrapped.cause = error
      wrapped.directoryCreateFailed = true
      wrapped.directorySyncFailed = false
      wrapped.directorySyncUnsupported = false
      wrapped.directoryTarget = before.resolved
      throw wrapped
    }

    // 创建后再次逐级校验：确保新建/既有目录均为真实目录，未被符号链接替换。
    const after = inspectDirectoryChain(fsImpl, before.resolved)
    if (!after.exists) {
      const wrapped = new Error(`创建目录后校验失败，目录不存在: ${before.resolved}`)
      wrapped.code = 'EDIRMKDIR'
      wrapped.directoryCreateFailed = true
      wrapped.directorySyncFailed = false
      wrapped.directorySyncUnsupported = false
      wrapped.directoryTarget = before.resolved
      throw wrapped
    }

    const syncTargets = [path.dirname(createdDirectories[0]), ...createdDirectories]
    for (const target of syncTargets) {
      try {
        syncDirectoryStrict(fsImpl, target, options)
      } catch (error) {
        if (error && typeof error === 'object') {
          error.createdDirectories = createdDirectories
        }
        throw error
      }
    }
  }

  return { ok: true, createdDirectories }
}
