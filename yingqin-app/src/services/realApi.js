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
 * W13.1 异步作用域隔离（不仅清空缓存）：
 * - 每个家庭范围请求在**发起时**记录作用域快照（令牌 + 会话代次 sessionEpoch + 上下文代次 scopeEpoch +
 *   家庭代次 familyEpoch；称谓/称呼请求额外记录 aliasEpoch）。
 * - 登录/退出/401/重新登录、家庭切换/归档恢复、确认或解除人物关联、个人称呼变更、手动 clearSession
 *   都会递增对应代次，并主动取消（AbortController，若环境支持）该作用域内的在途请求。
 * - 响应返回后、写入任何缓存或触发 401 清理之前再次核对作用域；任何过期响应一律抛出
 *   RealApiError(code='stale-scope') 并被丢弃，绝不污染新会话/新家庭/新关联状态。
 * - 家庭切换/归档恢复请求本身只绑定会话作用域（不因旧家庭上下文失效而误取消），并通过 switchSeq
 *   保证快速连续切换时只有最后一次切换生效。
 *
 * 服务端边界：观察者人物永远由服务端认证会话 + 当前家庭已确认人物关联解析，本适配器不传 viewerPersonId。
 */

export const DATA_SOURCE = Object.freeze({ MOCK: 'mock', REAL: 'real' })
export const EXPERIENCE_STORAGE_KEY = 'yingqin-m12-demo-v1'
export const REAL_TOKEN_STORAGE_KEY = 'yingqin-real-auth-v1'
export const DEFAULT_LOCALE = 'zh-CN'
/** 过期作用域响应被丢弃时的统一错误码 */
export const STALE_SCOPE_ERROR_CODE = 'stale-scope'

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

/** 判断错误是否为「作用域已失效而被丢弃的过期响应」 */
export function isStaleScopeError(error) {
  return Boolean(
    error &&
    error.name === 'RealApiError' &&
    (error.code === STALE_SCOPE_ERROR_CODE || error.reason === STALE_SCOPE_ERROR_CODE)
  )
}

function staleScopeError(message = '请求所属的会话或家庭上下文已失效，过期响应已丢弃，请刷新后重试') {
  return new RealApiError(message, {
    status: 0,
    reason: STALE_SCOPE_ERROR_CODE,
    code: STALE_SCOPE_ERROR_CODE,
    retryable: true
  })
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
 * @param {Function} [options.onUnauthorized] 会话失效回调（仅当前作用域响应会触发）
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
    scopeEpoch: 0,
    sessionEpoch: 0,
    aliasEpoch: 0,
    authAttempt: 0,
    switchSeq: 0,
    identity: null,
    family: null,
    persons: null,
    relationships: null,
    terms: null, // { key, data }
    aliases: null
  }

  /** 在途请求登记表：{ controller, level: 'session'|'context', sessionScope, contextScope, aliasSensitive } */
  const inflight = new Set()

  function abortInflight(predicate = () => true) {
    for (const entry of Array.from(inflight)) {
      if (!predicate(entry)) continue
      inflight.delete(entry)
      try { entry.controller?.abort?.() } catch { /* 取消失败不影响作用域校验 */ }
    }
  }

  function captureSessionScope() {
    return { token: tokens.get(), sessionEpoch: state.sessionEpoch }
  }

  function captureContextScope() {
    return {
      token: tokens.get(),
      sessionEpoch: state.sessionEpoch,
      scopeEpoch: state.scopeEpoch,
      familyEpoch: state.familyEpoch,
      aliasEpoch: state.aliasEpoch
    }
  }

  function isSessionScopeCurrent(scope) {
    return Boolean(scope) && tokens.get() === scope.token && state.sessionEpoch === scope.sessionEpoch
  }

  function isContextScopeCurrent(scope, { aliasSensitive = false } = {}) {
    if (!isSessionScopeCurrent(scope)) return false
    if (state.scopeEpoch !== scope.scopeEpoch) return false
    if (state.familyEpoch !== scope.familyEpoch) return false
    if (aliasSensitive && state.aliasEpoch !== scope.aliasEpoch) return false
    return true
  }

  function assertContextScopeCurrent(scope, options) {
    if (!isContextScopeCurrent(scope, options)) throw staleScopeError()
  }

  function resetFamilyScopedState({ bumpEpoch = false } = {}) {
    // 先使所有旧上下文请求失效并取消，再清空缓存
    state.scopeEpoch += 1
    abortInflight(entry => entry.level === 'context')
    state.identity = null
    state.family = null
    state.persons = null
    state.relationships = null
    state.terms = null
    state.aliases = null
    if (bumpEpoch) state.familyEpoch += 1
  }

  /** 个人称呼变更：仅称谓/称呼相关在途请求失效，不清空身份/人物/关系缓存 */
  function invalidateAliasCaches() {
    state.aliasEpoch += 1
    abortInflight(entry => entry.level === 'context' && entry.aliasSensitive)
    state.terms = null
    state.aliases = null
  }

  function clearSession() {
    state.authAttempt += 1
    abortInflight()
    tokens.clear()
    state.sessionEpoch += 1
    resetFamilyScopedState({ bumpEpoch: true })
  }

  async function request(path, {
    method = 'GET',
    body,
    multipart,
    auth = true,
    query,
    level = 'context',
    aliasSensitive = false
  } = {}) {
    const sessionScope = captureSessionScope()
    const contextScope = level === 'context' ? captureContextScope() : null
    const validate = () => {
      if (!isSessionScopeCurrent(sessionScope)) return false
      if (level === 'context' && !isContextScopeCurrent(contextScope, { aliasSensitive })) return false
      return true
    }

    const url = `${base}${path}${buildQuery(query)}`
    const headers = { Accept: 'application/json' }
    if (body !== undefined && multipart !== undefined) throw new Error('JSON and multipart bodies are mutually exclusive')
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (auth && sessionScope.token) {
      headers.Authorization = `Bearer ${sessionScope.token}`
      headers['X-Auth-Token'] = sessionScope.token
    }

    let controller = null
    let entry = null
    if (typeof AbortController !== 'undefined') {
      controller = new AbortController()
      entry = { controller, level, aliasSensitive }
      inflight.add(entry)
    }
    let response
    try {
      response = await doFetch(url, {
        method,
        headers,
        body: multipart !== undefined ? multipart : body === undefined ? undefined : JSON.stringify(body),
        ...(controller ? { signal: controller.signal } : {})
      })
    } catch (error) {
      if (entry) inflight.delete(entry)
      // 作用域已失效导致的取消/失败：统一视为过期请求，不做网络错误提示
      if (error?.name === 'AbortError' || !validate()) throw staleScopeError()
      throw new RealApiError('网络连接失败，请检查网络后重试', {
        status: 0,
        reason: 'network-error',
        code: 'network-error',
        retryable: true
      })
    }
    if (entry) inflight.delete(entry)

    // 关键：响应到达后先核对作用域，过期响应直接丢弃（不清缓存、不触发 401 清理、不写任何状态）
    if (!validate()) throw staleScopeError()

    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    // 解析响应体期间作用域也可能已变化，再次核对
    if (!validate()) throw staleScopeError()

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
    abortInflight()
    tokens.set(payload.token)
    state.sessionEpoch += 1
    state.authAttempt += 1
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
    const attempt = ++state.authAttempt
    const payload = await request('/api/auth/login', {
      method: 'POST',
      auth: false,
      level: 'session',
      body: { username, password }
    })
    if (attempt !== state.authAttempt) throw staleScopeError('登录请求已被更新的登录/退出操作取代')
    return adoptAuthPayload(payload)
  }

  async function register({ username, displayName, password, invitationCode }) {
    const attempt = ++state.authAttempt
    const payload = await request('/api/auth/register', {
      method: 'POST',
      auth: false,
      level: 'session',
      body: { username, displayName, password, invitationCode }
    })
    if (attempt !== state.authAttempt) throw staleScopeError('注册请求已被更新的登录/退出操作取代')
    const result = adoptAuthPayload(payload)
    if (payload.family) state.family = payload.family
    return result
  }

  /** W14 首次使用自助注册（服务端显式开启时可用；默认不开放，不绕过邀请码守卫） */
  async function selfRegister({ username, displayName, password, familyName }) {
    const attempt = ++state.authAttempt
    const payload = await request('/api/yingqin/onboarding/register', {
      method: 'POST',
      auth: false,
      level: 'session',
      body: { username, displayName, password, familyName }
    })
    if (attempt !== state.authAttempt) throw staleScopeError('注册请求已被更新的登录/退出操作取代')
    const result = adoptAuthPayload(payload)
    if (payload.family) state.family = payload.family
    return result
  }

  async function logout() {
    let revoked = false
    const scope = captureSessionScope()
    try {
      if (tokens.get()) {
        const payload = await request('/api/auth/logout', { method: 'POST', auth: true, level: 'session' })
        revoked = payload?.revoked === true
      }
    } catch {
      revoked = false
    } finally {
      // 仅当仍是同一会话时清理，避免退出过程中新登录的会话被误清除
      if (tokens.get() === scope.token && state.sessionEpoch === scope.sessionEpoch) clearSession()
    }
    return { revoked }
  }

  async function getCurrentUser() {
    const scope = captureContextScope()
    const payload = await request('/api/auth/me', { level: 'context' })
    assertContextScopeCurrent(scope)
    return payload.user || null
  }

  /**
   * 会话恢复（页面刷新/重新进入真实模式时）：使用独立 tokenStore 中残留的令牌调用 /api/auth/me 校验；
   * 无令牌或 401 返回 { authenticated: false, user: null }（401 时已由 request 清理令牌与缓存）；
   * 作用域已失效（例如恢复期间发生登录/家庭切换）时抛出 stale-scope。
   */
  async function restoreSession() {
    if (!tokens.get()) return { authenticated: false, user: null }
    const scope = captureContextScope()
    try {
      const payload = await request('/api/auth/me')
      assertContextScopeCurrent(scope)
      return { authenticated: true, user: payload.user || null }
    } catch (error) {
      if (error instanceof RealApiError && error.status === 401) return { authenticated: false, user: null }
      throw error
    }
  }

  async function getIdentity({ force = false } = {}) {
    if (!force && state.identity) return state.identity
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/identity')
    assertContextScopeCurrent(scope)
    state.identity = payload.data
    return state.identity
  }

  // -------------------------------------------------------------------------
  // 4) 当前家庭空间 / 5) 家庭成员列表 / 6) 家庭人物资料 / 7) 亲属关系读取
  // -------------------------------------------------------------------------
  async function getCurrentFamily({ force = false } = {}) {
    if (!force && state.family) return state.family
    const scope = captureContextScope()
    const payload = await request('/api/family')
    assertContextScopeCurrent(scope)
    state.family = payload.data || null
    return state.family
  }

  async function listFamilyMembers(options = {}) {
    const scope = captureContextScope()
    const family = await getCurrentFamily(options)
    assertContextScopeCurrent(scope)
    return Array.isArray(family?.members) ? family.members : []
  }

  async function listFamilyPersons({ force = false } = {}) {
    if (!force && state.persons) return state.persons
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/persons')
    assertContextScopeCurrent(scope)
    state.persons = Array.isArray(payload.data) ? payload.data : []
    return state.persons
  }

  async function getFamilyPerson(personId) {
    const scope = captureContextScope()
    const payload = await request(`/api/yingqin/persons/${encodeURIComponent(personId)}`)
    assertContextScopeCurrent(scope)
    return payload.data
  }

  async function listRelationships({ force = false } = {}) {
    if (!force && state.relationships) return state.relationships
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/relationships')
    assertContextScopeCurrent(scope)
    state.relationships = Array.isArray(payload.data) ? payload.data : []
    return state.relationships
  }

  // -------------------------------------------------------------------------
  // 8) 动态称谓获取
  // -------------------------------------------------------------------------
  async function getKinshipTerm(targetPersonId, options = {}) {
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/kinship/term', {
      query: {
        targetPersonId,
        locale: options.locale || defaultLocale
        // 观察者由服务端会话解析；客户端绝不传 viewerPersonId
      },
      aliasSensitive: true
    })
    assertContextScopeCurrent(scope, { aliasSensitive: true })
    return payload.data
  }

  async function getKinshipTerms(options = {}) {
    const scope = captureContextScope()
    const localeKey = options.locale || defaultLocale
    const cacheKey = `${state.familyEpoch}:${localeKey}`
    if (!options.force && state.terms && state.terms.key === cacheKey) {
      return state.terms.data
    }
    const payload = await request('/api/yingqin/kinship/terms', {
      query: { locale: localeKey },
      aliasSensitive: true
    })
    assertContextScopeCurrent(scope, { aliasSensitive: true })
    state.terms = { key: cacheKey, data: payload.data }
    return payload.data
  }

  // 9) 个人称呼修改
  async function listPersonalAliases({ force = false } = {}) {
    const scope = captureContextScope()
    if (!force && state.aliases) return state.aliases
    const payload = await request('/api/yingqin/aliases', { aliasSensitive: true })
    assertContextScopeCurrent(scope, { aliasSensitive: true })
    state.aliases = Array.isArray(payload.data) ? payload.data : []
    return state.aliases
  }

  async function setPersonalAlias(personId, alias, options = {}) {
    const scope = captureContextScope()
    const payload = await request(`/api/yingqin/aliases/${encodeURIComponent(personId)}`, {
      method: 'PUT',
      body: { alias, ...(options.locale ? { locale: options.locale } : {}) }
    })
    assertContextScopeCurrent(scope)
    // 称呼变化只影响当前用户展示：失效称谓与称呼列表缓存，并让在途的旧称谓/称呼响应失效
    invalidateAliasCaches()
    return payload.data
  }

  async function removePersonalAlias(personId) {
    const scope = captureContextScope()
    const payload = await request(`/api/yingqin/aliases/${encodeURIComponent(personId)}`, { method: 'DELETE' })
    assertContextScopeCurrent(scope)
    invalidateAliasCaches()
    return payload.data
  }

  async function confirmPersonLink(personId) {
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/person-links/confirm', {
      method: 'POST',
      body: { personId }
    })
    assertContextScopeCurrent(scope)
    // 观察者人物变化会改变所有称谓与身份摘要：旧上下文请求全部失效
    resetFamilyScopedState({ bumpEpoch: false })
    return payload.data
  }

  async function unlinkPerson() {
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/person-links', { method: 'DELETE' })
    assertContextScopeCurrent(scope)
    resetFamilyScopedState({ bumpEpoch: false })
    return payload.data
  }

  // 10) 家庭切换 / 归档恢复后数据清理与刷新
  async function switchFamily({ code, confirmArchive = true } = {}) {
    const sessionScope = captureSessionScope()
    const seq = ++state.switchSeq
    const payload = await request('/api/family/join', {
      method: 'POST',
      level: 'session',
      body: { code, confirmArchive }
    })
    if (seq !== state.switchSeq || !isSessionScopeCurrent(sessionScope)) {
      throw staleScopeError('家庭切换已被更新的切换/恢复或会话变化取代，本次结果已丢弃')
    }
    // 切换成功：旧家庭的人物/关系/称谓/称呼/身份缓存全部清空且旧在途请求失效，绝不带到新家庭
    resetFamilyScopedState({ bumpEpoch: true })
    return {
      family: payload.data || null,
      role: payload.role || null,
      archivedFrom: payload.archivedFrom ?? null,
      ownerSuccessorId: payload.ownerSuccessorId ?? null
    }
  }

  async function restoreFamilyArchive(archiveId, { confirmArchive = true } = {}) {
    const sessionScope = captureSessionScope()
    const seq = ++state.switchSeq
    const payload = await request(`/api/family/archives/${encodeURIComponent(archiveId)}/restore`, {
      method: 'POST',
      level: 'session',
      body: { confirmArchive }
    })
    if (seq !== state.switchSeq || !isSessionScopeCurrent(sessionScope)) {
      throw staleScopeError('归档恢复已被更新的切换/恢复或会话变化取代，本次结果已丢弃')
    }
    resetFamilyScopedState({ bumpEpoch: true })
    return {
      family: payload.data || null,
      role: payload.role || null,
      alreadyRestored: payload.alreadyRestored === true
    }
  }

  async function listFamilyArchives() {
    const scope = captureContextScope()
    const payload = await request('/api/family/archives')
    assertContextScopeCurrent(scope)
    return Array.isArray(payload.archives) ? payload.archives : []
  }

  /** W14：完善个人昵称（仅当前账号，不改变家庭角色与权限） */
  async function updateProfile({ displayName }) {
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/profile', {
      method: 'PUT',
      body: { displayName }
    })
    assertContextScopeCurrent(scope)
    return payload.data
  }

  /** W14：创建新家庭（显式确认后归档旧家庭身份，旧数据完整保留） */
  async function createFamily({ name, confirmArchive = false } = {}) {
    const sessionScope = captureSessionScope()
    const seq = ++state.switchSeq
    const payload = await request('/api/yingqin/families', {
      method: 'POST',
      level: 'session',
      body: { name, confirmArchive }
    })
    if (seq !== state.switchSeq || !isSessionScopeCurrent(sessionScope)) {
      throw staleScopeError('创建家庭已被更新的切换/恢复或会话变化取代，本次结果已丢弃')
    }
    resetFamilyScopedState({ bumpEpoch: true })
    return payload.data
  }

  /** W14：新增家庭人物（绝不自动绑定任何账户） */
  async function createPerson(data) {
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/persons', { method: 'POST', body: data })
    assertContextScopeCurrent(scope)
    resetFamilyScopedState({ bumpEpoch: false })
    return payload.data
  }

  /** W14：编辑家庭人物资料 */
  async function updatePerson(personId, data) {
    const scope = captureContextScope()
    const payload = await request(`/api/yingqin/persons/${encodeURIComponent(personId)}`, {
      method: 'PUT',
      body: data
    })
    assertContextScopeCurrent(scope)
    resetFamilyScopedState({ bumpEpoch: false })
    return payload.data
  }

  /** W14：建立亲属关系（from 是 to 的父母；spouse/sibling 对称） */
  async function createRelationship(data) {
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/relationships', { method: 'POST', body: data })
    assertContextScopeCurrent(scope)
    resetFamilyScopedState({ bumpEpoch: false })
    return payload.data
  }

  /** W14：解除亲属关系（不删除人物资料） */
  async function deleteRelationship(data) {
    const scope = captureContextScope()
    const payload = await request('/api/yingqin/relationships', { method: 'DELETE', body: data })
    assertContextScopeCurrent(scope)
    resetFamilyScopedState({ bumpEpoch: false })
    return payload.data
  }

  /** 家庭上下文全量刷新（登录后 / 家庭切换后 / 页面重新进入真实模式时调用） */
  async function bootstrap(options = {}) {
    const scope = captureContextScope()
    const locale = options.locale || defaultLocale
    const [identity, family, persons, relationships, terms, aliases] = await Promise.all([
      getIdentity({ force: true }),
      getCurrentFamily({ force: true }),
      listFamilyPersons({ force: true }),
      listRelationships({ force: true }),
      getKinshipTerms({ locale, force: true }),
      listPersonalAliases({ force: true })
    ])
    // 任一子请求若在途中失效会抛 stale-scope；此处再兜底核对一次，确保整体结果属于同一作用域
    assertContextScopeCurrent(scope)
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

  // W15: shared albums reuse R49/R51 server contracts and the same request epochs.
  // The client supplies expectedFamilyId only as a consistency guard.
  function expectedAlbumFamily(familyId) {
    const id = Number(familyId)
    if (!Number.isSafeInteger(id) || id <= 0 || !tokens.get() ||
        Number(state.identity?.family?.id) !== id) throw staleScopeError('家庭身份尚未确认或已经切换')
    return id
  }

  function assertAlbumFamily(data, expectedFamilyId) {
    if (!data || Number(data.familyId) !== expectedFamilyId) throw staleScopeError('相册响应不属于当前家庭')
    return data
  }

  async function listSharedAlbums(familyId, { page = 1, pageSize = 100 } = {}) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const payload = await request('/api/albums', { query: { expectedFamilyId, page, pageSize } })
    assertAlbumFamily(payload, expectedFamilyId)
    if (!Array.isArray(payload.data)) throw new RealApiError('相册列表响应格式无效')
    return { items: payload.data.map(a => assertAlbumFamily(a, expectedFamilyId)), pagination: payload.pagination }
  }

  async function listSharedPhotos(familyId, { page = 1, pageSize = 100, favoriteOnly = false } = {}) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const payload = await request('/api/albums/photos', { query: { expectedFamilyId, page, pageSize, sort: 'added_desc', ...(favoriteOnly ? {favoriteOnly: '1'} : {}) } })
    assertAlbumFamily(payload, expectedFamilyId)
    if (!Array.isArray(payload.data)) throw new RealApiError('照片列表响应格式无效')
    return { items: payload.data.map(p => assertAlbumFamily(p, expectedFamilyId)), pagination: payload.pagination }
  }

  async function setSharedPhotoFavorite(familyId, mediaId, favorite) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const id = positiveAlbumId(mediaId)
    if(typeof favorite !== 'boolean') throw new RealApiError('收藏状态无效',{status:400})
    const payload = await request('/api/albums/photos/'+id+'/favorite',{method:'PUT',body:{expectedFamilyId,favorite}})
    const data = assertAlbumFamily(payload.data,expectedFamilyId)
    if(Number(data.mediaId)!==id || data.favorite!==favorite) throw staleScopeError('收藏响应不一致')
    return data
  }

  function validateHomeCover(data,familyId) {
    assertAlbumFamily(data,familyId)
    if(!(data.version===null||typeof data.version==='string')||!Number.isInteger(data.position)||data.position<0||data.position>100||
      !(data.cover===null||(Number.isSafeInteger(data.cover?.mediaId)&&data.cover.mediaId>0&&typeof data.cover.url==='string')))throw new RealApiError('首页封面响应无效',{status:409})
    return data
  }
  async function getFamilyHomeCover(familyId) {
    const expectedFamilyId=expectedAlbumFamily(familyId)
    const payload=await request('/api/albums/home-cover',{query:{expectedFamilyId}})
    return validateHomeCover(payload.data,expectedFamilyId)
  }
  async function setFamilyHomeCover(familyId,{mediaId,position,baseVersion}) {
    const expectedFamilyId=expectedAlbumFamily(familyId)
    const payload=await request('/api/albums/home-cover',{method:'PUT',body:{expectedFamilyId,mediaId:mediaId===null?null:positiveAlbumId(mediaId),position,baseVersion}})
    return validateHomeCover(payload.data,expectedFamilyId)
  }

  async function createSharedAlbum(familyId, { name, description = '' }) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const payload = await request('/api/albums', { method: 'POST', body: { name, description, expectedFamilyId } })
    return assertAlbumFamily(payload.data, expectedFamilyId)
  }

  async function updateSharedAlbum(familyId, albumId, { name, description, baseVersion }) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const id = positiveAlbumId(albumId)
    const payload = await request('/api/albums/' + id, { method: 'PATCH', body: { name, description, baseVersion, expectedFamilyId } })
    return assertAlbumFamily(payload.data, expectedFamilyId)
  }

  function positiveAlbumId(value) {
    const id = Number(value)
    if (!Number.isSafeInteger(id) || id <= 0) throw new RealApiError('相册或媒体标识无效', { status: 400 })
    return id
  }

  async function uploadSharedImage(familyId, file) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    if (!file || typeof file.name !== 'string' || !file.type?.startsWith('image/')) {
      throw new RealApiError('共享相册目前仅支持图片文件', { status: 400 })
    }
    const multipart = new FormData()
    multipart.append('image', file, file.name)
    const payload = await request('/api/upload/image', { method: 'POST', query: { expectedFamilyId }, multipart })
    return assertAlbumFamily(payload.data, expectedFamilyId)
  }

  async function saveInterviewAudio(familyId,file,recordingId,{consent=false,expectedAccountId=state.identity?.account?.id}={}) {
    const expectedFamilyId=expectedAlbumFamily(familyId)
    expectedAccountId=Number(expectedAccountId)
    if(!Number.isSafeInteger(expectedAccountId)||expectedAccountId<=0||Number(state.identity?.account?.id)!==expectedAccountId)throw staleScopeError('录音账号已切换')
    if(!consent||typeof recordingId!=='string'||! /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(recordingId)||
       !file||!file.type?.startsWith('audio/')||file.size<=0||file.size>10*1024*1024)
      throw new RealApiError('请确认家庭共享授权及有效录音',{status:400})
    const multipart=new FormData()
    multipart.append('audio',file,file.name)
    const payload=await request('/api/upload/interview-audio',{method:'POST',query:{expectedFamilyId,expectedAccountId,recordingId,consent:'family-share-v1'},multipart})
    const data=assertAlbumFamily(payload.data,expectedFamilyId)
    if(data.recordingId!==recordingId||data.kind!=='audio'||data.size!==file.size||data.transcriptionStatus!=='not-requested'||
       !Number.isSafeInteger(data.id)||typeof data.url!=='string')throw new RealApiError('原声保存结果未确认，请重试同一录音',{status:409})
    return data
  }

  async function transcribeInterviewAudio(familyId,mediaId,recordingId,{consent=false,expectedAccountId=state.identity?.account?.id}={}) {
    const scope=expectedInterviewScope(familyId,expectedAccountId)
    const id=positiveAlbumId(mediaId)
    if(!consent||typeof recordingId!=='string'||! /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(recordingId))
      throw new RealApiError('需要单独的语音识别授权及录音编号',{status:400})
    const payload=await request('/api/upload/interview-audio/'+recordingId+'/transcribe',{method:'POST',body:{...scope,mediaId:id,consent:'interview-asr-v1'}})
    const data=assertAlbumFamily(payload.data,scope.expectedFamilyId)
    if(data.accountId!==scope.expectedAccountId||data.recordingId!==recordingId||Number(data.mediaId)!==id||data.provider!=='whisper'||typeof data.text!=='string'||
      data.text.length>10000||data.status!==(data.text.trim()?'candidate':'empty'))
      throw new RealApiError('语音识别响应无效',{status:502})
    return data
  }

  async function listInterviewAudio(familyId,{page=1,recordingId}={}) {
    const expectedFamilyId=expectedAlbumFamily(familyId)
    const payload=await request('/api/upload/interview-audio',{query:{expectedFamilyId,page,recordingId}})
    assertAlbumFamily(payload,expectedFamilyId)
    if(!Array.isArray(payload.data))throw new RealApiError('原声列表格式无效')
    return {items:payload.data.map(item=>assertAlbumFamily(item,expectedFamilyId)),pagination:payload.pagination}
  }

  function expectedInterviewScope(familyId,accountId=state.identity?.account?.id){
    const expectedFamilyId=expectedAlbumFamily(familyId)
    const expectedAccountId=Number(accountId)
    if(!Number.isSafeInteger(expectedAccountId)||expectedAccountId<=0||Number(state.identity?.account?.id)!==expectedAccountId)throw staleScopeError('采访账号已切换')
    return {expectedFamilyId,expectedAccountId}
  }
  async function generateStoryDraft(familyId,{text,consent=false,expectedAccountId=state.identity?.account?.id}={}){
    const scope=expectedInterviewScope(familyId,expectedAccountId)
    if(consent!==true)throw new RealApiError('需要单独授权整理正文',{status:400})
    const payload=await request('/api/yingqin/interviews/story-draft',{method:'POST',body:{...scope,text,consent:'interview-story-v1'}})
    const data=assertAlbumFamily(payload.data,scope.expectedFamilyId)
    if(data.accountId!==scope.expectedAccountId||data.status!=='generated'||!['doubao','qwen'].includes(data.provider)||typeof data.text!=='string'||!data.text.trim()||data.text.length>4000)throw new RealApiError('AI 整理响应无效',{status:502})
    return data
  }
  async function generateInterviewFollowup(familyId,{topic,turns,consent=false,expectedAccountId=state.identity?.account?.id}={}){
    const scope=expectedInterviewScope(familyId,expectedAccountId)
    if(consent!==true)throw new RealApiError('需要单独授权 AI 处理采访文字',{status:400})
    const payload=await request('/api/yingqin/interviews/followup',{method:'POST',body:{...scope,topic,turns,consent:'interview-followup-v1'}})
    const data=assertAlbumFamily(payload.data,scope.expectedFamilyId)
    if(data.accountId!==scope.expectedAccountId||data.status!=='generated'||!['doubao','qwen'].includes(data.provider)||typeof data.text!=='string'||!data.text.trim()||data.text.length>120||/[\r\n]/.test(data.text)||(data.text.match(/[?？]/g)||[]).length!==1||!/[?？]$/.test(data.text))throw new RealApiError('AI 追问响应无效',{status:502})
    return data
  }
  async function publishInterview(familyId,record,{expectedAccountId=state.identity?.account?.id}={}){
    const scope=expectedInterviewScope(familyId,expectedAccountId)
    const payload=await request('/api/yingqin/interviews',{method:'POST',body:{...record,...scope}})
    const data=assertAlbumFamily(payload.data,scope.expectedFamilyId)
    if(data.recordId!==record.recordId||Number(data.authorId)!==scope.expectedAccountId)throw staleScopeError('采访发布响应归属无效')
    return {record:data,replayed:payload.replayed===true}
  }
  async function listPublishedInterviews(familyId,{page=1,pageSize=20,expectedAccountId=state.identity?.account?.id}={}){
    const scope=expectedInterviewScope(familyId,expectedAccountId)
    const payload=await request('/api/yingqin/interviews',{query:{...scope,page,pageSize}})
    assertAlbumFamily(payload,scope.expectedFamilyId)
    if(!Array.isArray(payload.data))throw new RealApiError('采访记录列表响应无效')
    return {items:payload.data.map(item=>assertAlbumFamily(item,scope.expectedFamilyId)),pagination:payload.pagination}
  }
  async function getPublishedInterview(familyId,recordId,{expectedAccountId=state.identity?.account?.id}={}){
    const scope=expectedInterviewScope(familyId,expectedAccountId)
    const payload=await request('/api/yingqin/interviews/'+encodeURIComponent(recordId),{query:scope})
    const data=assertAlbumFamily(payload.data,scope.expectedFamilyId)
    if(data.recordId!==recordId)throw staleScopeError('采访详情响应无效')
    return data
  }

  // W22B: the server verifies all bytes; an HTTP error cannot become success.
  async function backupFamilyMedia(familyId, { expectedAccountId = state.identity?.account?.id } = {}) {
    const scope = expectedInterviewScope(familyId, expectedAccountId)
    const payload = await request('/api/upload/family-media-backup', {
      method: 'POST', body: { ...scope, confirmation: 'server-media-backup-v1' }
    })
    const data = assertAlbumFamily(payload.data, scope.expectedFamilyId)
    if (Number(data.accountId) !== scope.expectedAccountId) throw staleScopeError('备份响应账号不一致')
    const summary = data.summary
    const fields = ['total', 'backedUp', 'alreadyPresent', 'verified', 'failed']
    if (!summary || !fields.every(key => Number.isSafeInteger(summary[key]) && summary[key] >= 0) ||
        summary.failed !== 0 || summary.verified !== summary.total ||
        summary.backedUp + summary.alreadyPresent !== summary.total ||
        typeof data.checkedAt !== 'string' || !Number.isFinite(Date.parse(data.checkedAt)))
      throw new RealApiError('未收到完整备份成功凭据', { status: 502, reason: 'invalid-backup-response' })
    return { checkedAt: data.checkedAt, ...Object.fromEntries(fields.map(key => [key, summary[key]])) }
  }

  // Sign only the requested persisted reference; the server enforces family membership.
  async function signInterviewMedia(familyId,filename,{expectedAccountId=state.identity?.account?.id}={}){
    expectedInterviewScope(familyId,expectedAccountId)
    if(typeof filename!=='string'||!/^[A-Za-z0-9_.-]+$/.test(filename)||filename.includes('..'))throw new RealApiError('媒体引用无效')
    const payload=await request('/api/upload/sign',{query:{names:filename}})
    const url=Object.hasOwn(payload.urls||{},filename)?payload.urls[filename]:''
    if(typeof url!=='string'||!url.startsWith('/api/upload/'))throw new RealApiError('原声或照片不可用，请检查家庭权限或文件是否仍存在')
    return url
  }

  async function recoverSharedImage(familyId, file) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const scope = captureContextScope()
    if (!file || typeof file.name !== 'string' || !file.type?.startsWith('image/') ||
        !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 100 * 1024 * 1024) {
      throw new RealApiError('请选择有效图片（不超过100MB）',{status:400})
    }
    if (!globalThis.crypto?.subtle) throw new RealApiError('找回原图需要 HTTPS 或本机安全环境',{status:400})
    const digest = await globalThis.crypto.subtle.digest('SHA-256',await file.arrayBuffer())
    assertContextScopeCurrent(scope)
    const sha256 = Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join('')
    const payload = await request('/api/upload/recover-image',{method:'POST',body:{
      expectedFamilyId,sha256,size:file.size,originalName:file.name.slice(0,200)
    }})
    const data = assertAlbumFamily(payload.data,expectedFamilyId)
    if (data.sha256 !== sha256 || Number(data.size) !== file.size) throw new RealApiError('原图校验结果不一致',{status:409})
    return data
  }

  async function attachSharedImage(familyId, albumId, mediaId) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const id = positiveAlbumId(albumId), mid = positiveAlbumId(mediaId)
    try {
      const payload = await request('/api/albums/' + id + '/photos', { method: 'POST', body: { mediaId: mid, expectedFamilyId } })
      const item = assertAlbumFamily(payload.data, expectedFamilyId)
      if (Number(item.albumId) !== id || Number(item.mediaId) !== mid) throw staleScopeError('照片关联响应不一致')
      return item
    } catch (error) {
      // The original attach may have committed before its response was lost.
      // Only the exact duplicate of the requested association is safe to treat as success.
      if (error?.status === 409 && error.reason === 'album-item-duplicate' &&
          Number(error.body?.albumId) === id && Number(error.body?.mediaId) === mid) return { duplicate: true, familyId: expectedFamilyId, albumId: id, mediaId: mid }
      throw error
    }
  }

  async function setSharedAlbumCover(familyId, albumId, mediaId, baseVersion) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const id = positiveAlbumId(albumId)
    const payload = await request('/api/albums/' + id + '/cover', { method: 'PATCH', body: { mediaId: positiveAlbumId(mediaId), baseVersion, expectedFamilyId } })
    return assertAlbumFamily(payload.data, expectedFamilyId)
  }

  async function deleteSharedAlbum(familyId, albumId, baseVersion) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const id = positiveAlbumId(albumId)
    const payload = await request('/api/albums/' + id, { method: 'DELETE', body: { expectedFamilyId, baseVersion } })
    return assertAlbumFamily(payload.data, expectedFamilyId)
  }

  async function removeSharedPhoto(familyId, albumId, itemId, baseVersion) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const id = positiveAlbumId(albumId), item = positiveAlbumId(itemId)
    const payload = await request('/api/albums/' + id + '/photos/' + item, { method: 'DELETE', body: { expectedFamilyId, baseVersion } })
    const data = assertAlbumFamily(payload.data, expectedFamilyId)
    if (Number(data.albumId) !== id || Number(data.id) !== item) throw staleScopeError('移除响应不一致')
    return data
  }

  async function listSharedTrash(familyId, {page = 1, pageSize = 100} = {}) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const payload = await request('/api/albums/trash', {query:{expectedFamilyId,page,pageSize}})
    assertAlbumFamily(payload, expectedFamilyId)
    if (!Array.isArray(payload.data?.albums) || !Array.isArray(payload.data?.items)) throw new RealApiError('回收站响应格式无效')
    return {albums:payload.data.albums.map(a=>assertAlbumFamily(a,expectedFamilyId)),items:payload.data.items.map(p=>assertAlbumFamily(p,expectedFamilyId)),pagination:payload.pagination}
  }

  async function restoreSharedTrash(familyId, albumId, itemId = null) {
    const expectedFamilyId = expectedAlbumFamily(familyId)
    const id = positiveAlbumId(albumId)
    const path = '/api/albums/' + id + (itemId == null ? '' : '/photos/' + positiveAlbumId(itemId)) + '/restore'
    const payload = await request(path, {method:'POST',body:{expectedFamilyId}})
    return assertAlbumFamily(payload.data, expectedFamilyId)
  }

  /** 只读调试/测试快照：不返回令牌明文 */
  function getCacheSnapshot() {
    return {
      familyEpoch: state.familyEpoch,
      scopeEpoch: state.scopeEpoch,
      sessionEpoch: state.sessionEpoch,
      aliasEpoch: state.aliasEpoch,
      inflightCount: inflight.size,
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
    selfRegister,
    logout,
    updateProfile,
    createFamily,
    createPerson,
    updatePerson,
    createRelationship,
    deleteRelationship,
    getCurrentUser,
    restoreSession,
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
    listSharedAlbums,
    listSharedPhotos,
    setSharedPhotoFavorite,
    getFamilyHomeCover,
    setFamilyHomeCover,
    createSharedAlbum,
    updateSharedAlbum,
    uploadSharedImage,
    saveInterviewAudio,
    publishInterview,
    generateStoryDraft,
    generateInterviewFollowup,
    listPublishedInterviews,
    getPublishedInterview,
    signInterviewMedia,
    listInterviewAudio,
    transcribeInterviewAudio,
    backupFamilyMedia,
    recoverSharedImage,
    attachSharedImage,
    setSharedAlbumCover,
    deleteSharedAlbum,
    removeSharedPhoto,
    listSharedTrash,
    restoreSharedTrash,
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

