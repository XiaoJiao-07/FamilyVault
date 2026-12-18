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

/**
 * 安全清理本地会话（退出 / 401 / 认证检查失败）。
 * 成功：旧作用域已归档、活动指针与 token/user 已清除。
 * 失败：保留旧作用域与活动指针（不删唯一副本），仅移除认证 token，返回 ok=false 供调用方阻断。
 */
export function clearSessionWithGuard({
  storage,
  storageImpl = defaultStorageImpl(),
  reason = 'logout',
  userId = null
} = {}) {
  if (!storage || typeof storage.onSessionCleared !== 'function') {
    return { ok: false, isolationBlocked: true, reason: 'storage-unavailable', message: '存储层不可用，无法安全清理会话' }
  }

  let cleared
  try {
    cleared = storage.onSessionCleared({ reason, userId })
  } catch (error) {
    const marked = storage.markIsolationBlock
      ? storage.markIsolationBlock({
          reason: 'archive-failed',
          source: reason,
          familyId: typeof storage.getActiveFamilyId === 'function' ? storage.getActiveFamilyId() : null,
          userId,
          detail: { message: error?.message || String(error) }
        })
      : { persisted: false }
    return {
      ok: false,
      isolationBlocked: true,
      reason: 'archive-failed',
      message: '退出时旧家庭数据归档失败，已保留本地数据并阻断进入页面。',
      blockPersisted: marked?.persisted === true,
      detail: error
    }
  }

  if (!cleared || cleared.ok !== true) {
    // 只移除认证 token，便于停止当前会话；USER_KEY / 活动指针 / 旧作用域数据全部保留用于恢复。
    try { if (storageImpl) storageImpl.removeItem(TOKEN_KEY) } catch { /* 保留阻断态即可 */ }
    return {
      ok: false,
      isolationBlocked: true,
      reason: cleared?.reason || 'archive-failed',
      familyId: cleared?.familyId ?? (typeof storage.getActiveFamilyId === 'function' ? storage.getActiveFamilyId() : null),
      message: '退出时旧家庭数据归档失败，已停止进入业务页面；请先释放存储空间并重试归档。',
      blockPersisted: cleared?.blockPersisted,
      detail: cleared?.detail
    }
  }

  try {
    if (storageImpl) {
      storageImpl.removeItem(TOKEN_KEY)
      storageImpl.removeItem(USER_KEY)
    }
  } catch (error) {
    if (storage.markIsolationBlock) {
      storage.markIsolationBlock({
        reason: 'session-clear-failed',
        source: reason,
        familyId: null,
        userId,
        detail: { message: error?.message || String(error) }
      })
    }
    return {
      ok: false,
      isolationBlocked: true,
      reason: 'session-clear-failed',
      message: '本地登录状态清除失败，请释放浏览器存储空间后重试。',
      detail: error
    }
  }

  return { ok: true }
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

  const needsIsolation = activeFamilyId != null && (
    existingId == null ||
    incomingId == null ||
    existingId !== incomingId
  )

  if (needsIsolation) {
    let cleared
    try {
      cleared = storage.onSessionCleared({
        reason: reason === 'login' || reason === 'register' ? 'account-switch-before-login' : 'account-switch',
        userId: existingId ?? block?.userId ?? null
      })
    } catch (error) {
      const marked = storage.markIsolationBlock
        ? storage.markIsolationBlock({
            reason: 'archive-failed',
            source: reason,
            familyId: activeFamilyId,
            userId: existingId ?? block?.userId ?? null,
            detail: { message: error?.message || String(error) }
          })
        : { persisted: false }
      return {
        ok: false,
        isolationBlocked: true,
        reason: 'archive-failed',
        message: '旧账号本地缓存归档失败，已暂停登录/切换；请先完成归档恢复。',
        blockPersisted: marked?.persisted === true,
        detail: error
      }
    }
    if (!cleared || cleared.ok !== true) {
      return {
        ok: false,
        isolationBlocked: true,
        reason: cleared?.reason || 'archive-failed',
        familyId: activeFamilyId,
        message: '旧账号本地缓存归档失败，已暂停登录/切换；请先完成归档恢复。',
        blockPersisted: cleared?.blockPersisted,
        detail: cleared?.detail
      }
    }
    // 旧 token 不能保留到新会话写入失败之后；旧作用域已归档，移除旧认证信息
    try { storageImpl.removeItem(TOKEN_KEY) } catch { /* 后续写入会再次校验 */ }
    try { storageImpl.removeItem(USER_KEY) } catch { /* 后续写入会再次校验 */ }
    if (typeof storage.isIsolationBlocked === 'function' && storage.isIsolationBlocked()) {
      return {
        ok: false,
        isolationBlocked: true,
        reason: storage.getIsolationBlock()?.reason || 'isolation-pending',
        message: '旧账号本地缓存尚未安全归档，已暂停登录/切换。'
      }
    }
  }

  try {
    if (nextToken) storageImpl.setItem(TOKEN_KEY, nextToken)
    if (user) storageImpl.setItem(USER_KEY, JSON.stringify(user))
  } catch (error) {
    try { storageImpl.removeItem(TOKEN_KEY) } catch { /* ignore */ }
    const marked = storage.markIsolationBlock
      ? storage.markIsolationBlock({
          reason: 'session-write-failed',
          source: reason,
          familyId: token !== undefined ? null : activeFamilyId,
          userId: incomingId,
          detail: { message: error?.message || String(error) }
        })
      : { persisted: false }
    return {
      ok: false,
      isolationBlocked: true,
      reason: 'session-write-failed',
      message: '保存登录状态失败（浏览器存储不可写），请释放存储空间后重试。',
      blockPersisted: marked?.persisted === true,
      detail: error
    }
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
