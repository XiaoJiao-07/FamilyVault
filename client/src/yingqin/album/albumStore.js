/**
 * M06 正式共享相册状态层（client/src 内，开关保护）。
 * 身份唯一来源：正式 storage（currentUser / getActiveFamilyId / sessionEpoch）
 * + familyAPI.get() 的 role；不复制 prototype 认证/工作区状态管理。
 * 切家庭/退出/会话失效：onSessionInvalidated + 每次操作前 syncIdentity 双保险清空；
 * 旧异步请求以代际（generation）+ 列表序号判定，迟到结果不得写入新工作区/新相册。
 *
 * 响应形态（M06 补修 P1-01）：api.js 响应拦截器已返回 response.data，
 * 即 albumsApi 各方法 resolve 的就是后端 body 本身：
 *   列表  { success, data: [...], familyId, pagination: { page, pageSize, total } }
 *   详情/创建/修改/封面 { success, data: {...} }
 *   回收站 { success, data: { albums, items }, pagination: { ..., albumTotal, itemTotal } }
 *   上传图片 { success, data: { id, url, ... } }
 * 因此这里只读 body.data / body.pagination，绝不再多剥一层 .data。
 * familyAPI.get() 是例外：它在 api.js 内已包装为 { success, family, role }。
 */
import { reactive } from 'vue'
import storageImpl from '../../utils/storage.js'
import { albumsApi as albumsApiImpl } from '../../services/albums.js'
import { apiRequest as apiRequestImpl, familyAPI as familyAPIImpl } from '../../utils/api.js'
import { classifyUploadCandidate } from './albumView.js'
import {
  prepareUploadCandidate, createUploadBinding, isBindingCurrent,
  terminateUploadEntry, nextQueuedUpload
} from './uploadQueue.js'

/* 依赖缝：生产恒为正式实现；测试注入与真实后端同形态的替身做状态层异步测试。 */
const deps = {
  storage: storageImpl, albumsApi: albumsApiImpl,
  apiRequest: apiRequestImpl, familyAPI: familyAPIImpl
}
export function __setAlbumStoreDepsForTest(partial = {}) {
  Object.assign(deps, partial)
  if (partial.storage) subscribeSessionInvalidated()
}

export const albumState = reactive({
  identity: null, // { userId, familyId, role, epoch }
  albums: [], albumsTotal: 0, albumsPage: 0,
  allPhotos: [], allPhotosTotal: 0, allPhotosPage: 0,
  detail: null, detailPhotos: [], detailTotal: 0, detailPage: 0,
  trash: { albums: [], items: [] },
  uploads: [],
  loading: false, error: '',
  // 分页（加载更多）失败单独记录：保留已加载列表，页面据此给重试入口（P2-02）
  pageErrors: { albums: '', allPhotos: '', detail: '' }
})

let generation = 0
let uploadGeneration = 0
let activeUploads = 0
const CONCURRENCY = 3
let entrySeq = 0
/* 各列表请求序号：快速切换相册/重复加载时，旧请求迟到返回一律丢弃（P2-02） */
const listSeq = { albums: 0, allPhotos: 0, detail: 0, trash: 0 }

export function currentIdentity() {
  const user = deps.storage.currentUser()
  const familyId = deps.storage.getActiveFamilyId()
  if (!user || familyId == null) return null
  return {
    userId: user.id ?? user.userId ?? null,
    familyId: String(familyId),
    role: albumState.identity?.role || null,
    epoch: deps.storage.sessionEpoch
  }
}

function sameIdentity(a, b) {
  return Boolean(a && b && String(a.userId) === String(b.userId)
    && String(a.familyId) === String(b.familyId) && a.epoch === b.epoch)
}

export function resetAlbumState() {
  generation += 1
  uploadGeneration += 1
  listSeq.albums += 1; listSeq.allPhotos += 1; listSeq.detail += 1; listSeq.trash += 1
  albumState.identity = null
  albumState.albums = []; albumState.albumsTotal = 0; albumState.albumsPage = 0
  albumState.allPhotos = []; albumState.allPhotosTotal = 0; albumState.allPhotosPage = 0
  albumState.detail = null; albumState.detailPhotos = []; albumState.detailTotal = 0; albumState.detailPage = 0
  albumState.trash = { albums: [], items: [] }
  albumState.uploads = []
  albumState.loading = false; albumState.error = ''
  albumState.pageErrors = { albums: '', allPhotos: '', detail: '' }
}

/** 操作前同步身份：变化即清空并返回新身份；无身份返回 null（页面走正式登录守卫）。 */
export function syncIdentity() {
  const next = currentIdentity()
  if (!sameIdentity(albumState.identity, next)) {
    const role = next && albumState.identity && String(albumState.identity.familyId) === String(next.familyId)
      && String(albumState.identity.userId) === String(next.userId)
      ? albumState.identity.role : null
    resetAlbumState()
    albumState.identity = next ? { ...next, role } : null
  }
  return albumState.identity
}

function subscribeSessionInvalidated() {
  if (deps.storage && typeof deps.storage.onSessionInvalidated === 'function') {
    deps.storage.onSessionInvalidated(() => resetAlbumState())
  }
}
subscribeSessionInvalidated()

function guard() {
  const id = syncIdentity()
  if (!id) throw new Error('not-authenticated')
  if (deps.storage.isIsolationBlocked && deps.storage.isIsolationBlocked()) throw new Error('isolation-blocked')
  return { id, gen: generation }
}
function fresh(gen) { return gen === generation && sameIdentity(albumState.identity, currentIdentity()) }
function freshList(gen, kind, seq) { return fresh(gen) && listSeq[kind] === seq }

/* body 直读（见文件头）：success===false 的 200 响应也按失败处理，不静默当空列表 */
function assertBody(res) {
  const body = res && typeof res === 'object' ? res : {}
  if (body.success === false) {
    const err = new Error(body.message || body.reason || 'request-failed')
    err.reason = body.reason || null
    throw err
  }
  return body
}
function dataOf(res) { return assertBody(res).data ?? null }
function pageOf(res) {
  const body = assertBody(res)
  return {
    items: Array.isArray(body.data) ? body.data : [],
    total: body.pagination?.total
  }
}
const expectedFamily = (id) => Number(id.familyId)

export async function loadRole() {
  const { gen } = guard()
  const res = await deps.familyAPI.get()
  if (!fresh(gen)) return null
  if (res?.success) {
    if (res.family?.id != null && String(res.family.id) !== String(albumState.identity.familyId)) {
      resetAlbumState(); return syncIdentity()
    }
    albumState.identity = { ...albumState.identity, role: res.role || null }
  }
  return albumState.identity
}
export const isOwner = () => albumState.identity?.role === 'owner'

export async function loadAlbums(page = 1, pageSize = 48) {
  const { id, gen } = guard()
  const seq = ++listSeq.albums
  if (page === 1) { albumState.loading = true; albumState.error = '' }
  albumState.pageErrors.albums = ''
  try {
    const { items, total } = pageOf(await deps.albumsApi.listAlbums(
      { page, pageSize, expectedFamilyId: expectedFamily(id) }))
    if (!freshList(gen, 'albums', seq)) return null
    albumState.albums = page === 1 ? items : [...albumState.albums, ...items]
    albumState.albumsTotal = total ?? items.length
    albumState.albumsPage = page
    return items
  } catch (e) {
    if (freshList(gen, 'albums', seq)) {
      if (page === 1) albumState.error = e?.message || 'load-failed'
      else albumState.pageErrors.albums = e?.message || 'load-more-failed'
    }
    throw e
  } finally { if (freshList(gen, 'albums', seq) && page === 1) albumState.loading = false }
}

export async function loadAllPhotos(page = 1, pageSize = 48) {
  const { id, gen } = guard()
  const seq = ++listSeq.allPhotos
  albumState.pageErrors.allPhotos = ''
  try {
    const { items, total } = pageOf(await deps.albumsApi.listFamilyPhotos(
      { page, pageSize, sort: 'added_desc', expectedFamilyId: expectedFamily(id) }))
    if (!freshList(gen, 'allPhotos', seq)) return null
    albumState.allPhotos = page === 1 ? items : [...albumState.allPhotos, ...items]
    albumState.allPhotosTotal = total ?? items.length
    albumState.allPhotosPage = page
    return items
  } catch (e) {
    if (freshList(gen, 'allPhotos', seq) && page > 1) {
      albumState.pageErrors.allPhotos = e?.message || 'load-more-failed'
    }
    throw e
  }
}

export async function createAlbum(name, description) {
  const { id, gen } = guard()
  const created = dataOf(await deps.albumsApi.createAlbum(
    { name, description, expectedFamilyId: expectedFamily(id) }))
  if (!fresh(gen)) return null
  await loadAlbums(1)
  return created
}

export async function loadDetail(albumId, page = 1, pageSize = 48) {
  const { id, gen } = guard()
  const seq = ++listSeq.detail
  if (page === 1) {
    albumState.loading = true; albumState.error = ''
    // 快速切换相册：先清旧详情，绝不把上一相册内容顶在新相册页面上
    if (Number(albumState.detail?.id) !== Number(albumId)) {
      albumState.detail = null; albumState.detailPhotos = []
      albumState.detailTotal = 0; albumState.detailPage = 0
    }
  }
  albumState.pageErrors.detail = ''
  try {
    if (page === 1) {
      const detail = dataOf(await deps.albumsApi.getAlbum(albumId))
      if (!freshList(gen, 'detail', seq)) return null
      /* M09-A.2 F-02：返回相册 ID 与目标相册不一致时不写入 detail、不使用其版本 */
      if (!detail || Number(detail.id) !== Number(albumId)) {
        albumState.error = 'album-identity-mismatch'
        return null
      }
      albumState.detail = detail
    }
    const { items, total } = pageOf(await deps.albumsApi.listAlbumPhotos(albumId, {
      page, pageSize, sort: 'captured_desc', expectedFamilyId: expectedFamily(id)
    }))
    if (!freshList(gen, 'detail', seq)) return null
    albumState.detailPhotos = page === 1 ? items : [...albumState.detailPhotos, ...items]
    albumState.detailTotal = total ?? items.length
    albumState.detailPage = page
    return albumState.detail
  } catch (e) {
    if (freshList(gen, 'detail', seq)) {
      if (page === 1) albumState.error = e?.message || 'load-failed'
      else albumState.pageErrors.detail = e?.message || 'load-more-failed'
    }
    throw e
  } finally { if (freshList(gen, 'detail', seq) && page === 1) albumState.loading = false }
}

export async function updateAlbum(albumId, patch) {
  const { id, gen } = guard()
  const updated = dataOf(await deps.albumsApi.updateAlbum(albumId, {
    ...patch, baseVersion: albumState.detail?.version, expectedFamilyId: expectedFamily(id)
  }))
  if (!fresh(gen)) return null
  albumState.detail = updated || { ...albumState.detail, ...patch }
  return albumState.detail
}

export async function setCover(albumId, mediaId) {
  const { id, gen } = guard()
  const updated = dataOf(await deps.albumsApi.setAlbumCover(albumId, {
    mediaId, baseVersion: albumState.detail?.version, expectedFamilyId: expectedFamily(id)
  }))
  if (!fresh(gen)) return null
  if (updated) albumState.detail = updated
  return albumState.detail
}

/**
 * 批量移除：逐项执行、失败不中断其余项，返回 { removed, failed } 供页面反馈（P2-02）。
 * 身份中途变化立即停手并标 stale，绝不把旧家庭的批量操作继续打到新工作区。
 */
const validAlbumVersion = (v) => Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null

export async function removePhotos(albumId, items) {
  const { id, gen } = guard()
  const result = { removed: 0, failed: [], stale: false }
  const list = items || []
  if (!list.length) return result
  /* M09-A.1 版本安全：删除前必须持有服务端真实相册版本（正整数）。
   * 缺失/空值/非法时先重新获取，仍无效则整批不发删除请求；
   * 成功后只用响应 album.version，响应缺版本时重新获取，绝不自行 +1 推算；
   * 409 先确认冲突类型（reason=version-conflict），重取相册真实状态并验证
   * 目标照片仍属于当前相册后最多重试一次；连续冲突记失败不循环。 */
  const fetchVersion = async () => {
    const detail = dataOf(await deps.albumsApi.getAlbum(albumId))
    if (!fresh(gen)) return null
    /* M09-A.2 F-02：必须核对返回相册 ID 与目标一致，才写入 detail 并采信其版本 */
    if (!detail || Number(detail.id) !== Number(albumId)) return null
    albumState.detail = detail
    return validAlbumVersion(detail?.version)
  }
  let albumVersion = Number(albumState.detail?.id) === Number(albumId)
    ? validAlbumVersion(albumState.detail?.version) : null
  if (albumVersion == null) {
    try { albumVersion = await fetchVersion() } catch { albumVersion = null }
    if (!fresh(gen)) { result.stale = true; return result }
  }
  if (albumVersion == null) {
    for (const item of list) result.failed.push({ id: item.id, error: 'album-version-unavailable' })
    return result
  }
  const photoStillInAlbum = async (itemId) => {
    let page = 1
    for (;;) {
      if (!fresh(gen)) return false
      /* M09-A.2 F-01：冲突重取照片列表同样携带 expectedFamilyId（家庭作用域纵深一致） */
      const body = assertBody(await deps.albumsApi.listAlbumPhotos(albumId, {
        page, pageSize: 100, expectedFamilyId: expectedFamily(id)
      }))
      if (!fresh(gen)) return false
      const rows = Array.isArray(body.data) ? body.data : []
      if (rows.some((r) => Number(r.id) === Number(itemId))) return true
      const total = Number(body.pagination?.total)
      if (!rows.length || !Number.isFinite(total) || page * 100 >= total) return false
      page += 1
    }
  }
  for (const item of list) {
    if (!fresh(gen)) { result.stale = true; return result }
    let retried = false
    for (;;) {
      if (albumVersion == null) {
        result.failed.push({ id: item.id, error: 'album-version-unavailable' })
        break
      }
      try {
        const body = assertBody(await deps.albumsApi.removeAlbumPhoto(albumId, item.id, {
          baseVersion: albumVersion, expectedFamilyId: expectedFamily(id)
        }))
        if (!fresh(gen)) { result.stale = true; return result }
        result.removed += 1
        /* M09-A.2 F-02：仅当响应 album.id 与目标相册一致时才采信 album.version；
         * 缺失或身份不符一律重新 getAlbum 核实，重取仍不符则后续项停手，绝不用外部版本继续删除 */
        albumVersion = body.album && Number(body.album.id) === Number(albumId)
          ? validAlbumVersion(body.album.version) : null
        if (albumVersion == null) {
          try { albumVersion = await fetchVersion() } catch { albumVersion = null }
          if (!fresh(gen)) { result.stale = true; return result }
        }
        break
      } catch (e) {
        if (!fresh(gen)) { result.stale = true; return result }
        const reason = e?.response?.data?.reason ?? e?.reason
        const status = e?.response?.status ?? e?.status
        const isVersionConflict = status === 409 && reason === 'version-conflict'
        if (!retried && isVersionConflict) {
          retried = true
          try {
            albumVersion = await fetchVersion()
            if (!fresh(gen)) { result.stale = true; return result }
            if (albumVersion != null && await photoStillInAlbum(item.id)) continue
          } catch { /* 重取失败按冲突失败处理 */ }
          if (!fresh(gen)) { result.stale = true; return result }
        }
        result.failed.push({ id: item.id, error: e?.response?.data?.message || e?.message || 'remove-failed' })
        break
      }
    }
  }
  if (!fresh(gen)) { result.stale = true; return result }
  await loadDetail(albumId, 1)
  return result
}

export async function loadTrash(page = 1, pageSize = 100) {
  const { id, gen } = guard()
  const seq = ++listSeq.trash
  const data = dataOf(await deps.albumsApi.getAlbumTrash(
    { page, pageSize, expectedFamilyId: expectedFamily(id) })) || {}
  if (!freshList(gen, 'trash', seq)) return null
  albumState.trash = { albums: data.albums || [], items: data.items || [] }
  return albumState.trash
}
export async function restoreTrashAlbum(albumId) {
  const { id, gen } = guard()
  assertBody(await deps.albumsApi.restoreAlbum(albumId, { expectedFamilyId: expectedFamily(id) }))
  if (!fresh(gen)) return false
  await loadTrash()
  return true
}
export async function restoreTrashItem(albumId, itemId) {
  const { id, gen } = guard()
  assertBody(await deps.albumsApi.restoreAlbumPhoto(albumId, itemId, { expectedFamilyId: expectedFamily(id) }))
  if (!fresh(gen)) return false
  await loadTrash()
  return true
}

/* ---------------- 上传队列（对照 prototype M05 安全补修） ----------------
 * 绑定四要素：用户 + 家庭 + 工作区代际 + 上传任务代际，外加 sessionEpoch。
 * 入队开始即绑定，哈希后复验完整身份；上传前/关联前/关联后逐段验作用域；
 * 重试验原任务仍属当前工作区，失效旧任务终止、绝不无条件重绑进新家庭；
 * 会话失效（401/旧会话）清理状态，旧请求迟到结果不覆盖新工作区。
 * 注：/upload/image 服务端按 membership 解析家庭、不收 expectedFamilyId，
 * 故上传段靠前后作用域复验丢弃迟到结果；关联段带 expectedFamilyId 由服务端 409 兜底。
 */
function binding() {
  const id = currentIdentity()
  const b = createUploadBinding({
    userId: id?.userId ?? null,
    familyId: id ? Number(id.familyId) : null,
    workspaceGeneration: generation,
    uploadGeneration
  })
  b.epoch = id?.epoch ?? null
  return b
}

function entryScopeCurrent(entry) {
  if (!entry?.binding) return false
  const id = currentIdentity()
  if (!id) return false
  return isBindingCurrent(entry.binding, binding())
    && entry.binding.epoch === id.epoch
    && Number(entry.familyId) === Number(id.familyId)
    && String(entry.userId) === String(id.userId)
}

async function hashFile(file) {
  try {
    if (!globalThis.crypto?.subtle || !file?.arrayBuffer) return null
    const buf = await file.arrayBuffer()
    const digest = await crypto.subtle.digest('SHA-256', buf)
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}

export async function enqueueUploads(files, albumId) {
  const { id, gen } = guard()
  const startBinding = binding()
  const stale = () => gen !== generation
    || !sameIdentity(id, currentIdentity())
    || !isBindingCurrent(startBinding, binding())
  const result = { added: 0, skipped: 0, retried: 0, rejected: 0, notices: [] }
  for (const file of files || []) {
    const prepared = await prepareUploadCandidate(file, { hashFile })
    // 哈希后复验完整身份（用户/家庭/会话/代际）：切家庭/退出/会话失效，迟到文件一律丢弃
    if (stale()) { syncIdentity(); return { ...result, stale: true } }
    if (!prepared.validation.ok) {
      // 不合法文件进队列以失败态呈现原因（P2-02），不可重试，不读内容不上传
      result.rejected += 1
      result.notices.push({ name: file?.name || 'image', action: 'rejected', reason: prepared.validation.reason })
      albumState.uploads.push({
        id: ++entrySeq, file, name: file?.name || 'image', size: file?.size || 0,
        albumId: Number(albumId), familyId: Number(id.familyId), userId: id.userId,
        binding: { ...startBinding }, contentHash: null, mediaId: null,
        status: 'failed', progress: 0, error: prepared.validation.reason,
        errorStage: 'validate', retryable: false
      })
      continue
    }
    let cls = classifyUploadCandidate(albumState.uploads, prepared, albumId)
    if (cls.action === 'retry-link' || cls.action === 'retry-upload') {
      if (!entryScopeCurrent(cls.entry)) {
        // 旧工作区失败条目：终止它，按新文件重新入队，绝不重绑失效旧任务
        terminateUploadEntry(cls.entry, 'family-mismatch')
        cls = { action: 'enqueue', entry: null }
      } else {
        cls.entry.binding = { ...startBinding }
        cls.entry.status = 'queued'; cls.entry.error = null; cls.entry.errorStage = null
        cls.entry.retryable = true
        cls.entry.progress = cls.entry.mediaId ? 100 : 0
        result.retried += 1
        result.notices.push({ name: cls.entry.name, action: cls.action })
        continue
      }
    }
    if (cls.action === 'skip-active-duplicate' || cls.action === 'skip-done-duplicate') {
      result.skipped += 1
      result.notices.push({ name: file?.name || 'image', action: cls.action })
      continue
    }
    // 跨相册复用媒体仅限同用户同家庭同会话的条目，旧家庭 mediaId 绝不带入
    const reuseMediaId = cls.action === 'enqueue-reuse-media' && entryScopeCurrent(cls.entry)
      ? cls.mediaId : null
    if (cls.action === 'enqueue-similar-metadata' || cls.action === 'enqueue-unverified-metadata'
      || reuseMediaId) {
      result.notices.push({ name: file?.name || 'image', action: reuseMediaId ? 'enqueue-reuse-media' : cls.action })
    }
    albumState.uploads.push({
      id: ++entrySeq, file, name: file.name, size: file.size, albumId: Number(albumId),
      familyId: Number(id.familyId), userId: id.userId, binding: { ...startBinding },
      contentHash: prepared.contentHash,
      mediaId: reuseMediaId,
      status: 'queued', progress: reuseMediaId ? 100 : 0, error: null,
      errorStage: null, retryable: true
    })
    result.added += 1
  }
  if (stale()) { syncIdentity(); return { ...result, stale: true } }
  pump()
  return result
}

function pump() {
  while (activeUploads < CONCURRENCY) {
    const next = nextQueuedUpload(albumState.uploads, binding())
    if (!next) break
    // nextQueuedUpload 只比四要素；epoch/用户不一致的排队条目在此终止不调度
    if (!entryScopeCurrent(next)) { terminateUploadEntry(next, 'family-mismatch'); continue }
    activeUploads += 1
    runUpload(next).catch(() => {}).finally(() => {
      activeUploads = Math.max(0, activeUploads - 1); pump()
    })
  }
}

function isSessionError(e) {
  return e?.response?.status === 401 || e?.status === 401
    || e?.code === 'session-invalidated' || e?.isStaleSession === true
}

async function runUpload(entry) {
  const gen = uploadGeneration
  const inQueue = () => albumState.uploads.includes(entry)
  if (!entryScopeCurrent(entry)) {
    if (inQueue()) terminateUploadEntry(entry, 'family-mismatch')
    return
  }
  try {
    if (!entry.mediaId) {
      entry.status = 'uploading'; entry.progress = 0
      const form = new FormData(); form.append('image', entry.file, entry.name)
      const res = await deps.apiRequest.post('/upload/image', form, {
        headers: { 'Content-Type': undefined }, timeout: 180000,
        onUploadProgress: (e) => {
          if (gen === uploadGeneration && entryScopeCurrent(entry) && e?.total) {
            entry.progress = Math.min(99, Math.round(e.loaded / e.total * 100))
          }
        }
      })
      // 上传后、关联前复验作用域：期间切家庭/会话失效，迟到媒体不关联进任何相册
      if (gen !== uploadGeneration || !inQueue()) return
      if (!entryScopeCurrent(entry)) { terminateUploadEntry(entry, 'family-mismatch'); return }
      const data = dataOf(res)
      if (!data?.id) throw new Error('missing media id')
      entry.mediaId = data.id; entry.progress = 100
    }
    if (gen !== uploadGeneration || !inQueue()) return
    if (!entryScopeCurrent(entry)) { terminateUploadEntry(entry, 'family-mismatch'); return }
    entry.status = 'linking'
    assertBody(await deps.albumsApi.addAlbumPhoto(entry.albumId, {
      mediaId: entry.mediaId, expectedFamilyId: entry.familyId
    }))
    if (gen !== uploadGeneration || !inQueue()) return
    if (!entryScopeCurrent(entry)) { terminateUploadEntry(entry, 'family-mismatch'); return }
    entry.status = 'done'; entry.error = null; entry.errorStage = null
  } catch (e) {
    if (gen !== uploadGeneration || !inQueue()) return
    if (isSessionError(e)) {
      // 当前会话失效：清理全部家庭状态（含队列）；旧会话迟到 401 不动新工作区
      if (entryScopeCurrent(entry)) resetAlbumState()
      else terminateUploadEntry(entry, 'family-mismatch')
      return
    }
    if (!entryScopeCurrent(entry)) { terminateUploadEntry(entry, 'family-mismatch'); return }
    entry.status = entry.mediaId ? 'linkFailed' : 'failed'
    entry.errorStage = entry.mediaId ? 'link' : 'upload'
    entry.error = e?.response?.data?.message || e?.message || 'upload-failed'
    entry.retryable = true
  }
}

/**
 * 重试：先验原任务仍属当前工作区（在当前队列 + 完整绑定一致 + 可重试），
 * 失效旧任务终止并返回 false，绝不无条件重绑到新家庭/新账号。
 */
export function retryUpload(entry) {
  guard()
  if (!entry || !albumState.uploads.includes(entry)) return false
  if (entry.status === 'terminated' || entry.retryable === false || entry.errorStage === 'validate') return false
  if (!['failed', 'linkFailed'].includes(entry.status)) return false
  if (!entryScopeCurrent(entry)) { terminateUploadEntry(entry, 'family-mismatch'); return false }
  entry.binding = binding(); entry.status = 'queued'; entry.error = null; entry.errorStage = null
  entry.progress = entry.mediaId ? 100 : 0
  pump(); return true
}

export function retryAllFailedUploads() {
  guard()
  let count = 0
  for (const entry of [...albumState.uploads]) {
    if (['failed', 'linkFailed'].includes(entry.status) && retryUpload(entry)) count += 1
  }
  return count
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
