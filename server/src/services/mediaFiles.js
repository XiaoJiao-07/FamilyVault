/**
 * 媒体记录持久化服务：上传登记与删除都通过 runPersistedMutation 落盘边界。
 *
 * - 上传登记：INSERT media_files（含 sha256）必须落盘成功才算成功；失败时内存回滚，
 *   由路由清理刚刚上传的新文件（绝不触碰既有生产媒体文件）。
 * - 删除记录：DELETE media_files 必须先成功落盘并返回，路由才允许执行物理文件清理；
 *   落盘失败时记录回滚且不删除文件，避免“文件已删但记录/事务失败”的永久缺失。
 */

import { runPersistedMutation } from '../models/database.js'
import { isSafeMediaFilename } from './mediaIntegrity.js'
import { getAuthSession } from './authSessions.js'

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

/** 列出某家庭的全部媒体记录（只读；供真实二进制备份/恢复与清单使用） */
export function listFamilyMediaRows(db, familyId) {
  const fid = Number(familyId)
  if (!Number.isInteger(fid) || fid <= 0) return []
  return queryAll(db, 'SELECT * FROM media_files WHERE family_id = ? ORDER BY id ASC', [fid])
}

function persistenceFailure(failureMessage) {
  return (error, info) => ({
    ok: false,
    status: 503,
    body: {
      success: false,
      reason: 'persistence-failed',
      message: failureMessage,
      retryable: info.restored === true && info.degraded !== true,
      restored: info.restored === true,
      degraded: info.degraded === true
    },
    error
  })
}

/**
 * 登记一个新上传的媒体文件（写入媒体记录 + SHA-256）。
 * @returns {{ ok:boolean, status:number, data?:object, body?:object, error?:Error }}
 */
export function registerMediaFilePersisted(db, params = {}, options = {}) {
  const failureResult = persistenceFailure('媒体登记未能安全落盘，本次写入已回滚，请稍后重试')
  return runPersistedMutation(db, () => {
    const filename = String(params.filename || '')
    if (!isSafeMediaFilename(filename)) {
      return { ok: false, status: 400, body: { success: false, message: '媒体文件名无效' } }
    }
    const sha256 = String(params.sha256 || '').toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      return { ok: false, status: 400, body: { success: false, message: '媒体 SHA-256 无效' } }
    }
    const familyId = Number(params.familyId)
    const userId = Number(params.userId)
    if (!Number.isInteger(familyId) || familyId <= 0 || !Number.isInteger(userId) || userId <= 0) {
      return { ok: false, status: 400, body: { success: false, message: '媒体归属信息无效' } }
    }
    // A W15 upload may spend time receiving and hashing a file. Recheck both
    // membership and session inside the persisted mutation, immediately before INSERT.
    if (params.expectedFamilyId !== undefined) {
      if (!getAuthSession(db, params.sessionId, { userId }).ok) {
        return { ok: false, status: 401, body: { success: false, reason: 'unauthorized', message: '登录已失效，请重新登录' } }
      }
      const membership = queryOne(db, 'SELECT family_id FROM family_memberships WHERE user_id = ?', [userId])
      if (Number(params.expectedFamilyId) !== familyId || Number(membership?.family_id) !== familyId) {
        return { ok: false, status: 409, body: { success: false, reason: 'family-scope-changed', message: '当前家庭已切换，请刷新后重试' } }
      }
    }
    // W16: one client recording ID maps to one original within the authenticated uploader/family.
    if(params.interviewRecordingId){
      const previous=queryOne(db,`SELECT * FROM media_files WHERE family_id=? AND uploaded_by=? AND kind='audio'
        AND original_name LIKE ? LIMIT 1`,[familyId,userId,'yingqin-interview-'+params.interviewRecordingId+'.%'])
      if(previous){
        if(previous.sha256!==sha256||Number(previous.size)!==Number(params.size)){
          return {ok:false,status:409,body:{success:false,reason:'recording-id-conflict',message:'录音编号已用于其他原声'}}
        }
        return {ok:true,status:200,reused:true,data:{id:Number(previous.id),filename:previous.filename,
          originalName:previous.original_name,mimeType:previous.mime_type,size:Number(previous.size),
          kind:'audio',familyId,sha256}}
      }
    }
    if (queryOne(db, 'SELECT id FROM media_files WHERE filename = ?', [filename])) {
      return { ok: false, status: 409, body: { success: false, message: '媒体文件已存在' } }
    }

    const size = params.size === null || params.size === undefined ? null : Number(params.size)
    db.run(
      `INSERT INTO media_files
         (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        filename,
        String(params.originalName || '').slice(0, 200),
        String(params.mimeType || 'application/octet-stream').slice(0, 100),
        size,
        String(params.kind || 'image'),
        familyId,
        userId,
        sha256
      ]
    )
    const inserted = db.exec('SELECT last_insert_rowid() AS id')
    const id = inserted.length ? inserted[0].values[0][0] : null
    return {
      ok: true,
      status: 200,
      data: {
        id,
        filename,
        originalName: String(params.originalName || '').slice(0, 200),
        mimeType: String(params.mimeType || 'application/octet-stream'),
        size,
        kind: String(params.kind || 'image'),
        familyId,
        sha256
      }
    }
  }, {
    save: options.save,
    shouldPersist: result => Boolean(result && result.ok === true),
    failureResult
  })
}

/**
 * 删除某家庭的媒体记录（仅 DB 行，不触碰物理文件）。
 * 只有返回 ok=true 表示删除已经持久化成功，调用方才可以清理物理文件。
 */
export function deleteMediaFilePersisted(db, { filename, familyId } = {}, options = {}) {
  const failureResult = persistenceFailure('删除未能安全落盘，媒体记录与文件均保持原状，请稍后重试')
  return runPersistedMutation(db, () => {
    const name = String(filename || '')
    if (!isSafeMediaFilename(name)) {
      return { ok: false, status: 400, body: { success: false, message: '媒体文件名无效' } }
    }
    const fid = Number(familyId)
    if (!Number.isInteger(fid) || fid <= 0) {
      return { ok: false, status: 400, body: { success: false, message: '家庭信息无效' } }
    }
    const row = queryOne(
      db,
      'SELECT * FROM media_files WHERE filename = ? AND family_id = ?',
      [name, fid]
    )
    if (!row) {
      return { ok: false, status: 404, body: { success: false, message: '文件不存在' } }
    }
    // Interview originals may be referenced by more than one draft/record.
    // Until an explicit authorized deletion/retention workflow checks those references,
    // the generic family media delete route must not remove an original.
    if(row.kind==='audio'&&String(row.original_name||'').startsWith('yingqin-interview-')){
      return {ok:false,status:409,body:{success:false,reason:'interview-original-protected',message:'采访原声暂不支持通过通用媒体接口删除'}}
    }
    db.run('DELETE FROM media_files WHERE id = ? AND family_id = ?', [row.id, fid])
    return { ok: true, status: 200, row }
  }, {
    save: options.save,
    shouldPersist: result => Boolean(result && result.ok === true),
    failureResult
  })
}
