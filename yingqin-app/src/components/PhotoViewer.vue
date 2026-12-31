<template>
  <div v-if="photo" class="viewer" tabindex="0">
    <div class="bar">
      <button type="button" @click="emit('close')">← 返回</button>
      <b>{{ photo.title }}</b>
      <span style="opacity:.75">{{ photo.date }} · {{ photo.place }}</span>
      <span v-if="isVideo" class="vtag">视频</span>
      <span style="flex:1"></span>
      <span style="opacity:.75">{{ i + 1 }} / {{ photos.length }}</span>
      <button type="button" @click="prev">上一张</button>
      <button type="button" @click="next">下一张</button>
      <div class="more-wrap">
        <button type="button" aria-haspopup="menu" :aria-expanded="menuOpen" @click="menuOpen = !menuOpen">更多 ⋯</button>
        <div v-if="menuOpen" class="menu" role="menu">
          <button type="button" @click="run(setAlbumCover)">设为相册封面</button>
          <button v-if="store.mode !== 'real' || store.user.familyRole === 'owner'" type="button" :disabled="store.mode === 'real' && (store.homeCoverSaving || store.homeCoverLoading)" @click="run(setFamilyCover)">设为家庭封面</button>
          <button type="button" :disabled="store.mode === 'real' && store.favoriteSaving" @click="run(toggleFav)">{{ photo.fav ? '取消收藏' : '收藏' }}</button>
          <button type="button" @click="openPanel('album')">添加到其他相册</button>
          <button v-if="store.mode !== 'real'" type="button" @click="openPanel('edit')">编辑照片信息</button>
          <button v-if="store.mode !== 'real'" type="button" @click="openPanel('story')">关联故事</button>
          <button type="button" @click="run(startInterview)">发起 AI 采访</button>
          <button type="button" @click="run(download)">下载</button>
          <button v-if="store.mode !== 'real' || canRemove" type="button" class="danger-item" @click="openPanel('delete')">{{ store.mode === 'real' ? '从当前相册移除' : '删除' }}</button>
        </div>
      </div>
    </div>

    <video
      v-if="isVideo && videoUrl"
      class="main-video"
      :src="videoUrl"
      controls
      playsinline
      @touchstart="ts = $event.touches[0].clientX"
      @touchend="swipe"
    ></video>
    <div v-else-if="isVideo" class="main-video video-missing">视频文件在本机未找到，可能已被清除浏览器数据。</div>
    <SafeImg
      v-else
      class="main"
      :src="photo.src"
      :alt="photo.title"
      @touchstart="ts = $event.touches[0].clientX"
      @touchend="swipe"
    />

    <div class="bar">
      <button type="button" :disabled="store.mode === 'real' && store.favoriteSaving" @click="toggleFav">{{ photo.fav ? '♥ 已收藏' : '♡ 收藏' }}</button>
      <button v-if="store.mode !== 'real'" type="button" @click="openPanel('edit')">编辑信息</button>
      <button type="button" @click="startInterview">发起 AI 采访</button>
      <button type="button" @click="download">下载</button>
    </div>
    <p class="info">
      {{ photo.desc }}
      <br />
      关联家人：{{ memberNames || '未关联' }}
      · 所属相册：{{ store.album(photo.album)?.name || '全部照片（未归入相册）' }}
    </p>

    <!-- 添加到其他相册 -->
    <div v-if="panel === 'album'" class="panel-wrap" @click.self="panel = ''">
      <form class="panel" @submit.prevent="confirmMoveAlbum">
        <h3>添加到其他相册</h3>
        <label class="f">
          <span>选择相册</span>
          <select v-model="moveAlbumId" class="input" required>
            <option value="" disabled>请选择相册</option>
            <option v-for="a in store.albums" :key="a.id" :value="a.id" :disabled="store.mode === 'real' ? photo.albumIds?.includes(a.id) : a.id === photo.album">
              {{ a.name }}{{ a.id === photo.album ? '（当前相册）' : '' }}
            </option>
          </select>
        </label>
        <p class="muted">{{ store.mode === 'real' ? '将原图关联至另一个相册，保留原有相册，不重复上传。' : '照片将归入所选相册（从当前相册移出），仍可在「全部照片」中看到。' }}</p>
        <div class="row panel-actions">
          <button type="button" class="btn ghost" @click="panel = ''">取消</button>
          <button type="submit" class="btn" :disabled="!moveAlbumId || savingAssociation">确认添加</button>
        </div>
      </form>
    </div>

    <!-- 编辑照片信息完整表单 -->
    <div v-if="panel === 'edit'" class="panel-wrap" @click.self="panel = ''">
      <form class="panel" @submit.prevent="saveEdit">
        <h3>编辑照片信息</h3>
        <label class="f"><span>名称</span><input v-model.trim="form.title" class="input" required placeholder="照片名称" /></label>
        <label class="f"><span>日期</span><input v-model="form.date" class="input" type="date" /></label>
        <label class="f"><span>地点</span><input v-model.trim="form.place" class="input" placeholder="拍摄地点" /></label>
        <label class="f"><span>描述</span><textarea v-model.trim="form.desc" class="input" rows="3" placeholder="这张照片背后的故事"></textarea></label>
        <fieldset class="f members">
          <legend>关联成员（可多选）</legend>
          <label v-for="m in store.members" :key="m.id" class="member-check">
            <input type="checkbox" :value="m.id" v-model="form.members" />
            {{ m.name }}<small class="muted">（{{ m.relation }}）</small>
          </label>
        </fieldset>
        <label class="f">
          <span>所属相册</span>
          <select v-model="form.album" class="input">
            <option value="">全部照片（未归入相册）</option>
            <option v-for="a in store.albums" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
        </label>
        <div class="row panel-actions">
          <button type="button" class="btn ghost" @click="panel = ''">取消</button>
          <button type="submit" class="btn">保存</button>
        </div>
      </form>
    </div>

    <!-- 关联故事 -->
    <div v-if="panel === 'story'" class="panel-wrap" @click.self="panel = ''">
      <form class="panel" @submit.prevent="confirmStory">
        <h3>关联故事</h3>
        <label class="f">
          <span>选择已有故事</span>
          <select v-model="storyId" class="input" required>
            <option value="" disabled>请选择故事</option>
            <option v-for="s in store.stories" :key="s.id" :value="s.id">{{ s.title }}</option>
          </select>
        </label>
        <fieldset class="f members">
          <legend>关联方式</legend>
          <label class="member-check"><input type="radio" value="cover" v-model="storyMode" /> 把这张照片设为该故事的封面</label>
          <label class="member-check"><input type="radio" value="record" v-model="storyMode" /> 记录关联（照片记入该故事，不换封面）</label>
        </fieldset>
        <p v-if="!store.stories.length" class="muted">还没有故事，先去「家庭故事」新建一篇。</p>
        <div class="row panel-actions">
          <button type="button" class="btn ghost" @click="panel = ''">取消</button>
          <button type="submit" class="btn" :disabled="!storyId">确认关联</button>
        </div>
      </form>
    </div>

    <!-- 删除确认 -->
    <div v-if="panel === 'delete'" class="panel-wrap" @click.self="panel = ''">
      <div class="panel">
        <h3>删除「{{ photo.title }}」？</h3>
        <p class="sub">{{ store.mode === 'real' ? '仅移除当前相册中的照片关联，可以在回收站恢复。原图及其他相册中的照片不受影响。' : '删除后会进入回收站，可以恢复；本机文件在回收站彻底删除前保留。' }}</p>
        <div class="row panel-actions">
          <button type="button" class="btn ghost" @click="panel = ''">取消</button>
          <button type="button" class="btn danger" @click="confirmDelete" :disabled="savingAssociation">{{ store.mode === 'real' ? '移除关联' : '删除' }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useStore } from '../store.js'
import { resolveSrc } from '../lib/idb.js'
import SafeImg from './SafeImg.vue'

const props = defineProps({
  photos: { type: Array, required: true },
  index: { type: Number, default: 0 },
})
const emit = defineEmits(['close'])
const store = useStore()
const router = useRouter()
const route = useRoute()
const openedScope = store.mode === 'real' ? store.draftScope : null
const savingAssociation = ref(false)
const activeAlbumId = computed(() => route.name === 'album' && photo.value?.albumIds?.includes(String(route.params.id)) ? String(route.params.id) : null)
const canRemove = computed(() => {
  const link = photo.value?.albumLinks?.find(a=>String(a.albumId)===activeAlbumId.value)
  return !!link && (store.user.familyRole==='owner' || Number(link.uploadedBy?.id)===Number(store.realIdentity?.account?.id))
})
let removalTarget = null

const selectedId = ref(props.photos[Math.min(Math.max(props.index, 0), Math.max(props.photos.length - 1, 0))]?.id ?? null)
const i = computed(() => props.photos.findIndex(p=>p.id===selectedId.value))
const ts = ref(0)
const menuOpen = ref(false)
const panel = ref('') // '' | album | edit | story | delete
const photo = computed(() => i.value >= 0 ? props.photos[i.value] : null)
watch(()=>props.photos.map(p=>p.id),ids=>{if(!ids.includes(selectedId.value))emit('close')})
const memberNames = computed(() =>
  (photo.value?.members || []).map((id) => store.member(id)?.name).filter(Boolean).join('、'))
const isVideo = computed(() => {
  const p = photo.value
  if (!p) return false
  return p.kind === 'video' || p.mediaType === 'video' || p.type === 'video'
    || (typeof p.mime === 'string' && p.mime.startsWith('video/'))
    || /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(p.src || '')
})

// 视频源解析（idb: 或直链 mp4 等）
const videoUrl = ref('')
let videoObjectUrl = ''
watch(() => [photo.value?.id, photo.value?.src, isVideo.value], async () => {
  if (videoObjectUrl) { URL.revokeObjectURL(videoObjectUrl); videoObjectUrl = '' }
  videoUrl.value = ''
  if (!photo.value || !isVideo.value) return
  const id = photo.value.id
  let url = null
  try { url = await resolveSrc(photo.value.src) } catch (e) { url = null }
  if (photo.value?.id !== id) { if (url?.startsWith('blob:')) URL.revokeObjectURL(url); return }
  if (url) {
    videoUrl.value = url
    if (url.startsWith('blob:')) videoObjectUrl = url
  }
}, { immediate: true })
onUnmounted(() => { if (videoObjectUrl) URL.revokeObjectURL(videoObjectUrl) })

function prev() { if (!savingAssociation.value && props.photos.length && i.value>=0) selectedId.value=props.photos[(i.value - 1 + props.photos.length) % props.photos.length].id }
function next() { if (!savingAssociation.value && props.photos.length && i.value>=0) selectedId.value=props.photos[(i.value + 1) % props.photos.length].id }
function swipe(e) {
  const dx = e.changedTouches[0].clientX - ts.value
  if (dx > 40) prev()
  if (dx < -40) next()
}
function key(e) {
  const tag = e.target?.tagName
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable
  if (e.key === 'Escape') {
    if (panel.value) panel.value = ''
    else if (menuOpen.value) menuOpen.value = false
    else emit('close')
    return
  }
  if (typing || panel.value) return
  if (e.key === 'ArrowLeft') prev()
  if (e.key === 'ArrowRight') next()
}
onMounted(() => addEventListener('keydown', key))
onUnmounted(() => removeEventListener('keydown', key))
watch(selectedId, () => { menuOpen.value = false; panel.value = ''; removalTarget=null })

function run(fn) { menuOpen.value = false; fn() }
function openPanel(name) {
  menuOpen.value = false
  if (name === 'edit') {
    form.value = {
      title: photo.value.title || '',
      date: photo.value.date || '',
      place: photo.value.place || '',
      desc: photo.value.desc || '',
      members: [...(photo.value.members || [])],
      album: photo.value.album || '',
    }
  }
  if (name === 'album') moveAlbumId.value = ''
  if (name === 'delete' && store.mode === 'real') {
    if(!canRemove.value) return
    removalTarget = {photoId:photo.value.id, albumId:activeAlbumId.value, version:store.album(activeAlbumId.value)?.version}
  }
  if (name === 'story') { storyId.value = photo.value.storyId || ''; storyMode.value = 'cover' }
  panel.value = name
}

async function setAlbumCover() {
  const p = photo.value
  const routeId = String(route.params.id || '')
  const albumId = store.mode === 'real' && p.albumIds?.includes(routeId) ? routeId : p.album
  const a = store.album(albumId)
  if (!a) { store.say('这张照片还没归入相册，先添加到相册再设封面'); return }
  if (store.mode === 'real') {
    if (await store.setAlbumCover(a.id, p.mediaId, a.version)) store.say('已设为「'+a.name+'」封面')
    return
  }
  a.cover = p.id
  store.save()
  store.say('已设为相册封面')
}
async function setFamilyCover() {
  const p=photo.value
  if(!p)return
  if(store.mode==='real'){
    if(openedScope!==store.draftScope||store.user.familyRole!=='owner')return
    if(!store.homeCoverReady){
      await store.refreshHomeCover()
      if(openedScope===store.draftScope)store.say(store.homeCoverReady?'封面状态已刷新，请再次确认设置':'封面读取失败，请重试')
      return
    }
    const version=store.homeCoverVersion
    if(await store.saveHomeCover(p.mediaId,50,version)&&openedScope===store.draftScope)store.say('已设为家庭封面（相册封面保持不变）')
    return
  }
  store.family.coverPhotoId = p.id
  store.save()
  store.say('已设为家庭封面（与相册封面分开保存）')
}
function toggleFav() { store.toggleFav(photo.value.id) }
function startInterview() { router.push('/ai/interview?photo=' + photo.value.id) }

// 添加到其他相册
const moveAlbumId = ref('')
async function confirmMoveAlbum() {
  const target = store.album(moveAlbumId.value)
  if (!target || savingAssociation.value) return
  if (store.mode === 'real') {
    if(openedScope!==store.draftScope) return
    savingAssociation.value=true
    try {
      if(await store.addPhotoToAlbum(photo.value.id,target.id) && openedScope===store.draftScope) {
        panel.value=''; store.say(`已添加到「${target.name}」，原有相册保留`)
      }
    } finally { savingAssociation.value=false }
    return
  }
  photo.value.album = target.id
  store.save()
  panel.value = ''
  store.say(`已添加到「${target.name}」`)
}

// 编辑照片信息：只保存用户填写的内容，不自动追加任何后缀
const form = ref({ title: '', date: '', place: '', desc: '', members: [], album: '' })
function saveEdit() {
  if (!form.value.title) { store.say('请填写照片名称'); return }
  Object.assign(photo.value, {
    title: form.value.title,
    date: form.value.date,
    place: form.value.place,
    desc: form.value.desc,
    members: [...form.value.members],
    album: form.value.album,
  })
  store.save()
  panel.value = ''
  store.say('照片信息已更新')
}

// 关联故事
const storyId = ref('')
const storyMode = ref('cover')
function confirmStory() {
  const story = store.stories.find((s) => s.id === storyId.value)
  if (!story) return
  photo.value.storyId = story.id
  if (!Array.isArray(story.photoIds)) story.photoIds = []
  if (!story.photoIds.includes(photo.value.id)) story.photoIds.push(photo.value.id)
  if (storyMode.value === 'cover') story.cover = photo.value.id
  store.save()
  panel.value = ''
  store.say(storyMode.value === 'cover'
    ? `已设为故事《${story.title}》的封面`
    : `已关联到故事《${story.title}》`)
}

async function download() {
  const p = photo.value
  if(!p)return
  let url = null
  try { url = await resolveSrc(p.src) } catch (e) { url = null }
  if(store.mode==='real' && (openedScope!==store.draftScope || photo.value?.id!==p.id)) { if(url?.startsWith('blob:'))URL.revokeObjectURL(url);return }
  if (!url) { store.say(store.mode==='real'?'原图链接暂不可用，请刷新相册':'文件在本机未找到，无法下载'); return }
  const ext = (p.mime && p.mime.split('/')[1]) || (isVideo.value ? 'mp4' : 'jpg')
  const a = document.createElement('a')
  a.href = url
  a.download = `${p.title || 'yingqin'}.${ext.replace('jpeg', 'jpg')}`
  document.body.appendChild(a)
  a.click()
  a.remove()
  if (url.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(url), 4000)
  store.say('已发起下载')
}

async function confirmDelete() {
  if(store.mode==='real') {
    if(savingAssociation.value || !removalTarget || openedScope!==store.draftScope) return
    const t=removalTarget
    savingAssociation.value=true
    try {
      if(await store.removePhotoFromAlbum(t.photoId,t.albumId,t.version) && openedScope===store.draftScope) {
        panel.value=''; store.say('已移除相册关联，原图保留'); emit('close')
      }
    } finally {savingAssociation.value=false}
    return
  }
  const id = photo.value.id
  panel.value = ''
  store.deletePhoto(id)
  store.say('已移入回收站')
  emit('close')
}
</script>

<style scoped>
.viewer :deep(img.main) { flex: 1; min-height: 0; width: 100%; object-fit: contain; }
.main-video { flex: 1; min-height: 0; width: 100%; object-fit: contain; background: #000; }
.video-missing { display: grid; place-items: center; color: rgba(255,255,255,.8); padding: 40px; text-align: center; }
.vtag { background: rgba(255,255,255,.16); border-radius: 999px; padding: 2px 10px; font-size: 12px; font-weight: 700; }
.info { padding: 0 20px 16px; opacity: .85; margin: 0; }
.more-wrap { position: relative; }
.menu {
  position: absolute; right: 0; top: calc(100% + 8px); z-index: 5;
  background: var(--surface); color: var(--ink); border-radius: 14px;
  box-shadow: var(--shadow); padding: 8px; min-width: 220px; display: grid;
}
.menu button {
  text-align: left; padding: 10px 12px; border-radius: 9px;
  background: transparent !important; color: var(--ink) !important; font-weight: 600;
}
.menu button:hover { background: var(--field) !important; }
.menu .danger-item { color: var(--danger) !important; }
.panel-wrap {
  position: fixed; inset: 0; z-index: 6; background: rgba(20,12,14,.55);
  display: grid; place-items: center; padding: 18px;
}
.panel {
  background: var(--surface); color: var(--ink); border-radius: 20px;
  padding: 24px; width: min(520px, 100%); max-height: 88vh; overflow: auto;
}
.panel-actions { justify-content: flex-end; margin-top: 18px; }
fieldset.members { border: 0; padding: 0; margin: 14px 0; }
fieldset.members legend { font-weight: 600; margin-bottom: 6px; padding: 0; }
.member-check { display: flex; gap: 8px; align-items: center; padding: 5px 0; cursor: pointer; }
</style>
