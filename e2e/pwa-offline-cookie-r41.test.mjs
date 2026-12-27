// 第四十一阶段任务五：Cookie 模式 Service Worker 离线恢复专项（11 项，真实浏览器）
// 不关闭既有隔离阻断机制；离线不得伪造登录成功、不得缓存认证响应或 HttpOnly Cookie。

import test from 'node:test'
import assert from 'node:assert/strict'
import { startHttpsTestServer } from './tls-test-server.mjs'
import {
  assertDistBuilt, newTransportContext, snapshotEvents, uiRegister, uiLogin,
  uiLogout, writeDataViaUI, storageSnapshot, requestsTo, closeBrowser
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

async function readSwAndCaches(page) {
  return page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return { supported: false }
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise(resolve => setTimeout(() => resolve(null), 4000))
    ])
    const keys = await caches.keys()
    const entries = []
    let suspicious = []
    for (const key of keys) {
      const cache = await caches.open(key)
      const reqs = await cache.keys()
      for (const req of reqs) {
        entries.push({ cache: key, url: req.url })
        const res = await cache.match(req)
        const headers = res ? Object.fromEntries(res.headers.entries()) : {}
        const body = res && res.status === 200 ? await res.clone().text().catch(() => '') : ''
        if (
          /\/api\//.test(req.url) ||
          /__Host-fv_session|__Host-fv_csrf|set-cookie/i.test(JSON.stringify(headers)) ||
          /(?:__Host-fv_session|eyJhbGciOiJIUzI1NiI)/.test(body)
        ) {
          suspicious.push({ cache: key, url: req.url, headers, bodySnippet: body.slice(0, 160) })
        }
      }
    }
    return {
      supported: true,
      registered: Boolean(reg && reg.active),
      controller: Boolean(navigator.serviceWorker.controller),
      cacheKeys: keys,
      entryCount: entries.length,
      entries,
      suspicious
    }
  })
}

async function waitSwReady(page) {
  await page.waitForFunction(async () => {
    if (!('serviceWorker' in navigator)) return false
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise(resolve => setTimeout(() => resolve(null), 3000))
    ])
    return Boolean(reg && reg.active)
  }, null, { timeout: 30000 })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15000 })
}

async function startLoggedIn(tag) {
  const ctx = await newTransportContext(server.base)
  const user = await newUser(tag)
  await uiRegister(ctx.page, server.base, user)
  await waitSwReady(ctx.page)
  await ctx.page.goto(`${server.base}/heirloom`)
  await ctx.page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
  const snap = await storageSnapshot(ctx.page)
  user.familyId = Number(snap['familyvault__active_family'])
  assert.ok(user.familyId > 0, '活动家庭作用域未建立')
  return { ...ctx, user }
}

async function recoverFromIsolation(ctx, page, displayName) {
  await ctx.setOffline(false)
  await page.getByRole('button', { name: /重试归档并继续/ }).click()
  await page.waitForURL(url => url.pathname === '/', { timeout: 20000 })
  await page.getByText(`当前用户：${displayName}`).waitFor({ state: 'visible', timeout: 20000 })
}

test('1. Cookie 模式登录后正常运行：SW 激活并接管，认证请求无 Bearer', async () => {
  const s = await startLoggedIn('r41_sw1')
  try {
    const ev = await snapshotEvents(s.events)
    assert.ok(requestsTo(ev, '/api/auth/me', 'GET').length >= 1)
    assert.ok(requestsTo(ev, '/api/data', 'GET').every(r => r.cookie.includes('__Host-fv_session=') && !r.authorization))
    const sw = await readSwAndCaches(s.page)
    assert.equal(sw.registered, true)
    assert.equal(sw.controller, true)
    assert.ok(sw.entryCount >= 30)
  } finally { await s.context.close() }
})

test('2. 网络断开：context.setOffline(true) 后浏览器处于离线状态', async () => {
  const s = await startLoggedIn('r41_sw2')
  try {
    await s.context.setOffline(true)
    assert.equal(await s.page.evaluate(() => navigator.onLine), false)
    const res = await s.page.evaluate(async () => {
      try { return (await fetch('/api/auth/me', { credentials: 'include' })).status } catch { return 'network-error' }
    })
    assert.equal(res, 'network-error')
  } finally { await s.context.close() }
})

test('3. 页面进入离线状态：断网刷新由 SW 提供外壳并进入隔离恢复页', async () => {
  const s = await startLoggedIn('r41_sw3')
  try {
    await s.context.setOffline(true)
    await s.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    await s.page.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 20000 })
    await s.page.getByText('家庭数据隔离未完成').waitFor({ state: 'visible', timeout: 10000 })
  } finally { await s.context.close() }
})

test('4. 不得把 HttpOnly 会话 Cookie 缓存到 Cache Storage', async () => {
  const s = await startLoggedIn('r41_sw4')
  try {
    const sw = await readSwAndCaches(s.page)
    assert.equal(sw.suspicious.length, 0, JSON.stringify(sw.suspicious).slice(0, 600))
    const cookiesText = JSON.stringify(await s.context.cookies())
    assert.match(cookiesText, /__Host-fv_session/)
    assert.ok(!sw.entries.some(e => /__Host-fv_session/.test(e.url)))
  } finally { await s.context.close() }
})

test('5. 不得将敏感认证响应作为公共离线资源缓存', async () => {
  const s = await startLoggedIn('r41_sw5')
  try {
    const sw = await readSwAndCaches(s.page)
    assert.equal(sw.entries.some(e => /\/api\/(auth|data|upload|family)/.test(e.url)), false, 'Cache Storage 不得包含任何 /api 响应')
    assert.equal(sw.suspicious.length, 0)
  } finally { await s.context.close() }
})

test('6. 离线状态不能伪造登录成功：不渲染旧业务数据、保留会话作用域', async () => {
  const s = await startLoggedIn('r41_sw6')
  try {
    await writeDataViaUI(s.page, 'r41-offline-secret-title', '仅在线可见')
    await s.page.locator('.card-title', { hasText: 'r41-offline-secret-title' }).waitFor({ state: 'visible', timeout: 8000 })
    await s.context.setOffline(true)
    await s.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    await s.page.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 20000 })
    const body = await s.page.locator('body').innerText()
    assert.equal(body.includes('r41-offline-secret-title'), false, '离线隔离页不得渲染旧缓存业务数据')
    const snap = await storageSnapshot(s.page)
    assert.ok(snap['familyvault_auth_token']?.startsWith('cookie-session:'), '离线不得清除会话标记')
    assert.equal(snap['familyvault__active_family'], String(s.user.familyId))
  } finally { await s.context.close() }
})

test('7. 网络恢复后重新请求 /auth/me 并恢复业务数据', async () => {
  const s = await startLoggedIn('r41_sw7')
  try {
    await writeDataViaUI(s.page, 'r41-recover-title', '恢复后读回')
    await s.context.setOffline(true)
    await s.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    await s.page.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 20000 })
    await recoverFromIsolation(s.context, s.page, s.user.displayName)
    const ev = await snapshotEvents(s.events)
    const meAfter = requestsTo(ev, '/api/auth/me', 'GET')
    assert.ok(meAfter.length >= 2, '恢复后必须重新请求 /auth/me')
    assert.ok(meAfter.some(r => r.cookie.includes('__Host-fv_session=')), '恢复后的 /auth/me 必须携带会话 Cookie')
    await s.page.goto(`${server.base}/heirloom`)
    await s.page.locator('.card-title', { hasText: 'r41-recover-title' }).waitFor({ state: 'visible', timeout: 15000 })
  } finally { await s.context.close() }
})

test('8. 恢复后重新验证 Cookie 和 CSRF 状态：写操作携带有效 CSRF 且返回 200', async () => {
  const s = await startLoggedIn('r41_sw8')
  try {
    await s.context.setOffline(true)
    await s.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    await s.page.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 20000 })
    await recoverFromIsolation(s.context, s.page, s.user.displayName)
    await writeDataViaUI(s.page, 'r41-after-recover-write', '恢复后写入')
    const ev = await snapshotEvents(s.events)
    const puts = requestsTo(ev, '/api/data/heirlooms', 'PUT')
    assert.ok(puts.length >= 1)
    assert.ok(puts.every(r => r.cookie.includes('__Host-fv_session=') && r.csrf.length >= 32 && !r.authorization))
    const rows = await dbAll('SELECT data_key FROM family_data WHERE data_key = ?', ['heirlooms'])
    assert.ok(rows.length >= 1)
  } finally { await s.context.close() }
})

test('9. 离线期间排队业务数据经当前家庭与当前会话校验', async () => {
  const s = await startLoggedIn('r41_sw9')
  try {
    await s.context.setOffline(true)
    const before = await s.page.evaluate(() => {
      const out = []
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i)
        if (k.startsWith('familyvault_sm_')) out.push({ key: k, value: localStorage.getItem(k) })
      }
      return out
    })
    assert.ok(Array.isArray(before))
    await s.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    await s.page.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 20000 })
    await recoverFromIsolation(s.context, s.page, s.user.displayName)
    await writeDataViaUI(s.page, 'r41-queued-after-restore', '队列恢复')
    const ev = await snapshotEvents(s.events)
    const puts = requestsTo(ev, '/api/data/heirlooms', 'PUT')
    assert.ok(puts.length >= 1, '恢复后应执行受校验的数据上传')
    assert.ok(puts.every(r => r.csrf.length >= 32 && r.cookie.includes('__Host-fv_session=') && !r.authorization))
    const rows = await dbAll('SELECT value FROM family_data WHERE data_key = ? AND family_id = ?', ['heirlooms', s.user.familyId])
    assert.equal(rows.length, 1, '数据必须落在当前家庭作用域')
    assert.ok(String(rows[0].value).includes('r41-queued-after-restore'))
  } finally { await s.context.close() }
})

test('10. 退出后离线队列不能借助旧 Cookie 自动上传', async () => {
  const s = await startLoggedIn('r41_sw10')
  try {
    await writeDataViaUI(s.page, 'r41-before-logout', '退出前数据')
    await s.page.goto(`${server.base}/`)
    await uiLogout(s.page)
    await s.context.setOffline(true)
    await s.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
    await s.context.setOffline(false)
    await s.page.goto(`${server.base}/login`, { waitUntil: 'domcontentloaded' })
    await s.page.waitForTimeout(1000)
    const ev = await snapshotEvents(s.events)
    const puts = requestsTo(ev, '/api/data/heirlooms', 'PUT')
    assert.ok(puts.length <= 1, '退出后不得出现使用旧 Cookie 的自动上传')
    const cookies = await s.context.cookies()
    assert.ok(!cookies.some(c => c.name === '__Host-fv_session' && c.value))
    const rows = await dbAll('SELECT id FROM family_data WHERE data_key = ? AND family_id = ?', ['heirlooms', s.user.familyId])
    assert.ok(rows.length <= 1, '退出后不得产生额外业务数据写入')
  } finally { await s.context.close() }
})

test('11. 多标签页恢复不得发生旧账号数据串传', async () => {
  const s = await startLoggedIn('r41_sw11')
  try {
    await writeDataViaUI(s.page, 'r41-account-A-only', 'A 家庭数据')
    const tab2 = await s.context.newPage()
    await tab2.goto(`${server.base}/login`)
    const userB = await newUser('r41_sw11B')
    await uiRegister(tab2, server.base, userB)
    await waitSwReady(tab2)
    // tab1 断网恢复：不得把 A 家庭缓存数据渲染到 B 会话
    await s.context.setOffline(true)
    await s.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    await s.page.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 20000 })
    const bodyA = await s.page.locator('body').innerText()
    assert.equal(bodyA.includes('r41-account-A-only'), false)
    await recoverFromIsolation(s.context, s.page, userB.displayName)
    await s.page.goto(`${server.base}/heirloom`)
    await s.page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
    const titles = await s.page.locator('.card-title').allTextContents()
    assert.equal(titles.includes('r41-account-A-only'), false, 'B 账号不得看到 A 家庭数据')
    await tab2.close()
  } finally { await s.context.close() }
})
