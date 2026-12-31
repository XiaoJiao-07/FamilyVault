// W13.1 账户与人物绑定可靠性测试（真实 Express + sql.js + 真实 HTTP）。
// 覆盖：本人确认、已被他人确认、重复绑定、解除、并发、跨家庭隔离、未确认旧数据、已故人物、
// 人物关联与家庭权限分离、多家庭表级兼容、迁移跳过已故人物旧关联。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startRealServer } from './helpers/real-server.mjs'
import { getDatabase, createMemoryDatabase } from '../server/src/models/database.js'
import { applySchema } from '../server/src/models/schema.js'
import {
  addRelationship,
  confirmPersonLink,
  createPerson,
  getViewerLink,
  listFamilyPersons,
  removePersonLink
} from '../server/src/services/kinship/repository.js'
import { rollbackKinshipMigration } from '../server/src/services/kinship/migration.js'

let srv
let db
let familyId
let owner
let p = {}

async function api(pathname, { token, method = 'GET', body } = {}) {
  const headers = token ? srv.jsonHeaders(token) : { 'Content-Type': 'application/json' }
  const res = await fetch(`${srv.base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, body: json }
}

function moveUserToFamily(userId, targetFamilyId, role = 'member') {
  db.run('UPDATE family_memberships SET family_id = ?, role = ? WHERE user_id = ?', [targetFamilyId, role, Number(userId)])
}

async function newMember(prefix) {
  const acc = await srv.register(prefix)
  moveUserToFamily(acc.user.id, familyId)
  return acc
}

function confirm(account, personId) {
  return api('/api/yingqin/person-links/confirm', { token: account.token, method: 'POST', body: { personId } })
}

function unlink(account) {
  return api('/api/yingqin/person-links', { token: account.token, method: 'DELETE' })
}

function countLinks(personId, userId = null, status = null) {
  let sql = 'SELECT COUNT(*) AS c FROM person_account_links WHERE family_id = ? AND person_id = ?'
  const params = [Number(familyId), Number(personId)]
  if (userId != null) { sql += ' AND user_id = ?'; params.push(Number(userId)) }
  if (status) { sql += ' AND link_status = ?'; params.push(status) }
  const row = db.exec(sql, params)
  return Number(row[0].values[0][0])
}

before(async () => {
  srv = await startRealServer()
  db = await getDatabase()
  owner = await srv.register('w131owner')
  familyId = owner.family.id
  const mk = (displayName, gender, birthDate, extra = {}) =>
    createPerson(db, { familyId, displayName, gender, birthDate, ...extra })
  p.open1 = mk('开放人物一', 'male', '1980-01-01')
  p.open2 = mk('开放人物二', 'female', '1982-02-02')
  p.claimed = mk('已被认领人物', 'male', '1975-03-03')
  p.concurrent = mk('并发认领人物', 'female', '1990-04-04')
  p.legacy = mk('旧数据待确认人物', 'male', '1970-05-05')
  p.deceased = mk('已故人物', 'male', '1940-01-01', { deathDate: '2018-06-01', isDeceased: true })
  p.deceasedLegacy = mk('已故旧关联人物', 'male', '1938-01-01', { deathDate: '2010-01-01', isDeceased: true })
  p.memberClaim = mk('成员认领人物', 'male', '1988-08-08')
  addRelationship(db, { familyId, fromPersonId: p.open1.id, toPersonId: p.open2.id, relationType: 'spouse' })
})

after(async () => {
  if (srv) await srv.close()
})

test('W13.1 本人确认关联：新建、同人物幂等、换人物冲突、解除后可重新确认', async () => {
  const claimer = await newMember('w131c1')

  const created = await confirm(claimer, p.open1.id)
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.data.created, true)
  assert.equal(created.body.data.confirmed, true)
  assert.equal(created.body.data.link.personId, p.open1.id)
  assert.equal(created.body.data.link.linkStatus, 'confirmed')
  assert.equal(countLinks(p.open1.id, claimer.user.id, 'confirmed'), 1)

  // 同一账号重复绑定同一人物：幂等，不产生重复行
  const again = await confirm(claimer, p.open1.id)
  assert.equal(again.status, 200)
  assert.equal(again.body.data.alreadyConfirmed, true)
  assert.equal(again.body.data.created, false)
  assert.equal(countLinks(p.open1.id, claimer.user.id), 1)

  // 同一账号已绑定其他人物：409，绝不静默换绑
  const conflict = await confirm(claimer, p.open2.id)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.reason, 'link-conflict')
  assert.equal(conflict.body.existingPersonId, p.open1.id)
  assert.equal(countLinks(p.open2.id, claimer.user.id), 0)

  // 解除关联：只解除本人关联，人物本身不受影响
  const removed = await unlink(claimer)
  assert.equal(removed.status, 200)
  assert.equal(removed.body.data.removed, true)
  assert.equal(countLinks(p.open1.id, claimer.user.id), 0)
  const identity = await api('/api/yingqin/identity', { token: claimer.token })
  assert.equal(identity.body.data.viewerPersonId, null)
  assert.equal(identity.body.data.link, null)
  const personDetail = await api(`/api/yingqin/persons/${p.open1.id}`, { token: claimer.token })
  assert.equal(personDetail.status, 200)
  assert.equal(personDetail.body.data.displayName, '开放人物一')

  // 解除后可重新确认另一个人物
  const rebound = await confirm(claimer, p.open2.id)
  assert.equal(rebound.status, 200)
  assert.equal(rebound.body.data.created, true)
  assert.equal(rebound.body.data.link.personId, p.open2.id)
  const relUnlinked = await unlink(claimer)
  assert.equal(relUnlinked.status, 200)
})

test('W13.1 已被其他账号确认关联的人物：拒绝重复认领；原账号解除后可被认领', async () => {
  const first = await newMember('w131first')
  const second = await newMember('w131second')

  const claimed = await confirm(first, p.claimed.id)
  assert.equal(claimed.status, 200)
  assert.equal(claimed.body.data.created, true)

  // 另一账号尝试认领同一人物：409 person-already-linked，不泄露已认领账号信息
  const blocked = await confirm(second, p.claimed.id)
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.reason, 'person-already-linked')
  assert.equal(blocked.body.existingPersonId, undefined)
  assert.equal(blocked.body.existingUserId, undefined)
  assert.equal(countLinks(p.claimed.id, null, 'confirmed'), 1)
  assert.equal(countLinks(p.claimed.id, first.user.id, 'confirmed'), 1)
  assert.equal(countLinks(p.claimed.id, second.user.id), 0)
  const secondIdentity = await api('/api/yingqin/identity', { token: second.token })
  assert.equal(secondIdentity.body.data.viewerPersonId, null)

  // 原账号解除关联后，该人物重新可被认领
  assert.equal((await unlink(first)).status, 200)
  const nowOk = await confirm(second, p.claimed.id)
  assert.equal(nowOk.status, 200, JSON.stringify(nowOk.body))
  assert.equal(nowOk.body.data.created, true)
  assert.equal(countLinks(p.claimed.id, second.user.id, 'confirmed'), 1)
  assert.equal((await unlink(second)).status, 200)
})

test('W13.1 并发关联：两账号同时确认同一人物只有一个成功，数据库唯一索引兜底', async () => {
  const a = await newMember('w131ca')
  const b = await newMember('w131cb')

  const [r1, r2] = await Promise.all([confirm(a, p.concurrent.id), confirm(b, p.concurrent.id)])
  const statuses = [r1.status, r2.status].sort((x, y) => x - y)
  assert.deepEqual(statuses, [200, 409], `并发确认结果应为一个成功一个冲突：${JSON.stringify([r1.body, r2.body])}`)
  const winner = r1.status === 200 ? r1 : r2
  const loser = r1.status === 200 ? r2 : r1
  assert.equal(loser.body.reason, 'person-already-linked')
  assert.equal(winner.body.data.link.personId, p.concurrent.id)
  assert.equal(countLinks(p.concurrent.id, null, 'confirmed'), 1)

  // 数据库级兜底：即使绕过应用层直接插入第二个 confirmed 关联，也会被部分唯一索引拒绝
  const loserAcc = r1.status === 200 ? b : a
  assert.throws(() => {
    db.run(
      "INSERT INTO person_account_links (family_id, person_id, user_id, link_status, source, linked_by) VALUES (?, ?, ?, 'confirmed', 'manual', ?)",
      [Number(familyId), p.concurrent.id, Number(loserAcc.user.id), Number(loserAcc.user.id)]
    )
  }, /UNIQUE|unique/i)
  assert.equal(countLinks(p.concurrent.id, null, 'confirmed'), 1)

  // 失败方未获得观察者身份
  const loserIdentity = await api('/api/yingqin/identity', { token: loserAcc.token })
  assert.equal(loserIdentity.body.data.viewerPersonId, null)
})

test('W13.1 未确认的旧数据关联：不作为观察者、阻止他人抢占、本人确认后生效', async () => {
  const legacyUser = await newMember('w131legacy')
  const other = await newMember('w131other')

  // 模拟旧数据迁移留下的未确认关联
  db.run(
    "INSERT INTO person_account_links (family_id, person_id, user_id, link_status, source) VALUES (?, ?, ?, 'unconfirmed', 'legacy_migration')",
    [Number(familyId), p.legacy.id, Number(legacyUser.user.id)]
  )

  const identity = await api('/api/yingqin/identity', { token: legacyUser.token })
  assert.equal(identity.body.data.viewerPersonId, null)
  assert.equal(identity.body.data.link.linkStatus, 'unconfirmed')
  assert.equal(identity.body.data.pendingLink.personId, p.legacy.id)
  assert.equal(identity.body.data.pendingLink.requiresConfirmation, true)
  assert.equal(identity.body.data.pendingLink.claimable, true)

  const term = await api(`/api/yingqin/kinship/term?targetPersonId=${p.open1.id}`, { token: legacyUser.token })
  assert.equal(term.status, 200)
  assert.equal(term.body.data.resolutionStatus, 'viewer_unlinked')

  // 其他账号不能抢占存在待确认关联的人物
  const steal = await confirm(other, p.legacy.id)
  assert.equal(steal.status, 409)
  assert.equal(steal.body.reason, 'person-claim-pending')
  assert.equal(countLinks(p.legacy.id, other.user.id), 0)

  // 本人确认：升级未确认关联为 confirmed（不新建重复行）
  const confirmed = await confirm(legacyUser, p.legacy.id)
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.body.data.confirmed, true)
  assert.equal(confirmed.body.data.created, false)
  assert.equal(countLinks(p.legacy.id, legacyUser.user.id, 'confirmed'), 1)
  assert.equal(countLinks(p.legacy.id), 1)
  const afterIdentity = await api('/api/yingqin/identity', { token: legacyUser.token })
  assert.equal(afterIdentity.body.data.viewerPersonId, p.legacy.id)
  assert.equal(afterIdentity.body.data.pendingLink, null)

  // 已确认后其他账号仍不能认领
  const blocked = await confirm(other, p.legacy.id)
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.reason, 'person-already-linked')

  // 同一账号已确认后换绑其他人物仍为 409 link-conflict
  const conflict = await confirm(legacyUser, p.open1.id)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.reason, 'link-conflict')
  assert.equal((await unlink(legacyUser)).status, 200)
})

test('W13.1 已故人物及不允许认领的人物：拒绝认领，旧关联标记不可认领且迁移跳过', async () => {
  const claimer = await newMember('w131dead')
  const legacyDead = await newMember('w131deado')

  const direct = await confirm(claimer, p.deceased.id)
  assert.equal(direct.status, 409)
  assert.equal(direct.body.reason, 'person-not-claimable')
  assert.equal(countLinks(p.deceased.id, claimer.user.id), 0)
  const identity = await api('/api/yingqin/identity', { token: claimer.token })
  assert.equal(identity.body.data.viewerPersonId, null)

  // 已故人物 + 未确认旧关联：pendingLink 标记 claimable=false，确认被拒，仍可解除
  db.run(
    "INSERT INTO person_account_links (family_id, person_id, user_id, link_status, source) VALUES (?, ?, ?, 'unconfirmed', 'legacy_migration')",
    [Number(familyId), p.deceasedLegacy.id, Number(legacyDead.user.id)]
  )
  const pendingIdentity = await api('/api/yingqin/identity', { token: legacyDead.token })
  assert.equal(pendingIdentity.body.data.pendingLink.personId, p.deceasedLegacy.id)
  assert.equal(pendingIdentity.body.data.pendingLink.claimable, false)
  const confirmDead = await confirm(legacyDead, p.deceasedLegacy.id)
  assert.equal(confirmDead.status, 409)
  assert.equal(confirmDead.body.reason, 'person-not-claimable')
  assert.equal(countLinks(p.deceasedLegacy.id, legacyDead.user.id, 'unconfirmed'), 1)
  assert.equal((await unlink(legacyDead)).body.data.removed, true)
  assert.equal(countLinks(p.deceasedLegacy.id, legacyDead.user.id), 0)

  // 旧数据迁移：显式带账号的已故人物不创建 unconfirmed 关联，写审计 person_deceased
  const mem = await createMemoryDatabase()
  try {
    mem.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'legacy_dead_u', '旧账号', 'hash', 'member')")
    mem.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, '旧家庭', 'OLDDEAD1', 1)")
    mem.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
    mem.run(
      "INSERT INTO family_data (family_id, data_key, value, version) VALUES (1, 'family_members', ?, 'v1')",
      [JSON.stringify([{ id: 'm1', name: '已故带账号人物', gender: 'male', deathYear: '2000', userId: 1 }])]
    )
    rollbackKinshipMigration(mem)
    applySchema(mem)
    const persons = listFamilyPersons(mem, 1)
    assert.equal(persons.length, 1)
    assert.equal(persons[0].isDeceased, true)
    const links = mem.exec('SELECT COUNT(*) FROM person_account_links WHERE family_id = 1')
    assert.equal(Number(links[0].values[0][0]), 0, '已故人物旧账号关联不应被迁移创建')
    const audit = mem.exec("SELECT detail FROM kinship_migration_audit WHERE action = 'legacy_link_skipped'")
    assert.ok(audit.length > 0 && String(audit[0].values[0][0]).includes('person_deceased'))
  } finally {
    mem.close()
  }
})

test('W13.1 不同家庭人物关联隔离；同一账号在不同家庭表级关联互相独立（多家庭兼容基础）', async () => {
  // 真实 HTTP：家庭 B 账号只能关联 B 家庭人物，不能跨家庭确认 A 家庭人物，反之亦然
  const famB = await srv.register('w131famB')
  const personB = createPerson(db, { familyId: famB.family.id, displayName: 'B家庭人物', gender: 'female', birthDate: '1991-01-01' })
  const confirmB = await confirm(famB, personB.id)
  assert.equal(confirmB.status, 200)
  assert.equal(confirmB.body.data.created, true)
  assert.equal(countLinks(personB.id, null, 'confirmed'), 0, 'A 家庭查询范围内不存在 B 的关联')

  const aUser = await newMember('w131cross')
  const crossToB = await confirm(aUser, personB.id)
  assert.equal(crossToB.status, 404)
  assert.equal(crossToB.body.reason, 'person-not-found')
  const crossToA = await confirm(famB, p.open1.id)
  assert.equal(crossToA.status, 404)
  assert.equal(crossToA.body.reason, 'person-not-found')
  const bRow = db.exec('SELECT family_id FROM person_account_links WHERE person_id = ?', [Number(personB.id)])
  assert.equal(Number(bRow[0].values[0][0]), Number(famB.family.id))

  // 表级多家庭准备：同一 userId 在家庭 1 / 家庭 2 各自拥有独立人物关联、独立称呼、互不影响
  const mem = await createMemoryDatabase()
  try {
    mem.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (10, 'multi_u', '多家庭账号', 'hash', 'member')")
    mem.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (101, '家庭一', 'MULTI101', 10)")
    mem.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (102, '家庭二', 'MULTI102', 10)")
    const p1 = createPerson(mem, { familyId: 101, displayName: '家庭一人物', gender: 'male', birthDate: '1960-01-01' })
    const p2 = createPerson(mem, { familyId: 102, displayName: '家庭二人物', gender: 'female', birthDate: '1962-01-01' })
    const l1 = confirmPersonLink(mem, { familyId: 101, userId: 10, personId: p1.id })
    const l2 = confirmPersonLink(mem, { familyId: 102, userId: 10, personId: p2.id })
    assert.equal(l1.ok, true)
    assert.equal(l2.ok, true)
    assert.equal(getViewerLink(mem, 101, 10).personId, p1.id)
    assert.equal(getViewerLink(mem, 102, 10).personId, p2.id)
    assert.equal(listFamilyPersons(mem, 101).length, 1)
    assert.equal(listFamilyPersons(mem, 102).length, 1)
    // 解除家庭一关联不影响家庭二
    assert.equal(removePersonLink(mem, { familyId: 101, userId: 10 }), true)
    assert.equal(getViewerLink(mem, 101, 10), null)
    assert.equal(getViewerLink(mem, 102, 10).personId, p2.id)
    // 家庭二内同一人物不可被另一账号重复确认
    mem.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (11, 'multi_u2', '另一账号', 'hash', 'member')")
    const dup = confirmPersonLink(mem, { familyId: 102, userId: 11, personId: p2.id })
    assert.equal(dup.ok, false)
    assert.equal(dup.status, 409)
    assert.equal(dup.code, 'person-already-linked')
  } finally {
    mem.close()
  }
})

test('W13.1 人物关联与家庭权限分离：认领不提升角色、不获管理员能力、不影响他人私人数据', async () => {
  const member = await newMember('w131member')
  const other = await newMember('w131other2')

  const roleBefore = db.exec('SELECT role FROM family_memberships WHERE user_id = ?', [Number(member.user.id)])
  assert.equal(roleBefore[0].values[0][0], 'member')
  const userRoleBefore = db.exec('SELECT role FROM users WHERE id = ?', [Number(member.user.id)])
  const userRoleValue = userRoleBefore[0].values[0][0]

  const linked = await confirm(member, p.memberClaim.id)
  assert.equal(linked.status, 200)
  assert.equal(linked.body.data.created, true)

  // 成员资格与账号角色不变，identity 中家庭角色仍为 member
  const roleAfter = db.exec('SELECT role FROM family_memberships WHERE user_id = ?', [Number(member.user.id)])
  assert.equal(roleAfter[0].values[0][0], 'member', '认领人物不得自动获得管理员/owner 权限')
  const userRoleAfter = db.exec('SELECT role FROM users WHERE id = ?', [Number(member.user.id)])
  assert.equal(userRoleAfter[0].values[0][0], userRoleValue)
  const identity = await api('/api/yingqin/identity', { token: member.token })
  assert.equal(identity.body.data.viewerPersonId, p.memberClaim.id)
  assert.equal(identity.body.data.family.role, 'member')

  // owner 专属操作仍被拒绝
  const rotate = await api('/api/family/invite/rotate', { token: member.token, method: 'POST' })
  assert.equal(rotate.status, 403, `认领人物后调用 owner 专属接口应 403，实际 ${rotate.status}`)
  const rename = await api('/api/family', { token: member.token, method: 'PUT', body: { name: '越权改名' } })
  assert.equal(rename.status, 403)

  // 他人私人数据隔离：other 设置的个人称呼对 member 不可见、不影响 member 的称谓结果
  const otherAlias = await api(`/api/yingqin/aliases/${p.memberClaim.id}`, {
    token: other.token,
    method: 'PUT',
    body: { alias: '别人的私人称呼' }
  })
  assert.equal(otherAlias.status, 200)
  const memberAliases = await api('/api/yingqin/aliases', { token: member.token })
  assert.deepEqual(memberAliases.body.data, [])
  const memberTerm = await api(`/api/yingqin/kinship/term?targetPersonId=${p.memberClaim.id}`, { token: member.token })
  assert.equal(memberTerm.body.data.customAlias, null)
  assert.equal(memberTerm.body.data.displayName, '我')
  assert.equal(memberTerm.body.data.resolutionStatus, 'resolved')
  // member 无法读取 other 的私人称呼列表（接口永远按当前会话用户返回）
  const otherAliases = await api('/api/yingqin/aliases', { token: other.token })
  assert.equal(otherAliases.body.data.length, 1)
  assert.equal(otherAliases.body.data[0].alias, '别人的私人称呼')
  assert.equal((await unlink(member)).status, 200)
})
