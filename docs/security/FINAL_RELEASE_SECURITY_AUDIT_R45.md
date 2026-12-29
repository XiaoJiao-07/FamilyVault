# FamilyVault 第四十五阶段：全量审计补完与发布门禁稳定性整改（R45）

- 审计基准：PR #2 `fix/family-switch-data-leak`，**代码 HEAD `838d75ce2c45d74feb0edc8b1c8f254fa276cda8`**（R45 第二轮修复提交，父 `03c61376a239a4459acd538c0ec27980284ab1ad`；`03c6137` 父 `a162d6dc7a12302ee2af128d42b04dfba1ea5fec` = R44 报告补录提交，代码树与 R44 审计基线 `ceb61bb` 相同）；文档提交 `24f0e1a`（本报告初版，仅新增本文档）及本修订提交（`24f0e1a` 之上仅改本文档：补充 Run `52318198890` 的 API 26 再次失败与结论修订）；两次文档提交均不改代码/测试/配置/依赖
- 对比基线：`main` @ `bee2855532c630ecfc8e071cfac48dffe76e1e4c`（本阶段未修改、未合并 PR #2）
- 审计执行：WorkBuddy（2026-12-28，第四十五阶段任务书）
- 证据目录：`../r45-evidence/`（API 26 失败现场 artifact 解压件 `api26-attempt8/`、`run52307923176/api26-art/`、`run52318198890/api26-art/`，本地根/服务端/客户端测试日志，各 CI Run 的 `run.json`/`jobs.json`/job 日志，54 个服务端测试文件静态扫描清单，通过运行对照日志 `passing-api26/`，脚本行数等）
- 严格限制确认：未修改 `main`；未合并 PR #2；未部署生产；未操作真实用户数据与真实备份；未启用生产 Cookie-only；未更换 SQLite；未引入 Redis；未删除任何既有测试；未降低/关闭任何安全门禁或验收断言；未允许验收桥进入正式 Release；所有 CI 首次失败（如有）均保留，不以重跑成功掩盖。

---

## 0. 结论摘要

| 维度 | 结论 |
| --- | --- |
| R44 审计覆盖率 | 229 个变更文件：A 档 52、B 档 31、C 档 146、D 档 0（C 档 146 为「仅自动化执行或元数据核对、未逐行」，不视为通过）。 |
| R45 覆盖增量 | 新增实质审计后：**A 档 70（30.6%）、B 档 75（32.8%）、C 档 84（36.7%）、D 档 0**。其中 8 个高风险脚本升为 A 档（7 个全文逐行 + `android-emulator-acceptance.mjs` 核心逻辑/修改区段逐行，按 R44 的 A 档口径「逐行阅读核心逻辑与关键分支」计入，但明确不是全篇逐行）；10 个重点服务端测试升为 A 档（逐行核对断言与验证对象）；其余 44 个服务端测试升为 B 档（静态扫描 + 实际执行，未逐行）。**剩余 84 个 C 档文件仍不表述为「通过」。** |
| 8 个高风险脚本审计 | 未发现「把失败误判为成功」「跳过失败步骤」「误触真实用户数据/生产数据库/真实备份」「Android/iOS 验收桥绕过 Release 隔离」的代码路径；全部验收均 fail-closed、临时目录前缀 + 标记 token 校验、清理限定于本次资源。发现 7 个 P3 观察项：`docker-acceptance` 汇总为声明式模板（P3-1）、Docker 不可用时兜底清理降级为跳过（P3-2）、`docker-volume-migrate` 路径包含判断误伤 `..foo` 与 `--expected-uid/gid=0` 不阻止（P3-3）、iOS 脚本子进程继承 `process.env` / 仅面向 localhost 测试服务的 `rejectUnauthorized:false` / bundledLocalMode 未测（P3-4）、`staging.mjs` 非 Linux 进程身份证据较弱（P3-5）、`verify-client-build` 静态阈值硬编码（P3-6）、`buildAcceptanceApk` SIGKILL 可能遗留工作区改动（P3-7）。 |
| 54 个服务端测试断言真实性 | 10 个重点文件全部经真实 Express/HTTP 请求、真实 SQLite（`createMemoryDatabase` 或磁盘库）查询、真实临时文件系统或真实子进程断言**磁盘/库内状态**，不是只看返回值；54 个文件静态计数 23,082 行、383 处 `test(`（运行时 381 tests）、5,177 处 `assert.`、`assert.ok(true)` 类空断言 0 处；6 个文件含平台条件跳过（Windows 本地跳过 2 项，均为 Linux 专属路径，Linux CI 执行）。mock 仅用于故障注入（`save(){throw}`、`writeSync` ENOSPC 等）且随后直接查库/查文件，不掩盖真实故障。 |
| Android API 26 专项整改 | 根因：R44 Run `52285223778` attempt 8 现场证据显示 `mKeyguardShowing=true` 且 `wm dismiss-keyguard` 因 adb shell（uid 2000）无 `CONTROL_KEYGUARD` 被 SystemUI 拒绝，`am start -W` 每轮挂满 60s，5 轮 `prepareAppInteraction` 耗尽。修复：只读锁屏探测 + 幂等用户输入解锁（KEYCODE_WAKEUP 224 → MENU 82 → 按屏幕尺寸上滑 → MENU 82），删除 `wm dismiss-keyguard`；`prepareAppInteraction` 单轮 `am start` 上限收紧为 20s，移除轮询内 force-stop SystemUI；`restoreSystemUiAfterPermissionStep` 改为「清残留进程 + 确认稳定新进程」；保留全部原有断言与必需项门禁（`OPTIONAL_CHECK_IDS=[]`），不延长总超时、不跳过任何步骤、**不降低任何验收检查**。本地单测 22/22。真实运行：第一轮 Run `52307923176`（`03c6137`）API 26 失败（`record-upload`，恢复判据误判残留 pid 6994）；第二轮 Run `52312484195`（`838d75c`）API 26 **22/22 真实通过**（`ok:true`、`restoreOk:true`、无应用 ANR/FATAL，9.2.1）；但第三轮 Run `52318198890`（`24f0e1a`，仅文档提交，代码与 `838d75c` 相同）API 26 **再次失败**（18 pass / 4 fail，`record-upload` 于 14:53:31 FAIL）：权限循环内仍保留的 `am force-stop` 于 14:49:19.996 命中 51ms 前刚 fork 的 SystemUI pid 8041，形成无服务僵尸进程（4.5、9.3）。**结论：同一代码树 1 次通过、1 次失败，API 26 门禁仍为间歇性失败；P2-2 未闭环（部分修复）**，不得重跑至通过或以延长超时/跳过处理；API 34/36 与 Cookie WebView API 26/34/36 各轮均通过。 |
| Android Release 签名门禁（审计附带修复） | `client/android/app/build.gradle` 新增 `FV_RELEASE_SIGNING_REQUIRED` 任务图期门禁：缺少 `client/android/keystore.properties` 时任何 Release 任务直接失败，阻断「无 keystore 静默回退 debug 签名」。CI `android-build-acceptance` 通过（用临时签名文件，脚本 `finally` 清理）。 |
| SQLite 单实例防护 | 本阶段**只交付技术设计与故障测试方案，未实施**：比较 4 类机制后建议「数据目录独占锁（原子目录锁 + 持有者令牌 + 心跳/存活探测 + 写前校验）在启动时获取」作为应用层唯一可靠强制，编排层单副本（`deploy.replicas: 1` + `stop-first`）作为外层约束；覆盖陈旧锁、锁被删除/替换、同时启动、Windows/Linux 差异、容器重启与卷迁移、释放失败、锁与库状态不一致 7 类边界，并给出 12 项故障测试用例（第 5 节）。不换 SQLite、不引入 Redis、不改多实例。 |
| 依赖风险 | `package-lock.json` 随 Capacitor 9.2.0 工具链升级共 56 新增 / 72 删除 / 45 变更；`plist@3.1.1` 未被强制覆盖，7 项 `plist` High 告警维持 `accepted`（未改 `fixed`），`dependency-dispositions.json` 未改动。 |
| 跨平台未验证项目 | G1–G9 结论与 R44 一致：真机、iOS 16 运行时、实体 Android、原生 Safari、本地打包资源模式、Cookie ≥7 天长期持久化、客户端版本覆盖率、生产灰度监控、生产类环境回滚演练均**未验证**。 |
| 最新 CI 结果 | 代码 HEAD `838d75c`：Run `52312484195`（attempt 1）**success 16 / skipped 1 / cancelled 2 / failure 0**——Android API 26（22/22）、API 34、API 36、Cookie WebView 26/34/36、android-build-acceptance、build-and-smoke、Node 24/26、Windows NTFS、Docker、cookie E2E+迁移演练、Windows Chromium、macOS WebKit 全部 success；`ios-cookie-webview-acceptance` 与 `macos-latest / chromium` 因托管 macOS runner 排队 15 分钟被取消（0 步），attempt 2 仅重跑这两个被取消的 job，仍于 15 分钟处被取消（9.2.3）。**文档提交 `24f0e1a`（仅新增本报告，代码与 `838d75c` 相同）：Run `52318198890`（attempt 1）success 15 / skipped 1 / cancelled 2 / failure 1——`android-emulator-acceptance (API 26)` 再次失败于 `record-upload`（18 pass / 4 fail，同一僵尸进程竞态，9.3），iOS 与 macOS Chromium 再次被取消（macOS WebKit success）**。更早 Run `52307923176`（HEAD `03c6137`，attempt 1）为真实失败（API 26 `record-upload` + iOS runner 退化），现场完整保留、未以重跑覆盖（9.1）。 |
| 是否具备进入最终验收条件 | **尚不具备进入最终验收条件（两项阻断）**：① Android API 26 门禁仍间歇性失败——同一代码树（`838d75c`）Run `52312484195` 通过、Run `52318198890` 失败，根因是权限步骤循环内 `am force-stop` 与 AMS 重启 fork 的竞态（P2-2 未闭环）；② HEAD 上 iOS WKWebView 模拟器与 macOS Chromium 连续三轮均因外部 macOS runner 排队 15 分钟被取消（0 步），无执行证据。全量审计已补完、首次失败现场完整保留、真实通过证据（9.2.1）有效但不构成稳定性。在两项关闭前不加盖「CI 全绿」，不合并 PR #2、不部署、不启用生产 Cookie-only（第 10 节）。 |

---

## 1. R44 审计覆盖率与 R45 覆盖增量（对应任务书第六项第 1、2 条）

### 1.1 R44 覆盖率（基线，来自 `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R44.md` 第 1 节）

| 档位 | 定义 | R44 数量 | 占比 |
| --- | --- | --- | --- |
| A | 逐行阅读核心逻辑与关键分支 | 52 | 22.7% |
| B | 结构审查 + 关键路径/差异抽查 | 31 | 13.5% |
| C | 仅自动化执行或元数据核对，未逐行阅读 | 146 | 63.8% |
| D | 未检查 | 0 | 0% |
| **合计** | | **229** | 100% |

R44 的 146 个 C 档集中在：54 个服务端测试文件、10 个客户端测试、14 个 e2e 文件、4 个根目录测试、28 个文档、7 个依赖/仓库配置、23 个 Android/iOS 原生资源与工程元数据、10 个验收/迁移脚本。

### 1.2 R45 覆盖增量

| 档位 | R44 | R45 增/减 | R45 后 | 说明 |
| --- | --- | --- | --- | --- |
| A | 52 | +18 | **70** | 7 个脚本全文逐行（`docker-acceptance`、`docker-volume-migrate`、`ios-cookie-acceptance`、`staging-acceptance`、`staging`、`upgrade-acceptance`、`verify-client-build`）+ 1 个脚本核心逻辑/修改区段逐行（`android-emulator-acceptance`，按 R44 A 档口径计入）+ 10 个重点服务端测试逐行 |
| B | 31 | +44 | **75** | 其余 44 个服务端测试：逐文件静态扫描（验证方式标签、断言形态、mock/条件跳过）+ 本地/CI 实际执行，未逐行 |
| C | 146 | −62 | **84** | 未在本轮获得逐行/扫描级证据的文件仍为 C，**不表述为通过** |
| D | 0 | 0 | **0** | |
| 合计 | 229 | — | **229** | |

> 口径声明：本表严格按「实际阅读/扫描到的事实」登记，未把任何仅运行过或只做元数据核对的文件改写为 A。`android-emulator-acceptance.mjs` 虽计入 A 档，但其审计范围为「核心流程、全部检查项与 R45 修改区段的逐行阅读」，不是 4,123 行全篇逐行，本报告第 2.1 节写明。

### 1.3 R45 新增实质审计文件清单

**A 档（全文逐行，7 个）**：`scripts/docker-acceptance.mjs`（1,449 行）、`scripts/docker-volume-migrate.mjs`（1,628 行）、`scripts/ios-cookie-acceptance.mjs`（1,347 行）、`scripts/staging-acceptance.mjs`（542 行）、`scripts/staging.mjs`（924 行）、`scripts/upgrade-acceptance.mjs`（486 行）、`scripts/verify-client-build.mjs`（118 行）。
**A 档（核心逻辑/修改区段逐行，1 个）**：`scripts/android-emulator-acceptance.mjs`（审计时 4,123 行；两轮修复后 4,154 行；非全篇逐行）。
**A 档（重点服务端测试，10 个）**：`auth-cookie-security-r40`、`auth-source-modes-r43`、`family-data`、`family-join`、`database-backup-recovery`、`media-durability`、`docker-volume-migration-safety`、`persistence-failure`、`recovery-session-revocation`、`release-restart-recovery`（均为 `server/tests/*.test.mjs`）。
**B 档（其余服务端测试，44 个）**：见第 3.1 节明细表。
**R45 重新核对（R44 已为 A/B 档，本轮复核当前 HEAD 内容）**：`client/android/app/build.gradle`、`client/android/build.gradle`、`client/android/settings.gradle`、`client/android/variables.gradle`、`client/android/gradle/wrapper/gradle-wrapper.properties`、`client/ios/App/App.xcodeproj/project.pbxproj`、`client/ios/App/App/FvAcceptanceCookieBridge.swift`、`client/ios/App/App/Info.plist`、`client/capacitor.config.ts`、`package-lock.json`（相对 `main` 的全部差异统计与关键包变更）、`docs/security/dependency-dispositions.json`、`docker-compose.yml`、`Dockerfile`、`docs/RELEASE_OPERATIONS_RUNBOOK.md`（第 14、26、27 节单实例相关）、`server/src/utils/runtimeDataGate.js`、`server/src/models/database.js`（持久化/恢复/锁相关函数）、`server/src/app.js`（启动顺序与单实例提示）、`scripts/android-build-acceptance.mjs`（签名门禁与 Release 桥扫描交互）。

---

## 2. 高风险脚本逐文件审计（任务一）

### 2.0 总览

| # | 文件 | 行数 | 实际审查范围与等级 | 临时目录/删除/清理 | 进程/设备操作 | 失败误判/超时/重试/跳过 | 误触真实数据/生产 | 验收桥/Release 隔离 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `scripts/android-emulator-acceptance.mjs` | 4,154（审计时 4,123） | 核心逻辑、全部检查项与 R45 两轮修改区段逐行；非全篇（A） | 服务端数据目录在 `os.tmpdir()/fv-emu-server-*`，`finally` 删除；失败快照仅写 CI artifact | 仅模拟器（`assertEmulator` 拒绝真机改设置）；`DeviceStateGuard` 捕获/恢复 hide_error_dialogs、锁屏、SystemUI 并回读校验 | 超时即抛错；重试仅 `attempt===1` 且系统回收进程且非应用崩溃，仅 4 处；未执行项记 fail；`OPTIONAL_CHECK_IDS=[]` | 测试服务端强制临时 DB/随机密钥/端口 3100 + `adb reverse`，不接触真实数据 | 验收桥仅 debug 验收构建；Release 由 `android-build-acceptance` 与 Gradle 门禁隔离 | 通过（A，见 2.1） |
| 2 | `scripts/docker-acceptance.mjs` | 1,449 | 全文逐行（A） | 项目前缀 `fvci-<ts>-<rand>`；`down -v --remove-orphans` 后按 project 标签/前缀清理并校验零残留；临时目录 `familyvault-docker-acceptance-*` | 仅 `docker` CLI；迁移辅助容器显式 `--user root` + `MIGRATION_HELPER`/`SKIP` 双标记 | 全部 `assert.*`，失败抛错终止；`run()` 超时/非零返回失败；无跳过分支（除 `--cleanup-state` 工具模式） | 随机 32 字节密钥仅内存，`sanitize` 脱敏输出；空 env 文件 + baseEnv 剔除宿主污染变量 | 不构建 Release 包（仅验收镜像），另由 `android-build-acceptance` 负责 Release 桥扫描 | 通过（A，观察项 P3-1、P3-2） |
| 3 | `scripts/docker-volume-migrate.mjs` | 1,628 | 全文逐行（A） | 不删除数据/备份；仅清理本次临时标记与迁移锁，删除后强制 fsync 父目录 | 仅由运维以 `--user root` 显式运行；须 `--yes`；信号 SIGTERM/SIGINT 处理后回滚 | 35 个故障注入点须 `FAMILYVAULT_MIGRATION_FAULT_INJECTION=1` 且 `--fault` 在白名单；失败分支区分 rollback/cleanup 状态，不报告假成功 | 只操作传入的 `--data-dir/--backup-dir`，refuse 符号链接/嵌套/同挂载源/危险权限 | 不涉及验收桥 | 通过（A，观察项 P3-3） |
| 4 | `scripts/ios-cookie-acceptance.mjs` | 1,347 | 全文逐行（A） | 构建产物/证据在 `client/ios/App/build/fv-acceptance`（已被 `client/ios/.gitignore` 忽略）；不删除仓库外路径 | `xcrun simctl`（仅模拟器）：boot/install/launch/terminate/uninstall/keychain add-root-cert（仅模拟器信任库）；不关闭 ATS | `runCmd` 超时/非零即抛（除 `allowFailure` 显式检查）；`record()` 任一检查失败即抛；阶段超时即失败并抓日志 | 隔离 HTTPS 测试服务端 127.0.0.1:3101 + 临时 CA + 随机测试账号；证据递归扫描禁止原始 JWT/Cookie | 三变体构建（验收 Debug 带条件 / 普通 Debug 无条件 / Release 无条件）+ 标记扫描 + pbxproj 不得含条件 + 生产配置恢复校验 | 通过（A，观察项 P3-4） |
| 5 | `scripts/staging-acceptance.mjs` | 542 | 全文逐行（A） | 仅 `familyvault-staging-` 临时 root；`cleanStaging` 拒绝无标记目录 decoy；每步 `finally` 兜底 | 以子进程启动 staging 服务端，停止后才改库/删文件 | 每步断言失败即 `throw`；无跳过、无重试；恢复/回滚均以真实 HTTP + 磁盘断言 | `assertNotProductionPath` 拒绝仓库 `data/` 与 `PRODUCTION_*`；`cleanStaging` 拒绝仓库 data | 不涉及验收桥 | 通过（A） |
| 6 | `scripts/staging.mjs` | 924 | 全文逐行（A） | `cleanStaging` 校验 marker token + 前缀 + `realpath`，先 stop 再重读 token 再删 | `spawn` detached 子进程写日志；OS 探针（Linux `/proc` 含 environ token/starttime、Windows tasklist、macOS ps）+ `/api/staging/identity` HMAC 挑战双重校验，失败 fail-closed | `verifyStagingProcess` 任一不符即拒绝停止/覆盖；仅 verified 才发 SIGTERM/SIGKILL；健康轮询超时抛错 | `assertSafeTempRoot` 强制位于 `os.tmpdir()`、禁止符号链接/根目录/生产路径 | 不涉及验收桥 | 通过（A，P3-5 平台差异说明） |
| 7 | `scripts/upgrade-acceptance.mjs` | 486 | 全文逐行（A） | 仅 `familyvault-upgrade-*` 临时目录，删除前 `realpath` 复核 | 子进程 `node server/src/app.js`，env 覆盖为临时 `DATABASE_PATH/UPLOAD_DIR/MEDIA_BACKUP_DIR`，剔除 staging 变量 | 真实 HTTP + 停服后 `sql.js` 读磁盘断言；降级（`user_version=99`）必须 20s 内非零退出且库字节不变；无跳过 | 全部临时目录，不接触真实数据 | 不涉及验收桥 | 通过（A） |
| 8 | `scripts/verify-client-build.mjs` | 118 | 全文逐行（A） | 不创建/删除文件，只读 `client/dist` | 无进程/设备操作 | 任一缺失即 `process.exitCode=1` 并输出失败原因；无跳过 | 只读构建产物 | 校验 `privacy.html`、禁止旧 `service-worker.js` | 通过（A，观察项 P3-6） |

> 行数合计 10,648 行（审计时 10,617 行；`android-emulator-acceptance.mjs` 两轮修复净增 31 行），其中全文逐行 6,494 行。

### 2.1 `scripts/android-emulator-acceptance.mjs`（4,154 行；审计时 4,123 行）

- **实际审查范围**：`step()` 重试机制、`parseCurrentFocus`/`isAppInForeground`、`dismissSystemCrashDialogs`、`wakeDeviceForInteraction`/`parseKeyguardShowing`/`isKeyguardShowing`、`restoreSystemUiAfterPermissionStep`（R45 第二轮重写）、`collectInteractionDiagnostics`、`prepareAppInteraction`（R45 第一轮收紧 `am start` 超时，第二轮移除轮询内反复 `force-stop SystemUI`）、`Device` 类（shell/startApp/keyevent/focusInfo/uiDump/tap/logcat/screenshot）、`DeviceStateGuard`（capture/setHideErrorDialogs/disableLock/disableSystemUi/restoreAll 回读校验）、`main()`（boot 截止 120s、测试服务端与 `adb reverse`、失败现场采集与脱敏、`finally` 清理、`evaluateAcceptanceGate`、入口 3s 后强制退出）、`buildAcceptanceApk`、`startCookieTestServer`、`evaluateAcceptanceGate` 与 `OPTIONAL_CHECK_IDS=[]`；**未逐行通读全部 4,154 行**。
- **失败是否可能被判成功**：不会。每个 `step()` 通过才记 `pass`，异常记 `fail`；前置失败后未执行的必需项一律记 `fail`（「前置检查失败，本项未执行」）；`device-settings-restored` 为必需项；`restoreAll()` 任一回读校验失败记入 errors 并整体失败；`OPTIONAL_CHECK_IDS` 为空数组，不存在被忽略的失败项；进程退出码 1。**R45 第一轮真实运行（Run `52307923176`）中该脚本如实将 `record-upload` 判为 FAIL 并使 job 失败，未出现把失败误判为成功。**
- **超时/重试/跳过**：`Device.shell` 默认 60,000ms；`bootDeadline` 120,000ms；`prepareAppInteraction` 5 轮、每轮 `startApp(20000)`（R45 第一轮由 60s 收紧到 20s）；`restoreSystemUiAfterPermissionStep` 总等待 `maxWaitMs=12000` + 残留等待 ≤4,000ms（R45 第二轮），超时返回 false 并记为未确认恢复，最终仍以 `mCurrentFocus` 判失败；等待页面有明确 `timeoutMs`，超时抛错不跳过；`step()` 仅在 `attempt===1 && opts.retryOnSystemKill && isSystemKilledWithoutAppCrash(...)` 时重试一次，全文件仅 4 处：`file-chooser`（有 `onRetry`：关闭旧 page 后在同一真实设备上从头重跑选择与上传）、`state-restore`（无 `onRetry`，仅重跑断言步骤）、`back-navigation`（`onRetry` 重新启动应用）、`record-permission-request`（无 `onRetry`）。**有副作用的 `record-upload` 不设重试**（未被 `retryOnSystemKill` 包裹），不会因重试重复录音/重复上传。
- **设备与数据边界**：`DeviceStateGuard.assertEmulator` 在非模拟器上拒绝修改系统设置；锁屏、隐藏错误弹窗、SystemUI 停用均先 `capture()` 原值，`finally` 逐项恢复并回读校验；测试服务端 `DATABASE_PATH` 指向 `os.tmpdir()/fv-emu-server-*`，密钥随机，`port 3100 + adb reverse`，`finally` 关闭服务端、移除 reverse、删除临时目录。
- **验收桥/Release**：模拟器验收使用 debug 验收构建，不产出 Release 包；Release 构建的桥隔离由 `client/android/app/build.gradle` 条件编译 + 配置期/任务图期双重阻断 + `scripts/android-build-acceptance.mjs` 的 APK/AAB 标记扫描负责（第 6 节）。
- **观察项**：
  - P3-7：`buildAcceptanceApk` 临时修改 manifest/network_security_config 并在 `finally` 恢复；若进程被强杀（SIGKILL）可能遗留工作区改动（仅影响 CI 临时工作树与本地工作区，不影响产物安全）——既有设计，本轮未改。
  - **P2-2 第二层根因（R45 第二次修复，`838d75c`，非新增编号）**：`restoreSystemUiAfterPermissionStep` 旧实现仅以 `pidof com.android.systemui` 非空判定恢复成功，无法区分「AMS 刚拉起且服务已绑定的新进程」与「服务已被 `am force-stop` 停止、但进程尚未退出的残留实例」；后者导致 API 26 在权限步骤后锁屏永久卡死（第 4.4 节）。已修复（清残留 → 等新 pid → settle 间隔内稳定性复读 → 移除 `prepareAppInteraction` 轮询内 force-stop），并补充单测；后续维护者不得再以单次 `pidof` 作为 SystemUI 恢复判据（残余设计约束见 P3-13）。

### 2.2 `scripts/docker-acceptance.mjs`（1,449 行）

- **实际审查范围**：全文 1–1,449 行逐行。
- **危险操作/清理**：只使用 `fvci-<时间戳>-<随机>` 独立 compose project；`cleanupDocker` 先 `compose -p <project> down -v --remove-orphans --timeout 10`，再按 `label=com.docker.compose.project=<project>`、容器名 `^/<container>$`、资源名前缀 `<project>` 精确清理容器/网络/卷，**不使用全局 prune**；清理后要求零残留，否则抛错。`cleanupOnly(statePath)`（CI 兜底）校验 `state.project` 以 `fvci-` 开头后才删除。
- **失败误判**：全部断言使用 `assert.*`，任何不满足即抛出并令 `step` 失败；最终汇总仅在全部步骤通过后输出；无「捕获异常后继续」或把失败记 success 的分支；无「重试直到通过」逻辑。
- **真实数据防护**：随机 JWT/MEDIA 密钥（各 32 字节 hex）、随机管理员/成员密码、随机邀请码，仅内存持有；`baseEnv` 先删除宿主可能注入的 `JWT_SECRET/MEDIA_SECRET/AUTH_*` 等变量；`composeArgs` 使用空 `--env-file`；日志输出经 `sanitize`/`registerSecret` 脱敏；测试卷均为本次 project 新建命名卷，迁移夹具全部由脚本内生成。
- **观察项**：
  - **P3-1（声明式汇总）**：脚本末尾 `DOCKER_ACCEPTANCE_RESULT` 的 `summary` 对象是静态模板（`ok: true`、`faultInjection.total: 35` 及 35 个 `true`、`strictPersistence.*`、`backupRealPathSafety.*` 等），并非从断言结果计算得出。当前与 35 个故障分支的实际断言一致（`faultResults` 逐项断言 `ok:false`/`durableMarker:false`/`marker.committed:false`/回滚状态/数据库哈希不变），但只要步骤通过，其内容即为声明值——属于维护性风险（若未来删减某个故障用例而忘记更新汇总，汇总会仍声称 35 项）。建议后续改为由 `faultResults` 动态生成。
  - **P3-2（兜底清理降级）**：`cleanupOnly` 在 Docker 守护进程不可用时记录「PASS 跳过兜底清理」并删除状态文件，此时无法验证容器/卷是否已清零。CI 正常路径不受影响（主流程 `cleanupDocker` 要求零残留），但故障场景下状态文件被删会丢失残留审计线索。建议保留状态文件并标记 `cleanup-skipped-docker-unavailable`。
- 结论：不存在把失败误判为成功、误删非本次 project 资源或泄露密钥的路径；通过（A）。

### 2.3 `scripts/docker-volume-migrate.mjs`（1,628 行）

- **实际审查范围**：全文 1–1,628 行逐行。
- **前置校验**：必须 `getuid()===0`；`assertBackupRealPaths` 逐级 lstat 拒绝符号链接/祖先符号链接、realpath 互不包含、数据与备份不得为同一对象（dev+ino）、POSIX 拒 group/other 写且属主必须当前 uid、容器或显式要求时校验独立挂载（mountinfo 的 mountId/设备/挂载根）；`assertSqliteHeader` 验证真实 SQLite 头；`uploads`/`media-archive` 必须真实目录。
- **锁**：`acquireLock` 用 `O_EXCL` 创建 + 写入 pid/时间/nonce + fsync + 回读校验；已存在锁时若持有 pid 存活则拒绝；陈旧锁接管采用「rename 到 tombstone → 比对内容一致才继续 → 排他创建」，避免并发接管误删活动锁；标记为 `staleLockRecovered`。迁移完成后删除锁并 fsync 父目录；删除失败报告 `cleanup-failed`，不报告成功。
- **持久化与回滚**：备份逐文件 fsync + 严格 close + 目录 fsync，先写 `MANIFEST.json` 与 `BACKUP_VERIFIED.json` 并设 `backupPersisted=true` 之后才修改属主；迁移后重新清点并比较归一化清单哈希；标记提交走「临时文件（O_EXCL，经 fd chown/chmod + fsync）→ rename → 父目录 fsync」；任一步失败按 `chownStarted` 回滚并逐项 fsync，回滚错误逐项记录并输出 `rollback-incomplete`；`manualRecovery` 给出可执行人工恢复命令。
- **故障注入边界**：须同时设置 `FAMILYVAULT_MIGRATION_FAULT_INJECTION=1` 且 `--fault` 在 35 项白名单，生产不设置该变量时不生效；不提供任何静默忽略错误的开关。
- **观察项**：**P3-3（路径包含判断偏严）**：`isInside()` 使用 `!rel.startsWith('..')`，会把名字以 `..` 开头的合法子目录（如 `..foo`）误判为越界而拒绝。方向是 fail-closed（更严格），不构成安全缺陷；建议改为 `rel !== '..' && !rel.startsWith('..' + path.sep)`。另外 `--expected-uid/--expected-gid` 可被调用者改为 `0`，脚本本身不阻止把卷迁移为 root 属主，但随后服务端入口权限门禁会拒绝启动（`FAMILYVAULT_IDENTITY_MISMATCH`），且 docker-acceptance 已断言只允许 10001；属可接受的运维误用面。
- 结论：通过（A）。

### 2.4 `scripts/ios-cookie-acceptance.mjs`（1,347 行）

- **实际审查范围**：全文 1–1,347 行逐行。
- **构建边界**：非 darwin 直接拒绝；`npm run build` → `cap sync ios`（`CAPACITOR_SERVER_URL=https://localhost:3101`）并断言生成配置 `server.url` 等于该值 → 三个 xcodebuild 变体（acceptance：Debug + `DEBUG SWIFT_PACKAGE FV_ACCEPTANCE_COOKIE_BRIDGE`；controlDebug：Debug 无条件；controlRelease：Release 无条件），每变体前清空独立 derivedData；对三个 `.app` 全文件（latin1，≤128MiB，跳过符号链接，≤14 层）扫描标记：验收构建必须含 3 个必需标记，普通 Debug 与 Release 必须零命中，`project.pbxproj` 不得包含 `FV_ACCEPTANCE_COOKIE_BRIDGE`；无论成功失败都再执行 `cap sync ios`（`CAPACITOR_SERVER_URL=''`）恢复并校验 `server.url === IOS_PRODUCTION_SERVER_URL`，否则整体失败。
- **运行边界**：仅模拟器；测试 CA 只装入模拟器信任库（`simctl keychain add-root-cert`），不改 ATS、不改生产信任；隔离 HTTPS 服务端 `127.0.0.1:3101`、`AUTH_TRANSPORT=cookie`、`NODE_ENV=production`、per-run 邀请码；`record()` 任一检查 false 即抛错；四阶段真实 UI 流程（login → terminate → restore-1 → terminate → restore-2-logout → terminate → post-logout），强杀重启后由原生 `WKHTTPCookieStore.getAllCookies` 异步回调 + 再次重启快照作为持久化判据（不使用固定等待）；`rawValueIncluded:false` 贯穿证据，Cookie/CSRF 仅存 SHA-256 摘要；退出后旧会话 Cookie 经原生 ephemeral URLSession 重放必须 401；数据库 `auth_sessions` 直接查询校验已撤销；输出目录递归敏感信息扫描命中即失败。
- **观察项**：
  - **P3-4a**：`runCmd` 以 `{ ...process.env, ...(env||{}) }` 继承宿主环境变量。`cap sync` 的 `CAPACITOR_SERVER_URL` 已被显式覆盖/恢复，但 `npm run build` 继承全部环境（若宿主预先设置 `CAPACITOR_SERVER_URL` 不影响 vite build，因为该变量只由 `client/capacitor.config.ts` 读取）；风险低，建议构建子进程显式剔除 `CAPACITOR_SERVER_URL`。
  - **P3-4b**：Node 侧辅助 `httpsRequest` 使用 `rejectUnauthorized: false` 连接 `https://localhost:3101`。仅用于脚本自身对隔离测试服务端的探测/账号准备，App 内 WKWebView 不关闭 TLS 校验（测试 CA 装入模拟器信任库后才被信任）；属测试夹具范围，登记但不改。
  - **P3-4c**：`sourceModes.bundledLocalMode.tested=false`（本地打包资源模式未实测）、`physicalDevice.verified=false`、iOS 16 运行时在 runner 不可用（`ios16Status=runtime-unavailable-on-runner`）——如实记录，与第 8 节 G1/G2/G5 一致。
- 结论：通过（A）。

### 2.5 `scripts/staging-acceptance.mjs`（542 行）

- **实际审查范围**：全文 1–542 行逐行。
- 11 个步骤全部针对 `initStaging()` 创建的 `familyvault-staging-*` 临时 root：路径独立性与非生产断言、密钥强度与不相等、`assertNotProductionPath` 覆盖仓库 `data/*` 等 4 类路径；真实 HTTP 健康检查、CSP 响应头逐项断言、内联脚本 SHA-256 在 CSP 中；注册/登录/邀请码；家庭切换归档与数据隔离；multipart 上传、签名下载、媒体备份/恢复、删除临时文件后 integrity 报告缺失并从备份恢复后哈希一致；停服后健康检查必须失败、重启恢复；`prepareRelease('upgrade-v2')` 切换后旧数据与写入可用、`activateRelease(v1)` 回滚仍可读；`restoreSnapshot` 后新写入标记消失、媒体可重签下载；灾备（登出撤销 → 旧 token/旧媒体 401 → 停服 → 破坏主库 + 放置 `.bak` → 重启后旧会话 401、重新登录数据/完整性正常、日志含 `database_recovered`/`recovery_sessions_revoked`/`reason`/`revokedSessions`/`markerCleared` 且不含旧 token/sid/密码/媒体 URL/`s=`、`.recovery-pending` 清理、`.corrupt-` 证据保留、`.bak` 保留）；`cleanStaging` 拒绝无标记 decoy 且不删。
- **失败误判/跳过**：每步任断言失败即 `throw`，无 catch-and-continue、无重试、无条件跳过；`finally` 停止并清理临时目录，失败退出码 1。
- **未发现可把失败判成功或误触仓库/生产路径的路径**。结论：通过（A）。

### 2.6 `scripts/staging.mjs`（924 行）

- **实际审查范围**：全文 1–924 行逐行。
- **路径与清理安全**：`canonicalizePath` 对存在祖先 realpath；`assertSafeTempRoot` 要求位于 `os.tmpdir()` realpath 内、basename 以 `familyvault-staging-` 开头、非符号链接、非根、非生产路径、不与仓库重叠；`cleanStaging` 必须 `loadStagingState` 成功（marker token 与 state 一致、路径不越界）、basename 既不等于前缀也不是无前缀、重读 token 一致且无存活 pid，才 `fs.rmSync(canon, { recursive, force, maxRetries: 6 })`，删除后确认不存在。
- **进程身份（fail-closed）**：`verifyStagingProcess` 依次校验状态完整性、pid 存活、OS 探针为 Node 且入口/启动标记一致、release/entry 一致、Linux 上 `/proc/<pid>/environ` 的 staging token 与 `/api/staging/identity?nonce=` 的 HMAC-SHA256（`timingSafeEqual`，绑定 nonce/pid/entry/execPath/releaseId/root）全部匹配；任一不符即 `verified:false` 并拒绝停止或覆盖。`stopStaging` 仅对 verified 进程发 SIGTERM，超时后再次 verify 才 SIGKILL，并确认端口不再健康。`buildStagingEnv` 先删除宿主可能注入的全部危险变量再注入 state 值。
- **观察项**：**P3-5（非 Linux 平台进程身份证据较弱）**：Linux 使用 `/proc/<pid>/cmdline` 与 `environ` 中的 token 做进程级绑定；Windows（`tasklist`）与 macOS（`ps`）仅能核对命令行且缺少 environ token，防 PID 复用主要依赖 `osStartMarker` + HTTP HMAC 身份端点。方向为保留残余风险（仅在 CI Linux 上执行），不是绕过路径，登记备查。
- 结论：通过（A）。

### 2.7 `scripts/upgrade-acceptance.mjs`（486 行）

- **实际审查范围**：全文 1–486 行逐行。
- 临时目录 `familyvault-upgrade-*` + 前缀/越界校验；旧库由 `server/tests/fixtures/legacy-schema-v1.sql` 经 `sql.js` 生成并断言 user_version=0、无新表；子进程启动 `server/src/app.js` 时把 `DATABASE_PATH/UPLOAD_DIR/MEDIA_BACKUP_DIR` 全部覆盖到临时目录、剔除 `FAMILYVAULT_STAGING_*`、使用随机密钥与临时管理员密码；步骤 1–5 真实 HTTP 登录、旧数据读回、媒体完整性、SHA-256 回填、新写入；停服后用 `sql.js` 直接读磁盘断言 user_version=3、`schema_migrations` v2+v3、`auth_sessions`、旧用户/家庭/成员/数据/媒体哈希、`.bak` 可打开；重复启动验证幂等；降级（user_version=99）子进程在 20s 内非零退出、错误信息匹配拒绝降级、库文件 SHA-256 字节完全不变。
- **失败误判/跳过/清理**：全部为抛出式断言，无跳过；`finally` 兜底停止并清理；删除临时目录前再次 `realpath` 校验。未发现误判成功或误触真实数据路径。结论：通过（A）。

### 2.8 `scripts/verify-client-build.mjs`（118 行）

- **实际审查范围**：全文 1–118 行逐行。
- 校验 `client/dist`：`index.html` 含 `#app` 及 `index-*.js/css` 哈希引用、注入 `registerSW.js`、不得残留 `/src/`、`@vite/client`、`localhost:5173`；`assets` 至少 10 个 JS、5 个 CSS；`sw.js` 含 `precacheAndRoute`、预缓存条目 ≥30 且包含 `index.html`/主 JS/CSS/`icons/*.png`，其引用的 `workbox-*` 文件存在；`manifest.webmanifest` 为有效 JSON 且含 name/start_url/不少于 2 个 icons；必须存在 `registerSW.js`、`privacy.html`；禁止旧 `service-worker.js`。失败输出原因并设退出码 1。
- **观察项**：**P3-6（静态阈值）**：仅校验构建产物文件存在与文本特征，不执行产物；阈值（10/5/30）硬编码，构建配置大幅变化时可能误报失败（方向为 fail-closed），不会把缺失资源判成功。结论：通过（A）。

---

## 3. 服务端测试文件审计与断言真实性检查（任务二，对应任务书第六项第 4 条）

### 3.1 逐文件登记（54 个，等级 + 审查范围 + 验证方式）

**审计方法**：
1. 对 `server/tests/*.test.mjs` 全部 54 个文件执行静态扫描（脚本 `../r45-evidence/scan-tests.mjs`，输出 `server-tests-inventory.txt`），记录行数、`test(` 出现次数、`assert.` 出现次数，并检测验证方式特征标签：`HTTP`（`fetch(`/`https.request`/`request(`）、`Express`（`express()`）、`SQLite`（`createMemoryDatabase`/`initSqlJs`/`new SQL.Database`/`sql.js`）、`子进程`（`spawnSync`/`spawn`/`execFileSync`）、`FS`（`mkdtempSync` 或 `fs.*Sync` 读写）、`条件跳过`（`skip:`/`process.platform`/`IS_LINUX`/`IS_WIN`）、`mock字样`。
2. 对 10 个重点文件逐行核对断言内容、验证对象（是否查库/查磁盘/真实 HTTP）与异常分支。
3. 本地实际运行 `node --test server/tests/*.test.mjs`：**381 tests / 379 pass / 0 fail / 2 skipped**（日志 `../r45-evidence/local-server-test.log`）；2 项跳过为 Windows 平台条件（`docker-volume-migration-safety.test.mjs` 的 entrypoint 开关受控用例、`docker-path-safety-r32.test.mjs` 的 POSIX `O_NOFOLLOW` 符号链接阻断用例，均标注 `skip: !IS_LINUX`，在 Linux CI 执行）。
4. 静态计数合计：**54 个文件、23,082 行、383 处 `test(`（运行时 381 个用例；差值 2 为辅助函数/字符串中的同名文本）、5,177 处 `assert.`、`assert.ok(true)` 类恒真断言 0 处**。


| # | 测试文件 | 行数 | test( 静态计数 | assert 计数 | 验证方式（静态扫描标签） | R45 审查等级与范围 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `server/tests/android-api24-feasibility.test.mjs` | 54 | 4 | 20 | 纯函数/静态契约 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 2 | `server/tests/android-build-acceptance.test.mjs` | 604 | 11 | 157 | FS | B+：本轮修改区段逐行，其余为静态扫描 + 本地实际执行 |
| 3 | `server/tests/android-emulator-acceptance.test.mjs` | 764 | 22 | 346 | FS | B+：本轮修改区段逐行，其余为静态扫描 + 本地实际执行 |
| 4 | `server/tests/api-body-limits-r35.test.mjs` | 261 | 5 | 73 | HTTP + SQLite + FS + mock字样 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 5 | `server/tests/auth-cookie-security-r40.test.mjs` | 1368 | 13 | 337 | HTTP + Express + SQLite + FS | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 6 | `server/tests/auth-jwt-hardening-r33.test.mjs` | 640 | 6 | 99 | HTTP + Express + SQLite + 子进程 + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 7 | `server/tests/auth-persistence.test.mjs` | 349 | 6 | 85 | HTTP + Express + SQLite | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 8 | `server/tests/auth-security-regression-r34.test.mjs` | 485 | 6 | 74 | HTTP + Express + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 9 | `server/tests/auth-session-media-access.test.mjs` | 477 | 6 | 86 | HTTP + Express + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 10 | `server/tests/auth-source-modes-r43.test.mjs` | 289 | 4 | 59 | HTTP + Express + SQLite + FS | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 11 | `server/tests/ci-actions-docker-deps.test.mjs` | 427 | 7 | 147 | SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 12 | `server/tests/ci-root-test-gate-r34.test.mjs` | 135 | 3 | 40 | SQLite + FS + mock字样 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 13 | `server/tests/cors-policy.test.mjs` | 272 | 6 | 54 | HTTP + Express + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 14 | `server/tests/csp-policy-r36.test.mjs` | 161 | 5 | 45 | HTTP + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 15 | `server/tests/data-guard.test.mjs` | 118 | 8 | 30 | HTTP + SQLite | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 16 | `server/tests/database-backup-recovery.test.mjs` | 518 | 9 | 114 | HTTP + SQLite + 子进程 + FS | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 17 | `server/tests/dependency-security-gate.test.mjs` | 295 | 8 | 67 | 子进程 + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 18 | `server/tests/dependency-upgrade-r16.test.mjs` | 323 | 9 | 76 | FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 19 | `server/tests/deployment-single-instance-r35.test.mjs` | 100 | 4 | 39 | SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 20 | `server/tests/docker-path-safety-r32.test.mjs` | 634 | 7 | 99 | 子进程 + FS + 条件跳过 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 21 | `server/tests/docker-shared-volume-r33.test.mjs` | 240 | 2 | 34 | FS + 条件跳过 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 22 | `server/tests/docker-volume-migration-safety.test.mjs` | 802 | 7 | 219 | 子进程 + FS + 条件跳过 | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 23 | `server/tests/family-data.test.mjs` | 153 | 7 | 34 | SQLite | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 24 | `server/tests/family-join.test.mjs` | 451 | 14 | 121 | SQLite + FS | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 25 | `server/tests/ios-cookie-acceptance.test.mjs` | 453 | 11 | 160 | FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 26 | `server/tests/login-rate-limit.test.mjs` | 436 | 11 | 99 | HTTP + Express + SQLite | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 27 | `server/tests/media-archive.test.mjs` | 214 | 5 | 60 | SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 28 | `server/tests/media-backup.test.mjs` | 590 | 7 | 126 | HTTP + Express + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 29 | `server/tests/media-cache-headers.test.mjs` | 242 | 3 | 43 | HTTP + Express + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 30 | `server/tests/media-durability.test.mjs` | 1014 | 19 | 244 | SQLite + 子进程 + FS | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 31 | `server/tests/media-handle-cleanup-safety.test.mjs` | 1178 | 11 | 284 | SQLite + FS + 条件跳过 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 32 | `server/tests/media-hash-migration-hardening.test.mjs` | 395 | 6 | 68 | SQLite + FS + 条件跳过 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 33 | `server/tests/media-hash-migration.test.mjs` | 447 | 8 | 125 | SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 34 | `server/tests/media-integrity.test.mjs` | 637 | 11 | 161 | HTTP + Express + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 35 | `server/tests/media-signature.test.mjs` | 105 | 3 | 18 | FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 36 | `server/tests/media-switch-compat.test.mjs` | 258 | 3 | 60 | SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 37 | `server/tests/node-runtime-version.test.mjs` | 83 | 3 | 29 | FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 38 | `server/tests/persistence-assessment.test.mjs` | 167 | 6 | 28 | HTTP + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 39 | `server/tests/persistence-failure.test.mjs` | 348 | 9 | 73 | SQLite + FS | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 40 | `server/tests/persistence-health-r35.test.mjs` | 157 | 4 | 47 | HTTP + SQLite | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 41 | `server/tests/public-media-origin.test.mjs` | 358 | 8 | 43 | HTTP + Express + SQLite + FS + mock字样 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 42 | `server/tests/recovery-marker-cleanup-durability.test.mjs` | 920 | 6 | 156 | HTTP + SQLite + 子进程 + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 43 | `server/tests/recovery-marker-durability.test.mjs` | 972 | 11 | 138 | HTTP + SQLite + 子进程 + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 44 | `server/tests/recovery-marker-edge-cases.test.mjs` | 689 | 4 | 130 | HTTP + SQLite + 子进程 + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 45 | `server/tests/recovery-session-revocation.test.mjs` | 595 | 3 | 88 | HTTP + SQLite + 子进程 + FS | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 46 | `server/tests/release-media-e2e.test.mjs` | 335 | 2 | 99 | HTTP + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 47 | `server/tests/release-persistence-failure.test.mjs` | 310 | 6 | 31 | HTTP + Express + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 48 | `server/tests/release-restart-recovery.test.mjs` | 248 | 1 | 29 | HTTP + SQLite + 子进程 + FS | A：逐行核对断言与验证对象（真实 HTTP/SQLite/文件系统/子进程） |
| 49 | `server/tests/schema-migration-compat.test.mjs` | 281 | 6 | 77 | SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 50 | `server/tests/security-config.test.mjs` | 273 | 10 | 71 | HTTP + Express + 子进程 + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 51 | `server/tests/seed-credential-security.test.mjs` | 331 | 7 | 48 | HTTP + SQLite + 子进程 + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 52 | `server/tests/staging-process-safety.test.mjs` | 359 | 7 | 46 | 子进程 + FS + 条件跳过 | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 53 | `server/tests/sync-api-contract-r38.test.mjs` | 143 | 6 | 29 | HTTP + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |
| 54 | `server/tests/upload-chain-audit.test.mjs` | 624 | 7 | 112 | HTTP + Express + SQLite + FS | B：静态扫描（验证方式标签、断言形态、mock/跳过条件）+ 本地/CI 实际执行；未逐行 |

### 3.2 十个重点测试文件逐行核对结果

| 文件 | 验证方式（实际核对） | 是否验证数据库/磁盘实际状态 | mock/故障注入是否掩盖真实故障 | 异常分支覆盖 | 条件跳过/超时导致假阳性 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| `auth-cookie-security-r40.test.mjs`（1,368 行） | 真实 Express（`createAuthRouter`/`createDataRouter`/`createUploadRouter`）+ 真实 HTTP `fetch` + 真实 `createMemoryDatabase` + 临时上传目录 | 是：直接 `SELECT id,user_id,revoked_at,expires_at FROM auth_sessions WHERE id=?` 与 `SELECT COUNT(*) FROM <table>` 核对撤销与未写入，非仅看状态码 | 无 mock；13 个用例均为真实请求 | 配置默认与开关、Set-Cookie 属性、过期/篡改/服务端过期 401、CSRF 缺失/错误、非法 Origin、登录/退出同防护、被拒写不落库 | 无条件跳过、无超时式「失败转成功」 | 通过（A） |
| `auth-source-modes-r43.test.mjs`（289 行） | 真实 Express + `createMemoryDatabase` + HTTP；另有对 `capacitor.config.ts`、`resolveTrustedOrigins`、`project.pbxproj` 的静态边界断言 | 是：`exerciseOrigin` 对 register/me/CSRF 写/坏 CSRF/坏 Origin/预检/退出旧 Cookie 逐项核对状态与数据未写入 | 无 mock | 三形态（bearer 默认、远程 HTTPS 源、本地打包源 `capacitor://localhost`/`https://localhost`）、坏来源拒绝且不下发 Set-Cookie | 测试内注释明确「仅 HTTP 层验证，不替代 WKWebView 实测」；无跳过 | 通过（A） |
| `family-data.test.mjs`（153 行） | 直接调用 `writeFamilyData(db, …)` 针对真实 `createMemoryDatabase`，每次操作后 `SELECT` 回读 | 是：核对双方家庭数据未串改、`updated_by`、伪造 `familyId` 不生效 | 无 mock | `expectedFamilyId` 不匹配/缺失、缺/过期 `baseVersion`、正常更新、首次插入、伪造字段 | 无跳过 | 通过（A） |
| `family-join.test.mjs`（451 行） | 真实 `createMemoryDatabase` + 真实临时媒体目录（`mkdtempSync`）；含少量源码字符串断言 | 是：每次加入/离开/恢复/失败后直接查 `family_memberships`、`family_data`、`family_join_archives` 行与磁盘媒体文件 | 无 mock | 未确认归档拒绝且不变、加入不删旧数据并生成归档、事务失败回滚、外键约束、归档恢复、owner 继任/原 owner 恢复、仅本人可读写归档、恢复失败回滚、唯一约束、无 owner 家庭自动承担 owner、**双 owner 为测试明确断言的设计预期（P3-1，R44 已登记）** | 无跳过 | 通过（A） |
| `database-backup-recovery.test.mjs`（518 行） | `initSqlJs` 生成有效库、真实 `bcrypt.hash`；最后 1 个用例以 `spawnSync(node --input-type=module -e …)` 启动真实 `startServer(0)` 并 `fetch` | 是：恢复后证据文件字节与损坏原文一致、`.bak` 存在、用 `sql.js` 重新打开磁盘库校验、`getDatabaseRecoveryState().recovered`、输出不含敏感标记 | 无 mock（损坏库为构造的真实字节） | `inspectDatabaseBuffer` 多种损坏形态、恢复流程、子进程启动后的 HTTP 200 与状态、日志脱敏 | 无跳过 | 通过（A） |
| `media-durability.test.mjs`（1,014 行） | 真实临时目录 + 真实子进程（`execFileSync(process.execPath, ['-e', childScript])` 验证重启后备份与哈希）+ 故障注入 `fsImpl` | 是：断言文件/目录实际状态（哈希、存在性、无残留临时文件） | 故障注入仅用于制造失败（临时写入/fsync/硬链接/目录 fsync/目录句柄关闭/备份/恢复失败、离开家庭前媒体备份失败），之后直接读磁盘断言，不掩盖故障 | 各失败点均断言不落半成品、不覆盖不同内容、失败阻止 membership 切换 | 无跳过 | 通过（A） |
| `docker-volume-migration-safety.test.mjs`（802 行） | 真实临时目录 + `spawnSync` 调起 `docker-volume-migrate.mjs` / `docker-entrypoint.sh` 子进程 | 是：35 类故障注入后断言权限/属主/回滚持久化/标记清理/陈旧锁/备份保留/哈希不变 | 故障注入须显式环境变量 + `--fault`，且断言失败状态而非跳过 | 备份/清单/标记/权限/回滚/清理/中断各阶段失败与陈旧锁 | 仅 1 个用例 `skip: !IS_LINUX`（entrypoint `sh` 行为，Linux CI 执行）；无环境变量静默跳过 | 通过（A） |
| `persistence-failure.test.mjs`（348 行） | `createMemoryDatabase` + 注入 `save(){throw}` | 是：注入后 `SELECT` 断言 membership/归档/`family_data`/`media_files` 未变、`getPersistenceState()` 为 `healthy=false/degraded=false` 且 `lastError` 匹配、重试成功；`saveSnapshotToFile` 注入 `renameSync` 失败断言旧文件完整且无 `.tmp-`；恢复/数据 PUT 失败不触发保存 | 注入 `save`/`renameSync` 仅用于模拟写盘失败，随后直接查库与文件状态 | 写盘失败回滚、degraded 只读、409、重试成功、路由源码核查 | 无跳过 | 通过（A） |
| `recovery-session-revocation.test.mjs`（595 行） | 真实子进程 p1/p2（真实 `startServer`、登录、PUT、multipart 上传、logout、旧 token/旧媒体 401）写 `session-state.json`；测试把主库改为损坏字节并放置 `.bak` | 是：用 `sql.js` 打开磁盘断言 `auth_sessions` 旧 sid `revoked_at`/`revoke_reason='database-backup-recovery'`，`family_data`/`media_files` 行仍在 | 无 mock | p2 启动后旧 JWT/旧媒体 401、重新登录数据/完整性/重签 SHA-256、日志含 `database_recovered`/`recovery_sessions_revoked`/`reason`/`revokedSessions`，`assertNoSecretsInOutput` 检查输出不含 sid/JWT/密码/媒体 URL/`s=`/PNG base64 前缀 | 无跳过 | 通过（A） |
| `release-restart-recovery.test.mjs`（248 行） | 真实子进程 `startServerProcess`；独立子进程 `writeFamilyDataPersisted` + `saveSnapshotToFile` 注入 `writeSync` ENOSPC | 是：注入失败返回 503 `persistence-failed` 且 `restored:true`，`sql.js` 直接读磁盘仍是 v1；第二个服务进程读回 v1→写 v2 成功；停服后磁盘主库为 v2、`.bak` 为 v1、无 `.tmp-` 残留 | 注入 `writeSync` ENOSPC 制造写盘失败，随后直接查磁盘库 | 写盘失败回滚 503、重启恢复、主/备库版本差异、残留临时文件 | 无跳过 | 通过（A） |

### 3.3 跨 54 个文件的断言真实性结论

1. **是否只检查返回值而不检查数据库实际状态**：10 个重点文件与全部带 `SQLite`/`FS` 标签的测试均在操作后直接查询数据库（`db.prepare(...).step()/getAsObject()` 或 `db.exec`）或读取磁盘文件/子进程输出进行断言，未发现仅凭函数返回值或 Promise 不拒绝就判通过的用例。
2. **纯静态契约/纯函数类测试**：`android-api24-feasibility`（纯函数/静态文本）、`android-build-acceptance`、`android-emulator-acceptance`、`ios-cookie-acceptance`、`dependency-upgrade-r16`、`node-runtime-version`、`media-signature` 仅读取源码/配置/构建文本或纯函数断言，`deployment-single-instance-r35`、`ci-actions-docker-deps`、`ci-root-test-gate-r34` 以配置/工作流/源码文本断言为主。这些文件用于锁定构建与部署契约，**不作为运行时行为证据**，本报告不将其与行为测试混计。
3. **mock 是否掩盖真实故障**：全库检索 `mock` 仅 3 处命中，均非掩盖：`api-body-limits-r35` 注释「不使用 mock」；`public-media-origin` 中 AI 文本 provider 返回 `mock` 文案（不涉及认证/数据/媒体）；`ci-root-test-gate-r34` 断言测试辅助不得使用 `jest|sinon|mockImplementation|mockResolvedValue` 替换真实服务端实现。各重点测试中的故障注入（抛错 `save`、写盘 ENOSPC、目录 fsync 失败、rename 失败）都紧跟对数据库行/磁盘文件/回滚状态的直接断言。
4. **异常分支覆盖**：重点文件覆盖写盘失败与回滚、degraded 只读、损坏库从 `.bak` 恢复、全会话撤销、回滚不完整、陈旧锁接管、跨家庭/伪造 familyId、CSRF/Origin、会话过期与撤销、磁盘满（ENOSPC）、残留临时文件等分支（上表）。未逐行的 44 个文件通过静态标签确认均含 `assert.` 且无恒真断言，但异常分支的逐条覆盖度未逐一核对（B 档限制）。
5. **超时/环境变量/条件跳过是否造成假阳性**：全库仅 2 处 `{ skip: !IS_LINUX }`（`docker-path-safety-r32.test.mjs:440`、`docker-volume-migration-safety.test.mjs:251`），无其它 `test.skip`、无 `if (process.env.*) return` 形式跳过断言的分支；无把失败捕获后记为通过的 `try/catch` 包装。本地 Windows 跳过的 2 项已在 Linux CI job（`build-and-smoke` / 服务端测试步骤）实际执行并通过。

### 3.4 本任务新发现

- **P3-8（静态契约测试的证据等级）**：上述 7 个纯静态/纯函数测试文件与 3 个以文本断言为主的部署/CI 契约测试，只能证明「配置/脚本文本符合契约」，不能证明运行时行为；它们的存在不是缺陷，但在引用「测试通过」作为安全证据时不应计入行为验证，已在 3.3 明确区分。
- 未发现需要修复的断言问题、被 mock 掩盖的真实故障或被跳过的关键失败路径。

---

## 4. Android API 26 验收稳定性专项整改（任务三，对应任务书第六项第 5 条）

### 4.1 失败根因（基于 R44 Run `52285223778` attempt 8 现场证据）

证据：`../r45-evidence/api26-attempt8/`（GitHub artifact `android-emulator-api26` id `18054451539` 解压）中的 `failure-focus.txt`、`failure-system-state.json`、`failure-logcat.txt`、`failure-screen.png`，以及 `r44-evidence/` 中该 Run 的 8 次 attempt 记录。

| 现象 | 证据（attempt 8） | 判断 |
| --- | --- | --- |
| 焦点 | `failure-focus.txt`：`mCurrentFocus=null`、`mFocusedApp=…MainActivity`、`ResumedActivity: …MainActivity` | Activity 处于 resumed 但无输入焦点窗口 |
| 锁屏状态 | `failure-system-state.json`：`KeyguardController: mKeyguardShowing=true \| mKeyguardGoingAway=false`；`mKeyguardDrawComplete=true`；`mScreenOnFully=true`；`mWakefulness=Awake` | 屏幕已点亮，但非安全锁屏（keyguard）仍显示，遮挡应用 |
| SystemUI 故障链 | `failure-logcat.txt`：13:20:46 SystemUI pid 6357 FATAL NPE `NavigationBarFragment.onKeyguardOccludedChanged … on a null object reference`（KeyguardViewMediator.handleSetOccluded → StatusBarKeyguardViewManager.setOccluded → StatusBar.onKeyguardOccludedChanged）；随后 `pm enable com.android.systemui` + AMS 重启（pid 6484） | 权限弹窗步骤期间停用/强停 SystemUI 导致 keyguard 栈异常；恢复 SystemUI 后 keyguard 仍处于显示状态 |
| 解锁被拒 | 每个 `prepareAppInteraction` 轮次（13:20:55、13:21:58、13:23:01、13:24:04、13:25:06）均出现 `WindowManager: Permission Denial: dismissKeyguard from pid=…, uid=2000 requires android.permission.CONTROL_KEYGUARD` | `adb shell`（uid 2000）无 `CONTROL_KEYGUARD`，旧解锁命令在 API 26 上**必然无效** |
| 超时放大 | 每次 `wm dismiss-keyguard` 被拒后 `am start -W` 因锁屏无法穿透而挂起到 60s 超时，5 轮约 5 分钟耗尽 | 轮次多 + 单轮等待长，把「立即可以判定的失败」放大成 5 分钟超时 |
| 屏幕 | `failure-screen.png` 全黑 | 与 keyguard 遮挡一致 |
| 对比 | API 34/36 同 Run 同脚本通过；仅 API 26 在 SystemUI 异常后遗留 keyguard | 设备环境（API 26 SystemUI keyguard 行为 + uid 2000 权限限制）与脚本解锁策略不匹配；不是应用逻辑缺陷 |

**归类：设备环境限制与验收脚本解锁策略缺陷叠加**，非应用自身问题（应用侧 `mFocusedApp`/`ResumedActivity` 均为 MainActivity，服务端测试服务健康）。

### 4.2 整改内容（提交 `03c6137`，4 文件 +114 / −21）

| 项目 | 整改前（`a162d6d`） | 整改后（`03c6137`） |
| --- | --- | --- |
| 解锁手段 | `device.keyevent(224)` 后直接 `device.shell('wm dismiss-keyguard')` | 只读探测 `isKeyguardShowing()`：`dumpsys activity activities` 查 `mKeyguardShowing/mShowingLockscreen`，失败回退 `dumpsys window policy`；若已解锁直接返回；若锁屏：`keyevent(224)` → `keyevent(82)`（MENU）→ 再探测 → 仍锁屏则按 `wm size`（Override 优先于 Physical）计算 `input swipe w/2 h*0.82 w/2 h*0.22 200` → `keyevent(82)` → 再探测 |
| `wm dismiss-keyguard` | `wakeDeviceForInteraction` 与 `main()` 初始化各调用一次 | 全部移除（单测静态断言禁止出现 `device.shell('wm dismiss-keyguard')`） |
| 探测可测试性 | 无 | 新增导出纯函数 `parseKeyguardShowing(text)`、`isKeyguardShowing(device)`（命令失败返回 `null`，不抛出） |
| 单轮启动等待 | `device.startApp()` 默认 60,000ms | `prepareAppInteraction` 内 `device.startApp(20000)`；`Device.startApp(timeoutMs=60000)` 支持透传；`main()` 初始启动仍 60s |
| 失败诊断 | power/policy/activity 摘要 | 追加 `锁屏显示=unknown\|true\|false`（探测结果），便于区分「锁屏未解除」与「应用未到前台」 |
| 前台判定 | 仅 `mCurrentFocus` 为 `com.familyvault.app/com.familyvault.app.MainActivity` 才算在前台；仅当所有 dumpsys 变体都没有 `mCurrentFocus` 字段时才退化为 `ResumedActivity` | **保持不变**（未放宽） |
| 验收门禁 | 全部检查必需，`OPTIONAL_CHECK_IDS=[]`，未执行项记 fail | **保持不变**（`server/tests/android-emulator-acceptance.test.mjs` 静态断言固定 `OPTIONAL_CHECK_IDS=[]`）；`server/tests/android-emulator-acceptance.test.mjs` 同时断言存在 `isKeyguardShowing(device)`、`device.keyevent(82)`、`startApp(20000)` 且不存在 `wm dismiss-keyguard` |
| 重试与副作用 | `retryOnSystemKill` 仅 `attempt===1` 且系统回收进程且非应用崩溃时重试一次 | 保持；`record-upload`（有录音/上传副作用）不设重试；`file-chooser` 重试经 `onRetry` 关闭旧 page 后在同一设备完整重跑 |
| 替代方案排除 | — | 不延长总超时、不无限重试、不跳过失败步骤、不改系统设置（`locksettings set-disabled true` 对非安全锁屏无效，未采用）、不跳过 SystemUI 恢复校验、不给 adb 提权 |

**为什么幂等用户输入解锁有效**：`KEYCODE_WAKEUP`、`KEYCODE_MENU`、`input swipe` 是普通输入事件（由系统输入管道以 shell 身份注入，无需 `CONTROL_KEYGUARD`）；对非安全 keyguard，上滑手势与 MENU 键是系统定义的解除遮挡路径，且重复执行无副作用（不改变锁屏设置，不点击应用坐标）。修复后每轮最快 1 次探测即返回（已解锁场景零额外事件）；锁屏场景最多约 1–2 秒完成解锁再由 `startApp(20000)` 拉起应用。

### 4.3 单元测试与本地验证

- `server/tests/android-emulator-acceptance.test.mjs`：**22 tests / 22 pass**（两轮修复后；`../r45-evidence/local-root-test-r2.log`（`npm test`）与 `../r45-evidence/local-server-test-r2.log`（381 tests / 379 pass / 2 Windows 平台条件跳过））。第一轮新增唤醒用例覆盖三条路径：① 已解锁：仅 `keyevent(224)`、不注入 MENU、不调用 `wm dismiss-keyguard`；② 锁屏：`224 → 82 → input swipe 360 1050 360 282 200`（基于 Override size 720×1280）→ 再探测；③ 命令失败：不抛出且 `isKeyguardShowing` 返回 `null`。第二轮把 SystemUI 恢复用例改为六类行为断言（残留 pid 清理并更换为新 pid 后才成功、清理只执行一次、清理后必须多次读取 pid、僵死 pid 不退出返回 false、pid 持续变化（重启即崩溃循环）返回 false、无进程超时返回 false）并新增 5 条静态约束（见 4.4）。
- `server/tests/android-build-acceptance.test.mjs`：11/11 通过（新增 `FV_RELEASE_SIGNING_REQUIRED` 静态断言，见第 6 节）。
- 本地其余测试：`npm test` 根目录 22/22（exit 0）；服务端 381 tests / 379 pass / 0 fail / 2 skipped（exit 0，2 项为 `skip: !IS_LINUX` 的 Windows 平台条件跳过）；客户端 104/104（exit 0）。日志：`../r45-evidence/local-root-test-r2.log`、`local-server-test-r2.log`、`local-client-test-r2.log`。
- 真实设备验证：只能由 GitHub Actions Android 模拟器 job 提供。第一轮 Run `52307923176`（HEAD `03c6137`）API 26 失败、API 34/36 通过（9.1.1）；第二轮 Run `52312484195`（HEAD `838d75c`）API 26 / 34 / 36 三档通过（9.2）；**第三轮 Run `52318198890`（HEAD `24f0e1a`，仅文档提交，代码与 `838d75c` 相同）API 26 再次失败**（同一僵尸进程竞态，见 4.5 与 9.3）。任何一次失败日志与 artifact 均保留在 `../r45-evidence/`。

### 4.4 R45 第一次真实运行失败分析与第二轮整改（提交 `838d75c`，2 文件 +101 / −17）

**第一轮真实运行结果**：Run `52307923176` job `android-emulator-acceptance (API 26)`（id `161770881825`，13:46:10–13:55:22 UTC）失败，失败检查 `record-upload`；API 34（13:50:42 通过）与 API 36（13:51:48 通过）未受影响。证据：`../r45-evidence/run52307923176/api26-job.log`（850 行，失败行 743–744、766–776）与 `api26-art/`（`failure-logcat.txt` 13,021 行、`failure-focus.txt`、`failure-system-state.json`、`failure-screen.png`、`result.json`）。

**现场时间线（均摘自 `api26-art/failure-logcat.txt` 与 job 日志）**：

| 时刻（UTC） | 事件 | 判断 |
| --- | --- | --- |
| 13:50:47.4 | job 日志「API 26 临时停用 SystemUI 规避权限弹窗崩溃循环：ok」；logcat `13:50:47.418 ActivityManager: Force stopping com.android.systemui appid=10028 user=0: from pid 5854`（`pm disable-user` + `am force-stop`） | 权限步骤按既有规避策略停用并强停 SystemUI |
| 13:51:00.186 | `ActivityManager: START … REQUEST_PERMISSIONS … GrantPermissionsActivity` | 权限弹窗出现（之后被正常拒绝，13:51:36 步骤 PASS） |
| 13:51:00.286 起 | SystemUI 反复 FATAL：`NullPointerException: Attempt to invoke virtual method 'void NavigationBarFragment.onKeyguardOccludedChanged(boolean)' on a null object reference`（`KeyguardViewMediator.handleSetOccluded → StatusBarKeyguardViewManager.setOccluded → StatusBar.onKeyguardOccludedChanged(StatusBar.java:3843)`），8 个 pid：1817（13:51:00.286）、6098（:03.412）、6245（:07.758）、6371（:12.055）、6493（:16.375）、6619（:20.766）、6750（:25.046）、6873（:29.338） | API 26 镜像上 SystemUI 在 `mNavigationBarFragment` 为空时收到 `setOccluded` 即 NPE；每次 AMS `Showing crash dialog …` → 脚本关闭弹窗并 `am force-stop` → `Process … has died: pers PER` → `Scheduling restart of crashed service … KeyguardService/SystemUIService in 0ms` → `Start proc … for restart` |
| 13:51:32.703–.768 | 6873 崩溃 → `13:51:32.714 Start proc 6994:com.android.systemui for restart` → `13:51:32.768 Force stopping com.android.systemui … from pid 6993` + `Force stopping service ServiceRecord{… SystemUIService}` / `KeyguardService`；**无** `Process com.android.systemui (pid 6994) has died`；此后整个日志再无 pid 6994 的 StatusBar/SystemUIService 启动记录 | 脚本的 force-stop 命中刚 fork、尚未 attach 完成的 6994：服务记录被移除，但进程 6994 存活，成为「无服务僵尸进程」 |
| 13:51:36–13:51:37 | 权限步骤结束：`restoreSystemUiAfterPermissionStep` 执行 `pm enable com.android.systemui`，`pidof com.android.systemui` 立即返回 `6994` → 判 `running=true/restored=true`（`recordStepSystemUiDisabled=false`） | **误判恢复成功**：只检查 pid 存在，未检查是否为新进程/服务是否已绑定 |
| 13:51:37–13:55:13 | `prepareAppInteraction` 5 轮：`keyevent(224)`、锁屏探测 `true`、`keyevent(82)`、`input swipe`、`am start(20000)`；`InputDispatcher: Application is not responding … Waiting because no window has focus …`；13:52:25 与 13:53:09 `ANR in com.familyvault.app … Killing … (adj 0): bg anr`；每轮 `dumpsys` 均为 `KeyguardController: mKeyguardShowing=true`、`mKeyguardOccluded=false`、`ResumedActivity: …MainActivity`、`mCurrentFocus=null` | SystemUI 的 KeyguardService 已不存在：`keyevent(82)`/上滑无人处理，keyguard 无法解除；应用因锁屏遮挡拿不到窗口焦点，`am start` 后被输入超时判 ANR 杀死再拉起，5 轮后抛错 |
| 13:55:22 | job 失败，`failure-logcat.txt`/截图等 artifact 上传（`android-emulator-api26` id `18056151320`） | 失败现场完整保留 |

**与 R44 attempt 8 的同根性**：`r45-evidence/api26-attempt8/` 中，13:20:15 SystemUI 被停用/强停；13:20:29.345 权限弹窗启动、13:20:29.453 SystemUI FATAL（同一 NPE 栈）；13:20:50.255 `Start proc 6484:com.android.systemui for restart`，13:20:50.334 `Force stopping com.android.systemui … from pid 6482`；随后 `record-permission-request` PASS 记为「SystemUI 已在权限弹窗验证后重新启用并由 finally 再次校验恢复」，但 `record-upload` 的 5 轮 `prepareAppInteraction` 同样全部 `mKeyguardShowing=true`、`mCurrentFocus=null`、`SystemUI pid=6484`。即 R44 attempt 8 与 R45 第一轮是**同一竞态根因**的不同表现；第一轮修复解决的 `wm dismiss-keyguard` Permission Denial 与 60s 挂起是叠加在该根因之上的次级问题（当时失败日志中同时存在两种现象，修复后 Permission Denial 消失、60s 挂起消失，但根因暴露出来）。

**为什么此前有通过记录**：`r45-evidence/passing-api26/job-161631135327.log`（Run `52259641546`，09:31:20 停用 SystemUI → 09:33:04 `record-permission-request` PASS → 09:33:12 `record-upload` PASS）与 `job-161682245408.log`（Run `52271733135`，10:06:39 → 10:08:24 PASS → 10:08:28 PASS）显示同一脚本曾两次通过。对照失败日志，通过与否取决于权限步骤结束时 `pidof` 读到的是否是「新拉起且服务已绑定的 SystemUI」：通过运行中 `pm enable` 后系统已启动新的 SystemUI 实例；失败运行中读到的是被 force-stop 的残留进程。该竞态发生在毫秒级时间窗口（6994 于 .714 启动、.768 被 force-stop），属**间歇性脚本缺陷**，不能用「重跑直到通过」掩盖。

**第二轮整改（提交 `838d75c`，父 `03c6137`）**：

| 项目 | 第一轮后（`03c6137`） | 第二轮后（`838d75c`） |
| --- | --- | --- |
| `restoreSystemUiAfterPermissionStep` | `pm enable` → 轮询 `pidof` 非空即 `running=true` → sleep 1200ms → return running | `pm enable` → `readPid()` 记录 `stalePid`；若 `stalePid` 非空则 `am force-stop com.android.systemui` 并最多等 `min(maxWaitMs, 4000)`ms 让它退出；再等待出现 `pid !== stalePid` 的新进程，且须在 `settleMs=1200` 间隔内连续两次读到同一 pid（候选 pid 变化则重新计时）才 return true；超时、僵死 pid 不变或 pid 持续变化（重启即崩溃循环）一律 return false |
| `prepareAppInteraction` | 每轮 `systemUiDisabled && pidof 非空` 时 `am force-stop com.android.systemui` | **移除轮询内 force-stop**（会杀掉 AMS 刚拉起的新实例、制造无服务僵尸进程）；仅当 `systemUiDisabled=true`（上一阶段未确认稳定恢复）时在循环前调用一次 `restoreSystemUiAfterPermissionStep` 作为幂等恢复尝试，且把结果写入失败诊断（`SystemUI 已再次恢复；` / `SystemUI 再次恢复仍未检测到稳定新进程；`），**恢复本身不作为通过依据**，最终仍以 `mCurrentFocus` 严格判定 |
| 单测（`server/tests/android-emulator-acceptance.test.mjs`，22 tests） | 恢复用例仅验证「首次空、随后 pid 出现即成功」与「始终无 pid 失败」 | 改写为 6 项行为断言（见 4.3）：残留 pid=6994 → `pm enable` → force-stop → 等新 pid 7102 → settle 稳定后成功，且 force-stop 只执行一次、之后必须重新读取 pid；pid 恒为 6994 返回 false；pid 在 7201/7202 间持续变化返回 false；无 pid 返回 false。新增静态断言：`const stalePid = readPid()`、`pid !== stalePid`、`pid === candidate`、诊断含 `SystemUI 再次恢复仍未检测到稳定新进程`、且 `prepareAppInteraction` 不得再出现 `systemUiDisabled && pidof…force-stop` 分支 |
| 未改变（守住边界） | — | 全部功能断言与覆盖矩阵（`OPTIONAL_CHECK_IDS=[]`、未执行必需项记 fail）；`mCurrentFocus` 严格前台判定；5 轮 × 20s 的 `prepareAppInteraction` 等待上限（未延长）；`step()` 仅 4 处 `retryOnSystemKill` 且 `record-upload` 无重试；设备设置 `capture`/`restoreAll` 回读校验；失败现场 logcat/截图/系统状态落盘；权限步骤停用 SystemUI 的规避策略（仅 API 26） |
| 是否属于「延长超时/重试/跳过」 | — | 否。恢复等待上限仅由 12,000ms 增加到「残留等待 ≤4,000ms + 稳定确认 12,000ms」的有限恢复窗口，且超时仍返回 false 并由 `mCurrentFocus` 判失败；未增加任何 `prepareAppInteraction` 轮次或单轮 `am start` 超时，未跳过任何断言，未放宽任何判定 |

**真实设备验证**：Run `52312484195`（HEAD `838d75c`）API 26 通过（9.2.1）；但同代码树的 Run `52318198890` API 26 再次失败（4.5 与 9.3），第二轮修复未闭环该竞态。

### 4.5 第三轮真实运行（文档提交 `24f0e1a` 触发的 Run `52318198890`，代码与 `838d75c` 相同）：API 26 再次失败，竞态未闭环

- 背景：`838d75c` 之上仅新增本报告文档的提交 `24f0e1a` 触发了 `pull_request` CI 的 Run `52318198890`（14:44:34Z 创建，attempt 1，代码树与 `838d75c` 完全相同）。
- 结果：`android-emulator-acceptance (API 26)`（job id `161805864047`，14:44:54–14:53:38Z）**failure**；`result.json` `ok:false`、`summary {"total":22,"pass":18,"fail":4,"notCovered":0}`、`gate.failedRequired = ["record-upload","webview-offline-recovery","pwa-offline-cache","no-app-crash"]`（后三项为「前置检查失败，本项未执行」，属失败传播而非跳过）、`restoreOk:true`；artifact `android-emulator-api26`（id `18059382845`）。同 Run 其余 job：success 15（API 34/36、Cookie WebView 26/34/36、android-build-acceptance、build-and-smoke、Node 24/26、NTFS、Docker、cookie E2E+迁移演练、Windows Chromium、macOS WebKit）、skipped 1、cancelled 2（iOS WKWebView 与 macOS Chromium 再次排队 15 分钟被取消，14:44:35→14:59:36Z）。Run 最终 `completed/failure`（14:59:36Z，`run_attempt=1`，未 rerun）。

现场时间线（`../r45-evidence/run52318198890/api26-art/failure-logcat.txt` 与 `api26-job.log` 第 729–731 行）：

| 时刻（UTC） | 事件 |
| --- | --- |
| 14:48:10.751 | job 日志「API 26 临时停用 SystemUI 规避权限弹窗崩溃循环：ok」 |
| 14:48:21.785 – 14:49:16.792 | SystemUI 在 `StatusBar.onKeyguardOccludedChanged` 反复 NPE（同一崩溃栈，至 pid 7919 共多轮），脚本循环关闭崩溃弹窗并 `am force-stop` |
| 14:49:19.934 | `Process com.android.systemui (pid 7919) has died: pers PER` → AMS `Scheduling restart of crashed service … KeyguardService/SystemUIService in 0ms` |
| 14:49:19.945 | `Start proc 8041:com.android.systemui/u0a28 for restart com.android.systemui` |
| 14:49:19.996 | `Force stopping com.android.systemui … from pid 8040` + `Force stopping service ServiceRecord{… SystemUIService}` / `KeyguardService`；**无** `Process … (pid 8041) has died` → 脚本权限步骤崩溃循环内的 `am force-stop` 命中 fork 后仅 51ms 的 8041，形成「进程存活但服务被剥离」的僵尸进程 |
| 14:49:22.268 / 14:49:38.891 | 恢复辅助函数两次 `am force-stop com.android.systemui`（from pid 8133 / 8243）对已被标记 stopped 的 8041 无效；`pidof` 恒为 8041，12s 等待均返回 false（权限步骤 PASS 记为「SystemUI 重新启用后未在超时内发现进程，交由 finally 复核」；`recordStepSystemUiDisabled=true` 传入 `record-upload`） |
| 14:50:01.796、14:50:44.642、14:51:28.209、14:52:11.757、14:52:54.601 | `ANR in com.familyvault.app` ×5，与 `prepareAppInteraction` 5 轮对应（`mCurrentFocus=null`、`KeyguardController: mKeyguardShowing=true`、`mKeyguardOccluded=false`、`SystemUI pid=8041`、`锁屏显示=true`） |
| 14:53:31.945 | `FAIL record-upload`：无法把应用稳定带到可交互前台（授权后录音前；关闭系统崩溃弹窗 0 次；唤醒/Home 重置尝试 5 次；`SystemUI 再次恢复仍未检测到稳定新进程`；SystemUI pid=8041；锁屏显示=true；`mCurrentFocus=null`；`ResumedActivity: …MainActivity t9`） |
| 14:53:32 | `webview-offline-recovery` / `pwa-offline-cache` / `no-app-crash` 记「前置检查失败，本项未执行」；`device-settings-restored` PASS（finally `pm enable` 复核 `verified=true`） |

- **根因判定**：与 4.4 第一轮及 R44 attempt 8 **同一竞态类**；第二轮修复只改了 `prepareAppInteraction`（移除轮询内 force-stop）与 `restoreSystemUiAfterPermissionStep`（清理残留并等待稳定新进程），但**尚未消除竞态的产生点**——权限步骤崩溃循环内仍保留的 `am force-stop com.android.systemui`（当前 `scripts/android-emulator-acceptance.mjs` 第 2620–2623 行）。一旦它命中 AMS 刚 fork 尚未 attach 的 SystemUI 进程，即制造僵尸进程；随后 `am force-stop` 对该进程成为空操作、AMS 不再重启它，任何恢复等待都无法生效。Run `52312484195` 的通过（9.2.1）属该次 force-stop 把 SystemUI 干净杀死、进程完全消失后应用得以获焦的时序路径，**不代表竞态已消除**。
- **结论**：同一份代码（`838d75c` 代码树）在连续两次真实运行中 1 次通过（Run `52312484195`）、1 次失败（Run `52318198890`）——Android API 26 门禁仍为间歇性失败，**P2-2 不能标记为「已修复」**，应记为「部分修复、竞态未闭环」。真实通过证据（9.2.1）有效，但稳定性未达成。R46 修复方向（不在本轮未经评估直接改动）：权限步骤崩溃循环内不再无条件 `am force-stop`（仅关闭弹窗让 AMS 自行重启，或仅在确认进程已稳定驻留/已 attach 时才停止），`restoreSystemUiAfterPermissionStep` 以 SystemUI 服务绑定状态（`dumpsys activity services` 中 `SystemUIService`/`KeyguardService` 已连接且稳定）而非仅 `pidof` 判定恢复，并补充对应单测与真实 API 26 验证。不得以重跑直到通过、延长等待或跳过 `record-upload` 处理。


---

## 5. SQLite 单实例安全防护技术方案（任务四；本阶段只交付设计与故障测试方案，未实施）

### 5.1 现状审查结论

| 文件 | 关键事实 |
| --- | --- |
| `server/src/models/database.js` | 使用 `sql.js`（`initSqlJs` / `new SQL.Database(buffer)` / `openDatabaseForPath`），数据库整体加载进内存，写操作后由 `saveSnapshotToFile` 将整库序列化以「临时文件 + rename」方式写回主库（并维护 `.bak`）；启动时 `initDatabase()` 执行损坏检测与 `.bak` 恢复（`.recovery-pending` 标记、会话撤销）。**全文件没有跨进程互斥：没有锁文件、没有 `flock`/`fcntl`、没有 pid 检查**。 |
| `server/src/app.js` | 启动顺序：data gate → `assertSecurityConfig` → `initDatabase` → `listen`；第 199 行仅打印「部署模式：单实例（SQLite/sql.js 单写者）；不支持多副本/多实例共享同一数据库，详见运行手册第 14 节」日志提示，不做任何强制检测。 |
| `server/src/utils/runtimeDataGate.js` | `FAMILYVAULT_ENFORCE_DATA_GATE=1` 时动态加载 `docker-permission-check.mjs` 校验 UID/GID/路径权限（属主、mode、符号链接），失败即抛错阻止启动；**只校验权限，不校验是否已有其它写者**。 |
| `docker-compose.yml` | 单服务 `familyvault`、无 `deploy.replicas`、命名卷 `familyvault-data:/app/data`、`user "10001:10001"`、`cap_drop: ALL`、`no-new-privileges`；文件头注释明确禁止 `--scale familyvault=N`（N>1）与多实例共享卷。**属文档约束，编排层不会自动拒绝 `docker compose --scale`**（`docker compose` 对无 `deploy` 配置的 scale 不做单副本校验；有 volumes 的项目默认 `compose up --scale` 在存在命名卷时可能被忽略或需显式启用——不构成可靠技术门禁）。 |
| `Dockerfile` | 运行阶段 `USER familyvault(10001)`、`VOLUME /app/data`、单 `CMD ["node","server/src/app.js"]`，无 pm2/cluster。 |
| `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 第 14 节（§14.2）、§26.3、§27.3 明确「仅支持单实例单写者，不提供跨进程写锁或重复写者自动检测」「禁止 `--scale`、`replicas>1`、多主机共享卷（NFS/SMB）、滚动更新期间新旧容器并行写入」「发布/回滚采用先停旧、再启新」；§14 另记录「重复数据写入侵入性评估：当前无可依赖的自动重复写入检测……」。 |

**风险重述（P2，R44 已登记）**：同一数据卷被两个进程同时写入时，各自持有内存库快照并整库回写，后写者覆盖先写者，可造成已确认写入丢失或主库/`.bak` 不一致；现有健康检查无法识别外部写者。

### 5.2 方案比较

| 维度 | A. 进程级文件锁（`data/.lock` + pid，启动时检查） | B. 数据目录独占锁（OS 级/目录锁，进程存活期间一直持有） | C. 启动时单实例检查（检查 pid 文件/健康端点/端口） | D. 容器编排层单副本强制 |
| --- | --- | --- | --- | --- |
| 实现复杂度 | 低 | 中（跨平台差异需封装） | 低 | 低（配置） |
| 能阻止两进程同时启动（TOCTOU） | 否：检查后到写入前存在竞争，两进程可能都通过检查 | **能**：获取锁是原子操作，失败者直接退出 | 否 | 部分：仅 `docker compose` 且写死 `deploy.replicas: 1` 时提示/约束，`--scale`、k8s、宿主直跑、多宿主机均绕过 |
| 进程崩溃/被 SIGKILL 后陈旧锁 | 需基于 pid/启动时间/nonce 判定陈旧并接管，接管本身有竞态 | POSIX `flock`/独占打开由内核在进程退出时自动释放；纯 Node 目录锁 + 存活探测可接管，但需原子接管协议 | 依赖 pid 文件清理 | 无（容器重启后锁仍需应用处理） |
| 锁文件被删除/替换 | 无法感知 | 持有 fd/令牌 + 写前校验可发现丢失并 fail-closed | 无法感知 | 无法感知 |
| 两进程同时启动 | 可能都成功（危险） | 仅一个成功 | 可能都成功 | 同机 compose 正常，其它场景无效 |
| Windows / Linux 差异 | pid 存活可用 `process.kill(pid,0)`；文件锁语义需自实现 | POSIX 可用 `flock`/`fcntl`（Node 无内置，需原生模块或子进程 `flock`）或纯 Node 原子 `mkdir` 锁；Windows 无 `flock`，用原子 `mkdir` 目录锁 + 独占句柄/心跳实现 | 差异小 | 无差异 |
| 容器重启 / 卷迁移（PID 复用、hostname 变化） | PID 复用风险高（新容器 PID 1 与旧锁 pid 可能相同） | 锁元数据记录 hostname + 进程启动时刻 + 随机令牌；hostname 不同或 PID 复用可识别（保守策略：不同 hostname 时 fail-closed 要求人工确认） | 风险高 | 无 |
| 锁释放失败 | 残留锁阻断下次启动，需人工清理 | 内核锁随进程消亡；目录锁残留由存活探测接管；元数据清理失败不阻断 | 残留 pid 文件阻断启动 | 无 |
| 锁状态与数据库状态不一致 | 无法感知 | 每次写盘前校验令牌/锁存在，不一致转只读 degraded 并告警 | 无法感知 | 无 |
| 不引入新依赖 | 是 | 可仅用 Node 标准库（原子 `mkdir` + 心跳 + 写前校验），无需原生模块 | 是 | 是 |
| 结论 | 仅作诊断元数据，不作为强制 | **推荐（应用层唯一可靠强制）** | 与 B 合并（获取锁即启动检查），不单独采用 | 作为外层约束叠加，不单独依赖 |

**推荐方案：B + A 元数据 + D 外层约束，分两层实施**：
1. **应用层（必须）**：启动时（`initDatabase()` 之前、`listen` 之前）获取「数据目录实例锁」——`<dataDir>/.familyvault-instance.lock/` 目录（原子 `mkdir`，或该目录下 `owner.json` 用 `O_EXCL` 创建）作为互斥原语；持有者写入 `{ pid, hostname, bootToken, processStartMs, nonce, appVersion, acquiredAt }`，`fsync` 后回读校验；进程存活期间每 2–5 秒更新心跳文件 mtime（或在每次写盘时刷新）。获取失败时：
   - 锁存在且同 hostname、pid 存活且启动时刻匹配 → 直接以退出码非 0 失败，日志 `SINGLE_INSTANCE_LOCK_HELD`（含持有者 pid/acquiredAt），不读写数据库；
   - 锁存在且可判定为陈旧（同 hostname 且 pid 不存在/启动时刻不匹配，或心跳超过阈值且判死） → 走与 `docker-volume-migrate.mjs` 相同的「rename 到唯一 tombstone → 比对内容/nonce 一致 → 删除 tombstone → 重新原子创建」接管流程，记录 `staleLockRecovered`；比对不一致说明有并发接管，放弃并退出；
   - 锁存在且 hostname 不同（共享卷被另一容器/主机挂载） → **fail-closed 拒绝启动**，输出明确诊断与运维确认步骤，不自动接管。
2. **写前校验（防止锁被删除/替换后继续写）**：进程保留锁目录的打开句柄/记录 dev+ino（POSIX）或令牌；在 `saveSnapshotToFile` 之前（或每个写入请求的持久化阶段）校验锁目录仍存在、`owner.json` 的 nonce 与自身一致；不一致则拒绝写盘、转入 degraded 只读并返回 503（与现有 `runPersistedMutation` 降级语义一致），同时记录高优先级告警。心跳线程负责低频巡检，使「锁被删」在数秒内被发现。
3. **释放**：优雅关闭（SIGTERM/SIGINT 停止接收新请求 → 等待在途请求结束 → 最后一次快照已完成 → 删除锁目录；删除失败仅记录告警，不改变退出语义），由下一次启动的陈旧锁接管处理残留。
4. **编排层（外层约束）**：`docker-compose.yml` 增加 `deploy.replicas: 1` 与 `update_config`/发布流程文档「先停旧、再启新」；在运行手册与 CI 部署检查中断言无 `--scale`；保留现有「禁止共享 NFS/SMB 卷」约束（网络文件系统的 `mkdir` 原子性与锁语义不可靠）。
5. **明确不做**：不更换 SQLite、不采用 WAL 多连接（`sql.js` 为内存库，整库回写模型不变）、不引入 Redis 或外部锁服务、不改变现有备份/恢复/会话撤销协议；锁文件与数据库备份目录隔离（不进入 `.bak`/媒体归档清单）。

### 5.3 边界场景处理矩阵（任务书要求的 7 类）

| 边界 | 处理方式 | 残留风险 |
| --- | --- | --- |
| 陈旧锁（进程崩溃/被 kill） | 同 hostname：pid 不存在或 `/proc/<pid>/stat` 启动时刻不匹配 → 原子接管；心跳超时作为辅助判据，不单独作为判死依据（避免主进程卡顿被误接管） | 极小窗口：接管过程中两进程同时判断陈旧 → tombstone 内容比对保证只有一个成功 |
| 锁被删除或替换 | 持锁句柄 dev+ino 校验 + 写前校验 + 心跳巡检；发现丢失立即转 degraded 只读并告警，不继续写盘；新进程可获取新锁但旧进程不再写入 | 巡检间隔内的极小窗口依赖写前校验（每个写请求一次）收敛 |
| 两进程同时启动 | 原子 `mkdir`/`O_EXCL` 只有一个成功；失败者在打开/读写数据库之前退出 | 无 |
| Windows / Linux 差异 | 统一以原子目录创建为互斥原语（NTFS/ POSIX 均原子）；POSIX 可附加 `O_NOFOLLOW`/`lstat` 防符号链接替换；Windows 无 POSIX 属主语义，锁目录权限沿用数据目录 ACL；pid 存活用 `process.kill(pid, 0)`（EPERM 视为存活）；进程启动时刻 Linux 用 `/proc/<pid>/stat` 第 22 字段，Windows 用 `process.uptime()` 推算创建时刻（精度秒级） | Windows 下启动时刻精度较低，极端 PID 复用场景由 hostname + 心跳 + nonce 共同降低概率 |
| 容器重启与卷迁移 | 锁在数据卷内（随卷迁移）；元数据含 hostname（Docker 默认容器 ID）与启动时刻：新容器重启后旧锁 hostname 不同 → 若旧容器已不存在可由编排层确认后人工清理，或采用「同卷迁移/重启 → 运维执行 `--takeover-instance-lock` 显式确认」；`docker-volume-migrate.mjs` 在预检阶段检查实例锁目录存在且心跳新鲜时拒绝迁移（与现有 `.familyvault-migration.lock` 互不替代） | 同卷跨主机挂载时需人工确认，属 fail-closed 预期行为 |
| 锁释放失败 | 启动时按陈旧锁处理：同 hostname 且 pid 已死 → 自动接管并记录 `staleLockRecovered=true`；无需人工介入；若元数据写入一半（非原子），以 `owner.json` 是否存在且可解析为准，半成品目录视为陈旧并接管 | 无 |
| 锁状态与数据库状态不一致 | 启动顺序固定为「获取实例锁 → 再执行损坏检测与 `.bak` 恢复（现有 `.recovery-pending` 流程）→ 再 `listen`」，锁期间不允许他人恢复；写前校验锁令牌；若锁丢失则丢弃内存修改（不写盘）转 degraded 只读，健康检查 503；锁的 `schemaVersion`/`appVersion` 记录用于诊断 | 与现有 degraded 语义一致，需运维修复后重启 |

### 5.4 故障测试方案（第四十六阶段实施时执行；本阶段只设计）

| # | 用例 | 预期 |
| --- | --- | --- |
| T1 | 同一数据目录并发启动两个真实 `startServer` 子进程（同时 spawn） | 恰好一个开始 `listen`；另一个退出码非 0、输出 `SINGLE_INSTANCE_LOCK_HELD`、未修改数据库文件哈希 |
| T2 | 第一个进程运行中启动第二个 | 第二者拒绝；第一者继续正常写入 |
| T3 | SIGKILL 第一个进程后立即重启 | 新进程成功接管（`staleLockRecovered=true`），数据库完整、已确认写入可见 |
| T4 | 运行中手工删除锁目录/替换 `owner.json` | 第一进程在下一次写前校验（或心跳巡检 ≤ 阈值）转 degraded 只读（503 `persistence-failed`），磁盘库不再变化；第二进程可启动但第一进程不写 |
| T5 | 锁路径为符号链接或含符号链接祖先 | 拒绝启动（fail-closed）；不被诱导写入 |
| T6 | 伪造锁 `pid=1` 但启动时刻不匹配（PID 复用） | 判定陈旧并安全接管 |
| T7 | 锁元数据 hostname 不同（模拟另一容器/主机） | 拒绝启动并输出人工确认指引，不自动接管 |
| T8 | 两进程竞态抢陈旧锁（同时接管） | 仅一个成功，另一个退出；tombstone 清理干净、无数据修改 |
| T9 | 注入锁创建/写入 `fsync`/rename 失败 | 启动失败且不产生半初始化数据库；下次启动可恢复 |
| T10 | 注入锁删除失败（退出阶段） | 进程仍正常退出；下次启动自动接管并记录 |
| T11 | 锁存在且数据库处于 degraded 只读 | 第二实例仍被拒绝；第一实例健康检查 503 |
| T12 | Windows NTFS 与 Linux（CI 双平台）：T1–T3、T4 基础路径 | 两平台行为一致；日志字段（hostname/pid/nonce）完整 |

> 上述测试应落在新增 `server/tests/single-instance-lock.test.mjs`（真实临时目录 + 子进程，不使用 mock 替代锁语义），并在 `docker-acceptance` 增加容器场景（同卷双容器 -> 第二者拒绝启动）。**本阶段未修改任何代码或新增测试文件**，等待第四十六阶段授权后实施。

---

## 6. 剩余原生工程和依赖审计（任务五）

### 6.1 Android Gradle 与构建配置

| 文件 | 核对内容（HEAD `838d75c`；`client/android/*` 自 `03c6137` 后未再变更） | 结论 |
| --- | --- | --- |
| `client/android/gradle/wrapper/gradle-wrapper.properties` | `distributionUrl=https://services.gradle.org/distributions/gradle-9.8.2-all.zip`、`validateDistributionUrl=true`、`networkTimeout=10000`、`retries=0`；**未配置 `distributionSha256Sum`** | 通过（A/B 既有等级），观察项 **P3-9**：wrapper 分发包完整性仅依赖 HTTPS 与 Gradle 官方域名，建议补充 `distributionSha256Sum` |
| `client/android/settings.gradle` | `repositories` 顺序为阿里云镜像（gradle-plugin / google / central）**优先于**官方 `google()`/`mavenCentral()`/`gradlePluginPortal()`；`include ':app'`、`apply from: 'capacitor.settings.gradle'` | 观察项 **P3-10**：第三方镜像优先使依赖解析可用性与完整性依赖镜像运营方；属既有配置，建议评估改为官方仓库优先或固定镜像可信策略 |
| `client/android/build.gradle` | AGP `9.4.1`、`google-services 4.5.0`（注释说明 Capacitor 9.2.0 要求 AGP 9.4.1 / Gradle 9.8.2，与 wrapper 一致）；仅 `google()`/`mavenCentral()` | 通过 |
| `client/android/variables.gradle` | `minSdk 26`、`compileSdk 37`、`targetSdk 37`；androidx 版本（Activity 1.13.0、AppCompat 1.8.0、Core 1.19.1、Webkit 1.17.1 等）、espresso 3.7.0、cordovaAndroid 15.1.0、junit 4.13.2 | 通过（minSdk 26 与 API 26 验收目标一致） |
| `client/android/app/build.gradle` | ① **R45 新增 Release 签名门禁** `FV_RELEASE_SIGNING_REQUIRED`：`gradle.taskGraph.whenReady` 中若 `keystore.properties` 不存在且有任务名含 `release` 即 `throw GradleException`，阻断原「无 keystore 时 `signingConfig signingConfigs.debug` 静默回退」；② 验收桥隔离保持：仅 `-PfvAcceptanceCookieBridge=true` 且任务名为 debug（或 clean/help/tasks/projects/properties/dependencies）才允许，拒绝 `FV_ACCEPTANCE_COOKIE_BRIDGE` 环境变量、`ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge` 与 `-DfvAcceptanceCookieBridge`，Release 任务在配置期 + `taskGraph.whenReady` 双重以 `FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED` 失败；源集 `main.java.srcDir` 仅在开关为真时指向 `src/acceptanceBridge/java`，否则 `src/standardBridge/java`；③ `release { minifyEnabled false; proguardFiles … }`、`versionCode 1`/`versionName "1.0"` 静态、`google-services` 插件仅当 `google-services.json` 存在时应用 | 通过；观察项 **P3-11**：Release 未启用 `minifyEnabled`/`shrinkResources`、版本号静态，属既有发布配置（非阻断，建议发布前按渠道确定版本策略与是否启用混淆） |

**`scripts/android-build-acceptance.mjs` 与本轮门禁的交互**：脚本先 `prepareCiSigning(root)` 用 `keytool` 生成一次性 PKCS12 并写 `keystore.properties`（`finally` 清理），再执行 `assembleRelease bundleRelease` 并对 APK/AAB 做桥标记扫描；另有 9 个反向用例（flag/env/gradle-env/系统属性/聚合/大写/`assembleDebug-with-env-rejected` 等）与 `FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED`、`FV_RELEASE_SIGNING_REQUIRED` 断言。CI Run `52307923176` 的 `android-build-acceptance` job 已通过（13:49:34 UTC），证明新门禁不影响正常 CI 签名构建且反向用例仍被拦截。

### 6.2 iOS 工程与 Swift 验收桥

| 对象 | 核对结果 | 结论 |
| --- | --- | --- |
| `client/ios/App/App.xcodeproj/project.pbxproj` | `IPHONEOS_DEPLOYMENT_TARGET = 16.0`；工程级 Debug `SWIFT_ACTIVE_COMPILATION_CONDITIONS = DEBUG`、Release 无该条件（默认空）；App target Debug = `DEBUG`、Release = `""`；`PRODUCT_BUNDLE_IDENTIFIER = com.familyvault.app`；`CODE_SIGN_IDENTITY = "iPhone Developer"`（工程级）、target `CODE_SIGN_STYLE = Automatic`；全文件**不含** `FV_ACCEPTANCE_COOKIE_BRIDGE` | 通过：验收条件只由 `xcodebuild` 命令行注入，不写入工程 |
| `client/ios/App/App/FvAcceptanceCookieBridge.swift` | 整个文件由 `#if FV_ACCEPTANCE_COOKIE_BRIDGE`（第 22 行）…`#endif`（第 722 行）包裹；`jsInterfaceName = "__fvNativeCookieBridge"`；`allowedMethods` 仅 5 个只读/收尾方法（`fvInspectCookies`、`fvStoreState`、`fvReplayOldSession`、`fvLog`、`fvFinish`）；`acceptanceMarker = "FV_ACCEPTANCE_IOS_COOKIE_BRIDGE"`；`#if targetEnvironment(simulator)` 区分模拟器；`baseRaw` 固定 `https://localhost:3101`；旧 Cookie 重放用独立 `URLSession`（`httpCookieStorage = nil`、`httpShouldSetCookies = false`、`httpCookieAcceptPolicy = .never`）；不提供写/删/注入 Cookie 接口，仅返回长度与 SHA-256 摘要 | 通过：Release 配置下该文件为空翻译单元，桥不可用 |
| `client/ios/App/App/Info.plist` | 含 `CFBundleIdentifier=$(PRODUCT_BUNDLE_IDENTIFIER)`、`CFBundleShortVersionString=$(MARKETING_VERSION)`、`CFBundleVersion=$(CURRENT_PROJECT_VERSION)`；**无** `NSAppTransportSecurity`/`NSAllowsArbitraryLoads`/`NSAllowsLocalNetworking` | 通过：未放宽 ATS |
| `client/capacitor.config.ts` | 默认生产 `server.url = 'https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY'`、`cleartext: false`、`androidScheme: 'https'`；`CAPACITOR_SERVER_URL` 环境变量可覆盖（`cleartext` 仅在 `http://` 时为真，供验收/测试）；`android.allowMixedContent: false`；`appId: 'com.familyvault.app'`、`webDir: 'dist'` | 通过：默认配置为远程 HTTPS，明文本地地址需显式环境变量覆盖 |
| 构建边界实测机制 | `scripts/ios-cookie-acceptance.mjs` 每次构建验收 Debug（含条件）、普通 Debug（无条件）、Release（无条件）三个变体并扫描全部文件标记；`project.pbxproj` 不得含条件；之后强制 `cap sync ios` 恢复生产 `server.url` 并校验 | 通过（A） |

### 6.3 依赖变更审计（`package-lock.json`，相对 `main` 的 diff）

- 规模：新增 **56** 个包、删除 **72** 个包、变更 **45** 个包（lock 文件 `+1454 / −1433`）。
- 关键变更：`@capacitor/cli` / `@capacitor/core` / `@capacitor/android` **8.6.0 → 9.2.0**（新增 `@capacitor/ios@9.2.0`）、`@capacitor/assets@4.0.0`、`@trapezedev/project 7.1.11 → 7.1.13`、新增 `@trapezedev/gradle-parse`、`@vitejs/plugin-vue 5.2.4 → 6.1.2`、`axios 1.21.0 → 1.23.0`、`multer 1.4.5-lts.2 → 2.5.0`、`node-cron 3.0.3 → 4.6.0`、overrides 指定 `glob 15.0.8`、`minimatch 11.0.18`、`node-html-parser 9.0.22`、`tar 7.5.22 → 8.1.9`、`semver 7.8.6`、`postcss 8.5.35`、`terser 5.51.4`、`typescript`/rolldown 平台 binding 更新；级联更新 `css-select 4.3.0 → 7.0.0`、`domutils 2.8.0 → 4.1.2`、`domhandler`/`domelementtype`/`nth-check`；移除 `esbuild@0.21.5` 平台包、`@capacitor/android@8.6.0`、`@antfu/utils` 等。
- `plist` 未出现在 overrides 中，三个来源链最终均解析为 `plist@3.1.1`（`npm ls plist --all`）：`@capacitor/assets@4.0.0 (overridden) → @trapezedev/project@7.1.13 → plist@3.1.1`；`@capacitor/cli@9.2.0 → native-run@2.1.0 → plist@3.1.1`；`@capacitor/cli@9.2.0 → plist@3.1.1`；`@capacitor/cli@9.2.0 → xcode@4.0.0 → simple-plist@1.3.1 → plist@3.1.1`。
- `docs/security/dependency-dispositions.json`：26 条记录（19 `fixed` / 7 `accepted`），`updatedAt: 2026-12-26`；7 条 plist 相关（`plist`、`simple-plist`、`xcode`、`native-run`、`@capacitor/cli`、`@capacitor/assets`、`@trapezedev/project`）均为 `status: "accepted"`、`severity: "high"`、`advisoryIds: ["GHSA-rwwr-mcmf-whxp"]`（`plist <5.0.1`，不可信 plist 解析无界递归），`scope` 为 `dev-tool`/`client-build`，`resolution` 记录「上游无兼容修复版本（plist ≥5.0.1 为 ESM 主版本变更，强塞将破坏 Capacitor CLI/Android 工程生成/iOS 依赖安装）」。**本阶段未改动该文件，未将任何 accepted 改为 fixed。**
- 风险结论：新增/升级的均为客户端构建工具链与 Capacitor 9 运行时依赖；服务端生产闭包仍由 `Dockerfile` 运行阶段 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts` 限定；`node-cron ≥4.6.0`、`multer ≥2.5.0` 已由 `docker-acceptance` 第 5b 步在生产镜像内实测断言；`plist` 工具链威胁模型与 R44 第 5 节一致（不解析外部不可信 plist，攻击面为开发者/CI 构建输入）。

---

## 7. 新发现 P0 / P1 / P2 / P3 问题清单（对应任务书第六项第 7 条）

### 7.1 P0 / P1

- **P0：无新增。**
- **P1：无新增。** 8 个高风险脚本、54 个服务端测试、原生工程与依赖中未发现未修复的 P0/P1 级缺陷。

### 7.2 P2

| 编号 | 问题 | 证据 | 状态 |
| --- | --- | --- | --- |
| P2-1（既有） | SQLite 单实例约束无技术层写锁，多进程共享同一数据卷可互相覆盖 | 第 5.1 节（`database.js` 无锁；`app.js:199` 仅日志；`docker-compose.yml` 注释；runbook §14/26.3/27.3） | **未实施（本阶段按任务书只交付技术设计与故障测试方案，见第 5 节）**；待第四十六阶段授权后按 T1–T12 实施与验证 |
| P2-2（R44 登记，R45 两轮修复后仍未闭环） | Android API 26 验收 `record-upload` 前置 `prepareAppInteraction` 反复失败（keyguard 未解除 / SystemUI 僵尸进程） | 第一轮：第 4.1 节 attempt 8 现场证据（`wm dismiss-keyguard` Permission Denial + `am start -W` 60s 挂起）；第二轮：4.4 节 Run `52307923176` 失败现场（`restoreSystemUiAfterPermissionStep` 仅凭 `pidof` 误判残留进程 6994 已恢复）；第三轮：4.5 / 9.3 Run `52318198890`（代码与 `838d75c` 相同）再次失败——权限循环内 `am force-stop` 于 14:49:19.996 命中 51ms 前刚 fork 的 pid 8041，形成无服务僵尸进程；修复提交 `03c6137`、`838d75c` | **未闭环（部分修复，仍间歇性失败）**：单测 22/22；Run `52312484195`（HEAD `838d75c`）API 26 22/22 真实通过（9.2.1），但同代码树 Run `52318198890`（HEAD `24f0e1a`，仅文档提交）API 26 再次失败（18 pass / 4 fail，`record-upload` 及 3 项前置失败传播）；同一代码树 1 次通过、1 次失败，稳定性未达成；R46 需消除权限循环 force-stop 竞态并改用 SystemUI 服务绑定状态判据（4.5），不得重跑至通过 |
| P2-4（R45 新发现，已修复） | Android Release 构建在缺少 `keystore.properties` 时静默回退 `signingConfigs.debug`，可能产出 debug 签名却标记为 Release 的产物 | `client/android/app/build.gradle` 原 `keystorePropertiesFile.exists() ? signingConfigs.release : signingConfigs.debug`；CI `android-build-acceptance` 以临时 keystore 构建 Release | **已修复**：新增 `FV_RELEASE_SIGNING_REQUIRED` 任务图期门禁（无 keystore 且有 release 任务即抛 `GradleException`）；`server/tests/android-build-acceptance.test.mjs` 11/11 通过；CI Run `52307923176` `android-build-acceptance` 通过（13:49:34 UTC） |
| P2-3（既有，外部） | GitHub 托管 macOS runner 排队/配额不足导致 macOS/iOS job 排队约 15 分钟后被取消（0 步）；R45 第一轮另观察到 iOS 获配的 runner 性能严重退化（9.1.2） | R44 附录 B；Run `52307923176` 两个 macOS 浏览器 job 排队 15 分钟取消；Run `52312484195` iOS 与 macOS Chromium attempt 1/attempt 2 均排队 15 分钟取消（macOS WebKit 获配成功）；Run `52318198890` iOS 与 macOS Chromium 再次排队 15 分钟取消（macOS WebKit 成功） | **未修复（外部基础设施）**；须在最终验收前于 HEAD 上取得 iOS WKWebView 与 macOS Chromium 实际成功运行证据 |

### 7.3 P3（新增，均为观察项/纵深建议，不阻断）

| 编号 | 问题 | 证据位置 | 建议 |
| --- | --- | --- | --- |
| P3-1 | `docker-acceptance.mjs` 末尾汇总对象为声明式静态模板（`ok: true`、`faultInjection.total: 35` 及 35 个布尔等），不是由断言结果动态计算 | `scripts/docker-acceptance.mjs` 末尾 `summary` 定义 | 由 `faultResults` 动态生成汇总（维护性） |
| P3-2 | `cleanupOnly` 在 Docker 不可用时记录「PASS 跳过兜底清理」并删除状态文件，丢失残留线索 | `scripts/docker-acceptance.mjs` `cleanupOnly` | 保留状态文件并标记 `cleanup-skipped` |
| P3-3 | `isInside()` 以 `!rel.startsWith('..')` 判断越界，误伤 `..foo` 合法目录名（偏严 fail-closed）；`--expected-uid/--expected-gid` 可由调用者设为 0（服务端门禁会再拒绝，但迁移脚本自身不阻止） | `scripts/docker-volume-migrate.mjs` | 改为 `rel !== '..' && !rel.startsWith('..' + path.sep)`；对 expected uid/gid 非 0 增加显式警告 |
| P3-4 | iOS 验收脚本 `runCmd` 继承整个 `process.env`（`npm run build` 继承宿主变量）；Node 侧 `httpsRequest` 使用 `rejectUnauthorized:false`（仅连 `localhost:3101` 自签测试服务）；`bundledLocalMode` 未实测 | `scripts/ios-cookie-acceptance.mjs` `runCmd`/`httpsRequest`/`sourceModes` | 构建子进程剔除 `CAPACITOR_SERVER_URL`；在测试服务端改用测试 CA 做校验；G5 按第 8 节补齐 |
| P3-5 | staging 进程身份在 Windows/macOS 缺少 Linux `/proc/<pid>/environ` token 绑定，防 PID 复用依赖启动标记 + HTTP HMAC 身份端点 | `scripts/staging.mjs` `verifyStagingProcess` | 记录为平台残余风险；CI 仅在 Linux 执行 |
| P3-6 | `verify-client-build.mjs` 仅静态校验构建物，阈值（JS≥10、CSS≥5、precache≥30）硬编码 | `scripts/verify-client-build.mjs` | 阈值从构建配置派生或随构建产物校验 |
| P3-7 | `android-emulator-acceptance.mjs` 的 `buildAcceptanceApk` 临时改写 manifest/network_security_config，`finally` 恢复；进程被 SIGKILL 时可能留下工作区改动 | `scripts/android-emulator-acceptance.mjs` `buildAcceptanceApk` | 改为在临时副本目录构建或 CI 结束校验 `git status` |
| P3-8 | 7 个测试文件为纯静态/纯函数契约（`android-api24-feasibility`、`android-build-acceptance`、`android-emulator-acceptance`、`ios-cookie-acceptance`、`dependency-upgrade-r16`、`node-runtime-version`、`media-signature`），3 个以配置/源码文本断言为主（`deployment-single-instance-r35`、`ci-actions-docker-deps`、`ci-root-test-gate-r34`）；其「通过」不能计为运行时行为证据 | 第 3.3 节 | 在审计引用中区分证据等级（本报告已区分） |
| P3-9 | Gradle wrapper 未配置 `distributionSha256Sum` | `client/android/gradle/wrapper/gradle-wrapper.properties` | 补充官方 SHA-256 |
| P3-10 | `settings.gradle` 第三方镜像优先于官方仓库 | `client/android/settings.gradle` | 评估官方仓库优先或镜像固定策略 |
| P3-11 | Android `release` 未启用 `minifyEnabled`/`shrinkResources`，`versionCode`/`versionName` 静态（1 / "1.0"） | `client/android/app/build.gradle:87-88,103` | 发布前确定版本策略与是否启用混淆 |
| P3-12 | R45 Run `52307923176` 的 iOS WKWebView job 在 `login` 阶段超时失败：获配 macOS runner 严重退化（对 `127.0.0.1` 静态页面 `firstMeaningfulPaint=44.35s`、`loadEvent=53.73s`），`POST /api/auth/login` 在服务端无 finish 记录、客户端于 ~14.5s 取消，原生驱动 30s 页面等待失败。同脚本在 R44 两次成功、本轮提交未触及 iOS/客户端/服务端代码；未修改脚本超时或断言掩盖，由后续 Run 验证可重复性（9.1.2 / 9.2） | `../r45-evidence/run52307923176/ios-job.log`、`ios-art/` | 属外部 CI 性能抖动；建议关注 macOS runner 性能基线（如页面加载耗时写入诊断/基线告警），不得以延长超时或跳过阶段替代失败分析 |
| P3-13 | `prepareAppInteraction` 的 SystemUI 恢复（`restoreSystemUiAfterPermissionStep`）仍依赖 `pidof` 文本输出与 `am force-stop` 触发 AMS 持久进程重启的时序：Run `52312484195` 的 API 26 真实通过运行中（9.2.1），该函数在 12s 内未观察到稳定的新 SystemUI 进程并如实返回 false（detail 记录「SystemUI 重新启用后未在超时内发现进程，交由 finally 复核」），而该时刻 SystemUI 进程已彻底死亡、应用不再被 keyguard 阻挡，`record-upload` 的真实录音/上传/完整性断言与 `device-settings-restored` 的 `pm enable` 复核共同决定通过；`pidof=残留但服务被剥离` 的僵尸态（R45 第一轮 pid 6994、第二轮后 Run `52318198890` pid 8041、R44 attempt 8 pid 6484）仍会失败；Run `52318198890` 表明该竞态来源（权限循环内 `am force-stop`）仍在，已并入 P2-2「未闭环」跟踪。该函数只作为诊断提示，不是通过判据；若后续出现「force-stop 后无新 pid 且应用仍无法获焦」的失败，属 fail-closed，应记录现场 logcat 并改为受控拉起方式，不得降低 `mCurrentFocus` 判定 | 4.4 节、4.5 节、9.2.1、9.3；`scripts/android-emulator-acceptance.mjs` |

> R44 既有 P3-1…P3-5（归档恢复双 owner 为预期设计、媒体恢复在 DB 事务外的幂等设计、公开地理接口无认证限流、CSP 硬编码生产域名、平台条件跳过测试）全部维持原结论，状态未变。

---

## 8. 依赖风险与跨平台未验证项目（对应任务书第六项第 8 条）

### 8.1 依赖风险摘要

- `npm audit` / 依赖门禁结果引用 R44 记录（本轮未改依赖与台账）：根 `npm audit` 0 漏洞；`GATE_RESULT ok=true, errors=0, warnings=0`；服务端生产闭包 critical=0 / high=0 / installScripts=0；处置台账 26 条（19 `fixed` / 7 `accepted`）。本轮两轮修复共修改 6 个文件（`03c6137` 4 个：`client/android/app/build.gradle`、`scripts/android-emulator-acceptance.mjs`、`server/tests/android-build-acceptance.test.mjs`、`server/tests/android-emulator-acceptance.test.mjs`；`838d75c` 2 个：`scripts/android-emulator-acceptance.mjs`、`server/tests/android-emulator-acceptance.test.mjs`），**未改动 `package-lock.json`、`package.json` 与 `docs/security/dependency-dispositions.json`**；相对 `main` 的 lock 变更已在第 6.3 节逐项核对。
- 7 项 `plist` High 告警（`GHSA-rwwr-mcmf-whxp`）维持 `accepted`：上游 `@capacitor/cli@9.2.1`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13`、`native-run@2.1.0`、`simple-plist@1.3.1`、`xcode@4.0.0` 仍声明 `plist ^3.x`，修复版 `5.0.1+/6.0.x` 为 ESM-only 破坏性变更，不可安全 override；不进入生产镜像（仅客户端构建工具链）。
- 残余风险：开发机/CI 若解析外部不可信 plist 可能触发无界递归（DoS）；缓解为只构建受信任仓库内容、只读 token。

### 8.2 跨平台未验证项目（G1–G9，全部维持未验证/未完成）

| # | 门禁项 | R45 后状态 | 说明 |
| --- | --- | --- | --- |
| G1 | iOS 真机 | **未验证** | 仍仅有 iOS 模拟器证据（`physicalDevice.verified=false`） |
| G2 | iOS 16 | **未验证** | CI runner 无 iOS 16 运行时（`ios16Status=runtime-unavailable-on-runner`），deployment target 16.0 未提高 |
| G3 | Android 实体设备 | **未验证** | 仅模拟器 API 26/34/36（`physicalDevice.verified=false`）；API 26 脚本缺陷已修复，实体设备仍未测 |
| G4 | 原生 Safari | **未验证** | 仅 Playwright WebKit/Chromium |
| G5 | 本地打包资源模式 | **未验证** | iOS 证据明确 `bundledLocalMode.tested=false`；Android 同样未测无 `server.url` 的本地 `dist` 模式 |
| G6 | Cookie ≥7 天长期持久化 | **未验证** | 仅短周期/模拟时钟验收 |
| G7 | 客户端版本覆盖率 | **未完成** | 无灰度发布与版本分布数据 |
| G8 | 生产灰度监控 | **未完成** | 无预发/灰度部署、告警阈值与回滚触发条件 |
| G9 | Cookie 回滚演练（生产类环境） | **未完成（仅隔离演练）** | 仅 `migration-rollback-drill-r41.mjs` 在临时目录/HTTPS 测试服务演练 |

> 结论不变：在 G1–G9 全部取得证据前，不启用生产 `cookie`/`both` 模式（生产默认 `AUTH_TRANSPORT=bearer`；启用需显式 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true` 与 `AUTH_COOKIE_SECURE=true`）。

---

## 9. 最新 CI 运行结果

### 9.1 Run `52307923176`（HEAD `03c6137`，attempt 1，completed / failure）——首次真实验收，完整保留

- 元数据：workflow `CI`，事件 `pull_request`，分支 `fix/family-switch-data-leak`，创建/开始 `2026-12-28T13:46:04Z`，结束 `2026-12-28T14:01:06Z`（`run.json` `updated_at`；各 job 最晚 14:01:03Z 完成，两个被取消的 macOS job 于 14:01:06Z 终止）；`run_attempt = 1`；**未对该 Run 执行 rerun**，未以重跑覆盖首次失败。
- 汇总（`jobs.json`，19 个 job）：**success 14、failure 2、cancelled 2、skipped 1**。

| Job | 结果 | 开始–结束（UTC） | 说明 |
| --- | --- | --- | --- |
| build-and-smoke | success | 13:46:11–13:50:06 | 依赖安全门禁、服务端/客户端/根目录测试、Linux 卷迁移与媒体持久化专项、迁移演练 |
| node-runtime-compat (Node 24) | success | 13:46:11–13:47:09 | |
| node-runtime-compat (Node 26) | success | 13:46:11–13:47:05 | |
| windows-ntfs-recovery (Windows NTFS) | success | 13:46:07–13:48:27 | |
| docker-deploy-acceptance | success | 13:46:12–13:48:13 | |
| cookie-e2e-and-migration (both/cookie E2E + multipart + SW + CSRF + 迁移回滚演练) | success | 13:46:11–13:48:45 | |
| android-build-acceptance | success | 13:46:10–13:49:34 | 含 R45 新增 `FV_RELEASE_SIGNING_REQUIRED` 门禁、验收桥扫描与 9 个反向用例 |
| android-api24-feasibility（独立工作树真实构建） | success | 13:46:12–13:48:11 | |
| android-api24-emulator（仅可行性验证通过时执行） | skipped | 13:48:12 | 门禁判定不执行（预期） |
| android-cookie-webview-acceptance (API 26) | success | 13:46:15–13:49:29 | |
| android-cookie-webview-acceptance (API 34) | success | 13:46:10–13:50:15 | |
| android-cookie-webview-acceptance (API 36) | success | 13:46:11–13:51:00 | |
| android-emulator-acceptance (API 34) | success | 13:46:10–13:50:42 | |
| android-emulator-acceptance (API 36) | success | 13:46:11–13:51:48 | |
| **android-emulator-acceptance (API 26)** | **failure** | 13:46:10–13:55:22 | 失败步骤「Android 模拟器真实安装与功能验收（API 26）」，13:47:48 开始执行，退出码 1；失败检查 `record-upload`；artifact `android-emulator-api26`（id `18056151320`）。见 9.1.1 与 4.4 |
| **ios-cookie-webview-acceptance (iOS Simulator / WKWebView)** | **failure** | 13:51:08–14:01:03 | 模拟器 `login` 阶段「等待登录后首页超时（30000ms）」；artifact `ios-cookie-webview-evidence`（id `18056845756`）。见 9.1.2 |
| browser-cookie-cross-platform (windows-latest / chromium) | success | 13:46:07–13:47:18 | |
| browser-cookie-cross-platform (macos-latest / chromium) | **cancelled** | 13:46:05–14:01:06 | 排队约 15 分钟未获 macOS runner，0 步，Run 结束时被取消（与 R44 相同的托管 macOS runner 排队问题，P2-3） |
| browser-cookie-cross-platform (macos-latest / webkit) | **cancelled** | 13:46:05–14:01:06 | 同上（0 步） |

证据目录 `../r45-evidence/run52307923176/`：`run.json`、`jobs.json`、`artifacts.json`、`api26-job.log`、`ios-job.log`、`api26-art/`（`result.json`、`failure-logcat.txt`、`failure-focus.txt`、`failure-system-state.json`、`failure-screen.png` 及步骤截图）、`ios-art/`（`ios-webview-evidence.json`、`ios-bridge-build-evidence.json`、`logs/`、`phases/login.json`）。

#### 9.1.1 失败 job：android-emulator-acceptance (API 26)

- 失败断言原文（`api26-job.log` 第 743 行）：

  `FAIL record-upload - 授权后录音、上传与音频下载校验 | 无法把应用稳定带到可交互前台（授权后录音前；关闭系统崩溃弹窗 0 次；唤醒/Home 重置尝试 5 次；SystemUI pid=6994；锁屏显示=true；电源：mWakefulness=Awake | mUserActivitySummary=0x1 | …；窗口策略：mAwake=true | mScreenOnEarly=true mScreenOnFully=true | mKeyguardDrawComplete=true …；Activity：… ResumedActivity: …com.familyvault.app/.MainActivity t9…；焦点：mCurrentFocus=null mFocusedApp=AppWindowToken{…MainActivity…} ResumedActivity: …MainActivity t9}）`

- 第一轮修复（`03c6137`）确实生效：失败诊断中不再出现 `dismissKeyguard … Permission Denial`，也不再出现 `wm dismiss-keyguard`；`prepareAppInteraction` 单轮 `am start` 已收紧为 20s（5 轮合计约 3.5 分钟，而非旧版每轮 60s）。
- 新根因（R45 第二轮定位）：权限步骤循环内的 `am force-stop com.android.systemui` 与 AMS 持久进程重启竞态，13:51:32.714 AMS 刚启动 `pid 6994`，13:51:32.768 脚本的 force-stop 命中该刚 fork、尚未 attach 的进程：日志只出现 `Force stopping com.android.systemui` 与 `Force stopping service ServiceRecord{… SystemUIService}` / `KeyguardService`，没有 `Process … has died`；此后 6994 持续存活（`pidof` 有值）但已无 StatusBar/KeyguardService。随后 `restoreSystemUiAfterPermissionStep` 执行 `pm enable com.android.systemui` 后 `pidof` 立即读到 6994，误判 `restored=true`；系统从此没有 SystemUI 服务：`KeyguardController: mKeyguardShowing=true`、`mCurrentFocus=null`，`am start` 后应用因「无焦点窗口」收到输入事件而 ANR（13:52:25 与 13:53:09 两次 `ANR in com.familyvault.app … Killing … (adj 0): bg anr`），5 轮后失败。完整时间线与系统日志引用见 4.4。
- 判定：**验收脚本 `restoreSystemUiAfterPermissionStep` 恢复判据缺陷**（仅凭 `pidof` 非空，无法识别服务已被 force-stop 的残留进程），不是应用逻辑缺陷；原有断言未降低，脚本如实失败并保留现场日志与 artifact。

#### 9.1.2 失败 job：ios-cookie-webview-acceptance (iOS Simulator / WKWebView)

- **构建边界阶段全部通过**：`ios-art/ios-bridge-build-evidence.json`：`ok: true`、`acceptanceMarkersFound` 6 个（含 3 个必需标记 `__fvNativeCookieBridge`、`FV_ACCEPTANCE_IOS_COOKIE_BRIDGE`、`fvInspectCookies`）、`controlDebugClean: true`、`controlReleaseClean: true`、`productionCapConfigRestored: true`、`projectCondition: false`（三变体 Debug 验收 / Debug 对照 / Release 对照构建与扫描均成功）。
- **模拟器阶段**：13:57:45 隔离 HTTPS 测试服务端就绪（`首次部署已完成`、`Database initialized`）；App 13:57:48 启动。`ios-art/logs/simulator-login.log` 中 WebKit 页面加载时序 `firstVisualLayout=4.545 firstMeaningfulPaint=44.350 domContentLoaded=42.795 loadEvent=53.727`——对 `127.0.0.1` 静态页面的首屏 44 秒、load 54 秒，说明该 macOS runner 当时性能严重退化（对照 R44 成功运行整段 iOS 脚本仅 7 分 25 秒、其中模拟器四阶段约 2 分 10 秒）。`ios-art/phases/login.json`：`entry-settled` 13:58:48.706（`home:false, path:/login`）→ `login-form-filled` 13:58:48.719 → `login-submitted` 13:58:48.728。
- **登录请求未获响应**：`ios-art/ios-webview-evidence.json` 的 `serverRequests` 末条记录 13:58:49.304 服务端收到 `POST /api/auth/login`（`origin: https://localhost:3101`），但到 14:00:13 脚本退出都没有 `status`（finish）记录；`simulator-login.log` 13:59:03.786 显示该请求（resourceID=175）被客户端以 `willCancel: (type=3, code=-999)` 取消；原生驱动于 13:59:19 抛出 `阶段 login 失败：等待登录后首页超时（30000ms） href=https://localhost:3101/login ready=complete`（`ios-job.log` 14:00:13 退出码 1）。此前 `checks` 中 `account-setup: pass`、`security-boundary: pass`；未进入 restore/logout 阶段（`phases` 仅 `login`）。
- 判定：**外部分配的 macOS runner 极端性能退化（本机静态页面加载 54s）叠加 30s 页面等待 / 前端请求超时导致的超时失败**；本轮提交（`03c6137`、`838d75c`）仅改动 Android 脚本/单测与 Gradle，与 iOS 工程、客户端与服务端代码无关；R44 的 Run `52271733135`（11:13:05–11:21:42）与 `52285223778`（12:35:47–12:44:54）同一 iOS 脚本均成功。**未修改 iOS 脚本超时或断言来"修复"该失败**（不延长超时伪造成功）；首次失败与 artifact 完整保留，由新提交触发的完整 Run（9.2）重新验证。

### 9.2 Run `52312484195`（HEAD `838d75c`，attempt 1；两轮修复提交后的完整 CI）

- 元数据：workflow `CI`，事件 `pull_request`，分支 `fix/family-switch-data-leak`，创建 `2026-12-28T14:12:32Z`；attempt 1 最后一个 job（被取消的两个 macOS job）于 `14:27:34Z` 终止，`run.json`：`status=completed`、`conclusion=failure`（失败原因是 2 个 macOS job 排队 15 分钟后被取消，**无任何 job 执行失败**）。`run_attempt = 1`。
- attempt 1 汇总（`jobs.json`，19 个 job）：**success 16、skipped 1、cancelled 2、failure 0**。

| Job | 结果 | 开始–结束（UTC） | 说明 |
| --- | --- | --- | --- |
| build-and-smoke | success | 14:12:39–14:16:12 | 依赖安全门禁、服务端/客户端/根目录测试、Linux 专卷迁移/媒体持久化、迁移演练 |
| node-runtime-compat (Node 24) | success | 14:12:50–14:13:46 | |
| node-runtime-compat (Node 26) | success | 14:12:38–14:13:27 | |
| windows-ntfs-recovery (Windows NTFS) | success | 14:12:35–14:14:42 | |
| docker-deploy-acceptance | success | 14:12:55–14:14:47 | |
| cookie-e2e-and-migration (both/cookie E2E + multipart + SW + CSRF + 迁移回滚演练) | success | 14:12:40–14:15:20 | |
| android-build-acceptance | success | 14:12:40–14:17:06 | `FV_RELEASE_SIGNING_REQUIRED` 门禁 + 验收桥扫描 + 9 个反向用例 + Release APK/AAB 构建与桥标记扫描 |
| android-api24-feasibility（独立工作树真实构建） | success | 14:12:40–14:13:37 | |
| android-api24-emulator（仅可行性验证通过时执行） | skipped | 14:13:37 | 门禁判定不执行（预期） |
| android-cookie-webview-acceptance (API 26) | success | 14:12:38–14:16:05 | |
| android-cookie-webview-acceptance (API 34) | success | 14:12:38–14:16:13 | |
| android-cookie-webview-acceptance (API 36) | success | 14:12:39–14:16:23 | |
| **android-emulator-acceptance (API 26)** | **success** | **14:12:40–14:19:04** | **22/22 检查全部 pass，`result.json` `ok:true`；见下** |
| android-emulator-acceptance (API 34) | success | 14:12:38–14:17:04 | |
| android-emulator-acceptance (API 36) | success | 14:12:38–14:17:31 | |
| browser-cookie-cross-platform (windows-latest / chromium) | success | 14:12:35–14:14:02 | |
| browser-cookie-cross-platform (macos-latest / webkit) | success | 14:22:35–14:23:23 | 排队约 10 分钟后获配 runner，48 秒执行完成 |
| **ios-cookie-webview-acceptance (iOS Simulator / WKWebView)** | **cancelled** | 14:12:33–14:27:34 | 排队 15 分钟未获 macOS runner（0 步，`runner_name` 为空）被取消；无模拟器执行证据 |
| **browser-cookie-cross-platform (macos-latest / chromium)** | **cancelled** | 14:12:33–14:27:34 | 同上（0 步） |

证据目录 `../r45-evidence/run52312484195/`：`run.json`、`jobs.json`、`jobs-attempt2.json`、`artifacts.json`、`api26-job.log`（848 行）、`api26-art.zip` 与解压件 `api26-art/`（`result.json`、`logcat.txt` 12,684 行、10 张步骤截图、`fv-chooser-e2e.png`）。

#### 9.2.1 API 26 真实通过证据（`android-emulator-acceptance (API 26)`，job id `161786291441`，artifact `android-emulator-api26` id `18058011958`）

- 运行环境（`result.json` `device`）：`Android 8.0.0`（API 26，`x86_64`，`Android SDK built for x86_64`，System WebView `com.android.chrome 69.0.3497.100`）。脚本执行窗口 `14:15:10.973Z`–`14:18:53.231Z`（约 3 分 42 秒；上一轮失败运行中 `prepareAppInteraction` 单是 5 轮等待就耗时约 3 分 40 秒）。
- 汇总（`result.json`）：`ok: true`、`summary = {"total":22,"pass":22,"fail":0,"notCovered":0}`、`gate = {"ok":true,"requiredCount":22,"optionalWhitelist":[],"missingRequired":[],"failedRequired":[],"requiredNotCovered":[],"unknownOptional":[],"optionalNotCovered":[],"restoreOk":true}`。
- 22 项检查全部 `pass`（均为必需项）：`install`、`launch`、`csp-webview`、`register`、`data-write`、`data-read`、`media-upload-image`、`media-download-image`、`file-chooser`、`media-upload-invalid`、`family-switch`、`logout`、`login`、`back-exit`、`state-restore`、`back-navigation`、`record-permission-request`、`record-upload`、`webview-offline-recovery`、`pwa-offline-cache`、`no-app-crash`、`device-settings-restored`。
- 关键功能断言（均为真实设备操作与下载校验，非返回值自证）：
  - `record-permission-request`（14:18:26.934）：系统权限弹窗真实出现（控件文本 `["Allow 家史馆 to record audio?","DENY","ALLOW"]`）→ 点击拒绝 2 次/2 轮 → 页面提示 `麦克风权限被拒绝，请在浏览器设置中允许访问麦克风`，应用未崩溃。
  - `record-upload`（14:18:47.460）：授权后真实录音并上传成功，`bytes=9367`、文件头 `1a45dfa3`（WebM/Matroska）、`contentType=audio/webm`、消息列表 `["Grandpa\n语音留言 0:01\n14:18"]`、音频下载完整性 `{"total":1,"ok":1,"unverified":0,"missing":0,"sizeMismatch":0,"hashMismatch":0,"unreadable":0,"integrityFailed":0}`。
  - `state-restore`、`family-switch`、`webview-offline-recovery`、`pwa-offline-cache`（Service Worker 接管，缓存 74 个资源）、`back-exit`、`back-navigation` 均按原断言通过。
  - `no-app-crash`：`logcat.txt` 中 `ANR in com.familyvault` **0 次**、`com.familyvault.app` 的 `FATAL EXCEPTION` **0 次**；`device-settings-restored`：`deviceSettings.ok=true`，`systemui` 恢复项 `pm enable com.android.systemui` 复核 `verified=true`。
- 权限步骤期间系统侧真实状态（`logcat.txt`，与 4.4 的失败现场对照）：
  - 14:16:28.287 脚本按既有逻辑临时停用 SystemUI（`pm disable-user` + `am force-stop`）后，API 26 镜像上的系统自身缺陷仍出现：`com.android.systemui` 每次被 AMS 持久重启后在 `StatusBar.onKeyguardOccludedChanged` 抛 `NullPointerException` 崩溃，`logcat` 中 `com.android.systemui` 的 `FATAL EXCEPTION` 共 21 次（集中在 14:16:40–14:18:07，全部为 SystemUI 进程，非应用）；脚本按既有权限步骤循环反复关闭系统弹窗并 `am force-stop` SystemUI。
  - 14:18:09.543 权限循环结束后，`restoreSystemUiAfterPermissionStep` 执行 `pm enable` → 读取 `stalePid` → `am force-stop` 清理残留（14:18:26.104）→ 在 12s 内**未观察到稳定的新 SystemUI pid**，返回 `false`；脚本如实把这一事实写入 `record-permission-request` 的 detail：「SystemUI 重新启用后未在超时内发现进程，交由 finally 复核」。
  - 与上一轮失败现场（进程存活但服务被 force-stop 剥离的僵尸态，`mCurrentFocus=null`）不同，本轮该时刻 SystemUI 进程已彻底死亡（无存活进程，`Force stopping` 后无 `Process … has died` 的残留存活），应用不再被 keyguard 阻挡：`prepareAppInteraction` 随后把应用带到真实前台，`record-upload` 仅 21 秒即完成真实录音、上传与完整性校验。恢复辅助函数返回 `false` 仅表示「未确认到稳定的新 SystemUI 进程」，**不是**通过判据；本轮通过由 `record-permission-request`、`record-upload` 的 UI/服务端/下载完整性断言与 `device-settings-restored` 的 `pm enable` 复核共同支撑，脚本未因此跳过任何检查或降低任何断言。
- 两轮修复对该 job 的效果对照：第一轮失败（Run `52307923176`，`record-upload` FAIL，现场见 4.4/9.1.1）→ 第二轮后同一 job `success`、22/22 pass、无 ANR、最终 `restoreOk=true`。

#### 9.2.2 未在 HEAD `838d75c` 上获得执行结果的 job（外部分配）

- `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)` 与 `browser-cookie-cross-platform (macos-latest / chromium)` 于 14:12:33 入队，至 14:27:34 恰好 15 分钟后被 GitHub 取消（`steps: []`、`runner_name: null`），**未执行任何步骤**；同一 Run 中另一 macOS job（`macos-latest / webkit`）在排队约 10 分钟后获配 runner 并在 48 秒内成功，说明 macOS runner 池并非完全不可用，而是排队调度在 15 分钟处终止了未获配的 job（与 R44 以来 P2-3 同源的外部基础设施问题）。
- 处置：对 Run `52312484195` 执行 `rerun-failed-jobs`（**仅重新运行被取消的 2 个 job，不重跑已通过的 17 个 job**，已通过的 API 26 等证据保持 attempt 1 原记录），见 9.2.3；不改超时、不跳过、不用其他 job 结果替代 iOS 证据。

#### 9.2.3 attempt 2（仅重跑被取消的 2 个 macOS job）与 Run 最终结论

- 14:28:35Z 对 Run `52312484195` 执行 `rerun-failed-jobs`（HTTP 201，`rerun-response.txt`）。attempt 2（14:28:37Z 起）**仅重跑了 attempt 1 被取消的 2 个 job**：`ios-cookie-webview-acceptance (iOS Simulator / WKWebView)` 与 `browser-cookie-cross-platform (macos-latest / chromium)`；其余 17 个 job（16 success 含 API 26 + 1 skipped）保持 attempt 1 原结果，未重跑（`jobs-attempt2.json` 中这些 job 的 `run_attempt=2` 但时间仍为 14:12–14:22，未产生新运行）。
- attempt 2 的两个 job 从 14:28:37Z 排队至 14:43:38Z（15 分 01 秒）再次被取消：仍为 0 步、未分配 runner（`runner_name` 为空）。连同 attempt 1（14:12:33→14:27:34，15 分 01 秒），两次排队均在 15 分钟处被系统取消，与同一 Run 中 `macos-latest / webkit` 排队约 10 分钟即获配并 48 秒完成形成对照。
- Run 最终状态（`run.json`）：`status=completed`、`conclusion=failure`、`run_attempt=2`、`updated_at=14:43:39Z`；19 个 job 最终统计：**success 16、skipped 1、cancelled 2、failure 0**。
- Run 最终结论：代码 HEAD `838d75c` 上，**所有获配 runner 并实际启动的 job 全部成功**（含 Android API 26 的 22/22 真实通过）；`ios-cookie-webview-acceptance` 与 `macos-latest / chromium` 在两次排队中均于 15 分钟处被外部取消（0 步），**未在 HEAD 上取得执行证据**，属 P2-3 外部 macOS runner 排队阻塞，不是代码、测试或断言失败。未通过缩短等待、跳过 job 或替换浏览器等方式伪造通过。

> 说明：本报告首次提交的文档提交 `24f0e1a`（`838d75c` 之上仅新增文档）触发了 Run `52318198890`，其代码与 `838d75c` 完全相同。该 Run 的 API 26 再次失败（见 9.3），因此 9.2 的通过证据有效但不能视为稳定修复；对代码 HEAD `838d75c` 的最终稳定性结论以 4.5、9.3 与第 10 节为准。

### 9.3 Run `52318198890`（HEAD `24f0e1a`，仅文档提交；代码与 `838d75c` 相同，attempt 1，completed / failure）

- 元数据：workflow `CI`，事件 `pull_request`，分支 `fix/family-switch-data-leak`，创建 `2026-12-28T14:44:34Z`，完成 `14:59:36Z`，`run_attempt = 1`（未 rerun）；`run.json`：`status=completed`、`conclusion=failure`。该提交 `24f0e1a` 相对 `838d75c` 仅新增 `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R45.md`，代码树完全相同。
- 汇总（`jobs.json`，19 个 job）：**success 15、skipped 1、cancelled 2、failure 1**。

| Job | 结果 | 开始–结束（UTC） | 说明 |
| --- | --- | --- | --- |
| build-and-smoke | success | 14:44:40–14:48:07 | 依赖安全门禁、服务端/客户端/根目录测试、专项持久化与迁移演练 |
| node-runtime-compat (Node 24) | success | 14:44:40–14:45:25 | |
| node-runtime-compat (Node 26) | success | 14:44:42–14:45:48 | |
| windows-ntfs-recovery (Windows NTFS) | success | 14:44:37–14:46:41 | |
| docker-deploy-acceptance | success | 14:44:41–14:46:46 | |
| cookie-e2e-and-migration | success | 14:44:42–14:47:23 | both/cookie E2E + multipart + SW + CSRF + 迁移回滚演练 |
| android-build-acceptance | success | 14:44:40–14:47:57 | `FV_RELEASE_SIGNING_REQUIRED` + 验收桥扫描 + 反向用例 |
| android-api24-feasibility | success | 14:44:41–14:45:40 | |
| android-api24-emulator | skipped | 14:45:41 | 门禁判定不执行（预期） |
| android-cookie-webview-acceptance (API 26) | success | 14:44:40–14:48:04 | |
| android-cookie-webview-acceptance (API 34) | success | 14:44:40–14:48:13 | |
| android-cookie-webview-acceptance (API 36) | success | 14:44:40–14:49:04 | |
| **android-emulator-acceptance (API 26)** | **failure** | **14:44:54–14:53:38** | **18 pass / 4 fail**（`record-upload` 失败，`webview-offline-recovery`/`pwa-offline-cache`/`no-app-crash` 因前置失败未执行）；artifact `android-emulator-api26`（id `18059382845`） |
| android-emulator-acceptance (API 34) | success | 14:44:40–14:49:05 | |
| android-emulator-acceptance (API 36) | success | 14:44:41–14:50:26 | |
| browser-cookie-cross-platform (windows-latest / chromium) | success | 14:44:36–14:46:01 | |
| browser-cookie-cross-platform (macos-latest / webkit) | success | 14:49:38–14:50:44 | 排队约 5 分钟后获配 runner |
| ios-cookie-webview-acceptance (iOS Simulator / WKWebView) | **cancelled** | 14:44:35–14:59:36 | 排队 15 分钟未获 runner（0 步）被取消 |
| browser-cookie-cross-platform (macos-latest / chromium) | **cancelled** | 14:44:35–14:59:36 | 同上（0 步） |

证据目录 `../r45-evidence/run52318198890/`：`run.json`、`jobs.json`、`artifacts.json`、`api26-job.log`（838 行）、`api26-keylines.txt`、`api26-art.zip` 与解压件 `api26-art/`（`result.json`、`failure-logcat.txt`、`failure-focus.txt`、`failure-system-state.json`、`failure-mediastore.json`、`failure-mediastore.txt`、`failure-screen.png`、`05-record-permission-denied.png` 等）。

#### 9.3.1 API 26 失败要点（详细时间线与根因见 4.5）

- `result.json`：`ok:false`、`summary {"total":22,"pass":18,"fail":4,"notCovered":0}`、`gate {"ok":false,"failedRequired":["record-upload","webview-offline-recovery","pwa-offline-cache","no-app-crash"],"restoreOk":true}`；`device-settings-restored` 仍 PASS（finally `pm enable` 复核 `verified=true`）。
- `record-upload` 失败原文（`api26-job.log` 第 731 行）：`无法把应用稳定带到可交互前台（授权后录音前；关闭系统崩溃弹窗 0 次；唤醒/Home 重置尝试 5 次；SystemUI 再次恢复仍未检测到稳定新进程；SystemUI pid=8041；锁屏显示=true；电源：mWakefulness=Awake …；窗口策略：… mKeyguardOccluded=false …；Activity：… ResumedActivity: …MainActivity t9 … KeyguardController: mKeyguardShowing=true …；焦点：mCurrentFocus=null …）`。
- 竞态现场：`failure-logcat.txt` 中 `14:49:19.945 Start proc 8041:com.android.systemui for restart` → `14:49:19.996 Force stopping com.android.systemui … from pid 8040`（脚本权限循环内的 `am force-stop`，命中 fork 后 51ms 的新进程）→ 无 `Process … (pid 8041) has died`；此后 `pidof` 恒为 8041，`restoreSystemUiAfterPermissionStep` 两次返回 false（权限步骤 PASS 与 `record-upload` 诊断均如实记录），14:50:01–14:52:54 应用 5 次 `ANR in com.familyvault.app`，`record-upload` 于 14:53:31 FAIL。
- 判定：与 4.4（R45 第一轮）及 R44 attempt 8 同一僵尸进程竞态；第二轮修复未移除权限循环内的 force-stop，竞态产生点仍在。Run `52312484195` 的 API 26 通过属同一竞态下的通过侧时序，**同一代码树 1 次通过、1 次失败**，稳定性未达成（4.5、10.2）。

---

## 10. PR #2 是否具备进入最终验收条件（对应任务书第六项第 10 条）

### 10.1 判定口径

按任务书第七项「完整 CI 验收」与第八项严格限制，进入最终验收须同时满足：① 全量审计补完且结论如实（不把 C 档写成 A 档）；② Android API 26 在 HEAD 上取得真实通过证据且不得以延长超时/重试/跳过伪造；③ 本轮所有 CI 失败保留现场并定位到根因、不以重跑覆盖；④ 完整 CI 各项门禁在 HEAD 上全部有真实成功运行；⑤ 无未修复的 P0/P1，P2 项有明确处置或经批准的计划。

### 10.2 逐项核对（代码 HEAD `838d75c`；文档提交 `24f0e1a` 及本修订提交代码树相同）

| 条件 | 状态 | 依据 |
| --- | --- | --- |
| 8 个高风险脚本 + 54 个服务端测试审计补完 | **满足** | 第 2、3 节（A 档 70 / B 档 75 / C 档 84；剩余 C 档不表述为通过） |
| Android API 26 真实通过证据 | **满足（单次）** | 9.2.1：Run `52312484195`（HEAD `838d75c`）`android-emulator-acceptance (API 26)` success，22/22 pass、`ok:true`、`restoreOk:true`、无应用 ANR/FATAL；API 34/36 与 Cookie WebView API 26/34/36 各轮均 success |
| Android API 26 门禁稳定性 | **未满足（阻断）** | 4.5 / 9.3：同一代码树的 Run `52318198890`（HEAD `24f0e1a`，仅文档提交）API 26 再次失败于 `record-upload`（18 pass / 4 fail；`failedRequired` 含 `record-upload` 及 3 项前置失败传播）——权限步骤循环内 `am force-stop` 于 14:49:19.996 命中 51ms 前刚 fork 的 SystemUI pid 8041 形成无服务僵尸进程；同一代码树 1 次通过、1 次失败；P2-2 未闭环 |
| 本轮 CI 失败保留与根因定位 | **满足** | 9.1：Run `52307923176` attempt 1 完整保留（未 rerun）；9.2.3：Run `52312484195` attempt 2 仅重跑被取消的 2 个 job 且被取消 job 未重跑已通过项；9.3：Run `52318198890` 失败完整保留（未 rerun），现场日志/artifact 已归档并定位到同一竞态 |
| Release 签名门禁与验收桥隔离 | **满足** | Run `52312484195` 与 `52318198890` 的 `android-build-acceptance` 均 success；`FV_RELEASE_SIGNING_REQUIRED` 门禁生效 |
| 根目录/服务端/客户端/Node 24/26/Windows NTFS/Docker/cookie E2E+迁移演练/Service Worker+CSRF/Windows Chromium/macOS WebKit | **满足** | Run `52312484195` attempt 1 与 Run `52318198890` 中对应 job 全部 success（16 / 15 个 success job） |
| iOS WKWebView 模拟器在 HEAD 上的成功运行 | **未满足（外部阻塞）** | 9.2.2 / 9.2.3 / 9.3：Run `52312484195` attempt 1 与 attempt 2、Run `52318198890` 均排队 15 分钟被取消（0 步）；R44 在代码树等价的 `a162d6d` 上两次成功（`52271733135`、`52285223778`）；R45 三次提交仅改 `client/android/app/build.gradle`、`scripts/android-emulator-acceptance.mjs` 与两个 Android 测试文件，未触及 iOS 工程、Swift 桥、客户端与服务端代码 |
| macOS Chromium 在 HEAD 上的成功运行 | **未满足（外部阻塞）** | 同上三次均被取消（0 步）；macOS WebKit 在 Run `52312484195`（48s）与 Run `52318198890`（66s）均 success |
| 无未修复 P0/P1；P2/P3 有处置 | **不满足（P2 未闭环）** | P0/P1 无新增；P2-4 已修复并验证；**P2-2 未闭环（仍间歇性失败）**；P2-1（SQLite 单实例）按任务书本阶段只交付技术设计与测试方案（第 5 节），未实施；P2-3 为外部 runner 排队问题（未闭环）；P3-1…P3-13 登记在案 |

### 10.3 结论

- **发布门禁稳定性（Android API 26）未闭环**：两轮修复后取得过一次真实 22/22 通过（Run `52312484195`，9.2.1），但同一代码树在后续 Run `52318198890`（文档提交触发）再次于 `record-upload` 失败（4.5、9.3），两次的差异仅在于权限步骤循环内 `am force-stop com.android.systemui` 是否恰好命中 AMS 刚 fork 的进程。这证明当前修复只是把误判改为如实暴露失败（未伪造通过、未跳过断言、未延长等待），但**竞态产生点（权限循环内无条件 force-stop）仍在**，不能宣称稳定性已达成。R46 必须消除该竞态并以 SystemUI 服务绑定状态判定恢复，再取得连续真实通过证据（不得重跑至通过）。
- **全量审计补完已完成**：8 个脚本与 54 个测试文件的审查等级、范围、断言真实性结论见第 2–3 节；报告未把任何 C 档写成 A 档；首次与后续失败现场均完整保留。
- **PR #2 尚不具备进入最终验收条件（以及合并条件）**，存在两项阻断：
  1. **Android API 26 间歇性失败未闭环**（P2-2）：同一代码树 1 次通过、1 次失败（`record-upload`，僵尸 SystemUI 竞态）。
  2. **HEAD 上 iOS WKWebView 模拟器与 macOS Chromium 无成功执行证据**（P2-3，外部托管 macOS runner 排队 15 分钟被取消，连续三轮 0 步）：Run `52312484195` attempt 1/2 与 Run `52318198890` 均被取消；前序通过仅在 R44 等价代码树 `a162d6d` 上取得。本轮未以缩短等待、跳过 job、改用其他浏览器替代等方式伪造通过。
- **建议**：不合并 PR #2、不部署生产、不启用生产 Cookie-only；先由 ChatGPT 独立复核本报告、失败现场与结论修订；R46 优先：① 修复 API 26 权限循环 force-stop 竞态与恢复判据并取得连续真实通过；② 在 macOS runner 可用窗口补齐 iOS WKWebView 与 macOS Chromium 在 HEAD 上的成功运行；③ 实施 SQLite 单实例防护（第 5 节 T1–T12）；④ 处理 P3 观察项与剩余 84 个 C 档。

---

## 附录

### 附录 A 本地验证日志（`../r45-evidence/`）

| 日志 | 内容 | 结果 |
| --- | --- | --- |
| `local-root-test.log` / `local-root-test-r2.log` | 根目录 `npm test`（第一轮 `03c6137` / 第二轮 `838d75c`） | 22/22 通过，exit 0 |
| `local-server-test.log` / `local-server-test-r2.log` | `node --test server/tests/*.test.mjs`（第一轮 / 第二轮） | 381 tests，379 pass，2 skipped（Windows 本地 Linux 专属路径），0 fail，exit 0 |
| `local-client-test.log` / `local-client-test-r2.log` | `node --test client/tests/*.test.mjs` | 104/104 通过，exit 0 |
| 单文件复核 | `node --test server/tests/android-emulator-acceptance.test.mjs` | 22/22 通过（含本轮新增 6 个 SystemUI 恢复场景与静态断言） |
| 语法检查 | `node --check scripts/android-emulator-acceptance.mjs` | 通过 |

### 附录 B 证据文件清单

| 路径（相对 `../r45-evidence/`） | 内容 |
| --- | --- |
| `run52307923176/` | 第一轮 Run（HEAD `03c6137`，attempt 1，completed/failure）：`run.json`、`jobs.json`、`artifacts.json`、`api26-job.log`（第 743 行失败原文）、`ios-job.log`、`api26-art/`（`result.json`、`failure-logcat.txt`、`failure-system-state.json`、`failure-screen.png` 等）、`ios-art/`（`ios-webview-evidence.json`、`ios-bridge-build-evidence.json`、`phases/login.json`、`logs/simulator-login.log`） |
| `run52312484195/` | 第二轮 Run（HEAD `838d75c`）：`run.json`、`jobs.json`、`jobs-attempt2.json`、`artifacts.json`、`api26-job.log`（848 行）、`api26-art/`（`result.json` 22/22 pass、`logcat.txt` 12,684 行、10 张截图、`fv-chooser-e2e.png`）、`api26-art.zip`、`rerun-response.txt` |
| `run52318198890/` | 第三轮 Run（HEAD `24f0e1a`，仅文档提交，代码与 `838d75c` 相同；completed/failure）：`run.json`、`jobs.json`、`artifacts.json`、`api26-job.log`（838 行，第 731 行 `FAIL record-upload`）、`api26-keylines.txt`、`api26-art.zip` 与 `api26-art/`（`result.json` 18 pass / 4 fail、`failure-logcat.txt`、`failure-focus.txt`、`failure-system-state.json`、`failure-screen.png` 等） |
| `api26-attempt8/` | R44 Run `52285223778` attempt 8 失败现场解压件（与第一轮、第三轮失败同根证据） |
| `passing-api26/` | R44 两次 API 26 通过的 job 日志（`job-161631135327.log`、`job-161682245408.log`） |
| `server-tests-inventory.txt`、`server-tests-table.md`、`scan-tests.mjs`、`gen-tests-table.mjs` | 54 个服务端测试文件静态扫描清单与生成脚本（23,082 行、383 处 `test(`、5,177 处 `assert.`、空断言 0 处） |

### 附录 C 第四十六阶段（R46）建议

1. **Android API 26 竞态根因修复**（P2-2，最高优先）：消除权限步骤崩溃循环内对 SystemUI 的无条件 `am force-stop`（4.5 第 2620–2623 行；改为仅关闭崩溃弹窗让 AMS 自行重启，或仅在确认进程已稳定 attach 后才停止），`restoreSystemUiAfterPermissionStep` 改为检查 `dumpsys activity services` 中 `SystemUIService`/`KeyguardService` 已连接且稳定（而非仅 `pidof` + 稳定），并补充单测；随后在真实 API 26 上取得连续多次通过证据（不得重跑至通过、不得延长等待或跳过 `record-upload`）。
2. **SQLite 单实例防护实施**（P2-1）：按第 5 节方案实施数据目录独占锁（原子创建 + 持有者令牌 + 心跳/存活探测 + 写前校验）与 `docker-compose.yml` 单副本 `stop-first` 编排约束，并落地 T1–T12 全部故障测试（陈旧锁、锁被删除/替换、双进程同时启动、Windows/Linux 差异、容器重启与卷迁移、释放失败、锁与库状态不一致）；不得以更换数据库或引入 Redis 替代。
3. **macOS/iOS 证据闭环**（P2-3 / P3-12）：在托管 runner 可用窗口完成 HEAD 上 `ios-cookie-webview-acceptance` 与 `macos-latest / chromium` 的真实成功运行并留存 artifact；评估把 iOS 页面加载耗时（`firstMeaningfulPaint`/`loadEvent`）与排队时长纳入 job 诊断输出（本轮三次均排队 15 分钟被取消，macOS WebKit 三次获配成功）；不得以延长脚本超时或跳过阶段处理性能退化。
4. **P3 观察项排期**：P3-1/P3-2（`docker-acceptance` 动态汇总与清理状态保留）、P3-3（`docker-volume-migrate` 路径与 uid/gid 校验）、P3-4（iOS 子进程环境剔除 `CAPACITOR_SERVER_URL`、测试 CA、bundledLocalMode）、P3-7（构建临时副本）、P3-9（Gradle wrapper SHA-256）、P3-10（仓库镜像策略）、P3-11（Release 混淆与版本号策略）。
5. **剩余 84 个 C 档文件**：对其中安全敏感项（原生资源、e2e、部署/迁移脚本等）继续按 A/B 档口径补审，直至 C 档清零或逐项说明不可审计原因。
6. **跨平台未验证项 G1–G9**：优先补齐 G5（本地打包资源模式）、G2（iOS 16 运行时）与 G3（Android 实体设备）的可复现证据；在 G1–G9 取得证据前维持生产 `AUTH_TRANSPORT=bearer` 默认，不启用生产 `cookie`/`both`。
7. **门禁观测**：对「macOS runner 排队 15 分钟被取消」与「API 26 SystemUI 僵尸进程竞态」建立告警与失败归类（基础设施 vs 代码缺陷），避免外部排队被误读为代码失败或被忽略为通过；保持每次失败必留档、不以重跑覆盖。
