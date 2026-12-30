<template>
  <!-- =========================================================================
       R51.1 · Muse 桌面首页外壳（源码级移植：ying-qin-kinvelin-uishe-ji.html）
       结构与类名来自 Muse sideHTML('home') 与 renderChrome() 生成的 DOM；
       数据绑定为真实业务数据（用户、家庭、路由），样式来自 muse-home.css（保留原声明）。
       仅当路由为首页且视口 >= 1024px 时由 AppShell 渲染。
       ========================================================================= -->
  <div class="muse-app">
    <MuseSprite />
    <aside class="side" :aria-label="$t('nav.home')">
      <div class="side-logo">
        <div class="mk"><svg aria-hidden="true"><use href="#logo-ying" /></svg></div>
        <div><b>{{ BRAND.brandName }}</b><span>{{ BRAND.brandChineseName }}</span></div>
      </div>
      <nav class="nav">
        <template v-for="item in museNav" :key="item.key">
          <router-link v-if="item.to" :to="item.to" :class="{ on: isMuseNavActive(item) }">
            <svg class="ic"><use :href="`#${item.icon}`" /></svg>{{ $t(item.label) }}<span v-if="item.soon" class="soon">{{ $t(item.soon) }}</span>
          </router-link>
          <a v-else href="#" class="off" aria-disabled="true" @click.prevent>
            <svg class="ic"><use :href="`#${item.icon}`" /></svg>{{ $t(item.label) }}<span v-if="item.soon" class="soon">{{ $t(item.soon) }}</span>
          </a>
        </template>
      </nav>
      <div class="side-foot">
        <nav class="nav">
          <router-link to="/trash" :class="{ on: route.path === '/trash' }">
            <svg class="ic"><use href="#i-trash" /></svg>{{ $t('nav.trash') }}
          </router-link>
          <router-link to="/settings" :class="{ on: route.path === '/settings' }">
            <svg class="ic"><use href="#i-gear" /></svg>{{ $t('nav.settings') }}
          </router-link>
        </nav>
        <div class="account" role="link" tabindex="0" @click="goAccount" @keydown.enter.prevent="goAccount">
          <span class="av m" style="background:#823249">{{ avatarChar }}</span>
          <div><b>{{ userName }}</b><span>{{ roleText }}</span></div>
        </div>
      </div>
    </aside>

    <div class="main">
      <div class="topbar">
        <button class="search" type="button" @click="state.searchOpen = true">
          <svg class="ic"><use href="#i-search" /></svg>{{ $t('muse.searchPlaceholder') }}
        </button>
        <button class="fam-switch" type="button" @click="state.familySwitchOpen = true">
          {{ familyName }}<svg class="ic"><use href="#i-chevd" /></svg>
        </button>
        <button class="icon-btn" type="button" :aria-label="$t('muse.notifications')" @click="onBell">
          <svg class="ic"><use href="#i-bell" /></svg><i class="dot"></i>
        </button>
        <router-link to="/settings#account" class="av m" style="background:#682337" :aria-label="$t('nav.account')">{{ avatarChar }}</router-link>
      </div>
      <div class="content">
        <router-view />
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BRAND from '../brand.js'
import MuseSprite from './MuseSprite.vue'
import { state } from '../lib/store.js'
import { toast } from '../lib/toast.js'
import { t } from '../i18n/index.js'

const route = useRoute()
const router = useRouter()

/* Muse 侧边栏导航（顺序 / 图标 / 文案 / 规划·后续标记与 sideHTML() 一致） */
const museNav = [
  { key: 'home', to: '/', icon: 'i-home', label: 'nav.home' },
  { key: 'album', to: '/albums', icon: 'i-image', label: 'nav.albums' },
  { key: 'members', to: '/members', icon: 'i-users', label: 'nav.members' },
  { key: 'graph', to: '/graph', icon: 'i-graph', label: 'nav.graph' },
  { key: 'map', icon: 'i-map', label: 'muse.futureMap', soon: 'muse.soonPlanned' },
  { key: 'capsule', to: '/capsule', icon: 'i-capsule', label: 'nav.capsule' },
  { key: 'archive', to: '/archive', icon: 'i-archive', label: 'nav.archive' },
  { key: 'story', icon: 'i-book', label: 'nav.futureStories' },
  { key: 'ai', icon: 'i-spark', label: 'nav.futureAi', soon: 'muse.soonLater' }
]

const userName = computed(() => state.user?.displayName || state.user?.username || '')
const familyName = computed(() => state.family?.name || t('settings.family'))
const roleText = computed(() => (state.role === 'owner' ? t('muse.roleAdmin') : t('role.member')))
const avatarChar = computed(() => {
  const chars = Array.from(String(userName.value || '').trim())
  if (!chars.length) return '·'
  return /[\u3400-\u9fff]/.test(chars[chars.length - 1]) ? chars[chars.length - 1] : chars[0].toUpperCase()
})

function isMuseNavActive(item) {
  if (!item.to) return false
  if (item.to === '/') return route.path === '/'
  return route.path === item.to || route.path.startsWith(`${item.to}/`)
}

function goAccount() {
  router.push('/settings#account')
}

function onBell() {
  toast(t('muse.noNotifications'))
}
</script>
