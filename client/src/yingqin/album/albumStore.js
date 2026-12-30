/**
 * M06 正式共享相册状态层（client/src 内，开关保护）。
 * 身份唯一来源：正式 storage（currentUser / getActiveFamilyId / sessionEpoch）
 * + familyAPI.get() 的 role；不复制 prototype 认证/工作区状态管理。
 * 切家庭/退出/会话失效：onSessionInvalidated + 每次操作前 syncIdentity 双保险清空；
 * 旧异步请求以代际（generation）判定，迟到结果不得写入新工作区。
 */
import { reactive } from 'vue'
import storage from '@/utils/storage.js'
import { albumsApi } from '@/services/albums.js'
import { apiRequest, familyAPI } from '@/utils/api.js'
import { classifyUploadCandidate } from './albumView.js'
import {
  prepareUploadCandidate, createUploadBinding, isBindingCurrent,
  terminateUploadEntry, nextQueuedUpload
} from './uploadQueue.js'

export const albumState = reactive({
  identity: null, // { userId, familyId, role }
  albums: [], albumsTotal: 0, albumsPage: 0,
  allPhotos: [], allPhotosTotal: 0, allPhotosPage: 0,
  detail: null, detailPhotos: [], detailTotal: 0, detailPage: 0,
  trash: { albums: [], items: [] },
  uploads: [],
  loading: false, error: ''
})

let generation = 0
let uploadGeneration = 0
let activeUploads = 0
const CONCURRENCY = 3
let entrySeq = 0

export function currentIdentity() {
  const user = storage.currentUser()
  const familyId = storage.getActiveFamilyId()
  if (!user || familyId == null) return null
  return { userId: user.id ?? user.userId ?? null, familyId: String(familyId), role: albumState.identity?.role || null, epoch: storage.sessionEpoch }
}

function sameIdentity(a, b) {
  return a && b && String(a.userId) === String(b.userId)
    && String(a.familyId) === String(b.familyId) && a.epoch === b.epoch
}

export function resetAlbumState() {
  generation += 1
  uploadGeneration += 1
  albumState.identity = null
  albumState.albums = []; albumState.albumsTotal = 0; albumState.albumsPage = 0
  albumState.allPhotos = []; albumState.allPhotosTotal = 0; albumState.allPhotosPage = 0
  albumState.detail = null; albumState.detailPhotos = []; albumState.detailTotal = 0; albumState.detailPage = 0
  albumState.trash = { albums: [], items: [] }
  albumState.uploads = []
  albumState.loading = false; albumState.error = ''
}

/** 操作前同步身份：变化即清空并返回新身份；无身份返回 null（页面走正式登录守卫）。 */
export function syncIdentity() {
  const next = currentIdentity()
  if (!sameIdentity(albumState.identity, next)) {
    const role = next && albumState.identity && String(albumState.identity.familyId) === String(next.familyId)
      ? albumState.identity.role : null
    resetAlbumState()
    albumState.identity = next ? { ...next, role } : null
  }
  return albumState.identity
}

storage.onSessionInvalidated(() => resetAlbumState())

function guard() {
  const id = syncIdentity()
  if (!id) throw new Error('not-authenticated')
  if (storage.isIsolationBlocked && storage.isIsolationBlocked()) throw new Error('isolation-blocked')
  return { id, gen: generation }
}
function fresh(gen) { return gen === generation && sameIdentity(albumState.identity, currentIdentity()) }
function unwrap(res) { return res?.data ?? res }

export async function loadRole() {
  const { gen } = guard()
  const res = await familyAPI.get()
  if (!fresh(gen)) return null
  if (res?.success) {
    albumState.identity = { ...albumState.identity, role: res.role || null }
    if (res.family?.id != null && String(res.family.id) !== String(albumState.identity.familyId)) {
      resetAlbumState(); return syncIdentity()
    }
  }
  return albumState.identity
}
export const isOwner = () => albumState.identity?.role === 'owner'

export async function loadAlbums(page = 1, pageSize = 48) {
  const { gen } = guard(); albumState.loading = true; albumState.error = ''
  try {
    const data = unwrap(await albumsApi.listAlbums({ page, pageSize }))
    if (!fresh(gen)) return null
    const items = data?.data || []
    albumState.albums = page === 1 ? items : [...albumState.albums, ...items]
    albumState.albumsTotal = data?.pagination?.total ?? items.length
    albumState.albumsPage = page
    return items
  } catch (e) { if (fresh(gen)) albumState.error = e?.message || 'load-failed'; throw e }
  finally { if (fresh(gen)) albumState.loading = false }
}

export async function loadAllPhotos(page = 1, pageSize = 48) {
  const { gen } = guard()
  const data = unwrap(await albumsApi.listFamilyPhotos({ page, pageSize, sort: 'added_desc' }))
  if (!fresh(gen)) return null
  const items = data?.data || []
  albumState.allPhotos = page === 1 ? items : [...albumState.allPhotos, ...items]
  albumState.allPhotosTotal = data?.pagination?.total ?? items.length
  albumState.allPhotosPage = page
  return items
}

export async function createAlbum(name, description) {
  const { id, gen } = guard()
  const data = unwrap(await albumsApi.createAlbum({ name, description, expectedFamilyId: Number(id.familyId) }))
  if (!fresh(gen)) return null
  await loadAlbums(1)
  return data?.data || data
}

export async function loadDetail(albumId, page = 1, pageSize = 48) {
  const { gen } = guard(); albumState.loading = true; albumState.error = ''
  try {
    if (page === 1) {
      const data = unwrap(await albumsApi.getAlbum(albumId))
      if (!fresh(gen)) return null
      albumState.detail = data?.data || data
    }
    const data = unwrap(await albumsApi.listAlbumPhotos(albumId, { page, pageSize, sort: 'captured_desc' }))
    if (!fresh(gen)) return null
    const items = data?.data || []
    albumState.detailPhotos = page === 1 ? items : [...albumState.detailPhotos, ...items]
    albumState.detailTotal = data?.pagination?.total ?? items.length
    albumState.detailPage = page
    return albumState.detail
  } catch (e) { if (fresh(gen)) albumState.error = e?.message || 'load-failed'; throw e }
  finally { if (fresh(gen)) albumState.loading = false }
}

export async function updateAlbum(albumId, patch) {
  const { id, gen } = guard()
  const data = unwrap(await albumsApi.updateAlbum(albumId, {
    ...patch, baseVersion: albumState.detail?.version, expectedFamilyId: Number(id.familyId)
  }))
  if (!fresh(gen)) return null
  albumState.detail = data?.data || { ...albumState.detail, ...patch }
  return albumState.detail
}

export async function setCover(albumId, mediaId) {
  const { gen } = guard()
  const data = unwrap(await albumsApi.setAlbumCover(albumId, { mediaId, baseVersion: albumState.detail?.version }))
  if (!fresh(gen)) return null
  if (data?.data) albumState.detail = data.data
  return albumState.detail
}

export async function removePhotos(albumId, items) {
  const { gen } = guard()
  for (const item of items) {
    await albumsApi.removeAlbumPhoto(albumId, item.id, { baseVersion: item.version })
    if (!fresh(gen)) return false
  }
  await loadDetail(albumId, 1)
  return true
}

export async function loadTrash(page = 1, pageSize = 100) {
  const { gen } = guard()
  const data = unwrap(await albumsApi.getAlbumTrash({ page, pageSize }))
  if (!fresh(gen)) return null
  const d = data?.data || data || {}
  albumState.trash = { albums: d.albums || [], items: d.items || d.photos || [] }
  return albumState.trash
}
export async function restoreTrashAlbum(albumId) {
  const { gen } = guard(); await albumsApi.restoreAlbum(albumId)
  if (fresh(gen)) await loadTrash()
}
export async function restoreTrashItem(albumId, itemId) {
  const { gen } = guard(); await albumsApi.restoreAlbumPhoto(albumId, itemId)
  if (fresh(gen)) await loadTrash()
}

/* ---------------- 上传队列（保留 M02–M05 安全补修） ---------------- */
function binding() {
  const id = albumState.identity
  return createUploadBinding({
    userId: id?.userId, familyId: id ? Number(id.familyId) : null,
    workspaceGeneration: generation, uploadGeneration
  })
}

async function hashFile(file) {
  try {
    if (!globalThis.crypto?.subtle) return null
    const buf = await file.arrayBuffer()
    const digest = await crypto.subtle.digest('SHA-256', buf)
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}

export async function enqueueUploads(files, albumId) {
  const { gen } = guard()
  const result = { added: 0, skipped: 0, retried: 0, rejected: 0 }
  for (const file of files || []) {
    const prepared = await prepareUploadCandidate(file, { hashFile })
    if (gen !== generation) return { ...result, stale: true }
    if (!prepared.validation.ok) { result.rejected += 1; continue }
    const cls = classifyUploadCandidate(albumState.uploads, prepared, albumId)
    if (cls.action === 'skip-active-duplicate' || cls.action === 'skip-done-duplicate') { result.skipped += 1; continue }
    if (cls.action === 'retry-link' || cls.action === 'retry-upload') {
      cls.entry.binding = binding(); cls.entry.status = 'queued'; cls.entry.error = null
      result.retried += 1; continue
    }
    albumState.uploads.push({
      id: ++entrySeq, file, name: file.name, size: file.size, albumId: Number(albumId),
      familyId: Number(albumState.identity.familyId), binding: binding(),
      contentHash: prepared.contentHash,
      mediaId: cls.action === 'enqueue-reuse-media' ? cls.mediaId : null,
      status: 'queued', progress: 0, error: null, retryable: true
    })
    result.added += 1
  }
  pump()
  return result
}

function pump() {
  while (activeUploads < CONCURRENCY) {
    const next = nextQueuedUpload(albumState.uploads, binding())
    if (!next) break
    activeUploads += 1
    runUpload(next).catch(() => {}).finally(() => {
      activeUploads = Math.max(0, activeUploads - 1); pump()
    })
  }
}

async function runUpload(entry) {
  const gen = uploadGeneration
  if (!isBindingCurrent(entry.binding, binding())) { terminateUploadEntry(entry, 'family-mismatch'); return }
  try {
    if (!entry.mediaId) {
      entry.status = 'uploading'; entry.progress = 0
      const form = new FormData(); form.append('image', entry.file, entry.name)
      const res = await apiRequest.post('/upload/image', form, {
        headers: { 'Content-Type': undefined }, timeout: 180000,
        onUploadProgress: (e) => { if (gen === uploadGeneration && e?.total) entry.progress = Math.min(99, Math.round(e.loaded / e.total * 100)) }
      })
      if (gen !== uploadGeneration) return
      const data = res?.data
      if (!data?.id) throw new Error('missing media id')
      entry.mediaId = data.id; entry.progress = 100
    }
    if (gen !== uploadGeneration) return
    entry.status = 'linking'
    await albumsApi.addAlbumPhoto(entry.albumId, { mediaId: entry.mediaId, expectedFamilyId: entry.familyId })
    if (gen !== uploadGeneration) return
    entry.status = 'done'
  } catch (e) {
    if (gen !== uploadGeneration) return
    entry.status = entry.mediaId ? 'linkFailed' : 'failed'
    entry.error = e?.response?.data?.message || e?.message || 'upload-failed'
    entry.retryable = true
  }
}

export function retryUpload(entry) {
  guard()
  if (!entry || entry.status === 'terminated') return false
  entry.binding = binding(); entry.status = 'queued'; entry.error = null; pump(); return true
}
export function cancelUpload(entry) {
  if (!entry) return
  if (entry.status === 'queued') terminateUploadEntry(entry, 'cancelled')
  else if (['failed', 'linkFailed'].includes(entry.status)) {
    albumState.uploads = albumState.uploads.filter((u) => u !== entry)
  }
  pump()
}
export function clearFinishedUploads() {
  albumState.uploads = albumState.uploads.filter((u) => !['done', 'terminated'].includes(u.status))
}
export const __test = { get generation() { return generation }, get activeUploads() { return activeUploads } }
