<template>
  <svg
    class="icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="strokeWidth"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <component :is="el[0]" v-for="(el, i) in shapes" :key="i" v-bind="el[1]" />
  </svg>
</template>

<script setup>
import { computed } from 'vue'
import { ICONS } from './icons.js'

const props = defineProps({
  name: { type: String, required: true },
  size: { type: [Number, String], default: 20 },
  strokeWidth: { type: [Number, String], default: 1.6 }
})

const shapes = computed(() => ICONS[props.name] || ICONS.info)
</script>

<style scoped>
.icon {
  display: block;
  flex: none;
}
</style>
