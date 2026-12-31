/**
 * 第四十九阶段（R49）：家庭共享相册后端接口（/api/albums）。
 *
 * - 全部接口先经 createAuthGuard 登录鉴权（复用 Bearer / Cookie / CSRF 既有保护；
 *   Cookie 认证的 POST/PATCH/DELETE 自动要求 Origin 白名单 + X-CSRF-Token 双提交）；
 * - 家庭归属与角色由服务层从当前登录用户的 family_memberships 实时解析，
 *   不信任客户端提交的 familyId / uploadedBy / role；
 * - 所有参数（albumId/itemId/mediaId/分页/字段）在服务层严格校验，失败返回统一错误体；
 * - 响应不返回服务器物理路径，仅返回短时签名媒体 URL（经既有 mediaAccess 会话绑定签名）。
 */

import express from 'express'
import { getDatabase } from '../models/database.js'
import { createAuthGuard } from './auth.js'
import {
  listAlbums,
  createAlbumPersisted,
  getAlbum,
  updateAlbumPersisted,
  deleteAlbumPersisted,
  restoreAlbumPersisted,
  listAlbumPhotos,
  listFamilyPhotos,
  addAlbumPhotoPersisted,
  removeAlbumPhotoPersisted,
  restoreAlbumPhotoPersisted,
  setAlbumCoverPersisted,
  getAlbumTrash,
  setPhotoFavoritePersisted,
  getFamilyHomeCover,
  setFamilyHomeCoverPersisted
} from '../services/albums.js'

function plainBody(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

export function createAlbumRouter(deps = {}) {
  const resolveDb = deps.getDatabase || getDatabase
  const persistenceOptions = deps.persistenceOptions || {}
  const requireAuth = createAuthGuard(resolveDb, { transport: deps.authTransport })
  const router = express.Router()

  router.use(requireAuth)

  const ctxOf = (req) => ({
    userId: Number(req.user?.sub),
    sessionId: req.user?.sid
  })

  const send = (res, result) => res.status(result.status).json(result.body)

  const handle = (handler) => async (req, res) => {
    try {
      const db = await resolveDb()
      const result = await handler(db, req)
      return send(res, result)
    } catch (error) {
      console.error('album route error:', error?.message || error)
      return res.status(500).json({
        success: false,
        reason: 'internal-error',
        message: '操作失败，请稍后重试'
      })
    }
  }

  /** 1. 获取当前家庭共享相册列表 */
  router.get('/', handle((db, req) => listAlbums(db, {
    ...ctxOf(req),
    page: req.query.page,
    pageSize: req.query.pageSize,
    expectedFamilyId: req.query.expectedFamilyId
  })))

  /** 2. 创建家庭共享相册 */
  router.post('/', handle((db, req) => {
    const body = plainBody(req.body)
    return createAlbumPersisted(db, {
      ...ctxOf(req),
      name: body.name,
      description: body.description,
      expectedFamilyId: body.expectedFamilyId
    }, persistenceOptions)
  }))

  /** 12. 获取有权限查看的回收站内容（必须声明在 /:albumId 之前） */
  router.get('/trash', handle((db, req) => getAlbumTrash(db, {
    ...ctxOf(req),
    page: req.query.page,
    pageSize: req.query.pageSize,
    expectedFamilyId: req.query.expectedFamilyId
  })))

  /** 12.1（R51.1）家庭级全部照片：跨相册分页、按媒体去重、保留相册关联（必须声明在 /:albumId 之前） */
  router.get('/photos', handle((db, req) => listFamilyPhotos(db, {
    ...ctxOf(req),
    page: req.query.page,
    pageSize: req.query.pageSize,
    sort: req.query.sort,
    favoriteOnly: req.query.favoriteOnly,
    expectedFamilyId: req.query.expectedFamilyId
  })))

  router.put('/photos/:mediaId/favorite', handle((db,req)=>{
    const body=plainBody(req.body)
    return setPhotoFavoritePersisted(db,{...ctxOf(req),mediaId:req.params.mediaId,expectedFamilyId:body.expectedFamilyId,favorite:body.favorite},persistenceOptions)
  }))

  router.get('/home-cover',handle((db,req)=>getFamilyHomeCover(db,{...ctxOf(req),expectedFamilyId:req.query.expectedFamilyId})))
  router.put('/home-cover',handle((db,req)=>{
    const body=plainBody(req.body)
    return setFamilyHomeCoverPersisted(db,{...ctxOf(req),expectedFamilyId:body.expectedFamilyId,
      baseVersion:body.baseVersion,mediaId:body.mediaId,position:body.position},persistenceOptions)
  }))

  /** 3. 获取相册详情 */
  router.get('/:albumId', handle((db, req) => getAlbum(db, {
    ...ctxOf(req),
    albumId: req.params.albumId
  })))

  /** 4. 修改相册名称/描述（乐观锁 baseVersion） */
  router.patch('/:albumId', handle((db, req) => {
    const body = plainBody(req.body)
    const params = {
      ...ctxOf(req),
      albumId: req.params.albumId,
      baseVersion: body.baseVersion,
      expectedFamilyId: body.expectedFamilyId,
      sessionId: ctxOf(req).sessionId
    }
    if (Object.prototype.hasOwnProperty.call(body, 'name')) params.name = body.name
    if (Object.prototype.hasOwnProperty.call(body, 'description')) params.description = body.description
    return updateAlbumPersisted(db, params, persistenceOptions)
  }))

  /** 5. 删除相册（仅 owner；软删除） */
  router.delete('/:albumId', handle((db, req) => {
    const body = plainBody(req.body)
    return deleteAlbumPersisted(db, {
      ...ctxOf(req),
      albumId: req.params.albumId,
      baseVersion: body.baseVersion,
      expectedFamilyId: body.expectedFamilyId
    }, persistenceOptions)
  }))

  /** 6. 恢复相册（仅 owner；重新校验 membership/家庭归属） */
  router.post('/:albumId/restore', handle((db, req) => {
    const body = plainBody(req.body)
    return restoreAlbumPersisted(db, {
      ...ctxOf(req),
      albumId: req.params.albumId,
      expectedFamilyId: body.expectedFamilyId
    }, persistenceOptions)
  }))

  /** 7. 获取相册照片列表（分页 + 排序白名单） */
  router.get('/:albumId/photos', handle((db, req) => listAlbumPhotos(db, {
    ...ctxOf(req),
    albumId: req.params.albumId,
    page: req.query.page,
    pageSize: req.query.pageSize,
    sort: req.query.sort,
    expectedFamilyId: req.query.expectedFamilyId
  })))

  /** 8. 添加已有同家庭媒体照片 */
  router.post('/:albumId/photos', handle((db, req) => {
    const body = plainBody(req.body)
    return addAlbumPhotoPersisted(db, {
      ...ctxOf(req),
      albumId: req.params.albumId,
      mediaId: body.mediaId,
      capturedAt: body.capturedAt,
      expectedFamilyId: body.expectedFamilyId
    }, persistenceOptions)
  }))

  /** 9. 移除相册照片（软删除；同时清理封面引用） */
  router.delete('/:albumId/photos/:itemId', handle((db, req) => {
    const body = plainBody(req.body)
    return removeAlbumPhotoPersisted(db, {
      ...ctxOf(req),
      albumId: req.params.albumId,
      itemId: req.params.itemId,
      baseVersion: body.baseVersion,
      expectedFamilyId: body.expectedFamilyId
    }, persistenceOptions)
  }))

  /** 10. 恢复相册照片 */
  router.post('/:albumId/photos/:itemId/restore', handle((db, req) => {
    const body = plainBody(req.body)
    return restoreAlbumPhotoPersisted(db, {
      ...ctxOf(req),
      albumId: req.params.albumId,
      itemId: req.params.itemId,
      expectedFamilyId: body.expectedFamilyId
    }, persistenceOptions)
  }))

  /** 11. 设置/清空相册封面（乐观锁 baseVersion） */
  router.patch('/:albumId/cover', handle((db, req) => {
    const body = plainBody(req.body)
    const params = {
      ...ctxOf(req),
      albumId: req.params.albumId,
      baseVersion: body.baseVersion,
      expectedFamilyId: body.expectedFamilyId
    }
    if (Object.prototype.hasOwnProperty.call(body, 'mediaId')) params.mediaId = body.mediaId
    return setAlbumCoverPersisted(db, params, persistenceOptions)
  }))

  return router
}

const router = createAlbumRouter()

export default router
