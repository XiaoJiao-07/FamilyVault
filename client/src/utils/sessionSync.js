// 第三十六阶段：跨标签页会话同步与旧页面失效协调
//
// 设计要点：
// 1. 浏览器 storage 事件只在「其他标签页」触发，由 StorageManager.bindLifecycle() 单例注册一次，
//    解析后通过 onSessionInvalidated 广播；当前标签页自身的 Token/用户变更由 sessionGuard 主动广播。
// 2. 会话失效立即取消定时/在途上传（storage.emitSessionInvalidation），避免旧 Token 被后台任务复用。
// 3. App.vue 订阅同一失效事件，强制重挂载当前页面组件以清除已渲染的旧家庭 DOM/内存状态。
// 4. 仅会话/作用域类键触发失效；普通家庭数据键变化不打断正常编辑。
// 5. 跳转使用 replace 并设有短时间去重，避免循环跳转或无限刷新。
//
// 第三十八阶段极端故障兜底：
// 6. BroadcastChannel 仅作为即时通知的补充通道：当阻断标记无法写入 localStorage（配额满）时，
//    其他标签页仍能立即采纳内存阻断副本并跳转阻断页；接收方从不把单次广播当作唯一事实来源，
//    收到通知后仍以共享存储与服务端校验为准。
// 7. 标签页休眠/后台恢复（visibilitychange、pageshow.persisted）时，storage.revalidateSessionState()
//    比对共享存储中 Token/阻断标记；即使漏收 storage 事件或广播，也会在恢复可见时失效旧页面。
// 8. 恢复可见时可选执行服务端会话复核（verifySession，路由层注入 authAPI.checkAuth）：
//    当旧 Token 已在服务端被撤销（归档与 Token 清理同时失败后的兜底）时，立即清理会话并离开旧页面。

import storage, { ACTIVE_FAMILY_KEY, ISOLATION_BLOCK_KEY } from './storage.js'
import { TOKEN_KEY, USER_KEY, ISOLATION_PATH } from './sessionGuard.js'

const REDIRECT_COOLDOWN_MS = 800
const CHANNEL_NAME = 'familyvault-session-sync-v1'
const BROADCAST_TYPE = 'familyvault:session-invalidated'

export function installSessionSync({
  router,
  storageImpl = storage,
  windowImpl = typeof window !== 'undefined' ? window : null,
  BroadcastChannelImpl = null,
  verifySession = null,
  recoverBlockedSession = null
} = {}) {
  if (!router || !windowImpl || typeof storageImpl.onSessionInvalidated !== 'function') {
    return () => {}
  }

  let lastTarget = ''
  let lastAt = 0

  const sameQuery = (currentQuery, desiredQuery) => {
    const cur = currentQuery || {}
    const want = desiredQuery || {}
    const curKeys = Object.keys(cur)
    const wantKeys = Object.keys(want)
    if (curKeys.length !== wantKeys.length) return false
    return wantKeys.every(key => String(cur[key]) === String(want[key]))
  }

  const redirect = (path, query, { allowSame = false } = {}) => {
    const current = router.currentRoute?.value
    if (!allowSame && current?.path === path && sameQuery(current.query, query)) return
    const target = query ? `${path}?${new URLSearchParams(query).toString()}` : path
    const now = Date.now()
    if (target === lastTarget && now - lastAt < REDIRECT_COOLDOWN_MS) return
    lastTarget = target
    lastAt = now
    router.replace({ path, query, replace: true })
  }

  const readToken = () => {
    try {
      if (windowImpl.localStorage?.getItem) return windowImpl.localStorage.getItem(TOKEN_KEY)
    } catch { /* ignore */ }
    try { return typeof storageImpl.token === 'function' ? (storageImpl.token() || null) : null } catch { return null }
  }

  const isBlocked = () => storageImpl.isIsolationBlocked?.() === true

  const handleInvalidation = (detail = {}) => {
    const tokenNow = readToken()
    const blocked = isBlocked() || detail.reason === 'isolation-blocked'

    if (blocked) {
      redirect(ISOLATION_PATH, { reason: 'isolation-pending' })
      return
    }

    if (detail.source === 'storage-event') {
      if (detail.reason === 'token-deleted' || detail.reason === 'user-deleted') {
        redirect('/login')
        return
      }
      if (detail.reason === 'token-replaced' || detail.reason === 'user-replaced') {
        // 其他标签页完成账号切换：禁止继续使用旧账号缓存与页面
        redirect('/login')
        return
      }
      if (detail.reason === 'active-family-changed') {
        if (!tokenNow) {
          redirect('/login')
          return
        }
        const current = router.currentRoute?.value
        if (
          current?.path &&
          current.path !== '/login' &&
          current.path !== '/welcome' &&
          current.path !== ISOLATION_PATH
        ) {
          // 同一账号在另一标签页切换家庭：重跑路由守卫并按新代数重挂载，不清除本地正常编辑数据
          redirect(current.path, current.query, { allowSame: true })
        }
      }
      return
    }

    // 第三十八阶段：广播 / 休眠恢复 / 本地清理失败等远程会话变更，
    // 无论 Token 是否仍存在，都必须离开旧业务页面，交由路由守卫重新判定。
    if (detail.source === 'broadcast' || detail.source === 'resume') {
      redirect('/login')
      return
    }

    // 当前标签页主动失效：仅在令牌已清空或隔离阻断时跳登录/阻断页；
    // 账号切换成功（新 token 已写入）时交由正常路由流程，不把用户踢出。
    if (!tokenNow) redirect('/login')
  }

  const unsubscribe = storageImpl.onSessionInvalidated(handleInvalidation)

  // ---- BroadcastChannel：仅同源标签页即时通知，不代替共享存储与服务端校验 ----
  const Channel = BroadcastChannelImpl || windowImpl.BroadcastChannel || null
  let channel = null
  const closeChannel = () => {
    if (!channel) return
    try {
      if (typeof channel.close === 'function') channel.close()
      else channel.onmessage = null
    } catch { /* ignore */ }
    channel = null
  }

  if (typeof Channel === 'function') {
    try {
      channel = new Channel(CHANNEL_NAME)
      channel.onmessage = (event) => {
        const message = event?.data
        if (!message || message.type !== BROADCAST_TYPE) return
        if (message.blocked === true) {
          // 持久化阻断标记写入失败时，采纳内存阻断副本并立即 fail-closed
          if (typeof storageImpl.adoptRemoteIsolationBlock === 'function') {
            storageImpl.adoptRemoteIsolationBlock({
              reason: message.reason || 'remote-isolation-blocked',
              source: 'remote-tab',
              familyId: message.familyId ?? null
            })
          }
          storageImpl.emitSessionInvalidation({ source: 'broadcast', reason: 'isolation-blocked' })
          return
        }
        if (isBlocked()) {
          storageImpl.emitSessionInvalidation({ source: 'broadcast', reason: 'isolation-blocked' })
          return
        }
        storageImpl.emitSessionInvalidation({ source: 'broadcast', reason: message.reason || 'remote-session-changed' })
      }
    } catch {
      channel = null
    }
  }

  // 延迟到当前同步调用栈结束再广播，确保归档失败后的阻断标记/Token 清理结果已确定
  const broadcastLater = (reason) => {
    if (!channel) return
    Promise.resolve().then(() => {
      if (!channel) return
      try {
        channel.postMessage({
          type: BROADCAST_TYPE,
          reason: reason || 'session-changed',
          blocked: isBlocked(),
          familyId: isBlocked() ? (storageImpl.getIsolationBlock?.()?.familyId ?? null) : null,
          at: Date.now()
        })
      } catch { /* 广播失败时由存储事件/恢复复核/服务端撤销兜底 */ }
    })
  }

  const broadcastUnsubscribe = (() => {
    if (!channel) return () => {}
    return storageImpl.onSessionInvalidated((detail = {}) => {
      if (
        detail.source === 'session-cleared' ||
        detail.source === 'session-replaced' ||
        detail.source === 'isolation-recovery' ||
        detail.source === 'isolation-block'
      ) {
        broadcastLater(detail.reason)
      }
    })
  })()

  // ---- 恢复可见时的服务端会话复核（可选） ----
  let verifying = false
  const verifyRemoteSession = async () => {
    if (verifying || typeof verifySession !== 'function') return
    if (isBlocked()) return
    const tokenNow = readToken()
    if (!tokenNow) return
    verifying = true
    try {
      const result = await verifySession()
      if (result && result.loggedIn === false) {
        if (result.isolationBlocked || isBlocked()) {
          redirect(ISOLATION_PATH, { reason: result.reason || 'isolation-pending' })
        } else {
          redirect('/login')
        }
      }
    } catch {
      // 网络异常不据此登出（避免离线误清理本地唯一数据副本），等待下一次恢复或请求 401 兜底
    } finally {
      verifying = false
    }
  }
  const resumeUnsubscribe = typeof storageImpl.onResume === 'function'
    ? storageImpl.onResume(verifyRemoteSession)
    : () => {}

  // ---- 第三十九阶段：恢复联网时自动撤销阻断态下仍残留的旧 Token ----
  // 通过 StorageManager 生命周期单例的 online 钩子触发，不再单独注册 window 监听器（避免监听器重复/泄漏）。
  // 仅在存在持久化/内存阻断且本地仍有残留 Token 时触发；网络仍不可用或撤销失败时保持阻断，
  // 绝不把网络异常当作撤销成功；若本地清理再次失败则继续保留清晰可恢复的阻断态。
  const onOnline = () => {
    if (!isBlocked()) return
    const tokenNow = readToken()
    if (!tokenNow || typeof recoverBlockedSession !== 'function') return
    Promise.resolve().then(() => recoverBlockedSession()).catch(() => {})
  }
  const onlineUnsubscribe = typeof storageImpl.onOnline === 'function'
    ? storageImpl.onOnline(onOnline)
    : () => {}

  return () => {
    unsubscribe()
    broadcastUnsubscribe()
    resumeUnsubscribe()
    onlineUnsubscribe()
    closeChannel()
  }
}

export { TOKEN_KEY, USER_KEY, ACTIVE_FAMILY_KEY, ISOLATION_BLOCK_KEY }
