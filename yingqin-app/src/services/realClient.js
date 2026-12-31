/**
 * 真实模式 HTTP 客户端单例（与体验模式数据源完全隔离）。
 * 会话失效时仅清理真实模式状态并回到登录页，不触碰体验模式缓存。
 */
import { createRealApiAdapter, createWebTokenStore, isStaleScopeError } from './realApi.js'
import { clearRealSessionArtifacts, REAL_DRAFT_STORAGE_KEY } from './realMode.js'

let client = null
let unauthorizedHandler = null

export function onRealUnauthorized(handler) {
  unauthorizedHandler = typeof handler === 'function' ? handler : null
}

export function getRealClient(options = {}) {
  if (client && !options.recreate) return client
  client = createRealApiAdapter({
    baseUrl: options.baseUrl ?? '',
    fetchImpl: options.fetchImpl || null,
    tokenStore: options.tokenStore || createWebTokenStore(),
    locale: options.locale || 'zh-CN',
    onUnauthorized: (payload) => {
      clearRealSessionArtifacts()
      try { sessionStorage.removeItem(REAL_DRAFT_STORAGE_KEY) } catch { /* 忽略 */ }
      if (typeof unauthorizedHandler === 'function') unauthorizedHandler(payload)
    }
  })
  return client
}

export function resetRealClientForTests() {
  client = null
  unauthorizedHandler = null
}

export { isStaleScopeError }
