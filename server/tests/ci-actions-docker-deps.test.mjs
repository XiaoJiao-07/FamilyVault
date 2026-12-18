import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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

test('CI 工作流全部 Action 升级为 Node 24 运行时版本（checkout@v6 / setup-node@v7 / setup-java@v6）', () => {
  const ci = read('.github/workflows/ci.yml')
  const checkouts = [...ci.matchAll(/uses:\s*actions\/checkout@(\S+)/g)].map(m => m[1])
  const setupNodes = [...ci.matchAll(/uses:\s*actions\/setup-node@(\S+)/g)].map(m => m[1])
  const setupJavas = [...ci.matchAll(/uses:\s*actions\/setup-java@(\S+)/g)].map(m => m[1])
  assert.equal(checkouts.length, 3, 'build / android / docker 三个 Job 都应使用 actions/checkout')
  assert.equal(setupNodes.length, 3, 'build / android / docker 三个 Job 都应使用 actions/setup-node')
  assert.deepEqual(setupJavas, ['v6'], 'Android 构建 Job 应使用 actions/setup-java@v6')
  for (const ref of checkouts) {
    assert.equal(ref, 'v6', `actions/checkout 必须升级到支持 Node 24 运行时的 v6，实际 ${ref}`)
  }
  for (const ref of setupNodes) {
    assert.equal(ref, 'v7', `actions/setup-node 必须升级到支持 Node 24 运行时的 v7，实际 ${ref}`)
  }
  assert.doesNotMatch(ci, /actions\/(checkout|setup-node)@v[1-4]\b/, 'CI 不得残留 Node 20 运行时的旧版本 Action')
  assert.doesNotMatch(ci, /uses:\s*actions\/(?!checkout@v6|setup-node@v7|setup-java@v6)\S+/, '不应引入其他未审查的 Action')
  assert.match(ci, /distribution:\s*temurin/, 'Android 构建必须使用 Temurin JDK')
  assert.match(ci, /java-version:\s*['"]?21['"]?/, 'Capacitor 9 要求 Java 21 编译（cap sync 生成 JavaVersion.VERSION_21）')

  // Node 24 测试版本与缓存行为保持：build / android 使用 npm 缓存，docker Job 保持无缓存
  const versions = [...ci.matchAll(/node-version:\s*(\S+)/g)].map(m => m[1])
  assert.deepEqual(versions, ['24', '24', '24'], '三个 Job 的 node-version 必须保持 24')
  assert.equal((ci.match(/cache:\s*npm/g) || []).length, 2, 'build-and-smoke 与 android-build-acceptance 应配置 npm 缓存')
  const buildJob = ci.split('android-build-acceptance:')[0]
  const androidJob = ci.split('android-build-acceptance:')[1].split('docker-deploy-acceptance:')[0]
  const dockerJob = ci.split('docker-deploy-acceptance:')[1]
  assert.match(buildJob, /cache:\s*npm/, 'npm 缓存必须保留在 build-and-smoke Job')
  assert.match(androidJob, /cache:\s*npm/, 'Android 构建 Job 应复用 npm 缓存')
  assert.doesNotMatch(dockerJob, /cache:\s*npm/, 'docker Job 原缓存行为保持不变（未配置 cache）')
  assert.doesNotMatch(androidJob, /docker/, 'Android 构建 Job 不应依赖 Docker')
})

test('CI 安装依赖门禁：依赖安全门禁在测试前运行，构建产物校验在构建后运行，Android Job 执行真实 Gradle 构建验收', () => {
  const ci = read('.github/workflows/ci.yml')
  const buildJob = ci.split('android-build-acceptance:')[0]
  const gateIdx = buildJob.indexOf('node scripts/dependency-security-gate.mjs')
  const testIdx = buildJob.indexOf('node --test server/tests/*.test.mjs')
  const buildIdx = buildJob.indexOf('npm run build')
  const verifyIdx = buildJob.indexOf('node scripts/verify-client-build.mjs')
  assert.ok(gateIdx > 0, 'build-and-smoke 必须执行依赖安全门禁')
  assert.ok(gateIdx < testIdx, '依赖安全门禁必须在自动化测试前执行并在失败时阻断 CI')
  assert.ok(verifyIdx > buildIdx, '客户端构建产物校验必须在 npm run build 之后执行')
  const androidJob = ci.split('android-build-acceptance:')[1].split('docker-deploy-acceptance:')[0]
  assert.match(androidJob, /node scripts\/android-build-acceptance\.mjs/, 'Android Job 必须执行 Android 构建验收脚本')
  assert.match(androidJob, /node scripts\/verify-client-build\.mjs/, 'Android Job 应先校验 Web 构建产物')
  const dockerJob = ci.split('docker-deploy-acceptance:')[1]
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
