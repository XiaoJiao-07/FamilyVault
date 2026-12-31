/**
 * W11 完整功能验收：针对 3290 真实运行版（VITE_YINGQIN_UI=1 + ACCEPTANCE=1 生产构建），
 * 通过真实页面点击/输入/选择器操作覆盖全部现有功能与二级收纳入口。
 * - 不重置 3290 数据；chenxiaojue 仅新增带 W11 前缀的虚构测试数据并做删除/恢复验证。
 * - 覆盖式 JSON 导入恢复与媒体丢失恢复在独立临时库/独立上传目录执行，不触碰 3290 库。
 * - 重启持久化使用仓库根目录 stop-yingqin-v01.cmd / start-yingqin-v01.cmd，并在结束后保持 3290 运行。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const BASE = process.env.W11_BASE || 'http://127.0.0.1:3290'
const MAIN_USER = 'chenxiaojue'
const MAIN_PASS = 'Kinvelin2026'
const REG_INVITE = 'KINVELIN-R50-DEMO'
const STAMP = Date.now().toString().slice(-6)
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'muse-home')
const RAW_DIR = path.resolve(ROOT, '..', 'w11-evidence-tmp', 'w11-raw')
const RESULT_DIR = path.join(ROOT, 'w11-evidence', 'results')
fs.mkdirSync(RAW_DIR, { recursive: true })
fs.mkdirSync(RESULT_DIR, { recursive: true })

const ALBUM_NAME = `W11验收相册${STAMP}`
const ALBUM_DEL_NAME = `W11删恢相册${STAMP}`
const CAPSULE_TITLE = `W11胶囊${STAMP}`
const HEIRLOOM_TITLE = `W11传家菜谱${STAMP}`
const MEMBER_NAME = `W11小叔${STAMP.slice(-3)}`
const PLACE_NAME = `W11老宅${STAMP.slice(-3)}`
const DRAFT_TEXT = `W11草稿恢复验证：腊月二十九全家一起贴春联（${STAMP}）。`
const INTERVIEWEE_NAME = `W11外婆${STAMP.slice(-3)}`
const STORY_YEAR = '1985'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
let browser = null
const pageErrors = new Map()

async function runCase(id, fn) {
  const t0 = Date.now()
  try {
    const detail = await fn()
    const pass = Boolean(detail && detail.ok !== false)
    results.push({ id, pass, durationMs: Date.now() - t0, detail })
    console.log(`${pass ? 'PASS' : 'FAIL'} ${id} (${Date.now() - t0}ms)`)
  } catch (e) {
    results.push({ id, pass: false, durationMs: Date.now() - t0, detail: { error: String(e?.message || e) } })
    console.log(`FAIL ${id} ERROR: ${String(e?.message || e).slice(0, 300)}`)
  }
}

async function newCtxPage(viewport = { width: 1440, height: 1024 }) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, acceptDownloads: true })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e?.message || e)))
  page.errors = errors
  await page.addInitScript(() => {
    try {
      localStorage.setItem('welcomeShown', 'true')
      localStorage.setItem('yingqin_theme', 'light')
    } catch { /* ignore */ }
  })
  return { ctx, page }
}

async function loginUI(page, username, password, base = BASE) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  const welcomeBtn = page.getByRole('button', { name: /开始使用/ })
  if (await welcomeBtn.count() > 0 && await welcomeBtn.first().isVisible().catch(() => false)) {
    await welcomeBtn.first().click()
  }
  const u = page.locator('input[autocomplete="username"]').first()
  await u.waitFor({ state: 'visible', timeout: 15000 })
  await u.fill(username)
  await page.locator('input[type="password"]').first().fill(password)
  await page.locator('button[type="submit"]').first().click()
  await page.waitForURL((u2) => u2.pathname === '/', { timeout: 20000 })
  await page.locator('.yq-shell').waitFor({ state: 'visible', timeout: 15000 })
  await sleep(1200)
}

async function apiInPage(page, url, options = {}) {
  return page.evaluate(async ({ url: u, options: o }) => {
    const t = localStorage.getItem('familyvault_auth_token')
    const r = await fetch(u, {
      method: o.method || 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, 'X-Auth-Token': t || '', ...(o.headers || {}) },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined
    })
    let json = null
    try { json = await r.json() } catch { json = null }
    return { status: r.status, body: json }
  }, { url, options })
}

async function shot(page, name, opts = {}) {
  const p = path.join(RAW_DIR, name)
  await page.screenshot({ path: p, type: 'jpeg', quality: 85, ...opts })
  return p
}

async function closeVanDialogs(page) {
  for (let i = 0; i < 3; i += 1) {
    const d = page.locator('.van-dialog:visible')
    if (!(await d.count())) break
    const cancel = d.getByRole('button', { name: /取消|留在本页|先不/ }).last()
    if (await cancel.count()) await cancel.click().catch(() => {})
    else await page.keyboard.press('Escape')
    await sleep(400)
  }
}

async function main() {
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined)
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  })

  const main = await newCtxPage()
  const dp = main.page

  // 1. 登录、首页、公共框架与家庭下拉
  await runCase('F01-LOGIN-HOME-SHELL', async () => {
    await dp.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await dp.locator('input[autocomplete="username"]').waitFor({ state: 'visible', timeout: 15000 })
    await loginUI(dp, MAIN_USER, MAIN_PASS)
    const shell = await dp.locator('.yq-shell').count()
    const museHome = await dp.locator('.muse-home').count()
    const vanTabbar = await dp.locator('.van-tabbar:visible').count()
    const sideLinks = await dp.locator('.yq-side nav:not(.yq-nav--bottom) a.yq-nav__link').count()
    const logoRectInfo = await dp.evaluate(() => {
      const svg = document.querySelector('.yq-brand .brand-mark')
      if (!svg) return null
      const rect = svg.querySelector('rect')
      const bg = rect ? rect.getAttribute('fill') : null
      return { bg, rectPresent: Boolean(rect), box: svg.getBoundingClientRect().width }
    })
    const heroInfo = await dp.evaluate(() => {
      const imgs = [...document.querySelectorAll('.muse-home img')]
      return { total: imgs.length, loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length }
    })
    await dp.locator('[data-testid="yq-family-switch"]').first().click()
    await sleep(300)
    const menuVisible = await dp.locator('.yq-family-menu').isVisible().catch(() => false)
    const menuItems = menuVisible ? await dp.locator('.yq-family-menu a').count() : 0
    await shot(dp, 'd01-home-family-menu.jpg')
    await dp.keyboard.press('Escape')
    await dp.locator('.yq-topbar__title').click().catch(() => {})
    await sleep(200)
    const bellDisabled = await dp.locator('.yq-topbar button.is-disabled[disabled]').count()
    const ok = shell === 1 && museHome > 0 && vanTabbar === 0 && sideLinks === 9 && logoRectInfo?.bg === '#682337' && heroInfo.loaded >= 1 && menuVisible && menuItems === 4 && bellDisabled >= 1
    return { ok, shell, museHome, vanTabbar, sideLinks, logoRectInfo, heroInfo, menuVisible, menuItems, bellDisabled, pageErrors: dp.errors }
  })

  // 2. 相册创建、上传、编辑、封面、照片删除/恢复、查看器、相册删除/恢复
  const albumIds = {}
  await runCase('F02-ALBUM-FULL-LIFECYCLE', async () => {
    await dp.goto(`${BASE}/yingqin/albums`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.yq-page__actions button.yq-btn--primary').waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1200)
    const seedCards = await dp.locator('.yq-card').count()

    async function createAlbum(name, desc) {
      if (!(await dp.locator('.yq-create').count())) await dp.locator('.yq-page__actions button.yq-btn--primary').click()
      await dp.locator('.yq-create input').nth(0).fill(name)
      await dp.locator('.yq-create input').nth(1).fill(desc)
      await dp.locator('.yq-create button[type="submit"]').click()
      await dp.locator('.yq-create').waitFor({ state: 'hidden', timeout: 15000 })
      await sleep(500)
    }

    await createAlbum(ALBUM_NAME, 'W11 自动化功能验收虚构相册')
    await dp.locator('a.yq-card', { hasText: ALBUM_NAME }).first().click()
    await dp.waitForURL(/\/yingqin\/albums\/\d+/, { timeout: 15000 })
    albumIds.main = Number(new URL(dp.url()).pathname.split('/').pop())
    await dp.locator('.yq-upload input[type="file"]').waitFor({ state: 'attached', timeout: 15000 })

    const uploadOne = async (file, minCount) => {
      await dp.locator('.yq-upload input[type="file"]').setInputFiles(path.join(FIXTURES, file))
      await dp.waitForFunction((n) => document.querySelectorAll('.yq-photo-wrap').length >= n, minCount, { timeout: 35000 })
      await sleep(1500)
    }
    await uploadOne('p06.jpg', 1)
    await uploadOne('p09.jpg', 2)
    const countAfterUpload = await dp.locator('.yq-photo-wrap').count()

    // 编辑相册
    await dp.locator('.yq-detail__actions button').first().click()
    await dp.locator('.yq-edit input').nth(1).fill('W11 编辑后的相册简介')
    await dp.locator('.yq-edit button[type="submit"]').click()
    await dp.locator('.yq-edit').waitFor({ state: 'hidden', timeout: 10000 })
    const descUpdated = await dp.locator('.yq-detail__head').innerText().then((t) => t.includes('W11 编辑后的相册简介'))

    // 设置封面（勾选 1 张）
    await dp.locator('.yq-photo-wrap input[type="checkbox"]').first().check()
    await dp.locator('.yq-batch').waitFor({ state: 'visible' })
    const setCoverBtn = dp.locator('.yq-batch button', { hasText: /封面/ })
    await setCoverBtn.click()
    await sleep(1200)
    const selectedClearedAfterCover = (await dp.locator('.yq-batch').count()) === 0

    // 照片查看器与信息面板
    await dp.locator('.yq-photo').first().click()
    await dp.locator('.yq-viewer').waitFor({ state: 'visible', timeout: 10000 })
    await dp.locator('.yq-viewer__btn').filter({ hasText: /信息|Info/ }).click()
    await dp.locator('.yq-viewer__info').waitFor({ state: 'visible', timeout: 5000 })
    await shot(dp, 'd02-photo-viewer-info.jpg')
    await dp.keyboard.press('Escape')
    await sleep(500)

    // 删除 1 张照片到回收站再恢复
    await dp.locator('.yq-photo-wrap input[type="checkbox"]').first().check()
    await dp.locator('.yq-batch .yq-btn--danger').click()
    await dp.locator('.yq-modal-backdrop').waitFor({ state: 'visible', timeout: 5000 })
    await shot(dp, 'd03-photo-delete-confirm.jpg')
    await dp.locator('.yq-modal-backdrop .yq-btn--danger').click()
    await dp.waitForFunction(() => document.querySelectorAll('.yq-photo-wrap').length <= 1, null, { timeout: 15000 })
    const countAfterDelete = await dp.locator('.yq-photo-wrap').count()

    await dp.goto(`${BASE}/yingqin/albums/trash`, { waitUntil: 'domcontentloaded' })
    await dp.waitForTimeout(2000)
    const trashLists = dp.locator('.yq-trash__list')
    const itemTrashRows = await trashLists.nth(1).locator('li').count()
    await trashLists.nth(1).locator('li').first().locator('button').click()
    await sleep(1800)
    await shot(dp, 'd04-trash-after-restore.jpg')
    await dp.goto(`${BASE}/yingqin/albums/${albumIds.main}`, { waitUntil: 'domcontentloaded' })
    await dp.waitForTimeout(2000)
    const countAfterRestore = await dp.locator('.yq-photo-wrap').count()

    // 相册删除：新版 UI 未提供删除相册按钮 → 记录并通过服务端接口软删除，再用真实回收站按钮恢复
    await createAlbumViaHomeRoute()
    async function createAlbumViaHomeRoute() {
      await dp.goto(`${BASE}/yingqin/albums`, { waitUntil: 'domcontentloaded' })
      await sleep(1500)
      await createAlbum(ALBUM_DEL_NAME, '验证相册删除与回收站恢复')
      await dp.locator('a.yq-card', { hasText: ALBUM_DEL_NAME }).first().click()
      await dp.waitForURL(/\/yingqin\/albums\/\d+/, { timeout: 15000 })
      albumIds.deleted = Number(new URL(dp.url()).pathname.split('/').pop())
    }
    const uiDeleteAlbumButtons = await dp.getByRole('button', { name: /^删除相册$|删除该相册/ }).count()
    const fam = await apiInPage(dp, '/api/family')
    const famId = fam.body?.data?.id
    const delRes = await apiInPage(dp, `/api/albums/${albumIds.deleted}`, { method: 'DELETE', body: { expectedFamilyId: famId } })
    await dp.goto(`${BASE}/yingqin/albums/trash`, { waitUntil: 'domcontentloaded' })
    await sleep(2000)
    const albumTrashList = dp.locator('.yq-trash__list').nth(0)
    const albumTrashHasIt = (await albumTrashList.innerText()).includes(ALBUM_DEL_NAME)
    await shot(dp, 'd05-trash-deleted-album.jpg')
    if (albumTrashHasIt) {
      await albumTrashList.locator('li', { hasText: ALBUM_DEL_NAME }).locator('button').click()
      await sleep(1800)
    }
    await dp.goto(`${BASE}/yingqin/albums`, { waitUntil: 'domcontentloaded' })
    await sleep(1800)
    const albumBackInGrid = await dp.locator('a.yq-card', { hasText: ALBUM_DEL_NAME }).count()

    return {
      ok: seedCards >= 4 && countAfterUpload >= 2 && descUpdated && selectedClearedAfterCover && countAfterDelete === 1 && countAfterRestore >= 2 &&
        delRes.status === 200 && albumTrashHasIt && albumBackInGrid >= 1,
      seedCards, albumIds, countAfterUpload, descUpdated, selectedClearedAfterCover, countAfterDelete, itemTrashRows, countAfterRestore,
      uiDeleteAlbumButtons, albumDeleteApiStatus: delRes.status, albumTrashHasIt, albumBackInGrid, pageErrors: dp.errors
    }
  })

  // 3. AI 采访：草稿退出/刷新恢复、原声录音保存回放、文字消息、完成保存、历史回放
  await runCase('F03-INTERVIEW-DRAFT-AUDIO-SAVE', async () => {
    await dp.goto(`${BASE}/interview`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('.add-section input').first().fill(INTERVIEWEE_NAME)
    await dp.locator('.add-section button[type="submit"]').click()
    await dp.locator('.start-section').waitFor({ state: 'visible', timeout: 10000 })
    await dp.locator('.start-section button').click()
    await dp.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('.record-btn').waitFor({ state: 'visible', timeout: 15000 })

    // 先发一段文字形成草稿，再刷新页面验证草稿恢复
    await dp.locator('.manual-input textarea').fill(DRAFT_TEXT)
    await dp.locator('.manual-input button').click()
    await sleep(2000)
    await dp.reload({ waitUntil: 'domcontentloaded' })
    await dp.locator('.draft-banner').waitFor({ state: 'visible', timeout: 15000 })
    const draftBannerText = await dp.locator('.draft-banner').innerText()
    await dp.locator('.draft-banner').getByRole('button', { name: '继续这段采访' }).click()
    await dp.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1000)
    const bodyHasDraftText = (await dp.locator('.interview-page').innerText()).includes(DRAFT_TEXT.slice(0, 16))

    // 录两段原声并确认持久化（IndexedDB 或已上传）
    for (let i = 0; i < 2; i += 1) {
      await dp.locator('.record-btn').click()
      const stopBtn = dp.locator('.action-bar button', { hasText: '停止录音' })
      await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
      await sleep(1400)
      await stopBtn.click()
      await dp.locator('.record-btn').waitFor({ state: 'visible', timeout: 25000 })
    }
    await dp.waitForFunction(() => document.querySelectorAll('.message-item.user audio.voice-audio').length >= 2, null, { timeout: 30000 })
    await sleep(3000)
    await shot(dp, 'd06-interview-recorded-draft-restored.jpg')
    const unsavedRowsBeforeFinish = await dp.locator('.audio-retry-row').count()

    await dp.locator('.interviewee-info button').click()
    await dp.locator('.finish-section').waitFor({ state: 'visible', timeout: 30000 })
    const skip = dp.getByRole('button', { name: /先跳过|先不标/ })
    if (await skip.isVisible().catch(() => false)) { await skip.click(); await sleep(500) }
    await sleep(3000)
    await shot(dp, 'd07-interview-finished.jpg')

    // 历史弹层与回放
    await dp.locator('[data-testid="interview-history"]').click()
    await dp.locator('.history-panel').waitFor({ state: 'visible', timeout: 10000 })
    const historyCards = await dp.locator('.history-card').count()
    await dp.locator('.history-card').first().click()
    await dp.locator('.session-detail').waitFor({ state: 'visible', timeout: 10000 })
    await dp.waitForFunction(() => document.querySelectorAll('.session-detail audio.voice-audio').length >= 1, null, { timeout: 20000 })
    const audioCountDetail = await dp.locator('.session-detail audio.voice-audio').count()
    await shot(dp, 'd08-history-detail-audio.jpg')
    const playCheck = await dp.evaluate(async () => {
      const a = document.querySelector('.session-detail audio.voice-audio')
      if (!a) return { ok: false }
      a.preload = 'auto'
      a.muted = true
      try { await a.play(); await new Promise((r) => setTimeout(r, 500)); const paused = a.paused; a.pause(); return { ok: !paused, currentTime: a.currentTime, src: Boolean(a.src) } } catch (e) { return { ok: false, error: String(e.message || e) } }
    })

    const ok = draftBannerText.length > 0 && bodyHasDraftText && unsavedRowsBeforeFinish === 0 && historyCards >= 1 && audioCountDetail >= 1 && playCheck.ok
    return { ok, draftBannerText, bodyHasDraftText, unsavedRowsBeforeFinish, historyCards, audioCountDetail, playCheck, pageErrors: dp.errors }
  })

  // 4. 家庭故事与标年份、故事导出
  await runCase('F04-STORIES-YEAR-EXPORT', async () => {
    await dp.goto(`${BASE}/stories`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.story-card').first().waitFor({ state: 'visible', timeout: 15000 })
    const cardCount = await dp.locator('.story-card').count()
    await dp.locator('.story-card', { hasText: INTERVIEWEE_NAME }).first().click()
    await dp.locator('.rec-detail').waitFor({ state: 'visible', timeout: 10000 })
    const detailHasText = (await dp.locator('.rec-body').innerText()).includes('贴春联')
    await dp.locator('.rec-year-row').click()
    await dp.locator('.year-ask').waitFor({ state: 'visible', timeout: 8000 })
    await dp.locator('.year-ask input').fill(STORY_YEAR)
    await dp.locator('.year-ask button', { hasText: '记下这一年' }).click()
    await sleep(1800)
    const yearShown = (await dp.locator('.rec-year-row').innerText()).includes(STORY_YEAR)
    const dlPromise = dp.waitForEvent('download', { timeout: 10000 })
    await dp.locator('.rec-head .van-icon-down').click()
    const dl = await dlPromise
    const dlPath = path.join(RAW_DIR, 'story-export.txt')
    await dl.saveAs(dlPath)
    const txt = fs.readFileSync(dlPath, 'utf-8')
    await shot(dp, 'd09-story-detail-year.jpg')
    await dp.locator('.rec-head .van-icon-arrow-left').click()
    await sleep(500)
    return { ok: cardCount >= 1 && detailHasText && yearShown && txt.includes(INTERVIEWEE_NAME), cardCount, detailHasText, yearShown, exportFilename: dl.suggestedFilename(), exportBytes: txt.length, pageErrors: dp.errors }
  })

  // 5. 记忆中心 9 入口 + 胶囊、传家宝、图谱、地点/地图、年轮、搜索真实操作
  await runCase('F05-MEMORY-HUB-AND-MODULES', async () => {
    await dp.goto(`${BASE}/yingqin/memory`, { waitUntil: 'domcontentloaded' })
    await sleep(1200)
    const memoryLinks = await dp.locator('a.yq-memory__card').count()
    const memoryPlanned = await dp.locator('.yq-memory__card.is-planned').count()
    const subText = await dp.locator('.yq-memory__sub').innerText()
    const literalFixed = !subText.includes('{family}')

    // 时光胶囊创建
    await dp.goto(`${BASE}/capsule`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.fab').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('.fab').click()
    await dp.locator('.create-form').waitFor({ state: 'visible', timeout: 8000 })
    await dp.locator('.create-form input[name="from_person"]').fill('陈小觉')
    await dp.locator('.create-form input[name="to_person"]').fill('未来的家人')
    await dp.locator('.create-form input[name="title"]').fill(CAPSULE_TITLE)
    await dp.locator('.create-form textarea[name="content"]').fill('W11 虚构验收：愿家人平安团圆。')
    await dp.locator('.create-form input[name="unlock_date"]').click()
    await dp.locator('.van-calendar:visible .van-calendar__confirm').waitFor({ state: 'visible', timeout: 8000 })
    await dp.locator('.van-calendar:visible .van-calendar__confirm').click()
    await sleep(500)
    await shot(dp, 'd10-capsule-create-modal.jpg')
    await dp.locator('.create-form button[type="submit"]').click()
    await dp.locator('.create-form').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
    await dp.locator('.van-popup:visible').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
    await sleep(1800)
    const capsuleCreated = (await dp.locator('.capsule-list').innerText()).includes(CAPSULE_TITLE)

    // 传家宝创建（类型经真实 Picker 选择）
    await dp.goto(`${BASE}/heirloom`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.fab').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('.fab').click()
    await dp.locator('.van-popup:visible .van-form').waitFor({ state: 'visible', timeout: 8000 })
    const pop = dp.locator('.van-popup:visible').last()
    await pop.locator('input[name="title"]').fill(HEIRLOOM_TITLE)
    await pop.locator('textarea[name="content"]').fill('W11 虚构菜谱：糯米粉三杯温水，慢火蒸二十分钟。')
    await pop.locator('input[name="author_name"]').fill('奶奶')
    await pop.locator('.van-field', { hasText: '类型' }).click()
    await dp.locator('.van-picker:visible').last().waitFor({ state: 'visible', timeout: 5000 })
    await dp.locator('.van-picker:visible').last().locator('.van-picker__confirm').click()
    await sleep(400)
    await pop.locator('button[type="submit"]').click()
    await sleep(2000)
    const heirloomCreated = (await dp.locator('.heirloom-list').innerText()).includes(HEIRLOOM_TITLE)

    // 图谱添加成员 + 切换图谱/树视图
    await dp.goto(`${BASE}/graph`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.fab').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('.fab').click()
    const gpop = dp.locator('.van-popup:visible').last()
    await gpop.locator('input[name="name"]').waitFor({ state: 'visible', timeout: 8000 })
    await gpop.locator('input[name="name"]').fill(MEMBER_NAME)
    await gpop.locator('input[name="birthYear"]').fill('1968')
    await gpop.locator('button[type="submit"]').click()
    await sleep(2000)
    const graphHasMember = await dp.evaluate((name) => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const v = localStorage.getItem(localStorage.key(i))
        if (v && v.includes(name)) return true
      }
      return false
    }, MEMBER_NAME)
    const treeBtn = dp.locator('.vs-btn', { hasText: /树|tree/i })
    if (await treeBtn.count()) await treeBtn.first().click()
    await sleep(800)
    await shot(dp, 'd11-graph-tree-view.jpg')
    const graphBtn = dp.locator('.vs-btn', { hasText: /图|关系|graph/i }).first()
    if (await graphBtn.count()) await graphBtn.click()

    // 地点列表「添加」入口行为 + 地图真实点选新增地点
    await dp.goto(`${BASE}/places`, { waitUntil: 'domcontentloaded' })
    await dp.locator('[data-testid="places-add"]').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('[data-testid="places-add"]').click()
    await dp.waitForURL((u) => u.pathname === '/map', { timeout: 10000 })
    await sleep(2000)
    const placesAddAutoOpenedForm = await dp.locator('.add-popup:visible').count()
    if (!placesAddAutoOpenedForm) {
      await dp.locator('.list-add').click()
    }
    await dp.locator('.add-popup:visible').waitFor({ state: 'visible', timeout: 10000 })
    // 先验证未配置云账号时智能识别如实提示、不伪造坐标
    await dp.locator('.add-popup .ai-input input').fill('我爸爸 1980 年在武汉大学读书')
    await dp.locator('.add-popup .ai-btn').click()
    await sleep(1000)
    const aiHonestHint = (await dp.locator('body').innerText()).includes('需要先连接云账号')

    // 在地图未被底部表单遮挡的上部点击选点
    const mcBox = await dp.locator('.leaflet-container').boundingBox()
    let coordPicked = false
    for (const pt of [{ x: 160, y: 40 }, { x: 60, y: 30 }, { x: 260, y: 50 }]) {
      await dp.locator('.leaflet-container').click({ position: pt, force: true })
      await sleep(700)
      const st = await dp.locator('.add-popup .locate-status').innerText().catch(() => '')
      if (st.includes('已选定位置') || !st.includes('还没定位')) { coordPicked = true; break }
    }
    const ap = dp.locator('.add-popup:visible')
    await ap.locator('input[name="name"]').fill(PLACE_NAME)
    await ap.locator('input[name="year"]').fill('1982')
    await ap.locator('textarea[name="description"]').fill('W11 虚构老宅坐标选点测试')
    await shot(dp, 'd12-map-add-location-form.jpg')
    await ap.locator('button[type="submit"]').click()
    await sleep(1500)
    // 若坐标离已有地点较近弹出二次确认，确认「就这样存」
    const dupeDialog = dp.locator('.van-dialog:visible')
    if (await dupeDialog.count()) {
      await dupeDialog.getByRole('button', { name: /就这样存|再记一条/ }).click()
      await sleep(1500)
    }
    await dp.waitForTimeout(1500)
    const placeSaved = await dp.evaluate((name) => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const v = localStorage.getItem(localStorage.key(i))
        if (v && v.includes(name)) return true
      }
      return false
    }, PLACE_NAME)

    // 年轮：因标了故事年份与成员出生年、地点年份，应有条目
    await dp.goto(`${BASE}/timeline`, { waitUntil: 'domcontentloaded' })
    await sleep(2200)
    const timelineText = await dp.locator('.timeline-page').innerText()
    await shot(dp, 'd13-timeline.jpg')

    // 搜索 W11 新增内容
    await dp.goto(`${BASE}/search`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.van-search input').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('.van-search input').fill('W11')
    await dp.locator('.van-search input').press('Enter')
    await sleep(1800)
    const searchResults = await dp.locator('.result-item').count()
    await shot(dp, 'd14-search-results.jpg')

    return {
      ok: memoryLinks === 9 && memoryPlanned === 1 && literalFixed && capsuleCreated && heirloomCreated && graphHasMember && coordPicked && placeSaved && timelineText.length > 20 && searchResults >= 1,
      memoryLinks, memoryPlanned, literalFixed, capsuleCreated, heirloomCreated, graphHasMember, placesAddAutoOpenedForm, aiHonestHint, coordPicked, placeSaved,
      timelinePreview: timelineText.slice(0, 120), searchResults, mcBox: mcBox && { w: mcBox.width, h: mcBox.height }, pageErrors: dp.errors
    }
  })

  // 6. 档案成册下载、JSON 数据导出、设置中心（语言/主题/入口/隐私/安全退出）
  await runCase('F06-ARCHIVE-SETTINGS-LOGOUT', async () => {
    await dp.goto(`${BASE}/archive`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.arch-frame').waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1500)
    const frame = dp.frames().find((f) => f.parentFrame() === dp.mainFrame())
    const frameText = frame ? await frame.locator('body').innerText().catch(() => '') : ''
    const dlP = dp.waitForEvent('download', { timeout: 10000 })
    await dp.locator('.act-main').click()
    const dl = await dlP
    const htmlPath = path.join(RAW_DIR, 'family-archive.html')
    await dl.saveAs(htmlPath)
    const htmlContent = fs.readFileSync(htmlPath, 'utf-8')
    await shot(dp, 'd15-family-archive.jpg')

    await dp.goto(`${BASE}/about`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.family-card').waitFor({ state: 'visible', timeout: 15000 })
    await dp.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await sleep(500)
    const dlJsonP = dp.waitForEvent('download', { timeout: 15000 })
    await dp.locator('.van-cell', { hasText: '导出数据' }).click()
    const dlJson = await dlJsonP
    const jsonPath = path.join(RAW_DIR, 'export-package.json')
    await dlJson.saveAs(jsonPath)
    const pkg = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'))
    const pkgKeys = pkg?.data ? Object.keys(pkg.data).length : 0

    // 设置中心
    await dp.goto(`${BASE}/yingqin/settings`, { waitUntil: 'domcontentloaded' })
    await dp.locator('.yq-settings').waitFor({ state: 'visible', timeout: 15000 })
    await dp.locator('.yq-settings [data-testid="yq-current-user"]').waitFor({ state: 'visible' })
    await sleep(1000)
    const settingsUser = await dp.locator('.yq-settings [data-testid="yq-current-user"]').innerText()
    await dp.locator('.yq-settings__row.is-btn', { hasText: 'English' }).click()
    await sleep(600)
    const enTitle = await dp.locator('.yq-settings h1').innerText()
    await shot(dp, 'd16-settings-en-light.jpg')
    await dp.locator('.yq-settings__row.is-btn', { hasText: '简体中文' }).click()
    await sleep(600)
    const zhTitle = await dp.locator('.yq-settings h1').innerText()
    await dp.locator('.yq-settings__row.is-btn').filter({ hasText: /深色|Dark/ }).first().click()
    await sleep(800)
    const darkAttr = await dp.evaluate(() => document.documentElement.dataset.theme)
    const darkBg = await dp.evaluate(() => getComputedStyle(document.body).backgroundColor)
    await shot(dp, 'd17-settings-dark-mode.jpg')
    // 恢复浅色
    await dp.locator('.yq-settings__row.is-btn').filter({ hasText: /浅色|Light/ }).first().click()
    await sleep(600)
    const lightAttr = await dp.evaluate(() => document.documentElement.dataset.theme)

    // 设置中心 7 个链接 href 唯一与目标可达性抽查
    const settingLinks = await dp.locator('.yq-settings__card a.yq-settings__row').evaluateAll((els) => els.map((a) => a.getAttribute('href')))

    // 安全退出（无风险采访草稿时直接退出）→ 旧 Token 401 → 重新登录
    const oldToken = await dp.evaluate(() => localStorage.getItem('familyvault_auth_token'))
    await dp.locator('.yq-settings [data-testid="yq-logout"]').click()
    await dp.waitForURL((u) => u.pathname === '/login', { timeout: 15000 })
    const localTokenCleared = await dp.evaluate(() => !localStorage.getItem('familyvault_auth_token'))
    const oldTokenStatus = await dp.evaluate(async (t) => (await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } })).status, oldToken)
    await loginUI(dp, MAIN_USER, MAIN_PASS)
    const reloginOk = new URL(dp.url()).pathname === '/' && (await apiInPage(dp, '/api/auth/me')).status === 200

    return {
      ok: frameText.length > 30 && htmlContent.includes('<html') && pkgKeys >= 5 && settingsUser.includes('陈小觉') && enTitle === 'Settings' && zhTitle === '设置' &&
        darkAttr === 'dark' && lightAttr === 'light' && settingLinks.length === 7 && settingLinks.every((h) => h && h.startsWith('/')) && localTokenCleared && oldTokenStatus === 401 && reloginOk,
      frameTextLen: frameText.length, archiveHtmlBytes: htmlContent.length, archiveFilename: dl.suggestedFilename(), pkgKeys, settingsUser, enTitle, zhTitle,
      darkAttr, darkBg, lightAttr, settingLinks, localTokenCleared, oldTokenStatus, reloginOk, pageErrors: dp.errors
    }
  })

  // 7. 新注册（含邀请码大小写/空格规范化）与家庭切换（UI 邀请码加入 + 服务端归档恢复）
  await runCase('F07-REGISTER-FAMILY-SWITCH-ARCHIVE', async () => {
    // 7a. UI 注册新用户 A（邀请码输入小写+前后空格）
    const reg = await newCtxPage({ width: 1440, height: 1024 })
    const rp = reg.page
    const userA = `w11reg${STAMP}`.slice(0, 20)
    const userB = `w11own${STAMP}`.slice(0, 20)
    await rp.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await rp.locator('input[autocomplete="username"]').waitFor({ state: 'visible', timeout: 15000 })
    await rp.locator('[role="tab"]').nth(1).click()
    await rp.locator('input[autocomplete="username"]').fill(userA)
    await rp.locator('input[autocomplete="nickname"]').fill('W11测试甲')
    await rp.locator('input[autocomplete="new-password"]').fill('W11pass123')
    await rp.locator('form input:not([autocomplete])').last().fill(` ${REG_INVITE.toLowerCase()} `)
    await shot(rp, 'd18-register-form.jpg')
    await rp.locator('button[type="submit"]').click()
    await rp.waitForURL((u) => u.pathname === '/', { timeout: 20000 })
    await sleep(1800)
    const famA0 = await apiInPage(rp, '/api/family')
    const famAName = famA0.body?.data?.name
    const codeA = famA0.body?.data?.inviteCode
    const famAId = famA0.body?.data?.id

    // 7b. 通过 Node 侧 API 注册另一个独立家庭主 B（仅用于提供目标家庭邀请码，不动陈家/主账号）
    const rb = await fetch(`${BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: userB, displayName: 'W11测试乙', password: 'W11pass123', invitationCode: REG_INVITE })
    }).then((r) => r.json())
    const tokenB = rb.token
    const famBResp = await fetch(`${BASE}/api/family`, { headers: { Authorization: `Bearer ${tokenB}` } }).then((r) => r.json())
    const codeB = famBResp.data.inviteCode
    const famBId = famBResp.data.id
    const famBName = famBResp.data.name

    // 7c. A 在 /about 通过真实 UI 输入 B 的家庭邀请码加入（会触发确认弹窗与页面 reload）
    await rp.goto(`${BASE}/about`, { waitUntil: 'domcontentloaded' })
    await rp.locator('.join-field input').waitFor({ state: 'visible', timeout: 15000 })
    await rp.locator('.join-field input').fill(codeB.toLowerCase())
    await rp.locator('.join-btn').click()
    await rp.locator('.van-dialog:visible').waitFor({ state: 'visible', timeout: 8000 })
    await shot(rp, 'd19-family-join-confirm.jpg')
    await rp.locator('.van-dialog:visible').getByRole('button', { name: /确认加入/ }).click()
    await rp.waitForFunction(async (expectedName) => {
      const t = localStorage.getItem('familyvault_auth_token')
      const r = await fetch('/api/family', { headers: { Authorization: `Bearer ${t}` } })
      const j = await r.json()
      return j.data && j.data.name === expectedName
    }, famBName, { timeout: 25000 })
    await rp.waitForLoadState('domcontentloaded')
    await sleep(2000)
    const afterJoinB = await apiInPage(rp, '/api/family')
    const archives1 = await apiInPage(rp, '/api/family/archives')
    const archiveCountAfterSwitch = (archives1.body?.archives || []).length

    // 7d. 归档列表 API 正常；UI 无恢复归档入口 → 记录并测试服务端恢复接口可切回 A
    const uiRestoreArchiveButtons = await rp.getByRole('button', { name: /恢复归档|恢复家庭|切回原家庭/ }).count()
    const targetArchive = (archives1.body?.archives || []).find((a) => Number(a.fromFamilyId) === Number(famAId))
    const restoreRes = await apiInPage(rp, `/api/family/archives/${targetArchive?.id}/restore`, { method: 'POST', body: { confirmArchive: true } })
    await sleep(1500)
    const afterRestore = await apiInPage(rp, '/api/family')
    const restoredToA = Number(afterRestore.body?.data?.id) === Number(famAId) && afterRestore.body?.data?.name === famAName

    // 7e. 再用 UI 邀请码切回 B，验证已知邀请码时 UI 双向切换可用
    await rp.goto(`${BASE}/about`, { waitUntil: 'domcontentloaded' })
    await rp.locator('.join-field input').fill(codeB)
    await rp.locator('.join-btn').click()
    await rp.locator('.van-dialog:visible').getByRole('button', { name: /确认加入/ }).click()
    await rp.waitForFunction(async (bid) => {
      const t = localStorage.getItem('familyvault_auth_token')
      const r = await fetch('/api/family', { headers: { Authorization: `Bearer ${t}` } })
      const j = await r.json()
      return Number(j.data?.id) === Number(bid)
    }, famBId, { timeout: 25000 })

    // 核对主体验账号 chenxiaojue 仍在原家庭（未被测试影响）
    const mainFamilyCheck = await apiInPage(dp, '/api/family')
    await reg.ctx.close()
    return {
      ok: famAId > 0 && afterJoinB.body?.data?.id === famBId && archiveCountAfterSwitch >= 1 && uiRestoreArchiveButtons === 0 && restoreRes.status === 200 && restoredToA &&
        Number(mainFamilyCheck.body?.data?.name?.length || 0) > 0 && mainFamilyCheck.body?.data?.name === '陈家',
      userA, famAName, famBName, famAId, famBId, afterJoinBFamilyId: afterJoinB.body?.data?.id, archiveCountAfterSwitch, targetArchiveFound: Boolean(targetArchive),
      uiRestoreArchiveButtons, restoreApiStatus: restoreRes.status, restoredToA, chenXiaojueFamilyStill: mainFamilyCheck.body?.data?.name
    }
  })

  // 8. 重启前主账号数据快照 + 一键 .cmd 停启 + 冷浏览器重登完整性核对
  await runCase('F08-CMD-RESTART-PERSISTENCE', async () => {
    await dp.evaluate(() => { localStorage.setItem('yingqin_theme', 'light'); document.documentElement.dataset.theme = 'light' })
    const albumsBefore = await apiInPage(dp, '/api/albums?page=1&pageSize=100')
    const meBefore = await apiInPage(dp, '/api/auth/me')

    const stopR = spawnSync('cmd.exe', ['/c', 'stop-yingqin-v01.cmd'], { cwd: ROOT, encoding: 'utf-8', timeout: 60000 })
    await sleep(1200)
    const healthAfterStop = await fetch(`${BASE}/api/health`).then((r) => r.status).catch(() => 0)
    const startR = spawnSync('cmd.exe', ['/c', 'start-yingqin-v01.cmd --no-open'], { cwd: ROOT, encoding: 'utf-8', timeout: 90000 })
    const healthAfterStart = await fetch(`${BASE}/api/health`).then((r) => r.status).catch(() => 0)

    // 全新冷浏览器上下文重登
    const fresh = await newCtxPage()
    const fp = fresh.page
    await loginUI(fp, MAIN_USER, MAIN_PASS)
    const familyNow = await apiInPage(fp, '/api/family')
    await fp.goto(`${BASE}/yingqin/albums/${albumIds.main}`, { waitUntil: 'domcontentloaded' })
    await fp.waitForTimeout(2500)
    const restoredAlbumPhotosAfterRestart = await fp.locator('.yq-photo-wrap').count()
    await fp.goto(`${BASE}/stories`, { waitUntil: 'domcontentloaded' })
    await sleep(2000)
    const storyStillThere = (await fp.locator('.stories-list').innerText()).includes(INTERVIEWEE_NAME)
    await fp.goto(`${BASE}/capsule`, { waitUntil: 'domcontentloaded' })
    await sleep(1800)
    const capsuleStillThere = (await fp.locator('.capsule-list').innerText()).includes(CAPSULE_TITLE)
    await fp.goto(`${BASE}/heirloom`, { waitUntil: 'domcontentloaded' })
    await sleep(1800)
    const heirloomStillThere = (await fp.locator('.heirloom-list').innerText()).includes(HEIRLOOM_TITLE)
    await fp.goto(`${BASE}/map`, { waitUntil: 'domcontentloaded' })
    await sleep(2000)
    const placeStillThere = await fp.evaluate((name) => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const v = localStorage.getItem(localStorage.key(i))
        if (v && v.includes(name)) return true
      }
      return false
    }, PLACE_NAME)
    await fp.goto(`${BASE}/interview`, { waitUntil: 'domcontentloaded' })
    await sleep(1500)
    await fp.locator('[data-testid="interview-history"]').click()
    await fp.locator('.history-panel').waitFor({ state: 'visible', timeout: 10000 })
    await fp.locator('.history-card').first().click()
    await fp.locator('.session-detail').waitFor({ state: 'visible', timeout: 10000 })
    const audioAfterRestart = await fp.locator('.session-detail audio.voice-audio').count()
    await shot(fp, 'd20-after-restart-history-audio.jpg')

    // 验证完关闭新上下文后保持 3290 运行
    await fresh.ctx.close()
    const healthFinal = await fetch(`${BASE}/api/health`).then((r) => r.status).catch(() => 0)
    return {
      ok: stopR.status === 0 && healthAfterStop !== 200 && startR.status === 0 && healthAfterStart === 200 && healthFinal === 200 &&
        familyNow.body?.data?.name === '陈家' && restoredAlbumPhotosAfterRestart >= 2 && storyStillThere && capsuleStillThere && heirloomStillThere && placeStillThere && audioAfterRestart >= 1,
      stopExit: stopR.status, healthAfterStop, startExit: startR.status, healthAfterStart, healthFinal,
      familyName: familyNow.body?.data?.name, meStatusBefore: meBefore.status, albumCountBeforeRestart: albumsBefore.body?.data?.albums?.length ?? albumsBefore.body?.data?.items?.length ?? null,
      restoredAlbumPhotosAfterRestart, storyStillThere, capsuleStillThere, heirloomStillThere, placeStillThere, audioAfterRestart,
      stopTail: String(stopR.stdout || '').slice(-300), startTail: String(startR.stdout || '').slice(-300), pageErrors: fp.errors
    }
  })

  // 9. 隔离临时库：覆盖式 JSON 导入恢复 + 媒体备份/丢失恢复能力
  await runCase('F09-ISOLATED-IMPORT-AND-MEDIA-RESTORE', async () => {
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-w11-restore-'))
    const prevEnv = { ...process.env }
    Object.assign(process.env, {
      NODE_ENV: 'production',
      JWT_SECRET: 'w11-restore-jwt-secret-0123456789abcdef0123',
      MEDIA_SECRET: 'w11-restore-media-secret-0123456789abcdef0',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'w11-restore-admin-password',
      INITIAL_INVITATION_CODE: 'W11-ISO',
      DATABASE_PATH: path.join(TMP, 'database.sqlite'),
      UPLOAD_DIR: path.join(TMP, 'uploads'),
      MEDIA_BACKUP_DIR: path.join(TMP, 'media-archive')
    })
    let isoServer = null
    try {
      const appModule = await import('../server/src/app.js')
      isoServer = await appModule.startServer(0)
      const isoBase = `http://127.0.0.1:${isoServer.address().port}`
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
      const p = await ctx.newPage()
      await p.addInitScript(() => localStorage.setItem('welcomeShown', 'true'))
      await p.goto(`${isoBase}/login`, { waitUntil: 'domcontentloaded' })
      await p.locator('[role="tab"]').nth(1).click()
      await p.locator('input[autocomplete="username"]').fill('w11iso')
      await p.locator('input[autocomplete="nickname"]').fill('隔离恢复员')
      await p.locator('input[autocomplete="new-password"]').fill('iso-pass-123')
      await p.locator('form input:not([autocomplete])').last().fill('w11-iso')
      await p.locator('button[type="submit"]').click()
      await p.waitForURL((u) => u.pathname === '/', { timeout: 20000 })

      // 上传一张照片并导出 JSON 基线
      await p.goto(`${isoBase}/yingqin/albums`, { waitUntil: 'domcontentloaded' })
      await p.locator('.yq-page__actions button.yq-btn--primary').click()
      await p.locator('.yq-create input').nth(0).fill('隔离恢复相册')
      await p.locator('.yq-create button[type="submit"]').click()
      await sleep(1000)
      await p.locator('a.yq-card', { hasText: '隔离恢复相册' }).click()
      await p.locator('.yq-upload input[type="file"]').setInputFiles(path.join(FIXTURES, 'p11.jpg'))
      await p.waitForFunction(() => document.querySelectorAll('.yq-photo-wrap').length >= 1, null, { timeout: 30000 })
      await sleep(2000)

      await p.goto(`${isoBase}/about`, { waitUntil: 'domcontentloaded' })
      await p.locator('.family-card').waitFor({ state: 'visible' })
      await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
      const dlP = p.waitForEvent('download', { timeout: 15000 })
      await p.locator('.van-cell', { hasText: '导出数据' }).click()
      const dl = await dlP
      const backupFile = path.join(TMP, 'backup.json')
      await dl.saveAs(backupFile)

      // 修改数据：新增一个传家宝「导入后应消失项」
      await p.goto(`${isoBase}/heirloom`, { waitUntil: 'domcontentloaded' })
      await p.locator('.fab').click()
      const pop = p.locator('.van-popup:visible').last()
      await pop.locator('input[name="title"]').fill('导入后应消失的改动')
      await pop.locator('textarea[name="content"]').fill('临时新增内容')
      await pop.locator('.van-field', { hasText: '类型' }).click()
      await p.locator('.van-picker:visible').last().locator('.van-picker__confirm').click()
      await pop.locator('button[type="submit"]').click()
      await sleep(1800)
      const beforeImportHasAdded = (await p.locator('.heirloom-list').innerText()).includes('导入后应消失的改动')

      // 导入刚导出的备份 JSON 覆盖恢复
      await p.goto(`${isoBase}/about`, { waitUntil: 'domcontentloaded' })
      await p.locator('input[type="file"][accept=".json"]').setInputFiles(backupFile)
      await p.locator('.van-dialog:visible').waitFor({ state: 'visible', timeout: 8000 })
      await p.locator('.van-dialog:visible').getByRole('button', { name: /确认/ }).click()
      await p.waitForFunction(() => document.body.innerText.includes('数据恢复完成'), null, { timeout: 25000 })
      await p.reload({ waitUntil: 'domcontentloaded' })
      await sleep(1500)
      await p.goto(`${isoBase}/heirloom`, { waitUntil: 'domcontentloaded' })
      await sleep(1800)
      const afterImportText = await p.locator('.heirloom-list').innerText()
      const importRestored = !afterImportText.includes('导入后应消失的改动')

      // 媒体备份 + 模拟源文件丢失 + 恢复（不覆盖不同内容文件由服务端保障，本次验证缺失恢复）
      const uploadFiles = fs.readdirSync(path.join(TMP, 'uploads')).filter((f) => !f.startsWith('.'))
      const targetName = uploadFiles[0]
      const targetPath = path.join(TMP, 'uploads', targetName)
      const shaBefore = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex')
      const token = await p.evaluate(() => localStorage.getItem('familyvault_auth_token'))
      const h = { Authorization: `Bearer ${token}` }
      const backupRes = await fetch(`${isoBase}/api/upload/backup`, { method: 'POST', headers: h }).then((r) => r.json())
      const movedPath = targetPath + '.simulated-missing'
      fs.renameSync(targetPath, movedPath)
      const restoreRes = await fetch(`${isoBase}/api/upload/restore`, { method: 'POST', headers: h }).then((r) => r.json())
      const restoredExists = fs.existsSync(targetPath)
      const shaAfter = restoredExists ? crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex') : null
      if (fs.existsSync(movedPath)) fs.rmSync(movedPath)

      await ctx.close()
      await new Promise((r) => isoServer.close(r))
      isoServer = null
      return {
        ok: beforeImportHasAdded && importRestored && backupRes.success === true && restoreRes.success === true && restoredExists && shaAfter === shaBefore,
        backupApp: JSON.parse(fs.readFileSync(backupFile, 'utf-8')).app, beforeImportHasAdded, importRestored,
        mediaBackupSuccess: backupRes.success, mediaRestoreSuccess: restoreRes.success, mediaShaMatch: shaAfter === shaBefore
      }
    } finally {
      if (isoServer) await new Promise((r) => isoServer.close(r))
      for (const k of Object.keys(process.env)) if (!(k in prevEnv)) delete process.env[k]
      for (const [k, v] of Object.entries(prevEnv)) process.env[k] = v
      fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
    }
  })

  // 确保 3290 仍处于浅色中文可体验状态且健康运行
  try {
    const healthFinal = await fetch(`${BASE}/api/health`).then((r) => r.status).catch(() => 0)
    console.log('final 3290 health =', healthFinal)
  } catch { /* ignore */ }

  if (browser) await browser.close()
  const report = {
    stage: 'W11-FULL-FUNCTIONAL',
    base: BASE,
    timestamp: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.pass).length,
    results
  }
  fs.writeFileSync(path.join(RESULT_DIR, 'w11-full-functional.json'), JSON.stringify(report, null, 2))
  console.log(`SUMMARY ${report.pass}/${report.total}`)
  process.exit(report.pass === report.total ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(2) })
