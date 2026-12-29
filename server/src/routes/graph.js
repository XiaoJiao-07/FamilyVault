import express from 'express'

/**
 * 旧 /api/graph 接口已下线（第一阶段审计 P0-1：无认证、无家庭隔离）。
 *
 * 前端 GraphPage 使用 /api/data 的 family_data（按 family_id 隔离），
 * 不再调用本组接口。为避免继续暴露无认证数据面，所有路径统一返回 410 Gone，
 * 不导入数据库、不执行任何 SQL，也不再提供写入入口。
 * 如需恢复，必须重新提供认证 + 家庭归属校验 + 参数化 SQL。
 */
const router = express.Router()

router.use((req, res) => {
  res.status(410).json({
    success: false,
    reason: 'legacy-endpoint-disabled',
    message: '旧 /api/graph 接口已下线，请使用已鉴权的 /api/data 与 /api/family 接口'
  })
})

export default router
