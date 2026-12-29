// 第四十一阶段任务三：Windows / macOS 真实浏览器 Cookie 验收（Chromium / WebKit）
// 通过 E2E_ENGINE=chromium|webkit 选择引擎；Playwright WebKit 不等同于原生 Safari 验收。
// 覆盖 Cookie 生命周期、多标签页与 CSRF；不启用 Service Worker 专项（由 Linux Chromium 覆盖）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { startHttpsTestServer } from './tls-test-server.mjs'
import {
  assertDistBuilt, newTransportContext, snapshotEvents, assertCookieAttributes,
  uiRegister, uiLogout, storageSnapshot, requestsTo, closeBrowser
} from './auth-transport-helper.mjs'

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
assertDistBuilt()

const engine = process.env.E2E_ENGINE || 'chromium'
let server

test.before(async () => { server = await startHttpsTestServer({ mode: 'cookie' }) })
test.after(async () => {
  await closeBrowser()
  if (server) await server.close()
})

let seq = 0
async function newUser(tag) {
  seq += 1
  return { username: `${tag}_${seq}_${process.pid}`.slice(0, 20), displayName: `${tag}${seq}`, password: 'r41-pass-123' }
}

async function openLoggedIn(tag) {
  const ctx = await newTransportContext(server.base, { engine })
  const user = await newUser(tag)
  await uiRegister(ctx.page, server.base, user)
  return { ...ctx, user }
}

test('1. Cookie 登录属性与无 Bearer（' + engine + '）', async () => {
  const s = await openLoggedIn('xplat_login')
  try {
    assertCookieAttributes(await s.context.cookies())
    assertNoJwt(await storageSnapshot(s.page))
    const ev = await snapshotEvents(s.events)
    const me = requestsTo(ev, '/api/auth/me', 'GET')
    assert.ok(me.length >= 1)
    assert.ok(me.every(r => r.cookie.includes('__Host-fv_session=') && !r.authorization))
  } finally { await s.context.close() }
})

test('2. 刷新页面保持登录（' + engine + '）', async () => {
  const s = await openLoggedIn('xplat_reload')
  try {
    await s.page.reload({ waitUntil: 'domcontentloaded' })
    await s.page.getByText(`当前用户：${s.user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    assertCookieAttributes(await s.context.cookies())
  } finally { await s.context.close() }
})

test('3. 多标签页登录态与退出同步（' + engine + '）', async () => {
  const s = await openLoggedIn('xplat_tabs')
  try {
    const tab2 = await s.context.newPage()
    await tab2.goto(server.base)
    await tab2.getByText(`当前用户：${s.user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    await s.page.goto(server.base)
    await uiLogout(s.page)
    await tab2.reload({ waitUntil: 'domcontentloaded' })
    await tab2.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
    assert.equal((await tab2.request.get(`${server.base}/api/auth/me`)).status(), 401)
    await tab2.close()
  } finally { await s.context.close() }
})

test('4. CSRF 缺失/错误拒绝与轮换（' + engine + '）', async () => {
  const s = await openLoggedIn('xplat_csrf')
  try {
    const csrf = (await s.context.cookies()).find(c => c.name === '__Host-fv_csrf').value
    const put = async (token) => s.page.evaluate(async ({ token }) => {
      const me = await (await fetch('/api/auth/me', { credentials: 'include' })).json()
      const headers = { 'Content-Type': 'application/json' }
      if (token !== null) headers['X-CSRF-Token'] = token
      const res = await fetch('/api/data/xplat_csrf_probe', {
        method: 'PUT', credentials: 'include', headers,
        body: JSON.stringify({ value: 'no', baseVersion: null, expectedFamilyId: me?.user?.familyId })
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }, { token })
    assert.equal((await put(null)).status, 403)
    assert.equal((await put('0'.repeat(64))).status, 403)
    const rot = await s.page.evaluate(async ({ csrf }) => {
      const res = await fetch('/api/auth/csrf/rotate', {
        method: 'POST', credentials: 'include', headers: { 'X-CSRF-Token': csrf }, body: '{}'
      })
      return { status: res.status, body: await res.json() }
    }, { csrf })
    assert.equal(rot.status, 200)
    assert.equal((await put(csrf)).status, 403, '轮换后旧令牌必须失效')
    assert.equal((await put(rot.body.csrfToken)).status, 200, '轮换后新令牌必须生效')
  } finally { await s.context.close() }
})

test('5. 退出后旧 Cookie 重放 401（' + engine + '）', async () => {
  const s = await openLoggedIn('xplat_replay')
  try {
    const old = (await s.context.cookies()).find(c => c.name === '__Host-fv_session').value
    await s.page.goto(server.base)
    await uiLogout(s.page)
    const res = await fetch(`${server.base}/api/auth/me`, {
      headers: { Cookie: `__Host-fv_session=${encodeURIComponent(old)}` }
    })
    assert.equal(res.status, 401)
  } finally { await s.context.close() }
})

function assertNoJwt(snap) {
  const jwtRe = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
  for (const [k, v] of Object.entries(snap)) {
    if (k === 'familyvault_auth_token') assert.ok(String(v || '').startsWith('cookie-session:'))
    assert.equal(jwtRe.test(String(v || '')), false, `localStorage 不得出现 JWT：${k}`)
  }
}
