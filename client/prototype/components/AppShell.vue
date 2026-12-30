<template>
  <div class="shell">
    <!-- R51.1 · 首页桌面视口使用 Muse 源码移植外壳；其余页面与移动端保持现有外壳 -->
    <MuseDesktopShell v-if="museShell" />

    <template v-else>
    <!-- ====================== 桌面端左侧导航（>=1024px） ====================== -->
    <aside class="sidebar" :aria-label="$t('nav.home')">
      <router-link to="/" class="side-brand" :aria-label="BRAND.brandName">
        <BrandMark variant="light" :size="34" :aria-label="BRAND.brandName" />
        <span class="side-wordmark">{{ BRAND.brandName }}</span>
      </router-link>

      <button type="button" class="family-card" @click="state.familySwitchOpen = true">
        <span class="family-card__badge">{{ initials(familyName) }}</span>
        <span class="family-card__text">
          <strong>{{ familyName }}</strong>
          <small>{{ roleLabel }}</small>
        </span>
        <Icon name="chevronDown" :size="16" />
      </button>

      <nav class="side-nav">
        <router-link
          v-for="item in primaryNav"
          :key="item.to"
          :to="item.to"
          class="side-link"
          :class="{ 'is-active': isActive(item) }"
        >
          <Icon :name="item.icon" :size="23" />
          <span>{{ $t(item.label) }}</span>
        </router-link>
      </nav>

      <div class="side-future">
        <p class="side-future__title">{{ $t('nav.futureTitle') }}</p>
        <div
          v-for="item in futureNav"
          :key="item.label"
          class="side-link is-disabled"
          aria-disabled="true"
        >
          <Icon :name="item.icon" :size="23" />
          <span>{{ $t(item.label) }}</span>
          <em>{{ $t('nav.comingSoon') }}</em>
        </div>
      </div>

      <div class="side-spacer"></div>

      <nav class="side-bottom">
        <router-link to="/trash" class="side-link" :class="{ 'is-active': route.path === '/trash' }">
          <Icon name="trash" :size="23" />
          <span>{{ $t('nav.trash') }}</span>
        </router-link>
        <router-link to="/settings" class="side-link" :class="{ 'is-active': route.path === '/settings' && route.hash !== '#account' }">
          <Icon name="settings" :size="23" />
          <span>{{ $t('nav.settings') }}</span>
        </router-link>
        <router-link to="/settings#account" class="side-link" :class="{ 'is-active': route.path === '/settings' && route.hash === '#account' }">
          <span class="avatar side-avatar">{{ initials(userName) }}</span>
          <span>{{ $t('nav.account') }}</span>
        </router-link>
      </nav>
    </aside>

    <!-- ====================== 主区域 ====================== -->
    <div class="main">
      <!-- 桌面端顶部工具栏 -->
      <header class="topbar">
        <div class="topbar__left">
          <span class="topbar__title">{{ $t(route.meta.titleKey || 'nav.home') }}</span>
        </div>
        <div class="topbar__right">
          <button type="button" class="topbar-search" @click="state.searchOpen = true">
            <Icon name="search" :size="17" />
            <span>{{ $t('search.placeholder') }}</span>
          </button>
          <button type="button" class="icon-btn" :aria-label="themeLabel" @click="toggleTheme"><Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="20" /></button>
          <div class="account-wrap">
            <button
              type="button"
              class="account-trigger"
              :aria-label="$t('nav.openAccount')"
              :aria-expanded="accountMenuOpen"
              @click.stop="accountMenuOpen = !accountMenuOpen"
            >
              <span class="avatar avatar--md">{{ initials(userName) }}</span>
            </button>
            <div v-if="accountMenuOpen" class="account-menu" role="menu" @click.stop>
              <div class="account-menu__head">
                <strong>{{ userName }}</strong>
                <span>@{{ state.user?.username }}</span>
              </div>
              <hr class="divider" />
              <router-link to="/settings#account" class="account-menu__item" role="menuitem" @click="accountMenuOpen = false">
                <Icon name="user" :size="17" />
                <span>{{ $t('nav.account') }}</span>
              </router-link>
              <router-link to="/settings" class="account-menu__item" role="menuitem" @click="accountMenuOpen = false">
                <Icon name="settings" :size="17" />
                <span>{{ $t('nav.settings') }}</span>
              </router-link>
              <hr class="divider" />
              <button type="button" class="account-menu__item account-menu__item--danger" role="menuitem" @click="askLogout">
                <Icon name="logout" :size="17" />
                <span>{{ $t('settings.logout') }}</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      <!-- 移动端顶部栏 -->
      <header class="m-header">
        <div class="m-header__side">
          <button
            v-if="mobileBack"
            type="button"
            class="icon-btn"
            :aria-label="$t('common.back')"
            @click="goMobileBack"
          >
            <Icon name="arrowLeft" :size="21" />
          </button>
          <router-link v-else to="/" class="m-header__brand" :aria-label="BRAND.brandName">
            <BrandMark variant="app" :size="26" />
          </router-link>
        </div>
        <div class="m-header__center">
          <template v-if="isHome">
            <span class="m-wordmark">{{ BRAND.brandName }}</span>
            <button type="button" class="m-family" @click="state.familySwitchOpen = true">
              <span>{{ familyName }}</span>
              <Icon name="chevronDown" :size="14" />
            </button>
          </template>
          <span v-else class="m-header__title">{{ $t(route.meta.titleKey || 'nav.home') }}</span>
        </div>
        <div class="m-header__side m-header__side--end">
          <button type="button" class="icon-btn" :aria-label="$t('nav.openSearch')" @click="state.searchOpen = true">
            <Icon name="search" :size="21" />
          </button>
          <router-link
            v-if="!isHome"
            to="/settings#account"
            class="m-header__me"
            :aria-label="$t('nav.account')"
          >
            <span class="avatar avatar--sm">{{ initials(userName) }}</span>
          </router-link>
        </div>
      </header>

      <!-- 移动端下拉刷新（触屏下拉出现，松手刷新当前家庭数据） -->
      <div
        v-if="pullHeight > 0"
        class="m-pull"
        :class="{ 'is-refreshing': pullRefreshing }"
        :style="{ height: `${pullHeight}px` }"
        role="status"
        aria-live="polite"
      >
        <span v-if="pullRefreshing" class="spinner"></span>
        <Icon v-else name="refresh" :size="15" :style="{ transform: `rotate(${Math.min(180, pullDistance * 2.6)}deg)` }" />
        <span>{{ pullLabel }}</span>
      </div>

      <main class="content">
        <router-view v-slot="{ Component }">
          <!-- workspaceEpoch 变化（切家庭/退出/会话失效）重挂载页面，彻底清旧预览/搜索/选择 -->
          <component :is="Component" :key="`${state.workspaceEpoch}:${route.path}`" />
        </router-view>
      </main>
    </div>

    <!-- 移动端底部导航（四项：首页 / 相册 / 记忆 / 我的；AI 未开放不占位） -->
    <nav class="m-tabbar" :aria-label="$t('nav.mobileMemory')">
      <router-link
        v-for="tab in mobileTabs"
        :key="tab.key"
        :to="tab.to"
        class="m-tab"
        :class="{ 'is-active': isTabActive(tab) }"
      >
        <Icon :name="tab.icon" :size="22" :stroke-width="isTabActive(tab) ? 1.9 : 1.5" />
        <span>{{ $t(tab.label) }}</span>
      </router-link>
    </nav>
    </template>

    <!-- 全局浮层 -->
    <SearchOverlay />
    <FamilySwitchModal />
    <InviteModal />
    <UploadPanel />
    <UploadDock />
    <ConfirmDialog
      :open="logoutConfirmOpen"
      :title="$t('settings.logoutConfirmTitle')"
      :desc="$t('settings.logoutConfirmDesc')"
      :confirm-text="$t('settings.logout')"
      tone="danger"
      :busy="loggingOut"
      @cancel="logoutConfirmOpen = false"
      @confirm="doLogout"
    />
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BRAND from '../brand.js'
import BrandMark from './BrandMark.vue'
import Icon from './Icon.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import SearchOverlay from './SearchOverlay.vue'
import FamilySwitchModal from './FamilySwitchModal.vue'
import InviteModal from './InviteModal.vue'
import UploadPanel from './UploadPanel.vue'
import UploadDock from './UploadDock.vue'
import { state, logout, refreshWorkspace } from '../lib/store.js'
import { initials } from '../lib/format.js'
import { toast } from '../lib/toast.js'
import { usePullToRefresh } from '../lib/pullRefresh.js'
import { t } from '../i18n/index.js'
import { theme, toggleTheme } from '../lib/theme.js'
import MuseDesktopShell from '../muse/MuseDesktopShell.vue'
const themeLabel = computed(() => theme.value === 'dark' ? '浅色主题' : '深色主题')

const route = useRoute()
const router = useRouter()

const accountMenuOpen = ref(false)
const logoutConfirmOpen = ref(false)
const loggingOut = ref(false)

const primaryNav = [
  { to: '/', icon: 'home', label: 'nav.home' },
  { to: '/albums', icon: 'photos', label: 'nav.albums' },
  { to: '/members', icon: 'users', label: 'nav.members' },
  { to: '/graph', icon: 'tree', label: 'nav.graph' },
  { to: '/capsule', icon: 'hourglass', label: 'nav.capsule' },
  { to: '/archive', icon: 'archive', label: 'nav.archive' }
]

const futureNav = [
  { icon: 'sparkle', label: 'nav.futureAi' },
  { icon: 'edit', label: 'nav.futureStories' },
  { icon: 'image', label: 'nav.futureMemories' }
]

const mobileTabs = [
  { key: 'home', to: '/', icon: 'home', label: 'nav.home' },
  { key: 'albums', to: '/albums', icon: 'photos', label: 'nav.albums' },
  { key: 'ai', to: '/memory', icon: 'sparkle', label: 'nav.futureAi', planned: true },
  { key: 'memory', to: '/memory', icon: 'hourglass', label: 'nav.mobileMemory' },
  { key: 'me', to: '/settings', icon: 'user', label: 'nav.mobileMe' }
]

const isHome = computed(() => route.name === 'home')
const userName = computed(() => state.user?.displayName || state.user?.username || '')
const familyName = computed(() => state.family?.name || t('settings.family'))
const roleLabel = computed(() => (state.role === 'owner' ? t('role.owner') : t('role.member')))
/* 下拉刷新：仅移动端视口生效 */
const isMobileViewport = ref(typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches)
function updateViewport() {
  isMobileViewport.value = typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches
}
/* 首页 + 桌面视口才启用 Muse 外壳（移动端与其它页面在后续页面移植前保持现有外壳） */
const museShell = computed(() => isHome.value && !isMobileViewport.value)

const {
  distance: pullDistance,
  refreshing: pullRefreshing,
  threshold: pullThreshold
} = usePullToRefresh(() => refreshWorkspace(), { enabled: () => isMobileViewport.value })
const pullHeight = computed(() => (pullRefreshing.value ? 48 : Math.max(0, pullDistance.value)))
const pullLabel = computed(() => {
  if (pullRefreshing.value) return t('common.pullRefreshing')
  if (pullDistance.value >= pullThreshold) return t('common.pullRelease')
  return t('common.pullHint')
})

const mobileBack = computed(() => {
  if (isHome.value) return false
  if (route.name === 'album') return '/albums'
  if (['members', 'graph', 'capsule', 'archive', 'trash'].includes(route.name)) return '/memory'
  return ''
})

function goMobileBack() {
  if (mobileBack.value) router.push(mobileBack.value)
}

function isActive(item) {
  if (item.to === '/') return route.path === '/'
  return route.path === item.to || route.path.startsWith(`${item.to}/`)
}

function isTabActive(tab) {
  if (tab.key === 'home') return route.name === 'home'
  if (tab.key === 'albums') return route.path.startsWith('/albums')
  if (tab.key === 'memory') return ['memory', 'members', 'graph', 'capsule', 'archive', 'trash'].includes(route.name)
  if (tab.key === 'me') return route.name === 'settings'
  return false
}

function askLogout() {
  accountMenuOpen.value = false
  logoutConfirmOpen.value = true
}

async function doLogout() {
  if (loggingOut.value) return
  loggingOut.value = true
  cancelAllTransient()
  await logout()
  loggingOut.value = false
  logoutConfirmOpen.value = false
  toast(t('settings.logoutDone'), 'success')
  router.replace({ name: 'login' })
}

function cancelAllTransient() {
  state.searchOpen = false
  state.inviteOpen = false
  state.familySwitchOpen = false
  state.uploadPanelOpen = false
}

function onDocumentClick() {
  accountMenuOpen.value = false
}

function onKeydown(event) {
  const target = event.target
  const tag = target && target.tagName ? target.tagName.toUpperCase() : ''
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable
  if ((event.key === 'k' && (event.metaKey || event.ctrlKey)) || (event.key === '/' && !typing)) {
    if (state.searchOpen) return
    event.preventDefault()
    state.searchOpen = true
  }
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick)
  window.addEventListener('keydown', onKeydown)
  updateViewport()
  window.addEventListener('resize', updateViewport)
})

onUnmounted(() => {
  document.removeEventListener('click', onDocumentClick)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('resize', updateViewport)
})

watch(() => route.path, () => {
  accountMenuOpen.value = false
})
</script>

<style scoped>
.shell {
  min-height: 100vh;
  background: var(--c-bg);
}

/* ============================ Sidebar ============================ */

.sidebar {
  position: fixed;
  inset: 0 auto 0 0;
  z-index: var(--z-sidebar);
  width: var(--sidebar-w);
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 22px 14px 16px;
  background: var(--c-sidebar);
  color: var(--c-ink);
  border-right: 1px solid var(--c-line);
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
}

.side-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 2px 10px 18px;
  color: #fff;
}

.side-wordmark {
  font-size: var(--fs-brand);
  font-weight: var(--fw-semibold);
  letter-spacing: -0.02em;
  line-height: 1;
  color: var(--c-burgundy-800);
}

.family-card {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 10px;
  margin-bottom: 12px;
  border-radius: var(--r-card);
  border: 1px solid var(--c-line);
  background: var(--c-field);
  color: var(--c-ink);
  text-align: left;
  transition: background-color var(--dur-1) var(--ease);
}

.family-card:hover {
  background: var(--c-burgundy-100);
}

.family-card__badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--c-burgundy-100);
  color: var(--c-burgundy-800);
  font-size: 15px;
  font-weight: var(--fw-semibold);
  flex: none;
}

.family-card__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  line-height: 1.35;
}

.family-card__text strong {
  font-size: 15px;
  font-weight: var(--fw-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.family-card__text small {
  font-size: 12px;
  color: var(--c-ink-2);
}

.family-card :deep(.icon) {
  color: var(--c-ink-2);
}

.side-nav,
.side-bottom {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.side-link {
  display: flex;
  align-items: center;
  gap: 12px;
  height: 48px;
  padding: 0 12px;
  border-radius: var(--r-btn);
  font-size: var(--fs-nav);
  color: var(--c-ink-2);
  transition: background-color var(--dur-1) var(--ease), color var(--dur-1) var(--ease);
}

.side-link:hover {
  background: var(--c-field);
  color: var(--c-ink);
}

.side-link.is-active {
  background: var(--c-burgundy-100);
  color: var(--c-burgundy-800);
  font-weight: var(--fw-semibold);
}

.side-link.is-active :deep(.icon) {
  color: var(--c-burgundy-800);
}

.side-link.is-disabled {
  color: var(--c-ink-3);
  cursor: default;
  user-select: none;
}

.side-link.is-disabled:hover {
  background: transparent;
  color: var(--c-ink-3);
}

.side-link em {
  margin-left: auto;
  font-style: normal;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--c-line);
  color: var(--c-ink-3);
}

.side-future {
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--c-line);
}

.side-future__title {
  padding: 0 12px 8px;
  font-size: 11px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--c-ink-3);
}

.side-spacer {
  flex: 1;
  min-height: 16px;
}

.side-bottom {
  padding-top: 12px;
  border-top: 1px solid var(--c-line);
}

.side-avatar {
  width: 22px;
  height: 22px;
  font-size: 11px;
  margin: 0 0 0 -1px;
}

/* ============================ Main / Topbar ============================ */

.main {
  margin-left: var(--sidebar-w);
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

.topbar {
  position: sticky;
  top: 0;
  z-index: var(--z-topbar);
  height: var(--topbar-h);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-4);
  padding: 0 36px;
  background: rgba(248, 248, 247, 0.88);
  backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--c-line);
}

.topbar__title {
  font-size: 16px;
  font-weight: var(--fw-semibold);
  letter-spacing: -0.01em;
  color: var(--c-ink);
}

.topbar__right {
  display: flex;
  align-items: center;
  gap: var(--s-3);
}

.topbar-search {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: 248px;
  height: 38px;
  padding: 0 12px;
  border-radius: var(--r-btn);
  border: 1px solid var(--c-line);
  background: var(--c-surface);
  color: var(--c-ink-3);
  font-size: var(--fs-aux);
  transition: border-color var(--dur-1) var(--ease), color var(--dur-1) var(--ease);
}

.topbar-search:hover {
  border-color: var(--c-ink-3);
  color: var(--c-ink-2);
}

.topbar-search span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.account-wrap {
  position: relative;
}

.account-trigger {
  display: inline-flex;
  border-radius: 50%;
  transition: box-shadow var(--dur-1) var(--ease);
}

.account-trigger:hover {
  box-shadow: 0 0 0 3px rgba(80, 26, 40, 0.1);
}

.account-menu {
  position: absolute;
  top: calc(100% + 10px);
  right: 0;
  width: 224px;
  padding: 8px;
  background: var(--c-surface);
  border: 1px solid var(--c-line);
  border-radius: var(--r-card);
  box-shadow: var(--shadow-2);
  z-index: calc(var(--z-topbar) + 5);
}

.account-menu__head {
  display: flex;
  flex-direction: column;
  padding: 6px 10px 8px;
  line-height: 1.4;
}

.account-menu__head strong {
  font-size: 14px;
  font-weight: var(--fw-semibold);
}

.account-menu__head span {
  font-size: 12px;
  color: var(--c-ink-3);
}

.account-menu .divider {
  margin: 4px 0;
}

.account-menu__item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 38px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 14px;
  color: var(--c-ink);
  text-align: left;
  transition: background-color var(--dur-1) var(--ease);
}

.account-menu__item:hover {
  background: var(--c-bg);
}

.account-menu__item--danger {
  color: var(--c-danger);
}

.content {
  flex: 1;
  padding: 32px 36px 64px;
}

/* ============================ Mobile header / tabbar ============================ */

.m-header,
.m-tabbar {
  display: none;
}

@media (max-width: 1023px) {
  .sidebar,
  .topbar {
    display: none;
  }

  .main {
    margin-left: 0;
    padding-top: calc(52px + env(safe-area-inset-top));
    padding-bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom) + 8px);
  }

  .content {
    padding: 18px 16px 28px;
  }

  .m-pull {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    overflow: hidden;
    font-size: var(--fs-aux);
    color: var(--c-ink-2);
    transition: height var(--dur-1) var(--ease);
    background: var(--c-bg);
  }

  .m-pull.is-refreshing {
    color: var(--c-burgundy-800);
  }

  .m-pull .icon {
    transition: transform var(--dur-1) var(--ease);
  }

  .m-header {
    display: flex;
    align-items: center;
    gap: 8px;
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: var(--z-topbar);
    height: calc(52px + env(safe-area-inset-top));
    padding: env(safe-area-inset-top) 8px 0;
    background: rgba(248, 248, 247, 0.94);
    backdrop-filter: blur(14px);
    border-bottom: 1px solid var(--c-line);
  }

  .m-header__side {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 84px;
  }

  .m-header__side--end {
    justify-content: flex-end;
    gap: 0;
    padding-right: 4px;
  }

  .m-header__brand {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
  }

  .m-header__center {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
  }

  .m-wordmark {
    font-size: 20px;
    font-weight: var(--fw-semibold);
    letter-spacing: -0.02em;
    line-height: 1;
  }

  .m-family {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    max-width: 120px;
    height: 30px;
    padding: 0 8px;
    border-radius: 8px;
    background: var(--c-burgundy-50);
    color: var(--c-burgundy-800);
    font-size: 13px;
    font-weight: var(--fw-medium);
  }

  .m-family span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .m-header__title {
    font-size: 17px;
    font-weight: var(--fw-semibold);
    letter-spacing: -0.01em;
    color: var(--c-ink);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .m-header__me {
    display: inline-flex;
    padding: 6px;
  }

  .m-tabbar {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: var(--z-sidebar);
    height: calc(var(--tabbar-h) + env(safe-area-inset-bottom));
    padding-bottom: env(safe-area-inset-bottom);
    background: rgba(255, 255, 255, 0.96);
    backdrop-filter: blur(14px);
    border-top: 1px solid var(--c-line);
  }

  .m-tab {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    font-size: 11px;
    line-height: 1.2;
    color: var(--c-ink-3);
    transition: color var(--dur-1) var(--ease);
  }

  .m-tab.is-active {
    color: var(--c-burgundy-800);
    font-weight: var(--fw-medium);
  }
}
</style>
