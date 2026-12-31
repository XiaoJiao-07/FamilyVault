/**
 * W14 体验/真实模式来源开关与隔离工具。
 * 体验模式仅使用 localStorage 的 yingqin-m12-demo-v1；
 * 真实模式仅使用 sessionStorage 的独立令牌键与独立草稿键，绝不读写体验模式数据。
 */
import { REAL_TOKEN_STORAGE_KEY } from './realApi.js'

export const REAL_DRAFT_STORAGE_KEY = 'yingqin-real-interview-draft-v1'
// Never infer the scope from a name or an unverified draft.
export function realDraftScope(identity) {
  const account = identity?.account?.id
  const family = identity?.family?.id
  const valid = id => (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
    (typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))
  return valid(account) && valid(family) ? String(account) + ':' + String(family) : null
}
export function realDraftKey(scope) {
  return typeof scope === 'string' && /^[1-9]\d*:[1-9]\d*$/.test(scope)
    ? REAL_DRAFT_STORAGE_KEY + ':' + scope : null
}
export function readRealDraft(storage, scope) {
  const key = realDraftKey(scope)
  if (!key || !storage) return null
  try {
    // Legacy drafts have no verified owner. Never restore them into a new scope.
    storage.removeItem(REAL_DRAFT_STORAGE_KEY)
    const raw = storage.getItem(key)
    const record = raw ? JSON.parse(raw) : null
    return record?.scope === scope && record.draft && typeof record.draft === 'object' &&
      !Array.isArray(record.draft) ? record.draft : null
  } catch { return null }
}
export function writeRealDraft(storage, scope, draft) {
  const key = realDraftKey(scope)
  if (!storage || !key) return false
  try {
    if (draft == null) storage.removeItem(key)
    else storage.setItem(key, JSON.stringify({ scope, draft }))
    return true
  } catch { return false }
}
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
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i)
        if (key?.startsWith(REAL_DRAFT_STORAGE_KEY + ':')) sessionStorage.removeItem(key)
      }
    }
  } catch { /* 存储不可用时不阻断退出 */ }
}
