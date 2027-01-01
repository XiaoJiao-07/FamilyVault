#!/usr/bin/env node
/**
 * FamilyVault Docker 真实部署验收（非 root 运行 / 镜像构建 / 容器启动 / 持久化 / 旧卷迁移 / 密钥门禁 / 清理）
 *
 * 运行：node scripts/docker-acceptance.mjs 或 npm run docker:acceptance
 * 清理兜底：node scripts/docker-acceptance.mjs --cleanup-state <state.json>
 *
 * 实际执行：
 * 1. 检查 Docker / Docker Compose 可用，生成唯一 Compose project 名、容器名与独立主机端口；
 * 2. 使用独立随机 JWT_SECRET / MEDIA_SECRET / 管理员密码 / 邀请码（不读取仓库 .env，不打印密钥）；
 * 3. 校验 Docker Compose 配置（唯一项目名、独立端口、命名卷、健康检查）；
 * 4. 真实构建镜像（Dockerfile 多阶段构建 + 生产依赖安装 + 前端产物）；
 * 5. 验证缺少 JWT_SECRET / 缺少 MEDIA_SECRET 时启动按预期失败且不创建容器；
 * 6. 启动容器并验证 Docker 健康检查、`/api/health` 与前端首页；
 * 7. 注册、登录、写入并读回家庭数据，并执行真实家庭切换与旧数据归档隔离；
 * 8. 上传媒体文件、签名下载校验 SHA-256、媒体备份与完整性检查；
 * 8b. 非 root 身份/属主、旧 root-owned 卷显式迁移（备份+完整性+回滚清单）、错误权限拒绝启动；
 * 8c. 身份门禁（compose/直启）、迁移故障注入与回滚、备份真实路径安全与陈旧锁恢复；
 * 9. 重建容器（down 保留命名卷 → up）验证数据库数据、uploads、media-archive 持久化；
 * 10. 校验容器日志与状态文件不含密钥；
 * 11. 只清理本次唯一 project 的容器、网络、命名卷与临时文件，并确认无残留。
 *
 * 所有资源都在唯一 project 名下；不触碰任何生产数据、生产媒体或已有 Docker 资源。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')
const COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.yml')
const STATE_FILE = process.env.DOCKER_ACCEPTANCE_STATE_FILE || ''
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const PNG_SHA256 = crypto.createHash('sha256').update(PNG).digest('hex')

let SECRET_VALUES = []

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function sanitize(text) {
  let out = String(text ?? '')
  for (const secret of SECRET_VALUES) {
    if (secret && out.includes(secret)) out = out.split(secret).join('[REDACTED]')
  }
  return out
}

function registerSecret(value) {
  if (!value) return
  // 只在内存中登记用于脱敏，绝不打印或提交密钥（包括不写 ::add-mask::）
  SECRET_VALUES.push(value)
}

function run(cmd, args, options = {}) {
  const env = options.env || process.env
  const timeout = options.timeout ?? 600000
  const allowFail = options.allowFail === true
  const res = spawnSync(cmd, args, {
    cwd: options.cwd || REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  })
  const raw = `${res.stdout || ''}${res.stderr || ''}`
  const out = sanitize(raw)
  if (res.error) {
    if (allowFail) return { status: res.status, out, raw, error: res.error }
    throw new Error(`执行失败：${cmd}（${res.error.message}）`)
  }
  if (res.status !== 0 && !allowFail) {
    const tail = out.slice(-4000)
    throw new Error(`命令失败（exit=${res.status}）：${cmd} ${args.join(' ')}\n${tail}`)
  }
  return { status: res.status, out, raw, signal: res.signal }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function writeStateFile(state) {
  if (!STATE_FILE) return
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 })
}

function removeStateFile() {
  if (!STATE_FILE) return
  try { fs.rmSync(STATE_FILE, { force: true }) } catch { /* ignore */ }
}

function baseEnv({ jwt, media, adminPassword, inviteCode, adminUsername, container, port }) {
  const env = { ...process.env }
  for (const key of [
    'JWT_SECRET', 'MEDIA_SECRET', 'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'INITIAL_INVITATION_CODE',
    'CONTAINER_NAME', 'HOST_PORT', 'PORT', 'NODE_ENV', 'COMPOSE_PROJECT_NAME', 'COMPOSE_FILE',
    'DATABASE_PATH', 'UPLOAD_DIR', 'MEDIA_BACKUP_DIR'
  ]) {
    delete env[key]
  }
  if (jwt !== undefined) env.JWT_SECRET = jwt
  if (media !== undefined) env.MEDIA_SECRET = media
  if (adminUsername !== undefined) env.ADMIN_USERNAME = adminUsername
  if (adminPassword !== undefined) env.ADMIN_PASSWORD = adminPassword
  if (inviteCode !== undefined) env.INITIAL_INVITATION_CODE = inviteCode
  env.CONTAINER_NAME = container
  env.HOST_PORT = String(port)
  return env
}

function composeArgs(extra, project, emptyEnv) {
  return ['compose', '-p', project, '--env-file', emptyEnv, '-f', COMPOSE_FILE, ...extra]
}

function dockerJson(args, env) {
  // 内部读取原始 JSON（如 Config.Env 含密钥），只用于断言，绝不打印
  const res = run('docker', args, { env })
  return JSON.parse(res.raw)
}

function forgeJwtWithAlgorithm(payload, secret, algorithm) {
  const header = Buffer.from(JSON.stringify({ alg: algorithm, typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const input = `${header}.${body}`
  const hash = algorithm === 'HS384' ? 'sha384' : 'sha256'
  const signature = algorithm === 'none'
    ? ''
    : crypto.createHmac(hash, secret).update(input).digest('base64url')
  return `${input}.${signature}`
}

async function request(base, method, pathname, options = {}) {
  const headers = {}
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`
    headers['X-Auth-Token'] = options.token
  }
  let body
  if (options.form) {
    body = options.form
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(options.timeoutMs || 30000)
  })
  if (options.raw) {
    return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) }
  }
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, headers: res.headers, json, text }
}

async function waitHealthy(container, base, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const res = run(
      'docker',
      ['inspect', '--format', '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', container],
      { env: process.env, allowFail: true, timeout: 15000 }
    )
    if (res.status === 0) {
      last = res.out.trim()
      const [status, health] = last.split('|')
      if (status === 'exited' || status === 'dead') {
        const logs = run('docker', ['logs', '--tail', '80', container], { env: process.env, allowFail: true, timeout: 15000 })
        throw new Error(`容器提前退出（${last}）；日志尾部：\n${logs.out.slice(-3000)}`)
      }
      if (status === 'running' && health === 'healthy') {
        try {
          const healthRes = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) })
          if (healthRes.ok) {
            const json = await healthRes.json()
            if (json && json.status === 'ok') {
              return { containerStatus: status, health, healthJson: json }
            }
          }
        } catch { /* 容器尚未就绪，继续等待 */ }
      }
    }
    await sleep(1000)
  }
  throw new Error(`等待容器健康检查超时（${timeoutMs}ms），最后状态：${last || 'unknown'}`)
}

function listResources(project, container) {
  const env = process.env
  const byLabelContainers = run('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`], { env }).out
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const byName = run('docker', ['ps', '-aq', '--filter', `name=^/${container}$`], { env }).out
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  // 第二十八阶段：本次 project 还会创建 legacy/backup 容器与卷；仅按唯一 project 前缀兜底，
  // 不使用全局 prune，也不匹配其它 project 的资源。
  const allContainerNames = run('docker', ['ps', '-a', '--format', '{{.Names}}'], { env }).out
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const prefixedContainers = allContainerNames.filter(name => name.startsWith(project))
  const networks = run('docker', ['network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`], { env }).out
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const netByName = run('docker', ['network', 'ls', '-q', '--filter', `name=^${project}_default$`], { env }).out
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const byLabelVolumes = run('docker', ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`], { env }).out
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const allVolumeNames = run('docker', ['volume', 'ls', '--format', '{{.Name}}'], { env }).out
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const prefixedVolumes = allVolumeNames.filter(name => name.startsWith(`${project}_`))
  return {
    containers: [...new Set([...byLabelContainers, ...byName, ...prefixedContainers])],
    networks: [...new Set([...networks, ...netByName])],
    volumes: [...new Set([...byLabelVolumes, ...prefixedVolumes])]
  }
}

function containerFileHashes(container, fileA, fileB) {
  const code = "const fs=require('fs'),c=require('crypto');const h=p=>c.createHash('sha256').update(fs.readFileSync(p)).digest('hex');console.log(h(process.argv[1]));if(process.argv[2])console.log(h(process.argv[2]));"
  const res = run('docker', ['exec', container, 'node', '-e', code, fileA, ...(fileB ? [fileB] : [])], { env: process.env, timeout: 30000 })
  return res.out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function cleanupDocker(state, emptyEnv) {
  const project = state.project
  const container = state.container
  const removed = { containers: [], networks: [], volumes: [] }
  const dummyEnv = baseEnv({
    jwt: 'cleanup-placeholder-jwt-0123456789abcdef',
    media: 'cleanup-placeholder-media-0123456789abcdef',
    adminPassword: '',
    inviteCode: '',
    adminUsername: 'cleanup',
    container,
    port: state.port
  })
  // 先用 compose down -v 清理本次唯一 project（down 不会启动应用）
  const down = run('docker', composeArgs(['down', '-v', '--remove-orphans', '--timeout', '10'], project, emptyEnv), {
    env: dummyEnv,
    allowFail: true,
    timeout: 60000
  })
  // 再按唯一 project 标签/唯一名称兜底清理，绝不使用全局 prune 或模糊匹配
  const before = listResources(project, container)
  if (before.containers.length) {
    run('docker', ['rm', '-f', ...before.containers], { env: process.env, allowFail: true, timeout: 60000 })
    removed.containers.push(...before.containers)
  }
  const midContainers = listResources(project, container).containers
  if (midContainers.length) {
    run('docker', ['rm', '-f', ...midContainers], { env: process.env, allowFail: true, timeout: 60000 })
    removed.containers.push(...midContainers)
  }
  const midNetworks = listResources(project, container).networks
  if (midNetworks.length) {
    const r = run('docker', ['network', 'rm', ...midNetworks], { env: process.env, allowFail: true, timeout: 60000 })
    if (r.status === 0) removed.networks.push(...midNetworks)
  }
  const midVolumes = listResources(project, container).volumes
  if (midVolumes.length) {
    const r = run('docker', ['volume', 'rm', '-f', ...midVolumes], { env: process.env, allowFail: true, timeout: 60000 })
    if (r.status === 0) removed.volumes.push(...midVolumes)
  }
  const after = listResources(project, container)
  if (after.containers.length || after.networks.length || after.volumes.length) {
    throw new Error(`清理后仍有本次 project 资源残留：${JSON.stringify({ after, down: down.out.slice(-500) })}`)
  }
  return {
    project,
    removedContainers: removed.containers.length,
    removedNetworks: removed.networks.length,
    removedVolumes: removed.volumes.length,
    composeDownExit: down.status,
    verifiedNoResidue: true
  }
}

function printCleanupOnlyResult(project, result) {
  console.log(`[PASS] Docker 兜底清理：project=${project} containers=${result.removedContainers} networks=${result.removedNetworks} volumes=${result.removedVolumes}，无残留`)
}

async function cleanupOnly(statePath) {
  if (!statePath || !fs.existsSync(statePath)) {
    console.log('[PASS] 无需兜底清理：未发现本次验收状态文件（主流程已清理或尚未创建资源）')
    return
  }
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.ok(state && typeof state.project === 'string' && state.project.startsWith('fvci-'), '状态文件中的 project 不合法')
  assert.ok(typeof state.container === 'string' && state.container.startsWith(state.project), '状态文件中的 container 不合法')
  const markState = (cleanup) => {
    try {
      fs.writeFileSync(statePath, JSON.stringify({ ...state, cleanup, lastCleanupAttemptAt: new Date().toISOString() }, null, 2))
      return true
    } catch (error) {
      console.error(`[FAIL] 无法更新兜底清理状态文件（保留原文件供人工核查）：${sanitize(error.message)}`)
      return false
    }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'familyvault-docker-cleanup-'))
  const emptyEnv = path.join(tmpDir, 'empty.env')
  fs.writeFileSync(emptyEnv, '# intentionally empty\n')
  try {
    const dockerInfo = run('docker', ['info', '--format', '{{.ServerVersion}}'], { env: process.env, allowFail: true, timeout: 15000 })
    if (dockerInfo.status !== 0) {
      // 第三十四/四十六阶段（P3-2）：Docker 不可用时不得伪报 PASS、不得删除状态文件。
      // 保留本次验收的 project/container/port 记录并显式标记清理被跳过，残留审计线索交由人工/Docker 恢复后继续处理。
      const marked = markState({ status: 'cleanup-skipped-docker-unavailable', residueUnverified: true, reason: 'docker-unavailable', failedAt: sanitize(dockerInfo.out.slice(-500)) })
      console.error(`[NOT-CLEANED] Docker 不可用，无法验证兜底清理是否完成：project=${state.project}；已保留状态文件${marked ? '并标记 cleanup-skipped-docker-unavailable' : '（标记写入失败）'}，请在 Docker 恢复后重新执行 --cleanup-state 或人工核实容器/卷/网络残留`)
      process.exitCode = 2
      return
    }
    try {
      const result = cleanupDocker(state, emptyEnv)
      fs.rmSync(statePath, { force: true })
      printCleanupOnlyResult(state.project, result)
    } catch (error) {
      const marked = markState({ status: 'cleanup-failed', residueUnverified: true, error: sanitize(error.message) })
      console.error(`[FAIL] 兜底清理失败：${sanitize(error.message)}；保留状态文件${marked ? '并标记 cleanup-failed' : ''}供重试/人工核查`)
      process.exitCode = 1
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function main() {
  const results = []
  const startedAt = Date.now()
  const step = async (name, fn) => {
    const t0 = Date.now()
    const detail = await fn()
    results.push({ name, ok: true, durationMs: Date.now() - t0, detail: detail || '' })
    console.log(`[PASS] ${name}${detail ? `：${detail}` : ''}（${Date.now() - t0}ms）`)
  }

  const step0 = await (async () => {
    const dockerInfo = run('docker', ['info', '--format', '{{.ServerVersion}}'], { env: process.env, allowFail: true, timeout: 20000 })
    if (dockerInfo.status !== 0) {
      throw new Error(`Docker 不可用，无法执行真实部署验收：${dockerInfo.out.slice(-1000)}`)
    }
    const composeVersion = run('docker', ['compose', 'version', '--short'], { env: process.env, allowFail: true, timeout: 20000 })
    if (composeVersion.status !== 0) {
      throw new Error(`Docker Compose v2 不可用，无法执行真实部署验收：${composeVersion.out.slice(-1000)}`)
    }
    return `docker=${dockerInfo.out.trim()} compose=${composeVersion.out.trim()}`
  })()
  console.log(`[PASS] 0. Docker 运行环境检查：${step0}`)
  results.push({ name: '0. Docker 运行环境检查', ok: true, detail: step0 })

  const project = `fvci-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
  const container = `${project}-app`
  const port = await findFreePort()
  const jwtSecret = crypto.randomBytes(32).toString('hex')
  const mediaSecret = crypto.randomBytes(32).toString('hex')
  const adminUsername = 'docker_admin'
  const adminPassword = `Adm-${crypto.randomBytes(12).toString('base64url')}`
  const inviteCode = `DK${crypto.randomBytes(4).toString('hex').toUpperCase()}`
  const memberUsername = 'docker_member'
  const memberPassword = `Mem-${crypto.randomBytes(12).toString('base64url')}`
  registerSecret(jwtSecret)
  registerSecret(mediaSecret)
  registerSecret(adminPassword)
  registerSecret(memberPassword)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'familyvault-docker-acceptance-'))
  const emptyEnv = path.join(tmpDir, 'empty.env')
  fs.writeFileSync(emptyEnv, '# intentionally empty\n')
  const state = { project, container, port, composeFile: COMPOSE_FILE, startedAt: new Date().toISOString() }
  writeStateFile(state)

  const fullEnv = baseEnv({ jwt: jwtSecret, media: mediaSecret, adminUsername, adminPassword, inviteCode, container, port })
  let cleaned = false
  let cleanupResult = null
  let jwtHardening = null
  let imageName = ''
  let containerId = ''
  let member = null
  let media = null
  let marker = ''
  let seedDir = null
  // 第三十四/四十六阶段（P3-1）：DOCKER_ACCEPTANCE_RESULT 的每一项必须来自步骤内真实断言/观测结果，
  // 由各步骤在断言通过后写入 facts；未记录的事实保持 null，最终汇总前统一校验，禁止静态 true 模板。
  const facts = {
    persistence: { database: false, uploads: false, mediaArchive: false },
    nonRoot: null,
    familySwitch: null,
    faultInjection: null,
    strictPersistence: null,
    runtimeHardening: null,
    backupRealPathSafety: null,
    identityGate: null,
    legacyVolumeMigration: null,
    missingSecretChecks: { jwt: false, media: false },
    secretLeakCheck: null
  }

  try {
    await step('1. Docker Compose 配置检查（唯一项目名 / 独立端口 / 命名卷 / 健康检查）', async () => {
      const config = run('docker', composeArgs(['config', '--quiet'], project, emptyEnv), { env: fullEnv, timeout: 60000 })
      assert.equal(config.status, 0)
      const images = run('docker', composeArgs(['config', '--images'], project, emptyEnv), { env: fullEnv, timeout: 60000 })
        .out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      assert.ok(images.length >= 1, 'docker compose config --images 未返回镜像名')
      imageName = images[0]
      assert.ok(!imageName.includes(' ') && imageName.length < 200)
      assert.ok(project.startsWith('fvci-'), 'project 名必须以 fvci- 开头')
      assert.equal(container, `${project}-app`)
      assert.notEqual(port, 3000, '验收必须使用独立随机主机端口')
      assert.notEqual(jwtSecret, mediaSecret)
      assert.ok(jwtSecret.length >= 64 && mediaSecret.length >= 64)
      return `project=${project} container=${container} hostPort=${port} image=${imageName}`
    })

    await step('2. Docker 镜像构建（多阶段：前端产物 + 生产依赖）', async () => {
      const t0 = Date.now()
      run('docker', composeArgs(['build', '--progress', 'plain'], project, emptyEnv), { env: fullEnv, timeout: 900000 })
      const info = run('docker', ['image', 'inspect', '--format', '{{.Id}}|{{.Size}}', imageName], { env: process.env, timeout: 30000 })
      const [id, size] = info.out.trim().split('|')
      return `image=${imageName} id=${String(id).slice(7, 19)} size=${Math.round(Number(size) / 1024 / 1024)}MB buildMs=${Date.now() - t0}`
    })

    await step('3. 缺少 JWT_SECRET 时启动失败且不创建容器', async () => {
      const env = { ...fullEnv }
      delete env.JWT_SECRET
      const res = run('docker', composeArgs(['up', '-d', '--no-build'], project, emptyEnv), { env, allowFail: true, timeout: 60000 })
      assert.notEqual(res.status, 0, '缺少 JWT_SECRET 时 compose up 必须失败')
      assert.match(res.out, /JWT_SECRET/, '失败信息应指明缺少 JWT_SECRET')
      const containers = run('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`], { env: process.env })
      assert.equal(containers.out.trim(), '', '缺少 JWT_SECRET 时不得创建任何容器')
      facts.missingSecretChecks.jwt = res.status !== 0 && /JWT_SECRET/.test(res.out) && containers.out.trim() === ''
      return 'compose up exit≠0，错误指明 JWT_SECRET，容器数为 0'
    })

    await step('4. 缺少 MEDIA_SECRET 时启动失败且不创建容器', async () => {
      const env = { ...fullEnv }
      delete env.MEDIA_SECRET
      const res = run('docker', composeArgs(['up', '-d', '--no-build'], project, emptyEnv), { env, allowFail: true, timeout: 60000 })
      assert.notEqual(res.status, 0, '缺少 MEDIA_SECRET 时 compose up 必须失败')
      assert.match(res.out, /MEDIA_SECRET/, '失败信息应指明缺少 MEDIA_SECRET')
      const containers = run('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`], { env: process.env })
      assert.equal(containers.out.trim(), '', '缺少 MEDIA_SECRET 时不得创建任何容器')
      facts.missingSecretChecks.media = res.status !== 0 && /MEDIA_SECRET/.test(res.out) && containers.out.trim() === ''
      return 'compose up exit≠0，错误指明 MEDIA_SECRET，容器数为 0'
    })

    await step('5. 启动容器、Docker 健康检查与前端托管', async () => {
      run('docker', composeArgs(['up', '-d', '--no-build'], project, emptyEnv), { env: fullEnv, timeout: 120000 })
      const base = `http://127.0.0.1:${port}`
      const health = await waitHealthy(container, base, 120000)
      const id = run('docker', ['inspect', '--format', '{{.Id}}', container], { env: process.env }).out.trim()
      containerId = id
      const mounts = dockerJson(['inspect', '--format', '{{json .Mounts}}', container], process.env)
      const dataMount = mounts.find(m => m.Destination === '/app/data')
      assert.ok(dataMount, '容器必须挂载 /app/data')
      assert.equal(dataMount.Type, 'volume')
      assert.ok(dataMount.Name.includes(project), `命名卷必须属于本次 project: ${dataMount.Name}`)
      assert.equal(dataMount.Name, `${project}_familyvault-data`)
      const envList = dockerJson(['inspect', '--format', '{{json .Config.Env}}', container], process.env)
      for (const expected of [
        'NODE_ENV=production',
        'DATABASE_PATH=/app/data/database.sqlite',
        'UPLOAD_DIR=/app/data/uploads',
        'MEDIA_BACKUP_DIR=/app/data/media-archive',
        `JWT_SECRET=${jwtSecret}`,
        `MEDIA_SECRET=${mediaSecret}`
      ]) {
        assert.ok(envList.includes(expected), '容器环境缺少预期配置项')
      }
      const home = await request(base, 'GET', '/')
      assert.equal(home.status, 200)
      assert.match(String(home.headers.get('content-type') || ''), /text\/html/)
      assert.ok(home.text.includes('<div id="app">'), '前端首页未由服务端正确托管：缺少应用挂载点')
      assert.match(home.text, /<title>\s*Yingqin 映亲\s*<\/title>/, '前端首页未由服务端正确托管：品牌标题不符')
      // 不只判断品牌文案：确认 Vite 生产入口存在并真实由容器提供。
      const entry = home.text.match(/<script\b[^>]*\bsrc=["'](\/assets\/[^"'\s]+\.js)["'][^>]*>/i)?.[1]
      assert.ok(entry, '前端首页缺少生产 JS 入口')
      const script = await request(base, 'GET', entry)
      assert.equal(script.status, 200, '生产 JS 入口不可访问')
      assert.match(String(script.headers.get('content-type') || ''), /(?:java|ecma)script/i, '生产入口不得返回 HTML fallback')
      assert.ok(script.text.length > 100, '生产 JS 入口为空或损坏')
      assert.equal(health.containerStatus, 'running')
      assert.equal(health.health, 'healthy')
      assert.equal(health.healthJson.status, 'ok')
      const nodeVer = run('docker', ['exec', container, 'node', '-p', 'process.version'], { env: process.env, timeout: 15000 }).out.trim()
      assert.match(nodeVer, /^v24\./, `容器运行时必须为 Node.js 24，实际：${nodeVer}`)
      return `container=${containerId.slice(0, 12)} node=${nodeVer} health=healthy /api/health=ok 首页=200 mount=${dataMount.Name}:/app/data`
    })

    const base = `http://127.0.0.1:${port}`

    await step('5c. 非 root 运行 UID/GID 与数据目录属主校验', async () => {
      const uidGid = run('docker', ['exec', container, 'node', '-p', "process.getuid()+':'+process.getgid()"], { env: process.env, timeout: 15000 }).out.trim()
      assert.equal(uidGid, '10001:10001', `容器进程 UID:GID 必须为 10001:10001，实际 ${uidGid}`)
      const code = [
        "const fs=require('fs');",
        "const paths=['/app/data','/app/data/uploads','/app/data/media-archive'];",
        'const bad=[];',
        'for (const p of paths){const s=fs.lstatSync(p);if(s.uid!==10001||s.gid!==10001||(s.mode&0o700)!==0o700)bad.push({p,uid:s.uid,gid:s.gid,mode:(s.mode&0o777).toString(8)});}',
        "if(bad.length){console.error('BAD_OWNERS='+JSON.stringify(bad));process.exit(1)}",
        "console.log(JSON.stringify({ok:true,checked:paths.length,paths}));"
      ].join('\n')
      const res = run('docker', ['exec', container, 'node', '-e', code], { env: process.env, timeout: 30000 })
      const line = res.out.trim().split(/\r?\n/).filter(Boolean).pop() || ''
      let parsed = null
      try { parsed = JSON.parse(line) } catch { parsed = null }
      assert.ok(parsed && parsed.ok === true && parsed.checked === 3, `数据目录属主校验失败：${res.out.slice(-1000)}`)
      facts.nonRoot = { uidGid, dataDirectoriesOwnedByRuntimeUser: parsed.ok === true && parsed.checked === 3 && uidGid === '10001:10001' }
      return '容器进程 uid:gid=10001:10001；/app/data、uploads、media-archive 均属主 10001:10001 且属主可写'
    })

    await step('5d. 服务身份门禁（compose 与直接 docker run：错误 UID/GID、root、绕过开关拒绝）', async () => {
      assert.ok(imageName)
      const secretEnv = ['-e', `JWT_SECRET=${jwtSecret}`, '-e', `MEDIA_SECRET=${mediaSecret}`]
      const direct = (extra, env = process.env) => run('docker', ['run', '--rm', ...extra, ...secretEnv, imageName], { env, allowFail: true, timeout: 90000 })
      const wrongUid = direct(['--user', '10002:10001'])
      assert.notEqual(wrongUid.status, 0, '错误 UID 必须拒绝启动')
      assert.match(wrongUid.out, /FAMILYVAULT_IDENTITY_MISMATCH/, '错误 UID 必须返回身份不匹配错误码')
      assert.doesNotMatch(wrongUid.out, /listening|Service ready|HTTP/, '身份校验失败不得启动 HTTP 服务')

      const wrongGid = direct(['--user', '10001:10002'])
      assert.notEqual(wrongGid.status, 0, '错误 GID 必须拒绝启动')
      assert.match(wrongGid.out, /FAMILYVAULT_IDENTITY_MISMATCH/, '错误 GID 必须返回身份不匹配错误码')

      const rootBypass = run('docker', ['run', '--rm', '--user', '0:0',
        '-e', 'FAMILYVAULT_MIGRATION_HELPER=1', '-e', 'FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1',
        ...secretEnv, imageName], { env: process.env, allowFail: true, timeout: 90000 })
      assert.notEqual(rootBypass.status, 0)
      assert.match(rootBypass.out, /FAMILYVAULT_RUN_AS_ROOT/, '跳过开关不得允许 root 启动服务')

      const helperWithoutFlag = run('docker', ['run', '--rm', '--user', '0:0',
        '-e', 'FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1', imageName,
        'node', '-e', 'console.log("HELPER_EXECUTED")'], { env: process.env, allowFail: true, timeout: 60000 })
      assert.notEqual(helperWithoutFlag.status, 0, '仅设置跳过开关而缺少迁移助手标记必须拒绝')
      assert.match(helperWithoutFlag.out, /FAMILYVAULT_RUN_AS_ROOT/)
      assert.doesNotMatch(helperWithoutFlag.out, /HELPER_EXECUTED/, '权限门禁失败不得执行后续命令')

      const helperAllowed = run('docker', ['run', '--rm', '--user', '0:0',
        '-e', 'FAMILYVAULT_MIGRATION_HELPER=1', '-e', 'FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1',
        imageName, 'node', '-e', 'console.log("HELPER_EXECUTED")'], { env: process.env, allowFail: true, timeout: 60000 })
      assert.equal(helperAllowed.status, 0, '受控迁移助手场景应允许跳过只读数据权限检查')
      assert.match(helperAllowed.out, /HELPER_EXECUTED/)

      const composeRejects = { uid: false, gid: false }
      for (const [label, user] of [['UID', '10002:10001'], ['GID', '10001:10002']]) {
        const overrideFile = path.join(tmpDir, `wrong-${label.toLowerCase()}.yml`)
        fs.writeFileSync(overrideFile, `services:\n  familyvault:\n    user: "${user}"\n`)
        const composeWrong = run('docker', ['compose', '-p', project, '--env-file', emptyEnv,
          '-f', COMPOSE_FILE, '-f', overrideFile, 'run', '--rm', 'familyvault'],
        { env: fullEnv, allowFail: true, timeout: 120000 })
        assert.notEqual(composeWrong.status, 0, `compose 路径错误 ${label} 必须拒绝启动`)
        assert.match(composeWrong.out, /FAMILYVAULT_IDENTITY_MISMATCH/, `compose 路径错误 ${label} 必须返回身份不匹配错误码`)
        if (label === 'UID') composeRejects.uid = composeWrong.status !== 0 && /FAMILYVAULT_IDENTITY_MISMATCH/.test(composeWrong.out)
        else composeRejects.gid = composeWrong.status !== 0 && /FAMILYVAULT_IDENTITY_MISMATCH/.test(composeWrong.out)
      }
      facts.identityGate = {
        composeWrongUidGid: composeRejects.uid === true && composeRejects.gid === true,
        directWrongUidGid: wrongUid.status !== 0 && /FAMILYVAULT_IDENTITY_MISMATCH/.test(wrongUid.out) && wrongGid.status !== 0 && /FAMILYVAULT_IDENTITY_MISMATCH/.test(wrongGid.out),
        rootRejected: rootBypass.status !== 0 && /FAMILYVAULT_RUN_AS_ROOT/.test(rootBypass.out) && !/listening|Service ready/.test(rootBypass.out),
        restrictedSkipFlag: helperWithoutFlag.status !== 0 && /FAMILYVAULT_RUN_AS_ROOT/.test(helperWithoutFlag.out) && !/HELPER_EXECUTED/.test(helperWithoutFlag.out) && helperAllowed.status === 0 && /HELPER_EXECUTED/.test(helperAllowed.out)
      }
      return 'direct run 与 compose 两路径：错误 UID/GID 均返回 FAMILYVAULT_IDENTITY_MISMATCH；root+绕过开关返回 FAMILYVAULT_RUN_AS_ROOT；仅双标记受控助手可执行'
    })

    await step('5e. 运行时安全硬化与应用层启动门禁（非 root/能力集/no-new-privileges/绕过入口脚本拒绝）', async () => {
      assert.ok(imageName)
      const hostConfig = dockerJson(['inspect', '--format', '{{json .HostConfig}}', container], process.env)
      const containerCfg = dockerJson(['inspect', '--format', '{{json .Config}}', container], process.env)
      assert.equal(containerCfg.User, '10001:10001', '容器 Config.User 必须固定为非 root 10001:10001')
      assert.equal(hostConfig.Privileged, false, '容器不得启用 privileged')
      const capDrop = (hostConfig.CapDrop || []).map(item => String(item).toUpperCase())
      assert.ok(capDrop.includes('ALL'), `容器必须 CapDrop=ALL：${JSON.stringify(capDrop)}`)
      assert.equal((hostConfig.CapAdd || []).length, 0, '容器不得额外添加 capabilities')
      const securityOpt = hostConfig.SecurityOpt || []
      assert.ok(securityOpt.some(item => /no-new-privileges/i.test(String(item))), `容器必须启用 no-new-privileges：${JSON.stringify(securityOpt)}`)
      const mounts = dockerJson(['inspect', '--format', '{{json .Mounts}}', container], process.env)
      assert.equal(mounts.some(m => /docker\.sock/.test(String(m.Source || ''))), false, '不得挂载宿主机 docker.sock')

      // 覆盖入口脚本（--entrypoint node）：应用层启动门禁仍必须拒绝 root 与错误身份
      const secretEnv = ['-e', `JWT_SECRET=${jwtSecret}`, '-e', `MEDIA_SECRET=${mediaSecret}`]
      const bypassRoot = run('docker', ['run', '--rm', '--user', '0:0', '--entrypoint', 'node',
        ...secretEnv, imageName, 'server/src/app.js'], { env: process.env, allowFail: true, timeout: 90000 })
      assert.notEqual(bypassRoot.status, 0, '覆盖入口脚本后以 root 启动仍必须被应用层门禁拒绝')
      assert.match(bypassRoot.out, /FAMILYVAULT_RUN_AS_ROOT/, '应用层门禁必须返回 FAMILYVAULT_RUN_AS_ROOT')
      assert.doesNotMatch(bypassRoot.out, /FamilyVault Server running/, '被拒绝时不得监听端口')
      const bypassWrongUid = run('docker', ['run', '--rm', '--user', '12345:12345', '--entrypoint', 'node',
        ...secretEnv, imageName, 'server/src/app.js'], { env: process.env, allowFail: true, timeout: 90000 })
      assert.notEqual(bypassWrongUid.status, 0, '覆盖入口脚本后错误 UID 启动仍必须被应用层门禁拒绝')
      assert.match(bypassWrongUid.out, /FAMILYVAULT_IDENTITY_MISMATCH/, '应用层门禁必须返回 FAMILYVAULT_IDENTITY_MISMATCH')
      assert.doesNotMatch(bypassWrongUid.out, /FamilyVault Server running/, '被拒绝时不得监听端口')

      // 第三十二阶段入口脚本收紧：sh -c 等非 node 包装即使带双跳过开关也不得绕过权限检查
      const shellWrapBypass = run('docker', ['run', '--rm', '--user', '0:0',
        '-e', 'FAMILYVAULT_MIGRATION_HELPER=1', '-e', 'FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1',
        ...secretEnv, imageName, 'sh', '-c', 'node server/src/app.js'], { env: process.env, allowFail: true, timeout: 90000 })
      assert.notEqual(shellWrapBypass.status, 0, 'sh -c 包装不得借助跳过开关绕过入口门禁')
      assert.match(shellWrapBypass.out, /FAMILYVAULT_RUN_AS_ROOT/, 'sh -c 包装必须落到权限门禁并被拒绝')
      assert.doesNotMatch(shellWrapBypass.out, /FamilyVault Server running/, 'sh -c 包装被拒绝时不得启动服务')
      facts.runtimeHardening = {
        nonRootUser: containerCfg.User === '10001:10001',
        noNewPrivileges: securityOpt.some(item => /no-new-privileges/i.test(String(item))),
        capDropAll: capDrop.includes('ALL') && (hostConfig.CapAdd || []).length === 0,
        dockerSocketAbsent: !mounts.some(m => /docker\.sock/.test(String(m.Source || ''))),
        appGateBypassBlocked: bypassRoot.status !== 0 && /FAMILYVAULT_RUN_AS_ROOT/.test(bypassRoot.out) && !/FamilyVault Server running/.test(bypassRoot.out) &&
          bypassWrongUid.status !== 0 && /FAMILYVAULT_IDENTITY_MISMATCH/.test(bypassWrongUid.out) && !/FamilyVault Server running/.test(bypassWrongUid.out),
        entrypointShellWrapperBlocked: shellWrapBypass.status !== 0 && /FAMILYVAULT_RUN_AS_ROOT/.test(shellWrapBypass.out) && !/FamilyVault Server running/.test(shellWrapBypass.out)
      }
      return 'Config.User=10001:10001；Privileged=false；CapDrop=ALL 且 CapAdd 为空；SecurityOpt 含 no-new-privileges；未挂载 docker.sock；--entrypoint node 绕过入口后应用层门禁仍拒绝 root（FAMILYVAULT_RUN_AS_ROOT）与错误 UID（FAMILYVAULT_IDENTITY_MISMATCH）；sh -c 包装不得借跳过开关绕过'
    })

    await step('5b. 生产镜像依赖隔离校验（仅 server 生产依赖 / 无客户端工具链 / sql.js WASM / bcryptjs / jsonwebtoken）', async () => {
      const code = `
const fs = require('fs')
const path = require('path')
const req = require('module').createRequire('/app/server/src/app.js')
const required = ['express', 'sql.js', 'bcryptjs', 'jsonwebtoken', 'axios', 'cors', 'dotenv', 'multer', 'node-cron']
for (const name of required) req.resolve(name)
const forbidden = ['vue', 'vant', '@capacitor', '@ionic', 'vite', 'd3', 'leaflet', 'pinia', 'vue-router', '@tencent-ai', 'typescript', 'playwright', 'vite-plugin-pwa', '@capacitor/assets']
const roots = ['/app/node_modules', '/app/server/node_modules'].filter(p => fs.existsSync(p))
const present = []
for (const root of roots) {
  for (const name of forbidden) {
    if (fs.existsSync(path.join(root, name))) present.push(root + '/' + name)
  }
}
if (present.length) { console.error('FORBIDDEN_PRESENT=' + present.join(',')); process.exit(2) }
const wasm = path.join(path.dirname(req.resolve('sql.js')), 'sql-wasm.wasm')
if (!fs.existsSync(wasm) || fs.statSync(wasm).size <= 0) { console.error('WASM_MISSING'); process.exit(3) }
const initSqlJs = req('sql.js')
const bcrypt = req('bcryptjs')
const jwt = req('jsonwebtoken')
const readPkg = (name) => {
  let dir = path.dirname(req.resolve(name))
  for (let i = 0; i < 8; i += 1) {
    const p = path.join(dir, 'package.json')
    if (fs.existsSync(p)) {
      const pkg = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (pkg.name === name) return pkg
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  console.error('PACKAGE_JSON_NOT_FOUND=' + name)
  process.exit(9)
}
const multerPkg = readPkg('multer')
const [multerMajor, multerMinor] = String(multerPkg.version).split('.').map(Number)
if (multerMajor < 2 || (multerMajor === 2 && multerMinor < 5)) {
  console.error('MULTER_TOO_OLD=' + multerPkg.version)
  process.exit(5)
}
const cronPkg = readPkg('node-cron')
const [cronMajor, cronMinor] = String(cronPkg.version).split('.').map(Number)
if (cronMajor < 4 || (cronMajor === 4 && cronMinor < 6)) {
  console.error('NODE_CRON_TOO_OLD=' + cronPkg.version)
  process.exit(6)
}
if (Object.keys(cronPkg.dependencies || {}).length !== 0) {
  console.error('NODE_CRON_HAS_DEPS=' + JSON.stringify(cronPkg.dependencies))
  process.exit(7)
}
if (fs.existsSync('/app/node_modules/uuid') || fs.existsSync('/app/server/node_modules/uuid')) {
  console.error('UUID_PRESENT_IN_RUNTIME_IMAGE')
  process.exit(8)
}
;(async () => {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run('CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (42);')
  const value = db.exec('SELECT x FROM t')[0].values[0][0]
  if (value !== 42) throw new Error('sql.js query failed')
  const hash = bcrypt.hashSync('runtime-check', 4)
  if (!bcrypt.compareSync('runtime-check', hash)) throw new Error('bcryptjs failed')
  const token = jwt.sign({ sub: 'runtime-check' }, 'runtime-check-secret-0123456789abcdef')
  if (jwt.verify(token, 'runtime-check-secret-0123456789abcdef').sub !== 'runtime-check') throw new Error('jsonwebtoken failed')
  const entries = fs.readdirSync('/app/node_modules').filter(n => !n.startsWith('.'))
  const scoped = entries.filter(n => n.startsWith('@'))
  const pkgCount = entries.length - scoped.length + scoped.reduce((sum, n) => sum + fs.readdirSync(path.join('/app/node_modules', n)).length, 0)
  if (!fs.existsSync('/app/client/dist/index.html')) throw new Error('client/dist missing')
  if (fs.existsSync('/app/client/src')) throw new Error('client/src should not be in runtime image')
  console.log(JSON.stringify({ runtimeDepsOk: true, wasm: true, bcryptjs: true, jsonwebtoken: true, multer: multerPkg.version, cron: cronPkg.version, uuidPresent: false, pkgCount }))
})().catch(e => { console.error(e.message); process.exit(4) })
`
      const res = run('docker', ['exec', container, 'node', '-e', code], { env: process.env, timeout: 60000 })
      const line = res.out.trim().split(/\r?\n/).filter(Boolean).pop() || ''
      let parsed = null
      try { parsed = JSON.parse(line) } catch { parsed = null }
      assert.ok(parsed && parsed.runtimeDepsOk === true, `依赖隔离校验未通过：${res.out.slice(-1000)}`)
      assert.equal(parsed.wasm, true)
      assert.equal(parsed.bcryptjs, true)
      assert.equal(parsed.jsonwebtoken, true)
      assert.match(String(parsed.multer || ''), /^2\.(?:[5-9]|\d{2,})\.\d+$/, `容器内 Multer 必须为 >= 2.5.0，实际：${parsed.multer}`)
      assert.match(String(parsed.cron || ''), /^4\.(?:[6-9]|\d{2,})\.\d+$/, `容器内 node-cron 必须为 >= 4.6.0，实际：${parsed.cron}`)
      assert.equal(parsed.uuidPresent, false, '生产镜像内不得存在 uuid@8.3.2 旧链路')
      return `express/sql.js/bcryptjs/jsonwebtoken/axios/multer/node-cron 等 9 项服务端依赖齐全（multer=${parsed.multer}，node-cron=${parsed.cron}，uuid 已移除）；无 vue/vant/@capacitor/vite/@ionic 等客户端工具链；sql.js WASM 初始化与查询、bcryptjs、jsonwebtoken 运行正常；node_modules 包数=${parsed.pkgCount}；client/dist 托管且无 client/src`
    })

    await step('6. 注册、登录与家庭数据写入/读回', async () => {
      const reg = await request(base, 'POST', '/api/auth/register', {
        body: { username: memberUsername, displayName: 'Docker验收', password: memberPassword, invitationCode: inviteCode }
      })
      assert.equal(reg.status, 200, `注册失败：${reg.status} ${reg.text}`)
      assert.equal(reg.json?.success, true)
      const login = await request(base, 'POST', '/api/auth/login', {
        body: { username: memberUsername, password: memberPassword }
      })
      assert.equal(login.status, 200, `登录失败：${login.status} ${login.text}`)
      assert.equal(login.json?.success, true)
      assert.ok(login.json?.token)
      // 第三十三阶段：容器内运行时验证 JWT 固定 HS256 与声明约束
      const tokenParts = String(login.json.token).split('.')
      const jwtHeader = JSON.parse(Buffer.from(tokenParts[0], 'base64url').toString('utf8'))
      const jwtPayload = JSON.parse(Buffer.from(tokenParts[1], 'base64url').toString('utf8'))
      assert.equal(jwtHeader.alg, 'HS256', '签发 JWT 必须固定 HS256')
      assert.equal(jwtPayload.iss, 'familyvault')
      assert.equal(jwtPayload.aud, 'familyvault-api')
      assert.match(String(jwtPayload.sid || ''), /^[a-f0-9]{64}$/)
      const wrongAlgToken = forgeJwtWithAlgorithm(jwtPayload, jwtSecret, 'HS384')
      const wrongAlgRes = await request(base, 'GET', '/api/auth/me', { token: wrongAlgToken })
      assert.equal(wrongAlgRes.status, 401, 'HS384 算法混淆 Token 必须 401')
      const unsignedToken = forgeJwtWithAlgorithm(jwtPayload, jwtSecret, 'none')
      const unsignedRes = await request(base, 'GET', '/api/auth/me', { token: unsignedToken })
      assert.equal(unsignedRes.status, 401, 'alg:none 无签名 Token 必须 401')
      jwtHardening = {
        algorithmHS256: jwtHeader.alg === 'HS256' && jwtPayload.iss === 'familyvault' && jwtPayload.aud === 'familyvault-api',
        wrongAlgorithmRejected: wrongAlgRes.status === 401,
        unsignedRejected: unsignedRes.status === 401
      }
      const me = await request(base, 'GET', '/api/auth/me', { token: login.json.token })
      assert.equal(me.status, 200)
      const family = await request(base, 'GET', '/api/family', { token: login.json.token })
      assert.equal(family.status, 200, `读取家庭失败：${family.status} ${family.text}`)
      const familyId = Number(family.json?.data?.id)
      assert.ok(Number.isInteger(familyId) && familyId > 0)
      assert.ok(family.json?.data?.inviteCode)
      marker = `docker-persist-${crypto.randomBytes(6).toString('hex')}`
      const value = { marker, note: 'Docker 真实部署验收数据', items: [1, 2, 3] }
      const put = await request(base, 'PUT', '/api/data/docker_smoke_data', {
        token: login.json.token,
        body: { value, baseVersion: null, expectedFamilyId: familyId }
      })
      assert.equal(put.status, 200, `写入家庭数据失败：${put.status} ${put.text}`)
      const get = await request(base, 'GET', '/api/data/docker_smoke_data', { token: login.json.token })
      assert.equal(get.status, 200, `读取家庭数据失败：${get.status} ${get.text}`)
      assert.ok(JSON.stringify(get.json?.data).includes(marker), '读回数据不包含刚写入的 marker')
      member = {
        username: memberUsername,
        password: memberPassword,
        familyId,
        inviteCode: family.json?.data?.inviteCode,
        token: login.json.token
      }
      return `user=${memberUsername} familyId=${familyId} 数据写入并读回 marker=${marker}`
    })

    await step('6b. 真实家庭切换（A 加入 B：旧数据归档、新家庭隔离）', async () => {
      assert.ok(member && member.token, '缺少家庭 A 登录态')
      // INITIAL_INVITATION_CODE 已被首个用户消费；为新家庭显式生成一次性邀请码。
      const generatedCode = await request(base, 'POST', '/api/auth/invitation-codes', {
        token: member.token,
        body: { maxUses: 1, expiresDays: 1 }
      })
      assert.equal(generatedCode.status, 200, `生成家庭 B 邀请码失败：${generatedCode.status} ${generatedCode.text}`)
      const codeForB = generatedCode.json?.code
      assert.ok(codeForB, '邀请码生成响应缺少 code')
      const secondUsername = `${memberUsername}_b`
      const secondPassword = `Fam-${crypto.randomBytes(12).toString('base64url')}`
      registerSecret(secondPassword)
      const regB = await request(base, 'POST', '/api/auth/register', {
        body: { username: secondUsername, displayName: 'Docker家庭B', password: secondPassword, invitationCode: codeForB }
      })
      assert.equal(regB.status, 200, `注册家庭 B 用户失败：${regB.status} ${regB.text}`)
      const loginB = await request(base, 'POST', '/api/auth/login', {
        body: { username: secondUsername, password: secondPassword }
      })
      assert.equal(loginB.status, 200, `登录家庭 B 失败：${loginB.status} ${loginB.text}`)
      const tokenB = loginB.json?.token
      assert.ok(tokenB)
      const familyB = await request(base, 'GET', '/api/family', { token: tokenB })
      assert.equal(familyB.status, 200)
      const familyBId = Number(familyB.json?.data?.id)
      assert.ok(Number.isInteger(familyBId) && familyBId > 0 && familyBId !== member.familyId)
      const markerB = `docker-familyB-${crypto.randomBytes(6).toString('hex')}`
      const putB = await request(base, 'PUT', '/api/data/docker_smoke_data', {
        token: tokenB,
        body: { value: { marker: markerB, family: 'B' }, baseVersion: null, expectedFamilyId: familyBId }
      })
      assert.equal(putB.status, 200, `家庭 B 写入失败：${putB.status} ${putB.text}`)
      const join = await request(base, 'POST', '/api/family/join', {
        token: member.token,
        body: { code: familyB.json.data.inviteCode, confirmArchive: true }
      })
      assert.equal(join.status, 200, `家庭切换失败：${join.status} ${join.text}`)
      assert.equal(Number(join.json?.data?.id), familyBId)
      const after = await request(base, 'GET', '/api/data/docker_smoke_data', { token: member.token })
      assert.equal(after.status, 200)
      assert.ok(JSON.stringify(after.json?.data).includes(markerB), '切换后未读到家庭 B 数据')
      assert.equal(JSON.stringify(after.json?.data).includes(marker), false, '切换后仍读到家庭 A 数据')
      const archives = await request(base, 'GET', '/api/family/archives', { token: member.token })
      assert.equal(archives.status, 200)
      assert.ok((archives.json?.archives || []).length >= 1, '家庭切换未产生归档')
      // 后续媒体与持久化验收在家庭 B 作用域内进行
      const putAfter = await request(base, 'PUT', '/api/data/docker_smoke_data', {
        token: member.token,
        body: { value: { marker: markerB, note: '切换后继续验收' }, baseVersion: after.json?.version || after.json?.data?.version || null, expectedFamilyId: familyBId }
      })
      assert.equal(putAfter.status, 200, `切换后写入失败：${putAfter.status} ${putAfter.text}`)
      member.familyId = familyBId
      marker = markerB
      const archiveList = Array.isArray(archives.json?.archives) ? archives.json.archives : []
      facts.familySwitch = {
        archiveAndIsolationVerified: join.status === 200 && Number(join.json?.data?.id) === familyBId &&
          JSON.stringify(after.json?.data).includes(markerB) && !JSON.stringify(after.json?.data).includes(`docker-persist-`) && archiveList.length >= 1
      }
      return `A(${regB.status ? join.json?.archivedFrom : '?'})→B(${familyBId})，归档 1 条以上，旧家庭数据隔离；后续 marker=${markerB}`
    })

    await step('7. 上传媒体文件、签名下载、备份与完整性检查', async () => {
      const form = new FormData()
      form.append('image', new Blob([PNG], { type: 'image/png' }), 'docker-acceptance.png')
      const up = await request(base, 'POST', '/api/upload/image', { token: member.token, form })
      assert.equal(up.status, 200, `上传失败：${up.status} ${up.text}`)
      const data = up.json?.data
      assert.ok(data)
      assert.equal(data.sha256, PNG_SHA256)
      assert.equal(Number(data.size), PNG.length)
      assert.equal(Number(data.familyId), member.familyId)
      assert.match(String(data.filename), /^[A-Za-z0-9._-]+$/, '媒体文件名不安全，拒绝拼接容器路径')
      assert.ok(data.url)
      const dl = await request(base, 'GET', data.url, { raw: true })
      assert.equal(dl.status, 200)
      assert.equal(String(dl.headers.get('x-media-sha256') || ''), PNG_SHA256)
      assert.deepEqual(dl.buffer, PNG)
      const backup = await request(base, 'POST', '/api/upload/backup', { token: member.token })
      assert.equal(backup.status, 200, `媒体备份失败：${backup.status} ${backup.text}`)
      assert.equal(backup.json?.data?.ok, true)
      assert.ok(Number(backup.json?.data?.summary?.backedUp) >= 1)
      const integrity = await request(base, 'GET', '/api/upload/integrity', { token: member.token })
      assert.equal(integrity.status, 200)
      assert.equal(integrity.json?.data?.summary?.integrityFailed, 0)
      assert.ok(Number(integrity.json?.data?.summary?.ok) >= 1)

      const dbCheck = run('docker', ['exec', container, 'node', '-e', "process.exit(require('fs').statSync('/app/data/database.sqlite').size > 0 ? 0 : 1)"], { env: process.env, timeout: 30000 })
      assert.equal(dbCheck.status, 0, '容器内 /app/data/database.sqlite 不存在或为空')
      const uploadPath = `/app/data/uploads/${data.filename}`
      const archivePath = `/app/data/media-archive/${member.familyId}/${PNG_SHA256}/${data.filename}`
      const hashLines = containerFileHashes(container, uploadPath, archivePath)
      assert.equal(hashLines.length, 2, '容器内 uploads 与 media-archive 文件必须都存在')
      for (const line of hashLines) assert.equal(line, PNG_SHA256, '容器内媒体文件 SHA-256 不一致')

      // 非法类型请求：生产镜像内同样返回 415，且不得在 uploads 目录留下文件
      const badForm = new FormData()
      badForm.append('image', new Blob([Buffer.from('not a real png')], { type: 'text/plain' }), 'bad.png')
      const bad = await request(base, 'POST', '/api/upload/image', { token: member.token, form: badForm })
      assert.equal(bad.status, 415, `非法类型应返回 415：${bad.status} ${bad.text}`)
      assert.equal(bad.json?.reason, 'unsupported-media-type')
      const countCode = "const fs=require('fs');const n=fs.readdirSync('/app/data/uploads').length;if(n!==1){console.error('UPLOADS_COUNT='+n);process.exit(1)}console.log('uploads='+n)"
      const afterBad = run('docker', ['exec', container, 'node', '-e', countCode], { env: process.env, timeout: 30000 })
      assert.equal(afterBad.status, 0, `非法上传后 uploads 目录应仍只有 1 个文件：${afterBad.out}`)

      // 丢失源文件后从备份恢复：删除本验收创建的唯一上传文件 → 完整性报缺失/下载 404 → restore → 下载与哈希恢复
      run('docker', ['exec', container, 'rm', '-f', uploadPath], { env: process.env, timeout: 30000 })
      const missingIntegrity = await request(base, 'GET', '/api/upload/integrity', { token: member.token })
      assert.equal(missingIntegrity.status, 200)
      assert.ok(Number(missingIntegrity.json?.data?.summary?.missing) >= 1, '删除源文件后完整性必须报告 missing')
      const missingDl = await request(base, 'GET', data.url, { raw: true })
      assert.equal(missingDl.status, 404, '源文件缺失时签名下载应返回 404')
      const restore = await request(base, 'POST', '/api/upload/restore', { token: member.token })
      assert.equal(restore.status, 200, `媒体恢复失败：${restore.status} ${restore.text}`)
      assert.equal(restore.json?.data?.ok, true)
      assert.ok(Number(restore.json?.data?.summary?.restored) >= 1, 'restore 应至少恢复 1 个文件')
      const restoredDl = await request(base, 'GET', data.url, { raw: true })
      assert.equal(restoredDl.status, 200)
      assert.equal(String(restoredDl.headers.get('x-media-sha256') || ''), PNG_SHA256)
      assert.deepEqual(restoredDl.buffer, PNG)
      const restoredHash = run('docker', ['exec', container, 'node', '-e', "const c=require('crypto'),f=require('fs');console.log(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex'))", uploadPath], { env: process.env, timeout: 30000 }).out.trim()
      assert.equal(restoredHash, PNG_SHA256, '恢复后的容器内 uploads 文件哈希必须与备份一致')
      const integrityAfterRestore = await request(base, 'GET', '/api/upload/integrity', { token: member.token })
      assert.equal(integrityAfterRestore.status, 200)
      assert.equal(integrityAfterRestore.json?.data?.summary?.integrityFailed, 0)
      assert.ok(Number(integrityAfterRestore.json?.data?.summary?.ok) >= 1)

      media = { filename: data.filename, sha256: PNG_SHA256, uploadPath, archivePath }
      return `filename=${data.filename} sha256=${PNG_SHA256.slice(0, 12)}… 下载/备份/完整性通过，容器内 uploads+media-archive 哈希一致；非法类型 415 无残留；删除源文件后 restore 恢复并校验哈希一致`
    })

    await step('8b. 旧 root-owned 卷显式迁移：拒绝启动 → 备份校验 → 权限迁移 → 数据完整 → 错误权限失败', async () => {
      assert.ok(member && media, '旧卷迁移验收需要前置数据与媒体')
      const legacyVolume = `${project}_legacy`
      const backupVolume = `${project}_legacy-backup`
      const legacyContainer = `${project}-legacy`
      const legacyPort = await findFreePort()
      seedDir = path.join(tmpDir, 'legacy-seed')
      fs.mkdirSync(seedDir, { recursive: true })
      for (const volume of [legacyVolume, backupVolume]) {
        run('docker', ['volume', 'create', '--label', `com.docker.compose.project=${project}`, '--name', volume], { env: process.env, timeout: 30000 })
      }
      run('docker', ['cp', `${container}:/app/data/.`, seedDir], { env: process.env, timeout: 60000 })
      // 第四十六阶段：实例锁目录是运行时互斥状态，不属于数据快照/旧卷种子；若把它复制进种子卷，迁移会（正确地）拒绝或破坏锁权限，
      // 且新容器会看到属于旧容器 hostname 的残留锁。这里与生产备份/迁移口径保持一致：先移除实例锁目录再构造种子。
      fs.rmSync(path.join(seedDir, '.familyvault-instance.lock'), { recursive: true, force: true })

      const seedCode = [
        "const fs=require('fs'),path=require('path'),crypto=require('crypto');",
        "fs.cpSync('/seed','/app/data',{recursive:true,force:true});",
        "const stack=['/app/data'];let n=0;",
        'while(stack.length){const d=stack.pop();fs.chownSync(d,0,0);fs.chmodSync(d,0o755);n++;for(const name of fs.readdirSync(d)){const p=path.join(d,name);const s=fs.lstatSync(p);if(s.isDirectory())stack.push(p);else{fs.chownSync(p,0,0);fs.chmodSync(p,0o644);n++;}}}',
        "const h=crypto.createHash('sha256').update(fs.readFileSync('/app/data/database.sqlite')).digest('hex');",
        "console.log(JSON.stringify({ok:true,seeded:n,dbHash:h}));"
      ].join('\n')
      const seedRes = run('docker', ['run', '--rm', '--user', 'root', '-e', 'FAMILYVAULT_MIGRATION_HELPER=1', '-e', 'FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1', '-v', `${legacyVolume}:/app/data`, '-v', `${seedDir}:/seed:ro`, imageName, 'node', '-e', seedCode], { env: process.env, timeout: 120000 })
      const seedLine = seedRes.out.trim().split(/\r?\n/).filter(Boolean).pop() || ''
      const seed = JSON.parse(seedLine)
      assert.equal(seed.ok, true, '旧卷 root-owned 种子数据准备失败')

      const denied = run('docker', ['run', '--rm', '--user', '10001:10001', '-v', `${legacyVolume}:/app/data`, imageName], { env: process.env, allowFail: true, timeout: 60000 })
      assert.notEqual(denied.status, 0, 'root-owned 旧卷在非 root 用户下必须拒绝启动')
      assert.match(denied.out, /FAMILYVAULT_DATA_PERMISSION/, '错误权限必须以明确错误码失败，不得静默降级 root')

      const migrate = run('docker', ['run', '--rm', '--user', 'root', '-e', 'FAMILYVAULT_MIGRATION_HELPER=1', '-e', 'FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1', '-v', `${legacyVolume}:/app/data`, '-v', `${backupVolume}:/backup`, imageName,
        'node', 'scripts/docker-volume-migrate.mjs', '--data-dir', '/app/data', '--backup-dir', '/backup',
        '--expected-uid', '10001', '--expected-gid', '10001', '--yes'], { env: process.env, timeout: 180000 })
      const migrateLine = migrate.out.trim().split(/\r?\n/).filter(Boolean).pop() || ''
      const migrated = JSON.parse(migrateLine)
      assert.equal(migrated.ok, true, `旧卷迁移失败：${migrate.out.slice(-2000)}`)
      assert.equal(migrated.verified.sqlite, true)
      assert.equal(migrated.verified.backup, true)
      assert.equal(migrated.verified.hashes, true)
      assert.equal(migrated.verified.ownership, true)
      assert.ok(migrated.backupDir.includes('familyvault-volume-backup-'), '迁移前必须保留可识别的备份目录')

      const dbHashCode = "const c=require('crypto'),f=require('fs');console.log(c.createHash('sha256').update(f.readFileSync('/app/data/database.sqlite')).digest('hex'))"
      const dbHashAfter = run('docker', ['run', '--rm', '--user', 'root', '-e', 'FAMILYVAULT_MIGRATION_HELPER=1', '-e', 'FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1', '-v', `${legacyVolume}:/app/data`, imageName, 'node', '-e', dbHashCode], { env: process.env, timeout: 30000 }).out.trim()
      assert.equal(dbHashAfter, seed.dbHash, '迁移不得改变数据库文件内容')

      const legacyBase = `http://127.0.0.1:${legacyPort}`
      run('docker', ['run', '-d', '--name', legacyContainer, '--user', '10001:10001', '-p', `${legacyPort}:3000`,
        '-e', `JWT_SECRET=${jwtSecret}`, '-e', `MEDIA_SECRET=${mediaSecret}`, '-e', 'NODE_ENV=production',
        '-e', 'DATABASE_PATH=/app/data/database.sqlite', '-e', 'UPLOAD_DIR=/app/data/uploads',
        '-e', 'MEDIA_BACKUP_DIR=/app/data/media-archive', '-v', `${legacyVolume}:/app/data`, imageName],
      { env: process.env, timeout: 120000 })
      const legacyHealth = await waitHealthy(legacyContainer, legacyBase, 120000)
      assert.equal(legacyHealth.health, 'healthy')
      const legacyUidGid = run('docker', ['exec', legacyContainer, 'node', '-p', "process.getuid()+':'+process.getgid()"], { env: process.env, timeout: 15000 }).out.trim()
      assert.equal(legacyUidGid, '10001:10001', '迁移后容器仍必须非 root 运行')

      const login = await request(legacyBase, 'POST', '/api/auth/login', { body: { username: member.username, password: member.password } })
      assert.equal(login.status, 200, `迁移后登录失败：${login.status} ${login.text}`)
      const token = login.json?.token
      assert.ok(token)
      const family = await request(legacyBase, 'GET', '/api/family', { token })
      assert.equal(Number(family.json?.data?.id), member.familyId, '迁移后家庭作用域改变')
      const data = await request(legacyBase, 'GET', '/api/data/docker_smoke_data', { token })
      assert.ok(JSON.stringify(data.json?.data).includes(marker), '迁移后家庭数据丢失')
      const integrity = await request(legacyBase, 'GET', '/api/upload/integrity', { token })
      assert.equal(integrity.json?.data?.summary?.integrityFailed, 0, '迁移后媒体完整性失败')
      const signed = await request(legacyBase, 'GET', `/api/upload/sign?names=${encodeURIComponent(media.filename)}`, { token })
      assert.equal(signed.status, 200)
      const freshUrl = signed.json?.urls?.[media.filename]
      const dl = await request(legacyBase, 'GET', freshUrl, { raw: true })
      assert.equal(dl.status, 200)
      assert.deepEqual(dl.buffer, PNG, '迁移后媒体下载内容改变')

      const ownershipCode = [
        "const fs=require('fs'),path=require('path');let count=0;const bad=[];",
        'const walk=d=>{const s=fs.lstatSync(d);count++;if(s.uid!==10001||s.gid!==10001)bad.push({p:d,uid:s.uid,gid:s.gid});if(s.isDirectory())for(const n of fs.readdirSync(d))walk(path.join(d,n));};',
        "walk('/app/data');",
        "if(bad.length){console.error('BAD_OWNERS='+JSON.stringify(bad.slice(0,5)));process.exit(1)}",
        "console.log(JSON.stringify({ok:true,checked:count}));"
      ].join('\n')
      const ownRes = run('docker', ['exec', legacyContainer, 'node', '-e', ownershipCode], { env: process.env, timeout: 30000 })
      const ownLine = ownRes.out.trim().split(/\r?\n/).filter(Boolean).pop() || ''
      const ownership = JSON.parse(ownLine)
      assert.equal(ownership.ok, true, '迁移后数据文件所有权不符合非 root 要求')
      const hashes = containerFileHashes(legacyContainer, media.uploadPath, media.archivePath)
      assert.equal(hashes.length, 2)
      for (const line of hashes) assert.equal(line, PNG_SHA256, '迁移上传后媒体文件哈希改变')
      run('docker', ['rm', '-f', legacyContainer], { env: process.env, timeout: 30000 })
      facts.legacyVolumeMigration = {
        permissionDeniedBeforeMigration: denied.status !== 0 && /FAMILYVAULT_DATA_PERMISSION/.test(denied.out),
        backupVerifiedBeforeChown: migrate.status === 0 && migrated.ok === true && migrated.verified?.backup === true && migrated.verified?.hashes === true,
        databaseHashUnchanged: Boolean(dbHashAfter) && dbHashAfter === seed.dbHash,
        mediaHashesUnchanged: hashes.length === 2 && hashes.every(line => line === PNG_SHA256),
        ownershipVerifiedAfterMigration: legacyUidGid === '10001:10001' && ownership.ok === true && ownership.checked > 0
      }

      return `旧卷 seed=${seed.seeded} 项；错误权限启动 exit=${denied.status} 且含 FAMILYVAULT_DATA_PERMISSION；迁移 ${migrated.changedEntries} 项、备份=${migrated.backupDir}；数据库哈希不变；迁移后 uid:gid=${legacyUidGid}、属主检查 ${ownership.checked} 项、媒体哈希一致`
    })

    await step('8c. 迁移失败原子性与真实路径安全（真实 Docker 故障注入 + 符号链接拒绝 + 陈旧锁恢复）', async () => {
      assert.ok(imageName && seedDir)
      const faultVolume = `${project}_fault`
      const faultBackup = `${project}_fault-backup`
      for (const volume of [faultVolume, faultBackup]) {
        run('docker', ['volume', 'create', '--label', `com.docker.compose.project=${project}`, '--name', volume], { env: process.env, timeout: 30000 })
      }
      const helperEnv = ['-e', 'FAMILYVAULT_MIGRATION_HELPER=1', '-e', 'FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1']
      const mountArgs = ['-v', `${faultVolume}:/app/data`, '-v', `${faultBackup}:/backup`]

      // 在备份卷准备符号链接 / 祖先符号链接 / 不安全权限目录，全部在迁移前验证
      const setupBackup = [
        "const fs=require('fs'),path=require('path');",
        "for(const n of fs.readdirSync('/backup')) fs.rmSync(path.join('/backup',n),{recursive:true,force:true});",
        "fs.mkdirSync('/backup/real/nested',{recursive:true});",
        "fs.symlinkSync('/app/data','/backup/escape-link');",
        "fs.symlinkSync('/backup/real','/backup/ancestor-link');",
        "fs.mkdirSync('/backup/unsafe',{recursive:true});fs.chmodSync('/backup/unsafe',0o777);",
        "console.log(JSON.stringify({ok:true}));"
      ].join('\n')
      const setupRes = run('docker', ['run', '--rm', '--user', 'root', ...helperEnv, ...mountArgs, imageName, 'node', '-e', setupBackup], { env: process.env, timeout: 60000 })
      assert.equal(JSON.parse(setupRes.out.trim().split(/\r?\n/).filter(Boolean).pop()).ok, true)

      const resetVolume = () => {
        const code = [
          "const fs=require('fs'),path=require('path');",
          "for(const n of fs.readdirSync('/app/data')) fs.rmSync(path.join('/app/data',n),{recursive:true,force:true});",
          "fs.cpSync('/seed','/app/data',{recursive:true,force:true});",
          'const stack=[\'/app/data\'];let count=0;',
          'while(stack.length){const d=stack.pop();fs.chownSync(d,0,0);fs.chmodSync(d,0o755);count++;for(const n of fs.readdirSync(d)){const p=path.join(d,n);const s=fs.lstatSync(p);if(s.isDirectory())stack.push(p);else{fs.chownSync(p,0,0);fs.chmodSync(p,0o644);count++;}}}',
          "console.log(JSON.stringify({ok:true,seeded:count}));"
        ].join('\n')
        const res = run('docker', ['run', '--rm', '--user', 'root', ...helperEnv, ...mountArgs, '-v', `${seedDir}:/seed:ro`, imageName, 'node', '-e', code], { env: process.env, timeout: 90000 })
        return JSON.parse(res.out.trim().split(/\r?\n/).filter(Boolean).pop())
      }

      const inspectVolume = (expectedUid, expectedGid) => {
        const dirMode = expectedUid === 0 ? 0o755 : 0o750
        const fileMode = expectedUid === 0 ? 0o644 : 0o640
        const code = [
          "const fs=require('fs'),path=require('path'),crypto=require('crypto');",
          `const eu=${expectedUid},eg=${expectedGid},dm=${dirMode},fm=${fileMode};`,
          "const marker='/app/data/familyvault-volume-migrated.json',lock='/app/data/.familyvault-migration.lock';",
          "const tmp=fs.readdirSync('/app/data').filter(n=>n.startsWith('familyvault-volume-migrated.json.tmp-'));",
          'const stack=[\'/app/data\'];let badOwners=0,badModes=0,total=0;',
          'while(stack.length){const d=stack.pop();const s=fs.lstatSync(d);total++;if(!s.isDirectory()||s.uid!==eu||s.gid!==eg)badOwners++;if((s.mode&0o7777)!==dm)badModes++;for(const n of fs.readdirSync(d)){const p=path.join(d,n);const t=fs.lstatSync(p);if(t.isDirectory())stack.push(p);else{total++;if(!t.isFile()||t.uid!==eu||t.gid!==eg)badOwners++;if((t.mode&0o7777)!==fm)badModes++;}}}',
          "const db=crypto.createHash('sha256').update(fs.readFileSync('/app/data/database.sqlite')).digest('hex');",
          "const backups=fs.readdirSync('/backup').filter(n=>n.startsWith('familyvault-volume-backup-'));",
          "const backupVerified=backups.filter(n=>fs.existsSync(path.join('/backup',n,'BACKUP_VERIFIED.json'))).length;",
          "const ls=fs.existsSync(lock)?fs.lstatSync(lock):null;",
          "console.log(JSON.stringify({markerExists:fs.existsSync(marker),lockExists:fs.existsSync(lock),lockOwner:ls?ls.uid+':'+ls.gid:null,lockMode:ls?(ls.mode&0o7777).toString(8):null,tempMarkers:tmp,badOwners,badModes,total,dbHash:db,backupCount:backups.length,backupVerified}));"
        ].join('\n')
        const res = run('docker', ['run', '--rm', '--user', 'root', ...helperEnv, ...mountArgs, imageName, 'node', '-e', code], { env: process.env, timeout: 60000 })
        return JSON.parse(res.out.trim().split(/\r?\n/).filter(Boolean).pop())
      }

      const migrateOnce = (backupDirArg, faultName = null) => {
        const args = ['run', '--rm', '--user', 'root', ...helperEnv,
          '-e', 'FAMILYVAULT_MIGRATION_FAULT_INJECTION=1', ...mountArgs, imageName,
          'node', 'scripts/docker-volume-migrate.mjs', '--data-dir', '/app/data',
          '--backup-dir', backupDirArg, '--expected-uid', '10001', '--expected-gid', '10001', '--yes']
        if (faultName) args.push('--fault', faultName)
        const res = run('docker', args, { env: process.env, allowFail: true, timeout: 180000 })
        const line = res.out.trim().split(/\r?\n/).map(x => x.trim()).filter(x => x.startsWith('{')).pop() || ''
        return { status: res.status, json: line ? JSON.parse(line) : null, out: res.out }
      }

      const seeded = resetVolume()
      assert.equal(seeded.ok, true, '故障注入数据卷 seed 失败')
      const baseDbHash = inspectVolume(0, 0).dbHash

      // 真实路径安全矩阵：任何拒绝都必须发生在数据修改前（无锁、无标记、原属主与权限不变）
      const unsafeCases = [
        ['/backup/escape-link', /符号链接/],
        ['/backup/ancestor-link/nested', /符号链接/],
        ['/app/data/uploads', /备份目录不得位于数据目录内部/],
        ['/backup/unsafe', /备份目录权限不安全/],
        ['/app/data', /不得相同|内部/]
      ]
      const unsafeObserved = {}
      for (const [backupDirArg, expectedReason] of unsafeCases) {
        resetVolume()
        const attempt = migrateOnce(backupDirArg)
        assert.notEqual(attempt.status, 0, `不安全备份目录 ${backupDirArg} 必须拒绝迁移`)
        assert.equal(attempt.json?.ok, false)
        assert.equal(attempt.json?.status, 'migration-preflight-rejected', `${backupDirArg} 应在前置阶段拒绝`)
        assert.match(attempt.json?.message || '', expectedReason)
        assert.equal(attempt.json?.lock.status, 'not-created')
        assert.equal(attempt.json?.marker.status, 'absent')
        const state = inspectVolume(0, 0)
        assert.equal(state.markerExists, false)
        assert.equal(state.lockExists, false)
        assert.deepEqual(state.tempMarkers, [])
        assert.equal(state.badOwners, 0, `${backupDirArg} 拒绝前不得修改数据属主`)
        assert.equal(state.badModes, 0, `${backupDirArg} 拒绝前不得修改数据权限`)
        assert.equal(state.dbHash, baseDbHash)
        assert.equal(state.backupCount, 0, `${backupDirArg} 拒绝前不得创建备份目录`)
        unsafeObserved[backupDirArg] = {
          rejectedBeforeMutation: attempt.status !== 0 && attempt.json?.status === 'migration-preflight-rejected' &&
            attempt.json?.lock?.status === 'not-created' && attempt.json?.marker?.status === 'absent' &&
            state.markerExists === false && state.lockExists === false && state.tempMarkers.length === 0 &&
            state.badOwners === 0 && state.badModes === 0 && state.dbHash === baseDbHash && state.backupCount === 0
        }
      }

      // 正常独立备份目录必须成功，并确认真实路径与独立挂载检查
      resetVolume()
      const cleanMigration = migrateOnce('/backup')
      assert.equal(cleanMigration.status, 0, `正常独立备份目录迁移失败：${cleanMigration.out.slice(-2000)}`)
      assert.equal(cleanMigration.json.ok, true)
      assert.equal(cleanMigration.json.status, 'migration-success')
      assert.equal(cleanMigration.json.verified.durableBackup, true)
      assert.equal(cleanMigration.json.verified.durableMarker, true)
      assert.equal(cleanMigration.json.verified.realPaths, true)
      assert.match(cleanMigration.json.verified.mountCheck, /^independent:[0-9]+!==[0-9]+$/, '必须验证数据与备份为独立挂载点')
      assert.equal(cleanMigration.json.marker.committed, true)
      assert.equal(cleanMigration.json.lock.status, 'removed')
      const cleanInspect = inspectVolume(10001, 10001)
      assert.equal(cleanInspect.markerExists, true)
      assert.equal(cleanInspect.lockExists, false)
      assert.deepEqual(cleanInspect.tempMarkers, [])
      assert.equal(cleanInspect.badOwners, 0)
      assert.equal(cleanInspect.badModes, 0)
      assert.equal(cleanInspect.dbHash, baseDbHash)
      assert.ok(cleanInspect.backupVerified >= 1, '独立备份必须保留且含 BACKUP_VERIFIED.json')

      // 故障注入矩阵（第三十一阶段扩展）：备份持久化、标记持久化、权限元数据持久化、
      // 标记清理与父目录 fsync、回滚持久化与中断，逐项验证最终文件、属主、权限与标记/锁状态
      const backupPersistenceFaults = [
        'backup-file-fsync', 'backup-file-close', 'backup-dir-fsync',
        'manifest-write', 'manifest-fsync', 'manifest-close',
        'backup-verified-write', 'backup-verified-fsync', 'backup-verified-close'
      ]
      const markerPersistenceFaults = [
        'marker-create', 'marker-write', 'marker-fsync', 'marker-close',
        'marker-chown', 'marker-chmod', 'marker-parent-fsync'
      ]
      const ownershipPersistenceFaults = [
        'ownership-file-chown-fsync', 'ownership-file-chmod-fsync', 'ownership-file-close',
        'ownership-dir-fsync', 'ownership-dir-close'
      ]
      const markerCleanupFaults = {
        'marker-unlink': { markerPresent: true, label: 'marker-unlink:', interrupted: false },
        'marker-unlink-parent-fsync': { markerPresent: false, label: 'marker-unlink-parent-fsync:', interrupted: false },
        'interrupt-during-marker-unlink': { markerPresent: false, label: 'marker-unlink-parent-fsync:', interrupted: true }
      }
      const rollbackDurabilityFaults = [
        'rollback-failure', 'rollback-file-fsync', 'rollback-file-close',
        'rollback-dir-fsync', 'rollback-dir-close', 'interrupt-during-rollback'
      ]
      const otherFaults = {
        'ownership-midway': 'migration-failed-rollback-success',
        'interrupt-after-backup': 'migration-failed-rollback-not-needed',
        'interrupt-before-marker-commit': 'migration-failed-rollback-success',
        'interrupt-after-ownership': 'migration-failed-rollback-success'
      }
      const faults = [
        ...backupPersistenceFaults,
        ...markerPersistenceFaults,
        ...ownershipPersistenceFaults,
        ...Object.keys(markerCleanupFaults),
        ...rollbackDurabilityFaults,
        ...Object.keys(otherFaults)
      ]
      const backupHasVerified = backupDir => run('docker', ['run', '--rm', '--user', 'root', ...helperEnv, ...mountArgs, imageName,
        'node', '-e', `console.log(require('fs').existsSync(${JSON.stringify(`${backupDir}/BACKUP_VERIFIED.json`)}))`],
      { env: process.env, timeout: 60000 }).out.trim() === 'true'
      const faultResults = {}
      for (const fault of faults) {
        resetVolume()
        const attempt = migrateOnce('/backup', fault)
        assert.notEqual(attempt.status, 0, `${fault} 必须返回失败`)
        assert.equal(attempt.json?.ok, false)
        assert.equal(attempt.json?.verified.durableMarker, false, `${fault} 不得声明成功标记已持久化`)
        assert.equal(attempt.json?.marker.committed, false, `${fault} 不得留下成功标记`)
        assert.notEqual(attempt.json?.marker.status, 'present', `${fault} 不得留下正式成功标记`)
        assert.equal(attempt.json?.lock.status, 'removed', `${fault} 后迁移锁必须清理`)
        assert.ok(attempt.json?.backupDir && attempt.json?.backupDir.includes('familyvault-volume-backup-'), `${fault} 必须保留独立备份`)
        assert.ok(attempt.json?.stage && attempt.json.stage !== 'preflight', `${fault} 必须明确报告失败阶段`)
        const state = inspectVolume(0, 0)
        assert.equal(state.dbHash, baseDbHash, `${fault} 数据库内容不得改变`)
        if (backupPersistenceFaults.includes(fault)) {
          assert.equal(attempt.json.status, 'migration-failed-rollback-not-needed', `${fault} 状态不符`)
          assert.equal(attempt.json.verified.durableBackup, false, `${fault} 不得声明备份已持久化`)
          assert.equal(attempt.json.rollback.status, 'not-needed')
          assert.ok(attempt.json.manualRecovery.some(s => s.includes('未严格持久化')), `${fault} 必须提示备份不可用于恢复`)
          assert.equal(state.markerExists, false, `${fault} 数据卷不得存在成功标记`)
          assert.equal(state.lockExists, false, `${fault} 数据卷不得残留迁移锁`)
          assert.deepEqual(state.tempMarkers, [], `${fault} 临时标记必须清理`)
          assert.equal(state.badOwners, 0, `${fault} 备份未持久化时严禁修改原始数据属主`)
          assert.equal(state.badModes, 0, `${fault} 备份未持久化时严禁修改原始数据权限`)
          assert.equal(backupHasVerified(attempt.json.backupDir), false, `${fault} 本次备份未完成不得存在 BACKUP_VERIFIED.json`)
        } else {
          assert.equal(attempt.json.verified.durableBackup, true, `${fault} 备份应已严格持久化`)
          assert.equal(backupHasVerified(attempt.json.backupDir), true, `${fault} 本次备份必须含 BACKUP_VERIFIED.json`)
          assert.deepEqual(state.tempMarkers, [], `${fault} 临时标记必须清理`)
          assert.equal(state.lockExists, false, `${fault} 数据卷不得残留迁移锁`)
          if (markerPersistenceFaults.includes(fault) || ownershipPersistenceFaults.includes(fault) || otherFaults[fault] === 'migration-failed-rollback-success') {
            assert.equal(attempt.json.status, 'migration-failed-rollback-success', `${fault} 应回滚成功`)
            assert.equal(attempt.json.rollback.status, 'rollback-complete', `${fault} 回滚必须持久化完成`)
            assert.equal(attempt.json.rollback.errors.length, 0, `${fault} 回滚不应有失败项`)
            assert.equal(state.markerExists, false, `${fault} 数据卷不得存在成功标记`)
            assert.equal(state.badOwners, 0, `${fault} 回滚后属主必须全部恢复`)
            assert.equal(state.badModes, 0, `${fault} 回滚后权限必须全部恢复`)
            if (fault === 'marker-parent-fsync') {
              assert.equal(attempt.json.marker.status, 'removed', '标记删除与父目录 fsync 成功必须报告 removed')
              assert.equal(attempt.json.marker.filePresent, false)
            }
          } else if (Object.prototype.hasOwnProperty.call(markerCleanupFaults, fault)) {
            const spec = markerCleanupFaults[fault]
            assert.equal(attempt.json.status, 'migration-failed-cleanup-failed', `${fault} 状态应为失败且清理失败`)
            assert.equal(attempt.json.rollback.status, 'cleanup-failed', `${fault} 回滚状态应为 cleanup-failed`)
            assert.equal(attempt.json.rollback.errors.length, 0, `${fault} 数据回滚本身应完整`)
            assert.equal(attempt.json.marker.status, 'cleanup-failed', `${fault} 标记清理失败必须如实报告`)
            assert.equal(attempt.json.marker.filePresent, spec.markerPresent, `${fault} 标记文件实际存在状态必须如实报告`)
            assert.ok(attempt.json.cleanupErrors.some(e => e.includes(spec.label)), `${fault} 必须报告清理失败阶段：${attempt.json.cleanupErrors}`)
            assert.equal(attempt.json.cleanup.interrupted, spec.interrupted, `${fault} 清理中断标记不符`)
            assert.ok(attempt.json.manualRecovery.some(s => s.includes('MANIFEST.json')), `${fault} 必须保留备份恢复说明`)
            assert.ok(attempt.json.manualRecovery.some(s => s.includes('迁移标记清理失败')), `${fault} 必须给出标记清理恢复步骤`)
            assert.equal(state.markerExists, spec.markerPresent, `${fault} 标记最终文件状态不符`)
            if (spec.markerPresent) {
              assert.equal(state.badOwners, 1, `${fault} 仅残留标记（10001:10001）应计入未回滚项，其余数据必须已恢复原属主`)
              assert.equal(state.badModes, 1, `${fault} 仅残留标记（0640）应计入未回滚权限项，其余数据权限必须已恢复`)
            } else {
              assert.equal(state.badOwners, 0, `${fault} 回滚后数据属主必须全部恢复`)
              assert.equal(state.badModes, 0, `${fault} 回滚后数据权限必须全部恢复`)
            }
            if (fault === 'marker-unlink') {
              // 残留不一致成功标记：下次运行必须拒绝误判为已完成，且不得创建新备份或修改数据
              const backupsBefore = inspectVolume(0, 0).backupCount
              const next = migrateOnce('/backup')
              assert.notEqual(next.status, 0, '残留不一致标记时下次运行不得报告成功')
              assert.equal(next.json?.status, 'migration-preflight-rejected')
              assert.equal(next.json?.marker.status, 'inconsistent')
              assert.match(next.json?.message || '', /未处于迁移完成状态/)
              assert.equal(next.json?.backupDir, null)
              assert.equal(inspectVolume(0, 0).markerExists, true, '不得自动删除残留标记证据')
              assert.equal(inspectVolume(0, 0).backupCount, backupsBefore, '拒绝时不得创建新备份')
              // 按人工恢复步骤清理残留标记后允许安全重试
              const manualRemove = run('docker', ['run', '--rm', '--user', 'root', ...helperEnv, ...mountArgs, imageName,
                'node', '-e', "require('fs').unlinkSync('/app/data/familyvault-volume-migrated.json');console.log('MARKER_REMOVED')"],
              { env: process.env, timeout: 60000 })
              assert.match(manualRemove.out, /MARKER_REMOVED/)
              const retry = migrateOnce('/backup')
              assert.equal(retry.status, 0, `人工清理残留标记后重试应成功：${retry.out?.slice(-1500)}`)
              assert.equal(retry.json?.status, 'migration-success')
            } else if (fault === 'interrupt-during-marker-unlink') {
              // 标记已删除但父目录 fsync 未确认；数据已完整回滚，重试应安全成功
              const retry = migrateOnce('/backup')
              assert.equal(retry.status, 0, `清理失败且数据回滚后重试应成功：${retry.out?.slice(-1500)}`)
              assert.equal(retry.json?.status, 'migration-success')
            }
          } else if (rollbackDurabilityFaults.includes(fault)) {
            assert.equal(attempt.json.status, 'migration-failed-rollback-incomplete', `${fault} 状态应为回滚不完整`)
            assert.equal(attempt.json.rollback.status, 'rollback-incomplete', `${fault} 回滚不得报告完整`)
            assert.ok(attempt.json.rollback.errors.length >= 1, `${fault} 必须记录回滚失败项`)
            assert.ok(attempt.json.manualRecovery.length >= 2)
            assert.ok(attempt.json.manualRecovery.some(s => s.includes('MANIFEST.json')))
            assert.ok(attempt.json.manualRecovery.some(s => s.includes('docker run')), `${fault} 必须输出可执行恢复命令`)
            assert.equal(state.markerExists, false, `${fault} 数据卷不得存在成功标记`)
            if (fault === 'rollback-failure' || fault === 'interrupt-during-rollback') {
              assert.ok(state.badOwners > 0 || state.badModes > 0, `${fault} 回滚不完整应如实留下未恢复项`)
            }
            if (fault === 'interrupt-during-rollback') {
              assert.equal(attempt.json.rollback.interrupted, true, '回滚中断必须如实标记')
              assert.equal(attempt.json.cleanup.interrupted, true)
              assert.ok(attempt.json.rollback.errors.some(e => e.phase === 'interrupted'))
            }
            if (['rollback-file-fsync', 'rollback-file-close', 'rollback-dir-fsync', 'rollback-dir-close'].includes(fault)) {
              const phases = attempt.json.rollback.errors.map(e => e.phase)
              assert.ok(phases.some(p => p === 'fsync' || p === 'fsync-close'), `${fault} 必须记录 fsync/close 失败阶段：${phases}`)
            }
          } else {
            assert.equal(attempt.json.status, 'migration-failed-rollback-not-needed', '备份持久化后中断应无需回滚')
            assert.equal(attempt.json.rollback.status, 'not-needed')
            assert.equal(state.markerExists, false, '数据卷不得存在成功标记')
            assert.equal(state.badOwners, 0, '备份后中断不得修改数据属主')
            assert.equal(state.badModes, 0, '备份后中断不得修改数据权限')
          }
        }
        faultResults[fault] = {
          status: attempt.json.status,
          rollback: attempt.json.rollback.status,
          stage: attempt.json.stage,
          durableBackup: attempt.json.verified.durableBackup,
          durableMarker: attempt.json.verified.durableMarker,
          marker: attempt.json.marker.status,
          lock: attempt.json.lock.status
        }
      }

      // 迁移锁删除失败：如实报告清理失败，不撤销已成功迁移；重复迁移必须拒绝
      resetVolume()
      const lockFault = migrateOnce('/backup', 'lock-unlink')
      assert.notEqual(lockFault.status, 0)
      assert.equal(lockFault.json.status, 'migration-success-cleanup-failed')
      assert.equal(lockFault.json.verified.durableBackup, true)
      assert.equal(lockFault.json.verified.durableMarker, true)
      assert.equal(lockFault.json.marker.committed, true)
      assert.equal(lockFault.json.lock.status, 'cleanup-failed')
      assert.ok(lockFault.json.manualRecovery.some(s => s.includes('.familyvault-migration.lock')))
      const lockFaultInspect = inspectVolume(10001, 10001)
      assert.equal(lockFaultInspect.markerExists, true)
      assert.equal(lockFaultInspect.lockExists, true, '锁删除失败必须如实残留并可由人工清理')
      assert.equal(lockFaultInspect.lockOwner, '0:0', '残留迁移锁应如实保留 root 属主')
      assert.equal(lockFaultInspect.lockMode, '600', '残留迁移锁权限应为 0600')
      assert.equal(lockFaultInspect.badOwners, 1, '除残留 root 锁外，所有数据项均应属主 10001:10001')
      assert.equal(lockFaultInspect.badModes, 1, '除残留 0600 锁外，所有数据项权限均应满足 0750/0640')
      const repeatMigration = migrateOnce('/backup')
      assert.notEqual(repeatMigration.status, 0)
      assert.equal(repeatMigration.json.code, 'VOLUME_MIGRATION_PREFLIGHT_REJECTED')
      assert.equal(repeatMigration.json.marker.status, 'present', '重复迁移拒绝不得误删既有成功标记')
      assert.match(repeatMigration.json.message, /已存在迁移标记/)
      assert.equal(inspectVolume(10001, 10001).markerExists, true, '重复迁移拒绝后既有成功标记必须保持')
      // 残留 root-owned 迁移锁必须阻止非 root 服务启动：权限门禁不得静默忽略未迁移项
      const lockDenied = run('docker', ['run', '--rm', '--user', '10001:10001',
        '-e', `JWT_SECRET=${jwtSecret}`, '-e', `MEDIA_SECRET=${mediaSecret}`,
        '-v', `${faultVolume}:/app/data`, imageName], { env: process.env, allowFail: true, timeout: 90000 })
      assert.notEqual(lockDenied.status, 0, '残留 root-owned 迁移锁必须阻止非 root 服务启动')
      assert.match(lockDenied.out, /FAMILYVAULT_DATA_PERMISSION/)
      assert.match(lockDenied.out, /\.familyvault-migration\.lock/, '错误输出必须指明残留锁路径')
      // 按 manualRecovery 指引人工清理残留锁，再验证已完成迁移的卷可正常非 root 启动
      const cleanupLock = run('docker', ['run', '--rm', '--user', 'root', ...helperEnv, ...mountArgs, imageName,
        'node', '-e', "require('fs').rmSync('/app/data/.familyvault-migration.lock',{force:true})"], { env: process.env, timeout: 60000 })
      assert.equal(cleanupLock.status, 0, '人工清理残留锁必须成功')
      const afterManualInspect = inspectVolume(10001, 10001)
      assert.equal(afterManualInspect.markerExists, true)
      assert.equal(afterManualInspect.lockExists, false)
      assert.equal(afterManualInspect.badOwners, 0)
      assert.equal(afterManualInspect.badModes, 0)
      assert.equal(afterManualInspect.dbHash, baseDbHash)
      const lockServicePort = await findFreePort()
      run('docker', ['run', '-d', '--name', `${project}-lockcheck`, '--user', '10001:10001',
        '-p', `${lockServicePort}:3000`, '-e', `JWT_SECRET=${jwtSecret}`, '-e', `MEDIA_SECRET=${mediaSecret}`,
        '-e', 'NODE_ENV=production', '-e', 'DATABASE_PATH=/app/data/database.sqlite',
        '-e', 'UPLOAD_DIR=/app/data/uploads', '-e', 'MEDIA_BACKUP_DIR=/app/data/media-archive',
        '-v', `${faultVolume}:/app/data`, imageName], { env: process.env, timeout: 120000 })
      const lockHealth = await waitHealthy(`${project}-lockcheck`, `http://127.0.0.1:${lockServicePort}`, 120000)
      assert.equal(lockHealth.health, 'healthy')
      run('docker', ['rm', '-f', `${project}-lockcheck`], { env: process.env, timeout: 30000 })

      // 陈旧锁（进程已退出）必须允许安全重试，不得留下阻止重试的假成功状态
      resetVolume()
      const staleLockCode = "require('fs').writeFileSync('/app/data/.familyvault-migration.lock',JSON.stringify({pid:999999,createdAt:'2020-01-01T00:00:00.000Z'}),{mode:0o600});console.log('STALE_LOCK_READY')"
      const staleRes = run('docker', ['run', '--rm', '--user', 'root', ...helperEnv, '-v', `${faultVolume}:/app/data`, imageName, 'node', '-e', staleLockCode], { env: process.env, timeout: 60000 })
      assert.match(staleRes.out, /STALE_LOCK_READY/)
      const staleMigration = migrateOnce('/backup')
      assert.equal(staleMigration.status, 0, `陈旧锁安全重试失败：${staleMigration.out.slice(-2000)}`)
      assert.equal(staleMigration.json.lock.staleLockRecovered, true)
      assert.equal(staleMigration.json.status, 'migration-success')
      assert.equal(staleMigration.json.lock.status, 'removed')

      // 动态汇总：全部由上面断言消费过的真实观测值（faultResults / lockFault / cleanMigration / unsafeObserved）计算
      const faultObserved = (name) => faultResults[name] || null
      const faultOk = (list, predicate) => list.length > 0 && list.every(name => faultObserved(name) !== null && predicate(faultObserved(name), name))
      const backupFaultOk = (f) => f.status === 'migration-failed-rollback-not-needed' && f.durableBackup === false && f.durableMarker === false
      const rollbackSuccessFaultOk = (f) => f.status === 'migration-failed-rollback-success' && f.durableBackup === true && f.durableMarker === false && f.rollback === 'rollback-complete'
      const cleanupFailedFaultOk = (f) => f.status === 'migration-failed-cleanup-failed' && f.rollback === 'cleanup-failed' && f.durableBackup === true && f.durableMarker === false
      const rollbackIncompleteFaultOk = (f) => f.status === 'migration-failed-rollback-incomplete' && f.rollback === 'rollback-incomplete'
      const lockCleanupFailed = lockFault.status !== 0 && lockFault.json?.status === 'migration-success-cleanup-failed' && lockFault.json?.lock?.status === 'cleanup-failed'
      const faultGroupOk = {
        backupPersistence: faultOk(backupPersistenceFaults, backupFaultOk),
        markerPersistence: faultOk(markerPersistenceFaults, rollbackSuccessFaultOk),
        ownershipPersistence: faultOk(ownershipPersistenceFaults, rollbackSuccessFaultOk),
        markerCleanup: faultOk(Object.keys(markerCleanupFaults), (f) => cleanupFailedFaultOk(f) && f.marker === 'cleanup-failed'),
        rollbackDurability: faultOk(rollbackDurabilityFaults, rollbackIncompleteFaultOk),
        other: faultOk(Object.keys(otherFaults), (f, name) => f.status === otherFaults[name]),
        lockUnlink: lockCleanupFailed && Boolean(lockFaultInspect.markerExists) && Boolean(lockFaultInspect.lockExists)
      }
      const faultCount = faults.length + 1
      facts.faultInjection = {
        total: faultCount,
        verified: faultGroupOk.backupPersistence && faultGroupOk.markerPersistence && faultGroupOk.ownershipPersistence && faultGroupOk.markerCleanup &&
          faultGroupOk.rollbackDurability && faultGroupOk.other && faultGroupOk.lockUnlink && Object.keys(faultResults).length === faults.length,
        groups: {
          backupPersistence: backupPersistenceFaults.length,
          markerPersistence: markerPersistenceFaults.length,
          ownershipPersistence: ownershipPersistenceFaults.length,
          markerCleanup: Object.keys(markerCleanupFaults).length,
          rollbackDurability: rollbackDurabilityFaults.length,
          other: Object.keys(otherFaults).length,
          lockUnlink: 1
        },
        backupFileFsync: backupFaultOk(faultObserved('backup-file-fsync') || {}),
        backupFileClose: backupFaultOk(faultObserved('backup-file-close') || {}),
        backupDirFsync: backupFaultOk(faultObserved('backup-dir-fsync') || {}),
        manifestWrite: backupFaultOk(faultObserved('manifest-write') || {}),
        manifestFsync: backupFaultOk(faultObserved('manifest-fsync') || {}),
        manifestClose: backupFaultOk(faultObserved('manifest-close') || {}),
        backupVerifiedWrite: backupFaultOk(faultObserved('backup-verified-write') || {}),
        backupVerifiedFsync: backupFaultOk(faultObserved('backup-verified-fsync') || {}),
        backupVerifiedClose: backupFaultOk(faultObserved('backup-verified-close') || {}),
        markerCreate: rollbackSuccessFaultOk(faultObserved('marker-create') || {}),
        markerWrite: rollbackSuccessFaultOk(faultObserved('marker-write') || {}),
        markerFsync: rollbackSuccessFaultOk(faultObserved('marker-fsync') || {}),
        markerClose: rollbackSuccessFaultOk(faultObserved('marker-close') || {}),
        markerChown: rollbackSuccessFaultOk(faultObserved('marker-chown') || {}),
        markerChmod: rollbackSuccessFaultOk(faultObserved('marker-chmod') || {}),
        markerParentFsync: rollbackSuccessFaultOk(faultObserved('marker-parent-fsync') || {}),
        lockUnlink: lockCleanupFailed,
        ownershipMidway: (faultObserved('ownership-midway') || {}).status === 'migration-failed-rollback-success',
        rollbackFailureIncomplete: rollbackIncompleteFaultOk(faultObserved('rollback-failure') || {}),
        interruptAfterBackup: (faultObserved('interrupt-after-backup') || {}).status === 'migration-failed-rollback-not-needed',
        interruptBeforeMarkerCommit: (faultObserved('interrupt-before-marker-commit') || {}).status === 'migration-failed-rollback-success',
        interruptAfterOwnership: (faultObserved('interrupt-after-ownership') || {}).status === 'migration-failed-rollback-success',
        markerUnlink: cleanupFailedFaultOk(faultObserved('marker-unlink') || {}),
        markerUnlinkParentFsync: cleanupFailedFaultOk(faultObserved('marker-unlink-parent-fsync') || {}),
        interruptDuringMarkerUnlink: cleanupFailedFaultOk(faultObserved('interrupt-during-marker-unlink') || {}),
        ownershipFileChownFsync: rollbackSuccessFaultOk(faultObserved('ownership-file-chown-fsync') || {}),
        ownershipFileChmodFsync: rollbackSuccessFaultOk(faultObserved('ownership-file-chmod-fsync') || {}),
        ownershipFileClose: rollbackSuccessFaultOk(faultObserved('ownership-file-close') || {}),
        ownershipDirFsync: rollbackSuccessFaultOk(faultObserved('ownership-dir-fsync') || {}),
        ownershipDirClose: rollbackSuccessFaultOk(faultObserved('ownership-dir-close') || {}),
        rollbackFileFsync: rollbackIncompleteFaultOk(faultObserved('rollback-file-fsync') || {}),
        rollbackFileClose: rollbackIncompleteFaultOk(faultObserved('rollback-file-close') || {}),
        rollbackDirFsync: rollbackIncompleteFaultOk(faultObserved('rollback-dir-fsync') || {}),
        rollbackDirClose: rollbackIncompleteFaultOk(faultObserved('rollback-dir-close') || {}),
        interruptDuringRollback: rollbackIncompleteFaultOk(faultObserved('interrupt-during-rollback') || {})
      }
      const cleanVerified = cleanMigration.json?.verified || {}
      facts.strictPersistence = {
        backupFsyncAndCloseChecked: cleanVerified.durableBackup === true && backupFaultOk(faultObserved('backup-file-fsync') || {}) && backupFaultOk(faultObserved('backup-file-close') || {}) && backupFaultOk(faultObserved('backup-dir-fsync') || {}),
        directoryFsync: backupFaultOk(faultObserved('backup-dir-fsync') || {}) && rollbackSuccessFaultOk(faultObserved('marker-parent-fsync') || {}) && cleanupFailedFaultOk(faultObserved('marker-unlink-parent-fsync') || {}),
        durableManifestAndVerification: cleanVerified.durableBackup === true && cleanVerified.durableMarker === true && cleanInspect.markerExists === true && cleanInspect.backupVerified >= 1 && cleanInspect.dbHash === baseDbHash,
        durableMarkerWithParentFsync: cleanInspect.markerExists === true && rollbackSuccessFaultOk(faultObserved('marker-parent-fsync') || {}) && rollbackSuccessFaultOk(faultObserved('marker-chown') || {}) && rollbackSuccessFaultOk(faultObserved('marker-chmod') || {}),
        ownershipMetadataFsync: rollbackSuccessFaultOk(faultObserved('ownership-file-chown-fsync') || {}) && rollbackSuccessFaultOk(faultObserved('ownership-file-chmod-fsync') || {}) && rollbackSuccessFaultOk(faultObserved('ownership-file-close') || {}) && rollbackSuccessFaultOk(faultObserved('ownership-dir-fsync') || {}) && rollbackSuccessFaultOk(faultObserved('ownership-dir-close') || {}),
        rollbackFsync: rollbackIncompleteFaultOk(faultObserved('rollback-file-fsync') || {}) && rollbackIncompleteFaultOk(faultObserved('rollback-file-close') || {}) && rollbackIncompleteFaultOk(faultObserved('rollback-dir-fsync') || {}) && rollbackIncompleteFaultOk(faultObserved('rollback-dir-close') || {}),
        markerUnlinkParentFsync: cleanupFailedFaultOk(faultObserved('marker-unlink-parent-fsync') || {}) && rollbackSuccessFaultOk(faultObserved('marker-parent-fsync') || {}),
        cleanupFailureStateDistinction: cleanupFailedFaultOk(faultObserved('marker-unlink') || {}) && rollbackIncompleteFaultOk(faultObserved('rollback-failure') || {}) && lockCleanupFailed &&
          faultObserved('marker-unlink').status !== faultObserved('rollback-failure').status
      }
      facts.backupRealPathSafety = {
        symlink: Boolean(unsafeObserved['/backup/escape-link']?.rejectedBeforeMutation),
        ancestorSymlink: Boolean(unsafeObserved['/backup/ancestor-link/nested']?.rejectedBeforeMutation),
        nesting: Boolean(unsafeObserved['/app/data/uploads']?.rejectedBeforeMutation),
        unsafeMode: Boolean(unsafeObserved['/backup/unsafe']?.rejectedBeforeMutation),
        independentMounts: cleanMigration.status === 0 && cleanVerified.realPaths === true && /^independent:[0-9]+!==[0-9]+$/.test(String(cleanVerified.mountCheck || '')) && cleanInspect.badOwners === 0 && cleanInspect.badModes === 0
      }

      return `真实路径拒绝 ${unsafeCases.length} 项；正常迁移 mountCheck=${cleanMigration.json.verified.mountCheck} 且 durableBackup/durableMarker=true；故障注入 ${faults.length} 项（备份持久化 ${backupPersistenceFaults.length} 项失败均不修改原始数据、标记持久化 ${markerPersistenceFaults.length} 项失败均清理标记并回滚、权限元数据持久化 ${ownershipPersistenceFaults.length} 项失败均回滚、标记清理/中断 ${Object.keys(markerCleanupFaults).length} 项均报告 cleanup-failed 且不误判成功、回滚持久化/中断 ${rollbackDurabilityFaults.length} 项均报告 rollback-incomplete 并保留备份与恢复步骤）；锁删除失败=cleanup-failed、重复迁移拒绝且不误删既有成功标记、残留 root 锁触发 FAMILYVAULT_DATA_PERMISSION 拒绝启动，人工清理后可正常启动；陈旧锁安全重试成功`
    })

    await step('8. 重建容器（down 保留命名卷 → up）并验证数据库/媒体持久化', async () => {
      const oldId = containerId
      const down = run('docker', composeArgs(['down'], project, emptyEnv), { env: fullEnv, timeout: 60000 })
      assert.equal(down.status, 0)
      const names = run('docker', ['ps', '-a', '--format', '{{.Names}}'], { env: process.env }).out.split(/\r?\n/).map(s => s.trim())
      assert.equal(names.includes(container), false, 'down 后旧容器应已删除')
      const volumeName = `${project}_familyvault-data`
      const vol = run('docker', ['volume', 'inspect', volumeName], { env: process.env, allowFail: true, timeout: 20000 })
      assert.equal(vol.status, 0, 'down 后命名卷必须保留')
      run('docker', composeArgs(['up', '-d', '--no-build'], project, emptyEnv), { env: fullEnv, timeout: 120000 })
      const health = await waitHealthy(container, base, 120000)
      const newId = run('docker', ['inspect', '--format', '{{.Id}}', container], { env: process.env }).out.trim()
      assert.notEqual(newId, oldId, '应重建出新的容器实例')
      assert.equal(health.health, 'healthy')
      containerId = newId
      const mounts = dockerJson(['inspect', '--format', '{{json .Mounts}}', container], process.env)
      const dataMount = mounts.find(m => m.Destination === '/app/data')
      assert.ok(dataMount && dataMount.Name === volumeName)
      return `container ${oldId.slice(0, 12)} → ${newId.slice(0, 12)}，命名卷 ${volumeName} 保留并重新挂载，health=healthy`
    })

    await step('9. 重启后登录/家庭数据/媒体文件与完整性全部保留', async () => {
      assert.ok(member && media)
      const login = await request(base, 'POST', '/api/auth/login', {
        body: { username: member.username, password: member.password }
      })
      assert.equal(login.status, 200, `重启后登录失败：${login.status} ${login.text}`)
      const token = login.json?.token
      assert.ok(token)
      member.token = token
      const family = await request(base, 'GET', '/api/family', { token })
      assert.equal(family.status, 200)
      assert.equal(Number(family.json?.data?.id), member.familyId)
      const get = await request(base, 'GET', '/api/data/docker_smoke_data', { token })
      assert.equal(get.status, 200)
      assert.ok(JSON.stringify(get.json?.data).includes(marker), '重启后家庭数据丢失')
      const integrity = await request(base, 'GET', '/api/upload/integrity', { token })
      assert.equal(integrity.status, 200)
      assert.equal(integrity.json?.data?.summary?.integrityFailed, 0)
      assert.ok(Number(integrity.json?.data?.summary?.ok) >= 1)
      const signed = await request(base, 'GET', `/api/upload/sign?names=${encodeURIComponent(media.filename)}`, { token })
      assert.equal(signed.status, 200, `重启后重新签名失败：${signed.status} ${signed.text}`)
      const freshUrl = signed.json?.urls?.[media.filename]
      assert.ok(freshUrl, '重启后未返回签名 URL')
      const dl = await request(base, 'GET', freshUrl, { raw: true })
      assert.equal(dl.status, 200)
      assert.equal(String(dl.headers.get('x-media-sha256') || ''), PNG_SHA256)
      assert.deepEqual(dl.buffer, PNG)
      const lines = containerFileHashes(container, media.uploadPath, media.archivePath)
      assert.equal(lines.length, 2)
      for (const line of lines) assert.equal(line, PNG_SHA256)
      const dbCheck = run('docker', ['exec', container, 'node', '-e', "process.exit(require('fs').statSync('/app/data/database.sqlite').size > 0 ? 0 : 1)"], { env: process.env, timeout: 30000 })
      assert.equal(dbCheck.status, 0)
      const uploadOnlyHashes = containerFileHashes(container, media.uploadPath)
      const archiveOnlyHashes = containerFileHashes(container, media.archivePath)
      facts.persistence = {
        database: dbCheck.status === 0 && get.status === 200 && JSON.stringify(get.json?.data).includes(marker),
        uploads: dl.status === 200 && dl.buffer.equals(PNG) && uploadOnlyHashes.length === 1 && uploadOnlyHashes[0] === PNG_SHA256,
        mediaArchive: archiveOnlyHashes.length === 1 && archiveOnlyHashes[0] === PNG_SHA256
      }
      return `登录/家庭(${member.familyId})/数据 marker/媒体下载/integrity/uploads+media-archive 哈希全部一致`
    })

    await step('10. 密钥泄漏检查（容器日志、验收状态文件）', async () => {
      const logs = run('docker', ['logs', container], { env: process.env, timeout: 30000 })
      const rawLogs = `${logs.raw || ''}`
      let logsLeakDetected = rawLogs.includes(jwtSecret) || rawLogs.includes(mediaSecret)
      for (const [label, secret] of [['JWT_SECRET', jwtSecret], ['MEDIA_SECRET', mediaSecret]]) {
        assert.equal(rawLogs.includes(secret), false, `容器日志泄漏了 ${label}`)
      }
      let stateLeakDetected = false
      if (STATE_FILE && fs.existsSync(STATE_FILE)) {
        const stateRaw = fs.readFileSync(STATE_FILE, 'utf8')
        stateLeakDetected = [jwtSecret, mediaSecret, adminPassword, memberPassword].some(secret => stateRaw.includes(secret))
        for (const secret of [jwtSecret, mediaSecret, adminPassword, memberPassword]) {
          assert.equal(stateRaw.includes(secret), false, '状态文件不得包含任何密钥/密码')
        }
      }
      logsLeakDetected = logsLeakDetected || rawLogs.includes(jwtSecret) || rawLogs.includes(mediaSecret)
      facts.secretLeakCheck = { containerLogs: logsLeakDetected, stateFile: stateLeakDetected }
      return '容器日志不含 JWT_SECRET/MEDIA_SECRET；状态文件仅含 project/container/port 等非敏感信息'
    })

    await step('11. 清理本次唯一 project 的容器、网络、命名卷与临时资源', async () => {
      const result = cleanupDocker(state, emptyEnv)
      cleanupResult = result
      cleaned = true
      removeStateFile()
      return `project=${project} 已清理 containers=${result.removedContainers} networks=${result.removedNetworks} volumes=${result.removedVolumes}，验证无残留`
    })
  } finally {
    if (!cleaned) {
      try {
        const result = cleanupDocker(state, emptyEnv)
        cleanupResult = result
        removeStateFile()
        console.log(`[CLEANUP] 失败后已清理本次 project=${project} 资源：${JSON.stringify(result)}`)
      } catch (error) {
        console.error(`[FAIL] 失败后自动清理未完成（保留状态文件供 CI 兜底清理）：${sanitize(error.message)}`)
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 第三十四/四十六阶段（P3-1）：汇总由 steps 结果与 facts 动态生成；任何未记录的事实或未通过步骤都会使 ok=false 并中止发布该结果
  const allFactsRecorded = Boolean(
    facts.nonRoot && facts.familySwitch && facts.faultInjection && facts.strictPersistence && facts.runtimeHardening &&
    facts.backupRealPathSafety && facts.identityGate && facts.legacyVolumeMigration && facts.secretLeakCheck && jwtHardening && cleanupResult && cleaned
  )
  const stepsAllOk = results.length > 0 && results.every(r => r.ok === true && r.name)
  const summary = {
    ok: stepsAllOk && allFactsRecorded && facts.missingSecretChecks.jwt === true && facts.missingSecretChecks.media === true &&
      facts.faultInjection.verified === true && Object.values(facts.strictPersistence).every(v => v === true) &&
      Object.values(facts.runtimeHardening).every(v => v === true) && Object.values(facts.backupRealPathSafety).every(v => v === true) &&
      Object.values(facts.identityGate).every(v => v === true) && Object.values(facts.legacyVolumeMigration).every(v => v === true) &&
      Object.values(facts.persistence).every(v => v === true) && facts.familySwitch.archiveAndIsolationVerified === true &&
      facts.secretLeakCheck.containerLogs === false && facts.secretLeakCheck.stateFile === false &&
      Boolean(facts.nonRoot.uidGid) && facts.nonRoot.dataDirectoriesOwnedByRuntimeUser === true &&
      jwtHardening.algorithmHS256 === true && jwtHardening.wrongAlgorithmRejected === true && jwtHardening.unsignedRejected === true &&
      cleanupResult && cleanupResult.verifiedNoResidue === true,
    project,
    image: imageName,
    steps: results.map(r => r.name),
    persistence: facts.persistence,
    nonRoot: facts.nonRoot || { uidGid: null, dataDirectoriesOwnedByRuntimeUser: false },
    familySwitch: facts.familySwitch || { archiveAndIsolationVerified: false },
    faultInjection: facts.faultInjection || { total: 0, verified: false, groups: {} },
    strictPersistence: facts.strictPersistence || { verified: false },
    runtimeHardening: facts.runtimeHardening || { verified: false },
    jwtHardening: jwtHardening || { algorithmHS256: false, wrongAlgorithmRejected: false, unsignedRejected: false },
    backupRealPathSafety: facts.backupRealPathSafety || { verified: false },
    identityGate: facts.identityGate || { verified: false },
    legacyVolumeMigration: facts.legacyVolumeMigration || { verified: false },
    missingSecretChecks: facts.missingSecretChecks,
    secretLeakCheck: facts.secretLeakCheck || { containerLogs: true, stateFile: true },
    cleanup: cleanupResult,
    durationMs: Date.now() - startedAt
  }
  assert.equal(summary.ok, true, `DOCKER_ACCEPTANCE_RESULT 动态汇总校验失败（不得输出 ok=true 的声明式结果）：${JSON.stringify({ stepsAllOk, allFactsRecorded })} steps=${JSON.stringify(results.filter(r => !r.ok).map(r => r.name))} summary=${JSON.stringify({ persistence: summary.persistence, nonRoot: summary.nonRoot, familySwitch: summary.familySwitch, faultTotal: summary.faultInjection.total, faultVerified: summary.faultInjection.verified, strictPersistence: summary.strictPersistence, runtimeHardening: summary.runtimeHardening, backupRealPathSafety: summary.backupRealPathSafety, identityGate: summary.identityGate, legacyVolumeMigration: summary.legacyVolumeMigration, missingSecretChecks: summary.missingSecretChecks, secretLeakCheck: summary.secretLeakCheck, jwtHardening: summary.jwtHardening, cleanup: summary.cleanup })}`)
  console.log(`DOCKER_ACCEPTANCE_RESULT=${JSON.stringify(summary)}`)
}

const rawArgs = process.argv.slice(2)
if (rawArgs[0] === '--cleanup-state') {
  cleanupOnly(rawArgs[1] || STATE_FILE).then(
    () => process.exit(process.exitCode || 0),
    error => {
      console.error(`[FAIL] 兜底清理失败：${sanitize(error.message)}`)
      process.exit(1)
    }
  )
} else {
  main().then(
    () => {
      const timer = setTimeout(() => process.exit(0), 50)
      timer.unref()
    },
    error => {
      console.error(`[FAIL] ${sanitize(error && error.stack ? error.stack : String(error))}`)
      process.exitCode = 1
      const timer = setTimeout(() => process.exit(1), 50)
      timer.unref()
    }
  )
}
