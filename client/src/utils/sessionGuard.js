// 会话隔离与路由准入（第五轮 P0-1，可脱离 Vue/Router 单测）
//
// 安全目标：
// 1. 退出 / 401 / 切换账号时，若旧家庭作用域归档失败，不得删除唯一数据副本，
//    也不得假装会话已清理；必须留下隔离阻断态（localStorage + 内存兜底）。
// 2. 新账号登录 / 路由进入业务页前，必须确认旧作用域已成功归档，且 hydrate() 成功。
// 3. hydrate() 失败时不得进入可能读取旧缓存的业务页面，统一转到隔离恢复/阻断页。
// 4. localStorage 配额异常（归档写入失败）时仍 fail-closed：
//    活动旧作用域保留 + hydrate 校验 + 阻断页，任何路径都不能绕过进入业务页。

export const TOKEN_KEY = 'familyvault_auth_token'
export const USER_KEY = 'familyvault_current_user'
export const ISOLATION_PATH = '/isolation-failure'
const ALLOWED_WHILE_BLOCKED = new Set(['/login', '/welcome', ISOLATION_PATH])

function defaultStorageImpl() {
  return typeof localStorage !== 'undefined' ? localStorage : null
}

function userIdOf(user) {
  if (!user || typeof user !== 'object') return null
  const id = user.id ?? user.userId
  return id == null ? null : String(id)
}

export function readStoredUser(storageImpl = defaultStorageImpl()) {
  if (!storageImpl) return null
  try {
    const raw = storageImpl.getItem(USER_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function isolationRedirect(reason, extra = {}) {
  return {
    action: 'redirect',
    path: ISOLATION_PATH,
    query: { reason: reason || 'isolation-required' },
    ...extra
  }
}

function removeStoredKey(storageImpl, key) {
  if (!storageImpl) return { ok: false, error: new Error('storage unavailable') }
  try {
    storageImpl.removeItem(key)
    return { ok: true }
  } catch (error) {
    return { ok: false, error }
  }
}

function notifyTokenCleared(storage, reason) {
  if (storage && typeof storage.emitSessionInvalidation === 'function') {
    storage.emitSessionInvalidation({ source: 'session-cleared', reason })
  }
}

function markBlockSafely(storage, detail) {
  if (!storage || typeof storage.markIsolationBlock !== 'function') return { persisted: false }
  try {
    return storage.markIsolationBlock(detail)
  } catch (error) {
    return { persisted: false, error }
  }
}

/** 账号切换失败统一结构化结果：确保内存/持久化阻断、保留旧用户与旧家庭数据、绝不写入新 Token */
function blockedSwitchResult({
  storage,
  reason,
  familyId,
  userId,
  tokenCleared,
  message,
  detail
}) {
  const marked = markBlockSafely(storage, {
    reason,
    source: 'account-switch',
    familyId,
    userId,
    detail: {
      ...(detail && typeof detail === 'object' ? detail : { message: detail ? String(detail) : null }),
      tokenCleared
    }
  })
  return {
    ok: false,
    isolationBlocked: true,
    reason,
    familyId,
    tokenCleared: tokenCleared === true,
    userCleared: false,
    blockPersisted: marked?.persisted === true,
    message,
    detail: detail ?? null
  }
}

/**
 * 安全清理本地会话（退出 / 401 / 认证检查失败）。
 * 成功：旧作用域已归档、活动指针与 token/user 已清除。
 * 失败：保留旧作用域与活动指针（不删唯一副本）与隔离阻断标记；始终尽最大努力移除认证 token，
 *       并返回结构化错误（ok=false、isolationBlocked=true、reason、tokenCleared、blockPersisted）。
 * 任何失败路径都不得清除隔离阻断标记来伪装退出成功。
 */
export function clearSessionWithGuard({
  storage,
  storageImpl = defaultStorageImpl(),
  reason = 'logout',
  userId = null
} = {}) {
  const activeFamilyId = typeof storage?.getActiveFamilyId === 'function' ? storage.getActiveFamilyId() : null

  if (!storage || typeof storage.onSessionCleared !== 'function') {
    const tokenRemoval = removeStoredKey(storageImpl, TOKEN_KEY)
    return {
      ok: false,
      isolationBlocked: true,
      reason: 'storage-unavailable',
      familyId: activeFamilyId,
      tokenCleared: tokenRemoval.ok,
      userCleared: false,
      message: '存储层不可用，无法安全清理会话',
      detail: tokenRemoval.error || null
    }
  }

  let cleared
  try {
    cleared = storage.onSessionCleared({ reason, userId })
  } catch (error) {
    // 【第三十六阶段修复】onSessionCleared 抛异常时也必须清除 Token，
    // 但绝不删除旧家庭数据或活动作用域指针，也不得清除隔离阻断标记。
    const tokenRemoval = removeStoredKey(storageImpl, TOKEN_KEY)
    if (tokenRemoval.ok) notifyTokenCleared(storage, 'token-removed')
    const marked = markBlockSafely(storage, {
      reason: 'archive-failed',
      source: reason,
      familyId: activeFamilyId,
      userId,
      detail: { message: error?.message || String(error), tokenCleared: tokenRemoval.ok }
    })
    return {
      ok: false,
      isolationBlocked: true,
      reason: 'archive-failed',
      familyId: activeFamilyId,
      tokenCleared: tokenRemoval.ok,
      userCleared: false,
      message: '退出时旧家庭数据归档异常，已保留本地数据并阻断进入页面。',
      blockPersisted: marked?.persisted === true,
      detail: error
    }
  }

  if (!cleared || cleared.ok !== true) {
    // 只移除认证 token，便于停止当前会话；USER_KEY / 活动指针 / 旧作用域数据全部保留用于恢复。
    const tokenRemoval = removeStoredKey(storageImpl, TOKEN_KEY)
    if (tokenRemoval.ok) notifyTokenCleared(storage, 'token-removed')
    const blockReason = tokenRemoval.ok ? (cleared?.reason || 'archive-failed') : 'session-clear-failed'
    let marked
    if (!tokenRemoval.ok) {
      marked = markBlockSafely(storage, {
        reason: 'session-clear-failed',
        source: reason,
        familyId: cleared?.familyId ?? activeFamilyId,
        userId,
        detail: { message: tokenRemoval.error?.message || String(tokenRemoval.error) }
      })
    }
    return {
      ok: false,
      isolationBlocked: true,
      reason: blockReason,
      familyId: cleared?.familyId ?? activeFamilyId,
      tokenCleared: tokenRemoval.ok,
      userCleared: false,
      message: tokenRemoval.ok
        ? '退出时旧家庭数据归档失败，已停止进入业务页面；请先释放存储空间并重试归档。'
        : '退出时无法清除本地登录令牌，请释放浏览器存储空间后重试；已阻断进入业务页面。',
      blockPersisted: tokenRemoval.ok ? cleared?.blockPersisted : marked?.persisted === true,
      detail: tokenRemoval.ok ? cleared?.detail : tokenRemoval.error
    }
  }

  const tokenRemoval = removeStoredKey(storageImpl, TOKEN_KEY)
  const userRemoval = removeStoredKey(storageImpl, USER_KEY)
  if (!tokenRemoval.ok || !userRemoval.ok) {
    const marked = markBlockSafely(storage, {
      reason: 'session-clear-failed',
      source: reason,
      familyId: null,
      userId,
      detail: {
        tokenCleared: tokenRemoval.ok,
        userCleared: userRemoval.ok,
        message: (tokenRemoval.error || userRemoval.error)?.message || 'clearItem failed'
      }
    })
    return {
      ok: false,
      isolationBlocked: true,
      reason: 'session-clear-failed',
      familyId: null,
      tokenCleared: tokenRemoval.ok,
      userCleared: userRemoval.ok,
      blockPersisted: marked?.persisted === true,
      message: '本地登录状态清除失败，请释放浏览器存储空间后重试；已阻断进入业务页面。',
      detail: tokenRemoval.error || userRemoval.error
    }
  }

  notifyTokenCleared(storage, 'token-removed')
  return { ok: true, tokenCleared: true, userCleared: true }
}

/**
 * 仅保存会话用户/token 前的前置隔离。
 * - 若已存在阻断态：拒绝写入新会话，等待隔离恢复；
 * - 若当前仍有旧活动作用域且用户发生变化（或无法确认同一用户）：
 *   先成功归档旧作用域再写新会话；归档失败绝不覆盖旧会话/旧数据；
 * - 同一用户同一作用域重新登录只刷新 token/user，不重复归档。
 */
export function persistSessionUserSafely({
  storage,
  storageImpl = defaultStorageImpl(),
  token,
  user,
  reason = 'session'
} = {}) {
  if (!storage || !storageImpl) {
    return { ok: false, isolationBlocked: true, reason: 'storage-unavailable', message: '存储层不可用，无法保存登录状态' }
  }

  const block = typeof storage.getIsolationBlock === 'function' ? storage.getIsolationBlock() : null
  if (typeof storage.isIsolationBlocked === 'function' && storage.isIsolationBlocked()) {
    return {
      ok: false,
      isolationBlocked: true,
      reason: block?.reason || 'isolation-pending',
      message: '旧账号本地缓存尚未安全归档，已暂停登录/切换；请先完成归档恢复。'
    }
  }

  const activeFamilyId = typeof storage.getActiveFamilyId === 'function' ? storage.getActiveFamilyId() : null
  const existingUser = readStoredUser(storageImpl)
  const existingId = userIdOf(existingUser)
  const incomingId = userIdOf(user)
  const nextToken = token !== undefined ? token : (storageImpl.getItem(TOKEN_KEY) || null)
  if (!nextToken) {
    return {
      ok: false,
      isolationBlocked: true,
      reason: 'missing-token',
      message: '缺少认证令牌，无法保存登录状态'
    }
  }

  const needsIsolation = activeFamilyId != null && (
    existingId == null ||
    incomingId == null ||
    existingId !== incomingId
  )

  if (needsIsolation) {
    const switchReason = reason === 'login' || reason === 'register' ? 'account-switch-before-login' : 'account-switch'
    const previousUserId = existingId ?? block?.userId ?? null
    let cleared
    try {
      cleared = storage.onSessionCleared({ reason: switchReason, userId: previousUserId })
    } catch (error) {
      // 【第三十七阶段修复】onSessionCleared 抛异常时也必须尽力移除旧 Token，
      // 保留旧 USER_KEY / 活动指针 / 唯一旧家庭数据副本，并禁止写入新账号 Token。
      const tokenRemoval = removeStoredKey(storageImpl, TOKEN_KEY)
      if (tokenRemoval.ok) notifyTokenCleared(storage, 'token-removed')
      const blockReason = tokenRemoval.ok ? 'archive-failed' : 'session-clear-failed'
      return blockedSwitchResult({
        storage,
        reason: blockReason,
        familyId: activeFamilyId,
        userId: previousUserId,
        tokenCleared: tokenRemoval.ok,
        message: tokenRemoval.ok
          ? '旧账号本地缓存归档异常，已清除旧令牌并暂停登录/切换；请先完成归档恢复。'
          : '旧账号本地缓存归档异常且旧令牌清除失败，已阻断进入页面；请释放空间后重试。',
        detail: error
      })
    }
    if (!cleared || cleared.ok !== true) {
      // 【第三十七阶段修复】归档失败时绝不让旧 Token 残留；旧用户与活动作用域全部保留用于恢复。
      const tokenRemoval = removeStoredKey(storageImpl, TOKEN_KEY)
      if (tokenRemoval.ok) notifyTokenCleared(storage, 'token-removed')
      const blockReason = tokenRemoval.ok ? (cleared?.reason || 'archive-failed') : 'session-clear-failed'
      return blockedSwitchResult({
        storage,
        reason: blockReason,
        familyId: cleared?.familyId ?? activeFamilyId,
        userId: previousUserId,
        tokenCleared: tokenRemoval.ok,
        message: tokenRemoval.ok
          ? '旧账号本地缓存归档失败，已清除旧令牌并暂停登录/切换；请先完成归档恢复。'
          : '旧账号本地缓存归档失败且旧令牌清除失败，已阻断进入页面；请释放空间后重试。',
        detail: tokenRemoval.ok ? cleared?.detail : tokenRemoval.error
      })
    }
    // 归档成功后移除旧认证信息；任一移除失败都不得写入新账号 Token。
    const tokenRemoval = removeStoredKey(storageImpl, TOKEN_KEY)
    const userRemoval = removeStoredKey(storageImpl, USER_KEY)
    if (!tokenRemoval.ok || !userRemoval.ok) {
      if (tokenRemoval.ok) notifyTokenCleared(storage, 'token-removed')
      return blockedSwitchResult({
        storage,
        reason: 'session-clear-failed',
        familyId: activeFamilyId,
        userId: previousUserId,
        tokenCleared: tokenRemoval.ok,
        message: '旧会话凭证清除失败，已阻断写入新账号令牌；请释放存储空间后重试。',
        detail: tokenRemoval.error || userRemoval.error
      })
    }
    if (typeof storage.isIsolationBlocked === 'function' && storage.isIsolationBlocked()) {
      return blockedSwitchResult({
        storage,
        reason: storage.getIsolationBlock()?.reason || 'isolation-pending',
        familyId: activeFamilyId,
        userId: previousUserId,
        tokenCleared: true,
        message: '旧账号本地缓存尚未安全归档，已暂停登录/切换。'
      })
    }
  }

  const previousToken = storageImpl.getItem(TOKEN_KEY)
  const previousUser = storageImpl.getItem(USER_KEY)
  try {
    if (nextToken) storageImpl.setItem(TOKEN_KEY, nextToken)
    if (user) storageImpl.setItem(USER_KEY, JSON.stringify(user))
  } catch (error) {
    const rollback = removeStoredKey(storageImpl, TOKEN_KEY)
    return blockedSwitchResult({
      storage,
      reason: 'session-write-failed',
      familyId: token !== undefined ? null : activeFamilyId,
      userId: incomingId,
      tokenCleared: rollback.ok,
      message: '保存登录状态失败（浏览器存储不可写），请释放存储空间后重试。',
      detail: error
    })
  }

  // 当前标签页自身的 Token/用户信息发生变化时，storage 事件不会在本标签页触发；
  // 主动使旧会话上传与已渲染旧页面失效，避免继续使用旧账号缓存。
  const identityChanged = nextToken !== previousToken || (user ? JSON.stringify(user) !== previousUser : false)
  if (identityChanged && typeof storage.emitSessionInvalidation === 'function') {
    storage.emitSessionInvalidation({ source: 'session-replaced', reason: 'identity-changed' })
  }

  return { ok: true, isolatedOldScope: needsIsolation }
}

/**
 * 路由准入判定（真实路由守卫调用本函数）：
 * - 阻断页/登录/欢迎页：按 meta 放行；
 * - 存在隔离阻断：仅允许白名单，其余强制重定向阻断页；
 * - 需认证页面：checkAuth → 安全持久化用户（含账号切换归档）→ hydrate；
 *   任一步失败都重定向阻断页，不进入可能读取旧缓存的业务页面。
 */
export async function evaluateRouteAccess(to, {
  authAPI,
  storage,
  storageImpl = defaultStorageImpl()
} = {}) {
  const path = to?.path || '/'
  const meta = to?.meta || {}

  if (meta.allowWhenIsolationBlocked === true) {
    return { action: 'proceed' }
  }

  if (storage?.isIsolationBlocked && storage.isIsolationBlocked()) {
    if (ALLOWED_WHILE_BLOCKED.has(path)) return { action: 'proceed' }
    return isolationRedirect('isolation-pending')
  }

  if (meta.requiresAuth === false) {
    return { action: 'proceed' }
  }

  if (!authAPI || typeof authAPI.checkAuth !== 'function') {
    return isolationRedirect('auth-unavailable')
  }

  let authResult
  try {
    authResult = await authAPI.checkAuth()
  } catch (error) {
    return isolationRedirect('auth-check-failed', { detail: { message: error?.message || String(error) } })
  }

  if (!authResult || !authResult.loggedIn) {
    if (authResult?.isolationBlocked || (storage?.isIsolationBlocked && storage.isIsolationBlocked())) {
      return isolationRedirect(authResult?.reason || 'auth-isolation-blocked')
    }
    return { action: 'redirect', path: '/login' }
  }

  const persisted = persistSessionUserSafely({
    storage,
    storageImpl,
    user: authResult.user,
    reason: 'route-check'
  })
  if (!persisted.ok) {
    return isolationRedirect(persisted.reason || 'session-isolation-failed', {
      message: persisted.message
    })
  }

  if (storage?.isIsolationBlocked && storage.isIsolationBlocked()) {
    return isolationRedirect('isolation-pending')
  }

  const hydrated = await storage.hydrate()
  if (!hydrated || hydrated.ok !== true) {
    // hydrate 失败（含归档失败 / 作用域切换失败 / 网络失败）：不进入业务页面
    return isolationRedirect(hydrated?.reason || 'hydrate-failed')
  }

  if (storage?.isIsolationBlocked && storage.isIsolationBlocked()) {
    return isolationRedirect('isolation-pending')
  }

  return { action: 'proceed' }
}
