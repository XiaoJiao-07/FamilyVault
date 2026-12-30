// M09-A 功能阻断整改测试
// A1 照片移除 409：baseVersion 必须是相册 version（非条目 version），
//    每次成功后用响应 album.version 更新；并发冲突刷新后重试一次；
//    单张/多张/部分失败/回收站恢复。
// A2 预览交互：源码契约（flex min-width:0 防桌面按钮越界、手机左右锚定防重叠）。
// A3 采访退出守卫：上传中阻止、迟到任务/账号/家庭切换隔离（resolveAudioExit 行为层）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  albumState, resetAlbumState, syncIdentity, loadDetail, removePhotos,
  loadTrash, restoreTrashItem, __setAlbumStoreDepsForTest
} from '../src/yingqin/album/albumStore.js'
import { collectAudioRisks, resolveAudioExit } from '../src/utils/interviewDraft.js'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const listBody = (items, total = items.length) => ({
  success: true, data: items, familyId: 10, pagination: { page: 1, pageSize: 48, total }
})
const dataBody = (data, extra = {}) => ({ success: true, data, ...extra })

function setup({ albumsApi = {} } = {}) {
  const calls = []
  const record = (name, impl) => async (...args) => { calls.push([name, ...args]); return impl(...args) }
  const api = {
    getAlbum: record('getAlbum', async (id) => dataBody({ id: Number(id), name: 'A', version: 7 })),
    listAlbumPhotos: record('listAlbumPhotos', async () => listBody([{ id: 1, version: 1 }, { id: 2, version: 1 }], 2)),
    removeAlbumPhoto: record('removeAlbumPhoto', async () => dataBody({ id: 1 }, { album: { id: 1, version: 8 } })),
    getAlbumTrash: record('getAlbumTrash', async () => ({
      success: true, data: { albums: [], items: [{ id: 2, albumId: 1 }] },
      familyId: 10, pagination: { page: 1, pageSize: 100, albumTotal: 0, itemTotal: 1 }
    })),
    restoreAlbumPhoto: record('restoreAlbumPhoto', async () => dataBody({ id: 2 })),
    ...Object.fromEntries(Object.entries(albumsApi).map(([n, f]) => [n, record(n, f)]))
  }
  __setAlbumStoreDepsForTest({
    storage: {
      sessionEpoch: 1,
      currentUser: () => ({ id: 1 }),
      getActiveFamilyId: () => '10',
      isIsolationBlocked: () => false,
      onSessionInvalidated: () => {}
    },
    albumsApi: api,
    apiRequest: { post: async () => dataBody({ id: 99 }) },
    familyAPI: { get: async () => ({ success: true, family: { id: 10 }, role: 'owner' }) }
  })
  resetAlbumState(); syncIdentity()
  return { calls }
}
const removeCalls = (calls) => calls.filter(([n]) => n === 'removeAlbumPhoto')

test('A1 单张移除：baseVersion 用相册 version(7) 而非条目 version(1)', async () => {
  const { calls } = setup()
  await loadDetail(1, 1)
  const r = await removePhotos(1, [{ id: 1, version: 1 }])
  assert.equal(r.removed, 1); assert.deepEqual(r.failed, [])
  assert.equal(removeCalls(calls)[0][3].baseVersion, 7)
  assert.equal(removeCalls(calls)[0][3].expectedFamilyId, 10)
})

test('A1 多张移除：每次成功后版本递进 7→8→9，不拿过期版本连打', async () => {
  let version = 7
  const { calls } = setup({
    albumsApi: {
      removeAlbumPhoto: async (albumId, itemId, payload) => {
        assert.equal(payload.baseVersion, version, '必须携带当前相册版本')
        version += 1
        return dataBody({ id: itemId }, { album: { id: albumId, version } })
      }
    }
  })
  await loadDetail(1, 1)
  const r = await removePhotos(1, [{ id: 1, version: 1 }, { id: 2, version: 1 }, { id: 3, version: 1 }])
  assert.equal(r.removed, 3)
  assert.deepEqual(removeCalls(calls).map((c) => c[3].baseVersion), [7, 8, 9])
})

test('A1 并发冲突：409 带 currentVersion 时刷新版本重试一次并成功', async () => {
  let first = true
  const { calls } = setup({
    albumsApi: {
      // M09-A.1：409 后重新获取相册真实状态（版本已变为 12），不直接信冲突体
      getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: first ? 7 : 12 }),
      removeAlbumPhoto: async (albumId, itemId, payload) => {
        if (first) {
          first = false
          const e = new Error('相册已被其他成员更新，请刷新后重试')
          e.response = { status: 409, data: { success: false, reason: 'version-conflict', currentVersion: 12 } }
          throw e
        }
        assert.equal(payload.baseVersion, 12)
        return dataBody({ id: itemId }, { album: { id: albumId, version: 13 } })
      }
    }
  })
  await loadDetail(1, 1)
  const r = await removePhotos(1, [{ id: 1, version: 1 }])
  assert.equal(r.removed, 1); assert.deepEqual(r.failed, [])
  assert.equal(removeCalls(calls).length, 2)
})

test('A1 部分失败：权限失败项记 failed，其余照常且版本继续递进', async () => {
  let version = 7
  setup({
    albumsApi: {
      removeAlbumPhoto: async (albumId, itemId, payload) => {
        if (itemId === 2) { const e = new Error('只能移除自己贡献的照片'); e.response = { status: 403, data: {} }; throw e }
        assert.equal(payload.baseVersion, version)
        version += 1
        return dataBody({ id: itemId }, { album: { id: albumId, version } })
      }
    }
  })
  await loadDetail(1, 1)
  const r = await removePhotos(1, [{ id: 1, version: 1 }, { id: 2, version: 1 }, { id: 3, version: 1 }])
  assert.equal(r.removed, 2)
  assert.deepEqual(r.failed.map((f) => f.id), [2])
})

test('A1 回收站恢复：移除后可在回收站恢复，带 expectedFamilyId', async () => {
  const { calls } = setup()
  await loadDetail(1, 1)
  await removePhotos(1, [{ id: 2, version: 1 }])
  await loadTrash()
  assert.deepEqual(albumState.trash.items.map((i) => i.id), [2])
  assert.equal(await restoreTrashItem(1, 2), true)
  const restore = calls.find(([n]) => n === 'restoreAlbumPhoto')
  assert.equal(restore[3].expectedFamilyId, 10)
})

test('A2 预览契约：图片 flex 可收缩、手机导航左右锚定、完整显示 contain', () => {
  const vue = fs.readFileSync(path.join(SRC, 'yingqin/album/PhotoViewer.vue'), 'utf8')
  assert.match(vue, /\.yq-viewer__img\{[^}]*min-width:0/)
  assert.match(vue, /\.yq-viewer__img\{[^}]*max-width:100%/)
  assert.match(vue, /\.yq-viewer__img\{[^}]*object-fit:contain/)
  assert.match(vue, /yq-viewer__nav--prev\{left:8px\}/)
  assert.match(vue, /yq-viewer__nav--next\{right:8px\}/)
  assert.match(vue, /\.yq-viewer__stage\{[^}]*position:relative/)
})

const memMsg = (id) => ({
  role: 'user', text: '语音留言', audioJobId: id,
  audioStatus: 'failed', audioPersist: 'memory', audioRecordSaved: false
})
const memJob = (id) => ({ id, status: 'failed', persistence: 'memory' })

test('A3 上传进行中退出守卫：阻止离开且不弹仅保留文字确认', async () => {
  const messages = [memMsg('a')]; const pendingJobs = [memJob('a')]
  let confirmCalled = false
  const r = await resolveAudioExit({
    getState: () => ({ messages, pendingJobs, records: null }),
    isUploadActive: () => true,
    confirmTextOnly: async () => { confirmCalled = true; return true },
    applyTextOnly: async () => true,
    retrySaveReference: async () => false
  })
  assert.equal(r.ok, false)
  assert.equal(confirmCalled, false)
  assert.equal(r.blocked[0].blockReason, 'upload-in-progress')
  assert.equal(collectAudioRisks(messages, pendingJobs, null).length, 1, '原声风险仍保留')
})

test('A3 迟到任务/切换隔离：处理中状态被清空后复检以新作用域为准，不误放行旧风险', async () => {
  // 模拟切家庭/切账号：确认弹窗期间旧作用域状态被清空，新作用域无风险；
  // 守卫不得把旧风险的确认结果套到新作用域，也不得残留 handled 误报。
  let messages = [memMsg('a')]; let pendingJobs = [memJob('a')]
  const r = await resolveAudioExit({
    getState: () => ({ messages, pendingJobs, records: null }),
    isUploadActive: () => false,
    confirmTextOnly: async () => { messages = []; pendingJobs = []; return false },
    applyTextOnly: async () => { throw new Error('不应在新作用域执行旧任务的仅保留文字') },
    retrySaveReference: async () => false
  })
  assert.equal(r.initialCount, 1)
  assert.deepEqual(r.handled, [])
  assert.equal(r.remaining.length, 0)
})

test('A3 已上传待保存：先重试保存引用，失败阻止退出不走文字丢弃', async () => {
  const messages = [{ ...memMsg('a'), audioStatus: 'done' }]
  const pendingJobs = [{ id: 'a', status: 'uploaded_pending_save', persistence: 'memory' }]
  let confirmCalled = false
  const r = await resolveAudioExit({
    getState: () => ({ messages, pendingJobs, records: null }),
    isUploadActive: () => false,
    confirmTextOnly: async () => { confirmCalled = true; return true },
    applyTextOnly: async () => true,
    retrySaveReference: async () => false
  })
  assert.equal(r.ok, false)
  assert.equal(confirmCalled, false)
  assert.equal(r.blocked[0].blockReason, 'retry-save-reference-failed')
})

/* M09-A.1 版本安全补修 */
test('A1.1 版本缺失/非法：重新获取仍无效时不发送删除请求', async () => {
  for (const bad of [undefined, null, '', 0, -1, 1.5, 'x']) {
    const { calls } = setup({ albumsApi: {
      getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: bad })
    } })
    const r = await removePhotos(1, [{ id: 1 }, { id: 2 }])
    assert.equal(r.removed, 0)
    assert.equal(r.failed.length, 2)
    assert.equal(removeCalls(calls).length, 0, `version=${String(bad)} 不得发删除请求`)
  }
})

test('A1.1 响应缺版本：重新获取真实版本后才继续下一项，不自行推算', async () => {
  let getCount = 0
  const { calls } = setup({ albumsApi: {
    getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: ++getCount === 1 ? 7 : 20 }),
    removeAlbumPhoto: async (albumId, itemId, payload) =>
      itemId === 1 ? dataBody({ id: 1 }) : dataBody({ id: 2 }, { album: { id: 1, version: 21 } })
  } })
  const r = await removePhotos(1, [{ id: 1 }, { id: 2 }])
  assert.equal(r.removed, 2)
  assert.deepEqual(removeCalls(calls).map((c) => c[3].baseVersion), [7, 20])
})

test('A1.1 连续409冲突：确认类型重取状态验证归属后最多重试一次', async () => {
  const conflict = () => { const e = new Error('conflict'); e.status = 409; e.reason = 'version-conflict'; return e }
  const { calls } = setup({ albumsApi: {
    getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: 9 }),
    removeAlbumPhoto: async () => { throw conflict() }
  } })
  const r = await removePhotos(1, [{ id: 1 }])
  assert.equal(r.removed, 0); assert.equal(r.failed.length, 1)
  assert.equal(removeCalls(calls).length, 2, '首次+重试一次，不得循环')
})

test('A1.1 409但照片已不在相册：不重试删除', async () => {
  const { calls } = setup({ albumsApi: {
    getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: 9 }),
    listAlbumPhotos: async () => listBody([{ id: 2 }], 1),
    removeAlbumPhoto: async () => { const e = new Error('c'); e.status = 409; e.reason = 'version-conflict'; throw e }
  } })
  const r = await removePhotos(1, [{ id: 1 }])
  assert.equal(r.failed.length, 1)
  assert.equal(removeCalls(calls).length, 1)
})

test('A1.1 非版本冲突409/异常响应：不重试、记失败', async () => {
  const { calls } = setup({ albumsApi: {
    removeAlbumPhoto: async () => { const e = new Error('other'); e.status = 409; e.reason = 'family-mismatch'; throw e }
  } })
  await loadDetail(1, 1)
  const r = await removePhotos(1, [{ id: 1 }])
  assert.equal(r.failed.length, 1)
  assert.equal(removeCalls(calls).length, 1)
  const s2 = setup({ albumsApi: { removeAlbumPhoto: async () => ({ success: false, message: 'boom' }) } })
  await loadDetail(1, 1)
  const r2 = await removePhotos(1, [{ id: 1 }])
  assert.equal(r2.removed, 0); assert.equal(r2.failed[0].error, 'boom')
  assert.equal(removeCalls(s2.calls).length, 1)
})

test('A1.1 删除中切换家庭：立即停手标 stale，不向新家庭继续删除', async () => {
  let familyId = '10'
  const calls = []
  __setAlbumStoreDepsForTest({
    storage: {
      sessionEpoch: 1, currentUser: () => ({ id: 1 }),
      getActiveFamilyId: () => familyId, isIsolationBlocked: () => false,
      onSessionInvalidated: () => {}
    },
    albumsApi: {
      getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: 7 }),
      listAlbumPhotos: async () => listBody([{ id: 1 }, { id: 2 }], 2),
      removeAlbumPhoto: async (albumId, itemId, payload) => {
        calls.push([itemId, payload])
        familyId = '20'
        return dataBody({ id: itemId }, { album: { id: 1, version: 8 } })
      }
    },
    apiRequest: { post: async () => dataBody({}) },
    familyAPI: { get: async () => ({ success: true, family: { id: 10 }, role: 'owner' }) }
  })
  resetAlbumState(); syncIdentity()
  const r = await removePhotos(1, [{ id: 1 }, { id: 2 }])
  assert.equal(r.stale, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].expectedFamilyId, 10)
})
