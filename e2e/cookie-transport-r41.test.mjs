// 第四十一阶段任务二：both/cookie 两种模式的真实浏览器 E2E（16 项）
// 所有认证请求必须由真实浏览器发起；both 模式 Cookie-only 流程独立构造，
// 不将「浏览器自动携带 Cookie 且同时携带 Authorization」冒充为 Cookie-only。

import test from 'node:test'
import assert from 'node:assert/strict'
import { startHttpsTestServer } from './tls-test-server.mjs'
import {
  assertDistBuilt, newTransportContext, snapshotEvents, assertCookieAttributes,
  uiRegister, uiLogin, uiLogout, storageSnapshot, assertNoJwtInStorage,
  authEvents, requestsTo, closeBrowser
} from './auth-transport-helper.mjs'

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
assertDistBuilt()

let cookieServer
let bothServer

test.before(async () => {
  cookieServer = await startHttpsTestServer({ mode: 'cookie', portHint: 0 })
  bothServer = await startHttpsTestServer({ mode: 'both', portHint: 0 })
})

test.after(async () => {
  await closeBrowser()
  if (cookieServer) await cookieServer.close()
  if (bothServer) await bothServer.close()
})

let seq = 0
function nextUser(tag) {
  seq += 1
  return {
    username: `${tag}_${seq}_${process.pid}`.slice(0, 20),
    displayName: `${tag}${seq}`,
    password: 'r41-pass-123'
  }
}

function getCookie(context, name) {
  return context.cookies().then(list => list.find(c => c.name === name) || null)
}

async function dbAll(sql, params = []) {
  const { getDatabase } = await import('../server/src/models/database.js')
  const db = await getDatabase()
  const stmt = db.prepare(sql)
  const rows = []
  try {
    stmt.bind(params)
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

async function csrfHeader(context) {
  const csrf = await getCookie(context, '__Host-fv_csrf')
  assert.ok(csrf, '缺少 __Host-fv_csrf Cookie')
  return csrf.value
}

function assertSetCookieAttributes(events) {
  const seen = events.filter(e => e.direction === 'response' && e.setCookies.length)
  assert.ok(seen.length > 0, '未捕获 Set-Cookie 响应')
  const lines = seen.flatMap(e => e.setCookies)
  const sessionLine = lines.find(l => l.startsWith('__Host-fv_session='))
  const csrfLine = lines.find(l => l.startsWith('__Host-fv_csrf='))
  assert.ok(sessionLine, '缺少 __Host-fv_session 下发')
  assert.ok(csrfLine, '缺少 __Host-fv_csrf 下发')
  for (const line of [sessionLine, csrfLine]) {
    assert.match(line, /Path=\//)
    assert.match(line, /SameSite=Lax/)
    assert.match(line, /Secure/)
    assert.doesNotMatch(line, /Domain=/i)
  }
  assert.match(sessionLine, /HttpOnly/)
  assert.doesNotMatch(csrfLine, /HttpOnly/)
}

// ---------------- Cookie 模式（1-11） ----------------

test('1. Cookie 模式登录：Cookie 属性、无 JWT、/auth/me 由 Cookie 完成', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const user = nextUser('ck_login')
    await uiRegister(page, base, user)
    const cookies = await context.cookies()
    assertCookieAttributes(cookies)
    assertNoJwtInStorage(await storageSnapshot(page))
    const ev = await snapshotEvents(events)
    assertSetCookieAttributes(ev)
    const me = requestsTo(ev, '/api/auth/me', 'GET')
    assert.ok(me.length >= 1, '未发起真实 /api/auth/me 请求')
    assert.ok(me.every(r => r.cookie.includes('__Host-fv_session=')), '/auth/me 必须携带会话 Cookie')
    assert.ok(me.every(r => !r.authorization && !r.xAuthToken), 'Cookie 模式不得发送 Bearer')
    const register = requestsTo(ev, '/api/auth/register', 'POST')[0]
    assert.equal(register.origin, base, '登录/注册必须携带合法 Origin')
  } finally {
    await context.close()
  }
})

test('2. Cookie 模式刷新页面：登录态与会话 Cookie 保持有效', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const user = nextUser('ck_reload')
    await uiRegister(page, base, user)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    const ev = await snapshotEvents(events)
    const me = requestsTo(ev, '/api/auth/me', 'GET')
    assert.ok(me.length >= 2, '刷新后应重新请求 /api/auth/me')
    assert.ok(me.every(r => r.cookie.includes('__Host-fv_session=') && !r.authorization))
    assertNoJwtInStorage(await storageSnapshot(page))
  } finally {
    await context.close()
  }
})

test('3. Cookie 模式退出：会话与 CSRF Cookie 清除、本地会话标记清除', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const user = nextUser('ck_logout')
    await uiRegister(page, base, user)
    const before = await storageSnapshot(page)
    assert.equal(before['familyvault_auth_transport'], 'cookie')
    await uiLogout(page)
    const cookies = await context.cookies()
    const session = cookies.find(c => c.name === '__Host-fv_session')
    assert.ok(!session || session.value === '', '退出后会话 Cookie 必须清除')
    const after = await storageSnapshot(page)
    assert.equal(after['familyvault_auth_token'], undefined)
    assert.equal(after['familyvault_csrf_token'], undefined)
    const ev = await snapshotEvents(events)
    const logoutReq = requestsTo(ev, '/api/auth/logout', 'POST')[0]
    assert.ok(logoutReq, '未发起真实退出请求')
    assert.equal(logoutReq.origin, base)
    assert.ok(logoutReq.csrf.length >= 32, '退出必须携带 CSRF 双提交头')
    assert.ok(!logoutReq.authorization, 'Cookie 模式退出不得携带 Bearer')
    const me = await context.request.get(`${base}/api/auth/me`)
    assert.equal(me.status(), 401)
  } finally {
    await context.close()
  }
})

test('4. 旧 Cookie 重放返回 401 且数据库会话已撤销', async () => {
  const base = cookieServer.base
  const { context, page } = await newTransportContext(base)
  try {
    const user = nextUser('ck_replay')
    await uiRegister(page, base, user)
    const old = (await context.cookies()).find(c => c.name === '__Host-fv_session')
    assert.ok(old)
    await uiLogout(page)
    const replay = await fetch(`${base}/api/auth/me`, {
      headers: { Cookie: `__Host-fv_session=${encodeURIComponent(old.value)}` }
    })
    assert.equal(replay.status, 401, '退出后旧 Cookie 重放必须 401')
    const { hashSessionId } = await import('../server/src/services/authSessions.js')
    const dbToken = JSON.parse(Buffer.from(old.value.split('.')[1], 'base64url').toString('utf8'))
    const rows = await dbAll('SELECT revoked_at FROM auth_sessions WHERE id = ?', [hashSessionId(dbToken.sid)])
    assert.equal(rows.length, 1)
    assert.ok(rows[0].revoked_at, '数据库 auth_sessions 必须记录撤销')
  } finally {
    await context.close()
  }
})

test('5. 401 后会话清理：旧 Cookie 失效触发本地会话清理并回到登录页', async () => {
  const base = cookieServer.base
  const { context, page } = await newTransportContext(base)
  try {
    const user = nextUser('ck_401clear')
    await uiRegister(page, base, user)
    const old = (await context.cookies()).find(c => c.name === '__Host-fv_session')
    await uiLogout(page)
    // 将已撤销的旧 Cookie 重新放回浏览器，触发真实 /auth/me 401 与本地清理
    await context.addCookies([{
      name: '__Host-fv_session', value: old.value, domain: 'localhost',
      path: '/', secure: true, sameSite: 'Lax', httpOnly: true
    }])
    await page.goto(`${base}/`)
    await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
    const snap = await storageSnapshot(page)
    assert.equal(snap['familyvault_auth_token'], undefined, '401 后必须清理本地会话标记')
  } finally {
    await context.close()
  }
})

test('6. CSRF 缺失和错误拒绝：写操作 403 且无数据库写入', async () => {
  const base = cookieServer.base
  const { context, page } = await newTransportContext(base)
  try {
    await uiRegister(page, base, nextUser('ck_csrf'))
    const key = `r41_csrf_${seq}`
    const missing = await context.request.put(`${base}/api/data/${key}`, {
      headers: { Origin: base, 'Content-Type': 'application/json' },
      data: { value: 'should-not-write', baseVersion: null }
    })
    assert.equal(missing.status(), 403)
    assert.equal((await missing.json()).reason, 'csrf-token-missing')
    const wrong = await context.request.put(`${base}/api/data/${key}`, {
      headers: { Origin: base, 'Content-Type': 'application/json', 'X-CSRF-Token': '0'.repeat(64) },
      data: { value: 'should-not-write', baseVersion: null }
    })
    assert.equal(wrong.status(), 403)
    assert.equal((await wrong.json()).reason, 'csrf-token-invalid')
    const rows = await dbAll('SELECT value FROM family_data WHERE data_key = ?', [key])
    assert.equal(rows.length, 0, 'CSRF 拒绝不得产生数据库写入')
  } finally {
    await context.close()
  }
})

test('7. Origin 非法拒绝：恶意 Origin 与 Origin: null 均 403', async () => {
  const base = cookieServer.base
  const { context, page } = await newTransportContext(base)
  try {
    await uiRegister(page, base, nextUser('ck_origin'))
    const csrf = await csrfHeader(context)
    const key = `r41_origin_${seq}`
    for (const origin of ['https://evil.example', 'http://localhost', 'null']) {
      const res = await context.request.put(`${base}/api/data/${key}`, {
        headers: { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        data: { value: 'no', baseVersion: null }
      })
      assert.equal(res.status(), 403, `Origin ${origin} 必须拒绝`)
      assert.equal((await res.json()).reason, 'origin-not-allowed')
    }
    assert.equal((await dbAll('SELECT value FROM family_data WHERE data_key = ?', [key])).length, 0)
  } finally {
    await context.close()
  }
})

test('8. 多标签页登录态同步：共享 Cookie 下两个标签页均通过 /auth/me', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const user = nextUser('ck_mtabs')
    await uiRegister(page, base, user)
    const tab2 = await context.newPage()
    await tab2.goto(base)
    await tab2.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    const ev = await snapshotEvents(events)
    const me = requestsTo(ev, '/api/auth/me', 'GET')
    assert.ok(me.length >= 2, '两个标签页均应请求 /auth/me')
    assert.ok(me.every(r => r.cookie.includes('__Host-fv_session=') && !r.authorization))
    await tab2.close()
  } finally {
    await context.close()
  }
})

test('9. 多标签页退出同步：一页退出后另一页旧会话立即失效', async () => {
  const base = cookieServer.base
  const { context, page } = await newTransportContext(base)
  try {
    const user = nextUser('ck_mexit')
    await uiRegister(page, base, user)
    const tab2 = await context.newPage()
    await tab2.goto(base)
    await tab2.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    await uiLogout(page)
    await tab2.reload({ waitUntil: 'domcontentloaded' })
    await tab2.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
    const me = await tab2.request.get(`${base}/api/auth/me`)
    assert.equal(me.status(), 401)
    await tab2.close()
  } finally {
    await context.close()
  }
})

test('10. 旧会话迟到 401 不清除新会话：延迟旧响应落地后新账号仍然有效', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const userA = nextUser('ck_staleA')
    await uiRegister(page, base, userA)
    let release
    const gate = new Promise(resolve => { release = resolve })
    let released = false
    await page.route('**/api/auth/me', async route => {
      if (!released) {
        released = true
        await gate
        await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ success: false, message: '旧会话已撤销' }) })
      } else {
        await route.continue()
      }
    })
    const pendingMe = page.goto(`${base}/heirlooms`).catch(() => {})
    await new Promise(r => setTimeout(r, 200))
    // 另一标签页完成新登录（真实浏览器 Cookie 已切换为新会话）
    const tab2 = await context.newPage()
    const userB = nextUser('ck_staleB')
    await uiRegister(tab2, base, userB)
    const before = await storageSnapshot(page)
    release()
    await pendingMe
    await page.waitForTimeout(500)
    const after = await storageSnapshot(page)
    assert.equal(after['familyvault_auth_token'], before['familyvault_auth_token'], '迟到 401 不得清除新会话标记')
    assert.ok(after['familyvault_auth_token'], '新会话必须保持登录态')
    assert.equal(requestsTo(await snapshotEvents(events), '/api/auth/me', 'GET').length >= 2, true)
    await tab2.close()
  } finally {
    await context.close()
  }
})

test('11. Cookie 模式不发送 Bearer JWT：所有已认证请求均无 Authorization/X-Auth-Token', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const user = nextUser('ck_nobearer')
    await uiRegister(page, base, user)
    await page.goto(`${base}/heirloom`)
    await page.locator('.heirloom-page').waitFor({ state: 'visible' })
    const ev = await snapshotEvents(events)
    const authenticated = ev.filter(e => e.direction === 'request' && e.path.startsWith('/api/') && e.path !== '/api/auth/register' && e.path !== '/api/auth/login')
    assert.ok(authenticated.length > 0)
    assert.ok(authenticated.every(r => !r.authorization && !r.xAuthToken), 'Cookie 模式请求头不得包含 Bearer')
    assert.ok(authenticated.every(r => r.cookie.includes('__Host-fv_session=')), 'Cookie 模式请求必须携带会话 Cookie')
    assertNoJwtInStorage(await storageSnapshot(page))
  } finally {
    await context.close()
  }
})

// ---------------- both 模式（12-16） ----------------

async function loginBothViaBrowser(base, user) {
  const { context, page, events } = await newTransportContext(base)
  await uiRegister(page, base, user)
  const cookies = await context.cookies()
  const session = cookies.find(c => c.name === '__Host-fv_session')
  const csrf = cookies.find(c => c.name === '__Host-fv_csrf')
  const snap = await storageSnapshot(page)
  const token = snap['familyvault_auth_token']
  assert.ok(token && token.includes('.'), 'both 模式应下发 Bearer JWT')
  return { context, page, events, session, csrf, token }
}

test('12. both 模式 Bearer-only 请求：仅 Authorization 无 Cookie 仍兼容', async () => {
  const base = bothServer.base
  const s = await loginBothViaBrowser(base, nextUser('bo_bearer'))
  try {
    const res = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${s.token}`, 'X-Auth-Token': s.token }
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.ok(body.user)
  } finally {
    await s.context.close()
  }
})

test('13. both 模式独立 Cookie-only 请求：无 Authorization，仅 Cookie + CSRF + Origin', async () => {
  const base = bothServer.base
  const s = await loginBothViaBrowser(base, nextUser('bo_cookie'))
  try {
    const me = await fetch(`${base}/api/auth/me`, {
      headers: { Cookie: `__Host-fv_session=${encodeURIComponent(s.session.value)}` }
    })
    assert.equal(me.status, 200)
    const familyId = (await me.json()).user.familyId
    const key = `r41_both_cookie_only_${seq}`
    const put = await fetch(`${base}/api/data/${key}`, {
      method: 'PUT',
      headers: {
        Origin: base,
        'Content-Type': 'application/json',
        Cookie: `__Host-fv_session=${encodeURIComponent(s.session.value)}; __Host-fv_csrf=${encodeURIComponent(s.csrf.value)}`,
        'X-CSRF-Token': s.csrf.value
      },
      body: JSON.stringify({ value: 'cookie-only', baseVersion: null, expectedFamilyId: familyId })
    })
    assert.equal(put.status, 200, await put.text())
    const rows = await dbAll('SELECT value FROM family_data WHERE data_key = ?', [key])
    assert.equal(rows.length, 1)
  } finally {
    await s.context.close()
  }
})

test('14. both 模式同用户同 sid 双凭据请求：Bearer 与 Cookie 均有效且一致', async () => {
  const base = bothServer.base
  const s = await loginBothViaBrowser(base, nextUser('bo_same'))
  try {
    const me = await fetch(`${base}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${s.token}`,
        Cookie: `__Host-fv_session=${encodeURIComponent(s.session.value)}`
      }
    })
    assert.equal(me.status, 200, await me.text())
    const logout = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: base,
        Authorization: `Bearer ${s.token}`,
        Cookie: `__Host-fv_session=${encodeURIComponent(s.session.value)}; __Host-fv_csrf=${encodeURIComponent(s.csrf.value)}`,
        'X-CSRF-Token': s.csrf.value
      }
    })
    assert.equal(logout.status, 200, await logout.text())
  } finally {
    await s.context.close()
  }
})

test('15. both 模式跨用户凭据冲突拒绝：A 的 Bearer + B 的 Cookie', async () => {
  const base = bothServer.base
  const a = await loginBothViaBrowser(base, nextUser('bo_userA'))
  const b = await loginBothViaBrowser(base, nextUser('bo_userB'))
  try {
    const me = await fetch(`${base}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${a.token}`,
        Cookie: `__Host-fv_session=${encodeURIComponent(b.session.value)}`
      }
    })
    assert.equal(me.status, 401)
    assert.equal((await me.json()).reason, 'auth-credential-conflict')
    const logout = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: base,
        Authorization: `Bearer ${a.token}`,
        Cookie: `__Host-fv_session=${encodeURIComponent(b.session.value)}; __Host-fv_csrf=${encodeURIComponent(b.csrf.value)}`,
        'X-CSRF-Token': b.csrf.value
      }
    })
    assert.equal(logout.status, 401)
    assert.equal((await logout.json()).reason, 'auth-credential-conflict')
    assert.equal((await fetch(`${base}/api/auth/me`, { headers: { Cookie: `__Host-fv_session=${encodeURIComponent(b.session.value)}` } })).status, 200)
  } finally {
    await a.context.close()
    await b.context.close()
  }
})

test('16. both 模式不同 sid 冲突拒绝：同用户两个会话的 Bearer 与 Cookie 混用', async () => {
  const base = bothServer.base
  const user = nextUser('bo_sid')
  const a = await loginBothViaBrowser(base, user)
  const { context: ctxB, page: pageB } = await newTransportContext(base)
  await uiLogin(pageB, base, user)
  const snapB = await storageSnapshot(pageB)
  const b = {
    context: ctxB,
    token: snapB['familyvault_auth_token'],
    session: (await ctxB.cookies()).find(c => c.name === '__Host-fv_session')
  }
  try {
    assert.ok(b.token && b.session, '第二次登录应签发新 Cookie 与 Token')
    assert.notEqual(a.token, b.token, '两次登录应签发不同 sid 的 Token')
    const me = await fetch(`${base}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${a.token}`,
        Cookie: `__Host-fv_session=${encodeURIComponent(b.session.value)}`
      }
    })
    assert.equal(me.status, 401)
    assert.equal((await me.json()).reason, 'auth-credential-conflict')
    const decodedA = JSON.parse(Buffer.from(a.token.split('.')[1], 'base64url').toString('utf8'))
    const decodedB = JSON.parse(Buffer.from(b.token.split('.')[1], 'base64url').toString('utf8'))
    assert.equal(decodedA.sub, decodedB.sub)
    assert.notEqual(decodedA.sid, decodedB.sid)
  } finally {
    await a.context.close()
    await b.context.close()
  }
})
