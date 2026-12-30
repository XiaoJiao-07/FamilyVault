/**
 * 新界面集成开关（M05）：默认关闭。
 * - 关闭时正式客户端现有行为、路由、页面及功能保持不变；
 * - 仅明确的隔离开发/验收环境可开启：构建时显式 VITE_YINGQIN_UI=1，
 *   且处于 DEV 或显式 VITE_YINGQIN_UI_ACCEPTANCE=1 的验收构建；
 * - URL 参数、localStorage、生产环境自动启用一律不生效，防止误开。
 */
export function resolveYingqinUiFlag(env = {}) {
  const requested = String(env.VITE_YINGQIN_UI || '') === '1'
  if (!requested) return false
  const dev = env.DEV === true || String(env.MODE || '') === 'development'
  const acceptance = String(env.VITE_YINGQIN_UI_ACCEPTANCE || '') === '1'
  return dev || acceptance
}

export function isYingqinUiEnabled() {
  try {
    return resolveYingqinUiFlag(import.meta.env || {})
  } catch {
    return false
  }
}
