// R51.2 采访数据可靠性 · 真实浏览器端到端验收（Playwright + 真实服务端 + 构建后的真实前端）
//
// 运行：
//   npm run build
//   E2E_BROWSER_PATH="C:/.../chrome-headless-shell.exe" node --test e2e/interview-reliability-r51.test.mjs
//
// 覆盖（均为真实 UI 操作 + 真实接口 + 浏览器真实录音，不使用静态源码检查替代）：
// 1. P0-01：三段录音采访，最后一段上传/转写未完成时点击结束 → 最后一段完整保留
// 2. P2-01：三段累计时长正确（不再被重置归零）
// 3. P0-02：本地保存失败 → 不显示完成页、不清空内容、不增加采访次数；重试/双击不重复创建记录
// 4. P1-01：原声上传失败 → 文字与原始录音都保留在本机，可重试；重试成功后原声恢复
// 5. P1-02：采访中刷新/意外退出 → 草稿可恢复（含待重试原声）
// 6. 刷新后已保存记录仍在；历史详情三段原声均可重新播放（签名地址可访问）
// 7. 切换账号/家庭后，采访记录与草稿不串家庭
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-interview-r51-'))
const DIST_INDEX = path.resolve(__dirname, '../client/dist/index.html')
if (!fs.existsSync(DIST_INDEX)) {
  throw new Error(`client/dist 不存在，请先运行 npm run build（缺少 ${DIST_INDEX}）`)
}

process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'interview-r51-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'interview-r51-media-secret-0123456789abcdef'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'interview-r51-admin-password'
process.env.INITIAL_INVITATION_CODE = 'INTERVIEW51'
process.env.DATABASE_PATH = path.join(ROOT, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(ROOT, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(ROOT, 'media-archive')
// 不配置 DOUBAO/QWEN/WHISPER：AI 走本地提纲（demo），转写跳过，仍然是真实接口调用链路

let server
let base
let browser
let userSeq = 0

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(fn, timeout = 8000, step = 50) {
  const start = Date.now()
  for (;;) {
    if (await fn()) return
    if (Date.now() - start > timeout) throw new Error('waitUntil timeout')
    await delay(step)
  }
}

test.before(async () => {
  const appModule = await import('../server/src/app.js')
  server = await appModule.startServer(0)
  base = `http://127.0.0.1:${server.address().port}`
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
      : undefined)
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
  })
})

test.after(async () => {
  if (browser) await browser.close()
  if (server) await new Promise((resolve) => server.close(resolve))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function registerUser(prefix = 'iv') {
  userSeq += 1
  const username = `${prefix}_${userSeq}_${process.pid}`.slice(0, 20)
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      displayName: username,
      password: 'browser-pass-123',
      invitationCode: 'INTERVIEW51'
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

async function newPage(context) {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err && err.message ? err.message : err)))
  // 与既有 release-browser-e2e 一致：跳过首次欢迎页，直达登录
  await page.addInitScript(() => {
    try {
      if (location.protocol === 'http:' || location.protocol === 'https:') {
        localStorage.setItem('welcomeShown', 'true')
      }
    } catch { /* ignore */ }
  })
  page.errors = errors
  return page
}

// M09-A.2 适配：AppShell 安全退出与当前用户定位（优先 Muse 稳定 data-testid，回退旧首页定位）。
// 仅替换定位器，登录就绪校验与退出后 /login 跳转、跨家庭隔离等核心断言全部保留不变。
async function waitLoggedInIndicator(page, user) {
  const byTestId = page.locator('[data-testid="yq-current-user"]:visible')
  if (await byTestId.count() > 0) {
    await byTestId.first().waitFor({ state: 'visible', timeout: 15000 })
    return
  }
  await page.getByText(`当前用户：${user.displayName}`).waitFor({ state: 'visible', timeout: 15000 })
}

async function clickSafeLogout(page) {
  const byTestId = page.locator('[data-testid="yq-logout"]:visible')
  if (await byTestId.count() > 0) {
    await byTestId.first().click()
    return
  }
  await page.getByRole('button', { name: '退出', exact: true }).click()
}

async function loginUI(page, user) {
  if (!page.url().startsWith(base) || !page.url().includes('/login')) {
    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  }
  await page.locator('#panel-login input[name="username"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('#panel-login input[name="username"]').fill(user.username)
  await page.locator('#panel-login input[name="password"]').fill('browser-pass-123')
  await page.locator('#panel-login button[type="submit"]').click()
  await page.waitForURL((url) => url.pathname === '/', { timeout: 15000 })
  await waitLoggedInIndicator(page, user)
}

async function goInterview(page) {
  await page.goto(`${base}/interview`, { waitUntil: 'domcontentloaded' })
  await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
}

async function addInterviewee(page, name) {
  await page.locator('.add-section input').first().fill(name)
  await page.locator('.add-section button[type="submit"]').click()
  await page.locator('.start-section').waitFor({ state: 'visible', timeout: 8000 })
}

async function startInterview(page) {
  await page.locator('.start-section button').click()
  await page.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.record-btn').waitFor({ state: 'visible', timeout: 20000 })
}

const stopBtnOf = (page) => page.locator('.action-bar button', { hasText: '停止录音' })

// 录一段并正常停止，等待上传/转写处理完成（录音按钮重新出现）
async function recordSegment(page, holdMs = 1600) {
  const recordBtn = page.locator('.record-btn')
  await recordBtn.waitFor({ state: 'visible', timeout: 20000 })
  await recordBtn.click()
  const stopBtn = stopBtnOf(page)
  await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForTimeout(holdMs)
  await stopBtn.click()
  await recordBtn.waitFor({ state: 'visible', timeout: 25000 })
}

async function closeYearPopupIfAny(page) {
  const skip = page.getByRole('button', { name: /先跳过/ })
  if (await skip.isVisible().catch(() => false)) {
    await skip.click()
    await page.waitForTimeout(300)
  }
}

function fmtDuration(sec) {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

// 读取当前家庭作用域下 <suffix> 的本地存储
async function scopedValue(page, suffix) {
  return page.evaluate((suffix) => {
    const out = {}
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      if (k && k.endsWith('_' + suffix)) {
        try { out[k] = JSON.parse(localStorage.getItem(k)) } catch { out[k] = null }
      }
    }
    const keys = Object.keys(out)
    return { key: keys[0] || '', values: out }
  }, suffix)
}

async function storedInterviews(page) {
  const sess = await scopedValue(page, 'interview_sessions')
  const ppl = await scopedValue(page, 'interviewees')
  const sessions = Object.values(sess.values)[0] || []
  const interviewees = Object.values(ppl.values)[0] || []
  return { sessions, interviewees, sessionKeys: Object.keys(sess.values), peopleKeys: Object.keys(ppl.values) }
}

function idbPendingKeys(page) {
  return page.evaluate(() => new Promise((resolve) => {
    const req = indexedDB.open('familyvault_interview_audio', 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('pending_audio')) db.createObjectStore('pending_audio', { keyPath: 'key' })
    }
    req.onerror = () => resolve([])
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('pending_audio')) { resolve([]); return }
      const tx = db.transaction('pending_audio', 'readonly')
      const keysReq = tx.objectStore('pending_audio').getAllKeys()
      keysReq.onsuccess = () => resolve(keysReq.result || [])
      keysReq.onerror = () => resolve([])
    }
  }))
}

test('P0-01 + P2-01：三段录音采访，最后一段上传/转写中点击结束 → 最后一段保留、时长累计正确、刷新后三段原声可回放', async () => {
  const user = await registerUser('iv_t1')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '奶奶')
    await startInterview(page)

    // 前两段正常完成
    await recordSegment(page, 2200)
    await recordSegment(page, 2200)
    assert.equal(await page.locator('.message-item.user .voice-audio').count(), 2, '前两段原声应已上传并显示播放器')

    // 第三段：拦截上传并延迟，模拟“录音停止、上传与转写尚未完成”时点击结束
    let intercepted = 0
    await page.route('**/api/upload/audio', async (route) => {
      intercepted += 1
      await delay(1800)
      await route.continue()
    })
    await page.locator('.record-btn').click()
    const stopBtn = stopBtnOf(page)
    await stopBtn.waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForTimeout(2400)
    await stopBtn.click()
    await waitUntil(() => intercepted >= 1, 5000)
    assert.ok(await page.locator('.transcribing-indicator').isVisible(), '点击结束时上传/转写应仍在进行中')
    await page.locator('.interviewee-info button').click()
    await page.locator('.finish-section').waitFor({ state: 'visible', timeout: 30000 })
    await page.unroute('**/api/upload/audio')

    // 落库检查：一条记录 + 三段原声完整
    const data = await storedInterviews(page)
    assert.equal(data.sessions.length, 1, '应只创建一条采访记录')
    const session = data.sessions[0]
    const audioMsgs = session.messages.filter((m) => m.role === 'user' && m.audio)
    assert.equal(audioMsgs.length, 3, '三段录音都必须进入最终记录（最后一段不能丢）')
    assert.ok(audioMsgs[2].audioUrl, '最后一段应有可播放地址')
    assert.ok(audioMsgs.every((m) => m.audioStatus === 'done'), '三段原声状态都应为已保存')

    // P2-01：累计时长
    const sumDur = audioMsgs.reduce((acc, m) => acc + (Number(m.audioDuration) || 0), 0)
    assert.ok(sumDur >= 6, `三段累计时长应不少于 6 秒，实际 ${sumDur}`)
    assert.equal(session.duration, sumDur, '采访总时长应等于三段录音时长之和')
    assert.equal(data.interviewees[0].sessions_count, 1, '保存成功后采访次数应 +1')
    const metaText = await page.locator('.finish-meta').innerText()
    assert.ok(metaText.includes(`聊了 ${fmtDuration(sumDur)}`), `完成页应显示累计时长 ${fmtDuration(sumDur)}，实际：${metaText}`)
    const saveText = await page.locator('.finish-save').innerText()
    assert.ok(saveText.includes('已保存到本机'), `完成页应明确显示已保存到本机：${saveText}`)

    // 刷新后已保存记录仍在 + 历史详情三段原声均可重新播放
    await page.waitForTimeout(1800) // 等一次云端同步
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('.van-nav-bar__right .van-icon').click()
    await page.locator('.history-panel').waitFor({ state: 'visible', timeout: 8000 })
    const cards = page.locator('.history-card')
    assert.equal(await cards.count(), 1, '刷新后历史记录应仍在')
    await cards.first().click()
    await page.locator('.session-detail').waitFor({ state: 'visible', timeout: 8000 })
    await page.waitForFunction(() => document.querySelectorAll('.session-detail audio').length >= 3, null, { timeout: 15000 })
    const srcs = await page.locator('.session-detail audio').evaluateAll((els) => els.map((e) => e.currentSrc || e.src))
    assert.equal(srcs.length, 3, '历史详情应有三段可回放原声')
    for (const src of srcs) {
      const resp = await fetch(new URL(src, base).href)
      assert.equal(resp.status, 200, `历史原声地址应可访问：${String(src).slice(0, 80)}`)
    }
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('P0-02：本地保存失败不显示成功、不清空、不增加次数；重试/双击不重复创建记录', async () => {
  const user = await registerUser('iv_t2')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '爷爷')
    await startInterview(page)
    await recordSegment(page, 1600)
    assert.equal(await page.locator('.message-item.user').count(), 1)

    // 让写入 interview_sessions 抛 QuotaExceededError（模拟本地存储写满）
    await page.evaluate(() => {
      window.__fvOrigSetItem = Storage.prototype.setItem
      const orig = window.__fvOrigSetItem
      Storage.prototype.setItem = function (k, v) {
        if (String(k).includes('interview_sessions')) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError')
        }
        return orig.call(this, k, v)
      }
    })

    await page.locator('.interviewee-info button').click()
    await page.locator('.save-error-bar').waitFor({ state: 'visible', timeout: 8000 })
    assert.equal(await page.locator('.finish-section').count(), 0, '保存失败时不得显示完成页')
    assert.equal(await page.locator('.message-item.user').count(), 1, '保存失败时不得清空已录内容')
    assert.ok(await page.locator('.interviewee-info').isVisible(), '保存失败后应留在对话界面')
    let data = await storedInterviews(page)
    assert.equal(data.sessions.length, 0, '保存失败时不得写入记录')
    assert.equal(data.interviewees[0].sessions_count || 0, 0, '保存失败时不得增加采访次数')

    // 失败态下连点两次「结束」：不得创建记录、不得计数
    await page.evaluate(() => {
      const b = document.querySelector('.interviewee-info button')
      b.click(); b.click()
    })
    await page.waitForTimeout(600)
    assert.equal(await page.locator('.finish-section').count(), 0)
    data = await storedInterviews(page)
    assert.equal(data.sessions.length, 0)
    assert.equal(data.interviewees[0].sessions_count || 0, 0)

    // 恢复存储后双击「重试保存」：只创建一条记录、只加一次次数
    await page.evaluate(() => { Storage.prototype.setItem = window.__fvOrigSetItem })
    await page.evaluate(() => {
      const b = document.querySelector('.save-error-bar button')
      b.click(); b.click()
    })
    await page.locator('.finish-section').waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForTimeout(500)
    data = await storedInterviews(page)
    assert.equal(data.sessions.length, 1, '重试保存只应创建一条记录')
    assert.equal(data.interviewees[0].sessions_count, 1, '采访次数只应增加一次')
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('P1-01 + P1-02：原声上传失败保留本机并可重试；刷新后草稿与待上传原声可恢复', async () => {
  const user = await registerUser('iv_t3')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, user)
    await goInterview(page)
    await addInterviewee(page, '外婆')
    await startInterview(page)

    let failOnce = true
    await page.route('**/api/upload/audio', async (route) => {
      if (failOnce) {
        failOnce = false
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: '服务器暂时不可用' })
        })
      }
      return route.continue()
    })

    await recordSegment(page, 1600)
    // 上传失败：文字占位消息在、原声重试入口在、原始录音留在 IndexedDB
    await page.locator('.audio-retry-btn').waitFor({ state: 'visible', timeout: 10000 })
    assert.equal(await page.locator('.message-item.user').count(), 1, '原声失败时文字占位消息仍应保留')
    const failedText = await page.locator('.message-item.user .message-bubble').innerText()
    assert.ok(failedText.includes('原声待上传'), `失败消息应明确提示原声待上传：${failedText}`)
    assert.ok(await page.locator('.interviewee-info').isVisible(), '原声失败不应退出采访')
    const keysBefore = await idbPendingKeys(page)
    assert.ok(keysBefore.length >= 1, '原始录音应保留在本机 IndexedDB 中（不静默丢弃）')
    // 草稿已写入
    const draftBefore = await scopedValue(page, 'interview_draft')
    assert.ok(Object.keys(draftBefore.values).length >= 1, '采访过程应写入本机草稿')

    // 刷新（模拟意外退出）：草稿提示出现，可恢复
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.interview-page').waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('.draft-banner').waitFor({ state: 'visible', timeout: 10000 })
    const bannerText = await page.locator('.draft-banner').innerText()
    assert.ok(bannerText.includes('外婆'), `草稿提示应包含采访对象与进度：${bannerText}`)
    await page.locator('.draft-banner-actions button').first().click()
    await page.locator('.interviewee-info').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('.audio-retry-btn').waitFor({ state: 'visible', timeout: 10000 })
    assert.equal(await page.locator('.message-item.user').count(), 1, '恢复草稿后消息应还原')

    // 重试原声：成功后播放器出现、待上传记录清空
    await page.locator('.audio-retry-btn').click()
    await page.locator('.voice-audio').first().waitFor({ state: 'visible', timeout: 15000 })
    assert.equal(await page.locator('.audio-retry-btn').count(), 0, '原声重试成功后不应再有失败提示')
    await waitUntil(async () => (await idbPendingKeys(page)).length === 0, 8000)
    await page.unroute('**/api/upload/audio')

    // 结束并保存：无待上传原声标记
    await page.locator('.interviewee-info button').click()
    await page.locator('.finish-section').waitFor({ state: 'visible', timeout: 20000 })
    assert.equal(await page.locator('.finish-pending').count(), 0)
    const data = await storedInterviews(page)
    assert.equal(data.sessions.length, 1)
    assert.ok(data.sessions[0].messages.every((m) => m.audioStatus !== 'failed'), '原声重试成功后记录里不应残留失败状态')
    assert.ok(!String(data.sessions[0].messages.find((m) => m.role === 'user').text).includes('原声待上传'))
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})

test('隔离：切换账号/家庭后，采访记录与草稿不串家庭', async () => {
  const userA = await registerUser('iv_ta')
  const userB = await registerUser('iv_tb')
  assert.notEqual(userA.familyId, userB.familyId)
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await newPage(context)
  try {
    await loginUI(page, userA)
    await goInterview(page)
    await addInterviewee(page, '奶奶')
    await startInterview(page)
    await recordSegment(page, 1400)
    await page.locator('.interviewee-info button').click()
    await page.locator('.finish-section').waitFor({ state: 'visible', timeout: 20000 })
    await closeYearPopupIfAny(page)
    await page.waitForTimeout(1500)

    // A 再开始一段但不结束，留下草稿
    await page.locator('.finish-again').click()
    await page.locator('.start-section button').waitFor({ state: 'visible', timeout: 8000 })
    await page.locator('.start-section button').click()
    await page.locator('.record-btn').waitFor({ state: 'visible', timeout: 15000 })
    await recordSegment(page, 1400)
    const dataA = await storedInterviews(page)
    assert.equal(dataA.sessions.length, 1)
    const aSessionId = dataA.sessions[0].id

    // 回首页退出登录（真实清理本地作用域），再登录 B 家庭账号
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' })
    await clickSafeLogout(page)
    await page.waitForURL((url) => url.pathname === '/login', { timeout: 15000 })
    await loginUI(page, userB)

    await goInterview(page)
    await page.waitForTimeout(800)
    assert.equal(await page.locator('.draft-banner').count(), 0, 'B 家庭不应出现 A 的采访草稿')
    await page.locator('.van-nav-bar__right .van-icon').click()
    await page.locator('.history-panel').waitFor({ state: 'visible', timeout: 8000 })
    assert.equal(await page.locator('.history-card').count(), 0, 'B 家庭不应看到 A 的采访记录')
    assert.ok((await page.locator('.history-panel').innerText()).includes('暂无采访记录'))

    // B 作用域键中不得出现 A 的记录或草稿
    const bScoped = await page.evaluate((fid) => {
      const prefix = `familyvault_s_${fid}_`
      const out = {}
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i)
        if (k && (k.startsWith(prefix) || k.startsWith('familyvault_u_'))) out[k] = localStorage.getItem(k)
      }
      return out
    }, userB.familyId)
    const blob = JSON.stringify(bScoped)
    assert.ok(!blob.includes(String(aSessionId)), 'B 家庭本地作用域不应包含 A 的采访记录')
    assert.ok(!blob.includes('"interview_draft"') && !Object.keys(bScoped).some((k) => k.endsWith('_interview_draft')), 'B 家庭不应有 A 的采访草稿')
    assert.deepEqual(page.errors, [], `页面不应有未捕获错误：${page.errors.join('; ')}`)
  } finally {
    await context.close()
  }
})
