// R52 电脑端相册视图纯函数：时间分组 / 已加载数据筛选 / 上传防重复。
// 只处理前端已加载的真实数据，不造数据、不替代服务端分页与家庭隔离。

export function photoStamp(photo) {
  return photo?.capturedAt || photo?.addedAt || null
}

export function groupPhotosByMonth(photos) {
  const groups = []
  const byKey = new Map()
  for (const photo of photos || []) {
    const stamp = photoStamp(photo)
    const date = stamp ? new Date(stamp) : null
    const key = date && !Number.isNaN(date.getTime())
      ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
      : 'unknown'
    if (!byKey.has(key)) {
      const group = { key, stamp: key === 'unknown' ? null : stamp, items: [] }
      byKey.set(key, group)
      groups.push(group)
    }
    byKey.get(key).items.push(photo)
  }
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

/** 同一目标相册内，名称+大小+修改时间相同且仍在队列中的文件视为重复提交。 */
export function isDuplicateUpload(queue, file, albumId) {
  return (queue || []).some((e) =>
    Number(e.albumId) === Number(albumId) &&
    e.name === (file?.name || 'image') &&
    Number(e.size) === Number(file?.size || 0) &&
    Number(e.file?.lastModified || 0) === Number(file?.lastModified || 0) &&
    ['queued', 'uploading', 'linking'].includes(e.status))
}
