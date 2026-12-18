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
