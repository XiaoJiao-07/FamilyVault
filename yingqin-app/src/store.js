import { defineStore } from 'pinia'
import { seedState } from './data.js'
import { kinshipLabel, kinshipSub, customKey } from './lib/kinship.js'
import { getActiveMode } from './services/realMode.js'
import { useRealStore } from './services/realStore.js'
const KEY = 'yingqin-m12-demo-v1'
function load() {
  try {
    const s = localStorage.getItem(KEY)
    if (s) {
      const parsed = JSON.parse(s)
      const seed = seedState()
      return {
        ...seed, ...parsed,
        user: { ...seed.user, ...(parsed.user || {}) },
        family: { ...seed.family, ...(parsed.family || {}) },
        settings: { ...seed.settings, ...(parsed.settings || {}) },
        interviewDraft: parsed.interviewDraft ?? null,
        viewerId: parsed.viewerId || seed.viewerId,
        kinshipMode: parsed.kinshipMode === 'custom' ? 'custom' : 'system',
        customNames: (parsed.customNames && typeof parsed.customNames === 'object') ? parsed.customNames : {},
        capsuleDrafts: Array.isArray(parsed.capsuleDrafts) ? parsed.capsuleDrafts : seed.capsuleDrafts,
        capsules: Array.isArray(parsed.capsules) ? parsed.capsules.map(c => ({ photos: [], audios: [], videos: [], contributions: [], replies: [], ...c })) : seed.capsules,
        members: Array.isArray(parsed.members)?parsed.members.map(m=>{const sm=seed.members.find(x=>x.id===m.id);return sm?{...m,avatar:m.avatar||sm.avatar,sex:m.sex??sm.sex}:m}):seed.members,
        aiChats: Array.isArray(parsed.aiChats)?parsed.aiChats:seed.aiChats,
        photos: Array.isArray(parsed.photos)?parsed.photos.map(ph=>{const sp=seed.photos.find(x=>x.id===ph.id);return sp&&(/^(https?:|photos\/)/.test(ph.src||'')||/\.svg$/.test(ph.src||''))?{...ph,src:sp.src}:ph}):seed.photos,
      }
    }
  } catch (e) { /* localStorage 不可用时用种子数据 */ }
  return seedState()
}
let uid = 1000
export const nid = p => p + (++uid) + Date.now().toString(36)
const useDemoStore = defineStore('yingqin', {
  state: () => ({ ...load(), toast: '', modal: null }),
  getters: {
    photo: s => id => s.photos.find(p => p.id === id),
    member: s => id => s.members.find(m => m.id === id),
    album: s => id => s.albums.find(a => a.id === id),
    coverPhoto: s => s.photos.find(p => p.id === s.family.coverPhotoId) || s.photos[0] || null,
    unread: s => s.notifications.filter(n => !n.read).length,
    viewer: s => s.members.find(m => m.id === s.viewerId) || s.members[0] || null,
    // 动态称谓展示适配：称谓随当前视角变化，自定义称呼仅影响当前视角
    kinship: s => targetId => kinshipLabel({ members: s.members, viewerId: s.viewerId, targetId, mode: s.kinshipMode, customNames: s.customNames }),
    kinshipSub: s => target => kinshipSub({ members: s.members, viewerId: s.viewerId, target, mode: s.kinshipMode, customNames: s.customNames }),
  },
  actions: {
    // 存储操作必须明确返回成败：调用方（如采访草稿退出）据此决定是否提示成功/允许退出
    save() {
      try {
        localStorage.setItem(KEY, JSON.stringify({ ...this.$state, toast: '', modal: null }))
        return true
      } catch (e) {
        return false
      }
    },
    say(t) { this.toast = t; setTimeout(() => { if (this.toast === t) this.toast = '' }, 2600) },
    ask(modal) { this.modal = modal },
    resetDemo() {
      const s = seedState(); Object.assign(this.$state, s); this.save(); this.say('体验数据已重置')
    },
    async clearDemoData() {
      try {
        const { clearAllBlobs } = await import('./lib/idb.js')
        await clearAllBlobs()
      } catch (e) { /* IndexedDB 不可用时继续清本地状态 */ }
      try { localStorage.removeItem(KEY) } catch (e) {}
      const s = seedState(); Object.assign(this.$state, s); this.save()
      this.say('体验数据已清除并恢复为初始虚构家庭')
    },
    loginDemo() { this.loggedIn = true; this.mode = 'demo'; this.save() },
    logout() { this.loggedIn = false; this.save() },
    updateUser(patch) {
      Object.assign(this.user, patch)
      if (patch.name) this.user.initial = patch.name.slice(-1)
      this.save()
    },
    updateMember(id, patch) {
      const m = this.member(id); if (!m) return null
      Object.assign(m, patch); this.save(); return m
    },
    updatePhoto(id, patch) {
      const p = this.photo(id); if (!p) return null
      Object.assign(p, patch); this.save(); return p
    },
    setInterviewDraft(draft) {
      const previous = this.interviewDraft
      this.interviewDraft = draft
      if (this.save()) return true
      // 写入失败时回滚内存中的草稿变更，避免界面误以为已保存成功
      this.interviewDraft = previous
      return false
    },
    addAlbum(name, desc, visibility) {
      const a = { id: nid('a'), name, desc: desc || '', cover: this.photos[0]?.id, visibility: visibility || '全家可见' }
      this.albums.unshift(a); this.save(); return a
    },
    deleteAlbum(id) {
      this.photos.forEach(p => { if (p.album === id) p.album = null })
      this.albums = this.albums.filter(a => a.id !== id); this.save()
    },
    addPhoto(p) {
      this.photos.unshift(p)
      this.activity.unshift({ id: nid('ac'), text: `你 上传了「${p.title}」`, time: '刚刚' })
      this.save(); return p
    },
    deletePhoto(id) {
      const i = this.photos.findIndex(p => p.id === id)
      if (i < 0) return
      this.trash.unshift({ ...this.photos[i], kind: '照片', deletedAt: '刚刚' })
      this.photos.splice(i, 1)
      // 封面引用同步清理：家庭封面落到下一张（无照片则清空），相册封面落到相册内下一张。
      if (this.family.coverPhotoId === id) this.family.coverPhotoId = this.photos[0]?.id || ''
      this.albums.forEach(a => {
        if (a.cover === id) a.cover = this.photos.find(p => p.album === a.id)?.id || ''
      })
      this.save()
    },
    restoreTrash(id) {
      const i = this.trash.findIndex(t => t.id === id)
      if (i >= 0) { const t = this.trash.splice(i, 1)[0]; if (t.kind === '照片') this.photos.unshift(t); this.save() }
    },
    purgeTrash(id) { this.trash = this.trash.filter(t => t.id !== id); this.save() },
    toggleFav(id) { const p = this.photo(id); if (p) { p.fav = !p.fav; this.save() } },
    addMember(m) { this.members.push(m); this.save(); return m },
    addStory(s) {
      this.stories.unshift(s)
      if (!this.save()) { this.stories = this.stories.filter(x => x.id !== s.id); return null }
      return s
    },
    addCapsule(c) { this.capsules.unshift(c); this.save(); return c },
    setViewer(id) { if (this.member(id)) { this.viewerId = id; this.save() } },
    setKinshipMode(mode) { this.kinshipMode = mode === 'custom' ? 'custom' : 'system'; this.save() },
    setCustomName(targetId, name) {
      const key = customKey(this.viewerId, targetId)
      if (name && String(name).trim()) this.customNames = { ...this.customNames, [key]: String(name).trim() }
      else { const next = { ...this.customNames }; delete next[key]; this.customNames = next }
      this.save()
    },
    addArchive(a) { this.archives.unshift(a); this.save(); return a },
    addPlace(p) { this.places.push(p); this.save(); return p },
    addInterview(i) {
      this.interviews.unshift(i)
      if (!this.save()) { this.interviews = this.interviews.filter(x => x.id !== i.id); return null }
      return i
    },
    addAiChat(c) { this.aiChats.unshift(c); this.save(); return c },
    updateAiChat(id, patch) { const c=this.aiChats.find(x=>x.id===id); if(c){Object.assign(c,patch); this.save()} return c },
    deleteAiChat(id) { this.aiChats=this.aiChats.filter(x=>x.id!==id); this.save() },
  },
})

/** W14 模式路由：体验模式返回 Muse Mock store；真实模式返回独立真实 store（数据源隔离） */
export function useStore(...args) {
  return getActiveMode() === 'real' ? useRealStore(...args) : useDemoStore(...args)
}
export { useDemoStore }
