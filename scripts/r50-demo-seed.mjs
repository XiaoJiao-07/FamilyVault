#!/usr/bin/env node
/**
 * Kinvelin R50 · 隔离演示环境与演示数据初始化
 * ---------------------------------------------------------------------------
 * 设计边界：
 * 1. 只写入仓库内独立的 `r50-demo/` 目录（数据库 / 上传目录 / 媒体备份 / 密钥 / 种子状态），
 *    不触碰正式数据目录 `data/`、不修改 `.env`、不修改任何数据库表结构与鉴权逻辑。
 * 2. 演示账号、相册、照片全部通过真实 HTTP 接口创建（注册、登录、上传、相册、家庭数据），
 *    不使用静态模拟数据；所有照片都是脚本即时生成的真实 PNG 字节并走 `/api/upload/image`。
 * 3. 默认幂等：已有 `r50-demo/seed-state.json` 时直接复用并打印账号信息；
 *    `--reseed` 时把旧演示目录改名备份后重新生成（不删除旧数据）。
 * 4. 不接入任何 AI / 第三方服务：子进程显式清空 AI 相关环境变量。
 *
 * 用法：
 *   node scripts/r50-demo-seed.mjs            # 准备演示环境（已存在则复用）
 *   node scripts/r50-demo-seed.mjs --reseed   # 备份旧演示环境后重建
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import net from 'node:net'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export const REPO_ROOT = path.resolve(__dirname, '..')
export const DEMO_DIR = path.join(REPO_ROOT, 'r50-demo')
export const DEMO_ENV_FILE = path.join(DEMO_DIR, 'demo-secrets.json')
export const DEMO_STATE_FILE = path.join(DEMO_DIR, 'seed-state.json')

export const DEMO_PATHS = {
  dir: DEMO_DIR,
  database: path.join(DEMO_DIR, 'data', 'familyvault-r50.sqlite'),
  uploads: path.join(DEMO_DIR, 'uploads'),
  backup: path.join(DEMO_DIR, 'media-backup'),
  logs: path.join(DEMO_DIR, 'logs')
}

export const DEMO_API_PORT = Number(process.env.R50_API_PORT || 3100)
export const DEMO_API_BASE = `http://127.0.0.1:${DEMO_API_PORT}`

/* ==========================================================================
   1. 演示账号与内容定义（虚构演示数据，仅用于本地原型体验）
   ========================================================================== */

export const DEMO_ACCOUNTS = {
  owner: { username: 'linjianing', displayName: '林嘉宁', password: 'Kinvelin2026', role: 'owner', family: '林家' },
  member1: { username: 'linwanqing', displayName: '林晚晴', password: 'Kinvelin2026', role: 'member', family: '林家' },
  member2: { username: 'zhouyuan', displayName: '周予安', password: 'Kinvelin2026', role: 'member', family: '林家' },
  other: { username: 'chenjing', displayName: '陈静', password: 'Kinvelin2026', role: 'owner', family: '陈家' }
}

const ADMIN_USERNAME = 'admin'
const ADMIN_PASSWORD = 'KinvelinAdmin2026!'
const INVITATION_CODE = 'KINVELIN-R50-DEMO'

/* ==========================================================================
   2. 密钥与配置（首次生成后持久化，保证重启后登录状态与签名一致）
   ========================================================================== */

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

export function ensureDemoSecrets() {
  ensureDir(DEMO_DIR)
  let secrets = readJson(DEMO_ENV_FILE)
  if (!secrets || !secrets.jwtSecret || !secrets.mediaSecret) {
    secrets = {
      jwtSecret: crypto.randomBytes(32).toString('hex'),
      mediaSecret: crypto.randomBytes(32).toString('hex'),
      createdAt: new Date().toISOString()
    }
    writeJson(DEMO_ENV_FILE, secrets)
  }
  return secrets
}

export function buildDemoEnv(secrets) {
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    PORT: String(DEMO_API_PORT),
    DATABASE_PATH: DEMO_PATHS.database,
    UPLOAD_DIR: DEMO_PATHS.uploads,
    MEDIA_BACKUP_DIR: DEMO_PATHS.backup,
    JWT_SECRET: secrets.jwtSecret,
    MEDIA_SECRET: secrets.mediaSecret,
    ADMIN_USERNAME,
    ADMIN_PASSWORD,
    INITIAL_INVITATION_CODE: INVITATION_CODE,
    // 原型不接入任何 AI / 外部服务
    DOUBAO_API_KEY: '',
    QWEN_API_KEY: '',
    DASHSCOPE_API_KEY: '',
    WHISPER_API_KEY: '',
    WHISPER_API_URL: '',
    AMAP_KEY: ''
  }
  return env
}

/* ==========================================================================
   3. 启动 / 停止隔离后端
   ========================================================================== */

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
    socket.setTimeout(800, () => { socket.destroy(); resolve(false) })
  })
}

export async function waitForHealth(base, { timeoutMs = 45000, child, getLogs } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (child && child.exitCode !== null) {
      throw new Error(`后端进程提前退出（code=${child.exitCode}）\n${getLogs ? getLogs() : ''}`)
    }
    try {
      const res = await fetch(`${base}/api/health`)
      if (res.ok) {
        const body = await res.json()
        if (body && body.status === 'ok') return body
      }
    } catch {
      /* 尚未就绪 */
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  throw new Error(`等待后端就绪超时（${base}）\n${getLogs ? getLogs() : ''}`)
}

export async function startDemoBackend({ quiet = true } = {}) {
  ensureDir(DEMO_PATHS.dir)
  ensureDir(DEMO_PATHS.uploads)
  ensureDir(DEMO_PATHS.backup)
  ensureDir(DEMO_PATHS.logs)

  if (await portInUse(DEMO_API_PORT)) {
    const error = new Error(`端口 ${DEMO_API_PORT} 已被占用：请先停止占用进程，或设置 R50_API_PORT 使用其他端口`)
    error.code = 'PORT_IN_USE'
    throw error
  }

  const secrets = ensureDemoSecrets()
  const env = buildDemoEnv(secrets)
  const logFile = path.join(DEMO_PATHS.logs, 'backend.log')
  const logStream = fs.createWriteStream(logFile, { flags: 'a' })

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'src', 'app.js')], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })

  let logs = ''
  const collect = (chunk) => {
    const text = chunk.toString('utf8')
    logs = (logs + text).slice(-8000)
    logStream.write(text)
    if (!quiet) process.stdout.write(text)
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)

  try {
    await waitForHealth(DEMO_API_BASE, { child, getLogs: () => logs })
  } catch (error) {
    try { child.kill() } catch { /* ignore */ }
    logStream.end()
    throw error
  }

  return {
    child,
    base: DEMO_API_BASE,
    logFile,
    getLogs: () => logs,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) {
        logStream.end()
        resolve()
        return
      }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, 4000)
      child.once('exit', () => {
        clearTimeout(timer)
        logStream.end()
        resolve()
      })
      try { child.kill() } catch { /* ignore */ }
    })
  }
}

/* ==========================================================================
   4. 真实 PNG 生成（不依赖任何图片库，按主题程序化绘制）
   ========================================================================== */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8)
  }
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crcBuf])
}

function encodePng(width, height, rgb) {
  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const idat = zlib.deflateSync(raw, { level: 6 })
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SCENES = {
  // 每个主题：天空渐变、地面/水面渐变、主体（太阳/光斑/窗光）、颗粒强度
  sunset: {
    skyTop: [66, 40, 52], skyMid: [150, 74, 74], skyLow: [226, 146, 92],
    base: [86, 56, 62], baseDeep: [44, 28, 34], orb: [255, 214, 150], orbX: 0.66, orbY: 0.4, orbR: 0.085,
    horizon: 0.6, grain: 7, bokeh: 0.2
  },
  sea: {
    skyTop: [148, 178, 196], skyMid: [196, 212, 216], skyLow: [226, 226, 214],
    base: [52, 96, 116], baseDeep: [26, 56, 74], orb: [250, 240, 214], orbX: 0.28, orbY: 0.3, orbR: 0.06,
    horizon: 0.46, grain: 5, bokeh: 0.05
  },
  kitchen: {
    skyTop: [92, 58, 40], skyMid: [152, 98, 58], skyLow: [206, 152, 90],
    base: [78, 48, 32], baseDeep: [40, 24, 16], orb: [255, 206, 132], orbX: 0.24, orbY: 0.28, orbR: 0.13,
    horizon: 0.72, grain: 8, bokeh: 0.3
  },
  festival: {
    skyTop: [86, 20, 26], skyMid: [140, 34, 38], skyLow: [186, 62, 46],
    base: [70, 18, 22], baseDeep: [36, 10, 12], orb: [236, 190, 96], orbX: 0.5, orbY: 0.34, orbR: 0.16,
    horizon: 0.78, grain: 9, bokeh: 0.55
  },
  home: {
    skyTop: [206, 202, 190], skyMid: [186, 188, 174], skyLow: [160, 168, 152],
    base: [116, 110, 96], baseDeep: [64, 60, 52], orb: [246, 238, 214], orbX: 0.72, orbY: 0.3, orbR: 0.18,
    horizon: 0.68, grain: 6, bokeh: 0.12
  },
  mountain: {
    skyTop: [150, 168, 178], skyMid: [188, 198, 200], skyLow: [214, 214, 206],
    base: [70, 84, 78], baseDeep: [32, 42, 40], orb: [248, 244, 226], orbX: 0.5, orbY: 0.26, orbR: 0.07,
    horizon: 0.62, grain: 5, bokeh: 0.02
  },
  portrait: {
    skyTop: [176, 152, 136], skyMid: [150, 122, 106], skyLow: [112, 88, 78],
    base: [96, 70, 62], baseDeep: [48, 32, 30], orb: [244, 226, 198], orbX: 0.38, orbY: 0.32, orbR: 0.2,
    horizon: 0.86, grain: 8, bokeh: 0.4
  }
}

function clampByte(value) {
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value)
}

function mix(a, b, t) {
  const k = Math.max(0, Math.min(1, t))
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]
}

/**
 * 按主题画一张真实 PNG。
 * @param {{width:number,height:number,scene:string,seed:number,variant?:number}} options
 */
export function renderScenePng({ width, height, scene, seed, variant = 0 }) {
  const cfg = SCENES[scene] || SCENES.home
  const rand = mulberry32(seed * 977 + 13)
  const rgb = Buffer.alloc(width * height * 3)

  // 每个主题的轻微色偏，避免同一相册里照片完全雷同
  const shift = (variant % 5) * 6 - 12
  const skyTop = [cfg.skyTop[0] + shift, cfg.skyTop[1] + shift * 0.6, cfg.skyTop[2] + shift * 0.4]
  const skyMid = [cfg.skyMid[0] + shift, cfg.skyMid[1] + shift * 0.8, cfg.skyMid[2] + shift * 0.5]
  const skyLow = [cfg.skyLow[0] + shift * 0.6, cfg.skyLow[1] + shift * 0.5, cfg.skyLow[2] + shift * 0.5]

  const horizon = cfg.horizon + ((variant % 3) - 1) * 0.02
  const orbX = cfg.orbX + ((variant % 4) - 1.5) * 0.05
  const orbY = cfg.orbY + ((variant % 2) - 0.5) * 0.04
  const orbR = cfg.orbR

  // 光斑（节日灯笼 / 厨房蒸汽光点等）
  const bokeh = []
  const bokehCount = Math.round(cfg.bokeh * 90)
  for (let i = 0; i < bokehCount; i += 1) {
    bokeh.push({
      x: rand(),
      y: 0.08 + rand() * 0.62,
      r: 0.012 + rand() * 0.035,
      a: 0.12 + rand() * 0.3
    })
  }

  // 山脊线（mountain 场景）
  const ridge = (x) => {
    const a = Math.sin(x * 5.1 + variant) * 0.5 + Math.sin(x * 11.3 + seed) * 0.28 + Math.sin(x * 23.7) * 0.12
    return 0.5 + a * 0.1
  }

  for (let y = 0; y < height; y += 1) {
    const v = y / height
    let rowSky
    if (v < horizon) {
      const tv = v / horizon
      rowSky = tv < 0.55 ? mix(skyTop, skyMid, tv / 0.55) : mix(skyMid, skyLow, (tv - 0.55) / 0.45)
    } else {
      rowSky = null
    }

    for (let x = 0; x < width; x += 1) {
      const u = x / width
      let color
      if (v < horizon) {
        color = rowSky.slice()
        // 太阳 / 光晕
        const dx = (u - orbX) * (width / height)
        const dy = v - orbY
        const dist = Math.hypot(dx, dy)
        if (dist < orbR) {
          const edge = Math.min(1, (orbR - dist) / (orbR * 0.35))
          color = mix(color, cfg.orb, 0.55 + edge * 0.45)
        } else {
          const glow = Math.max(0, 1 - (dist - orbR) / (orbR * 4.5))
          if (glow > 0) color = mix(color, cfg.orb, glow * glow * 0.55)
        }
        // 山脊
        if (scene === 'mountain' && v > ridge(u) - 0.02) {
          const depth = Math.min(1, (v - (ridge(u) - 0.02)) / 0.12)
          color = mix(color, mix(cfg.base, cfg.baseDeep, depth), 0.55 + depth * 0.25)
        }
      } else {
        const bv = (v - horizon) / Math.max(0.001, 1 - horizon)
        color = mix(cfg.base, cfg.baseDeep, bv)
        // 水面反光 / 地面纹理
        if (scene === 'sea') {
          const band = Math.sin((v * 46) + u * 7 + variant) * 0.5 + 0.5
          const shimmer = Math.max(0, 1 - Math.abs(u - orbX) / 0.24) * band
          color = mix(color, cfg.orb, shimmer * 0.55 * (1 - bv * 0.4))
        } else if (scene === 'sunset') {
          const band = Math.sin(v * 40 + u * 5) * 0.5 + 0.5
          const shimmer = Math.max(0, 1 - Math.abs(u - orbX) / 0.2) * band
          color = mix(color, cfg.orb, shimmer * 0.28)
        } else {
          const band = Math.sin(u * 22 + v * 9 + seed) * 0.5 + 0.5
          color = [color[0] * (0.94 + band * 0.1), color[1] * (0.94 + band * 0.1), color[2] * (0.94 + band * 0.1)]
        }
      }

      // 光斑叠加
      for (let i = 0; i < bokeh.length; i += 1) {
        const b = bokeh[i]
        const d = Math.hypot((u - b.x) * (width / height), v - b.y)
        if (d < b.r) {
          const strength = (1 - d / b.r) * b.a
          color = mix(color, cfg.orb, strength)
        }
      }

      // 暗角
      const vx = (u - 0.5) * 2
      const vy = (v - 0.5) * 2
      const vignette = Math.min(1, Math.hypot(vx, vy) * 0.62)
      color = [color[0] * (1 - vignette * 0.28), color[1] * (1 - vignette * 0.28), color[2] * (1 - vignette * 0.28)]

      // 胶片颗粒
      const grain = (rand() - 0.5) * cfg.grain
      const idx = (y * width + x) * 3
      rgb[idx] = clampByte(color[0] + grain)
      rgb[idx + 1] = clampByte(color[1] + grain)
      rgb[idx + 2] = clampByte(color[2] + grain)
    }
  }

  return encodePng(width, height, rgb)
}

/* ==========================================================================
   5. HTTP 客户端（真实接口）
   ========================================================================== */

export function createApi(base) {
  async function request(pathname, { method = 'GET', token, json, form } = {}) {
    const headers = {}
    if (token) {
      headers.Authorization = `Bearer ${token}`
      headers['X-Auth-Token'] = token
    }
    let body
    if (form) body = form
    else if (json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(json)
    }
    const res = await fetch(`${base}${pathname}`, { method, headers, body })
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    return { status: res.status, ok: res.ok, data }
  }

  function assertOk(res, label) {
    if (!res.ok || !res.data || res.data.success === false) {
      throw new Error(`${label} 失败：HTTP ${res.status} ${JSON.stringify(res.data)}`)
    }
    return res.data
  }

  async function register({ username, displayName, password }) {
    const res = await request('/api/auth/register', {
      method: 'POST',
      json: { username, displayName, password, invitationCode: INVITATION_CODE }
    })
    if (res.status === 409) {
      // 已存在：直接登录
      return login({ username, password })
    }
    const data = assertOk(res, `注册 ${username}`)
    return { token: data.token, user: data.user, family: data.family }
  }

  async function login({ username, password }) {
    const res = await request('/api/auth/login', { method: 'POST', json: { username, password } })
    const data = assertOk(res, `登录 ${username}`)
    return { token: data.token, user: data.user }
  }

  async function family(token) {
    const res = await request('/api/family', { token })
    const data = assertOk(res, '读取家庭')
    return { family: data.data, role: data.role }
  }

  async function renameFamily(token, name) {
    const res = await request('/api/family', { method: 'PUT', token, json: { name } })
    return assertOk(res, '重命名家庭').data
  }

  async function joinFamily(token, code) {
    let res = await request('/api/family/join', { method: 'POST', token, json: { code } })
    if (res.status === 409 && res.data?.confirmationRequired) {
      res = await request('/api/family/join', { method: 'POST', token, json: { code, confirmArchive: true } })
    }
    return assertOk(res, '加入家庭')
  }

  async function uploadImage(token, buffer, filename) {
    const form = new FormData()
    const ext = String(filename || '').toLowerCase().split('.').pop()
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png')
    form.append('image', new Blob([buffer], { type: mime }), filename)
    const res = await request('/api/upload/image', { method: 'POST', token, form })
    return assertOk(res, `上传 ${filename}`).data
  }

  async function createAlbum(token, familyId, name, description) {
    const res = await request('/api/albums', {
      method: 'POST',
      token,
      json: { name, description, expectedFamilyId: familyId }
    })
    return assertOk(res, `创建相册 ${name}`).data
  }

  async function addPhoto(token, familyId, albumId, mediaId, capturedAt) {
    const res = await request(`/api/albums/${albumId}/photos`, {
      method: 'POST',
      token,
      json: { mediaId, capturedAt, expectedFamilyId: familyId }
    })
    return assertOk(res, `添加照片到相册 ${albumId}`).data
  }

  async function setCover(token, familyId, albumId, mediaId, baseVersion) {
    const res = await request(`/api/albums/${albumId}/cover`, {
      method: 'PATCH',
      token,
      json: { mediaId, baseVersion, expectedFamilyId: familyId }
    })
    return assertOk(res, `设置相册 ${albumId} 封面`).data
  }

  async function removePhoto(token, familyId, albumId, itemId, baseVersion) {
    const res = await request(`/api/albums/${albumId}/photos/${itemId}`, {
      method: 'DELETE',
      token,
      json: { baseVersion, expectedFamilyId: familyId }
    })
    return assertOk(res, `移除照片 ${itemId}`).data
  }

  async function deleteAlbum(token, familyId, albumId, baseVersion) {
    const res = await request(`/api/albums/${albumId}`, {
      method: 'DELETE',
      token,
      json: { baseVersion, expectedFamilyId: familyId }
    })
    return assertOk(res, `删除相册 ${albumId}`).data
  }

  async function putFamilyData(token, familyId, key, value, baseVersion) {
    const body = { value, expectedFamilyId: familyId }
    if (baseVersion !== undefined && baseVersion !== null) body.baseVersion = baseVersion
    const res = await request(`/api/data/${encodeURIComponent(key)}`, { method: 'PUT', token, json: body })
    return assertOk(res, `写入家庭数据 ${key}`)
  }

  async function getFamilyData(token) {
    const res = await request('/api/data', { token })
    return assertOk(res, '读取家庭数据').data || {}
  }

  return {
    request, assertOk, register, login, family, renameFamily, joinFamily,
    uploadImage, createAlbum, addPhoto, setCover, removePhoto, deleteAlbum,
    putFamilyData, getFamilyData
  }
}

/* ==========================================================================
   6. 家庭数据内容（家族图谱 / 时光胶囊 / 口述 / 地点 / 传家）
   ========================================================================== */

function buildFamilyRecords() {
  const members = [
    {
      id: 1, name: '林德昌', gender: '男', birthYear: 1946, hometown: '山东 · 烟台', occupation: '退休教师',
      bio: '年轻时在胶东半岛教书，晚年喜欢在院子里种月季。',
      events: [
        { year: 1966, text: '师范毕业，分配到蓬莱的一所中学' },
        { year: 1972, text: '与王秀兰结婚' },
        { year: 1974, text: '女儿林秀英出生' },
        { year: 1998, text: '退休返乡，开始整理旧照片' }
      ]
    },
    {
      id: 2, name: '王秀兰', gender: '女', birthYear: 1949, hometown: '山东 · 蓬莱', occupation: '退休护士',
      bio: '记性极好，家里每个人的生日都记得。',
      events: [
        { year: 1972, text: '与林德昌结婚' },
        { year: 2001, text: '开始在本子上记录家谱' },
        { year: 2024, text: '第一次去海边看日落' }
      ]
    },
    {
      id: 3, name: '林秀英', gender: '女', birthYear: 1974, hometown: '山东 · 青岛', occupation: '会计',
      bio: '把两边老人接到青岛同住，家里的大小事都由她张罗。',
      events: [
        { year: 1998, text: '与周国强结婚' },
        { year: 2000, text: '女儿林晚晴出生' },
        { year: 2021, text: '在青岛安家' }
      ]
    },
    {
      id: 4, name: '周国强', gender: '男', birthYear: 1972, hometown: '山东 · 潍坊', occupation: '工程师',
      bio: '话不多，但家里的老屋修缮都是他动手。',
      events: [
        { year: 1998, text: '与林秀英结婚' }
      ]
    },
    {
      id: 5, name: '林嘉宁', gender: '男', birthYear: 1996, hometown: '山东 · 青岛', occupation: '产品设计师',
      bio: '给家里建了这个家庭空间，负责把照片整理进相册。',
      events: [
        { year: 2018, text: '大学毕业' },
        { year: 2024, text: '带外婆去海边看日落' }
      ]
    },
    {
      id: 6, name: '林晚晴', gender: '女', birthYear: 2000, hometown: '山东 · 青岛', occupation: '摄影师',
      bio: '大学期间开始拍家里人的日常，作品多围绕厨房与餐桌。',
      events: [
        { year: 2018, text: '十八岁，第一次带相机出门' },
        { year: 2024, text: '整理并出版家庭摄影小集' }
      ]
    }
  ]

  const relationships = [
    { source: 1, target: 2, label: '夫妻' },
    { source: 1, target: 3, label: '父女' },
    { source: 2, target: 3, label: '母女' },
    { source: 3, target: 4, label: '夫妻' },
    { source: 3, target: 5, label: '母子' },
    { source: 4, target: 5, label: '父子' },
    { source: 3, target: 6, label: '母女' },
    { source: 4, target: 6, label: '父女' },
    { source: 5, target: 6, label: '兄妹' }
  ]

  const capsules = [
    {
      id: 1, title: '给十年后的嘉宁', from_person: '外婆 王秀兰', to_person: '嘉宁',
      unlock_date: '2034-06-01', is_unlocked: false, message_type: 'text',
      content: '等你看到这封信的时候，外婆可能已经不记得很多事了。想告诉你，你小时候最爱坐在灶台边等我蒸馒头。'
    },
    {
      id: 2, title: '新家落成的那一天', from_person: '林秀英', to_person: '全家人',
      unlock_date: '2026-01-15', is_unlocked: false, message_type: 'text',
      content: '搬进新家那天下了小雨，两个爸爸在阳台上装晾衣杆，妈妈们在厨房煮面。日子就是从这些小事里长出来的。'
    },
    {
      id: 3, title: '给未来的一家之主', from_person: '外公 林德昌', to_person: '晚晴',
      unlock_date: '2024-01-01', is_unlocked: true, message_type: 'text',
      content: '外公没什么大道理，只希望你无论走到哪里，都记得家里人等你吃饭。'
    },
    {
      id: 4, title: '晚晴的十八岁', from_person: '林秀英', to_person: '晚晴',
      unlock_date: '2018-09-01', is_unlocked: true, message_type: 'text',
      content: '你背着相机出门那天，妈妈在门口站了很久。愿你把看到的都拍下来，也把自己照顾好。'
    },
    {
      id: 5, title: '下一个团圆年', from_person: '周予安', to_person: '未来的小辈',
      unlock_date: '2028-02-01', is_unlocked: false, message_type: 'text',
      content: '希望那时候的年夜饭，桌上还能有外公做的酥肉，还能听到外婆讲她年轻时候的事。'
    }
  ]

  const sessions = [
    {
      id: 1, title: '灶台边的那些年', date: '2025-03-16', storyYear: 1982, duration: 2400,
      interviewee: { name: '王秀兰' },
      messages: [
        { role: 'ai', text: '还记得您最早学做饭是什么时候吗？' },
        { role: 'user', text: '十二三岁吧，那时候家里孩子多，我排行老二，锅台还没灶台高，就踩着小板凳学揉面。' },
        { role: 'ai', text: '那时候最常做的是什么？' },
        { role: 'user', text: '玉米面的饼子，掺一点白面就是过年了。后来你外公爱吃甜的，我才学着蒸枣糕。' }
      ]
    },
    {
      id: 2, title: '老屋的门槛', date: '2025-05-02', storyYear: 1998, duration: 1860,
      interviewee: { name: '林德昌' },
      messages: [
        { role: 'ai', text: '老屋的门槛为什么做得那么高？' },
        { role: 'user', text: '老辈人讲门槛高一点，雨水倒不进屋里，孩子也不容易跑丢。' },
        { role: 'user', text: '门槛被踩得发亮，一家人的脚印都留在上面。' }
      ]
    }
  ]

  const locations = [
    { id: 1, name: '烟台老屋', year: 1972, address: '山东省烟台市芝罘区', description: '青砖灰瓦的小院，门口有一棵石榴树。' },
    { id: 2, name: '蓬莱师范', year: 1966, address: '山东省烟台市蓬莱区', description: '外公教书的第一所学校。' },
    { id: 3, name: '青岛 · 第一海水浴场', year: 2024, address: '山东省青岛市市南区', description: '外婆第一次看海，那天傍晚风很大。' }
  ]

  const heirlooms = [
    {
      id: 1, category: 'recipe', title: '外婆的枣糕', author_name: '王秀兰',
      content: '红枣先泡软去核，面粉里掺三分之一的玉米面。发面要放在灶台边，等它醒到两倍大再上锅。\n蒸的时候锅盖不能掀，掀一次就要多蒸十分钟。'
    },
    {
      id: 2, category: 'motto', title: '林家家训', author_name: '林德昌',
      content: '一粥一饭，当思来处不易。\n一家人要常在一张桌上吃饭，话才说得开。'
    },
    {
      id: 3, category: 'craft', title: '修老屋的手艺', author_name: '周国强',
      content: '老屋的木梁不能用铁钉，要用榫卯。补瓦要先从下往上一片压一片，雨天才不会漏。'
    }
  ]

  return { family_members: members, family_relationships: relationships, time_capsules: capsules, interview_sessions: sessions, memory_locations: locations, heirlooms }
}

/* ==========================================================================
   7. 照片脚本（相册 → 照片 → 成员上传者 → 拍摄时间）
   ========================================================================== */

function buildPhotoPlan() {
  return [
    {
      album: '2024 年夏天的海边',
      description: '青岛四天三夜，外婆第一次看海。',
      coverIndex: 0,
      photos: [
        { scene: 'sunset', width: 1200, height: 800, capturedAt: '2024-07-14T18:42:00', uploader: 'owner', name: '海边日落.png' },
        { scene: 'sea', width: 1200, height: 800, capturedAt: '2024-07-14T17:20:00', uploader: 'owner', name: '退潮后的沙滩.png' },
        { scene: 'sea', width: 800, height: 1000, capturedAt: '2024-07-15T10:05:00', uploader: 'member1', name: '外婆的草帽.png' },
        { scene: 'portrait', width: 1000, height: 1000, capturedAt: '2024-07-15T19:10:00', uploader: 'owner', name: '一家人的影子.png' },
        { scene: 'sunset', width: 1200, height: 800, capturedAt: '2024-07-15T18:56:00', uploader: 'member1', name: '栈桥的晚霞.png' },
        { scene: 'sea', width: 1200, height: 800, capturedAt: '2024-07-16T08:30:00', uploader: 'owner', name: '清晨的码头.png' }
      ]
    },
    {
      album: '奶奶的厨房',
      description: '灶台边的味道，记了二十年。',
      coverIndex: 1,
      photos: [
        { scene: 'kitchen', width: 1200, height: 800, capturedAt: '2025-03-16T11:20:00', uploader: 'owner', name: '灶台上的蒸笼.png' },
        { scene: 'kitchen', width: 1000, height: 1000, capturedAt: '2025-03-16T11:48:00', uploader: 'member1', name: '刚出锅的枣糕.png' },
        { scene: 'kitchen', width: 800, height: 1000, capturedAt: '2025-03-16T12:05:00', uploader: 'owner', name: '案板上的面团.png' },
        { scene: 'kitchen', width: 1200, height: 800, capturedAt: '2025-04-02T17:30:00', uploader: 'owner', name: '傍晚的厨房窗光.png' }
      ]
    },
    {
      album: '春节团圆 · 2025',
      description: '三代人围坐的一顿年夜饭。',
      coverIndex: 0,
      photos: [
        { scene: 'festival', width: 1200, height: 800, capturedAt: '2025-01-28T19:10:00', uploader: 'owner', name: '年夜饭上桌.png' },
        { scene: 'festival', width: 1000, height: 1000, capturedAt: '2025-01-28T18:20:00', uploader: 'member2', name: '门口的灯笼.png' },
        { scene: 'home', width: 1200, height: 800, capturedAt: '2025-01-28T15:40:00', uploader: 'member1', name: '包饺子的下午.png' },
        { scene: 'festival', width: 800, height: 1000, capturedAt: '2025-01-29T00:05:00', uploader: 'owner', name: '零点的烟花.png' }
      ]
    },
    {
      album: '老屋与新家',
      description: '从老屋的门槛到新家的阳台。',
      coverIndex: 2,
      photos: [
        { scene: 'home', width: 1200, height: 800, capturedAt: '2024-10-03T09:30:00', uploader: 'owner', name: '老屋的木门.png' },
        { scene: 'home', width: 1200, height: 800, capturedAt: '2025-05-02T15:10:00', uploader: 'member2', name: '新家的阳台.png' },
        { scene: 'mountain', width: 1200, height: 800, capturedAt: '2024-10-04T07:10:00', uploader: 'owner', name: '后山的清晨.png' }
      ]
    },
    {
      album: '2023 秋日登高',
      description: '（演示回收站：这个相册已被移入回收站）',
      coverIndex: 0,
      deleteAfterCreate: true,
      photos: [
        { scene: 'mountain', width: 1200, height: 800, capturedAt: '2023-10-21T10:00:00', uploader: 'owner', name: '山道上的石阶.png' },
        { scene: 'mountain', width: 1000, height: 1000, capturedAt: '2023-10-21T11:30:00', uploader: 'owner', name: '山顶的云海.png' }
      ]
    }
  ]
}

/* ==========================================================================
   8. 种子流程
   ========================================================================== */

function backupExistingDemoDir() {
  if (!fs.existsSync(DEMO_DIR)) return null
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backupDir = `${DEMO_DIR}-backup-${stamp}`
  fs.renameSync(DEMO_DIR, backupDir)
  return backupDir
}

/**
 * 初始化演示环境。已存在种子状态且非 force 时直接返回已保存的状态。
 * @param {{force?: boolean, onProgress?: (message: string) => void, quiet?: boolean}} options
 */
export async function seedDemo({ force = false, onProgress, quiet = false } = {}) {
  const log = (message) => {
    if (!quiet) {
      if (onProgress) onProgress(message)
      else console.log(message)
    }
  }

  if (!force) {
    const existing = readJson(DEMO_STATE_FILE)
    if (existing && existing.seededAt && fs.existsSync(DEMO_PATHS.database)) {
      log('检测到已有演示环境，直接复用（需要重建可加 --reseed）。')
      return existing
    }
  }

  let backupDir = null
  if (force) {
    backupDir = backupExistingDemoDir()
    if (backupDir) log(`已备份旧演示环境到 ${path.relative(REPO_ROOT, backupDir)}`)
  }

  ensureDir(DEMO_DIR)
  ensureDir(DEMO_PATHS.uploads)
  ensureDir(DEMO_PATHS.backup)
  ensureDir(DEMO_PATHS.logs)

  log(`启动隔离后端（${DEMO_API_BASE}，数据库 ${path.relative(REPO_ROOT, DEMO_PATHS.database)}）…`)
  const backend = await startDemoBackend({ quiet: true })
  const api = createApi(backend.base)

  try {
    /* ---------- 8.1 账号与家庭 ---------- */
    log('创建演示账号与家庭…')
    const ownerReg = await api.register(DEMO_ACCOUNTS.owner)
    let ownerToken = ownerReg.token
    await api.renameFamily(ownerToken, DEMO_ACCOUNTS.owner.family)
    const ownerFamily = (await api.family(ownerToken)).family
    const familyId = ownerFamily.id

    const members = {}
    for (const key of ['member1', 'member2']) {
      const account = DEMO_ACCOUNTS[key]
      const reg = await api.register(account)
      await api.joinFamily(reg.token, ownerFamily.inviteCode)
      // 加入后重新登录，确保会话归属新家庭
      const relogin = await api.login(account)
      members[key] = { ...account, token: relogin.token, user: relogin.user }
    }
    members.owner = { ...DEMO_ACCOUNTS.owner, token: ownerToken, user: ownerReg.user }

    const otherReg = await api.register(DEMO_ACCOUNTS.other)
    await api.renameFamily(otherReg.token, DEMO_ACCOUNTS.other.family)
    const otherFamily = (await api.family(otherReg.token)).family

    /* ---------- 8.2 相册与照片（真实上传） ---------- */
    log('生成并上传真实 PNG 照片…')
    let seedCounter = 1
    const albumPlan = buildPhotoPlan()
    const createdAlbums = []
    const trashRemoval = { done: false }

    for (const plan of albumPlan) {
      log(`  创建相册「${plan.album}」…`)
      const album = await api.createAlbum(ownerToken, familyId, plan.album, plan.description)
      let version = album.version
      const items = []
      for (const photo of plan.photos) {
        const uploader = members[photo.uploader] || members.owner
        const png = renderScenePng({
          width: photo.width,
          height: photo.height,
          scene: photo.scene,
          seed: seedCounter,
          variant: seedCounter
        })
        seedCounter += 1
        const media = await api.uploadImage(uploader.token, png, photo.name)
        const item = await api.addPhoto(uploader.token, familyId, album.id, media.id, photo.capturedAt)
        items.push(item)
        if (uploader.username !== members.owner.username) {
          // 成员添加照片同样推进相册版本，后续 owner 操作前先刷新相册版本
        }
      }
      // 重新读取相册最新版本后再设置封面（成员添加也会递增版本）
      const latestRes = await api.request(`/api/albums/${album.id}`, { token: ownerToken })
      const latest = api.assertOk(latestRes, '读取相册').data
      version = latest.version
      if (plan.coverIndex !== undefined && items[plan.coverIndex]) {
        const coverMediaId = items[plan.coverIndex].mediaId
        await api.setCover(ownerToken, familyId, album.id, coverMediaId, version)
      }

      if (plan.deleteAfterCreate) {
        const freshRes = await api.request(`/api/albums/${album.id}`, { token: ownerToken })
        const fresh = api.assertOk(freshRes, '读取相册最新版本').data
        await api.deleteAlbum(ownerToken, familyId, album.id, fresh.version)
      }

      createdAlbums.push({ id: album.id, name: plan.album, itemCount: items.length, deleted: Boolean(plan.deleteAfterCreate) })
      log(`  ✓ 「${plan.album}」完成（${plan.photos.length} 张）`)
    }

    /* ---------- 8.3 移出一张照片到回收站（由成员本人操作，演示权限边界） ---------- */
    const kitchenAlbum = createdAlbums.find((album) => album.name === '奶奶的厨房')
    if (kitchenAlbum) {
      const listRes = await api.request(`/api/albums/${kitchenAlbum.id}/photos?page=1&pageSize=50&sort=added_desc`, { token: ownerToken })
      const photos = api.assertOk(listRes, '读取相册照片').data || []
      const target = photos.find((item) => Number(item.uploadedBy?.id) === Number(members.member1.user.id))
      if (target) {
        const detailRes = await api.request(`/api/albums/${kitchenAlbum.id}`, { token: ownerToken })
        const detail = api.assertOk(detailRes, '读取相册').data
        await api.removePhoto(members.member1.token, familyId, kitchenAlbum.id, target.id, detail.version)
        trashRemoval.done = true
      }
    }

    /* ---------- 8.4 家庭档案数据 ---------- */
    log('写入家族图谱、时光胶囊、口述与传家记录…')
    const records = buildFamilyRecords()
    for (const [key, value] of Object.entries(records)) {
      await api.putFamilyData(ownerToken, familyId, key, value)
    }

    /* ---------- 8.5 第二家庭数据（用于家庭切换演示） ---------- */
    log('准备第二个家庭（陈家）…')
    const otherRecords = {
      family_members: [
        { id: 1, name: '陈静', gender: '女', birthYear: 1988, hometown: '江苏 · 苏州', events: [{ year: 2012, text: '搬到上海工作' }] },
        { id: 2, name: '陈立', gender: '男', birthYear: 1985, hometown: '江苏 · 苏州', events: [] }
      ],
      family_relationships: [{ source: 1, target: 2, label: '夫妻' }],
      time_capsules: [
        { id: 1, title: '陈家的小目标', from_person: '陈静', to_person: '全家', unlock_date: '2027-01-01', is_unlocked: false, content: '明年一起去看一次海。' }
      ]
    }
    for (const [key, value] of Object.entries(otherRecords)) {
      await api.putFamilyData(otherReg.token, otherFamily.id, key, value)
    }
    const otherAlbum = await api.createAlbum(otherReg.token, otherFamily.id, '苏州 · 平江路', '陈家的一次周末散步。')
    const otherPng = renderScenePng({ width: 1200, height: 800, scene: 'home', seed: 99, variant: 3 })
    const otherMedia = await api.uploadImage(otherReg.token, otherPng, '平江路的河.png')
    await api.addPhoto(otherReg.token, otherFamily.id, otherAlbum.id, otherMedia.id, '2025-09-20T16:00:00')

    /* ---------- 8.6 保存状态 ---------- */
    const state = {
      seededAt: new Date().toISOString(),
      apiBase: DEMO_API_BASE,
      demoDir: path.relative(REPO_ROOT, DEMO_DIR),
      database: path.relative(REPO_ROOT, DEMO_PATHS.database),
      uploads: path.relative(REPO_ROOT, DEMO_PATHS.uploads),
      invitationCode: INVITATION_CODE,
      family: { id: ownerFamily.id, name: DEMO_ACCOUNTS.owner.family, inviteCode: ownerFamily.inviteCode },
      otherFamily: { id: otherFamily.id, name: DEMO_ACCOUNTS.other.family, inviteCode: otherFamily.inviteCode },
      accounts: Object.fromEntries(
        ['owner', 'member1', 'member2', 'other'].map((key) => {
          const account = DEMO_ACCOUNTS[key]
          return [key, {
            username: account.username,
            displayName: account.displayName,
            password: account.password,
            role: account.role,
            family: account.family
          }]
        })
      ),
      admin: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD },
      albums: createdAlbums,
      trash: { hasDeletedAlbum: true, hasRemovedPhoto: trashRemoval.done },
      backupDir: backupDir ? path.relative(REPO_ROOT, backupDir) : null
    }
    writeJson(DEMO_STATE_FILE, state)
    log('演示数据初始化完成。')
    return state
  } finally {
    await backend.stop()
  }
}

export function printDemoSummary(state) {
  const lines = []
  lines.push('')
  lines.push('演示账号（全部为虚构演示数据，仅用于本地原型验收）：')
  for (const [, account] of Object.entries(state.accounts || {})) {
    lines.push(`  ${account.displayName}（${account.role}，${account.family}）  用户名 ${account.username} / 密码 ${account.password}`)
  }
  lines.push(`  新账号注册邀请码：${state.invitationCode}`)
  lines.push(`  家庭邀请码（${state.family?.name}）：${state.family?.inviteCode}`)
  lines.push(`  第二家庭邀请码（${state.otherFamily?.name}）：${state.otherFamily?.inviteCode}`)
  lines.push(`  演示数据目录：${state.demoDir}/`)
  console.log(lines.join('\n'))
}

/* ==========================================================================
   9. CLI
   ========================================================================== */

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename

if (isDirectRun) {
  const force = process.argv.includes('--reseed') || process.argv.includes('--force')
  seedDemo({ force })
    .then((state) => {
      printDemoSummary(state)
      process.exit(0)
    })
    .catch((error) => {
      console.error('演示数据初始化失败：', error.message)
      process.exit(1)
    })
}

export default { seedDemo, startDemoBackend, ensureDemoSecrets, DEMO_PATHS, DEMO_ACCOUNTS }
