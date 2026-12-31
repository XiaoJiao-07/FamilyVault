// W13 前端真实业务适配模块测试（独立模块，不触碰现有 Mock store/data/页面）。
import { describe, test, expect, vi, beforeEach } from 'vitest'
import {
  DATA_SOURCE,
  DEFAULT_LOCALE,
  EXPERIENCE_STORAGE_KEY,
  REAL_TOKEN_STORAGE_KEY,
  RealApiError,
  createMemoryTokenStore,
  createRealApiAdapter,
  createWebTokenStore,
  createYingqinGateway
} from '../src/services/realApi.js'

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  }
}

function makeAdapter(handler, options = {}) {
  const calls = []
  const fetchImpl = vi.fn(async (url, init = {}) => {
    const parsed = new URL(url, 'http://localhost')
    const call = {
      url,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams.entries()),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : undefined
    }
    calls.push(call)
    const result = await handler(call)
    if (result instanceof Error) throw result
    return jsonResponse(result.body, result.status ?? 200)
  })
  const adapter = createRealApiAdapter({
    baseUrl: 'http://localhost:3001',
    fetchImpl,
    tokenStore: options.tokenStore || createMemoryTokenStore(),
    locale: options.locale,
    onUnauthorized: options.onUnauthorized
  })
  return { adapter, calls, fetchImpl }
}

const AUTH_LOGIN = {
  success: true,
  token: 'jwt-token-1',
  user: { id: 7, username: 'w13user', displayName: '真实用户', role: 'member', familyId: 11, familyRole: 'owner' }
}

describe('W13 前端适配器：认证与真实业务读取', () => {
  test('登录/注册/当前用户：匿名接口不带令牌，登录后所有请求带 Bearer 与 X-Auth-Token', async () => {
    const { adapter, calls } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/auth/register') {
        return { body: { success: true, token: 'jwt-token-2', user: { id: 8, username: 'newuser', familyId: 12 }, family: { id: 12, name: '新家庭' } } }
      }
      if (call.path === '/api/auth/me') return { body: { success: true, user: { id: 7, username: 'w13user', familyId: 11 } } }
      return { status: 404, body: { success: false, message: 'not found' } }
    })

    const loginResult = await adapter.login({ username: 'w13user', password: 'secret-pass' })
    expect(loginResult.token).toBe('jwt-token-1')
    expect(loginResult.familyId).toBe(11)
    expect(adapter.isAuthenticated()).toBe(true)
    expect(adapter.getToken()).toBe('jwt-token-1')
    expect(calls[0].path).toBe('/api/auth/login')
    expect(calls[0].method).toBe('POST')
    expect(calls[0].body).toEqual({ username: 'w13user', password: 'secret-pass' })
    expect(calls[0].headers.Authorization).toBeUndefined()
    expect(calls[0].headers['X-Auth-Token']).toBeUndefined()

    const me = await adapter.getCurrentUser()
    expect(me.id).toBe(7)
    expect(calls[1].path).toBe('/api/auth/me')
    expect(calls[1].headers.Authorization).toBe('Bearer jwt-token-1')
    expect(calls[1].headers['X-Auth-Token']).toBe('jwt-token-1')

    // 重新注册会替换令牌并重置家庭缓存
    const reg = await adapter.register({ username: 'newuser', displayName: '新人', password: 'secret-pass', invitationCode: 'ABC123' })
    expect(reg.token).toBe('jwt-token-2')
    expect(reg.family).toEqual({ id: 12, name: '新家庭' })
    expect(adapter.getToken()).toBe('jwt-token-2')
    expect(calls[2].path).toBe('/api/auth/register')
    expect(calls[2].headers.Authorization).toBeUndefined()
    expect(calls[2].body).toEqual({ username: 'newuser', displayName: '新人', password: 'secret-pass', invitationCode: 'ABC123' })
  })

  test('当前家庭空间/家庭成员/人物资料/亲属关系读取路径与鉴权正确', async () => {
    const family = { id: 11, name: '真实家庭', inviteCode: 'CODE12', members: [{ userId: 7, role: 'owner', displayName: '真实用户' }] }
    const persons = [{ id: 1, displayName: '陈小军', gender: 'male', linkedAccounts: [] }]
    const { adapter, calls } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/family') return { body: { success: true, data: family } }
      if (call.path === '/api/yingqin/persons') return { body: { success: true, data: persons } }
      if (call.path === '/api/yingqin/persons/1') return { body: { success: true, data: { ...persons[0], relationships: [] } } }
      if (call.path === '/api/yingqin/relationships') return { body: { success: true, data: [{ id: 1, fromPersonId: 1, toPersonId: 2, relationType: 'parent' }] } }
      return { status: 404, body: { success: false } }
    })
    await adapter.login({ username: 'w13user', password: 'secret-pass' })

    const fam = await adapter.getCurrentFamily()
    expect(fam).toEqual(family)
    const members = await adapter.listFamilyMembers()
    expect(members).toEqual(family.members)
    // 第二次读取命中缓存，不重复请求
    await adapter.getCurrentFamily()
    expect(calls.filter(c => c.path === '/api/family').length).toBe(1)

    const list = await adapter.listFamilyPersons()
    expect(list).toEqual(persons)
    const person = await adapter.getFamilyPerson(1)
    expect(person.displayName).toBe('陈小军')
    const rels = await adapter.listRelationships()
    expect(rels[0].relationType).toBe('parent')
    for (const call of calls.slice(1)) {
      expect(call.headers.Authorization).toBe('Bearer jwt-token-1')
      expect(call.headers['X-Auth-Token']).toBe('jwt-token-1')
    }
  })

  test('动态称谓：locale 传参、不传 viewerPersonId、批量称谓带 familyEpoch 缓存', async () => {
    let alias = null
    const { adapter, calls } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/yingqin/kinship/term') {
        return {
          body: {
            success: true,
            data: {
              targetPersonId: Number(call.query.targetPersonId),
              relationCode: 'father',
              displayName: alias ? alias : (call.query.locale === 'en' ? 'Father' : '父亲'),
              customAlias: alias,
              resolutionStatus: 'resolved',
              locale: call.query.locale
            }
          }
        }
      }
      if (call.path === '/api/yingqin/kinship/terms') {
        return { body: { success: true, data: { familyId: 11, viewerPersonId: 1, terms: [{ targetPersonId: 2, displayName: alias || '父亲' }] } } }
      }
      if (call.path === '/api/yingqin/aliases/2' && call.method === 'PUT') {
        alias = call.body.alias
        return { body: { success: true, data: { personId: 2, alias: call.body.alias } } }
      }
      if (call.path === '/api/yingqin/aliases/2' && call.method === 'DELETE') {
        alias = null
        return { body: { success: true, data: { personId: 2, removed: true } } }
      }
      if (call.path === '/api/yingqin/aliases') return { body: { success: true, data: alias ? [{ personId: 2, alias }] : [] } }
      return { status: 404, body: { success: false } }
    })
    await adapter.login({ username: 'w13user', password: 'secret-pass' })

    const t1 = await adapter.getKinshipTerm(2)
    expect(t1.relationCode).toBe('father')
    expect(t1.displayName).toBe('父亲')
    const termCall = calls.find(c => c.path === '/api/yingqin/kinship/term')
    expect(termCall.query).toEqual({ targetPersonId: '2', locale: DEFAULT_LOCALE })
    expect(termCall.query.viewerPersonId).toBeUndefined()
    expect(termCall.url).not.toContain('viewerPersonId')

    const t2 = await adapter.getKinshipTerm(2, { locale: 'en' })
    expect(t2.displayName).toBe('Father')

    // 批量称谓默认语言 zh-CN：首次请求，第二次命中缓存
    const terms1 = await adapter.getKinshipTerms()
    expect(terms1.familyId).toBe(11)
    await adapter.getKinshipTerms()
    expect(calls.filter(c => c.path === '/api/yingqin/kinship/terms').length).toBe(1)
    // 切换语言：重新请求（不同缓存键）
    await adapter.getKinshipTerms({ locale: 'en' })
    expect(calls.filter(c => c.path === '/api/yingqin/kinship/terms').length).toBe(2)

    // 修改个人称呼后称谓缓存失效，重新拉取并反映新称呼
    const put = await adapter.setPersonalAlias(2, '老爸')
    expect(put.alias).toBe('老爸')
    const putCall = calls.find(c => c.path === '/api/yingqin/aliases/2')
    expect(putCall.method).toBe('PUT')
    expect(putCall.body).toEqual({ alias: '老爸' })
    const termsAfterAlias = await adapter.getKinshipTerms()
    expect(calls.filter(c => c.path === '/api/yingqin/kinship/terms').length).toBe(3)
    expect(termsAfterAlias.terms[0].displayName).toBe('老爸')
    expect((await adapter.getKinshipTerm(2)).displayName).toBe('老爸')

    // 删除个人称呼同样失效缓存
    const del = await adapter.removePersonalAlias(2)
    expect(del.removed).toBe(true)
    expect((await adapter.getKinshipTerm(2)).displayName).toBe('父亲')
  })

  test('logout 撤销会话并清理令牌与缓存；即使服务端失败也清理本地会话', async () => {
    const { adapter } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/auth/logout') return { body: { success: true, revoked: true } }
      return { status: 404, body: { success: false } }
    })
    await adapter.login({ username: 'w13user', password: 'secret-pass' })
    const out = await adapter.logout()
    expect(out.revoked).toBe(true)
    expect(adapter.isAuthenticated()).toBe(false)
    expect(adapter.getCacheSnapshot()).toMatchObject({ hasToken: false, identity: null, family: null, persons: null, termsKey: null })

    const failing = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/auth/logout') return { status: 503, body: { success: false, reason: 'persistence-failed', message: '保存失败', retryable: true } }
      return { status: 404, body: { success: false } }
    })
    await failing.adapter.login({ username: 'w13user', password: 'secret-pass' })
    const out2 = await failing.adapter.logout()
    expect(out2.revoked).toBe(false)
    expect(failing.adapter.isAuthenticated()).toBe(false)
  })
})

describe('W13 前端适配器：错误归一化与 401 会话失效', () => {
  test('401 登录失败/503 持久化失败/网络异常统一抛出 RealApiError', async () => {
    const { adapter: a401 } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { status: 401, body: { success: false, message: '用户名或密码错误' } }
      return { status: 404, body: { success: false } }
    })
    await expect(a401.login({ username: 'x', password: 'y' })).rejects.toMatchObject({
      name: 'RealApiError',
      status: 401,
      message: '用户名或密码错误',
      retryable: false
    })

    const { adapter: a503, calls } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path.includes('/api/yingqin/aliases/')) {
        return { status: 503, body: { success: false, reason: 'persistence-failed', message: '保存失败', retryable: true } }
      }
      return { status: 404, body: { success: false } }
    })
    await a503.login({ username: 'w13user', password: 'secret-pass' })
    const err = await a503.setPersonalAlias(2, '老爸').catch(e => e)
    expect(err).toBeInstanceOf(RealApiError)
    expect(err.status).toBe(503)
    expect(err.reason).toBe('persistence-failed')
    expect(err.code).toBe('persistence-failed')
    expect(err.retryable).toBe(true)
    expect(calls.length).toBe(2)

    const networkAdapter = makeAdapter(() => new Error('ECONNREFUSED')).adapter
    const netErr = await networkAdapter.login({ username: 'x', password: 'y' }).catch(e => e)
    expect(netErr).toBeInstanceOf(RealApiError)
    expect(netErr.code).toBe('network-error')
    expect(netErr.retryable).toBe(true)
  })

  test('已登录请求返回 401：清空令牌与家庭缓存并触发 onUnauthorized', async () => {
    const onUnauthorized = vi.fn()
    const { adapter } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/yingqin/identity') return { body: { success: true, data: { family: { id: 11 }, viewerPersonId: 1 } } }
      if (call.path === '/api/yingqin/persons') return { status: 401, body: { success: false, reason: 'session-revoked', message: '登录已失效' } }
      return { status: 404, body: { success: false } }
    }, { onUnauthorized })
    await adapter.login({ username: 'w13user', password: 'secret-pass' })
    await adapter.getIdentity()
    expect(adapter.getCacheSnapshot().identity).not.toBeNull()

    const err = await adapter.listFamilyPersons().catch(e => e)
    expect(err).toBeInstanceOf(RealApiError)
    expect(err.status).toBe(401)
    expect(adapter.isAuthenticated()).toBe(false)
    expect(adapter.getToken()).toBe('')
    expect(adapter.getCacheSnapshot()).toMatchObject({ hasToken: false, identity: null, persons: null })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })
})

describe('W13 前端适配器：家庭切换后的数据清理与刷新', () => {
  test('switchFamily 成功后清空旧家庭缓存并递增 familyEpoch；重新 bootstrap 得到新家庭数据', async () => {
    let currentFamily = 11
    const { adapter, calls } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/family/join') {
        currentFamily = 22
        return { body: { success: true, data: { id: 22, name: '新家庭', members: [{ userId: 7, role: 'member' }] }, role: 'member', archivedFrom: 11, ownerSuccessorId: null } }
      }
      if (call.path === '/api/family') return { body: { success: true, data: { id: currentFamily, name: currentFamily === 11 ? '旧家庭' : '新家庭', members: [{ userId: 7 }] } } }
      if (call.path === '/api/yingqin/identity') {
        return { body: { success: true, data: { family: { id: currentFamily }, viewerPersonId: currentFamily === 11 ? 1 : null, link: null, pendingLink: null } } }
      }
      if (call.path === '/api/yingqin/persons') return { body: { success: true, data: currentFamily === 11 ? [{ id: 1, displayName: '旧人物' }] : [{ id: 9, displayName: '新人物' }] } }
      if (call.path === '/api/yingqin/relationships') return { body: { success: true, data: currentFamily === 11 ? [{ id: 1 }] : [] } }
      if (call.path === '/api/yingqin/kinship/terms') {
        return {
          body: {
            success: true,
            data: {
              familyId: currentFamily,
              viewerPersonId: currentFamily === 11 ? 1 : null,
              terms: [{ targetPersonId: 1, displayName: currentFamily === 11 ? '父亲' : '旧人物', resolutionStatus: currentFamily === 11 ? 'resolved' : 'viewer_unlinked' }]
            }
          }
        }
      }
      if (call.path === '/api/yingqin/aliases') return { body: { success: true, data: currentFamily === 11 ? [{ personId: 2, alias: '老爸' }] : [] } }
      return { status: 404, body: { success: false } }
    })
    await adapter.login({ username: 'w13user', password: 'secret-pass' })
    const before = await adapter.bootstrap({ locale: 'zh-CN' })
    expect(before.identity.viewerPersonId).toBe(1)
    expect(before.persons).toEqual([{ id: 1, displayName: '旧人物' }])
    expect(before.terms.terms[0].displayName).toBe('父亲')
    expect(before.aliases).toEqual([{ personId: 2, alias: '老爸' }])
    const epochBefore = before.familyEpoch

    const switched = await adapter.switchFamily({ code: 'FAMILY22' })
    expect(switched.family.id).toBe(22)
    expect(switched.archivedFrom).toBe(11)
    const joinCall = calls.find(c => c.path === '/api/family/join')
    expect(joinCall.method).toBe('POST')
    expect(joinCall.body).toEqual({ code: 'FAMILY22', confirmArchive: true })

    // 切换后：旧家庭缓存必须全部清空，不能显示旧称谓/旧人物/旧称呼
    const snapshot = adapter.getCacheSnapshot()
    expect(snapshot.familyEpoch).toBe(epochBefore + 1)
    expect(snapshot.identity).toBeNull()
    expect(snapshot.family).toBeNull()
    expect(snapshot.persons).toBeNull()
    expect(snapshot.relationships).toBeNull()
    expect(snapshot.termsKey).toBeNull()
    expect(snapshot.aliases).toBeNull()

    // 下一次读取必须重新向服务端请求，而不是命中旧缓存
    const termsAfterSwitch = await adapter.getKinshipTerms()
    expect(termsAfterSwitch.familyId).toBe(22)
    expect(termsAfterSwitch.viewerPersonId).toBeNull()
    expect(termsAfterSwitch.terms[0].resolutionStatus).toBe('viewer_unlinked')
    expect(calls.filter(c => c.path === '/api/yingqin/kinship/terms').length).toBe(2)

    const after = await adapter.bootstrap({ locale: 'zh-CN' })
    expect(after.familyEpoch).toBe(epochBefore + 1)
    expect(after.family.id).toBe(22)
    expect(after.identity.family.id).toBe(22)
    expect(after.identity.viewerPersonId).toBeNull()
    expect(after.persons).toEqual([{ id: 9, displayName: '新人物' }])
    expect(after.aliases).toEqual([])
  })

  test('switchFamily 需要归档确认（409）时不清理缓存；恢复归档后清空并刷新', async () => {
    let familyId = 11
    const { adapter } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/family/join') {
        return { status: 409, body: { success: false, confirmationRequired: true, archivedFrom: 11, message: '请确认归档' } }
      }
      if (call.path.endsWith('/restore')) {
        familyId = 11
        return { body: { success: true, data: { id: 11, name: '旧家庭' }, role: 'owner', alreadyRestored: false } }
      }
      if (call.path === '/api/yingqin/identity') return { body: { success: true, data: { family: { id: familyId }, viewerPersonId: 1 } } }
      if (call.path === '/api/family') return { body: { success: true, data: { id: familyId, members: [] } } }
      if (call.path === '/api/yingqin/persons') return { body: { success: true, data: [{ id: 1 }] } }
      if (call.path === '/api/yingqin/relationships') return { body: { success: true, data: [] } }
      if (call.path === '/api/yingqin/kinship/terms') return { body: { success: true, data: { familyId, terms: [] } } }
      if (call.path === '/api/yingqin/aliases') return { body: { success: true, data: [] } }
      return { status: 404, body: { success: false } }
    })
    await adapter.login({ username: 'w13user', password: 'secret-pass' })
    await adapter.bootstrap()
    const epoch = adapter.getCacheSnapshot().familyEpoch

    const err = await adapter.switchFamily({ code: 'BAD', confirmArchive: false }).catch(e => e)
    expect(err).toBeInstanceOf(RealApiError)
    expect(err.status).toBe(409)
    expect(err.reason).toBe('confirmation-required')
    // 未切换成功：缓存与 epoch 不变
    expect(adapter.getCacheSnapshot().familyEpoch).toBe(epoch)
    expect(adapter.getCacheSnapshot().identity).not.toBeNull()

    const restored = await adapter.restoreFamilyArchive(3)
    expect(restored.alreadyRestored).toBe(false)
    expect(adapter.getCacheSnapshot().familyEpoch).toBe(epoch + 1)
    expect(adapter.getCacheSnapshot().identity).toBeNull()
    const ctx = await adapter.bootstrap()
    expect(ctx.familyEpoch).toBe(epoch + 1)
    expect(ctx.family.id).toBe(11)
  })
})

describe('W13 前端适配器：真实/体验数据源隔离', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  test('真实模式令牌只写独立 sessionStorage 键，绝不触碰体验模式 localStorage 键', async () => {
    const tokenStore = createWebTokenStore(sessionStorage)
    const { adapter } = makeAdapter((call) => {
      if (call.path === '/api/auth/login') return { body: AUTH_LOGIN }
      if (call.path === '/api/yingqin/persons') return { body: { success: true, data: [] } }
      return { status: 404, body: { success: false } }
    }, { tokenStore })
    await adapter.login({ username: 'w13user', password: 'secret-pass' })
    await adapter.listFamilyPersons()

    expect(sessionStorage.getItem(REAL_TOKEN_STORAGE_KEY)).toBe('jwt-token-1')
    expect(localStorage.length).toBe(0)
    expect(localStorage.getItem(EXPERIENCE_STORAGE_KEY)).toBeNull()

    // 退出后会话存储键也被清除
    await adapter.logout()
    expect(sessionStorage.getItem(REAL_TOKEN_STORAGE_KEY)).toBeNull()
    expect(localStorage.length).toBe(0)
  })

  test('禁止把真实令牌写入体验模式数据键', () => {
    expect(() => createWebTokenStore(sessionStorage, EXPERIENCE_STORAGE_KEY)).toThrow(/不得与体验模式数据键相同/)
  })

  test('体验模式只使用注入的 mockAdapter；真实模式只暴露 HTTP 适配器，不混用', async () => {
    const mockLogin = vi.fn(() => ({ mode: 'mock', loggedIn: true }))
    const neverCalledFetch = vi.fn(() => { throw new Error('mock 模式不应发起网络请求') })
    const mockGateway = createYingqinGateway({
      source: DATA_SOURCE.MOCK,
      mockAdapter: { login: mockLogin },
      realOptions: { fetchImpl: neverCalledFetch }
    })
    expect(mockGateway.source).toBe('mock')
    expect(mockGateway.login({ username: 'demo', password: 'x' })).toEqual({ mode: 'mock', loggedIn: true })
    expect(mockLogin).toHaveBeenCalledTimes(1)
    expect(neverCalledFetch).not.toHaveBeenCalled()
    expect(mockGateway.getKinshipTerm).toBeUndefined()

    const realGateway = createYingqinGateway({
      source: DATA_SOURCE.REAL,
      mockAdapter: { login: mockLogin },
      realOptions: { fetchImpl: vi.fn() }
    })
    expect(realGateway.source).toBe('real')
    expect(typeof realGateway.getKinshipTerm).toBe('function')
    expect(typeof realGateway.switchFamily).toBe('function')

    expect(() => createYingqinGateway({ source: 'hybrid' })).toThrow(/不支持的数据源模式/)
    expect(() => createYingqinGateway({ source: DATA_SOURCE.MOCK })).toThrow(/mockAdapter/)
  })
})

describe('W13.1 前端适配器：会话恢复 restoreSession', () => {
  test('无令牌不发起请求；有效令牌恢复用户；401 清理令牌与缓存并返回未认证', async () => {
    const tokenStore = createMemoryTokenStore()
    const calls = []
    let meResponse = { body: { success: true, user: { id: 7, username: 'w13user', familyId: 11 } } }
    const fetchImpl = vi.fn(async (url) => {
      calls.push(url)
      const payload = url.endsWith('/api/auth/me') ? meResponse : { status: 404, body: { success: false } }
      return jsonResponse(payload.body, payload.status ?? 200)
    })
    const adapter = createRealApiAdapter({ baseUrl: 'http://localhost:3001', fetchImpl, tokenStore })

    expect(await adapter.restoreSession()).toEqual({ authenticated: false, user: null })
    expect(calls.length).toBe(0)

    tokenStore.set('tok-restore')
    const restored = await adapter.restoreSession()
    expect(restored.authenticated).toBe(true)
    expect(restored.user).toEqual({ id: 7, username: 'w13user', familyId: 11 })
    expect(calls[0]).toBe('http://localhost:3001/api/auth/me')

    meResponse = { status: 401, body: { success: false, reason: 'session-revoked', message: '登录已失效' } }
    const expired = await adapter.restoreSession()
    expect(expired).toEqual({ authenticated: false, user: null })
    expect(adapter.getToken()).toBe('')
    expect(adapter.isAuthenticated()).toBe(false)
  })
})
