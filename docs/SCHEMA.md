# 数据契约 · FamilyVault

> 本文件是前后端与 AI 模块共同遵守的数据契约。字段以 `server/src/models/database.js` 的实际建表为准；改字段先改本文件，再改代码，并同步检查前端引用。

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
| `media_files` | 媒体文件索引 | 照片/音频文件记录，访问走签名校验，不公开暴露 |

## API 约定

- 路径前缀 `/api/`：auth、data、family、interview、graph、capsule、upload、geo。
- 成功响应 `{ success: true, data }`；失败响应 `{ success: false, message }`；参数错误返回 400，限流返回 429，未登录由鉴权中间件拦截。
- AI 采访：`GET /api/interview/ai-status`、`POST /api/interview/opening`、`POST /api/interview/turn`；请求体 `interviewee` 只接受 `name / age / hometown / relationship`，`history` 每条为 `{ role: "ai" | "user", text }`，服务端做长度截断与清洗，前端不得依赖未清洗的原始输入。
- 健康检查：`GET /api/health` 返回 `{ status: "ok", timestamp, version }`。

## 变更流程

1. 在本文件登记字段变更与原因。
2. 同步修改建表语句、接口清洗逻辑与前端引用。
3. 用假数据跑核心回归清单，确认旧数据仍可读。
4. 原子提交，提交信息注明契约变更。
