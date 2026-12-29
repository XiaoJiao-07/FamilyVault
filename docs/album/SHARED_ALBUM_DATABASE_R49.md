# 家庭共享相册数据库设计（R49）

> 阶段：第四十九阶段 · Schema v4（纯增量）
> 实现位置：`server/src/models/schema.js`（`ALBUM_SCHEMA_SQL`、`applyAlbumSchemaMigration`、`SCHEMA_MIGRATIONS`）
> 通用数据契约：`docs/SCHEMA.md`（已同步登记两张新表与版本号）
> 相关文档：[架构设计](./SHARED_ALBUM_ARCHITECTURE_R49.md) · [接口说明](./SHARED_ALBUM_API_R49.md) · [权限模型](./SHARED_ALBUM_PERMISSION_R49.md)

---

## 1. 设计目标

1. 家庭归属强制：相册、相册项都必须属于唯一 `family_id`，禁止跨家庭引用。
2. 复用媒体：相册只引用 `media_files`，不复制原图；一个媒体可进入多个相册；同一相册内不得重复关联。
3. 软删除与恢复：相册、相册项的删除都是软删除；恢复时不得产生重复关联冲突。
4. 删除相册不删原始媒体：相册/相册项的任何操作都不删除 `media_files` 记录或物理文件。
5. 封面一致性：封面只能指向本相册未移除的照片；照片被移除或媒体记录被删时封面自动清空。
6. 并发安全：相册与相册项都带 `version` 乐观锁。
7. 旧库兼容与幂等迁移：旧库（v1/v2/v3）升级到 v4 不丢旧数据；重复启动不重复迁移。

---

## 2. 表结构（Schema v4）

### 2.1 `family_albums`（家庭共享相册）

| 字段 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | INTEGER | PK AUTOINCREMENT | 相册 ID |
| `family_id` | INTEGER | NOT NULL, FK → `families(id)` | 所属家庭（服务端从当前登录用户 membership 解析） |
| `name` | TEXT | NOT NULL | 相册名称（1–60 字符，去首尾空白，禁止控制字符） |
| `description` | TEXT | 可空 | 描述（≤500 字符，空串归一化为 NULL） |
| `cover_media_id` | INTEGER | 可空, FK → `media_files(id) ON DELETE SET NULL` | 封面媒体；媒体记录被删除时自动置空，相册保留 |
| `created_by` | INTEGER | NOT NULL, FK → `users(id)` | 创建者 |
| `created_at` | DATETIME | NOT NULL | 创建时间（ISO 字符串） |
| `updated_at` | DATETIME | NOT NULL | 最近修改时间（列表排序依据） |
| `deleted_at` | DATETIME | 可空 | 软删除时间；非空即已删除 |
| `deleted_by` | INTEGER | 可空, FK → `users(id)` | 删除操作者 |
| `version` | INTEGER | NOT NULL DEFAULT 1 | 乐观锁版本，修改/删除/恢复/封面变化时递增 |

约束与索引：

```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_media_files_id_family ON media_files(id, family_id);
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
CREATE INDEX IF NOT EXISTS idx_family_albums_family
  ON family_albums(family_id, deleted_at, updated_at DESC);
```

- `UNIQUE (id, family_id)` 不是业务重复约束，而是让 `(id, family_id)` 可作为复合外键的父键。
- `idx_family_albums_family` 支撑「当前家庭未删除相册按更新时间倒序分页」与回收站查询。

### 2.2 `family_album_items`（相册照片关联）

| 字段 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | INTEGER | PK AUTOINCREMENT | 相册项 ID（接口中的 `itemId`） |
| `family_id` | INTEGER | NOT NULL | 所属家庭（与相册、媒体三者必须一致） |
| `album_id` | INTEGER | NOT NULL | 相册 ID |
| `media_id` | INTEGER | NOT NULL | 媒体 ID（`media_files.id`） |
| `uploaded_by` | INTEGER | NOT NULL, FK → `users(id)` | 照片贡献者（移除/恢复权限依据） |
| `captured_at` | DATETIME | 可空 | 拍摄时间（可空，允许 1900-01-01 至当前时间 +24h） |
| `added_at` | DATETIME | NOT NULL | 加入相册时间 |
| `sort_order` | INTEGER | NOT NULL DEFAULT 0 | 预留排序字段（当前排序由 `captured_at`/`added_at` 白名单决定） |
| `deleted_at` | DATETIME | 可空 | 从相册移除的时间（软删除，可恢复） |
| `deleted_by` | INTEGER | 可空, FK → `users(id)` | 移除操作者 |
| `version` | INTEGER | NOT NULL DEFAULT 1 | 乐观锁版本 |

约束与索引：

```sql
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
CREATE INDEX IF NOT EXISTS idx_album_items_album
  ON family_album_items(album_id, deleted_at, captured_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_album_items_family
  ON family_album_items(family_id, deleted_at, uploaded_by);
```

- `UNIQUE (album_id, media_id)`：同一相册内同一照片只允许一行；**软删除后重新添加复用并恢复该行**，不会产生重复历史行。
- 复合外键 `(album_id, family_id) → family_albums(id, family_id)` 与 `(media_id, family_id) → media_files(id, family_id)`：在数据库层保证相册项与相册、媒体必须同家庭；即使直接执行 SQL 插入跨家庭关联也会触发 `FOREIGN KEY constraint failed`。
- `ON DELETE CASCADE`：仅当相册/媒体记录被**物理删除**时清理关联行；正常业务只做软删除，不触发。
- `idx_album_items_album` 支撑照片列表分页与时间排序；`idx_album_items_family` 支撑回收站按 `uploaded_by` 过滤。

---

## 3. 14 项约束对照

| # | 要求 | 实现方式 | 验证 |
| --- | --- | --- | --- |
| 1 | 相册必须归属家庭 | `family_id NOT NULL` + 服务层从 membership 解析，不读取客户端字段 | A1、A1b、R49-S3 |
| 2 | 禁止跨家庭引用相册/媒体 | 复合外键 + 所有查询带 `family_id` | R49-S3（直接 SQL 跨家庭插入被拒）、B16、B17 |
| 3 | 同一媒体可加入多个相册 | 唯一键仅 `(album_id, media_id)`，不限制 `media_id` 全局 | C26 |
| 4 | 同相册不得重复关联同一媒体 | `UNIQUE (album_id, media_id)` + 服务层 409 `album-item-duplicate` | C21 |
| 5 | 删除相册不删原始媒体 | 只更新 `family_albums.deleted_at`，不触碰 `media_files`/文件 | R49-S5、C23 |
| 6 | 软删除 | 相册 `deleted_at/deleted_by`；相册项 `deleted_at/deleted_by` | A5、A8、R49-S5 |
| 7 | 支持恢复且不冲突 | 相册恢复：清除 `deleted_at`、`version+1`；相册项恢复：仅当原行存在且已移除时恢复，否则 404/409 | A6、A9、C21、C24 |
| 8 | 索引与分页 | 三个新索引 + `page/pageSize` 严格校验（上限 100），非法值 400 | C31、C35 |
| 9 | 复用并发控制 | `version` 列 + `baseVersion` 校验，冲突 409 `version-conflict`；缺失 409 `missing-base-version` | C22、C32 |
| 10 | 旧库兼容 | `applySchema` 对 v1/v2/v3 旧库升级，不重建旧表、不改旧数据 | `schema-migration-compat` 7 项、`upgrade-acceptance` 6 步 |
| 11 | 迁移可重复 | 全部 `IF NOT EXISTS`；`schema_migrations` 记录唯一版本，重复执行 `applied=0` | C30、R49-S6、升级验收第 4 步 |
| 12 | 不破坏旧数据 | 迁移事务内执行，失败整体回滚；旧用户/家庭/家庭数据/媒体记录逐字段比对 | 迁移测试 v2/v3 升级用例、升级验收第 2/3 步 |
| 13 | 封面泄漏防护 | 封面媒体删除 `ON DELETE SET NULL`；移除封面照片同事务清空封面 | R49-S4、C25 |
| 14 | 时间字段与审计 | `created_at/updated_at/deleted_at/added_at/captured_at` 全为 ISO 字符串；`deleted_by` 记录操作者 | A4、A5、C23 |

---

## 4. 迁移方案

### 4.1 版本演进

| 版本 | 阶段 | 内容 |
| --- | --- | --- |
| 1 | 基线 | 引入版本控制前的旧库（`user_version = 0` 按旧基线处理） |
| 2 | 第十一阶段 | `media_files.sha256`、`family_join_archives` |
| 3 | 第二十阶段 | `auth_sessions`（会话绑定媒体授权撤销） |
| 4 | 第四十九阶段 | `family_albums`、`family_album_items`、`idx_media_files_id_family` |

`CURRENT_SCHEMA_VERSION = 4`，迁移登记：

```js
{
  version: 4,
  description: '新增 family_albums / family_album_items 家庭共享相册表与索引（纯增量、幂等）',
  up(database) { applyAlbumSchemaMigration(database) }
}
```

### 4.2 执行与回滚保证

1. `applySchema()` 在 `BEGIN IMMEDIATE` 事务内依次执行 `SCHEMA_SQL`（含 `ALBUM_SCHEMA_SQL`）、未应用的迁移 `up()`、版本更新与 `schema_migrations` 记录；任一步失败整体 `ROLLBACK`，内存库回到迁移前状态。
2. 启动流程在 `applySchema` 成功前不会保存数据库文件，因此不会产生「半完成数据库」覆盖原文件。
3. 已处于 v4 的库重复启动：`applied = 0`，不重复执行 `up()`。
4. 数据库版本高于代码支持版本（降级场景）：拒绝启动且不修改数据库。
5. `database.js` 的 `VERSIONED_REQUIRED_SCHEMA_COLUMNS[4]` 校验两张表的必备列；缺列视为不完整，拒绝继续。

### 4.3 升级路径验证结果（本阶段实跑）

- `node --test server/tests/schema-migration-compat.test.mjs`：7/7 pass，含
  - v1 fixture → v4；
  - v2 旧库（无 `auth_sessions`、无相册表）→ v4；
  - **v3 旧库（无相册表、保留媒体记录）→ v4**：`applied=1`、`toVersion=4`、`auth_sessions` 与媒体记录不丢失、再次 `applySchema` 幂等；
  - 迁移失败整体回滚且磁盘原文件字节不变；
  - 高于支持版本拒绝降级。
- `node scripts/upgrade-acceptance.mjs`：6 步全 PASS，磁盘核对 `user_version=4`、`schema_migrations` 3 条（v2/v3/v4）、`family_albums`/`family_album_items` 存在、旧数据/旧媒体 SHA-256 完整、重复启动幂等。

---

## 5. 典型查询与索引使用

| 场景 | SQL 条件 | 命中索引 |
| --- | --- | --- |
| 当前家庭未删除相册列表 | `family_id=? AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC` | `idx_family_albums_family` |
| 回收站相册（owner / 普通成员） | `family_id=? AND deleted_at IS NOT NULL [AND created_by=?]` | `idx_family_albums_family` |
| 相册照片列表 | `album_id=? AND family_id=? AND deleted_at IS NULL ORDER BY captured_at DESC, id DESC` | `idx_album_items_album` |
| 回收站照片 | `family_id=? AND deleted_at IS NOT NULL [AND uploaded_by=?]` | `idx_album_items_family` |
| 重复关联检查 | `album_id=? AND media_id=?` | `UNIQUE(album_id, media_id)` 自动索引 |
| 媒体同家庭校验 | `id=? AND family_id=?` | 主键 + `family_id` 过滤（数据量小） |

分页约束：`page ∈ [1, 100000]`、`pageSize ∈ [1, 100]`、默认 `1 / 20`；仅接受正整数字面值，`01`、`1.5`、负值、重复参数、超上限均 400 `invalid-pagination`。
