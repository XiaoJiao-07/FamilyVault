import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSignedImageGuard } from '../src/yingqin/album/signedImage.js'
import {
  groupPhotosByMonth, flattenPhotoGroups, openViewerSnapshot, classifyUploadCandidate
} from '../src/yingqin/album/albumView.js'
import { nextQueuedUpload, terminateUploadEntry } from '../src/yingqin/album/uploadQueue.js'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8')
const tick = () => new Promise((r) => setTimeout(r, 5))

test('M06 签名刷新三态：失效静默丢弃、成功回新链接（结构化结果）', async () => {
  const guard = createSignedImageGuard()
  let resolveOld
  const pending = guard.refresh('old.jpg', () => new Promise((r) => { resolveOld = r }))
  guard.next() // 切换照片
  resolveOld('https://signed/old')
  assert.deepEqual(await pending, { status: 'stale', url: null })
  const fresh = await guard.refresh('new.jpg', async () => 'https://signed/new')
  assert.deepEqual(fresh, { status: 'ok', url: 'https://signed/new' })
})

test('M06 签名刷新失败态：抛错/空链接都返回 failed 供占位重试，失效后失败仍是 stale', async () => {
  const guard = createSignedImageGuard()
  const thrown = await guard.refresh('a.jpg', async () => { throw new Error('sign-down') })
  assert.equal(thrown.status, 'failed')
  assert.equal(thrown.url, null)
  assert.match(thrown.error.message, /sign-down/)
  const empty = await guard.refresh('a.jpg', async () => null)
  assert.equal(empty.status, 'failed')
  let rejectOld
  const pending = guard.refresh('a.jpg', () => new Promise((_, rej) => { rejectOld = rej }))
  guard.next()
  rejectOld(new Error('late-failure'))
  assert.deepEqual(await pending, { status: 'stale', url: null })
  // MediaImage 失败占位带重试入口，失效不回写
  const media = read('yingqin/components/MediaImage.vue')
  assert.match(media, /viewer\.loadFailed/)
  assert.match(media, /viewer\.retryLoad/)
  assert.match(media, /result\.status === 'stale'/)
})

test('M06 组件销毁后签名回写被阻断', async () => {
  const guard = createSignedImageGuard()
  let resolveIt
  const pending = guard.refresh('a.jpg', () => new Promise((r) => { resolveIt = r }))
  guard.invalidate() // onBeforeUnmount
  resolveIt('https://signed/a')
  assert.deepEqual(await pending, { status: 'stale', url: null })
  await tick()
})

test('M06 搜索结果与预览顺序一致：分组展平快照', () => {
  const photos = [
    { id: 2, mediaId: 2, addedAt: '2026-01-02', media: { originalName: 'b' } },
    { id: 1, mediaId: 1, addedAt: '2026-02-01', media: { originalName: 'a' } },
    { id: 3, mediaId: 3, addedAt: null, media: { originalName: 'c' } }
  ]
  const flat = flattenPhotoGroups(groupPhotosByMonth(photos, { stampField: 'added' }))
  assert.deepEqual(flat.map((p) => p.id), [1, 2, 3])
  const snap = openViewerSnapshot(flat, photos[0])
  assert.equal(snap.index, 1)
  assert.deepEqual(snap.items.map((p) => p.id), [1, 2, 3])
})

test('M06 上传关联失败重试不重复上传；家庭不匹配终止不被调度', () => {
  const queue = [{ albumId: 1, status: 'linkFailed', mediaId: 9, contentHash: 'h', name: 'a.jpg', size: 1 }]
  const cls = classifyUploadCandidate(queue, { file: { name: 'a.jpg', size: 1 }, contentHash: 'h' }, 1)
  assert.equal(cls.action, 'retry-link')
  const stale = { status: 'queued', binding: { userId: 1, familyId: 1, workspaceGeneration: 0, uploadGeneration: 0 } }
  const current = { userId: 1, familyId: 2, workspaceGeneration: 1, uploadGeneration: 1 }
  assert.equal(nextQueuedUpload([stale], current), null)
  assert.equal(stale.status, 'terminated')
  terminateUploadEntry(stale, 'cancelled')
  assert.equal(stale.retryable, false)
})

test('M06 开关关闭旧行为：路由条件注册、初始化 await 后才 mount、失败明确报错', () => {
  const router = read('router/index.js')
  assert.match(router, /if \(isYingqinUiEnabled\(\)\)/)
  assert.match(router, /\/yingqin\/albums/)
  const main = read('main.js')
  assert.ok(main.indexOf('await installYingqinUi(app)') < main.indexOf("app.mount('#app')"))
  assert.match(main, /新界面初始化失败/)
  assert.doesNotMatch(main, /installYingqinUi\(app\)\.catch\(\(\) => \{\}\)/)
})

test('M06 正式业务层唯一身份与清空：storage 来源、会话失效订阅、代际守卫', () => {
  const store = read('yingqin/album/albumStore.js')
  assert.match(store, /storage\.currentUser\(\)/)
  assert.match(store, /storage\.getActiveFamilyId\(\)/)
  assert.match(store, /onSessionInvalidated/)
  assert.match(store, /resetAlbumState/)
  assert.doesNotMatch(store, /from '.*prototype/)
  const dialog = read('yingqin/components/ConfirmDialog.vue')
  assert.match(dialog, /:data-theme="theme"/)
  const viewer = read('yingqin/album/PhotoViewer.vue')
  assert.match(viewer, /:data-theme="theme"/)
  assert.match(viewer, /ArrowLeft/)
  assert.match(viewer, /Escape/)
})

test('M06 Chrome69 兼容：新代码无 :has/structuredClone/Array.at/replaceAll', () => {
  const files = [
    'yingqin/album/albumStore.js', 'yingqin/album/PhotoViewer.vue',
    'yingqin/album/UploadPanel.vue', 'yingqin/album/TrashPanel.vue',
    'yingqin/pages/AlbumsPage.vue', 'yingqin/pages/AlbumDetailPage.vue'
  ]
  for (const f of files) assert.doesNotMatch(read(f), /:has\(|structuredClone|\.at\(|replaceAll/)
})
