/**
 * W11 视觉验收：Muse 原稿 HTML 基准 vs 3290 真实运行版
 * - 视口：电脑 1440×1024、手机 390×844（deviceScaleFactor=1），JPEG quality=85。
 * - 覆盖：全部主导航页面、二级收纳页面（记忆中心/年轮/传家宝/地点/回收站/搜索/我的/设置等）、
 *   关键弹窗、深色模式、英文模式、手机中央悬浮 AI、酒红方 Logo、大面积黄色旧界面、
 *   overflow-x:clip 裁切按钮、手机底栏遮挡交互按钮。
 * - 只读截图与临时打开弹窗（删除确认只截图后取消，不写入破坏性数据）；结束时恢复中文+浅色。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const BASE = process.env.W11_BASE || 'http://127.0.0.1:3290'
const USER = 'chenxiaojue'
const PASS = 'Kinvelin2026'
const ORIGIN_HTML = process.env.W11_MUSE_HTML || 'C:/Users/16560/Desktop/muse/ying-qin-kinvelin-uishe-ji.html'
const SHOT_ROOT = path.join(ROOT, 'w11-evidence', 'screenshots')
const OUT_JSON = path.join(ROOT, 'w11-evidence', 'results', 'w11-visual-audit.json')
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'muse-home')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

for (const sub of ['desktop', 'mobile', 'modals', 'dark', 'en', 'original']) {
  fs.mkdirSync(path.join(SHOT_ROOT, sub), { recursive: true })
}
fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true })

const report = {
  stage: 'W11-VISUAL-AUDIT',
  base: BASE,
  timestamp: new Date().toISOString(),
  desktop: [],
  mobile: [],
  modals: [],
  dark: [],
  en: [],
  specialChecks: {},
  original: [],
  errors: []
}

async function shot(page, sub, name, opts = {}) {
  const rel = `${sub}/${name}.jpg`
  const abs = path.join(SHOT_ROOT, sub, `${name}.jpg`)
  await page.screenshot({ path: abs, type: 'jpeg', quality: 85, ...opts })
  return rel
}

/** 页面量化检测（在浏览器上下文执行，仅读取样式与几何信息） */
function auditInDom({ checkEnChinese = false } = {}) {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const vpArea = vw * vh
  const parseRgb = (s) => {
    const m = String(s || '').match(/rgba?\(([^)]+)\)/)
    if (!m) return null
    const p = m[1].split(/[,/\s]+/).map(Number).filter((n) => !Number.isNaN(n))
    if (p.length < 3) return null
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }
  }
  const hex = ({ r, g, b }) => '#' + [r, g, b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')
  const isVisible = (el) => {
    const st = getComputedStyle(el)
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const cssPath = (el) => {
    if (!el || !el.tagName) return ''
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.')
      : ''
    return el.tagName.toLowerCase() + cls
  }

  // 1) 大面积黄色 / 米黄旧纸面背景统计
  const yellowTops = []
  const beigeTops = []
  const colorArea = new Map()
  for (const el of document.querySelectorAll('body *')) {
    if (!isVisible(el)) continue
    const st = getComputedStyle(el)
    const c = parseRgb(st.backgroundColor)
    if (!c || c.a < 0.5) continue
    const r = el.getBoundingClientRect()
    const visW = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0))
    const visH = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0))
    const area = visW * visH
    if (area < vpArea * 0.04) continue
    const hx = hex(c)
    colorArea.set(hx, Math.max(colorArea.get(hx) || 0, area / vpArea))
    // 饱和/明显黄色：黄调显著高于蓝调
    if (c.r >= 215 && c.g >= 190 && (c.r - c.b) >= 45 && (c.g - c.b) >= 25) {
      yellowTops.push({ color: hx, ratio: +(area / vpArea).toFixed(3), el: cssPath(el) })
    } else if (c.r >= 232 && (c.r - c.b) >= 15 && (c.r - c.b) < 45 && (c.r - c.g) >= 4) {
      // 暖米黄纸面色（排除暖白 #F8F8F7 与浅酒红 #F3E8EC）
      beigeTops.push({ color: hx, ratio: +(area / vpArea).toFixed(3), el: cssPath(el) })
    }
  }

  // 2) overflow-x: clip/hidden 是否裁切了按钮/链接（子按钮横向越出裁剪容器可视范围）
  const clippedButtons = []
  const overflowContainers = new Set()
  for (const el of document.querySelectorAll('body *')) {
    if (!isVisible(el)) continue
    const ox = getComputedStyle(el).overflowX
    if (ox !== 'clip' && ox !== 'hidden') continue
    overflowContainers.add(cssPath(el))
    const cr = el.getBoundingClientRect()
    for (const btn of el.querySelectorAll('button, a[href], [role="button"], input, .van-button')) {
      if (!isVisible(btn)) continue
      const br = btn.getBoundingClientRect()
      if (br.right > cr.right + 2 || br.left < cr.left - 2) {
        clippedButtons.push({
          button: cssPath(btn),
          text: (btn.innerText || btn.getAttribute('aria-label') || '').trim().slice(0, 30),
          btnRect: [Math.round(br.left), Math.round(br.right)],
          containerRect: [Math.round(cr.left), Math.round(cr.right)],
          containerOverflowX: ox,
          container: cssPath(el)
        })
      }
    }
  }

  // 3) 横向越界按钮（相对视口）
  const offscreenButtons = []
  for (const btn of document.querySelectorAll('button, a[href], [role="button"]')) {
    if (!isVisible(btn)) continue
    const r = btn.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) continue
    if (r.left < -2 || r.right > vw + 2) {
      offscreenButtons.push({
        el: cssPath(btn), text: (btn.innerText || btn.getAttribute('aria-label') || '').trim().slice(0, 30),
        rect: [Math.round(r.left), Math.round(r.right), Math.round(r.top), Math.round(r.bottom)]
      })
    }
  }

  // 4) 手机底栏遮挡检测：非底栏内的交互控件与固定底栏矩形相交
  const tabbar = document.querySelector('.yq-tabbar')
  const tabbarRect = tabbar && isVisible(tabbar) ? tabbar.getBoundingClientRect() : null
  const tabbarOverlaps = []
  let tabbarInfo = null
  if (tabbar && tabbarRect) {
    const tr = tabbar.getBoundingClientRect()
    const cs = getComputedStyle(tabbar)
    tabbarInfo = { position: cs.position, rect: [Math.round(tr.left), Math.round(tr.top), Math.round(tr.right), Math.round(tr.bottom)] }
    if (cs.position === 'fixed') {
      for (const el of document.querySelectorAll('button, a[href], [role="button"], input[type="submit"], .fab, .list-add')) {
        if (!isVisible(el) || tabbar.contains(el)) continue
        // 处于隐藏弹窗/抽屉中的元素跳过
        if (el.closest('.van-overlay, .van-popup, [role="dialog"]') && el.getBoundingClientRect().bottom <= tr.top) continue
        const r = el.getBoundingClientRect()
        const hitX = Math.min(r.right, tr.right) - Math.max(r.left, tr.left)
        const hitY = Math.min(r.bottom, tr.bottom) - Math.max(r.top, tr.top)
        if (hitX > 4 && hitY > 2) {
          const cx = Math.max(0, Math.min(vw - 1, Math.max(r.left, tr.left) + hitX / 2))
          const cy = Math.max(0, Math.min(vh - 1, Math.max(r.top, tr.top) + hitY / 2))
          const hit = document.elementFromPoint(cx, cy)
          tabbarOverlaps.push({
            el: cssPath(el),
            text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 30),
            rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
            overlapPxY: Math.round(hitY),
            hitTarget: cssPath(hit),
            hitIsSelfOrChild: Boolean(hit && (el === hit || el.contains(hit))),
            hitInsideTabbar: Boolean(hit && tabbar.contains(hit))
          })
        }
      }
    }
  }

  // 5) 手机中央悬浮 AI 按钮
  let centerAi = null
  if (tabbar) {
    const links = [...tabbar.querySelectorAll('a, button')]
    const center = links.find((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && Math.abs((r.left + r.right) / 2 - vw / 2) < vw * 0.12
    })
    if (center) {
      const r = center.getBoundingClientRect()
      const cx = (r.left + r.right) / 2
      const cy = (r.top + r.bottom) / 2
      const hit = document.elementFromPoint(cx, cy)
      centerAi = {
        tag: center.tagName.toLowerCase(), cls: center.className,
        href: center.getAttribute('href') || '',
        text: (center.innerText || center.getAttribute('aria-label') || '').trim().slice(0, 20),
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
        centerXOffset: Math.round(cx - vw / 2),
        protrudesAboveTabbarPx: tabbarRect ? Math.round(tabbarRect.top - r.top) : null,
        hitSelfOrChild: Boolean(hit && (center === hit || center.contains(hit)))
      }
    }
  }

  // 6) 酒红方 Logo 检测
  const squareLogos = []
  for (const el of document.querySelectorAll('.yq-side *, aside *, [class*="brand"] *, [class*="logo"] *')) {
    if (!isVisible(el)) continue
    const r = el.getBoundingClientRect()
    if (r.width < 18 || r.width > 72 || Math.abs(r.width - r.height) > 8) continue
    const bg = parseRgb(getComputedStyle(el).backgroundColor)
    if (bg && bg.r > 70 && bg.r < 140 && bg.g < 65 && bg.b < 95 && bg.r - bg.g > 40) {
      squareLogos.push({ el: cssPath(el), bg: hex(bg), size: [Math.round(r.width), Math.round(r.height)], radius: getComputedStyle(el).borderRadius })
    }
  }

  // 7) 英文模式下中文残留占比（可见文本节点中 CJK 字符数 / 总字母数字与汉字数）
  let cjkStats = null
  if (checkEnChinese) {
    let cjk = 0
    let latin = 0
    const samples = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const p = node.parentElement
      if (!p || !isVisible(p)) continue
      if (p.closest('.yq-side, script, style, .van-toast')) continue // 单独统计主内容区
      const t = node.nodeValue || ''
      const cCount = (t.match(/[一-龥]/g) || []).length
      const lCount = (t.match(/[A-Za-z]/g) || []).length
      cjk += cCount
      latin += lCount
      if (cCount >= 4 && samples.length < 12) samples.push(t.trim().slice(0, 40))
    }
    cjkStats = { cjkCharsInMain: cjk, latinCharsInMain: latin, cjkRatio: +(cjk / Math.max(1, cjk + latin)).toFixed(3), samples }
  }

  // 顶部缩略图（非侧边栏酒红方 logo）也检查登录页 BrandMark
  const bodyBg = getComputedStyle(document.body).backgroundColor
  const mainEl = document.querySelector('.yq-content, main, #app')
  const mainRect = mainEl ? mainEl.getBoundingClientRect() : null

  return {
    viewport: [vw, vh],
    docScrollWidth: document.documentElement.scrollWidth,
    horizontalOverflow: document.documentElement.scrollWidth > vw + 1,
    bodyBg: hex(parseRgb(bodyBg) || { r: 0, g: 0, b: 0 }),
    htmlTheme: document.documentElement.getAttribute('data-theme') || '',
    dominantSurfaces: [...colorArea.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([color, ratio]) => ({ color, maxViewportRatio: +ratio.toFixed(3) })),
    yellowSurfaces: yellowTops.slice(0, 6),
    warmBeigeSurfaces: beigeTops.slice(0, 6),
    overflowXContainers: overflowContainers.size,
    clippedButtons,
    offscreenButtons: offscreenButtons.slice(0, 10),
    tabbarInfo,
    tabbarOverlaps,
    centerAi,
    squareLogos: squareLogos.slice(0, 3),
    cjkStats,
    mainRect: mainRect ? [Math.round(mainRect.left), Math.round(mainRect.top), Math.round(mainRect.width), Math.round(mainRect.height)] : null
  }
}

async function login(page) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  const wb = page.getByRole('button', { name: /开始使用/ })
  if (await wb.count() > 0 && await wb.first().isVisible().catch(() => false)) await wb.first().click()
  await page.locator('input[autocomplete="username"]').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('input[autocomplete="username"]').first().fill(USER)
  await page.locator('input[type="password"]').first().fill(PASS)
  await page.locator('button[type="submit"]').first().click()
  await page.waitForURL((u) => u.pathname === '/', { timeout: 20000 })
  await page.locator('.yq-shell').waitFor({ state: 'visible', timeout: 15000 })
  await sleep(1500)
}

async function gotoSettled(page, urlPath, extraWait = 1300) {
  await page.goto(`${BASE}${urlPath}`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {})
  await sleep(extraWait)
}

const MAIN_PAGES = [
  { key: 'home', path: '/', name: '首页' },
  { key: 'albums', path: '/yingqin/albums', name: '家庭相册' },
  { key: 'members-about', path: '/about', name: '家庭成员/关于(一级nav成员)' },
  { key: 'graph', path: '/graph', name: '家族图谱' },
  { key: 'map', path: '/map', name: '记忆地图' },
  { key: 'capsule', path: '/capsule', name: '时光胶囊' },
  { key: 'archive', path: '/archive', name: '家庭档案' },
  { key: 'stories', path: '/stories', name: '家庭故事' },
  { key: 'interview', path: '/interview', name: 'AI采访' },
  { key: 'trash', path: '/yingqin/albums/trash', name: '回收站(侧栏底部)' },
  { key: 'settings', path: '/yingqin/settings', name: '设置中心' },
  { key: 'memory-hub', path: '/yingqin/memory', name: '记忆中心(收纳页)' },
  { key: 'me', path: '/yingqin/me', name: '我的(手机底栏)' },
  { key: 'timeline', path: '/timeline', name: '家族年轮(二级收纳)' },
  { key: 'heirloom', path: '/heirloom', name: '传家宝(二级收纳)' },
  { key: 'places', path: '/places', name: '记忆地点(二级收纳)' },
  { key: 'search', path: '/search', name: '搜索(二级入口)' }
]

async function runPageSuite(page, kind, list, targetList) {
  for (const p of list) {
    try {
      await gotoSettled(page, p.path, kind === 'mobile' ? 1400 : 1300)
      const metrics = await page.evaluate(auditInDom, {})
      const file = await shot(page, kind, p.key)
      targetList.push({ key: p.key, name: p.name, requestedPath: p.path, finalPath: new URL(page.url()).pathname, screenshot: file, metrics })
      console.log(`[${kind}] ${p.key} ok`)
    } catch (e) {
      targetList.push({ key: p.key, requestedPath: p.path, error: String(e?.message || e).slice(0, 200) })
      report.errors.push(`${kind}/${p.key}: ${String(e?.message || e).slice(0, 150)}`)
    }
  }
  // 相册详情页：取一个真实相册链接进入（优先照片多的）
  try {
    await gotoSettled(page, '/yingqin/albums')
    const href = await page.locator('a.yq-card[href*="/yingqin/albums/"]').first().getAttribute('href')
    if (href) {
      await gotoSettled(page, href, 1600)
      const metrics = await page.evaluate(auditInDom, {})
      const file = await shot(page, kind, 'album-detail')
      targetList.push({ key: 'album-detail', name: '相册详情', requestedPath: href, finalPath: new URL(page.url()).pathname, screenshot: file, metrics })
      report.specialChecks[`${kind}AlbumDetailHref`] = href
    }
  } catch (e) {
    report.errors.push(`${kind}/album-detail: ${String(e?.message || e).slice(0, 150)}`)
  }
}

async function captureModals(page, tag) {
  const pre = tag === 'mobile' ? 'm' : 'd'
  const rec = async (key, label, extra = {}) => {
    const metrics = await page.evaluate(auditInDom, {})
    const file = await shot(page, 'modals', `${pre}-${key}`)
    report.modals.push({ device: tag, key, label, screenshot: file, url: page.url().replace(BASE, ''), metrics, ...extra })
    console.log(`[modal-${tag}] ${key} ok`)
  }

  // M1 家庭切换下拉
  try {
    await gotoSettled(page, '/')
    await page.locator('[data-testid="yq-family-switch"]').first().click()
    await sleep(500)
    await rec('family-switch', '顶栏家庭切换下拉')
  } catch (e) { report.errors.push(`${tag} modal family-switch: ${e.message}`) }

  // M2 新建相册弹窗
  try {
    await gotoSettled(page, '/yingqin/albums')
    await page.locator('.yq-page__actions button.yq-btn--primary').first().click()
    await page.locator('.yq-create input').first().waitFor({ state: 'visible', timeout: 8000 })
    await sleep(400)
    await rec('album-create', '新建相册弹窗')
  } catch (e) { report.errors.push(`${tag} modal album-create: ${e.message}`) }

  // M3 照片预览 + 信息面板
  try {
    await gotoSettled(page, report.specialChecks[`${tag}AlbumDetailHref`] || '/yingqin/albums')
    const photoBtn = page.locator('.yq-photo-wrap button.yq-photo').first()
    await photoBtn.waitFor({ state: 'visible', timeout: 12000 })
    await photoBtn.click()
    await page.locator('.yq-viewer').waitFor({ state: 'visible', timeout: 8000 })
    await sleep(900)
    await rec('photo-viewer', '照片预览查看器')
    await page.locator('.yq-viewer__btn').first().click()
    await page.locator('.yq-viewer__info').waitFor({ state: 'visible', timeout: 5000 })
    await sleep(400)
    await rec('photo-viewer-info', '照片预览+信息面板')
  } catch (e) { report.errors.push(`${tag} modal photo-viewer: ${e.message}`) }

  // M4 删除确认弹窗（只截图后取消，不执行删除）
  try {
    await page.keyboard.press('Escape').catch(() => {})
    await gotoSettled(page, report.specialChecks[`${tag}AlbumDetailHref`] || '/yingqin/albums')
    const cb = page.locator('.yq-photo-wrap input[type="checkbox"]').first()
    await cb.waitFor({ state: 'attached', timeout: 10000 })
    await cb.check({ force: true })
    await page.locator('.yq-batch button.yq-btn--danger').waitFor({ state: 'visible', timeout: 5000 })
    await rec('batch-toolbar', '照片勾选批量操作工具条')
    await page.locator('.yq-batch button.yq-btn--danger').click()
    await page.locator('.yq-modal-backdrop [role="dialog"]').waitFor({ state: 'visible', timeout: 5000 })
    await sleep(300)
    await rec('delete-photo-confirm', '删除照片确认弹窗（随后取消）')
    await page.locator('.yq-modal__foot button.yq-btn--secondary').click()
    await sleep(400)
    report.specialChecks[`${tag}DeleteCancelledDialogGone`] = (await page.locator('.yq-modal-backdrop').count()) === 0
  } catch (e) { report.errors.push(`${tag} modal delete-confirm: ${e.message}`) }

  // M5 采访历史弹窗
  try {
    await gotoSettled(page, '/interview', 1800)
    await page.locator('[data-testid="interview-history"]').first().click()
    await sleep(1000)
    await rec('interview-history', 'AI采访历史记录弹窗/面板')
  } catch (e) { report.errors.push(`${tag} modal interview-history: ${e.message}`) }

  // M6 胶囊创建弹窗
  try {
    await gotoSettled(page, '/capsule')
    await page.locator('.fab').first().click()
    await page.locator('.create-form').waitFor({ state: 'visible', timeout: 8000 })
    await sleep(400)
    await rec('capsule-create', '时光胶囊创建弹窗')
  } catch (e) { report.errors.push(`${tag} modal capsule-create: ${e.message}`) }

  // M7 传家宝新增弹窗
  try {
    await gotoSettled(page, '/heirloom')
    await page.locator('.fab').first().click()
    await page.locator('.van-popup:visible input[name="title"]').waitFor({ state: 'visible', timeout: 8000 })
    await sleep(400)
    await rec('heirloom-create', '传家宝新增弹窗')
  } catch (e) { report.errors.push(`${tag} modal heirloom-create: ${e.message}`) }

  // M8 图谱新增成员弹窗
  try {
    await gotoSettled(page, '/graph')
    await page.locator('.fab').first().click()
    await page.locator('.van-popup:visible input[name="name"]').waitFor({ state: 'visible', timeout: 8000 })
    await sleep(400)
    await rec('graph-add-member', '家族图谱新增成员弹窗')
  } catch (e) { report.errors.push(`${tag} modal graph-add: ${e.message}`) }

  // M9 地图添加地点弹窗（手机端同时检验 .list-add 与底栏交互）
  try {
    await gotoSettled(page, '/map', 1800)
    if ((await page.locator('.add-popup:visible').count()) === 0) {
      await page.locator('.list-add').first().click({ timeout: 5000 })
    }
    await page.locator('.add-popup:visible').waitFor({ state: 'visible', timeout: 8000 })
    await sleep(400)
    await rec('map-add-popup', '地图添加地点弹窗')
  } catch (e) { report.errors.push(`${tag} modal map-add: ${e.message}`) }
}

async function captureDarkAndEn(page, kind) {
  const pre = kind === 'mobile' ? 'm' : 'd'
  // 通过真实设置页按钮切深色
  await gotoSettled(page, '/yingqin/settings')
  await page.locator('button.yq-settings__row.is-btn').nth(2).click()
  await sleep(600)
  const darkState = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, ls: localStorage.getItem('yingqin_theme') }))
  report.specialChecks[`${kind}DarkToggle`] = darkState
  for (const item of [
    { key: 'home', path: '/' },
    { key: 'albums', path: '/yingqin/albums' },
    { key: 'interview', path: '/interview' },
    { key: 'settings', path: '/yingqin/settings' },
    { key: 'capsule-old', path: '/capsule' }
  ]) {
    try {
      await gotoSettled(page, item.path, 1200)
      const metrics = await page.evaluate(auditInDom, {})
      const file = await shot(page, 'dark', `${pre}-${item.key}`)
      report.dark.push({ device: kind, ...item, screenshot: file, metrics })
    } catch (e) { report.errors.push(`${kind} dark ${item.key}: ${e.message}`) }
  }
  // 切回浅色
  await gotoSettled(page, '/yingqin/settings')
  await page.locator('button.yq-settings__row.is-btn').nth(2).click()
  await sleep(500)

  // 切英文（真实设置页按钮）
  await page.locator('button.yq-settings__row.is-btn').nth(1).click()
  await sleep(600)
  report.specialChecks[`${kind}LangAfterSwitch`] = await page.evaluate(() => localStorage.getItem('yingqin_lang'))
  const enTargets = [
    { key: 'home', path: '/' },
    { key: 'settings', path: '/yingqin/settings' },
    { key: 'interview', path: '/interview' },
    { key: 'albums', path: '/yingqin/albums' },
    { key: 'capsule', path: '/capsule' },
    { key: 'heirloom', path: '/heirloom' },
    { key: 'archive', path: '/archive' },
    { key: 'stories', path: '/stories' },
    { key: 'graph', path: '/graph' }
  ]
  for (const item of enTargets) {
    try {
      await gotoSettled(page, item.path, 1200)
      const metrics = await page.evaluate(auditInDom, { checkEnChinese: true })
      const file = await shot(page, 'en', `${pre}-${item.key}`)
      report.en.push({ device: kind, ...item, screenshot: file, metrics })
    } catch (e) { report.errors.push(`${kind} en ${item.key}: ${e.message}`) }
  }
  // 切回简体中文
  await gotoSettled(page, '/yingqin/settings')
  await page.locator('button.yq-settings__row.is-btn').nth(0).click()
  await sleep(500)
}

async function captureAuthPages(browser, executablePath) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  for (const p of [{ key: 'login', path: '/login' }, { key: 'welcome', path: '/welcome' }]) {
    await page.goto(`${BASE}${p.path}`, { waitUntil: 'domcontentloaded' })
    await sleep(1200)
    const metrics = await page.evaluate(auditInDom, {})
    const file = await shot(page, 'desktop', `auth-${p.key}`)
    report.desktop.push({ key: `auth-${p.key}`, requestedPath: p.path, finalPath: new URL(page.url()).pathname, screenshot: file, metrics })
  }
  await ctx.close()

  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true })
  const mp = await mctx.newPage()
  for (const p of [{ key: 'login', path: '/login' }, { key: 'welcome', path: '/welcome' }]) {
    await mp.goto(`${BASE}${p.path}`, { waitUntil: 'domcontentloaded' })
    await sleep(1200)
    const metrics = await mp.evaluate(auditInDom, {})
    const file = await shot(mp, 'mobile', `auth-${p.key}`)
    report.mobile.push({ key: `auth-${p.key}`, requestedPath: p.path, finalPath: new URL(mp.url()).pathname, screenshot: file, metrics })
  }
  // 检查登录页品牌标志：酒红方底 vs light 无底
  report.specialChecks.loginBrandMark = await mp.evaluate(() => {
    const brand = document.querySelector('.brand, [class*="brand"]')
    const svgs = [...document.querySelectorAll('svg')].slice(0, 5).map((s) => {
      const r = s.getBoundingClientRect()
      const parentBg = s.parentElement ? getComputedStyle(s.parentElement).backgroundColor : ''
      return { size: [Math.round(r.width), Math.round(r.height)], parentClass: s.parentElement?.className, parentBg }
    })
    return { brandText: brand ? brand.innerText.slice(0, 60) : '', svgs }
  })
  await mctx.close()
}

async function captureOriginalBenchmark(browser, executablePath) {
  const ctx = await browser.newContext({ viewport: { width: 1560, height: 1200 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  // 原稿 JS 把部分图片改写为 assets/pXX.jpg（本地无该目录），映射回与内嵌 base64 完全一致的 fixture 文件
  await page.route('**/assets/*.jpg', async (route) => {
    const fname = path.basename(new URL(route.request().url()).pathname)
    const fp = path.join(FIXTURES, fname)
    if (fs.existsSync(fp)) await route.fulfill({ status: 200, contentType: 'image/jpeg', body: fs.readFileSync(fp) })
    else await route.continue()
  })
  await page.goto(`file:///${ORIGIN_HTML.replace(/\\/g, '/')}`, { waitUntil: 'load', timeout: 60000 })
  await sleep(1500)
  await page.evaluate(() => {
    const t = document.getElementById('toast')
    if (t) t.style.display = 'none'
    // 隐藏顶部控制面板以免遮挡，只截画板本身
    window.scrollTo(0, 0)
  })

  const deskViews = ['dlogin', 'dhome', 'dalbum', 'ddetail', 'dphoto', 'dupload', 'dmembers', 'dgraph', 'dmap', 'dcapsule', 'darchive', 'dstory', 'dai', 'dsettings', 'dtrash']
  const mobViews = ['msplash', 'mlogin', 'mhome', 'malbum', 'mdetail', 'mphoto', 'mupload', 'mmemory', 'mcapsule', 'mgraph', 'mstory', 'marchive', 'mmap', 'mmembers', 'mme', 'msettings', 'melder', 'mai']
  const snapView = async (v, sub, name, theme = 'light') => {
    await page.evaluate(({ v, theme }) => {
      if (typeof setTheme === 'function') setTheme(theme)
      setView(v, false)
      window.scrollTo(0, 0)
      const sec = document.getElementById('view-' + v)
      if (!sec) return
      sec.style.animation = 'none'
      sec.querySelectorAll('.scaler').forEach((s) => {
        const w = +s.getAttribute('data-w'), h = +s.getAttribute('data-h')
        s.style.height = h + 'px'
        const c = s.querySelector('.canvas')
        c.style.transform = 'none'
        c.style.position = 'relative'
      })
    }, { v, theme })
    await sleep(500)
    const canvas = page.locator(`#view-${v} .scaler .canvas`).first()
    const file = path.join(SHOT_ROOT, sub, `${name}.jpg`)
    await canvas.screenshot({ path: file, type: 'jpeg', quality: 85 })
    const box = await canvas.boundingBox()
    report.original.push({ view: v, theme, group: sub, size: box ? [Math.round(box.width), Math.round(box.height)] : null, screenshot: `original/${name}.jpg` })
    console.log(`[original] ${v} ${theme} -> ${box ? Math.round(box.width) + 'x' + Math.round(box.height) : '?'}`)
  }

  for (const v of deskViews) await snapView(v, 'original', `desk-${v}-light`, 'light')
  for (const v of mobViews) await snapView(v, 'original', `mob-${v}-light`, 'light')
  for (const v of ['dhome', 'dai', 'dalbum', 'dsettings']) await snapView(v, 'original', `desk-${v}-dark`, 'dark')
  for (const v of ['mhome', 'mai', 'mmemory']) await snapView(v, 'original', `mob-${v}-dark`, 'dark')
  await snapView('enhome', 'original', 'desk-enhome-light', 'light')
  await page.evaluate(() => { if (typeof setTheme === 'function') setTheme('light') })
  await ctx.close()
}

async function main() {
  const t0 = Date.now()
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined)
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  })
  try {
    // 1. 桌面 1440×1024 浅色中文
    const dctx = await browser.newContext({ viewport: { width: 1440, height: 1024 }, deviceScaleFactor: 1, acceptDownloads: true })
    const dp = await dctx.newPage()
    await dp.addInitScript(() => {
      localStorage.setItem('welcomeShown', 'true')
      if (!sessionStorage.getItem('w11_init_pref')) {
        localStorage.setItem('yingqin_theme', 'light')
        localStorage.setItem('yingqin_lang', 'zh-CN')
        sessionStorage.setItem('w11_init_pref', '1')
      }
    })
    await login(dp)
    await runPageSuite(dp, 'desktop', MAIN_PAGES, report.desktop)
    await captureModals(dp, 'desktop')
    await captureDarkAndEn(dp, 'desktop')

    // 手机中央悬浮 AI 点击实测（桌面 context 不需要，放手机 context）
    await dctx.close()

    // 2. 手机 390×844 浅色中文
    const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true })
    const mp = await mctx.newPage()
    await mp.addInitScript(() => {
      localStorage.setItem('welcomeShown', 'true')
      if (!sessionStorage.getItem('w11_init_pref')) {
        localStorage.setItem('yingqin_theme', 'light')
        localStorage.setItem('yingqin_lang', 'zh-CN')
        sessionStorage.setItem('w11_init_pref', '1')
      }
    })
    await login(mp)
    await runPageSuite(mp, 'mobile', MAIN_PAGES, report.mobile)

    // 中央悬浮 AI 实测：滚动/初始状态截图已由 mobile 套件覆盖，检查点击跳转采访页
    try {
      await gotoSettled(mp, '/')
      const cai = report.mobile.find((x) => x.key === 'home')?.metrics?.centerAi
      report.specialChecks.mobileCenterAiHome = cai
      // 通过几何中心真实点击（若底栏中央凸起可点则进入 /interview）
      const r = cai?.rect
      if (r) {
        await mp.mouse.click((r[0] + r[2]) / 2, (r[1] + r[3]) / 2)
        await sleep(1200)
        report.specialChecks.mobileCenterAiClickPath = new URL(mp.url()).pathname
      }
    } catch (e) { report.errors.push(`mobile centerAi click: ${e.message}`) }

    // 手机采访录音区与底栏净距（滚动到底后测）
    try {
      await gotoSettled(mp, '/interview', 1800)
      report.specialChecks.mobileInterviewRecordClearance = await mp.evaluate(() => {
        const tab = document.querySelector('.yq-tabbar')?.getBoundingClientRect()
        const candidates = [...document.querySelectorAll('button')].filter((b) => {
          const t = b.innerText || ''
          const r = b.getBoundingClientRect()
          return r.width > 30 && r.bottom > 200 && /录音|停止|按住|录制|开始/.test(t)
        }).map((b) => {
          const r = b.getBoundingClientRect()
          return { text: b.innerText.trim().slice(0, 20), bottom: Math.round(r.bottom), top: Math.round(r.top), gapToTabbar: tab ? Math.round(tab.top - r.bottom) : null }
        })
        return { tabbarTop: tab ? Math.round(tab.top) : null, candidates }
      })
    } catch (e) { report.errors.push(`mobile interview clearance: ${e.message}`) }

    await captureModals(mp, 'mobile')
    await captureDarkAndEn(mp, 'mobile')
    await mctx.close()

    // 3. 未登录独立页面（登录、欢迎）
    await captureAuthPages(browser, executablePath)

    // 4. Muse 原稿 HTML 基准画板
    if (fs.existsSync(ORIGIN_HTML)) await captureOriginalBenchmark(browser, executablePath)
    else report.errors.push(`Original HTML not found: ${ORIGIN_HTML}`)
  } catch (e) {
    report.errors.push(`fatal: ${String(e?.stack || e)}`)
  } finally {
    await browser.close()
    report.durationMs = Date.now() - t0
    fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2))
    console.log(`DONE visual audit: desktop=${report.desktop.length}, mobile=${report.mobile.length}, modals=${report.modals.length}, dark=${report.dark.length}, en=${report.en.length}, original=${report.original.length}, errors=${report.errors.length}, duration=${Math.round((Date.now() - t0) / 1000)}s`)
  }
}

main().catch((e) => { console.error(e); process.exit(2) })
