// 第三十七阶段任务 3/4：真实浏览器双标签页复合场景（归档失败 + 跨标签页阻断 + 上传硬门禁 + 恢复）
//
// 运行：npm run build && node --test e2e/session-isolation-r37.test.mjs
// 两个独立 Page 共享同一 BrowserContext（同源 localStorage 与真实 storage 事件），非 MemoryStorage 模拟。
// 所有数据在系统临时目录与临时数据库中创建，不触碰生产数据/媒体。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r37-browser-'))
const DIST_INDEX = path.resolve(__dirname, '../client/dist/index.html')
if (!fs.existsSync(DIST_INDEX)) {
  throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
}

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'r37-browser-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'r37-browser-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'r37-browser-admin-password'
process.env.INITIAL_INVITATION_CODE = 'R37BROWSE'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')

let server
let base
let browser
let dbModule
let context

test.before(async () => {
  const appModule = await import('../server/src/app.js')
  dbModule = await import('../server/src/models/database.js')
  server = await appModule.startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
      : undefined)
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
})

test.beforeEach(async () => { context = await browser.newContext() })
test.afterEach(async () => { if (context) await context.close(); context = null })
test.after(async () => {
  if (browser) await browser.close()
  if (server) await new Promise(resolve => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

let userSeq = 0
async function registerUser(prefix = 'r37') {
  userSeq += 1
  const username = `${prefix}_${userSeq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName: username,
      password: 'browser-pass-123',
      invitationCode: 'R37BROWSE'
    })
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return { token: body.token, userId: body.user.id, familyId: body.user.familyId, username, displayName: username }
}

async function seedHeirloom(user, title) {
  const value = [{ id: `seed-${user.userId}`, title, category: 'recipe', content: '测试内容', author_name: '测试家人', created_at: '2026-12-26' }]
  const res = await fetch(`${base}/api/data/heirlooms`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}`, 'X-Auth-Token': user.token },
    body: JSON.stringify({ value, baseVersion: null, expectedFamilyId: user.familyId })
  })
  assert.equal(res.status, 200, JSON.stringify(await res.json()))
}

async function dbAll(sql, params = []) {
  return dbModule.getDatabase().then(db => {
    const stmt = db.prepare(sql)
    const rows = []
    try {
      stmt.bind(params)
      while (stmt.step()) rows.push(stmt.getAsObject())
      return rows
    } finally { stmt.free() }
  })
}

async function newPage() {
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message || String(error)))
  await page.addInitScript(() => {
    try { localStorage.setItem('welcomeShown', 'true') } catch { /* ignore */ }
  })
  return { page, pageErrors }
}

async function loginUI(page, user) {
  await page.goto(`${base}/login`)
  await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('#panel-login input[name="username"]').fill(user.username)
  await page.locator('#panel-login input[name="password"]').fill('browser-pass-123')
  await page.locator('#panel-login button[type="submit"]').click()
  await page.waitForURL(url => url.pathname === '/', { timeout: 15000 })
  await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
}

async function addHeirloomUI(page, title) {
  await page.locator('.fab').click()
  const form = page.locator('.add-form')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  await form.locator('input[name="title"]').fill(title)
  await form.locator('textarea[name="content"]').fill('待上传测试内容')
  await form.locator('input[name="category"]').click()
  await page.locator('.van-picker__confirm').click()
  await page.waitForTimeout(150)
  await form.locator('button[type="submit"]').click()
  await page.locator('.card-title', { hasText: title }).waitFor({ state: 'visible', timeout: 5000 })
}

test('双标签页复合场景：A 编辑中 B 切换账号归档失败 → A 收到阻断事件、旧上传被阻止、恢复后需重新登录', async () => {
  const userA = await registerUser('comp_a')
  const userB = await registerUser('comp_b')
  const titleA = `A原始记录_${userA.userId}`
  const pendingTitle = `A待上传记录_${userA.userId}`
  await seedHeirloom(userA, titleA)

  const { page: pageA } = await newPage()
  const { page: pageB } = await newPage()
  await loginUI(pageA, userA)
  await loginUI(pageB, userA)
  await pageA.goto(`${base}/heirloom`)
  await pageA.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })

  // 标签页 A 正在编辑家庭数据：挂起 PUT /api/data/heirlooms，模拟上传尚未完成
  const held = []
  const putCalls = []
  const onRoute = (route) => {
    if (route.request().method() === 'PUT') {
      putCalls.push(route.request().url())
      held.push(route)
    } else route.continue()
  }
  await pageA.route('**/api/data/heirlooms', onRoute)
  try {
    await addHeirloomUI(pageA, pendingTitle)
    const deadline = Date.now() + 4000
    while (held.length === 0 && Date.now() < deadline) await pageA.waitForTimeout(100)
    assert.ok(held.length >= 1, '应观察到 A 标签页的待完成 PUT 上传')

    // 标签页 B 模拟归档写入失败（只影响 B 的 Storage.prototype），随后尝试切换账号 B
    await pageB.goto(`${base}/login`)
    await pageB.evaluate(() => {
      window.__fvOrigSetItem = Storage.prototype.setItem
      Storage.prototype.setItem = function (k, v) {
        if (String(k).startsWith('familyvault__archive_')) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError')
        }
        return window.__fvOrigSetItem.call(this, k, v)
      }
    })
    await pageB.locator('#panel-login input[name="username"]').fill(userB.username)
    await pageB.locator('#panel-login input[name="password"]').fill('browser-pass-123')
    await pageB.locator('#panel-login button[type="submit"]').click()
    await pageB.waitForTimeout(800)

    // 标签页 A 通过真实 storage 事件收到隔离阻断，不能继续编辑/上传旧数据
    await pageA.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 10000 })
    // 阻断标记写入会先于同一切换流程中的 Token 清理触发 storage 事件，等待收敛后核对
    await pageA.waitForFunction(() => localStorage.getItem('familyvault_auth_token') === null, null, { timeout: 8000 })
    assert.equal(await pageA.evaluate(() => localStorage.getItem('familyvault__isolation_block') != null), true)
    assert.equal(await pageA.evaluate(() => localStorage.getItem('familyvault_auth_token')), null, '旧 Token 已清理且 B Token 未写入')
    assert.equal(await pageA.evaluate(() => localStorage.getItem('familyvault__active_family')), String(userA.familyId), '旧活动指针保留')
    assert.equal(await pageA.evaluate((fid) => localStorage.getItem(`familyvault_s_${fid}_heirlooms`) != null, userA.familyId), true, 'A 的唯一本地数据副本保留')
    assert.equal(await pageA.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('familyvault__archive_'))), false, '归档失败不得写入残缺归档')
    assert.equal((await pageA.locator('body').innerText()).includes(titleA), false, '隔离页不得渲染旧家庭数据')

    // 阻断期间尝试直接进入业务页必须被路由守卫重定向回隔离恢复页
    await pageA.goto(`${base}/heirloom`)
    await pageA.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 8000 })

    // 释放挂起请求并模拟旧页面异步回调触发 online/visibilitychange，确认无新的旧家庭上传
    const beforeRelease = putCalls.length
    for (const route of held) {
      await route.abort('failed').catch(() => {})
    }
    await pageA.evaluate(() => {
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await pageA.waitForTimeout(900)
    assert.equal(putCalls.length, beforeRelease, '阻断后不得再发起旧家庭上传')
    const rows = await dbAll('SELECT value FROM family_data WHERE family_id = ? AND data_key = ?', [userA.familyId, 'heirlooms'])
    assert.equal(rows.length, 1)
    assert.equal(JSON.parse(rows[0].value).some(item => item.title === pendingTitle), false, '未完成的旧上传不得落库')

    // 恢复流程：解除 B 的归档故障 → 点击恢复 → 必须重新登录才能进入业务页并恢复同步
    await pageB.evaluate(() => { Storage.prototype.setItem = window.__fvOrigSetItem })
    await pageB.reload()
    await pageB.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 8000 })
    await pageB.getByRole('button', { name: '重试归档并继续' }).click()
    await pageB.waitForURL(url => url.pathname === '/login', { timeout: 10000 })
    assert.equal(await pageB.evaluate(() => localStorage.getItem('familyvault__isolation_block')), null)
    assert.ok(await pageB.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('familyvault__archive_'))), 'A 的旧家庭数据已成功归档')

    await loginUI(pageB, userA)
    await pageB.goto(`${base}/heirloom`)
    await pageB.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 10000 })
    await addHeirloomUI(pageB, `恢复后正常上传_${userA.userId}`)
    await pageB.waitForTimeout(700)
    const afterRows = await dbAll('SELECT value FROM family_data WHERE family_id = ? AND data_key = ?', [userA.familyId, 'heirlooms'])
    assert.equal(JSON.parse(afterRows[0].value).some(item => item.title === `恢复后正常上传_${userA.userId}`), true, '恢复并重新登录后正常上传应恢复')
  } finally {
    await pageA.unroute('**/api/data/heirlooms', onRoute).catch(() => {})
  }
})
