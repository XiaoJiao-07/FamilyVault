// 第十七阶段：PWA 离线缓存与网络恢复端到端验收（Playwright 真实浏览器 + 真实服务端 + 构建产物）
//
// 验证：
// 1. Service Worker 注册并接管页面，Workbox precache 包含 index.html、构建后的 JS/CSS 等静态资源；
// 2. 浏览器断网后整页刷新仍能由 Service Worker 从离线缓存加载应用外壳（不是浏览器网络错误页）；
// 3. 断网时业务数据同步失败必须进入隔离恢复页（fail-closed，不渲染旧家庭数据），本地 token/作用域不丢失；
// 4. 网络恢复后在隔离恢复页重试，能够重新 hydrate 并回到首页，家庭数据完整可读。
//
// 运行：
//   npm run build
//   node --test e2e/pwa-offline-e2e.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST_INDEX = path.resolve(__dirname, '../client/dist/index.html')
if (!fs.existsSync(DIST_INDEX)) {
  throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-pwa-offline-'))
process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'pwa-offline-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'pwa-offline-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'pwa-offline-admin-password'
process.env.INITIAL_INVITATION_CODE = 'PWAOFF01'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')

let server
let base
let browser
let user

async function apiRegister(username, displayName) {
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName,
      password: 'pwa-pass-123',
      invitationCode: 'PWAOFF01'
    })
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return {
    token: body.token,
    userId: body.user.id,
    familyId: body.family.id,
    familyName: body.family.name,
    username,
    displayName
  }
}

async function seedHeirloom(target, title, content) {
  const res = await fetch(`${base}/api/data/heirlooms`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${target.token}`,
      'X-Auth-Token': target.token
    },
    body: JSON.stringify({
      value: [{
        id: 1,
        title,
        category: 'recipe',
        content,
        author_name: '测试家人',
        created_at: '2026-12-18'
      }],
      baseVersion: null,
      expectedFamilyId: target.familyId
    })
  })
  const body = await res.json()
  assert.equal(res.status, 200, `seed heirlooms: ${JSON.stringify(body)}`)
}

async function loginUI(page, account) {
  await page.goto(`${base}/login`)
  await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('#panel-login input[name="username"]').fill(account.username)
  await page.locator('#panel-login input[name="password"]').fill('pwa-pass-123')
  await page.locator('#panel-login button[type="submit"]').click()
  await page.waitForURL(url => url.pathname === '/', { timeout: 15000 })
  await page.getByText(`当前用户：${account.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
}

async function readServiceWorkerState(page) {
  return page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return { supported: false }
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise(resolve => setTimeout(() => resolve(null), 4000))
    ])
    const keys = await caches.keys()
    const cachesDetail = []
    for (const key of keys) {
      const cache = await caches.open(key)
      const requests = await cache.keys()
      cachesDetail.push({ key, urls: requests.map(r => r.url) })
    }
    const precache = cachesDetail.find(item => item.key.includes('precache'))
    return {
      supported: true,
      registered: Boolean(reg && reg.active),
      scriptURL: reg?.active?.scriptURL || null,
      controller: Boolean(navigator.serviceWorker.controller),
      cacheKeys: keys,
      precacheCount: precache ? precache.urls.length : 0,
      precacheUrls: precache ? precache.urls : []
    }
  })
}

test.before(async () => {
  const appModule = await import('../server/src/app.js')
  server = await appModule.startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
      : undefined)
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
})

test.after(async () => {
  if (browser) await browser.close()
  if (server) await new Promise(resolve => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

test('PWA 离线缓存与网络恢复：SW precache 生效、断网 fail-closed、恢复后数据完整', async () => {
  user = await apiRegister('pwa_off_1', '离线测试家人')
  await seedHeirloom(user, '离线缓存测试传家宝', '断网也不能读取旧缓存冒充已同步')

  const context = await browser.newContext()
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message || String(error)))
  await page.addInitScript(() => {
    try {
      if (location.protocol === 'http:' || location.protocol === 'https:') {
        localStorage.setItem('welcomeShown', 'true')
      }
    } catch { /* ignore */ }
  })

  try {
    await loginUI(page, user)
    await page.goto(`${base}/heirloom`)
    await page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('.card-title', { hasText: '离线缓存测试传家宝' }).waitFor({ state: 'visible', timeout: 15000 })

    // 1. 等待 Service Worker 激活并接管页面
    await page.waitForFunction(async () => {
      if (!('serviceWorker' in navigator)) return false
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise(resolve => setTimeout(() => resolve(null), 3000))
      ])
      return Boolean(reg && reg.active)
    }, null, { timeout: 30000 })

    let swState = await readServiceWorkerState(page)
    assert.equal(swState.supported, true, '测试浏览器应支持 Service Worker')
    assert.equal(swState.registered, true, 'Service Worker 应已激活')
    if (!swState.controller) {
      // 首次安装的 SW 在客户端 claim 前可能尚未接管，刷新一次后应处于受控状态
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
      await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15000 })
      swState = await readServiceWorkerState(page)
    }
    assert.equal(swState.controller, true, '页面应由 Service Worker 接管')
    assert.ok(swState.precacheCount >= 30, `precache 条目过少：${swState.precacheCount}`)
    assert.ok(swState.precacheUrls.some(url => /\/index\.html(\?|$)/.test(url)), 'precache 缺少 index.html')
    assert.ok(swState.precacheUrls.some(url => /\/assets\/index-[^/]+\.js(\?|$)/.test(url)), 'precache 缺少入口 JS')
    assert.ok(swState.precacheUrls.some(url => /\/assets\/index-[^/]+\.css(\?|$)/.test(url)), 'precache 缺少入口 CSS')
    assert.ok(swState.precacheUrls.some(url => /\/sw\.js(\?|$)/.test(url) || /\/registerSW\.js(\?|$)/.test(url)), 'precache 缺少 SW 注册文件')

    // 2. 断网整页刷新：应用外壳必须由 Service Worker 离线缓存加载
    await context.setOffline(true)
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 20000 })
    await page.getByText('家庭数据隔离未完成').waitFor({ state: 'visible', timeout: 10000 })

    const offlineInfo = await page.evaluate(() => ({
      path: location.pathname,
      search: location.search,
      title: document.title,
      appChildren: document.querySelector('#app')?.children.length || 0,
      text: document.body.innerText || '',
      online: navigator.onLine,
      controller: Boolean(navigator.serviceWorker.controller),
      tokenPresent: Boolean(localStorage.getItem('familyvault_auth_token')),
      activeFamily: localStorage.getItem('familyvault__active_family')
    }))
    assert.ok(offlineInfo.appChildren > 0, '断网刷新后 Vue 应用未挂载（应用外壳未从离线缓存加载）')
    assert.equal(offlineInfo.controller, true, '断网刷新后页面仍应受 Service Worker 控制')
    assert.match(offlineInfo.text, /家庭数据隔离未完成/, '断网同步失败必须进入隔离恢复页')
    assert.match(offlineInfo.text, /数据同步未成功|检查网络后重试/, '隔离页应提示网络同步未成功')
    assert.equal(offlineInfo.text.includes('离线缓存测试传家宝'), false, '断网时不得渲染旧缓存业务数据')
    assert.equal(offlineInfo.tokenPresent, true, '断网不得清除本地登录 token')
    assert.equal(offlineInfo.activeFamily, String(user.familyId), '断网不得清除活动家庭作用域指针')

    // 3. 网络恢复后重试：重新 hydrate 并恢复业务数据
    await context.setOffline(false)
    await page.getByRole('button', { name: /重试归档并继续/ }).click()
    await page.waitForURL(url => url.pathname === '/', { timeout: 20000 })
    await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    await page.goto(`${base}/heirloom`)
    await page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('.card-title', { hasText: '离线缓存测试传家宝' }).waitFor({ state: 'visible', timeout: 15000 })

    const recovered = await page.evaluate(() => ({
      tokenPresent: Boolean(localStorage.getItem('familyvault_auth_token')),
      activeFamily: localStorage.getItem('familyvault__active_family'),
      text: document.body.innerText
    }))
    assert.equal(recovered.tokenPresent, true)
    assert.equal(recovered.activeFamily, String(user.familyId), '恢复后活动家庭作用域应恢复')
    assert.ok(recovered.text.includes('离线缓存测试传家宝'))
    assert.deepEqual(pageErrors, [], `页面出现未捕获错误：${pageErrors.join('; ')}`)
  } finally {
    await context.close()
  }
})
