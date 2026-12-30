import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groupPhotosByMonth, filterAlbums, filterPhotos, isDuplicateUpload } from '../prototype/lib/albumView.js'

test('R52-1 全部照片按拍摄/添加时间分组，未知时间单独一组', () => {
  const groups = groupPhotosByMonth([
    { id: 1, capturedAt: '2026-12-21T19:30:00' },
    { id: 2, addedAt: '2026-12-26T10:00:00' },
    { id: 3, capturedAt: '2026-11-02T10:00:00' },
    { id: 4 }
  ])
  assert.deepEqual(groups.map((g) => [g.key, g.items.length]),
    [['2026-12', 2], ['2026-11', 1], ['unknown', 1]])
})

test('R52-2 搜索只筛已加载相册/照片，空查询不筛', () => {
  const albums = [{ name: '团圆饭' }, { name: '老家', description: '春节' }]
  assert.equal(filterAlbums(albums, '').length, 2)
  assert.deepEqual(filterAlbums(albums, '春节').map((a) => a.name), ['老家'])
  const photos = [{ albumName: '团圆饭', media: { originalName: 'IMG_1.jpg' } }, { albumName: '老家' }]
  assert.equal(filterPhotos(photos, 'img_1').length, 1)
  assert.equal(filterPhotos(photos, '不存在').length, 0)
})

test('R52-3 上传防重复：同相册同文件在队列中拦截，完成后可再传', () => {
  const file = { name: 'a.jpg', size: 10, lastModified: 5 }
  const queue = [{ albumId: 1, name: 'a.jpg', size: 10, file, status: 'uploading' }]
  assert.equal(isDuplicateUpload(queue, file, 1), true)
  assert.equal(isDuplicateUpload(queue, file, 2), false)
  queue[0].status = 'done'
  assert.equal(isDuplicateUpload(queue, file, 1), false)
})

import { classifyUploadCandidate, openViewerSnapshot, clampViewerIndex } from '../prototype/lib/albumView.js'

test('M02补修 P1 linkFailed同内容重选只重试关联不重复上传', () => {
  const file = { name: 'a.jpg', size: 10, lastModified: 5 }
  const queue = [{ albumId: 1, name: 'a.jpg', size: 10, file, status: 'linkFailed', mediaId: 99, contentHash: 'h1' }]
  const v = classifyUploadCandidate(queue, { file, contentHash: 'h1' }, 1)
  assert.equal(v.action, 'retry-link')
  assert.equal(v.entry.mediaId, 99)
})

test('M02补修 P1 元数据相同内容不同不误过滤', () => {
  const file = { name: 'a.jpg', size: 10, lastModified: 5 }
  const queue = [{ albumId: 1, name: 'a.jpg', size: 10, file, status: 'uploading', contentHash: 'h1' }]
  assert.equal(classifyUploadCandidate(queue, { file, contentHash: 'h2' }, 1).action, 'enqueue-similar-metadata')
  assert.equal(classifyUploadCandidate(queue, { file, contentHash: 'h1' }, 1).action, 'skip-active-duplicate')
  assert.equal(classifyUploadCandidate(queue, { file, contentHash: null }, 1).action, 'enqueue-unverified-metadata')
})

test('M02补修 P1 已完成跳过/失败重传/跨相册复用媒体', () => {
  const file = { name: 'a.jpg', size: 10, lastModified: 5 }
  const done = [{ albumId: 1, name: 'a.jpg', size: 10, file, status: 'done', mediaId: 7, contentHash: 'h' }]
  assert.equal(classifyUploadCandidate(done, { file, contentHash: 'h' }, 1).action, 'skip-done-duplicate')
  const reuse = classifyUploadCandidate(done, { file, contentHash: 'h' }, 2)
  assert.equal(reuse.action, 'enqueue-reuse-media'); assert.equal(reuse.mediaId, 7)
  const failed = [{ albumId: 1, name: 'a.jpg', size: 10, file, status: 'failed', mediaId: null, contentHash: 'h' }]
  assert.equal(classifyUploadCandidate(failed, { file, contentHash: 'h' }, 1).action, 'retry-upload')
})

test('M02补修 P2 搜索预览快照只含可见结果集且冻结', () => {
  const all = [{ id: 1, albumName: '海边' }, { id: 2, albumName: '厨房' }, { id: 3, albumName: '海边' }]
  const visible = filterPhotos(all, '海边')
  const snap = openViewerSnapshot(visible, visible[1])
  assert.deepEqual(snap.items.map((p) => p.id), [1, 3])
  assert.equal(snap.index, 1)
  visible.push({ id: 4, albumName: '海边' }) // 分页追加不影响已打开预览
  assert.equal(snap.items.length, 2)
  assert.equal(openViewerSnapshot(visible, { id: 99 }), null)
  assert.equal(clampViewerIndex(9, 2), 1)
  assert.equal(clampViewerIndex(-1, 2), 0)
})

test('M02补修 P2 分组乱序/跨月分页/未知无效/重复', () => {
  const page1 = [
    { id: 3, capturedAt: '2026-11-02T10:00:00' },
    { id: 1, capturedAt: '2026-12-21T19:30:00' },
    { id: 9, capturedAt: 'not-a-date' },
    { id: 2, capturedAt: '2026-12-26T10:00:00' }
  ]
  const page2 = [{ id: 2, capturedAt: '2026-12-26T10:00:00' }, { id: 4 }, { id: 5, capturedAt: '2026-11-20T10:00:00' }]
  const groups = groupPhotosByMonth([...page1, ...page2])
  assert.deepEqual(groups.map((g) => [g.key, g.items.map((p) => p.id)]), [
    ['2026-12', [2, 1]], ['2026-11', [5, 3]], ['unknown', [4, 9]]
  ])
  const asc = groupPhotosByMonth(page1, { order: 'asc' })
  assert.deepEqual(asc.map((g) => g.key), ['2026-11', '2026-12', 'unknown'])
  assert.deepEqual(asc[1].items.map((p) => p.id), [1, 2])
})
