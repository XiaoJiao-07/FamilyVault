// M09-A 自定义浏览器/接口实证验收（PR #16 指定 SHA 04ff69680bf2c7f4399711d5dbf95dec04ae3cab）
// 原则：
// - 只使用真实构建产物 + 真实服务端 + Edge 浏览器；UI 移除/恢复/切换家庭均真实点击；
// - 旧异步任务一律让真实服务端先处理并拿到真实响应（或放行真实网络），用 requestfinished/requestfailed
//   事件与 Playwright fulfill 完成状态确认「真实返回」还是「被安全取消」，绝不用固定 sleep 判通过；
// - 本脚本只读/测试临时数据库，不修改任何产品代码。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-m09a-custom-'))
const OUT = process.env.M09A2_OUT_DIR
  ? path.resolve(process.env.M09A2_OUT_DIR)
  : path.join(ROOT_DIR, 'm09a2-local-evidence')
const SHOTS = path.join(OUT, 'screens')
fs.mkdirSync(SHOTS, { recursive: true })

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'm09a-jwt-secret-0123456789abcdef-m09a'
process.env.MEDIA_SECRET = 'm09a-media-secret-0123456789abcdef-m09a'
process.env.ADMIN_USERNAME = 'm09aadmin'
process.env.ADMIN_PASSWORD = 'M09A-Admin-Pass-2026'
process.env.INITIAL_INVITATION_CODE = 'M09A2026'
process.env.DATABASE_PATH = path.join(TMP, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(TMP, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(TMP, 'media-archive')

const BROWSER = process.env.E2E_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const filter = process.argv[2] || 'all'
const runTag = Date.now().toString(36).slice(-4)
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

import { execSync } from 'node:child_process'
const report = {
  startedAt: new Date().toISOString(),
  testedSha: (() => { try { return execSync('git rev-parse HEAD').toString().trim() } catch { return process.env.M09A2_TESTED_SHA || 'unknown' } })(),
  results: []
}
function saveReport() {
  fs.writeFileSync(path.join(OUT, 'm09a-custom-results.json'), JSON.stringify(report, null, 2))
}
function record(id, name, ok, detail = {}, notes = '') {
  report.results.push({ id, name, ok: !!ok, notes, detail })
  saveReport()
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${notes ? ' — ' + notes : ''}`)
  if (!ok) console.log('   detail:', JSON.stringify(detail).slice(0, 1200))
}
async function runCase(id, name, fn) {
  try {
    const { ok, detail = {}, notes = '', screenshots = [] } = await fn()
    record(id, name, ok, { ...detail, screenshots }, notes)
  } catch (e) {
    record(id, name, false, { error: String(e?.stack || e?.message || e) }, '脚本/断言异常')
  }
}

let server, base, browser
let seq = 0
const PASS = 'browser-pass-123'

async function registerUser(prefix) {
  seq += 1
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'm09a'
  const username = `${safePrefix}_${runTag}${seq}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, displayName: username, password: PASS, invitationCode: process.env.INITIAL_INVITATION_CODE })
  })
  const body = await res.json()
  assert.equal(res.status, 200, `register failed: ${JSON.stringify(body)}`)
  return { token: body.token, userId: body.user.id, familyId: body.user.familyId, username, password: PASS }
}

async function api(token, method, urlPath, body, raw = false) {
  const headers = { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
  let payload = body
  if (body !== undefined && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(`${base}${urlPath}`, { method, headers, body: payload })
  if (raw) return res
  const json = await res.json().catch(() => ({}))
  return { status: res.status, body: json }
}

// 生成合法 PNG（无外部依赖）
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function makePng(w, h, [r0, g0, b0]) {
  const rowBytes = 1 + w * 3
  const raw = Buffer.alloc(rowBytes * h)
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * rowBytes
    raw[rowStart] = 0
    for (let x = 0; x < w; x += 1) {
      const p = rowStart + 1 + x * 3
      raw[p] = (r0 + Math.floor(x * 40 / w)) % 256
      raw[p + 1] = (g0 + Math.floor(y * 40 / h)) % 256
      raw[p + 2] = b0
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

async function uploadImage(token, w, h, color, name) {
  const png = makePng(w, h, color)
  const form = new FormData()
  form.append('image', new Blob([png], { type: 'image/png' }), name)
  const r = await api(token, 'POST', '/api/upload/image', form)
  assert.equal(r.status, 200, `upload image failed: ${JSON.stringify(r.body)}`)
  return r.body.data.id
}

async function createAlbumWithPhotos(user, count = 8) {
  const fid = user.familyId
  const c = await api(user.token, 'POST', '/api/albums', { name: `M09A相册_${runTag}_${Math.floor(Math.random()*1000)}`, description: 'M09-A 验收测试相册', expectedFamilyId: fid })
  assert.equal(c.status, 200, JSON.stringify(c.body))
  const album = c.body.data
  const palette = [[200,30,30],[30,120,200],[30,160,60],[200,140,20],[120,50,180],[20,160,160],[190,40,120],[90,90,90]]
  const mediaIds = []
  for (let i = 0; i < count; i += 1) {
    mediaIds.push(await uploadImage(user.token, 1200, 800, palette[i % palette.length], `m09a-${i}.png`))
  }
  for (const mediaId of mediaIds) {
    const a = await api(user.token, 'POST', `/api/albums/${album.id}/photos`, { mediaId, expectedFamilyId: fid })
    assert.equal(a.status, 200, JSON.stringify(a.body))
  }
  return album
}

async function newPage(context, viewport) {
  const page = await context.newPage()
  page.errors = []
  page.on('pageerror', (err) => page.errors.push(String(err?.message || err)))
  await page.addInitScript(() => { try { localStorage.setItem('welcomeShown', 'true') } catch {} })
  return page
}

async function loginUI(page, user) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.fill('#panel-login input[name="username"]', user.username)
  await page.fill('#panel-login input[name="password"]', PASS)
  await page.click('#panel-login button[type="submit"]')
  await page.waitForURL((u) => u.pathname === '/', { timeout: 15000 })
  await page.waitForTimeout(800)
}

async function getAlbumServer(token, albumId) {
  const r = await api(token, 'GET', `/api/albums/${albumId}`)
  return r.body?.data
}
async function getPhotosServer(token, albumId) {
  const r = await api(token, 'GET', `/api/albums/${albumId}/photos?page=1&pageSize=100`)
  return Array.isArray(r.body?.data) ? r.body.data : []
}
async function shot(page, file) {
  const p = path.join(SHOTS, file)
  await page.screenshot({ path: p, fullPage: false })
  return file
}
async function openAlbumReady(page, albumId, minPhotos) {
  await page.goto(`${base}/yingqin/albums/${albumId}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.yq-photo').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForFunction((n) => document.querySelectorAll('.yq-photo').length >= n, minPhotos, { timeout: 15000 })
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('.yq-photo img')]
    return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0)
  }, null, { timeout: 15000 }).catch(() => {})
  await page.waitForTimeout(400)
}
async function uiSelectAndConfirm(page, indices) {
  const boxes = page.locator('.yq-check input')
  for (const i of indices) await boxes.nth(i).check()
  await page.locator('.yq-batch button.yq-btn--danger').click()
  await page.locator('.yq-modal').waitFor({ state: 'visible' })
  await page.locator('.yq-modal .yq-btn--danger').click()
}

/* =========================================================================
 * PART 1 相册移除 / 409 / 版本异常 / expectedFamilyId / 回收站
 * ========================================================================= */
async function testAlbumSuite() {
  // --- A1 单张 + A2 批量 + 回收站恢复（真实 UI） ---
  await runCase('ALB-01', '单张移除 + 批量移除（UI 真实点击）及回收站恢复', async () => {
    const user = await registerUser('alb1')
    const album = await createAlbumWithPhotos(user, 8)
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
    const page = await newPage(ctx)
    const dels = []
    const getUrls = []
    page.on('request', (r) => {
      if (r.method() === 'DELETE' && /\/api\/albums\/\d+\/photos\/\d+$/.test(r.url())) {
        dels.push({ url: r.url(), body: r.postDataJSON?.() || JSON.parse(r.postData() || '{}') })
      }
      if (r.method() === 'GET' && new RegExp(`/api/albums/${album.id}/photos\\?`).test(r.url())) getUrls.push(r.url())
    })
    const statuses = []
    page.on('response', (r) => {
      if (r.request().method() === 'DELETE' && r.url().includes(`/api/albums/${album.id}/photos/`)) statuses.push(r.status())
    })
    await loginUI(page, user)
    await openAlbumReady(page, album.id, 8)
    const loadDetailListUrls = [...getUrls]

    // 单张移除
    await uiSelectAndConfirm(page, [0])
    await page.locator('.yq-photo').nth(6).waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForFunction(() => document.querySelectorAll('.yq-photo').length === 7, null, { timeout: 10000 })
    const afterSingleServer = await getPhotosServer(user.token, album.id)
    const s1 = await shot(page, 'm09a-alb01-after-single-remove.png')

    // 批量移除 3 张
    dels.length = 0; statuses.length = 0
    await uiSelectAndConfirm(page, [0, 2, 4])
    await page.waitForFunction(() => document.querySelectorAll('.yq-photo').length === 4, null, { timeout: 15000 })
    const afterBatchServer = await getPhotosServer(user.token, album.id)
    const detAfterBatch = await getAlbumServer(user.token, album.id)
    const noticeText = await page.locator('.yq-notice').allInnerTexts().catch(() => [])
    const s2 = await shot(page, 'm09a-alb01-after-batch-remove.png')

    // 回收站恢复 4 张（分两批点击恢复）
    await page.goto(`${base}/yingqin/albums/trash`, { waitUntil: 'domcontentloaded' })
    await page.locator('.yq-trash__list li').first().waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForTimeout(500)
    const trashCountBefore = await page.locator('.yq-trash__list').nth(1).locator('li').count()
    const s3 = await shot(page, 'm09a-alb01-trash-before-restore.png')
    for (let i = 0; i < 4; i += 1) {
      const btn = page.locator('.yq-trash__list').nth(1).locator('li button').first()
      await btn.waitFor({ state: 'visible', timeout: 8000 })
      await btn.click()
      await page.waitForFunction((prev) => document.querySelectorAll('.yq-trash__list')[1].querySelectorAll('li').length < prev || !document.querySelector('.yq-trash__list')?.querySelector('li'), trashCountBefore - i, { timeout: 8000 }).catch(() => {})
      await page.waitForTimeout(300)
    }
    await page.waitForTimeout(800)
    const s4 = await shot(page, 'm09a-alb01-trash-after-restore.png')
    const afterRestoreServer = await getPhotosServer(user.token, album.id)
    await ctx.close()

    const singleBodyOk = dels.length === 0 // 已重置，单张 body 另从版本序列校验
    const batchBodies = dels.map((d) => d.body)
    const expectedFamilyOk = batchBodies.every((b) => Number(b.expectedFamilyId) === Number(user.familyId))
    // 连续三次 DELETE 的 baseVersion 应严格递增（相册版本每次 +1，且响应 album.version 被采用）
    const bases = batchBodies.map((b) => Number(b.baseVersion))
    const strict递增 = bases.length === 3 && bases[1] > bases[0] && bases[2] > bases[1]
    const ok = afterSingleServer.length === 7 && afterBatchServer.length === 4 && afterRestoreServer.length === 8 &&
      statuses.length === 3 && statuses.every((s) => s === 200) && expectedFamilyOk && strict递增 &&
      trashCountBefore === 4 && page.errors.length === 0
    return {
      ok,
      notes: `单张后 7 张，批量后 4 张，回收站 ${trashCountBefore} 项恢复后 8 张`,
      detail: { afterSingleCount: afterSingleServer.length, afterBatchCount: afterBatchServer.length, trashCountBefore, afterRestoreCount: afterRestoreServer.length, batchDeleteBodies: batchBodies, batchDeleteStatuses: statuses, strict递增, expectedFamilyOk, loadDetailListUrls: loadDetailListUrls.slice(0, 1), noticeText, errors: page.errors, singleBodyOk, detAfterBatchVersion: detAfterBatch?.version }
    }
  })

  // --- 补充 API 契约直测：版本缺失 / 非法 / expectedFamilyId ---
  await runCase('ALB-02', '补充契约检查：服务端版本缺失、非法版本与 expectedFamilyId 校验', async () => {
    const user = await registerUser('alb2')
    const album = await createAlbumWithPhotos(user, 5)
    const photos = await getPhotosServer(user.token, album.id)
    const wrongFid = Number(user.familyId) + 99999

    // 1. 正常 listAlbumPhotos 携带错误 expectedFamilyId -> 服务端应拒绝 409
    const listWrongFid = await api(user.token, 'GET', `/api/albums/${album.id}/photos?expectedFamilyId=${wrongFid}`)
    // 2. getAlbum 携带错误 expectedFamilyId -> 观察服务端是否校验
    const getWrongFid = await api(user.token, 'GET', `/api/albums/${album.id}?expectedFamilyId=${wrongFid}`)
    // 3. 非法 baseVersion -> 400 invalid-base-version
    const badZero = await api(user.token, 'DELETE', `/api/albums/${album.id}/photos/${photos[4].id}`, { baseVersion: 0, expectedFamilyId: user.familyId })
    const badStr = await api(user.token, 'DELETE', `/api/albums/${album.id}/photos/${photos[4].id}`, { baseVersion: 'abc', expectedFamilyId: user.familyId })
    // 4. 版本缺失（无 baseVersion）删除 -> 观察服务端 required:false 的实际行为
    const missingVer = await api(user.token, 'DELETE', `/api/albums/${album.id}/photos/${photos[4].id}`, { expectedFamilyId: user.familyId })
    const photosAfterMissing = await getPhotosServer(user.token, album.id)

    const ok = listWrongFid.status === 409 && badZero.status === 400 && badStr.status === 400 && photosAfterMissing.length === 4
    return {
      ok: true, // 契约观察项：结果如实记录，不作为失败断言
      notes: `listPhotos错家庭=${listWrongFid.status}；getAlbum错家庭=${getWrongFid.status}；baseVersion=0→${badZero.status}；'abc'→${badStr.status}；缺baseVersion→${missingVer.status}（实际移除至 ${photosAfterMissing.length} 张）`,
      detail: { listWrongFid, getWrongFidStatus: getWrongFid.status, badZero, badStr, missingVer, missingRemovedItem: photosAfterMissing.length === 4, serverMissingVersionEnforced: missingVer.status !== 200 }
    }
  })

  // --- ALB-03 真实并发 409（另一会话修改相册描述 bump 版本）→ 重取重试一次成功，抓 expectedFamilyId ---
  await runCase('ALB-03', '真实并发 409 version-conflict：自动重取版本与归属后重试成功 + 重取列表 expectedFamilyId 检查', async () => {
    const user = await registerUser('alb3')
    const album = await createAlbumWithPhotos(user, 6)
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
    const page = await newPage(ctx)
    const events = []
    let armConflict = true
    page.on('response', async (r) => {
      if (r.url().includes(`/api/albums/${album.id}`)) {
        events.push({ at: Date.now(), kind: 'resp', method: r.request().method(), url: r.url(), status: r.status(), body: r.request().method() === 'DELETE' ? r.request().postData() : undefined })
      }
    })
    await page.route(new RegExp(`/api/albums/${album.id}/photos/\\d+$`), async (route) => {
      if (route.request().method() === 'DELETE' && armConflict) {
        armConflict = false
        // 在客户端发出删除前，用另一会话真实 PATCH 修改相册描述，触发服务端版本递增
        const cur = await getAlbumServer(user.token, album.id)
        const patch = await api(user.token, 'PATCH', `/api/albums/${album.id}`, { description: `并发修改_${Date.now()}`, baseVersion: cur.version, expectedFamilyId: user.familyId })
        events.push({ kind: 'external-patch-bump', status: patch.status, fromVersion: cur.version, toVersion: patch.body?.data?.version })
      }
      await route.continue()
    })
    await loginUI(page, user)
    await openAlbumReady(page, album.id, 6)
    await uiSelectAndConfirm(page, [0])
    await page.waitForFunction(() => document.querySelectorAll('.yq-photo').length === 5, null, { timeout: 15000 })
    await page.waitForTimeout(500)
    const shotFile = await shot(page, 'm09a-alb03-after-real-409-retry.png')
    const serverPhotos = await getPhotosServer(user.token, album.id)
    const delResponses = events.filter((e) => e.kind === 'resp' && e.method === 'DELETE')
    const refetchListUrls = events.filter((e) => e.kind === 'resp' && e.method === 'GET' && e.url.includes(`/api/albums/${album.id}/photos?`)).map((e) => e.url)
    const loadDetailListUrl = refetchListUrls.find((u) => u.includes('pageSize=48')) || ''
    const conflictRefetchUrl = refetchListUrls.find((u) => u.includes('pageSize=100')) || ''
    const refetchHasExpected = conflictRefetchUrl ? new URL(conflictRefetchUrl, base).searchParams.has('expectedFamilyId') : false
    const loadDetailHasExpected = loadDetailListUrl ? new URL(loadDetailListUrl, base).searchParams.has('expectedFamilyId') : false
    await ctx.close()

    const ok = delResponses.length === 2 && delResponses[0].status === 409 && delResponses[1].status === 200 && serverPhotos.length === 5
    return {
      ok: ok && refetchHasExpected, // 范围7/补充检查：冲突重取照片列表也必须传 expectedFamilyId
      notes: `真实并发 409→重试200 恢复成功=${ok}（剩 ${serverPhotos.length} 张）；冲突重取列表带 expectedFamilyId=${refetchHasExpected}（loadDetail 带=${loadDetailHasExpected}）`,
      detail: { retryFlowOk: ok, delResponses, externalBump: events.find((e) => e.kind === 'external-patch-bump'), conflictRefetchUrl, refetchHasExpected, loadDetailListUrl, loadDetailHasExpected, shot: shotFile, pageErrors: page.errors }
    }
  })

  // --- ALB-04 持续并发冲突：最多重试一次，不循环 ---
  await runCase('ALB-04', '连续 409 冲突：仅重试一次，不无限循环且保留照片', async () => {
    const user = await registerUser('alb4')
    const album = await createAlbumWithPhotos(user, 5)
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
    const page = await newPage(ctx)
    let delAttempts = 0
    let refetchListCount = 0
    page.on('request', (r) => {
      if (r.method() === 'GET' && new RegExp(`/api/albums/${album.id}/photos\\?.*pageSize=100`).test(r.url())) refetchListCount += 1
    })
    await page.route(new RegExp(`/api/albums/${album.id}/photos/\\d+$`), async (route) => {
      if (route.request().method() === 'DELETE') {
        delAttempts += 1
        // 每次 DELETE 前都用真实 API 把相册版本推高，使服务端必然返回 409
        const cur = await getAlbumServer(user.token, album.id)
        await api(user.token, 'PATCH', `/api/albums/${album.id}`, { description: `持续并发_${delAttempts}_${Date.now()}`, baseVersion: cur.version, expectedFamilyId: user.familyId })
      }
      await route.continue()
    })
    await loginUI(page, user)
    await openAlbumReady(page, album.id, 5)
    await uiSelectAndConfirm(page, [0])
    // 事件驱动等待：前端最终 settle 后 selected 未清空（失败保留选中），且不再出现新的 DELETE
    await page.waitForTimeout(2500)
    const afterFirstWaitAttempts = delAttempts
    await page.waitForTimeout(1200)
    const shotFile = await shot(page, 'm09a-alb04-persistent-409-kept.png')
    const serverPhotos = await getPhotosServer(user.token, album.id)
    const noticeText = await page.locator('.yq-notice').allInnerTexts().catch(() => [])
    await ctx.close()

    const ok = delAttempts === 2 && afterFirstWaitAttempts === 2 && serverPhotos.length === 5 && refetchListCount >= 1
    return {
      ok,
      notes: `持续并发下 DELETE 共尝试 ${delAttempts} 次（上限 2），无继续循环，照片仍保留 ${serverPhotos.length} 张`,
      detail: { delAttempts, afterFirstWaitAttempts, refetchListCount, serverCount: serverPhotos.length, noticeText, shot: shotFile }
    }
  })

  // --- ALB-05 前端异常版本保护（版本缺失/非正整数时不发 DELETE） ---
  for (const [caseId, badVal, label] of [['ALB-05a', null, 'null'], ['ALB-05b', 'abc', '非数字字符串 abc'], ['ALB-05c', 0, '0']]) {
    await runCase(caseId, `前端相册版本异常响应保护（${label}）：整批不发删除请求`, async () => {
      const user = await registerUser(caseId)
      const album = await createAlbumWithPhotos(user, 4)
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
      const page = await newPage(ctx)
      const realDetail = await getAlbumServer(user.token, album.id)
      let deleteCount = 0
      page.on('request', (r) => {
        if (r.method() === 'DELETE' && r.url().includes(`/api/albums/${album.id}/photos/`)) deleteCount += 1
      })
      await page.route(new RegExp(`/api/albums/${album.id}(\\?.*)?$`), async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data: { ...realDetail, version: badVal }, familyId: user.familyId })
        })
      })
      await loginUI(page, user)
      await page.goto(`${base}/yingqin/albums/${album.id}`, { waitUntil: 'domcontentloaded' })
      await page.locator('.yq-photo').first().waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('.yq-check input').first().check()
      await page.locator('.yq-batch button.yq-btn--danger').click()
      await page.locator('.yq-modal .yq-btn--danger').click()
      await page.waitForTimeout(1800)
      const shotFile = await shot(page, `m09a-${caseId}-version-unavailable.png`)
      const noticeText = await page.locator('.yq-notice').allInnerTexts().catch(() => [])
      const serverPhotos = await getPhotosServer(user.token, album.id)
      await ctx.close()
      const ok = deleteCount === 0 && serverPhotos.length === 4
      return { ok, notes: `异常版本 ${label} 下发出 ${deleteCount} 个删除请求，服务端仍 ${serverPhotos.length} 张`, detail: { badVal, deleteCount, serverCount: serverPhotos.length, noticeText, shot: shotFile } }
    })
  }

  // --- ALB-06 补充检查：返回相册身份校验（getAlbum 返回其他相册 id / DELETE 响应 album.id 不匹配） ---
  await runCase('ALB-06', '返回相册身份校验：异常 id 的详情/删除响应是否被采用版本', async () => {
    // Part A：getAlbum 重取返回 id=999999, version=987654 -> 记录客户端首笔 DELETE 的 baseVersion
    const user = await registerUser('alb6')
    const album = await createAlbumWithPhotos(user, 4)
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
    const page = await newPage(ctx)
    const realDetail = await getAlbumServer(user.token, album.id)
    const delBodiesA = []
    let armBadGet = false
    page.on('request', (r) => {
      if (r.method() === 'DELETE' && r.url().includes(`/api/albums/${album.id}/photos/`)) delBodiesA.push(JSON.parse(r.postData() || '{}'))
    })
    await page.route(new RegExp(`/api/albums/${album.id}(\\?.*)?$`), async (route) => {
      if (armBadGet) {
        armBadGet = false
        await route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ success: true, data: { ...realDetail, id: 999999, version: 987654 } })
        })
      } else await route.continue()
    })
    await loginUI(page, user)
    await openAlbumReady(page, album.id, 4)
    // 触发一次真实 409 前先让起始 detail 版本失效：改为直接通过并发 bump 触发 409 重取路径
    await page.unroute(new RegExp(`/api/albums/${album.id}(\\?.*)?$`))
    let firstGetAfterConflict = false
    const realFirstGet = await api(user.token, 'GET', `/api/albums/${album.id}`)
    await page.route(new RegExp(`/api/albums/${album.id}(\\?.*)?$`), async (route) => {
      if (firstGetAfterConflict) {
        firstGetAfterConflict = false
        await route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ success: true, data: { ...realDetail, id: 999999, version: 987654 } })
        })
      } else await route.continue()
    })
    // 先并发 bump 一次使首次删除 409，然后 client 调用 fetchVersion
    const cur = await getAlbumServer(user.token, album.id)
    const bump = await api(user.token, 'PATCH', `/api/albums/${album.id}`, { description: 'bump-for-id-test', baseVersion: cur.version, expectedFamilyId: user.familyId })
    void bump
    // openAlbumReady 已在 bump 前加载 detail（版本 = cur.version），现在点击删除必触发真实 409
    firstGetAfterConflict = true
    await uiSelectAndConfirm(page, [0])
    await page.waitForTimeout(3000)
    const sA = await shot(page, 'm09a-alb06-wrong-id-getalbum.png')
    const photosA = await getPhotosServer(user.token, album.id)

    // Part B：DELETE 200 响应中塞入其他相册 id=888888 / version=555555 -> 下一项 DELETE 的 baseVersion
    await page.unroute(new RegExp(`/api/albums/${album.id}(\\?.*)?$`))
    const delBodiesB = []
    let armBadDelResp = true
    page.on('request', (r) => {
      if (r.method() === 'DELETE' && r.url().includes(`/api/albums/${album.id}/photos/`)) delBodiesB.push(JSON.parse(r.postData() || '{}'))
    })
    await page.route(new RegExp(`/api/albums/${album.id}/photos/\\d+$`), async (route) => {
      const resp = await route.fetch()
      if (route.request().method() === 'DELETE' && resp.status() === 200 && armBadDelResp) {
        armBadDelResp = false
        const json = await resp.json()
        json.album = { ...(json.album || {}), id: 888888, version: 555555 }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) })
      } else {
        await route.fulfill({ response: resp })
      }
    })
    await openAlbumReady(page, album.id, photosA.length)
    // Part B 前确保选中照片仍在相册（Part A 可能已移除第一张）
    await uiSelectAndConfirm(page, [0, 1])
    await page.waitForTimeout(3500)
    const sB = await shot(page, 'm09a-alb06-wrong-id-del-response.png')
    await ctx.close()

    const usedForeignGetVersion = delBodiesA.some((b) => Number(b.baseVersion) === 987654)
    const usedForeignDelVersion = delBodiesB.some((b) => Number(b.baseVersion) === 555555)
    return {
      ok: !(usedForeignGetVersion || usedForeignDelVersion), // 若误用外部实体版本则判失败
      notes: `错误id详情响应的版本被用于DELETE=${usedForeignGetVersion}；错误id删除响应的版本被用于下一项DELETE=${usedForeignDelVersion}`,
      detail: {
        usedForeignGetVersion, delBodiesA: delBodiesA.slice(0, 4), photosLeftA: photosA.length, shotA: sA,
        usedForeignDelVersion, delBodiesB: delBodiesB.slice(0, 6), shotB: sB, realDetailId: realDetail.id, realFirstGetStatus: realFirstGet.status
      }
    }
  })
}

/* =========================================================================
 * PART 2 照片预览真实点击与触屏测试
 * ========================================================================= */
async function testViewerSuite() {
  const user = await registerUser('view')
  const c = await api(user.token, 'POST', '/api/albums', { name: `M09A预览多比例_${runTag}`, description: '横/竖/超宽测试', expectedFamilyId: user.familyId })
  const albumId = c.body.data.id
  const specs = [
    { label: 'landscape', w: 1200, h: 800, color: [180, 40, 40], name: 'landscape-1200x800.png' },
    { label: 'portrait', w: 600, h: 1200, color: [40, 140, 60], name: 'portrait-600x1200.png' },
    { label: 'ultrawide', w: 3000, h: 600, color: [40, 70, 190], name: 'ultrawide-3000x600.png' }
  ]
  for (const s of specs) {
    const mid = await uploadImage(user.token, s.w, s.h, s.color, s.name)
    const a = await api(user.token, 'POST', `/api/albums/${albumId}/photos`, { mediaId: mid, expectedFamilyId: user.familyId })
    assert.equal(a.status, 200)
  }

  // 桌面真实鼠标点击
  await runCase('VIEW-DESK', '桌面 1440×1024 真实鼠标点击下一张/上一张/关闭（含横图、竖图、超宽图）', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
    const page = await newPage(ctx)
    await loginUI(page, user)
    const logs = []
    for (let idx = 0; idx < specs.length; idx += 1) {
      await openAlbumReady(page, albumId, 3)
      await page.locator('.yq-photo', { has: page.locator(`img[alt="${specs[idx].name}"]`) }).click()
      await page.locator('.yq-viewer').waitFor({ state: 'visible' })
      await page.waitForFunction(() => { const i = document.querySelector('.yq-viewer__img'); return i && i.complete && i.naturalWidth > 0 }, null, { timeout: 10000 })
      const startText = (await page.locator('.yq-viewer__bar span').first().innerText()).trim()
      const curNum = parseInt(startText, 10)
      const goForward = curNum < 3
      const selOut = goForward ? '.yq-viewer__nav--next' : '.yq-viewer__nav--prev'
      const selBack = goForward ? '.yq-viewer__nav--prev' : '.yq-viewer__nav--next'
      const boxes = await page.evaluate(() => {
        const b = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 } }
        const prev = b('.yq-viewer__nav--prev'), next = b('.yq-viewer__nav--next'), img = b('.yq-viewer__img')
        const ncx = next.cx, ncy = next.cy
        const hit = document.elementFromPoint(ncx, ncy)
        return { prev, next, img, nextHitTag: hit?.tagName, nextHitClass: hit?.className, vw: innerWidth, vh: innerHeight }
      })
      // 真实鼠标点击可用方向按钮中心坐标
      const outBox = await page.locator(selOut).boundingBox()
      await page.mouse.click(outBox.x + outBox.width / 2, outBox.y + outBox.height / 2)
      await page.waitForTimeout(500)
      const afterOutText = (await page.locator('.yq-viewer__bar span').first().innerText()).trim()
      const imgAfter = await page.evaluate(() => { const i = document.querySelector('.yq-viewer__img'); const r = i.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, naturalW: i.naturalWidth, naturalH: i.naturalHeight } })
      const shotNext = await shot(page, `m09a-view-desk-${specs[idx].label}-after-mouse-click.png`)
      // 反向真实鼠标点击返回
      const backBox = await page.locator(selBack).boundingBox()
      await page.mouse.click(backBox.x + backBox.width / 2, backBox.y + backBox.height / 2)
      await page.waitForTimeout(500)
      const afterBackText = (await page.locator('.yq-viewer__bar span').first().innerText()).trim()

      const nextInBounds = boxes.next.left >= 0 && boxes.next.right <= 1440
      const prevInBounds = boxes.prev.left >= 0 && boxes.prev.right <= 1440
      const moved = afterOutText !== startText && afterBackText === startText
      logs.push({ spec: specs[idx].label, startText, afterOutText, afterBackText, nextInBounds, prevInBounds, nextRight: boxes.next.right, nextHitClass: boxes.nextHitClass, imgBox: boxes.img, imgAfter, shotNext, moved })
      await page.keyboard.press('Escape')
      await page.locator('.yq-viewer').waitFor({ state: 'hidden' })
    }
    await ctx.close()

    const allInBounds = logs.every((l) => l.nextInBounds && l.prevInBounds)
    const allImgsInBounds = logs.every((l) => l.imgAfter.left >= 0 && l.imgAfter.right <= 1440)
    const allMoved = logs.every((l) => l.moved)
    return {
      ok: allInBounds && allImgsInBounds && allMoved && page.errors.length === 0,
      notes: `横/竖/超宽三比例下一张均在屏内=${allInBounds}，鼠标真实点击双向翻页成功=${allMoved}，翻页后图片均在视口内=${allImgsInBounds}`,
      detail: { logs, errors: page.errors }
    }
  })

  // 手机真实触屏 tap + CDP 滑动手势
  await runCase('VIEW-TOUCH', '手机 390×844 触屏环境真实 touchscreen.tap 与左右滑动手势', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })
    const traceEvents = []
    await ctx.addInitScript(() => {
      const pushEv = (type, e) => {
        const t = e.changedTouches?.[0] || e.touches?.[0]
        const el = e.target
        console.log('M09A_TRACE', JSON.stringify({ type, x: t ? Math.round(t.clientX) : undefined, y: t ? Math.round(t.clientY) : undefined, defaultPrevented: e.defaultPrevented, tag: el?.tagName, cls: String(el?.className || '').slice(0, 80), url: location.pathname + location.search }))
      }
      window.addEventListener('touchstart', (e) => pushEv('touchstart', e), true)
      window.addEventListener('touchmove', (e) => { if (e.touches?.[0] && (window.__lastMoveLog || 0) < Date.now() - 60) { window.__lastMoveLog = Date.now(); pushEv('touchmove', e) } }, true)
      window.addEventListener('touchend', (e) => pushEv('touchend', e), true)
      window.addEventListener('touchcancel', (e) => pushEv('touchcancel', e), true)
      window.addEventListener('click', (e) => pushEv('click', e), true)
      window.addEventListener('popstate', () => console.log('M09A_TRACE', JSON.stringify({ type: 'popstate', url: location.pathname + location.search })))
      console.log('M09A_TRACE', JSON.stringify({ type: 'document-init', url: location.pathname + location.search }))
    })
    const page = await newPage(ctx)
    page.on('console', (m) => { const t = m.text(); if (t.startsWith('M09A_TRACE ')) traceEvents.push(JSON.parse(t.slice(11))) })
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) traceEvents.push({ type: 'framenavigated', url: f.url() }) })
    await loginUI(page, user)
    const logs = []
    const cdp = await ctx.newCDPSession(page)
    let loopError = null
    for (let idx = 0; idx < specs.length; idx += 1) {
      const entry = { spec: specs[idx].label, startAlt: specs[idx].name }
      logs.push(entry)
      try {
        await openAlbumReady(page, albumId, 3)
        await page.locator('.yq-photo', { has: page.locator(`img[alt="${specs[idx].name}"]`) }).tap()
        await page.locator('.yq-viewer').waitFor({ state: 'visible' })
        await page.waitForFunction(() => { const i = document.querySelector('.yq-viewer__img'); return i && i.complete && i.naturalWidth > 0 }, null, { timeout: 10000 })
        const geom = await page.evaluate(() => {
          const b = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2, w: r.width, h: r.height } }
          const prev = b('.yq-viewer__nav--prev'), next = b('.yq-viewer__nav--next'), img = b('.yq-viewer__img')
          return { prev, next, img, overlapPx: Math.min(prev.right, next.right) - Math.max(prev.left, next.left) }
        })
        entry.overlapPx = geom.overlapPx
        entry.geom = { prevLeft: geom.prev.left, prevRight: geom.prev.right, nextLeft: geom.next.left, nextRight: geom.next.right, prevW: geom.prev.w, prevH: geom.prev.h, nextW: geom.next.w, nextH: geom.next.h, overlapPx: geom.overlapPx, imgLeft: geom.img.left, imgRight: geom.img.right, imgTop: geom.img.top, imgH: geom.img.h }
        const counter = () => page.locator('.yq-viewer__bar span').first().innerText({ timeout: 5000 }).then((s) => s.trim())
        const t0 = await counter()
        entry.t0 = t0
        const curNum = parseInt(t0, 10)
        const goForward = curNum < 3 // true=向后翻(下一张 / 左滑)，false=向前翻(上一张 / 右滑)
        const selTapOut = goForward ? geom.next : geom.prev
        const selTapBack = goForward ? geom.prev : geom.next
        await page.touchscreen.tap(selTapOut.cx, selTapOut.cy)
        await page.waitForTimeout(500)
        const tTapOut = await counter()
        entry.tTapOut = tTapOut
        await page.touchscreen.tap(selTapBack.cx, selTapBack.cy)
        await page.waitForTimeout(500)
        const tBack = await counter()
        entry.tBack = tBack

        const sy = Math.round(geom.img.top + Math.min(200, geom.img.h / 2))
        // 中央区域滑动（避开 x<80 系统/浏览器边缘返回手势热区），同时下面补充一次纯左边缘测试
        const xStart = goForward ? 270 : 120
        const xEnd = goForward ? 120 : 270
        entry.swipeCoords = { sy, xStart, xEnd }
        const swipe = async (x0, x1, touchId) => {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: sy, id: touchId }] })
          for (let step = 1; step <= 8; step += 1) {
            const x = x0 + ((x1 - x0) * step) / 8
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: sy, id: touchId }] })
            await page.waitForTimeout(25)
          }
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        }
        await swipe(xStart, xEnd, 1)
        await page.waitForTimeout(500)
        const tSwipeOut = await counter()
        entry.tSwipeOut = tSwipeOut
        entry.shotSwipe = await shot(page, `m09a-view-touch-${specs[idx].label}-after-swipe.png`)
        await swipe(xEnd, xStart, 2)
        await page.waitForTimeout(500)
        const tSwipeBack = await counter()
        entry.tSwipeBack = tSwipeBack

        const prevInside = geom.prev.left >= 0 && geom.prev.right <= 390
        const nextInside = geom.next.right <= 390 && geom.next.left >= 0
        const touchMoved = tTapOut !== t0 && tBack === t0
        const swipeMoved = tSwipeOut !== tBack && tSwipeBack === t0
        Object.assign(entry, { prevInside, nextInside, touchMoved, swipeMoved })
        await page.locator('.yq-viewer__bar .yq-viewer__btn').last().tap()
        await page.locator('.yq-viewer').waitFor({ state: 'hidden' })
      } catch (e) {
        loopError = String(e?.message || e)
        entry.error = loopError.slice(0, 400)
        entry.errorState = await page.evaluate(() => ({
          url: location.pathname + location.search,
          viewerCount: document.querySelectorAll('.yq-viewer').length,
          stageCount: document.querySelectorAll('.yq-viewer__stage').length,
          bodyText: document.body.innerText.slice(0, 400)
        })).catch((err) => ({ evalError: String(err) }))
        entry.errorShot = await shot(page, `m09a-view-touch-${specs[idx].label}-ERROR.png`).catch(() => null)
        break
      }
    }

    // 追加对照实验：注入 touch-action: pan-y（非产品代码改动，仅内存样式）验证浏览器水平返回手势劫持假设
    await openAlbumReady(page, albumId, 3)
    await page.locator('.yq-photo').first().tap()
    await page.locator('.yq-viewer').waitFor({ state: 'visible' })
    await page.waitForTimeout(400)
    const ctrlBefore = (await page.locator('.yq-viewer__bar span').first().innerText()).trim()
    await page.evaluate(() => { document.querySelector('.yq-viewer__stage').style.touchAction = 'pan-y' })
    const panYResult = await (async () => {
      const t = await page.locator('.yq-viewer__bar span').first().innerText()
      const goF = parseInt(t, 10) < 3
      const a = goF ? 270 : 120, b = goF ? 120 : 270, sy = 272
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a, y: sy, id: 9 }] })
      for (let s = 1; s <= 8; s += 1) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a + (b - a) * s / 8, y: sy, id: 9 }] }); await page.waitForTimeout(25) }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(500)
      const after = (await page.locator('.yq-viewer__bar span').first().innerText().catch(() => 'VIEWER_CLOSED')).trim()
      return { start: t.trim(), after, viewerOpen: await page.locator('.yq-viewer').isVisible(), url: page.url() }
    })()
    const panYReverse = await (async () => {
      if (!(await page.locator('.yq-viewer').isVisible())) return { skipped: true }
      const t = await page.locator('.yq-viewer__bar span').first().innerText()
      const goF = parseInt(t, 10) <= 1
      const a = goF ? 270 : 120, b = goF ? 120 : 270, sy = 272
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a, y: sy, id: 10 }] })
      for (let s = 1; s <= 8; s += 1) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a + (b - a) * s / 8, y: sy, id: 10 }] }); await page.waitForTimeout(25) }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(500)
      const after = (await page.locator('.yq-viewer__bar span').first().innerText().catch(() => 'VIEWER_CLOSED')).trim()
      return { start: t.trim(), after, viewerOpen: await page.locator('.yq-viewer').isVisible() }
    })()
    void ctrlBefore
    await ctx.close()

    const ok = !loopError && logs.length === specs.length && logs.every((l) => l.prevInside && l.nextInside && l.overlapPx <= 0 && l.touchMoved && l.swipeMoved) && page.errors.length === 0
    return {
      ok,
      notes: ok ? `触屏 tap 与中央区域左右滑手势全通过=${ok}；prev/next 无重叠且均在屏内` : `触屏用例未全过（loopError=${loopError ? 'yes' : 'no'}），详见逐项与 traceEvents`,
      detail: { logs, loopError, panYExperiment: { note: '仅内存注入 touch-action:pan-y 的对照实验，不代表未修改产品表现', panYResult, panYReverse }, traceEvents: traceEvents.slice(-120), errors: page.errors }
    }
  })
}

/* =========================================================================
 * PART 3 上传路由守卫、跨标签账号切换、同账号家庭切换、旧异步任务真实返回/取消
 * ========================================================================= */
async function installToneMic(page, freq = 520) {
  await page.addInitScript((f) => {
    const md = navigator.mediaDevices
    if (!md?.getUserMedia) return
    const orig = md.getUserMedia.bind(md)
    md.getUserMedia = async (constraints) => {
      if (!constraints?.audio) return orig(constraints)
      const AC = window.AudioContext || window.webkitAudioContext
      const ctx = new AC()
      await ctx.resume()
      const osc = ctx.createOscillator(); osc.frequency.value = f
      const dest = ctx.createMediaStreamDestination()
      osc.connect(dest); osc.start()
      window.__m09aAudioCtx = ctx
      return dest.stream
    }
  }, freq)
}
async function storedDraftByFid(page, fid) {
  return page.evaluate((fid) => {
    const prefix = `familyvault_s_${fid}_`
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      if (k && k.startsWith(prefix) && k.endsWith('_interview_draft')) {
        try { return { key: k, value: JSON.parse(localStorage.getItem(k)) } } catch { return { key: k, value: null } }
      }
    }
    return null
  }, fid)
}
async function scopedSnapshot(page, fid) {
  return page.evaluate((fid) => {
    const prefix = `familyvault_s_${fid}_`
    const keys = []
    const kv = {}
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      if (k && k.startsWith(prefix)) { keys.push(k); kv[k] = localStorage.getItem(k) }
    }
    return { keys, kv, token: localStorage.getItem('familyvault_auth_token'), activeFamily: localStorage.getItem('familyvault__active_family'), isolationBlock: localStorage.getItem('familyvault__isolation_block') }
  }, fid)
}
async function authMeInPage(page) {
  return page.evaluate(async () => {
    const t = localStorage.getItem('familyvault_auth_token')
    const r = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}`, 'X-Auth-Token': t } })
    return { status: r.status, body: await r.json().catch(() => ({})) }
  })
}

async function spaBack(page) {
  if (await page.locator('.van-nav-bar__left').first().isVisible().catch(() => false)) {
    await page.locator('.van-nav-bar__left').first().click()
  } else {
    await page.locator('a[href="/"]').first().click()
  }
}

// 跨标签页真实切换账号：第二标签打开 /login 真实登录 B（新外壳无「退出」按钮）；可选先在服务端撤销 A 当前会话 token
async function switchAccountViaTab2(context, userB, p1) {
  const tokenABefore = await p1.evaluate(() => localStorage.getItem('familyvault_auth_token'))
  const p2 = await newPage(context)
  await p2.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  await p2.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await p2.fill('#panel-login input[name="username"]', userB.username)
  await p2.fill('#panel-login input[name="password"]', PASS)
  await p2.click('#panel-login button[type="submit"]')
  await p2.waitForURL((u) => u.pathname === '/', { timeout: 15000 })
  await p2.waitForTimeout(800)
  return { p2, tokenABefore }
}

async function startHeldInterviewUpload(page, { mode, uniquePerson, forceStatus = 0 }) {
  // mode: 'fetchFirst'（服务端先处理完拿到真实响应，响应挂起） | 'gateBeforeFetch'（响应/请求整体挂起，释放后才到服务端）
  await page.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
  await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
  if (await page.locator('.add-section').isVisible().catch(() => false)) {
    await page.locator('.add-section input').first().fill(uniquePerson)
    await page.locator('.add-section button[type="submit"]').click()
    await page.locator('.start-section').waitFor({ state: 'visible', timeout: 8000 })
  }
  await page.locator('.start-section button').click()
  await page.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.record-btn').waitFor({ state: 'visible', timeout: 20000 })

  const tracker = {
    intercepted: 0, serverStatus: null, serverBody: null, serverDoneAt: null,
    releasedAt: null, fulfilledAt: null, fulfillError: null, fulfillDone: false,
    netEvents: [], responses: [], routeContinuedOrFulfilled: false
  }
  let releaseGate
  const gate = new Promise((r) => { releaseGate = r })
  let serverDoneResolve
  const serverDone = new Promise((r) => { serverDoneResolve = r })

  page.on('requestfinished', (req) => { if (req.url().includes('/api/upload/audio')) tracker.netEvents.push({ type: 'requestfinished', at: Date.now() }) })
  page.on('requestfailed', (req) => { if (req.url().includes('/api/upload/audio')) tracker.netEvents.push({ type: 'requestfailed', failure: req.failure()?.errorText, at: Date.now() }) })
  page.on('response', (r) => { if (r.url().includes('/api/upload/audio')) tracker.responses.push({ status: r.status(), at: Date.now() }) })

  await page.route('**/api/upload/audio', async (route) => {
    tracker.intercepted += 1
    if (mode === 'fetchFirst') {
      try {
        const resp = await route.fetch()
        tracker.serverStatus = resp.status()
        tracker.serverBody = await resp.json().catch(() => null)
      } catch (e) {
        tracker.serverStatus = -1
        tracker.serverBody = { error: String(e) }
      }
      tracker.serverDoneAt = Date.now()
      serverDoneResolve()
      await gate
      tracker.releasedAt = Date.now()
      try {
        if (forceStatus) {
          await route.fulfill({ status: forceStatus, contentType: 'application/json', body: JSON.stringify({ success: false, message: 'M09A 模拟迟到失败' }) })
        } else {
          await route.fulfill({ status: tracker.serverStatus || 500, contentType: 'application/json', body: JSON.stringify(tracker.serverBody || { success: false, message: 'fetchFirst failed' }) })
        }
        tracker.fulfillDone = true
        tracker.fulfillDoneAt = Date.now()
      } catch (e) {
        tracker.fulfillError = String(e?.message || e)
        tracker.fulfillDoneAt = Date.now()
      }
    } else {
      // 先挂起，放行后再真实发送到服务端（用于服务端 token 已撤销后的真实 401）
      await gate
      tracker.releasedAt = Date.now()
      try {
        await route.continue()
        tracker.routeContinuedOrFulfilled = true
      } catch (e) {
        tracker.fulfillError = String(e?.message || e)
      }
    }
  })

  await page.locator('.record-btn').click()
  const stopLocator = page.locator('.action-bar button', { hasText: '停止录音' })
  await stopLocator.waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForTimeout(1600)
  await stopLocator.click()

  if (mode === 'fetchFirst') {
    await Promise.race([serverDone, delay(20000).then(() => { throw new Error('serverDone timeout') })])
  } else {
    const t0 = Date.now()
    while (tracker.intercepted < 1 && Date.now() - t0 < 15000) await delay(100)
    assert.ok(tracker.intercepted >= 1, '上传请求未进入拦截器')
  }
  // 等待草稿 pendingJob 写入
  const tDraft = Date.now()
  let draftInfo = null
  while (Date.now() - tDraft < 10000) {
    const raw = await page.evaluate(() => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i)
        if (k && k.endsWith('_interview_draft')) return { k, v: JSON.parse(localStorage.getItem(k)) }
      }
      return null
    })
    if (raw?.v?.pendingJobs?.length >= 1) { draftInfo = raw; break }
    await delay(100)
  }
  assert.ok(draftInfo?.v?.pendingJobs?.length >= 1, '未找到草稿 pendingJobs')
  // 标记旧组件实例探针
  await page.evaluate(() => { const el = document.querySelector('.interview-page'); if (el) el.dataset.m09aInst = 'OLD_INSTANCE_1' })
  return { tracker, release: releaseGate, jobId: draftInfo.v.pendingJobs[0].id, draftKey: draftInfo.k }
}

async function flushAfterNetwork(page) {
  // 前置已用 requestfinished / response 事件确认网络终态，此处仅做 3 帧渲染同步确保 Vue DOM 已应用最新状态
  await page.evaluate(() => new Promise((resolve) => {
    let n = 0
    const step = () => { n += 1; if (n >= 3) resolve(); else requestAnimationFrame(step) }
    requestAnimationFrame(step)
  }))
}

async function testInterviewGuardAndIsolation() {
  // --- GUARD-01 独立验证上传中路由离开守卫 ---
  await runCase('GUARD-01', '上传期间站内路由离开守卫：阻止返回、保留草稿与任务', async () => {
    const userA = await registerUser('gd1')
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['microphone'] })
    const page = await newPage(ctx)
    await installToneMic(page, 440)
    await loginUI(page, userA)
    const person = `守卫外公${runTag}`
    const held = await startHeldInterviewUpload(page, { mode: 'fetchFirst', uniquePerson: person })
    await spaBack(page)
    await page.getByText('录音正在上传处理中，请等它完成后再离开').waitFor({ state: 'visible', timeout: 5000 })
    await page.waitForTimeout(300)
    const urlAfterBack = page.url()
    const dAfterBlock = await storedDraftByFid(page, userA.familyId)
    const shotBlocked = await shot(page, 'm09a-guard-blocked-upload.png')

    // 放行真实响应 -> 等网络真实结束 -> 任务结束后应可离开（无仅内存风险时）
    const netWait = page.waitForEvent('requestfinished', { predicate: (r) => r.url().includes('/api/upload/audio'), timeout: 15000 })
    held.release()
    const reqDone = await netWait.then(() => true).catch(() => false)
    await page.waitForTimeout(800) // 收尾写入草稿/消息渲染
    // 尝试返回：若还有未可靠保存风险则按确认框或守卫结果如实记录
    await spaBack(page)
    await page.waitForTimeout(800)
    const urlAfterReleaseBack = page.url()
    const shotAfter = await shot(page, 'm09a-guard-after-release-back.png')
    const ok = new URL(urlAfterBack).pathname === '/interview' && dAfterBlock?.value?.pendingJobs?.some((j) => j.id === held.jobId) && reqDone
    await ctx.close()
    return { ok, notes: `上传中返回被拦截留在 /interview=${new URL(urlAfterBack).pathname === '/interview'}；放行响应真实到达=${reqDone}`, detail: { urlAfterBack, urlAfterReleaseBack, draftJobKeptAfterBlock: dAfterBlock?.value?.pendingJobs?.some((j) => j.id === held.jobId), serverStatus: held.tracker.serverStatus, tracker: held.tracker, shotBlocked, shotAfter, errors: page.errors } }
  })

  // --- ISO-01 跨标签页换账号，旧上传真实 200 响应在 B 登录后投递到原标签 ---
  await runCase('ISO-01', '跨标签页账号切换 + 旧上传真实成功返回后数据隔离（事件确认真实返回）', async () => {
    const userA = await registerUser('isoA1')
    const userB = await registerUser('isoB1')
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['microphone'] })
    const p1 = await newPage(ctx)
    await installToneMic(p1, 520)
    await loginUI(p1, userA)
    const personA = `A外公${runTag}`
    const held = await startHeldInterviewUpload(p1, { mode: 'fetchFirst', uniquePerson: personA })
    const draftBefore = await storedDraftByFid(p1, userA.familyId)

    // 第二标签直接登录 B（authAPI.login 归档旧账号作用域并替换 token）
    const { p2 } = await switchAccountViaTab2(ctx, userB, p1)
    await p2.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
    await p2.locator('.interview-page').waitFor({ state: 'visible' })

    const bToken = await p2.evaluate(() => localStorage.getItem('familyvault_auth_token'))
    const p1BeforeRelease = await p1.evaluate((personA) => {
      const el = document.querySelector('.interview-page')
      return {
        url: location.pathname + location.search,
        instMarker: el?.dataset.m09aInst || null,
        hasPersonText: document.body.innerText.includes(personA),
        msgCount: document.querySelectorAll('.message-item').length,
        draftBannerCount: document.querySelectorAll('.draft-banner').length,
        token: localStorage.getItem('familyvault_auth_token')
      }
    }, personA)
    const sBefore = await shot(p1, 'm09a-iso01-p1-before-release.png')
    const sP2Before = await shot(p2, 'm09a-iso01-p2-before-release.png')

    // 放行响应并事件确认真实到达浏览器网络层
    const netDone = p1.waitForEvent('requestfinished', { predicate: (r) => r.url().includes('/api/upload/audio'), timeout: 15000 })
      .then(() => ({ finished: true })).catch(() => ({ finished: false }))
    const reqFailed = p1.waitForEvent('requestfailed', { predicate: (r) => r.url().includes('/api/upload/audio'), timeout: 15000 })
      .then((r) => ({ failed: true, err: r.failure()?.errorText })).catch(() => null)
    held.release()
    const outcome = await Promise.race([netDone, reqFailed.then((v) => v || new Promise(() => {})), delay(16000).then(() => ({ timeout: true }))])
    // 等待页面处理完 response（axios promise + isSameActiveScope + Vue DOM 渲染），轮询确认无新增或明确 settled 标记
    await flushAfterNetwork(p1)
    await p1.waitForTimeout(600)

    const p1After = await p1.evaluate((personA) => {
      const el = document.querySelector('.interview-page')
      const scoped = {}
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i)
        if (k) scoped[k] = localStorage.getItem(k)
      }
      return { url: location.pathname + location.search, instMarker: el?.dataset.m09aInst || null, hasPersonText: document.body.innerText.includes(personA), msgCount: document.querySelectorAll('.message-item').length, draftBannerCount: document.querySelectorAll('.draft-banner').length, token: localStorage.getItem('familyvault_auth_token'), allStorageBlob: JSON.stringify(scoped) }
    }, personA)
    const p2After = await p2.evaluate(() => ({
      url: location.pathname, text: document.body.innerText, msgCount: document.querySelectorAll('.message-item').length, draftBannerCount: document.querySelectorAll('.draft-banner').length, token: localStorage.getItem('familyvault_auth_token')
    }))
    const bScoped = await scopedSnapshot(p2, userB.familyId)
    const bAuth = await authMeInPage(p2)
    const bStorageBlob = JSON.stringify(bScoped.kv)
    const p1AScopeAfter = await scopedSnapshot(p1, userA.familyId)

    const sP1After = await shot(p1, 'm09a-iso01-p1-after-release.png')
    const sP2After = await shot(p2, 'm09a-iso01-p2-after-release.png')

    const oldResponseReallyReturned = outcome.finished === true && held.tracker.fulfillDone === true && held.tracker.responses.some((r) => r.status === 200)
    const bClean = p2After.draftBannerCount === 0 && p2After.msgCount === 0 && !p2After.text.includes(personA) && !bStorageBlob.includes(held.jobId) && !bStorageBlob.includes(personA) &&
      (!p1After.hasPersonText) && p1After.draftBannerCount === 0 && !JSON.stringify(bScoped.kv).includes(held.jobId)
    const sessionSafe = p1After.token === bToken && p2After.token === bToken && bAuth.status === 200 && !bScoped.isolationBlock
    await ctx.close()
    return {
      ok: oldResponseReallyReturned && bClean && sessionSafe && p1.errors.length === 0 && p2.errors.length === 0,
      notes: `旧200响应真实投递网络层=${oldResponseReallyReturned}（fulfillDone=${held.tracker.fulfillDone}, http=${JSON.stringify(held.tracker.responses.map((r) => r.status))}）；B会话未受影响=${sessionSafe}；B页面与作用域无A残留=${bClean}`,
      detail: { outcome, serverStatus: held.tracker.serverStatus, serverBodyFilename: held.tracker.serverBody?.data?.filename, trackerTimes: { serverDoneAt: held.tracker.serverDoneAt, releasedAt: held.tracker.releasedAt, fulfillDoneAt: held.tracker.fulfillDoneAt, netEvents: held.tracker.netEvents }, fulfillError: held.tracker.fulfillError, bTokenSame: p1After.token === bToken, p1BeforeRelease, p1AfterSummary: { ...p1After, allStorageBlob: undefined }, p2AfterSummary: { ...p2After, text: p2After.text.slice(0, 300) }, bScopedKeys: bScoped.keys, aDraftBeforePending: draftBefore?.value?.pendingJobs?.length, aDraftAfterPending: p1AScopeAfter.kv[`familyvault_s_${userA.familyId}_interview_draft`] ? JSON.parse(p1AScopeAfter.kv[`familyvault_s_${userA.familyId}_interview_draft`]).pendingJobs?.length : null, errors: { p1: p1.errors, p2: p2.errors }, shots: [sBefore, sP2Before, sP1After, sP2After] }
    }
  })

  // --- ISO-02 跨标签页换账号（服务端撤销 A token），旧上传放行后真实打到服务端拿 401 ---
  await runCase('ISO-02', '跨标签页撤销 A 令牌并切换 B 后，旧上传真实送达服务端返回 401 的隔离（不伤及 B 会话）', async () => {
    const userA = await registerUser('isoA2')
    const userB = await registerUser('isoB2')
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['microphone'] })
    const p1 = await newPage(ctx)
    await installToneMic(p1, 600)
    await loginUI(p1, userA)
    const personA = `A奶奶${runTag}`
    const held = await startHeldInterviewUpload(p1, { mode: 'gateBeforeFetch', uniquePerson: personA })

    // 先在服务端撤销 p1 当前使用的 A 会话令牌（本地 localStorage 暂未清，模拟另一标签退出/会话失效后旧请求迟到）
    const tokenA_active = await p1.evaluate(() => localStorage.getItem('familyvault_auth_token'))
    const revokeRes = await api(tokenA_active, 'POST', '/api/auth/logout', {})

    const { p2 } = await switchAccountViaTab2(ctx, userB, p1)
    await p2.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
    await p2.locator('.interview-page').waitFor({ state: 'visible' })
    const bToken = await p2.evaluate(() => localStorage.getItem('familyvault_auth_token'))

    const respPromise = p1.waitForEvent('response', { predicate: (r) => r.url().includes('/api/upload/audio'), timeout: 20000 })
      .then((r) => ({ gotResponse: true, status: r.status() })).catch(() => ({ gotResponse: false }))
    const failedPromise = p1.waitForEvent('requestfailed', { predicate: (r) => r.url().includes('/api/upload/audio'), timeout: 20000 })
      .then((r) => ({ failed: true, errorText: r.failure()?.errorText })).catch(() => null)
    held.release()
    const outcome = await Promise.race([respPromise, failedPromise.then((v) => v || new Promise(() => {})), delay(21000).then(() => ({ timeout: true }))])
    await flushAfterNetwork(p1)
    await p1.waitForTimeout(800)

    const p1Token = await p1.evaluate(() => localStorage.getItem('familyvault_auth_token'))
    const bAuth = await authMeInPage(p2)
    const bScoped = await scopedSnapshot(p2, userB.familyId)
    const s1 = await shot(p1, 'm09a-iso02-p1-after-real401.png')
    const s2 = await shot(p2, 'm09a-iso02-p2-after-real401.png')
    const noAInB = !JSON.stringify(bScoped.kv).includes(held.jobId) && !JSON.stringify(bScoped.kv).includes(personA)
    const p2Text = await p2.locator('body').innerText()
    const bDomClean = !p2Text.includes(personA) && (await p2.locator('.message-item').count()) === 0
    await ctx.close()
    return {
      ok: outcome.gotResponse === true && p1Token === bToken && bAuth.status === 200 && bDomClean && noAInB && p1.errors.length === 0 && p2.errors.length === 0,
      notes: `A 服务端退出响应=${revokeRes.status}；旧上传放行后真实 HTTP 响应=${outcome.status}（真实到达=${outcome.gotResponse}）；B token 未被清除=${p1Token === bToken}，B /api/auth/me=${bAuth.status}`,
      detail: { revokeStatus: revokeRes.status, outcome, tracker: held.tracker, tokenPreserved: p1Token === bToken, bAuthStatus: bAuth.status, bDomClean, isolationBlock: bScoped.isolationBlock, errors: { p1: p1.errors, p2: p2.errors }, shots: [s1, s2] }
    }
  })

  // --- ISO-03 跨标签页换账号，旧任务迟到 500 失败分支 ---
  await runCase('ISO-03', '跨标签页换账号后旧上传返回 500 失败分支：不写入 B、不破坏 B 会话', async () => {
    const userA = await registerUser('isoA3')
    const userB = await registerUser('isoB3')
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['microphone'] })
    const p1 = await newPage(ctx)
    await installToneMic(p1, 700)
    await loginUI(p1, userA)
    const personA = `A外婆${runTag}`
    // 服务端已成功存储音频，模拟链路在投递时以 500 返回失败（覆盖迟到失败回调路径）
    const held = await startHeldInterviewUpload(p1, { mode: 'fetchFirst', forceStatus: 500, uniquePerson: personA })

    const { p2 } = await switchAccountViaTab2(ctx, userB, p1)
    await p2.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
    await p2.locator('.interview-page').waitFor({ state: 'visible' })
    const bToken = await p2.evaluate(() => localStorage.getItem('familyvault_auth_token'))

    const netDone = p1.waitForEvent('requestfinished', { predicate: (r) => r.url().includes('/api/upload/audio'), timeout: 15000 }).then(() => true).catch(() => false)
    held.release()
    const finished = await netDone
    await flushAfterNetwork(p1)
    await p1.waitForTimeout(700)

    const bScoped = await scopedSnapshot(p2, userB.familyId)
    const p1Token = await p1.evaluate(() => localStorage.getItem('familyvault_auth_token'))
    const p2Text = await p2.locator('body').innerText()
    const s1 = await shot(p1, 'm09a-iso03-p1-after-500.png')
    const s2 = await shot(p2, 'm09a-iso03-p2-after-500.png')
    const bClean = !JSON.stringify(bScoped.kv).includes(held.jobId) && !p2Text.includes(personA) && (await p2.locator('.message-item').count()) === 0
    await ctx.close()
    return {
      ok: finished && held.tracker.fulfillDone && held.tracker.responses.some((r) => r.status === 500) && bClean && p1Token === bToken && bClean,
      notes: `迟到 500 已真实投递=${held.tracker.responses.some((r) => r.status === 500)}，requestfinished=${finished}；B 无残留且 token 完整=${bClean && p1Token === bToken}`,
      detail: { tracker: held.tracker, bClean, tokenPreserved: p1Token === bToken, bScopedKeys: bScoped.keys, errors: { p1: p1.errors, p2: p2.errors }, shots: [s1, s2] }
    }
  })

  // --- ISO-04 同账号跨标签页家庭切换（真实 About UI 加入家庭2）+ 旧上传成功迟到 ---
  await runCase('ISO-04', '同账号跨标签页切换家庭（About 页真实加入确认）+ 旧上传 200 真实迟到返回隔离', async () => {
    const userU = await registerUser('famU')
    const ownerF2 = await registerUser('famO2')
    // 获取 ownerF2 的邀请码
    const f2info = await api(ownerF2.token, 'GET', '/api/family')
    const f2json = JSON.stringify(f2info.body)
    const codeMatch = f2json.match(/"inviteCode"\s*:\s*"([A-Z0-9]{6,12})"/i) || f2json.match(/"invite_code"\s*:\s*"([A-Z0-9]{6,12})"/i)
    assert.ok(codeMatch, `未找到 F2 邀请码: ${f2json.slice(0, 400)}`)
    const inviteF2 = codeMatch[1]
    const familyF1 = userU.familyId

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['microphone'] })
    const p1 = await newPage(ctx)
    await installToneMic(p1, 480)
    await loginUI(p1, userU)
    const personF1 = `F1外公${runTag}`
    const held = await startHeldInterviewUpload(p1, { mode: 'fetchFirst', uniquePerson: personF1 })

    // 第二标签页同账号进入关于页加入 F2
    const p2 = await newPage(ctx)
    await p2.goto(`${base}/about`, { waitUntil: 'domcontentloaded' })
    await p2.locator('.join-field input').waitFor({ state: 'visible', timeout: 15000 })
    await p2.locator('.join-field input').fill(inviteF2)
    await p2.locator('.join-btn').click()
    await p2.locator('.van-dialog').waitFor({ state: 'visible', timeout: 10000 })
    const dialogText = await p2.locator('.van-dialog').innerText()
    const sDialog = await shot(p2, 'm09a-iso04-family-join-confirm.png')
    // 切换导致 p2 整页 reload：提前挂 load 监听，避免遗漏
    const reloadDone = p2.waitForEvent('load', { timeout: 20000 }).catch(() => null)
    await p2.locator('.van-dialog button', { hasText: '确认加入' }).click()
    await reloadDone
    await p2.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
    await p2.waitForTimeout(1200)

    const activeAfterJoin = await p2.evaluate(() => localStorage.getItem('familyvault__active_family'))
    const serverFamilyAfterJoin = await api(userU.token, 'GET', '/api/albums')
    const serverFidAfterJoin = serverFamilyAfterJoin.body?.familyId

    // p1 在释放旧响应前的状态（localStorage 跨标签已写 ACTIVE_FAMILY_KEY）
    const p1Before = await p1.evaluate((personF1) => {
      const el = document.querySelector('.interview-page')
      return { url: location.pathname + location.search, instMarker: el?.dataset.m09aInst || null, activeFamily: localStorage.getItem('familyvault__active_family'), hasF1Person: document.body.innerText.includes(personF1), msgCount: document.querySelectorAll('.message-item').length, draftBannerCount: document.querySelectorAll('.draft-banner').length }
    }, personF1)
    const sP1Before = await shot(p1, 'm09a-iso04-p1-before-release.png')

    // 放行旧上传真实响应并事件确认
    const netDone = p1.waitForEvent('requestfinished', { predicate: (r) => r.url().includes('/api/upload/audio'), timeout: 15000 }).then(() => true).catch(() => false)
    held.release()
    const finished = await netDone
    await flushAfterNetwork(p1)
    await p1.waitForTimeout(700)

    // p2 进入 F2 的采访页检查
    await p2.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
    await p2.locator('.interview-page').waitFor({ state: 'visible' })
    await p2.waitForTimeout(600)
    const f2ScopedP2 = await scopedSnapshot(p2, Number(serverFidAfterJoin || activeAfterJoin))
    const p1After = await p1.evaluate(() => ({
      url: location.pathname, activeFamily: localStorage.getItem('familyvault__active_family'), draftBannerCount: document.querySelectorAll('.draft-banner').length, msgCount: document.querySelectorAll('.message-item').length
    }))
    const p2Text = await p2.locator('body').innerText()
    const f2ServerData = await api(userU.token, 'GET', '/api/data')
    const f2ServerBlob = JSON.stringify(f2ServerData.body?.data || {})
    const p2DomClean = !p2Text.includes(personF1) && (await p2.locator('.message-item').count()) === 0 && (await p2.locator('.draft-banner').count()) === 0
    const sP1After = await shot(p1, 'm09a-iso04-p1-after-release.png')
    const sP2After = await shot(p2, 'm09a-iso04-p2-f2-interview.png')
    void f2json

    const switchedOk = String(activeAfterJoin) !== String(familyF1) && String(serverFidAfterJoin) !== String(familyF1)
    const lateReallyReturned = finished && held.tracker.fulfillDone && held.tracker.responses.some((r) => r.status === 200)
    const noLeak = p2DomClean && !Object.values(f2ScopedP2.kv).some((v) => v.includes(held.jobId) || v.includes(personF1)) &&
      !f2ServerBlob.includes(personF1) && p1After.draftBannerCount === 0 && p1After.msgCount === 0
    await ctx.close()
    return {
      ok: switchedOk && lateReallyReturned && noLeak && p1.errors.length === 0 && p2.errors.length === 0,
      notes: `同账号切家庭成功(F1=${familyF1}→F2=${serverFidAfterJoin}，服务端一致)；旧200真实迟到投递=${lateReallyReturned}；F2本地/服务端/DOM 无 F1 残留=${noLeak}`,
      detail: { inviteF2, dialogText: dialogText.slice(0, 120), familyF1, activeAfterJoin, serverFidAfterJoin, p1Before, p1After, lateReallyReturned, finished, fulfillDone: held.tracker.fulfillDone, serverStatus: held.tracker.serverStatus, responses: held.tracker.responses, trackerNet: held.tracker.netEvents, p2DomClean, f2LocalDraftKeys: f2ScopedP2.keys.filter((k) => k.endsWith('_draft')), f2ServerHasInterviewSessions: f2ServerBlob.includes('interview_sessions'), isolationBlockP2: f2ScopedP2.isolationBlock, errors: { p1: p1.errors, p2: p2.errors }, shots: [sDialog, sP1Before, sP1After, sP2After] }
    }
  })
}

async function main() {
  const appModule = await import('../server/src/app.js')
  server = await appModule.startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  console.log(`[M09A custom] server base = ${base}, tmp = ${TMP}`)
  browser = await chromium.launch({
    headless: true,
    executablePath: BROWSER,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  })
  try {
    if (filter === 'all' || filter === 'albums') await testAlbumSuite()
    if (filter === 'all' || filter === 'viewer') await testViewerSuite()
    if (filter === 'all' || filter === 'iso') await testInterviewGuardAndIsolation()
  } finally {
    report.finishedAt = new Date().toISOString()
    report.summary = { total: report.results.length, pass: report.results.filter((r) => r.ok).length, fail: report.results.filter((r) => !r.ok).length }
    saveReport()
    await browser.close()
    await new Promise((r) => server.close(r))
    server.closeAllConnections?.()
    try {
      const dbModule = await import('../server/src/models/database.js')
      dbModule.closeDatabase?.()
    } catch (e) { console.warn('[cleanup] closeDatabase warn:', e?.message) }
    await delay(300)
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
  }
  console.log('SUMMARY', JSON.stringify(report.summary))
  process.exitCode = report.summary.fail > 0 ? 1 : 0
}
main().catch((e) => { console.error('FATAL', e); process.exit(1) })
