/**
 * 媒体文件完整性检查、归档清单、真实二进制备份与恢复（第六/七轮）。
 *
 * 设计原则：
 * - 完整性检查只读文件，不删除、不移动、不覆盖任何生产媒体文件；
 * - 新上传文件记录 SHA-256，读取/校验时可与磁盘内容逐字节比对；
 * - 历史记录 sha256 为空时报告 unverified（不伪造“已验证”）；
 * - 第七轮：备份服务真正复制二进制：先校验源文件 SHA-256，临时文件完整写入+fsync，
 *   校验临时文件哈希后用 link/EXCL 原子落位，已有目标文件绝不覆盖；备份失败明确返回失败；
 *   恢复时先校验备份哈希，再以“临时文件+校验+不覆盖”方式写回，绝不覆盖既有目标文件。
 */

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { pipeline } from 'stream/promises'
import { getUploadDir, getMediaBackupDir } from '../config/paths.js'
import {
  syncDirectoryStrict,
  ensureDirectoryDurableSync,
  assertDirectoryPathRealSync
} from '../utils/durableDirectorySync.js'

const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const COPY_CHUNK_SIZE = 64 * 1024

function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql)
  const rows = []
  try {
    stmt.bind(params)
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

export function isSafeMediaFilename(filename) {
  const name = String(filename || '')
  if (!name || name.length > 255) return false
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false
  if (name.includes('\0')) return false
  return /^[A-Za-z0-9._-]+$/.test(name)
}

/** 将媒体文件名解析到上传目录内；拒绝路径穿越与任意子路径 */
export function resolveMediaPath(uploadDir, filename) {
  if (!isSafeMediaFilename(filename)) return null
  const base = path.resolve(uploadDir)
  const full = path.resolve(base, filename)
  if (full !== path.join(base, filename)) return null
  if (!full.startsWith(base + path.sep)) return null
  return full
}

/** 流式计算文件 SHA-256（十六进制小写）；文件不存在时抛出 */
export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(filePath), hash)
  return hash.digest('hex')
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

/**
 * 检查单个媒体文件的存在性与 SHA-256 完整性。
 * status:
 *   - missing        文件不存在
 *   - unreadable     文件存在但读取/哈希失败
 *   - hash-mismatch  记录的 sha256 或 size 与磁盘不一致
 *   - size-mismatch  历史记录无 sha256，但记录的大小与磁盘不一致
 *   - ok             存在且 sha256（及 size）与记录一致
 *   - unverified     存在但历史记录没有 sha256，只能校验大小/存在性
 */
export async function inspectMediaFile(filePath, row = {}) {
  const recordedSha256 = row.sha256 ? String(row.sha256).toLowerCase() : null
  const expectedSize = row.size === null || row.size === undefined ? null : Number(row.size)

  let stat
  try {
    stat = await fs.promises.stat(filePath)
  } catch {
    return {
      exists: false,
      size: null,
      expectedSize,
      actualSha256: null,
      recordedSha256,
      status: 'missing'
    }
  }
  if (!stat.isFile()) {
    return {
      exists: false,
      size: null,
      expectedSize,
      actualSha256: null,
      recordedSha256,
      status: 'missing'
    }
  }

  let actualSha256
  try {
    actualSha256 = await sha256File(filePath)
  } catch (error) {
    return {
      exists: true,
      size: stat.size,
      expectedSize,
      actualSha256: null,
      recordedSha256,
      status: 'unreadable',
      error: error?.message || String(error)
    }
  }

  let status
  if (recordedSha256) {
    const sizeOk = expectedSize === null || stat.size === expectedSize
    status = actualSha256 === recordedSha256 && sizeOk ? 'ok' : 'hash-mismatch'
  } else if (expectedSize !== null && stat.size !== expectedSize) {
    status = 'size-mismatch'
  } else {
    status = 'unverified'
  }

  return {
    exists: true,
    size: stat.size,
    expectedSize,
    actualSha256,
    recordedSha256,
    status
  }
}

/**
 * 只读校验某家庭全部媒体记录：返回逐项结果与汇总。
 * 不会修改数据库或任何文件。
 */
export async function verifyFamilyMedia(db, familyId, options = {}) {
  const uploadDir = options.uploadDir || getUploadDir()
  const now = options.now || new Date().toISOString()
  const rows = queryAll(
    db,
    'SELECT * FROM media_files WHERE family_id = ? ORDER BY id ASC',
    [Number(familyId)]
  )
  const items = []
  for (const row of rows) {
    const filePath = resolveMediaPath(uploadDir, row.filename)
    const check = filePath
      ? await inspectMediaFile(filePath, row)
      : {
          exists: false,
          size: null,
          expectedSize: row.size ?? null,
          actualSha256: null,
          recordedSha256: row.sha256 || null,
          status: 'missing'
        }
    items.push({
      filename: row.filename,
      familyId: row.family_id,
      originalName: row.original_name,
      mimeType: row.mime_type,
      kind: row.kind,
      size: row.size,
      recordedSha256: row.sha256 || null,
      actualSha256: check.actualSha256,
      exists: check.exists,
      status: check.status
    })
  }

  const summary = {
    total: items.length,
    ok: items.filter(i => i.status === 'ok').length,
    unverified: items.filter(i => i.status === 'unverified').length,
    missing: items.filter(i => i.status === 'missing').length,
    sizeMismatch: items.filter(i => i.status === 'size-mismatch').length,
    hashMismatch: items.filter(i => i.status === 'hash-mismatch').length,
    unreadable: items.filter(i => i.status === 'unreadable').length
  }
  summary.integrityFailed = summary.missing + summary.sizeMismatch + summary.hashMismatch + summary.unreadable

  return {
    familyId: Number(familyId),
    checkedAt: now,
    summary,
    items
  }
}

/**
 * 备份/归档清单：给出每个媒体文件的可校验信息与建议的只读备份目标路径。
 * 仅生成清单，不复制、不移动、不删除生产文件。
 */
export async function buildFamilyMediaManifest(db, familyId, options = {}) {
  const uploadDir = options.uploadDir || getUploadDir()
  const now = options.now || new Date().toISOString()
  const report = await verifyFamilyMedia(db, familyId, { uploadDir, now })
  const items = report.items.map(item => ({
    filename: item.filename,
    familyId: item.familyId,
    mimeType: item.mimeType,
    kind: item.kind,
    size: item.size,
    recordedSha256: item.recordedSha256,
    actualSha256: item.actualSha256,
    exists: item.exists,
    status: item.status,
    storageKey: `uploads/${item.filename}`,
    backupRelativePath: item.recordedSha256
      ? `media-archive/${item.familyId}/${item.recordedSha256}/${item.filename}`
      : null,
    backupRequired: !item.exists || item.status !== 'ok'
  }))

  return {
    manifestVersion: 1,
    familyId: Number(familyId),
    generatedAt: now,
    sourceRoot: 'uploads/',
    backupRoot: 'media-archive/',
    items,
    summary: {
      ...report.summary,
      backupPending: items.filter(i => i.backupRequired).length
    }
  }
}

/**
 * 同步归档清单（供 familyJoin 在 SQLite 事务内生成快照，避免在事务中做文件哈希 I/O）：
 * 记录已持久化的 SHA-256、归档时存在性与磁盘大小，缺失文件明确标记，供恢复与运维发现。
 */
export function buildMediaArchiveManifest(mediaRows = [], options = {}) {
  const uploadDir = options.uploadDir || getUploadDir()
  const now = options.now || new Date().toISOString()
  const items = (mediaRows || []).map(row => {
    const recordedSha256 = row.sha256 || null
    let exists = false
    let sizeOnDisk = null
    const filePath = resolveMediaPath(uploadDir, row.filename)
    if (filePath) {
      try {
        const stat = fs.statSync(filePath)
        exists = stat.isFile()
        sizeOnDisk = exists ? stat.size : null
      } catch {
        exists = false
      }
    }
    const expectedSize = row.size === null || row.size === undefined ? null : Number(row.size)
    let status
    if (!exists) status = 'missing'
    else if (expectedSize !== null && sizeOnDisk !== expectedSize) status = 'size-mismatch'
    else status = recordedSha256 ? 'present-unverified' : 'present-unhashed'

    return {
      filename: row.filename,
      familyId: row.family_id ?? null,
      mimeType: row.mime_type ?? null,
      kind: row.kind ?? null,
      size: row.size ?? null,
      recordedSha256,
      storageKey: `uploads/${row.filename}`,
      backupRelativePath: recordedSha256
        ? `media-archive/${row.family_id}/${recordedSha256}/${row.filename}`
        : null,
      existsAtArchiveTime: exists,
      sizeAtArchiveTime: sizeOnDisk,
      status
    }
  })

  return {
    manifestVersion: 1,
    generatedAt: now,
    uploadBase: 'uploads/',
    items,
    summary: {
      total: items.length,
      existsAtArchiveTime: items.filter(i => i.existsAtArchiveTime).length,
      missing: items.filter(i => i.status === 'missing').length,
      sizeMismatch: items.filter(i => i.status === 'size-mismatch').length,
      withRecordedSha256: items.filter(i => Boolean(i.recordedSha256)).length
    }
  }
}

/* ----------------------------- 第七轮：真实媒体二进制备份与恢复 ----------------------------- */

function normalizeSha256(value) {
  const sha = String(value || '').trim().toLowerCase()
  return SHA256_HEX_RE.test(sha) ? sha : null
}

function createFileCloseError(error, target, context) {
  const wrapped = new Error(`关闭文件句柄失败（${context}）: ${error?.message || error}`)
  wrapped.code = error?.code || 'EFILECLOSE'
  wrapped.cause = error
  wrapped.fileCloseFailed = true
  wrapped.fileCloseStage = 'close'
  wrapped.fileCloseTarget = target
  wrapped.fileCloseContext = context
  wrapped.fileCloseError = wrapped.message
  wrapped.fileCloseErrorCode = wrapped.code
  return wrapped
}

/**
 * 原始业务异常必须保留：关闭/清理等次要错误仅附加诊断字段，不覆盖主动作错误。
 */
function attachSecondaryError(primaryError, secondaryError) {
  if (!primaryError || typeof primaryError !== 'object') return
  if (!Array.isArray(primaryError.secondaryErrors)) primaryError.secondaryErrors = []
  primaryError.secondaryErrors.push({
    message: secondaryError?.message || String(secondaryError),
    code: secondaryError?.code || null,
    fileCloseFailed: secondaryError?.fileCloseFailed === true || undefined,
    fileCloseTarget: secondaryError?.fileCloseTarget || undefined,
    fileCloseContext: secondaryError?.fileCloseContext || undefined
  })
  if (!primaryError.fileCloseFailed && secondaryError?.fileCloseFailed === true) {
    primaryError.fileCloseFailed = true
    primaryError.fileCloseError = secondaryError.message
    primaryError.fileCloseErrorCode = secondaryError.code || null
    primaryError.fileCloseTarget = secondaryError.fileCloseTarget || null
    primaryError.fileCloseContext = secondaryError.fileCloseContext || null
  } else if (primaryError.fileCloseFailed === true && secondaryError?.fileCloseFailed === true) {
    // 已有主 close 异常时保留首个 fileClose*，其余仅追加到 secondaryErrors
    primaryError.fileCloseFailureCount = (primaryError.fileCloseFailureCount || 1) + 1
  }
}

/**
 * 逐个关闭全部文件句柄：任一 close 失败都不能阻止后续句柄的关闭尝试。
 * 返回关闭失败列表（每个失败均带 fileCloseFailed/fileCloseTarget/code）。
 */
function closeFileHandles(fsImpl, handles) {
  const failures = []
  for (const handle of handles) {
    if (!handle || handle.fd === null || handle.fd === undefined) continue
    try {
      fsImpl.closeSync(handle.fd)
    } catch (error) {
      failures.push(createFileCloseError(error, handle.target, handle.context))
    }
  }
  return failures
}

/**
 * P2（第二十六阶段）：临时文件清理结果必须真实。
 * 仅当 unlink 调用成功时才返回 cleaned:true；任何失败（含 ENOENT）都记录失败状态与错误码，
 * 不吞错、不伪造清理成功、不触碰任何正式目标文件。
 */
function cleanupTempFileSync(fsImpl, filePath) {
  if (!filePath) return { attempted: false, cleaned: false, failed: false }
  try {
    fsImpl.unlinkSync(filePath)
    return { attempted: true, cleaned: true, failed: false }
  } catch (error) {
    return {
      attempted: true,
      cleaned: false,
      failed: true,
      absent: error?.code === 'ENOENT',
      error: error?.message || String(error),
      errorCode: error?.code || null
    }
  }
}

function tempCleanupFields(cleanup) {
  if (!cleanup || cleanup.attempted !== true) return {}
  if (cleanup.cleaned === true) return { tempCleaned: true }
  return {
    tempCleaned: false,
    tempCleanupFailed: true,
    tempCleanupError: cleanup.error,
    tempCleanupErrorCode: cleanup.errorCode,
    ...(cleanup.absent === true ? { tempAlreadyAbsent: true } : {})
  }
}

/**
 * 目标目录 fsync 失败后回滚本次刚创建的链接；回滚 unlink 失败必须记录，不得伪装成已回滚。
 * 只用于本次 linkSync 成功创建的新目标链接，绝不移除任何先前已存在的正式目标文件。
 */
function rollbackDestinationLink(fsImpl, destPath) {
  try {
    fsImpl.unlinkSync(destPath)
    return { destinationRolledBack: true, destinationRollbackFailed: false }
  } catch (error) {
    return {
      destinationRolledBack: false,
      destinationRollbackFailed: true,
      destinationRollbackError: error?.message || String(error),
      destinationRollbackErrorCode: error?.code || null
    }
  }
}

function writeAllSync(fsImpl, fd, buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const written = fsImpl.writeSync(fd, buffer, offset, buffer.length - offset)
    if (!written) throw new Error('short write while copying media')
    offset += written
  }
}

// 第二十五阶段：已移除 fsyncDirBestEffort（吞掉目录 fsync 异常的 best-effort 实现）。
// 媒体备份/恢复全部改用 utils/durableDirectorySync.js 的严格目录持久化（open/fsync/close 任一步失败均 fail-closed）。

/** 同步流式计算 SHA-256（用于同步事务路径的备份/恢复校验） */
export function sha256FileSync(filePath, fsImpl = fs) {
  const hash = crypto.createHash('sha256')
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_SIZE)
  let fd = null
  let primaryError = null
  let digest = null
  try {
    fd = fsImpl.openSync(filePath, 'r')
    for (;;) {
      const bytesRead = fsImpl.readSync(fd, buffer, 0, buffer.length, null)
      if (!bytesRead) break
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead))
    }
    digest = hash.digest('hex')
  } catch (error) {
    primaryError = error
  }
  let closeFailure = null
  if (fd !== null) {
    try {
      fsImpl.closeSync(fd)
    } catch (error) {
      closeFailure = createFileCloseError(error, filePath, 'sha256-read')
    }
  }
  if (primaryError) {
    if (closeFailure) attachSecondaryError(primaryError, closeFailure)
    throw primaryError
  }
  if (closeFailure) throw closeFailure
  return digest
}

/**
 * 复制源媒体到临时文件：写入完整、fsync 临时文件，并关闭全部句柄。
 * 关闭任一句柄失败都使操作失败；关闭失败不会阻止另一个句柄的关闭尝试，
 * 也不会覆盖先前的读写/fsync 原始异常（仅附加 fileClose* 诊断字段）。
 * 返回 `{ writtenBytes, tempCreated: true }`；失败抛出的错误带 `tempCreated` 标记。
 */
function copyToTempFileSync(sourcePath, tempPath, fsImpl) {
  let srcFd = null
  let dstFd = null
  let tempCreated = false
  let writtenBytes = 0
  let primaryError = null
  try {
    srcFd = fsImpl.openSync(sourcePath, 'r')
    dstFd = fsImpl.openSync(tempPath, 'wx', 0o600)
    tempCreated = true
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_SIZE)
    for (;;) {
      const bytesRead = fsImpl.readSync(srcFd, buffer, 0, buffer.length, null)
      if (!bytesRead) break
      const chunk = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead)
      writeAllSync(fsImpl, dstFd, chunk)
      writtenBytes += bytesRead
    }
    fsImpl.fsyncSync(dstFd)
  } catch (error) {
    primaryError = error
  }

  const closeFailures = closeFileHandles(fsImpl, [
    { fd: dstFd, target: tempPath, context: 'temp-file' },
    { fd: srcFd, target: sourcePath, context: 'source-file' }
  ])

  if (primaryError) {
    if (typeof primaryError === 'object') {
      primaryError.tempCreated = tempCreated
      if (writtenBytes > 0) primaryError.writtenBytes = writtenBytes
    }
    for (const failure of closeFailures) attachSecondaryError(primaryError, failure)
    throw primaryError
  }
  if (closeFailures.length > 0) {
    const first = closeFailures[0]
    first.tempCreated = tempCreated
    first.writtenBytes = writtenBytes
    for (const extra of closeFailures.slice(1)) attachSecondaryError(first, extra)
    throw first
  }
  return { writtenBytes, tempCreated: true }
}

function safeBackupPath(backupDir, familyId, expectedSha256, filename) {
  if (!backupDir || !isSafeMediaFilename(filename) || !SHA256_HEX_RE.test(String(expectedSha256 || ''))) return null
  const fid = Number(familyId)
  if (!Number.isInteger(fid) || fid <= 0) return null
  const base = path.resolve(String(backupDir))
  const full = path.resolve(base, String(fid), expectedSha256, filename)
  if (!full.startsWith(base + path.sep)) return null
  return full
}

function inspectExistingRegularFileSync(filePath, expectedSha256, fsImpl) {
  try {
    const stat = fsImpl.lstatSync(filePath)
    if (!stat.isFile()) return { exists: true, regular: false, matches: false, size: null, sha256: null }
    const actual = sha256FileSync(filePath, fsImpl)
    return { exists: true, regular: true, matches: actual === expectedSha256, size: stat.size, sha256: actual }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, regular: false, matches: false, size: null, sha256: null }
    return {
      exists: true,
      regular: false,
      matches: false,
      size: null,
      sha256: null,
      unreadable: true,
      error: error?.message || String(error),
      errorCode: error?.code || null,
      ...(error?.fileCloseFailed === true ? {
        fileCloseFailed: true,
        fileCloseError: error.fileCloseError || error.message,
        fileCloseErrorCode: error.fileCloseErrorCode || error.code || null,
        fileCloseTarget: error.fileCloseTarget || filePath
      } : {})
    }
  }
}

function backupRelativePathFor(familyId, sha256, filename) {
  return `media-archive/${familyId}/${sha256}/${filename}`
}

function backupFailure(status, reason, message, extra = {}) {
  return { ok: false, status, reason, message, ...extra }
}

function errorDiagnosticFields(error) {
  const details = {
    error: error?.message || String(error),
    errorCode: error?.code || null
  }
  for (const key of [
    'fileCloseFailed',
    'fileCloseError',
    'fileCloseErrorCode',
    'fileCloseTarget',
    'fileCloseContext',
    'tempCreated',
    'tempCleaned',
    'tempCleanupFailed',
    'tempCleanupError',
    'tempCleanupErrorCode',
    'tempAlreadyAbsent',
    'destinationRolledBack',
    'destinationRollbackFailed',
    'destinationRollbackError',
    'destinationRollbackErrorCode',
    'secondaryErrors'
  ]) {
    if (error?.[key] !== undefined) details[key] = error[key]
  }
  return details
}

function durabilityFailureDetails(error) {
  const details = errorDiagnosticFields(error)
  details.directorySyncFailed = error?.directorySyncFailed === true
  details.directorySyncUnsupported = error?.directorySyncUnsupported === true
  if (error?.directorySyncStage) details.directorySyncStage = error.directorySyncStage
  if (error?.directorySyncTarget) details.directorySyncTarget = error.directorySyncTarget
  if (error?.directoryCreateFailed === true) details.directoryCreateFailed = true
  if (error?.directoryInspectFailed === true) details.directoryInspectFailed = true
  if (error?.directorySymlinkRejected === true) details.directorySymlinkRejected = true
  if (error?.directorySymlinkPath) details.directorySymlinkPath = error.directorySymlinkPath
  if (error?.directoryNotDirectory === true) details.directoryNotDirectory = true
  if (error?.directoryNotReal === true) details.directoryNotReal = true
  if (error?.directoryMissing === true) details.directoryMissing = true
  return details
}

function failureDetailFields(result) {
  const fields = {}
  for (const key of [
    'error',
    'errorCode',
    'directorySyncFailed',
    'directorySyncUnsupported',
    'directorySyncStage',
    'directorySyncTarget',
    'directoryCreateFailed',
    'directoryInspectFailed',
    'directorySymlinkRejected',
    'directorySymlinkPath',
    'directoryNotDirectory',
    'directoryNotReal',
    'destinationRolledBack',
    'destinationRollbackFailed',
    'destinationRollbackError',
    'destinationRollbackErrorCode',
    'tempCleaned',
    'tempCleanupFailed',
    'tempCleanupError',
    'tempCleanupErrorCode',
    'tempAlreadyAbsent',
    'tempCreated',
    'fileCloseFailed',
    'fileCloseError',
    'fileCloseErrorCode',
    'fileCloseTarget',
    'fileCloseContext'
  ]) {
    if (result[key] !== undefined) fields[key] = result[key]
  }
  return fields
}

/**
 * 原子写入临时文件并校验后，以“绝不覆盖”的方式落位到目标路径。
 * 返回 { ok:true, created, alreadyPresent } 或 { ok:false, status, reason, message }。
 * 任何失败只清理本次创建的临时文件与本次刚创建但未获目录持久化确认的目标链接，
 * 不触碰已有目标与源文件。
 *
 * 第二十五阶段：目录持久化改为严格语义（不再 best-effort 吞错）：
 * - 新建目录层级按父目录 → 各新建目录顺序逐一严格 fsync；
 * - 硬链接落位后严格 fsync 目标目录；目录打开/fsync/close 任一步失败都返回明确失败；
 * - 目标目录 fsync 失败时回滚本次刚创建的硬链接，避免后续重复备份把未经确认的文件当 alreadyPresent 成功；
 * - 幂等命中已存在且内容一致的目标时，也必须严格 fsync 目标目录后才报告成功。
 *
 * 第二十六阶段：文件句柄关闭失败、临时文件清理失败、目标链接回滚失败均必须真实报告：
 * - 临时文件 close 失败使写入阶段明确失败；源文件 close 失败同样使读取/复制失败；
 * - 只有临时文件 unlink 成功才允许 tempCleaned:true，失败记录 tempCleanupFailed/Error/Code；
 * - 目标目录 fsync 失败后回滚链接失败记录 destinationRolledBack:false + destinationRollbackFailed/Error/Code；
 * - 落位后临时文件清理失败也不得报告成功（保留已落位目标，不删除正式目标文件）。
 */
function placeVerifiedCopySync({ sourcePath, sourceSha256, expectedSize, destPath, fsImpl, operation = 'backup' }) {
  const destDir = path.dirname(destPath)
  // 沿用既有 I/O 失败 reason（backup-io-error），并以 directorySyncFailed / directorySyncUnsupported /
  // directorySyncStage / errorCode 字段明确区分“目录持久化未获确认”，不吞错也不新增绕过路径。
  const durabilityReason = 'backup-io-error'
  const durabilityMessage = operation === 'restore'
    ? '恢复目标目录持久化失败，拒绝报告恢复成功'
    : '备份目标目录持久化失败，拒绝报告备份成功'
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`
  const tempPath = path.join(destDir, `.${path.basename(destPath)}.tmp-${token}`)

  const inspectDestination = (cleanupFields = {}) => {
    const existing = inspectExistingRegularFileSync(destPath, sourceSha256, fsImpl)
    if (existing.exists && existing.regular && existing.matches) {
      try {
        syncDirectoryStrict(fsImpl, destDir)
      } catch (error) {
        return backupFailure(503, durabilityReason, durabilityMessage, {
          ...durabilityFailureDetails(error),
          ...cleanupFields,
          created: false,
          alreadyPresent: false,
          noOverwrite: true,
          verified: false
        })
      }
      if (cleanupFields.tempCleanupFailed === true) {
        return backupFailure(503, 'backup-io-error', '目标文件已存在且内容一致，但临时文件清理失败，拒绝报告成功', {
          ...cleanupFields,
          created: false,
          alreadyPresent: true,
          noOverwrite: true,
          verified: false
        })
      }
      return {
        ok: true,
        status: 200,
        created: false,
        alreadyPresent: true,
        noOverwrite: true,
        verified: true,
        ...(cleanupFields.tempCleaned === true ? { tempCleaned: true } : {}),
        size: existing.size ?? expectedSize
      }
    }
    return backupFailure(
      409,
      'backup-conflict',
      '目标备份文件已存在且内容与预期不一致，拒绝覆盖已有文件',
      {
        ...cleanupFields,
        created: false,
        alreadyPresent: false,
        noOverwrite: true,
        verified: false,
        existingSha256: existing.regular ? existing.sha256 : null,
        existingUnreadable: existing.unreadable === true
      }
    )
  }

  try {
    ensureDirectoryDurableSync(fsImpl, destDir)
  } catch (error) {
    const details = durabilityFailureDetails(error)
    const syncFailure = error?.directorySyncFailed === true
    let message = operation === 'restore' ? '创建媒体恢复目录失败' : '创建媒体备份目录失败'
    if (error?.directorySymlinkRejected === true) {
      message = operation === 'restore'
        ? '恢复目标目录路径包含符号链接，拒绝恢复'
        : '备份目标目录路径包含符号链接，拒绝备份'
    } else if (error?.directoryNotDirectory === true || error?.directoryNotReal === true) {
      message = operation === 'restore'
        ? '恢复目标目录路径不是真实目录，拒绝恢复'
        : '备份目标目录路径不是真实目录，拒绝备份'
    } else if (syncFailure) {
      message = durabilityMessage
    }
    return backupFailure(503, durabilityReason, message, {
      ...details,
      created: false
    })
  }

  let tempCreated = false
  let tempCleanup = null
  const runTempCleanup = () => {
    if (!tempCleanup) tempCleanup = cleanupTempFileSync(fsImpl, tempPath)
    return tempCleanup
  }

  try {
    const copyResult = copyToTempFileSync(sourcePath, tempPath, fsImpl)
    tempCreated = copyResult.tempCreated === true
    const writtenBytes = copyResult.writtenBytes
    if (Number.isFinite(expectedSize) && writtenBytes !== expectedSize) {
      const cleanup = tempCreated ? runTempCleanup() : null
      return backupFailure(409, 'backup-verification-failed', '临时文件写入字节数与源文件不一致', {
        ...tempCleanupFields(cleanup),
        created: false,
        tempCreated
      })
    }
    const tempStat = fsImpl.statSync(tempPath)
    if (!tempStat.isFile() || (Number.isFinite(expectedSize) && tempStat.size !== expectedSize)) {
      const cleanup = tempCreated ? runTempCleanup() : null
      return backupFailure(409, 'backup-verification-failed', '临时文件落盘后大小校验失败', {
        ...tempCleanupFields(cleanup),
        created: false,
        tempCreated
      })
    }
    const tempSha256 = sha256FileSync(tempPath, fsImpl)
    if (tempSha256 !== sourceSha256) {
      const cleanup = tempCreated ? runTempCleanup() : null
      return backupFailure(409, 'backup-verification-failed', '临时文件 SHA-256 与源文件不一致', {
        ...tempCleanupFields(cleanup),
        created: false,
        tempCreated,
        expectedSha256: sourceSha256,
        actualSha256: tempSha256
      })
    }
  } catch (error) {
    if (error?.tempCreated === true) tempCreated = true
    const cleanup = tempCreated ? runTempCleanup() : null
    return backupFailure(503, 'backup-io-error', '写入媒体临时文件失败', {
      ...errorDiagnosticFields(error),
      ...tempCleanupFields(cleanup),
      created: false,
      tempCreated
    })
  }

  let placed = false
  try {
    // 同目录硬链接是原子操作：要么目标完整出现，要么失败；目标已存在时必定 EEXIST，不会覆盖。
    // 不支持硬链接的文件系统直接明确失败，不退化为非原子/可能覆盖的复制。
    fsImpl.linkSync(tempPath, destPath)
    placed = true
  } catch (error) {
    const cleanup = tempCreated ? runTempCleanup() : null
    const cleanupFields = tempCleanupFields(cleanup)
    if (error?.code === 'EEXIST') return inspectDestination(cleanupFields)
    return backupFailure(503, 'backup-io-error', '媒体备份原子落位失败（目标文件系统需支持原子硬链接且不覆盖已有文件）', {
      ...errorDiagnosticFields(error),
      ...cleanupFields,
      created: false
    })
  }

  // 落位成功：清理临时路径（硬链接仍保留目标文件）。
  // 清理失败必须如实记录；不为了清理临时文件而删除刚生成的正式目标文件。
  const tempCleanupResult = tempCreated ? runTempCleanup() : null
  const cleanupFields = tempCleanupFields(tempCleanupResult)

  // 严格目录持久化：只有目标目录 fsync 成功后，文件目录项才算获得持久化确认。
  try {
    syncDirectoryStrict(fsImpl, destDir)
  } catch (error) {
    // 本次刚创建的硬链接尚未获目录持久化确认：回滚该链接，避免后续重复备份误判为 alreadyPresent 成功。
    // 只移除本次创建的 destPath（此前已确认不存在或 link 以 EEXIST 走冲突分支），不触碰任何已有文件/源文件。
    const rollback = rollbackDestinationLink(fsImpl, destPath)
    return backupFailure(503, durabilityReason, durabilityMessage, {
      ...durabilityFailureDetails(error),
      ...cleanupFields,
      ...rollback,
      created: false,
      alreadyPresent: false,
      noOverwrite: true,
      verified: false,
      placed
    })
  }

  if (tempCleanupResult?.failed === true) {
    return backupFailure(503, 'backup-io-error', '媒体文件已落位并完成目录持久化，但临时文件清理失败，拒绝报告成功', {
      ...cleanupFields,
      created: false,
      alreadyPresent: false,
      noOverwrite: true,
      verified: false,
      placed,
      destinationPersisted: true
    })
  }

  return {
    ok: true,
    status: 200,
    created: placed,
    alreadyPresent: !placed,
    noOverwrite: true,
    verified: true,
    ...(cleanupFields.tempCleaned === true ? { tempCleaned: true } : {}),
    size: expectedSize
  }
}

/**
 * 备份单个媒体文件：
 * 1) 校验源文件存在、大小（若记录提供）与 SHA-256 等于记录值；
 * 2) 目标已存在：内容一致则幂等成功（不重写）；不一致返回 backup-conflict，绝不覆盖；
 * 3) 临时文件完整写入 + fsync + 哈希校验后原子落位。
 */
export function backupMediaFileSync(options = {}) {
  const fsImpl = options.fsImpl || fs
  const filename = String(options.filename || '')
  const familyId = Number(options.familyId)
  const expectedSha256 = normalizeSha256(options.expectedSha256)
  const uploadDir = String(options.uploadDir || '')
  const backupDir = String(options.backupDir || '')

  if (!isSafeMediaFilename(filename) || !Number.isInteger(familyId) || familyId <= 0 ||
      !expectedSha256 || !uploadDir || !backupDir) {
    return backupFailure(400, 'invalid-backup-arguments', '媒体备份参数无效')
  }

  const sourcePath = resolveMediaPath(uploadDir, filename)
  const destPath = safeBackupPath(backupDir, familyId, expectedSha256, filename)
  if (!sourcePath || !destPath) {
    return backupFailure(400, 'invalid-backup-path', '媒体备份路径无效')
  }

  // 第二十六阶段：目录路径不得通过符号链接偏离预期目录（源目录与备份目标目录链均逐级校验）。
  try {
    assertDirectoryPathRealSync(fsImpl, path.dirname(sourcePath), { allowMissing: true })
  } catch (error) {
    return backupFailure(503, 'backup-io-error', '源媒体目录路径包含符号链接或非真实目录，拒绝备份', {
      ...durabilityFailureDetails(error),
      filename,
      familyId,
      sha256: expectedSha256,
      created: false
    })
  }
  try {
    assertDirectoryPathRealSync(fsImpl, path.dirname(destPath), { allowMissing: true })
  } catch (error) {
    return backupFailure(503, 'backup-io-error', '备份目标目录路径包含符号链接或非真实目录，拒绝备份', {
      ...durabilityFailureDetails(error),
      filename,
      familyId,
      sha256: expectedSha256,
      created: false
    })
  }

  let sourceStat
  try {
    sourceStat = fsImpl.lstatSync(sourcePath)
  } catch (error) {
    return backupFailure(404, 'source-missing', '源媒体文件不存在，无法备份', {
      filename,
      familyId,
      error: error?.message || String(error)
    })
  }
  if (!sourceStat.isFile()) {
    return backupFailure(409, 'source-missing', '源媒体路径不是普通文件，拒绝备份', { filename, familyId })
  }

  const expectedSize = options.size === null || options.size === undefined ? null : Number(options.size)
  if (expectedSize !== null && Number.isFinite(expectedSize) && sourceStat.size !== expectedSize) {
    return backupFailure(409, 'source-size-mismatch', '源媒体文件大小与记录不一致，拒绝备份', {
      filename,
      familyId,
      expectedSize,
      actualSize: sourceStat.size,
      sha256: expectedSha256
    })
  }

  let sourceSha256
  try {
    sourceSha256 = sha256FileSync(sourcePath, fsImpl)
  } catch (error) {
    return backupFailure(503, 'source-unreadable', '读取源媒体文件失败', {
      ...errorDiagnosticFields(error),
      filename,
      familyId,
      sha256: expectedSha256
    })
  }
  if (sourceSha256 !== expectedSha256) {
    return backupFailure(409, 'source-hash-mismatch', '源媒体文件 SHA-256 与记录不一致，拒绝备份', {
      filename,
      familyId,
      expectedSha256,
      actualSha256: sourceSha256
    })
  }

  // 已有备份绝不覆盖：一致则幂等成功，不一致则明确失败
  const existing = inspectExistingRegularFileSync(destPath, expectedSha256, fsImpl)
  if (existing.exists) {
    if (existing.regular && existing.matches) {
      // 幂等成功前同样必须严格确认目标目录持久化；目录 fsync 失败不得报告备份成功
      try {
        syncDirectoryStrict(fsImpl, path.dirname(destPath))
      } catch (error) {
        return backupFailure(503, 'backup-io-error', '已有备份文件的目录持久化确认失败，拒绝报告备份成功', {
          ...durabilityFailureDetails(error),
          filename,
          familyId,
          sha256: expectedSha256,
          created: false,
          alreadyPresent: false,
          noOverwrite: true,
          verified: false
        })
      }
      return {
        ok: true,
        status: 200,
        created: false,
        alreadyPresent: true,
        noOverwrite: true,
        verified: true,
        filename,
        familyId,
        sha256: expectedSha256,
        size: existing.size ?? sourceStat.size,
        backupRelativePath: backupRelativePathFor(familyId, expectedSha256, filename)
      }
    }
    return backupFailure(409, 'backup-conflict', '目标备份文件已存在且内容与预期不一致，拒绝覆盖已有文件', {
      filename,
      familyId,
      sha256: expectedSha256,
      existingSha256: existing.regular ? existing.sha256 : null,
      ...(existing.unreadable === true ? {
        existingUnreadable: true,
        existingReadError: existing.error,
        existingReadErrorCode: existing.errorCode || null,
        ...(existing.fileCloseFailed === true ? {
          fileCloseFailed: true,
          fileCloseError: existing.fileCloseError,
          fileCloseErrorCode: existing.fileCloseErrorCode,
          fileCloseTarget: existing.fileCloseTarget
        } : {})
      } : {}),
      created: false,
      alreadyPresent: false,
      noOverwrite: true
    })
  }

  const placed = placeVerifiedCopySync({
    sourcePath,
    sourceSha256,
    expectedSize: sourceStat.size,
    destPath,
    fsImpl,
    operation: 'backup'
  })
  if (!placed.ok) {
    return {
      ...placed,
      filename,
      familyId,
      sha256: expectedSha256
    }
  }

  return {
    ok: true,
    status: 200,
    created: placed.created,
    alreadyPresent: placed.alreadyPresent,
    noOverwrite: true,
    verified: true,
    ...(placed.tempCleaned === true ? { tempCleaned: true } : {}),
    filename,
    familyId,
    sha256: expectedSha256,
    size: sourceStat.size,
    backupRelativePath: backupRelativePathFor(familyId, expectedSha256, filename)
  }
}

/**
 * 从备份恢复单个媒体文件：
 * 1) 校验备份存在且 SHA-256 等于记录值（不一致立即失败，不写目标）；
 * 2) 目标已存在：一致则幂等成功（不重写）；不一致返回 restore-target-conflict，绝不覆盖；
 * 3) 临时文件完整写入 + fsync + 哈希校验后原子落位。
 */
export function restoreMediaFileSync(options = {}) {
  const fsImpl = options.fsImpl || fs
  const filename = String(options.filename || '')
  const familyId = Number(options.familyId)
  const expectedSha256 = normalizeSha256(options.expectedSha256)
  const uploadDir = String(options.uploadDir || '')
  const backupDir = String(options.backupDir || '')

  if (!isSafeMediaFilename(filename) || !Number.isInteger(familyId) || familyId <= 0 ||
      !expectedSha256 || !uploadDir || !backupDir) {
    return backupFailure(400, 'invalid-restore-arguments', '媒体恢复参数无效')
  }

  const backupPath = safeBackupPath(backupDir, familyId, expectedSha256, filename)
  const targetPath = resolveMediaPath(uploadDir, filename)
  if (!backupPath || !targetPath) {
    return backupFailure(400, 'invalid-restore-path', '媒体恢复路径无效')
  }

  // 第二十六阶段：恢复目标目录与备份来源目录链均不得包含符号链接/非真实目录。
  // 在目标已存在幂等分支之前校验，防止通过符号链接目录把幂等成功/恢复写入引向外部目录。
  try {
    assertDirectoryPathRealSync(fsImpl, path.dirname(targetPath), { allowMissing: true })
  } catch (error) {
    return backupFailure(503, 'backup-io-error', '恢复目标目录路径包含符号链接或非真实目录，拒绝恢复', {
      ...durabilityFailureDetails(error),
      filename,
      familyId,
      sha256: expectedSha256,
      restored: false
    })
  }
  try {
    assertDirectoryPathRealSync(fsImpl, path.dirname(backupPath), { allowMissing: true })
  } catch (error) {
    return backupFailure(503, 'backup-io-error', '备份来源目录路径包含符号链接或非真实目录，拒绝恢复', {
      ...durabilityFailureDetails(error),
      filename,
      familyId,
      sha256: expectedSha256,
      restored: false
    })
  }

  // 目标已存在绝不覆盖：先校验目标自身 SHA-256；一致则幂等成功（无需重写/依赖备份），不一致明确失败
  const existingTarget = inspectExistingRegularFileSync(targetPath, expectedSha256, fsImpl)
  if (existingTarget.exists) {
    if (existingTarget.regular && existingTarget.matches) {
      // 幂等成功前同样必须严格确认目标目录持久化；目录 fsync 失败不得报告恢复成功
      try {
        syncDirectoryStrict(fsImpl, path.dirname(targetPath))
      } catch (error) {
        return backupFailure(503, 'backup-io-error', '已有目标文件的目录持久化确认失败，拒绝报告恢复成功', {
          ...durabilityFailureDetails(error),
          filename,
          familyId,
          sha256: expectedSha256,
          restored: false,
          alreadyPresent: false,
          noOverwrite: true,
          verified: false
        })
      }
      return {
        ok: true,
        status: 200,
        restored: false,
        alreadyPresent: true,
        noOverwrite: true,
        verified: true,
        filename,
        familyId,
        sha256: expectedSha256,
        size: existingTarget.size,
        backupRelativePath: backupRelativePathFor(familyId, expectedSha256, filename)
      }
    }
    return backupFailure(409, 'restore-target-conflict', '目标位置已有不同内容的文件，拒绝覆盖', {
      filename,
      familyId,
      sha256: expectedSha256,
      existingSha256: existingTarget.regular ? existingTarget.sha256 : null,
      ...(existingTarget.unreadable === true ? {
        existingUnreadable: true,
        existingReadError: existingTarget.error,
        existingReadErrorCode: existingTarget.errorCode || null,
        ...(existingTarget.fileCloseFailed === true ? {
          fileCloseFailed: true,
          fileCloseError: existingTarget.fileCloseError,
          fileCloseErrorCode: existingTarget.fileCloseErrorCode,
          fileCloseTarget: existingTarget.fileCloseTarget
        } : {})
      } : {}),
      restored: false,
      noOverwrite: true
    })
  }

  // 目标缺失才从备份恢复：先校验备份存在且 SHA-256 与记录一致，再写入
  let backupStat
  try {
    backupStat = fsImpl.lstatSync(backupPath)
  } catch (error) {
    return backupFailure(404, 'backup-missing', '备份媒体文件不存在，无法恢复', {
      filename,
      familyId,
      error: error?.message || String(error),
      errorCode: error?.code || null
    })
  }
  if (!backupStat.isFile()) {
    return backupFailure(409, 'backup-missing', '备份路径不是普通文件，拒绝恢复', { filename, familyId })
  }

  let backupSha256
  try {
    backupSha256 = sha256FileSync(backupPath, fsImpl)
  } catch (error) {
    return backupFailure(503, 'backup-unreadable', '读取备份媒体文件失败', {
      ...errorDiagnosticFields(error),
      filename,
      familyId,
      sha256: expectedSha256
    })
  }
  if (backupSha256 !== expectedSha256) {
    return backupFailure(409, 'backup-hash-mismatch', '备份媒体文件 SHA-256 校验失败，拒绝恢复', {
      filename,
      familyId,
      expectedSha256,
      actualSha256: backupSha256
    })
  }

  const placed = placeVerifiedCopySync({
    sourcePath: backupPath,
    sourceSha256: expectedSha256,
    expectedSize: backupStat.size,
    destPath: targetPath,
    fsImpl,
    operation: 'restore'
  })
  if (!placed.ok) {
    return {
      ...placed,
      filename,
      familyId,
      sha256: expectedSha256,
      restored: false
    }
  }

  return {
    ok: true,
    status: 200,
    restored: placed.created,
    alreadyPresent: placed.alreadyPresent,
    noOverwrite: true,
    verified: true,
    ...(placed.tempCleaned === true ? { tempCleaned: true } : {}),
    filename,
    familyId,
    sha256: expectedSha256,
    size: backupStat.size,
    backupRelativePath: backupRelativePathFor(familyId, expectedSha256, filename)
  }
}

/**
 * 备份某家庭的全部媒体记录（只读取 uploads、写入 media-archive，绝不移动/删除源文件）。
 * 任一记录失败则整体 ok=false；已成功备份的不可变副本保留，重试幂等。
 */
export function backupFamilyMediaSync(db, familyId, options = {}) {
  const fid = Number(familyId)
  const now = options.now || new Date().toISOString()
  if (!Number.isInteger(fid) || fid <= 0) {
    return {
      ok: false,
      status: 400,
      reason: 'invalid-family',
      message: '家庭编号无效',
      familyId: fid,
      generatedAt: now,
      summary: { total: 0, backedUp: 0, alreadyPresent: 0, failed: 0 },
      items: []
    }
  }
  const uploadDir = options.uploadDir || getUploadDir()
  const backupDir = options.backupDir || getMediaBackupDir()
  const rows = Array.isArray(options.mediaRows)
    ? options.mediaRows
    : queryAll(db, 'SELECT * FROM media_files WHERE family_id = ? ORDER BY id ASC', [fid])

  const items = rows.map(row => {
    const expectedSha256 = normalizeSha256(row.sha256)
    let result
    if (!expectedSha256) {
      result = backupFailure(409, 'missing-recorded-sha256', '媒体记录缺少已持久化 SHA-256，无法校验备份')
    } else {
      result = backupMediaFileSync({
        uploadDir,
        backupDir,
        filename: row.filename,
        familyId: fid,
        expectedSha256,
        size: row.size,
        fsImpl: options.fsImpl
      })
    }
    return {
      filename: row.filename,
      familyId: fid,
      mimeType: row.mime_type ?? null,
      kind: row.kind ?? null,
      size: result.ok ? result.size : (row.size ?? null),
      sha256: expectedSha256,
      status: result.ok ? (result.created ? 'backed-up' : 'already-present') : 'failed',
      verified: result.ok === true,
      created: result.created === true,
      alreadyPresent: result.alreadyPresent === true,
      backupRelativePath: result.backupRelativePath ||
        (expectedSha256 && isSafeMediaFilename(row.filename)
          ? backupRelativePathFor(fid, expectedSha256, row.filename)
          : null),
      reason: result.ok ? null : result.reason,
      message: result.ok ? null : result.message,
      ...(result.ok ? {} : failureDetailFields(result))
    }
  })

  const failed = items.filter(item => item.status === 'failed')
  const backedUp = items.filter(item => item.status === 'backed-up').length
  const alreadyPresent = items.filter(item => item.status === 'already-present').length
  const ioFailure = failed.some(item => ['backup-io-error', 'backup-verification-failed'].includes(item.reason))
  const summary = {
    total: items.length,
    backedUp,
    alreadyPresent,
    verified: backedUp + alreadyPresent,
    failed: failed.length,
    integrityFailed: failed.length
  }
  return {
    ok: failed.length === 0,
    status: failed.length === 0 ? 200 : (ioFailure ? 503 : 409),
    ...(failed.length === 0 ? {} : { reason: 'media-backup-failed', message: '部分或全部媒体未能通过校验并完成备份' }),
    familyId: fid,
    generatedAt: now,
    backupRoot: 'media-archive/',
    summary,
    items
  }
}

/**
 * 从备份恢复某家庭缺失的媒体文件（恢复前校验 SHA-256；已有文件绝不覆盖）。
 * 已有且哈希一致的媒体不改写；哈希不一致/目标冲突明确失败。
 */
export function restoreFamilyMediaSync(db, familyId, options = {}) {
  const fid = Number(familyId)
  const now = options.now || new Date().toISOString()
  if (!Number.isInteger(fid) || fid <= 0) {
    return {
      ok: false,
      status: 400,
      reason: 'invalid-family',
      message: '家庭编号无效',
      familyId: fid,
      generatedAt: now,
      summary: { total: 0, restored: 0, alreadyPresent: 0, failed: 0 },
      items: []
    }
  }
  const uploadDir = options.uploadDir || getUploadDir()
  const backupDir = options.backupDir || getMediaBackupDir()
  const rows = Array.isArray(options.mediaRows)
    ? options.mediaRows
    : queryAll(db, 'SELECT * FROM media_files WHERE family_id = ? ORDER BY id ASC', [fid])

  const items = rows.map(row => {
    const expectedSha256 = normalizeSha256(row.sha256)
    let result
    if (!expectedSha256) {
      result = backupFailure(409, 'missing-recorded-sha256', '媒体记录缺少已持久化 SHA-256，无法校验后恢复')
    } else {
      result = restoreMediaFileSync({
        uploadDir,
        backupDir,
        filename: row.filename,
        familyId: fid,
        expectedSha256,
        fsImpl: options.fsImpl
      })
    }
    return {
      filename: row.filename,
      familyId: fid,
      sha256: expectedSha256,
      status: result.ok ? (result.restored ? 'restored' : 'already-present') : 'failed',
      verified: result.ok === true,
      restored: result.restored === true,
      alreadyPresent: result.alreadyPresent === true,
      backupRelativePath: result.backupRelativePath ||
        (expectedSha256 && isSafeMediaFilename(row.filename)
          ? backupRelativePathFor(fid, expectedSha256, row.filename)
          : null),
      reason: result.ok ? null : result.reason,
      message: result.ok ? null : result.message,
      ...(result.ok ? {} : failureDetailFields(result))
    }
  })

  const failed = items.filter(item => item.status === 'failed')
  const restored = items.filter(item => item.status === 'restored').length
  const alreadyPresent = items.filter(item => item.status === 'already-present').length
  const ioFailure = failed.some(item => ['backup-io-error', 'backup-verification-failed'].includes(item.reason))
  return {
    ok: failed.length === 0,
    status: failed.length === 0 ? 200 : (ioFailure ? 503 : 409),
    ...(failed.length === 0 ? {} : { reason: 'media-restore-failed', message: '部分或全部媒体未能通过校验并恢复' }),
    familyId: fid,
    generatedAt: now,
    backupRoot: 'media-archive/',
    summary: {
      total: items.length,
      restored,
      alreadyPresent,
      verified: restored + alreadyPresent,
      failed: failed.length
    },
    items
  }
}
