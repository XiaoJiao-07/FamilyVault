// 配置/依赖契约静态检查（第三十五阶段分类说明）
//
// 目的：核对 CI 工作流 Action 版本、步骤顺序、Dockerfile 多阶段构建、server 生产依赖闭包
// 与锁文件安装脚本、非 root 运行与旧卷迁移参数等「配置事实」。这类事实不在 HTTP 运行时产生，
// 适合以静态读取校验；它们不替代任何业务行为测试。
// 对应的真实行为验证：
// - 根目录测试接入 CI：ci-root-test-gate-r34.test.mjs + 实际 CI 运行结果（根目录 npm test 22 项）；
// - 非 root/旧卷迁移与运行时加固：docker-path-safety-r32 / docker-volume-migration-safety /
//   docker-shared-volume-r33.test.mjs 的真实文件系统与真实子进程测试；
// - 依赖安装脚本与生产依赖闭包：仓库 dependency-security-gate 与依赖安全门禁测试。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { permissionFailuresForStats } from '../../scripts/docker-permission-check.mjs'
import { parseArgs, assertBackupLocation } from '../../scripts/docker-volume-migrate.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

function splitDockerStages(dockerfile) {
  const lines = dockerfile.split(/\r?\n/)
  const stages = []
  let current = null
  for (const line of lines) {
    const m = line.match(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i)
    if (m) {
      current = { image: m[1], name: m[2] || '', lines: [] }
      stages.push(current)
      continue
    }
    if (current) current.lines.push(line)
  }
  return stages
}

// 按顶层 Job 名拆分 ci.yml（jobs: 下的两空格缩进键），返回 { jobName: jobText }
function splitJobs(ci) {
  const lines = ci.split(/\r?\n/)
  const jobs = {}
  let current = null
  let inJobs = false
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true
      continue
    }
    if (!inJobs) continue
    if (/^\S/.test(line)) break
    const m = line.match(/^  ([A-Za-z0-9_-]+):\s*$/)
    if (m) {
      current = []
      jobs[m[1]] = current
      continue
    }
    if (current) current.push(line)
  }
  const out = {}
  for (const [name, jobLines] of Object.entries(jobs)) out[name] = jobLines.join('\n')
  return out
}

test('CI 工作流全部 Action 为已审查版本（Node 24 运行时主版本 + 固定版本 Android 模拟器 Action）', () => {
  const ci = read('.github/workflows/ci.yml')
  const jobs = splitJobs(ci)
  const expectedJobs = ['build-and-smoke', 'windows-ntfs-recovery', 'node-runtime-compat', 'android-build-acceptance', 'android-api24-feasibility', 'android-api24-emulator', 'android-emulator-acceptance', 'docker-deploy-acceptance', 'cookie-e2e-and-migration', 'browser-cookie-cross-platform', 'android-cookie-webview-acceptance', 'ios-cookie-webview-acceptance']
  assert.deepEqual(Object.keys(jobs).sort(), expectedJobs.sort(), 'CI Job 集合应符合第十八/二十四阶段结构，并包含第四十一阶段 Cookie E2E / 跨平台浏览器 / Android Cookie WebView 验收及第四十二阶段 iOS WKWebView Cookie 验收')

  const checkouts = [...ci.matchAll(/uses:\s*actions\/checkout@(\S+)/g)].map(m => m[1])
  const setupNodes = [...ci.matchAll(/uses:\s*actions\/setup-node@(\S+)/g)].map(m => m[1])
  const setupJavas = [...ci.matchAll(/uses:\s*actions\/setup-java@(\S+)/g)].map(m => m[1])
  assert.equal(checkouts.length, 12, '全部 12 个 Job 都应使用 actions/checkout')
  assert.equal(setupNodes.length, 12, '全部 12 个 Job 都应使用 actions/setup-node')
  assert.deepEqual(setupJavas, ['v6', 'v6', 'v6', 'v6', 'v6'], 'Android 构建/API 24 可行性/API 24 模拟器/模拟器验收/Cookie WebView 验收应使用 actions/setup-java@v6')
  for (const ref of checkouts) {
    assert.equal(ref, 'v6', `actions/checkout 必须使用支持 Node 24 运行时的 v6，实际 ${ref}`)
  }
  for (const ref of setupNodes) {
    assert.equal(ref, 'v7', `actions/setup-node 必须使用支持 Node 24 运行时的 v7，实际 ${ref}`)
  }
  assert.doesNotMatch(ci, /actions\/(checkout|setup-node|setup-java)@v[1-5]\b/, 'CI 不得残留旧版本 Action')
  const allowedUse = /uses:\s*(?:actions\/(?:checkout@v6|setup-node@v7|setup-java@v6|upload-artifact@v7|download-artifact@v7)|reactivecircus\/android-emulator-runner@v2\.38\.0)(?:\s|$)/
  for (const line of ci.split(/\r?\n/).filter(l => /^\s*-?\s*uses:/.test(l))) {
    assert.match(line.trim(), allowedUse, `引入了未经审查或未固定版本的 Action：${line.trim()}`)
  }
  assert.match(ci, /distribution:\s*temurin/, 'Android 构建与模拟器验收必须使用 Temurin JDK')
  assert.equal((ci.match(/java-version:\s*['"]?21['"]?/g) || []).length, 5, 'Capacitor 9 要求 Java 21 编译（cap sync 生成 JavaVersion.VERSION_21），含 Cookie WebView 验收 Job')

  // 模拟器 Action 必须固定精确版本且运行于 Node 24 运行时（v2.38.0 的 action.yml 声明 using: node24）
  assert.match(jobs['android-emulator-acceptance'], /uses:\s*reactivecircus\/android-emulator-runner@v2\.38\.0/, '模拟器验收必须固定 android-emulator-runner@v2.38.0')
  const emulatorActionRefs = [...ci.matchAll(/android-emulator-runner@(\S+)/g)].map(m => m[1])
  assert.ok(emulatorActionRefs.length >= 1, '必须使用 android-emulator-runner')
  for (const ref of emulatorActionRefs) {
    assert.equal(ref, 'v2.38.0', `模拟器 Action 不得使用浮动版本，实际 ${ref}`)
  }

  // Node 版本：主构建/Docker/Android 构建/模拟器固定 24，兼容矩阵覆盖 24/26
  assert.match(jobs['build-and-smoke'], /node-version:\s*24\b/, 'build-and-smoke 固定 Node 24')
  assert.match(jobs['android-build-acceptance'], /node-version:\s*24\b/, 'Android 构建固定 Node 24')
  assert.match(jobs['android-emulator-acceptance'], /node-version:\s*24\b/, '模拟器验收固定 Node 24')
  assert.match(jobs['docker-deploy-acceptance'], /node-version:\s*24\b/, 'Docker Job 固定 Node 24')
  assert.match(jobs['node-runtime-compat'], /node-version:\s*\$?\{\{\s*matrix\.node-version\s*\}\}/, '兼容矩阵 Job 必须使用 matrix.node-version')
  assert.match(jobs['node-runtime-compat'], /node-version:\s*\[24,\s*26\]/, '兼容矩阵必须覆盖 Node 24 与 Node 26')

  const cacheCount = (ci.match(/cache:\s*npm/g) || []).length
  assert.equal(cacheCount, 11, '既有七个 Job 与 Cookie E2E / 跨平台浏览器 / Cookie WebView 验收 / iOS WKWebView 验收均应配置 npm 缓存')
  assert.doesNotMatch(jobs['docker-deploy-acceptance'], /cache:\s*npm/, 'docker Job 原缓存行为保持不变（未配置 cache）')
  assert.doesNotMatch(jobs['android-build-acceptance'], /docker/, 'Android 构建 Job 不应依赖 Docker')

  // 第二十四阶段：Windows NTFS 真实文件系统恢复持久化验证 Job
  const windowsJob = jobs['windows-ntfs-recovery']
  assert.match(windowsJob, /runs-on:\s*windows-latest/, 'Windows 持久化验证必须运行在 windows-latest（真实 NTFS）')
  assert.match(windowsJob, /node-version:\s*24\b/, 'Windows 持久化验证固定 Node 24')
  assert.match(windowsJob, /FileSystemType -ne 'NTFS'|FileSystemType.*NTFS/, 'Windows Job 必须显式确认 NTFS 文件系统')
  for (const testFile of [
    'recovery-marker-cleanup-durability.test.mjs',
    'recovery-marker-durability.test.mjs',
    'recovery-marker-edge-cases.test.mjs',
    'recovery-session-revocation.test.mjs',
    'database-backup-recovery.test.mjs',
    'media-durability.test.mjs',
    'media-backup.test.mjs',
    'media-handle-cleanup-safety.test.mjs'
  ]) {
    assert.ok(windowsJob.includes(testFile), `Windows Job 必须运行恢复持久化测试 ${testFile}`)
  }
  assert.match(windowsJob, /Windows NTFS 数据卷迁移[\s\S]*严格持久化专项测试/, 'Windows NTFS Job 必须显式运行迁移严格持久化专项测试')
  assert.match(windowsJob, /node --test server\/tests\/docker-volume-migration-safety\.test\.mjs/, 'Windows NTFS Job 必须运行 docker-volume-migration-safety 真实文件系统测试')
  assert.match(windowsJob, /node --test 'server\/tests\/\*\.test\.mjs'/, 'Windows Job 必须运行服务端全量测试回归')

  // 第二十五阶段：Linux 与 Windows CI 均显式运行媒体备份/恢复严格持久化专项测试
  assert.match(jobs['build-and-smoke'], /node --test server\/tests\/media-durability\.test\.mjs server\/tests\/media-backup\.test\.mjs server\/tests\/media-archive\.test\.mjs server\/tests\/media-switch-compat\.test\.mjs server\/tests\/media-handle-cleanup-safety\.test\.mjs/, 'Linux CI 必须显式运行媒体备份/恢复严格持久化与句柄/符号链接安全专项测试')
  assert.match(windowsJob, /Windows NTFS 媒体备份与恢复严格持久化及句柄\/符号链接安全专项测试/, 'Windows NTFS Job 必须运行媒体备份/恢复严格持久化与句柄/符号链接安全专项测试')
  assert.match(windowsJob, /node --test server\/tests\/media-durability\.test\.mjs server\/tests\/media-backup\.test\.mjs server\/tests\/media-archive\.test\.mjs server\/tests\/media-switch-compat\.test\.mjs server\/tests\/media-handle-cleanup-safety\.test\.mjs/, 'Windows NTFS Job 必须显式运行 media-durability 与 media-handle-cleanup-safety 专项测试')
})

test('CI 门禁与验收步骤顺序：依赖门禁在测试前、构建校验在构建后、PWA 离线 E2E 与 Android 真实验收均接入', () => {
  const ci = read('.github/workflows/ci.yml')
  const jobs = splitJobs(ci)
  const buildJob = jobs['build-and-smoke']
  const gateIdx = buildJob.indexOf('node scripts/dependency-security-gate.mjs')
  const testIdx = buildJob.indexOf('node --test server/tests/*.test.mjs')
  const buildIdx = buildJob.indexOf('npm run build')
  const verifyIdx = buildJob.indexOf('node scripts/verify-client-build.mjs')
  const installIdx = buildJob.indexOf('npx playwright install --with-deps chromium')
  const e2eIdx = buildJob.indexOf('node --test e2e/release-browser-e2e.test.mjs')
  const pwaIdx = buildJob.indexOf('node --test e2e/pwa-offline-e2e.test.mjs')
  assert.ok(gateIdx > 0, 'build-and-smoke 必须执行依赖安全门禁')
  assert.ok(gateIdx < testIdx, '依赖安全门禁必须在自动化测试前执行并在失败时阻断 CI')
  assert.ok(verifyIdx > buildIdx, '客户端构建产物校验必须在 npm run build 之后执行')
  assert.ok(installIdx > buildIdx, '浏览器 E2E 依赖必须在构建后安装')
  assert.ok(e2eIdx > installIdx, '浏览器 E2E 必须在安装 Chromium 之后执行')
  assert.ok(pwaIdx > e2eIdx, 'PWA 离线/网络恢复 E2E 必须在浏览器 E2E 之后执行')

  const compatJob = jobs['node-runtime-compat']
  assert.match(compatJob, /node scripts\/dependency-security-gate\.mjs/, '兼容矩阵必须执行依赖安全门禁')
  assert.match(compatJob, /node --test server\/tests\/\*\.test\.mjs/, '兼容矩阵必须运行服务端全量测试')
  assert.match(compatJob, /node --test client\/tests\/\*\.test\.mjs/, '兼容矩阵必须运行客户端测试')
  assert.match(compatJob, /npm run build/, '兼容矩阵必须执行前端构建')
  assert.match(compatJob, /node scripts\/verify-client-build\.mjs/, '兼容矩阵必须校验 PWA 构建产物')
  assert.match(compatJob, /node scripts\/android-build-acceptance\.mjs --sync-only/, '兼容矩阵必须执行 Capacitor 9 同步链路校验')

  const androidJob = jobs['android-build-acceptance']
  assert.match(androidJob, /node scripts\/android-build-acceptance\.mjs --release/, 'Android Job 必须执行含 Release APK/AAB 的构建验收脚本')
  assert.match(androidJob, /node scripts\/verify-client-build\.mjs/, 'Android Job 应先校验 Web 构建产物')
  assert.match(androidJob, /git ls-files \| grep -Ei/, 'Android Job 必须检查未提交签名密钥')

  const emulatorJob = jobs['android-emulator-acceptance']
  assert.match(emulatorJob, /node scripts\/android-emulator-acceptance\.mjs --build-only/, '模拟器 Job 必须先构建验收 APK')
  assert.match(emulatorJob, /node scripts\/android-emulator-acceptance\.mjs --run/, '模拟器 Job 必须在模拟器内执行验收脚本')
  assert.match(emulatorJob, /api-level:\s*\[26,\s*34,\s*36\]/, '模拟器矩阵必须覆盖 Android 8.0（API 26）及当前主流版本 API 34/36')
  assert.match(emulatorJob, /uses:\s*actions\/upload-artifact@v7/, '模拟器 Job 必须上传验收证据')
  assert.match(emulatorJob, /if:\s*always\(\)/, '验收证据必须始终上传（含失败场景）')

  const dockerJob = jobs['docker-deploy-acceptance']
  assert.match(dockerJob, /node scripts\/docker-acceptance\.mjs/, 'Docker Job 保持不变')
})

test('Dockerfile 运行阶段仅安装 server workspace 生产依赖（不含客户端 Vue/Vant/Capacitor/Vite 工具链）', () => {
  const dockerfile = read('Dockerfile')
  const stages = splitDockerStages(dockerfile)
  assert.equal(stages.length, 2, 'Dockerfile 应包含构建与运行两个阶段')
  const [buildStage, runtimeStage] = stages
  assert.equal(buildStage.name, 'build')
  assert.match(buildStage.image, /^node:24-alpine$/)

  const buildRun = buildStage.lines.filter(l => /^RUN\s+npm ci\b/.test(l.trim())).join('\n')
  assert.match(buildRun, /npm ci --no-audit --no-fund/, '构建阶段应保持完整依赖安装与前端构建')

  const runtimeRuns = runtimeStage.lines.filter(l => /^RUN\s+npm ci\b/.test(l.trim()))
  assert.equal(runtimeRuns.length, 1, '运行阶段应只有一条生产依赖安装命令')
  const cmd = runtimeRuns[0].trim()
  assert.match(cmd, /--omit=dev\b/, '运行阶段必须省略 devDependencies')
  assert.match(cmd, /--workspace=server\b/, '运行阶段必须仅安装 server workspace')
  assert.match(cmd, /--include-workspace-root=false\b/, '运行阶段不得安装根 workspace 依赖')
  assert.match(cmd, /--ignore-scripts\b/, '运行阶段应忽略安装脚本（server 依赖均无安装脚本）')
  assert.match(cmd, /--no-audit\b/, '保持 --no-audit 行为')
  assert.match(cmd, /--no-fund\b/, '保持 --no-fund 行为')
  assert.doesNotMatch(cmd, /--workspace=client\b/, '运行阶段不得安装 client workspace')

  const runtimeCopies = runtimeStage.lines.filter(l => /^COPY\s+/.test(l.trim()))
  const joined = runtimeCopies.join('\n')
  assert.match(joined, /COPY --from=build \/app\/client\/dist client\/dist/, '运行阶段必须复制构建阶段生成的前端产物 client/dist')
  assert.doesNotMatch(joined, /^COPY\s+client\/\s+client\//m, '运行阶段不得复制 client 源码')
  assert.match(joined, /COPY server\/ server\//, '运行阶段必须复制服务端代码')
  assert.match(runtimeStage.lines.join('\n'), /CMD \["node", "server\/src\/app\.js"\]/, '启动命令保持 node server/src/app.js')
  assert.match(runtimeStage.lines.join('\n'), /^HEALTHCHECK /m, '运行阶段保留健康检查')
})

test('服务端依赖清单包含全部运行依赖且不含客户端/移动端工具链', () => {
  const serverPkg = JSON.parse(read('server/package.json'))
  const deps = Object.keys(serverPkg.dependencies || {})
  for (const name of ['express', 'cors', 'dotenv', 'sql.js', 'multer', 'axios', 'node-cron', 'bcryptjs', 'jsonwebtoken']) {
    assert.ok(deps.includes(name), `server/package.json 缺少运行依赖 ${name}`)
  }
  const clientPkg = JSON.parse(read('client/package.json'))
  const clientOnly = [
    'vue', 'vant', '@capacitor/core', '@capacitor/android', '@capacitor/cli',
    'vite', 'd3', 'leaflet', 'pinia', 'vue-router', '@vant/use',
    '@tencent-ai/workbuddy-cloud-sdk', '@vitejs/plugin-vue', 'vite-plugin-pwa'
  ]
  for (const name of clientOnly) {
    assert.ok(!deps.includes(name), `server/package.json 不应声明客户端依赖 ${name}`)
    assert.ok(
      (clientPkg.dependencies && name in clientPkg.dependencies) || (clientPkg.devDependencies && name in clientPkg.devDependencies),
      `客户端依赖 ${name} 应保留在 client/package.json（不得为瘦身破坏 workspace 构建）`
    )
  }
})

test('锁文件确认 server 生产依赖闭包不存在安装脚本（--ignore-scripts 安全）且依赖完整', () => {
  const lock = JSON.parse(read('package-lock.json'))
  const pkgs = lock.packages || {}
  const serverEntry = pkgs['server']
  assert.ok(serverEntry && serverEntry.dependencies, '锁文件应包含 server workspace 的生产依赖')
  for (const name of ['express', 'sql.js', 'bcryptjs', 'jsonwebtoken', 'axios']) {
    assert.ok(serverEntry.dependencies[name], `锁文件 server workspace 缺少 ${name}`)
  }

  // 计算 server 生产依赖闭包（按 npm 向上解析规则，仅统计锁文件中实际存在的条目）
  const resolveFrom = (fromKey, name) => {
    if (!fromKey) {
      return pkgs[`node_modules/${name}`] ? `node_modules/${name}` : (pkgs[`server/node_modules/${name}`] ? `server/node_modules/${name}` : null)
    }
    let cur = fromKey
    while (true) {
      const candidate = cur ? `${cur}/node_modules/${name}` : `node_modules/${name}`
      if (pkgs[candidate]) return candidate
      const idx = cur.lastIndexOf('/node_modules/')
      if (idx > 0) {
        cur = cur.slice(0, idx)
      } else if (cur.startsWith('node_modules/')) {
        cur = ''
      } else if (cur === 'server') {
        return pkgs[`node_modules/${name}`] ? `node_modules/${name}` : null
      } else {
        break
      }
    }
    return null
  }
  const visited = new Set()
  const queue = Object.keys(serverEntry.dependencies || {}).map(name => ({ from: 'server', name }))
  const lockHasInstallScript = new Set(Object.keys(pkgs).filter(k => pkgs[k]?.hasInstallScript))
  while (queue.length) {
    const { from, name } = queue.shift()
    const key = resolveFrom(from, name)
    if (!key || visited.has(key)) continue
    visited.add(key)
    const entry = pkgs[key]
    for (const dep of Object.keys(entry.dependencies || {})) queue.push({ from: key, name: dep })
    for (const dep of Object.keys(entry.optionalDependencies || {})) queue.push({ from: key, name: dep })
  }
  assert.ok(visited.size >= 50, 'server 依赖闭包解析异常（过小）')
  for (const key of visited) {
    assert.ok(!lockHasInstallScript.has(key), `server 生产依赖 ${key} 含安装脚本，--ignore-scripts 可能遗漏构建步骤`)
  }
  // 客户端工具链不在 server 闭包中
  for (const key of visited) {
    assert.doesNotMatch(key, /node_modules\/(vue|vant|@capacitor|vite|@ionic|d3|leaflet|pinia|typescript)\//, `server 闭包不应包含客户端依赖 ${key}`)
  }
})

test('Docker 非 root 运行与旧卷迁移门禁（第二十八阶段）', () => {
  const dockerfile = read('Dockerfile')
  const stages = splitDockerStages(dockerfile)
  assert.equal(stages.length, 2, '仍应保持构建/运行两阶段')
  const runtime = stages[1].lines.join('\n')
  assert.match(runtime, /^RUN addgroup -g 10001 familyvault/m, '运行阶段必须建立 UID/GID 10001 专用组')
  assert.match(runtime, /adduser -u 10001 -G familyvault/, '运行阶段必须建立 UID 10001 专用非 root 用户')
  assert.match(runtime, /chown -R familyvault:familyvault \/app\/data/, '镜像构建阶段应把空数据目录属主设为专用用户')
  assert.match(runtime, /chmod 0750 \/app\/data \/app\/data\/uploads \/app\/data\/media-archive/, '数据目录应限制为 0750')
  assert.match(runtime, /^USER familyvault$/m, '运行阶段必须显式切换到非 root 用户')
  assert.match(runtime, /^ENTRYPOINT \["\.\/scripts\/docker-entrypoint\.sh"\]$/m, '必须设置启动前权限门禁入口')
  assert.match(runtime, /CMD \["node", "server\/src\/app\.js"\]/, 'CMD 保持服务端入口')
  assert.match(runtime, /COPY scripts\/docker-entrypoint\.sh scripts\/docker-permission-check\.mjs scripts\/docker-volume-migrate\.mjs \.\/scripts\//, '运行镜像必须包含权限检查与迁移工具')
  assert.doesNotMatch(runtime, /^RUN chown -R .*\/app\/data.*&&.*node/m, '不得在容器启动时无条件递归 chown')

  const compose = read('docker-compose.yml')
  assert.match(compose, /user:\s*"10001:10001"/, 'compose 必须固定非 root UID/GID')
  assert.match(compose, /--user root[\s\S]*docker-volume-migrate/, 'compose 注释应标明旧卷迁移需显式 root 执行')
  assert.match(compose, /FAMILYVAULT_MIGRATION_HELPER=1/, 'compose 注释应标明受控迁移助手标记')

  for (const file of [
    'scripts/docker-entrypoint.sh',
    'scripts/docker-permission-check.mjs',
    'scripts/docker-volume-migrate.mjs'
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `缺少 ${file}`)
  }
  const dockerignore = read('.dockerignore')
  assert.match(dockerignore, /^scripts\/\*$/m, '.dockerignore 必须以 scripts/* 排除脚本目录')
  for (const file of ['docker-entrypoint.sh', 'docker-permission-check.mjs', 'docker-volume-migrate.mjs']) {
    assert.ok(dockerignore.includes(`!scripts/${file}`), `.dockerignore 必须放行 ${file}`)
  }
  assert.doesNotMatch(dockerignore, /^scripts$/m, '不得整体排除 scripts 目录导致运行脚本缺失')
  const entrypoint = read('scripts/docker-entrypoint.sh')
  assert.match(entrypoint, /FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK/, '入口脚本应允许受控工具化跳过检查')
  assert.match(entrypoint, /FAMILYVAULT_MIGRATION_HELPER/, '跳过检查必须同时要求受控迁移助手标记')
  assert.match(entrypoint, /SERVICE_CMD/, '服务启动命令不得被跳过开关绕过')
  assert.match(entrypoint, /node "\$SCRIPT_DIR\/docker-permission-check\.mjs"/, '入口脚本必须执行只读权限检查')
  assert.doesNotMatch(entrypoint, /^\s*(chown|chmod)\b/m, '入口脚本不得修改数据目录权限')

  const permissionCheck = read('scripts/docker-permission-check.mjs')
  assert.match(permissionCheck, /FAMILYVAULT_DATA_PERMISSION/, '权限失败必须给出明确错误码')
  assert.match(permissionCheck, /FAMILYVAULT_RUN_AS_ROOT/, 'root 运行必须明确拒绝')
  assert.match(permissionCheck, /FAMILYVAULT_IDENTITY_MISMATCH/, '错误 UID/GID 必须明确拒绝')
  assert.match(permissionCheck, /processUid !== expectedUid \|\| processGid !== expectedGid/, '必须显式校验服务进程 UID/GID')
  assert.doesNotMatch(permissionCheck, /chownSync|chmodSync/, '权限检查脚本不得修改文件')

  const migration = read('scripts/docker-volume-migrate.mjs')
  assert.match(migration, /--yes/, '迁移必须显式确认')
  assert.match(migration, /verifyBackup/, '迁移前必须校验备份')
  assert.match(migration, /rollbackOwnership/, '迁移失败必须有回滚清单')
  assert.match(migration, /MIGRATION_MARKER/, '迁移完成必须写标记')
  assert.match(migration, /assertSqliteHeader/, '迁移前必须验证 SQLite 文件头')
  assert.match(migration, /inspectPathChain/, '必须逐级 lstat 校验路径祖先符号链接')
  assert.match(migration, /assertBackupRealPaths/, '必须校验备份目录真实路径')
  assert.match(migration, /parseMountInfo/, '必须校验数据卷与备份卷独立挂载')
  assert.match(migration, /MIGRATION_STATUS/, '必须明确区分迁移成功/失败/回滚状态')
  assert.match(migration, /buildManualRecoverySteps/, '回滚不完整或清理失败必须输出人工恢复步骤')
  assert.match(migration, /staleLockRecovered/, '陈旧锁必须允许安全重试')
  assert.match(migration, /'marker-write'/, '必须覆盖迁移标记写入中途失败')
  assert.match(migration, /写入中途失败/, '写入中途失败必须可注入')
  assert.match(migration, /copyFileDurable/, '备份文件必须逐文件 fsync 与严格 close')
  assert.match(migration, /durableWriteFile/, '清单与标记必须完整写入并 fsync/严格 close')
  assert.match(migration, /syncDirectoryStrict/, '备份目录与父目录必须严格 fsync')
  assert.match(migration, /state\.backupPersisted = true/, '备份严格持久化完成前禁止修改原始数据')
  assert.match(migration, /marker-parent-fsync/, '标记 rename 后必须严格 fsync 父目录')
  assert.match(migration, /FAMILYVAULT_MIGRATION_FAULT_INJECTION/, '故障注入必须显式受控开启')
  // 第三十一阶段：权限元数据/回滚/标记删除严格持久化
  assert.match(migration, /ROLLBACK_STATUS/, '回滚状态必须明确区分 rollback-complete / cleanup-failed / rollback-incomplete')
  assert.match(migration, /rollback-complete/, '必须使用 rollback-complete 状态')
  assert.match(migration, /rollback-incomplete/, '必须使用 rollback-incomplete 状态')
  assert.match(migration, /fsyncFileStrict/, '普通文件权限元数据变更后必须严格 fsync 与检查 close')
  assert.match(migration, /unlinkDurableFile/, '标记删除后必须严格 fsync 父目录')
  assert.match(migration, /marker-unlink-parent-fsync/, '必须覆盖标记删除后父目录 fsync 失败')
  assert.match(migration, /ownership-file-chown-fsync/, '必须覆盖普通文件 chown 后 fsync 失败')
  assert.match(migration, /ownership-file-chmod-fsync/, '必须覆盖普通文件 chmod 后 fsync 失败')
  assert.match(migration, /ownership-file-close/, '必须覆盖普通文件 close 失败')
  assert.match(migration, /ownership-dir-fsync/, '必须覆盖目录 fsync 失败')
  assert.match(migration, /ownership-dir-close/, '必须覆盖目录 close 失败')
  assert.match(migration, /rollback-file-fsync/, '必须覆盖回滚文件 fsync 失败')
  assert.match(migration, /rollback-dir-fsync/, '必须覆盖回滚目录 fsync 失败')
  assert.match(migration, /interrupt-during-marker-unlink/, '必须覆盖标记删除过程中进程中断')
  assert.match(migration, /interrupt-during-rollback/, '必须覆盖回滚过程中进程中断')
  assert.match(migration, /FAILED_CLEANUP_FAILED/, '失败且清理失败必须与回滚不完整区分')

  const acceptance = read('scripts/docker-acceptance.mjs')
  for (const needle of [
    '5c. 非 root 运行 UID/GID 与数据目录属主校验',
    '5d. 服务身份门禁',
    '6b. 真实家庭切换',
    '8b. 旧 root-owned 卷显式迁移',
    '8c. 迁移失败原子性与真实路径安全',
    'FAMILYVAULT_DATA_PERMISSION',
    'FAMILYVAULT_IDENTITY_MISMATCH',
    'migration-failed-rollback-incomplete',
    'migration-failed-cleanup-failed',
    'migration-success-cleanup-failed',
    'backup-file-fsync',
    'marker-parent-fsync',
    'marker-unlink-parent-fsync',
    'ownership-file-chown-fsync',
    'ownership-file-chmod-fsync',
    'ownership-dir-fsync',
    'rollback-file-fsync',
    'rollback-dir-fsync',
    'interrupt-during-rollback',
    'strictPersistence',
    'legacyVolumeMigration'
  ]) {
    assert.ok(acceptance.includes(needle), `Docker 验收脚本必须包含：${needle}`)
  }
})

test('非 root 权限判定与旧卷迁移参数门禁（纯函数）', () => {
  const stat = (uid, gid, mode, isDir = true) => ({
    uid, gid, mode,
    isDirectory: () => isDir,
    isFile: () => !isDir,
    isSymbolicLink: () => false
  })
  const ok = permissionFailuresForStats([
    { path: '/app/data', stat: stat(10001, 10001, 0o750), isDir: true }
  ], 10001, 10001)
  assert.deepEqual(ok, [], '10001:10001 属主且 0750 目录应通过')
  const bad = permissionFailuresForStats([
    { path: '/app/data', stat: stat(0, 0, 0o755), isDir: true }
  ], 10001, 10001)
  assert.equal(bad.some(f => f.reason === 'ownership' && f.actual === '0:0'), true, 'root-owned 卷必须被识别')

  const parsed = parseArgs(['--data-dir', '/app/data', '--backup-dir', '/backup', '--yes'])
  assert.equal(parsed.expectedUid, 10001)
  assert.equal(parsed.expectedGid, 10001)
  assert.throws(() => parseArgs(['--data-dir', '/app/data', '--backup-dir', '/backup']), /--yes/, '缺少 --yes 必须拒绝')
  assert.throws(() => assertBackupLocation('/app/data', '/app/data/backup'), /备份目录不得位于数据目录内部/, '备份目录不得位于数据目录内')
})

