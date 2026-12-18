/**
 * 数据库表结构（单一来源）
 * 生产初始化与内存测试共用，避免测试用「简化 schema」掩盖真实外键问题。
 */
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
  `

function columnExists(database, table, column) {
  const result = database.exec(`PRAGMA table_info(${table})`)
  if (!result.length) return false
  const nameIndex = result[0].columns.indexOf('name')
  return result[0].values.some(row => row[nameIndex] === column)
}

/**
 * 兼容已存在的生产数据库：CREATE TABLE IF NOT EXISTS 不会为旧表补列，
 * 因此启动时对新增的媒体完整性列执行幂等 ALTER TABLE（只加列，不删改数据/文件）。
 */
export function applySchemaMigrations(database) {
  if (!columnExists(database, 'media_files', 'sha256')) {
    database.run('ALTER TABLE media_files ADD COLUMN sha256 TEXT')
  }
}

export function applySchema(database) {
  database.run(SCHEMA_SQL)
  applySchemaMigrations(database)
}
