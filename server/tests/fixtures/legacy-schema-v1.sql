-- FamilyVault 旧版本数据库 fixture（Schema 版本 1 / 引入版本控制前的基线）
--
-- 特征：
-- 1. PRAGMA user_version = 0（旧版本代码没有写入 Schema 版本号，按基线 v1 处理）；
-- 2. media_files 表没有 sha256 列；
-- 3. 没有 family_join_archives 表与 schema_migrations 表；
-- 4. 含真实可登录的旧用户（legacy_admin / legacy-pass-123，bcrypt 哈希）、旧家庭、
--    旧家庭成员关系、旧家庭数据与一条历史媒体记录（sha256 未记录，由新版本启动回填）。
--
-- 该文件只作为测试 fixture 使用：测试在系统临时目录中执行 SQL 生成真实 SQLite 文件，
-- 不会访问任何生产数据库；密码为测试专用弱口令，不对应任何真实账号。

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  invitation_code_used TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_login_at DATETIME
);

CREATE TABLE invitation_codes (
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

CREATE TABLE families (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,
  created_by INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE family_memberships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (family_id) REFERENCES families(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE family_data (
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

-- 旧版媒体表：没有 sha256 列（历史记录无内容哈希）
CREATE TABLE media_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL UNIQUE,
  original_name TEXT,
  mime_type TEXT,
  size INTEGER,
  kind TEXT NOT NULL DEFAULT 'image',
  family_id INTEGER NOT NULL,
  uploaded_by INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (family_id) REFERENCES families(id)
);

INSERT INTO users (id, username, display_name, password_hash, role)
VALUES (1, 'legacy_admin', '旧版管理员', '$2a$10$ocgXwayAy3p2URRmiiX5n.cwdGNywYhv8kjLx79sVLQnxugDWq5f6', 'admin');

INSERT INTO users (id, username, display_name, password_hash, role)
VALUES (2, 'legacy_member', '旧版成员', '$2a$10$ocgXwayAy3p2URRmiiX5n.cwdGNywYhv8kjLx79sVLQnxugDWq5f6', 'member');

INSERT INTO invitation_codes (id, code, created_by, max_uses, current_uses, expires_at, is_active)
VALUES (1, 'LEGACY01', 1, 50, 0, NULL, 1);

INSERT INTO families (id, name, invite_code, created_by)
VALUES (1, '旧版家庭', 'LEGACYFAM', 1);

INSERT INTO family_memberships (family_id, user_id, role)
VALUES (1, 1, 'owner');

INSERT INTO family_memberships (family_id, user_id, role)
VALUES (1, 2, 'member');

INSERT INTO family_data (family_id, data_key, value, version, updated_by)
VALUES (1, 'heirlooms', '[{"id":1,"title":"旧版传家宝","category":"story","content":"跨版本保留内容","author_name":"旧版管理员","created_at":"2025-01-01"}]', 'legacy-v1-1', 1);

INSERT INTO family_data (family_id, data_key, value, version, updated_by)
VALUES (1, 'family_members', '[{"id":1,"name":"旧版祖父","relation":"祖父"}]', 'legacy-v1-1', 1);

INSERT INTO media_files (id, filename, original_name, mime_type, size, kind, family_id, uploaded_by)
VALUES (1, 'legacy-photo.png', '旧版照片.png', 'image/png', 68, 'image', 1, 1);
