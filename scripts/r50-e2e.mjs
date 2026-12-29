#!/usr/bin/env node
/**
 * Kinvelin R50 · 原型业务联调、安全回归与真实截图脚本
 * ---------------------------------------------------------------------------
 * 前置：先启动 `node scripts/r50-prototype.mjs`（隔离后端 + 原型前端）。
 * 运行：`node scripts/r50-e2e.mjs`
 *
 * 产物：
 *   - docs/design/screenshots/r50/*.png    桌面 10 张 / 手机 8 张 / 英文与多尺寸适配
 *   - docs/design/screenshots/r50/kinvelin-r50-mobile-flow.webm   手机端实际操作录屏
 *   - r50-evidence/r50-e2e-result.json     逐项联调与安全断言结果
 *
 * 断言覆盖：任务书「共享相册业务联调 16 项」+ 安全回归（跨家庭隔离、切换家庭后旧数据、
 * 过期签名重取、上传中切换家庭、退出登录清理、成员权限、国际化、响应式、无横向滚动）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { renderScenePng } from './r50-demo-seed.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')

const BASE = process.env.R50_BASE || 'http://127.0.0.1:5273'
const SHOT_DIR = path.join(REPO_ROOT, 'docs', 'design', 'screenshots', 'r50')
const EVIDENCE_DIR = path.join(REPO_ROOT, 'r50-evidence')
const VIDEO_DIR = path.join(EVIDENCE_DIR, 'video')
const STATE_FILE = path.join(REPO_ROOT, 'r50-demo', 'seed-state.json')

const CHROME_CANDIDATES = [
  process.env.R50_CHROME,
  'C:/Users/16560/AppData/Local/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-win64/chrome-headless-shell.exe'
].filter(Boolean)

function resolveChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

/* ------------------------------- 断言与记录 ------------------------------- */

const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail || '') })
  const mark = ok ? 'PASS' : 'FAIL'
  console.log(`[${mark}] ${name}${detail ? ` · ${detail}` : ''}`)
}

async function step(name, fn) {
  try {
    const detail = await fn()
    record(name, true, detail || '')
    return true
  } catch (error) {
    record(name, false, error?.message || String(error))
    return false
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message || '断言失败')
}

/* ------------------------------- 工具 ------------------------------- */

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))

function makePng(scene, seed, width = 1000, height = 750) {
  return renderScenePng({ width, height, scene, seed, variant: seed })
}

async function shot(page, name) {
  ensureDir(SHOT_DIR)
  const file = path.join(SHOT_DIR, name.endsWith('.png') ? name : `${name}.png`)
  await page.screenshot({ path: file, fullPage: false })
  return file
}

async function fillLogin(page, username, password) {
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.locator('button.login-submit').click()
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15000 })
  await page.waitForLoadState('networkidle')
}

async function gotoAlbums(page, tab) {
  await page.goto(`${BASE}/albums${tab ? `?tab=${tab}` : ''}`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(350)
}

async function noHorizontalOverflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
}

// 截图前等待轻量提示自然消失，避免多张截图被连续操作产生的 toast 遮挡
async function waitToastGone(page, timeout = 7000) {
  await page
    .waitForFunction(() => !document.querySelector('.toast'), null, { timeout })
    .catch(() => {})
}

/* ------------------------------- 主流程 ------------------------------- */

async function main() {
  ensureDir(SHOT_DIR)
  ensureDir(EVIDENCE_DIR)
  ensureDir(VIDEO_DIR)

  const executablePath = resolveChrome()
  const browser = await chromium.launch(executablePath ? { executablePath } : {})
  const stamp = Date.now()

  try {
    /* =====================================================================
       一、桌面端（1440×900）：登录 / 首页 / 相册列表 / 相册详情 / 预览 / 上传
       ===================================================================== */
    const desktop = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai'
    })
    const page = await desktop.newPage()

    const consoleErrors = []
    const consoleNoise = []
    // 有意注入的负向用例（失败重试 500 / 过期签名 403 / 跨家庭 404）会在控制台留下资源加载错误，
    // 这些属于预期内的网络噪声，单独计数，不计入「运行时错误」断言。
    const EXPECTED_NOISE_HOSTS = ['/api/upload', '/api/albums']
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return
      const text = msg.text()
      const statusMatch = /Failed to load resource: the server responded with a status of (\d+)/.exec(text)
      const url = msg.location?.()?.url || ''
      if (statusMatch && ['403', '404', '500'].includes(statusMatch[1]) && EXPECTED_NOISE_HOSTS.some((part) => url.includes(part))) {
        consoleNoise.push(`${statusMatch[1]} ${url}`)
        return
      }
      consoleErrors.push(text)
    })
    page.on('pageerror', (err) => consoleErrors.push(`PAGEERROR ${err.message}`))

    /* ---------- 1. 登录页截图 ---------- */
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(300)
    await step('桌面端登录页可访问并已截图', async () => {
      const title = await page.title()
      assert(title.includes('Kinvelin'), '登录页标题缺少品牌字标 Kinvelin')
      await shot(page, 'desktop-01-login')
      return title
    })

    /* ---------- 2. 登录 owner，进入首页 ---------- */
    await step('owner 登录并进入首页', async () => {
      await fillLogin(page, state.accounts.owner.username, state.accounts.owner.password)
      await page.waitForSelector('.recent-tile', { timeout: 15000 })
      await page.waitForTimeout(500)
      const greeting = await page.locator('.home-greet__title').innerText()
      assert(greeting.includes('，'), `首页问候语异常：${greeting}`)
      await shot(page, 'desktop-02-home')
      return greeting
    })

    /* ---------- 3. 家庭相册首页 ---------- */
    let ownerAlbumId = null
    await step('家庭相册首页展示共享相册并已截图', async () => {
      await gotoAlbums(page)
      await page.waitForSelector('.album-card', { timeout: 10000 })
      const count = await page.locator('.album-card').count()
      assert(count >= 4, `共享相册数量异常：${count}`)
      await shot(page, 'desktop-03-albums')
      return `${count} 个相册`
    })

    /* ---------- 业务 1：创建相册 ---------- */
    const newAlbumName = `2026 冬日散步 ${String(stamp).slice(-5)}`
    let createdAlbumUrl = ''
    await step('业务 1：创建相册（真实接口）', async () => {
      await page.locator('.page-head__actions button', { hasText: '新建相册' }).first().click()
      await page.waitForSelector('.modal')
      await page.locator('.modal input').first().fill(newAlbumName)
      await page.locator('.modal textarea').first().fill('自动化联调创建的相册：用于验证上传、封面与权限。')
      await page.locator('.modal button[type="submit"]').click()
      await page.waitForURL(/\/albums\/\d+$/, { timeout: 15000 })
      createdAlbumUrl = page.url()
      ownerAlbumId = Number(new URL(createdAlbumUrl).pathname.split('/').pop())
      await page.waitForSelector('.album-head__title')
      const heading = await page.locator('.album-head__title').innerText()
      assert(heading === newAlbumName, `相册详情标题不符：${heading}`)
      return `albumId=${ownerAlbumId}`
    })

    /* ---------- 业务 2：编辑相册 ---------- */
    let revisedAlbumName = ''
    await step('业务 2：编辑相册名称与描述', async () => {
      await page.locator('.album-head__actions button', { hasText: '编辑相册' }).click()
      await page.waitForSelector('.modal')
      const revisedName = `${newAlbumName} · 修订`
      await page.locator('.modal input').first().fill(revisedName)
      await page.locator('.modal button[type="submit"]').click()
      await page.waitForFunction(
        (expected) => document.querySelector('.album-head__title')?.textContent?.trim() === expected,
        revisedName,
        { timeout: 10000 }
      )
      revisedAlbumName = revisedName
      return revisedName
    })

    /* ---------- 业务 3：上传单张 ---------- */
    await step('业务 3：上传单张照片到相册', async () => {
      await page.locator('.album-head__actions button', { hasText: '上传照片' }).click()
      await page.waitForSelector('.upload-panel')
      await page.locator('.upload-panel input[type="file"]').setInputFiles([
        { name: '联调-单张.png', mimeType: 'image/png', buffer: makePng('sea', 501) }
      ])
      await page.waitForSelector('.queue-status.is-done', { timeout: 20000 })
      await page.locator('.upload-foot button', { hasText: '完成' }).click()
      await page.waitForSelector('.photo-cell', { timeout: 15000 })
      const count = await page.locator('.photo-cell').count()
      assert(count === 1, `单张上传后相册应有 1 张照片，实际 ${count}`)
      return '1 张'
    })

    /* ---------- 业务 4 & 5：批量上传 + 查看上传进度（截图 06） ---------- */
    await step('业务 4/5：批量上传并可见上传进度', async () => {
      let delayed = 0
      await page.route('**/api/upload/image', async (route) => {
        delayed += 1
        await new Promise((resolve) => setTimeout(resolve, 1100))
        await route.continue()
      })
      await page.locator('.album-head__actions button', { hasText: '上传照片' }).click()
      await page.waitForSelector('.upload-panel')
      await page.locator('.upload-panel input[type="file"]').setInputFiles([
        { name: '联调-批量-1.png', mimeType: 'image/png', buffer: makePng('sunset', 502) },
        { name: '联调-批量-2.png', mimeType: 'image/png', buffer: makePng('kitchen', 503) },
        { name: '联调-批量-3.png', mimeType: 'image/png', buffer: makePng('festival', 504) }
      ])
      await page.waitForSelector('.queue-status.is-uploading, .queue-status.is-queued', { timeout: 5000 })
      await page.waitForTimeout(220)
      await shot(page, 'desktop-06-upload')
      const queueCount = await page.locator('.queue-item').count()
      assert(queueCount === 3, `批量上传队列应有 3 项，实际 ${queueCount}`)
      const hasProgressUi = await page.locator('.progress, .queue-status.is-uploading, .queue-status.is-queued').count()
      assert(hasProgressUi > 0, '未看到上传进度 UI')
      await page.waitForFunction(
        () => document.querySelectorAll('.queue-status.is-done').length === 3,
        null,
        { timeout: 30000 }
      )
      await page.unroute('**/api/upload/image')
      await page.locator('.upload-foot button', { hasText: '完成' }).click()
      await page.waitForFunction(
        () => document.querySelectorAll('.photo-cell').length === 4,
        null,
        { timeout: 15000 }
      )
      return '3 个文件并行上传完成，进度条与状态可见'
    })

    /* ---------- 业务 6：部分失败重试 ---------- */
    await step('业务 6：上传失败后单项重试成功', async () => {
      let attempts = 0
      await page.route('**/api/upload/image', async (route) => {
        attempts += 1
        if (attempts === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ success: false, message: '模拟服务端临时失败' })
          })
          return
        }
        await route.continue()
      })
      await page.locator('.album-head__actions button', { hasText: '上传照片' }).click()
      await page.waitForSelector('.upload-panel')
      await page.locator('.upload-panel input[type="file"]').setInputFiles([
        { name: '联调-重试.png', mimeType: 'image/png', buffer: makePng('home', 505) }
      ])
      await page.waitForSelector('.queue-status.is-failed', { timeout: 10000 })
      await page.locator('.queue-item button', { hasText: '重试' }).first().click()
      await page.waitForSelector('.queue-status.is-done', { timeout: 20000 })
      await page.unroute('**/api/upload/image')
      await page.locator('.upload-foot button', { hasText: '完成' }).click()
      await page.waitForFunction(
        () => document.querySelectorAll('.photo-cell').length === 5,
        null,
        { timeout: 15000 }
      )
      return `首次失败已保留条目，重试后成功（请求次数 ${attempts}）`
    })

    /* ---------- 业务 7：设置封面 ---------- */
    await step('业务 7：设置相册封面', async () => {
      const firstCell = page.locator('.photo-cell').first()
      await firstCell.hover()
      await firstCell.locator('.photo-cell__cover-btn').click()
      await page.waitForSelector('.photo-cell__cover', { timeout: 8000 })
      const coverState = await page.locator('.album-cover-row__state').first().innerText()
      assert(!coverState.includes('暂无封面'), `封面未写入：${coverState}`)
      await waitToastGone(page)
      await page.waitForTimeout(300)
      await shot(page, 'desktop-04-album-detail')
      return coverState
    })

    /* ---------- 业务 8：查看照片（全屏预览） ---------- */
    await step('业务 8：全屏预览、左右切换与详情面板', async () => {
      await page.locator('.photo-cell__main').first().click()
      await page.waitForSelector('.viewer', { timeout: 8000 })
      await page.waitForFunction(() => {
        const img = document.querySelector('.viewer-img')
        return img && img.complete && img.naturalWidth > 0
      }, null, { timeout: 15000 })
      const counterBefore = await page.locator('.viewer-counter').innerText()
      await page.keyboard.press('ArrowRight')
      await page.waitForTimeout(450)
      const counterAfter = await page.locator('.viewer-counter').innerText()
      assert(counterBefore !== counterAfter, '方向键切换未生效')
      await page.locator('.viewer-top__right button').first().click()
      await page.waitForSelector('.viewer-details', { timeout: 5000 })
      const detailsText = await page.locator('.viewer-details').innerText()
      assert(detailsText.includes('文件大小') && detailsText.includes('图片尺寸'), '详情面板缺少必要字段')
      assert(!/r50-demo|uploads\\\\|[A-Za-z]:\\\\/.test(detailsText), '详情面板泄露了物理路径或内部路径')
      assert(/\d+\s*×\s*\d+/.test(detailsText), '图片尺寸未成功读取')
      await waitToastGone(page)
      await page.waitForTimeout(350)
      await shot(page, 'desktop-05-viewer')
      await page.keyboard.press('Escape')
      await page.waitForTimeout(300)
      return `${counterBefore} → ${counterAfter}，详情字段完整且无路径泄露`
    })

    /* ---------- 业务 9：多成员共同访问（成员上下文） ---------- */
    const memberContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai'
    })
    const memberPage = await memberContext.newPage()
    const memberErrors = []
    memberPage.on('pageerror', (err) => memberErrors.push(err.message))

    let memberUploadedName = '联调-成员上传.png'
    await step('业务 9：另一成员登录后共同访问并上传', async () => {
      await fillLogin(memberPage, state.accounts.member1.username, state.accounts.member1.password)
      await memberPage.goto(createdAlbumUrl, { waitUntil: 'networkidle' })
      await memberPage.waitForSelector('.photo-cell', { timeout: 15000 })
      const count = await memberPage.locator('.photo-cell').count()
      assert(count === 5, `成员视角应看到 5 张照片，实际 ${count}`)
      const editBtn = await memberPage.locator('.album-head__actions button', { hasText: '编辑相册' }).count()
      const deleteBtn = await memberPage.locator('.album-head__actions button', { hasText: '删除相册' }).count()
      assert(editBtn === 0 && deleteBtn === 0, '普通成员不应看到编辑/删除相册按钮')
      await memberPage.locator('.album-head__actions button', { hasText: '上传照片' }).click()
      await memberPage.waitForSelector('.upload-panel')
      await memberPage.locator('.upload-panel input[type="file"]').setInputFiles([
        { name: memberUploadedName, mimeType: 'image/png', buffer: makePng('portrait', 506) }
      ])
      await memberPage.waitForSelector('.queue-status.is-done', { timeout: 20000 })
      await memberPage.locator('.upload-foot button', { hasText: '完成' }).click()
      await memberPage.waitForFunction(
        () => document.querySelectorAll('.photo-cell').length === 6,
        null,
        { timeout: 15000 }
      )
      return '成员可见 5 张、无管理按钮、上传后 6 张'
    })

    /* ---------- 业务 10：移除照片（权限边界：不能移除他人贡献） ---------- */
    await step('业务 10：成员移除照片（先被权限拦截，再移除自己贡献的照片）', async () => {
      // 选中 owner 上传的照片尝试移除 → 应被权限拦截
      const ownerTile = memberPage.locator('.photo-cell', { has: memberPage.locator('img[alt="联调-单张.png"]') })
      assert(await ownerTile.count() === 1, '未能定位 owner 上传的照片')
      await ownerTile.hover()
      await ownerTile.locator('.photo-cell__check').click()
      await memberPage.locator('.batch-bar button', { hasText: '移出相册' }).click()
      await memberPage.waitForSelector('.toast--error', { timeout: 6000 })
      const blockedToast = await memberPage.locator('.toast--error').first().innerText()
      assert(blockedToast.includes('不可移除'), `未出现权限拦截提示：${blockedToast}`)
      await memberPage.locator('.batch-bar button', { hasText: '取消选择' }).click()

      // 再选中自己刚上传的照片（按原始文件名定位）
      const tile = memberPage.locator('.photo-cell', { has: memberPage.locator(`img[alt="${memberUploadedName}"]`) })
      const tileCount = await tile.count()
      assert(tileCount === 1, `未能定位成员上传的照片：${tileCount}`)
      await tile.hover()
      await tile.locator('.photo-cell__check').click()
      await memberPage.locator('.batch-bar button', { hasText: '移出相册' }).click()
      await memberPage.waitForSelector('.modal.confirm')
      await memberPage.locator('.modal.confirm .btn--danger-solid').click()
      await memberPage.waitForFunction(
        () => document.querySelectorAll('.photo-cell').length === 5,
        null,
        { timeout: 15000 }
      )
      return '他人照片被拦截；自己的照片已移入回收站'
    })

    /* ---------- 业务 11：恢复照片（owner 在回收站恢复） ---------- */
    await step('业务 11：回收站恢复被移出的照片', async () => {
      await page.goto(`${BASE}/trash`, { waitUntil: 'networkidle' })
      await page.waitForSelector('.trash-row', { timeout: 10000 })
      const beforeRows = await page.locator('.trash-row').count()
      assert(beforeRows >= 2, `回收站应包含已删除相册与移出照片，实际 ${beforeRows} 行`)
      await shot(page, 'extra-trash')
      const row = page.locator('.trash-row', { hasText: memberUploadedName })
      assert(await row.count() === 1, '回收站中未找到被移出的照片')
      await row.locator('button', { hasText: '恢复照片' }).click()
      // 等待该条从回收站列表消失（只有服务端恢复成功并重新拉取后才会消失）
      await page.waitForFunction(
        (name) => !Array.from(document.querySelectorAll('.trash-row')).some((el) => el.textContent.includes(name)),
        memberUploadedName,
        { timeout: 15000 }
      )
      await page.goto(createdAlbumUrl, { waitUntil: 'networkidle' })
      await page.waitForFunction(
        () => document.querySelectorAll('.photo-cell').length === 6,
        null,
        { timeout: 15000 }
      )
      return '照片已恢复到原相册（6 张）'
    })

    /* ---------- 业务 12：删除相册 ---------- */
    await step('业务 12：owner 删除相册（软删除）', async () => {
      await page.locator('.album-head__actions button', { hasText: '删除相册' }).click()
      await page.waitForSelector('.modal.confirm')
      await page.locator('.modal.confirm .btn--danger-solid').click()
      await page.waitForURL(/\/albums(\?|$)/, { timeout: 12000 })
      await page.waitForTimeout(600)
      const name = revisedAlbumName || newAlbumName
      const found = await page.locator('.album-card', { hasText: name.split(' ')[0] }).count()
      // 已删除相册不应出现在正常列表
      const stillThere = await page.locator('.album-card', { hasText: '修订' }).count()
      assert(stillThere === 0, `删除后相册仍出现在列表：${found}`)
      return '相册已移入回收站，不在正常列表'
    })

    /* ---------- 业务 13：恢复相册 ---------- */
    await step('业务 13：回收站恢复相册', async () => {
      await page.goto(`${BASE}/trash`, { waitUntil: 'networkidle' })
      await page.waitForSelector('.trash-row', { timeout: 10000 })
      await page.waitForTimeout(400)
      const row = page.locator('.trash-row', { hasText: '修订' })
      assert(await row.count() === 1, '回收站中未找到刚删除的相册')
      await row.locator('button', { hasText: '恢复相册' }).click()
      await page.waitForFunction(
        () => !Array.from(document.querySelectorAll('.trash-row')).some((el) => el.textContent.includes('修订')),
        null,
        { timeout: 15000 }
      )
      await gotoAlbums(page)
      const restored = await page.locator('.album-card', { hasText: '修订' }).count()
      assert(restored === 1, '相册恢复后未回到相册列表')
      return '相册已恢复并回到列表'
    })

    /* ---------- 业务 14：回收站管理（刷新 / 两类内容并存） ---------- */
    await step('业务 14：回收站页面可刷新并区分相册与照片', async () => {
      await page.goto(`${BASE}/trash`, { waitUntil: 'networkidle' })
      await page.waitForSelector('.trash-panel', { timeout: 10000 })
      await page.locator('.trash-top button', { hasText: '刷新' }).click()
      await page.waitForTimeout(700)
      const sections = await page.locator('.trash-section').count()
      assert(sections === 2, `回收站分区数量异常：${sections}`)
      const hasSeedDeletedAlbum = await page.locator('.trash-row', { hasText: '2023 秋日登高' }).count()
      assert(hasSeedDeletedAlbum === 1, '演示用已删除相册缺失')
      return '两个分区（已删除相册 / 被移出照片）均可访问'
    })

    /* ---------- 4. 家庭成员 / 家族图谱 / 时光胶囊 / 设置 截图 ---------- */
    await step('桌面端家庭成员页截图', async () => {
      await page.goto(`${BASE}/members`, { waitUntil: 'networkidle' })
      await page.waitForSelector('.member-card', { timeout: 10000 })
      const count = await page.locator('.member-card').count()
      assert(count === 3, `家庭成员应为 3 人，实际 ${count}`)
      await page.waitForTimeout(300)
      await shot(page, 'desktop-07-members')
      return `${count} 位成员`
    })

    await step('桌面端家族图谱页截图', async () => {
      await page.goto(`${BASE}/graph`, { waitUntil: 'networkidle' })
      await page.waitForSelector('.graph-svg', { timeout: 10000 })
      const nodes = await page.locator('.node').count()
      assert(nodes >= 6, `家族图谱节点数量异常：${nodes}`)
      await page.locator('.node').first().click()
      await page.waitForTimeout(350)
      await shot(page, 'desktop-08-graph')
      return `${nodes} 位成员节点`
    })

    await step('桌面端时光胶囊页截图', async () => {
      await page.goto(`${BASE}/capsule`, { waitUntil: 'networkidle' })
      await page.waitForSelector('.capsule-card', { timeout: 10000 })
      const count = await page.locator('.capsule-card').count()
      assert(count >= 4, `时光胶囊数量异常：${count}`)
      await page.waitForTimeout(300)
      await shot(page, 'desktop-09-capsule')
      return `${count} 封胶囊`
    })

    await step('桌面端设置页截图', async () => {
      await page.goto(`${BASE}/settings`, { waitUntil: 'networkidle' })
      await page.waitForSelector('.settings-card', { timeout: 10000 })
      await page.waitForTimeout(300)
      await shot(page, 'desktop-10-settings')
      return '设置页包含账户 / 语言 / 家庭 / 隐私 / 关于'
    })

    /* ---------- 安全：过期签名重取 ---------- */
    await step('安全：图片签名失效后自动重取签名并恢复显示', async () => {
      let blocked = 0
      await page.route('**/api/upload/*', async (route) => {
        const url = route.request().url()
        if (url.includes('/api/upload/sign') || url.includes('/api/upload/image')) {
          await route.continue()
          return
        }
        if (blocked === 0) {
          blocked += 1
          await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ success: false, message: '签名已过期' }) })
          return
        }
        await route.continue()
      })
      await gotoAlbums(page)
      await page.locator('.album-card').first().click()
      await page.waitForSelector('.photo-cell img', { timeout: 15000 })
      await page.waitForTimeout(2500)
      const loaded = await page.evaluate(() => {
        const imgs = Array.from(document.querySelectorAll('.photo-cell img'))
        return imgs.filter((img) => img.complete && img.naturalWidth > 0).length
      })
      await page.unroute('**/api/upload/*')
      assert(blocked === 1, `未触发签名失效模拟（blocked=${blocked}）`)
      assert(loaded > 0, '签名失效后图片未恢复显示')
      return `首请求 403 后通过 /upload/sign 重新签名，${loaded} 张图片正常显示`
    })

    /* ---------- 跨家庭隔离 / 家庭切换 / 上传中切换 ---------- */
    /* ---------- 安全：切换家庭后旧家庭相册不可访问（404） ---------- */
    let chenFamilyAlbumId = null
    await step('安全：切换家庭后旧家庭相册不可访问（404）', async () => {
      const oldAlbumId = ownerAlbumId
      // 用普通成员账号切换家庭：避免转移原家庭 owner 身份，同时验证成员切换后的数据隔离
      await memberPage.goto(`${BASE}/settings`, { waitUntil: 'networkidle' })
      await memberPage.locator('.settings-actions button', { hasText: '切换或加入其他家庭' }).click()
      await memberPage.waitForSelector('.modal input.code-input')
      await memberPage.locator('.modal input.code-input').fill(state.otherFamily.inviteCode)
      await memberPage.locator('.modal button[type="submit"]').click()
      await memberPage.waitForSelector('.toast', { timeout: 15000 })
      await memberPage.waitForTimeout(900)

      // 新家庭相册列表中不应出现旧家庭相册
      await memberPage.goto(`${BASE}/albums`, { waitUntil: 'networkidle' })
      await memberPage.waitForSelector('.album-card', { timeout: 10000 })
      const names = await memberPage.locator('.album-card__name').allInnerTexts()
      assert(!names.some((name) => name.includes('修订') || name.includes('奶奶的厨房')), `切换后仍看到旧家庭相册：${names.join(' / ')}`)
      assert(names.includes('苏州 · 平江路'), `未看到新家庭相册：${names.join(' / ')}`)

      // 直接访问旧相册 URL 应显示不存在
      await memberPage.goto(`${BASE}/albums/${oldAlbumId}`, { waitUntil: 'networkidle' })
      await memberPage.waitForSelector('.detail-missing', { timeout: 10000 })
      const missingText = await memberPage.locator('.detail-missing').innerText()
      assert(missingText.includes('相册不存在或已删除'), '旧家庭相册未提示不存在')

      // 从接口层确认 404（当前 token 已归属新家庭）
      const status = await memberPage.evaluate(async (albumId) => {
        const token = localStorage.getItem('familyvault_auth_token') || ''
        const res = await fetch(`/api/albums/${albumId}`, { headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } })
        return res.status
      }, oldAlbumId)
      assert(status === 404, `跨家庭相册接口应返回 404，实际 ${status}`)

      const list = await memberPage.evaluate(async () => {
        const token = localStorage.getItem('familyvault_auth_token') || ''
        const res = await fetch('/api/albums?page=1&pageSize=50', { headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } })
        const body = await res.json()
        return (body.data || []).map((item) => ({ id: item.id, name: item.name }))
      })
      chenFamilyAlbumId = list.find((item) => item.name === '苏州 · 平江路')?.id || null
      assert(chenFamilyAlbumId, '未取到新家庭相册 ID')
      return `旧相册 404、列表仅新家庭（albumId=${chenFamilyAlbumId}）`
    })

    /* ---------- 安全：仍在原家庭的 owner 无法读取另一家庭相册 ---------- */
    await step('安全：原家庭 owner 凭 token 也无法读取另一家庭相册', async () => {
      const status = await page.evaluate(async (albumId) => {
        const token = localStorage.getItem('familyvault_auth_token') || ''
        const res = await fetch(`/api/albums/${albumId}`, { headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } })
        return res.status
      }, chenFamilyAlbumId)
      assert(status === 404, `跨家庭读取应 404，实际 ${status}`)
      return '404'
    })

    /* ---------- 业务 15：家庭切换回来（视图与计数刷新） ---------- */
    await step('业务 15：成员切回原家庭并恢复完整数据', async () => {
      await memberPage.locator('.family-card').click()
      await memberPage.waitForSelector('.modal input.code-input')
      await memberPage.locator('.modal input.code-input').fill(state.family.inviteCode)
      await memberPage.locator('.modal button[type="submit"]').click()
      await memberPage.waitForTimeout(2200)
      await memberPage.goto(`${BASE}/albums`, { waitUntil: 'networkidle' })
      await memberPage.waitForSelector('.album-card', { timeout: 10000 })
      const names = await memberPage.locator('.album-card__name').allInnerTexts()
      assert(names.some((name) => name.includes('奶奶的厨房')), `切回后缺少原家庭相册：${names.join(' / ')}`)
      assert(!names.includes('苏州 · 平江路'), '切回后仍显示上一家庭相册')
      return `${names.length} 个相册`
    })

    await step('安全：普通成员凭 token 无法读取另一家庭相册', async () => {
      const status = await memberPage.evaluate(async (albumId) => {
        const token = localStorage.getItem('familyvault_auth_token') || ''
        const res = await fetch(`/api/albums/${albumId}`, { headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } })
        return res.status
      }, chenFamilyAlbumId)
      assert(status === 404, `跨家庭成员读取应 404，实际 ${status}`)
      return '404'
    })

    /* ---------- 安全：上传过程中切换家庭 ---------- */
    await step('安全：上传过程中切换家庭会取消队列且不污染新家庭', async () => {
      await memberPage.route('**/api/upload/image', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 2600))
        await route.continue()
      })
      await memberPage.goto(`${BASE}/albums`, { waitUntil: 'networkidle' })
      await memberPage.waitForSelector('.album-card', { timeout: 10000 })
      await memberPage.locator('.album-card').first().click()
      await memberPage.waitForSelector('.album-head__actions', { timeout: 10000 })
      await memberPage.locator('.album-head__actions button', { hasText: '上传照片' }).click()
      await memberPage.waitForSelector('.upload-panel')
      await memberPage.locator('.upload-panel input[type="file"]').setInputFiles([
        { name: '切换家庭中的上传.png', mimeType: 'image/png', buffer: makePng('mountain', 507) }
      ])
      await memberPage.waitForSelector('.queue-item', { timeout: 5000 })
      // 关闭面板（上传继续，出现悬浮进度）
      await memberPage.locator('.upload-head .icon-btn').click()
      await memberPage.waitForSelector('.upload-dock', { timeout: 5000 })

      // 立即切换家庭
      await memberPage.locator('.family-card').click()
      await memberPage.waitForSelector('.modal input.code-input')
      await memberPage.locator('.modal input.code-input').fill(state.otherFamily.inviteCode)
      await memberPage.locator('.modal button[type="submit"]').click()
      await memberPage.waitForTimeout(3600)

      const dockCount = await memberPage.locator('.upload-dock').count()
      assert(dockCount === 0, '切换家庭后上传队列未清理')
      await memberPage.goto(`${BASE}/albums`, { waitUntil: 'networkidle' })
      await memberPage.waitForSelector('.album-card', { timeout: 10000 })
      const before = await memberPage.evaluate(async () => {
        const token = localStorage.getItem('familyvault_auth_token') || ''
        const res = await fetch('/api/albums?page=1&pageSize=50', {
          headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
        })
        const body = await res.json()
        return (body.data || []).map((album) => ({ id: album.id, itemCount: album.itemCount }))
      })
      await memberPage.unroute('**/api/upload/image')
      await memberPage.waitForTimeout(1500)
      const after = await memberPage.evaluate(async () => {
        const token = localStorage.getItem('familyvault_auth_token') || ''
        const res = await fetch('/api/albums?page=1&pageSize=50', {
          headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
        })
        const body = await res.json()
        return (body.data || []).map((album) => ({ id: album.id, itemCount: album.itemCount }))
      })
      const beforeMap = new Map(before.map((album) => [album.id, album.itemCount]))
      const changed = after.filter((album) => beforeMap.get(album.id) !== album.itemCount)
      assert(changed.length === 0, `切换家庭后新家庭相册被污染：${JSON.stringify(changed)}`)

      // 切回原家庭
      await memberPage.locator('.family-card').click()
      await memberPage.waitForSelector('.modal input.code-input')
      await memberPage.locator('.modal input.code-input').fill(state.family.inviteCode)
      await memberPage.locator('.modal button[type="submit"]').click()
      await memberPage.waitForTimeout(1800)
      return '队列已清空，新家庭相册计数未变化'
    })

    /* ---------- 国际化：英文界面与切换效果 ---------- */
    await step('国际化：切换英文并截图（首页 / 相册 / 设置）', async () => {
      await page.goto(`${BASE}/settings`, { waitUntil: 'networkidle' })
      await page.locator('.lang-option', { hasText: 'English' }).click()
      await page.waitForTimeout(500)
      const htmlLang = await page.evaluate(() => document.documentElement.getAttribute('lang'))
      assert(htmlLang === 'en-US', `html lang 未切换：${htmlLang}`)
      await page.waitForTimeout(300)
      await shot(page, 'extra-language-switch-settings')

      await page.goto(`${BASE}/`, { waitUntil: 'networkidle' })
      await page.waitForTimeout(900)
      const navText = await page.locator('.sidebar').innerText()
      for (const label of ['Home', 'Photos', 'Family', 'Family Tree', 'Time Capsule', 'Archives']) {
        assert(navText.includes(label), `英文导航缺少 ${label}`)
      }
      await shot(page, 'extra-en-home')

      await gotoAlbums(page)
      await page.waitForTimeout(700)
      await shot(page, 'extra-en-albums')

      const overflowEn = await noHorizontalOverflow(page)
      assert(overflowEn, '英文相册页出现横向溢出')

      // 切回中文
      await page.goto(`${BASE}/settings`, { waitUntil: 'networkidle' })
      await page.locator('.lang-option', { hasText: '简体中文' }).click()
      await page.waitForTimeout(500)
      const langBack = await page.evaluate(() => document.documentElement.getAttribute('lang'))
      assert(langBack === 'zh-CN', `切回中文失败：${langBack}`)
      return '英文导航与切换截图完成，无横向溢出'
    })

    /* ---------- 业务 16：退出登录清理 ---------- */
    await step('业务 16：退出登录清理登录态与本地缓存', async () => {
      await page.goto(`${BASE}/settings`, { waitUntil: 'networkidle' })
      await page.locator('.settings-actions button', { hasText: '退出登录' }).click()
      await page.waitForSelector('.modal.confirm')
      await page.locator('.modal.confirm .btn--danger-solid').click()
      await page.waitForURL(/\/login/, { timeout: 15000 })
      await page.waitForTimeout(600)

      const storage = await page.evaluate(() => {
        const keys = []
        for (let i = 0; i < localStorage.length; i += 1) keys.push(localStorage.key(i))
        const dump = {}
        for (const key of keys) dump[key] = localStorage.getItem(key)
        return { keys, dump }
      })
      // 语言偏好是原型唯一的本地键；其余业务数据不应留在 localStorage
      const nonLangKeys = storage.keys.filter((key) => key !== 'kinvelin_lang')
      const suspicious = storage.keys.filter((key) => /album|media|photo|family_data|familyData/i.test(key))
      assert(suspicious.length === 0, `本地存储仍残留业务数据键：${suspicious.join(', ')}`)
      const tokenLike = storage.keys.filter((key) => /token/i.test(key) && storage.dump[key])
      assert(tokenLike.length === 0, `退出后仍残留会话凭据：${tokenLike.join(', ')}`)

      await page.goto(`${BASE}/albums`, { waitUntil: 'networkidle' })
      await page.waitForURL(/\/login/, { timeout: 10000 })
      const url = page.url()
      assert(url.includes('/login'), `未登录访问相册未跳转登录页：${url}`)
      return `已清理（保留键：${storage.keys.join(', ') || '无'}）`
    })

    await step('桌面端控制台无运行时错误', async () => {
      assert(consoleErrors.length === 0, `控制台错误：${consoleErrors.slice(0, 3).join(' | ')}`)
      assert(memberErrors.length === 0, `成员端页面错误：${memberErrors.slice(0, 3).join(' | ')}`)
      return `无 console error / pageerror（另有 ${consoleNoise.length} 条有意注入的负向用例网络噪声）`
    })

    await memberContext.close()
    await desktop.close()

    /* =====================================================================
       二、不同屏幕尺寸适配（桌面 1024 / 1280 / 1920；手机 360 / 430）
       ===================================================================== */
    for (const width of [1024, 1280, 1920]) {
      await step(`响应式：${width}px 桌面宽度相册栅格列数与截图`, async () => {
        const ctx = await browser.newContext({ viewport: { width, height: width === 1024 ? 768 : 900 }, locale: 'zh-CN' })
        const p = await ctx.newPage()
        await fillLogin(p, state.accounts.owner.username, state.accounts.owner.password)
        await gotoAlbums(p)
        await p.waitForSelector('.album-card', { timeout: 12000 })
        const columns = await p.evaluate(() => {
          const grid = document.querySelector('.album-grid')
          if (!grid) return 0
          return getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length
        })
        await p.waitForTimeout(250)
        await shot(p, `extra-size-${width}-albums`)
        await ctx.close()
        if (width === 1024) assert(columns === 3, `1024px 应约 3 列，实际 ${columns}`)
        if (width === 1280) assert(columns === 4, `1280px 应约 4 列，实际 ${columns}`)
        if (width === 1920) assert(columns >= 5, `1920px 应 5–6 列，实际 ${columns}`)
        return `${columns} 列`
      })
    }

    /* =====================================================================
       三、手机端（390×844，触摸 + 录屏）
       ===================================================================== */
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      recordVideo: { dir: VIDEO_DIR, size: { width: 390, height: 844 } }
    })
    const m = await mobileContext.newPage()
    const mobileErrors = []
    m.on('pageerror', (err) => mobileErrors.push(err.message))
    m.on('console', (msg) => { if (msg.type() === 'error') mobileErrors.push(msg.text()) })

    await step('手机端：登录页（01）', async () => {
      await m.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
      await m.waitForTimeout(500)
      await shot(m, 'mobile-01-login')
      const brand = await m.locator('.login-mobile-brand').innerText()
      assert(brand.includes('Kinvelin'), '手机端登录页缺少品牌字标')
      return brand.replace(/\s+/g, ' ')
    })

    await step('手机端：应用首页（02）', async () => {
      await fillLogin(m, state.accounts.owner.username, state.accounts.owner.password)
      await m.waitForSelector('.recent-tile', { timeout: 15000 })
      await m.waitForTimeout(700)
      await shot(m, 'mobile-02-home')
      assert(await noHorizontalOverflow(m), '手机端首页横向溢出')
      const tabs = await m.locator('.m-tab').count()
      assert(tabs === 4, `底部导航应为 4 项（AI 未开放不占位），实际 ${tabs}`)
      const tabText = await m.locator('.m-tabbar').innerText()
      assert(!/AI/.test(tabText), `底部导航不应出现 AI 入口：${tabText}`)
      return '4 项底部导航，无横向滚动'
    })

    await step('手机端：相册首页（03）', async () => {
      await m.goto(`${BASE}/albums`, { waitUntil: 'networkidle' })
      await m.waitForSelector('.album-card', { timeout: 10000 })
      await m.waitForTimeout(700)
      await shot(m, 'mobile-03-albums')
      assert(await noHorizontalOverflow(m), '手机端相册页横向溢出')
      const cols = await m.evaluate(() => {
        const grid = document.querySelector('.album-grid')
        return grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : 0
      })
      assert(cols === 2, `手机端相册应为双列，实际 ${cols}`)
      return '双列封面'
    })

    await step('手机端：下拉刷新重新拉取当前家庭数据', async () => {
      const cdp = await mobileContext.newCDPSession(m)
      let albumRequests = 0
      const onRequest = (request) => {
        if (request.url().includes('/api/albums?page=1')) albumRequests += 1
      }
      m.on('request', onRequest)
      await m.evaluate(() => window.scrollTo(0, 0))
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y: 300 }] })
      for (let i = 1; i <= 8; i += 1) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: 195, y: 300 + i * 22 }]
        })
      }
      const pullLabel = (await m.locator('.m-pull').innerText()).trim()
      assert(pullLabel.includes('松开刷新'), `下拉指示文案异常：${pullLabel}`)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await m.waitForFunction(() => !document.querySelector('.m-pull'), null, { timeout: 10000 })
      await m.waitForTimeout(700)
      m.off('request', onRequest)
      assert(albumRequests >= 1, '下拉刷新后未重新拉取相册数据')
      return `下拉出现「${pullLabel}」，松手后重新拉取相册数据（${albumRequests} 次请求）`
    })

    let mobileAlbumOpened = false
    await step('手机端：相册详情（04）与照片预览（05）', async () => {
      await m.locator('.album-card').first().click()
      await m.waitForSelector('.photo-cell', { timeout: 15000 })
      await m.waitForTimeout(900)
      await shot(m, 'mobile-04-album-detail')
      assert(await noHorizontalOverflow(m), '手机端相册详情横向溢出')

      await m.locator('.photo-cell__main').first().click()
      await m.waitForSelector('.viewer', { timeout: 8000 })
      await m.waitForFunction(() => {
        const img = document.querySelector('.viewer-img')
        return img && img.complete && img.naturalWidth > 0
      }, null, { timeout: 15000 })
      await m.waitForTimeout(900)
      await shot(m, 'mobile-05-viewer')
      // 滑动手势切换
      const counterBefore = await m.locator('.viewer-counter').innerText()
      const stage = await m.locator('.viewer-stage').boundingBox()
      const cy = stage.y + stage.height / 2
      await m.touchscreen.tap(stage.x + stage.width / 2, cy)
      await m.mouse.move(stage.x + stage.width * 0.78, cy)
      await m.mouse.down()
      await m.mouse.move(stage.x + stage.width * 0.2, cy, { steps: 12 })
      await m.mouse.up()
      await m.waitForTimeout(600)
      const counterAfter = await m.locator('.viewer-counter').innerText()
      await m.keyboard.press('Escape')
      await m.waitForTimeout(500)
      mobileAlbumOpened = await m.locator('.album-head__title').count() > 0
      return `预览已打开（${counterBefore}${counterAfter !== counterBefore ? ` → ${counterAfter}` : ''}）`
    })

    await step('手机端：上传流程底部面板（06）', async () => {
      await m.locator('.album-head__actions button', { hasText: '上传照片' }).click()
      await m.waitForSelector('.upload-panel')
      await m.route('**/api/upload/image', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1400))
        await route.continue()
      })
      await m.locator('.upload-panel input[type="file"]').setInputFiles([
        { name: '手机端-上传-1.png', mimeType: 'image/png', buffer: makePng('kitchen', 601) },
        { name: '手机端-上传-2.png', mimeType: 'image/png', buffer: makePng('festival', 602) }
      ])
      await m.waitForSelector('.queue-item', { timeout: 5000 })
      await m.waitForTimeout(350)
      await shot(m, 'mobile-06-upload')
      const panelBox = await m.locator('.upload-panel').boundingBox()
      assert(panelBox && panelBox.height <= 844, '上传面板高度超出视口')
      assert(await noHorizontalOverflow(m), '手机端上传面板横向溢出')
      await m.waitForFunction(() => document.querySelectorAll('.queue-status.is-done').length === 2, null, { timeout: 25000 })
      await m.unroute('**/api/upload/image')
      await m.locator('.upload-foot button', { hasText: '完成' }).click()
      await m.waitForTimeout(900)
      return '底部面板上传 2 张完成'
    })

    await step('手机端：家庭成员（07）', async () => {
      await m.goto(`${BASE}/members`, { waitUntil: 'networkidle' })
      await m.waitForSelector('.member-card', { timeout: 10000 })
      await m.waitForTimeout(700)
      await shot(m, 'mobile-07-members')
      assert(await noHorizontalOverflow(m), '手机端成员页横向溢出')
      return `${await m.locator('.member-card').count()} 位成员`
    })

    await step('手机端：个人中心（08）', async () => {
      await m.goto(`${BASE}/settings`, { waitUntil: 'networkidle' })
      await m.waitForSelector('.settings-card', { timeout: 10000 })
      await m.waitForTimeout(800)
      await shot(m, 'mobile-08-settings')
      assert(await noHorizontalOverflow(m), '手机端设置页横向溢出')
      return '设置/个人中心页'
    })

    await step('手机端：记忆入口页（额外验证四项导航可达）', async () => {
      await m.goto(`${BASE}/memory`, { waitUntil: 'networkidle' })
      await m.waitForSelector('.memory-tile', { timeout: 10000 })
      await m.waitForTimeout(600)
      await shot(m, 'extra-mobile-memory')
      assert(await noHorizontalOverflow(m), '手机端记忆页横向溢出')
      return `${await m.locator('.memory-tile').count()} 个入口`
    })

    await mobileContext.close()
    const videoFile = await m.video()?.path?.().catch(() => null)
    if (videoFile && fs.existsSync(videoFile)) {
      const target = path.join(SHOT_DIR, 'kinvelin-r50-mobile-flow.webm')
      fs.copyFileSync(videoFile, target)
    }

    /* ---------- 小屏手机（360px）与 430px 适配 ---------- */
    await step('响应式：360px 手机首页无横向滚动', async () => {
      const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 })
      const p = await ctx.newPage()
      await fillLogin(p, state.accounts.owner.username, state.accounts.owner.password)
      await p.waitForSelector('.recent-tile', { timeout: 15000 })
      await p.waitForTimeout(600)
      assert(await noHorizontalOverflow(p), '360px 首页横向溢出')
      await shot(p, 'extra-mobile-360-home')
      await p.goto(`${BASE}/albums`, { waitUntil: 'networkidle' })
      await p.waitForSelector('.album-card', { timeout: 10000 })
      await p.waitForTimeout(500)
      assert(await noHorizontalOverflow(p), '360px 相册页横向溢出')
      await ctx.close()
      return '无横向滚动'
    })

    await step('响应式：430px 手机相册页与英文首页无横向滚动', async () => {
      const ctx = await browser.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 })
      const p = await ctx.newPage()
      await fillLogin(p, state.accounts.owner.username, state.accounts.owner.password)
      await p.goto(`${BASE}/albums`, { waitUntil: 'networkidle' })
      await p.waitForSelector('.album-card', { timeout: 10000 })
      await p.waitForTimeout(600)
      assert(await noHorizontalOverflow(p), '430px 相册页横向溢出')
      await shot(p, 'extra-mobile-430-albums')
      // 英文模式首页
      await p.goto(`${BASE}/settings`, { waitUntil: 'networkidle' })
      await p.locator('.lang-option', { hasText: 'English' }).click()
      await p.waitForTimeout(400)
      await p.goto(`${BASE}/`, { waitUntil: 'networkidle' })
      await p.waitForTimeout(900)
      assert(await noHorizontalOverflow(p), '手机英文首页横向溢出')
      await shot(p, 'extra-en-mobile-home')
      await p.goto(`${BASE}/settings`, { waitUntil: 'networkidle' })
      await p.locator('.lang-option', { hasText: '简体中文' }).click()
      await ctx.close()
      return '430px 中文相册与英文首页无横向滚动'
    })

    await step('手机端控制台无运行时错误', async () => {
      assert(mobileErrors.length === 0, `手机端错误：${mobileErrors.slice(0, 3).join(' | ')}`)
      return '无 console error / pageerror'
    })
  } finally {
    await browser.close()
  }

  /* ------------------------------- 汇总 ------------------------------- */
  const passed = results.filter((item) => item.ok).length
  const failed = results.filter((item) => !item.ok)
  const summary = {
    ranAt: new Date().toISOString(),
    base: BASE,
    total: results.length,
    passed,
    failed: failed.length,
    results
  }
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'r50-e2e-result.json'), JSON.stringify(summary, null, 2), 'utf8')

  console.log(`\n========== R50 联调与回归：${passed}/${results.length} 通过 ==========`)
  if (failed.length) {
    for (const item of failed) console.log(`FAIL · ${item.name} · ${item.detail}`)
    process.exit(1)
  }
}

main().catch((error) => {
  console.error('E2E 运行失败：', error)
  process.exit(1)
})
