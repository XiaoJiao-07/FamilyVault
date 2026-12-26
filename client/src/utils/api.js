// API 工具 - 认证与数据同步（对接 /api/auth 与 /api/data）
import axios from 'axios'
import { getSharecode } from './sharecode.js'
import storage, { MAX_FAMILY_VALUE_BYTES, familyValueByteLength } from './storage.js'
import {
  clearSessionWithGuard,
  persistSessionUserSafely,
  TOKEN_KEY,
  USER_KEY
} from './sessionGuard.js'

const request = axios.create({
  baseURL: '/api',
  timeout: 15000,
  headers: { 'Content-Type': 'application/json' }
})

request.interceptors.request.use((config) => {
  // 【第三十七阶段】隔离阻断期间禁止通过 axios 发起家庭数据读写；
  // 认证/恢复端点（/auth/*、/family/archives 等）不受影响，保证阻断页可完成恢复。
  const url = String(config.url || '')
  const method = String(config.method || 'get').toLowerCase()
  if (storage.isIsolationBlocked() && (url.startsWith('/data') || url.startsWith('/upload'))) {
    const error = new Error('隔离阻断期间禁止家庭数据同步')
    error.code = 'isolation-blocked'
    error.isolationBlocked = true
    return Promise.reject(error)
  }
  const token = localStorage.getItem(TOKEN_KEY)
  if (token) {
    // X-Auth-Token：部分托管网关会改写 Authorization，自定义头可稳定透传
    config.headers['X-Auth-Token'] = token
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

function redirectToIsolation(reason = 'session-clear-failed') {
  try {
    if (typeof window !== 'undefined' && window.location) {
      window.location.replace(`/isolation-failure?reason=${encodeURIComponent(reason)}`)
    }
  } catch { /* 重定向失败时由路由守卫继续阻断 */ }
}

request.interceptors.response.use(
  (response) => response.data,
  (error) => {
    if (error.response?.status === 401) {
      const cleared = clearSession('unauthorized')
      error.__sessionCleared = cleared
      if (!cleared.ok) redirectToIsolation(cleared.reason || 'session-clear-failed')
    }
    return Promise.reject(error)
  }
)

/**
 * 【第五轮 P0-1】清理会话必须处理归档失败：
 * - 成功：旧作用域已归档，活动/用户/令牌已清除；
 * - 失败：只移除 token，保留旧作用域与 USER_KEY 供恢复；返回 ok=false，调用方不得假装成功。
 */
function clearSession(reason = 'logout') {
  return clearSessionWithGuard({ storage, storageImpl: localStorage, reason })
}

function makeIsolationError(result) {
  const error = new Error(result?.message || '旧账号本地缓存尚未安全归档')
  error.code = 'isolation-blocked'
  error.isolationBlocked = true
  error.reason = result?.reason || 'isolation-pending'
  error.detail = result
  return error
}

function saveSession({ token, user, reason = 'login' }) {
  const result = persistSessionUserSafely({
    storage,
    storageImpl: localStorage,
    token,
    user,
    reason
  })
  if (!result.ok) throw makeIsolationError(result)
  return result
}

function errorMessage(error, fallback) {
  return error.response?.data?.message || fallback
}

export const authAPI = {
  // 登录
  async login(username, password) {
    try {
      const data = await request.post('/auth/login', { username, password })
      saveSession({ token: data.token, user: data.user, reason: 'login' })
      return { success: true, user: data.user }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return {
          success: false,
          isolationBlocked: true,
          reason: error.reason,
          message: error.message
        }
      }
      return { success: false, message: errorMessage(error, '登录失败，请稍后重试') }
    }
  },

  // 注册（成功后直接返回 token，免二次登录）
  async register({ username, displayName, password, invitationCode }) {
    try {
      const data = await request.post('/auth/register', {
        username,
        displayName,
        password,
        invitationCode
      })
      saveSession({ token: data.token, user: data.user, reason: 'register' })
      return { success: true, user: data.user }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return {
          success: false,
          isolationBlocked: true,
          reason: error.reason,
          message: error.message
        }
      }
      return { success: false, message: errorMessage(error, '注册失败，请稍后重试') }
    }
  },

  // 登出
  async logout() {
    try {
      await request.post('/auth/logout')
    } catch {
      // 忽略网络异常；本地会话仍需按归档结果安全清理
    }
    const cleared = clearSession('logout')
    if (!cleared.ok) {
      return {
        success: false,
        isolationBlocked: true,
        reason: cleared.reason,
        message: cleared.message,
        tokenCleared: cleared.tokenCleared === true,
        blockPersisted: cleared.blockPersisted === true
      }
    }
    return { success: true, tokenCleared: true }
  },

  // 检查登录状态（不在这里覆盖本地用户；由路由守卫完成账号切换归档后再保存）
  async checkAuth() {
    if (!localStorage.getItem(TOKEN_KEY)) {
      return { loggedIn: false, isolationBlocked: storage.isIsolationBlocked() }
    }
    try {
      const data = await request.get('/auth/me')
      return { loggedIn: true, user: data.user }
    } catch (error) {
      if (error?.response?.status === 401) {
        // 401 响应拦截器已尝试清理；若清理/归档失败则不得继续进入业务页
        const cleared = error.__sessionCleared || clearSession('unauthorized')
        if (!cleared.ok) redirectToIsolation(cleared.reason || 'session-clear-failed')
        return {
          loggedIn: false,
          isolationBlocked: !cleared.ok || storage.isIsolationBlocked(),
          reason: cleared.ok ? null : cleared.reason
        }
      }
      // 网络中断 / 服务暂时不可用：不得因一次断网就清空本地会话或归档旧作用域。
      // 保留本地已知用户交由路由守卫的 hydrate 失败路径进入隔离恢复页（仍不渲染旧缓存数据），
      // 网络恢复后可在阻断页重试同步恢复。
      if (!error?.response) {
        let storedUser = null
        try {
          const raw = localStorage.getItem(USER_KEY)
          storedUser = raw ? JSON.parse(raw) : null
        } catch {
          storedUser = null
        }
        if (storedUser) {
          return { loggedIn: true, user: storedUser, networkError: true }
        }
      }
      const cleared = clearSession('auth-check-failed')
      return {
        loggedIn: false,
        isolationBlocked: !cleared.ok || storage.isIsolationBlocked(),
        reason: cleared.ok ? null : cleared.reason
      }
    }
  },

  // 生成邀请码
  async generateInvitationCode(maxUses = 1, expiresDays = 7) {
    try {
      const data = await request.post('/auth/invitation-codes', { maxUses, expiresDays })
      return { success: true, code: data.code, expiresAt: data.expiresAt }
    } catch (error) {
      return { success: false, message: errorMessage(error, '生成失败，请稍后重试') }
    }
  },

  // 获取当前用户信息（本地缓存，同步返回）
  getCurrentUser() {
    const userStr = localStorage.getItem(USER_KEY)
    if (!userStr) return null
    try {
      return JSON.parse(userStr)
    } catch {
      return null
    }
  },

  isLoggedIn() {
    return Boolean(localStorage.getItem(TOKEN_KEY))
  }
}

/** 【第三十七阶段】数据同步硬门禁：阻断状态、会话代数、Token 与家庭 ID 任一不一致即 fail-closed */
function syncGuard(token, fid, epoch) {
  if (storage.isIsolationBlocked()) return 'isolation-blocked'
  if (storage.sessionEpoch !== epoch || !token || localStorage.getItem(TOKEN_KEY) !== token) return 'session-invalidated'
  if (fid == null || storage.getActiveFamilyId() !== fid) return 'scope-changed'
  return null
}

function syncGuardMessage(reason) {
  if (reason === 'isolation-blocked') return '隔离阻断期间禁止家庭数据同步，请先完成隔离恢复与重新登录'
  if (reason === 'scope-changed') return '家庭作用域已变化，已停止同步'
  return '会话已变更，已停止同步'
}

// 数据同步 API
export const syncAPI = {
  async uploadData(key, value) {
    const token = localStorage.getItem(TOKEN_KEY)
    const fid = storage.getActiveFamilyId()
    const epoch = storage.sessionEpoch
    const guard = syncGuard(token, fid, epoch)
    if (guard) return { success: false, reason: guard, message: syncGuardMessage(guard) }
    if (familyValueByteLength(value) > MAX_FAMILY_VALUE_BYTES) {
      return { success: false, reason: 'payload-too-large', message: '数据过大：单个数据值序列化后不能超过 2MB' }
    }
    try {
      await request.put(`/data/${encodeURIComponent(key)}`, { value })
      const after = syncGuard(token, fid, epoch)
      if (after) return { success: false, reason: after, message: syncGuardMessage(after) }
      return { success: true }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return { success: false, reason: 'isolation-blocked', message: syncGuardMessage('isolation-blocked') }
      }
      return { success: false, message: errorMessage(error, '上传失败') }
    }
  },

  async downloadData(key) {
    const token = localStorage.getItem(TOKEN_KEY)
    const fid = storage.getActiveFamilyId()
    const epoch = storage.sessionEpoch
    const guard = syncGuard(token, fid, epoch)
    if (guard) return { success: false, reason: guard, message: syncGuardMessage(guard) }
    try {
      const data = await request.get(`/data/${encodeURIComponent(key)}`)
      const after = syncGuard(token, fid, epoch)
      if (after) return { success: false, reason: after, message: syncGuardMessage(after) }
      return { success: true, data: data.data }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return { success: false, reason: 'isolation-blocked', message: syncGuardMessage('isolation-blocked') }
      }
      return { success: false, message: errorMessage(error, '下载失败') }
    }
  },

  async syncAllData(localData) {
    const token = localStorage.getItem(TOKEN_KEY)
    const fid = storage.getActiveFamilyId()
    const epoch = storage.sessionEpoch
    const initial = syncGuard(token, fid, epoch)
    if (initial) return { success: false, reason: initial, message: syncGuardMessage(initial) }
    try {
      for (const [key, value] of Object.entries(localData)) {
        const guard = syncGuard(token, fid, epoch)
        if (guard) return { success: false, reason: guard, message: syncGuardMessage(guard) }
        if (familyValueByteLength(value) > MAX_FAMILY_VALUE_BYTES) {
          return { success: false, reason: 'payload-too-large', message: '数据过大：单个数据值序列化后不能超过 2MB' }
        }
        await request.put(`/data/${encodeURIComponent(key)}`, { value })
        const afterEach = syncGuard(token, fid, epoch)
        if (afterEach) return { success: false, reason: afterEach, message: syncGuardMessage(afterEach) }
      }
      return { success: true, remoteData: localData }
    } catch (error) {
      if (error?.code === 'isolation-blocked') {
        return { success: false, reason: 'isolation-blocked', message: syncGuardMessage('isolation-blocked') }
      }
      return { success: false, message: errorMessage(error, '同步失败') }
    }
  }
}

// 家庭空间（家人共享同一份家史库）
export const familyAPI = {
  async get() {
    try {
      const data = await request.get('/family')
      return { success: true, family: data.data, role: data.role }
    } catch (error) {
      return { success: false, message: errorMessage(error, '获取家庭信息失败') }
    }
  },

  async rename(name) {
    try {
      const data = await request.put('/family', { name })
      return { success: true, family: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, '改名失败') }
    }
  },

  async join(code, options = {}) {
    try {
      const data = await request.post('/family/join', {
        code,
        confirmArchive: options.confirmArchive === true
      })
      return {
        success: true,
        family: data.data,
        role: data.role,
        archivedFrom: data.archivedFrom ?? null
      }
    } catch (error) {
      return {
        success: false,
        message: errorMessage(error, '加入失败'),
        confirmationRequired: error.response?.data?.confirmationRequired === true,
        reason: error.response?.data?.confirmationRequired ? 'confirmation-required' : 'join-rejected'
      }
    }
  },

  /** 服务端家庭身份归档（旧家庭数据从未删除，这里只列摘要） */
  async archives() {
    try {
      const data = await request.get('/family/archives')
      return { success: true, archives: data.archives || [] }
    } catch (error) {
      return { success: false, message: errorMessage(error, '读取归档失败'), archives: [] }
    }
  },

  async restoreArchive(archiveId, options = {}) {
    try {
      const data = await request.post(`/family/archives/${archiveId}/restore`, {
        confirmArchive: options.confirmArchive === true
      })
      return { success: true, family: data.data, alreadyRestored: data.alreadyRestored }
    } catch (error) {
      return {
        success: false,
        message: errorMessage(error, '恢复失败'),
        confirmationRequired: error.response?.data?.confirmationRequired === true
      }
    }
  },

  async rotateInvite() {
    try {
      const data = await request.post('/family/invite/rotate')
      return { success: true, family: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, '重置邀请码失败') }
    }
  }
}

// AI 采访（服务端生成话题，未配置大模型时返回 demo 标记）
export const interviewAPI = {
  async status() {
    try {
      const data = await request.get('/interview/ai-status')
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, data: { mode: 'demo' }, message: errorMessage(error, '获取 AI 状态失败') }
    }
  },

  async opening(interviewee) {
    try {
      const data = await request.post('/interview/opening', { interviewee })
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, 'AI 暂时不可用') }
    }
  },

  async turn({ interviewee, history, userText }) {
    try {
      const data = await request.post('/interview/turn', { interviewee, history, userText })
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, 'AI 暂时不可用') }
    }
  }
}

// 媒体上传（家庭内可见，返回带签名的临时链接）
export const mediaAPI = {
  async uploadImage(file) {
    try {
      const form = new FormData()
      form.append('image', file)
      // 显式声明 multipart，避免实例默认的 application/json 破坏文件解析
      const data = await request.post('/upload/image', form, {
        headers: { 'Content-Type': 'multipart/form-data' }
      })
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, '上传失败') }
    }
  },

  async uploadAudio(file, duration = 0) {
    try {
      const form = new FormData()
      form.append('audio', file)
      form.append('duration', String(duration))
      // 服务端要用分享码拼出外部可访问的音频链接，交给语音识别
      form.append('sharecode', getSharecode())
      const data = await request.post('/upload/audio', form, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 60000
      })
      return { success: true, data: data.data }
    } catch (error) {
      return { success: false, message: errorMessage(error, '上传失败') }
    }
  },

  async sign(names) {
    try {
      const data = await request.get('/upload/sign', {
        params: { names: names.join(',') }
      })
      return { success: true, urls: data.urls, expiresIn: data.expiresIn }
    } catch (error) {
      return { success: false, urls: {}, message: errorMessage(error, '签名失败') }
    }
  }
}
