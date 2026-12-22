// 零依赖冒烟/回归守卫：node --test tests/smoke.test.mjs
// 目的：AI 改完代码后，先证明核心契约没被改坏，再谈功能。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(path.join(root, p), 'utf8')

test('健康检查接口存在且返回 ok', () => {
  const app = read('server/src/app.js')
  assert.match(app, /app\.get\('\/api\/health'/)
  assert.match(app, /status:\s*'ok'/)
})

test('核心路由全部挂载', () => {
  const app = read('server/src/app.js')
  for (const r of ['auth', 'data', 'family', 'interview', 'graph', 'capsule', 'upload', 'geo']) {
    assert.match(app, new RegExp(`/api/${r}`), `缺少 /api/${r} 路由`)
  }
})

test('数据契约与实际建表一致', () => {
  const db = read('server/src/models/database.js')
  const schema = read('docs/SCHEMA.md')
  const tables = [...db.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g)].map((m) => m[1])
  assert.ok(tables.length >= 10, '核心表数量异常')
  for (const t of tables) {
    assert.ok(schema.includes(t), `docs/SCHEMA.md 未记录表 ${t}，契约与实现已漂移`)
  }
})

test('交接与证据文档齐全', () => {
  for (const f of ['AGENTS.md', 'docs/SCHEMA.md', 'docs/EVIDENCE.md', 'tests/REGRESSION.md', 'README.md', 'LICENSE']) {
    assert.ok(existsSync(path.join(root, f)), `缺少 ${f}`)
  }
})

test('媒体文件不公开暴露（走签名校验）', () => {
  const app = read('server/src/app.js')
  assert.doesNotMatch(app, /express\.static\([^)]*uploads/, 'uploads 目录不应被静态公开')
})
