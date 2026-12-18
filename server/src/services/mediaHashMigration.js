/**
 * 第八轮：历史媒体记录 SHA-256 安全回填迁移。
 *
 * 目标：升级前上传的媒体记录（sha256 为 NULL）在用户离开家庭前可被真实备份，
 * 避免 `backupFamilyMediaSync` 因缺少记录哈希而永久阻断家庭切换。
 *
 * 安全约束：
 * - 只处理 sha256 为 NULL/空串的记录；已有非空 SHA-256 绝不覆盖（候选查询与 UPDATE 双重保护）；
 * - 通过数据库 filename 在上传目录解析（拒绝路径穿越/非法文件名），只读取普通文件（lstat 不跟随符号链接）；
 * - 必须校验文件存在且大小与数据库记录一致，再对真实文件内容流式计算 SHA-256；
 *   绝不根据扩展名或 MIME 推断哈希；
 * - 文件缺失、大小不一致、路径不安全、非普通文件、读取失败时明确标记失败，不改数据库、不伪造哈希；
 * - 所有成功计算的哈希通过 runPersistedMutation 在单个 SQLite 事务中写入并落盘；
 *   写盘失败时内存回滚，数据库保持原状；重复执行/中断后重跑幂等；
 * - 只读源文件，不删除、不移动、不覆盖任何历史媒体文件。
 */

import fs from 'fs'
import { getUploadDir } from '../config/paths.js'
import { runPersistedMutation, getPersistenceState } from '../models/database.js'
import {
  isSafeMediaFilename,
  resolveMediaPath,
  sha256FileSync
} from './mediaIntegrity.js'

const SHA256_HEX_RE = /^[a-f0-9]{64}$/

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

function queryOne(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    stmt.bind(params)
    if (stmt.step()) return stmt.getAsObject()
    return null
  } finally {
    stmt.free()
  }
}

function parseExpectedSize(row) {
  const raw = row?.size
  if (raw === null || raw === undefined) {
    return { ok: false, reason: 'missing-recorded-size', message: '数据库记录缺少文件大小，无法校验历史媒体' }
  }
  const size = Number(raw)
  if (!Number.isInteger(size) || size < 0) {
    return { ok: false, reason: 'invalid-recorded-size', message: '数据库记录的文件大小无效，无法校验历史媒体' }
  }
  return { ok: true, size }
}

/** 只读检查单个候选记录：路径安全、普通文件、存在、大小一致，再计算真实内容 SHA-256 */
function inspectLegacyMediaRow(row, uploadDir, fsImpl) {
  const filename = row?.filename ?? null
  if (!isSafeMediaFilename(filename)) {
    return { ok: false, reason: 'unsafe-filename', message: '媒体文件名不安全（可能包含路径穿越或非法字符），拒绝回填' }
  }
  const filePath = resolveMediaPath(uploadDir, filename)
  if (!filePath) {
    return { ok: false, reason: 'unsafe-filename', message: '媒体文件路径越界，拒绝回填' }
  }

  let stat
  try {
    // lstat：不跟随符号链接，确保只接受上传目录内的普通文件
    stat = fsImpl.lstatSync(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, reason: 'source-missing', message: '历史媒体源文件缺失，无法计算 SHA-256' }
    }
    return {
      ok: false,
      reason: 'source-unreadable',
      message: '无法读取历史媒体源文件元数据，未修改数据库',
      error: error?.message || String(error)
    }
  }
  if (!stat.isFile()) {
    return { ok: false, reason: 'not-regular-file', message: '历史媒体路径不是普通文件（不跟随符号链接），拒绝回填' }
  }

  const expected = parseExpectedSize(row)
  if (!expected.ok) return expected
  if (stat.size !== expected.size) {
    return {
      ok: false,
      reason: 'size-mismatch',
      message: '磁盘文件大小与数据库记录不一致，拒绝回填',
      expectedSize: expected.size,
      actualSize: stat.size
    }
  }

  let sha256
  try {
    sha256 = sha256FileSync(filePath, fsImpl)
  } catch (error) {
    return {
      ok: false,
      reason: 'source-unreadable',
      message: '读取历史媒体文件计算 SHA-256 失败，未修改数据库',
      error: error?.message || String(error)
    }
  }
  if (!SHA256_HEX_RE.test(sha256)) {
    return { ok: false, reason: 'source-unreadable', message: '计算得到的 SHA-256 格式无效，未修改数据库' }
  }

  return { ok: true, sha256, size: stat.size }
}

function failureStatus(items) {
  return items.some(item => item.reason === 'source-unreadable') ? 503 : 409
}

/**
 * 识别并安全回填历史媒体记录的 SHA-256。
 *
 * @param {object} db 数据库句柄（生产为全局 DatabaseHandle，测试可为内存数据库）
 * @param {object} options
 * @param {string} [options.uploadDir] 上传目录（默认 getUploadDir()）
 * @param {(db:object)=>void} options.save 持久化驱动（必须显式提供；写入失败时由 runPersistedMutation 回滚）
 * @param {object} [options.fsImpl] 文件系统实现（测试故障注入；默认 node:fs）
 * @param {string} [options.now] 生成时间
 * @param {number} [options.familyId] 仅回填指定家庭（可选）
 * @returns {object} 结构化迁移报告（逐项 status/reason/verified/persisted 与 summary）
 */
export function backfillHistoricalMediaHashes(db, options = {}) {
  const now = options.now || new Date().toISOString()
  const uploadDir = options.uploadDir || getUploadDir()
  const fsImpl = options.fsImpl || fs
  const save = options.save
  const familyFilter = options.familyId === undefined || options.familyId === null
    ? null
    : Number(options.familyId)

  if (!db || typeof db.prepare !== 'function' || typeof db.run !== 'function') {
    return {
      ok: false,
      status: 400,
      reason: 'invalid-database',
      message: '数据库句柄无效，无法执行历史媒体 SHA-256 回填',
      generatedAt: now,
      persisted: false,
      summary: { total: 0, scanned: 0, existingSha256: 0, updated: 0, failed: 0, pending: 0 },
      items: []
    }
  }
  if (familyFilter !== null && (!Number.isInteger(familyFilter) || familyFilter <= 0)) {
    return {
      ok: false,
      status: 400,
      reason: 'invalid-family',
      message: '家庭编号无效，无法执行历史媒体 SHA-256 回填',
      generatedAt: now,
      persisted: false,
      summary: { total: 0, scanned: 0, existingSha256: 0, updated: 0, failed: 0, pending: 0 },
      items: []
    }
  }

  const scopedWhere = familyFilter === null ? '' : ' AND family_id = ?'
  const scopeParams = familyFilter === null ? [] : [familyFilter]
  const existingRow = queryOne(
    db,
    `SELECT COUNT(*) AS c FROM media_files
      WHERE sha256 IS NOT NULL AND TRIM(sha256) <> ''${scopedWhere}`,
    scopeParams
  )
  const existingSha256 = Number(existingRow?.c || 0)

  // 只选取未记录哈希的历史行；已有非空 SHA-256 的记录完全不进入回填流程
  const rows = queryAll(
    db,
    `SELECT * FROM media_files
      WHERE (sha256 IS NULL OR TRIM(sha256) = '')${scopedWhere}
      ORDER BY id ASC`,
    scopeParams
  )

  const planItems = rows.map(row => {
    const base = {
      id: row.id,
      filename: row.filename ?? null,
      familyId: row.family_id ?? null,
      previousSha256: row.sha256 ?? null
    }
    const inspected = inspectLegacyMediaRow(row, uploadDir, fsImpl)
    if (!inspected.ok) {
      return {
        ...base,
        status: 'failed',
        verified: false,
        persisted: false,
        sha256: null,
        reason: inspected.reason,
        message: inspected.message,
        ...(inspected.expectedSize !== undefined ? { expectedSize: inspected.expectedSize } : {}),
        ...(inspected.actualSize !== undefined ? { actualSize: inspected.actualSize } : {}),
        ...(inspected.error ? { error: inspected.error } : {})
      }
    }
    return {
      ...base,
      status: 'pending',
      verified: false,
      persisted: false,
      sha256: inspected.sha256,
      size: inspected.size,
      reason: null,
      message: null
    }
  })

  const failedPlan = planItems.filter(item => item.status === 'failed')
  const pending = planItems.filter(item => item.status === 'pending')

  const summarize = (items, overrides = {}) => {
    const updated = items.filter(item => item.status === 'updated').length
    const failed = items.filter(item => item.status === 'failed').length
    const stillPending = items.filter(item => item.status === 'pending').length
    return {
      total: rows.length,
      scanned: rows.length,
      existingSha256,
      updated,
      failed,
      pending: stillPending,
      ...overrides
    }
  }

  if (pending.length === 0) {
    const ok = failedPlan.length === 0
    return {
      ok,
      status: ok ? 200 : failureStatus(failedPlan),
      ...(ok ? {} : {
        reason: 'media-hash-backfill-incomplete',
        message: '部分或全部历史媒体记录无法安全回填 SHA-256，失败记录保持未验证状态'
      }),
      generatedAt: now,
      persisted: false,
      summary: summarize(planItems),
      items: planItems
    }
  }

  if (typeof save !== 'function') {
    const items = planItems.map(item => item.status === 'pending'
      ? {
          ...item,
          status: 'failed',
          verified: false,
          persisted: false,
          reason: 'save-driver-required',
          message: '缺少持久化驱动，未修改数据库'
        }
      : item)
    return {
      ok: false,
      status: 503,
      reason: 'save-driver-required',
      message: '缺少持久化驱动，历史媒体 SHA-256 回填未执行写入',
      generatedAt: now,
      persisted: false,
      summary: summarize(items),
      items
    }
  }

  let mutationResult
  try {
    mutationResult = runPersistedMutation(db, () => {
      const outcomes = []
      db.run('BEGIN TRANSACTION')
      try {
        for (const item of pending) {
          // 双重保护：只更新仍为 NULL/空串的行，已有非空 SHA-256 绝不覆盖
          db.run(
            `UPDATE media_files SET sha256 = ?
              WHERE id = ? AND (sha256 IS NULL OR TRIM(sha256) = '')`,
            [item.sha256, item.id]
          )
          const current = queryOne(db, 'SELECT sha256 FROM media_files WHERE id = ?', [item.id])
          const applied = Boolean(
            current && String(current.sha256 || '').trim().toLowerCase() === item.sha256
          )
          outcomes.push({ id: item.id, applied })
        }
        db.run('COMMIT')
      } catch (error) {
        try { db.run('ROLLBACK') } catch { /* 外层快照回滚兜底 */ }
        throw error
      }
      return { ok: true, outcomes }
    }, {
      save,
      shouldPersist: outcome => Boolean(outcome && outcome.ok === true),
      failureResult: (error, info) => ({ ok: false, failure: true, error, info })
    })
  } catch (error) {
    const state = getPersistenceState()
    const items = planItems.map(item => item.status === 'pending'
      ? {
          ...item,
          status: 'failed',
          verified: false,
          persisted: false,
          reason: 'transaction-failed',
          message: '历史媒体 SHA-256 回填事务失败，内存已回滚，请稍后重试'
        }
      : item)
    return {
      ok: false,
      status: 503,
      reason: 'backfill-transaction-failed',
      message: '历史媒体 SHA-256 回填事务失败，本次更新已回滚，请稍后重试',
      generatedAt: now,
      persisted: false,
      restored: state.degraded !== true,
      degraded: state.degraded === true,
      error: error?.message || String(error),
      summary: summarize(items),
      items
    }
  }

  if (mutationResult && mutationResult.failure) {
    const { error, info } = mutationResult
    const items = planItems.map(item => item.status === 'pending'
      ? {
          ...item,
          status: 'failed',
          verified: false,
          persisted: false,
          reason: 'persistence-failed',
          message: '写盘失败，本次回填更新已回滚，请稍后重试'
        }
      : item)
    return {
      ok: false,
      status: 503,
      reason: 'persistence-failed',
      message: '历史媒体 SHA-256 回填未能安全落盘，本次更新已回滚，请稍后重试',
      generatedAt: now,
      persisted: false,
      restored: info?.restored === true,
      degraded: info?.degraded === true,
      retryable: info?.restored === true && info?.degraded !== true,
      error: error?.message || String(error),
      summary: summarize(items),
      items
    }
  }

  const outcomes = new Map((mutationResult?.outcomes || []).map(o => [o.id, o]))
  const finalItems = planItems.map(item => {
    if (item.status !== 'pending') return item
    const outcome = outcomes.get(item.id)
    if (outcome && outcome.applied) {
      return {
        ...item,
        status: 'updated',
        verified: true,
        persisted: true,
        reason: null,
        message: null
      }
    }
    return {
      ...item,
      status: 'failed',
      verified: false,
      persisted: false,
      sha256: null,
      reason: 'concurrent-modification',
      message: '回填期间记录 SHA-256 已被其他写入更新，拒绝覆盖已有值'
    }
  })
  const failedFinal = finalItems.filter(item => item.status === 'failed')
  const ok = failedFinal.length === 0
  return {
    ok,
    status: ok ? 200 : failureStatus(failedFinal),
    ...(ok ? {} : {
      reason: 'media-hash-backfill-incomplete',
      message: '部分或全部历史媒体记录无法安全回填 SHA-256，失败记录保持未验证状态'
    }),
    generatedAt: now,
    persisted: true,
    summary: summarize(finalItems),
    items: finalItems
  }
}
