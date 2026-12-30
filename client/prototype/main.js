import { createApp } from 'vue'
import App from './App.vue'
import router from './router.js'
import { t, setLocale, detectLocale, applyDocumentTitle } from './i18n/index.js'
import './styles/tokens.css'
import './styles/base.css'
import './muse/muse-home.css'
import { initTheme } from './lib/theme.js'
initTheme()

// 语言初始化：浏览器语言识别（已保存的偏好优先），不立即写回本地存储
setLocale(detectLocale(), { persist: false })
document.documentElement.setAttribute('lang', detectLocale())

const app = createApp(App)
app.config.globalProperties.$t = t
app.use(router)

router.isReady()
  .then(() => applyDocumentTitle(router.currentRoute.value.meta?.titleKey))
  .finally(() => app.mount('#app'))
