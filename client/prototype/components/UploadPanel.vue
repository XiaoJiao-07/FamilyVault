<template>
  <Teleport to="body">
    <div v-if="state.uploadPanelOpen" class="upload-backdrop" @click.self="close">
      <aside class="upload-panel" role="dialog" aria-modal="true" :aria-label="$t('upload.title')">
        <header class="upload-head">
          <div>
            <h2 class="upload-title">{{ $t('upload.title') }}</h2>
            <p class="aux muted">{{ $t('upload.subtitle') }}</p>
          </div>
          <button type="button" class="icon-btn" :aria-label="$t('upload.close')" @click="close">
            <Icon name="close" :size="20" />
          </button>
        </header>

        <div class="upload-body">
          <!-- 目标相册 -->
          <div class="upload-target">
            <label class="field">
              <span class="field__label">{{ $t('upload.targetAlbum') }}</span>
              <select
                class="select"
                :value="state.uploadTargetAlbumId || ''"
                :disabled="!state.albums.length"
                @change="onTargetChange($event.target.value)"
              >
                <option v-if="!state.albums.length" value="">{{ $t('upload.targetPlaceholder') }}</option>
                <option v-for="album in state.albums" :key="album.id" :value="album.id">
                  {{ album.name }} · {{ $t('albums.cardPhotoCount', { count: album.itemCount }) }}
                </option>
              </select>
            </label>
            <button v-if="!creating" type="button" class="link-btn upload-new-link" @click="startCreate">
              <Icon name="plus" :size="14" />
              <span>{{ $t('upload.createAlbumInline') }}</span>
            </button>
          </div>

          <!-- 内联新建相册 -->
          <form v-if="creating" class="inline-create" @submit.prevent="submitInlineAlbum">
            <input
              ref="newAlbumInput"
              v-model="newAlbumName"
              class="input"
              type="text"
              maxlength="60"
              :placeholder="$t('albums.namePlaceholder')"
              :aria-label="$t('albums.nameLabel')"
            />
            <button type="submit" class="btn btn--primary btn--sm" :disabled="creatingBusy || !newAlbumName.trim()">
              {{ creatingBusy ? $t('albums.creating') : $t('albums.createSubmit') }}
            </button>
            <button type="button" class="btn btn--ghost btn--sm" :disabled="creatingBusy" @click="cancelCreate">
              {{ $t('common.cancel') }}
            </button>
          </form>
          <p v-if="createError" class="field__error" role="alert">
            <Icon name="alert" :size="15" /><span>{{ createError }}</span>
          </p>

          <!-- 无相册提示 -->
          <div v-if="!state.albums.length" class="upload-no-album">
            <Icon name="photos" :size="22" />
            <div>
              <strong>{{ $t('upload.noAlbums') }}</strong>
              <p class="aux muted">{{ $t('upload.noAlbumsDesc') }}</p>
            </div>
          </div>

          <!-- 选择 / 拖拽区域 -->
          <div
            v-if="state.albums.length"
            class="dropzone"
            :class="{ 'is-dragging': dragging }"
            role="button"
            tabindex="0"
            @click="pickFiles"
            @keydown.enter.prevent="pickFiles"
            @keydown.space.prevent="pickFiles"
            @dragover.prevent="dragging = true"
            @dragleave.prevent="dragging = false"
            @drop.prevent="onDrop"
          >
            <span class="dropzone__icon"><Icon name="upload" :size="22" /></span>
            <strong class="dropzone__title">
              {{ isMobile ? $t('upload.dropTitleMobile') : $t('upload.dropTitle') }}
            </strong>
            <span class="dropzone__hint">{{ $t('upload.dropHint') }}</span>
            <span class="btn btn--secondary btn--sm dropzone__btn">{{ $t('upload.chooseFiles') }}</span>
            <input
              ref="fileInput"
              class="sr-only"
              type="file"
              accept="image/*"
              multiple
              @change="onPick"
            />
          </div>

          <!-- 上传队列 -->
          <section v-if="state.uploads.length" class="queue">
            <div class="queue-head">
              <h3 class="queue-title">{{ $t('upload.queueTitle') }}</h3>
              <span class="aux muted">{{ $t('upload.queueCount', { count: state.uploads.length }) }}</span>
            </div>
            <ul class="queue-list">
              <li v-for="entry in state.uploads" :key="entry.id" class="queue-item">
                <span class="queue-thumb">
                  <img :src="entry.previewUrl" alt="" />
                </span>
                <div class="queue-info">
                  <div class="queue-name-row">
                    <span class="queue-name" :title="entry.name">{{ entry.name }}</span>
                    <span class="queue-size aux muted-soft">{{ formatBytes(entry.size) }}</span>
                  </div>
                  <div class="queue-status" :class="`is-${entry.status}`">
                    <template v-if="entry.status === 'uploading'">
                      {{ $t('upload.statusUploading', { percent: entry.progress }) }}
                    </template>
                    <template v-else-if="entry.status === 'linking'">{{ $t('upload.statusLinking') }}</template>
                    <template v-else-if="entry.status === 'queued'">{{ $t('upload.statusQueued') }}</template>
                    <template v-else-if="entry.status === 'done'">{{ $t('upload.statusDone') }}</template>
                    <template v-else-if="entry.status === 'linkFailed'">{{ $t('upload.statusLinkFailed') }}</template>
                    <template v-else-if="entry.status === 'terminated'">{{ $t('upload.statusTerminated') }}</template>
                    <template v-else>{{ $t('upload.statusFailed') }}</template>
                  </div>
                  <div v-if="entry.status === 'uploading'" class="progress" role="progressbar" :aria-valuenow="entry.progress" aria-valuemin="0" aria-valuemax="100">
                    <span class="progress__bar" :style="{ width: `${entry.progress}%` }"></span>
                  </div>
                  <p v-if="entry.error" class="queue-error">
                    <Icon name="alert" :size="13" />
                    <span>{{ entry.error }}</span>
                  </p>
                  <p v-if="entry.status === 'linkFailed'" class="queue-hint aux muted">{{ $t('upload.linkRetryHint') }}</p>
                </div>
                <div class="queue-actions">
                  <button
                    v-if="(entry.status === 'failed' || entry.status === 'linkFailed') && entry.retryable"
                    type="button"
                    class="btn btn--secondary btn--sm"
                    @click="retryUpload(entry.id)"
                  >
                    {{ entry.mediaId ? $t('upload.retryLink') : $t('upload.retry') }}
                  </button>
                  <button
                    v-if="entry.status !== 'uploading' && entry.status !== 'linking'"
                    type="button"
                    class="icon-btn queue-remove"
                    :aria-label="$t('upload.remove')"
                    :title="$t('upload.remove')"
                    @click="removeUpload(entry.id)"
                  >
                    <Icon name="close" :size="16" />
                  </button>
                </div>
              </li>
            </ul>
          </section>

          <p v-else-if="state.albums.length" class="upload-empty aux muted">{{ $t('upload.emptyState') }}</p>
        </div>

        <footer v-if="state.uploads.length" class="upload-foot">
          <span class="upload-summary aux muted">
            {{ $t('upload.footerDone', { done: summary.done, total: summary.total }) }}
          </span>
          <div class="upload-foot__actions">
            <button
              v-if="summary.failed"
              type="button"
              class="btn btn--secondary btn--sm"
              @click="retryAllFailed"
            >
              {{ $t('upload.retryAll') }}
            </button>
            <button type="button" class="btn btn--primary btn--sm" @click="close">{{ $t('upload.finish') }}</button>
          </div>
        </footer>
      </aside>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import Icon from './Icon.vue'
import {
  state,
  enqueueUploads,
  retryUpload,
  retryAllFailed,
  removeUpload,
  uploadSummary,
  createAlbum,
  setUploadTarget,
  closeUploadPanel
} from '../lib/store.js'
import { formatBytes } from '../lib/format.js'
import { errorText, t } from '../i18n/index.js'
import { toast } from '../lib/toast.js'

const fileInput = ref(null)
const newAlbumInput = ref(null)
const dragging = ref(false)
const isMobile = ref(false)
let mediaQuery = null

const creating = ref(false)
const creatingBusy = ref(false)
const newAlbumName = ref('')
const createError = ref('')

const summary = computed(() => uploadSummary())

function updateViewport() {
  isMobile.value = typeof window !== 'undefined' ? window.matchMedia('(max-width: 767px)').matches : false
}

onMounted(() => {
  updateViewport()
  mediaQuery = window.matchMedia('(max-width: 767px)')
  if (mediaQuery.addEventListener) mediaQuery.addEventListener('change', updateViewport)
})

onUnmounted(() => {
  if (mediaQuery?.removeEventListener) mediaQuery.removeEventListener('change', updateViewport)
})

function close() {
  closeUploadPanel()
}

function pickFiles() {
  fileInput.value?.click()
}

function onPick(event) {
  const files = event.target?.files
  if (files && files.length) {
    enqueueUploads(files, state.uploadTargetAlbumId)
  }
  if (event.target) event.target.value = ''
}

function onDrop(event) {
  dragging.value = false
  const files = event.dataTransfer?.files
  if (files && files.length) enqueueUploads(files, state.uploadTargetAlbumId)
}

function onTargetChange(value) {
  setUploadTarget(value ? Number(value) : null)
}

function startCreate() {
  creating.value = true
  createError.value = ''
  newAlbumName.value = ''
  nextTick(() => newAlbumInput.value?.focus())
}

function cancelCreate() {
  creating.value = false
  createError.value = ''
  newAlbumName.value = ''
}

async function submitInlineAlbum() {
  const name = newAlbumName.value.trim()
  if (!name) {
    createError.value = t('albums.nameRequired')
    return
  }
  if (name.length > 60) {
    createError.value = t('albums.nameTooLong')
    return
  }
  creatingBusy.value = true
  createError.value = ''
  const result = await createAlbum({ name })
  creatingBusy.value = false
  if (!result.ok) {
    createError.value = errorText(result.error?.reason, result.error?.message)
    return
  }
  setUploadTarget(result.album.id)
  creating.value = false
  toast.success(t('albums.createdToast'))
}
</script>

<style scoped>
.upload-backdrop {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  background: rgba(24, 16, 18, 0.36);
  display: flex;
  justify-content: flex-end;
  animation: fade-in var(--dur-2) var(--ease);
}

.upload-panel {
  width: min(460px, 100%);
  height: 100%;
  background: var(--c-surface);
  display: flex;
  flex-direction: column;
  box-shadow: var(--shadow-3);
  animation: drawer-in var(--dur-3) var(--ease);
}

@keyframes drawer-in {
  from { transform: translateX(24px); opacity: 0.6; }
  to { transform: none; opacity: 1; }
}

.upload-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-3);
  padding: 20px 20px 14px 24px;
  border-bottom: 1px solid var(--c-line);
}

.upload-title {
  font-size: var(--fs-h3);
  font-weight: var(--fw-semibold);
  line-height: 1.35;
}

.upload-body {
  flex: 1;
  overflow-y: auto;
  padding: 18px 24px 24px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.upload-target {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.upload-new-link {
  align-self: flex-start;
}

.inline-create {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

.inline-create .input {
  flex: 1;
  min-width: 160px;
}

.upload-no-album {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 16px;
  border-radius: var(--r-card);
  background: var(--c-bg);
  border: 1px solid var(--c-line);
  color: var(--c-ink-2);
}

.upload-no-album strong {
  display: block;
  color: var(--c-ink);
  font-weight: var(--fw-medium);
  font-size: 14px;
}

.dropzone {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 6px;
  padding: 28px 16px 22px;
  border-radius: var(--r-lg);
  border: 1.5px dashed var(--c-line-strong);
  background: var(--c-bg);
  cursor: pointer;
  transition: border-color var(--dur-1) var(--ease), background-color var(--dur-1) var(--ease);
}

.dropzone:hover,
.dropzone.is-dragging {
  border-color: var(--c-burgundy-700);
  background: var(--c-burgundy-50);
}

.dropzone__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--c-surface);
  color: var(--c-burgundy-800);
  border: 1px solid var(--c-line);
  margin-bottom: 4px;
}

.dropzone__title {
  font-size: 15px;
  font-weight: var(--fw-semibold);
}

.dropzone__hint {
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
  line-height: 1.5;
  max-width: 30ch;
}

.dropzone__btn {
  margin-top: 8px;
  pointer-events: none;
}

.queue-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 8px;
}

.queue-title {
  font-size: 14px;
  font-weight: var(--fw-semibold);
}

.queue-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.queue-item {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 10px;
  border: 1px solid var(--c-line);
  border-radius: var(--r-card);
  background: var(--c-surface);
}

.queue-thumb {
  width: 52px;
  height: 52px;
  border-radius: 9px;
  overflow: hidden;
  background: var(--c-bg-sunken);
  flex: none;
}

.queue-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.queue-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.queue-name-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.queue-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: var(--fw-medium);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.queue-size {
  flex: none;
}

.queue-status {
  font-size: 12px;
  color: var(--c-ink-2);
}

.queue-status.is-done {
  color: var(--c-success);
}

.queue-status.is-failed,
.queue-status.is-linkFailed {
  color: var(--c-danger);
}

.queue-error {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--c-danger);
}

.queue-error :deep(.icon) {
  margin-top: 2px;
  flex: none;
}

.queue-hint {
  font-size: 12px;
}

.progress {
  height: 4px;
  margin-top: 4px;
  border-radius: 999px;
  background: var(--c-burgundy-100);
  overflow: hidden;
}

.progress__bar {
  display: block;
  height: 100%;
  background: var(--c-burgundy-800);
  border-radius: inherit;
  transition: width var(--dur-2) var(--ease);
}

.queue-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  flex: none;
}

.queue-remove {
  width: 30px;
  height: 30px;
}

.upload-empty {
  text-align: center;
  padding: 18px 0 6px;
}

.upload-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 24px;
  border-top: 1px solid var(--c-line);
  background: var(--c-bg);
}

.upload-foot__actions {
  display: flex;
  gap: 8px;
}

@media (max-width: 767px) {
  .upload-backdrop {
    background: transparent;
  }

  .upload-panel {
    width: 100%;
    height: 100%;
    animation: sheet-up var(--dur-3) var(--ease);
  }

  @keyframes sheet-up {
    from { transform: translateY(28px); opacity: 0.7; }
    to { transform: none; opacity: 1; }
  }

  .upload-head {
    padding: calc(14px + env(safe-area-inset-top)) 12px 12px 16px;
  }

  .upload-body {
    padding: 16px 16px 20px;
  }

  .upload-foot {
    padding: 10px 16px calc(10px + env(safe-area-inset-bottom));
  }

  .upload-foot__actions .btn {
    min-height: 42px;
  }
}

/* M03 手机上传：目标相册整行、队列长文件名省略、底部操作不溢出 */
@media (max-width: 767px) {
  .upload-target { flex-wrap: wrap; }
  .upload-target select, .upload-target .select { flex: 1 1 100%; min-height: 44px; }
  .upload-foot { flex-wrap: wrap; gap: 8px; }
  .upload-foot__actions { flex-wrap: wrap; }
  .upload-title { overflow-wrap: anywhere; }
}
</style>
