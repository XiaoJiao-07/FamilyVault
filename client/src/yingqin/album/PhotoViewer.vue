<template>
  <Teleport to="body">
    <div v-if="open && current" class="yq-scope yq-viewer" :data-theme="theme" role="dialog" aria-modal="true">
      <header class="yq-viewer__bar">
        <span>{{ t('viewer.index', { current: index + 1, total: items.length }) }}</span>
        <span class="yq-viewer__spacer" />
        <button type="button" class="yq-viewer__btn" @click="showInfo = !showInfo">{{ t('viewer.info') }}</button>
        <button type="button" class="yq-viewer__btn" :aria-label="t('viewer.close')" @click="close">✕</button>
      </header>
      <div class="yq-viewer__stage" @touchstart="onTouchStart" @touchend="onTouchEnd">
        <button type="button" class="yq-viewer__nav yq-viewer__nav--prev" :disabled="index <= 0" :aria-label="t('viewer.prev')" @click="move(-1)">‹</button>
        <MediaImage :key="mediaKey" class="yq-viewer__img" :src="current.media?.url || ''"
          :filename="current.media?.filename || ''" :alt="current.media?.originalName || ''" loading="eager" />
        <button type="button" class="yq-viewer__nav yq-viewer__nav--next" :disabled="index >= items.length - 1" :aria-label="t('viewer.next')" @click="move(1)">›</button>
      </div>
      <aside v-if="showInfo" class="yq-viewer__info">
        <p>{{ t('viewer.originalName') }}：{{ current.media?.originalName || '—' }}</p>
        <p>{{ t('viewer.capturedAt') }}：{{ current.capturedAt || t('viewer.noCapturedAt') }}</p>
        <p>{{ t('viewer.uploadedBy') }}：{{ current.uploadedBy?.displayName || current.uploadedBy?.username || '—' }}</p>
        <p>{{ t('viewer.uploadedAt') }}：{{ current.addedAt || '—' }}</p>
        <p class="yq-viewer__planned">{{ t('viewer.aiPlanned') }} · {{ t('viewer.aiPlannedDesc') }}</p>
        <slot name="actions" :photo="current" />
      </aside>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import MediaImage from '../components/MediaImage.vue'
import { theme } from '../theme.js'
import { t } from '../i18n/index.js'
import { clampViewerIndex, photoIdentity } from './albumView.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  items: { type: Array, default: () => [] },
  startIndex: { type: Number, default: 0 }
})
const emit = defineEmits(['close'])
const index = ref(0)
const showInfo = ref(false)
const current = computed(() => props.items[index.value] || null)
const mediaKey = computed(() => photoIdentity(current.value) || index.value)
let touchX = null

watch(() => props.open, (v) => {
  if (v) { index.value = clampViewerIndex(props.startIndex, props.items.length); window.addEventListener('keydown', onKey) }
  else window.removeEventListener('keydown', onKey)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
function move(d) { index.value = clampViewerIndex(index.value + d, props.items.length) }
function close() { emit('close') }
function onKey(e) {
  if (e.key === 'Escape') close()
  else if (e.key === 'ArrowLeft') move(-1)
  else if (e.key === 'ArrowRight') move(1)
}
function onTouchStart(e) { touchX = e.changedTouches?.[0]?.clientX ?? null }
function onTouchEnd(e) {
  const x = e.changedTouches?.[0]?.clientX
  if (touchX == null || x == null) return
  if (x - touchX > 48) move(-1)
  else if (touchX - x > 48) move(1)
  touchX = null
}
</script>

<style scoped>
.yq-viewer{position:fixed;inset:0;z-index:var(--z-viewer,70);background:var(--c-overlay-strong,#141012);color:var(--c-on-dark,#FAF7F4);display:flex;flex-direction:column}
.yq-viewer__bar{display:flex;align-items:center;gap:12px;padding:14px 20px}
.yq-viewer__spacer{flex:1}
.yq-viewer__btn,.yq-viewer__nav{min-width:44px;min-height:44px;border:0;border-radius:999px;background:rgba(250,247,244,.12);color:inherit;cursor:pointer;padding:8px 14px}
.yq-viewer__btn:disabled,.yq-viewer__nav:disabled{opacity:.35}
.yq-viewer__stage{position:relative;flex:1;display:flex;align-items:center;gap:12px;padding:0 16px 20px;min-height:0;min-width:0;overflow:hidden}
/* M09-A A2：flex 子项必须 min-width:0，否则横图/超宽图按固有宽度撑开舞台，桌面下一张按钮被挤出视口 */
.yq-viewer__img{flex:1 1 auto;min-width:0;width:auto;max-width:100%;height:100%;max-height:100%;object-fit:contain}
.yq-viewer__img :deep(img){max-width:100%;max-height:100%;object-fit:contain}
.yq-viewer__nav{font-size:28px;flex:none}
.yq-viewer__info{padding:16px 24px 24px;background:rgba(250,247,244,.06);font-size:14px}
.yq-viewer__info p{margin:4px 0}
.yq-viewer__planned{opacity:.75}
/* M09-A A2：手机端两按钮绝对定位必须分别锚定左右，否则都落在静态位置互相重叠 */
@media (max-width:767px){.yq-viewer__nav{position:absolute;top:50%;transform:translateY(-50%);z-index:2}.yq-viewer__nav--prev{left:8px}.yq-viewer__nav--next{right:8px}.yq-viewer__stage{padding:0 8px 16px}}
</style>
