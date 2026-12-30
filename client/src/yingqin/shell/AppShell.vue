<template>
  <!-- M07 统一框架（方案 B）：仅集成开关开启时由 App.vue 挂载；
       桌面白侧边栏+酒红点缀+顶栏，手机顶栏+既有五项底栏；主内容复用既有页面。 -->
  <div class="yq-scope yq-shell" :data-theme="theme">
    <aside class="yq-side">
      <RouterLink to="/" class="yq-brand" :aria-label="BRAND.brandName">
        <BrandMark variant="app" :size="38" />
        <span class="yq-wordmark">{{ BRAND.brandName }}<small>{{ BRAND.brandChineseName }}</small></span>
      </RouterLink>
      <nav class="yq-nav" :aria-label="t('nav.home')">
        <RouterLink v-for="item in PRIMARY_NAV" :key="item.to" :to="item.to"
          class="yq-nav__link" :class="{ 'is-active': isNavActive(item, route.path) }">
          <Icon :name="item.icon" :size="21" /><span>{{ t(item.label) }}</span>
        </RouterLink>
      </nav>
      <div class="yq-planned">
        <p>{{ t('nav.futureTitle') }}</p>
        <div v-for="item in PLANNED_NAV" :key="item.label" class="yq-nav__link is-disabled" aria-disabled="true">
          <Icon :name="item.icon" :size="21" /><span>{{ t(item.label) }}</span><em>{{ t('nav.comingSoon') }}</em>
        </div>
      </div>
      <nav class="yq-nav yq-nav--bottom">
        <RouterLink v-for="item in SECONDARY_NAV" :key="item.to" :to="item.to"
          class="yq-nav__link" :class="{ 'is-active': isNavActive(item, route.path) }">
          <Icon :name="item.icon" :size="21" /><span>{{ t(item.label) }}</span>
        </RouterLink>
      </nav>
      <div v-if="userName" class="yq-user">
        <span class="yq-avatar">{{ initials(userName) }}</span>
        <span class="yq-user__name" data-testid="yq-current-user">{{ t('nav.currentUser', { name: userName }) }}</span>
        <button type="button" class="yq-logout" data-testid="yq-logout"
          :aria-label="t('settings.logout')" @click="handleLogout">{{ t('settings.logout') }}</button>
      </div>
    </aside>

    <div class="yq-main">
      <header class="yq-topbar">
        <RouterLink to="/" class="yq-topbar__brand" :aria-label="BRAND.brandName">
          <BrandMark variant="app" :size="26" />
        </RouterLink>
        <button v-if="canGoBack" type="button" class="yq-icon-btn" aria-label="返回" @click="router.back()"><Icon name="chevronLeft" :size="20" /></button>
        <span class="yq-topbar__title">{{ pageTitle }}</span>
        <RouterLink to="/search" class="yq-search" :aria-label="t('nav.openSearch')">
          <Icon name="search" :size="18" /><span>{{ t('search.placeholder') }}</span>
        </RouterLink>
        <div v-if="familyName" class="yq-family-switch">
          <button type="button" class="yq-topbar__family" data-testid="yq-family-switch"
            :aria-label="t('nav.switchFamily')" :aria-expanded="familyMenuOpen" @click="familyMenuOpen = !familyMenuOpen">
            {{ familyName }}<Icon name="chevronDown" :size="14" />
          </button>
          <div v-if="familyMenuOpen" class="yq-family-menu" role="menu">
            <p class="yq-family-menu__head"><b>{{ familyName }}</b><span>{{ roleLabel }}</span></p>
            <RouterLink to="/about" role="menuitem" @click="familyMenuOpen = false">{{ t('settings.familyMembers') }}</RouterLink>
            <RouterLink to="/about" role="menuitem" @click="familyMenuOpen = false">{{ t('settings.familyInvite') }}</RouterLink>
            <RouterLink to="/about" role="menuitem" @click="familyMenuOpen = false">{{ t('settings.switchFamily') }}</RouterLink>
            <RouterLink to="/yingqin/settings" role="menuitem" @click="familyMenuOpen = false">{{ t('nav.settings') }}</RouterLink>
          </div>
        </div>
        <span class="yq-topbar__spacer" />
        <RouterLink to="/search" class="yq-icon-btn yq-search-icon" :aria-label="t('nav.openSearch')">
          <Icon name="search" :size="20" />
        </RouterLink>
        <button type="button" class="yq-icon-btn is-disabled" disabled
          :aria-label="t('nav.notificationsPlanned')" :title="t('nav.notificationsPlanned')"><Icon name="bell" :size="20" /></button>
        <button type="button" class="yq-icon-btn"
          :aria-label="theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark')" @click="toggleTheme">
          <Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="20" />
        </button>
        <button v-if="userName" type="button" class="yq-logout yq-logout--top" data-testid="yq-logout"
          :aria-label="t('settings.logout')" @click="handleLogout">{{ t('settings.logout') }}</button>
        <RouterLink to="/about" class="yq-avatar" data-testid="yq-current-user"
          :aria-label="userName ? t('nav.currentUser', { name: userName }) : t('nav.account')">{{ initials(userName) }}</RouterLink>
      </header>
      <main class="yq-content"><slot /></main>
    </div>

    <!-- 手机底栏（原稿）：首页/相册/中央悬浮 AI/记忆/我的 -->
    <nav class="yq-tabbar" :aria-label="t('nav.home')">
      <RouterLink v-for="tab in MOBILE_TABS" :key="tab.to" :to="tab.to"
        class="yq-tab" :class="{ 'is-active': isNavActive(tab, route.path), 'is-center': tab.center }"
        :aria-label="t(tab.label)">
        <span v-if="tab.center" class="yq-tab__fab"><Icon :name="tab.icon" :size="24" /></span>
        <Icon v-else :name="tab.icon" :size="22" /><span>{{ t(tab.label) }}</span>
      </RouterLink>
    </nav>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BrandMark from '../components/BrandMark.vue'
import Icon from '../components/Icon.vue'
import BRAND from '../brand.js'
import { theme, toggleTheme } from '../theme.js'
import { t } from '../i18n/index.js'
import { PRIMARY_NAV, SECONDARY_NAV, PLANNED_NAV, MOBILE_TABS, isNavActive, initials } from './nav.js'
import storage from '@/utils/storage'
import { authAPI, familyAPI } from '@/utils/api'
import { createLogoutHandler } from './logout.js'
import { createShellIdentity } from './shellIdentity.js'

const route = useRoute()
const router = useRouter()
const handleLogout = createLogoutHandler({
  logout: () => authAPI.logout(),
  replace: (to) => router.replace(to),
  push: (to) => router.push(to)
})
const idState = reactive({ familyName: '', role: '', userName: '' })
const identity = createShellIdentity({ loadFamily: () => familyAPI.get(), currentUser: () => storage.currentUser(), state: idState })
const familyName = computed(() => idState.familyName)
const userName = computed(() => idState.userName)
const roleLabel = computed(() => (idState.role === 'owner' ? t('role.owner') : t('role.member')))
const pageTitle = computed(() => route.meta?.title || t('nav.home'))
const familyMenuOpen = ref(false)
watch(() => route.path, () => { familyMenuOpen.value = false })
const canGoBack = computed(() => !['/', '/yingqin/albums', '/yingqin/memory', '/yingqin/me'].includes(route.path))
let unsubscribe = null
onMounted(() => {
  identity.refresh()
  // 家庭切换/退出/账号切换：立即清空旧家庭名/角色/头像并按新作用域重载
  unsubscribe = storage.onSessionInvalidated(() => { identity.invalidate() })
})
onUnmounted(() => { if (unsubscribe) unsubscribe() })
</script>

<style scoped>
.yq-shell{display:flex;min-height:100vh;background:var(--c-warm)}
.yq-side{display:none}
.yq-main{flex:1;min-width:0;display:flex;flex-direction:column}
.yq-topbar{position:sticky;top:0;z-index:var(--z-topbar);display:flex;align-items:center;gap:10px;
  min-height:56px;padding:env(safe-area-inset-top) 16px 0;background:var(--c-surface);
  border-bottom:1px solid var(--c-line)}
.yq-topbar__title{font-weight:var(--fw-semibold);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.yq-topbar__spacer{flex:1}
.yq-family-switch{position:relative;flex:none}
.yq-topbar__family{display:inline-flex;align-items:center;gap:3px;border:0;background:transparent;cursor:pointer;color:var(--c-ink-2);font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:180px;min-height:44px;padding:0 6px}
.yq-family-menu{position:absolute;right:0;top:calc(100% + 8px);z-index:60;width:248px;padding:8px;background:var(--c-surface);border:1px solid var(--c-line);border-radius:18px;box-shadow:0 18px 44px rgba(80,26,40,.16)}
.yq-family-menu__head{display:flex;flex-direction:column;gap:2px;margin:0;padding:10px 12px;border-bottom:1px solid var(--c-line)}
.yq-family-menu__head span{color:var(--c-ink-3);font-size:12.5px}
.yq-family-menu a{display:flex;align-items:center;min-height:44px;padding:0 12px;border-radius:12px;color:var(--c-ink);text-decoration:none;font-size:14.5px}
.yq-family-menu a:hover{background:var(--c-burgundy-100);color:var(--c-burgundy-800)}
.yq-search{display:none}
.yq-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;
  border:0;border-radius:var(--r-btn);background:transparent;color:var(--c-ink-2);cursor:pointer;text-decoration:none}
.yq-avatar{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:none;
  border-radius:50%;background:var(--c-burgundy-100);color:var(--c-burgundy-800);
  font-weight:var(--fw-semibold);text-decoration:none}
.yq-logout{flex:none;border:1px solid var(--c-line);background:transparent;color:var(--c-burgundy-800);
  border-radius:999px;padding:0 14px;min-height:44px;font-size:13.5px;font-weight:var(--fw-semibold);cursor:pointer}
.yq-logout:hover{background:var(--c-burgundy-100)}
.yq-content{flex:1;min-width:0;padding-bottom:calc(var(--tabbar-h) + env(safe-area-inset-bottom))}
.yq-tabbar{position:fixed;left:0;right:0;bottom:0;z-index:var(--z-dock);display:flex;
  background:var(--c-surface);border-top:1px solid var(--c-line);
  padding-bottom:env(safe-area-inset-bottom)}
.yq-tab{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;
  min-height:var(--tabbar-h);color:var(--c-ink-3);text-decoration:none;font-size:12px}
.yq-tab.is-active{color:var(--c-burgundy-800);font-weight:var(--fw-semibold)}
.yq-tab.is-center{position:relative}
.yq-tab__fab{display:inline-flex;align-items:center;justify-content:center;width:52px;height:52px;margin-top:-26px;
  border-radius:50%;background:var(--c-burgundy-800);color:#FAF7F3;box-shadow:0 8px 20px rgba(80,26,40,.32);
  border:3px solid var(--c-surface)}
@media (min-width:1024px){
  .yq-side{display:flex;flex-direction:column;width:var(--sidebar-w);flex:none;position:sticky;top:0;
    height:100vh;overflow-y:auto;padding:30px 18px 20px;background:var(--c-sidebar);
    border-right:1px solid var(--c-line)}
  .yq-brand{display:flex;align-items:center;gap:12px;text-decoration:none;color:var(--c-ink);padding:0 6px;margin-bottom:38px;min-height:44px}
  .yq-wordmark{font-size:var(--fs-brand);font-weight:var(--fw-semibold);letter-spacing:var(--tracking-tight);
    display:flex;align-items:baseline;gap:8px}
  .yq-wordmark small{font-size:var(--fs-aux);color:var(--c-burgundy-700);font-weight:var(--fw-medium)}
  .yq-family{display:flex;align-items:center;gap:10px;padding:12px;margin-bottom:16px;
    background:var(--c-burgundy-50);border:1px solid var(--c-burgundy-100);border-radius:var(--r-card)}
  .yq-family__badge{display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;flex:none;
    border-radius:12px;background:var(--c-burgundy-800);color:#FAF7F3;font-weight:var(--fw-semibold)}
  .yq-family__text{display:flex;flex-direction:column;min-width:0}
  .yq-family__text strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .yq-family__text small{color:var(--c-ink-3)}
  .yq-nav{display:flex;flex-direction:column;gap:2px}
  .yq-nav__link{display:flex;align-items:center;gap:14px;min-height:46px;padding:13px 15px;
    border-radius:14px;color:var(--c-ink-2);text-decoration:none;font-size:var(--fs-nav)}
  .yq-nav__link:hover{background:var(--c-field)}
  .yq-nav__link.is-active{background:var(--c-burgundy-100);color:var(--c-burgundy-800);font-weight:var(--fw-semibold)}
  .yq-nav__link.is-disabled{color:var(--c-ink-3);cursor:default}
  .yq-nav__link em{margin-left:auto;font-style:normal;font-size:12px;color:var(--c-gold)}
  .yq-planned{margin-top:20px}
  .yq-planned p{margin:0 12px 6px;font-size:12px;letter-spacing:.12em;color:var(--c-ink-3)}
  .yq-nav--bottom{margin-top:auto;padding-top:16px;border-top:1px solid var(--c-line)}
  .yq-topbar{height:74px;min-height:74px;padding:0 44px;gap:18px}
  .yq-topbar__title{display:none}
  .yq-search-icon{display:none}
  .yq-search{display:flex;align-items:center;gap:10px;flex:1;max-width:520px;
    background:var(--c-field);border-radius:999px;padding:11px 18px;color:var(--c-ink-3);
    font-size:14.5px;text-decoration:none;min-height:44px}
  .yq-search span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .yq-icon-btn{width:42px;height:42px;border-radius:50%}
  .yq-topbar__brand{display:none}
  .yq-logout--top{display:none}
  .yq-user{display:flex;align-items:center;gap:10px;margin-top:16px;padding:12px 6px 0;border-top:1px solid var(--c-line)}
  .yq-user__name{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--c-ink-2);font-size:13.5px}
  .yq-content{padding-bottom:0}
  .yq-tabbar{display:none}
}
</style>
