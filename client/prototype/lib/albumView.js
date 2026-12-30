// R52 相册视图纯函数：时间分组 / 已加载数据筛选 / 预览快照 / 上传判重。
// 只处理前端已加载的真实数据，不造数据、不替代服务端分页与家庭隔离。

export function photoStamp(photo, stampField = 'captured') {
  if (stampField === 'added') return photo?.addedAt || null
  return photo?.capturedAt || photo?.addedAt || null
}

function validTime(stamp) {
  if (!stamp) return null
  const time = new Date(stamp).getTime()
  return Number.isFinite(time) ? time : null
}

/**
 * 媒体身份（M05-4）：同一张照片文件本身。mediaId → media.id → media.filename，数值归一。
 * 只用于展示去重（往年今日/分组/全部照片），不代表它在某个相册中的条目。
 */
export function mediaIdentity(photo) {
  const mediaId = photo?.mediaId ?? photo?.media?.id
  if (mediaId != null && mediaId !== '') {
    const n = Number(mediaId)
    return `media:${Number.isFinite(n) ? n : mediaId}`
  }
  if (photo?.media?.filename) return `file:${photo.media.filename}`
  return null
}

/**
 * 相册条目身份（M05-4）：媒体在某个相册中的关联记录（albumId + itemId）。
 * 相册管理操作（移除/恢复/多选/封面关联）必须用条目身份：
 * 同一媒体在两个相册是两个条目，移除一个不得影响另一个；媒体去重不得吞掉条目操作。
 */
export function albumItemIdentity(photo) {
  const itemId = photo?.itemId ?? photo?.id
  if (itemId == null) return null
  const albumId = photo?.albumId
  return albumId == null ? `item:${itemId}` : `item:${albumId}:${itemId}`
}

export function photoIdentity(photo) {
  // 展示去重身份：媒体优先，都缺失才退回条目 id。往年今日/分组/预览共用。
  return mediaIdentity(photo) || (photo?.id != null ? `id:${photo.id}` : null)
}

/** 分组展平：预览顺序必须与页面分组展示顺序完全一致（M04）。 */
export function flattenPhotoGroups(groups) {
  return (groups || []).flatMap((g) => g.items || [])
}

/**
 * 时间分组规则（M02 补修 P2-02，明确写死）：
 * - 分组键：拍摄时间（缺失退回添加时间）所在自然月 YYYY-MM；stampField='added' 时只用添加时间。
 * - 组序：order='desc'（默认）月份从新到旧，'asc' 从旧到新；未知/无效时间组永远最后。
 * - 组内：按同一时间戳同向排序；时间相同按 id 升序稳定排序；未知组按 id 升序。
 * - 去重：同一 id（或无 id 时同一 mediaId）只保留首次出现，分页追加重叠不重复展示。
 * - 纯前端已加载集合的整理，不改变服务端分页顺序与家庭隔离。
 */
export function groupPhotosByMonth(photos, { stampField = 'captured', order = 'desc' } = {}) {
  const seen = new Set()
  const byKey = new Map()
  for (const photo of photos || []) {
    const identity = photoIdentity(photo)
    if (identity) {
      if (seen.has(identity)) continue
      seen.add(identity)
    }
    const stamp = photoStamp(photo, stampField)
    const time = validTime(stamp)
    const key = time == null
      ? 'unknown'
      : (() => { const d = new Date(time); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` })()
    if (!byKey.has(key)) byKey.set(key, { key, stamp: key === 'unknown' ? null : stamp, items: [] })
    byKey.get(key).items.push(photo)
  }
  const dir = order === 'asc' ? 1 : -1
  const groups = Array.from(byKey.values())
  for (const group of groups) {
    group.items.sort((a, b) => {
      const ta = validTime(photoStamp(a, stampField))
      const tb = validTime(photoStamp(b, stampField))
      if (ta != null && tb != null && ta !== tb) return (ta - tb) * dir
      return Number(a?.id ?? a?.mediaId ?? 0) - Number(b?.id ?? b?.mediaId ?? 0)
    })
    if (group.key !== 'unknown') group.stamp = photoStamp(group.items[0], stampField)
  }
  groups.sort((a, b) => {
    if (a.key === 'unknown') return 1
    if (b.key === 'unknown') return -1
    return (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) * dir
  })
  return groups
}

function norm(value) {
  return String(value || '').trim().toLowerCase()
}

export function filterAlbums(albums, query) {
  const q = norm(query)
  if (!q) return albums || []
  return (albums || []).filter((a) => norm(a.name).includes(q) || norm(a.description).includes(q))
}

export function filterPhotos(photos, query) {
  const q = norm(query)
  if (!q) return photos || []
  return (photos || []).filter((p) =>
    norm(p.albumName).includes(q) ||
    norm(p.media?.originalName).includes(q) ||
    norm(p.caption).includes(q))
}

/**
 * 预览快照（M02 补修 P2-01）：打开预览时冻结当前可见结果集，
 * 左右切换与序号只在该集合内；之后搜索/分页/相册变化不影响已打开的预览，
 * 关闭后列表仍是原来的查询状态。找不到目标返回 null，不猜索引。
 */
export function openViewerSnapshot(visiblePhotos, photo) {
  const items = Array.from(visiblePhotos || [])
  const identity = photoIdentity(photo)
  let index = items.indexOf(photo)
  if (index < 0 && identity) index = items.findIndex((p) => photoIdentity(p) === identity)
  if (index < 0) return null
  return { items, index }
}

export function clampViewerIndex(index, length) {
  if (!length) return 0
  return Math.min(Math.max(Number(index) || 0, 0), length - 1)
}

/* ------------------------------ 上传判重 ------------------------------ */

/** 元数据指纹：名称+大小+修改时间。相同只说明「长得像」，不等于内容相同。 */
export function fileMetaKey(file) {
  return `${file?.name || 'image'}|${Number(file?.size || 0)}|${Number(file?.lastModified || 0)}`
}

function entryMetaKey(entry) {
  return `${entry?.name || 'image'}|${Number(entry?.size || 0)}|${Number(entry?.file?.lastModified || 0)}`
}

const ACTIVE = ['queued', 'uploading', 'linking']

/**
 * 上传候选分类（M02 补修 P1-01）。内容身份以 SHA-256 contentHash 为准：
 * - retry-link：同相册同内容且 linkFailed 且已有 mediaId → 复用媒体、只重试关联，不重复上传。
 * - skip-active-duplicate：同相册同内容正在队列中 → 跳过并提示。
 * - skip-done-duplicate：同相册同内容已完成 → 跳过并提示已在相册。
 * - retry-upload：同相册同内容上传失败（无 mediaId）→ 重新排队原条目。
 * - enqueue-reuse-media：不同相册同内容且已有 mediaId → 新条目预置 mediaId，只关联不上传。
 * - enqueue-similar-metadata：元数据相同但内容哈希不同 → 是不同照片，正常入队并提示未误过滤。
 * - enqueue：无冲突正常入队。哈希不可用（null）时不凭元数据拦截，避免误过滤不同照片，
 *   仅当元数据相同且条目也无哈希时返回 enqueue-unverified-metadata 交由调用方提示。
 */
export function classifyUploadCandidate(queue, candidate, albumId) {
  const file = candidate?.file || candidate
  const hash = candidate?.contentHash || null
  // 已终止条目（家庭/工作区不匹配，M05-2）不参与判重：同文件在新家庭可正常入队
  const entries = (queue || []).filter((e) => e.status !== 'terminated')
  const sameAlbum = (e) => Number(e.albumId) === Number(albumId)
  if (hash) {
    const sameContent = entries.filter((e) => e.contentHash === hash)
    const inAlbum = sameContent.find(sameAlbum)
    if (inAlbum) {
      if (inAlbum.status === 'linkFailed' && inAlbum.mediaId) return { action: 'retry-link', entry: inAlbum }
      if (ACTIVE.includes(inAlbum.status)) return { action: 'skip-active-duplicate', entry: inAlbum }
      if (inAlbum.status === 'done') return { action: 'skip-done-duplicate', entry: inAlbum }
      if (inAlbum.status === 'failed' && !inAlbum.mediaId) return { action: 'retry-upload', entry: inAlbum }
      if (inAlbum.mediaId) return { action: 'retry-link', entry: inAlbum }
    }
    const reusable = sameContent.find((e) => e.mediaId)
    if (reusable) return { action: 'enqueue-reuse-media', entry: reusable, mediaId: reusable.mediaId }
    const metaTwin = entries.find((e) => sameAlbum(e) && entryMetaKey(e) === fileMetaKey(file))
    if (metaTwin) return { action: 'enqueue-similar-metadata', entry: metaTwin }
    return { action: 'enqueue', entry: null }
  }
  const metaTwin = entries.find((e) => sameAlbum(e) && entryMetaKey(e) === fileMetaKey(file) && ACTIVE.includes(e.status))
  if (metaTwin) return { action: 'enqueue-unverified-metadata', entry: metaTwin }
  return { action: 'enqueue', entry: null }
}

/** 兼容旧调用：仅元数据层面的「疑似重复」，不再作为拦截依据。 */
export function isDuplicateUpload(queue, file, albumId) {
  return (queue || []).some((e) =>
    Number(e.albumId) === Number(albumId) &&
    entryMetaKey(e) === fileMetaKey(file) &&
    ACTIVE.includes(e.status))
}

/**
 * 往年今日（M03 手机首页）：已加载真实照片中拍摄/添加月日与今天相同、年份更早的照片。
 * 按 yearsAgo 升序、同年按时间降序；同一 mediaId 去重；无匹配返回空数组（不造数据）。
 */
export function onThisDayPhotos(photos, today = new Date()) {
  const seen = new Set()
  const out = []
  for (const photo of photos || []) {
    const time = validTime(photoStamp(photo))
    if (time == null) continue
    const d = new Date(time)
    if (d.getMonth() !== today.getMonth() || d.getDate() !== today.getDate()) continue
    const yearsAgo = today.getFullYear() - d.getFullYear()
    if (yearsAgo < 1) continue
    const identity = photoIdentity(photo)
    if (identity) { if (seen.has(identity)) continue; seen.add(identity) }
    out.push({ photo, yearsAgo, time })
  }
  return out.sort((a, b) => a.yearsAgo - b.yearsAgo || b.time - a.time)
}
