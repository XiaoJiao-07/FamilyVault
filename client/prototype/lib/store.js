/**
 * Kinvelin 原型 · 应用状态与业务编排
 * ---------------------------------------------------------------------------
 * 安全与隔离设计：
 * 1. 认证复用 client/src/utils/api.js（authAPI / familyAPI / mediaAPI / apiRequest）与
 *    client/src/services/albums.js（albumsApi）：Bearer/Cookie + CSRF 双提交、401 会话归属校验、
 *    隔离阻断门禁全部沿用既有实现，原型不修改任何安全机制。
 * 2. 家庭数据（相册、照片、成员、家庭档案）只保存在内存中，不写入 localStorage；
 *    退出登录 / 切换家庭 / 会话失效时调用 resetWorkspace() 立即清空，避免跨家庭残留。
 * 3. 上传使用 apiRequest 实例，经同一拦截器附带认证与 CSRF 头；上传与关联分两步，
 *    关联失败保留媒体并支持仅重试关联，不产生重复媒体或重复关联。
 */

import { computed, reactive } from 'vue'
import { authAPI, familyAPI, mediaAPI, dataAPI, apiRequest } from '@/utils/api.js'
import { albumsApi } from '@/services/albums.js'
import { t, errorText, getLocale } from '../i18n/index.js'
import { toast } from './toast.js'

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024
const UPLOAD_CONCURRENCY = 2

export const state = reactive({
  booted: false,
  user: null,
  family: null,
  role: 'member',
  albums: [],
  albumsLoaded: false,
  albumsLoading: false,
  allPhotos: [],
  allPhotosLoaded: false,
  allPhotosLoading: false,
  albumDetails: {},
  albumPhotos: {},
  familyData: {},
  familyDataMeta: {},
  dataLoaded: false,
  trash: { albums: [], items: [], pagination: null, loaded: false, loading: false },
  albumRevision: 0,
  uploads: [],
  uploadTargetAlbumId: null,
  uploadPanelOpen: false,
  searchOpen: false,
  inviteOpen: false,
  familySwitchOpen: false
})

export const isOwner = computed(() => state.role === 'owner')
export const memberCount = computed(() => (state.family?.members || []).length)
export const uniquePhotoCount = computed(() => new Set(state.allPhotos.map((item) => item.mediaId)).size)
export const activeAlbumCount = computed(() => state.albums.length)

/* --------------------------------------------------------------------------
   Session wiring
   -------------------------------------------------------------------------- */

let sessionLostHandler = null

export function setSessionLostHandler(fn) {
  sessionLostHandler = fn
}

function localizeServerMessage(raw, fallbackKey) {
  const text = String(raw || '')
  if (/用户名或密码错误/.test(text)) return t('errors.invalid-credentials')
  if (/尝试次数过多/.test(text)) return t('errors.login-rate-limited')
  if (/未归属任何家庭|还没有家庭/.test(text)) return t('errors.family-membership-required')
  if (/归档|隔离/.test(text)) return t('errors.isolation-blocked')
  if (!text) return t(fallbackKey || 'errors.generic')
  return getLocale() === 'zh-CN' ? text : t(fallbackKey || 'errors.generic')
}

function normalizeError(error) {
  const status = error?.response?.status || 0
  const data = error?.response?.data || {}
  let reason = data.reason || error?.code || ''
  if (!reason) {
    if (status === 401) reason = 'unauthorized'
    else if (status === 0 || error?.code === 'ECONNABORTED' || error?.code === 'ERR_NETWORK') reason = 'network'
    else reason = 'unknown'
  }
  return {
    ok: false,
    status,
    reason,
    message: data.message || error?.message || '',
    conflict: data.conflict === true,
    currentVersion: data.currentVersion ?? null
  }
}

function isSessionError(status, error) {
  return status === 401 || error?.code === 'session-invalidated' || error?.__sessionStale === true
}

function handleSessionLost() {
  resetWorkspace()
  if (sessionLostHandler) sessionLostHandler()
}

async function call(promise) {
  try {
    // apiRequest 的响应拦截器已把 AxiosResponse 解包为响应体，这里 body 即接口返回体
    const body = await promise
    return { ok: true, res: body, body }
  } catch (error) {
    const err = normalizeError(error)
    if (isSessionError(err.status, error)) {
      handleSessionLost()
    }
    return { ok: false, error: err }
  }
}

/* --------------------------------------------------------------------------
   Workspace reset / load
   -------------------------------------------------------------------------- */

export function cancelUploads({ silent = true } = {}) {
  uploadGeneration += 1
  for (const entry of state.uploads) {
    if (entry.previewUrl) {
      try { URL.revokeObjectURL(entry.previewUrl) } catch { /* ignore */ }
    }
  }
  state.uploads.splice(0, state.uploads.length)
  activeUploads = 0
  touchedUploadAlbums.clear()
  if (!silent) toast(t('upload.finish'))
}

/** 清空所有已加载家庭数据（退出登录 / 切换家庭 / 会话失效） */
export function resetWorkspace() {
  cancelUploads()
  state.user = null
  state.family = null
  state.role = 'member'
  state.albums = []
  state.albumsLoaded = false
  state.albumsLoading = false
  state.allPhotos = []
  state.allPhotosLoaded = false
  state.allPhotosLoading = false
  state.albumDetails = {}
  state.albumPhotos = {}
  state.familyData = {}
  state.familyDataMeta = {}
  state.dataLoaded = false
  state.trash = { albums: [], items: [], pagination: null, loaded: false, loading: false }
  state.uploadTargetAlbumId = null
  state.uploadPanelOpen = false
  state.searchOpen = false
  state.inviteOpen = false
  state.familySwitchOpen = false
  state.albumRevision = 0
}

function applyFamilyPayload(family, role) {
  if (!family) return
  state.family = family
  const mine = (family.members || []).find((m) => Number(m.userId) === Number(state.user?.id))
  state.role = mine ? (mine.role === 'owner' ? 'owner' : 'member') : (role === 'owner' ? 'owner' : 'member')
}

async function refreshFamily() {
  const res = await familyAPI.get()
  if (res?.success && res.family) {
    applyFamilyPayload(res.family, res.role)
    return { ok: true }
  }
  return { ok: false, error: { ok: false, status: 0, reason: 'unknown', message: res?.message || '' } }
}

async function loadFamilyData() {
  const res = await dataAPI.getAll()
  if (res?.success) {
    const nextValues = {}
    const nextMeta = {}
    for (const [key, entry] of Object.entries(res.data || {})) {
      nextValues[key] = entry?.value
      nextMeta[key] = { version: entry?.version ?? null, updatedAt: entry?.updatedAt ?? null }
    }
    state.familyData = nextValues
    state.familyDataMeta = nextMeta
    state.dataLoaded = true
  }
}

async function loadWorkspace() {
  await Promise.all([refreshFamily(), loadFamilyData()])
  await refreshAlbums()
  await refreshAllPhotos()
}

/** 移动端下拉刷新：按当前家庭重新拉取家庭信息、家庭档案、相册、照片与回收站 */
export async function refreshWorkspace() {
  await Promise.all([refreshFamily(), loadFamilyData()])
  await refreshAlbums()
  await refreshAllPhotos()
  await loadTrash()
  return { ok: true }
}

/* --------------------------------------------------------------------------
   Auth
   -------------------------------------------------------------------------- */

export async function restoreSession() {
  try {
    const result = await authAPI.checkAuth()
    if (result?.loggedIn && result.user) {
      state.user = result.user
      await loadWorkspace()
      state.booted = true
      return true
    }
  } catch {
    /* fall through */
  }
  state.booted = true
  return false
}

export async function login(username, password) {
  const res = await authAPI.login(username, password)
  if (!res?.success) {
    return { ok: false, message: localizeServerMessage(res?.message, 'errors.invalid-credentials') }
  }
  state.user = res.user
  await loadWorkspace()
  return { ok: true }
}

export async function register({ username, displayName, password, invitationCode }) {
  const res = await authAPI.register({ username, displayName, password, invitationCode })
  if (!res?.success) {
    return { ok: false, message: localizeServerMessage(res?.message, 'errors.generic') }
  }
  state.user = res.user
  await loadWorkspace()
  return { ok: true }
}

export async function logout() {
  cancelUploads()
  try {
    await authAPI.logout()
  } catch {
    /* 服务端撤销失败时仍清理本页已加载数据 */
  }
  resetWorkspace()
}

export async function switchFamily(code) {
  const res = await familyAPI.join(code, { confirmArchive: true })
  if (!res?.success) {
    return {
      ok: false,
      confirmationRequired: res?.confirmationRequired === true,
      message: localizeServerMessage(res?.message, 'errors.join-rejected')
    }
  }
  // 切换前先清空全部已加载家庭数据（内存），再按新 membership 重新加载
  resetWorkspace()
  await loadWorkspace()
  return { ok: true, family: res.family }
}

export async function rotateInvite() {
  const res = await familyAPI.rotateInvite()
  if (res?.success && res.family) {
    state.family = res.family
    return { ok: true, family: res.family }
  }
  return { ok: false, error: { ok: false, status: 0, reason: 'unknown', message: res?.message || t('errors.generic') } }
}

/* --------------------------------------------------------------------------
   Albums & photos
   -------------------------------------------------------------------------- */

export async function refreshAlbums() {
  state.albumsLoading = true
  const r = await call(albumsApi.listAlbums({ page: 1, pageSize: 100 }))
  state.albumsLoading = false
  if (!r.ok) return r
  state.albums = Array.isArray(r.body?.data) ? r.body.data : []
  state.albumsLoaded = true
  return { ok: true }
}

export async function refreshAllPhotos() {
  state.allPhotosLoading = true
  const albums = state.albums.slice()
  const results = await Promise.all(
    albums.map(async (album) => {
      try {
        // apiRequest 已解包响应体：res 即 { success, data, pagination } 本体
        const res = await albumsApi.listAlbumPhotos(album.id, { page: 1, pageSize: 100, sort: 'added_desc' })
        return { album, body: res || null }
      } catch {
        return { album, body: null }
      }
    })
  )
  const photos = []
  for (const { album, body } of results) {
    if (!Array.isArray(body?.data)) continue
    for (const item of body.data) {
      photos.push({ ...item, albumName: album.name })
    }
  }
  photos.sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')) || b.id - a.id)
  state.allPhotos = photos
  state.allPhotosLoaded = true
  state.allPhotosLoading = false
  return { ok: true }
}

export async function loadTrash() {
  state.trash.loading = true
  const r = await call(albumsApi.getAlbumTrash({ page: 1, pageSize: 100 }))
  state.trash.loading = false
  if (!r.ok) return r
  const data = r.body?.data || {}
  state.trash.albums = Array.isArray(data.albums) ? data.albums : []
  state.trash.items = Array.isArray(data.items) ? data.items : []
  state.trash.pagination = r.body?.pagination || null
  state.trash.loaded = true
  return { ok: true }
}

export async function loadAlbum(albumId) {
  const r = await call(albumsApi.getAlbum(albumId))
  if (!r.ok) return r
  const album = r.body?.data
  if (album) {
    state.albumDetails[String(albumId)] = album
    upsertAlbumSummary(album)
  }
  return { ok: true, album }
}

function upsertAlbumSummary(album) {
  if (!album) return
  const index = state.albums.findIndex((a) => Number(a.id) === Number(album.id))
  if (index >= 0) state.albums.splice(index, 1, { ...state.albums[index], ...album })
}

export function albumPhotoKey(albumId, sort) {
  return `${albumId}|${sort}`
}

export async function loadAlbumPhotos(albumId, { sort = 'captured_desc', page = 1, pageSize = 48, append = false } = {}) {
  const key = albumPhotoKey(albumId, sort)
  let entry = state.albumPhotos[key]
  if (!entry) {
    state.albumPhotos[key] = { items: [], pagination: null, loading: true, loadingMore: false, loaded: false }
    // 重新读取以拿到响应式代理：直接持有原始对象会让后续 loading/items 写入无法触发视图更新
    entry = state.albumPhotos[key]
  } else if (!append) {
    // 已有数据时刷新：保留当前列表直到新数据返回，避免刷新瞬间出现空白闪烁
    entry.loading = true
  } else {
    entry.loadingMore = true
  }
  const r = await call(albumsApi.listAlbumPhotos(albumId, { sort, page, pageSize }))
  if (!r.ok) {
    entry.loading = false
    entry.loadingMore = false
    return r
  }
  const incoming = Array.isArray(r.body?.data) ? r.body.data : []
  if (append) {
    const seen = new Set(entry.items.map((item) => item.id))
    entry.items.push(...incoming.filter((item) => !seen.has(item.id)))
  } else {
    entry.items = incoming
  }
  entry.pagination = r.body?.pagination || null
  entry.loading = false
  entry.loadingMore = false
  entry.loaded = true
  return { ok: true, items: entry.items, pagination: entry.pagination }
}

export async function createAlbum({ name, description }) {
  const r = await call(albumsApi.createAlbum({ name, description, expectedFamilyId: state.family?.id }))
  if (!r.ok) return r
  const album = r.body?.data
  if (album) {
    state.albums.unshift(album)
    state.albumDetails[String(album.id)] = album
  }
  return { ok: true, album }
}

export async function updateAlbum(albumId, { name, description, baseVersion }) {
  const r = await call(albumsApi.updateAlbum(albumId, {
    name,
    description,
    baseVersion,
    expectedFamilyId: state.family?.id
  }))
  if (!r.ok) return r
  const album = r.body?.data
  if (album) {
    state.albumDetails[String(albumId)] = album
    upsertAlbumSummary(album)
  }
  return { ok: true, album }
}

export async function deleteAlbum(albumId, baseVersion) {
  const r = await call(albumsApi.deleteAlbum(albumId, {
    baseVersion,
    expectedFamilyId: state.family?.id
  }))
  if (!r.ok) return r
  state.albums = state.albums.filter((a) => Number(a.id) !== Number(albumId))
  delete state.albumDetails[String(albumId)]
  clearAlbumPhotoCache(albumId)
  state.allPhotos = state.allPhotos.filter((p) => Number(p.albumId) !== Number(albumId))
  await loadTrash()
  return { ok: true }
}

export async function restoreAlbum(albumId) {
  const r = await call(albumsApi.restoreAlbum(albumId))
  if (!r.ok) return r
  await Promise.all([refreshAlbums(), refreshAllPhotos(), loadTrash()])
  return { ok: true, album: r.body?.data }
}

export async function setAlbumCover(albumId, mediaId, baseVersion) {
  const r = await call(albumsApi.setAlbumCover(albumId, {
    mediaId,
    baseVersion,
    expectedFamilyId: state.family?.id
  }))
  if (!r.ok) return r
  const album = r.body?.data
  if (album) {
    state.albumDetails[String(albumId)] = album
    upsertAlbumSummary(album)
  }
  return { ok: true, album }
}

function clearAlbumPhotoCache(albumId) {
  for (const key of Object.keys(state.albumPhotos)) {
    if (key.startsWith(`${albumId}|`)) delete state.albumPhotos[key]
  }
}

export async function removeAlbumPhoto(albumId, itemId, baseVersion) {
  const r = await call(albumsApi.removeAlbumPhoto(albumId, itemId, {
    baseVersion,
    expectedFamilyId: state.family?.id
  }))
  if (!r.ok) return r
  const body = r.body || {}
  const removedItem = body.data
  // 从所有已缓存的相册照片列表与全部照片中移除
  for (const key of Object.keys(state.albumPhotos)) {
    if (!key.startsWith(`${albumId}|`)) continue
    const entry = state.albumPhotos[key]
    const before = entry.items.length
    entry.items = entry.items.filter((item) => Number(item.id) !== Number(itemId))
    if (entry.pagination && entry.items.length < before) {
      entry.pagination = { ...entry.pagination, total: Math.max(0, Number(entry.pagination.total || 0) - 1) }
    }
  }
  state.allPhotos = state.allPhotos.filter((p) => !(Number(p.albumId) === Number(albumId) && Number(p.id) === Number(itemId)))
  if (body.album) {
    state.albumDetails[String(albumId)] = body.album
    upsertAlbumSummary(body.album)
  }
  if (removedItem) {
    state.trash.loaded = false
  }
  state.albumRevision += 1
  return { ok: true, coverCleared: body.coverCleared === true, album: body.album || null }
}

export async function restoreAlbumPhoto(albumId, itemId) {
  const r = await call(albumsApi.restoreAlbumPhoto(albumId, itemId))
  if (!r.ok) return r
  await Promise.all([
    loadAlbum(albumId).catch(() => null),
    refreshAllPhotos(),
    loadTrash()
  ])
  state.albumRevision += 1
  return { ok: true, item: r.body?.data }
}

export async function addExistingPhoto(albumId, mediaId) {
  const r = await call(albumsApi.addAlbumPhoto(albumId, { mediaId, expectedFamilyId: state.family?.id }))
  if (!r.ok) return r
  return { ok: true, item: r.body?.data }
}

/* --------------------------------------------------------------------------
   Family data (graph / capsules / archives)
   -------------------------------------------------------------------------- */

export async function writeFamilyData(key, value) {
  const meta = state.familyDataMeta[key]
  const body = { value, expectedFamilyId: state.family?.id }
  if (meta?.version !== null && meta?.version !== undefined) body.baseVersion = meta.version
  const r = await call(apiRequest.put(`/data/${encodeURIComponent(key)}`, body))
  if (!r.ok) return r
  state.familyData[key] = value
  state.familyDataMeta[key] = {
    version: r.body?.version ?? null,
    updatedAt: r.body?.updatedAt ?? null
  }
  return { ok: true, body: r.body }
}

export async function unlockCapsule(capsuleId) {
  const list = Array.isArray(state.familyData.time_capsules) ? state.familyData.time_capsules : []
  const next = list.map((capsule) => (String(capsule.id) === String(capsuleId) ? { ...capsule, is_unlocked: true } : capsule))
  const r = await writeFamilyData('time_capsules', next)
  if (!r.ok) return r
  return { ok: true }
}

/* --------------------------------------------------------------------------
   Media signed URL refresh（过期签名链接）
   -------------------------------------------------------------------------- */

export async function refreshMediaUrl(filename) {
  if (!filename) return null
  try {
    const res = await mediaAPI.sign([filename])
    if (res?.success && res.urls && res.urls[filename]) return res.urls[filename]
  } catch {
    /* ignore */
  }
  return null
}

/* --------------------------------------------------------------------------
   Upload queue
   -------------------------------------------------------------------------- */

let uploadSeq = 0
let activeUploads = 0
let uploadGeneration = 0
const touchedUploadAlbums = new Set()

export function openUploadPanel(albumId) {
  if (albumId) state.uploadTargetAlbumId = Number(albumId)
  else if (!state.uploadTargetAlbumId && state.albums.length) state.uploadTargetAlbumId = Number(state.albums[0].id)
  state.uploadPanelOpen = true
}

export function closeUploadPanel() {
  state.uploadPanelOpen = false
  // 关闭面板时若没有进行中 / 待重试的条目，清理已完成记录，下次打开即为干净队列
  const summary = uploadSummary()
  if (summary.active === 0 && summary.failed === 0) clearDoneUploads()
}

export function setUploadTarget(albumId) {
  state.uploadTargetAlbumId = albumId ? Number(albumId) : null
}

export function enqueueUploads(fileList, albumId) {
  const targetId = Number(albumId || state.uploadTargetAlbumId)
  if (!targetId) {
    toast.error(t('upload.needTarget'))
    return { ok: false, reason: 'no-target' }
  }
  state.uploadTargetAlbumId = targetId
  const files = Array.from(fileList || [])
  if (!files.length) return { ok: true, added: 0 }
  let added = 0
  for (const file of files) {
    const entry = {
      id: ++uploadSeq,
      file,
      name: file.name || 'image',
      size: file.size || 0,
      type: file.type || '',
      previewUrl: URL.createObjectURL(file),
      albumId: targetId,
      status: 'queued',
      progress: 0,
      mediaId: null,
      itemId: null,
      error: null,
      errorStage: null,
      retryable: true,
      notified: false
    }
    if (!entry.size) {
      entry.status = 'failed'
      entry.errorStage = 'validate'
      entry.error = t('upload.emptyFile', { name: entry.name })
      entry.retryable = false
    } else if (!/^image\//.test(entry.type)) {
      entry.status = 'failed'
      entry.errorStage = 'validate'
      entry.error = t('upload.notImage', { name: entry.name })
      entry.retryable = false
    } else if (entry.size > MAX_UPLOAD_BYTES) {
      entry.status = 'failed'
      entry.errorStage = 'validate'
      entry.error = t('upload.tooLarge', { name: entry.name })
      entry.retryable = false
    } else {
      added += 1
    }
    state.uploads.push(entry)
  }
  pumpUploads()
  return { ok: true, added }
}

function pumpUploads() {
  while (activeUploads < UPLOAD_CONCURRENCY) {
    const next = state.uploads.find((u) => u.status === 'queued')
    if (!next) break
    activeUploads += 1
    runUpload(next)
      .catch(() => {})
      .finally(() => {
        activeUploads -= 1
        pumpUploads()
        if (activeUploads === 0) settleUploads()
      })
  }
}

async function runUpload(entry) {
  const gen = uploadGeneration
  entry.error = null
  entry.errorStage = null
  entry.retryable = true
  try {
    if (!entry.mediaId) {
      entry.status = 'uploading'
      entry.progress = 0
      const form = new FormData()
      form.append('image', entry.file, entry.name)
      const res = await apiRequest.post('/upload/image', form, {
        headers: { 'Content-Type': undefined },
        timeout: 180000,
        onUploadProgress: (event) => {
          if (gen !== uploadGeneration) return
          if (event?.total) {
            entry.progress = Math.min(99, Math.round((event.loaded / event.total) * 100))
          }
        }
      })
      if (gen !== uploadGeneration) return
      const data = res?.data
      if (!data?.id) {
        throw Object.assign(new Error('missing media id'), { response: { status: 502, data: { reason: 'unknown' } } })
      }
      entry.mediaId = data.id
      entry.mediaUrl = data.url || null
      entry.progress = 100
    }
    if (gen !== uploadGeneration) return
    entry.status = 'linking'
    const link = await albumsApi.addAlbumPhoto(entry.albumId, {
      mediaId: entry.mediaId,
      expectedFamilyId: state.family?.id
    })
    if (gen !== uploadGeneration) return
    entry.itemId = link?.data?.id ?? null
    entry.status = 'done'
    touchedUploadAlbums.add(Number(entry.albumId))
  } catch (error) {
    if (gen !== uploadGeneration) return
    const err = normalizeError(error)
    if (isSessionError(err.status, error)) {
      handleSessionLost()
      return
    }
    if (entry.mediaId) {
      // 上传成功但关联失败：媒体已保存在家庭媒体库，可仅重试关联
      entry.status = 'linkFailed'
      entry.errorStage = 'link'
      entry.error = errorText(err.reason, err.message)
      entry.retryable = true
    } else {
      entry.status = 'failed'
      entry.errorStage = 'upload'
      entry.error = err.reason === 'network'
        ? t('errors.network')
        : errorText(err.reason, err.message)
      entry.retryable = true
    }
  }
}

async function settleUploads() {
  const pending = state.uploads.filter((u) => u.status === 'queued' || u.status === 'uploading' || u.status === 'linking')
  if (pending.length) return
  const unreported = state.uploads.filter((u) => !u.notified && (u.status === 'done' || u.status === 'failed' || u.status === 'linkFailed'))
  const doneCount = unreported.filter((u) => u.status === 'done').length
  const failedCount = unreported.length - doneCount
  for (const entry of unreported) entry.notified = true
  if (doneCount > 0 && failedCount === 0) toast.success(t('upload.doneToast', { count: doneCount }))
  else if (failedCount > 0) toast.error(t('upload.partialToast', { failed: failedCount }))

  if (touchedUploadAlbums.size) {
    const albumIds = Array.from(touchedUploadAlbums)
    touchedUploadAlbums.clear()
    await refreshAlbums()
    await refreshAllPhotos()
    for (const id of albumIds) {
      await loadAlbum(id)
      // 相册详情页的照片列表按 (albumId, sort) 缓存：清空后立即回填，避免上传完成后面板仍为空
      await reloadAlbumPhotoCache(id)
    }
    state.albumRevision += 1
  }
}

async function reloadAlbumPhotoCache(albumId) {
  const keys = Object.keys(state.albumPhotos).filter((key) => key.startsWith(`${albumId}|`))
  for (const key of keys) {
    const sort = key.slice(String(albumId).length + 1)
    await loadAlbumPhotos(albumId, { sort, page: 1, pageSize: 48, append: false })
  }
}

export function retryUpload(id) {
  const entry = state.uploads.find((u) => u.id === id)
  if (!entry || !entry.retryable) return
  if (entry.status === 'queued' || entry.status === 'uploading' || entry.status === 'linking') return
  if (entry.errorStage === 'validate') return
  entry.status = 'queued'
  entry.error = null
  entry.progress = entry.mediaId ? 100 : 0
  entry.notified = false
  pumpUploads()
}

export function retryAllFailed() {
  for (const entry of state.uploads) {
    if ((entry.status === 'failed' || entry.status === 'linkFailed') && entry.retryable && entry.errorStage !== 'validate') {
      entry.status = 'queued'
      entry.error = null
      entry.progress = entry.mediaId ? 100 : 0
      entry.notified = false
    }
  }
  pumpUploads()
}

export function removeUpload(id) {
  const index = state.uploads.findIndex((u) => u.id === id)
  if (index < 0) return
  const entry = state.uploads[index]
  if (entry.status === 'uploading' || entry.status === 'linking') return
  if (entry.previewUrl) {
    try { URL.revokeObjectURL(entry.previewUrl) } catch { /* ignore */ }
  }
  state.uploads.splice(index, 1)
  if (entry.status === 'done') settleAfterManualRemove()
}

function settleAfterManualRemove() {
  if (activeUploads === 0 && state.uploads.every((u) => u.status !== 'queued' && u.status !== 'uploading' && u.status !== 'linking')) {
    // 已完成项被手动移除时，不再重复提示，只刷新数据
    if (touchedUploadAlbums.size) settleUploads()
  }
}

export function clearDoneUploads() {
  for (let i = state.uploads.length - 1; i >= 0; i -= 1) {
    const entry = state.uploads[i]
    if (entry.status === 'done') {
      if (entry.previewUrl) {
        try { URL.revokeObjectURL(entry.previewUrl) } catch { /* ignore */ }
      }
      state.uploads.splice(i, 1)
    }
  }
}

export function clearUploads() {
  cancelUploads()
}

export function uploadSummary() {
  const list = state.uploads
  const done = list.filter((u) => u.status === 'done').length
  const total = list.length
  const failed = list.filter((u) => u.status === 'failed' || u.status === 'linkFailed').length
  const active = list.filter((u) => u.status === 'queued' || u.status === 'uploading' || u.status === 'linking').length
  return { done, total, failed, active }
}

const store = {
  state,
  isOwner,
  memberCount,
  uniquePhotoCount,
  restoreSession,
  login,
  register,
  logout,
  switchFamily,
  rotateInvite,
  resetWorkspace,
  refreshAlbums,
  refreshAllPhotos,
  refreshWorkspace,
  loadTrash,
  loadAlbum,
  loadAlbumPhotos,
  albumPhotoKey,
  createAlbum,
  updateAlbum,
  deleteAlbum,
  restoreAlbum,
  setAlbumCover,
  removeAlbumPhoto,
  restoreAlbumPhoto,
  addExistingPhoto,
  writeFamilyData,
  unlockCapsule,
  refreshMediaUrl,
  openUploadPanel,
  closeUploadPanel,
  setUploadTarget,
  enqueueUploads,
  retryUpload,
  retryAllFailed,
  removeUpload,
  clearDoneUploads,
  clearUploads,
  uploadSummary
}

export default store
