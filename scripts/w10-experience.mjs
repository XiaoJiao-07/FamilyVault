#!/usr/bin/env node
/**
 * W10 映亲 V0.1 本地产品体验环境管理器（Windows 一键启动底层，跨平台可用）。
 *
 * 特性：
 * - 单端口生产构建运行（server/src/app.js 直接托管 client/dist 与 /api），稳定无 HMR/WebSocket 依赖；
 * - 显式以 VITE_YINGQIN_UI=1 + VITE_YINGQIN_UI_ACCEPTANCE=1 构建，启用新版 AppShell + Muse 首页/相册；
 * - 独立持久目录 .w10-experience/（已加入 .gitignore）：SQLite 数据库、上传媒体、媒体备份、
 *   持久 JWT/MEDIA 密钥与本地登录提示文件全部在此，重启服务不丢数据、密钥不变、凭证绝不入库；
 * - 首次启动自动灌入 Muse 官方演示种子（p01..p12 真实照片、虚构家庭「陈家」6 名成员、5 个相册、胶囊）；
 *   仅首次执行（seeded.json 标记），后续启动绝不重复覆盖用户在体验中产生的数据；
 * - 默认端口 3290，避开现有 3100/3101/5274/5280 预览与原稿服务；不触碰任何其他目录数据库。
 *
 * 用法：
 *   node scripts/w10-experience.mjs start [--port 3290] [--build] [--no-open]
 *   node scripts/w10-experience.mjs stop
 *   node scripts/w10-experience.mjs status
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATE_DIR = path.join(ROOT, '.w10-experience')
const CONFIG_FILE = path.join(STATE_DIR, 'config.json')
const PID_FILE = path.join(STATE_DIR, 'server.pid')
const SEEDED_FILE = path.join(STATE_DIR, 'seeded.json')
const BUILD_MARK = path.join(STATE_DIR, 'build-flags.json')
const LOG_FILE = path.join(STATE_DIR, 'server.log')
const INFO_FILE = path.join(STATE_DIR, 'START-INFO.txt')
const EXPECTED_FLAGS = 'VITE_YINGQIN_UI=1,VITE_YINGQIN_UI_ACCEPTANCE=1'
const DEFAULT_PORT = 3290
const INVITE_CODE = 'KINVELIN-R50-DEMO'

function parseArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'start'
  const rest = cmd === (argv[0] || '') ? argv.slice(1) : argv
  const out = { cmd, port: DEFAULT_PORT, build: false, open: true }
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--port') out.port = Number(rest[++i])
    else if (rest[i] === '--build') out.build = true
    else if (rest[i] === '--no-open') out.open = false
    else throw new Error(`未知参数: ${rest[i]}`)
  }
  if (!Number.isInteger(out.port) || out.port < 1024 || out.port > 65535) throw new Error(`非法端口: ${out.port}`)
  return out
}

async function healthOk(port) {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 2000)
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: ctrl.signal })
    clearTimeout(t)
    return res.status === 200
  } catch {
    return false
  }
}

function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

function readPid() {
  try { return Number(fs.readFileSync(PID_FILE, 'utf-8').trim()) } catch { return null }
}

function loadOrCreateConfig(port) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  if (fs.existsSync(CONFIG_FILE)) {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'))
    if (cfg.port !== port) throw new Error(`已有配置端口 ${cfg.port}，与指定 ${port} 不一致`)
    return cfg
  }
  const cfg = {
    port,
    jwtSecret: randomBytes(48).toString('hex'),
    mediaSecret: randomBytes(48).toString('hex'),
    adminUsername: 'w10admin',
    adminPassword: randomBytes(18).toString('hex'),
    invitationCode: INVITE_CODE,
    createdAt: new Date().toISOString()
  }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf-8')
  return cfg
}

function ensureBuild(force) {
  const distIndex = path.join(ROOT, 'client', 'dist', 'index.html')
  let mark = null
  try { mark = JSON.parse(fs.readFileSync(BUILD_MARK, 'utf-8')) } catch { /* 无标记 */ }
  if (!force && fs.existsSync(distIndex) && mark?.flags === EXPECTED_FLAGS) {
    console.log('[w10] 前端产物已就绪且新版开关已启用，跳过重新构建')
    return
  }
  console.log('[w10] 构建新版体验前端（VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1）…')
  const r = spawnSync('npm', ['run', 'build'], {
    cwd: ROOT,
    env: { ...process.env, VITE_YINGQIN_UI: '1', VITE_YINGQIN_UI_ACCEPTANCE: '1' },
    stdio: 'inherit',
    shell: process.platform === 'win32'
  })
  if (r.status !== 0) throw new Error(`前端构建失败，退出码 ${r.status}`)
  fs.writeFileSync(BUILD_MARK, JSON.stringify({ flags: EXPECTED_FLAGS, builtAt: new Date().toISOString() }, null, 2))
}

async function start(opts) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  const cfg = loadOrCreateConfig(opts.port)
  const existingPid = readPid()
  if (await healthOk(opts.port)) {
    if (existingPid && pidAlive(existingPid)) {
      console.log(`[w10] 体验服务已在运行：http://127.0.0.1:${opts.port}/ （PID ${existingPid}）`)
      console.log(`[w10] 本地账号与说明见（不入库）：${INFO_FILE}`)
      if (opts.open) openBrowser(`http://127.0.0.1:${opts.port}/`)
      return
    }
    throw new Error(`端口 ${opts.port} 已被其他服务占用，拒绝覆盖；请换用 --port 或先停止原服务`)
  }

  const dataDir = path.join(STATE_DIR, 'data')
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'media-archive'), { recursive: true })
  ensureBuild(opts.build)

  const logFd = fs.openSync(LOG_FILE, 'a')
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(opts.port),
    DATABASE_PATH: path.join(dataDir, 'database.sqlite'),
    UPLOAD_DIR: path.join(dataDir, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(dataDir, 'media-archive'),
    JWT_SECRET: cfg.jwtSecret,
    MEDIA_SECRET: cfg.mediaSecret,
    ADMIN_USERNAME: cfg.adminUsername,
    ADMIN_PASSWORD: cfg.adminPassword,
    INITIAL_INVITATION_CODE: cfg.invitationCode
  }
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'app.js')], {
    cwd: ROOT,
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd]
  })
  fs.closeSync(logFd)
  child.unref()
  fs.writeFileSync(PID_FILE, String(child.pid), 'utf-8')

  let ready = false
  for (let i = 0; i < 90; i += 1) {
    await new Promise((r) => setTimeout(r, 500))
    if (await healthOk(opts.port)) { ready = true; break }
    if (!pidAlive(child.pid)) break
  }
  if (!ready) {
    throw new Error(`服务启动失败或超时，请查看本地日志 ${LOG_FILE}（未提交仓库）`)
  }

  if (!fs.existsSync(SEEDED_FILE)) {
    console.log('[w10] 首次启动：灌入 Muse 演示数据（p01..p12 真实照片 + 虚构家庭「陈家」）…')
    const seed = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'r51-muse-seed.mjs')], {
      cwd: ROOT,
      env: { ...env, R50_API_PORT: String(opts.port) },
      stdio: 'inherit'
    })
    if (seed.status !== 0) throw new Error(`Muse 演示数据灌入失败，退出码 ${seed.status}`)
    fs.writeFileSync(SEEDED_FILE, JSON.stringify({ seededAt: new Date().toISOString(), port: opts.port }, null, 2))
  } else {
    console.log('[w10] 检测到已有体验数据标记，跳过种子灌入，完整保留既有体验数据。')
  }

  const stateFile = path.join(ROOT, 'r51-evidence', 'muse-demo-state.json')
  let loginLines = [
    '主账号（家庭创建者）：chenxiaojue（陈小觉）',
    '其他虚构成员账号：chenxiulan(陈秀兰) / chenguoan(陈国安) / chenjianguo(陈建国) / liumei(刘梅) / chenxiaoyu(陈小雨)'
  ]
  try {
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf-8'))
    loginLines = Object.values(st.accounts).map((a) => `${a.username} / ${a.password}  （${a.displayName}）`)
  } catch { /* 状态文件不在时保守提示 */ }

  const info = [
    '映亲 Yingqin V0.1 本地体验环境（本文件含本地体验凭证，仅保存在本机 .w10-experience/，已 gitignore，不入库）',
    `启动时间：${new Date().toISOString()}`,
    `访问地址：http://127.0.0.1:${opts.port}/   或   http://localhost:${opts.port}/`,
    `数据目录：${dataDir}（SQLite + uploads，停止重启均保留）`,
    '',
    '【体验账号（虚构测试家庭「陈家」）】',
    ...loginLines,
    '',
    '【启停方式】',
    '启动：双击仓库根目录 start-yingqin-v01.cmd（或执行 node scripts/w10-experience.mjs start）',
    '停止：双击仓库根目录 stop-yingqin-v01.cmd（或执行 node scripts/w10-experience.mjs stop）',
    '',
    '【AI 能力说明】',
    '未配置 DOUBAO_API_KEY / QWEN_API_KEY / WHISPER_API_URL 时，AI 采访自动处于「提纲模式」，',
    '页面顶部明确标注「提纲模式：没连接 AI，按问题一问一答记录就好」。',
    '可用能力：录音、原声本机持久化与上传保存、回放、文字/提纲问题记录、历史记录查看；',
    '不提供自动语音转文字与智能追问（服务端转写未配置时返回 unavailable，绝不编造转写文本）。'
  ].join('\r\n')
  fs.writeFileSync(INFO_FILE, info, 'utf-8')

  console.log('')
  console.log(`[w10] 启动成功！访问地址：http://127.0.0.1:${opts.port}/`)
  console.log(`[w10] 体验账号与使用说明（本地文件，不入库）：${INFO_FILE}`)
  if (opts.open) openBrowser(`http://127.0.0.1:${opts.port}/`)
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore' }).unref()
  } catch { /* 自动打开失败不影响手动访问 */ }
}

async function stop(opts) {
  const pid = readPid()
  if (!pid) {
    console.log('[w10] 未找到 PID 文件，无正在由本脚本管理的服务。')
    return
  }
  if (pidAlive(pid)) {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'inherit' })
    if (r.status !== 0) {
      try { process.kill(pid, 'SIGTERM') } catch { /* 已退出 */ }
    }
    await new Promise((r) => setTimeout(r, 1200))
  }
  try { fs.unlinkSync(PID_FILE) } catch { /* ignore */ }
  const stillUp = await healthOk(opts.port)
  console.log(`[w10] 停止完成（进程存活检查=${pidAlive(pid)}，端口健康检查=${stillUp}）。数据已保留在 ${path.join(STATE_DIR, 'data')}。`)
}

async function status(opts) {
  const pid = readPid()
  const ok = await healthOk(opts.port)
  console.log(JSON.stringify({ port: opts.port, pid, pidAlive: pidAlive(pid), healthOk: ok, url: `http://127.0.0.1:${opts.port}/` }, null, 2))
}

const opts = parseArgs(process.argv.slice(2))
if (opts.cmd === 'start') await start(opts)
else if (opts.cmd === 'stop') await stop(opts)
else if (opts.cmd === 'status') await status(opts)
else throw new Error(`未知命令 ${opts.cmd}（可用 start/stop/status）`)
