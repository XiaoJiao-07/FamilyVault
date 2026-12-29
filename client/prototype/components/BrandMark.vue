<template>
  <svg class="brand-mark" :width="size" :height="size" viewBox="0 0 64 64" role="img" :aria-label="ariaLabel">
    <rect v-if="variant === 'app'" width="64" height="64" rx="14" :fill="bg" />
    <!-- B 并肩（默认）：三代人并肩剪影 -->
    <g v-if="logo === 'B'" :fill="fg">
      <circle cx="20" cy="24" r="5.2"/><path d="M11 48c0-7 4-11 9-11s9 4 9 11v2H11z"/>
      <circle cx="44" cy="24" r="5.2"/><path d="M35 48c0-7 4-11 9-11s9 4 9 11v2H35z"/>
      <circle cx="32" cy="19" r="6"/><path d="M22 50c0-8 4.5-12.5 10-12.5S42 42 42 50v2H22z" :fill="accent"/>
    </g>
    <!-- A 汇流：三条故事线汇成一条河 -->
    <g v-else-if="logo === 'A'" fill="none" :stroke="fg" stroke-width="4" stroke-linecap="round">
      <path d="M14 12c10 8 10 14 18 20"/><path d="M32 10v22"/><path d="M50 12c-10 8-10 14-18 20"/>
      <path d="M32 32c0 8-6 10-6 20" :stroke="accent"/>
    </g>
    <!-- C 家书：摊开的家书 -->
    <g v-else fill="none" :stroke="fg" stroke-width="3.6" stroke-linejoin="round">
      <path d="M32 18c-6-4-13-5-20-3v34c7-2 14-1 20 3 6-4 13-5 20-3V15c-7-2-14-1-20 3z"/>
      <path d="M32 18v34" :stroke="accent"/>
    </g>
  </svg>
</template>
<script setup>
import { computed } from 'vue'
import BRAND from '../brand.js'
const props = defineProps({
  variant: { type: String, default: 'app', validator: (v) => ['app','on-dark','light','mono'].includes(v) },
  logoVariant: { type: String, default: '' },
  size: { type: [Number, String], default: 32 },
  ariaLabel: { type: String, default: 'Yingqin 映亲' }
})
const logo = computed(() => props.logoVariant || BRAND.logoVariant || 'B')
const bg = computed(() => '#682337')
const fg = computed(() => (props.variant === 'app' || props.variant === 'on-dark' ? '#FAF7F3' : '#682337'))
const accent = computed(() => '#C5A675')
</script>
<style scoped>.brand-mark{display:block;flex:none}</style>
