/**
 * Yingqin 集成安装（M05）：开关关闭时严格 no-op——不加载样式、不注册组件、
 * 不改路由/导航/AppShell，正式客户端行为与迁移前完全一致。
 * 开启（仅隔离开发/验收构建，见 featureFlag.js）时才动态加载隔离样式并注册 $t。
 * M07 起开启时 '/' 为新正式首页、App.vue 挂载统一 AppShell，既有功能页不变。
 */
import { isYingqinUiEnabled } from './featureFlag.js'

export async function installYingqinUi(app, { enabled = isYingqinUiEnabled() } = {}) {
  if (!enabled) return false
  // M06 初始化时序：开启时必须等样式/i18n/主题全部就绪才允许渲染新页面；
  // 任一失败向上抛出，由 main 明确报错，绝不静默进入不完整界面。
  const [{ t, setLocale, detectLocale }, { initTheme }] = await Promise.all([
    import('./i18n/index.js'),
    import('./theme.js'),
    import('./tokens.css'),
    import('./base.css'),
    import('./unify.css')
  ])
  document.documentElement.dataset.yingqin = '1'
  setLocale(detectLocale(), { persist: false })
  initTheme()
  app.config.globalProperties.$t = t
  return true
}
