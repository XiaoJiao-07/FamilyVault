/**
 * 新 UI 使用正式业务层的接入方式（M05）。
 * 只复用既有正式实现，禁止第二套认证系统：
 * - 正式认证：client/src/utils/api.js（Cookie + Bearer 兼容、CSRF 双提交、
 *   401 会话归属校验、会话同步、隔离失败阻断 fail-closed）；
 * - 家庭隔离：所有写操作携带 expectedFamilyId，服务端按 family_id 作用域校验；
 * - 媒体签名访问：mediaAPI.sign 换取短时签名 URL，不暴露物理路径；
 * - 本地存储与恢复：沿用 utils/storage.js 与 sessionGuard/sessionSync，
 *   新 UI 不新增家庭数据持久化（家庭数据只在内存，退出/切家庭清空）。
 * AI 采访、故事记录、家族图谱、时光胶囊、记忆地图、家族年轮、传家宝、
 * 家族档案等既有功能继续走原正式页面与数据层，本层不删除、不替换。
 */
import { authAPI, familyAPI, mediaAPI, dataAPI, apiRequest } from '@/utils/api.js'
import { albumsApi } from '@/services/albums.js'

export { authAPI, familyAPI, mediaAPI, dataAPI, apiRequest, albumsApi }

/**
 * 签名 URL 过期时重新换取（与原型 refreshMediaUrl 同一正式接口）。
 * M06 补修 P2-01：失败抛错而非吞成 null，调用方（signedImage guard）
 * 据此区分「刷新失败占位重试」与「旧请求失效静默丢弃」。
 */
export async function refreshMediaUrl(filename) {
  if (!filename) throw new Error('signed-url-no-filename')
  const res = await mediaAPI.sign([filename])
  if (res?.success && res.urls && res.urls[filename]) return res.urls[filename]
  throw new Error(res?.message || 'signed-url-refresh-failed')
}
