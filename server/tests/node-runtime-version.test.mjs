// 配置/文档契约静态检查（第三十五阶段分类说明）
//
// 目的：核对 Node 运行时版本约束（.nvmrc、engines、Dockerfile 基础镜像、CI 版本矩阵、
// 发布文档 LTS 描述与 Docker 验收脚本的版本断言）。这些是配置与文档一致性事实；
// 真实运行时行为由 CI 的 Node 24/26 矩阵实际执行验证（服务端、客户端、根目录测试、构建）。
// 本文件不包含业务行为断言，也不替代任何业务测试。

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

test('Node 运行时版本约束：.nvmrc / engines / Dockerfile 固定 Node 24，CI 增加 Node 24/26 兼容矩阵', () => {
  assert.equal(read('.nvmrc').trim(), EXPECTED_MAJOR, '.nvmrc 必须固定为 24')

  const dockerfile = read('Dockerfile')
  const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map(m => m[1])
  assert.ok(froms.length >= 2, 'Dockerfile 应为多阶段构建')
  for (const image of froms) {
    assert.match(image, new RegExp(`^node:${EXPECTED_MAJOR}-`), `Dockerfile 基础镜像必须为 Node ${EXPECTED_MAJOR}：${image}`)
  }
  assert.doesNotMatch(dockerfile, /node:(18|20|22|26)-/, 'Dockerfile 不得残留旧 Node 镜像，也不得未经验证直接升级到 Node 26')

  const ci = read('.github/workflows/ci.yml')
  const versions = [...ci.matchAll(/^\s*node-version:\s*(\S+)\s*$/gm)].map(m => m[1])
  assert.ok(versions.length >= 4, 'CI 应包含多个 setup-node 配置')
  for (const v of versions) {
    assert.ok(v === EXPECTED_MAJOR || v === '${{ matrix.node-version }}', `CI setup-node 只能使用 Node ${EXPECTED_MAJOR} 或兼容矩阵变量，实际 ${v}`)
  }
  assert.ok(versions.filter(v => v === EXPECTED_MAJOR).length >= 3, '主构建/Docker/Android 构建 Job 必须固定使用 Node 24')

  const matrixMatch = ci.match(/matrix:\s*\n\s*node-version:\s*\[([^\]]+)\]/)
  assert.ok(matrixMatch, 'CI 必须包含 Node 运行时兼容矩阵（node-version: [24, 26]）')
  const matrixVersions = matrixMatch[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, ''))
  assert.deepEqual(matrixVersions, ['24', '26'], 'Node 兼容矩阵必须覆盖 Node 24 与 Node 26')
  assert.match(ci, /node-runtime-compat:/, 'CI 必须包含 node-runtime-compat Job')
  assert.match(ci, /node scripts\/android-build-acceptance\.mjs --sync-only/, '兼容矩阵必须验证 Capacitor 9 工具链同步')

  for (const manifest of ['package.json', 'server/package.json', 'client/package.json']) {
    const pkg = JSON.parse(read(manifest))
    assert.equal(pkg.engines?.node, '>=24.0.0', `${manifest} 必须声明一致的 engines.node`)
  }
})

test('发布文档同步 Node 24/26 LTS 状态且不残留已停止支持的 Node 20 指引', () => {
  const readme = read('README.md')
  assert.match(readme, /Node\.js >= 24\.x/, 'README 环境要求必须为 Node.js 24+')
  assert.match(readme, /Node\.js 24 为 Maintenance LTS/, 'README 必须说明 Node.js 24 为 Maintenance LTS')
  assert.match(readme, /Node\.js 26 为当前 Active LTS/, 'README 必须说明 Node.js 26 为当前 Active LTS')
  assert.doesNotMatch(readme, /Node\.js >= 18\.x/, 'README 不得残留 Node 18 要求')
  assert.doesNotMatch(readme, /24\.x（当前 LTS/, 'README 不得把 Node 24 描述为当前唯一 LTS')

  const quickstart = read('docs/QUICKSTART.md')
  assert.match(quickstart, /Node\.js 24\.x（Maintenance LTS）或 26\.x（当前 Active LTS）/, 'QUICKSTART 必须准确描述 Node 24/26 的 LTS 状态')
  assert.doesNotMatch(quickstart, /Node\.js 18\.x/, 'QUICKSTART 不得残留 Node 18 要求')
  assert.doesNotMatch(quickstart, /24\.x（当前 LTS）/, 'QUICKSTART 不得把 Node 24 描述为当前唯一 LTS')

  const runbook = read('docs/RELEASE_OPERATIONS_RUNBOOK.md')
  assert.match(runbook, /node:24-alpine/, '运行手册必须记录 node:24-alpine 镜像')
  assert.match(runbook, /Node 24 LTS/, '运行手册必须说明 Node 24 LTS 要求')
  assert.match(runbook, /Node 24 LTS 处于 Maintenance 阶段/, '运行手册必须说明 Node 24 为 Maintenance LTS')
  assert.match(runbook, /Node\.js 26 为当前 Active LTS/, '运行手册必须说明 Node 26 为当前 Active LTS')
  assert.match(runbook, /CI 运行时兼容矩阵同时验证 Node\.js 24 与 Node\.js 26/, '运行手册必须记录 Node 24/26 兼容矩阵')
  assert.match(runbook, /不得直接把生产 Docker 镜像升级到 Node 26/, '运行手册必须保留禁止未经验证升级生产镜像的约束')
  assert.doesNotMatch(runbook, /node:20-alpine|Node 20 推荐/, '运行手册不得残留 Node 20 部署指引')
})

test('Docker 验收脚本校验容器运行时为 Node 24', () => {
  const script = read('scripts/docker-acceptance.mjs')
  assert.match(script, /process\.version/, 'Docker 验收应读取容器内 Node 版本')
  assert.match(script, /\^v24\\\./, 'Docker 验收必须断言容器运行时为 v24.x')
})
