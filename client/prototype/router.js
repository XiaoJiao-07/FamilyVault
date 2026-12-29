import { createRouter, createWebHistory } from 'vue-router'
import { state, restoreSession, setSessionLostHandler } from './lib/store.js'
import { applyDocumentTitle } from './i18n/index.js'

const routes = [
  {
    path: '/login',
    name: 'login',
    component: () => import('./pages/LoginPage.vue'),
    meta: { public: true, titleKey: 'auth.loginTab' }
  },
  {
    path: '/',
    component: () => import('./components/AppShell.vue'),
    children: [
      {
        path: '',
        name: 'home',
        component: () => import('./pages/HomePage.vue'),
        meta: { titleKey: 'nav.home' }
      },
      {
        path: 'albums',
        name: 'albums',
        component: () => import('./pages/AlbumsPage.vue'),
        meta: { titleKey: 'nav.albums' }
      },
      {
        path: 'albums/:albumId',
        name: 'album',
        component: () => import('./pages/AlbumDetailPage.vue'),
        meta: { titleKey: 'nav.albums' }
      },
      {
        path: 'members',
        name: 'members',
        component: () => import('./pages/MembersPage.vue'),
        meta: { titleKey: 'nav.members' }
      },
      {
        path: 'graph',
        name: 'graph',
        component: () => import('./pages/GraphPage.vue'),
        meta: { titleKey: 'nav.graph' }
      },
      {
        path: 'capsule',
        name: 'capsule',
        component: () => import('./pages/CapsulePage.vue'),
        meta: { titleKey: 'nav.capsule' }
      },
      {
        path: 'archive',
        name: 'archive',
        component: () => import('./pages/ArchivePage.vue'),
        meta: { titleKey: 'nav.archive' }
      },
      {
        path: 'memory',
        name: 'memory',
        component: () => import('./pages/MemoryPage.vue'),
        meta: { titleKey: 'nav.mobileMemory' }
      },
      {
        path: 'trash',
        name: 'trash',
        component: () => import('./pages/TrashPage.vue'),
        meta: { titleKey: 'nav.trash' }
      },
      {
        path: 'settings',
        name: 'settings',
        component: () => import('./pages/SettingsPage.vue'),
        meta: { titleKey: 'nav.settings' }
      }
    ]
  },
  { path: '/:pathMatch(.*)*', redirect: '/' }
]

const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) return savedPosition
    if (to.hash) return { el: to.hash, top: 24 }
    return { top: 0 }
  }
})

router.beforeEach(async (to) => {
  if (!state.booted) {
    await restoreSession()
  }
  if (to.meta.public) {
    if (state.user && to.name === 'login') return { name: 'home' }
    return true
  }
  if (!state.user) {
    const redirect = to.fullPath && to.fullPath !== '/' ? { redirect: to.fullPath } : {}
    return { name: 'login', query: redirect }
  }
  return true
})

router.afterEach((to) => {
  if (!to.meta?.public) applyDocumentTitle(to.meta?.titleKey)
})

// 会话失效（401 / 会话切换）时回到登录页，并保留提示
setSessionLostHandler(() => {
  if (router.currentRoute.value.name !== 'login') {
    router.replace({ name: 'login' })
  }
})

export default router
