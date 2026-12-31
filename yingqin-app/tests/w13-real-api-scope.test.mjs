// W13.1 前端适配器异步家庭数据隔离测试：
// 延迟响应、交错返回、快速连续切换、退出/重新登录、解除/确认关联、称呼变更等场景下，
// 旧请求不得在新会话/新家庭/新关联状态中写入缓存或触发 401 清理。
import { describe, test, expect, vi } from 'vitest'
import { createMemoryTokenStore, createRealApiAdapter, isStaleScopeError, STALE_SCOPE_ERROR_CODE } from '../src/services/realApi.js'

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function track(promise) {
  return promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }))
}

async function expectStale(tracked) {
  const result = await tracked
  expect(result.ok, '过期响应应被拒绝而不是正常返回').toBe(false)
  expect(isStaleScopeError(result.error), `应为 stale-scope 错误，实际：${result.error?.code}`).toBe(true)
  expect(result.error.name).toBe('RealApiError')
  expect(result.error.code).toBe(STALE_SCOPE_ERROR_CODE)
  expect(result.error.status).toBe(0)
  return result.error
}

function createControlledAdapter(options = {}) {
  const calls = []
  const fetchImpl = vi.fn((url, init = {}) => {
    const parsed = new URL(url, 'http://localhost')
    let resolveFn
    let rejectFn
    const promise = new Promise((resolve, reject) => { resolveFn = resolve; rejectFn = reject })
    const call = {
      url,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams.entries()),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : undefined,
      signal: init.signal || null,
      aborted: false,
      resolve: (body, status = 200) => resolveFn(jsonResponse(body, status)),
      reject: (error) => rejectFn(error)
    }
    if (call.signal) {
      if (call.signal.aborted) call.aborted = true
      else call.signal.addEventListener('abort', () => { call.aborted = true })
    }
    calls.push(call)
    return promise
  })
  const adapter = createRealApiAdapter({
    baseUrl: 'http://localhost:3001',
    fetchImpl,
    tokenStore: options.tokenStore || createMemoryTokenStore(),
    onUnauthorized: options.onUnauthorized
  })
  return { adapter, calls, fetchImpl }
}

function callsByPath(ctl, path, method) {
  return ctl.calls.filter(c => c.path === path && (!method || c.method === method))
}

function lastCall(ctl, path, method) {
  const matched = callsByPath(ctl, path, method)
  return matched[matched.length - 1]
}

async function loginWith(ctl, token, user) {
  const before = ctl.calls.length
  const promise = ctl.adapter.login({ username: 'w13user', password: 'secret-pass' })
  expect(ctl.calls.length).toBe(before + 1)
  const call = ctl.calls[before]
  expect(call.path).toBe('/api/auth/login')
  call.resolve({ success: true, token, user })
  return promise
}

describe('W13.1 异步家庭数据隔离：家庭切换使全部家庭范围在途请求失效', () => {
  test('身份/家庭/成员/人物/关系/称谓/称呼/单人物/单称谓/当前用户：切换后旧响应全部过期且不写缓存', async () => {
    const ctl = createControlledAdapter()
    await loginWith(ctl, 'tok-f11', { id: 7, username: 'u', familyId: 11 })
    const baseline = ctl.calls.length

    // 同时发起全部家庭范围请求（均挂起不返回）
    const requests = {
      identity: track(ctl.adapter.getIdentity()),
      family: track(ctl.adapter.getCurrentFamily()),
      members: track(ctl.adapter.listFamilyMembers()),
      persons: track(ctl.adapter.listFamilyPersons()),
      relationships: track(ctl.adapter.listRelationships()),
      terms: track(ctl.adapter.getKinshipTerms({ locale: 'zh-CN' })),
      aliases: track(ctl.adapter.listPersonalAliases()),
      person: track(ctl.adapter.getFamilyPerson(5)),
      term: track(ctl.adapter.getKinshipTerm(2)),
      user: track(ctl.adapter.getCurrentUser())
    }
    const issued = ctl.calls.slice(baseline)
    expect(issued.length).toBe(10) // listFamilyMembers 同时发起一次 /api/family
    const oldCalls = issued.slice()
    for (const call of oldCalls) expect(call.aborted).toBe(false)

    // 请求挂起期间切换到新家庭
    const switchP = track(ctl.adapter.switchFamily({ code: 'FAMILY22' }))
    const joinCall = lastCall(ctl, '/api/family/join', 'POST')
    expect(joinCall).toBeTruthy()
    joinCall.resolve({ success: true, data: { id: 22, name: '新家庭', members: [{ userId: 7 }] }, role: 'member', archivedFrom: 11 })
    const switched = await switchP
    expect(switched.ok).toBe(true)
    expect(switched.value.family.id).toBe(22)
    expect(ctl.adapter.getCacheSnapshot().familyEpoch).toBe(2) // 登录后为 1，切换后为 2

    // 旧上下文请求应被主动取消（AbortController），不仅是清空缓存
    for (const call of oldCalls) expect(call.aborted).toBe(true)

    // 旧响应迟到返回：全部被拒绝为 stale-scope
    for (const call of oldCalls) {
      if (call.path === '/api/auth/me') {
        call.resolve({ success: true, user: { id: 7, familyId: 11 } })
      } else if (call.path === '/api/family') {
        call.resolve({ success: true, data: { id: 11, name: '旧家庭', members: [{ userId: 7 }] } })
      } else if (call.path === '/api/yingqin/identity') {
        call.resolve({ success: true, data: { family: { id: 11 }, viewerPersonId: 1, account: { id: 7 } } })
      } else if (call.path === '/api/yingqin/persons') {
        call.resolve({ success: true, data: [{ id: 1, displayName: '旧人物' }] })
      } else if (call.path.startsWith('/api/yingqin/persons/')) {
        call.resolve({ success: true, data: { id: 5, displayName: '旧人物5' } })
      } else if (call.path === '/api/yingqin/relationships') {
        call.resolve({ success: true, data: [{ id: 1, relationType: 'parent' }] })
      } else if (call.path === '/api/yingqin/kinship/terms') {
        call.resolve({ success: true, data: { familyId: 11, viewerPersonId: 1, terms: [{ targetPersonId: 2, displayName: '父亲' }] } })
      } else if (call.path === '/api/yingqin/kinship/term') {
        call.resolve({ success: true, data: { targetPersonId: 2, relationCode: 'father', displayName: '父亲' } })
      } else if (call.path === '/api/yingqin/aliases') {
        call.resolve({ success: true, data: [{ personId: 2, alias: '老爸' }] })
      }
    }
    for (const key of Object.keys(requests)) {
      await expectStale(requests[key])
    }

    // 旧响应绝不能污染缓存
    let snap = ctl.adapter.getCacheSnapshot()
    expect(snap.hasToken).toBe(true)
    expect(snap.identity).toBeNull()
    expect(snap.family).toBeNull()
    expect(snap.persons).toBeNull()
    expect(snap.relationships).toBeNull()
    expect(snap.termsKey).toBeNull()
    expect(snap.aliases).toBeNull()
    expect(snap.inflightCount).toBe(0)

    // 新家庭 bootstrap 正常写入新作用域缓存
    const bootP = track(ctl.adapter.bootstrap({ locale: 'zh-CN' }))
    const bootCalls = ctl.calls.slice(-6)
    const byPath = (path) => bootCalls.find(c => c.path === path)
    byPath('/api/yingqin/identity').resolve({ success: true, data: { family: { id: 22 }, viewerPersonId: null, account: { id: 7 } } })
    byPath('/api/family').resolve({ success: true, data: { id: 22, name: '新家庭', members: [{ userId: 7 }] } })
    byPath('/api/yingqin/persons').resolve({ success: true, data: [{ id: 9, displayName: '新人物' }] })
    byPath('/api/yingqin/relationships').resolve({ success: true, data: [] })
    byPath('/api/yingqin/kinship/terms').resolve({ success: true, data: { familyId: 22, viewerPersonId: null, terms: [{ targetPersonId: 9, displayName: '新人物', resolutionStatus: 'viewer_unlinked' }] } })
    byPath('/api/yingqin/aliases').resolve({ success: true, data: [] })
    const boot = await bootP
    expect(boot.ok).toBe(true)
    expect(boot.value.family.id).toBe(22)
    expect(boot.value.persons).toEqual([{ id: 9, displayName: '新人物' }])
    expect(boot.value.terms.familyId).toBe(22)
    snap = ctl.adapter.getCacheSnapshot()
    expect(snap.familyEpoch).toBe(2)
    expect(snap.family.id).toBe(22)
    expect(snap.termsKey).toBe('2:zh-CN')
  })

  test('bootstrap 中途切换家庭：已返回的旧子结果被清理，剩余子请求过期，整体拒绝且无残留', async () => {
    const ctl = createControlledAdapter()
    await loginWith(ctl, 'tok-f11', { id: 7, username: 'u', familyId: 11 })

    const bootTracked = track(ctl.adapter.bootstrap({ locale: 'zh-CN' }))
    const bootCalls = ctl.calls.slice(-6)
    const byPath = (path) => bootCalls.find(c => c.path === path)
    // 先返回身份与家庭（已写入缓存）
    byPath('/api/yingqin/identity').resolve({ success: true, data: { family: { id: 11 }, viewerPersonId: 1 } })
    byPath('/api/family').resolve({ success: true, data: { id: 11, name: '旧家庭', members: [] } })
    await flush()
    expect(ctl.adapter.getCacheSnapshot().identity).not.toBeNull()
    expect(ctl.adapter.getCacheSnapshot().family.id).toBe(11)

    // 剩余子请求仍挂起时切换家庭
    const switchTracked = track(ctl.adapter.switchFamily({ code: 'FAMILY22' }))
    lastCall(ctl, '/api/family/join', 'POST').resolve({ success: true, data: { id: 22, name: '新家庭', members: [] }, role: 'member' })
    const switched = await switchTracked
    expect(switched.ok).toBe(true)

    // 在途的 persons/relationships/terms/aliases 已被取消；全部迟到返回
    const remaining = bootCalls.filter(c => c.path !== '/api/family' && !c.path.endsWith('/identity') && c.signal)
    for (const call of remaining) expect(call.aborted).toBe(true)
    byPath('/api/yingqin/persons').resolve({ success: true, data: [{ id: 1, displayName: '旧人物' }] })
    byPath('/api/yingqin/relationships').resolve({ success: true, data: [{ id: 1 }] })
    byPath('/api/yingqin/kinship/terms').resolve({ success: true, data: { familyId: 11, terms: [] } })
    byPath('/api/yingqin/aliases').resolve({ success: true, data: [{ personId: 1, alias: '旧称呼' }] })

    await expectStale(bootTracked)
    const snap = ctl.adapter.getCacheSnapshot()
    expect(snap.familyEpoch).toBe(2)
    expect(snap.identity).toBeNull()
    expect(snap.family).toBeNull()
    expect(snap.persons).toBeNull()
    expect(snap.relationships).toBeNull()
    expect(snap.termsKey).toBeNull()
    expect(snap.aliases).toBeNull()
  })
})

describe('W13.1 异步家庭数据隔离：交错返回与快速连续切换', () => {
  test('旧家庭与中间家庭的迟到称谓响应不得覆盖最新家庭缓存', async () => {
    const ctl = createControlledAdapter()
    await loginWith(ctl, 'tok-f11', { id: 7, username: 'u', familyId: 11 })

    // 家庭 11 的称谓请求（延迟）
    const oldTerms = track(ctl.adapter.getKinshipTerms())
    const oldTermsCall = lastCall(ctl, '/api/yingqin/kinship/terms')
    expect(oldTermsCall.query).toEqual({ locale: 'zh-CN' })

    // 第一次切换 → 家庭 22
    const sw1 = track(ctl.adapter.switchFamily({ code: 'F22' }))
    lastCall(ctl, '/api/family/join', 'POST').resolve({ success: true, data: { id: 22, name: '家庭22', members: [] }, role: 'member' })
    expect((await sw1).ok).toBe(true)
    expect(ctl.adapter.getCacheSnapshot().familyEpoch).toBe(2)

    // 家庭 22 的称谓请求（延迟）
    const midTerms = track(ctl.adapter.getKinshipTerms())
    const midTermsCall = lastCall(ctl, '/api/yingqin/kinship/terms')

    // 尚未返回时快速第二次切换 → 家庭 33
    const sw2 = track(ctl.adapter.switchFamily({ code: 'F33' }))
    const join2 = lastCall(ctl, '/api/family/join', 'POST')
    // 第二次切换请求属于会话级操作，不因旧上下文重置被取消
    expect(join2.aborted).toBe(false)
    join2.resolve({ success: true, data: { id: 33, name: '家庭33', members: [] }, role: 'owner' })
    expect((await sw2).ok).toBe(true)
    expect(ctl.adapter.getCacheSnapshot().familyEpoch).toBe(3)

    // 中间家庭请求在第二次切换时被取消
    expect(midTermsCall.aborted).toBe(true)

    // 交错返回旧响应：按不同顺序返回都应被丢弃
    midTermsCall.resolve({ success: true, data: { familyId: 22, viewerPersonId: 9, terms: [{ targetPersonId: 1, displayName: '中间家庭称谓' }] } })
    oldTermsCall.resolve({ success: true, data: { familyId: 11, viewerPersonId: 1, terms: [{ targetPersonId: 1, displayName: '旧家庭称谓' }] } })
    await expectStale(midTerms)
    await expectStale(oldTerms)
    expect(ctl.adapter.getCacheSnapshot().termsKey).toBeNull()

    // 只有最新家庭（33）的响应可以写入缓存
    const fresh = track(ctl.adapter.getKinshipTerms())
    lastCall(ctl, '/api/yingqin/kinship/terms').resolve({ success: true, data: { familyId: 33, viewerPersonId: null, terms: [{ targetPersonId: 1, displayName: '新家庭人物' }] } })
    const freshResult = await fresh
    expect(freshResult.ok).toBe(true)
    expect(freshResult.value.familyId).toBe(33)
    const snap = ctl.adapter.getCacheSnapshot()
    expect(snap.termsKey).toBe('3:zh-CN')
  })

  test('两次切换请求交错返回：先发起但后返回的切换结果被丢弃，不再次重置状态', async () => {
    const ctl = createControlledAdapter()
    await loginWith(ctl, 'tok-f11', { id: 7, username: 'u', familyId: 11 })

    const s1 = track(ctl.adapter.switchFamily({ code: 'F22' }))
    const j1 = lastCall(ctl, '/api/family/join', 'POST')
    const s2 = track(ctl.adapter.switchFamily({ code: 'F33' }))
    const j2 = lastCall(ctl, '/api/family/join', 'POST')
    expect(j1).not.toBe(j2)
    expect(j1.aborted).toBe(false)
    expect(j2.aborted).toBe(false)

    // 后发起的先返回：生效
    j2.resolve({ success: true, data: { id: 33, name: '家庭33' }, role: 'owner' })
    const r2 = await s2
    expect(r2.ok).toBe(true)
    expect(r2.value.family.id).toBe(33)
    expect(ctl.adapter.getCacheSnapshot().familyEpoch).toBe(2)

    // 先发起的后返回：seq 过期，被丢弃且不重置状态
    j1.resolve({ success: true, data: { id: 22, name: '家庭22' }, role: 'member' })
    await expectStale(s1)
    const snap = ctl.adapter.getCacheSnapshot()
    expect(snap.familyEpoch).toBe(2)
    expect(snap.family).toBeNull()
  })
})

describe('W13.1 异步家庭数据隔离：退出登录 / 重新登录 / 旧 401 / 关联变化', () => {
  test('退出登录后旧请求过期；重新登录后旧会话的 401 不得清除新会话或触发 onUnauthorized', async () => {
    const onUnauthorized = vi.fn()
    const ctl = createControlledAdapter({ onUnauthorized })
    await loginWith(ctl, 'tok-A', { id: 7, username: 'ua', familyId: 11 })

    const staleIdentity = track(ctl.adapter.getIdentity())
    const staleIdentityCall = lastCall(ctl, '/api/yingqin/identity')
    const stalePersons401 = track(ctl.adapter.listFamilyPersons())
    const stalePersonsCall = lastCall(ctl, '/api/yingqin/persons')

    // 用户 A 退出登录
    const logoutP = track(ctl.adapter.logout())
    lastCall(ctl, '/api/auth/logout', 'POST').resolve({ success: true, revoked: true })
    const logoutResult = await logoutP
    expect(logoutResult.ok).toBe(true)
    expect(logoutResult.value.revoked).toBe(true)
    expect(ctl.adapter.getToken()).toBe('')
    expect(staleIdentityCall.aborted).toBe(true)
    expect(stalePersonsCall.aborted).toBe(true)

    // 用户 B 重新登录并建立自己的缓存
    await loginWith(ctl, 'tok-B', { id: 8, username: 'ub', familyId: 22 })
    const bIdentity = ctl.adapter.getIdentity()
    lastCall(ctl, '/api/yingqin/identity').resolve({ success: true, data: { family: { id: 22 }, viewerPersonId: 9, account: { id: 8 } } })
    await bIdentity
    const bTerms = ctl.adapter.getKinshipTerms()
    lastCall(ctl, '/api/yingqin/kinship/terms').resolve({ success: true, data: { familyId: 22, viewerPersonId: 9, terms: [{ targetPersonId: 1, displayName: 'B家庭称谓' }] } })
    await bTerms

    // 用户 A 时期发起的请求迟到返回（含一个 401）
    staleIdentityCall.resolve({ success: true, data: { family: { id: 11 }, viewerPersonId: 1 } })
    stalePersonsCall.resolve({ success: false, reason: 'session-revoked', message: '登录已失效' }, 401)
    await expectStale(staleIdentity)
    await expectStale(stalePersons401)

    // 新会话与新缓存必须保持完好，旧 401 不得触发未授权回调
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(ctl.adapter.getToken()).toBe('tok-B')
    const snap = ctl.adapter.getCacheSnapshot()
    expect(snap.hasToken).toBe(true)
    expect(snap.identity.family.id).toBe(22)
    expect(snap.termsKey).toBe('3:zh-CN')
  })

  test('clearSession 后旧在途请求同样过期，不写回缓存', async () => {
    const ctl = createControlledAdapter()
    await loginWith(ctl, 'tok-1', { id: 7, username: 'u', familyId: 11 })
    const pending = track(ctl.adapter.getCurrentFamily())
    const call = lastCall(ctl, '/api/family')
    ctl.adapter.clearSession()
    expect(call.aborted).toBe(true)
    expect(ctl.adapter.getToken()).toBe('')
    call.resolve({ success: true, data: { id: 11, name: '旧家庭', members: [] } })
    await expectStale(pending)
    expect(ctl.adapter.getCacheSnapshot().family).toBeNull()
  })

  test('解除关联/确认关联：旧身份与称谓/人物请求全部过期，缓存清空，不残留旧观察者', async () => {
    const ctl = createControlledAdapter()
    await loginWith(ctl, 'tok-1', { id: 7, username: 'u', familyId: 11 })

    const id1 = ctl.adapter.getIdentity()
    lastCall(ctl, '/api/yingqin/identity').resolve({ success: true, data: { family: { id: 11 }, viewerPersonId: 1, link: { personId: 1, linkStatus: 'confirmed' } } })
    await id1
    expect(ctl.adapter.getCacheSnapshot().identity.viewerPersonId).toBe(1)

    const staleTerms = track(ctl.adapter.getKinshipTerms())
    const staleTermsCall = lastCall(ctl, '/api/yingqin/kinship/terms')
    const staleIdentity = track(ctl.adapter.getIdentity({ force: true }))
    const staleIdentityCall = lastCall(ctl, '/api/yingqin/identity')

    // 解除人物关联
    const unlinkP = track(ctl.adapter.unlinkPerson())
    lastCall(ctl, '/api/yingqin/person-links', 'DELETE').resolve({ success: true, data: { removed: true } })
    const unlinkResult = await unlinkP
    expect(unlinkResult.ok).toBe(true)
    expect(staleTermsCall.aborted).toBe(true)
    expect(staleIdentityCall.aborted).toBe(true)

    staleTermsCall.resolve({ success: true, data: { familyId: 11, viewerPersonId: 1, terms: [{ targetPersonId: 2, displayName: '父亲' }] } })
    staleIdentityCall.resolve({ success: true, data: { family: { id: 11 }, viewerPersonId: 1, link: { personId: 1, linkStatus: 'confirmed' } } })
    await expectStale(staleTerms)
    await expectStale(staleIdentity)

    let snap = ctl.adapter.getCacheSnapshot()
    expect(snap.termsKey).toBeNull()
    expect(snap.identity).toBeNull()
    expect(snap.persons).toBeNull()
    expect(snap.familyEpoch).toBe(1) // 登录后为 1，解除关联不改变家庭代次

    // 解除后新请求返回未关联状态
    const idAfter = ctl.adapter.getIdentity()
    lastCall(ctl, '/api/yingqin/identity').resolve({ success: true, data: { family: { id: 11 }, viewerPersonId: null, link: null } })
    expect((await idAfter).viewerPersonId).toBeNull()

    // 确认关联同理：旧人物列表在途请求过期
    const stalePersons = track(ctl.adapter.listFamilyPersons())
    const stalePersonsCall = lastCall(ctl, '/api/yingqin/persons')
    const confirmP = track(ctl.adapter.confirmPersonLink(2))
    lastCall(ctl, '/api/yingqin/person-links/confirm', 'POST').resolve({ success: true, data: { link: { personId: 2, linkStatus: 'confirmed' }, confirmed: true, created: true } })
    expect((await confirmP).ok).toBe(true)
    expect(stalePersonsCall.aborted).toBe(true)
    stalePersonsCall.resolve({ success: true, data: [{ id: 1, displayName: '旧缓存人物' }] })
    await expectStale(stalePersons)
    snap = ctl.adapter.getCacheSnapshot()
    expect(snap.persons).toBeNull()
    expect(snap.identity).toBeNull()
  })

  test('个人称呼修改：在途旧称谓响应过期，人物/家庭缓存不受影响，新称呼正常写入', async () => {
    const ctl = createControlledAdapter()
    await loginWith(ctl, 'tok-1', { id: 7, username: 'u', familyId: 11 })

    const famP = ctl.adapter.getCurrentFamily()
    lastCall(ctl, '/api/family').resolve({ success: true, data: { id: 11, name: '家庭11', members: [] } })
    await famP

    const oldTerms = track(ctl.adapter.getKinshipTerms())
    const oldTermsCall = lastCall(ctl, '/api/yingqin/kinship/terms')
    const oldTerm = track(ctl.adapter.getKinshipTerm(2))
    const oldTermCall = lastCall(ctl, '/api/yingqin/kinship/term')

    const putP = track(ctl.adapter.setPersonalAlias(2, '老爸'))
    const putCall = lastCall(ctl, '/api/yingqin/aliases/2', 'PUT')
    expect(putCall.body).toEqual({ alias: '老爸' })
    putCall.resolve({ success: true, data: { personId: 2, alias: '老爸' } })
    expect((await putP).ok).toBe(true)

    expect(oldTermsCall.aborted).toBe(true)
    expect(oldTermCall.aborted).toBe(true)
    oldTermsCall.resolve({ success: true, data: { familyId: 11, terms: [{ targetPersonId: 2, displayName: '父亲' }] } })
    oldTermCall.resolve({ success: true, data: { targetPersonId: 2, relationCode: 'father', displayName: '父亲', customAlias: null } })
    await expectStale(oldTerms)
    await expectStale(oldTerm)

    const snap = ctl.adapter.getCacheSnapshot()
    expect(snap.termsKey).toBeNull()
    expect(snap.family).toEqual({ id: 11, name: '家庭11', members: [] })

    const fresh = ctl.adapter.getKinshipTerm(2)
    lastCall(ctl, '/api/yingqin/kinship/term').resolve({ success: true, data: { targetPersonId: 2, relationCode: 'father', displayName: '老爸', customAlias: '老爸' } })
    expect((await fresh).displayName).toBe('老爸')
  })

  test('登录并发与退出竞态：旧登录响应不覆盖新会话，退出期间在途登录失效', async () => {
    const ctl = createControlledAdapter()

    const l1 = track(ctl.adapter.login({ username: 'a', password: '1' }))
    const c1 = lastCall(ctl, '/api/auth/login')
    const l2 = track(ctl.adapter.login({ username: 'b', password: '2' }))
    const c2 = lastCall(ctl, '/api/auth/login')
    expect(c1).not.toBe(c2)

    c2.resolve({ success: true, token: 'tok-new', user: { id: 8, username: 'b', familyId: 22 } })
    const r2 = await l2
    expect(r2.ok).toBe(true)
    expect(ctl.adapter.getToken()).toBe('tok-new')

    c1.resolve({ success: true, token: 'tok-old', user: { id: 7, username: 'a', familyId: 11 } })
    await expectStale(l1)
    expect(ctl.adapter.getToken()).toBe('tok-new')

    // 退出登录
    const logoutP = track(ctl.adapter.logout())
    lastCall(ctl, '/api/auth/logout', 'POST').resolve({ success: true, revoked: true })
    expect((await logoutP).ok).toBe(true)
    expect(ctl.adapter.getToken()).toBe('')

    // 退出期间发起的登录：返回后因 authAttempt 变化被丢弃
    const l3 = track(ctl.adapter.login({ username: 'c', password: '3' }))
    const c3 = lastCall(ctl, '/api/auth/login')
    await ctl.adapter.logout()
    c3.resolve({ success: true, token: 'tok-late', user: { id: 9, username: 'c', familyId: 33 } })
    await expectStale(l3)
    expect(ctl.adapter.getToken()).toBe('')
  })
})
