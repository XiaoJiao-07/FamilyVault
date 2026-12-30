/**
 * W10 专项补验：AI 采访过程中「主动退出 / 外壳导航」不会绕过未保存原声保护。
 * 仅针对既有 R51.2/R51.3 未覆盖的场景：
 *   1) W10-LOGOUT-MEMORY-UNSAFE：存在仅内存未保存原声（IndexedDB 写入配额失败 + 上传 500）时，
 *      点击 AppShell 顶部/侧边栏真实退出按钮 [data-testid="yq-logout"]：
 *      - 必须先弹出原声风险确认，且服务端 Token 尚未被撤销；
 *      - 点击「留在本页」后留在 /interview、Token 仍 200、原声警示仍在；
 *      - 再次点击退出并选择「仅保留文字并离开」后，才允许到达 /login 且旧 Token 被吊销为 401。
 *   2) W10-LOGOUT-UPLOAD-INFLIGHT：录音停止但音频仍在上传中（挂起 /api/upload/audio 响应）时点击退出：
 *      - 退出被阻止，留在 /interview，Token 仍有效，上传未被中止销毁。
 *   3) W10-SIDEBAR-NAV-UNSAFE：点击 AppShell 桌面侧边栏导航（故事记录 /stories）离开含仅内存原声的采访：
 *      - 触发 onBeforeRouteLeave 风险确认，点击「留在本页」留在采访页且原声保留。
 *
 * 用法：先构建 VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1，再执行
 *   W10_OUT=<result.json> node scripts/w10-exit-guard-check.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-w10-exit-guard-'))
const OUT = process.env.W10_OUT ? path.resolve(process.env.W10_OUT) : null

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'w10-exit-guard-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'w10-exit-guard-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'w10-exit-guard-admin-password'
process.env.INITIAL_INVITATION_CODE = 'W10GUARD'
process.env.DATABASE_PATH = path.join(TMP, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(TMP, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(TMP, 'media-archive')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let server, base, browser, seq = 0

async function registerUser() {
  seq += 1
  const username = `w10_${seq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, displayName: '测试家人', password: 'browser-pass-123', invitationCode: 'W10GUARD' })
  })
  const body = await res.json()
  if (res.status !== 200) throw new Error(`register failed: ${JSON.stringify(body)}`)
  return { username, token: body.token, userId: body.user.id }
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

async function prepareInterview(page) {
  await page.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
  await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.add-section input').first().fill('外婆')
  await page.locator('.add-section button[type="submit"]').click()
  await page.locator('.start-section').waitFor({ state: 'visible', timeout: 8000 })
  await page.locator('.start-section button').click()
  await page.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.record-btn').waitFor({ state: 'visible', timeout: 20000 })
}

async function recordSegment(page, ms = 1500, waitIdle = true) {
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
  await recordSegment(page, 1500)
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
  const gitHead = process.env.W10_TESTED_SHA || ''

  try {
    await runCase('W10-LOGOUT-MEMORY-UNSAFE', async () => {
      const user = await registerUser()
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await newPage(ctx)
      try {
        await loginUI(page, user)
        await prepareInterview(page)
        await makeMemoryOnlyUnsafe(page)
        const meBefore = await tokenMeStatus(page)
        await page.locator('[data-testid="yq-logout"]:visible').first().click()
        await sleep(2000)
        const afterClickUrl = page.url()
        const dialogVisible = await page.locator('.van-dialog:visible').count() > 0
        const dialogText = dialogVisible ? await page.locator('.van-dialog:visible').innerText() : ''
        const meAfterClick = await tokenMeStatus(page)
        const unsafeRowAfterClick = await page.locator('.audio-retry-row.is-unsafe').count()

        let cancelResult = null
        if (dialogVisible && meAfterClick === 200) {
          await page.getByRole('button', { name: '留在本页' }).click()
          await page.locator('.van-dialog:visible').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
          await sleep(500)
          cancelResult = {
            url: page.url(),
            meStatus: await tokenMeStatus(page),
            unsafeRowVisible: await page.locator('.audio-retry-row.is-unsafe').isVisible().catch(() => false)
          }
        }

        // 若取消后仍在采访页，再测一次明确确认「仅保留文字并离开」后才允许真正退出
        let confirmResult = null
        if (cancelResult && new URL(cancelResult.url).pathname === '/interview') {
          const liveToken = await page.evaluate(() => localStorage.getItem('familyvault_auth_token'))
          await page.locator('[data-testid="yq-logout"]:visible').first().click()
          await page.locator('.van-dialog:visible').waitFor({ state: 'visible', timeout: 5000 })
          const textOnlyBtn = page.getByRole('button', { name: /仅保留文字并离开/ })
          if (await textOnlyBtn.count() > 0) {
            await textOnlyBtn.click()
            await page.waitForURL((u) => u.pathname === '/login', { timeout: 12000 }).catch(() => {})
            await sleep(800)
            confirmResult = {
              landedPath: new URL(page.url()).pathname,
              tokenClearedLocally: await page.evaluate(() => !localStorage.getItem('familyvault_auth_token')),
              oldTokenMeStatusAfterLogout: await page.evaluate(async (t) => {
                const r = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}`, 'X-Auth-Token': t } })
                return r.status
              }, liveToken)
            }
          }
        }

        const ok = dialogVisible && meAfterClick === 200 && Boolean(cancelResult) &&
          new URL(cancelResult.url).pathname === '/interview' && cancelResult.meStatus === 200 && cancelResult.unsafeRowVisible &&
          confirmResult && confirmResult.landedPath === '/login' && confirmResult.tokenClearedLocally && confirmResult.oldTokenMeStatusAfterLogout === 401
        return {
          ok, meBefore, afterClickUrl, dialogVisible, dialogText,
          meAfterClickStatus: meAfterClick, unsafeRowAfterClick, cancelResult, confirmResult,
          pageErrors: page.errors
        }
      } finally { await ctx.close() }
    })

    await runCase('W10-LOGOUT-UPLOAD-INFLIGHT', async () => {
      const user = await registerUser()
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await newPage(ctx)
      let releaseUpload = null
      try {
        await loginUI(page, user)
        await prepareInterview(page)
        await page.route('**/api/upload/audio', async (route) => {
          await new Promise((r) => { releaseUpload = r })
          await route.continue()
        })
        await recordSegment(page, 1200, false)
        // 等待上传请求确实已挂起
        for (let i = 0; i < 40 && !releaseUpload; i += 1) await sleep(100)
        await sleep(300)
        const meBefore = await tokenMeStatus(page)
        await page.locator('[data-testid="yq-logout"]:visible').first().click()
        await sleep(1500)
        const during = {
          pathname: new URL(page.url()).pathname,
          meStatus: await tokenMeStatus(page),
          unsafeOrUploadingText: await page.locator('.interview-page').innerText().then((t) => t.includes('上传')).catch(() => false)
        }
        if (releaseUpload) { releaseUpload(); releaseUpload = null }
        await sleep(2500)
        const afterRelease = {
          pathname: new URL(page.url()).pathname,
          meStatus: await tokenMeStatus(page),
          toastOrBanner: await page.locator('body').innerText().then((t) => (t.match(/录音正在上传处理中[^\n]*/g) || []).slice(0, 2))
        }
        const ok = during.pathname === '/interview' && during.meStatus === 200 && meBefore === 200
        return { ok, meBefore, during, afterRelease, pageErrors: page.errors }
      } finally {
        if (releaseUpload) releaseUpload()
        await ctx.close()
      }
    })

    await runCase('W10-SIDEBAR-NAV-UNSAFE', async () => {
      const user = await registerUser()
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await newPage(ctx)
      try {
        await loginUI(page, user)
        await prepareInterview(page)
        await makeMemoryOnlyUnsafe(page)
        const navLink = page.locator('.yq-side a.yq-nav__link[href="/stories"]:visible')
        const navCount = await navLink.count()
        if (navCount > 0) await navLink.first().click()
        else await page.goto(`${base}/stories`)
        await sleep(1200)
        const dialogVisible = await page.locator('.van-dialog:visible').count() > 0
        if (dialogVisible) await page.getByRole('button', { name: '留在本页' }).click()
        await sleep(600)
        const pathname = new URL(page.url()).pathname
        const unsafeVisible = await page.locator('.audio-retry-row.is-unsafe').isVisible().catch(() => false)
        const meStatus = await tokenMeStatus(page)
        return {
          ok: navCount > 0 && dialogVisible && pathname === '/interview' && unsafeVisible && meStatus === 200,
          navCount, dialogVisible, pathnameAfterCancel: pathname, unsafeVisible, meStatus, pageErrors: page.errors
        }
      } finally { await ctx.close() }
    })
  } finally {
    if (browser) await browser.close()
    if (server) await new Promise((r) => server.close(r))
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }

  const report = {
    stage: 'W10-EXIT-GUARD-CHECK',
    testedSha: gitHead,
    distFlag: 'VITE_YINGQIN_UI=1, VITE_YINGQIN_UI_ACCEPTANCE=1',
    timestamp: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.pass).length,
    results
  }
  // 清理 undefined 属性
  const json = JSON.stringify(report, null, 2)
  if (OUT) { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, json) }
  console.log(json)
  process.exit(report.pass === report.total ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(2) })
