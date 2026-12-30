// M09-A.2 第二部分：PR #17（f88d830）首页视觉与交互验收（WorkBuddy 只读测试脚本，不改 Muse 任何源码）
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

const BASE = process.env.PR17_BASE || 'http://127.0.0.1:3197'
const MUSE_URL = process.env.MUSE_ORIG_URL || 'http://localhost:5280/ying-qin-kinvelin-uishe-ji.html'
const OUT = process.env.PR17_OUT || 'C:/Users/16560/WorkBuddy/2026-12-26-16-02-12/pr17-evidence'
const SHOTS = path.join(OUT, 'screens')
const MUSED = path.join(OUT, 'muse')
const CMP = path.join(OUT, 'compare')
for (const d of [OUT, SHOTS, MUSED, CMP]) fs.mkdirSync(d, { recursive: true })
const BROWSER = process.env.E2E_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const LOGIN = { user: 'chenxiaojue', pass: 'Kinvelin2026' }

const report = { startedAt: new Date().toISOString(), pr17Sha: process.env.PR17_SHA || 'f88d830300ec2192bceaac5a172246fc536214ab', base: BASE, museUrl: MUSE_URL, results: [], summary: {} }
const save = () => fs.writeFileSync(path.join(OUT, 'pr17-visual-results.json'), JSON.stringify(report, null, 2))
function record(id, name, ok, detail = {}, notes = '') {
  report.results.push({ id, name, ok: !!ok, notes, detail })
  save()
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${notes ? ' — ' + notes : ''}`)
  if (!ok) console.log('   detail:', JSON.stringify(detail).slice(0, 900))
}
async function runCase(id, name, fn) {
  try { const r = await fn(); record(id, name, r.ok, r.detail || {}, r.notes || '') }
  catch (e) { record(id, name, false, { error: String(e?.stack || e).slice(0, 1500) }, '脚本异常') }
}
const pngSize = (file) => { const b = fs.readFileSync(file); return [b.readUInt32BE(16), b.readUInt32BE(20)] }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function inspectLayout(page) {
  return page.evaluate(() => {
    const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0 }
    const box = (sel) => { const el = document.querySelector(sel); if (!el || !vis(el)) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 } }
    const imgs = [...document.querySelectorAll('.muse-home img')].filter(vis)
    const loadedImgs = imgs.filter((i) => i.complete && i.naturalWidth > 0)
    const recentEls = [...document.querySelectorAll('.photo-row .ph')]
    const navLinks = [...document.querySelectorAll('.yq-side .yq-nav__link, .yq-tabbar .yq-tab')].map((a) => ({ text: (a.innerText || '').trim().replace(/\s+/g, ' '), href: a.getAttribute('href') })).filter((x) => x.href)
    return {
      title: document.querySelector('.home-greet__title')?.innerText?.trim() || '',
      subtitle: document.querySelector('.greet p')?.innerText?.trim() || '',
      sloganVisible: vis(document.querySelector('.slogan-en')),
      coverBox: box('.cover'),
      coverTitle: document.querySelector('.cover figcaption b')?.innerText?.trim() || '',
      coverCtaText: document.querySelector('.cover .edit')?.innerText?.trim() || '',
      coverCtaHref: document.querySelector('.cover .edit')?.getAttribute('href') || '',
      recentDomCount: recentEls.length,
      recentVisibleCount: recentEls.filter(vis).length,
      albumCardCount: document.querySelectorAll('.album-row .album').length,
      albumNames: [...document.querySelectorAll('.album-row .album b')].map((b) => b.innerText.trim()),
      albumMeta: [...document.querySelectorAll('.album-row .album')].map((a) => (a.innerText || '').trim().split('\n').join(' / ')),
      mFuncCount: [...document.querySelectorAll('.m-func a')].filter(vis).length,
      mFuncTexts: [...document.querySelectorAll('.m-func a')].filter(vis).map((a) => a.innerText.trim().replace(/\n/g, ' / ')),
      todayText: document.querySelector('.block-today')?.innerText?.trim().replace(/\s+/g, ' ') || '',
      anniTexts: [...document.querySelectorAll('.block-anni .anni')].map((a) => a.innerText.trim().replace(/\s+/g, ' ')),
      memberItems: document.querySelectorAll('.block-members .members li').length,
      aiCardSoon: document.querySelector('.ai-card .soon')?.innerText?.trim() || '',
      aiCardDisabled: document.querySelector('.ai-card')?.getAttribute('aria-disabled') || null,
      tabbarVisible: vis(document.querySelector('.yq-tabbar')),
      searchCapsuleVisible: vis(document.querySelector('.yq-topbar .yq-search')),
      searchIconVisible: vis(document.querySelector('.yq-topbar .yq-search-icon')),
      theme: document.querySelector('.yq-shell')?.getAttribute('data-theme') || '',
      langStored: localStorage.getItem('yingqin_lang') || '',
      imgsTotal: imgs.length,
      imgsLoaded: loadedImgs.length,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      navLinks
    }
  })
}

async function loginAndHome(page) {
  await page.goto(BASE + '/login', { waitUntil: 'networkidle' })
  if (new URL(page.url()).pathname !== '/login') {
    const startBtn = page.locator('button:has-text("开始使用"), a:has-text("开始使用")').first()
    if (await startBtn.count()) {
      await startBtn.click()
      await page.waitForURL((u) => u.pathname === '/login', { timeout: 10000 })
    }
  }
  await page.evaluate(() => { localStorage.setItem('yingqin_lang', 'zh-CN'); localStorage.setItem('yingqin_theme', 'light') })
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('input[name="username"]').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.fill('input[name="username"]', LOGIN.user)
  await page.fill('input[name="password"]', LOGIN.pass)
  await page.locator('button[type="submit"]').first().click()
  await page.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 20000 })
  await goHome(page)
}
async function goHome(page) {
  if (!page.url().startsWith(BASE + '/') || new URL(page.url()).pathname !== '/') await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  else await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.muse-home .cover').first().waitFor({ state: 'visible', timeout: 20000 })
  await page.waitForFunction(() => { const i = document.querySelector('.cover img'); return i && i.complete && i.naturalWidth > 0 }, null, { timeout: 20000 })
  await sleep(1200) // 等待封面回退分页与相册封面异步落地
}

const browser = await chromium.launch({
  headless: true, executablePath: BROWSER,
  args: ['--autoplay-policy=no-user-gesture-required']
})

try {
  // ---------- A. Muse 原稿 1:1 导出 ----------
  const museCtx = await browser.newContext({ viewport: { width: 1920, height: 2400 }, locale: 'zh-CN', deviceScaleFactor: 1 })
  const mp = await museCtx.newPage()
  await mp.goto(MUSE_URL, { waitUntil: 'load', timeout: 60000 })
  await sleep(1500)
  const museBoards = {}
  for (const [key, vid, w, h] of [['dhome', 'view-dhome', 1440, 1024], ['mhome', 'view-mhome', 390, 844]]) {
    await mp.evaluate(([v, width, height]) => {
      document.querySelectorAll('.view').forEach((s) => s.classList.toggle('on', s.id === 'view-' + v))
      const view = document.getElementById('view-' + v)
      const s = view.querySelector('.scaler')
      s.style.width = width + 'px'; s.style.height = height + 'px'; s.style.transform = 'none'
      const c = view.querySelector('.canvas')
      c.style.transform = 'none'; c.style.width = width + 'px'; c.style.height = height + 'px'
      window.scrollTo(0, 0)
    }, [key, w, h])
    await sleep(600)
    const file = path.join(MUSED, `muse-${key}-${w}x${h}.png`)
    const clip = await mp.evaluate(([vid, width, height]) => {
      const c = document.querySelector('#' + vid + ' .canvas')
      const r = c.getBoundingClientRect()
      return { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), width: width, height: height }
    }, [vid, w, h])
    await mp.screenshot({ path: file, clip, fullPage: true })
    const size = pngSize(file)
    const info = await mp.evaluate((id) => {
      const c = document.querySelector('#' + id + ' .canvas')
      const t = (c.innerText || '').split('\n').map((x) => x.trim()).filter(Boolean)
      return { textLines: t.slice(0, 70), sloganVisible: (() => { const s = c.querySelector('.slogan-en'); if (!s) return null; const r = s.getBoundingClientRect(); return getComputedStyle(s).display !== 'none' && r.height > 0 })() }
    }, vid)
    museBoards[key] = { file, width: size[0], height: size[1], exact: size[0] === w && size[1] === h, ...info }
  }
  record('MUSE-BOARDS', 'Muse 原稿 view-dhome / view-mhome 严格 1:1 导出', museBoards.dhome.exact && museBoards.mhome.exact,
    { dhome: { w: museBoards.dhome.width, h: museBoards.dhome.height, sloganVisible: museBoards.dhome.sloganVisible }, mhome: { w: museBoards.mhome.width, h: museBoards.mhome.height } },
    `桌面 ${museBoards.dhome.width}x${museBoards.dhome.height}，手机 ${museBoards.mhome.width}x${museBoards.mhome.height}`)
  await museCtx.close()

  // ---------- B. 电脑端 1440×1024 ----------
  const dCtx = await browser.newContext({ viewport: { width: 1440, height: 1024 }, locale: 'zh-CN', deviceScaleFactor: 1 })
  const dp = await dCtx.newPage()
  const dErrors = []
  dp.on('pageerror', (e) => dErrors.push(String(e.message || e)))
  await loginAndHome(dp)

  await runCase('VIS-D-MAIN', '电脑端 1440×1024 中文浅色首页截图与几何/素材核对', async () => {
    const m = await inspectLayout(dp)
    const shot = path.join(SHOTS, 'desktop-home-zh-light-1440x1024.png')
    await dp.screenshot({ path: shot })
    const full = path.join(SHOTS, 'desktop-home-zh-light-fullpage.png')
    await dp.screenshot({ path: full, fullPage: true })
    const size = pngSize(shot)
    const ok = size[0] === 1440 && size[1] === 1024 && !m.horizontalOverflow && m.coverBox && Math.abs(m.coverBox.h - 304) <= 1 && m.sloganVisible && m.recentVisibleCount === 4 && m.albumCardCount === 4 && m.imgsLoaded === m.imgsTotal && m.imgsTotal > 0 && dErrors.length === 0
    return { ok, detail: { metrics: m, shotSize: size, shot, full, pageErrors: dErrors } }
  })

  await runCase('FN-SEARCH-D', '电脑端顶栏搜索胶囊真实点击进 /search 并输入搜索', async () => {
    await goHome(dp)
    await dp.locator('.yq-topbar .yq-search').click()
    await dp.waitForURL((u) => u.pathname === '/search', { timeout: 10000 })
    await sleep(800)
    const input = dp.locator('input[type="search"], input[type="text"]').first()
    await input.waitFor({ state: 'visible', timeout: 8000 })
    let apiStatus = null
    dp.on('response', (r) => { if (r.url().includes('/api/') && r.url().toLowerCase().includes('search')) apiStatus = r.status() })
    await input.fill('团圆')
    await input.press('Enter').catch(() => {})
    await sleep(1500)
    const shot = path.join(SHOTS, 'desktop-search-results.png')
    await dp.screenshot({ path: shot })
    const val = await input.inputValue()
    const bodyText = (await dp.locator('body').innerText()).slice(0, 1500)
    return { ok: new URL(dp.url()).pathname === '/search' && val === '团圆' && dErrors.length === 0, detail: { url: dp.url(), inputValue: val, searchApiStatus: apiStatus, bodyExcerpt: bodyText.slice(0, 500), shot } }
  })

  await runCase('FN-ALBUM-D', '电脑端相册入口（侧栏相册、封面打开相册、共享相册卡）真实点击', async () => {
    await goHome(dp)
    await dp.locator('.yq-side a.yq-nav__link[href="/yingqin/albums"]').first().click()
    await dp.waitForURL((u) => u.pathname === '/yingqin/albums', { timeout: 10000 })
    await sleep(1200)
    const s1 = path.join(SHOTS, 'desktop-albums-list.png')
    await dp.screenshot({ path: s1 })
    const listOk = new URL(dp.url()).pathname === '/yingqin/albums'

    await goHome(dp)
    const coverHref = await dp.locator('.cover .edit').getAttribute('href')
    await dp.locator('.cover .edit').click()
    await dp.waitForURL((u) => u.pathname === coverHref, { timeout: 10000 })
    await sleep(1000)
    const s2 = path.join(SHOTS, 'desktop-cover-open-album.png')
    await dp.screenshot({ path: s2 })

    await goHome(dp)
    const firstCardHref = await dp.locator('.album-row .album').first().getAttribute('href')
    await dp.locator('.album-row .album').first().click()
    await dp.waitForURL((u) => u.pathname === firstCardHref, { timeout: 10000 })
    await sleep(1000)
    const s3 = path.join(SHOTS, 'desktop-album-card-open.png')
    await dp.screenshot({ path: s3 })
    return { ok: listOk && coverHref.startsWith('/yingqin/albums/') && firstCardHref.startsWith('/yingqin/albums/') && dErrors.length === 0,
      detail: { listUrlOk: listOk, coverHref, coverUrlAfterClick: s2 && true, cardHref: firstCardHref, finalUrl: dp.url(), shots: [s1, s2, s3] } }
  })

  await runCase('FN-AI-D', '电脑端侧栏 AI 采访入口点击进 /interview（区分首页规划 AI 卡）', async () => {
    await goHome(dp)
    const aiCardBefore = await dp.locator('.ai-card').evaluate((el) => ({ ariaDisabled: el.getAttribute('aria-disabled'), text: el.innerText.replace(/\s+/g, ' ') }))
    await dp.locator('.yq-side a.yq-nav__link[href="/interview"]').first().click()
    await dp.waitForURL((u) => u.pathname === '/interview', { timeout: 10000 })
    await sleep(1500)
    const shot = path.join(SHOTS, 'desktop-interview-entry.png')
    await dp.screenshot({ path: shot })
    const hasLoginForm = await dp.locator('input[type="password"]').count() > 0 && new URL(dp.url()).pathname.includes('login')
    return { ok: new URL(dp.url()).pathname === '/interview' && !hasLoginForm && dErrors.length === 0, detail: { url: dp.url(), homeAiCard: aiCardBefore, shot } }
  })

  await runCase('FN-DARK-D', '电脑端顶栏深色模式切换、刷新持久化与恢复浅色', async () => {
    await goHome(dp)
    const themeBtn = dp.locator('.yq-topbar button.yq-icon-btn').first()
    await themeBtn.click()
    await sleep(500)
    const afterDark = await inspectLayout(dp)
    const shotDark = path.join(SHOTS, 'desktop-home-dark-1440x1024.png')
    await dp.screenshot({ path: shotDark })
    await dp.reload({ waitUntil: 'networkidle' })
    await sleep(1000)
    const afterReload = await dp.locator('.yq-shell').getAttribute('data-theme')
    await themeBtn.click() // 回到浅色
    await sleep(400)
    const backLight = await dp.locator('.yq-shell').getAttribute('data-theme')
    const ok = afterDark.theme === 'dark' && afterReload === 'dark' && backLight === 'light' && !afterDark.horizontalOverflow
    return { ok, detail: { afterClickTheme: afterDark.theme, afterReloadTheme: afterReload, backTo: backLight, darkOverflow: afterDark.horizontalOverflow, shotDark } }
  })

  await runCase('FN-EN-D', '电脑端英文语言与长文本溢出检查（含临时 DOM 超长文本压力测试）', async () => {
    await goHome(dp)
    await dp.evaluate(() => localStorage.setItem('yingqin_lang', 'en-US'))
    await dp.reload({ waitUntil: 'networkidle' })
    await dp.locator('.muse-home .cover').waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1500)
    const m = await inspectLayout(dp)
    const shot = path.join(SHOTS, 'desktop-home-en-1440x1024.png')
    await dp.screenshot({ path: shot })
    await dp.screenshot({ path: path.join(SHOTS, 'desktop-home-en-fullpage.png'), fullPage: true })
    // DOM 临时压力测试（不写入任何产品数据，仅检查布局弹性）
    await dp.evaluate(() => {
      const b = document.querySelector('.album-row .album b')
      if (b) b.textContent = 'Grandparents Anniversary Reunion Celebration Across Generations Extraordinary Long Album Title 2026'
      const h = document.querySelector('.home-greet__title')
      if (h) h.textContent = 'Good evening, XiaoJue — A wonderfully long international family greeting line'
    })
    await sleep(300)
    const stressOverflow = await dp.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
    const stressShot = path.join(SHOTS, 'desktop-home-en-longstress-1440x1024.png')
    await dp.screenshot({ path: stressShot })
    await dp.evaluate(() => localStorage.setItem('yingqin_lang', 'zh-CN'))
    const ok = m.langStored === 'en-US' && !m.horizontalOverflow && !stressOverflow && m.imgsLoaded === m.imgsTotal
    return { ok, detail: { enTitle: m.title, navSample: m.navLinks.slice(0, 4), enOverflow: m.horizontalOverflow, imgsLoaded: `${m.imgsLoaded}/${m.imgsTotal}`, stressOverflow, shots: [shot, stressShot] } }
  })

  // ---------- C. 手机端 390×844 ----------
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 1 })
  const mp2 = await mCtx.newPage()
  const mErrors = []
  mp2.on('pageerror', (e) => mErrors.push(String(e.message || e)))
  await loginAndHome(mp2)

  await runCase('VIS-M-MAIN', '手机端 390×844 中文浅色首页截图与几何/素材核对', async () => {
    const m = await inspectLayout(mp2)
    const shot = path.join(SHOTS, 'mobile-home-zh-light-390x844.png')
    await mp2.screenshot({ path: shot })
    const full = path.join(SHOTS, 'mobile-home-zh-light-fullpage.png')
    await mp2.screenshot({ path: full, fullPage: true })
    const size = pngSize(shot)
    const ok = size[0] === 390 && size[1] === 844 && !m.horizontalOverflow && m.coverBox && Math.abs(m.coverBox.h - 238) <= 1 && m.mFuncCount === 3 && m.tabbarVisible && !m.searchCapsuleVisible && m.searchIconVisible && m.imgsLoaded === m.imgsTotal && m.imgsTotal > 0 && mErrors.length === 0
    return { ok, detail: { metrics: m, shotSize: size, shot, full, pageErrors: mErrors } }
  })

  await runCase('FN-SEARCH-M', '手机端顶栏搜索图标真实 tap 进 /search 并输入搜索', async () => {
    await goHome(mp2)
    await mp2.locator('.yq-topbar .yq-search-icon').tap()
    await mp2.waitForURL((u) => u.pathname === '/search', { timeout: 10000 })
    await sleep(800)
    const input = mp2.locator('input[type="search"], input[type="text"]').first()
    await input.waitFor({ state: 'visible', timeout: 8000 })
    await input.fill('团圆')
    await sleep(1200)
    const shot = path.join(SHOTS, 'mobile-search-results.png')
    await mp2.screenshot({ path: shot })
    const val = await input.inputValue()
    return { ok: new URL(mp2.url()).pathname === '/search' && val === '团圆' && mErrors.length === 0, detail: { url: mp2.url(), inputValue: val, shot } }
  })

  await runCase('FN-ALBUM-M', '手机端相册入口（首页共享相册卡 tap 与三快捷首卡 tap）', async () => {
    await goHome(mp2)
    const card = mp2.locator('.album-row .album').first()
    await card.scrollIntoViewIfNeeded()
    const href = await card.getAttribute('href')
    await card.tap()
    await mp2.waitForURL((u) => u.pathname === href, { timeout: 10000 })
    await sleep(1000)
    const s1 = path.join(SHOTS, 'mobile-album-card-open.png')
    await mp2.screenshot({ path: s1 })

    await goHome(mp2)
    const q1 = mp2.locator('.m-func a[href="/yingqin/albums"]').first()
    await q1.tap()
    await mp2.waitForURL((u) => u.pathname === '/yingqin/albums', { timeout: 10000 })
    await sleep(1000)
    const s2 = path.join(SHOTS, 'mobile-quick-albums.png')
    await mp2.screenshot({ path: s2 })
    return { ok: !!href && new URL(mp2.url()).pathname === '/yingqin/albums' && mErrors.length === 0, detail: { cardHref: href, finalUrl: mp2.url(), shots: [s1, s2] } }
  })

  await runCase('FN-AI-M', '手机端底部 tab「采访」真实 tap 进 /interview', async () => {
    await goHome(mp2)
    await mp2.locator('.yq-tabbar .yq-tab[href="/interview"]').tap()
    await mp2.waitForURL((u) => u.pathname === '/interview', { timeout: 10000 })
    await sleep(1500)
    const shot = path.join(SHOTS, 'mobile-interview-entry.png')
    await mp2.screenshot({ path: shot })
    return { ok: new URL(mp2.url()).pathname === '/interview' && mErrors.length === 0, detail: { url: mp2.url(), shot } }
  })

  await runCase('FN-DARK-M', '手机端顶栏深色模式切换与无横向溢出验证', async () => {
    await goHome(mp2)
    const themeBtn = mp2.locator('.yq-topbar button.yq-icon-btn').first()
    await themeBtn.tap()
    await sleep(500)
    const afterDark = await inspectLayout(mp2)
    const shotDark = path.join(SHOTS, 'mobile-home-dark-390x844.png')
    await mp2.screenshot({ path: shotDark })
    await themeBtn.tap()
    await sleep(400)
    const backLight = await mp2.locator('.yq-shell').getAttribute('data-theme')
    return { ok: afterDark.theme === 'dark' && !afterDark.horizontalOverflow && backLight === 'light', detail: { darkTheme: afterDark.theme, darkOverflow: afterDark.horizontalOverflow, backTo: backLight, shotDark } }
  })

  await runCase('FN-EN-M', '手机端英文语言与长文本无横向溢出检查', async () => {
    await goHome(mp2)
    await mp2.evaluate(() => localStorage.setItem('yingqin_lang', 'en-US'))
    await mp2.reload({ waitUntil: 'networkidle' })
    await mp2.locator('.muse-home .cover').waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1500)
    const m = await inspectLayout(mp2)
    const shot = path.join(SHOTS, 'mobile-home-en-390x844.png')
    await mp2.screenshot({ path: shot })
    await mp2.screenshot({ path: path.join(SHOTS, 'mobile-home-en-fullpage.png'), fullPage: true })
    await mp2.evaluate(() => localStorage.setItem('yingqin_lang', 'zh-CN'))
    return { ok: m.langStored === 'en-US' && !m.horizontalOverflow, detail: { enTitle: m.title, mFuncTexts: m.mFuncTexts, enOverflow: m.horizontalOverflow, shot } }
  })

  // ---------- D. 退出登录验证（优先实测 Muse 交付的真实 UI 退出按钮 + 底层吊销） ----------
  async function uiLogoutFlow(page, tag) {
    await goHome(page)
    const tokenBefore = await page.evaluate(() => localStorage.getItem('familyvault_auth_token'))
    const btn = page.locator('[data-testid="yq-logout"]:visible').first()
    await btn.click()
    await page.waitForURL((u) => u.pathname === '/login' || u.pathname === '/welcome', { timeout: 15000 })
    await sleep(1000)
    const landedPath = new URL(page.url()).pathname
    const shot = path.join(SHOTS, `${tag}-ui-after-logout.png`)
    await page.screenshot({ path: shot })
    const meStatus = tokenBefore ? await page.evaluate(async (t) => (await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}`, 'X-Auth-Token': t } })).status, tokenBefore) : null
    const localTokenCleared = await page.evaluate(() => !localStorage.getItem('familyvault_auth_token'))
    await loginAndHome(page)
    return { landedPath, meStatusWithOldToken: meStatus, localTokenCleared, reloginUrl: page.url(), shot }
  }

  await runCase('UI-LOGOUT-ENTRY', 'Muse 新版外壳双端退出登录按钮可见性检查（data-testid="yq-logout"）', async () => {
    await goHome(dp)
    const dBtns = await dp.locator('[data-testid="yq-logout"]:visible').count()
    const dUser = await dp.locator('[data-testid="yq-current-user"]:visible').evaluateAll((els) => els.map((e) => ({ text: (e.innerText || '').trim(), aria: e.getAttribute('aria-label') })))
    await dp.goto(BASE + '/about', { waitUntil: 'networkidle' })
    await sleep(800)
    const aboutBtns = await dp.locator('[data-testid="yq-logout"]:visible').count()
    const aboutShot = path.join(SHOTS, 'desktop-about-page.png')
    await dp.screenshot({ path: aboutShot })

    await goHome(mp2)
    const mBtns = await mp2.locator('[data-testid="yq-logout"]:visible').count()
    const mUser = await mp2.locator('[data-testid="yq-current-user"]:visible').evaluateAll((els) => els.map((e) => ({ text: (e.innerText || '').trim(), aria: e.getAttribute('aria-label') })))
    const mShot = path.join(SHOTS, 'mobile-home-with-logout.png')
    await mp2.screenshot({ path: mShot })

    const uiEntryFound = dBtns > 0 && mBtns > 0
    return { ok: uiEntryFound, notes: uiEntryFound ? `双端均发现可见退出按钮（桌面=${dBtns}，手机顶栏=${mBtns}，/about=${aboutBtns}）` : `退出按钮缺失：桌面=${dBtns}、手机=${mBtns}`,
      detail: { uiEntryFound, desktopVisible: dBtns, mobileVisible: mBtns, aboutVisible: aboutBtns, dUser, mUser, aboutShot, mobileShot: mShot } }
  })

  await runCase('FN-LOGOUT', '退出登录实测：真实 UI 点击退出→/login、旧 token 401、本地清理与重登录（电脑+手机双端）', async () => {
    const uiReady = await dp.locator('[data-testid="yq-logout"]:visible').count().catch(() => 0)
    await goHome(dp)
    let d, m, mode
    if (await dp.locator('[data-testid="yq-logout"]:visible').count() > 0) {
      mode = 'ui-click'
      d = await uiLogoutFlow(dp, 'desktop')
      m = await uiLogoutFlow(mp2, 'mobile')
    } else {
      mode = 'api-fallback'
      const apiCheck = await dp.evaluate(async () => {
        const token = localStorage.getItem('familyvault_auth_token')
        const headers = { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
        const before = (await fetch('/api/auth/me', { headers })).status
        const lo = (await fetch('/api/auth/logout', { method: 'POST', headers })).status
        const after = (await fetch('/api/auth/me', { headers })).status
        return { before, lo, after }
      })
      await loginAndHome(dp)
      return { ok: apiCheck.lo === 200 && apiCheck.after === 401, notes: '未找到 UI 按钮，回退接口吊销测试', detail: { mode, apiCheck } }
    }
    const dOk = d.landedPath === '/login' && d.meStatusWithOldToken === 401 && d.localTokenCleared && !new URL(d.reloginUrl).pathname.includes('/login')
    const mOk = m.landedPath === '/login' && m.meStatusWithOldToken === 401 && m.localTokenCleared && !new URL(m.reloginUrl).pathname.includes('/login')
    return { ok: dOk && mOk, notes: `UI 真实点击退出：桌面 landed=${d.landedPath}, oldTokenMe=${d.meStatusWithOldToken}, relogin=${d.reloginUrl}; 手机 landed=${m.landedPath}, oldTokenMe=${m.meStatusWithOldToken}, relogin=${m.reloginUrl}`,
      detail: { mode, desktop: d, mobile: m } }
  })
  await mCtx.close()
  await dCtx.close()

  // ---------- E. 并排对照图（原稿 vs 实际运行，精确 1:1） ----------
  const mkData = (f) => 'data:image/png;base64,' + fs.readFileSync(f).toString('base64')
  const cmpPage = await (await browser.newContext({ deviceScaleFactor: 1 })).newPage()
  const dShot = report.results.find((r) => r.id === 'VIS-D-MAIN')?.detail?.shot || path.join(SHOTS, 'desktop-home-zh-light-1440x1024.png')
  const mShot = report.results.find((r) => r.id === 'VIS-M-MAIN')?.detail?.shot || path.join(SHOTS, 'mobile-home-zh-light-390x844.png')
  const dDark = path.join(SHOTS, 'desktop-home-dark-1440x1024.png')
  async function composeDesktop(leftImg, rightImg, leftTitle, rightTitle, outName) {
    await cmpPage.setViewportSize({ width: 1440 * 2 + 64, height: 1024 + 96 })
    await cmpPage.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box}body{margin:0;background:#f3f1ee;font-family:"Microsoft YaHei",sans-serif}
      .row{display:flex;gap:32px;padding:20px 20px 24px}
      .col{width:1440px;flex:none}.h{font-size:20px;font-weight:700;color:#2b2326;padding:0 0 10px}
      .sub{font-size:14px;font-weight:400;color:#6b5e63;margin-left:12px}
      img{display:block;width:1440px;height:1024px;border:1px solid #d8d2ce;background:#fff}
    </style></head><body><div class="row">
      <div class="col"><div class="h">${leftTitle}<span class="sub">1440×1024 · 中文</span></div><img src="${leftImg}"></div>
      <div class="col"><div class="h">${rightTitle}<span class="sub">1440×1024 · 同素材数据</span></div><img src="${rightImg}"></div>
    </div></body></html>`)
    const p = path.join(CMP, outName)
    await cmpPage.screenshot({ path: p })
    return p
  }
  const cmpDesktop = await composeDesktop(mkData(museBoards.dhome.file), mkData(dShot), 'Muse 原稿 view-dhome（基准·已通过）', 'PR #17 实际运行 ${report.pr17Sha.slice(0, 7)}（中文浅色）', 'compare-desktop-home-muse-vs-runtime.png')
  const cmpDark = await composeDesktop(mkData(dShot), mkData(dDark), 'PR #17 电脑端浅色首页', 'PR #17 电脑端深色首页（切换后实测）', 'compare-desktop-home-light-vs-dark.png')

  await cmpPage.setViewportSize({ width: 390 * 2 + 48, height: 844 + 96 })
  await cmpPage.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{margin:0;background:#f3f1ee;font-family:"Microsoft YaHei",sans-serif}
    .row{display:flex;gap:16px;padding:16px}.col{width:390px;flex:none}
    .h{font-size:14px;font-weight:700;color:#2b2326;padding:0 0 8px}
    img{display:block;width:390px;height:844px;border:1px solid #d8d2ce;background:#fff}
  </style></head><body><div class="row">
    <div class="col"><div class="h">Muse 原稿 view-mhome（390×844）</div><img src="${mkData(museBoards.mhome.file)}"></div>
    <div class="col"><div class="h">PR #17 实际运行 ${report.pr17Sha.slice(0, 7)}（390×844）</div><img src="${mkData(mShot)}"></div>
  </div></body></html>`)
  const cmpMobile = path.join(CMP, 'compare-mobile-home-muse-vs-runtime.png')
  await cmpPage.screenshot({ path: cmpMobile })

  report.museBoards = museBoards
  report.composites = [cmpDesktop, cmpMobile, cmpDark]
} finally {
  await browser.close()
  report.finishedAt = new Date().toISOString()
  report.summary = { total: report.results.length, pass: report.results.filter((r) => r.ok).length, fail: report.results.filter((r) => !r.ok).length }
  save()
  console.log('SUMMARY', JSON.stringify(report.summary))
  process.exitCode = report.summary.fail > 0 ? 1 : 0
}
