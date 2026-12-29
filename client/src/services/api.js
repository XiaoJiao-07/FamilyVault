// 第三十九阶段：历史 API 封装统一复用 utils/api.js 的受保护请求实例（Token 绑定、401 归属校验、隔离阻断门禁），
// 不再单独创建绕过会话保护的 axios 实例。当前业务页面仅使用公开的 geoApi（/api/geo 无需登录）。
import { apiRequest as request } from '../utils/api.js'

/**
 * 采访相关 API（当前无业务调用方，保留兼容）
 */
export const interviewApi = {
  // 获取所有采访对象
  getInterviewees() {
    return request.get('/interview/interviewees')
  },

  // 创建采访对象
  createInterviewee(data) {
    return request.post('/interview/interviewees', data)
  },

  // 开始采访会话
  startSession(intervieweeId) {
    return request.post('/interview/sessions/start', { intervieweeId })
  },

  // 获取会话消息
  getSessionMessages(sessionId) {
    return request.get(`/interview/sessions/${sessionId}/messages`)
  },

  // 发送消息
  sendMessage(sessionId, data) {
    return request.post(`/interview/sessions/${sessionId}/messages`, data)
  },

  // 结束会话
  endSession(sessionId) {
    return request.post(`/interview/sessions/${sessionId}/end`)
  }
}

/**
 * 上传相关 API（当前无业务调用方，保留兼容）
 */
export const uploadApi = {
  // 上传音频并转文字
  uploadAudio(audioFile, duration) {
    const formData = new FormData()
    formData.append('audio', audioFile)
    formData.append('duration', duration)

    return request.post('/upload/audio', formData, {
      headers: {
        'Content-Type': 'multipart/form-data'
      },
      timeout: 120000 // 音频上传可能需要更长时间
    })
  },

  // 上传图片
  uploadImage(imageFile) {
    const formData = new FormData()
    formData.append('image', imageFile)

    return request.post('/upload/image', formData, {
      headers: {
        'Content-Type': 'multipart/form-data'
      }
    })
  }
}

/**
 * 地图相关 API（服务端公开接口，无需登录；仍经统一请求头与响应处理）
 */
export const geoApi = {
  // 地名 → 坐标（返回 WGS-84，前端负责转 GCJ-02）
  searchPlaces(q, opts = {}) {
    return request.get('/geo/search', {
      params: { q, limit: 6, lat: opts.lat, lng: opts.lng },
      timeout: 12000
    })
  },

  // 坐标 → 地址文字
  reverse(lat, lng) {
    return request.get('/geo/reverse', {
      params: { lat, lng },
      timeout: 12000
    })
  }
}

export default {
  interview: interviewApi,
  upload: uploadApi,
  geo: geoApi
}
