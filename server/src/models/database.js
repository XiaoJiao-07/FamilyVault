import initSqlJs from 'sql.js'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { fileURLToPath } from 'url'
import bcrypt from 'bcryptjs'
import { applySchema, getUserVersion, CURRENT_SCHEMA_VERSION } from './schema.js'
import { revokeAllActiveAuthSessions } from '../services/authSessions.js'
import { getDatabasePath } from '../config/paths.js'
import { isWeakSecret } from '../config/env.js'
import { syncDirectoryStrict } from '../utils/durableDirectorySync.js'
import {
  acquireInstanceLock,
  releaseInstanceLock,
  verifyInstanceLockHeld,
  preflightInstanceLockEnvironment,
  LOCK_ERROR_CODES
} from '../utils/singleInstanceLock.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

let db = null
let SQL = null
let saveSequence = 0
// 第四十六阶段：数据目录单实例互斥锁（由 database 托管：仅在数据库正常关闭后释放）
let instanceLockHandle = null
let dbInitialized = false
let dbInitPromise = null
let lastLockRelease = null
let closeDatabaseHookForTests = null

/**
 * 持久化健康状态：
 * - healthy=false 表示最近一次写盘失败（错误已向调用方暴露）；
 * - degraded=true 表示写盘失败后连内存回滚也失败，进程进入只读降级，
 *   所有经 runPersistedMutation 的写操作在修改前即被拒绝（返回 503）。
 * 常规失败会先回滚内存到写前快照，保持「内存 = 磁盘」，下一次写仍可重试。
 */
const persistenceState = {
  healthy: true,
  degraded: false,
  lastError: null,
  lastFailureAt: null,
  lastSuccessAt: null,
  failureCount: 0,
  lastRestoreError: null,
  // 第四十六阶段：只读降级原因与单实例锁丢失标记
  degradedReason: null,
  lockLost: false,
  lockLostAt: null
}

/**
 * 数据库句柄：对 sql.js Database 的稳定包装。
 * 持久化失败时可在不替换调用方引用的情况下恢复写前快照（关闭旧实例并载入快照），
 * 保证路由/服务持有的句柄后续仍指向一致的内存数据库。
 */
class DatabaseHandle {
  constructor(database, { isProduction = false } = {}) {
    this._db = database
    this.isProduction = isProduction
    this.closed = false
  }

  run(...args) {
    return this._db.run(...args)
  }

  exec(...args) {
    return this._db.exec(...args)
  }

  prepare(...args) {
    return this._db.prepare(...args)
  }

  export() {
    return this._db.export()
  }

  getRowsModified() {
    return this._db.getRowsModified()
  }

  captureSnapshot() {
    return Buffer.from(this._db.export())
  }

  restoreSnapshot(buffer) {
    if (!SQL) throw new Error('sql.js is not initialised')
    const next = new SQL.Database(buffer)
    next.run('PRAGMA foreign_keys = ON')
    try { this._db.close() } catch { /* 关闭旧实例失败不阻断恢复 */ }
    this._db = next
    this.closed = false
  }

  close() {
    this.closed = true
    return this._db.close()
  }
}

/**
 * 第十九阶段 P1：启动时数据库完整性与 .bak 自动恢复
 *
 * 规则：
 * - 主库必须可读、PRAGMA integrity_check = ok、核心表与关键列齐全、user_version 不高于当前支持版本；
 * - 主库损坏时，.bak 必须用独立 SQLite 实例通过同样的完整性与 Schema 校验才允许恢复；
 * - 恢复前把损坏主库重命名隔离保留（绝不覆盖/删除唯一故障证据），再用临时文件 + fsync + 原子 rename 恢复；
 * - 主库和备份都不可用时 fail-closed 拒绝启动，绝不创建空数据库冒充恢复成功；
 * - 恢复记录只包含时间、来源、结果与安全分类，不包含任何用户数据、密钥或密码。
 */
const REQUIRED_SCHEMA_COLUMNS = {
  users: ['id', 'username', 'password_hash', 'role'],
  invitation_codes: ['id', 'code', 'is_active'],
  families: ['id', 'name', 'invite_code'],
  family_memberships: ['family_id', 'user_id', 'role'],
  family_data: ['family_id', 'data_key', 'value', 'version'],
  media_files: ['id', 'filename', 'family_id', 'kind']
}

// 第二十阶段：Schema v3 新增 auth_sessions。旧版本（v1/v2）数据库允许启动后由迁移补齐该表，
// 只有声明为 v3 及以上的数据库才要求该表/列已存在（防止 v3 库缺失会话表时被误判为完整）。
// 第四十九阶段：Schema v4 新增家庭共享相册表；v4 数据库必须包含对应表与关键列。
// W13：Schema v5 新增身份与亲属关系模型表；v5 数据库必须包含对应表与关键列。
const VERSIONED_REQUIRED_SCHEMA_COLUMNS = {
  3: {
    auth_sessions: ['id', 'user_id', 'expires_at', 'revoked_at']
  },
  4: {
    family_albums: ['id', 'family_id', 'name', 'cover_media_id', 'created_by', 'deleted_at', 'version'],
    family_album_items: ['id', 'family_id', 'album_id', 'media_id', 'uploaded_by', 'captured_at', 'added_at', 'deleted_at', 'version']
  },
  5: {
    persons: ['id', 'family_id', 'display_name', 'gender', 'birth_date', 'is_deceased', 'legacy_member_id'],
    person_account_links: ['id', 'family_id', 'person_id', 'user_id', 'link_status'],
    person_relationships: ['id', 'family_id', 'from_person_id', 'to_person_id', 'relation_type'],
    personal_aliases: ['id', 'family_id', 'owner_user_id', 'target_person_id', 'alias'],
    kinship_migration_audit: ['id', 'family_id', 'action']
  }
}

const INITIAL_RECOVERY_STATE = {
  checked: false,
  recovered: false,
  at: null,
  source: null,
  result: null,
  quarantineFile: null,
  mainStatus: null,
  backupStatus: null,
  backupSchemaVersion: null
}

const recoveryState = { ...INITIAL_RECOVERY_STATE }

// 第二十一阶段：本次进程打开数据库时是否实际执行了 .bak 恢复
let openedFromBackupRecovery = false
// 仅测试使用：故障注入（模拟恢复后撤销会话写盘失败），生产环境为 null
let recoveryRevocationSaveHookForTests = null
// 仅测试使用：恢复流程阶段钩子（在真实恢复流程的持久化边界模拟进程崩溃），生产环境为 null
let recoveryFlowHookForTests = null

export function getDatabaseRecoveryState() {
  return { ...recoveryState }
}

/** 仅测试使用：重置恢复状态记录 */
export function resetDatabaseRecoveryStateForTests() {
  Object.assign(recoveryState, INITIAL_RECOVERY_STATE)
  openedFromBackupRecovery = false
  recoveryRevocationSaveHookForTests = null
  recoveryFlowHookForTests = null
}

/** 仅测试使用：在恢复流程各持久化阶段边界注入钩子（用于子进程模拟崩溃） */
export function setRecoveryFlowHookForTests(hook) {
  recoveryFlowHookForTests = typeof hook === 'function' ? hook : null
}

function runRecoveryFlowHookForTests(stage) {
  if (recoveryFlowHookForTests) recoveryFlowHookForTests(stage)
}

/** 仅测试使用：注入恢复后撤销会话的落盘函数（用于模拟写盘失败，必须拒绝启动） */
export function setRecoverySessionRevocationSaveHookForTests(hook) {
  recoveryRevocationSaveHookForTests = typeof hook === 'function' ? hook : null
}

/** 恢复后待撤销会话的持久化标记文件路径（与数据库同目录，非 .bak，不包含任何用户/会话数据） */
export function recoveryPendingMarkerPath(dbPath) {
  return `${dbPath}.recovery-pending`
}

const RECOVERY_PENDING_MARKER_VERSION = 1

// 第二十五阶段：严格目录持久化实现抽取至 utils/durableDirectorySync.js，
// 数据库恢复与媒体备份/恢复共用同一 syncDirectoryStrict() 语义，避免两套持久化机制。

/**
 * 持久化“恢复待撤销会话”标记：
 * 创建临时文件（0600）→ 写入 → fsync 文件 → 关闭 → 原子 rename → fsync 父目录。
 * 只有父目录 fsync 成功返回，标记才算获得可靠持久化保障；任何一步失败都抛错（附 recoveryMarkerStage），
 * 调用方不得继续隔离损坏主库或替换正式数据库。
 */
function writeRecoveryPendingMarker(fsImpl, markerPath, payload, options = {}) {
  const dir = path.dirname(markerPath)
  const tmpPath = `${markerPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  let fd = null
  let stage = 'create'
  try {
    fd = fsImpl.openSync(tmpPath, 'wx', 0o600)
    stage = 'write'
    writeBufferFully(fsImpl, fd, Buffer.from(JSON.stringify(payload), 'utf8'))
    stage = 'file-fsync'
    fsImpl.fsyncSync(fd)
    stage = 'close'
    fsImpl.closeSync(fd)
    fd = null
    stage = 'rename'
    fsImpl.renameSync(tmpPath, markerPath)
  } catch (error) {
    if (fd != null) { try { fsImpl.closeSync(fd) } catch { /* ignore */ } }
    try { fsImpl.unlinkSync(tmpPath) } catch { /* ignore */ }
    error.recoveryMarkerStage = stage
    throw error
  }
  try {
    syncDirectoryStrict(fsImpl, dir, options)
  } catch (error) {
    // 标记文件已 rename 但目录项持久化未获确认：本流程尚未触碰主库；严格移除标记（同样要求 fsync 父目录），
    // 并把清理结果附在错误上供调用方如实记录。若移除未获确认，标记可能残留，只会使下次启动额外撤销会话（安全方向）。
    const cleanup = removeRecoveryPendingMarker(fsImpl, markerPath, options)
    error.markerCleanup = cleanup
    error.recoveryMarkerStage = 'directory-fsync'
    throw error
  }
}

/**
 * 第二十三阶段：删除恢复待撤销标记并严格 fsync 父目录（fail-closed 语义，覆盖全部 .recovery-pending 删除路径）。
 * - 只有实际 unlink 成功且随后父目录 fsync 成功，才返回 cleared:true；
 * - unlink 失败或父目录 fsync 失败均返回 cleared:false 与失败阶段/错误码，不吞掉“未获确认”的事实；
 * - 标记本来不存在时 existed:false、cleared:false（未执行 unlink，不能宣称已可靠清除）；
 * - 调用方须自行决定 fail-closed：恢复后正常启动路径清理失败必须拒绝启动，不得在标记状态不确定时创建新会话。
 */
function removeRecoveryPendingMarker(fsImpl, markerPath, options = {}) {
  const status = {
    existed: false,
    cleared: false,
    stage: null,
    errorCode: null,
    directorySyncUnsupported: false,
    error: null
  }
  let existed
  try {
    existed = typeof fsImpl.existsSync !== 'function' || fsImpl.existsSync(markerPath)
  } catch (error) {
    status.stage = 'exists'
    status.errorCode = error?.code || null
    status.error = error
    return status
  }
  if (!existed) {
    status.stage = 'missing'
    return status
  }
  status.existed = true
  try {
    fsImpl.unlinkSync(markerPath)
  } catch (error) {
    status.stage = 'unlink'
    status.errorCode = error?.code || null
    status.error = error
    return status
  }
  runRecoveryFlowHookForTests('marker-unlinked')
  try {
    syncDirectoryStrict(fsImpl, path.dirname(markerPath), options)
  } catch (error) {
    status.stage = 'directory-fsync'
    status.errorCode = error?.code || null
    status.directorySyncUnsupported = error?.directorySyncUnsupported === true
    status.error = error
    return status
  }
  status.cleared = true
  return status
}

function markerCleanupLogFields(cleanup) {
  if (!cleanup) return {}
  return {
    markerCleanupCleared: cleanup.cleared,
    markerCleanupStage: cleanup.stage || undefined,
    markerCleanupErrorCode: cleanup.errorCode || undefined,
    markerCleanupDirectorySyncUnsupported:
      cleanup.stage === 'directory-fsync' ? cleanup.directorySyncUnsupported : undefined
  }
}

function logRecovery(level, payload) {
  const line = JSON.stringify({
    level,
    scope: 'database-recovery',
    ...payload
  })
  if (level === 'error') console.error(line)
  else console.warn(line)
}

/**
 * 用独立 SQLite 实例校验数据库字节：可读性 + integrity_check + 核心 Schema + user_version。
 * 不触碰磁盘文件，也不修改被校验的字节。
 */
export function inspectDatabaseBuffer(SQLImpl, buffer, options = {}) {
  const maxSchemaVersion = Number.isInteger(options.maxSchemaVersion)
    ? options.maxSchemaVersion
    : CURRENT_SCHEMA_VERSION
  if (!buffer || !buffer.length) {
    return { ok: false, reason: 'empty-file', recoveryAllowed: true }
  }
  let probe
  try {
    probe = new SQLImpl.Database(buffer)
  } catch {
    return { ok: false, reason: 'unreadable', recoveryAllowed: true }
  }
  try {
    const integrity = probe.exec('PRAGMA integrity_check')
    const rows = integrity.length ? integrity[0].values : []
    if (rows.length !== 1 || String(rows[0][0]).toLowerCase() !== 'ok') {
      return { ok: false, reason: 'integrity-check-failed', recoveryAllowed: true }
    }

    let version = 0
    try {
      version = getUserVersion(probe)
    } catch {
      return { ok: false, reason: 'unreadable', recoveryAllowed: true }
    }
    if (version > maxSchemaVersion) {
      return {
        ok: false,
        reason: 'schema-version-unsupported',
        recoveryAllowed: false,
        schemaVersion: version
      }
    }

    for (const [table, requiredColumns] of Object.entries(REQUIRED_SCHEMA_COLUMNS)) {
      const info = probe.exec(`PRAGMA table_info("${table}")`)
      if (!info.length || !info[0].values.length) {
        return { ok: false, reason: 'schema-incomplete', detail: `missing-table:${table}`, recoveryAllowed: true }
      }
      const nameIndex = info[0].columns.indexOf('name')
      const names = new Set(info[0].values.map(row => row[nameIndex]))
      for (const column of requiredColumns) {
        if (!names.has(column)) {
          return {
            ok: false,
            reason: 'schema-incomplete',
            detail: `missing-column:${table}.${column}`,
            recoveryAllowed: true
          }
        }
      }
    }

    for (const [minVersion, tables] of Object.entries(VERSIONED_REQUIRED_SCHEMA_COLUMNS)) {
      if (version < Number(minVersion)) continue
      for (const [table, requiredColumns] of Object.entries(tables)) {
        const info = probe.exec(`PRAGMA table_info("${table}")`)
        if (!info.length || !info[0].values.length) {
          return { ok: false, reason: 'schema-incomplete', detail: `missing-table:${table}`, recoveryAllowed: true }
        }
        const nameIndex = info[0].columns.indexOf('name')
        const names = new Set(info[0].values.map(row => row[nameIndex]))
        for (const column of requiredColumns) {
          if (!names.has(column)) {
            return {
              ok: false,
              reason: 'schema-incomplete',
              detail: `missing-column:${table}.${column}`,
              recoveryAllowed: true
            }
          }
        }
      }
    }

    return { ok: true, reason: 'ok', schemaVersion: version }
  } catch {
    return { ok: false, reason: 'unreadable', recoveryAllowed: true }
  } finally {
    try { probe.close() } catch { /* 校验实例关闭失败不影响结果 */ }
  }
}

function compactTimestamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

function uniqueEvidencePath(fsImpl, basePath) {
  for (let i = 0; i < 100; i += 1) {
    const candidate = i === 0 ? basePath : `${basePath}-${i}`
    if (!fsImpl.existsSync(candidate)) return candidate
  }
  throw new Error('无法为损坏数据库生成唯一证据文件名')
}

/**
 * 打开数据库文件：主库无效时从通过校验的 .bak 自动恢复。
 * 返回 { raw, recovery }；失败时抛错（fail-closed），绝不返回空数据库顶替损坏的主库。
 */
export function openDatabaseForPath(SQLImpl, dbPath, options = {}) {
  const fsImpl = options.fsImpl || fs
  const nowDate = typeof options.now === 'function' ? options.now() : new Date()
  const at = nowDate.toISOString()
  const maxSchemaVersion = Number.isInteger(options.maxSchemaVersion)
    ? options.maxSchemaVersion
    : CURRENT_SCHEMA_VERSION
  const bakPath = `${dbPath}.bak`
  Object.assign(recoveryState, INITIAL_RECOVERY_STATE, { checked: true, at })

  const mainExists = fsImpl.existsSync(dbPath)
  const bakExists = fsImpl.existsSync(bakPath)

  if (!mainExists && !bakExists) {
    recoveryState.result = 'fresh'
    recoveryState.mainStatus = 'missing'
    recoveryState.backupStatus = 'missing'
    return { raw: new SQLImpl.Database(), recovery: { ...recoveryState } }
  }

  let mainBuffer = null
  let mainValidation = null
  let mainStatus = 'missing'
  if (mainExists) {
    try {
      mainBuffer = fsImpl.readFileSync(dbPath)
      mainValidation = inspectDatabaseBuffer(SQLImpl, mainBuffer, { maxSchemaVersion })
      mainStatus = mainValidation.ok ? 'ok' : mainValidation.reason
    } catch {
      mainStatus = 'unreadable'
      mainValidation = { ok: false, reason: 'unreadable', recoveryAllowed: true }
    }
  }

  if (mainExists && mainValidation && mainValidation.ok) {
    recoveryState.result = 'not-needed'
    recoveryState.mainStatus = 'ok'
    recoveryState.backupStatus = bakExists ? 'present-not-needed' : 'missing'
    return { raw: new SQLImpl.Database(mainBuffer), recovery: { ...recoveryState } }
  }

  if (mainExists && mainValidation && mainValidation.recoveryAllowed === false) {
    recoveryState.result = 'refused-incompatible'
    recoveryState.mainStatus = mainStatus
    recoveryState.backupStatus = bakExists ? 'skipped' : 'missing'
    logRecovery('error', {
      event: 'database_recovery_refused',
      at,
      source: 'main',
      result: 'refused-incompatible',
      mainStatus,
      reason: 'schema-version-unsupported'
    })
    throw new Error(
      '数据库启动校验失败：主库 Schema 版本高于当前代码支持版本，拒绝降级启动；' +
      '不会自动回退到较旧备份，请使用匹配版本或按运行手册人工恢复'
    )
  }

  let bakBuffer = null
  let bakValidation = null
  let backupStatus = bakExists ? 'unreadable' : 'missing'
  if (bakExists) {
    try {
      bakBuffer = fsImpl.readFileSync(bakPath)
      bakValidation = inspectDatabaseBuffer(SQLImpl, bakBuffer, { maxSchemaVersion })
      backupStatus = bakValidation.ok ? 'ok' : bakValidation.reason
    } catch {
      bakValidation = { ok: false, reason: 'unreadable', recoveryAllowed: true }
      backupStatus = 'unreadable'
    }
  }

  if (!bakExists || !bakValidation || !bakValidation.ok) {
    recoveryState.result = 'refused'
    recoveryState.source = 'none'
    recoveryState.mainStatus = mainStatus
    recoveryState.backupStatus = backupStatus
    logRecovery('error', {
      event: 'database_recovery_refused',
      at,
      source: 'none',
      result: 'refused',
      mainStatus,
      backupStatus
    })
    throw new Error(
      '数据库启动失败（fail-closed）：正式数据库不可用且备份未通过完整性/Schema 校验；' +
      '已拒绝启动，未创建空数据库，未修改或删除主库与 .bak 文件，请按运行手册人工恢复'
    )
  }

  // 第二十一阶段：在替换正式数据库前先持久化“恢复待撤销会话”标记。
  // 若恢复后进程在撤销/落盘前崩溃，或撤销落盘失败被拒绝启动，下次启动仍能据此强制撤销会话；
  // 撤销成功落盘后由 initDatabase 清除标记。标记只含时间/版本/来源，不含 sid/JWT/密码/媒体 URL。
  // 第二十二阶段：标记必须经“写文件 → fsync → rename → fsync 父目录”确认持久化后才允许继续；
  // 父目录 fsync 失败（含平台/文件系统不支持）一律中止恢复，不得隔离主库或替换正式数据库。
  const markerPath = recoveryPendingMarkerPath(dbPath)
  try {
    writeRecoveryPendingMarker(fsImpl, markerPath, {
      version: RECOVERY_PENDING_MARKER_VERSION,
      at,
      reason: 'backup-recovery-pending-session-revocation'
    })
  } catch (error) {
    const stage = error?.recoveryMarkerStage || 'unknown'
    const code = error?.code || null
    const unsupported = error?.directorySyncUnsupported === true
    const cleanup = error?.markerCleanup || null
    recoveryState.result = 'recovery-marker-failed'
    recoveryState.mainStatus = mainStatus
    recoveryState.backupStatus = backupStatus
    logRecovery('error', {
      event: 'database_recovery_failed',
      at,
      source: 'backup',
      result: 'recovery-marker-failed',
      mainStatus,
      backupStatus,
      markerStage: stage,
      markerErrorCode: code,
      directorySyncUnsupported: stage === 'directory-fsync' ? unsupported : undefined,
      ...markerCleanupLogFields(cleanup)
    })
    throw new Error(
      `数据库恢复失败：无法可靠持久化恢复待处理标记（阶段：${stage}${code ? `，code：${code}` : ''}` +
      `${unsupported ? '，当前平台或文件系统不支持目录 fsync' : ''}），已中止恢复且未修改主库或备份`,
      { cause: error }
    )
  }
  runRecoveryFlowHookForTests('marker-persisted')

  // 只有备份通过完整性与 Schema 校验后才进入恢复流程
  let quarantinePath = null
  if (mainExists) {
    const evidenceBase = `${dbPath}.corrupt-${compactTimestamp(nowDate)}-${crypto.randomBytes(3).toString('hex')}`
    let quarantineStage = 'rename'
    try {
      quarantinePath = uniqueEvidencePath(fsImpl, evidenceBase)
      fsImpl.renameSync(dbPath, quarantinePath)
      quarantineStage = 'directory-fsync'
      syncDirectoryStrict(fsImpl, path.dirname(dbPath), options)
    } catch (error) {
      // 隔离重命名未获确认：若主库位置已空，尽力把损坏主库放回原位（保持启动前状态便于重试/取证）
      if (quarantinePath && !fsImpl.existsSync(dbPath)) {
        try { fsImpl.renameSync(quarantinePath, dbPath) } catch { /* 隔离文件仍保留，不覆盖证据 */ }
      }
      const cleanup = removeRecoveryPendingMarker(fsImpl, markerPath, options)
      const code = error?.code || null
      const unsupported = error?.directorySyncUnsupported === true
      recoveryState.result = 'quarantine-failed'
      recoveryState.mainStatus = mainStatus
      recoveryState.backupStatus = backupStatus
      logRecovery('error', {
        event: 'database_recovery_failed',
        at,
        source: 'backup',
        result: 'quarantine-failed',
        mainStatus,
        backupStatus,
        quarantineStage,
        quarantineErrorCode: code,
        directorySyncUnsupported: quarantineStage === 'directory-fsync' ? unsupported : undefined,
        ...markerCleanupLogFields(cleanup)
      })
      throw new Error(
        quarantineStage === 'directory-fsync'
          ? `数据库恢复失败：损坏主库隔离重命名的父目录 fsync 失败或不被支持（code：${code || 'unknown'}），无法确认证据持久化，已中止恢复且未替换正式数据库`
          : '数据库恢复失败：无法保留损坏主库作为故障证据，已中止恢复且未覆盖主库或备份'
      )
    }
  }
  if (quarantinePath) runRecoveryFlowHookForTests('quarantine-persisted')

  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  const tmpPath = `${dbPath}.recover.tmp-${token}`
  let fd = null
  try {
    fd = fsImpl.openSync(tmpPath, 'wx', 0o600)
    writeBufferFully(fsImpl, fd, bakBuffer)
    fsImpl.fsyncSync(fd)
    fsImpl.closeSync(fd)
    fd = null
    fsImpl.renameSync(tmpPath, dbPath)
  } catch {
    if (fd != null) { try { fsImpl.closeSync(fd) } catch { /* ignore */ } }
    try { fsImpl.unlinkSync(tmpPath) } catch { /* ignore */ }
    // 恢复中断：best-effort 把隔离的损坏主库放回原位，保持启动前状态便于重试/取证
    if (quarantinePath && !fsImpl.existsSync(dbPath)) {
      try { fsImpl.renameSync(quarantinePath, dbPath) } catch { /* 隔离文件仍保留，不覆盖证据 */ }
    }
    const cleanup = removeRecoveryPendingMarker(fsImpl, markerPath, options)
    recoveryState.result = 'recovery-interrupted'
    recoveryState.mainStatus = mainStatus
    recoveryState.backupStatus = backupStatus
    logRecovery('error', {
      event: 'database_recovery_failed',
      at,
      source: 'backup',
      result: 'recovery-interrupted',
      mainStatus,
      backupStatus,
      quarantineFile: quarantinePath ? path.basename(quarantinePath) : null,
      ...markerCleanupLogFields(cleanup)
    })
    throw new Error('数据库恢复中断：未能原子替换正式数据库文件；原备份与故障证据已保留，修复存储问题后可重试启动')
  }

  // 第二十二阶段：正式数据库 rename 后必须 fsync 父目录，确认“隔离重命名 + 新主库替换”的目录项均已持久化。
  // 失败时恢复结果未获确认：保留恢复待撤销标记、隔离证据与 .bak，拒绝本次启动；
  // 下次启动若主库已是恢复出的有效库，将凭标记强制撤销历史会话后再提供服务。
  try {
    syncDirectoryStrict(fsImpl, path.dirname(dbPath), options)
  } catch (error) {
    const code = error?.code || null
    const unsupported = error?.directorySyncUnsupported === true
    recoveryState.result = 'recovery-replace-durability-failed'
    recoveryState.mainStatus = mainStatus
    recoveryState.backupStatus = backupStatus
    recoveryState.quarantineFile = quarantinePath ? path.basename(quarantinePath) : null
    logRecovery('error', {
      event: 'database_recovery_failed',
      at,
      source: 'backup',
      result: 'recovery-replace-durability-failed',
      mainStatus,
      backupStatus,
      quarantineFile: recoveryState.quarantineFile,
      directorySyncStage: 'after-database-replace',
      directorySyncErrorCode: code,
      directorySyncUnsupported: unsupported
    })
    throw new Error(
      `数据库恢复中断：正式数据库已替换但父目录 fsync 失败或不被当前平台/文件系统支持（code：${code || 'unknown'}），` +
      '无法确认恢复已持久化；已保留恢复待处理标记、隔离证据与 .bak 并拒绝启动，修复存储后重启将重新撤销历史会话',
      { cause: error }
    )
  }

  recoveryState.recovered = true
  recoveryState.result = 'recovered'
  recoveryState.source = 'backup'
  recoveryState.mainStatus = mainStatus
  recoveryState.backupStatus = 'ok'
  recoveryState.backupSchemaVersion = bakValidation.schemaVersion
  recoveryState.quarantineFile = quarantinePath ? path.basename(quarantinePath) : null
  logRecovery('warn', {
    event: 'database_recovered',
    at,
    source: 'backup',
    result: 'recovered',
    mainStatus,
    backupSchemaVersion: bakValidation.schemaVersion,
    quarantineFile: recoveryState.quarantineFile,
    recoveredBytes: bakBuffer.length,
    markerDirectorySynced: true
  })
  runRecoveryFlowHookForTests('database-replaced')
  return { raw: new SQLImpl.Database(bakBuffer), recovery: { ...recoveryState } }
}

// ---------------------------- 第四十六阶段：单实例互斥锁接线 ----------------------------

function logLockError(event, extra = {}) {
  try {
    console.error(JSON.stringify({
      level: 'error',
      scope: 'single-instance-lock',
      event,
      ...extra
    }))
  } catch { /* ignore */ }
}

function logLockInfo(event, extra = {}) {
  try {
    console.log(JSON.stringify({
      level: 'info',
      scope: 'single-instance-lock',
      event,
      ...extra
    }))
  } catch { /* ignore */ }
}

/** 获取数据库托管的数据目录独占锁（同一进程内幂等复用）；任何失败直接抛出拒绝启动。 */
async function acquireDatabaseInstanceLock() {
  if (instanceLockHandle && instanceLockHandle.released !== true) return instanceLockHandle
  const databasePath = getDatabasePath()
  // 预检（不创建锁）：拒绝不支持的共享文件系统、拒绝已被篡改/损坏的锁路径
  preflightInstanceLockEnvironment({ databasePath })
  const handle = await acquireInstanceLock({ databasePath, appVersion: '1.0.0', logger: console })
  handle.managedByDatabase = true
  instanceLockHandle = handle
  lastLockRelease = null
  logLockInfo('lock_acquired', {
    lockDir: handle.lockDir,
    pid: handle.record.pid,
    noncePrefix: handle.record.nonce.slice(0, 8),
    recoveredStale: handle.recoveredStale === true,
    previousOwner: handle.previousOwner ? { pid: handle.previousOwner.pid, hostname: handle.previousOwner.hostname, acquiredAt: handle.previousOwner.acquiredAt } : null,
    staleReason: handle.staleReason || null,
    filesystem: handle.record.filesystem,
    directorySyncOk: handle.directorySync ? handle.directorySync.ok !== false : true
  })
  return handle
}

/** 初始化/打开失败路径：若锁属于当前进程且数据库句柄未建立，释放锁（失败也不伪报成功） */
function releaseDatabaseLockAfterFailedOpen({ phase }) {
  if (!instanceLockHandle) return
  const result = releaseInstanceLock(instanceLockHandle, { logger: console })
  if (result.ok) {
    instanceLockHandle = null
    lastLockRelease = { ok: true, code: null, phase, at: new Date().toISOString() }
  } else {
    lastLockRelease = { ok: false, code: result.code, message: result.message, phase, at: new Date().toISOString() }
    logLockError('lock_release_failed', { phase, code: result.code, message: result.message, lockDir: result.lockDir || null })
  }
}

function isInstanceLockFailure(error) {
  if (!error || !error.code) return false
  return error.code === LOCK_ERROR_CODES.LOCK_MISSING ||
    error.code === LOCK_ERROR_CODES.LOCK_NOT_OWNED ||
    error.code === LOCK_ERROR_CODES.LOCK_ALREADY_RELEASED ||
    error.code === LOCK_ERROR_CODES.LOCK_VERIFY_FAILED ||
    error.code === LOCK_ERROR_CODES.LOCK_RELEASE_FAILED
}

function recordInstanceLockLoss(error) {
  persistenceState.degraded = true
  persistenceState.degradedReason = 'instance-lock-lost'
  persistenceState.lockLost = true
  if (!persistenceState.lockLostAt) persistenceState.lockLostAt = new Date().toISOString()
  persistenceState.healthy = false
  persistenceState.lastError = error?.message || String(error)
  persistenceState.lastFailureAt = new Date().toISOString()
}

/** 每次写盘前必须复核锁仍归当前进程所有（锁被删除/替换/释放后拒绝写盘，避免双写者覆盖） */
function assertInstanceLockHeldForWrite() {
  if (!instanceLockHandle) {
    // 生产持久化句柄必须由锁保护；内存数据库/未托管句柄不经过此路径
    if (db && db.isProduction === true) {
      const error = new Error('单实例锁句柄缺失：拒绝在未持有数据目录独占锁的情况下写盘')
      error.code = LOCK_ERROR_CODES.LOCK_NOT_OWNED
      throw error
    }
    return
  }
  const verify = verifyInstanceLockHeld(instanceLockHandle)
  if (!verify.ok) {
    const error = new Error(`单实例锁校验失败，拒绝写盘（${verify.code}）：${verify.message}`)
    error.code = verify.code || LOCK_ERROR_CODES.LOCK_NOT_OWNED
    error.lockVerify = verify
    throw error
  }
}

export async function getDatabase() {
  if (!db) {
    const lockWasHeldBeforeOpen = Boolean(instanceLockHandle && instanceLockHandle.released !== true)
    // 打开/创建数据库文件前必须先持有独占锁（初始化前互斥）
    await acquireDatabaseInstanceLock()
    try {
      if (!SQL) {
        SQL = await initSqlJs()
      }
      const dbPath = getDatabasePath()
      const opened = openDatabaseForPath(SQL, dbPath)
      openedFromBackupRecovery = opened.recovery?.recovered === true
      db = new DatabaseHandle(opened.raw, { isProduction: true })

      // 【第二阶段修复】显式启用外键约束。
      // sql.js 默认 PRAGMA foreign_keys = OFF，导致所有 FOREIGN KEY 声明形同虚设：
      // 删除 family 时不会级联/阻断孤儿数据，引用完整性无法保证。
      // 外键必须在每次打开连接后设置（PRAGMA 不随库文件持久化）。
      db.run('PRAGMA foreign_keys = ON')

      // 确保 data 目录存在
      const dataDir = path.dirname(dbPath)
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true })
      }
    } catch (error) {
      // 打开/恢复失败（如主库与备份均损坏）：数据库句柄未建立，释放本次获取的锁后拒绝启动
      if (!lockWasHeldBeforeOpen) releaseDatabaseLockAfterFailedOpen({ phase: 'database-open-failed' })
      throw error
    }
  }
  return db
}

/** 内存数据库：供事务/外键/持久化失败回归测试使用，不落盘、不触碰生产数据 */
export async function createMemoryDatabase() {
  if (!SQL) SQL = await initSqlJs()
  const handle = new DatabaseHandle(new SQL.Database())
  handle.run('PRAGMA foreign_keys = ON')
  applySchema(handle)
  return handle
}

function writeBufferFully(fsImpl, fd, buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const written = fsImpl.writeSync(fd, buffer, offset, buffer.length - offset, offset)
    if (!written) throw new Error('short write while persisting database')
    offset += written
  }
}

/**
 * 原子落盘协议：
 * 1. 新快照写入同目录临时文件并 fsync；
 * 2. 旧正式文件复制到同目录临时备份并 fsync，再原子替换 .bak；
 * 3. 临时新文件 rename 覆盖正式文件（同分区原子替换）。
 * 任一步在 rename 前失败，正式文件保持上一个有效版本，并清理临时文件。
 * 返回成功即表示正式文件已替换完成；默认目录 fsync 为 best-effort（不抛错，避免出现
 * 「磁盘已新、调用方却被当成失败并回滚」的分裂状态）。
 * 第二十二阶段：调用方需要严格的目录持久化确认时传入 options.requireDirectorySync = true：
 * rename 后必须成功 fsync 父目录，失败时抛错，由调用方按 fail-closed 处理（恢复后撤销会话落盘使用）。
 */
export function saveSnapshotToFile(snapshot, targetPath = getDatabasePath(), options = {}) {
  const fsImpl = options.fsImpl || fs
  const buffer = Buffer.isBuffer(snapshot) ? snapshot : Buffer.from(snapshot)
  if (!buffer.length) throw new Error('refusing to persist an empty database snapshot')
  const dir = path.dirname(targetPath)
  if (!fsImpl.existsSync(dir)) fsImpl.mkdirSync(dir, { recursive: true })

  const token = `${process.pid}-${Date.now()}-${++saveSequence}-${crypto.randomBytes(4).toString('hex')}`
  const tmpPath = `${targetPath}.tmp-${token}`
  const bakPath = `${targetPath}.bak`
  const bakTmp = `${targetPath}.bak.tmp-${token}`
  let tmpFd = null
  let bakFd = null

  const safeUnlink = (file) => {
    try { fsImpl.unlinkSync(file) } catch { /* 清理失败不覆盖原始错误 */ }
  }

  try {
    tmpFd = fsImpl.openSync(tmpPath, 'w', 0o600)
    writeBufferFully(fsImpl, tmpFd, buffer)
    fsImpl.fsyncSync(tmpFd)
    fsImpl.closeSync(tmpFd)
    tmpFd = null

    if (fsImpl.existsSync(targetPath)) {
      const previous = fsImpl.readFileSync(targetPath)
      bakFd = fsImpl.openSync(bakTmp, 'w', 0o600)
      writeBufferFully(fsImpl, bakFd, previous)
      fsImpl.fsyncSync(bakFd)
      fsImpl.closeSync(bakFd)
      bakFd = null
      fsImpl.renameSync(bakTmp, bakPath)
    }

    fsImpl.renameSync(tmpPath, targetPath)
  } catch (error) {
    if (tmpFd != null) { try { fsImpl.closeSync(tmpFd) } catch { /* ignore */ } }
    if (bakFd != null) { try { fsImpl.closeSync(bakFd) } catch { /* ignore */ } }
    safeUnlink(tmpPath)
    safeUnlink(bakTmp)
    throw error
  }

  try {
    syncDirectoryStrict(fsImpl, dir, options)
  } catch (error) {
    if (options.requireDirectorySync === true) throw error
    /* 默认路径保持 best-effort：rename 已完成，不因目录 fsync 失败回滚导致内存/磁盘分裂 */
  }

  return { path: targetPath, bytes: buffer.length }
}

// 保存数据库到文件（调用方负责在成功/失败时维护 persistenceState）
function saveDatabase(options = {}) {
  if (!db) return
  // 第四十六阶段：写盘前复核单实例锁仍归当前进程所有（锁丢失/被替换时拒绝写入）
  assertInstanceLockHeldForWrite()
  const dbPath = getDatabasePath()
  const snapshot = db.captureSnapshot()
  saveSnapshotToFile(snapshot, dbPath, options)
}

function markPersistSuccess() {
  persistenceState.healthy = true
  persistenceState.lastError = null
  persistenceState.lastFailureAt = null
  persistenceState.lastSuccessAt = new Date().toISOString()
}

function markPersistFailure(error, { restored = false } = {}) {
  persistenceState.healthy = false
  persistenceState.failureCount += 1
  persistenceState.lastError = error?.message || String(error)
  persistenceState.lastFailureAt = new Date().toISOString()
  if (!restored) {
    persistenceState.lastRestoreError = 'memory rollback failed'
  }
}

export function getPersistenceState() {
  const lock = instanceLockHandle
    ? {
        held: instanceLockHandle.released !== true,
        lockDir: instanceLockHandle.lockDir,
        pid: instanceLockHandle.record.pid,
        noncePrefix: instanceLockHandle.record.nonce.slice(0, 8),
        acquiredAt: instanceLockHandle.record.acquiredAt,
        heartbeatSeq: instanceLockHandle.record.heartbeatSeq,
        recoveredStale: instanceLockHandle.recoveredStale === true,
        lastRelease: lastLockRelease
      }
    : { held: false, lockDir: null, lastRelease: lastLockRelease }
  return { ...persistenceState, singleInstanceLock: lock }
}

/** 仅测试使用：重置注入/状态，避免用例间互相污染 */
export function resetPersistenceStateForTests() {
  persistenceState.healthy = true
  persistenceState.degraded = false
  persistenceState.lastError = null
  persistenceState.lastFailureAt = null
  persistenceState.lastSuccessAt = null
  persistenceState.failureCount = 0
  persistenceState.lastRestoreError = null
  persistenceState.degradedReason = null
  persistenceState.lockLost = false
  persistenceState.lockLostAt = null
}

function defaultPersistenceFailureResult(error, info) {
  return {
    ok: false,
    status: 503,
    reason: 'persistence-failed',
    persisted: false,
    retryable: info.restored === true && info.degraded !== true,
    restored: info.restored === true,
    degraded: info.degraded === true,
    message: '数据未能安全落盘，本次修改已回滚，请稍后重试'
  }
}

/**
 * 写操作持久化边界：
 * 1. 写前抓取整库快照；
 * 2. 执行 mutation（可能含 SQLite 事务；返回结果决定是否需要写盘）；
 * 3. 需要写盘时调用 save，成功才向调用方返回成功；
 * 4. 写盘失败：用写前快照恢复内存数据库（回滚），返回结构化 503 失败结果；
 *    若连恢复也失败，进入 degraded 只读降级，后续写操作在修改前直接拒绝。
 *
 * @param {DatabaseHandle} database
 * @param {() => any} mutate
 * @param {{ save?: (db: DatabaseHandle) => void, shouldPersist?: (result:any)=>boolean, failureResult?: (error:Error, info:object)=>any }} options
 */
export function runPersistedMutation(database, mutate, options = {}) {
  const shouldPersist = options.shouldPersist || (() => true)
  const failureResult = options.failureResult || defaultPersistenceFailureResult
  if (!database || typeof database.captureSnapshot !== 'function' || typeof database.restoreSnapshot !== 'function') {
    throw new Error('runPersistedMutation requires a restorable DatabaseHandle')
  }
  const saveFn = options.save || (database === db ? () => saveDatabase() : null)
  if (typeof saveFn !== 'function') {
    throw new Error('no persistence driver available for this database handle')
  }

  if (persistenceState.degraded) {
    const error = new Error('persistence degraded: writes disabled until restart')
    return failureResult(error, { restored: false, degraded: true, stage: 'precheck' })
  }

  // 第四十六阶段：写前复核单实例锁（数据库托管的生产句柄），锁丢失立即只读降级并拒绝修改
  if (database === db && instanceLockHandle) {
    const verify = verifyInstanceLockHeld(instanceLockHandle)
    if (!verify.ok) {
      const error = new Error(`单实例锁校验失败，拒绝写操作（${verify.code}）：${verify.message}`)
      error.code = verify.code || LOCK_ERROR_CODES.LOCK_NOT_OWNED
      error.lockVerify = verify
      recordInstanceLockLoss(error)
      logLockError('lock_lost_write_refused', { code: error.code, message: error.message, stage: 'precheck' })
      return failureResult(error, { restored: false, degraded: true, stage: 'precheck' })
    }
  }

  const before = database.captureSnapshot()
  let result
  try {
    result = mutate()
  } catch (error) {
    try {
      database.restoreSnapshot(before)
    } catch (restoreError) {
      persistenceState.degraded = true
      persistenceState.lastRestoreError = restoreError?.message || String(restoreError)
      console.error('[persistence] rollback after mutation failure failed:', restoreError)
    }
    throw error
  }

  if (!shouldPersist(result)) return result

  try {
    saveFn(database)
  } catch (error) {
    const lockFailure = database === db && isInstanceLockFailure(error)
    if (lockFailure) recordInstanceLockLoss(error)
    let restored = false
    let restoreError = null
    try {
      database.restoreSnapshot(before)
      restored = true
    } catch (err) {
      restoreError = err
      persistenceState.degraded = true
      persistenceState.degradedReason = persistenceState.degradedReason || 'rollback-failed'
      persistenceState.lastRestoreError = err?.message || String(err)
      console.error('[persistence] rollback FAILED; entering read-only degraded mode:', err)
    }
    markPersistFailure(error, { restored })
    if (lockFailure) {
      // markPersistFailure 不会清除 degraded/lockLost 标记；确保锁丢失标记保留
      recordInstanceLockLoss(error)
      logLockError('lock_lost_write_refused', { code: error.code, message: error.message, stage: 'save' })
    }
    if (!restored) persistenceState.lastRestoreError = restoreError?.message || String(restoreError)
    console.error(JSON.stringify({
      level: 'error',
      scope: 'persistence',
      event: 'save_failed',
      message: error?.message || String(error),
      restored,
      degraded: persistenceState.degraded
    }))
    return failureResult(error, { restored, degraded: persistenceState.degraded, stage: 'save', restoreError })
  }

  markPersistSuccess()
  return result
}

/**
 * 第二十一阶段 P1：数据库发生 .bak 恢复后，在监听 HTTP 端口前强制撤销全部历史会话。
 *
 * 触发条件（二者满足其一）：
 * - 本次进程打开数据库时实际执行了 .bak 恢复（openedFromBackupRecovery）；
 * - 存在上次恢复遗留的 .recovery-pending 标记（例如恢复后撤销落盘失败被拒绝启动，
 *   或进程在恢复与撤销之间崩溃；此时主库已是恢复出的有效库，不会再次触发 .bak 恢复）。
 *
 * 可靠性：
 * - 撤销通过 runPersistedMutation 执行：写盘失败会回滚内存并返回失败，随后抛错拒绝启动；
 * - 第二十二阶段：撤销落盘使用 requireDirectorySync=true（rename 后必须成功 fsync 父目录），
 *   只有撤销内容获得目录级持久化确认后才允许移除恢复待处理标记；
 * - 第二十三阶段：移除标记本身也必须是“unlink + 父目录 fsync”双成功；任一步失败（含平台/文件系统不支持）
 *   均不记录 markerCleared:true，撤销已落盘的结果不回滚，但拒绝启动（未监听端口），
 *   避免在标记状态不确定时继续创建新登录会话；下次启动重新检查标记（残留则再次撤销全部活动会话）；
 * - 只有写盘成功且标记可靠清除后才输出成功审计日志；绝不只改内存 revoked_at；
 * - 审计日志只含时间、触发来源、撤销数量与原因，不含 sid/JWT/密码/媒体 URL。
 */
function revokeSessionsAfterBackupRecovery(database, dbPath) {
  const markerPath = recoveryPendingMarkerPath(dbPath)
  const markerPresent = fs.existsSync(markerPath)
  if (!openedFromBackupRecovery && !markerPresent) return

  const at = new Date().toISOString()
  const trigger = openedFromBackupRecovery ? 'backup-recovery' : 'recovery-pending-marker'
  const save = recoveryRevocationSaveHookForTests || (() => saveDatabase({ requireDirectorySync: true }))
  let result
  try {
    result = runPersistedMutation(
      database,
      () => {
        const revoked = revokeAllActiveAuthSessions(database, {
          now: Date.now(),
          reason: 'database-backup-recovery'
        })
        return { ok: true, revoked, at }
      },
      {
        save,
        shouldPersist: () => true,
        failureResult: () => ({ ok: false, revoked: 0, at })
      }
    )
  } catch (error) {
    logRecovery('error', {
      event: 'recovery_session_revocation_failed',
      at,
      trigger,
      result: 'refused-startup',
      stage: 'mutation'
    })
    throw new Error('数据库恢复后撤销历史会话失败：拒绝启动（未开始监听端口）', { cause: error })
  }

  if (!result || result.ok !== true) {
    logRecovery('error', {
      event: 'recovery_session_revocation_failed',
      at,
      trigger,
      result: 'refused-startup',
      stage: 'persist'
    })
    throw new Error('数据库恢复后撤销历史会话失败：撤销状态未能可靠落盘，拒绝启动（未开始监听端口）')
  }

  // 第二十三阶段：撤销已可靠落盘（saveDatabase requireDirectorySync=true 成功），
  // 后续标记清理失败绝不回滚已确认的撤销结果，而是 fail-closed 拒绝本次启动。
  runRecoveryFlowHookForTests('revocation-persisted')
  const cleanup = removeRecoveryPendingMarker(fs, markerPath)
  openedFromBackupRecovery = false
  if (!cleanup.cleared) {
    logRecovery('warn', {
      event: 'recovery_sessions_revoked',
      at,
      trigger,
      reason: 'database-backup-recovery',
      revokedSessions: Number(result.revoked) || 0,
      persisted: true,
      markerCleared: false,
      ...markerCleanupLogFields(cleanup)
    })
    logRecovery('error', {
      event: 'recovery_marker_cleanup_failed',
      at,
      trigger,
      result: 'refused-startup',
      revocationPersisted: true,
      markerStage: cleanup.stage || 'unknown',
      markerErrorCode: cleanup.errorCode || null,
      directorySyncUnsupported:
        cleanup.stage === 'directory-fsync' ? cleanup.directorySyncUnsupported : undefined
    })
    throw new Error(
      `数据库恢复后历史会话已可靠撤销并落盘，但恢复待处理标记未能可靠清除（阶段：${cleanup.stage || 'unknown'}` +
      `${cleanup.errorCode ? `，code：${cleanup.errorCode}` : ''}` +
      `${cleanup.stage === 'directory-fsync' && cleanup.directorySyncUnsupported ? '，当前平台或文件系统不支持目录 fsync' : ''}），` +
      '拒绝启动（未开始监听端口），等待下次启动重新检查标记',
      cleanup.error ? { cause: cleanup.error } : undefined
    )
  }
  runRecoveryFlowHookForTests('marker-cleared')
  logRecovery('warn', {
    event: 'recovery_sessions_revoked',
    at,
    trigger,
    reason: 'database-backup-recovery',
    revokedSessions: Number(result.revoked) || 0,
    persisted: true,
    markerCleared: true
  })
}

export async function initDatabase() {
  // 同进程幂等：迁移演练/测试可能对同一数据目录多次调用初始化；已初始化完成时直接返回
  if (dbInitialized && db) return
  if (dbInitPromise) return dbInitPromise
  const promise = (async () => {
    try {
      // 第四十六阶段：打开数据库前先获得数据目录独占锁；无法获得锁（其他实例/锁损坏/共享文件系统）直接拒绝启动
      await acquireDatabaseInstanceLock()
      const database = await getDatabase()

      // 创建表
      applySchema(database)

      // 第二十一阶段：.bak 恢复后（或存在遗留恢复标记）必须在监听端口前撤销全部历史会话，
      // 撤销写盘失败直接抛错拒绝启动（此时 startServer 尚未调用 app.listen）。
      revokeSessionsAfterBackupRecovery(database, getDatabasePath())

      // 种子数据：保证全新部署也能立即注册/登录，避免「没有邀请码也没有管理员」的死锁
      await seedInitialData(database)

      // 保证每个用户都有归属家庭（兼容早期只有账号、没有家庭的数据）
      await ensureFamilies(database)

      // 第八轮：启动时安全回填历史媒体 SHA-256（旧记录 sha256 为 NULL 时识别并校验真实文件）。
      // 缺失/大小不一致/读取失败的历史文件保持未验证状态，不伪造哈希；失败项不影响启动，
      // 但后续家庭切换时仍会被备份校验阻断，可按日志或维护脚本重试。
      try {
        const { backfillHistoricalMediaHashes } = await import('../services/mediaHashMigration.js')
        const report = backfillHistoricalMediaHashes(database, {
          save: () => saveDatabase()
        })
        if (report.summary && (report.summary.updated > 0 || report.summary.failed > 0)) {
          if (report.ok) {
            console.log(`✅ 历史媒体 SHA-256 回填完成：更新 ${report.summary.updated} 条`)
          } else {
            console.warn(
              `⚠️ 历史媒体 SHA-256 回填未全部完成：更新 ${report.summary.updated} 条，失败 ${report.summary.failed} 条` +
              '（失败记录保持未验证，不会伪造哈希，可在文件修复后重试）'
            )
          }
        }
      } catch (error) {
        console.error('历史媒体 SHA-256 启动回填异常（不影响启动，可稍后重试/执行维护任务）:', error?.message || error)
      }

      // 保存数据库；启动阶段落盘失败直接向上抛出，不带着未持久化状态假装启动成功
      try {
        saveDatabase()
        markPersistSuccess()
      } catch (error) {
        markPersistFailure(error, { restored: false })
        throw error
      }

      dbInitialized = true
      console.log('✅ Database initialized successfully')
    } catch (error) {
      // 初始化失败：先关闭可能已打开的数据库句柄（未完成初始化，不写盘），再释放实例锁
      dbInitialized = false
      if (db) {
        try { db.close() } catch { /* 关闭失败不覆盖原始初始化错误 */ }
        db = null
      }
      releaseDatabaseLockAfterFailedOpen({ phase: 'init-failed' })
      throw error
    }
  })()
  dbInitPromise = promise
  try {
    await promise
  } finally {
    if (dbInitPromise === promise) dbInitPromise = null
  }
}

function countRows(database, sql) {
  const result = database.exec(sql)
  return result.length ? result[0].values[0][0] : 0
}

function randomInviteCode(length = 8) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = ''
  for (let i = 0; i < length; i += 1) {
    code += chars[crypto.randomInt(chars.length)]
  }
  return code
}

/**
 * 首次初始化凭证解析（第十九阶段 P1）：
 * - 管理员密码只接受显式配置的 ADMIN_PASSWORD，缺失/弱口令直接拒绝首次初始化；
 * - 初始邀请码只接受显式配置的 INITIAL_INVITATION_CODE；
 * - 不再随机生成并打印管理员密码/邀请码，任何日志、错误消息都不包含凭证值。
 */
export function resolveInitialAdminCredentials(env = process.env) {
  const adminUsername = String(env.ADMIN_USERNAME || 'admin').trim() || 'admin'
  const adminPassword = typeof env.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD : ''
  const production = String(env.NODE_ENV || '').trim().toLowerCase() === 'production'
  if (!adminPassword) {
    throw new Error(
      '首次初始化被拒绝：数据库中还没有任何用户，必须显式配置 ADMIN_PASSWORD。' +
      '请在 .env 或部署密钥管理中设置强随机管理员密码（例如 openssl rand -base64 24），' +
      '密码不会写入启动日志；已有用户的数据库升级无需设置 ADMIN_PASSWORD'
    )
  }
  if (adminPassword.length > 72) {
    throw new Error('首次初始化被拒绝：ADMIN_PASSWORD 超过 bcrypt 72 字节上限，请改用更短但足够强的随机密码')
  }
  if (production) {
    if (adminPassword.length < 16 || isWeakSecret(adminPassword)) {
      throw new Error(
        '首次初始化被拒绝：生产环境 ADMIN_PASSWORD 强度不足（至少 16 位且不得为占位/弱口令）。' +
        '请使用 openssl rand -base64 24 生成强随机密码后重新启动'
      )
    }
  } else if (adminPassword.length < 6) {
    throw new Error('首次初始化被拒绝：ADMIN_PASSWORD 至少 6 位')
  }
  return { adminUsername, adminPassword, production }
}

export function resolveInitialInvitationCode(env = process.env) {
  const raw = String(env.INITIAL_INVITATION_CODE || '').trim().toUpperCase()
  if (!raw) {
    throw new Error(
      '首次初始化被拒绝：数据库中还没有任何用户，必须显式配置 INITIAL_INVITATION_CODE' +
      '（如 openssl rand -hex 8 生成后转大写，或自行生成 6-64 位字母数字邀请码）。' +
      '邀请码不会写入启动日志；已有用户的数据库升级无需设置该变量'
    )
  }
  if (!/^[A-Z0-9_-]{6,64}$/.test(raw)) {
    throw new Error('首次初始化被拒绝：INITIAL_INVITATION_CODE 需为 6-64 位字母、数字、下划线或连字符')
  }
  return raw
}

/** 仅在显式配置 INITIAL_INVITATION_CODE 时插入/复用初始邀请码；不生成不可交付的匿名凭证 */
function ensureConfiguredInvitationCode(database, createdBy, configuredCode) {
  const exists = countRows(
    database,
    `SELECT COUNT(*) FROM invitation_codes WHERE code = '${configuredCode.replace(/'/g, "''")}'`
  )
  if (exists) return false
  database.run(
    `INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active)
     VALUES (?, ?, ?, 0, NULL, 1)`,
    [configuredCode, createdBy, 50]
  )
  return true
}

/**
 * 种子数据：全新部署时创建管理员账号 + 初始邀请码，
 * 避免「没有邀请码 → 无法注册 → 无法登录 → 无法生成邀请码」的死锁。
 * 凭证只从环境变量读取，任何日志都不输出密码或邀请码。
 */
async function seedInitialData(database) {
  const userCount = countRows(database, 'SELECT COUNT(*) FROM users')

  if (userCount > 0) {
    // 已有用户：不要求 ADMIN_PASSWORD/INITIAL_INVITATION_CODE，保证升级与正常启动不受影响
    const activeCodes = countRows(
      database,
      'SELECT COUNT(*) FROM invitation_codes WHERE is_active = 1 AND (expires_at IS NULL OR expires_at > datetime("now"))'
    )
    if (activeCodes === 0) {
      const configured = String(process.env.INITIAL_INVITATION_CODE || '').trim().toUpperCase()
      if (configured && /^[A-Z0-9_-]{6,64}$/.test(configured) && ensureConfiguredInvitationCode(database, 1, configured)) {
        saveDatabase()
        console.log('✅ 已按 INITIAL_INVITATION_CODE 补充初始邀请码（值不写入日志）')
      } else {
        console.warn('⚠️ 当前没有可用邀请码：未配置 INITIAL_INVITATION_CODE；请管理员登录后通过 POST /api/auth/invitation-codes 生成')
      }
    }
    return
  }

  // 先在写入任何数据前完成凭证校验，避免失败时留下半初始化内存状态
  const { adminUsername, adminPassword } = resolveInitialAdminCredentials(process.env)
  const inviteCode = resolveInitialInvitationCode(process.env)

  const passwordHash = await bcrypt.hash(adminPassword, 10)
  database.run(
    'INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)',
    [adminUsername, '家族管理员', passwordHash, 'admin']
  )
  ensureConfiguredInvitationCode(database, 1, inviteCode)

  console.log('✅ 首次部署已完成：已创建初始管理员账号（凭证来自环境变量，不写入日志）')
}

export function generateFamilyCode(length = 8) {
  return randomInviteCode(length)
}

/** 生成一个库内唯一的家庭邀请码 */
function uniqueFamilyCode(database) {
  for (let i = 0; i < 10; i += 1) {
    const code = generateFamilyCode()
    const exists = countRows(
      database,
      `SELECT COUNT(*) FROM families WHERE invite_code = '${code}'`
    )
    if (!exists) return code
  }
  throw new Error('无法生成唯一的家庭邀请码')
}

/**
 * 为用户创建家庭并设为 owner。
 * 已经是成员的用户直接跳过，保证幂等。
 */
export function createFamilyForUser(database, user, familyName) {
  const existing = countRows(
    database,
    `SELECT COUNT(*) FROM family_memberships WHERE user_id = ${Number(user.id)}`
  )
  if (existing) return null

  const name = (familyName || `${user.display_name || user.username}的家`).slice(0, 30)
  const code = uniqueFamilyCode(database)

  database.run(
    'INSERT INTO families (name, invite_code, created_by) VALUES (?, ?, ?)',
    [name, code, user.id]
  )
  const familyId = database.exec('SELECT last_insert_rowid() AS id')[0].values[0][0]

  database.run(
    "INSERT INTO family_memberships (family_id, user_id, role) VALUES (?, ?, 'owner')",
    [familyId, user.id]
  )

  return { id: familyId, name, inviteCode: code }
}

/** 确保所有用户都有家庭（早期账号迁移） */
async function ensureFamilies(database) {
  const result = database.exec(`
    SELECT u.id, u.username, u.display_name
    FROM users u
    LEFT JOIN family_memberships m ON m.user_id = u.id
    WHERE m.id IS NULL
  `)

  if (!result.length || !result[0].values.length) return

  const columns = result[0].columns
  const users = result[0].values.map(row => {
    const obj = {}
    columns.forEach((col, idx) => { obj[col] = row[idx] })
    return obj
  })

  for (const user of users) {
    const family = createFamilyForUser(database, user)
    if (family) {
      console.log(`🏠 已为 ${user.username} 创建家庭「${family.name}」（邀请码不写入日志）`)
    }
  }
  saveDatabase()
}

/**
 * 关闭数据库并在数据库确实正常关闭后才释放单实例锁。
 * - 落盘或 db.close() 抛错：数据库未正常关闭，实例锁保留（不释放），错误向上抛出；
 * - 释放锁失败：不伪报成功，返回 { ok:false, code, message } 并记录错误日志，锁句柄保留供重试/人工处理；
 * - 正常：返回释放结果 { ok:true, ... }。
 */
export function closeDatabase() {
  if (db) {
    // 先落盘再关闭；任一步失败都会抛错，此时不执行后续释放锁逻辑
    saveDatabase()
    db.close()
    db = null
    dbInitialized = false
  }
  if (db) {
    return { ok: false, code: LOCK_ERROR_CODES.LOCK_RELEASE_FAILED, message: '数据库未正常关闭，拒绝释放实例锁', released: false }
  }
  dbInitialized = false
  if (!instanceLockHandle) {
    return { ok: true, alreadyReleased: true, code: null, released: false }
  }
  const handle = instanceLockHandle
  const result = releaseInstanceLock(handle, { logger: console })
  if (result.ok) {
    instanceLockHandle = null
    lastLockRelease = {
      ok: true,
      code: null,
      phase: 'close-database',
      at: new Date().toISOString(),
      lockDir: handle.lockDir,
      recoveredStale: result.recoveredStale === true
    }
    return { ...result, released: true }
  }
  lastLockRelease = {
    ok: false,
    code: result.code,
    message: result.message,
    phase: 'close-database',
    at: new Date().toISOString(),
    lockDir: handle.lockDir
  }
  logLockError('lock_release_failed', {
    phase: 'close-database',
    code: result.code,
    message: result.message,
    lockDir: handle.lockDir
  })
  return { ...result, released: false }
}

// 自动保存（兼容尚未迁移到 runPersistedMutation 的写路径）。
// 失败会抛出；新写路径应使用 runPersistedMutation 以获得内存回滚/只读降级语义。
export function autoSave() {
  try {
    saveDatabase()
    markPersistSuccess()
  } catch (error) {
    const lockFailure = isInstanceLockFailure(error)
    markPersistFailure(error, { restored: false })
    if (lockFailure) recordInstanceLockLoss(error)
    console.error(JSON.stringify({
      level: 'error',
      scope: 'persistence',
      event: 'autosave_failed',
      message: error?.message || String(error),
      restored: false,
      degraded: persistenceState.degraded,
      code: error?.code || null
    }))
    throw error
  }
}
