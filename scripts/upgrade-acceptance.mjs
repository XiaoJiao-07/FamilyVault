#!/usr/bin/env node
/**
 * FamilyVault 跨版本 Schema 升级兼容性验收（真实服务进程 + 旧版本数据库 fixture）
 *
 * 运行：node scripts/upgrade-acceptance.mjs 或 npm run upgrade:acceptance
 *
 * 实际执行：
 * 1. 在系统临时目录创建隔离环境，由 server/tests/fixtures/legacy-schema-v1.sql 生成
 *    真实旧版本 SQLite 文件（user_version=0、无 media_files.sha256、无 family_join_archives），
 *    并放置旧版历史媒体文件；
 * 2. 启动当前新版本服务端代码（真实子进程）打开旧数据库：验证旧用户可登录、旧家庭/家庭数据/
 *    历史媒体记录完整，Schema 升级到当前版本 5 且历史媒体 SHA-256 由真实文件回填；
 * 3. 升级后通过 API 写入新数据；
 * 4. 停止后核对磁盘数据库：user_version=5、schema_migrations 含 v2/v3/v4/v5 各 1 条、auth_sessions、家庭相册及身份关系表存在、旧数据全部保留、
 *    新数据已落盘、.bak 可打开；
 * 5. 重复启动同一已升级数据库：不重复执行迁移（schema_migrations 不增加），数据保持一致；
 * 6. 迁移失败/降级拒绝场景：构造 user_version=99 的旧库副本启动新版本代码，确认进程拒绝启动、
 *    磁盘数据库文件字节未发生变化（无半完成数据库）；
 * 7. 精确清理本次创建的临时目录。
 *
 * 仅使用系统临时目录与测试专用弱口令；不访问/修改任何生产数据库、生产媒体或真实用户进程。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import initSqlJs from 'sql.js'
import { createSnapshot, verifySnapshot } from './w23-offline-backup.mjs'
import { restoreSnapshot } from './w23-offline-restore.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')
const APP_ENTRY = path.join(REPO_ROOT, 'server', 'src', 'app.js')
const FIXTURE_SQL = fs.readFileSync(
  path.join(REPO_ROOT, 'server', 'tests', 'fixtures', 'legacy-schema-v1.sql'),
  'utf8'
)
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const PNG_SHA256 = crypto.createHash('sha256').update(PNG).digest('hex')
const LEGACY_PASSWORD = 'legacy-pass-123'
const PREFIX = 'familyvault-upgrade-'

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isInside(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function queryOne(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    stmt.bind(params)
    if (!stmt.step()) return null
    return stmt.getAsObject()
  } finally {
    stmt.free()
  }
}

function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    stmt.bind(params)
    const rows = []
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

function getUserVersion(db) {
  return Number(db.exec('PRAGMA user_version')[0].values[0][0])
}

function columns(db, table) {
  return db.exec(`PRAGMA table_info(${table})`)[0]?.values.map(row => row[1]) || []
}

function tableExists(db, table) {
  return queryAll(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]).length > 0
}

async function apiRequest(base, method, pathname, { token, body } = {}) {
  const headers = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
    headers['X-Auth-Token'] = token
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text }
}

function serverEnv(dataDir, port, overrides = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('FAMILYVAULT_STAGING_')) delete env[key]
  }
  Object.assign(env, {
    NODE_ENV: 'production',
    PORT: String(port),
    JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    MEDIA_SECRET: crypto.randomBytes(32).toString('hex'),
    ADMIN_USERNAME: 'upgrade_admin',
    ADMIN_PASSWORD: `Upg-${crypto.randomBytes(12).toString('base64url')}`,
    INITIAL_INVITATION_CODE: 'UPGRADE01',
    DATABASE_PATH: path.join(dataDir, 'database.sqlite'),
    UPLOAD_DIR: path.join(dataDir, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(dataDir, 'media-archive'),
    ...overrides
  })
  return env
}

async function launchServer(root, dataDir, overrides = {}) {
  const port = await findFreePort()
  const env = serverEnv(dataDir, port, overrides)
  const child = spawn(process.execPath, [APP_ENTRY], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  let out = ''
  let err = ''
  let exited = false
  let exitCode = null
  child.once('exit', code => { exited = true; exitCode = code })
  child.stdout.on('data', chunk => { out += chunk.toString('utf8') })
  child.stderr.on('data', chunk => { err += chunk.toString('utf8') })
  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 25000
  let ready = false
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`服务端在就绪前退出 code=${exitCode}\nstdout:\n${out}\nstderr:\n${err}`)
    }
    try {
      const res = await fetch(`${base}/api/health`)
      if (res.ok && (await res.json())?.status === 'ok') { ready = true; break }
    } catch { /* 尚未监听 */ }
    await sleep(120)
  }
  if (!ready) {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
    throw new Error(`服务端启动健康检查超时\nstdout:\n${out}\nstderr:\n${err}`)
  }
  return {
    child,
    port,
    base,
    logs: () => ({ out, err }),
    async stop() {
      if (exited) return
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      const exitDeadline = Date.now() + 5000
      while (Date.now() < exitDeadline && !exited) await sleep(80)
      if (!exited) {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        const killDeadline = Date.now() + 3000
        while (Date.now() < killDeadline && !exited) await sleep(80)
      }
      if (!exited) throw new Error(`无法停止升级验收服务进程 pid=${child.pid}`)
    }
  }
}

async function createLegacyDatabaseBytes() {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys = ON')
  db.run(FIXTURE_SQL)
  const bytes = Buffer.from(db.export())
  // 确认 fixture 初始状态确实是旧版本
  if (getUserVersion(db) !== 0) throw new Error('fixture user_version 应为 0')
  if (!tableExists(db, 'users')) throw new Error('fixture 缺少 users 表')
  if (columns(db, 'media_files').includes('sha256')) throw new Error('fixture 不应包含 sha256 列')
  if (tableExists(db, 'family_join_archives')) throw new Error('fixture 不应包含 family_join_archives')
  db.close()
  return bytes
}

async function readSqlite(file) {
  const SQL = await initSqlJs()
  const bytes = fs.readFileSync(file)
  const db = new SQL.Database(bytes)
  const integrity = db.exec('PRAGMA integrity_check')[0]?.values?.[0]?.[0]
  return { db, integrity, bytes }
}

async function main() {
  const steps = []
  const startedAt = Date.now()
  const tmpRoot = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(tmpRoot, PREFIX))
  let activeServer = null
  let cleaned = false

  async function step(name, fn) {
    const t0 = Date.now()
    try {
      const detail = await fn()
      steps.push({ name, status: 'pass', detail: detail || null, ms: Date.now() - t0 })
      console.log(`[PASS] ${name}${detail ? `: ${detail}` : ''}`)
      return detail
    } catch (error) {
      steps.push({ name, status: 'fail', detail: error?.message || String(error), ms: Date.now() - t0 })
      console.log(`[FAIL] ${name}: ${error?.message || error}`)
      throw error
    }
  }

  try {
    if (!fs.realpathSync(root).startsWith(tmpRoot) || !path.basename(root).startsWith(PREFIX)) {
      throw new Error(`升级验收 root 不在安全临时目录或前缀不符: ${root}`)
    }
    const legacyBytes = await createLegacyDatabaseBytes()

    await step('1. 准备旧版本数据库 fixture（v1）与历史媒体环境', async () => {
      const dataDir = path.join(root, 'data')
      fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true })
      fs.mkdirSync(path.join(dataDir, 'media-archive'), { recursive: true })
      fs.writeFileSync(path.join(dataDir, 'database.sqlite'), legacyBytes)
      fs.writeFileSync(path.join(dataDir, 'uploads', 'legacy-photo.png'), PNG)
      return `root=${path.basename(root)}；旧库 user_version=0、无 sha256 列、无 family_join_archives；旧用户 2、家庭 1、家庭数据 2、媒体记录 1`
    })

    const dataDir = path.join(root, 'data')
    const dbFile = path.join(dataDir, 'database.sqlite')

    await step('2. 新版本代码启动打开旧库：旧账号可登录、旧家庭/数据/媒体完整、升级到 Schema v5', async () => {
      activeServer = await launchServer(root, dataDir)
      const login = await apiRequest(activeServer.base, 'POST', '/api/auth/login', {
        body: { username: 'legacy_admin', password: LEGACY_PASSWORD }
      })
      if (login.status !== 200 || !login.json?.token) {
        throw new Error(`旧用户登录失败 status=${login.status} body=${login.text}`)
      }
      if (login.json.user?.id !== 1 || login.json.user?.familyId !== 1) {
        throw new Error(`旧用户身份/家庭不匹配: ${login.text}`)
      }
      const token = login.json.token

      const heirlooms = await apiRequest(activeServer.base, 'GET', '/api/data/heirlooms', { token })
      if (heirlooms.status !== 200 || !heirlooms.text.includes('旧版传家宝') || !heirlooms.text.includes('跨版本保留内容')) {
        throw new Error(`旧家庭数据读取异常: status=${heirlooms.status} ${heirlooms.text}`)
      }
      const members = await apiRequest(activeServer.base, 'GET', '/api/data/family_members', { token })
      if (members.status !== 200 || !members.text.includes('旧版祖父')) {
        throw new Error(`旧家庭成员数据读取异常: status=${members.status} ${members.text}`)
      }

      // 启动时的历史媒体回填应基于真实文件补齐 SHA-256，且完整性检查通过
      const integrity = await apiRequest(activeServer.base, 'GET', '/api/upload/integrity', { token })
      if (integrity.status !== 200 || integrity.json?.data?.summary?.integrityFailed !== 0 || (integrity.json?.data?.summary?.ok || 0) < 1) {
        throw new Error(`旧媒体完整性/回填结果异常: ${integrity.status} ${integrity.text}`)
      }

      // 升级后写入新数据
      const put = await apiRequest(activeServer.base, 'PUT', '/api/data/upgrade_marker', {
        token,
        body: { value: { step: 'after-upgrade', schemaVersion: 2 }, baseVersion: null, expectedFamilyId: 1 }
      })
      if (put.status !== 200 || put.json?.success !== true || !put.json?.version) {
        throw new Error(`升级后写入新数据失败: ${put.status} ${put.text}`)
      }
      await activeServer.stop()
      activeServer = null
      return `旧用户 legacy_admin 登录成功（user=1, family=1）；旧数据完整；旧媒体 SHA-256 回填且 integrityFailed=0；升级后写入成功`
    })

    await step('3. 停止后核对磁盘数据库：版本 5、旧数据完整、旧媒体哈希正确、相册与身份关系表已新增、新数据已落盘', async () => {
      const { db, integrity } = await readSqlite(dbFile)
      try {
        if (integrity !== 'ok') throw new Error(`数据库 integrity_check 失败: ${integrity}`)
        const version = getUserVersion(db)
        if (version !== 5) throw new Error(`user_version 应为 5，实际 ${version}`)
        if (!columns(db, 'media_files').includes('sha256')) throw new Error('media_files 缺少 sha256 列')
        if (!tableExists(db, 'family_join_archives')) throw new Error('缺少 family_join_archives 表')
        if (!tableExists(db, 'schema_migrations')) throw new Error('缺少 schema_migrations 表')
        if (!tableExists(db, 'auth_sessions')) throw new Error('缺少 auth_sessions 表')
        if (!columns(db, 'auth_sessions').includes('revoked_at')) throw new Error('auth_sessions 缺少 revoked_at 列')
        if (!tableExists(db, 'family_albums')) throw new Error('缺少 family_albums 表')
        if (!tableExists(db, 'family_album_items')) throw new Error('缺少 family_album_items 表')
        if (!columns(db, 'family_albums').includes('cover_media_id')) throw new Error('family_albums 缺少 cover_media_id 列')
        if (!columns(db, 'family_album_items').includes('captured_at')) throw new Error('family_album_items 缺少 captured_at 列')
        for (const table of ['persons', 'person_account_links', 'person_relationships', 'personal_aliases', 'kinship_migration_audit']) {
          if (!tableExists(db, table)) throw new Error('缺少 v5 身份关系表：' + table)
        }
        if (!columns(db, 'person_account_links').includes('link_status') ||
            !columns(db, 'personal_aliases').includes('owner_user_id')) throw new Error('v5 身份/私人称呼隔离字段不完整')
        const sessions = queryAll(db, 'SELECT id, user_id FROM auth_sessions')
        if (sessions.length < 1) throw new Error('旧库升级后登录未创建会话记录')
        if (!/^[a-f0-9]{64}$/.test(sessions[0].id)) throw new Error(`auth_sessions.id 格式异常: ${sessions[0].id}`)

        const migrations = queryAll(db, 'SELECT version, description FROM schema_migrations ORDER BY version')
        if (migrations.length !== 4 || migrations[0].version !== 2 || migrations[1].version !== 3 || migrations[2].version !== 4 || migrations[3].version !== 5) {
          throw new Error(`schema_migrations 应含 v2、v3、v4、v5 各 1 条，实际 ${JSON.stringify(migrations)}`)
        }
        const users = queryAll(db, 'SELECT id, username, display_name, role FROM users ORDER BY id')
        if (users.length !== 2 || users[0].username !== 'legacy_admin' || users[1].username !== 'legacy_member') {
          throw new Error(`旧用户记录不完整: ${JSON.stringify(users)}`)
        }
        const family = queryOne(db, 'SELECT id, name, invite_code, created_by FROM families WHERE id = 1')
        if (!family || family.name !== '旧版家庭' || family.invite_code !== 'LEGACYFAM') {
          throw new Error(`旧家庭记录不完整: ${JSON.stringify(family)}`)
        }
        const memberships = queryAll(db, 'SELECT family_id, user_id, role FROM family_memberships ORDER BY user_id')
        if (memberships.length !== 2) throw new Error(`旧成员关系数量异常: ${JSON.stringify(memberships)}`)
        const heirlooms = queryOne(db, "SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'heirlooms'")
        if (!heirlooms || !heirlooms.value.includes('旧版传家宝') || heirlooms.version !== 'legacy-v1-1') {
          throw new Error(`旧家庭数据被改写或丢失: ${JSON.stringify(heirlooms)}`)
        }
        const marker = queryOne(db, "SELECT value FROM family_data WHERE family_id = 1 AND data_key = 'upgrade_marker'")
        if (!marker || !marker.value.includes('after-upgrade')) {
          throw new Error(`升级后新数据未落盘: ${JSON.stringify(marker)}`)
        }
        const media = queryAll(db, 'SELECT filename, size, family_id, sha256 FROM media_files ORDER BY id')
        if (media.length !== 1 || media[0].filename !== 'legacy-photo.png' || media[0].size !== PNG.length ||
            media[0].family_id !== 1 || media[0].sha256 !== PNG_SHA256) {
          throw new Error(`旧媒体记录/回填哈希异常: ${JSON.stringify(media)}`)
        }
      } finally {
        db.close()
      }
      if (!fs.existsSync(`${dbFile}.bak`)) throw new Error('缺少数据库 .bak 备份')
      const bak = await readSqlite(`${dbFile}.bak`)
      try {
        if (bak.integrity !== 'ok') throw new Error(`.bak integrity_check 失败: ${bak.integrity}`)
      } finally {
        bak.db.close()
      }
      return `user_version=5；schema_migrations=4 条（v2、v3、v4、v5）；auth_sessions、相册与身份关系表存在；旧用户 2/家庭 1/成员 2/旧数据保留；媒体 sha256=${PNG_SHA256.slice(0, 12)}…；新数据落盘；.bak 可打开`
    })

    const recoverySecrets = { JWT_SECRET: crypto.randomBytes(32).toString('hex'), MEDIA_SECRET: crypto.randomBytes(32).toString('hex') }
    let preRestoreToken
    await step('4. 重复启动幂等：不重复执行迁移、不产生重复记录、数据保持一致', async () => {
      activeServer = await launchServer(root, dataDir, recoverySecrets)
      const login = await apiRequest(activeServer.base, 'POST', '/api/auth/login', {
        body: { username: 'legacy_admin', password: LEGACY_PASSWORD }
      })
      if (login.status !== 200 || !login.json?.token) {
        throw new Error(`第二次启动旧用户登录失败: ${login.status} ${login.text}`)
      }
      const token = login.json.token
      preRestoreToken = token
      const heirlooms = await apiRequest(activeServer.base, 'GET', '/api/data/heirlooms', { token })
      if (heirlooms.status !== 200 || !heirlooms.text.includes('旧版传家宝')) {
        throw new Error(`第二次启动旧数据读取异常: ${heirlooms.status} ${heirlooms.text}`)
      }
      const marker = await apiRequest(activeServer.base, 'GET', '/api/data/upgrade_marker', { token })
      if (marker.status !== 200 || !marker.text.includes('after-upgrade')) {
        throw new Error(`第二次启动升级后数据读取异常: ${marker.status} ${marker.text}`)
      }
      const integrity = await apiRequest(activeServer.base, 'GET', '/api/upload/integrity', { token })
      if (integrity.status !== 200 || integrity.json?.data?.summary?.integrityFailed !== 0) {
        throw new Error(`第二次启动媒体完整性检查异常: ${integrity.status} ${integrity.text}`)
      }
      await activeServer.stop()
      activeServer = null

      const { db, integrity: dbIntegrity } = await readSqlite(dbFile)
      try {
        if (dbIntegrity !== 'ok') throw new Error(`第二次启动后 integrity_check 失败: ${dbIntegrity}`)
        const version = getUserVersion(db)
        const migrations = queryAll(db, 'SELECT version FROM schema_migrations ORDER BY version')
        const dataRows = queryAll(db, 'SELECT family_id, data_key, value, version FROM family_data ORDER BY data_key')
        const media = queryAll(db, 'SELECT filename, size, sha256 FROM media_files ORDER BY id')
        if (version !== 5) throw new Error(`重复启动后 user_version 异常: ${version}`)
        if (migrations.length !== 4 || migrations[0].version !== 2 || migrations[1].version !== 3 || migrations[2].version !== 4 || migrations[3].version !== 5) {
          throw new Error(`重复启动不得重复记录迁移: ${JSON.stringify(migrations)}`)
        }
        if (dataRows.length !== 3) throw new Error(`family_data 行数异常: ${JSON.stringify(dataRows)}`)
        if (media.length !== 1 || media[0].sha256 !== PNG_SHA256) {
          throw new Error(`重复启动后媒体记录/哈希异常: ${JSON.stringify(media)}`)
        }
        return `重复启动后 user_version=5、schema_migrations 仍为 4 条、family_data 3 行、媒体哈希一致`
      } finally {
        db.close()
      }
    })

    await step('4b. W23C 真实升级库隔离恢复及会话撤销', async () => {
      const snapshot=path.join(root,'offline-snapshot'),restored=path.join(root,'restored-instance')
      const before=fs.readFileSync(dbFile)
      createSnapshot(dataDir,snapshot,{offlineConfirmed:true})
      const manifest=fs.readFileSync(path.join(snapshot,'snapshot-manifest.json'))
      const report=restoreSnapshot(snapshot,restored,{offlineConfirmed:true})
      if(report.revokedSessions<1)throw new Error('没有撤销真实历史会话')
      verifySnapshot(restored)
      if(!before.equals(fs.readFileSync(dbFile))||!before.equals(fs.readFileSync(path.join(snapshot,'database.sqlite')))||!manifest.equals(fs.readFileSync(path.join(snapshot,'snapshot-manifest.json'))))throw new Error('原库或快照被改写')
      const recovered=await readSqlite(path.join(restored,'database.sqlite'))
      try{
        if(queryAll(recovered.db,'SELECT id FROM auth_sessions WHERE revoked_at IS NULL').length)throw new Error('恢复后仍存在历史会话')
        if(queryAll(recovered.db,'SELECT data_key FROM family_data').length!==3)throw new Error('恢复后家庭数据不完整')
      }finally{recovered.db.close()}
      // Same signing secrets: distinguish revoked sessions from key rotation.
      activeServer=await launchServer(root,restored,recoverySecrets)
      const old=await apiRequest(activeServer.base,'GET','/api/auth/me',{token:preRestoreToken})
      if(old.status!==401)throw new Error('历史令牌未被拒绝')
      const login=await apiRequest(activeServer.base,'POST','/api/auth/login',{body:{username:'legacy_admin',password:LEGACY_PASSWORD}})
      if(login.status!==200||!login.json?.token)throw new Error('恢复后重新登录失败')
      const token=login.json.token
      const oldData=await apiRequest(activeServer.base,'GET','/api/data/heirlooms',{token})
      const newData=await apiRequest(activeServer.base,'GET','/api/data/upgrade_marker',{token})
      const integrity=await apiRequest(activeServer.base,'GET','/api/upload/integrity',{token})
      if(oldData.status!==200||!oldData.text.includes('旧版传家宝')||newData.status!==200||!newData.text.includes('after-upgrade')||integrity.status!==200||integrity.json?.data?.summary?.integrityFailed!==0||!PNG.equals(fs.readFileSync(path.join(restored,'uploads','legacy-photo.png'))))throw new Error('恢复后数据或原媒体校验失败')
      await activeServer.stop();activeServer=null
      verifySnapshot(snapshot)
      return '真实升级库恢复、原备份不变、相同签名密钥下旧令牌401、新登录与旧/新数据及原始PNG校验通过'
    })

    await step('5. 迁移失败/降级拒绝：不产生半完成数据库，磁盘原文件字节不变', async () => {
      const failureDir = path.join(root, 'failure-case', 'data')
      fs.mkdirSync(path.join(failureDir, 'uploads'), { recursive: true })
      fs.mkdirSync(path.join(failureDir, 'media-archive'), { recursive: true })
      // 构造版本高于当前代码支持范围的数据库副本（模拟未来/不兼容 Schema 或降级拒绝）
      const SQL = await initSqlJs()
      const db = new SQL.Database(legacyBytes)
      db.run('PRAGMA user_version = 99')
      const incompatibleBytes = Buffer.from(db.export())
      db.close()
      const failureDbFile = path.join(failureDir, 'database.sqlite')
      fs.writeFileSync(failureDbFile, incompatibleBytes)
      const beforeHash = crypto.createHash('sha256').update(fs.readFileSync(failureDbFile)).digest('hex')

      const port = await findFreePort()
      const child = spawn(process.execPath, [APP_ENTRY], {
        cwd: root,
        env: serverEnv(failureDir, port),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
      let out = ''
      let err = ''
      child.stdout.on('data', chunk => { out += chunk.toString('utf8') })
      child.stderr.on('data', chunk => { err += chunk.toString('utf8') })
      const exited = await Promise.race([
        new Promise(resolve => child.once('exit', code => resolve({ exited: true, code }))),
        sleep(20000).then(() => ({ exited: false }))
      ])
      if (!exited.exited) {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        throw new Error(`不兼容 Schema 启动未在 20s 内失败退出\nstdout:\n${out}\nstderr:\n${err}`)
      }
      if (exited.code === 0) throw new Error(`不兼容 Schema 不应启动成功\nstdout:\n${out}`)
      const combined = `${out}\n${err}`
      if (!/Schema 版本 99 高于当前代码支持|拒绝降级启动/.test(combined)) {
        throw new Error(`启动失败日志未包含版本拒绝原因:\n${combined}`)
      }
      const afterHash = crypto.createHash('sha256').update(fs.readFileSync(failureDbFile)).digest('hex')
      if (afterHash !== beforeHash) throw new Error('启动失败后磁盘数据库文件发生变化（可能产生半完成数据库）')
      const verify = await readSqlite(failureDbFile)
      try {
        if (getUserVersion(verify.db) !== 99) throw new Error('失败启动不应修改 user_version')
        if (columns(verify.db, 'media_files').includes('sha256')) throw new Error('失败启动不应添加半完成列')
        if (tableExists(verify.db, 'family_join_archives')) throw new Error('失败启动不应创建半完成表')
      } finally {
        verify.db.close()
      }
      return `不兼容版本 99 启动退出 code=${exited.code}，日志包含拒绝原因，磁盘文件 sha256 未变化（${beforeHash.slice(0, 12)}…），无半完成列/表`
    })

    await step('6. 清理本次创建的临时目录（精确路径）', async () => {
      if (activeServer) { await activeServer.stop(); activeServer = null }
      const canon = fs.realpathSync(root)
      if (!isInside(canon, tmpRoot) || canon === tmpRoot || !path.basename(canon).startsWith(PREFIX)) {
        throw new Error(`拒绝清理非本次升级验收临时目录: ${canon}`)
      }
      fs.rmSync(canon, { recursive: true, force: true })
      if (fs.existsSync(canon)) throw new Error(`清理后目录仍存在: ${canon}`)
      cleaned = true
      return '仅删除本次创建且带前缀的精确临时目录，目录已不存在'
    })

    console.log(`UPGRADE_ACCEPTANCE_RESULT=${JSON.stringify({ ok: true, steps, durationMs: Date.now() - startedAt })}`)
  } catch (error) {
    console.log(`UPGRADE_ACCEPTANCE_RESULT=${JSON.stringify({ ok: false, error: error?.message || String(error), steps, durationMs: Date.now() - startedAt })}`)
    process.exitCode = 1
  } finally {
    if (activeServer) {
      try { await activeServer.stop() } catch { /* ignore cleanup error */ }
    }
    if (!cleaned && fs.existsSync(root)) {
      try {
        const canon = fs.realpathSync(root)
        if (isInside(canon, tmpRoot) && path.basename(canon).startsWith(PREFIX)) {
          fs.rmSync(canon, { recursive: true, force: true })
        }
      } catch { /* ignore cleanup error */ }
    }
  }
}

main().catch(error => {
  console.error(`UPGRADE_ACCEPTANCE_FATAL: ${error?.message || error}`)
  process.exit(1)
})
