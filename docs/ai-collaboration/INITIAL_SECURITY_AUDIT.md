# FamilyVault 初始安全审计报告

| 项目 | 内容 |
|------|------|
| 仓库 | https://github.com/XiaoJiao-07/FamilyVault |
| 目标分支 | `main`（基线提交 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507`） |
| 任务 | 第一阶段安全审计与代码核查（P0） |
| 委托方 | ChatGPT（技术负责人） / 用户（产品负责人） |
| 执行方 | WorkBuddy（开发执行者） |
| 审计日期 | 2026-12-17 |
| 报告性质 | **纯静态代码审计**，未运行服务、未发起网络请求、未使用任何真实凭据 |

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
| P0 已确认 | 6 | graph/capsule 无认证无隔离、capsule SQL 注入、JWT 默认密钥、dotenv 时序缺陷、compose 生产默认弱密钥 |
| P1 已确认/高确定性 | 8 | 固定默认邀请码、管理员密码入日志、弱随机源、注册/入伙无限流、签名密钥复用、签名链接无家庭归属、数据库非原子覆盖写、入伙删数据 |
| 潜在风险 | 5 | CORS 全开、Token 无吊销、内存限流可绕过、文件类型无内容校验、依赖声明缺失 |
| 需运行环境验证 | 4 | 公网网关 sharecode 是否兜底、前端是否仍调用这两条链路、多实例部署与否、Token 有效期策略 |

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
  3. 全局排查 `db.exec(\`...\${...}\`)` 模式（本审计在 `database.js` 的 `createSeedCode`/`uniqueFamilyCode` 也见到拼接，但其输入为环境变量/内部生成，见 5.x）。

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

---

## 5. 需运行环境验证的问题

| 编号 | 问题 | 为何需验证 | 验证方法 |
|------|------|-----------|----------|
| V-1 | 公网网关是否对所有 `/api` 强制 `sharecode` 校验 | README 提到托管网关有 sharecode 保护；仓库内无网关配置，无法判定它是否兜底了 graph/capsule 的无认证问题。即便存在，sharecode 在 README 中公开（`E62LSHXLJY`），**不足以作为真正的访问控制** | 在公网地址不带 sharecode 直接请求 `/api/graph/full`、`/api/capsule`，观察是否返回数据 |
| V-2 | 前端是否仍调用 `graphApi`/`capsuleApi` | `client/src/services/api.js` 定义了这些接口且**无 token 注入拦截器**；但页面（GraphPage/CapsulePage）可能已改用本地/家庭数据。影响"漏洞是否被前端活跃使用"，不影响漏洞本身成立 | 全局搜索页面中对 `graphApi`/`capsuleApi` 的引用；抓包观察实际请求 |
| V-3 | 是否多实例/多进程部署 | 决定 P1-7 的并发覆盖写是否真实发生 | 检查部署编排、容器副本数、PM2 配置 |
| V-4 | Token 有效期 7 天是否可接受 | `auth.js` → `TOKEN_TTL = '7d'`，偏长；且无服务端吊销（`logout` 仅返回成功，客户端丢 token） | 由负责人按产品风险偏好决策 |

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

> 上述测试为**建议项，本次均未执行**，不构成"已通过"的证据。

---

## 8. 当前是否阻止正式发布 / 需用户决策事项

### 是否阻止发布：**是**

至少 P0-1 ~ P0-6 构成阻断性风险，其中 **P0-1/P0-2（家庭数据隔离缺失）直接违背产品核心承诺**，P0-3（SQL 注入）与 P0-4/P0-5（默认密钥 + dotenv 时序）可被低成本利用。在公网环境完成修复与 T-1~T-8 验收前，**不建议正式发布或公开展示真实家庭数据**。

### 需用户（产品负责人）/技术负责人决策

1. **数据模型改造范围**：是否接受为 5+ 张业务表新增 `family_id` 并做历史数据迁移（影响面较大，是修复 P0 的根本手段）。
2. **graph/capsule 接口存废**：若前端已不再使用这两条服务端接口，是选择**直接下线**（最快消除暴露面）还是**补齐鉴权后保留**。需负责人确认前端实际使用状态（V-2）。
3. **网关 sharecode 的定位**：是否承认其只是"分享门槛"而非安全边界；在网关兜底未确认前，是否按"接口完全裸露"处理（V-1）。
4. **管理员密码交付方式**（P1-2）：日志打印 vs 受保护文件 vs 强制环境变量。
5. **媒体签名链接模型**（P1-6）：是否接受 bearer 链接设计，还是要求每次访问都做家庭鉴权（可能影响 `<img>` 直接展示）。
6. **数据库引擎**（P1-7）：是否允许后续引入 `better-sqlite3` 等依赖迁移到 WAL 模式（本次任务禁止新增依赖，故未实施）。
7. **Token 策略**（V-4）：7 天有效期 + 无吊销是否可接受，是否改为短期 token + refresh。

---

## 9. 合规声明

- 本次**仅做只读审计**，未修改任何业务代码、未删除任何文件、未修改 `main` 分支、未安装依赖、未改动生产配置。
- 未打印、提交或泄露任何真实密钥、密码或用户隐私；报告中出现的密钥字符串均为**仓库中公开的默认占位符**，用于证明漏洞存在，非生产秘密。
- 未编造任何测试结果；所有验证项均标注为"建议/需验证"。
- 报告严格区分"已确认漏洞""潜在风险""需运行环境验证"三类结论。

---

*报告完 — WorkBuddy · 2026-12-17*
