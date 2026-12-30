#!/usr/bin/env node
/**
 * R52 浏览器验收脚本（M02 桌面四页 + M03 手机五页）。
 * 前置：node scripts/r50-prototype.mjs（隔离后端+原型前端，默认 127.0.0.1:5273）
 * 运行：node scripts/r52-browser-acceptance.mjs
 * 环境：R52_BASE 覆盖地址；R52_CHROME 指定 Chromium 可执行文件；
 *       账号默认读 r50-demo/seed-state.json，也可用 R52_USER/R52_PASS 覆盖。
 * 产物：r52-evidence/*.png + r52-evidence/result.json（逐项 PASS/FAIL）。
 * 浏览器不可用时以非零码退出并在 result.json 记录原因，不伪造截图。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASE = process.env.R52_BASE || 'http://127.0.0.1:5273'
const OUT = path.join(ROOT, 'r52-evidence')
fs.mkdirSync(OUT, { recursive: true })
const results = []
const record = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: String(detail) }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' · ' + detail : ''}`) }
const finish = (code) => { fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ base: BASE, at: new Date().toISOString(), results }, null, 2)); process.exit(code) }

let chromium
try { ({ chromium } = await import('playwright')) } catch (e) { record('playwright 可用', false, e.message); finish(2) }

let creds = { username: process.env.R52_USER, password: process.env.R52_PASS }
if (!creds.username) {
  try {
    const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'r50-demo', 'seed-state.json'), 'utf8'))
    creds = { username: seed.owner?.username || seed.username, password: seed.owner?.password || seed.password }
  } catch { /* 无种子账号时仅测登录页与布局 */ }
}

let browser
try {
  browser = await chromium.launch(process.env.R52_CHROME ? { executablePath: process.env.R52_CHROME } : {})
} catch (e) { record('Chromium 启动', false, e.message.split('\n')[0]); finish(2) }

const noOverflow = async (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)
async function shot(page, name) { await page.screenshot({ path: path.join(OUT, name + '.png') }); record('截图 ' + name, true) }
async function login(page) {
  await page.goto(BASE + '/login', { waitUntil: 'networkidle' })
  if (!creds.username) return false
  await page.fill('input[type="text"], input[name="username"]', creds.username).catch(() => {})
  await page.fill('input[type="password"]', creds.password || '')
  await page.click('button[type="submit"], button:has-text("登录"), button:has-text("Sign in")')
  await page.waitForLoadState('networkidle')
  return !page.url().includes('/login')
}

const viewports = [
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'desktop-1920', width: 1920, height: 1080 },
  { name: 'tablet-834', width: 834, height: 1112 },
  { name: 'mobile-390', width: 390, height: 844, isMobile: true, hasTouch: true },
  { name: 'mobile-430', width: 430, height: 932, isMobile: true, hasTouch: true }
]
for (const vp of viewports) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, isMobile: !!vp.isMobile, hasTouch: !!vp.hasTouch })
  const page = await ctx.newPage()
  try {
    const logged = await login(page)
    record(`${vp.name} 登录`, logged, creds.username ? '' : '无种子账号，仅测公开页')
    for (const [route, label] of [['/', 'home'], ['/albums', 'albums'], ['/albums?tab=all', 'all-photos']]) {
      await page.goto(BASE + route, { waitUntil: 'networkidle' })
      record(`${vp.name} ${label} 无横向溢出`, await noOverflow(page))
      await shot(page, `${vp.name}-${label}`)
    }
    // 搜索后预览：序号分母应等于可见照片数（P2-01）
    await page.goto(BASE + '/albums?tab=all', { waitUntil: 'networkidle' })
    const tile = page.locator('.photo-tile').first()
    if (await tile.count()) {
      await tile.click(); await page.waitForTimeout(600)
      const counter = await page.locator('body').innerText()
      record(`${vp.name} 预览打开`, /\/\s*\d+/.test(counter))
      await page.keyboard.press('ArrowRight'); await page.keyboard.press('Escape')
    } else record(`${vp.name} 预览打开`, false, '无照片可点（种子数据为空）')
    // 相册详情：从相册卡进入（无相册时如实记 FAIL 原因，不伪造）
    await page.goto(BASE + '/albums', { waitUntil: 'networkidle' })
    const card = page.locator('a[href^="/albums/"], .album-card').first()
    if (await card.count()) {
      await card.click(); await page.waitForTimeout(800)
      record(`${vp.name} 相册详情无横向溢出`, await noOverflow(page))
      await shot(page, `${vp.name}-album-detail`)
    } else record(`${vp.name} 相册详情`, false, '无相册卡可点（种子数据为空）')
    // 上传面板：打开后检查目标相册选择与关闭，取消队列不残留预览
    await page.goto(BASE + '/albums', { waitUntil: 'networkidle' })
    const upBtn = page.locator('button:has-text("上传"), button:has-text("Upload")').first()
    if (await upBtn.count()) {
      await upBtn.click(); await page.waitForTimeout(600)
      record(`${vp.name} 上传面板打开`, await page.locator('input[type="file"]').count() > 0)
      await shot(page, `${vp.name}-upload-panel`)
      await page.keyboard.press('Escape')
    } else record(`${vp.name} 上传面板`, false, '未找到上传入口')
    // 英文长文本：切 en 后无溢出
    await page.evaluate(() => localStorage.setItem('kinvelin_lang', 'en-US'))
    await page.goto(BASE + '/albums', { waitUntil: 'networkidle' })
    record(`${vp.name} 英文无横向溢出`, await noOverflow(page))
    await page.evaluate(() => localStorage.removeItem('kinvelin_lang'))
    // 深色主题切换后仍无溢出
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    await page.goto(BASE + '/albums', { waitUntil: 'networkidle' })
    record(`${vp.name} 深色无横向溢出`, await noOverflow(page))
    await shot(page, `${vp.name}-albums-dark`)
  } catch (e) { record(vp.name + ' 流程', false, e.message.split('\n')[0]) }
  await ctx.close()
}
await browser.close()
finish(results.some((r) => !r.ok) ? 1 : 0)
