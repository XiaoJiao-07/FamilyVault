#!/usr/bin/env node
/**
 * M07 浏览器验收（保留脚本）：对隔离体验环境做桌面/手机视口冒烟。
 * 前置：先 node scripts/v01-experience.mjs 起隔离环境并注册/登录测试账号，
 * 再以已登录 storageState 运行：
 *   M07_BASE_URL=http://127.0.0.1:5274 M07_STORAGE_STATE=<state.json> node scripts/m07-browser-acceptance.mjs
 * 浏览器不可用时明确报错退出（不假装通过），待 WorkBuddy/真机环境补验。
 */
import fs from 'node:fs'

const base = process.env.M07_BASE_URL || 'http://127.0.0.1:5274'
const statePath = process.env.M07_STORAGE_STATE || ''

let chromium
try {
  ;({ chromium } = await import('playwright'))
} catch {
  console.error('[m07-acceptance] playwright 未安装，浏览器验收未执行（未验证）')
  process.exit(2)
}
let browser
try {
  browser = await chromium.launch()
} catch (e) {
  console.error(`[m07-acceptance] 浏览器启动失败，验收未执行（未验证）: ${e.message}`)
  process.exit(2)
}
const failures = []
async function check(name, viewport, assertions) {
  const ctx = await browser.newContext({
    viewport,
    ...(statePath && fs.existsSync(statePath) ? { storageState: statePath } : {})
  })
  const page = await ctx.newPage()
  await page.goto(`${base}/`, { waitUntil: 'networkidle' })
  for (const [label, selector] of assertions) {
    const visible = await page.locator(selector).first().isVisible().catch(() => false)
    console.log(`[m07-acceptance] ${name} ${label}: ${visible ? 'OK' : 'FAIL'}`)
    if (!visible) failures.push(`${name}:${label}`)
  }
  await ctx.close()
}
await check('desktop', { width: 1440, height: 900 }, [
  ['侧边栏', '.yq-side'], ['顶栏', '.yq-topbar'], ['新首页', '.muse-home, .yq-home']
])
await check('mobile', { width: 390, height: 844 }, [
  ['手机底栏', '.yq-tabbar'], ['新首页', '.muse-home, .yq-home']
])
await browser.close()
if (failures.length) { console.error(`[m07-acceptance] 失败: ${failures.join(', ')}`); process.exit(1) }
console.log('[m07-acceptance] 全部通过')
