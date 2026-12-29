<template>
  <Teleport to="body">
    <button
      v-if="summary.active > 0 && !state.uploadPanelOpen"
      type="button"
      class="upload-dock"
      :aria-label="$t('upload.dockOpen')"
      @click="open"
    >
      <span class="spinner spinner--on-dark"></span>
      <span>{{ $t('upload.dock', { done: summary.done, total: summary.total }) }}</span>
    </button>
  </Teleport>
</template>

<script setup>
import { computed } from 'vue'
import { state, uploadSummary, openUploadPanel } from '../lib/store.js'

const summary = computed(() => uploadSummary())

function open() {
  openUploadPanel()
}
</script>

<style scoped>
.upload-dock {
  position: fixed;
  right: 28px;
  bottom: 28px;
  z-index: var(--z-dock);
  display: inline-flex;
  align-items: center;
  gap: 10px;
  height: 44px;
  padding: 0 18px;
  border-radius: var(--r-full);
  background: var(--c-burgundy-900);
  color: #fff;
  font-size: var(--fs-aux);
  font-weight: var(--fw-medium);
  box-shadow: var(--shadow-2);
}

@media (max-width: 1023px) {
  .upload-dock {
    right: 16px;
    bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom) + 12px);
  }
}
</style>
