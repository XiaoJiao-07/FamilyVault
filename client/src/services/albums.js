// 第四十九阶段（R49）：家庭共享相册 API 客户端封装
// 复用 utils/api.js 的受保护请求实例：自动携带 Bearer/Cookie + CSRF、401 会话归属校验与隔离阻断门禁。
// 说明：本阶段仅提供 API 封装、类型定义与最小化开发验证入口，不包含正式 UI（正式界面在下一阶段设计与评审）。
//
// @typedef {Object} AlbumCover
// @property {number} mediaId
// @property {string} filename
// @property {string|null} mimeType
// @property {number|null} size
// @property {string|null} sha256
// @property {string|null} url  短时签名媒体 URL（不返回服务器物理路径）
//
// @typedef {Object} AlbumUser
// @property {number} id
// @property {string} username
// @property {string} displayName
//
// @typedef {Object} Album
// @property {number} id
// @property {number} familyId
// @property {string} name
// @property {string} description
// @property {AlbumCover|null} cover
// @property {AlbumUser} createdBy
// @property {string} createdAt
// @property {string} updatedAt
// @property {string|null} deletedAt
// @property {number} version  乐观锁版本，修改相册/设置封面时必须作为 baseVersion 回传
// @property {number} itemCount
//
// @typedef {Object} AlbumMedia
// @property {number} id
// @property {string} filename
// @property {string} originalName
// @property {string} mimeType
// @property {number|null} size
// @property {string|null} sha256
// @property {string} kind
// @property {string|null} createdAt
// @property {string|null} url
//
// @typedef {Object} AlbumItem
// @property {number} id
// @property {number} familyId
// @property {number} albumId
// @property {number} mediaId
// @property {string|null} capturedAt
// @property {string} addedAt
// @property {number} sortOrder
// @property {string|null} deletedAt
// @property {number} version
// @property {AlbumUser} uploadedBy
// @property {AlbumMedia} media
//
// @typedef {Object} Pagination
// @property {number} page
// @property {number} pageSize
// @property {number} total
//
// @typedef {Object} AlbumListResponse
// @property {boolean} success
// @property {Album[]} data
// @property {number} familyId
// @property {Pagination} pagination
//
// @typedef {Object} AlbumPhotosResponse
// @property {boolean} success
// @property {AlbumItem[]} data
// @property {number} familyId
// @property {number} albumId
// @property {string} sort
// @property {Pagination} pagination

import { apiRequest as request } from '../utils/api.js'

function albumPath(albumId) {
  return `/albums/${encodeURIComponent(String(albumId))}`
}

function itemPath(albumId, itemId) {
  return `${albumPath(albumId)}/photos/${encodeURIComponent(String(itemId))}`
}

/** 列表分页参数统一只传 page/pageSize，非法值由服务端返回 400 */
function pickPaging(params = {}) {
  const query = {}
  if (params.page !== undefined) query.page = params.page
  if (params.pageSize !== undefined) query.pageSize = params.pageSize
  // M06 补修 P1-02：读接口同样透传 expectedFamilyId，服务端不一致时 409 拒绝
  if (params.expectedFamilyId !== undefined) query.expectedFamilyId = params.expectedFamilyId
  return query
}

/** R51.1：可选的取消信号（AbortSignal）透传；不传时行为与此前完全一致 */
function pickOptions(options = {}) {
  return options && options.signal ? { signal: options.signal } : {}
}

export const albumsApi = {
  /** 1. 获取当前家庭共享相册列表（分页） @returns {Promise<import('axios').AxiosResponse<AlbumListResponse>>} */
  listAlbums(params = {}, options = {}) {
    return request.get('/albums', { params: pickPaging(params), ...pickOptions(options) })
  },

  /** 2. 创建家庭共享相册 */
  createAlbum(payload = {}) {
    return request.post('/albums', {
      name: payload.name,
      description: payload.description,
      expectedFamilyId: payload.expectedFamilyId
    })
  },

  /** 3. 获取相册详情 */
  getAlbum(albumId) {
    return request.get(albumPath(albumId))
  },

  /** 4. 修改相册名称/描述（必须携带 baseVersion） */
  updateAlbum(albumId, payload = {}) {
    const body = { baseVersion: payload.baseVersion }
    if (Object.prototype.hasOwnProperty.call(payload, 'name')) body.name = payload.name
    if (Object.prototype.hasOwnProperty.call(payload, 'description')) body.description = payload.description
    if (payload.expectedFamilyId !== undefined) body.expectedFamilyId = payload.expectedFamilyId
    return request.patch(albumPath(albumId), body)
  },

  /** 5. 删除相册（软删除；仅家庭拥有者） */
  deleteAlbum(albumId, payload = {}) {
    const body = {}
    if (payload.baseVersion !== undefined) body.baseVersion = payload.baseVersion
    if (payload.expectedFamilyId !== undefined) body.expectedFamilyId = payload.expectedFamilyId
    return request.delete(albumPath(albumId), { data: body })
  },

  /** 6. 从回收站恢复相册（仅家庭拥有者；expectedFamilyId 透传服务端作用域校验） */
  restoreAlbum(albumId, payload = {}) {
    const body = {}
    if (payload.expectedFamilyId !== undefined) body.expectedFamilyId = payload.expectedFamilyId
    return request.post(`${albumPath(albumId)}/restore`, body)
  },

  /** 7. 获取相册照片列表（分页 + sort: captured_desc|captured_asc|added_desc|added_asc） */
  listAlbumPhotos(albumId, params = {}, options = {}) {
    const query = pickPaging(params)
    if (params.sort !== undefined) query.sort = params.sort
    return request.get(`${albumPath(albumId)}/photos`, { params: query, ...pickOptions(options) })
  },

  /**
   * 7.1（R51.1）家庭级全部照片（跨相册分页）：同一媒体只返回一条并按媒体去重，
   * albums[] 保留全部相册关联；sort 支持 added_desc | added_asc。
   */
  listFamilyPhotos(params = {}, options = {}) {
    const query = pickPaging(params)
    if (params.sort !== undefined) query.sort = params.sort
    return request.get('/albums/photos', { params: query, ...pickOptions(options) })
  },

  /** 8. 添加已有同家庭媒体照片（可选 capturedAt ISO 时间） */
  addAlbumPhoto(albumId, payload = {}) {
    const body = { mediaId: payload.mediaId }
    if (payload.capturedAt !== undefined) body.capturedAt = payload.capturedAt
    if (payload.expectedFamilyId !== undefined) body.expectedFamilyId = payload.expectedFamilyId
    return request.post(`${albumPath(albumId)}/photos`, body)
  },

  /** 9. 移除相册照片（软删除；普通成员仅可移除自己贡献的照片；封面被移除时服务端自动清空） */
  removeAlbumPhoto(albumId, itemId, payload = {}) {
    const body = {}
    if (payload.baseVersion !== undefined) body.baseVersion = payload.baseVersion
    if (payload.expectedFamilyId !== undefined) body.expectedFamilyId = payload.expectedFamilyId
    return request.delete(itemPath(albumId, itemId), { data: body })
  },

  /** 10. 恢复相册照片（expectedFamilyId 透传服务端作用域校验） */
  restoreAlbumPhoto(albumId, itemId, payload = {}) {
    const body = {}
    if (payload.expectedFamilyId !== undefined) body.expectedFamilyId = payload.expectedFamilyId
    return request.post(`${itemPath(albumId, itemId)}/restore`, body)
  },

  /** 11. 设置/清空相册封面（mediaId=null 清空；必须携带 baseVersion） */
  setAlbumCover(albumId, payload = {}) {
    const body = { mediaId: payload.mediaId, baseVersion: payload.baseVersion }
    if (payload.expectedFamilyId !== undefined) body.expectedFamilyId = payload.expectedFamilyId
    return request.patch(`${albumPath(albumId)}/cover`, body)
  },

  /** 12. 获取当前用户有权查看的回收站内容（owner 全部；普通成员仅自己创建/贡献的） */
  getAlbumTrash(params = {}, options = {}) {
    return request.get('/albums/trash', { params: pickPaging(params), ...pickOptions(options) })
  }
}

export default albumsApi
