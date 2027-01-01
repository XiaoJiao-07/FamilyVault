import express from 'express'
import multer from 'multer'
import path from 'path'
import fs from 'fs'
import crypto from 'crypto'
import { getDatabase } from '../models/database.js'
import { getAuthSession } from '../services/authSessions.js'
import { createAuthGuard } from './auth.js'
import { transcribeAudio } from '../services/whisperService.js'
import { getUploadDir, getMediaBackupDir } from '../config/paths.js'
import { resolveMediaPublicOrigin } from '../config/httpPolicy.js'
import {
  sha256File,
  inspectMediaFile,
  verifyFamilyMedia,
  buildFamilyMediaManifest,
  resolveMediaPath,
  isSafeMediaFilename,
  backupFamilyMediaSync,
  restoreFamilyMediaSync
} from '../services/mediaIntegrity.js'
import {
  signMediaPath,
  authorizeMediaAccess,
  DEFAULT_SIGN_TTL
} from '../services/mediaAccess.js'
import {
  registerMediaFilePersisted,
  deleteMediaFilePersisted,
  listFamilyMediaRows
} from '../services/mediaFiles.js'
import { detectMediaSignatureFromFile } from '../services/mediaSignature.js'

// 兼容原导出：其他模块/测试可从 upload.js 导入签名函数
export { signMediaPath }

/**
 * 媒体上传与访问
 *
 * 安全要点：
 * 1. 上传必须登录，文件登记到家庭（media_files），只能被同家庭的人访问
 * 2. 文件名由服务端随机生成，不采用原始文件名 —— 原实现直接拼接 originalname，
 *    存在路径穿越（../../）风险
 * 3. 不再公开静态目录，改为 HMAC 签名的临时链接；<img> 也能用，泄漏窗口可控
 * 4. 第六轮：上传登记与删除记录接入持久化边界；删除必须先持久化成功再清理物理文件；
 *    媒体记录保存 SHA-256，读取与完整性接口会校验存在性与哈希
 */
const SIGN_TTL = DEFAULT_SIGN_TTL

// 第十九阶段 P1：家庭媒体响应禁止任何浏览器/中间缓存复用。
// 旧实现允许浏览器新鲜缓存 1 小时，会让签名失效、退出登录、切换账号或切换家庭后的旧图片/音频/视频
// 直接从缓存渲染，绕过服务端实时 membership 校验；no-store 强制每次重新鉴权。
const MEDIA_CACHE_CONTROL = 'private, no-store'

// 语音识别单次上限：qwen3-asr-flash 为 5 分钟 / 10MB，超出的整段会失败，
// 这里留一点余量提前判定，避免白等一次长请求
const ASR_MAX_SECONDS = 285
const ASR_MAX_BYTES = 9.5 * 1024 * 1024

// 上传请求硬性边界（第十五阶段审计补充）：单文件 + 少量文本字段 + 受限字段名/长度 + 有界 parts。
// 防止恶意 multipart 通过超大字段值、超长/嵌套字段名、超大数组下标或大量分片耗尽内存/磁盘。
const DEFAULT_MAX_FILE_SIZE = 100 * 1024 * 1024
const UPLOAD_LIMITS = {
  files: 1,
  fields: 20,
  fieldSize: 64 * 1024,
  parts: 24,
  fieldNameSize: 100,
  fieldNestingDepth: 4,
  fieldArrayIndexLimit: 256
}

// busboy 解析畸形 multipart 时抛出的固定错误文案（Multer 会原样 next(err)）
const MALFORMED_MULTIPART_MESSAGES = new Set([
  'Malformed content type',
  'Malformed part header',
  'Multipart: Boundary not found',
  'Unexpected end of form',
  'Unexpected end of file'
])

function isMalformedMultipartError(err) {
  if (!err || err.name === 'MulterError' || err.status) return false
  const message = String(err.message || '')
  return MALFORMED_MULTIPART_MESSAGES.has(message) ||
    message.startsWith('Malformed ') ||
    message.startsWith('Multipart:')
}

function isAbortedUploadError(err) {
  const message = String(err?.message || '')
  return message === 'Request aborted' || message === 'Request closed' || err?.code === 'ECONNRESET'
}

// 扩展名 -> 允许的 MIME/存储类型/真实文件魔数签名。
// 第七轮：扩展名、MIME、实际文件内容三者必须同时匹配，任一伪造都会被拒绝。
const TYPE_DEFS = {
  jpeg: [{ ext: '.jpg', mime: 'image/jpeg', kind: 'image', signature: 'jpeg' }],
  jpg: [{ ext: '.jpg', mime: 'image/jpeg', kind: 'image', signature: 'jpeg' }],
  png: [{ ext: '.png', mime: 'image/png', kind: 'image', signature: 'png' }],
  gif: [{ ext: '.gif', mime: 'image/gif', kind: 'image', signature: 'gif' }],
  webp: [{ ext: '.webp', mime: 'image/webp', kind: 'image', signature: 'webp' }],
  mp3: [{ ext: '.mp3', mime: 'audio/mpeg', kind: 'audio', signature: 'mp3' }],
  wav: [{ ext: '.wav', mime: 'audio/wav', kind: 'audio', signature: 'wav' }],
  m4a: [{ ext: '.m4a', mime: 'audio/mp4', kind: 'audio', signature: 'isobmff' }],
  aac: [{ ext: '.aac', mime: 'audio/aac', kind: 'audio', signature: 'aac' }],
  amr: [{ ext: '.amr', mime: 'audio/amr', kind: 'audio', signature: 'amr' }],
  ogg: [{ ext: '.ogg', mime: 'audio/ogg', kind: 'audio', signature: 'ogg' }],
  oga: [{ ext: '.oga', mime: 'audio/ogg', kind: 'audio', signature: 'ogg' }],
  opus: [
    { ext: '.opus', mime: 'audio/ogg', kind: 'audio', signature: 'ogg' },
    { ext: '.opus', mime: 'audio/opus', kind: 'audio', signature: 'ogg' }
  ],
  // 浏览器 MediaRecorder 录音通常是 audio/webm，视频是 video/webm，按 MIME 区分
  webm: [
    { ext: '.webm', mime: 'audio/webm', kind: 'audio', signature: 'webm' },
    { ext: '.webm', mime: 'video/webm', kind: 'video', signature: 'webm' }
  ],
  mp4: [
    { ext: '.mp4', mime: 'video/mp4', kind: 'video', signature: 'isobmff' },
    { ext: '.mp4', mime: 'audio/mp4', kind: 'audio', signature: 'isobmff' }
  ]
}

function normalizeMime(mime) {
  return String(mime || '').split(';')[0].trim().toLowerCase()
}

/** 扩展名 + MIME 联合判定；不匹配或不受支持返回 null（随后再由魔数校验内容） */
function resolveType(file) {
  const extKey = path.extname(String(file?.originalname || '')).toLowerCase().replace(/^\./, '')
  const candidates = TYPE_DEFS[extKey]
  if (!candidates) return null
  const mime = normalizeMime(file?.mimetype)
  const def = candidates.find(item => item.mime === mime)
  if (!def) return null
  return { ...def, extKey }
}

function unsupportedMediaTypeError() {
  const error = new Error('文件扩展名与 MIME 类型不匹配或不受支持')
  error.status = 415
  error.code = 'UNSUPPORTED_MEDIA_TYPE'
  return error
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

/**
 * 创建上传路由。默认使用生产 getDatabase / getUploadDir / 持久化驱动；
 * 测试可注入内存数据库、临时上传目录与持久化 save（用于故障注入）。
 */
export function createUploadRouter(deps = {}) {
  const resolveDb = deps.getDatabase || getDatabase
  const resolveUploadDir = deps.getUploadDir || getUploadDir
  const resolveBackupDir = deps.getBackupDir || getMediaBackupDir
  const persistenceOptions = deps.persistenceOptions || {}
  const env = deps.env || process.env
  const transcribe = deps.transcribeAudio || transcribeAudio
  // 第二十阶段：认证中间件与上传路由共享同一数据库解析器（会话校验必须查同一库）
  const requireAuth = createAuthGuard(resolveDb, { transport: deps.authTransport })

  const router = express.Router()

  const storage = multer.diskStorage({
    destination: (req, file, cb) => {
      try {
        const dir = resolveUploadDir()
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
        cb(null, dir)
      } catch (error) {
        cb(error)
      }
    },
    filename: (req, file, cb) => {
      const type = resolveType(file)
      // 服务端随机命名，不使用用户提供的文件名
      cb(null, `${Date.now()}-${crypto.randomUUID()}${type ? type.ext : ''}`)
    }
  })

  const maxFileSize = parseInt(process.env.MAX_FILE_SIZE, 10) || DEFAULT_MAX_FILE_SIZE
  const upload = multer({
    storage,
    limits: { ...UPLOAD_LIMITS, fileSize: maxFileSize },
    // 第五十阶段：multipart 文件名按 UTF-8 解码，避免中文文件名（如「年夜饭.png」）被按 latin1 解析成乱码；
    // 仅影响 originalname 的解码字符集，不改变服务端随机命名与类型/魔数校验逻辑。
    defParamCharset: 'utf8',
    fileFilter: (req, file, cb) => {
      if (resolveType(file)) return cb(null, true)
      cb(unsupportedMediaTypeError())
    }
  })

  /** 中间件：当前用户的家庭 */
  async function withFamily(req, res, next) {
    try {
      const db = await resolveDb()
      const membership = queryOne(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [
        Number(req.user.sub)
      ])
      if (!membership) {
        return res.status(409).json({ success: false, message: '账号还没有归属家庭' })
      }
      req.db = db
      req.familyId = Number(membership.family_id)
      // W15: the new shared-album client binds each image upload to its expected
      // family before multipart parsing. This is a consistency check, not authorization.
      if (req.path === '/image' && req.query.expectedFamilyId !== undefined) {
        const raw = req.query.expectedFamilyId
        if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
          return res.status(400).json({ success: false, reason: 'invalid-expected-family', message: '预期家庭标识无效' })
        }
        if (Number(raw) !== req.familyId) {
          return res.status(409).json({ success: false, reason: 'family-scope-changed', message: '当前家庭已切换，请刷新后重试' })
        }
        req.expectedUploadFamily = Number(raw)
      }
      next()
    } catch (error) {
      next(error)
    }
  }

  /** 只清理本次刚上传失败的新文件；绝不触碰其他已有媒体文件 */
  function cleanupFailedUpload(file) {
    if (!file?.path || !file?.filename) return
    try {
      const base = path.resolve(resolveUploadDir())
      const target = path.resolve(String(file.path))
      if (!target.startsWith(base + path.sep)) return
      if (path.basename(target) !== file.filename) return
      if (fs.existsSync(target)) fs.unlinkSync(target)
    } catch (error) {
      console.error('cleanup failed upload error:', error?.message || error)
    }
  }

  function signedUrlFor(req, filename) {
    return signMediaPath(filename, {
      familyId: req.familyId,
      userId: Number(req.user.sub),
      // 第二十阶段：媒体链接绑定会话 sid（不是 JWT 本身），退出登录后随会话撤销
      sessionId: req.user.sid,
      ttl: SIGN_TTL
    })
  }

  /**
   * 上传文件落盘并登记媒体记录：
   * 1) 校验类型/文件存在并计算 SHA-256；
   * 2) 持久化 INSERT（含 sha256）；失败返回 503，调用方清理本次新文件；
   * 3) 成功返回绑定家庭+用户的签名链接。
   */
  async function persistUploadedMedia(req, file, expectedKind, urlForClient = true) {
    const type = resolveType(file)
    if (!type || type.kind !== expectedKind) {
      return {
        ok: false,
        status: 400,
        body: { success: false, message: expectedKind === 'image' ? '只支持图片' : '只支持音频' }
      }
    }
    const dir = resolveUploadDir()
    const filePath = resolveMediaPath(dir, file.filename)
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, status: 500, body: { success: false, message: '上传文件写入失败' } }
    }

    // P1-2：扩展名 + MIME 已通过后，再按真实文件字节校验魔数，三者必须一致
    const detectedSignature = detectMediaSignatureFromFile(filePath)
    if (detectedSignature !== type.signature) {
      return {
        ok: false,
        status: 415,
        body: {
          success: false,
          reason: 'media-type-mismatch',
          message: '上传文件内容与扩展名/MIME 类型不一致',
          expected: type.signature,
          detected: detectedSignature
        }
      }
    }

    let sha256
    try {
      sha256 = await sha256File(filePath)
    } catch (error) {
      console.error('hash uploaded media failed:', error?.message || error)
      return { ok: false, status: 500, body: { success: false, message: '读取上传文件失败' } }
    }

    const registered = registerMediaFilePersisted(req.db, {
      filename: file.filename,
      originalName: file.originalname,
      mimeType: type.mime,
      size: file.size,
      kind: type.kind,
      familyId: req.familyId,
      userId: Number(req.user.sub),
      sha256,
      ...(req.interviewRecordingId ? {interviewRecordingId:req.interviewRecordingId} : {}),
      ...(req.expectedUploadFamily ? { expectedFamilyId: req.expectedUploadFamily, sessionId: req.user.sid } : {})
    }, persistenceOptions)

    if (!registered.ok) {
      return {
        ok: false,
        status: registered.status || 503,
        body: registered.body || { success: false, message: '上传失败' }
      }
    }

    if(registered.reused)cleanupFailedUpload(file)
    return {
      ok: true,
      status: 200,
      data: {
        ...registered.data,
        url: urlForClient ? signedUrlFor(req, registered.data.filename) : null,
        sha256,
        kind: type.kind,
        size: file.size,
        expiresIn: SIGN_TTL / 1000
      }
    }
  }

  /** 上传图片 */
  router.post('/image', requireAuth, withFamily, upload.single('image'), async (req, res) => {
    let persisted = false
    try {
      if (!req.file) return res.status(400).json({ success: false, message: '请上传图片' })
      const result = await persistUploadedMedia(req, req.file, 'image')
      if (!result.ok) {
        cleanupFailedUpload(req.file)
        return res.status(result.status).json(result.body)
      }
      persisted = true
      return res.json({ success: true, data: result.data })
    } catch (error) {
      if (!persisted) cleanupFailedUpload(req.file)
      console.error('upload image failed:', error)
      return res.status(500).json({ success: false, message: '上传失败' })
    }
  })

  /** W15: recover an original after an uncertain upload response.
   * Explicit, read-only lookup by the selected file fingerprint. Only the
   * authenticated uploader's never-associated image in the current family
   * is eligible. Ambiguous matches are not guessed and no file is deleted.
   */
  router.post('/recover-image', requireAuth, withFamily, async (req, res) => {
    res.setHeader('Cache-Control', MEDIA_CACHE_CONTROL)
    const body = req.body || {}
    const expected = body.expectedFamilyId
    const userId = Number(req.user.sub)
    if (!Number.isSafeInteger(expected) || expected <= 0 ||
        typeof body.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(body.sha256) ||
        !Number.isSafeInteger(body.size) || body.size <= 0 || body.size > maxFileSize ||
        typeof body.originalName !== 'string' || !body.originalName || body.originalName.length > 200) {
      return res.status(400).json({success:false,reason:'invalid-recovery-fingerprint',message:'照片校验信息无效'})
    }
    const scopeValid = () => getAuthSession(req.db, req.user.sid, {userId}).ok &&
      Number(queryOne(req.db,'SELECT family_id FROM family_memberships WHERE user_id = ?',[userId])?.family_id) === expected
    const find = () => {
      const stmt = req.db.prepare(`
        SELECT m.* FROM media_files m
        WHERE m.family_id = ? AND m.uploaded_by = ? AND m.kind = 'image'
          AND m.sha256 = ? AND m.size = ? AND m.original_name = ?
          AND NOT EXISTS (SELECT 1 FROM family_album_items i WHERE i.media_id = m.id AND i.family_id = m.family_id)
        ORDER BY m.id DESC LIMIT 2`)
      try {
        stmt.bind([expected,userId,body.sha256,body.size,body.originalName])
        const rows = []
        while(stmt.step()) rows.push(stmt.getAsObject())
        return rows
      } finally {stmt.free()}
    }
    try {
      if (expected !== req.familyId || !scopeValid()) {
        return res.status(409).json({success:false,reason:'family-scope-changed',message:'家庭或登录状态已变化，请刷新重试'})
      }
      const rows = find()
      if (!rows.length) return res.status(404).json({success:false,reason:'recovery-not-found',message:'没有匹配的未关联原图，请勿自动重传'})
      if (rows.length !== 1) return res.status(409).json({success:false,reason:'recovery-ambiguous',message:'有多份匹配原图，无法安全自动选择'})
      const row = rows[0]
      const filePath = resolveMediaPath(resolveUploadDir(),row.filename)
      const integrity = filePath ? await inspectMediaFile(filePath,row) : null
      if (!scopeValid()) return res.status(409).json({success:false,reason:'family-scope-changed',message:'家庭或登录状态已变化，请刷新重试'})
      const current = find()
      if (current.length !== 1 || current[0].id !== row.id) return res.status(409).json({success:false,reason:'recovery-changed',message:'待恢复照片已变化，请刷新重试'})
      if (integrity?.status !== 'ok') return res.status(409).json({success:false,reason:'recovery-integrity-failed',message:'原图完整性检查失败，请联系维护人员'})
      return res.json({success:true,data:{id:Number(row.id),familyId:expected,size:Number(row.size),sha256:row.sha256}})
    } catch(error) {
      console.error('image recovery lookup failed:',error?.message)
      return res.status(500).json({success:false,reason:'recovery-failed',message:'原图查找失败，请稍后重试'})
    }
  })

  // W16: save original only; never invoke transcription or external AI here.
  const recordingIdPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
  function interviewConsent(req,res,next){
    const raw=req.query.expectedFamilyId
    if(typeof raw!=='string'||!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(Number(raw)))return res.status(400).json({success:false,reason:'invalid-expected-family',message:'预期家庭标识无效'})
    if(Number(raw)!==req.familyId)return res.status(409).json({success:false,reason:'family-scope-changed',message:'家庭已切换'})
    const account=req.query.expectedAccountId
    if(typeof account!=='string'||!/^[1-9]\d*$/.test(account)||!Number.isSafeInteger(Number(account)))return res.status(400).json({success:false,reason:'invalid-expected-account',message:'预期录音账号无效'})
    if(Number(account)!==Number(req.user.sub))return res.status(409).json({success:false,reason:'account-scope-changed',message:'录音账号已切换'})
    req.expectedUploadFamily=Number(raw)
    const id=req.query.recordingId
    if(req.query.consent!=='family-share-v1'||typeof id!=='string'||!recordingIdPattern.test(id)){
      return res.status(400).json({success:false,reason:'recording-consent-required',message:'需要有效录音编号及家庭共享授权'})
    }
    req.interviewRecordingId=id
    next()
  }
  router.post('/interview-audio',requireAuth,withFamily,interviewConsent,upload.single('audio'),async(req,res)=>{
    res.setHeader('Cache-Control',MEDIA_CACHE_CONTROL)
    let persisted=false
    try{
      const file=req.file
      if(!file)return res.status(400).json({success:false,message:'请选择原声录音'})
      const type=resolveType(file)
      if(type?.kind!=='audio'||file.originalname!=='yingqin-interview-'+req.interviewRecordingId+type.ext||
        file.size<=0||file.size>10*1024*1024){
        cleanupFailedUpload(file)
        return res.status(400).json({success:false,reason:'invalid-interview-audio',message:'录音格式、编号或大小无效（上限10MB）'})
      }
      const result=await persistUploadedMedia(req,file,'audio')
      if(!result.ok){cleanupFailedUpload(file);return res.status(result.status).json(result.body)}
      persisted=true
      // Reused results must still reference intact originals.
      const originalPath=resolveMediaPath(resolveUploadDir(),result.data.filename)
      const check=originalPath?await inspectMediaFile(originalPath,{size:result.data.size,sha256:result.data.sha256}):null
      if(check?.status!=='ok')return res.status(409).json({success:false,reason:'recording-integrity-failed',message:'原声完整性检查失败，请联系维护人员'})
      if(!getAuthSession(req.db,req.user.sid,{userId:Number(req.user.sub)}).ok||
        Number(queryOne(req.db,'SELECT family_id FROM family_memberships WHERE user_id=?',[Number(req.user.sub)])?.family_id)!==req.familyId){
        return res.status(409).json({success:false,reason:'family-scope-changed',message:'家庭或登录状态已变化'})
      }
      return res.json({success:true,data:{...result.data,recordingId:req.interviewRecordingId,transcriptionStatus:'not-requested'}})
    }catch(error){
      if(!persisted)cleanupFailedUpload(req.file)
      console.error('interview original save failed:',error?.message)
      return res.status(500).json({success:false,message:'保存原声失败'})
    }
  })
  router.get('/interview-audio',requireAuth,withFamily,(req,res)=>{
    res.setHeader('Cache-Control',MEDIA_CACHE_CONTROL)
    if(String(req.familyId)!==req.query.expectedFamilyId)return res.status(409).json({success:false,reason:'family-scope-changed',message:'家庭已切换'})
    const page=Number(req.query.page??1)
    if(!Number.isSafeInteger(page)||page<1||page>10000)return res.status(400).json({success:false,message:'分页无效'})
    const id=req.query.recordingId
    if(id!==undefined&&(typeof id!=='string'||!recordingIdPattern.test(id)))return res.status(400).json({success:false,message:'录音编号无效'})
    const args=[req.familyId,Number(req.user.sub)]
    let where="family_id=? AND uploaded_by=? AND kind='audio' AND original_name LIKE 'yingqin-interview-%'"
    if(id!==undefined){where+=' AND original_name LIKE ?';args.push('yingqin-interview-'+id+'.%')}
    const total=Number(queryOne(req.db,'SELECT COUNT(*) AS c FROM media_files WHERE '+where,args)?.c||0)
    const stmt=req.db.prepare('SELECT * FROM media_files WHERE '+where+' ORDER BY id DESC LIMIT 50 OFFSET ?')
    try{
      stmt.bind([...args,(page-1)*50])
      const items=[]
      while(stmt.step()){
        const row=stmt.getAsObject()
        items.push({id:Number(row.id),familyId:req.familyId,recordingId:String(row.original_name).slice(18,54),
          filename:row.filename,mimeType:row.mime_type,size:Number(row.size),createdAt:row.created_at,
          url:signedUrlFor(req,row.filename),transcriptionStatus:'not-requested'})
      }
      return res.json({success:true,familyId:req.familyId,data:items,pagination:{page,pageSize:50,total}})
    }finally{stmt.free()}
  })

  // W19: explicit transcription of an already persisted original.
  // Never pass a signed family URL to a model; use only the configured Whisper
  // file endpoint, with a separate opt-in from family recording consent.
  const interviewAsrInFlight=new Set()
  // Bounded rolling dispatch budget, in addition to concurrency. Per process only.
  const interviewAsrDispatches=[]
  router.post('/interview-audio/:recordingId/transcribe',requireAuth,withFamily,async(req,res)=>{
    res.setHeader('Cache-Control',MEDIA_CACHE_CONTROL)
    const body=req.body||{},id=req.params.recordingId,userId=Number(req.user.sub)
    const familyId=req.familyId
    const fail=(status,reason,message)=>res.status(status).json({success:false,reason,message})
    if(!Number.isSafeInteger(body.expectedFamilyId)||body.expectedFamilyId!==familyId)return fail(409,'family-scope-changed','家庭已切换，请刷新')
    if(!Number.isSafeInteger(body.expectedAccountId)||body.expectedAccountId<=0)return fail(400,'invalid-expected-account','需要有效的预期录音账号')
    if(body.expectedAccountId!==userId)return fail(409,'account-scope-changed','录音账号已切换')
    if(body.consent!=='interview-asr-v1'||!recordingIdPattern.test(id)||!Number.isSafeInteger(body.mediaId)||body.mediaId<=0)
      return fail(400,'asr-consent-required','需要有效的录音标识及单独的语音识别授权')
    const scopeValid=()=>getAuthSession(req.db,req.user.sid,{userId}).ok&&
      Number(queryOne(req.db,'SELECT family_id FROM family_memberships WHERE user_id=?',[userId])?.family_id)===familyId
    const find=()=>queryOne(req.db,`SELECT * FROM media_files WHERE id=? AND family_id=? AND uploaded_by=? AND kind='audio'
      AND original_name LIKE ?`,[body.mediaId,familyId,userId,'yingqin-interview-'+id+'.%'])
    const key=String(userId)
    if(interviewAsrInFlight.has(key)||interviewAsrInFlight.size>=4)return fail(429,'asr-busy','语音识别正在处理，请稍后重试')
    interviewAsrInFlight.add(key)
    try{
      if(!scopeValid())return fail(409,'family-scope-changed','家庭或登录状态已变化')
      const row=find()
      if(!row)return fail(404,'recording-not-found','原声不存在或不属于当前上传账号')
      if(env.YINGQIN_INTERVIEW_ASR_ENABLED!=='1'||!env.WHISPER_API_URL)return fail(503,'asr-not-configured','语音识别服务尚未启用；原声已保留，可手动填写')
      if(Number(row.size)<=0||Number(row.size)>10*1024*1024)return fail(400,'invalid-recording-size','原声大小不符合识别限制')
      const audioPath=resolveMediaPath(resolveUploadDir(),row.filename)
      const integrity=audioPath?await inspectMediaFile(audioPath,row):null
      if(!scopeValid())return fail(409,'family-scope-changed','家庭或登录状态已变化')
      if(integrity?.status!=='ok')return fail(409,'recording-integrity-failed','原声完整性检查失败')
      const before=find()
      if(!before||before.filename!==row.filename||before.sha256!==row.sha256)return fail(409,'recording-changed','原声记录已变化')
      const now=Date.now()
      while(interviewAsrDispatches.length&&interviewAsrDispatches[0].at<=now-60000)interviewAsrDispatches.shift()
      if(interviewAsrDispatches.length>=30||interviewAsrDispatches.filter(item=>item.key===key).length>=6)
        return fail(429,'asr-rate-limited','语音识别请求过于频繁，请稍后再试')
      interviewAsrDispatches.push({key,at:now})
      const result=await transcribe({audioPath})
      if(!scopeValid())return fail(409,'family-scope-changed','家庭或登录状态已变化')
      const current=find()
      if(!current||current.filename!==row.filename||current.sha256!==row.sha256)return fail(409,'recording-changed','原声记录已变化')
      if(result?.unavailable||result?.demo||result?.provider!=='whisper'||typeof result.text!=='string')
        return fail(503,'asr-unavailable','语音识别服务不可用；原声已保留')
      const text=result.text.trim()
      if(text.length>10000)return fail(502,'asr-invalid-result','语音识别结果异常，请保留原声并手动整理')
      return res.json({success:true,data:{familyId,accountId:userId,mediaId:Number(row.id),recordingId:id,provider:'whisper',text,status:text?'candidate':'empty'}})
    }catch(error){
      console.error('interview transcription failed')
      return fail(502,'asr-failed','语音识别失败；原声未修改，可稍后重试')
    }finally{interviewAsrInFlight.delete(key)}
  })

  /** 上传音频并转文字 */
  router.post('/audio', requireAuth, withFamily, upload.single('audio'), async (req, res) => {
    let persisted = false
    try {
      if (!req.file) return res.status(400).json({ success: false, message: '请上传音频' })
      if(req.file.originalname.startsWith('yingqin-interview-')){
        cleanupFailedUpload(req.file)
        return res.status(400).json({success:false,reason:'reserved-recording-name',message:'采访录音请使用专用保存接口'})
      }
      const result = await persistUploadedMedia(req, req.file, 'audio')
      if (!result.ok) {
        cleanupFailedUpload(req.file)
        return res.status(result.status).json(result.body)
      }
      persisted = true

      const media = result.data
      const duration = Number(req.body.duration) || 0
      let transcription = ''
      let demo = false
      let asr = null
      let skipped = null

      // 太短的录音（<0.8s）多半是误触；过长（>5min / >10MB）超出识别上限，都跳过
      const tooShort = duration > 0 && duration < 0.8
      const tooLong = duration > ASR_MAX_SECONDS || req.file.size > ASR_MAX_BYTES
      const publicUrl = tooShort || tooLong ? null : publicMediaUrl(req, media.url, env)

      if (tooLong) skipped = 'too_long'

      if (publicUrl) {
        try {
          const transcribeResult = await transcribe({ audioPath: req.file.path, publicUrl })
          transcription = transcribeResult.text || ''
          demo = Boolean(transcribeResult.demo)
          asr = transcribeResult.provider || null
          if (transcribeResult.unavailable) {
            asr = null
            skipped = 'unavailable'
          }
        } catch (err) {
          console.error('transcribe failed:', err.message)
          skipped = 'failed'
        }
      }

      return res.json({
        success: true,
        data: { ...media, transcription, demo, asr, skipped, duration }
      })
    } catch (error) {
      if (!persisted) cleanupFailedUpload(req.file)
      console.error('upload audio failed:', error)
      return res.status(500).json({ success: false, message: '上传失败' })
    }
  })

  /** 媒体完整性检查（存在性 + SHA-256 校验；只读，不修改文件） */
  router.get('/integrity', requireAuth, withFamily, async (req, res) => {
    try {
      const report = await verifyFamilyMedia(req.db, req.familyId, {
        uploadDir: resolveUploadDir()
      })
      return res.json({ success: true, data: report })
    } catch (error) {
      console.error('media integrity check failed:', error)
      return res.status(500).json({ success: false, message: '完整性检查失败' })
    }
  })

  /** 媒体备份/归档清单（只读设计输出，不复制/移动/删除文件） */
  router.get('/manifest', requireAuth, withFamily, async (req, res) => {
    try {
      const manifest = await buildFamilyMediaManifest(req.db, req.familyId, {
        uploadDir: resolveUploadDir()
      })
      return res.json({ success: true, data: manifest })
    } catch (error) {
      console.error('media manifest failed:', error)
      return res.status(500).json({ success: false, message: '生成媒体清单失败' })
    }
  })

  /**
   * 真实媒体二进制备份：只读取上传目录，按 <familyId>/<sha256>/<filename> 写入不可变备份目录。
   * 备份前校验源文件 SHA-256，失败明确返回失败；已有备份绝不覆盖；不移动/删除源文件。
   */
  router.post('/backup', requireAuth, withFamily, async (req, res) => {
    try {
      const result = backupFamilyMediaSync(req.db, req.familyId, {
        uploadDir: resolveUploadDir(),
        backupDir: resolveBackupDir(),
        mediaRows: listFamilyMediaRows(req.db, req.familyId)
      })
      if (!result.ok) {
        return res.status(result.status || 409).json({
          success: false,
          reason: 'media-backup-failed',
          message: result.message || '媒体备份失败',
          data: { summary: result.summary, items: result.items }
        })
      }
      return res.json({ success: true, data: result })
    } catch (error) {
      console.error('media backup failed:', error)
      return res.status(503).json({ success: false, reason: 'media-backup-failed', message: '媒体备份失败' })
    }
  })

  /**
   * W22B: real Yingqin settings, explicitly owner-triggered server-local backup.
   * This is not a portable family export. Never return filenames, hashes, paths or
   * unpublished recording metadata to the UI. A synchronous operation is bounded;
   * larger datasets must use the existing operator backup process.
   */
  router.post('/family-media-backup', requireAuth, withFamily, (req, res) => {
    res.setHeader('Cache-Control', MEDIA_CACHE_CONTROL)
    const body = req.body || {}
    const accountId = Number(req.user.sub), familyId = req.familyId
    const fail = (status, reason, message) => res.status(status).json({ success: false, reason, message })
    if (!Number.isSafeInteger(body.expectedFamilyId) || body.expectedFamilyId <= 0 ||
        !Number.isSafeInteger(body.expectedAccountId) || body.expectedAccountId <= 0)
      return fail(400, 'invalid-backup-scope', '需要有效的预期账号和家庭')
    if (body.expectedAccountId !== accountId || body.expectedFamilyId !== familyId)
      return fail(409, 'backup-scope-changed', '账号或家庭已切换')
    if (body.confirmation !== 'server-media-backup-v1')
      return fail(400, 'backup-confirmation-required', '请先确认备份范围')
    try {
      const membership = queryOne(req.db, 'SELECT family_id, role FROM family_memberships WHERE user_id = ?', [accountId])
      if (!getAuthSession(req.db, req.user.sid, {userId: accountId}).ok || Number(membership?.family_id) !== familyId)
        return fail(409, 'backup-scope-changed', '账号或家庭已切换')
      if (membership.role !== 'owner') return fail(403, 'backup-owner-required', '仅家庭创建者可以发起此备份')
      const count = queryOne(req.db, 'SELECT COUNT(*) AS total FROM media_files WHERE family_id = ?', [familyId])
      if (!count || Number(count.total) > 100)
        return fail(409, 'backup-operator-required', '媒体较多，请联系服务器管理员进行完整备份')
      const rows = listFamilyMediaRows(req.db, familyId)
      if (rows.length !== Number(count.total) || rows.some(row => !Number.isSafeInteger(row.size) || row.size < 0) ||
          rows.reduce((sum, row) => sum + row.size, 0) > 128 * 1024 * 1024)
        return fail(409, 'backup-operator-required', '媒体较多或大小无法确认，请联系服务器管理员备份')
      const result = backupFamilyMediaSync(req.db, familyId, {
        uploadDir: resolveUploadDir(), backupDir: resolveBackupDir(), mediaRows: rows
      })
      const data = { familyId, accountId, checkedAt: result.generatedAt, summary: result.summary }
      if (!result.ok) return res.status(result.status || 409).json({
        success: false, reason: 'media-backup-failed', message: '部分或全部媒体未完成校验备份，请联系服务器管理员', data
      })
      return res.json({ success: true, data })
    } catch {
      return fail(503, 'media-backup-failed', '备份未完成，请联系服务器管理员')
    }
  })

  /**
   * 从备份恢复缺失媒体：先校验备份 SHA-256，再临时文件+校验+不覆盖落位。
   * 仅恢复当前登录家庭自己的媒体，已有不同内容的文件绝不覆盖。
   */
  router.post('/restore', requireAuth, withFamily, async (req, res) => {
    try {
      const result = restoreFamilyMediaSync(req.db, req.familyId, {
        uploadDir: resolveUploadDir(),
        backupDir: resolveBackupDir(),
        mediaRows: listFamilyMediaRows(req.db, req.familyId)
      })
      if (!result.ok) {
        return res.status(result.status || 409).json({
          success: false,
          reason: 'media-restore-failed',
          message: result.message || '媒体恢复失败',
          data: { summary: result.summary, items: result.items }
        })
      }
      return res.json({ success: true, data: result })
    } catch (error) {
      console.error('media restore failed:', error)
      return res.status(503).json({ success: false, reason: 'media-restore-failed', message: '媒体恢复失败' })
    }
  })

  /** 为已存在的文件批量换取新的签名链接（链接过期后用） */
  router.get('/sign', requireAuth, withFamily, async (req, res) => {
    try {
      const names = String(req.query.names || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 50)

      const urls = {}
      for (const name of names) {
        if (!isSafeMediaFilename(name)) continue
        const row = queryOne(
          req.db,
          'SELECT filename FROM media_files WHERE filename = ? AND family_id = ?',
          [name, req.familyId]
        )
        if (row) urls[name] = signedUrlFor(req, row.filename)
      }
      return res.json({ success: true, urls, expiresIn: SIGN_TTL / 1000 })
    } catch (error) {
      console.error('sign media failed:', error)
      return res.status(500).json({ success: false, message: '签名失败' })
    }
  })

  /** 读取文件：签名有效 + 当前家庭归属匹配 + 文件存在且哈希完整才返回 */
  router.get('/:filename', async (req, res) => {
    // 所有媒体响应（含失败响应）均不缓存，确保撤销/过期/切换账号后必须回到服务端重新授权
    res.setHeader('Cache-Control', MEDIA_CACHE_CONTROL)
    res.setHeader('Pragma', 'no-cache')
    try {
      const filename = String(req.params.filename || '')
      if (!isSafeMediaFilename(filename)) {
        return res.status(400).end()
      }

      const db = await resolveDb()
      const auth = authorizeMediaAccess(db, {
        filename,
        familyId: req.query.f,
        userId: req.query.u,
        sessionId: req.query.sid,
        expires: req.query.e,
        signature: req.query.s
      })
      if (!auth.ok) {
        return res.status(auth.status).json({
          success: false,
          reason: auth.reason,
          message: auth.message
        })
      }

      const filePath = resolveMediaPath(resolveUploadDir(), filename)
      if (!filePath) return res.status(400).end()

      const integrity = await inspectMediaFile(filePath, auth.row)
      if (!integrity.exists) return res.status(404).end()
      const failed = integrity.status === 'hash-mismatch' ||
        integrity.status === 'size-mismatch' ||
        integrity.status === 'unreadable'
      if (failed) {
        console.error('media integrity failed:', filename, integrity.status)
        return res.status(409).json({
          success: false,
          reason: 'media-integrity-failed',
          status: integrity.status
        })
      }

      res.setHeader('Content-Type', auth.row.mime_type || 'application/octet-stream')
      res.setHeader('Cache-Control', MEDIA_CACHE_CONTROL)
      res.setHeader('Pragma', 'no-cache')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-Media-SHA256', integrity.actualSha256 || '')
      res.setHeader('X-Media-Integrity', integrity.status === 'ok' ? 'verified' : 'unverified')
      return res.sendFile(filePath)
    } catch (error) {
      console.error('serve media failed:', error)
      return res.status(500).end()
    }
  })

  /** 删除自己家庭的媒体：先持久化删除记录，成功后才清理物理文件 */
  router.delete('/:filename', requireAuth, withFamily, async (req, res) => {
    try {
      const filename = String(req.params.filename || '')
      if (!isSafeMediaFilename(filename)) {
        return res.status(400).json({ success: false, message: '媒体文件名无效' })
      }

      const deleted = deleteMediaFilePersisted(
        req.db,
        { filename, familyId: req.familyId },
        persistenceOptions
      )
      if (!deleted.ok) {
        return res.status(deleted.status || 500).json(
          deleted.body || { success: false, message: '删除失败' }
        )
      }

      // 记录删除已持久化成功，才允许清理物理文件；清理失败仅留下可重试的孤儿文件，不丢数据
      const filePath = resolveMediaPath(resolveUploadDir(), filename)
      let fileRemoved = false
      let cleanupPending = false
      if (filePath && fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath)
          fileRemoved = true
        } catch (error) {
          cleanupPending = true
          console.error('physical media cleanup failed after persisted delete:', error?.message || error)
        }
      }
      return res.json({
        success: true,
        data: { filename, fileRemoved, cleanupPending }
      })
    } catch (error) {
      console.error('delete media failed:', error)
      return res.status(500).json({ success: false, message: '删除失败' })
    }
  })

  // multer 类型/大小/协议错误：返回明确 4xx，而不是落入通用 500
  router.use((err, req, res, next) => {
    if (err?.code === 'UNSUPPORTED_MEDIA_TYPE') {
      return res.status(415).json({
        success: false,
        reason: 'unsupported-media-type',
        message: '文件扩展名与 MIME 类型不匹配或不受支持'
      })
    }
    if (err?.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        success: false,
        reason: 'file-too-large',
        message: '上传文件超过大小限制'
      })
    }
    if (err?.name === 'MulterError') {
      return res.status(400).json({
        success: false,
        reason: 'upload-error',
        message: err.message || '上传请求无效'
      })
    }
    if (isMalformedMultipartError(err)) {
      return res.status(400).json({
        success: false,
        reason: 'malformed-multipart',
        message: '上传请求格式无效'
      })
    }
    if (isAbortedUploadError(err)) {
      if (!res.headersSent && !res.destroyed && !req.destroyed) {
        return res.status(400).json({
          success: false,
          reason: 'upload-aborted',
          message: '上传已中断'
        })
      }
      return res.destroy()
    }
    return next(err)
  })

  return router
}

/**
 * 拼出媒体文件的公网绝对地址（供第三方语音识别服务下载）
 * 托管网关对 /api 有 sharecode 保护，链接上必须带上它才能被外部拉取。
 *
 * 第二十阶段 P2：来源必须通过 httpPolicy.resolveMediaPublicOrigin 严格解析：
 * - 优先使用校验通过的 PUBLIC_BASE_URL；
 * - 动态来源受 Express trust proxy 控制、Host 严格校验并受 ALLOWED_HOSTS 白名单约束；
 * - 解析失败返回 null（跳过外部 ASR 拉取），绝不回退到客户端可伪造的 X-Forwarded-Host/Proto。
 */
function publicMediaUrl(req, signedPath, env = process.env) {
  if (!signedPath) return null
  const origin = resolveMediaPublicOrigin(req, env)
  if (!origin.ok) return null
  const base = origin.base

  const sharecode = resolveSharecode(req)
  const tail = sharecode ? `&sharecode=${encodeURIComponent(sharecode)}` : ''
  return `${base}${signedPath}${tail}`
}

function resolveSharecode(req) {
  const candidates = [
    req.body?.sharecode,
    req.query?.sharecode,
    process.env.SHARE_CODE,
    parseSharecode(req.headers.referer)
  ]
  return candidates.map(v => (typeof v === 'string' ? v.trim() : '')).find(Boolean) || ''
}

function parseSharecode(referer) {
  if (!referer) return ''
  try {
    return new URL(referer).searchParams.get('sharecode') || ''
  } catch {
    return ''
  }
}

// 默认生产路由：坚持在请求时读取 getDatabase/getUploadDir，便于测试替换 exports.createUploadRouter
const defaultRouter = createUploadRouter()

export default defaultRouter

