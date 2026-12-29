<template>
  <Teleport to="body">
    <div class="toast-host" role="status" aria-live="polite">
      <div
        v-for="item in toasts"
        :key="item.id"
        class="toast"
        :class="{ 'toast--success': item.tone === 'success', 'toast--error': item.tone === 'error' }"
      >
        <span class="toast__icon">
          <Icon :name="item.tone === 'error' ? 'alert' : 'check'" :size="16" />
        </span>
        <span>{{ item.message }}</span>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { toasts } from '../lib/toast.js'
import Icon from './Icon.vue'
</script>
