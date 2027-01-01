/**
 * W14 真实模式 Pinia 状态（结构与 Muse M13 的 useStore 对齐，但数据源完全隔离）。
 *
 * 隔离边界：
 * - 绝不写入体验模式 localStorage 键 yingqin-m12-demo-v1；
 * - save() 只把真实模式的采访草稿写入 sessionStorage 独立键并返回真实成败；
 * - 未接入真实服务的功能保留 Muse 原有 UI 与空状态，不把模拟操作伪装成真实操作；
 * - 动态称谓、私人称呼、人物身份关联全部来自服务端认证会话，不模拟其他成员视角。
 */
import { defineStore } from 'pinia'
import { getRealClient } from './realClient.js'
import { isStaleScopeError } from './realApi.js'
import { clearRealSessionArtifacts, realDraftScope, readRealDraft, writeRealDraft } from './realMode.js'

const REAL_ID = id => `p${id}`
const NUM_ID = id => String(id || '').replace(/^p/, '')

export function mapRealSnapshot(snapshot = {}) {
  const identity = snapshot.identity || {}
  const family = snapshot.family || {}
  const persons = Array.isArray(snapshot.persons) ? snapshot.persons : []
  const relationships = Array.isArray(snapshot.relationships) ? snapshot.relationships : []
  const aliases = Array.isArray(snapshot.aliases) ? snapshot.aliases : []
  const termsList = Array.isArray(snapshot.terms?.terms) ? snapshot.terms.terms : []

  const terms = {}
  // 与 Muse M13 展示文案对齐（服务端底层 relationCode 与 computedDisplayName 保持不变）
  const UI_LABEL_BY_CODE = { father: '爸爸', mother: '妈妈' }
  for (const t of termsList) {
    if (t.targetPersonId == null) continue
    const displayName = !t.customAlias && UI_LABEL_BY_CODE[t.relationCode]
      ? UI_LABEL_BY_CODE[t.relationCode] : t.displayName
    terms[REAL_ID(t.targetPersonId)] = { ...t, displayName }
  }
  const viewerPersonId = identity.viewerPersonId
  const viewerId = viewerPersonId ? REAL_ID(viewerPersonId) : null

  // 根据显式 parent 关系推导 UI 分代（仅用于图谱排版，不写入人物档案、不推断关系）
  const parentMap = new Map()
  for (const r of relationships) {
    if (r.relationType === 'parent' || r.relationType === 'adoptive_parent' || r.relationType === 'step_parent') {
      const child = REAL_ID(r.toPersonId)
      if (!parentMap.has(child)) parentMap.set(child, [])
      parentMap.get(child).push(REAL_ID(r.fromPersonId))
    }
  }
  const genCache = new Map()
  function genOf(id, trail = new Set()) {
    if (genCache.has(id)) return genCache.get(id)
    if (trail.has(id)) return 3
    const ps = (parentMap.get(id) || []).filter(p => persons.some(x => REAL_ID(x.id) === p))
    // 与 Muse M13 的辈分刻度对齐：无父母记录的一代 = 2（父母辈），其子女 = 3（我们这一代）
    const g = ps.length ? Math.min(6, Math.max(...ps.map(p => genOf(p, new Set([...trail, id])))) + 1) : 2
    genCache.set(id, g)
    return g
  }

  const members = persons.map(p => {
    const id = REAL_ID(p.id)
    const links = Array.isArray(p.linkedAccounts) ? p.linkedAccounts : []
    const confirmed = links.filter(l => l.linkStatus === 'confirmed')
    const pending = links.filter(l => l.linkStatus === 'unconfirmed')
    const isSelf = viewerPersonId === p.id
    const kind = p.isDeceased ? 'deceased' : (confirmed.length ? 'account' : pending.length ? 'unlinked' : 'relative')
    const role = isSelf ? (identity.family?.role === 'owner' || family.role === 'owner' ? '家庭管理员' : '家人')
      : p.isDeceased ? '已故' : confirmed.length ? '家人' : '未加入'
    const parents = (parentMap.get(id) || []).filter(pid => persons.some(x => REAL_ID(x.id) === pid))
    const spouseEdge = relationships.find(r => r.relationType === 'spouse' &&
      (r.fromPersonId === p.id || r.toPersonId === p.id))
    const partnerId = spouseEdge ? REAL_ID(spouseEdge.fromPersonId === p.id ? spouseEdge.toPersonId : spouseEdge.fromPersonId) : null
    const siblingEdges = relationships.filter(r => r.relationType === 'sibling' &&
      (r.fromPersonId === p.id || r.toPersonId === p.id))
    const siblings = siblingEdges.map(r => REAL_ID(r.fromPersonId === p.id ? r.toPersonId : r.fromPersonId))
    const term = terms[id]
    return {
      id,
      name: p.displayName,
      sex: p.gender === 'male' ? 'M' : p.gender === 'female' ? 'F' : '',
      relation: term?.displayName || p.displayName,
      resolutionStatus: term?.resolutionStatus || 'unresolved',
      relationCode: term?.relationCode || null,
      birth: p.birthDate || '',
      death: p.deathDate || '',
      gen: genOf(id),
      role,
      kind,
      bio: p.bio || '',
      avatar: p.avatar || '',
      partner: partnerId,
      parents,
      siblings,
      linkStatus: confirmed.length ? 'confirmed' : pending.length ? 'unconfirmed' : 'none',
      linkedAccounts: links
    }
  })

  const customNames = {}
  if (viewerId) {
    for (const a of aliases) {
      if (a.ownerUserId === identity.account?.id && a.alias) {
        customNames[`${viewerId}:${REAL_ID(a.targetPersonId)}`] = a.alias
      }
    }
  }

  const account = identity.account || {}
  const user = {
    name: account.displayName || '',
    username: account.username || '',
    role: identity.family?.role === 'owner' || family.role === 'owner' ? '家庭管理员' : '家人',
    familyRole: identity.family?.role || family.role || '',
    initial: (account.displayName || account.username || '?').slice(-1),
    avatar: '',
    bio: ''
  }
  const familyInfo = {
    name: family.name || '',
    inviteCode: family.inviteCode || '',
    coverPhotoId: '',
    coverPos: 50,
    role: identity.family?.role || family.role || '',
    memberCount: identity.family?.memberCount ?? (Array.isArray(family.members) ? family.members.length : 0),
    members: Array.isArray(family.members) ? family.members : []
  }
  return {
    identity,
    viewerId,
    pendingLink: identity.pendingLink || null,
    user,
    family: familyInfo,
    members,
    terms,
    customNames,
    persons,
    relationships,
    aliases
  }
}

// Preserve one media identity even when a photo belongs to several albums.
export function mapSharedAlbum(a) {
  return {
    id: String(a.id), name: a.name, desc: a.description || '', visibility: '全家可见',
    cover: a.cover?.mediaId == null ? '' : 'media-' + a.cover.mediaId,
    coverSrc: a.cover?.url || '', version: Number(a.version), itemCount: Number(a.itemCount || 0),
    createdBy: a.createdBy?.id, updatedAt: a.updatedAt
  }
}
export function mapSharedPhoto(p) {
  const media = p.media || {}
  const albumIds = Array.isArray(p.albums) ? [...new Set(p.albums.map(a => String(a.albumId)))] : [String(p.albumId)]
  return {
    id: 'media-' + p.mediaId, mediaId: Number(p.mediaId), album: String(p.albumId), albumIds,
    src: media.url || '', title: (media.originalName || '未命名照片').replace(/\.[^.]+$/, ''),
    date: String(p.capturedAt || media.createdAt || '').slice(0, 10), place: '未标注地点',
    desc: '', members: [], fav: p.favorite === true, kind: 'photo', mime: media.mimeType || '',
    addedAt: p.lastAddedAt || p.addedAt, albumLinks: p.albums || []
  }
}
function mergeById(previous, next) {
  return [...new Map([...previous, ...next].map(x => [x.id, x])).values()]
}
function blankState() {
  return {
    mode: 'real',
    loggedIn: false,
    viewerId: null,
    kinshipMode: 'system',
    customNames: {},
    user: { name: '', username: '', role: '', familyRole: '', initial: '?', avatar: '', bio: '' },
    family: { name: '', inviteCode: '', coverPhotoId: '', coverPos: 50, role: '', memberCount: 0, members: [] },
    members: [],
    photos: [],
    albums: [],
    mediaLoading: false, mediaError: '', mediaPage: 0, mediaRequest: 0,
    albumTotal: 0, photoTotal: 0,
    homeCover: null, homeCoverVersion: null, homeCoverPos: 50, homeCoverReady: false, homeCoverLoading: false, homeCoverSaving: false, homeCoverError: '', homeCoverRequest: 0,
    favoritePhotos: [], favoritePage: 0, favoriteTotal: 0, favoriteRequest: 0, favoriteLoading: false, favoriteError: '', favoriteSaving: false,
    stories: [],
    capsules: [],
    capsuleDrafts: [],
    archives: [],
    aiChats: [],
    places: [],
    anniversaries: [],
    heirlooms: [],
    notifications: [],
    interviews: [],
    trash: [],
    trashPage: 0, trashTotal: 0, trashLoading: false, trashError: '', trashRequest: 0,
    activity: [],
    interviewDraft: null,
    settings: { theme: 'light', fontSize: 'standard', elder: false, lang: 'zh', notify: true, aiAssist: true },
    // 服务端原始快照（仅内存，不持久化到体验模式）
    realIdentity: null,
    realTerms: {},
    realPersons: [],
    realRelationships: [],
    realAliases: [],
    pendingLink: null,
    toast: '',
    modal: null
  }
}

const ageText = m => {
  if (!m || m.kind === 'deceased') return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(m.birth || ''))
  if (!match) return ''
  const now = new Date()
  let age = now.getFullYear() - Number(match[1])
  const md = (now.getMonth() + 1) * 100 + now.getDate()
  if (md < Number(match[2]) * 100 + Number(match[3])) age--
  return age >= 0 && age <= 130 ? `${age} 岁` : ''
}

export const useRealStore = defineStore('yingqin-real', {
  state: () => blankState(),
  getters: {
    draftScope: s => s.loggedIn ? realDraftScope(s.realIdentity) : null,
    mediaHasMore: s => s.mediaPage * 100 < Math.max(s.albumTotal, s.photoTotal),
    photo: s => id => s.photos.find(p => p.id === id) || s.favoritePhotos.find(p=>p.id===id),
    member: s => id => s.members.find(m => m.id === id),
    album: s => id => s.albums.find(a => a.id === id),
    coverPhoto: s => s.homeCover,
    coverPosition: s => s.homeCoverPos,
    unread: () => 0,
    viewer: s => s.members.find(m => m.id === s.viewerId) || null,
    kinship: s => targetId => {
      const term = s.realTerms[targetId]
      if (term?.displayName) return term.displayName
      return s.member(targetId)?.name || ''
    },
    kinshipSub: s => target => {
      const label = s.realTerms[target?.id]?.displayName || target?.name || ''
      const age = ageText(target)
      return age ? `${label} · ${age}` : label
    }
  },
  actions: {
    /** 真实模式只持久化采访草稿到 sessionStorage 独立键，绝不写体验模式 localStorage */
    save() {
      try {
        return typeof sessionStorage !== 'undefined' && writeRealDraft(sessionStorage, this.draftScope, this.interviewDraft)
      } catch {
        return false
      }
    },
    say(t) { this.toast = t; setTimeout(() => { if (this.toast === t) this.toast = '' }, 2600) },
    ask(modal) { this.modal = modal },
    restoreLocalDraft() {
      try {
        this.interviewDraft = typeof sessionStorage !== 'undefined' ? readRealDraft(sessionStorage, this.draftScope) : null
      } catch { this.interviewDraft = null }
      return this.interviewDraft
    },
    setInterviewDraft(draft, expectedScope = this.draftScope) {
      if (!expectedScope || expectedScope !== this.draftScope) return false
      const previous = this.interviewDraft
      this.interviewDraft = draft
      if (this.save()) return true
      this.interviewDraft = previous
      return false
    },
    clearSession() {
      clearRealSessionArtifacts()
      Object.assign(this.$state, blankState())
    },
    async applySnapshot(snapshot) {
      const previousScope = this.draftScope
      const mapped = mapRealSnapshot(snapshot)
      this.realIdentity = mapped.identity
      this.viewerId = mapped.viewerId
      this.pendingLink = mapped.pendingLink
      this.user = mapped.user
      this.family = mapped.family
      this.members = mapped.members
      this.realTerms = mapped.terms
      this.customNames = mapped.customNames
      this.realPersons = mapped.persons
      this.realRelationships = mapped.relationships
      this.realAliases = mapped.aliases
      this.loggedIn = Boolean(mapped.identity?.account)
      if (this.draftScope !== previousScope) {
        this.interviewDraft = null
        this.albums = []
        this.photos = []
        this.homeCover=null;this.homeCoverVersion=null;this.homeCoverPos=50;this.homeCoverReady=false;this.homeCoverLoading=false;this.homeCoverSaving=false;this.homeCoverError='';this.homeCoverRequest++
        this.favoritePhotos = []; this.favoritePage = 0; this.favoriteTotal = 0; this.favoriteRequest++; this.favoriteLoading = false; this.favoriteError = ''; this.favoriteSaving = false
        this.trash = []; this.trashPage = 0; this.trashTotal = 0; this.trashLoading = false; this.trashError = ''; this.trashRequest++
        this.mediaRequest++
        this.mediaPage = 0
        this.albumTotal = 0
        this.photoTotal = 0
        this.mediaLoading = false
        this.mediaError = ''
        this.restoreLocalDraft()
      }
      return mapped
    },
    async bootstrap() {
      const snapshot = await getRealClient().bootstrap()
      const mapped = await this.applySnapshot(snapshot)
      if (this.draftScope) await this.refreshMedia()
      return mapped
    },
    async refreshIdentity() {
      const [identity, family, persons, relationships, terms, aliases] = await Promise.all([
        getRealClient().getIdentity({ force: true }),
        getRealClient().getCurrentFamily({ force: true }),
        getRealClient().listFamilyPersons({ force: true }),
        getRealClient().listRelationships({ force: true }),
        getRealClient().getKinshipTerms({ force: true }),
        getRealClient().listPersonalAliases({ force: true })
      ])
      return this.applySnapshot({ identity, family, persons, relationships, terms, aliases })
    },
    async login({ username, password }) {
      const result = await getRealClient().login({ username, password })
      await this.bootstrap()
      return result
    },
    async selfRegister({ username, displayName, password, familyName }) {
      const result = await getRealClient().selfRegister({ username, displayName, password, familyName })
      await this.bootstrap()
      return result
    },
    async logout() {
      try { await getRealClient().logout() } finally { this.clearSession() }
    },
    async restoreSession() {
      const result = await getRealClient().restoreSession()
      if (!result.authenticated) {
        this.clearSession()
        return result
      }
      await this.bootstrap()
      return result
    },
    async switchFamily(code, confirmArchive = true) {
      const result = await getRealClient().switchFamily({ code, confirmArchive })
      await this.bootstrap()
      return result
    },
    async createFamily(name, confirmArchive = false) {
      const result = await getRealClient().createFamily({ name, confirmArchive })
      await this.bootstrap()
      return result
    },
    async confirmSelfLink(personId) {
      const result = await getRealClient().confirmPersonLink(personId)
      await this.refreshIdentity()
      return result
    },
    async unlinkSelf() {
      const result = await getRealClient().unlinkPerson()
      await this.refreshIdentity()
      return result
    },
    async updateUser(patch) {
      if (!patch?.name) return null
      const data = await getRealClient().updateProfile({ displayName: String(patch.name).trim() })
      this.user.name = data.displayName || this.user.name
      this.user.initial = (this.user.name || '?').slice(-1)
      return data
    },
    setViewer(id) {
      // 真实模式禁止模拟其他家庭成员视角；观察者仅由服务端认证会话解析
      if (id === this.viewerId) return true
      this.say('真实模式以当前认证账户的已确认身份查看，不能模拟其他成员视角')
      return false
    },
    setKinshipMode(mode) { this.kinshipMode = mode === 'custom' ? 'custom' : 'system'; this.save() },
    async setCustomName(targetId, name) {
      const personId = NUM_ID(targetId)
      if (!personId) return false
      try {
        if (name && String(name).trim()) await getRealClient().setPersonalAlias(personId, String(name).trim())
        else await getRealClient().removePersonalAlias(personId)
        await this.refreshIdentity()
        return true
      } catch (error) {
        if (isStaleScopeError(error)) return false
        this.say(error?.message || '称呼保存失败，请重试')
        return false
      }
    },
    async addMember(m) {
      try {
        const person = await getRealClient().createPerson({
          displayName: m.name,
          gender: m.sex === 'M' ? 'male' : m.sex === 'F' ? 'female' : null,
          birthDate: m.birth || null,
          bio: m.bio || null,
          isDeceased: m.kind === 'deceased'
        })
        await this.refreshIdentity()
        return this.member(REAL_ID(person.id)) || null
      } catch (error) {
        this.say(error?.message || '新增人物失败，请重试')
        return null
      }
    },
    async updateMember(id, patch) {
      try {
        const person = await getRealClient().updatePerson(NUM_ID(id), {
          displayName: patch.name,
          gender: patch.sex === 'M' ? 'male' : patch.sex === 'F' ? 'female' : patch.sex === '' ? null : undefined,
          birthDate: patch.birth === undefined ? undefined : (patch.birth || null),
          bio: patch.bio === undefined ? undefined : (patch.bio || null),
          isDeceased: patch.kind === 'deceased' ? true : undefined
        })
        await this.refreshIdentity()
        return this.member(REAL_ID(person.id)) || null
      } catch (error) {
        this.say(error?.message || '保存人物资料失败，请重试')
        return null
      }
    },
    // 未接入真实服务的体验能力：保留原有 UI 与空状态，不伪装成真实写入
    notReal(action) { this.say(`${action}尚未接入真实服务，当前仅显示真实家庭的人物与关系数据`); return null },
    loginDemo() { this.notReal('体验模式') },
    resetDemo() { this.notReal('重置体验数据') },
    async clearDemoData() { this.notReal('清除体验数据') },
    updatePhoto() { return this.notReal('照片编辑') },
    applyHomeCover(data) {
      this.homeCoverVersion=data.version
      this.homeCoverPos=data.position
      this.homeCover=data.cover?{id:'media-'+data.cover.mediaId,mediaId:data.cover.mediaId,src:data.cover.url,title:data.cover.title,date:String(data.cover.createdAt||'').slice(0,10),place:''}:null
      this.homeCoverReady=true;this.homeCoverError=''
    },
    async refreshHomeCover() {
      const scope=this.draftScope
      if(!scope||this.homeCoverSaving)return false
      const seq=++this.homeCoverRequest
      this.homeCoverLoading=true;this.homeCoverError=''
      try {
        const data=await getRealClient().getFamilyHomeCover(this.realIdentity.family.id)
        if(this.draftScope!==scope||this.homeCoverRequest!==seq)return false
        this.applyHomeCover(data)
        return true
      }catch(error){
        if(this.draftScope===scope&&this.homeCoverRequest===seq){this.homeCoverReady=false;this.homeCover=null;this.homeCoverError=error?.message||'家庭封面读取失败'}
        return false
      }finally{if(this.draftScope===scope&&this.homeCoverRequest===seq)this.homeCoverLoading=false}
    },
    async saveHomeCover(mediaId,position,baseVersion) {
      const scope=this.draftScope
      if(!scope||this.user.familyRole!=='owner'||!this.homeCoverReady||this.homeCoverSaving)return false
      this.homeCoverSaving=true;this.homeCoverRequest++;this.homeCoverLoading=false
      try{
        const data=await getRealClient().setFamilyHomeCover(this.realIdentity.family.id,{mediaId,position,baseVersion})
        if(this.draftScope!==scope)return false
        this.applyHomeCover(data)
        return true
      }catch(error){
        if(this.draftScope===scope&&!isStaleScopeError(error)){
          this.homeCoverReady=false
          this.homeCoverError=error?.message||'保存失败，请刷新'
          this.say(this.homeCoverError)
        }
        return false
      }finally{if(this.draftScope===scope)this.homeCoverSaving=false}
    },
    async backupFamilyMedia(expectedScope = this.draftScope) {
      if (!expectedScope || expectedScope !== this.draftScope || this.user.familyRole !== 'owner')
        throw new Error('账号或家庭已切换，或没有备份权限')
      const result = await getRealClient().backupFamilyMedia(this.realIdentity.family.id, {
        expectedAccountId: this.realIdentity.account.id
      })
      if (expectedScope !== this.draftScope || this.user.familyRole !== 'owner')
        throw new Error('账号或家庭已切换')
      return result
    },
    async refreshMedia({ more = false } = {}) {
      const scope = this.draftScope
      const familyId = this.realIdentity?.family?.id
      if (!scope || !familyId || (more && (!this.mediaHasMore || this.mediaLoading))) return false
      const page = more ? this.mediaPage + 1 : 1
      const seq = ++this.mediaRequest
      this.mediaLoading = true
      this.mediaError = ''
      try {
        const api = getRealClient()
        const [albums, photos] = await Promise.all([
          api.listSharedAlbums(familyId, { page }),
          api.listSharedPhotos(familyId, { page }),
          more ? Promise.resolve(false) : this.refreshHomeCover()
        ])
        if (this.draftScope !== scope || this.mediaRequest !== seq) return false
        const a = albums.items.map(mapSharedAlbum)
        const p = photos.items.map(mapSharedPhoto)
        this.albums = more ? mergeById(this.albums, a) : a
        this.photos = more ? mergeById(this.photos, p) : p
        this.albumTotal = Number(albums.pagination?.total ?? a.length)
        this.photoTotal = Number(photos.pagination?.total ?? p.length)
        this.mediaPage = page
        return true
      } catch (error) {
        if (this.draftScope === scope && this.mediaRequest === seq && !isStaleScopeError(error)) {
          this.mediaError = error?.message || '相册读取失败，请刷新重试'
        }
        return false
      } finally {
        if (this.draftScope === scope && this.mediaRequest === seq) this.mediaLoading = false
      }
    },
    async addAlbum(name, description = '') {
      const scope = this.draftScope
      if (!scope) { this.say('请先确认家庭身份'); return null }
      try {
        const data = await getRealClient().createSharedAlbum(this.realIdentity.family.id, { name, description })
        if (this.draftScope !== scope) return null
        const album = mapSharedAlbum(data)
        this.albums = [album, ...this.albums.filter(a => a.id !== album.id)]
        this.albumTotal++
        return album
      } catch (error) {
        if (!isStaleScopeError(error)) this.say(error?.message || '创建相册失败')
        return null
      }
    },
    async updateAlbum(id, patch) {
      const scope = this.draftScope
      if (!scope || !this.album(id)) return false
      try {
        const data = await getRealClient().updateSharedAlbum(this.realIdentity.family.id, id, patch)
        if (this.draftScope !== scope) return false
        this.albums = this.albums.map(a => a.id === String(id) ? mapSharedAlbum(data) : a)
        return true
      } catch (error) {
        if (this.draftScope !== scope || isStaleScopeError(error)) return false
        if (error?.status === 409) {
          await this.refreshMedia()
          this.say('相册已被其他家人修改，请重新打开编辑后再保存')
        } else this.say(error?.message || '相册修改失败')
        return false
      }
    },
    async setAlbumCover(albumId, mediaId, baseVersion) {
      const scope = this.draftScope
      if (!scope || !this.album(albumId)) return false
      try {
        const data = await getRealClient().setSharedAlbumCover(this.realIdentity.family.id, albumId, mediaId, baseVersion)
        if (this.draftScope !== scope) return false
        this.albums = this.albums.map(a => a.id === String(albumId) ? mapSharedAlbum(data) : a)
        return true
      } catch (error) {
        if (this.draftScope !== scope || isStaleScopeError(error)) return false
        if (error?.status === 409) {
          await this.refreshMedia()
          this.say('相册版本已变化，请确认后重新设置封面')
        } else this.say(error?.message || '设置封面失败')
        return false
      }
    },
    // A queue item holds its captured scope and album; retry attach with the
    // existing media id instead of uploading the original twice.
    async uploadAlbumImage(file, albumId, { scope, mediaId, onMedia, recoverOnly = false } = {}) {
      if (!scope || scope !== this.draftScope || !this.album(albumId)) {
        throw Object.assign(new Error('家庭或相册已变化，请重新选择'), { code: 'stale-scope' })
      }
      const familyId = this.realIdentity.family.id
      const api = getRealClient()
      let id = mediaId
      if (!id) {
        const media = recoverOnly ? await api.recoverSharedImage(familyId,file) : await api.uploadSharedImage(familyId, file)
        id = Number(media.id)
        if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error('上传结果不完整，不能自动重传'), { code: 'upload-uncertain' })
        if (this.draftScope !== scope) throw Object.assign(new Error('家庭已切换'), { code: 'stale-scope' })
        onMedia?.(id)
      }
      if (this.draftScope !== scope) throw Object.assign(new Error('家庭已切换'), { code: 'stale-scope' })
      await api.attachSharedImage(familyId, albumId, id)
      if (this.draftScope !== scope) throw Object.assign(new Error('家庭已切换'), { code: 'stale-scope' })
      return id
    },
    async mediaMutation(action,{refresh=true}={}) {
      const scope = this.draftScope
      if (!scope) return false
      try {
        await action(getRealClient(), this.realIdentity.family.id)
        if (this.draftScope !== scope) return false
        if(!refresh)return true
        const refreshed = await this.refreshMedia()
        if(this.draftScope===scope && this.favoritePage)await this.refreshFavorites()
        if (this.draftScope !== scope) return false
        if (!refreshed) this.say('操作已保存，列表刷新失败，请手动刷新')
        return true
      } catch (error) {
        if (this.draftScope !== scope || isStaleScopeError(error)) return false
        if (refresh && error?.status === 409) await this.refreshMedia()
        if (this.draftScope === scope) this.say(error?.message || '操作失败，请重试')
        return false
      }
    },
    async deleteAlbum(id, baseVersion) {
      if (this.user.familyRole !== 'owner' || !this.album(id) || !Number.isSafeInteger(baseVersion)) return false
      return this.mediaMutation((api,fid)=>api.deleteSharedAlbum(fid,id,baseVersion))
    },
    async addPhotoToAlbum(photoId, albumId, options = {}) {
      const p = this.photo(photoId)
      if (!p || !this.album(albumId) || p.albumIds.includes(String(albumId))) return false
      return this.mediaMutation((api,fid)=>api.attachSharedImage(fid,albumId,p.mediaId),options)
    },
    async removePhotoFromAlbum(photoId, albumId, baseVersion) {
      const p = this.photo(photoId)
      const link = p?.albumLinks?.find(a=>String(a.albumId)===String(albumId))
      if (!link || !Number.isSafeInteger(baseVersion)) return false
      if (this.user.familyRole !== 'owner' && Number(link.uploadedBy?.id) !== Number(this.realIdentity?.account?.id)) return false
      return this.mediaMutation((api,fid)=>api.removeSharedPhoto(fid,albumId,link.itemId,baseVersion))
    },
    async refreshTrash({more=false}={}) {
      const scope = this.draftScope
      if (!scope || (more && (this.trashLoading || this.trash.length >= this.trashTotal))) return false
      const page = more ? this.trashPage + 1 : 1, seq = ++this.trashRequest
      this.trashLoading = true; this.trashError = ''
      try {
        const data = await getRealClient().listSharedTrash(this.realIdentity.family.id,{page})
        if (this.draftScope !== scope || this.trashRequest !== seq) return false
        const rows = [
          ...data.albums.map(a=>({id:'album-'+a.id, kind:'相册', title:a.name, deletedAt:a.deletedAt, albumId:a.id, itemId:null})),
          ...data.items.map(p=>({id:'item-'+p.id, kind:'相册照片关联', title:p.media?.originalName||'照片', deletedAt:p.deletedAt, albumId:p.albumId, itemId:p.id}))
        ]
        this.trash = more ? mergeById(this.trash,rows) : rows
        this.trashPage = page
        this.trashTotal = Number(data.pagination?.albumTotal||0)+Number(data.pagination?.itemTotal||0)
        return true
      } catch(error) {
        if(this.draftScope===scope && this.trashRequest===seq && !isStaleScopeError(error)) this.trashError=error?.message||'回收站读取失败'
        return false
      } finally {
        if(this.draftScope===scope && this.trashRequest===seq) this.trashLoading=false
      }
    },
    addPhoto() { return this.notReal('照片上传') },
    deletePhoto() { return this.notReal('照片删除') },
    async restoreTrash(id) {
      const scope = this.draftScope, row = this.trash.find(t=>t.id===id)
      if (!row || !scope || (row.itemId==null && this.user.familyRole!=='owner')) return false
      const ok = await this.mediaMutation((api,fid)=>api.restoreSharedTrash(fid,row.albumId,row.itemId))
      if (this.draftScope !== scope) return false
      if(ok) await this.refreshTrash()
      return ok && this.draftScope===scope
    },
    purgeTrash() { return this.notReal('回收站清理') },
    async refreshFavorites({more=false}={}) {
      const scope=this.draftScope
      if(!scope || (more && (this.favoriteLoading || this.favoritePhotos.length>=this.favoriteTotal)))return false
      const page=more?this.favoritePage+1:1, seq=++this.favoriteRequest
      this.favoriteLoading=true;this.favoriteError=''
      try{
        const result=await getRealClient().listSharedPhotos(this.realIdentity.family.id,{page,favoriteOnly:true})
        if(this.draftScope!==scope||this.favoriteRequest!==seq)return false
        const rows=result.items.map(mapSharedPhoto)
        this.favoritePhotos=more?mergeById(this.favoritePhotos,rows):rows
        this.favoriteTotal=Number(result.pagination?.total??rows.length)
        this.favoritePage=page
        return true
      }catch(error){
        if(this.draftScope===scope&&this.favoriteRequest===seq&&!isStaleScopeError(error))this.favoriteError=error?.message||'收藏读取失败'
        return false
      }finally{
        if(this.draftScope===scope&&this.favoriteRequest===seq)this.favoriteLoading=false
      }
    },
    async setFavorite(id, desired) {
      const scope=this.draftScope,p=this.photo(id)
      if(!scope||!p||typeof desired!=='boolean'||this.favoriteSaving)return false
      this.favoriteSaving=true
      try{
        await getRealClient().setSharedPhotoFavorite(this.realIdentity.family.id,p.mediaId,desired)
        if(this.draftScope!==scope)return false
        // Discard pre-mutation list responses; never report an unpersisted favorite.
        this.mediaRequest++;this.mediaLoading=false
        this.favoriteRequest++;this.favoriteLoading=false
        for(const row of this.photos)if(row.id===id)row.fav=desired
        this.favoritePhotos=desired?mergeById(this.favoritePhotos,[{...p,fav:true}]):this.favoritePhotos.filter(row=>row.id!==id)
        if(this.favoritePage)await this.refreshFavorites()
        return this.draftScope===scope
      }catch(error){
        if(this.draftScope===scope&&!isStaleScopeError(error))this.say(error?.message||'收藏失败，请重试')
        return false
      }finally{if(this.draftScope===scope)this.favoriteSaving=false}
    },
    async toggleFav(id) {
      const p=this.photo(id)
      return p?this.setFavorite(id,!p.fav):false
    },
    addStory() { return this.notReal('故事保存') },
    addCapsule() { return this.notReal('时光胶囊') },
    addArchive() { return this.notReal('家庭档案') },
    addPlace() { return this.notReal('记忆地图') },
    addInterview() { return this.notReal('采访记录') },
    addAiChat() { return this.notReal('AI 对话') },
    updateAiChat() { return this.notReal('AI 对话') },
    deleteAiChat() { return this.notReal('AI 对话') },
    // 图谱关系写入：映射到真实服务端关系表
    async addRelationship({ fromPersonId, toPersonId, relationType }) {
      try {
        await getRealClient().createRelationship({
          fromPersonId: NUM_ID(fromPersonId),
          toPersonId: NUM_ID(toPersonId),
          relationType
        })
        await this.refreshIdentity()
        return true
      } catch (error) {
        this.say(error?.message || '建立关系失败，请重试')
        return false
      }
    }
  }
})
