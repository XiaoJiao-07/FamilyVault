// W13 真实业务接入基础接口端到端测试（真实 Express + sql.js + 真实 HTTP 注册/登录/家庭切换）。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { startRealServer } from './helpers/real-server.mjs'
import { getDatabase, createMemoryDatabase } from '../server/src/models/database.js'
import { createPerson, addRelationship } from '../server/src/services/kinship/repository.js'
import { signAuthToken } from '../server/src/routes/auth.js'
import { createAuthSession } from '../server/src/services/authSessions.js'
import { createYingqinRouter } from '../server/src/routes/yingqin.js'

let srv
let db
let familyId
let inviteCode
let accounts = {}
let p = {}

async function api(pathname, { token, method = 'GET', body } = {}) {
  const headers = token
    ? srv.jsonHeaders(token)
    : { 'Content-Type': 'application/json' }
  const res = await fetch(`${srv.base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, body: json }
}

function moveUserToFamily(userId, targetFamilyId) {
  db.run("UPDATE family_memberships SET family_id = ?, role = 'member' WHERE user_id = ?", [targetFamilyId, Number(userId)])
}

async function confirmLink(account, personId) {
  const res = await api('/api/yingqin/person-links/confirm', { token: account.token, method: 'POST', body: { personId } })
  assert.equal(res.status, 200, `确认关联失败：${res.status} ${JSON.stringify(res.body)}`)
  return res.body.data
}

async function term(token, targetPersonId, extra = '') {
  return api(`/api/yingqin/kinship/term?targetPersonId=${encodeURIComponent(targetPersonId)}${extra}`, { token })
}

before(async () => {
  srv = await startRealServer()
  db = await getDatabase()

  accounts.self = await srv.register('w13self')
  accounts.dad = await srv.register('w13dad')
  accounts.mom = await srv.register('w13mom')
  accounts.brother = await srv.register('w13brother')
  accounts.sister = await srv.register('w13sister')
  accounts.grandpa = await srv.register('w13grandpa')
  accounts.grandma = await srv.register('w13grandma')
  accounts.wife = await srv.register('w13wife')
  accounts.unlinked = await srv.register('w13unlinked')
  accounts.pending = await srv.register('w13pending')

  familyId = accounts.self.family.id
  const inviteRow = db.exec(`SELECT invite_code FROM families WHERE id = ${Number(familyId)}`)
  inviteCode = inviteRow[0].values[0][0]
  for (const key of ['dad', 'mom', 'brother', 'sister', 'grandpa', 'grandma', 'wife', 'unlinked', 'pending']) {
    moveUserToFamily(accounts[key].user.id, familyId)
  }

  const mk = (displayName, gender, birthDate) => createPerson(db, { familyId, displayName, gender, birthDate })
  p.self = mk('陈小军', 'male', '1990-05-01')
  p.dad = mk('陈建国', 'male', '1960-03-02')
  p.mom = mk('李秀兰', 'female', '1962-07-08')
  p.brother = mk('陈大伟', 'male', '1986-01-10')
  p.sister = mk('陈小美', 'female', '1995-09-20')
  p.grandpa = mk('陈爷爷', 'male', '1935-01-01')
  p.grandma = mk('王外婆', 'female', '1938-06-15')
  p.wife = mk('林晓', 'female', '1991-02-14')
  p.uncle = mk('陈建军', 'male', '1965-05-05')
  p.cousin = mk('陈小堂', 'male', '1988-06-06')
  p.pendingPerson = mk('待确认人物', 'male', '1970-01-01')

  const rel = (from, to, relationType) => addRelationship(db, { familyId, fromPersonId: from.id, toPersonId: to.id, relationType })
  rel(p.grandpa, p.dad, 'parent')
  rel(p.grandpa, p.uncle, 'parent')
  rel(p.uncle, p.cousin, 'parent')
  rel(p.grandma, p.mom, 'parent')
  rel(p.dad, p.self, 'parent')
  rel(p.mom, p.self, 'parent')
  rel(p.dad, p.brother, 'parent')
  rel(p.mom, p.brother, 'parent')
  rel(p.dad, p.sister, 'parent')
  rel(p.mom, p.sister, 'parent')
  rel(p.dad, p.mom, 'spouse')
  rel(p.self, p.wife, 'spouse')

  // 账号与人物关联需本人确认接口
  await confirmLink(accounts.self, p.self.id)
  await confirmLink(accounts.dad, p.dad.id)
  await confirmLink(accounts.mom, p.mom.id)
  await confirmLink(accounts.brother, p.brother.id)
  await confirmLink(accounts.sister, p.sister.id)
  await confirmLink(accounts.grandpa, p.grandpa.id)
  await confirmLink(accounts.grandma, p.grandma.id)
  await confirmLink(accounts.wife, p.wife.id)

  // 旧数据迁移遗留的未确认关联：不得自动生效，待本人确认
  db.run(
    "INSERT INTO person_account_links (family_id, person_id, user_id, link_status, source) VALUES (?, ?, ?, 'unconfirmed', 'legacy_migration')",
    [familyId, p.pendingPerson.id, Number(accounts.pending.user.id)]
  )
})

after(async () => {
  if (srv) await srv.close()
})

function assertTermShape(data) {
  for (const key of ['relationCode', 'displayName', 'relationshipPath', 'customAlias', 'resolutionStatus', 'displaySource']) {
    assert.ok(Object.prototype.hasOwnProperty.call(data, key), `称谓响应缺少字段 ${key}`)
  }
  assert.ok(Array.isArray(data.relationshipPath))
  assert.ok(typeof data.familyId === 'number')
  assert.ok(typeof data.targetPersonId === 'number')
  assert.ok(typeof data.dictionaryVersion === 'string')
}

// ---------------------------------------------------------------------------
// 鉴权与身份
// ---------------------------------------------------------------------------
test('W13 接口鉴权：未登录/无效令牌访问全部返回 401', async () => {
  const endpoints = [
    ['GET', '/api/yingqin/identity'],
    ['GET', '/api/yingqin/persons'],
    ['GET', '/api/yingqin/persons/1'],
    ['GET', '/api/yingqin/relationships'],
    ['GET', '/api/yingqin/kinship/term?targetPersonId=1'],
    ['GET', '/api/yingqin/kinship/terms'],
    ['GET', '/api/yingqin/aliases'],
    ['PUT', '/api/yingqin/aliases/1', { alias: '测试' }],
    ['DELETE', '/api/yingqin/aliases/1'],
    ['POST', '/api/yingqin/person-links/confirm', { personId: 1 }],
    ['DELETE', '/api/yingqin/person-links']
  ]
  for (const [method, url, body] of endpoints) {
    const anon = await api(url, { method, body })
    assert.equal(anon.status, 401, `匿名 ${method} ${url} 应返回 401，实际 ${anon.status}`)
    const invalid = await api(url, { method, body, token: 'invalid-token' })
    assert.equal(invalid.status, 401, `无效令牌 ${method} ${url} 应返回 401，实际 ${invalid.status}`)
  }
})

test('W13 当前身份与家庭：/identity 返回账号、当前家庭、已确认人物关联', async () => {
  const res = await api('/api/yingqin/identity', { token: accounts.self.token })
  assert.equal(res.status, 200)
  assert.equal(res.body.success, true)
  const data = res.body.data
  assert.equal(data.account.id, accounts.self.user.id)
  assert.equal(data.account.username, accounts.self.username)
  assert.equal(data.family.id, familyId)
  assert.equal(data.family.role, 'owner')
  assert.ok(data.family.memberCount >= 10)
  assert.equal(data.viewerPersonId, p.self.id)
  assert.equal(data.link.personId, p.self.id)
  assert.equal(data.link.linkStatus, 'confirmed')
  assert.equal(data.pendingLink, null)

  const pending = await api('/api/yingqin/identity', { token: accounts.pending.token })
  assert.equal(pending.status, 200)
  assert.equal(pending.body.data.viewerPersonId, null, '未确认关联不得作为观察者')
  assert.equal(pending.body.data.pendingLink.personId, p.pendingPerson.id)
  assert.equal(pending.body.data.pendingLink.requiresConfirmation, true)
  assert.equal(pending.body.data.link.linkStatus, 'unconfirmed')
})

test('W13 家庭人物与关系读取：/persons、/persons/:id、/relationships', async () => {
  const list = await api('/api/yingqin/persons', { token: accounts.self.token })
  assert.equal(list.status, 200)
  const persons = list.body.data
  assert.equal(persons.length, 11)
  const selfRow = persons.find(x => x.id === p.self.id)
  assert.equal(selfRow.displayName, '陈小军')
  assert.equal(selfRow.gender, 'male')
  assert.equal(selfRow.birthDate, '1990-05-01')
  assert.equal(selfRow.linkedAccounts.length, 1)
  assert.equal(selfRow.linkedAccounts[0].linkStatus, 'confirmed')
  assert.equal(selfRow.linkedAccounts[0].userId, accounts.self.user.id)
  const unlinkedRow = persons.find(x => x.id === p.uncle.id)
  assert.deepEqual(unlinkedRow.linkedAccounts, [])

  const detail = await api(`/api/yingqin/persons/${p.dad.id}`, { token: accounts.self.token })
  assert.equal(detail.status, 200)
  assert.equal(detail.body.data.displayName, '陈建国')
  const relIds = detail.body.data.relationships.map(r => `${r.fromPersonId}>${r.toPersonId}:${r.relationType}`)
  assert.ok(relIds.includes(`${p.grandpa.id}>${p.dad.id}:parent`))
  assert.ok(relIds.includes(`${p.dad.id}>${p.self.id}:parent`))
  assert.ok(relIds.includes(`${p.dad.id}>${p.mom.id}:spouse`))

  assert.equal((await api('/api/yingqin/persons/abc', { token: accounts.self.token })).status, 400)
  const notFound = await api('/api/yingqin/persons/999999', { token: accounts.self.token })
  assert.equal(notFound.status, 404)
  assert.equal(notFound.body.reason, 'person-not-found')

  const rels = await api('/api/yingqin/relationships', { token: accounts.self.token })
  assert.equal(rels.status, 200)
  assert.equal(rels.body.data.length, 12)
  assert.ok(rels.body.data.every(r => r.familyId === familyId))
})

// ---------------------------------------------------------------------------
// 多视角称谓矩阵（真实 HTTP）
// ---------------------------------------------------------------------------
test('W13 动态称谓矩阵：本人/父亲/母亲/哥哥/妹妹/爷爷/外婆/配偶 等账号查看同一人物称谓正确', async () => {
  const T = (token, targetId) => term(token, targetId)

  // 本人（陈小军）
  const selfExpect = [
    [p.self, 'self', '我'],
    [p.dad, 'father', '父亲'],
    [p.mom, 'mother', '母亲'],
    [p.brother, 'older_brother', '哥哥'],
    [p.sister, 'younger_sister', '妹妹'],
    [p.grandpa, 'paternal_grandfather', '爷爷'],
    [p.grandma, 'maternal_grandmother', '外婆'],
    [p.wife, 'wife', '妻子'],
    [p.uncle, 'uncle_paternal_younger', '叔叔'],
    [p.cousin, 'cousin_paternal_older_male', '堂哥']
  ]
  for (const [target, code, label] of selfExpect) {
    const res = await T(accounts.self.token, target.id)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assertTermShape(res.body.data)
    assert.equal(res.body.data.relationCode, code, `本人→${target.displayName}`)
    assert.equal(res.body.data.displayName, label)
    assert.equal(res.body.data.resolutionStatus, 'resolved')
    assert.equal(res.body.data.displaySource, 'computed')
    assert.equal(res.body.data.viewerPersonId, p.self.id)
    assert.equal(res.body.data.customAlias, null)
  }

  const matrix = [
    ['dad', [[p.self, 'son', '儿子'], [p.brother, 'son', '儿子'], [p.sister, 'daughter', '女儿'], [p.grandpa, 'father', '父亲'], [p.mom, 'wife', '妻子'], [p.grandma, 'mother_in_law', '岳母'], [p.wife, 'son_wife', '儿媳']]],
    ['mom', [[p.self, 'son', '儿子'], [p.dad, 'husband', '丈夫'], [p.grandma, 'mother', '母亲'], [p.grandpa, 'husband_father', '公公']]],
    ['brother', [[p.self, 'younger_brother', '弟弟'], [p.sister, 'younger_sister', '妹妹'], [p.dad, 'father', '父亲']]],
    ['sister', [[p.self, 'older_brother', '哥哥'], [p.brother, 'older_brother', '哥哥'], [p.mom, 'mother', '母亲']]],
    ['grandpa', [[p.self, 'paternal_grandson', '孙子'], [p.sister, 'paternal_granddaughter', '孙女'], [p.dad, 'son', '儿子']]],
    ['grandma', [[p.self, 'maternal_grandson', '外孙'], [p.sister, 'maternal_granddaughter', '外孙女'], [p.mom, 'daughter', '女儿']]],
    ['wife', [[p.self, 'husband', '丈夫'], [p.dad, 'husband_father', '公公'], [p.mom, 'husband_mother', '婆婆'], [p.sister, 'husband_younger_sister', '小姑子']]]
  ]
  for (const [accountKey, rows] of matrix) {
    const account = accounts[accountKey]
    for (const [target, code, label] of rows) {
      const res = await T(account.token, target.id)
      assert.equal(res.status, 200, `${accountKey} 请求失败 ${JSON.stringify(res.body)}`)
      assertTermShape(res.body.data)
      assert.equal(res.body.data.relationCode, code, `${accountKey}→${target.displayName} 应为 ${code}`)
      assert.equal(res.body.data.displayName, label, `${accountKey}→${target.displayName} 显示名应为 ${label}`)
      assert.equal(res.body.data.resolutionStatus, 'resolved')
    }
  }

  // 关系路径：本人→爷爷 两步且含人物姓名
  const toGrandpa = await T(accounts.self.token, p.grandpa.id)
  assert.equal(toGrandpa.body.data.relationshipPath.length, 2)
  assert.deepEqual(toGrandpa.body.data.relationshipPath.map(s => [s.fromPersonId, s.toPersonId]), [[p.self.id, p.dad.id], [p.dad.id, p.grandpa.id]])
  assert.equal(toGrandpa.body.data.relationshipPath[0].fromName, '陈小军')
  assert.equal(toGrandpa.body.data.relationshipPath[1].toName, '陈爷爷')
})

test('W13 称谓 locale：中英字典独立，未知语言回退中文并标记 localeFallback', async () => {
  const en = await term(accounts.self.token, p.grandpa.id, '&locale=en')
  assert.equal(en.status, 200)
  assert.equal(en.body.data.lang, 'en')
  assert.equal(en.body.data.locale, 'en')
  assert.equal(en.body.data.localeFallback, false)
  assert.equal(en.body.data.relationCode, 'paternal_grandfather')
  assert.equal(en.body.data.displayName, 'Paternal grandfather')

  const en2 = await term(accounts.wife.token, p.dad.id, '&locale=en-US')
  assert.equal(en2.body.data.lang, 'en')
  assert.equal(en2.body.data.relationCode, 'husband_father')
  assert.equal(en2.body.data.displayName, "Husband's father")

  const zh = await term(accounts.self.token, p.grandpa.id, '&locale=zh-CN')
  assert.equal(zh.body.data.lang, 'zh')
  assert.equal(zh.body.data.displayName, '爷爷')

  const fallback = await term(accounts.self.token, p.grandpa.id, '&locale=fr-FR')
  assert.equal(fallback.status, 200)
  assert.equal(fallback.body.data.lang, 'zh')
  assert.equal(fallback.body.data.locale, 'zh-CN')
  assert.equal(fallback.body.data.localeFallback, true)
  assert.equal(fallback.body.data.displayName, '爷爷', '未支持语言回退中文，不伪造法语')
})

test('W13 观察者身份校验：不信任客户端指定观察者，未确认/不一致/跨家庭一律拒绝', async () => {
  // 传自己的 viewerPersonId：一致性核对通过
  const ok = await term(accounts.self.token, p.dad.id, `&viewerPersonId=${p.self.id}`)
  assert.equal(ok.status, 200)
  assert.equal(ok.body.data.relationCode, 'father')

  // 冒充他人人物：403
  const mismatch = await term(accounts.self.token, p.dad.id, `&viewerPersonId=${p.wife.id}`)
  assert.equal(mismatch.status, 403)
  assert.equal(mismatch.body.reason, 'viewer-identity-mismatch')

  // 未确认关联账号显式指定观察者：403
  const unverified = await term(accounts.pending.token, p.dad.id, `&viewerPersonId=${p.pendingPerson.id}`)
  assert.equal(unverified.status, 403)
  assert.equal(unverified.body.reason, 'viewer-identity-unverified')

  const unlinkedViewer = await term(accounts.unlinked.token, p.dad.id, `&viewerPersonId=${p.self.id}`)
  assert.equal(unlinkedViewer.status, 403)
  assert.equal(unlinkedViewer.body.reason, 'viewer-identity-unverified')

  // 非法参数
  assert.equal((await term(accounts.self.token, 'abc')).status, 400)
  const invalidViewer = await term(accounts.self.token, p.dad.id, '&viewerPersonId=xyz')
  assert.equal(invalidViewer.status, 400)
  assert.equal(invalidViewer.body.reason, 'invalid-viewer-person')
  assert.equal((await term(accounts.self.token, p.dad.id, '&viewerPersonId=0')).status, 400)

  const missing = await term(accounts.self.token, 999999)
  assert.equal(missing.status, 404)
  assert.equal(missing.body.reason, 'person-not-found')
})

test('W13 未绑定人物账户与未确认迁移关联：降级为 viewer_unlinked，确认后才参与计算', async () => {
  // 未绑定人物账号
  const identity = await api('/api/yingqin/identity', { token: accounts.unlinked.token })
  assert.equal(identity.body.data.viewerPersonId, null)
  assert.equal(identity.body.data.link, null)
  assert.equal(identity.body.data.pendingLink, null)

  const unlinkedTerm = await term(accounts.unlinked.token, p.dad.id)
  assert.equal(unlinkedTerm.status, 200)
  assert.equal(unlinkedTerm.body.data.resolutionStatus, 'viewer_unlinked')
  assert.equal(unlinkedTerm.body.data.relationCode, null)
  assert.equal(unlinkedTerm.body.data.displayName, '陈建国', '无关联且无称呼时回退人物姓名')
  assert.equal(unlinkedTerm.body.data.displaySource, 'person_name')
  assert.equal(unlinkedTerm.body.data.viewerPersonId, null)
  assert.deepEqual(unlinkedTerm.body.data.relationshipPath, [])

  // 批量：全部人物均为 viewer_unlinked
  const all = await api('/api/yingqin/kinship/terms', { token: accounts.unlinked.token })
  assert.equal(all.status, 200)
  assert.equal(all.body.data.viewerPersonId, null)
  assert.equal(all.body.data.terms.length, 11)
  assert.ok(all.body.data.terms.every(t => t.resolutionStatus === 'viewer_unlinked'))

  // 迁移遗留未确认关联：不算有效观察者
  const pendingTerm = await term(accounts.pending.token, p.dad.id)
  assert.equal(pendingTerm.status, 200)
  assert.equal(pendingTerm.body.data.resolutionStatus, 'viewer_unlinked')
  assert.equal(pendingTerm.body.data.viewerPersonId, null)

  // 待确认账号显式 viewerPersonId 被拒（未确认）
  const pendingExplicit = await term(accounts.pending.token, p.dad.id, `&viewerPersonId=${p.pendingPerson.id}`)
  assert.equal(pendingExplicit.status, 403)

  // 本人确认把 unconfirmed 升级为 confirmed（不新建重复行）
  const confirm = await api('/api/yingqin/person-links/confirm', {
    token: accounts.pending.token,
    method: 'POST',
    body: { personId: p.pendingPerson.id }
  })
  assert.equal(confirm.status, 200)
  assert.equal(confirm.body.data.confirmed, true)
  assert.equal(confirm.body.data.created, false, '应升级已有未确认关联而不是新建')
  assert.equal(confirm.body.data.link.linkStatus, 'confirmed')

  const linkRows = db.exec(`SELECT COUNT(*) FROM person_account_links WHERE family_id = ${Number(familyId)} AND user_id = ${Number(accounts.pending.user.id)}`)
  assert.equal(Number(linkRows[0].values[0][0]), 1)

  const afterConfirm = await api('/api/yingqin/identity', { token: accounts.pending.token })
  assert.equal(afterConfirm.body.data.viewerPersonId, p.pendingPerson.id)
  assert.equal(afterConfirm.body.data.pendingLink, null)

  // 待确认人物在图中无任何关系：对父亲的称谓为 unresolved（不是 viewer_unlinked），回退人物姓名
  const resolvedTerm = await term(accounts.pending.token, p.dad.id)
  assert.equal(resolvedTerm.status, 200)
  assert.equal(resolvedTerm.body.data.viewerPersonId, p.pendingPerson.id)
  assert.equal(resolvedTerm.body.data.resolutionStatus, 'unresolved')
  assert.equal(resolvedTerm.body.data.relationCode, null)
  assert.equal(resolvedTerm.body.data.displayName, '陈建国')
  assert.equal(resolvedTerm.body.data.displaySource, 'person_name')
})

test('W13 账号-人物确认关联：冲突、已确认幂等、解除与重新确认、无效目标', async () => {
  // 已确认且同人物：幂等
  const again = await api('/api/yingqin/person-links/confirm', {
    token: accounts.self.token,
    method: 'POST',
    body: { personId: p.self.id }
  })
  assert.equal(again.status, 200)
  assert.equal(again.body.data.alreadyConfirmed, true)

  // 已关联其他人物：409 link-conflict（绝不静默换绑）
  const conflict = await api('/api/yingqin/person-links/confirm', {
    token: accounts.self.token,
    method: 'POST',
    body: { personId: p.dad.id }
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.reason, 'link-conflict')
  assert.equal(conflict.body.existingPersonId, p.self.id)
  const still = await api('/api/yingqin/identity', { token: accounts.self.token })
  assert.equal(still.body.data.viewerPersonId, p.self.id)

  // 目标不存在/参数非法
  const missing = await api('/api/yingqin/person-links/confirm', { token: accounts.self.token, method: 'POST', body: { personId: 999999 } })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.reason, 'person-not-found')
  const bad = await api('/api/yingqin/person-links/confirm', { token: accounts.self.token, method: 'POST', body: { personId: 'abc' } })
  assert.equal(bad.status, 400)

  // 解除关联 → viewer_unlinked；重新确认 → 恢复称谓计算
  const unlink = await api('/api/yingqin/person-links', { token: accounts.self.token, method: 'DELETE' })
  assert.equal(unlink.status, 200)
  assert.equal(unlink.body.data.removed, true)
  const afterUnlinkTerm = await term(accounts.self.token, p.dad.id)
  assert.equal(afterUnlinkTerm.body.data.resolutionStatus, 'viewer_unlinked')
  assert.equal(afterUnlinkTerm.body.data.displayName, '陈建国')

  const restored = await api('/api/yingqin/person-links/confirm', { token: accounts.self.token, method: 'POST', body: { personId: p.self.id } })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.data.created, true)
  assert.equal(restored.body.data.confirmed, true)
  const afterRestoreTerm = await term(accounts.self.token, p.dad.id)
  assert.equal(afterRestoreTerm.body.data.resolutionStatus, 'resolved')
  assert.equal(afterRestoreTerm.body.data.relationCode, 'father')

  // 目标人物本身不被删除/修改
  const dadDetail = await api(`/api/yingqin/persons/${p.dad.id}`, { token: accounts.self.token })
  assert.equal(dadDetail.status, 200)
  assert.equal(dadDetail.body.data.displayName, '陈建国')
})

// ---------------------------------------------------------------------------
// 个人称呼
// ---------------------------------------------------------------------------
test('W13 个人称呼：优先级 个人称呼 → 系统称谓 → 人物姓名，且只影响当前用户', async () => {
  // 初始无称呼
  const before = await term(accounts.self.token, p.dad.id)
  assert.equal(before.body.data.displayName, '父亲')
  assert.equal(before.body.data.customAlias, null)
  assert.equal(before.body.data.displaySource, 'computed')

  // 当前用户设置私人称呼
  const put = await api(`/api/yingqin/aliases/${p.dad.id}`, {
    token: accounts.self.token,
    method: 'PUT',
    body: { alias: '老爸' }
  })
  assert.equal(put.status, 200, JSON.stringify(put.body))
  assert.equal(put.body.data.alias, '老爸')
  assert.equal(put.body.data.personId, p.dad.id)

  const afterPut = await term(accounts.self.token, p.dad.id)
  assert.equal(afterPut.body.data.displayName, '老爸')
  assert.equal(afterPut.body.data.customAlias, '老爸')
  assert.equal(afterPut.body.data.displaySource, 'custom_alias')
  // 底层稳定关系编码与系统计算称谓不被称呼篡改
  assert.equal(afterPut.body.data.relationCode, 'father')
  assert.equal(afterPut.body.data.computedDisplayName, '父亲')
  assert.equal(afterPut.body.data.resolutionStatus, 'resolved')
  // 路径/关系保持稳定
  assert.equal(afterPut.body.data.relationshipPath.length, 1)

  // 批量称谓同样应用个人称呼
  const batch = await api('/api/yingqin/kinship/terms', { token: accounts.self.token })
  const dadTerm = batch.body.data.terms.find(t => t.targetPersonId === p.dad.id)
  assert.equal(dadTerm.displayName, '老爸')
  assert.equal(dadTerm.customAlias, '老爸')
  assert.equal(dadTerm.displaySource, 'custom_alias')

  // 其他账号查看同一人物不受影响（独立性）
  const dadView = await term(accounts.dad.token, p.dad.id)
  assert.equal(dadView.body.data.displayName, '我')
  const momViewDad = await term(accounts.mom.token, p.dad.id)
  assert.equal(momViewDad.body.data.displayName, '丈夫')
  assert.equal(momViewDad.body.data.customAlias, null)
  assert.equal(momViewDad.body.data.displaySource, 'computed')
  const brotherViewDad = await term(accounts.brother.token, p.dad.id)
  assert.equal(brotherViewDad.body.data.displayName, '父亲')
  assert.equal(brotherViewDad.body.data.customAlias, null)

  // 个人称呼列表只包含本人设置
  const myAliases = await api('/api/yingqin/aliases', { token: accounts.self.token })
  assert.equal(myAliases.body.data.length, 1)
  assert.equal(myAliases.body.data[0].personId, p.dad.id)
  const momAliases = await api('/api/yingqin/aliases', { token: accounts.mom.token })
  assert.deepEqual(momAliases.body.data, [])

  // 中英 locale 切换时个人称呼优先于字典
  const enWithAlias = await term(accounts.self.token, p.dad.id, '&locale=en')
  assert.equal(enWithAlias.body.data.displayName, '老爸')
  assert.equal(enWithAlias.body.data.computedDisplayName, 'Father')
  assert.equal(enWithAlias.body.data.displaySource, 'custom_alias')

  // 修改称呼
  const update = await api(`/api/yingqin/aliases/${p.dad.id}`, {
    token: accounts.self.token,
    method: 'PUT',
    body: { alias: '老爷子' }
  })
  assert.equal(update.status, 200)
  assert.equal((await term(accounts.self.token, p.dad.id)).body.data.displayName, '老爷子')

  // 删除后回退系统称谓
  const del = await api(`/api/yingqin/aliases/${p.dad.id}`, { token: accounts.self.token, method: 'DELETE' })
  assert.equal(del.status, 200)
  assert.equal(del.body.data.removed, true)
  const delAgain = await api(`/api/yingqin/aliases/${p.dad.id}`, { token: accounts.self.token, method: 'DELETE' })
  assert.equal(delAgain.status, 200)
  assert.equal(delAgain.body.data.removed, false)
  const fallback = await term(accounts.self.token, p.dad.id)
  assert.equal(fallback.body.data.displayName, '父亲')
  assert.equal(fallback.body.data.customAlias, null)
  assert.equal(fallback.body.data.displaySource, 'computed')
})

test('W13 个人称呼校验：空值/超长/控制字符/非文本/跨家庭/无效 id 一律拒绝', async () => {
  const cases = [
    [{ alias: '' }, 'empty-alias'],
    [{ alias: '   ' }, 'empty-alias'],
    [{ alias: 'a'.repeat(25) }, 'alias-too-long'],
    [{ alias: '第一行\n第二行' }, 'invalid-alias'],
    [{ alias: 123 }, 'invalid-alias'],
    [{ alias: null }, 'invalid-alias'],
    [{}, 'invalid-alias']
  ]
  for (const [body, reason] of cases) {
    const res = await api(`/api/yingqin/aliases/${p.dad.id}`, { token: accounts.self.token, method: 'PUT', body })
    assert.equal(res.status, 400, `应拒绝 ${JSON.stringify(body)}`)
    assert.equal(res.body.reason, reason)
  }
  // 24 个字符（按 Unicode 码点计）允许
  const longOk = await api(`/api/yingqin/aliases/${p.mom.id}`, {
    token: accounts.self.token,
    method: 'PUT',
    body: { alias: '妈'.repeat(24) }
  })
  assert.equal(longOk.status, 200)
  assert.equal((await api(`/api/yingqin/aliases/${p.mom.id}`, { token: accounts.self.token, method: 'DELETE' })).status, 200)

  const badId = await api('/api/yingqin/aliases/abc', { token: accounts.self.token, method: 'PUT', body: { alias: '测试' } })
  assert.equal(badId.status, 400)
  const missing = await api('/api/yingqin/aliases/999999', { token: accounts.self.token, method: 'PUT', body: { alias: '测试' } })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.reason, 'person-not-found')
})

// ---------------------------------------------------------------------------
// 跨家庭隔离
// ---------------------------------------------------------------------------
test('W13 跨家庭隔离：人物/关系/称谓/个人称呼/确认关联互不可见、不可写', async () => {
  const famB = await srv.register('w13famB')
  const personB = createPerson(db, { familyId: famB.family.id, displayName: 'B家庭人物', gender: 'female', birthDate: '1988-08-08' })
  const bConfirm = await confirmLink(famB, personB.id)
  assert.equal(bConfirm.confirmed, true)

  // B 家庭账号自身称谓正常
  const identityB = await api('/api/yingqin/identity', { token: famB.token })
  assert.equal(identityB.body.data.family.id, famB.family.id)
  assert.equal(identityB.body.data.viewerPersonId, personB.id)
  const bSelf = await term(famB.token, personB.id)
  assert.equal(bSelf.body.data.relationCode, 'self')
  assert.equal(bSelf.body.data.displayName, '我')

  // B 家庭人物/关系列表不包含 A 家庭数据
  const personsB = await api('/api/yingqin/persons', { token: famB.token })
  assert.deepEqual(personsB.body.data.map(x => x.id), [personB.id])
  const relsB = await api('/api/yingqin/relationships', { token: famB.token })
  assert.deepEqual(relsB.body.data, [])

  // B 家庭访问 A 家庭人物：404（不泄露存在性）
  for (const [method, url, body] of [
    ['GET', `/api/yingqin/persons/${p.self.id}`],
    ['GET', `/api/yingqin/kinship/term?targetPersonId=${p.self.id}`],
    ['PUT', `/api/yingqin/aliases/${p.self.id}`, { alias: '越权称呼' }],
    ['DELETE', `/api/yingqin/aliases/${p.self.id}`],
    ['POST', '/api/yingqin/person-links/confirm', { personId: p.self.id }]
  ]) {
    const res = await api(url, { token: famB.token, method, body })
    assert.equal(res.status, 404, `${method} ${url} 跨家庭应 404，实际 ${res.status}`)
  }
  // 显式 viewerPersonId 为 A 家庭人物：已确认 B 人物但 ID 不一致 → 403（不泄露）
  const crossViewer = await term(famB.token, personB.id, `&viewerPersonId=${p.self.id}`)
  assert.equal(crossViewer.status, 403)
  assert.equal(crossViewer.body.reason, 'viewer-identity-mismatch')

  // A 家庭访问 B 家庭人物：404
  const aToB = await term(accounts.self.token, personB.id)
  assert.equal(aToB.status, 404)
  assert.equal(aToB.body.reason, 'person-not-found')

  // 个人称呼按家庭隔离：B 设置称呼不影响 A，A 查不到 B 称呼
  const bAlias = await api(`/api/yingqin/aliases/${personB.id}`, { token: famB.token, method: 'PUT', body: { alias: '小B' } })
  assert.equal(bAlias.status, 200)
  const aAliases = await api('/api/yingqin/aliases', { token: accounts.self.token })
  assert.equal(aAliases.body.data.some(a => a.personId === personB.id), false)
  const bAliases = await api('/api/yingqin/aliases', { token: famB.token })
  assert.equal(bAliases.body.data[0].alias, '小B')
  // B 的称呼只作用于 B 自己
  const aTermB = await term(accounts.self.token, personB.id)
  assert.equal(aTermB.status, 404)
  // 同家庭另一账号（沿用 A 家庭视角）无法访问 B 人物
  const momToB = await term(accounts.mom.token, personB.id)
  assert.equal(momToB.status, 404)
})

// ---------------------------------------------------------------------------
// 家庭切换后数据清理与称谓刷新
// ---------------------------------------------------------------------------
test('W13 家庭切换：切换后人物关联/称谓/称呼按新家庭重新解析，旧家庭数据完整保留', async () => {
  const sw = await srv.register('w13switch')
  const familyC = sw.family.id
  const personC = createPerson(db, { familyId: familyC, displayName: '切换前家庭人物', gender: 'male', birthDate: '1985-05-05' })
  await confirmLink(sw, personC.id)
  const aliasC = await api(`/api/yingqin/aliases/${personC.id}`, { token: sw.token, method: 'PUT', body: { alias: '旧家庭的称呼' } })
  assert.equal(aliasC.status, 200)

  // 切换前：家庭 C，称谓正常
  const before = await api('/api/yingqin/identity', { token: sw.token })
  assert.equal(before.body.data.family.id, familyC)
  assert.equal(before.body.data.viewerPersonId, personC.id)
  assert.equal((await term(sw.token, personC.id)).body.data.relationCode, 'self')

  // 真实切换：加入 A 家庭（服务端归档旧 membership）
  const join = await api('/api/family/join', {
    token: sw.token,
    method: 'POST',
    body: { code: inviteCode, confirmArchive: true }
  })
  assert.equal(join.status, 200, JSON.stringify(join.body))
  assert.equal(join.body.success, true)
  assert.equal(join.body.data.id, familyId)

  // 切换后：适配层必须清理旧家庭上下文，人物关联按家庭独立（新家庭未确认 → viewer_unlinked）
  const identityAfter = await api('/api/yingqin/identity', { token: sw.token })
  assert.equal(identityAfter.status, 200)
  assert.equal(identityAfter.body.data.family.id, familyId)
  assert.equal(identityAfter.body.data.viewerPersonId, null)
  assert.equal(identityAfter.body.data.link, null)
  assert.equal(identityAfter.body.data.pendingLink, null)

  const personsAfter = await api('/api/yingqin/persons', { token: sw.token })
  assert.equal(personsAfter.body.data.length, 11)
  assert.equal(personsAfter.body.data.some(x => x.id === personC.id), false)
  assert.equal((await api(`/api/yingqin/persons/${personC.id}`, { token: sw.token })).status, 404)

  // 切换后称谓：旧家庭称呼不可见，全部 viewer_unlinked，不残留旧称谓
  const aliasesAfter = await api('/api/yingqin/aliases', { token: sw.token })
  assert.deepEqual(aliasesAfter.body.data, [])
  const termsAfter = await api('/api/yingqin/kinship/terms', { token: sw.token })
  assert.equal(termsAfter.body.data.familyId, familyId)
  assert.equal(termsAfter.body.data.viewerPersonId, null)
  assert.ok(termsAfter.body.data.terms.every(t => t.resolutionStatus === 'viewer_unlinked'))
  const stale = await term(sw.token, familyId ? p.self.id : 0)
  assert.equal(stale.body.data.resolutionStatus, 'viewer_unlinked')

  // 在新家庭重新确认人物关联后，称谓按新家庭重新计算
  // （W13.1：已被其他账号 confirmed 认领的人物不可重复认领，这里选择尚未被认领的叔叔人物）
  const relink = await confirmLink(sw, p.uncle.id)
  assert.equal(relink.created, true)
  const afterRelink = await api('/api/yingqin/identity', { token: sw.token })
  assert.equal(afterRelink.body.data.viewerPersonId, p.uncle.id)
  const newTerm = await term(sw.token, p.self.id)
  assert.equal(newTerm.body.data.relationCode, 'brother_son')
  assert.equal(newTerm.body.data.displayName, '侄子')
  const newTermDad = await term(sw.token, p.dad.id)
  assert.equal(newTermDad.body.data.relationCode, 'older_brother')
  assert.equal(newTermDad.body.data.displayName, '哥哥')

  // 旧家庭数据未删除：归档可恢复，恢复后家庭 C 的关联与称谓恢复（各家庭身份独立）
  const archives = await api('/api/family/archives', { token: sw.token })
  assert.equal(archives.status, 200)
  assert.equal(archives.body.archives.length, 1)
  const archiveId = archives.body.archives[0].id
  assert.equal(archives.body.archives[0].fromFamilyId, familyC)
  const restore = await api(`/api/family/archives/${archiveId}/restore`, {
    token: sw.token,
    method: 'POST',
    body: { confirmArchive: true }
  })
  assert.equal(restore.status, 200, JSON.stringify(restore.body))
  const identityRestored = await api('/api/yingqin/identity', { token: sw.token })
  assert.equal(identityRestored.body.data.family.id, familyC)
  assert.equal(identityRestored.body.data.viewerPersonId, personC.id)
  assert.equal((await term(sw.token, personC.id)).body.data.relationCode, 'self')
  const aliasesRestored = await api('/api/yingqin/aliases', { token: sw.token })
  assert.equal(aliasesRestored.body.data.length, 1)
  assert.equal(aliasesRestored.body.data[0].alias, '旧家庭的称呼')
  // 恢复后旧家庭 C 数据仍可访问；A 家庭人物不可访问
  const cPersons = await api('/api/yingqin/persons', { token: sw.token })
  assert.deepEqual(cPersons.body.data.map(x => x.id), [personC.id])
})

// ---------------------------------------------------------------------------
// 写操作持久化失败回滚（独立内存库 + 可注入 save 失败的独立 Router 应用）
// ---------------------------------------------------------------------------
test('W13 写盘失败：个人称呼/确认关联修改回滚并返回 503 persistence-failed，不产生半保存状态', async () => {
  const memDb = await createMemoryDatabase()
  let failSave = false
  const app = express()
  app.use(express.json())
  app.use('/api/yingqin', createYingqinRouter({
    getDatabase: async () => memDb,
    authTransport: 'bearer',
    persistence: {
      save() {
        if (failSave) throw new Error('simulated disk full')
      }
    }
  }))
  const instance = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const base = `http://127.0.0.1:${instance.address().port}`

  try {
    const userId = 1
    memDb.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'w13_mem', '内存测试', 'hash', 'member')")
    memDb.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, '内存测试家庭', 'W13MEM1', 1)")
    memDb.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
    const person = createPerson(memDb, { familyId: 1, displayName: '内存人物', gender: 'male', birthDate: '1980-01-01' })
    memDb.run(
      "INSERT INTO person_account_links (family_id, person_id, user_id, link_status, source, linked_by) VALUES (1, ?, 1, 'confirmed', 'manual', 1)",
      [person.id]
    )
    const session = createAuthSession(memDb, userId)
    const token = signAuthToken({ id: userId, username: 'w13_mem', role: 'member' }, session.sid)
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
    const call = async (url, method, body) => {
      const res = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: res.status, body: await res.json().catch(() => null) }
    }

    // 写盘失败：503 且内存修改被回滚
    failSave = true
    const failed = await call(`/api/yingqin/aliases/${person.id}`, 'PUT', { alias: '不会保存' })
    assert.equal(failed.status, 503, JSON.stringify(failed.body))
    assert.equal(failed.body.success, false)
    assert.equal(failed.body.reason, 'persistence-failed')
    assert.equal(failed.body.retryable, true)
    let count = memDb.exec('SELECT COUNT(*) FROM personal_aliases')
    assert.equal(Number(count[0].values[0][0]), 0, '失败写入必须回滚，不残留个人称呼')
    const aliasesAfterFail = await call('/api/yingqin/aliases', 'GET')
    assert.equal(aliasesAfterFail.status, 200)
    assert.deepEqual(aliasesAfterFail.body.data, [])

    // 解除关联写盘失败：同样回滚，关联仍为 confirmed
    failSave = true
    const unlinkFailed = await call('/api/yingqin/person-links', 'DELETE')
    assert.equal(unlinkFailed.status, 503)
    assert.equal(unlinkFailed.body.reason, 'persistence-failed')
    const identityAfterUnlinkFail = await call('/api/yingqin/identity', 'GET')
    assert.equal(identityAfterUnlinkFail.body.data.viewerPersonId, person.id)

    // 持久化恢复后重试成功
    failSave = false
    const ok = await call(`/api/yingqin/aliases/${person.id}`, 'PUT', { alias: '内存里的称呼' })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    const saved = await call('/api/yingqin/aliases', 'GET')
    assert.equal(saved.body.data.length, 1)
    assert.equal(saved.body.data[0].alias, '内存里的称呼')

    // 删除时写盘失败：回滚后称呼仍在
    failSave = true
    const delFailed = await call(`/api/yingqin/aliases/${person.id}`, 'DELETE')
    assert.equal(delFailed.status, 503)
    assert.equal(delFailed.body.reason, 'persistence-failed')
    const stillThere = await call('/api/yingqin/aliases', 'GET')
    assert.equal(stillThere.body.data.length, 1)
    assert.equal(stillThere.body.data[0].alias, '内存里的称呼')

    // 校验失败（400/404）不触发写盘、不返回 503
    failSave = true
    const invalid = await call(`/api/yingqin/aliases/${person.id}`, 'PUT', { alias: '' })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.reason, 'empty-alias')
  } finally {
    await new Promise((resolve) => {
      instance.closeAllConnections?.()
      instance.close(() => resolve())
    })
    memDb.close()
  }
})
