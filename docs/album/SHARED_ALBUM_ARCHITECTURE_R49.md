# 家庭共享相册架构设计（R49）

> 阶段：第四十九阶段 · 家庭共享相册研发（一）：架构设计、数据模型与后端基础能力
> 分支：`feat/family-shared-album`（基线 `ea4ee84011a737c10d7bf00f4bf3b0497ecd93d2`）
> 状态：后端基础能力已实现并通过自动化验收；**前端正式 UI 与 AI 功能未开始**（不在本阶段范围）。
> 相关文档：[数据库设计](./SHARED_ALBUM_DATABASE_R49.md) · [接口说明](./SHARED_ALBUM_API_R49.md) · [权限模型](./SHARED_ALBUM_PERMISSION_R49.md) · [测试报告](./SHARED_ALBUM_TEST_REPORT_R49.md) · [AI 扩展方案](./AI_ALBUM_EXTENSION_PLAN.md) · [前端接入说明](./FRONTEND_ALBUM_INTEGRATION_R49.md)

---

## 1. 阶段定位与边界

R47 已完成安全基线冻结，R48 形成发布候选版本；R49 起进入家庭共享相册研发周期。本阶段**只做后端基础能力**，不扩大安全整改范围、不新增角色体系、不做正式 UI、不接入 AI。

| 范围 | 本阶段做 | 本阶段不做 |
| --- | --- | --- |
| 数据模型 | `family_albums`、`family_album_items` 两表，Schema v4 幂等迁移 | 人脸、标签、向量、AI 相关表 |
| 业务能力 | 12 个相册接口、家庭隔离、角色规则、乐观锁、软删除/恢复、封面管理 | 分享链接、跨家庭协作、公开相册、批量导入 |
| 媒体 | 复用现有上传、存储、签名、完整性校验能力 | 新增存储桶、重复保存原图、公开静态直链 |
| 客户端 | API 封装、类型定义、开发验证入口、接入说明 | 首页改造、导航调整、主题/Logo 变更、正式界面定稿 |
| AI | 仅输出扩展方案设计 | 接入第三方 AI、上传真实照片、采集人脸、引入模型依赖 |
| 安全基线 | 复用 R47/R48 既有守卫与持久化边界 | 重构鉴权、调整会话/媒体签名机制 |

**不变量**：相册只建立「相册 ↔ 同家庭媒体」的引用关系；原始媒体永远只有一份，删除相册或移除照片都不删除 `media_files` 记录与物理文件。

---

## 2. 现有系统调研结论与复用方案

在动手前对既有实现做了逐层调研，结论是「媒体、鉴权、持久化、家庭作用域」四类能力已经成熟，**相册层只应做薄薄一层引用与权限编排**，避免再造一套媒体系统。

### 2.1 数据库与迁移机制（复用）

- `server/src/models/schema.js`：`SCHEMA_SQL` 全量建表 + `SCHEMA_MIGRATIONS` 数组（`{version, description, up(database)}`）+ `PRAGMA user_version` 版本号 + `schema_migrations` 审计表；`applySchema()` 在 `BEGIN IMMEDIATE` 事务内执行建表与迁移，失败整体回滚，重复执行幂等；数据库版本高于代码支持版本时拒绝启动（防降级）。
- `server/src/models/database.js`：`VERSIONED_REQUIRED_SCHEMA_COLUMNS` 按版本校验必备列；`runPersistedMutation(database, mutate, {save, shouldPersist, failureResult})` 提供「写前快照 → 修改 → 落盘 → 失败回滚并返回 503」的持久化边界。
- **复用方式**：R49 以 Schema **v4** 纯增量迁移新增两张相册表与一个唯一索引；相册所有写操作走 `runPersistedMutation`。

### 2.2 鉴权与会话（复用）

- `server/src/routes/auth.js` 的 `createAuthGuard(resolveDb, {transport})` 支持 `bearer` / `cookie` / `both`，Cookie 状态变更强制 Origin 白名单 + `X-CSRF-Token` 双提交校验；`req.user.sub` 为用户 ID、`req.user.sid` 为会话 ID。
- 用户表 `users.role` 存在 `'admin'`（历史家族管理员标记），但**家庭维度只有 `family_memberships.role ∈ {'owner','member'}`**，不存在「家庭级 admin」。
- **复用方式**：相册路由整体挂 `createAuthGuard`（默认复用现有传输模式），不新写鉴权；角色判定只映射 `owner` 与非 owner（普通成员），**不新增、不扩大角色体系**。

### 2.3 家庭作用域与切换（复用）

- `family_memberships.user_id` 唯一，一个用户同一时刻只属于一个家庭；`POST /api/family/join`（`server/src/services/familyJoin.js`）负责加入/切换，切换时归档旧家庭并可能转移 owner。
- **复用方式**：相册每次请求都从 `family_memberships` 实时解析当前家庭与角色，不使用 token 内缓存的家庭信息、不使用客户端提交的 `familyId`。用户切换到新家庭后，下一次请求即落入新 `family_id`，旧家庭相册自然不可见（404）。

### 2.4 媒体上传、存储与签名访问（复用）

- `server/src/routes/upload.js`：`POST /api/upload/image` 做扩展名 + MIME + 文件魔数三重一致校验，空文件（0 字节）被拒绝（415），记录写入 `media_files`（`filename` 唯一、`family_id`、`uploaded_by`、`kind`、`size`、`sha256`）。
- `server/src/services/mediaAccess.js`、`mediaSignature.js`、`mediaFiles.js`：`signMediaPath(filename, {familyId, userId, sessionId, ttl})` 签发 `/api/upload/{filename}?f=&u=&sid=&e=&s=` 短时签名 URL；`authorizeMediaAccess` 校验签名、会话有效性与家庭归属；响应固定 `Cache-Control: private, no-store`；`/uploads` 静态直链不对外暴露。
- **复用方式**：相册接口只返回 `media_files.id` 与短时签名 URL，不复制文件、不返回服务器物理路径、不新增静态路径；添加照片时校验媒体存在且 `kind === 'image'` 且与相册同家庭。

### 2.5 客户端请求封装（复用）

- `client/src/utils/api.js` 导出 `apiRequest` 实例：自动携带 Bearer/Cookie + CSRF、401 会话归属校验、隔离阻断门禁（`isIsolationBlocked()`）。
- **复用方式**：`client/src/services/albums.js` 基于 `apiRequest` 封装 12 个方法；并在隔离阻断判断中追加 `/albums`，避免隔离阻断期间经相册接口绕行。未改动 `services/api.js` 既有逻辑与任何页面。

### 2.6 调研结论：不重复建设

| 能力 | 复用对象 | 相册层新增 |
| --- | --- | --- |
| 媒体存储与去重 | `upload.js` + `media_files` | 仅引用 `media_id`，`UNIQUE(album_id, media_id)` 防重复关联 |
| 媒体鉴权访问 | `signMediaPath` / `authorizeMediaAccess` | 无（响应内直接签发短时 URL） |
| 登录/会话/CSRF | `createAuthGuard` | 无 |
| 家庭归属 | `family_memberships` 实时查询 | 无独立「相册成员表」 |
| 持久化一致性 | `runPersistedMutation` | 服务层统一 `persist()` 包装 |
| Schema 演进 | `applySchema` + `SCHEMA_MIGRATIONS` | 追加 v4 迁移函数 |

---

## 3. 总体架构

```text
客户端（本阶段仅 API 封装 + 开发验证页）
        │  apiRequest（Bearer/Cookie + CSRF + 隔离阻断门禁）
        ▼
Express 路由  /api/albums  （server/src/routes/albums.js）
        │  createAuthGuard → req.user.sub / req.user.sid
        ▼
相册服务层（server/src/services/albums.js）
  ├─ resolveMembership：实时解析 family_id 与 role（owner/member）
  ├─ 参数校验：ID/分页/排序/名称/描述/capturedAt/mediaId/expectedFamilyId
  ├─ 权限与作用域：跨家庭统一 404；写操作按角色与归属判定
  ├─ 乐观锁：family_albums.version / family_album_items.version
  └─ persist()：runPersistedMutation + 快照回滚 + 503 persistence-failed
        │
        ▼
SQLite（sql.js 单写者）
  ├─ family_albums          （软删除 deleted_at / 封面 cover_media_id / version）
  ├─ family_album_items     （软删除 deleted_at / UNIQUE(album_id, media_id) / version）
  └─ media_files            （既有媒体索引，仅被引用；复合外键强制同家庭）
```

### 3.1 请求处理链路（以「添加照片」为例）

1. `POST /api/albums/:albumId/photos` 进入路由，先经 `createAuthGuard` 校验登录态与会话有效性（Bearer 或 Cookie+CSRF）。
2. 路由把 `userId (sub)`、`sessionId (sid)`、`albumId` 与请求体白名单字段（`mediaId`、`capturedAt`、`expectedFamilyId`）交给服务层；客户端伪造的 `familyId` / `uploadedBy` / `role` / `createdBy` 一律不读取。
3. 服务层实时解析当前 membership；校验 `expectedFamilyId`（若提供）是否与当前家庭一致（不一致 409 `family-scope-mismatch`）。
4. 校验 `albumId`、`mediaId` 为正整数、`capturedAt` 合法；在当前家庭作用域内加载「未删除相册」（不存在/跨家庭 404 `album-not-found`，已删除 404 `album-deleted`）。
5. 在 `media_files` 中按 `id + family_id + kind='image'` 查媒体（不存在/跨家庭 404 `media-not-found`，非图片 400 `media-not-image`）。
6. 查 `(album_id, media_id)` 现有记录：存在且未删除 → 409 `album-item-duplicate`；存在且已移除 → 复用原记录恢复（`deleted_at=NULL`、`uploaded_by` 更新为当前用户、`version+1`）；不存在 → 插入新关联（`version=1`）。
7. 同步 `family_albums.version + 1` 与 `updated_at`；返回序列化相册项（含上传者、媒体签名 URL）。
8. 任何写盘失败由 `runPersistedMutation` 回滚内存快照并返回 503（`persisted:false`、`restored:true`、`retryable`）。

### 3.2 关键设计决策

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 软删除粒度 | 相册与相册项各自独立软删除 | 支持回收站、恢复，满足「删除相册不删原始媒体」「移除与永久删除分离」 |
| 再添加已移除照片 | 复用原关联记录并恢复 | 避免同一 `(album_id, media_id)` 出现多行历史，恢复后语义一致且可审计 |
| 跨家庭资源响应 | 统一 404，响应体与「不存在」完全一致 | 不向非成员泄露资源存在性 |
| 并发写控制 | `baseVersion` 乐观锁（修改相册、改封面必需；删除/移除可选） | 与既有 `family_data.version` 机制一致，避免静默覆盖 |
| 封面策略 | 仅允许本相册未移除照片；移除封面照片时同事务置空；媒体删除时数据库 `ON DELETE SET NULL` 兜底 | 不出现悬空封面，不需要前端手工清理 |
| 相册项与媒体关联 | 复合外键 `(album_id, family_id)`、`(media_id, family_id)` | 即使绕过服务层直接 SQL，也无法建立跨家庭关联 |
| 接口返回媒体 | 短时签名 URL（绑定家庭/用户/会话），不返回物理路径 | 复用既有媒体隔离，不新开静态路径 |
| 迁移 | Schema v4 纯增量 `CREATE TABLE IF NOT EXISTS` + 唯一索引 | 可重复执行、旧库无损升级、无需停机脚本 |

---

## 4. 模块与文件清单

| 文件 | 角色 | 说明 |
| --- | --- | --- |
| `server/src/models/schema.js` | 数据模型 | `ALBUM_SCHEMA_SQL`、`CURRENT_SCHEMA_VERSION = 4`、`applyAlbumSchemaMigration`、v4 迁移登记 |
| `server/src/models/database.js` | 迁移校验 | `VERSIONED_REQUIRED_SCHEMA_COLUMNS[4]` 必备列校验 |
| `server/src/services/albums.js` | 业务服务 | 12 个服务函数 + 参数校验 + 权限 + 乐观锁 + 持久化包装 + 序列化 |
| `server/src/routes/albums.js` | HTTP 路由 | `createAlbumRouter`，12 个接口，统一错误兜底 |
| `server/src/app.js` | 应用装配 | `/api/albums` 挂载（位于 `/api/upload` 与 `/api/geo` 之间） |
| `client/src/services/albums.js` | 客户端封装 | 基于 `apiRequest` 的 12 个方法 |
| `client/src/types/album.d.ts` | 类型定义 | 与后端响应字段一致 |
| `client/src/utils/api.js` | 隔离门禁 | 隔离阻断判断追加 `/albums` |
| `client/dev/albums-dev.html` | 开发验证入口 | 独立页面，不进路由/导航/生产构建 |
| `server/tests/album-api-r49.test.mjs` | 真实 HTTP 验收 | 37 项（A 10 + A1b、B 11、C 21–35 共 15 + 补充） |
| `server/tests/album-service-r49.test.mjs` | 服务/DB 约束 | 7 项（R49-S1～S7） |
| `server/tests/schema-migration-compat.test.mjs` | 迁移兼容回归 | 适配 v4 并新增 v3→v4 升级用例 |
| `scripts/upgrade-acceptance.mjs` | 升级验收 | 断言升级到 v4、相册表存在、重复启动幂等 |

---

## 5. 数据流与一致性保证

- **写路径单写者**：SQLite/sql.js 单实例，`applySchema` 与业务写操作均串行；`runPersistedMutation` 保证「内存即真相」，落盘失败时磁盘不会出现半完成状态。
- **事务边界**：单次服务调用内的多条 SQL（相册项增改 + 相册版本递增/封面清空）处于同一持久化提交流程；任一 SQL 异常由 `persist()` 的失败结果与快照回滚兜底。
- **外键兜底**：`PRAGMA foreign_keys = ON` 下，复合外键拒绝跨家庭关联；删除 `media_files` 记录会级联删除相册项并将封面置空（相册保留），删除相册记录会级联删除相册项（本阶段业务上只做软删除，不使用物理删除）。
- **媒体文件生命周期**：相册任何接口都不触碰 `uploadDir` 物理文件；物理文件仅由既有媒体维护/归档流程管理。

---

## 6. 前端边界与下一阶段准备

- 本阶段新增：`client/src/services/albums.js`（API 封装）、`client/src/types/album.d.ts`（类型）、`client/dev/albums-dev.html`（最小开发验证入口）、`client/src/utils/api.js` 中一行隔离阻断门禁扩展。
- 未改动：`client/src/router/index.js`、`App.vue`、任何既有页面、主题样式、Logo、导航与底部 Tab。
- 正式 UI 需在下一阶段经产品评审确认后再开始；信息架构建议与接入注意事项见 [前端接入说明](./FRONTEND_ALBUM_INTEGRATION_R49.md)。

---

## 7. 已知边界与风险

1. **无永久删除接口**：本阶段 12 个接口只提供软删除与恢复，符合「相册移除与永久删除分离」；后续如需物理清理，必须走独立的媒体/相册清理流程并保留审计。
2. **`itemCount` 统计口径**：`itemCount` 仅统计未移除项；回收站以独立接口返回已移除项与已删除相册。
3. **回收站分页为独立分页**：`/api/albums/trash` 的 `pagination` 同时返回 `albumTotal` 与 `itemTotal`，两集合各自按 `page/pageSize` 分页。
4. **Android API 34 图片上传回调 0 字节**：属模拟器/MediaStore 侧偶发问题，不是相册接口缺陷；跟踪结论见 [测试报告](./SHARED_ALBUM_TEST_REPORT_R49.md) 第 7 节。
5. **大量照片排序性能**：当前依赖 `(family_id, album_id)`、`(album_id, media_id)` 等索引；数据量增长后需评估 `captured_at` 组合索引与深分页优化，本阶段不做提前优化。
6. **前端尚未承接**：`/api/albums` 已在后端可用，但用户界面不可见；在上线前不得对外宣称「相册功能已上线」。
