/** AppShell 身份状态：家庭名/角色/用户名随会话代际清理与重载，迟到响应不回写。 */
export function createShellIdentity({ loadFamily, currentUser, state: provided }) {
  let generation = 0
  const state = provided || { familyName: '', role: '', userName: '' }
  function syncUser() { const u = currentUser() || {}; state.userName = u.displayName || u.username || '' }
  async function refresh() {
    const gen = ++generation
    state.familyName = ''; state.role = ''; syncUser()
    try {
      const res = await loadFamily()
      if (gen !== generation) return false
      if (res?.success && res.family) { state.familyName = res.family.name || ''; state.role = res.role || '' }
      return true
    } catch { return gen === generation }
  }
  function invalidate() { generation += 1; state.familyName = ''; state.role = ''; syncUser(); return refresh() }
  return { state, refresh, invalidate }
}
