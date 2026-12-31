/**
 * W13 动态亲属称谓服务（独立关系计算服务 + 个人称呼 + 账号-人物关联状态）。
 *
 * 安全边界：
 * - 当前用户与家庭必须由认证会话 + 服务端 active membership 解析后传入；
 * - 观察者人物（viewerPersonId）只能来自该用户在当前家庭的 confirmed person_account_link；
 *   客户端显式传入 viewerPersonId 时仅做一致性核对，不一致/未确认一律 403，绝不信任客户端指定观察者；
 * - 目标人物必须属于当前家庭，跨家庭查询返回 404；
 * - 个人称呼只读写 owner_user_id = 当前用户 的记录，绝不影响其他成员显示。
 */
import {
  DEFAULT_LOCALE,
  DICTIONARY_VERSION,
  DISPLAY_SOURCE,
  RESOLUTION_STATUS,
  getKinshipLabel,
  normalizeLocale
} from './dictionary.js'
import { buildKinshipGraph, computeRelation } from './graph.js'
import {
  confirmPersonLink,
  deleteAlias,
  getAliasValue,
  getFamilyPerson,
  getViewerLink,
  listAliasesForUser,
  listFamilyPersons,
  listFamilyRelationships,
  removePersonLink,
  upsertAlias
} from './repository.js'

export const MAX_ALIAS_LENGTH = 24

export function validateAlias(rawAlias) {
  if (typeof rawAlias !== 'string') {
    return { ok: false, code: 'invalid-alias', message: '称呼必须为文本' }
  }
  const value = rawAlias.trim()
  if (!value) return { ok: false, code: 'empty-alias', message: '称呼不能为空' }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, code: 'invalid-alias', message: '称呼不能包含换行或控制字符' }
  }
  if ([...value].length > MAX_ALIAS_LENGTH) {
    return { ok: false, code: 'alias-too-long', message: `称呼不能超过 ${MAX_ALIAS_LENGTH} 个字符` }
  }
  return { ok: true, value }
}

function parsePositiveInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value.trim())) {
    const n = Number(value.trim())
    if (Number.isSafeInteger(n)) return n
  }
  return null
}

function getConfirmedViewerPersonId(db, familyId, userId) {
  const link = getViewerLink(db, familyId, userId)
  if (!link || link.linkStatus !== 'confirmed') return null
  return link.personId
}

/**
 * 计算某个人物对当前会话的称谓展示（内部通用）：
 * 优先级：个人自定义称呼 → 系统计算称谓 → 人物姓名。
 */
function buildTermDisplay({ graph, target, viewerPersonId, alias, localeInfo }) {
  const base = {
    familyId: graph.familyId,
    viewerPersonId,
    targetPersonId: target.id,
    targetName: target.name,
    locale: localeInfo.locale,
    lang: localeInfo.lang,
    localeFallback: localeInfo.fallback === true,
    dictionaryVersion: DICTIONARY_VERSION
  }
  if (viewerPersonId == null) {
    return {
      ...base,
      relationCode: null,
      displayName: alias || target.name,
      computedDisplayName: null,
      customAlias: alias || null,
      relationshipPath: [],
      resolutionStatus: RESOLUTION_STATUS.VIEWER_UNLINKED,
      displaySource: alias ? DISPLAY_SOURCE.CUSTOM_ALIAS : DISPLAY_SOURCE.PERSON_NAME,
      candidates: []
    }
  }
  const relation = computeRelation(graph, viewerPersonId, target.id)
  const computedDisplayName = relation.relationCode
    ? getKinshipLabel(relation.relationCode, localeInfo.locale)
    : null
  const displayName = alias || computedDisplayName || target.name
  return {
    ...base,
    relationCode: relation.relationCode || null,
    displayName,
    computedDisplayName,
    customAlias: alias || null,
    relationshipPath: relation.relationshipPath || [],
    resolutionStatus: relation.resolutionStatus,
    displaySource: alias
      ? DISPLAY_SOURCE.CUSTOM_ALIAS
      : (computedDisplayName ? DISPLAY_SOURCE.COMPUTED : DISPLAY_SOURCE.PERSON_NAME),
    candidates: relation.candidates || []
  }
}

/**
 * 解析单个目标人物的称谓。
 * @returns {{ok:true,data:object}|{ok:false,status:number,code:string,message:string}}
 */
export function resolveKinshipTerm(db, {
  familyId,
  userId,
  targetPersonId,
  viewerPersonId = null,
  locale = DEFAULT_LOCALE
}) {
  const family = parsePositiveInt(familyId)
  const user = parsePositiveInt(userId)
  const targetId = parsePositiveInt(targetPersonId)
  if (!family || !user) return { ok: false, status: 400, code: 'invalid-session-context', message: '会话上下文无效' }
  if (!targetId) return { ok: false, status: 400, code: 'invalid-target-person', message: 'targetPersonId 无效' }

  const localeInfo = normalizeLocale(locale)
  const target = getFamilyPerson(db, family, targetId)
  if (!target) return { ok: false, status: 404, code: 'person-not-found', message: '人物不存在或不属于当前家庭' }

  const confirmedViewerId = getConfirmedViewerPersonId(db, family, user)

  // 客户端可显式传 viewerPersonId，但只能与服务端已确认的当前用户人物关联做一致性核对
  if (viewerPersonId !== null && viewerPersonId !== undefined && viewerPersonId !== '') {
    const requested = parsePositiveInt(viewerPersonId)
    if (!requested) return { ok: false, status: 400, code: 'invalid-viewer-person', message: 'viewerPersonId 无效' }
    if (confirmedViewerId == null) {
      return {
        ok: false,
        status: 403,
        code: 'viewer-identity-unverified',
        message: '当前账号尚未确认在本家庭关联的人物，不能指定观察者人物计算称谓'
      }
    }
    if (requested !== confirmedViewerId) {
      return {
        ok: false,
        status: 403,
        code: 'viewer-identity-mismatch',
        message: '观察者人物与当前登录账号的已确认人物关联不一致，已拒绝请求'
      }
    }
  }

  const persons = listFamilyPersons(db, family).map(p => ({
    id: p.id, displayName: p.displayName, gender: p.gender, birthDate: p.birthDate, deathDate: p.deathDate, isDeceased: p.isDeceased
  }))
  const relationships = listFamilyRelationships(db, family)
  const graph = buildKinshipGraph({ persons, relationships })
  graph.familyId = family
  const targetNode = graph.persons.get(target.id) || { id: target.id, name: target.displayName, gender: target.gender, birthDate: target.birthDate }
  const alias = getAliasValue(db, family, user, target.id)
  const data = buildTermDisplay({ graph, target: targetNode, viewerPersonId: confirmedViewerId, alias, localeInfo })
  return { ok: true, data }
}

/** 批量解析当前家庭全部人物的称谓（构建一次图与一次查询） */
export function resolveKinshipTerms(db, { familyId, userId, locale = DEFAULT_LOCALE }) {
  const family = parsePositiveInt(familyId)
  const user = parsePositiveInt(userId)
  if (!family || !user) return { ok: false, status: 400, code: 'invalid-session-context', message: '会话上下文无效' }
  const localeInfo = normalizeLocale(locale)
  const persons = listFamilyPersons(db, family)
  const relationships = listFamilyRelationships(db, family)
  const graph = buildKinshipGraph({ persons, relationships })
  graph.familyId = family
  const viewerPersonId = getConfirmedViewerPersonId(db, family, user)
  const aliasMap = new Map(listAliasesForUser(db, family, user).map(a => [a.personId, a.alias]))
  const terms = persons.map(p => {
    const node = graph.persons.get(p.id) || { id: p.id, name: p.displayName, gender: p.gender, birthDate: p.birthDate }
    return buildTermDisplay({
      graph,
      target: node,
      viewerPersonId,
      alias: aliasMap.get(p.id) || null,
      localeInfo
    })
  })
  return {
    ok: true,
    data: {
      familyId: family,
      viewerPersonId,
      locale: localeInfo.locale,
      lang: localeInfo.lang,
      localeFallback: localeInfo.fallback === true,
      dictionaryVersion: DICTIONARY_VERSION,
      terms
    }
  }
}

/** 修改当前用户对某个人物的私人称呼（目标必须属于当前家庭） */
export function setPersonalAlias(db, { familyId, userId, targetPersonId, alias = null, locale = null }) {
  const family = parsePositiveInt(familyId)
  const user = parsePositiveInt(userId)
  const targetId = parsePositiveInt(targetPersonId)
  if (!family || !user || !targetId) {
    return { ok: false, status: 400, code: 'invalid-alias-request', message: '称呼请求参数无效' }
  }
  const checked = validateAlias(alias)
  if (!checked.ok) return { ok: false, status: 400, code: checked.code, message: checked.message }
  const target = getFamilyPerson(db, family, targetId)
  if (!target) return { ok: false, status: 404, code: 'person-not-found', message: '人物不存在或不属于当前家庭' }
  const saved = upsertAlias(db, { familyId: family, userId: user, targetPersonId: targetId, alias: checked.value, locale })
  return {
    ok: true,
    data: {
      personId: targetId,
      alias: saved.alias,
      locale: saved.locale || null,
      createdAt: saved.created_at,
      updatedAt: saved.updated_at
    }
  }
}

export function removePersonalAlias(db, { familyId, userId, targetPersonId }) {
  const family = parsePositiveInt(familyId)
  const user = parsePositiveInt(userId)
  const targetId = parsePositiveInt(targetPersonId)
  if (!family || !user || !targetId) {
    return { ok: false, status: 400, code: 'invalid-alias-request', message: '称呼请求参数无效' }
  }
  const target = getFamilyPerson(db, family, targetId)
  if (!target) return { ok: false, status: 404, code: 'person-not-found', message: '人物不存在或不属于当前家庭' }
  const removed = deleteAlias(db, { familyId: family, userId: user, targetPersonId: targetId })
  return { ok: true, data: { personId: targetId, removed } }
}

export function listPersonalAliases(db, { familyId, userId }) {
  const family = parsePositiveInt(familyId)
  const user = parsePositiveInt(userId)
  if (!family || !user) return { ok: false, status: 400, code: 'invalid-session-context', message: '会话上下文无效' }
  const aliases = listAliasesForUser(db, family, user).map(a => ({
    personId: a.personId,
    alias: a.alias,
    locale: a.locale,
    updatedAt: a.updatedAt
  }))
  return { ok: true, data: aliases }
}

export function confirmSelfPersonLink(db, { familyId, userId, personId }) {
  const family = parsePositiveInt(familyId)
  const user = parsePositiveInt(userId)
  const targetId = parsePositiveInt(personId)
  if (!family || !user || !targetId) {
    return { ok: false, status: 400, code: 'invalid-link-request', message: '人物关联请求参数无效' }
  }
  return confirmPersonLink(db, { familyId: family, userId: user, personId: targetId })
}

export function unlinkSelfPerson(db, { familyId, userId }) {
  const family = parsePositiveInt(familyId)
  const user = parsePositiveInt(userId)
  if (!family || !user) return { ok: false, status: 400, code: 'invalid-link-request', message: '人物关联请求参数无效' }
  const removed = removePersonLink(db, { familyId: family, userId: user })
  return { ok: true, data: { removed } }
}

export function getIdentityState(db, { familyId, userId }) {
  const link = getViewerLink(db, familyId, userId)
  const confirmed = link && link.linkStatus === 'confirmed'
  const linkPerson = link ? getFamilyPerson(db, familyId, link.personId) : null
  return {
    viewerPersonId: confirmed ? link.personId : null,
    link: link
      ? { personId: link.personId, linkStatus: link.linkStatus, source: link.source, linkedAt: link.linkedAt }
      : null,
    pendingLink: link && link.linkStatus === 'unconfirmed'
      ? {
          personId: link.personId,
          linkStatus: 'unconfirmed',
          requiresConfirmation: true,
          claimable: Boolean(linkPerson && !linkPerson.isDeceased)
        }
      : null
  }
}
