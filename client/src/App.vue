<template>
  <div class="app-container" :class="{ 'no-tabbar': hideTabbar || useShell }">
    <!-- 标签页之间直接切换，不做淡入淡出：
         不再用 keep-alive 缓存页面实例。账号退出/切换或家庭切换后，
         若复用旧实例，页面 setup/onMounted 中读取的上一账号数据不会刷新，
         会在新账号界面短暂或持续显示旧家庭内容；改为每次路由进入都重新挂载，
         以 localStorage 当前作用域重新读取，彻底避免跨账号/跨家庭缓存泄漏。 -->
    <!-- M07 统一框架：仅集成开关开启且非独立页时挂载新 AppShell（桌面侧边栏/
         手机底栏），主内容仍为既有页面；关闭时结构与此前完全一致。 -->
    <component :is="shellComponent" v-if="useShell" :key="`shell::${sessionEpoch}`">
      <router-view v-slot="{ Component, route }">
        <component :is="Component" :key="`${route.fullPath}::${sessionEpoch}`" />
      </router-view>
    </component>
    <router-view v-else v-slot="{ Component, route }">
      <!-- 会话失效代数变化时强制重挂载：立即清除已渲染的旧家庭页面 DOM 与内存状态 -->
      <component :is="Component" :key="`${route.fullPath}::${sessionEpoch}`" />
    </router-view>

    <!-- 底部导航栏：登录/欢迎等独立页面不显示；统一框架开启时由 AppShell 底栏替代 -->
    <van-tabbar v-if="!hideTabbar && !useShell" :model-value="activeTab" @change="onTabChange">
      <van-tabbar-item
        v-for="tab in tabs"
        :key="tab.path"
        :name="tab.path"
        :icon="tab.icon"
      >
        {{ tab.label }}
      </van-tabbar-item>
    </van-tabbar>
  </div>
</template>

<script setup>
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import storage from '@/utils/storage'
import { clearMediaCache } from '@/utils/media'
import { isYingqinUiEnabled } from '@/yingqin/featureFlag.js'
import { shouldUseShell } from '@/yingqin/shell/nav.js'

// 开关关闭时不加载 AppShell 代码块，旧版行为/体积不变
const shellComponent = isYingqinUiEnabled()
  ? defineAsyncComponent(() => import('@/yingqin/shell/AppShell.vue'))
  : null

const tabs = [
  { path: '/', icon: 'home-o', label: '首页' },
  { path: '/interview', icon: 'chat-o', label: '采访' },
  { path: '/graph', icon: 'cluster-o', label: '图谱' },
  { path: '/map', icon: 'location-o', label: '地图' },
  { path: '/capsule', icon: 'clock-o', label: '胶囊' }
]

const route = useRoute()
const router = useRouter()
// 会话代数：退出/账号切换/跨标签页会话变化时递增，用于强制重挂载旧家庭页面
const sessionEpoch = ref(storage.sessionEpoch)
let unsubscribeSession = null

onMounted(() => {
  unsubscribeSession = storage.onSessionInvalidated((event) => {
    sessionEpoch.value = event.epoch
    // 清理旧页面可访问的敏感内存态与媒体签名链接缓存
    clearMediaCache()
    try { sessionStorage.removeItem('fv_cloud_connected') } catch { /* ignore */ }
  })
})

onUnmounted(() => {
  if (unsubscribeSession) unsubscribeSession()
  unsubscribeSession = null
})

const activeTab = computed(() => {
  // 故事记录、记忆地点、家族档案这些不在底部导航里：
  // 找不到对应 tab 时不要假装停在首页，干脆一个都不亮
  const hit = tabs.find(t => t.path === route.path)
  return hit ? hit.path : ''
})

// 标签页之间用 replace，不往历史里堆栈：
// 这样在任意标签页按安卓返回键都能直接退出，而不是一页页往回退
const onTabChange = (path) => {
  if (path === route.path) return
  router.replace(path)
}

const useShell = computed(() => shouldUseShell(isYingqinUiEnabled(), route.path))

// 路由 meta.hideTabbar 优先，其次兜底独立页面
const hideTabbar = computed(() => {
  if (route.meta?.hideTabbar) return true
  return ['/login', '/welcome'].includes(route.path)
})
</script>

<style>
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;
  background-color: var(--fv-paper);
  color: var(--fv-ink);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

.app-container {
  min-height: 100vh;
  padding-bottom: 54px;
}

.app-container.no-tabbar {
  padding-bottom: 0;
}

/* 第三十八阶段：CSP 样式收尾——用预定义类替代模板中的静态内联 style，
   避免 style-src 去掉 unsafe-inline 后出现布局/图标间距丢失或 CSP 违规。 */
.fv-icon-gap {
  margin-right: 6px;
}

.fv-icon-gap-sm {
  margin-right: 5px;
}

.fv-btn-gap-left {
  margin-left: 8px;
}

.fv-btn-gap-top {
  margin-top: 8px;
}

.fv-form-actions {
  margin: 16px;
}

.fv-file-input-hidden {
  display: none;
}

.fv-popup-h40 { height: 40%; }
.fv-popup-h48 { height: 48%; }
.fv-popup-h62 { height: 62%; }
.fv-popup-h65 { height: 65%; }
.fv-popup-h72 { height: 72%; }
.fv-popup-h75 { height: 75%; }
.fv-popup-h76 { height: 76%; }
.fv-popup-h85 { height: 85%; }
.fv-popup-h88 { height: 88%; }
.fv-popup-maxh82 { max-height: 82%; }

/* 底部导航：图标放大一点，手机上一眼能认出来。
   Vant 自己的 .van-tabbar-item__icon 会覆盖同名类名，这里用变量 + 更高权重双保险 */
.van-tabbar {
  --van-tabbar-height: 54px;
  --van-tabbar-item-icon-size: 27px;
  --van-tabbar-item-text-font-size: 12px;
}

.van-tabbar .van-tabbar-item__icon,
.van-tabbar .van-tabbar-item__icon .van-icon {
  font-size: 27px;
  margin-bottom: 3px;
}

.van-tabbar .van-tabbar-item__text {
  font-size: 12px;
  line-height: 1.25;
}

.van-tabbar .van-tabbar-item--active .van-tabbar-item__text {
  font-weight: 600;
}

/* 全局滚动条样式 */
::-webkit-scrollbar {
  width: 4px;
  height: 4px;
}

::-webkit-scrollbar-thumb {
  background: #ddd;
  border-radius: 2px;
}

::-webkit-scrollbar-track {
  background: transparent;
}

/* 页面切换动画：已取消标签页之间的淡入淡出（会造成半秒空白），
   这里保留的类名只给个别页面自己用，不再挂在 router-view 上 */
</style>
