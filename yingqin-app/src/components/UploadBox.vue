<template>
  <div class="card upload-box">
    <h3>上传照片 / 视频</h3>
    <p class="sub">
      模拟上传：文件<strong>未发送到服务器</strong>，只存入本机浏览器 IndexedDB，
      刷新页面后仍可查看；清除浏览器数据后将丢失。
    </p>

    <div
      class="dropzone"
      :class="{ over: dragging }"
      @click="pick"
      @dragover.prevent="dragging = true"
      @dragleave.prevent="dragging = false"
      @drop.prevent="onDrop"
    >
      <p>点击选择，或把照片 / 视频拖到这里（可多选）</p>
      <p class="muted">支持图片与视频文件，逐个保存并显示进度</p>
      <button type="button" class="btn" @click.stop="pick">选择文件上传</button>
      <input
        ref="inputEl"
        type="file"
        accept="image/*,video/*"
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
          <button type="button" class="btn ghost small" @click="retry(it)">重试</button>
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
import { ref, computed } from 'vue'
import { useStore, nid } from '../store.js'
import { putBlob } from '../lib/idb.js'

const props = defineProps({
  albumId: { type: String, default: '' },
})
const emit = defineEmits(['done'])

const store = useStore()
const inputEl = ref(null)
const dragging = ref(false)
const items = ref([])
const busy = ref(false)
let seq = 0

const doneCount = computed(() => items.value.filter((i) => i.status === 'done').length)

function pick() { inputEl.value?.click() }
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
  if (it.status === 'uploading') return '保存中 ' + it.progress + '%'
  if (it.status === 'done') return '已保存到本机'
  return '失败'
}

function enqueue(files) {
  if (!files.length) return
  for (const file of files) {
    const kind = file.type.startsWith('video/') ? 'video' : file.type.startsWith('image/') ? 'photo' : ''
    items.value.push({
      key: 'u' + (++seq),
      file,
      name: file.name,
      size: file.size,
      kind: kind || 'photo',
      supported: !!kind,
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
    it.error = '不支持的文件类型，只接受图片或视频。'
    return false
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
      if (it.status !== 'waiting') continue
      if (await processOne(it)) finished++
    }
  } finally {
    busy.value = false
  }
  if (finished) {
    store.say(`已保存 ${finished} 个文件到本机（模拟上传，未发送到服务器）`)
    emit('done', { count: finished })
  }
  // 处理期间新加入的等待项
  if (items.value.some((i) => i.status === 'waiting')) run()
}

async function retry(it) {
  if (busy.value || it.status === 'done') return
  it.status = 'waiting'
  it.progress = 0
  await run()
}
function remove(it) {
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
