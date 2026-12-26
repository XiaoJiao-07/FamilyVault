// 根目录测试共用：启动真实 Express 应用（生产路由装配 + sql.js 数据库 + 临时目录），
// 通过真实 HTTP 请求验证行为；不 mock 服务端实现，不使用前端静态字符串替代安全断言。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const ROOT_INVITE = 'R34ROOT'
export const ROOT_JWT_SECRET = 'r34-root-jwt-secret-0123456789abcdef'
export const ROOT_MEDIA_SECRET = 'r34-root-media-secret-0123456789abcdef'
export const ROOT_ADMIN_PASSWORD = 'R34-Root-Admin-Passw0rd-2026!'

export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

export function makeUsername(prefix) {
  return `${String(prefix).slice(0, 14)}_${crypto.randomBytes(2).toString('hex')}`
}

export async function startRealServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r34-root-'))
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.mkdirSync(backupDir, { recursive: true })

  const overrides = {
    NODE_ENV: 'test',
    JWT_SECRET: ROOT_JWT_SECRET,
    MEDIA_SECRET: ROOT_MEDIA_SECRET,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: ROOT_ADMIN_PASSWORD,
    INITIAL_INVITATION_CODE: ROOT_INVITE,
    DATABASE_PATH: path.join(root, 'database.sqlite'),
    UPLOAD_DIR: uploadDir,
    MEDIA_BACKUP_DIR: backupDir,
    DOUBAO_API_KEY: '',
    QWEN_API_KEY: '',
    WHISPER_API_URL: ''
  }
  const previous = {}
  for (const key of Object.keys(overrides)) {
    previous[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined
    if (overrides[key] === '') delete process.env[key]
    else process.env[key] = overrides[key]
  }

  const databaseModule = await import('../../server/src/models/database.js')
  const appModule = await import('../../server/src/app.js')
  await databaseModule.initDatabase()
  const app = appModule.createApp()
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance))
    instance.on('error', reject)
  })
  const base = `http://127.0.0.1:${server.address().port}`

  function jsonHeaders(token) {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'X-Auth-Token': token
    }
  }

  async function register(prefix) {
    const username = makeUsername(prefix)
    const password = 'R34-root-pass-12345'
    const res = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        displayName: username,
        password,
        invitationCode: ROOT_INVITE
      })
    })
    const body = await res.json().catch(() => null)
    if (res.status !== 200 || !body?.token || !body?.family?.id) {
      throw new Error(`register failed: ${res.status} ${JSON.stringify(body)}`)
    }
    return {
      username,
      password,
      token: body.token,
      user: body.user,
      family: body.family
    }
  }

  async function login(username, password) {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function uploadPng(token, name = 'root.png') {
    const form = new FormData()
    form.append('image', new Blob([PNG], { type: 'image/png' }), name)
    const res = await fetch(`${base}/api/upload/image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token },
      body: form
    })
    const body = await res.json().catch(() => null)
    if (res.status !== 200 || !body?.data?.url) {
      throw new Error(`upload failed: ${res.status} ${JSON.stringify(body)}`)
    }
    return body.data
  }

  async function close() {
    await new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
    try {
      databaseModule.closeDatabase()
    } finally {
      for (const key of Object.keys(overrides)) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }

  return {
    root,
    base,
    server,
    uploadDir,
    backupDir,
    register,
    login,
    uploadPng,
    jsonHeaders,
    close
  }
}
