// API 工具 - 认证与数据同步（对接 /api/auth 与 /api/data）
import axios from 'axios'
import { getSharecode } from './sharecode.js'
import storage, { MAX_FAMILY_VALUE_BYTES, familyValueByteLength } from './storage.js'
import {
  clearSessionWithGuard,
  persistSessionUserSafely,
  TOKEN_KEY,
  USER_KEY
} from './sessionGuard.js'
import { runSessionExitGuards } from './sessionExitGuard.js'
import {
  getAuthTransportMode,
  getCsrfHeaders,
  setCookieTransportMetadata,
  clearAuthTransportMetadata,
  makeCookieSessionMarker,
  parseCookieSessionMarker
} from './authTransport.js'

const request = axios.create({
  baseURL: '/api',
  timeout: 15000,
  headers: { 'Content-Type': 'application/json' }
})

// 第三十九阶段：导出统一受会话保护的请求实例，供历史 services/api.js 复用（避免绕过 Token 绑定与 401 竞态保护）
export const apiRequest = request

function readStoredTokenSafely() {
  try { return localStorage.getItem(TOKEN_KEY) } catch { return null }
}

function readStoredUserSafely() {
  try {
    const raw = localStorage.getItem(USER_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/**
 * 第三十九阶段：按请求类型区分 401 处理规则，避免旧账号/旧请求的 401 清除新账号会话。
 * - credentials（登录/注册）：401 表示凭证错误，绝不影响已有会话，也不携带当前 Token；
 * - logout：由 logout() 自己根据退出前后的 Token 一致性决定是否清理，拦截器不代清；
 * - explicit-token：显式旧 Token 撤销请求，401 仅说明旧 Token 已失效，绝不清除当前会话；
 * - auth-check / business：请求发起时绑定 Token 与 sessionEpoch，仅当仍属于当前活动会话时才清理。
 */
function classifyAuthRequest(config) {
  const url = String(config?.url || '')
  if (url.startsWith('/auth/login') || url.startsWith('/auth/register')) return 'credentials'
  if (url.startsWith('/auth/logout')) return 'logout'
  if (config && config.__explicitToken !== undefined) return 'explicit-token'
  if (url.startsWith('/auth/me')) return 'auth-check'
  return 'business'
}

/** 请求是否仍属于当前活动会话：发起时记录的 Token 与 sessionEpoch 都必须与当前一致 */
function requestSessionMatchesCurrent(config) {
  if (!config || !config.__authToken) return false
  const currentToken = readStoredTokenSafely()
  if (!currentToken || currentToken !== config.__authToken) return false
  return config.__authEpoch === storage.sessionEpoch
}

function staleSessionError(config) {
  const error = new Error('会话已变更，已忽略旧请求响应')
  error.code = 'session-invalidated'
  error.isStaleSession = true
  error.config = config
  return error
}

/** 旧请求失败/被丢弃时，以当前共享存储中的真实会话状态回应调用方，绝不回退到旧账号身份 */
function currentSessionResult() {
  const token = readStoredTokenSafely()
  if (!token) return { loggedIn: false }
  const user = readStoredUserSafely()
  if (!user) return { loggedIn: false, sessionChanged: true }
  return { loggedIn: true, user, sessionChanged: true }
}

request.interceptors.request.use((config) => {
  // 【第三十七阶段】隔离阻断期间禁止通过 axios 发起家庭数据读写；
  // 认证/恢复端点（/auth/*、/family/archives 等）不受影响，保证阻断页可完成恢复。
  const url = String(config.url || '')
  if (storage.isIsolationBlocked() && (url.startsWith('/data') || url.startsWith('/upload') || url.startsWith('/albums'))) {
    const error = new Error('隔离阻断期间禁止家庭数据同步')
    error.code = 'isolation-blocked'
    error.isolationBlocked = true
    return Promise.reject(error)
  }
  // 第三十八阶段：允许调用方显式指定待撤销的旧 Token（无需依赖当前 localStorage 状态）
  // 第三十九阶段：记录请求发起时的 Token 身份与 sessionEpoch，供 401/迟到响应判定是否仍属当前会话
  // 第四十阶段：cookie 模式不发送 Authorization/X-Auth-Token（凭据仅由 HttpOnly Cookie 携带），
  // 并按需附加 X-CSRF-Token；both 模式仍保留 Bearer 兼容并附带 CSRF 头。
  const authKind = classifyAuthRequest(config)
  const transportMode = getAuthTransportMode()
  const cookieOnly = transportMode === 'cookie'
  config.__authKind = authKind
  config.__authTransport = transportMode
  const explicitToken = config.__explicitToken
  const token = cookieOnly
    ? (authKind === 'credentials' ? null : readStoredTokenSafely())
    : (explicitToken !== undefined
      ? explicitToken
      : (authKind === 'credentials' ? null : readStoredTokenSafely()))
  config.__authToken = token || null
  config.__authEpoch = authKind === 'credentials' ? null : storage.sessionEpoch
  config.__authBound = (authKind === 'business' || authKind === 'auth-check') && Boolean(token)
  if (token && !cookieOnly) {
    // X-Auth-Token：部分托管网关会改写 Authorization，自定义头可稳定透传
    config.headers['X-Auth-Token'] = token
    config.headers.Authorization = `Bearer ${token}`
  }
  if (transportMode === 'cookie' || transportMode === 'both') {
    config.withCredentials = true
    if (authKind !== 'credentials') {
      Object.assign(config.headers, getCsrfHeaders(config.method))
    }
  }
  return config
})

function redirectToIsolation(reason = 'session-clear-failed') {
  try {
    if (typeof window !== 'undefined' && window.location) {
      window.location.replace(`/isolation-failure?reason=${encodeURIComponent(reason)}`)
    }
  } catch { /* 重定向失败时由路由守卫继续阻断 */ }
}

/**
 * 第四十三阶段：Cookie 模式会话被服务端判定失效（401/认证检查失败）且本地会话已完整清理时，
 * 同步清除非凭据的传输元数据（传输模式、旧 CSRF 令牌、CSRF Cookie 名），避免 Cookie 被系统清理后
 * 残留旧 CSRF 元数据；未完整清理（隔离阻断/旧令牌残留）时保留元数据，确保阻断恢复时仍能携带 CSRF 撤销旧会话。
 */
function clearTransportMetadataIfFullyCleared(cleared) {
  if (cleared && cleared.ok === true) clearAuthTransportMetadata()
}

request.interceptors.response.use(
  (response) => {
    const config = response.config
    // 第三十九阶段：旧账号/旧会话代数的成功响应不得返回给调用方污染新账号状态
    if (config?.__authBound && !requestSessionMatchesCurrent(config)) {
      return Promise.reject(staleSessionError(config))
    }
    return response.data
  },
  (error) => {
    if (error.response?.status === 401) {
      const config = error.config || {}
      const kind = config.__authKind || 'business'
      if (kind === 'credentials' || kind === 'logout' || kind === 'explicit-token') {
        // 登录/注册/退出/显式旧 Token 撤销的 401 不代表当前活动会话失效
        error.__sessionAuthFlow = true
      } else if (requestSessionMatchesCurrent(config)) {
        // 仅当请求使用的 Token + sessionEpoch 仍属于当前活动会话，才执行清理与归档保护
        const cleared = clearSession('unauthorized')
        clearTransportMetadataIfFullyCleared(cleared)
        error.__sessionCleared = cleared
        if (!cleared.ok) redirectToIsolation(cleared.reason || 'session-clear-failed')
      } else {
        // 旧账号或旧会话代数的迟到 401：忽略，不得清除当前新账号的 Token/用户/家庭指针
        error.__sessionStale = true
      }
    }
    return Promise.reject(error)
  }
)

/**
 * 【第五轮 P0-1】清理会话必须处理归档失败：
 * - 成功：旧作用域已归档，活动/用户/令牌已清除；
 * - 失败：只移除 token，保留旧作用域与 USER_KEY 供恢复；返回 ok=false，调用方不得假装成功。
 */
function clearSession(reason = 'logout') {
  return clearSessionWithGuard({ storage, storageImpl: localStorage, reason })
}

function makeIsolationError(result) {
  const error = new Error(result?.message || '旧账号本地缓存尚未安全归档')
  error.code = 'isolation-blocked'
  error.isolationBlocked = true
  error.reason = result?.reason || 'isolation-pending'
  error.detail = result
  return error
}

/**
 * 第三十八阶段：显式使用旧 Token 调用服务端退出接口撤销会话。
 * 即使本标签页 localStorage 清理失败（removeItem 抛错 / 配额异常），
 * 服务端撤销也能让其他标签页与残留 Token 的后续请求立即 401，不依赖单次广播或存储事件。
 */
async function revokeTokenBestEffort(token) {
  if (!token) return false
  const mode = getAuthTransportMode()
  const sessionTag = parseCookieSessionMarker(token)
  const config = { __explicitToken: token, timeout: 5000 }
  if (mode === 'cookie' && sessionTag) {
    config.headers = { 'X-Session-Tag': sessionTag }
  }
  try {
    await request.post('/auth/logout', {}, config)
    return true
  } catch {
    return false
  }
}

/** 隔离阻断且旧 Token 仍残留时：服务端撤销旧会话并重试清除，形成跨标签页兜底屏障 */
async function containResidualToken(priorToken) {
  if (!priorToken) return false
  const remaining = readStoredTokenSafely()
  if (remaining !== priorToken) return false
  const revoked = await revokeTokenBestEffort(priorToken)
  try {
    if (readStoredTokenSafely() === priorToken) localStorage.removeItem(TOKEN_KEY)
  } catch { /* 仍无法清理时旧 Token 已在服务端撤销 */ }
  return revoked
}

async function saveSession({ token, user, reason = 'login', priorToken = null }) {
  const result = persistSessionUserSafely({
    storage,
    storageImpl: localStorage,
    token,
    user,
    reason
  })
  if (!result.ok) {
    if (result.isolationBlocked && priorToken) {
      await containResidualToken(priorToken)
    }
    throw makeIsolationError(result)
  }
  return result
}

function errorMessage(error, fallback) {
  return error.response?.data?.message || fallback
}

export const authAPI = {
  // 登录
  async login(username, password) {
    const priorToken = readStoredTokenSafely()
    try {
      const data = await request.post('/auth/login', { username, password })
      const transport = data?.transport === 'cookie' ? 'cookie' : (data?.transport === 'both' ? 'both' : 'bearer')
      const sessionToken = transport === 'cookie'
        ? makeCookieSessionMarker(data?.sessionTag)
        : data?.token
      if (!sessionToken) throw new Error('服务端未返回有效会话')
      await saveSession({ token: sessionToken, user: data.user, reason: 'login', priorToken })
      if (transport === 'bearer') {
        clearAuthTransportMetadata()
      } else {
        setCookieTransportMetadata({
          mode: transport,
          csrfToken: data.csrfToken || '',
          csrfCookieName: data.csrfCookieName || ''
        })
      }
      return { success: true, user: data.user, transport }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return {
          success: false,
          isolationBlocked: true,
          reason: error.reason,
          message: error.message
        }
      }
      return { success: false, message: errorMessage(error, '登录失败，请稍后重试') }
    }
  },

  // 注册（成功后直接返回 token，免二次登录）
  async register({ username, displayName, password, invitationCode }) {
    const priorToken = readStoredTokenSafely()
    try {
      const data = await request.post('/auth/register', {
        username,
        displayName,
        password,
        invitationCode
      })
      const transport = data?.transport === 'cookie' ? 'cookie' : (data?.transport === 'both' ? 'both' : 'bearer')
      const sessionToken = transport === 'cookie'
        ? makeCookieSessionMarker(data?.sessionTag)
        : data?.token
      if (!sessionToken) throw new Error('服务端未返回有效会话')
      await saveSession({ token: sessionToken, user: data.user, reason: 'register', priorToken })
      if (transport === 'bearer') {
        clearAuthTransportMetadata()
      } else {
        setCookieTransportMetadata({
          mode: transport,
          csrfToken: data.csrfToken || '',
          csrfCookieName: data.csrfCookieName || ''
        })
      }
      return { success: true, user: data.user, transport }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return {
          success: false,
          isolationBlocked: true,
          reason: error.reason,
          message: error.message
        }
      }
      return { success: false, message: errorMessage(error, '注册失败，请稍后重试') }
    }
  },

  // 登出
  async logout() {
    // W10：主动退出必须先通过当前页面的未保存数据守卫（如采访中未保存/上传中的原声），
    // 再向服务端吊销 Token 和清理本地作用域；守卫拦截时原会话完整保留、零网络退出副作用。
    const exitGate = await runSessionExitGuards('logout')
    if (!exitGate.ok) {
      return {
        success: false,
        cancelled: true,
        tokenCleared: false,
        sessionChanged: false,
        reason: exitGate.reason || 'logout-blocked-by-exit-guard'
      }
    }
    const priorToken = readStoredTokenSafely()
    const priorMode = getAuthTransportMode()
    const sessionTag = parseCookieSessionMarker(priorToken)
    let serverRevoked = false
    try {
      const config = priorToken ? { __explicitToken: priorToken } : {}
      if (priorMode === 'cookie' && sessionTag) {
        config.headers = { 'X-Session-Tag': sessionTag }
      }
      const data = await request.post('/auth/logout', {}, config)
      serverRevoked = true
      // 服务端确认当前 Cookie 已属于其他会话（另一标签页已切换账号）：不得清除新会话
      if (data?.sessionChanged === true) {
        return {
          success: true,
          tokenCleared: false,
          sessionChanged: true,
          reason: 'session-changed'
        }
      }
    } catch {
      // 忽略网络异常；本地会话仍需按归档结果安全清理
    }
    // 第三十九阶段：退出请求在途期间若已有新账号写入（其他标签页/并发登录），不得清除新账号会话
    const currentToken = readStoredTokenSafely()
    if (currentToken !== priorToken) {
      return {
        success: true,
        tokenCleared: false,
        sessionChanged: true,
        reason: 'session-changed'
      }
    }
    const cleared = clearSession('logout')
    if (!cleared.ok) {
      if (cleared.tokenCleared === true) clearAuthTransportMetadata()
      // 第三十八阶段：本地清理失败且服务端退出未成功时，立即用显式旧 Token 重试撤销
      if (!serverRevoked && cleared.tokenCleared !== true && priorToken) {
        await revokeTokenBestEffort(priorToken)
      }
      return {
        success: false,
        isolationBlocked: true,
        reason: cleared.reason,
        message: cleared.message,
        tokenCleared: cleared.tokenCleared === true,
        blockPersisted: cleared.blockPersisted === true
      }
    }
    clearAuthTransportMetadata()
    return { success: true, tokenCleared: true }
  },

  // 检查登录状态（不在这里覆盖本地用户；由路由守卫完成账号切换归档后再保存）
  async checkAuth() {
    if (!localStorage.getItem(TOKEN_KEY)) {
      return { loggedIn: false, isolationBlocked: storage.isIsolationBlocked() }
    }
    try {
      const data = await request.get('/auth/me')
      return { loggedIn: true, user: data.user }
    } catch (error) {
      // 第三十九阶段：请求发出后会话已切换（迟到 401 或旧响应被丢弃），不得清理当前新会话
      if (error?.code === 'session-invalidated' || error?.__sessionStale) {
        return currentSessionResult()
      }
      if (error?.response?.status === 401) {
        // 401 响应拦截器已尝试清理；若清理/归档失败则不得继续进入业务页
        const cleared = error.__sessionCleared || clearSession('unauthorized')
        clearTransportMetadataIfFullyCleared(cleared)
        if (!cleared.ok) redirectToIsolation(cleared.reason || 'session-clear-failed')
        return {
          loggedIn: false,
          isolationBlocked: !cleared.ok || storage.isIsolationBlocked(),
          reason: cleared.ok ? null : cleared.reason
        }
      }
      // 网络中断 / 服务暂时不可用：不得因一次断网就清空本地会话或归档旧作用域。
      // 保留本地已知用户交由路由守卫的 hydrate 失败路径进入隔离恢复页（仍不渲染旧缓存数据），
      // 网络恢复后可在阻断页重试同步恢复。
      if (!error?.response) {
        let storedUser = null
        try {
          const raw = localStorage.getItem(USER_KEY)
          storedUser = raw ? JSON.parse(raw) : null
        } catch {
          storedUser = null
        }
        if (storedUser) {
          return { loggedIn: true, user: storedUser, networkError: true }
        }
      }
      const priorToken = readStoredTokenSafely()
      const cleared = clearSession('auth-check-failed')
      clearTransportMetadataIfFullyCleared(cleared)
      if (!cleared.ok && cleared.tokenCleared !== true && priorToken) {
        await revokeTokenBestEffort(priorToken)
      }
      return {
        loggedIn: false,
        isolationBlocked: !cleared.ok || storage.isIsolationBlocked(),
        reason: cleared.ok ? null : cleared.reason
      }
    }
  },

  // 第四十一阶段：CSRF 令牌轮换（仅 Cookie 认证可用；多标签页通过共享 CSRF Cookie 自动同步）
  async rotateCsrfToken() {
    try {
      const data = await request.post('/auth/csrf/rotate', {})
      if (data?.csrfToken) {
        setCookieTransportMetadata({
          mode: getAuthTransportMode(),
          csrfToken: data.csrfToken,
          csrfCookieName: data.csrfCookieName || ''
        })
      }
      return { success: true, csrfToken: data?.csrfToken, sessionTag: data?.sessionTag }
    } catch (error) {
      // 轮换失败绝不清除有效会话：仅返回错误，交由调用方决定是否重试
      return { success: false, status: error?.response?.status || 0, reason: error?.response?.data?.reason || 'csrf-rotation-failed' }
    }
  },

  // 生成邀请码
  async generateInvitationCode(maxUses = 1, expiresDays = 7) {
    try {
      const data = await request.post('/auth/invitation-codes', { maxUses, expiresDays })
      return { success: true, code: data.code, expiresAt: data.expiresAt }
    } catch (error) {
      return { success: false, message: errorMessage(error, '生成失败，请稍后重试') }
    }
  },

  // 获取当前用户信息（本地缓存，同步返回）
  getCurrentUser() {
    const userStr = localStorage.getItem(USER_KEY)
    if (!userStr) return null
    try {
      return JSON.parse(userStr)
    } catch {
      return null
    }
  },

  isLoggedIn() {
    return Boolean(localStorage.getItem(TOKEN_KEY))
  }
}

/** 【第三十七阶段】数据同步硬门禁：阻断状态、会话代数、Token 与家庭 ID 任一不一致即 fail-closed */
function syncGuard(token, fid, epoch) {
  if (storage.isIsolationBlocked()) return 'isolation-blocked'
  if (storage.sessionEpoch !== epoch || !token || localStorage.getItem(TOKEN_KEY) !== token) return 'session-invalidated'
  if (fid == null || storage.getActiveFamilyId() !== fid) return 'scope-changed'
  return null
}

function syncGuardMessage(reason) {
  if (reason === 'isolation-blocked') return '隔离阻断期间禁止家庭数据同步，请先完成隔离恢复与重新登录'
  if (reason === 'scope-changed') return '家庭作用域已变化，已停止同步'
  return '会话已变更，已停止同步'
}

// 数据同步 API
//
// 第三十八阶段同步 API 完整性修复：
// - 写入请求严格携带服务端契约要求的 expectedFamilyId 与 baseVersion（与 StorageManager.performPush 一致），
//   并按响应 version 更新作用域元数据，不再发送缺少作用域/版本的裸 { value } 请求；
// - 在途请求登记到 StorageManager.activeControllers，会话失效/退出/阻断时与数据层上传一并中止；
// - 每次请求前后均执行 syncGuard（阻断态/会话代数/Token/家庭 ID 一致性）硬门禁；
// - 当前 client/src 业务代码无调用方（仅测试引用），保留接口以兼容既有调用约定与审计可追溯性。

function cancelledBySession(controller, error) {
  if (controller?.signal?.aborted) return true
  if (error?.code === 'ERR_CANCELED') return true
  if (error?.name === 'CanceledError' || error?.name === 'AbortError') return true
  return false
}

async function requestWithSessionCancel(configFactory) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  if (controller && typeof storage.trackInFlightController === 'function') {
    storage.trackInFlightController(controller)
  }
  try {
    const config = configFactory(controller)
    return await request(config)
  } finally {
    if (controller && typeof storage.untrackInFlightController === 'function') {
      storage.untrackInFlightController(controller)
    }
  }
}

export const syncAPI = {
  async uploadData(key, value) {
    const token = localStorage.getItem(TOKEN_KEY)
    const fid = storage.getActiveFamilyId()
    const epoch = storage.sessionEpoch
    const guard = syncGuard(token, fid, epoch)
    if (guard) return { success: false, reason: guard, message: syncGuardMessage(guard) }
    if (familyValueByteLength(value) > MAX_FAMILY_VALUE_BYTES) {
      return { success: false, reason: 'payload-too-large', message: '数据过大：单个数据值序列化后不能超过 2MB' }
    }
    const meta = storage.readMeta(fid)
    const baseVersion = meta[key] || null
    try {
      const data = await requestWithSessionCancel((controller) => ({
        method: 'put',
        url: `/data/${encodeURIComponent(key)}`,
        data: { value, baseVersion, expectedFamilyId: fid },
        ...(controller ? { signal: controller.signal } : {})
      }))
      const after = syncGuard(token, fid, epoch)
      if (after) return { success: false, reason: after, message: syncGuardMessage(after) }
      if (data?.version != null) {
        const nextMeta = storage.readMeta(fid)
        nextMeta[key] = data.version
        if (!storage.writeMeta(fid, nextMeta)) {
          return { success: false, reason: 'meta-write-failed', message: '写入同步元数据失败，下次上传需先同步' }
        }
      }
      return { success: true, version: data?.version ?? null }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return { success: false, reason: 'isolation-blocked', message: syncGuardMessage('isolation-blocked') }
      }
      if (cancelledBySession(null, error) || error?.code === 'session-invalidated') {
        return { success: false, reason: 'session-invalidated', message: syncGuardMessage('session-invalidated') }
      }
      return { success: false, message: errorMessage(error, '上传失败') }
    }
  },

  async downloadData(key) {
    const token = localStorage.getItem(TOKEN_KEY)
    const fid = storage.getActiveFamilyId()
    const epoch = storage.sessionEpoch
    const guard = syncGuard(token, fid, epoch)
    if (guard) return { success: false, reason: guard, message: syncGuardMessage(guard) }
    try {
      const data = await requestWithSessionCancel((controller) => ({
        method: 'get',
        url: `/data/${encodeURIComponent(key)}`,
        ...(controller ? { signal: controller.signal } : {})
      }))
      const after = syncGuard(token, fid, epoch)
      if (after) return { success: false, reason: after, message: syncGuardMessage(after) }
      if (data?.version != null) {
        const nextMeta = storage.readMeta(fid)
        nextMeta[key] = data.version
        if (!storage.writeMeta(fid, nextMeta)) {
          return { success: false, reason: 'meta-write-failed', message: '写入同步元数据失败，下次上传需先同步' }
        }
      }
      return { success: true, data: data.data, version: data?.version ?? null }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return { success: false, reason: 'isolation-blocked', message: syncGuardMessage('isolation-blocked') }
      }
      if (cancelledBySession(null, error) || error?.code === 'session-invalidated') {
        return { success: false, reason: 'session-invalidated', message: syncGuardMessage('session-invalidated') }
      }
      return { success: false, message: errorMessage(error, '下载失败') }
    }
  },

  async syncAllData(localData) {
    const token = localStorage.getItem(TOKEN_KEY)
    const fid = storage.getActiveFamilyId()
    const epoch = storage.sessionEpoch
    const initial = syncGuard(token, fid, epoch)
    if (initial) return { success: false, reason: initial, message: syncGuardMessage(initial) }
    try {
      for (const [key, value] of Object.entries(localData)) {
        const guard = syncGuard(token, fid, epoch)
        if (guard) return { success: false, reason: guard, message: syncGuardMessage(guard) }
        if (familyValueByteLength(value) > MAX_FAMILY_VALUE_BYTES) {
          return { success: false, reason: 'payload-too-large', message: '数据过大：单个数据值序列化后不能超过 2MB' }
        }
        const meta = storage.readMeta(fid)
        const baseVersion = meta[key] || null
        let data
        try {
          data = await requestWithSessionCancel((controller) => ({
            method: 'put',
            url: `/data/${encodeURIComponent(key)}`,
            data: { value, baseVersion, expectedFamilyId: fid },
            ...(controller ? { signal: controller.signal } : {})
          }))
        } catch (error) {
          if (error?.code === 'isolation-blocked') {
            return { success: false, reason: 'isolation-blocked', message: syncGuardMessage('isolation-blocked') }
          }
          if (cancelledBySession(null, error) || error?.code === 'session-invalidated') {
            return { success: false, reason: 'session-invalidated', message: syncGuardMessage('session-invalidated') }
          }
          throw error
        }
        const afterEach = syncGuard(token, fid, epoch)
        if (afterEach) return { success: false, reason: afterEach, message: syncGuardMessage(afterEach) }
        if (data?.version != null) {
          const nextMeta = storage.readMeta(fid)
          nextMeta[key] = data.version
          if (!storage.writeMeta(fid, nextMeta)) {
            return { success: false, reason: 'meta-write-failed', message: '写入同步元数据失败，下次上传需先同步' }
          }
        }
      }
      return { success: true, remoteData: localData }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return { success: false, reason: 'isolation-blocked', message: syncGuardMessage('isolation-blocked') }
      }
      if (cancelledBySession(null, error) || error?.code === 'session-invalidated') {
        return { success: false, reason: 'session-invalidated', message: syncGuardMessage('session-invalidated') }
      }
      return { success: false, message: errorMessage(error, '同步失败') }
    }
  }
}

/**
 * 第三十九阶段：统一受会话保护的只读数据接口（替代页面直接 fetch('/api/data')）。
 * 响应绑定发起时的 Token 与 sessionEpoch，旧账号/旧作用域的响应会被拦截器丢弃，
 * 避免备份导出等场景把旧账号数据混入新账号本地数据。
 */
export const dataAPI = {
  async getAll() {
    try {
      const data = await request.get('/data')
      return { success: true, familyId: data.familyId ?? null, data: data.data || {} }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return { success: false, reason: 'isolation-blocked', message: errorMessage(error, '隔离阻断期间禁止读取备份数据') }
      }
      if (error?.code === 'session-invalidated' || error?.__sessionStale) {
        return { success: false, reason: 'session-invalidated', message: '会话已变更，已停止读取备份数据' }
      }
      if (error?.response?.status === 401) {
        return { success: false, reason: 'unauthorized', message: errorMessage(error, '登录状态已失效') }
      }
      return { success: false, message: errorMessage(error, '读取备份数据失败') }
    }
  }
}

// 家庭空间（家人共享同一份家史库）
export const familyAPI = {
  async get() {
    try {
      const data = await request.get('/family')
      return { success: true, family: data.data, role: data.role }
    } catch (error) {
      return { success: false, message: errorMessage(error, '获取家庭信息失败') }
    }
  },

  async rename(name) {
    try {
      const data = await request.put('/family', { name })
      return { success: true, family: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, '改名失败') }
    }
  },

  async join(code, options = {}) {
    try {
      const data = await request.post('/family/join', {
        code,
        confirmArchive: options.confirmArchive === true
      })
      return {
        success: true,
        family: data.data,
        role: data.role,
        archivedFrom: data.archivedFrom ?? null
      }
    } catch (error) {
      return {
        success: false,
        message: errorMessage(error, '加入失败'),
        confirmationRequired: error.response?.data?.confirmationRequired === true,
        reason: error.response?.data?.confirmationRequired ? 'confirmation-required' : 'join-rejected'
      }
    }
  },

  /** 服务端家庭身份归档（旧家庭数据从未删除，这里只列摘要） */
  async archives() {
    try {
      const data = await request.get('/family/archives')
      return { success: true, archives: data.archives || [] }
    } catch (error) {
      return { success: false, message: errorMessage(error, '读取归档失败'), archives: [] }
    }
  },

  async restoreArchive(archiveId, options = {}) {
    try {
      const data = await request.post(`/family/archives/${archiveId}/restore`, {
        confirmArchive: options.confirmArchive === true
      })
      return { success: true, family: data.data, alreadyRestored: data.alreadyRestored }
    } catch (error) {
      return {
        success: false,
        message: errorMessage(error, '恢复失败'),
        confirmationRequired: error.response?.data?.confirmationRequired === true
      }
    }
  },

  async rotateInvite() {
    try {
      const data = await request.post('/family/invite/rotate')
      return { success: true, family: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, '重置邀请码失败') }
    }
  }
}

// AI 采访（服务端生成话题，未配置大模型时返回 demo 标记）
export const interviewAPI = {
  async status() {
    try {
      const data = await request.get('/interview/ai-status')
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, data: { mode: 'demo' }, message: errorMessage(error, '获取 AI 状态失败') }
    }
  },

  async opening(interviewee) {
    try {
      const data = await request.post('/interview/opening', { interviewee })
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, 'AI 暂时不可用') }
    }
  },

  async turn({ interviewee, history, userText }) {
    try {
      const data = await request.post('/interview/turn', { interviewee, history, userText })
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, 'AI 暂时不可用') }
    }
  }
}

// 媒体上传（家庭内可见，返回带签名的临时链接）
export const mediaAPI = {
  async uploadImage(file) {
    try {
      const form = new FormData()
      form.append('image', file)
      // 第四十一阶段：显式清除实例默认 application/json（否则 axios 会把 FormData 序列化成 JSON），
      // 交由浏览器/axios 适配器自动生成带 boundary 的 multipart/form-data，禁止手写缺失 boundary 的字面量。
      const data = await request.post('/upload/image', form, {
        headers: { 'Content-Type': undefined }
      })
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, '上传失败') }
    }
  },

  async uploadAudio(file, duration = 0) {
    try {
      const form = new FormData()
      form.append('audio', file)
      form.append('duration', String(duration))
      // 服务端要用分享码拼出外部可访问的音频链接，交给语音识别
      form.append('sharecode', getSharecode())
      const data = await request.post('/upload/audio', form, {
        headers: { 'Content-Type': undefined },
        timeout: 60000
      })
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, '上传失败') }
    }
  },

  async sign(names) {
    try {
      const data = await request.get('/upload/sign', {
        params: { names: names.join(',') }
      })
      return { success: true, urls: data.urls, expiresIn: data.expiresIn }
    } catch (error) {
      return { success: false, urls: {}, message: errorMessage(error, '签名失败') }
    }
  }
}
