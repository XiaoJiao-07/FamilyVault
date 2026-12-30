// R51.3 原声持久化与真实回放验收（Playwright + 真实服务端 + 构建后的真实前端）
//
// 运行：
//   npm run build
//   E2E_BROWSER_PATH="C:/.../chrome-headless-shell.exe" node --test e2e/interview-audio-durability-r513.test.mjs
//
// 说明：录音使用 Chromium 的模拟音频输入（默认 fake device 或 WebAudio 生成的不同频率纯音，
// 经真实 MediaRecorder 编码为音频流并上传）；回放使用真实 <audio> 元素解码、播放与进度事件验证。
// 这属于「浏览器模拟设备测试」，不等同于实体麦克风/实体手机上的真机测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-interview-r513-'))
const DIST_INDEX = path.resolve(__dirname, '../client/dist/index.html')
if (!fs.existsSync(DIST_INDEX)) {
  throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
}

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'interview-r513-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'interview-r513-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'interview-r513-admin-password'
process.env.INITIAL_INVITATION_CODE = 'INTERVIEW53'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')

let server
let base
let browser
let userSeq = 0

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(fn, timeout = 8000, step = 50) {
  const start = Date.now()
  for (;;) {
    if (await fn()) return
    if (Date.now() - start > timeout) throw new Error('waitUntil timeout')
    await delay(step)
  }
}

test.before(async () => {
  const appModule = await import('../server/src/app.js')
  server = await appModule.startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
      : undefined)
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required'
    ]
  })
})

test.after(async () => {
  if (browser) await browser.close()
  if (server) await new Promise((resolve) => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function registerUser(prefix = 'iv') {
  userSeq += 1
  const username = `${prefix}_${userSeq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName: username,
      password: 'browser-pass-123',
      invitationCode: 'INTERVIEW53'
    })
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return {
    token: body.token,
    userId: body.user.id,
    familyId: body.user.familyId,
    family: body.family,
    username,
    displayName: username
  }
}

// 用 WebAudio 生成不同频率的纯音作为“麦克风输入”，让三段录音在内容与时长上可区分。
// 仍然经过真实的 MediaRecorder 编码、上传、服务端存储与 <audio> 解码播放。
async function installToneMicrophone(page, frequencies = [440, 660, 880]) {
  await page.addInitScript((freqs) => {
    try {
      const md = navigator.mediaDevices
      if (!md || !md.getUserMedia) return
      const orig = md.getUserMedia.bind(md)
      window.__tonePlan = freqs.slice()
      window.__toneIndex = 0
      md.getUserMedia = async (constraints) => {
        if (!constraints || !constraints.audio) return orig(constraints)
        const idx = Math.min(window.__toneIndex, window.__tonePlan.length - 1)
        const freq = window.__tonePlan[idx]
        window.__toneIndex += 1
        const AC = window.AudioContext || window.webkitAudioContext
        const ctx = new AC()
        try { if (ctx.state === 'suspended') await ctx.resume() } catch { /* ignore */ }
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'
        osc.frequency.value = freq
        gain.gain.value = 0.2
        const dest = ctx.createMediaStreamDestination()
        osc.connect(gain)
        gain.connect(dest)
        osc.start()
        window.__toneNodes = window.__toneNodes || []
        window.__toneNodes.push({ ctx, osc, freq })
        return dest.stream
      }
    } catch { /* ignore */ }
  }, frequencies)
}

async function newPage(context) {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err && err.message ? err.message : err)))
  await page.addInitScript(() => {
    try {
      if (location.protocol === 'http:' || location.protocol === 'https:') {
        localStorage.setItem('welcomeShown', 'true')
      }
    } catch { /* ignore */ }
  })
  page.errors = errors
  return page
}

// M09-A.2 适配：AppShell 安全退出、当前用户与底部采访导航定位（核心断言不变）。
async function waitLoggedInIndicator(page, user) {
  const byTestId = page.locator('[data-testid="yq-current-user"]:visible')
  if (await byTestId.count() > 0) {
    await byTestId.first().waitFor({ state: 'visible', timeout: 15000 })
    return
  }
  await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
}

async function clickSafeLogout(page) {
  const byTestId = page.locator('[data-testid="yq-logout"]:visible')
  if (await byTestId.count() > 0) {
    await byTestId.first().click()
    return
  }
  await page.getByRole('button', { name: '退出', exact: true }).click()
}

async function clickInterviewTab(page) {
  const yqTab = page.locator('.yq-tabbar a[href="/interview"]:visible')
  if (await yqTab.count() > 0) {
    await yqTab.first().click()
    return
  }
  await page.locator('.van-tabbar-item', { hasText: '采访' }).click()
}

async function loginUI(page, user) {
  if (!page.url().startsWith(base) || !page.url().includes('/login')) {
    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  }
  await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('#panel-login input[name="username"]').fill(user.username)
  await page.locator('#panel-login input[name="password"]').fill('browser-pass-123')
  await page.locator('#panel-login button[type="submit"]').click()
  await page.waitForURL((url) => url.pathname === '/', { timeout: 15000 })
  await waitLoggedInIndicator(page, user)
}

async function goInterview(page) {
  await page.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
  await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
}

async function addInterviewee(page, name) {
  await page.locator('.add-section input').first().fill(name)
  await page.locator('.add-section button[type="submit"]').click()
  await page.locator('.start-section').waitFor({ state: 'visible', timeout: 8000 })
}

async function startInterview(page) {
  await page.locator('.start-section button').click()
  await page.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.record-btn').waitFor({ state: 'visible', timeout: 20000 })
}

const stopBtnOf = (page) => page.locator('.action-bar button', { hasText: '停止录音' })

async function recordSegment(page, holdMs = 1600) {
  const recordBtn = page.locator('.record-btn')
  await recordBtn.waitFor({ state: 'visible', timeout: 20000 })
  await recordBtn.click()
  const stopBtn = stopBtnOf(page)
  await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForTimeout(holdMs)
  await stopBtn.click()
  await recordBtn.waitFor({ state: 'visible', timeout: 25000 })
}

async function closeYearPopupIfAny(page) {
  const skip = page.getByRole('button', { name: /先跳过/ })
  if (await skip.isVisible().catch(() => false)) {
    await skip.click()
    await page.waitForTimeout(300)
  }
}

async function finishInterview(page) {
  await page.locator('.interviewee-info button').click()
  await page.locator('.finish-section').waitFor({ state: 'visible', timeout: 25000 })
  await closeYearPopupIfAny(page)
}

async function openHistoryDetail(page) {
  await page.locator('.van-nav-bar__right .van-icon').click()
  await page.locator('.history-panel').waitFor({ state: 'visible', timeout: 8000 })
  await page.locator('.history-card').first().click()
  await page.locator('.session-detail').waitFor({ state: 'visible', timeout: 8000 })
}

async function scopedValue(page, suffix) {
  return page.evaluate((suffix) => {
    const out = {}
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      if (k && k.endsWith('_' + suffix)) {
        try { out[k] = JSON.parse(localStorage.getItem(k)) } catch { out[k] = null }
      }
    }
    const keys = Object.keys(out)
    return { key: keys[0] || '', values: out }
  }, suffix)
}

async function storedInterviews(page) {
  const sess = await scopedValue(page, 'interview_sessions')
  const ppl = await scopedValue(page, 'interviewees')
  const sessions = Object.values(sess.values)[0] || []
  const interviewees = Object.values(ppl.values)[0] || []
  return { sessions, interviewees }
}

async function storedDraft(page) {
  const d = await scopedValue(page, 'interview_draft')
  return Object.values(d.values)[0] || null
}

function idbPendingKeys(page) {
  return page.evaluate(() => new Promise((resolve) => {
    let req
    try {
      req = indexedDB.open('familyvault_interview_audio', 1)
    } catch {
      resolve([])
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('pending_audio')) db.createObjectStore('pending_audio', { keyPath: 'key' })
    }
    req.onerror = () => resolve([])
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('pending_audio')) { resolve([]); return }
      try {
        const tx = db.transaction('pending_audio', 'readonly')
        const keysReq = tx.objectStore('pending_audio').getAllKeys()
        keysReq.onsuccess = () => resolve(keysReq.result || [])
        keysReq.onerror = () => resolve([])
      } catch {
        resolve([])
      }
    }
  }))
}

// 读取待上传原声的元数据（不返回 Blob 本体，避免序列化过大）
function idbPendingMeta(page) {
  return page.evaluate(() => new Promise((resolve) => {
    let req
    try {
      req = indexedDB.open('familyvault_interview_audio', 1)
    } catch {
      resolve([])
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('pending_audio')) db.createObjectStore('pending_audio', { keyPath: 'key' })
    }
    req.onerror = () => resolve([])
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('pending_audio')) { resolve([]); return }
      try {
        const tx = db.transaction('pending_audio', 'readonly')
        const all = tx.objectStore('pending_audio').getAll()
        all.onsuccess = () => resolve((all.result || []).map((e) => ({
          key: e.key,
          jobId: e.jobId,
          filename: e.filename,
          duration: e.duration,
          liveText: e.liveText,
          blobSize: e.blob && e.blob.size ? e.blob.size : 0,
          uploaded: e.uploaded || null,
          persistence: 'indexeddb'
        })))
        all.onerror = () => resolve([])
      } catch {
        resolve([])
      }
    }
  }))
}

// 注入 IndexedDB 故障：unavailable / quota / txfail / none（恢复）
async function installIdbFault(page, mode) {
  await page.evaluate((mode) => {
    if (!window.__fvOrigIdb) {
      window.__fvOrigIdb = {
        indexedDB: window.indexedDB,
        storePut: IDBObjectStore.prototype.put,
        dbTransaction: IDBDatabase.prototype.transaction
      }
    }
    const orig = window.__fvOrigIdb
    try {
      Object.defineProperty(window, 'indexedDB', { configurable: true, writable: true, value: orig.indexedDB })
    } catch { /* ignore */ }
    IDBObjectStore.prototype.put = orig.storePut
    IDBDatabase.prototype.transaction = orig.dbTransaction
    if (mode === 'unavailable') {
      try {
        Object.defineProperty(window, 'indexedDB', { configurable: true, writable: true, value: undefined })
      } catch { /* ignore */ }
    } else if (mode === 'quota') {
      IDBObjectStore.prototype.put = function () {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError')
      }
    } else if (mode === 'txfail') {
      IDBDatabase.prototype.transaction = function () {
        throw new Error('simulated IndexedDB transaction failure')
      }
    }
  }, mode)
}

// 触发并读取浏览器级 beforeunload 是否被拦截
async function beforeUnloadPrevented(page) {
  return page.evaluate(() => {
    const ev = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(ev)
    return { defaultPrevented: ev.defaultPrevented }
  })
}

// 真实 <audio> 播放验证：加载元数据 → 读取 duration/error → 从头 play → 采样 currentTime → 等待 ended
async function inspectAndPlayAudios(page, selector) {
  return page.evaluate(async (sel) => {
    const els = [...document.querySelectorAll(sel)]
    const out = []
    for (let i = 0; i < els.length; i += 1) {
      const el = els[i]
      const r = { index: i, src: el.currentSrc || el.src || '' }
      try {
        el.preload = 'auto'
        if (el.readyState < 1) {
          await new Promise((resolve, reject) => {
            const to = setTimeout(() => reject(new Error('loadedmetadata timeout')), 10000)
            el.addEventListener('loadedmetadata', () => { clearTimeout(to); resolve() }, { once: true })
            el.addEventListener('error', () => { clearTimeout(to); reject(new Error('audio load error')) }, { once: true })
            el.load()
          })
        }
        // 某些 webm 需要等到元数据/时长稳定
        await new Promise((resolve) => {
          if (Number.isFinite(el.duration) && el.duration > 0) { resolve(); return }
          const to = setTimeout(resolve, 2000)
          el.addEventListener('durationchange', () => {
            if (Number.isFinite(el.duration) && el.duration > 0) { clearTimeout(to); resolve() }
          })
        })
        r.duration = Number.isFinite(el.duration) ? el.duration : el.duration
        r.durationRaw = String(el.duration)
        r.readyState = el.readyState
        r.networkState = el.networkState
        r.errorBefore = el.error ? el.error.code : 0
        r.errorMessageBefore = el.error && el.error.message ? el.error.message : ''
        const samples = []
        await new Promise((resolve, reject) => {
          let done = false
          const poll = setInterval(() => { samples.push(el.currentTime) }, 50)
          const finish = (err) => {
            if (done) return
            done = true
            clearInterval(poll)
            clearTimeout(to)
            if (err) reject(err)
            else resolve()
          }
          const to = setTimeout(() => finish(null), 15000)
          el.addEventListener('timeupdate', () => { samples.push(el.currentTime) })
          el.addEventListener('ended', () => finish(null), { once: true })
          el.addEventListener('error', () => finish(new Error('decode/playback error code=' + (el.error && el.error.code))), { once: true })
          el.currentTime = 0
          const p = el.play()
          if (p && typeof p.catch === 'function') {
            p.catch((err) => finish(new Error('play() rejected: ' + (err && err.message))))
          }
        })
        r.samples = samples.slice(0, 40)
        r.progressed = samples.some((t) => t > 0.05)
        r.ended = el.ended
        r.currentTime = el.currentTime
        r.paused = el.paused
        r.errorAfter = el.error ? el.error.code : 0
        r.errorMessageAfter = el.error && el.error.message ? el.error.message : ''
      } catch (e) {
        r.error = String(e && e.message ? e.message : e)
      }
      out.push(r)
    }
    return out
  }, selector)
}

function assertPlayed(entry, label) {
  assert.ok(!entry.error, `${label} 不应有播放错误：${entry.error}`)
  assert.ok(entry.src, `${label} 应有音频地址`)
  assert.ok(entry.duration > 0, `${label} 音频时长应大于 0（实际 ${entry.durationRaw}）`)
  assert.equal(entry.errorBefore, 0, `${label} 加载前不应有解码错误`)
  assert.equal(entry.errorAfter, 0, `${label} 播放后不应有解码错误`)
  assert.ok(entry.progressed, `${label} 播放进度应能推进（采样：${JSON.stringify(entry.samples)}）`)
  assert.ok(entry.ended, `${label} 应能播放到结束`)
  assert.ok(entry.currentTime > 0.05, `${label} 播放结束后 currentTime 应大于 0`)
}

async function sha256Of(url) {
  const res = await fetch(url)
  assert.equal(res.status, 200, `媒体地址应可访问：${url}`)
  const buf = Buffer.from(await res.arrayBuffer())
  assert.ok(buf.length > 0, '媒体内容不应为空')
  return crypto.createHash('sha256').update(buf).digest('hex')
}

test('真实回放：三段可区分的音频在浏览器中真实播放（元数据/进度/结束/无解码错误/刷新后仍可播放）', async () => {
  const user = await registerUser('iv_p3')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await installToneMicrophone(page, [440, 660, 880])
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '奶奶')
    await startInterview(page)

    // 三段不同频率 + 不同时长的录音
    await recordSegment(page, 1500)
    await recordSegment(page, 2700)
    await recordSegment(page, 4200)
    assert.equal(await page.locator('.message-item.user .voice-audio').count(), 3, '三段录音都应上传并显示播放器')

    const draft = await storedDraft(page)
    assert.ok(draft, '应存在草稿')
    const audioMsgs = draft.messages.filter((m) => m.role === 'user' && m.audio)
    assert.equal(audioMsgs.length, 3)
    const uploadNames = new Set(audioMsgs.map((m) => m.audio))
    assert.equal(uploadNames.size, 3, '三段录音应引用三个不同的服务器媒体文件')
    const audioDurs = audioMsgs.map((m) => m.audioDuration)
    assert.ok(audioDurs.every((d) => d > 0), `三段录音时长都应 > 0：${JSON.stringify(audioDurs)}`)

    // 结束并保存，刷新后再打开历史详情
    await finishInterview(page)
    await page.waitForTimeout(1800)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
    await openHistoryDetail(page)
    await page.waitForFunction(() => document.querySelectorAll('.session-detail audio').length >= 3, null, { timeout: 15000 })

    // 服务器媒体内容层面：三段原声的字节摘要互不相同
    const srcs = await page.locator('.session-detail audio').evaluateAll((els) => els.map((e) => e.currentSrc || e.src))
    assert.equal(srcs.length, 3)
    assert.equal(new Set(srcs).size, 3, '三段原声不应引用同一个地址')
    const digests = []
    for (const src of srcs) digests.push(await sha256Of(new URL(src, base).href))
    assert.equal(new Set(digests).size, 3, '三段原声的媒体内容应互不相同（未错误引用同一音频）')

    // 浏览器真实加载元数据 + 播放 + 进度推进 + 播放完成 + 无解码错误
    const played = await inspectAndPlayAudios(page, '.session-detail audio')
    assert.equal(played.length, 3, '应验证三段音频')
    played.forEach((entry, i) => assertPlayed(entry, `第 ${i + 1} 段音频`))
    assert.equal(new Set(played.map((e) => e.src)).size, 3, '三段播放器应指向不同音频')
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('真实回放：原声上传失败后重试恢复，恢复后的音频仍可真实播放（含刷新后）', async () => {
  const user = await registerUser('iv_retryplay')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '外婆')
    await startInterview(page)

    let failOnce = true
    await page.route('**/api/upload/audio', async (route) => {
      if (failOnce) {
        failOnce = false
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: '服务器暂时不可用' })
        })
      }
      return route.continue()
    })

    await recordSegment(page, 1800)
    await page.locator('.audio-retry-row').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('.audio-retry-btn').click()
    await page.locator('.message-item.user .voice-audio').waitFor({ state: 'visible', timeout: 15000 })
    assert.equal(await page.locator('.audio-retry-row').count(), 0, '重试成功后不应残留失败提示')

    const playedNow = await inspectAndPlayAudios(page, '.message-item.user .voice-audio')
    assert.equal(playedNow.length, 1)
    assertPlayed(playedNow[0], '上传失败恢复后的原声')

    await finishInterview(page)
    await page.waitForTimeout(1500)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
    await openHistoryDetail(page)
    await page.waitForFunction(() => document.querySelectorAll('.session-detail audio').length >= 1, null, { timeout: 12000 })
    const playedAfterReload = await inspectAndPlayAudios(page, '.session-detail audio')
    assert.equal(playedAfterReload.length, 1)
    assertPlayed(playedAfterReload[0], '刷新后的恢复原声')
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('IndexedDB 不可用：原声仅内存 + 上传失败 → 明确警示、可重试保存到本机/重新上传，禁止误报已保存', async () => {
  const user = await registerUser('iv_noidb')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '奶奶')
    await startInterview(page)
    await installIdbFault(page, 'unavailable')
    await page.route('**/api/upload/audio', (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, message: '服务器暂时不可用' })
    }))

    await recordSegment(page, 1600)
    await page.locator('.audio-retry-row.is-unsafe').waitFor({ state: 'visible', timeout: 10000 })
    const rowText = await page.locator('.audio-retry-row').innerText()
    assert.ok(rowText.includes('原声尚未可靠保存'), `应明确提示尚未可靠保存：${rowText}`)
    assert.ok(rowText.includes('浏览器无法写入本机存储'), `应说明无法写入本机存储：${rowText}`)
    assert.ok(rowText.includes('仅暂存在本页内存'), `应说明仅内存暂存：${rowText}`)
    assert.ok(rowText.includes('关闭或刷新页面可能丢失'), `应提示刷新/关闭丢失风险：${rowText}`)
    assert.ok(!rowText.includes('已保留在本机'), '不得把内存暂存描述为已保留在本机')
    assert.equal(await page.locator('.audio-local-btn').count(), 1, '应提供「重试保存到本机」')
    assert.equal(await page.locator('.audio-text-only-btn').count(), 1, '应提供「仅保留文字」且必须用户主动选择')
    assert.equal(await page.locator('.audio-retry-actions .audio-retry-btn').count(), 1, '应提供重新上传')

    const draft = await storedDraft(page)
    assert.equal(draft.pendingJobs[0].persistence, 'memory', '草稿应记录：当前仅内存暂存（memory）')
    const userMsg = draft.messages.find((m) => m.role === 'user')
    assert.equal(userMsg.audioPersist, 'memory', '消息应记录持久化级别 memory')
    assert.equal((await idbPendingKeys(page)).length, 0, 'IndexedDB 不可用时不应有持久化记录')

    // 恢复 IndexedDB 后主动「重试保存到本机」→ 升级为可靠保存
    await installIdbFault(page, 'none')
    await page.locator('.audio-local-btn').click()
    await waitUntil(async () => {
      const t = await page.locator('.audio-retry-row').innerText().catch(() => '')
      return t.includes('原声未上传，已保留在本机') && !t.includes('尚未可靠保存')
    }, 8000)
    const keysAfterSave = await idbPendingKeys(page)
    assert.ok(keysAfterSave.length >= 1, '重试保存到本机成功后应写入 IndexedDB')
    const draftAfterSave = await storedDraft(page)
    assert.equal(draftAfterSave.pendingJobs[0].persistence, 'indexeddb')

    // 再重新上传：原声（内存中未丢）成功保存
    await page.unroute('**/api/upload/audio')
    await page.locator('.audio-retry-actions .audio-retry-btn').click()
    await page.locator('.message-item.user .voice-audio').waitFor({ state: 'visible', timeout: 15000 })
    await waitUntil(async () => (await page.locator('.audio-retry-row').count()) === 0, 8000)
    await waitUntil(async () => (await idbPendingKeys(page)).length === 0, 8000)
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

async function runIdbWriteFaultTest(mode, label) {
  const user = await registerUser(`iv_${mode}`)
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '爷爷')
    await startInterview(page)
    await installIdbFault(page, mode)
    await page.route('**/api/upload/audio', (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, message: '服务器暂时不可用' })
    }))

    await recordSegment(page, 1600)
    await page.locator('.audio-retry-row.is-unsafe').waitFor({ state: 'visible', timeout: 10000 })
    const rowText = await page.locator('.audio-retry-row').innerText()
    assert.ok(rowText.includes('原声尚未可靠保存'), `${label} 应明确提示尚未可靠保存：${rowText}`)
    assert.ok(rowText.includes('浏览器无法写入本机存储'), `${label} 应说明无法写入本机存储：${rowText}`)
    assert.ok(rowText.includes('当前仅暂存在本页内存'), `${label} 应说明仅内存暂存：${rowText}`)
    assert.ok(rowText.includes('关闭或刷新页面可能丢失'), `${label} 应提示刷新/关闭丢失风险：${rowText}`)
    assert.ok(!rowText.includes('已保留在本机'), `${label} 不得把内存暂存描述为已保留在本机`)
    assert.equal(await page.locator('.audio-local-btn').count(), 1)
    assert.equal(await page.locator('.audio-text-only-btn').count(), 1)

    const draft = await storedDraft(page)
    assert.equal(draft.pendingJobs[0].persistence, 'memory', `${label} 草稿应记录 memory`)
    assert.equal(draft.messages.find((m) => m.role === 'user').audioPersist, 'memory')

    // 原声 Blob 仍在内存：解除上传失败后直接重新上传可成功（没有被静默丢弃）
    await page.unroute('**/api/upload/audio')
    await page.locator('.audio-retry-actions .audio-retry-btn').click()
    await page.locator('.message-item.user .voice-audio').waitFor({ state: 'visible', timeout: 15000 })
    await waitUntil(async () => (await page.locator('.audio-retry-row').count()) === 0, 8000)
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
}

test('IndexedDB 写入配额不足：原声仅内存暂存并明确警示，不误报已保存；原声可重新上传', async () => {
  await runIdbWriteFaultTest('quota', '配额不足')
})

test('IndexedDB 事务失败：原声仅内存暂存并明确警示，不误报已保存；原声可重新上传', async () => {
  await runIdbWriteFaultTest('txfail', '事务失败')
})

test('原声仅处于内存时尝试退出：beforeunload 拦截、结束采访需确认；可取消；明确确认后仅保留文字', async () => {
  const user = await registerUser('iv_exit')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '外婆')
    await startInterview(page)
    await installIdbFault(page, 'quota')
    await page.route('**/api/upload/audio', (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, message: '服务器暂时不可用' })
    }))

    await recordSegment(page, 1600)
    await page.locator('.audio-retry-row.is-unsafe').waitFor({ state: 'visible', timeout: 10000 })

    // 浏览器级：beforeunload 被拦截（刷新/关闭前提示）
    const unload = await beforeUnloadPrevented(page)
    assert.equal(unload.defaultPrevented, true, '仅内存原声存在时必须拦截 beforeunload 并提示')

    // 站内路由离开（左上角返回首页）也必须弹确认，取消后留在采访页
    await page.locator('.van-nav-bar__left').click()
    await page.locator('.van-dialog').waitFor({ state: 'visible', timeout: 5000 })
    const leaveText = await page.locator('.van-dialog').innerText()
    assert.ok(leaveText.includes('有原声尚未可靠保存') && leaveText.includes('离开页面可能丢失'), `离开路由时的确认信息：${leaveText}`)
    await page.getByRole('button', { name: '留在本页' }).click()
    await page.locator('.van-dialog').waitFor({ state: 'hidden', timeout: 5000 })
    await page.waitForTimeout(300)
    assert.ok(page.url().includes('/interview'), '取消离开后应留在采访页')
    assert.ok(await page.locator('.audio-retry-row.is-unsafe').isVisible(), '取消离开后原声警示应保留')

    // 点击结束：必须弹出确认，不得静默丢弃或直接完成
    await page.locator('.interviewee-info button').click()
    await page.locator('.van-dialog').waitFor({ state: 'visible', timeout: 5000 })
    const dialogText = await page.locator('.van-dialog').innerText()
    assert.ok(dialogText.includes('有原声尚未可靠保存'), `确认弹窗应说明原声尚未可靠保存：${dialogText}`)
    assert.ok(dialogText.includes('暂存在本页内存') && dialogText.includes('关闭或刷新页面可能丢失'), `确认弹窗应说明丢失风险：${dialogText}`)
    await page.getByRole('button', { name: '先去处理' }).click()
    await page.locator('.van-dialog').waitFor({ state: 'hidden', timeout: 5000 })
    await page.waitForTimeout(300)
    assert.equal(await page.locator('.finish-section').count(), 0, '取消后不得进入完成页')
    assert.equal(await page.locator('.message-item.user').count(), 1, '取消后消息应保留')
    assert.ok(await page.locator('.audio-retry-row.is-unsafe').isVisible(), '取消后原声警示与重试入口应保留')
    assert.equal((await storedInterviews(page)).sessions.length, 0, '取消后不得保存记录')
    assert.ok(await storedDraft(page), '取消后草稿仍在')

    // 再次结束并明确选择「仅保留文字并结束」
    await page.locator('.interviewee-info button').click()
    await page.locator('.van-dialog').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByRole('button', { name: '仅保留文字并结束' }).click()
    await page.locator('.finish-section').waitFor({ state: 'visible', timeout: 20000 })
    const data = await storedInterviews(page)
    assert.equal(data.sessions.length, 1)
    const msg = data.sessions[0].messages.find((m) => m.role === 'user')
    assert.equal(msg.audioStatus, 'text_only', '用户确认后应标记为仅保留文字')
    assert.ok(String(msg.text).includes('原声未保留'), `仅保留文字后占位应明确说明原声未保留：${msg.text}`)
    assert.equal(data.sessions[0].hasPendingAudio, false, '仅保留文字后不应再标记待上传原声')
    assert.equal(await page.locator('.finish-pending').count(), 0)
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('原声上传成功但草稿写入失败：保留原声与已上传结果，提供重试保存且不重复上传', async () => {
  const user = await registerUser('iv_draftfail')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '奶奶')
    await startInterview(page)

    const uploads = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/upload/audio')) uploads.push(req.url())
    })
    // 让草稿写入抛配额错误
    await page.evaluate(() => {
      window.__fvOrigSetItem = Storage.prototype.setItem
      const orig = window.__fvOrigSetItem
      Storage.prototype.setItem = function (k, v) {
        if (String(k).includes('interview_draft')) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError')
        }
        return orig.call(this, k, v)
      }
    })

    await recordSegment(page, 1600)
    await page.locator('.audio-save-row').waitFor({ state: 'visible', timeout: 10000 })
    const saveRowText = await page.locator('.audio-save-row').innerText()
    assert.ok(saveRowText.includes('原声已上传，但记录尚未保存到本机'), `应明确提示记录未保存：${saveRowText}`)
    assert.equal(await page.locator('.audio-save-row .audio-retry-btn').innerText(), '重试保存记录')
    assert.equal(uploads.length, 1, '首次上传应恰好 1 次')
    assert.ok(await page.locator('.message-item.user .voice-audio').isVisible(), '已上传成功的原声应可见')
    // 原声缓存仍保留，且带 uploaded 元数据（支持不重复上传地重试）
    const pending = await idbPendingMeta(page)
    assert.ok(pending.length >= 1, '记录保存失败时不得提前清理原声缓存')
    assert.ok(pending[0].uploaded && pending[0].uploaded.filename, '缓存中应保留已上传成功的元数据')

    // 恢复本地写入，点击重试保存记录：不重复上传，草稿写成功并清理缓存
    await page.evaluate(() => { Storage.prototype.setItem = window.__fvOrigSetItem })
    await page.locator('.audio-save-row .audio-retry-btn').click()
    await page.locator('.audio-save-row').waitFor({ state: 'hidden', timeout: 10000 })
    await waitUntil(async () => (await idbPendingKeys(page)).length === 0, 8000)
    assert.equal(uploads.length, 1, '重试保存记录不得重复上传已经成功的原声')
    const draft = await storedDraft(page)
    assert.ok(draft, '重试保存后应写入草稿')
    const userMsg = draft.messages.find((m) => m.role === 'user')
    assert.equal(userMsg.audioStatus, 'done')
    assert.equal(userMsg.audioRecordSaved, true)
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('原声上传成功但历史记录更新失败：保留原声与已上传结果，重试保存不重复上传（双击也仅一次）', async () => {
  const user = await registerUser('iv_histfail')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '爷爷')
    await startInterview(page)

    let uploadMode = 'fail'
    await page.route('**/api/upload/audio', async (route) => {
      if (uploadMode === 'fail') {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: '服务器暂时不可用' })
        })
      }
      return route.continue()
    })

    await recordSegment(page, 1600)
    await page.locator('.audio-retry-row').waitFor({ state: 'visible', timeout: 10000 })
    await finishInterview(page)
    await page.waitForTimeout(800)
    const before = await storedInterviews(page)
    assert.equal(before.sessions.length, 1)
    assert.equal(before.sessions[0].hasPendingAudio, true)
    const jobId = before.sessions[0].messages.find((m) => m.role === 'user' && m.audioJobId).audioJobId
    assert.ok(jobId)
    assert.ok((await idbPendingKeys(page)).length >= 1)

    // 打开历史详情：应显示原声未上传 + 重试入口
    await openHistoryDetail(page)
    await page.locator('.session-detail .audio-retry-row').waitFor({ state: 'visible', timeout: 8000 })
    assert.ok((await page.locator('.session-detail .audio-retry-row').innerText()).includes('原声未上传，已保留在本机'))
    assert.equal(await page.locator('.session-detail .audio-retry-btn').innerText(), '重试上传原声')

    const uploads = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/upload/audio')) uploads.push(req.url())
    })
    uploadMode = 'ok'
    // 让历史会话写回抛配额错误
    await page.evaluate(() => {
      window.__fvOrigSetItem = Storage.prototype.setItem
      const orig = window.__fvOrigSetItem
      Storage.prototype.setItem = function (k, v) {
        if (String(k).includes('interview_sessions')) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError')
        }
        return orig.call(this, k, v)
      }
    })

    // 双击重试按钮：防重复上传
    await page.evaluate(() => {
      const b = document.querySelector('.session-detail .audio-retry-btn')
      b.click(); b.click()
    })
    await waitUntil(async () => {
      const t = await page.locator('.session-detail .audio-retry-row').innerText().catch(() => '')
      return t.includes('原声已上传，记录待保存')
    }, 10000)
    assert.equal(uploads.length, 1, '双击重试时上传只应发生 1 次')
    assert.equal(await page.locator('.session-detail .audio-retry-btn').innerText(), '重试保存记录')
    // 写回失败：原会话仍保持待处理、缓存仍保留且带 uploaded 元数据
    const during = await storedInterviews(page)
    const duringMsg = during.sessions[0].messages.find((m) => m.audioJobId === jobId)
    assert.equal(duringMsg.audioStatus, 'failed', '写回失败时不应假装历史记录已更新')
    assert.equal(during.sessions[0].hasPendingAudio, true)
    const pending = await idbPendingMeta(page)
    assert.ok(pending.length >= 1, '写回失败时不得清理原声缓存')
    assert.ok(pending[0].uploaded && pending[0].uploaded.filename, '缓存应保留已上传成功的媒体引用')

    // 恢复写入后重试保存记录：不再上传，写回成功并清理缓存
    await page.evaluate(() => { Storage.prototype.setItem = window.__fvOrigSetItem })
    await page.locator('.session-detail .audio-retry-btn').click()
    await page.locator('.session-detail .audio-retry-row').waitFor({ state: 'hidden', timeout: 10000 })
    await waitUntil(async () => (await idbPendingKeys(page)).length === 0, 8000)
    assert.equal(uploads.length, 1, '重试保存历史记录不得重复上传已经成功的原声')
    const after = await storedInterviews(page)
    const finalMsg = after.sessions[0].messages.find((m) => m.audioJobId === jobId)
    assert.equal(finalMsg.audioStatus, 'done')
    assert.equal(finalMsg.audioRecordSaved, true)
    assert.equal(after.sessions[0].hasPendingAudio, false)
    assert.equal(await page.locator('.session-detail audio').count(), 1, '写回成功后历史详情应恢复播放器')
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('上传任务超时：结束采访有上限并反馈，保留现场与原声恢复能力，可稍后重试结束', async () => {
  const user = await registerUser('iv_timeout')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '奶奶')
    await startInterview(page)

    let intercepted = 0
    let releaseUpload
    const gate = new Promise((resolve) => { releaseUpload = resolve })
    await page.route('**/api/upload/audio', async (route) => {
      intercepted += 1
      if (intercepted === 1) {
        await gate
        try {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ success: false, message: '服务器暂时不可用' })
          })
        } catch { /* ignore */ }
      } else {
        await route.continue().catch(() => {})
      }
    })

    await page.locator('.record-btn').click()
    const stopBtn = stopBtnOf(page)
    await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForTimeout(1700)
    await stopBtn.click()
    await waitUntil(() => intercepted >= 1, 5000)

    const started = Date.now()
    await page.locator('.interviewee-info button').click()
    await page.locator('.save-error-bar').waitFor({ state: 'visible', timeout: 16000 })
    const elapsed = Date.now() - started
    const errText = await page.locator('.save-error-bar').innerText()
    assert.ok(errText.includes('仍在上传'), `超时反馈应说明仍在上传：${errText}`)
    assert.ok(errText.includes('已等待超过'), `超时反馈应说明等待上限：${errText}`)
    assert.ok(errText.includes('重试保存'), `超时反馈应提供重试保存：${errText}`)
    assert.ok(elapsed >= 9000 && elapsed < 16000, `结束等待应有合理上限（实际 ${elapsed}ms）`)
    assert.equal(await page.locator('.finish-section').count(), 0, '超时不得进入完成页')
    assert.ok(await page.locator('.interviewee-info').isVisible(), '超时后应留在采访界面')
    // 现场保留：草稿/待上传任务/IndexedDB 原声都还在，任务没有被清空或销毁
    const draft = await storedDraft(page)
    assert.ok(draft && Array.isArray(draft.pendingJobs) && draft.pendingJobs.length === 1, '超时后草稿应保留待上传任务')
    assert.equal(draft.pendingJobs[0].status, 'uploading', '超时后任务仍在进行中，不应被清空')
    assert.ok((await idbPendingKeys(page)).length >= 1, '超时后原声仍应保留在本机 IndexedDB')
    assert.ok(Number(draft.totalDuration) >= 1, '已录时长应保留')

    // 放行原任务（返回失败）：原声不会丢，自动落入待重试状态，随后可重试上传并重新结束
    releaseUpload()
    await page.locator('.audio-retry-row').waitFor({ state: 'visible', timeout: 10000 })
    assert.equal(await page.locator('.message-item.user').count(), 1)
    await page.locator('.audio-retry-btn').click()
    await page.locator('.message-item.user .voice-audio').waitFor({ state: 'visible', timeout: 15000 })
    await waitUntil(async () => (await page.locator('.audio-retry-row').count()) === 0, 8000)
    await page.locator('.save-error-bar button').click()
    await page.locator('.finish-section').waitFor({ state: 'visible', timeout: 20000 })
    const data = await storedInterviews(page)
    assert.equal(data.sessions.length, 1)
    assert.ok(data.sessions[0].messages.some((m) => m.role === 'user' && m.audio), '最终记录应包含原声')
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

async function runSwitchDuringUpload(label, releaseWithError) {
  const userA = await registerUser('iv_swa')
  const userB = await registerUser('iv_swb')
  assert.notEqual(userA.familyId, userB.familyId)
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, userA)
    await goInterview(page)
    await addInterviewee(page, '奶奶')
    await startInterview(page)

    let intercepted = 0
    let releaseUpload
    const gate = new Promise((resolve) => { releaseUpload = resolve })
    await page.route('**/api/upload/audio', async (route) => {
      intercepted += 1
      await gate
      try {
        if (releaseWithError) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ success: false, message: '模拟旧任务失败' })
          })
        } else {
          await route.continue()
        }
      } catch { /* 页面切换后旧请求可能已被取消 */ }
    })

    await page.locator('.record-btn').click()
    const stopBtn = stopBtnOf(page)
    await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForTimeout(1700)
    await stopBtn.click()
    await waitUntil(() => intercepted >= 1, 5000)
    await waitUntil(async () => {
      const d = await storedDraft(page)
      return d && Array.isArray(d.pendingJobs) && d.pendingJobs.length >= 1
    }, 5000)
    const draftA = await storedDraft(page)
    const aJobId = draftA.pendingJobs[0].id
    assert.ok(aJobId, '切换前 A 家庭应已写入草稿任务')

    // M09-A.1 场景一：上传中路由离开必须被 onBeforeRouteLeave 守卫阻止（独立验证，
    // 不再用旧流程强行 waitForURL 首页——那正是守卫要拦的行为）。
    await page.locator('.van-nav-bar__left').click()
    await page.getByText('录音正在上传处理中，请等它完成后再离开').waitFor({ state: 'visible', timeout: 5000 })
    await page.waitForTimeout(400)
    assert.equal(new URL(page.url()).pathname, '/interview', `${label}：上传中离开应被守卫阻止并留在采访页`)
    const draftAfterBlock = await storedDraft(page)
    assert.ok(draftAfterBlock?.pendingJobs?.some((j) => j.id === aJobId),
      `${label}：守卫阻止后 A 的待上传任务应仍在草稿中`)

    // M09-A.1 场景二：经真实支持的跨标签页账号切换使本页会话失效。
    // 第二标签页退出 A、登录 B（共享存储触发 storage-event/sessionSync），
    // 本页旧上传任务仍被 gate 挂起，稍后放行验证迟到返回的隔离。
    const page2 = await newPage(context)
    await page2.goto(`${base}/`, { waitUntil: 'domcontentloaded' })
    await clickSafeLogout(page2)
    await page2.waitForURL((u) => u.pathname === '/login', { timeout: 15000 })
    await loginUI(page2, userB)
    await clickInterviewTab(page2)
    await page2.locator('.interview-page').waitFor({ state: 'visible', timeout: 10000 })
    await page2.waitForTimeout(400)

    assert.equal(await page2.locator('.draft-banner').count(), 0, `${label}：B 家庭进入采访页不应出现 A 的草稿`)
    assert.equal(await page2.locator('.message-item').count(), 0, `${label}：B 家庭不应看到 A 的对话`)
    assert.equal(await page2.locator('.add-section').count(), 1, `${label}：B 家庭应处于全新采访设置页`)
    assert.equal(await page2.locator('.start-section').count(), 0, `${label}：B 家庭不应带入 A 的采访对象`)

    // 放行旧上传，让旧异步任务在 B 已登录后返回
    releaseUpload()
    await page.waitForTimeout(2600)

    assert.equal(await page2.locator('.draft-banner').count(), 0, `${label}：旧异步任务返回后 B 仍不应出现 A 的草稿`)
    assert.equal(await page2.locator('.message-item').count(), 0, `${label}：旧异步任务返回后 B 不应出现 A 的消息`)
    assert.equal(await page2.locator('.add-section').count(), 1, `${label}：旧异步任务返回后 B 仍应是全新采访设置页`)
    const bStorage = await page.evaluate((fid) => {
      const prefix = `familyvault_s_${fid}_`
      const out = {}
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i)
        if (k && (k.startsWith(prefix) || k.startsWith('familyvault_u_'))) out[k] = localStorage.getItem(k)
      }
      return out
    }, userB.familyId)
    const blob = JSON.stringify(bStorage)
    assert.ok(!blob.includes(aJobId), `${label}：B 的本地作用域不应出现 A 的任务 id`)
    assert.ok(!Object.keys(bStorage).some((k) => k.endsWith('_interview_draft')), `${label}：B 不应有采访草稿`)
    assert.ok(!blob.includes('奶奶'), `${label}：B 的本地作用域不应出现 A 的采访对象/草稿内容`)
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
    assert.deepEqual(page2.errors, [], `B 页面不应有未捕获错误：${page2.errors.join('; ')}`)
  } finally {
    await context.close()
  }
}

test('上传中切换家庭：旧任务返回后不写入新家庭，B 家庭无草稿/记录残留', async () => {
  await runSwitchDuringUpload('上传中切换家庭（旧任务成功返回）', false)
})

test('切换账号后旧异步任务返回（失败分支）：不得污染新账号/新家庭数据', async () => {
  await runSwitchDuringUpload('切换账号后旧任务返回（旧任务失败返回）', true)
})
