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

const PREFIX = 'familyvault_'
const TOKEN_KEY = 'familyvault_auth_token'
const USER_KEY = 'familyvault_current_user'
export const ACTIVE_FAMILY_KEY = 'familyvault__active_family'
const SCOPE_PREFIX = 'familyvault_s_'
const META_PREFIX = 'familyvault_sm_'
const ARCHIVE_PREFIX = 'familyvault__archive_'
const UNSCOPED_PREFIX = 'familyvault_u_'
const SYNC_DELAY = 500

// 只属于当前设备的偏好，不参与家庭共享、不参与作用域切换
const LOCAL_ONLY = new Set(['welcome_shown', 'dark_mode', 'search_history', 'user_settings'])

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
    this.timers = new Map()
    this.listeners = new Set()
    this.bindLifecycle()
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

  /* ---------------- 身份 / 家庭作用域 ---------------- */

  token() {
    return this.store.getItem(TOKEN_KEY) || ''
  }

  getActiveFamilyId() {
    const raw = this.store.getItem(ACTIVE_FAMILY_KEY)
    return raw == null || raw === '' ? null : String(raw)
  }

  currentUser() {
    try {
      const raw = this.store.getItem(USER_KEY)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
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
      const prefix = scopeKey(fid, '')
      const data = {}
      const keysToRemove = []
      for (let i = 0; i < this.store.length; i += 1) {
        const key = this.store.key(i)
        if (key && key.startsWith(prefix)) {
          keysToRemove.push(key)
          const logicalKey = key.substring(prefix.length)
          data[logicalKey] = parseJSON(this.store.getItem(key), null)
        }
      }
      const meta = this.readMeta(fid)
      const user = this.currentUser()
      const archive = {
        schemaVersion: 2,
        familyId: fid,
        userId: user?.id ?? user?.userId ?? null,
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

  /**
   * 切换到服务端返回的家庭。
   * options 兼容旧的第二个参数 expectedFamilyId（字符串）。
   * preparedArchiveKey 复用 prepareArchive() 的副本，避免 join 成功后再写一次 localStorage。
   */
  async switchFamily(nextFamilyId, options = {}) {
    if (typeof options === 'string' || options === null) options = { expectedFamilyId: options }
    if (nextFamilyId == null) return { ok: false, reason: 'missing-family-id' }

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
        const canReuse = preparedKey && this.store.getItem(preparedKey)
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
  }

  /** 退出登录 / 切换账号：归档当前作用域，清除活动指针，避免残留到下一个账号 */
  onSessionCleared() {
    this.cancelAllTimers()
    const active = this.getActiveFamilyId()
    if (active != null) {
      const archived = this.archiveScope(active, { reason: 'logout' })
      if (!archived.ok) {
        // 归档失败时保留活动指针：下次登录 hydrate() 会再次尝试归档，
        // 在归档成功前绝不切换到新家庭作用域。
        this.setStatus('error')
        return { ok: false, reason: 'archive-failed', detail: archived }
      }
    }
    try {
      this.store.removeItem(ACTIVE_FAMILY_KEY)
      this.store.removeItem(USER_KEY)
    } catch (error) {
      return { ok: false, reason: 'session-clear-failed', detail: error }
    }
    this.hydrated = false
    this.lastSyncedAt = null
    this.setStatus('idle')
    return { ok: true }
  }

  /* ---------------- 本地读写（按当前作用域） ---------------- */

  set(key, value) {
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
    try {
      this.store.removeItem(this.dataKey(key))
    } catch (err) {
      console.error('Storage remove error:', err)
      return false
    }
    this.schedule(key, null)
    return true
  }

  /** 清空当前设备缓存：仅清当前作用域，不动归档与其他家庭 */
  clear() {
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
    if (!this.token() || LOCAL_ONLY.has(key)) return
    clearTimeout(this.timers.get(key))
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key)
        this.push(key, value === undefined ? this.get(key) : value)
      }, SYNC_DELAY)
    )
  }

  /** 单键上传：返回逐项结果，不再吞掉 409 / 网络异常 / 401 */
  async push(key, value, retried = false) {
    if (!this.token() || !this.fetchImpl) return pushResult(false, key, 'no-upload-channel')
    const fid = this.getActiveFamilyId()
    // 未归属家庭时绝不上传：避免把未归属数据写到任意家庭
    if (fid == null) return pushResult(false, key, 'no-active-family')
    const meta = this.readMeta(fid)
    this.setStatus('syncing')

    try {
      const res = await this.fetchImpl(`/api/data/${encodeURIComponent(key)}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Auth-Token': this.token(),
          Authorization: `Bearer ${this.token()}`
        },
        body: JSON.stringify({ value, baseVersion: meta[key] || null })
      })

      if (res.status === 401) {
        this.setStatus('offline')
        return pushResult(false, key, 'unauthorized', 401)
      }

      if (res.status === 409 && !retried) {
        const payload = await res.json()
        const localValue = this.get(key, null)
        // 服务端值作为基准，仅并入本地独有的记录，避免把旧值覆盖回去
        const merged = mergeArrays(payload.data, localValue) ?? localValue
        try {
          this.store.setItem(this.dataKey(key), JSON.stringify(merged))
          const nextMeta = this.readMeta(fid)
          nextMeta[key] = payload.version
          this.store.setItem(scopedMetaKey(fid), JSON.stringify(nextMeta))
        } catch (error) {
          this.setStatus('error')
          return pushResult(false, key, 'conflict-resolve-failed', 409)
        }
        this.emit()
        return this.push(key, merged, true)
      }

      if (!res.ok) {
        this.setStatus('error')
        return pushResult(false, key, res.status === 409 ? 'conflict-unresolved' : 'http-error', res.status)
      }

      const data = await res.json()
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
      this.setStatus('offline')
      return pushResult(false, key, 'network-error')
    }
  }

  /**
   * 把当前所有待推送的改动立即上传到【当前家庭】。
   * 返回逐项结果；只要有一项失败，ok=false，调用方必须停止家庭切换。
   */
  async flushPending() {
    const pending = [...this.timers.keys()]
    const activeFamilyId = this.getActiveFamilyId()
    this.cancelAllTimers()
    const results = []
    for (const key of pending) {
      results.push(await this.push(key, this.get(key)))
    }
    const failures = results.filter(item => !item.ok)
    return {
      ok: failures.length === 0,
      total: pending.length,
      succeeded: pending.length - failures.length,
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
    if (!this.token() || !this.fetchImpl) return { ok: false, reason: 'no-upload-channel' }
    if (this.hydrated && !force) return { ok: true, skipped: true }

    this.setStatus('syncing')

    try {
      const res = await this.fetchImpl('/api/data', {
        headers: { 'X-Auth-Token': this.token(), Authorization: `Bearer ${this.token()}` }
      })
      if (res.status === 401) {
        this.setStatus('offline')
        return { ok: false, reason: 'unauthorized' }
      }
      if (!res.ok) {
        this.setStatus('error')
        return { ok: false, reason: 'http-error', status: res.status }
      }

      const payload = await res.json()
      const serverFamilyId = payload.familyId == null ? null : String(payload.familyId)
      if (serverFamilyId == null) {
        // 服务端未返回家庭归属：宁可不同步，也不猜测作用域
        this.setStatus('error')
        return { ok: false, reason: 'missing-server-family-id' }
      }

      const active = this.getActiveFamilyId()
      if (active !== serverFamilyId) {
        // 家庭/账号已变化：先归档成功，再取消待推送并切换命名空间。
        // 归档失败时保留旧作用域，绝不把旧数据暴露给新家庭。
        const archived = active != null
          ? this.archiveScope(active, { reason: 'hydrate-family-change' })
          : { ok: true, skipped: true }
        if (!archived.ok) {
          this.setStatus('error')
          return { ok: false, reason: 'archive-failed', detail: archived }
        }
        this.cancelAllTimers()
        try {
          this.store.setItem(ACTIVE_FAMILY_KEY, serverFamilyId)
        } catch (error) {
          this.setStatus('error')
          return { ok: false, reason: 'scope-pointer-write-failed', detail: error }
        }
        this.hydrated = false
      }

      const remote = payload.data || {}
      const meta = this.readMeta(serverFamilyId)

      // 服务端有的：覆盖当前作用域的本地缓存，并记录版本
      for (const [key, entry] of Object.entries(remote)) {
        if (LOCAL_ONLY.has(key)) continue
        this.store.setItem(scopeKey(serverFamilyId, key), JSON.stringify(entry.value))
        meta[key] = entry.version
      }
      this.writeMeta(serverFamilyId, meta)

      // 【原泄漏点已移除】旧实现在此处遍历 localOnly 并逐个 push。
      // 现在：本地独有数据只保留在当前作用域，等待显式编辑/导入时上传。

      this.hydrated = true
      this.lastSyncedAt = new Date()
      this.setStatus('idle')
      this.emit()
      return { ok: true }
    } catch (error) {
      this.setStatus('offline')
      return { ok: false, reason: 'network-error', detail: error }
    }
  }

  /** 手动触发全量同步（UI 上的“立即同步”）：只重新拉取，不上传本地历史数据 */
  async syncNow() {
    this.hydrated = false
    return this.hydrate(true)
  }

  bindLifecycle() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const flush = () => {
      this.timers.forEach((timer, key) => {
        clearTimeout(timer)
        this.timers.delete(key)
        this.push(key, this.get(key))
      })
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })
    window.addEventListener('online', () => {
      if (this.token()) this.hydrate(true)
    })
  }
}

const storage = new StorageManager()

// 预定义的存储键
export const STORAGE_KEYS = {
  FAMILY_MEMBERS: 'family_members',
  FAMILY_RELATIONSHIPS: 'family_relationships',
  INTERVIEWEES: 'interviewees',
  INTERVIEW_SESSIONS: 'interview_sessions',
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
