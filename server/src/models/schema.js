/**
 * 数据库表结构（单一来源）
 * 生产初始化与内存测试共用，避免测试用「简化 schema」掩盖真实外键问题。
 */
import { migrateLegacyKinshipData } from '../services/kinship/migration.js'
/**
 * 登录会话表（第二十阶段）：媒体签名链接绑定会话，支持退出登录/会话失效后立即撤销。
 * - id 为会话令牌（sid）的 SHA-256 摘要，数据库泄露也无法直接还原 URL 中的 sid；
 * - expires_at 为毫秒时间戳；revoked_at 非空表示会话已被主动撤销（如退出登录）；
 * - 会话行随登录/注册在同一持久化事务内写入，确保重启后仍可校验与撤销。
 */
export const AUTH_SESSIONS_SQL = `
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at DATETIME NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at DATETIME,
      revoke_reason TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);
  `

/**
 * 第四十九阶段（R49）：家庭共享相册 Schema（Schema v4 增量，纯新增表/索引，不修改既有表数据）。
 *
 * 设计要点：
 * - family_albums 与 family_album_items 都带 family_id，并在数据库层通过复合外键
 *   (album_id, family_id) → family_albums(id, family_id) 与 (media_id, family_id) → media_files(id, family_id)
 *   保证相册、相册项与原始媒体必须属于同一家庭，禁止跨家庭引用；
 * - family_album_items 对 (album_id, media_id) 设唯一约束：同一媒体在同一相册只能有一条关联记录，
 *   软删除后重新添加复用并恢复原记录，避免重复关联；
 * - 媒体物理文件与 media_files 记录只属于既有媒体系统：删除相册/移除相册项只做软删除，
 *   绝不删除 media_files 记录或物理文件；当既有媒体系统真正删除媒体记录时，
 *   通过 ON DELETE CASCADE / SET NULL 自动清理关联与封面引用，避免悬挂外键；
 * - 所有删除均为软删除（deleted_at/deleted_by），支持回收站与恢复；
 * - 复用既有 version 乐观锁字段（每次变更原子递增）与 runPersistedMutation 持久化边界。
 */
export const ALBUM_SCHEMA_SQL = `
    -- 复合外键所依赖的父表唯一索引：保证 (id, family_id) 组合可被外键引用
    CREATE UNIQUE INDEX IF NOT EXISTS idx_media_files_id_family ON media_files(id, family_id);

    -- 家庭共享相册
    CREATE TABLE IF NOT EXISTS family_albums (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      cover_media_id INTEGER,
      created_by INTEGER NOT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      deleted_at DATETIME,
      deleted_by INTEGER,
      version INTEGER NOT NULL DEFAULT 1,
      UNIQUE (id, family_id),
      FOREIGN KEY (family_id) REFERENCES families(id),
      FOREIGN KEY (created_by) REFERENCES users(id),
      FOREIGN KEY (deleted_by) REFERENCES users(id),
      FOREIGN KEY (cover_media_id) REFERENCES media_files(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_family_albums_family ON family_albums(family_id, deleted_at, updated_at DESC);

    -- 相册照片关联
    CREATE TABLE IF NOT EXISTS family_album_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      album_id INTEGER NOT NULL,
      media_id INTEGER NOT NULL,
      uploaded_by INTEGER NOT NULL,
      captured_at DATETIME,
      added_at DATETIME NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      deleted_at DATETIME,
      deleted_by INTEGER,
      version INTEGER NOT NULL DEFAULT 1,
      UNIQUE (album_id, media_id),
      FOREIGN KEY (album_id, family_id) REFERENCES family_albums(id, family_id) ON DELETE CASCADE,
      FOREIGN KEY (media_id, family_id) REFERENCES media_files(id, family_id) ON DELETE CASCADE,
      FOREIGN KEY (uploaded_by) REFERENCES users(id),
      FOREIGN KEY (deleted_by) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_album_items_album ON family_album_items(album_id, deleted_at, captured_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_album_items_family ON family_album_items(family_id, deleted_at, uploaded_by);
  `

/**
 * W13（Schema v5）身份与亲属关系模型增量表（纯新增，不修改/不删除既有表或既有数据）：
 * - persons：家庭人物档案（姓名/性别/出生日期等独立字段，不混用账号昵称）；
 * - person_account_links：人物与登录账户关联（family_id + user_id 唯一；link_status = unconfirmed/confirmed，
 *   未经本人确认绝不作为称谓计算观察者）；
 * - person_relationships：人物之间关系（parent/adoptive_parent/step_parent/spouse/sibling），家庭作用域复合外键；
 * - personal_aliases：当前用户对某个人物的私人称呼（按 family_id + owner_user_id 隔离，仅本人可见）；
 * - kinship_migration_audit：旧图谱数据迁移审计（只记录计数/跳过原因，不含敏感凭证）。
 */
export const KINSHIP_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS persons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      display_name TEXT NOT NULL,
      gender TEXT CHECK (gender IS NULL OR gender IN ('male', 'female')),
      birth_date TEXT,
      death_date TEXT,
      is_deceased INTEGER NOT NULL DEFAULT 0,
      hometown TEXT,
      occupation TEXT,
      bio TEXT,
      avatar TEXT,
      legacy_member_id TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (family_id, legacy_member_id),
      UNIQUE (id, family_id),
      FOREIGN KEY (family_id) REFERENCES families(id)
    );
    CREATE INDEX IF NOT EXISTS idx_persons_family ON persons(family_id);

    CREATE TABLE IF NOT EXISTS person_account_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      person_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      link_status TEXT NOT NULL DEFAULT 'unconfirmed' CHECK (link_status IN ('unconfirmed', 'confirmed')),
      source TEXT NOT NULL DEFAULT 'manual',
      linked_by INTEGER,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      linked_at DATETIME,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (family_id, person_id, user_id),
      UNIQUE (family_id, user_id),
      FOREIGN KEY (family_id) REFERENCES families(id),
      FOREIGN KEY (person_id, family_id) REFERENCES persons(id, family_id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (linked_by) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_person_links_person ON person_account_links(person_id);
    CREATE INDEX IF NOT EXISTS idx_person_links_user ON person_account_links(family_id, user_id);
    -- 同一家庭同一人物最多只能被一个账号 confirmed 认领（未确认的旧数据关联不受此约束）
    CREATE UNIQUE INDEX IF NOT EXISTS idx_person_links_one_confirmed
      ON person_account_links(family_id, person_id) WHERE link_status = 'confirmed';

    CREATE TABLE IF NOT EXISTS person_relationships (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      from_person_id INTEGER NOT NULL,
      to_person_id INTEGER NOT NULL,
      relation_type TEXT NOT NULL CHECK (relation_type IN ('parent', 'adoptive_parent', 'step_parent', 'spouse', 'sibling')),
      status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'pending')),
      source TEXT NOT NULL DEFAULT 'manual',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (family_id, from_person_id, to_person_id, relation_type),
      CHECK (from_person_id <> to_person_id),
      FOREIGN KEY (family_id) REFERENCES families(id),
      FOREIGN KEY (from_person_id, family_id) REFERENCES persons(id, family_id) ON DELETE CASCADE,
      FOREIGN KEY (to_person_id, family_id) REFERENCES persons(id, family_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_person_rels_family ON person_relationships(family_id);

    CREATE TABLE IF NOT EXISTS personal_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      owner_user_id INTEGER NOT NULL,
      target_person_id INTEGER NOT NULL,
      alias TEXT NOT NULL,
      locale TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (family_id, owner_user_id, target_person_id),
      FOREIGN KEY (family_id) REFERENCES families(id),
      FOREIGN KEY (owner_user_id) REFERENCES users(id),
      FOREIGN KEY (target_person_id, family_id) REFERENCES persons(id, family_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_personal_aliases_owner ON personal_aliases(family_id, owner_user_id);

    CREATE TABLE IF NOT EXISTS kinship_migration_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      detail TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_kinship_migration_audit_family ON kinship_migration_audit(family_id);
  `

export const SCHEMA_SQL = `
    -- 采访对象表
    CREATE TABLE IF NOT EXISTS interviewees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      age INTEGER,
      hometown TEXT,
      avatar TEXT,
      relationship TEXT,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 采访会话表
    CREATE TABLE IF NOT EXISTS interview_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      interviewee_id INTEGER NOT NULL,
      title TEXT,
      status TEXT DEFAULT 'active',
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME,
      FOREIGN KEY (interviewee_id) REFERENCES interviewees(id)
    );

    -- 消息表
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('ai', 'user')),
      text TEXT NOT NULL,
      audio_url TEXT,
      duration INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (session_id) REFERENCES interview_sessions(id)
    );

    -- 家族成员表（知识图谱节点）
    CREATE TABLE IF NOT EXISTS family_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      gender TEXT,
      birth_year INTEGER,
      death_year INTEGER,
      hometown TEXT,
      occupation TEXT,
      bio TEXT,
      avatar TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 家族关系表（知识图谱边）
    CREATE TABLE IF NOT EXISTS family_relationships (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_member_id INTEGER NOT NULL,
      to_member_id INTEGER NOT NULL,
      relationship_type TEXT NOT NULL,
      description TEXT,
      source_message_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (from_member_id) REFERENCES family_members(id),
      FOREIGN KEY (to_member_id) REFERENCES family_members(id),
      FOREIGN KEY (source_message_id) REFERENCES messages(id)
    );

    -- 记忆地点表
    CREATE TABLE IF NOT EXISTS memory_locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      address TEXT,
      description TEXT,
      year INTEGER,
      source_message_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (source_message_id) REFERENCES messages(id)
    );

    -- 时光胶囊表
    CREATE TABLE IF NOT EXISTS time_capsules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_person TEXT NOT NULL,
      to_person TEXT NOT NULL,
      message_type TEXT NOT NULL CHECK(message_type IN ('audio', 'text', 'video')),
      content TEXT NOT NULL,
      media_url TEXT,
      unlock_date DATETIME NOT NULL,
      is_unlocked INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 传家宝表
    CREATE TABLE IF NOT EXISTS heirlooms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('recipe', 'craft', 'motto', 'other')),
      content TEXT NOT NULL,
      media_urls TEXT,
      author_name TEXT,
      author_id INTEGER,
      tags TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (author_id) REFERENCES family_members(id)
    );

    -- 用户表
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      invitation_code_used TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_login_at DATETIME
    );

    -- 邀请码表
    CREATE TABLE IF NOT EXISTS invitation_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      created_by INTEGER,
      max_uses INTEGER DEFAULT 1,
      current_uses INTEGER DEFAULT 0,
      expires_at DATETIME,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    -- 用户数据表（跨设备同步）
    CREATE TABLE IF NOT EXISTS user_data (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      data_key TEXT NOT NULL,
      value TEXT,
      synced_at DATETIME,
      UNIQUE (user_id, data_key),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    -- 家庭表：数据的归属单位（一个家庭 = 一份共享的家史库）
    CREATE TABLE IF NOT EXISTS families (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      invite_code TEXT NOT NULL UNIQUE,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- 家庭成员：一个用户同一时间只属于一个家庭
    CREATE TABLE IF NOT EXISTS family_memberships (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL UNIQUE,
      role TEXT NOT NULL DEFAULT 'member',
      joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (family_id) REFERENCES families(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    -- 家庭数据：按 family_id 作用域存储，家人共享，version 用于冲突检测
    CREATE TABLE IF NOT EXISTS family_data (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER NOT NULL,
      data_key TEXT NOT NULL,
      value TEXT,
      version TEXT NOT NULL,
      updated_by INTEGER,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (family_id, data_key),
      FOREIGN KEY (family_id) REFERENCES families(id)
    );

    -- 媒体文件：登记归属家庭，禁止匿名访问
    CREATE TABLE IF NOT EXISTS media_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL UNIQUE,
      original_name TEXT,
      mime_type TEXT,
      size INTEGER,
      kind TEXT NOT NULL DEFAULT 'image',
      family_id INTEGER NOT NULL,
      uploaded_by INTEGER,
      -- 上传时计算的文件内容 SHA-256；历史记录允许为 NULL（完整性检查会报告 unverified）
      sha256 TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (family_id) REFERENCES families(id)
    );

    -- 家庭加入归档：保留旧家庭 membership 与完整数据快照，禁止删除家庭数据
    CREATE TABLE IF NOT EXISTS family_join_archives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      from_family_id INTEGER NOT NULL,
      to_family_id INTEGER,
      role TEXT NOT NULL,
      joined_at DATETIME,
      archived_at DATETIME NOT NULL,
      reason TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_join_archives_user ON family_join_archives(user_id, archived_at);

    -- 创建索引
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_relationships_from ON family_relationships(from_member_id);
    CREATE INDEX IF NOT EXISTS idx_relationships_to ON family_relationships(to_member_id);
    CREATE INDEX IF NOT EXISTS idx_capsules_unlock ON time_capsules(unlock_date, is_unlocked);
    CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
    CREATE INDEX IF NOT EXISTS idx_codes_code ON invitation_codes(code);
    CREATE INDEX IF NOT EXISTS idx_memberships_family ON family_memberships(family_id);
    CREATE INDEX IF NOT EXISTS idx_memberships_user ON family_memberships(user_id);
    CREATE INDEX IF NOT EXISTS idx_family_data_family ON family_data(family_id);
    CREATE INDEX IF NOT EXISTS idx_media_family ON media_files(family_id);
  ` + AUTH_SESSIONS_SQL + ALBUM_SCHEMA_SQL + KINSHIP_SCHEMA_SQL

/**
 * 数据库 Schema 版本与迁移机制（第十一阶段）：
 * - 版本号存放在 SQLite 文件头 `PRAGMA user_version`，当前版本见 CURRENT_SCHEMA_VERSION；
 * - 版本 1 是引入版本控制前的基线（旧生产库 user_version = 0，按旧基线处理）；
 * - 版本 2：补全 media_files.sha256 列与 family_join_archives 表（纯增量、可重复执行）；
 * - 版本 3（第二十阶段）：新增 auth_sessions 表与索引，支持会话绑定的媒体授权撤销（纯增量、可重复执行）；
 * - 版本 4（第四十九阶段）：新增 family_albums / family_album_items 家庭共享相册表与索引（纯增量、可重复执行）；
 * - 版本 5（W13）：新增身份与亲属关系模型表（persons/person_account_links/person_relationships/personal_aliases/
 *   kinship_migration_audit），并只读扫描既有 family_data 的旧图谱数据派生迁移（不改旧数据；可回滚）；
 * - 所有建表 + 迁移 + 版本号更新在同一 SQLite 事务内完成，任一步失败整体 ROLLBACK，
 *   内存数据库回到迁移前状态；启动流程在 applySchema 成功前不会保存数据库文件，
 *   因此不会产生「半完成数据库」覆盖原文件；
 * - 已处于目标版本时不重复执行迁移；若数据库版本高于当前代码支持版本（降级场景）
 *   直接拒绝启动，要求使用快照/升级后的版本恢复，避免旧代码误写新结构。
 */
export const CURRENT_SCHEMA_VERSION = 5
export const BASELINE_SCHEMA_VERSION = 1

const SCHEMA_MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    description TEXT NOT NULL,
    applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`

function columnExists(database, table, column) {
  const result = database.exec(`PRAGMA table_info(${table})`)
  if (!result.length) return false
  const nameIndex = result[0].columns.indexOf('name')
  return result[0].values.some(row => row[nameIndex] === column)
}

function tableExists(database, table) {
  const stmt = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
  try {
    stmt.bind([table])
    return stmt.step()
  } finally {
    stmt.free()
  }
}

export function getUserVersion(database) {
  const result = database.exec('PRAGMA user_version')
  if (!result.length || !result[0].values.length) return 0
  const value = Number(result[0].values[0][0])
  return Number.isInteger(value) && value >= 0 ? value : 0
}

/**
 * 版本 2 增量迁移（幂等）：
 * - 为旧库 media_files 补充 nullable 的 sha256 列（既有记录保持 NULL，由历史媒体回填任务校验真实文件后填写）；
 * - 为旧库补充 family_join_archives 表与索引（仅新增，不删除/改写任何既有表或数据）。
 * 注意：该函数本身不做事务控制；正式启动迁移由 applySchema() 在事务中调用。
 */
export function applySchemaMigrations(database) {
  if (tableExists(database, 'media_files') && !columnExists(database, 'media_files', 'sha256')) {
    database.run('ALTER TABLE media_files ADD COLUMN sha256 TEXT')
  }
  database.run(`
    CREATE TABLE IF NOT EXISTS family_join_archives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      from_family_id INTEGER NOT NULL,
      to_family_id INTEGER,
      role TEXT NOT NULL,
      joined_at DATETIME,
      archived_at DATETIME NOT NULL,
      reason TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_join_archives_user ON family_join_archives(user_id, archived_at);
  `)
}

/**
 * 版本 3 增量迁移（幂等）：新增 auth_sessions 表与索引，不删除/改写任何既有表或数据。
 * 注意：该函数本身不做事务控制；正式启动迁移由 applySchema() 在事务中调用。
 */
export function applySessionTableMigration(database) {
  database.run(AUTH_SESSIONS_SQL)
}

/**
 * 版本 4 增量迁移（幂等）：新增 family_albums / family_album_items 及索引，不删除/改写任何既有表或数据。
 * 注意：该函数本身不做事务控制；正式启动迁移由 applySchema() 在事务中调用。
 */
export function applyAlbumSchemaMigration(database) {
  database.run(ALBUM_SCHEMA_SQL)
}

/**
 * 版本 5 增量迁移（幂等）：新增 W13 身份与亲属关系模型表，并把旧 family_data 的只读旧图谱数据
 * 迁移为 persons / person_relationships / unconfirmed person_account_links（不改动旧数据）。
 * 注意：该函数本身不做事务控制；正式启动迁移由 applySchema() 在事务中调用。
 */
export function applyKinshipSchemaMigration(database) {
  database.run(KINSHIP_SCHEMA_SQL)
  return migrateLegacyKinshipData(database)
}

export const SCHEMA_MIGRATIONS = [
  {
    version: 2,
    description: '补充 media_files.sha256 列与 family_join_archives 表（纯增量、幂等）',
    up(database) {
      applySchemaMigrations(database)
    }
  },
  {
    version: 3,
    description: '新增 auth_sessions 会话表与索引（会话绑定媒体授权撤销，纯增量、幂等）',
    up(database) {
      applySessionTableMigration(database)
    }
  },
  {
    version: 4,
    description: '新增 family_albums / family_album_items 家庭共享相册表与索引（纯增量、幂等）',
    up(database) {
      applyAlbumSchemaMigration(database)
    }
  },
  {
    version: 5,
    description: '新增 W13 身份与亲属关系模型表并只读迁移旧图谱数据（纯新增、可回滚）',
    up(database) {
      applyKinshipSchemaMigration(database)
    }
  }
]

function normalizeMigrations(migrations, targetVersion) {
  if (!Array.isArray(migrations)) throw new Error('schema 迁移定义无效')
  const seen = new Set()
  const list = migrations.map(migration => {
    if (!migration || !Number.isInteger(migration.version) || migration.version < 2 || typeof migration.up !== 'function') {
      throw new Error('schema 迁移定义无效：需要整数 version（>=2）与 up(database)')
    }
    if (migration.version > targetVersion) {
      throw new Error(`schema 迁移版本 ${migration.version} 高于目标版本 ${targetVersion}`)
    }
    if (seen.has(migration.version)) throw new Error(`schema 迁移版本重复: ${migration.version}`)
    seen.add(migration.version)
    return migration
  })
  return list.sort((a, b) => a.version - b.version)
}

/**
 * 幂等建表 + 事务化版本迁移。
 * options.migrations / options.targetVersion 仅用于测试注入失败场景，生产使用默认值。
 */
export function applySchema(database, options = {}) {
  const targetVersion = Number.isInteger(options.targetVersion) ? options.targetVersion : CURRENT_SCHEMA_VERSION
  const migrations = normalizeMigrations(
    Array.isArray(options.migrations) ? options.migrations : SCHEMA_MIGRATIONS,
    targetVersion
  )
  const fromVersion = getUserVersion(database)
  if (fromVersion > targetVersion) {
    throw new Error(
      `数据库 Schema 版本 ${fromVersion} 高于当前代码支持的 ${targetVersion}：拒绝降级启动，请使用匹配版本或恢复升级前快照`
    )
  }

  database.run('BEGIN IMMEDIATE')
  try {
    // CREATE TABLE IF NOT EXISTS 只补齐缺失的表/索引，不删除或改写既有数据（DDL 在 SQLite 中可回滚）
    database.run(SCHEMA_SQL)
    database.run(SCHEMA_MIGRATIONS_TABLE_SQL)
    let applied = 0
    for (const migration of migrations) {
      if (migration.version <= fromVersion) continue
      migration.up(database)
      database.run(
        'INSERT OR IGNORE INTO schema_migrations (version, description) VALUES (?, ?)',
        [migration.version, String(migration.description || '')]
      )
      applied += 1
    }
    database.run(`PRAGMA user_version = ${targetVersion}`)
    database.run('COMMIT')
    return { fromVersion, toVersion: targetVersion, applied }
  } catch (error) {
    try { database.run('ROLLBACK') } catch { /* 回滚失败时保留原始错误并向上抛出 */ }
    throw new Error(`数据库 Schema 迁移失败（已回滚，不产生半完成数据库）: ${error?.message || error}`)
  }
}
