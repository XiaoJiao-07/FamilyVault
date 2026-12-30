#!/usr/bin/env node
/**
 * M09-B 首页视觉验收脚本（电脑 1440×1024 + 手机 390×844）。
 * 前置：隔离体验环境已启动（node scripts/v01-experience.mjs，默认 http://127.0.0.1:5274）
 * 运行：M09B_USER=<体验账号> M09B_PASS=<密码> node scripts/m09b-home-acceptance.mjs
 * 环境：M09B_BASE 覆盖地址；M09B_CHROME 指定 Chromium 可执行文件。
 * 产物：m09b-evidence/*.png + result.json。浏览器不可用以退出码 2 记录原因，不伪造截图。
 * 对照基准：原始 HTML view-dhome(1440×1024) / view-mhome(390×844)，同素材同数据量同语言。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASE = process.env.M09B_BASE || 'http://127.0.0.1:5274'
const OUT = path.join(ROOT, 'm09b-evidence')
fs.mkdirSync(OUT, { recursive: true })
const results = []
const record = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: String(detail) }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' · ' + detail : ''}`) }
const finish = (code) => { fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ base: BASE, at: new Date().toISOString(), results }, null, 2)); process.exit(code) }

let chromium
try { ({ chromium } = await import('playwright')) } catch (e) { record('playwright 可用', false, e.message); finish(2) }
let browser
try {
  browser = await chromium.launch(process.env.M09B_CHROME ? { executablePath: process.env.M09B_CHROME } : {})
} catch (e) { record('Chromium 启动', false, e.message.split('\n')[0]); finish(2) }

async function login(page) {
  await page.goto(BASE + '/login', { waitUntil: 'networkidle' })
  if (!process.env.M09B_USER) return false
  await page.fill('input[type="text"], input[name="username"]', process.env.M09B_USER).catch(() => {})
  await page.fill('input[type="password"]', process.env.M09B_PASS || '')
  await page.click('button[type="submit"], button:has-text("登录"), button:has-text("Sign in")')
  await page.waitForLoadState('networkidle')
  return !page.url().includes('/login')
}

const cases = [
  { name: 'desktop-home-1440x1024', width: 1440, height: 1024, checks: [
    ['右栏存在', '.rail'], ['封面存在', '.cover'], ['最近上传行', '.photo-row'],
    ['共享相册行', '.album-row'], ['宣传语', '.slogan-en']] },
  { name: 'mobile-home-390x844', width: 390, height: 844, isMobile: true, hasTouch: true, checks: [
    ['封面存在', '.cover'], ['三快捷', '.m-func'], ['最近上传行', '.photo-row']] }
]
for (const c of cases) {
  const ctx = await browser.newContext({ viewport: { width: c.width, height: c.height }, isMobile: !!c.isMobile, hasTouch: !!c.hasTouch })
  const page = await ctx.newPage()
  try {
    record(`${c.name} 登录`, await login(page), process.env.M09B_USER ? '' : '未提供 M09B_USER/PASS')
    await page.goto(BASE + '/', { waitUntil: 'networkidle' })
    for (const [label, sel] of c.checks) {
      record(`${c.name} ${label}`, await page.locator(sel).first().isVisible().catch(() => false), sel)
    }
    const coverH = await page.locator('.cover').first().evaluate((el) => el.getBoundingClientRect().height).catch(() => 0)
    record(`${c.name} 封面高度`, Math.abs(coverH - (c.width > 1023 ? 304 : 238)) <= 1, `${coverH}px`)
    record(`${c.name} 无横向溢出`,
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))
    await page.screenshot({ path: path.join(OUT, c.name + '.png') })
    record(`${c.name} 截图`, true)
  } catch (e) {
    record(c.name, false, e.message.split('\n')[0])
  } finally { await ctx.close() }
}
await browser.close()
finish(results.every((r) => r.ok) ? 0 : 1)
