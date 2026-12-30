import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  albumState, resetAlbumState, syncIdentity, loadAlbums, loadAllPhotos, loadDetail,
  createAlbum, updateAlbum, setCover, removePhotos, loadTrash,
  restoreTrashAlbum, restoreTrashItem, enqueueUploads, retryUpload,
  __setAlbumStoreDepsForTest
} from '../src/yingqin/album/albumStore.js'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8')
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, label = 'condition') {
  for (let i = 0; i < 100; i += 1) { if (fn()) return; await tick(5) }
  throw new Error(`waitFor timeout: ${label}`)
}
function deferred() {
  let resolve; let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/* 与真实后端一致的 body 形态：拦截器已返 response.data，body={success,data,pagination} */
const listBody = (items, total = items.length) => ({
  success: true, data: items, familyId: 10, pagination: { page: 1, pageSize: 48, total }
})
const dataBody = (data) => ({ success: true, data })

function makeStorage({ user = { id: 1 }, familyId = '10', epoch = 1 } = {}) {
  return {
    _user: user, _family: familyId, sessionEpoch: epoch, _listeners: [],
    currentUser() { return this._user },
    getActiveFamilyId() { return this._family },
    isIsolationBlocked() { return false },
    onSessionInvalidated(fn) { this._listeners.push(fn) },
    invalidate() {
      this.sessionEpoch += 1; this._user = null; this._family = null
      for (const fn of this._listeners) fn()
    }
  }
}

function setup({ albumsApi = {}, apiRequest = {}, storage = makeStorage() } = {}) {
  const calls = []
  const record = (name, impl) => async (...args) => { calls.push([name, ...args]); return impl(...args) }
  const api = {
    listAlbums: record('listAlbums', async () => listBody([{ id: 1, name: 'A' }], 1)),
    listFamilyPhotos: record('listFamilyPhotos', async () => listBody([{ id: 11, mediaId: 11 }], 1)),
    getAlbum: record('getAlbum', async (id) => dataBody({ id: Number(id), name: `相册${id}`, version: 3 })),
    listAlbumPhotos: record('listAlbumPhotos', async (id) => listBody([{ id: Number(id) * 100, mediaId: 5, version: 1 }], 1)),
    createAlbum: record('createAlbum', async (p) => dataBody({ id: 9, name: p.name, version: 1 })),
    updateAlbum: record('updateAlbum', async (id, p) => dataBody({ id: Number(id), name: p.name, version: 4 })),
    setAlbumCover: record('setAlbumCover', async (id) => dataBody({ id: Number(id), name: 'A', version: 5, cover: { mediaId: 5 } })),
    removeAlbumPhoto: record('removeAlbumPhoto', async () => dataBody({ removed: true })),
    addAlbumPhoto: record('addAlbumPhoto', async () => dataBody({ id: 500 })),
    getAlbumTrash: record('getAlbumTrash', async () => ({
      success: true,
      data: { albums: [{ id: 7, name: '旧相册' }], items: [{ id: 8, albumId: 7 }] },
      familyId: 10, pagination: { page: 1, pageSize: 100, albumTotal: 1, itemTotal: 1 }
    })),
    restoreAlbum: record('restoreAlbum', async () => dataBody({ id: 7 })),
    restoreAlbumPhoto: record('restoreAlbumPhoto', async () => dataBody({ id: 8 })),
    ...albumsApi
  }
  // 覆盖传入的替身也要记录调用
  for (const [name, impl] of Object.entries(albumsApi)) api[name] = record(name, impl)
  const req = {
    post: record('post', async () => dataBody({ id: 99, url: '/signed/99' })),
    ...apiRequest
  }
  if (apiRequest.post) req.post = record('post', apiRequest.post)
  __setAlbumStoreDepsForTest({
    storage, albumsApi: api, apiRequest: req,
    familyAPI: { get: async () => ({ success: true, family: { id: 10 }, role: 'owner' }) }
  })
  resetAlbumState()
  syncIdentity()
  return { calls, storage, api }
}
const callArgs = (calls, name) => calls.filter((c) => c[0] === name).map((c) => c.slice(1))
/* 真实 File 对象：与浏览器一致，可进 FormData、可 arrayBuffer 哈希 */
const imgFile = (name, content = name) => new File([content], name, { type: 'image/jpeg', lastModified: 1 })
async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

test('P1-01 列表/全部照片/详情直读 body.data 与 pagination，不再重复剥层', async () => {
  const { calls } = setup({
    albumsApi: {
      listAlbums: async ({ page }) => (page === 1
        ? listBody([{ id: 1, name: 'A' }, { id: 2, name: 'B' }], 3)
        : listBody([{ id: 3, name: 'C' }], 3))
    }
  })
  const page1 = await loadAlbums(1)
  assert.deepEqual(page1.map((a) => a.id), [1, 2])
  assert.equal(albumState.albumsTotal, 3)
  assert.equal(albumState.albumsPage, 1)
  await loadAlbums(2)
  assert.deepEqual(albumState.albums.map((a) => a.id), [1, 2, 3])
  assert.equal(callArgs(calls, 'listAlbums')[0][0].expectedFamilyId, 10)

  await loadAllPhotos(1)
  assert.deepEqual(albumState.allPhotos.map((p) => p.id), [11])
  assert.equal(albumState.allPhotosTotal, 1)
  assert.equal(callArgs(calls, 'listFamilyPhotos')[0][0].expectedFamilyId, 10)

  const detail = await loadDetail(1, 1)
  assert.equal(detail.name, '相册1')
  assert.deepEqual(albumState.detailPhotos.map((p) => p.id), [100])
  assert.equal(albumState.detailTotal, 1)
  assert.equal(callArgs(calls, 'listAlbumPhotos')[0][1].expectedFamilyId, 10)
})

test('P1-01 创建/修改/封面/回收站直读 body.data，写操作带 expectedFamilyId', async () => {
  const { calls } = setup()
  const created = await createAlbum('新相册', '描述')
  assert.equal(created.id, 9)
  assert.equal(callArgs(calls, 'createAlbum')[0][0].expectedFamilyId, 10)

  await loadDetail(1, 1)
  const updated = await updateAlbum(1, { name: '改名' })
  assert.equal(updated.name, '改名')
  assert.equal(updated.version, 4)
  assert.equal(callArgs(calls, 'updateAlbum')[0][1].expectedFamilyId, 10)
  assert.equal(callArgs(calls, 'updateAlbum')[0][1].baseVersion, 3)

  const covered = await setCover(1, 5)
  assert.equal(covered.cover.mediaId, 5)
  assert.equal(callArgs(calls, 'setAlbumCover')[0][1].expectedFamilyId, 10)

  const trash = await loadTrash()
  assert.deepEqual(trash.albums.map((a) => a.id), [7])
  assert.deepEqual(trash.items.map((i) => i.id), [8])
  assert.equal(callArgs(calls, 'getAlbumTrash')[0][0].expectedFamilyId, 10)

  await restoreTrashAlbum(7)
  assert.equal(callArgs(calls, 'restoreAlbum')[0][1].expectedFamilyId, 10)
  await restoreTrashItem(7, 8)
  assert.equal(callArgs(calls, 'restoreAlbumPhoto')[0][2].expectedFamilyId, 10)
})

test('P2-02 分页失败保留已加载列表、记录 pageErrors 且页码不前进，重试同页成功', async () => {
  let failPage2 = true
  setup({
    albumsApi: {
      listAlbums: async ({ page }) => {
        if (page === 2 && failPage2) throw new Error('network-down')
        return listBody(page === 1 ? [{ id: 1 }] : [{ id: 2 }], 2)
      }
    }
  })
  await loadAlbums(1)
  await assert.rejects(() => loadAlbums(2), /network-down/)
  assert.deepEqual(albumState.albums.map((a) => a.id), [1])
  assert.equal(albumState.albumsPage, 1)
  assert.match(albumState.pageErrors.albums, /network-down/)
  failPage2 = false
  await loadAlbums(albumState.albumsPage + 1)
  assert.deepEqual(albumState.albums.map((a) => a.id), [1, 2])
  assert.equal(albumState.pageErrors.albums, '')
})

test('P2-02 详情快速切换：旧相册迟到返回不覆盖新相册', async () => {
  const slow = deferred()
  setup({
    albumsApi: {
      getAlbum: async (id) => (Number(id) === 1
        ? slow.promise.then(() => dataBody({ id: 1, name: '旧相册', version: 1 }))
        : dataBody({ id: 2, name: '新相册', version: 1 }))
    }
  })
  const p1 = loadDetail(1, 1)
  await tick()
  await loadDetail(2, 1)
  assert.equal(albumState.detail.id, 2)
  slow.resolve()
  assert.equal(await p1, null)
  assert.equal(albumState.detail.id, 2)
  assert.deepEqual(albumState.detailPhotos.map((p) => p.id), [200])
})

test('P2-02 批量移除部分失败：其余照常、返回 removed/failed、带 expectedFamilyId', async () => {
  const { calls } = setup({
    albumsApi: {
      removeAlbumPhoto: async (albumId, itemId) => {
        if (itemId === 2) throw new Error('version-conflict')
        return dataBody({ removed: true })
      }
    }
  })
  await loadDetail(1, 1)
  const r = await removePhotos(1, [{ id: 1, version: 1 }, { id: 2, version: 1 }, { id: 3, version: 1 }])
  assert.equal(r.removed, 2)
  assert.deepEqual(r.failed.map((f) => f.id), [2])
  for (const [, , payload] of callArgs(calls, 'removeAlbumPhoto')) {
    assert.equal(payload.expectedFamilyId, 10)
  }
})

test('P1-02 入队哈希期间切家庭：完整身份复验丢弃迟到文件，不上传不入队', async () => {
  const gate = deferred()
  const { calls, storage } = setup()
  const file = {
    name: 'a.jpg', size: 20, type: 'image/jpeg', lastModified: 1,
    arrayBuffer: () => gate.promise.then(() => new TextEncoder().encode('a').buffer)
  }
  const pending = enqueueUploads([file], 1)
  await tick()
  storage._family = '20'; storage.sessionEpoch += 1 // 切家庭+新会话
  gate.resolve()
  const r = await pending
  assert.equal(r.stale, true)
  assert.equal(albumState.uploads.length, 0)
  assert.equal(callArgs(calls, 'post').length, 0)
  assert.equal(callArgs(calls, 'addAlbumPhoto').length, 0)
})

test('P1-02 上传成功全链路：绑定当前家庭，关联带 expectedFamilyId', async () => {
  const { calls } = setup()
  const r = await enqueueUploads([imgFile('a.jpg')], 1)
  assert.equal(r.added, 1)
  await waitFor(() => albumState.uploads[0]?.status === 'done', 'upload done')
  assert.equal(albumState.uploads[0].mediaId, 99)
  assert.equal(albumState.uploads[0].familyId, 10)
  assert.equal(albumState.uploads[0].userId, 1)
  assert.deepEqual(callArgs(calls, 'addAlbumPhoto')[0], [1, { mediaId: 99, expectedFamilyId: 10 }])
})

test('P1-02 关联失败同工作区重试：只重关联不重复上传', async () => {
  let linkFails = true
  const { calls } = setup({
    albumsApi: {
      addAlbumPhoto: async () => {
        if (linkFails) throw new Error('link-down')
        return dataBody({ id: 500 })
      }
    }
  })
  await enqueueUploads([imgFile('a.jpg')], 1)
  await waitFor(() => albumState.uploads[0]?.status === 'linkFailed', 'linkFailed')
  linkFails = false
  assert.equal(retryUpload(albumState.uploads[0]), true)
  await waitFor(() => albumState.uploads[0]?.status === 'done', 'retry done')
  assert.equal(callArgs(calls, 'post').length, 1)
  assert.equal(callArgs(calls, 'addAlbumPhoto').length, 2)
})

test('P1-02 重试失效旧任务：切家庭后不重绑、不再上传关联', async () => {
  const { calls, storage } = setup({
    apiRequest: { post: async () => { throw new Error('upload-down') } }
  })
  await enqueueUploads([imgFile('a.jpg')], 1)
  await waitFor(() => albumState.uploads[0]?.status === 'failed', 'failed')
  const oldEntry = albumState.uploads[0]
  storage._family = '20'; storage.sessionEpoch += 1
  assert.equal(retryUpload(oldEntry), false)
  await tick(20)
  assert.equal(callArgs(calls, 'post').length, 1) // 没有在新家庭重传
  assert.equal(callArgs(calls, 'addAlbumPhoto').length, 0)
  assert.equal(albumState.identity.familyId, '20')
  assert.equal(albumState.uploads.length, 0)
})

test('P1-02 队列内绑定失效条目重试：终止且不调度', async () => {
  const { calls } = setup()
  albumState.uploads.push({
    id: 999, name: 'old.jpg', size: 10, albumId: 1, familyId: 10, userId: 1,
    binding: { userId: 1, familyId: 10, workspaceGeneration: -1, uploadGeneration: -1, epoch: 999 },
    mediaId: 5, status: 'linkFailed', progress: 100, error: 'x', errorStage: 'link', retryable: true
  })
  assert.equal(retryUpload(albumState.uploads[0]), false)
  assert.equal(albumState.uploads[0].status, 'terminated')
  await tick(20)
  assert.equal(callArgs(calls, 'addAlbumPhoto').length, 0)
})

test('P1-02 再次选同文件遇旧工作区失败条目：终止旧条目并按新文件入队', async () => {
  const { calls } = setup()
  const hash = await sha256('same-content')
  albumState.uploads.push({
    id: 998, name: 'a.jpg', size: 22, albumId: 1, familyId: 10, userId: 1,
    binding: { userId: 1, familyId: 10, workspaceGeneration: -1, uploadGeneration: -1, epoch: 999 },
    contentHash: hash, mediaId: 5, status: 'linkFailed', progress: 100,
    error: 'x', errorStage: 'link', retryable: true
  })
  const r = await enqueueUploads([imgFile('a.jpg', 'same-content')], 1)
  assert.equal(r.added, 1)
  assert.equal(albumState.uploads[0].status, 'terminated')
  await waitFor(() => albumState.uploads[1]?.status === 'done', 'new entry done')
  assert.equal(callArgs(calls, 'post').length, 1) // 新文件正常上传，不复用旧 mediaId 5
  assert.equal(callArgs(calls, 'addAlbumPhoto')[0][1].mediaId, 99)
})

test('P1-02 上传中会话失效 401：清理状态与队列', async () => {
  setup({
    apiRequest: {
      post: async () => { throw Object.assign(new Error('unauthorized'), { response: { status: 401 } }) }
    }
  })
  await enqueueUploads([imgFile('a.jpg')], 1)
  await waitFor(() => albumState.uploads.length === 0, 'queue cleared')
  assert.equal(albumState.identity, null)
  assert.deepEqual(albumState.albums, [])
})

test('P1-02 会话失效后旧列表请求迟到：不覆盖已清空状态', async () => {
  const gate = deferred()
  const { storage } = setup({
    albumsApi: { listAlbums: async () => gate.promise.then(() => listBody([{ id: 1 }], 1)) }
  })
  const pending = loadAlbums(1)
  await tick()
  storage.invalidate()
  gate.resolve()
  assert.equal(await pending, null)
  assert.deepEqual(albumState.albums, [])
  assert.equal(albumState.identity, null)
})

test('P2-02 不合法/重复文件逐项提示：校验失败入队不可重试，重复跳过有 notice', async () => {
  setup()
  const bad = { name: 'note.txt', size: 10, type: 'text/plain', lastModified: 1, arrayBuffer: async () => new ArrayBuffer(4) }
  const good = imgFile('a.jpg', 'dup-content')
  const r = await enqueueUploads([bad, good, imgFile('a.jpg', 'dup-content')], 1)
  assert.equal(r.rejected, 1)
  assert.equal(r.added, 1)
  assert.equal(r.skipped, 1)
  assert.deepEqual(r.notices.map((n) => n.action), ['rejected', 'skip-active-duplicate'])
  assert.equal(r.notices[0].reason, 'not-image')
  const rejectedEntry = albumState.uploads.find((u) => u.errorStage === 'validate')
  assert.equal(rejectedEntry.status, 'failed')
  assert.equal(rejectedEntry.retryable, false)
  assert.equal(retryUpload(rejectedEntry), false)
  await waitFor(() => albumState.uploads.some((u) => u.status === 'done'), 'good done')
})

test('P1-02 服务层 expectedFamilyId 透传：封面/移除/恢复/读列表（静态核对）', () => {
  const svc = read('services/albums.js')
  for (const fn of ['setAlbumCover', 'removeAlbumPhoto', 'restoreAlbum', 'restoreAlbumPhoto']) {
    const start = svc.indexOf(`${fn}(`)
    assert.ok(start >= 0, fn)
    assert.match(svc.slice(start, start + 420), /expectedFamilyId/, fn)
  }
  assert.match(svc, /query\.expectedFamilyId/)
})

test('P2-02 main.js 初始化错误页无内联 onclick/style，类名样式在既有 CSS', () => {
  const main = read('main.js')
  assert.doesNotMatch(main, /onclick=/)
  assert.doesNotMatch(main, /style=\\?"/)
  assert.match(main, /addEventListener\('click'/)
  assert.match(main, /fv-init-error/)
  const css = read('styles/theme.css')
  assert.match(css, /\.fv-init-error__button/)
})
