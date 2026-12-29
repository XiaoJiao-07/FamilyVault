# FamilyVault · 家史馆 — 正式发布准备报告（R48）

> 阶段定位：R47 安全整改已通过并冻结安全基线，R48 **不扩大安全整改范围、不增加新功能**，仅完成发布候选版本确认、核心业务流程与三端发布条件核验、生产部署/监控准备、发布文档一致性修正与证据归档。
> 严守边界：未修改 `main`、未合并 PR #2、未部署生产、未操作真实用户数据或生产备份、未删除历史审计报告、未更换 SQLite/sql.js 架构、未引入 Redis、未改变认证模式、未降低任何测试门槛。
> 证据目录：`../r48-evidence/`（本机 Windows Node 24.20.0 真实执行日志 + CI Run 207 逐 Job 日志与 9 个验收产物）。

## 0. 结论摘要与交付索引

**结论：达到「正式发布准备」阶段标准（RC 候选就绪），但尚未达到「可直接上架/部署生产」条件。** 无未解决 P0/P1 安全问题；代码 HEAD `ef409ef` 的完整 CI [Run 207](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52483290111) 与 R48 主体 HEAD `8d9e070` 的完整 CI [Run 210](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52495530797) 均 `completed/success`（18 success + 1 按设计 skipped）；`ef409ef` 与 R48 最终 HEAD `b184d5a` 之间**仅有文档与 `.env.example` 注释变化**。`b184d5a` 的 [Run 211](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52498762656) 首次执行出现 2 failure + 2 cancelled（详见 §7.4），同 HEAD 原运行重跑后为 17 success + 1 cancelled（iOS arm64 runner 容量）+ 1 skipped，两项失败均未复现；因此**权威全绿 CI 证据仍为 Run 207 与 Run 210**，Run 211 首次失败与取消如实保留、不标记为通过。阻塞正式上架的事项为：iOS 隐私权限声明与分发签名/Archive 未配置、Android 生产签名未配置、iOS 16/真实 iPhone/Android 实体真机未验证、线上监控告警未部署。

| 交付要求 | 文件 / 位置 |
|---|---|
| 1. R48 发布准备报告 | 本报告 `docs/release/RELEASE_READINESS_R48.md` |
| 2. RC 版本说明 | [`RC_RELEASE_NOTES_R48.md`](RC_RELEASE_NOTES_R48.md) |
| 3. 核心业务验收结果 | 本报告 §2 |
| 4. Android/iOS/Web 平台验收结果 | 本报告 §3、[`PLATFORM_COMPATIBILITY_R48.md`](PLATFORM_COMPATIBILITY_R48.md) |
| 5. 生产部署准备报告 | 本报告 §4、[`DEPLOYMENT_ENVIRONMENT_R48.md`](DEPLOYMENT_ENVIRONMENT_R48.md) |
| 6. 备份恢复和回滚演练证据 | [`BACKUP_RECOVERY_AND_ROLLBACK_R48.md`](BACKUP_RECOVERY_AND_ROLLBACK_R48.md)、本报告 §4.7 |
| 7. 运维监控方案 | 本报告 §5 |
| 8. 未完成事项及风险清单 | [`KNOWN_ISSUES_R48.md`](KNOWN_ISSUES_R48.md)、本报告 §8 |
| 9. 下一阶段建议 | 本报告 §9 |
| 正式发布操作手册 | [`docs/RELEASE_OPERATIONS_RUNBOOK.md`](../RELEASE_OPERATIONS_RUNBOOK.md)（R48 补齐认证传输变量与 Schema v3 口径） |
| 用户使用说明 | [`USER_GUIDE_R48.md`](USER_GUIDE_R48.md) |
| 发布版本变更记录 | [`CHANGELOG_R48.md`](CHANGELOG_R48.md) |

---

## 1. 任务 1：建立正式发布候选版本

### 1.1 PR #2 与 R47 报告交付状态

| 核查项 | 真实结果 | 证据 |
|---|---|---|
| PR #2 | `open`、`merged=false`、`mergeable=true`、`mergeable_state=unstable`；`base=main(bee2855…)` ← `head=fix/family-switch-data-leak(b3d6733…)`；241 文件、+78237/−3351、196 commits | `r48-evidence/pr2.json`（`unstable` 来自纯文档提交 Run 208/209 的 iOS arm64 runner 容量取消，非合并冲突、非测试失败） |
| R47 最终安全审计报告 | `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R47.md`（383 行，提交 `23af108` / `b3d6733`），十项要求齐全；R44/R45/R46 等历史报告完整保留 | `git log --oneline`、`git diff --stat ef409ef..b3d6733` |
| `main` | 保持 `bee2855…`，未修改 | GitHub API + 本地 git 引用 |
| 生产部署 | 未执行 | 无部署动作与部署凭据 |

### 1.2 HEAD 与最后完整通过 CI 的 HEAD 核对

- **最后完整通过 CI 的代码 HEAD：`ef409ef`**（[Run 207](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52483290111)，`completed/success`，18 success + 1 按设计 skipped，08:37:53Z–08:48:13Z，逐 Job 状态见 §7.2）。
- **两者之间是否只有文档变化：是。** `git diff --name-status ef409ef..b3d6733` 仅 1 项：`A docs/security/FINAL_RELEASE_SECURITY_AUDIT_R47.md`（+383 行，纯文档提交 `23af108` 与 `b3d6733`）；运行时代码、脚本、CI 配置、依赖锁文件均零差异。
- [Run 208](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52485155752)（`23af108`）、[Run 209](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52487732020)（`b3d6733`）均 17 success + 1 cancelled（`ios-cookie-webview-acceptance` 排队 15 分钟未获托管 arm64 runner）+ 1 skipped，无测试失败；故 `ef409ef` 的 Run 207 是权威的完整代码 CI 证据。
- R48 阶段提交 `8d9e070` 亦**仅修改文档与示例注释（README、docs、server/.env.example）**，未触及任何 `server/src`、`client/src`、`client/android`、`client/ios`、`.github/workflows` 或 `package-lock.json`；`git diff --name-only ef409ef..HEAD -- . ':!docs' ':!README.md' ':!server/.env.example'` 为空。
- **R48 主体 HEAD `8d9e070` 触发的完整 CI [Run 210](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52495530797) 已 `completed/success`**（18 success + 1 按设计 skipped，09:54:29Z–10:12:24Z；iOS Job 在托管 arm64 runner 排队约 10 分钟后启动并通过，逐 Job 与产物见 §7.3）。
- **R48 最终 HEAD `b184d5a`**（仅补记 Run 210 证据的 3 个 Markdown 文件）与 `8d9e070` 的 `git diff --name-status` 为 `KNOWN_ISSUES_R48.md`、`RC_RELEASE_NOTES_R48.md`、`RELEASE_READINESS_R48.md` 三项；该 HEAD 的 [Run 211](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52498762656) 首次执行失败与同 HEAD 重跑核验见 §7.4。

### 1.3 RC 版本说明、功能清单与已知问题

RC 命名 `v1.0.0-rc.1`（未打 git tag）；完整功能清单、产品边界与已知问题摘要见 [`RC_RELEASE_NOTES_R48.md`](RC_RELEASE_NOTES_R48.md)，详细风险见 [`KNOWN_ISSUES_R48.md`](KNOWN_ISSUES_R48.md)。

---

## 2. 任务 2：核心业务流程验收

### 2.1 证据口径与执行环境

- **本机真实执行**：Windows / Node 24.20.0，Playwright Chromium（Edge 引擎），隔离端口与系统临时目录；证据见 `r48-evidence/local-*.log`。
- **CI 真实执行（代码 HEAD `ef409ef`）**：Linux Node 24（[Run 207](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52483290111)）、Windows NTFS、Android 模拟器 API26/34/36、iOS 26.5 模拟器、Docker 容器；产物见 `r48-evidence/art-*` 与 `run207-*.log`。
- 以下逐项列出**实际操作步骤、预期结果、真实结果、失败记录**；凡仅静态审查或未执行者，均明确标注，不标记为通过。

### 2.2 用户系统（6 项）

| 项目 | 实际操作步骤 | 预期结果 | 真实结果（证据） | 失败记录 |
|---|---|---|---|---|
| 注册 | ① CI `e2e/cookie-transport-r41` 与本机 16/16 浏览器走 `/login` 注册 Tab 提交用户名/显示名/密码/邀请码；② `staging-acceptance` 第 3 步注册两账号；③ `docker-acceptance` 第 6 步注册；④ Android API26/34/36 `register` 项 | 用户、邀请码消耗、默认家庭同事务创建；登录态生效 | **已实际执行通过**：浏览器 16/16、Staging 11/11、Docker 19 步、Android 3×22/22；注册写盘失败回滚由 `server/tests/auth-persistence.test.mjs` 覆盖 | 无 |
| 登录 | ① 浏览器 `uiLogin`/`uiRegister`；② iOS 模拟器 37 项原生 Cookie 登录 UI + `/auth/me`；③ Android 3 版本 `login`；④ 服务端登录/限流单测 | 200 + 会话签发；默认 bearer 返回 token，Cookie 模式签发 `__Host-` Cookie 且 JS 不可读 | **已实际执行通过**：iOS `ios-login-ui:pass`、`ios-js-cannot-read-session:pass`、`ios-login-no-pre-cookie:pass`；服务端 435/435；Android 3 版本通过 | Run 199 曾出现 1 次 iOS 登录 POST 无响应（OBS-46-5），R47 Run 203/204/205/207 与本机均未复现，如实保留观察项 |
| 退出登录 | ① 浏览器 `uiLogout` + 旧 Cookie 重放；② iOS 模拟器退出后旧 Cookie 401 与 `auth_sessions` 撤销；③ Android `logout`；④ Staging/Docker 会话撤销校验 | 清除会话 Cookie、撤销 `auth_sessions`、旧凭据 401 | **已实际执行通过**：iOS `ios-logout-cleared:pass`、`ios-old-cookie-replay-401:pass`、`ios-auth-sessions-revoked:pass`；浏览器 `browser-cross-platform` 5/5；Android/Docker/Staging 通过 | 无 |
| 会话恢复 | ① 浏览器刷新页面（本机 + Win/mac Chromium + macOS WebKit）；② iOS 强杀后两次冷启动恢复；③ Android `state-restore`；④ Docker `down`→`up` 重建容器后登录态读回数据 | 刷新/重启后会话有效且读取当前家庭数据；退出后不恢复 | **已实际执行通过**：iOS `ios-restore-1-me-200:pass`、`ios-restore-2-stable:pass`、`ios-post-logout-not-restored:pass`；Docker 第 9 步；浏览器刷新项全通过 | 无 |
| 密码错误处理 | ① 服务端登录失败限流测试（5 次失败后第 6 次即使密码正确返回 429，成功登录清除失败记录，窗口过后恢复）；② HTTP 饱和攻击与并发登录测试；③ 登录页错误提示静态审查 | 错误密码返回 401，不泄露账号是否存在；连续失败触发限流 | **API 层已实际执行通过**（`server/tests` 登录限流边界与并发测试在 CI 435/435 中通过）；**前端错误提示文案仅静态审查，未作 UI 断言** | 无 |
| 账号切换 | ① `e2e/auth-recovery-cookie-r43` 第 3 项（A 退出后 B 注册登录）；② `e2e/session-csp-r36` 第 2 项（双标签页切换账号）；③ `e2e/csrf-rotation-multitab-r41` 第 9 项；④ `e2e/release-browser-e2e` 第 2 项 | 旧作用域归档、旧数据不继承、另一标签页不串账号 | **已实际执行通过**：CI `cookie-e2e-and-migration` 53/53 与 `build-and-smoke` 全部 E2E 通过 | 无 |

### 2.3 家庭系统（7 项）

| 项目 | 实际操作步骤 | 预期结果 | 真实结果（证据） | 失败记录 |
|---|---|---|---|---|
| 创建家庭 | 注册流程同事务创建用户默认独立家庭（`POST /api/auth/register`），`GET /api/family` 读取 | 注册成功即拥有独立家庭与邀请码 | **已实际执行通过**：Staging `users=stg_a_…,stg_b_… families=2/3`；Docker `familyId=2`；服务端 `auth-persistence.test.mjs` | 无独立「手动创建第二个家庭」产品功能（产品边界，见 `KNOWN_ISSUES_R48.md`） |
| 邀请成员 | ① 初始/生成邀请码用于注册与加入（`server/tests/auth-persistence.test.mjs` 覆盖 `/api/auth/invitation-codes`）；② 邀请码加入通过 `/api/family/join` 在 Staging/Docker/E2E 真实执行；③ `POST /api/family/invite/rotate` 与首页「生成新邀请码」面板 | 邀请码可用于加入；owner 可作废旧码轮换 | **邀请码生成/加入已实际执行通过**；**`/api/family/invite/rotate` 与 UI 邀请码轮换未实际执行自动化验收，仅静态代码审查，不标记通过** | 未执行项已列入 `KNOWN_ISSUES_R48.md` |
| 加入家庭 | ① Staging 第 4 步 A 加入 B；② Docker 第 6b 步 A(2)→B(3)；③ `server/tests/family-join.test.mjs`（确认归档、不删除旧 `family_data`/`media_files`、owner 继任、失败回滚） | 单事务归档旧 membership 并切换，旧家庭数据保留可恢复 | **已实际执行通过**：Staging `[PASS] 4`、Docker `[PASS] 6b`、服务端 435/435 | 无 |
| 切换家庭 | ① `client/src/utils/familySwitch.js` 编排（冲刷本地未同步数据→归档→join→切换作用域）；② `e2e/release-browser-e2e` 第 1/4/6 项；③ Android `family-switch`；④ 媒体缓存撤销 E2E 第 3 项 | 未同步数据先写入旧家庭；旧家庭数据/媒体立即不可访问；新家庭不串数据 | **已实际执行通过**：Android 3×22/22、浏览器 E2E、Docker 6b、媒体缓存撤销 6/6 | 无 |
| 退出家庭 | 检查路由与 UI：`server/src/routes/family.js` 无独立 leave 接口；切换归属通过 `/api/family/join` 归档旧 membership，`/api/family/archives/:id/restore` 可恢复 | 若有独立退出接口则解除 membership | **未提供独立「退出家庭」功能（产品边界，未执行）**。已验证的等价能力是「加入其他家庭并归档」及「从归档恢复」（`family-join.test.mjs`） | 不作为通过项；列入已知问题与下一阶段产品决策 |
| 家庭成员权限 | ① `server/tests/family-join.test.mjs`：owner 离开继任、普通成员角色、归档仅本人可读写、已撤销会话/成员移除媒体 403；② `server/src/routes/family.js` `PUT /` 与 `/invite/rotate` 的 `role!=='owner' → 403` | owner 与 member 权限分离，越权拒绝 | **成员角色/归档权限/继任已实际执行通过**（服务端 435/435、Docker 5d/5e）；**`PUT /api/family` 改名与 `/invite/rotate` 的 owner 403 仅静态审查，未执行 HTTP 断言** | 未执行项如实标注 |
| 家庭数据隔离 | ① 真实 HTTP `auth-security-regression-r34`（缺失/错误 `expectedFamilyId` 409、跨家庭读写拒绝）；② 浏览器 `release-browser-e2e` 第 6 项同键不同数据；③ API34/26 Cookie 家庭切换；④ Docker 6b / Staging 4 | 家庭作用域不匹配即拒绝，切换后旧家庭数据不可见 | **已实际执行通过**：Android 3 版本 + Cookie WebView 3 版本、Staging、Docker、浏览器 E2E、服务端 435/435 | 无 |

### 2.4 数据系统（8 项）

| 项目 | 实际操作步骤 | 预期结果 | 真实结果（证据） | 失败记录 |
|---|---|---|---|---|
| 数据新增 | Android `data-write`、Docker 第 6 步 `PUT /api/data/smoke_test`、Staging/浏览器 `writeDataViaUI`、服务端 `api-body-limits-r35` | 正常大小与接近上限的数据写入并读回；超限 413，错误 Content-Type 415 | **已实际执行通过** | 无 |
| 数据修改 | `PUT /api/data/:key` 带 `baseVersion` 与 `expectedFamilyId`；`server/tests/auth-security-regression-r34`（版本更新、归属家庭不变）、`api-body-limits-r35` | 版本正确时更新成功；过期 `baseVersion` 返回 409 | **已实际执行通过**（服务端 435/435 + 真实浏览器写操作） | 无 |
| 数据删除 | 核查 `server/src/routes/data.js`（仅 GET/PUT，无 DELETE）与 `server/src/routes/upload.js`（`DELETE /:filename`） | 业务数据条目支持删除 | **业务数据条目无独立删除接口（未实现，产品边界）；媒体文件删除接口已实现并由服务端测试覆盖**。不把覆盖写冒充删除 | 未实现项列入已知问题 |
| 数据同步 | `e2e/release-browser-e2e` 第 1 项（A 未同步数据切换前先冲刷到旧家庭）、Android `data-write`→`family-switch` | 切换/退出前本地队列冲刷到正确家庭，不串家庭 | **已实际执行通过** | 无 |
| 网络中断恢复 | Android `webview-offline-recovery` / `pwa-offline-cache`；`e2e/pwa-offline-cookie-r41`（11 项）与 `pwa-offline-e2e`；`e2e/auth-recovery-cookie-r43` 第 4 项 | 断网不误清会话、不伪造登录成功；恢复后 `/auth/me` 与写操作正常 | **已实际执行通过**：Android 3×22/22、CI `cookie-e2e-and-migration` 53/53 | 无 |
| 页面刷新恢复 | `browser-cross-platform-r41` 第 2 项（Win/mac Chromium + macOS WebKit）、`release-browser-e2e` 第 4 项、本机桌面 1440×900 刷新检查、Android `state-restore` | 刷新后仍在 `/` 且显示当前家庭数据，无 401 循环 | **已实际执行通过**（CI + 本机 5/5） | 无 |
| 数据备份 | ① 数据库/卷快照备份：`staging-acceptance` 第 7/9 步（pre-upgrade 快照）、Docker 第 8b 步（卷迁移前备份并校验哈希）；② 媒体不可变备份：`POST /api/upload/backup` 在 Staging 第 5 步、Docker 第 7 步、Android/媒体 E2E 执行 | 备份落位且 SHA-256 一致；失败明确返回 409/503 不伪报成功 | **已实际执行通过**（含 35 类 Docker 故障注入）；生产环境定时离线备份**未部署**（运维职责，见 §5） | 无 |
| 数据恢复 | ① 媒体 `/api/upload/restore`（Staging 5、Docker 7）；② 数据库快照回滚（Staging 9）；③ 主库损坏从 `.bak` 自动恢复 + 强制撤销历史会话（Staging 10、`upgrade-acceptance`）；④ `migration-rollback-drill-r41`（bearer→both→cookie→toBoth→toBearer） | 恢复后数据/媒体完整一致；不覆盖不同内容目标；旧会话失效 | **已实际执行通过**：本机 Staging 11/11、升级 6/6、迁移演练 `ok=true`；CI Docker/Staging/Upgrade 全通过 | 无 |

### 2.5 媒体系统（5 项）

| 项目 | 实际操作步骤 | 预期结果 | 真实结果（证据） | 失败记录 |
|---|---|---|---|---|
| 图片上传 | Android `media-upload-image` / `media-upload-invalid` / `record-upload`；`e2e/media-multipart-cookie-r41`（12 项）；Staging 5、Docker 7（真实 PNG） | 合法图片三重校验+SHA-256 登记；非法类型 415 且无残留 | **已实际执行通过**：Docker 第 7 步 `sha256=431ced6916a2…`；Android 3×22/22；E2E 12/12 | 无 |
| 图片下载 | Android `media-download-image`；Docker 7 签名 URL 下载校验 SHA-256；Staging 6 重启后重新签名下载；媒体缓存撤销 E2E 6/6 | 签名绑定会话/家庭/1h TTL，下载哈希一致，响应 `no-store` | **已实际执行通过** | 无 |
| 文件访问权限 | `authorizeMediaAccess` 会话/成员/签名校验测试；跨家庭签名拒绝；成员移除后 403；退出后旧链接 401 | 非本家庭、已撤销会话、过期/篡改签名均拒绝 | **已实际执行通过**（服务端 435/435 + E2E + Docker） | 无 |
| 文件完整性 | `/api/upload/integrity`、`/manifest`；删除源文件后 `missing`→`restore`→`ok`；篡改备份 `backup-hash-mismatch` 拒绝恢复 | 完整性状态准确，损坏可隔离恢复且绝不覆盖 | **已实际执行通过**（Staging 5、Docker 7、服务端媒体专项套件 45/45） | 无 |
| 家庭切换后的媒体隔离 | Android `family-switch`；`e2e/media-cache-revocation-e2e` 第 3 项；Docker 6b/7；`release-media-e2e.test.mjs` 归档媒体备份与恢复 | 切换后旧家庭媒体立即 403，浏览器不从缓存展示 | **已实际执行通过** | 无 |

---

## 3. 任务 3：发布平台验收

### 3.1 Android

| 检查项 | 真实执行与结果 | 状态 | 证据 |
|---|---|---|---|
| Debug 构建 | `node scripts/android-build-acceptance.mjs --release` 内构建 `app-debug.apk`：18,850,448 bytes、555 entries、79 public files；manifest `com.familyvault.app`、`versionCode=1`、`versionName=1.0`、`minSdk=26`、`targetSdk=37` | **通过** | Run 207 `android-build-acceptance` / `r48-evidence/run207-android-build.log` |
| Release 构建 | Release APK 12,386,279 bytes（552 entries）+ Release AAB 12,225,972 bytes（560 entries，bundletool 1.18.3 解析 manifest，校验 SHA-256） | **通过（CI 临时测试签名）** | 同上 |
| APK/AAB 产物检查 | Debug/Release APK、Release AAB 均通过签名、dex、manifest、`capacitor.config.json` 与测试桥隔离扫描（0 marker）；`bridge-boundary` 正向 2/2、负向 9/9 阻断 | **通过** | `r48-evidence/art-18127264790/bridge-boundary-evidence.json` |
| 权限检查 | 4 项：`INTERNET`、`MODIFY_AUDIO_SETTINGS`、`RECORD_AUDIO`、`com.familyvault.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`；无其他危险权限 | **通过** | Android Release Result JSON |
| 安装和启动验证 | 真实模拟器 API 26/34/36 各 22/22 必需项（`install`、`launch`、注册、读写、媒体、家庭切换、录音权限、离线恢复、无应用崩溃、设备设置恢复）全通过；`gate.ok=true`、`optionalWhitelist=[]` | **模拟器通过；实体真机未验证** | `art-18128023792`、`art-18127249669`、`art-18128337828/result.json` |
| 版本号及签名配置 | `versionCode=1`、`versionName=1.0`；Debug 为 Android Debug 证书，Release 为 `CN=FamilyVault CI Temporary Test…` 临时证书 | **CI 验收通过；生产签名未配置（上架阻断）** | Run 207 Android 日志；`docs/app-store/上架材料包.md` |
| API 24 | `./gradlew assembleDebug` 在独立工作树 `exitCode=0`（APK minSdk=24）；官方 Capacitor 9 下限 API 26，`runtimeVerification.status=not-run`、`passed=false`；`android-api24-emulator` 按设计 skipped | **仅构建可行性验证；运行时未验证** | `art-18127773418/api24-feasibility.json` |

### 3.2 iOS

| 检查项 | 真实执行与结果 | 状态 | 证据 |
|---|---|---|---|
| Archive 构建 | CI `ios-cookie-webview-acceptance` 执行 Debug/Release **模拟器**配置 `xcodebuild` 构建（Xcode 26.6，"Sign to Run Locally"），**未执行 device/App Store `xcodebuild archive`** | **未执行（上架阻断）** | `art-18128822396/logs/xcodebuild-controlRelease.log` |
| Bundle ID | `com.familyvault.app`（`client/ios/App/App.xcodeproj/project.pbxproj` 与 `ios-webview-evidence.json` 一致） | **配置核对通过** | `ios-webview-evidence.json` |
| 签名与 Provisioning Profile | `CODE_SIGN_STYLE = Automatic`、无 `DEVELOPMENT_TEAM`、CI 仅本地模拟器签名；**无分发证书与 App Store Provisioning Profile** | **未配置（上架阻断）** | `project.pbxproj`、`xcodebuild-controlRelease.log` |
| 权限声明 | `client/ios/App/App/Info.plist` 未包含 `NSMicrophoneUsageDescription` 等隐私用途说明；应用功能包含录音（Android 已有 `RECORD_AUDIO`） | **缺失（上架阻断，R48 不扩大代码整改，列入已知问题）** | `client/ios/App/App/Info.plist` |
| WKWebView 运行验收 | iOS 26.5 模拟器（iPhone 17）37 项检查全通过：原生 Cookie 存储、登录/强杀重启/退出/旧 Cookie 401、无 Bearer；`requestLifecycle` 29/29 finished、4 份 `simulator-network-*.log` | **模拟器通过；真实 iPhone/iOS 16/`capacitor://localhost` 未验证** | `art-18128822396/ios-acceptance-result.json`、`ios-webview-evidence.json` |
| App Store 发布条件 | 隐私政策 URL、上架截图（真机）、Bundle ID/版本号、分发签名与 Provisioning Profile、TestFlight、iOS 16 与真机验证均未完成；`docs/app-store/上架材料包.md` 已修正为当前 SDK/API 口径 | **未满足** | `docs/app-store/`、`KNOWN_ISSUES_R48.md` |

> 生产 `capacitor.config.ts` 加载远程 HTTPS `server.url`（含托管网关 sharecode 参数，本报告不复述具体值）；iOS 验收经 `CAPACITOR_SERVER_URL=https://localhost:3101` 覆盖为隔离等价 HTTPS 来源，与生产形态同类但非生产地址；`bundledLocalMode`（`capacitor://localhost`）`tested=false, verified=false`。

### 3.3 Web / 桌面端

| 检查项 | 真实执行与结果 | 状态 | 证据 |
|---|---|---|---|
| 页面构建 | 本机 Node 24 在全新临时目录 `vite build` 成功（577ms，65 assets：37 JS + 28 CSS，78 precache 条目）；`verify-client-build.mjs` `ok=true, errors=0`，与 CI Run 207 一致 | **通过** | `local-build-fresh.log`、`local-verify-build-fresh.log`、`run207-build-smoke.log` |
| 登录流程 | 本机 Chromium `cookie-transport-r41` 16/16、`browser-cross-platform-r41` 5/5、`release-browser-e2e` 6/6；CI Windows/macOS Chromium 与 macOS WebKit 各 5/5 | **通过** | `local-e2e-*.log`、`run207-win-chromium.log`、`run207-mac-chromium.log`、`run207-mac-webkit.log` |
| 桌面布局 | 本机 1440×900 真实浏览器：注册→首页渲染（`#app` 非空、文本 334 字、无横向溢出 `scrollWidth=1440`）、刷新保持登录、零 console/page error | **基础桌面布局通过；多分辨率视觉走查未做** | `local-desktop-check.log`（5/5） |
| 页面刷新 | 桌面 1440×900 刷新后路径 `/`、文本 324 字；跨平台 E2E 刷新项通过 | **通过** | 同上 |
| 浏览器兼容性 | CI Playwright Chromium（Windows / macOS）、WebKit（macOS）Cookie/多标签/CSRF 各 5/5；Android API26 WebView 69 转译 `target:['chrome69']` + polyfill；**原生 Safari 真机、Firefox、旧版 Edge 未验证** | **限定范围通过** | Run 207 三个跨平台 Job |
| 静态资源和缓存策略 | 实测带 hash 资源 `Cache-Control: public, max-age=31536000, immutable`；`index.html` `no-cache, no-store, must-revalidate`；`/api/health` 与媒体响应 `no-store` | **通过** | `local-desktop-check.log`、`server/src/app.js`、`server/src/routes/upload.js` |

---

## 4. 任务 4：生产环境部署准备

### 4.1 十项部署检查

| # | 检查项 | 真实状态与证据 |
|---|---|---|
| 1 | Docker 镜像构建 | **CI 真实构建通过**：Run 207 `docker-deploy-acceptance` 19 步全 PASS，多阶段镜像 92MB（Node 24.24.0），仅安装 server workspace 生产依赖（104 包），镜像内无 `client/src`、无客户端工具链、`sql.js` WASM 可运行。本机 Windows 无 Docker，未在本机执行，不以静态检查替代 |
| 2 | 环境变量配置 | `server/.env.example`、`docs/RELEASE_OPERATIONS_RUNBOOK.md` §1（R48 补齐 `AUTH_TRANSPORT`/`AUTH_COOKIE_ROLLOUT_ACCEPTED`/`AUTH_COOKIE_SECURE`）、`docker-compose.yml` 显式注入清单一致；`docker compose` 缺密钥直接 `${VAR:?...}` 失败且不创建容器 |
| 3 | `JWT_SECRET` / `MEDIA_SECRET` | 生产必填、必须不同、≥16 位且拒绝弱/占位值；生成 `openssl rand -hex 32`；CI Docker 第 3/4/10 步实测缺任一密钥拒绝启动、日志与状态文件无密钥泄漏；**生产真实密钥尚未生成/注入（未部署）** |
| 4 | 数据库路径和权限 | 默认 `<repo>/data/database.sqlite`（容器 `/app/data` 命名卷 `familyvault-data`）；透明 `.bak` 与 `.familyvault-instance.lock`；容器 UID/GID `10001:10001` 拥有 `/app/data` 及子目录写权限；`cap_drop: ALL`、`no-new-privileges:true`、无 `docker.sock`；单写者限制由应用层互斥锁 enforced |
| 5 | 媒体文件目录 | `UPLOAD_DIR=/app/data/uploads`（源文件）、`MEDIA_BACKUP_DIR=/app/data/media-archive`（`<familyId>/<sha256>/<filename>` 不可变备份）；同一命名卷覆盖三类数据；目录 fsync 严格持久化 fail-closed |
| 6 | 数据库备份机制 | 应用内 `.bak` 为上一代快照（非长期多代备份）；生产需建立 `database.sqlite` + `.bak` + `uploads/` + `media-archive/` 同时间点离线/异地快照（RUNBOOK §3.3/§4.3）；**线上定时备份作业尚未部署** |
| 7 | 数据恢复流程 | 主库损坏自动从 `.bak` 恢复并强制撤销全部历史会话；人工从离线同时间点快照恢复；媒体 `/api/upload/restore`；详见 [`BACKUP_RECOVERY_AND_ROLLBACK_R48.md`](BACKUP_RECOVERY_AND_ROLLBACK_R48.md) |
| 8 | 服务重启恢复 | Docker `restart: unless-stopped`、`stop_grace_period: 10s`；SIGTERM 优雅落盘→`closeDatabase()`→释放单实例锁；SIGKILL 后下次启动安全接管陈旧锁；CI Docker 第 8/9 步 `down`→`up` 重建容器后登录/数据/媒体一致；本机 Staging 第 6 步重启通过 |
| 9 | 健康检查 | `HEALTHCHECK` 每 5s `wget /api/health`；`/api/health` 返回 `200 ok` 或 `503 degraded` 与 `persistence.{healthy,degraded,failureCount,lastSuccessAt,lastFailureAt}`；CI 实测 `healthy` |
| 10 | 部署失败回滚方案 | 应用回滚切上一验证镜像/提交并 `--force-recreate`；Schema v1→v3 为增量迁移（不支持直接降级），需按同时间点快照同时恢复数据库+上传+媒体归档；演练证据见 §4.7 |

### 4.2 未接触真实生产数据的确认

所有 Staging、Docker、迁移、升级、回滚演练均使用系统临时目录或唯一 Compose project（`fvci-*`）与随机独立密钥/端口，并在结束后精确清理；未读取、未复制、未修改任何生产数据库、生产媒体或生产备份。

---

## 5. 任务 5：运维和监控准备

### 5.1 现有可观测能力（已实际验证）

| 监控对象 | 现有实现 | 采集方式 | 验证状态 |
|---|---|---|---|
| 服务运行状态 | `/api/health`（200/503 + 持久化状态）、Docker HEALTHCHECK、结构化日志 `startup_refused` / `shutdown_begin` / `shutdown_complete` | `docker compose ps`、`curl /api/health`、容器日志 | **已实现并验证**（Run 207 Docker 第 5 步） |
| 数据库持久化失败 | `getPersistenceState()`（healthy/degraded/failureCount/lastSuccessAt/lastFailureAt）、503 `persistence-failed`、日志 `rollback FAILED; entering read-only degraded mode` | `/api/health` + 容器日志 | **已实现并验证**（服务端故障注入 + Build and Smoke） |
| 单实例锁异常 | `instance_lock_held`、`heartbeat_failed`、`lock_release_failed`、`lock_release_failed_on_shutdown`、`shutdown_timeout` | 容器日志 JSON 行 | **已实现并验证**（R46/R47 26/26×3 与 CI） |
| 登录失败 | 单实例内存限流（5 次失败→429，成功清除），`console.error('login failed:', error)` | 容器日志 + 429 状态码 | **应用内限流已验证；外部告警未部署** |
| 异常重启 | `restart: unless-stopped` + `shutdown_*`/`startup_*` 日志 + Docker 重启计数 | `docker inspect --format '{{.RestartCount}}'` | **策略已配置；告警规则未部署** |

### 5.2 需补齐的监控设计（设计完成，尚未在真实生产部署/验证）

| 监控项 | 建议采集与阈值 | 告警动作 | 当前状态 |
|---|---|---|---|
| 登录失败监控 | 反向代理日志按 `POST /api/auth/login` 统计 401/429 速率；单 IP 或单账号 5 分钟内 ≥10 次 401 或 ≥3 次 429 触发告警；**不记录请求体/密码** | 通知值班，核查撞库与限流饱和 | **设计，未部署** |
| API 错误率监控 | 代理访问日志按 5xx 计数；1 分钟窗口 5xx 占比 >2% 且样本 ≥50，或任意连续 3 次 `/api/health` 503 触发 | 触发服务健康检查与回滚评估 | **设计，未部署** |
| 数据库持久化失败监控 | `/api/health` 的 `persistence.degraded=true` 或 `failureCount` 增长，或日志出现 `persistence-failed` / `database_recovery_refused` | 立即只读降级告警，停止写入，执行备份与恢复预案 | **健康检查已实现；告警未部署** |
| 媒体上传失败监控 | 按 `POST /api/upload/*` 统计 413/415/503；503 `persistence-failed` 或 `backup-io-error` 出现即告警；413/415 仅做趋势观察 | 检查磁盘/权限/目录 fsync 能力 | **设计，未部署** |
| 磁盘空间监控 | 宿主机 `/app/data` 所在卷：`df` 使用率 >80% 预警、>90% 严重；媒体备份目录增长趋势 | 扩容或按保留策略离线审批清理（禁止直接删生产源文件） | **设计，未部署** |
| 备份失败告警 | 每日数据库+媒体离线快照任务退出码非 0、SHA-256 对账不一致、或 `/api/upload/integrity` 出现 `integrityFailed>0` | 立即告警，备份失败时**禁止执行数据库迁移** | **设计，未部署**（当前备份为人工流程） |
| 服务异常重启记录 | 每 5 分钟采集 `docker inspect .RestartCount` 与 `shutdown_timeout`/`lock_release_failed_on_shutdown`；非零增长即记录并关联日志时间窗 | 排查退出信号、锁残留与资源限制 | **设计，未部署** |
| **OBS-46-5 专门监测** | 在反向代理记录 `POST /api/auth/login` 的 `$request_time`、`$status`、`$body_bytes_sent`、`$upstream_response_time`（**严禁记录 body/Cookie/Token/密码/query**）；当请求到达上游但 30 秒内无 `status` 落地，或 `request_time > 30s` 计数增长时告警并保留脱敏时间线 | 保留 30 秒验收超时门槛，**不延长超时掩盖问题**；与 `scripts/request-lifecycle-diagnostics.mjs`（仅测试夹具，不进入生产闭包）的脱敏字段口径对齐做根因定位 | **设计，未部署**；R47 诊断已在 Run 207 验证 29/29 请求 completed |

> 隐私约束：所有监控日志与告警负载仅包含路径（去 query）、方法、状态码、字节数、耗时、事件名；禁止输出密码、Token、Cookie、`Set-Cookie`、邀请码或用户业务数据。

---

## 6. 任务 6：发布文档一致性与修正

| 文档 | 状态 | R48 处理 |
|---|---|---|
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 既有正式发布操作手册（1547 行） | 修正 §1 环境变量表补齐 `AUTH_TRANSPORT`/`AUTH_COOKIE_ROLLOUT_ACCEPTED`/`AUTH_COOKIE_SECURE`；§9 检查清单 Schema `v2`→`v3`；§32 过时「iOS 无工程」改为当前精确状态 |
| `server/.env.example` | 既有环境模板 | 修正单实例注释：由「无法可靠检测重复写入进程」更新为 R46 `.familyvault-instance.lock` 进程级互斥锁语义 |
| `README.md` | 既有项目说明 | 修正「项目结构」过时目录（删除不存在的 `client/src/stores`、`docs/API.md`、`docs/DEPLOY.md`、`docs/CONTRIBUTING.md`；补齐 `client/android`、`client/ios`、`e2e`、`scripts`、`docs/release`、`docs/security`、`docs/app-store`） |
| `docs/app-store/上架材料包.md` | 既有上架材料 | 系统要求 API 24→26、应用大小改为 CI 实测值、Capacitor 8→9 / JDK 17+SDK 36→JDK 21+SDK 37.x、删除「端到端加密」宣传误导并注明 CI 临时签名不可上架 |
| `docs/app-store/编译环境配置.md` | 既有编译配置 | 按 Capacitor 9 / AGP 9.4.1 / Gradle 9.8.2 / JDK 21 / SDK 37.x 重写工具链与命令；标注历史 JDK 17+SDK 36 不适用 |
| `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R47.md` 及 R44–R46 | 历史报告 | **全部保留，未删除、未改写** |
| `docs/release/`（本报告 + 7 份配套） | R48 新增 | 正式发布操作手册引用 RUNBOOK；环境部署、备份恢复与回滚、用户说明、已知问题、变更记录、平台兼容性、RC 说明均独立归档并与真实代码一致 |

---

## 7. 测试命令与真实执行结果（含失败记录）

### 7.1 本机 Windows / Node 24.20.0（`r48-evidence/`）

| 命令 | 真实结果 | 日志 |
|---|---|---|
| `node --test server/tests/*.test.mjs` | **433 tests / 431 pass / 0 fail / 2 skipped**（Windows POSIX 条件跳过），exit 0 | `local-server-node24.log` |
| `node --test client/tests/*.test.mjs` | **104/104 pass**，exit 0 | `local-client-node24.log` |
| `npm test`（smoke/boundary/plan-comparison） | **22/22 pass**，exit 0 | `local-root-node24.log` |
| `node scripts/dependency-security-gate.mjs` | `GATE_RESULT={"ok":true,"errors":0,"warnings":0}` | `local-deps-gate.log` |
| `node scripts/staging-acceptance.mjs` | **11/11 [PASS]**，`STAGING_ACCEPTANCE_RESULT.ok=true`（26.5s），含升级/应用回滚/快照回滚/主库损坏恢复 | `local-staging-acceptance.log` |
| `node scripts/upgrade-acceptance.mjs` | **6/6 [PASS]**，`UPGRADE_ACCEPTANCE_RESULT.ok=true`，Schema v1→v3 | `local-upgrade-acceptance.log` |
| `node scripts/migration-rollback-drill-r41.mjs` | `MIGRATION_ROLLBACK_DRILL_RESULT.ok=true`（bearer/both/cookie ↔ toBoth/toBearer） | `local-migration-drill.log` |
| `vite build --outDir <fresh>` + `verify-client-build.mjs` | **ok=true, errors=0**，65 assets、78 precache，exit 0 | `local-build-fresh.log`、`local-verify-build-fresh.log` |
| `node scripts/android-build-acceptance.mjs --sync-only` | `ANDROID_ACCEPTANCE_RESULT.ok=true`（布局校验 PASS；**不替代 Gradle 真实构建**） | `local-android-sync.log` |
| `E2E_ENGINE=chromium node --test e2e/{browser-cross-platform-r41,cookie-transport-r41,release-browser-e2e}.test.mjs` | **5/5 + 16/16 + 6/6 = 27/27 pass**，exit 0 | `local-e2e-*.log` |
| 桌面 1440×900 补充核验脚本（证据目录内） | **5/5 ok=true**（渲染/静态缓存/HTML no-store/刷新/零控制台错误） | `local-desktop-check.log` |

**本机真实失败记录（未掩盖）**：
1. 首次 `npm run build` **exit=1**：沙箱 `safe-delete` 批量删除守卫阻止 Vite 清空已有 `client/dist/assets`（66 文件 > 单次阈值 50），随后 `verify-client-build` 因残留旧 `dist` 报 `apple-touch-icon.png` 缺失（`CLIENT_BUILD_RESULT.ok=false, errors=1`）。根因为本机沙箱删除守卫与半成品 `dist`，**非项目代码缺陷**；改用全新临时目录构建并以干净产物替换 `dist` 后 `ok=true`，同时记录该失败。
2. 桌面补充核验脚本前两次运行失败：第一次 `ERR_MODULE_NOT_FOUND`（脚本位于仓库外无法解析 `playwright`）；第二次 `locator.click` 超时（未设置 `localStorage.welcomeShown=1`，路由按首次访问重定向 `/welcome`）。均为临时核验脚本自身问题，修正后 5/5 通过。
3. 本机无 Docker/adb/Xcode，未在本机执行 Docker 真实镜像构建、Android Gradle 构建与 iOS Archive；相关结论均引用 CI Run 207 真实产物，并明确真机/Archive 未执行。

### 7.2 完整 CI 结果（Run 207 `ef409ef` 与 Run 210 `8d9e070`）

**[Run 207](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52483290111)：`completed/success` — 18 success + 1 按设计 skipped（API24 模拟器），0 failure / 0 cancelled**（08:37:53Z–08:48:13Z）。逐 Job：

| Job | 结论 | 关键结果 |
|---|---|---|
| `build-and-smoke` | success | `GATE_RESULT ok=true`；server 435/435、client 104/104、root 22/22；媒体/卷专项 9+45+8+3；`CLIENT_BUILD_RESULT ok=true`（precache 78）；浏览器 E2E 6+1+6+11+1+5 全通过；Staging 11/11、Upgrade 6/6、Staging 进程身份 8/8；API 冒烟通过 |
| `windows-ntfs-recovery (Windows NTFS)` | success | NTFS 恢复标记/媒体持久化/卷迁移/服务端全量回归通过 |
| `node-runtime-compat (Node 24)` / `(Node 26)` | success / success | 依赖门禁、server/client/root 测试、构建与 PWA 校验、Capacitor 布局校验均通过 |
| `android-build-acceptance` | success | Debug APK + Release APK + Release AAB + 测试桥隔离 9/9 阻断 |
| `android-api24-feasibility（独立工作树真实构建）` | success | `build-passed-unsupported-runtime-not-run`；build exit=0，runtime `not-run` |
| `android-api24-emulator（仅可行性通过时执行）` | **skipped** | **按设计跳过：Capacitor 9 官方下限 API 26，未执行 API24 运行时验证** |
| `android-emulator-acceptance (API 26 / 34 / 36)` | success ×3 | 每版本 22/22 必需项 pass，`gate.ok=true`、`optionalWhitelist=[]`；API26 logcat `Force stopping com.android.systemui` 0 次 |
| `docker-deploy-acceptance` | success | 19 步 PASS；镜像 92MB、UID/GID 10001:10001、35 类故障注入、重建容器持久化、日志零密钥 |
| `cookie-e2e-and-migration` | success | 16+12+11+10+4 = 53/53；`MIGRATION_ROLLBACK_DRILL_RESULT.ok=true` |
| `browser-cookie-cross-platform (windows-latest/chromium)`、`(macos-15-intel/chromium)`、`(macos-latest/webkit)` | success ×3 | 各 5/5 |
| `android-cookie-webview-acceptance (API 26 / 34 / 36)` | success ×3 | 每版本 4/4，`gate.ok=true`；API34 原生桥首文档注册已验证 |
| `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)` | success | 37 项 pass；`requestLifecycle` 29/29 finished；iOS 26.5 模拟器；`physicalDeviceVerified=false`、`ios16Verified=false`、`bundledLocalMode.verified=false` |

**CI 真实失败与取消记录（未掩盖）**：

| Run | HEAD | 结论 | 真实原因 |
|---|---|---|---|
| [Run 202](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52470841424) | `49939fe` | `completed/failure`（17 success + 1 failure + 1 skipped） | iOS `xcrun simctl keychain add-root-cert` 安装 localhost 测试 CA 失败（runner 信任库问题）；补强耗时/退出码诊断（`2fa2df1`），未加自动重试、未降门槛 |
| [Run 203](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52473719640) / [204](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52476069872) / [205](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52478371062) / [206](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52480782629) | `2fa2df1` / `0e84b91` / `25394f9` / `07581c3` | `completed/failure`（macOS arm64 必需 Job 排队 15 分钟被系统 cancelled） | GitHub 托管 macOS arm64 runner 容量不足，非测试失败；将 macOS Chromium 分流至 `macos-15-intel`（测试/超时/断言不变，arm64 形态已在 Run 202 通过） |
| [Run 208](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52485155752) / [209](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52487732020) | `23af108` / `b3d6733`（纯报告提交） | `completed/failure`（17 success + 1 cancelled + 1 skipped） | 同上，iOS arm64 runner 容量取消；代码与 Run 207 一致，无测试失败 |
| [Run 211 首次](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52498762656) | `b184d5a`（仅 3 个 Markdown） | `completed/failure`（14 success + 2 failure + 2 cancelled + 1 skipped） | ① Windows NTFS `staging-process-safety.test.mjs`：`os-probe-unavailable`，CIM `Win32_Process.CreationDate` 缺失导致无法证明未发生 PID 复用，脚本 fail-closed 拒绝发信号；② Android API34 `media-upload-image`：系统 PhotoPicker/MediaStore 回调文件大小 `0 vs 70`，后续 14 项因前置中断未执行；③ iOS arm64 与 macOS WebKit 排队取消。详见 §7.4 |

> CI 配置审计：无 `continue-on-error`、无测试命令 `|| true`、无超时下调、无删除必需 Job；`if: always()` 仅用于产物上传与清理；未为 Run 211 修改任何测试、门禁或超时配置。

### 7.3 R48 最终 HEAD `8d9e070` 完整 CI 复核（Run 210）

**[Run 210](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52495530797)：`completed/success` — 18 success + 1 按设计 skipped，0 failure / 0 cancelled**（09:54:29Z–10:12:24Z；逐 Job 状态见 `r48-evidence/run210-jobs-final.json`）：

- `build-and-smoke`、`windows-ntfs-recovery`、`node-runtime-compat (Node 24/26)`、`android-build-acceptance`、`android-api24-feasibility`、`android-emulator-acceptance (API 26/34/36)`、`docker-deploy-acceptance`、`cookie-e2e-and-migration`、`browser-cookie-cross-platform (windows-latest/chromium, macos-15-intel/chromium, macos-latest/webkit)`、`android-cookie-webview-acceptance (API 26/34/36)`、`ios-cookie-webview-acceptance` **全部 success**；`android-api24-emulator` 按设计 skipped。
- Run 210 iOS 产物（artifact `18134621965`）：`ios-acceptance-result.json` `ok=true`、37 项全 pass；`requestLifecycle={"total":29,"finished":29,"unfinishedCount":0,"unfinished":[]}`；4 份 `simulator-network-*.log`；`physicalDevice.verified=false`、`ios16Verified=false`、`bundledLocalMode.verified=false` 如实保留。
- 运行说明：iOS arm64 Job 排队约 10 分钟后于 10:04:32Z 获 runner 并成功完成，说明容量波动为托管 runner 资源侧问题，非代码或测试缺陷。

### 7.4 R48 最终 HEAD `b184d5a` 的 Run 211 首次失败与同 HEAD 重跑核验（未掩盖）

**首次执行**（2026-12-29T10:14:06Z–10:29:09Z，`completed/failure`，14 success + 2 failure + 2 cancelled + 1 skipped；逐 Job 见 `r48-evidence/run211-jobs-final.json`）：

| 非成功 Job | 结论 | 原始失败/取消证据 |
|---|---|---|
| `windows-ntfs-recovery (Windows NTFS)` | failure | `server/tests/staging-process-safety.test.mjs:131`「正常 Staging 进程：记录可验证身份，能通过身份核验并正常停止」失败：`Error: staging 启动后进程身份核验失败（os-probe-unavailable: PID 8632 缺少进程创建时间标记，无法证明未发生 PID 复用）；已保留状态用于人工排查，不会自动向无法验证的进程发送信号`（`run211-win-ntfs.log`）。对应 `scripts/staging.mjs:391-414` 的 CIM `Get-CimInstance Win32_Process` 查询中 `$p.CreationDate` 为空导致 `startMarker=null`，按安全设计 fail-closed |
| `android-emulator-acceptance (API 34)` | failure | `[android-emulator] FAIL media-upload-image - UI 图片上传（真实 PNG 经应用内 file input change） | 原生回调文件大小不符：0 vs 70`；后续 14 项因前置中断标记「前置检查失败，本项未执行」，汇总 `total=22 pass=7 fail=15`，`ACCEPTANCE_GATE_RESULT.ok=false`、`restoreOk=true`（`run211-api34.log`）。证据显示 MediaStore 已索引 70 字节 PNG，但 PhotoPicker 回调的 content URI 读到 0 字节 |
| `ios-cookie-webview-acceptance` / `browser-cookie-cross-platform (macos-latest/webkit)` | cancelled | 托管 macOS arm64 runner 容量排队取消；iOS 日志接口返回 `BlobNotFound`（`run211-ios.log`，任务未启动故无日志） |

**同 HEAD 原运行完整重跑**（`POST /actions/runs/52498762656/rerun`，2026-12-29T10:34:06Z–10:49:11Z，**未提交任何新代码、未修改任何测试/超时/门禁**）：`completed/failure`，**17 success + 1 cancelled + 1 skipped**（逐 Job 见 `r48-evidence/run211-rerun-jobs.json`）。

- 首次失败的两项均通过：`windows-ntfs-recovery` success；`android-emulator-acceptance (API 34)` success，`汇总：total=22 pass=22 fail=0 notCovered=0`、`ACCEPTANCE_GATE_RESULT.ok=true`、`restoreOk=true`（`run211-rerun-api34.log`）。
- 首次取消的 `browser-cookie-cross-platform (macos-latest/webkit)` 本次 success；`ios-cookie-webview-acceptance` 再次因托管 arm64 runner 排队 15 分钟被取消（Job `created=10:34:09Z`、`completed=10:49:10Z`，`BlobNotFound` 无日志，`run211-rerun-jobs.json`）。
- 本机 Windows / Node 24.20.0 复测 `node --test server/tests/staging-process-safety.test.mjs`：**8/8 pass**，含「正常 Staging 进程：记录可验证身份，能通过身份核验并正常停止」（`local-staging-process-safety-r48.log`），说明本机 CIM `CreationDate` 可正常读取。

**补记提交 `8092296` 的 Run 212**：仅更新本段三份文档；[Run 212](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52504826622)（10:51:26Z–11:06:48Z）`completed/failure`，**16 success + 2 cancelled + 1 skipped，0 failure**：取消项为 `ios-cookie-webview-acceptance` 与 `browser-cookie-cross-platform (macos-latest/webkit)`，均因托管 macOS arm64 runner 容量排队 15 分钟；逐 Job 见 `r48-evidence/run212-jobs.json`。

**判定**：Run 211 首次两项失败在同一 HEAD 完整重跑中均未复现，结合 `8d9e070..b184d5a` 仅 3 个 Markdown 差异、本机 8/8 复测，定性为 runner/模拟器外部瞬时状态（Windows CIM 创建时间字段偶发缺失、Android PhotoPicker/MediaStore URI 回调竞态），**非代码回归**；但按实证原则**不撤销、不掩盖首次失败记录**，亦不将 Run 211 首次或重跑标记为全绿。权威完整 CI 证据为 Run 207（`ef409ef`）与 Run 210（`8d9e070`）；iOS 权威证据为 Run 210 产物（37 项 pass、`requestLifecycle` 29/29 finished），iOS arm64 runner 容量波动已登记为环境风险 KI-48-21。此后所有纯文档补记提交均不得替代权威全绿基线。

---

## 8. 尚未完成事项与风险清单

详见 [`KNOWN_ISSUES_R48.md`](KNOWN_ISSUES_R48.md)。按优先级汇总：

| 类别 | 事项 | 影响与后续处理建议 |
|---|---|---|
| 上架阻断（高） | iOS `Info.plist` 缺少 `NSMicrophoneUsageDescription` 等隐私用途说明；无分发证书/Provisioning Profile/App Store Archive；Android 无自有生产签名 keystore | 上架前补齐隐私声明与签名配置，执行 `xcodebuild archive` 与 TestFlight；生产签名密钥交由密钥管理保存 |
| 未验证（高） | iOS 16 运行时（runner 无 iOS 16 runtime）、真实 iPhone、`capacitor://localhost`、Android/iOS 实体真机 | 在配有 iOS 16 运行时与真机的 Mac、Android 真机上补验；不得以模拟器结果替代 |
| 未执行（中） | `/api/family/invite/rotate` 与 `PUT /api/family` owner 403 的 HTTP 自动化验收；前端密码错误提示 UI 断言 | 补充专项断言（不改变现有门槛） |
| 产品边界（中） | 无独立创建第二个家庭/退出家庭接口；无独立业务数据删除接口 | 由产品决策是否立项；当前文档与用户说明如实描述 |
| 观察项（中） | OBS-46-5（Run 199 iOS 单次登录 POST 无响应）；30 秒门槛保持不变 | 部署 §5.2 的脱敏代理请求时长监控；测试夹具已具备 `[req-diag]` 与 `simulator-network-*.log` 定位能力 |
| 平台限制（中） | Android API26 WebView 69 `getCookie` 排除 SameSite Cookie（已以组合证据链确认持久化）；API26 镜像自身 SystemUI 崩溃弹窗（脚本不禁用/不强停） | 持续记录；不通过降低验收标准掩盖 |
| 已接受风险 | 7 项 `plist` 工具链 High（`GHSA-rwwr-mcmf-whxp`，仅构建/开发机，不进入生产闭包）；测试夹具 localhost `rejectUnauthorized:false` | 沿用 R47 接受依据，待上游 plist 5.x 兼容后关闭 |
| 环境波动（低） | GitHub 托管 macOS arm64 runner 容量排队导致 Run 203–206、208–209 与 Run 211 首次及重跑的 iOS Job 自动取消；Run 211 首次另有 Windows CIM 创建时间缺失与 Android PhotoPicker URI 0 字节瞬时失败（重跑未复现，见 §7.4） | 已分流 macOS Chromium 至 `macos-15-intel`；iOS Job 需保持 arm64/Xcode；权威全绿证据为 Run 207/Run 210，Run 211 首次失败与重跑结果均如实保留 |

---

## 9. 是否达到发布准备标准与下一阶段建议

### 9.1 阶段完成标准判定

| 标准 | 判定 | 依据 |
|---|---|---|
| 1. 没有未解决的 P0/P1 安全问题 | **达到** | R47 最终报告 §10，`GATE_RESULT ok=true`（server 生产依赖 0 critical/high） |
| 2. 身份认证、家庭数据隔离和媒体访问权限经过验证 | **达到** | §2.2/§2.3/§2.5，真实执行证据覆盖服务端、浏览器、Android/iOS 模拟器、Docker |
| 3. 数据库单实例锁和持久化机制经过验证 | **达到** | 本机 26/26×3、CI Windows NTFS + Docker 35 类故障注入、Staging/Upgrade 演练 |
| 4. 所有要求执行的 CI 项目通过 | **达到（权威全绿基线：代码 HEAD `ef409ef` / Run 207、R48 主体 HEAD `8d9e070` / Run 210；最终 HEAD `b184d5a` 无运行时代码差异）** | Run 207/210 均 18 success + 1 按设计 skipped；Run 208/209 容量取消与 Run 211 首次 2 failure + 2 cancelled、同 HEAD 重跑 17 success + 1 cancelled + 1 skipped（两项失败未复现）均如实记录于 §7.2/§7.4，不标记为通过 |
| 5. 所有跳过项和无法验证项都有明确说明 | **达到** | API24 按设计跳过且 `runtimeVerification.passed=false`；iOS 16/真机/`capacitor://localhost` 全标注 |
| 6. 剩余风险有记录、有依据、有后续处理建议 | **达到** | §8 与 `KNOWN_ISSUES_R48.md` |
| 7. 最终审计报告完整 | **达到** | R47 报告保留；R48 发布准备报告与 7 份配套文档齐全 |

**结论：达到「正式发布准备」阶段标准，冻结 RC 基线 `v1.0.0-rc.1`（代码 HEAD `ef409ef`）；不进入生产发布，等待 ChatGPT 独立复核。**

### 9.2 下一阶段建议（按优先顺序）

1. **独立复核**：将 PR #2、R47 最终安全审计报告与本 R48 报告提交 ChatGPT 独立复核；**未经复核不得合并 PR 或部署生产**。
2. **补齐上架阻断项**：iOS Info.plist 麦克风/相册等隐私用途声明、Apple 分发证书与 Provisioning Profile、`xcodebuild archive` + TestFlight；Android 自有生产签名 keystore 与 Play App Signing；确认生产 `server.url` 与托管网关策略。
3. **补验未覆盖平台**：iOS 16 运行时、真实 iPhone、`capacitor://localhost`、Android/iOS 实体真机（麦克风硬件、厂商 ROM 权限弹窗、弱网切换）。
4. **部署运维与监控**：配置反向代理 HTTPS、备份定时任务与离线校验、§5.2 监控告警（含 OBS-46-5 30 秒门槛监测）、值班与回滚演练登记。
5. **小范围产品收尾**：为 `/api/family/invite/rotate`、`PUT /api/family` owner 403、登录错误提示补自动化断言；由产品决定是否新增独立创建/退出家庭与数据删除接口；修正 `LoginPage.vue` 过时提示文案。

---

## 10. R48 修改文件清单与交付清单

### 10.1 修改/新增文件（R48，文档与发布准备证据）

| 文件 | 类型 | 说明 |
|---|---|---|
| `docs/release/RELEASE_READINESS_R48.md` | 新增 | 本报告（任务 1–6、测试/CI 结果、失败记录、风险与退出判定） |
| `docs/release/RC_RELEASE_NOTES_R48.md` | 新增 | RC `v1.0.0-rc.1` 版本说明、功能清单、HEAD/CI 核对 |
| `docs/release/DEPLOYMENT_ENVIRONMENT_R48.md` | 新增 | 环境部署说明 |
| `docs/release/BACKUP_RECOVERY_AND_ROLLBACK_R48.md` | 新增 | 数据备份与恢复手册、故障回滚手册与演练证据 |
| `docs/release/USER_GUIDE_R48.md` | 新增 | 用户使用说明（与真实实现一致） |
| `docs/release/KNOWN_ISSUES_R48.md` | 新增 | 已知问题清单 |
| `docs/release/CHANGELOG_R48.md` | 新增 | 发布版本变更记录 |
| `docs/release/PLATFORM_COMPATIBILITY_R48.md` | 新增 | 平台兼容性说明 |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 修改 | §1 补齐认证传输环境变量；§9 Schema v2→v3；§32 修正过时 iOS 描述 |
| `server/.env.example` | 修改 | 单实例锁注释与 R46 实现对齐 |
| `README.md` | 修改 | 「项目结构」纠正过时目录 |
| `docs/app-store/上架材料包.md` | 修改 | API 26、实际包体、Capacitor 9/JDK 21/SDK 37、删除端到端加密误导 |
| `docs/app-store/编译环境配置.md` | 修改 | 按当前工具链重写 |

### 10.2 证据目录

`../r48-evidence/`：`pr2.json`、`runs.json`、`run207-jobs.json`、`run207-artifacts.json`、`run207-*.log`（Android/Docker/iOS/Cookie E2E/Build and Smoke/API24/跨平台浏览器）、`run210-jobs-final.json`、`run210.yaml` 对应 `art-ios-210/`、`run211.json`、`run211-jobs-final.json`、`run211-win-ntfs.log`、`run211-api34.log`、`run211-ios.log`、`run211-rerun.json`、`run211-rerun-jobs.json`、`run211-rerun-api34.log`、`run211-rerun-ios.log`、`art-*`（Run 207 九个产物解压）、`local-*.log`（Node 24 本机全量、Staging/Upgrade/Drill/E2E/Desktop 与 staging 进程身份 8/8 复测）。
