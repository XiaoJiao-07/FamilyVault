/**
 * 家庭数据写入服务（可脱离 HTTP 单独测试，测试直接跑真实 SQLite）
 *
 * 安全边界：
 * 1. 写入目标 familyId 只能由路由层从 JWT 对应用户的当前 membership 解析后传入；
 *    body.expectedFamilyId 仅用于一致性校验，绝不用于决定写入哪个家庭。
 * 2. expectedFamilyId 缺失或不匹配立即返回 409 family-scope-mismatch，
 *    防止迟到的旧家庭上传越过家庭切换写入新家庭。
 * 3. 已存在记录必须携带与当前 version 一致的 baseVersion（isStaleWrite）。
 */

import { isStaleWrite, isFamilyScopeMismatch } from '../utils/dataGuard.js'
import { runPersistedMutation } from '../models/database.js'
import { MAX_FAMILY_VALUE_BYTES, MAX_FAMILY_KEY_LENGTH, BODY_LIMIT_MESSAGES } from '../config/limits.js'

// Reserved shared setting; only the authenticated album cover service may mutate it.
export const FAMILY_HOME_COVER_KEY = 'yingqin.home.cover.v1'
export const INTERVIEW_RECORD_PREFIX = 'yingqin.interview.v1.'
export const isReservedInterviewKey = key => typeof key==='string' && key.startsWith(INTERVIEW_RECORD_PREFIX)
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

function newVersion() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 写入单条家庭数据。
 * @param {object} db sql.js 数据库
 * @param {{ familyId: number, userId: number, key: string, body: object }} params
 * @returns {{ status: number, body: object }}
 */
export function writeFamilyData(db, { familyId, userId, key, body }) {
  const dataKey = String(key || '')
  if (!dataKey || dataKey.length > MAX_FAMILY_KEY_LENGTH) {
    return { status: 400, body: { success: false, message: '数据键无效' } }
  }

  if (isReservedInterviewKey(dataKey)) return {status:403,body:{success:false,reason:'reserved-family-key',message:'采访记录只能通过专用接口发布'}}
  if (dataKey === FAMILY_HOME_COVER_KEY) {
    return {status:403,body:{success:false,reason:'reserved-family-key',message:'家庭封面只能通过专用接口修改'}}
  }
  const payload = body && typeof body === 'object' ? body : {}
  const expectedFamilyId = payload.expectedFamilyId ?? null

  // 一致性校验：不匹配、缺失或实际家庭缺失一律拒绝（fail-closed）
  if (isFamilyScopeMismatch(familyId, expectedFamilyId)) {
    return {
      status: 409,
      body: {
        success: false,
        conflict: true,
        reason: 'family-scope-mismatch',
        message: '上传请求声明的家庭与当前账号所属家庭不一致，已拒绝写入',
        currentFamilyId: familyId ?? null,
        expectedFamilyId: expectedFamilyId === null ? null : String(expectedFamilyId)
      }
    }
  }

  const actualFamilyId = Number(familyId)
  const value = JSON.stringify(payload.value ?? null)
  // 第三十五阶段：按序列化后的 UTF-8 字节数判断（不再按 UTF-16 字符数），与客户端、HTTP 解析上限统一
  const valueBytes = Buffer.byteLength(value || '', 'utf8')
  if (valueBytes > MAX_FAMILY_VALUE_BYTES) {
    return {
      status: 413,
      body: {
        success: false,
        reason: 'value-too-large',
        message: BODY_LIMIT_MESSAGES.valueTooLarge,
        limitBytes: MAX_FAMILY_VALUE_BYTES,
        actualBytes: valueBytes
      }
    }
  }

  const baseVersion = payload.baseVersion ?? null
  const current = queryOne(
    db,
    'SELECT * FROM family_data WHERE family_id = ? AND data_key = ?',
    [actualFamilyId, dataKey]
  )

  // 冲突：已存在记录但客户端未提供 baseVersion，或提供的版本已过期
  if (isStaleWrite(current, baseVersion)) {
    let serverValue = null
    try {
      serverValue = current.value === null ? null : JSON.parse(current.value)
    } catch {
      serverValue = null
    }
    return {
      status: 409,
      body: {
        success: false,
        conflict: true,
        // 区分「缺版本」与「版本过期」，便于客户端与审计定位
        reason: baseVersion ? 'version-mismatch' : 'missing-base-version',
        message: '数据已被家人更新或缺少版本号，请先同步后再写入',
        data: serverValue,
        version: current.version,
        updatedAt: current.updated_at
      }
    }
  }

  const version = newVersion()
  if (current) {
    db.run(
      `UPDATE family_data
       SET value = ?, version = ?, updated_by = ?, updated_at = datetime('now')
       WHERE family_id = ? AND data_key = ?`,
      [value, version, Number(userId), actualFamilyId, dataKey]
    )
  } else {
    db.run(
      `INSERT INTO family_data (family_id, data_key, value, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`,
      [actualFamilyId, dataKey, value, version, Number(userId)]
    )
  }

  return {
    status: 200,
    body: { success: true, version, updatedAt: new Date().toISOString() }
  }
}

/**
 * 带持久化边界的家庭数据写入（路由必须调用本函数）：
 * - 409 冲突 / 400 / 413 等未修改内存的结果不触发写盘；
 * - 200 写入必须落盘成功才返回 success；
 * - 落盘失败会恢复写前整库快照并返回 503 persistence-failed，不留下「内存已改、磁盘未改」。
 * options.save 仅用于测试注入失败；生产走默认原子写盘。
 */
export function writeFamilyDataPersisted(db, params, options = {}) {
  return runPersistedMutation(db, () => writeFamilyData(db, params), {
    save: options.save,
    shouldPersist: result => Boolean(result && result.status === 200),
    failureResult: (error, info) => ({
      status: 503,
      body: {
        success: false,
        reason: 'persistence-failed',
        message: '保存失败：数据未能安全落盘，本次修改已回滚，请稍后重试',
        retryable: info.restored === true && info.degraded !== true,
        restored: info.restored === true,
        degraded: info.degraded === true
      }
    })
  })
}
