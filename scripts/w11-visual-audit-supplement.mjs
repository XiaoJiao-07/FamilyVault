/**
 * W11 视觉验收补跑：补齐首轮未抓到的含照片相册弹窗、真实 /login 画板、
 * 手机录音区净距实测、网格几何诊断、Logo SVG 检测、滚动到底后底栏避让，
 * 以及 Muse 原稿 HTML 基准画板（通过原稿自身 DOM 按钮切换视图与主题）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const BASE = process.env.W11_BASE || 'http://127.0.0.1:3290'
const ORIGIN_HTML = process.env.W11_MUSE_HTML || 'C:/Users/16560/Desktop/muse/ying-qin-kinvelin-uishe-ji.html'
const SHOT_ROOT = path.join(ROOT, 'w11-evidence', 'screenshots')
const OUT_JSON = path.join(ROOT, 'w11-evidence', 'results', 'w11-visual-audit.json')
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'muse-home')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const report = JSON.parse(fs.readFileSync(OUT_JSON, 'utf8'))
report.errors = []
report.specialChecks.deleteCancelledDialogGone = undefined

async function shot(page, sub, name) {
  const abs = path.join(SHOT_ROOT, sub, `${name}.jpg`)
  await page.screenshot({ path: abs, type: 'jpeg', quality: 85 })
  return `${sub}/${name}.jpg`
}

async function login(page) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  const wb = page.getByRole('button', { name: /开始使用/ })
  if (await wb.count() > 0 && await wb.first().isVisible().catch(() => false)) await wb.first().click()
  await page.locator('input[autocomplete="username"]').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('input[autocomplete="username"]').first().fill('chenxiaojue')
  await page.locator('input[type="password"]').first().fill('Kinvelin2026')
  await page.locator('button[type="submit"]').first().click()
  await page.waitForURL((u) => u.pathname === '/', { timeout: 20000 })
  await page.locator('.yq-shell').waitFor({ state: 'visible', timeout: 15000 })
  await sleep(1200)
}

async function gotoSettled(page, p, wait = 1400) {
  await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {})
  await sleep(wait)
}

/** 复用主脚本 DOM 审计函数（从文件中提取，保持检测口径一致） */
const mainSrc = fs.readFileSync(path.join(__dirname, 'w11-visual-audit.mjs'), 'utf8')
const fnStart = mainSrc.indexOf('function auditInDom(')
const fnEnd = mainSrc.indexOf('async function login(page)')
const auditInDom = eval('(' + mainSrc.slice(fnStart, fnEnd) + ')')

async function findPopulatedAlbum(page) {
  await gotoSettled(page, '/yingqin/albums', 1500)
  const hrefs = await page.locator('a.yq-card[href*="/yingqin/albums/"]').evaluateAll((els) => [...new Set(els.map((a) => a.getAttribute('href')))])
  for (const href of hrefs.slice(0, 12)) {
    await gotoSettled(page, href, 1300)
    const count = await page.locator('.yq-photo-wrap').count()
    if (count > 0) {
      // 手机端顺便采集相册网格几何（用于诊断卡片超宽/裁切）
      return href
    }
  }
  return null
}

async function supplementDevice(browser, kind, viewport, extraOpts = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, ...extraOpts })
  const page = await ctx.newPage()
  await page.addInitScript(() => {
    localStorage.setItem('welcomeShown', 'true')
    localStorage.setItem('yingqin_theme', 'light')
    localStorage.setItem('yingqin_lang', 'zh-CN')
  })
  await login(page)
  const pre = kind === 'mobile' ? 'm' : 'd'
  const albumHref = await findPopulatedAlbum(page)
  report.specialChecks[`${kind}PopulatedAlbumHref`] = albumHref

  if (kind === 'mobile' && albumHref) {
    await gotoSettled(page, albumHref, 1400)
    report.specialChecks.mobileAlbumDetailGrid = await page.evaluate(() => {
      const g = document.querySelector('.yq-grid')
      if (!g) return null
      const r = g.getBoundingClientRect()
      return { className: g.className, rectW: Math.round(r.width), templateCols: getComputedStyle(g).gridTemplateColumns, gap: getComputedStyle(g).gap, parentClass: g.parentElement?.className, parentW: Math.round(g.parentElement.getBoundingClientRect().width) }
    })
  }

  // 手机相册列表网格几何诊断（首屏即出现超宽卡片）
  if (kind === 'mobile') {
    await gotoSettled(page, '/yingqin/albums', 1400)
    report.specialChecks.mobileAlbumsListGrid = await page.evaluate(() => {
      const g = document.querySelector('.yq-grid--albums')
      if (!g) return null
      const chain = []
      let el = g
      while (el && chain.length < 6) {
        const r = el.getBoundingClientRect()
        chain.push({ cls: String(el.className).slice(0, 50), w: Math.round(r.width), minW: getComputedStyle(el).minWidth, overflowX: getComputedStyle(el).overflowX })
        el = el.parentElement
      }
      return { gridW: Math.round(g.getBoundingClientRect().width), cols: getComputedStyle(g).gridTemplateColumns, chain }
    })
  }

  // 照片预览 / 信息面板 / 多选工具条 / 删除确认（只取消，不删）
  const addModal = async (key, label) => {
    const metrics = await page.evaluate(auditInDom, {})
    const file = await shot(page, 'modals', `${pre}-${key}`)
    report.modals.push({ device: kind, key, label, screenshot: file, url: page.url().replace(BASE, ''), metrics })
    console.log(`[supp modal ${kind}] ${key}`)
  }
  try {
    await gotoSettled(page, albumHref, 1500)
    await page.locator('.yq-photo-wrap button.yq-photo').first().click()
    await page.locator('.yq-viewer').waitFor({ state: 'visible', timeout: 10000 })
    await sleep(1000)
    await addModal('photo-viewer', '照片预览查看器')
    await page.locator('.yq-viewer__btn').first().click()
    await page.locator('.yq-viewer__info').waitFor({ state: 'visible', timeout: 5000 })
    await sleep(400)
    await addModal('photo-viewer-info', '照片预览+信息面板')
  } catch (e) { report.errors.push(`${kind} photo-viewer: ${e.message}`) }

  try {
    await gotoSettled(page, albumHref, 1500)
    const cb = page.locator('.yq-photo-wrap input[type="checkbox"]').first()
    await cb.waitFor({ state: 'attached', timeout: 10000 })
    await cb.check({ force: true })
    await page.locator('.yq-batch button.yq-btn--danger').waitFor({ state: 'visible', timeout: 5000 })
    await addModal('batch-toolbar', '照片勾选批量操作工具条')
    await page.locator('.yq-batch button.yq-btn--danger').click()
    await page.locator('.yq-modal-backdrop [role="dialog"]').waitFor({ state: 'visible', timeout: 5000 })
    await sleep(300)
    await addModal('delete-photo-confirm', '删除照片确认弹窗（随后取消）')
    await page.locator('.yq-modal__foot button.yq-btn--secondary').click()
    await sleep(400)
    report.specialChecks[`${kind}DeleteCancelledDialogGone`] = (await page.locator('.yq-modal-backdrop').count()) === 0
  } catch (e) { report.errors.push(`${kind} delete-confirm: ${e.message}`) }

  // Logo SVG rect 检测（BrandMark variant=app 渲染 SVG <rect fill="#682337">，variant=light 不渲染 rect）
  const logoCheck = await page.evaluate(() => {
    const info = (sel) => {
      const svg = document.querySelector(sel)
      if (!svg) return null
      const r = svg.getBoundingClientRect()
      const rect = svg.querySelector('rect')
      return { width: Math.round(r.width), height: Math.round(r.height), hasSquareRect: Boolean(rect), rectFill: rect?.getAttribute('fill') || null, rectRx: rect?.getAttribute('rx') || null }
    }
    return { sidebar: info('.yq-side svg.brand-mark, aside svg.brand-mark'), mobileTop: info('.yq-topbar__brand svg.brand-mark') }
  })
  report.specialChecks[`${kind}BrandLogoSvg`] = logoCheck

  // 滚动到底后检查底栏是否遮挡最后一排交互按钮 + 关键页面底部截图
  const bottomCheckPaths = kind === 'mobile'
    ? ['/', '/yingqin/albums', '/about', '/graph', '/map', '/capsule', '/archive', '/stories', '/interview', '/yingqin/settings', '/yingqin/memory', '/yingqin/me', '/heirloom']
    : []
  report[`${kind}BottomClearance`] = []
  for (const p of bottomCheckPaths) {
    try {
      await gotoSettled(page, p, 1300)
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      await sleep(600)
      const info = await page.evaluate(() => {
        const tab = document.querySelector('.yq-tabbar')?.getBoundingClientRect()
        const els = [...document.querySelectorAll('button, a[href]')].filter((b) => {
          const r = b.getBoundingClientRect()
          const st = getComputedStyle(b)
          return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 20 && r.height > 12 && !b.closest('.yq-tabbar') && !b.closest('.yq-side') && r.bottom > 0 && r.top < window.innerHeight
        }).map((b) => {
          const r = b.getBoundingClientRect()
          const cx = Math.max(1, Math.min(window.innerWidth - 1, (r.left + r.right) / 2))
          const cy = Math.max(1, Math.min(window.innerHeight - 1, (r.top + r.bottom) / 2))
          const hit = document.elementFromPoint(cx, cy)
          return {
            cls: String(b.className).slice(0, 45), text: (b.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 22),
            bottom: Math.round(r.bottom), gapToTabbar: tab ? Math.round(tab.top - r.bottom) : null,
            hitSelf: Boolean(hit && (hit === b || b.contains(hit)))
          }
        })
        // 只列底边接近或伸入底栏（gap<8px）的按钮
        const near = tab ? els.filter((e) => e.gapToTabbar < 8 && e.bottom > tab.top - 20) : []
        const docMaxScroll = document.documentElement.scrollHeight - window.innerHeight
        return { scrolledToY: Math.round(window.scrollY), maxScrollY: Math.round(docMaxScroll), nearOrOverlappingButtons: near, sampleCount: els.length }
      })
      const shotFile = await shot(page, 'mobile', `${p === '/' ? 'home' : p.replace(/^\//, '').replace(/\//g, '-')}-bottom`)
      report.mobileBottomClearance.push({ path: p, screenshot: shotFile, ...info })
    } catch (e) { report.errors.push(`mobile bottom ${p}: ${e.message}`) }
  }

  // 手机采访录音按钮区域实测（未录音态 + 录音中停止按钮态）
  if (kind === 'mobile') {
    try {
      await gotoSettled(page, '/interview', 1800)
      const measureRec = () => page.evaluate(() => {
        const tab = document.querySelector('.yq-tabbar')?.getBoundingClientRect()
        const btn = document.querySelector('.record-btn') || [...document.querySelectorAll('button')].find((b) => /停止录音/.test(b.innerText || ''))
        if (!btn) return null
        btn.scrollIntoView({ block: 'end', behavior: 'instant' })
        const r = btn.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        const hit = document.elementFromPoint(cx, cy)
        return { text: btn.innerText.trim().replace(/\s+/g, ' '), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], tabbarTop: tab ? Math.round(tab.top) : null, clearancePx: tab ? Math.round(tab.top - r.bottom) : null, hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))) }
      })
      await sleep(300)
      report.specialChecks.mobileInterviewRecordIdle = await page.evaluate(measureRec)
      // 再滚动到页面最底模拟完整滚动手势
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      await sleep(300)
      report.specialChecks.mobileInterviewRecordScrolledBottom = await page.evaluate(() => {
        const btn = document.querySelector('.record-btn')
        const tab = document.querySelector('.yq-tabbar')?.getBoundingClientRect()
        if (!btn) return { present: false }
        const r = btn.getBoundingClientRect()
        return { present: true, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], tabbarTop: tab ? Math.round(tab.top) : null, clearancePx: tab ? Math.round(tab.top - r.bottom) : null }
      })
      await shot(page, 'mobile', 'interview-record-scrolled-bottom')

      if (await page.locator('.record-btn').count()) {
        await page.locator('.record-btn').click()
        await sleep(1500)
        const stopInfo = await page.evaluate(() => {
          const btn = [...document.querySelectorAll('button')].find((b) => /停止录音/.test(b.innerText || ''))
          const tab = document.querySelector('.yq-tabbar')?.getBoundingClientRect()
          if (!btn) return { found: false }
          btn.scrollIntoView({ block: 'end', behavior: 'instant' })
          const r = btn.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return { found: true, text: btn.innerText.trim(), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], tabbarTop: tab ? Math.round(tab.top) : null, clearancePx: tab ? Math.round(tab.top - r.bottom) : null, hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))) }
        })
        report.specialChecks.mobileInterviewRecordingStop = stopInfo
        await shot(page, 'mobile', 'interview-recording-stop')
        // 停止录音，结束录音任务
        await page.locator('button', { hasText: '停止录音' }).first().click({ timeout: 5000 }).catch(() => {})
        await sleep(2500)
      }
    } catch (e) { report.errors.push(`mobile record check: ${e.message}`) }
  }

  await ctx.close()
}

async function captureRealLogin(browser) {
  for (const [kind, vp, extra] of [['desktop', { width: 1440, height: 1024 }, {}], ['mobile', { width: 390, height: 844 }, { isMobile: true, hasTouch: true }]]) {
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 1, ...extra })
    const page = await ctx.newPage()
    await page.addInitScript(() => localStorage.setItem('welcomeShown', 'true'))
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await sleep(1600)
    const metrics = await page.evaluate(auditInDom, {})
    const file = await shot(page, kind, 'auth-login')
    const logo = await page.evaluate(() => {
      const svgs = [...document.querySelectorAll('svg.brand-mark')].map((s) => {
        const r = s.getBoundingClientRect()
        return { w: Math.round(r.width), h: Math.round(r.height), hasSquareRect: Boolean(s.querySelector('rect')), rectFill: s.querySelector('rect')?.getAttribute('fill') || null }
      })
      return { count: svgs.length, svgs, bodyTextHead: document.body.innerText.slice(0, 80) }
    })
    const entry = { key: 'auth-login', requestedPath: '/login', finalPath: new URL(page.url()).pathname, screenshot: file, metrics, loginBrandMarkSvg: logo }
    report[kind] = report[kind].map((x) => (x.key === 'auth-login' ? entry : x))
    report.specialChecks[`${kind}LoginBrandMarkSvg`] = logo
    console.log(`[supp login ${kind}] final=${entry.finalPath} rectCount=${logo.svgs.filter((s) => s.hasSquareRect).length}`)
    await ctx.close()
  }
}

async function captureOriginal(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1560, height: 1200 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  await page.route('**/assets/*.jpg', async (route) => {
    const fname = path.basename(new URL(route.request().url()).pathname)
    const fp = path.join(FIXTURES, fname)
    if (fs.existsSync(fp)) await route.fulfill({ status: 200, contentType: 'image/jpeg', body: fs.readFileSync(fp) })
    else await route.continue()
  })
  await page.goto(`file:///${ORIGIN_HTML.replace(/\\/g, '/')}`, { waitUntil: 'load', timeout: 60000 })
  await sleep(1800)
  await page.evaluate(() => {
    const t = document.getElementById('toast')
    if (t) t.style.display = 'none'
  })

  const orig = []
  const snapView = async (v, name, theme = 'light') => {
    const group = v.startsWith('d') ? 'desk' : (v.startsWith('m') ? 'mob' : 'en')
    await page.evaluate(({ group, v, theme }) => {
      document.querySelector(`[data-group-btn="${group}"]`)?.click()
      document.querySelector(`[data-view-btn="${v}"]`)?.click()
      document.querySelector(`[data-theme-btn="${theme}"]`)?.click()
      window.scrollTo(0, 0)
      const sec = document.getElementById('view-' + v)
      if (!sec) return
      sec.style.animation = 'none'
      sec.querySelectorAll('.scaler').forEach((s) => {
        const h = +s.getAttribute('data-h')
        s.style.height = h + 'px'
        const c = s.querySelector('.canvas')
        c.style.transform = 'none'
      })
    }, { group, v, theme })
    await sleep(450)
    const canvas = page.locator(`#view-${v} .scaler .canvas`).first()
    const file = path.join(SHOT_ROOT, 'original', `${name}.jpg`)
    await canvas.screenshot({ path: file, type: 'jpeg', quality: 85 })
    const box = await canvas.boundingBox()
    orig.push({ view: v, theme, size: box ? [Math.round(box.width), Math.round(box.height)] : null, screenshot: `original/${name}.jpg` })
  }

  for (const v of ['dlogin', 'dhome', 'dalbum', 'ddetail', 'dphoto', 'dupload', 'dmembers', 'dgraph', 'dmap', 'dcapsule', 'darchive', 'dstory', 'dai', 'dsettings', 'dtrash']) {
    await snapView(v, `desk-${v}-light`, 'light')
  }
  for (const v of ['msplash', 'mlogin', 'mhome', 'malbum', 'mdetail', 'mphoto', 'mupload', 'mmemory', 'mcapsule', 'mgraph', 'mstory', 'marchive', 'mmap', 'mmembers', 'mme', 'msettings', 'melder', 'mai']) {
    await snapView(v, `mob-${v}-light`, 'light')
  }
  for (const v of ['dhome', 'dai', 'dalbum', 'dsettings']) await snapView(v, `desk-${v}-dark`, 'dark')
  for (const v of ['mhome', 'mai', 'mmemory']) await snapView(v, `mob-${v}-dark`, 'dark')
  await snapView('enhome', 'desk-enhome-light', 'light')
  await page.evaluate(() => document.querySelector('[data-theme-btn="light"]')?.click())
  report.original = orig
  console.log(`[supp original] captured=${orig.length}`)
  await ctx.close()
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
  try {
    await supplementDevice(browser, 'desktop', { width: 1440, height: 1024 })
    await supplementDevice(browser, 'mobile', { width: 390, height: 844 }, { isMobile: true, hasTouch: true })
    await captureRealLogin(browser)
    await captureOriginal(browser)
  } catch (e) {
    report.errors.push(`fatal-supp: ${String(e?.message || e)}`)
  } finally {
    await browser.close()
    fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2))
    console.log(`SUPP DONE: modals=${report.modals.length}, original=${report.original.length}, errors=${report.errors.length}`)
    if (report.errors.length) console.log(JSON.stringify(report.errors, null, 2))
  }
}

main().catch((e) => { console.error(e); process.exit(2) })
