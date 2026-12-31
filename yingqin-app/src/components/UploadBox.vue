<template>
  <div class="card upload-box">
    <h3>{{ real ? '上传家庭照片' : '上传照片 / 视频' }}</h3>
    <p v-if="real" class="sub">照片上传至家庭服务器，并加入选定的共享相册。当前仅支持图片，视频尚未接入。</p>
    <label v-if="real && !albumId" class="sub">选择目标相册
      <select v-model="selectedAlbum" :disabled="busy">
        <option value="">请选择相册</option>
        <option v-for="a in store.albums" :key="a.id" :value="a.id">{{ a.name }}</option>
      </select>
    </label>
    <p v-if="real && !store.albums.length" class="muted">请先创建共享相册。</p>
    <p v-else-if="!real" class="sub">
      模拟上传：文件<strong>未发送到服务器</strong>，只存入本机浏览器 IndexedDB，
      刷新页面后仍可查看；清除浏览器数据后将丢失。
    </p>

    <label v-if="real" class="sub">
      <input v-model="recoverOnly" type="checkbox" :disabled="busy" />
      找回未关联原图（重新选择原始照片，仅查找服务器已保存的文件，不重复上传）
    </label>
    <div
      class="dropzone"
      :class="{ over: dragging }"
      @click="pick"
      @dragover.prevent="dragging = true"
      @dragleave.prevent="dragging = false"
      @drop.prevent="onDrop"
    >
      <p>{{ real ? '点击选择，或把照片拖到这里（可多选）' : '点击选择，或把照片 / 视频拖到这里（可多选）' }}</p>
      <p class="muted">{{ real ? '逐个上传并关联相册，显示处理阶段' : '支持图片与视频文件，逐个保存并显示进度' }}</p>
      <button type="button" class="btn" @click.stop="pick" :disabled="real && (busy || !targetAlbum)">选择文件上传</button>
      <input
        ref="inputEl"
        type="file"
        :accept="real ? 'image/*' : 'image/*,video/*'"
        multiple
        style="display:none"
        @change="onPick"
      />
    </div>

    <ul v-if="items.length" class="queue">
      <li v-for="it in items" :key="it.key" class="queue-item">
        <div class="between">
          <span class="fname">
            <span class="tag">{{ it.kind === 'video' ? '视频' : '照片' }}</span>
            {{ it.name }}
            <small class="muted">{{ sizeText(it.size) }}</small>
          </span>
          <span class="muted">{{ statusText(it) }}</span>
        </div>
        <div class="progress"><i :style="{ width: it.progress + '%' }"></i></div>
        <p v-if="it.status === 'error'" class="err">
          {{ it.error }}
          <button type="button" class="btn ghost small" @click="retry(it)" :disabled="busy || !it.supported">{{ real && (it.uncertain || it.recoverOnly) ? '查找原图' : '重试' }}</button>
          <button type="button" class="btn ghost small" @click="remove(it)">移除</button>
        </p>
      </li>
    </ul>

    <div v-if="items.length" class="row" style="margin-top:12px">
      <span class="muted">已完成 {{ doneCount }} / {{ items.length }}</span>
      <button v-if="!busy && doneCount" type="button" class="btn ghost small" @click="clearDone">清除已完成</button>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onUnmounted } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { useStore, nid } from '../store.js'
import { putBlob } from '../lib/idb.js'

const props = defineProps({
  albumId: { type: String, default: '' },
})
const emit = defineEmits(['done'])

const store = useStore()
const real = store.mode === 'real'
const selectedAlbum = ref('')
const recoverOnly = ref(false)
const targetAlbum = computed(() => props.albumId || selectedAlbum.value)
const openedScope = real ? store.draftScope : null
let disposed = false
onUnmounted(() => { disposed = true; window.removeEventListener('beforeunload',beforeUnload) })
function hasActiveUpload() { return real && busy.value && openedScope === store.draftScope }
function beforeUnload(e) { if(hasActiveUpload()){e.preventDefault();e.returnValue=''} }
function blockDuringUpload() {
  if (hasActiveUpload()) { store.say('正在处理照片，请等待本次上传完成'); return false }
}
onBeforeRouteLeave(blockDuringUpload)
onBeforeRouteUpdate(blockDuringUpload)
window.addEventListener('beforeunload',beforeUnload)
const inputEl = ref(null)
const dragging = ref(false)
const items = ref([])
const busy = ref(false)
let seq = 0

const doneCount = computed(() => items.value.filter((i) => i.status === 'done').length)

function pick() {
  if (real && (busy.value || !targetAlbum.value || !store.albums.some(a => a.id === targetAlbum.value))) {
    store.say('请先选择目标相册，或等待当前上传完成'); return
  }
  inputEl.value?.click()
}
function onPick(ev) {
  enqueue([...(ev.target.files || [])])
  ev.target.value = ''
}
function onDrop(ev) {
  dragging.value = false
  enqueue([...(ev.dataTransfer?.files || [])])
}

function sizeText(n) {
  if (!n && n !== 0) return ''
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}
function statusText(it) {
  if (it.status === 'waiting') return '等待中'
  if (it.status === 'uploading') return real ? (it.mediaId ? '正在加入相册' : '正在上传') : '保存中 ' + it.progress + '%'
  if (it.status === 'done') return real ? '已加入共享相册' : '已保存到本机'
  return '失败'
}

function enqueue(files) {
  if (!files.length) return
  if (real && (busy.value || !openedScope || openedScope !== store.draftScope ||
      !store.albums.some(a => a.id === targetAlbum.value))) {
    store.say('请选择当前家庭的目标相册，并等待已有上传完成'); return
  }
  for (const file of files) {
    const kind = file.type.startsWith('video/') ? 'video' : file.type.startsWith('image/') ? 'photo' : ''
    items.value.push({
      key: 'u' + (++seq),
      file,
      name: file.name,
      size: file.size,
      kind: kind || 'photo',
      supported: real ? kind === 'photo' : !!kind,
      scope: openedScope, albumId: targetAlbum.value, mediaId: null, uncertain: false, recoverOnly: real && recoverOnly.value,
      status: 'waiting',
      progress: 0,
      error: '',
      photoId: nid('p'),
    })
  }
  run()
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function processOne(it) {
  it.status = 'uploading'
  it.error = ''
  it.progress = 5
  if (!it.supported) {
    it.status = 'error'
    it.progress = 0
    it.error = real ? '真实共享相册目前仅支持图片。' : '不支持的文件类型，只接受图片或视频。'
    return false
  }
  if (real) {
    if (disposed || it.scope !== store.draftScope) {
      it.status = 'error'; it.uncertain = true; it.error = '家庭已切换，请重新进入相册。'; return false
    }
    try {
      await store.uploadAlbumImage(it.file, it.albumId, {
        scope: it.scope, mediaId: it.mediaId, recoverOnly: it.recoverOnly,
        onMedia: id => { it.mediaId = id; it.progress = 70 },
      })
      it.progress = 100
      it.status = 'done'
      return true
    } catch (e) {
      it.status = 'error'
      it.progress = it.mediaId ? 70 : 0
      it.uncertain = !it.mediaId && (e?.status === 0 || (e?.status >= 200 && e?.status < 300) || e?.status >= 500 ||
        e?.code === 'stale-scope' || e?.code === 'upload-uncertain' || e?.name !== 'RealApiError')
      it.error = it.recoverOnly && !it.mediaId ? (e?.message || '未找到可恢复原图，未重复上传') : it.uncertain ? '上传结果未确认，可点击查找原图，不会重复上传。'
        : it.mediaId ? '原图已上传，加入相册失败，可重试关联：' + (e?.message || '')
        : '上传失败：' + (e?.message || '请检查后重试')
      return false
    }
  }
  try {
    // 模拟上传进度（未发送服务器）；真实动作是把 Blob 写入本机 IndexedDB。
    for (const p of [25, 50, 75]) { await sleep(90); it.progress = p }
    await putBlob(it.photoId, it.file)
    it.progress = 90
    store.addPhoto({
      id: it.photoId,
      src: 'idb:' + it.photoId,
      title: it.name.replace(/\.[^.]+$/, '') || '未命名',
      date: new Date().toISOString().slice(0, 10),
      place: '未标注地点',
      members: [],
      album: props.albumId || store.albums[0]?.id || '',
      fav: false,
      desc: it.kind === 'video' ? '本机上传的视频，仅保存在本机浏览器。' : '本机上传的照片，仅保存在本机浏览器。',
      kind: it.kind,
      mediaType: it.kind,
      mime: it.file.type,
    })
    it.progress = 100
    it.status = 'done'
    return true
  } catch (e) {
    it.status = 'error'
    it.progress = 0
    it.error = '保存到本机失败' + (e?.message ? '：' + e.message : '') + '，可重试。'
    return false
  }
}

async function run() {
  if (busy.value) return
  busy.value = true
  let finished = 0
  try {
    for (const it of items.value) {
      if (disposed) break
      if (it.status !== 'waiting') continue
      if (await processOne(it)) finished++
    }
  } finally {
    busy.value = false
  }
  if (finished && !disposed && (!real || openedScope === store.draftScope)) {
    if (real) {
      const refreshed = await store.refreshMedia()
      if (!disposed && openedScope === store.draftScope) {
        store.say('已上传并加入相册 ' + finished + ' 张照片' + (refreshed ? '' : '，请手动刷新列表'))
      }
    } else store.say(`已保存 ${finished} 个文件到本机（模拟上传，未发送到服务器）`)
    emit('done', { count: finished })
  }
  // 处理期间新加入的等待项
  if (!disposed && items.value.some((i) => i.status === 'waiting')) run()
}

async function retry(it) {
  if (busy.value || it.status === 'done' || !it.supported || (real && it.scope !== store.draftScope)) return
  if(real && it.uncertain) it.recoverOnly = true
  it.uncertain = false
  it.status = 'waiting'
  it.progress = 0
  await run()
}
function remove(it) {
  if (real && it.mediaId && it.status !== 'done') store.say('已移除任务；服务器上的原图不会被删除。')
  items.value = items.value.filter((i) => i.key !== it.key)
}
function clearDone() {
  items.value = items.value.filter((i) => i.status !== 'done')
}
</script>

<style scoped>
.upload-box { margin-bottom: 18px; }
.dropzone {
  border: 2px dashed var(--line); border-radius: var(--r);
  padding: 26px 18px; text-align: center; cursor: pointer; margin-top: 12px;
  transition: border-color .2s, background .2s;
}
.dropzone:hover, .dropzone.over { border-color: var(--burgundy); background: var(--blush); }
.dropzone p { margin: 4px 0 12px; }
.queue { list-style: none; margin: 16px 0 0; padding: 0; display: grid; gap: 14px; }
.fname { font-weight: 600; word-break: break-all; }
.tag {
  display: inline-block; background: var(--blush); color: var(--burgundy);
  border-radius: 999px; padding: 1px 9px; font-size: 12px; margin-right: 6px;
}
.err { color: var(--danger); margin: 8px 0 0; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.btn.small { padding: 6px 12px; font-size: 13px; }
</style>
