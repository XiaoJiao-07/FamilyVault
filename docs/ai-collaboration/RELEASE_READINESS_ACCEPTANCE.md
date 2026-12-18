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
