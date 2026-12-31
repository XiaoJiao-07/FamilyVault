/**
 * W10.1 最终体验版本整合定向验收（仅覆盖任务书第五部分 7 项 + 第六节 9 张指定截图）。
 * 运行目标：正在运行的本地体验环境 http://127.0.0.1:3290（复用现有体验数据库与演示数据，绝不重置）。
 * 安全：登录密码从本机 gitignored 种子状态读取，绝不写入 JSON 报告或提交仓库；截图均为虚构演示数据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASE = process.env.W101_BASE || 'http://127.0.0.1:3290'
const OUT_DIR = process.env.W101_OUT || path.join(ROOT, 'w10-evidence', 'w10-1')
const SHOTS_DIR = path.join(OUT_DIR, 'screens')
fs.mkdirSync(SHOTS_DIR, { recursive: true })

const stateFile = path.join(ROOT, 'r51-evidence', 'muse-demo-state.json')
const demoState = JSON.parse(fs.readFileSync(stateFile, 'utf-8'))
const ACCOUNT = demoState.login
const INVITE_CODE = 'KINVELIN-R50-DEMO'

const results = []
const shotsMeta = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const executablePath = fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
  ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined

async function runCase(id, fn) {
  const t0 = Date.now()
  try {
    const detail = await fn()
    const pass = detail && detail.ok !== false
    results.push({ id, pass, durationMs: Date.now() - t0, detail })
    console.log(`${pass ? 'PASS' : 'FAIL'} ${id} (${Date.now() - t0}ms)`)
  } catch (e) {
    results.push({ id, pass: false, durationMs: Date.now() - t0, detail: { error: String(e?.message || e) } })
    console.log(`FAIL ${id} ERROR: ${String(e?.message || e).slice(0, 300)}`)
  }
}

async function shot(page, filename, label, opts = {}) {
  const p = path.join(SHOTS_DIR, filename)
  await page.screenshot({ path: p, type: 'jpeg', quality: 85, ...opts })
  shotsMeta.push({ file: `screens/${filename}`, label })
  return `screens/${filename}`
}

async function newPage(browser, viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e?.message || e)))
  page.errors = errors
  await page.addInitScript(() => { try { localStorage.setItem('welcomeShown', 'true') } catch {} })
  await page.addInitScript(() => {
    try {
      const md = navigator.mediaDevices
      if (!md || !md.getUserMedia) return
      const orig = md.getUserMedia.bind(md)
      md.getUserMedia = async (constraints) => {
        if (!constraints || !constraints.audio) return orig(constraints)
        const AC = window.AudioContext || window.webkitAudioContext
        const actx = new AC()
        try { if (actx.state === 'suspended') await actx.resume() } catch {}
        const osc = actx.createOscillator()
        const gain = actx.createGain()
        osc.type = 'sine'; osc.frequency.value = 520; gain.gain.value = 0.2
        const dest = actx.createMediaStreamDestination()
        osc.connect(gain); gain.connect(dest); osc.start()
        return dest.stream
      }
    } catch {}
  })
  return { ctx, page }
}

async function uiLogin(page, username, password) {
  if (!page.url().startsWith(`${BASE}/login`)) {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  }
  const wb = page.getByRole('button', { name: /开始使用/ })
  if (await wb.count() > 0 && await wb.first().isVisible().catch(() => false)) await wb.first().click()
  const user = page.locator('.yq-auth input[autocomplete="username"]').first()
  await user.waitFor({ state: 'visible', timeout: 15000 })
  await user.fill(username)
  await page.locator('.yq-auth input[autocomplete="current-password"]').first().fill(password)
  await page.locator('.yq-auth button.yq-auth__submit[type="submit"]').first().click()
  await page.waitForURL((u) => u.pathname === '/', { timeout: 20000 })
  await page.locator('.yq-shell .muse-home, .muse-home').first().waitFor({ state: 'visible', timeout: 15000 })
  await sleep(1500)
}

async function openHistoryFirstAndPlay(page) {
  await page.keyboard.press('Escape').catch(() => {})
  await page.goto(`${BASE}/interview`, { waitUntil: 'domcontentloaded' })
  await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('[data-testid="interview-history"]').click()
  await page.locator('.history-panel').waitFor({ state: 'visible', timeout: 8000 })
  const cards = await page.locator('.history-card').count()
  await page.locator('.history-card').first().click()
  await page.locator('.session-detail').waitFor({ state: 'visible', timeout: 8000 })
  await page.waitForFunction(() => document.querySelectorAll('.session-detail audio').length >= 1, null, { timeout: 20000 })
  const playInfo = await page.evaluate(async () => {
    const audios = Array.from(document.querySelectorAll('.session-detail audio'))
    const first = audios[0]
    const fetchStatus = await fetch(first.src).then((r) => r.status).catch(() => null)
    first.muted = true
    await first.play()
    await new Promise((r) => setTimeout(r, 700))
    const info = { audioCount: audios.length, fetchStatus, readyState: first.readyState, currentTime: first.currentTime }
    first.pause()
    return info
  })
  await page.keyboard.press('Escape').catch(() => {})
  return { cards, playInfo }
}

async function main() {
  const pre = await fetch(`${BASE}/api/health`)
  if (!pre.ok) throw new Error('3290 health check failed before verification')
  const browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  })

  // ---------- 1. 新版登录页（桌面 + 手机）与新版登录 ----------
  const dDesk = await newPage(browser, { width: 1440, height: 1024 })
  const mMob = await newPage(browser, { width: 390, height: 844 })
  let deskToken = null

  await runCase('W101-01-LOGIN-PAGE-AND-LOGIN', async () => {
    await dDesk.page.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
    await dDesk.page.locator('.yq-auth').waitFor({ state: 'visible', timeout: 15000 })
    const dTitle = await dDesk.page.title()
    const dVant = await dDesk.page.locator('.van-tabbar').count()
    await shot(dDesk.page, '01-desktop-login.jpg', '电脑端登录页（Muse LoginPage.vue）')

    await mMob.page.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
    await mMob.page.locator('.yq-auth').waitFor({ state: 'visible', timeout: 15000 })
    const mOverflow = await mMob.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    await shot(mMob.page, '04-mobile-login.jpg', '手机端登录页（Muse LoginPage.vue）')

    await uiLogin(dDesk.page, ACCOUNT.username, ACCOUNT.password)
    await dDesk.page.locator('.yq-shell').waitFor({ state: 'visible' })
    deskToken = await dDesk.page.evaluate(() => localStorage.getItem('familyvault_auth_token'))
    return { ok: Boolean(dTitle.includes('Yingqin')) && dVant === 0 && !mOverflow, dTitle, dVant, mOverflow, desktopHomeUrl: dDesk.page.url() }
  })

  // ---------- 1b. 新版注册（真实邀请码含连字符）----------
  await runCase('W101-01B-REGISTER-NEW-USER', async () => {
    const regCtx = await browser.newContext({ viewport: { width: 1440, height: 1024 }, deviceScaleFactor: 1 })
    const rp = await regCtx.newPage()
    await rp.addInitScript(() => { localStorage.setItem('welcomeShown', 'true') })
    await rp.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
    await rp.locator('.yq-auth__seg button').nth(1).click()
    const form = rp.locator('.yq-auth form')
    await form.locator('input[autocomplete="username"]').fill(`w101test${Date.now().toString().slice(-5)}`)
    await form.locator('input[autocomplete="nickname"]').fill('虚构体验成员小安')
    const randomPass = `W101_${Math.random().toString(36).slice(2, 12)}Aa!` // 仅内存使用，不写入报告
    await form.locator('input[autocomplete="new-password"]').fill(randomPass)
    await form.locator('input').nth(3).fill(INVITE_CODE)
    await form.locator('button.yq-auth__submit[type="submit"]').click()
    await rp.waitForURL((u) => u.pathname === '/', { timeout: 20000 })
    await rp.locator('.yq-shell').waitFor({ state: 'visible', timeout: 15000 })
    const errAlert = await rp.locator('.yq-auth__error').count()
    await regCtx.close() // 独立上下文关闭，不影响主账号会话
    return { ok: true, landedOnHome: true, errorAlerts: errAlert, inviteCodeWithHyphenUsed: true }
  })

  // ---------- 2. 首页及家庭相册（桌面 + 手机首页）----------
  let albumCountBefore = 0
  let detailPhotoCountBefore = 0
  let firstAlbumHref = ''
  await runCase('W101-02-HOME-AND-ALBUMS', async () => {
    const body = await dDesk.page.locator('body').innerText()
    const hasAnni = body.includes('奶奶八十岁生日') || body.includes('除夕')
    const heroLoaded = await dDesk.page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('.muse-home img'))
      return { total: imgs.length, loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length }
    })
    await shot(dDesk.page, '02-desktop-home.jpg', '电脑端首页（Muse HomePage + AppShell）')

    // 手机端首页
    await uiLogin(mMob.page, ACCOUNT.username, ACCOUNT.password)
    await mMob.page.locator('.muse-home').waitFor({ state: 'visible' })
    await sleep(1200)
    await shot(mMob.page, '05-mobile-home.jpg', '手机端首页（Muse HomePage）')

    // 桌面相册列表（从侧边栏真实点击进入）
    await dDesk.page.locator('.yq-side a[href="/yingqin/albums"]').first().click()
    await dDesk.page.waitForURL((u) => u.pathname === '/yingqin/albums', { timeout: 10000 })
    await dDesk.page.locator('.yq-grid--albums .yq-card').first().waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1200)
    albumCountBefore = await dDesk.page.locator('.yq-grid--albums .yq-card').count()
    firstAlbumHref = await dDesk.page.locator('.yq-grid--albums .yq-card').first().getAttribute('href')
    const coverImgs = await dDesk.page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('.yq-grid--albums .yq-card img'))
      return { total: imgs.length, loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length }
    })
    await shot(dDesk.page, '03-desktop-albums.jpg', '电脑端家庭相册列表（Muse AlbumsPage）')

    // 进入相册详情查看照片
    await dDesk.page.goto(`${BASE}${firstAlbumHref}`, { waitUntil: 'domcontentloaded' })
    await dDesk.page.locator('.yq-photo').first().waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1000)
    detailPhotoCountBefore = await dDesk.page.locator('.yq-photo').count()
    await shot(dDesk.page, '10-desktop-album-detail.jpg', '电脑端相册详情与照片查看')
    await dDesk.page.locator('.yq-photo').first().click()
    await sleep(800)
    const viewerVisible = await dDesk.page.locator('.yq-viewer, .van-overlay, [role="dialog"]').first().isVisible().catch(() => false)
    await dDesk.page.keyboard.press('Escape').catch(() => {})

    return { ok: hasAnni && albumCountBefore >= 5 && coverImgs.loaded > 0 && detailPhotoCountBefore > 0, hasAnni, heroLoaded, albumCountBefore, coverImgs, detailPhotoCountBefore, viewerVisible }
  })

  // ---------- 3. 手机底栏中央悬浮 AI 按钮 ----------
  await runCase('W101-03-MOBILE-CENTER-AI-FAB', async () => {
    await mMob.page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
    await mMob.page.locator('.yq-tabbar').waitFor({ state: 'visible' })
    await sleep(600)
    const tabs = await mMob.page.locator('.yq-tab').count()
    const fab = mMob.page.locator('.yq-tab.is-center .yq-tab__fab')
    const fabBox = await fab.boundingBox()
    const vantCount = await mMob.page.locator('.van-tabbar').count()
    const tabTexts = await mMob.page.locator('.yq-tab').allInnerTexts()
    await shot(mMob.page, '06-mobile-center-ai-entry.jpg', '手机端中央悬浮 AI 入口（原稿五项底栏）')
    // 底栏特写（附加证据）
    const barBox = await mMob.page.locator('.yq-tabbar').boundingBox()
    await shot(mMob.page, '06b-mobile-fab-closeup.jpg', '手机端底栏中央悬浮 AI 特写', {
      clip: { x: 0, y: Math.max(0, barBox.y - 36), width: 390, height: Math.min(844 - Math.max(0, barBox.y - 36), barBox.height + 44) }
    })

    await mMob.page.locator('.yq-tab.is-center').click()
    await mMob.page.waitForURL((u) => u.pathname === '/interview', { timeout: 10000 })
    await mMob.page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
    const shellStillThere = await mMob.page.locator('.yq-shell').count()
    const vanTabbarOnInterview = await mMob.page.locator('.van-tabbar').count()
    await shot(mMob.page, '10b-mobile-interview-shell.jpg', '手机端从中央悬浮按钮进入 AI 采访')
    return { ok: tabs === 5 && fabBox && fabBox.width >= 50 && vantCount === 0 && shellStillThere === 1 && vanTabbarOnInterview === 0, tabs, fabBox, vantCount, tabTexts, shellStillThere, vanTabbarOnInterview }
  })

  // ---------- 4. 记忆中心及个人中心 ----------
  await runCase('W101-04-MEMORY-AND-ME', async () => {
    await mMob.page.locator('.yq-tabbar a[href="/yingqin/memory"]').click()
    await mMob.page.waitForURL((u) => u.pathname === '/yingqin/memory', { timeout: 10000 })
    await mMob.page.locator('.yq-memory').waitFor({ state: 'visible', timeout: 10000 })
    await sleep(800)
    const memCards = await mMob.page.locator('.yq-memory__card').count()
    const memActive = await mMob.page.locator('.yq-tabbar .yq-tab.is-active').innerText()
    await shot(mMob.page, '07-mobile-memory.jpg', '手机端记忆中心（Muse MemoryPage.vue）')

    await mMob.page.locator('.yq-tabbar a[href="/yingqin/me"]').click()
    await mMob.page.waitForURL((u) => u.pathname === '/yingqin/me', { timeout: 10000 })
    await mMob.page.locator('.yq-me').waitFor({ state: 'visible', timeout: 10000 })
    await sleep(800)
    const userText = await mMob.page.locator('.yq-me [data-testid="yq-current-user"]').innerText()
    const meLogoutVisible = await mMob.page.locator('.yq-me [data-testid="yq-logout"]').isVisible()
    await shot(mMob.page, '08-mobile-me.jpg', '手机端个人中心（Muse MePage.vue）')
    return { ok: memCards === 9 && userText.includes('陈小觉') && meLogoutVisible, memCards, memActive, userText, meLogoutVisible }
  })

  // ---------- 5. AI 采访进入、录音、保存与退出保护 ----------
  let historyBeforeRestart = 0
  await runCase('W101-05-INTERVIEW-RECORD-SAVE-PROTECT', async () => {
    await dDesk.page.goto(`${BASE}/interview`, { waitUntil: 'domcontentloaded' })
    await dDesk.page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
    const bannerText = await dDesk.page.locator('.ai-banner').innerText()
    await dDesk.page.locator('.add-section input').first().fill(`体验外公W101`)
    await dDesk.page.locator('.add-section button[type="submit"]').click()
    await dDesk.page.locator('.start-section').waitFor({ state: 'visible', timeout: 8000 })
    await dDesk.page.locator('.start-section button').click()
    await dDesk.page.locator('.record-btn').waitFor({ state: 'visible', timeout: 20000 })
    for (let i = 0; i < 2; i += 1) {
      await dDesk.page.locator('.record-btn').click()
      const stopBtn = dDesk.page.locator('.action-bar button', { hasText: '停止录音' })
      await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
      await sleep(1600)
      await stopBtn.click()
      await dDesk.page.locator('.record-btn').waitFor({ state: 'visible', timeout: 25000 })
    }
    await dDesk.page.waitForFunction(() => document.querySelectorAll('.message-item.user .voice-audio').length >= 2, null, { timeout: 30000 })
    await dDesk.page.locator('.manual-input textarea').fill('W10.1整合验证：最难忘的是全家一起过年的热闹场面。')
    await dDesk.page.locator('.manual-input button').click()
    await sleep(1800)
    await shot(dDesk.page, '09-ai-interview.jpg', 'AI 采访页面（原声保存 + 提纲模式如实标注）')

    // 结束并保存
    await dDesk.page.locator('.interviewee-info button').click()
    await dDesk.page.locator('.finish-section').waitFor({ state: 'visible', timeout: 25000 })
    const skip = dDesk.page.getByRole('button', { name: /先跳过/ })
    if (await skip.isVisible().catch(() => false)) { await skip.click(); await sleep(400) }
    await sleep(2500)
    const h = await openHistoryFirstAndPlay(dDesk.page)
    historyBeforeRestart = h.cards
    const ok = bannerText.includes('提纲模式') && h.cards >= 1 && h.playInfo.fetchStatus === 200 && h.playInfo.currentTime > 0
    return { ok, bannerText, historyCards: h.cards, audioPlay: h.playInfo }
  })

  // ---------- 6. 退出登录及重新登录（MePage 与 AppShell 双路径）----------
  await runCase('W101-06-LOGOUT-AND-RELOGIN', async () => {
    // 手机端 MePage 真实退出按钮
    await mMob.page.goto(`${BASE}/yingqin/me`, { waitUntil: 'domcontentloaded' })
    await mMob.page.locator('.yq-me').waitFor({ state: 'visible' })
    await mMob.page.locator('.yq-me [data-testid="yq-logout"]').click()
    await mMob.page.waitForURL((u) => u.pathname === '/login', { timeout: 15000 })
    await mMob.page.locator('.yq-auth').waitFor({ state: 'visible', timeout: 10000 })
    await sleep(600)
    const meMeStatus = await mMob.page.evaluate(async (t) => (await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}`, 'X-Auth-Token': t } })).status, await mMob.page.evaluate(() => localStorage.getItem('familyvault_auth_token')) || 'invalid')
    const mCleared = await mMob.page.evaluate(() => !localStorage.getItem('familyvault_auth_token'))
    await uiLogin(mMob.page, ACCOUNT.username, ACCOUNT.password)

    // 桌面侧边栏真实退出按钮（使用退出前保存的 deskToken 验证服务端吊销）
    await dDesk.page.keyboard.press('Escape').catch(() => {})
    await dDesk.page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
    await dDesk.page.locator('.yq-side [data-testid="yq-logout"]:visible').first().click()
    await dDesk.page.waitForURL((u) => u.pathname === '/login', { timeout: 15000 })
    await dDesk.page.locator('.yq-auth').waitFor({ state: 'visible', timeout: 10000 })
    const oldTokenMeStatus = await dDesk.page.evaluate(async (t) => (await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}`, 'X-Auth-Token': t } })).status, deskToken)
    await uiLogin(dDesk.page, ACCOUNT.username, ACCOUNT.password)
    return { ok: mCleared && oldTokenMeStatus === 401, meCleared: mCleared, desktopOldTokenMeAfterLogout: oldTokenMeStatus, reloginDesktopUrl: dDesk.page.url(), reloginMobileUrl: mMob.page.url() }
  })

  // ---------- 7. 停止重启后数据保留（真实 .cmd 脚本，绝不重置数据）----------
  await runCase('W101-07-RESTART-PERSISTENCE-CMD', async () => {
    const stopR = spawnSync('cmd', ['/c', path.join(ROOT, 'stop-yingqin-v01.cmd')], { cwd: ROOT, encoding: 'utf-8' })
    await sleep(1500)
    let downAfterStop = false
    try { await fetch(`${BASE}/api/health`); downAfterStop = false } catch { downAfterStop = true }
    const startR = spawnSync('cmd', ['/c', path.join(ROOT, 'start-yingqin-v01.cmd'), '--no-open'], { cwd: ROOT, encoding: 'utf-8' })
    await sleep(1500)

    const fresh = await newPage(browser, { width: 1440, height: 1024 })
    await uiLogin(fresh.page, ACCOUNT.username, ACCOUNT.password)
    const body = await fresh.page.locator('body').innerText()
    const anniStill = body.includes('奶奶八十岁生日') || body.includes('除夕')

    await fresh.page.goto(`${BASE}/yingqin/albums`, { waitUntil: 'domcontentloaded' })
    await fresh.page.locator('.yq-grid--albums .yq-card').first().waitFor({ state: 'visible', timeout: 15000 })
    const albumCountAfter = await fresh.page.locator('.yq-grid--albums .yq-card').count()

    await fresh.page.goto(`${BASE}${firstAlbumHref}`, { waitUntil: 'domcontentloaded' })
    await fresh.page.locator('.yq-photo').first().waitFor({ state: 'visible', timeout: 15000 })
    const photoCountAfter = await fresh.page.locator('.yq-photo').count()

    const h = await openHistoryFirstAndPlay(fresh.page)
    await fresh.page.screenshot({ path: path.join(SHOTS_DIR, '11-after-restart-history-play.jpg'), type: 'jpeg', quality: 85 })
    shotsMeta.push({ file: 'screens/11-after-restart-history-play.jpg', label: '停止并重启后全新浏览器重登：历史记录与原声回放保留' })
    const errors = fresh.page.errors.slice()
    await fresh.ctx.close()

    const ok = stopR.status === 0 && downAfterStop && startR.status === 0 &&
      albumCountAfter >= albumCountBefore && photoCountAfter >= detailPhotoCountBefore &&
      h.cards >= historyBeforeRestart && h.playInfo.fetchStatus === 200 && h.playInfo.currentTime > 0 && anniStill
    return { ok, stopExit: stopR.status, downAfterStop, startExit: startR.status, anniStill, albumCountBefore, albumCountAfter, photoCountBefore: detailPhotoCountBefore, photoCountAfter, historyBeforeRestart, historyAfterRestart: h.cards, audioPlay: h.playInfo, freshPageErrors: errors }
  })

  await browser.close()

  // 最终确认体验服务仍在运行
  const finalHealth = await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)
  const report = {
    stage: 'W10.1',
    testedBranch: process.env.W101_TESTED_BRANCH || null,
    testedHeadSha: process.env.W101_TESTED_SHA || null,
    base: BASE,
    port: 3290,
    timestamp: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.pass).length,
    fail: results.filter((r) => !r.pass).length,
    serviceRunningAtEnd: finalHealth,
    screenshots: shotsMeta,
    results
  }
  fs.writeFileSync(path.join(OUT_DIR, 'w10-1-results.json'), JSON.stringify(report, null, 2))
  console.log(`W101_SUMMARY total=${report.total} pass=${report.pass} fail=${report.fail} serviceRunningAtEnd=${finalHealth}`)
  process.exit(report.pass === report.total && finalHealth ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(2) })
