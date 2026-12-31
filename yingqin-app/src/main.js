import { createApp } from 'vue'; import { createPinia, setActivePinia } from 'pinia'
import App from './App.vue'; import router from './router.js'; import './styles/app.css'
import { hasRealSessionToken, setActiveMode } from './services/realMode.js'
import { onRealUnauthorized } from './services/realClient.js'
import { useDemoStore } from './store.js'
import { useRealStore } from './services/realStore.js'

const pinia = createPinia()
setActivePinia(pinia)
// W14：会话恢复前先确定数据源，真实令牌存在时进入真实模式，绝不加载陈家模拟数据
if (hasRealSessionToken()) {
  setActiveMode('real')
  useDemoStore().loggedIn = false
}
onRealUnauthorized(() => { useRealStore(pinia).clearSession(); router.replace('/login') })
createApp(App).use(pinia).use(router).mount('#app')
