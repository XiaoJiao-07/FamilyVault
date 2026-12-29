// 第四十一阶段任务六：CSRF 令牌生命周期契约与多标签页并发（10 项，真实浏览器）
// 契约：POST /api/auth/csrf/rotate 在 Cookie 认证下校验旧 CSRF 双提交与 Origin，
// 仅重签 __Host-fv_csrf Cookie，绝不触碰会话 Cookie 或 auth_sessions；
// 多标签页通过共享 CSRF Cookie 自动保持一致，轮换失败不清除有效会话。

import test from 'node:test'
import assert from 'node:assert/strict'
import { startHttpsTestServer } from './tls-test-server.mjs'
import {
  assertDistBuilt, newTransportContext, snapshotEvents, uiRegister, uiLogin,
  uiLogout, storageSnapshot, assertCookieAttributes, requestsTo, closeBrowser
} from './auth-transport-helper.mjs'

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
assertDistBuilt()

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

async function loggedIn(tag) {
  const ctx = await newTransportContext(server.base)
  const user = await newUser(tag)
  await uiRegister(ctx.page, server.base, user)
  const cookies = await ctx.context.cookies()
  const { session, csrf } = assertCookieAttributes(cookies)
  const me = await (await fetch(`${server.base}/api/auth/me`, {
    headers: { Cookie: `__Host-fv_session=${encodeURIComponent(session.value)}` }
  })).json()
  user.familyId = me.user.familyId
  return { ...ctx, user, session, csrf }
}

async function browserWrite(page, key, value, csrf, { omitCsrf = false, expectedFamilyId } = {}) {
  return page.evaluate(async ({ key, value, csrf, omitCsrf, expectedFamilyId }) => {
    let fid = expectedFamilyId
    if (fid === undefined) {
      const me = await (await fetch('/api/auth/me', { credentials: 'include' })).json()
      fid = me?.user?.familyId
    }
    const headers = { 'Content-Type': 'application/json' }
    if (!omitCsrf && csrf) headers['X-CSRF-Token'] = csrf
    const res = await fetch(`/api/data/${key}`, {
      method: 'PUT', credentials: 'include', headers,
      body: JSON.stringify({ value, baseVersion: null, expectedFamilyId: fid })
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }, { key, value, csrf, omitCsrf, expectedFamilyId })
}

async function browserRotate(page, csrf, { omitCsrf = false } = {}) {
  return page.evaluate(async ({ csrf, omitCsrf }) => {
    const headers = {}
    if (!omitCsrf && csrf) headers['X-CSRF-Token'] = csrf
    const res = await fetch('/api/auth/csrf/rotate', {
      method: 'POST', credentials: 'include', headers, body: '{}'
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }, { csrf, omitCsrf })
}

test('1. 登录后签发 CSRF 令牌：响应体与非 HttpOnly Cookie 一致', async () => {
  const s = await loggedIn('r41_csrf_issue')
  try {
    assert.equal(s.csrf.httpOnly, false)
    assert.ok(s.csrf.value.length >= 64)
    const snap = await storageSnapshot(s.page)
    assert.equal(snap['familyvault_csrf_token'], s.csrf.value)
    assert.equal(snap['familyvault_csrf_cookie_name'], '__Host-fv_csrf')
    const ev = await snapshotEvents(s.events)
    const reg = ev.find(e => e.direction === 'response' && e.path === '/api/auth/register')
    assert.ok(reg && reg.setCookies.some(l => l.startsWith('__Host-fv_csrf=')))
  } finally { await s.context.close() }
})

test('2. 令牌与会话 Cookie 分离：值不同、HttpOnly 属性不同', async () => {
  const s = await loggedIn('r41_csrf_sep')
  try {
    assert.equal(s.session.httpOnly, true)
    assert.equal(s.csrf.httpOnly, false)
    assert.notEqual(s.session.value, s.csrf.value)
    assert.ok(s.session.value.includes('.'), '会话 Cookie 为 JWT')
    assert.doesNotMatch(s.csrf.value, /\./, 'CSRF Cookie 为 256 位随机十六进制')
  } finally { await s.context.close() }
})

test('3. 令牌缺失或错误时写操作被拒绝', async () => {
  const s = await loggedIn('r41_csrf_reject')
  try {
    const key = `r41_csrf_contract_${seq}`
    const missing = await browserWrite(s.page, key, 'no', '', { omitCsrf: true })
    assert.equal(missing.status, 403)
    assert.equal(missing.body.reason, 'csrf-token-missing')
    const wrong = await browserWrite(s.page, key, 'no', 'a'.repeat(64))
    assert.equal(wrong.status, 403)
    assert.equal(wrong.body.reason, 'csrf-token-invalid')
    assert.equal((await dbAll('SELECT value FROM family_data WHERE data_key = ?', [key])).length, 0)
  } finally { await s.context.close() }
})

test('4. 令牌轮换后旧令牌不能继续使用，新令牌可正常写入', async () => {
  const s = await loggedIn('r41_csrf_rot')
  try {
    const oldToken = s.csrf.value
    const rot = await browserRotate(s.page, oldToken)
    assert.equal(rot.status, 200, JSON.stringify(rot.body))
    assert.equal(rot.body.rotated, true)
    assert.ok(rot.body.csrfToken && rot.body.csrfToken !== oldToken)
    const current = (await s.context.cookies()).find(c => c.name === '__Host-fv_csrf')
    assert.equal(current.value, rot.body.csrfToken)
    const oldWrite = await browserWrite(s.page, `r41_old_${seq}`, 'no', oldToken)
    assert.equal(oldWrite.status, 403)
    assert.equal(oldWrite.body.reason, 'csrf-token-invalid')
    const newWrite = await browserWrite(s.page, `r41_new_${seq}`, 'yes', rot.body.csrfToken)
    assert.equal(newWrite.status, 200, JSON.stringify(newWrite.body))
  } finally { await s.context.close() }
})

test('5. 轮换失败时不能错误地清除有效会话', async () => {
  const s = await loggedIn('r41_csrf_fail')
  try {
    const fail = await browserRotate(s.page, 'b'.repeat(64))
    assert.equal(fail.status, 403)
    assert.equal(fail.body.reason, 'csrf-token-invalid')
    const cookies = await s.context.cookies()
    assertCookieAttributes(cookies)
    const me = await s.page.evaluate(async () => (await fetch('/api/auth/me', { credentials: 'include' })).status)
    assert.equal(me, 200, '轮换失败不得清除有效会话')
  } finally { await s.context.close() }
})

test('6. 多标签页收到轮换状态后保持一致', async () => {
  const s = await loggedIn('r41_csrf_tabs')
  try {
    const tab2 = await s.context.newPage()
    await tab2.goto(server.base)
    await tab2.getByText(`当前用户：${s.user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    const rot = await browserRotate(s.page, s.csrf.value)
    assert.equal(rot.status, 200)
    const tab2Cookie = (await s.context.cookies()).find(c => c.name === '__Host-fv_csrf').value
    assert.equal(tab2Cookie, rot.body.csrfToken, '共享 CSRF Cookie 必须在另一标签页同步')
    const tab2Write = await browserWrite(tab2, `r41_tab2_${seq}`, 'rotated', tab2Cookie)
    assert.equal(tab2Write.status, 200, JSON.stringify(tab2Write.body))
    await tab2.close()
  } finally { await s.context.close() }
})

test('7. 一个标签页退出后，其他标签页旧会话失效', async () => {
  const s = await loggedIn('r41_csrf_logout')
  try {
    const tab2 = await s.context.newPage()
    await tab2.goto(server.base)
    await tab2.getByText(`当前用户：${s.user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    await s.page.goto(server.base)
    await uiLogout(s.page)
    const tab2Me = await tab2.evaluate(async () => (await fetch('/api/auth/me', { credentials: 'include' })).status)
    assert.equal(tab2Me, 401)
    await tab2.reload({ waitUntil: 'domcontentloaded' })
    await tab2.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
    await tab2.close()
  } finally { await s.context.close() }
})

test('8. 两个标签页同时发起写操作不会串家庭', async () => {
  const a = await loggedIn('r41_concA')
  const b = await loggedIn('r41_concB')
  try {
    const key = `r41_concurrent_${seq}`
    const [ra, rb] = await Promise.all([
      browserWrite(a.page, key, `value-A-${seq}`, a.csrf.value),
      browserWrite(b.page, key, `value-B-${seq}`, b.csrf.value)
    ])
    assert.equal(ra.status, 200, JSON.stringify(ra.body))
    assert.equal(rb.status, 200, JSON.stringify(rb.body))
    const rows = await dbAll('SELECT family_id, value FROM family_data WHERE data_key = ?', [key])
    assert.equal(rows.length, 2)
    assert.ok(rows.some(r => Number(r.family_id) === a.user.familyId && String(r.value).includes(`value-A-${seq}`)))
    assert.ok(rows.some(r => Number(r.family_id) === b.user.familyId && String(r.value).includes(`value-B-${seq}`)))
  } finally {
    await a.context.close()
    await b.context.close()
  }
})

test('9. 一个标签页切换账号，另一个标签页的旧请求不得污染新账号', async () => {
  const s = await loggedIn('r41_switchA')
  try {
    const key = `r41_switch_${seq}`
    // 延迟 tab1 的旧写请求；同时另一标签页完成 B 账号注册与写入
    let release
    const gate = new Promise(resolve => { release = resolve })
    await s.page.route('**/api/data/' + key, async route => {
      await gate
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ success: false, message: '旧会话已失效' }) })
    })
    const pending = browserWrite(s.page, key, 'A-POLLUTION', s.csrf.value)
    const tab2 = await s.context.newPage()
    const userB = await newUser('r41_switchB')
    await uiRegister(tab2, server.base, userB)
    userB.familyId = Number((await storageSnapshot(tab2))['familyvault__active_family'])
    const bCsrf = (await s.context.cookies()).find(c => c.name === '__Host-fv_csrf').value
    const bWrite = await browserWrite(tab2, key, 'B-CLEAN', bCsrf)
    assert.equal(bWrite.status, 200)
    release()
    assert.equal((await pending).status, 401)
    const rows = await dbAll('SELECT family_id, value FROM family_data WHERE data_key = ?', [key])
    assert.equal(rows.length, 1)
    assert.equal(Number(rows[0].family_id), userB.familyId)
    assert.ok(String(rows[0].value).includes('B-CLEAN'))
    assert.equal(String(rows[0].value).includes('A-POLLUTION'), false)
    await tab2.close()
  } finally { await s.context.close() }
})

test('10. 旧响应不得覆盖新会话的 CSRF 状态', async () => {
  const s = await loggedIn('r41_staleRotA')
  try {
    let release
    const gate = new Promise(resolve => { release = resolve })
    await s.page.route('**/api/auth/csrf/rotate', async route => {
      await gate
      // 模拟旧会话 A 的迟到 401 响应（无 Set-Cookie）
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ success: false, message: '旧会话已失效' }) })
    })
    const pendingRot = browserRotate(s.page, s.csrf.value)
    const tab2 = await s.context.newPage()
    const userB = await newUser('r41_staleRotB')
    await uiRegister(tab2, server.base, userB)
    const bCsrfBefore = (await s.context.cookies()).find(c => c.name === '__Host-fv_csrf').value
    const bSessionBefore = (await s.context.cookies()).find(c => c.name === '__Host-fv_session').value
    release()
    const oldRot = await pendingRot
    assert.equal(oldRot.status, 401)
    const cookiesAfter = await s.context.cookies()
    assert.equal(cookiesAfter.find(c => c.name === '__Host-fv_csrf').value, bCsrfBefore, 'B 的 CSRF Cookie 不得被旧响应覆盖')
    assert.equal(cookiesAfter.find(c => c.name === '__Host-fv_session').value, bSessionBefore, 'B 的会话 Cookie 不得被旧响应覆盖')
    const bWrite = await browserWrite(tab2, `r41_b_after_${seq}`, 'clean', bCsrfBefore)
    assert.equal(bWrite.status, 200, JSON.stringify(bWrite.body))
    await tab2.close()
  } finally { await s.context.close() }
})
