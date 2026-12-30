<template>
  <div class="yq-state">
    <Icon :name="icon" :size="34" />
    <p class="yq-state__title">{{ title }}</p>
    <p v-if="desc" class="yq-state__desc">{{ desc }}</p>
    <button v-if="actionText" type="button" class="yq-state__btn" @click="$emit('action')">{{ actionText }}</button>
  </div>
</template>

<script setup>
import Icon from './Icon.vue'
defineProps({
  icon: { type: String, default: 'image' },
  title: { type: String, default: '' },
  desc: { type: String, default: '' },
  actionText: { type: String, default: '' }
})
defineEmits(['action'])
</script>

<style scoped>
.yq-state{display:flex;flex-direction:column;align-items:center;gap:10px;padding:48px 24px;text-align:center;color:var(--c-ink-3,#737377);font-family:var(--font-sans,system-ui,sans-serif)}
.yq-state__title{margin:0;font-size:var(--fs-h3,18px);font-weight:600;color:var(--c-ink,#1D1D1F)}
.yq-state__desc{margin:0;font-size:var(--fs-body,15px);line-height:1.6;max-width:320px}
.yq-state__btn{margin-top:8px;border:0;border-radius:var(--r-btn,10px);padding:10px 18px;background:var(--c-burgundy-800,#682337);color:#FAF7F3;cursor:pointer;font-size:var(--fs-body,15px)}
</style>
