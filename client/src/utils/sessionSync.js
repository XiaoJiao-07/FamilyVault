// 第三十六阶段：跨标签页会话同步与旧页面失效协调
//
// 设计要点：
// 1. 浏览器 storage 事件只在「其他标签页」触发，由 StorageManager.bindLifecycle() 单例注册一次，
//    解析后通过 onSessionInvalidated 广播；当前标签页自身的 Token/用户变更由 sessionGuard 主动广播。
// 2. 会话失效立即取消定时/在途上传（storage.emitSessionInvalidation），避免旧 Token 被后台任务复用。
// 3. App.vue 订阅同一失效事件，强制重挂载当前页面组件以清除已渲染的旧家庭 DOM/内存状态。
// 4. 仅会话/作用域类键触发失效；普通家庭数据键变化不打断正常编辑。
// 5. 跳转使用 replace 并设有短时间去重，避免循环跳转或无限刷新。

import storage, { ACTIVE_FAMILY_KEY, ISOLATION_BLOCK_KEY } from './storage.js'
import { TOKEN_KEY, USER_KEY, ISOLATION_PATH } from './sessionGuard.js'

const REDIRECT_COOLDOWN_MS = 800

export function installSessionSync({
  router,
  storageImpl = storage,
  windowImpl = typeof window !== 'undefined' ? window : null
} = {}) {
  if (!router || !windowImpl || typeof storageImpl.onSessionInvalidated !== 'function') {
    return () => {}
  }

  let lastTarget = ''
  let lastAt = 0

  const redirect = (path, query) => {
    const current = router.currentRoute?.value
    const target = query ? `${path}?${new URLSearchParams(query).toString()}` : path
    const now = Date.now()
    if (target === lastTarget && now - lastAt < REDIRECT_COOLDOWN_MS) return
    if (current?.path === path && !query) return
    lastTarget = target
    lastAt = now
    router.replace({ path, query, replace: true })
  }

  const handleInvalidation = (detail) => {
    const tokenNow = windowImpl.localStorage?.getItem(TOKEN_KEY) ?? storageImpl.token()
    const blocked = storageImpl.isIsolationBlocked?.() === true || detail.reason === 'isolation-blocked'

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
          redirect(current.path, current.query)
        }
      }
      return
    }

    // 当前标签页主动失效：仅在令牌已清空或隔离阻断时跳登录/阻断页；
    // 账号切换成功（新 token 已写入）时交由正常路由流程，不把用户踢出。
    if (!tokenNow) redirect('/login')
  }

  const unsubscribe = storageImpl.onSessionInvalidated(handleInvalidation)
  return () => unsubscribe()
}

export { TOKEN_KEY, USER_KEY, ACTIVE_FAMILY_KEY, ISOLATION_BLOCK_KEY }
