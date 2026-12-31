import express from 'express'
import { getDatabase } from '../models/database.js'
import { createAuthGuard } from './auth.js'
import { writeFamilyDataPersisted, FAMILY_HOME_COVER_KEY, isReservedInterviewKey } from '../services/familyData.js'

/**
 * 家庭数据同步接口
 *
 * 作用域是「家庭」而不是「用户」：同一家人的所有账号读写同一份数据，
 * 这也是 FamilyVault 与普通单机记事应用的根本区别。
 *
 * 冲突策略：每个 key 带一个 version（写入时生成）。
 * 客户端提交时必须带 baseVersion 与 expectedFamilyId：
 *   - baseVersion 与当前不一致或缺失 → 409 版本冲突；
 *   - expectedFamilyId 与 JWT 对应用户当前 membership 的家庭不一致 → 409 family-scope-mismatch。
 * 注意：expectedFamilyId 不是授权依据，真正的家庭归属永远来自服务端 membership。
 */

function queryOne(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    stmt.bind(params)
    if (stmt.step()) return stmt.getAsObject()
    return null
  } finally {
    stmt.free()
  }
}

function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql)
  const rows = []
  try {
    stmt.bind(params)
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

/**
 * 路由工厂：默认使用生产数据库与原子落盘驱动；
 * 测试可注入内存数据库与 persistenceOptions.save（故障注入），验证真实 HTTP 层
 * 不会在写盘失败时返回成功。
 */
export function createDataRouter(deps = {}) {
  const resolveDb = deps.getDatabase || getDatabase
  const persistenceOptions = deps.persistenceOptions || {}
  const router = express.Router()
  const requireAuth = createAuthGuard(resolveDb, { transport: deps.authTransport })

  router.use(requireAuth)

  /** 中间件：解析当前用户的家庭，未归属家庭则明确报错 */
  function requireFamily(req, res, next) {
    resolveDb()
      .then((db) => {
        const membership = queryOne(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [
          Number(req.user.sub)
        ])
        if (!membership) {
          return res.status(409).json({ success: false, message: '账号还没有归属家庭，请重新登录' })
        }
        req.db = db
        // 真实家庭归属只取认证用户的当前 membership，绝不采信请求体中的任何家庭字段
        req.familyId = Number(membership.family_id)
        return next()
      })
      .catch(next)
  }

  router.use(requireFamily)

  /**
   * 第三十五阶段：数据写入必须是 application/json（UTF-8）。
   * 防止用 text/plain 等错误 Content-Type 绕过 JSON 请求体大小解析与校验：
   * 解析器会跳过非 JSON 请求体，若继续进入写入逻辑会得到空对象或被误解的载荷。
   */
  function requireJsonContentType(req, res, next) {
    const raw = String(req.headers['content-type'] || '')
    const mime = raw.split(';')[0].trim().toLowerCase()
    if (mime !== 'application/json') {
      return res.status(415).json({
        success: false,
        reason: 'unsupported-media-type',
        message: '数据写入请求必须使用 Content-Type: application/json'
      })
    }
    return next()
  }

  /** 全量拉取：登录后启动时一次拿全，作为本地缓存的权威来源 */
  router.get('/', async (req, res) => {
    try {
      const rows = queryAll(req.db, 'SELECT * FROM family_data WHERE family_id = ?', [req.familyId])
      const data = {}
      for (const row of rows) {
        if(row.data_key === FAMILY_HOME_COVER_KEY || isReservedInterviewKey(row.data_key)) continue
        let parsed = null
        try {
          parsed = row.value === null ? null : JSON.parse(row.value)
        } catch {
          parsed = null
        }
        data[row.data_key] = { value: parsed, version: row.version, updatedAt: row.updated_at }
      }
      // familyId 是客户端按家庭隔离本地缓存的依据，必须随响应返回
      return res.json({ success: true, data, familyId: req.familyId })
    } catch (error) {
      console.error('read all data failed:', error)
      return res.status(500).json({ success: false, message: '读取失败' })
    }
  })

  /** 读取单条 */
  router.get('/:key', async (req, res) => {
    try {
      if(req.params.key===FAMILY_HOME_COVER_KEY||isReservedInterviewKey(req.params.key))return res.status(404).json({success:false,message:'数据键不存在'})
      const row = queryOne(
        req.db,
        'SELECT * FROM family_data WHERE family_id = ? AND data_key = ?',
        [req.familyId, req.params.key]
      )
      if (!row) return res.json({ success: true, data: null, version: null })
      return res.json({
        success: true,
        data: row.value === null ? null : JSON.parse(row.value),
        version: row.version,
        updatedAt: row.updated_at
      })
    } catch (error) {
      console.error('read data failed:', error)
      return res.status(500).json({ success: false, message: '读取失败' })
    }
  })

  /** 写入单条（带家庭作用域一致性校验与版本校验的 upsert） */
  router.put('/:key', requireJsonContentType, async (req, res) => {
    try {
      const result = writeFamilyDataPersisted(req.db, {
        // req.familyId 由 requireFamily 从 JWT 用户当前 membership 解析
        familyId: req.familyId,
        userId: Number(req.user.sub),
        key: req.params.key,
        body: req.body
      }, persistenceOptions)

      // 409 冲突 / 400 / 413 原样返回；200 仅在原子落盘成功后返回；
      // 写盘失败已回滚并返回 503 persistence-failed（不返回虚假成功）。
      return res.status(result.status).json(result.body)
    } catch (error) {
      console.error('write data failed:', error)
      return res.status(500).json({ success: false, message: '保存失败' })
    }
  })

  return router
}

const router = createDataRouter()

export default router
