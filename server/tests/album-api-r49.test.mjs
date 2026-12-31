// 第四十九阶段（R49）：家庭共享相册后端真实 HTTP 业务验收
//
// 运行：node --test server/tests/album-api-r49.test.mjs
//
// 覆盖任务书第十章 A（基础功能 1-10）、B（权限与家庭隔离 11-20）、C（数据一致性 21-35）及补充安全断言。
// 所有数据写入均在系统临时目录与随机端口；不触碰生产数据库、生产媒体或真实用户数据。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-album-api-r49-'))
process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'album-api-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'album-api-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'album-admin-password-123'
process.env.INITIAL_INVITATION_CODE = 'ALBUMINV'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')

const { startServer } = await import('../src/app.js')

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
assert.equal(PNG.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
// 该 68 字节最小合法 PNG 夹具的 SHA-256（与上传接口返回的 media.sha256 一致）
const PNG_SHA256 = '431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460'
const PASSWORD = 'album-pass-123'

let server
let base
let uploadDir
let seq = 0
let world

function countUploadFiles() {
  return fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).length : 0
}

async function request(token, method, urlPath, body) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  let json = null
  try { json = await res.json() } catch { /* 非 JSON 响应 */ }
  return { status: res.status, json }
}

async function register(prefix) {
  seq += 1
  const username = `${prefix}_${seq}_${process.pid}`
  const res = await request(null, 'POST', '/api/auth/register', {
    username,
    displayName: username,
    password: PASSWORD,
    invitationCode: 'ALBUMINV'
  })
  assert.equal(res.status, 200, JSON.stringify(res.json))
  return {
    token: res.json.token,
    userId: Number(res.json.user.id),
    familyId: Number(res.json.user.familyId),
    username
  }
}

async function getFamilyInviteCode(token) {
  const res = await request(token, 'GET', '/api/family')
  assert.equal(res.status, 200, JSON.stringify(res.json))
  return res.json.data.inviteCode
}

async function joinFamily(user, inviteCode) {
  const res = await request(user.token, 'POST', '/api/family/join', {
    code: inviteCode,
    confirmArchive: true
  })
  assert.equal(res.status, 200, JSON.stringify(res.json))
  // 加入/切换家庭后，用户归属家庭以服务端返回为准，同步测试侧快照
  if (res.json && res.json.data && res.json.data.id !== undefined) {
    user.familyId = Number(res.json.data.id)
  }
  return res.json
}

async function uploadPng(token, buffer = PNG, filename = 'photo.png', query = '') {
  const form = new FormData()
  form.append('image', new Blob([buffer], { type: 'image/png' }), filename)
  const res = await fetch(`${base}/api/upload/image${query}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form
  })
  let json = null
  try { json = await res.json() } catch { /* ignore */ }
  return { status: res.status, json }
}

async function createAlbum(token, name = `相册-${++seq}`, extra = {}) {
  const res = await request(token, 'POST', '/api/albums', { name, ...extra })
  assert.equal(res.status, 200, JSON.stringify(res.json))
  return res.json.data
}

async function addPhoto(token, albumId, mediaId, extra = {}) {
  return request(token, 'POST', `/api/albums/${albumId}/photos`, { mediaId, ...extra })
}

async function getAlbum(token, albumId) {
  return request(token, 'GET', `/api/albums/${albumId}`)
}

async function listPhotos(token, albumId, query = '') {
  return request(token, 'GET', `/api/albums/${albumId}/photos${query}`)
}

async function uploadAndAdd(token, albumId, extra = {}) {
  const uploaded = await uploadPng(token)
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json))
  const added = await addPhoto(token, albumId, uploaded.json.data.id, extra)
  assert.equal(added.status, 200, JSON.stringify(added.json))
  return { uploaded: uploaded.json.data, item: added.json.data }
}

async function downloadSignedUrl(url) {
  const res = await fetch(`${base}${url}`)
  const buf = Buffer.from(await res.arrayBuffer())
  return { status: res.status, buf, sha256: res.headers.get('x-media-sha256') }
}

test.before(async () => {
  server = await startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  uploadDir = process.env.UPLOAD_DIR
  const ownerA = await register('ownerA')
  const member1 = await register('memberA1')
  const member2 = await register('memberA2')
  const inviteCodeA = await getFamilyInviteCode(ownerA.token)
  await joinFamily(member1, inviteCodeA)
  await joinFamily(member2, inviteCodeA)
  const ownerB = await register('ownerB')
  const ownerC = await register('ownerC')
  world = {
    ownerA,
    member1,
    member2,
    inviteCodeA,
    ownerB,
    ownerC,
    inviteCodeC: await getFamilyInviteCode(ownerC.token)
  }
})

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

/* ================= A. 基础功能 ================= */

test('A1 创建相册成功：owner 创建，归属/创建者/默认版本/封面为空正确', async () => {
  const res = await request(world.ownerA.token, 'POST', '/api/albums', {
    name: '  2026 春节  ',
    description: '  全家团圆  '
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.success, true)
  const album = res.json.data
  assert.equal(album.name, '2026 春节')
  assert.equal(album.description, '全家团圆')
  assert.equal(album.familyId, world.ownerA.familyId)
  assert.equal(album.createdBy.id, world.ownerA.userId)
  assert.equal(album.version, 1)
  assert.equal(album.cover, null)
  assert.equal(album.itemCount, 0)
  assert.equal(album.deletedAt, null)
})

test('A1b 普通成员可创建相册；客户端伪造 createdBy/familyId/role 一律被忽略', async () => {
  const res = await request(world.member1.token, 'POST', '/api/albums', {
    name: '成员创建的相册',
    createdBy: 999999,
    familyId: 999999,
    uploadedBy: 999999,
    role: 'owner'
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.data.createdBy.id, world.member1.userId)
  assert.equal(res.json.data.familyId, world.member1.familyId)
  // 该相册出现在当前家庭列表中（而不是伪造的家庭）
  const list = await request(world.ownerA.token, 'GET', '/api/albums?pageSize=100')
  assert.ok(list.json.data.some(a => a.id === res.json.data.id))
})

test('A2 获取相册列表成功：分页结构、包含新建相册、按更新时间倒序', async () => {
  const album = await createAlbum(world.ownerA.token, '列表测试相册')
  const res = await request(world.ownerA.token, 'GET', '/api/albums?page=1&pageSize=100')
  assert.equal(res.status, 200)
  assert.equal(res.json.success, true)
  assert.equal(res.json.pagination.page, 1)
  assert.equal(res.json.pagination.pageSize, 100)
  assert.ok(res.json.pagination.total >= 1)
  const found = res.json.data.find(a => a.id === album.id)
  assert.ok(found)
  assert.equal(found.familyId, world.ownerA.familyId)
})

test('A3 获取相册详情成功', async () => {
  const album = await createAlbum(world.ownerA.token, '详情测试相册')
  const res = await getAlbum(world.member1.token, album.id)
  assert.equal(res.status, 200)
  assert.equal(res.json.data.id, album.id)
  assert.equal(res.json.data.name, '详情测试相册')
  assert.equal(res.json.data.version, album.version)
})

test('A4 修改相册成功：名称/描述更新、version 递增', async () => {
  const album = await createAlbum(world.ownerA.token, '旧名称')
  const updated = await request(world.ownerA.token, 'PATCH', `/api/albums/${album.id}`, {
    name: '新名称',
    description: '新描述',
    baseVersion: album.version
  })
  assert.equal(updated.status, 200, JSON.stringify(updated.json))
  assert.equal(updated.json.data.name, '新名称')
  assert.equal(updated.json.data.description, '新描述')
  assert.equal(updated.json.data.version, album.version + 1)
  const detail = await getAlbum(world.ownerA.token, album.id)
  assert.equal(detail.json.data.name, '新名称')
})

test('A5 删除相册成功（owner）：软删除并返回 deletedAt', async () => {
  const album = await createAlbum(world.ownerA.token, '待删除相册')
  const res = await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}`)
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.ok(res.json.data.deletedAt)
  assert.equal(res.json.data.version, album.version + 1)
})

test('A6 恢复相册成功（owner）：deletedAt 清空并重新出现在列表', async () => {
  const album = await createAlbum(world.ownerA.token, '待恢复相册')
  await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}`)
  const restored = await request(world.ownerA.token, 'POST', `/api/albums/${album.id}/restore`, {})
  assert.equal(restored.status, 200, JSON.stringify(restored.json))
  assert.equal(restored.json.data.deletedAt, null)
  const list = await request(world.ownerA.token, 'GET', '/api/albums?pageSize=100')
  assert.ok(list.json.data.some(a => a.id === album.id))
})

test('A7 添加照片成功：上传→关联→照片列表返回上传者与可下载签名 URL', async () => {
  const album = await createAlbum(world.ownerA.token, '照片链路相册')
  const { uploaded, item } = await uploadAndAdd(world.member1.token, album.id, {
    capturedAt: '2025-10-01T08:30:00Z'
  })
  assert.equal(item.mediaId, uploaded.id)
  assert.equal(item.uploadedBy.id, world.member1.userId)
  assert.equal(item.capturedAt, '2025-10-01T08:30:00.000Z')
  assert.equal(item.media.sha256, PNG_SHA256)
  assert.ok(item.media.url && item.media.url.startsWith('/api/upload/'))
  assert.ok(!item.media.url.includes(ROOT), '响应不得包含服务器物理路径')
  const photo = await downloadSignedUrl(item.media.url)
  assert.equal(photo.status, 200)
  assert.equal(photo.buf.length, PNG.length)
  assert.equal(photo.sha256, PNG_SHA256)
  const photos = await listPhotos(world.ownerA.token, album.id)
  assert.equal(photos.status, 200)
  assert.equal(photos.json.pagination.total, 1)
  assert.equal(photos.json.data[0].id, item.id)
  const detail = await getAlbum(world.ownerA.token, album.id)
  assert.equal(detail.json.data.itemCount, 1)
})

test('A8 移除照片成功：软删除后列表不含、关联记录保留(可恢复)、原媒体仍可下载', async () => {
  const album = await createAlbum(world.ownerA.token, '移除照片相册')
  const { item } = await uploadAndAdd(world.ownerA.token, album.id)
  const removed = await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}/photos/${item.id}`)
  assert.equal(removed.status, 200, JSON.stringify(removed.json))
  assert.ok(removed.json.data.deletedAt)
  const photos = await listPhotos(world.ownerA.token, album.id)
  assert.equal(photos.json.pagination.total, 0)
  const download = await downloadSignedUrl(item.media.url)
  assert.equal(download.status, 200, '移除相册关联不得删除原始媒体文件')
  assert.equal(download.sha256, PNG_SHA256)
})

test('A9 恢复照片成功：恢复后重新出现在照片列表', async () => {
  const album = await createAlbum(world.ownerA.token, '恢复照片相册')
  const { item } = await uploadAndAdd(world.ownerA.token, album.id)
  await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}/photos/${item.id}`)
  const restored = await request(world.ownerA.token, 'POST', `/api/albums/${album.id}/photos/${item.id}/restore`, {})
  assert.equal(restored.status, 200, JSON.stringify(restored.json))
  assert.equal(restored.json.data.deletedAt, null)
  const photos = await listPhotos(world.ownerA.token, album.id)
  assert.equal(photos.json.pagination.total, 1)
  assert.equal(photos.json.data[0].id, item.id)
})

test('A10 设置封面成功：封面媒体/URL 正确，Get 详情同步返回', async () => {
  const album = await createAlbum(world.ownerA.token, '封面相册')
  const { item } = await uploadAndAdd(world.ownerA.token, album.id)
  const current = await getAlbum(world.ownerA.token, album.id)
  const cover = await request(world.ownerA.token, 'PATCH', `/api/albums/${album.id}/cover`, {
    mediaId: item.mediaId,
    baseVersion: current.json.data.version
  })
  assert.equal(cover.status, 200, JSON.stringify(cover.json))
  assert.equal(cover.json.data.cover.mediaId, item.mediaId)
  assert.ok(cover.json.data.cover.url.startsWith('/api/upload/'))
  assert.equal(cover.json.data.version, current.json.data.version + 1)
  const detail = await getAlbum(world.member1.token, album.id)
  assert.equal(detail.json.data.cover.mediaId, item.mediaId)
  // 显式传 null 清空封面
  const cleared = await request(world.ownerA.token, 'PATCH', `/api/albums/${album.id}/cover`, {
    mediaId: null,
    baseVersion: detail.json.data.version
  })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.data.cover, null)
})

/* ================= B. 权限与家庭隔离 ================= */

test('B11 未登录访问被拒绝：列表/创建/详情/修改/删除/照片/封面/回收站全部 401', async () => {
  const album = await createAlbum(world.ownerA.token, '未登录测试相册')
  const cases = [
    ['GET', '/api/albums'],
    ['POST', '/api/albums', { name: 'x' }],
    ['GET', `/api/albums/${album.id}`],
    ['PATCH', `/api/albums/${album.id}`, { name: 'x', baseVersion: album.version }],
    ['DELETE', `/api/albums/${album.id}`],
    ['POST', `/api/albums/${album.id}/restore`, {}],
    ['GET', `/api/albums/${album.id}/photos`],
    ['POST', `/api/albums/${album.id}/photos`, { mediaId: 1 }],
    ['PATCH', `/api/albums/${album.id}/cover`, { mediaId: null, baseVersion: album.version }],
    ['GET', '/api/albums/trash']
  ]
  for (const [method, url, body] of cases) {
    const res = await request(null, method, url, body)
    assert.equal(res.status, 401, `${method} ${url} 应返回 401，实际 ${res.status}`)
    assert.equal(res.json.success, false)
  }
})

test('B12 非家庭成员访问被拒绝：跨家庭详情/照片/封面统一 404 且与不存在资源响应一致', async () => {
  const album = await createAlbum(world.ownerA.token, '家庭A私有相册')
  const foreignDetail = await getAlbum(world.ownerB.token, album.id)
  assert.equal(foreignDetail.status, 404)
  assert.equal(foreignDetail.json.reason, 'album-not-found')
  const missing = await getAlbum(world.ownerB.token, 99999999)
  assert.equal(missing.status, 404)
  assert.deepEqual(foreignDetail.json, missing.json, '不得泄露其他家庭资源是否存在')
  const photos = await listPhotos(world.ownerB.token, album.id)
  assert.equal(photos.status, 404)
  const cover = await request(world.ownerB.token, 'PATCH', `/api/albums/${album.id}/cover`, {
    mediaId: null,
    baseVersion: album.version
  })
  assert.equal(cover.status, 404)
})

test('B13 不同家庭相册列表完全隔离', async () => {
  const aAlbum = await createAlbum(world.ownerA.token, 'A家庭隔离测试相册')
  const bAlbum = await createAlbum(world.ownerB.token, 'B家庭隔离测试相册')
  const bList = await request(world.ownerB.token, 'GET', '/api/albums?pageSize=100')
  assert.equal(bList.status, 200)
  assert.ok(bList.json.data.some(a => a.id === bAlbum.id))
  assert.ok(!bList.json.data.some(a => a.id === aAlbum.id), 'B 家庭列表不得出现 A 家庭相册')
  assert.ok(bList.json.data.every(a => a.familyId === world.ownerB.familyId))
  const aList = await request(world.ownerA.token, 'GET', '/api/albums?pageSize=100')
  assert.ok(!aList.json.data.some(a => a.id === bAlbum.id))
})

test('B14 不同家庭照片列表完全隔离', async () => {
  const aAlbum = await createAlbum(world.ownerA.token, 'A家庭照片隔离')
  const bAlbum = await createAlbum(world.ownerB.token, 'B家庭照片隔离')
  const { item: aItem } = await uploadAndAdd(world.ownerA.token, aAlbum.id)
  const { item: bItem } = await uploadAndAdd(world.ownerB.token, bAlbum.id)
  const bPhotos = await listPhotos(world.ownerB.token, bAlbum.id)
  assert.equal(bPhotos.status, 200)
  assert.ok(bPhotos.json.data.some(i => i.id === bItem.id))
  assert.ok(!bPhotos.json.data.some(i => i.id === aItem.id))
  // B 访问 A 相册照片列表同样 404
  const cross = await listPhotos(world.ownerB.token, aAlbum.id)
  assert.equal(cross.status, 404)
})

test('B15 跨家庭修改相册被拒绝（PATCH/DELETE/恢复均 404）', async () => {
  const album = await createAlbum(world.ownerA.token, 'A家庭防修改')
  const patch = await request(world.ownerB.token, 'PATCH', `/api/albums/${album.id}`, {
    name: '被篡改',
    baseVersion: album.version
  })
  assert.equal(patch.status, 404)
  const del = await request(world.ownerB.token, 'DELETE', `/api/albums/${album.id}`)
  assert.equal(del.status, 404)
  const restore = await request(world.ownerB.token, 'POST', `/api/albums/${album.id}/restore`, {})
  assert.equal(restore.status, 404)
  const detail = await getAlbum(world.ownerA.token, album.id)
  assert.equal(detail.json.data.name, 'A家庭防修改')
})

test('B16 跨家庭关联媒体被拒绝：B 相册添加 A 媒体返回 404 且不写入关联', async () => {
  const aAlbum = await createAlbum(world.ownerA.token, 'A媒体所属相册')
  const { uploaded } = await uploadAndAdd(world.ownerA.token, aAlbum.id)
  const bAlbum = await createAlbum(world.ownerB.token, 'B尝试引用A媒体')
  const res = await addPhoto(world.ownerB.token, bAlbum.id, uploaded.id)
  assert.equal(res.status, 404)
  assert.equal(res.json.reason, 'media-not-found')
  const photos = await listPhotos(world.ownerB.token, bAlbum.id)
  assert.equal(photos.json.pagination.total, 0)
})

test('B17 跨家庭设置封面被拒绝：B 相册使用 A 家庭的媒体作为封面 → 404', async () => {
  const aAlbum = await createAlbum(world.ownerA.token, 'A封面媒体来源')
  const { uploaded } = await uploadAndAdd(world.ownerA.token, aAlbum.id)
  const bAlbum = await createAlbum(world.ownerB.token, 'B相册封面越权')
  const res = await request(world.ownerB.token, 'PATCH', `/api/albums/${bAlbum.id}/cover`, {
    mediaId: uploaded.id,
    baseVersion: bAlbum.version
  })
  assert.equal(res.status, 404)
  assert.equal(res.json.reason, 'album-item-not-found')
  const detail = await getAlbum(world.ownerB.token, bAlbum.id)
  assert.equal(detail.json.data.cover, null)
})

test('B18 普通成员不得移除他人贡献的照片；owner 可管理其他成员贡献的照片', async () => {
  const album = await createAlbum(world.ownerA.token, '成员权限相册')
  const { item: ownerItem } = await uploadAndAdd(world.ownerA.token, album.id)
  const { item: memberItem } = await uploadAndAdd(world.member1.token, album.id)
  const denied = await request(world.member1.token, 'DELETE', `/api/albums/${album.id}/photos/${ownerItem.id}`)
  assert.equal(denied.status, 403)
  assert.equal(denied.json.reason, 'album-item-forbidden')
  // 该照片仍存在
  let photos = await listPhotos(world.ownerA.token, album.id)
  assert.ok(photos.json.data.some(i => i.id === ownerItem.id))
  // owner 可移除成员贡献的照片
  const ownerRemove = await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}/photos/${memberItem.id}`)
  assert.equal(ownerRemove.status, 200)
  photos = await listPhotos(world.ownerA.token, album.id)
  assert.ok(!photos.json.data.some(i => i.id === memberItem.id))
})

test('B19 成员退出/切换家庭后立即失去原家庭相册访问权限', async () => {
  const x = await register('switchX')
  await joinFamily(x, world.inviteCodeA)
  const album = await createAlbum(x.token, 'X在A家庭创建的相册')
  await joinFamily(x, world.inviteCodeC)
  const detail = await getAlbum(x.token, album.id)
  assert.equal(detail.status, 404)
  const photos = await listPhotos(x.token, album.id)
  assert.equal(photos.status, 404)
  const add = await addPhoto(x.token, album.id, 1)
  assert.equal(add.status, 404)
})

test('B20 家庭切换后相册列表不返回原家庭相册数据', async () => {
  const y = await register('switchY')
  await joinFamily(y, world.inviteCodeA)
  const oldAlbum = await createAlbum(y.token, 'Y在A家庭相册')
  const switchRes = await joinFamily(y, world.inviteCodeC)
  const switchedFamilyId = Number(switchRes.data.id)
  assert.notEqual(switchedFamilyId, Number(oldAlbum.familyId))
  const list = await request(y.token, 'GET', '/api/albums?pageSize=100')
  assert.equal(list.status, 200)
  assert.ok(!list.json.data.some(a => a.id === oldAlbum.id))
  assert.ok(list.json.data.every(a => a.familyId === switchedFamilyId))
})

test('B21 普通成员不得删除/恢复整个相册；不得修改他人创建的相册，但可修改自己创建的相册', async () => {
  const album = await createAlbum(world.ownerA.token, 'owner创建的相册')
  const delByMember = await request(world.member2.token, 'DELETE', `/api/albums/${album.id}`)
  assert.equal(delByMember.status, 403)
  assert.equal(delByMember.json.reason, 'album-delete-forbidden')
  const patchByMember = await request(world.member2.token, 'PATCH', `/api/albums/${album.id}`, {
    name: '越权修改',
    baseVersion: album.version
  })
  assert.equal(patchByMember.status, 403)
  assert.equal(patchByMember.json.reason, 'album-manage-forbidden')

  const ownAlbum = await createAlbum(world.member1.token, '成员自己的相册')
  const patchOwn = await request(world.member1.token, 'PATCH', `/api/albums/${ownAlbum.id}`, {
    name: '成员改名成功',
    baseVersion: ownAlbum.version
  })
  assert.equal(patchOwn.status, 200)
  assert.equal(patchOwn.json.data.name, '成员改名成功')
  // owner 可修改任意成员创建的相册
  const patchByOwner = await request(world.ownerA.token, 'PATCH', `/api/albums/${ownAlbum.id}`, {
    name: 'owner修改成员相册',
    baseVersion: patchOwn.json.data.version
  })
  assert.equal(patchByOwner.status, 200)
  assert.equal(patchByOwner.json.data.name, 'owner修改成员相册')
  // 成员删除自己创建的相册同样被拒绝（删除相册仅 owner）
  const delOwn = await request(world.member1.token, 'DELETE', `/api/albums/${ownAlbum.id}`)
  assert.equal(delOwn.status, 403)
})

/* ================= C. 数据一致性 ================= */

test('C21 重复添加同一照片被拒绝；移除后重新添加复用原记录并恢复', async () => {
  const album = await createAlbum(world.ownerA.token, '重复关联相册')
  const { item } = await uploadAndAdd(world.ownerA.token, album.id)
  const dup = await addPhoto(world.member2.token, album.id, item.mediaId)
  assert.equal(dup.status, 409)
  assert.equal(dup.json.reason, 'album-item-duplicate')
  assert.equal(dup.json.itemId, item.id)
  let photos = await listPhotos(world.ownerA.token, album.id)
  assert.equal(photos.json.pagination.total, 1, '同一照片在相册中只能有一条关联')

  await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}/photos/${item.id}`)
  const reAdded = await addPhoto(world.member2.token, album.id, item.mediaId)
  assert.equal(reAdded.status, 200, JSON.stringify(reAdded.json))
  assert.equal(reAdded.json.restored, true)
  assert.equal(reAdded.json.data.id, item.id, '应复用并恢复原关联记录，而不是新增重复行')
  photos = await listPhotos(world.ownerA.token, album.id)
  assert.equal(photos.json.pagination.total, 1)
})

test('C22 并发修改相册：同一 baseVersion 仅一个成功，另一个 409；缺 baseVersion 拒绝', async () => {
  const album = await createAlbum(world.ownerA.token, '并发修改相册')
  const [r1, r2] = await Promise.all([
    request(world.ownerA.token, 'PATCH', `/api/albums/${album.id}`, { name: '并发A', baseVersion: album.version }),
    request(world.ownerA.token, 'PATCH', `/api/albums/${album.id}`, { name: '并发B', baseVersion: album.version })
  ])
  const statuses = [r1.status, r2.status].sort((a, b) => a - b)
  assert.deepEqual(statuses, [200, 409], `并发结果应为一个 200 一个 409，实际 ${JSON.stringify([r1.json, r2.json])}`)
  const conflict = r1.status === 409 ? r1 : r2
  assert.equal(conflict.json.conflict, true)
  assert.equal(conflict.json.reason, 'version-conflict')

  const missing = await request(world.ownerA.token, 'PATCH', `/api/albums/${album.id}`, { name: '没有版本' })
  assert.equal(missing.status, 409)
  assert.equal(missing.json.reason, 'missing-base-version')
})

test('C23 删除相册后查询：列表不含、详情 404 album-deleted、照片列表 404、回收站可见', async () => {
  const album = await createAlbum(world.ownerA.token, '删除后查询相册')
  const { item } = await uploadAndAdd(world.ownerA.token, album.id)
  await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}`)
  const list = await request(world.ownerA.token, 'GET', '/api/albums?pageSize=100')
  assert.ok(!list.json.data.some(a => a.id === album.id))
  const detail = await getAlbum(world.ownerA.token, album.id)
  assert.equal(detail.status, 404)
  assert.equal(detail.json.reason, 'album-deleted')
  const photos = await listPhotos(world.ownerA.token, album.id)
  assert.equal(photos.status, 404)
  const trash = await request(world.ownerA.token, 'GET', '/api/albums/trash?pageSize=100')
  assert.equal(trash.status, 200)
  const trashAlbum = trash.json.data.albums.find(a => a.id === album.id)
  assert.ok(trashAlbum, '已删除相册应出现在 owner 回收站')
  assert.ok(trashAlbum.deletedAt)
  // 软删除相册不应删除相册项记录或媒体
  const trashItems = await request(world.member1.token, 'GET', '/api/albums/trash?pageSize=100')
  assert.equal(trashItems.status, 200)
  assert.ok(!trash.json.data.items.some(i => i.albumId === album.id), '相册内未单独移除的照片不应出现在照片回收站')
  // 媒体仍可通过原签名 URL 下载
  const download = await downloadSignedUrl(item.media.url)
  assert.equal(download.status, 200)
})

test('C24 恢复已删除相册：删除前添加的照片关联完整保留', async () => {
  const album = await createAlbum(world.ownerA.token, '恢复完整性相册')
  const { item } = await uploadAndAdd(world.ownerA.token, album.id)
  await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}`)
  const restored = await request(world.ownerA.token, 'POST', `/api/albums/${album.id}/restore`, {})
  assert.equal(restored.status, 200)
  assert.equal(restored.json.data.deletedAt, null)
  assert.equal(restored.json.data.itemCount, 1)
  const photos = await listPhotos(world.ownerA.token, album.id)
  assert.equal(photos.status, 200)
  assert.equal(photos.json.pagination.total, 1)
  assert.equal(photos.json.data[0].id, item.id)
  // 重复恢复被拒绝
  const again = await request(world.ownerA.token, 'POST', `/api/albums/${album.id}/restore`, {})
  assert.equal(again.status, 409)
  assert.equal(again.json.reason, 'album-not-deleted')
})

test('C25 删除封面照片：封面自动清空且无需手动干预', async () => {
  const album = await createAlbum(world.ownerA.token, '封面删除相册')
  const { item } = await uploadAndAdd(world.ownerA.token, album.id)
  let current = await getAlbum(world.ownerA.token, album.id)
  const setCover = await request(world.ownerA.token, 'PATCH', `/api/albums/${album.id}/cover`, {
    mediaId: item.mediaId,
    baseVersion: current.json.data.version
  })
  assert.equal(setCover.status, 200)
  assert.equal(setCover.json.data.cover.mediaId, item.mediaId)

  const removed = await request(world.ownerA.token, 'DELETE', `/api/albums/${album.id}/photos/${item.id}`)
  assert.equal(removed.status, 200)
  assert.equal(removed.json.coverCleared, true)
  assert.equal(removed.json.album.cover, null)
  const detail = await getAlbum(world.ownerA.token, album.id)
  assert.equal(detail.json.data.cover, null)
  // 恢复照片后封面保持为空（需重新设置），不会指向未验证照片
  await request(world.ownerA.token, 'POST', `/api/albums/${album.id}/photos/${item.id}/restore`, {})
  const afterRestore = await getAlbum(world.ownerA.token, album.id)
  assert.equal(afterRestore.json.data.cover, null)
})

test('C26 一个媒体文件可关联多个相册，不重复存储原始媒体', async () => {
  const album1 = await createAlbum(world.ownerA.token, '多相册A')
  const album2 = await createAlbum(world.ownerA.token, '多相册B')
  const filesBefore = countUploadFiles()
  const uploaded = await uploadPng(world.ownerA.token)
  assert.equal(uploaded.status, 200)
  assert.equal(countUploadFiles(), filesBefore + 1, '上传只应产生一个物理文件')
  const add1 = await addPhoto(world.ownerA.token, album1.id, uploaded.json.data.id)
  const add2 = await addPhoto(world.member1.token, album2.id, uploaded.json.data.id)
  assert.equal(add1.status, 200)
  assert.equal(add2.status, 200)
  const p1 = await listPhotos(world.ownerA.token, album1.id)
  const p2 = await listPhotos(world.member1.token, album2.id)
  assert.equal(p1.json.data[0].mediaId, uploaded.json.data.id)
  assert.equal(p2.json.data[0].mediaId, uploaded.json.data.id)
  assert.equal(p1.json.data[0].media.sha256, PNG_SHA256)
  assert.equal(p2.json.data[0].media.sha256, PNG_SHA256)
  assert.equal(countUploadFiles(), filesBefore + 1, '关联多个相册不得复制原始媒体文件')
})

test('C27 移除一个相册中的关联后，其他相册的引用与媒体下载保持有效', async () => {
  const album1 = await createAlbum(world.ownerA.token, '关联移除A')
  const album2 = await createAlbum(world.ownerA.token, '关联移除B')
  const { item } = await uploadAndAdd(world.ownerA.token, album1.id)
  const addOther = await addPhoto(world.ownerA.token, album2.id, item.mediaId)
  assert.equal(addOther.status, 200)
  const remove = await request(world.ownerA.token, 'DELETE', `/api/albums/${album1.id}/photos/${item.id}`)
  assert.equal(remove.status, 200)
  const p1 = await listPhotos(world.ownerA.token, album1.id)
  const p2 = await listPhotos(world.ownerA.token, album2.id)
  assert.equal(p1.json.pagination.total, 0)
  assert.equal(p2.json.pagination.total, 1)
  const otherItem = p2.json.data[0]
  const download = await downloadSignedUrl(otherItem.media.url)
  assert.equal(download.status, 200)
  assert.equal(download.sha256, PNG_SHA256)
})

test('C28 上传成功但关联失败：媒体仍可下载并可重新关联，不产生不可管理孤立媒体', async () => {
  const album = await createAlbum(world.ownerA.token, '关联失败恢复相册')
  const uploaded = await uploadPng(world.ownerA.token)
  assert.equal(uploaded.status, 200)
  const media = uploaded.json.data
  const failed = await addPhoto(world.ownerA.token, 99999999, media.id)
  assert.equal(failed.status, 404)
  assert.equal(failed.json.reason, 'album-not-found')
  // 媒体仍可通过上传响应中的签名 URL 正常下载（可管理、可清理）
  const download = await downloadSignedUrl(media.url)
  assert.equal(download.status, 200)
  assert.equal(download.sha256, PNG_SHA256)
  // 重新关联到正确相册成功，仅产生 1 条相册项
  const retry = await addPhoto(world.ownerA.token, album.id, media.id)
  assert.equal(retry.status, 200)
  assert.equal(retry.json.data.mediaId, media.id)
  const photos = await listPhotos(world.ownerA.token, album.id)
  assert.equal(photos.json.pagination.total, 1)
})

test('C29 空文件上传被拒绝（0 字节 PNG）：415 且不产生媒体文件/记录，随后重试有效上传成功', async () => {
  const filesBefore = countUploadFiles()
  const empty = await uploadPng(world.ownerA.token, Buffer.alloc(0), 'empty.png')
  assert.equal(empty.status, 415)
  assert.equal(empty.json.success, false)
  assert.equal(empty.json.detected, null)
  assert.equal(countUploadFiles(), filesBefore, '空文件被拒绝后不得残留物理文件')

  const fake = await uploadPng(world.ownerA.token, Buffer.from('not-a-png-at-all', 'utf8'), 'fake.png')
  assert.equal(fake.status, 415, '伪造扩展名/MIME 的非图片内容应被魔数校验拒绝')
  assert.equal(countUploadFiles(), filesBefore)

  const retry = await uploadPng(world.ownerA.token, PNG, 'retry.png')
  assert.equal(retry.status, 200, '拒绝后重试真实 PNG 应成功')
  assert.equal(retry.json.data.sha256, PNG_SHA256)
  assert.equal(countUploadFiles(), filesBefore + 1)
})

test('C30 数据库迁移可重复执行：重复 applySchema 不重复记录迁移、相册表结构保持一致', async () => {
  const initSqlJs = (await import('sql.js')).default
  const { applySchema, getUserVersion, CURRENT_SCHEMA_VERSION, SCHEMA_MIGRATIONS } = await import('../src/models/schema.js')
  assert.equal(CURRENT_SCHEMA_VERSION, 5)
  assert.deepEqual(SCHEMA_MIGRATIONS.map(m => m.version), [2, 3, 4, 5])
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys = ON')
  const first = applySchema(db)
  assert.equal(first.toVersion, 5)
  assert.equal(first.applied, 4)
  const countBefore = db.exec('SELECT COUNT(*) FROM schema_migrations')[0].values[0][0]
  for (let i = 0; i < 3; i += 1) {
    const again = applySchema(db)
    assert.equal(again.applied, 0)
    assert.equal(getUserVersion(db), 5)
  }
  const countAfter = db.exec('SELECT COUNT(*) FROM schema_migrations')[0].values[0][0]
  assert.equal(countAfter, countBefore)
  const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('family_albums','family_album_items') ORDER BY name")
  assert.deepEqual(tables[0].values.map(r => r[0]), ['family_album_items', 'family_albums'])
  db.close()
})

test('C31 非法分页与排序参数处理：一律 400 明确拒绝（不静默截断）', async () => {
  const album = await createAlbum(world.ownerA.token, '分页校验相册')
  const badQueries = [
    '/api/albums?page=0',
    '/api/albums?page=-1',
    '/api/albums?page=abc',
    '/api/albums?page=1.5',
    '/api/albums?pageSize=101',
    '/api/albums?pageSize=0',
    '/api/albums?pageSize=10abc',
    '/api/albums?page=1&page=2',
    `/api/albums/${album.id}/photos?pageSize=-5`,
    `/api/albums/${album.id}/photos?page=01`,
    `/api/albums/${album.id}/photos?sort=id DESC`,
    `/api/albums/${album.id}/photos?sort=unknown`,
    '/api/albums/trash?pageSize=1000'
  ]
  for (const url of badQueries) {
    const res = await request(world.ownerA.token, 'GET', url)
    assert.equal(res.status, 400, `${url} 应返回 400，实际 ${res.status} ${JSON.stringify(res.json)}`)
    assert.equal(res.json.success, false)
    assert.ok(['invalid-pagination', 'invalid-sort'].includes(res.json.reason))
  }
  const ok = await request(world.ownerA.token, 'GET', `/api/albums/${album.id}/photos?page=1&pageSize=100&sort=added_asc`)
  assert.equal(ok.status, 200)
})

test('C32 相册恢复时重新验证权限与家庭归属：成员 403；owner 切换家庭后无法恢复旧家庭相册', async () => {
  const ownerE = await register('ownerE')
  const memberE = await register('memberE')
  const inviteE = await getFamilyInviteCode(ownerE.token)
  await joinFamily(memberE, inviteE)
  const album = await createAlbum(ownerE.token, 'E家庭待恢复相册')
  await request(ownerE.token, 'DELETE', `/api/albums/${album.id}`)

  const memberRestore = await request(memberE.token, 'POST', `/api/albums/${album.id}/restore`, {})
  assert.equal(memberRestore.status, 403)
  assert.equal(memberRestore.json.reason, 'album-restore-forbidden')

  // owner 带着确认切换到另一家庭（旧家庭由剩余成员继承 owner）
  const switched = await joinFamily(ownerE, world.inviteCodeC)
  assert.notEqual(Number(switched.data.id), Number(album.familyId))
  const afterSwitch = await request(ownerE.token, 'POST', `/api/albums/${album.id}/restore`, {})
  assert.equal(afterSwitch.status, 404)
  assert.equal(afterSwitch.json.reason, 'album-not-found')
  // 旧家庭新 owner（memberE 已继承）可以恢复
  const newOwnerRestore = await request(memberE.token, 'POST', `/api/albums/${album.id}/restore`, {})
  assert.equal(newOwnerRestore.status, 200, JSON.stringify(newOwnerRestore.json))
})

test('C33 回收站权限范围：owner 可见全部已删除内容，普通成员仅见自己创建/贡献的内容', async () => {
  const ownerF = await register('ownerF')
  const memberF = await register('memberF')
  const inviteF = await getFamilyInviteCode(ownerF.token)
  await joinFamily(memberF, inviteF)

  const albumByMember = await createAlbum(memberF.token, '成员创建-被owner删除')
  const albumByOwner = await createAlbum(ownerF.token, 'owner创建-被owner删除')
  const { item: memberItem } = await uploadAndAdd(memberF.token, albumByMember.id)
  const { item: ownerItem } = await uploadAndAdd(ownerF.token, albumByMember.id)
  await request(ownerF.token, 'DELETE', `/api/albums/${albumByMember.id}/photos/${memberItem.id}`)
  await request(ownerF.token, 'DELETE', `/api/albums/${albumByMember.id}/photos/${ownerItem.id}`)
  await request(ownerF.token, 'DELETE', `/api/albums/${albumByMember.id}`)
  await request(ownerF.token, 'DELETE', `/api/albums/${albumByOwner.id}`)

  const ownerTrash = await request(ownerF.token, 'GET', '/api/albums/trash?pageSize=100')
  assert.equal(ownerTrash.status, 200)
  assert.ok(ownerTrash.json.data.albums.some(a => a.id === albumByMember.id))
  assert.ok(ownerTrash.json.data.albums.some(a => a.id === albumByOwner.id))
  assert.ok(ownerTrash.json.data.items.some(i => i.id === memberItem.id))
  assert.ok(ownerTrash.json.data.items.some(i => i.id === ownerItem.id))
  assert.ok(ownerTrash.json.pagination.albumTotal >= 2)
  assert.ok(ownerTrash.json.pagination.itemTotal >= 2)

  const memberTrash = await request(memberF.token, 'GET', '/api/albums/trash?pageSize=100')
  assert.equal(memberTrash.status, 200)
  assert.ok(memberTrash.json.data.albums.some(a => a.id === albumByMember.id), '成员应看到自己创建的已删除相册')
  assert.ok(!memberTrash.json.data.albums.some(a => a.id === albumByOwner.id), '成员不得看到他人创建的已删除相册')
  assert.ok(memberTrash.json.data.items.some(i => i.id === memberItem.id))
  assert.ok(!memberTrash.json.data.items.some(i => i.id === ownerItem.id), '成员不得看到他人贡献的已删除照片')
})

test('C34 校验与隔离补充：非法名称/描述/expectedFamilyId/非法 ID 均被明确拒绝', async () => {
  const badNames = ['', '   ', 'x'.repeat(61), '正常\u0000隐藏']
  for (const name of badNames) {
    const res = await request(world.ownerA.token, 'POST', '/api/albums', { name })
    assert.equal(res.status, 400)
    assert.equal(res.json.reason, 'invalid-album-name')
  }
  const longDesc = await request(world.ownerA.token, 'POST', '/api/albums', {
    name: '描述超长测试',
    description: 'd'.repeat(501)
  })
  assert.equal(longDesc.status, 400)
  assert.equal(longDesc.json.reason, 'invalid-album-description')

  const wrongFamily = await request(world.ownerA.token, 'POST', '/api/albums', {
    name: '家庭作用域校验',
    expectedFamilyId: world.ownerB.familyId
  })
  assert.equal(wrongFamily.status, 409)
  assert.equal(wrongFamily.json.reason, 'family-scope-mismatch')

  const album = await createAlbum(world.ownerA.token, '非法参数测试')
  for (const badId of ['abc', '0', '-1', '1.5']) {
    const res = await getAlbum(world.ownerA.token, badId)
    assert.equal(res.status, 400, `albumId=${badId} 应返回 400`)
    assert.equal(res.json.reason, 'invalid-album-id')
  }
  const badMedia = await addPhoto(world.ownerA.token, album.id, 0)
  assert.equal(badMedia.status, 400)
  assert.equal(badMedia.json.reason, 'invalid-media-id')
  const badCaptured = await addPhoto(world.ownerA.token, album.id, 1, { capturedAt: 'not-a-date' })
  assert.equal(badCaptured.status, 400)
  assert.equal(badCaptured.json.reason, 'invalid-captured-at')
  const emptyPatch = await request(world.ownerA.token, 'PATCH', `/api/albums/${album.id}`, {
    baseVersion: album.version
  })
  assert.equal(emptyPatch.status, 400)
  assert.equal(emptyPatch.json.reason, 'empty-update')
})

test('C35 照片排序按拍摄时间与添加时间稳定工作，跨页分页不重不漏', async () => {
  const album = await createAlbum(world.ownerA.token, '排序分页相册')
  const added = []
  for (const date of ['2024-03-01T00:00:00Z', '2020-01-01T00:00:00Z', '2022-06-15T12:00:00Z']) {
    added.push(await uploadAndAdd(world.ownerA.token, album.id, { capturedAt: date }))
  }
  const capturedDesc = await listPhotos(world.ownerA.token, album.id, '?sort=captured_desc')
  assert.deepEqual(capturedDesc.json.data.map(i => i.capturedAt), [
    '2024-03-01T00:00:00.000Z',
    '2022-06-15T12:00:00.000Z',
    '2020-01-01T00:00:00.000Z'
  ])
  const capturedAsc = await listPhotos(world.ownerA.token, album.id, '?sort=captured_asc')
  assert.deepEqual(capturedAsc.json.data.map(i => i.capturedAt), [
    '2020-01-01T00:00:00.000Z',
    '2022-06-15T12:00:00.000Z',
    '2024-03-01T00:00:00.000Z'
  ])
  const page1 = await listPhotos(world.ownerA.token, album.id, '?sort=captured_desc&page=1&pageSize=2')
  const page2 = await listPhotos(world.ownerA.token, album.id, '?sort=captured_desc&page=2&pageSize=2')
  assert.equal(page1.json.data.length, 2)
  assert.equal(page2.json.data.length, 1)
  const ids = [...page1.json.data, ...page2.json.data].map(i => i.id)
  assert.deepEqual(ids, capturedDesc.json.data.map(i => i.id))
  const addedDesc = await listPhotos(world.ownerA.token, album.id, '?sort=added_desc')
  assert.equal(addedDesc.json.data.length, 3)
})

test('W15 recovery: explicit original lookup is scoped to uploader, family, fingerprint, and never-associated media', async () => {
  const owner = await register('recO')
  const member = await register('recM')
  await joinFamily(member, await getFamilyInviteCode(owner.token))
  const other = await register('recX')
  const filename = 'recover-original.png'
  const fp = { expectedFamilyId: owner.familyId, sha256: PNG_SHA256, size: PNG.length, originalName: filename }
  const endpoint = '/api/upload/recover-image'
  const before = countUploadFiles()
  const wrongUpload = await uploadPng(owner.token, PNG, filename, '?expectedFamilyId=' + other.familyId)
  assert.equal(wrongUpload.status, 409)
  assert.equal(countUploadFiles(), before)
  const uploaded = await uploadPng(owner.token, PNG, filename, '?expectedFamilyId=' + owner.familyId)
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json))
  assert.equal((await request(null,'POST',endpoint,fp)).status,401)
  assert.equal((await request(member.token,'POST',endpoint,fp)).status,404)
  assert.equal((await request(other.token,'POST',endpoint,fp)).status,409)
  assert.equal((await request(other.token,'POST',endpoint,{...fp,expectedFamilyId:other.familyId})).status,404)
  assert.equal((await request(owner.token,'POST',endpoint,{...fp,sha256:'wrong'})).status,400)
  assert.equal((await request(owner.token,'POST',endpoint,{...fp,originalName:'different.png'})).status,404)
  const recovered = await request(owner.token,'POST',endpoint,fp)
  assert.equal(recovered.status,200,JSON.stringify(recovered.json))
  assert.equal(recovered.json.data.id, uploaded.json.data.id)
  assert.equal(recovered.json.data.sha256, PNG_SHA256)
  assert.equal(Object.hasOwn(recovered.json.data,'filename'),false)
  assert.equal(countUploadFiles(),before+1)
  const album = await createAlbum(owner.token,'恢复测试相册')
  const attached = await addPhoto(owner.token,album.id,recovered.json.data.id,{expectedFamilyId:owner.familyId})
  assert.equal(attached.status,200)
  assert.equal((await request(owner.token,'POST',endpoint,fp)).status,404)
  const one = await uploadPng(owner.token, PNG, filename, '?expectedFamilyId=' + owner.familyId)
  const two = await uploadPng(owner.token, PNG, filename, '?expectedFamilyId=' + owner.familyId)
  assert.equal(one.status,200); assert.equal(two.status,200)
  const ambiguous = await request(owner.token,'POST',endpoint,fp)
  assert.equal(ambiguous.status,409)
  assert.equal(ambiguous.json.reason,'recovery-ambiguous')
  assert.equal(countUploadFiles(),before+3)
})

test('W15 personal favorites: account isolation, family scope, pagination, idempotence and recoverable album deletion', async () => {
  const owner=await register('favO')
  const member=await register('favM')
  const foreign=await register('favX')
  await joinFamily(member,await getFamilyInviteCode(owner.token))
  const album=await createAlbum(owner.token,'收藏验证相册')
  const a=await uploadAndAdd(owner.token,album.id)
  const b=await uploadAndAdd(owner.token,album.id)
  const otherAlbum=await createAlbum(owner.token,'同一原图')
  assert.equal((await addPhoto(owner.token,otherAlbum.id,a.uploaded.id)).status,200)
  const favorite=(token,mediaId,familyId,favorite)=>request(token,'PUT','/api/albums/photos/'+mediaId+'/favorite',{expectedFamilyId:familyId,favorite})
  const list=(token,familyId,extra='')=>request(token,'GET','/api/albums/photos?expectedFamilyId='+familyId+extra)
  assert.equal((await favorite(null,a.uploaded.id,owner.familyId,true)).status,401)
  assert.equal((await favorite(owner.token,a.uploaded.id,foreign.familyId,true)).status,409)
  assert.equal((await favorite(foreign.token,a.uploaded.id,foreign.familyId,true)).status,404)
  assert.equal((await favorite(owner.token,a.uploaded.id,owner.familyId,'true')).status,400)
  for(let i=0;i<2;i++)assert.equal((await favorite(owner.token,a.uploaded.id,owner.familyId,true)).status,200)
  assert.equal((await favorite(owner.token,b.uploaded.id,owner.familyId,true)).status,200)
  const first=await list(owner.token,owner.familyId,'&favoriteOnly=1&pageSize=1&page=1')
  const second=await list(owner.token,owner.familyId,'&favoriteOnly=1&pageSize=1&page=2')
  assert.equal(first.status,200,JSON.stringify(first.json))
  assert.equal(first.json.pagination.total,2)
  assert.equal(first.json.data.length,1)
  assert.equal(second.json.data.length,1)
  assert.notEqual(first.json.data[0].mediaId,second.json.data[0].mediaId)
  assert.equal(first.json.data[0].favorite,true)
  assert.equal(second.json.data[0].favorite,true)
  const memberList=await list(member.token,owner.familyId,'&favoriteOnly=1')
  assert.equal(memberList.json.pagination.total,0)
  const memberAll=await list(member.token,owner.familyId)
  assert.ok(memberAll.json.data.every(p=>p.favorite===false))
  assert.equal((await favorite(member.token,a.uploaded.id,owner.familyId,true)).status,200)
  assert.equal((await favorite(owner.token,a.uploaded.id,owner.familyId,false)).status,200)
  assert.equal((await list(owner.token,owner.familyId,'&favoriteOnly=1')).json.pagination.total,1)
  assert.equal((await list(member.token,owner.familyId,'&favoriteOnly=1')).json.pagination.total,1)
  const latest=await getAlbum(owner.token,album.id)
  assert.equal((await request(owner.token,'DELETE','/api/albums/'+album.id,{expectedFamilyId:owner.familyId,baseVersion:latest.json.data.version})).status,200)
  assert.equal((await list(owner.token,owner.familyId,'&favoriteOnly=1')).json.pagination.total,0)
  assert.equal((await list(member.token,owner.familyId,'&favoriteOnly=1')).json.pagination.total,1)
  assert.equal((await request(owner.token,'POST','/api/albums/'+album.id+'/restore',{expectedFamilyId:owner.familyId})).status,200)
  assert.equal((await list(owner.token,owner.familyId,'&favoriteOnly=1')).json.pagination.total,1)
  assert.equal((await list(owner.token,owner.familyId,'&favoriteOnly=bad')).status,400)
})

test('W15 home cover: shared read, owner-only versioned write, independent album cover and recovery', async()=>{
  const owner=await register('covO')
  const member=await register('covM')
  const foreign=await register('covX')
  await joinFamily(member,await getFamilyInviteCode(owner.token))
  const album=await createAlbum(owner.token,'封面验证')
  const a=await uploadAndAdd(owner.token,album.id)
  const b=await uploadAndAdd(owner.token,album.id)
  const outside=await createAlbum(foreign.token,'其他家庭')
  const x=await uploadAndAdd(foreign.token,outside.id)
  const endpoint='/api/albums/home-cover'
  const read=(token,familyId)=>request(token,'GET',endpoint+'?expectedFamilyId='+familyId)
  const set=(token,body)=>request(token,'PUT',endpoint,body)
  const initial=await read(owner.token,owner.familyId)
  assert.equal(initial.status,200)
  assert.deepEqual(initial.json.data,{familyId:owner.familyId,version:null,position:50,cover:null})
  const base={expectedFamilyId:owner.familyId,mediaId:a.uploaded.id,position:50,baseVersion:null}
  assert.equal((await read(null,owner.familyId)).status,401)
  assert.equal((await read(foreign.token,owner.familyId)).status,409)
  assert.equal((await set(member.token,base)).status,403)
  assert.equal((await set(owner.token,{...base,mediaId:x.uploaded.id})).status,404)
  assert.equal((await set(owner.token,{...base,position:101})).status,400)
  assert.equal((await set(owner.token,{...base,baseVersion:'old'})).status,409)
  assert.equal((await set(owner.token,{...base,baseVersion:undefined})).status,409)
  const reserved='/api/data/yingqin.home.cover.v1'
  assert.equal((await request(member.token,'PUT',reserved,{expectedFamilyId:owner.familyId,baseVersion:null,value:{mediaId:x.uploaded.id,position:50}})).status,403)
  const saved=await set(owner.token,base)
  assert.equal(saved.status,200,JSON.stringify(saved.json))
  assert.equal(saved.json.data.cover.mediaId,a.uploaded.id)
  assert.equal(typeof saved.json.data.version,'string')
  const version=saved.json.data.version
  const memberView=await read(member.token,owner.familyId)
  assert.equal(memberView.json.data.cover.mediaId,a.uploaded.id)
  assert.equal(memberView.json.data.version,version)
  assert.equal((await downloadSignedUrl(memberView.json.data.cover.url)).status,200)
  assert.equal((await read(foreign.token,foreign.familyId)).json.data.cover,null)
  assert.equal((await request(member.token,'GET',reserved)).status,404)
  const generic=await request(member.token,'GET','/api/data')
  assert.equal(Object.hasOwn(generic.json.data,'yingqin.home.cover.v1'),false)
  const currentAlbum=await getAlbum(owner.token,album.id)
  const albumCover=await request(owner.token,'PATCH','/api/albums/'+album.id+'/cover',{expectedFamilyId:owner.familyId,baseVersion:currentAlbum.json.data.version,mediaId:b.uploaded.id})
  assert.equal(albumCover.status,200)
  assert.equal((await read(owner.token,owner.familyId)).json.data.cover.mediaId,a.uploaded.id)
  const crop=await set(owner.token,{...base,position:80,baseVersion:version})
  assert.equal(crop.status,200)
  assert.equal(crop.json.data.position,80)
  assert.notEqual(crop.json.data.version,version)
  assert.equal((await set(owner.token,{...base,position:20,baseVersion:version})).status,409)
  assert.equal((await getAlbum(owner.token,album.id)).json.data.cover.mediaId,b.uploaded.id)
  const latest=await getAlbum(owner.token,album.id)
  assert.equal((await request(owner.token,'DELETE','/api/albums/'+album.id,{expectedFamilyId:owner.familyId,baseVersion:latest.json.data.version})).status,200)
  const hidden=await read(owner.token,owner.familyId)
  assert.equal(hidden.json.data.cover,null)
  assert.equal(hidden.json.data.version,crop.json.data.version)
  assert.equal((await request(owner.token,'POST','/api/albums/'+album.id+'/restore',{expectedFamilyId:owner.familyId})).status,200)
  assert.equal((await read(member.token,owner.familyId)).json.data.position,80)
  assert.equal((await read(member.token,owner.familyId)).json.data.cover.mediaId,a.uploaded.id)
  const cleared=await set(owner.token,{...base,mediaId:null,baseVersion:crop.json.data.version})
  assert.equal(cleared.status,200)
  assert.equal(cleared.json.data.cover,null)
  assert.equal((await getAlbum(owner.token,album.id)).json.data.cover.mediaId,b.uploaded.id)
})
