<template>
  <!-- M11 设置中心：只聚合真实已有功能，未实现能力不做假按钮 -->
  <div class="yq-settings">
    <h1>{{ t('settings.title') }}</h1>
    <p class="yq-settings__sub">{{ t('settings.subtitle') }}</p>
    <section class="yq-settings__card">
      <h2>{{ t('settings.account') }}</h2>
      <div class="yq-settings__row"><span>{{ t('settings.displayName') }}</span><b data-testid="yq-current-user">{{ userName || '—' }}</b></div>
      <div class="yq-settings__row"><span>{{ t('settings.family') }}</span><b>{{ familyName || '—' }}</b></div>
      <div class="yq-settings__row"><span>{{ t('settings.role') }}</span><b>{{ roleLabel }}</b></div>
    </section>
    <section class="yq-settings__card">
      <h2>{{ t('settings.language') }}</h2>
      <button type="button" class="yq-settings__row is-btn" @click="switchLocale('zh-CN')"><span>{{ t('settings.languageZh') }}</span><b v-if="locale === 'zh-CN'">✓</b></button>
      <button type="button" class="yq-settings__row is-btn" @click="switchLocale('en-US')"><span>{{ t('settings.languageEn') }}</span><b v-if="locale === 'en-US'">✓</b></button>
      <button type="button" class="yq-settings__row is-btn" @click="toggleTheme">
        <span>{{ theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark') }}</span>
      </button>
    </section>
    <nav class="yq-settings__card">
      <RouterLink v-for="item in ENTRIES" :key="item.key" :to="item.to" class="yq-settings__row is-link">
        <span>{{ t(item.label) }}</span><span class="yq-settings__chev">›</span>
      </RouterLink>
    </nav>
    <section class="yq-settings__card">
      <h2>{{ t('settings.privacy') }}</h2>
      <p class="yq-settings__note">{{ t('settings.privacyDesc') }}</p>
      <p class="yq-settings__note">{{ BRAND.brandName }} {{ BRAND.brandChineseName }} · {{ BRAND.brandTaglineZh }}</p>
      <button type="button" class="yq-settings__logout" data-testid="yq-logout"
        :aria-label="t('settings.logout')" @click="handleLogout">{{ t('settings.logout') }}</button>
    </section>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, reactive } from 'vue'
import { useRouter } from 'vue-router'
import BRAND from '../brand.js'
import { theme, toggleTheme } from '../theme.js'
import { t, setLocale, getLocale, i18nState } from '../i18n/index.js'
import { createLogoutHandler } from '../shell/logout.js'
import { createShellIdentity } from '../shell/shellIdentity.js'
import storage from '@/utils/storage'
import { authAPI, familyAPI } from '@/utils/api'

const ENTRIES = Object.freeze([
  { key: 'members', to: '/about', label: 'settings.familyMembers' },
  { key: 'invite', to: '/about', label: 'settings.familyInvite' },
  { key: 'memory', to: '/yingqin/memory', label: 'nav.mobileMemory' },
  { key: 'trash', to: '/yingqin/albums/trash', label: 'nav.trash' },
  { key: 'archive', to: '/archive', label: 'settings.dataArchive' },
  { key: 'switch', to: '/about', label: 'settings.switchFamily' },
  { key: 'search', to: '/search', label: 'nav.search' }
])
const router = useRouter()
const handleLogout = createLogoutHandler({
  logout: () => authAPI.logout(),
  replace: (to) => router.replace(to),
  push: (to) => router.push(to)
})
const locale = computed(() => i18nState.locale)
function switchLocale(code) { setLocale(code) }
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
.yq-settings{padding:22px 18px 32px;max-width:720px;margin:0 auto}
.yq-settings h1{margin:0;font-size:26px}
.yq-settings__sub{color:var(--c-ink-3);margin:6px 0 18px}
.yq-settings__card{background:var(--c-surface);border:1px solid var(--c-line);border-radius:var(--r-card);padding:8px 18px;margin-bottom:16px}
.yq-settings__card h2{font-size:15px;color:var(--c-ink-3);margin:14px 0 6px}
.yq-settings__row{display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:52px;border-bottom:1px solid var(--c-line);color:var(--c-ink);font-size:15.5px}
.yq-settings__row:last-child{border-bottom:0}
.yq-settings__row.is-btn{width:100%;background:transparent;border-top:0;border-left:0;border-right:0;cursor:pointer;text-align:left}
.yq-settings__row.is-link{text-decoration:none}
.yq-settings__chev{color:var(--c-ink-3)}
.yq-settings__note{color:var(--c-ink-3);font-size:13.5px;line-height:1.6}
.yq-settings__logout{width:100%;min-height:48px;margin:10px 0 14px;border:1px solid var(--c-burgundy-100);border-radius:999px;background:transparent;color:var(--c-burgundy-800);font-weight:var(--fw-semibold);cursor:pointer}
@media (min-width:1024px){.yq-settings{padding:36px 44px;max-width:1080px;display:grid;grid-template-columns:280px 1fr;column-gap:28px;align-items:start}.yq-settings h1,.yq-settings__sub{grid-column:1/-1}.yq-settings__card{margin-bottom:20px}}
</style>
