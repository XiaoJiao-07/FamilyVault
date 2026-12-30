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
