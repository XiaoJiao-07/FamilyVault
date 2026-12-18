# FamilyVault 初始安全审计报告

| 项目 | 内容 |
|------|------|
| 仓库 | https://github.com/XiaoJiao-07/FamilyVault |
| 目标分支 | `main`（基线提交 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507`） |
| 任务 | 第一阶段安全审计与代码核查（P0） |
| 委托方 | ChatGPT（技术负责人） / 用户（产品负责人） |
| 执行方 | WorkBuddy（开发执行者） |
| 审计日期 | 2026-12-17 |
| 报告版本 | v2（第二阶段整改后修订，含家庭切换泄漏 P0-7 及修复验证） |
| 报告性质 | 第一阶段为**纯静态代码审计**；第二阶段新增家庭切换泄漏的动态回归测试（Node 内置 test runner，内存 mock），全程未使用真实凭据、未连接线上服务 |

---

## 1. 审计范围与方法

### 1.1 指定检查文件（全部已读）

- `server/src/routes/graph.js`
- `server/src/routes/capsule.js`
- `server/src/routes/auth.js`
- `server/src/app.js`
- `server/src/models/database.js`
- `server/src/routes/data.js`
- `server/src/routes/family.js`
- `server/src/routes/upload.js`
- `server/package.json`
- `.github/workflows/ci.yml`

### 1.2 补充核查的调用链与配置（为确认影响面）

- `server/src/routes/interview.js`、`server/src/routes/geo.js`（确认其余路由的认证形态）
- `server/src/services/whisperService.js`（外部 URL 与依赖核查）
- `server/.env.example`、`docker-compose.yml`（确认生产默认配置）
- `client/src/services/api.js`、`client/src/services/cloud.js`（确认前端请求是否携带认证、接口是否仍被调用）
- `package.json`（确认依赖提升关系）

### 1.3 方法

1. **静态代码通读**：逐行阅读上述文件，沿「`app.js` 路由挂载 → 中间件 → 路由 handler → `database.js` 数据访问」调用链核对。
2. **前后端交叉验证**：核对前端 `api.js` 是否注入认证头，验证后端"需要认证"的假设是否成立。
3. **配置基线核对**：核对 `.env.example`、`docker-compose.yml`、`ci.yml` 中的密钥与邀请码默认值。
4. **对照正确范例**：以 `data.js`、`family.js`、`upload.js` 中已正确实现的认证/家庭隔离为参照，识别 `graph.js`、`capsule.js` 的缺失。

### 1.4 结论分级定义

- **已确认漏洞**：可直接从代码事实推出，不依赖运行环境。
- **潜在风险**：代码存在不安全实践，但危害需特定条件（如部署方式、网关配置）才能成立。
- **需运行环境验证**：仓库代码中无法判定，必须在真实部署环境探测或由负责人确认。

> **重要限制**：本次未运行任何测试、未构造任何攻击 PoC、未连接线上服务。下文所有"已确认"均指**代码层事实**，不等同于"已在运行环境复现利用"。凡需要运行验证的，均明确标注。

---

## 2. 执行摘要（TL;DR）

**结论：当前存在阻止正式发布/公网上线的 P0 级问题。**

核心判断：项目 README 宣称"数据按 `family_id` 隔离、家人共享、互不可见"，但这一隔离**只在 `family_data` 与 `media_files` 两张表上实现**。`family_members`、`family_relationships`、`time_capsules`、`memory_locations`、`heirlooms` 等业务表**在数据库结构中根本没有 `family_id` 列**，且 `graph`、`capsule` 路由**完全没有认证中间件**。因此这两个模块的数据在服务端是**全实例共享**的，任何能到达 `/api/graph/*` 与 `/api/capsule/*` 的请求都可读取、写入、篡改所有家庭的数据。

| 等级 | 数量 | 摘要 |
|------|------|------|
| P0 已确认 | 7 | **家庭切换导致跨家庭数据泄漏（P0-7，第二阶段新增并已修复）**、graph/capsule 无认证无隔离、capsule SQL 注入、JWT 默认密钥、dotenv 时序缺陷、compose 生产默认弱密钥 |
| P1 已确认/高确定性 | 9 | 固定默认邀请码、管理员密码入日志、弱随机源、注册/入伙无限流、签名密钥复用、签名链接无家庭归属、数据库非原子覆盖写、入伙删数据、**data.js 缺 baseVersion 静默覆盖（已修复）** |
| 潜在风险 | 5 | CORS 全开、Token 无吊销、内存限流可绕过、文件类型无内容校验、依赖声明缺失 |
| 需运行环境验证 | 3 | 公网网关 sharecode 是否兜底、多实例部署与否、Token 有效期策略（原 V-2 已由代码核查确认，见第 10 节） |

> **v2 修订说明**：第一阶段对 `graph`/`capsule` 的影响判断基于"接口对外暴露即高危"。第二阶段核查前端实际调用链后确认：`GraphPage.vue` 与 `CapsulePage.vue` **并不调用** `/api/graph`、`/api/capsule`，而是通过 `storage` 读写 `family_data`（经 `data.js` 的 `familyId` 隔离）。因此这两条旧接口的**现网直接影响面显著低于初判**，但接口仍无认证挂载、仍属应下线的攻击面。详见第 10 节。同时新增并修复了危害更高的 P0-7。

---

## 3. P0 — 已确认漏洞（阻止发布）

### P0-1　`graph` 路由完全无认证、无家庭隔离

- **文件**：`server/src/routes/graph.js`
- **位置/函数**：全部 5 个 handler —— `GET /members`、`GET /relationships`、`POST /members`、`POST /relationships`、`GET /full`
- **代码事实**：
  - 文件未导入 `authRequired`，也未调用 `router.use(authRequired)`，handler 内不读取 `req.user`。
  - 所有查询为全表扫描，例如 `db.exec('SELECT * FROM family_members')`、`SELECT r.*, m1.name ... FROM family_relationships r JOIN ...`，**无 `WHERE family_id = ?`**。
  - `app.js` 中以 `app.use('/api/graph', graphRoutes)` 挂载，无全局鉴权兜底。
- **根因**：架构上 `family_members` / `family_relationships` 表（`database.js` 的 `initDatabase`）**没有 `family_id` 字段**，无法按家庭过滤；路由层也未加认证。
- **影响**：任何未认证请求可**读取、新增**全实例所有家庭的成员与关系数据（家族成员姓名、生平、bio、头像等为敏感家族信息）。若前端 `graphApi` 仍在调用（见 V-2），则属活跃漏洞；即使前端不再调用，接口仍对外暴露。
- **修复建议**：
  1. 为两张表增加 `family_id INTEGER NOT NULL` 并编写数据迁移（依据现有归属关系回填）。
  2. `router.use(authRequired)` + 解析 `req.user.sub → family_id` 的中间件（复用 `data.js` 的 `requireFamily` 模式）。
  3. 所有 SELECT/INSERT 增加 `family_id` 约束；写入使用参数化查询（当前 `POST` 已用占位符，保持）。
  4. 补充越权测试：A 家庭 token 不能读写 B 家庭节点/边。

### P0-2　`capsule` 路由完全无认证、无家庭隔离

- **文件**：`server/src/routes/capsule.js`
- **位置/函数**：`POST /`、`GET /`、`POST /:id/unlock`
- **代码事实**：
  - 未导入/使用 `authRequired`；`GET /` 执行 `SELECT * FROM time_capsules ORDER BY created_at DESC`，返回**全表**胶囊。
  - `time_capsules` 表无 `family_id` 字段。
  - `POST /:id/unlock` 未校验调用者身份即可解锁任意胶囊并回传 `content`（胶囊留言正文）。
- **根因**：同 P0-1，数据模型缺失家庭维度 + 路由缺失认证。
- **影响**：任何未认证请求可**读取所有家庭的时光胶囊正文**（`to_person`、`content`、`media_url`、`unlock_date` 等高度私密内容），可**无条件创建**胶囊，可**解锁任意胶囊**。这与 README"时光胶囊端到端加密（未实现）"的现状叠加，私密内容以明文全量暴露。
- **修复建议**：
  1. `time_capsules` 增加 `family_id` 并迁移。
  2. 全路由 `authRequired` + `family_id` 过滤（含 `unlock`：`UPDATE ... WHERE id = ? AND family_id = ?`）。
  3. `unlock` 的时间校验保留，但须在鉴权与归属校验之后。
  4. 端到端加密按 ROADMAP 另立专项（本审计不展开）。

### P0-3　`capsule` 解锁接口存在 SQL 注入

- **文件**：`server/src/routes/capsule.js`
- **位置/函数**：`POST /:id/unlock`
- **代码事实**：
  ```js
  const { id } = req.params
  const result = db.exec(`SELECT * FROM time_capsules WHERE id = ${id}`)
  ...
  db.run(`UPDATE time_capsules SET is_unlocked = 1 WHERE id = ${id}`)
  ```
  `id` 来自 URL 路径参数，**未经数字校验、未参数化，直接字符串拼接进 SQL**。
- **根因**：使用 `db.exec`/`db.run` 拼接字符串而非 `prepare + bind`。注意同文件的 `checkCapsules()` 也拼接了 `unlock_date <= '${now}'`，但 `now` 由服务端生成，风险低。
- **影响**：攻击者可注入 SQL 改变查询语义。以 sql.js 的能力，注入可导致**绕过解锁时间限制**（如 `id = 1 OR 1=1`）、**读取任意表数据**（构造 UNION）、**越权更新其他记录**（`UPDATE ... WHERE id = ${id}` 拼接）。叠加 P0-2（无认证），无需任何凭据即可触发。严重性高。
- **修复建议**：
  1. `const id = Number(req.params.id); if (!Number.isInteger(id)) return 400`。
  2. 使用 `db.prepare('SELECT ... WHERE id = ? AND family_id = ?')` + `stmt.bind([id, familyId])`，全程禁止字符串拼接。
  3. 全局排查 `db.exec(\`...${...}\`)` 模式（本审计在 `database.js` 的 `createSeedCode`/`uniqueFamilyCode` 也见到拼接，但其输入为环境变量/内部生成，见 5.x）。

### P0-4　JWT 签名密钥存在硬编码默认值与不安全回退

- **文件**：`server/src/routes/auth.js`、`server/src/routes/upload.js`
- **位置/函数**：
  - `auth.js` 模块顶层：`const JWT_SECRET = process.env.JWT_SECRET || 'familyvault-dev-secret-change-me'`
  - `upload.js` 模块顶层：`const MEDIA_SECRET = process.env.JWT_SECRET || 'familyvault-dev-secret-change-me'`
- **代码事实**：两处均定义了公开可猜的回退密钥；`signToken()` 用它签发 JWT，`authRequired()` 用它验签；`MEDIA_SECRET` 复用了同一来源用于媒体链接签名。
- **根因**：以"开发便利"为由的默认值回退，且生产环境**无强制校验**——代码中没有任何 `if (NODE_ENV === 'production' && !process.env.JWT_SECRET) throw` 的启动门禁。
- **影响**：若部署未显式设置 `JWT_SECRET`，攻击者知悉该默认值即可**伪造任意用户（含 `role: 'admin'`）的 JWT**，完全绕过认证；同时可伪造媒体签名链接（见 P1-5）。这是认证体系的根信任崩塌。
- **修复建议**：
  1. 移除所有硬编码回退；模块加载即校验：生产环境缺失 `JWT_SECRET` 时抛错并拒绝启动。
  2. 密钥长度与熵校验（如 ≥32 字节随机）。
  3. 为媒体签名使用**独立密钥**（`MEDIA_SIGN_SECRET`），避免与 JWT 共用（密钥隔离）。
  4. 密钥仅从进程环境读取，禁止入库（当前做法正确，保持）。

### P0-5　`dotenv` 加载时序缺陷导致 `.env` 中的密钥在模块顶层读取时未就绪

- **文件**：`server/src/app.js`（连带 `auth.js`、`upload.js`）
- **位置/函数**：`app.js` 顶部 import 区与 `dotenv.config()`
  ```js
  import express from 'express'
  import cors from 'cors'
  import dotenv from 'dotenv'
  ...
  // Load environment variables
  dotenv.config()
  // Import routes
  import authRoutes from './routes/auth.js'
  import uploadRoutes from './routes/upload.js'
  ```
- **代码事实**：ES Module 的 `import` 是**静态提升并先于模块体语句求值**的。无论 `import` 语句写在文件何处，被导入模块（`auth.js`、`upload.js`）的顶层代码都会在 `app.js` 的 `dotenv.config()` **之前**执行。而这两个模块恰在顶层读取 `process.env.JWT_SECRET`（见 P0-4）。
- **根因**：依赖 `.env` 文件注入环境变量时，模块顶层读取发生在 `dotenv.config()` 之前。
- **影响（需区分部署方式）**：
  - **通过 `.env` 文件配置密钥**（README 本地开发流程 `cp .env.example .env`）→ `auth.js`/`upload.js` 顶层拿到的是 `undefined`，回退到 P0-4 的默认密钥。**即使 `.env` 里写了强 `JWT_SECRET` 也不生效**。
  - **通过进程环境变量注入**（`docker-compose.yml` 的 `environment:`、`ci.yml` 的 `export`）→ 启动时已有值，不受此缺陷影响。
  - 注：`database.js` 的 `seedInitialData` 在 `initDatabase()` 调用时（函数体内）读取 `ADMIN_PASSWORD` 等，晚于 `dotenv.config()`，**不受此问题影响**。
- **修复建议**：
  1. 使用 `node --env-file=.env` 启动（Node ≥20），或 `import 'dotenv/config'` 作为**第一条** import，确保其他模块求值前完成注入。
  2. 配合 P0-4 的启动门禁，使"密钥未生效"在启动时即失败，而非静默使用默认密钥。
  3. 为 `JWT_SECRET` 读取改为函数内惰性读取（首次签发时读），规避时序问题。

### P0-6　生产 compose 默认弱密钥与默认邀请码

- **文件**：`docker-compose.yml`、`.env.example`
- **代码事实**：
  - `docker-compose.yml`：`JWT_SECRET=${JWT_SECRET:-please-change-me-in-production}`、`INITIAL_INVITATION_CODE=${INITIAL_INVITATION_CODE:-FAMILY2026}`
  - `.env.example`：`JWT_SECRET=your_jwt_secret_change_this_in_production`、`INITIAL_INVITATION_CODE=FAMILY2026`
- **根因**：生产部署模板以可预测字符串作为默认值，且无强制改写机制。
- **影响**：按默认方式 `docker compose up -d` 部署的生产实例，其 JWT 密钥为公开值 → 与 P0-4 叠加，可伪造任意身份 token。默认邀请码允许陌生人自助注册（见 P1-1）。
- **修复建议**：
  1. 生产 compose 不提供 JWT 默认值的"可用回退"；改为留空 + 启动门禁报错，或在部署脚本中强制生成 `openssl rand -hex 32`。
  2. 默认邀请码改为"首次启动随机生成并打印日志"，或要求显式设置。

### P0-7　家庭切换导致旧家庭本地数据泄漏到新家庭（第二阶段新增，已修复）

- **文件/函数**：
  - `client/src/pages/AboutPage.vue` → `joinFamily()`
  - `client/src/utils/storage.js` → `hydrate()`、`syncNow()`、`getAll()`、`readMeta/writeMeta`
  - 关联：`server/src/routes/data.js` → `GET /`（已返回 `familyId`）
- **泄漏链路（已确认，代码事实）**：
  1. `joinFamily()` 调用 `familyAPI.join(code)`，服务端把当前用户 membership 切到目标家庭 B，前端拿到 `result.family`（含 `id`）。
  2. 随后调用 `storage.syncNow()` → `hydrate(true)`。
  3. 旧版 `hydrate()` 先以新家庭身份 `GET /api/data` 覆盖缓存，再把 `localOnly = 本地键 - 服务端键` 逐个 `push` 到服务端。
  4. 旧版本地缓存键统一为 `familyvault_<key>`、元数据统一为 `familyvault__sync_meta`，**没有 familyId 维度**；`hydrate()` 也忽略响应里的 `familyId`。
  5. 于是 A 家庭的 `family_members`、`time_capsules`、`interviewees`、`interview_sessions`、`memory_locations`、`heirlooms` 等本地独有键，在 B 家庭上下文中被判定为 localOnly 并**全量上传到 B**。
- **根因**：本地缓存与版本元数据缺少家庭归属标识；`hydrate` 把"本地有而服务端无"误判为"新设备首次上云"，在家庭切换语境下该假设不成立；`syncNow()` 被同时用于"普通刷新"与"切换后同步"两种语义。
- **影响**：产品核心承诺"家庭隔离、互不可见"在客户端被打破。A 的家庭图谱、胶囊、故事、采访记录、传家宝等敏感数据被写入 B 的家庭库，B 全体成员可见；且服务端 `data.js` 的写入按 token 对应的 familyId 落库，泄漏数据以 B 的合法数据形态持久化。结合账号切换（登出 A 登录 B，旧缓存未清理）存在同类风险。
- **修复方案（本次已实施）**：
  1. **按 familyId 命名空间隔离**：活动数据键 `familyvault_s_<familyId>_<key>`，元数据 `familyvault_sm_<familyId>`，当前作用域 `familyvault__active_family`；本地设备偏好仍用全局键，不参与隔离。
  2. **移除自动上传**：`hydrate()` 不再执行 localOnly 上传；本地独有数据只保留在当前作用域，仅在显式编辑（`set`）或调用方主动 `flushPending()` 时上传。
  3. **切换前冲刷**：`joinFamily()` 在 `familyAPI.join()` **之前**调用 `storage.flushPending()`，把 A 的未同步改动推到 A（此时 token 仍指向 A）。
  4. **以服务端 familyId 为准切换**：join 成功后调用 `storage.switchFamily(result.family.id)`，先归档旧作用域、取消待推送、再切换到 B 命名空间并只拉取。
  5. **归档而非删除**：家庭/账号变化时把旧作用域数据与版本元数据打包到 `familyvault__archive_<familyId>_<ts>`，保留唯一副本；活动缓存按设计清理，避免"为修泄漏而静默删除用户数据"。
  6. **退出/换账号防护**：`api.js` 的 `clearSession()`（登出与 401 均触发）调用 `storage.onSessionCleared()`；路由守卫比对缓存 user 与当前 user，不一致时先隔离再 hydrate。
- **验收**：新增 9 项自动化测试覆盖全部任务场景（见第 7.1 节），本地运行 **9/9 通过**；未伪造结果。

---

## 4. P1 — 已确认/高确定性问题

### P1-1　固定默认邀请码 `FAMILY2026`

- **文件/位置**：`database.js` → `createSeedCode()`：`(process.env.INITIAL_INVITATION_CODE || 'FAMILY2026').toUpperCase()`，固定 `max_uses = 50`。
- **根因**：默认邀请码硬编码且广泛使用（compose、env.example、代码三处一致）。
- **影响**：任何知道默认值的人可在未配置的环境用该码注册为 `member`。单独看需注册后才获得自己的家庭，危害有限；但与 P0-1/P0-2 叠加（无认证接口），注册并非访问他人数据的前提，问题主要在于**账户滥发**与**访问凭证可预测**。
- **建议**：默认随机生成；设置合理 `max_uses` 与过期时间；对邀请码校验加入失败限流。

### P1-2　首次部署管理员密码打印到日志

- **文件/位置**：`database.js` → `seedInitialData()`：未配置 `ADMIN_PASSWORD` 时随机生成，并 `console.log('密 码：' + adminPassword)`。
- **事实与评价**：代码**未硬编码真实密码**，随机生成符合"不泄露"要求，这一点是正确设计。但密码以明文进入标准输出。
- **影响**：若日志被集中采集/长期保留/权限过宽，存在泄露窗口。属设计权衡，非代码缺陷。
- **建议**：改为"仅首次写入受保护文件（权限 600）并提示路径"，或强制要求设置 `ADMIN_PASSWORD`；日志中只提示"已生成临时密码，请查看受保护文件"。**本项需产品负责人决策**（见第 8 节）。

### P1-3　邀请码与家庭码使用非密码学随机源

- **文件/位置**：
  - `auth.js` → `randomCode()`：`CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]`
  - `database.js` → `generateFamilyCode()`：同样使用 `Math.random()`
- **根因**：`Math.random()` 非 CSPRNG，输出在理论上可被预测。
- **影响**：邀请码（32 字符表、8 位）空间本身足够大（32⁸ ≈ 1.1×10¹²），**实际可预测性需运行环境验证**（需观测多个连续输出）。属于不安全实践，应替换。
- **建议**：改用 `crypto.randomInt()` 或 `crypto.randomBytes()` 生成，避免模偏置。

### P1-4　注册与加入家庭缺少暴力尝试防护

- **文件/位置**：
  - `auth.js` → `POST /register`：校验邀请码失败仅返回错误，**无失败计数/限流**。
  - `family.js` → `POST /join`：家庭邀请码错误同样无限流。
  - 对比：`login` 有 `failures` Map（IP+用户名，10 分钟 5 次），说明开发者具备防护意识但未覆盖注册/入伙路径。
- **根因**：限流中间件未全局化，仅登录接口实现。
- **影响**：可对邀请码进行在线暴力穷举（配合 P1-3 弱随机源风险上升），或批量注册滥用。
- **建议**：抽取统一的按 IP 限流中间件，覆盖 `register`、`join`、`invitation-codes`；生产环境前置网关限流。

### P1-5　媒体签名密钥与 JWT 签名密钥复用同一默认值

- **文件/位置**：`upload.js` → `const MEDIA_SECRET = process.env.JWT_SECRET || 'familyvault-dev-secret-change-me'`。
- **根因**：签名派生密钥与主认证密钥共用，且共用同一个硬编码回退。
- **影响**：（a）轮换 JWT 密钥会同时使所有既有媒体链接失效；（b）一旦默认回退生效（见 P0-5），攻击者可自行伪造媒体签名链接；（c）违反密钥职责分离原则。
- **建议**：引入独立 `MEDIA_SIGN_SECRET`，与 `JWT_SECRET` 分离，均强制无默认值。

### P1-6　媒体签名链接不含家庭归属校验（Bearer 特性）

- **文件/位置**：`upload.js` → `GET /:filename`：只要 `verifySignature()` 通过且文件在 `media_files` 登记，即返回文件，**未校验访问者的家庭/身份**。
- **事实与评价**：签名链接是典型的 bearer token 设计，`<img>` 无法携带认证头，属合理取舍。签名用 HMAC-SHA256 + `timingSafeEqual`，实现正确。
- **影响**：链接一旦泄露（聊天转发、日志、Referer），任何人在有效期内均可访问；因 P1-5，默认密钥下签名可被伪造。**是否接受该设计需负责人确认**（见第 8 节）。
- **建议**：缩短 TTL（当前 1 小时）、确保签名链接不写入日志/不外泄、密钥独立且强随机。

### P1-7　数据库全量覆盖写、非原子、无内建备份

- **文件/位置**：`database.js` → `saveDatabase()`：`db.export()` → `fs.writeFileSync(dbPath, buffer)`；`autoSave()` 每次修改后调用。
- **根因**：
  - 每次写入都**全量重写单个数据库文件**，无临时文件 + 原子 rename。
  - 无文件锁；多进程/多实例部署时最后写入者覆盖前者。
  - 无内建备份/恢复；唯一的云备份在前端 `cloud.js`（`saveCloudBackup`），依赖用户手动触发且需 WorkBuddy 登录。
- **影响**：进程在写文件中途异常退出（崩溃、容器被杀、磁盘满）可能导致**数据库文件损坏、数据全丢**；多实例部署会**静默丢写**。
- **需验证项**：是否实际多实例部署、是否有外部卷快照（compose 使用了 `familyvault-data` 卷但未配置备份策略）。
- **建议**：改为"写临时文件 → `fsync` → 原子 rename"，加写锁或单实例约束，落盘后定期快照备份；长期评估迁移 WAL 型引擎（`better-sqlite3`，**需新增依赖，本次不得安装，列为后续决策**）。

### P1-8　加入家庭时删除旧家庭数据

- **文件/位置**：`family.js` → `POST /join`：当用户旧家庭无其他成员（`otherCount === 0`）时执行
  ```js
  db.run('DELETE FROM family_data WHERE family_id = ?', [membership.family_id])
  db.run('DELETE FROM family_memberships WHERE family_id = ?', ...)
  db.run('DELETE FROM families WHERE id = ?', ...)
  ```
- **事实与评价**：有 `otherCount > 0` 保护，不会删除仍有其他成员的家庭，逻辑基本正确。
- **影响/风险**：单成员家庭的 `family_data` 被**永久删除且不可恢复**。若用户误操作（输错邀请码加入错误家庭），其原有家史数据直接丢失。另需注意：此删除**不覆盖** `family_members`、`time_capsules` 等无 `family_id` 的表（见 P0-1/2），会造成数据残留与归属错乱。
- **建议**：改为软删除或迁移数据而非直接 `DELETE`；加入二次确认与可撤销窗口；补齐 P0-1/2 的表结构后再统一处理。

### P1-9　data.js 缺少 baseVersion 时静默覆盖已存在记录（第二阶段新增，已修复）

- **文件/函数**：`server/src/routes/data.js` → `PUT /:key`
- **代码事实（旧版）**：冲突判定为 `if (current && baseVersion && baseVersion !== current.version)`。当客户端未携带 `baseVersion`（如 `syncAPI.uploadData`/`syncAllData` 不带该字段，或跨家庭误用 token 的写入）时，条件短路为 false，**直接覆盖**服务端已存在记录。
- **影响**：版本冲突保护形同虚设——任何不带版本的写入都能静默覆盖家庭共享数据；与 P0-7 叠加时，泄漏数据的落库也不会被版本机制拦下。
- **修复（本次已实施）**：抽出纯函数 `server/src/utils/dataGuard.js::isStaleWrite(current, baseVersion)`；判定改为"无已存在记录才允许写入；有记录但缺版本或版本过期一律 409"，并在 409 响应中返回 `reason: 'missing-base-version' | 'version-mismatch'` 便于定位。
- **验收**：服务端 6 项测试覆盖缺版本/过期/正确版本/首次写入及静态核查，**6/6 通过**。

---

## 5. 需运行环境验证的问题

| 编号 | 问题 | 为何需验证 | 验证方法 |
|------|------|-----------|----------|
| V-1 | 公网网关是否对所有 `/api` 强制 `sharecode` 校验 | README 提到托管网关有 sharecode 保护；仓库内无网关配置，无法判定它是否兜底了 graph/capsule 的无认证问题。即便存在，sharecode 在 README 中公开（`E62LSHXLJY`），**不足以作为真正的访问控制** | 在公网地址不带 sharecode 直接请求 `/api/graph/full`、`/api/capsule`，观察是否返回数据 |
| V-3 | 是否多实例/多进程部署 | 决定 P1-7 的并发覆盖写是否真实发生 | 检查部署编排、容器副本数、PM2 配置 |
| V-4 | Token 有效期 7 天是否可接受 | `auth.js` → `TOKEN_TTL = '7d'`，偏长；且无服务端吊销（`logout` 仅返回成功，客户端丢 token） | 由负责人按产品风险偏好决策 |

> 原 V-2（前端是否仍调用 graph/capsule）已由第二阶段代码核查**确认关闭**，结论见第 10.1 节。

---

## 6. 潜在风险（最佳实践缺口，暂不定级为已确认漏洞）

- **R-1 CORS 全开**：`app.js` → `app.use(cors())` 允许任意源。配合 P0-1/P0-2 的无认证 GET 接口，任意站点可在用户不知情时跨域读取家族数据。建议按白名单配置 `origin`。
- **R-2 Token 无吊销机制**：用户改密、被移出家庭、管理员禁用后，旧 JWT 在有效期内仍可用。建议引入 token 版本号或短期 token + refresh。
- **R-3 内存限流可绕过/失效**：`auth.js`、`interview.js`、`geo.js` 的限流均基于进程内 Map，重启清零、多实例不共享；`req.ip` 在反向代理后需正确配置 `trust proxy`。
- **R-4 上传文件类型无内容校验**：`upload.js` `resolveType()` 仅依据扩展名与客户端 `mimetype`，未做魔数（magic bytes）检测。虽有随机文件名、`X-Content-Type-Options: nosniff`、签名访问等缓解，仍建议增加内容嗅探。
- **R-5 依赖声明**：`whisperService.js` 使用 `form-data`，但 `server/package.json` 未直接声明（可能经 `axios` 提升可用）。建议在 server 依赖中显式声明，避免提升关系变化导致运行失败。**属可靠性问题，非安全问题。**
- **R-6 环境变量加载顺序**：见 P0-4/P0-5 说明；`dotenv.config()` 与模块顶层读取环境变量的组合是根因，需系统性修正。

---

## 7. 建议修复顺序与验收测试

### 修复顺序（按"阻断发布 → 纵深防御"）

1. **第一批（发布前必须，P0）**
   1. P0-3：修复 capsule SQL 注入（参数化 + 数字校验）。
   2. P0-4 / P0-5：移除 `JWT_SECRET` 默认值，强制环境注入；修正 dotenv 加载顺序（在导入任何依赖 env 的模块前 `dotenv.config()`，或改为集中配置模块）。
   3. P0-6：修正 compose 生产默认弱密钥。
   4. P0-1 / P0-2：graph、capsule 全路由加认证 + `family_id` 字段与过滤（含数据迁移）。
2. **第二批（发布前强烈建议，P1）**
   P1-4 注册/入伙限流、P1-3 密码学随机源、P1-5 密钥分离、P1-7 原子写与备份、P1-8 入伙数据保护。
3. **第三批（后续迭代）**
   P1-1 邀请码策略、P1-2 管理员密码交付方式、R-1~R-5 纵深防御、端到端加密（ROADMAP 专项）。

### 验收测试（修复后由 ChatGPT 复核）

| 编号 | 测试项 | 预期 |
|------|--------|------|
| T-1 | 未携带 token 请求 `/api/graph/*`、`/api/capsule/*` | 401 |
| T-2 | A 家庭 token 读取 B 家庭的成员/关系/胶囊 | 404 或空，且无任何 B 家庭字段 |
| T-3 | `POST /api/capsule/1%20OR%201=1/unlock` 等注入串 | 400，数据库完好 |
| T-4 | 未解锁胶囊传正确 id 提前解锁 | 400（时间校验生效） |
| T-5 | 清空环境启动服务 | 拒绝启动并明确报错（无默认密钥回退） |
| T-6 | 仅通过 `.env` 提供强 JWT_SECRET 启动，验证 token 用该密钥签发 | `jwt.verify` 用配置密钥通过、用默认密钥失败 |
| T-7 | 连续错误邀请码注册/入伙 | 达到阈值后 429 |
| T-8 | 生成 1000 个邀请码，检查分布与可预测性 | 无明显规律，使用 CSPRNG |
| T-9 | 模拟写入过程中 kill 进程，重启后库可打开、数据完整 | 数据库未损坏 |
| T-10 | 单成员用户携数据加入新家庭 | 原数据未静默丢失（迁移或需确认） |
| T-11 | 媒体签名链接伪造（默认密钥/改 exp） | 403，且签名密钥与 JWT 独立 |

> 上述 T-1~T-11 为**建议项，本次均未执行**，不构成"已通过"的证据。

### 7.1 第二阶段已执行的自动化测试（真实运行）

| 编号 | 测试项 | 结果 |
|------|--------|------|
| T-12 | 作用域键按 familyId 隔离 | 通过 |
| T-13 | A 家庭独有数据，B 家庭不收到（场景 1、2） | 通过 |
| T-14 | 加入 B 后 A 的数据不自动上传（场景 3） | 通过 |
| T-15 | B 原有数据保留（场景 4） | 通过 |
| T-16 | 旧家庭数据归档保留、不被静默删除（场景 5） | 通过 |
| T-17 | 退出 A 登录 B 不显示/上传 A 数据（场景 6） | 通过 |
| T-18 | 切换后刷新页面归属正确（场景 7） | 通过 |
| T-19 | 缺 baseVersion 拒绝覆盖 / 正确版本放行 / 首次写入放行 | 通过（服务端 6 项） |
| T-20 | SQLite 外键约束已启用（静态核查） | 通过 |

实际执行：**客户端 9/9、服务端 6/6**，合计 15 项全部通过。命令与文件见第 10.3 节。这些是单元测试；T-1~T-11 的端到端验收仍待执行。

---

## 8. 当前是否阻止正式发布 / 需用户决策事项

### 是否阻止发布：**是**

至少 P0-1 ~ P0-6 构成阻断性风险，其中 **P0-1/P0-2（家庭数据隔离缺失）直接违背产品核心承诺**，P0-3（SQL 注入）与 P0-4/P0-5（默认密钥 + dotenv 时序）可被低成本利用。在公网环境完成修复与 T-1~T-8 验收前，**不建议正式发布或公开展示真实家庭数据**。

### 需用户（产品负责人）/技术负责人决策

1. **数据模型改造范围**：是否接受为 5+ 张业务表新增 `family_id` 并做历史数据迁移（影响面较大，是修复 P0 的根本手段）。
2. **graph/capsule 接口存废**：经第二阶段核查，前端**已不再使用**这两条接口（见 10.1），建议**直接下线**；是否执行请负责人确认（本次未删除任何文件，故未实施）。
3. **网关 sharecode 的定位**：是否承认其只是"分享门槛"而非安全边界；在网关兜底未确认前，是否按"接口完全裸露"处理（V-1）。
4. **管理员密码交付方式**（P1-2）：日志打印 vs 受保护文件 vs 强制环境变量。
5. **媒体签名链接模型**（P1-6）：是否接受 bearer 链接设计，还是要求每次访问都做家庭鉴权（可能影响 `<img>` 直接展示）。
6. **数据库引擎**（P1-7）：是否允许后续引入 `better-sqlite3` 等依赖迁移到 WAL 模式（本次任务禁止新增依赖，故未实施）。
7. **Token 策略**（V-4）：7 天有效期 + 无吊销是否可接受，是否改为短期 token + refresh。

---

## 9. 合规声明

- 第一阶段**仅做只读审计**，未修改业务代码；第二阶段在独立分支 `fix/family-switch-data-leak` 上实施了 P0-7、P1-9 与外键启用的修复，**未修改 `main`、未删除任何文件、未安装依赖、未改动生产配置**。
- 未打印、提交或泄露任何真实密钥、密码或用户隐私；报告中出现的密钥字符串均为**仓库中公开的默认占位符**，用于证明漏洞存在，非生产秘密。
- 未编造任何测试结果：本次新增测试均在本地真实执行并记录结果（客户端 9/9、服务端 6/6 通过）；其余无法在当前环境验证的项目仍标注为"建议/需验证"。
- 报告严格区分"已确认漏洞""潜在风险""需运行环境验证"三类结论。
- 旧家庭数据的处理采用**归档保留**而非删除：活动缓存按设计清理，唯一副本保存在 `familyvault__archive_*`，符合"不删除用户数据"要求。

---

## 10. 第二阶段复核与整改记录

### 10.1 graph/capsule 影响修正与页面实际数据源

- **核查结论（代码事实）**：
  - `client/src/pages/GraphPage.vue`：通过 `storage.get(STORAGE_KEYS.FAMILY_MEMBERS)` 与 `storage.get(STORAGE_KEYS.FAMILY_RELATIONSHIPS)` 读取，写入走 `storage.set(...)`。
  - `client/src/pages/CapsulePage.vue`：通过 `storage.get(STORAGE_KEYS.TIME_CAPSULES)` 读取，`storage.set(...)` 写入。
  - 二者**均不调用** `/api/graph/*` 或 `/api/capsule/*`；当前前端 API 封装（`client/src/utils/api.js`）中也不存在 `graphApi`/`capsuleApi`。
  - 这些数据经 `storage.hydrate()` 从 `data.js` 的 `GET /api/data` 拉取，落库于 `family_data` 表，服务端按 `family_id` 过滤——即**实际生效的是有认证、有家庭隔离的 `family_data` 链路**。
- **对第一阶段结论的影响**：P0-1/P0-2 描述的"无认证无隔离"仍为**服务端代码事实**（接口仍挂载、仍可被直接请求），但"活跃漏洞面"判断需下修：前端正常业务流程不再经过这两条接口。故第一阶段"核心功能数据全量暴露"的表述对**现网前端路径**不完全成立，应理解为"残留的、可被直接调用的暴露面"。
- **旧接口下线评估**：
  - 建议：**直接下线**（从 `app.js` 移除 `graphRoutes`/`capsuleRoutes` 挂载，并移除对应路由文件）。理由：无前端调用者、无认证、无家庭隔离，`family_members`/`time_capsules` 等表现已由 `family_data` 正确承载，保留只有攻击面没有功能价值。
  - 约束：经核查 `interview.js`、`geo.js` 中可能存在对这些表/接口的引用路径，直接删除文件前需再做一次引用扫描；本次执行纪律为"不删除任何文件"，故**未实施删除**，仅给出建议，请负责人决策后另立任务。

### 10.2 SQLite 外键约束核查

- **核查结论**：第一阶段审计时 `server/src/models/database.js` 的 `getDatabase()` **未执行** `PRAGMA foreign_keys = ON`；表定义中虽有 `FOREIGN KEY` 声明（family_memberships、family_data、media_files、interview_sessions、messages 等），但 sql.js 默认 `foreign_keys = OFF`，这些约束**实际不生效**——孤儿数据、跨家庭引用、误删级联均不会被阻断。
- **本次修复**：在 `getDatabase()` 每次打开/创建连接后执行 `db.run('PRAGMA foreign_keys = ON')`（PRAGMA 不随库文件持久化，必须连接级设置）。
- **影响范围与注意**：启用后，任何违反外键的写入将被拒绝。历史库中若已存在孤儿行（例如 `family_data.family_id` 指向已删家庭），这些**存量行不会被自动清理**，但新写入受约束。第一阶段 P1-8（入伙时删除旧家庭数据）的删除顺序为 `family_data → family_memberships → families`，与外键依赖顺序一致，启用外键后该路径仍可正常执行。存量数据清洗建议另立任务。
- **验收**：服务端静态核查测试确认 `PRAGMA foreign_keys = ON` 存在，6/6 通过。

### 10.3 本次整改自动化测试汇总

| 测试文件 | 运行命令 | 结果 | 环境 |
|---|---|---|---|
| `client/tests/family-scope.test.mjs` | `node --test tests/family-scope.test.mjs` | **9/9 通过** | 本地 Node 22 + 内存 localStorage + mock fetch |
| `server/tests/data-guard.test.mjs` | `node --test tests/data-guard.test.mjs` | **6/6 通过** | 本地 Node 22，导入真实 `dataGuard.js` + 静态核查源文件 |

覆盖的任务要求场景：A/B 家庭独有数据隔离、加入 B 后 B 不收到 A 数据、A 数据不自动上传、B 原有数据保留、旧家庭数据归档保留、退出 A 登录 B 不残留、切换后刷新归属正确；附加同家庭正常编辑仍可同步。

> 说明：测试为 Node 单元测试（纯逻辑 + 注入式 mock），**未做浏览器端到端 E2E**、未连接线上服务。E2E 验证建议由负责人在测试环境按第 7 节 T-12~T-18 执行。

### 10.4 尚未解决 / 需后续决策的风险

1. **P0-1~P0-6 仍未修复**：本次仅处理家庭切换泄漏（P0-7）、baseVersion 覆盖（P1-9）与外键启用；JWT 默认密钥、dotenv 时序、capsule SQL 注入、compose 弱密钥、graph/capsule 无认证挂载等仍待另立任务修复。
2. **旧 graph/capsule 接口未删除**：建议下线但未实施（执行纪律限制），需负责人确认后执行。
3. **归档数据的恢复入口未实现**：本次实现了归档保留，但未提供 UI 让用户查看/恢复归档快照；`getScopeSnapshot`/`listArchives` 已预留接口，恢复功能需后续设计。
4. **存量孤儿数据未清洗**：启用外键前的历史数据若有违反约束的存量行，需专门迁移任务处理。
5. **E2E 未执行**：受当前环境限制仅做单元测试，上线前需在测试环境完成端到端验证。
6. **多实例部署下的本地缓存隔离**：本次方案针对单设备 localStorage；多设备/多实例场景下的缓存一致性仍需结合 V-3 验证。

---

*报告完 — WorkBuddy · 2026-12-17（v2 第二阶段修订）*

---

## 11. 后续轮次修复状态（第六轮更新）

第一阶段审计中的 P0/P1 项已在后续独立分支/PR 中陆续整改，均有对应自动化测试；**本节仅同步状态，不替代代码与测试证据**：

- **P0-1 / P0-2**（graph/capsule 旧接口无认证、无家庭隔离、SQL 注入）：第六轮已将 `server/src/routes/graph.js`、`capsule.js` 改为 410 Gone 下线 stub（不导入数据库、不执行 SQL、不注册定时任务），客户端移除旧 API 封装；测试见 `server/tests/security-config.test.mjs`。
- **P0-3**（JWT 默认密钥）与 **P0-5**（dotenv 加载时序）：新增 `server/src/config/env.js` 作为前置 side-effect 加载 dotenv；生产环境 `JWT_SECRET` 缺失/弱密钥/占位值直接拒绝启动；开发环境使用进程内随机临时密钥，不再回退公开默认值。
- **P0-4 / P0-6**（媒体签名密钥复用、docker-compose 弱密钥）：`MEDIA_SECRET` 生产必填强密钥且不得与 `JWT_SECRET` 相同；`docker-compose.yml` 改为 `${JWT_SECRET:?...}` / `${MEDIA_SECRET:?...}` 必填无默认值；`/sign` 等媒体路径改为绑定家庭+用户的签名并校验当前 membership。
- **P0-7**（家庭切换数据泄漏）、**P1-1~P1-3**（归档删除旧数据、家庭作用域缓存等）：见 PR #2 第二至五轮整改章节与 `family-join.test.mjs`、`family-scope.test.mjs`、`session-isolation.test.mjs`、`persistence-failure.test.mjs`。
- **P1-4~P1-9**（固定邀请码、弱随机、限流、媒体归档完整性、非原子写盘、baseVersion 等）：固定邀请码/管理员默认密码/弱随机已改用 `crypto.randomInt`/`randomBytes`；数据落盘改为临时文件+fsync+`.bak`+原子 rename 的持久化边界；媒体完整性与归档清单见 `MEDIA_ARCHIVE_INTEGRITY_ASSESSMENT.md` 第 6 节。
- **仍未解决**：多实例共享上传目录/数据库一致性、邀请码注册与入伙的分布式限流、历史媒体文件的回溯哈希与离线二进制备份等，需后续任务处理。
