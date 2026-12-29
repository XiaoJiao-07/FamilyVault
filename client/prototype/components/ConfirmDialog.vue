<template>
  <Teleport to="body">
    <div v-if="open" class="modal-backdrop" role="presentation" @click.self="onBackdrop">
      <div class="modal confirm" role="dialog" aria-modal="true" :aria-label="title">
        <div class="modal__head">
          <div>
            <h2 class="modal__title">{{ title }}</h2>
            <p v-if="desc" class="modal__desc">{{ desc }}</p>
          </div>
          <button type="button" class="icon-btn" :aria-label="$t('common.close')" :disabled="busy" @click="$emit('cancel')">
            <Icon name="close" :size="20" />
          </button>
        </div>
        <div class="modal__foot">
          <button type="button" class="btn btn--secondary" :disabled="busy" @click="$emit('cancel')">
            {{ cancelText || $t('common.cancel') }}
          </button>
          <button
            type="button"
            class="btn"
            :class="tone === 'danger' ? 'btn--danger-solid' : 'btn--primary'"
            :disabled="busy"
            @click="$emit('confirm')"
          >
            <span v-if="busy" class="spinner spinner--on-dark"></span>
            <span>{{ busy ? ($t('common.processing')) : (confirmText || $t('common.confirm')) }}</span>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import Icon from './Icon.vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '' },
  desc: { type: String, default: '' },
  confirmText: { type: String, default: '' },
  cancelText: { type: String, default: '' },
  tone: { type: String, default: 'default' },
  busy: { type: Boolean, default: false }
})

const emit = defineEmits(['cancel', 'confirm'])

function onBackdrop() {
  if (!props.busy) emit('cancel')
}
</script>

<style scoped>
.confirm {
  width: min(420px, 100%);
}
</style>
