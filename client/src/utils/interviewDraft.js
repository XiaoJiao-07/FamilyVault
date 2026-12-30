// R51.2 / R51.3 · 采访草稿与待上传原声的可靠性存储（前端本地）
//
// 设计目标：
// 1. 草稿只留在本机（storage.LOCAL_ONLY 中的 interview_draft），不参与云端同步；
// 2. 草稿按 [家庭作用域 + 当前用户 + 采访会话] 隔离：
//    - 家庭：storage 的 dataKey 已按 activeFamilyId 分命名空间；
//    - 用户：草稿内记录 ownerUserId，读取时与当前登录用户比对，不一致不恢复；
//    - 会话：草稿内保存 sessionId，恢复时按同一会话继续，不与其他会话混合。
// 3. 原始录音（Blob）无法放进 localStorage，放入 IndexedDB 并按同样的作用域 + 任务 id 隔离；
// 4. R51.3：本地持久化结果必须结构化区分——
//    - indexeddb：已可靠写入本机 IndexedDB（durable=true）；
//    - memory：IndexedDB 不可用/写入失败，仅退回到当前页面内存暂存（durable=false）；
//    - none：连内存暂存都失败（durable=false）。
//    调用方不得把 memory / none 描述为「已保存到本机」。
import storage, { STORAGE_KEYS } from './storage.js'

const DRAFT_VERSION = 1
const DB_NAME = 'familyvault_interview_audio'
const DB_STORE = 'pending_audio'

export const PERSISTENCE = Object.freeze({
  INDEXEDDB: 'indexeddb',
  MEMORY: 'memory',
  NONE: 'none'
})

function persistResult(ok, persistence, extra = {}) {
  return {
    ok,
    persistence,
    durable: persistence === PERSISTENCE.INDEXEDDB,
    ...extra
  }
}

/** 当前本地身份（家庭 + 用户）；用于草稿归属与待上传原声的键 */
export function currentScope() {
  const user = (typeof storage.currentUser === 'function' && storage.currentUser()) || {}
  const userId = user.id ?? user.userId ?? user.user_id ?? null
  return {
    familyId: storage.getActiveFamilyId() == null ? null : String(storage.getActiveFamilyId()),
    userId: userId == null ? null : String(userId)
  }
}

/** 两个作用域是否一致（家庭 + 用户） */
export function scopeMatches(a, b) {
  if (!a || !b) return false
  if (a.familyId == null || b.familyId == null) return false
  return String(a.familyId) === String(b.familyId) &&
    String(a.userId ?? '') === String(b.userId ?? '')
}

/** 草稿是否属于给定作用域（家庭 + 用户）；纯函数，便于单测 */
export function draftMatchesScope(draft, scope) {
  if (!draft || typeof draft !== 'object' || !scope) return false
  if (scope.familyId == null) return false
  if (String(draft.familyId ?? '') !== String(scope.familyId)) return false
  // 用户维度必须严格一致：同一家庭的其他成员不能看到这份未完成采访
  const draftOwner = draft.ownerUserId == null ? null : String(draft.ownerUserId)
  const currentOwner = scope.userId == null ? null : String(scope.userId)
  return draftOwner === currentOwner
}

/**
 * 写入草稿（带品牌与归属字段）
 * @returns {boolean} 本地写入是否成功（失败不抛错，由调用方决定是否提示）
 */
export function saveDraft(draft) {
  const scope = currentScope()
  if (scope.familyId == null) return false
  if (!draft || !Array.isArray(draft.messages) || draft.messages.length === 0) return false
  try {
    const payload = {
      ...draft,
      version: DRAFT_VERSION,
      familyId: scope.familyId,
      ownerUserId: scope.userId,
      updatedAt: Date.now()
    }
    return storage.set(STORAGE_KEYS.INTERVIEW_DRAFT, payload)
  } catch {
    return false
  }
}

/** 读取当前用户 + 当前家庭下可恢复的草稿；不匹配或空草稿返回 null */
export function readDraft() {
  const scope = currentScope()
  if (scope.familyId == null) return null
  let draft = null
  try {
    draft = storage.get(STORAGE_KEYS.INTERVIEW_DRAFT, null)
  } catch {
    draft = null
  }
  if (!draftMatchesScope(draft, scope)) return null
  if (!Array.isArray(draft.messages) || draft.messages.length === 0) return null
  return draft
}

export function clearDraft() {
  try {
    return storage.remove(STORAGE_KEYS.INTERVIEW_DRAFT)
  } catch {
    return false
  }
}

/* --------------------------- 待上传原声（IndexedDB） --------------------------- */

const memoryAudio = new Map() // 无 IndexedDB 环境（旧浏览器/测试）下的后备存储
let dbPromise = null

function audioKeyForScope(scope, jobId) {
  return `${scope.familyId || 'none'}:${scope.userId || 'anon'}:${jobId}`
}

function hasIndexedDB() {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function'
  } catch {
    return false
  }
}

function memoryPut(key, entry) {
  try {
    memoryAudio.set(key, entry)
    return true
  } catch {
    return false
  }
}

function fallbackMemory(key, entry, reason) {
  if (memoryPut(key, entry)) {
    return persistResult(true, PERSISTENCE.MEMORY, { key, memoryOnly: true, reason })
  }
  return persistResult(false, PERSISTENCE.NONE, { key, reason: `${reason || 'memory-failed'}:memory-put-failed` })
}

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      let req
      try {
        req = indexedDB.open(DB_NAME, 1)
      } catch (err) {
        reject(err)
        return
      }
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE, { keyPath: 'key' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error || new Error('indexedDB open failed'))
      req.onblocked = () => reject(new Error('indexedDB open blocked'))
    }).catch((err) => {
      // 失败不缓存被拒绝的 Promise，下次重试仍可重新连接
      dbPromise = null
      throw err
    })
  }
  return dbPromise
}

function runTx(db, mode, executor) {
  return new Promise((resolve, reject) => {
    let tx
    try {
      tx = db.transaction(DB_STORE, mode)
    } catch (err) {
      reject(err)
      return
    }
    const store = tx.objectStore(DB_STORE)
    let result
    try {
      const req = executor(store)
      if (req) req.onsuccess = () => { result = req.result }
    } catch (err) {
      reject(err)
      return
    }
    tx.oncomplete = () => resolve(result)
    tx.onerror = () => reject(tx.error || new Error('indexedDB tx failed'))
    tx.onabort = () => reject(tx.error || new Error('indexedDB tx aborted'))
  })
}

/**
 * 保留一段原始录音，并返回结构化持久化结果。
 * record: { blob, filename, duration, liveText, uploaded? }
 * @returns {Promise<{ok:boolean, persistence:'indexeddb'|'memory'|'none', durable:boolean, memoryOnly?:boolean, key?:string, reason?:string}>}
 *  - ok=true & persistence='indexeddb'：已可靠写入本机
 *  - ok=true & persistence='memory'  ：仅当前页面内存暂存（刷新/关闭可能丢失）
 *  - ok=false & persistence='none'  ：本地持久化完全失败（调用方应继续保留内存中的 Blob）
 */
export async function savePendingAudio(jobId, record) {
  if (!jobId || !record || !record.blob) {
    return persistResult(false, PERSISTENCE.NONE, { reason: 'invalid-record' })
  }
  const scope = currentScope()
  if (scope.familyId == null) {
    return persistResult(false, PERSISTENCE.NONE, { reason: 'no-family-scope' })
  }
  const key = audioKeyForScope(scope, jobId)
  const entry = {
    key,
    jobId,
    familyId: scope.familyId,
    ownerUserId: scope.userId,
    blob: record.blob,
    filename: record.filename || '',
    duration: Number(record.duration) || 0,
    liveText: record.liveText || '',
    uploaded: record.uploaded || null,
    savedAt: Date.now()
  }
  if (!hasIndexedDB()) {
    return fallbackMemory(key, entry, 'indexeddb-unavailable')
  }
  try {
    const db = await openDb()
    await runTx(db, 'readwrite', (store) => store.put(entry))
    memoryAudio.delete(key)
    return persistResult(true, PERSISTENCE.INDEXEDDB, { key })
  } catch (err) {
    const reason = (err && (err.name || err.message)) || 'indexeddb-write-failed'
    return fallbackMemory(key, entry, String(reason))
  }
}

/** 取回当前用户 + 当前家庭下的待上传原声；不匹配返回 null。返回值带 persistence 标记来源。 */
export async function loadPendingAudio(jobId) {
  if (!jobId) return null
  const scope = currentScope()
  if (scope.familyId == null) return null
  const key = audioKeyForScope(scope, jobId)
  if (memoryAudio.has(key)) {
    return { ...memoryAudio.get(key), persistence: PERSISTENCE.MEMORY, durable: false }
  }
  if (!hasIndexedDB()) return null
  try {
    const db = await openDb()
    const entry = await runTx(db, 'readonly', (store) => store.get(key))
    if (!entry || !entry.blob) return null
    if (String(entry.familyId) !== String(scope.familyId)) return null
    if (String(entry.ownerUserId ?? '') !== String(scope.userId ?? '')) return null
    return { ...entry, persistence: PERSISTENCE.INDEXEDDB, durable: true }
  } catch {
    return null
  }
}

export async function removePendingAudio(jobId) {
  if (!jobId) return
  const scope = currentScope()
  if (scope.familyId == null) return
  const key = audioKeyForScope(scope, jobId)
  memoryAudio.delete(key)
  if (!hasIndexedDB()) return
  try {
    const db = await openDb()
    await runTx(db, 'readwrite', (store) => store.delete(key))
  } catch {
    /* 清不掉时下沉为残留记录：下次重试成功后仍会尝试清理 */
  }
}

/** 丢弃草稿时清掉当前作用域下的全部待上传原声（不影响其他家庭/用户） */
export async function clearPendingAudioForScope() {
  const scope = currentScope()
  if (scope.familyId == null) return
  const prefix = `${scope.familyId}:${scope.userId || 'anon'}:`
  for (const key of [...memoryAudio.keys()]) {
    if (key.startsWith(prefix)) memoryAudio.delete(key)
  }
  if (!hasIndexedDB()) return
  try {
    const db = await openDb()
    const keys = await runTx(db, 'readonly', (store) => store.getAllKeys())
    const mine = (keys || []).filter((k) => typeof k === 'string' && k.startsWith(prefix))
    if (!mine.length) return
    await runTx(db, 'readwrite', (store) => {
      mine.forEach((k) => store.delete(k))
    })
  } catch {
    /* 忽略清理失败 */
  }
}

/* --------------------------- M01「仅保留文字」事务 --------------------------- */
// 数据保护原则：先构建仅保留文字后的待保存记录并持久化，检查结果；
// 成功后才提交内存状态并清理原声缓存；失败时原声与原始状态完整保留，
// 调用方不得继续退出/结束，也不得显示完成。

/** 构建一条消息「仅保留文字」后的副本（不修改原消息） */
export function textOnlyMessageCopy(message, placeholderText) {
  const copy = { ...message }
  copy.audioStatus = 'text_only'
  copy.audioPersist = PERSISTENCE.NONE
  copy.audioDropped = true
  delete copy.audioRecordSaved
  delete copy.audioUploaded
  if (placeholderText && String(copy.text || '').includes('（原声待上传）')) {
    copy.text = placeholderText
  }
  return copy
}

/** 构建待保存候选：目标消息转为仅文字、对应待处理任务移除，其余原样复制 */
export function buildTextOnlyCandidate(messages, pendingJobs, target, placeholderText) {
  const jobId = target && target.audioJobId
  return {
    messages: (messages || []).map((m) => (m === target ? textOnlyMessageCopy(m, placeholderText) : { ...m })),
    pendingJobs: (pendingJobs || []).filter((j) => !jobId || !j || j.id !== jobId).map((j) => ({ ...j }))
  }
}

/**
 * 执行一次「仅保留文字」事务。
 * persist(candidate) -> boolean：持久化候选记录并返回是否真的写入成功；
 * commit()：持久化成功后把内存状态切换为仅文字；
 * cleanup()：提交后清理原声缓存（内存记录 + IndexedDB）。
 * 已是仅文字且原声已丢弃时幂等返回，不重复持久化/清理、不重复创建记录。
 */
export async function runTextOnlyTransaction({ target, candidate, persist, commit, cleanup }) {
  if (!target) return { ok: false, reason: 'no-target' }
  if (target.audioStatus === 'text_only' && target.audioDropped) {
    return { ok: true, alreadyApplied: true }
  }
  let saved = false
  try {
    saved = await persist(candidate)
  } catch {
    saved = false
  }
  if (!saved) return { ok: false, reason: 'persist-failed' }
  if (commit) commit()
  if (cleanup) await cleanup()
  return { ok: true }
}

/**
 * 批量「仅保留文字」（结束采访/离开页面/多段待处理共用）：
 * 逐段执行，首段失败立即停止，后续段不处理；已成功的段保持仅文字，
 * 失败段原声保留。返回 ok=false 时调用方必须留在本页、不得显示完成。
 */
export async function runTextOnlyBatch(targets, applyOne) {
  const completed = []
  for (const target of targets || []) {
    const result = await applyOne(target)
    if (!result || !result.ok) {
      return { ok: false, completed, failedTarget: target, reason: (result && result.reason) || 'persist-failed' }
    }
    completed.push(target)
  }
  return { ok: true, completed }
}

/* ---------------- M01 补修：退出风险识别与处理目标统一 ---------------- */
// 根因（ChatGPT 复核 P1）：旧 unsafeAudioCount 同时统计消息与额外 pendingJobs，
// 但退出处理只用 unsafeAudioMessages 执行 runTextOnlyBatch。已上传待保存
// （done + audioRecordSaved=false + uploaded_pending_save）不在消息集合里，
// 于是 count=1、处理目标=0、路由却允许离开。
// 修复：风险识别、计数、退出处理、结束采访、单段操作共用 collectAudioRisks
// 这一个数据源；处理后必须用同一函数复检，仍有风险不得退出。

const RISK_JOB_STATUSES = new Set(['failed', 'uploading', 'uploaded_pending_save'])

function normalizeRecords(records) {
  const map = new Map()
  if (!records) return map
  if (records instanceof Map) {
    for (const [id, rec] of records) if (id && rec) map.set(String(id), rec)
  } else if (Array.isArray(records)) {
    for (const rec of records) if (rec && rec.id) map.set(String(rec.id), rec)
  } else if (typeof records === 'object') {
    for (const [id, rec] of Object.entries(records)) if (rec) map.set(String(id), rec)
  }
  return map
}

/**
 * 收集全部未可靠保存的录音风险（消息 + pendingJobs + 内存记录三方合并去重）。
 * 覆盖：failed、uploading、uploaded_pending_save、memory/none 暂存、
 * 尚未建立消息关联的 pendingJob。
 * 已可靠落本机（IndexedDB）且有消息关联的 failed 任务可恢复，不算退出风险；
 * 已上传但关联记录未保存的无论暂存介质都算风险，必须先重试保存媒体引用。
 * 每条风险的 action：
 *  - retry-save-reference：已上传，只补保存关联引用，绝不重复上传、不当文字丢弃
 *  - text-only：未上传且有消息关联，用户明确确认后才可仅保留文字
 *  - blocked：无消息关联或无法可靠处理，必须阻止退出并提示恢复
 */
export function collectAudioRisks(messages = [], pendingJobs = [], records = null) {
  const recordMap = normalizeRecords(records)
  const messageByJobId = new Map()
  for (const m of messages || []) {
    if (m && m.audioJobId && m.audioStatus !== 'text_only' && !m.audioDropped) {
      messageByJobId.set(String(m.audioJobId), m)
    }
  }
  const jobById = new Map()
  for (const j of pendingJobs || []) {
    if (j && j.id) jobById.set(String(j.id), j)
  }

  const ids = []
  const seen = new Set()
  const addId = (id) => {
    const key = String(id)
    if (!seen.has(key)) { seen.add(key); ids.push(key) }
  }
  for (const m of messages || []) if (m && m.audioJobId) addId(m.audioJobId)
  for (const j of pendingJobs || []) if (j && j.id) addId(j.id)
  for (const id of recordMap.keys()) addId(id)

  const risks = []
  for (const id of ids) {
    const message = messageByJobId.get(id) || null
    const job = jobById.get(id) || null
    const record = recordMap.get(id) || null
    const uploadedFilename =
      (record && record.uploaded && record.uploaded.filename) ||
      (message && message.audioStatus === 'done' && message.audio) ||
      ''
    const uploaded = Boolean(
      uploadedFilename ||
      (job && job.status === 'uploaded_pending_save') ||
      (message && message.audioUploaded)
    )
    const persistence =
      (job && job.persistence) ||
      (message && message.audioPersist) ||
      (record && record.persistence) ||
      PERSISTENCE.NONE
    const durable = persistence === PERSISTENCE.INDEXEDDB

    const messageRisk = Boolean(message) && (
      (message.audioStatus === 'failed' && message.audioPersist !== PERSISTENCE.INDEXEDDB) ||
      (message.audioStatus === 'done' && message.audioRecordSaved === false) ||
      message.audioStatus === 'uploading'
    )
    const jobRisk = Boolean(job) && RISK_JOB_STATUSES.has(job.status) && (
      !durable ||
      job.status === 'uploaded_pending_save' ||
      !message
    )
    const recordRisk = Boolean(record) && !message && !job && Boolean(record.blob || uploaded)
    if (!messageRisk && !jobRisk && !recordRisk) continue

    const status = (job && job.status) ||
      (uploaded ? 'uploaded_pending_save' : (message && message.audioStatus) || 'failed')
    let action
    let reason
    if (uploaded && message) {
      action = 'retry-save-reference'
      reason = 'uploaded-pending-save'
    } else if (!message) {
      action = 'blocked'
      reason = uploaded ? 'uploaded-without-message' : 'unlinked-pending-job'
    } else {
      action = 'text-only'
      reason = status === 'uploading' ? 'uploading-not-durable' : 'not-durably-saved'
    }
    risks.push({
      id,
      message,
      job,
      record,
      status,
      persistence,
      durable,
      uploaded,
      uploadedFilename,
      linked: Boolean(message),
      action,
      reason
    })
  }
  return risks
}

/**
 * 统一退出决策：结束采访与路由离开共用。
 * 顺序：已上传的先重试保存媒体引用（不重复上传、不丢弃）→ 未上传且有消息
 * 关联的须用户明确确认才仅保留文字（先持久化再删原声，由 applyTextOnly 保证）
 * → 无消息关联/上传进行中/任一步失败都阻止退出。
 * 处理后用 collectAudioRisks 复检；仍有风险一律 ok=false。
 * confirmTextOnly(risks) -> boolean；不提供时视为未确认，不丢弃任何原声。
 */
export async function resolveAudioExit({
  getState,
  retrySaveReference,
  applyTextOnly,
  confirmTextOnly,
  isUploadActive
} = {}) {
  const state = () => {
    const s = (typeof getState === 'function' && getState()) || {}
    return collectAudioRisks(s.messages || [], s.pendingJobs || [], s.records || null)
  }
  const initial = state()
  const handled = []
  const blocked = []
  if (!initial.length) {
    return { ok: true, initialCount: 0, handled, remaining: [], blocked }
  }

  // 1) 已上传待保存：优先重试保存媒体引用，失败即阻止，不进入文字丢弃
  for (const risk of initial.filter((r) => r.action === 'retry-save-reference')) {
    let saved = false
    try {
      saved = typeof retrySaveReference === 'function' && await retrySaveReference(risk)
    } catch {
      saved = false
    }
    if (saved) handled.push(risk.id)
    else blocked.push({ ...risk, blockReason: 'retry-save-reference-failed' })
  }

  // 2) 无消息关联：无法可靠持久化/关联，阻止退出并提示恢复
  for (const risk of initial.filter((r) => r.action === 'blocked')) {
    blocked.push({ ...risk, blockReason: risk.reason })
  }

  // 3) 未上传：上传进行中先等；其余须用户明确确认才仅保留文字
  const textOnlyRisks = initial.filter((r) => r.action === 'text-only')
  const activeRisks = []
  const discardable = []
  for (const risk of textOnlyRisks) {
    let active = false
    try {
      active = typeof isUploadActive === 'function' && Boolean(isUploadActive(risk))
    } catch {
      active = true
    }
    if (active) activeRisks.push(risk)
    else discardable.push(risk)
  }
  for (const risk of activeRisks) {
    blocked.push({ ...risk, blockReason: 'upload-in-progress' })
  }
  if (discardable.length) {
    let confirmed = false
    try {
      confirmed = typeof confirmTextOnly === 'function' && Boolean(await confirmTextOnly(discardable))
    } catch {
      confirmed = false
    }
    if (!confirmed) {
      for (const risk of discardable) blocked.push({ ...risk, blockReason: 'text-only-not-confirmed' })
    } else {
      for (const risk of discardable) {
        let done = false
        try {
          done = typeof applyTextOnly === 'function' && await applyTextOnly(risk.message, risk)
        } catch {
          done = false
        }
        if (done) {
          handled.push(risk.id)
        } else {
          // 首段持久化失败即停：后续段不处理，原声全部保留
          blocked.push({ ...risk, blockReason: 'text-only-persist-failed' })
          break
        }
      }
    }
  }

  // 4) 复检：处理目标与计数同源，仍有风险不得退出
  const remaining = state()
  return {
    ok: remaining.length === 0,
    initialCount: initial.length,
    handled,
    remaining,
    blocked
  }
}
