// 数据存储层：本地缓存 + 云端同步（家庭为单位）
//
// 设计要点（第二阶段安全整改后）：
// 1. 读永远是同步的（走 localStorage），页面代码无需改成 async
// 2. 写立刻落本地，再防抖推服务端；断网/未登录时自动退化为纯本地，不报错
// 3. 登录后调用 hydrate() 拉取家人在云端的数据，服务端为准
// 4. 【安全边界】所有家庭数据按服务端返回的 familyId 做命名空间隔离：
//    - 活动数据键：familyvault_s_<familyId>_<key>
//    - 同步元数据：familyvault_sm_<familyId>
//    - 当前作用域：familyvault__active_family
//    - 归档快照：familyvault__archive_<familyId>_<时间戳>
// 5. 【关键修复】hydrate() 不再执行「本地有、服务端无」的自动上传。
//    旧实现把旧家庭的本地数据当作「新设备首次上云」推给当前家庭，
//    在加入新家庭后造成跨家庭数据泄漏。上传只发生在显式 set() 或
//    flushPending()（由调用方在家庭切换前触发）。
// 6. 家庭/账号变化时：先归档旧作用域（保留唯一副本），再清空活动缓存与
//    版本元数据，切换命名空间后仅拉取，不上传。

const PREFIX = 'familyvault_'
const TOKEN_KEY = 'familyvault_auth_token'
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
    if (fid == null) return
    try { this.store.setItem(scopedMetaKey(fid), JSON.stringify(meta)) } catch { /* 忽略配额异常 */ }
  }

  cancelAllTimers() {
    this.timers.forEach((timer) => clearTimeout(timer))
    this.timers.clear()
  }

  /**
   * 归档指定家庭的活动缓存与版本元数据（保留唯一副本，不直接删除）。
   * 归档后清理活动命名空间，使其不再出现在任何页面数据中。
   */
  archiveScope(familyId) {
    if (familyId == null) return null
    const fid = String(familyId)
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
    if (Object.keys(data).length === 0 && Object.keys(meta).length === 0) return null

    const archive = {
      familyId: fid,
      archivedAt: new Date().toISOString(),
      reason: 'family-or-account-switch',
      data,
      meta
    }
    // 若同一毫秒重复归档，追加序号避免覆盖已有快照
    let archiveKey = archiveKeyFor(fid)
    let suffix = 1
    while (this.store.getItem(archiveKey)) {
      archiveKey = archiveKeyFor(fid, Date.now() + suffix)
      suffix += 1
    }
    try { this.store.setItem(archiveKey, JSON.stringify(archive)) } catch { return null }

    // 隔离活动缓存：删除旧作用域键与旧元数据；真实数据已保存在归档中
    keysToRemove.forEach(key => this.store.removeItem(key))
    this.store.removeItem(scopedMetaKey(fid))
    return archiveKey
  }

  listArchives() {
    const out = []
    for (let i = 0; i < this.store.length; i += 1) {
      const key = this.store.key(i)
      if (!key || !key.startsWith(ARCHIVE_PREFIX)) continue
      const parsed = parseJSON(this.store.getItem(key), null)
      if (!parsed || !parsed.familyId) continue
      out.push({ key, familyId: parsed.familyId, archivedAt: parsed.archivedAt, data: parsed.data || {} })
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
   * 切换到服务端返回的家庭：归档旧作用域、取消待推送、设置新作用域、仅拉取。
   * 调用方应在 familyAPI.join() 成功后用它替换原来的 syncNow()。
   */
  async switchFamily(nextFamilyId, expectedFamilyId = null) {
    if (nextFamilyId == null) return
    const next = String(nextFamilyId)
    const active = this.getActiveFamilyId()
    if (expectedFamilyId != null && active != null && active !== String(expectedFamilyId)) {
      // 活动作用域与预期不符：说明本地状态已过期，仍按服务端为准，但额外归档以保留线索
      this.archiveScope(active)
    }
    if (active !== next) {
      this.cancelAllTimers()
      if (active != null) this.archiveScope(active)
      this.store.setItem(ACTIVE_FAMILY_KEY, next)
      this.hydrated = false
    }
    await this.hydrate(true)
  }

  /** 退出登录 / 切换账号：归档当前作用域，清除活动指针，避免残留到下一个账号 */
  onSessionCleared() {
    this.cancelAllTimers()
    const active = this.getActiveFamilyId()
    if (active != null) this.archiveScope(active)
    this.store.removeItem(ACTIVE_FAMILY_KEY)
    this.hydrated = false
    this.lastSyncedAt = null
    this.setStatus('idle')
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

  async push(key, value, retried = false) {
    if (!this.token() || !this.fetchImpl) return
    const fid = this.getActiveFamilyId()
    // 未归属家庭时绝不上传：避免把未归属数据写到任意家庭
    if (fid == null) return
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
        return
      }

      if (res.status === 409 && !retried) {
        const payload = await res.json()
        const localValue = this.get(key, null)
        const merged = mergeArrays(localValue, payload.data) ?? localValue
        this.store.setItem(this.dataKey(key), JSON.stringify(merged))
        const nextMeta = this.readMeta(fid)
        nextMeta[key] = payload.version
        this.writeMeta(fid, nextMeta)
        this.emit()
        return this.push(key, merged, true)
      }

      if (!res.ok) {
        this.setStatus('error')
        return
      }

      const data = await res.json()
      const nextMeta = this.readMeta(fid)
      nextMeta[key] = data.version
      this.writeMeta(fid, nextMeta)
      this.lastSyncedAt = new Date()
      this.setStatus('idle')
    } catch {
      this.setStatus('offline')
    }
  }

  /** 把当前所有待推送的改动立即上传到【当前家庭】；供 join 之前调用 */
  async flushPending() {
    const pending = [...this.timers.keys()]
    this.cancelAllTimers()
    for (const key of pending) {
      await this.push(key, this.get(key))
    }
  }

  /**
   * 登录后拉取家庭数据（服务端为准）。
   * 安全修复：仅拉取，不再执行 localOnly 自动上传。
   */
  async hydrate(force = false) {
    if (!this.token() || !this.fetchImpl) return
    if (this.hydrated && !force) return
    this.setStatus('syncing')

    try {
      const res = await this.fetchImpl('/api/data', {
        headers: { 'X-Auth-Token': this.token(), Authorization: `Bearer ${this.token()}` }
      })
      if (res.status === 401) {
        this.setStatus('offline')
        return
      }
      if (!res.ok) {
        this.setStatus('error')
        return
      }

      const payload = await res.json()
      const serverFamilyId = payload.familyId == null ? null : String(payload.familyId)
      if (serverFamilyId == null) {
        // 服务端未返回家庭归属：宁可不同步，也不猜测作用域
        this.setStatus('error')
        return
      }

      const active = this.getActiveFamilyId()
      if (active !== serverFamilyId) {
        // 家庭/账号已变化：取消待推送，归档旧作用域，切换命名空间。
        // 关键：此分支下绝不把旧作用域的数据上传到新家庭。
        this.cancelAllTimers()
        if (active != null) this.archiveScope(active)
        this.store.setItem(ACTIVE_FAMILY_KEY, serverFamilyId)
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

      // 【原泄漏点已移除】旧实现在此处遍历 localOnly 并逐个 push：
      //   const localOnly = Object.keys(this.getAll()).filter(key => !(key in remote) ...)
      //   for (const key of localOnly) await this.push(key, this.get(key))
      // 加入新家庭后 remote 为空或不含旧键，旧家庭数据会被全量上传到新家庭。
      // 现在：本地独有数据只保留在当前作用域，等待用户显式编辑/导入时上传。

      this.hydrated = true
      this.lastSyncedAt = new Date()
      this.setStatus('idle')
      this.emit()
    } catch {
      this.setStatus('offline')
    }
  }

  /** 手动触发全量同步（UI 上的“立即同步”）：只重新拉取，不上传本地历史数据 */
  async syncNow() {
    this.hydrated = false
    await this.hydrate(true)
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
