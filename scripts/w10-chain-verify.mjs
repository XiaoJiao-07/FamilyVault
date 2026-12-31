/**
 * W10 产品体验全链路 + 停止重启持久化实测（针对正在 3290 端口运行的持久体验环境）。
 * 链路：登录 → 首页 → 家庭相册 → 上传照片（真实 Muse 照片，非几何图） → 查看照片
 *      → AI 采访（如实验证提纲模式横幅，不伪造 AI/转写） → 录音保存（真实 MediaRecorder + 服务端上传）
 *      → 家庭故事（/stories） → 查看历史记录（原声真实播放）。
 * 持久化：通过 Windows 一键脚本 stop-yingqin-v01.cmd / start-yingqin-v01.cmd 真实停启后，
 *        在全新无缓存浏览器上下文登录验证上传照片、采访历史与原声回放仍存在。
 *
 * 运行：node scripts/w10-chain-verify.mjs
 * 环境变量：W10_BASE（默认 http://127.0.0.1:3290）、W10_SHOTS_DIR（截图暂存目录，必填或默认 .w10-experience/verify-shots）
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const BASE = process.env.W10_BASE || 'http://127.0.0.1:3290'
const SHOTS = process.env.W10_SHOTS_DIR || path.join(ROOT, '.w10-experience', 'verify-shots')
fs.mkdirSync(SHOTS, { recursive: true })

const stateFile = path.join(ROOT, 'r51-evidence', 'muse-demo-state.json')
const demoState = JSON.parse(fs.readFileSync(stateFile, 'utf-8'))
const ACCOUNT = demoState.login // 从本地种子状态文件读取，脚本本身不硬编码密码

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function runCase(id, fn) {
  const start = Date.now()
  try {
    const detail = await fn()
    results.push({ id, pass: detail.ok !== false, durationMs: Date.now() - start, detail })
  } catch (e) {
    results.push({ id, pass: false, durationMs: Date.now() - start, detail: { error: String(e.message || e) } })
  }
}

async function installToneMic(page) {
  await page.addInitScript(() => {
    try {
      const md = navigator.mediaDevices
      if (!md || !md.getUserMedia) return
      const orig = md.getUserMedia.bind(md)
      md.getUserMedia = async (constraints) => {
        if (!constraints || !constraints.audio) return orig(constraints)
        const AC = window.AudioContext || window.webkitAudioContext
        const ctx = new AC()
        try { if (ctx.state === 'suspended') await ctx.resume() } catch { /* ignore */ }
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'; osc.frequency.value = 520; gain.gain.value = 0.2
        const dest = ctx.createMediaStreamDestination()
        osc.connect(gain); gain.connect(dest); osc.start()
        return dest.stream
      }
    } catch { /* ignore */ }
  })
  await page.addInitScript(() => { try { localStorage.setItem('welcomeShown', 'true') } catch { /* ignore */ } })
}

async function login(page) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  const wb = page.getByRole('button', { name: /开始使用/ })
  if (await wb.count() > 0 && await wb.first().isVisible().catch(() => false)) await wb.first().click()
  await page.locator('input[name="username"]').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('input[name="username"]').first().fill(ACCOUNT.username)
  await page.locator('input[name="password"]').first().fill(ACCOUNT.password)
  await page.locator('button[type="submit"]').first().click()
  await page.waitForURL((u) => u.pathname === '/', { timeout: 20000 })
  await page.locator('.yq-shell').waitFor({ state: 'visible', timeout: 20000 })
  await page.locator('.muse-home, .yq-page').first().waitFor({ state: 'visible', timeout: 20000 })
  await sleep(1500)
}

async function shot(page, name) {
  const p = path.join(SHOTS, name)
  await page.screenshot({ path: p, fullPage: false })
  return p
}

async function openHistoryFirstAndPlay(page) {
  // 关闭可能存在的弹层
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
    let fetchStatus = null
    try { fetchStatus = (await fetch(first.src)).status } catch { /* ignore */ }
    first.muted = true // 无头浏览器策略稳妥：验证解码与进度推进即可
    await first.play()
    await new Promise((r) => setTimeout(r, 700))
    const info = { audioCount: audios.length, src: first.src.slice(0, 60), fetchStatus, readyState: first.readyState, currentTime: first.currentTime, paused: first.paused, duration: first.duration }
    first.pause()
    return info
  })
  return { cards, playInfo }
}

async function main() {
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined)
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  })

  const ctxD = await browser.newContext({ viewport: { width: 1440, height: 1024 }, deviceScaleFactor: 1 })
  const dp = await ctxD.newPage()
  await installToneMic(dp)
  const pageErrors = []
  dp.on('pageerror', (e) => pageErrors.push(String(e.message || e)))

  let targetAlbumId = null
  let photoCountBeforeUpload = 0
  let photoCountAfterUpload = 0
  let sessionsCountAfter = 0

  await runCase('CHAIN-LOGIN-HOME', async () => {
    await login(dp)
    const hasShell = await dp.locator('.yq-shell').isVisible()
    const hasMuseHome = await dp.locator('.muse-home').count() > 0
    const userText = await dp.locator('[data-testid="yq-current-user"]').first().innerText().catch(() => '')
    const aiStatus = await dp.evaluate(async () => (await (await fetch('/api/interview/ai-status')).json()))
    const s = await shot(dp, '01-desktop-home.png')
    return { ok: hasShell && hasMuseHome && userText.includes('陈小觉'), hasShell, hasMuseHome, userText, aiStatus, shot: s }
  })

  await runCase('CHAIN-ALBUMS', async () => {
    await dp.locator('.yq-side a.yq-nav__link[href="/yingqin/albums"]').click()
    await dp.waitForURL((u) => u.pathname === '/yingqin/albums', { timeout: 15000 })
    await dp.locator('a.yq-card').first().waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1200)
    const cards = await dp.locator('a.yq-card').count()
    const imgs = await dp.locator('a.yq-card img').evaluateAll((els) => els.map((i) => ({ ok: i.complete && i.naturalWidth > 200, w: i.naturalWidth, h: i.naturalHeight })))
    const s = await shot(dp, '02-desktop-albums.png')
    return { ok: cards === 5 && imgs.length >= 5 && imgs.every((i) => i.ok), pathname: new URL(dp.url()).pathname, cards, imgs, shot: s }
  })

  await runCase('CHAIN-UPLOAD-PHOTO', async () => {
    await dp.locator('a.yq-card', { hasText: '日常大笑' }).click()
    await dp.waitForURL((u) => u.pathname.startsWith('/yingqin/albums/') && u.pathname !== '/yingqin/albums/trash', { timeout: 15000 })
    await dp.locator('.yq-photo').first().waitFor({ state: 'visible', timeout: 15000 })
    targetAlbumId = new URL(dp.url()).pathname.split('/').pop()
    photoCountBeforeUpload = await dp.locator('.yq-photo').count()
    const realPhoto = path.join(ROOT, 'scripts', 'fixtures', 'muse-home', 'p02.jpg')
    await dp.locator('.yq-upload input[type="file"]').setInputFiles(realPhoto)
    // 等待上传并关联完成，列表数量 +1
    await dp.waitForFunction((before) => document.querySelectorAll('.yq-photo').length > before, photoCountBeforeUpload, { timeout: 30000 })
    await sleep(1500)
    photoCountAfterUpload = await dp.locator('.yq-photo').count()
    const s = await shot(dp, '03-desktop-album-uploaded.png')
    return { ok: photoCountAfterUpload === photoCountBeforeUpload + 1, targetAlbumId, photoCountBeforeUpload, photoCountAfterUpload, uploadedFixture: 'p02.jpg (Muse 真实照片)', shot: s }
  })

  await runCase('CHAIN-VIEW-PHOTO', async () => {
    await dp.locator('.yq-photo').first().click()
    await dp.locator('.yq-viewer').waitFor({ state: 'visible', timeout: 10000 })
    await dp.locator('.yq-viewer img').first().waitFor({ state: 'visible', timeout: 10000 })
    await sleep(1200)
    const imgOk = await dp.locator('.yq-viewer img').first().evaluate((i) => i.complete && i.naturalWidth > 200)
    const s = await shot(dp, '04-desktop-photo-viewer.png')
    await dp.locator('.yq-viewer__bar button').last().click()
    await dp.locator('.yq-viewer').waitFor({ state: 'hidden', timeout: 5000 })
    return { ok: imgOk, imgNaturalLoaded: imgOk, shot: s }
  })

  await runCase('CHAIN-MOBILE-HOME-ALBUMS', async () => {
    const ctxM = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true })
    const mp = await ctxM.newPage()
    await installToneMic(mp)
    try {
      await login(mp)
      const s1 = await shot(mp, '05-mobile-home.png')
      await mp.goto(`${BASE}/yingqin/albums`, { waitUntil: 'domcontentloaded' })
      await mp.locator('a.yq-card').first().waitFor({ state: 'visible', timeout: 15000 })
      await sleep(1200)
      const s2 = await shot(mp, '06-mobile-albums.png')
      const overflow = await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
      return { ok: !overflow, shotHome: s1, shotAlbums: s2, horizontalOverflow: overflow }
    } finally { await ctxM.close() }
  })

  await runCase('CHAIN-AI-INTERVIEW-SAVE', async () => {
    await dp.goto(`${BASE}/interview`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
    const bannerText = await dp.locator('.ai-banner').innerText()
    const sBanner = await shot(dp, '07-desktop-interview-ai-banner.png')

    // 若已有同名采访对象则直接选，否则新增「外婆」
    await dp.locator('.add-section input').first().fill('外婆')
    await dp.locator('.add-section button[type="submit"]').click()
    await dp.locator('.start-section').waitFor({ state: 'visible', timeout: 8000 })
    await dp.locator('.start-section button').click()
    await dp.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('.record-btn').waitFor({ state: 'visible', timeout: 20000 })

    for (let i = 0; i < 2; i += 1) {
      await dp.locator('.record-btn').click()
      const stopBtn = dp.locator('.action-bar button', { hasText: '停止录音' })
      await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
      await sleep(1600)
      await stopBtn.click()
      await dp.locator('.record-btn').waitFor({ state: 'visible', timeout: 25000 })
    }
    // 等两段原声均上传完成（voice-audio 可见且无未解决失败行）
    await dp.waitForFunction(() => document.querySelectorAll('.message-item.user .voice-audio').length >= 2, null, { timeout: 30000 })
    // 再补一条手动文字回答（未配置 AI/ASR 时提纲模式真实可用能力）
    await dp.locator('.manual-input textarea').fill('小时候最难忘的是全家人围在一起吃团圆饭。')
    await dp.locator('.manual-input button').click()
    await sleep(2000)
    const sRec = await shot(dp, '08-desktop-interview-recorded.png')

    // 结束并保存
    await dp.locator('.interviewee-info button').click()
    await dp.locator('.finish-section').waitFor({ state: 'visible', timeout: 25000 })
    const skip = dp.getByRole('button', { name: /先跳过/ })
    if (await skip.isVisible().catch(() => false)) { await skip.click(); await sleep(400) }
    const sFin = await shot(dp, '09-desktop-interview-finished.png')
    await sleep(2500) // 等 storage 500ms 防抖同步到服务端家庭数据

    const sessions = await dp.evaluate(() => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i)
        if (k && k.endsWith('_interview_sessions')) return JSON.parse(localStorage.getItem(k))
      }
      return []
    })
    sessionsCountAfter = sessions.length
    const latest = sessions[0]
    const voiceMsgs = (latest?.messages || []).filter((m) => m.role !== 'ai' && m.audioStatus === 'done' && m.audio)
    const manualMsg = (latest?.messages || []).find((m) => String(m.text || '').includes('团圆饭'))
    const ok = bannerText.includes('提纲模式') && voiceMsgs.length >= 2 && Boolean(manualMsg)
    return { ok, bannerText, voiceMsgCount: voiceMsgs.length, voiceLabels: voiceMsgs.map((m) => m.text), manualTextSaved: Boolean(manualMsg), sessionsCountAfter, shots: [sBanner, sRec, sFin] }
  })

  await runCase('CHAIN-HISTORY-AND-STORIES', async () => {
    const h = await openHistoryFirstAndPlay(dp)
    const s1 = await shot(dp, '10-desktop-history-audio.png')
    await dp.goto(`${BASE}/stories`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.stories-page').waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1000)
    const storyCards = await dp.locator('.story-card').count()
    const s2 = await shot(dp, '11-desktop-stories.png')
    await dp.locator('.story-card').first().click()
    await dp.locator('.rec-detail').waitFor({ state: 'visible', timeout: 8000 })
    await sleep(500)
    const bubbles = await dp.locator('.rec-msg').count()
    const s3 = await shot(dp, '12-desktop-story-detail.png')
    const p = h.playInfo
    const ok = storyCards >= 1 && bubbles >= 3 && p.fetchStatus === 200 && p.currentTime > 0 && p.readyState >= 2
    return { ok, historyCards: h.cards, audioPlay: p, storyCards, storyDetailBubbles: bubbles, shots: [s1, s2, s3] }
  })

  await ctxD.close()
  await browser.close()

  // ---------- 阶段 B：用真实 Windows 一键脚本停止并重启，验证服务端数据持久 ----------
  let restartInfo = {}
  await runCase('PERSIST-RESTART-SCRIPTS', async () => {
    const stopR = spawnSync('cmd', ['/c', path.join(ROOT, 'stop-yingqin-v01.cmd')], { cwd: ROOT, encoding: 'utf-8' })
    await sleep(1500)
    let downOk = false
    try { await fetch(`${BASE}/api/health`); downOk = false } catch { downOk = true }

    const startR = spawnSync('cmd', ['/c', path.join(ROOT, 'start-yingqin-v01.cmd'), '--no-open'], { cwd: ROOT, encoding: 'utf-8' })
    await sleep(1000)
    restartInfo = { stopExit: stopR.status, downAfterStop: downOk, startExit: startR.status, startStdoutTail: String(startR.stdout || '').slice(-400) }
    return { ok: stopR.status === 0 && downOk && startR.status === 0, ...restartInfo }
  })

  const browser2 = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  })
  const ctx2 = await browser2.newContext({ viewport: { width: 1440, height: 1024 }, deviceScaleFactor: 1 })
  const p2 = await ctx2.newPage()
  await installToneMic(p2)

  await runCase('PERSIST-AFTER-RESTART-PHOTO', async () => {
    await login(p2)
    await p2.goto(`${BASE}/yingqin/albums/${targetAlbumId}`, { waitUntil: 'domcontentloaded' })
    await p2.locator('.yq-photo').first().waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1200)
    const cnt = await p2.locator('.yq-photo').count()
    const s = await shot(p2, '13-after-restart-album.png')
    return { ok: cnt >= photoCountAfterUpload && photoCountAfterUpload > photoCountBeforeUpload, photoCountBeforeUpload, photoCountAfterUpload, photoCountAfterRestart: cnt, shot: s }
  })

  await runCase('PERSIST-AFTER-RESTART-HISTORY-AUDIO', async () => {
    const h = await openHistoryFirstAndPlay(p2)
    const s1 = await shot(p2, '14-after-restart-history-audio.png')
    await p2.goto(`${BASE}/stories`, { waitUntil: 'domcontentloaded' })
    await p2.locator('.story-card').first().waitFor({ state: 'visible', timeout: 15000 })
    const storiesAfter = await p2.locator('.story-card').count()
    const p = h.playInfo
    const ok = storiesAfter >= 1 && p.fetchStatus === 200 && p.currentTime > 0 && p.readyState >= 2
    return { ok, historyCardsAfterRestart: h.cards, audioPlayAfterRestart: p, storiesAfterRestart: storiesAfter, shot: s1 }
  })

  await browser2.close()

  const report = {
    stage: 'W10-CHAIN-AND-PERSISTENCE',
    base: BASE,
    timestamp: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.pass).length,
    pageErrors,
    results
  }
  const outJson = process.env.W10_RESULT_JSON || path.join(SHOTS, 'chain-results.json')
  fs.writeFileSync(outJson, JSON.stringify(report, null, 2))
  console.log(`TOTAL=${report.total} PASS=${report.pass}`)
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.id} (${r.durationMs}ms) ${r.pass ? '' : JSON.stringify(r.detail).slice(0, 500)}`)
  process.exit(report.pass === report.total ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(2) })
