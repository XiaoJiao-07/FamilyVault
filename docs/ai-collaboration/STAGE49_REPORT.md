# 第四十九阶段交付报告（R49）

> 阶段：家庭共享相册研发（一）——架构设计、数据模型与后端基础能力
> 仓库：`XiaoJiao-07/FamilyVault`
> 起始基线：`ea4ee84011a737c10d7bf00f4bf3b0497ecd93d2`（`fix/family-switch-data-leak`，PR #2 头部）
> 工作分支：`feat/family-shared-album`（从核实后的基线独立创建，未合并 PR #2、未修改 `main`、未部署生产）
> 日期：2026-12-29
> 状态：**本阶段完成，按要求停止并等待技术负责人复核**（未进入第五十阶段、未开始正式 UI、未接入 AI）

---

## 1. 阶段决策与范围

- R47 安全基线冻结、R48 发布准备阶段性通过；R49 正式进入家庭共享相册研发周期，**不扩大安全整改范围、不新增功能范围外的能力**。
- 本阶段交付**可运行、可测试的后端业务能力**：Schema v4 两张相册表、12 个 `/api/albums` 接口、权限与家庭隔离、媒体关联与封面管理、44 项新增自动化测试、客户端 API 封装/类型/开发验证入口、7 份必备文档（另附 1 份前端接入说明）。
- 未做：正式相册 UI、AI 能力接入、永久删除接口、批量导入、分享链接、角色体系扩展。

---

## 2. 分支与提交记录

- 起始 HEAD：`ea4ee84011a737c10d7bf00f4bf3b0497ecd93d2`
- 功能提交（6 条，按任务书建议逻辑拆分）：

| # | 提交 | 类型 | 说明 |
| --- | --- | --- | --- |
| 1 | `913bf2e9d37636d902e2ab4ae9cc692f6e2818ed` | `feat(album)` | 数据模型与迁移：Schema v4、`family_albums`/`family_album_items`、复合外键、迁移兼容测试适配、升级验收、SCHEMA.md 契约 |
| 2 | `17c8e8f2710c91cd6a3d218ad8e5e577671f06aa` | `feat(album)` | 家庭权限与相册服务层（含照片关联与封面管理的服务实现） |
| 3 | `e5109610619e0b86d9197c6ec9e3914bc5b46251` | `feat(album)` | 相册业务接口：`/api/albums` 12 路由与 app 挂载 |
| 4 | `9e417f3d8fc090a3753aaa6ef06796e6b42ab312` | `test(album)` | 媒体关联与封面管理的数据库约束及回滚专项测试 |
| 5 | `1d8b24c2cee1f5e2e32bb493eb1ac8c08f4e018e` | `test(album)` | 37 项真实 HTTP 自动化测试 |
| 6 | `d814511cc84d44d7e35f7556427bdfb7956b2e3a` | `feat(client)` | 客户端 API 封装、类型定义、隔离门禁追加、最小开发验证入口 |
| 7 | （文档提交，本文件所在提交） | `docs(album)` | 7 份必备文档 + 前端接入说明 + 阶段报告 |

> 关于「媒体关联及封面管理」：相关逻辑内聚在服务层与路由层（提交 2/3），为避免拆出不可独立运行的部分实现，该主题以专项验证提交（提交 4）体现；所有能力均在同一 PR 中完整交付。

- 推送目标：独立功能分支 `feat/family-shared-album`；PR 使用 **Draft** 状态，目标分支为 `fix/family-switch-data-leak`（当前安全整改基线）；未自行合并任何 PR。
- `main` 保持 `bee2855532c630ecfc8e071cfac48dffe76e1e4c`（未修改）；PR #2 保持 `open`、`merged=false`（未修改其内容与状态）。

---

## 3. 新增与修改文件清单

**新增（15 个）**

| 文件 | 说明 |
| --- | --- |
| `server/src/services/albums.js` | 相册服务层（12 个服务、参数校验、权限、乐观锁、持久化包装、序列化） |
| `server/src/routes/albums.js` | `/api/albums` 路由（12 接口、统一错误体） |
| `server/tests/album-api-r49.test.mjs` | 37 项真实 HTTP 业务验收 |
| `server/tests/album-service-r49.test.mjs` | 7 项服务/数据库约束验证 |
| `client/src/services/albums.js` | 客户端 `albumsApi` 封装 |
| `client/src/types/album.d.ts` | 客户端类型定义 |
| `client/dev/albums-dev.html` | 最小开发验证入口（非正式 UI） |
| `docs/album/SHARED_ALBUM_ARCHITECTURE_R49.md` | 架构设计与复用方案 |
| `docs/album/SHARED_ALBUM_DATABASE_R49.md` | 数据库设计与迁移 |
| `docs/album/SHARED_ALBUM_API_R49.md` | 12 接口说明 |
| `docs/album/SHARED_ALBUM_PERMISSION_R49.md` | 权限模型 |
| `docs/album/SHARED_ALBUM_TEST_REPORT_R49.md` | 测试报告 |
| `docs/album/AI_ALBUM_EXTENSION_PLAN.md` | AI 扩展规划（不落地） |
| `docs/album/FRONTEND_ALBUM_INTEGRATION_R49.md` | 前端接入说明与信息架构建议（附加） |
| `docs/ai-collaboration/STAGE49_REPORT.md` | 本交付报告 |

**修改（7 个）**

| 文件 | 修改内容 |
| --- | --- |
| `server/src/models/schema.js` | 新增 `ALBUM_SCHEMA_SQL`、v4 迁移函数、`CURRENT_SCHEMA_VERSION=4` |
| `server/src/models/database.js` | `VERSIONED_REQUIRED_SCHEMA_COLUMNS[4]` 必备列校验 |
| `server/src/app.js` | 挂载 `/api/albums` |
| `client/src/utils/api.js` | 隔离阻断判断追加 `url.startsWith('/albums')` |
| `docs/SCHEMA.md` | 登记两张新表与版本 4、API 前缀补充 albums |
| `server/tests/schema-migration-compat.test.mjs` | 适配 v4 版本断言、新增 v3→v4 旧库升级用例 |
| `scripts/upgrade-acceptance.mjs` | 升级验收断言升级到 v4、相册表存在、重复启动幂等；修正步骤文案 |

> 未修改任何既有页面、路由、导航、主题、Logo、`client/package.json`、`server/package.json`、锁文件或 CI 配置。

---

## 4. 数据库迁移结果

- Schema 版本：3 → **4**；`SCHEMA_MIGRATIONS` 登记版本 `[2, 3, 4]`。
- 新增表：`family_albums`、`family_album_items`；新增索引：`idx_media_files_id_family`（唯一）、`idx_family_albums_family`、`idx_album_items_album`、`idx_album_items_family`。
- 迁移特性：纯增量、`IF NOT EXISTS` 可重复执行、事务内完成、失败整体回滚、旧库（v1/v2/v3）无损升级、高于支持版本拒绝降级。
- 验证结果：
  - `schema-migration-compat.test.mjs`：7/7 pass（含 v3 旧库升级 v4、失败回滚、降级拒绝）。
  - `upgrade-acceptance.mjs`：6/6 步 PASS（磁盘 `user_version=4`、`schema_migrations=3` 条 v2/v3/v4、旧用户/家庭/数据/媒体 SHA-256 完整、重复启动幂等）。
  - 运行时启动日志与测试均确认 `CURRENT_SCHEMA_VERSION = 4`。

---

## 5. 已实现接口清单（12 个）

| # | 方法 | 路径 | 说明 |
| --- | --- | --- | --- |
| 1 | GET | `/api/albums` | 当前家庭相册列表（分页） |
| 2 | POST | `/api/albums` | 创建相册 |
| 3 | GET | `/api/albums/:albumId` | 相册详情 |
| 4 | PATCH | `/api/albums/:albumId` | 修改名称/描述（`baseVersion` 必填） |
| 5 | DELETE | `/api/albums/:albumId` | 软删除相册（仅 owner） |
| 6 | POST | `/api/albums/:albumId/restore` | 恢复相册（仅 owner） |
| 7 | GET | `/api/albums/:albumId/photos` | 照片列表（分页 + 排序白名单） |
| 8 | POST | `/api/albums/:albumId/photos` | 添加同家庭图片到相册 |
| 9 | DELETE | `/api/albums/:albumId/photos/:itemId` | 移除相册照片（软删除，自动清封面） |
| 10 | POST | `/api/albums/:albumId/photos/:itemId/restore` | 恢复被移除照片 |
| 11 | PATCH | `/api/albums/:albumId/cover` | 设置/清空封面（`baseVersion` 必填） |
| 12 | GET | `/api/albums/trash` | 回收站（相册 + 照片，按角色限定范围） |

通用能力：全部经 `createAuthGuard`（Bearer/Cookie + CSRF 复用）；家庭实时解析；跨家庭统一 404；参数严格校验；统一错误体；分页上限 100；乐观锁 409；持久化失败 503 回滚；媒体仅返回短时签名 URL、无物理路径。

---

## 6. 家庭权限矩阵

| 操作 | owner | 普通成员（自己的相册/照片） | 普通成员（他人相册/照片） | 非家庭成员 |
| --- | --- | --- | --- | --- |
| 查看列表/详情/照片列表 | ✅ | ✅ | ✅ | 403（无家庭）/ 404（跨家庭） |
| 创建相册 | ✅ | ✅ | — | 403 |
| 修改相册信息/设置封面 | ✅ | ✅ | ❌ 403 | 404 |
| 删除/恢复相册 | ✅ | ❌ 403 | ❌ 403 | 404 |
| 添加照片到任意本家庭相册 | ✅ | ✅ | ✅ | 404 |
| 移除/恢复相册照片 | ✅ 任意 | ✅ 仅自己贡献 | ❌ 403 | 404 |
| 回收站可见范围 | 全部已删除内容 | 仅自己创建/贡献 | — | 无 / 404 |

未新增任何角色；`users.role` 不参与相册权限；成员切换/退出家庭后下一次请求立即失效（实时 membership）。

---

## 7. 双家庭多成员共享验证结果

`album-api-r49.test.mjs` 构造 3 个家庭（A：owner + member1 + member2；B：ownerB；C：ownerC）与多个动态注册成员，通过真实 HTTP 验证：

- A 家庭 owner 创建相册，member1 可查看、可上传并添加照片、可移除自己贡献的照片；不可移除 owner 的照片（403）；不可修改 owner 创建的相册（403）；不可删除/恢复相册（403）。
- A 家庭相册与照片数据对 B/C 家庭完全不可见：跨家庭详情/照片/封面/修改/删除/恢复均 404，响应体与不存在资源逐字段一致（`deepEqual`）。
- B 家庭无法把 A 家庭的媒体加入自己的相册或设为封面（404），且确认未写入（相册项数/封面保持空）。
- 成员在 A 家庭创建相册后切换到 C 家庭：对原相册的详情/照片列表/添加照片立即 404，列表中不再出现旧家庭相册；原 owner 切换家庭后无法恢复旧家庭相册（404）。
- 回收站：owner 可见全部已删除相册与照片；普通成员仅见自己创建/贡献的内容。

---

## 8. 图片上传与关联完整验证结果

- 复用 `POST /api/upload/image`：0 字节 PNG 返回 415（`detected:null`），伪造扩展名/MIME 内容 415，不残留物理文件；有效 PNG 上传成功后 SHA-256 = `431ced69…`（68 字节夹具），文件数 +1。
- 关联：上传成功后 `POST /api/albums/:id/photos` 建立引用，不复制文件；同一媒体加入两个相册时 `UPLOAD_DIR` 文件数不增加（C26）。
- 下载：相册照片/封面返回签名 URL，真实下载字节数与 SHA-256 与上传一致，`Cache-Control: private, no-store`；响应不含服务器物理路径。
- 移除与恢复：移除相册项不删媒体记录与文件，其他相册引用与下载保持有效；恢复后重新列出。
- 上传成功但关联失败：C28 与 S2 验证媒体保持完整可下载/可管理，重试关联成功且无重复媒体/重复关联；S1 验证落盘失败整体回滚（503、`restored:true`）并可重试成功。
- 封面：设置成功并递增版本；移除封面照片自动清空封面；删除媒体记录（数据库级）触发 `ON DELETE SET NULL` 且相册保留。

---

## 9. 新增测试数量与通过情况

| 测试文件 | 数量 | 结果 |
| --- | --- | --- |
| `server/tests/album-api-r49.test.mjs` | 37 | 37 pass |
| `server/tests/album-service-r49.test.mjs` | 7 | 7 pass |
| **新增合计** | **44** | **44 / 44 pass，0 fail，0 skipped** |

任务书 35 项测试逐项对照见 [测试报告](../album/SHARED_ALBUM_TEST_REPORT_R49.md) §2，覆盖率 35/35。

---

## 10. 原有测试回归结果

| 回归项 | 结果 |
| --- | --- |
| 服务端全量（62 个测试文件） | 478 tests：**476 pass、0 fail、2 skipped**（跳过为既有 Linux 专属用例：POSIX fd/O_NOFOLLOW 与 entrypoint 绕过开关；非本阶段新增、非失败改跳过） |
| 根目录契约与安全边界 | 22 / 22 pass |
| 客户端测试 | 104 / 104 pass |
| 升级验收脚本 | 6 / 6 步 PASS |
| 客户端构建 + 产物校验 | 构建成功，`CLIENT_BUILD_RESULT.ok=true`，生产产物无开发页 |

未删除任何既有测试，未降低阈值，未将失败测试改为跳过；未以历史成功结果替代当前提交结果。

---

## 11. CI 结果

- 分支推送并创建 Draft PR 后由 GitHub Actions 执行；权威结果为 PR 最新一次运行（Run ID、链接、各 Job 状态、取消/跳过原因见最终交付说明与 PR Checks）。
- 已知环境因素：GitHub 托管 macOS arm64 runner 存在容量排队，可能触发 15 分钟取消（R48 已记录同类现象）；如出现取消/跳过，按实际情况记录，不视为代码通过。

---

## 12. Android API 34 图片上传异常跟踪结果

- 现象：R48 Run 211 首次执行 `android-api34-emulator` 的 `media-upload-image` 报 `原生回调文件大小不符：0 vs 70`（`scripts/android-emulator-acceptance.mjs:2731`）；同 HEAD 重跑 22/22 pass，未复现。
- R49 结论：该问题发生在 WebView `onShowFileChooser` 回调阶段（上传请求发出之前），与相册后端无关；R49 未修改 Android 原生层与验收脚本，不改动断言门槛。
- 成因分析：`window.__fvNativeFile.size=0` 表示 API 34 模拟器 PhotoPicker/MediaStore 瞬时返回了 0 字节的 `File`；0 字节 SHA-256（`e3b0c442…`）合法从而通过回调就绪检查，随后被大小断言拦下；现有重试仅覆盖「未收到回调」，未覆盖「收到 0 字节回调」。
- 服务端防护：0 字节/伪造内容上传由 415 拒绝；关联失败不产生不可管理数据（C28/C29/S1/S2）。
- 建议后续（未在本阶段实施）：将 0 字节回调纳入选择器重试条件并记录证据、夹具推送后校验 MediaStore 可读字节数、保留首次失败记录。

详细分析见 [测试报告](../album/SHARED_ALBUM_TEST_REPORT_R49.md) §7。

---

## 13. 已知问题与风险

1. 无永久删除接口：仅有软删除与恢复；后续如需物理清理须独立流程与审计。
2. 未做深分页/大数据量性能优化与压测。
3. 未执行 Android/iOS 本地真机或模拟器验收（R49 不涉及原生改动）；CI 结果以 PR 为准。
4. 未新增相册专属 Cookie+CSRF 用例（复用既有 `createAuthGuard` 与既有 `auth-*` 覆盖）。
5. 相册功能当前只有 API 与开发验证入口，无正式用户界面；上线前不可对外宣称可用。
6. 前端正式 UI 与信息架构尚未评审确认；AI 功能仅规划未实施。

---

## 14. 下一阶段前端接入准备

- 已提供：`client/src/services/albums.js`（12 方法）、`client/src/types/album.d.ts`、`client/dev/albums-dev.html`（开发验证页，需先 `/login`）、`docs/album/FRONTEND_ALBUM_INTEGRATION_R49.md`（接入约定、手机/桌面信息架构建议、状态与权限展示建议、待确认问题）。
- 已同步隔离门禁：隔离阻断期间 `/albums` 不可绕过。
- 未做且待确认：入口位置（首页卡片 / Tab / 二级页）、批量添加、自动封面策略、回收站保留期限。
- 按任务书要求：**本阶段完成后停止**，不自动进入第五十阶段、不开始正式 UI 开发、不接入 AI 服务。

---

## 15. 约束遵守确认

| 约束 | 状态 |
| --- | --- |
| 未合并 PR #2 / 任何 PR | ✅ |
| 未修改 `main` | ✅（`main` = `bee2855532c630ecfc8e071cfac48dffe76e1e4c`） |
| 未部署生产环境、未操作用户真实数据 | ✅（全部使用临时目录与随机端口） |
| 未删除既有测试、未降门槛、未改跳过 | ✅ |
| 未接入第三方 AI、未上传真实照片、未采集人脸特征、未引入模型依赖、未建冗余表 | ✅ |
| 未擅自扩大角色体系 | ✅（仅 owner / 普通成员） |
| 未重做首页/主题/Logo/导航/正式 UI | ✅ |
| 未为更新 CI 反复提交纯文档 | ✅（本次文档提交为任务书要求的交付物） |

---

## 16. 最终验收对照（13 项）

1. 独立功能分支、未合并 PR #2、未改 main、未部署生产 —— ✅
2. 现有系统调研与复用方案、无重复媒体系统 —— ✅（架构文档 §2）
3. 两张表满足 14 项约束 —— ✅（数据库文档 §3 逐项对照）
4. 权限规则（owner/成员/非成员/切换失效/不扩大角色/服务端判定） —— ✅（权限文档 + B 组测试）
5. 12 个接口全部实现并满足鉴权/隔离/校验/分页/并发/错误体/CSRF 复用/不泄露存在性 —— ✅
6. 图片上传复用、不重复存储、不绕过鉴权、不返回物理路径、移除与删除分离、关联失败处理、封面清空、保留限制、补充异常测试 —— ✅
7. AI 仅方案设计，未接第三方/未外传/未采集人脸/未引入依赖/无冗余表 —— ✅（AI 文档）
8. 35 项自动化测试真实业务覆盖并全部通过 —— ✅（35/35 + 额外 9 项）
9. 客户端仅 API 封装/类型/开发验证入口/接入说明与 IA 建议，未越界 —— ✅
10. 既有测试与回归全部通过、无删测试/降门槛/改跳过 —— ✅
11. 7 份交付文档齐全 —— ✅（另附前端接入说明）
12. 提交按逻辑拆分并推送独立分支、Draft PR 指向安全整改基线、未自行合并 —— ✅
13. 停止并等待复核，不进入第五十阶段、不开始正式 UI、不接入 AI —— ✅

---

## 17. 交付文档索引

1. `docs/album/SHARED_ALBUM_ARCHITECTURE_R49.md`
2. `docs/album/SHARED_ALBUM_DATABASE_R49.md`
3. `docs/album/SHARED_ALBUM_API_R49.md`
4. `docs/album/SHARED_ALBUM_PERMISSION_R49.md`
5. `docs/album/SHARED_ALBUM_TEST_REPORT_R49.md`
6. `docs/album/AI_ALBUM_EXTENSION_PLAN.md`
7. `docs/ai-collaboration/STAGE49_REPORT.md`（本文件）
8. 附：`docs/album/FRONTEND_ALBUM_INTEGRATION_R49.md`

---

## 18. 结论

R49 阶段目标已完成：后端具备可运行、可测试的家庭共享相册基础能力，数据模型与迁移满足约束并通过旧库/幂等/回滚验证，权限与家庭隔离经真实 HTTP 测试证明，测试与回归全部通过。**现停止等待技术负责人复核**，不自动进入第五十阶段、不开始正式 UI 开发、不接入 AI 服务。
