/**
 * W13 真实业务接入基础接口（/api/yingqin）：
 * - 所有接口要求登录（authRequired）与当前有效家庭 membership（与 /api/data、/api/family 同一策略）；
 * - 家庭归属只取认证会话用户的当前 membership，绝不采信请求体/查询参数里的 familyId；
 * - 提供真实业务适配层所需：当前身份/家庭、家庭成员、家庭人物、亲属关系、动态称谓、个人称呼、
 *   账号-人物确认关联（未经确认不自动绑定）、家庭切换后前端适配层刷新所需数据结构。
 */
import express from 'express'
import { getDatabase, runPersistedMutation } from '../models/database.js'
import { createAuthGuard } from './auth.js'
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
  getFamilyPerson,
  listFamilyAccountLinks,
  listFamilyPersons,
  listFamilyRelationships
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

  return router
}

const router = createYingqinRouter()

export default router
