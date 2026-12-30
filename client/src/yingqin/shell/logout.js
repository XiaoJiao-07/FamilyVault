/** 新版框架退出：直接复用正式 authAPI.logout（服务端会话撤销+本地归档清理）；
 * 用户取消或被未保存数据守卫拦截（result.cancelled）时原地留在当前页、会话不动；
 * 归档失败按旧版逻辑阻断到隔离失败页，成功回登录页；在途防重复点击。 */
export function createLogoutHandler({ logout, replace, push }) {
  let inFlight = false
  return async function handleLogout() {
    if (inFlight) return { success: false, reason: 'in-flight' }
    inFlight = true
    try {
      const result = await logout()
      if (result?.cancelled === true) return result
      if (!result?.success) {
        replace({ path: '/isolation-failure', query: { reason: result?.reason || 'logout-archive-failed' } })
        return result
      }
      push('/login')
      return result
    } finally { inFlight = false }
  }
}
