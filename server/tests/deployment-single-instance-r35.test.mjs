// 第三十五阶段：SQLite/sql.js 单实例部署边界配置检查与运维约束核对
//
// 说明：部署编排（docker-compose.yml、Dockerfile）与运行手册属于「配置事实」，
// 用静态读取核对单实例、单写者、禁止副本/共享卷与健康检查接线；
// 健康检查对持久化失败/只读降级的真实 HTTP 行为由 persistence-health-r35.test.mjs 验证。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')

function composeServiceBlock(compose) {
  const lines = compose.split(/\r?\n/)
  const start = lines.findIndex(line => /^services:\s*$/.test(line))
  assert.ok(start >= 0, 'docker-compose.yml 必须包含 services')
  const services = []
  let current = null
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\S/.test(line) && !/^\s*#/.test(line)) break // 到达 volumes: 等顶层段
    const m = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/)
    if (m) {
      current = { name: m[1], lines: [] }
      services.push(current)
      continue
    }
    if (current) current.lines.push(line)
  }
  return services
}

test('docker-compose 只定义单个应用服务、单写者，无多副本/横向扩展配置，数据卷为单命名卷', () => {
  const compose = read('docker-compose.yml')
  const composeActive = compose.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join('\n')
  const services = composeServiceBlock(composeActive)
  assert.equal(services.length, 1, `只允许单个应用服务，实际：${services.map(s => s.name).join(',')}`)
  assert.equal(services[0].name, 'familyvault')
  const body = services[0].lines.join('\n')

  assert.doesNotMatch(composeActive, /^\s*deploy:\s*$/m, '不得使用 deploy 编排多副本')
  assert.doesNotMatch(composeActive, /\breplicas\s*:/i, '不得声明 replicas')
  assert.doesNotMatch(composeActive, /--scale\b|scale:/i, '不得配置 --scale 横向扩展')
  assert.match(body, /container_name:\s*\$\{CONTAINER_NAME:-familyvault\}/, '固定单容器名，避免同一卷并行多容器')
  assert.match(body, /-\s*familyvault-data:\/app\/data\b/, '唯一数据卷挂载到 /app/data')
  assert.equal((body.match(/:\/app\/data\b/g) || []).length, 1, '数据卷只挂载一次')
  assert.match(body, /user:\s*"10001:10001"/, '非 root 固定 UID/GID')
  assert.match(body, /restart:\s*unless-stopped/)

  const volumes = compose.slice(compose.indexOf('\nvolumes:'))
  assert.match(volumes, /^\s{2}familyvault-data:\s*$/m, '必须声明 familyvault-data 命名卷')
  assert.equal(volumes.includes('external: true'), false, '不得引用外部共享卷（易被多容器/多主机同时挂载）')
  assert.doesNotMatch(volumes, /driver:\s*(nfs|local-persist)|nfs|smb|cifs/i, '不得使用网络共享卷驱动')

  // 健康检查必须命中能反映持久化状态的 /api/health
  assert.match(body, /healthcheck:[\s\S]*?\/api\/health/, 'compose 健康检查必须访问 /api/health')
})

test('Dockerfile 为单容器单进程运行时，健康检查命中 /api/health，数据目录为 /app/data 卷', () => {
  const dockerfile = read('Dockerfile')
  const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map(m => m[1])
  assert.ok(froms.length >= 2, '多阶段构建：build + runtime')
  const runtime = dockerfile.split(/^FROM\s+/m).pop()
  assert.match(runtime, /USER familyvault/, '运行阶段必须为非 root 用户')
  assert.match(runtime, /VOLUME\s+\["\/app\/data"\]/)
  assert.match(runtime, /HEALTHCHECK[\s\S]*?\/api\/health/)
  assert.match(runtime, /ENTRYPOINT\s+\["\.\/scripts\/docker-entrypoint\.sh"\]/)
  assert.match(runtime, /CMD\s+\["node",\s*"server\/src\/app\.js"\]/)
  assert.equal((runtime.match(/^CMD\s/gm) || []).length, 1, '运行时只允许一个前台进程 CMD（不引入多进程/集群管理器）')
  assert.doesNotMatch(runtime, /pm2|cluster|gunicorn|supervisord/i, '不得在容器内启动多进程写者')
})

test('运行手册明确单实例/单写者限制、禁止副本与共享卷、健康检查语义与验收要求', () => {
  const runbook = read('docs/RELEASE_OPERATIONS_RUNBOOK.md')
  assert.match(runbook, /仅单实例（单进程 \/ 单容器）/, '必须声明仅支持单实例')
  assert.match(runbook, /禁止 `docker compose up --scale familyvault=N`/, '必须禁止 compose 横向扩展')
  assert.match(runbook, /Kubernetes `replicas > 1`/, '必须禁止 Kubernetes 多副本')
  assert.match(runbook, /多主机共享同一数据卷/, '必须禁止多主机共享数据卷')
  assert.match(runbook, /第四十六阶段.*数据目录独占锁|数据目录独占锁/, '必须记录第四十六阶段应用层单实例互斥锁')
  assert.match(runbook, /\.familyvault-instance\.lock/, '必须记录单实例锁路径')
  assert.match(runbook, /INSTANCE_LOCK_HELD/, '必须记录锁冲突拒绝启动错误码')
  assert.match(runbook, /仍不支持多写者|仅支持单实例单写者/, '不得宣称支持多写者/多实例')
  assert.match(runbook, /单实例、共享卷与并发写入的部署要求/, '保留第三十三阶段单实例部署要求')
  assert.match(runbook, /### 27\./, '第三十五阶段运行手册章节存在')
  assert.match(runbook, /\/api\/health[\s\S]*?(503|degraded)/, '运行手册必须记录 /api/health 在持久化异常时返回 503/degraded')
  assert.match(runbook, /2 MiB/, '运行手册必须记录家庭数据值 2 MiB 上限')
  assert.match(runbook, /4 MiB/, '运行手册必须记录 JSON 请求体 4 MiB 上限')
})

test('应用启动日志与健康检查接线：单实例提示与 /api/health 返回持久化健康字段', () => {
  const app = read('server/src/app.js')
  assert.match(app, /部署模式：单实例（SQLite\/sql\.js 单写者）/, '启动日志必须提示单实例部署模式')
  assert.match(app, /app\.get\('\/api\/health'/, '应用必须定义 /api/health')
  assert.match(app, /getPersistenceState\(\)/, '健康检查必须读取真实持久化状态')
  assert.match(app, /ps\.degraded !== true/, '只读降级必须使健康检查失败')
  assert.match(app, /res\.status\(healthy \? 200 : 503\)/, '异常时必须返回 503 供 Docker HEALTHCHECK 识别')
  assert.match(app, /MAX_JSON_BODY_BYTES/, 'JSON 请求体上限必须来自统一常量')
})

test('第四十六阶段：单实例互斥锁接线（初始化前加锁、写前复核、正常关闭后释放、SIGTERM 优雅关闭）', () => {
  const db = read('server/src/models/database.js')
  assert.match(db, /acquireInstanceLock/, '数据库层必须引入单实例锁获取')
  assert.match(db, /verifyInstanceLockHeld/, '写盘前必须复核锁归属')
  assert.match(db, /releaseInstanceLock/, '关闭数据库后必须释放锁')
  assert.match(db, /acquireDatabaseInstanceLock\(\)/, '必须定义统一的加锁入口')
  assert.match(db, /preflightInstanceLockEnvironment/, '初始化前必须预检锁环境/共享文件系统')
  assert.match(db, /managedByDatabase = true/, '锁必须由数据库托管（禁止退出钩子自动释放）')
  assert.match(db, /assertInstanceLockHeldForWrite\(\)/, 'saveDatabase 必须在写盘前断言锁仍归本进程')
  assert.match(db, /degradedReason = 'instance-lock-lost'/, '锁丢失必须标记只读降级原因')

  // getDatabase() 内：必须先 await acquireDatabaseInstanceLock() 再打开数据库文件
  const idxAcquire = db.indexOf('await acquireDatabaseInstanceLock()')
  const idxOpen = db.indexOf('const opened = openDatabaseForPath')
  assert.ok(idxAcquire >= 0 && idxOpen > idxAcquire, '必须在打开数据库文件前获得独占锁')
  // closeDatabase()：落盘并 db.close() 之后才 releaseInstanceLock()
  const closeStart = db.indexOf('export function closeDatabase()')
  assert.ok(closeStart > 0, '必须导出 closeDatabase')
  const closeEnd = db.indexOf('export function autoSave()', closeStart)
  const closeBody = db.slice(closeStart, closeEnd > 0 ? closeEnd : undefined)
  const idxSave = closeBody.indexOf('saveDatabase()')
  const idxDbClose = closeBody.indexOf('db.close()')
  const idxRelease = closeBody.indexOf('releaseInstanceLock(')
  assert.ok(idxSave >= 0 && idxDbClose > idxSave && idxRelease > idxDbClose, 'closDatabase 必须先落盘、再关闭数据库、最后释放锁')
  assert.match(closeBody, /数据库未正常关闭，拒绝释放实例锁/)
  assert.match(closeBody, /lock_release_failed/, '锁释放失败必须明确记录报告')

  const app = read('server/src/app.js')
  assert.match(app, /installGracefulShutdownHandlers/, '主进程必须注册优雅关闭处理器')
  assert.match(app, /process\.on\('SIGTERM'/, '必须处理 SIGTERM（Docker/staging/systemd 停止信号）')
  assert.match(app, /process\.on\('SIGINT'/, '必须处理 SIGINT')
  assert.match(app, /closeDatabase\(\)/, '优雅关闭必须调用 closeDatabase 释放锁')
  assert.match(app, /preflightSingleInstanceEnvironment\(\)/, '启动时必须执行单实例互斥预检')

  const gate = read('server/src/utils/runtimeDataGate.js')
  assert.match(gate, /preflightInstanceLockEnvironment/, 'runtimeDataGate 必须提供单实例互斥预检接线')

  const compose = read('docker-compose.yml')
  assert.match(compose, /stop_grace_period:\s*10s/, 'compose 必须给优雅关闭留出时间（先 SIGTERM 后 SIGKILL）')

  const lock = read('server/src/utils/singleInstanceLock.js')
  assert.match(lock, /LOCK_UNSUPPORTED_FILESYSTEM/, '共享/网络文件系统必须明确拒绝')
  assert.match(lock, /LOCK_HELD_OTHER_HOST/, '跨主机/跨容器共享卷必须明确拒绝')
  assert.match(lock, /LOCK_HELD_UNVERIFIED/, '无法核实属主身份时必须 fail-closed')
})
