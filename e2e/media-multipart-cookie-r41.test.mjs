// 第四十一阶段任务四：Cookie 模式 mediaAPI multipart 专项（12 项，真实浏览器）
// 不降低媒体文件大小限制或 MIME 校验要求；所有上传均由真实浏览器 FormData + fetch 发起，
// 由浏览器自动生成 multipart boundary，并携带 HttpOnly Cookie 与 X-CSRF-Token。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import crypto from 'node:crypto'
import axios from 'axios'
import { startHttpsTestServer } from './tls-test-server.mjs'
import {
  assertDistBuilt, newTransportContext, snapshotEvents, uiRegister, uiLogout,
  storageSnapshot, requestsTo, closeBrowser
} from './auth-transport-helper.mjs'

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
assertDistBuilt()

const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const PNG_SHA256 = crypto.createHash('sha256').update(PNG_BYTES).digest('hex')

function makeWavBytes() {
  const data = Buffer.alloc(1024)
  const buf = Buffer.alloc(44 + data.length)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + data.length, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(8000, 24)
  buf.writeUInt32LE(8000, 28)
  buf.writeUInt16LE(1, 32)
  buf.writeUInt16LE(8, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(data.length, 40)
  data.copy(buf, 44)
  return buf
}
const WAV_BYTES = makeWavBytes()
const WAV_SHA256 = crypto.createHash('sha256').update(WAV_BYTES).digest('hex')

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

async function browserUpload(page, { endpoint, field, filename, mime, bytes, extraFields = {}, csrf = '', omitCsrf = false }) {
  return page.evaluate(async ({ endpoint, field, filename, mime, bytesB64, extraFields, csrf, omitCsrf }) => {
    const bin = atob(bytesB64)
    const arr = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i)
    const form = new FormData()
    form.append(field, new File([arr], filename, { type: mime }))
    for (const [k, v] of Object.entries(extraFields)) form.append(k, String(v))
    // 不设置 Content-Type：由浏览器自动生成带 boundary 的 multipart/form-data
    const headers = {}
    if (!omitCsrf && csrf) headers['X-CSRF-Token'] = csrf
    const res = await fetch(endpoint, { method: 'POST', body: form, headers, credentials: 'include' })
    let body = null
    try { body = await res.json() } catch { /* ignore */ }
    return { status: res.status, body }
  }, { endpoint, field, filename, mime, bytesB64: bytes.toString('base64'), extraFields, csrf, omitCsrf })
}

async function uploadRequestEvents(events) {
  const ev = await snapshotEvents(events)
  return ev.filter(e => e.direction === 'request' && /^\/api\/upload\/(image|audio)$/.test(e.path))
}

async function loggedInContext() {
  const ctx = await newTransportContext(server.base)
  const user = await newUser('r41_media')
  await uiRegister(ctx.page, server.base, user)
  const csrf = (await ctx.context.cookies()).find(c => c.name === '__Host-fv_csrf').value
  return { ...ctx, user, csrf }
}

test('1. 图片 multipart 上传成功（真实浏览器 FormData）', async () => {
  const s = await loggedInContext()
  try {
    const res = await browserUpload(s.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41.png',
      mime: 'image/png', bytes: PNG_BYTES, csrf: s.csrf
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.data.sha256, PNG_SHA256)
    assert.equal(res.body.data.kind, 'image')
    assert.ok(res.body.data.url)
  } finally { await s.context.close() }
})

test('2. 音频 multipart 上传成功（真实浏览器 FormData）', async () => {
  const s = await loggedInContext()
  try {
    const res = await browserUpload(s.page, {
      endpoint: '/api/upload/audio', field: 'audio', filename: 'r41.wav',
      mime: 'audio/wav', bytes: WAV_BYTES, extraFields: { duration: '1.2', sharecode: 'R41INV01' }, csrf: s.csrf
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.data.sha256, WAV_SHA256)
    assert.equal(res.body.data.kind, 'audio')
  } finally { await s.context.close() }
})

test('3. CSRF 请求头正确附加', async () => {
  const s = await loggedInContext()
  try {
    await browserUpload(s.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_csrf.png',
      mime: 'image/png', bytes: PNG_BYTES, csrf: s.csrf
    })
    const reqs = await uploadRequestEvents(s.events)
    assert.equal(reqs.length, 1)
    assert.equal(reqs[0].csrf, s.csrf)
  } finally { await s.context.close() }
})

test('4. HttpOnly Cookie 正确发送且无 Bearer', async () => {
  const s = await loggedInContext()
  try {
    await browserUpload(s.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_cookie.png',
      mime: 'image/png', bytes: PNG_BYTES, csrf: s.csrf
    })
    const reqs = await uploadRequestEvents(s.events)
    assert.ok(reqs[0].cookie.includes('__Host-fv_session='))
    assert.ok(reqs[0].cookie.includes('__Host-fv_csrf='))
    assert.equal(reqs[0].authorization, '')
    assert.equal(reqs[0].xAuthToken, '')
  } finally { await s.context.close() }
})

test('5. multipart boundary 正确（浏览器自动生成）', async () => {
  const s = await loggedInContext()
  try {
    await browserUpload(s.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_boundary.png',
      mime: 'image/png', bytes: PNG_BYTES, csrf: s.csrf
    })
    const reqs = await uploadRequestEvents(s.events)
    assert.match(reqs[0].contentType, /^multipart\/form-data; boundary=----WebKitFormBoundary|^multipart\/form-data; boundary=/)
  } finally { await s.context.close() }
})

test('6. 未手动设置 Content-Type 不破坏 boundary（客户端 mediaAPI 契约）', async () => {
  const clientApi = fs.readFileSync(new URL('../client/src/utils/api.js', import.meta.url), 'utf8')
  const uploadBlock = clientApi.slice(clientApi.indexOf('export const mediaAPI'))
  assert.doesNotMatch(uploadBlock, /['"]Content-Type['"]\s*:\s*['"]multipart\/form-data['"]/, 'mediaAPI 不得手动设置缺失 boundary 的 Content-Type')
  assert.match(uploadBlock, /headers:\s*\{\s*'Content-Type':\s*undefined\s*\}/, 'mediaAPI 必须清除实例默认 application/json，交由运行时生成带 boundary 的 multipart 头')
  // 真实 axios 行为回归（与 client 实例相同的默认 application/json 配置）：不清除默认头会把 FormData 序列化为 JSON；
  // 清除后 FormData 必须按 multipart/form-data 且带 boundary 发出（此前 CI Bearer/Cookie 模拟器上传失败即此根因）
  const received = await new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        res.end('ok')
        srv.close()
        resolve({ contentType: req.headers['content-type'] || '', body: Buffer.concat(chunks).toString('utf8') })
      })
    })
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', async () => {
      try {
        const inst = axios.create({ baseURL: `http://127.0.0.1:${srv.address().port}`, headers: { 'Content-Type': 'application/json' } })
        const fd = new FormData()
        fd.append('image', new Blob([PNG_BYTES], { type: 'image/png' }), 'r41_axios.png')
        await inst.post('/up', fd, { headers: { 'Content-Type': undefined } })
      } catch (e) { srv.close(); reject(e) }
    })
  })
  assert.match(received.contentType, /^multipart\/form-data; boundary=/, `axios FormData 必须以带 boundary 的 multipart 发送，实际 ${received.contentType}`)
  assert.doesNotMatch(received.body, /^\{"image":\{/, 'FormData 不得被序列化为 JSON')
  const s = await loggedInContext()
  try {
    const res = await browserUpload(s.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_noct.png',
      mime: 'image/png', bytes: PNG_BYTES, csrf: s.csrf
    })
    assert.equal(res.status, 200)
    const reqs = await uploadRequestEvents(s.events)
    assert.match(reqs[0].contentType, /boundary=/)
  } finally { await s.context.close() }
})

test('7. 未登录上传返回 401', async () => {
  const { context, page } = await newTransportContext(server.base)
  try {
    await page.goto(server.base)
    const res = await browserUpload(page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_anon.png',
      mime: 'image/png', bytes: PNG_BYTES
    })
    assert.equal(res.status, 401)
  } finally { await context.close() }
})

test('8. CSRF 错误上传返回 403 且不留媒体记录', async () => {
  const s = await loggedInContext()
  try {
    const before = (await dbAll('SELECT COUNT(*) AS c FROM media_files'))[0].c
    const res = await browserUpload(s.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_badcsrf.png',
      mime: 'image/png', bytes: PNG_BYTES, csrf: 'f'.repeat(64)
    })
    assert.equal(res.status, 403)
    assert.equal((await dbAll('SELECT COUNT(*) AS c FROM media_files'))[0].c, before)
  } finally { await s.context.close() }
})

test('9. 跨家庭媒体访问拒绝：B 无法为 A 的文件签名，也无法伪造绑定 B 会话的链接', async () => {
  const a = await loggedInContext()
  const b = await loggedInContext()
  try {
    const up = await browserUpload(a.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_cross.png',
      mime: 'image/png', bytes: PNG_BYTES, csrf: a.csrf
    })
    assert.equal(up.status, 200)
    const filename = up.body.data.filename
    // B 的 /api/upload/sign 仅列出 B 自己家庭的媒体，不得包含 A 的文件
    const signB = await b.page.evaluate(async fn => {
      const res = await fetch(`/api/upload/sign?names=${encodeURIComponent(fn)}`, { credentials: 'include' })
      return { status: res.status, body: await res.json() }
    }, filename)
    assert.equal(signB.status, 200)
    assert.equal(signB.body.urls?.[filename], undefined, '跨家庭文件不得出现在 B 的签名结果中')
    // B 若把 A 的签名链接改成自己的家庭/会话参数，验签必然失败
    const urlA = new URL(up.body.data.url, server.base)
    const bSession = (await b.context.cookies()).find(c => c.name === '__Host-fv_session').value
    const bPayload = JSON.parse(Buffer.from(bSession.split('.')[1], 'base64url').toString('utf8'))
    const meB = await (await fetch(`${server.base}/api/auth/me`, { headers: { Cookie: `__Host-fv_session=${encodeURIComponent(bSession)}` } })).json()
    const forged = `/api/upload/${filename}?f=${meB.user.familyId}&u=${meB.user.id}&sid=${bPayload.sid}&e=${urlA.searchParams.get('e')}&s=${urlA.searchParams.get('s')}`
    const cross = await b.page.evaluate(async p => (await fetch(p, { credentials: 'include' })).status, forged)
    assert.equal(cross, 403, '伪造跨家庭签名链接必须 403')
  } finally {
    await a.context.close()
    await b.context.close()
  }
})

test('10. 退出后旧 Cookie 上传返回 401', async () => {
  const s = await loggedInContext()
  try {
    const old = (await s.context.cookies()).find(c => c.name === '__Host-fv_session').value
    await uiLogout(s.page)
    const replay = await fetch(`${server.base}/api/upload/image`, {
      method: 'POST',
      headers: {
        Origin: server.base,
        Cookie: `__Host-fv_session=${encodeURIComponent(old)}`,
        'X-CSRF-Token': s.csrf
      },
      body: (() => {
        const form = new FormData()
        form.append('image', new File([PNG_BYTES], 'r41_old.png', { type: 'image/png' }))
        return form
      })()
    })
    assert.equal(replay.status, 401)
  } finally { await s.context.close() }
})

test('11. 上传失败不会留下不完整媒体记录或残留文件', async () => {
  const s = await loggedInContext()
  try {
    const beforeRows = await dbAll('SELECT COUNT(*) AS c FROM media_files')
    const uploadDir = server.env.UPLOAD_DIR
    const beforeFiles = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).length : 0
    const bad = Buffer.from('not-a-real-png-content-just-text')
    const res = await browserUpload(s.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_fake.png',
      mime: 'image/png', bytes: bad, csrf: s.csrf
    })
    assert.equal(res.status, 415, JSON.stringify(res.body))
    assert.equal((await dbAll('SELECT COUNT(*) AS c FROM media_files'))[0].c, beforeRows[0].c)
    assert.equal(fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).length : 0, beforeFiles, '失败上传不得残留物理文件')
  } finally { await s.context.close() }
})

test('12. 上传成功后 SHA256 完整性验证通过', async () => {
  const s = await loggedInContext()
  try {
    const up = await browserUpload(s.page, {
      endpoint: '/api/upload/image', field: 'image', filename: 'r41_integrity.png',
      mime: 'image/png', bytes: PNG_BYTES, csrf: s.csrf
    })
    assert.equal(up.status, 200)
    const check = await s.page.evaluate(async () => {
      const res = await fetch('/api/upload/integrity', { credentials: 'include' })
      return { status: res.status, body: await res.json() }
    })
    assert.equal(check.status, 200, JSON.stringify(check.body))
    const summary = check.body.data.summary
    assert.ok(summary.total >= 1 && summary.ok === summary.total, JSON.stringify(summary))
    assert.equal(summary.integrityFailed, 0)
    assert.equal(summary.hashMismatch, 0)
    assert.ok(check.body.data.items?.some(i => i.actualSha256 === PNG_SHA256 && i.status === 'ok'), JSON.stringify(check.body.data.items))
    assertNoJwtInStorage(await storageSnapshot(s.page))
  } finally { await s.context.close() }
})

function assertNoJwtInStorage(snapshot) {
  for (const [k, v] of Object.entries(snapshot)) {
    if (k === 'familyvault_auth_token') {
      assert.ok(String(v || '').startsWith('cookie-session:'), 'Cookie 模式本地令牌只能是会话标记')
    }
    assert.ok(!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(v || '')), `localStorage 不得出现 JWT：${k}`)
  }
}
