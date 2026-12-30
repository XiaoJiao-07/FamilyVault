/**
 * Yingqin 原型 · 应用状态与业务编排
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
import { createRequestQueue } from './requestQueue.js'
import { classifyUploadCandidate } from './albumView.js'
import { MAX_UPLOAD_BYTES, createUploadBinding, isBindingCurrent, nextQueuedUpload, prepareUploadCandidate, terminateUploadEntry } from './uploadQueue.js'
import { dedupeByKey, isAbortError, mergeUniqueByKey, nextPageOf, normalizePagination } from './pagination.js'

const UPLOAD_CONCURRENCY = 2
/** R51.1：列表分页大小（服务端上限 100；客户端 24 / 48 以降低首屏数据量与渲染量） */
export const ALBUM_PAGE_SIZE = 24
export const PHOTO_PAGE_SIZE = 48
/** 受控并发队列：同一时刻最多 4 个读请求（含相册缓存回填 / 并行刷新） */
const READ_CONCURRENCY = 4
export const readQueue = createRequestQueue({ concurrency: READ_CONCURRENCY })

export const state = reactive({
  booted: false,
  user: null,
  family: null,
  role: 'member',
  albums: [],
  albumsLoaded: false,
  albumsLoading: false,
  albumsLoadingMore: false,
  albumsPagination: null,
  albumsError: null,
  albumsMoreError: null,
  allPhotos: [],
  allPhotosLoaded: false,
  allPhotosLoading: false,
  allPhotosLoadingMore: false,
  allPhotosPagination: null,
  allPhotosError: null,
  allPhotosMoreError: null,
  albumDetails: {},
  albumPhotos: {},
  familyData: {},
  familyDataMeta: {},
  dataLoaded: false,
  trash: { albums: [], items: [], pagination: null, loaded: false, loading: false },
  albumRevision: 0,
  workspaceEpoch: 0, // resetWorkspace 自增；AppShell 以此为 key 重挂载页面，清预览/搜索/选择等本地状态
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
    if (isAbortError(error)) {
      // 主动取消（刷新 / 切换家庭 / 退出登录）不是失败，不触发会话丢失也不弹错误
      return { ok: false, aborted: true, error: { ok: false, status: 0, reason: 'aborted', message: '' } }
    }
    const err = normalizeError(error)
    if (isSessionError(err.status, error)) {
      handleSessionLost()
    }
    return { ok: false, error: err }
  }
}

/* --------------------------------------------------------------------------
   R51.1 并发与过期响应控制
   --------------------------------------------------------------------------
   - workspaceGeneration：切换家庭 / 退出登录 / 切换账号时自增；所有读请求返回后先比对代际，
     不一致直接丢弃，不写入 state，避免旧家庭或旧账号的数据覆盖新数据；
   - listTokens：同一列表（相册 / 全部照片）各自的请求序号，后发起的刷新使先发起的响应作废，
     防止慢响应回写旧列表造成“刷新后回退”；
   - controllers：每次列表刷新创建 AbortController，新刷新 / 切换 / 退出时中止上一轮请求，
     同时作为受控并发队列的取消信号。
   -------------------------------------------------------------------------- */

let workspaceGeneration = 0
let albumsToken = 0
let photosToken = 0
let trashToken = 0
let albumsController = null
let photosController = null
/** 相册详情照片列表：按 (albumId|sort) 维度保存进行中的请求控制器与请求序号 */
const albumPhotoControllers = new Map()
const albumPhotoTokens = new Map()

function abortAlbums() {
  if (albumsController) {
    try { albumsController.abort() } catch { /* ignore */ }
    albumsController = null
  }
  albumsToken += 1
}

function abortPhotos() {
  if (photosController) {
    try { photosController.abort() } catch { /* ignore */ }
    photosController = null
  }
  photosToken += 1
}

function abortAlbumPhotoRequests() {
  for (const controller of albumPhotoControllers.values()) {
    try { controller.abort() } catch { /* ignore */ }
  }
  albumPhotoControllers.clear()
  albumPhotoTokens.clear()
}

function readAlbumList({ page, pageSize, signal }) {
  return readQueue.run(() => albumsApi.listAlbums({ page, pageSize }, { signal }), { signal })
}

function readPhotoList({ page, pageSize, sort, signal }) {
  return readQueue.run(() => albumsApi.listFamilyPhotos({ page, pageSize, sort }, { signal }), { signal })
}

function readAlbumPhotos(key, albumId, { sort, page, pageSize }) {
  const previous = albumPhotoControllers.get(key)
  if (previous) {
    try { previous.abort() } catch { /* ignore */ }
  }
  const controller = new AbortController()
  albumPhotoControllers.set(key, controller)
  return readQueue
    .run(
      () => albumsApi.listAlbumPhotos(albumId, { sort, page, pageSize }, { signal: controller.signal }),
      { signal: controller.signal }
    )
    .finally(() => {
      if (albumPhotoControllers.get(key) === controller) albumPhotoControllers.delete(key)
    })
}

const albumKeyOf = (album) => Number(album?.id)
const photoKeyOf = (photo) => Number(photo?.mediaId ?? photo?.id)
const albumPhotoItemKeyOf = (item) => Number(item?.id)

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
  // M04：不把 activeUploads 清零——在途 runUpload 的 finally 还会递减，清零会变负数并突破并发上限。
  // 计数只由 pumpUploads 的启动/finally 配对维护；取消仅靠代际作废迟到结果。
  touchedUploadAlbums.clear()
  if (!silent) toast(t('upload.finish'))
}

/** 清空所有已加载家庭数据（退出登录 / 切换家庭 / 会话失效 / 切换账号） */
export function resetWorkspace() {
  // 代际自增 + 中止在途请求 + 清空队列：旧家庭 / 旧账号的迟到响应一律作废
  workspaceGeneration += 1
  state.workspaceEpoch += 1
  abortAlbums()
  abortPhotos()
  abortAlbumPhotoRequests()
  trashToken += 1
  readQueue.clear()
  cancelUploads()
  state.user = null
  state.family = null
  state.role = 'member'
  state.albums = []
  state.albumsLoaded = false
  state.albumsLoading = false
  state.albumsLoadingMore = false
  state.albumsPagination = null
  state.albumsError = null
  state.albumsMoreError = null
  state.allPhotos = []
  state.allPhotosLoaded = false
  state.allPhotosLoading = false
  state.allPhotosLoadingMore = false
  state.allPhotosPagination = null
  state.allPhotosError = null
  state.allPhotosMoreError = null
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
  await Promise.all([refreshAlbums(), refreshAllPhotos()])
}

/** 移动端下拉刷新：按当前家庭重新拉取家庭信息、家庭档案、相册、照片与回收站 */
export async function refreshWorkspace() {
  await Promise.all([refreshFamily(), loadFamilyData()])
  await Promise.all([refreshAlbums(), refreshAllPhotos(), loadTrash()])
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

/**
 * 相册列表（真实分页）
 * - refreshAlbums()：从第 1 页重新加载（刷新替换）；旧的同列表请求被中止并作废；
 * - refreshAlbums({ append: true }) / loadMoreAlbums()：按分页元数据加载下一页并去重追加；
 * - 失败时保留已有数据并记录 albumsError（首屏）/ albumsMoreError（加载更多），可调用 retryAlbums / loadMoreAlbums 重试；
 * - 同一时刻只允许一个在途请求（防止重复请求 / 重复展示），迟到响应按代际与序号丢弃。
 */
export async function refreshAlbums({ append = false } = {}) {
  if (append) {
    if (state.albumsLoading || state.albumsLoadingMore) return { ok: false, skipped: true, reason: 'in-flight' }
    if (!state.albumsPagination?.hasMore) return { ok: true, done: true }
  }
  const page = append ? nextPageOf(state.albumsPagination) : 1
  const generation = workspaceGeneration
  abortAlbums()
  const token = albumsToken
  const controller = new AbortController()
  albumsController = controller
  if (append) {
    state.albumsLoadingMore = true
    state.albumsMoreError = null
  } else {
    state.albumsLoading = true
    state.albumsLoadingMore = false
    state.albumsError = null
    state.albumsMoreError = null
  }
  let r
  try {
    r = await call(readAlbumList({ page, pageSize: ALBUM_PAGE_SIZE, signal: controller.signal }))
  } catch (error) {
    r = { ok: false, error: normalizeError(error) }
  }
  if (generation !== workspaceGeneration || token !== albumsToken) return { ok: false, stale: true }
  if (albumsController === controller) albumsController = null
  if (append) state.albumsLoadingMore = false
  else state.albumsLoading = false
  if (r.aborted) return { ok: false, aborted: true }
  if (!r.ok) {
    if (append) state.albumsMoreError = r.error
    else state.albumsError = r.error
    return r
  }
  const incoming = Array.isArray(r.body?.data) ? r.body.data : []
  state.albums = append
    ? mergeUniqueByKey(state.albums, incoming, albumKeyOf)
    : dedupeByKey(incoming, albumKeyOf)
  state.albumsPagination = normalizePagination(r.body?.pagination, {
    page,
    pageSize: ALBUM_PAGE_SIZE,
    received: incoming.length
  })
  state.albumsLoaded = true
  return { ok: true, page, received: incoming.length, pagination: state.albumsPagination }
}

export function loadMoreAlbums() {
  return refreshAlbums({ append: true })
}

export function retryAlbums() {
  return refreshAlbums()
}

/**
 * 家庭全部照片（统一分页接口 GET /api/albums/photos）
 * - 同一媒体跨多个相册只出现一次（服务端按 media_id 去重，并保留 albums[] 关联）；
 * - 不再按相册逐个请求，也不再限制每个相册仅前 100 张；
 * - 分页 / 去重 / 失败重试 / 过期响应控制与相册列表一致。
 */
export async function refreshAllPhotos({ append = false } = {}) {
  if (append) {
    if (state.allPhotosLoading || state.allPhotosLoadingMore) return { ok: false, skipped: true, reason: 'in-flight' }
    if (!state.allPhotosPagination?.hasMore) return { ok: true, done: true }
  }
  const page = append ? nextPageOf(state.allPhotosPagination) : 1
  const generation = workspaceGeneration
  abortPhotos()
  const token = photosToken
  const controller = new AbortController()
  photosController = controller
  if (append) {
    state.allPhotosLoadingMore = true
    state.allPhotosMoreError = null
  } else {
    state.allPhotosLoading = true
    state.allPhotosLoadingMore = false
    state.allPhotosError = null
    state.allPhotosMoreError = null
  }
  let r
  try {
    r = await call(readPhotoList({ page, pageSize: PHOTO_PAGE_SIZE, sort: 'added_desc', signal: controller.signal }))
  } catch (error) {
    r = { ok: false, error: normalizeError(error) }
  }
  if (generation !== workspaceGeneration || token !== photosToken) return { ok: false, stale: true }
  if (photosController === controller) photosController = null
  if (append) state.allPhotosLoadingMore = false
  else state.allPhotosLoading = false
  if (r.aborted) return { ok: false, aborted: true }
  if (!r.ok) {
    if (append) state.allPhotosMoreError = r.error
    else state.allPhotosError = r.error
    return r
  }
  const incoming = Array.isArray(r.body?.data) ? r.body.data : []
  state.allPhotos = append
    ? mergeUniqueByKey(state.allPhotos, incoming, photoKeyOf)
    : dedupeByKey(incoming, photoKeyOf)
  state.allPhotosPagination = normalizePagination(r.body?.pagination, {
    page,
    pageSize: PHOTO_PAGE_SIZE,
    received: incoming.length
  })
  state.allPhotosLoaded = true
  return { ok: true, page, received: incoming.length, pagination: state.allPhotosPagination }
}

export function loadMorePhotos() {
  return refreshAllPhotos({ append: true })
}

export function retryPhotos() {
  return refreshAllPhotos()
}

export async function loadTrash() {
  const generation = workspaceGeneration
  const token = ++trashToken
  state.trash.loading = true
  const r = await call(albumsApi.getAlbumTrash({ page: 1, pageSize: 100 }))
  if (generation !== workspaceGeneration || token !== trashToken) return { ok: false, stale: true }
  state.trash.loading = false
  if (r.aborted) return r
  if (!r.ok) return r
  const data = r.body?.data || {}
  state.trash.albums = Array.isArray(data.albums) ? data.albums : []
  state.trash.items = Array.isArray(data.items) ? data.items : []
  state.trash.pagination = r.body?.pagination || null
  state.trash.loaded = true
  return { ok: true }
}

export async function loadAlbum(albumId) {
  const generation = workspaceGeneration
  const r = await call(readQueue.run(() => albumsApi.getAlbum(albumId)))
  if (generation !== workspaceGeneration) return { ok: false, stale: true }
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
    state.albumPhotos[key] = {
      items: [],
      pagination: null,
      loading: true,
      loadingMore: false,
      loaded: false,
      error: null,
      moreError: null
    }
    // 重新读取以拿到响应式代理：直接持有原始对象会让后续 loading/items 写入无法触发视图更新
    entry = state.albumPhotos[key]
  } else if (!append) {
    // 已有数据时刷新：保留当前列表直到新数据返回，避免刷新瞬间出现空白闪烁
    entry.loading = true
    entry.loadingMore = false
    entry.error = null
    entry.moreError = null
  } else {
    entry.loadingMore = true
    entry.moreError = null
  }
  const generation = workspaceGeneration
  const token = (albumPhotoTokens.get(key) || 0) + 1
  albumPhotoTokens.set(key, token)
  const r = await call(readAlbumPhotos(key, albumId, { sort, page, pageSize }))
  if (generation !== workspaceGeneration || token !== albumPhotoTokens.get(key)) return { ok: false, stale: true }
  entry.loading = false
  entry.loadingMore = false
  if (r.aborted) return r
  if (!r.ok) {
    // 失败保留已有列表，并显式暴露错误（首屏 error / 加载更多 moreError）供页面重试
    if (append) entry.moreError = r.error
    else entry.error = r.error
    return r
  }
  const incoming = Array.isArray(r.body?.data) ? r.body.data : []
  entry.items = append
    ? mergeUniqueByKey(entry.items, incoming, albumPhotoItemKeyOf)
    : dedupeByKey(incoming, albumPhotoItemKeyOf)
  entry.pagination = normalizePagination(r.body?.pagination, { page, pageSize, received: incoming.length })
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
  // 同一媒体可能同时属于其它相册：仅移除当前相册关联，仍有其它关联时保留该照片
  dropAlbumAssociation(albumId)
  await loadTrash()
  return { ok: true }
}

/** 从全部照片视图移除某个相册的关联（支持同一媒体关联多个相册） */
function dropAlbumAssociation(albumId) {
  const id = Number(albumId)
  const next = []
  for (const photo of state.allPhotos) {
    if (!Array.isArray(photo.albums) || !photo.albums.length) {
      if (Number(photo.albumId) !== id) next.push(photo)
      continue
    }
    const remaining = photo.albums.filter((link) => Number(link.albumId) !== id)
    if (remaining.length === photo.albums.length) {
      next.push(photo)
    } else if (remaining.length) {
      next.push({
        ...photo,
        albums: remaining,
        albumCount: remaining.length,
        albumId: remaining[0].albumId,
        albumName: remaining[0].albumName
      })
    }
  }
  state.allPhotos = next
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
  // 同一媒体可能同时属于其它相册：仅移除当前相册关联，无其它关联时从全部照片视图中移除
  const targetItemId = Number(itemId)
  const targetAlbumId = Number(albumId)
  const nextPhotos = []
  for (const photo of state.allPhotos) {
    const links = Array.isArray(photo.albums) && photo.albums.length ? photo.albums : null
    if (!links) {
      if (!(Number(photo.albumId) === targetAlbumId && Number(photo.id) === targetItemId)) nextPhotos.push(photo)
      continue
    }
    const hit = links.some((link) => Number(link.itemId) === targetItemId)
      || (Number(photo.albumId) === targetAlbumId && Number(photo.id) === targetItemId)
    if (!hit) {
      nextPhotos.push(photo)
      continue
    }
    const remaining = links.filter((link) => Number(link.itemId) !== targetItemId)
    if (!remaining.length) continue
    nextPhotos.push({
      ...photo,
      albums: remaining,
      albumCount: remaining.length,
      albumId: remaining[0].albumId,
      albumName: remaining[0].albumName,
      id: remaining[0].itemId ?? photo.id
    })
  }
  state.allPhotos = nextPhotos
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

/** 当前上传绑定（M05-3）：用户+家庭+工作区代际+上传任务代际 */
function currentUploadBinding() {
  return createUploadBinding({
    userId: state.user?.id ?? null,
    familyId: state.family?.id ?? null,
    workspaceGeneration,
    uploadGeneration
  })
}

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

/** 内容哈希：SHA-256。不可用（非安全上下文/旧浏览器）返回 null，判重不凭元数据拦截。 */
async function contentHashOf(file) {
  try {
    if (!globalThis.crypto?.subtle || !file?.arrayBuffer) return null
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}

export async function enqueueUploads(fileList, albumId) {
  // M04/M05 隔离：入队开始即绑定用户+家庭+工作区代际+上传任务代际；异步哈希期间
  // 切家庭/退出/会话失效，迟到文件一律丢弃，绝不把旧家庭选择的文件上传进新家庭。
  const binding = currentUploadBinding()
  const familyId = binding.familyId
  const stale = () => !isBindingCurrent(binding, currentUploadBinding())
  const targetId = Number(albumId || state.uploadTargetAlbumId)
  if (!targetId) {
    toast.error(t('upload.needTarget'))
    return { ok: false, reason: 'no-target' }
  }
  state.uploadTargetAlbumId = targetId
  const files = Array.from(fileList || [])
  if (!files.length) return { ok: true, added: 0 }
  let added = 0
  let skippedDuplicates = 0
  let retriedLinks = 0
  for (const file of files) {
    // M05-1：格式/空文件/大小校验在读取完整文件计算 SHA-256 之前完成
    const prepared = await prepareUploadCandidate(file, { hashFile: contentHashOf, maxBytes: MAX_UPLOAD_BYTES })
    if (stale()) return { ok: false, reason: 'workspace-changed', added, skippedDuplicates, retriedLinks }
    if (!prepared.validation.ok) {
      const name = file.name || 'image'
      const key = prepared.validation.reason === 'empty' ? 'upload.emptyFile'
        : prepared.validation.reason === 'not-image' ? 'upload.notImage' : 'upload.tooLarge'
      state.uploads.push({
        id: ++uploadSeq, file, name, size: file.size || 0, type: file.type || '',
        previewUrl: null, albumId: targetId, familyId, binding,
        status: 'failed', progress: 0, mediaId: null, contentHash: null, itemId: null,
        error: t(key, { name }), errorStage: 'validate', retryable: false, notified: false
      })
      continue
    }
    const contentHash = prepared.contentHash
    const verdict = classifyUploadCandidate(state.uploads, { file, contentHash }, targetId)
    // P1-01：linkFailed 再次选同一文件 → 复用已有 mediaId 只重试关联，绝不重复上传。
    // M05-3：重试条目绑定必须仍为当前绑定，否则终止旧条目并按新文件入队。
    if ((verdict.action === 'retry-link' || verdict.action === 'retry-upload')
      && verdict.entry.binding && !isBindingCurrent(verdict.entry.binding, binding)) {
      terminateUploadEntry(verdict.entry, 'family-mismatch')
    } else if (verdict.action === 'retry-link' || verdict.action === 'retry-upload') {
      const entry = verdict.entry
      entry.binding = binding
      entry.status = 'queued'
      entry.error = null
      entry.errorStage = null
      entry.retryable = true
      entry.notified = false
      entry.progress = entry.mediaId ? 100 : 0
      retriedLinks += 1
      toast(t(verdict.action === 'retry-link' ? 'upload.duplicateRetryLink' : 'upload.duplicateRetryUpload', { name: entry.name }))
      continue
    }
    if (verdict.action === 'skip-active-duplicate' || verdict.action === 'skip-done-duplicate') {
      skippedDuplicates += 1
      toast(t(verdict.action === 'skip-done-duplicate' ? 'upload.duplicateDone' : 'upload.duplicateActive', { name: file.name || 'image' }))
      continue
    }
    if (verdict.action === 'enqueue-similar-metadata') {
      toast(t('upload.similarMetadataKept', { name: file.name || 'image' }))
    } else if (verdict.action === 'enqueue-unverified-metadata') {
      toast(t('upload.unverifiedMetadataKept', { name: file.name || 'image' }))
    }
    const reuseMediaId = verdict.action === 'enqueue-reuse-media' ? verdict.mediaId : null
    if (reuseMediaId) toast(t('upload.duplicateReuseMedia', { name: file.name || 'image' }))
    state.uploads.push({
      id: ++uploadSeq,
      file,
      name: file.name || 'image',
      size: file.size || 0,
      type: file.type || '',
      previewUrl: URL.createObjectURL(file),
      albumId: targetId,
      familyId,
      binding,
      status: 'queued',
      progress: reuseMediaId ? 100 : 0,
      mediaId: reuseMediaId,
      contentHash,
      itemId: null,
      error: null,
      errorStage: null,
      retryable: true,
      notified: false
    })
    added += 1
  }
  if (stale()) return { ok: false, reason: 'workspace-changed', added, skippedDuplicates, retriedLinks }
  pumpUploads()
  return { ok: true, added, skippedDuplicates, retriedLinks }
}

function pumpUploads() {
  while (activeUploads < UPLOAD_CONCURRENCY) {
    const next = nextQueuedUpload(state.uploads, currentUploadBinding())
    if (!next) break
    activeUploads += 1
    runUpload(next)
      .catch(() => {})
      .finally(() => {
        activeUploads = Math.max(0, activeUploads - 1)
        pumpUploads()
        if (activeUploads === 0) settleUploads()
      })
  }
}

async function runUpload(entry) {
  const gen = uploadGeneration
  // M05-2/3：绑定（用户/家庭/工作区/任务代际）不一致进入明确终止状态，不上传不关联、不再被 pump 调度
  if (entry.binding && !isBindingCurrent(entry.binding, currentUploadBinding())) {
    terminateUploadEntry(entry, 'family-mismatch')
    return
  }
  if (entry.familyId != null && Number(entry.familyId) !== Number(state.family?.id ?? NaN)) {
    terminateUploadEntry(entry, 'family-mismatch')
    return
  }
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
      expectedFamilyId: entry.familyId ?? state.family?.id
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
    // 刷新同样经 readQueue 受控并发（最多 4 个在途），不再串行等待每个相册
    await Promise.all([
      refreshAlbums(),
      refreshAllPhotos(),
      ...albumIds.map(async (id) => {
        await loadAlbum(id)
        // 相册详情页的照片列表按 (albumId, sort) 缓存：清空后立即回填，避免上传完成后面板仍为空
        await reloadAlbumPhotoCache(id)
      })
    ])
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
  // M05-3：重试绑定校验——旧用户/家庭/工作区条目终止，不带入新工作区
  if (entry.binding && !isBindingCurrent(entry.binding, currentUploadBinding())) {
    terminateUploadEntry(entry, 'family-mismatch')
    return
  }
  entry.binding = currentUploadBinding()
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
      if (entry.binding && !isBindingCurrent(entry.binding, currentUploadBinding())) {
        terminateUploadEntry(entry, 'family-mismatch')
        continue
      }
      entry.binding = currentUploadBinding()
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
  if (entry.status === 'queued') pumpUploads() // 取消排队项后立即补位，不等在途完成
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
  loadMoreAlbums,
  loadMorePhotos,
  retryAlbums,
  retryPhotos,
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
