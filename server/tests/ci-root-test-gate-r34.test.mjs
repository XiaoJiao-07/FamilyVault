// 第三十四阶段：根目录测试接入 CI 与测试可信度门禁（静态校验仓库配置本身）
//
// 运行：node --test server/tests/ci-root-test-gate-r34.test.mjs
//
// 目的：
// - 保证根目录 npm test 真实执行（三个测试文件存在、无跳过）；
// - 保证 build-and-smoke（Node 24）、windows-ntfs-recovery、node-runtime-compat（Node 24/26）
//   均执行根目录测试，且依赖安全门禁仍在测试之前；
// - 原有服务端/客户端/E2E/PWA/Staging/升级/Docker/Android 测试步骤未被删除；
// - 防止根目录测试退回「只读源码字符串而不执行真实行为」。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '../..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

function jobSection(ci, jobName) {
  const lines = ci.split(/\r?\n/)
  const start = lines.findIndex(line => new RegExp(`^  ${jobName}:\\s*$`).test(line))
  assert.ok(start >= 0, `ci.yml 缺少 Job ${jobName}`)
  const out = [lines[start]]
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i]) || /^\S/.test(lines[i])) break
    out.push(lines[i])
  }
  return out.join('\n')
}

test('根目录 npm test 指向真实存在的测试文件且未跳过/未删除既有文件', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.scripts?.test, 'package.json 缺少 test 脚本')
  for (const file of ['tests/smoke.test.mjs', 'tests/boundary.test.mjs', 'tests/plan-comparison.test.mjs']) {
    assert.ok(pkg.scripts.test.includes(file), `npm test 应包含 ${file}`)
    assert.ok(fs.existsSync(path.join(ROOT, file)), `缺少根目录测试文件 ${file}`)
  }
  for (const file of ['tests/smoke.test.mjs', 'tests/boundary.test.mjs', 'tests/plan-comparison.test.mjs']) {
    const src = read(file)
    assert.doesNotMatch(src, /\{\s*skip\s*:/, `${file} 不应跳过测试`)
    assert.doesNotMatch(src, /\.skip\s*\(/, `${file} 不应使用 .skip()`)
  }
})

test('CI 在 PR 更新时触发，并在 Node 24 / Node 26 与 Windows 执行根目录测试', () => {
  const ci = read('.github/workflows/ci.yml')

  // PR 同步更新必须触发工作流（无路径/分支过滤限制 pull_request）
  assert.match(ci, /^on:\s*$/m)
  assert.match(ci, /^\s{2}pull_request:\s*$/m, 'CI 必须由 pull_request 事件触发')
  assert.doesNotMatch(ci, /pull_request[\s\S]{0,120}paths-ignore/, '不得通过 paths-ignore 跳过 PR 测试')
  assert.doesNotMatch(ci, /pull_request:[\s\S]{0,120}branches-ignore/, '不得通过 branches-ignore 跳过 PR 测试')

  // build-and-smoke（Node 24）：依赖门禁在测试前，根目录 npm test 与既有服务端/客户端测试并存
  const buildJob = jobSection(ci, 'build-and-smoke')
  const gateIdx = buildJob.indexOf('node scripts/dependency-security-gate.mjs')
  const npmTestIdx = buildJob.indexOf('npm test')
  const serverTestsIdx = buildJob.indexOf('node --test server/tests/*.test.mjs')
  const clientTestsIdx = buildJob.indexOf('node --test client/tests/*.test.mjs')
  assert.ok(gateIdx > 0, 'build-and-smoke 必须执行依赖安全门禁')
  assert.ok(npmTestIdx > gateIdx, '根目录 npm test 必须在依赖安全门禁之后执行')
  assert.ok(serverTestsIdx > 0 && clientTestsIdx > 0, '不得删除服务端/客户端自动化测试步骤')
  for (const required of [
    'node --test e2e/release-browser-e2e.test.mjs',
    'node --test e2e/pwa-offline-e2e.test.mjs',
    'node --test e2e/media-cache-revocation-e2e.test.mjs',
    'npm run staging:acceptance',
    'npm run upgrade:acceptance',
    'node --test server/tests/staging-process-safety.test.mjs'
  ]) {
    assert.ok(buildJob.includes(required), `build-and-smoke 缺少既有验收步骤：${required}`)
  }

  // Windows NTFS Job 执行根目录测试与服务端全量测试
  const windowsJob = jobSection(ci, 'windows-ntfs-recovery')
  assert.ok(windowsJob.includes('npm test'), 'Windows NTFS Job 必须执行根目录 npm test')
  assert.match(windowsJob, /node --test 'server\/tests\/\*\.test\.mjs'/, 'Windows Job 必须保留服务端全量测试')

  // Node 24 / 26 兼容矩阵均执行根目录测试、服务端与客户端测试
  const compatJob = jobSection(ci, 'node-runtime-compat')
  assert.match(compatJob, /node-version:\s*\[24,\s*26\]/, '兼容矩阵必须包含 Node 24 与 Node 26')
  assert.ok(compatJob.includes('npm test'), 'Node 24/26 兼容矩阵必须执行根目录 npm test')
  assert.ok(compatJob.includes('node --test server/tests/*.test.mjs'), '兼容矩阵必须保留服务端测试')
  assert.ok(compatJob.includes('node --test client/tests/*.test.mjs'), '兼容矩阵必须保留客户端测试')
  assert.ok(compatJob.includes('node scripts/dependency-security-gate.mjs'), '兼容矩阵必须保留依赖门禁')

  // Docker 与 Android 验收 Job 保留
  for (const job of [
    'docker-deploy-acceptance',
    'android-build-acceptance',
    'android-api24-feasibility',
    'android-api24-emulator',
    'android-emulator-acceptance'
  ]) {
    assert.ok(jobSection(ci, job).length > 0, `CI 缺少既有 Job ${job}`)
  }
  const dockerJob = jobSection(ci, 'docker-deploy-acceptance')
  assert.ok(dockerJob.includes('node scripts/docker-acceptance.mjs'), 'Docker 验收步骤不得删除')
})

test('根目录测试可信度：关键安全场景使用真实 HTTP 集成与真实生产实现，不退回纯静态字符串断言', () => {
  const smoke = read('tests/smoke.test.mjs')
  const boundary = read('tests/boundary.test.mjs')
  const plan = read('tests/plan-comparison.test.mjs')
  const helper = read('tests/helpers/real-server.mjs')

  // 真实服务：启动生产 app（createApp + initDatabase），使用真实 sql.js 数据库与临时目录
  assert.match(helper, /initDatabase\(\)/)
  assert.match(helper, /createApp\(\)/)
  assert.match(helper, /app\.listen\(0, '127\.0\.0\.1'/)
  assert.match(helper, /await import\('\.\.\/\.\.\/server\/src\/app\.js'\)/, '测试辅助应加载真实生产 app')
  assert.match(helper, /await import\('\.\.\/\.\.\/server\/src\/models\/database\.js'\)/, '测试辅助应加载真实数据库模块')
  assert.doesNotMatch(helper, /\b(?:jest|sinon|mockImplementation|mockResolvedValue)\b/, '测试辅助不得以 mock 框架替换真实服务端实现')

  // smoke / boundary 使用真实 HTTP 请求（fetch），而不是只读源码判断行为
  assert.match(smoke, /startRealServer\(\)/)
  assert.ok((smoke.match(/await fetch\(/g) || []).length >= 5, 'smoke 应通过真实 HTTP 验证行为')
  assert.match(boundary, /startRealServer\(\)/)
  assert.ok((boundary.match(/await fetch\(/g) || []).length >= 20, 'boundary 应通过真实 HTTP 验证安全边界')
  for (const token of ['Authorization', '/api/auth/logout', '/api/upload/image', 'media-session-revoked', 'media-link-invalid']) {
    assert.ok(boundary.includes(token), `boundary 真实 HTTP 回归缺少关键断言 ${token}`)
  }

  // plan-comparison 的方案 A 必须使用真实生产写入服务 + 真实 SQLite，而非复制旧模拟逻辑
  assert.match(plan, /from '\.\.\/server\/src\/services\/familyData\.js'/)
  assert.match(plan, /from '\.\.\/server\/src\/models\/database\.js'/)
  assert.match(plan, /writeFamilyData\(db,/)
  assert.match(plan, /createMemoryDatabase\(\)/)
  assert.doesNotMatch(plan, /function makePlanA\(\)\s*\{[\s\S]*baseVersion\s*&&\s*baseVersion\s*!==/, '禁止恢复与生产不一致的模拟实现')
  assert.match(plan, /missing-base-version/, '必须断言缺失 baseVersion 被 409 拒绝')
})
