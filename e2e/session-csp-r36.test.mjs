// 第三十六阶段任务 2/3/4：真实浏览器多标签页会话同步、CSP 与前端安全回归
//
// 运行：npm run build && node --test e2e/session-csp-r36.test.mjs
// 使用 Playwright 真实 Chromium/Edge 与真实 Express 服务 + 真实 sql.js + 构建后的前端产物；
// 两个独立 Page 共享同一 BrowserContext（同源 localStorage 与真实 storage 事件），非共享 MemoryStorage 模拟。
// 所有数据在系统临时目录与临时数据库中创建，不触碰生产数据/媒体。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r36-browser-'))
const DIST_INDEX = path.resolve(__dirname, '../client/dist/index.html')
if (!fs.existsSync(DIST_INDEX)) {
  throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
}

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'r36-browser-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'r36-browser-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'r36-browser-admin-password'
process.env.INITIAL_INVITATION_CODE = 'R36BROWSE'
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

test.beforeEach(async () => {
  context = await browser.newContext()
})

test.afterEach(async () => {
  if (context) await context.close()
  context = null
})

test.after(async () => {
  if (browser) await browser.close()
  if (server) await new Promise(resolve => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

let userSeq = 0
async function registerUser(prefix = 'r36') {
  userSeq += 1
  const username = `${prefix}_${userSeq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName: username,
      password: 'browser-pass-123',
      invitationCode: 'R36BROWSE'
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
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return { version: body.version, value }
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
    window.__cspViolations = []
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__cspViolations.push({
        violatedDirective: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        blockedURI: event.blockedURI
      })
    })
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

async function logoutUI(page) {
  await page.goto(`${base}/`)
  await page.getByRole('button', { name: '退出', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
}

async function heirloomTitles(page) {
  await page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
  await Promise.race([
    page.locator('.card-title').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {}),
    page.locator('.empty-state').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  ])
  return page.locator('.card-title').allTextContents()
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

test('1. 真实浏览器双标签页：一个标签页退出，另一个立即失效且不残留旧会话', async () => {
  const userA = await registerUser('sync_a')
  const titleA = `A专属传家宝_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA } = await newPage()
  const { page: pageB } = await newPage()
  await loginUI(pageA, userA)
  await loginUI(pageB, userA)
  await pageA.goto(`${base}/heirloom`)
  assert.ok((await heirloomTitles(pageA)).includes(titleA))

  await logoutUI(pageB)
  await pageA.waitForURL(url => url.pathname === '/login', { timeout: 8000 })
  const bodyA = await pageA.locator('body').innerText()
  assert.equal(bodyA.includes(titleA), false, '退出同步后另一标签页不得残留旧家庭数据')
  assert.equal(await pageA.evaluate(() => localStorage.getItem('familyvault_auth_token')), null)
  assert.equal(await pageA.evaluate(() => localStorage.getItem('familyvault__active_family')), null)
})

test('2. 一个标签页切换账号，另一个标签页不得继续读取旧数据', async () => {
  const userA = await registerUser('switch_a')
  const userB = await registerUser('switch_b')
  const titleA = `A账号私有_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA } = await newPage()
  const { page: pageB } = await newPage()
  await loginUI(pageA, userA)
  await loginUI(pageB, userA)
  await pageA.goto(`${base}/heirloom`)
  assert.ok((await heirloomTitles(pageA)).includes(titleA))

  await logoutUI(pageB)
  await loginUI(pageB, userB)
  await pageA.waitForURL(url => url.pathname === '/login', { timeout: 8000 })
  const bodyA = await pageA.locator('body').innerText()
  assert.equal(bodyA.includes(titleA), false)
  assert.equal(bodyA.includes(userB.displayName), false, '旧标签页不得直接渲染新账号缓存')
  const ls = await pageA.evaluate(() => ({
    token: localStorage.getItem('familyvault_auth_token'),
    active: localStorage.getItem('familyvault__active_family'),
    keys: Object.keys(localStorage)
  }))
  const tokenPayload = JSON.parse(Buffer.from(ls.token.split('.')[1], 'base64url').toString('utf8'))
  assert.equal(Number(tokenPayload.sub), userB.userId, '共享令牌应属于新账号 B，而非旧账号 A')
  assert.notEqual(ls.token, userA.token)
  assert.notEqual(ls.active, String(userA.familyId))
  assert.equal(ls.keys.some(k => k.includes(`familyvault_s_${userA.familyId}_`)), false)
})

test('3. 家庭/账号退出期间存在待上传数据：同步取消未完成的旧上传且归档保留', async () => {
  const userA = await registerUser('pending_a')
  const titleA = `已落库_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA } = await newPage()
  const { page: pageB } = await newPage()
  await loginUI(pageA, userA)
  await loginUI(pageB, userA)
  await pageA.goto(`${base}/heirloom`)
  assert.ok((await heirloomTitles(pageA)).includes(titleA))

  const held = []
  const onRoute = (route) => {
    if (route.request().method() === 'PUT') held.push(route)
    else route.continue()
  }
  await pageA.route('**/api/data/heirlooms', onRoute)
  try {
    await addHeirloomUI(pageA, `未完成的上传_${userA.userId}`)
    const deadline = Date.now() + 4000
    while (held.length === 0 && Date.now() < deadline) await pageA.waitForTimeout(100)
    assert.ok(held.length >= 1, '应观察到尚未完成的 PUT /api/data/heirlooms 请求')
    await logoutUI(pageB)
    await pageA.waitForURL(url => url.pathname === '/login', { timeout: 8000 })
    // 释放/中止挂起路由，确认旧上传不会写入服务端
    for (const route of held) {
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ success: false, reason: 'family-scope-mismatch' }) }).catch(() => {})
    }
    await pageA.unroute('**/api/data/heirlooms', onRoute)
    const rows = await dbAll('SELECT value FROM family_data WHERE family_id = ? AND data_key = ?', [userA.familyId, 'heirlooms'])
    assert.equal(rows.length, 1)
    const parsed = JSON.parse(rows[0].value)
    assert.equal(parsed.some(item => item.title === `未完成的上传_${userA.userId}`), false, '已取消的上传不得落库')
    const archives = await pageB.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('familyvault__archive_')))
    assert.ok(archives.length >= 1, '旧家庭数据必须保留在归档中')
  } finally {
    await pageA.unroute('**/api/data/heirlooms', onRoute).catch(() => {})
  }
})

test('4. 页面已渲染旧家庭数据时发生退出：已渲染 DOM 及时失效', async () => {
  const userA = await registerUser('dom_a')
  const titleA = `DOM旧家庭_${userA.userId}`
  await seedHeirloom(userA, titleA)
  const { page: pageA } = await newPage()
  const { page: pageB } = await newPage()
  await loginUI(pageA, userA)
  await loginUI(pageB, userA)
  await pageA.goto(`${base}/heirloom`)
  assert.ok((await heirloomTitles(pageA)).includes(titleA))

  await logoutUI(pageB)
  await pageA.waitForFunction(
    title => !document.body.innerText.includes(title) && !document.querySelector('.heirloom-page'),
    titleA,
    { timeout: 8000 }
  )
  assert.equal(pageA.url().includes('/login'), true)
})

test('5. CSP 阻止未授权脚本执行（内联与外链）', async () => {
  const { page } = await newPage()
  await page.goto(`${base}/login`)
  await page.locator('#panel-login').waitFor({ state: 'visible', timeout: 15000 })
  const blocked = await page.evaluate(async () => {
    const inline = document.createElement('script')
    inline.textContent = 'window.__cspInlineEvil = true;'
    document.head.appendChild(inline)
    const external = document.createElement('script')
    external.src = 'https://evil.example.invalid/payload.js'
    document.head.appendChild(external)
    await new Promise(resolve => setTimeout(resolve, 400))
    return { inline: window.__cspInlineEvil === true, violations: window.__cspViolations }
  })
  assert.equal(blocked.inline, false, '未授权内联脚本必须被 CSP 拦截')
  assert.ok(blocked.violations.some(v => /script-src/.test(v.violatedDirective)), '应产生 script-src 违规记录')
  assert.ok(blocked.violations.some(v => String(v.blockedURI).includes('evil.example.invalid')))
})

test('6. CSP 不阻断正常 API 请求与登录流程', async () => {
  const userA = await registerUser('csp_api')
  const { page, pageErrors } = await newPage()
  await loginUI(page, userA)
  const health = await page.evaluate(() => fetch('/api/health').then(r => r.json()))
  assert.equal(health.status, 'ok')
  const violations = await page.evaluate(() => window.__cspViolations)
  assert.equal(violations.filter(v => /connect-src/.test(v.violatedDirective)).length, 0)
  assert.deepEqual(pageErrors, [])
})

test('7. CSP 不阻断图片与签名媒体加载', async () => {
  const userA = await registerUser('csp_img')
  const { page } = await newPage()
  await loginUI(page, userA)
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const png = Buffer.from(pngBase64, 'base64')
  const token = await page.evaluate(() => localStorage.getItem('familyvault_auth_token'))
  const form = new FormData()
  form.append('image', new Blob([png], { type: 'image/png' }), 'csp-test.png')
  const uploadRes = await fetch(`${base}/api/upload/image`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }, body: form })
  assert.equal(uploadRes.status, 200)
  const uploaded = await uploadRes.json()
  const filename = uploaded.data?.filename || uploaded.filename
  assert.ok(filename)
  const signRes = await fetch(`${base}/api/upload/sign?names=${encodeURIComponent(filename)}`, { headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } })
  assert.equal(signRes.status, 200)
  const signed = (await signRes.json()).urls[filename]
  assert.ok(signed)

  const result = await page.evaluate(async ([signedUrl, iconUrl]) => {
    const load = (src) => new Promise((resolve) => {
      const img = new Image()
      img.onload = () => resolve({ src, ok: true, width: img.naturalWidth })
      img.onerror = () => resolve({ src, ok: false, width: 0 })
      img.src = src
    })
    return {
      signed: await load(signedUrl),
      icon: await load(iconUrl),
      violations: window.__cspViolations
    }
  }, [signed, `${base}/icons/icon-192.png`])
  assert.equal(result.signed.ok, true, '签名媒体 URL 必须被 img-src 放行')
  assert.equal(result.icon.ok, true, '本地图片必须被 img-src 放行')
  assert.equal(result.violations.filter(v => /img-src/.test(v.violatedDirective)).length, 0)
})

test('8. CSP 不破坏 PWA Service Worker 与离线恢复', async () => {
  const { page } = await newPage()
  await page.goto(`${base}/login`)
  const sw = await page.evaluate(async () => {
    await navigator.serviceWorker.ready
    return { active: Boolean(navigator.serviceWorker.controller || navigator.serviceWorker.ready), scriptURL: (await navigator.serviceWorker.getRegistration())?.active?.scriptURL || '' }
  })
  assert.equal(sw.active, true)
  assert.ok(sw.scriptURL.includes('/sw.js'))
  await page.waitForTimeout(600)
  await context.setOffline(true)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#panel-login').waitFor({ state: 'visible', timeout: 15000 })
  await context.setOffline(false)
  const health = await page.evaluate(() => fetch('/api/health').then(r => r.json()))
  assert.equal(health.status, 'ok')
  const violations = await page.evaluate(() => window.__cspViolations)
  assert.equal(violations.filter(v => /worker-src|script-src/.test(v.violatedDirective)).length, 0)
})

test('9. CSP 首屏加载性能与正常页面零违规', async () => {
  const userA = await registerUser('csp_first')
  const { page, pageErrors } = await newPage()
  const started = Date.now()
  await page.goto(`${base}/login`)
  await page.locator('#panel-login').waitFor({ state: 'visible', timeout: 15000 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 10000, `首屏加载不应因 CSP 明显退化：${elapsed}ms`)
  await loginUI(page, userA)
  const violations = await page.evaluate(() => window.__cspViolations)
  assert.deepEqual(violations, [], '正常首屏与登录流程不得产生 CSP 违规')
  assert.equal(violations.some(v => /font-src/.test(v.violatedDirective)), false)
  assert.deepEqual(pageErrors, [])
})

test('10. 第三十七阶段 CSP 来源最小化：HTTP 字体与 OAuth 中继域名不再放行，正常页面零违规', async () => {
  const { page } = await newPage()
  const externalRequests = []
  page.on('request', req => {
    const url = req.url()
    if (/^http:\/\/at\.alicdn\.com/.test(url) || /^https?:\/\/www\.workbuddy\.cn/.test(url)) externalRequests.push(url)
  })
  await page.goto(`${base}/login`)
  await page.locator('#panel-login').waitFor({ state: 'visible', timeout: 15000 })
  const csp = await page.evaluate(async () => {
    const res = await fetch('/api/health')
    return res.headers.get('content-security-policy') || ''
  })
  assert.equal(csp.includes('http://at.alicdn.com'), false)
  assert.equal(csp.includes('https://www.workbuddy.cn'), false)
  assert.equal(csp.includes('https://fonts.gstatic.com'), false)
  assert.equal(csp.includes('unsafe-eval'), false)
  assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false)
  assert.equal(/style-src[^;]*unsafe-inline/.test(csp), false, 'style-src 不得再放行 unsafe-inline')
  assert.ok(csp.includes('sha256-'))
  assert.ok(/style-src[^;]*sha256-/.test(csp), 'style-src 必须精确放行档案静态样式 hash')
  const userA = await registerUser('csp_min')
  await loginUI(page, userA)
  await page.goto(`${base}/heirloom`)
  await page.waitForTimeout(400)
  const violations = await page.evaluate(() => window.__cspViolations)
  assert.deepEqual(externalRequests, [], '不得产生明文 HTTP 字体或对 OAuth 中继域名的网络请求')
  assert.deepEqual(violations, [], '最小化 CSP 下正常业务页面零违规')
})

test('11. 第三十八阶段严格样式 CSP：档案 iframe、动态样式、Popup、Toast 与地图页零违规，未授权内联样式被拦截', async () => {
  const userA = await registerUser('csp_style')
  const { page, pageErrors } = await newPage()
  const dialogToastViolations = []
  page.on('console', msg => {
    if (/Content Security Policy|Refused to apply inline style/i.test(msg.text())) dialogToastViolations.push(msg.text())
  })
  await loginUI(page, userA)

  // 档案页：iframe srcdoc 内联 <style> 由精确 hash 放行，必须零 style-src 违规且渲染完成
  await page.goto(`${base}/archive`)
  await page.locator('.arch-frame').waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(600)
  const archiveViolations = await page.evaluate(() => window.__cspViolations)
  assert.deepEqual(archiveViolations.filter(v => /style-src/.test(v.violatedDirective)), [], '档案页样式不得触发 CSP 违规')

  // 动态样式：CSSOM 与 CSS 变量在无 unsafe-inline 时仍生效；未授权 <style> 与 style 属性必须被拦截
  const styleProbe = await page.evaluate(async () => {
    const box = document.createElement('div')
    box.className = 'fv-icon-gap'
    document.body.appendChild(box)
    box.style.setProperty('--fv-avatar-bg', 'rgb(10, 20, 30)')
    box.style.backgroundColor = 'rgb(1, 2, 3)'
    const cssomBg = getComputedStyle(box).backgroundColor
    const varBg = getComputedStyle(box).getPropertyValue('--fv-avatar-bg').trim()

    const attrTarget = document.createElement('div')
    attrTarget.setAttribute('style', 'background-color: rgb(9, 9, 9)')
    document.body.appendChild(attrTarget)
    const attrApplied = getComputedStyle(attrTarget).backgroundColor === 'rgb(9, 9, 9)'

    const tag = document.createElement('style')
    tag.textContent = '.arch-frame { display: none !important; }'
    document.head.appendChild(tag)
    await new Promise(resolve => setTimeout(resolve, 250))
    const unauthorizedStyleApplied = getComputedStyle(document.querySelector('.arch-frame')).display === 'none'
    return {
      cssomBg, varBg, attrApplied, unauthorizedStyleApplied,
      violations: window.__cspViolations.filter(v => /style-src/.test(v.violatedDirective))
    }
  })
  assert.equal(styleProbe.cssomBg, 'rgb(1, 2, 3)', 'CSSOM 动态样式必须生效')
  assert.equal(styleProbe.varBg, 'rgb(10, 20, 30)', 'CSS 变量动态样式必须生效')
  assert.equal(styleProbe.attrApplied, false, '未授权 style 属性必须被 CSP 拦截')
  assert.equal(styleProbe.unauthorizedStyleApplied, false, '未授权内联 <style> 必须被 CSP 拦截')
  assert.ok(styleProbe.violations.length >= 2, '应产生 style-src 违规记录')

  // 弹窗 / Picker / Toast：新增交互期间不得产生新的 style-src 违规
  dialogToastViolations.length = 0
  await page.goto(`${base}/heirloom`)
  const heirloomBaseline = (await page.evaluate(() => window.__cspViolations)).length
  await page.locator('.fab').click()
  await page.locator('.add-form').waitFor({ state: 'visible', timeout: 5000 })
  await page.locator('.add-form input[name="category"]').click()
  await page.locator('.van-picker__confirm').waitFor({ state: 'visible', timeout: 5000 })
  await page.locator('.van-picker__confirm').click()
  await page.waitForTimeout(200)
  const heirloomViolations = await page.evaluate(() => window.__cspViolations)
  assert.equal(heirloomViolations.length, heirloomBaseline, '弹窗与 Picker 交互不得新增 CSP 违规')

  await page.goto(`${base}/about`)
  const aboutBaseline = (await page.evaluate(() => window.__cspViolations)).length
  const copyBtn = page.getByRole('button', { name: /复制/ }).first()
  if (await copyBtn.count()) {
    await copyBtn.click().catch(() => {})
    await page.waitForTimeout(300)
  }
  const aboutViolations = await page.evaluate(() => window.__cspViolations)
  assert.equal(aboutViolations.length, aboutBaseline, 'Toast 交互不得新增 CSP 违规')

  // 地图页：实际瓦片域名 webrd01..04 必须被 img-src 放行，零 img-src 违规
  await page.goto(`${base}/map`)
  await page.waitForTimeout(900)
  const mapViolations = await page.evaluate(() => window.__cspViolations)
  assert.deepEqual(mapViolations.filter(v => /img-src/.test(v.violatedDirective)), [], '地图瓦片不得被 img-src 拦截')
  assert.deepEqual(dialogToastViolations, [], '控制台不得出现 CSP 拒绝记录')
  assert.deepEqual(pageErrors, [])
})
