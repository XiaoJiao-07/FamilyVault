// 第九阶段任务 1：真实浏览器端到端验收（Playwright + 真实服务端 + 构建后的真实前端）
//
// 运行：
//   npm run build
//   E2E_BROWSER_PATH="C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" node --test e2e/release-browser-e2e.test.mjs
// CI（Linux）：安装 Playwright chromium 后默认无头运行：node --test e2e/release-browser-e2e.test.mjs
//
// 覆盖：
// 1. A 家庭存在未同步本地数据时加入 B：切换前冲刷到旧家庭 A，B 不出现 A 数据；
// 2. A 退出登录后 B 登录：旧作用域归档，B 只看到 B 数据；
// 3. 本地归档失败时阻断切换：不修改服务端 membership、不丢本地旧数据；
// 4. 页面刷新后家庭作用域恢复（切换前后均验证）；
// 5. localStorage 空间不足：退出归档失败进入隔离阻断页，旧数据保留，释放空间后重试归档恢复；
// 6. 两个家庭之间数据完全隔离（本地作用域、UI、服务端读写）。
//
// 所有数据在系统临时目录与临时数据库中创建；不触碰生产数据/媒体。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-release-browser-'))
const DIST_INDEX = path.resolve(__dirname, '../client/dist/index.html')
if (!fs.existsSync(DIST_INDEX)) {
  throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
}

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'release-browser-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'release-browser-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'release-browser-admin-password'
process.env.INITIAL_INVITATION_CODE = 'BROWSER1'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')

let server
let base
let browser
let dbModule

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

test.after(async () => {
  if (browser) await browser.close()
  if (server) await new Promise(resolve => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

let userSeq = 0
async function registerUser(prefix = 'e2e') {
  userSeq += 1
  const username = `${prefix}_${userSeq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName: username,
      password: 'browser-pass-123',
      invitationCode: 'BROWSER1'
    })
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return {
    token: body.token,
    userId: body.user.id,
    familyId: body.user.familyId,
    family: body.family,
    username,
    displayName: username
  }
}

function heirloom(id, title, content) {
  return { id, title, category: 'recipe', content, author_name: '测试家人', created_at: '2026-12-18' }
}

async function seedKey(user, key, value) {
  const res = await fetch(`${base}/api/data/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${user.token}`,
      'X-Auth-Token': user.token
    },
    body: JSON.stringify({ value, baseVersion: null, expectedFamilyId: user.familyId })
  })
  const body = await res.json()
  assert.equal(res.status, 200, `seed ${key}: ${JSON.stringify(body)}`)
  return body
}

async function apiFamily(user) {
  const res = await fetch(`${base}/api/family`, {
    headers: { Authorization: `Bearer ${user.token}`, 'X-Auth-Token': user.token }
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return body
}

function dbAll(sql, params = []) {
  return dbModule.getDatabase().then(db => {
    const stmt = db.prepare(sql)
    const rows = []
    try {
      stmt.bind(params)
      while (stmt.step()) rows.push(stmt.getAsObject())
      return rows
    } finally {
      stmt.free()
    }
  })
}

async function newPage(context) {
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
  return { page, pageErrors }
}

async function loginUI(page, user) {
  if (!page.url().startsWith(base)) {
    await page.goto(`${base}/login`)
  } else if (!page.url().includes('/login')) {
    await page.goto(`${base}/login`)
  }
  await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('#panel-login input[name="username"]').fill(user.username)
  await page.locator('#panel-login input[name="password"]').fill('browser-pass-123')
  await page.locator('#panel-login button[type="submit"]').click()
  await page.waitForURL(url => url.pathname === '/', { timeout: 15000 })
  try {
    await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
  } catch (error) {
    const bodyText = await page.locator('body').innerText().catch(() => '')
    throw new Error(`loginUI failed url=${page.url()} body=${bodyText.slice(0, 600)} original=${error.message}`)
  }
}

async function logoutUI(page) {
  await page.getByRole('button', { name: '退出', exact: true }).click()
}

async function gotoTab(page, pathname) {
  await page.goto(`${base}${pathname}`)
  await page.waitForLoadState('domcontentloaded')
}

async function heirloomTitles(page) {
  await page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
  // 等待可能的 hydrate/渲染完成：至少卡片或空状态出现
  await Promise.race([
    page.locator('.card-title').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {}),
    page.locator('.empty-state').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  ])
  return page.locator('.card-title').allTextContents()
}

async function addHeirloomUI(page, title, content) {
  await page.locator('.fab').click()
  const form = page.locator('.add-form')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  await form.locator('input[name="title"]').fill(title)
  await form.locator('textarea[name="content"]').fill(content)
  await form.locator('input[name="category"]').click()
  await page.locator('.van-picker__confirm').click()
  await page.waitForTimeout(150)
  await form.locator('button[type="submit"]').click()
  await page.locator('.card-title', { hasText: title }).waitFor({ state: 'visible', timeout: 5000 })
}

async function spaNavigateToAbout(page) {
  // 从业务页回到首页再点击「关于 FamilyVault」，保持 SPA 内存实例与待同步任务不丢失
  if (!page.url().endsWith('/')) {
    const left = page.locator('.van-nav-bar__left').first()
    if (await left.count()) {
      await left.click()
    } else {
      throw new Error(`cannot find back button on ${page.url()}`)
    }
  }
  await page.waitForURL(url => url.pathname === '/', { timeout: 10000 })
  await page.getByText('关于 FamilyVault', { exact: true }).click()
  await page.waitForURL(url => url.pathname === '/about', { timeout: 10000 })
  await page.locator('.family-name').waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForFunction(() => Boolean(document.querySelector('.family-name')?.textContent?.trim()))
}

async function clickJoinAndConfirm(page, inviteCode) {
  await page.locator('.join-row input').fill(inviteCode)
  await page.locator('.join-btn').click()
  await page.locator('.van-dialog').waitFor({ state: 'visible', timeout: 5000 })
  await page.locator('.van-dialog__confirm').click()
}

async function waitFamilyName(page, expectedName) {
  await page.waitForFunction(
    name => Boolean(document.querySelector('.family-name')?.textContent?.includes(name)),
    expectedName,
    { timeout: 20000 }
  )
}

async function markPreReload(page) {
  await page.evaluate(() => { window.__fvPreReloadMarker = true })
}

// 加入家庭成功后 AboutPage 会 window.location.reload()；等待标记随旧文档销毁且新文档渲染出目标家庭名
async function waitReloadedFamilyName(page, expectedName) {
  await page.waitForFunction(
    name => {
      const el = document.querySelector('.family-name')
      return !window.__fvPreReloadMarker && Boolean(el?.textContent?.includes(name))
    },
    expectedName,
    { timeout: 20000 }
  )
}

function lsDump(page) {
  return page.evaluate(() => {
    const out = {}
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      out[key] = localStorage.getItem(key)
    }
    return out
  })
}

test('1. A 家庭未同步数据时切换到 B：先冲刷到旧家庭 A，B 不出现 A 数据', async () => {
  const userA = await registerUser('sw_a')
  const userB = await registerUser('sw_b')
  await seedKey(userB, 'heirlooms', [heirloom(2, 'B家传家宝', 'B家的内容')])

  const context = await browser.newContext()
  const { page, pageErrors } = await newPage(context)
  try {
    await loginUI(page, userA)
    await gotoTab(page, '/heirloom')
    assert.deepEqual(await heirloomTitles(page), [])

    // 在 A 家庭页面真实添加一条本地记录；拦截 PUT 使其在网络层保持未完成
    let putStartedResolve
    let releasePut
    const putStarted = new Promise(resolve => { putStartedResolve = resolve })
    const putGate = new Promise(resolve => { releasePut = resolve })
    const putRequests = []
    await page.route('**/api/data/**', async route => {
      const request = route.request()
      if (request.method() === 'PUT') {
        let body = null
        try { body = request.postDataJSON() } catch { /* ignore */ }
        putRequests.push({ url: request.url(), body })
        putStartedResolve?.()
        await putGate
      }
      await route.continue()
    })

    await addHeirloomUI(page, 'A家未同步传家宝', 'A家的内容')
    await putStarted // 500ms 防抖已触发上传，但请求被测试持有，仍处于未同步状态

    await spaNavigateToAbout(page)
    assert.equal((await page.locator('.family-name').innerText()).trim(), userA.family.name)

    // 点击加入 B；此时 flushPending 必须等待并处理被持有的旧家庭上传
    await page.locator('.join-row input').fill(userB.family.inviteCode)
    await page.locator('.join-btn').click()
    await page.locator('.van-dialog').waitFor({ state: 'visible', timeout: 5000 })
    const joinResponse = page.waitForResponse(
      res => res.url().endsWith('/api/family/join') && res.request().method() === 'POST',
      { timeout: 15000 }
    )
    await markPreReload(page)
    await page.locator('.van-dialog__confirm').click()
    await delay(400) // 确认 joinFamilySafely 已进入 flushPending 等待旧上传
    assert.equal((await page.locator('.family-name').innerText()).trim(), userA.family.name, '旧上传未完成前不得切到 B')
    releasePut()
    const joined = await joinResponse
    assert.equal(joined.status(), 200, await joined.text())
    await waitReloadedFamilyName(page, userB.family.name)

    // 上传确实携带 A 家庭的 expectedFamilyId
    const heirloomPut = putRequests.find(r => r.url.includes('/api/data/heirlooms') && String(r.body?.expectedFamilyId) === String(userA.familyId))
    assert.ok(heirloomPut, `未观察到携带旧家庭 expectedFamilyId 的上传: ${JSON.stringify(putRequests)}`)
    assert.ok(JSON.stringify(heirloomPut.body.value).includes('A家未同步传家宝'))

    // 服务端：旧家庭 A 已收到未同步数据并保留；成员身份切到 B；归档快照包含该数据
    const rowsA = await dbAll("SELECT value FROM family_data WHERE family_id = ? AND data_key = 'heirlooms'", [userA.familyId])
    assert.equal(rowsA.length, 1)
    assert.ok(rowsA[0].value.includes('A家未同步传家宝'), '未同步数据必须先落到旧家庭 A')
    const memberships = await dbAll('SELECT family_id FROM family_memberships WHERE user_id = ?', [userA.userId])
    assert.equal(memberships[0].family_id, userB.familyId)
    const archives = await dbAll('SELECT snapshot FROM family_join_archives WHERE user_id = ? ORDER BY id DESC', [userA.userId])
    assert.equal(archives.length, 1)
    const snapshot = JSON.parse(archives[0].snapshot)
    const archivedHeirlooms = snapshot.familyData.find(row => row.data_key === 'heirlooms')
    assert.ok(archivedHeirlooms.value.includes('A家未同步传家宝'))

    // 浏览器：活动作用域为 B；A 活动键已清理，仅保留本地归档；B 命名空间只有 B 的数据
    const dump = await lsDump(page)
    assert.equal(dump.familyvault__active_family, String(userB.familyId))
    assert.equal(Object.keys(dump).some(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), false)
    const archiveKeys = Object.keys(dump).filter(k => k.startsWith(`familyvault__archive_${userA.familyId}_`))
    assert.ok(archiveKeys.length >= 1, '本地应保留旧家庭归档副本')
    assert.ok(dump[archiveKeys[0]].includes('A家未同步传家宝'))
    assert.ok(dump[`familyvault_s_${userB.familyId}_heirlooms`].includes('B家传家宝'))
    assert.equal(dump[`familyvault_s_${userB.familyId}_heirlooms`].includes('A家未同步传家宝'), false)

    await gotoTab(page, '/heirloom')
    const titles = await heirloomTitles(page)
    assert.ok(titles.includes('B家传家宝'))
    assert.equal(titles.includes('A家未同步传家宝'), false)
    assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('2. A 退出登录后 B 登录：旧作用域归档，B 只看到 B 数据', async () => {
  const userA = await registerUser('lo_a')
  const userB = await registerUser('lo_b')
  await seedKey(userA, 'heirlooms', [heirloom(1, 'A家的老菜谱', 'A家专属内容')])
  await seedKey(userB, 'heirlooms', [heirloom(2, 'B家的家训', 'B家专属内容')])

  const context = await browser.newContext()
  const { page, pageErrors } = await newPage(context)
  try {
    await loginUI(page, userA)
    await gotoTab(page, '/heirloom')
    let titles = await heirloomTitles(page)
    assert.deepEqual(titles, ['A家的老菜谱'])

    await page.locator('.van-nav-bar__left').click()
    await page.waitForURL(url => url.pathname === '/')
    await page.getByText(`当前用户：${userA.displayName}`).waitFor({ state: 'visible' })
    await logoutUI(page)
    await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })

    const afterLogout = await lsDump(page)
    assert.equal(afterLogout.familyvault__active_family ?? null, null)
    assert.equal(afterLogout.familyvault_auth_token ?? null, null)
    assert.equal(Object.keys(afterLogout).some(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), false)
    const archiveKey = Object.keys(afterLogout).find(k => k.startsWith(`familyvault__archive_${userA.familyId}_`))
    assert.ok(archiveKey, '退出登录应归档旧作用域而非删除')
    assert.ok(afterLogout[archiveKey].includes('A家的老菜谱'))

    await loginUI(page, userB)
    await gotoTab(page, '/heirloom')
    titles = await heirloomTitles(page)
    assert.deepEqual(titles, ['B家的家训'])
    const bodyText = await page.locator('body').innerText()
    assert.equal(bodyText.includes('A家的老菜谱'), false)

    const afterLoginB = await lsDump(page)
    assert.equal(afterLoginB.familyvault__active_family, String(userB.familyId))
    assert.equal(Object.keys(afterLoginB).some(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), false)
    assert.ok(afterLoginB[`familyvault_s_${userB.familyId}_heirlooms`].includes('B家的家训'))
    assert.equal(afterLoginB[`familyvault_s_${userB.familyId}_heirlooms`].includes('A家的老菜谱'), false)
    assert.ok(Object.keys(afterLoginB).some(k => k.startsWith(`familyvault__archive_${userA.familyId}_`)), 'A 的本地归档仍保留')
    assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('3. 本地归档失败时阻断切换：不调用服务端 join、成员身份与旧数据不变', async () => {
  const userA = await registerUser('af_a')
  const userB = await registerUser('af_b')
  await seedKey(userA, 'heirlooms', [heirloom(1, 'A家的旧物', '归档失败也不能丢')])

  const context = await browser.newContext()
  const { page, pageErrors } = await newPage(context)
  try {
    await loginUI(page, userA)
    await gotoTab(page, '/about')
    await waitFamilyName(page, userA.family.name)

    // 模拟 localStorage 配额不足/写入失败：只让归档键写入失败
    await page.evaluate(() => {
      const original = Storage.prototype.setItem
      window.__fvOriginalSetItem = original
      Storage.prototype.setItem = function setItem(key, value) {
        if (String(key).startsWith('familyvault__archive_')) {
          throw new DOMException('QuotaExceededError: simulated archive failure', 'QuotaExceededError')
        }
        return original.call(this, key, value)
      }
    })

    await page.locator('.join-row input').fill(userB.family.inviteCode)
    await page.locator('.join-btn').click()
    await page.locator('.van-dialog').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('.van-dialog__confirm').click()
    await page.getByText(/本地归档旧家庭数据失败/).first().waitFor({ state: 'visible', timeout: 5000 })
    await delay(300)

    assert.equal(new URL(page.url()).pathname, '/about', '归档失败后必须停留在原页面')
    assert.equal((await page.locator('.family-name').innerText()).trim(), userA.family.name, 'UI 家庭不得切到 B')
    const dump = await lsDump(page)
    assert.equal(dump.familyvault__active_family, String(userA.familyId))
    assert.ok(dump[`familyvault_s_${userA.familyId}_heirlooms`].includes('A家的旧物'))
    assert.equal(Object.keys(dump).some(k => k.startsWith('familyvault__archive_')), false)
    assert.equal(Object.keys(dump).some(k => k.startsWith(`familyvault_s_${userB.familyId}_`)), false)

    // 服务端 join 不得发生：membership 仍在 A，归档表无记录，A 数据仍在
    const family = await apiFamily(userA)
    assert.equal(family.data.id, userA.familyId)
    const archives = await dbAll('SELECT id FROM family_join_archives WHERE user_id = ?', [userA.userId])
    assert.equal(archives.length, 0)
    const dataA = await dbAll("SELECT value FROM family_data WHERE family_id = ? AND data_key = 'heirlooms'", [userA.familyId])
    assert.ok(dataA[0].value.includes('A家的旧物'))
    const dataB = await dbAll("SELECT COUNT(*) AS c FROM family_data WHERE family_id = ? AND data_key = 'heirlooms'", [userB.familyId])
    assert.equal(dataB[0].c, 0)
    assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('4. 页面刷新后家庭作用域恢复：切换前后均保持正确家庭与数据', async () => {
  const userA = await registerUser('rf_a')
  const userB = await registerUser('rf_b')
  await seedKey(userA, 'heirlooms', [heirloom(1, 'A家刷新后可见', 'A内容')])
  await seedKey(userB, 'heirlooms', [heirloom(2, 'B家刷新后可见', 'B内容')])

  const context = await browser.newContext()
  const { page, pageErrors } = await newPage(context)
  try {
    await loginUI(page, userA)
    await gotoTab(page, '/heirloom')
    assert.deepEqual(await heirloomTitles(page), ['A家刷新后可见'])

    // 刷新：活动家庭作用域与数据从本地缓存/hydrate 正确恢复
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('.card-title', { hasText: 'A家刷新后可见' }).waitFor({ state: 'visible', timeout: 15000 })
    let dump = await lsDump(page)
    assert.equal(dump.familyvault__active_family, String(userA.familyId))
    assert.deepEqual(await heirloomTitles(page), ['A家刷新后可见'])

    // 加入 B 后（页面会 reload），刷新/重载后作用域必须稳定为 B
    await gotoTab(page, '/about')
    await waitFamilyName(page, userA.family.name)
    await markPreReload(page)
    await clickJoinAndConfirm(page, userB.family.inviteCode)
    await waitReloadedFamilyName(page, userB.family.name)
    dump = await lsDump(page)
    assert.equal(dump.familyvault__active_family, String(userB.familyId))

    await gotoTab(page, '/heirloom')
    await page.locator('.card-title', { hasText: 'B家刷新后可见' }).waitFor({ state: 'visible', timeout: 15000 })
    assert.deepEqual(await heirloomTitles(page), ['B家刷新后可见'])

    // 再次显式刷新：仍然是 B 作用域，不回落 A 数据
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.heirloom-page').waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('.card-title', { hasText: 'B家刷新后可见' }).waitFor({ state: 'visible', timeout: 15000 })
    assert.deepEqual(await heirloomTitles(page), ['B家刷新后可见'])
    dump = await lsDump(page)
    assert.equal(dump.familyvault__active_family, String(userB.familyId))
    assert.equal(Object.keys(dump).some(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), false)
    assert.equal((await page.locator('body').innerText()).includes('A家刷新后可见'), false)
    assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('5. localStorage 空间不足：退出归档失败进入隔离阻断页，旧数据保留，释放空间后可恢复', async () => {
  const userA = await registerUser('qu_a')
  const userB = await registerUser('qu_b')
  await seedKey(userA, 'heirlooms', [heirloom(1, 'A家配额测试旧物', '空间不足也不能删')])

  const context = await browser.newContext()
  const { page, pageErrors } = await newPage(context)
  try {
    await loginUI(page, userA)
    assert.equal((await lsDump(page)).familyvault__active_family, String(userA.familyId))

    // 模拟浏览器存储空间已满：所有应用 localStorage 写入都抛出 QuotaExceededError
    await page.evaluate(() => {
      const original = Storage.prototype.setItem
      window.__fvOriginalSetItem = original
      Storage.prototype.setItem = function setItem(key, value) {
        if (String(key).startsWith('familyvault_')) {
          throw new DOMException('QuotaExceededError: storage is full', 'QuotaExceededError')
        }
        return original.call(this, key, value)
      }
    })

    await logoutUI(page)
    await page.waitForURL(url => url.pathname === '/isolation-failure', { timeout: 15000 })
    await page.getByRole('heading', { name: '家庭数据隔离未完成' }).waitFor({ state: 'visible', timeout: 10000 })
    assert.equal(new URL(page.url()).searchParams.get('reason'), 'archive-failed')
    await page.getByText(/待处理旧作用域/).waitFor({ state: 'visible', timeout: 5000 })

    const dump = await lsDump(page)
    assert.equal(dump.familyvault__active_family, String(userA.familyId), '归档失败必须保留旧作用域指针')
    assert.ok(dump[`familyvault_s_${userA.familyId}_heirlooms`].includes('A家配额测试旧物'), '旧数据唯一副本必须保留')
    assert.equal(dump.familyvault_auth_token ?? null, null, '认证 token 已清除')
    assert.equal(Object.keys(dump).some(k => k.startsWith('familyvault__archive_')), false)
    assert.equal(Object.keys(dump).some(k => k.startsWith(`familyvault_s_${userB.familyId}_`)), false)

    // 服务端数据不受影响
    const family = await apiFamily(userA)
    assert.equal(family.data.id, userA.familyId)
    const dbData = await dbAll("SELECT value FROM family_data WHERE family_id = ? AND data_key = 'heirlooms'", [userA.familyId])
    assert.ok(dbData[0].value.includes('A家配额测试旧物'))

    // 刷新阻断页：内存补丁清除（相当于释放空间），仍可看到待处理旧作用域并重试恢复
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.isolation-page').waitFor({ state: 'visible', timeout: 15000 })
    await page.getByText(/待处理旧作用域/).waitFor({ state: 'visible', timeout: 5000 })
    const retryButton = page.getByRole('button', { name: /重试归档并继续/ })
    await retryButton.click()
    await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })

    const recovered = await lsDump(page)
    assert.equal(recovered.familyvault__active_family ?? null, null)
    assert.equal(Object.keys(recovered).some(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), false)
    const archiveKey = Object.keys(recovered).find(k => k.startsWith(`familyvault__archive_${userA.familyId}_`))
    assert.ok(archiveKey, '重试归档成功后应生成归档快照')
    assert.ok(recovered[archiveKey].includes('A家配额测试旧物'))
    assert.equal(recovered.familyvault__isolation_block ?? null, null)
    const stillThere = await dbAll("SELECT value FROM family_data WHERE family_id = ? AND data_key = 'heirlooms'", [userA.familyId])
    assert.ok(stillThere[0].value.includes('A家配额测试旧物'))
    assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('6. 两个家庭数据完全隔离：同键不同数据、UI/本地作用域/服务端均不串', async () => {
  const userA = await registerUser('is_a')
  const userB = await registerUser('is_b')
  await seedKey(userA, 'heirlooms', [heirloom(1, 'A家专属秘密', '只属于 A')])
  await seedKey(userA, 'family_members', [{ id: 101, name: 'A家祖父' }])
  await seedKey(userB, 'heirlooms', [heirloom(2, 'B家专属秘密', '只属于 B')])
  await seedKey(userB, 'family_members', [{ id: 202, name: 'B家祖母' }])

  const context = await browser.newContext()
  const { page, pageErrors } = await newPage(context)
  try {
    await loginUI(page, userA)
    await gotoTab(page, '/heirloom')
    assert.deepEqual(await heirloomTitles(page), ['A家专属秘密'])
    let dump = await lsDump(page)
    const keysA = Object.keys(dump).filter(k => k.startsWith('familyvault_s_'))
    assert.ok(keysA.length >= 2)
    assert.equal(keysA.every(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), true)
    assert.equal(Object.keys(dump).some(k => k.startsWith(`familyvault_s_${userB.familyId}_`)), false)
    assert.equal(Object.values(dump).join('\n').includes('B家专属秘密'), false)

    // 浏览器内用 A 的 token 读取云端 /api/data：只返回 A 家庭；尝试写 B 家庭作用域被 409 拒绝
    const isolationProbe = await page.evaluate(async () => {
      const token = localStorage.getItem('familyvault_auth_token')
      const dataRes = await fetch('/api/data', { headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } })
      const data = await dataRes.json()
      const tokenB = localStorage.getItem('familyvault_auth_token')
      return { familyId: data.familyId, keys: Object.keys(data.data).sort(), token: tokenB }
    })
    assert.equal(isolationProbe.familyId, userA.familyId)
    assert.deepEqual(isolationProbe.keys, ['family_members', 'heirlooms'])
    const crossWrite = await page.evaluate(async (familyBId) => {
      const token = localStorage.getItem('familyvault_auth_token')
      const res = await fetch('/api/data/heirlooms', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Auth-Token': token },
        body: JSON.stringify({ value: [{ id: 9, title: '越权写入' }], baseVersion: null, expectedFamilyId: familyBId })
      })
      return { status: res.status, body: await res.json() }
    }, userB.familyId)
    assert.equal(crossWrite.status, 409)
    assert.equal(crossWrite.body.reason, 'family-scope-mismatch')
    const bDataAfter = await dbAll("SELECT value FROM family_data WHERE family_id = ? AND data_key = 'heirlooms'", [userB.familyId])
    assert.ok(bDataAfter[0].value.includes('B家专属秘密'))
    assert.equal(bDataAfter[0].value.includes('越权写入'), false)

    // 退出 A 后登录 B：UI 只有 B，活动缓存只有 B 作用域，A 仅在独立归档中
    await page.locator('.van-nav-bar__left').click()
    await page.waitForURL(url => url.pathname === '/')
    await page.getByText(`当前用户：${userA.displayName}`).waitFor({ state: 'visible' })
    await logoutUI(page)
    await page.waitForURL(url => url.pathname === '/login', { timeout: 15000 })

    await loginUI(page, userB)
    await gotoTab(page, '/heirloom')
    assert.deepEqual(await heirloomTitles(page), ['B家专属秘密'])
    const bodyB = await page.locator('body').innerText()
    assert.equal(bodyB.includes('A家专属秘密'), false)
    dump = await lsDump(page)
    assert.equal(dump.familyvault__active_family, String(userB.familyId))
    assert.equal(Object.keys(dump).some(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), false)
    assert.ok(dump[`familyvault_s_${userB.familyId}_heirlooms`].includes('B家专属秘密'))
    assert.equal(dump[`familyvault_s_${userB.familyId}_heirlooms`].includes('A家专属秘密'), false)
    assert.equal(Object.keys(dump).some(k => k.startsWith(`familyvault_s_${userA.familyId}_`)), false)
    assert.ok(Object.keys(dump).some(k => k.startsWith(`familyvault__archive_${userA.familyId}_`)))

    const probeB = await page.evaluate(async () => {
      const token = localStorage.getItem('familyvault_auth_token')
      const res = await fetch('/api/data', { headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } })
      const data = await res.json()
      return { familyId: data.familyId, heirlooms: data.data.heirlooms?.value }
    })
    assert.equal(probeB.familyId, userB.familyId)
    assert.equal(JSON.stringify(probeB.heirlooms).includes('A家专属秘密'), false)
    assert.ok(JSON.stringify(probeB.heirlooms).includes('B家专属秘密'))
    assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join('; ')}`)
  } finally {
    await context.close()
  }
})
