// 根目录冒烟/契约守卫：node --test tests/smoke.test.mjs
// 目的：AI 改完代码后，先证明核心契约没被改坏，再谈功能。
// 第三十四阶段：关键入口改为对真实 Express 应用发送真实 HTTP 请求；数据契约与实际建表/文档双向核对。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { startRealServer, PNG } from './helpers/real-server.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(path.join(root, p), 'utf8')

let srv
before(async () => { srv = await startRealServer() })
after(async () => { if (srv) await srv.close() })

test('健康检查接口存在且返回 ok（真实 HTTP）', async () => {
  const res = await fetch(`${srv.base}/api/health`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.status, 'ok')
  assert.equal(body.version, '1.0.0')
  assert.ok(Number.isFinite(Date.parse(body.timestamp)), 'health.timestamp 应为可解析时间')
})

test('核心路由全部挂载（真实 HTTP 探测，不以静态字符串替代）', async () => {
  const probes = [
    ['auth', '/api/auth/me', 401],
    ['data', '/api/data', 401],
    ['family', '/api/family', 401],
    ['interview', '/api/interview/ai-status', 401],
    ['graph（已下线）', '/api/graph/members', 410],
    ['capsule（已下线）', '/api/capsule/list', 410],
    ['upload', '/api/upload/manifest', 401],
    ['geo', '/api/geo/search', 400]
  ]
  for (const [name, url, expected] of probes) {
    const res = await fetch(`${srv.base}${url}`)
    assert.equal(res.status, expected, `${name} 路由应挂载并返回 ${expected}，实际 ${res.status}`)
  }
  const legacy = await (await fetch(`${srv.base}/api/graph/members`)).json()
  assert.equal(legacy.reason, 'legacy-endpoint-disabled')
  const capsule = await (await fetch(`${srv.base}/api/capsule/list`)).json()
  assert.equal(capsule.reason, 'legacy-endpoint-disabled')
})

test('数据契约与实际建表一致（schema.js 建表清单与 docs/SCHEMA.md 双向核对）', () => {
  const schemaSrc = read('server/src/models/schema.js')
  const schemaDoc = read('docs/SCHEMA.md')
  const tables = [...new Set([...schemaSrc.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g)].map((m) => m[1]))].sort()
  assert.ok(tables.length >= 18, `核心表数量异常：${tables.length}`)
  assert.ok(tables.includes('auth_sessions'), '缺少 auth_sessions 建表')
  assert.ok(tables.includes('family_join_archives'), '缺少 family_join_archives 建表')
  for (const table of tables) {
    assert.ok(schemaDoc.includes(`\`${table}\``), `docs/SCHEMA.md 未记录表 ${table}，契约与实现已漂移`)
  }
  const documented = [...schemaDoc.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]).sort()
  assert.deepEqual(documented, tables, 'docs/SCHEMA.md 记录的表集合必须与实际建表完全一致')
})

test('交接与证据文档齐全', () => {
  for (const f of ['AGENTS.md', 'docs/SCHEMA.md', 'docs/EVIDENCE.md', 'tests/REGRESSION.md', 'README.md', 'LICENSE']) {
    assert.ok(existsSync(path.join(root, f)), `缺少 ${f}`)
  }
})

test('媒体文件不公开暴露：未签名访问拒绝，仅签名 URL 可下载（真实 HTTP）', async () => {
  const user = await srv.register('smoke_media')
  const photo = await srv.uploadPng(user.token, 'smoke.png')

  // 1) /uploads 静态直链不对外暴露（不返回文件内容）
  const raw = await fetch(`${srv.base}/uploads/${encodeURIComponent(photo.filename)}`)
  assert.equal(raw.status, 404, '/uploads 目录不应被静态公开')
  assert.notEqual(raw.headers.get('content-type'), 'image/png')

  // 2) 签名 URL 缺少签名参数被拒绝
  const unsigned = await fetch(`${srv.base}/api/upload/${encodeURIComponent(photo.filename)}`)
  assert.equal(unsigned.status, 403)
  assert.equal((await unsigned.json()).reason, 'media-link-invalid')

  // 3) 上传返回的签名 URL 可正常下载且不缓存
  const signed = await fetch(`${srv.base}${photo.url}`)
  assert.equal(signed.status, 200)
  assert.equal(signed.headers.get('cache-control'), 'private, no-store')
  const bytes = Buffer.from(await signed.arrayBuffer())
  assert.deepEqual(bytes, PNG, '签名 URL 返回的字节应与上传内容一致')
})
