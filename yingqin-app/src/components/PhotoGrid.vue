<template>
  <div>
    <div class="row toolbar">
      <button v-if="!selecting" type="button" class="btn ghost small" @click="enterSelect()">选择（批量管理）</button>
      <template v-else>
        <b>已选 {{ picked.size }} 项</b>
        <button type="button" class="btn ghost small" @click="toggleAll" :disabled="batchBusy">
          {{ picked.size === photos.length && photos.length ? '取消全选' : '全选' }}
        </button>
        <button type="button" class="btn ghost small" :disabled="!picked.size || batchBusy || (real && store.favoriteSaving)" @click="batchFav">批量收藏</button>
        <span class="row" style="gap:8px">
          <select v-model="moveTarget" class="input move-select" aria-label="选择目标相册" :disabled="batchBusy">
            <option value="">{{ real ? '追加到相册…' : '移动到相册…' }}</option>
            <option v-for="a in store.albums" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
          <button type="button" class="btn ghost small" :disabled="!picked.size || !moveTarget || batchBusy" @click="batchMove">{{ real ? '追加' : '移动' }}</button>
        </span>
        <button v-if="!real" type="button" class="btn danger small" :disabled="!picked.size" @click="batchDelete">批量删除</button>
        <button type="button" class="btn ghost small" @click="exitSelect" :disabled="batchBusy">退出选择</button>
      </template>
      <span v-if="!selecting && photos.length" class="muted">单击查看大图，长按或右键进入选择模式</span>
    </div>

    <p v-if="real && selecting" class="muted">批量收藏与追加只处理已选择的照片，保留原图和原相册。暂不开放批量删除。</p>
    <div v-if="photos.length" class="grid g4">
      <div
        v-for="(p, i) in photos"
        :key="p.id"
        class="photo cell"
        :class="{ picked: selecting && picked.has(p.id) }"
        tabindex="0"
        role="button"
        :aria-label="p.title"
        @click="onClick(p, i)"
        @keydown.enter.prevent="onClick(p, i)"
        @keydown.space.prevent="onClick(p, i)"
        @contextmenu.prevent="enterSelect(p.id)"
        @pointerdown="pressStart(p)"
        @pointerup="pressCancel"
        @pointerleave="pressCancel"
        @pointermove="pressCancel"
      >
        <video
          v-if="isVideo(p) && videoSrc[p.id]"
          :src="videoSrc[p.id]"
          muted
          playsinline
          preload="metadata"
          class="thumb-video"
        ></video>
        <SafeImg v-else :src="isVideo(p) ? '' : p.src" :alt="p.title" />
        <span v-if="isVideo(p)" class="video-badge">▶ 视频</span>
        <button
          v-if="!selecting" :disabled="real && store.favoriteSaving"
          type="button"
          class="fav-btn"
          :class="{ on: p.fav }"
          :aria-label="p.fav ? '取消收藏' : '收藏'"
          :title="p.fav ? '取消收藏' : '收藏'"
          @click.stop="store.toggleFav(p.id)"
          @pointerdown.stop
        >{{ p.fav ? '♥' : '♡' }}</button>
        <span v-if="selecting" class="check" :class="{ on: picked.has(p.id) }">{{ picked.has(p.id) ? '✓' : '' }}</span>
        <div class="cap">{{ p.title }}<br /><small>{{ p.date }} · {{ p.place }}</small></div>
      </div>
    </div>
    <div v-else class="empty">这里还没有照片，上传第一张吧。</div>

    <PhotoViewer v-if="viewIndex !== null" :photos="photos" :index="viewIndex" @close="viewIndex = null" />
  </div>
</template>

<script setup>
import { ref, watch, onUnmounted } from 'vue'
import { useStore } from '../store.js'
import { resolveSrc } from '../lib/idb.js'
import SafeImg from './SafeImg.vue'
import PhotoViewer from './PhotoViewer.vue'

const props = defineProps({
  photos: { type: Array, required: true },
})
const store = useStore()
const real = store.mode === 'real'
const openedScope = real ? store.draftScope : null
const batchBusy = ref(false)
let disposed = false
onUnmounted(()=>{disposed=true;pressCancel()})

const viewIndex = ref(null)
const selecting = ref(false)
const picked = ref(new Set())
const moveTarget = ref('')

function isVideo(p) {
  return p.kind === 'video' || p.mediaType === 'video' || p.type === 'video'
    || (typeof p.mime === 'string' && p.mime.startsWith('video/'))
    || /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(p.src || '')
}

// 视频缩略图：解析 idb: 源为 objectURL，组件卸载/列表变化时回收。
const videoSrc = ref({})
let videoUrls = []
watch(() => props.photos, async (list) => {
  const old = videoUrls
  videoUrls = []
  const next = {}
  for (const p of list) {
    if (!isVideo(p)) continue
    try {
      const url = await resolveSrc(p.src)
      if (url) { next[p.id] = url; if (url.startsWith('blob:')) videoUrls.push(url) }
    } catch (e) { /* 解析失败则显示占位 */ }
  }
  videoSrc.value = next
  old.forEach((u) => URL.revokeObjectURL(u))
  // 列表变化后剔除已不存在的勾选
  const ids = new Set(list.map((p) => p.id))
  if ([...picked.value].some((id) => !ids.has(id))) {
    picked.value = new Set([...picked.value].filter((id) => ids.has(id)))
  }
}, { immediate: true })
onUnmounted(() => videoUrls.forEach((u) => URL.revokeObjectURL(u)))

// 长按进入选择模式
let pressTimer = null
let longPressed = false
function pressStart(p) {
  if (batchBusy.value) return
  longPressed = false
  pressCancel()
  pressTimer = setTimeout(() => {
    longPressed = true
    if (!selecting.value) enterSelect(p.id)
    else toggle(p.id)
  }, 550)
}
function pressCancel() {
  if (pressTimer) { clearTimeout(pressTimer); pressTimer = null }
}

function onClick(p, i) {
  if (longPressed) { longPressed = false; return }
  if (selecting.value) toggle(p.id)
  else viewIndex.value = i
}
function toggle(id) {
  if(batchBusy.value)return
  const next = new Set(picked.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  picked.value = next
}
function enterSelect(id) {
  if (batchBusy.value) return
  selecting.value = true
  if (id) toggle(id)
}
function exitSelect() {
  selecting.value = false
  picked.value = new Set()
  moveTarget.value = ''
}
function toggleAll() {
  picked.value = picked.value.size === props.photos.length
    ? new Set()
    : new Set(props.photos.map((p) => p.id))
}
async function batchFav() {
  if(real){
    if(batchBusy.value||store.favoriteSaving||openedScope!==store.draftScope)return
    const ids=[...picked.value];batchBusy.value=true
    let ok=0,failed=[]
    try{
      for(const id of ids){
        if(disposed||openedScope!==store.draftScope)break
        if(await store.setFavorite(id,true))ok++;else failed.push(id)
      }
      if(!disposed&&openedScope===store.draftScope){
        store.say('收藏成功 '+ok+' 张'+(failed.length?'，失败 '+failed.length+' 张，可重试':''))
        picked.value=new Set(failed);if(!failed.length)exitSelect()
      }
    }finally{batchBusy.value=false}
    return
  }
  let n = 0
  for (const id of picked.value) {
    const p = store.photo(id)
    if (p && !p.fav) { p.fav = true; n++ }
  }
  store.save()
  store.say(n ? `已收藏 ${n} 项` : '所选都已收藏')
  exitSelect()
}
async function batchMove() {
  if(real){
    if(batchBusy.value||openedScope!==store.draftScope)return
    const target=moveTarget.value,ids=[...picked.value];batchBusy.value=true
    let ok=0,failed=[]
    try{
      // Capture the selected IDs and destination before awaiting; never move/delete originals.
      for(const id of ids){
        if(disposed||openedScope!==store.draftScope)break
        const p=store.photo(id)
        if(p?.albumIds?.includes(target)||await store.addPhotoToAlbum(id,target,{refresh:false}))ok++;else failed.push(id)
      }
      if(openedScope===store.draftScope && ok){await store.refreshMedia();if(store.favoritePage&&openedScope===store.draftScope)await store.refreshFavorites()}
      if(!disposed&&openedScope===store.draftScope){
        store.say('已关联 '+ok+' 张（含原有）'+(failed.length?'，失败 '+failed.length+' 张，可重试':''))
        picked.value=new Set(failed);if(!failed.length)exitSelect()
      }
    }finally{batchBusy.value=false}
    return
  }
  const target = store.album(moveTarget.value)
  if (!target) return
  let n = 0
  for (const id of picked.value) {
    const p = store.photo(id)
    if (p) { p.album = target.id; n++ }
  }
  store.save()
  store.say(`已移动 ${n} 项到「${target.name}」`)
  exitSelect()
}
function batchDelete() {
  const ids = [...picked.value]
  store.ask({
    title: `删除选中的 ${ids.length} 项？`,
    body: '删除后会进入回收站，可以恢复；本机文件在彻底删除前保留。',
    ok: '删除',
    onOk: () => {
      ids.forEach((id) => store.deletePhoto(id))
      store.say('已移入回收站')
      exitSelect()
    },
  })
}
</script>

<style scoped>
.toolbar { margin: 10px 0 16px; flex-wrap: wrap; }
.btn.small { padding: 7px 14px; font-size: 13.5px; }
.btn.small:disabled { opacity: .45; cursor: not-allowed; }
.move-select { width: auto; padding: 7px 12px; }
.cell { user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; outline: none; }
.cell:focus-visible { box-shadow: 0 0 0 3px var(--burgundy); }
.cell.picked { box-shadow: 0 0 0 3px var(--burgundy); }
.thumb-video { width: 100%; height: 100%; object-fit: cover; aspect-ratio: 4/3; display: block; background: #1d1d1f; }
.video-badge {
  position: absolute; top: 10px; left: 10px; z-index: 2;
  background: rgba(20,12,14,.72); color: #fff; border-radius: 999px;
  padding: 2px 10px; font-size: 12px; font-weight: 700;
}
.fav-btn {
  position: absolute; top: 8px; right: 8px; z-index: 2;
  width: 36px; height: 36px; border-radius: 50%;
  background: rgba(20,12,14,.45); color: #fff; font-size: 19px; line-height: 1;
  opacity: 0; transition: opacity .2s;
}
.cell:hover .fav-btn, .cell:focus-within .fav-btn, .fav-btn.on { opacity: 1; }
.fav-btn.on { color: #ffb3c2; }
@media (hover: none) { .fav-btn { opacity: 1; } }
.check {
  position: absolute; top: 10px; left: 10px; z-index: 2;
  width: 28px; height: 28px; border-radius: 50%;
  border: 2px solid #fff; background: rgba(20,12,14,.35); color: #fff;
  display: grid; place-items: center; font-weight: 700;
}
.check.on { background: var(--burgundy); }
</style>
