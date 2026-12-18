import axios from 'axios'

// 创建 axios 实例
const request = axios.create({
  baseURL: '/api',
  timeout: 60000,
  headers: {
    'Content-Type': 'application/json'
  }
})

// 响应拦截器
request.interceptors.response.use(
  response => {
    return response.data
  },
  error => {
    console.error('API 请求失败:', error)
    return Promise.reject(error)
  }
)

/**
 * 采访相关 API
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
 * 上传相关 API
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
 * 地图相关 API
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