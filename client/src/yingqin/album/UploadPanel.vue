<template>
  <section class="yq-upload">
    <h3>{{ t('upload.title') }}</h3>
    <label class="yq-upload__label">{{ t('upload.targetAlbum') }}
      <select v-model.number="target" class="yq-upload__select">
        <option :value="0" disabled>{{ t('upload.targetPlaceholder') }}</option>
        <option v-for="a in albumState.albums" :key="a.id" :value="a.id">{{ a.name }}</option>
      </select>
    </label>
    <div class="yq-upload__drop" :class="{ 'is-over': over }"
      @dragover.prevent="over = true" @dragleave="over = false" @drop.prevent="onDrop" @click="pick">
      <strong>{{ t('upload.dropTitle') }}</strong>
      <span>{{ t('upload.dropHint') }}</span>
      <input ref="input" type="file" accept="image/*" multiple hidden @change="onPick" />
    </div>
    <p v-if="notice" class="yq-upload__notice" role="status">{{ notice }}</p>
    <ul v-if="notices.length" class="yq-upload__notices" role="status">
      <li v-for="(n, i) in notices" :key="i">{{ noticeText(n) }}</li>
    </ul>
    <ul v-if="albumState.uploads.length" class="yq-upload__list">
      <li v-for="u in albumState.uploads" :key="u.id">
        <span class="yq-upload__name">{{ u.name }}</span>
        <span>{{ statusText(u) }}</span>
        <progress v-if="['uploading','linking'].includes(u.status)" :value="u.progress" max="100" />
        <button v-if="['failed','linkFailed'].includes(u.status) && u.retryable !== false" type="button" @click="onRetry(u)">
          {{ u.status === 'linkFailed' ? t('upload.retryLink') : t('upload.retry') }}
        </button>
        <button v-if="['queued','failed','linkFailed'].includes(u.status)" type="button" @click="cancelUpload(u)">
          {{ t('upload.remove') }}
        </button>
      </li>
    </ul>
    <button v-if="albumState.uploads.some(u => ['failed','linkFailed'].includes(u.status) && u.retryable !== false)"
      type="button" @click="onRetryAll">{{ t('upload.retryAll') }}</button>
    <button v-if="albumState.uploads.some(u => u.status === 'done')" type="button" @click="clearFinishedUploads">
      {{ t('upload.finish') }}
    </button>
  </section>
</template>

<script setup>
import { ref, watch } from 'vue'
import { albumState, enqueueUploads, retryUpload, retryAllFailedUploads, cancelUpload, clearFinishedUploads } from './albumStore.js'
import { t } from '../i18n/index.js'

const props = defineProps({ albumId: { type: Number, default: 0 } })
const emit = defineEmits(['settled'])
const target = ref(props.albumId || 0)
const over = ref(false)
const notice = ref('')
const notices = ref([])
const input = ref(null)
watch(() => props.albumId, (v) => { if (v) target.value = v })
watch(() => albumState.uploads.map((u) => u.status).join(','), (s) => {
  if (s && !/(queued|uploading|linking)/.test(s)) emit('settled')
})
function pick() { input.value?.click() }
async function add(files) {
  if (!target.value) { notice.value = t('upload.needTarget'); return }
  notice.value = ''
  const r = await enqueueUploads([...files], target.value)
  // P2-02：不合法/重复/重试/复用逐项提示，不再只报一个重复计数
  notices.value = r.notices || []
  if (r.rejected) notice.value = t('upload.rejectedSummary', { count: r.rejected })
  else if (r.skipped) notice.value = t('upload.duplicateSkipped', { count: r.skipped })
}
function noticeText(n) {
  if (n.action === 'rejected') {
    const key = n.reason === 'empty' ? 'upload.emptyFile'
      : n.reason === 'not-image' ? 'upload.notImage' : 'upload.tooLarge'
    return t(key, { name: n.name })
  }
  const map = {
    'skip-active-duplicate': 'upload.duplicateActive',
    'skip-done-duplicate': 'upload.duplicateDone',
    'retry-link': 'upload.duplicateRetryLink',
    'retry-upload': 'upload.duplicateRetryUpload',
    'enqueue-reuse-media': 'upload.duplicateReuseMedia',
    'enqueue-similar-metadata': 'upload.similarMetadataKept',
    'enqueue-unverified-metadata': 'upload.unverifiedMetadataKept'
  }
  return map[n.action] ? t(map[n.action], { name: n.name }) : n.name
}
function onRetry(u) {
  // 原任务已属旧家庭/账号时 store 终止并返回 false，这里明确反馈不静默
  if (!retryUpload(u)) notice.value = t('upload.retryStale')
}
function onRetryAll() {
  if (!retryAllFailedUploads()) notice.value = t('upload.retryStale')
}
function onPick(e) { add(e.target.files || []); e.target.value = '' }
function onDrop(e) { over.value = false; add(e.dataTransfer?.files || []) }
function statusText(u) {
  const map = {
    queued: t('upload.statusQueued'), uploading: t('upload.statusUploading', { percent: u.progress }),
    linking: t('upload.statusLinking'), done: t('upload.statusDone'),
    failed: u.errorStage === 'validate'
      ? noticeText({ name: u.name, action: 'rejected', reason: u.error })
      : `${t('upload.statusFailed')}${u.error ? '：' + u.error : ''}`,
    linkFailed: t('upload.statusLinkFailed'), terminated: t('upload.statusTerminated')
  }
  return map[u.status] || u.status
}
</script>

<style scoped>
.yq-upload{background:var(--c-surface);border:1px solid var(--c-line);border-radius:var(--r-card);padding:20px;margin:20px 0}
.yq-upload h3{margin:0 0 14px}
.yq-upload__label{display:block;margin-bottom:14px;color:var(--c-ink-2)}
.yq-upload__select{display:block;width:100%;min-height:44px;margin-top:6px;border:1px solid var(--c-line-strong);border-radius:var(--r-input);background:var(--c-surface);color:var(--c-ink);padding:0 12px}
.yq-upload__drop{border:1.5px dashed var(--c-line-strong);border-radius:var(--r-lg);padding:28px;text-align:center;cursor:pointer;display:flex;flex-direction:column;gap:6px;color:var(--c-ink-2)}
.yq-upload__drop.is-over{border-color:var(--c-burgundy-700);background:var(--c-burgundy-50)}
.yq-upload__list{list-style:none;padding:0;margin:16px 0 0}
.yq-upload__list li{display:flex;align-items:center;gap:12px;padding:10px 0;border-top:1px solid var(--c-line);flex-wrap:wrap}
.yq-upload__name{flex:1;min-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.yq-upload button{min-height:40px;border:1px solid var(--c-line-strong);background:var(--c-surface);color:var(--c-ink);border-radius:var(--r-btn);padding:6px 14px;cursor:pointer}
.yq-upload__notice{color:var(--c-warning)}
.yq-upload__notices{list-style:none;padding:0;margin:8px 0 0;color:var(--c-warning);display:flex;flex-direction:column;gap:4px}
</style>
