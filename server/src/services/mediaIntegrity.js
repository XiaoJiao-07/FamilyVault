/**
 * 媒体文件完整性检查、归档清单与备份清单（第六轮 P1）。
 *
 * 设计原则：
 * - 所有检查只读文件，不删除、不移动、不覆盖任何生产媒体文件；
 * - 新上传文件记录 SHA-256，读取/校验时可与磁盘内容逐字节比对；
 * - 历史记录 sha256 为空时报告 unverified（不伪造“已验证”）；
 * - 归档清单只生成元数据视图（记录哈希、存在性、大小、storageKey/备份相对路径），
 *   实际二进制备份由独立运维任务按清单执行，避免在数据库事务内长时间占用文件 I/O。
 */

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { pipeline } from 'stream/promises'
import { getUploadDir } from '../config/paths.js'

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
