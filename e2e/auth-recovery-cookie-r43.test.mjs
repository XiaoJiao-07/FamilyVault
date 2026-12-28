// 第四十三阶段任务五：Cookie 模式客户端认证异常恢复真实浏览器 E2E（Playwright）
//
// 覆盖：
// 1. Cookie 被系统清理（context.clearCookies）后刷新：优雅回到登录页，清理本地会话标记/用户/CSRF 元数据，
//    归档旧家庭作用域，且登录页稳定后不再产生 401 请求循环；
// 2. 前台/后台唤醒时 Cookie 被清理（不刷新页面，仅 visibilitychange 触发恢复复核）：回到登录页且无循环；
// 3. 账号切换（A 退出 → B 注册/登录）：B 不继承 A 的家庭数据，A 数据只在归档中；
// 4. 网络中断/恢复与后台唤醒：离线不误清本地会话，恢复在线后继续有效；后台期间服务端会话被撤销时
//    唤醒复核 401 → 清理并回登录页，且无重复 401 循环。
//
// 说明：Cookie 清理使用 Playwright context.clearCookies() 模拟系统/浏览器回收 Cookie 存储（包含 HttpOnly 会话 Cookie
// 与非 HttpOnly CSRF Cookie）；服务端仍为真实生产安全配置（Secure/SameSite=Lax/__Host-/Origin/CSRF）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { startHttpsTestServer } from './tls-test-server.mjs'
import {
  assertDistBuilt, newTransportContext, snapshotEvents, uiRegister, uiLogout,
  storageSnapshot, assertNoJwtInStorage, writeDataViaUI, requestsTo, closeBrowser
} from './auth-transport-helper.mjs'

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
assertDistBuilt()

let cookieServer

test.before(async () => {
  cookieServer = await startHttpsTestServer({ mode: 'cookie', port: 0 })
})

test.after(async () => {
  await closeBrowser()
  if (cookieServer) await cookieServer.close()
})

let seq = 0
function nextUser(tag) {
  seq += 1
  return {
    username: `${tag}_${seq}_${process.pid}`.slice(0, 20),
    displayName: `${tag}${seq}`,
    password: 'r43-pass-123'
  }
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

function count401(events) {
  return events.filter(e => e.direction === 'response' && e.status === 401).length
}

test('1. Cookie 被系统清理后刷新：回登录页、清理本地会话与旧 CSRF 元数据、归档旧作用域，无 401 循环', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const user = nextUser('r43_clear')
    await uiRegister(page, base, user)
    await writeDataViaUI(page, 'R43清理前传家宝')
    const before = await storageSnapshot(page)
    assert.equal(before['familyvault_auth_transport'], 'cookie')
    assert.ok(before['familyvault_auth_token'] && before['familyvault_auth_token'].startsWith('cookie-session:'))
    assert.ok(before['familyvault_csrf_token'])

    // 模拟系统/浏览器清理 Cookie 存储（HttpOnly 会话与 CSRF Cookie 一并消失，localStorage 残留）
    await context.clearCookies()
    assert.equal((await context.cookies()).length, 0)

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
    await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })

    const after = await storageSnapshot(page)
    assert.equal(after['familyvault_auth_token'], undefined, '本地会话标记必须清理')
    assert.equal(after['familyvault_current_user'], undefined, '本地用户必须清理')
    assert.equal(after['familyvault_csrf_token'], undefined, '旧 CSRF 令牌必须清理')
    assert.equal(after['familyvault_csrf_cookie_name'], undefined, '旧 CSRF Cookie 名必须清理')
    assert.equal(after['familyvault_auth_transport'], undefined, '旧传输模式元数据必须清理')
    assert.equal(after['familyvault__active_family'], undefined, '活动家庭指针必须清理')
    const archives = Object.keys(after).filter(k => k.startsWith('familyvault__archive_'))
    assert.ok(archives.length >= 1, '旧家庭作用域必须归档保留而非删除')
    assert.ok(String(after[archives[0]]).includes('R43清理前传家宝'), '归档中应保留旧家庭数据')
    assertNoJwtInStorage(after)

    const ev = await snapshotEvents(events)
    assert.ok(requestsTo(ev, '/api/auth/me', 'GET').length >= 1)
    assert.ok(count401(ev) >= 1, '应真实收到至少一次 401')
    const totalAtLogin = (await snapshotEvents(events)).length
    const count401AtLogin = count401(await snapshotEvents(events))
    await page.waitForTimeout(1500)
    const stable = await snapshotEvents(events)
    assert.equal(stable.length, totalAtLogin, '登录页稳定后不得继续产生 API 请求（无 401 循环）')
    assert.equal(count401(stable), count401AtLogin)
    assert.equal(page.url().endsWith('/login'), true)
  } finally {
    await context.close()
  }
})

test('2. 后台唤醒时 Cookie 已被系统清理（不刷新页面）：会话复核回登录页，旧元数据清理且无循环', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const user = nextUser('r43_wake')
    await uiRegister(page, base, user)
    await context.clearCookies()
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })

    const snap = await storageSnapshot(page)
    assert.equal(snap['familyvault_auth_token'], undefined)
    assert.equal(snap['familyvault_current_user'], undefined)
    assert.equal(snap['familyvault_csrf_token'], undefined)
    assert.equal(snap['familyvault_auth_transport'], undefined)
    assert.equal(snap['familyvault__active_family'], undefined)
    assert.ok(Object.keys(snap).some(k => k.startsWith('familyvault__archive_')), '旧作用域应归档')
    assertNoJwtInStorage(snap)

    const ev = await snapshotEvents(events)
    assert.ok(requestsTo(ev, '/api/auth/me', 'GET').length >= 2, '唤醒应触发一次真实 /auth/me 复核')
    assert.ok(count401(ev) >= 1)
    const totalAtLogin = (await snapshotEvents(events)).length
    await page.waitForTimeout(1500)
    assert.equal((await snapshotEvents(events)).length, totalAtLogin, '唤醒失败后不得陷入 401 循环')
  } finally {
    await context.close()
  }
})

test('3. Cookie 模式账号切换：A 退出后 B 注册登录，不继承 A 的家庭数据与元数据', async () => {
  const base = cookieServer.base
  const { context, page } = await newTransportContext(base)
  try {
    const userA = nextUser('r43_swA')
    const userB = nextUser('r43_swB')
    const titleA = `R43-A-${seq}-传家宝`
    await uiRegister(page, base, userA)
    await writeDataViaUI(page, titleA)
    const snapA = await storageSnapshot(page)
    const familyA = snapA['familyvault__active_family']
    assert.ok(familyA)

    await page.goto(base)
    await page.getByText(`当前用户：${userA.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    await uiLogout(page)
    // B 注册（全新账号）
    await uiRegister(page, base, userB)
    await page.goto(`${base}/heirloom`)
    await page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForTimeout(400)
    const bodyText = await page.locator('body').innerText()
    assert.equal(bodyText.includes(titleA), false, 'B 页面不得显示 A 的传家宝')

    const snapB = await storageSnapshot(page)
    const familyB = snapB['familyvault__active_family']
    assert.ok(familyB)
    assert.notEqual(familyB, familyA, '活动家庭必须切换为 B 的家庭')
    assert.match(snapB['familyvault_auth_token'], /^cookie-session:/)
    assert.ok(snapB['familyvault_csrf_token'])
    assertNoJwtInStorage(snapB)
    for (const [k, v] of Object.entries(snapB)) {
      if (k.startsWith('familyvault__archive_')) continue
      assert.equal(String(v).includes(titleA), false, `非归档键 ${k} 不得包含 A 的数据`)
    }
    const archives = Object.keys(snapB).filter(k => k.startsWith('familyvault__archive_'))
    assert.ok(archives.length >= 1)
    assert.ok(archives.some(k => String(snapB[k]).includes(titleA)), 'A 的数据必须保留在归档中')
    // CSRF 元数据必须与当前 B 的 CSRF Cookie 一致
    const csrfCookie = (await context.cookies()).find(c => c.name === '__Host-fv_csrf')
    assert.ok(csrfCookie)
    assert.equal(snapB['familyvault_csrf_token'], csrfCookie.value, '本地 CSRF 令牌必须为 B 的当前令牌')
  } finally {
    await context.close()
  }
})

test('4. 网络中断/恢复与后台唤醒：离线不误清会话，恢复后保持登录；后台会话被撤销时唤醒回登录页且无循环', async () => {
  const base = cookieServer.base
  const { context, page, events } = await newTransportContext(base)
  try {
    const user = nextUser('r43_net')
    await uiRegister(page, base, user)
    const before = await storageSnapshot(page)
    const marker = before['familyvault_auth_token']
    const csrf = before['familyvault_csrf_token']

    // 离线 + 后台唤醒复核：网络错误不得清除本地会话或跳转
    await context.setOffline(true)
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await page.waitForTimeout(800)
    assert.equal(new URL(page.url()).pathname, '/', '离线唤醒不得误跳登录页/阻断页')
    const offlineSnap = await storageSnapshot(page)
    assert.equal(offlineSnap['familyvault_auth_token'], marker)
    assert.equal(offlineSnap['familyvault_csrf_token'], csrf)
    assert.equal(offlineSnap['familyvault__active_family'], before['familyvault__active_family'])
    assert.equal(Object.keys(offlineSnap).filter(k => k.startsWith('familyvault__archive_')).length, 0, '离线不应归档旧作用域')

    // 恢复网络：会话保持有效，不出现错误认证状态
    await context.setOffline(false)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForTimeout(600)
    assert.equal(new URL(page.url()).pathname, '/')
    const onlineSnap = await storageSnapshot(page)
    assert.equal(onlineSnap['familyvault_auth_token'], marker)
    assert.equal(onlineSnap['familyvault_csrf_token'], csrf)

    // 服务端撤销当前用户全部会话（模拟后台期间会话失效），浏览器仍保留 Cookie 与本地标记
    await dbAll("UPDATE auth_sessions SET revoked_at = datetime('now') WHERE user_id = (SELECT id FROM users WHERE username = ?) AND revoked_at IS NULL", [user.username])
    const beforeWakeReq = (await snapshotEvents(events)).filter(e => e.direction === 'request').length
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })
    const revokedSnap = await storageSnapshot(page)
    assert.equal(revokedSnap['familyvault_auth_token'], undefined)
    assert.equal(revokedSnap['familyvault_current_user'], undefined)
    assert.equal(revokedSnap['familyvault_csrf_token'], undefined)
    assert.equal(revokedSnap['familyvault_auth_transport'], undefined)
    assert.equal(revokedSnap['familyvault__active_family'], undefined)
    assert.ok(Object.keys(revokedSnap).some(k => k.startsWith('familyvault__archive_')), '撤销后旧作用域应归档')
    const afterEv = await snapshotEvents(events)
    assert.ok(requestsTo(afterEv, '/api/auth/me', 'GET').length >= 3)
    const newRequests = afterEv.filter(e => e.direction === 'request').length - beforeWakeReq
    assert.ok(newRequests <= 2, `失效唤醒只应产生少量请求（/auth/me 一次），实际 ${newRequests}`)
    const totalAtLogin = (await snapshotEvents(events)).length
    await page.waitForTimeout(1500)
    assert.equal((await snapshotEvents(events)).length, totalAtLogin, '失效后不得继续产生请求循环')
  } finally {
    try { await context.setOffline(false) } catch { /* ignore */ }
    await context.close()
  }
})
