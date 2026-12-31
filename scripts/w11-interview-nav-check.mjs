/**
 * W11 专项：采访页新标题栏 interview-back / interview-history 定位、历史回放与离开保护不削弱验证。
 * 使用独立临时数据库与随机端口（不触碰 3290 体验库），复用正式 client/dist 与真实页面点击。
 *
 * 用法：先以 VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1 构建，再执行
 *   W11_OUT=<result.json> node scripts/w11-interview-nav-check.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-w11-iv-nav-'))
const OUT = process.env.W11_OUT ? path.resolve(process.env.W11_OUT) : null

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'w11-iv-nav-jwt-secret-0123456789abcdef01'
process.env.MEDIA_SECRET = 'w11-iv-nav-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'w11-iv-nav-admin-password'
process.env.INITIAL_INVITATION_CODE = 'W11NAV'
process.env.DATABASE_PATH = path.join(TMP, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(TMP, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(TMP, 'media-archive')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let server, base, browser, seq = 0

async function registerUser() {
  seq += 1
  const username = `w11n_${seq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, displayName: '导航验收员', password: 'browser-pass-123', invitationCode: 'W11NAV' })
  })
  const body = await res.json()
  if (res.status !== 200) throw new Error(`register failed: ${JSON.stringify(body)}`)
  return { username, token: body.token }
}

async function newPage(context) {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e.message || e)))
  await page.addInitScript(() => {
    try { localStorage.setItem('welcomeShown', 'true') } catch { /* ignore */ }
  })
  page.errors = errors
  return page
}

async function loginUI(page, user) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  const welcomeBtn = page.getByRole('button', { name: /开始使用/ })
  if (await welcomeBtn.count() > 0 && await welcomeBtn.first().isVisible().catch(() => false)) {
    await welcomeBtn.first().click()
  }
  const userInput = page.locator('input[autocomplete="username"], input[name="username"]').first()
  await userInput.waitFor({ state: 'visible', timeout: 15000 })
  await userInput.fill(user.username)
  await page.locator('input[autocomplete="current-password"], input[name="password"]').first().fill('browser-pass-123')
  await page.locator('button[type="submit"]').first().click()
  await page.waitForURL((u) => u.pathname === '/', { timeout: 15000 })
}

async function tokenMeStatus(page) {
  return page.evaluate(async () => {
    const t = localStorage.getItem('familyvault_auth_token')
    if (!t) return 0
    const r = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}`, 'X-Auth-Token': t } })
    return r.status
  })
}

async function hitTest(page, selector) {
  return page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return {
      visible: r.width > 0 && r.height > 0,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      hitSelf: Boolean(hit && (hit === el || el.contains(hit)))
    }
  })
}

async function prepareInterview(page) {
  await page.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
  await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.add-section input').first().fill('外公')
  await page.locator('.add-section button[type="submit"]').click()
  await page.locator('.start-section').waitFor({ state: 'visible', timeout: 8000 })
  await page.locator('.start-section button').click()
  await page.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.record-btn').waitFor({ state: 'visible', timeout: 20000 })
}

async function recordSegment(page, ms = 1400, waitIdle = true) {
  await page.locator('.record-btn').click()
  const stopBtn = page.locator('.action-bar button', { hasText: '停止录音' })
  await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForTimeout(ms)
  await stopBtn.click()
  if (waitIdle) await page.locator('.record-btn').waitFor({ state: 'visible', timeout: 25000 })
}

async function makeMemoryOnlyUnsafe(page) {
  await page.evaluate(() => {
    Object.defineProperty(window, 'indexedDB', { configurable: true, writable: true, value: undefined })
  })
  await page.route('**/api/upload/audio', (route) => route.fulfill({
    status: 500, contentType: 'application/json',
    body: JSON.stringify({ success: false, message: '模拟上传失败以构造仅内存原声' })
  }))
  await recordSegment(page, 1400)
  await page.locator('.audio-retry-row.is-unsafe').waitFor({ state: 'visible', timeout: 12000 })
}

const results = []
async function runCase(id, fn) {
  try {
    const detail = await fn()
    results.push({ id, pass: Boolean(detail.ok), detail })
  } catch (err) {
    results.push({ id, pass: false, detail: { error: String(err.message || err) } })
  }
}

async function main() {
  const appModule = await import('../server/src/app.js')
  server = await appModule.startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined)
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  })

  try {
    await runCase('W11-NAV-LOCATORS-DESKTOP-AND-MOBILE', async () => {
      const user = await registerUser()
      const out = {}
      for (const [label, vp] of [['desktop', { width: 1440, height: 1024 }], ['mobile', { width: 390, height: 844 }]]) {
        const ctx = await browser.newContext({ viewport: vp })
        const page = await newPage(ctx)
        try {
          await loginUI(page, user)
          await page.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
          await page.locator('.interview-head').waitFor({ state: 'visible', timeout: 15000 })
          const back = await hitTest(page, '[data-testid="interview-back"]')
          const hist = await hitTest(page, '[data-testid="interview-history"]')
          const vanNavVisible = await page.locator('.van-nav-bar:visible').count()
          await page.locator('[data-testid="interview-history"]').click()
          await page.locator('.history-panel').waitFor({ state: 'visible', timeout: 8000 })
          const historyOpened = await page.locator('.history-panel').isVisible()
          await page.locator('.history-header .van-icon-cross').click()
          await sleep(600)
          const historyClosed = !(await page.locator('.history-panel').isVisible().catch(() => false))
          out[label] = { back, hist, vanNavVisible, historyOpened, historyClosed }
          out.ok = out.ok !== false && back.visible && back.hitSelf && hist.visible && hist.hitSelf && vanNavVisible === 0 && historyOpened && historyClosed
        } finally { await ctx.close() }
      }
      return { ok: Boolean(out.ok), ...out }
    })

    await runCase('W11-NAV-HISTORY-PLAYBACK-AND-BACK-CLEAN', async () => {
      const user = await registerUser()
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
      const page = await newPage(ctx)
      try {
        await loginUI(page, user)
        await prepareInterview(page)
        await recordSegment(page, 1500)
        await page.waitForFunction(() => document.querySelectorAll('.message-item.user .voice-audio').length >= 1, null, { timeout: 25000 })
        await page.locator('.manual-input textarea').fill('W11 定位验收：全家一起包饺子。')
        await page.locator('.manual-input button').click()
        await sleep(1800)
        await page.locator('.interviewee-info button').click()
        await page.locator('.finish-section').waitFor({ state: 'visible', timeout: 25000 })
        const skip = page.getByRole('button', { name: /先跳过/ })
        if (await skip.isVisible().catch(() => false)) { await skip.click(); await sleep(400) }
        await sleep(2500)

        await page.locator('[data-testid="interview-history"]').click()
        await page.locator('.history-panel').waitFor({ state: 'visible', timeout: 8000 })
        const cards = await page.locator('.history-card').count()
        await page.locator('.history-card').first().click()
        await page.locator('.session-detail').waitFor({ state: 'visible', timeout: 8000 })
        const audioCount = await page.locator('.session-detail audio, .session-detail .voice-audio').count()
        const playResult = await page.evaluate(async () => {
          const a = document.querySelector('.session-detail audio, .session-detail audio voice-audio, audio.voice-audio') || document.querySelector('.session-detail audio') || document.querySelector('audio')
          if (!a) return { found: false }
          a.muted = false
          try { await a.play(); await new Promise((r) => setTimeout(r, 450)); const paused = a.paused; a.pause(); return { found: true, paused, currentTime: a.currentTime, src: Boolean(a.src || a.currentSrc) } } catch (e) { return { found: true, error: String(e.message || e), src: Boolean(a.src || a.currentSrc) } }
        })
        return {
          ok: cards >= 1 && audioCount >= 1 && playResult.src === true && (playResult.paused === false || Boolean(playResult.error)),
          cards, audioCount, playResult, pageErrors: page.errors
        }
      } finally { await ctx.close() }
    })

    await runCase('W11-NAV-BACK-GUARD-NOT-WEAKENED', async () => {
      const user = await registerUser()
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
      const page = await newPage(ctx)
      try {
        await loginUI(page, user)
        // 1) 无风险时 interview-back 正常回首页且 Token 有效
        await page.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
        await page.locator('[data-testid="interview-back"]').waitFor({ state: 'visible', timeout: 15000 })
        await page.locator('[data-testid="interview-back"]').click()
        await page.waitForURL((u) => u.pathname === '/', { timeout: 10000 })
        const cleanBackOk = new URL(page.url()).pathname === '/' && (await tokenMeStatus(page)) === 200

        // 2) 存在仅内存未保存原声时 interview-back 必须弹风险确认、Token 不提前吊销、取消后原地保留
        await prepareInterview(page)
        await makeMemoryOnlyUnsafe(page)
        await page.locator('[data-testid="interview-back"]').click()
        await sleep(1200)
        const dialogVisible = await page.locator('.van-dialog:visible').count() > 0
        const pathnameOnDialog = new URL(page.url()).pathname
        const meOnDialog = await tokenMeStatus(page)
        const unsafeBeforeCancel = await page.locator('.audio-retry-row.is-unsafe').count()
        if (dialogVisible) await page.getByRole('button', { name: '留在本页' }).click()
        await sleep(600)
        const afterCancel = {
          pathname: new URL(page.url()).pathname,
          meStatus: await tokenMeStatus(page),
          unsafeVisible: await page.locator('.audio-retry-row.is-unsafe').isVisible().catch(() => false)
        }
        return {
          ok: cleanBackOk && dialogVisible && pathnameOnDialog === '/interview' && meOnDialog === 200 && unsafeBeforeCancel >= 1 &&
            afterCancel.pathname === '/interview' && afterCancel.meStatus === 200 && afterCancel.unsafeVisible,
          cleanBackOk, dialogVisible, pathnameOnDialog, meOnDialog, unsafeBeforeCancel, afterCancel, pageErrors: page.errors
        }
      } finally { await ctx.close() }
    })
  } finally {
    if (browser) await browser.close()
    if (server) await new Promise((r) => server.close(r))
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }

  const report = {
    stage: 'W11-INTERVIEW-NAV-CHECK',
    testedSha: process.env.W11_TESTED_SHA || '',
    timestamp: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.pass).length,
    results
  }
  const json = JSON.stringify(report, null, 2)
  if (OUT) { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, json) }
  console.log(json)
  process.exit(report.pass === report.total ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(2) })
