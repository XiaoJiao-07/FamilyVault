// 必须先加载环境配置（side-effect），确保后续任何路由模块读取环境变量之前 .env 已就绪
import './config/env.js'
import express from 'express'
import cors from 'cors'
import path from 'path'
import fs from 'fs'
import crypto from 'crypto'
import { fileURLToPath } from 'url'

// Import routes
import authRoutes from './routes/auth.js'
import dataRoutes from './routes/data.js'
import familyRoutes from './routes/family.js'
import interviewRoutes from './routes/interview.js'
import graphRoutes from './routes/graph.js'
import capsuleRoutes from './routes/capsule.js'
import uploadRoutes from './routes/upload.js'
import geoRoutes from './routes/geo.js'

// Import database
import { initDatabase, getPersistenceState } from './models/database.js'
import { assertSecurityConfig } from './config/env.js'
import { resolveAuthTransportConfig } from './config/authTransport.js'
import { resolveTrustProxy, buildCorsOptions } from './config/httpPolicy.js'
import { enforceRuntimeDataGate } from './utils/runtimeDataGate.js'
import { MAX_JSON_BODY_BYTES, MAX_URLENCODED_BODY_BYTES, BODY_LIMIT_MESSAGES } from './config/limits.js'
import { buildContentSecurityPolicy, CSP_HEADER } from './config/csp.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export function createApp(options = {}) {
  const app = express()
  const env = options.env || process.env
  // 第四十阶段：认证传输配置 fail-fast 校验（非法模式/生产未验收 Cookie 模式/生产关闭 Secure 拒绝创建应用）；
  // 结果挂到 app.locals，路由守卫按请求读取，确保隔离测试可注入独立配置。
  const authTransportConfig = resolveAuthTransportConfig(env)
  app.locals.familyvaultAuthEnv = env
  app.locals.authTransportConfig = authTransportConfig
  const trustProxy = options.trustProxy !== undefined
    ? options.trustProxy
    : resolveTrustProxy(env.TRUST_PROXY)

  // 第十九阶段 P1/P2：只信任显式配置的反向代理；CORS 改为明确来源白名单（不使用默认通配）
  app.set('trust proxy', trustProxy)
  app.use(cors(options.corsOptions || buildCorsOptions(env, options.corsExtraOrigins ? { extraOrigins: options.corsExtraOrigins } : {})))
  // 第三十六阶段：服务端 HTTP 响应头统一 CSP（优先于 meta 标签，不受 HTML 缓存影响）。
  // 内联 polyfill 脚本使用精确 SHA-256 hash 放行，不放行 unsafe-eval，脚本不使用 unsafe-inline。
  const cspPolicy = options.cspPolicy || buildContentSecurityPolicy()
  app.use((req, res, next) => {
    res.setHeader(CSP_HEADER, cspPolicy)
    next()
  })
  // 第三十五阶段：统一且有明确上限的请求体契约（见 config/limits.js 与 docs/API_DATA_LIMITS.md）
  // - JSON 4MiB 外层上限：单个家庭数据值业务上限 2MiB（为 JSON 字符串最坏 2 倍转义膨胀预留）；
  // - 压缩请求（gzip/deflate）由解析器解压后按解压字节数受同一上限约束，不能靠压缩绕过；未知编码 415；
  // - 错误 Content-Type 不会被解析为 JSON，数据写入路由另行 415 拒绝；
  // - 不采用无限制放大：任何超过上限的请求在解析阶段 413，不进入业务与数据库。
  app.use(express.json({ limit: MAX_JSON_BODY_BYTES, strict: true, inflate: true }))
  app.use(express.urlencoded({ extended: true, limit: MAX_URLENCODED_BODY_BYTES }))

  // 媒体文件不再公开暴露：统一走 /api/upload 的签名校验访问（见 routes/upload.js）

  // Routes
  app.use('/api/auth', authRoutes)
  app.use('/api/data', dataRoutes)
  app.use('/api/family', familyRoutes)
  app.use('/api/interview', interviewRoutes)
  // 旧 graph/capsule 接口已下线（统一返回 410 Gone，不执行任何数据库/SQL 操作）
  app.use('/api/graph', graphRoutes)
  app.use('/api/capsule', capsuleRoutes)
  app.use('/api/upload', uploadRoutes)
  app.use('/api/geo', geoRoutes)

  // Health check：健康状态必须反映持久化健康与只读降级（第三十五阶段）
  // - 正常：200 {status:'ok', persistence:{healthy:true, degraded:false,...}}
  // - 最近写盘失败或进入只读降级：503 {status:'degraded', ...}，Docker HEALTHCHECK 据此将容器标记为 unhealthy
  app.get('/api/health', (req, res) => {
    const ps = getPersistenceState()
    const healthy = ps.healthy === true && ps.degraded !== true
    res.set('Cache-Control', 'no-store')
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      version: '1.0.0',
      persistence: {
        healthy: ps.healthy === true,
        degraded: ps.degraded === true,
        failureCount: ps.failureCount,
        lastSuccessAt: ps.lastSuccessAt || null,
        lastFailureAt: ps.lastFailureAt || null
      }
    })
  })

  // Staging 实例身份端点（仅当由 scripts/staging.mjs 启动并注入实例 token 时启用）：
  // 用实例 token 对 [nonce, pid, entry, execPath, releaseId, root] 做 HMAC-SHA256，
  // 供停止/清理脚本验证 PID 对应的进程确实持有本次 staging 实例身份；仅允许本机回环访问。
  app.get('/api/staging/identity', (req, res) => {
    const token = String(process.env.FAMILYVAULT_STAGING_INSTANCE_TOKEN || '')
    const releaseId = String(process.env.FAMILYVAULT_STAGING_RELEASE_ID || '')
    const root = String(process.env.FAMILYVAULT_STAGING_ROOT || '')
    if (!token || !releaseId || !root) return res.status(404).json({ error: 'Not Found' })
    const remote = String(req.socket?.remoteAddress || '')
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
    if (!isLoopback) return res.status(403).json({ error: 'Forbidden' })
    const nonce = String(req.query?.nonce || '')
    if (!/^[a-f0-9]{16,128}$/.test(nonce)) return res.status(400).json({ error: 'Invalid nonce' })
    const entry = process.argv[1] || ''
    const execPath = process.execPath || ''
    const proof = crypto
      .createHmac('sha256', token)
      .update(JSON.stringify([nonce, process.pid, entry, execPath, releaseId, root]))
      .digest('hex')
    res.set('Cache-Control', 'no-store')
    res.json({
      service: 'familyvault-staging',
      nonce,
      pid: process.pid,
      entry,
      execPath,
      releaseId,
      root,
      proof
    })
  })

  // 生产环境：单端口托管前端构建产物（Docker / 一体化部署）
  const clientDist = path.join(__dirname, '../../client/dist')
  if (fs.existsSync(path.join(clientDist, 'index.html'))) {
    // 带 hash 的静态资源可长缓存；index.html 禁止缓存，
    // 否则发版后浏览器拿旧 html 引用已删除的 chunk，动态导入报错
    app.use(express.static(clientDist, {
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
        } else {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
        }
      }
    }))
    // SPA fallback：非 /api 路由一律回 index.html（对不存在的资源不缓存）
    app.get(/^\/(?!api\/|uploads\/).*/, (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
      res.sendFile(path.join(clientDist, 'index.html'))
    })
  }

  // Error handling middleware
  // 第三十五阶段：请求体边界错误显式分类（413/415/400），不进入业务与数据库；其余错误保持原样
  app.use((err, req, res, next) => {
    const type = err && err.type
    if (type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({
        success: false,
        reason: 'payload-too-large',
        message: BODY_LIMIT_MESSAGES.bodyTooLarge,
        error: BODY_LIMIT_MESSAGES.bodyTooLarge
      })
    }
    if (type === 'encoding.unsupported') {
      return res.status(415).json({ success: false, reason: 'unsupported-content-encoding', message: '不支持的请求体压缩编码' })
    }
    if (type === 'charset.unsupported') {
      return res.status(415).json({ success: false, reason: 'unsupported-charset', message: '不支持的请求体字符集，请使用 UTF-8' })
    }
    if (type === 'entity.parse.failed') {
      return res.status(400).json({ success: false, reason: 'invalid-json', message: '请求体不是有效的 JSON' })
    }
    console.error('Error:', err)
    res.status(err.status || 500).json({
      error: err.message || 'Internal Server Error'
    })
  })

  return app
}

const app = createApp()

export async function startServer(port = process.env.PORT || 3000) {
  // 第三十二阶段：启动期身份/数据权限门禁（Docker 镜像默认开启），
  // 即使入口脚本被 --entrypoint 绕过也不得降级为 root/错误身份/错误数据权限运行。
  const gate = await enforceRuntimeDataGate()
  if (!gate.ok) {
    console.error(JSON.stringify({
      code: gate.code,
      message: '启动期数据权限门禁拒绝启动（不能绕过入口脚本以 root、错误身份或错误数据目录权限运行服务）',
      uid: gate.uid,
      gid: gate.gid,
      failures: gate.failures
    }))
    throw new Error(gate.code || 'FAMILYVAULT_DATA_PERMISSION')
  }
  // 启动门禁：生产环境缺失/弱 JWT_SECRET 或 MEDIA_SECRET 时拒绝启动
  assertSecurityConfig()
  // Initialize database
  await initDatabase()
  console.log('ℹ️ 部署模式：单实例（SQLite/sql.js 单写者）；不支持多副本/多实例共享同一数据库，详见运行手册第 14 节')
  return new Promise((resolve, reject) => {
    const server = app.listen(port, () => {
      console.log(`🚀 FamilyVault Server running on http://localhost:${port}`)
      console.log(`📝 Environment: ${process.env.NODE_ENV || 'development'}`)
      resolve(server)
    })
    server.on('error', reject)
  })
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === __filename
if (isMainModule) {
  startServer().catch((error) => {
    console.error('❌ FamilyVault 启动失败:', error.message || error)
    process.exit(1)
  })
}

export default app
