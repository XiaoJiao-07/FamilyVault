/**
 * 会话主动退出守卫（W10）：纯逻辑注册表，不含任何 UI。
 *
 * 背景：`authAPI.logout()` 原先先向服务端吊销 Token，随后 clearSession 递增 sessionEpoch
 * 触发 App.vue 强制卸载当前页面组件——这发生在路由离开守卫 onBeforeRouteLeave 之前，
 * 会绕过采访页对未保存/上传中原声的离开保护。
 *
 * 约定：各业务页面（目前为采访页）在挂载时注册守卫，卸载时注销；
 * `authAPI.logout()` 在发起吊销请求前先调用 runSessionExitGuards('logout')：
 * - 任一守卫返回 { ok: false, reason } 或抛出异常：fail-closed，不吊销 Token、不清会话，返回 cancelled 结果；
 * - 全部通过（或未注册任何守卫）：照常执行原有退出与归档流程，安全与隔离机制完全不变。
 */
const guards = new Set()

export function registerSessionExitGuard(handler) {
  if (typeof handler !== 'function') return () => {}
  guards.add(handler)
  return () => { guards.delete(handler) }
}

export function clearSessionExitGuardsForTest() {
  guards.clear()
}

export async function runSessionExitGuards(reason = 'logout') {
  for (const handler of Array.from(guards)) {
    try {
      const result = await handler({ reason })
      if (result === false || result?.ok === false) {
        return { ok: false, reason: result?.reason || 'blocked-by-guard' }
      }
    } catch (error) {
      return { ok: false, reason: 'guard-error', error: error?.message || String(error) }
    }
  }
  return { ok: true }
}
