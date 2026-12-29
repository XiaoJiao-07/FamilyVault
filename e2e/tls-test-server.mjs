// 第四十一阶段：隔离验收环境 HTTPS 测试服务器（仅测试夹具，不用于生产）
//
// Purpose:
// - 生产 Cookie 强制 Secure + __Host- 前缀，真实浏览器仅在 HTTPS/localhost 安全上下文下发与回传；
// - 使用运行时生成的自签名 localhost 测试证书（SAN: DNS:localhost, IP:127.0.0.1），
//   不修改生产 TLS 配置、不关闭 Secure、不放宽 Origin 白名单。
// - Android 模拟器验收可将同一 CA 证书安装到系统信任库后访问 https://localhost:<port>。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 同进程内可能并存多个 HTTPS 测试服务共享 database.js 单例（如 cookie-transport E2E）：
// 仅在最后一个服务关闭时执行 closeDatabase()（先落盘、关闭 DB，再释放实例锁），再清理所有临时目录。
const openHttpsServers = new Set()
const deferredTmpDirs = []

// 测试拆除统一入口：先正常关闭数据库并释放实例锁；失败显式抛错，调用方不得继续删除锁目录掩盖。
export async function closeDatabaseAndReleaseLock(root = ROOT) {
  const { closeDatabase } = await import(pathToFileURL(path.join(root, 'server/src/models/database.js')).href)
  const result = closeDatabase()
  if (!result || result.ok === false) {
    throw new Error(`测试服务关闭时数据库/实例锁释放失败（拒绝删除锁目录）：${(result && (result.message || result.code)) || 'unknown'}`)
  }
  return result
}

export function generateLocalhostCert(outDir) {
  fs.mkdirSync(outDir, { recursive: true })
  const keyPath = path.join(outDir, 'localhost-key.pem')
  const certPath = path.join(outDir, 'localhost-cert.pem')
  const subj = '/CN=localhost/O=FamilyVault-R41-Test-Only'
  // 若同一目录已存在测试证书则复用：Android 验收构建阶段把该证书打入验收 APK，
  // 运行阶段必须使用同一张证书启动 HTTPS 测试服务端，否则信任锚不匹配。
  const reusable = fs.existsSync(keyPath) && fs.existsSync(certPath)
  if (!reusable) {
    const args = [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '2',
      '-subj', subj,
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
      '-addext', 'extendedKeyUsage=serverAuth'
    ]
    let res = spawnSync('openssl', args, { encoding: 'utf8', timeout: 30000 })
    if (res.status !== 0) {
      // 兼容不支持 -addext 的旧版 OpenSSL/LibreSSL（如 macOS 自带）：改用临时配置文件声明扩展
      const cnfPath = path.join(outDir, 'openssl.cnf')
      fs.writeFileSync(cnfPath, [
        '[req]',
        'distinguished_name=dn',
        'x509_extensions=v3_ca',
        'prompt=no',
        '[dn]',
        'CN=localhost',
        'O=FamilyVault-R41-Test-Only',
        '[v3_ca]',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
        'basicConstraints=critical,CA:TRUE',
        'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
        'extendedKeyUsage=serverAuth'
      ].join('\n'))
      const fallbackArgs = [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath, '-days', '2',
        '-config', cnfPath
      ]
      res = spawnSync('openssl', fallbackArgs, { encoding: 'utf8', timeout: 30000 })
      if (res.status !== 0) {
        throw new Error(`生成 localhost 测试证书失败：${(res.stderr || res.stdout || '').slice(0, 400)}`)
      }
    }
  }
  const hashRes = spawnSync('openssl', ['x509', '-in', certPath, '-noout', '-subject_hash'], {
    encoding: 'utf8', timeout: 15000
  })
  if (hashRes.status !== 0) throw new Error(`计算 Android CA 证书哈希失败：${(hashRes.stderr || '').slice(0, 300)}`)
  const androidCaName = `${hashRes.stdout.trim()}.0`
  const androidCaPath = path.join(outDir, androidCaName)
  // Android 系统信任库要求 <subject_hash>.0 命名的 PEM 证书文件；与服务端使用的证书必须完全一致
  fs.copyFileSync(certPath, androidCaPath)
  return {
    keyPath,
    certPath,
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
    androidCaName,
    androidCaPath
  }
}

export function prepareIsolatedEnv({ root = ROOT, mode = 'cookie', portHint = 0, extra = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `fv-r41-${mode}-`))
  const env = {
    NODE_ENV: 'production',
    JWT_SECRET: 'r41-isolated-jwt-secret-0123456789abcdef',
    MEDIA_SECRET: 'r41-isolated-media-secret-0123456789abcdef',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'r41-isolated-admin-password',
    INITIAL_INVITATION_CODE: 'R41INV01',
    DATABASE_PATH: path.join(tmp, 'database.sqlite'),
    UPLOAD_DIR: path.join(tmp, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(tmp, 'media-archive'),
    AUTH_TRANSPORT: mode,
    AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true',
    ...extra
  }
  return { tmp, env }
}

export async function startHttpsTestServer({ root = ROOT, mode = 'cookie', port = 0, env: envOverride, certDir } = {}) {
  const certWorkspace = certDir || fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r41-cert-'))
  const certs = generateLocalhostCert(certWorkspace)
  const isolated = prepareIsolatedEnv({ root, mode, extra: envOverride || {} })
  const env = isolated.env
  for (const [k, v] of Object.entries(env)) process.env[k] = v

  const appModule = await import(pathToFileURL(path.join(root, 'server/src/app.js')).href)
  const { assertSecurityConfig } = await import(pathToFileURL(path.join(root, 'server/src/config/env.js')).href)
  const { initDatabase } = await import(pathToFileURL(path.join(root, 'server/src/models/database.js')).href)
  assertSecurityConfig()
  await initDatabase()
  const app = appModule.createApp({ env })
  const server = https.createServer({ key: certs.key, cert: certs.cert }, app)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, resolve)
  })
  const actualPort = server.address().port
  const base = `https://localhost:${actualPort}`
  const handle = {
    server,
    base,
    origin: base,
    port: actualPort,
    mode,
    tmp: isolated.tmp,
    certDir: certWorkspace,
    certs,
    env,
    closed: false,
    async close() {
      if (handle.closed) return
      handle.closed = true
      await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections?.()
      })
      openHttpsServers.delete(handle)
      if (openHttpsServers.size > 0) {
        // 同进程其他测试服务仍在运行并共享数据库/实例锁：延后删除临时目录，绝不提前删除活动锁目录
        deferredTmpDirs.push(isolated.tmp)
        return
      }
      // 先正常关闭数据库并释放实例锁，再删除临时目录；释放失败会抛错并保留锁目录供排查
      await closeDatabaseAndReleaseLock(root)
      for (const dir of [...deferredTmpDirs.splice(0), isolated.tmp]) {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
      }
    }
  }
  openHttpsServers.add(handle)
  return handle
}

export function parseSetCookies(response) {
  const raw = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie')].filter(Boolean)
  return raw.map(line => {
    const parts = String(line).split(';').map(p => p.trim())
    const eq = parts[0].indexOf('=')
    return {
      name: eq > 0 ? parts[0].slice(0, eq) : parts[0],
      value: eq > 0 ? parts[0].slice(eq + 1) : '',
      attributes: parts.slice(1),
      raw: String(line)
    }
  })
}
