import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')
const EXPECTED_MAJOR = '24'

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

test('Node 运行时版本约束统一为 24（.nvmrc / engines / Dockerfile / CI）', () => {
  assert.equal(read('.nvmrc').trim(), EXPECTED_MAJOR, '.nvmrc 必须固定为 24')

  const dockerfile = read('Dockerfile')
  const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map(m => m[1])
  assert.ok(froms.length >= 2, 'Dockerfile 应为多阶段构建')
  for (const image of froms) {
    assert.match(image, new RegExp(`^node:${EXPECTED_MAJOR}-`), `Dockerfile 基础镜像必须为 Node ${EXPECTED_MAJOR}：${image}`)
  }
  assert.doesNotMatch(dockerfile, /node:(18|20|22)-/, 'Dockerfile 不得残留旧 Node 镜像')

  const ci = read('.github/workflows/ci.yml')
  const versions = [...ci.matchAll(/node-version:\s*(\S+)/g)].map(m => m[1])
  assert.ok(versions.length >= 2, 'CI 应包含多个 setup-node 配置')
  for (const v of versions) assert.equal(v, EXPECTED_MAJOR, `CI setup-node 必须使用 Node ${EXPECTED_MAJOR}，实际 ${v}`)

  for (const manifest of ['package.json', 'server/package.json', 'client/package.json']) {
    const pkg = JSON.parse(read(manifest))
    assert.equal(pkg.engines?.node, '>=24.0.0', `${manifest} 必须声明一致的 engines.node`)
  }
})

test('发布文档同步 Node 24 要求且不残留已停止支持的 Node 20 指引', () => {
  const readme = read('README.md')
  assert.match(readme, /Node\.js >= 24\.x/, 'README 环境要求必须为 Node.js 24')
  assert.doesNotMatch(readme, /Node\.js >= 18\.x/, 'README 不得残留 Node 18 要求')

  const quickstart = read('docs/QUICKSTART.md')
  assert.match(quickstart, /Node\.js 24\.x/, 'QUICKSTART 必须为 Node.js 24')
  assert.doesNotMatch(quickstart, /Node\.js 18\.x/, 'QUICKSTART 不得残留 Node 18 要求')

  const runbook = read('docs/RELEASE_OPERATIONS_RUNBOOK.md')
  assert.match(runbook, /node:24-alpine/, '运行手册必须记录 node:24-alpine 镜像')
  assert.match(runbook, /Node 24 LTS/, '运行手册必须说明 Node 24 LTS 要求')
  assert.doesNotMatch(runbook, /node:20-alpine|Node 20 推荐/, '运行手册不得残留 Node 20 部署指引')
})

test('Docker 验收脚本校验容器运行时为 Node 24', () => {
  const script = read('scripts/docker-acceptance.mjs')
  assert.match(script, /process\.version/, 'Docker 验收应读取容器内 Node 版本')
  assert.match(script, /\^v24\\\./, 'Docker 验收必须断言容器运行时为 v24.x')
})
