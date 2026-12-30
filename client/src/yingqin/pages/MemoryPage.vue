<template>
  <!-- M10 记忆中心（手机底栏「记忆」）：聚合既有真实功能入口，不造假数据；
       AI 智能回忆未实现，仅标注规划中。 -->
  <div class="yq-memory">
    <h1>{{ t('memory.title') }}</h1>
    <p class="yq-memory__sub">{{ t('memory.subtitle') }}</p>
    <nav class="yq-memory__grid">
      <RouterLink v-for="item in ENTRIES" :key="item.to" :to="item.to" class="yq-memory__card">
        <Icon :name="item.icon" :size="24" />
        <strong>{{ t(item.label) }}</strong>
        <span>{{ t(item.desc) }}</span>
      </RouterLink>
      <div class="yq-memory__card is-planned" aria-disabled="true">
        <Icon name="sparkle" :size="24" />
        <strong>{{ t('nav.futureMemories') }}</strong>
        <span>{{ t('nav.comingSoon') }}</span>
      </div>
    </nav>
  </div>
</template>

<script setup>
import Icon from '../components/Icon.vue'
import { t } from '../i18n/index.js'

const ENTRIES = Object.freeze([
  { to: '/capsule', icon: 'hourglass', label: 'nav.capsule', desc: 'memory.capsuleDesc' },
  { to: '/graph', icon: 'tree', label: 'nav.graph', desc: 'memory.graphDesc' },
  { to: '/map', icon: 'image', label: 'nav.map', desc: 'memory.mapDesc' },
  { to: '/stories', icon: 'edit', label: 'nav.stories', desc: 'memory.storiesDesc' },
  { to: '/archive', icon: 'archive', label: 'nav.archive', desc: 'memory.archiveDesc' },
  { to: '/timeline', icon: 'refresh', label: 'nav.timeline', desc: 'memory.timelineDesc' },
  { to: '/heirloom', icon: 'archive', label: 'nav.heirloom', desc: 'memory.heirloomDesc' },
  { to: '/places', icon: 'image', label: 'nav.places', desc: 'memory.mapDesc' },
  { to: '/yingqin/albums/trash', icon: 'trash', label: 'nav.trash', desc: 'memory.trashDesc' }
])
</script>

<style scoped>
.yq-memory{padding:22px 18px 32px;max-width:1100px;margin:0 auto}
.yq-memory h1{margin:0 0 6px;font-size:26px;letter-spacing:var(--tracking-tight)}
.yq-memory__sub{margin:0 0 20px;color:var(--c-ink-3)}
.yq-memory__grid{display:grid;grid-template-columns:repeat(2,1fr);gap:14px}
.yq-memory__card{display:flex;flex-direction:column;gap:6px;padding:18px;background:var(--c-surface);
  border:1px solid var(--c-line);border-radius:var(--r-card);color:var(--c-ink);text-decoration:none;min-height:104px}
.yq-memory__card span{color:var(--c-ink-3);font-size:13px;line-height:1.5}
.yq-memory__card.is-planned{color:var(--c-ink-3)}
@media (min-width:1024px){.yq-memory{padding:36px 44px}.yq-memory__grid{grid-template-columns:repeat(4,1fr)}}
</style>
