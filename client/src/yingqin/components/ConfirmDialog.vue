<template>
  <Teleport to="body">
    <div v-if="open" class="yq-scope yq-modal-backdrop" :data-theme="theme" role="presentation" @click.self="onBackdrop">
      <div class="yq-modal" role="dialog" aria-modal="true" :aria-label="title">
        <div class="yq-modal__head">
          <div>
            <h2 class="yq-modal__title">{{ title }}</h2>
            <p v-if="desc" class="yq-modal__desc">{{ desc }}</p>
          </div>
          <button type="button" class="yq-icon-btn" :aria-label="t('common.close')" :disabled="busy" @click="$emit('cancel')">
            <Icon name="close" :size="20" />
          </button>
        </div>
        <div class="yq-modal__foot">
          <button type="button" class="yq-btn yq-btn--secondary" :disabled="busy" @click="$emit('cancel')">
            {{ cancelText || t('common.cancel') }}
          </button>
          <button
            type="button"
            class="yq-btn"
            :class="tone === 'danger' ? 'yq-btn--danger' : 'yq-btn--primary'"
            :disabled="busy"
            @click="$emit('confirm')"
          >
            {{ busy ? t('common.processing') : (confirmText || t('common.confirm')) }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import Icon from './Icon.vue'
import { t } from '../i18n/index.js'
import { theme } from '../theme.js'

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
/* 自包含样式（M05）：只用 .yq- 前缀与令牌变量，不依赖原型全局 base.css，不污染 Vant */
.yq-modal-backdrop{position:fixed;inset:0;z-index:var(--z-modal,60);display:flex;align-items:center;justify-content:center;padding:20px;background:var(--c-overlay-soft,rgba(20,12,14,.55))}
.yq-modal{width:min(420px,100%);background:var(--c-surface,#fff);color:var(--c-ink,#1D1D1F);border-radius:var(--r-card,20px);box-shadow:var(--shadow-3,0 28px 72px rgba(29,29,31,.22));padding:24px;font-family:var(--font-sans,system-ui,sans-serif)}
.yq-modal__head{display:flex;justify-content:space-between;gap:16px}
.yq-modal__title{font-size:var(--fs-h3,18px);margin:0 0 8px}
.yq-modal__desc{font-size:var(--fs-body,15px);color:var(--c-ink-2,#4E4E52);margin:0;line-height:1.6}
.yq-modal__foot{display:flex;justify-content:flex-end;gap:12px;margin-top:24px}
.yq-icon-btn{border:0;background:none;color:inherit;cursor:pointer;padding:6px}
.yq-btn{border:0;border-radius:var(--r-btn,10px);padding:10px 18px;font-size:var(--fs-body,15px);cursor:pointer}
.yq-btn:disabled{opacity:.55;cursor:default}
.yq-btn--primary{background:var(--c-burgundy-800,#682337);color:#FAF7F3}
.yq-btn--danger{background:var(--c-danger,#B93838);color:#fff}
.yq-btn--secondary{background:var(--c-field,#F0F0F3);color:var(--c-ink,#1D1D1F)}
</style>
