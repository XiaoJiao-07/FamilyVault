#!/usr/bin/env node
/**
 * V0.1 内部体验环境隔离启动（M07，跨平台：Windows/macOS/Linux 均用 node 运行）。
 * 只在本机隔离目录起后端 + 开关开启的前端 dev 服务；不接触生产、不部署。
 *
 * 用法：node scripts/v01-experience.mjs [--api-port 3100] [--web-port 5274] [--data-dir <path>]
 * - 数据/媒体/备份全部落在 <data-dir>（默认仓库根 .v01-experience/，已被 .gitignore 忽略与否
 *   都不得提交；脚本拒绝指向仓库 data/ 生产默认目录）；
 * - JWT_SECRET/MEDIA_SECRET 未提供时生成进程内随机强密钥（不落盘、不打印）；
 * - 前端以 VITE_YINGQIN_UI=1 启动，登录后 '/' 即新首页+统一框架，无需手动输相册路由；
 * - Ctrl+C 同时停止前后端。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function parseArgs(argv = []) {
  const out = { apiPort: 3100, webPort: 5274, dataDir: path.join(ROOT, '.v01-experience') }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--api-port') out.apiPort = Number(argv[++i])
    else if (argv[i] === '--web-port') out.webPort = Number(argv[++i])
    else if (argv[i] === '--data-dir') out.dataDir = path.resolve(argv[++i])
    else throw new Error(`未知参数: ${argv[i]}`)
  }
  for (const [k, v] of [['apiPort', out.apiPort], ['webPort', out.webPort]]) {
    if (!Number.isInteger(v) || v < 1024 || v > 65535) throw new Error(`${k} 须为 1024-65535 的端口`)
  }
  if (out.apiPort === out.webPort) throw new Error('前后端端口不能相同')
  return out
}

/** 隔离守卫：拒绝生产默认 data/ 目录及其子目录，防止误碰生产数据 */
export function assertIsolatedDataDir(dataDir, root = ROOT) {
  const prod = path.join(root, 'data')
  const rel = path.relative(prod, path.resolve(dataDir))
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error(`拒绝使用生产默认数据目录: ${dataDir}（请用 .v01-experience 等隔离目录）`)
  }
  return path.resolve(dataDir)
}

export function buildEnv({ apiPort, dataDir }, base = process.env) {
  const secret = (v) => (v && String(v).length >= 32 ? String(v) : randomBytes(48).toString('hex'))
  return {
    server: {
      ...base,
      NODE_ENV: 'development',
      PORT: String(apiPort),
      DATABASE_PATH: path.join(dataDir, 'database.sqlite'),
      UPLOAD_DIR: path.join(dataDir, 'uploads'),
      MEDIA_BACKUP_DIR: path.join(dataDir, 'media-archive'),
      JWT_SECRET: secret(base.JWT_SECRET),
      MEDIA_SECRET: secret(base.MEDIA_SECRET)
    },
    client: {
      ...base,
      VITE_YINGQIN_UI: '1',
      VITE_API_TARGET: `http://127.0.0.1:${apiPort}`
    }
  }
}

function main() {
  const major = Number(process.versions.node.split('.')[0])
  if (major < 24) { console.error(`需要 Node >=24（当前 ${process.versions.node}），Windows 请从 nodejs.org 安装 Node 24 LTS 后重开终端`); process.exit(1) }
  const opts = parseArgs(process.argv.slice(2))
  opts.dataDir = assertIsolatedDataDir(opts.dataDir)
  fs.mkdirSync(path.join(opts.dataDir, 'uploads'), { recursive: true })
  fs.mkdirSync(path.join(opts.dataDir, 'media-archive'), { recursive: true })
  const env = buildEnv(opts)
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
  const clientVite = fs.existsSync(viteBin)
    ? viteBin
    : path.join(ROOT, 'client', 'node_modules', 'vite', 'bin', 'vite.js')
  if (!fs.existsSync(clientVite)) {
    console.error('未找到 vite，请先在仓库根执行 npm ci')
    process.exit(1)
  }
  const procs = [
    spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'app.js')],
      { cwd: ROOT, env: env.server, stdio: 'inherit' }),
    spawn(process.execPath, [clientVite, '--host', '127.0.0.1', '--port', String(opts.webPort), '--strictPort'],
      { cwd: path.join(ROOT, 'client'), env: env.client, stdio: 'inherit' })
  ]
  console.log(`[v01] 隔离数据目录: ${opts.dataDir}`)
  console.log(`[v01] 后端 http://127.0.0.1:${opts.apiPort}  前端(新界面开关开) http://127.0.0.1:${opts.webPort}/`)
  console.log('[v01] 登录后首页即新界面；Ctrl+C 停止。切勿把此环境当生产或导入生产数据。')
  let stopping = false
  const stop = (code = 0) => {
    if (stopping) return; stopping = true
    for (const p of procs) { try { p.kill() } catch { /* 已退出 */ } }
    process.exit(code)
  }
  process.on('SIGINT', () => stop(0))
  process.on('SIGTERM', () => stop(0))
  for (const p of procs) p.on('exit', (code) => { if (!stopping) stop(code || 1) })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
