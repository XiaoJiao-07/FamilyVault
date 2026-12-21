// 第九阶段任务 2：媒体端到端验收（真实 HTTP + 临时目录 + 临时数据库）
//
// 运行：cd server && node --test tests/release-media-e2e.test.mjs
//
// 覆盖：
// - 上传真实 PNG 与按签名 URL 下载；
// - SHA-256 记录/响应头/完整性检查一致；
// - 真实二进制备份到 <backupDir>/<familyId>/<sha256>/<filename>，源文件只读不变；
// - 文件缺失/同长度损坏检测、备份校验后恢复、损坏目标绝不覆盖（隔离后可恢复）、损坏备份拒绝恢复；
// - 签名 URL 过期/篡改拒绝、跨家庭读取/签名/删除/恢复均被拒绝、切换家庭后旧链接立即失效。
//
// 所有文件写入仅在系统临时目录；不删除、不移动、不覆盖任何生产媒体文件。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-release-media-'))
process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'release-media-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'release-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'release-media-admin-password'
process.env.INITIAL_INVITATION_CODE = 'MEDIAINV'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')

const { startServer } = await import('../src/app.js')
const { signMediaPath } = await import('../src/services/mediaAccess.js')

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
assert.equal(PNG.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')

let server
let base
let uploadDir
let backupDir

test.before(async () => {
  server = await startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  uploadDir = process.env.UPLOAD_DIR
  backupDir = process.env.MEDIA_BACKUP_DIR
})

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

let userSeq = 0
async function registerUser(prefix = 'media') {
  userSeq += 1
  const username = `${prefix}_${userSeq}_${process.pid}`
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName: username,
      password: 'media-pass-123',
      invitationCode: 'MEDIAINV'
    })
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return {
    token: body.token,
    userId: body.user.id,
    familyId: body.user.familyId,
    family: body.family,
    username
  }
}

function authHeaders(user) {
  return { Authorization: `Bearer ${user.token}`, 'X-Auth-Token': user.token }
}

async function uploadPng(user, filename = 'family-photo.png', bytes = PNG) {
  const form = new FormData()
  form.append('image', new Blob([bytes], { type: 'image/png' }), filename)
  const res = await fetch(`${base}/api/upload/image`, {
    method: 'POST',
    headers: authHeaders(user),
    body: form
  })
  let body = null
  try { body = await res.json() } catch { /* ignore */ }
  return { res, body }
}

async function jsonApi(user, pathname, method = 'GET') {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: { ...(user ? authHeaders(user) : {}), ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}) }
  })
  let body = null
  try { body = await res.json() } catch { /* ignore */ }
  return { status: res.status, body }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

// 第二十阶段：媒体 URL 绑定登录会话，签名 URL 仅携带随机 sid（不暴露完整 JWT）
function sessionIdFromToken(token) {
  const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))
  return payload.sid
}

function backupPathFor(familyId, digest, filename) {
  return path.join(backupDir, String(familyId), digest, filename)
}

test('上传/下载/SHA-256/真实备份/缺失恢复/损坏检测与不覆盖恢复/备份损坏拒绝', async () => {
  const userA = await registerUser('m_a')
  const userB = await registerUser('m_b')
  const digest = sha256(PNG)

  // 1) 上传真实 PNG
  const uploaded = await uploadPng(userA, 'family-photo.png')
  assert.equal(uploaded.res.status, 200, JSON.stringify(uploaded.body))
  const data = uploaded.body.data
  assert.equal(uploaded.body.success, true)
  assert.equal(data.sha256, digest)
  assert.equal(data.size, PNG.length)
  assert.equal(data.kind, 'image')
  assert.equal(data.mimeType, 'image/png')
  assert.equal(data.familyId, userA.familyId)
  assert.equal(/\//.test(data.filename), false)
  assert.ok(data.url.startsWith(`/api/upload/${encodeURIComponent(data.filename)}?`))
  const uploadPath = path.join(uploadDir, data.filename)
  assert.deepEqual(fs.readFileSync(uploadPath), PNG)

  // 2) 按签名 URL 下载，返回真实字节与 SHA-256 响应头
  const download = await fetch(`${base}${data.url}`)
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('x-media-sha256'), digest)
  assert.equal(download.headers.get('x-media-integrity'), 'verified')
  assert.equal(download.headers.get('content-type'), 'image/png')
  assert.equal(download.headers.get('cache-control'), 'private, no-store', '家庭媒体响应必须禁止浏览器缓存复用')
  assert.equal(download.headers.get('pragma'), 'no-cache')
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), PNG)

  // 3) 完整性检查
  const integrity = await jsonApi(userA, '/api/upload/integrity')
  assert.equal(integrity.status, 200)
  assert.equal(integrity.body.data.familyId, userA.familyId)
  assert.equal(integrity.body.data.summary.total, 1)
  assert.equal(integrity.body.data.summary.ok, 1)
  assert.equal(integrity.body.data.summary.integrityFailed, 0)
  assert.equal(integrity.body.data.items[0].status, 'ok')
  assert.equal(integrity.body.data.items[0].actualSha256, digest)
  assert.equal(integrity.body.data.items[0].recordedSha256, digest)

  // 4) 真实二进制备份，源文件只读不变
  const backup = await jsonApi(userA, '/api/upload/backup', 'POST')
  assert.equal(backup.status, 200, JSON.stringify(backup.body))
  assert.equal(backup.body.success, true)
  assert.equal(backup.body.data.ok, true)
  assert.equal(backup.body.data.summary.backedUp, 1)
  assert.equal(backup.body.data.summary.failed, 0)
  const backupFile = backupPathFor(userA.familyId, digest, data.filename)
  assert.equal(fs.existsSync(backupFile), true, '必须生成真实二进制备份')
  assert.deepEqual(fs.readFileSync(backupFile), PNG)
  assert.equal(sha256(fs.readFileSync(backupFile)), digest)
  assert.deepEqual(fs.readFileSync(uploadPath), PNG, '备份不得修改/移动源文件')
  assert.deepEqual(fs.readdirSync(path.dirname(backupFile)).filter(n => n.includes('.tmp-')), [])

  // 5) 文件缺失：完整性/下载报告缺失，从已校验备份恢复
  fs.unlinkSync(uploadPath)
  const missingReport = await jsonApi(userA, '/api/upload/integrity')
  assert.equal(missingReport.body.data.summary.missing, 1)
  const missingDownload = await fetch(`${base}${data.url}`)
  assert.equal(missingDownload.status, 404)
  const restoreMissing = await jsonApi(userA, '/api/upload/restore', 'POST')
  assert.equal(restoreMissing.status, 200, JSON.stringify(restoreMissing.body))
  assert.equal(restoreMissing.body.data.summary.restored, 1)
  assert.equal(restoreMissing.body.data.items[0].verified, true)
  assert.deepEqual(fs.readFileSync(uploadPath), PNG, '恢复文件内容必须与备份一致')
  assert.deepEqual(fs.readFileSync(backupFile), PNG, '恢复不得移动/删除备份副本')
  const redownload = await fetch(`${base}${data.url}`)
  assert.equal(redownload.status, 200)
  assert.deepEqual(Buffer.from(await redownload.arrayBuffer()), PNG)

  // 6) 同长度内容损坏：检测为 hash-mismatch，下载/再次备份失败，恢复拒绝覆盖损坏目标
  const corrupted = Buffer.from(PNG)
  corrupted[corrupted.length - 1] ^= 0xff
  assert.equal(corrupted.length, PNG.length)
  fs.writeFileSync(uploadPath, corrupted)
  const corruptReport = await jsonApi(userA, '/api/upload/integrity')
  assert.equal(corruptReport.body.data.summary.hashMismatch, 1)
  assert.equal(corruptReport.body.data.items[0].status, 'hash-mismatch')
  const corruptDownload = await fetch(`${base}${data.url}`)
  assert.equal(corruptDownload.status, 409)
  assert.equal((await corruptDownload.json()).reason, 'media-integrity-failed')
  const backupCorrupt = await jsonApi(userA, '/api/upload/backup', 'POST')
  assert.equal(backupCorrupt.status, 409)
  assert.equal(backupCorrupt.body.data.items[0].reason, 'source-hash-mismatch')
  assert.deepEqual(fs.readFileSync(backupFile), PNG, '源损坏不得覆盖既有正确备份')
  const restoreConflict = await jsonApi(userA, '/api/upload/restore', 'POST')
  assert.equal(restoreConflict.status, 409)
  assert.equal(restoreConflict.body.data.items[0].reason, 'restore-target-conflict')
  assert.deepEqual(fs.readFileSync(uploadPath), corrupted, '已有损坏目标不得被静默覆盖')

  // 人工隔离损坏文件（保留证据，不删除）后才能从备份恢复
  const evidence = `${uploadPath}.corrupt-evidence`
  fs.renameSync(uploadPath, evidence)
  const restoreAfterQuarantine = await jsonApi(userA, '/api/upload/restore', 'POST')
  assert.equal(restoreAfterQuarantine.status, 200, JSON.stringify(restoreAfterQuarantine.body))
  assert.equal(restoreAfterQuarantine.body.data.summary.restored, 1)
  assert.deepEqual(fs.readFileSync(uploadPath), PNG)
  assert.deepEqual(fs.readFileSync(evidence), corrupted, '隔离的损坏文件保留用于取证')

  // 7) 备份损坏：恢复前校验 SHA-256 失败，不写入目标；修复备份后可恢复
  fs.writeFileSync(backupFile, corrupted)
  fs.unlinkSync(uploadPath)
  const restoreBadBackup = await jsonApi(userA, '/api/upload/restore', 'POST')
  assert.equal(restoreBadBackup.status, 409)
  assert.equal(restoreBadBackup.body.data.items[0].reason, 'backup-hash-mismatch')
  assert.equal(fs.existsSync(uploadPath), false, '备份哈希不匹配时不得写入目标文件')
  fs.writeFileSync(backupFile, PNG)
  const restoreFixedBackup = await jsonApi(userA, '/api/upload/restore', 'POST')
  assert.equal(restoreFixedBackup.status, 200, JSON.stringify(restoreFixedBackup.body))
  assert.deepEqual(fs.readFileSync(uploadPath), PNG)

  // 8) 伪造扩展名/MIME/魔数：拒绝登记且清理本次新文件
  const countBefore = fs.readdirSync(uploadDir).length
  const fake = await uploadPng(userA, 'forged.png', Buffer.from('this is not a png file'))
  assert.equal(fake.res.status, 415)
  assert.equal(fake.body.reason, 'media-type-mismatch')
  assert.equal(fs.readdirSync(uploadDir).length, countBefore, '拒绝上传不得残留本次临时文件或影响既有媒体')
  assert.deepEqual(fs.readFileSync(uploadPath), PNG)

  // 其他家庭不能通过上述端点看到/操作 A 的媒体
  const bIntegrity = await jsonApi(userB, '/api/upload/integrity')
  assert.equal(bIntegrity.body.data.summary.total, 0)
})

test('签名 URL 过期/篡改拒绝、跨家庭访问拒绝、切换家庭后旧链接立即失效', async () => {
  const userA = await registerUser('scope_a')
  const userB = await registerUser('scope_b')
  const uploaded = await uploadPng(userA, 'scope-photo.png')
  assert.equal(uploaded.res.status, 200, JSON.stringify(uploaded.body))
  const media = uploaded.body.data
  const digest = sha256(PNG)

  // 正常链接可下载
  const ok = await fetch(`${base}${media.url}`)
  assert.equal(ok.status, 200)
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG)

  // 篡改签名或家庭参数 -> 403
  const tampered = new URL(`${base}${media.url}`)
  tampered.searchParams.set('s', `${tampered.searchParams.get('s').slice(0, -1)}x`)
  const tamperedRes = await fetch(tampered)
  assert.equal(tamperedRes.status, 403)
  assert.equal((await tamperedRes.json()).reason, 'media-link-invalid')

  const wrongFamily = new URL(`${base}${media.url}`)
  wrongFamily.searchParams.set('f', String(userB.familyId))
  const wrongFamilyRes = await fetch(wrongFamily)
  assert.equal(wrongFamilyRes.status, 403)
  assert.equal((await wrongFamilyRes.json()).reason, 'media-link-invalid')

  // 过期链接：TTL 很短，等待过期后拒绝
  const shortLived = signMediaPath(media.filename, {
    familyId: userA.familyId,
    userId: userA.userId,
    sessionId: sessionIdFromToken(userA.token),
    ttl: 30
  })
  await new Promise(resolve => setTimeout(resolve, 60))
  const expiredRes = await fetch(`${base}${shortLived}`)
  assert.equal(expiredRes.status, 403)
  assert.equal((await expiredRes.json()).reason, 'media-link-invalid')

  // 跨家庭：B 无法获取 A 的签名链接、无法删除 A 文件、无法通过恢复影响 A
  const signB = await jsonApi(userB, `/api/upload/sign?names=${encodeURIComponent(media.filename)}`)
  assert.equal(signB.status, 200)
  assert.deepEqual(signB.body.urls, {}, 'B 不能为 A 的媒体换取新链接')
  const deleteB = await jsonApi(userB, `/api/upload/${encodeURIComponent(media.filename)}`, 'DELETE')
  assert.equal(deleteB.status, 404)
  const restoreB = await jsonApi(userB, '/api/upload/restore', 'POST')
  assert.equal(restoreB.status, 200)
  assert.equal(restoreB.body.data.summary.total, 0, 'B 的恢复只能覆盖 B 自己的媒体记录')
  const uploadPath = path.join(uploadDir, media.filename)
  assert.equal(fs.existsSync(uploadPath), true, '跨家庭删除/恢复不得触碰 A 的文件')
  assert.deepEqual(fs.readFileSync(uploadPath), PNG)

  // B 用自己家庭/用户参数伪造链接 -> 拒绝
  const forged = `/api/upload/${encodeURIComponent(media.filename)}?f=${userB.familyId}&u=${userB.userId}&e=${Date.now() + 60000}&s=forged`
  const forgedRes = await fetch(`${base}${forged}`)
  assert.equal(forgedRes.status, 403)
  const noSignature = await fetch(`${base}/api/upload/${encodeURIComponent(media.filename)}`)
  assert.equal(noSignature.status, 403)

  // A 仍可正常读取
  const stillOk = await fetch(`${base}${media.url}`)
  assert.equal(stillOk.status, 200)

  // A 加入 B 的家庭（成员身份变更）：旧链接绑定 A 家庭 + A 用户，立即因 membership 失效
  const freshSign = await jsonApi(userA, `/api/upload/sign?names=${encodeURIComponent(media.filename)}`)
  assert.equal(freshSign.status, 200)
  const freshUrl = freshSign.body.urls[media.filename]
  assert.ok(freshUrl)
  const joined = await fetch(`${base}/api/family/join`, {
    method: 'POST',
    headers: { ...authHeaders(userA), 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: userB.family.inviteCode, confirmArchive: true })
  })
  const joinedBody = await joined.json()
  assert.equal(joined.status, 200, JSON.stringify(joinedBody))
  assert.equal(joinedBody.success, true)

  const oldLinkRes = await fetch(`${base}${freshUrl}`)
  assert.equal(oldLinkRes.status, 403)
  assert.equal((await oldLinkRes.json()).reason, 'media-family-membership-required')

  // 原媒体文件与其备份保持原位原样（加入/切走家庭不删除媒体）
  assert.deepEqual(fs.readFileSync(uploadPath), PNG)
  const backupFile = backupPathFor(userA.familyId, digest, media.filename)
  assert.equal(fs.existsSync(backupFile), true)
  assert.deepEqual(fs.readFileSync(backupFile), PNG)
})
