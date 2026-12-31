/**
 * W14 体验/真实模式来源开关与隔离工具。
 * 体验模式仅使用 localStorage 的 yingqin-m12-demo-v1；
 * 真实模式仅使用 sessionStorage 的独立令牌键与独立草稿键，绝不读写体验模式数据。
 */
import { REAL_TOKEN_STORAGE_KEY } from './realApi.js'

export const REAL_DRAFT_STORAGE_KEY = 'yingqin-real-interview-draft-v1'
let mode = 'demo'

export function setActiveMode(next) {
  mode = next === 'real' ? 'real' : 'demo'
  return mode
}

export function getActiveMode() {
  return mode
}

export function hasRealSessionToken() {
  try {
    return Boolean(typeof sessionStorage !== 'undefined' && sessionStorage.getItem(REAL_TOKEN_STORAGE_KEY))
  } catch {
    return false
  }
}

export function clearRealSessionArtifacts() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(REAL_TOKEN_STORAGE_KEY)
      sessionStorage.removeItem(REAL_DRAFT_STORAGE_KEY)
    }
  } catch { /* 存储不可用时不阻断退出 */ }
}
