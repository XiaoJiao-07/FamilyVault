// 第十九阶段 P1：真实浏览器端媒体缓存与撤销验收（Playwright + 真实服务端 + 构建后的真实前端）
//
// 运行：
//   npm run build
//   E2E_BROWSER_PATH="C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" node --test e2e/media-cache-revocation-e2e.test.mjs
// CI（Linux）：安装 Playwright chromium 后默认无头运行：node --test e2e/media-cache-revocation-e2e.test.mjs
//
// 覆盖（全部通过真实 Chromium 的 HTTP 缓存与图片/音频加载链路）：
// 1. 同账号正常展示：图片/音频签名响应 Cache-Control: private, no-store，
//    同一链接重复加载每次都回源，浏览器缓存（only-if-cached）中没有该响应；
// 2. 跨账号/账号切换：A 加载媒体后退出登录、登录 B；A 的会话已被撤销，
//    旧媒体链接回源必须返回 401（media-session-revoked），无法命中浏览器缓存；
//    B 无法通过签名接口为 A 家庭媒体换取新链接；
// 3. 家庭切换：A 加入 B 家庭后，旧家庭媒体链接立即 403（membership 实时校验），
//    即使浏览器此前显示过该图片，也不能从缓存继续展示；
// 4. 退出登录（第二十阶段）：A 退出后旧媒体链接回源必须返回 401（不再只依赖 no-store）；
// 5. 签名过期：短 TTL 签名链接过期前可展示、过期后重新加载返回 403，
//    浏览器不得用缓存继续显示旧图片；
// 6. 成员被移除：有效会话下旧媒体链接回源必须返回 403 membership-required。
//
// 所有数据在系统临时目录与临时数据库中创建；不触碰生产数据/媒体。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-media-cache-'))
const DIST_INDEX = path.resolve(__dirname, '../client/dist/index.html')
if (!fs.existsSync(DIST_INDEX)) {
  throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
}

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'media-cache-e2e-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'media-cache-e2e-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'media-cache-admin-password-2026!'
process.env.INITIAL_INVITATION_CODE = 'MCACHE01'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
// 44 字节 WAV 头 + 静音采样（与服务端媒体测试 fixture 一致）
const WAV_BYTES = Buffer.concat([
  Buffer.from(
    '524946462400000057415645666d74201000000001000100401f0000803e0000020010006461746100000000',
    'hex'
  ),
  Buffer.alloc(64)
])

const NON_MEDIA_UPLOAD_ROUTES = new Set([
  '/api/upload/sign',
  '/api/upload/image',
  '/api/upload/audio',
  '/api/upload/integrity',
  '/api/upload/manifest',
  '/api/upload/backup',
  '/api/upload/restore'
])

function isMediaDownloadUrl(raw) {
  try {
    const url = new URL(raw)
    return url.pathname.startsWith('/api/upload/') && !NON_MEDIA_UPLOAD_ROUTES.has(url.pathname)
  } catch {
    return false
  }
}

let server
let base
let browser
let mediaAccess
let databaseModule

test.before(async () => {
  const appModule = await import('../server/src/app.js')
  mediaAccess = await import('../server/src/services/mediaAccess.js')
  databaseModule = await import('../server/src/models/database.js')
  server = await appModule.startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
      : undefined)
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
})

test.after(async () => {
  if (browser) await browser.close()
  if (server) await new Promise(resolve => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function sidFromToken(token) {
  const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))
  return payload.sid
}

async function browserToken(page) {
  const token = await page.evaluate(() => localStorage.getItem('familyvault_auth_token'))
  assert.ok(token, '浏览器登录后应存在本地登录令牌')
  return token
}

let userSeq = 0
async function registerUser(prefix = 'mc') {
  userSeq += 1
  const username = `${prefix}_${userSeq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName: username,
      password: 'media-cache-pass-123',
      invitationCode: 'MCACHE01'
    })
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return {
    token: body.token,
    userId: body.user.id,
    familyId: body.family.id,
    family: body.family,
    username,
    displayName: username
  }
}

async function uploadAs(user, bytes, { kind = 'image', mime = 'image/png', name = 'probe.png' } = {}) {
  const form = new FormData()
  if (kind === 'image') {
    form.append('image', new Blob([bytes], { type: mime }), name)
  } else {
    form.append('audio', new Blob([bytes], { type: mime }), name)
    form.append('duration', '0')
  }
  const res = await fetch(`${base}/api/upload/${kind}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}`, 'X-Auth-Token': user.token },
    body: form
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  assert.equal(body.success, true)
  return body.data
}

/** 打开真实浏览器上下文，并用 CDP 记录该页面所有媒体请求的缓存来源 */
async function openTrackedPage() {
  const context = await browser.newContext()
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message || String(error)))
  await page.addInitScript(() => {
    try {
      if (location.protocol === 'http:' || location.protocol === 'https:') {
        localStorage.setItem('welcomeShown', 'true')
      }
    } catch { /* ignore */ }
  })

  const mediaResponses = [] // { url, status, cacheControl, pragma, contentType, integrity, fromServiceWorker }
  page.on('response', res => {
    if (!isMediaDownloadUrl(res.url())) return
    const headers = res.headers()
    mediaResponses.push({
      url: res.url(),
      status: res.status(),
      cacheControl: headers['cache-control'] || '',
      pragma: headers['pragma'] || '',
      contentType: headers['content-type'] || '',
      integrity: headers['x-media-integrity'] || '',
      fromServiceWorker: res.fromServiceWorker()
    })
  })

  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  const cacheServed = []
  const cdpMediaResponses = []
  cdp.on('Network.requestServedFromCache', event => cacheServed.push(event.requestId))
  cdp.on('Network.responseReceived', event => {
    if (!isMediaDownloadUrl(event.response.url)) return
    cdpMediaResponses.push({
      requestId: event.requestId,
      url: event.response.url,
      status: event.response.status,
      fromDiskCache: Boolean(event.response.fromDiskCache),
      fromPrefetchCache: Boolean(event.response.fromPrefetchCache),
      fromServiceWorker: Boolean(event.response.fromServiceWorker)
    })
  })

  function responsesFor(filename) {
    return mediaResponses.filter(item => new URL(item.url).pathname === `/api/upload/${filename}`)
  }
  function cdpFor(filename) {
    return cdpMediaResponses.filter(item => new URL(item.url).pathname === `/api/upload/${filename}`)
  }
  function cachedFor(filename) {
    const ids = new Set(cdpFor(filename).map(item => item.requestId))
    return cacheServed.filter(id => ids.has(id)).length
  }

  return { context, page, pageErrors, mediaResponses, cdpMediaResponses, cacheServed, responsesFor, cdpFor, cachedFor }
}

async function loginUI(page, user) {
  if (!page.url().startsWith(base) || !page.url().includes('/login')) {
    await page.goto(`${base}/login`)
  }
  await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('#panel-login input[name="username"]').fill(user.username)
  await page.locator('#panel-login input[name="password"]').fill('media-cache-pass-123')
  await page.locator('#panel-login button[type="submit"]').click()
  await page.waitForURL(url => url.pathname === '/', { timeout: 15000 })
  await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
}

async function logoutUI(page) {
  await page.getByRole('button', { name: '退出', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
}

/** 在真实页面上下文中用 <img> 加载媒体（走浏览器正常图片缓存链路） */
async function loadImageInPage(page, url) {
  return page.evaluate(target => new Promise(resolve => {
    const img = new Image()
    img.alt = 'probe'
    img.onload = () => {
      const result = { ok: true, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight }
      img.remove()
      resolve(result)
    }
    img.onerror = () => {
      const result = { ok: false, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight }
      img.remove()
      resolve(result)
    }
    img.src = target
    document.body.appendChild(img)
  }), url)
}

/** 浏览器缓存直查：only-if-cached 在无缓存条目时 reject，命中缓存时返回响应 */
async function probeBrowserCacheOnly(page, url) {
  return page.evaluate(async target => {
    try {
      const res = await fetch(target, { cache: 'only-if-cached', mode: 'same-origin' })
      return { servedFromBrowserCache: true, status: res.status }
    } catch (error) {
      return { servedFromBrowserCache: false, error: String(error?.message || error) }
    }
  }, url)
}

function assertNoBrowserCacheServed(tracked, filename, contextLabel) {
  assert.equal(tracked.cachedFor(filename), 0, `${contextLabel}: 媒体请求不应由浏览器缓存直接返回`)
  for (const item of tracked.cdpFor(filename)) {
    assert.equal(item.fromDiskCache, false, `${contextLabel}: 不应命中磁盘缓存`)
    assert.equal(item.fromPrefetchCache, false, `${contextLabel}: 不应命中预取缓存`)
    assert.equal(item.fromServiceWorker, false, `${contextLabel}: 不应由 Service Worker 缓存返回`)
  }
  for (const item of tracked.responsesFor(filename)) {
    assert.equal(item.fromServiceWorker, false, `${contextLabel}: 响应不应来自 Service Worker`)
    assert.equal(item.cacheControl, 'private, no-store', `${contextLabel}: 必须声明 private, no-store`)
  }
}

test('1. 同账号正常展示：图片/音频响应 no-store，重复加载同一签名链接必须每次回源', async () => {
  const userA = await registerUser('mc_norm')
  const photo = await uploadAs(userA, PNG_BYTES, { kind: 'image', mime: 'image/png', name: 'normal.png' })
  const audio = await uploadAs(userA, WAV_BYTES, { kind: 'audio', mime: 'audio/wav', name: 'normal.wav' })
  assert.equal(photo.kind, 'image')
  assert.equal(audio.kind, 'audio')

  const tracked = await openTrackedPage()
  try {
    await loginUI(tracked.page, userA)

    // 图片正常显示
    const first = await loadImageInPage(tracked.page, photo.url)
    assert.equal(first.ok, true, '签名图片应能在真实浏览器中正常显示')
    assert.ok(first.naturalWidth > 0)
    await delay(100)
    let imageResponses = tracked.responsesFor(photo.filename)
    assert.equal(imageResponses.length, 1, '首次加载应产生 1 次网络响应')
    assert.equal(imageResponses[0].status, 200)
    assert.equal(imageResponses[0].cacheControl, 'private, no-store')
    assert.equal(imageResponses[0].pragma, 'no-cache')
    assert.equal(imageResponses[0].contentType, 'image/png')
    assert.equal(imageResponses[0].integrity, 'verified')

    // 浏览器 HTTP 缓存中不应存在该媒体
    const cacheProbe = await probeBrowserCacheOnly(tracked.page, photo.url)
    assert.equal(cacheProbe.servedFromBrowserCache, false, 'no-store 响应不得进入浏览器 HTTP 缓存')

    // 同一签名 URL 再次加载：必须重新回源，而不是用内存/磁盘缓存
    const second = await loadImageInPage(tracked.page, photo.url)
    assert.equal(second.ok, true)
    await delay(100)
    imageResponses = tracked.responsesFor(photo.filename)
    assert.equal(imageResponses.length, 2, '重复加载同一 URL 必须再次回源')
    assert.equal(imageResponses[1].status, 200)
    assert.equal(tracked.cdpFor(photo.filename).length >= 2, true)
    assertNoBrowserCacheServed(tracked, photo.filename, '同账号图片')

    // 音频在浏览器中通过同源 fetch 加载（模拟播放/下载取流）：字节完整且两次都回源
    const audioProbe = await tracked.page.evaluate(async target => {
      const first = await fetch(target)
      const firstBytes = (await first.arrayBuffer()).byteLength
      const firstHeaders = {
        cacheControl: first.headers.get('cache-control'),
        pragma: first.headers.get('pragma'),
        contentType: first.headers.get('content-type')
      }
      const second = await fetch(target)
      const secondBytes = (await second.arrayBuffer()).byteLength
      return { firstStatus: first.status, secondStatus: second.status, firstBytes, secondBytes, firstHeaders }
    }, audio.url)
    assert.equal(audioProbe.firstStatus, 200)
    assert.equal(audioProbe.secondStatus, 200)
    assert.equal(audioProbe.firstBytes, WAV_BYTES.length)
    assert.equal(audioProbe.secondBytes, WAV_BYTES.length)
    assert.equal(audioProbe.firstHeaders.cacheControl, 'private, no-store')
    assert.equal(audioProbe.firstHeaders.pragma, 'no-cache')
    assert.match(audioProbe.firstHeaders.contentType, /audio\/wav/)
    await delay(100)
    assert.equal(tracked.responsesFor(audio.filename).length, 2, '音频两次取流都必须回源')
    assertNoBrowserCacheServed(tracked, audio.filename, '同账号音频')
    assert.deepEqual(tracked.pageErrors, [], `页面出现未捕获错误: ${tracked.pageErrors.join('; ')}`)
  } finally {
    await tracked.context.close()
  }
})

test('2. 跨账号：A 加载后退出并登录 B，旧家庭媒体不能由浏览器缓存提供，B 也无法换取该媒体签名', async () => {
  const userA = await registerUser('mc_acc_a')
  const userB = await registerUser('mc_acc_b')

  const tracked = await openTrackedPage()
  try {
    await loginUI(tracked.page, userA)
    // 媒体必须由当前浏览器登录会话上传/签发（真实用户路径），否则退出登录撤销的将是另一个会话
    const activeUserA = { ...userA, token: await browserToken(tracked.page) }
    const photo = await uploadAs(activeUserA, PNG_BYTES, { kind: 'image', name: 'account-a.png' })
    const shown = await loadImageInPage(tracked.page, photo.url)
    assert.equal(shown.ok, true)
    await delay(100)
    assert.equal(tracked.responsesFor(photo.filename).length, 1)

    // 退出 A 并登录 B（同一浏览器上下文 = 同一 HTTP 缓存分区）
    await logoutUI(tracked.page)
    await loginUI(tracked.page, userB)
    assert.equal((await probeBrowserCacheOnly(tracked.page, photo.url)).servedFromBrowserCache, false,
      '账号切换后浏览器缓存不得保留 A 家庭媒体')

    // B 用自己的凭证无法为 A 家庭媒体换取签名链接；B 的数据作用域里也没有该媒体
    const signAsB = await tracked.page.evaluate(async filename => {
      const token = localStorage.getItem('familyvault_auth_token')
      const res = await fetch(`/api/upload/sign?names=${encodeURIComponent(filename)}`, {
        headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
      })
      const body = await res.json()
      const dataRes = await fetch('/api/data', {
        headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
      })
      const data = await dataRes.json()
      return {
        status: res.status,
        urls: body.urls || {},
        keys: Object.keys(body.urls || {}),
        familyId: data.familyId,
        dataMentionsMedia: JSON.stringify(data.data || {}).includes(filename)
      }
    }, photo.filename)
    assert.equal(signAsB.status, 200)
    assert.deepEqual(signAsB.keys, [], 'B 不应获得 A 家庭媒体的签名链接')
    assert.equal(signAsB.familyId, userB.familyId)
    assert.equal(signAsB.dataMentionsMedia, false, 'B 的家庭数据不应引用 A 家庭媒体')

    // B 在页面中重新请求 A 的旧链接：必须回源，且因 A 的登录会话已随退出撤销，服务端返回 401
    const reused = await loadImageInPage(tracked.page, photo.url)
    assert.equal(reused.ok, false, '账号切换后旧会话的媒体链接不得继续显示')
    await delay(150)
    const responses = tracked.responsesFor(photo.filename)
    assert.equal(responses.length, 2, '旧链接必须再次回源，而非从缓存直接返回')
    assert.equal(responses[1].status, 401, '退出登录后旧媒体链接必须返回 401')
    assert.equal(responses[1].cacheControl, 'private, no-store')
    const oldLinkRejection = await fetch(`${base}${photo.url}`)
    assert.equal(oldLinkRejection.status, 401)
    assert.equal((await oldLinkRejection.json()).reason, 'media-session-revoked')
    assertNoBrowserCacheServed(tracked, photo.filename, '跨账号')
    assert.deepEqual(tracked.pageErrors, [], `页面出现未捕获错误: ${tracked.pageErrors.join('; ')}`)
  } finally {
    await tracked.context.close()
  }
})

test('3. 家庭切换：A 加入 B 家庭后旧家庭媒体立即 403，浏览器不得从缓存继续展示旧图片', async () => {
  const userA = await registerUser('mc_sw_a')
  const userB = await registerUser('mc_sw_b')

  const tracked = await openTrackedPage()
  try {
    await loginUI(tracked.page, userA)
    const activeUserA = { ...userA, token: await browserToken(tracked.page) }
    const photo = await uploadAs(activeUserA, PNG_BYTES, { kind: 'image', name: 'family-a.png' })
    const before = await loadImageInPage(tracked.page, photo.url)
    assert.equal(before.ok, true, '切换前 A 应能正常看到本家庭媒体')
    await delay(100)
    assert.equal(tracked.responsesFor(photo.filename).length, 1)

    // 真实调用服务端加入家庭接口：A 的 membership 从 A 家庭切换到 B 家庭
    const joinRes = await fetch(`${base}/api/family/join`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeUserA.token}`,
        'X-Auth-Token': activeUserA.token
      },
      body: JSON.stringify({ code: userB.family.inviteCode, confirmArchive: true })
    })
    const joined = await joinRes.json()
    assert.equal(joinRes.status, 200, JSON.stringify(joined))

    // 刷新页面使前端处于新家庭作用域，再加载切换前的旧家庭签名链接
    await tracked.page.goto(`${base}/`)
    await tracked.page.getByText(`当前用户：${userA.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    const after = await loadImageInPage(tracked.page, photo.url)
    assert.equal(after.ok, false, '切换家庭后旧家庭媒体不得显示（即使此前加载过）')
    await delay(150)

    const responses = tracked.responsesFor(photo.filename)
    assert.equal(responses.length, 2, '切换家庭后浏览器必须回源而不是命中缓存')
    assert.equal(responses[1].status, 403, '旧家庭媒体链接应返回 403')
    assert.equal(await probeBrowserCacheOnly(tracked.page, photo.url).then(r => r.servedFromBrowserCache), false)
    assertNoBrowserCacheServed(tracked, photo.filename, '家庭切换')

    // 原始响应 reason 应为 membership 校验失败，且失败响应同样 no-store
    const rejection = await fetch(`${base}${photo.url}`).then(r => r.json())
    assert.equal(rejection.reason, 'media-family-membership-required')
    assert.deepEqual(tracked.pageErrors, [], `页面出现未捕获错误: ${tracked.pageErrors.join('; ')}`)
  } finally {
    await tracked.context.close()
  }
})

test('4. 退出登录：旧媒体链接立即 401（会话撤销），浏览器不得从缓存继续展示', async () => {
  const userA = await registerUser('mc_out')

  const tracked = await openTrackedPage()
  try {
    await loginUI(tracked.page, userA)
    const activeUserA = { ...userA, token: await browserToken(tracked.page) }
    const photo = await uploadAs(activeUserA, PNG_BYTES, { kind: 'image', name: 'logout.png' })
    assert.equal((await loadImageInPage(tracked.page, photo.url)).ok, true)
    await delay(100)
    assert.equal(tracked.responsesFor(photo.filename).length, 1)

    await logoutUI(tracked.page)
    assert.equal(new URL(tracked.page.url()).pathname, '/login')

    // 退出后的浏览器缓存中不应存在旧媒体；再次加载必须发起真实网络请求并得到 401
    const cacheProbe = await probeBrowserCacheOnly(tracked.page, photo.url)
    assert.equal(cacheProbe.servedFromBrowserCache, false, '退出登录后浏览器缓存不得保留旧媒体')
    const reload = await loadImageInPage(tracked.page, photo.url)
    assert.equal(reload.ok, false, '退出登录后旧媒体链接不得再显示')
    await delay(150)
    const responses = tracked.responsesFor(photo.filename)
    assert.equal(responses.length, 2, '退出后再次加载必须回源')
    assert.equal(responses[1].status, 401, '退出登录后旧媒体链接必须返回 401')
    assert.equal(responses[1].cacheControl, 'private, no-store')
    const rejection = await fetch(`${base}${photo.url}`)
    assert.equal(rejection.status, 401)
    const rejectionBody = await rejection.json()
    assert.equal(rejectionBody.reason, 'media-session-revoked')
    assertNoBrowserCacheServed(tracked, photo.filename, '退出登录')
    assert.deepEqual(tracked.pageErrors, [], `页面出现未捕获错误: ${tracked.pageErrors.join('; ')}`)
  } finally {
    await tracked.context.close()
  }
})

test('5. 签名过期：过期前正常显示、过期后 403，浏览器不得用缓存继续显示旧图片', async () => {
  const userA = await registerUser('mc_exp')

  const tracked = await openTrackedPage()
  try {
    await loginUI(tracked.page, userA)
    const activeUserA = { ...userA, token: await browserToken(tracked.page) }
    const photo = await uploadAs(activeUserA, PNG_BYTES, { kind: 'image', name: 'expire.png' })

    // 短 TTL 签名链接（与正式链接同算法，仅缩短有效期，不延长签名）；登录完成后再签发，避免被登录耗时耗尽
    const shortLivedUrl = mediaAccess.signMediaPath(photo.filename, {
      familyId: userA.familyId,
      userId: userA.userId,
      sessionId: sidFromToken(activeUserA.token),
      ttl: 1500
    })
    const before = await loadImageInPage(tracked.page, shortLivedUrl)
    assert.equal(before.ok, true, '签名过期前应能正常显示')
    await delay(100)
    assert.equal(tracked.responsesFor(photo.filename).length, 1)

    // 等待签名实际过期（签名校验使用服务器 Date.now()）
    await delay(1800)

    assert.equal((await probeBrowserCacheOnly(tracked.page, shortLivedUrl)).servedFromBrowserCache, false,
      '过期前加载的媒体也不得留在浏览器缓存')
    const after = await loadImageInPage(tracked.page, shortLivedUrl)
    assert.equal(after.ok, false, '签名过期后不得显示旧图片')
    await delay(150)

    const responses = tracked.responsesFor(photo.filename)
    assert.equal(responses.length, 2, '过期后重新加载必须回源')
    assert.equal(responses[1].status, 403, '过期签名应返回 403')
    assert.equal(responses[1].cacheControl, 'private, no-store')
    const body = await fetch(`${base}${shortLivedUrl}`).then(r => r.json())
    assert.equal(body.reason, 'media-link-invalid')
    assertNoBrowserCacheServed(tracked, photo.filename, '签名过期')
    assert.deepEqual(tracked.pageErrors, [], `页面出现未捕获错误: ${tracked.pageErrors.join('; ')}`)
  } finally {
    await tracked.context.close()
  }
})


test('6. 成员被移除：有效会话下旧媒体链接回源返回 403（membership 实时校验），浏览器不得缓存展示', async () => {
  const userA = await registerUser('mc_rm')

  const tracked = await openTrackedPage()
  try {
    await loginUI(tracked.page, userA)
    const activeUserA = { ...userA, token: await browserToken(tracked.page) }
    const photo = await uploadAs(activeUserA, PNG_BYTES, { kind: 'image', name: 'removed.png' })
    const before = await loadImageInPage(tracked.page, photo.url)
    assert.equal(before.ok, true, '移除成员前应能正常显示')
    await delay(100)
    assert.equal(tracked.responsesFor(photo.filename).length, 1)

    // 真实数据库移除成员关系（模拟管理员/owner 移除成员），会话本身仍有效
    const db = await databaseModule.getDatabase()
    db.run('DELETE FROM family_memberships WHERE user_id = ?', [userA.userId])

    const cacheProbe = await probeBrowserCacheOnly(tracked.page, photo.url)
    assert.equal(cacheProbe.servedFromBrowserCache, false, '旧媒体不得留在浏览器缓存')
    const after = await loadImageInPage(tracked.page, photo.url)
    assert.equal(after.ok, false, '成员被移除后旧家庭媒体不得继续显示')
    await delay(150)

    const responses = tracked.responsesFor(photo.filename)
    assert.equal(responses.length, 2, '成员移除后必须回源')
    assert.equal(responses[1].status, 403, '成员被移除后旧媒体链接应返回 403')
    assert.equal(responses[1].cacheControl, 'private, no-store')
    const rejection = await fetch(`${base}${photo.url}`)
    assert.equal(rejection.status, 403)
    assert.equal((await rejection.json()).reason, 'media-family-membership-required')
    assertNoBrowserCacheServed(tracked, photo.filename, '成员移除')
    assert.deepEqual(tracked.pageErrors, [], `页面出现未捕获错误: ${tracked.pageErrors.join('; ')}`)
  } finally {
    await tracked.context.close()
  }
})
