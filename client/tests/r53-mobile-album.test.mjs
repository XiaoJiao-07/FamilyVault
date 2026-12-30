import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { onThisDayPhotos, openViewerSnapshot, classifyUploadCandidate, groupPhotosByMonth } from '../prototype/lib/albumView.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'prototype')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('M03-05 往年今日只取真实同月日旧照片并去重排序', () => {
  const today = new Date(2026, 11, 30)
  const photos = [
    { id: 1, mediaId: 11, capturedAt: '2025-12-30T10:00:00' },
    { id: 2, mediaId: 11, capturedAt: '2025-12-30T11:00:00' },
    { id: 3, mediaId: 13, capturedAt: '2024-12-30T10:00:00' },
    { id: 4, mediaId: 14, capturedAt: '2026-12-30T10:00:00' },
    { id: 5, mediaId: 15, capturedAt: '2025-12-29T10:00:00' },
    { id: 6, mediaId: 16 }
  ]
  const out = onThisDayPhotos(photos, today)
  assert.deepEqual(out.map((e) => [e.photo.id, e.yearsAgo]), [[1, 1], [3, 2]])
  assert.deepEqual(onThisDayPhotos([], today), [])
})

test('M03-08 手机预览快照关闭后列表状态可恢复', () => {
  const visible = [{ id: 1 }, { id: 2 }, { id: 3 }]
  const snap = openViewerSnapshot(visible, visible[2])
  assert.equal(snap.index, 2)
  visible.splice(0, 1) // 预览期间列表变化不影响快照序号
  assert.deepEqual(snap.items.map((p) => p.id), [1, 2, 3])
})

test('M03-09 手机上传重复提交防护与 linkFailed 复用', () => {
  const file = { name: 'IMG_1.jpg', size: 20, lastModified: 7 }
  const queue = [{ albumId: 3, name: file.name, size: 20, file, status: 'linkFailed', mediaId: 42, contentHash: 'x' }]
  assert.equal(classifyUploadCandidate(queue, { file, contentHash: 'x' }, 3).action, 'retry-link')
  queue[0].status = 'uploading'
  assert.equal(classifyUploadCandidate(queue, { file, contentHash: 'x' }, 3).action, 'skip-active-duplicate')
})

test('M03-06/07 手机相册分组与详情口径一致', () => {
  const groups = groupPhotosByMonth([
    { id: 2, capturedAt: '2026-12-01T00:00:00' },
    { id: 1, capturedAt: '2026-11-01T00:00:00' }
  ])
  assert.deepEqual(groups.map((g) => g.key), ['2026-12', '2026-11'])
})

test('M03 组件移动布局契约：390/430 断点、安全区、触控目标', () => {
  const home = read('pages/HomePage.vue')
  const albums = read('pages/AlbumsPage.vue')
  const detail = read('pages/AlbumDetailPage.vue')
  const viewer = read('components/PhotoViewer.vue')
  const upload = read('components/UploadPanel.vue')
  assert.match(home, /onThisDayPhotos/)
  assert.match(home, /max-width: 767px/)
  assert.match(albums, /albums-search \{ order: 3; flex: 1 1 100%/)
  assert.match(detail, /contrib__list \{ flex-wrap: nowrap; overflow-x: auto/)
  assert.match(detail, /safe-area-inset-bottom/)
  assert.match(viewer, /viewer-nav \{ width: 44px; height: 44px/)
  assert.match(upload, /safe-area-inset-bottom/)
  // 平板过渡
  assert.match(albums, /min-width: 768px\) and \(max-width: 1023px/)
  assert.match(home, /min-width: 768px\) and \(max-width: 1023px/)
})
