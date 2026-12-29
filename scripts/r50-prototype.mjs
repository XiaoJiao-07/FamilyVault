#!/usr/bin/env node
/**
 * Kinvelin R50 · 原型一键预览（本地受控开发环境）
 * ---------------------------------------------------------------------------
 * 启动内容：
 *   1. 如尚未初始化演示数据，自动调用 scripts/r50-demo-seed.mjs 在 r50-demo/ 生成演示账号与真实照片；
 *   2. 启动隔离后端（默认 127.0.0.1:3100，独立数据库 r50-demo/data/familyvault-r50.sqlite）；
 *   3. 启动原型 Vite 开发服务器（默认 0.0.0.0:5273，/api 代理到隔离后端）。
 *
 * 仅本地预览：不部署公网、不接入生产数据库、不接入任何 AI 服务。
 * 停止方式：终端按 Ctrl+C（会同时结束后端与前端进程）。
 *
 * 用法：
 *   node scripts/r50-prototype.mjs            # 启动预览（复用已有演示数据）
 *   node scripts/r50-prototype.mjs --reseed   # 备份旧演示环境并重新生成演示数据后启动
 */

import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  REPO_ROOT,
  DEMO_DIR,
  DEMO_STATE_FILE,
  DEMO_API_BASE,
  DEMO_API_PORT,
  DEMO_PATHS,
  seedDemo,
  printDemoSummary,
  startDemoBackend
} from './r50-demo-seed.mjs'

const WEB_PORT = Number(process.env.R50_WEB_PORT || 5273)
const viteBin = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
const viteConfig = path.join(REPO_ROOT, 'client', 'prototype', 'vite.config.js')

function readState() {
  try {
    return JSON.parse(fs.readFileSync(DEMO_STATE_FILE, 'utf8'))
  } catch {
    return null
  }
}

function lanAddresses() {
  const list = []
  try {
    const interfaces = os.networkInterfaces()
    for (const name of Object.keys(interfaces)) {
      for (const info of interfaces[name] || []) {
        if (info.family !== 'IPv4' || info.internal) continue
        list.push(`http://${info.address}:${WEB_PORT}`)
      }
    }
  } catch {
    /* ignore */
  }
  return list
}

function waitForPort(port, { timeoutMs = 40000 } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port })
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() - start > timeoutMs) reject(new Error(`前端服务启动超时（端口 ${port}）`))
        else setTimeout(attempt, 250)
      })
      socket.setTimeout(1000, () => socket.destroy())
    }
    attempt()
  })
}

async function main() {
  const reseed = process.argv.includes('--reseed') || process.argv.includes('--force')

  if (!fs.existsSync(viteBin)) {
    throw new Error('未找到 Vite，请先在仓库根目录执行 npm install')
  }

  let state = readState()
  if (reseed || !state || !fs.existsSync(DEMO_PATHS.database)) {
    state = await seedDemo({ force: reseed })
  }

  console.log('\n启动隔离后端…')
  const backend = await startDemoBackend({ quiet: true })
  console.log(`后端已就绪：${DEMO_API_BASE}`)

  const vite = spawn(process.execPath, [
    viteBin,
    '--config', viteConfig,
    '--host', '0.0.0.0',
    '--port', String(WEB_PORT),
    '--strictPort'
  ], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      R50_API_TARGET: DEMO_API_BASE
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })

  let viteLogs = ''
  const onViteLog = (chunk) => {
    const text = chunk.toString('utf8')
    viteLogs = (viteLogs + text).slice(-4000)
    process.stdout.write(text)
  }
  vite.stdout.on('data', onViteLog)
  vite.stderr.on('data', onViteLog)

  let shuttingDown = false
  const shutdown = async (code = 0) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log('\n正在停止原型预览服务…')
    try { vite.kill() } catch { /* ignore */ }
    await backend.stop()
    console.log('已停止后端与前端进程。演示数据保留在 r50-demo/（如需重建：node scripts/r50-demo-seed.mjs --reseed）。')
    process.exit(code)
  }

  process.on('SIGINT', () => { shutdown(0) })
  process.on('SIGTERM', () => { shutdown(0) })
  vite.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`前端开发服务器已退出（code=${code}）`)
      shutdown(code || 1)
    }
  })

  try {
    await waitForPort(WEB_PORT)
  } catch (error) {
    console.error(error.message)
    console.error(viteLogs)
    await shutdown(1)
    return
  }

  const lan = lanAddresses()
  console.log('\n============================================================')
  console.log('Kinvelin 原型已启动（仅本地受控开发环境）')
  console.log('============================================================')
  console.log(`电脑端：      http://localhost:${WEB_PORT}`)
  if (lan.length) {
    console.log(`手机端（同一局域网，用手机浏览器打开）：`)
    for (const url of lan) console.log(`              ${url}`)
  } else {
    console.log('手机端：      未检测到局域网 IPv4 地址，可手动查看本机 IP 后访问 http://<本机IP>:' + WEB_PORT)
  }
  console.log(`后端 API：    ${DEMO_API_BASE}（仅本机回环）`)
  console.log(`演示数据：    ${path.relative(REPO_ROOT, DEMO_DIR)}/`)
  printDemoSummary(state)
  console.log('\n手机端访问提示：确保手机与电脑在同一 Wi-Fi；如无法打开，请检查本机防火墙是否放行 Node 端口。')
  console.log('停止服务：    在本终端按 Ctrl+C（会同时停止前端与后端）')
  console.log('重建演示数据：node scripts/r50-demo-seed.mjs --reseed（先停止当前预览）')
  console.log('============================================================\n')
}

main().catch((error) => {
  console.error('原型启动失败：', error.message)
  process.exit(1)
})
