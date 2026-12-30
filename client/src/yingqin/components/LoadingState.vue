<template>
  <div class="yq-state" role="status" aria-live="polite">
    <span class="yq-spinner" aria-hidden="true"></span>
    <p v-if="text" class="yq-state__text">{{ text }}</p>
  </div>
</template>

<script setup>
defineProps({ text: { type: String, default: '' } })
</script>

<style scoped>
.yq-state{display:flex;flex-direction:column;align-items:center;gap:14px;padding:48px 24px;color:var(--c-ink-2,#4E4E52);font-family:var(--font-sans,system-ui,sans-serif)}
.yq-spinner{width:30px;height:30px;border-radius:50%;border:3px solid var(--c-burgundy-100,#F3E8EC);border-top-color:var(--c-burgundy-800,#682337);animation:yq-spin .8s linear infinite}
.yq-state__text{margin:0;font-size:var(--fs-body,15px)}
@keyframes yq-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.yq-spinner{animation:none}}
</style>
