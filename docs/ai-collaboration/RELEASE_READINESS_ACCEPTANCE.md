# 第九阶段：正式发布前验收（Release Readiness）记录

分支：`fix/family-switch-data-leak` → PR #2；`main` 未修改、PR 未合并。所有测试使用系统临时目录、临时 SQLite 与临时媒体目录，不触碰生产数据/媒体文件；未提交任何 PAT、密码或密钥。

## 1. 验收范围与结果总览

| 任务 | 交付 | 结果 |
|---|---|---|
| 任务一：真实浏览器 E2E | `e2e/release-browser-e2e.test.mjs`（Playwright + 真实生产服务端 + 构建后的真实前端） | 6/6 通过 |
| 任务二：媒体端到端验收 | `server/tests/release-media-e2e.test.mjs` | 2/2 通过（覆盖全部 7 项子场景） |
| 任务三：持久化故障注入 | `server/tests/release-persistence-failure.test.mjs`、`server/tests/release-restart-recovery.test.mjs` | 6/6 + 1/1 通过 |
| 任务四：发布运行手册 | `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 已交付 |
| 回归 | 服务端既有 + 新增测试、客户端测试 | 服务端 106/106、客户端 37/37 |

CI 新增步骤：`npx playwright install --with-deps chromium` 与 `node --test e2e/release-browser-e2e.test.mjs`；根 `package.json`/`package-lock.json` 将 `playwright@1.66.1` 声明为 devDependency（`npm ci` 可复现）。

## 2. 任务一：真实浏览器 E2E

测试方式：启动真实 Express 服务（`NODE_ENV=production`，随机端口）并托管构建后的 `client/dist`，使用 Playwright 驱动真实 Chromium 内核浏览器（本地 Windows 使用已安装 Edge，Linux CI 使用 Playwright Chromium），通过真实页面操作、真实网络请求与 localStorage 检查验证：

1. **A 家庭未同步数据时切换到 B**：在 A 页面添加传家宝，网络层持有 `PUT /api/data/heirlooms` 使其保持未同步；点击加入 B。确认旧上传未完成前 UI 不切到 B；释放后旧数据先以 A 的 `expectedFamilyId` 落盘到 A，`/api/family/join` 200 后才切到 B；服务端 `family_data(A)`、membership(B)、`family_join_archives` 快照均含该数据；本地活动作用域为 B、A 活动键清理、仅保留含旧数据的本地归档、B 作用域不含 A 数据。
2. **A 退出登录后 B 登录**：退出后活动家庭键与 token 清理、A 作用域归档；B 登录后 UI 与页面只显示 B 数据，不出现 A 的文案；A 本地归档仍保留。
3. **归档失败时阻断切换**：页面内让 `familyvault__archive_*` 写入抛 `QuotaExceededError`；加入确认后提示“本地归档旧家庭数据失败”，停留原页、UI 仍为 A；服务端未调用 join、membership 仍 A、无归档记录、A 数据仍在且 B 数据为空。
4. **页面刷新后家庭作用域恢复**：刷新前后均恢复当前家庭作用域与数据；加入 B（真实 reload）后作用域稳定为 B，无 A 活动作用域且不显示 A 数据。
5. **localStorage 空间不足**：退出时所有 `familyvault_` 写入抛配额错误，进入 `/isolation-failure` 隔离阻断页（`archive-failed`），旧家庭活动键与旧数据仍保留、token 已清、无 B 作用域；刷新后仍阻断；释放空间后点击重试归档恢复，跳转登录页并生成旧家庭归档。
6. **两个家庭数据完全隔离**：同键不同数据在本地作用域、UI、API 读写三处均不串；A token 携带 B 的 `expectedFamilyId` 写 B 数据被 409 `family-scope-mismatch` 拒绝，B 数据未被污染；B 登录后只看到 B 数据。

### 真实浏览器发现并修复的缺陷

首次运行时用例 2/6 暴露：`client/src/App.vue` 原使用 `<keep-alive>` 包裹 `<component :key="route.path" />`。A 退出后 B 登录进入同一路径 `/` 时，首页复用旧账号的页面实例，`onMounted` 不再执行，首页仍显示 A 的 `当前用户`（跨账号 UI 数据泄漏）。

修复：
- `App.vue` 移除 `<keep-alive>`，改为 `<component :is="Component" :key="route.fullPath" />`，每次进入路由重新挂载页面并按当前 localStorage 作用域初始化；
- `MapPage.vue` 移除 `onActivated` 逻辑，在 `onMounted` 初始化后调用 `focusFromQuery()` 保留 `/map?focus=<id>` 行为；
- `ArchivePage.vue`/`GraphPage.vue` 移除依赖 keep-alive 的 `onActivated` 刷新逻辑，保留 `onMounted` 加载。

## 3. 任务二：媒体端到端验收

`release-media-e2e.test.mjs` 使用真实 PNG 字节、真实服务进程、临时 `UPLOAD_DIR`/`MEDIA_BACKUP_DIR`：

- 上传/下载与 SHA-256：上传返回 `sha256/size/kind/mimeType/familyId/url`；签名 URL 下载字节一致，响应头 `x-media-sha256`、`x-media-integrity: verified`、`content-type` 正确；`integrity` 汇总 `ok`。
- 媒体备份/恢复：`POST /api/upload/backup` 在 `<familyId>/<sha256>/<filename>` 创建真实副本并校验，源文件只读未被移动/删除；删除源文件后 `integrity` 报 `missing`、下载 404；`POST /api/upload/restore` 从备份恢复并保持备份不变。
- 缺失/损坏：同长度篡改 1 字节后 `integrity` 报 `hash-mismatch`，下载 409 `media-integrity-failed`；再次 backup 409 `source-hash-mismatch` 且不覆盖已有正确备份；restore 409 `restore-target-conflict` 不覆盖损坏目标；将损坏目标重命名为 `.corrupt-evidence` 证据后 restore 200 恢复；篡改备份后 restore 409 `backup-hash-mismatch` 且不写目标，修复备份后恢复成功；伪造 PNG 被 415 `media-type-mismatch` 拒绝且上传目录不增加文件；跨家庭总数不串。
- 签名 URL 与跨家庭拒绝：有效签名可下载；篡改 `s`/`f` 或过期（TTL 30ms）返回 403 `media-link-invalid`；B 对 A 文件名 `/sign` 返回空、DELETE 404 且文件未动、B `/restore` 不影响 A；无签名 403；A 加入 B 后旧签名 URL 403 `media-family-membership-required`，A 原文件与备份保持完整。

## 4. 任务三：持久化故障注入

- `release-persistence-failure.test.mjs`（6 项）：通过 `createDataRouter({ getDatabase, persistenceOptions: { save } })` 在 HTTP 层注入故障，覆盖磁盘写入失败（`writeSync ENOSPC`）、临时文件写入失败（`openSync EACCES`）、正式文件 rename 失败（`EPERM`）、`.bak.tmp-` 写失败、`.bak` rename 失败（`EIO`）、故障修复后重试。每项验证：注入失败抛错；`PUT /api/data/:key` 返回 503 `persistence-failed` 且 `restored:true/degraded:false`、`retryable:true`；内存版本保持旧值；正式文件与 `.bak` 保持基线；无临时文件残留；用 sql.js 直接读取磁盘内容与内存一致（无假成功、无内存/磁盘分裂）；修复后写入成功且磁盘/内存/新连接一致。
- `release-restart-recovery.test.mjs`（1 项）：真实子进程启动 `startServer(0)`；进程 1 写入 v1 后停止；独立子进程注入写盘失败尝试写 v2 返回 503 且磁盘仍为 v1；进程 2 重启后登录读到 v1（失败写入未泄漏），随后写入 v2 成功；再次停止后磁盘为 v2，`.bak` 可打开且为 v1，无临时文件残留。

## 5. 任务四：发布运行手册

`docs/RELEASE_OPERATIONS_RUNBOOK.md` 包含：完整环境变量清单（含默认值/必填/敏感说明）、Docker 与本地首次部署步骤、数据库自动迁移与显式历史媒体回填步骤/退出码、媒体备份与恢复步骤及故障处置、`JWT_SECRET`/`MEDIA_SECRET`/管理员密码/邀请码/API Key 轮换流程、版本回滚流程、隔离环境灾难恢复演练流程与发布前检查清单。`server/.env.example` 同步补全并移除已无代码引用的 `CAPSULE_CHECK_INTERVAL`；README 增加手册入口。

## 6. 未覆盖风险与后续建议

- 浏览器 E2E 仅覆盖核心 Chromium 内核（本地 Edge / CI Playwright Chromium），未覆盖 Firefox/Safari、真机移动端、PWA 离线与视觉回归。
- localStorage 配额不足/归档失败通过页面内覆写 `Storage.prototype.setItem` 模拟；未覆盖所有浏览器底层配额驱逐策略。
- 持久化与媒体故障注入均在隔离进程/临时目录完成，未在生产或真实磁盘故障下演练；SQLite 单文件 + 同步整库快照写入在大库/高并发下可能阻塞，仍无多实例/对象存储一致性方案。
- 媒体备份需手动/调度触发，无内置保留期与异地复制；数据库 `.bak` 仅保留上一代，灾难恢复依赖运维离线快照。
- 历史缺失/大小不一致的媒体文件仍无法回填 SHA-256，会按设计阻断家庭切换，需人工修复源文件或从离线副本补齐后重跑维护任务；已有非空 SHA-256 不做二次复核。
- 管理员改密暂无在线接口，密钥/密码轮换与回滚流程需运维按手册执行；未做生产压测与长时间稳定性测试。

---

# 第十阶段：Staging 部署验收与运维修复（2026-12-18）

分支：`fix/family-switch-data-leak` → PR #2；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 未合并。所有 Staging 与迁移演练均在系统临时目录副本中执行，未访问/删除/覆盖/迁移生产数据库与生产媒体。下表逐项标记：**通过 / 失败 / 未覆盖**。

## 1. 逐项验收结果

| 项目 | 状态 | 证据与说明 |
|---|---|---|
| 提供可重复执行的 Staging 部署脚本 | 通过 | `scripts/staging.mjs`（`init/start/health/stop/status/clean`）与 `scripts/staging-acceptance.mjs`；`package.json` 提供 `staging`、`staging:acceptance` |
| 独立 SQLite / uploads / media-archive / JWT_SECRET / MEDIA_SECRET | 通过 | 每次在系统临时目录创建唯一 `familyvault-staging-*` root；acceptance 步骤 1 校验路径互不重叠、两密钥独立且长度 ≥64 hex、互不相同；state 文件 0600；不读取仓库 `.env`，子进程环境显式覆盖并剥离外层同名变量 |
| 启动前路径检查，拒绝生产数据库/生产媒体目录 | 通过 | 校验 root 必须位于系统临时目录、前缀匹配、含创建标记且 state token 一致；拒绝仓库 `data/`、`/app/data`、`PRODUCTION_*` 及当前 `DATABASE_PATH`/`UPLOAD_DIR`/`MEDIA_BACKUP_DIR` 指向目录；acceptance 步骤 1 实测 4/4 生产/仓库路径被拒绝，`clean` 对仓库路径被拒绝 |
| 提供 start / health / stop / clean 操作 | 通过 | 实测 CLI：`STAGING_HEALTH=ok`、`STAGING_STOPPED=true`、`STAGING_CLEANED=true`、清理后 `ROOT_EXISTS_AFTER_CLEAN=no`；健康检查另实测 `curl -sf $STAGING_URL/api/health` 返回 `{"status":"ok",...}`，管理员 `curl` 登录/`/api/family` 成功 |
| 清理仅删除本次创建的临时目录、禁止模糊路径删除 | 通过 | `cleanStaging` 校验系统临时目录 + `familyvault-staging-` 前缀 + 创建标记/ token + 拒绝通配符路径，先停止记录进程再对精确路径 `fs.rmSync`；acceptance 步骤 10 用无标记临时目录 `not-a-staging-dir-*` 实测被拒绝且未删除 |
| Staging 实际执行：首次初始化 | 通过 | acceptance 步骤 2：启动后 `api/health` ok、数据库文件存在（159744 字节）、日志含首次初始化完成、管理员登录并读取家庭/邀请码成功 |
| Staging 实际执行：注册与登录 | 通过 | 步骤 3：使用初始邀请码注册 A/B 两个账号，家庭 ID 不同（2/3），重新登录并校验 `/api/auth/me` |
| Staging 实际执行：家庭切换 | 通过 | 步骤 4：A 写入数据后加入 B（`confirmArchive:true`），A 家庭切换为 B，读到 B 数据且读不到 A 旧数据，`/api/family/archives` 存在 A→B 归档记录（dataCount≥1） |
| Staging 实际执行：媒体上传和恢复 | 通过 | 步骤 5：真实 PNG 上传（SHA-256 `431ced69…`）、签名 URL 下载校验、`POST /api/upload/backup` 生成真实副本；删除 staging 源文件后完整性报 `missing`、下载 404；`POST /api/upload/restore` 恢复成功，字节与备份/SHA-256 一致 |
| Staging 实际执行：数据库重启恢复 | 通过 | 步骤 6：stop 后健康检查失败；重启同一数据目录（pid 254860→245880），重新登录，家庭数据仍在，完整性 `integrityFailed=0`，重新签发签名 URL 下载 SHA-256 一致 |
| Staging 实际执行：发布版本升级与回滚演练 | 通过 | 步骤 7：复制独立 release v2 目录并切换启动（`initial-…` → `upgrade-v2-…`），既有数据/媒体保留，写入升级后标记数据成功；步骤 8：切回 release v1 启动，升级后标记数据仍兼容可读、完整性通过；步骤 9：从升级前快照恢复 `database.sqlite`+`uploads`+`media-archive` 并启动 v1，升级后标记回退、既有数据与媒体/SHA-256 一致 |
| Staging 一键验收全流程 | 通过 | `npm run staging:acceptance` 真实输出 10/10 `[PASS]`，`STAGING_ACCEPTANCE_RESULT={"ok":true,...}`，耗时约 5.4s；CI 新增步骤 `Staging 部署验收（隔离环境）` 执行同一命令 |
| Docker Compose Staging 配置/实际执行 | 未覆盖 | 本阶段选择交付脚本式 Staging（满足“脚本或 Compose 配置”）；当前本地与 CI 环境未安装 Docker，未实际执行 `docker compose` 命令；已按 `docker-compose.yml` 实际变量静态核对并修正手册中的 `--env-file server/.env` / 根目录 `.env` 加载说明 |
| 手册：历史媒体迁移预检复制 database.sqlite + uploads + media-archive 并只操作副本 | 通过 | 手册已改为 `mktemp` 副本目录 + 同时复制三目录；实测在隔离 fixture 执行预检命令：退出码 0、`summary.updated=1`、`failed=0`；原 fixture 数据库 `sha256` 仍为 NULL，预检副本更新为真实 SHA-256 `431ced69…`；临时副本已按精确路径清理 |
| 手册：明确 Docker Compose 环境变量加载（`--env-file server/.env` 或根 `.env`） | 通过（文档/静态） | 第 1.1 节与 2.1/5.1/6 节明确 Compose 默认读项目根 `.env`、或使用 `--env-file server/.env`，并说明仅 `environment:` 列出的变量进入容器；shell 变量优先；未安装 Docker，未做容器实跑（见“未覆盖”） |
| 手册：不同部署模式 `.env` 读取位置 | 通过（文档/代码核对） | 第 1.1 节按 `config/env.js` 实际加载顺序列出：仓库根启动读 `<repo>/.env` + `server/.env`；`cd server` 启动只读 `server/.env`；Docker Compose 走插值环境；Staging 脚本显式注入独立环境；进程环境变量优先 |
| 手册：示例命令可执行性检查 | 部分通过（未覆盖项已标明） | 已实际执行验证：Staging init/start/health/status/stop/clean、`curl /api/health`、`curl /api/auth/login`、`curl /api/family`、历史媒体预检命令（隔离 fixture）及 `npm run staging:acceptance`；Docker 命令因环境无 Docker 未执行，仅静态核对 |
| 迁移加固：同一文件句柄完成检查与 SHA-256 | 通过 | `mediaHashMigration.js` 单个 `openSync` 句柄上执行 `fstat` 与分块读取计算哈希，读取结束再次 `fstat`；新增测试断言目标文件 `openCount=1`、`fstatCount≥2`、`readCount≥1`、`closeCount=1` |
| 迁移加固：fstat 核对身份、大小与元数据 | 通过 | 核对 `dev/ino/mode/size/mtimeMs/ctimeMs/birthtimeMs`；lstat 与 fstat 身份/大小不一致拒绝回填（`source-changed`） |
| 迁移加固：拒绝符号链接与非普通文件 | 通过 | 新增符号链接测试（Windows 无文件符号链接权限时使用目录 junction，lstat 同样识别为符号链接；CI Linux 使用真实符号链接）断言 `symlink-rejected`、不写哈希、不删链接/目标；既有目录测试仍断言 `not-regular-file` |
| 迁移加固：文件在检查或读取期间变化时拒绝回填 | 通过 | 新增 3 项测试：lstat 后 open 前被替换（识别身份变化）、读取期间变长、读取期间同长度改写（读取后 fstat 元数据变化），均返回 409 `source-changed`、不写哈希、不改数据库 |
| 迁移加固：读取失败 | 通过 | 新增 `readSync` 注入 EIO 测试：返回 503 `source-unreadable`、关闭句柄、数据库不修改；既有 `openSync` 失败测试仍通过 |
| 迁移加固：保持已有非空 SHA-256 不覆盖、幂等、写盘失败完整回滚 | 通过 | 既有 `media-hash-migration.test.mjs`（8 项）与 `media-switch-compat.test.mjs`（3 项）全部通过；候选查询与 UPDATE 双重保护、事务与 `runPersistedMutation` 回滚逻辑未弱化 |
| 新增测试覆盖文件替换/读取失败/大小变化/符号链接/正常迁移 | 通过 | `server/tests/media-hash-migration-hardening.test.mjs` 6/6 通过；服务端全量 112/112 通过 |
| 仅在 PR 分支修改；不改 main、不合并 PR | 通过 | 提交仅推送 `fix/family-switch-data-leak`；验证 `main` 仍为 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507`，PR #2 `open`/`merged: false` |
| 不访问/删除/覆盖/迁移生产数据库与生产媒体 | 通过 | 所有 Staging、迁移预检、测试仅使用系统临时目录与隔离副本；未对仓库/生产 `data/` 执行写操作；未提交密钥/PAT/密码 |

## 2. 实际执行命令与真实输出摘要

```bash
# Staging 生命周期（真实输出摘录）
node scripts/staging.mjs init
# STAGING_ROOT=<系统临时目录>/familyvault-staging-*
# STAGING_HEALTH=ok / STAGING_STOPPED=true / STAGING_CLEANED=true
# ROOT_EXISTS_AFTER_CLEAN=no

# Staging 全流程验收（10/10 PASS）
npm run staging:acceptance
# [PASS] 1..10 全部通过；STAGING_ACCEPTANCE_RESULT={"ok":true,...,"durationMs":~5406}

# 历史媒体迁移预检（隔离 fixture，只操作副本）
# PREFLIGHT 副本执行 backfill-media-hashes.js → exit=0, updated=1, failed=0
# 原 fixture DB legacy sha256 仍为 null；预检副本更新为真实 SHA-256（431ced69…）

# 单元/集成/E2E（本地真实结果）
node --test server/tests/*.test.mjs   # tests 112 / pass 112 / fail 0
node --test client/tests/*.test.mjs   # tests 37 / pass 37 / fail 0
node --test e2e/release-browser-e2e.test.mjs  # tests 6 / pass 6 / fail 0
```

## 3. 仍未覆盖 / 环境限制

- **Docker Compose 实跑未覆盖**：本地与 CI 环境没有 Docker daemon，未执行 `docker compose up`/镜像构建；已保证 Compose 文件与手册变量说明一致，Staging 路径通过脚本实跑验证。正式发布前应在有 Docker 的主机按手册方式 A/B 至少执行一次 `docker compose config` 与容器启动验证。
- **升级/回滚演练为同源码多 release 目录**：升级演练基于从当前工作树复制的独立 release 目录与真实数据/媒体快照，未覆盖跨大版本 schema 变更；数据库回滚依赖升级前 `database.sqlite`+`uploads`+`media-archive` 同步快照，`.bak` 仍仅保留上一代。
- **Windows 符号链接**：本地 Windows 无文件符号链接权限时测试改用目录 junction 验证拒绝逻辑；CI Linux 使用真实符号链接。未在 macOS 上执行。
- **Staging 验收仅 API/进程级**：真实浏览器 UI 的 E2E 由独立 CI 步骤覆盖，Staging 脚本自身不启动浏览器。
- **并发/性能/长期运行**：未做生产负载、长时间稳定性或真实磁盘故障注入；SQLite 单文件同步快照与多实例一致性的架构限制仍在。
- **备份保留/异地**：媒体备份与离线快照仍由运维按手册调度，无内置自动保留期/异地复制；管理员改密暂无在线接口。

---

# 第十一阶段：Staging 进程安全与升级兼容性补强（2026-12-18）

分支：`fix/family-switch-data-leak` → PR #2；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 未合并。所有测试、升级验收与进程身份测试均只使用系统临时目录、隔离 fixture 与测试自行启动的子进程；未操作生产数据库、生产媒体或真实用户进程；未提交任何 PAT/密码/密钥。下表逐项标记：**通过 / 失败 / 未覆盖**。

## 1. 逐项验收结果

| 项目 | 状态 | 证据与说明 |
|---|---|---|
| P0：修复 Staging PID 误杀风险 | 通过 | `scripts/staging.mjs` 新增可验证进程身份与 fail-closed 停止/清理逻辑；旧版 `stopStaging` 仅凭 PID 存活即发送信号的问题已移除 |
| P0：启动时为进程建立可验证身份并关联唯一 staging token | 通过 | `startStaging` 每次生成唯一 `processIdentity.token`（48 hex），记录 `pid/releaseId/entry/nodeExecutable/startedAt/osStartMarker` 到 0600 state；通过环境变量 `FAMILYVAULT_STAGING_INSTANCE_TOKEN/RELEASE_ID/ROOT` 注入子进程（启动前清除外层同名变量） |
| P0：服务端身份证明端点 | 通过 | `server/src/app.js` 新增仅回环可访问的 `GET /api/staging/identity`；仅当注入 staging 环境时启用（否则 404）；校验随机 `nonce`，返回对 `[nonce, pid, entry, execPath, releaseId, root]` 的 HMAC-SHA256（不回传 token） |
| P0：发送信号前验证 PID 是 Node.js | 通过 | `verifyStagingProcess` 执行操作系统探测：Linux `/proc/<pid>/exe|cmdline|stat|environ`；Windows `tasklist` 确认镜像名与记录的 Node 路径一致；macOS `ps` 辅助；并用身份端点返回的 `execPath` 校验 |
| P0：验证进程入口指向当前 Staging release | 通过 | Linux 校验 `/proc/<pid>/cmdline` 的 argv[1]；macOS 校验 `ps args`；所有平台再校验身份端点返回的 `entry` 与当前 active release 入口规范化路径一致 |
| P0：验证进程持有本次 Staging 实例身份 | 通过 | 身份端点 HMAC 用实例 token 验证且响应 `pid/entry/execPath/releaseId/root` 与 state/当前 root 一致；Linux 额外比对 `/proc/<pid>/environ` 中实例 token；PID 启动时间标记可检测复用 |
| P0：身份无法验证时拒绝自动发送信号 | 通过 | 身份缺失/损坏、token 不匹配、端点不可达、OS 探测不可用、启动时间不匹配、PID 映射不一致一律抛错拒绝信号并保留目录；向 SIGKILL 升级前再次执行完整核验 |
| P0：PID 不存在时安全清理状态、不误杀 | 通过 | `stopStaging` 对不存在的 PID 清空过期 `pid/processIdentity` 并保存 state，不调用任何 `process.kill` 信号；`cleanStaging` 随后可清理本次目录 |
| P0：不得仅依赖 PID、进程名或端口判断身份 | 通过 | 同时依赖 OS 进程探测 + 当前 release 入口 + 唯一 token HMAC 挑战响应 + PID 启动时间标记；单独 PID/进程名/端口均不足以通过 |
| P0 测试：正常 Staging 进程能够停止 | 通过 | `server/tests/staging-process-safety.test.mjs`：启动→健康检查→身份核验→`SIGTERM` 正常停止（`forced=false`）；进程消失且 state 清空 |
| P0 测试：Staging 进程异常退出后可以清理 | 通过 | 测试 `SIGKILL` 自行启动的 staging 进程后，`stopStaging` 清理过期 PID 不报错且不发送信号，`cleanStaging` 删除本次目录 |
| P0 测试：PID 对应其他 Node.js 进程时拒绝停止 | 通过 | 启动测试自建的无关 Node 子进程并伪造 state 指向它：`stopStaging` 与 `cleanStaging` 均拒绝，无关进程保持存活，目录未被删除 |
| P0 测试：PID 被复用时拒绝停止 | 通过 | 保留旧实例 token/入口/启动时间标记，将 PID 指向新启动的无关 Node 进程：拒绝停止且新进程存活（Linux 明确识别 `pid-reused`） |
| P0 测试：token 不匹配时拒绝停止 | 通过 | 篡改 state 中实例 token 后拒绝停止且原进程存活；恢复原 state 后可正常停止 |
| P0 测试：身份信息缺失或损坏时 fail-closed | 通过 | `processIdentity=null` 时拒绝停止；state 文件写入无效 JSON 时加载阶段拒绝；无关进程均保持存活 |
| P0 测试：clean 不会删除或影响无关进程 | 通过 | 无记录进程时 clean 只删除本次带标记 root、无关 Node 进程存活；记录无法验证 PID 时 clean 拒绝、目录保留且无关进程存活 |
| P0：测试仅用临时目录和模拟进程 | 通过 | 所有 root 位于系统临时目录 `familyvault-staging-*`；模拟进程为测试通过 `node -e` 自行启动的隔离子进程，不操作任何真实用户进程 |
| P1：明确当前数据库 Schema 版本和迁移机制 | 通过 | `server/src/models/schema.js`：`CURRENT_SCHEMA_VERSION=2`、`BASELINE_SCHEMA_VERSION=1`、`PRAGMA user_version`、`schema_migrations` 审计表、`BEGIN IMMEDIATE...COMMIT` 事务化迁移、旧库 `user_version=0` 按基线 v1 处理 |
| P1：为测试建立旧版本数据库 fixture | 通过 | 新增 `server/tests/fixtures/legacy-schema-v1.sql`：真实 v1 表结构（`media_files` 无 `sha256`、无 `family_join_archives`、`user_version=0`）+ 旧用户/家庭/成员关系/家庭数据/历史媒体记录；测试专用 bcrypt 弱口令 |
| P1：使用新版本代码升级旧数据库 | 通过 | 单元测试 5/5；`npm run upgrade:acceptance` 真实启动新版本服务端进程打开旧库 fixture 并完成登录/读取/写入/落盘校验 6/6 |
| P1：验证旧用户、家庭、家庭数据和媒体记录完整 | 通过 | upgrade acceptance 步骤 2/3：旧用户 `legacy_admin` 登录（user=1/family=1）；旧家庭「旧版家庭」/2 条成员关系/旧 `heirlooms`/`family_members` 数据保留；旧媒体记录保留且启动回填真实 SHA-256 `431ced69…`，`integrityFailed=0` |
| P1：验证重复启动不会重复执行破坏性迁移 | 通过 | 单元测试断言版本达标后自定义迁移计数器不再调用、`schema_migrations` 仅 1 条；upgrade acceptance 步骤 4 第二次启动后 `user_version=2`、`schema_migrations` 仍 1 条 v2、`family_data` 3 行、媒体哈希一致 |
| P1：验证迁移失败时不产生半完成数据库 | 通过 | 单元测试注入「先 ALTER/CREATE 再抛错」的迁移：整体回滚，无半完成列/表，内存导出与迁移前字节一致，磁盘原文件字节不变；upgrade acceptance 步骤 5 以 `user_version=99` 旧库副本启动，进程退出非 0、日志含拒绝原因、磁盘数据库 sha256 未变化且无半完成列/表 |
| P1：明确哪些迁移支持向前兼容、哪些不支持直接回滚 | 通过 | `RELEASE_OPERATIONS_RUNBOOK.md` 第 3.1/3.4 节：v1→v2 纯增量向前兼容；重复启动幂等；不支持直接 Schema 降级/手工删列改版本；`user_version` 高于支持版本拒绝启动；未来破坏性迁移必须停机三件套快照+新版本前滚，回滚仅能同时间点恢复 database/uploads/media-archive |
| P1：更新运行手册与验收报告 | 通过 | 已更新 `docs/RELEASE_OPERATIONS_RUNBOOK.md`（Schema 版本/迁移机制、兼容与回滚边界、跨版本验收命令、Staging 进程身份安全、检查清单）与 `README.md`；本报告追加第十一阶段逐项结果 |
| 不得伪造旧版本升级测试 | 通过 | fixture 初始断言无 `sha256` 列、无 `family_join_archives`、`user_version=0`；升级由真实新代码执行并核对 `user_version=2` 与旧数据 |
| 仅修改 PR 分支；不改 main、不合并 PR | 通过 | 提交仅推送 `fix/family-switch-data-leak`；提交前核对 `main` 与 PR 状态；不合并 PR |
| 不操作生产数据库、媒体文件或真实用户进程 | 通过 | 所有测试/验收在系统临时目录与测试自建隔离子进程内执行；未触碰仓库/生产 `data/` |

## 2. 实际执行命令与真实输出摘要

```bash
# P0：Staging 进程身份安全测试（7/7 通过）
node --test server/tests/staging-process-safety.test.mjs
# tests 7 / pass 7 / fail 0

# P1：Schema 迁移兼容性单元/集成测试（5/5 通过）
node --test server/tests/schema-migration-compat.test.mjs
# tests 5 / pass 5 / fail 0

# P1：真实服务进程跨版本升级验收（6/6 PASS）
npm run upgrade:acceptance
# [PASS] 1. 准备旧版本数据库 fixture（v1）与历史媒体环境
# [PASS] 2. 新版本代码启动打开旧库：旧账号可登录、旧家庭/数据/媒体完整、升级到 Schema v2
# [PASS] 3. 停止后核对磁盘数据库：版本 2、旧数据完整、旧媒体哈希正确、新数据已落盘
# [PASS] 4. 重复启动幂等：不重复执行迁移、不产生重复记录、数据保持一致
# [PASS] 5. 迁移失败/降级拒绝：不产生半完成数据库，磁盘原文件字节不变
# [PASS] 6. 清理本次创建的临时目录（精确路径）
# UPGRADE_ACCEPTANCE_RESULT={"ok":true,...,"durationMs":~1953}

# 全量回归（本地真实结果）
node --test server/tests/*.test.mjs   # tests 124 / pass 124 / fail 0
node --test client/tests/*.test.mjs   # tests 37 / pass 37 / fail 0
node --test e2e/release-browser-e2e.test.mjs  # tests 6 / pass 6 / fail 0
npm run staging:acceptance            # 10/10 PASS，含身份核验后的 stop/restart/clean
```

## 3. 仍未覆盖 / 环境限制

- **macOS 进程探测未实跑**：本机为 Windows，CI 为 Linux；macOS 分支（`ps` 辅助探测）已实现但未在 macOS 主机执行。
- **Windows 进程身份为辅助+密码学证明**：Windows 没有 `/proc`，OS 探测只通过 `tasklist` 确认镜像名与 Node 路径一致，进程入口与实例 token 由回环身份端点 HMAC 证明；未读取 Windows 进程启动时间，PID 复用依靠 token/入口/端点不匹配拒绝（仍 fail-closed）。
- **进程核验与信号之间的微小窗口**：核验后到 `process.kill` 之间存在极小 TOCTOU 窗口（POSIX 无原子 pidfd 信号接口的 Node 标准 API 限制）；已在 `SIGTERM` 后与 `SIGKILL` 前重新核验以最大化降低风险。
- **跨版本范围**：当前仅验证 `v1（基线）→ v2` 增量迁移；尚未执行未来 v3+ 破坏性/重写数据迁移与直接 Schema 降级（文档明确不支持直接降级，要求快照恢复）。
- **Docker Compose 实跑**：环境仍无 Docker，未执行 `docker compose config/up`；与上一阶段相同。
- **并发/性能/长期运行**：未做生产压测、长时间稳定性；SQLite 单文件同步快照与多实例一致性架构限制仍在。

---

# 第十二阶段：Docker 真实部署验收与代码差异降噪（2026-12-18）

分支：`fix/family-switch-data-leak` → PR #2；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 未合并。所有 CI 容器验收均在 GitHub Actions 独立 runner 上使用唯一 Compose project（`fvci-*`）与随机独立密钥执行；本地测试仅使用系统临时目录与测试隔离环境；未部署生产、未操作真实用户数据或生产文件，未提交任何 PAT/密码/密钥。下表逐项标记：**通过 / 失败 / 未覆盖**。

## 1. 逐项验收结果

| 项目 | 状态 | 证据与说明 |
|---|---|---|
| P0：新增独立 GitHub Actions Docker Job | 通过 | `.github/workflows/ci.yml` 新增 `docker-deploy-acceptance` Job（ubuntu-latest，timeout 30 分钟），独立于 `build-and-smoke`；执行 `node scripts/docker-acceptance.mjs`，并带 `if: always()` 兜底清理步骤 |
| P0：真实 Docker 镜像构建 | 通过 | CI run 50228689751 的 `docker-deploy-acceptance` Job：`docker compose build` 真实多阶段构建成功（`image=fvci-mxsiqwf2-5601df-familyvault id=c9c3bc37cdd4 size=124MB buildMs=37251`） |
| P0：Docker Compose 配置检查 | 通过 | `docker compose -p fvci-* --env-file <empty> -f docker-compose.yml config --quiet` 通过；唯一项目 `fvci-mxsiqwf2-5601df`、容器 `...-app`、独立主机端口 37099、命名卷 `..._familyvault-data:/app/data`、健康检查配置齐全 |
| P0：使用独立临时项目名启动容器 | 通过 | 每次运行生成 `fvci-<time36>-<rand6>` 唯一 project、`${project}-app` 容器名与随机空闲主机端口；不触碰其他 Compose 资源 |
| P0：验证容器健康检查 | 通过 | 容器 `4c4b504bf5b2` Docker 状态 `running` / `healthy`，`GET /api/health` 返回 `status=ok`，首页 200 且 `text/html` 由服务端托管 |
| P0：注册、登录和家庭数据写入 | 通过 | `POST /api/auth/register` → `POST /api/auth/login` → `GET /api/auth/me`、`GET /api/family`（familyId=2）→ `PUT /api/data/docker_smoke_data`（带 `expectedFamilyId`）→ `GET` 读回 `marker=docker-persist-aba760902e0d` |
| P0：上传媒体文件 | 通过 | 真实 PNG 上传成功，响应 `sha256=431ced6916a2…` 与文件真实哈希一致；签名 URL 下载 200，`X-Media-SHA256` 与内容字节完全一致 |
| P0：容器重启后数据库与媒体持久化 | 通过 | `docker compose down`（保留命名卷）→ `up -d` 重建新容器 `4c4b504bf5b2 → 51faeed065a6`；命名卷 `..._familyvault-data` 保留并重新挂载到 `/app/data`；重启后登录、家庭数据、`/api/upload/integrity`、重新签名下载与容器内 `uploads/`、`media-archive/` 文件哈希全部一致；容器内 `database.sqlite` 非空存在 |
| P0：清理本次创建的容器、网络和命名卷 | 通过 | `docker compose down -v --remove-orphans` 后按唯一 project 标签/名称兜底检查并清理；`verifiedNoResidue=true`，CI 后续 `--cleanup-state` 步骤确认无状态文件残留 |
| 安全：随机独立 JWT_SECRET 与 MEDIA_SECRET | 通过 | 每次验收用 `crypto.randomBytes(32)` 生成独立 64 位 hex 密钥；不读取仓库 `.env`/`server/.env`，调用 compose 时仅传 `--env-file <临时空文件>`，并清除外部同名环境变量 |
| 安全：不使用生产密钥/数据库/媒体目录 | 通过 | 仅使用唯一命名卷 `/app/data` 与临时空 env 文件；脚本不读取生产路径；测试结束销毁本次 project 资源与临时目录 |
| 安全：缺少必要密钥时启动按预期失败 | 通过 | 步骤 3/4：去掉 `JWT_SECRET` 或 `MEDIA_SECRET` 后 `docker compose up -d --no-build` 均退出码 ≠ 0，错误分别指明 `JWT_SECRET` / `MEDIA_SECRET`，且 `docker ps` 该 project 容器数为 0（未创建容器） |
| 安全：日志与 Actions artifact 不泄漏密钥 | 通过 | 脚本不打印密钥（包括不输出 `::add-mask::` 原文）；子进程输出统一按已登记密钥脱敏；步骤 10 断言容器日志不含 `JWT_SECRET`/`MEDIA_SECRET`，状态文件不含任何密钥/密码，仅含 project/container/port 等非敏感字段 |
| 安全：唯一 project 防止误删其他资源 | 通过 | 所有 compose 命令带 `-p <唯一 fvci-*>`；清理只按该 project label 及精确名称 `${project}_familyvault-data`/`${project}-app`，不使用全局 prune 或模糊匹配；兜底清理校验状态文件 project 以 `fvci-` 开头且 container 以 project 开头 |
| 安全：CI 失败时也执行清理 | 通过 | 验收脚本 `finally` 中失败自动执行 `cleanupDocker`；CI Job 追加 `if: always()` 的 `--cleanup-state` 步骤，按状态文件中的唯一 project 清理；状态文件在成功后删除 |
| Dockerfile：生产依赖安装正确 | 通过 | 运行阶段执行 `npm ci --omit=dev --no-audit --no-fund`，仅安装 `server` 生产依赖（express/sql.js/bcryptjs/jsonwebtoken 等），不携带 devDependencies/Playwright；构建阶段设置 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` |
| Dockerfile：前端构建产物路径正确 | 通过 | 构建阶段 `npm run build --workspace=client` 生成 `/app/client/dist`，运行阶段 `COPY --from=build /app/client/dist client/dist`；CI 实测首页 200 且返回构建后的 HTML（含 `<div id="app">` 与 FamilyVault 标题） |
| Dockerfile：服务端启动命令正确 | 通过 | `CMD ["node", "server/src/app.js"]`，WORKDIR `/app`；CI 实测容器启动、健康检查与 API 正常 |
| Dockerfile：SQLite/uploads/media-archive 均在持久化卷保护内 | 通过 | 镜像固定 `DATABASE_PATH=/app/data/database.sqlite`、`UPLOAD_DIR=/app/data/uploads`、`MEDIA_BACKUP_DIR=/app/data/media-archive`；compose 命名卷 `familyvault-data:/app/data`；CI 重建容器后三类数据均保留并校验哈希一致 |
| P1：定位无意义差异真实原因 | 通过 | 根因：`main` 上 5 个文件为 LF，分支提交被 Windows 本地编辑器/检出写成整文件 CRLF（如 README 515 行、GraphPage 1794 行、MapPage 1541 行全为 CRLF），GitHub 按逐行差异计算导致近似等量增删；非业务逻辑改动 |
| P1：规范文件行尾且不改变业务语义 | 通过 | 将分支中被 CRLF 污染的 15 个文本文件统一转换为 LF；对比远端原 blob 归一化后内容逐字节一致（业务内容无变化）；未删改任何业务逻辑与既有安全修复 |
| P1：必要时添加 `.gitattributes` | 通过 | 新增 `.gitattributes`：`* text=auto eol=lf`，并为 png/jpg/gif/webp/ico/字体/pdf/压缩包/音视频等声明二进制，防止后续 Windows 检出再次引入 CRLF 噪声 |
| P1：差异降噪前后统计 | 通过 | 5 个高噪声文件 GitHub PR diff 变更行数：README.md 1018 → 23、App.vue 253 → 11、ArchivePage.vue 728 → 6、GraphPage.vue 3607 → 21、MapPage.vue 3089 → 15；合计 8695 → 76（约 -99.1%）；真实业务 diff 保留（如 README 实际约 +18/-5） |
| 全量回归：服务端测试 | 通过 | 本地 `node --test server/tests/*.test.mjs` 124/124 通过；CI `运行自动化测试` 步骤通过 |
| 全量回归：客户端测试 | 通过 | 本地 `node --test client/tests/*.test.mjs` 37/37 通过；CI 通过 |
| 全量回归：Playwright 浏览器 E2E | 通过 | 本地修复等待竞态后 6/6 通过；CI 首轮暴露 E2E 测试竞态（AboutPage hydrate 前读到默认名「我的家庭」），修复为等待真实家庭名后通过（仅测试等待逻辑，未改业务代码） |
| 全量回归：Staging acceptance | 通过 | 本地 `npm run staging:acceptance` 10/10 PASS；CI 通过 |
| 全量回归：Schema upgrade acceptance | 通过 | 本地 `npm run upgrade:acceptance` 6/6 PASS；CI 通过 |
| 全量回归：Staging PID safety | 通过 | 服务端测试集含 `staging-process-safety.test.mjs` 7/7，CI 对应步骤通过 |
| 全量回归：Docker Compose 真实部署验收 | 通过 | CI `docker-deploy-acceptance` Job 实际运行成功（非静态检查），12 个步骤全部 `[PASS]`，`DOCKER_ACCEPTANCE_RESULT.ok=true` |

## 2. 实际执行命令与真实输出摘要

```bash
# 本地回归
node --test server/tests/*.test.mjs             # 124/124 pass
node --test client/tests/*.test.mjs             # 37/37 pass
node --test e2e/release-browser-e2e.test.mjs    # 6/6 pass
npm run staging:acceptance                      # 10/10 PASS
npm run upgrade:acceptance                      # 6/6 PASS
# 本机 docker: command not found，未在本机执行 Docker；真实 Docker 验收由 GitHub Actions 执行

# GitHub Actions：docker-deploy-acceptance Job（run 50228689751，commit e0988c03d8d48ea1433a8e9d84bef25bcaaaa56a）
# [PASS] 0. Docker 运行环境检查：docker=29.4.2 compose=5.1.3
# [PASS] 1. Docker Compose 配置检查：project=fvci-mxsiqwf2-5601df container=...-app hostPort=37099 image=...
# [PASS] 2. Docker 镜像构建：id=c9c3bc37cdd4 size=124MB buildMs=37251
# [PASS] 3. 缺少 JWT_SECRET 时启动失败且不创建容器：exit≠0，容器数为 0
# [PASS] 4. 缺少 MEDIA_SECRET 时启动失败且不创建容器：exit≠0，容器数为 0
# [PASS] 5. 启动容器、健康检查与前端托管：container=4c4b504bf5b2 health=healthy /api/health=ok 首页=200 mount=..._familyvault-data:/app/data
# [PASS] 6. 注册、登录与家庭数据写入/读回：familyId=2 marker=docker-persist-aba760902e0d
# [PASS] 7. 上传媒体/签名下载/备份/完整性：sha256=431ced6916a2… 容器内 uploads+media-archive 哈希一致
# [PASS] 8. 重建容器（down 保留命名卷 → up）：4c4b504bf5b2 → 51faeed065a6，命名卷保留并重新挂载，health=healthy
# [PASS] 9. 重启后登录/家庭数据/媒体/完整性全部保留
# [PASS] 10. 密钥泄漏检查：容器日志与状态文件均不含密钥
# [PASS] 11. 清理本次唯一 project 资源：verifiedNoResidue=true
# DOCKER_ACCEPTANCE_RESULT={"ok":true,...,"persistence":{"database":true,"uploads":true,"mediaArchive":true},"missingSecretChecks":{"jwt":true,"media":true},"secretLeakCheck":{"containerLogs":false,"stateFile":false},...}
```

## 3. 未覆盖项与限制

- **本地无 Docker**：本机未安装 Docker/Compose，`npm run docker:acceptance` 的实际执行由 GitHub Actions `docker-deploy-acceptance` Job 完成；本地只做语法/逻辑检查与其余全量回归。
- **未覆盖真实生产环境/TLS 反向代理/多主机编排**：验收为单机 Docker Compose + 回环端口，不含 HTTPS 终止、域名、防火墙、跨主机存储或容器编排平台。
- **未做生产数据迁移/真实用户流量压测/长期稳定性/容器日志轮转与卷备份调度**：运维需按运行手册另行配置并演练。
- **Docker 验收范围**：覆盖镜像构建、Compose 配置、缺密钥门禁、健康检查、注册登录家庭数据、媒体上传/下载/备份/完整性、容器重建后的命名卷持久化与清理；未覆盖多副本并发写入、Docker Swarm/K8s、非 Linux 容器平台。
- **行尾降噪范围**：只统一文本文件为 LF 与新增 `.gitattributes`；未改动业务逻辑，未重写代码；已核对归一化后内容与远端原内容一致。

---

# 第十三阶段：Node.js 24 LTS 升级与发布安全复核（2026-12-18）

分支：`fix/family-switch-data-leak` → PR #2；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 未合并。代码提交：`8423b7e4698d4eabbaf811b90fc4d7d157ea5437`（本报告与运行手册依赖分析补充于后续文档提交）。所有测试、升级/Staging 验收均在隔离临时目录或测试自建子进程内执行；Docker 验收在 GitHub Actions 独立 runner 上以唯一 project（`fvci-*`）和随机独立密钥执行；未部署生产、未操作真实用户数据或生产文件，未提交任何 PAT/密码/密钥。下表逐项标记：**通过 / 失败 / 未覆盖**。

## 1. 逐项验收结果

| 项目 | 状态 | 证据与说明 |
|---|---|---|
| P1：Dockerfile 构建阶段升级 Node.js 24 | 通过 | `Dockerfile` 构建阶段 `FROM node:24-alpine AS build`；CI 真实构建成功 |
| P1：Dockerfile 生产运行阶段升级 Node.js 24 | 通过 | `Dockerfile` 运行阶段 `FROM node:24-alpine`；CI 步骤 5 实测容器内 `node -p process.version` = `v24.24.0` |
| P1：GitHub Actions 所有 `setup-node` 升级 | 通过 | `.github/workflows/ci.yml` 两处（`build-and-smoke`、`docker-deploy-acceptance`）均为 `node-version: 24`；CI 日志显示分别使用 `v24.22.3`（runner 缓存）与 `v24.24.0`，均为 Node 24 LTS |
| P1：README 与运行手册 Node 版本要求 | 通过 | `README.md` 环境要求更新为 Node.js >= 24.x（LTS）；`docs/QUICKSTART.md` 更新为 Node.js 24.x；`docs/RELEASE_OPERATIONS_RUNBOOK.md` 更新运行时要求（Node.js 24 LTS、Node 20 已于 2026-04-30 停止维护）、`node:24-alpine` 构建说明、非 Docker 章节改名 Node 24 LTS，并补充运行镜像依赖构成说明 |
| P1：检查 `.nvmrc` / `.node-version` / 其他版本约束 | 通过 | 仓库原无版本约束文件；新增 `.nvmrc` 内容为 `24`；未引入其他冲突约束 |
| P1：package.json 增加一致的 `engines.node` 约束 | 通过 | 根 `package.json`、`server/package.json`、`client/package.json` 均声明 `"engines": { "node": ">=24.0.0" }` |
| P1：新增版本一致性回归测试 | 通过 | `server/tests/node-runtime-version.test.mjs` 3/3 通过：校验 `.nvmrc`、engines、Dockerfile 全部 `FROM`、CI 全部 `node-version`、README/QUICKSTART/Runbook 文档要求及 Docker 验收脚本的 `v24` 断言 |
| 兼容性：Node 24 下服务端完整测试 | 通过 | 本地 Node `v24.24.0`：`node --test server/tests/*.test.mjs` → tests 127 / pass 127 / fail 0；CI `运行自动化测试` 通过（127/127） |
| 兼容性：Node 24 下客户端完整测试 | 通过 | 本地 Node `v24.24.0`：`node --test client/tests/*.test.mjs` → tests 37 / pass 37 / fail 0；CI 通过（37/37） |
| 兼容性：Node 24 下 Playwright 浏览器 E2E | 通过 | 本地 Node `v24.24.0`：`node --test e2e/release-browser-e2e.test.mjs` → 6/6 通过；CI `真实浏览器端到端验收` 通过（6/6） |
| 兼容性：Node 24 下 Staging acceptance | 通过 | 本地 Node `v24.24.0`：10/10 PASS（初始化/启动/注册登录/家庭切换/媒体上传备份恢复/重启恢复/升级 v2/回滚 v1/快照回滚/精确清理）；CI 10/10 PASS |
| 兼容性：Node 24 下 Schema upgrade acceptance | 通过 | 本地 Node `v24.24.0`：6/6 PASS（旧库 v1 fixture → 新代码升级 v2、旧数据/媒体完整、重复启动幂等、版本 99 拒绝且磁盘字节不变、精确清理）；CI 6/6 PASS |
| 兼容性：Node 24 下 Staging PID safety | 通过 | 本地 Node `v24.24.0`：`staging-process-safety.test.mjs` 7/7 通过；CI 专项步骤通过 |
| 兼容性：Node 24 下 API 冒烟测试 | 通过 | 本地 Node `v24.24.0` 启动生产模式服务（独立临时 DATABASE_PATH/UPLOAD_DIR/MEDIA_BACKUP_DIR）：`/api/health` ok、管理员登录成功、`GET /api/family` 正常、`PUT /api/data` 携带 `expectedFamilyId` 成功且读回、缺少 `expectedFamilyId` 返回 409；CI `API 冒烟测试` 输出 `✅ 全部通过` |
| 兼容性：sql.js / bcryptjs / Playwright / Capacitor 检查 | 通过 | Node `v24.24.0`：sql.js 初始化 WASM 并执行建表/查询成功；bcryptjs 哈希与校验（正确/错误口令）正确；Playwright E2E 6/6；`@capacitor/cli` `--version` 输出 `8.6.0`；`npm run build`（Vite 5 + client workspace）退出码 0，生成 `dist/sw.js` 等 PWA 产物 |
| 兼容性：Node 24 `npm ci --omit=dev` 安装 | 通过 | Node 24 自带 npm 11.21.3 在隔离临时目录对当前 `package-lock.json` 执行 `npm ci --omit=dev --ignore-scripts` 成功（307 packages，含全部 workspace 生产依赖） |
| Docker 验收：Node 24 多阶段镜像构建 | 通过 | CI run 50232394597（`docker-deploy-acceptance` Job）：`docker compose build` 成功，`image=fvci-mxsjrfjq-cc1908-familyvault`、`id=7179bd19cff1`、`size=138MB`、`buildMs=33423` |
| Docker 验收：生产依赖安装 | 通过 | 构建阶段 `npm ci` + 前端构建；运行阶段 `npm ci --omit=dev`（Node 24 镜像）；CI 容器正常启动并托管前端/API |
| Docker 验收：容器启动、健康检查与 Node 版本 | 通过 | CI 步骤 5：`container=99ee1a34e7fb`、`node=v24.24.0`、Docker `healthy`、`/api/health=ok`、首页 200 且由服务端托管、命名卷挂载 `/app/data` |
| Docker 验收：注册登录与家庭数据 | 通过 | CI 步骤 6：`docker_member` 注册/登录成功、`familyId=2`、写入并读回 `marker=docker-persist-9c887bf25cf6` |
| Docker 验收：媒体上传/签名下载/备份 | 通过 | CI 步骤 7：PNG 上传 `sha256=431ced6916a2…`、签名下载 200 且哈希一致、备份 `ok:true`、完整性 `ok>=1`/`integrityFailed=0`，容器内 `uploads/` 与 `media-archive/` 哈希一致 |
| Docker 验收：重建容器后数据库与媒体持久化 | 通过 | CI 步骤 8/9：`down`（保留命名卷）→ `up` 后容器 `99ee1a34e7fb → e1d8173c2703`，命名卷 `fvci-mxsjrfjq-cc1908_familyvault-data` 保留并重新挂载，`health=healthy`；重启后登录、家庭数据、媒体下载、完整性、容器内 `uploads/`+`media-archive/` 哈希全部一致 |
| Docker 验收：缺少密钥启动失败 | 通过 | CI 步骤 3/4：缺少 `JWT_SECRET` 或 `MEDIA_SECRET` 时 `compose up exit≠0`，错误分别指明缺失变量，该 project 容器数为 0 |
| Docker 验收：密钥不出现在日志/状态文件 | 通过 | CI 步骤 10：`secretLeakCheck.containerLogs=false`、`secretLeakCheck.stateFile=false`；脚本不打印密钥并统一脱敏子进程输出 |
| Docker 验收：仅清理本次唯一 Docker project | 通过 | CI 步骤 11 + `if: always()` 兜底：`verifiedNoResidue=true`，清理后 containers/networks/volumes 均为 0；兜底步骤显示无状态文件残留 |
| P1：运行镜像客户端依赖与移动端工具链分析 | 通过 | 见第 2 节“运行镜像依赖构成分析”；已实测当前 `npm ci --omit=dev` 在仓库根安装 307 个包（node_modules 文件合计约 120.7MB），包含 `vue`/`vant`/`d3`/`leaflet`/`pinia`/`@capacitor/{core,android,cli}`/`@ionic/*`/`native-run`/`tar`/`xml2js`/`@tencent-ai/workbuddy-cloud-sdk` 等客户端生产依赖；`vite`/`playwright`/`concurrently` 不安装 |
| P1：不为缩小镜像破坏 workspace 构建 | 通过 | 本阶段仅分析并在运行手册记录，未修改 Dockerfile 依赖安装命令与 package.json 依赖归属；`npm run build`、CI 镜像构建与全部验收保持通过 |
| 仅修改 PR 分支；不改 main、不合并 PR | 通过 | 提交仅推送 `fix/family-switch-data-leak`；校验 `main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507`，PR open/`merged: false` |

## 2. 实际执行命令与真实输出摘要

```bash
# 本地 Node.js 24（官方 v24.24.0 win-x64 便携版，SHASUMS256 校验通过）
NODE24=/path/to/node-v24.24.0/node.exe
"$NODE24" -v                                    # v24.24.0
"$NODE24" --test server/tests/*.test.mjs        # tests 127 / pass 127 / fail 0
"$NODE24" --test client/tests/*.test.mjs        # tests 37 / pass 37 / fail 0
"$NODE24" --test e2e/release-browser-e2e.test.mjs  # tests 6 / pass 6 / fail 0
"$NODE24" scripts/staging-acceptance.mjs        # 10/10 PASS
"$NODE24" scripts/upgrade-acceptance.mjs        # 6/6 PASS
"$NODE24" --test server/tests/staging-process-safety.test.mjs  # 7/7 PASS
"$NODE24" --test server/tests/node-runtime-version.test.mjs    # 3/3 PASS
"$NODE24" node_modules/@capacitor/cli/bin/capacitor --version  # 8.6.0
# sql.js WASM 建表查询成功；bcryptjs hash/compare 正确；API 冒烟（隔离临时目录）通过
# 本机仍无 Docker：真实 Docker 验收由 GitHub Actions 执行

# GitHub Actions run 50232394597（head 8423b7e4698d4eabbaf811b90fc4d7d157ea5437）success
# build-and-smoke：Node v24.22.3（runner 缓存），server 127/127、client 37/37、E2E 6/6、Staging 10/10、upgrade 6/6、PID safety、API 冒烟 ✅ 全部通过
# docker-deploy-acceptance：Node v24.24.0，docker=29.4.2 compose=5.1.3
# [PASS] 0. Docker 运行环境检查
# [PASS] 1. Compose 配置检查：project=fvci-mxsjrfjq-cc1908 container=fvci-mxsjrfjq-cc1908-app hostPort=33155
# [PASS] 2. 镜像构建：image=fvci-mxsjrfjq-cc1908-familyvault id=7179bd19cff1 size=138MB buildMs=33423
# [PASS] 3. 缺少 JWT_SECRET：exit≠0，容器数 0
# [PASS] 4. 缺少 MEDIA_SECRET：exit≠0，容器数 0
# [PASS] 5. 启动容器/健康检查/前端：container=99ee1a34e7fb node=v24.24.0 health=healthy /api/health=ok 首页=200 mount=..._familyvault-data:/app/data
# [PASS] 6. 注册登录与家庭数据：familyId=2 marker=docker-persist-9c887bf25cf6
# [PASS] 7. 媒体上传/签名下载/备份/完整性：sha256=431ced6916a2… 容器内 uploads+media-archive 哈希一致
# [PASS] 8. 重建容器：99ee1a34e7fb → e1d8173c2703，命名卷保留并重新挂载，health=healthy
# [PASS] 9. 重启后登录/家庭数据/媒体/完整性全部保留
# [PASS] 10. 密钥泄漏检查：containerLogs=false stateFile=false
# [PASS] 11. 清理唯一 project：containers=0 networks=0 volumes=0 verifiedNoResidue=true
# DOCKER_ACCEPTANCE_RESULT.ok=true；persistence={database:true,uploads:true,mediaArchive:true}
```

### 运行镜像依赖构成分析（P1 额外检查，仅分析未改构建）

- **现状**：`Dockerfile` 运行阶段在仓库根执行 `npm ci --omit=dev`。由于根 `package.json` 配置了 `workspaces: ["client", "server"]`，npm 会安装两个 workspace 的**全部生产依赖**（devDependencies 不安装）。Node 24 自带 npm 隔离实测：共 307 个包，`node_modules` 文件体积约 **120.7MB**（244 个顶层目录）。
- **服务端实际所需**：不包含 `sql.js` 之外的客户端包；按 `server/package.json` 生产依赖闭包约 123 个包、文件体积约 **36.7MB**（其中 `sql.js` 约 29.7MB，`axios` 约 2.1MB）。
- **运行镜像中多余部分**：客户端生产依赖闭包约 215 个包、约 **64.2MB**（与 `server` 不重叠的 180 个包约 61.0MB；按 `npm ci` 实际安装差值约 84.1MB），包括：
  - 前端运行时（仅构建阶段需要）：`vue`、`vant`、`d3`、`leaflet`、`pinia`、`vue-router`、`@vant/use`、`@vue/compiler-*`、`@vue/runtime-*`、`@babel/*` 等；
  - 移动端工具链（仅 Capacitor 原生打包需要）：`@capacitor/core`、`@capacitor/android`、`@capacitor/cli`、`@ionic/cli-framework-output`、`@ionic/utils-*`、`native-run`、`tar`、`xml2js`、`plist`、`rimraf`、`prompts`、`open` 等，共 34 个 `@capacitor`/`@ionic`/`@tencent-ai` 相关包（约 4.66MB 统计口径）；
  - 其他客户端依赖：`@tencent-ai/workbuddy-cloud-sdk`、`typescript`（lockfile 标记 `devOptional`，作为 `vue`/`pinia` 的可选 peer 被安装）等。
  - 构建/测试工具 `vite`、`vite-plugin-pwa`、`@capacitor/assets`、`playwright`、`concurrently` 属于 devDependencies，`--omit=dev` 下**未安装**（隔离实测确认 absent）。
- **影响评估**：不影响运行正确性与安全修复（镜像中没有任何客户端源码/密钥；`client/dist` 是构建产物），但增加约 84MB（解压后实测差值）镜像层、增大攻击面并延长拉取/扫描时间；`@capacitor/cli` 等工具链在运行容器中无用途。
- **已验证但不本阶段落地的优化建议**：在隔离临时目录使用 Node 24 npm 实测 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts` 成功，仅安装 **127 个包、约 36.6MB**（119 个顶层目录），`express`/`sql.js`/`bcryptjs`/`jsonwebtoken` 均存在，`vue`/`vant`/`@capacitor/*`/`d3`/`leaflet`/`pinia`/`typescript` 均未安装。风险点：该命令依赖锁定文件与 workspace 布局，且需要确认服务端仅从 `/app/node_modules` 解析依赖；按任务要求本阶段不随意改动 workspace 构建，保持 Dockerfile 原安装方式，后续若采用该方案须重新执行 `docker:acceptance` 全流程并由技术负责人确认。

## 3. 未覆盖项与限制

- **本机无 Docker**：本机仍未安装 Docker/Compose，Docker 真实验收由 GitHub Actions `docker-deploy-acceptance` Job 执行；本地仅做脚本/配置检查与 Node 24 其余全量回归。
- **Node 24 补丁版本差异**：本地与 Docker Job 使用 `v24.24.0`，build-and-smoke Job 命中 runner 缓存的 `v24.22.3`（同为 Node 24 LTS）；CI 未固定精确补丁版本，仅固定主版本 24。
- **未覆盖跨平台运行时**：未在 macOS、Linux arm64、Alpine 发行版差异环境单独执行进程/Staging 验收；Windows 进程身份测试仍为目录 junction 模拟符号链接。
- **Capacitor 原生构建未执行**：仅验证 `@capacitor/cli --version` 在 Node 24 可运行及前端 Vite 构建成功；未执行 Android Gradle 打包/真机安装（本阶段不涉及）。
- **依赖瘦身未实施**：仅完成分析并验证隔离安装方案；Dockerfile 未改为 `--workspace=server`，镜像仍包含上述客户端生产依赖与移动端工具链。
- **未做生产压测/长期稳定性/多副本并发/HTTPS 反向代理/多主机编排/卷备份调度**；未操作生产数据库、生产媒体或真实用户进程。

---

# 第十四阶段：CI Action 现代化与生产镜像依赖优化（2026-12-18）

分支：`fix/family-switch-data-leak` → PR #2；代码提交：`41161951859d489cfd27b15a90735242d106eed2`（父提交 `3341be82e7baf62ac06f7566044c9610f3cbb2b0`）；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR #2 `state=open`、`merged=false`。所有测试、升级/Staging 验收均在隔离临时目录或测试自建子进程内执行；Docker 验收在 GitHub Actions 独立 runner 上以唯一 project（`fvci-*`）和随机独立密钥执行；未部署生产、未操作真实用户数据库/媒体/真实用户进程，未提交任何 PAT/密码/密钥。`package-lock.json`、`client/package.json`、`server/package.json` 均未修改。

## 1. P0：GitHub Actions 升级到 Node 24 Action 运行时

| 检查项 | 结果 | 证据 |
|---|---|---|
| 两个 Job 全部 Action 引用 | 通过 | `.github/workflows/ci.yml` 唯一工作流；`build-and-smoke` 与 `docker-deploy-acceptance` 均为 `actions/checkout@v6` + `actions/setup-node@v7`（无 v4/Node 20 运行时 Action 残留） |
| Action 实际解析版本 | 通过 | CI 日志：`actions/checkout@v6`（SHA `d23441a48e516b6c34aea4fa41551a30e30af803`）、`actions/setup-node@v7`（SHA `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`）；两个 `action.yml` 的 `runs.using` 均为 `node24` |
| Node.js 24 测试版本不变 | 通过 | 两个 Job 均保持 `node-version: 24`；CI 实际命中 runner 缓存 `Node v24.24.0` |
| npm 缓存与安装行为不变 | 通过 | `build-and-smoke` 保持 `cache: npm`，日志显示 `Cache hit for: node-cache-Linux-x64-npm-…`；`docker-deploy-acceptance` 仍未配置 `cache`（与原行为一致）；安装命令未变 |
| Runner 最低版本要求 | 已核对 | `setup-node@v7` / `checkout@v6` 的 node24 运行时最低要求 Actions Runner `v2.327.1`；`checkout@v6` 的容器 Action 凭据特性需 `v2.329.0`；GitHub 托管 `ubuntu-latest` 已满足，自托管 runner 需先升级（已写入运行手册） |
| Node 20 Action 运行时警告消失 | 通过 | 两个 Job 日志检索 `Node.js 20`、`node20`、`Deprecation` 均 0 命中；仅剩 npm 依赖自身的 `npm warn deprecated`（`multer@1.4.5-lts.2`/`uuid@7`/`uuid@8`/`glob@11`，与 Action 运行时无关，未改依赖锁定） |
| 新增静态校验 | 通过 | `server/tests/ci-actions-docker-deps.test.mjs` 第 1 项：全部 Action 版本、无旧版本残留、node-version=24、npm 缓存位置均断言 |

## 2. P0：Docker 运行阶段仅安装 server 生产依赖

**实现**：`Dockerfile` 运行阶段由

```
RUN npm ci --omit=dev --no-audit --no-fund
```

改为

```
RUN npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts --no-audit --no-fund
```

构建阶段保持完整 `npm ci` 与 `npm run build --workspace=client`；运行阶段仍复制 `server/` 与 `COPY --from=build /app/client/dist client/dist`，启动命令 `node server/src/app.js` 不变。`--ignore-scripts` 安全性：锁文件 `hasInstallScript` 仅存在于 `esbuild`/`fsevents`/`vue-demi`（均为客户端/开发依赖），测试确认 server 生产依赖闭包内不含任何安装脚本。

### 2.1 本地隔离实测（Node.js v24.20.0 / npm 11.19.0，同一锁文件）

| 指标 | 优化前 `npm ci --omit=dev` | 优化后 `--workspace=server --include-workspace-root=false --ignore-scripts` | 变化 |
|---|---|---|---|
| npm 安装包数 | 307 | 127 | −180 包（−58.6%） |
| `node_modules` 文件体积 | 120.7MB | 36.58MB | −84.12MB（−69.7%） |
| `node_modules` 文件数 | 7856 | 1427 | −6429 |
| 客户端依赖 `vue`/`vant`/`@capacitor/*`/`@ionic/*`/`d3`/`leaflet`/`pinia`/`typescript`/`@tencent-ai/*` | 存在 | 全部不存在 | 已移除 |
| 服务端依赖 `express`/`sql.js`/`bcryptjs`/`jsonwebtoken`/`axios`/`cors`/`dotenv`/`multer`/`node-cron` | 存在 | 全部存在（`sql-wasm.wasm` 就位） | 完整 |
| `vite`/`vite-plugin-pwa`/`@capacitor/assets`/`playwright`/`concurrently`（devDependencies） | 不存在 | 不存在 | 原本即不安装 |

> 说明：`vite` 属于客户端 devDependencies，优化前的 `--omit=dev` 已将其排除；优化后运行镜像中同样不含 `Vite`，且进一步移除 Vue/Vant/Capacitor CLI/Android 工具链/@ionic/native-run 等全部客户端生产依赖。

### 2.2 隔离运行时冒烟（仅 server 依赖目录 + 构建后的 client/dist，Node v24.20.0）

在只有 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts` 产物与 `client/dist` 的临时目录中启动 `server/src/app.js`（生产模式、独立随机 `JWT_SECRET`/`MEDIA_SECRET`/管理员密码/邀请码、临时 SQLite/uploads/media-archive）：`/api/health` ok、首页 200 且由服务端托管、管理员登录/家庭读取/数据写入读回、邀请码注册与成员登录、真实 PNG 上传（SHA-256 一致）、签名 URL 下载、`POST /api/upload/backup`、`GET /api/upload/integrity`（`integrityFailed=0`）、`database.sqlite`/`uploads/`/`media-archive/<familyId>/<sha256>/<filename>` 落盘全部通过；进程日志不含 `JWT_SECRET`/`MEDIA_SECRET`。本地 `npm run build`（Vite）在 Node 24 下构建成功（`built in 4.18s`），workspace 开发/构建流程未改变。

### 2.3 真实 Docker 镜像优化前后对比

| 阶段 | CI run / Job | 镜像 | 镜像体积 | 运行镜像依赖 |
|---|---|---|---|---|
| 优化前（第十三阶段） | run `50232896401` / job `154926909968` | `fvci-mxsjwgj6-1c15a1-familyvault` id `eef9205e644c` | **138MB**（buildMs 29736） | server + client 全部生产依赖（307 包） |
| 优化后（第十四阶段） | run `50235464558` / job `154935296081` | `fvci-mxskmocj-b41453-familyvault` id `76f1da07dd72` | **91MB**（buildMs 26473） | 仅 server 生产依赖（`npm ci` 127 包；容器内 `node_modules` 目录包数 117） |
| 差值 | — | — | **−47MB（−34.1%）** | 移除 Vue/Vant/Capacitor/@ionic 等客户端工具链 |

## 3. 真实 Docker 回归（CI run 50235464558 / docker-deploy-acceptance Job 154935296081，Node v24.24.0，docker 29.4.2 / compose 5.1.3）

全部步骤 PASS（新增 `5b` 依赖隔离校验，原编号保留）：

```
[PASS] 0. Docker 运行环境检查：docker=29.4.2 compose=5.1.3
[PASS] 1. Docker Compose 配置检查：project=fvci-mxskmocj-b41453 container=fvci-mxskmocj-b41453-app hostPort=46069 image=fvci-mxskmocj-b41453-familyvault
[PASS] 2. Docker 镜像构建：id=76f1da07dd72 size=91MB buildMs=26473
[PASS] 3. 缺少 JWT_SECRET：compose up exit≠0，错误指明 JWT_SECRET，容器数为 0
[PASS] 4. 缺少 MEDIA_SECRET：compose up exit≠0，错误指明 MEDIA_SECRET，容器数为 0
[PASS] 5. 启动容器、Docker 健康检查与前端托管：container=5cb8dcfc891c node=v24.24.0 health=healthy /api/health=ok 首页=200 mount=fvci-mxskmocj-b41453_familyvault-data:/app/data
[PASS] 5b. 生产镜像依赖隔离校验：express/sql.js/bcryptjs/jsonwebtoken/axios 等 9 项服务端依赖齐全；无 vue/vant/@capacitor/vite/@ionic 等客户端工具链；sql.js WASM 初始化与查询、bcryptjs、jsonwebtoken 运行正常；node_modules 包数=117；client/dist 存在且无 client/src
[PASS] 6. 注册、登录与家庭数据写入/读回：user=docker_member familyId=2 marker=docker-persist-bafcd6710930
[PASS] 7. 媒体上传/签名下载/备份/完整性：sha256=431ced6916a2… 容器内 uploads+media-archive 哈希一致
[PASS] 8. 重建容器（down 保留命名卷 → up）：5cb8dcfc891c → ff7e612fccad，命名卷保留并重新挂载，health=healthy
[PASS] 9. 重启后登录/家庭数据/媒体/完整性全部保留
[PASS] 10. 密钥泄漏检查：容器日志不含 JWT_SECRET/MEDIA_SECRET；状态文件仅含非敏感字段
[PASS] 11. 清理本次唯一 project：containers=0 networks=0 volumes=0，verifiedNoResidue=true
[PASS] 无需兜底清理：未发现本次验收状态文件（主流程已清理）
DOCKER_ACCEPTANCE_RESULT.ok=true；persistence={database:true,uploads:true,mediaArchive:true}；missingSecretChecks={jwt:true,media:true}；secretLeakCheck={containerLogs:false,stateFile:false}；cleanup.verifiedNoResidue=true
```

## 4. 全量回归结果

| 测试项 | 本地（Node v24.20.0） | CI build-and-smoke（Node v24.24.0） |
|---|---|---|
| server tests（含新增 `ci-actions-docker-deps.test.mjs` 4 项） | 131/131 通过 | 131/131 通过 |
| client tests | 37/37 通过 | 37/37 通过 |
| 前端构建（Vite） | 成功（4.18s） | 成功（4.31s） |
| 历史媒体哈希回填专项 + 切换兼容 | — | 8/8 + 3/3 通过 |
| 浏览器 E2E（Playwright） | 6/6 通过 | 6/6 通过 |
| Staging acceptance | 10/10 PASS | 10/10 PASS |
| Schema upgrade acceptance | 6/6 PASS | 6/6 PASS |
| Staging PID safety | 7/7（含于 server 131） | 7/7 通过 |
| API 冒烟（登录/家庭/带 `expectedFamilyId` PUT/缺字段 409/读回/旧接口 410） | 通过 | 通过 |
| Docker 真实部署验收 | 本机无 Docker，未执行；已用隔离 server-only 依赖目录完成等价运行时冒烟 | 全部 PASS（见第 3 节） |
| 新增配置/依赖静态测试 | 4/4 通过 | 4/4 通过（含于 server 131） |

本地测试命令：

```bash
node --test server/tests/*.test.mjs             # 131/131 pass
node --test client/tests/*.test.mjs             # 37/37 pass
node --test e2e/release-browser-e2e.test.mjs    # 6/6 pass
npm run staging:acceptance                      # 10/10 PASS
npm run upgrade:acceptance                      # 6/6 PASS
npm run build                                   # ✓ built in 4.18s
node work/smoke-local-r14.cjs                   # familyId=1 PUT 200 / missing 409 / readback ok / legacy 410 / LOCAL_SMOKE_OK
node work/runtime-smoke-r14.cjs <server-only-dir> # ok:true node=v24.20.0 integrityOk=1 logsContainSecrets=false
```

## 5. CI 运行链接与提交

- 代码提交：`41161951859d489cfd27b15a90735242d106eed2`（分支 `fix/family-switch-data-leak`）
- CI Run：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50235464558 （success，`pull_request`，head `41161951859d489cfd27b15a90735242d106eed2`）
- build-and-smoke：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50235464558/job/154935296528 （success；`Run actions/checkout@v6`、`Run actions/setup-node@v7` 均为 success）
- docker-deploy-acceptance：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50235464558/job/154935296081 （success；`Run actions/checkout@v6`、`Run actions/setup-node@v7` 均为 success）

## 6. 未覆盖项与限制

- **本机无 Docker**：镜像构建/容器/持久化/清理由 CI 真实执行；本地以隔离 server-only 依赖目录启动服务完成等价运行时冒烟，未验证容器命名卷、Compose 网络与缺密钥门禁（均由 CI 覆盖）。
- **Node 补丁版本差异**：本地 `v24.20.0`、CI `v24.24.0`（均为 Node 24 LTS；CI 未固定精确补丁版本）。
- **自托管 Runner 未实测**：仅核对 Action 官方最低 Runner 版本要求（`v2.327.1`/`v2.329.0`），GitHub 托管 `ubuntu-latest` 实跑通过；未在旧版自托管 Runner 上验证失败/兼容行为。
- **镜像平台与供应链**：仅在 `linux/amd64`（GitHub 托管 runner 默认平台）构建验证；未构建 arm64/多架构镜像、未做镜像漏洞扫描/SBOM、未做拉取耗时压测；镜像体积对比为 `docker image inspect` 报告的整数 MB。
- **未改动业务与锁定依赖**：`package-lock.json`、`client/package.json`、`server/package.json` 未修改；`npm warn deprecated`（multer 1.x/uuid/glob）属于既有依赖版本问题，不在本阶段升级范围。
- **未部署生产/未合并 PR**：`main` 未修改，PR #2 保持 open/unmerged；未操作真实用户数据库、媒体文件或生产进程。

---

# 第十五阶段：Multer 安全升级与上传链路专项审计（2026-12-18）

分支：`fix/family-switch-data-leak` → PR #2；代码/锁文件/测试/运行手册提交：`c69e25185484537c4bb7e2b167bafd7bcf978dc7`（父提交 `c9cdf95e6507e6ced09df55a70ebd4abf1a522d1`）；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR #2 `state=open`、`merged=false`。全部测试/升级/Staging 验收在系统临时目录或测试自建子进程中执行；Docker 验收在 GitHub Actions 独立 runner 上以唯一 project（`fvci-*`）与独立随机密钥执行；未部署生产、未操作真实用户数据库/媒体/真实用户进程，未提交任何 PAT/密码/密钥。

## 1. P0：Multer 安全升级（`^1.4.5-lts.1` → `^2.5.0`）

| 项目 | 升级前 | 升级后 |
|---|---|---|
| `server/package.json` 声明 | `multer: ^1.4.5-lts.1` | `multer: ^2.5.0` |
| `package-lock.json` 锁定 | `node_modules/multer@1.4.5-lts.2`（`deprecated`: Multer 1.x 受多个漏洞影响，已在 2.x 修补） | `node_modules/multer@2.5.0`（无 `deprecated` 字段） |
| 实际安装版本（`npm ls multer`） | `1.4.5-lts.2` | `2.5.0`（`busboy@1.6.0`） |
| 传递依赖 | 含 `concat-stream`/`readable-stream`/`mkdirp`/`minimist`/`xtend`/`typedarray`/`isarray`/`core-util-is`/`process-nextick-args` 等 | 上述 10 个旧包已从锁文件移除；仅保留 `append-field`/`busboy`/`type-is` |
| 其他直接依赖 | — | 未改动（未执行 `npm audit fix --force`，无差别升级依赖树） |
| 额外最小补丁（审计驱动） | `semver@7.8.5`；嵌套 `@babel` 下 `semver@6.3.1` | `semver@7.8.6`（server 运行时经 `jsonwebtoken` 使用）；嵌套 6 处 `6.3.1→6.3.2`（`npm update semver`，仅锁文件版本补丁，不改 `package.json` 声明/API） |

**Multer 2.x 与 `upload.js` 兼容性结论**：
- 2.5.0 仍为 CommonJS 默认导出，`multer.diskStorage({ destination, filename })`、`multer({ storage, limits, fileFilter })`、`upload.single('image'|'audio')` 与现有写法兼容；Node 要求 `>=10.16.0`（项目要求 Node 24）。
- 2.5.0 内置更完整的异常清理：等待写入流关闭后删除已上传/部分写入文件，覆盖 `LIMIT_FILE_SIZE`、`LIMIT_UNEXPECTED_FILE`、重复文件、畸形 multipart、客户端 `aborted`/`close`/`error` 等路径；错误类型新增 `LIMIT_PART_COUNT`/`LIMIT_FILE_COUNT`/`LIMIT_FIELD_KEY`/`LIMIT_FIELD_VALUE`/`LIMIT_FIELD_COUNT`/`LIMIT_FIELD_NESTING`/`LIMIT_FIELD_ARRAY_INDEX`/`MISSING_FIELD_NAME`/`INVALID_FIELD_NAME`/`STREAM_DESTROYED`。
- 本阶段对 `upload.js` 的适配：显式增加上传边界 `files:1`、`fields:20`、`fieldSize:64KB`、`parts:24`、`fieldNameSize:100`、`fieldNestingDepth:4`、`fieldArrayIndexLimit:256`（保留 `MAX_FILE_SIZE` 默认 100MB）；原有 `415 unsupported-media-type`、`413 file-too-large`、`400 upload-error` 语义不变；新增畸形 multipart 返回 `400 malformed-multipart`、客户端中断返回 `upload-aborted`（连接已断开时不写响应），不吞掉未知异常（继续 `next(err)`）。上传功能未被关闭、文件限制未被放宽。

## 2. P0：上传链路专项审计

| 审计项 | 现状与结论 | 验证 |
|---|---|---|
| 图片上传 | `POST /api/upload/image` 登录 + 家庭成员校验后 `upload.single('image')`，扩展名/MIME/魔数一致才登记并返回签名 URL | `upload-chain-audit` 合法链路：200、随机文件名、SHA-256 落库/响应一致 |
| 音频上传 | `POST /api/upload/audio` `upload.single('audio')`，`duration` 文本字段；过短/过长跳过 ASR，不影响媒体登记 | `upload-chain-audit` 真实 WAV 上传 200、kind=audio、签名下载 SHA-256 一致 |
| MIME 类型校验 | `resolveType()` 扩展名 + MIME 双匹配，`fileFilter` 阶段拒绝即 415 且不落盘 | 非法扩展名/MIME 组合 3 例均 415 `unsupported-media-type`、无文件无记录 |
| 文件魔数校验 | 落盘后 `detectMediaSignatureFromFile()` 与期望签名比对，不一致 415 `media-type-mismatch` 并清理本次文件 | 文本伪装 PNG、PNG 伪装 JPEG、空文件 3 例均 415、无残留 |
| 文件大小限制 | `MAX_FILE_SIZE`（默认 100MB）超限 413 `file-too-large`；Multer 删除超限部分文件 | `MAX_FILE_SIZE=2048` 上传 4096 字节 → 413、`uploads/` 为空、DB 0 行；2048 内正常 200 |
| 临时文件清理 | `cleanupFailedUpload` 仅删除 `UPLOAD_DIR` 内、文件名匹配的本次上传文件；持久化失败 503 后同样清理 | 类型失败/魔数失败/超限/重复文件/中断/持久化失败注入后 `uploads/` 均无残留；既有文件不受影响 |
| 异常请求处理 | 畸形 boundary/part header/截断表单 → 400 `malformed-multipart`；错误字段名/重复文件/超量字段/超长字段值/超长字段名/嵌套过深/超大数组下标 → 400 `upload-error`；非 multipart → 400；无未处理异常/进程崩溃 | 专项测试覆盖上述全部请求，服务最终 `/health` 200 且仍可处理合法上传 |
| 上传中断资源释放 | Multer 2.5.0 在 `req.aborted/close/error` 时清理已写入/部分写入文件，路由不再产生孤儿文件 | raw HTTP 声明 8MB、写入部分数据后销毁 socket（确认中途文件已出现）→ 5s 内 `uploads/` 清空、DB 0 行；连续 2 次中断后合法上传成功（本机 Windows 与 CI Linux 均通过） |
| SHA-256 完整性 | 上传计算真实内容 SHA-256 写库；下载校验存在性/大小/哈希，异常 409/404；`/integrity` 只读汇总 | 合法链路、篡改/缺失测试（原有 + 新增）全部通过 |
| 签名下载 | HMAC 绑定 `filename+familyId+userId+expires`，校验当前 membership；文件缺失 404、链路有效 | 新增链路与既有 `release-media-e2e`/`media-integrity` 通过 |
| 媒体备份与恢复 | `POST /backup` 写不可变副本；删除源文件后 `/integrity` 报 missing、下载 404；`POST /restore` 校验备份 SHA-256 后恢复 | 新增测试与 Docker 步骤 7 均验证：删除源文件 → missing/404 → restore → 下载字节与 SHA-256 一致 |
| 原型污染/异常字段名 | Multer 2.5.0 `append-field` + 限制；`__proto__[polluted]`/`constructor[prototype][polluted]` 不污染 `Object.prototype`，响应非 5xx，文件数与 DB 记录数一致 | 专项测试断言 `({}).polluted === undefined`、`Object.prototype.polluted === undefined` |
| 路径穿越式文件名 | 客户端文件名 `../../escape.png` 不参与落盘路径；服务端随机命名，文件只落在 `UPLOAD_DIR` | 专项测试断言无目录外文件、文件名为服务端随机格式 |
| 持久化落盘失败 | `registerMediaFilePersisted` 写盘失败返回 503 `persistence-failed`、回滚内存记录，路由清理本次新文件 | 注入 `save()` 抛 ENOSPC → 503、`uploads/` 为空、DB 0 行 |

新增测试文件 `server/tests/upload-chain-audit.test.mjs`（7 项全部通过）：Multer 版本/锁文件一致性、合法图片音频全链路、非法类型与伪造魔数、大小限制、恶意 multipart 与异常字段、上传中断、持久化失败清理。

## 3. 依赖安全审计结果与处置

命令：`npm audit --json`、`npm audit --omit=dev --json`、`npm audit --omit=dev --workspace=server --json`，并按 `package-lock.json` 解析 server 生产依赖闭包（109 个包，0 个 `hasInstallScript`）与审计节点交集核对运行镜像实际暴露面。

| 时间点 | `npm audit`（全部） | `npm audit --omit=dev` | server 生产闭包实际命中 |
|---|---|---|---|
| 升级前（Multer 1.4.5-lts.2 + semver 7.8.5） | 20（critical 2 / high 1 / moderate 17） | 7（critical 1 / high 1 / moderate 5） | —（未单独统计） |
| 仅升级 Multer 2.5.0 后 | 20（critical 2 / high 1 / moderate 17） | 7（critical 1 / high 1 / moderate 5） | — |
| 再应用 semver 补丁后（最终） | 19（critical 2 / high 1 / moderate 16） | 6（critical 1 / high 1 / moderate 4） | **0 critical / 0 high / 2 moderate（`node-cron@3.0.3`、`uuid@8.3.2`）** |

> 说明：本环境 `npm audit` 的 advisory 列表未单列 multer，但 npm 元数据对 `1.4.5-lts.2` 明确标注 `deprecated`（"Multer 1.x is impacted by a number of vulnerabilities, which have been patched in 2.x"）；按要求直接升级到 `2.5.0`。`npm audit --omit=dev --workspace=server` 原始输出仍列出 3 项 moderate（含 `minimatch`），经锁文件闭包核对 `minimatch` 仅存在于 dev/客户端链，不在 server 生产闭包内；`npm audit --omit=dev` 的 cross-spawn/tar/glob 来自 `client` workspace 生产依赖（`@capacitor/cli`/`@capacitor/assets`/`vite-plugin-pwa`），而第十四阶段起运行镜像只安装 server workspace 生产依赖，容器内已断言不含 `@capacitor`/`vue`/`vite`/`@ionic` 等，这些不会进入运行镜像。

### 3.1 高危 / 严重漏洞清单

| 漏洞 | 严重度 | 受影响范围 / 当前版本 | 修复版本 / 可用修复 | 依赖链路（直接/传递） | 处置方案 |
|---|---|---|---|---|---|
| `cross-spawn` 命令注入（GHSA-ghv9-86vm-4v8m 等） | critical | `>=7.0.0 <7.1.1`；当前 `7.0.6` | `>=7.1.1`（最新 `8.0.0`，需匹配上游依赖范围） | 传递依赖，仅 client workspace 生产依赖：`@capacitor/cli→@ionic/utils-subprocess`、`@capacitor/assets→@trapezedev/project` | **不进入运行镜像**（Docker 5b 已断言无 `@capacitor`/`@ionic`）；列入独立客户端工具链升级任务，随 Capacitor 生态升级验证，不在本阶段强升 |
| `tar` 多个高危（GHSA-25mm-r35j-6hgm 等解压边界/DoS 系列） | high | `<=8.0.1`；当前 `7.5.22` | `>=8.0.2`（最新 `8.1.9`） | 传递依赖，仅 client workspace：`@capacitor/cli→tar` | **不进入运行镜像**；列入独立客户端/Capacitor 工具链升级验证任务 |
| `vite` 开发服务器 RCE/路径问题（GHSA-p4f5-76q4-ffq7 等） | critical | `<=6.4.5`；当前 `5.1.4` | `8.4.4`（主版本升级） | 直接依赖，但仅 `client` **devDependencies**（构建工具） | 不进入运行镜像（`--omit=dev` 不安装）；CI 仅执行 `vite build` 不暴露开发服务器；列入后续 Vite 主版本升级专项，不盲目 `--force` |
| `multer` 1.x 多个已知安全漏洞 | 高（npm 标注已弃用） | `<=1.4.5-lts.2`；原 `1.4.5-lts.2` | `2.5.0`（已升级） | 直接依赖（server 运行时） | **本阶段已修复**：升级到 2.5.0，锁文件/运行镜像/专项测试均校验 |

### 3.2 中危漏洞与 deprecated 依赖（区分直接/传递与实际暴露）

| 依赖 | 严重度 / 状态 | 受影响范围 / 当前版本 | 修复版本 | 链路与可达性 | 处置方案 |
|---|---|---|---|---|---|
| `node-cron`（经 `uuid`） | moderate | `3.0.2 - 3.0.3`；当前 `3.0.3`（直接依赖，server 运行时） | `4.6.0`（主版本；改用 `uuid@11`） | `server→node-cron@3.0.3→uuid@8.3.2`；`node-cron` 仅调用 `uuid.v4()` 生成字符串任务名，不经过公告所述 v3/v5/v6 外部 `buf` 路径 | 暂不主版本升级（避免无回归的调度行为变更）；记录为下一阶段独立升级项，升级时复跑调度/上传/全量测试 |
| `uuid` | moderate + deprecated | `<11.1.1`；`8.3.2`（server 运行时，传递）、`7.0.3`（dev 传递，`@trapezedev/project→xcode`） | `11.1.1`+（经 `node-cron@4`） | 8.3.2：node-cron 仅用 v4 字符串；7.0.3：仅 Capacitor 资源生成 dev 工具 | 随 `node-cron@4`/Capacitor 工具链分别升级；不在运行镜像中的 7.0.3 不影响生产 |
| `glob` | moderate + deprecated | `<=14.0.5`；`11.1.0`（dev 传递：`vite-plugin-pwa→workbox-build`）、`13.0.6`（client 生产依赖：`@capacitor/cli→rimraf`） | `>=14.0.6`（最新 `15.0.8`，视上游范围） | 均不在 server 生产闭包 | 不在运行镜像；随 `vite-plugin-pwa`/Capacitor 工具链升级处理；CI 中的 `npm warn deprecated glob@11.1.0` 属构建工具链，非 server 运行时 |
| `semver` ReDoS | moderate | `6.0.0 - 6.3.1 \|\| 7.0.0 - 7.8.5`；原 `7.8.5`（server 经 `jsonwebtoken`、nodemon 及 client 共用）+ 嵌套 6 处 `6.3.1` | `7.8.6` / `6.3.2` | 已通过 `npm update semver` 仅更新锁文件完成补丁升级 | **已修复**（最终审计不再出现该条） |
| `minimatch` | moderate | `7.0.0 - 11.0.7`；`10.2.6` 等 | `>=11.0.8` | dev 传递（`glob→minimatch`、`unplugin-vue-components` 等），不在 server 闭包 | 不进入运行镜像；随客户端构建工具链升级处理 |
| `esbuild`、`terser`、`vite-plugin-pwa`、`workbox-build`、`unplugin-vue-components`、`@capacitor/assets`、`@trapezedev/project`、`xcode`、`nodemon`、`css-select`/`css-what`/`node-html-parser` | moderate | 见 `npm audit --json`；均为构建/开发或客户端依赖（`nodemon` 为 server devDependency） | 多数需主版本或上游修复（如 `vite@8.4.4`、`unplugin-vue-components@32.1.0`、`nodemon` 可非主版本修复） | 均不在 Docker 运行镜像（server-only `--omit=dev --ignore-scripts` 安装，0 个安装脚本） | 记录在案，纳入独立依赖维护窗口升级并回归；本阶段不盲目升级整个依赖树；`nodemon` 仅开发使用，不影响生产 |

CI 安装日志中剩余的 `npm warn deprecated`：`uuid@8.3.2`、`uuid@7.0.3`、`glob@11.1.0`（`multer` 弃用警告已消失）；上述依赖均已区分直接/传递与实际安全影响。

## 4. 全量回归结果

| 测试项 | 本地（Node `v24.20.0`） | CI build-and-smoke（Node `v24.22.3`） |
|---|---|---|
| server tests（含新增 `upload-chain-audit.test.mjs` 7 项） | 138/138 通过 | 138/138 通过 |
| client tests | 37/37 通过 | 37/37 通过 |
| 前端构建（Vite） | 成功（4.10s） | 成功（3.84s） |
| 历史媒体哈希回填专项 + 切换兼容 | — | 8/8 + 3/3 通过 |
| 浏览器 E2E（Playwright） | 6/6 通过 | 6/6 通过 |
| Staging acceptance | 10/10 PASS | 10/10 PASS |
| Schema upgrade acceptance | 6/6 PASS | 6/6 PASS |
| Staging PID safety | 7/7（含于 server 138，本地单跑通过） | 7/7 通过 |
| API 冒烟（登录/家庭/带 `expectedFamilyId` PUT/缺字段 409/读回/旧接口 410） | 通过（familyId=1，PUT 200，缺字段 409，readback ok，legacy 410） | `✅ 全部通过`（familyId=1） |
| 新增上传链路专项（含本机 + Linux CI 的中断清理） | 7/7 通过 | 7/7 通过 |
| 隔离 server-only 安装 + 运行时冒烟 | 通过（见下） | 由 Docker 镜像验收覆盖 |
| Docker 真实部署验收 | 本机无 Docker，未执行 | 全部 PASS（见第 5 节） |

本地关键输出：
```text
node --test server/tests/*.test.mjs             # tests 138 / pass 138 / fail 0
node --test client/tests/*.test.mjs             # tests 37 / pass 37 / fail 0
node --test e2e/release-browser-e2e.test.mjs    # tests 6 / pass 6 / fail 0
npm run staging:acceptance                      # 10/10 PASS
npm run upgrade:acceptance                      # 6/6 PASS
node work/smoke-local-r15.cjs                   # {"familyId":1,"put":200,"missing":409,"readback":true,"legacy":410,"LOCAL_SMOKE_OK":true}
隔离安装：added 113 packages；顶层目录 105；node_modules 1312 文件 36.34MB；multer=2.5.0；semver=7.8.6；sql-wasm.wasm=true
隔离运行时冒烟：{"ok":true,"node":"v24.20.0","multer":"2.5.0","adminFamilyId":1,"memberFamilyId":2,"marker":"r15-…","dbBytes":163840,"uploadBytes":68,"integrityOk":1,"logsContainSecrets":false}
```
说明：隔离 server-only 安装使用与 Docker 运行阶段相同的 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts --no-audit --no-fund`（新锁文件）；`vue`/`vant`/`@capacitor`/`vite`/`@ionic`/`@tencent-ai`/`typescript` 均不存在，`express`/`sql.js`/`bcryptjs`/`jsonwebtoken`/`axios`/`multer`/`node-cron`/`append-field`/`busboy`/`type-is`/`semver` 均存在；冒烟覆盖生产模式启动、首页托管、注册登录、家庭数据、PNG 上传、签名下载、非法类型 415、备份、删除源文件、缺失检测、恢复与哈希校验。依赖安装规模较第十四阶段（127 包 / 36.58MB）略降为 113 包 / 36.34MB（移除 Multer 1.x 旧传递依赖）。

## 5. 真实 Docker 回归（CI run 50240036799 / docker-deploy-acceptance Job 154950183045，容器 Node `v24.24.0`，docker 29.4.2 / compose 5.1.3）

```text
[PASS] 0. Docker 运行环境检查：docker=29.4.2 compose=5.1.3
[PASS] 1. Docker Compose 配置检查：project=fvci-mxslvv6k-3ebed0 container=fvci-mxslvv6k-3ebed0-app hostPort=38099 image=fvci-mxslvv6k-3ebed0-familyvault
[PASS] 2. Docker 镜像构建：id=bc923049123c size=91MB buildMs=27374
[PASS] 3. 缺少 JWT_SECRET：compose up exit≠0，错误指明 JWT_SECRET，容器数为 0
[PASS] 4. 缺少 MEDIA_SECRET：compose up exit≠0，错误指明 MEDIA_SECRET，容器数为 0
[PASS] 5. 启动容器、Docker 健康检查与前端托管：container=8a44963ae9a5 node=v24.24.0 health=healthy /api/health=ok 首页=200 mount=fvci-mxslvv6k-3ebed0_familyvault-data:/app/data
[PASS] 5b. 生产镜像依赖隔离校验：express/sql.js/bcryptjs/jsonwebtoken/axios/multer 等 9 项服务端依赖齐全（multer=2.5.0）；无 vue/vant/@capacitor/vite/@ionic 等客户端工具链；sql.js WASM 初始化与查询、bcryptjs、jsonwebtoken 运行正常；node_modules 包数=105；client/dist 存在且无 client/src
[PASS] 6. 注册、登录与家庭数据写入/读回：user=docker_member familyId=2 marker=docker-persist-d5b939875953
[PASS] 7. 上传媒体/签名下载/备份/完整性：filename=1797575274130-c7b9addd-8d10-4eb2-84fa-20d057fc153c.png sha256=431ced6916a2… 容器内 uploads+media-archive 哈希一致；非法类型 415 无残留；删除源文件后 restore 恢复并校验哈希一致
[PASS] 8. 重建容器（down 保留命名卷 → up）：8a44963ae9a5 → eab0a17abfda，命名卷 fvci-mxslvv6k-3ebed0_familyvault-data 保留并重新挂载，health=healthy
[PASS] 9. 重启后登录/家庭数据/媒体/完整性全部保留：登录/家庭(2)/数据 marker/媒体下载/integrity/uploads+media-archive 哈希全部一致
[PASS] 10. 密钥泄漏检查：容器日志不含 JWT_SECRET/MEDIA_SECRET；状态文件仅含非敏感字段
[PASS] 11. 清理本次唯一 project：project=fvci-mxslvv6k-3ebed0 containers=0 networks=0 volumes=0，verifiedNoResidue=true
[PASS] 无需兜底清理：未发现本次验收状态文件（主流程已清理）
DOCKER_ACCEPTANCE_RESULT={"ok":true,...,"persistence":{"database":true,"uploads":true,"mediaArchive":true},"missingSecretChecks":{"jwt":true,"media":true},"secretLeakCheck":{"containerLogs":false,"stateFile":false},"cleanup":{...,"verifiedNoResidue":true}}
```

镜像体积：第十四阶段 91MB（server-only 依赖 307→127 包后），本阶段维持 91MB（`docker image inspect` 整数 MB，移除 Multer 1.x 旧包后仍在同一取整区间）；容器内 `node_modules` 目录包数 105，确认未重新引入 Vue/Vant/Capacitor 等客户端依赖；server-only workspace 安装、`sql.js` WASM、`bcryptjs`、`jsonwebtoken` 正常。

## 6. CI 运行链接与提交

- 代码/锁文件/测试/运行手册提交：`c69e25185484537c4bb7e2b167bafd7bcf978dc7`（分支 `fix/family-switch-data-leak`）
- CI Run：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50240036799 （success，`pull_request`，head `c69e25185484537c4bb7e2b167bafd7bcf978dc7`）
- build-and-smoke：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50240036799/job/154950183517 （success；server 138、client 37、E2E 6、Staging 10、upgrade 6、PID 7、API 冒烟全部通过）
- docker-deploy-acceptance：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50240036799/job/154950183045 （success；13 个业务步骤 PASS，multer=2.5.0，恢复/持久化/清理全部通过）

## 7. 未覆盖项与限制

- **本机无 Docker**：镜像构建/容器/卷持久化/清理由 CI 真实执行；本地以隔离 server-only 依赖目录启动服务完成等价运行时冒烟。
- **Node 补丁版本差异**：本地 `v24.20.0`、CI build `v24.22.3`、Docker 容器 `v24.24.0`（均为 Node 24 LTS；CI 未固定精确补丁版本）。
- **镜像体积为整数 MB**：`docker image inspect` 仅保留整数 MB，本阶段镜像仍为 91MB，未做分层体积精细对比；仅验证 `linux/amd64`，未做多架构/漏洞扫描/SBOM/压测。
- **未修复的剩余依赖**：server 运行时仍有 `node-cron@3.0.3`/`uuid@8.3.2` 两项 moderate（需 `node-cron@4.6.0` 主版本升级，本阶段按“不无差别升级依赖树”要求记录处置，未实施）；客户端/构建工具链的 critical/high（`vite@5`、`cross-spawn@7.0.6`、`tar@7.5.22` 等）不在运行镜像内，未在本阶段升级，已列入后续独立维护任务；未使用 `npm audit fix --force`。
- **上传审计边界**：异常请求覆盖手工构造的恶意 multipart、字段名/长度/嵌套/数组下标、原型污染、畸形 boundary/part header、文件超限、非法类型/魔数、客户端中断、持久化失败；未做系统化模糊测试/长时间并发压力测试；上传中断测试在本机 Windows 与 CI Linux 均通过，未在 macOS 实跑。
- **未部署生产/未合并 PR**：`main` 未修改，PR #2 保持 open/unmerged；未操作真实用户数据库、媒体文件或生产密钥。

---

# 第十六阶段：剩余依赖安全债务专项治理与依赖安全门禁（2026-12-18）

分支：`fix/family-switch-data-leak` → PR #2。依赖升级与门禁主体提交 `ae0ae49ebc1eee1ba1ca3d3f7b7c3e425c6200b2`（父提交 `84d07b79a76fe76642155d80d185c3717eb6daa8`），真实 CI 验收暴露问题后的修复提交 `3d8a0d3f8bc320eb80dec0bfa9b19f4b94b7a3d4`、`a7bc8b14f584bed451850e357b57feb76beda94c`、`a0f557e1b095fadf3bec69c8c256a223cb22291a`、`82cc687cf433940c079da2e802c207de8e4018e0`；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR #2 `state=open`、`merged=false`。全程未部署生产、未触碰真实用户数据库/媒体/生产密钥，未执行 `npm audit fix --force`。

## 1. 依赖升级清单与 npm audit 前后对比

### 1.1 升级清单（全部为定向升级/定向 `npm update`）

| 范围 | 依赖 | 升级前 | 升级后 | 说明 / 依赖路径 |
|---|---|---|---|---|
| server 运行依赖 | `node-cron` | `3.0.3`（依赖 `uuid@8.3.2`） | `4.6.0`（零依赖） | 直接依赖；移除 `uuid@8.3.2` 与旧调度链 |
| client 依赖（CLI/移动端） | `@capacitor/cli` / `core` / `android` | `8.6.0` | `9.2.0` | 淘汰 `tar@7.5.22`(high)、`cross-spawn@7.0.6`(critical)；要求 Node >= 24、Java 21、Android SDK 37 |
| client 构建 | `vite` | `5.4.21` | `8.4.4` | 修复 critical 等 9 项；Vite 8 改用 `rolldown`，不再安装 `esbuild@0.21.5` |
| client 构建 | `@vitejs/plugin-vue` | `5.2.4` | `6.1.2` | 配套 Vite 8 peer 范围 |
| client 构建 | `unplugin-vue-components` | `0.26.0` | `32.1.0` | 消除 `minimatch@9.0.9` 链路，`VantResolver` 配置不变 |
| 传递依赖 | `@trapezedev/project` / `xcode` / `cross-spawn` / `rimraf` / `tar` / `terser` | `7.1.11` / `3.0.1` / `7.0.6` / `6.1.3` / `7.5.22` / `5.51.2` | `7.1.13` / `4.0.0` / `7.1.2` / `6.1.5` / `8.1.9` / `5.51.4` | 定向 `npm update` 刷新锁文件；移除嵌套 `uuid@7.0.3`、`glob@13.0.6` |
| 精确 override（构建工具） | `workbox-build > glob` | `11.1.0` | `15.0.8` | 无上游修复版本；验证 `globSync` 调用与真实 PWA 构建 78 条 precache |
| 精确 override（开发工具） | `nodemon > minimatch` | `10.2.6` | `11.0.18` | 无上游修复版本；验证 `minimatch`/`match` 匹配行为 |
| 精确 override（开发工具） | `@capacitor/assets > node-html-parser` | `5.4.2`（`css-select 4.3.0` / `css-what 6.2.2`） | `9.0.22`（`css-select 7.0.0` / `css-what 8.1.0`） | 仅本地图标生成 CLI；验证模块加载、选择器与 `innerText` |
| Android 工具链 | Gradle Wrapper / AGP / google-services | `8.14.3` / `8.13.0` / `4.4.4` | `9.8.2` / `9.4.1` / `4.5.0` | 与 `@capacitor/android@9.2.0` 模块及 Capacitor 9 模板一致（wrapper `gradlew`/`gradlew.bat`/`gradle-wrapper.jar`/properties 同步更新） |
| Android SDK 配置 | `variables.gradle` | minSdk 24 / compileSdk 36 / targetSdk 36 / appcompat 1.7.1 / core 1.17.0 / fragment 1.8.9 / webkit 1.14.0 / cordovaAndroid 14.0.1 | minSdk 26 / compileSdk 37 / targetSdk 37 / activity 1.13.0 / appcompat 1.8.0 / core 1.19.1 / fragment 1.9.1 / webkit 1.17.1 / window 1.5.1 / cordovaAndroid 15.1.0 | 对齐 Capacitor 9 模板；Java 21 编译 |

### 1.2 npm audit 前后对比（同一工作区，Node v24.20.0 / npm 11.19.0）

| 时间点 | `npm audit`（全部） | `npm audit --omit=dev` | server workspace `--omit=dev` | server 生产依赖闭包 |
|---|---|---|---|---|
| 升级前（`84d07b79`，阶段 16 基线） | 19（critical 2 / high 1 / moderate 16） | 6（critical 1 / high 1 / moderate 4） | 3 moderate（`minimatch`、`node-cron`、`uuid`；`minimatch` 经核对不在生产闭包） | 109 包，0 安装脚本；2 moderate（`node-cron@3.0.3 → uuid@8.3.2`） |
| 升级后（`82cc687c`，clean `npm ci` 后） | **0**（critical 0 / high 0 / moderate 0 / low 0） | **0** | **0** | **108 包、0 个 `hasInstallScript`、无 `uuid`、0 critical / 0 high / 0 moderate** |

补充：`npm ls --all` 退出码 0（无 `invalid`/`extraneous`）；`node-cron@4.6.0` 零依赖；server 生产闭包不含 `vue`/`vant`/`@capacitor`/`vite`/`@ionic`/`typescript`/`playwright`。19 项基线漏洞已在 `docs/security/dependency-dispositions.json` 全部登记为 `status: "fixed"`（含依赖路径、范围、修复版本、验证方式与剩余风险），策略与执行命令见 `docs/security/DEPENDENCY_SECURITY.md`。

## 2. 服务端运行依赖：node-cron 4.x 与 uuid 传递告警

- `node-cron@3.0.3` 的 `uuid@8.3.2` 告警随 `node-cron@4.6.0` 升级彻底移除（4.6.0 无任何依赖）；未使用 `overrides` 强行替换版本。
- 4.x API / 调度语义变化及验证（`server/tests/dependency-upgrade-r16.test.mjs` 9 项全部通过）：
  - 导出：默认导出与命名导出 `schedule`/`createTask`/`validate`/`validateDetailed`/`parse`/`getTasks`/`getTask`/`setLogger`/`shutdown`。
  - 起始语义：`schedule()` 立即注册并调度（状态 `idle/running`）；v3 `scheduled:false` 对应 v4 `createTask()`（初始 `stopped`，`start()` 后才触发）。
  - 取消/恢复：`stop()` 暂停且可 `start()` 恢复；`destroy()` 永久移除并退出 `getTasks()`；`getStatus()` 返回 `idle/running/stopped/destroyed`。
  - 时区：IANA 时区与 wall-clock 计算（`0 0 1 1 *` + `Asia/Shanghai` 的 `getNextRun()` 为前一日 `16:00:00Z`）；非法时区抛 `Invalid time zone specified`。
  - 防重入/异常：`noOverlap:true` 跳过重叠触发并发出 `execution:overlap`；回调异常触发 `execution:failed`，不使进程崩溃且后续调度继续。
  - 现状核查：`server/src` 当前未导入 `node-cron`、未注册任何定时任务，升级不影响现有运行时行为；后续启用需按 v4 语义接入并补充业务验收。

## 3. 客户端与构建工具链治理

- **Vite 主版本升级（5.4.21 → 8.4.4）**：`@vitejs/plugin-vue@6.1.2`、`vite-plugin-pwa@2.0.0`、`unplugin-vue-components@32.1.0` 与 Vite 8 兼容；锁文件仅保留 1 个 `vite@8.4.4`（`npm dedupe` 清理旧 `5.4.21`/`esbuild@0.21.5`）。构建产物校验：`npm run build` 成功（`✓ built in ~0.5s`），`verify-client-build` PASS（`assets` 66 个文件：38 JS / 28 CSS；`index-BbaYL-Nn.js` + `index-7CFe6PKS.css`；`sw.js` + workbox 运行时 + `manifest.webmanifest`；PWA precache 78 条）。
- **Capacitor 8.6.0 → 9.2.0**：覆盖 CLI/core/android 三包与 Android Gradle 工程，详见第 4 节真实 Gradle 验收；未仅以 `npm install` 成功作为验收。
- **`overrides` 精确覆盖（仅 3 处）**：`workbox-build.glob=15.0.8`、`nodemon.minimatch=11.0.18`、`@capacitor/assets.node-html-parser=9.0.22`，均对真实调用点做过本地兼容冒烟（`globSync` + `getFileDetails` md5、nodemon `minimatch`/`match`、`node-html-parser` 默认导出/`querySelector`/`innerText`），并验证锁文件实际解析生效（`npm ls --all` 0 invalid）。
- `uuid@8.3.2` 与其在旧 `node-cron` 链路、`@trapezedev/project → xcode` 的 `uuid@7.0.3` 均已从锁文件移除；无任何 `audit fix --force` 操作。

## 4. Capacitor 9 Android 真实构建链路验收（CI 迭代修复记录）

真实 CI 首轮（run `50248558624`，head `ae0ae49`）中 `build-and-smoke` 通过，但 Android Job 与 Docker Job 暴露了升级后必须修复的链路问题，逐项修复并复验：

| 轮次 / Run | 现象 | 根因 | 修复 |
|---|---|---|---|
| `50248558624` Android | Gradle 配置 `:capacitor-cordova-android-plugins` 失败：`Could not get unknown property 'cdvPluginPostBuildExtras'`（模板 `build.gradle:56`） | Capacitor 9 仅在存在 Cordova 插件或 `forceCordova` 时才由生成的 `capacitor.settings.gradle` 动态引入 Cordova 工程并生成 `cordova.variables.gradle`；仓库 `settings.gradle` 仍保留 Cap 8 的静态 `include ':capacitor-cordova-android-plugins'`，且 `app/build.gradle` 静态依赖该项目 | `settings.gradle` 移除静态 Cordova include（保留 `apply from: 'capacitor.settings.gradle'`）；`app/build.gradle` 移除静态 `implementation project(':capacitor-cordova-android-plugins')`（由 `capacitor.build.gradle` 按需注入）；布局校验增加防回退断言 |
| 同上 Android 工具链 | Capacitor 9 模块要求 AGP 9.4.1、Gradle 9、Java 21、compileSdk 37、minSdk 26 | 仓库仍为 AGP 8.13.0 / Gradle 8.14.3 / compileSdk 36 / minSdk 24 | 按 Capacitor 9 模板升级 Gradle Wrapper 至 9.8.2、AGP 9.4.1、google-services 4.5.0，`variables.gradle` 对齐模板版本 |
| `50248558624` Docker | 5b 依赖隔离校验抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`（`scripts/docker-acceptance.mjs` 内 `req('node-cron/package.json')`） | `node-cron@4.6.0` 的 `exports` 仅导出主入口，不导出 `./package.json` | 5b 改为从 `require.resolve('node-cron')` 入口向上定位包目录读取 `package.json`（`multer` 同步使用同一逻辑） |
| `50249861803` / `50250305074` Android | SDK 准备步骤 `sdkmanager --install platforms;android-37` 失败：`Failed to find package 'platforms;android-37'` | 新版 Android SDK 平台包按次版本命名（`platforms;android-37.0/37.1/37.2`），runner 已预装 `android-37.x` 与 `build-tools/37.0.0`，不存在 `platforms;android-37` | CI 步骤改为校验 runner 预装的 Platform 37.x / Build-Tools 37.x 存在，不再联网安装 |
| `50250691153` Android | Gradle 9.8.2 启动成功、执行到 `app/build.gradle:36` 失败：AGP 9 不再支持 `getDefaultProguardFile('proguard-android.txt')` | AGP 9 移除含 `-dontoptimize` 的旧默认 ProGuard 文件 | 改用 `getDefaultProguardFile('proguard-android-optimize.txt')`（模板一致），布局校验新增禁止旧文件断言与单测 |

**最终真实验收结果（run `50251146730` / Job `154986544634`，head `82cc687`）**：

```text
[android-build-acceptance] Capacitor 9 Android 构建链路验收
  cap sync 布局校验：PASS appId=com.familyvault.app @capacitor/android=9.2.0 java=21 minSdk=26 compileSdk=37 agp=9.4.1 gradle=9.8.2
Welcome to Gradle 9.8.2!
BUILD SUCCESSFUL in 1m 10s
62 actionable tasks: 62 executed
  APK 校验：PASS bytes=18835574 entries=555 publicFiles=79
ANDROID_ACCEPTANCE_RESULT={"ok":true,"mode":"full","apkPath":"client/android/app/build/outputs/apk/debug/app-debug.apk","appId":"com.familyvault.app","minSdk":26,"compileSdk":37,"agp":"9.4.1","gradle":"9.8.2","capacitorAndroidVersion":"9.2.0","javaVersion":"21","apkBytes":18835574,"entryCount":555,"publicFileCount":79,"hasDex":true,"hasCapacitorConfig":true}
```

APK 由脚本解析 ZIP 中央目录校验：`AndroidManifest.xml`、`classes*.dex`、`resources.arsc`、`assets/capacitor.config.json`、`assets/public/{index.html, assets/index-*.js, assets/*.css, manifest.webmanifest, sw.js, icons/*.png}`、按页面拆分的 JS chunk 均存在，体积 18.8MB、条目 555。Gradle 输出含 `Deprecated Gradle features ... incompatible with Gradle 10` 警告（不影响本次构建，列为后续维护项）；未发现编译/资源/打包错误。

## 5. 依赖安全门禁与 CI 接入

- 新增 `scripts/dependency-security-gate.mjs`（`npm run security:gate`），`build-and-smoke` 在 `npm ci` 后、自动化测试前执行；当前输出：`npm audit` 0/0/0/0、server 闭包 `packages=108 installScripts=0 critical=0 high=0`、处置记录 `total=19 fixed=19`、`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`。
- 规则：server 生产闭包 Critical/High 永远阻断（即使存在 accepted 记录）；全量 Critical/High 必须在 `docs/security/dependency-dispositions.json` 登记（字段完整、`accepted` 仅限非 server-runtime 且必须写剩余风险、`fixed` 记录若仍在审计中出现即失败）；root/server/client `package.json` 与锁文件声明/安装版本一致；overrides 在锁文件解析结果中生效；Dockerfile 运行阶段仅 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts`、仅复制 `client/dist`、不得复制 `client/` 源码。
- CI 工作流：3 个 Job（`build-and-smoke`、`android-build-acceptance`、`docker-deploy-acceptance`），Actions 保持 `checkout@v6` / `setup-node@v7` / `setup-java@v6`（Temurin 21）；Android Job 增加预装 SDK 校验步骤（超时 45 分钟）。
- 新增/更新单测：`dependency-upgrade-r16.test.mjs`（9 项）、`dependency-security-gate.test.mjs`（8 项）、`android-build-acceptance.test.mjs`（3 项，含 Capacitor 9 布局校验正反例）、`ci-actions-docker-deps.test.mjs`（5 项）。

## 6. 全量回归结果

| 测试/验收项 | 本地（Node `v24.20.0`） | CI run `50251146730`（Node `v24.24.0`，head `82cc687`） |
|---|---|---|
| 依赖安全门禁 | PASS（0 errors / 0 warnings） | PASS（`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`） |
| server tests | **159/159** 通过（含新增依赖升级/门禁/布局测试） | **159/159** 通过 |
| client tests | **37/37** 通过 | **37/37** 通过 |
| 前端构建 + `verify-client-build` | PASS（assets 66，precache 78） | PASS（`CLIENT_BUILD_RESULT={"ok":true,"errors":0,"precacheCount":78}`） |
| 历史媒体哈希回填 + 切换兼容专项 | — | 8/8 + 3/3 通过 |
| 浏览器 E2E（Playwright） | 阶段 15 基线通过（本轮未改前端运行逻辑） | 6/6 通过 |
| Staging acceptance | 阶段 15 基线通过 | 10/10 PASS（含步骤 5 媒体上传/签名下载/备份/恢复） |
| Schema upgrade acceptance | 阶段 15 基线通过 | 6/6 PASS |
| PID safety | — | 7/7 通过 |
| API 冒烟（登录/家庭/带 `expectedFamilyId` PUT/缺字段 409/读回/旧接口 410） | 通过（阶段 16 升级后本地实测 `LOCAL_SMOKE_OK=true`，familyId=1，PUT 200，missing 409，legacy 410） | `✅ 全部通过` |
| 隔离 server-only 安装 + 运行时冒烟 | 通过（added 113 / topLevel 105 / 36.98MB / cron=4.6.0 / multer=2.5.0 / uuidPresent=false；运行时冒烟 ok=true） | 由 Docker 真实镜像验收覆盖 |
| Capacitor Android 布局校验（`--sync-only`） | PASS（minSdk 26 / compileSdk 37 / AGP 9.4.1 / Gradle 9.8.2 / Java 21） | PASS（cap sync 布局校验） |
| Android 真实 Gradle Debug 构建 + APK 校验 | 本机无 Android SDK/JDK 21，未执行 | **PASS**（BUILD SUCCESSFUL 1m10s，62 tasks，APK 18,835,574 bytes / 555 entries） |
| Docker 真实部署验收 | 本机无 Docker，未执行 | **PASS**（13 步全部通过） |

## 7. 真实 Docker 验收（run `50251146730` / Job `154986545066`，容器 Node `v24.24.0`，docker 29.4.2 / compose 5.1.3）

```text
[PASS] 0. Docker 运行环境检查：docker=29.4.2 compose=5.1.3
[PASS] 1. Compose 配置检查：project=fvci-mxsosbjq-de69c8 container=fvci-mxsosbjq-de69c8-app hostPort=40145
[PASS] 2. Docker 镜像构建（多阶段）：image=fvci-mxsosbjq-de69c8-familyvault id=b000653428e2 size=91MB buildMs=19606
[PASS] 3. 缺少 JWT_SECRET：compose up exit≠0，指明 JWT_SECRET，容器数 0（48ms）
[PASS] 4. 缺少 MEDIA_SECRET：compose up exit≠0，指明 MEDIA_SECRET，容器数 0（46ms）
[PASS] 5. 启动容器/健康检查/前端托管：container=e432869df137 node=v24.24.0 health=healthy /api/health=ok 首页=200
[PASS] 5b. 生产镜像依赖隔离校验：9 项服务端依赖齐全（multer=2.5.0，node-cron=4.6.0，uuid 已移除）；无 vue/vant/@capacitor/vite/@ionic 等客户端工具链；sql.js WASM 初始化与查询、bcryptjs、jsonwebtoken 正常；node_modules 包数=105；client/dist 托管且无 client/src（173ms）
[PASS] 6. 注册、登录与家庭数据写入/读回：user=docker_member familyId=2 marker=docker-persist-dd3032ade869
[PASS] 7. 上传媒体、签名下载、备份与完整性：filename=1797580138913-7e3f6b93-…png sha256=431ced6916a2… 容器内 uploads+media-archive 哈希一致；非法类型 415 无残留；删除源文件后 restore 恢复并校验哈希一致
[PASS] 8. 重建容器（down 保留命名卷 → up）：e432869df137 → 786a3dffb5a2，命名卷 fvci-mxsosbjq-de69c8_familyvault-data 保留并重新挂载，health=healthy
[PASS] 9. 重启后登录/家庭数据/媒体/完整性全部保留
[PASS] 10. 密钥泄漏检查：容器日志不含 JWT_SECRET/MEDIA_SECRET；状态文件仅含非敏感字段
[PASS] 11. 清理本次唯一 project：containers=0 networks=0 volumes=0，verifiedNoResidue=true
[PASS] 无需兜底清理：未发现本次验收状态文件（主流程已清理）
DOCKER_ACCEPTANCE_RESULT={"ok":true,...,"persistence":{"database":true,"uploads":true,"mediaArchive":true},"missingSecretChecks":{"jwt":true,"media":true},"secretLeakCheck":{"containerLogs":false,"stateFile":false},"cleanup":{...,"verifiedNoResidue":true}}
```

## 8. CI 运行链接与提交

- 主体提交（依赖升级 + 门禁 + 测试 + 文档）：`ae0ae49ebc1eee1ba1ca3d3f7b7c3e425c6200b2`
- CI 修复提交：`3d8a0d3f8bc320eb80dec0bfa9b19f4b94b7a3d4`（Docker 5b + Capacitor 9 Android 工程/工具链）、`a7bc8b14f584bed451850e357b57feb76beda94c`（Android SDK 诊断）、`a0f557e1b095fadf3bec69c8c256a223cb22291a`（校验预装 SDK 37.x）、`82cc687cf433940c079da2e802c207de8e4018e0`（AGP 9 ProGuard 文件）
- 最终全绿 CI Run：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50251146730 （`conclusion=success`，head `82cc687cf433940c079da2e802c207de8e4018e0`）
  - build-and-smoke：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50251146730/job/154986545002 （success）
  - android-build-acceptance：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50251146730/job/154986544634 （success）
  - docker-deploy-acceptance：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50251146730/job/154986545066 （success）
- 中间失败/迭代 Run（均已定位并修复）：`50248558624`（build success；Android `cdvPluginPostBuildExtras`、Docker `ERR_PACKAGE_PATH_NOT_EXPORTED`）、`50249861803`（build + Docker success；Android `platforms;android-37` 不存在）、`50250305074`（SDK 诊断）、`50250691153`（build + Docker success；Android `proguard-android.txt`）。

## 9. 未覆盖项与限制

- **本机无 Docker / Android SDK / JDK 21**（本机为 JDK 17）：真实 Gradle Debug 构建、APK 打包与 Docker 镜像/容器/卷验收均由 GitHub Actions 独立 runner 执行；本地仅完成 `--sync-only` 布局校验、隔离 server-only 安装与运行时冒烟，未以本地结果替代 CI 真实构建。
- **Node 版本差异**：本地 `v24.20.0`、CI runner `v24.24.0`（均为 Node 24 LTS；未锁定精确补丁版本）。
- **Android minSdk 提升**：Capacitor 9 将 `minSdkVersion` 由 24 提升到 26，Android 7.x（API 24/25）设备将不再受支持；需产品/发布侧确认设备覆盖范围。
- **Android 运行时未验证**：CI 仅完成 `assembleDebug` 与 APK 结构校验（manifest/dex/resources/assets/PWA 产物），未在模拟器或真机安装启动、未验证 WebView 加载线上站点/录音权限/离线 PWA 缓存；未验证 release 签名构建与 AAB 上架产物（签名配置与 `keystore.properties` 未改动，CI 使用 debug 构建）。
- **Gradle 弃用警告**：Gradle 9.8.2 报告部分弃用特性将在 Gradle 10 失效，本次构建通过，列为后续工具链维护项。
- **剩余依赖处置**：`docs/security/dependency-dispositions.json` 19 项均标记 `fixed`；3 处 `overrides` 待上游发布修复版本后移除；未进行无差别依赖升级、未执行 `npm audit fix --force`、未做第三方依赖源码级人工审计或 SBOM 生成。
- **未部署生产 / 未合并 PR**：`main` 未修改，PR #2 保持 open/unmerged；未触碰真实用户数据库、媒体或生产密钥；等待技术负责人独立复核。

---

# 第十七阶段：移动端发布验收与运行时兼容性（2026-12-21）

> 范围：保持 Capacitor 9.2.0 / minSdk 26 不变，通过 GitHub Actions Android 模拟器（API 26/34/36）完成真实安装、启动与功能验收；评估 Release APK/AAB（仅 CI 临时测试签名）；核实并增加 Node 24/26 CI 兼容矩阵；复核 `.gitattributes` LF 规则与 `git diff` 差异构成；补充回归与安全审查。`main` 始终为 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507`，PR #2 保持 open/unmerged；未部署生产、未上传应用商店、未操作任何真实用户数据或生产密钥。**本阶段不自行宣布可发布，等待技术负责人独立复核。**

## 1. 提交与 CI 结果

- 本阶段代码/测试提交（均在 `fix/family-switch-data-leak`）：
  - `dfcfd88e`：模拟器验收脚本、Release APK/AAB 校验、Node 24/26 兼容矩阵与移动端运行时基础修复
  - `2a719a35`：aapt2 `minSdkVersion`/响应 `data` 形状解析、apksigner 诊断补充
  - `8157ae5a`：Vite `build.target: ['chrome69']`、模拟器启动/欢迎页竞态与 Gradle 限流重试
  - `714565d7`：WebView 69 运行时 polyfill（`globalThis` / `Object.fromEntries`）、apksigner V2 签名解析、图谱节点选择器
  - `a232d054`：AAB `jarsigner`/`keytool` 证书解析（兼容 CI 临时证书过期警告）、WebView 69 语法兼容、登录落盘等待、文件选择器与照片基线竞态
  - `c66f447e`：测试源改为 `http://localhost:3100`（`adb reverse` 安全上下文）覆盖录音权限与 PWA 离线缓存；Service Worker 补齐 `Promise.allSettled`（`sw-polyfill.js`）
  - `5259cdea`：补记 `file-chooser` 结果；权限弹窗检测改为焦点轮询并恢复 API 26 SystemUI 崩溃弹窗
  - `ae5e27d5`：WebView CDP 连接断开后重建独立连接并重试；API 26 隐藏系统错误弹窗
  - `66af8edd`：失败时保留 logcat/截图/焦点证据；ci.yml 步骤名同步 localhost 测试源
  - `40127a66`：权限弹窗拒绝点击多轮重试（去除点击前截图慢操作）；应用被系统 provider 进程回收（非自身崩溃）时重试检查
  - `8df686af`：模拟器验收稳定化——API 26 权限验证期间临时停用 SystemUI 并在结束后恢复、崩溃弹窗关闭后按缓存拒绝坐标重点击；家庭加入输入/确认弹窗重试（不放宽任何断言）
  - `9eb2e84d`：本报告、运行手册与依赖安全文档更新（该文档提交自身的 CI run `50771072978` 仅模拟器 API 26/36 因上述两项环境抖动失败；`8df686af` 稳定化后全绿）
- **最终全绿 CI Run**（最终 head `8df686afef9089c82f43dd886befd3b3faed1074`，8 个 Job 全部 success）：
  https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925
  - `build-and-smoke`：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925/job/156678296723
  - `node-runtime-compat (Node 24)`：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925/job/156678296366
  - `node-runtime-compat (Node 26)`：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925/job/156678296962
  - `android-build-acceptance`：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925/job/156678296876
  - `android-emulator-acceptance (API 26)`：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925/job/156678296851
  - `android-emulator-acceptance (API 34)`：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925/job/156678297011
  - `android-emulator-acceptance (API 36)`：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925/job/156678296970
  - `docker-deploy-acceptance`：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50772464925/job/156678296969
  - 代码提交 `40127a66` 的独立 Run `50769265027` 亦为 8 Job 全 success（三 API 均 20/20）。
- 迭代 Run（失败原因均已定位并修复，未通过削弱断言或伪造通过绕过）：
  - `50259099750`/`50260143241`：Android 构建 aapt2 解析、AAB 签名校验解析（`jarsigner -strict` 对临时证书过期警告误报）、模拟器 API 26 WebView 69 语法错误（`?.`/`??`）与旧工具链兼容
  - `50261462629`/`50262654627`：WebView 69 缺 `globalThis`/`Object.fromEntries`；模拟器启动/登录落盘竞态
  - `50761776695`：`10.0.2.2` 非安全上下文导致 `navigator.mediaDevices` 与 Service Worker 不可用 → 改为 `localhost:3100` + `adb reverse` + `sw-polyfill.js`
  - `50763526544`/`50764469958`：API 34/36 逐步通过；API 26 SystemUI 崩溃弹窗遮挡、API 34 CDP 调试连接断开
  - `50765872292`/`50767466372`：API 34 权限拒绝点击前截图延迟导致崩溃弹窗再次遮挡、GMS 模块配置变更自重启触发系统回收应用（`FontsProvider` provider 依赖死亡）；补充失败现场 logcat/截图与精确重试条件后，Run `50769265027`（head `40127a66`）三个 API 首次 20/20 全通过
  - `50771072978`（文档提交 `9eb2e84d`）：代码未变，仅模拟器环境再次抖动——API 26 崩溃弹窗在 dump 与点击之间重新遮挡导致拒绝点击落空（1 次点击/10 轮未捕获可见窗口）、API 36 家庭加入点击后确认弹窗未弹出；`8df686af` 增加 API 26 权限验证期间临时停用 SystemUI / 缓存拒绝坐标重点击与家庭加入输入确认重试（仍严格要求确认弹窗与切换断言），Run `50772464925` 全部 8 Job 全绿，三 API 均 20/20
  - `50773720486`（文档提交 `318cf2c9`）：API 34 再次发生 GMS 自重启回收应用，命中 `back-navigation` 的系统回收重试，但重试未重新启动应用导致仍失败；随后在系统回收重试中为 `back-navigation` 增加 `onRetry`（关闭旧连接 → `launchFresh` 重启应用 → 重跑首页/关于/返回键检查），不改变任何断言

## 2. Android 模拟器真实验收（API 26 / 34 / 36，全部 20/20 PASS）

运行方式：CI `android-emulator` Job 使用 `reactivecircus/android-emulator-runner@v2.38.0`、`target: google_apis`、`arch: x86_64`、KVM 硬件加速、`-no-window -gpu swiftshader_indirect -no-snapshot -no-boot-anim -no-metrics`；`--build-only` 仅以 `CAPACITOR_SERVER_URL=http://localhost:3100` 构建验收 APK，`--run` 在模拟器内真实 `adb install` 并逐项执行；测试服务端为临时目录隔离实例（临时数据库/上传目录/独立端口），结束时清理。证据（`result.json`、截图、失败时 `failure-logcat.txt`/`failure-screen.png`/`failure-focus.txt`）按 API 上传 artifact，保留 14 天。

| API | Android | 系统 WebView | 结果 | 汇总 |
|---|---|---|---|---|
| 26 | 8.0.0 | Chrome/WebView `69.0.3497.100` | **20/20 PASS** | `total=20 pass=20 fail=0 notCovered=0` |
| 34 | 14 | `com.google.android.webview 113.0.5672.136` | **20/20 PASS** | `total=20 pass=20 fail=0 notCovered=0` |
| 36 | 16 | `com.google.android.webview 133.0.6943.137` | **20/20 PASS** | `total=20 pass=20 fail=0 notCovered=0` |

覆盖矩阵（同一套 20 项在 API 26/34/36 均实际执行并通过）：

| # | 验收项 | 结果 | 关键证据（API 26 / 34 / 36 实测） |
|---|---|---|---|
| 1 | `install` APK 真实安装 | PASS×3 | `adb install -r -t` → `Performing Streamed Install / Success` |
| 2 | `launch` 启动与 WebView 加载 | PASS×3 | origin=`http://localhost:3100`，UA 为系统 WebView（`Android 8.0.0; wv` / 14 / 16），`capacitor=true` |
| 3 | `register` UI 注册（含邀请码） | PASS×3 | 创建账号与家庭 A，token 正常写入（len=189） |
| 4 | `data-write` UI 写入家庭数据 | PASS×3 | 新增传家宝 `EmuHeirloomA` 并渲染卡片 |
| 5 | `data-read` 重载后服务端读回 | PASS×3 | 服务端持久化 + 整页重载后 UI 读回一致 |
| 6 | `media-upload-image` 真实 PNG 上传 | PASS×3 | 经应用内 `input[type=file]` change 上传合法 PNG；toast `添加成功/正在上传…/已上传` |
| 7 | `media-download-image` 下载与完整性 | PASS×3 | `status=200 bytes=70 hex=89504e470d0a1a0a contentType=image/png`，`/api/upload/integrity` 全部 `ok` |
| 8 | `file-chooser` 系统文件选择器 | PASS×3 | 点击上传后系统选择器在前台：API 26 `com.android.documentsui/.picker.PickActivity`；API 34/36 `PhotoPickerGetContentActivity`；返回键关闭 |
| 9 | `media-upload-invalid` 非法上传异常 | PASS×3 | toast `上传文件内容与扩展名/MIME 类型不一致`，照片数量不变、应用不崩溃 |
| 10 | `family-switch` 家庭切换与隔离 | PASS×3 | A→B：`activeFamily=3`、`archiveKeys=1`、列表仅 `BFamilyHeirloom`（无 A 数据） |
| 11 | `logout` 退出登录 | PASS×3 | token/active 清理，旧作用域归档 2 个 |
| 12 | `login` UI 登录 | PASS×3 | 登录成功，`activeFamily=3` |
| 13 | `back-exit` 无历史时返回键退出 | PASS×3 | 返回键退出 Activity，焦点回到 launcher |
| 14 | `state-restore` 强停后重进恢复 | PASS×3 | `force-stop` 后重进自动登录，`activeFamily=3`，仅 B 数据，token/作用域保留 |
| 15 | `back-navigation` 有历史时返回键回退 | PASS×3 | `/about` → `/` 且应用保持前台 |
| 16 | `record-permission-request` 录音权限弹窗与拒绝 | PASS×3 | 真实系统弹窗：API 26 `Allow/DENY/ALLOW`；API 34/36 `While using the app/Only this time/Don’t allow`；点击拒绝（最终 Run 中 API 26 为崩溃弹窗遮挡后按缓存坐标第 2 轮成功，API 34/36 1 次成功）→ toast `麦克风权限被拒绝，请在浏览器设置中允许访问麦克风`，录音按钮恢复、页面存活 |
| 17 | `record-upload` 授权后录音上传与音频校验 | PASS×3 | 真实 `getUserMedia` 录音并上传：`bytes=12515/11088/10683`（API 26/34/36）、`hex=1a45dfa3`（WebM/EBML 魔数）、`audio/webm`，语音消息生成，完整性 `ok` |
| 18 | `webview-offline-recovery` 断网与恢复 | PASS×3 | 关闭宿主机测试服务端后 SW 以预缓存外壳进入 `/isolation-failure`（`controller=true`），不渲染旧家庭数据、token/activeFamily 保留；恢复监听后点击「重试归档并继续」回首页 |
| 19 | `pwa-offline-cache` Service Worker 缓存 | PASS×3 | SW 激活并接管（`controller=true`），1 个缓存共 75 个资源，预缓存包含 `index.html` |
| 20 | `no-app-crash` 全程无应用崩溃 | PASS×3 | logcat 无 `FATAL EXCEPTION`；WebView `Runtime.exceptionThrown=0` |

关键兼容性与测试环境修复（均为移动端真实运行问题，而非仅构建/脚本层面）：

- **安全上下文**：Android WebView 在非安全 `http://10.0.2.2:3100` 下不提供 `navigator.mediaDevices.getUserMedia` 与 Service Worker；改为 `http://localhost:3100` 并由脚本 `adb reverse tcp:3100 tcp:3100` 映射到宿主机隔离服务，测试结束清理。仓库源 `AndroidManifest.xml` 保持干净（仅 `allowBackup="false"`，无 `networkSecurityConfig`），测试用 `network_security_config.xml` 仅由 Capacitor 在 `--build-only` 临时生成并在 finally 恢复。
- **WebView 69（Chromium 69）兼容**：`client/vite.config.js` 设 `build.target: ['chrome69']`；`client/index.html` 内联 ES5 polyfill 补齐 `globalThis`、`Object.fromEntries`；新增 `client/public/sw-polyfill.js` 以 ES5 补齐 `Promise.allSettled`（Workbox 7 `doneWaiting()` 依赖），并在 `workbox.importScripts` 中最先注入；验收脚本 `pageEval` 字符串去除 `?.`/`??`（Chrome 69 语法错误）。
- **CDP 调试连接恢复**：模拟器 WebView 渲染进程重建/调试连接中断时，`WebViewPage.connect` 每次新建独立 `CdpConnection`，`reconnect()` 重新发现 devtools 目标，`cdpSend()` 对连接类错误重连一次并重发（`pageEval`/`navigate` 统一走该封装）。
- **API 26 SystemUI 崩溃循环（环境问题）**：该模拟器 SystemUI 在 `GrantPermissionsActivity` 显示时因 `KeyguardViewMediator.setOccluded → NavigationBarFragment` 空引用反复 NPE（约每 3s 重启一次），其 “System UI has stopped” 弹窗长期遮挡权限弹窗，且弹窗坐标与权限弹窗重叠。处理：启动后 `settings put global hide_error_dialogs 1`、关闭锁屏（`locksettings set-disabled true` + `wm dismiss-keyguard`）；权限验证期间尝试 `pm disable-user --user 0 com.android.systemui` 临时停用 SystemUI（验证后 `pm enable` 恢复；最终 Run 中该方式成功，权限弹窗无遮挡出现）；同时保留崩溃弹窗关闭 + 焦点轮询快速 dump 检测权限弹窗、检测后**立即**点击拒绝（移除点击前截图慢操作）并在崩溃弹窗再次遮挡时按缓存拒绝按钮坐标关窗后重点击的多轮重试；停用失败时自动回退到该逻辑。
- **API 34 模拟器 GMS 自重启回收应用（环境问题）**：GMS 因模块配置变更自重启（`ChimeraModuleLdr ... forcing restart`），Android 因 `FontsProvider` provider 所在进程死亡级联回收本应用。处理：`step()` 对 `state-restore`/`back-navigation`/`record-permission-request` 仅在满足“错误为进程/CDP 类 + `pidof` 为空 + logcat 无本应用 `FATAL EXCEPTION` + logcat 存在 `Killing <pid>:com.familyvault.app... depends on provider`”时重试一次，其中 `back-navigation` 通过 `onRetry` 重新启动应用后重跑；**应用自身 FATAL 崩溃或业务断言失败一律直接失败，不重试掩盖**。Run `50769265027` 与 `50772464925` 未触发该重试；Run `50773720486` 触发时暴露 `back-navigation` 重试缺少应用重启，已修复并在后续提交验证。
- **其它运行竞态修复**：登录后等待 1.6s 使 WebView `localStorage` 异步落盘再 force-stop；非法上传前等待照片网格渲染基线；`file-chooser` 状态补记；权限弹窗按钮正则兼容 API 26（`ALLOW/DENY`）与 API 34/36（`While using the app/Only this time/Don’t allow`）；家庭加入在输入邀请码并点击后等待确认弹窗，未出现则重新输入并再次点击（最多 3 次，仍严格要求确认弹窗出现与切换后隔离结果）。

## 3. Release APK / AAB 产物评估（仅 CI 临时测试签名）

由 `scripts/android-build-acceptance.mjs --release` 在 CI 真实 Gradle 构建并校验（`aapt2` 解 manifest、`apksigner verify --verbose --print-certs` 解 APK 签名、AAB 经 `jarsigner -verify`（去掉 `-strict`，避免 2 天有效期临时证书的“即将过期”警告误报为失败）+ `keytool -printcert -jarfile` 解析 DN/SHA-256、bundletool 1.18.3 校验 AAB manifest）。CI 临时签名材料与 `keystore.properties` 在构建后清理（CI 另检查仓库无 `*.jks`/`*.keystore`/`keystore.properties`）。

| 产物 | 大小 / 条目 | 包名 / 版本 | minSdk / targetSdk / compileSdk | 权限 | 签名证书 |
|---|---|---|---|---|---|
| Debug APK | 18,842,444 bytes / 556 entries | `com.familyvault.app` / `versionCode=1, versionName=1.0` | 26 / 37 / 37 | `INTERNET`、`MODIFY_AUDIO_SETTINGS`、`RECORD_AUDIO`、`com.familyvault.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` | `C=US, O=Android, CN=Android Debug`（SHA-256 `d2a71e57…f66a656360`） |
| Release APK | 12,380,043 bytes / 553 entries | 同上 | 同上 | 同上 | `CN=FamilyVault CI Temporary Test, OU=CI Only, O=FamilyVault CI, L=CI, ST=CI, C=CN`（SHA-256 `86df1e753123a152be31fc61e5cd04c192557e03148eb9fd4b90626e9581e57a`） |
| Release AAB | 12,219,854 bytes / 561 entries | 同上 | 同上 | 同上 | 同上（CI 临时证书；`jarsigner` 验证通过，`keytool` 指纹一致） |

- 三个产物 `capConfig` 均为生产配置：`serverUrl=https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY`、`cleartext=false`、`androidScheme=https`；Debug/Release/AAB 均含 dex、Capacitor 配置与 PWA 产物（`hasDex=true`、`hasCapacitorConfig=true`、公开文件 80）。
- 工具链：Capacitor Android `9.2.0`、Gradle `9.8.2`、AGP `9.4.1`、Java `21`、minSdk `26`（保持不降级）、compileSdk/targetSdk `37`。
- **未使用生产签名密钥**：AAB/Release APK 仅用 CI 构建期生成并清理的临时测试证书；未上传 Google Play/应用商店；未验证商店上架所需的生产签名、Play App Signing、版本升级与商店政策项（未覆盖，见第 7 节）。

## 4. Node.js 运行时兼容性（Node 24 / 26）

- LTS 状态修正（文档与测试同步）：Node.js 24 为 **Maintenance LTS**（2025-10-28 进入 LTS，2026-10-20 进入维护期，2028-04-30 结束）；Node.js 26 为当前 **Active LTS**（2026-10-28 进入 LTS）；Node.js 20 已停止维护不再支持。已更新 `README.md`、`docs/QUICKSTART.md`、`docs/RELEASE_OPERATIONS_RUNBOOK.md`（2.1/2.2 节）并由 `node-runtime-version.test.mjs` 校验。
- CI `node-runtime-compat` 矩阵（独立 Job，不改变生产 Docker 与主构建的 Node 24）：Node `v24.24.0` 与 `v26.15.0` 均为 success：依赖门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；服务端测试 **172/172**；客户端测试 **37/37**；前端构建 `CLIENT_BUILD_RESULT={"ok":true,"errors":0,"precacheCount":79}`；Capacitor 9 布局校验 PASS（minSdk 26 / compileSdk 37 / AGP 9.4.1 / Gradle 9.8.2 / Java 21）。
- 本地 Node `v24.20.0`：server **172/172**、client **37/37** 通过；`scripts/android-emulator-acceptance.mjs` 语法检查通过。
- 生产 Docker 仍为 Node 24（`docker-deploy-acceptance` 容器内 `node=v24.24.0`，13 步全 PASS，含 5b 生产依赖隔离校验）；未将生产 Docker 升级到 Node 26，Node 26 仅作运行时兼容性验证。

## 5. 差异与回归审查

- **`.gitattributes` LF 规则生效复核**：在 `core.autocrlf=true` 的全新克隆中检出当前分支（221 个跟踪文件），`git ls-files --eol` 结果：`162 i/lf w/lf`、`59 i/-text w/-text`（二进制），`w/crlf=0`，证明 `* text=auto eol=lf` 与二进制规则真实生效（此前观察到的 CRLF 为旧检出缓存）。
- **差异构成**（`origin/main...` 截至代码提交 `8df686af`，110 个文件；本报告等文档提交仅追加文档内容）：
  - 原始统计：`27700 insertions(+), 3016 deletions(-)`
  - `--ignore-space-at-eol`：`27692 insertions(+), 3008 deletions(-)`
  - 差异仅 8 个文件各 1 行 EOL 噪声（`client/android/settings.gradle`、`client/android/variables.gradle`、`package.json`、`server/package.json`、`server/src/app.js`、`server/src/models/database.js`、`server/src/routes/capsule.js`、`server/src/routes/graph.js`）；二进制 `gradle-wrapper.jar` 为格式替换（43764 → 48749 bytes），无逻辑变化。不存在被空白差异掩盖的逻辑改动。
  - 第十七阶段增量（`e5c4bf52..8df686af`）：20 个文件，`3645 insertions(+), 71 deletions(-)`。
- **回归覆盖**（最终 Run `50772464925`）：
  - `build-and-smoke`：server **172/172**、client **37/37**、依赖门禁 ok、前端构建 + PWA 产物校验（precache 79）ok、历史媒体哈希回填专项 **8/8**、切换兼容专项 **3/3**、真实浏览器 E2E **6/6**（含家庭隔离、登录退出、媒体完整性、localStorage 异常与隔离页）、PWA 离线缓存与网络恢复 E2E **1/1**、Staging 部署验收 10 步 `ok:true`、Schema 升级验收 6 步 `ok:true`、PID safety **7/7**、API 冒烟 `✅ 全部通过`。
  - `android-emulator-acceptance`：API 26/34/36 各 20/20，覆盖家庭切换隔离、退出/登录、媒体上传下载与完整性、录音权限/录音上传、离线 PWA 与隔离恢复、状态恢复、返回键、无崩溃。
  - `android-build-acceptance`：Debug APK、Release APK、Release AAB 构建与 manifest/权限/签名校验全部 PASS。
  - `docker-deploy-acceptance`：真实 Docker 镜像构建、缺密钥 fail-closed、启动/媒体/备份恢复/重建持久化/密钥泄漏检查/清理 13 步全部 PASS。

## 6. 安全与权限审查

- Android 权限仅 `INTERNET`、`MODIFY_AUDIO_SETTINGS`、`RECORD_AUDIO` 与应用内部 `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`；无存储、定位、相机、后台、外部存储等不必要权限；`AndroidManifest.xml` 保持 `allowBackup="false"`。
- 仓库与 CI 中无生产签名密钥、无 `*.jks/*.keystore/keystore.properties`；Release APK/AAB 仅 CI 临时测试证书且构建后清理；生产构建配置 `cleartext=false`、`androidScheme=https`。
- 模拟器验收使用临时目录隔离服务端与临时数据库、独立端口与 `adb reverse` 本机映射；不访问生产域名、不读写真实用户数据；测试结束清理 reverse、临时目录与本地文件。
- 未修改 `main`，未合并 PR，未部署生产，未上传应用商店。

## 7. 未覆盖项与限制

- **真机人工验收未执行**：本环境仅有 Android 模拟器（API 26/34/36，x86_64），未在实体 Android 8.0/14/16 设备上人工验证真实麦克风硬件录音质量、听筒/扬声器切换、来电/音频焦点打断、指纹/锁屏与后台切换、弱网/基站切换、厂商 ROM 权限弹窗差异、真实文件选择器与相册交互、存储空间不足等场景；发布前需在真实设备补验并留档。
- **应用商店发布链路未验证**：未使用生产签名密钥、未执行 AAB 上传/审核/Play App Signing/内部测试轨道；本阶段产物仅用于验证构建与元数据，不能直接作为商店上架包。
- **iOS/其它平台未构建验收**（不在本阶段范围）；Android 8.0 以下不受支持（minSdk 26 保持不降级，需发布侧确认设备覆盖策略）。
- **API 26 WebView 为 Chrome 69.0.3497.100**：已通过 polyfill 与构建降级在该内核下实测通过；极老旧 WebView 的性能、硬件加速解码与未来新特性不在覆盖范围。
- **模拟器环境脆弱性**：API 26 SystemUI 崩溃循环与 API 34 GMS 自重启属于系统镜像缺陷；验收脚本中的错误弹窗隐藏、锁屏关闭、API 26 权限验证期间临时停用 SystemUI（验证后恢复）与“仅 provider 级联回收且无应用 FATAL 时重试一次”均为测试环境适配，不改变被测应用逻辑，也不掩盖应用自身崩溃或业务断言失败；系统级联回收重试逻辑在最终 Run 中未触发。
- **Node 24/26**：Node 26 仅通过 CI 兼容矩阵验证，未在生产 Docker/生产环境部署验证；生产仍固定 Node 24。
- 未进行真机性能/耗电/启动时长基准测试；未做第三方依赖源码级审计与 SBOM 生成。

# 第十八阶段：验收工具安全修复、Android 7.0 可行性与发布门禁（2026-12-21）

本阶段目标：修复 Android 验收脚本修改设备系统设置的安全问题、在独立工作树中验证 Android 7.0（API 24）可行性、将系统文件选择器验证升级为真实端到端流程、加强发布门禁，并完成全量回归。所有改动仅在分支 `fix/family-switch-data-leak`（PR #2），未合并 PR、未修改 `main`、未部署生产、未使用生产签名密钥。

## 1. 提交与 CI 结果

- 最终代码提交：`92b0aa23c4941c57a8a977bd3fa1fcbaa0d1d253`（`main` 仍为 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507`）。
- 第十八阶段提交链：`68b207a4` → `31384a92` → `bdee5660` → `6c20b2ac` → `36811c7d` → `69962f12` → `7463fd85` → `8f48c787` → `3bf0e387` → `c8bcd2e0` → `4f78621a` → `65757fe4` → `92b0aa23`。前 9 次为功能实现与 CI 迭代修复（详见第 4 节失败与修复记录），后 4 次为诊断日志与选择器修复。
- 最终代码提交的 Actions Run：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516 （conclusion=success）

| Job | 结果 | Job 链接 |
|---|---|---|
| build-and-smoke | success | [156752732275](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752732275) |
| node-runtime-compat (Node 24) | success | [156752732319](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752732319) |
| node-runtime-compat (Node 26) | success | [156752732548](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752732548) |
| android-build-acceptance | success | [156752732196](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752732196) |
| android-api24-feasibility（独立工作树真实构建） | success | [156752732105](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752732105) |
| android-api24-emulator（仅可行性验证通过时执行） | skipped（按设计：feasible=false） | [156753459933](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156753459933) |
| android-emulator-acceptance (API 26) | success（21/21） | [156752732136](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752732136) |
| android-emulator-acceptance (API 34) | success（21/21） | [156752732252](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752732252) |
| android-emulator-acceptance (API 36) | success（21/21） | [156752732128](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752732128) |
| docker-deploy-acceptance | success | [156752731784](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50794480516/job/156752731784) |

## 2. 任务一：设备设置安全恢复与故障注入测试（P1）

修改文件：`scripts/android-emulator-acceptance.mjs`、`server/tests/android-emulator-acceptance.test.mjs`。

- 新增 `DeviceStateGuard`：验收开始前 `capture()` 读取并保存设备原始状态——`hide_error_dialogs`（`settings get global`，原始为 `null` 时记录为空值）、锁屏启用状态（`locksettings get-disabled`，解析失败/不可用时记为 `null` 并跳过该项修改）、SystemUI 启用状态（`pm list packages -d com.android.systemui`，回退 `pm dump com.android.systemui`）。
- 修改入口统一经 `requireCaptured()` 校验“已读取原始值 + 仅模拟器”：`assertEmulator()` 要求序列号为 `emulator-*`，或 `ro.kernel.qemu` / `ro.boot.qemu=1`，或 `ro.hardware` 匹配 `goldfish|ranchu|emu`；否则直接拒绝修改真实设备系统设置并报错。
- 所有修改（`setHideErrorDialogs`、`disableLock`、`disableSystemUi`）在 `finally` 中由 `guard.restoreAll()` 统一恢复：`hide_error_dialogs` 原始为 `null` 时执行 `settings delete global hide_error_dialogs`，否则写回原值；锁屏按原值 `locksettings set-disabled`；SystemUI 按原值 `pm enable/disable-user --user 0 com.android.systemui`。每条恢复命令回读校验（`verified`），任何一项失败都记入 `errors` 并使 `restoreOk=false`。
- 权限测试中不再在步骤内恢复 SystemUI，改为 `guard.disableSystemUi()` 临时停用、统一在 `finally` 恢复；无论权限测试成功、失败、超时或抛异常，`restoreAll()` 都会执行。
- 恢复失败使验收门禁失败：`evaluateAcceptanceGate(checks, { restoreOk })` 中 `restoreOk=false` 即为 `ok=false`，脚本以退出码 1 结束；结果 JSON 记录 `DEVICE_SETTINGS_RESTORE_RESULT`（快照、已恢复项、错误列表）与 `ACCEPTANCE_GATE_RESULT`，新增必需检查项 `device-settings-restored`。
- 故障注入测试（`server/tests/android-emulator-acceptance.test.mjs`）：
  - “设备设置保护：仅模拟器允许修改；原始值解析与真机拒绝”：非模拟器设备（真实序列号、`ro.hardware=qcom` 等）调用 `capture()` 被拒绝；原始值解析函数覆盖 `enabled=0/1`、空值。
  - “设备设置故障注入：成功/断言失败/超时/异常出口都恢复全部原始值，恢复失败使门禁失败”：以 fake device 覆盖正常完成、步骤断言失败、超时、任意异常四种出口，验证 `finally` 中全部恢复命令均被调用且恢复原始值；再逐一注入每个恢复命令失败，验证仍尝试其余恢复命令、`report.ok=false`、错误信息包含失败命令，且门禁 `ok=false`。
- 最终 Run 实测：API 26/34/36 三台模拟器均输出 `DEVICE_SETTINGS_RESTORE_RESULT ok=true`；API 26 快照 `hideErrorDialogs=null, lockDisabled=null, systemUiDisabled=false`，恢复项 `hide_error_dialogs` 与 `systemui`（`pm enable com.android.systemui` 校验通过，对应权限验证期间临时停用 SystemUI）；API 34/36 快照 `hideErrorDialogs=null, lockDisabled=true, systemUiDisabled=false`，恢复项 `hide_error_dialogs`；`errors=[]`。

## 3. 任务二：Android 7.0（API 24）独立可行性验证（P1）

结论：**API 24 不可行（not-feasible），保留当前 minSdkVersion 26，不改动 PR 的最低 SDK 配置。**

新增文件：`scripts/android-api24-feasibility.mjs`、`server/tests/android-api24-feasibility.test.mjs`；CI 新增 `android-api24-feasibility`（在独立 checkout 路径 `api24-probe` 中执行真实构建）与条件 Job `android-api24-emulator`（仅 `feasible == 'true'` 时运行，本阶段被跳过）。

- 证据采集（CI 产物 `api24-feasibility.json`）：
  - 依赖与版本：`@capacitor/core` / `@capacitor/android` / `@capacitor/cli` `^9.2.0`、`@capacitor/assets` `^4.0.0`、`cordova-android` `15.1.0`；`@capacitor/android` 的 `build.gradle` 中 `minSdkVersion` 缺省值 `26`；无额外原生插件（仅 `capacitor-android` 一个 Gradle 模块）。
  - 工具链：AGP `9.4.1`、Gradle `9.8.2`、Java 21（`sourceCompatibility JavaVersion.VERSION_21`）、`compileSdk/targetSdk 37`。
  - AndroidX：`activity 1.13.0`、`appcompat 1.8.0`、`coordinatorlayout 1.3.0`、`core 1.19.1`、`fragment 1.9.1`、`webkit 1.17.1`、`window 1.5.1`。
- 独立工作树强制验证：仅在 `api24-probe` 工作树将 `client/android/variables.gradle` 的 `minSdkVersion` 临时改为 24，执行 `./gradlew assembleDebug --no-daemon` → `exitCode=0`、`BUILD SUCCESSFUL in 39s`（62 tasks）；随后在 `finally` 中恢复 `minSdkVersion=26`（`restore.ok=true, minSdkRestored=26`）。即 Gradle/AGP 层没有硬性构建错误，但这不能推翻官方运行时支持下限。
- 第一个明确的硬性依赖限制（firstHardBlocker）：`Capacitor Android 9.2.0（@capacitor/android，^9.2.0）` — 官方 Android 支持为 **API 26+（Android 8.0 及以上）**，并要求 Android WebView **Chrome 60+**（官方文档 https://next.capacitorjs.com/docs/next/android ）。Android 7.0（API 24）系统 WebView 内核版本低于 Chrome 60，不满足官方支持的运行时要求。
- 因此判定 `verdict=not-feasible`、`feasible=false`、`officialSupported=false`、`minSupportedApi=26`；保留 API 26 配置，不使用 Manifest 强制覆盖、删除依赖或降低关键依赖版本来伪造兼容。CI 日志中 `API24_FEASIBILITY_RESULT={"feasible":false,"verdict":"not-feasible","firstHardBlocker":{"dependency":"Capacitor Android 9.2.0（@capacitor/android）",...}}`。
- 若未来业务必须覆盖 Android 7.0，需降级 Capacitor 主版本至官方支持 API 24 的版本（会牵动 Capacitor 9 工具链/WebView 兼容与安全支持周期），属于独立技术决策，不在本阶段擅自变更。

## 4. 任务三：系统文件选择器真实端到端验收（P2）

修改文件：`scripts/android-emulator-acceptance.mjs`、`server/tests/android-emulator-acceptance.test.mjs`。

- 原 `file-chooser` 仅检测选择器是否被唤起且允许记为 `not-covered`；本阶段改为**必需项**，并与真实图片上传合并为完整链路：点击应用内「＋ 上传」→ 唤起系统选择器 → 在选择器中由 UI 真实点选测试图片 → `WebChromeClient` 回调（写入 `input.files[0]`）→ 校验返回文件大小/MIME/SHA-256 并实际上传 → 验证图片展示 → 签名 URL 下载并校验 SHA-256 与完整性接口。图片上传不再使用 JavaScript 注入文件替代系统选择器选择流程。
- 测试图片准备：通过 `adb push` 推送真实 70 字节 PNG（SHA-256 `c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77`）到 `/sdcard/Download/fv-chooser-e2e.png`，并通过 `content insert`（images/media）与 `content call --method scan_volume` 建立 MediaStore 索引，保证 PhotoPicker 可见。
- 真实系统选择器交互（最终 Run 三 API 均第 1 次选择即成功）：
  - API 26（Android 8.0，DocumentsUI `PickActivity`）：按文件名节点点击 `fv-chooser-e2e.png`（bounds `[66,302][142,324]`）→ 焦点回到 `com.familyvault.app/.MainActivity` → 回调 `fv-chooser-e2e.png` 70 bytes `image/png`，`FileReader` 读取 SHA-256 `c414cd0e…` 一致；
  - API 34（Android 14，PhotoPicker `PhotoPickerGetContentActivity`）：点击真实缩略图 `Photo taken on Dec 21, 2026, 11:55:03 AM`（bounds `[0,451][105,556]`）→ 焦点回到应用 → 回调 `1000000017.png`（MediaStore 媒体 ID 文件名）70 bytes，SHA-256 `c414cd0e…` 一致；
  - API 36（Android 16，PhotoPicker）：点击缩略图（bounds `[0,427][105,532]`）→ 回调 `16.png` 70 bytes，`FileReader` 在老内核/媒体 URI 上不可用时按既定策略回退为“原生上传后签名 URL 下载 SHA-256 校验”，下载内容 SHA-256 `c414cd0e…`、完整性报告 `ok=1, hashMismatch=0`。
  - 三 API 的 `media-download-image` 均校验：HTTP 200、字节数 70、PNG 魔数 `89504e470d0a1a0a`、SHA-256 `c414cd0e…`、integrity `{total:1, ok:1, hashMismatch:0}`。
- 单元测试：解析 uiautomator XML、文件名/缩略图/导航/确认节点识别、`chooserTapPoints` 合并节点补充落点、容器节点（`photo_picker_sheet_container`）不得误命中而必须命中真实缩略图、点击后以焦点回到应用确认命中、不再使用 JS 注入上传；并断言脚本包含 `adb push`、`files[0]`、`FileReader`、`scan_volume` 等真实链路要素。
- 迭代失败与修复记录（均未放宽断言，未使用注入替代）：
  - `50778129612`（`68b207a4`）：API 26/34 选择器点击未生效；API 24 独立工作树缓存路径错误。修复：PhotoPicker 媒体索引与 DocumentsUI 交互、CI `api24-probe` 改用自身 `package-lock.json`。
  - `50779472947`（`31384a92`）、`50781041935`（`bdee5660`）：API 34/36 PhotoPicker 不显示缩略图/返回媒体 ID 文件名。修复：MediaStore 显式索引、按字节数+SHA-256 严格校验；Chrome 69 无 `Blob.arrayBuffer()` 改用 `FileReader`。
  - `50782086328`（`6c20b2ac`）、`50783121818`（`36811c7d`）：媒体 URI 的 `FileReader` 失败时回退为上传后下载 SHA-256 校验；PhotoPicker 偶发不回调时最多 3 次真实重选。
  - `50784192517`（`69962f12`）、`50785167441`（`7463fd85`）、`50786672091`（`8f48c787`）：PhotoPicker 缩略图无 resourceId/仅显示拍摄时间时按描述识别；Android 13+ 曾尝试 “More options → Browse files” 进入 DocumentsUI，但该路径会误入图片查看器，最终不再依赖。
  - `50788042271`（`3bf0e387`）、`50789970326`（`c8bcd2e0`）、`50791480357`（`4f78621a`）：点击后未验证命中即等待回调；随后以“焦点回到应用”验证命中并记录界面结构；发现容器节点 `resourceId` 含 `photo` 被宽泛子串误命中（点到整页容器），修复为精确匹配 `thumbnail|icon_thumb` 或“Photo taken on”描述。
  - `50792999629`（`65757fe4`）：诊断日志确认误命中容器后，完成精确匹配修复，最终 Run `50794480516`（`92b0aa23`）三 API 全部 21/21 通过。

## 5. 任务四：发布门禁（P2）

- `evaluateAcceptanceGate(checks, opts)`：`REQUIRED_CHECK_IDS` 为 `CHECKS` 全部 21 项（`OPTIONAL_CHECK_IDS` 为空数组白名单），门禁 `ok` 条件为：无必需项缺失、无必需项 `fail`、无必需项 `not-covered`、不存在既非必需又不在可选白名单中的未知项、且 `restoreOk !== false`。可选项豁免只能来自显式白名单，默认不忽略任何项。
- 脚本主流程在 `finally` 完成恢复后统一评估门禁：`ok=false` 时 `process.exit(1)`，并输出 `ACCEPTANCE_GATE_RESULT`（含 `requiredCount=21`、`optionalWhitelist=[]`、`missingRequired`、`failedRequired`、`requiredNotCovered`、`unknownOptional`、`restoreOk`）。
- 新增测试“发布门禁：必需项全部 PASS 才通过，not-covered 必失败，可选项仅白名单豁免”：覆盖全部 pass 通过、任一必需项 `not-covered` 失败、必需项 `fail`/缺失失败、未知项失败、显式白名单可选项 `not-covered` 允许、恢复失败（`restoreOk=false`）失败；证明存在必需的未覆盖项目时门禁（进而 CI）会失败。

## 6. 任务五：完整回归结果（最终 Run `50794480516`）

- 本地与 CI 服务端测试：182/182 通过（新增 10 项：设备设置解析/真机拒绝、故障注入多出口、发布门禁、API 24 可行性 4 项、选择器解析/补充落点/容器误命中回归等）；客户端测试 37/37 通过。
- Node 24（`v24.24.0`）与 Node 26（`v26.15.0`）：依赖安全门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；server 182/182、client 37/37；前端构建 `CLIENT_BUILD_RESULT={"ok":true,"errors":0,"precacheCount":79}`；Capacitor 布局校验 PASS（`@capacitor/android=9.2.0 java=21 minSdk=26 compileSdk=37 agp=9.4.1 gradle=9.8.2`）。
- 浏览器 E2E（`release-browser-e2e` 6/6、`pwa-offline-e2e` 1/1）、家庭切换兼容 3/3、历史媒体完整性 8/8、Staging 验收、升级迁移验收 6/6、进程安全 7/7、API 冒烟全部通过（build-and-smoke success）。
- Docker 部署验收（`node=v24.24.0`）：13 步全部 PASS（环境/Compose 配置/多阶段镜像构建/缺 JWT_SECRET 与 MEDIA_SECRET fail-closed/健康检查与前端托管/生产依赖隔离/注册登录与数据读写/媒体上传下载备份完整性/重建容器持久化/重启后数据与哈希一致/密钥泄漏检查/清理无残留）。
- Android 构建验收：Debug APK 18,842,444 bytes/556 entries；Release APK 12,380,043 bytes/553 entries；Release AAB 12,219,854 bytes/561 entries；`com.familyvault.app`、versionCode 1、versionName 1.0、minSdk 26、targetSdk 37、权限 `INTERNET`、`MODIFY_AUDIO_SETTINGS`、`RECORD_AUDIO`、内部 `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`；Release 仅 CI 临时测试签名（`CN=FamilyVault CI Temporary Test, OU=CI Only, O=FamilyVault CI, L=CI, ST=CI, C=CN`，每次 Run 重新生成），构建后清理并输出“签名文件卫生检查通过：仅存在 CI 临时测试签名，未提交任何密钥”。
- Android 模拟器验收（API 26/34/36）：**全部 21/21 pass、0 fail、0 not-covered**；`ACCEPTANCE_GATE_RESULT ok=true, requiredCount=21, optionalWhitelist=[]`。21 项包括原有 20 项（install、launch、register、data-write、data-read、media-upload-image、media-download-image、file-chooser、media-upload-invalid、family-switch、logout、login、back-exit、state-restore、back-navigation、record-permission-request、record-upload、webview-offline-recovery、pwa-offline-cache、no-app-crash）与新增 `device-settings-restored`。录音权限测试三 API 均真实弹出系统权限框并点击拒绝成功（API 26 拒绝点击 2 次/2 轮，API 34/36 各 1 次/1 轮），无应用崩溃（`Runtime.exceptionThrown=0`）。
- API 24 可行性 Job success（verdict=not-feasible，产物 `api24-feasibility.json` 已上传），`android-api24-emulator` 按设计 skipped。

## 7. 未解决风险与待独立复核

- **模拟器环境适配的边界**：API 26 SystemUI 崩溃循环下的权限验证期间临时停用 SystemUI、锁屏/错误弹窗设置修改，现在均受 `DeviceStateGuard` 保护并在 `finally` 恢复、恢复失败即门禁失败；但脚本仍依赖 uiautomator dump 与坐标点击与系统选择器 UI 版本，系统镜像 UI 大变时可能需要同步维护选择器节点识别。
- **API 24**：判定不可行依据的是 Capacitor 9.2.0 官方支持下限（API 26 + WebView Chrome 60+）；强制 minSdk 24 的 Gradle 编译可成功（探针工作树，已恢复），但未在 API 24 模拟器安装运行（面向上游不支持组合，且 Android 7.0 系统 WebView 低于 Chrome 60）。若业务必须支持 Android 7.0，需评估降级 Capacitor 主版本等方案并单独立项。
- **选择器真实选择**：API 34/36 PhotoPicker 经 MediaStore 返回媒体 ID 文件名（`1000000017.png`、`16.png`），已用字节数+MIME+SHA-256 严格校验内容一致；API 26 使用 DocumentsUI 文件名精确选择。真实相册/云盘/第三方文档提供者交互、多选、取消流程未纳入本矩阵。
- **未覆盖项（沿用第十七阶段并补充）**：真机人工验收（真实麦克风硬件、音频焦点/来电打断、锁屏与后台、弱网、厂商 ROM、真实相册与存储不足）、应用商店签名与上架链路（未用生产密钥、未上传 AAB）、iOS 与其它平台、Node 26 生产部署验证、真机性能/耗电基准、第三方源码级审计与 SBOM；API 24 模拟器未执行（上游不支持）。
- 请技术负责人复核：① `DeviceStateGuard` 仅模拟器判定与恢复命令回读校验是否满足安全要求；② API 24 以 Capacitor 9 官方支持 API 26+ / WebView Chrome 60+ 作为第一硬性限制的结论是否接受；③ 选择器测试中容器节点误命中修复后以“焦点回到应用”判定命中、以及 API 36 的 SHA-256 回退校验路径是否满足“真实选择器端到端”的要求；④ 发布门禁中可选项白名单当前为空（全部 21 项必需）是否符合发布策略。

# 第十九阶段：核心安全边界与灾备可靠性整改（2026-12-21）

本阶段整改技术负责人审查发现的五项问题：首次部署管理员初始化凭证安全（P1）、家庭媒体缓存与撤销机制（P1）、登录失败限流资源保护与代理信任（P1）、数据库 `.bak` 灾备恢复边界（P1）、CORS 来源白名单（P2），并完成服务端/客户端全量、浏览器 E2E、Staging、跨版本升级、Docker、Node 24/26 与 Android API 26/34/36 回归。所有改动仅在分支 `fix/family-switch-data-leak`（PR #2），未修改 `main`、未合并 PR、未部署生产、未使用生产签名密钥、未操作用户真实数据。

## 1. 提交与 CI 结果

- 代码提交：`e8dbc7f89feb6b2ddacce991cd7c0adbefa6a8d2`（父提交 `e0b090a2e56d35f71ca944722d2356aca60358bf`；`main` 仍为 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507`；PR #2 保持 open/unmerged）。
- 提交内容：19 个文件（修改 12 + 新增 7），未包含任何构建产物、临时文件或本地脚本。
- Actions Run：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595 （conclusion=**success**，head_sha=`e8dbc7f8…`）
- 文档同步提交 `d1716e38…` 首次触发的 Run `50802545872`：9 个 Job success，API 34 模拟器 Job 在系统 PhotoPicker 返回后出现应用进程被模拟器系统回收（`连接 WebView DevTools 失败：应用进程尚未启动`），属既有模拟器环境脆弱性，该次提交仅修改 Markdown 报告、未改动任何可执行代码；已通过后续提交重新执行完整 CI 验证，最终结果见交付说明与 PR 评论。

| Job | 结果 | Job 链接 |
|---|---|---|
| build-and-smoke | success | [156775605490](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605490) |
| node-runtime-compat (Node 24) | success | [156775605056](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605056) |
| node-runtime-compat (Node 26) | success | [156775605700](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605700) |
| android-build-acceptance | success | [156775605633](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605633) |
| android-api24-feasibility（独立工作树真实构建） | success（结论仍为 not-feasible） | [156775605653](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605653) |
| android-api24-emulator（仅可行性验证通过时执行） | skipped（按设计：feasible=false） | [156776272700](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156776272700) |
| android-emulator-acceptance (API 26) | success（21/21） | [156775605928](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605928) |
| android-emulator-acceptance (API 34) | success（21/21） | [156775605570](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605570) |
| android-emulator-acceptance (API 36) | success（21/21） | [156775605691](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605691) |
| docker-deploy-acceptance | success（13 步全 PASS） | [156775605491](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50801239595/job/156775605491) |

build-and-smoke 关键输出：依赖门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；server **215/215**、client **37/37**；历史媒体哈希回填专项 **8/8**、切换兼容 **3/3**；前端构建 `precacheCount=79`；浏览器 E2E：release-browser **6/6**、pwa-offline **1/1**、新增媒体缓存撤销 **5/5**；Staging 验收 10 步 `ok:true`；Schema 升级验收 6 步 `ok:true`；PID safety **7/7**；API 冒烟 `✅ 全部通过`（服务端启动日志仅输出「首次部署已完成：已创建初始管理员账号（凭证来自环境变量，不写入日志）」）。

Node 24（`v24.24.0`）与 Node 26（`v26.15.0`）：依赖门禁 ok、server 215/215、client 37/37、前端构建与 PWA 产物校验 ok（precache 79）、Capacitor 布局校验 PASS（`@capacitor/android=9.2.0 java=21 minSdk=26 compileSdk=37 agp=9.4.1 gradle=9.8.2`）。

Docker 验收（`node=v24.24.0`）：镜像 91MB / 构建 27.6s；缺少 `JWT_SECRET`/`MEDIA_SECRET` 均 fail-closed 且不创建容器；容器内生产依赖隔离（105 包）与 `sql.js` WASM/bcryptjs/jsonwebtoken 运行正常；媒体上传/签名下载/备份/恢复/非法类型 415 无残留；重建容器（保留命名卷）后数据/媒体哈希一致；容器日志与状态文件不含密钥；本次 project 清理无残留。

Android：`android-build-acceptance` 构建 Debug APK 18,842,444 bytes、Release APK 12,380,043 bytes、Release AAB 12,219,851 bytes，manifest 与权限校验一致，仅 CI 临时测试签名且签名文件卫生检查通过；API 26/34/36 模拟器均 **21/21 PASS、0 fail、0 not-covered**，`ACCEPTANCE_GATE_RESULT ok=true, requiredCount=21`、`DEVICE_SETTINGS_RESTORE_RESULT ok=true`。

## 2. 任务一：管理员初始化凭证安全（P1）

修改文件：`server/src/models/database.js`、`server/tests/security-config.test.mjs`、`server/tests/seed-credential-security.test.mjs`（新增）、`server/.env.example`、`docker-compose.yml`、`README.md`、`docs/QUICKSTART.md`、`docs/RELEASE_OPERATIONS_RUNBOOK.md`、`.github/workflows/ci.yml`。

- **根因**：数据库无用户时旧实现用 `Math.random` 生成管理员密码/初始邀请码并 `console.log` 输出，凭证长期留在容器日志、CI 日志与集中日志中；且使用非密码学随机数。
- **设计**：
  - 新增 `resolveInitialAdminCredentials(env)`：只接受显式 `ADMIN_PASSWORD`；缺失、超过 bcrypt 72 字节上限、生产环境不足 16 位或 `isWeakSecret` 判定为弱/占位口令、非生产不足 6 位时抛错并给出配置指引；错误信息不回显密码值。
  - 新增 `resolveInitialInvitationCode(env)`：只接受显式 `INITIAL_INVITATION_CODE`，自动转大写，要求 6-64 位 `[A-Z0-9_-]`；缺失/格式错误抛错且不回显值。
  - `seedInitialData`：已有用户（`users>0`）不要求上述变量，正常升级/重启；只在完全无可用邀请码且显式配置了合法 `INITIAL_INVITATION_CODE` 时补种（日志仅提示「值不写入日志」），否则仅告警提示管理员登录后经 `POST /api/auth/invitation-codes` 生成；无用户时先完成两项凭证校验（失败不写入任何用户/家庭，避免半初始化），再 bcrypt（rounds 10）创建管理员并写入初始邀请码（`max_uses=50`），成功日志仅输出「首次部署已完成：已创建初始管理员账号（凭证来自环境变量，不写入日志）」。
  - `ensureFamilies` 日志不再打印邀请码；全流程未把密码/邀请码写入临时文件或在日志暴露路径/内容。
  - 安全交付流程与缺口说明写入 README、QUICKSTART 与运行手册（受控 `.env`/Compose 环境/密钥管理注入；Compose 不设默认密码；缺失/过弱拒绝启动且不创建空库；已有库升级无需设置）。
  - CI `build-and-smoke` 启动服务端补充 `export INITIAL_INVITATION_CODE=CIBOOT2026`；既有 staging/docker/upgrade/android/E2E 脚本均已显式注入独立随机凭证。
- **测试与结果**：`seed-credential-security.test.mjs` **7/7 通过**：凭证解析拒绝/接受；首次初始化成功且 stdout/stderr 不含 `ADMIN_PASSWORD` 值、邀请码值、无「密码：/邀请码：」输出，DB 中管理员密码哈希与邀请码正确；缺少 `ADMIN_PASSWORD` 拒绝启动且不创建数据库文件；弱/占位密码与缺邀请码拒绝且不回显；已有库重启（无两变量）可启动并登录 200；旧版 v1 fixture 升级启动旧管理员可登录；已有用户无可用邀请码且未配置时只告警不生成匿名邀请码。`security-config.test.mjs` 全量通过（原断言按新策略收紧：禁止保留随机生成密码旧路径与日志输出凭证，保留 crypto 随机要求）。

## 3. 任务二：家庭媒体缓存与撤销机制（P1）

修改文件：`server/src/routes/upload.js`、`server/tests/release-media-e2e.test.mjs`、`server/tests/media-cache-headers.test.mjs`（新增）、`e2e/media-cache-revocation-e2e.test.mjs`（新增）、`.github/workflows/ci.yml`。

- **根因**：媒体响应 `Cache-Control: private, max-age=3600` 使浏览器在 1 小时内直接复用新鲜缓存，签名过期、退出登录、切换账号或切换家庭后仍可显示旧图片/音频/视频，绕过服务端实时鉴权。
- **设计**：`upload.js` 定义 `MEDIA_CACHE_CONTROL = 'private, no-store'`，在 `/:filename` 路由入口对**所有响应（含 400/403/404/409）**设置 `Cache-Control: private, no-store` 与 `Pragma: no-cache`，成功响应再次显式设置并保留 `X-Content-Type-Options: nosniff`、`X-Media-SHA256`、`X-Media-Integrity`；正常展示/播放/下载逻辑与字节不变；签名绑定 `filename + familyId + userId + expires`（HMAC-SHA256）与 `authorizeMediaAccess` 的 `media_files` 归属 + `family_memberships` 实时校验、`DEFAULT_SIGN_TTL=1h` 均未改动（未延长签名、未关闭 membership 检查）。
- **服务端测试**：`media-cache-headers.test.mjs` **3/3 通过**：png/wav/mp4 成功响应头为 `private, no-store` + `pragma: no-cache` + `nosniff` + 正确 Content-Type/完整性头且字节一致、签名含 f/u/e/s 可验证；篡改 f/u/e/s、缺签名、跨家庭、过期均 403/404 且失败响应同样 no-store；membership 切换后 403 `media-family-membership-required`、恢复后 200；源码回归确认无 `max-age=3600`、存在 `MEDIA_CACHE_CONTROL` 与四字段签名/membership 校验。`release-media-e2e.test.mjs` 2/2 通过并新增断言下载响应 `cache-control: private, no-store` 与 `pragma: no-cache`。
- **浏览器端缓存撤销测试**：`e2e/media-cache-revocation-e2e.test.mjs` **5/5 通过**（Playwright 真实 Chromium + 真实服务端 + 构建后的 `client/dist`；通过 CDP `Network.responseReceived/requestServedFromCache` 断言无磁盘缓存、预取缓存、内存缓存与 Service Worker 缓存命中，并用 `fetch(url,{cache:'only-if-cached'})` 直查浏览器 HTTP 缓存中不存在该响应）：
  1. 同账号正常展示：图片 `<img>` 成功解码、音频两次取流字节完整（WAV 108 bytes）；两次加载同一签名 URL 均产生新的 200 网络响应；响应头 `private, no-store`、`pragma: no-cache`、完整性 verified；`only-if-cached` 未命中缓存；页面无未捕获错误。
  2. 跨账号：A 加载后真实 UI 退出并登录 B（同一浏览器上下文/缓存分区）；浏览器缓存直查未命中；B 用自己 token 调 `/api/upload/sign` 无法获得 A 家庭媒体链接且 B 的 `/api/data` 不引用 A 媒体；复用旧链接时不再从缓存返回而必须回源，响应 no-store、无任何缓存来源命中。
  3. 家庭切换：A 加载照片后通过真实 `POST /api/family/join` 加入 B 家庭；刷新页面后加载旧家庭链接，图片加载失败、服务端返回 403 `media-family-membership-required`，且浏览器未从缓存返回旧图/旧响应、缓存直查无条目。
  4. 退出登录：A 真实 UI 退出到 `/login` 后，浏览器缓存中无旧媒体；再次加载产生新的网络请求（200），无缓存命中。
  5. 签名过期：短 TTL（1500ms）同算法签名链接在过期前正常显示（200），过期后同链接重新加载失败并返回 403 `media-link-invalid`、响应 no-store，浏览器未用缓存继续显示旧图片。
- CI 已将该 E2E 接入 `build-and-smoke`。

## 4. 任务三：登录失败限流资源保护与代理信任（P1）

修改文件：`server/src/routes/auth.js`、`server/src/config/httpPolicy.js`（新增）、`server/src/app.js`、`server/tests/login-rate-limit.test.mjs`（新增）、`docs/RELEASE_OPERATIONS_RUNBOOK.md`、`server/.env.example`、`docker-compose.yml`。

- **根因**：登录失败记录使用无容量上限的 `Map`，高基数用户名/IP 可持续占用内存；Express 未显式配置 `trust proxy`，默认可能盲信 `X-Forwarded-For` 伪造客户端 IP 绕过限流。
- **设计**：`auth.js` 新增并导出 `LoginFailureLimiter`（及 `LOGIN_FAILURE_MAX_ENTRIES=10000`、`LOGIN_FAILURE_WINDOW_MS=10min`、`LOGIN_MAX_FAILS=5`）：键为 `${req.ip || socket.remoteAddress || 'unknown'}|${username.toLowerCase().slice(0,64)}`，单条仅存 count/first/last，count 封顶 `maxFails`；每 256 次访问触发一次过期批量清理；达到上限先 sweep，再按“失败次数最少优先、同次数 `last` 最旧优先”淘汰一条（高基数攻击者的单次失败记录先被淘汰，已阻断目标保持有效）；`stats()` 暴露 size/maxEntries/expiredRemovals/evictions/lastSweepAt；原 5 次/10 分钟阻断、成功登录清除记录、429 语义保持不变，未删除限流。`httpPolicy.js` 的 `resolveTrustProxy(raw)`：空/false/0/off/no → `false`；1-10 整数 → 代理跳数；逗号分隔 IP/CIDR 或 `loopback|linklocal|uniquelocal` → 白名单；`true/on/yes/*`、越界跳数、非法 IP/CIDR 抛错（fail-closed 拒绝启动，不静默全信任）。`app.js` 的 `createApp(options)` 支持注入 env/trustProxy/corsOptions，设置 `app.set('trust proxy', …)`。
- **文档边界**：运行手册第 1 节/第 12.3 节与 `.env.example` 明确说明：限流为单实例进程内存，重启清零，多实例/Serverless/负载均衡下不共享，生产必须由网关层对 `/api/auth/login` 追加限流（按真实客户端 IP），并正确设置 `TRUST_PROXY` 与代理配置一致，不得设为 `true`/`*`。
- **测试与结果**：`login-rate-limit.test.mjs` **8/8 通过**：有界/淘汰保留阻断、过期清理、5 次失败后 429（正确密码也 429）及窗口后恢复与成功清除、高基数用户名洪泛（30 条上限下 victim 仍 429、超长用户名键被截断 <128）、并发 5 成功/8 失败、`trust proxy=false` 忽略伪造 XFF、`trust proxy=1` 按 XFF 区分真实代理、`resolveTrustProxy` 与 `createApp` 取值。CI 实测通过。

## 5. 任务四：数据库 `.bak` 灾备恢复（P1）

修改文件：`server/src/models/database.js`、`server/tests/database-backup-recovery.test.mjs`（新增）、`docs/RELEASE_OPERATIONS_RUNBOOK.md`、`server/.env.example`。

- **根因**：旧启动流程直接读取主库，主库损坏时缺少可验证的 `.bak` 自动恢复路径与 fail-closed 约束，也未在恢复前保留损坏现场证据。
- **设计**：`database.js` 新增 `inspectDatabaseBuffer`、`openDatabaseForPath`、`getDatabaseRecoveryState`、`resetDatabaseRecoveryStateForTests` 与结构化 `logRecovery`：
  - 主库存在时读字节并在独立 SQLite 实例校验 `PRAGMA integrity_check` 必须为单行 `ok`、`user_version <= CURRENT_SCHEMA_VERSION`、六张核心表关键列齐全（users/invitation_codes/families/family_memberships/family_data/media_files）；主库有效直接使用（`not-needed`）。
  - 主库无效/缺失时用独立实例校验 `.bak` 同样的完整性与 Schema（含 legacy v1 可接受）；校验通过才恢复，否则 `refused` / `refused-incompatible`（主库版本过高拒绝降级且不回退旧备份），记录 `database_recovery_refused` 错误日志并抛错 fail-closed，不创建空库、不修改或删除主库/`.bak`。
  - 恢复前将损坏主库 `renameSync` 为 `<db>.corrupt-<UTC时间戳>-<6位随机hex>` 唯一证据文件（不覆盖/不删除）；写入 `<db>.recover.tmp-<token>`（权限 `0600`）+ 完整写入 + fsync + 原子 `rename` 到主库；失败清理临时文件并 best-effort 将隔离主库放回原位，记录 `recovery-interrupted` 并抛错；成功记录 `database_recovered`（仅含时间、`source:"backup"`、`result:"recovered"`、`mainStatus`、`backupSchemaVersion`、`quarantineFile`、`recoveredBytes`，不含任何用户数据/密钥/密码）。不自动删除旧数据库、旧 `.bak` 或证据；新鲜部署（两者均不存在）才创建新库（`fresh`）。
  - 运行手册第 8 节/第 12.5 节明确自动恢复与人工恢复边界：自动恢复仅限主库不可用且 `.bak` 完整校验通过；主备均损坏/缺失、结构不完整、版本过高或需恢复到更早快照时拒绝启动并转人工（停服快照现场 → 校验离线副本 → 保持 DB/uploads/media-archive 同时间点 → 原子替换 → 验证），禁止创建空库冒充恢复或覆盖证据。
- **故障注入测试**：`database-backup-recovery.test.mjs` **9/9 通过**：`inspectDatabaseBuffer` 全状态分类；主库损坏 + 有效 `.bak` 恢复（证据字节不变、`.bak` 不变、无 tmp、日志事件正确且不含用户 marker/用户名）；legacy v1 `.bak` 恢复；主备都损坏与备份缺失 fail-closed（字节不变、无新增/移动文件、`result:'refused', source:'none'`、日志 `database_recovery_refused`）；结构不完整主库 + 有效备份恢复（`mainStatus:'schema-incomplete'`）；高版本主库拒绝且不回退旧 `.bak`；恢复中断（注入 `rename` 失败）后主库/备份原位、无 tmp/证据残留、`recovery-interrupted`，重试成功；全新部署 `fresh` 与主库缺失由 `.bak` 恢复；真实服务进程启动恢复后可登录/读回业务数据、再次启动为 `not-needed`（不重复恢复）、证据与 `.bak` 保留。
- **真实演练结果**（本地 Node 进程 + 独立临时目录，`work/r19-drill.cjs` 输出 `r19-drill-result.json`，2026-12-21T12:32:24Z）：
  - 初始状态：首次部署初始化耗时 565ms，主库 163,840 bytes，`.bak` 存在。
  - 场景 A 主库写入损坏字节后重启：启动恢复 **425ms**，日志 `database_recovered`（`mainStatus:"unreadable"`, `backupSchemaVersion:2`, `recoveredBytes:163840`, `quarantineFile:"database.sqlite.corrupt-20261221T123224Z-522d1e"`）；证据文件字节与写入的损坏字节哈希一致、`.bak` 哈希保持不变、无 `.recover.tmp-*` 残留；普通用户与管理员登录均 200，业务数据 marker 读回一致；启动日志不含 marker 与管理员密码。
  - 恢复后再次启动：430ms，无恢复事件，登录 200，证据文件保留（目录含 main + .bak + 1 个隔离证据）。
  - 场景 B 主备同时写入损坏字节后重启：进程退出码 **1**（312ms 内拒绝启动），日志 `database_recovery_refused`（`source:"none"`, `mainStatus:"unreadable"`, `backupStatus:"unreadable"`）；主库与 `.bak` 字节均未改动，未创建空库/临时文件，证据文件保留。

## 6. 任务五：CORS 来源白名单（P2）

修改文件：`server/src/config/httpPolicy.js`（新增）、`server/src/app.js`、`server/tests/cors-policy.test.mjs`（新增）、`server/.env.example`、`docker-compose.yml`、`docs/RELEASE_OPERATIONS_RUNBOOK.md`。

- **根因**：旧实现 `app.use(cors())` 使用默认反射任意 `Origin`，任意第三方站点可携带受害者浏览器凭据（Authorization/X-Auth-Token 由前端显式附带时）读取 API 响应。
- **设计**：`httpPolicy.js` 导出 `DEFAULT_MOBILE_ORIGINS=['https://localhost','http://localhost','capacitor://localhost']`、`DEV_ORIGINS`（仅非生产：`http://localhost:5173`、`http://127.0.0.1:5173`、`http://localhost:4173`、`http://127.0.0.1:4173`）、`parseOriginList`、`resolveCorsPolicy`、`buildCorsOptions`。默认允许同源与 Capacitor 移动端来源（生产不包含开发端口）；`CORS_ALLOWED_ORIGINS` 显式追加完整 http/https origin，拒绝 `*`、通配主机名、非 http/https、带路径/查询/片段/凭据的 URL；`PUBLIC_BASE_URL` 的 origin 自动加入；仅对命中白名单的精确 `Origin` 回显，非法来源不回显 CORS 头（服务端仍可处理无 Origin 的同源/原生请求）；预检 `OPTIONS` 204、方法 `GET/POST/PUT/DELETE/OPTIONS`、允许头 `Content-Type/Authorization/X-Auth-Token`、暴露 `X-Media-SHA256/X-Media-Integrity`、`maxAge=600`；不启用 credentials。
- **测试与结果**：`cors-policy.test.mjs` **6/6 通过**：来源解析/拒绝；生产/开发策略与 `PUBLIC_BASE_URL`；合法来源回显精确 Origin、非法来源无 CORS 头；预检合法 204 + 头正确、移动端三种来源 204、非法来源非 204 且无头、生产下开发来源无头；开发环境本地来源允许；源码回归确认无 `app.use(cors())`、已接入 `buildCorsOptions(env` 与 `resolveTrustProxy(env.TRUST_PROXY)`、设置 `app.set('trust proxy'`。CI 实测通过。

## 7. 任务六：完整回归结果

- 服务端：本地 `node --test server/tests/*.test.mjs` **215/215**；CI build-and-smoke 与 Node 24/26 均 **215/215**（新增 33 项：seed 凭证 7、database backup recovery 9、login rate limit 8、media cache headers 3、cors policy 6；原 182 项全部保留通过，其中 media/release 与 security-config 按新安全策略更新断言，未降低安全断言）。
- 客户端：`node --test client/tests/*.test.mjs` **37/37**（本地与 CI Node 24/26 均通过）。
- 浏览器 E2E（真实 Chromium + 构建产物 + 真实服务端）：release-browser **6/6**、pwa-offline **1/1**、media-cache-revocation **5/5**（含跨账号、家庭切换、退出登录、签名过期、缓存来源 CDP 断言）。
- Staging 部署验收 **10/10 PASS**（`STAGING_ACCEPTANCE_RESULT ok=true`）；跨版本 Schema 升级验收 **6/6 PASS**（`UPGRADE_ACCEPTANCE_RESULT ok=true`，旧库升级/幂等/高版本拒绝字节不变）；Staging 进程身份安全 **7/7**；API 冒烟全部通过（登录/家庭/带 expectedFamilyId 写入/缺字段 409/读回）。
- Docker 部署验收：**13 步全 PASS**（见第 1 节）。
- Android：构建验收 PASS（Debug/Release APK + Release AAB）；API 26 / 34 / 36 模拟器 **各 21/21 PASS**、`ACCEPTANCE_GATE_RESULT ok=true`；API 24 可行性仍为 not-feasible，条件 Job 按设计 skipped。
- Node 24/26：见第 1 节，均通过；生产 Docker 仍固定 Node 24。

## 8. 未解决风险与待独立复核

- **登录限流多实例边界**：当前为单进程内存限流（有界、可预测淘汰），多实例/负载均衡/Serverless 下不共享计数、重启清零；本阶段按任务要求未引入共享存储，已在运行手册与 `.env.example` 明确要求生产网关额外限流并正确配置 `TRUST_PROXY`。若需应用层跨实例统一限流，应单独立项引入 Redis 等共享存储与降级策略。
- **媒体签名能力凭证边界**：签名链接仍是短 TTL（1h）的 bearer 能力凭证（`<img>`/音频无法带 Authorization 头）。`no-store` 保证浏览器/中间缓存不再复用旧响应，服务端每次回源执行实时 membership 校验；家庭切换/成员移除/签名过期立即 403。但退出登录或切换账号后，旧链接在 TTL 内仍按签名中的 `userId` 校验其 membership——跨账号只能保证“不能再通过浏览器缓存显示”且 B 无法为 A 家庭媒体换取新签名/数据，无法做到“旧链接在登出瞬间全局失效”；如需该能力需引入会话/撤销存储并重新设计签名载荷（超出本阶段“保留 filename+familyId+userId+expires 绑定与 membership 检查”的约束）。已在浏览器 E2E 与报告明确记录。
- **CORS 来源范围**：默认白名单信任 Capacitor 本地来源（`https://localhost`、`http://localhost`、`capacitor://localhost`）——移动 WebView 本身即本地 origin；如浏览器端被诱导向这两个本地源发起请求，仍取决于本机是否有恶意监听服务（移动端平台安全模型既有假设）。独立前端域名部署需运维显式配置 `CORS_ALLOWED_ORIGINS`，否则跨域请求无 CORS 头。未启用 credentials（token 通过 Authorization/X-Auth-Token 显式发送），降低 CSRF 面。
- **数据库自动恢复边界**：`.bak` 是上一代保存快照（非多代/异地备份）；仅当主库不可用且 `.bak` 通过完整 `integrity_check` 与核心 Schema 校验时自动恢复；主库 `user_version` 过高拒绝降级且不回退旧备份；自动恢复不删除任何旧库/备份/证据。主备均损坏时 fail-closed 拒绝启动，必须按运行手册人工恢复（本阶段未实现自动多代选择或异地拉取）。
- **浏览器覆盖**：缓存撤销 E2E 仅在 Playwright Chromium 无头模式验证；服务端强制 `Cache-Control: private, no-store` 与 `Pragma: no-cache` 为跨浏览器一致的协议约束，但 Safari/Firefox 与移动 WebView 的真实缓存行为未逐一实机验证，建议发布前抽验。
- **既有未覆盖项（沿用第十七/十八阶段）**：真机人工验收（麦克风硬件、音频焦点、锁屏/后台、弱网、厂商 ROM）、应用商店签名与上架链路、iOS 平台、Node 26 生产部署、真机性能基准、第三方源码级审计与 SBOM；API 24 仍不可行（Capacitor 9 官方支持 API 26+ / WebView Chrome 60+）。
- 请技术负责人独立复核：① 首次初始化凭证策略（显式 `ADMIN_PASSWORD`/`INITIAL_INVITATION_CODE`、缺失/弱拒绝启动、不打印日志）及运维交付说明是否满足要求；② 媒体 `private, no-store` + 保留签名与 membership 校验方案，以及浏览器端缓存撤销测试（CDP 缓存来源 + `only-if-cached`）是否充分；③ 登录限流有界/淘汰策略、`TRUST_PROXY` fail-closed 解析与单实例/网关限流文档边界是否接受；④ 数据库 `.bak` 自动恢复流程、证据保留、fail-closed 与人工恢复边界及演练结果是否满足灾备要求；⑤ CORS 白名单默认集合与配置方式是否兼容现网部署。

# 第二十阶段：媒体授权撤销与安全边界修复（2026-12-21）

分支 `fix/family-switch-data-leak`（PR #2）；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged。未部署生产、未操作真实用户数据、未降低既有安全断言。等待技术负责人独立复核。

## 1. 任务一：媒体签名链接撤销机制（最高优先级）

- **根因**：旧媒体签名 URL 仅绑定 `filename + familyId + userId + expires`（TTL 1 小时），是一个与登录会话无关的 bearer 能力凭证。用户退出登录、账号切换、会话失效后，只要 `family_memberships` 仍在且签名未过期，已泄漏的 URL 仍可继续下载/播放媒体；`Cache-Control: no-store` 只能阻止浏览器缓存，无法使服务端已签发链接失效，且旧实现不保存任何可撤销状态。
- **设计（会话绑定 + 可撤销凭证）**：
  - Schema v3（`server/src/models/schema.js`）新增 `auth_sessions` 表：`id`（`sha256(sid)` 主键，不存原始 sid）、`user_id`、`created_at`、`expires_at`、`revoked_at`、`revoke_reason` 与索引；`SCHEMA_MIGRATIONS` 增加 version 3 纯增量迁移，v1/v2 旧库在启动事务内自动补齐（`database.js` 的 `inspectDatabaseBuffer` 对 `user_version>=3` 额外校验该表与关键列）。
  - 新增 `server/src/services/authSessions.js`：`createAuthSession`（32 字节随机 hex `sid`，64 位，数据库仅存 `sha256(sid)`）、`getAuthSession`（区分 `invalid`/`revoked`/`expired`，校验 `user_id`）、`revokeAuthSession`（按会话 id + user_id 更新 `revoked_at`/`revoke_reason`）、`revokeAllAuthSessions`、`pruneExpiredAuthSessions`；会话与 JWT 同为 7 天，注册/登录在同一持久化事务中创建会话并写入 `last_login_at`。
  - JWT 增加 `sid` 声明（不改变 7 天有效期）；`server/src/routes/auth.js` 导出 `createAuthGuard(resolveDb)`（JWT 校验 → 无 `sid` 401 → 查询会话 → 撤销/过期/不存在 401），默认 `authRequired` 与 auth/upload/data 路由工厂均使用该 guard；旧版无 `sid` JWT 升级后 fail-closed 失效，重新登录即可。
  - `server/src/services/mediaAccess.js`：媒体签名载荷改为 `HMAC(filename:familyId:userId:sessionId:expires)`，URL 为 `/api/upload/<filename>?f=<familyId>&u=<userId>&sid=<sid>&e=<expires>&s=<signature>`，**不包含完整 JWT 或 JWT 任何片段**；`signMediaPath` 缺少 `sessionId` 直接抛错；`authorizeMediaAccess` 先验签（缺失/篡改 `sid` 403 `media-link-invalid`），再实时查询会话（已撤销 401 `media-session-revoked`；过期/不存在/用户不匹配 401 `media-session-invalid`），随后保留 `media_files` 归属 404 与实时 `family_memberships` 403 `media-family-membership-required` 校验。
  - `POST /api/auth/logout` 撤销当前会话并持久化（写盘失败 503 回滚、不谎报成功；无/无效令牌幂等返回 `{ success: true, revoked: false }`，有效会话返回 `{ success: true, revoked: true }`，数据库保留 `revoked_at` 与 `revoke_reason` 供审计）。多设备会话互相独立，退出当前设备不影响其他设备；重新登录不会恢复旧链接。
  - `server/src/routes/upload.js` 所有签名/上传/完整性/备份/恢复/删除端点与 `data.js` 路由改用带会话校验的 `requireAuth`；签名端点用当前请求的 `req.user.sid` 生成绑定会话的 URL。
- **多实例撤销一致性评估**：
  - 单实例 / 单容器部署：撤销状态在 SQLite 中持久化，下一次任意请求立即生效（同进程内无缓存失效延迟）。
  - 多实例部署：当前 SQLite 采用 `sql.js` 整库载入内存 + 单写者写回文件，**不支持多进程/多实例并发写同一数据文件**；即使只读副本也各有独立内存副本，撤销状态不共享（A 实例退出后 B 实例仍可能认可旧会话），粘性会话无法修复该问题；本阶段未引入共享会话存储。需要水平扩展时应迁移到共享数据库或集中会话存储并保证所有实例实时读取撤销状态，方可满足多实例一致撤销。
  - 恢复边界：`.bak` 是上一代保存快照；若主库损坏触发自动恢复，可能回退到撤销写入前的快照，使已撤销会话在备份时点仍有效的窗口内短暂复活；恢复后应按运行手册人工复核并强制轮换/通知重新登录（见未解决风险）。
- **测试与真实运行结果**：
  - 新增 `server/tests/auth-session-media-access.test.mjs` **6/6 通过**：注册/登录签发会话且 URL 仅含 `sid` 不含 JWT/签名端点/数据库仅存 `sha256(sid)`/缺 sessionId 抛错；退出登录后旧令牌 401、旧媒体 401 `media-session-revoked`、幂等 `revoked=false`、DB 保留撤销记录；多设备独立、重新登录不恢复旧链接、会话过期/不存在 401、篡改 `sid` 403、无 `sid` 旧式链接 403、无令牌 logout `revoked=false`；成员移除 403（恢复成员后 200）；`authorizeMediaAccess` 纯函数过期/用户不匹配/已撤销分支；登录与退出撤销持久化写盘失败 503 且状态回滚（修复后重试成功）。
  - `server/tests/media-cache-headers.test.mjs` 更新并全量通过：URL 含 `sid`、`sid` 篡改 403、撤销会话后同一有效 URL 返回 401 + `media-session-revoked` + `private, no-store`、源码回归签名五字段。
  - `server/tests/schema-migration-compat.test.mjs` 更新并全量通过：当前版本 3、v1→v3 迁移且 `schema_migrations` 记录 v2/v3、新增 v2 旧库（无 `auth_sessions`）→ v3 自动补齐且旧数据完整。
  - 真实浏览器 E2E `e2e/media-cache-revocation-e2e.test.mjs` **6/6 通过**（Playwright Chromium/Edge 无头 + 构建产物 + 真实服务端）：正常播放/重复加载回源且无缓存命中；跨账号退出后旧链接 401 `media-session-revoked`；家庭切换 403；退出登录后旧链接 401；签名过期 403；新增成员移除后有效会话旧链接 403 `media-family-membership-required`；所有场景确认浏览器缓存无旧媒体条目。
  - 其余引用 `signMediaPath`/媒体 JWT 的服务端测试（`media-integrity`、`media-backup`、`upload-chain-audit`、`auth-persistence`、`release-media-e2e`、`release-persistence-failure`）已按会话绑定适配并通过；`npm run upgrade:acceptance` 更新后 **6/6 PASS**（真实旧库升级到 v3、会话表创建、重复启动幂等、高版本拒绝且磁盘字节不变）。

## 2. 任务二：代理请求头信任边界修复

- **根因**：`server/src/routes/upload.js` 的 `origin(req)` 无条件读取客户端可控的 `X-Forwarded-Host` 与 `X-Forwarded-Proto`，绕过 Express `TRUST_PROXY`；`PUBLIC_BASE_URL` 也未校验即直接拼接。攻击者伪造这些头可让服务端构造指向任意第三方域名的外部 ASR 媒体下载 URL（数据外泄/SSRF 面）。
- **修复**：
  - `server/src/config/httpPolicy.js` 新增：`parsePublicBaseUrl`（仅 `http/https`，拒绝凭据、路径、查询、片段、通配主机）、`normalizeHostHeader`（严格 `host[:port]` 语法，拒绝 `@`、路径分隔符、空白、逗号、通配、非法端口）、`parseAllowedHosts`（逗号分隔白名单，空/非法项拒绝）、`resolveMediaPublicOrigin(req, env)`（优先校验 `PUBLIC_BASE_URL`，配置非法则 fail-closed 返回失败且**不回退请求头**；未配置时要求 `req.protocol` 为 `http/https`，仅当 `app.get('trust proxy')` 为真才采信首个 `X-Forwarded-Host`，否则仅用 `Host`；配置 `ALLOWED_HOSTS` 时必须精确命中；生产环境未配置白名单拒绝动态来源；非生产仅允许回环地址）。
  - `server/src/routes/upload.js` 删除 `origin(req)`，新增 `publicMediaUrl(req, signedPath, env)` 调用 `resolveMediaPublicOrigin`；解析失败返回 `null` 并跳过外部 ASR 转写（不上传第三方、不阻断上传/播放/备份）；`createUploadRouter(deps)` 支持注入 `env`/`transcribeAudio`；`server/.env.example`、`docker-compose.yml`、`README.md`、`docs/QUICKSTART.md`、运行手册同步 `PUBLIC_BASE_URL` 与 `ALLOWED_HOSTS` 说明及部署兼容说明（Docker/反向代理推荐显式配置经校验的 `PUBLIC_BASE_URL`；Capacitor 与本地回环无需配置；不改变既有 Docker/反向代理/单端口部署方式）。
- **测试与结果**：新增 `server/tests/public-media-origin.test.mjs` **8/8 通过**：解析器合法/非法 `PUBLIC_BASE_URL` 与 `ALLOWED_HOSTS`；生产合法配置拼出预期 URL；非法 `PUBLIC_BASE_URL` 不回退伪造头且不调用外部转写；生产无白名单拒绝动态来源；`trust proxy=false` 时忽略伪造 `X-Forwarded-Host` 并改由 `ALLOWED_HOSTS` 验证真实 `Host`；`trust proxy=true` 时按首个 `X-Forwarded-Host` 匹配白名单、伪造非白名单 Host/`X-Forwarded-Proto` 被拒；非生产回环地址允许且非回环拒绝；直接调用 `resolveMediaPublicOrigin` 验证协议/头校验。
- **未解决边界**：`X-Forwarded-Proto` 仅在 `trust proxy` 为真时通过 Express `req.protocol` 间接采信；未提供 `ALLOWED_HOSTS` 且未配置 `PUBLIC_BASE_URL` 的生产部署将跳过外部 ASR（安全优先的默认拒绝）；`TRUST_PROXY` 配置错误（如设为 `true`）仍会让 Express 信任客户端转发头，运行手册与启动校验已要求使用跳数或明确代理 IP 列表。

## 3. 任务三：登录限流饱和攻击与 IP 级限流

- **根因**：旧限流器 Map 达到容量上限时按固定策略淘汰记录，攻击者可用高基数用户名/伪造来源刷满 10000 条，将已阻断的目标账号记录挤出，使目标账号重新获得登录尝试机会；同时缺少独立的 IP 级累计阻断。
- **修复（`server/src/routes/auth.js`）**：
  - 重构为 `FailureMap` + `LoginFailureLimiter`：账号维度 `maxEntries=10000, maxFails=5`，新增独立 IP 维度 `ipMaxEntries=2000, ipMaxFails=50`；`evictOne()` 只淘汰 `count < maxFails` 的未阻断记录，**达到阻断阈值的记录永不淘汰**；当所有槽位均为阻断记录时新键拒绝写入（`recordFailure` 返回 `{ count: 0, stored: false, saturated: true }`，累计 `saturatedDrops`），不覆写已有阻断记录。
  - `isBlocked(key)` 同时检查账号键与该 IP 的所有账号失败累计（独立 IP 级限流：同一来源跨多个用户名累计失败达到 50 次后整体 429，其他 IP 不受影响）；成功登录只清除该账号失败记录，不清除 IP 维度计数；`clear`/窗口清理与容量仍保持有界和可预测。
  - 同步修正代码注释、`docs/RELEASE_OPERATIONS_RUNBOOK.md` 12.3/13.3 节与实际行为一致（单进程内存限流、账号+IP 维度、保护策略与多实例边界）。
- **测试与结果**：`server/tests/login-rate-limit.test.mjs` **17/17 通过**，新增 3 项：`LoginFailureLimiter 饱和保护`（4 槽全为阻断记录后 200 次新用户名洪泛：已阻断集合不变、目标仍被阻断、淘汰数 0、`saturatedDrops>=200`）；`HTTP 饱和攻击`（真实 HTTP、`maxEntries=4,maxFails=2,trustProxy=1`，填满 4 个 `IP|用户名` 阻断记录后 80 次不同用户名错误登录，全部 401、阻断键集合不变、目标正确密码仍 429）；`独立 IP 级限流`（同 IP 6 个用户名各失败 1 次后新用户名与正确密码均 429，另一 IP 正常 200，`ipEntries` 记录该 IP）。原有 8 项用例（5 次失败/成功清除/窗口恢复、高基数边界、并发、trust proxy 默认与显式配置、`TRUST_PROXY` 解析）保持通过。

## 4. 完整回归结果（本阶段）

- 服务端：本地 `node --test server/tests/*.test.mjs` **233/233 通过**（退出码 0；本地 Node v22.23.4；CI Node 24/26 结果见第 5 节）；较第十九阶段 215 项新增/扩展 18 项。
- 客户端：`node --test client/tests/*.test.mjs` **37/37 通过**；`npm run build` 成功（PWA precache 79），`node scripts/verify-client-build.mjs` 通过（`ok:true, errors:0`）。
- 浏览器 E2E（真实 Chromium/Edge 无头 + 构建产物 + 真实服务端）：`media-cache-revocation-e2e.test.mjs` **6/6**、`release-browser-e2e.test.mjs` **6/6**、`pwa-offline-e2e.test.mjs` **1/1**。
- 部署/升级验收：`scripts/staging-acceptance.mjs` **10/10 PASS**（媒体上传/签名下载/备份恢复/重启/升级/回滚/快照全通过）；`scripts/upgrade-acceptance.mjs` **6/6 PASS**（旧 v1 库升级到 v3、v2/v3 迁移记录、`auth_sessions` 建立、重复启动幂等、99 版本拒绝且文件字节不变）。
- 代码提交：`dbeb3b9cc659f6511051c6a32dafe6510abe1490`（父 `5c24d1cb46beb286dd8666d3069413c85b4ef36e`，26 个文件）；`main` 未变，PR #2 保持 open/unmerged。

## 5. CI 与未解决风险、待独立复核

- GitHub Actions Run [`50808707719`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719)（head `dbeb3b9cc659f6511051c6a32dafe6510abe1490`）：**conclusion = success**；**9 个 Job success + `android-api24-emulator` skipped（按设计）**：
  - `build-and-smoke` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987778
  - `node-runtime-compat (Node 24)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987068 ；`node-runtime-compat (Node 26)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987336
  - `docker-deploy-acceptance` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987378
  - `android-build-acceptance` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987502
  - `android-emulator-acceptance (API 26)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987472 ；`(API 34)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987534 ；`(API 36)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987551
  - `android-api24-feasibility` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156800987499 ；`android-api24-emulator` skipped（按设计）：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50808707719/job/156801767620
- 说明：以上 CI 结果对应代码提交 `dbeb3b9cc659f6511051c6a32dafe6510abe1490`；随后仅追加本验收报告章节（文档提交，不改代码），最终分支 head 以 PR #2 与最新 Run 为准。

- **未解决风险**：
  1. **多实例撤销一致性**：撤销状态存于单机 SQLite（`sql.js` 整库内存 + 写回文件），当前架构不支持多实例并发写，也无法在多实例间共享会话撤销状态；单实例/单容器立即一致，多实例需共享存储/单写者，粘性会话无法修复。
  2. **`.bak` 自动恢复可能回退撤销状态**：主库损坏时自动恢复上一代 `.bak`，备份时点之后撤销的会话可能短暂复活（直到再次撤销/过期）；应结合运行手册恢复后强制重新登录或清理会话表。
  3. **媒体授权仍依赖会话与实时 membership 校验**：链接 TTL 1 小时，会话 7 天；成员被移除/会话撤销/过期均立即拒绝，但已登录用户在自己会话有效期内取得的链接仍可在 1 小时内访问其有权访问的媒体（设计预期，符合“保留 filename/familyId/userId 绑定与实时家庭权限校验”）。
  4. **旧版本应用回滚**：旧二进制不识别 `auth_sessions` 与 `sid` 声明，回滚期间已撤销会话与无 `sid` 旧 JWT 的校验行为不同，且可能忽略撤销；仅可作为临时措施，需按运行手册快照回滚。
  5. **登录限流仍为单进程内存**：账号+IP 维度已有界且阻断记录受保护，但多实例/重启清零/不共享计数；生产需网关额外限流。
  6. **外部 ASR 来源解析默认拒绝**：未配置 `PUBLIC_BASE_URL`/`ALLOWED_HOSTS` 的生产部署将跳过外部 ASR（不影响上传/播放/备份）；`TRUST_PROXY` 误设为 `true` 仍需运维避免。
  7. **既有未覆盖项（沿用第十七至十九阶段）**：真机人工验收、应用商店签名链路、iOS、Safari/Firefox 真实缓存行为、Node 26 生产部署、第三方源码审计与 SBOM、Android API 24 不可行（Capacitor 9 要求 API 26+）。
- **请技术负责人独立复核**：
  1. 会话绑定媒体凭证设计（`auth_sessions` 表、JWT `sid` 声明、签名五字段、URL 不含 JWT、撤销与失败语义、旧令牌 fail-closed）是否满足任务一全部 8 条要求，尤其是“退出登录/账号切换/会话失效后旧链接必须失效”与多实例边界说明；
  2. 代理头信任边界（`PUBLIC_BASE_URL` 严格校验与 fail-closed、`trust proxy` 门控、`ALLOWED_HOSTS` 白名单、生产默认拒绝动态来源）及 Docker/反向代理/Capacitor 兼容性说明是否可接受；
  3. 限流饱和保护（阻断记录永不淘汰、全饱和拒收、独立 IP 维度、文档与实现一致性）是否满足任务三 5 条要求；
  4. 上述未解决风险与 CI 结果（含 Node 24/26、Docker、Android API 26/34/36）是否接受；本阶段不自行宣布可发布。

# 第二十一阶段：灾备恢复后的会话安全与单实例部署边界（2026-12-21）

分支 `fix/family-switch-data-leak`（PR #2）；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged。未部署生产、未接触真实用户数据、未删除已有备份、未降低既有安全测试要求。等待技术负责人独立复核。

## 1. 任务一（P1）：数据库恢复后强制撤销全部历史会话

- **根因**：第二十阶段的媒体授权与 JWT 依赖 `auth_sessions` 会话表。主库损坏时服务端从 `.bak` 恢复，而 `.bak` 是上一代保存快照，可能包含用户退出登录之前尚未撤销的会话状态；恢复后已撤销的 `sid` 重新变为有效，旧 JWT 与旧媒体 URL 可再次访问媒体，违背“退出登录即撤销”的安全承诺。
- **实现**（`server/src/models/database.js`、`server/src/services/authSessions.js`、`server/src/app.js`）：
  1. **检测实际恢复**：`openDatabaseForPath` 实际执行 `.bak` 恢复并原子替换主库后，在模块内记录本次进程 `openedFromBackupRecovery=true` 并交给启动流程；正常打开有效主库（`not-needed`）与全新库不会触发。
  2. **跨崩溃窗口的待撤销标记**：在替换主库前，以临时文件（`0600`）+ fsync + rename 写入 `<DATABASE_PATH>.recovery-pending`（内容仅含 `version/at/reason`，不含 sid、JWT、密码、媒体 URL 或用户数据）。恢复成功但进程在撤销落盘前崩溃，或撤销写盘失败拒绝启动后，下次启动即使主库已是有效库（不再触发 `.bak` 恢复）也会因该标记强制撤销；只有撤销成功落盘后才删除标记。恢复中断/隔离失败会清理本次标记并保持原状态。
  3. **监听端口前撤销**：`initDatabase()` 执行顺序为 `getDatabase()`（含 `.bak` 恢复检测）→ `applySchema()`（旧版备份自动补齐 Schema v3 会话表）→ `revokeSessionsAfterBackupRecovery()`（撤销并可靠落盘）→ 种子/迁移/最终保存；全部成功后才由 `startServer()` 调用 `app.listen()`，不存在“端口已服务但会话未撤销”的实例。
  4. **可靠持久化边界**：新增 `revokeAllActiveAuthSessions(db, { reason:'database-backup-recovery' })` 更新 `auth_sessions WHERE revoked_at IS NULL`；调用经 `runPersistedMutation` 包装，保存走 `saveDatabase()`（临时文件 + fsync + `.bak` 轮换 + 原子 rename）。**写盘失败会回滚内存修改并返回失败，随后抛出启动错误，`startServer()` 拒绝启动、进程非零退出、不监听端口**；绝不只是内存改 `revoked_at`。故障解除后重启凭遗留标记重试撤销。
  5. **不删除数据/不清空家庭数据/不删除备份**：仅更新 `auth_sessions.revoked_at` 与 `revoke_reason`；用户、家庭、家庭数据、媒体记录、上传媒体文件、`.bak` 与损坏主库 `.corrupt-*` 证据全部保留。
  6. **恢复后强制重新登录**：历史 JWT 在 `createAuthGuard` 返回 401；历史媒体 URL 因会话已撤销返回 401 `media-session-revoked`；原密码重新登录创建新会话后可正常访问家庭数据与媒体；正常重启不会重复撤销新会话。
  7. **安全审计日志**：成功输出 `scope:"database-recovery"`、`event:"recovery_sessions_revoked"`、`at`、`trigger`（`backup-recovery` / `recovery-pending-marker`）、`reason:"database-backup-recovery"`、`revokedSessions` 数量、`persisted:true`、`markerCleared`；失败输出 `event:"recovery_session_revocation_failed"`、`result:"refused-startup"`、`stage`。日志不含 sid、会话哈希、JWT、密码、媒体 URL 或用户数据。
  8. **人工恢复补充**：手工用离线快照替换数据库文件（不走 `.bak` 自动恢复）时，运维须在启动前创建空文件 `<DATABASE_PATH>.recovery-pending`，服务端启动时同样强制撤销全部历史会话并落盘后删除标记；已写入运行手册 12.5/14.1。
- **验收测试**：新增 `server/tests/recovery-session-revocation.test.mjs` **3/3 通过**（真实子进程，场景 A/B/C 见下）；`database-backup-recovery.test.mjs` **9/9**、`auth-session-media-access.test.mjs` **6/6**、`schema-migration-compat.test.mjs` 全量通过；真实浏览器 E2E 6/6 通过。

## 2. 任务二：灾备恢复故障注入（真实进程测试结果）

新增 `server/tests/recovery-session-revocation.test.mjs`，全部使用独立临时目录与真实 Node 子进程（`startServer` 真实监听 + HTTP 请求），不触碰生产数据：

- **场景 A（主库损坏 + 退出前备份恢复）**：子进程 1 登录 → 写入家庭数据 `recovery_session_marker` + 上传 PNG 照片 → 复制主库保存“含有效会话”的备份 → 退出登录（`revoked:true`，旧 JWT 401、旧媒体 401 `media-session-revoked`）→ 测试将主库写为损坏字节、把退出前备份放入 `.bak`。子进程 2 启动后自动恢复：旧 JWT `/api/auth/me` **401**；旧媒体 URL **401 `media-session-revoked`**；重新登录 **200**；家庭数据 marker 读回 200 完整；`/api/upload/integrity` `integrityFailed=0` 且 `ok>=1`；重新签名下载照片 **200** 且 SHA-256 与原图一致。日志含 `database_recovered` 与 `recovery_sessions_revoked`、`revokedSessions>=1`，不含 sid/JWT/密码/媒体 URL；DB 中旧会话行仍存在且 `revoked_at` 非空、`revoke_reason='database-backup-recovery'`，家庭数据/媒体记录完整，`.recovery-pending` 已清理，`.bak` 与 `.corrupt-*` 证据保留且证据字节与损坏输入一致。
- **场景 B（恢复后撤销会话写盘失败）**：通过仅测试可用的注入接口（`setRecoverySessionRevocationSaveHookForTests`）让撤销持久化写盘抛错。真实进程启动失败：**退出码非 0、无 `Server running`/监听输出、`__START_FAILED__` 且 `started:false`、对指定端口 `fetch /api/health` 连接被拒**；日志记录 `recovery_session_revocation_failed` 与 `result:"refused-startup"`，不含敏感值；磁盘上 `.recovery-pending` 保留、会话仍为未撤销（写盘失败已回滚内存）。故障解除后重启：主库已有效（不触发 `.bak` 恢复）但凭遗留标记触发撤销（日志 `trigger:"recovery-pending-marker"`），旧 JWT/旧媒体 401 `media-session-revoked`，新登录 200，DB 旧会话持久化撤销、标记清理。
- **场景 C（重复重启 + 正常重新登录）**：完成场景 A 恢复并记录 DB 中旧会话 `revoked_at` 后，连续 3 次正常重启真实进程：每次旧 JWT 401、旧媒体 401 `media-session-revoked`、恢复后新登录会话 `/api/auth/me` 200、再次重新登录及 `/me` 200；日志不再出现 `database_recovered` / `recovery_sessions_revoked`（不重复撤销）；DB 旧会话 `revoked_at` 与 `revoke_reason` 保持不变、不存在“重新激活”；`.recovery-pending` 不存在。

## 3. 任务三（P1）：多实例部署限制与重复写入检测评估

- **明确仅支持单实例**：`sql.js` 将整库载入进程内存，写操作导出整库快照经临时文件 + fsync + rename 覆盖主文件，多进程/多实例并发写会产生后写覆盖、丢失写入或数据库损坏；登录限流与撤销状态也不共享。当前部署形态限定为单进程/单容器。
- **文档与部署说明更新**：
  - `docs/RELEASE_OPERATIONS_RUNBOOK.md` 新增第 14 节（14.1 恢复后强制撤销、14.2 单实例限制与检测评估、14.3/14.4 说明与验收清单）并同步 12.5 人工恢复与 13.1 残余边界；
  - `README.md` Docker 一键部署处、`docs/QUICKSTART.md`、`docker-compose.yml` 顶部与数据卷注释、`server/.env.example` 明确：禁止 `docker compose up --scale familyvault=N`、Kubernetes `replicas>1`、多主机共享卷、滚动更新期间新旧进程重叠写同一数据目录；先停旧进程再启新进程为受支持形态；
  - `server/src/app.js` 初始化成功后输出单实例提示日志（仅提示，不是检测机制）。
- **启动重复写入检测评估**：经评估**无法可靠检测，因此未实现也不宣称具备该能力**。PID/锁文件在容器 PID 命名空间（多容器均可能为 PID 1）、跨主机共享卷、PID 复用、崩溃遗留锁、NFS 锁语义差异下无法区分合法重启与并发写者；`sql.js` 亦不持有操作系统级数据库文件锁。该限制已在运行手册 14.2、README、QUICKSTART、`.env.example` 与 compose 中明确披露，要求由编排层（单容器、单副本、Recreate 策略）保证单写者。
- **未来迁移路径**：若需水平扩展，先迁移共享数据库（如 PostgreSQL/MySQL，含 `auth_sessions` 表与事务/行级撤销）或共享会话存储（如 Redis）承载撤销与限流计数，媒体迁移共享对象存储并采用单写者/分布式锁；所有实例每次请求实时查询共享撤销状态，避免依赖粘性会话。迁移涉及一致性、故障降级与灾备重设计，应单独立项，本阶段未仓促引入 Redis 或更换数据库。

## 4. 完整回归结果

- 服务端：本地 `node --test server/tests/*.test.mjs` **236/236 通过**（退出码 0；较第二十阶段 233 新增 3 项真实进程场景）；CI build-and-smoke 日志确认 `tests 236 / pass 236`。
- 会话撤销与媒体授权：`recovery-session-revocation.test.mjs` **3/3**、`auth-session-media-access.test.mjs` **6/6**（含于全量）、`media-cache-headers.test.mjs`、`database-backup-recovery.test.mjs` **9/9**。
- 客户端：`node --test client/tests/*.test.mjs` **37/37 通过**；`npm run build` 成功（PWA precache 79），`verify-client-build.mjs` `ok:true, errors:0`。
- 浏览器 E2E（真实 Chromium/Edge + 构建产物 + 真实服务端）：`media-cache-revocation-e2e.test.mjs` **6/6**、`release-browser-e2e.test.mjs` **6/6**、`pwa-offline-e2e.test.mjs` **1/1**。
- Staging 真实进程恢复验收：`scripts/staging-acceptance.mjs` **11/11 PASS**（新增第 10 步：Staging 发布进程上真实退出登录 → 主库损坏 → `.bak` 取退出前备份 → 自动恢复后旧 JWT/旧媒体 401、强制撤销审计日志、数据/媒体完整、重新登录与媒体下载可用；CI 日志同样确认第 10/11 步 PASS）；跨版本升级验收 `upgrade-acceptance.mjs` **6/6 PASS**。
- 代码提交：`29220ff2c1853d2cd49e976e2f4d22bdee8a69d8`（父 `614d72073a412803b835611d4e4cc639062e8097`，10 个文件）。

## 5. CI 与未解决风险、待独立复核

- **代码提交 GitHub Actions Run [`50812837528`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528)**（head `29220ff2c1853d2cd49e976e2f4d22bdee8a69d8`）：run conclusion=**failure**，**8 个 Job success + 1 个 Job failure（`android-emulator-acceptance (API 34)`）+ `android-api24-emulator` skipped（按设计）**：
  - `build-and-smoke` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090556 （日志确认服务端 `tests 236 / pass 236`、媒体 E2E、Staging 11/11、升级验收等通过）
  - `node-runtime-compat (Node 24)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090530 ；`node-runtime-compat (Node 26)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090391
  - `docker-deploy-acceptance` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090376
  - `android-build-acceptance` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090676
  - `android-emulator-acceptance (API 26)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090662 ；`(API 36)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090495
  - `android-api24-feasibility` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090074 ；`android-api24-emulator` skipped：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815809356
  - `android-emulator-acceptance (API 34)` **failure**：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50812837528/job/156815090700 。失败步骤为第 9 步「Android 模拟器真实安装与功能验收（API 34）」：系统 PhotoPicker 界面显示 “This app can only access the photos you select / No photo…”，未显示已索引的测试图片 `fv-chooser-e2e.png`，导致 `media-upload-image` 超时失败及其后续检查前置失败；此前 install/launch/register/data-write/data-read 均 PASS，设备设置已恢复。该次为系统照片选择器环境抖动（第十九阶段 CI 亦出现过类似 API 34/PhotoPicker 抖动），本次提交未修改任何 Android 代码/依赖/清单；其余日志打印的新增启动提示“单实例模式”正常出现。最终文档提交将触发新的完整 Run 复验，结果记录在 PR #2 完成通知与交付说明中。

- **未解决风险**：
  1. **单实例限制**：当前不支持水平扩展/多副本；服务端不提供可靠的重复写者检测（已明确披露，无虚构检测），必须由部署编排保证单写者；多实例会话撤销仍不一致。
  2. **人工恢复须建标记**：绕过 `.bak` 自动恢复、手工替换数据库文件时，若运维未创建 `<DATABASE_PATH>.recovery-pending`，旧快照中的历史会话不会被自动撤销；运行手册已将其列为强制步骤，但无法在进程外强制。
  3. **恢复后全体历史会话失效**：恢复会撤销全部用户的所有现有会话（包括管理员与其他设备），这是安全优先的预期行为，用户需重新登录；恢复后新登录的会话正常保留。
  4. **`.bak` 备份仍可能含未撤销会话**：恢复后首次落盘会把恢复出的旧快照轮换进 `.bak`（保留备份不删除）；若主库再次损坏会再次触发强制撤销，但离线备份文件本身可能包含旧会话记录，应妥善保护备份访问权限。
  5. **登录限流仍为单进程内存**、`TRUST_PROXY=true` 误配风险、生产未配置 `PUBLIC_BASE_URL`/`ALLOWED_HOSTS` 时跳过外部 ASR、旧版本回滚不识别会话撤销等第二十阶段既有边界仍存在。
  6. **既有未覆盖项沿用**：真机人工验收、应用商店签名/上架、iOS、Safari/Firefox 真实缓存、Node 26 生产部署、第三方源码审计与 SBOM、Android API 24 不可行。
  7. **Android API 34 模拟器 PhotoPicker 环境抖动**：代码提交 Run `50812837528` 中 API 34 模拟器 Job 在系统 PhotoPicker 未显示测试图片（`No photo…`，其余 8 个业务检查通过），属已知模拟器照片选择器环境抖动（第十九阶段亦出现类似抖动），本次未改动 Android 代码；最终文档提交验证 Run 见 PR #2 完成通知与交付说明。
- **请技术负责人独立复核**：
  1. 恢复检测（`openedFromBackupRecovery`）、`.recovery-pending` 标记的写入顺序/失败清理/崩溃窗口处理、监听前撤销与 `runPersistedMutation` 写盘失败拒绝启动语义是否满足任务一 8 条要求；
  2. 三个真实进程故障注入场景（A/B/C）的断言强度与日志无敏感信息结论；
  3. 单实例限制文档、启动重复写者检测“不可靠故不实现”的披露及未来迁移路径是否满足任务三 6 条要求；
  4. Staging 11 步（含恢复后强制撤销）、全量测试、CI 各 Job 结果（含 API 34 抖动的说明/复验）及上述风险是否接受；本阶段不自行宣布可发布。

## 附：第二十一阶段 CI 复验记录

- 验收报告文档提交 `683962076068f70aed800b00db4494134518cbcb` 的 Run [`50814378147`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50814378147)：其余 8 个 Job success + `android-api24-emulator` skipped；`android-emulator-acceptance (API 34)` 再次在同一位置出现系统 PhotoPicker 未显示测试图片（“No photo…”）的环境抖动（前置 install/launch/register/data-write/data-read 均 PASS、设备设置已恢复），与代码改动无关（本阶段未修改 Android 代码/依赖/清单）。后续文档复验 Run 结果记录在 PR #2 完成通知与交付说明中。


# 第二十二阶段：恢复标记的崩溃持久化加固（2026-12-21）

分支 `fix/family-switch-data-leak`（PR #2）；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged。未部署生产、未接触真实用户数据、未删除任何备份或用户数据、未引入新依赖、未降低既有安全测试要求。等待技术负责人独立复核。

## 1. 修复内容（P1：恢复待撤销标记缺少父目录 fsync）

- **问题根因**：第二十一阶段 `writeRecoveryPendingMarker()` 仅对标记文件本体执行 fsync 后再原子 rename，但未对标记父目录执行 fsync。突然断电或文件系统元数据未持久化时，可能出现“正式数据库已替换为恢复库，但 `.recovery-pending` 目录项丢失”的窗口；下次启动主库已是有效库、不再触发 `.bak` 恢复，标记也不存在，备份中的旧会话被重新激活。
- **实现**（`server/src/models/database.js`）：
  1. **严格目录持久化 `syncDirectoryStrict()`**：对目录句柄执行真实 `fsync`，任何 open/fsync/close 失败（含平台/文件系统不支持）都抛出带 `directorySyncFailed`/`directorySyncUnsupported` 标记的错误，**不吞错、不降级为 best-effort**。POSIX 使用 `O_RDONLY | O_DIRECTORY`（若可用）打开目录；Windows 上 Node/libuv 对只读目录句柄 `fsync` 返回 `EPERM`，改用 `O_RDWR` 目录句柄执行 `fsync`（映射为 `FlushFileBuffers`）。
  2. **标记写入固定顺序**：`writeRecoveryPendingMarker()` 按 `create`（临时文件 `wx` / `0600`）→ `write` → `file-fsync` → `close` → `rename` → `directory-fsync`（父目录）执行；任一步失败清理临时文件/标记并抛错，错误携带 `recoveryMarkerStage`。`openDatabaseForPath()` 捕获后在**隔离损坏主库与替换正式数据库之前**中止恢复，日志 `event:"database_recovery_failed"`、`result:"recovery-marker-failed"`、`markerStage`、`markerErrorCode`、`directorySyncUnsupported`；主库与 `.bak` 字节保持不变，无隔离证据、无残留临时文件/标记。
  3. **隔离损坏主库的目录持久化**：主库 `rename` 为 `.corrupt-*` 后立即 `syncDirectoryStrict`；失败时尽量归还隔离文件、移除标记并中止（`result:"quarantine-failed"`、`quarantineStage:"directory-fsync"`），不进入替换流程。
  4. **正式数据库替换后的目录持久化**：`recover.tmp` 写入 → fsync → `rename` 到主库路径 → `syncDirectoryStrict`。rename 前失败保持既有 `recovery-interrupted` 回滚；**rename 后目录 fsync 失败**时不记录恢复成功、`result:"recovery-replace-durability-failed"`（`directorySyncStage:"after-database-replace"`），保留 `.recovery-pending` 标记、`.corrupt-*` 证据与 `.bak` 并抛错拒绝本次启动；下次启动若主库已是恢复出的有效库，凭标记强制撤销历史会话后再提供服务。
  5. **标记清理与撤销落盘的先后顺序**：`revokeSessionsAfterBackupRecovery()` 使用 `saveDatabase({ requireDirectorySync: true })` 落盘撤销状态（`saveSnapshotToFile` 在 rename 后严格 fsync 父目录，失败抛错），确认撤销已持久化后才尝试 `unlink` 标记。标记删除失败保留标记并继续本次安全运行（`markerCleared:false`）；下次启动检测到标记再次撤销全部活动会话（旧会话绝不复活；期间新登录会话会被一并撤销，用户重新登录即可）。普通写盘路径保持默认 best-effort 目录 fsync 语义避免内存/磁盘分裂，恢复相关路径（标记、隔离/替换顺序确认、撤销落盘）一律严格 fail-closed，代码注释与运行手册明确区分。
  6. **审计日志**：成功 `database_recovered` 增加 `markerDirectorySynced:true`；新增上述阶段失败字段；日志仍不含 sid、会话哈希、JWT、密码、媒体 URL 或任何用户数据。

## 2. 平台与文件系统对目录 fsync 的支持边界（明确披露）

- **Linux（生产 Docker 主要形态）**：ext4/xfs/btrfs 等本地文件系统通过 `open(O_RDONLY|O_DIRECTORY)` + `fsync` 执行，通常支持；Docker 命名卷/绑定挂载取决于宿主机底层文件系统（overlay2 通常透传）。本次 CI Linux 运行环境下全部恢复相关测试与 Staging 恢复步骤通过。
- **macOS**：APFS/HFS+ 对目录 `fsync` 通常支持（实现走 `O_RDONLY`）。
- **Windows**：只读目录句柄 `fsync` 返回 `EPERM`（Node 22.23.4 实测），实现改用 `O_RDWR` 目录句柄 `fsync`（`FlushFileBuffers`）；本机 NTFS 卷上由真实文件测试与真实进程场景验证通过。ReFS/exFAT/FAT、SMB/CIFS 网络盘与部分虚拟化/过滤驱动未逐一验证，若拒绝则按失败处理。
- **网络/共享/分布式文件系统（NFS/SMB/CIFS/部分 FUSE）**：不保证目录 fsync 语义；生产数据目录须使用支持目录 fsync 的本地卷（多实例共享卷本身已被第 14.2 节禁止）。
- **不支持时的处理**：`EINVAL/ENOTSUP/EOPNOTSUPP/ENOSYS/EPERM/EACCES/EBADF/EISDIR/EROFS` 等错误在日志中标记 `directorySyncUnsupported:true`，恢复流程 fail-closed 中止并拒绝启动（不会隔离或替换数据库、不降级 best-effort）；运维需将数据目录迁移到支持目录 fsync 的本地文件系统后重试，或按运行手册 12.5 人工恢复并创建标记。运行手册新增第 15 节（15.1 实现与顺序、15.2 平台/文件系统边界、15.3 验收命令与检查清单），并同步 12.5、14.1、README、QUICKSTART、`server/.env.example`。

## 3. 新增测试与覆盖（`server/tests/recovery-marker-durability.test.mjs`，11/11 通过）

- 单元/真实文件故障注入（包装真实 fs 仅注入指定故障）：
  - **A 标记文件写入失败**：抛错中止，`result:"recovery-marker-failed"`、`markerStage:"write"`；损坏主库与 `.bak` 字节不变、无 `.corrupt-*` 隔离证据、无标记/临时残留，未进入替换流程。
  - **B 标记文件 fsync 失败**：同上，`markerStage:"file-fsync"`。
  - **C 标记 rename 失败**：同上，`markerStage:"rename"`，临时文件已清理。
  - **D 标记父目录 fsync 失败**：分别注入 `EIO`、`ENOTSUP`、`EINVAL`；均中止于替换前，`markerStage:"directory-fsync"`，`directorySyncUnsupported` 与错误码记录正确，不支持错误在错误消息中明确说明。
  - **持久化顺序断言**：事件序列严格为 `marker-open → marker-write → marker-file-fsync → marker-rename → dir-fsync-1 → quarantine-rename → dir-fsync-2 → recover-open → recover-write → recover-file-fsync → recover-rename → dir-fsync-3`，证明只有标记取得父目录 fsync 确认后才隔离主库、替换正式数据库后再次确认父目录持久化。
  - **隔离主库阶段父目录 fsync 失败**：`result:"quarantine-failed"`、`quarantineStage:"directory-fsync"`，已隔离主库回滚、正式库仍为损坏原文件、标记不残留。
  - **替换后父目录 fsync 失败**：`result:"recovery-replace-durability-failed"`、`directorySyncStage:"after-database-replace"`，不记录 `database_recovered`；保留 `.recovery-pending` 标记、`.corrupt-*` 证据与 `.bak`，主库文件为恢复后内容。
- 真实 Node 子进程（真实 `startServer` 监听 + HTTP + 真实临时数据目录）：
  - **E 恢复过程中进程崩溃**：新增仅测试可用的恢复流程阶段钩子 `setRecoveryFlowHookForTests`，分别在 `marker-persisted`、`quarantine-persisted`、`database-replaced` 三个阶段 `process.exit(137)` 模拟崩溃；崩溃后 `.recovery-pending` 均存在、按阶段断言隔离证据/主库状态且无临时残留；重启后均成功撤销旧会话：旧 JWT 401、旧媒体 URL 401 `media-session-revoked`、重新登录 200、家庭数据完整、标记清理、磁盘旧会话 `revoked_at` 非空且 `revoke_reason='database-backup-recovery'`；前两阶段重启日志为 `trigger:"backup-recovery"`，`database-replaced` 阶段日志为 `trigger:"recovery-pending-marker"` 且不再记录 `database_recovered`。
  - **F 恢复成功后连续重启**：首次恢复后连续 3 次正常重启，旧 JWT 与旧媒体 URL 始终 401 `media-session-revoked`，恢复后新会话保持 200、重新登录 200，不重复恢复/撤销，磁盘旧会话 `revoked_at` 不变，标记不存在。
  - **G 正常启动**：健康数据库正常重启，现有会话 `/api/auth/me` 保持 200，`getDatabaseRecoveryState().result === "not-needed"`，不输出任何恢复/撤销事件，不产生 `.recovery-pending`、`.corrupt-*` 或临时文件，磁盘会话未被修改。
  - **I 标记清除失败**：子进程注入 `.recovery-pending` 的 `unlinkSync` 失败；本次启动仍成功撤销旧会话（旧 JWT/旧媒体 401）、继续运行并输出 `markerCleared:false`，标记保留；下一次正常启动因此再次触发撤销（`trigger:"recovery-pending-marker"`、`markerCleared:true`），旧 JWT/旧媒体持续 401，上次启动后新登录会话也被安全撤销，标记清理；再下一次启动不再重复撤销。
- **H 原有故障注入 A/B/C 继续通过**：`server/tests/recovery-session-revocation.test.mjs` 3/3 通过（场景 A 退出前备份恢复、场景 B 撤销写盘失败拒绝启动与遗留标记重试、场景 C 重复重启不复活旧会话）；`database-backup-recovery.test.mjs` 9/9 通过。

## 4. 完整回归与 CI 结果

- 服务端：本地 `node --test server/tests/*.test.mjs` **247/247 通过**（退出码 0，较第二十一阶段 236 新增 11 项）；CI `build-and-smoke` 日志确认 `tests 247 / pass 247`。
- 客户端：`node --test client/tests/*.test.mjs` **37/37 通过**；`npm run build` 成功（PWA precache 79），`verify-client-build.mjs` `ok:true, errors:0, precacheCount:79`。
- 浏览器 E2E：`media-cache-revocation-e2e.test.mjs` 6/6、`release-browser-e2e.test.mjs` 6/6、`pwa-offline-e2e.test.mjs` 1/1（合计 **13/13**）。
- 真实进程验收：`scripts/staging-acceptance.mjs` **11/11 PASS**（含第 10 步真实灾备恢复 + 强制撤销；CI 日志一致）；`scripts/upgrade-acceptance.mjs` **6/6 PASS**。
- 代码提交：`33bf854cc26defeb18daf29d2b3625c5b4c789db`（父 `5c88e216d901315a45eafcbba0c5313c471a65ed`，6 个文件：`server/src/models/database.js`、`server/tests/recovery-marker-durability.test.mjs`、`docs/RELEASE_OPERATIONS_RUNBOOK.md`、`README.md`、`docs/QUICKSTART.md`、`server/.env.example`）。
- **GitHub Actions Run [`50819244279`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279)**（head `33bf854cc26defeb18daf29d2b3625c5b4c789db`）：`status=completed`、`conclusion=success`，**9 个 Job success + `android-api24-emulator` skipped（按设计）**：
  - `build-and-smoke` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837170009 （日志确认服务端 247/247、Staging 11/11、升级验收通过等）
  - `node-runtime-compat (Node 24)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837170244 ；`node-runtime-compat (Node 26)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837170107
  - `docker-deploy-acceptance` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837169518
  - `android-build-acceptance` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837169985
  - `android-emulator-acceptance (API 26)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837169969 ；`(API 34)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837170113 ；`(API 36)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837170347
  - `android-api24-feasibility` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156837170056 ；`android-api24-emulator` skipped：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279/job/156838242421
- 本验收报告为文档追加提交（不改代码）；其触发的最终 CI Run 结果记录在 PR #2 完成通知与交付说明中。

## 5. 未解决风险与待独立复核

- **未解决风险**：
  1. **目录 fsync 依赖存储栈**：在不支持目录 fsync 或语义不一致的网络/共享/FUSE 文件系统上，自动恢复会 fail-closed 拒绝启动（安全但需人工迁移数据目录到支持的本地卷或按 12.5 人工恢复）；Windows 仅实测本地 NTFS，其他 Windows 文件系统未逐一验证。
  2. **断电/掉盘不可绝对证明**：目录 fsync 返回成功表示内核/文件系统已确认持久化，但虚拟化层、磁盘固件谎报写缓存（write cache）或硬件故障仍可能破坏持久性；生产应使用带掉电保护/正确写缓存的存储与多代离线备份。
  3. **普通运行写盘仍为 best-effort 目录 fsync**：为保持既有落盘事务语义，`saveSnapshotToFile` 默认路径目录 fsync 失败不抛错；该路径的崩溃一致性仍依赖既有 `.bak` 轮换与恢复流程，本次仅将恢复相关路径（标记、隔离/替换、恢复后撤销）升级为严格确认。
  4. **标记清理失败的副作用**：标记删除失败保留标记，后续启动会再次撤销全部活动会话（包括清理失败后新登录的会话），用户需重新登录；这是安全优先的预期行为，已写入手册，但可能造成一次额外全员重登。
  5. **人工离线恢复**：绕过 `.bak` 自动恢复时仍需运维在启动前创建 `.recovery-pending` 标记；运维若漏建且同时未按新流程操作，旧会话不会自动撤销（运行手册 12.5/14.1/15 已列为强制步骤）。
  6. **沿用边界**：单实例限制与无重复写者检测、登录限流单进程内存、`TRUST_PROXY=true` 误配、未配 `PUBLIC_BASE_URL`/`ALLOWED_HOSTS` 跳过外部 ASR、旧版本回滚不识别会话撤销/标记、`.bak` 与离线备份可能保留旧会话记录需权限保护、真机/商店/iOS/缓存覆盖等既有未覆盖项；Android API 34 PhotoPicker 环境抖动本次代码提交 Run 已通过，但仍属已知模拟器环境风险。
- **请技术负责人独立复核**：
  1. `writeRecoveryPendingMarker()` 的创建/写入/文件 fsync/rename/父目录 fsync 顺序及 A-D 故障注入断言是否满足“标记未可靠持久化前不得隔离/替换主库”；
  2. 隔离、替换、撤销落盘各阶段父目录 fsync 失败时的 fail-closed 状态与崩溃持久化顺序（持久化顺序断言、替换后失败保留标记/证据、下次启动撤销）是否完整；
  3. Windows `O_RDWR` 目录句柄与 POSIX `O_RDONLY|O_DIRECTORY` 的平台边界说明、网络/共享文件系统不支持时的 fail-closed 处理及文档披露是否可接受；
  4. 标记清理失败保留标记并继续运行、后续启动再次撤销的语义是否满足“不重新激活旧会话”；E-I 真实进程测试、全量回归与 CI Run `50819244279` 结果是否接受；本阶段不自行宣布可发布。

## 附：第二十二阶段 CI 复验记录

- 代码提交 `33bf854cc26defeb18daf29d2b3625c5b4c789db` 的 Run [`50819244279`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50819244279) 为完整 `success`（9 success + `android-api24-emulator` skipped），包含 `build-and-smoke`（服务端 247/247、Staging 11/11、升级验收）、Node 24/26、Docker、Android API 26/34/36 全部通过。
- 验收报告文档提交 `0b0917b2d277644bfe9925253d6058558535b6f2` 的 Run [`50820912447`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50820912447)：其余 8 个 Job success + `android-api24-emulator` skipped；`android-emulator-acceptance (API 34)`（Job `156842926374`，https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50820912447/job/156842926374 ）在第 9 步失败：系统 PhotoPicker 显示 “This app can only access the photos you select / No photos or videos”，未显示已索引的测试图片 `fv-chooser-e2e.png`，导致 `media-upload-image` 及其后续检查前置失败（此前 install/launch/register/data-write/data-read 均 PASS、设备设置已恢复，`restoreOk:true`）。该次为系统照片选择器环境抖动（第十九、二十一阶段 CI 亦出现过相同签名，且本阶段代码提交 Run `50819244279` 的 API 34 Job 已通过），本阶段未修改任何 Android 代码/依赖/清单。后续文档复验 Run 结果记录在 PR #2 完成通知与交付说明中。

# 第二十三阶段：恢复标记清理的持久化闭环（2026-12-22）

分支 `fix/family-switch-data-leak`（PR #2）；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged。未部署生产、未接触真实用户数据、未删除任何备份或用户数据、未引入新依赖、未降低既有安全测试要求。等待技术负责人独立复核。

## 1. 修复内容（P2：`.recovery-pending` 删除缺少父目录 fsync）

- **问题根因**：第二十二阶段 `removeRecoveryPendingMarker()` 只执行 `unlink`，未对标记父目录执行 `fsync`；恢复成功后标记删除可能未持久化，突然断电会使已删除的 `.recovery-pending` 目录项重新出现，下一次启动再次撤销全部会话（包括恢复成功后新登录的会话）。同时第二十二阶段“删除失败保留标记并继续运行”允许在标记状态不确定时创建新登录会话。
- **实现**（`server/src/models/database.js`）：
  1. `removeRecoveryPendingMarker(fsImpl, markerPath, options)` 改为严格协议：检查存在 → `unlink` → `syncDirectoryStrict(父目录)`；返回 `{ existed, cleared, stage, errorCode, directorySyncUnsupported, error }`。**只有实际 unlink 成功且父目录 fsync 成功才返回 `cleared:true`**；unlink 失败、父目录 fsync 失败（含平台/文件系统不支持）或标记不存在（`stage:"missing"`）均返回 `cleared:false` 与失败阶段/错误码，不吞错、不降级 best-effort。
  2. **全部 `.recovery-pending` 删除路径统一走严格协议**：恢复后撤销成功后的清理、`writeRecoveryPendingMarker()` 目录 fsync 失败后的清理、隔离主库失败后的清理、正式数据库替换中断后的清理。新增 `markerCleanupLogFields()` 在失败日志记录 `markerCleanupCleared`/`markerCleanupStage`/`markerCleanupErrorCode`/`markerCleanupDirectorySyncUnsupported`，仍不含 sid、会话哈希、JWT、密码、媒体 URL 或用户数据。
  3. **撤销结果与标记清理解耦**：`revokeSessionsAfterBackupRecovery()` 先用 `saveDatabase({ requireDirectorySync: true })` 确认撤销已可靠落盘（含 rename 后父目录 fsync），再严格清理标记；**标记清理失败绝不回滚已落盘的撤销结果**（不调用 `restoreSnapshot`）。
  4. **标记清理失败的最终启动行为（fail-closed）**：unlink 失败、父目录 fsync 失败或标记缺失时，输出 `recovery_sessions_revoked`（`persisted:true`、`markerCleared:false`、清理阶段/错误码）和 `recovery_marker_cleanup_failed`（`result:"refused-startup"`、`revocationPersisted:true`、`markerStage`、`markerErrorCode`、`directorySyncUnsupported`）；`initDatabase()` 抛错，`startServer()` 在 `app.listen()` 前拒绝，进程非零退出、不监听 HTTP 端口，不创建新登录会话；`openedFromBackupRecovery` 重置。下次启动重新检查：标记仍在（unlink 失败/断电重现）则再次撤销全部活动会话并重试严格清理；标记已不存在（unlink 已生效但持久化未获确认）则按已持久化撤销结果健康启动，若断电使标记重现则下次启动再撤销；存储持续拒绝时持续拒绝启动，需运维修复存储/权限。**第二十二阶段“清理失败继续运行”的旧行为已被取代**，运行手册 15.1/15.3 已同步。
  5. 新增仅测试使用的恢复流程阶段钩子 `revocation-persisted`、`marker-unlinked`、`marker-cleared`，用于真实子进程崩溃注入。
  6. 保留标记残留时的重复撤销保护：仍只更新 `auth_sessions WHERE revoked_at IS NULL`，不删除/修改用户、家庭、家庭数据、媒体记录、`.bak` 或 `.corrupt-*` 证据。

## 2. 新增测试与结果（`server/tests/recovery-marker-cleanup-durability.test.mjs`，6/6 通过）

- **A unlink + 父目录 fsync 均成功**：真实进程包装 fs 记录事件顺序，断言 `marker-unlink` 之后存在 `dir-fsync-after-marker-unlink`（且撤销落盘前已有目录 fsync）；日志 `markerCleared:true`、无 `recovery_marker_cleanup_failed`；旧 JWT/旧媒体 401 `media-session-revoked`，重新登录 200，DB 旧会话 `revoked_at` 非空且 `revoke_reason='database-backup-recovery'`，标记已清理、`.bak` 与 1 个 `.corrupt-*` 证据保留、无临时文件。
- **B unlink 成功、清理阶段父目录 fsync 失败（EIO）**：注入后启动非零退出，输出 `__CLEANUP_START_FAILED__`（`started:false`），无监听/`Server running`；日志 `recovery_sessions_revoked` 带 `markerCleared:false`、`markerCleanupStage:"directory-fsync"`、`markerCleanupErrorCode:"EIO"`，`recovery_marker_cleanup_failed` 带 `result:"refused-startup"`，无 `markerCleared:true`；磁盘撤销结果已持久化未回滚；unlink 已使标记不存在但未获持久化确认。随后写入标记模拟“断电后未确认删除重新出现”，下次启动重新撤销并清理（`trigger:"recovery-pending-marker"`、`markerCleared:true`），旧 JWT/旧媒体 401、重新登录 200、家庭数据完整；再下一次健康启动不重复撤销且新会话保持有效。
- **C 清理阶段进程崩溃（三个边界）**：分别在 `revocation-persisted`、`marker-unlinked`、`marker-cleared` 以 `exit(137)` 崩溃；标记状态分别为存在/不存在/不存在，隔离证据保留、无临时残留，磁盘旧会话均已撤销。重启后旧 JWT 401、旧媒体 401 `media-session-revoked`、登录 200、家庭数据 marker 与 note 完整、标记清理（`revocation-persisted` 触发再次撤销并记录 `trigger:"recovery-pending-marker"`；其余两阶段健康启动不重复撤销且不出现 `database_recovered`）；二次重启后旧 JWT/旧媒体仍 401，重启后新会话保持 200。
- **D 标记残留后再次启动**：恢复成功并可靠清理标记后模拟标记重新出现；重启触发重复撤销，原始旧 JWT/旧媒体 401，**恢复后新登录的活动会话也被再次撤销（401）**；重新登录 200、家庭数据 marker/note 完整、`/api/upload/integrity` `integrityFailed=0` 且 `ok>=1`、媒体重新签名下载 200 且 SHA-256 与原图一致、标记清理；后续健康启动不重复撤销且最新会话保持有效；DB 中旧会话保持撤销、存在活动会话。
- **E 正常启动**：健康数据库启动现有会话 `/api/auth/me` 200，`getDatabaseRecoveryState().result === "not-needed"`、`recovered:false`，不输出 `database_recovered`/`recovery_sessions_revoked`/`recovery_marker_cleanup_failed`/`database_recovery_failed`/`database_recovery_refused`，无标记/证据/临时文件，DB 会话 `revoked_at` 保持 `null`。
- **F 既有失败测试继续通过**：`recovery-marker-durability.test.mjs` 11/11（标记写入/文件 fsync/rename/父目录 fsync 失败、持久化顺序、隔离/替换后目录 fsync 失败、E 崩溃、F 连续重启、G 正常启动；I 已更新为清理失败 fail-closed：撤销已落盘不回滚、拒绝启动未监听、标记保留，故障解除后重启再次撤销并清理）；`recovery-session-revocation.test.mjs` 3/3（原有场景 A/B/C）；`database-backup-recovery.test.mjs` 9/9。
- **G 恢复后新会话连续重启**：首次恢复日志 `markerCleared:true`、标记清理后，恢复后登录的新会话在连续 3 次重启中持续 200；旧 JWT/旧媒体持续 401；每次均不出现新的 `recovery_sessions_revoked` 或 `database_recovered`；所有输出不含 sid/JWT/密码/媒体 URL/新令牌。

## 3. 完整回归与 CI 结果

- 服务端：本地 `node --test server/tests/*.test.mjs` **253/253 通过**（较第二十二阶段 247 新增 6 项；退出码 0）。
- 客户端：`node --test client/tests/*.test.mjs` **37/37 通过**；`npm run build` 成功（PWA precache 79），`verify-client-build.mjs` `ok:true, errors:0, precacheCount:79`。
- 浏览器 E2E：`media-cache-revocation-e2e.test.mjs` 6/6、`release-browser-e2e.test.mjs` 6/6、`pwa-offline-e2e.test.mjs` 1/1（合计 **13/13**）。
- 真实进程验收：`scripts/staging-acceptance.mjs` **11/11 PASS**（第 10 步新增断言日志含 `"markerCleared":true`）；`scripts/upgrade-acceptance.mjs` **6/6 PASS**。
- 代码提交：`bd6b0b829276252045aee02e4913b7b89fbb2807`（父 `ba3d71fdbf39b389852fa350430d7a9381312138`，8 个文件：`server/src/models/database.js`、`server/tests/recovery-marker-cleanup-durability.test.mjs`、`server/tests/recovery-marker-durability.test.mjs`、`scripts/staging-acceptance.mjs`、`docs/RELEASE_OPERATIONS_RUNBOOK.md`、`README.md`、`docs/QUICKSTART.md`、`server/.env.example`）。
- 运行手册新增第 16 节（16.1 实现、删除路径、清理失败最终启动行为与下次启动检查；16.2 验收命令与检查清单），同步 12.5、15.1、15.3、README、QUICKSTART、`server/.env.example`。
- 代码提交的 GitHub Actions Run 结果与后续文档复验记录见本报告附表与 PR #2 完成通知。

## 4. 未解决风险与待独立复核

- **未解决风险**：
  1. **清理失败的运维影响**：标记 unlink 或父目录 fsync 失败将拒绝启动（未监听端口），若存储持续拒绝删除/目录 fsync，服务将持续拒绝启动，必须修复存储/权限或迁移本地卷；不会再在标记状态不确定时继续服务。
  2. **unlink 已成功但目录 fsync 失败的窗口**：当前文件系统视图中标记已不存在，本次启动仍拒绝；下次启动若标记未重现则健康启动并依赖已持久化撤销结果；若断电使标记重现则再次撤销（期间可能产生一次全员重登）。这是安全优先的预期行为。
  3. **目录 fsync 依赖存储栈**：网络/共享/FUSE 文件系统不支持或语义不一致时 fail-closed；Windows 仅实测本地 NTFS；虚拟化/固件谎报写缓存仍可能破坏持久性。
  4. **普通写盘仍为 best-effort 目录 fsync**（既有设计，仅恢复相关路径严格）。
  5. **人工离线恢复仍需启动前创建 `.recovery-pending`**；漏建则旧会话不自动撤销。
  6. **沿用边界**：单实例限制与无可靠重复写者检测、登录限流单进程内存、`TRUST_PROXY=true` 误配、未配 `PUBLIC_BASE_URL`/`ALLOWED_HOSTS` 跳过外部 ASR、旧版本回滚不识别会话撤销与标记、`.bak`/离线备份可能保留旧会话需权限保护、真机/iOS/商店/缓存覆盖等既有未覆盖项、Android API 34 PhotoPicker 环境抖动。
- **请技术负责人独立复核**：
  1. `removeRecoveryPendingMarker()` 严格 unlink + 父目录 fsync 协议及全部删除路径（撤销后清理、标记创建目录 fsync 失败清理、隔离失败清理、替换中断清理）是否覆盖完整；
  2. 清理失败时“撤销已落盘不回滚、不记录 `markerCleared:true`、拒绝启动未监听端口、下次启动重新检查”的最终行为是否满足任务要求，以及 unlink 成功/目录 fsync 失败后下次启动两种分支（标记重现/不重现）的安全性说明；
  3. A-G 测试（含清理阶段三处崩溃、标记残留重复撤销数据/媒体完整、正常启动不误触发、恢复后新会话连续重启）与全量回归、CI 结果是否接受；本阶段不自行宣布可发布。

## 附：第二十三阶段首轮 CI 失败与依赖安全门禁处置（2026-12-22）

- 代码提交 `bd6b0b829276252045aee02e4913b7b89fbb2807` 的 Run [`50944883344`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50944883344) 中，Android 部署/构建/API 26/34/36、Docker、api24 可行性均 success，但 `build-and-smoke`、`node-runtime-compat (Node 24/26)` 在 `依赖安全门禁` 步骤失败：`npm audit` 在运行期间新检索到当日发布的 `GHSA-rwwr-mcmf-whxp`（`plist <5.0.1` 二进制 plist 解析不受控递归，high），导致 7 项 high 未登记：`plist`、`@capacitor/cli`、`@capacitor/assets`、`@trapezedev/project`、`native-run`、`simple-plist`、`xcode`。均位于本地/CI Capacitor 同步与资源生成工具链，`server` 生产依赖闭包 108 包仍为 0 critical/0 high、`npm audit --omit=dev --workspace=server` 为 0。
- 处置：不引入新依赖、不修改运行依赖；上游所有相关包最新版仍声明 `plist ^3.x`，而修复版 `plist >=5.0.1` 为 ESM 主版本变更，强行 override 会破坏 CommonJS 工具链。按仓库既有门禁策略在 `docs/security/dependency-dispositions.json` 追加 7 条 `accepted` 记录（`scope` 为 `client-build`/`dev-tool`，含依赖路径、`GHSA-rwwr-mcmf-whxp`、无兼容修复版本说明、验证与剩余风险），记录总数 26（19 fixed + 7 accepted）；同步 `server/tests/dependency-security-gate.test.mjs`、`docs/security/DEPENDENCY_SECURITY.md` 与运行手册依赖门禁段落。
- 本地复验：`node scripts/dependency-security-gate.mjs` 真实审计输出 `npm audit high=7`、`server 生产依赖闭包 packages=108 installScripts=0 critical=0 high=0`、`处置记录 total=26 fixed=19 accepted=7`、`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；服务端全量 **253/253** 通过；客户端/构建/E2E/Staging/升级验收同前次结果（本次仅改依赖处置记录、相关单测与文档，不改运行代码）。
- 后续提交的最终 CI Run 结果见 PR #2 完成通知与交付说明。

# 第二十四阶段：Windows 持久化验证与发布前审计准备（2026-12-22）

分支 `fix/family-switch-data-leak`（PR #2）；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged。未部署生产、未接触真实用户数据或备份、未删除任何备份/证据、未引入新依赖、未降低既有安全测试与依赖安全门禁要求。等待技术负责人独立复核。

## 1. 变更内容

1. **Windows CI 验证任务**（`.github/workflows/ci.yml` 新增 `windows-ntfs-recovery` Job）：
   - `runs-on: windows-latest`、Node 24、`npm ci --no-audit --no-fund`；
   - 在安装依赖前使用 PowerShell `Get-Volume` 显式确认 **runner 临时盘（D:）、系统临时目录（C:）与 Node `os.tmpdir()` 所在卷** 均为 `FileSystemType=NTFS`，否则直接失败；
   - 运行 Windows NTFS 恢复标记专项测试（6 个文件：`recovery-marker-cleanup-durability`、`recovery-marker-durability`、`recovery-marker-edge-cases`、`recovery-session-revocation`、`database-backup-recovery`、`release-restart-recovery`）；
   - 运行 Windows 服务端自动化测试全量回归（`node --test 'server/tests/*.test.mjs'`）；
   - 仅针对测试执行器做 Windows 兼容调整（Node glob 字符串由 Node 测试执行器展开，未改任何应用代码，未降低断言强度）。
2. **恢复异常路径补测**（新增 `server/tests/recovery-marker-edge-cases.test.mjs`，4 个测试）：
   - A：清理时标记文件不存在 → `stage:"missing"`、`markerCleared:false`、`recovery_marker_cleanup_failed`（`result:"refused-startup"`），撤销已落盘不回滚，拒绝启动未监听端口；下次健康启动不重复撤销且旧会话仍 401；
   - B：标记 unlink 失败（EPERM）→ `markerCleanupStage:"unlink"`/`EPERM`，标记保留、拒绝启动；故障解除后重启凭残留标记再次撤销并 `markerCleared:true` 清理，后续健康启动不重复撤销；
   - C：单元级（真实临时目录）覆盖恢复标记创建阶段父目录 fsync 失败且清理失败两种变体（清理 unlink 失败 EPERM / 清理目录 fsync 失败 EIO）→ 中止恢复、不隔离/替换主库、无临时文件，日志如实记录 `markerCleanupStage`/`ErrorCode`，故障解除后重新打开可恢复且保留标记；
   - D：真实进程覆盖标记创建阶段目录 fsync 失败 + 清理目录 fsync 失败 → 拒绝启动、未监听端口、损坏主库与 `.bak` 保持原样、无隔离证据；故障解除后重启完成 `.bak` 恢复、撤销旧会话并 `markerCleared:true`。
   - 既有覆盖确认：unlink 成功 + 目录 fsync 失败（清理测试 B）、清理失败后重启（清理测试 B、持久化测试 I、新增 B）、清理成功后连续重启（清理测试 G、持久化测试 F）、正常启动不误触发（清理测试 E、持久化测试 G）。
3. **CI 安全断言更新**（`server/tests/ci-actions-docker-deps.test.mjs`）：Job 集合更新为 8 个（新增 `windows-ntfs-recovery`），checkout/setup-node 计数 8、npm cache 计数 7；新增对 Windows Job 的断言（`windows-latest`、Node 24、NTFS 校验、5 个恢复测试文件清单、Windows 服务端全量测试）；未放宽既有 Action 版本/固定版本/Java/矩阵/缓存断言。
4. **依赖风险跟踪**（`docs/security/DEPENDENCY_SECURITY.md` 追加 4.1 上游跟踪复核记录）：7 项 `plist` 相关 `accepted` 记录保持不变（不伪造 fixed、不删除记录、不强制 override 不兼容版本、不降低 server 生产依赖门禁）。2026-12-22 经 npm registry 复核：`plist` 最新 `6.0.1`，但 `@capacitor/cli@9.2.0`、`native-run@2.1.0` 仍声明 `plist ^3.1.0`；`@capacitor/assets@4.0.0` 仍声明 `@trapezedev/project ^7.0.10`；`@trapezedev/project@7.1.13` 声明 `plist ^3.0.4`、`xcode ^4.0.0`；`xcode@4.0.0` 声明 `simple-plist ^1.3.1`；`simple-plist@1.3.1` 声明 `plist ^3.0.5`。继续跟踪上游 `plist` 5.x/6.x 兼容进度。
5. **运行手册**（`docs/RELEASE_OPERATIONS_RUNBOOK.md` 新增第 17 节）：Windows NTFS 持久化验证矩阵、异常路径补测映射、依赖跟踪状态与验收命令/检查清单；明确区分 Windows CI 实测、Linux CI 实测与本地人工测试。

## 2. 验证结果（明确区分来源）

### 2.1 GitHub Actions Windows CI 实测（真实 NTFS，非本地冒充）

- 最终 Run [`50951884151`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151)（head `0a39e0576c950af1d7b7ad6dd8b6dca7cbf2e662`）整体 **success**；`windows-ntfs-recovery (Windows NTFS)` **success**：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293032061
- Job 日志（已下载保存 `work/r24-windows-job-success.log`）实测环境：
  - `OS: Microsoft Windows NT 10.0.26100.0`；`Node: v24.24.0`；
  - `Runner temp drive D: FileSystemType=NTFS DriveType=Fixed`；
  - `Test temp dir: C:\Users\runneradmin\AppData\Local\Temp\ (drive C: FileSystemType=NTFS)`；
  - `Node os.tmpdir(): C:\Users\RUNNER~1\AppData\Local\Temp`（NTFS 卷）。
- Windows 恢复专项 6 文件 **34/34 通过**（日志 `ℹ tests 34`，fail 0）；Windows 服务端全量 **257/257 通过**（日志 `ℹ tests 257`，fail 0）。
- 首轮 Windows 尝试 Run [`50950868407`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50950868407)（head `8613560c58932018ba242e2205fbc43223878782`）在环境确认步骤失败：原检查假设 Node 临时目录位于 `RUNNER_TEMP`（D:），实际 GitHub Windows runner 的 `RUNNER_TEMP=D:\a\_temp` 而 `os.tmpdir()` 为 `C:\Users\RUNNER~1\AppData\Local\Temp`；已修正为分别校验 runner 临时卷、系统临时目录卷与 `os.tmpdir()` 所在卷均为 NTFS（提交 `0a39e0576c950af1d7b7ad6dd8b6dca7cbf2e662`），复验 Run `50951884151` 成功。

### 2.2 GitHub Actions Linux CI 实测（最终 Run `50951884151`，全部 success / skipped）

- `build-and-smoke` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293031661 （含依赖安全门禁、服务端 257/257、客户端 37/37、构建校验、浏览器 E2E 13/13、Staging 验收 11/11、升级验收 6/6）
- `node-runtime-compat (Node 24)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293031985 ；`node-runtime-compat (Node 26)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293032001
- `docker-deploy-acceptance` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293032073
- `android-build-acceptance` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293032486
- `android-api24-feasibility` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293032119 ；`android-api24-emulator` skipped（条件未满足）：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293732415
- `android-emulator-acceptance (API 26)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293031953 ；`(API 34)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293032240 ；`(API 36)` success：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50951884151/job/157293032188

### 2.3 本地人工测试（非 CI，仅辅助）

- 本机 Windows 11，`C:` 为 NTFS，Node v22.23.4：恢复专项 6 文件 **34/34 通过**；服务端全量 **257/257 通过**；`node scripts/dependency-security-gate.mjs`：`npm audit` high=7、server 生产闭包 packages=108 critical=0/high=0、处置记录 total=26 fixed=19 accepted=7、`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`。
- 本地测试日志保存于 `work/r24-local-windows-tests.log`（未提交）；**本地结果不替代上述 Windows CI 实测**。

## 3. 提交记录

- `8613560c58932018ba242e2205fbc43223878782`（父 `3eb2427bc07632965224a3d2e92d62e1f96768a0`）：新增 Windows NTFS CI Job、`recovery-marker-edge-cases.test.mjs`、CI 安全断言更新、依赖跟踪复核文档（4 文件）。
- `0a39e0576c950af1d7b7ad6dd8b6dca7cbf2e662`（父 `8613560c…`）：修正 Windows NTFS 环境校验（1 文件）。
- 本报告与 RUNBOOK/验收文档提交 SHA 及最终文档提交触发的 CI 结果见 PR #2 第二十四阶段报告与交付说明。

## 4. 未解决风险与待独立复核

- **未解决风险**：
  1. Windows 仅实测本地 NTFS（GitHub `windows-latest` 与开发机）；ReFS/exFAT/FAT/SMB/CIFS/虚拟化过滤驱动未逐一验证，不支持目录 fsync 时按 fail-closed 拒绝启动。
  2. `plist` 7 项 High 告警仍为 `accepted`（上游全部仍声明 `plist ^3.x`，`plist` 最新 6.0.1 为 ESM/主版本变更）；仅影响本地/CI Capacitor 工具链解析不受信二进制 plist 的场景，server 生产闭包为 0；需持续跟踪上游迁移。
  3. 标记清理失败（unlink/目录 fsync）将拒绝启动且下次启动可能重复撤销全部活动会话，造成一次额外全员重登；存储持续失败时需运维修复存储/权限。
  4. 普通写盘仍为 best-effort 目录 fsync（既有设计）；人工离线恢复仍要求启动前创建 `.recovery-pending`；单实例限制、无可靠重复写者检测、登录限流单进程内存、`TRUST_PROXY=true` 误配、未配 `PUBLIC_BASE_URL`/`ALLOWED_HOSTS` 跳过外部 ASR、旧版本回滚不识别会话撤销/标记、`.bak`/离线备份可能保留旧会话需权限保护、真机/iOS/商店/缓存覆盖等既有边界不变。
- **请技术负责人独立复核**：
  1. Windows CI Job 是否足以证明 Windows 目录句柄 `O_RDWR`/`FlushFileBuffers`、标记 rename/unlink 后目录持久化、持久化失败 fail-closed 与连续重启新会话有效；
  2. 新增 A–D 异常路径测试（尤其标记缺失、unlink 失败、创建阶段清理失败两种变体）断言与 fail-closed 行为是否完整，既有测试是否未降级；
  3. 依赖 7 项 accepted 记录保持与上游 `plist ^3.x` 跟踪说明是否满足“不伪造 fixed/不删除/不 override/不降级门禁”；
  4. 验收结果区分（Windows CI / Linux CI / 本地人工）与最终 CI Run 是否可接受；本阶段不自行宣布可发布。

# 第二十五阶段：媒体备份与恢复的严格持久化（2026-12-22）

分支 `fix/family-switch-data-leak`（PR #2）；基线 `1dd84c76f1aca127ea5532db23a070cd9a19a0ab`；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged；未部署生产、未接触真实用户数据或生产备份、未删除已有文件/归档、未引入新依赖、未调整已接受的依赖安全告警状态（7 项 `plist` accepted 保持原状）。等待技术负责人独立复核。

## 1. 变更文件清单

| 文件 | 变更 |
|---|---|
| `server/src/utils/durableDirectorySync.js`（新增） | 抽取公共严格目录持久化工具：`syncDirectoryStrict()`（POSIX `O_RDONLY\|O_DIRECTORY`，Windows `O_RDWR` + fsync/FlushFileBuffers；open/fsync/close 任一步失败抛出带 `directorySyncFailed`/`directorySyncUnsupported`/`directorySyncStage`/`directorySyncTarget`/`code` 的错误）与 `ensureDirectoryDurableSync()`（递归创建目录并对本次新建目录按“父目录 → 各新建目录”顺序严格 fsync） |
| `server/src/models/database.js` | 删除本地 `syncDirectoryStrict`/错误码集合定义，改为从公共工具导入，恢复标记/隔离/替换/保存的持久化语义保持不变 |
| `server/src/services/mediaIntegrity.js` | 移除 `fsyncDirBestEffort()`；`placeVerifiedCopySync()` 改为严格目录持久化（新建目录链持久化、临时文件写入+fsync+哈希校验、硬链接不覆盖落位、目标目录严格 fsync；失败回滚本次新建目标链接；幂等命中前也严格 fsync 目标目录）；备份/恢复失败结果携带 `directorySyncFailed`/`directorySyncUnsupported`/`directorySyncStage`/`directorySyncTarget`/`errorCode`/`destinationRolledBack`；家庭级摘要逐项透传这些字段 |
| `server/src/services/familyJoin.js` | `joinFamily`/`restoreMembershipArchive`/`backupBeforeLeaving` 支持可选 `fsImpl` 测试注入并在失败摘要中透传目录持久化诊断字段；备份失败仍阻止归档/切换，恢复失败仍不切换 membership |
| `server/tests/media-durability.test.mjs`（新增） | 19 项故障注入与联动测试（见第 3 节） |
| `server/tests/ci-actions-docker-deps.test.mjs` | 断言 Linux 与 Windows CI 显式执行媒体备份/恢复严格持久化专项测试并覆盖新增测试文件 |
| `.github/workflows/ci.yml` | Linux `build-and-smoke` 新增“媒体备份与恢复严格持久化专项测试（第二十五阶段）”步骤；Windows NTFS Job 新增“Windows NTFS 媒体备份与恢复严格持久化专项测试（硬链接 / 目录项持久化 / FlushFileBuffers）”步骤（同一套真实测试文件） |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 更新 4.1/4.2 备份/恢复失败与严格目录持久化行为说明；新增第 18 节（实现顺序、平台边界、故障注入测试、验收命令与清单） |
| `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md` | 追加本阶段报告 |

## 2. 核心实现说明

1. **单一严格持久化机制**：数据库恢复与媒体备份/恢复共用 `utils/durableDirectorySync.js` 的 `syncDirectoryStrict()`，消除 `mediaIntegrity.js` 中吞掉目录 fsync 异常的 `fsyncDirBestEffort()`；未重构数据库恢复流程的调用顺序与日志语义。
2. **新建目录项的持久化顺序**：`ensureDirectoryDurableSync()` 在 `mkdir` 前自下而上收集不存在的目录链，`mkdirSync({recursive:true})` 后按 `fsync(父目录) → fsync(顶层新建目录) → ... → fsync(目标目录)` 执行；随后才允许在该目录创建临时文件，落位后再严格 fsync 目标目录。
3. **严格失败语义**：目录句柄 open/fsync/close 任一步失败（含 EIO/EPERM/EINVAL/ENOTSUP 等）、目录新建失败、硬链接失败均返回 `ok:false`（`status:503` 或 `413/409` 既有分类；备份/恢复 IO 仍为 `reason:"backup-io-error"`，并带 `directorySyncFailed` 等结构化字段）；不存在捕获异常后继续 `ok:true` 的路径。
4. **目录 fsync 失败回滚**：目标文件经硬链接落位后严格 fsync 目标目录失败时，立即 `unlink` 本次刚创建的目标链接（此前已确认目标不存在或冲突，绝不触碰已有文件），记录 `destinationRolledBack`，不返回成功；避免后续重试把未获目录持久化确认的文件误判为 `alreadyPresent` 成功。
5. **已有文件保护**：已有目标备份/恢复目标内容不一致一律 `409 backup-conflict`/`restore-target-conflict` 绝不覆盖；已有且哈希一致时仍需严格 fsync 目标目录后才幂等成功；任何失败均不修改/删除源文件与原始备份（只清理本次临时文件与本次新建目标链接）。
6. **联动阻断**：`joinFamily()` 在归档事务前执行媒体备份，任何目录持久化失败使整体 `media-backup-failed`，不写 `family_join_archives`、不改 membership/`family_data`/`media_files`/源文件；`restoreMembershipArchive()` 恢复媒体失败（哈希不匹配、缺失、目录持久化失败）不切换 membership、不追加归档、不删除备份。

## 3. 故障注入测试真实结果（`server/tests/media-durability.test.mjs`，19/19 通过）

| 用例 | 覆盖要点与断言结果 |
|---|---|
| 1. 备份成功与重启校验 | 新建目录链 `root → backupDir/1 → sha` 严格 fsync 顺序先于临时文件写入；临时文件 write+fsync 后硬链接；落位后目标目录再次严格 fsync；全新 Node 子进程读取备份确认存在且 SHA-256 正确；源文件不变、无临时文件残留 |
| 2. 已有正确备份重复备份 | 幂等 `created:false / alreadyPresent:true` 且不重写（mtime 不变），成功前执行目标目录严格 fsync；注入目录 fsync EIO 时返回 `ok:false`、`directorySyncFailed:true`、不进成功分支 |
| 3. 已有错误备份拒绝覆盖 | `409 backup-conflict`，已有错误备份字节不变、源文件不变、无临时残留 |
| 4. 临时文件写入失败 | 抛出模拟 EIO → `ok:false`、`backup-io-error`、无硬链接、无目标文件、临时文件已清理、源文件不变 |
| 5. 临时文件 fsync 失败 | 注入临时文件 fsync EIO → `ok:false`、无硬链接/目标、临时文件清理、源文件不变 |
| 6. 硬链接落位失败 | 分别注入 EIO/EPERM/ENOTSUP → 均 `ok:false/503/backup-io-error` 且 `errorCode` 准确，无目标、无临时残留、源文件不变 |
| 7. 目标目录 fsync 失败 | 分别注入 EIO/ENOTSUP/EINVAL → 硬链接后目录 fsync 失败，返回 `ok:false/503`、`directorySyncFailed:true`、`directorySyncUnsupported` 与错误码准确、`destinationRolledBack:true`、目标链接已回滚不存在、无临时残留、源文件不变 |
| 8. 新建目录父目录 fsync 失败 | 注入顶层新建目录父目录 fsync EIO → 立即中止，未创建临时文件、无目标文件、源文件不变 |
| 9. 目录打开/关闭失败 | 注入目录 open EACCES（`directorySyncStage:"open"`、`directorySyncUnsupported:true`）与目录 close EIO（`directorySyncStage:"close"`）→ 均 `ok:false`、无目标、源文件不变 |
| 10. 家庭级备份失败摘要 | 目录 fsync EIO → `backupFamilyMediaSync` `ok:false/503/media-backup-failed`，`summary.failed=1/backedUp=0`，失败项 `verified:false`、`directorySyncFailed:true` |
| 11. 恢复备份缺失/哈希不匹配 | 缺失 `404 backup-missing` 且不创建恢复目录/目标；篡改备份 `409 backup-hash-mismatch` 不写目标、不删除/改写备份 |
| 12. 恢复临时文件 fsync 失败 | 注入 EIO → `ok:false/503/backup-io-error`、无硬链接/目标、临时文件清理、备份内容不变 |
| 13. 恢复目标目录 fsync 失败 | 注入 EIO/ENOTSUP → `ok:false/503`、`directorySyncFailed:true`、`directorySyncUnsupported` 准确、`destinationRolledBack:true`、目标已回滚不存在、备份存在且内容不变 |
| 14. 恢复目录创建持久化失败 | 新建 `restored/uploads` 时父目录 fsync EIO → 中止、未创建临时文件、无目标、备份不变 |
| 15. 恢复目录关闭失败 | 注入目录 close EIO → `directorySyncStage:"close"`、`ok:false`、无目标、备份不变 |
| 16. 恢复已有目标一致/不一致 | 一致时 `alreadyPresent:true` 不重写且执行目标目录严格 fsync；一致但目录 fsync 失败返回 `ok:false` 且已存目标不变；不一致 `409 restore-target-conflict` 不覆盖目标、备份不变 |
| 17. 加入新家庭前备份目录 fsync 失败 | `joinFamily` `ok:false/503/media-backup-failed`，失败项含 `directorySyncFailed:true`；membership 保持原家庭、归档 0 条、`family_data` 与 `media_files` 逐行快照不变、源媒体不变、无目标备份残留 |
| 18. 备份成功后才进入切换事务 | 正常加入成功，归档记录 `mediaBackup.ok:true`、`backedUp=1`，备份文件存在且 SHA-256 正确，源文件原位不变 |
| 19. 归档恢复媒体失败阻断 | ① 备份哈希不匹配：`media-restore-failed/409`，membership 留在当前家庭、归档数不增、`family_data`/`media_files` 不变、备份保留且字节未被改写；② 恢复目标目录 fsync 失败：`media-restore-failed`，失败项 `directorySyncFailed:true`，membership 不切换、归档数不增、目标已回滚、备份字节不变 |

## 4. CI 实测结果（区分来源）

### 4.1 GitHub Actions Windows NTFS CI 实测（真实 NTFS）

- Run [`50955848993`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50955848993)（head `620550e66ecd1578f00239ab7b61dbce93be83e3`）整体 **success**。
- Job `windows-ntfs-recovery (Windows NTFS)` **success**：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50955848993/job/157306230729 （日志保存于 `work/r25-windows-job.txt`，由 Actions Job 日志下载解压得到）。
- 环境实测：`OS: Microsoft Windows NT 10.0.26100.0`、`Node: v24.24.0`、`Runner temp drive D: FileSystemType=NTFS DriveType=Fixed`、`Test temp dir: C:/Users/runneradmin/AppData/Local/Temp/ (drive C: FileSystemType=NTFS)`、`Node os.tmpdir(): C:/Users/RUNNER~1/AppData/Local/Temp`（NTFS 卷）。
- 媒体备份/恢复严格持久化专项（`media-durability` + `media-backup` + `media-archive` + `media-switch-compat`）在真实 NTFS 上 **34/34 通过**（日志 `ℹ tests 34 / pass 34 / fail 0`）；恢复标记专项 **34/34 通过**；Windows 服务端全量 **276/276 通过**（日志 `ℹ tests 276 / pass 276 / fail 0`）。

### 4.2 GitHub Actions Linux CI 实测

同一 Run [`50955848993`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50955848993)：

- `build-and-smoke` **success**：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50955848993/job/157306231402 （日志 `work/r25-build-job.txt`）
  - 依赖安全门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`（未调整 7 项 accepted 记录）；
  - 服务端全量 `276/276` 通过；客户端 `37/37` 通过；
  - 显式媒体备份/恢复严格持久化专项 `34/34` 通过（其中 `media-durability` 19/19）；
  - 构建与校验 `CLIENT_BUILD_RESULT={"ok":true,"errors":0,"precacheCount":79}`；
  - 浏览器 E2E 13/13（`release-browser-e2e` 6、`pwa-offline-e2e` 1、`media-cache-revocation-e2e` 6）、Staging 验收 11/11、升级验收 6/6。
- `node-runtime-compat (Node 24)` success（Job `157306231181`）、`node-runtime-compat (Node 26)` success（Job `157306231140`）；`docker-deploy-acceptance` success（`157306231382`）；`android-build-acceptance` success（`157306231340`）；`android-emulator-acceptance (API 26/34/36)` 均 success（`157306231161`/`157306231291`/`157306231350`）；`android-api24-feasibility` success（`157306231213`）；`android-api24-emulator` skipped（`157306691615`，既有条件）。

### 4.3 本地人工测试（非 CI，仅开发期辅助）

- 本机 Windows 11（C: 为 NTFS，Node v22.23.4）：`media-durability.test.mjs` **19/19 通过**；服务端全量 `server/tests/*.test.mjs` **276/276 通过**（日志 `work/r25-server-tests.log`）。本地人工结果不替代上述 CI 实测。

### 4.4 跨平台边界

- Windows CI 使用真实 NTFS 运行同一套测试（目录 `O_RDWR` + `FlushFileBuffers`、硬链接、新建目录项与目标目录项持久化），未用模拟文件系统替代。
- 未逐一实测 ReFS/exFAT/FAT/SMB/CIFS/虚拟化过滤驱动；不支持目录 fsync 或硬链接的文件系统按 fail-closed 明确失败（`directorySyncUnsupported`/`backup-io-error`），不降级为非原子复制或 best-effort 成功。

## 5. 尚未解决的风险与后续

1. **文件系统覆盖边界**：NTFS 与 Linux CI 文件系统已实测；ReFS/exFAT/FAT/SMB/CIFS/部分虚拟化过滤驱动未实测，若拒绝目录 fsync 或硬链接将 fail-closed 导致备份/恢复失败（需迁移到受支持本地文件系统）。
2. **失败残留**：目录创建/父目录 fsync 失败时可能留下本次创建的空目录（不视为成功，不触碰已有文件）；目标目录 fsync 失败后若回滚 unlink 自身失败则 `destinationRolledBack:false`，仍返回失败，后续重试须重新通过严格目录 fsync 才会被认作已存在。
3. **临时文件清理**：失败路径中清理本次临时文件/回滚链接采用 best-effort（清理失败不掩盖原始错误），可能残留 `.tmp-*` 或未确认链接，但不产生成功报告；无人值守环境应监控磁盘错误。
4. **依赖告警**：7 项 `plist` High 仍为 `accepted`（未伪造 fixed/未删除/未 override/未降级门禁），继续跟踪上游 `plist ^3.x` 迁移。
5. **既有边界不变**：普通写盘仍沿用既有 best-effort 目录 fsync；单实例部署限制、人工离线恢复标记、登录限流单进程内存、旧版本回滚不识别会话撤销等第二十四阶段已披露边界保持不变。

请技术负责人独立复核：严格目录持久化实现与公共工具抽取是否保持数据库恢复语义不变；19 项故障注入与联动测试断言是否充分；Windows NTFS CI 与 Linux CI 结果是否可接受；等待复核意见，不自行宣布 PR 获批。

# 第二十六阶段：媒体文件句柄与异常清理完整性（2026-12-22）

分支 `fix/family-switch-data-leak`（PR #2）；基线 `7dda21609289d36728da72a8d1bf0d032bfc82f9`；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged；未部署生产、未接触真实用户数据或生产备份、未删除任何文件或归档、未引入依赖、未调整已接受的 7 项 `plist` accepted 依赖安全告警状态。等待技术负责人独立复核，不自行合并。

## 1. 修改文件清单

| 文件 | 变更 |
|---|---|
| `server/src/services/mediaIntegrity.js` | 新增 `createFileCloseError()`、`attachSecondaryError()`、`closeFileHandles()`、`cleanupTempFileSync()`、`tempCleanupFields()`、`rollbackDestinationLink()`、`errorDiagnosticFields()`；重写 `sha256FileSync()`、`copyToTempFileSync()` 的句柄关闭协议；移除 `safeUnlinkSync()` 并重写 `placeVerifiedCopySync()` 的临时清理/落位/回滚结果；备份与恢复入口在读取、幂等分支前校验来源/目标目录链；失败结果透传 `fileClose*`、`tempCleanup*`、`destinationRollback*` 等诊断字段 |
| `server/src/utils/durableDirectorySync.js` | 新增逐级 `lstatSync` 组件校验：拒绝符号链接/junction（`ESYMLINK`、`directorySymlinkRejected:true`、`directorySymlinkPath`）与非目录（`ENOTDIR`、`directoryNotDirectory:true`）；新增 `assertDirectoryPathRealSync()`；`ensureDirectoryDurableSync()` 创建前后双重校验并保留严格 fsync 顺序；新增诊断字段 `directoryInspectFailed`/`directoryNotReal`/`directoryMissing` |
| `server/src/services/familyJoin.js` | 新增 `summarizeMediaDiagnostics()` 并在 `summarizeMediaBackup()`/`summarizeMediaRestore()` 透传句柄关闭、临时清理、回滚与符号链接拒绝诊断布尔/错误码（不内联绝对路径） |
| `server/tests/media-handle-cleanup-safety.test.mjs`（新增） | 11 项故障注入与联动测试（见第 3 节） |
| `server/tests/ci-actions-docker-deps.test.mjs` | 工作流断言同步包含新测试文件与更新后的 Linux/Windows 媒体专项步骤名称 |
| `.github/workflows/ci.yml` | Linux `build-and-smoke` 与 Windows `windows-ntfs-recovery` 显式媒体专项命令追加 `server/tests/media-handle-cleanup-safety.test.mjs`，步骤名标明第二十六阶段句柄/符号链接安全 |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 更新 4.1/4.2 运维行为说明；新增第 19 节（句柄关闭、清理与回滚真实结果、符号链接拒绝策略、11 项测试映射、失败残留文件及处理表、验收命令与清单） |
| `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md` | 追加本阶段报告 |

## 2. 每个异常路径的修复说明

1. **临时文件 `closeSync()` 失败**：`copyToTempFileSync()` 在写入与 `fsyncSync` 成功后，通过 `closeFileHandles()` 关闭临时文件与源文件句柄；任一句柄 close 失败都抛出带 `fileCloseFailed:true`、`fileCloseErrorCode`、`fileCloseTarget`、`fileCloseContext` 的错误。`placeVerifiedCopySync()` 将其转换为 `ok:false`、`status:503`、`reason:"backup-io-error"` 并清理已创建的临时文件，绝不报告 `ok:true`。
2. **源文件读取 close 失败**：`sha256FileSync()` 先读取/计算摘要，再显式关闭句柄；close 失败时抛出 close 诊断错误（不返回摘要），备份返回 `503 source-unreadable` 且不创建目标/临时残留；`inspectExistingRegularFileSync()` 捕获为 `unreadable:true`，阻止将已有目标误判为一致幂等成功。
3. **SHA-256 读取 close 失败**：备份源文件、恢复备份文件（`503 backup-unreadable`）、临时文件哈希校验与已有目标校验（`unreadable`/冲突 409）均传播 close 失败；不忽略、不报告成功、不删除/改写原始备份与源文件。
4. **原始业务异常不被覆盖**：读取失败或临时文件 fsync 失败时仍尝试关闭全部句柄；若 close 也失败，保留原始错误消息与 `errorCode`，close 诊断通过 `fileCloseFailed`、`fileCloseError`、`fileCloseErrorCode` 与 `secondaryErrors` 追加，不替换主动作异常。
5. **多句柄关闭互不阻塞**：`closeFileHandles()` 对临时文件与源文件逐个独立 try/catch；临时文件 close 失败后仍关闭源文件，源文件 close 失败后仍关闭临时文件并清理；两个句柄同时 close 失败时两个都被尝试，首个 close 错误附带第二个到 `secondaryErrors`；测试断言包装 fs 的 `fds.size === 0` 确认无句柄遗漏关闭尝试。
6. **临时文件 `unlink` 失败**：移除忽略异常的 `safeUnlinkSync()`，改为 `cleanupTempFileSync()`；仅 unlink 成功才 `tempCleaned:true`，失败返回 `tempCleaned:false`、`tempCleanupFailed:true`、`tempCleanupError`、`tempCleanupErrorCode`（ENOENT 另带 `tempAlreadyAbsent:true`）。失败路径清理失败时保留原始失败 `reason`/`error`/`errorCode` 作为主动作，清理失败仅附加诊断，不触碰正式目标与源文件/原始备份。
7. **落位后临时文件清理失败**：硬链接落位成功且目录严格 fsync 成功后，若临时文件 unlink 失败，返回 `ok:false`/`503`（备份与恢复对称），字段 `tempCleaned:false`、`tempCleanupFailed:true`、`placed:true`、`destinationPersisted:true`；不删除刚生成的正式目标文件，残留 `.tmp-*` 如实存在。
8. **目标链接回滚 unlink 失败**：目录 fsync 失败后仅回滚本次刚创建的 `dest` 链接；回滚 unlink 失败记录 `destinationRolledBack:false`、`destinationRollbackFailed:true`、`destinationRollbackError`、`destinationRollbackErrorCode`，保留目录 fsync 失败字段与真实 `tempCleaned` 结果，仍为 `ok:false`，不伪称回滚成功，也不删除任何先前已存在的目标文件。
9. **目录符号链接拒绝（备份）**：备份入口在读取源前校验 `path.dirname(sourcePath)` 与 `path.dirname(destPath)`；`ensureDirectoryDurableSync()` 在 mkdir 前后逐级 `lstatSync` 校验并拒绝符号链接/junction/非目录；拒绝时返回 `503 backup-io-error`、`directorySymlinkRejected:true`、`directorySymlinkPath`、`errorCode:"ESYMLINK"`，不写外部目录/临时文件，外部既有文件不被修改，且不会因为外部已有内容一致文件而误报幂等成功。
10. **目录符号链接拒绝（恢复）**：恢复入口在“目标已存在一致则幂等成功”之前校验恢复目标目录链与备份来源目录链，拒绝符号链接/junction/非目录；返回 `503 backup-io-error`、`directorySymlinkRejected:true`，不写外部目标目录、不创建恢复目录、不改写/删除外部备份，不误报幂等成功。
11. **正常有效路径**：Linux 与 Windows NTFS 真实目录（无符号链接/junction）逐级校验通过，目录 fsync 顺序（父→各新建目录、落位后目标目录）与原有备份/恢复语义保持不变，正常路径 `tempCleaned:true`。
12. **家庭切换/归档恢复联动**：`joinFamily()` 备份阶段遇符号链接目录/句柄/清理失败返回 `media-backup-failed`，不写归档、不改 membership/family_data/media_files/源文件；`restoreMembershipArchive()` 媒体恢复阶段遇符号链接目录/句柄/清理失败返回 `media-restore-failed`，不切换 membership、不新增归档、数据不变、原始备份保留且不被改写；`summarizeMediaBackup`/`summarizeMediaRestore` 透传新增诊断字段。

## 3. 新增测试实际结果（`server/tests/media-handle-cleanup-safety.test.mjs`，11/11 通过）

1. `P1 临时文件 fsync 成功但 close 失败（备份/恢复）`：备份与恢复两侧均 `ok:false/503/backup-io-error`，`fileCloseFailed:true`、`fileCloseErrorCode:"EIO"`、`tempCleaned:true`，无目标/临时残留，源文件与原始备份字节不变；临时 close 失败后仍关闭源/备份句柄，包装 fs 句柄全部关闭。
2. `P1 源文件读取/SHA-256 读取 close 失败`：直接 `sha256FileSync` 抛错带 `fileCloseFailed/ErrorCode/Target`；备份 `503 source-unreadable`、恢复 `503 backup-unreadable`，无目标/临时残留，源文件与备份不变；读取错误（EIO）与 close 错误（EBADF）并存时保留读取错误并 `secondaryErrors` 记录 close；临时文件 fsync 失败（EIO）与 close 失败（EBADF）并存时保留 fsync 错误并附加 close 诊断且临时文件清理成功。
3. `P1 多文件句柄关闭`：copy 阶段 source close 失败仍关闭临时文件并清理；temp 与 source 同时 close 失败时两个句柄均被尝试（事件日志验证、`secondaryErrors` 记录第二错误），临时文件清理成功，`fds.size === 0`。
4. `P2 失败路径临时文件 unlink 失败`：保留原始写入失败 `error`/`errorCode:"EIO"`，`tempCleaned:false`、`tempCleanupFailed:true`、`tempCleanupErrorCode:"EACCES"`，无正式目标，残留临时文件 1 个，源文件不变。
5. `P2 落位后临时文件 unlink 失败（备份/恢复）`：两侧均 `ok:false/503`、`tempCleaned:false`、`tempCleanupFailed:true`、`placed:true`、`destinationPersisted:true`，不删除已落位正式目标（SHA-256 正确），原始备份与源文件不变，残留临时文件 1 个。
6. `P2 目标链接回滚 unlink 失败（备份/恢复）`：两侧均 `ok:false/503`、`directorySyncFailed:true`、`destinationRolledBack:false`、`destinationRollbackFailed:true`、`destinationRollbackErrorCode:"EACCES"`，目标链接仍存在且内容正确，源文件/原始备份不变，无临时残留。
7. `P2 符号链接拒绝备份`：备份根目录符号链接、家庭子目录符号链接（外部已有内容一致备份，拒绝而非幂等成功）、上传来源目录符号链接三种场景均 `503 backup-io-error` + `directorySymlinkRejected:true` + `directorySymlinkPath` + `ESYMLINK`；外部目录无写入/无临时文件、外部既有文件 mtime 与内容不变、源文件不变。
8. `P2 符号链接拒绝恢复`：恢复目标根目录符号链接（目标缺失）、恢复目标根目录符号链接且外部已有内容一致目标（拒绝而非幂等成功）、备份家庭子目录符号链接（外部有正确备份）均 `503 backup-io-error` + `directorySymlinkRejected:true`；外部目标目录无写入、恢复目录未创建、外部备份内容不变。
9. `P2 正常目录路径备份与恢复`：真实目录下备份/恢复均 `ok:true/200`、`tempCleaned:true`，备份/恢复后 SHA-256 正确，临时文件句柄关闭、落位后严格 fsync 目标目录，无临时残留，源文件/原始备份不变。
10. `P1-4 家庭切换前备份目录符号链接`：`joinFamily()` `ok:false/503/media-backup-failed`，失败项 `directorySymlinkRejected:true`，summary failed=1/backedUp=0；membership 保持原家庭、归档 0 条、`family_data`/`media_files` 不改、源文件不变、外部目录无写入。
11. `P1-4 归档恢复时目标目录符号链接`：`restoreMembershipArchive()` `ok:false/503/media-restore-failed`，`mediaRestore.items[0].directorySymlinkRejected:true`；membership 保持当前家庭、归档数不增、`family_data`/`media_files` 不改、源文件未恢复、原始备份保留且字节不变、外部目录无写入。

既有回归（本地人工，非 CI）：`media-durability.test.mjs` 19/19、`media-backup`/`media-archive`/`media-switch-compat`/`media-integrity` 合计 45/45；服务端全量 `server/tests/*.test.mjs` **287/287 通过**（日志 `work/r26-server-tests.log`）；依赖门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`（7 项 `plist` accepted 未调整）。本地人工结果不替代 CI 实测。

## 4. CI 实测结果（区分 Linux CI 与 Windows NTFS CI）

### 4.1 代码提交 CI（`ec3903f5fd6346e87cde84dee24f43c7e7d01e66`）

Run [`50959913668`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50959913668)：

- **Linux CI `build-and-smoke` success**：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50959913668/job/157319538403 （日志 `work/r26-build-job.txt`）
  - 依赖安全门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；
  - 服务端全量 **287/287 通过**（`ℹ tests 287 / pass 287 / fail 0`）；
  - 客户端 **37/37 通过**；
  - 显式媒体专项（含 `media-handle-cleanup-safety.test.mjs` 11/11 与 `media-durability.test.mjs` 19/19）**45/45 通过**（`ℹ tests 45 / pass 45 / fail 0`）；
  - 客户端构建校验 `CLIENT_BUILD_RESULT={"ok":true,"errors":0,"precacheCount":79}`；
  - 浏览器 E2E 13/13（`release-browser-e2e` 6/6、`pwa-offline-e2e` 1/1、`media-cache-revocation-e2e` 6/6）；Staging 验收 11/11 步骤通过（`STAGING_ACCEPTANCE_RESULT.ok=true`）；升级/重启等相关测试通过。
- **Windows NTFS CI（`windows-ntfs-recovery`）success**：https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50959913668/job/157319538603 （日志 `work/r26-windows-job.txt`，真实 NTFS 非模拟文件系统）
  - 环境实测：`OS: Microsoft Windows NT 10.0.26100.0`、`Node: v24.24.0`、`Runner temp drive D: FileSystemType=NTFS DriveType=Fixed`、`Test temp dir: C:/Users/runneradmin/AppData/Local/Temp/ (drive C: FileSystemType=NTFS)`、`Node os.tmpdir(): C:/Users/RUNNER~1/AppData/Local/Temp`（NTFS 卷）；
  - 恢复标记专项 **34/34 通过**；
  - 显式媒体专项（含新增 `media-handle-cleanup-safety.test.mjs` 11/11）**45/45 通过**（真实 NTFS 上运行硬链接/目录句柄 `O_RDWR` + `FlushFileBuffers`/目录项持久化/句柄关闭/符号链接 junction 拒绝测试）；
  - Windows 服务端全量 **287/287 通过**；
- **同 Run 其它 Job**：`node-runtime-compat (Node 24/26)` success；`docker-deploy-acceptance` success；`android-build-acceptance` success；`android-api24-feasibility` success；`android-api24-emulator` skipped（既有条件）；`android-emulator-acceptance (API 26)` success；`android-emulator-acceptance (API 36)` success；`android-emulator-acceptance (API 34)` **failure**：日志显示系统 PhotoPicker 显示 “This app can only access the photos you select / No photos or videos”，未找到预置测试图片 `fv-chooser-e2e.png`，导致 `media-upload-image` 及后续项前置失败（`ACCEPTANCE_GATE_RESULT.ok=false`、`restoreOk:true`）。此为第二十四/二十五阶段已记录的同一 API 34 模拟器环境 PhotoPicker 抖动，本阶段未修改 Android 代码；仅该 Job 失败，其余 9 个实际执行 Job 全部 success。最终文档提交触发的 CI 结果见 PR #2 第二十六阶段完成通知。

## 5. 失败清理后可能残留的文件与处理、尚未解决的风险

- **残留文件与处理**（亦见 RUNBOOK 第 19.5 节）：
  1. 失败路径临时文件 unlink 失败：目标目录残留 `.目标名.tmp-<token>`（可能半写入），接口 `ok:false`、无正式目标，原备份/源文件不变；排查权限/磁盘/锁定后人工删除该 `.tmp-*`，重试使用新随机 token 不覆盖正式文件。
  2. 落位后临时文件 unlink 失败：正式目标已落位且目录 fsync 成功（内容校验通过），同时残留 `.tmp-*`；接口 `ok:false/503`、`placed:true`、`destinationPersisted:true`，不删除正式目标；修复清理原因后人工删除 `.tmp-*`，重试通过已有目标一致校验并严格 fsync 后幂等成功。
  3. 目录 fsync 失败且回滚 unlink 失败：本次目标链接残留且未获目录持久化确认；接口 `ok:false/503`、`destinationRolledBack:false`、`destinationRollbackFailed:true`、`destinationRollbackErrorCode`；重试要求严格 fsync 目标目录后才会幂等成功，或确认后人工删除该本次链接（不影响既有原始备份）。
  4. 目录创建/父目录 fsync 失败可能留下本次创建的空目录；符号链接拒绝场景无本次写入残留；均由接口失败明确记录，不产生虚假成功。
- **尚未解决风险**：
  1. Windows 仅实测 NTFS（GitHub `windows-latest` 与本地），ReFS/exFAT/FAT/SMB/CIFS/虚拟化过滤驱动未逐一验证；不支持目录 fsync、硬链接或含符号链接/junction 路径时按 fail-closed 明确失败。
  2. 符号链接拒绝策略逐级校验整条绝对路径（含系统临时目录祖先）；若部署环境将合法存储路径放在符号链接下会被拒绝，需要改为真实本地目录（这是有意的安全边界）。
  3. 失败清理残留需运维监控磁盘/权限并人工清理（见上）；权限/存储持续故障时备份/恢复/家庭切换会持续 fail-closed，不产生虚假成功。
  4. 7 项 `plist` High 仍为 `accepted`（上游仍声明 `plist ^3.x`，未伪造 fixed/未删除/未 override/未降级门禁），继续跟踪上游迁移。
  5. 既有边界不变：普通写盘 best-effort 目录 fsync、单实例部署限制、无可靠重复写者检测、人工离线恢复标记、登录限流单进程内存、旧版本回滚不识别会话撤销等第二十四/二十五阶段披露边界保持原状。
  6. API 34 模拟器 PhotoPicker 环境抖动仍存在（非本阶段引入；本阶段 CI 中仅该 Job 失败，Linux 与 Windows NTFS 及另两个 Android API Job 均 success）。

请技术负责人独立复核：文件句柄关闭/多句柄清理与原始异常保留语义；临时文件清理失败与目标回滚失败的真实结果（含落位后清理失败不报告成功且保留正式目标）；逐级目录校验拒绝符号链接/junction 是否满足备份/恢复/家庭切换/归档恢复安全边界且不破坏正常 Windows NTFS 与 Linux 路径；11 项新增测试与 Linux/Windows NTFS CI 结果是否可接受。不自行宣布 PR 获批。

# 第二十七阶段：Android API 34 验收修复与目录安全边界复核（2026-12-22）

分支 `fix/family-switch-data-leak`（PR #2）；本阶段基线 `d51e48fe12a20c51ca48750152112810850853ad`；代码 HEAD `3a13ea8a906cb92d109bd0fa44ada9a988169b4b`；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged；未部署生产、未接触真实用户数据或生产备份、未调整 7 项 `plist` accepted 告警、未降低任何必需验收项。等待技术负责人独立复核，不自行合并。

## 1. API 34 失败根因与证据

有两个独立根因，先后出现在不同的 CI Run 中，二者均已修复并实测：

### 1.1 PhotoPicker 打开早于 MediaStore 索引提交（首轮 Run 50960952547）

- AOSP 14 的 `PickerDataLayer.fetchMediaInternal()` 在打开选择器时调用 `PickerSyncController.syncAllMedia()` 一次，随后 `queryMediaForUi()` 读取 Picker 自己的数据库；后台 MediaProvider 扫描完成后虽通过 `MEDIA_INCREMENTAL` 推送记录到 Picker DB，UI 不会自动刷新。直接证据：`work/r27-art34/failure-logcat.txt` 行 16214–16245 显示打开时 `RESULT=SyncRequestParams{type=MEDIA_FULL, gen=0, ...}`、`Executing SyncReset ... result count: 0`；行 18280–18294 显示约 8 秒后 `MEDIA_INCREMENTAL ... latest generation=17`，Picker DB 才收到 2 条记录。失败截图 `work/r27-art34/failure-screen.png` 显示系统 PhotoPicker 的 “This app can only access the photos you select / No photos or videos”；`work/r27-art34/failure-focus.txt` 确认焦点在 `PhotoPickerGetContentActivity`。
- 当时外部 MediaStore 已能查到 `fv-chooser-e2e.png`，但夹具写入后 `generation_modified` 尚未推进到 Picker 全量同步可见的值；MediaProvider 的 `ExternalDbFacade.createMediaQueryBuilder()` 在 `queryMedia(generation)` 中追加 `generation_modified > ?`，`queryMediaForUi()` 还要求 `is_pending=0`、`is_trashed=0`、`media_type IN (1,3)` 且卷为 `external_primary`。API 36 之所以当时通过，是因为后台扫描在打开选择器之前已完成，首次同步即读到 2 行。
- 旧脚本调用 `content call --uri content://media --method scan_volume --arg volume_name=external` 的参数格式错误：`SCAN_VOLUME_CALL` 把 `--arg` 直接当卷名，应使用 `--arg external_primary`。

### 1.2 API 34 google_apis 模拟器 GMS 自重启连带回收应用进程（第二轮 Run 50965493758）

- 索引确认已就绪（`work/r27d-art34/failure-mediastore.txt`：`ready:true`、Download 与 DCIM 两行 `is_pending=0/is_trashed=0/volume_name=external_primary/generation_modified=8,10/_size=70`），但 `work/r27d-art34/failure-logcat.txt` 行 36403 显示 `ActivityManager: Killing 3058:com.familyvault.app/u0a192 (adj 0): depends on provider com.google.android.gms/.fonts.provider.FontsProvider in dying proc com.google.android.gms.persistent`。无应用自身 `FATAL EXCEPTION`，失败截图 `work/r27d-art34/failure-screen.png` 显示应用已回到系统联系人界面，后续 15 项检查全部前置失败。该失败与业务逻辑无关，属于模拟器 GMS 模块配置更新自重启时的系统回收。

## 2. 修改文件与具体修复

| 文件 | 变更 |
|---|---|
| `scripts/android-emulator-acceptance.mjs` | ① `pushChooserFixture()` 改为 async：`adb push` 到 Download 与 DCIM 后对两路径同步调用 `content call --uri content://media --method scan_file --arg <path>`，再 `scan_volume --arg external_primary`；② 新增 `parseContentQueryRows()`、`evaluateMediaIndexRows()`、`mediaQueryProjectionForApi()`、`isChooserEmptyState()` 与 `waitForMediaFixtureIndexed()`，轮询确认 `is_pending=0`、`is_trashed=0`、`generation_modified>0`、`volume_name=external_primary`、`_size` 与 MIME/路径正确，且连续两次行签名一致（`stableCount>=2`）才判定可打开选择器；③ 首次未就绪时回退 `MEDIA_SCANNER_SCAN_FILE` 广播 + `content insert`，仍失败则 fail-closed 并保存 MediaStore 查询证据；④ `selectChooserFile()` 识别 “No photos or videos” 空列表，等待 6500ms 后关闭并重新打开真实选择器，最多 3 次；⑤ `media-upload-image` 仅在系统回收且无应用 FATAL 时启用既有 `retryOnSystemKill`，`onRetry` 关闭残留选择器、`launchFresh()` 重启应用后完整重跑本项（重新真实选择、校验原生回调、上传并展示），应用崩溃或业务断言失败仍直接失败；⑥ 失败时保存 `failure-mediastore.json`/`.txt`，`result.json` 增加 `mediaStoreEvidence` 与 `systemKillRetries` |
| `server/tests/android-emulator-acceptance.test.mjs` | 新增投影/索引行解析、空列表识别与重试策略断言；追加 `media-upload-image` 系统回收重试接线与 fail-closed 断言；共 15/15 通过 |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 新增第 20 节（API 34 根因、索引确认与重试策略、目录竞争窗口与部署权限、验收命令） |
| `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md` | 追加本阶段报告 |

两次中间修正提交：`65d6f68fffd9e2d05ae4be764776069221b1dc68`（引入扫描、索引确认与空列表重开）；`21ce3aa8612eec5de0ff4be3920acb7e408f6f74`（修正 `content://media/external/images/media` 查询投影：该集合无 `media_type` 列，移除该列并仅在字段存在时校验；API 29 投影不含 `is_trashed`）；最终代码提交 `3a13ea8a906cb92d109bd0fa44ada9a988169b4b`（系统回收场景的真实重跑与证据）。`REQUIRED_CHECK_IDS` 保持 21 项、`OPTIONAL_CHECK_IDS.length===0`，未跳过 API 34、未把失败项改 optional、未伪造选择器回调。

## 3. API 34 真实选择、上传、下载验收结果

最终 CI Run [`50966992237`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50966992237) 的 `android-emulator-acceptance (API 34)` Job [`157342923753`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50966992237/job/157342923753) success，产物 `r27e-android-emulator-api34.zip`：

- `result.json`：`ok:true`、`gate.ok:true`、`requiredCount:21`、`failedRequired:[]`、`missingRequired:[]`、`optionalWhitelist:[]`、`restoreOk:true`；21 项（含 `media-upload-image`、`file-chooser`、`media-download-image`、`family-switch`、`no-app-crash`）全部 `pass`。
- `mediaStoreEvidence.mediaStore`：`ready:true`、`reason:"indexed"`、`stableCount:2`；两行 `_id=1000000016`（Download）与 `1000000017`（DCIM），`mime_type=image/png`、`is_pending=0`、`is_trashed=0`、`volume_name=external_primary`、`generation_modified=8/10`、`_size=70`、`width=1/height=1`。选择器打开时 logcat 显示 `Latest ID/Gen=...external_primary/10`、`Cached .../10`、`RESULT=SyncRequestParams{type=NONE}`，即首次同步已能看到索引，不再出现空列表。
- `file-chooser`：焦点为 `com.google.android.providers.media.module/...PhotoPickerGetContentActivity`，真实选中 `Photo taken on Dec 22, 2026, 3:55:26 AM`，WebChromeClient 回调 `1000000017.png / 70 / image/png`，随后应用内上传并展示；截图 `02a-system-chooser-selected-1.png` 显示成员详情卡片中的已上传图片。
- `media-upload-image`：toasts `["添加成功","正在上传…","已上传"]`，`photoCount=1`。原生 FileReader 直读返回 `error:FileReader`（回调 URI 在 WebView 中不可直接读取，属既有处理方式），因此改由应用原生上传后的签名 URL 下载做内容校验：`media-download-image` 返回 `status=200 bytes=70 hex=89504e47... sha256=c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77 contentType=image/png`，与夹具 `PNG_SHA256` 完全一致；`integrity={"total":1,"ok":1,"unverified":0,"missing":0,"sizeMismatch":0,"hashMismatch":0,"unreadable":0,"integrityFailed":0}`。这是真实的 URI→上传→下载→哈希闭环，不是伪造回调。
- `family-switch`：A→B 切换成功，`activeFamily=3`、`archiveKeys=1`、旧家庭数据未串入；后续 `logout`、`login`、`back-exit`、`state-restore`、`back-navigation`、`record-permission-request`、`record-upload`、`webview-offline-recovery`、`pwa-offline-cache` 均 pass。
- `evidence.systemKillRetries` 为空：最终轮未触发系统回收重试；该重试仅在 50965493758 的真实失败中被接线验证，未在本轮制造故障。
- API 26 与 API 36 产物 `r27e-android-emulator-api26.zip`、`r27e-android-emulator-api36.zip` 同为 `gate.ok:true`、21/21 pass，未因修复产生回归。

## 4. Linux 与 Windows NTFS 全量测试结果（Run 50966992237）

- **Linux `build-and-smoke` Job [`157342923644`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50966992237/job/157342923644)** success（日志 `work/r27e-build-job.txt`）：依赖门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；服务端全量 **289/289**、客户端 **37/37**、媒体专项 **45/45**、其余专项 8/8 与 3/3 均通过；`CLIENT_BUILD_RESULT={"ok":true,"errors":0,"precacheCount":79}`；浏览器 E2E 13/13（`release-browser-e2e` 6/6、`pwa-offline-e2e` 1/1、`media-cache-revocation-e2e` 6/6）；Staging 验收 11/11 步骤；Schema 升级 6/6；PWA 离线恢复与网络恢复通过。
- **Windows NTFS `windows-ntfs-recovery` Job [`157342923304`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50966992237/job/157342923304)** success（日志 `work/r27e-win-job.txt`）：实测 `OS: Microsoft Windows NT 10.0.26100.0`、`Node: v24.24.0`，runner 临时盘 D:、测试临时目录 C: 与 `os.tmpdir()` 均为 NTFS；恢复专项 **34/34**、媒体备份/恢复专项 **45/45**、Windows 服务端全量 **289/289**。
- **同 Run 其它 Job**：`android-build-acceptance`、`node-runtime-compat (Node 24/26)`、`docker-deploy-acceptance` success；`android-api24-feasibility` success，`android-api24-emulator` 仍为既有条件 skipped；API 26/34/36 三个必需模拟器 Job 均 success。未通过降低标准制造全绿。

## 5. 目录路径竞争窗口评估（P1）

**结论：当前纯 Node.js 跨平台实现无法彻底消除竞争窗口，仅缩小了窗口；不宣称已解决。**

- 复核对象：`assertDirectoryPathRealSync()`/`ensureDirectoryDurableSync()`（`server/src/utils/durableDirectorySync.js`）与 `backupMediaFileSync()`/`restoreMediaFileSync()`（`server/src/services/mediaIntegrity.js`）。现有防护为：逐级 `lstatSync` 拒绝符号链接/junction 与非目录；`mkdirSync` 前后双重校验；临时文件 `openSync(temp,'wx',0o600)` 建在目标目录内；硬链接不覆盖落位；成功/幂等分支均严格 fsync 目标目录；任一校验/落盘失败 fail-closed。
- **剩余窗口**：`lstat` 校验与随后的 `mkdirSync`、`openSync`、`linkSync` 之间仍以路径字符串重新解析。同 UID 的本地恶意进程（或 root）可在该窗口把某一级目录替换为符号链接/junction，使后续写入落到外部目录；Windows 上需要 attacker 对该目录有重命名/删除权限，通常不能跨 NTFS ACL 边界。校验“目标已存在且一致”的幂等分支同样先校验再读取。源文件路径也是字符串解析，同样存在窗口。
- **技术边界**：Node 标准 `fs` 未暴露 `openat`/`mkdirat`/`linkat`；POSIX 的 `O_NOFOLLOW` 只保护最后一级且不能直接解决整条路径，Windows 无等价目录句柄相对路径 API。彻底闭合需要原生 addon 或大范围架构重构，本阶段不做该重构。
- **部署目录权限要求（必须执行）**：`DATABASE_PATH`、`UPLOAD_DIR`、`MEDIA_BACKUP_DIR`（默认 `/app/data`、`/app/data/uploads`、`/app/data/media-archive`）及其所有祖先目录必须由专用非特权服务账户独占可写；Linux 建议目录 `0700`（或 `0750` + 专用组）、`umask 027/077`，禁止其他本地用户或共享 UID 写入，禁止放置于 `/tmp` 等全局可写目录；Windows 使用 NTFS ACL 仅授予服务账户 `Modify`，移除 `Users`/`Authenticated Users` 写权限，避免 `C:\Users\Public` 等公共位置。当前 `Dockerfile` 运行阶段未声明 `USER node`，容器以 root 运行且 `/app/data` 为卷，部署时必须显式降低运行用户并正确设置卷属主，不能依赖镜像默认值。
- 该风险与已测的“目录本身已是符号链接时拒绝”不同：后者已被测试覆盖并 fail-closed，前者是校验后到写入前的竞态，测试无法证明不存在。

## 6. 剩余风险

1. 上述目录 TOCTOU 窗口仍存在，依赖部署目录权限边界而非代码完全消除；容器默认 root 运行是需要运维修正的部署项。
2. API 34 `google_apis` 模拟器首次启动的 GMS 自重启仍可能连带回收应用进程；本阶段仅在该精确场景（无应用 FATAL、日志含 `depends on provider ... dying proc`）重启应用并真实重跑，不掩盖应用自身崩溃。
3. 原生回调的 FileReader 直读在 WebView 内失败，当前以原生上传后的签名 URL 下载 SHA-256 证明 URI 可读与内容一致；该处理为既有逻辑，非本阶段新增放宽。
4. 仅实测 Linux/ubuntu 与 Windows NTFS；ReFS/exFAT/FAT/SMB/CIFS 与虚拟化过滤驱动未逐一验证。
5. 7 项 `plist` High 仍为 `accepted`（上游未迁移，未伪造 fixed/未删除/未 override/未调整门禁）。
6. 单实例部署限制、人工离线恢复标记、登录限流单进程内存等既有边界不变；本次未部署生产、未接触真实数据。

请技术负责人独立复核：API 34 两处根因与 logcat/AOSP 证据链是否成立；索引确认与空列表/系统回收重试是否仍满足“真实选择、不跳过、不伪造、不降低标准”；目录 TOCTOU 的剩余风险与部署权限要求是否被如实记录；最终 CI 结果是否可接受。等待复核意见，不自行宣布 PR 获批或合并。

# 第二十八阶段：Docker 非 root 运行与数据卷权限安全整改（2026-12-22）

PR #2，分支 `fix/family-switch-data-leak`；本阶段基线 `d6e72398a0d786ff0cd70442cdd4cd1eb5cc7daf`（第二十七阶段文档 HEAD）；`main` 保持 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507` 未修改，PR 保持 open/unmerged；未部署生产、未接触真实用户数据/真实备份、未删除任何数据卷、未调整 7 项 `plist` accepted 依赖告警。等待技术负责人独立复核，不自行合并。

## 1. 修改文件清单

| 文件 | 变更 |
|---|---|
| `Dockerfile` | 运行阶段建立 `familyvault`（UID/GID 10001）；镜像构建阶段对空 `/app/data` 目录设置属主与 `0750`；复制并授权入口/权限/迁移脚本；显式 `USER familyvault` 与 `ENTRYPOINT` |
| `docker-compose.yml` | 固定 `user: "10001:10001"`，注释禁止改回 root 规避检查，标明旧卷迁移需显式 root 执行 |
| `scripts/docker-entrypoint.sh`（新增） | 启动服务端前执行只读权限检查；支持 `FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1` 仅供工具化容器；`exec "$@"` 保持 CMD |
| `scripts/docker-permission-check.mjs`（新增） | 检查进程 UID/GID（root 返回 `FAMILYVAULT_RUN_AS_ROOT`）、数据目录/数据库/上传/归档/迁移标记的属主与权限位；递归检查全部文件；权限不满足返回 `FAMILYVAULT_DATA_PERMISSION` 与迁移指引；不修改文件 |
| `scripts/docker-volume-migrate.mjs`（新增） | 旧 root-owned 卷显式迁移：SQLite 头校验、符号链接/特殊文件拒绝、备份目录位置校验、逐文件 SHA-256 清单、先备份校验再改权限、原元数据清单回滚、迁移后哈希/属主复核、迁移标记与锁文件 |
| `scripts/docker-acceptance.mjs` | 新增非 root UID/GID 与属主校验、真实家庭切换与归档隔离、旧 root-owned 卷迁移（拒绝启动→备份→迁移→数据库哈希不变→非 root 启动→媒体哈希一致→属主检查）、错误权限明确失败；清理范围扩展至本次唯一 project 的迁移/备份卷 |
| `server/tests/ci-actions-docker-deps.test.mjs` | 新增 Dockerfile/compose/脚本/验收步骤静态门禁；新增权限判定与迁移参数纯函数测试 |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 新增第 21 节（非 root 运行、旧卷迁移、权限检查与回滚、验收清单与边界） |
| `docs/QUICKSTART.md` | 新增 Docker 部署章节（首次部署、旧卷迁移、权限检查与失败回滚命令） |
| `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md` | 追加本阶段报告 |

## 2. 非 root 运行与旧卷迁移设计

- **服务运行**：容器进程固定 UID/GID `10001:10001`，`USER familyvault` 与 compose `user` 双重固定；启动门禁只读检查，不修改任何权限；root 进程与权限不满足分别以 `FAMILYVAULT_RUN_AS_ROOT`、`FAMILYVAULT_DATA_PERMISSION` 明确失败。
- **新卷**：镜像构建阶段把空数据目录设为 `10001:10001`/`0750`，新命名卷继承该属主，首次初始化与数据库写入由非 root 用户完成。
- **旧卷**：启动时绝不无条件递归 `chown`。必须停服后显式执行迁移脚本：先校验 SQLite 文件头与目录真实性，生成全量 SHA-256 清单并复制到独立备份卷，逐文件校验备份；之后逐项 `chown`/`chmod`，记录原 UID/GID/mode；任一步失败按清单回滚并复核哈希，保留备份不删除数据；成功后写迁移标记，容器仍以非 root 启动。
- **不降级**：不通过删除 `user`、改回 root 或跳过门禁使服务通过；`FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1` 仅用于 root 辅助容器执行迁移/检查，不用于服务端容器。

## 3. 本地与 CI 验证

- 本地（Windows 11 / Node v22.23.4，非 CI，仅静态与纯函数）：`node --check` 三个新脚本通过；`ci-actions-docker-deps.test.mjs` 7/7；`server/tests/*.test.mjs` 全量 **291/291** 通过。本地无 Docker，真实容器行为以 CI 为准。
- CI `docker-deploy-acceptance` 真实执行：新镜像非 root 启动（UID/GID `10001:10001`）、新卷数据库写入、注册/登录/家庭切换/旧数据归档隔离、图片上传与签名下载、媒体备份/恢复/完整性、旧 root-owned 卷迁移（含备份校验、数据库哈希不变、媒体哈希一致、迁移后属主）、错误权限明确失败、容器重建持久化、密钥泄漏检查与唯一 project 清理。
- 本阶段文档提交后的最终 CI Run 链接、各 Job 结论与 Docker 验收结果以 PR 完成评论和最终交付报告为准；不在文档内伪造尚未运行的结果。

## 4. 未解决风险

1. 第二十七阶段披露的目录 TOCTOU 窗口仍依赖部署目录权限边界；非 root 运行缩小了影响面，但不等于消除同 UID 本地进程的竞态。
2. 旧卷迁移期间必须停服并保证单写者；脚本使用唯一 project/锁文件防止重复迁移，但无法替代外部存储快照与运维流程。
3. 备份卷需要独立容量、权限与生命周期管理；迁移脚本不删除备份，长期留存与清理由运维负责。
4. 仅实测 Linux 容器与 Docker Compose 命名卷；Windows 容器、Kubernetes、远程/网络文件系统卷未覆盖。
5. 7 项 `plist` High 仍为 `accepted`（上游未迁移，未伪造 fixed/未删除/未 override/未调整门禁）；单实例、登录限流单进程内存等既有边界不变。

请技术负责人独立复核：非 root 身份是否真实生效；旧卷迁移是否确实做到先备份校验、可回滚、不静默 chown；权限失败是否 fail-closed；Docker 验收与 Linux 全量结果是否可接受。等待复核意见，不自行宣布 PR 获批或合并。

# 第二十九阶段：数据卷迁移失败原子性与权限门禁加固（2026-12-23）

PR #2，分支 `fix/family-switch-data-leak`；本阶段基线 `30d0d95832542f32632669a14a70e33322732837`（第二十八阶段 HEAD）；本阶段期间观察到 `main` 已由外部推进至 `ec936bc3eb3cc02c94bca4c9e8470c96413f5258`（PR base 仍为 `b72f0d97f8de4d5b52dbd36bfaa24af104f9d507`，GitHub 报告 `mergeable_state=dirty`），本阶段未修改 `main`、未合并或变基；PR 保持 open/unmerged；未部署生产、未接触真实用户数据/真实备份、未删除任何数据卷、未调整 7 项 `plist` accepted 依赖告警。等待独立技术复核，不自行合并。

## 1. 修改文件清单

| 文件 | 变更 |
|---|---|
| `scripts/docker-volume-migrate.mjs` | 重写迁移状态机：原子标记（临时文件+chown/chmod+rename）、显式状态区分（成功/清理失败/回滚成功/无需回滚/回滚不完整/前置拒绝）、锁 PID 与陈旧锁安全恢复、逐级 `lstat` 与 `realpath` 真实路径校验、Linux `/proc/self/mountinfo` 独立挂载校验、回滚不完整人工恢复步骤、受控故障注入接口 |
| `scripts/docker-permission-check.mjs` | 新增 `FAMILYVAULT_IDENTITY_MISMATCH`，显式校验服务进程 UID/GID 与预期一致；root 仍返回 `FAMILYVAULT_RUN_AS_ROOT`，目录权限不足返回 `FAMILYVAULT_DATA_PERMISSION` |
| `scripts/docker-entrypoint.sh` | 收紧 `FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK`：仅当同时设置 `FAMILYVAULT_MIGRATION_HELPER=1` 且命令非 `node server/src/app.js` 时生效，服务启动命令始终执行门禁 |
| `docker-compose.yml` | 注释同步显式迁移所需的双环境变量与禁止绕过说明 |
| `scripts/docker-acceptance.mjs` | 新增 5d 服务身份门禁（compose 与直接 docker run 的错误 UID/GID、root、绕过开关）、8c 备份真实路径安全矩阵与 9 类故障注入/陈旧锁恢复；辅助容器补齐受控助手标记 |
| `server/tests/docker-volume-migration-safety.test.mjs`（新增） | Linux 真实文件系统测试（符号链接、祖先符号链接、真实路径嵌套、不安全权限、正常独立目录；迁移成功、各类标记/权限/回滚/中断/锁清理故障、陈旧锁恢复）与身份门禁纯函数/入口脚本测试 |
| `server/tests/ci-actions-docker-deps.test.mjs` | 静态门禁同步断言真实路径校验、状态语义、受限跳过开关、身份错误码与新增验收步骤 |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 更新第 21 节，新增第 22 节（状态语义、真实路径安全、身份门禁、故障注入与人工恢复步骤） |
| `docs/QUICKSTART.md` | 更新 Docker 部署章节：双环境变量、状态语义、真实路径与人工恢复说明 |
| `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md` | 追加本阶段报告 |

## 2. 迁移失败原子性与状态一致性

- **标记原子提交**：`familyvault-volume-migrated.json` 先写同目录临时文件（`wx` 0o600），再 chown/chmod 到目标身份与 `0640`，最后原子 `renameSync`。创建、写入中途、chown、chmod 任一失败均清理临时标记并回滚属主，不留下正式成功标记。
- **状态可区分**：输出 `status` 明确区分 `migration-success`、`migration-success-cleanup-failed`、`migration-failed-rollback-success`、`migration-failed-rollback-not-needed`、`migration-failed-rollback-incomplete`、`migration-preflight-rejected`；`marker`/`lock`/`rollback`/`cleanupErrors`/`manualRecovery` 字段如实报告最终状态。
- **锁与重试**：锁文件记录 PID 与创建时间；活动进程持锁时拒绝并发迁移；死 PID 陈旧锁允许安全接管；锁或临时标记清理失败不以静默 `catch` 掩盖，而是输出清理失败状态与人工清理命令。失败清理只处理本次运行创建的标记，重复迁移被拒绝绝不删除既有成功标记；残留 root-owned 迁移锁会触发 `FAMILYVAULT_DATA_PERMISSION` 拒绝非 root 服务启动，须按人工恢复步骤清理锁后再启动，不放宽权限门禁。
- **回滚不完整**：逐项记录 `rollback.errors` 与失败阶段，给出基于 `MANIFEST.json` 与独立备份的可执行离线恢复命令；不自动删除原始数据与备份。

## 3. 备份真实路径安全与服务身份门禁

- 逐级 `lstatSync` 拒绝备份目录或任一祖先的符号链接；`realpathSync.native` 拒绝相同、相互嵌套与同一 inode；拒绝组/其他写权限与非当前迁移用户属主；Linux 容器内依据 `/proc/self/mountinfo` 要求数据与备份独立挂载点。任何不满足均在任何数据修改前拒绝。
- `validateDataPermissions()` 显式校验 `processUid === expectedUid && processGid === expectedGid`，错误 UID/GID 返回 `FAMILYVAULT_IDENTITY_MISMATCH`，root 返回 `FAMILYVAULT_RUN_AS_ROOT`，目录权限不满足返回 `FAMILYVAULT_DATA_PERMISSION`；权限检查失败不启动 HTTP 服务。
- `FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1` 必须配合 `FAMILYVAULT_MIGRATION_HELPER=1` 且非服务端命令；覆盖 `docker compose` 与直接 `docker run` 两种启动路径。

## 4. 验证与结果

- 本地（Windows 11 / Node v22.23.4，非 CI，仅静态与纯函数）：`node --check` 全部通过；`ci-actions-docker-deps.test.mjs` 7/7，`server/tests/*.test.mjs` 294/294 通过、1 项 Linux 专属入口脚本测试跳过；故障矩阵已通过等价虚拟属主真实文件系统诊断脚本逐项验证。Linux 真实文件系统测试与真实 Docker 故障注入以 CI 为准，不将本地结果冒充 CI。
- 本阶段最终 CI Run、各 Job 结论与故障注入实测明细以 PR 完成评论和最终交付报告为准；不在文档内伪造尚未运行的结果。

## 5. 未解决风险

1. SIGKILL 或宿主机断电无法触发进程内回滚，可能残留迁移锁；陈旧锁安全恢复与人工恢复步骤已提供，但需运维确认无活动写者。
2. 第二十七阶段目录 TOCTOU 仍依赖部署目录权限边界；非 root 运行缩小影响面但未消除同 UID 本地进程竞态。
3. 故障注入开关依赖 `FAMILYVAULT_MIGRATION_FAULT_INJECTION=1` 与 `--fault` 双重显式开启，生产编排仍须禁止设置该变量。
4. 备份卷容量、权限与生命周期由运维管理；仅实测 Linux 容器与 Docker Compose 命名卷，Windows 容器/Kubernetes/网络文件系统卷未覆盖。
5. 7 项 `plist` High 仍为 `accepted`（未调整门禁）；单实例、登录限流单进程内存等既有边界不变。

请技术负责人独立复核：每类故障注入后的标记/锁/属主/权限/哈希状态是否一致；备份真实路径与独立挂载校验是否阻断所有不安全情形；UID/GID 门禁与受限跳过开关是否不可绕过；CI 完整结果是否可接受。等待复核意见，不自行宣布 PR 获批或合并。

# 第三十阶段：迁移备份与成功标记严格持久化（2026-12-23）

PR #2，分支 `fix/family-switch-data-leak`；基线 HEAD `50ae04ca043dc8ee258add0f9987d2483c7a9397`。本阶段只修复迁移备份与成功标记的严格持久化，不重构 Docker 部署系统；不修改 `main`、不合并 PR、不部署生产、不接触真实用户数据/备份、不删除真实数据卷、不调整 7 项 `plist` accepted 依赖告警。等待独立技术复核，不自行合并。

## 1. 修改文件

| 文件 | 变更 |
|---|---|
| `scripts/docker-volume-migrate.mjs` | 严格持久化原语（durableWriteFile / copyFileDurable / fsyncDirStrict / mkdirDurable / commitDurableJson / instrumentFs），备份与标记全链路 fsync 与严格 close；22 类受控故障注入；未持久化备份禁止用于恢复 |
| `server/tests/docker-volume-migration-safety.test.mjs` | 跨平台（Linux / Windows NTFS）真实文件系统严格持久化与 22 类故障注入测试，覆盖目录 fsync、文件 fsync/close、清单与标记原子提交 |
| `scripts/docker-acceptance.mjs` | Docker 8c 扩展为 22 类故障注入矩阵，逐项验证 `verified.durableBackup`/`durableMarker`、失败阶段与原始数据属主/权限不变 |
| `server/tests/ci-actions-docker-deps.test.mjs` | 静态门禁同步严格持久化原语与 CI 专项步骤断言 |
| `.github/workflows/ci.yml` | Linux 与 Windows NTFS Job 显式新增迁移严格持久化专项测试步骤 |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 新增第 23 节；更新第 22.4 节故障注入清单 |
| `docs/QUICKSTART.md` | 同步严格持久化顺序与 `durableBackup`/`durableMarker` 判据 |

## 2. 实现要点

- **备份**：新建目录逐级 fsync 并 fsync 父目录；每个备份文件完整写入 → fsync → 严格 close（源/目标 fd 均检查）→ fsync 所在目录；`MANIFEST.json` / `BACKUP_VERIFIED.json` 采用临时文件 → fsync → 严格 close → 原子 rename → 父目录 fsync；`state.backupPersisted=true` 之前禁止调用 `applyOwnership()`。
- **成功标记**：完整写入 → fsync → 严格 close → 设置 UID/GID 与 0640 → 原子 rename（立即记录 `markerRenamedByThisRun`）→ 父目录 fsync；全部成功后才设置 `markerCommitted=true` 与 `verified.durableMarker=true`。rename 后任一失败均清理本次新建标记并回滚属主；既有成功标记绝不因重复迁移拒绝而被删除。
- **平台**：目录 fsync 复用 `server/src/utils/durableDirectorySync.js`（POSIX `O_RDONLY|O_DIRECTORY`，Windows `O_RDWR` → `FlushFileBuffers`）；Windows NTFS 的 POSIX mode 位不映射，真实路径权限检查改为非只读/可写属性校验，Linux 安全断言未放宽。

## 3. 验证与结果

最终 CI Run、各 Job 结论与 22 类故障注入实测明细以 PR 完成评论及最终交付报告为准；本地 Windows NTFS 真实文件系统测试已执行并通过，不在文档内伪造尚未运行的 CI 结果。

## 4. 未解决风险

1. SIGKILL 或宿主机断电可能残留迁移锁；陈旧锁安全恢复与人工恢复步骤已提供，需运维确认无活动写者。
2. 第二十七阶段目录 TOCTOU 仍依赖部署目录权限边界；非 root 运行缩小影响面但未消除同 UID 本地进程竞态。
3. 备份卷容量与生命周期由运维管理；故障注入开关依赖 `FAMILYVAULT_MIGRATION_FAULT_INJECTION=1` 与 `--fault` 双重显式开启，生产编排须禁止设置该变量。
4. 7 项 `plist` High 仍为 `accepted`（未调整门禁）；单实例、登录限流单进程内存等既有边界不变。

请技术负责人独立复核：备份与标记每一步是否真正 fsync 并严格检查 close；失败场景是否均未修改原始数据且未伪报成功；Linux / Windows NTFS / Docker 全量结果是否可接受。等待复核意见，不自行宣布 PR 获批或合并。

# 第三十一阶段：迁移权限元数据、回滚与标记清理严格持久化（2026-12-24）

PR #2，分支 `fix/family-switch-data-leak`；基线 HEAD `c1f62d122b9e55802d219471060061e4de4b35a6`。本阶段仅处理迁移事务的持久化闭包、权限元数据同步、回滚可靠性与故障注入测试；不修改 `main`、不合并 PR、不部署生产、不接触真实用户数据/备份、不删除真实数据卷、不降低既有安全断言、不调整 7 项 `plist` accepted 依赖告警。等待独立技术复核，不自行合并。

## 1. 修改文件

| 文件 | 变更 |
|---|---|
| `scripts/docker-volume-migrate.mjs` | `ROLLBACK_STATUS` 与 `migration-failed-cleanup-failed`；`fsyncFileStrict`；`applyOwnership` 文件 chown/chmod 分别 fsync、目录（含根目录）fsync；`rollbackOwnership` 逐项持久化同步并区分 complete/cleanup-failed/incomplete；`unlinkDurableFile` 标记删除后父目录严格 fsync；失败路径保留既有标记与扰动证据；不一致残留标记前置拒绝；35 类故障注入 |
| `server/tests/docker-volume-migration-safety.test.mjs` | 跨平台（Linux / Windows NTFS）真实文件系统 35 类故障注入测试；根目录 `ownership-dir:.` 定向断言；标记清理成功/失败/中断与下次运行不误判断言；回滚 fsync/close/中断与恢复证据断言 |
| `scripts/docker-acceptance.mjs` | Docker 8c 扩展为 34 项循环故障注入 + `lock-unlink`（共 35），覆盖权限元数据、标记清理、回滚持久化与中断，并验证不一致标记下次拒绝与人工清理后重试 |
| `server/tests/ci-actions-docker-deps.test.mjs` | 静态门禁同步第三十一阶段原语、状态与故障注入点及 CI 步骤 |
| `.github/workflows/ci.yml` | Linux 与 Windows NTFS 迁移专项步骤标题更新为第三十一阶段（执行同一真实文件系统测试文件） |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 第 22 节状态表与故障注入数量更新；新增第 24 节 |
| `docs/QUICKSTART.md` | 同步权限元数据/回滚/标记清理严格持久化与状态语义 |

## 2. 实现要点

- **权限元数据**：普通文件 `chown → fsyncFileStrict('r+') → chmod → fsyncFileStrict`，目录 `chown → chmod → fsyncDirStrict`；`ownershipOrder` 逆序遍历目录使根目录 `.` 最后完成同步；全部成功后才允许提交成功标记；fsync/close 异常不吞掉。
- **回滚**：`rollbackOwnership` 对文件/目录恢复 UID/GID/mode 后严格 fsync（含根目录），失败逐项记录 `{rel, phase, stage, error}` 并报 `rollback-incomplete`；回滚中断时停止后续条目并标记 `interrupted`；保留独立备份与 `MANIFEST.json`/`BACKUP_VERIFIED.json` 恢复步骤。
- **标记清理**：临时标记与正式标记删除统一 `unlinkDurableFile`（unlink → 父目录严格 fsync）；unlink 成功但父目录 fsync 失败报告 `cleanup-failed`，不报告成功；既有成功标记在失败路径绝不删除；残留不一致标记下次运行输出 `marker.status=inconsistent` 与 `migration-preflight-rejected`。
- **状态区分**：`rollback.status` 为 `rollback-complete` / `cleanup-failed` / `rollback-incomplete` / `not-needed`；顶层新增 `migration-failed-cleanup-failed`，`marker` 新增 `filePresent`，`cleanup` 新增 `stage`/`interrupted`/`errors`。

## 3. 验证与结果

最终 CI Run、各 Job 结论与 35 类故障注入实测明细以 PR 完成评论及最终交付报告为准；本地 Windows NTFS 真实文件系统测试与 Windows 服务端全量已执行并通过，不在文档内伪造尚未运行的 CI 结果。

## 4. 未解决风险

1. SIGKILL 或宿主机断电无法捕获，仍可能残留迁移锁或未持久化清理；由陈旧锁恢复、不一致标记拒绝与人工恢复步骤处理。
2. 第二十七阶段目录 TOCTOU 仍依赖部署目录权限边界；非 root 运行缩小影响面但未消除同 UID 本地进程竞态。
3. 备份卷容量与生命周期由运维管理；故障注入开关依赖 `FAMILYVAULT_MIGRATION_FAULT_INJECTION=1` 与 `--fault` 双重显式开启，生产编排须禁止设置该变量。
4. 7 项 `plist` High 仍为 `accepted`（未调整门禁）；单实例、登录限流单进程内存等既有边界不变。

请技术负责人独立复核：权限元数据与回滚是否逐项严格 fsync 且检查 close；标记删除父目录 fsync 失败是否必然报告清理失败；失败场景是否均未误报迁移/回滚成功、未删除备份、未误删既有标记且下次运行不误判；等待复核意见，不自行合并。

# 第三十二阶段：路径安全、Docker 运行时硬化与 PR #2 全量安全审计（2026-12-24）

审计基线：`f194e260d2b0909930aaa05708f26bb46001bac6`。完整审计报告见 `docs/ai-collaboration/SECURITY_AUDIT_STAGE32.md`（TOCTOU 分析、运行时检查表、A–F 分类审计、残余风险与无法验证事项）。

## 1. 修改文件

| 文件 | 变更 |
|---|---|
| `scripts/docker-volume-migrate.mjs` | POSIX fd/`O_NOFOLLOW` 所有权修改与回滚（`fdOwnershipSupported`、`openOwnedFd`，`fstat` inode 校验）；`fsyncFileStrict` POSIX 用 `O_NOFOLLOW`；`durableWriteFile` 支持 `ownership` 在 fd 上 `fchown`/`fchmod`/追加 fsync；`parseMountInfo` 解析设备与挂载根，同设备挂载根重叠/相同拒绝；迁移锁写入 fsync+读回校验，陈旧锁 `rename` 隔离、内容比对、并发接管拒绝；`marker-chown`/`marker-chmod` 故障注入覆盖 fd 与路径 |
| `scripts/docker-entrypoint.sh` | 跳过开关仅允许 `$1=node` 且非 `server/src/app` 参数，拦截 `sh -c`/`node -e` 包装 |
| `Dockerfile` | 运行阶段新增 `ENV FAMILYVAULT_ENFORCE_DATA_GATE=1` |
| `server/src/utils/runtimeDataGate.js`（新增） | 启动期数据门禁：未启用跳过且不加载校验模块；启用后动态加载 `scripts/docker-permission-check.mjs` 执行 `validateDataPermissions` |
| `server/src/app.js` | `startServer()` 首步 `await enforceRuntimeDataGate()`，失败输出结构化错误并拒绝启动 |
| `docker-compose.yml` | 新增 `security_opt: no-new-privileges:true` 与 `cap_drop: ALL` |
| `scripts/docker-acceptance.mjs` | 新增 5e 运行时硬化 inspect 与三种绕过实测（`--entrypoint node --user 0:0`、错误 UID、`sh -c` 包装）；摘要新增 `runtimeHardening` |
| `server/tests/docker-volume-migration-safety.test.mjs` | 虚拟 fs 适配 `fchownSync`/`fchmodSync`/fd→path 映射 |
| `server/tests/docker-path-safety-r32.test.mjs`（新增） | 7 个用例：挂载根重叠、锁异常与并发接管、ENOSPC/EPERM、真实子进程 exit 9 重启接管、Linux POSIX 符号链接/目录替换 TOCTOU 阻断、启动门禁与 compose/Dockerfile/entrypoint 静态断言、Linux 入口脚本绕过拦截 |
| `docs/ai-collaboration/SECURITY_AUDIT_STAGE32.md`（新增） | 第三十二阶段安全审计报告（F1–F7 修复、F11/F12 仍存在、残余风险 1–4、A–F 133 文件分类审计） |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 新增第 25 节（fd 所有权、挂载根检测、锁原子接管、运行时硬化、残余窗口、新增测试） |
| `docs/QUICKSTART.md` | 同步运行时硬化、应用层门禁、备份卷隔离、锁与残余窗口说明 |

## 2. 实现要点

- **TOCTOU**：POSIX 所有权修改/回滚/文件 fsync 全部走 `O_NOFOLLOW` fd 并经 `fstat` 校验 inode/类型；标记临时文件在 fd 上完成属主权限；Windows NTFS 保留路径回退。
- **备份隔离**：同设备挂载根嵌套（含 `/` 包含关系）或相同非根挂载根拒绝；双卷挂载根均为 `/` 的不可区分场景作为残余风险记录。
- **锁**：写入 fsync+读回校验；陈旧锁接管 `rename` 隔离后比对内容，发现并发新锁即归还原锁并拒绝。
- **运行时**：compose 启用 `no-new-privileges` 与 `cap_drop: ALL`；镜像默认开启应用层数据门禁；入口脚本限制跳过开关组合与包装命令；Docker 验收实测三种绕过均被拒绝。
- **审计发现**：F1–F7 已修复（F1/F2/F3 为 P1，F4/F5/F6 为 P2，F7 为 P1）；F11（`jwt.verify` 未显式固定 HS256，P3）与 F12（token 存 localStorage，P3 已接受）仍存在；残余风险 1–4 如审计报告所列。

## 3. 验证与结果

本地 Windows 全量与 Linux/Docker/Windows NTFS CI 结果以最终交付报告及 PR 完成评论为准；本文件不预写尚未运行的 CI 结论。

## 4. 未解决风险

1. 同 UID/共享卷写者仍可修改 inode 内容；哈希复核中止提交但不自动还原，需迁移前停服并独占卷。
2. 同设备且挂载根均为 `/` 的双卷无法从容器内区分，需宿主机 `findmnt`/`stat` 核对。
3. 祖先路径替换窗口（`O_NOFOLLOW` 仅拦截末级）依赖镜像只读 `/app` 与最小挂载范围缓解。
4. Windows NTFS 无 POSIX 语义走回退路径，仅测试/本地开发使用。
5. 审计报告第五节 4 项生产环境事项暂时无法在仓库内验证（宿主守护配置与 override、生产卷独立挂载源、备份卷容量与生命周期、反向代理/TLS/`TRUST_PROXY`/`CORS_ALLOWED_ORIGINS`）。

请技术负责人独立复核：fd 所有权修改与回滚是否在所有失败阶段保持既有错误分类与回滚状态语义；锁原子接管是否不会删除并发进程的新锁；挂载根重叠检测是否不会误杀合法独立卷；应用层门禁与入口脚本收紧是否存在新的绕过或影响非镜像部署；等待复核意见，不自行合并。

# 第三十三阶段：认证安全收尾与残余风险专项整改（2026-12-24）

PR #2，分支 `fix/family-switch-data-leak`；基线 HEAD `91c306162e9f3d1f3671579386e0efd5806bda79`。本阶段仅处理 JWT 算法与声明验证加固、认证/会话/媒体访问边界复核、同 UID 共享卷与并发迁移风险、依赖告警逐项复核及回归测试；不更换数据库或认证架构、不引入 Redis、不修改 `main`（`main` 已前进至 `bee2855532c630ecfc8e071cfac48dffe76e1e4c`，仅含文档/根级测试/`package.json` 脚本且不涉及认证代码）、不合并 PR、不部署生产、不接触真实数据/备份/卷、不删除既有测试、不降低安全标准。完整审计见 `docs/ai-collaboration/SECURITY_AUDIT_STAGE33.md`。等待独立技术复核，不自行合并。

## 1. 修改文件

| 文件 | 变更 |
|---|---|
| `server/src/routes/auth.js` | 新增 `TOKEN_ALGORITHM/TOKEN_TTL_SECONDS/TOKEN_ISSUER/TOKEN_AUDIENCE`；`signAuthToken` 固定 HS256+iss+aud+sid 校验；`verifyAuthToken` 固定 `algorithms:['HS256']`、校验 iss/aud/exp/iat/sub/sid 并区分 `expired`/`invalid`/`invalid-sid`/`missing`；`createAuthGuard` 验签后强制服务端会话有效；`/logout` 改用统一验签 |
| `server/tests/auth-jwt-hardening-r33.test.mjs`（新增） | 6 个用例：HS256 与声明、算法混淆/无签名/错误签名/过期/缺声明 401、密钥轮换、未登录/跨家庭/切换家庭/媒体签名篡改拒绝、退出撤销/跨会话签名复用拒绝/备份异常明确失败、真实子进程 3 次重启会话保持 |
| `server/tests/docker-shared-volume-r33.test.mjs`（新增） | 2 个用例：迁移期间共享写者篡改触发哈希复核失败、不完整回滚报告、不提交标记并保留原始内容备份；并发迁移进程活动锁互斥且不破坏锁/数据/备份 |
| `scripts/docker-acceptance.mjs` | 步骤 6 容器内断言 JWT `alg=HS256`/`iss`/`aud`/`sid`，伪造 HS384 与 `alg:none` 令牌访问 `/api/auth/me` 均 401；摘要新增 `jwtHardening` |
| `server/tests/auth-persistence.test.mjs` 等 6 个既有测试 | 手工签发 JWT 显式补 `algorithm:'HS256'`、`issuer`、`audience`，不改动既有断言 |
| `server/package.json`、`client/package.json`、`package-lock.json` | `axios` 声明 `^1.6.7` → `^1.23.0`，锁文件 `node_modules/axios` 1.21.0 → 1.23.0（共用提升副本），移除 `proxy-from-env` |
| `docs/ai-collaboration/SECURITY_AUDIT_STAGE33.md`（新增）、`docs/security/DEPENDENCY_SECURITY.md`、`docs/RELEASE_OPERATIONS_RUNBOOK.md`、`docs/QUICKSTART.md`、本文件 | 第三十三阶段审计报告、依赖复核、RUNBOOK 第 26 节与快速开始说明 |

## 2. 实现要点

- **JWT**：显式算法白名单 + 签发算法固定；`issuer`/`audience` 双向约束；令牌仅携带 `sid` 引用服务端会话；验证失败统一 fail-closed 401；保留既有错误文案与 Bearer/`X-Auth-Token` 兼容。
- **会话与媒体边界**：每次登录独立会话、撤销持久化、重启保持；媒体签名 URL 在下载时仍校验签名→会话→文件归属→当前家庭成员关系，不依赖前端隐藏。
- **共享卷并发**：验证既有实现可检测迁移期间内容篡改并回滚属主、报告 `rollback-incomplete`、保留备份且不提交标记；并发迁移锁互斥。单实例单写者、停服迁移、独立卷等宿主级约束写入 RUNBOOK 第 26 节与 QUICKSTART。
- **依赖**：`axios` 升级到 `1.23.0` 修复 moderate 告警，门禁 `ok=true, errors=0, warnings=0`、审计 0 项；7 项 `plist` High 逐项复核，上游最新版本仍声明 `plist ^3.x` 且修复版为 ESM 主版本，维持 `accepted`，不伪造 fixed、不强制 override。

## 3. 验证与结果

- 本地（Windows 11 / Node v22.23.4，非 CI）：新增测试 8/8 通过；服务端全量 311 项，309 通过、2 项 Linux 专属跳过、0 失败；客户端 37/37 通过；依赖门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；依赖相关测试 24/24 通过；`node --check` 关键文件通过。
- Linux、Windows NTFS、Docker 部署验收（含 `jwtHardening`）、Android 与 Node 24/26 运行时的最终 CI Run、各 Job 结论以 PR #2 完成评论与最终交付报告为准，本文件不预写尚未运行的 CI 结果。

## 4. 未解决风险

1. 前端登录令牌仍存储于 `localStorage`（F12，P3 已接受），改存储方案涉及客户端兼容性，不在本阶段范围。
2. 同 UID/共享卷写者可在迁移后哈希复核与标记提交之间的短窗口改写内容（P3），应用无法阻止同 UID 写者，需按 RUNBOOK 第 26 节独占卷、停服迁移；若回滚后发现内容不一致会报告 `rollback-incomplete`。
3. 单实例单写者约束（P2 架构约束）：`sql.js` 单进程写回不支持多副本，无跨进程写锁/重复写者检测；部署必须保持单实例。
4. 7 项 `plist` 工具链 High（P2，仅构建/开发工具）维持 `accepted`；仅构建机解析不受信 `.plist` 时存在 DoS 风险。
5. 生产宿主挂载/反向代理/TLS/卷容量与生命周期配置需部署方确认（暂时无法验证）。

请技术负责人独立复核：HS256 白名单与声明校验是否完整覆盖算法混淆/无签名/过期/缺 sid 等路径；会话撤销与媒体下载时校验链是否真正 fail-closed 且不破坏客户端登录兼容；迁移并发篡改与双进程锁测试是否证明检测与拒绝行为；axios 升级与 7 项 plist accepted 处置是否如实、未降低门禁；等待复核意见，不自行合并。

# 第三十四阶段：测试体系修复、CI 完善与认证安全回归（2026-12-25）

PR #2，分支 `fix/family-switch-data-leak`；基线 HEAD `fc54ac37e2a2ec207a50aa0edb21118ee22ae80f`。本阶段修复根目录测试、将根目录测试接入 CI（Node 24/26 与 Windows）、完成认证/会话/家庭隔离/媒体授权回归与测试可信度审计、更新发布与依赖文档；不修改 `main`、不合并 PR、不部署生产、不操作真实数据/备份/卷、不删除测试、不降低安全标准、不更换 sql.js/SQLite 架构。完整报告见 `docs/ai-collaboration/SECURITY_AUDIT_STAGE34.md`。

## 1. 修改文件清单

| 文件 | 变更 |
|---|---|
| `tests/helpers/real-server.mjs`（新增） | 启动真实生产 `createApp()` + `initDatabase()`（临时目录/真实 sql.js），提供真实 HTTP 注册/登录/上传 helper；不 mock 服务端实现 |
| `tests/smoke.test.mjs` | 健康检查/核心路由/媒体不公开暴露改为真实 HTTP；数据契约改为 `server/src/models/schema.js` 建表清单与 `docs/SCHEMA.md` 双向核对 |
| `tests/boundary.test.mjs` | 删除过时源码字符串断言与空壳用例，改为真实 HTTP 安全边界：未登录 401、整组路由鉴权、上传/签名/删除与跨家庭、注册校验、登录限流、数据写入 409/413、家庭 owner 权限、AI 输入清洗与限流、实际建表字段、旧 capsule 410、JWT 攻击 401、退出后旧 Token/旧媒体失效（12 项，全部通过） |
| `tests/plan-comparison.test.mjs` | 方案 A 改为真实 `writeFamilyData` + 真实 `createMemoryDatabase()` SQLite；修正错误预期：缺失 `baseVersion` 必须 409 `missing-base-version`，版本冲突 409 `version-mismatch`，缺失/错误 `expectedFamilyId` 409 `family-scope-mismatch`（5 项） |
| `docs/SCHEMA.md` | 补充 `auth_sessions`、`family_join_archives`、`schema_migrations` 表与 `media_files` 字段；更正 schema 文件位置与 API/写入约束说明 |
| `.github/workflows/ci.yml` | `build-and-smoke`（Node 24）、`windows-ntfs-recovery`、`node-runtime-compat`（Node 24/26 矩阵）新增 `npm test`；保留全部既有服务端/客户端/E2E/PWA/Staging/升级/Docker/Android 步骤与 `pull_request` 触发 |
| `server/tests/auth-security-regression-r34.test.mjs`（新增） | 6 个真实 HTTP 安全回归用例：对应任务 3 十项（未登录/伪造过期算法攻击/家庭作用域与版本冲突/家庭切换/退出撤销/媒体签名篡改与过期/备份恢复失败 503） |
| `server/tests/ci-root-test-gate-r34.test.mjs`（新增） | 3 个门禁测试：根目录测试存在且无 skip、CI 各 Job 真实执行且既有步骤未删、根目录测试保持真实 HTTP/真实实现 |
| `docs/security/DEPENDENCY_SECURITY.md`、`docs/security/dependency-dispositions.json` | 追加第三十四阶段复核（axios 维持 fixed；7 项 plist 维持 accepted，不冒充修复）；`updatedAt` 更新并新增 `reviewLog` |
| `docs/ai-collaboration/SECURITY_AUDIT_STAGE33.md`、`docs/ai-collaboration/SECURITY_AUDIT_STAGE34.md`（新增）、本文件 | 第三十三阶段补充更正、第三十四阶段审计报告与验收记录 |

## 2. 根目录测试修复（原 6 项 + 同步后暴露 1 项）

- **鉴权中间件/整组鉴权（2 项）**：旧断言绑定 `export function authRequired` 与旧字面量；现为 `createAuthGuard` 工厂（`requireAuth`/`authRequired`），改为真实 HTTP 未登录与畸形令牌 401 验证。
- **上传/签名/删除媒体（1 项）**：旧断言绑定旧路由签名与 `upload.js` 内错误文案；现路由使用 `requireAuth, withFamily`、签名错误由 `mediaAccess.js` 返回。改为真实 HTTP 未登录 401、跨家庭不可签名/删除、篡改签名/路径/缺参数 403、合法签名下载 200 且不缓存。
- **数据写入边界（1 项）**：旧断言在 `data.js` 查版本比较与 SQL；实际在 `services/familyData.js` + `utils/dataGuard.js`。改为真实 HTTP 验证 409 `missing-base-version`/`version-mismatch`/`family-scope-mismatch`、200 更新、键长 400、超大体积 413 且不落库、跨家庭隔离。
- **数据契约字段/建表（2 项，含同步缺失文件后暴露的 smoke 用例）**：旧测试读 `database.js` 建表（已迁至 `schema.js`），且 `docs/SCHEMA.md` 未记录新增表/字段。修正测试路径与真实 `PRAGMA table_info` 核对，并补齐文档。
- **时光胶囊（1 项）**：旧测试断言已因安全审计被有意下线的旧 `capsule.js` 解锁实现。改为真实 HTTP 验证 `/api/capsule` 全路径 410 `legacy-endpoint-disabled` 且不返回数据，`/api/data/time_capsules` 未登录 401。
- **plan-comparison 缺失 baseVersion（1 项）**：旧测试自写模拟与生产相反并断言覆盖成功。改为真实生产服务与 SQLite，断言已存在记录缺失 baseVersion 必须 409 拒绝覆盖，首次创建允许，版本冲突 409 并返回服务端值；缺失/错误 expectedFamilyId 409。

## 3. 本地验证结果

- 根目录 `npm test`：**22/22 通过**（0 失败、0 跳过）。
- 服务端全量：**320 项，318 通过、2 项 Linux 专属跳过、0 失败**（Windows 11 / Node v22.23.4，非 CI）。
- 客户端全量：**37/37 通过**。
- 依赖安全门禁：`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；`npm audit` 全部范围与 `--omit=dev` 均 0 项；server 生产闭包 107 包、0 安装脚本、0 critical/high。
- 新增测试 9 项（安全回归 6 + CI 门禁 3）全部通过；`node --check` 通过。
- Linux（Node 24/26）、Windows NTFS、Docker 部署验收、Android 与 E2E 的最终 CI 结果以本轮提交对应 CI Run 与 PR #2 完成评论为准，本文件不预写尚未运行的 CI 结论。

## 4. 安全回归（任务 3 十项）

| 项 | 结果 |
|---|---|
| 未登录 401 | 通过（root 真实 HTTP + r34 用例） |
| 伪造 JWT/错误签名/过期 Token 401 | 通过（错误密钥/篡改/过期真实 HTTP 401） |
| HS384/HS512/alg:none 401 | 通过（真实 HTTP + `verifyAuthToken` 拒绝） |
| 已撤销 sid 无法访问 | 通过（退出后旧 JWT 401） |
| 退出后旧 Token 失效 | 通过（logout `revoked:true`，旧 Token `/me`、`/api/data` 401） |
| 退出后旧媒体链接失效 | 通过（401 `media-session-revoked`、`Cache-Control: private, no-store`） |
| 跨家庭数据访问拒绝 | 通过（读取 null、全量无他人 key、备份/签名不含他人媒体、切换家庭后旧媒体 403、旧家庭写入 409） |
| 缺失 expectedFamilyId 拒绝 | 通过（缺失/错误均 409 `family-scope-mismatch`，即使首次写入） |
| 媒体签名篡改无法下载 | 通过（`s/f/u/sid/e`/路径/缺参数/过期均 403 `media-link-invalid`） |
| 备份恢复失败不返回虚假成功 | 通过（备份根为普通文件时 503 `media-backup-failed`/`media-restore-failed`，原媒体仍可用） |

## 5. 测试可信度审计结论

- 根目录测试原为过时源码字符串断言与自写模拟（`makePlanA` 与生产 `isStaleWrite` 相反），且未接入 CI；已改为真实 HTTP 集成与真实生产服务/数据库，并新增 CI 静态门禁防止回退。
- 故障注入类测试（`fsImpl`/持久化 save 注入失败）仅模拟 I/O 失败并执行真实业务逻辑，未发现 mock 替代认证/数据库语义的虚假通过；根目录模拟已移除。
- 仅 2 项 Linux 专属 `skip` 用例（POSIX fd/O_NOFOLLOW、entrypoint 绕过检查），Linux CI 执行且本地 Windows 结果如实记为跳过，未将跳过描述为通过。
- CI 原遗漏根目录测试，已补齐到 `build-and-smoke`、Windows 与 Node 24/26 矩阵；原有服务端/客户端/E2E/PWA/Staging/升级/Docker/Android 未减少。
- 部分历史契约测试仍为静态断言（`persistence-assessment` 等），已在此记录为后续迁移项，本阶段未删除或放宽。

## 6. 依赖与剩余风险

- `axios@1.23.0` 维持 `fixed`；7 项 `plist` 工具链 High 维持 `accepted`（26 条记录 = 19 fixed + 7 accepted，`updatedAt=2026-12-25`，新增 `reviewLog`）；未伪装修复、未强制 override。
- 剩余风险：根目录测试使用测试环境变量（P3）；Windows 2 项 Linux 专属跳过（P3）；`express.json()` 默认 100KB 早于路由 2MB 守卫触发 413（P4 信息，若需更大请求体应另行立项）；部分历史静态契约测试（P4）；第三十三阶段残余（前端 token 存 `localStorage` P3 已接受、单实例单写者 P2 架构约束、7 项 plist P2 仅构建/开发工具、共享卷迁移窗口 P3、生产宿主配置暂时无法验证）。
- 第三十五阶段建议：逐步将剩余源码字符串型历史测试迁移为行为测试；评估合法大体积家庭数据的 body limit 与回归；跟进 `plist` 上游适配与 R33 残余风险；将根目录测试/CI 结果纳入发布验收清单。

## 7. 第三十五阶段：API 数据边界与残余安全风险专项审计（2026-12-25）

| 项 | 交付/结果 |
|---|---|
| 统一请求体上限 | 新建 `server/src/config/limits.js`：JSON 4 MiB、urlencoded 64 KiB、单值 2 MiB（UTF-8 字节）、键长 64；`app.js`/`familyData.js` 使用统一常量；超限 413 `payload-too-large`/`value-too-large` 且不落库 |
| Content-Type 与压缩 | `PUT /api/data/:key` 仅接受 `application/json`（415 `unsupported-media-type`）；仅 `gzip`/`deflate`/`identity`，解压后按 4 MiB/2 MiB 限制拒绝，`br`/未知编码 415；错误分类不泄漏堆栈 |
| 客户端契约 | `storage.js` 预检 `familyValueByteLength`，`performPush`/`uploadData`/`syncAllData` 超限不发请求；`docs/API_DATA_LIMITS.md` 统一文档 |
| 健康检查 | `/api/health` 反映 `getPersistenceState()`：正常 200 `status:ok`，持久化失败/降级 503 `status:degraded`，`Cache-Control: no-store`，不泄漏错误详情；Dockerfile/compose 健康检查探测同一路径 |
| 静态测试迁移 | `persistence-assessment`（6/6）与 `data-guard`（8/8）关键安全断言改为真实 HTTP/真实 SQLite/真实临时文件；配置类静态检查保留并加目的说明；未删测试、未降覆盖 |
| 前端 Token | `docs/security/TOKEN_STORAGE_THREAT_MODEL.md`（T1–T12 理论威胁、方案 A/B/C、Cookie 迁移设计与 Capacitor 兼容性）；新增 `token-storage-r35` 3 项；本阶段未替换认证架构 |
| `plist` 7 项 | `docs/security/PLIST_DEPENDENCY_ASSESSMENT_STAGE35.md` 逐项复核；维持 accepted，未伪装修复、未强制 override；dispositions 26 条（19 fixed + 7 accepted）门禁通过 |
| 单实例部署 | `deployment-single-instance-r35` 4 项核查 compose 单服务/无多副本/非 root/单卷、Dockerfile 单进程、RUNBOOK 单实例约束；`docs/RELEASE_OPERATIONS_RUNBOOK.md` 新增第 27 节 |
| 新增服务端测试 | `api-body-limits-r35` 5/5、`persistence-health-r35` 4/4、`deployment-single-instance-r35` 4/4；服务端合计 333 项（331 通过、2 项 Linux 专属跳过、0 失败） |
| 本地其他验证 | 根目录 `npm test` 22/22（同步新边界契约）；客户端 40/40；依赖门禁 `ok=true, errors=0, warnings=0` |
| 报告 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE35.md`；CI 最终结果以对应 Run 与 PR #2 交付评论为准，不预写 |

剩余风险：剩余配置/契约类静态断言（P4）；多标签页已渲染 DOM 残余与 CSP 缺失（P3 理论）；Cookie 迁移需真机验证（迁移前置）；`plist` 上游未适配（P2，accepted）；单实例/共享卷约束依赖运维执行（P2）。

## 8. 第三十六阶段：前端会话隔离、CSP 与多标签页安全加固（2026-12-26）

| 项 | 交付/结果 |
|---|---|
| 退出异常分支 | `sessionGuard.js` 修复 `onSessionCleared` 抛异常时 Token 未清、归档失败保留旧数据与阻断态、结构化错误、隔离页可达；`storage.js` 会话代数 + AbortController 中止在途上传 |
| 多标签页同步 | `storage.js` 单例 storage 监听与卸载清理，`sessionSync.js` + `router/index.js` 协调跳转去重，`App.vue` 按 epoch 强制重挂载旧页面并清媒体缓存；普通数据键不打断编辑 |
| CSP | `server/src/config/csp.js` + `app.js` 统一响应头；`script-src` 无 `unsafe-eval`/脚本 `unsafe-inline`，内联 polyfill 精确 SHA-256 hash；Staging 先行验证；`docs/RELEASE_OPERATIONS_RUNBOOK.md` 第 28 节与 `docs/security/FRONTEND_SESSION_CSP_STAGE36.md` 给出完整策略与维护要求 |
| 新增测试 | `client/tests/logout-failure-r36.test.mjs`（7）、`session-sync-r36.test.mjs`（5）、`server/tests/csp-policy-r36.test.mjs`（3）、`e2e/session-csp-r36.test.mjs`（9）；客户端合计 52 |
| CI 接入 | `build-and-smoke` 新增双页面/CSP E2E；Android 模拟器验收新增 `csp-webview` 必需项（API 26/34/36） |
| 本地验证 | 根目录 `npm test`、服务端全量、客户端 52/52、既有 E2E 6/6+1/1+6/6、新 E2E 9/9、`npm run build`、`npm run staging:acceptance` 11/11 通过 |
| 报告 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE36.md`；CI 最终结果以对应 Run 与 PR #2 交付评论为准，不预写 |

残余风险：`style-src 'unsafe-inline'`（P4）；Android 8 WebView CSP 与云存储域名白名单（P3）；iOS 无独立工程不声称验收；Cookie 迁移前置验证与 `plist` 上游适配维持既有等级。

## 9. 第三十七阶段：会话阻断彻底闭环与 CSP 最小权限整改（2026-12-26）

| 项 | 交付/结果 |
|---|---|
| 旧 Token 残留修复 | `sessionGuard.js` 新增 `blockedSwitchResult()`；`persistSessionUserSafely()` 在 `onSessionCleared()` 抛异常、归档失败、旧凭证移除失败、新会话写入失败分支均尽力移除旧 `TOKEN_KEY`、保留 `USER_KEY`/活动指针/旧家庭数据、绝不写入新 Token、返回结构化错误；隔离恢复页可达 |
| 上传硬门禁 | `storage.js` 的 `set`/`remove`/`clear`/`schedule`/`push`/`performPush`/`hydrate`/`flushPending`/`releaseDeferredWrites` 与 `api.js` 请求拦截器、`syncAPI.uploadData`/`syncAllData`/`downloadData` 以 `isolation-blocked`、`sessionEpoch`、Token、家庭 ID 为硬条件 fail-closed；在途请求 `AbortController` 中止；响应前后复核 |
| CSP 最小权限 | `server/src/config/csp.js`：`font-src 'self' data: https://at.alicdn.com`（移除明文 HTTP 与 `fonts.gstatic.com`），`connect-src 'self' https://familyvault.app.workbuddy.host`（移除无需授权的 `www.workbuddy.cn`）；`client/vite.config.js` 新增 `enforceHttpsFontUrls()` 改写字体 URL 为 HTTPS；`script-src` 无 `unsafe-eval`/脚本 `unsafe-inline`，保留精确内联 hash |
| 新增测试 | `client/tests/session-isolation-failclosed-r37.test.mjs`（14）、`e2e/session-isolation-r37.test.mjs`（1 双标签页复合场景）；`csp-policy-r36` 增至 5 项、`session-csp-r36` 增至 10 项 |
| CI 接入 | `build-and-smoke` 新增 `e2e/session-isolation-r37.test.mjs`；Android 模拟器验收 `csp-webview` 继续校验 CSP 头、首屏与 API |
| 本地验证 | 根目录 22/22；服务端 338（336 通过、2 Linux 专属跳过、0 失败）；客户端 66/66；`session-isolation-r37` 1/1、`session-csp-r36` 10/10；`npm run build` 成功（precache 78）；`verify-client-build` `ok=true`；`staging:acceptance` 11/11 |
| 报告 | `docs/security/SESSION_ISOLATION_CSP_STAGE37.md`、`docs/ai-collaboration/SECURITY_AUDIT_STAGE37.md`；CI 最终结果以对应 Run 与 PR #2 交付评论为准，不预写 |

残余风险：`style-src 'unsafe-inline'`（P4）；字体/云存储域名变更需同步策略（P3/P4）；Android 8 WebView 兼容由 CI API 26/34/36 验证（P3）；Cookie 迁移需真机验证（P3）；iOS 无独立工程不声称验收。

## 10. 第三十八阶段：前端安全收尾与发布风险审计（2026-12-26）

| 项 | 交付/结果 |
|---|---|
| CSP 样式安全收尾 | 11 个 Vue 页面内联样式迁移为全局工具类/CSS 变量（`App.vue`、`MapPage.vue`、`InterviewPage.vue` 等）；`server/src/config/csp.js` 移除 `style-src 'unsafe-inline'`，改为 `'self'` + 档案 iframe 静态 `<style>` 精确 SHA-256 hash（无 hash/源码不一致 fail-closed）；修正 `img-src` 地图瓦片为 `webrd01..04.is.autonavi.com`；`csp-policy-r36` 5 项、`session-csp-r36` 增至 11 项、Staging/Android CSP 断言同步 |
| 跨标签页极端故障闭环 | 修复归档失败+Token 清理失败+阻断标记不可写时其他标签页继续旧会话的风险：`storage.js` 首次阻断广播、`adoptRemoteIsolationBlock()`、恢复可见/bfcache 比对；`sessionSync.js` BroadcastChannel 即时通知 + 恢复服务端复核（`authAPI.checkAuth`）；`api.js` 旧 Token 显式服务端撤销兜底；新增 `session-isolation-failclosed-r38` 5 项、`e2e/session-isolation-r38` 5 项真实双页面 |
| Token/认证传输威胁模型 | `TOKEN_STORAGE_THREAT_MODEL.md` 第 10 节：localStorage XSS、HttpOnly/Secure/SameSite 条件、CSRF/Origin、跨域 CORS、登录退出撤销、Android WebView Cookie 持久化、iOS 未来要求、双模 `AUTH_TRANSPORT` 迁移与回滚；本阶段未迁移 Cookie/未改认证架构 |
| 同步 API 完整性 | 修复 `syncAPI.uploadData`/`syncAllData` 缺失 `expectedFamilyId`/`baseVersion`、未纳入会话取消与元数据更新的问题；保留接口并加调用方扫描测试；`sync-api-integrity-r38` 6 项 + `sync-api-contract-r38` 6 项真实 HTTP |
| 依赖复核 | 7 项 `plist` High 维持 accepted（实际 plist@3.1.1；上游最新仍声明 plist ^3.x，plist@6.0.2 为 ESM；服务端生产闭包 107 包/0 安装脚本/无 plist）；未改为 fixed、未强制 override；`DEPENDENCY_SECURITY.md` 第 10 节 + dispositions reviewLog 更新 |
| 本地验证 | 根目录 22/22；服务端 344（342 通过、2 Linux 专属跳过、0 失败）；客户端 77/77；既有浏览器 E2E 13/13；`session-csp-r36` 11/11、`session-isolation-r37` 1/1、`session-isolation-r38` 5/5；构建成功 precache 78、`verify-client-build ok=true`；Staging 11/11；依赖门禁 `ok=true` |
| CI 与报告 | 新增 CI 步骤 `e2e/session-isolation-r38.test.mjs`；`docs/security/SESSION_ISOLATION_CSP_STAGE38.md`、`docs/ai-collaboration/SECURITY_AUDIT_STAGE38.md`、`RELEASE_OPERATIONS_RUNBOOK.md` 第 30 节；Linux/Windows/Node 24/26、Docker、Android API 26/34/36 结果以提交后 CI Run 与 PR #2 交付评论为准，不预写 |

残余风险：`localStorage` Token 同源 XSS 可读（中，P3 接受，需按威胁模型第 10 节迁移 Cookie）；Build 工具链 7 项 plist High 仅开发/CI 暴露（低）；Android WebView 兼容与 Cookie 持久化待 CI/真机验证；iOS 无工程不声称验收；极端故障在完全离线且所有跨标签页消息丢失时服务端撤销可能延迟（低）。

## 11. 第三十九阶段：401 认证竞态修复与全仓库安全审计（2026-12-26）

| 项 | 交付/结果 |
|---|---|
| 401 认证竞态修复 | `api.js` 请求绑定 Token + `sessionEpoch`，按登录/注册、退出、显式旧 Token 撤销、认证检查、普通业务分别设计 401 规则；仅当前活动会话的 401 执行清理/归档/fail-closed；迟到成功响应拒绝为 `session-invalidated`；`logout()` 当前 Token 变更后跳过清理；`checkAuth` 旧 401/旧 200 返回当前真实会话状态 |
| API 身份绑定审计 | `dataAPI.getAll()` 替换 `AboutPage.vue` 直接 `fetch('/api/data')`；`services/api.js` 统一复用 `apiRequest`（`/api/geo` 公共、`interviewApi`/`uploadApi` 无调用方保留）；`syncAPI.downloadData()` 元数据写入失败返回 `meta-write-failed`；`syncAPI` 捕获 `session-invalidated` |
| 跨标签页与旧 Token 撤销 | `storage.js` 新增 `onlineHooks`，`sessionSync.js` + `router` 在恢复联网且阻断态残留 Token 时自动显式撤销；网络异常/清理失败保持清晰可恢复阻断态；r38 休眠/刷新/广播与 r39 网络重试、旧 logout 竞态回归通过 |
| 新增测试 | `client/tests/auth-401-session-race-r39.test.mjs` 16 项（真实 Axios + 真实 HTTP 可控服务），覆盖任务书 10 类场景 + 6 项附加回归；客户端合计 93 |
| 依赖与 CSP 持续复核 | 7 项 `plist` High 维持 accepted（实际 `plist@3.1.1`，上游仍要求 ^3.x，无兼容修复）；`DEPENDENCY_SECURITY.md` 第 11 节 + dispositions `reviewLog`；CSP 策略 5/5、严格样式 E2E 11/11；页面仅 9 处合法 CSS 变量 `:style`（8 个 `--fv-avatar-bg` + 1 个 `--fv-sheet-height`），无静态内联 style |
| 本地验证 | 根目录 22/22；服务端 344（342 通过、2 Linux 专属跳过、0 失败）；客户端 93/93；既有 E2E 13/13；session-csp-r36 11/11、session-isolation-r37 1/1、session-isolation-r38 5/5；构建 precache 78 且 `verify-client-build ok=true`；Staging 11/11；依赖门禁 `ok=true` |
| 报告 | `docs/security/SESSION_AUTH_RACE_STAGE39.md`、`docs/ai-collaboration/SECURITY_AUDIT_STAGE39.md`、`docs/RELEASE_OPERATIONS_RUNBOOK.md` 第 31 节；CI 最终结果以提交后对应 Run 与 PR #2 交付评论为准，不预写 |

残余风险：localStorage Token XSS 可读（中，接受，待 `AUTH_TRANSPORT=both`）；离线窗口残留旧 Token 撤销延迟（低）；`plist` 构建链 High（低，非运行面）；Android 验收未覆盖 401 竞态/休眠恢复（低）；`services/api.js` 历史接口无调用方（低）；iOS 无工程（中，范围外）。

## 12. 第四十阶段：认证凭证安全升级、Cookie 双轨方案验证与跨平台安全验收（2026-12-26）

| 项 | 交付/结果 |
|---|---|
| 认证架构评估 | 新增 `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md`：Bearer / HttpOnly Cookie / 双轨三方案 × 8 维对比（XSS、CSRF、撤销、多标签页、桌面、Android WebView、iOS、实施/回滚成本），结论为生产默认保持 Bearer，双轨作为唯一迁移路径，Cookie 仅作为最终态 |
| Cookie 安全机制 | 新增 `server/src/config/authTransport.js` 与 `server/src/middleware/auth.js`：`__Host-fv_session`（HttpOnly/Secure/SameSite=Lax/Path=/ 无 Domain/Max-Age=604800）+ `__Host-fv_csrf`（非 HttpOnly 双提交）；Origin 白名单 + CSRF 常量时间校验（不依赖 SameSite）；CORS 按模式启用 credentials 与允许头；`cookie`/`both` 生产需 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`，非法配置 fail-closed |
| 双轨原型 | `routes/auth.js` 守卫支持 `bearer`/`cookie`/`both`：Cookie 失败 401 不降级、Bearer/Cookie 冲突 401 不静默选择、登录/注册 `no-store`、`cookie` 不返回 JWT、退出强制 Origin+CSRF 并撤销+清 Cookie、`X-Session-Tag` 防旧标签页误撤销；保留 HS256/`iss`/`aud`/`sid` 与 `auth_sessions` 撤销 |
| 客户端适配 | 新增 `client/src/utils/authTransport.js`；`api.js`/`storage.js` 按模式发送 Bearer 或仅 Cookie+CSRF；Cookie 模式 localStorage 仅存非凭据标记 `cookie-session:<tag>` 与 CSRF 令牌；保留 r39 401 归属与归档阻断逻辑 |
| 新增测试 | `server/tests/auth-cookie-security-r40.test.mjs` 9 项（真实 Express+sql.js+HTTP+Cookie Jar）、`client/tests/auth-transport-r40.test.mjs` 7 项（真实 Node HTTP+Axios 拦截器）；服务端合计 353（351 通过、2 Linux 专属跳过）、客户端合计 100 |
| 跨平台状态 | 协议层与 Android WebView UA 模拟通过；真实桌面浏览器 Cookie E2E、Android WebView 设备级、Android Chrome、macOS 实机、iOS 均未验证并如实标记；`scripts/android-emulator-acceptance.mjs` 保持默认 Bearer，`cookie-session-webview` 列入第四十一阶段 |
| 回滚方案 | `AUTH_TRANSPORT=bearer` 一键恢复旧客户端兼容；残留 Cookie 被忽略或经会话撤销/7 天过期失效；不改表结构不换 SQLite/sql.js；配置错误 fail-closed；不导致已有用户被登出或数据不可访问 |
| 本地验证 | 根目录 22/22；服务端 353（351 通过/2 跳过/0 失败）；客户端 100/100；浏览器 E2E 6/6+1/1+6/6+11/11+1/1+5/5；构建 precache 78 且 `verify-client-build ok=true`；Staging 11/11；升级 6/6；依赖门禁 `ok=true`（26=19 fixed+7 accepted） |
| 报告 | `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md`、`docs/ai-collaboration/SECURITY_AUDIT_STAGE40.md`、`docs/RELEASE_OPERATIONS_RUNBOOK.md` 第 32 节、`TOKEN_STORAGE_THREAT_MODEL.md` 第 11 节、`server/.env.example`；CI 最终结果以提交后对应 Run 与 PR #2 交付评论为准，不预写 |

残余风险：Cookie 模式设备级（Android WebView 模拟器/真机、Android Chrome、macOS、iOS）未验收（中，生产门禁保护）；`both` 过渡期客户端仍保存 JWT（中，过渡）；Cookie 模式桌面浏览器 E2E 未执行（中）；`mediaAPI` multipart 与 Service Worker 离线恢复下 Cookie 行为未专项覆盖（低）；`plist` 7 项 High 维持 accepted（低，非运行面）。
