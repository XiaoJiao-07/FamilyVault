import { createRouter, createWebHistory } from 'vue-router'
import { authAPI } from '@/utils/api'
import storage from '@/utils/storage'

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
    component: () => import('@/pages/LoginPage.vue'),
    meta: { title: '登录', requiresAuth: false, hideTabbar: true }
  },
  {
    path: '/',
    name: 'Home',
    component: () => import('@/pages/HomePage.vue'),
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

const router = createRouter({
  history: createWebHistory(),
  routes
})

router.beforeEach(async (to, from, next) => {
  document.title = `${to.meta.title || 'FamilyVault'} · 家史馆`

  // 检查是否首次访问
  const welcomeShown = localStorage.getItem('welcomeShown')
  if (!welcomeShown && to.path !== '/welcome') {
    return next('/welcome')
  }

  // 检查登录状态
  const requiresAuth = to.meta.requiresAuth !== false
  if (requiresAuth) {
    const authResult = await authAPI.checkAuth()
    if (!authResult.loggedIn) {
      return next('/login')
    }
    // 【安全修复】账号切换防护：若上一次缓存的用户与当前登录用户不同，
    // 先归档并隔离旧作用域，避免新账号直接读到旧账号的活动缓存。
    const USER_KEY = 'familyvault_current_user'
    let cachedUser = null
    try { cachedUser = JSON.parse(localStorage.getItem(USER_KEY) || 'null') } catch { cachedUser = null }
    const incomingId = authResult.user?.id ?? authResult.user?.userId
    if (cachedUser && incomingId != null && String(cachedUser.id ?? cachedUser.userId) !== String(incomingId)) {
      storage.onSessionCleared()
    }
    // 拉取家庭云端数据后再进入页面，保证首屏读到的是家人共享的最新内容。
    // hydrate 以服务端返回的 familyId 为准：若与本地作用域不同，会再次归档隔离。
    await storage.hydrate()
  }

  next()
})

export default router