// 必须先加载环境配置（side-effect），确保后续任何路由模块读取环境变量之前 .env 已就绪
import './config/env.js'
import express from 'express'
import cors from 'cors'
import path from 'path'
import fs from 'fs'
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
import { initDatabase } from './models/database.js'
import { assertSecurityConfig } from './config/env.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export function createApp() {
  const app = express()

  // Middleware
  app.use(cors())
  app.use(express.json())
  app.use(express.urlencoded({ extended: true }))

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

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      version: '1.0.0'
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
  app.use((err, req, res, next) => {
    console.error('Error:', err)
    res.status(err.status || 500).json({
      error: err.message || 'Internal Server Error'
    })
  })

  return app
}

const app = createApp()

export async function startServer(port = process.env.PORT || 3000) {
  // 启动门禁：生产环境缺失/弱 JWT_SECRET 或 MEDIA_SECRET 时拒绝启动
  assertSecurityConfig()
  // Initialize database
  await initDatabase()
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
