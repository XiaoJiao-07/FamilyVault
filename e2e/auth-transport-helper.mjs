// 第四十一阶段：真实浏览器 Cookie/Bearer 双轨验收公共辅助
// - 所有认证请求均由真实浏览器（Chromium / Firefox / WebKit）发起，不用纯函数或静态源码断言替代；
// - 仅用于隔离验收环境，HTTPS 自签名证书通过 Playwright 上下文 ignoreHTTPSErrors 放行，
//   服务端 Secure / SameSite / __Host- / Origin / CSRF 门禁全部保持生产强度。

import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(__dirname, '..')
export const DIST_INDEX = path.join(ROOT, 'client/dist/index.html')

export function assertDistBuilt() {
  if (!fs.existsSync(DIST_INDEX)) {
    throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
  }
}

let browserPromise = null
export function getBrowser(engine = 'chromium') {
  if (!browserPromise) {
    const launcher = { chromium, webkit }[engine]
    if (!launcher) throw new Error(`不支持的浏览器引擎：${engine}`)
    const executablePath = process.env.E2E_BROWSER_PATH || (
      engine === 'chromium' && process.platform === 'win32' &&
      fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
        ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
        : undefined
    )
    // 仅隔离验收浏览器：允许加载本地自签名 HTTPS 测试证书的 SW 脚本；
    // 服务端 Secure / __Host- / Origin / CSRF 门禁保持生产强度，不受此浏览器启动参数影响。
    const launchArgs = engine === 'chromium' ? ['--ignore-certificate-errors'] : []
    browserPromise = launcher.launch({ headless: true, args: launchArgs, ...(executablePath ? { executablePath } : {}) }).catch(err => {
      browserPromise = null
      throw err
    })
  }
  return browserPromise
}

export async function closeBrowser() {
  if (browserPromise) {
    try { await (await browserPromise).close() } catch { /* ignore */ }
    browserPromise = null
  }
}

export const DEFAULT_E2E_ENGINE = process.env.E2E_ENGINE || 'chromium'

export async function newTransportContext(base, { engine = DEFAULT_E2E_ENGINE } = {}) {
  const browser = await getBrowser(engine)
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: base })
  const events = []
  const attach = (target) => {
    target.on('request', req => {
      const url = req.url()
      if (!url.startsWith(base + '/api/')) return
      const ev = {
        direction: 'request',
        method: req.method(),
        path: new URL(url).pathname + new URL(url).search,
        headerPromise: req.allHeaders().catch(() => ({}))
      }
      events.push(ev)
    })
    target.on('response', async res => {
      const url = res.url()
      if (!url.startsWith(base + '/api/')) return
      let setCookies = []
      try { setCookies = await res.allHeaders().then(h => h['set-cookie'] || '') } catch { /* ignore */ }
      events.push({
        direction: 'response',
        method: res.request().method(),
        path: new URL(url).pathname + new URL(url).search,
        status: res.status(),
        setCookies: setCookies ? String(setCookies).split(/\r?\n|,\s*(?=[^;,\s]+=)/).filter(Boolean) : []
      })
    })
  }
  context.on('page', attach)
  const page = await context.newPage()
  await page.addInitScript(() => {
    try { localStorage.setItem('welcomeShown', 'true') } catch { /* ignore */ }
  })
  return { context, page, events }
}

export async function snapshotEvents(events) {
  return Promise.all(events.map(async e => {
    if (!e.headerPromise) return e
    const h = await e.headerPromise
    const { headerPromise, ...rest } = e
    return {
      ...rest,
      origin: h['origin'] || '',
      cookie: h['cookie'] || '',
      authorization: h['authorization'] || '',
      xAuthToken: h['x-auth-token'] || '',
      csrf: h['x-csrf-token'] || '',
      sessionTag: h['x-session-tag'] || '',
      contentType: h['content-type'] || ''
    }
  }))
}

export function assertCookieAttributes(cookies, { sessionName = '__Host-fv_session', csrfName = '__Host-fv_csrf' } = {}) {
  const session = cookies.find(c => c.name === sessionName)
  const csrf = cookies.find(c => c.name === csrfName)
  assert.ok(session, `缺少会话 Cookie ${sessionName}：${JSON.stringify(cookies.map(c => c.name))}`)
  assert.ok(csrf, `缺少 CSRF Cookie ${csrfName}：${JSON.stringify(cookies.map(c => c.name))}`)
  for (const [label, cookie, httpOnly] of [['会话', session, true], ['CSRF', csrf, false]]) {
    assert.equal(cookie.secure, true, `${label} Cookie 必须 Secure`)
    assert.equal(cookie.sameSite, 'Lax', `${label} Cookie 必须 SameSite=Lax`)
    assert.equal(cookie.path, '/', `${label} Cookie 必须 Path=/`)
    assert.equal(cookie.domain, 'localhost', `${label} Cookie 不得设置 Domain（host-only 绑定 localhost）`)
    assert.equal(cookie.httpOnly, httpOnly, `${label} Cookie HttpOnly 属性不符`)
    assert.ok(cookie.expires > Date.now() / 1000, `${label} Cookie 未过期`)
  }
  assert.notEqual(session.value, csrf.value, '会话 Cookie 与 CSRF Cookie 必须分离')
  return { session, csrf }
}

export async function uiRegister(page, base, user) {
  await page.goto(`${base}/login`)
  await page.getByRole('tab', { name: /注册/ }).click()
  await page.locator('#panel-register input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('#panel-register input[name="displayName"]').fill(user.displayName)
  await page.locator('#panel-register input[name="username"]').fill(user.username)
  await page.locator('#panel-register input[name="password"]').fill(user.password)
  await page.locator('#panel-register input[name="confirmPassword"]').fill(user.password)
  await page.locator('#panel-register input[name="invitationCode"]').fill('R41INV01')
  await page.locator('#panel-register button[type="submit"]').click()
  await page.waitForURL(url => url.pathname === '/', { timeout: 15000 })
  await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
}

export async function uiLogin(page, base, user) {
  await page.goto(`${base}/login`)
  await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('#panel-login input[name="username"]').fill(user.username)
  await page.locator('#panel-login input[name="password"]').fill(user.password)
  await page.locator('#panel-login button[type="submit"]').click()
  await page.waitForURL(url => url.pathname === '/', { timeout: 15000 })
  await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
}

export async function uiLogout(page) {
  await page.getByRole('button', { name: '退出', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
}

export async function storageSnapshot(page) {
  return page.evaluate(() => {
    const out = {}
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      out[k] = localStorage.getItem(k)
    }
    return out
  })
}

export function assertNoJwtInStorage(snapshot) {
  const jwtRe = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
  for (const [k, v] of Object.entries(snapshot)) {
    if (k === 'familyvault_token') assert.equal(v, null, 'Cookie 模式不得在 localStorage 保存 JWT')
    if (typeof v === 'string' && jwtRe.test(v)) {
      assert.fail(`localStorage 发现 JWT 凭据：${k}`)
    }
  }
}

export async function writeDataViaUI(page, title, content = 'r41-cookie-content') {
  await page.goto(`${new URL(page.url()).origin}/heirloom`)
  await page.locator('.fab').click()
  const form = page.locator('.add-form')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  await form.locator('input[name="title"]').fill(title)
  await form.locator('textarea[name="content"]').fill(content)
  await form.locator('input[name="category"]').click()
  await page.locator('.van-picker__confirm').click()
  await page.waitForTimeout(150)
  await form.locator('button[type="submit"]').click()
  await page.locator('.card-title', { hasText: title }).waitFor({ state: 'visible', timeout: 8000 })
  // storage.js 的同步上传使用 500ms 防抖，等待真实 PUT /api/data/heirlooms 完成
  await page.waitForTimeout(900)
  return title
}

export function authEvents(events) {
  return events.filter(e => e.direction === 'request' && /\/api\/auth\/(login|register|logout|me|csrf\/rotate)/.test(e.path))
}

export function requestsTo(events, pathname, method) {
  return events.filter(e => e.direction === 'request' && e.path.split('?')[0] === pathname && (!method || e.method === method))
}
