import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { flattenPhotoGroups, groupPhotosByMonth, onThisDayPhotos, openViewerSnapshot, photoIdentity } from '../prototype/lib/albumView.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'prototype')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('M04-4 往年今日媒体身份归一去重（字符串/数字/media.id/filename）', () => {
  const today = new Date(2026, 11, 30)
  const out = onThisDayPhotos([
    { id: 1, mediaId: '11', capturedAt: '2025-12-30T10:00:00' },
    { id: 2, mediaId: 11, capturedAt: '2025-12-30T11:00:00' },
    { id: 3, media: { id: 11 }, capturedAt: '2025-12-30T12:00:00' },
    { id: 4, media: { filename: 'a.jpg' }, capturedAt: '2024-12-30T10:00:00' },
    { id: 5, media: { filename: 'a.jpg' }, capturedAt: '2024-12-30T11:00:00' }
  ], today)
  assert.deepEqual(out.map((e) => e.photo.id), [1, 4])
  assert.equal(photoIdentity({ mediaId: '7' }), photoIdentity({ media: { id: 7 } }))
})

test('M04-5 分组展平顺序即预览顺序（乱序/未知时间最后）', () => {
  const photos = [
    { id: 1, capturedAt: '2026-11-02T00:00:00' },
    { id: 2 },
    { id: 3, capturedAt: '2026-12-01T00:00:00' },
    { id: 4, capturedAt: '2026-12-20T00:00:00' },
    { id: 5, capturedAt: 'invalid' }
  ]
  const flat = flattenPhotoGroups(groupPhotosByMonth(photos))
  assert.deepEqual(flat.map((p) => p.id), [4, 3, 1, 2, 5])
  const snap = openViewerSnapshot(flat, photos[2])
  assert.equal(snap.index, 1)
  assert.deepEqual(snap.items.map((p) => p.id), [4, 3, 1, 2, 5])
})

test('M04-1 异步哈希期间切家庭丢弃迟到文件（源码契约）', () => {
  const store = read('lib/store.js')
  // M05 起绑定升级为用户+家庭+工作区+任务代际四要素，校验前置于哈希
  assert.match(store, /const binding = currentUploadBinding\(\)/)
  assert.match(store, /prepareUploadCandidate\(file, \{ hashFile: contentHashOf/)
  assert.match(store, /if \(stale\(\)\) return \{ ok: false, reason: 'workspace-changed'/)
  assert.match(store, /binding,\n      status: 'queued'/)
  assert.match(store, /expectedFamilyId: entry\.familyId/)
})

test('M04-2 取消队列不把并发计数清零变负（源码契约）', () => {
  const store = read('lib/store.js')
  const cancel = store.slice(store.indexOf('export function cancelUploads'), store.indexOf('export function resetWorkspace'))
  assert.doesNotMatch(cancel, /activeUploads = 0/)
  assert.match(store, /activeUploads = Math\.max\(0, activeUploads - 1\)/)
  assert.match(store, /entry\.status === 'queued'\) pumpUploads\(\)/)
})

test('M04-3 切家庭/退出重挂载页面清预览（源码契约）', () => {
  const store = read('lib/store.js')
  const shell = read('components/AppShell.vue')
  assert.match(store, /state\.workspaceEpoch \+= 1/)
  assert.match(shell, /:key="`\$\{state\.workspaceEpoch\}:\$\{route\.path\}`"/)
  assert.match(read('pages/AlbumsPage.vue'), /openViewerSnapshot\(flattenPhotoGroups\(photoGroups\.value\)/)
  assert.match(read('pages/AlbumDetailPage.vue'), /openViewerSnapshot\(flattenPhotoGroups\(groups\.value\)/)
})
