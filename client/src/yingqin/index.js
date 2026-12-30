// Yingqin 正式客户端集成基础（M05）统一出口。
// 开关默认关闭（featureFlag.js）；关闭时 main.js 调用 installYingqinUi 为 no-op。
export { BRAND } from './brand.js'
export { resolveYingqinUiFlag, isYingqinUiEnabled } from './featureFlag.js'
export { installYingqinUi } from './install.js'
export { theme, initTheme, toggleTheme, applyThemeTo } from './theme.js'
export * from './business.js'
