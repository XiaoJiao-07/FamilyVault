/**
 * W13 真实业务接入基础接口（/api/yingqin）：
 * - 所有接口要求登录（authRequired）与当前有效家庭 membership（与 /api/data、/api/family 同一策略）；
 * - 家庭归属只取认证会话用户的当前 membership，绝不采信请求体/查询参数里的 familyId；
 * - 提供真实业务适配层所需：当前身份/家庭、家庭成员、家庭人物、亲属关系、动态称谓、个人称呼、
 *   账号-人物确认关联（未经确认不自动绑定）、家庭切换后前端适配层刷新所需数据结构。
 */
import express from 'express'
import bcrypt from 'bcryptjs'
import { createFamilyForUser, getDatabase, runPersistedMutation } from '../models/database.js'
import { aiStatus, generateRealFollowup, generateStoryDraft } from '../services/aiService.js'
import { createAuthSession, getAuthSession } from '../services/authSessions.js'
import { createFamily } from '../services/familyJoin.js'
import { publishInterviewRecord, readInterviewRecord, listInterviewRecords } from '../services/yingqinInterviewRecords.js'
import { createAuthGuard, familyOf, publicUser, signAuthToken } from './auth.js'
import {
  confirmSelfPersonLink,
  getIdentityState,
  listPersonalAliases,
  removePersonalAlias,
  resolveKinshipTerm,
  resolveKinshipTerms,
  setPersonalAlias,
  unlinkSelfPerson
} from '../services/kinship/service.js'
import {
  addRelationship,
  createPerson,
  deleteRelationship,
  getFamilyPerson,
  listFamilyAccountLinks,
  listFamilyPersons,
  listFamilyRelationships,
  updatePerson
} from '../services/kinship/repository.js'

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

function parseId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value.trim())) {
    const n = Number(value.trim())
    if (Number.isSafeInteger(n)) return n
  }
  return null
}

function sendFailure(res, result) {
  return res.status(result.status || 500).json({
    success: false,
    reason: result.code || 'error',
    message: result.message || '请求失败',
    ...(result.existingPersonId ? { existingPersonId: result.existingPersonId } : {}),
    ...(result.retryable !== undefined ? { retryable: result.retryable } : {})
  })
}

/** 在持久化边界内执行 W13 写操作：校验失败不落盘，成功必须落盘成功才返回 200 */
function runKinMutation(db, mutate, persistenceOptions = null) {
  const wrapped = runPersistedMutation(db, () => {
    const outcome = mutate()
    return { outcome, persist: Boolean(outcome && outcome.ok === true) }
  }, {
    ...(persistenceOptions || {}),
    shouldPersist: result => Boolean(result && result.persist),
    failureResult: (error, info) => ({
      outcome: {
        ok: false,
        status: 503,
        code: 'persistence-failed',
        message: '保存失败：数据未能安全落盘，本次修改已回滚，请稍后重试',
        retryable: info.restored === true && info.degraded !== true
      },
      persist: false
    })
  })
  return wrapped.outcome
}

function linkedAccountsByPerson(db, familyId) {
  const links = listFamilyAccountLinks(db, familyId)
  const map = new Map()
  for (const link of links) {
    if (!map.has(link.personId)) map.set(link.personId, [])
    map.get(link.personId).push({
      userId: link.userId,
      username: link.username,
      displayName: link.displayName,
      linkStatus: link.linkStatus,
      source: link.source,
      linkedAt: link.linkedAt
    })
  }
  return map
}

export function createYingqinRouter(deps = {}) {
  const resolveDb = deps.getDatabase || getDatabase
  const persistence = deps.persistence || null
  const router = express.Router()
  const requireAuth = createAuthGuard(resolveDb, { transport: deps.authTransport })

  /**
   * W14 首次使用真实注册（仅显式开启 YINGQIN_SELF_REGISTRATION_ENABLED=1 的隔离环境可用）。
   * 不降低既有 /api/auth/register 的邀请码守卫；默认关闭，避免无邀请码注册被误开放到生产。
   * 注册时创建账户与本人家庭并设为 owner，但不自动创建/绑定任何真实人物。
   */
  router.post('/onboarding/register', async (req, res) => {
    if (String(process.env.YINGQIN_SELF_REGISTRATION_ENABLED || '').trim() !== '1') {
      return res.status(403).json({
        success: false,
        reason: 'self-registration-disabled',
        message: '当前环境未开启自助注册，请使用邀请码通过 /api/auth/register 注册'
      })
    }
    try {
      const username = String(req.body?.username || '').trim()
      const displayName = String(req.body?.displayName || '').trim()
      const password = String(req.body?.password || '')
      const familyName = String(req.body?.familyName || '').trim()
      if (!/^[A-Za-z0-9_]{4,20}$/.test(username)) {
        return res.status(400).json({ success: false, reason: 'invalid-username', message: '用户名需为 4-20 位字母、数字或下划线' })
      }
      if (!displayName || [...displayName].length > 20) {
        return res.status(400).json({ success: false, reason: 'invalid-display-name', message: '昵称不能为空且不超过 20 个字' })
      }
      if (password.length < 6 || password.length > 72) {
        return res.status(400).json({ success: false, reason: 'invalid-password', message: '密码长度需为 6-72 位' })
      }
      if (familyName && [...familyName].length > 30) {
        return res.status(400).json({ success: false, reason: 'invalid-family-name', message: '家庭名称不超过 30 个字' })
      }
      const db = await resolveDb()
      if (queryOne(db, 'SELECT id FROM users WHERE username = ?', [username])) {
        return res.status(409).json({ success: false, reason: 'username-taken', message: '该用户名已被使用' })
      }
      const passwordHash = await bcrypt.hash(password, 10)
      const saved = runPersistedMutation(db, () => {
        if (queryOne(db, 'SELECT id FROM users WHERE username = ?', [username])) {
          return { ok: false, status: 409, success: false, reason: 'username-taken', message: '该用户名已被使用' }
        }
        db.run('BEGIN TRANSACTION')
        try {
          db.run(
            "INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, 'member')",
            [username, displayName, passwordHash]
          )
          const user = queryOne(db, 'SELECT * FROM users WHERE username = ?', [username])
          const family = createFamilyForUser(db, user, familyName || `${displayName}的家`)
          if (!family) throw new Error('failed to create family')
          const authSession = createAuthSession(db, user.id)
          db.run('COMMIT')
          return { ok: true, user, family, authSession }
        } catch (error) {
          try { db.run('ROLLBACK') } catch { /* 回滚失败不覆盖原始错误 */ }
          throw error
        }
      }, {
        ...(persistence || {}),
        shouldPersist: outcome => Boolean(outcome && outcome.ok === true),
        failureResult: (error, info) => ({
          ok: false,
          status: 503,
          success: false,
          reason: 'persistence-failed',
          message: '注册数据未能安全落盘，本次注册已回滚，请稍后重试',
          retryable: info.restored === true && info.degraded !== true
        })
      })
      if (!saved.ok) return res.status(saved.status || 500).json(saved)
      const { user, family, authSession } = saved
      const token = signAuthToken(user, authSession.sid)
      res.set('Cache-Control', 'no-store')
      return res.json({
        success: true,
        token,
        user: { ...publicUser(user), ...familyOf(db, user.id) },
        family
      })
    } catch (error) {
      console.error('yingqin onboarding register failed:', error)
      return res.status(500).json({ success: false, reason: 'register-failed', message: '注册失败，请稍后重试' })
    }
  })

  router.use(requireAuth)

  /** 解析当前用户、当前家庭 membership；未归属家庭返回 409 */
  router.use(async (req, res, next) => {
    try {
      const db = await resolveDb()
      const userId = Number(req.user.sub)
      const membership = queryOne(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [userId])
      if (!membership) {
        return res.status(409).json({ success: false, reason: 'family-required', message: '账号还没有归属家庭，请重新登录' })
      }
      req.db = db
      req.w13 = { userId, familyId: Number(membership.family_id), membershipRole: membership.role }
      return next()
    } catch (error) {
      return next(error)
    }
  })

  // W18-A: explicit family publication, independent of AI and legacy client data keys.
  function interviewReadScope(req,res,next){
    res.set('Cache-Control','no-store')
    if(req.query.expectedFamilyId!==String(req.w13.familyId)||req.query.expectedAccountId!==String(req.w13.userId)){
      return res.status(409).json({success:false,reason:'interview-scope-changed',message:'当前账号或家庭已切换'})
    }
    next()
  }
  router.get('/interviews',interviewReadScope,(req,res)=>{
    try{
      const r=listInterviewRecords(req.db,{familyId:req.w13.familyId,
        page:Number(req.query.page??1),pageSize:Number(req.query.pageSize??20)})
      return res.status(r.status).json(r.body)
    }catch(error){
      console.error('interview record list failed:',error?.message)
      return res.status(500).json({success:false,message:'读取采访记录失败'})
    }
  })
  router.get('/interviews/:id',interviewReadScope,(req,res)=>{
    try{
      const r=readInterviewRecord(req.db,{familyId:req.w13.familyId,recordId:req.params.id})
      return res.status(r.status).json(r.body)
    }catch(error){
      console.error('interview record read failed:',error?.message)
      return res.status(500).json({success:false,message:'读取采访记录失败'})
    }
  })
  router.post('/interviews',(req,res)=>{
    res.set('Cache-Control','no-store')
    if(!req.is('application/json'))return res.status(415).json({success:false,message:'采访发布必须使用 JSON'})
    try{
      const r=publishInterviewRecord(req.db,{familyId:req.w13.familyId,userId:req.w13.userId,sessionId:req.user.sid,body:req.body},persistence||{})
      return res.status(r.status).json(r.body)
    }catch(error){
      console.error('interview publication failed:',error?.message)
      return res.status(500).json({success:false,message:'采访发布失败，请保留草稿'})
    }
  })

  // W24: explicitly consented text only; no media or profile identifiers to provider.
  const followInFlight=new Set(),followCalls=[]
  router.post('/interviews/followup',async(req,res)=>{
    res.set('Cache-Control','no-store')
    const {userId,familyId}=req.w13,b=req.body||{}
    const fail=(status,reason,message)=>res.status(status).json({success:false,reason,message})
    if(!req.is('application/json')||b.consent!=='interview-followup-v1')return fail(400,'followup-consent-required','需要单独的 AI 文字处理授权')
    if(b.expectedAccountId!==userId||b.expectedFamilyId!==familyId)return fail(409,'interview-scope-changed','当前账号或家庭已切换')
    if(typeof b.topic!=='string'||b.topic.length>200||!Array.isArray(b.turns)||b.turns.length<1||b.turns.length>12||
      b.turns.some(t=>!t||!['prompt','response'].includes(t.role)||typeof t.text!=='string'||!t.text.trim()||t.text.length>1000)||
      b.turns.at(-1).role!=='response')return fail(400,'invalid-followup-context','需要最近的有效问答及最后一条家人回答')
    const scopeOK=()=>getAuthSession(req.db,req.user.sid,{userId}).ok&&Number(queryOne(req.db,'SELECT family_id FROM family_memberships WHERE user_id=?',[userId])?.family_id)===familyId
    if(!scopeOK())return fail(409,'interview-scope-changed','当前账号或家庭已切换')
    if(process.env.YINGQIN_INTERVIEW_FOLLOWUP_ENABLED!=='1'||aiStatus().mode!=='live')return fail(503,'followup-not-configured','真实 AI 追问尚未启用，可继续使用预设问题')
    const now=Date.now()
    while(followCalls.length&&followCalls[0].at<=now-60000)followCalls.shift()
    if(followInFlight.has(userId)||followInFlight.size>=4||followCalls.length>=30||followCalls.filter(c=>c.userId===userId).length>=6)return fail(429,'followup-rate-limited','AI 追问请求过于频繁，请稍后重试')
    followInFlight.add(userId);followCalls.push({userId,at:now})
    try{
      const result=await generateRealFollowup({topic:b.topic.trim(),turns:b.turns.map(t=>({role:t.role,text:t.text.trim()}))})
      if(!scopeOK())return fail(409,'interview-scope-changed','当前账号或家庭已切换')
      if(!result)return fail(503,'followup-unavailable','AI 追问暂不可用，请继续手动采访')
      return res.json({success:true,data:{familyId,accountId:userId,...result,status:'generated'}})
    }catch{
      return fail(502,'followup-failed','AI 追问未生成，请重试或使用预设问题')
    }finally{followInFlight.delete(userId)}
  })

  router.post('/interviews/story-draft',async(req,res)=>{
    res.set('Cache-Control','no-store')
    const {userId,familyId}=req.w13,b=req.body||{}
    const fail=(status,reason,message)=>res.status(status).json({success:false,reason,message})
    if(!req.is('application/json')||b.consent!=='interview-story-v1')return fail(400,'story-consent-required','需要单独的 AI 文字处理授权')
    if(b.expectedAccountId!==userId||b.expectedFamilyId!==familyId)return fail(409,'interview-scope-changed','当前账号或家庭已切换')
    if(typeof b.text!=='string'||!b.text.trim()||b.text.length>8000)return fail(400,'invalid-story-text','请提供不超过 8000 字的故事正文')
    const scopeOK=()=>getAuthSession(req.db,req.user.sid,{userId}).ok&&Number(queryOne(req.db,'SELECT family_id FROM family_memberships WHERE user_id=?',[userId])?.family_id)===familyId
    if(!scopeOK())return fail(409,'interview-scope-changed','当前账号或家庭已切换')
    if(process.env.YINGQIN_INTERVIEW_STORY_ENABLED!=='1'||aiStatus().mode!=='live')return fail(503,'story-not-configured','真实 AI 整理尚未启用，可继续使用手动整理')
    const now=Date.now()
    while(followCalls.length&&followCalls[0].at<=now-60000)followCalls.shift()
    if(followInFlight.has(userId)||followInFlight.size>=4||followCalls.length>=30||followCalls.filter(c=>c.userId===userId).length>=6)return fail(429,'story-rate-limited','AI 整理请求过于频繁，请稍后重试')
    followInFlight.add(userId);followCalls.push({userId,at:now})
    try{
      const result=await generateStoryDraft(b.text.trim())
      if(!scopeOK())return fail(409,'interview-scope-changed','当前账号或家庭已切换')
      if(!result)return fail(503,'story-unavailable','AI 整理暂不可用，请继续手动整理')
      return res.json({success:true,data:{familyId,accountId:userId,...result,status:'generated'}})
    }catch{
      return fail(502,'story-failed','AI 整理未生成，请重试或使用预设问题')
    }finally{followInFlight.delete(userId)}
  })

  /** 当前账号 + 当前家庭 + 人物关联状态（前端适配层 bootstrap 用） */
  router.get('/identity', async (req, res) => {
    try {
      const { db, w13 } = req
      const accountRow = queryOne(db, 'SELECT id, username, display_name, role FROM users WHERE id = ?', [w13.userId])
      const familyRow = queryOne(db, 'SELECT id, name, created_at FROM families WHERE id = ?', [w13.familyId])
      const memberCountRow = queryOne(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE family_id = ?', [w13.familyId])
      const identity = getIdentityState(db, { familyId: w13.familyId, userId: w13.userId })
      return res.json({
        success: true,
        data: {
          account: {
            id: w13.userId,
            username: accountRow?.username || req.user.username || '',
            displayName: accountRow?.display_name || accountRow?.username || '',
            role: accountRow?.role || 'member'
          },
          family: {
            id: w13.familyId,
            name: familyRow?.name || '',
            role: w13.membershipRole,
            memberCount: Number(memberCountRow?.c || 0)
          },
          viewerPersonId: identity.viewerPersonId,
          link: identity.link,
          pendingLink: identity.pendingLink
        }
      })
    } catch (error) {
      console.error('yingqin identity failed:', error)
      return res.status(500).json({ success: false, message: '获取当前身份信息失败' })
    }
  })

  /** 家庭人物列表（附该家庭内账号关联摘要） */
  router.get('/persons', async (req, res) => {
    try {
      const { db, w13 } = req
      const linkMap = linkedAccountsByPerson(db, w13.familyId)
      const persons = listFamilyPersons(db, w13.familyId).map(p => ({
        ...p,
        linkedAccounts: linkMap.get(p.id) || []
      }))
      return res.json({ success: true, data: persons })
    } catch (error) {
      console.error('yingqin persons failed:', error)
      return res.status(500).json({ success: false, message: '读取家庭人物失败' })
    }
  })

  /** 单个家庭人物资料 + 与其直接相关的关系边 */
  router.get('/persons/:id', async (req, res) => {
    try {
      const { db, w13 } = req
      const personId = parseId(req.params.id)
      if (!personId) return res.status(400).json({ success: false, reason: 'invalid-person-id', message: '人物 ID 无效' })
      const person = getFamilyPerson(db, w13.familyId, personId)
      if (!person) return res.status(404).json({ success: false, reason: 'person-not-found', message: '人物不存在或不属于当前家庭' })
      const linkMap = linkedAccountsByPerson(db, w13.familyId)
      const relationships = listFamilyRelationships(db, w13.familyId)
        .filter(r => r.fromPersonId === personId || r.toPersonId === personId)
      return res.json({
        success: true,
        data: { ...person, linkedAccounts: linkMap.get(personId) || [], relationships }
      })
    } catch (error) {
      console.error('yingqin person detail failed:', error)
      return res.status(500).json({ success: false, message: '读取人物资料失败' })
    }
  })

  /** 亲属关系读取（当前家庭全部关系边） */
  router.get('/relationships', async (req, res) => {
    try {
      const { db, w13 } = req
      const relationships = listFamilyRelationships(db, w13.familyId)
      return res.json({ success: true, data: relationships })
    } catch (error) {
      console.error('yingqin relationships failed:', error)
      return res.status(500).json({ success: false, message: '读取亲属关系失败' })
    }
  })

  /** 动态称谓：单目标（支持 locale；viewerPersonId 仅做一致性核对） */
  router.get('/kinship/term', async (req, res) => {
    try {
      const { db, w13 } = req
      const result = resolveKinshipTerm(db, {
        familyId: w13.familyId,
        userId: w13.userId,
        targetPersonId: req.query.targetPersonId,
        viewerPersonId: req.query.viewerPersonId ?? null,
        locale: req.query.locale || undefined
      })
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin kinship term failed:', error)
      return res.status(500).json({ success: false, message: '计算亲属称谓失败' })
    }
  })

  /** 动态称谓：当前家庭全部人物批量 */
  router.get('/kinship/terms', async (req, res) => {
    try {
      const { db, w13 } = req
      const result = resolveKinshipTerms(db, {
        familyId: w13.familyId,
        userId: w13.userId,
        locale: req.query.locale || undefined
      })
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin kinship terms failed:', error)
      return res.status(500).json({ success: false, message: '计算亲属称谓失败' })
    }
  })

  /** 当前用户的个人称呼列表（仅本人可见） */
  router.get('/aliases', async (req, res) => {
    try {
      const { db, w13 } = req
      const result = listPersonalAliases(db, { familyId: w13.familyId, userId: w13.userId })
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin aliases failed:', error)
      return res.status(500).json({ success: false, message: '读取个人称呼失败' })
    }
  })

  /** 修改当前用户对某个人物的私人称呼（只影响当前用户） */
  router.put('/aliases/:personId', async (req, res) => {
    try {
      const { db, w13 } = req
      const personId = parseId(req.params.personId)
      if (!personId) return res.status(400).json({ success: false, reason: 'invalid-person-id', message: '人物 ID 无效' })
      const result = runKinMutation(db, () => setPersonalAlias(db, {
        familyId: w13.familyId,
        userId: w13.userId,
        targetPersonId: personId,
        alias: req.body?.alias,
        locale: req.body?.locale ? String(req.body.locale).slice(0, 16) : null
      }), persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin alias put failed:', error)
      return res.status(500).json({ success: false, message: '保存个人称呼失败' })
    }
  })

  /** 删除当前用户对某个人物的私人称呼 */
  router.delete('/aliases/:personId', async (req, res) => {
    try {
      const { db, w13 } = req
      const personId = parseId(req.params.personId)
      if (!personId) return res.status(400).json({ success: false, reason: 'invalid-person-id', message: '人物 ID 无效' })
      const result = runKinMutation(db, () => removePersonalAlias(db, {
        familyId: w13.familyId,
        userId: w13.userId,
        targetPersonId: personId
      }), persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin alias delete failed:', error)
      return res.status(500).json({ success: false, message: '删除个人称呼失败' })
    }
  })

  /** 本人确认在当前家庭关联到某个人物（把未确认迁移关联升级为已确认，或新建已确认关联） */
  router.post('/person-links/confirm', async (req, res) => {
    try {
      const { db, w13 } = req
      const personId = parseId(req.body?.personId)
      if (!personId) return res.status(400).json({ success: false, reason: 'invalid-person-id', message: '人物 ID 无效' })
      const result = runKinMutation(db, () => confirmSelfPersonLink(db, {
        familyId: w13.familyId,
        userId: w13.userId,
        personId
      }), persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.json({
        success: true,
        data: {
          link: result.link || null,
          created: result.created === true,
          confirmed: result.confirmed === true || result.created === true,
          alreadyConfirmed: result.alreadyConfirmed === true
        }
      })
    } catch (error) {
      console.error('yingqin link confirm failed:', error)
      return res.status(500).json({ success: false, message: '确认人物关联失败' })
    }
  })

  /** 解除当前账号在当前家庭的人物关联（不删除人物，不影响其他家庭） */
  router.delete('/person-links', async (req, res) => {
    try {
      const { db, w13 } = req
      const result = runKinMutation(db, () => unlinkSelfPerson(db, {
        familyId: w13.familyId,
        userId: w13.userId
      }), persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin link delete failed:', error)
      return res.status(500).json({ success: false, message: '解除人物关联失败' })
    }
  })

  /** 完善个人昵称（仅当前账号，家庭角色与权限保持不变） */
  router.put('/profile', async (req, res) => {
    try {
      const { db, w13 } = req
      const displayName = String(req.body?.displayName || '').trim()
      if (!displayName || [...displayName].length > 20) {
        return res.status(400).json({ success: false, reason: 'invalid-display-name', message: '昵称不能为空且不超过 20 个字' })
      }
      const result = runKinMutation(db, () => {
        db.run('UPDATE users SET display_name = ? WHERE id = ?', [displayName, w13.userId])
        return { ok: true, data: { ...publicUser(queryOne(db, 'SELECT * FROM users WHERE id = ?', [w13.userId])), ...familyOf(db, w13.userId) } }
      }, persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin profile update failed:', error)
      return res.status(500).json({ success: false, message: '更新个人资料失败' })
    }
  })

  /** 创建新家庭（显式确认后归档旧家庭身份，旧数据完整保留） */
  router.post('/families', async (req, res) => {
    try {
      const { db, w13 } = req
      const result = runKinMutation(db, () => createFamily(db, {
        userId: w13.userId,
        name: req.body?.name,
        confirmArchive: req.body?.confirmArchive === true
      }), persistence)
      if (!result.ok) {
        if (result.confirmationRequired) {
          return res.status(409).json({
            success: false,
            confirmationRequired: true,
            archivedFrom: result.archivedFrom ?? null,
            message: result.message
          })
        }
        return sendFailure(res, result)
      }
      return res.json({
        success: true,
        data: {
          id: result.familyId,
          name: String(req.body?.name || '').trim().slice(0, 30),
          inviteCode: result.inviteCode,
          role: result.role,
          archivedFrom: result.archivedFrom ?? null
        }
      })
    } catch (error) {
      console.error('yingqin create family failed:', error)
      return res.status(500).json({ success: false, message: '创建家庭失败' })
    }
  })

  /** 新增家庭人物（不自动关联任何账户，不推断性别/年龄/关系） */
  router.post('/persons', async (req, res) => {
    try {
      const { db, w13 } = req
      const result = runKinMutation(db, () => {
        try {
          const person = createPerson(db, {
            familyId: w13.familyId,
            displayName: req.body?.displayName,
            gender: req.body?.gender ?? null,
            birthDate: req.body?.birthDate ?? null,
            deathDate: req.body?.deathDate ?? null,
            isDeceased: req.body?.isDeceased === true,
            hometown: req.body?.hometown ?? null,
            occupation: req.body?.occupation ?? null,
            bio: req.body?.bio ?? null
          })
          return { ok: true, data: person }
        } catch (error) {
          return { ok: false, status: 400, code: 'invalid-person', message: '人物姓名不能为空或字段格式不正确' }
        }
      }, persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.status(201).json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin person create failed:', error)
      return res.status(500).json({ success: false, message: '新增人物失败' })
    }
  })

  /** 编辑家庭人物资料（只写入显式字段） */
  router.put('/persons/:id', async (req, res) => {
    try {
      const { db, w13 } = req
      const personId = parseId(req.params.id)
      if (!personId) return res.status(400).json({ success: false, reason: 'invalid-person-id', message: '人物 ID 无效' })
      const result = runKinMutation(db, () => {
        try {
          const person = updatePerson(db, {
            familyId: w13.familyId,
            personId,
            displayName: req.body?.displayName,
            gender: req.body?.gender,
            birthDate: req.body?.birthDate,
            deathDate: req.body?.deathDate,
            isDeceased: req.body?.isDeceased,
            hometown: req.body?.hometown,
            occupation: req.body?.occupation,
            bio: req.body?.bio
          })
          if (!person) return { ok: false, status: 404, code: 'person-not-found', message: '人物不存在或不属于当前家庭' }
          return { ok: true, data: person }
        } catch (error) {
          return { ok: false, status: 400, code: 'invalid-person', message: '人物资料字段格式不正确' }
        }
      }, persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin person update failed:', error)
      return res.status(500).json({ success: false, message: '更新人物资料失败' })
    }
  })

  /** 建立亲属关系（仅当前家庭内人物；parent 方向为 from 是 to 的父母） */
  router.post('/relationships', async (req, res) => {
    try {
      const { db, w13 } = req
      const result = runKinMutation(db, () => {
        try {
          const relationship = addRelationship(db, {
            familyId: w13.familyId,
            fromPersonId: req.body?.fromPersonId,
            toPersonId: req.body?.toPersonId,
            relationType: req.body?.relationType,
            source: 'manual'
          })
          return { ok: true, data: relationship }
        } catch (error) {
          return { ok: false, status: 400, code: 'invalid-relationship', message: '关系无效：请确认人物属于当前家庭、非自关联且类型合法' }
        }
      }, persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.status(201).json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin relationship create failed:', error)
      return res.status(500).json({ success: false, message: '建立关系失败' })
    }
  })

  /** 解除亲属关系（只解除关系，不删除人物资料） */
  router.delete('/relationships', async (req, res) => {
    try {
      const { db, w13 } = req
      const result = runKinMutation(db, () => {
        const removed = deleteRelationship(db, {
          familyId: w13.familyId,
          fromPersonId: req.body?.fromPersonId,
          toPersonId: req.body?.toPersonId,
          relationType: req.body?.relationType
        })
        if (!removed) return { ok: false, status: 404, code: 'relationship-not-found', message: '关系不存在或不属于当前家庭' }
        return { ok: true, data: { removed: true } }
      }, persistence)
      if (!result.ok) return sendFailure(res, result)
      return res.json({ success: true, data: result.data })
    } catch (error) {
      console.error('yingqin relationship delete failed:', error)
      return res.status(500).json({ success: false, message: '解除关系失败' })
    }
  })

  return router
}

const router = createYingqinRouter()

export default router
