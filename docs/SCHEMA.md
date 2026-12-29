# 数据契约 · FamilyVault

> 本文件是前后端与 AI 模块共同遵守的数据契约。字段以 `server/src/models/schema.js` 的实际建表为准（由 `database.js` 在初始化与迁移时应用）；改字段先改本文件，再改代码，并同步检查前端引用。

## 通用约定

- 数据库字段一律 snake_case；主键 `id` 为自增整数。
- 时间字段用 `DATETIME`，默认值 `CURRENT_TIMESTAMP`；年份单独用整数（如 `birth_year`、`year`），不要把年份塞进日期字符串。
- 枚举字段用 CHECK 约束限定取值，新增取值必须同步更新本文件与前端选项。
- 家庭作用域数据必须带 `family_id`；`family_data.version` 用于冲突检测，写入时不得绕过版本合并逻辑。

## 核心表

| 表 | 用途 | 关键字段 |
| --- | --- | --- |
| `users` | 账号 | `username`（唯一）、`display_name`、`password_hash`、`role` |
| `families` | 家庭（数据归属单位） | `name`、`invite_code`（唯一）、`created_by` |
| `family_memberships` | 用户与家庭关系 | `family_id`、`user_id`（唯一，一人同时只属于一个家庭）、`role` |
| `family_data` | 家庭共享数据 | `family_id`、`data_key`、`value`、`version`、`updated_by` |
| `interviewees` | 采访对象 | `name`、`age`、`hometown`、`relationship` |
| `interview_sessions` | 采访会话 | `interviewee_id`、`title`、`status`、`started_at`、`ended_at` |
| `messages` | 对话消息 | `session_id`、`role`（`ai` / `user`）、`text`、`audio_url` |
| `family_members` | 图谱节点（人物） | `name`、`gender`、`birth_year`、`death_year`、`hometown`、`bio` |
| `family_relationships` | 图谱边（关系） | `from_member_id`、`to_member_id`、`relationship_type`、`source_message_id` |
| `memory_locations` | 记忆地点 | `name`、`latitude`、`longitude`、`address`、`year` |
| `time_capsules` | 时光胶囊 | `from_person`、`to_person`、`message_type`（`audio` / `text` / `video`）、`content`、`unlock_date`、`is_unlocked` |
| `heirlooms` | 传家宝 | `title`、`category`（`recipe` / `craft` / `motto` / `other`）、`content`、`media_urls`、`tags` |
| `invitation_codes` | 家庭邀请码 | 邀请码与目标家庭绑定，只能加入对应家庭 |
| `user_data` | 用户级数据 | 按用户作用域存放，与家庭数据分离 |
| `media_files` | 媒体文件索引 | `filename`（唯一）、`original_name`、`mime_type`、`size`、`kind`、`family_id`、`uploaded_by`、`sha256`（完整性校验）；访问走签名校验，不公开暴露 |
| `auth_sessions` | 登录会话与媒体授权撤销（第二十阶段） | `id`（`sha256(sid)`）、`user_id`、`created_at`、`expires_at`（毫秒时间戳）、`revoked_at`、`revoke_reason`；退出登录/会话失效后旧 JWT 与旧媒体签名链接立即失效 |
| `family_join_archives` | 家庭加入归档（第二十八阶段） | `user_id`、`from_family_id`、`to_family_id`、`role`、`joined_at`、`archived_at`、`reason`、`snapshot`（旧 membership、家庭数据与媒体清单快照，不删除旧家庭数据） |
| `schema_migrations` | Schema 迁移记录 | `version`（主键）、`description`、`applied_at`；数据库版本保存在 SQLite 文件头 `PRAGMA user_version`（当前版本 4） |
| `family_albums` | 家庭共享相册（第四十九阶段） | `family_id`、`name`、`description`、`cover_media_id`（`ON DELETE SET NULL`）、`created_by`、`deleted_at`、`deleted_by`、`version`；`(id, family_id)` 唯一以支撑复合外键 |
| `family_album_items` | 相册照片关联（第四十九阶段） | `family_id`、`album_id`、`media_id`、`uploaded_by`、`captured_at`、`added_at`、`sort_order`、`deleted_at`、`deleted_by`、`version`；`UNIQUE (album_id, media_id)`；`(album_id, family_id)` 与 `(media_id, family_id)` 复合外键保证同家庭，删除相册/媒体级联清理关联而不删原始媒体 |

## API 约定

- 路径前缀 `/api/`：auth、data、family、interview、upload、geo、albums；旧 `/api/graph` 与 `/api/capsule` 接口已下线（统一返回 410 `legacy-endpoint-disabled`，不读写数据库），图谱与时光胶囊数据统一存放于 `/api/data` 的 `family_data`（按 `family_id` 隔离并鉴权）。
- 家庭数据写入：`PUT /api/data/:key` 必须携带当前家庭的 `expectedFamilyId`（缺失/不匹配返回 409 `family-scope-mismatch`）与已存在记录的 `baseVersion`（缺失返回 409 `missing-base-version`，不一致返回 409 `version-mismatch`，均附服务端 `data` 与 `version` 供合并重试）。
- 成功响应 `{ success: true, data }`；失败响应 `{ success: false, message }`；参数错误返回 400，限流返回 429，未登录由鉴权中间件拦截。
- AI 采访：`GET /api/interview/ai-status`、`POST /api/interview/opening`、`POST /api/interview/turn`；请求体 `interviewee` 只接受 `name / age / hometown / relationship`，`history` 每条为 `{ role: "ai" | "user", text }`，服务端做长度截断与清洗，前端不得依赖未清洗的原始输入。
- 健康检查：`GET /api/health` 返回 `{ status: "ok", timestamp, version }`。

## 变更流程

1. 在本文件登记字段变更与原因。
2. 同步修改建表语句、接口清洗逻辑与前端引用。
3. 用假数据跑核心回归清单，确认旧数据仍可读。
4. 原子提交，提交信息注明契约变更。
