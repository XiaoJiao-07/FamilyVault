// 第三十八阶段任务 2：跨标签页极端故障场景（真实浏览器双标签页）
//
// 运行：npm run build && node --test e2e/session-isolation-r38.test.mjs
// 两个独立 Page 共享同一 BrowserContext（真实同源 localStorage 与 storage 事件），
// 故障仅通过单标签页的 Storage.prototype 注入模拟（对应配额异常/清理失败），不修改服务端数据。
// 所有数据在系统临时目录与临时数据库中创建，不触碰生产数据/媒体。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r38-browser-'))
const DIST_INDEX = path.resolve(__dirname, '../client/dist/index.html')
if (!fs.existsSync(DIST_INDEX)) {
  throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
}

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'r38-browser-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'r38-browser-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'r38-browser-admin-password'
process.env.INITIAL_INVITATION_CODE = 'R38BROWSE'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')

const TOKEN_KEY = 'familyvault_auth_token'
const USER_KEY = 'familyvault_current_user'
const ACTIVE_KEY = 'familyvault__active_family'
const BLOCK_KEY = 'familyvault__isolation_block'
const ARCHIVE_PREFIX = 'familyvault__archive_'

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
async function registerUser(prefix = 'r38') {
  userSeq += 1
  const username = `${prefix}_${userSeq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName: username,
      password: 'browser-pass-123',
      invitationCode: 'R38BROWSE'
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

async function newPage({ dropStorage = false, disableBroadcastChannel = false } = {}) {
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message || String(error)))
  await page.addInitScript(({ dropStorage, disableBroadcastChannel }) => {
    try { localStorage.setItem('welcomeShown', 'true') } catch { /* ignore */ }
    if (disableBroadcastChannel) {
      try { Object.defineProperty(window, 'BroadcastChannel', { value: undefined, configurable: true }) } catch { /* ignore */ }
    }
    if (dropStorage) {
      window.__fvDropStorageEvents = false
      const origAdd = window.addEventListener.bind(window)
      window.addEventListener = function (type, listener, options) {
        if (type === 'storage' && typeof listener === 'function') {
          const wrapped = function (event) {
            if (window.__fvDropStorageEvents) return
            return listener.call(this, event)
          }
          return origAdd(type, wrapped, options)
        }
        return origAdd(type, listener, options)
      }
    }
  }, { dropStorage, disableBroadcastChannel })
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

async function logoutUI(page) {
  await page.goto(`${base}/`)
  await page.getByRole('button', { name: '退出', exact: true }).click()
}

async function injectFaults(page, { blockArchive = false, blockIsolationKey = false, blockTokenRemoval = false } = {}) {
  await page.evaluate(({ blockArchive, blockIsolationKey, blockTokenRemoval }) => {
    if (!window.__fvOrigSetItem) window.__fvOrigSetItem = Storage.prototype.setItem
    if (!window.__fvOrigRemoveItem) window.__fvOrigRemoveItem = Storage.prototype.removeItem
    Storage.prototype.setItem = function (k, v) {
      const key = String(k)
      if (blockArchive && key.startsWith('familyvault__archive_')) {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError')
      }
      if (blockIsolationKey && key === 'familyvault__isolation_block') {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError')
      }
      return window.__fvOrigSetItem.call(this, k, v)
    }
    Storage.prototype.removeItem = function (k) {
      const key = String(k)
      if (blockTokenRemoval && key === 'familyvault_auth_token') {
        throw new DOMException('SecurityError', 'SecurityError')
      }
      return window.__fvOrigRemoveItem.call(this, k)
    }
  }, { blockArchive, blockIsolationKey, blockTokenRemoval })
}

async function resumeVisible(page) {
  await page.evaluate(() => {
    try { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }) } catch { /* ignore */ }
    document.dispatchEvent(new Event('visibilitychange'))
  })
}

async function keysOf(page) {
  return page.evaluate(() => Object.keys(localStorage))
}

test('极端 1：归档失败 + Token 清理失败 + 阻断标记无法持久化，另一标签页通过即时广播与内存阻断离开旧页面，旧 Token 服务端已撤销', async () => {
  const userA = await registerUser('r38_ext1')
  const titleA = `A旧页面数据_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA, pageErrors: errorsA } = await newPage()
  const { page: pageB, pageErrors: errorsB } = await newPage()
  await loginUI(pageA, userA)
  await loginUI(pageB, userA)
  await pageA.goto(`${base}/heirloom`)
  await pageB.goto(`${base}/heirloom`)
  await pageA.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })
  await pageB.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })
  const tokenBefore = await pageA.evaluate(() => localStorage.getItem('familyvault_auth_token'))
  assert.ok(tokenBefore)

  await pageA.goto(`${base}/`)
  await injectFaults(pageA, { blockArchive: true, blockIsolationKey: true, blockTokenRemoval: true })
  await pageA.getByRole('button', { name: '退出', exact: true }).click()

  await pageA.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 10000 })
  // 另一标签页没有收到任何持久化关键字的 storage 事件，只能依靠 BroadcastChannel 内存阻断副本立即 fail-closed
  await pageB.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 10000 })
  assert.equal((await pageA.locator('body').innerText()).includes(titleA), false, 'A 阻断页不得渲染旧数据')
  assert.equal((await pageB.locator('body').innerText()).includes(titleA), false, 'B 阻断页不得渲染旧数据')

  // 共享 localStorage 确实仍残留旧 Token 且没有持久化阻断标记（验证的是内存兜底路径）
  assert.equal(await pageA.evaluate(() => localStorage.getItem('familyvault_auth_token')), tokenBefore)
  assert.equal(await pageB.evaluate(() => localStorage.getItem('familyvault__isolation_block')), null)
  const keys = await keysOf(pageB)
  assert.equal(keys.some(k => k.startsWith(ARCHIVE_PREFIX)), false, '归档失败不得写入残缺归档')
  assert.ok(keys.includes(`familyvault_s_${userA.familyId}_heirlooms`), '旧家庭唯一数据副本必须保留')

  // 旧 Token 已在服务端撤销：即使客户端本地残留，也无法再读取/写入家庭数据
  const meRes = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${tokenBefore}`, 'X-Auth-Token': tokenBefore } })
  assert.equal(meRes.status, 401, '归档失败+Token 清理失败后旧 Token 必须被服务端撤销')
  const writeRes = await fetch(`${base}/api/data/heirlooms`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenBefore}`, 'X-Auth-Token': tokenBefore },
    body: JSON.stringify({ value: [{ id: 'evil', title: '残留令牌写入' }], baseVersion: null, expectedFamilyId: userA.familyId })
  })
  assert.equal(writeRes.status, 401, '服务端不得接受旧 Token 的写入')
  assert.deepEqual(errorsA, [])
  assert.deepEqual(errorsB, [])
})

test('极端 2：B 标签页休眠漏收广播与 storage 事件，恢复可见后服务端复核发现旧 Token 已撤销并离开旧页面', async () => {
  const userA = await registerUser('r38_ext2')
  const titleA = `休眠旧页面_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA, pageErrors: errorsA } = await newPage()
  const { page: pageB, pageErrors: errorsB } = await newPage({ dropStorage: true, disableBroadcastChannel: true })
  await loginUI(pageA, userA)
  await loginUI(pageB, userA)
  await pageA.goto(`${base}/heirloom`)
  await pageB.goto(`${base}/heirloom`)
  await pageA.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })
  await pageB.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })

  // B 进入后台休眠：丢弃 storage 事件且不支持 BroadcastChannel
  await pageB.evaluate(() => { window.__fvDropStorageEvents = true })
  await pageA.goto(`${base}/`)
  await injectFaults(pageA, { blockArchive: true, blockIsolationKey: true, blockTokenRemoval: true })
  await pageA.getByRole('button', { name: '退出', exact: true }).click()
  await pageA.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 10000 })
  await pageB.waitForTimeout(500)
  assert.equal(new URL(pageB.url()).pathname, '/heirloom', '休眠期间 B 尚未收到会话变更')
  assert.ok((await pageB.locator('body').innerText()).includes(titleA), '休眠期间仍显示旧缓存（故障窗口用于验证恢复兜底）')

  // B 恢复可见：本地共享存储无变化，但恢复钩子向服务端复核 /auth/me 得到 401 → 立即离开旧页面
  await resumeVisible(pageB)
  await pageB.waitForURL(url => url.pathname === '/login', { timeout: 10000 })
  assert.equal((await pageB.locator('body').innerText()).includes(titleA), false, '恢复后不得继续渲染旧家庭数据')
  const keys = await keysOf(pageB)
  assert.ok(keys.some(k => k.startsWith(ARCHIVE_PREFIX)), 'B 发现会话已撤销后归档旧数据，不丢失唯一副本')
  assert.equal(await pageB.evaluate(() => localStorage.getItem('familyvault_auth_token')), null, '401 后旧 Token 已被清理')
  assert.deepEqual(errorsA, [])
  assert.deepEqual(errorsB, [])
})

test('极端 3：刷新后阻断状态恢复，新标签页无法进入旧业务页，重试归档后可重新登录恢复', async () => {
  const userA = await registerUser('r38_ext3')
  const titleA = `刷新恢复测试_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA, pageErrors: errorsA } = await newPage()
  await loginUI(pageA, userA)
  await pageA.goto(`${base}/heirloom`)
  await pageA.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })

  await pageA.goto(`${base}/`)
  await injectFaults(pageA, { blockArchive: true })
  await pageA.getByRole('button', { name: '退出', exact: true }).click()
  await pageA.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 10000 })
  const blockRaw = await pageA.evaluate(() => localStorage.getItem('familyvault__isolation_block'))
  assert.ok(blockRaw, '阻断标记必须持久化以便刷新恢复')
  assert.equal(JSON.parse(blockRaw).reason, 'archive-failed')

  // 刷新后阻断状态由 localStorage 恢复，仍停留在阻断页
  await pageA.reload()
  await pageA.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 10000 })
  assert.ok((await pageA.locator('body').innerText()).includes('数据隔离'))
  assert.equal(await pageA.evaluate(() => localStorage.getItem('familyvault__isolation_block') != null), true)

  // 新标签页尝试直接打开旧业务页，必须被路由守卫导向阻断页
  const { page: pageC } = await newPage()
  await pageC.goto(`${base}/heirloom`)
  await pageC.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 10000 })
  assert.equal((await pageC.locator('body').innerText()).includes(titleA), false)

  // 刷新后重试归档（故障注入随页面刷新消失）→ 归档成功、解除阻断并回到登录页
  await pageA.getByRole('button', { name: '重试归档并继续' }).click()
  await pageA.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
  assert.equal(await pageA.evaluate(() => localStorage.getItem('familyvault__isolation_block')), null)
  const keys = await keysOf(pageA)
  assert.ok(keys.some(k => k.startsWith(ARCHIVE_PREFIX)), '旧家庭数据已归档')
  assert.equal(keys.some(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), false, '活动作用域已清理')
  assert.equal(keys.includes(ACTIVE_KEY), false)

  await loginUI(pageA, userA)
  await pageA.goto(`${base}/heirloom`)
  await pageA.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })
  assert.deepEqual(errorsA, [])
})

test('极端 4：隔离恢复期间另一标签页仍尝试修改旧家庭数据必须被拒绝且不污染唯一副本', async () => {
  const userA = await registerUser('r38_ext4')
  const titleA = `隔离恢复数据_${userA.userId}`
  const attempted = `隔离期间非法修改_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA } = await newPage()
  const { page: pageB } = await newPage({ dropStorage: true, disableBroadcastChannel: true })
  await loginUI(pageA, userA)
  await loginUI(pageB, userA)
  await pageA.goto(`${base}/heirloom`)
  await pageB.goto(`${base}/heirloom`)
  await pageA.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })
  await pageB.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })

  // B 休眠漏收事件；A 因归档失败进入阻断（阻断标记已持久化，Token 已清理）
  await pageB.evaluate(() => { window.__fvDropStorageEvents = true })
  await pageA.goto(`${base}/`)
  await injectFaults(pageA, { blockArchive: true })
  await pageA.getByRole('button', { name: '退出', exact: true }).click()
  await pageA.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 10000 })

  // B 仍在旧页面尝试新增记录：即使未收到 storage 事件，写入也必须被持久化阻断标记拦截
  const putCalls = []
  await pageB.route('**/api/data/heirlooms', route => {
    if (route.request().method() === 'PUT') putCalls.push(route.request().url())
    return route.continue()
  })
  await pageB.locator('.fab').click()
  const form = pageB.locator('.add-form')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  await form.locator('input[name="title"]').fill(attempted)
  await form.locator('textarea[name="content"]').fill('隔离恢复期间尝试写入')
  await form.locator('input[name="category"]').click()
  await pageB.locator('.van-picker__confirm').click()
  await pageB.waitForTimeout(150)
  await form.locator('button[type="submit"]').click()
  await pageB.waitForTimeout(700)

  const storedRaw = await pageB.evaluate(fid => localStorage.getItem(`familyvault_s_${fid}_heirlooms`), userA.familyId)
  assert.ok(storedRaw)
  assert.equal(JSON.parse(storedRaw).some(item => item.title === attempted), false, '阻断期间旧作用域数据不得被修改')
  assert.equal(putCalls.length, 0, '阻断期间不得发起旧家庭上传请求')
  const dbRows = await dbAll('SELECT value FROM family_data WHERE family_id = ? AND data_key = ?', [userA.familyId, 'heirlooms'])
  assert.equal(JSON.parse(dbRows[0].value).some(item => item.title === attempted), false, '服务端不得收到非法修改')

  // A 解除故障注入并完成隔离恢复：旧数据归档成功；B 恢复可见后被阻断标记/登录态变化导向阻断/登录页
  await pageA.evaluate(() => {
    Storage.prototype.setItem = window.__fvOrigSetItem
    Storage.prototype.removeItem = window.__fvOrigRemoveItem
  })
  await pageA.getByRole('button', { name: '重试归档并继续' }).click()
  await pageA.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
  const archivedRaw = await pageA.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith('familyvault__archive_'))
    return key ? localStorage.getItem(key) : null
  })
  assert.ok(archivedRaw, '旧数据必须完整归档')
  const archived = JSON.parse(archivedRaw)
  const archivedHeirlooms = archived.data?.heirlooms || []
  assert.equal(archivedHeirlooms.some(item => item.title === titleA), true)
  assert.equal(archivedHeirlooms.some(item => item.title === attempted), false, '归档内容不得包含阻断期间被拒绝的修改')

  await resumeVisible(pageB)
  await pageB.waitForURL(url => url.pathname !== '/heirloom', { timeout: 10000 })
  await pageB.unroute('**/api/data/heirlooms').catch(() => {})
})

test('极端 5：多标签页同时重新登录后会话状态一致、无隔离阻断、归档数据不丢失', async () => {
  const userA = await registerUser('r38_ext5')
  const titleA = `并发登录数据_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA } = await newPage()
  await loginUI(pageA, userA)
  await pageA.goto(`${base}/heirloom`)
  await pageA.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })
  // 正常退出：旧数据先归档
  await logoutUI(pageA)
  await pageA.waitForURL(url => url.pathname === '/login', { timeout: 10000 })
  const keysAfterLogout = await keysOf(pageA)
  assert.ok(keysAfterLogout.some(k => k.startsWith(ARCHIVE_PREFIX)))
  assert.equal(keysAfterLogout.includes(TOKEN_KEY), false)

  // 两个标签页同时在登录页提交同一账号
  const { page: pageB } = await newPage()
  await pageA.goto(`${base}/login`)
  await pageB.goto(`${base}/login`)
  await pageA.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await pageB.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await pageA.locator('#panel-login input[name="username"]').fill(userA.username)
  await pageA.locator('#panel-login input[name="password"]').fill('browser-pass-123')
  await pageB.locator('#panel-login input[name="username"]').fill(userA.username)
  await pageB.locator('#panel-login input[name="password"]').fill('browser-pass-123')
  await Promise.all([
    pageA.locator('#panel-login button[type="submit"]').click(),
    pageB.locator('#panel-login button[type="submit"]').click()
  ])
  await pageA.waitForTimeout(1500)

  // 共享存储最终必须是一致、已登录且无隔离阻断的状态
  const finalState = await pageA.evaluate(() => ({
    token: localStorage.getItem('familyvault_auth_token'),
    user: localStorage.getItem('familyvault_current_user'),
    active: localStorage.getItem('familyvault__active_family'),
    block: localStorage.getItem('familyvault__isolation_block'),
    keys: Object.keys(localStorage)
  }))
  assert.ok(finalState.token, '并发重新登录后必须存在有效 Token')
  assert.equal(finalState.block, null, '并发登录不得误触发隔离阻断')
  assert.ok(finalState.user && JSON.parse(finalState.user).id === userA.userId)
  assert.equal(finalState.active, String(userA.familyId))
  assert.ok(finalState.keys.some(k => k.startsWith(ARCHIVE_PREFIX)), '既有归档不得因并发登录丢失')

  // 任意一个可能被踢回登录页的标签页再次进入首页，都应正常显示同一用户与数据，不进入阻断页
  for (const page of [pageA, pageB]) {
    if (new URL(page.url()).pathname !== '/') {
      await page.goto(`${base}/`)
      await page.waitForURL(url => url.pathname === '/', { timeout: 15000 })
    }
    await page.getByText(`当前用户：${userA.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    assert.equal(page.url().includes('/isolation-failure'), false)
  }
  await pageA.goto(`${base}/heirloom`)
  await pageA.locator('.card-title', { hasText: titleA }).waitFor({ state: 'visible', timeout: 15000 })
  const meRes = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${finalState.token}`, 'X-Auth-Token': finalState.token } })
  assert.equal(meRes.status, 200, '最终 Token 必须可用')
})
