# FamilyVault 第四十七阶段：最终安全整改与冻结基线审计报告（R47）

- 审计日期：2026-12-29
- 仓库：`XiaoJiao-07/FamilyVault`
- 目标分支：`fix/family-switch-data-leak`（PR #2，不合并）
- 基础分支：`main`（保持 `bee2855…` 未改动）
- 最终代码与 CI 配置 HEAD：`ef409ef`（R47 代码提交 `49939fe` + iOS 诊断补强 `2fa2df1` + CI 复核空提交 `0e84b91`/`25394f9`/`07581c3` + macOS Chromium runner 分流 `ef409ef`；本报告为后续纯文档提交）
- 历史报告：`FINAL_RELEASE_SECURITY_AUDIT_R44.md`、`R45.md`、`R46.md` 及 `docs/security/` 下全部既有文档完整保留，未删改历史结论。

---

## 0. 结论摘要（冻结基线判定）

R47 完成 7 项任务：删除 Android SystemUI 遗留启停死代码，配置 Gradle Wrapper 官方 SHA-256 与官方仓库优先的镜像信任边界，分离 API 24 构建可行性与运行时验证证据，对 OBS-46-5 建立不记录敏感信息的服务端请求生命周期诊断，修正安全文档中过时的 iOS 目录/能力描述，并对 R46 之后变更完成 10 个重点方向最终审计。

**未解决的 P0/P1 安全问题：0 项。** 认证与会话、家庭数据隔离、媒体访问权限、SQLite 单实例锁与持久化、Android Cookie 生命周期、iOS WebView 请求链路、前端跨标签页会话隔离、Docker 运行权限、生产依赖门禁均有实测或源码级证据；CI 未取消必需 Job、未降低超时、未放宽门槛、未跳过失败测试。

**必须如实保留的限制与风险：**
1. iOS 16 运行时、真实 iPhone、`capacitor://localhost`（`bundledLocalMode`）三种形态未验证（runner 无 iOS 16 运行时、无真机、生产配置为远程 HTTPS `server.url`）。
2. Android API 24 仅完成独立工作树 `assembleDebug` 构建可行性验证，`android-api24-emulator` 因 Capacitor 9 官方下限 API 26+ 按设计跳过，不得计为运行时通过。
3. OBS-46-5（Run 199 iOS 单次登录 POST 请求无响应）在 R47 未能稳定复现；已补充非侵入诊断与 WKWebView 网络进程日志采集，保留 30 秒验收超时门槛，不掩盖问题。
4. 7 项 `plist` 工具链 High 维持正式接受风险（accepted），依据与处置路径见 §7.9。
5. API 26 镜像平台自身在录音权限弹窗期间仍发生 `com.android.systemui` 崩溃重启（见 §1.3），脚本已不禁用/强停 SystemUI，由服务绑定状态机确认恢复。

**阶段退出条件：达到（最终 CI Run 207 `completed/success`，18 success + 1 按设计 skipped；冻结安全基线，交独立复核）。** 详细判定见 §10。

---

## 1. 任务 1：清理 Android SystemUI 遗留代码

### 1.1 处理结果与修改点（`scripts/android-emulator-acceptance.mjs`）

| 要求 | 实现 | 验证 |
|---|---|---|
| 删除无调用位置的 `disableSystemUi()` | 已删除整个方法 | 全仓 `grep` 零命中；`server/tests/android-emulator-acceptance.test.mjs` 不再导入/调用 |
| 删除 `pm disable-user` 操作 | 已删除 `pm disable-user --user 0 com.android.systemui`；同时删除 `parseSystemUiDisabled()`、快照中的 `systemUiDisabled` 字段与包状态读取命令 | `grep -n "pm disable-user\|disableSystemUi" scripts/android-emulator-acceptance.mjs` 零命中 |
| 删除对应的 `pm enable` 恢复路径 | 已删除 `restore` 中的 `pm enable com.android.systemui` 与 `expected === ''` 特判分支；`restoreAll()` 仅按严格相等回读 `hide_error_dialogs` / `locksettings` 原始值 | 单元故障注入测试：成功/断言失败/超时/异常出口均恢复全部原始设置；逐项恢复命令失败时门禁 `ok=false` |
| 正常验收不禁用 SystemUI | 设备设置快照不再读取任何 SystemUI 包状态；脚本对 `com.android.systemui` 仅做只读 `dumpsys`/`pidof` 观察 | API 26/34/36 三套真实模拟器产物（§1.3） |
| 保留 `SystemUIService` 与 `KeyguardService` 检查 | `probeSystemUiState()` 与 `confirmSystemUiRecovery()` 状态机完整保留，判据仍为两个服务稳定绑定到同一存活 SystemUI 进程（跨 settleMs 复核） | `server/tests/android-emulator-acceptance.test.mjs` 全量通过 |
| 不得降低 Android 验收标准 | 22 项必需检查全部保留，`OPTIONAL_CHECK_IDS=[]` | `gate.ok=true, optionalWhitelist=[]`（API 26/34/36 产物 `result.json`） |

### 1.2 单元测试命令与结果

```
node --test server/tests/android-emulator-acceptance.test.mjs
```
结果：30 tests 全通过（工具链契约测试包含无 `pm disable-user`/`pm enable`/`disableSystemUi` 残留断言）。

### 1.3 API 26 / 34 / 36 真实模拟器复验（Run 202，commit `49939fe`）

已下载并核对其 GitHub 产物：

| API | Job | 产物（artifact id） | `result.json` | `gate` |
|---|---|---|---|---|
| 26 | `android-emulator-acceptance (API 26)` | `android-emulator-api26`（`18122704016`） | `ok:true`, `apiLevel:"26"`, 22 checks | `ok:true`, `optionalWhitelist:[]` |
| 34 | `android-emulator-acceptance (API 34)` | `android-emulator-api34`（`18123528055`） | `ok:true`, `apiLevel:"34"`, 22 checks | `ok:true`, `optionalWhitelist:[]` |
| 36 | `android-emulator-acceptance (API 36)` | `android-emulator-api36`（`18123252885`） | `ok:true`, `apiLevel:"36"`, 22 checks | `ok:true`, `optionalWhitelist:[]` |

API 26 `logcat.txt` 实测核对：`Force stopping com.android.systemui` **0 次**、`pm disable-user`/`pm enable com.android.systemui` **0 次**；`com.android.systemui has died` **20 次**、`FATAL EXCEPTION` 20 次（均为 API 26 镜像平台自身 SystemUI 崩溃，与 R46 §2.3 记录一致，非脚本启停造成）。`record-permission-request` 检查明细确认 `SystemUIService` 与 `KeyguardService` 已稳定绑定到 `pid=8253`，崩溃弹窗关闭 19 次后权限拒绝流程与应用状态均正常，应用未崩溃。

Android Cookie WebView 验收同步复验（Run 202）：API 26 `18123841966`、API 34 `18123382396`、API 36 `18123123983` 三个产物 `result.json` 均 `ok:true`、`gate.ok=true`、`optionalWhitelist=[]`、4 checks。

---

## 2. 任务 2：修复 Gradle Wrapper 配置（`P3-9`）

### 2.1 官方可信来源与核对结果

`client/android/gradle/wrapper/gradle-wrapper.properties` 新增：

```properties
distributionSha256Sum=a1bb7e9651ef09e4cd9a62d471564e0ee23b5757e5f21fd7358d7cfc21018fdf
```

对应 `distributionUrl=https\://services.gradle.org/distributions/gradle-9.8.2-all.zip`，版本与哈希完全匹配。双官方来源交叉核对（2026-12-29）：

1. `https://services.gradle.org/distributions/gradle-9.8.2-all.zip.sha256` → `a1bb7e9651ef09e4cd9a62d471564e0ee23b5757e5f21fd7358d7cfc21018fdf`
2. `https://gradle.org/release-checksums/` 9.8.2 Complete (`-all`) ZIP → 同一值；Wrapper JAR 官方值 `3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98`，本机 `sha256sum client/android/gradle/wrapper/gradle-wrapper.jar` 实测一致。

保留 `validateDistributionUrl=true` 与既有 `networkTimeout=10000`、`retries=0`、`retryBackOffMs=500`，构建兼容性不变。

### 2.2 回归验证

新增 `server/tests/android-gradle-supply-chain-r47.test.mjs`（2 tests）：断言分布式哈希与官方值完全一致、Wrapper JAR 哈希与官方一致，并守护仓库优先级。CI `android-build-acceptance`、`android-api24-feasibility`、`android-emulator-acceptance (API 26/34/36)` 均使用该 Wrapper 真实下载/构建并通过（Run 202/203/204）。

---

## 3. 任务 3：检查 Gradle 仓库优先级（`P3-10`）

`client/android/settings.gradle` 调整前阿里云镜像排在全部官方仓库之前；调整后：

- `pluginManagement.repositories`：`google()` → `mavenCentral()` → `gradlePluginPortal()` → 阿里云 `google`/`central`/`gradle-plugin` 兜底镜像。
- `dependencyResolutionManagement.repositories`：`google()` → `mavenCentral()` → 阿里云 `google`/`central` 兜底镜像。
- 文件头明确信任边界：Gradle 按声明顺序解析，同一 `group:name` 在官方仓库命中即停止查找，第三方镜像无法覆盖/劫持官方依赖；阿里云镜像仅为官方源网络不可达时的被动只读代理缓存，不作为首选信任锚。
- 根 `client/android/build.gradle` 的 `buildscript` 原本即为 `google()` → `mavenCentral()` 且无阿里云，保持不变。

`server/tests/android-gradle-supply-chain-r47.test.mjs` 以源码结构断言官方仓库全部先于镜像、镜像用途注释存在、`:app` 与 `capacitor.settings.gradle` 接线保留。CI Android 构建与三个 API 的真实模拟器验收在修改后全部通过，未见依赖解析失败。

---

## 4. 任务 4：完善 Android API 24 验收证据

### 4.1 脚本与测试修改

`scripts/android-api24-feasibility.mjs` 重写输出结构，严格分离两类验证：

- `buildVerification`: `{ attempted:true, passed:true, exitCode:0, command:"./gradlew assembleDebug --no-daemon", scope:"仅编译与打包（build-time）..." }`
- `runtimeVerification`: `{ attempted:false, passed:false, verified:false, status:"not-run", reason:"本可行性脚本只执行 Gradle 构建..." }`
- `compatibilityChecks`（5 项逐项记录 `required`/`observed`/`status`/`passed`）：Capacitor 9 官方最低 API 26+（fail）、工程正式 `minSdkVersion=26` 且探针恢复校验 ok（pass）、`@capacitor/android` 库声明 minSdk（`unverified-runtime`）、API 24 WebView Chrome 60+ 要求（`unverified-runtime`）、独立工作树 `assembleDebug` + `aapt` 解析 APK manifest `minSdk=24`（pass）。
- `verdict:"not-feasible"`、`summaryCode:"build-passed-unsupported-runtime-not-run"`、第一步硬阻断 `official-capacitor-android-min-api`。
- Markdown 摘要同步分别列出「构建验证」与「运行时验证（未执行）」。
- `.github/workflows/ci.yml` 中 `android-api24-emulator` Job 名称补充「当前官方下限 API 26 故按设计跳过=未做运行时验证」，触发条件 `if: needs.android-api24-feasibility.outputs.feasible == 'true'` 不变，未降低任何标准。
- `server/tests/android-api24-feasibility.test.mjs` 扩充断言覆盖 `buildVerification`/`runtimeVerification` 分离与 5 项兼容性检查。

### 4.2 Run 202 真实产物核验

`android-api24-feasibility` 产物 `18122803154/api24-feasibility.json` 实测：`verdict="not-feasible"`、`buildPassed=true`、`buildVerification.exitCode=0`、`apkInspection.verified=true, apkMinSdk=24, apkTargetSdk=37`、`runtimeVerification={attempted:false, passed:false, verified:false, status:"not-run"}`、`officialSupported=false, minSupportedApi=26`。CI Job `android-api24-emulator` 为 `skipped`（按设计未调度）。

**结论：API 24 仅完成构建可行性验证，未做任何运行时验证，绝不报告为运行时通过。**

---

## 5. 任务 5：排查 OBS-46-5（iOS 登录 POST 请求无响应）

### 5.1 既有事实复盘（Run 199，commit `7936fc0`）

从 `r45-evidence/r46-run199-ios-art/ios-webview-evidence.json` 与 `logs/simulator-login.log` 核对：

- `phases.login.steps`：05:52:48.481Z `entry-settled`（`/login`）、05:52:48.560Z `login-form-filled`、05:52:48.564Z `login-submitted`。
- 05:52:49.031Z 服务端中间件记录最后一条 `POST /api/auth/login`（`origin=https://localhost:3101`），**无 `status`、无 `finish`**；页面在 30 秒验收超时门槛处失败（`等待登录后首页超时（30000ms）`）。
- `serverRequests` 共 18 条，仅此一条未完成；同代码 Run 198 / 200 / 201 的同项均通过。日志采集当时仅限 `process == "App"`，缺少 `com.apple.WebKit.Networking` 侧记录，无法区分「请求体未发送完整」「连接中断」「Node 路由未结束响应」或「客户端未收到响应」。

### 5.2 源码链路核查

1. **请求头/请求体读取**：`server/src/app.js` 使用 Express `express.json()` 默认体解析；`e2e/tls-test-server.mjs` 的请求日志中间件在 `req` 进入时记录方法/路径/Origin/Content-Length（不含 body 与敏感值），`res.on('finish')` 时补 `status`。若 `Content-Length` 与实际到达字节不一致或 TLS 连接停滞，body-parser 不会回调路由，中间件永远等不到 `finish`。
2. **路由与响应结束**：`server/src/routes/auth.js` 的 `POST /api/auth/login` 走限流、Origin 校验、凭据校验与 Cookie 签发后即调用 `res.json`/`res.status().json()` 结束；无长时阻塞或等待外部 I/O。同一次服务端进程其他请求正常完成，排除全局中间件死锁。
3. **客户端 15 秒 REST 超时与 30 秒验收超时**：`client/src/utils/api.js` 的 15 秒 `AbortController` 未在 iOS 日志中产生明确的客户端取消记录；`scripts/ios-cookie-acceptance.mjs` 保持 30 秒验收超时门槛不变。
4. **结论**：单次事件无法稳定复现，不能归因到具体某一环；按任务要求如实记录，不通过延长超时掩盖，也不做无证据的架构改动。

### 5.3 R47 诊断补强（不降低门槛、不记录敏感信息）

新增 `scripts/request-lifecycle-diagnostics.mjs`（仅测试验收夹具，不在生产 `server` 闭包）：

- `trackRequestLifecycle(req, res, entry)` 通过 `req.on('end'|'aborted'|'close')` 与 `res.on('close'|'finish')` 非侵入捕获 `bodyEnded`、`reqComplete`、`reqAborted`、`reqCloseComplete`、`resCloseWritableFinished` 与相对时间；共享采样定时器 `unref()` 且只在存在未完成请求时运行；**不新增 `data` 监听器、不读取/记录请求体、密码、Token、Cookie 或 query 原值**（仅记录 `Content-Length` 数值、MIME 主类型、HTTP 版本、ALPN 与状态布尔/计数）。
- `summarizeRequestLifecycle(serverRequests)` 汇总未完成请求，写入 `evidence.requestLifecycle`，并在 `unfinishedCount > 0` 时输出脱敏诊断摘要。
- `scripts/ios-cookie-acceptance.mjs` 在 `https-server` 中间件挂载该诊断；`captureLog` 额外采集 `process == "com.apple.WebKit.Networking"` 的默认/错误级系统日志（`simulator-network-${phase}.log`，不开启 `--info/--debug`，同样脱敏），供复现时定位 NetworkProcess 侧 socket/TLS 状态。
- `2fa2df1` 补强 CA 信任安装失败信息：记录 `bootstatus` 与 `keychain` 耗时、退出码与错误对象文本（不含证书内容）；失败仍直接抛出，**无自动重试、不降低信任门槛**。
- 新增 `server/tests/request-lifecycle-diagnostics-r47.test.mjs`（覆盖正常完成、请求体未收完/客户端中止、响应未 finish 即 close、IDEMPOTENT 重复挂载、敏感字段不存在），全通过。

### 5.4 R47 运行中的真实失败记录（见 §9）

- **Run 202（commit `49939fe`）iOS Job 失败**：`xcrun simctl keychain add-root-cert` 安装 localhost 测试 CA 失败（退出码非 0 且 stdout/stderr 均为空，发生在 `bootstatus` 约 7 分钟后）；属于 macOS 托管 runner 模拟器信任库环境故障，失败发生在任何登录请求之前，与 OBS-46-5 无关。为此增加上述耗时/退出码诊断并提交 `2fa2df1`。
- **Run 203（commit `2fa2df1`）iOS Job 通过**：`ios-cookie-webview-acceptance` success，未复现 OBS-46-5；但 macOS Chromium Job 因托管 runner 容量排队 15 分钟被 GitHub 自动取消（`runner_name=""`、`steps=[]`、`logs` Blob 不存在，非测试失败）。
- **OBS-46-5 状态：仍未稳定复现（如实记录）**，保留 30 秒门槛与诊断证据采集能力，转入正式发布后真机/生产监控跟踪。

---

## 6. 任务 6：更新安全文档

| 要求 | 落地位置与内容 |
|---|---|
| 更新 iOS 16 验证状态 | `docs/security/TOKEN_STORAGE_THREAT_MODEL.md` §0 与 `docs/RELEASE_OPERATIONS_RUNBOOK.md`：`IPHONEOS_DEPLOYMENT_TARGET=16.0` 仅声明；runner 仅 iOS 26.5 运行时，`ios16RuntimeAvailable:false, ios16Attempted:false, ios16Verified:false, ios16Status:'runtime-unavailable-on-runner'` |
| 更新真实 iPhone 验证状态 | 同上：`physicalDevice.verified=false`，CI 仅 iPhone 17 / iOS 26.5 Simulator，模拟器结果不冒充真机 |
| 更新 WKWebView 验证状态 | 同上：iOS 26.5 模拟器（iPhone 17）远程 HTTPS `server.url` 来源形态已验证 Cookie 生命周期（登录/持久化/强杀重启恢复/退出清除/旧 Cookie 重放 401/验收桥隔离），证据 Run 196/198/200/201/203 |
| 更新 `capacitor://localhost` 验证状态 | 同上：`sourceModes.bundledLocalMode.tested:false, verified:false`；仅服务端 Origin/CSRF 合同测试覆盖，`__Host-` Secure Cookie 在自定义 scheme 下未实测 |
| 修正过时的项目目录描述 | `TOKEN_STORAGE_THREAT_MODEL.md` §0 明确 `client/ios` 工程自第 42 阶段 `0f659bb` 已入库并含 CI Job；保留第 1–11 节历史快照原文并加“以 §0 为准”的说明，未删除历史记录 |
| 保留历史审计报告 | `docs/security/` 下 R44/R45/R46 及其他既有报告全部保留 |
| 明确 API24 仅完成可行性验证 | `TOKEN_STORAGE_THREAT_MODEL.md` §0、`RELEASE_OPERATIONS_RUNBOOK.md` 未验证项段、本报告 §4 |
| 明确记录 7 项 plist High 已接受风险及接受依据 | `TOKEN_STORAGE_THREAT_MODEL.md` §0 表格逐项列明 7 个包、版本、接受理由与后续路径（详见 §7.9） |

---

## 7. 任务 7：R46 之后变更代码最终安全审计（10 个重点方向）

审计范围：`git diff bee2855..HEAD`（相对 main 共 226 个非报告文件变更）与 R47 本轮 15 个修改/新增文件（`git diff --name-only 6c99a2c..49939fe`）。**自动化测试通过不等于代码审计完成**；以下按四类口径严格区分。

| # | 重点方向 | 已实际验证 | 仅静态检查 | 仍无法验证 | 已接受风险 |
|---|---|---|---|---|---|
| 1 | 身份认证与会话管理 | 服务端 433 tests（含登录限流、密码哈希、Origin 校验、Cookie 属性、`auth_sessions` 撤销、CSRF 轮换）；Cookie E2E 16 tests + 异常恢复 4 tests；Node 24/26、生产模式门禁 | `server/src/routes/auth.js`、`server/src/services/authSessions.js`、`server/src/config/authTransport.js` 源码复核：cookie 模式拒 Bearer 不静默回退、生产默认 `bearer` 未改 Cookie-only | 生产真实域名与真实用户会话 | 无新增 P0/P1 |
| 2 | 家庭数据隔离 | 客户端 104 tests（逐键 `baseVersion`/`expectedFamilyId`、409 `family-scope-mismatch` 不污染元数据）；服务端家庭切换/同步契约测试；Docker `familySwitch` 实测；多标签 CSRF 10 tests | `server/src/services/mediaAccess.js` 签名绑定 `filename:familyId:userId:sessionId:expires` 并复核 `family_memberships` | — | 无 |
| 3 | 文件上传与媒体访问权限 | e2e `media-multipart-cookie-r41` 12 tests（失败不留半条媒体记录/残留文件、上传成功 SHA256 完整性）；API 26/34/36 真实媒体上传下载与权限弹窗拒绝/授权 | `server/src/services/mediaAccess.js` 验签与 `family_id` 条件查询、`server/src/routes/upload.js`、`X-Content-Type-Options: nosniff` | 真实设备媒体库权限 | 无新增 |
| 4 | SQLite 单实例锁与数据库持久化 | `node --test server/tests/single-instance-lock.test.mjs` 连续 3 轮 **26/26**（T1–T11 真实双进程故障注入）；`scripts/migration-rollback-drill-r41.mjs` `ok=true`（bearer→both→cookie→toBoth→toBearer）；`test-server-lock-teardown-r46.test.mjs` 0 次 `heartbeat_failed`；Docker 持久化与故障注入 | `server/src/models/database.js` `closeDatabase()`/`releaseInstanceLock` 顺序、锁目录释放失败显式置 `instanceLockReleaseError=true` 使门禁失败；`scripts/docker-volume-migrate.mjs` `assertBackupRealPaths` 修复 Windows 64 位 `ino` 精度舍入误报（仅非安全整数时追加 `bigint` 精确复核，不放行真实同一对象） | 极端断电/内核崩溃下的备份卷状态（有恢复演练与故障注入，未经真实断电） | 无 |
| 5 | Android Cookie 生命周期 | Run 202 API 26/34/36 `android-cookie-webview-acceptance` 产物均 `ok:true`（4 checks）；API 26 WebView 69 平台限制 `platformLimitation` 如实登记，由 `document.cookie` + CDP + `flush()` 落盘扫描 + 强杀重启 `/api/auth/me` 共同确认 | `acceptanceBridge` 源码集隔离（仅 `-PfvAcceptanceCookieBridge=true` Debug，Release 配置期/任务图期双重阻断，`android-build-acceptance` 真实反向验证） | 实体 Android 真机 | API 26 WebView 69 `getCookie` 排除 SameSite Cookie 的平台限制（已登记 `webview-getcookie-excludes-samesite`，不放宽 `SameSite=Lax`） |
| 6 | iOS WebView 请求链路 | iOS 26.5 模拟器 WKWebView 远程 HTTPS 生命周期通过（Run 203）；新增请求生命周期诊断单测全通过；Run 202 信任库失败与 Run 203/204 iOS 结果如实记录 | `scripts/ios-cookie-acceptance.mjs` 子进程 `childEnvWith` 剥离 `CAPACITOR_SERVER_URL`；`rejectUnauthorized:false` 仅用于连 `https://localhost:3101` 测试证书（不进生产） | iOS 16、真实 iPhone、`capacitor://localhost`；OBS-46-5 未稳定复现 | 测试夹具 `rejectUnauthorized:false` 仅限本地 localhost 测试服务 |
| 7 | 前端跨标签页会话隔离 | e2e `csrf-rotation-multitab-r41` 10 tests（轮换/旧响应不覆盖新会话/轮换失败不撤销会话）；`pwa-offline-cookie-r41` 11 tests（离线不伪造登录成功） | `client/src/utils/api.js`、`sessionGuard.js`、`storage.js` 的 `BroadcastChannel`/`sessionEpoch`/`X-Session-Tag` 逻辑复核 | 真实用户多设备并发 | 无新增 |
| 8 | Docker 运行权限 | CI `docker-deploy-acceptance` 通过；本机 `server/tests/docker-path-safety-r32.test.mjs`、`docker-volume-migration-safety.test.mjs`、`docker-shared-volume-r33.test.mjs` 全通过 | `Dockerfile:61 USER familyvault`、`docker-compose.yml cap_drop`、备份真实路径与独立挂载校验、非 root 与只读加固 | 生产宿主机内核级隔离 | 无新增 |
| 9 | 生产依赖安全状态 | `node scripts/dependency-security-gate.mjs` → `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；服务端生产依赖闭包 107 包、installScripts=0、critical=0、high=0 | `npm audit` 全量 total=0 与 `dependency-dispositions.json`（26 条 = 19 fixed + 7 accepted）核对 | 上游新披露 0day | 7 项 `plist` High（见 §7.9） |
| 10 | CI 是否存在跳过、降级或隐藏失败 | 最终 Run 207 `completed/success`（18 success + 1 按设计 skipped）；逐 Job 与日志复核（§9）：无 `continue-on-error`、无测试命令 `|| true`、无超时下调；`if: always()` 仅用于产物上传；API24 跳过有明确设计依据与证据 | `.github/workflows/ci.yml` 13 个 Job 定义审计；`server/tests/ci-actions-docker-deps.test.mjs` 契约测试通过；macOS Chromium 分流 `macos-15-intel` 仅改 runner 架构、测试/超时/断言不变 | 托管 macOS arm64 runner 容量波动（Run 202/203/204/205/206 全部真实记录） | 无 |

### 7.9 7 项 `plist` High 正式接受风险（accepted）

`docs/security/dependency-dispositions.json` 维持 26 条 = 19 `fixed` + 7 `accepted`，本轮未改状态、未强制 override（不把 `npm audit total=0` 解读为已修复）：

| 包 | 锁文件版本 | 引入链 | 上游约束 | 状态 |
|---|---|---|---|---|
| `plist` | `3.1.1` | `@capacitor/cli`、`native-run`、`xcode→simple-plist`、`@trapezedev/project` | 均 `^3.x`；修复版 `5.x` 为 ESM 主版本，与 CommonJS 构建链不兼容 | accepted |
| `simple-plist` | `1.3.1` | `xcode@4.0.0` | `plist ^3.0.5` | accepted |
| `xcode` | `4.0.0` | `@capacitor/cli@9.2.0`、`@trapezedev/project@7.1.13` | `simple-plist ^1.3.1` | accepted |
| `native-run` | `2.1.0` | `@capacitor/cli@9.2.0` | `plist ^3.1.0` | accepted |
| `@capacitor/cli` | `9.2.0` | `client` dependencies（构建 CLI，不进运行时产物） | `plist ^3.1.0` | accepted |
| `@capacitor/assets` | `4.0.0` | 根/客户端 devDependencies | 经 `@trapezedev/project ^7.0.10` | accepted |
| `@trapezedev/project` | `7.1.13` | `@capacitor/assets@4.0.0` | `plist ^3.0.4`、`xcode ^4.0.0` | accepted |

**接受依据**：全部位于构建/CLI/开发机工具链（`GHSA-rwwr-mcmf-whxp` 递归解析 DoS），不进入 server 生产依赖闭包与 Android APK/iOS 运行时产物；无兼容的上游修复版本，不强行 override。后续路径：待上游迁移 `plist 5.x+` 后升级、复验 `cap sync`/资源生成并关闭 accepted 记录。

---

## 8. 测试命令与真实执行结果（本机 Windows）

证据目录：`C:/Users/16560/WorkBuddy/2026-12-26-16-02-12/r47-evidence/`。

| 命令 | 真实结果 | 日志 |
|---|---|---|
| `node --test server/tests/*.test.mjs` | **433 tests / 431 pass / 0 fail / 2 skipped**（Windows POSIX 条件跳过），退出码 0 | `server-tests-r47-final.log` |
| `node --test client/tests/*.test.mjs` | **104/104 pass**，退出码 0 | `client-tests-r47.log` |
| `npm test` | **22/22 pass**，退出码 0 | `root-tests-r47.log` |
| `node --test server/tests/single-instance-lock.test.mjs`（连续 3 次） | 每次 **26/26 pass**，退出码 0 | `lock-test-r47-1..3.log` |
| `node scripts/migration-rollback-drill-r41.mjs` | `MIGRATION_ROLLBACK_DRILL_RESULT={"ok":true,...}`，退出码 0 | `drill-r47.log` |
| `node scripts/dependency-security-gate.mjs` | `GATE_RESULT={"ok":true,"errors":0,"warnings":0}` | `r47-deps-gate.log` |
| `npm run build` + `node scripts/verify-client-build.mjs` | `CLIENT_BUILD_RESULT={"ok":true,"errors":0,"precacheCount":78,"precacheCandidates":74,"thresholds":{"minJs":16,"minCss":15,"pages":15}}` | `client-build-r47.log`、`verify-build-r47.log` |
| `node --test server/tests/android-api24-feasibility.test.mjs server/tests/android-gradle-supply-chain-r47.test.mjs server/tests/android-emulator-acceptance.test.mjs server/tests/ci-actions-docker-deps.test.mjs` | 全通过 | 见 §1–§4 |
| `node --test server/tests/request-lifecycle-diagnostics-r47.test.mjs server/tests/ios-cookie-acceptance.test.mjs` | 全通过（11/11 iOS 单测） | `ios-unit-r47-after-fix.log` |
| Cookie E2E 5 个文件（`cookie-transport-r41`、`media-multipart-cookie-r41`、`csrf-rotation-multitab-r41`、`pwa-offline-cookie-r41`、`auth-recovery-cookie-r43`） | **16 + 12 + 10 + 11 + 4 = 53 tests / 53 pass**，退出码 0 | `local-e2e-*.log` |
| 卷路径安全 15 次连续复跑 + 修改后 3 个相关测试文件 | 15/15 无失败；`docker-path-safety-r32` + `docker-volume-migration-safety` + `docker-shared-volume-r33` 全通过 | `r32-flake-1..15.log` |

**失败记录（如实保留）**：服务端全量测试首次运行（`server-tests-r47.log`）中 `docker-path-safety-r32.test.mjs` 出现一次 Windows 64 位 `lstat().ino` IEEE-754 精度舍入导致的误报；经 3000 对目录碰撞率检测与 15 次单文件连跑定位后，在 `scripts/docker-volume-migrate.mjs` 仅对非安全整数 `ino` 追加 `bigint` 精确比对修复，并补充回归测试，后续 `server-tests-r47-run2.log` 与 `server-tests-r47-final.log` 均 0 fail。

---

## 9. 完整 CI Run 链接与各 Job 状态

分支 `fix/family-switch-data-leak`，工作流 `CI`（`pull_request` 事件，19 个 Job 中 18 个必需 + 1 个按设计跳过的 API24 模拟器 Job）。

### 9.1 R47 提交链与 Run 时间线

| Run | commit | created_at (UTC) | 结论 | 说明 |
|---|---|---|---|---|
| [Run 202](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52470841424) | `49939fe` | 07:13:06Z | `completed/failure` | 17 success + 1 failure（iOS CA 信任库安装）+ 1 skipped；详见 §9.2 |
| [Run 203](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52473719640) | `2fa2df1` | 07:33:05Z | `completed/failure` | 17 success + 1 cancelled（macOS Chromium 未获 runner）+ 1 skipped；iOS success；详见 §9.3 |
| [Run 204](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52476069872) | `0e84b91` | 07:49:41Z | `completed/failure` | 17 success + 1 cancelled（macOS Chromium 未获 runner）+ 1 skipped；iOS success；详见 §9.4 |
| [Run 205](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52478371062) | `25394f9` | 08:05:44Z | `completed/failure` | 17 success + 1 cancelled（macOS Chromium 未获 runner）+ 1 skipped；iOS success；详见 §9.4 |
| [Run 206](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52480782629) | `07581c3` | 08:21:36Z | `completed/failure` | 16 success + 3 cancelled（全部 macOS arm64 Job 未获 runner）+ 1 skipped |
| [Run 207](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52483290111) | `ef409ef` | 08:37:53Z | **`completed/success`** | 18 success + 1 按设计 skipped；macOS Chromium 分流至 `macos-15-intel`（测试/超时/断言不变），详见 §9.5 |
| [Run 208](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52485155752) | `23af108` | 08:50:02Z | `completed/failure` | 纯文档提交；17 success + 1 cancelled（iOS arm64 runner 容量排队 15 分钟）+ 1 skipped；详见 §9.6 |
| [Run 201](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52461905358)（R46 基线） | `6c99a2c` | 06:08:38Z | `completed/success` | 18 success + 1 skipped，R46 安全基线 |

### 9.2 Run 202（`49939fe`）逐 Job 状态与失败日志

- 17 success：`build-and-smoke`、`node-runtime-compat (Node 24)`、`node-runtime-compat (Node 26)`、`windows-ntfs-recovery (Windows NTFS)`、`browser-cookie-cross-platform (windows-latest / chromium)`、`browser-cookie-cross-platform (macos-latest / chromium)`、`browser-cookie-cross-platform (macos-latest / webkit)`、`docker-deploy-acceptance`、`cookie-e2e-and-migration`、`android-build-acceptance`、`android-api24-feasibility`、`android-emulator-acceptance (API 26/34/36)`、`android-cookie-webview-acceptance (API 26/34/36)`。
- 1 skipped：`android-api24-emulator`（`feasible=false`，按设计跳过=未做运行时验证）。
- **1 failure**：`ios-cookie-webview-acceptance`（job `162321867427`，07:18:10–07:27:02Z）。
  失败日志 `r47-evidence/run202-ios-job.log` 第 223 行：
  `[ios-cookie] 执行失败：Error: 向 iOS 模拟器信任库安装 localhost 测试 CA 失败（xcrun simctl keychain add-root-cert）：`
  错误详情为空，发生在 `bootstatus -b` 约 7 分钟后、安装 App 与启动测试服务之前。属于 macOS 托管 runner 模拟器信任库故障，**不是代码回归或 OBS-46-5 复现**。为此在 `2fa2df1` 增加 `bootElapsedMs`/`keychainElapsedMs`/`status`/`error` 诊断输出，未加自动重试、未降低门槛。

### 9.3 Run 203（`2fa2df1`）逐 Job 状态与取消原因

- 17 success：包含 `ios-cookie-webview-acceptance`（job `162331279841`，07:33:08–07:40:34Z，**通过**，未复现 OBS-46-5）与 `browser-cookie-cross-platform (macos-latest / webkit)`（job `162331279898`）、全部 Android API 26/34/36、Node 24/26、NTFS、Docker、Cookie E2E、迁移回滚、Android 构建、API24 feasibility、Windows Chromium、Build and Smoke。
- 1 skipped：`android-api24-emulator`（按设计）。
- **1 cancelled**：`browser-cookie-cross-platform (macos-latest / chromium)`（job `162331279768`，07:33:05–07:48:06Z）。API 显示 `runner_name=""`、`runner_group_name=""`、`steps=[]`，日志下载返回 `BlobNotFound`——Job 从未获得托管 runner，排队 15 分钟后被 GitHub 自动取消；与 R46 macOS 容量不足同类，**未主动取消 Job，非测试失败**。

### 9.4 Run 204 / Run 205 全量复核（macOS 托管 runner 容量持续不足）

两次空提交触发的完整 CI（代码与 `2fa2df1` 完全一致，仅为重新调度全部 19 个 Job）均呈现同一模式：

| Run | 17 个 success | 1 个 cancelled | 1 个 skipped |
|---|---|---|---|
| Run 204（`0e84b91`） | 含 `ios-cookie-webview-acceptance`（`162339006230`，07:49:45–07:59:32Z）、`browser-cookie-cross-platform (macos-latest / webkit)`（`162339006466`，07:59:45–08:00:49Z）及全部 Node 24/26、NTFS、Windows Chromium、Android API 26/34/36、Cookie/Docker/迁移/构建 | `browser-cookie-cross-platform (macos-latest / chromium)`（`162339006637`，07:49:42–08:04:43Z，`runner_name=""`, `steps=[]`，排队 15 分钟未获 runner） | `android-api24-emulator`（按设计） |
| Run 205（`25394f9`） | 含 `ios-cookie-webview-acceptance`（`162346556568`，08:05:47–08:17:28Z）、`browser-cookie-cross-platform (macos-latest / webkit)`（`162346556633`，08:05:47–08:06:51Z）及全部其余必需 Job | `browser-cookie-cross-platform (macos-latest / chromium)`（`162346557023`，08:05:44–08:20:45Z，`runner_name=""`, `steps=[]`，排队 15 分钟未获 runner） | `android-api24-emulator`（按设计） |

与 Run 202 的 macOS Chromium `success` 对比可确认：该 Job 在 R47 代码下**已真实通过**（Run 202，07:18:10–07:19:38Z），Run 203/204/205 的取消均为 GitHub 托管 macOS arm64 runner 容量排队超时（且 PAT 无 `actions:write` 无法局部重跑单个 Job），**不是测试失败，也未为其添加跳过、超时延长或 runner 降级配置**。同一 `macos-latest / chromium` 矩阵在 Windows 侧 Run 202/203/204/205 全部 success，macOS WebKit 在 Run 202/203/204/205 全部 success。

Run 206（`07581c3`，08:21:36–08:36:38Z）中全部 3 个 macOS arm64 Job（iOS、WebKit、Chromium）均排队 15 分钟未获 runner 被 GitHub 自动取消（16 success + 3 cancelled + 1 skipped）。由于 PAT 无 `actions:write` 权限不能局部重跑单个 Job，且持续排队属于托管平台容量问题而非测试缺陷，R47 在 `ef409ef` 将 `browser-cookie-cross-platform` 矩阵中的 macOS Chromium 由 `macos-latest`（arm64）分流至 `macos-15-intel`（x64）：**测试命令、浏览器引擎、30 分钟超时、断言与必需 Job 均不变，仍为真实 macOS Chromium 验收并额外覆盖 x64 架构**；macOS WebKit 与 iOS WKWebView 仍保留 `macos-latest`（arm64）。同架构 `macos-latest / chromium` 已在 Run 202（commit `49939fe`）真实通过。

### 9.5 Run 207（`ef409ef`）最终全量 CI 验收：`completed/success`

Run 207（08:37:53–08:48:14Z）**18 success + 0 failure + 0 cancelled + 1 skipped**，逐 Job 状态：

| Job | 状态 | 时间（UTC） |
|---|---|---|
| `build-and-smoke` | success | 08:38:00–08:42:21 |
| `node-runtime-compat (Node 24)` | success | 08:37:59–08:39:26 |
| `node-runtime-compat (Node 26)` | success | 08:38:01–08:39:30 |
| `windows-ntfs-recovery (Windows NTFS)` | success | 08:37:56–08:40:51 |
| `browser-cookie-cross-platform (windows-latest / chromium)` | success | 08:37:55–08:39:09 |
| `browser-cookie-cross-platform (macos-15-intel / chromium)` | success | 08:43:12–08:44:53 |
| `browser-cookie-cross-platform (macos-latest / webkit)` | success | 08:42:57–08:43:58 |
| `docker-deploy-acceptance` | success | 08:38:00–08:39:55 |
| `cookie-e2e-and-migration` | success | 08:38:11–08:41:01 |
| `android-build-acceptance` | success | 08:38:01–08:42:27 |
| `android-api24-feasibility（独立工作树真实构建）` | success | 08:37:59–08:38:38 |
| `android-emulator-acceptance (API 26)` | success | 08:37:59–08:43:48 |
| `android-emulator-acceptance (API 34)` | success | 08:38:04–08:42:02 |
| `android-emulator-acceptance (API 36)` | success | 08:38:00–08:43:39 |
| `android-cookie-webview-acceptance (API 26)` | success | 08:38:01–08:42:16 |
| `android-cookie-webview-acceptance (API 34)` | success | 08:38:00–08:41:45 |
| `android-cookie-webview-acceptance (API 36)` | success | 08:38:00–08:42:54 |
| `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)` | success | 08:37:56–08:48:13 |
| `android-api24-emulator` | **skipped（按设计）** | 08:38:38 |

Run 207 iOS 产物 `ios-cookie-webview-evidence`（artifact `18128822396`）核验：`ios-acceptance-result.json` `ok:true`；`evidence.requestLifecycle={"total":29,"finished":29,"unfinishedCount":0,"unfinished":[]}`；4 个 `simulator-network-*.log` 已生成；`physicalDevice.verified=false`、`sourceModes.bundledLocalMode.tested=false, verified=false`，如实保留未验证项。**OBS-46-5 在 Run 203/204/205/207 多次 iOS 真实运行中均未复现，但无法证明已根除，继续作为观察项跟踪。**

### 9.6 Run 208（纯报告提交 `23af108`）与最终状态说明

Run 208（08:50:02–09:05:04Z）为纯文档提交（仅新增本报告，代码与 `ef409ef` 完全一致）：17 success + 1 cancelled + 1 skipped。被取消的是 `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)`（job `162369184727`，08:50:02–09:05:03Z，`runner_name=""`、`steps=[]`），同样是托管 macOS arm64 runner 排队 15 分钟未获资源；同次 `macos-15-intel / chromium` 与 `macos-latest / webkit` 均 success。该取消不是代码或测试失败，**最终代码与 CI 配置的完整绿色 CI 证据为 Run 207（`completed/success`）**。

---

## 10. 未解决问题、风险、退出条件与下一阶段建议

### 10.1 尚未解决的问题与仍无法验证项

1. **OBS-46-5**：iOS 登录 POST 请求单次挂起未稳定复现；已补齐非侵入请求生命周期诊断与 `com.apple.WebKit.Networking` 日志采集，保留 30 秒门槛，发布后继续监控。
2. **iOS 16 运行时**：runner 无 iOS 16 模拟器运行时，`deploymentTarget=16.0` 不构成运行验证。
3. **真实 iPhone**：未验证，模拟器结果不冒写真机。
4. **`capacitor://localhost`（bundledLocalMode）**：未在 WKWebView 验证 `__Host-` Secure Cookie 写入与回传；仅服务端 Origin/CSRF 合同覆盖。
5. **Android API 24 运行时**：仅构建可行性验证，低于 Capacitor 9 官方 API 26+ 下限，按设计跳过模拟器运行。
6. **Android 实体真机 / Chrome 设备级、原生 Safari 真机**：未验证。
7. **API 26 WebView 69 平台限制**：`getCookie()` 排除 SameSite Cookie，已用组合证据链确认持久化，不放宽 `SameSite=Lax`。
8. **托管 runner 容量波动**：Run 203 macOS Chromium 排队取消属平台容量问题，已由全量 CI 复核确认，不留降级配置。

### 10.2 已正式接受的风险

- 7 项 `plist` 工具链 High（`accepted`，依据见 §7.9）。
- `TOKEN_STORAGE_THREAT_MODEL.md` 既有已登记风险（localStorage Token 同源 XSS 理论面、测试夹具 localhost `rejectUnauthorized:false` 等），维持原接受/迁移计划，本轮无新增 P0/P1。

### 10.3 是否达到安全整改阶段退出条件

| 条件 | 判定 | 依据 |
|---|---|---|
| 1. 没有未解决的 P0/P1 安全问题 | **满足** | §0、§7 |
| 2. 身份认证、家庭数据隔离和媒体访问权限经过验证 | **满足** | §7 行 1–3，本地 E2E 与 CI 实测 |
| 3. 数据库单实例锁和持久化机制经过验证 | **满足** | §7 行 4（26/26×3 + 演练 + Docker） |
| 4. 所有要求执行的 CI 项目通过 | **满足（最终代码/CI Run 207）** | §9.5 Run 207 `completed/success`（18 success + 1 按设计 skipped）；Node 24/26、API 26/34/36、iOS WKWebView、NTFS、Windows/macOS Chromium、macOS WebKit、Docker、Cookie E2E、迁移回滚、Android 构建、Build and Smoke 全部 success。纯文档提交 Run 208 的 iOS arm64 runner 容量取消如实记录于 §9.6 |
| 5. 所有跳过项和无法验证项都有明确说明 | **满足** | §4、§7、§10.1 |
| 6. 剩余风险有记录、有依据、有后续处理建议 | **满足** | §7.9、§10.2、§10.4 |
| 7. 最终审计报告完整 | **满足** | 本报告十项内容齐全 |

**结论：达到 R47 安全整改阶段退出条件。** 不再无限增加安全整改轮次，冻结安全基线并转入正式发布准备与产品功能开发；PR #2 须经 ChatGPT 独立复核后方可合并与部署。

### 10.4 下一阶段建议

1. 冻结 R47 安全基线，PR #2 交由 ChatGPT 独立复核，**未经复核不得合并、不得部署生产**。
2. 发布准备阶段补充真实 iPhone / iOS 16 设备（或运行时镜像）与 Android 实体真机核验；若产品需要 `capacitor://localhost` 打包模式，单独立项验证 `__Host-` Cookie 在自定义 scheme 下的行为。
3. 上线后对 `/api/auth/login` 增加请求生命周期指标监控（沿用本报告非敏感字段口径），持续观察 OBS-46-5 是否复现。
4. 跟踪 `@capacitor/cli`/`xcode`/`native-run`/`@trapezedev/project` 上游对 `plist 5.x+` 的兼容升级，关闭 7 项 accepted 记录。
5. 转入正式发布准备与产品功能开发，不再无限追加安全整改轮次。

---

## 附录：R47 修改文件清单与交付清单

### A.1 修改/新增文件（15 个，`git diff --name-only 6c99a2c..49939fe`）

| 文件 | 类别 | 说明 |
|---|---|---|
| `scripts/android-emulator-acceptance.mjs` | 修改 | 删除 `disableSystemUi()`、`pm disable-user`、`pm enable`、`parseSystemUiDisabled()` 与 `systemUiDisabled` 快照；保留服务绑定检查 |
| `client/android/gradle/wrapper/gradle-wrapper.properties` | 修改 | 新增官方 `distributionSha256Sum` |
| `client/android/settings.gradle` | 修改 | 官方仓库优先、阿里云镜像后置兜底并注明信任边界 |
| `scripts/android-api24-feasibility.mjs` | 修改 | 分离 `buildVerification`/`runtimeVerification` 与 5 项兼容性检查 |
| `scripts/ios-cookie-acceptance.mjs` | 修改 | 挂载请求生命周期诊断、采集 WKWebView Networking 进程日志、补强 CA 失败诊断信息 |
| `scripts/request-lifecycle-diagnostics.mjs` | 新增 | 非侵入、脱敏的服务端请求生命周期观测（仅验收夹具） |
| `scripts/docker-volume-migrate.mjs` | 修改 | 大整数 `ino` 精度舍入误报的 `bigint` 精确复核 |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 修改 | 更新未验证项精确状态（iOS16/真机/WKWebView/`capacitor://localhost`/API24） |
| `docs/security/TOKEN_STORAGE_THREAT_MODEL.md` | 修改 | 新增 §0 当前工程与平台验证现状，修正过时目录描述，保留历史原文 |
| `.github/workflows/ci.yml` | 修改 | API24 模拟器 Job 名称明确按设计跳过=未做运行时验证；macOS Chromium 分流 `macos-15-intel` 规避 arm64 容量排队（测试与门槛不变） |
| `server/tests/android-api24-feasibility.test.mjs` | 修改 | 构建/运行时分离与兼容性检查断言 |
| `server/tests/android-emulator-acceptance.test.mjs` | 修改 | 删除 SystemUI 启停测试并新增无死代码残留断言 |
| `server/tests/android-gradle-supply-chain-r47.test.mjs` | 新增 | Wrapper 官方哈希与仓库优先级契约 |
| `server/tests/request-lifecycle-diagnostics-r47.test.mjs` | 新增 | 请求生命周期诊断与脱敏契约 |
| `server/tests/docker-path-safety-r32.test.mjs` | 修改 | 非安全整数 `ino` 舍入碰撞回归测试 |

### A.2 交付清单

1. R47 全部代码修改：已提交并推送至 `fix/family-switch-data-leak`（`49939fe`、`2fa2df1`、`0e84b91`、`25394f9`、`07581c3`、`ef409ef` + 本报告提交）。
2. 修改文件清单：见 A.1。
3. 每项遗留问题的处理结果：见 §1–§6。
4. 测试命令及真实执行结果：见 §8；本地证据目录 `../r47-evidence/`。
5. 完整 CI Run 链接及各 Job 状态：见 §9（含 Run 202 失败与 Run 203 取消的原始日志与证据）。
6. 尚未解决的问题和风险说明：见 §10.1–§10.2 与 §7.9。
7. 最终安全审计报告：本文件 `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R47.md`。

**严格限制遵守情况**：未直接修改 `main`，未合并 PR #2，未部署生产，未操作真实用户数据/生产备份，未删除历史审计报告，未降低安全检查门槛，未跳过失败测试，未将模拟器结果冒充真机，未将 API24 构建通过冒充运行通过，未更换 SQLite/sql.js 架构，未引入 Redis，未改为 Cookie-only 认证。
