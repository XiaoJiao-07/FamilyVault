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
| `schema_migrations` | Schema 迁移记录 | `version`（主键）、`description`、`applied_at`；数据库版本保存在 SQLite 文件头 `PRAGMA user_version`（当前版本 5） |
| `family_albums` | 家庭共享相册（第四十九阶段） | `family_id`、`name`、`description`、`cover_media_id`（`ON DELETE SET NULL`）、`created_by`、`deleted_at`、`deleted_by`、`version`；`(id, family_id)` 唯一以支撑复合外键 |
| `family_album_items` | 相册照片关联（第四十九阶段） | `family_id`、`album_id`、`media_id`、`uploaded_by`、`captured_at`、`added_at`、`sort_order`、`deleted_at`、`deleted_by`、`version`；`UNIQUE (album_id, media_id)`；`(album_id, family_id)` 与 `(media_id, family_id)` 复合外键保证同家庭，删除相册/媒体级联清理关联而不删原始媒体 |
| `persons` | 家庭人物档案（W13，Schema v5） | `family_id`、`display_name`（人物姓名，独立于账号昵称）、`gender`（仅 `male` / `female` / NULL，未知保持 NULL 不推断）、`birth_date`、`death_date`、`is_deceased`、`hometown`、`occupation`、`bio`、`avatar`、`legacy_member_id`（旧图谱节点幂等迁移键）；`UNIQUE (family_id, legacy_member_id)`、`UNIQUE (id, family_id)` |
| `person_account_links` | 人物与账号关联（W13，Schema v5） | `family_id`、`person_id`、`user_id`、`link_status`（`unconfirmed` / `confirmed`，未经本人确认不生效）、`source`（`manual` / `legacy_migration`）、`linked_by`、`created_at`、`linked_at`、`updated_at`；`UNIQUE (family_id, person_id, user_id)`、`UNIQUE (family_id, user_id)`（同一家庭一个账号最多关联一个人物）；部分唯一索引 `idx_person_links_one_confirmed (family_id, person_id) WHERE link_status = 'confirmed'`（同一家庭一个人物最多被一个账号 confirmed 认领）；已故人物不允许认领；复合外键 `(person_id, family_id)` 指向 `persons(id, family_id)` |
| `person_relationships` | 人物亲属关系（W13，Schema v5） | `family_id`、`from_person_id`、`to_person_id`、`relation_type`（`parent` / `adoptive_parent` / `step_parent` / `spouse` / `sibling`）、`status`（`confirmed` / `pending`）、`source`、`created_at`、`updated_at`；`UNIQUE (family_id, from_person_id, to_person_id, relation_type)`、`CHECK (from_person_id <> to_person_id)`；`parent` 类关系 `from` 为父母、`to` 为子女 |
| `personal_aliases` | 个人私人称呼（W13，Schema v5） | `family_id`、`owner_user_id`、`target_person_id`、`alias`、`locale`、`created_at`、`updated_at`；`UNIQUE (family_id, owner_user_id, target_person_id)`，仅 owner 本人可见，不影响其他成员 |
| `kinship_migration_audit` | 旧图谱迁移审计（W13，Schema v5） | `id`、`family_id`、`action`、`detail`、`created_at`；记录跳过/待人工确认项（未知关系类型、缺失端点、未确认账号关联等） |

## API 约定

- 路径前缀 `/api/`：auth、data、family、interview、upload、geo、albums、yingqin；旧 `/api/graph` 与 `/api/capsule` 接口已下线（统一返回 410 `legacy-endpoint-disabled`，不读写数据库），图谱与时光胶囊数据统一存放于 `/api/data` 的 `family_data`（按 `family_id` 隔离并鉴权）。
- W13 真实业务接入基础 `/api/yingqin`：全部要求登录 + 当前家庭 membership；家庭归属只从服务端会话解析，不采信请求参数里的 `familyId`。接口：`GET /identity`、`GET /persons`、`GET /persons/:id`、`GET /relationships`、`GET /kinship/term?targetPersonId&locale&viewerPersonId`、`GET /kinship/terms?locale`、`GET /aliases`、`PUT /aliases/:personId`、`DELETE /aliases/:personId`、`POST /person-links/confirm`、`DELETE /person-links`。观察者人物只能来自当前账号在本家庭已确认的人物关联，显式传入不一致/未确认的 `viewerPersonId` 返回 403；跨家庭人物返回 404；写操作经持久化边界，落盘失败回滚并返回 503 `persistence-failed`。账号-人物确认关联（W13.1）：同一人物已被其他账号 confirmed 返回 409 `person-already-linked`，存在其他账号 unconfirmed 旧关联返回 409 `person-claim-pending`，已故人物返回 409 `person-not-claimable`，当前账号已关联其他人物返回 409 `link-conflict`；确认关联不改变家庭 membership 角色与账号权限。
- Schema v5 迁移（W13）：只新增表并把 `family_data` 中旧 `family_members` / `family_relationships` 只读派生到 `persons` / `person_relationships` / `person_account_links`（旧账号关联仅 `unconfirmed`），不修改/删除任何旧表与旧 `family_data` 行；`rollbackKinshipMigration()` 仅 DROP v5 新增表并回退 `PRAGMA user_version` 至 4，旧数据保持原样。
- 家庭数据写入：`PUT /api/data/:key` 必须携带当前家庭的 `expectedFamilyId`（缺失/不匹配返回 409 `family-scope-mismatch`）与已存在记录的 `baseVersion`（缺失返回 409 `missing-base-version`，不一致返回 409 `version-mismatch`，均附服务端 `data` 与 `version` 供合并重试）。
- 成功响应 `{ success: true, data }`；失败响应 `{ success: false, message }`；参数错误返回 400，限流返回 429，未登录由鉴权中间件拦截。
- AI 采访：`GET /api/interview/ai-status`、`POST /api/interview/opening`、`POST /api/interview/turn`；请求体 `interviewee` 只接受 `name / age / hometown / relationship`，`history` 每条为 `{ role: "ai" | "user", text }`，服务端做长度截断与清洗，前端不得依赖未清洗的原始输入。
- 健康检查：`GET /api/health` 返回 `{ status: "ok", timestamp, version }`。

## W18-A · 家庭采访发布（Schema v5 不变）

- 复用 `family_data`，保留键 `yingqin.interview.v1.<UUID>`，一条完成的采访记录对应一条数据库行。通用 `/api/data` 全量/单键读取排除该命名空间，通用写入禁止修改；旧 `interview_sessions` 等键及旧表保持原样，不自动迁移。
- 专用接口：`POST /api/yingqin/interviews` 创建，`GET /api/yingqin/interviews?page=1&pageSize=20&expectedFamilyId=...&expectedAccountId=...` 分页摘要，`GET /api/yingqin/interviews/:id` 查看详情，均要求登录与当前家庭 membership；读取也必须声明预期家庭及账号。发布请求需 JSON，声明数字类型的 expectedFamilyId、expectedAccountId、recordId、personId、topic、title、storyText、outline、turns、photoMediaIds，及显式 `shareConsent: "family-share-v1"`。
- 发布者由服务端会话解析，人物资料来自当前家庭，原声必须是该发布账号上传并已登记的采访原声（媒体 ID、录音编号、SHA-256），照片必须属于当前家庭有效共享相册。保存仅存引用和服务器确认的文件名、摘要；媒体读取仍用 `/api/upload/sign` 签发、不持久化签名链接。原声上报时长仅供展示，未经音频解析验证。
- `turns` 只接受 `{role: "prompt" | "response", text}`，response 可以增加 `mediaId、recordingId、durationSeconds`；至少一条家人回答或原声。原声重复引用拒绝；最多 200 条对话、40 个提纲、30 张照片，字段及总 UTF-8 字节受限。手写故事可以为空以支持仅有真实原声的记录。
- 服务端写入 schema=1、familyId、authorId、personName、createdAt、source=manual-outline、sharing=family、requestHash（内部幂等校验，不返回）；同账号同 UUID 同内容重复提交返回同一记录，其他账号或不同内容复用 UUID 返回 409。真实持久化成功才返回 201，写盘失败回滚返回 503。
- W18-A 仅提供显式发布后的家庭共享记录：不保存私有服务器草稿、不调用 AI、不提供编辑/撤回/删除或旧数据迁移；下一阶段接入 Muse 页面及完整引用播放、后续独立完善编辑和授权撤回。已上传原声的家庭共享权限仍遵循 W16，不因此成为私有文件。照片日后删除或物理介质损坏可能导致引用不可读，当前不保证媒体永久可用。

## 变更流程

1. 在本文件登记字段变更与原因。
2. 同步修改建表语句、接口清洗逻辑与前端引用。
3. 用假数据跑核心回归清单，确认旧数据仍可读。
4. 原子提交，提交信息注明契约变更。
