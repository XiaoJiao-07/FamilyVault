/**
 * W13 前端真实业务适配接口（独立模块，供 M13 页面接入使用；不修改现有 Mock store/data/页面）。
 *
 * 数据源隔离约定：
 * 1. 真实模式（source='real'）只通过本模块的 HTTP 适配器访问 /api/auth、/api/family、/api/yingqin；
 *    鉴权令牌仅写入独立 tokenStore（默认 sessionStorage 的 yingqin-real-auth-v1，或注入的内存/自定义存储），
 *    绝不读写体验模式的 localStorage 键 yingqin-m12-demo-v1。
 * 2. 体验模式（source='mock'）由调用方注入 mockAdapter（如现有 Pinia store 操作），
 *    本模块不会为其提供 fetch/网络访问，保证模拟数据不写入真实账户、真实数据不泄入体验模式。
 * 3. 家庭切换/归档恢复后立即清空全部家庭作用域缓存并递增 familyEpoch，调用方必须重新 bootstrap()；
 *    个人称呼/关联变更会使称谓与人物缓存失效，避免显示旧称谓。
 *
 * 服务端边界：观察者人物永远由服务端认证会话 + 当前家庭已确认人物关联解析，本适配器不传 viewerPersonId。
 */

export const DATA_SOURCE = Object.freeze({ MOCK: 'mock', REAL: 'real' })
export const EXPERIENCE_STORAGE_KEY = 'yingqin-m12-demo-v1'
export const REAL_TOKEN_STORAGE_KEY = 'yingqin-real-auth-v1'
export const DEFAULT_LOCALE = 'zh-CN'

export class RealApiError extends Error {
  constructor(message, { status = 0, reason = 'request-failed', code = 'request-failed', retryable = false, body = null } = {}) {
    super(message || '请求失败')
    this.name = 'RealApiError'
    this.status = status
    this.reason = reason
    this.code = code
    this.retryable = retryable === true
    this.body = body
  }
}

/** 内存令牌存储（默认/测试用；刷新页面即失效，不落任何浏览器持久存储） */
export function createMemoryTokenStore() {
  let token = ''
  return {
    get: () => token,
    set: (next) => { token = typeof next === 'string' ? next : '' },
    clear: () => { token = '' },
    kind: 'memory'
  }
}

/**
 * 浏览器令牌存储：默认使用 sessionStorage（与体验模式 localStorage 分离，关闭标签页即清除）。
 * 可通过参数注入其他 storage 实现，便于测试与后续安全策略调整。
 */
export function createWebTokenStore(storage = null, key = REAL_TOKEN_STORAGE_KEY) {
  if (key === EXPERIENCE_STORAGE_KEY) {
    throw new Error('真实模式令牌存储键不得与体验模式数据键相同')
  }
  let backing = storage
  if (!backing) {
    try {
      backing = typeof sessionStorage !== 'undefined' ? sessionStorage : null
    } catch {
      backing = null
    }
  }
  if (!backing) return createMemoryTokenStore()
  return {
    get: () => {
      try { return backing.getItem(key) || '' } catch { return '' }
    },
    set: (next) => {
      try {
        if (typeof next === 'string' && next) backing.setItem(key, next)
        else backing.removeItem(key)
      } catch { /* 存储不可用时保持内存态，不阻断请求 */ }
    },
    clear: () => {
      try { backing.removeItem(key) } catch { /* 忽略 */ }
    },
    kind: 'web',
    key
  }
}

function buildQuery(params) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

/**
 * 创建真实业务 HTTP 适配器。
 * @param {object} options
 * @param {string} [options.baseUrl] 后端地址前缀（默认同源 ''）
 * @param {Function} [options.fetchImpl] fetch 实现（测试可注入）
 * @param {{get:Function,set:Function,clear:Function}} [options.tokenStore]
 * @param {string} [options.locale] 默认称谓语言
 */
export function createRealApiAdapter({
  baseUrl = '',
  fetchImpl = null,
  tokenStore = null,
  locale = DEFAULT_LOCALE,
  onUnauthorized = null
} = {}) {
  const doFetch = fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null)
  if (typeof doFetch !== 'function') throw new Error('createRealApiAdapter requires a fetch implementation')
  const tokens = tokenStore || createMemoryTokenStore()
  const base = String(baseUrl || '').replace(/\/+$/, '')
  const defaultLocale = locale || DEFAULT_LOCALE

  const state = {
    familyEpoch: 0,
    identity: null,
    family: null,
    persons: null,
    relationships: null,
    terms: null, // { key, data }
    aliases: null
  }

  function resetFamilyScopedState({ bumpEpoch = false } = {}) {
    state.identity = null
    state.family = null
    state.persons = null
    state.relationships = null
    state.terms = null
    state.aliases = null
    if (bumpEpoch) state.familyEpoch += 1
  }

  function clearSession() {
    tokens.clear()
    resetFamilyScopedState({ bumpEpoch: true })
  }

  async function request(path, { method = 'GET', body, auth = true, query } = {}) {
    const url = `${base}${path}${buildQuery(query)}`
    const headers = { Accept: 'application/json' }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const token = tokens.get()
    if (auth && token) {
      headers.Authorization = `Bearer ${token}`
      headers['X-Auth-Token'] = token
    }
    let response
    try {
      response = await doFetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    } catch (error) {
      throw new RealApiError('网络连接失败，请检查网络后重试', {
        status: 0,
        reason: 'network-error',
        code: 'network-error',
        retryable: true
      })
    }
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (response.status === 401 && auth) {
      // 会话失效/撤销：清理本地令牌与家庭缓存，避免继续使用旧身份数据
      clearSession()
      if (typeof onUnauthorized === 'function') {
        try { onUnauthorized(payload) } catch { /* 回调异常不影响错误抛出 */ }
      }
      throw new RealApiError(payload?.message || '登录已失效，请重新登录', {
        status: 401,
        reason: payload?.reason || 'unauthorized',
        code: 'unauthorized',
        retryable: false,
        body: payload
      })
    }
    const ok = response.ok && payload && payload.success !== false
    if (!ok) {
      const reason = payload?.reason || (payload?.confirmationRequired ? 'confirmation-required' : `http-${response.status}`)
      throw new RealApiError(payload?.message || `请求失败（${response.status}）`, {
        status: response.status,
        reason,
        code: reason,
        retryable: payload?.retryable === true,
        body: payload
      })
    }
    return payload
  }

  function adoptAuthPayload(payload) {
    if (!payload?.token) {
      throw new RealApiError('登录响应缺少令牌', { status: 0, reason: 'invalid-auth-response', code: 'invalid-auth-response' })
    }
    tokens.set(payload.token)
    resetFamilyScopedState({ bumpEpoch: true })
    return {
      token: payload.token,
      user: payload.user || null,
      family: payload.family || null,
      familyId: payload.user?.familyId ?? payload.family?.id ?? null,
      familyRole: payload.user?.familyRole ?? null
    }
  }

  // -------------------------------------------------------------------------
  // 1) 登录认证 / 2) 注册 / 3) 当前用户信息
  // -------------------------------------------------------------------------
  async function login({ username, password }) {
    const payload = await request('/api/auth/login', {
      method: 'POST',
      auth: false,
      body: { username, password }
    })
    return adoptAuthPayload(payload)
  }

  async function register({ username, displayName, password, invitationCode }) {
    const payload = await request('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: { username, displayName, password, invitationCode }
    })
    const result = adoptAuthPayload(payload)
    if (payload.family) state.family = payload.family
    return result
  }

  async function logout() {
    let revoked = false
    try {
      if (tokens.get()) {
        const payload = await request('/api/auth/logout', { method: 'POST', auth: true })
        revoked = payload?.revoked === true
      }
    } catch {
      revoked = false
    } finally {
      clearSession()
    }
    return { revoked }
  }

  async function getCurrentUser() {
    const payload = await request('/api/auth/me')
    return payload.user || null
  }

  async function getIdentity({ force = false } = {}) {
    if (!force && state.identity) return state.identity
    const payload = await request('/api/yingqin/identity')
    state.identity = payload.data
    return state.identity
  }

  // -------------------------------------------------------------------------
  // 4) 当前家庭空间 / 5) 家庭成员列表 / 6) 家庭人物资料 / 7) 亲属关系读取
  // -------------------------------------------------------------------------
  async function getCurrentFamily({ force = false } = {}) {
    if (!force && state.family) return state.family
    const payload = await request('/api/family')
    state.family = payload.data || null
    return state.family
  }

  async function listFamilyMembers(options = {}) {
    const family = await getCurrentFamily(options)
    return Array.isArray(family?.members) ? family.members : []
  }

  async function listFamilyPersons({ force = false } = {}) {
    if (!force && state.persons) return state.persons
    const payload = await request('/api/yingqin/persons')
    state.persons = Array.isArray(payload.data) ? payload.data : []
    return state.persons
  }

  async function getFamilyPerson(personId) {
    const payload = await request(`/api/yingqin/persons/${encodeURIComponent(personId)}`)
    return payload.data
  }

  async function listRelationships({ force = false } = {}) {
    if (!force && state.relationships) return state.relationships
    const payload = await request('/api/yingqin/relationships')
    state.relationships = Array.isArray(payload.data) ? payload.data : []
    return state.relationships
  }

  // -------------------------------------------------------------------------
  // 8) 动态称谓获取
  // -------------------------------------------------------------------------
  async function getKinshipTerm(targetPersonId, options = {}) {
    const payload = await request('/api/yingqin/kinship/term', {
      query: {
        targetPersonId,
        locale: options.locale || defaultLocale
        // 观察者由服务端会话解析；客户端绝不传 viewerPersonId
      }
    })
    return payload.data
  }

  async function getKinshipTerms(options = {}) {
    const localeKey = options.locale || defaultLocale
    const cacheKey = `${state.familyEpoch}:${localeKey}`
    if (!options.force && state.terms && state.terms.key === cacheKey) {
      return state.terms.data
    }
    const payload = await request('/api/yingqin/kinship/terms', {
      query: { locale: localeKey }
    })
    state.terms = { key: cacheKey, data: payload.data }
    return payload.data
  }

  // 9) 个人称呼修改
  async function listPersonalAliases({ force = false } = {}) {
    if (!force && state.aliases) return state.aliases
    const payload = await request('/api/yingqin/aliases')
    state.aliases = Array.isArray(payload.data) ? payload.data : []
    return state.aliases
  }

  async function setPersonalAlias(personId, alias, options = {}) {
    const payload = await request(`/api/yingqin/aliases/${encodeURIComponent(personId)}`, {
      method: 'PUT',
      body: { alias, ...(options.locale ? { locale: options.locale } : {}) }
    })
    // 称呼变化只影响当前用户展示：失效称谓与称呼列表缓存，避免旧显示残留
    state.terms = null
    state.aliases = null
    return payload.data
  }

  async function removePersonalAlias(personId) {
    const payload = await request(`/api/yingqin/aliases/${encodeURIComponent(personId)}`, { method: 'DELETE' })
    state.terms = null
    state.aliases = null
    return payload.data
  }

  async function confirmPersonLink(personId) {
    const payload = await request('/api/yingqin/person-links/confirm', {
      method: 'POST',
      body: { personId }
    })
    // 观察者人物变化会改变所有称谓与身份摘要
    resetFamilyScopedState({ bumpEpoch: false })
    return payload.data
  }

  async function unlinkPerson() {
    const payload = await request('/api/yingqin/person-links', { method: 'DELETE' })
    resetFamilyScopedState({ bumpEpoch: false })
    return payload.data
  }

  // 10) 家庭切换 / 归档恢复后数据清理与刷新
  async function switchFamily({ code, confirmArchive = true } = {}) {
    const payload = await request('/api/family/join', {
      method: 'POST',
      body: { code, confirmArchive }
    })
    // 切换成功：旧家庭的人物/关系/称谓/称呼/身份缓存全部清空，绝不带到新家庭
    resetFamilyScopedState({ bumpEpoch: true })
    return {
      family: payload.data || null,
      role: payload.role || null,
      archivedFrom: payload.archivedFrom ?? null,
      ownerSuccessorId: payload.ownerSuccessorId ?? null
    }
  }

  async function restoreFamilyArchive(archiveId, { confirmArchive = true } = {}) {
    const payload = await request(`/api/family/archives/${encodeURIComponent(archiveId)}/restore`, {
      method: 'POST',
      body: { confirmArchive }
    })
    resetFamilyScopedState({ bumpEpoch: true })
    return {
      family: payload.data || null,
      role: payload.role || null,
      alreadyRestored: payload.alreadyRestored === true
    }
  }

  async function listFamilyArchives() {
    const payload = await request('/api/family/archives')
    return Array.isArray(payload.archives) ? payload.archives : []
  }

  /** 家庭上下文全量刷新（登录后 / 家庭切换后 / 页面重新进入真实模式时调用） */
  async function bootstrap(options = {}) {
    const locale = options.locale || defaultLocale
    const [identity, family, persons, relationships, terms, aliases] = await Promise.all([
      getIdentity({ force: true }),
      getCurrentFamily({ force: true }),
      listFamilyPersons({ force: true }),
      listRelationships({ force: true }),
      getKinshipTerms({ locale, force: true }),
      listPersonalAliases({ force: true })
    ])
    return {
      familyEpoch: state.familyEpoch,
      identity,
      family,
      members: Array.isArray(family?.members) ? family.members : [],
      persons,
      relationships,
      terms,
      aliases
    }
  }

  /** 只读调试/测试快照：不返回令牌明文 */
  function getCacheSnapshot() {
    return {
      familyEpoch: state.familyEpoch,
      hasToken: Boolean(tokens.get()),
      identity: state.identity,
      family: state.family,
      persons: state.persons,
      relationships: state.relationships,
      termsKey: state.terms?.key ?? null,
      aliases: state.aliases
    }
  }

  return {
    source: DATA_SOURCE.REAL,
    getToken: () => tokens.get(),
    isAuthenticated: () => Boolean(tokens.get()),
    clearSession,
    getCacheSnapshot,
    login,
    register,
    logout,
    getCurrentUser,
    getIdentity,
    getCurrentFamily,
    listFamilyMembers,
    listFamilyPersons,
    getFamilyPerson,
    listRelationships,
    getKinshipTerm,
    getKinshipTerms,
    listPersonalAliases,
    setPersonalAlias,
    removePersonalAlias,
    confirmPersonLink,
    unlinkPerson,
    switchFamily,
    restoreFamilyArchive,
    listFamilyArchives,
    bootstrap
  }
}

/**
 * 数据源隔离入口：
 * - source='mock'：只返回调用方注入的 mockAdapter（封装现有 Mock 数据/store 操作），本模块不创建任何网络客户端；
 * - source='real'：只返回真实 HTTP 适配器，不接受 mockAdapter；
 * - 其他值：直接抛错，避免静默混用两种数据源。
 */
export function createYingqinGateway({ source = DATA_SOURCE.MOCK, realOptions = null, mockAdapter = null } = {}) {
  if (source === DATA_SOURCE.MOCK) {
    if (!mockAdapter || typeof mockAdapter !== 'object') {
      throw new Error('体验模式需要注入 mockAdapter（由现有 Mock store/data 提供），真实适配器不会代替体验数据源')
    }
    return { source: DATA_SOURCE.MOCK, ...mockAdapter }
  }
  if (source === DATA_SOURCE.REAL) {
    return { source: DATA_SOURCE.REAL, ...createRealApiAdapter(realOptions || {}) }
  }
  throw new Error(`不支持的数据源模式：${String(source)}（仅支持 real / mock）`)
}
