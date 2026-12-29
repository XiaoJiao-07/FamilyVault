# FamilyVault 第四十六阶段：Android API 26 竞态根治、SQLite 单实例互斥与全量审计收尾（R46）

- 分支：`fix/family-switch-data-leak`（PR #2）；`main` 未修改、未合并 PR #2、未部署生产。
- 代码提交链：`3919c93`（主体实现）→ `fda5095`（单实例锁 POSIX 权限位恰好 0600/0700）→ `065d630`（Docker 验收动态汇总字段修复）→ `6c42d96`（实例锁与卷迁移/旧卷种子冲突修复）→ `0dbeb0d`（陈旧锁等待循环抗定时器提前唤醒）→ `949b99c`（验收 Cookie 桥在 Capacitor 首个 loadUrl 之前注册）→ `c56527a`（测试/演练服务拆除先 `closeDatabase` 释放实例锁再删临时目录）→ `dbd5c6d`（staging 身份端点纯传输不可达有界重试）。
- **最终代码 HEAD**：`dbd5c6d4ab317f62d5532247367e12a3d9cee5b0`（`dbd5c6d`）。本报告最后的事实勘误以紧随其后的文档提交落盘，该文档提交相对 `dbd5c6d` 不修改任何代码、测试、脚本、配置或工作流（可用 `git diff --name-only dbd5c6d..<文档提交> -- . ':!docs/security'` 核对，输出为空）。
- 证据目录：`../r45-evidence/`（本机测试与演练日志、扫描结果、CI 失败/成功日志、Run 193/196/197/198/199/200 API 26 产物目录 `r46-run*-api26-art/`、Run 197/198/200 API 34 Cookie 与 iOS 证据）；CI 逐 Run 与逐 Job 结果见第 6 节。
- 合规：未操作真实用户数据和真实备份；未启用生产 Cookie-only；未更换 SQLite、未引入 Redis；未删除已有测试；未降低任何既有验收标准；未通过失败后重跑直到通过掩盖问题（所有失败 Run、取消与环境事件均保留并在第 6 节逐项登记原因）。

## 0. 结论摘要

| 任务 | 结论 | 关键证据 |
|---|---|---|
| 一、Android API 26 SystemUI 竞态 | **已根治**：彻底移除对 SystemUI 的全部 `force-stop` 与 `pm disable-user/enable` 路径；恢复判定改为 `dumpsys activity services` 的 `SystemUIService`/`KeyguardService` 实际绑定；API 26 真实验收 **7 次独立运行全部通过**（Run 193/195/196/197/198/199/200），每次 22/22（其中 6 次已下载 `result.json` 核实，Run 195 为 job 与验收步骤 `conclusion: success`） | 第 1、2 节；各 Run API 26 `result.json`（`gate.ok=true`，`optionalWhitelist=[]`，`restoreOk=true`）与 logcat 0 次 `Force stopping com.android.systemui` |
| 二、SQLite 单实例互斥 | **已实现并完成真实双进程故障注入**：`server/src/utils/singleInstanceLock.js`（1,049 行）接入数据库/应用/维护脚本/Docker；单元+真实多进程 26/26 通过（连续 3 次）；进程内锁、写前复核、释放失败非零退出、陈旧锁仅在死亡证明+宽限期后原子接管；测试/演练拆除亦统一先释放锁再删目录 | 第 3 节；`single-instance-lock.test.mjs`、`locktest-final-*.log`、全量服务端 426 tests / 424 pass / 0 fail（2 skipped） |
| 三、剩余 84 个 C 档审计 | **84/84 全部完成扫描与逐文件登记**（含 8 项真实 JSON 结构化分析、26 份文档结构/模式核对、原生二进制哈希与尺寸），未验证内容逐项标明；不把“测试通过”等同为审计完成 | 第 4 节（84 行表） |
| 四、P3 观察项 | **P3-1～P3-7 全部处理**（实现 + 针对性测试，Docker/iOS/Android 真实运行以 CI 为准）；7 项 `plist` High **维持 accepted**，逐项记录真实版本与上游状态 | 第 5 节 |
| 五、完整跨平台 CI | **最终代码 HEAD（`dbd5c6d`）Run 200（`52458830760`）`completed / success`：18 success + 1 skipped + 0 failure + 0 cancelled**；Run 193–199 暴露的 7 项真实代码/拆除契约缺陷均按根因修复（POSIX 权限位、Docker 动态汇总、实例锁卷迁移冲突、陈旧锁等待定时器提前唤醒、API 34 Cookie 桥首文档注册竞态、测试拆除未释放锁即删目录、staging 身份端点单次无重试传输抖动），另如实记录 iOS/macOS 托管容量取消与 Run 199 iOS 单次未复现登录挂起（OBS-46-5） | 第 6 节 |
| 依赖安全 | `npm audit` 全范围与 `--omit=dev` 均 `total=0`；门禁 `ok=true, errors=0, warnings=0`；server 生产闭包 107 包 0 安装脚本；26 条处置=19 fixed + 7 accepted（`plist` 工具链） | 第 7 节；`r46-deps-gate.log` |
| 是否具备进入正式发布最终验收条件 | **见第 8 节（以最新 HEAD 的完整 CI 结果为准）** | 第 6、8 节 |

## 1. 任务一：Android API 26 SystemUI 竞态根因与修复（报告①）

### 1.1 根因（修复前，R44/R45 真实失败证据归纳）

| 失败运行 | 关键现场 | 结论 |
|---|---|---|
| R44 Run `52285223778` attempt 8 | 权限步骤停用/强停 SystemUI 后 `mCurrentFocus=null`、`mKeyguardShowing=true`、`wm dismiss-keyguard` 被 `Permission Denial` 拒绝 | 设备环境限制 + 脚本解锁策略缺陷 |
| R45 Run `52307923176`（`03c6137`） | 权限循环内每关闭一次崩溃弹窗即 `am force-stop com.android.systemui`；`13:51:32.714 Start proc 6994 … for restart` → `.768 Force stopping … from pid 6993` → 6994 成为无服务僵尸进程；`pidof` 立即返回 6994 被误判“恢复成功”；随后 5 轮 `prepareAppInteraction` 全部 `mCurrentFocus=null`、`mKeyguardShowing=true`，应用被 ANR 杀死 | **直接根因**：无条件强停命中 AMS 刚 fork、尚未 attach 的新进程 |
| R45 Run `52312484195`（`838d75c`） | API 26 通过（9.2.1） | 通过属“force-stop 干净杀死、进程完全消失”的时序分支 |
| R45 Run `52318198890`（`24f0e1a`，代码同 `838d75c`） | `14:49:19.945 Start proc 8041 … for restart` → `.996 Force stopping … from pid 8040`；8041 存活但 SystemUIService/KeyguardService 被剥离；`pidof` 恒为 8041，恢复辅助的强停对已标记 stopped 的进程为空操作，5 轮全部失败 | **同一竞态未闭环**：权限循环内 `force-stop` 仍在；恢复判据仍只看 `pidof` |

**根因链**（修复前）：`waitForPermissionDialog` 崩溃弹窗循环 → 无条件 `am force-stop com.android.systemui` → 命中 AMS 刚启动、尚未 attach/绑定服务的新进程 → 进程存活但服务记录被移除 → 系统不再自动重启它 → `restoreSystemUiAfterPermissionStep` 仅用 `pidof` 判断“有进程即恢复” → `prepareAppInteraction` 无法获得窗口焦点 → 录音/上传/离线检查连锁失败。同时旧路径在权限步骤 `pm disable-user`/`pm enable` SystemUI，在 API 26 镜像上反而触发 `StatusBar.onKeyguardOccludedChanged` NPE 崩溃循环。

### 1.2 修复设计（`scripts/android-emulator-acceptance.mjs`，4,664 行）

| 项目 | 修复前（R45 及更早） | 修复后（R46） |
|---|---|---|
| SystemUI 强停 | 权限循环内每次崩溃弹窗后、`prepareAppInteraction` 轮询内、恢复辅助函数均可能 `am force-stop com.android.systemui` | **全脚本对 SystemUI 零 `force-stop`**（仅保留应用自身的 `am force-stop ${PKG}` 用于状态恢复用例）；不调用 `pm disable-user`/`pm enable com.android.systemui` |
| 崩溃弹窗 | 关闭弹窗后强停 SystemUI“清理” | `dismissSystemUiCrashDialogOnce` 只点击 `Close app`（不点 `Wait`、不杀进程），由系统结束已崩溃进程并由 AMS 自行重启；`waitForPermissionDialog` 每轮单次关闭后重新抓取权限弹窗；恢复等待期间遇到崩溃弹窗同样只点 `Close app` 并继续等绑定 |
| 恢复判定 | `pidof` 非空或“等新 pid 稳定”即视为恢复 | `probeSystemUiState`：一次 adb shell 同时取 `pidof` 与 `dumpsys activity services com.android.systemui`；`parseSystemUiServiceDump` 解析 `SystemUIService`/`KeyguardService` 两条 `ServiceRecord` 的 `app=ProcessRecord{hash pid}`、`restarting`、`requested`、`received`、`hasBound`；`classifySystemUiProbe` 归类 |
| 状态机 | 二元（running/not running） | 9 类：`bound`（唯一成功态：两个服务均挂到当前 pid 且 `KeyguardService` 已连接——`received=true` 或 `hasBound=true`）、`service-unbound`（至少一个服务在当前 pid 但 Keyguard 未完成绑定）、`starting`（服务记录存在但未挂到当前 pid，或 pidof 返回多个进程）、`restarting`（无进程但服务记录仍在等待 AMS 重启）、`process-only`（pid 存活但两条服务记录均不存在——R45 僵尸态）、`unverified`（dumpsys 不可读，fail-closed）、`dead`（无进程无服务）等；`classifySystemUiRecoveryFailure` 再归类为 `crash-loop`（多个不同 `pid|ProcessRecord` 代际，或出现 `bound` 后又换 pid）、`pid-reuse`（同 pid 不同 ProcessRecord 哈希）、`process-without-services`、`service-unbound`、`restarting`、`unverified`、`no-process`、`timeout` 八类明确失败原因并输出诊断 |
| 稳定确认 | sleep 后一次读取 | `restoreSystemUiAfterPermissionStep` 必须跨 settle 窗口复核同一 `pid + ProcessRecord 哈希` 连续保持 `bound` 才算成功；超时/崩溃循环/僵尸/未绑定/不可读均返回 `{ ok:false, reason, message }` |
| 重试 | 恢复辅助函数内部可能反复强停 | `resolveSystemUiRecovery` **最多 2 次有限独立恢复窗口**（不无限重试、不延长既有单轮超时），每次失败保留完整 `attempts` 摘要；仍失败则该项判失败 |
| 失败处理 | `restoreSystemUiAfterPermissionStep` 返回 false 时部分路径继续执行，由后续焦点失败间接暴露 | 权限步骤验证后要求 SystemUI 稳定 `bound`；`prepareAppInteraction(..., { verifySystemUi: true })` 中 SystemUI 恢复失败 → 明确失败（`SystemUI 恢复失败`），服务绑定成功但窗口焦点未恢复 → 明确失败（不把“服务已绑定”当作“可交互”）；仍以 `mCurrentFocus` 为前台唯一判定 |
| 范围与检查 | 22 项必需检查，`OPTIONAL_CHECK_IDS=[]` | **保持不变**：仍为 22 项必需检查、`OPTIONAL_CHECK_IDS=[]`、未执行必需项记 fail、`requiredNotCovered` 必失败；未新增/删除任何检查项 |

**与任务书对应**：
1. “消除权限循环中对 SystemUI 新启动进程的无条件 force-stop”：已彻底移除全部 SystemUI force-stop/disable 调用（源码中 `force-stop` 仅剩应用包 `PKG` 一处）。
2. “重新设计 API 26 权限弹窗与 SystemUI 崩溃对话框处理状态机”：`waitForPermissionDialog` + 崩溃弹窗单次关闭 + 服务绑定状态机 + 有限次恢复。
3. “不允许仅凭 pidof 判断已恢复”：`classified state === 'bound'` 才成功，且须跨 settle 窗口同一 pid+ProcessRecord。
4. “必须核实 SystemUIService、KeyguardService 实际运行/绑定状态”：`parseSystemUiServiceDump` 解析两条 ServiceRecord 的 `appPid/processRecordHash/requested/received/hasBound/restarting`。
5. “对进程重启、PID 复用、服务未绑定、崩溃循环建立不同状态”：见上表 8 类失败原因。
6. “恢复失败必须明确失败”：`resolveSystemUiRecovery` 返回 `{ok:false, reason, message}`，权限步骤/`prepareAppInteraction` 均判失败。
7. “不得关闭必需检查、无限重试或延长超时”：22 项与 `OPTIONAL_CHECK_IDS=[]` 不变；`resolveSystemUiRecovery` 为最多 2 次独立窗口；单轮 `startApp(20000)` 与 `prepareAppInteraction` 5 轮上限均未延长。

### 1.3 竞态回归测试（`server/tests/android-emulator-acceptance.test.mjs`，共 30 tests）

| 测试 | 覆盖任务书要求 | 关键断言 |
|---|---|---|
| `SystemUI 服务探针解析与状态归类（R46）`（行 505） | pid 存在但服务不存在；绑定状态解析 | `parseSystemUiServiceDump` 对 `app=ProcessRecord{hash pid}` 两种 Android 打印格式、`requested/received/hasBound/restarting` 缺省返回 null；`pidof` 有 pid 但无服务记录 → `process-only`（非成功）；缺 Keyguard 绑定 → `service-unbound`；dumpsys 不可读 → `unverified` |
| `SystemUI 恢复竞态回归（R46）：旧进程死亡→新 PID 未绑定→进入检查→绑定成功→再次崩溃→最终稳定绑定；全程不杀新进程`（行 604） | **任务书指定竞态序列**：旧进程死亡 → AMS 创建新 PID → 新进程尚未完成服务绑定 → 恢复脚本进入检查 → 系统服务绑定成功 → SystemUI 再次崩溃；并证明脚本**不会再次杀掉正在恢复的新进程** | 探针按脚本依次返回该序列（旧 pid 无服务、新 pid `starting`/`service-unbound`、`bound`、再次崩溃后换成新一代 pid、最终新 pid `bound`）；收集脚本发出的全部 adb 命令，断言**不存在任何** `force-stop com.android.systemui`；恢复最终成功且 pid 为最终稳定进程 |
| `SystemUI 恢复失败归类（R46）`（行 633） | PID 存在但服务不存在；服务已绑定但窗口焦点未恢复；崩溃循环/PID 复用/不可读/无进程 | 各场景分别返回 `process-without-services`、`pid-reuse`、`crash-loop`、`service-unbound`、`unverified`、`no-process`/`restarting`；单代 service-unbound 不伪报成功；`describeSystemUiRecoveryFailure` 含具体诊断 |
| `SystemUI 恢复确认 resolveSystemUiRecovery（R46）`（行 714） | 有限次独立尝试、失败摘要完整、不做无限重试 | 使用 **mock timers** 虚拟时钟确定性推进（不依赖真实 wall clock）；首次窗口失败后第二次窗口成功 → `ok:true` 且 `attempts.length === 2`；两窗口均失败 → `ok:false`，`reason`/`message`/`attempts` 保留 |
| `prepareAppInteraction（R46）：SystemUI 服务绑定成功但窗口焦点未恢复必须明确失败；SystemUI 恢复失败直接失败`（行 754） | “服务已绑定但窗口焦点仍未恢复” | SystemUI `bound` 但 `mCurrentFocus` 非本应用 → 明确失败（不因服务绑定成功放行）；SystemUI 恢复失败 → 直接失败 |
| `API 26 崩溃弹窗处理（R46）`（行 561） | 崩溃弹窗只点 `Close app`（不点 `Wait`）、绝不 force-stop | 命令记录无 force-stop；`Close app` 点击后继续抓取权限弹窗 |
| `SystemUI 恢复期间遇到崩溃弹窗（R46）`（行 690） | 恢复等待期间遇到崩溃弹窗 | 只点 `Close app` 并继续等服务绑定成功；无 force-stop |
| `验收构建覆盖日志（R46/P3-7）`（行 1172） | P3-7 | 见第 5 节 |

本地验证：`node --test server/tests/android-emulator-acceptance.test.mjs` 与 `staging-process-safety`、`docker-volume-migration-safety` 合并运行 43 tests / 42 pass / 1 skipped（Windows 平台条件跳过 POSIX 用例）/ 0 fail（`r46-p3-tests.log`）；最终全量服务端测试结果见第 6 节。

## 2. SystemUI 服务绑定验证证据（报告②）

### 2.1 探针命令与判据（源码级）

- 命令：`pidof com.android.systemui; echo __FV_SYSTEMUI_SERVICES__; dumpsys activity services com.android.systemui`（`SYSTEM_UI_PROBE_CMD`，行 1654）。
- 解析（`parseSystemUiServiceDump`，行 1662）：按 `* ServiceRecord{` 分块，匹配 `com.android.systemui/…` 的 `SystemUIService` 与 `KeyguardService`，提取 `app=ProcessRecord{<hash> <pid>:com.android.systemui/…}`（兼容 `pid=<pid>` 旧格式）得到 `processRecordHash` 与 `appPid`，提取 `restarting/requested/received/hasBound`（缺失为 `null`，不默认 true）。
- 判定（`classifySystemUiProbe`，行 1707）：`bound` 需同时满足 `SystemUIService` 与 `KeyguardService` 的 `appPid === 当前 pid`、`restarting !== true`、且 Keyguard `received === true || hasBound === true`。仅 `bound` 计成功；`process-only`（pid 在但两服务记录缺失）明确判失败。

### 2.2 单元测试证据（确定性，非仅日志）

- 行 505 测试：覆盖 `SystemUIService`/`KeyguardService` 两种 `ProcessRecord` 打印格式、`received/hasBound/requested/restarting` 读取、`bound` 判定、`process-only`/`service-unbound`/`starting`/`restarting`/`unverified`/`dead` 分类、dumpsys 不可读 fail-closed。
- 行 604 竞态回归：在“旧进程死亡 → 新 pid 未绑定 → 恢复脚本检查 → 绑定成功 → 再次崩溃 → 最终稳定”的完整序列下，脚本发出的每条命令均被记录，断言**零 SystemUI force-stop**，且等待成功后锁定最终 pid。
- 行 633/714/754：失败分类、虚拟时钟下 2 次有限尝试（`attempts.length===2`）、`bound` 但焦点未恢复仍失败。
- 静态回归（既有测试保留）：`OPTIONAL_CHECK_IDS=[]`、不存在 `device.shell('wm dismiss-keyguard')`、`prepareAppInteraction` 不存在 `systemUiDisabled && pidof…force-stop` 分支等。

### 2.3 真实 API 26 运行证据（Run 52448765526 `android-emulator-acceptance (API 26)`，job `162249425891`；commit `3919c93`）

产物：GitHub artifact `android-emulator-api26`（id `18114088161`），已下载到 `../r45-evidence/r46-run193-api26-art/`（`result.json`、`logcat.txt` 1,577,193 字节、11 张截图）。

- `result.json`：`ok:true`、`apiLevel:"26"`、`device.androidRelease:"8.0.0"`、WebView `69.0.3497.100`、`summary {total:22, pass:22, fail:0, notCovered:0}`、`gate {ok:true, requiredCount:22, optionalWhitelist:[], missingRequired:[], failedRequired:[], requiredNotCovered:[], restoreOk:true}`、`deviceSettings.snapshot.systemUiDisabled:false`（未停用 SystemUI）。
- 关键步骤实测（`result.json.checks`）：
  - `record-permission-request`：`系统权限弹窗出现（["Allow 家史馆 to record audio?","DENY","ALLOW"]）→ 点击拒绝（拒绝点击 2 次/尝试 2 轮；崩溃弹窗关闭 19 次/事件 19，重试点击录音 0 次）→ 提示 ["麦克风权限被拒绝…"]，应用未崩溃（SystemUI 已确认恢复：SystemUIService 与 KeyguardService 已稳定绑定到 pid=8465（崩溃弹窗关闭 0 次，尝试 1 次））`——直接证明：API 26 镜像的 SystemUI 崩溃循环期间脚本只关闭弹窗、未杀 SystemUI，最终两个服务实际绑定到同一 pid 并被判定恢复。
  - `record-upload`：授权后录音、上传、音频下载与完整性校验 PASS（此前 R45 两次失败均卡在此项的“授权后录音前无法带到可交互前台”）。
  - 其余 20 项（安装/启动/CSP/注册/数据读写/媒体上传下载/文件选择器/家庭切换/退出登录/返回键/状态恢复/离线恢复/PWA 离线/无崩溃/设置恢复）全部 PASS。
- `logcat.txt` 核对：`Force stopping com.android.systemui` 出现 **0 次**（修复前同类失败日志均出现多次且紧跟 `Force stopping service ServiceRecord{… SystemUIService/KeyguardService}`）；`has died` 21 次对应崩溃弹窗与系统自身的 SystemUI 崩溃/重启，脚本未再制造无服务僵尸进程。

### 2.4 全部 7 次独立 API 26 真实运行汇总

除 §2.3 已详述的 Run 193 外，后续每次代码修复提交后 API 26 均完整重跑并独立通过，从未对失败的 API 26 做重跑掩盖（事实上 7 次 API 26 主验收无一失败）：

| Run | commit | job | 时间（UTC） | 证据核对 | 结果 |
|---|---|---|---|---|---|
| `52448765526`（Run 193） | `3919c93` | `162249425891` | 04:27:08–04:33:17 | `r46-run193-api26-art/`（artifact `18114088161`） | 22/22，`gate.ok=true`，`optionalWhitelist=[]`，SystemUI 稳定绑定 `pid=8465`，logcat SystemUI force-stop 0 次 |
| `52449664415`（Run 195） | `6c42d96` | `162252391421` | 04:34:05 起（验收步骤 04:35:18–04:40:22） | job 与“Android 模拟器真实安装与功能验收（API 26）”步骤 `conclusion: success`（产物未单独下载） | 通过 |
| `52450053701`（Run 196） | `0dbeb0d` | `162253682779` | 04:39:20–04:45:02 | `r46-run196-api26-art/`（artifact `18116000951`） | 22/22，`gate.ok=true`，`optionalWhitelist=[]`，`restoreOk=true`，SystemUI `pid=8479`，logcat SystemUI force-stop 0 次、has died 21 次 |
| `52451764695`（Run 197） | `949b99c` | `162259356058` | 04:50:53–04:55:51 | `r46-run197-api26-art/`（artifact `18115906617`） | 22/22，`gate.ok=true`，`optionalWhitelist=[]`，`restoreOk=true`，SystemUI `pid=8453` |
| `52454441555`（Run 198） | `c56527a` | `162268100633` | 05:11:20–05:17:25 | `r46-run198-api26-art/`（artifact `18116148565`） | 22/22，`gate.ok=true`，`optionalWhitelist=[]`，`restoreOk=true`，SystemUI `pid=8452`，logcat SystemUI force-stop 0 次，`record-upload` bytes=8973 |
| `52457579525`（Run 199） | `7936fc0`（文档提交，Android 代码同 `c56527a`） | `162278420590` | 05:35:25–05:41:39 | `r46-run199-api26-art/`（artifact `18117568225`） | 22/22，`gate.ok=true`，`optionalWhitelist=[]`，`restoreOk=true`，SystemUI `pid=8500` |
| `52458830760`（Run 200，最终代码 HEAD） | `dbd5c6d` | 见 `r46-run200-jobs.tsv` | 05:45:02–05:50:36 | `r46-run200-api26-art/`（`result.json` 已核对） | 22/22，`gate.ok=true`，`optionalWhitelist=[]`，`restoreOk=true`，SystemUI 稳定绑定 `pid=8529`，logcat SystemUI force-stop 0 次 |

说明：7 次运行均为独立触发、独立模拟器实例的完整真实验收，22 项必需检查全部保留，`OPTIONAL_CHECK_IDS=[]`（`optionalWhitelist=[]`）。

## 3. 任务二：SQLite 单实例互斥防护（报告④⑤）

### 3.1 方案选择（承接 R45 第 5 节设计，并在实施中收紧）

| 方案 | 能否阻止并发启动（TOCTOU） | 崩溃/强杀恢复 | 篡改检测 | 依赖 | 结论 |
|---|---|---|---|---|---|
| A. `data/.lock` 仅写 PID 文件，启动时检查 | 否（检查与写入非原子） | 仅靠 pid 存在性，PID 复用会误判 | 无 | 无 | 仅作诊断元数据 |
| B. 数据目录独占锁（POSIX `flock`/原生模块） | 能 | 内核自动释放，但 Node 无内置实现，需原生模块或 `flock` 子进程 | 持有 fd 可检测 | 需原生依赖/外部命令 | 排除（跨平台封装与二进制依赖成本高，与“不引入新依赖”冲突） |
| C. 启动时健康端点/端口探测 | 否 | 依赖对方实现 | 无 | 无 | 排除 |
| D. 纯 Node 原子 `mkdir` 锁目录 + `owner.json` + 心跳 + 存活证明 + 原子接管 + 写前复核 | **能**（`mkdir` 原子，失败者退出） | 需死亡证明（同内核 Linux `/proc/<pid>/stat` starttime+boot_id；非 Linux 仅 ESRCH）+ 心跳超过宽限期 + 原子 tombstone 接管 | 有（锁目录类型/权限/属主 nonce/数据目录一致性） | 仅 Node 标准库 | **采用** |

与 R45 设计稿相比，本轮实施有三处**收紧**（均源于任务书“不能仅凭 PID 不存在自动删锁”“锁释放失败明确报告”“数据库未正常关闭前不能释放锁”）：

1. **不自动删锁**：只有同时满足“旧属主已证明死亡”（Linux：`/proc/<pid>/stat` 不存在/僵尸态/启动时刻或 boot_id 不匹配 → 视为死亡；非 Linux：`kill(pid,0)` 明确 `ESRCH`）**且**“心跳超过宽限期（默认 3000ms = 3×1000ms）”才进入接管；`/proc` 不可读、跨主机、心跳新鲜一律拒绝接管。
2. **原子接管**：陈旧锁目录先 `rename` 为唯一 tombstone（`<lockDir>.stale-<nonce>`），回读校验 tombstone 中 `owner.json` 的 nonce 与观察值一致后才删除并重建；rename 失败/内容不一致（并发接管）返回 `INSTANCE_LOCK_TAKEOVER_CONFLICT` / `INSTANCE_LOCK_STALE_TAKEOVER_FAILED`。
3. **释放语义**：`releaseInstanceLock` 仅在数据库已正常落盘并 `db.close()` 之后调用；`rmSync` 失败返回结构化 `{ ok:false, code:'INSTANCE_LOCK_RELEASE_FAILED' }`，记录 `lock_release_failed`，不置 `released=true`（可重试），调用方以非零退出码退出；重复释放返回 `INSTANCE_LOCK_ALREADY_RELEASED`，不伪报“新释放成功”。

### 3.2 架构与实现要点

- **实现文件**：`server/src/utils/singleInstanceLock.js`（1,019 行，纯 Node 标准库）；接线：`server/src/models/database.js`（`getDatabase()` 打开数据库前获取锁、每次写盘前复核、正常关闭后释放、失败路径释放）、`server/src/app.js`（优雅关闭顺序、健康检查 `/api/health` 返回锁状态、锁丢失只读降级原因 `instance-lock-lost`）、`server/src/utils/runtimeDataGate.js`（预检：拒绝不支持的共享文件系统/被篡改锁路径，拒绝关闭开关 `FAMILYVAULT_DISABLE_INSTANCE_LOCK=1`）、`server/src/scripts/backfill-media-hashes.js`（维护脚本同受锁约束）、`Dockerfile` / `docker-compose.yml`（注释与 `stop_grace_period: 10s` 确保 SIGTERM 后有足够时间落盘→`db.close`→释放锁）。
- **锁布局**：`<dataDir>/.familyvault-instance.lock/`（`0700`，POSIX 校验权限必须为 0700 且为真实目录/非符号链接）+ `owner.json`（`0600`，写入使用临时文件 + fsync + rename + 目录 fsync，回读校验）。
- **`owner.json` 字段**：`kind`、`schema`、`pid`、`hostname`、`platform`、`bootId`（Linux `/proc/sys/kernel/random/boot_id`）、`processStart`（Linux `/proc/<pid>/stat` 第 22 字段 starttime）、`nonce`（随机令牌）、`dataDir`、`appVersion`、`acquiredAt`、`heartbeatAt`、`filesystem`（探测类型/挂载点/是否支持）。
- **获取流程（`acquireInstanceLock`）**：`mkdir(lockDir, 0700)` 原子创建 → 写 `owner.json` 并回读校验 → 启动心跳定时器（默认 1000ms，`timer.unref()`）→ 返回句柄（含 dev/ino 等身份信息）。`EEXIST` 时进入 `inspectExistingLock`：
  - 锁路径为普通文件/符号链接/权限不安全/`owner.json` 缺失/损坏/字段不全 → 按错误码拒绝启动（`INSTANCE_LOCK_PATH_INVALID` / `INSTANCE_LOCK_OWNER_MISSING` / `INSTANCE_LOCK_OWNER_CORRUPT` / `INSTANCE_LOCK_INSECURE_PERMISSIONS`）；仅对“`mkdir` 成功后、`owner.json` 落盘前”的极短窗口做 40ms 轮询、最多 1500ms 的 `OWNER_INITIALIZING` 复核（避免把竞争者刚创建的锁误判为损坏），超时仍缺失则 `INSTANCE_LOCK_OWNER_MISSING`（消息含“持续 Xms 缺少属主文件”）。
  - `owner.hostname !== os.hostname()` → 拒绝（`INSTANCE_LOCK_HELD_OTHER_HOST`），不接管（共享卷/跨容器场景需人工确认）。
  - 非 Linux 平台无法证明进程身份/启动时刻 → 保守处理：存活即 `INSTANCE_LOCK_HELD`，仅明确 `ESRCH` 且心跳超宽限才允许接管；同主机 lockdir 归属校验失败 → `INSTANCE_LOCK_HELD_UNVERIFIED`（fail-closed）。
  - 同一主机但 `owner.dataDir` 与当前数据库物理目录不一致（复制/恢复残留锁）→ 仅隔离清理该外来锁后重新获取；若指向**同一物理目录**但路径别名不同 → 拒绝（`INSTANCE_LOCK_FOREIGN_DATA_DIR`），防止同一目录通过不同路径双开。
  - 共享文件系统（NFS/SMB/CIFS/FUSE 等，按 `/proc/mounts` 最长前缀匹配，`unescapeMountField` 仅解码 `\040\011\012\134`）→ 预检即拒绝（`INSTANCE_LOCK_UNSUPPORTED_FILESYSTEM`）；平台无法确认时为 `unverified` 并在记录中标记（`filesystem.verified=false`）。
- **写前复核**：`verifyInstanceLockHeld(handle)` 复核锁目录仍存在、为真实目录、`owner.json` 仍为本进程 nonce 且 pid/启动时刻一致、dev/ino 未变；每次持久化写盘前调用；失败抛 `INSTANCE_LOCK_MISSING` / `INSTANCE_LOCK_NOT_OWNED` / `INSTANCE_LOCK_VERIFY_FAILED`，进入只读降级（`/api/health` 503，原因 `instance-lock-lost`）。
- **释放流程**：停止心跳 → 二次校验锁归属（若已被替换/删除，拒绝删除他人锁，返回 `LOCK_NOT_OWNED`/`LOCK_MISSING`）→ 删除 `owner.json` 与锁目录（先删目录内文件；目录 fsync）→ 失败返回结构化错误并记录。
- **数据库生命周期**：`getDatabase()` 先 `acquireInstanceLock` 再打开 SQLite 文件；初始化/打开失败路径调用 `releaseDatabaseLockAfterFailedOpen`（释放失败记录但不掩盖原错误）；`closeDatabase` 在 `db.close()` 成功后释放锁；数据库未正常关闭（例如异常退出/SIGKILL）不会释放锁，由下次启动按陈旧锁规则安全接管。

### 3.3 威胁模型

| 威胁 | 防护 | 残余风险 / 边界 |
|---|---|---|
| 两个进程同时启动（TOCTOU） | `mkdir` 原子性；失败者在打开数据库文件前退出 | 无（同机本地文件系统） |
| 运行中第二实例启动 | 读到存活属主（同机 starttime 一致 / 非 Linux 存活）→ `INSTANCE_LOCK_HELD` 拒绝启动 | 无 |
| 第一实例被 SIGKILL/断电 | 不自动释放；下次启动需“已证明死亡 + 心跳超宽限”才原子接管并记录 `previousOwner`/`staleReason` | 宽限期内（默认 3s）重启会等待/拒绝，属预期 fail-closed；需等待超过宽限或人工确认 |
| PID 复用（新进程复用了旧 PID） | Linux 比较 `/proc/<pid>/stat` starttime + boot_id；不匹配视为旧属主死亡（但不会误杀新进程；仍要求心跳超宽限）；同 PID 但启动时刻不同 → 记录 `pidReuseDetected`；非 Linux 显式同进程判断 + 保守策略 | 非 Linux 平台无法读启动时刻，极端 PID 复用 + 同主机 + 心跳超宽限时存在误接管窗口（CI Windows 路径由 T5 等测试覆盖基本语义，但无法达到 Linux 同等的死亡证明强度） |
| 恶意/误操作删除或替换锁目录/`owner.json` | 写前复核 + 心跳巡检；失效后拒绝写盘并进入只读降级 503 | 巡检间隔内的一次写请求由写前复核拦截；若攻击者能在数据目录任意写，则已超出本锁威胁边界（需宿主/卷权限保护） |
| 锁路径为符号链接/目录被替换 | `lstat` 校验真实目录、非符号链接、POSIX 0700；`owner` 回读校验 | 无（本地文件系统） |
| 共享卷（NFS/SMB/CIFS/FUSE） | 挂载表探测拒绝启动；未知平台/不可读挂载表标记 `unverified` | 挂载表不可读且平台非 Linux 时无法确认共享类型，依赖部署方保证本地卷（记录 `verified:false` 并在日志显式输出） |
| 跨主机/跨容器共享同一数据卷 | hostname 不同一律 `INSTANCE_LOCK_HELD_OTHER_HOST` 拒绝，不自动接管 | 容器重建（同卷、新 hostname）需人工确认或短暂停机窗口由运维处理；**明确不支持多实例**，本锁是门禁不是协调器 |
| 同容器重建（Docker 重启，hostname 变化） | 拒绝启动并给出 `previousOwner` 诊断；不自动删除他人锁 | 运维需按 RUNBOOK 第 34 节确认旧进程已终止后清理锁目录（或在同一容器内重启，hostname 相同则走死亡证明+宽限接管） |
| `owner.json` 写入一半/损坏 | 临时文件 + fsync + rename 原子落盘；读取时 JSON/字段校验失败即 `INSTANCE_LOCK_OWNER_CORRUPT` 拒绝 | 无 |
| 锁释放失败 | 返回结构化失败、记录日志、进程非零退出；不置 `released` | 下次启动按陈旧锁规则接管（需死亡证明 + 宽限） |
| 数据库未关闭就释放锁 | 仅在 `db.close()` 成功后调用 `releaseInstanceLock`；失败路径反之释放但记录 | 无 |
| 多实例水平扩展 | **明确不支持**：锁只保证单写者，不提供多实例协调；RUNBOOK §14/§26.3/§34 保留单实例约束 | 运维误配多副本时第二个实例会拒绝启动，不会静默双写 |
| 维护脚本（`backfill-media-hashes`）绕过 | 脚本同样获取数据目录锁 | 无 |

**明确不做**：不更换 SQLite/sql.js、不引入 Redis/外部锁服务、不支持多写者/多副本、不改变备份/恢复/会话协议；锁目录随数据卷隔离，不进入 `.bak`/媒体归档清单。

### 3.4 双进程故障注入与测试结果（报告⑤）

实现测试：`server/tests/single-instance-lock.test.mjs`（1,265 行，26 tests）；接线测试：`server/tests/deployment-single-instance-r35.test.mjs`（新增第 5 项），连同 `persistence-health-r35`、`persistence-failure` 共 18/18 通过。连续 3 次运行均 **26/26 pass / 0 fail**（`../r45-evidence/locktest-final-1.log`、`locktest-final-2.log`、`locktest-final-3.log`；早期 25 tests 版本见 `locktest-1/2/3.log` 25/25 与 `locktest-4.log` 26/26）；全量服务端套件最终为 **425 tests / 423 pass / 2 skipped / 0 fail**（2 项为 Windows 平台条件跳过：POSIX `O_NOFOLLOW` 符号链接迁移测试与 Linux entrypoint 校验；`../r45-evidence/server-tests-all-r46-final4.log`；早期 `final2` 日志为新增权限位测试与拆除测试前的 423/421）。另在 `c56527a` 补齐测试/验收拆除路径的锁释放纪律：`e2e/tls-test-server.mjs`、`scripts/android-emulator-acceptance.mjs`（Cookie 与主验收 `finally`）、`scripts/migration-rollback-drill-r41.mjs` 原先只关闭 HTTP server 即删除临时数据目录而未调用 `closeDatabase()`（Run 196 iOS 日志因此在拆除后出现一次 `heartbeat_failed` ENOENT），现统一先调用 `closeDatabaseAndReleaseLock()` 释放锁再删目录，释放失败保留锁目录并令门禁失败（`test-server-lock-teardown-r46.test.mjs` 验证）。

| 测试 | 场景 | 结果 | 断言要点 |
|---|---|---|---|
| 单元 1–5 | `/proc/<pid>/stat` 解析（含空格/括号 comm）、`evaluateOwnerLiveness`（一致→存活；starttime 不同→PID 复用；僵尸/boot 变化/ESRCH→死亡；不可核实→fail-closed）、非 Linux 仅 ESRCH 判死、`defaultProbeProcessIdentity`、挂载表解析与共享 FS 拒绝、`validateOwnerRecord` | pass | 解析/判定均为纯函数真实输入 |
| 单元 6 | 获取→心跳递增→正常释放→重复释放不伪报新释放 | pass | `owner.json` 字段完整、目录移除、`LOCK_ALREADY_RELEASED` |
| 单元 7 | 同进程重复获取同一锁路径 | pass | 第二次拒绝且不覆盖 `owner.json` |
| 单元 8 | `verifyInstanceLockHeld`：锁删除/owner 替换/路径被替换为文件 | pass | `LOCK_MISSING` / `LOCK_NOT_OWNED` |
| 单元 9 | 释放失败不伪报成功：`rmSync` 抛错→`LOCK_RELEASE_FAILED` + `lock_release_failed` 日志，`released` 保持 false；锁被替换时拒绝删除他人锁 | pass | 结构化返回值 |
| 单元 10 | 篡改/损坏锁路径拒绝启动（普通文件、符号链接、owner 缺失、JSON 损坏、字段不全、非普通文件、POSIX 权限异常） | pass | 各错误码 |
| 单元 11–12 | 外来 `dataDir` 锁隔离清理 vs 同物理目录别名拒绝 | pass | 原目录锁不受影响 / `LOCK_FOREIGN_DATA_DIR` |
| 单元 13 | 共享文件系统拒绝；真实本地临时目录预检通过且预检不创建锁 | pass | `LOCK_UNSUPPORTED_FILESYSTEM` |
| 单元 14–15 | 陈旧锁安全接管（死亡+心跳超宽限→隔离接管并记录 `previousOwner`；心跳新鲜不接管）；跨主机/未知属主拒绝（`HELD_OTHER_HOST` / `HELD_UNVERIFIED`） | pass | 原锁不动 |
| 单元 16–17 | `inspectExistingLock` missing/valid；默认常量（1000ms / 3000ms，环境变量仅受控覆盖） | pass | — |
| **T1/T2/T3 真实多进程** | 两进程同时启动仅一个成功；持锁时第二个失败；第一个正常关闭后第二个可启动 | pass | 真实 `spawn` 子进程、真实临时目录 |
| **T4 SIGKILL** | 强杀持锁进程：锁保留不自动释放；下次启动安全接管并记录 `previousOwner` | pass | 先等心跳超宽限，原子 tombstone 接管 |
| **T5/T10 陈旧锁不被错误进程直接接管** | 跨主机锁/心跳未过期锁拒绝；宽限过后才允许接管 | pass | 不误删锁 |
| **T6 篡改/替换拒绝启动** | owner 损坏、锁路径被替换为文件、owner 缺失 | pass | 真实进程退出非 0 |
| **T7 释放失败不伪报** | 真实进程关闭时 `rmSync` 失败→结构化 `ok:false`；主进程优雅关闭处理器退出码 1 | pass | 真实子进程退出码 |
| **T8 并发写入不丢数据** | 被拒绝的第二进程无法写入；持锁进程多次持久化全部落盘且重启后可读回 | pass | 重启读取校验 |
| **T9/T11 真实主进程** | SIGTERM 处理器→优雅关闭释放锁并以退出码 0 退出；持锁存活进程不会被第二实例夺锁 | pass | 进程信号 + 退出码 |

另有 `server/tests/docker-acceptance-summary-r46.test.mjs` 与既有 `deployment-single-instance-r35.test.mjs` 验证：Dockerfile/compose 注释与 `stop_grace_period` 存在、`database.js` 初始化前加锁/写前复核/close 后释放/失败路径释放、`app.js` 关闭顺序与 503 降级、`runtimeDataGate.js` 拒绝关闭开关等静态约束。
## 4. 任务三：剩余 84 个 C 档审计（报告⑥）

### 4.1 方法与口径

- **清单来源**：`../r45-evidence/r45-remaining-c84.json`（R45 结束时的 84 个 C 档文件，未增删）。
- **本轮工作**：
  1. 只读扫描器 `r46-c84-scan.mjs` 对 84 个文件逐一生成 `r46-c84-findings.json`（字节数、SHA-256、行数、测试/断言数量、主机与 URL 清单、敏感模式命中：skip/only、eval、child_process、TLS 放宽、生产域名、网络调用、临时目录、破坏性文件操作、硬编码凭据、IP 字面量、env 读取、process.exit、SQL 写入；PNG 尺寸、JAR ZIP 条目、Gradle 仓库/发行版、iOS 配置、package-lock 结构化字段）。
  2. 对扫描命中逐项人工判定并回读关键源码：原生构建配置全文、`android-api24-feasibility.mjs` 全文 198 行、`migration-rollback-drill-r41.mjs` 全文 274 行、`e2e/tls-test-server.mjs` 全文、`tests/helpers/real-server.mjs` 全文、`legacy-schema-v1.sql` 全文、10 个客户端测试与 4 个根测试全文模式扫描并在本机执行、`package-lock.json` 依赖链与完整性结构化分析、26 份文档结构/模式扫描并定位过时陈述。
  3. 对“测试通过”与“代码审计”严格区分：本机实际执行的文件按 B 档口径（静态扫描 + 实际执行 + 关键断言核对，**未逐行**）登记；仅静态扫描/结构化核对的按 C 档口径登记，并逐文件写明未验证内容。**不将任何文件表述为逐行 A 档审计通过。**
- **结果分布**：84/84 已登记。其中 15 个文件本轮在本机真实执行并静态扫描（10 客户端测试 + 4 根目录测试 + 迁移回滚演练脚本；B 档口径，未逐行）；其余 69 个为逐文件静态扫描/结构化核对（C 档口径：23 个原生工程/资源/构建配置、2 个脚本中未执行的 `android-api24-feasibility.mjs`、14 个 e2e、1 个 SQL fixture、26 份文档、3 个仓库/依赖配置）。不存在“未扫描”的文件。

### 4.2 本机执行验证（15 个已执行文件）

| 文件组 | 命令 | 结果 |
|---|---|---|
| 10 个客户端测试 | `node --test --test-reporter=spec client/tests/*.test.mjs` | 104 tests / 104 pass / 0 fail（`r45-evidence/client-tests-all-r46.log`） |
| 4 个根目录测试 | `node --test tests/*.test.mjs` | 22 tests / 22 pass / 0 fail（`r45-evidence/root-tests-all-r46.log`） |
| `scripts/migration-rollback-drill-r41.mjs` | `node scripts/migration-rollback-drill-r41.mjs --out-dir ../r45-evidence/r46-drill` | exit 0；`MIGRATION_ROLLBACK_DRILL_RESULT={"ok":true,"phases":["bearer","both","cookie"],"rollback":["toBoth","toBearer"]}`；单实例锁 `lock_acquired` 后正常演练（`r45-evidence/r46-drill.log`），锁随临时目录清理。脚本进程退出前不调用 `closeDatabase()`（仅测试脚本，临时目录整体删除），登记为观察项 |

### 4.3 84 个文件逐文件审计登记

> 列说明：**审查范围** = 实际扫描/阅读方式与规模（测试文件附扫描得到的 tests/asserts 计数）；**主要风险** = 该文件自身可能引入的安全/可靠性/运维风险；**验证方式** = 本轮实际做过的核对；**未验证内容** = 明确未做的验证，不隐含为已通过。
| # | 文件路径 | 审查范围 | 主要风险 | 验证方式 | 是否存在未验证内容 |
|---|---|---|---|---|---|
| 1 | `client/components.d.ts` | 全文 39 行（1,483B） | Vue 自动导入类型声明，生成物；与源码漂移仅影响类型提示，不进入运行时 | 全文扫描 + 导出符号与 auto-imports 生成格式核对 | 未在本机重跑 vite 重新生成并逐字比对 |
| 2 | `client/android/app/capacitor.build.gradle` | 全文（294B） | `cap sync` 生成的 Capacitor 模块 sourceSets；手改会被覆盖 | 全文核对生成标记与依赖声明 | 未在 Android SDK 环境执行 cap sync 再生比对 |
| 3 | `client/android/build.gradle` | 全文（729B） | 构建期插件供应链（AGP 9.4.1、google-services 4.5.0）；无仓库内 release 签名配置 | 全文核对插件版本、仓库声明、apply variables.gradle 与 clean task | 未在本机执行 Gradle 解析/构建（无 Android SDK） |
| 4 | `client/android/capacitor.settings.gradle` | 全文（208B） | 生成文件，include 本地 Capacitor 插件工程；手改被覆盖 | 全文扫描 | 未执行 cap sync 再生比对 |
| 5 | `client/android/gradle/wrapper/gradle-wrapper.jar` | 二进制：SHA-256 + ZIP 目录（35 条目） | 二进制 JAR 无法逐行审阅；包装器类被篡改将导致任意代码执行 | 计算 SHA-256、列出 ZIP 条目、核对标准 wrapper 包结构；未反编译 class | 未与 Gradle 官方 9.8.2 发行包逐字节/签名比对；未反编译 35 个 class |
| 6 | `client/android/gradle/wrapper/gradle-wrapper.properties` | 全文（281B） | `distributionUrl` 指向 gradle-9.8.2-all.zip 但缺少 `distributionSha256Sum`（P3-9 既有观察项，本期未修复） | 全文扫描 + gradle 发行配置模式核对 | 未实际下载发行包核验哈希 |
| 7 | `client/android/gradlew` | 全文扫描（8,656B） | 标准 Gradle 启动脚本，首次运行会下载并解压发行包；仓库内脚本无明显注入 | 全文敏感模式扫描（child_process/URL/凭据） | 未执行（需 JDK/Android SDK） |
| 8 | `client/android/gradlew.bat` | 全文扫描（4,776B） | Windows 启动包装脚本，同 gradlew | 全文敏感模式扫描 | 未执行 |
| 9 | `client/android/settings.gradle` | 全文（1,017B） | 仓库配置让阿里云镜像优先于 google()/mavenCentral()/gradlePluginPortal()（P3-10 既有观察项）：镜像供应链信任与可用性风险 | 全文核对 pluginManagement/dependencyResolutionManagement 仓库顺序 | 未执行真实依赖解析，未核验镜像内容与官方同步一致性 |
| 10 | `client/ios/.gitignore` | 全文（230B） | 忽略生成物/派生数据；配置错误可能导致产物误入库 | 全文扫描 | 无（非执行文件） |
| 11 | `client/ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/IDEWorkspaceChecks.plist` | 全文（238B） | Xcode 工作区元数据，无构建逻辑 | 全文扫描 | 未在 Xcode 中打开验证 |
| 12 | `client/ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme` | 全文（2,767B） | 共享 scheme 构建/运行/测试动作定义；若含外部脚本会扩大构建攻击面 | 全文扫描（BuildAction/TestAction/LaunchAction，无外部 pre/post-action 脚本） | 未在 Xcode 中解析验证 |
| 13 | `client/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png` | 二进制：SHA-256 + PNG 头/尺寸 | 1024×1024 PNG（110,522B）资源，无代码执行面 | 哈希 + 图像尺寸解析 + PNG 头部校验 | 未在真机/模拟器验证图标渲染 |
| 14 | `client/ios/App/App/Assets.xcassets/AppIcon.appiconset/Contents.json` | 全文（218B） | 资产目录映射，文件名不匹配会破坏构建 | 全文扫描 + 与同目录 PNG 文件名核对 | Xcode 构建未运行（仅 macOS CI） |
| 15 | `client/ios/App/App/Assets.xcassets/Contents.json` | 全文（62B） | 资产目录根元数据 | 全文扫描 | Xcode 构建未运行 |
| 16 | `client/ios/App/App/Assets.xcassets/Splash.imageset/Contents.json` | 全文（403B） | 启动图映射（3 变体），引用文件缺失会构建失败 | 全文扫描 + 文件名核对 | Xcode 构建未运行 |
| 17 | `client/ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732-1.png` | 二进制：SHA-256 + PNG 头/尺寸 | 2732×2732 PNG（41,273B）启动图资源 | 哈希 + 尺寸解析 | 未在模拟器渲染验证 |
| 18 | `client/ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732-2.png` | 二进制：SHA-256 + PNG 头/尺寸 | 2732×2732 PNG（41,273B）启动图资源 | 哈希 + 尺寸解析 | 未在模拟器渲染验证 |
| 19 | `client/ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732.png` | 二进制：SHA-256 + PNG 头/尺寸 | 2732×2732 PNG（41,273B）启动图资源 | 哈希 + 尺寸解析 | 未在模拟器渲染验证 |
| 20 | `client/ios/App/App/Base.lproj/LaunchScreen.storyboard` | 全文（1,994B） | 启动屏 XML 布局，无外部 URL/脚本调用 | 全文扫描 | 未在 Xcode/模拟器渲染验证 |
| 21 | `client/ios/App/CapApp-SPM/.gitignore` | 全文（194B） | 忽略 SPM 生成物 | 全文扫描 | 无 |
| 22 | `client/ios/App/CapApp-SPM/Package.swift` | 全文（597B） | swift-tools 5.9、iOS 16 平台，依赖路径 `symlinks/capacitor-ios` 由 `cap sync` 生成且未入库；缺 sync 时无法解析 | 全文扫描（依赖路径、平台版本、产品声明） | 未执行 Swift/Xcode 构建（macOS runner 外无法验证） |
| 23 | `client/ios/App/CapApp-SPM/README.md` | 全文（162B） | 生成说明文档，无执行内容 | 全文扫描 | 无 |
| 24 | `client/ios/App/CapApp-SPM/Sources/CapApp-SPM/CapApp-SPM.swift` | 全文（33B） | 占位源文件（仅 import），无业务逻辑 | 全文扫描 | Xcode 构建未运行 |
| 25 | `scripts/android-api24-feasibility.mjs` | 全文 198 行 + 模式扫描 | 仅在 `FV_API24_PROBE=1` 且仓库目录名为 `api24-probe` 时运行；临时修改 `variables.gradle` 的 minSdkVersion 后 finally 恢复并校验——若进程被强杀仍可能遗留临时改动（无持久化日志/恢复，与 P3-7 不同）；`evaluateFeasibility` 即使构建成功也因 API 24 < Capacitor 官方 26 判 not-feasible，不会给出虚假可行结论 | 全文逐行阅读 + `node --check` 语法校验 + 敏感模式扫描 | 未实际运行（需 Android SDK + API 24 镜像）；强杀后工作区残留路径未做故障注入测试 |
| 26 | `scripts/migration-rollback-drill-r41.mjs` | 全文 274 行 + 模式扫描 + 本机执行 | 进程内 `NODE_TLS_REJECT_UNAUTHORIZED=0`（仅连接 localhost 自签测试服务）；硬编码演练专用凭据与固定 jwk/secret 均为隔离测试值并写入临时目录；进程退出前不调用 closeDatabase，锁目录随临时目录整体删除（仅测试脚本） | 全文逐行阅读 + 本机执行通过（exit 0，5 阶段 bearer/both/cookie 与回滚，输出 `MIGRATION_ROLLBACK_DRILL_RESULT ok:true`） | 演练仅覆盖隔离临时目录与本机进程；未在生产拓扑/多实例上执行（禁止） |
| 27 | `client/tests/auth-401-session-race-r39.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（16 tests / 169 asserts） | 401 竞态与会话隔离真实模块测试；本地 127.0.0.1 模拟服务 | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 28 | `client/tests/auth-transport-r40.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（11 tests / 188 asserts） | 认证传输模式（bearer/both/cookie）客户端行为；仅 UA 字符串字面量含 `sdk_gphone64_x86_64` | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 29 | `client/tests/family-scope.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（30 tests / 176 asserts） | 家庭作用域隔离、缓存与切换数据泄漏回归 | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 30 | `client/tests/logout-failure-r36.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（7 tests / 74 asserts） | 退出登录失败/异常分支与旧令牌清理 | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 31 | `client/tests/session-isolation-failclosed-r37.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（14 tests / 123 asserts） | 会话隔离 fail-closed 与故障注入 | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 32 | `client/tests/session-isolation-failclosed-r38.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（5 tests / 30 asserts） | 跨标签页故障闭环（storage 故障/竞态） | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 33 | `client/tests/session-isolation.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（7 tests / 97 asserts） | 会话隔离基础行为与本地存储键隔离 | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 34 | `client/tests/session-sync-r36.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（5 tests / 31 asserts） | 多标签页会话同步与旧页面失效 | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 35 | `client/tests/sync-api-integrity-r38.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（6 tests / 29 asserts） | 同步 API 完整性/响应结构校验 | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 36 | `client/tests/token-storage-r35.test.mjs` | 全文静态扫描 + 本机执行（import 真实 `client/src` 模块）（3 tests / 39 asserts） | 令牌存储边界与异常存储读写 | 模式扫描（无 skip/only、无外网访问）+ 本机 `node --test` 实际执行通过 | 断言未逐条人工核对（B 档口径）；本机为 Node 22 而 CI 为 24/26；真实浏览器存储/网络栈由 e2e 覆盖 |
| 37 | `server/tests/fixtures/legacy-schema-v1.sql` | 全文 105 行 | 旧版 Schema v1 测试 fixture（PRAGMA user_version=0、弱口令 `legacy_admin/legacy-pass-123` 的 bcrypt 哈希为测试专用）；仅被测试读取并在临时目录生成 SQLite | 全文逐行阅读 + 确认仅被 3 个测试文件引用并写入临时目录 | 无（非运行时代码；弱口令不可用于任何真实环境） |
| 38 | `e2e/auth-recovery-cookie-r43.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（4 tests / 54 asserts） | Cookie 模式下认证异常恢复；含自签 localhost TLS 测试; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 39 | `e2e/auth-transport-helper.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行 | e2e 认证传输辅助（浏览器/上下文/登录辅助）; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 40 | `e2e/browser-cross-platform-r41.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（5 tests / 11 asserts） | 跨平台浏览器（Chromium/WebKit/Edge 路径探测）基础行为; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 41 | `e2e/cookie-transport-r41.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（16 tests / 66 asserts） | Cookie 传输、__Host- 前缀、Secure/SameSite/Origin 与 `evil.example` 拒绝断言; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 42 | `e2e/csrf-rotation-multitab-r41.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（10 tests / 44 asserts） | CSRF 轮换与多标签页一致性; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 43 | `e2e/media-cache-revocation-e2e.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（6 tests / 87 asserts） | 媒体缓存撤销与鉴权端到端; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 44 | `e2e/media-multipart-cookie-r41.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（12 tests / 39 asserts） | Cookie 模式 multipart 上传; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 45 | `e2e/pwa-offline-cookie-r41.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（11 tests / 31 asserts） | PWA Service Worker 离线/恢复（cookie 模式）; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 46 | `e2e/pwa-offline-e2e.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（1 tests / 21 asserts） | PWA 离线端到端; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 47 | `e2e/release-browser-e2e.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（6 tests / 97 asserts） | 发布门禁浏览器端到端（登录/家庭/媒体/离线等）; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 48 | `e2e/session-csp-r36.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（11 tests / 62 asserts） | CSP 头与来源白名单断言（含 `evil.example.invalid`、第三方来源字符串核对）; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 49 | `e2e/session-isolation-r37.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（1 tests / 15 asserts） | 会话隔离端到端; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 50 | `e2e/session-isolation-r38.test.mjs` | 全文静态扫描（含 hosts/URL/凭据/模式命中），未执行（5 tests / 46 asserts） | 会话隔离端到端（跨标签页/故障场景）; 测试凭据为隔离脚本内生成的测试值并写入临时目录；TLS 宽松仅用于 localhost 自签测试服务 | 扫描无 skip/only、无生产域名访问；执行证据依赖 CI（Playwright 多浏览器矩阵） | 本机未执行（缺 Playwright 浏览器/平台 WebKit）；断言未逐条人工核对 |
| 51 | `e2e/tls-test-server.mjs` | 全文 6,488B + 模式扫描 | 在临时目录内以 `NODE_ENV=production` 启 HTTPS 测试服务；硬编码 `r41-isolated-*` 测试密钥/口令与邀请码，仅绑定 localhost | 全文阅读 + 确认为测试专用自签服务、临时目录清理 | 未本机执行（由 e2e 间接使用，CI 执行） |
| 52 | `tests/boundary.test.mjs` | 全文静态扫描 + 本机执行（12 tests / 145 asserts） | 真实服务器边界测试（JWT 算法 HS384/HS512 伪造、参数边界等）；凭据来自 `tests/helpers/real-server.mjs` 测试值 | 本机 `node --test tests/*.test.mjs` 通过（根目录 22/22） | 断言未逐条人工核对（B 档口径）；未在 Node 24/26 本机复跑（CI 覆盖） |
| 53 | `tests/helpers/real-server.mjs` | 全文 4,701B + 模式扫描 | 测试服务器辅助：硬编码 `R34ROOT` 邀请码与测试用 JWT/媒体密钥/管理员口令，仅用于临时目录内真实服务；若被生产引用则高危，已确认仅根测试引用 | 全文阅读 + 引用范围核对（仅 `tests/`） | 无（测试专用） |
| 54 | `tests/plan-comparison.test.mjs` | 全文静态扫描 + 本机执行（5 tests / 38 asserts） | 使用 `createMemoryDatabase()` 与 `writeFamilyData` 的方案对比测试，无网络/落盘 | 本机根测试通过（22/22） | 断言未逐条人工核对（B 档口径） |
| 55 | `tests/smoke.test.mjs` | 全文静态扫描 + 本机执行（5 tests / 20 asserts） | 真实 HTTP 冒烟 + 文档/建表契约双向核对（文档漂移可被发现） | 本机根测试通过（22/22） | 断言未逐条人工核对（B 档口径） |
| 56 | `docs/API_DATA_LIMITS.md` | 全文扫描（7 章 19 表） | 上限表若与实现漂移会误导调用方；无密钥/主机信息 | 全文结构扫描，与被 `tests/smoke.test.mjs` 契约测试引用对应 | 未逐条对照当前实现复核每个上限数值（依赖契约测试发现漂移） |
| 57 | `docs/QUICKSTART.md` | 全文扫描（11 章） | 部署指引含占位口令示例（`ADMIN_PASSWORD=你的强密码`）与危险命令示例；误复制弱口令到生产属操作风险 | 全文扫描 + 敏感模式核对（无真实凭据/生产主机；密钥以 openssl rand 生成） | 未按文档在全新机器上逐步复现部署流程 |
| 58 | `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 全文扫描（34 章 66 表，231KB，超长仅结构+模式扫描） | 运维操作手册：含 `docker compose down -v` 等禁忌提示、备份/迁移/回滚步骤与单实例部署约束（R46 已加入第 34 节与 §14/§26.3 更新）；误操作风险主要在人工执行 | 结构扫描 + R46 相关段落逐段核对 + 与 `docker-acceptance`/`single-instance-lock` 行为一致性核对 | 未逐行复核全部 34 章历史章节；未在真实生产环境演练全部步骤 |
| 59 | `docs/SCHEMA.md` | 全文扫描（4 章 20 表） | Schema 描述与迁移实现漂移风险 | 全文扫描 + 与 smoke 契约/迁移测试的联动 | 未逐字段对照 `database.js` 迁移全集 |
| 60 | `docs/ai-collaboration/INITIAL_SECURITY_AUDIT.md` | 全文扫描（11 章 49 表） | 最早一轮审计历史快照，含旧漏洞代码片段（SQL 拼接示例），若当作现状会误判；不应作为当前风险依据 | 全文结构+模式扫描，确认其为历史记录且后续章节标注修复状态 | 未逐项验证文档中历史 P0/P1 的当前修复状态（由后续 R44/R45/R46 报告承接） |
| 61 | `docs/ai-collaboration/MEDIA_ARCHIVE_INTEGRITY_ASSESSMENT.md` | 全文扫描（8 章 8 表） | 媒体归档完整性历史评估，含早期建议；与现行 `media-archive` 实现可能漂移 | 结构+模式扫描（无真实凭据/外部主机） | 未逐条比对现行媒体归档/HASH 迁移实现的每条陈述 |
| 62 | `docs/ai-collaboration/PERSISTENCE_RELIABILITY_ASSESSMENT.md` | 全文扫描（8 章 11 表） | 持久化可靠性历史评估与分阶段整改记录；与现行事务语义可能漂移 | 结构+模式扫描 | 未逐条对照当前持久化实现复核 |
| 63 | `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md` | 全文扫描（141 标题、512 表格行，351KB，超长仅结构+模式扫描） | 多轮历史验收结果汇总快照（含历史命令、测试口令与旧结论）；若被当作最新结论会误导 | 结构提取 + 敏感模式扫描；结论以最新 R45/R46 报告为准 | 未逐行复核 512 行表格中的历史验收数据 |
| 64 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE32.md` | 全文结构 + 模式扫描 | 阶段 32 历史审计/整改快照：历史阶段整改记录；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 65 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE33.md` | 全文结构 + 模式扫描 | 阶段 33 历史审计/整改快照：历史阶段整改记录；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 66 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE34.md` | 全文结构 + 模式扫描 | 阶段 34 历史审计/整改快照：历史阶段整改记录；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 67 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE35.md` | 全文结构 + 模式扫描 | 阶段 35 历史审计/整改快照：含 7 项 plist 复核与“仓库无 client/ios”历史陈述（现已过时）；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 68 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE36.md` | 全文结构 + 模式扫描 | 阶段 36 历史审计/整改快照：历史阶段整改记录；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 69 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE37.md` | 全文结构 + 模式扫描 | 阶段 37 历史审计/整改快照：历史阶段整改记录；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 70 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE38.md` | 全文结构 + 模式扫描 | 阶段 38 历史审计/整改快照：含“仓库无 client/ios/未验证 iOS”历史陈述（R42/R43 后已过时）；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 71 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE39.md` | 全文结构 + 模式扫描 | 阶段 39 历史审计/整改快照：历史阶段整改记录；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 72 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE40.md` | 全文结构 + 模式扫描 | 阶段 40 历史审计/整改快照：含“仓库无 client/ios/未验证 iOS”历史陈述（R42/R43 后已过时）；结论为当时状态，非当前风险评估 | 结构/模式扫描，确认无真实凭据；历史结论与最新 R44/R45/R46 报告区分 | 未逐行核对全部历史证据与当前代码一致性 |
| 73 | `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md` | 全文扫描（12 章 103 表，46KB） | 认证传输架构评估与双轨原型历史设计文档；含 Cookie 方案设计与回滚演练记录；设计已由后续阶段实现与修订 | 结构+模式扫描（主机字段为示例/文档 URL） | 未逐条对照现行 `AUTH_TRANSPORT` 实现复核设计陈述 |
| 74 | `docs/security/AUTH_TRANSPORT_CROSS_PLATFORM_DECISION_R42.md` | 全文扫描（8 章 124 表，50KB） | 跨平台认证决策文档（含 iOS 工程/验收设计与七问七答）；决策基于当时证据，环境限制（真机/iOS runner）仍存在 | 结构+模式扫描 + 与 R43 验收记录交叉核对 | 未核验其在 macOS 真实运行结果（iOS WKWebView 真实验收仍未完成） |
| 75 | `docs/security/AUTH_TRANSPORT_REAL_DEVICE_ACCEPTANCE_R43.md` | 全文扫描（12 章 200 表，43KB） | R43 验收报告：明确 iOS 真机未验证、Android API 26/34/36 当时结果；为历史快照，最新结果以 R46 为准 | 结构+模式扫描 + 与 R46 报告结论对照 | 未复核其中全部历史 CI Run 数据 |
| 76 | `docs/security/DEPENDENCY_SECURITY.md` | 全文扫描（原 11 章 61 表 190 行）+ R46 追加第 12 节复核（2026-12-29，文件约 222 行） | 依赖安全策略与逐阶段复核记录；本轮追加第 12 节（R46 门禁实跑 total=0、锁文件结构、7 项 plist 维持 accepted）；历史章节保留当时 overrides/处置状态，若被当作现状会过期 | 全文扫描 + 本机运行 `dependency-security-gate.mjs`（ok=true，audit total=0，26 条=19 fixed/7 accepted）+ 锁文件结构化分析 + 追加 R46 复核记录 | 未逐项重跑历史各阶段的依赖处置验证（依赖树未变，以本次门禁与 lockfile 分析为准） |
| 77 | `docs/security/FRONTEND_SESSION_CSP_STAGE36.md` | 全文扫描（8 章 23 表） | 前端会话与 CSP 历史设计/实现记录；CSP 来源明细以现行配置与 e2e `session-csp-r36` 为准 | 结构+模式扫描 | 未逐条比对现行 CSP 头与文档每个来源 |
| 78 | `docs/security/SESSION_AUTH_RACE_STAGE39.md` | 全文扫描（7 章 27 表） | 401 认证竞态根因与修复历史记录；描述历史状态 | 结构+模式扫描 | 未逐行复核文中全部审计表 |
| 79 | `docs/security/SESSION_ISOLATION_CSP_STAGE37.md` | 全文扫描（7 章 53 表） | 会话隔离与 CSP 历史整改记录；已由 R38 起后续文档更新 | 结构+模式扫描 | 未逐行复核文中全部整改条目 |
| 80 | `docs/security/SESSION_ISOLATION_CSP_STAGE38.md` | 全文扫描（7 章 21 表） | 会话隔离与 CSP 历史整改记录 | 结构+模式扫描 | 未逐行复核 |
| 81 | `docs/security/TOKEN_STORAGE_THREAT_MODEL.md` | 全文扫描（11 章 52 表，38KB） | 令牌存储威胁模型；正文多处仍写“仓库当前无 client/ios 工程/未配置 iOS 构建”（如第 19、133、208、243 行）——R42/R43 后已过时，属文档漂移（新观察项，不影响代码安全判定） | 全文结构+模式扫描 + 过时陈述定位（4 处） | 未逐条重估威胁模型各威胁在当前 iOS/Android 工程下的残余等级 |
| 82 | `.gitattributes` | 全文 | LF 规范化与二进制标记（*.png/*.jar 等）；配置错误可致换行损坏脚本或二进制被 diff | 全文 23 行扫描 | 无 |
| 83 | `.nvmrc` | 全文 | 仅声明 Node `24`；与 `package.json` engines `>=24` 一致；本机 Node 22 不满足但仅影响本地 | 全文扫描 | 未在本地按 .nvmrc 切换 Node 24 复跑（CI 覆盖） |
| 84 | `package-lock.json` | 结构化分析（lockfileVersion 3、795 包、全部 resolved host）+ 全文敏感模式扫描 | 锁文件完整性：全部 792 个外部包 resolved 指向 registry.npmjs.org 且有 integrity；仅 2 个 workspace 链接（client/server）无 integrity（本地 link，非下载）；`plist@3.1.1`、`simple-plist@1.3.1`、`xcode@4.0.0`、`native-run@2.1.0`、`@capacitor/cli@9.2.0`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13` 为已登记的 7 项 accepted 构建工具链告警（不在 server 生产闭包/运行时产物） | lockfile 解析脚本核对 version/包数/resolved 主机/integrity 缺失项/依赖链；本机 `dependency-security-gate.mjs` 通过（total=0，107 生产包 0 安装脚本） | 未逐个 tarball 下载复算完整性（依赖 npm 校验）；upstream 修复 plist 后需重做依赖升级验证 |

### 4.4 审计新发现与处置（OBS-46-4 已在本阶段修复，其余为非阻断观察项/已核实项）

| 编号 | 文件 | 发现 | 状态 |
|---|---|---|---|
| P3-9（既有） | `client/android/gradle/wrapper/gradle-wrapper.properties` | `distributionUrl=gradle-9.8.2-all.zip` 未配置 `distributionSha256Sum`，gradle 发行包完整性依赖 HTTPS 与 Gradle 官方校验 | 仍未修复（未在发布阻断范围内；建议 R47 固定官方 SHA-256） |
| P3-10（既有） | `client/android/settings.gradle` | 阿里云镜像仓库优先于 `google()` / `mavenCentral()` / `gradlePluginPortal()`，构建期依赖解析信任第三方镜像 | 仍未修复（C 档记录；建议评估镜像与官方源顺序） |
| OBS-46-1（新） | `scripts/android-api24-feasibility.mjs` | 通过临时修改 `variables.gradle` 的 minSdk 做 API 24 可行性构建，仅 `try/finally` 恢复，无 P3-7 式覆盖日志；进程被强杀时 `variables.gradle` 可能残留临时改动（仅在 `FV_API24_PROBE=1` 且目录名为 `api24-probe` 的独立工作树运行，CI 使用独立工作树） | 记录，不修改（脚本受控门禁运行；R47 可复用 P3-7 日志机制） |
| OBS-46-2（新） | `docs/security/TOKEN_STORAGE_THREAT_MODEL.md`（第 19/133/208/243 行）、历史 `SECURITY_AUDIT_STAGE35/38/40.md` | 仍写“仓库当前无 client/ios 工程/未验证 iOS”，在 R42/R43 新增 iOS 工程后已过时；属历史文档时效性问题，不影响代码安全 | 记录（保留历史快照原文不改写；以 R43/R44/R45/R46 与现行 `client/ios` 为准） |
| OBS-46-3（新） | `package-lock.json` | 2 个无 `integrity` 条目经核对为 workspace 链接（`node_modules/familyvault-client`→`client`、`node_modules/familyvault-server`→`server`，`link:true`），不是外部包；其余全部包均带 integrity 且 `resolved` 仅指向 `registry.npmjs.org`（文件中的 github/opencollective 等主机来自包元数据 funding 字段，不是下载地址） | 已核实，无风险 |
| OBS-46-4（新） | `scripts/migration-rollback-drill-r41.mjs`；同根因扩展核实：`e2e/tls-test-server.mjs` `close()`、`scripts/android-emulator-acceptance.mjs` Cookie/主验收 `finally` | 拆除时仅关闭 HTTP server 即 `rmSync` 数据目录，未调用 `closeDatabase()`，导致数据库未正常关闭时实例锁目录被删除、残留心跳报 `heartbeat_failed`（Run 196 iOS 日志 04:57:03.494 实证） | **已在本阶段修复**（`c56527a`：统一 `closeDatabaseAndReleaseLock`、多服务引用计数与延后清理、释放失败保留锁目录并使门禁 `teardownOk=false`、演练先释放锁再删目录；新增 `test-server-lock-teardown-r46.test.mjs` 验证，本地演练 exit 0 且输出 `已释放实例锁`） |
| OBS-46-5（新） | iOS WKWebView 模拟器验收（Run 199 job `162278420569`） | 单次偶发：login 阶段 `POST /api/auth/login` 请求头于 05:52:49.031 到达宿主机 Node HTTPS server，但后续 >65s 未触发 `finish`（`serverRequests` 无 `status`），30s 登录门禁如实判失败；前置 17 个服务端请求与后续进程关闭/锁释放均正常；同一 iOS 脚本与客户端代码在 Run 198 与最终代码 Run 200 完整通过 | 记录，不改 iOS 代码、不放宽 30s 标准（详见 §6.4；建议 R47 加请求体读取停滞诊断日志） |
## 5. 任务四：P3 观察项处理情况（报告⑦）

### 5.1 P3-1～P3-7

| 编号 | 问题 | 整改实现 | 测试/验证 | 真实运行验证状态 |
|---|---|---|---|---|
| P3-1 | `docker-acceptance.mjs` 末尾结果对象为声明式模板（写死大量 true），可能掩盖步骤未真实观测 | 改为**动态事实汇总**：`facts` 初始全部 `false/null`，各步骤断言通过后仅由实际观测值赋值（`persistence`、`nonRoot`、`familySwitch`、`faultInjection`、`strictPersistence`、`runtimeHardening`、`backupRealPathSafety`、`identityGate`、`legacyVolumeMigration`、`missingSecretChecks`、`secretLeakCheck`、`jwtHardening`、`cleanup`）；汇总 `summary.ok` 要求所有事实为真且 `facts` 无缺项，否则 `assert.equal(summary.ok, true)` 失败（不输出 `ok=true`）；`faultInjection` 由 `faultResults`/`lockFault`/`cleanInspected`/`unsafeObserved` 计算（34 个故障注入点 + 1 个迁移锁清理 = 35 项，逐项布尔） | `server/tests/docker-acceptance-summary-r46.test.mjs`（源码断言 facts 写入、无静态模板）；**CI 真实 Docker**：Run 193 首次暴露两处误推导（见第 6 节），修复后 Run 194 中步骤 1–7 全部 PASS 且无汇总错误（后续在旧卷种子处因实例锁冲突失败，与本项无关） | 待最终 HEAD 的 `docker-deploy-acceptance` 全绿确认 |
| P3-2 | `--cleanup-state` 在 Docker 不可用或清理失败时仍输出 `[PASS]` 并删除状态文件 | `cleanupOnly`：Docker 不可用 → 输出 `[NOT-CLEANED]`、状态文件写入 `status:'cleanup-skipped-docker-unavailable', residueUnverified:true, reason:'docker-unavailable'` 并保留，进程退出码 2；清理抛错 → `status:'cleanup-failed', residueUnverified:true, error` 并保留，退出码 1；仅确认无残留才删除状态文件并 PASS | `docker-acceptance-summary-r46.test.mjs`：以空 PATH 子进程运行 `--cleanup-state`，断言退出码 2、stderr 含 `NOT-CLEANED`/`cleanup-skipped-docker-unavailable`、状态文件保留且字段正确、无 `[PASS] Docker 不可用`；无状态文件时退出码 0 且提示无需兜底清理 | 本机验证通过（子进程真实执行 `cleanupOnly`）；CI 失败后 `--cleanup-state` 路径在 Run 193/194 日志中实际执行（见第 6 节） |
| P3-3 | `docker-volume-migrate.mjs` `isInside()` 对以 `..` 开头的合法子项判断错误；`--expected-uid/gid 0` 无警告 | `isInside` 改为基于 `path.relative`：`''` 为内部、`'..'`/`../…`/绝对路径为外部、其余（含 `..foo`）为内部；`state.warnings=[]`，`expectedUid===0 || expectedGid===0` 时写入警告并 `console.error('[WARN] …')`，结果对象新增 `warnings` | `server/tests/docker-volume-migration-safety.test.mjs` 新增 P3-3 用例（`/srv/data/..foo` 为内部、父级/兄弟/外部为外部、`assertBackupLocation` 拒绝父目录内 `..foo`） | 本机通过；CI 迁移测试（Linux/Windows NTFS）通过 |
| P3-4 | `ios-cookie-acceptance.mjs` 子进程继承父进程环境变量（可能泄漏 `CAPACITOR_SERVER_URL` 等测试态配置到 `cap sync`/构建/运行子进程） | 新增 `IOS_CHILD_ENV_STRIPPED=['CAPACITOR_SERVER_URL']` 与 `childEnvWith(overrides)`：所有 `runCmd` 子进程默认剥离该变量，仅在明确需要的调用（验收 `cap sync` 注入验收 URL、生产还原显式置空）按需覆盖 | 源码扫描 + `node --check`；`server/tests/android-emulator-acceptance.test.mjs` 既有静态断言通过 | 本机 Windows 无法运行 iOS（如实登记）；**已由 CI `ios-cookie-webview-acceptance` 真实运行验证**：Run 195（04:42:05–04:52:48 success）与 Run 196（04:47:08–04:57:42 success，job `162253682725`，iPhone 17 / iOS 26.5，`IOS_ACCEPTANCE_RESULT.ok=true`，`cap sync ios` 与原生/生产还原构建均通过）；`rejectUnauthorized:false`（仅连 localhost 测试服务）与 bundledLocalMode 未实测仍登记为残余观察项 |
| P3-5 | `staging.mjs` Windows 进程身份探测用 `tasklist`，无法取得可执行路径/启动时刻，PID 复用与路径伪造可绕过校验；后续 Run 199 暴露单次身份端点 1500ms fetch 在负载下偶发 `identity-unreachable` | ① `readOsProcessInfo` win32 改为 CIM `Get-CimInstance Win32_Process`（ProcessId、ExecutablePath、CommandLine、CreationDateMs），fail-closed；`commandLineMentionsPath` 按边界匹配入口；win32 分支强制校验入口与创建时间标记（缺标记报 `os-probe-unavailable`，不等报 `pid-reused`）。② `dbd5c6d`：`verifyStagingProcess` 仅对纯传输 `identity-unreachable` 做有界重试（默认总窗口 4000ms，每次重跑全部 OS 身份校验并更换新 nonce）；`token-mismatch`/`pid-reused`/`entry-mismatch` 等身份不符仍首次即拒零重试；`fetchStagingIdentity` 错误附带 `cause.code` | `staging-process-safety.test.mjs` 扩至 **8 tests**，含新增“不可达窗口耗尽仍 fail-closed（实测 >=850ms）+ token 不匹配给 5000ms 窗口也在 <2000ms 立即拒绝且不误杀进程”用例 | 本机 Windows 连续 3 次 8/8 通过；CI Windows NTFS Job 在 Run 200 真实通过（05:44:59–05:47:30）；Linux 分支逻辑未改动且 Linux CI 测试通过 |
| P3-6 | `verify-client-build.mjs` 以硬编码阈值（JS>=10、CSS>=5、precache>=30）判定构建产物，页面增减时阈值失真或失效 | 重写：`deriveClientBuildThresholds` 从 `client/src/router/index.js` 实际动态导入的页面数派生 `minJsAssets=pages+1`，逐页统计含 `<style` 的页面数派生 `minCssAssets=pagesWithStyle`；`listPrecacheCandidates` 递归列 dist 全部 `.js/.css/.html/.ico/.png/.svg/.woff/.woff2`（排除 `sw.js` 与顶层 `workbox-*.js`）；校验：产物数不得低于派生阈值、precache 必须覆盖全部候选且不得引用不存在产物、候选为空也报错；缺路由/页面文件时 fail-closed（`errors.push`）。保留 index.html/manifest/registerSW.js/privacy.html/无旧 service-worker.js/workbox 运行时检查 | `server/tests/verify-client-build-thresholds-r46.test.mjs`（合成 dist：阈值派生、缺 chunk、sw 漏项、sw 引用不存在产物、缺 router 均失败；真实仓库 derive 页面数≥10 且 CLI 对缺失目录非零退出）；本机实跑当前 dist：`pages=15, pagesWithStyle=15, minJs=16, minCss=15, precacheCandidates=74, entries=78, ok=true`，退出码 0 | 本机真实构建产物校验通过；CI Node 24/26 的 `前端构建与 PWA 产物校验` 使用该脚本（见第 6 节） |
| P3-7 | Android 验收构建（`android-emulator-acceptance.mjs`）修改 `AndroidManifest.xml` 与 `res/xml`、`res/raw` 覆盖文件时，若进程被强杀/异常退出会留下脏工作区；原 finally 无恢复凭证 | 新增构建覆盖日志：`<os.tmpdir()>/fv-android-build-overlay-<sha1(root)前16位>.json`（写入用 tmp 0600 + rename）；在 `cap sync` 后、改动任何文件前落盘 `{version,root,androidDir,manifestPath,manifestBase64,createdFiles,createdDirs,cookieMode,…}`；构建开头先 `recoverAndroidBuildOverlay(root)`（校验 androidDir/manifestPath/每个 createdFile 必须在 androidDir 内，越界或损坏日志抛错），按原 manifest 还原、删除本次创建的文件与空目录；注册 `SIGINT`/`SIGTERM` 处理器恢复后以 130/143 退出；finally 移除监听、清日志，并比较构建前后 `git status --porcelain` 限定路径快照，不一致则 `workspaceDirty` 失败并抛错 | `android-emulator-acceptance.test.mjs` 新增测试（模拟强杀残留日志→恢复后 manifest 还原、nsc/ca 删除、空 rawDir 清理、日志清除；无日志不动作；日志损坏/越界路径拒绝自动处理；源码断言日志写入/恢复/信号处理器存在） | 本机通过；CI `android-build-acceptance` 与 `android-emulator-acceptance` 的 `--build-only`/真实构建路径使用该逻辑（API 26/34/36 真实运行验证） |

### 5.2 7 项 `plist` High（维持 accepted，逐项真实状态）

`docs/security/dependency-dispositions.json` 仍为 **26 条 = 19 `fixed` + 7 `accepted`**，本轮未改处置状态、未删除记录、未强制 override（`npm audit` 返回 total=0 不解读为已修复）。本轮对 `package-lock.json` 复核实际版本与依赖链：

| 包 | 锁文件实际版本 | 依赖来源（谁引入） | 上游声明约束 | 状态 |
|---|---|---|---|---|
| `plist` | `3.1.1`（integrity 存在，registry.npmjs.org） | `@capacitor/cli`、`native-run`、`xcode→simple-plist`、`@trapezedev/project` | 各上游均声明 `^3.x`；修复版 `5.0.1+/6.0.2` 为 ESM 主版本，与现有 CommonJS 构建链不兼容 | accepted（构建/开发机工具链） |
| `simple-plist` | `1.3.1` | `xcode@4.0.0` | 声明 `plist ^3.0.5` | accepted |
| `xcode` | `4.0.0` | `@capacitor/cli@9.2.0`、`@trapezedev/project@7.1.13` | 声明 `simple-plist ^1.3.1` | accepted |
| `native-run` | `2.1.0` | `@capacitor/cli@9.2.0` | 声明 `plist ^3.1.0` | accepted |
| `@capacitor/cli` | `9.2.0`（client `dependencies` 中构建 CLI，不进运行时产物） | `client` | 声明 `plist ^3.1.0` | accepted |
| `@capacitor/assets` | `4.0.0`（client `devDependencies`） | 根/客户端开发依赖 | 经 `@trapezedev/project ^7.0.10` 传递 | accepted |
| `@trapezedev/project` | `7.1.13` | `@capacitor/assets@4.0.0` | 声明 `plist ^3.0.4` 与 `xcode ^4.0.0` | accepted |

- 真实影响面：7 项全部位于构建/CLI/开发机工具链；server 生产依赖闭包（107 包）与 Android APK / iOS 运行时产物均不含 `plist` 链路（门禁运行时核验 `packages=107, installScripts=0, critical=0, high=0`）。
- 残余风险：仅构建/开发机在解析不受信 `.plist` 输入时可能被递归耗尽（DoS），不构成服务端运行时风险。
- 处置路径：待 `@capacitor/cli` / `xcode` / `native-run` / `@trapezedev/project` 任一上游迁移到 `plist 5.x+` 后实际升级、验证 `cap sync`/资源生成并移除对应 accepted 记录。**本轮无上游兼容版本，维持 accepted。**
## 6. 最新 CI 所有成功、失败、取消、跳过状态（报告⑨）

### 6.1 提交链与 Run 时间线（分支 `fix/family-switch-data-leak`，`pull_request` 事件，工作流 `CI`）

| Run | commit | 触发（UTC） | Run 结论 | 失败 / 取消 / 跳过 | 根因与处理 |
|---|---|---|---|---|---|
| 193 | `3919c93` | 04:27:01 | failure | 失败 4：Node 24、Node 26、build-and-smoke（同一根因：Linux 上 `篡改/损坏锁路径拒绝启动` `Missing expected rejection`，POSIX 权限位只查必需位，0644/0755 被误判安全）；docker-deploy-acceptance（展开步骤全 PASS 但 `summary.ok=false`：`backupVerifiedBeforeChown` 字段误用 `migrated.status`、失败类故障谓词误要求 `durableMarker===true`）；取消 1：iOS WKWebView（托管 macOS arm64 容量）；跳过 1：`android-api24-emulator`。其余 13 项 success（含 **API 26 第 1 次通过**） | `fda5095` 权限位恰好；`065d630` 动态汇总修复；`6c42d96` 卷迁移冲突修复 |
| 194 | `065d630` | 04:30:51 | failure | 失败 2：docker-deploy-acceptance（步骤 8b 旧卷种子 `docker cp` 带入运行中实例锁目录 0700，迁移按 0750 处理后新容器 `INSTANCE_LOCK_INSECURE_PERMISSIONS`）；`android-cookie-webview-acceptance (API 34)`（环境故障：04:34:16 GMS 进程死亡触发 AMS 以 `depends on provider ...FontsProvider in dying proc` 杀掉本应用进程，脚本如实判失败）；取消 2：iOS WKWebView、macOS Chromium（均托管容量原因）；跳过 1：api24-emulator | `6c42d96`：迁移前置拒绝实例锁目录 + 种子移除锁目录 + 回归测试；API 34 Cookie 未改标准，后续 Run 195/197/198/199/200 均通过 |
| 195 | `6c42d96` | 04:33:58 | failure | 失败 1：Node 24（T4 SIGKILL 后重启 `INSTANCE_LOCK_HELD`“等待陈旧确认期间心跳被刷新（age=249ms < 250ms）”——`setTimeout` 提前约 1ms 唤醒误判）；跳过 1：api24-emulator。其余全部 success（含 **API 26 第 2 次通过**、iOS WKWebView 04:42:05–04:52:48、Cookie 26/34/36、Docker） | `0dbeb0d`：陈旧锁等待改为有界 `while` 循环，只在心跳实际前进/锁替换/超 maxWait/记录无效时按语义失败 |
| 196 | `0dbeb0d` | 04:37:02 | failure | 失败 1：Cookie WebView API 34（注册后原生桥不可见 8s 耗尽，`hasBridge:false`，`no-app-crash` 前置传导失败）；跳过 1：api24-emulator。其余 17 项 success（含 **API 26 第 3 次通过**、API 34/36 主验收、iOS WKWebView 04:47:08–04:57:42、Docker、Node 24/26） | `949b99c`：Cookie 桥在 Capacitor 首个 loadUrl 之前注册 + 按实例 WeakHashMap + 首屏探针；iOS 日志拆除期 `heartbeat_failed` 后续在 `c56527a` 修复 |
| 197 | `949b99c` | 04:50:34 | failure（仅 iOS 容量取消，无代码测试失败） | 失败 0；取消 1：iOS WKWebView（04:50:35 入队，05:05:36 取消，0 步骤、无 runner，GitHub 容量注解）；跳过 1：api24-emulator；17 项 success（含 **API 26 第 4 次通过**、Cookie API 34 修复验证通过） | 无代码失败；随后 `c56527a` 修复日志复核发现的测试拆除释放锁顺序问题（见 6.3 第 6 项） |
| 198 | `c56527a` | 05:11:13 | **success** | 失败 0、取消 0；跳过 1：api24-emulator（条件）；18 项全部 success（含 **API 26 第 5 次通过**、Cookie API 26/34/36、iOS WKWebView 05:21:16–05:28:42） | 首次全绿 Run；随后对拆除证据与 staging 稳定性继续核查并加固 |
| 199 | `7936fc0`（仅报告/依赖文档提交，代码同 `c56527a`） | 05:35:18 | failure | 失败 2：① Windows NTFS（staging `正常 Staging 进程` 报 `identity-unreachable: 实例身份端点不可用: fetch failed`，425 tests 422 pass 1 fail 2 skip——单次 1500ms fetch 无重试）；② iOS WKWebView（05:45:22–05:54:27，`阶段 login` 等待首页 30s 超时；详见 6.4 与 OBS-46-5，未改任何标准，同一代码在 Run 198/200 iOS 均通过）。取消 0、跳过 1；16 项 success（含 **API 26 第 6 次通过**，`result.json` 已核实 22/22） | `dbd5c6d` 根因修复 staging 身份探测纯传输有界重试（6.3 第 7 项）；Run 199 iOS 未改代码放宽标准，登记 OBS-46-5 如实报告 |
| 200 | `dbd5c6d`（**最终代码 HEAD**） | 05:44:56 | **success** | **失败 0、取消 0**；跳过 1：`android-api24-emulator`（设计内条件跳过）；**18 项全部 success**（含 **API 26 第 7 次通过**、Cookie API 26/34/36、Windows NTFS、Node 24/26、build-and-smoke、Docker、macOS Chromium/WebKit、Windows Chromium、iOS WKWebView） | **最终代码完整跨平台 CI 全绿**（05:44:56–06:02:00Z） |

关于报告文档提交的 CI 非递归说明：本报告的最终事实勘误以紧随 `dbd5c6d` 的文档提交落盘（同时包含已提交的 `DEPENDENCY_SECURITY.md` 与本报告），相对 `dbd5c6d` **不修改任何代码、测试、脚本、配置或工作流文件**，可用 `git diff --name-only dbd5c6d..HEAD -- . ':!docs/security'` 核对（输出为空）。文档提交触发的后续 CI Run 结果在 PR #2 评论与最终交付说明中补充，不再为记录文档 CI 反复修改文档提交造成无限新 Run。所有结论均来自 GitHub `/actions/runs/{id}/jobs`（`filter=all`）原始 JSON、任务日志原件与下载的 `result.json` 产物。

### 6.2 最终代码 HEAD（`dbd5c6d`）Run 200（`52458830760`）逐 Job 状态（19 项）

整体结论：**`status=completed, conclusion=success`**（2026-12-29 05:44:56Z–06:02:00Z），**18 success / 1 skipped / 0 failure / 0 cancelled**。API 26 job id = `162282520758`。

| Job | 启动（UTC） | 结束（UTC） | 结论 |
|---|---|---|---|
| browser-cookie-cross-platform (macos-latest / webkit) | 05:44:59 | 05:45:52 | success |
| windows-ntfs-recovery (Windows NTFS) | 05:44:59 | 05:47:30 | success |
| browser-cookie-cross-platform (windows-latest / chromium) | 05:44:59 | 05:46:31 | success |
| android-emulator-acceptance (API 26) | 05:45:02 | 05:50:36 | success（产物 `result.json` 22/22，`gate.ok=true`，`optionalWhitelist=[]`，`restoreOk=true`，SystemUI `pid=8529`，logcat SystemUI force-stop 0 次） |
| docker-deploy-acceptance | 05:45:02 | 05:46:37 | success |
| build-and-smoke | 05:45:02 | 05:48:39 | success |
| cookie-e2e-and-migration (both/cookie E2E + multipart + SW + CSRF + 迁移回滚演练) | 05:45:03 | 05:47:32 | success |
| android-emulator-acceptance (API 34) | 05:45:03 | 05:52:48 | success |
| android-api24-feasibility（独立工作树真实构建） | 05:45:03 | 05:46:08 | success |
| android-cookie-webview-acceptance (API 36) | 05:45:03 | 05:49:02 | success |
| android-build-acceptance | 05:45:04 | 05:49:41 | success |
| android-cookie-webview-acceptance (API 34) | 05:45:04 | 05:48:48 | success |
| android-emulator-acceptance (API 36) | 05:45:04 | 05:50:21 | success |
| node-runtime-compat (Node 26) | 05:45:04 | 05:46:32 | success |
| android-cookie-webview-acceptance (API 26) | 05:45:04 | 05:49:17 | success |
| node-runtime-compat (Node 24) | 05:45:06 | 05:46:36 | success |
| ios-cookie-webview-acceptance (iOS Simulator / WKWebView) | 05:55:00 | 06:01:59 | success（排队后 05:55:00 启动，iPhone 17 / iOS 26.5，`IOS_ACCEPTANCE_RESULT.ok=true`，日志 0 次 `heartbeat_failed`/`lock_release_failed`，正常输出 `已释放实例锁`） |
| browser-cookie-cross-platform (macos-latest / chromium) | 05:55:00 | 05:55:57 | success |
| android-api24-emulator（仅可行性验证通过时执行） | 05:46:09 | 05:46:08 | skipped（`if` 条件不满足，设计内跳过，非必需检查） |

补充：Run 198（`c56527a`）同样为 `completed / success`（18 success + 1 skipped，05:11:13–05:28:43Z）；`c56527a` → `dbd5c6d` 仅修改 `scripts/staging.mjs` 与 `server/tests/staging-process-safety.test.mjs`，Run 200 在最终代码上完整验证了全部平台。

### 6.3 CI 与日志复核暴露并由根因修复的 7 项真实缺陷

| # | 现象与暴露 Run | 根因 | 修复（commit） | 修复后验证 |
|---|---|---|---|---|
| 1 | Run 193：Node 24/26、build-and-smoke 在 Linux 上 `篡改/损坏锁路径拒绝启动` → `Missing expected rejection` | `inspectPosixOwnership` 仅检查 `(mode & required) === required`，0644/0755 满足 0600/0700 的必需位被误判为安全 | `fda5095`：新增 `lockPermissionProblem(mode,isDir)`，要求权限位**恰好**为 0600（文件）/0700（目录），多余位组/其他位即拒绝；新增纯函数回归测试（含缺属主位与 undefined 不误报） | Run 194 起 Node 24/26、build-and-smoke 全部 success；本机 26/26 连续 3 次 |
| 2 | Run 193：docker-deploy-acceptance 全部展开步骤 PASS 但 `summary.ok=false` | 动态汇总谓词误用：`backupVerifiedBeforeChown` 取 `migrated.status/migrated.json`（`migrate` 已是解析对象）；`rollbackSuccessFaultOk`/`cleanupFailedFaultOk` 要求 `durableMarker===true`，而失败类故障的断言本来就是 `verified.durableMarker===false` | `065d630`：`backupVerifiedBeforeChown = migrate.status===0 && migrated.ok===true && migrated.verified?.backup===true && migrated.verified?.hashes===true`；两个谓词改为 `durableMarker===false` | Run 195/196/197 docker-deploy-acceptance 均 success |
| 3 | Run 194：docker 步骤 8b 旧卷迁移后新容器 `startup_preflight_refused INSTANCE_LOCK_INSECURE_PERMISSIONS`（权限位 750 必须 0700） | 验收种子构造 `docker cp ${container}:/app/data/.` 复制了运行中容器的 `.familyvault-instance.lock`（0700），迁移按非 root 目录统一成 0750；且真实运维中运行中卷带锁迁移本身就是冲突场景 | `6c42d96`：迁移脚本在 `preflight-marker` 后检测 `.familyvault-instance.lock` 即拒绝迁移（不改数据/不建锁/不建标记/不备份）；验收种子构造移除实例锁目录；新增 P0 回归测试（迁移安全 11 tests 10 pass 1 skip） | Run 195/196/197 docker-deploy-acceptance 均 success |
| 4 | Run 195：Node 24 T4 SIGKILL 后重启被拒 `INSTANCE_LOCK_HELD`“等待陈旧确认期间心跳被刷新（age=249ms < 250ms）” | `sleep(graceMs - age)` 的 `setTimeout` 可提前约 1ms 唤醒，`ageAfter < graceMs` 被误判为“心跳前进”；此外无界以单次睡眠结果判定陈旧 | `0dbeb0d`：改为有界 `while (now() - observedHeartbeat < graceMs)` 等待循环，按剩余时间切片并重新 `inspectExistingLock`：锁消失/被替换（nonce/acquiredAtMs 变化）→ 重走获取；心跳实际前进 → `LOCK_HELD`；超 `maxWait` → `LOCK_HELD`；记录无效 → 对应错误码 | Run 196/197 Node 24/26 均 success；本机 `single-instance-lock` 26/26 ×3 连续通过 |
| 5 | Run 196：`android-cookie-webview-acceptance (API 34)` 注册后原生桥不可见，8s 重试耗尽（同 Run API 26/36 Cookie 通过；Run 195 API 34 Cookie 通过，属偶发竞态） | `AcceptanceCookieBridge.install()`（`addJavascriptInterface`）在验收 `MainActivity.onCreate` 中 `super.onCreate()` **之后**执行；而 `BridgeActivity.onCreate` 已先 `setContentView` 再 `this.load()`，`load()` 内创建 `Bridge` 时立即 `webView.loadUrl(appUrl)`。WebView 113（API 34 镜像）偶发首个文档提交时未携带 JS 接口；SPA 全程不重建文档，故该次运行从注册到结束桥一直不可见，注册后的时间窗重试无法恢复；另有进程级 `AtomicBoolean INSTALLED` 使重建后的新 WebView 被误判为已安装 | `949b99c`：① 覆写 `load()`：`findViewById(com.getcapacitor.android.R.id.webview)` 先 `install(webView)` 再 `super.load()`，与 Capacitor 自身 `MessageHandler` 的“loadUrl 之前注册”顺序一致；`onCreate` 保留幂等保底。② `install` 安装状态改为按 WebView 实例的 `WeakHashMap`（同实例幂等、新实例必装）。③ Cookie 验收在注册前首屏即执行 `nativeInspect('启动首屏原生桥探活')` 并记录 `nativeBridgeStartupProbe`，不再只依赖注册后重试；缺失仍以明确错误失败。④ 新增单测断言注册顺序、实例幂等与首屏探测位置 | Run 197 `android-cookie-webview-acceptance (API 34)` success（WebView 113，`nativeBridgeStartupProbe.ok=true`，`gate.ok=true`）；同 Run API 26/36 Cookie 均 success；`android-build-acceptance` success（APK 标记检查通过） |

| 6 | Run 196 iOS 日志 04:57:03.494（`IOS_ACCEPTANCE_RESULT` 打印后 13ms）：`single-instance-lock` `heartbeat_failed` ENOENT（锁目录 `/var/folders/.../fv-r41-cookie-uWasoS/.familyvault-instance.lock` 已被删除，job 本身 success） | 测试拆除契约缺陷：`e2e/tls-test-server.mjs` `close()` 只关闭 HTTPS server 即 `rmSync` 数据目录，从不调用 `closeDatabase()`；Android Cookie 与主验收 `finally`（`rmSync(started.tmp/serverTmp)`）与迁移演练 `finally` 同样如此。违反本阶段“数据库未正常关闭前不释放锁/不删锁目录”约束，残留 1s 心跳定时器对已删除目录报 ENOENT（iOS 因拆除后仍写证据文件所以打出该日志） | `c56527a`：新增 `closeDatabaseAndReleaseLock()`（`closeDatabase` 返回非 ok 显式抛错）；`tls-test-server` 以 `openHttpsServers` 引用计数跟踪同进程共享 DB 单例的服务，最后一个关闭时才释放锁并统一清理延后目录；Android Cookie/主验收释放失败保留锁目录且门禁 `teardownOk=false`（exit 1）；演练 `finally` 先释放锁再删目录（同时消除 OBS-46-4）；新增 `test-server-lock-teardown-r46.test.mjs` | 本机新增测试 1/1 通过（验证 1.2s 内零 `heartbeat_failed`、双服务关闭不提前删活动锁）；服务端全量 425 tests / 423 pass / 0 fail / 2 skipped；本地迁移回滚演练 exit 0 且输出 `已释放实例锁`；CI Run 198 验证见 6.2 |
| 7 | Run 199 `windows-ntfs-recovery`（05:35:20–05:40:49）失败：`staging-process-safety.test.mjs:130` `正常 Staging 进程` 报 `staging 进程身份验证失败（identity-unreachable: 实例身份端点不可用: fetch failed）`（425 tests / 422 pass / 1 fail / 2 skipped）。同代码（`7936fc0` 相对 `c56527a` 仅文档差异）在 Run 198 NTFS 通过 | `staging.mjs` `verifyStagingProcess` 对回环 HMAC 身份端点只做一次 `fetchStagingIdentity(..., 1500ms)` 请求，`healthStaging`/`startStaging` 也只调用一次：在 Windows CI 并行 425 测试进程高负载下，单次 loopback 传输抖动/超时（`fetch failed`）即被当成身份不可达失败抛出。身份加密校验本身无误（进程始终存活、其他测试通过） | `dbd5c6d`：拆出 `verifyStagingProcessOnce`，导出 `verifyStagingProcess` 包装器——**仅当 `status==='identity-unreachable' && alive===true` 时**在默认 4000ms 总窗口（`options.identityRetryWindowMs` 可配）内以 ≤150ms 间隔重试，每次重新执行完整 OS 进程/CIM 创建时间/命令行校验并生成新 nonce，单次请求超时不超窗口剩余时间；`token-mismatch`/`pid-reused`/`entry-mismatch`/`identity-invalid` 等所有身份不符仍首次立即返回、零重试；`fetchStagingIdentity` 失败原因附带 `cause.code` | 新增专项测试：不可达端口在 900ms 窗口内重试后仍 `verified:false`（实测 ≥850ms 且 <4s），token 不匹配即使给 5000ms 窗口也 <2s 立即失败且不杀进程；本机 `staging-process-safety` 8/8 连续 3 次通过；全量服务端 426 tests / 424 pass / 0 fail / 2 skipped；Run 200 `windows-ntfs-recovery`（05:44:59–05:47:30）、Node 24/26、`build-and-smoke` 全部 success |

### 6.4 macOS / iOS 排队、取消与 Run 199 iOS 单次登录挂起如实记录

- 配置与权限事实：`.github/workflows/ci.yml` **没有配置 `concurrency` 块**，因此取消不是工作流并发策略导致；本次执行全程未取消任何 job（本机 PAT 对 `POST /actions/runs/{id}/cancel` 返回 403 无权限，亦未尝试绕过）。
- 对全部被取消 job 的 GitHub Check Run annotations 逐一核对，原因完全一致：
  - `failure`：`The job was not acquired by Runner of type hosted even after multiple attempts`
  - `notice`：`Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.`
  已核实 job：Run 193 `162249425608`、Run 194 `162251043162`、Run 194 `162251043320`、Run 197 `162259355862`。均为排队约 15 分钟（如 Run 197 04:50:35→05:05:36，15m01s）未分配到托管 macOS arm64 runner 后由 GitHub 侧取消（`steps: []`、`runner_name: null`），属于基础设施容量约束，不是代码失败，也不是人为制造绿灯而取消。
- 各 Run 的 macOS / iOS Job 实际情况：
  - Run 193：iOS 排队后于 04:45:20 被取消（上述同一注解）；macOS Chromium/WebKit 未完成运行。
  - Run 194：iOS 与 macOS Chromium 被取消（同一注解）；macOS WebKit 04:39:13 启动并 success。
  - Run 195：iOS **04:42:05–04:52:48 success**；macOS Chromium 04:48:08–04:49:03 success；macOS WebKit 04:45:23–04:46:30 success。
  - Run 196：iOS 04:37:03 入队、04:47:08 分配 runner、04:47:08–04:57:42 **success**（job `162253682725`，iPhone 17 / iOS 26.5，`IOS_ACCEPTANCE_RESULT.ok=true`；产物 `18116227026`；拆除后 04:57:03.494 的一次 `heartbeat_failed` 已在 `c56527a` 根因修复，见 6.3 第 6 项）。macOS Chromium 04:40:55–04:42:05 success；macOS WebKit 04:47:05–04:48:04 success。
  - Run 197：macOS Chromium 04:51:17–04:52:16 success；macOS WebKit 04:51:35–04:52:13 success；iOS 04:50:35 入队、05:05:36 容量取消（未执行任何步骤）。
  - Run 198：macOS Chromium 05:11:15–05:12:14 success；macOS WebKit 05:11:16–05:12:13 success；iOS 05:11:13 入队、05:21:16 启动、05:21:16–05:28:42 **success**（job `162268100120`，0 次 `heartbeat_failed`，输出“已释放实例锁”）。
  - Run 199：macOS Chromium 05:35:21–05:36:23 success；macOS WebKit 05:45:22–05:46:07 success；iOS 05:35:18 入队、05:45:22 分配 runner、05:45:22–05:54:27 **failure**（job `162278420569`）。
  - Run 200（最终代码）：macOS WebKit 05:44:59–05:45:52 success；macOS Chromium 05:55:00–05:55:57 success；iOS 05:44:57 入队、05:55:00 分配 runner、05:55:00–06:01:59 **success**（job `162282520911`，iPhone 17 / iOS 26.5，`IOS_ACCEPTANCE_RESULT={"ok":true`，日志 0 次 `heartbeat_failed`/`lock_release_failed`，正常输出 `已释放实例锁`；日志存档 `r46-run200-ios.log`）。

**Run 199 iOS 单次失败根因分析（不掩盖、不改标准、不修改 iOS 代码放宽重试）**：
- 现象：login 阶段在 30s 内未离开 `/login`（`href=https://localhost:3101/login ready=complete`，steps 仅到 `entry-settled`(05:52:48.481)、`login-form-filled`(05:52:48.560)、`login-submitted`(05:52:48.564)）。任务门禁如实判失败并以 exit code 1 结束。
- 证据（产物 `18117299738`，已下载至 `r46-run199-ios-art/`）：
  1. 前置 Node 侧直连服务端的 17 个 HTTPS 请求（register/logout/login/me 与 CSRF/Origin 边界）全部完成并返回预期状态（200/403），说明服务端进程本身健康。
  2. 该模拟器实例负载偏高：App `launchedAtMs` 为 05:52:08.258，`entry-settled` 到 05:52:48.481 才就绪（约 40 秒）；原生 `getAllCookies` 单次耗时 3,941ms；模拟器日志在 05:52:48.74 集中出现虚拟键盘 haptic 资源错误与 `AVSystemController` 分配失败重试。
  3. 登录提交后，宿主机 HTTPS server 的 `prependListener('request')` 在 **05:52:49.031** 收到了 `POST /api/auth/login` 请求头并 push 了记录，但直至 65 秒之后采集证据（05:53:54 前）该条记录**始终没有 `status`**——即 `res.on('finish')` 从未触发，该 HTTP 请求未完成响应，也未产生对应 `Set-Cookie`。同进程随后仍能正常执行 `closeDatabase()` 并在 05:53:36.756 正常打印 `已释放实例锁` 退出。
- 结论与边界：证据指向**模拟器侧该次 POST 请求体/HTTP 流在高负载下停滞未完成**（请求头已到达 Node 服务，而请求/响应未完成）；由于同一份 iOS 验收脚本与客户端代码在 Run 198（`c56527a`）和最终代码 `dbd5c6d` 的 Run 200 均完整通过（含 iOS UI 登录、重启恢复与登出全链路），我们**没有为其修改生产代码或放宽 30s 门禁**，而是如实保留该失败记录，并登记为观察项 **OBS-46-5** 供 R47 在测试服务侧增加“请求体未读完超时诊断”工具化观测（仅增强诊断，不放宽断言）。

## 7. 依赖安全状态（报告⑧）

- **门禁实跑（本机 2026-12-29，`node scripts/dependency-security-gate.mjs`，日志 `../r45-evidence/r46-deps-gate.log`）**：
  - `npm audit`（全部依赖）：`critical=0 high=0 moderate=0 low=0 total=0`；
  - server 生产依赖闭包：`packages=107 installScripts=0 critical=0 high=0`；
  - 处置记录：`total=26 fixed=19 mitigated=0 accepted=7`；
  - `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`。
- **锁文件结构化复核（`package-lock.json`，本轮未修改）**：`lockfileVersion=3`、`packageCount=795`；外部包 `resolved` 主机仅 `registry.npmjs.org`；`missingIntegrity=2` 均为 workspace 本地链接（`node_modules/familyvault-client`→`client`、`node_modules/familyvault-server`→`server`，`link:true`），全部外部 tarball 均有 integrity。文件内出现的 github/opencollective/patreon/tidelift 等主机来自包元数据 funding 字段，不是下载地址（`resolvedHosts` 仅为 registry.npmjs.org）。
- **7 项 `plist` High（`GHSA-rwwr-mcmf-whxp`）**：锁文件实际安装版本 `plist@3.1.1`、`simple-plist@1.3.1`、`xcode@4.0.0`、`native-run@2.1.0`、`@capacitor/cli@9.2.0`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13`；依赖链与上游约束见第 5.2 节。维持 `accepted`，不把 `npm audit total=0` 解读为已修复，不强制 override 不兼容的 ESM 主版本；仅构建/开发机工具链，不进入 server 生产闭包与 APK / iOS 运行时产物。
- **本轮依赖变更**：无。未升级/降级/新增/删除任何依赖，未修改 `package.json` / `package-lock.json` / overrides / `dependency-dispositions.json`；`docs/security/DEPENDENCY_SECURITY.md` 追加第 12 节记录本次复核（历史章节保留为当时状态）。
- **残余风险**：`plist` 工具链 DoS 风险维持（构建/开发机解析不受信 plist 输入）；`npm audit` 依赖 registry advisories 在线数据，CI 网络不可达时门禁 fail-closed。
## 8. 是否具备进入正式发布最终验收的条件（报告⑩）

### 8.1 结论

**具备进入正式发布最终验收的条件**。最终代码 HEAD `dbd5c6d4ab317f62d5532247367e12a3d9cee5b0` 的完整跨平台 CI（Run 200，`52458830760`）结果为 **`completed / success`（18 success + 1 skipped，0 failure，0 cancelled）**，API 26 连续 7 次独立真实验收通过。以下结论严格区分“代码已修复”“真实 CI 已通过”“仍为观察项/残余边界”：

1. **任务一（API 26 SystemUI 竞态）**：根因消除（零 SystemUI `force-stop`、零 `pm disable-user/enable`、基于 `SystemUIService`/`KeyguardService` 实际绑定的状态机、PID 复用/崩溃循环/服务未绑定/重启中分别判定、恢复失败明确失败）。API 26 在 Run 193/195/196/197/198/199/200 共 **7 次独立运行全部通过**，每次 22/22、`optionalWhitelist=[]`、`restoreOk=true`，已下载的 logcat 中 `Force stopping com.android.systemui` 均为 0。
2. **任务二（SQLite 单实例互斥）**：进程级独占锁在数据库初始化前获取；无法获锁拒绝启动；属主身份可验证；不因 PID 消失自动删锁；陈旧锁需死亡证明 + 宽限期 + 原子改名接管（tombstone 校验 nonce/pid/acquiredAtMs）；未正常关闭数据库不释放锁，测试/演练拆除路径亦在 `c56527a` 后遵守同一纪律；释放失败明确报告且进程非零退出/门禁失败；不支持的共享文件系统拒绝。26 tests 连续 3 次 26/26 通过；全量服务端 **426 tests / 424 pass / 2 skipped（Windows 平台条件跳过）/ 0 fail**。
3. **任务三（剩余 84 个 C 档审计）**：84/84 全部完成结构化扫描与逐文件登记（路径、阅读/扫描范围、主要风险、验证方式、未验证内容），不把测试通过等同审计完成；核实与登记 P3-9、P3-10 及 OBS-46-1～5（其中 OBS-46-3 核实为 workspace 正常链接无风险，OBS-46-4 已在本阶段修复）。
4. **任务四（P3 与 plist）**：P3-1～P3-7 均已实现并有针对性测试，Docker/iOS/Android/Windows 真实路径均由 CI 验证（含 P3-5 Windows CIM + 传输重试在 Run 200 NTFS 通过、P3-4 iOS 环境隔离在 Run 195/196/198/200 通过、P3-1/P3-2 Docker 在 Run 196–200 连续通过）；7 项 `plist` High **维持 accepted**，逐项记录真实版本与上游约束，不伪称已修复。
5. **任务五（完整跨平台 CI）**：最终代码 `dbd5c6d` 的 Run 200 全部必需 Job 真实运行通过（含 Android API 26/34/36 与 Cookie API 26/34/36、Node 24/26、Windows NTFS、Docker、Cookie E2E/multipart/SW/CSRF/多标签页/迁移回滚、Release 签名与验收桥隔离门禁、依赖安全门禁、Windows/macOS Chromium、macOS WebKit、iOS WKWebView）。唯一 `skipped` 是工作流中设计为仅特定条件执行的 `android-api24-emulator`（可行性构建 Job success，该 job 的 `if` 条件按设计不执行模拟器）。历史 Run 193–199 的所有失败、容量取消与跳过已在 §6 逐项记录并闭环（Run 199 iOS 单次未复现登录请求挂起登记为 OBS-46-5）。
6. **依赖安全**：`npm audit` 全范围与生产依赖闭包 `total=0`，门禁 `ok=true, errors=0, warnings=0`；26 条处置 = 19 fixed + 7 accepted（`plist` 工具链）。

不构成“绿灯假象”的说明：本阶段 Run 193–200 中出现的全部失败、取消、跳过均在 §6 逐项如实记录；7 项代码/拆除契约缺陷均以根因修复并新增回归测试；未通过取消必需 Job、降低超时、删减测试或失败后重跑至通过来换取绿灯（Run 199 的 NTFS 失败修代码后在新提交 Run 200 验证，未在原 commit 重跑；Run 199 的 iOS 登录挂起未改标准，如实保留失败证据并登记观察项）。

### 8.2 最终交付清单

- **最新 HEAD SHA**：
  - 最终代码 HEAD：`dbd5c6d4ab317f62d5532247367e12a3d9cee5b0`（`dbd5c6d`，`fix/family-switch-data-leak`）。
  - 分支最终 HEAD（文档提交）：本报告与 `DEPENDENCY_SECURITY.md` 的收尾文档提交（`git log -1 --format=%H`；相对 `dbd5c6d` 仅修改 `docs/security/` 下 2 个文件，代码零差异）。
- **所有修改文件**（相对 R46 起点 `3919c93~1` 至最终文档提交共 **28 个文件**，其中含本报告新增与依赖安全文档更新）：
  - 服务端实现（5）：`server/src/utils/singleInstanceLock.js`（新增，1,049 行）、`server/src/models/database.js`、`server/src/app.js`、`server/src/utils/runtimeDataGate.js`、`server/src/scripts/backfill-media-hashes.js`
  - 部署与配置（2）：`Dockerfile`、`docker-compose.yml`
  - 验收、迁移、构建与运维脚本（8）：`scripts/android-emulator-acceptance.mjs`、`scripts/docker-acceptance.mjs`、`scripts/docker-volume-migrate.mjs`、`scripts/ios-cookie-acceptance.mjs`、`scripts/migration-rollback-drill-r41.mjs`、`scripts/staging.mjs`、`scripts/verify-client-build.mjs`、`e2e/tls-test-server.mjs`
  - Android 验收桥源码（2，仅 `src/acceptanceBridge` 验收源集，正式构建 `src/standardBridge` 不含测试桥）：`client/android/app/src/acceptanceBridge/java/com/familyvault/app/MainActivity.java`、`client/android/app/src/acceptanceBridge/java/com/familyvault/app/AcceptanceCookieBridge.java`
  - 测试（8）：`server/tests/single-instance-lock.test.mjs`（新增，1,265 行，26 tests）、`server/tests/android-emulator-acceptance.test.mjs`（30 tests）、`server/tests/test-server-lock-teardown-r46.test.mjs`（新增）、`server/tests/staging-process-safety.test.mjs`（8 tests）、`server/tests/deployment-single-instance-r35.test.mjs`、`server/tests/docker-acceptance-summary-r46.test.mjs`（新增）、`server/tests/docker-volume-migration-safety.test.mjs`、`server/tests/verify-client-build-thresholds-r46.test.mjs`（新增）
  - 文档（3）：`docs/RELEASE_OPERATIONS_RUNBOOK.md`、`docs/security/DEPENDENCY_SECURITY.md`（追加第 12 节）、`docs/security/FINAL_RELEASE_SECURITY_AUDIT_R46.md`（新增，本报告）
  - 合计：5 + 2 + 8 + 2 + 8 + 3 = **28 个文件**。
- **Android API 26 修复证据**：§1（根因、修复前后对比、状态机与任务书 7 条逐条对应）、§2（探针/判据/竞态回归单测/7 次真实运行证据）；产物 `../r45-evidence/r46-run193-api26-art/`、`r46-run196-api26-art/`、`r46-run197-api26-art/`、`r46-run198-api26-art/`、`r46-run199-api26-art/`、`r46-run200-api26-art/`。
- **API 26 两次（实际 7 次）独立真实验收结果**：Run 193（`3919c93`）、Run 195（`6c42d96`）、Run 196（`0dbeb0d`）、Run 197（`949b99c`）、Run 198（`c56527a`）、Run 199（`7936fc0`）、Run 200（`dbd5c6d`）全部通过，每次 22/22、`gate.ok=true`、`optionalWhitelist=[]`、`restoreOk=true`（详见 §2.4）。
- **SQLite 单实例互斥实现及故障测试**：§3（方案比较与三处收紧、架构、13 项威胁模型、T1–T11 故障注入结果）、`singleInstanceLock.js`、`single-instance-lock.test.mjs`（26 tests，连续 3 次 26/26，`locktest-final-1/2/3.log`）、拆除契约测试 `test-server-lock-teardown-r46.test.mjs`、全量服务端 `server-tests-all-r46-final5.log`（426/424/2 skipped/0 fail）。
- **剩余 84 个 C 档审计清单**：§4.3（84 行逐文件表）与 §4.4（新发现与处置）。
- **最新完整 CI 结果**：§6（Run 193–200 逐 Run 表、最终代码 Run 200 全 19 项逐 Job 表、7 项根因修复表、macOS/iOS 排队与取消注解及 Run 199 iOS 单次挂起分析）。
- **依赖安全**：§7（门禁输出、锁文件结构、7 项 `plist` accepted 依据与残余风险）。
- **剩余风险与未验证项（如实列出）**：
  1. **macOS arm64 托管 runner 容量波动**：本阶段多次出现排队 >10 分钟或 15 分钟未分配 runner 被取消（Run 193/194/197 iOS 等）；最终代码 Run 200 的 macOS 与 iOS Job 均已真实运行通过。该容量约束属 GitHub 托管基础设施，非代码可控。
  2. **iOS 覆盖边界**：实测模拟器为 **iOS 26.5**（iPhone 17），runner 未安装 iOS 16 运行时（`ios16Status:"runtime-unavailable-on-runner"`，`deploymentTarget` 仍为 16.0 未上调）；无真机验证（`physicalDeviceVerified:false`）；`bundledLocalMode`（`capacitor://localhost` 本地打包源）未在模拟器实测，其 Origin/CSRF 合同仅由服务端测试覆盖；`rejectUnauthorized:false` 仅用于 localhost 自签名测试服务。另 **OBS-46-5**（Run 199 iOS 单次 POST 请求未完成挂起导致 login 30s 超时，未复现于 Run 198/200，未改标准）保留观察。
  3. **7 项 `plist` High 维持 accepted**：均位于构建/CLI/开发工具链，上游未发布兼容修复；不进入 server 生产闭包（107 包）与移动端运行时。
  4. **本机与 CI 环境差异**：本机为 Windows + Node v22.23.4；全量服务端 2 项 skipped 为 Linux/POSIX 条件测试（POSIX `O_NOFOLLOW` 符号链接迁移与 Linux entrypoint 开关），已在 CI Linux Node 24/26 中运行通过。Docker、Android、iOS、macOS 真实运行均以 CI 为准。
  5. **仅 CI 执行验证的 P3 项**：P3-4（iOS 子进程环境变量隔离）本机无法运行 macOS/Xcode，由 CI iOS Job 验证通过；P3-5 Linux 分支未改动且 Linux CI 通过，win32 分支本机与 CI Windows NTFS 均通过；P3-7 本机单测覆盖 + CI Android 构建与验收验证通过。
  6. **剩余未修复观察项**：P3-9（`gradle-wrapper.properties` 缺 `distributionSha256Sum`）、P3-10（`settings.gradle` 阿里云镜像优先于官方仓库）、OBS-46-1（`android-api24-feasibility.mjs` 无 P3-7 式覆盖日志，仅在受控独立工作树运行）、OBS-46-2（`TOKEN_STORAGE_THREAT_MODEL.md` 等历史文档对 `client/ios` 的过时“无”陈述，保留历史原文不改写）、OBS-46-5（见上）。OBS-46-3 已核实无风险，OBS-46-4 已修复。
  7. **验收桥与测试 CA 隔离**：Cookie/权限等测试桥仅注入 `-PfvAcceptanceCookieBridge=true` 的 Debug 验收构建；Gradle 配置期 + 任务图期双重拒绝 Release 构建启用（Run 200 `android-build-acceptance` 含反向验证通过）。正式发布前仍须按既有门禁复核 Release APK/AAB 不含 `__fvNativeCookieBridge` 标记。

- **第四十七阶段（R47）建议**：
  1. 复核本报告、最终文档提交相对 `dbd5c6d` 的零代码差异证明，以及 Run 200（`completed/success`）与文档提交触发的 CI 状态，确认后冻结发布候选；按正式流程决定 PR #2 审查与合并（合并前在 main 上重跑完整 CI 作为发布基线）。
  2. 处理剩余观察项：P3-9 固定 `distributionSha256Sum`；P3-10 调整 Gradle 仓库顺序/镜像信任策略；OBS-46-1 复用 P3-7 覆盖日志机制；OBS-46-2 在现行安全文档（非历史快照）更新 `client/ios` 现状；OBS-46-5 为测试 HTTPS 服务增加“请求头到达后 body 读取/响应超时”诊断日志（不改 30s 门禁）。
  3. 若需宣称 iOS 16 最低系统兼容或本地打包模式 Cookie 可用，补充 iOS 16 模拟器运行时与 `bundledLocalMode` 实测，以及 iOS 真机抽查。
  4. 发布与回滚前严格执行 `docs/RELEASE_OPERATIONS_RUNBOOK.md` 第 14/26.3/27.3/34 节：`stop_grace_period: 10s`、先正常关闭数据库再释放实例锁、迁移前确认无 `.familyvault-instance.lock`、不支持共享文件系统上禁止多实例/单实例误配；并复核 Release 产物无测试桥标记。
  5. 跟踪上游 `plist` 安全修复版本，具备兼容条件后升级并关闭剩余 7 条 accepted 处置。

完成后按要求停止：本阶段**未合并 PR #2、未修改 main、未部署生产**，全部交付物留在分支 `fix/family-switch-data-leak` 等待 ChatGPT 独立复核。

