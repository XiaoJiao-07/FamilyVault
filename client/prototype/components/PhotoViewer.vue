<template>
  <Teleport to="body">
    <div v-if="open && current" class="viewer" role="dialog" aria-modal="true" :aria-label="currentTitle || $t('viewer.info')">
      <!-- 顶部栏 -->
      <header class="viewer-top">
        <div class="viewer-top__left">
          <button type="button" class="viewer-icon-btn" :aria-label="$t('common.back')" @click="$emit('close')">
            <Icon name="arrowLeft" :size="21" />
          </button>
          <div class="viewer-top__title">
            <strong>{{ albumTitle }}</strong>
            <span class="viewer-counter" :aria-label="$t('viewer.counterAria', { current: index + 1, total: items.length })">
              {{ index + 1 }} / {{ items.length }}
            </span>
          </div>
        </div>
        <div class="viewer-top__right">
          <button
            type="button"
            class="viewer-icon-btn"
            :class="{ 'is-active': detailsOpen }"
            :aria-label="$t('viewer.info')"
            :aria-expanded="detailsOpen"
            @click="detailsOpen = !detailsOpen"
          >
            <Icon name="info" :size="21" />
          </button>
          <button type="button" class="viewer-icon-btn" :aria-label="$t('viewer.close')" @click="$emit('close')">
            <Icon name="close" :size="22" />
          </button>
        </div>
      </header>

      <!-- 主舞台：滚轮/双指缩放、拖动查看、滑动切换、双击缩放 -->
      <div
        ref="stageRef"
        class="viewer-stage"
        :class="{ 'is-zoomed': scale > 1, 'is-dragging': dragging }"
        @wheel.prevent="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @dblclick="onDoubleClick"
      >
        <div v-if="loading" class="viewer-center">
          <span class="spinner spinner--on-dark viewer-spinner"></span>
        </div>

        <div v-else-if="loadError" class="viewer-center viewer-error" role="alert">
          <Icon name="alert" :size="24" />
          <p>{{ $t('viewer.loadFailed') }}</p>
          <button type="button" class="btn btn--secondary btn--sm" @click="reloadImage">
            <Icon name="refresh" :size="15" />
            <span>{{ $t('viewer.retryLoad') }}</span>
          </button>
        </div>

        <img
          v-show="!loadError"
          ref="imgRef"
          class="viewer-img"
          :class="{ 'is-loading': loading }"
          :src="imageSrc"
          :alt="current.media?.originalName || ''"
          :style="imgStyle"
          draggable="false"
          @load="onImageLoad"
          @error="onImageError"
        />

        <button
          v-if="items.length > 1"
          type="button"
          class="viewer-nav viewer-nav--prev"
          :aria-label="$t('viewer.prev')"
          @click.stop="prev"
          @pointerdown.stop
        >
          <Icon name="chevronLeft" :size="26" />
        </button>
        <button
          v-if="items.length > 1"
          type="button"
          class="viewer-nav viewer-nav--next"
          :aria-label="$t('viewer.next')"
          @click.stop="next"
          @pointerdown.stop
        >
          <Icon name="chevronRight" :size="26" />
        </button>
      </div>

      <!-- 右侧 / 底部详情面板（按需展开） -->
      <aside v-if="detailsOpen" class="viewer-details" :aria-label="$t('viewer.info')">
        <div class="viewer-details__head">
          <h2>{{ $t('viewer.info') }}</h2>
          <button type="button" class="viewer-icon-btn viewer-icon-btn--sm" :aria-label="$t('common.close')" @click="detailsOpen = false">
            <Icon name="close" :size="17" />
          </button>
        </div>
        <dl class="viewer-meta">
          <div class="viewer-meta__row">
            <dt>{{ $t('viewer.uploadedBy') }}</dt>
            <dd>
              <span class="avatar avatar--sm avatar--on-dark">{{ initials(current.uploadedBy?.displayName || current.uploadedBy?.username) }}</span>
              <span>{{ current.uploadedBy?.displayName || current.uploadedBy?.username || $t('common.unknown') }}</span>
            </dd>
          </div>
          <div class="viewer-meta__row">
            <dt>{{ $t('viewer.uploadedAt') }}</dt>
            <dd>{{ formatDateTime(current.addedAt) }}</dd>
          </div>
          <div class="viewer-meta__row">
            <dt>{{ $t('viewer.capturedAt') }}</dt>
            <dd>{{ current.capturedAt ? formatDateTime(current.capturedAt) : $t('viewer.noCapturedAt') }}</dd>
          </div>
          <div class="viewer-meta__row">
            <dt>{{ $t('viewer.fileSize') }}</dt>
            <dd>{{ formatBytes(current.media?.size) }}</dd>
          </div>
          <div class="viewer-meta__row">
            <dt>{{ $t('viewer.dimensions') }}</dt>
            <dd>{{ dimensions || '—' }}</dd>
          </div>
          <div class="viewer-meta__row">
            <dt>{{ $t('viewer.album') }}</dt>
            <dd>
              <button type="button" class="viewer-link" @click="$emit('open-album', current)">
                {{ albumTitle }}
              </button>
            </dd>
          </div>
          <div class="viewer-meta__row">
            <dt>{{ $t('viewer.aiPlanned') }}</dt>
            <dd>{{ $t('viewer.aiPlannedDesc') }}</dd>
          </div>
          <div class="viewer-meta__row">
            <dt>{{ $t('viewer.originalName') }}</dt>
            <dd class="viewer-meta__filename">{{ current.media?.originalName || current.media?.filename || '—' }}</dd>
          </div>
        </dl>
        <div v-if="canSetCover" class="viewer-details__foot">
          <button type="button" class="btn btn--primary btn--block btn--sm" @click="$emit('set-cover', current)">
            <Icon name="image" :size="16" />
            <span>{{ $t('viewer.setCover') }}</span>
          </button>
        </div>
      </aside>

      <!-- 底部缩略图导航（桌面端） -->
      <div v-if="items.length > 1" class="viewer-thumbs" :class="{ 'with-details': detailsOpen }">
        <button
          v-for="(item, i) in items"
          :key="item.id"
          type="button"
          class="viewer-thumb"
          :class="{ 'is-active': i === index }"
          :data-thumb="i"
          :aria-label="`${i + 1} / ${items.length}`"
          @click="setIndex(i)"
        >
          <MediaImage :src="item.media?.url" :filename="item.media?.filename" alt="" loading="lazy" />
        </button>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import Icon from './Icon.vue'
import MediaImage from './MediaImage.vue'
import { refreshMediaUrl } from '../lib/store.js'
import { formatBytes, formatDateTime, initials } from '../lib/format.js'
import { t } from '../i18n/index.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  items: { type: Array, default: () => [] },
  index: { type: Number, default: 0 },
  albumTitle: { type: String, default: '' },
  canSetCover: { type: Boolean, default: false }
})

const emit = defineEmits(['close', 'update:index', 'set-cover', 'open-album'])

const stageRef = ref(null)
const imgRef = ref(null)
const scale = ref(1)
const offsetX = ref(0)
const offsetY = ref(0)
const dragging = ref(false)
const loading = ref(true)
const loadError = ref(false)
const detailsOpen = ref(false)
const imageSrc = ref('')
const dimsById = reactive({})

let signedUrlRetried = false
let dragState = null
const pointers = new Map()
let pinchState = null
let lastTap = { time: 0, x: 0, y: 0 }
let lastPointerTime = 0

const current = computed(() => props.items[props.index] || null)
const currentTitle = computed(() => current.value?.media?.originalName || '')
const dimensions = computed(() => dimsById[String(current.value?.id)] || '')
const imgStyle = computed(() => ({
  transform: `translate3d(${offsetX.value}px, ${offsetY.value}px, 0) scale(${scale.value})`,
  transition: dragging.value ? 'none' : 'transform 180ms cubic-bezier(0.2, 0.7, 0.2, 1)'
}))

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function resetTransform(animate = false) {
  if (!animate) dragging.value = true
  scale.value = 1
  offsetX.value = 0
  offsetY.value = 0
  if (!animate) {
    nextTick(() => { dragging.value = false })
  }
}

function loadCurrent() {
  const item = current.value
  if (!item) return
  signedUrlRetried = false
  loading.value = true
  loadError.value = false
  imageSrc.value = item.media?.url || ''
  resetTransform(true)
  if (!imageSrc.value) {
    loading.value = false
    loadError.value = true
  }
}

function reloadImage() {
  loadError.value = false
  const prev = imageSrc.value
  const url = prev ? `${prev}${prev.includes('?') ? '&' : '?'}retry=${Date.now()}` : ''
  imageSrc.value = url
  loading.value = true
}

async function onImageError() {
  loading.value = false
  if (!signedUrlRetried && current.value?.media?.filename) {
    signedUrlRetried = true
    const next = await refreshMediaUrl(current.value.media.filename)
    if (next) {
      imageSrc.value = next
      loading.value = true
      return
    }
  }
  loadError.value = true
}

function onImageLoad(event) {
  loading.value = false
  loadError.value = false
  const item = current.value
  const img = event.target
  if (item && img?.naturalWidth) {
    dimsById[String(item.id)] = `${img.naturalWidth} × ${img.naturalHeight}`
  }
}

function setIndex(next) {
  const total = props.items.length
  if (!total) return
  let value = next
  if (value < 0) value = total - 1
  if (value >= total) value = 0
  if (value === props.index) return
  emit('update:index', value)
}

function prev() {
  setIndex(props.index - 1)
}

function next() {
  setIndex(props.index + 1)
}

/* ------------------------------- 缩放与拖动 ------------------------------- */

function zoomAt(factor, clientX, clientY) {
  const stage = stageRef.value
  if (!stage) return
  const rect = stage.getBoundingClientRect()
  const px = (clientX ?? rect.left + rect.width / 2) - (rect.left + rect.width / 2)
  const py = (clientY ?? rect.top + rect.height / 2) - (rect.top + rect.height / 2)
  const prevScale = scale.value
  const nextScale = clamp(prevScale * factor, 1, 5)
  if (nextScale === prevScale) return
  const ratio = nextScale / prevScale
  offsetX.value = px - (px - offsetX.value) * ratio
  offsetY.value = py - (py - offsetY.value) * ratio
  scale.value = nextScale
  if (nextScale === 1) {
    offsetX.value = 0
    offsetY.value = 0
  } else {
    clampOffset()
  }
}

function clampOffset() {
  const stage = stageRef.value
  if (!stage) return
  const maxX = (stage.clientWidth * (scale.value - 1)) / 2 + 24
  const maxY = (stage.clientHeight * (scale.value - 1)) / 2 + 24
  offsetX.value = clamp(offsetX.value, -maxX, maxX)
  offsetY.value = clamp(offsetY.value, -maxY, maxY)
}

function onWheel(event) {
  const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14
  dragging.value = false
  zoomAt(factor, event.clientX, event.clientY)
}

function onDoubleClick(event) {
  dragging.value = false
  if (scale.value > 1) {
    resetTransform(true)
  } else {
    zoomAt(2, event.clientX, event.clientY)
  }
}

function onPointerDown(event) {
  if (event.pointerType === 'mouse' && event.button !== 0) return
  const stage = stageRef.value
  if (!stage) return
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  try { stage.setPointerCapture(event.pointerId) } catch { /* ignore */ }
  if (pointers.size === 2) {
    const [a, b] = Array.from(pointers.values())
    pinchState = {
      distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      scale: scale.value,
      midX: (a.x + b.x) / 2,
      midY: (a.y + b.y) / 2
    }
    dragState = null
    dragging.value = true
  } else if (pointers.size === 1) {
    dragState = {
      startX: event.clientX,
      startY: event.clientY,
      startOffsetX: offsetX.value,
      startOffsetY: offsetY.value,
      moved: false,
      startScale: scale.value
    }
    lastPointerTime = performance.now()
  }
}

function onPointerMove(event) {
  if (!pointers.has(event.pointerId)) return
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  const stage = stageRef.value
  if (!stage) return

  if (pointers.size === 2 && pinchState) {
    const [a, b] = Array.from(pointers.values())
    const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1
    const midX = (a.x + b.x) / 2
    const midY = (a.y + b.y) / 2
    const rect = stage.getBoundingClientRect()
    const px = midX - (rect.left + rect.width / 2)
    const py = midY - (rect.top + rect.height / 2)
    const nextScale = clamp(pinchState.scale * (distance / pinchState.distance), 1, 5)
    const base = Math.max(scale.value, 0.0001)
    const ratio = nextScale / base
    offsetX.value = px - (px - offsetX.value) * ratio + (midX - pinchState.midX)
    offsetY.value = py - (py - offsetY.value) * ratio + (midY - pinchState.midY)
    scale.value = nextScale
    if (nextScale === 1) {
      offsetX.value = 0
      offsetY.value = 0
    } else {
      clampOffset()
    }
    pinchState.midX = midX
    pinchState.midY = midY
    return
  }

  if (dragState && pointers.size === 1) {
    const dx = event.clientX - dragState.startX
    const dy = event.clientY - dragState.startY
    if (Math.hypot(dx, dy) > 3) dragState.moved = true
    if (scale.value > 1) {
      dragging.value = true
      offsetX.value = dragState.startOffsetX + dx
      offsetY.value = dragState.startOffsetY + dy
      clampOffset()
    } else if (Math.abs(dx) > 8) {
      dragging.value = true
    }
  }
}

function onPointerUp(event) {
  const stage = stageRef.value
  if (stage) {
    try { stage.releasePointerCapture(event.pointerId) } catch { /* ignore */ }
  }
  pointers.delete(event.pointerId)

  if (pointers.size < 2) pinchState = null

  if (pointers.size === 0) {
    if (dragState) {
      const dx = event.clientX - dragState.startX
      const dy = event.clientY - dragState.startY
      const wasZoomed = dragState.startScale > 1
      const duration = performance.now() - lastPointerTime
      if (!wasZoomed && scale.value === 1 && Math.abs(dx) > 56 && Math.abs(dy) < 90 && duration < 700) {
        if (dx < 0) next()
        else prev()
      } else if (!wasZoomed && !dragState.moved) {
        const now = performance.now()
        if (now - lastTap.time < 300 && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 30) {
          dragging.value = false
          if (scale.value > 1) resetTransform(true)
          else zoomAt(2, event.clientX, event.clientY)
          lastTap = { time: 0, x: 0, y: 0 }
        } else {
          lastTap = { time: now, x: event.clientX, y: event.clientY }
        }
      }
    }
    dragState = null
    dragging.value = false

    if (scale.value <= 1.001) {
      scale.value = 1
      offsetX.value = 0
      offsetY.value = 0
    }
  }
}

/* ------------------------------- 键盘 ------------------------------- */

function onKeydown(event) {
  if (!props.open) return
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    prev()
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    next()
  } else if (event.key === '+' || event.key === '=') {
    event.preventDefault()
    zoomAt(1.25)
  } else if (event.key === '-') {
    event.preventDefault()
    zoomAt(1 / 1.25)
  } else if (event.key === '0') {
    event.preventDefault()
    resetTransform(true)
  }
}

/* ------------------------------- 生命周期与联动 ------------------------------- */

function lockBody(lock) {
  if (typeof document === 'undefined') return
  document.body.style.overflow = lock ? 'hidden' : ''
}

watch(() => props.open, (open) => {
  if (open) {
    lockBody(true)
    window.addEventListener('keydown', onKeydown)
    loadCurrent()
  } else {
    lockBody(false)
    window.removeEventListener('keydown', onKeydown)
    pointers.clear()
    pinchState = null
    dragState = null
  }
})

watch(() => props.index, () => {
  if (props.open) loadCurrent()
})

watch(() => props.items, () => {
  if (props.open && current.value) loadCurrent()
}, { deep: false })

watch(() => props.index, async (value) => {
  await nextTick()
  const container = document.querySelector('.viewer-thumbs')
  const el = container?.querySelector(`[data-thumb="${value}"]`)
  if (el && el.scrollIntoView) {
    el.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' })
  }
})

onMounted(() => {
  if (props.open) {
    lockBody(true)
    window.addEventListener('keydown', onKeydown)
    loadCurrent()
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  lockBody(false)
})
</script>

<style scoped>
.viewer {
  position: fixed;
  inset: 0;
  z-index: var(--z-viewer);
  background: var(--c-overlay-strong);
  color: var(--c-on-dark);
  display: flex;
  flex-direction: column;
  animation: viewer-in var(--dur-2) var(--ease);
}

@keyframes viewer-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

/* 顶部栏 */
.viewer-top {
  position: relative;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 60px;
  padding: 0 14px 0 10px;
  flex: none;
}

.viewer-top__left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.viewer-top__title {
  display: flex;
  flex-direction: column;
  line-height: 1.25;
  min-width: 0;
}

.viewer-top__title strong {
  font-size: 14px;
  font-weight: var(--fw-medium);
  color: var(--c-on-dark);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  max-width: 42vw;
}

.viewer-counter {
  font-size: 12px;
  color: var(--c-on-dark-2);
  font-variant-numeric: tabular-nums;
}

.viewer-top__right {
  display: flex;
  align-items: center;
  gap: 4px;
}

.viewer-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 42px;
  height: 42px;
  border-radius: 10px;
  color: var(--c-on-dark);
  transition: background-color var(--dur-1) var(--ease);
}

.viewer-icon-btn:hover,
.viewer-icon-btn.is-active {
  background: rgba(250, 247, 244, 0.14);
}

.viewer-icon-btn--sm {
  width: 32px;
  height: 32px;
}

/* 舞台 */
.viewer-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  touch-action: none;
  cursor: grab;
  user-select: none;
}

.viewer-stage.is-zoomed {
  cursor: grab;
}

.viewer-stage.is-dragging {
  cursor: grabbing;
}

.viewer-img {
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: auto;
  object-fit: contain;
  will-change: transform;
  transform-origin: center center;
  user-select: none;
  -webkit-user-drag: none;
  pointer-events: none;
}

.viewer-img.is-loading {
  opacity: 0;
}

.viewer-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  color: var(--c-on-dark-2);
  text-align: center;
  padding: 24px;
}

.viewer-spinner {
  width: 28px;
  height: 28px;
  border-width: 3px;
}

.viewer-error p {
  font-size: 14px;
  max-width: 34ch;
  line-height: 1.6;
}

.viewer-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 46px;
  border-radius: 50%;
  background: rgba(20, 12, 14, 0.5);
  color: var(--c-on-dark);
  transition: background-color var(--dur-1) var(--ease);
  z-index: 2;
}

.viewer-nav:hover {
  background: rgba(20, 12, 14, 0.78);
}

.viewer-nav--prev {
  left: 18px;
}

.viewer-nav--next {
  right: 18px;
}

/* 详情面板 */
.viewer-details {
  position: absolute;
  top: 60px;
  right: 0;
  bottom: 0;
  width: 320px;
  z-index: 4;
  display: flex;
  flex-direction: column;
  background: rgba(23, 16, 18, 0.92);
  border-left: 1px solid var(--c-on-dark-line);
  backdrop-filter: blur(10px);
  animation: details-in var(--dur-2) var(--ease);
}

@keyframes details-in {
  from { opacity: 0; transform: translateX(12px); }
  to { opacity: 1; transform: none; }
}

.viewer-details__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 16px 10px 22px;
}

.viewer-details__head h2 {
  font-size: 15px;
  font-weight: var(--fw-semibold);
  color: var(--c-on-dark);
}

.viewer-meta {
  flex: 1;
  overflow-y: auto;
  padding: 4px 22px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.viewer-meta__row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.viewer-meta__row dt {
  font-size: 12px;
  color: rgba(250, 247, 244, 0.55);
}

.viewer-meta__row dd {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  color: var(--c-on-dark);
  line-height: 1.5;
}

.viewer-meta__filename {
  word-break: break-all;
  color: var(--c-on-dark-2) !important;
  font-size: 13px !important;
}

.viewer-link {
  color: #E6C9A8;
  text-align: left;
  text-decoration: underline;
  text-underline-offset: 3px;
  font-size: 14px;
}

.viewer-details__foot {
  padding: 14px 22px 20px;
  border-top: 1px solid var(--c-on-dark-line);
}

/* 底部缩略图 */
.viewer-thumbs {
  position: relative;
  z-index: 3;
  display: flex;
  gap: 6px;
  padding: 10px 16px 14px;
  overflow-x: auto;
  scrollbar-width: none;
  flex: none;
  scroll-snap-type: x proximity;
}

.viewer-thumbs::-webkit-scrollbar {
  display: none;
}

.viewer-thumbs.with-details {
  padding-right: 336px;
}

.viewer-thumb {
  flex: none;
  width: 46px;
  height: 46px;
  border-radius: 8px;
  overflow: hidden;
  opacity: 0.48;
  border: 2px solid transparent;
  transition: opacity var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease);
  scroll-snap-align: center;
}

.viewer-thumb:hover {
  opacity: 0.8;
}

.viewer-thumb.is-active {
  opacity: 1;
  border-color: var(--c-gold);
}

@media (max-width: 1023px) {
  .viewer-top {
    height: calc(54px + env(safe-area-inset-top));
    padding: env(safe-area-inset-top) 8px 0;
  }

  .viewer-details {
    top: auto;
    left: 0;
    right: 0;
    bottom: 0;
    width: auto;
    max-height: 58vh;
    border-left: none;
    border-top: 1px solid var(--c-on-dark-line);
    border-radius: var(--r-lg) var(--r-lg) 0 0;
    padding-bottom: env(safe-area-inset-bottom);
    animation: sheet-in var(--dur-3) var(--ease);
  }

  @keyframes sheet-in {
    from { transform: translateY(28px); opacity: 0.5; }
    to { transform: none; opacity: 1; }
  }

  .viewer-details__head {
    padding: 14px 12px 6px 20px;
  }

  .viewer-meta {
    padding: 4px 20px 16px;
    gap: 14px;
  }

  .viewer-details__foot {
    padding: 12px 20px 16px;
  }

  .viewer-nav {
    width: 40px;
    height: 40px;
    background: rgba(20, 12, 14, 0.4);
  }

  .viewer-nav--prev {
    left: 6px;
  }

  .viewer-nav--next {
    right: 6px;
  }

  .viewer-thumbs {
    display: none;
  }
}

/* M03 手机预览：44px 触控目标、标题长文本省略、安全区 */
@media (max-width: 1023px) {
  .viewer-nav { width: 44px; height: 44px; }
  .viewer-icon-btn { min-width: 44px; min-height: 44px; }
  .viewer-top__title { min-width: 0; }
  .viewer-top__title > * { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
}
</style>
