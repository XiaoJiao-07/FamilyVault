import { createRouter, createWebHistory } from 'vue-router'
import { authAPI } from '@/utils/api'
import storage from '@/utils/storage'
import { evaluateRouteAccess } from '@/utils/sessionGuard'
import { installSessionSync } from '@/utils/sessionSync'
import { isYingqinUiEnabled } from '@/yingqin/featureFlag.js'

const routes = [
  {
    path: '/welcome',
    name: 'Welcome',
    component: () => import('@/pages/WelcomePage.vue'),
    meta: { title: '欢迎', requiresAuth: false, hideTabbar: true }
  },
  {
    path: '/login',
    name: 'Login',
    component: isYingqinUiEnabled() ? () => import('@/yingqin/pages/LoginPage.vue') : () => import('@/pages/LoginPage.vue'),
    meta: { title: '登录', requiresAuth: false, hideTabbar: true }
  },
  {
    path: '/isolation-failure',
    name: 'IsolationFailure',
    component: () => import('@/pages/IsolationFailurePage.vue'),
    meta: {
      title: '数据隔离未完成',
      requiresAuth: false,
      hideTabbar: true,
      allowWhenIsolationBlocked: true
    }
  },
  {
    path: '/',
    name: 'Home',
    // M07：开关开启（隔离开发/验收构建）时 '/' 为新正式首页；
    // 关闭时与此前完全一致，仍为旧首页。既有功能路由一律不变。
    component: isYingqinUiEnabled()
      ? () => import('@/yingqin/pages/HomePage.vue')
      : () => import('@/pages/HomePage.vue'),
    meta: { title: '首页', requiresAuth: true }
  },
  {
    path: '/interview',
    name: 'Interview',
    component: () => import('@/pages/InterviewPage.vue'),
    meta: { title: '采访', requiresAuth: true }
  },
  {
    path: '/graph',
    name: 'Graph',
    component: () => import('@/pages/GraphPage.vue'),
    meta: { title: '家族图谱', requiresAuth: true }
  },
  {
    path: '/map',
    name: 'Map',
    component: () => import('@/pages/MapPage.vue'),
    meta: { title: '记忆地图', requiresAuth: true }
  },
  {
    path: '/capsule',
    name: 'Capsule',
    component: () => import('@/pages/CapsulePage.vue'),
    meta: { title: '时光胶囊', requiresAuth: true }
  },
  {
    path: '/heirloom',
    name: 'Heirloom',
    component: () => import('@/pages/HeirloomPage.vue'),
    meta: { title: '传家宝', requiresAuth: true }
  },
  {
    path: '/timeline',
    name: 'Timeline',
    component: () => import('@/pages/TimelinePage.vue'),
    meta: { title: '家族年轮', requiresAuth: true }
  },
  {
    path: '/stories',
    name: 'Stories',
    component: () => import('@/pages/StoriesPage.vue'),
    meta: { title: '故事记录', requiresAuth: true }
  },
  {
    path: '/places',
    name: 'Places',
    component: () => import('@/pages/PlacesPage.vue'),
    meta: { title: '记忆地点', requiresAuth: true }
  },
  {
    path: '/about',
    name: 'About',
    component: () => import('@/pages/AboutPage.vue'),
    meta: { title: '关于', requiresAuth: false }
  },
  {
    path: '/search',
    name: 'Search',
    component: () => import('@/pages/SearchPage.vue'),
    meta: { title: '搜索', requiresAuth: true }
  },
  {
    path: '/archive',
    name: 'Archive',
    component: () => import('@/pages/ArchivePage.vue'),
    meta: { title: '家族档案', requiresAuth: true }
  }
]

// M06：新相册体验路由仅在集成开关开启（隔离开发/验收构建）时注册；
// 关闭时路由表与此前完全一致，不替换全站导航/首页。
if (isYingqinUiEnabled()) {
  routes.push(
    { path: '/yingqin/albums', name: 'YingqinAlbums', component: () => import('@/yingqin/pages/AlbumsPage.vue'), meta: { title: '家庭相册', requiresAuth: true, hideTabbar: true } },
    { path: '/yingqin/albums/trash', name: 'YingqinTrash', component: () => import('@/yingqin/pages/TrashPage.vue'), meta: { title: '回收站', requiresAuth: true, hideTabbar: true } },
    { path: '/yingqin/memory', name: 'YingqinMemory', component: () => import('@/yingqin/pages/MemoryPage.vue'), meta: { title: '记忆', requiresAuth: true, hideTabbar: true } },
    { path: '/yingqin/settings', name: 'YingqinSettings', component: () => import('@/yingqin/pages/SettingsPage.vue'), meta: { title: '设置', requiresAuth: true, hideTabbar: true } },
    { path: '/yingqin/me', name: 'YingqinMe', component: () => import('@/yingqin/pages/MePage.vue'), meta: { title: '我的', requiresAuth: true, hideTabbar: true } },
    { path: '/yingqin/albums/:albumId', name: 'YingqinAlbumDetail', component: () => import('@/yingqin/pages/AlbumDetailPage.vue'), meta: { title: '相册详情', requiresAuth: true, hideTabbar: true } }
  )
}

const router = createRouter({
  history: createWebHistory(),
  routes
})

// 第三十六阶段：跨标签页会话同步（storage 事件由 storage 单例注册，本模块仅订阅失效广播）
// 第三十八阶段：恢复可见时向服务端复核当前 Token 是否仍有效（覆盖休眠漏收事件 + 旧 Token 已被撤销）
installSessionSync({
  router,
  storageImpl: storage,
  verifySession: () => authAPI.checkAuth(),
  recoverBlockedSession: () => authAPI.logout()
})

router.beforeEach(async (to, from, next) => {
  document.title = `${to.meta.title || 'Yingqin'} · Yingqin 映亲`

  // 检查是否首次访问（隔离阻断页必须始终可进入，便于恢复操作）
  const welcomeShown = localStorage.getItem('welcomeShown')
  if (!welcomeShown && to.path !== '/welcome' && to.path !== '/isolation-failure') {
    return next('/welcome')
  }

  // 【第五轮 P0-1】认证、旧作用域归档、hydrate 全部由 sessionGuard 判定：
  // - 阻断态下只放行阻断页/登录/欢迎页，禁止进入业务页面；
  // - 账号切换先归档旧作用域，归档失败不写入新用户、不改活动作用域；
  // - hydrate 失败（含隔离失败、网络失败）一律转到阻断页，不读取旧缓存。
  const accessResult = await evaluateRouteAccess(to, {
    authAPI,
    storage,
    storageImpl: localStorage
  })

  if (accessResult?.action === 'redirect') {
    return next({
      path: accessResult.path,
      query: accessResult.query,
      replace: true
    })
  }

  return next()
})

export default router
