import initSqlJs from 'sql.js'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { fileURLToPath } from 'url'
import bcrypt from 'bcryptjs'
import { applySchema } from './schema.js'
import { getDatabasePath } from '../config/paths.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

let db = null
let SQL = null
let saveSequence = 0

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
  lastRestoreError: null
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

export async function getDatabase() {
  if (!db) {
    if (!SQL) {
      SQL = await initSqlJs()
    }
    const dbPath = getDatabasePath()

    let raw
    // 如果数据库文件存在，加载它
    if (fs.existsSync(dbPath)) {
      const fileBuffer = fs.readFileSync(dbPath)
      raw = new SQL.Database(fileBuffer)
    } else {
      raw = new SQL.Database()
    }
    db = new DatabaseHandle(raw, { isProduction: true })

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
 * 返回成功即表示正式文件已替换完成；rename 之后的目录 fsync 仅 best-effort，
 * 不抛错，避免出现「磁盘已新、调用方却被当成失败并回滚」的分裂状态。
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

  // best-effort 目录 fsync（部分平台不支持目录 fd，失败不影响已完成的原子替换）
  try {
    if (typeof fsImpl.openSync === 'function' && fs.constants?.O_RDONLY != null) {
      const dirFd = fsImpl.openSync(dir, 'r')
      try { fsImpl.fsyncSync(dirFd) } finally { fsImpl.closeSync(dirFd) }
    }
  } catch { /* ignore */ }

  return { path: targetPath, bytes: buffer.length }
}

// 保存数据库到文件（调用方负责在成功/失败时维护 persistenceState）
function saveDatabase() {
  if (!db) return
  const dbPath = getDatabasePath()
  const snapshot = db.captureSnapshot()
  saveSnapshotToFile(snapshot, dbPath)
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
  return { ...persistenceState }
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
    let restored = false
    let restoreError = null
    try {
      database.restoreSnapshot(before)
      restored = true
    } catch (err) {
      restoreError = err
      persistenceState.degraded = true
      persistenceState.lastRestoreError = err?.message || String(err)
      console.error('[persistence] rollback FAILED; entering read-only degraded mode:', err)
    }
    markPersistFailure(error, { restored })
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

export async function initDatabase() {
  const database = await getDatabase()

  // 创建表
  applySchema(database)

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

  console.log('✅ Database initialized successfully')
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

function createSeedCode(database, createdBy) {
  const configured = String(process.env.INITIAL_INVITATION_CODE || '').trim().toUpperCase()
  if (configured) {
    const exists = countRows(
      database,
      `SELECT COUNT(*) FROM invitation_codes WHERE code = '${configured.replace(/'/g, "''")}'`
    )
    if (exists) return configured
    database.run(
      `INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active)
       VALUES (?, ?, ?, 0, NULL, 1)`,
      [configured, createdBy, 50]
    )
    return configured
  }

  // 未显式配置时随机生成一次性初始邀请码，不再使用公开固定的 FAMILY2026 默认值
  for (let i = 0; i < 10; i += 1) {
    const code = randomInviteCode(10)
    const exists = countRows(
      database,
      `SELECT COUNT(*) FROM invitation_codes WHERE code = '${code}'`
    )
    if (exists) continue
    database.run(
      `INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active)
       VALUES (?, ?, ?, 0, NULL, 1)`,
      [code, createdBy, 50]
    )
    return code
  }
  throw new Error('无法生成唯一的初始邀请码')
}

/**
 * 种子数据：全新部署时创建管理员账号 + 初始邀请码，
 * 避免「没有邀请码 → 无法注册 → 无法登录 → 无法生成邀请码」的死锁。
 */
async function seedInitialData(database) {
  const userCount = countRows(database, 'SELECT COUNT(*) FROM users')
  const adminUsername = process.env.ADMIN_USERNAME || 'admin'
  // 安全：不提供默认密码。未配置时随机生成，避免真实密码泄露在代码里
  const adminPassword = process.env.ADMIN_PASSWORD || `Fv-${crypto.randomBytes(12).toString('base64url')}`

  if (userCount > 0) {
    // 已有用户但没有可用邀请码时，补一个，否则新成员无法加入
    const activeCodes = countRows(
      database,
      'SELECT COUNT(*) FROM invitation_codes WHERE is_active = 1 AND (expires_at IS NULL OR expires_at > datetime("now"))'
    )
    if (activeCodes === 0) {
      const code = createSeedCode(database, 1)
      saveDatabase()
      console.log(`🎟️  已补充初始邀请码：${code}`)
    }
    return
  }

  const passwordHash = await bcrypt.hash(adminPassword, 10)
  database.run(
    'INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)',
    [adminUsername, '家族管理员', passwordHash, 'admin']
  )
  const code = createSeedCode(database, 1)

  console.log('')
  console.log('┌──────────────────────────────────────────────┐')
  console.log('│  首次部署已完成，已创建初始管理员账号        │')
  console.log('└──────────────────────────────────────────────┘')
  console.log(`   用户名：${adminUsername}`)
  console.log(`   密  码：${adminPassword}`)
  console.log(`   邀请码：${code}（可在注册页直接使用）`)
  console.log('   ⚠️  生产环境请通过 ADMIN_USERNAME / ADMIN_PASSWORD 覆盖默认值')
  console.log('')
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
      console.log(`🏠 已为 ${user.username} 创建家庭「${family.name}」，邀请码 ${family.inviteCode}`)
    }
  }
  saveDatabase()
}

export function closeDatabase() {
  if (db) {
    saveDatabase()
    db.close()
    db = null
  }
}

// 自动保存（兼容尚未迁移到 runPersistedMutation 的写路径）。
// 失败会抛出；新写路径应使用 runPersistedMutation 以获得内存回滚/只读降级语义。
export function autoSave() {
  try {
    saveDatabase()
    markPersistSuccess()
  } catch (error) {
    markPersistFailure(error, { restored: false })
    console.error(JSON.stringify({
      level: 'error',
      scope: 'persistence',
      event: 'autosave_failed',
      message: error?.message || String(error),
      restored: false,
      degraded: persistenceState.degraded
    }))
    throw error
  }
}
