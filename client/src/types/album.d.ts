// 第四十九阶段（R49）：家庭共享相册前端数据类型定义（仅供编辑器类型提示与下一阶段 UI 接入使用）
// 与 server/src/services/albums.js 的实际响应字段保持一致。

export interface AlbumUser {
  id: number
  username: string
  displayName: string
}

export interface AlbumCover {
  mediaId: number
  filename: string
  mimeType: string | null
  size: number | null
  sha256: string | null
  /** 短时签名媒体 URL（禁用公开静态路径，不包含服务器物理路径） */
  url: string | null
}

export interface Album {
  id: number
  familyId: number
  name: string
  description: string
  cover: AlbumCover | null
  createdBy: AlbumUser
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  /** 乐观锁版本；修改相册与设置封面必须回传 baseVersion */
  version: number
  itemCount: number
}

export interface AlbumMedia {
  id: number
  filename: string
  originalName: string
  mimeType: string
  size: number | null
  sha256: string | null
  kind: string
  createdAt: string | null
  url: string | null
}

export interface AlbumItem {
  id: number
  familyId: number
  albumId: number
  mediaId: number
  capturedAt: string | null
  addedAt: string
  sortOrder: number
  deletedAt: string | null
  version: number
  uploadedBy: AlbumUser
  media: AlbumMedia
}

export interface AlbumPagination {
  page: number
  pageSize: number
  total: number
}

export interface AlbumListResponse {
  success: true
  data: Album[]
  familyId: number
  pagination: AlbumPagination
}

export type AlbumSort = 'captured_desc' | 'captured_asc' | 'added_desc' | 'added_asc'

export interface AlbumPhotosResponse {
  success: true
  data: AlbumItem[]
  familyId: number
  albumId: number
  sort: AlbumSort
  pagination: AlbumPagination
}

export interface AlbumTrashResponse {
  success: true
  data: {
    albums: Album[]
    items: AlbumItem[]
  }
  familyId: number
  pagination: {
    page: number
    pageSize: number
    albumTotal: number
    itemTotal: number
  }
}

export interface ApiErrorBody {
  success: false
  reason?: string
  message: string
  conflict?: boolean
  currentVersion?: number
}
