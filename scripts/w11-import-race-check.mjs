/**
 * W11 回归：JSON 备份导入恢复的真实页面验证（独立临时库与端口，不触碰 3290）。
 * 场景 1（快速导入/并发启动同步）：多键数据 + 上传照片后导出 JSON；新增一条传家宝后
 *   刚打开 /about（不等页面同步指示空闲）立即导入备份 → 等待云端落盘后刷新与查服务端，
 *   必须确实恢复为备份内容（后加项被覆盖清除），且只在全部 push 成功时提示「数据恢复完成」。
 * 场景 2（推送失败如实提示）：导入时 PUT /api/data/* 全部返回 503，页面必须提示未完成、
 *   绝不误报「数据恢复完成」。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-w11-import-race-'))
const OUT = process.env.W11_OUT ? path.resolve(process.env.W11_OUT) : null
const FIXTURE = path.resolve('scripts/fixtures/muse-home/p12.jpg')
process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'w11-import-race-jwt-secret-0123456789abcdef'
process.env.MEDIA_SECRET = 'w11-import-race-media-secret-0123456789ab'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'w11-import-race-admin-password'
process.env.INITIAL_INVITATION_CODE = 'W11RACE'
process.env.DATABASE_PATH = path.join(TMP, 'database.sqlite')
process.env.UPLOAD_DIR = path.join(TMP, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(TMP, 'media-archive')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const appModule = await import('../server/src/app.js')
  const server = await appModule.startServer(0)
  const base = `http://127.0.0.1:${server.address().port}`
  const executablePath = process.env.E2E_BROWSER_PATH ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined)
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  let detail = {}
  let ok = false
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1024 } })
    const page = await ctx.newPage()
    await page.addInitScript(() => localStorage.setItem('welcomeShown', 'true'))
    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
    await page.locator('[role="tab"]').nth(1).click()
    await page.locator('input[autocomplete="username"]').fill('w11race')
    await page.locator('input[autocomplete="nickname"]').fill('竞态验收')
    await page.locator('input[autocomplete="new-password"]').fill('race-pass-123')
    await page.locator('form input:not([autocomplete])').last().fill('w11race')
    await page.locator('button[type="submit"]').click()
    await page.waitForURL((u) => u.pathname === '/', { timeout: 20000 })

    // 制造多键数据与媒体上传（复刻首轮 F09 的数据形态）
    await page.goto(`${base}/yingqin/albums`, { waitUntil: 'domcontentloaded' })
    await page.locator('.yq-page__actions button.yq-btn--primary').waitFor({ state: 'visible' })
    await page.locator('.yq-page__actions button.yq-btn--primary').click()
    await page.locator('.yq-create input').nth(0).fill('导入竞态相册')
    await page.locator('.yq-create button[type="submit"]').click()
    await sleep(1000)
    await page.locator('a.yq-card', { hasText: '导入竞态相册' }).click()
    await page.locator('.yq-upload input[type="file"]').setInputFiles(FIXTURE)
    await page.waitForFunction(() => document.querySelectorAll('.yq-photo-wrap').length >= 1, null, { timeout: 30000 })
    await sleep(2000)

    async function addHeirloom(title) {
      await page.goto(`${base}/heirloom`, { waitUntil: 'domcontentloaded' })
      await page.locator('.fab').waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('.fab').click()
      const pop = page.locator('.van-popup:visible').last()
      await pop.locator('input[name="title"]').waitFor({ state: 'visible', timeout: 8000 })
      await pop.locator('input[name="title"]').fill(title)
      await pop.locator('textarea[name="content"]').fill('导入恢复验证内容')
      await pop.locator('.van-field', { hasText: '类型' }).click()
      await page.locator('.van-picker:visible').last().locator('.van-picker__confirm').click()
      await pop.locator('button[type="submit"]').click()
      await sleep(2000)
    }
    await addHeirloom('备份原有传家宝A')

    // 导出 JSON 备份
    await page.goto(`${base}/about`, { waitUntil: 'domcontentloaded' })
    await page.locator('.family-card').waitFor({ state: 'visible', timeout: 15000 })
    await sleep(1500)
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    const dlP = page.waitForEvent('download', { timeout: 15000 })
    await page.locator('.van-cell', { hasText: '导出数据' }).click()
    const dl = await dlP
    const backupFile = path.join(TMP, 'backup.json')
    await dl.saveAs(backupFile)

    // 新增改动项并确认已写入云端
    await addHeirloom('导入后应消失B')
    const beforeImport = await page.evaluate(async () => {
      const t = localStorage.getItem('familyvault_auth_token')
      const r = await fetch('/api/data/heirlooms', { headers: { Authorization: `Bearer ${t}` } })
      const j = await r.json()
      const arr = j?.value || j?.data?.value || j?.data || []
      return arr.map((x) => x.title)
    })

    // 打开 /about 立即导入（不人为等待，模拟页面刚打开就操作）
    await page.goto(`${base}/about`, { waitUntil: 'domcontentloaded' })
    await page.locator('input[type="file"][accept=".json"]').setInputFiles(backupFile)
    await page.locator('.van-dialog:visible').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('.van-dialog:visible').getByRole('button', { name: /确认/ }).click()
    // Vant toast 默认约 2s 自动消失，在存续期间持续采样捕获提示文本
    const seenToasts = []
    const t0 = Date.now()
    while (Date.now() - t0 < 25000) {
      const texts = await page.locator('.van-toast').allInnerTexts().catch(() => [])
      for (const t of texts) if (t && !seenToasts.includes(t)) seenToasts.push(t)
      if (seenToasts.some((t) => t.includes('数据恢复完成') || t.includes('尚未恢复完成'))) break
      await sleep(100)
    }
    await sleep(3500)
    const toastAfterFastImport = seenToasts.join('\n') + '\n' + (await page.locator('body').innerText())

    // 重新冷加载验证本地与云端一致性
    await page.goto(`${base}/about`, { waitUntil: 'domcontentloaded' })
    await sleep(2000)
    const serverAfter = await page.evaluate(async () => {
      const t = localStorage.getItem('familyvault_auth_token')
      const r = await fetch('/api/data/heirlooms', { headers: { Authorization: `Bearer ${t}` } })
      const j = await r.json()
      return (j?.value || j?.data?.value || j?.data || []).map((x) => x.title)
    })
    await page.goto(`${base}/heirloom`, { waitUntil: 'domcontentloaded' })
    await sleep(2000)
    const uiText = await page.locator('.heirloom-list').innerText()
    const case1Pass = beforeImport.includes('导入后应消失B') &&
      toastAfterFastImport.includes('数据恢复完成') && !toastAfterFastImport.includes('尚未恢复完成') &&
      serverAfter.length === 1 && serverAfter[0] === '备份原有传家宝A' &&
      uiText.includes('备份原有传家宝A') && !uiText.includes('导入后应消失B')

    // 场景 2：推送失败如实提示
    await addHeirloom('推送失败场景临时项C')
    await page.route((url) => url.pathname.startsWith('/api/data/'), async (route) => {
      if (route.request().method() === 'PUT') {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ success: false, message: '模拟写盘失败' }) })
      } else await route.continue()
    })
    await page.goto(`${base}/about`, { waitUntil: 'domcontentloaded' })
    await page.locator('input[type="file"][accept=".json"]').setInputFiles(backupFile)
    await page.locator('.van-dialog:visible').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('.van-dialog:visible').getByRole('button', { name: /确认/ }).click()
    const seenToasts2 = []
    const t1 = Date.now()
    while (Date.now() - t1 < 20000) {
      const texts = await page.locator('.van-toast').allInnerTexts().catch(() => [])
      for (const t of texts) if (t && !seenToasts2.includes(t)) seenToasts2.push(t)
      if (seenToasts2.some((t) => t.includes('尚未恢复完成') || t.includes('数据恢复完成'))) break
      await sleep(100)
    }
    await sleep(1500)
    const bodyAfterFailedPush = seenToasts2.join('\n') + '\n' + (await page.locator('body').innerText())
    const case2Pass = bodyAfterFailedPush.includes('尚未恢复完成') && !bodyAfterFailedPush.includes('数据恢复完成')
    await page.unroute((url) => url.pathname.startsWith('/api/data/'))

    detail = {
      beforeImportTitles: beforeImport, serverTitlesAfterFastImport: serverAfter, toastHasDone: toastAfterFastImport.includes('数据恢复完成'), toastHasPendingFail: toastAfterFastImport.includes('尚未恢复完成'), toastMatches: (toastAfterFastImport.match(/(数据恢复完成|[^\n]{0,30}尚未恢复完成[^\n]{0,20})/g) || []).slice(-5), uiHasA: uiText.includes('备份原有传家宝A'), uiHasB: uiText.includes('导入后应消失B'), uiSnippet: uiText.slice(0, 200),
      fastImportRestoredOnServerAndUi: case1Pass, pushFailureHonest: case2Pass
    }
    ok = case1Pass && case2Pass
    await ctx.close()
  } catch (e) {
    detail.error = String(e?.message || e)
  } finally {
    await browser.close()
    await new Promise((r) => server.close(r))
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
  }
  const report = { stage: 'W11-IMPORT-RESTORE-VERIFY', timestamp: new Date().toISOString(), pass: ok, detail }
  if (OUT) { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report, null, 2)) }
  console.log(JSON.stringify(report, null, 2))
  process.exit(ok ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(2) })
