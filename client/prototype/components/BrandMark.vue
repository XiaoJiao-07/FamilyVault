<template>
  <svg
    class="brand-mark"
    :width="size"
    :height="size"
    viewBox="0 0 64 64"
    role="img"
    :aria-label="ariaLabel"
  >
    <!-- 极简房屋轮廓 + 抽象字母 K：单一连续几何线条，可独立作为应用图标 -->
    <template v-if="variant === 'mono'">
      <path
        d="M32 10.5 54.5 28.5V53a4.5 4.5 0 0 1-4.5 4.5H14A4.5 4.5 0 0 1 9.5 53V28.5Z"
        fill="none"
        stroke="currentColor"
        stroke-width="3.4"
        stroke-linejoin="round"
      />
      <path
        d="M26.8 23.5v18M38.6 23.5 28.8 32.5l9.8 9"
        fill="none"
        stroke="currentColor"
        stroke-width="3.4"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </template>

    <template v-else>
      <defs>
        <mask :id="maskId">
          <path d="M32 10.5 54.5 28.5V53a4.5 4.5 0 0 1-4.5 4.5H14A4.5 4.5 0 0 1 9.5 53V28.5Z" fill="#fff" />
          <path
            d="M26.8 23.5v18M38.6 23.5 28.8 32.5l9.8 9"
            fill="none"
            stroke="#000"
            stroke-width="4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </mask>
      </defs>
      <rect v-if="variant === 'app'" width="64" height="64" rx="14" :fill="iconBg" />
      <rect
        v-if="variant === 'app'"
        width="64"
        height="64"
        rx="14"
        :fill="iconFg"
        :mask="`url(#${maskId})`"
      />
      <rect
        v-else
        width="64"
        height="64"
        :fill="variant === 'on-dark' ? iconFg : 'currentColor'"
        :mask="`url(#${maskId})`"
      />
    </template>
  </svg>
</template>

<script setup>
import { computed, useId } from 'vue'
import BRAND from '../brand.js'

const props = defineProps({
  /** app：酒红圆角方形应用图标；on-dark：深色底上的奶油色房屋；light：浅色底上的单色实心；mono：描边单色 */
  variant: {
    type: String,
    default: 'app',
    validator: (v) => ['app', 'on-dark', 'light', 'mono'].includes(v)
  },
  size: { type: [Number, String], default: 32 },
  ariaLabel: { type: String, default: 'Kinvelin' }
})

// 同一页面会同时挂载多个 BrandMark（侧边栏 + 移动端顶部栏），
// 蒙版 id 必须全局唯一，否则 <mask> 引用会串到另一个实例上导致蒙版失效。
const maskId = `kv-mark-${useId()}`
const iconBg = BRAND.brandSecondaryColor
const iconFg = '#FAF7F3'

const variant = computed(() => props.variant)
</script>

<style scoped>
.brand-mark {
  display: block;
  flex: none;
}
</style>
