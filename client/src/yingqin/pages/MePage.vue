<template>
  <!-- M10 个人中心（手机底栏「我的」）：真实账号/家庭信息与既有功能入口；
       退出复用安全退出逻辑。未实现能力不展示为已上线。 -->
  <div class="yq-me">
    <header class="yq-me__head">
      <span class="yq-me__avatar">{{ initials(userName) }}</span>
      <div>
        <h1 data-testid="yq-current-user">{{ userName ? t('nav.currentUser', { name: userName }) : t('nav.account') }}</h1>
        <p v-if="familyName">{{ familyName }} · {{ roleLabel }}</p>
      </div>
    </header>
    <nav class="yq-me__list">
      <RouterLink v-for="item in ENTRIES" :key="item.to" :to="item.to" class="yq-me__row">
        <Icon :name="item.icon" :size="21" /><span>{{ t(item.label) }}</span><span class="yq-me__chev">›</span>
      </RouterLink>
      <button type="button" class="yq-me__row is-button" @click="toggleTheme">
        <Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="21" />
        <span>{{ theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark') }}</span>
      </button>
      <button type="button" class="yq-me__row is-button is-logout" data-testid="yq-logout"
        :aria-label="t('settings.logout')" @click="handleLogout">
        <Icon name="users" :size="21" /><span>{{ t('settings.logout') }}</span>
      </button>
    </nav>
    <p class="yq-me__brand">{{ BRAND.brandName }} {{ BRAND.brandChineseName }} · {{ BRAND.brandTaglineZh }}</p>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, reactive } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'
import BRAND from '../brand.js'
import { theme, toggleTheme } from '../theme.js'
import { t } from '../i18n/index.js'
import { initials } from '../shell/nav.js'
import { createLogoutHandler } from '../shell/logout.js'
import { createShellIdentity } from '../shell/shellIdentity.js'
import storage from '@/utils/storage'
import { authAPI, familyAPI } from '@/utils/api'

const ENTRIES = Object.freeze([
  { to: '/yingqin/settings', icon: 'archive', label: 'nav.settings' },
  { to: '/about', icon: 'users', label: 'nav.members' },
  { to: '/yingqin/albums', icon: 'photos', label: 'nav.albums' },
  { to: '/interview', icon: 'sparkle', label: 'nav.interview' },
  { to: '/archive', icon: 'archive', label: 'nav.archive' },
  { to: '/search', icon: 'search', label: 'nav.search' },
  { to: '/yingqin/albums/trash', icon: 'trash', label: 'nav.trash' }
])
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
let unsubscribe = null
onMounted(() => { identity.refresh(); unsubscribe = storage.onSessionInvalidated(() => identity.invalidate()) })
onUnmounted(() => { if (unsubscribe) unsubscribe() })
</script>

<style scoped>
.yq-me{padding:22px 18px 32px;max-width:720px;margin:0 auto}
.yq-me__head{display:flex;align-items:center;gap:16px;padding:20px;background:var(--c-surface);
  border:1px solid var(--c-line);border-radius:var(--r-card);margin-bottom:16px}
.yq-me__avatar{display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;flex:none;
  border-radius:50%;background:var(--c-burgundy-100);color:var(--c-burgundy-800);font-size:22px;font-weight:var(--fw-semibold)}
.yq-me__head h1{margin:0;font-size:19px}
.yq-me__head p{margin:4px 0 0;color:var(--c-ink-3)}
.yq-me__list{display:flex;flex-direction:column;background:var(--c-surface);border:1px solid var(--c-line);border-radius:var(--r-card);overflow:hidden}
.yq-me__row{display:flex;align-items:center;gap:14px;min-height:54px;padding:0 18px;color:var(--c-ink);
  text-decoration:none;border-bottom:1px solid var(--c-line);font-size:15.5px}
.yq-me__row:last-child{border-bottom:0}
.yq-me__row span{flex:1}
.yq-me__chev{flex:none;color:var(--c-ink-3)}
.yq-me__row.is-button{width:100%;background:transparent;border-top:0;border-left:0;border-right:0;cursor:pointer;text-align:left}
.yq-me__row.is-logout{color:var(--c-burgundy-800);font-weight:var(--fw-semibold)}
.yq-me__brand{text-align:center;color:var(--c-ink-3);font-size:13px;margin-top:20px}
@media (min-width:1024px){.yq-me{padding:36px 44px}}
</style>
