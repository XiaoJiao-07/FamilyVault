/**
 * 严格目录持久化工具（第二十五阶段抽取，供数据库恢复与媒体备份/恢复共用）。
 *
 * 语义：
 * - `syncDirectoryStrict()` 对目录句柄执行真实 fsync，open/fsync/close 任一步失败都抛出
 *   带 `directorySyncFailed` 标记的错误，不吞错、不降级为 best-effort；
 * - `ensureDirectoryDurableSync()` 递归创建目录，并对本次新建的每一级目录按其创建顺序
 *   逐一确认目录项持久化（父目录 fsync → 各新建目录 fsync），任一步失败抛错。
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
    if (fd != null) { try { fsImpl.closeSync(fd) } catch { /* ignore */ } }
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

function pathExistsStrict(fsImpl, target) {
  try {
    fsImpl.lstatSync(target)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    const wrapped = new Error(`inspect directory failed: ${error?.message || error}`)
    wrapped.code = error?.code || 'EDIRINSPECT'
    wrapped.cause = error
    wrapped.directoryInspectFailed = true
    wrapped.directorySyncFailed = false
    wrapped.directorySyncUnsupported = false
    wrapped.directoryTarget = target
    throw wrapped
  }
}

/**
 * 递归确保目录存在，并严格持久化本次新建的目录项。
 *
 * 顺序：先按自上而下找出缺失目录链 [top, ..., destDir]，递归 mkdir 后依次执行
 *   fsync(parent(top)) → fsync(top) → ... → fsync(destDir)
 * 这样每一级新建目录在其父目录中的目录项都获得持久化确认，最后 destDir 自身也完成 fsync；
 * 调用方随后在 destDir 内创建文件时，还必须在落位后再次对 destDir 执行 `syncDirectoryStrict()`。
 *
 * 已存在目录不重复执行目录 created 持久化（调用方仍需在文件落位后同步该目录）。
 * 返回 `{ ok: true, createdDirectories }`；失败抛出（目录 fsync 失败保留 directorySync* 标记）。
 */
export function ensureDirectoryDurableSync(fsImpl, dirPath, options = {}) {
  const resolved = path.resolve(dirPath)
  const missing = []
  const parseRoot = path.parse(resolved).root
  let current = resolved
  for (;;) {
    if (pathExistsStrict(fsImpl, current)) break
    missing.push(current)
    const parent = path.dirname(current)
    if (parent === current || current === parseRoot) break
    current = parent
  }
  const createdDirectories = missing.reverse()

  try {
    fsImpl.mkdirSync(resolved, { recursive: true })
  } catch (error) {
    const wrapped = new Error(`创建目录失败: ${error?.message || error}`)
    wrapped.code = error?.code || 'EDIRMKDIR'
    wrapped.cause = error
    wrapped.directoryCreateFailed = true
    wrapped.directorySyncFailed = false
    wrapped.directorySyncUnsupported = false
    wrapped.directoryTarget = resolved
    throw wrapped
  }

  if (createdDirectories.length === 0) return { ok: true, createdDirectories }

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
  return { ok: true, createdDirectories }
}
