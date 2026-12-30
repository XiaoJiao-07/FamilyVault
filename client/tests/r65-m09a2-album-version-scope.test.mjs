// M09-A.2 F-01 / F-02 回归测试（独立文件，不改动 Muse 既有 r61 测试）
// F-01：409 冲突重取照片列表必须携带 expectedFamilyId（含分页），切家庭后不得向新家庭发请求
// F-02：getAlbum 详情与 DELETE 响应中的 album.id 必须与目标相册一致才采信其 version；否则重取或 fail-closed
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  albumState, resetAlbumState, syncIdentity, loadDetail, removePhotos,
  __setAlbumStoreDepsForTest
} from '../src/yingqin/album/albumStore.js'

const listBody = (items, total = items.length) => ({
  success: true, data: items, familyId: 10, pagination: { page: 1, pageSize: 100, total }
})
const dataBody = (data, extra = {}) => ({ success: true, data, ...extra })

function setup({ storage = {}, albumsApi = {} } = {}) {
  const calls = []
  const record = (name, impl) => async (...args) => { calls.push([name, ...args]); return impl(...args) }
  const state = { familyId: '10', epoch: 1, ...storage }
  const api = {
    getAlbum: record('getAlbum', async (id) => dataBody({ id: Number(id), name: 'A', version: 7 })),
    listAlbumPhotos: record('listAlbumPhotos', async () => listBody([{ id: 1, version: 1 }, { id: 2, version: 1 }], 2)),
    removeAlbumPhoto: record('removeAlbumPhoto', async (albumId, itemId) => dataBody({ id: itemId }, { album: { id: Number(albumId), version: 8 } })),
    getAlbumTrash: record('getAlbumTrash', async () => ({
      success: true, data: { albums: [], items: [] }, familyId: 10,
      pagination: { page: 1, pageSize: 100, albumTotal: 0, itemTotal: 0 }
    })),
    ...Object.fromEntries(Object.entries(albumsApi).map(([n, f]) => [n, record(n, f)]))
  }
  __setAlbumStoreDepsForTest({
    storage: {
      get sessionEpoch() { return state.epoch },
      currentUser: () => ({ id: 1 }),
      getActiveFamilyId: () => state.familyId,
      isIsolationBlocked: () => false,
      onSessionInvalidated: () => {}
    },
    albumsApi: api,
    apiRequest: { post: async () => dataBody({ id: 99 }) },
    familyAPI: { get: async () => ({ success: true, family: { id: Number(state.familyId) }, role: 'owner' }) }
  })
  resetAlbumState()
  syncIdentity()
  return { calls, state }
}
const delCalls = (calls) => calls.filter(([n]) => n === 'removeAlbumPhoto')

/* ---------------- F-01：冲突重取列表 expectedFamilyId ---------------- */

test('F-01 冲突重取照片列表每页都携带 expectedFamilyId（含跨页查找）', async () => {
  let conflictOnce = true
  const { calls } = setup({
    albumsApi: {
      getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: conflictOnce ? 7 : 11 }),
      listAlbumPhotos: async (_albumId, params) => {
        // 第一页 100 条不含目标照片，触发第二页；验证 params.expectedFamilyId
        assert.equal(params.expectedFamilyId, 10)
        return params.page === 1
          ? listBody(Array.from({ length: 100 }, (_, i) => ({ id: i + 100 })), 101)
          : listBody([{ id: 1 }], 101)
      },
      removeAlbumPhoto: async (albumId, itemId, payload) => {
        if (conflictOnce) {
          conflictOnce = false
          const e = new Error('conflict'); e.status = 409
          e.response = { status: 409, data: { reason: 'version-conflict', currentVersion: 11 } }
          throw e
        }
        assert.equal(payload.baseVersion, 11)
        assert.equal(payload.expectedFamilyId, 10)
        return dataBody({ id: itemId }, { album: { id: albumId, version: 12 } })
      }
    }
  })
  await loadDetail(5, 1)
  const r = await removePhotos(5, [{ id: 1 }])
  assert.equal(r.removed, 1)
  assert.deepEqual(r.failed, [])
  const listCalls = calls.filter(([n]) => n === 'listAlbumPhotos')
  // loadDetail 第一页 + photoStillInAlbum 第 1、2 页
  const refetch = listCalls.filter((c) => c[2].pageSize === 100)
  assert.equal(refetch.length, 2, '应跨两页查找照片是否仍在相册')
  assert.deepEqual(refetch.map((c) => c[2].page), [1, 2])
  assert.ok(refetch.every((c) => c[2].expectedFamilyId === 10))
  assert.equal(delCalls(calls).length, 2)
})

test('F-01 冲突重取列表途中切换家庭：请求携带原家庭 expectedFamilyId，结果到达后停手不重试、不碰新家庭', async () => {
  const { calls, state } = setup({
    albumsApi: {
      getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: 7 }),
      listAlbumPhotos: async (_albumId, params) => {
        if (params.pageSize === 100) {
          // 仅在冲突后的 photoStillInAlbum 重取中模拟切家庭
          assert.equal(params.expectedFamilyId, 10, '必须携带操作发起时的原家庭 10，而非新家庭 20')
          state.familyId = '20' // 响应返回前家庭已切换
          state.epoch = 2
          return listBody([{ id: 1 }], 1)
        }
        return listBody([{ id: 1 }], 1)
      },
      removeAlbumPhoto: async (albumId, itemId, payload) => {
        const e = new Error('conflict'); e.status = 409
        e.reason = 'version-conflict'
        throw e
      }
    }
  })
  await loadDetail(5, 1)
  const beforeDelCount = delCalls(calls).length
  const r = await removePhotos(5, [{ id: 1 }, { id: 2 }])
  assert.equal(r.stale, true)
  assert.equal(delCalls(calls).length, 1, '仅首次 DELETE 已发出；切家庭后不得发出任何 DELETE 重试或后续项删除')
  assert.ok(delCalls(calls).every((c) => c[3].expectedFamilyId === 10))
})

/* ---------------- F-02：getAlbum / DELETE 响应相册 ID 核对 ---------------- */

test('F-02 getAlbum 返回错误相册 ID：不更新 albumState.detail、不采信其 987654 版本，0 个 DELETE 请求', async () => {
  const { calls } = setup({
    albumsApi: {
      getAlbum: async () => dataBody({ id: 999999, name: 'WrongAlbum', version: 987654 })
    }
  })
  await loadDetail(5, 1)
  assert.notEqual(albumState.detail?.id, 999999, 'loadDetail 不得把外部相册写入 detail')
  const r = await removePhotos(5, [{ id: 1 }, { id: 2 }])
  assert.equal(r.removed, 0)
  assert.deepEqual(r.failed.map((f) => f.error), ['album-version-unavailable', 'album-version-unavailable'])
  assert.equal(delCalls(calls).length, 0, '错误相册版本绝不可作为 baseVersion 发出')
  assert.ok(!calls.some(([n, , p]) => n === 'removeAlbumPhoto' && p.baseVersion === 987654))
})

test('F-02 DELETE 200 响应塞入其他相册 id/version：下一项不采用 555555，重新 getAlbum 核对目标 id 后取真实版本', async () => {
  let getCount = 0
  const { calls } = setup({
    albumsApi: {
      getAlbum: async (id) => {
        getCount += 1
        // 初次 loadDetail 返回 7；DELETE 后重取返回 42（同一目标相册 id）
        return dataBody({ id: Number(id), name: 'A', version: getCount === 1 ? 7 : 42 })
      },
      removeAlbumPhoto: async (albumId, itemId, payload) => {
        return itemId === 1
          ? dataBody({ id: 1 }, { album: { id: 888888, version: 555555 } }) // 外部相册身份！
          : dataBody({ id: itemId }, { album: { id: albumId, version: payload.baseVersion + 1 } })
      }
    }
  })
  await loadDetail(5, 1)
  const r = await removePhotos(5, [{ id: 1 }, { id: 2 }])
  assert.equal(r.removed, 2)
  assert.deepEqual(r.failed, [])
  assert.deepEqual(delCalls(calls).map((c) => c[3].baseVersion), [7, 42], '第二项必须用重取的目标相册版本 42，而非 555555')
})

test('F-02 DELETE 响应版本无效但相册 id 匹配：重新 getAlbum 获取有效版本（沿用 r61 契约并覆盖错误 id 回退失败）', async () => {
  let getCount = 0
  const { calls } = setup({
    albumsApi: {
      getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: ++getCount === 1 ? 7 : 20 }),
      removeAlbumPhoto: async (albumId, itemId) =>
        itemId === 1 ? dataBody({ id: 1 }, { album: { id: 5, version: 0 } }) : dataBody({ id: itemId }, { album: { id: 5, version: 21 } })
    }
  })
  await loadDetail(5, 1)
  const r = await removePhotos(5, [{ id: 1 }, { id: 2 }])
  assert.equal(r.removed, 2)
  assert.deepEqual(delCalls(calls).map((c) => c[3].baseVersion), [7, 20])
})

test('F-02 DELETE 返回外部 album.id 且重取 getAlbum 也为错误 id：后续项 fail-closed 不发删除请求', async () => {
  let getCount = 0
  const { calls } = setup({
    albumsApi: {
      getAlbum: async (id) => {
        getCount += 1
        return getCount === 1
          ? dataBody({ id: Number(id), name: 'A', version: 7 })
          : dataBody({ id: 777777, name: 'Foreign', version: 666666 })
      },
      removeAlbumPhoto: async () => dataBody({ id: 1 }, { album: { id: 888888, version: 555555 } })
    }
  })
  const r = await removePhotos(5, [{ id: 1 }, { id: 2 }, { id: 3 }])
  assert.equal(r.removed, 1, '首项自身 DELETE 200 成功可计入 removed')
  assert.equal(r.failed.length, 2, '后续项因无法取得目标相册可信版本而全部标记失败')
  assert.ok(r.failed.every((f) => f.error === 'album-version-unavailable'))
  assert.equal(delCalls(calls).length, 1, '绝不能用 555555 或 666666 继续删除第 2/3 项')
})

test('F-02 初始无有效缓存版本且 getAlbum 抛异常：整批 0 个 DELETE 请求', async () => {
  const { calls } = setup({
    albumsApi: {
      getAlbum: async () => { throw new Error('network down') }
    }
  })
  const r = await removePhotos(5, [{ id: 1 }, { id: 2 }])
  assert.equal(r.removed, 0)
  assert.equal(r.failed.length, 2)
  assert.equal(delCalls(calls).length, 0)
})

test('F-02 冲突后重取 getAlbum 返回错误相册 id：该项不重试删除，记录失败且不循环', async () => {
  let getCalls = 0
  const { calls } = setup({
    albumsApi: {
      getAlbum: async (id) => {
        getCalls += 1
        return dataBody({ id: getCalls === 1 ? Number(id) : 999999, name: 'A', version: 99 })
      },
      removeAlbumPhoto: async () => { const e = new Error('c'); e.status = 409; e.reason = 'version-conflict'; throw e }
    }
  })
  await loadDetail(5, 1)
  const r = await removePhotos(5, [{ id: 1 }])
  assert.equal(r.removed, 0)
  assert.equal(r.failed.length, 1)
  assert.equal(delCalls(calls).length, 1, '重取到外部相册版本 99 时不得发起重试删除')
})

/* ---------------- 无效版本与连续冲突组合回归 ---------------- */

test('组合：外部 getAlbum 返回版本 0/负数/浮点/字符串时一律判无效', async () => {
  for (const bad of [0, -3, 2.5, 'abc', '', null, undefined]) {
    const { calls } = setup({ albumsApi: {
      getAlbum: async (id) => dataBody({ id: Number(id), version: bad })
    } })
    const r = await removePhotos(5, [{ id: 1 }])
    assert.equal(r.removed, 0)
    assert.equal(delCalls(calls).length, 0)
  }
})

test('组合：多个连续 409 版本冲突 + 每轮响应混入外部 id，最多 1+1 次尝试且冲突重取始终带 expectedFamilyId', async () => {
  const listScopes = []
  let ver = 100
  const { calls } = setup({
    albumsApi: {
      getAlbum: async (id) => dataBody({ id: Number(id), name: 'A', version: ++ver }),
      listAlbumPhotos: async (_albumId, params) => {
        listScopes.push(params.expectedFamilyId)
        return listBody([{ id: 1 }, { id: 2 }, { id: 3 }], 3)
      },
      removeAlbumPhoto: async () => { const e = new Error('c'); e.status = 409; e.reason = 'version-conflict'; throw e }
    }
  })
  await loadDetail(5, 1)
  const r = await removePhotos(5, [{ id: 1 }, { id: 2 }, { id: 3 }])
  assert.equal(r.removed, 0)
  assert.equal(r.failed.length, 3)
  // 每个 item：首次 1 次 + 冲突重试 1 次 = 2 次；共 3 项 = 6 次，绝不无限循环
  assert.equal(delCalls(calls).length, 6)
  assert.ok(listScopes.length >= 3 && listScopes.every((v) => v === 10))
  assert.ok(delCalls(calls).every((c) => c[3].expectedFamilyId === 10 && Number.isInteger(c[3].baseVersion) && c[3].baseVersion >= 100))
})
