/**
 * Yingqin 集成安装（M05）：开关关闭时严格 no-op——不加载样式、不注册组件、
 * 不改路由/导航/AppShell，正式客户端行为与迁移前完全一致。
 * 开启（仅隔离开发/验收构建，见 featureFlag.js）时才动态加载隔离样式并注册 $t。
 * 本阶段不整体替换首页、AppShell 或导航。
 */
import { isYingqinUiEnabled } from './featureFlag.js'

export async function installYingqinUi(app, { enabled = isYingqinUiEnabled() } = {}) {
  if (!enabled) return false
  const [{ t, setLocale, detectLocale }, { initTheme }] = await Promise.all([
    import('./i18n/index.js'),
    import('./theme.js'),
    import('./tokens.css'),
    import('./base.css')
  ])
  setLocale(detectLocale(), { persist: false })
  initTheme()
  app.config.globalProperties.$t = t
  return true
}
