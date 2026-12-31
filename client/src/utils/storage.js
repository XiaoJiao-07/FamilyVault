// 数据存储层：本地缓存 + 云端同步（家庭为单位）
//
// 设计要点（第二/三轮安全整改后）：
// 1. 读永远是同步的（走 localStorage），页面代码无需改成 async
// 2. 写立刻落本地，再防抖推服务端；断网/未登录时自动退化为纯本地，不报错
// 3. 登录后调用 hydrate() 拉取家人在云端的数据，服务端为准
// 4. 【安全边界】所有家庭数据按服务端返回的 familyId 做命名空间隔离：
//    - 活动数据键：familyvault_s_<familyId>_<key>
//    - 同步元数据：familyvault_sm_<familyId>
//    - 当前作用域：familyvault__active_family
//    - 归档快照：familyvault__archive_<familyId>_<时间戳>
// 5. hydrate() 不再执行「本地有、服务端无」的自动上传。
// 6. 【第三轮修复】flushPending() 返回逐项成功/失败；push() 不再吞掉错误。
// 7. 【第三轮修复】archiveScope() 写入失败必须被 switchFamily() 感知并阻断切换；
//    归档包含数据、版本元数据、用户/家庭归属；只有归档成功后才清理活动作用域。
// 8. 【第四轮修复】flushPending() 建立上传屏障：
//    - 所有上传任务（含已发出的网络请求）登记到 inFlight 集合；
//    - 等待定时任务与 in-flight 请求全部结束，任何失败都明确返回；
//    - 同一 key 串行上传，避免旧值后到覆盖新值；
//    - 家庭切换屏障期间禁止旧作用域新上传进入，新编辑延后到切换结束后按当前作用域处理；
//    - 每次 PUT 携带发起时的 expectedFamilyId，服务端据此拒绝跨家庭迟到写入。

import { buildFetchAuthHeaders, getFetchCredentials } from './authTransport.js'

// 第三十五阶段：与服务端 server/src/config/limits.js 保持一致的单个家庭数据值上限（序列化后 UTF-8 字节）
export const MAX_FAMILY_VALUE_BYTES = 2 * 1024 * 1024

/** 计算单个数据值 JSON 序列化后的 UTF-8 字节数；无法序列化时视为超限（fail-closed，不发起上传） */
export function familyValueByteLength(value) {
  try {
    const text = JSON.stringify(value === undefined ? null : value)
    if (typeof text !== 'string') return Infinity
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
    return unescape(encodeURIComponent(text)).length
  } catch {
    return Infinity
  }
}

const PREFIX = 'familyvault_'
const TOKEN_KEY = 'familyvault_auth_token'
const USER_KEY = 'familyvault_current_user'
export const ACTIVE_FAMILY_KEY = 'familyvault__active_family'
export const ISOLATION_BLOCK_KEY = 'familyvault__isolation_block'
const SCOPE_PREFIX = 'familyvault_s_'
const META_PREFIX = 'familyvault_sm_'
const ARCHIVE_PREFIX = 'familyvault__archive_'
const UNSCOPED_PREFIX = 'familyvault_u_'
const SYNC_DELAY = 500

// 只属于当前设备的偏好，不参与家庭共享、不参与作用域切换
// R51.2：采访草稿只留在本机（按家庭作用域隔离），不上传云端，避免未完成内容被同步成正式记录
const LOCAL_ONLY = new Set(['welcome_shown', 'dark_mode', 'search_history', 'user_settings', 'interview_draft'])

/* ---------------------- 作用域键（纯函数，可单测） ---------------------- */

export function scopeKey(familyId, key) {
  return `${SCOPE_PREFIX}${familyId}_${key}`
}

export function scopedMetaKey(familyId) {
  return `${META_PREFIX}${familyId}`
}

export function archiveKeyFor(familyId, ts = Date.now()) {
  return `${ARCHIVE_PREFIX}${familyId}_${ts}`
}

export function isScopedDataKey(fullKey) {
  return typeof fullKey === 'string' && fullKey.startsWith(SCOPE_PREFIX)
}

class MemoryFallback {
  constructor() { this.map = new Map() }
  getItem(k) { return this.map.has(String(k)) ? this.map.get(String(k)) : null }
  setItem(k, v) { this.map.set(String(k), String(v)) }
  removeItem(k) { this.map.delete(String(k)) }
  key(i) { return [...this.map.keys()][i] ?? null }
  get length() { return this.map.size }
}

function parseJSON(raw, fallback) {
  try { return JSON.parse(raw) || fallback } catch { return fallback }
}

function pushResult(ok, key, reason = null, status = null) {
  return { ok, key, reason, status }
}

/** 合并两份数组数据：以服务端为准，只保留本地独有的记录（按 id 去重）——仅用于 409 冲突重试 */
function mergeArrays(serverValue, localValue) {
  if (!Array.isArray(serverValue) || !Array.isArray(localValue)) return null
  const idOf = (item) => (item && (item.id ?? item.key ?? item.code)) || null
  const hasIds = serverValue.every(idOf) && localValue.every(idOf)
  if (!hasIds) return null
  const merged = [...serverValue]
  const seen = new Set(serverValue.map(idOf))
  for (const item of localValue) {
    if (!seen.has(idOf(item))) {
      merged.push(item)
      seen.add(idOf(item))
    }
  }
  return merged
}

export class StorageManager {
  constructor(deps = {}) {
    this.store = deps.storage || (typeof localStorage !== 'undefined' ? localStorage : new MemoryFallback())
    this.fetchImpl = deps.fetchImpl || (typeof fetch !== 'undefined' ? (...args) => fetch(...args) : null)
    this.prefix = PREFIX
    this.status = 'idle' // idle | syncing | error | offline
    this.lastSyncedAt = null
    this.hydrated = false
    this.hydrateInFlight = null
    this.hydrateInFlightForce = false
    this.timers = new Map()
    // 【第四轮】所有已发出的上传任务 Promise（含串行排队等待中的任务）
    this.inFlight = new Set()
    // 同一 key 的上传串行链：前一次失败也必须继续，避免同 key 旧值后到覆盖新值
    this.keyChains = new Map()
    // 家庭切换屏障：期间禁止旧作用域新上传进入，新编辑进入 deferredWrites
    this.switching = false
    this.deferredWrites = new Map()
    // 【第五轮】隔离阻断态：归档失败时阻止进入业务页面；内存副本在 localStorage 写满时兜底
    this.isolationBlockMemory = null
    // 单次上传超时（毫秒），避免挂起的请求让 flushPending 永远不返回
    this.uploadTimeoutMs = Number.isFinite(deps.uploadTimeoutMs) ? deps.uploadTimeoutMs : 15000
    this.listeners = new Set()
    // 【第三十六阶段】会话代数与跨标签页/退出失效：
    // - 每次退出、账号切换、跨标签页会话变更都递增 sessionEpoch；
    // - 已发起的上传在排队前后、响应到达后都核对代数，代数变化立即中止，不再复用旧 Token；
    // - activeControllers 保存上传 AbortController，失效时主动 abort 挂起请求。
    this.sessionEpoch = 0
    this.sessionListeners = new Set()
    this.activeControllers = new Set()
    this.lifecycleBound = false
    this.lifecycleDisposer = null
    // 【第三十八阶段】跨标签页极端故障兜底：
    // - resumeHooks：标签页可见性恢复 / bfcache 恢复时触发会话复核（由 sessionSync 注册服务端复核）；
    // - lastObservedSession：记录本标签页上次确认的 Token 与阻断状态，休眠期间漏收 storage 事件时
    //   在恢复可见时比对共享存储，发现 Token 缺失/替换或持久化阻断标记后立即失效旧页面。
    this.resumeHooks = new Set()
    // 第三十九阶段：恢复联网钩子（sessionSync 注册，在阻断态有残留 Token 时自动撤销旧会话）
    this.onlineHooks = new Set()
    this.lastObservedSession = null
    this.bindLifecycle()
    this.lastObservedSession = this.captureSessionState()
  }

  /* ---------------- 状态订阅（供 UI 显示同步状态） ---------------- */

  subscribe(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit() {
    const snapshot = { status: this.status, lastSyncedAt: this.lastSyncedAt }
    this.listeners.forEach(fn => {
      try { fn(snapshot) } catch { /* 忽略监听器异常 */ }
    })
  }

  setStatus(status) {
    if (this.status === status) return
    this.status = status
    this.emit()
  }

  /** 订阅会话失效事件（用于 App.vue 强制重挂载旧家庭页面与清理敏感内存态） */
  onSessionInvalidated(fn) {
    this.sessionListeners.add(fn)
    return () => this.sessionListeners.delete(fn)
  }

  /** 中止所有尚未完成的上传请求（退出/账号切换/跨标签页同步时调用） */
  cancelInFlightUploads() {
    for (const controller of [...this.activeControllers]) {
      try { controller.abort() } catch { /* 已结束 */ }
    }
    this.activeControllers.clear()
  }

  /** 登记/移除由其他同步入口发起的在途请求控制器，使其同样纳入会话失效取消机制 */
  trackInFlightController(controller) {
    if (!controller) return null
    this.activeControllers.add(controller)
    return controller
  }

  untrackInFlightController(controller) {
    if (!controller) return
    this.activeControllers.delete(controller)
  }

  /** 会话失效核心：取消定时上传、待推送写入与在途请求，递增代数并通知页面 */
  emitSessionInvalidation(detail = {}) {
    this.sessionEpoch += 1
    this.cancelAllTimers()
    this.deferredWrites.clear()
    this.cancelInFlightUploads()
    this.hydrated = false
    this.lastSyncedAt = null
    this.setStatus('idle')
    const event = { epoch: this.sessionEpoch, ...detail }
    this.sessionListeners.forEach(fn => {
      try { fn(event) } catch { /* 忽略监听器异常 */ }
    })
    this.lastObservedSession = this.captureSessionState()
    return event
  }

  /** 捕获当前共享存储中的会话事实（Token 是否存在、阻断状态）用于休眠恢复比对 */
  captureSessionState() {
    let token = ''
    try { token = this.store.getItem(TOKEN_KEY) || '' } catch { token = '' }
    const block = this.isIsolationBlocked() ? (this.getIsolationBlock()?.reason || 'blocked') : ''
    return { token, block }
  }

  /** 标签页恢复可见 / bfcache 恢复时比对共享存储；仅在与上次确认状态不同时触发失效 */
  revalidateSessionState() {
    const current = this.captureSessionState()
    const prev = this.lastObservedSession
    this.lastObservedSession = current
    if (!prev) return null
    if (current.block && current.block !== prev.block) {
      this.emitSessionInvalidation({ source: 'resume', reason: 'isolation-blocked' })
      return 'isolation-blocked'
    }
    if (current.token !== prev.token) {
      const reason = current.token ? 'token-replaced' : 'token-deleted'
      this.emitSessionInvalidation({ source: 'resume', reason })
      return reason
    }
    return null
  }

  /** 注册恢复可见时的会话复核钩子（例如向服务端校验旧 Token 是否已被撤销） */
  onResume(fn) {
    if (typeof fn !== 'function') return () => {}
    this.resumeHooks.add(fn)
    return () => this.resumeHooks.delete(fn)
  }

  runResumeHooks(source = 'resume') {
    this.resumeHooks.forEach(fn => {
      try {
        const result = fn(source)
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch { /* 忽略复核钩子异常 */ }
    })
  }

  /** 注册恢复联网钩子（网络恢复时触发残留旧 Token 撤销；不占用额外 window 监听器） */
  onOnline(fn) {
    if (typeof fn !== 'function') return () => {}
    this.onlineHooks.add(fn)
    return () => this.onlineHooks.delete(fn)
  }

  runOnlineHooks() {
    this.onlineHooks.forEach(fn => {
      try {
        const result = fn()
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch { /* 忽略联网恢复钩子异常 */ }
    })
  }

  /**
   * 处理浏览器 storage 事件（仅在其他标签页修改时触发）。
   * 只处理会话/作用域类键；普通家庭数据键变化不触发会话失效，避免中断正常编辑。
   */
  handleExternalStorageChange(event) {
    const key = event?.key
    if (key == null) {
      // localStorage.clear() 或跨标签页全量清空：视为会话已删除
      this.emitSessionInvalidation({ source: 'storage-event', key: null, reason: 'token-deleted' })
      return { handled: true, reason: 'token-deleted' }
    }
    if (key === TOKEN_KEY) {
      const reason = event.newValue ? 'token-replaced' : 'token-deleted'
      this.emitSessionInvalidation({ source: 'storage-event', key, reason })
      return { handled: true, reason }
    }
    if (key === USER_KEY) {
      const reason = event.newValue ? 'user-replaced' : 'user-deleted'
      this.emitSessionInvalidation({ source: 'storage-event', key, reason })
      return { handled: true, reason }
    }
    if (key === ACTIVE_FAMILY_KEY) {
      this.emitSessionInvalidation({ source: 'storage-event', key, reason: 'active-family-changed' })
      return { handled: true, reason: 'active-family-changed' }
    }
    if (key === ISOLATION_BLOCK_KEY && event.newValue) {
      this.emitSessionInvalidation({ source: 'storage-event', key, reason: 'isolation-blocked' })
      return { handled: true, reason: 'isolation-blocked' }
    }
    return { handled: false }
  }

  /**
   * 【第三十八阶段】采纳其他标签页通过 BroadcastChannel 广播的阻断态。
   * 当本标签页 localStorage 写满导致阻断标记无法持久化、Token 也无法移除时，
   * 该内存副本仍使本标签页立即 fail-closed（拒绝数据读写与上传并跳转阻断页）。
   */
  adoptRemoteIsolationBlock(detail = {}) {
    const previous = this.isolationBlockMemory || this.readIsolationBlockFromStore()
    const block = {
      ...(previous || {}),
      ...(detail && typeof detail === 'object' ? detail : {}),
      source: detail?.source || 'remote-tab',
      blockedAt: new Date().toISOString()
    }
    if (block.familyId == null) block.familyId = this.getActiveFamilyId()
    this.isolationBlockMemory = block
    this.lastObservedSession = this.captureSessionState()
    return block
  }

  /* ---------------- 身份 / 家庭作用域 ---------------- */

  token() {
    try { return this.store.getItem(TOKEN_KEY) || '' } catch { return '' }
  }

  getActiveFamilyId() {
    try {
      const raw = this.store.getItem(ACTIVE_FAMILY_KEY)
      return raw == null || raw === '' ? null : String(raw)
    } catch { return null }
  }

  currentUser() {
    try {
      const raw = this.store.getItem(USER_KEY)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }

  /**
   * 【第三十七阶段】上传硬门禁（数据层 fail-closed，不依赖页面跳转）。
   * 阻断态 / 会话代数变化 / Token 或家庭 ID 不一致 / 切换屏障期间一律返回拒绝原因。
   * options.allowSwitching 仅供切换屏障内部冲刷既有任务使用，不豁免隔离阻断与会话校验。
   */
  uploadGuard(fid, token, epoch = this.sessionEpoch, options = {}) {
    if (this.isIsolationBlocked()) return 'isolation-blocked'
    if (this.sessionEpoch !== epoch || !token || this.token() !== token) return 'session-invalidated'
    if (fid == null || this.getActiveFamilyId() !== fid) return 'scope-changed'
    if (this.switching && options.allowSwitching !== true) return 'switch-in-progress'
    return null
  }

  /** 当前作用域下的数据键；未归属家庭时用未归属命名空间，绝不写入 legacy 全局键 */
  dataKey(key) {
    const fid = this.getActiveFamilyId()
    return fid == null ? `${UNSCOPED_PREFIX}${key}` : scopeKey(fid, key)
  }

  readMeta(familyId) {
    const fid = familyId == null ? this.getActiveFamilyId() : familyId
    return fid == null ? {} : parseJSON(this.store.getItem(scopedMetaKey(fid)), {})
  }

  writeMeta(familyId, meta) {
    const fid = familyId == null ? this.getActiveFamilyId() : familyId
    if (fid == null) return false
    try {
      this.store.setItem(scopedMetaKey(fid), JSON.stringify(meta))
      return true
    } catch {
      return false
    }
  }

  cancelAllTimers() {
    this.timers.forEach((timer) => clearTimeout(timer))
    this.timers.clear()
  }

  /** 读取某家庭当前活动作用域的数据与版本元数据（用于归档和比对） */
  collectScopeSnapshot(familyId) {
    const fid = String(familyId)
    const prefix = scopeKey(fid, '')
    const data = {}
    for (let i = 0; i < this.store.length; i += 1) {
      const key = this.store.key(i)
      if (key && key.startsWith(prefix)) {
        const logicalKey = key.substring(prefix.length)
        data[logicalKey] = parseJSON(this.store.getItem(key), null)
      }
    }
    return { data, meta: this.readMeta(fid) }
  }

  /**
   * 归档指定家庭的活动缓存与版本元数据。
   * keepActive=true 时只写归档、不清空活动数据（供加入家庭前预演）。
   * 返回结构化结果，任何写入异常都必须由调用方处理，不得被吞掉。
   */
  archiveScope(familyId, options = {}) {
    if (familyId == null) {
      return { ok: true, skipped: true, key: null, archive: null }
    }
    const fid = String(familyId)
    const keepActive = options.keepActive === true
    try {
      const { data, meta } = this.collectScopeSnapshot(fid)
      const user = this.currentUser()
      // 归档身份优先取调用方传入（退出/切换时 USER_KEY 可能已被替换或清除），
      // 其次取当前用户信息；必须把 userId 固化到快照中便于恢复时归属。
      const fallbackUser = options.userId ?? user?.id ?? user?.userId ?? null
      const archive = {
        schemaVersion: 2,
        familyId: fid,
        userId: fallbackUser,
        archivedAt: new Date().toISOString(),
        reason: options.reason || 'family-or-account-switch',
        source: 'client-local-storage',
        activeFamilyIdBefore: this.getActiveFamilyId(),
        data,
        meta
      }

      // 即使数据为空也写入归档：至少保留身份/家庭归属线索，便于审计
      let archiveKey = archiveKeyFor(fid)
      let suffix = 1
      while (this.store.getItem(archiveKey)) {
        archiveKey = archiveKeyFor(fid, Date.now() + suffix)
        suffix += 1
      }
      this.store.setItem(archiveKey, JSON.stringify(archive))

      if (!keepActive) {
        const cleared = this.clearScopeAfterArchive(fid)
        if (!cleared.ok) {
          return { ok: false, reason: 'clear-scope-failed', key: archiveKey, archive, error: cleared.error }
        }
      }
      return { ok: true, key: archiveKey, archive, skipped: false }
    } catch (error) {
      return { ok: false, reason: 'archive-write-failed', error }
    }
  }

  /** 归档已成功写入后再清理活动作用域；清理失败同样视为切换失败 */
  clearScopeAfterArchive(familyId) {
    if (familyId == null) return { ok: true }
    try {
      const prefix = scopeKey(String(familyId), '')
      const keys = []
      for (let i = 0; i < this.store.length; i += 1) {
        const key = this.store.key(i)
        if (key && key.startsWith(prefix)) keys.push(key)
      }
      keys.forEach(key => this.store.removeItem(key))
      this.store.removeItem(scopedMetaKey(familyId))
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  }

  /** 加入家庭前的预归档：先写副本，保留活动数据；join 失败也不会丢数据 */
  prepareArchive() {
    return this.archiveScope(this.getActiveFamilyId(), {
      keepActive: true,
      reason: 'pre-join'
    })
  }

  /* ---------------- 隔离阻断与恢复（第五轮 P0-1） ---------------- */

  readIsolationBlockFromStore() {
    try {
      const raw = this.store.getItem(ISOLATION_BLOCK_KEY)
      return raw ? parseJSON(raw, null) : null
    } catch {
      return null
    }
  }

  getIsolationBlock() {
    return this.isolationBlockMemory || this.readIsolationBlockFromStore()
  }

  isIsolationBlocked() {
    return Boolean(this.getIsolationBlock())
  }

  /**
   * 标记隔离阻断。即使 localStorage 配额已满无法写入标记，也保留内存标记并返回 persisted=false；
   * 调用方仍不得继续进入业务页面（活动旧作用域与 hydrate 校验会继续兜底）。
   */
  markIsolationBlock(detail = {}) {
    const wasBlocked = this.isIsolationBlocked()
    const previous = this.isolationBlockMemory || this.readIsolationBlockFromStore()
    const block = {
      ...(previous || {}),
      ...detail,
      blockedAt: new Date().toISOString()
    }
    if (block.familyId == null) block.familyId = this.getActiveFamilyId()
    this.isolationBlockMemory = block
    let result
    try {
      this.store.setItem(ISOLATION_BLOCK_KEY, JSON.stringify(block))
      result = { ok: true, persisted: true, block }
    } catch (error) {
      result = { ok: false, persisted: false, block, error }
    }
    this.lastObservedSession = this.captureSessionState()
    // 第三十八阶段：首次进入阻断态即广播失效事件，本标签页跳转阻断页并通知其他标签页
    if (!wasBlocked) {
      this.emitSessionInvalidation({ source: 'isolation-block', reason: 'isolation-blocked' })
    }
    return result
  }

  clearIsolationBlock() {
    this.isolationBlockMemory = null
    try { this.store.removeItem(ISOLATION_BLOCK_KEY) } catch { /* 清除标记失败不影响已归档数据 */ }
    this.lastObservedSession = this.captureSessionState()
  }

  /**
   * 导出当前尚未归档的活动作用域（只读，不写 localStorage），用于配额不足时用户先自行留档。
   * 导出不是删除；不会清空活动数据。
   */
  exportPendingScope() {
    const active = this.getActiveFamilyId()
    if (active == null) return null
    const { data, meta } = this.collectScopeSnapshot(active)
    const user = this.currentUser()
    const block = this.getIsolationBlock()
    return {
      schemaVersion: 2,
      familyId: String(active),
      userId: user?.id ?? user?.userId ?? block?.userId ?? null,
      exportedAt: new Date().toISOString(),
      source: 'isolation-recovery-export',
      data,
      meta
    }
  }

  /**
   * 恢复操作：先重试归档活动作用域，只有归档成功才清理活动指针/解除阻断；
   * 然后按当前 token 重新 hydrate 当前账号家庭。归档失败时绝不清理旧数据。
   */
  async retryIsolationRecovery() {
    const block = this.getIsolationBlock()
    const user = this.currentUser()
    const userId = block?.userId ?? user?.id ?? user?.userId ?? null
    const active = this.getActiveFamilyId()
    let archiveKey = block?.archiveKey || null

    if (active != null) {
      const archived = this.archiveScope(active, {
        reason: 'isolation-retry',
        userId
      })
      if (!archived.ok) {
        const marked = this.markIsolationBlock({
          ...(block || {}),
          reason: archived.reason || 'archive-failed',
          source: 'retry-archive-failed',
          familyId: active,
          userId,
          detail: { reason: archived.reason, message: archived.error?.message || null }
        })
        this.setStatus('error')
        return {
          ok: false,
          stage: 'archive',
          reason: archived.reason || 'archive-failed',
          detail: archived,
          blockPersisted: marked.persisted
        }
      }
      archiveKey = archived.key
      try {
        this.store.removeItem(ACTIVE_FAMILY_KEY)
      } catch (error) {
        const marked = this.markIsolationBlock({
          ...(block || {}),
          reason: 'scope-pointer-clear-failed',
          source: 'retry-clear-failed',
          familyId: active,
          userId,
          archiveKey,
          detail: { message: error?.message || String(error) }
        })
        return {
          ok: false,
          stage: 'clear-pointer',
          reason: 'scope-pointer-clear-failed',
          blockPersisted: marked.persisted
        }
      }
      this.hydrated = false
      this.lastSyncedAt = null
    }

    // 账号切换/退出失败引发的阻断：即使旧令牌清除曾失败，恢复后也必须经正常登录与 hydrate，
    // 不得用旧令牌自动恢复同步。
    if (block?.source === 'account-switch' || block?.source === 'session-cleared' || block?.reason === 'session-clear-failed') {
      try { this.store.removeItem(TOKEN_KEY) } catch { /* 已尽力清除 */ }
      this.emitSessionInvalidation({ source: 'isolation-recovery', reason: 'requires-login' })
    }

    this.clearIsolationBlock()
    if (!this.token()) {
      this.setStatus('idle')
      return { ok: true, requiresLogin: true, archiveKey }
    }

    const hydration = await this.hydrate(true)
    if (!hydration || hydration.ok !== true) {
      return {
        ok: false,
        stage: 'hydrate',
        reason: hydration?.reason || 'hydrate-failed',
        detail: hydration,
        archiveKey
      }
    }
    return { ok: true, requiresLogin: false, archiveKey, hydrated: true }
  }

  listArchives() {
    const out = []
    for (let i = 0; i < this.store.length; i += 1) {
      const key = this.store.key(i)
      if (!key || !key.startsWith(ARCHIVE_PREFIX)) continue
      const parsed = parseJSON(this.store.getItem(key), null)
      if (!parsed || !parsed.familyId) continue
      out.push({
        key,
        familyId: parsed.familyId,
        userId: parsed.userId ?? null,
        archivedAt: parsed.archivedAt,
        reason: parsed.reason,
        data: parsed.data || {},
        meta: parsed.meta || {}
      })
    }
    return out.sort((a, b) => String(a.archivedAt).localeCompare(String(b.archivedAt)))
  }

  /** 读取某家庭已归档/隔离的作用域数据快照（用于验证与未来恢复功能） */
  getScopeSnapshot(familyId) {
    const prefix = scopeKey(String(familyId), '')
    const data = {}
    for (let i = 0; i < this.store.length; i += 1) {
      const key = this.store.key(i)
      if (key && key.startsWith(prefix)) {
        data[key.substring(prefix.length)] = parseJSON(this.store.getItem(key), null)
      }
    }
    return data
  }

  /* ---------------- 切换屏障（阻止并发上传进入旧作用域） ---------------- */

  beginSwitch() {
    if (this.switching) return { ok: false, reason: 'switch-in-progress' }
    this.switching = true
    return { ok: true }
  }

  endSwitch() {
    this.switching = false
    this.releaseDeferredWrites()
  }

  /** 切换期间被拦截的新编辑：仅在编辑发生时的作用域仍是当前作用域时才重新排队 */
  releaseDeferredWrites() {
    if (this.isIsolationBlocked()) {
      // 阻断态解除前不允许后台自动恢复旧任务；恢复后须走正常登录与 hydrate
      this.deferredWrites.clear()
      return
    }
    if (this.deferredWrites.size === 0) return
    const active = this.getActiveFamilyId()
    const keys = []
    for (const [key, fid] of this.deferredWrites.entries()) {
      if (fid === active) keys.push(key)
    }
    this.deferredWrites.clear()
    for (const key of keys) this.schedule(key)
  }

  /**
   * 切换到服务端返回的家庭。
   * options 兼容旧的第二个参数 expectedFamilyId（字符串）。
   * preparedArchiveKey 复用 prepareArchive() 的副本，避免 join 成功后再写一次 localStorage。
   * barrierHeld=true 表示调用方（joinFamilySafely）已通过 beginSwitch() 持有切换屏障。
   */
  async switchFamily(nextFamilyId, options = {}) {
    if (typeof options === 'string' || options === null) options = { expectedFamilyId: options }
    if (this.isIsolationBlocked()) return { ok: false, reason: 'isolation-blocked' }
    if (nextFamilyId == null) return { ok: false, reason: 'missing-family-id' }

    const ownsBarrier = options.barrierHeld !== true
    if (ownsBarrier) {
      const begun = this.beginSwitch()
      if (!begun.ok) return { ok: false, reason: begun.reason }
    }

    try {
      // 切换前必须等待所有定时任务与已发出的上传任务结束；任何失败都阻止切换
      const flushed = await this.flushPending({ allowDuringSwitch: true })
      if (!flushed || !flushed.ok) {
        this.setStatus('error')
        return { ok: false, reason: 'pending-upload-failed', detail: flushed }
      }

      const next = String(nextFamilyId)
      const active = this.getActiveFamilyId()

      if (options.expectedFamilyId != null && active != null && active !== String(options.expectedFamilyId)) {
        const extra = this.archiveScope(active, { reason: 'unexpected-active-scope' })
        if (!extra.ok) {
          this.setStatus('error')
          return { ok: false, reason: 'archive-failed', stage: 'unexpected-scope', detail: extra }
        }
      }

      let reusedArchive = false
      if (active !== next) {
        this.cancelAllTimers()
        if (active != null) {
          const preparedKey = options.preparedArchiveKey
          let canReuse = Boolean(preparedKey && this.store.getItem(preparedKey))
          if (canReuse) {
            // 校验预归档快照与当前作用域一致：切换期间产生的本地编辑已写入活动作用域但
            // 未进入旧快照，必须重新归档，避免清理时丢失。
            const prepared = parseJSON(this.store.getItem(preparedKey), null)
            const current = this.collectScopeSnapshot(active)
            const same = Boolean(prepared) &&
              String(prepared.familyId) === String(active) &&
              JSON.stringify(prepared.data) === JSON.stringify(current.data) &&
              JSON.stringify(prepared.meta || {}) === JSON.stringify(current.meta || {})
            canReuse = same
          }
          if (canReuse) {
            const cleared = this.clearScopeAfterArchive(active)
            if (!cleared.ok) {
              return { ok: false, reason: 'clear-scope-failed', detail: cleared }
            }
            reusedArchive = true
          } else {
            const archived = this.archiveScope(active)
            if (!archived.ok) {
              this.setStatus('error')
              return { ok: false, reason: 'archive-failed', detail: archived }
            }
          }
        }
        try {
          this.store.setItem(ACTIVE_FAMILY_KEY, next)
        } catch (error) {
          this.setStatus('error')
          return { ok: false, reason: 'scope-pointer-write-failed', detail: error }
        }
        this.hydrated = false
      }

      const hydration = await this.hydrate(true)
      if (hydration && hydration.ok === false) {
        return { ok: false, reason: 'hydrate-failed', detail: hydration, reusedArchive }
      }
      return { ok: true, reusedArchive }
    } finally {
      if (ownsBarrier) this.endSwitch()
    }
  }

  /**
   * 退出登录 / 切换账号 / 收到 401：归档当前作用域并清除活动指针。
   * 【第五轮】任何失败必须明确返回 ok=false 并标记隔离阻断：
   * - 不删除旧作用域数据，不删除唯一副本；
   * - 归档失败时保留 ACTIVE_FAMILY_KEY 与旧数据，供重试归档/导出恢复；
   * - 调用方（clearSession / 路由守卫）不得忽略返回值继续进入业务页面。
   */
  onSessionCleared(options = {}) {
    // 第一步即停止旧会话的一切上传任务并递增代数；即使后续归档/清除抛异常，旧 Token 也不会再被使用
    this.emitSessionInvalidation({ source: 'session-cleared', reason: options.reason || 'logout' })
    const active = this.getActiveFamilyId()
    const user = this.currentUser()
    const block = this.getIsolationBlock()
    const userId = options.userId ?? user?.id ?? user?.userId ?? block?.userId ?? null
    const source = options.reason || 'logout'

    if (active != null) {
      const archived = this.archiveScope(active, { reason: source, userId })
      if (!archived.ok) {
        // 归档失败：保留活动指针与旧数据（含唯一副本），禁止假装会话已隔离。
        // 对外统一报告 archive-failed（语义：旧作用域未能安全归档），具体底层原因保留在 detail。
        const specificReason = archived.reason || 'archive-write-failed'
        const marked = this.markIsolationBlock({
          reason: 'archive-failed',
          source,
          familyId: active,
          userId,
          archiveKey: archived.key || null,
          detail: { reason: specificReason, message: archived.error?.message || null }
        })
        this.setStatus('error')
        return {
          ok: false,
          reason: 'archive-failed',
          familyId: active,
          userId,
          detail: archived,
          archiveKey: archived.key || null,
          blockPersisted: marked.persisted
        }
      }
      const archiveKey = archived.key || null
      try {
        this.store.removeItem(ACTIVE_FAMILY_KEY)
        this.store.removeItem(USER_KEY)
      } catch (error) {
        const marked = this.markIsolationBlock({
          reason: 'session-clear-failed',
          source,
          familyId: active,
          userId,
          archiveKey,
          detail: { message: error?.message || String(error) }
        })
        return {
          ok: false,
          reason: 'session-clear-failed',
          familyId: active,
          userId,
          archiveKey,
          blockPersisted: marked.persisted,
          detail: error
        }
      }
    } else {
      try {
        this.store.removeItem(USER_KEY)
      } catch (error) {
        const marked = this.markIsolationBlock({
          reason: 'session-clear-failed',
          source,
          userId,
          detail: { message: error?.message || String(error) }
        })
        return { ok: false, reason: 'session-clear-failed', userId, blockPersisted: marked.persisted, detail: error }
      }
    }

    this.hydrated = false
    this.lastSyncedAt = null
    this.clearIsolationBlock()
    this.setStatus('idle')
    return { ok: true }
  }

  /* ---------------- 本地读写（按当前作用域） ---------------- */

  set(key, value) {
    // 【第三十七阶段】隔离阻断期间拒绝写入本地家庭数据，避免污染待归档的唯一副本
    if (this.isIsolationBlocked()) return false
    try {
      this.store.setItem(this.dataKey(key), JSON.stringify(value))
    } catch (err) {
      console.error('Storage set error:', err)
      return false
    }
    this.schedule(key)
    return true
  }

  get(key, defaultValue = null) {
    try {
      const raw = this.store.getItem(this.dataKey(key))
      return raw ? parseJSON(raw, defaultValue) : defaultValue
    } catch (err) {
      console.error('Storage get error:', err)
      return defaultValue
    }
  }

  remove(key) {
    if (this.isIsolationBlocked()) return false
    try {
      this.store.removeItem(this.dataKey(key))
    } catch (err) {
      console.error('Storage remove error:', err)
      return false
    }
    this.schedule(key, null)
    return true
  }

  /** 清空当前设备缓存：仅清当前作用域，不动归档与其他家庭；阻断期间拒绝清理唯一副本 */
  clear() {
    if (this.isIsolationBlocked()) return false
    const fid = this.getActiveFamilyId()
    const prefix = fid == null ? UNSCOPED_PREFIX : scopeKey(fid, '')
    const keys = []
    for (let i = 0; i < this.store.length; i += 1) {
      const key = this.store.key(i)
      if (key && key.startsWith(prefix)) keys.push(key)
    }
    keys.forEach(key => this.store.removeItem(key))
    return true
  }

  getAll() {
    const data = {}
    const fid = this.getActiveFamilyId()
    const prefix = fid == null ? UNSCOPED_PREFIX : scopeKey(fid, '')
    for (let i = 0; i < this.store.length; i += 1) {
      const key = this.store.key(i)
      if (!key || !key.startsWith(prefix)) continue
      const logicalKey = key.substring(prefix.length)
      if (LOCAL_ONLY.has(logicalKey)) continue
      data[logicalKey] = parseJSON(this.store.getItem(key), null)
    }
    return data
  }

  setAll(data) {
    Object.entries(data).forEach(([key, value]) => this.set(key, value))
    return true
  }

  /* ---------------- 云端同步 ---------------- */

  schedule(key, value = undefined) {
    // 【第三十七阶段】隔离阻断期间禁止创建新的上传定时任务，也不进入 deferredWrites
    if (this.isIsolationBlocked() || !this.token() || LOCAL_ONLY.has(key)) return
    if (this.switching) {
      // 切换屏障期间不允许启动新的上传定时器：记录归属作用域，切换结束后再决定是否同步
      this.deferredWrites.set(key, this.getActiveFamilyId())
      return
    }
    clearTimeout(this.timers.get(key))
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key)
        // 定时任务真正执行前再次验证阻断/切换状态
        if (this.isIsolationBlocked()) return
        if (this.switching) {
          this.deferredWrites.set(key, this.getActiveFamilyId())
          return
        }
        // push 永不 reject（内部把异常转为失败结果），显式清理兜底避免未处理 rejection
        this.push(key, value === undefined ? this.get(key) : value).catch(() => {})
      }, SYNC_DELAY)
    )
  }

  /**
   * 发起单键上传（返回可追踪的 Promise，永不 reject，结果用 pushResult 表达）。
   * - 同一 key 串行执行，避免并发写入造成旧值覆盖新值或 baseVersion 竞态；
   * - 每次请求携带 expectedFamilyId（必须是发起时的作用域），服务端做一致性校验；
   * - 任务登记在 inFlight 集合，flushPending 等待所有已发出的请求。
   */
  push(key, value, retried = false, options = {}) {
    const allowSwitching = options.allowSwitching === true
    // 【第三十七阶段】数据层硬门禁：阻断态下禁止进入上传队列
    const blocked = this.uploadGuard(this.getActiveFamilyId(), this.token(), this.sessionEpoch, options)
    if (blocked === 'isolation-blocked') return Promise.resolve(pushResult(false, key, 'isolation-blocked'))
    if (this.switching && !allowSwitching) {
      return Promise.resolve(pushResult(false, key, 'switch-in-progress'))
    }
    const token = this.token()
    if (!token || !this.fetchImpl) {
      return Promise.resolve(pushResult(false, key, 'no-upload-channel'))
    }
    const fid = this.getActiveFamilyId()
    const epoch = this.sessionEpoch
    // 未归属家庭时绝不上传：避免把未归属数据写到任意家庭
    if (fid == null) {
      return Promise.resolve(pushResult(false, key, 'no-active-family'))
    }

    const prev = this.keyChains.get(key) || Promise.resolve()
    const task = (async () => {
      try {
        await prev.catch(() => {})
        // 已排队任务在真正执行前再次验证阻断、代数、Token、家庭 ID 与切换屏障
        const guardReason = this.uploadGuard(fid, token, epoch, options)
        if (guardReason) return pushResult(false, key, guardReason)
        return await this.performPush(key, value, retried, fid, token, epoch, options)
      } catch (error) {
        this.setStatus('error')
        return pushResult(false, key, 'upload-task-error')
      }
    })()

    this.keyChains.set(key, task)
    this.inFlight.add(task)
    const cleanup = () => {
      this.inFlight.delete(task)
      if (this.keyChains.get(key) === task) this.keyChains.delete(key)
    }
    task.then(cleanup, cleanup)
    return task
  }

  /** 带超时的 fetch：挂起请求不能让家庭切换无限等待；支持外部 AbortController 取消 */
  async fetchWithTimeout(url, options, timeoutMs, externalController = null) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    if (controller && externalController) {
      if (externalController.signal.aborted) controller.abort()
      else externalController.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
    const requestOptions = controller ? { ...options, signal: controller.signal } : options
    let timer = null
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('upload timeout')
        error.code = 'UPLOAD_TIMEOUT'
        try { if (controller) controller.abort() } catch { /* 取消失败不影响超时结果 */ }
        reject(error)
      }, timeoutMs)
    })
    const fetchPromise = Promise.resolve().then(() => this.fetchImpl(url, requestOptions))
    // 超时后原请求可能稍后才 reject（如 abort），显式挂 catch 避免未处理 rejection
    fetchPromise.catch(() => {})
    try {
      return await Promise.race([fetchPromise, timeoutPromise])
    } finally {
      clearTimeout(timer)
    }
  }

  /** 执行单次上传（含 409 版本冲突合并重试）。本地写入始终绑定发起时的 fid 与会话代数。 */
  async performPush(key, value, retried, fid, token, epoch = this.sessionEpoch, options = {}) {
    // 客户端预检与服务端相同的 2MB 值上限：超限直接失败，不发请求、不改变服务端数据
    if (familyValueByteLength(value) > MAX_FAMILY_VALUE_BYTES) {
      this.setStatus('error')
      return pushResult(false, key, 'payload-too-large', 413)
    }
    // 请求发出前再次核对阻断状态、sessionEpoch、Token 与家庭 ID
    const guardReason = this.uploadGuard(fid, token, epoch, options)
    if (guardReason) return pushResult(false, key, guardReason)
    const meta = this.readMeta(fid)
    this.setStatus('syncing')

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    if (controller) this.activeControllers.add(controller)
    // 请求发出后已进入在途阶段：切换屏障开启时允许既有的旧家庭上传完成并由 flushPending 等待，
    // 但阻断态、会话代数、Token 与家庭 ID 仍严格校验（新任务在入口/请求前已被拒绝）。
    const inFlightOptions = { ...options, allowSwitching: true }
    let res
    try {
      res = await this.fetchWithTimeout(`/api/data/${encodeURIComponent(key)}`, {
        method: 'PUT',
        credentials: getFetchCredentials(this.store),
        headers: buildFetchAuthHeaders('PUT', token, this.store, true),
        body: JSON.stringify({ value, baseVersion: meta[key] || null, expectedFamilyId: fid })
      }, this.uploadTimeoutMs, controller)
    } catch (error) {
      if (this.isIsolationBlocked()) return pushResult(false, key, 'isolation-blocked')
      if (this.sessionEpoch !== epoch || controller?.signal.aborted) {
        return pushResult(false, key, 'session-invalidated')
      }
      this.setStatus('offline')
      const reason = error && error.code === 'UPLOAD_TIMEOUT' ? 'timeout' : 'network-error'
      return pushResult(false, key, reason)
    } finally {
      if (controller) this.activeControllers.delete(controller)
    }

    // 响应返回时若已阻断/会话失效：丢弃结果，不写元数据、不触发 UI 更新
    if (this.isIsolationBlocked()) return pushResult(false, key, 'isolation-blocked')
    if (this.sessionEpoch !== epoch || this.token() !== token) {
      return pushResult(false, key, 'session-invalidated')
    }
    const scopeChanged = this.getActiveFamilyId() !== fid
    if (scopeChanged && res.status !== 409) {
      this.setStatus('error')
      return pushResult(false, key, 'scope-changed', res.status)
    }

    try {
      if (res.status === 401) {
        this.setStatus('offline')
        return pushResult(false, key, 'unauthorized', 401)
      }

      if (res.status === 409) {
        let payload = null
        try { payload = await res.json() } catch { payload = null }

        // 家庭作用域不一致：服务端已拒绝，绝不能把旧家庭数据合并进当前本地作用域
        if (payload && payload.reason === 'family-scope-mismatch') {
          this.setStatus('error')
          return pushResult(false, key, 'family-scope-mismatch', 409)
        }
        if (scopeChanged) {
          this.setStatus('error')
          return pushResult(false, key, 'scope-changed', 409)
        }

        if (!retried) {
          const conflictGuard = this.uploadGuard(fid, token, epoch, inFlightOptions)
          if (conflictGuard) return pushResult(false, key, conflictGuard, 409)
          // 备份覆盖恢复（options.overwrite=true）：以备份快照为准，不做并集合并，避免把备份后新增项合并回来；
          // 常规同步仍采用「服务端值为基准并入本地独有项」，防止并发编辑互相覆盖。
          const localValue = options.overwrite === true ? value : this.get(key, null)
          const merged = options.overwrite === true
            ? value
            : (mergeArrays(payload?.data, localValue) ?? localValue)
          try {
            this.store.setItem(scopeKey(fid, key), JSON.stringify(merged))
            const nextMeta = this.readMeta(fid)
            nextMeta[key] = payload?.version ?? null
            this.store.setItem(scopedMetaKey(fid), JSON.stringify(nextMeta))
          } catch (error) {
            this.setStatus('error')
            return pushResult(false, key, 'conflict-resolve-failed', 409)
          }
          this.emit()
          return this.performPush(key, merged, true, fid, token, epoch, inFlightOptions)
        }

        this.setStatus('error')
        return pushResult(false, key, 'conflict-unresolved', 409)
      }

      if (!res.ok) {
        this.setStatus('error')
        return pushResult(false, key, 'http-error', res.status)
      }

      const data = await res.json()
      // 响应体解析后再次核对阻断/代数/作用域：不再写入本地元数据
      const finalGuard = this.uploadGuard(fid, token, epoch, inFlightOptions)
      if (finalGuard) return pushResult(false, key, finalGuard, res.status)
      const nextMeta = this.readMeta(fid)
      nextMeta[key] = data.version
      try {
        // 元数据写入失败必须暴露：否则下次写入会带过期 baseVersion
        this.store.setItem(scopedMetaKey(fid), JSON.stringify(nextMeta))
      } catch (error) {
        this.setStatus('error')
        return pushResult(false, key, 'meta-write-failed', res.status)
      }
      this.lastSyncedAt = new Date()
      this.setStatus('idle')
      this.emit()
      return pushResult(true, key, null, res.status)
    } catch (error) {
      if (this.isIsolationBlocked()) return pushResult(false, key, 'isolation-blocked')
      this.setStatus('offline')
      const reason = error && error.code === 'UPLOAD_TIMEOUT' ? 'timeout' : 'network-error'
      return pushResult(false, key, reason)
    }
  }

  /**
   * 把当前所有待推送的改动与已发出的上传全部处理完。
   * 屏障语义：
   * - 等待定时任务（转为上传）与 in-flight 请求全部结束；
   * - 任何一项失败都返回 ok=false；
   * - 非切换期间持续收集等待期间新产生的任务，避免漏传；
   * - 切换屏障期间（allowDuringSwitch=true）只冲刷切换开始前已有的任务，
   *   期间新编辑进入 deferredWrites，不会插入旧作用域上传队列。
   */
  async flushPending(options = {}) {
    const allowDuringSwitch = options.allowDuringSwitch === true
    const activeFamilyId = this.getActiveFamilyId()
    // 【第三十七阶段】阻断态下禁止冲刷/补发旧任务
    if (this.isIsolationBlocked()) {
      this.cancelAllTimers()
      return {
        ok: false,
        reason: 'isolation-blocked',
        total: 0,
        succeeded: 0,
        activeFamilyId,
        results: [],
        failures: [pushResult(false, null, 'isolation-blocked')]
      }
    }
    if (this.switching && !allowDuringSwitch) {
      return {
        ok: false,
        reason: 'switch-in-progress',
        total: 0,
        succeeded: 0,
        activeFamilyId,
        results: [],
        failures: [pushResult(false, null, 'switch-in-progress')]
      }
    }

    const results = []
    const awaited = new Set()
    const maxRounds = 25
    let rounds = 0

    while (rounds < maxRounds) {
      // 冲刷过程中出现阻断：立即停止补发并取消剩余定时任务
      if (this.isIsolationBlocked()) {
        this.cancelAllTimers()
        return {
          ok: false,
          reason: 'isolation-blocked',
          total: results.length,
          succeeded: results.filter(item => item && item.ok).length,
          activeFamilyId,
          results,
          failures: [...results.filter(item => !item || !item.ok), pushResult(false, null, 'isolation-blocked')]
        }
      }
      // 等待期间出现的新定时任务（非切换屏障场景）也需要本次冲刷完成
      if (this.timers.size > 0) {
        const keys = [...this.timers.keys()]
        this.cancelAllTimers()
        for (const key of keys) {
          this.push(key, this.get(key), false, { allowSwitching: allowDuringSwitch })
        }
      }
      const pending = [...this.inFlight].filter(task => !awaited.has(task))
      if (pending.length === 0) break
      rounds += 1
      pending.forEach(task => awaited.add(task))
      const settled = await Promise.all(pending.map(task =>
        Promise.resolve(task).catch(() => pushResult(false, null, 'upload-task-rejected'))
      ))
      results.push(...settled)
    }

    // 达到轮次上限仍有遗留任务：明确失败，不假装完成
    const unresolved = [...this.inFlight].filter(task => !awaited.has(task))
    if (unresolved.length > 0 || this.timers.size > 0) {
      return {
        ok: false,
        reason: 'flush-unstable',
        total: results.length,
        succeeded: results.filter(item => item && item.ok).length,
        activeFamilyId,
        results,
        failures: [...results.filter(item => !item || !item.ok), pushResult(false, null, 'flush-unstable')]
      }
    }

    const failures = results.filter(item => !item || !item.ok)
    return {
      ok: failures.length === 0,
      total: results.length,
      succeeded: results.length - failures.length,
      activeFamilyId,
      results,
      failures
    }
  }

  /**
   * 登录后拉取家庭数据（服务端为准）。
   * 安全修复：仅拉取，不再执行 localOnly 自动上传。
   */
  async hydrate(force = false) {
    // 并发 hydrate 共享同一在途请求，避免多个迟到 GET 交错覆盖本地缓存与版本 meta；
    // 但若已有非强制请求在途而新调用要求 force=true（如家庭切换后强制拉新家庭），
    // 必须等前者落定后再补一次强制拉取，绝不能把切换前的 GET 结果当作强制同步结果。
    if (this.hydrateInFlight) {
      if (force && !this.hydrateInFlightForce) {
        return this.hydrateInFlight.then(() => this.hydrate(true))
      }
      return this.hydrateInFlight
    }
    this.hydrateInFlightForce = force
    const task = this._hydrateImpl(force).finally(() => {
      if (this.hydrateInFlight === task) {
        this.hydrateInFlight = null
        this.hydrateInFlightForce = false
      }
    })
    this.hydrateInFlight = task
    return task
  }

  /** 等待当前正在执行的 hydrate 完成（无在途 hydrate 时立即返回），供覆盖式导入先避让竞态 */
  async whenHydrated() {
    if (this.hydrateInFlight) {
      try { await this.hydrateInFlight } catch { /* hydrate 内部已收敛为结果对象 */ }
    }
  }

  async _hydrateImpl(force = false) {
    const token = this.token()
    const epoch = this.sessionEpoch
    // 【第三十七阶段】隔离阻断期间禁止任何家庭数据同步（含只读 hydrate）
    if (this.isIsolationBlocked()) return { ok: false, reason: 'isolation-blocked' }
    if (!token || !this.fetchImpl) return { ok: false, reason: 'no-upload-channel' }
    if (this.hydrated && !force) return { ok: true, skipped: true }

    this.setStatus('syncing')

    try {
      const res = await this.fetchImpl('/api/data', {
        credentials: getFetchCredentials(this.store),
        headers: buildFetchAuthHeaders('GET', token, this.store)
      })
      if (this.isIsolationBlocked()) return { ok: false, reason: 'isolation-blocked' }
      if (this.sessionEpoch !== epoch || this.token() !== token) {
        return { ok: false, reason: 'session-invalidated' }
      }
      if (res.status === 401) {
        this.setStatus('offline')
        return { ok: false, reason: 'unauthorized' }
      }
      if (!res.ok) {
        this.setStatus('error')
        return { ok: false, reason: 'http-error', status: res.status }
      }

      const payload = await res.json()
      if (this.isIsolationBlocked()) return { ok: false, reason: 'isolation-blocked' }
      if (this.sessionEpoch !== epoch || this.token() !== token) {
        return { ok: false, reason: 'session-invalidated' }
      }
      const serverFamilyId = payload.familyId == null ? null : String(payload.familyId)
      if (serverFamilyId == null) {
        // 服务端未返回家庭归属：宁可不同步，也不猜测作用域
        this.setStatus('error')
        return { ok: false, reason: 'missing-server-family-id' }
      }

      const active = this.getActiveFamilyId()
      if (active !== serverFamilyId) {
        // 家庭/账号已变化：先归档成功，再取消待推送并切换命名空间。
        // 归档失败时保留旧作用域并标记隔离阻断，绝不把旧数据暴露给新家庭。
        const user = this.currentUser()
        const userId = user?.id ?? user?.userId ?? this.getIsolationBlock()?.userId ?? null
        const archived = active != null
          ? this.archiveScope(active, { reason: 'hydrate-family-change', userId })
          : { ok: true, skipped: true }
        if (!archived.ok) {
          this.markIsolationBlock({
            reason: archived.reason || 'archive-failed',
            source: 'hydrate',
            familyId: active,
            userId,
            archiveKey: archived.key || null,
            detail: { message: archived.error?.message || null }
          })
          this.setStatus('error')
          return { ok: false, reason: 'archive-failed', detail: archived }
        }
        this.cancelAllTimers()
        try {
          this.store.setItem(ACTIVE_FAMILY_KEY, serverFamilyId)
        } catch (error) {
          this.markIsolationBlock({
            reason: 'scope-pointer-write-failed',
            source: 'hydrate',
            familyId: active,
            userId,
            archiveKey: archived.key || null,
            detail: { message: error?.message || String(error) }
          })
          this.setStatus('error')
          return { ok: false, reason: 'scope-pointer-write-failed', detail: error }
        }
        this.hydrated = false
      }

      const remote = payload.data || {}
      const beforeWriteGuard = this.uploadGuard(serverFamilyId, token, epoch, { allowSwitching: true })
      if (beforeWriteGuard) return { ok: false, reason: beforeWriteGuard }
      const meta = this.readMeta(serverFamilyId)

      // 服务端有的：覆盖当前作用域的本地缓存，并记录版本。
      // 切换屏障期间产生、归属当前新作用域的本地编辑不能被拉取覆盖：
      // 保留本地值并写入服务端版本号，切换结束后再携带正确 baseVersion 上传。
      for (const [key, entry] of Object.entries(remote)) {
        if (LOCAL_ONLY.has(key)) continue
        if (this.switching && this.deferredWrites.get(key) === serverFamilyId) {
          meta[key] = entry.version
          continue
        }
        this.store.setItem(scopeKey(serverFamilyId, key), JSON.stringify(entry.value))
        meta[key] = entry.version
      }
      this.writeMeta(serverFamilyId, meta)

      // 【原泄漏点已移除】旧实现在此处遍历 localOnly 并逐个 push。
      // 现在：本地独有数据只保留在当前作用域，等待显式编辑/导入时上传。

      const finalGuard = this.uploadGuard(serverFamilyId, token, epoch, { allowSwitching: true })
      if (finalGuard) return { ok: false, reason: finalGuard }
      this.hydrated = true
      this.lastSyncedAt = new Date()
      this.setStatus('idle')
      this.emit()
      return { ok: true }
    } catch (error) {
      if (this.isIsolationBlocked()) return { ok: false, reason: 'isolation-blocked' }
      this.setStatus('offline')
      return { ok: false, reason: 'network-error', detail: error }
    }
  }

  /** 手动触发全量同步（UI 上的“立即同步”）：只重新拉取，不上传本地历史数据 */
  async syncNow() {
    if (this.isIsolationBlocked()) return { ok: false, reason: 'isolation-blocked' }
    this.hydrated = false
    return this.hydrate(true)
  }

  /** 生命周期与跨标签页 storage 监听：只注册一次，页面卸载（非 bfcache）时完整移除 */
  bindLifecycle() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    if (this.lifecycleBound) return
    this.lifecycleBound = true
    const flush = () => {
      if (this.isIsolationBlocked()) {
        this.cancelAllTimers()
        return
      }
      this.timers.forEach((timer, key) => {
        clearTimeout(timer)
        this.timers.delete(key)
        this.push(key, this.get(key))
      })
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flush()
        return
      }
      // 第三十八阶段：休眠/后台标签页恢复可见时，先比对共享存储，再触发服务端会话复核
      this.revalidateSessionState()
      this.runResumeHooks('visibility')
    }
    const onOnline = () => {
      this.runOnlineHooks()
      if (this.isIsolationBlocked()) return
      if (this.token()) this.hydrate(true).catch(() => {})
    }
    const onStorage = (event) => {
      this.handleExternalStorageChange(event)
    }
    const onPageHide = (event) => {
      flush()
      // bfcache 恢复（pageshow.persisted）时需要监听；真正卸载时移除全部监听避免重复注册
      if (!event.persisted) this.unbindLifecycle()
    }
    const onPageShow = (event) => {
      if (event.persisted) {
        this.bindLifecycle()
        this.revalidateSessionState()
        this.runResumeHooks('pageshow')
      }
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('online', onOnline)
    window.addEventListener('storage', onStorage)
    document.addEventListener('visibilitychange', onVisibility)
    this.lifecycleDisposer = () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('storage', onStorage)
      document.removeEventListener('visibilitychange', onVisibility)
      this.lifecycleBound = false
      this.lifecycleDisposer = null
    }
  }

  unbindLifecycle() {
    if (this.lifecycleDisposer) this.lifecycleDisposer()
    this.cancelAllTimers()
    this.cancelInFlightUploads()
  }
}

const storage = new StorageManager()

// 预定义的存储键
export const STORAGE_KEYS = {
  FAMILY_MEMBERS: 'family_members',
  FAMILY_RELATIONSHIPS: 'family_relationships',
  INTERVIEWEES: 'interviewees',
  INTERVIEW_SESSIONS: 'interview_sessions',
  INTERVIEW_DRAFT: 'interview_draft',
  INTERVIEW_MESSAGES: 'interview_messages',
  MEMORY_LOCATIONS: 'memory_locations',
  TIME_CAPSULES: 'time_capsules',
  HEIRLOOMS: 'heirlooms',
  USER_SETTINGS: 'user_settings',
  WELCOME_SHOWN: 'welcome_shown',
  DARK_MODE: 'dark_mode',
  SEARCH_HISTORY: 'search_history'
}

// 响应式存储（配合 Vue 的 reactive）
export function createReactiveStorage(key, defaultValue) {
  return {
    get value() {
      return storage.get(key, defaultValue)
    },
    set value(newValue) {
      storage.set(key, newValue)
    }
  }
}

export default storage
