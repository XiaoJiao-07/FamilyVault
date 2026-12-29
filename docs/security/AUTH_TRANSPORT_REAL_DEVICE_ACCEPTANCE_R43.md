# FamilyVault 第四十三阶段：跨平台真机认证验收与认证发布条件收尾报告

执行分支：`fix/family-switch-data-leak`；基线 HEAD：`89958e7d6a2172bcc3b42027ba8baf516dcf8763`（第四十二阶段报告提交）；本阶段代码与测试提交：`292c0cce8f7931bdf99fcd83baa4463062dc4bad`（分支已推送，PR #2 未合并）；本报告文档随后单独提交，不改变代码与 CI 代码验收对象（代码验收对应 `292c0cc` 的 CI Run #185）。  
范围：第四十二阶段 CI 状态收尾、iOS 真机验收尝试与边界声明、iOS 来源形态区分与合同验证、最低 iOS 版本兼容性探测、客户端认证异常恢复新增测试、全量回归与 Release 验收桥隔离复核。  
严格限制遵守：未修改 `main`、未合并 PR #2、未部署生产、未启用生产 Cookie 模式（生产 `AUTH_TRANSPORT` 仍默认 `bearer`，`AUTH_COOKIE_ROLLOUT_ACCEPTED` 未开启）、未操作真实用户数据/真实备份、未更换 SQLite、未引入 Redis、未删除既有测试或降低任何安全门禁/断言/成功条件、未将模拟器结果冒充真机结果、未未经评估提高最低 iOS 版本、未擅自扩大生产 Origin 白名单。

**结论速览**

| 验收项 | 结论 | 依据 |
|---|---|---|
| iOS 真机认证验收（任务二） | **未验证** | 无实体 iOS 设备接入（CI 仅 macOS runner + iOS Simulator；Windows 本机无 xcrun）；证据显式 `physicalDevice.verified=false` |
| iOS 最低版本（iOS 16）兼容（任务四） | **未验证** | CI runner 仅安装 iOS 26.5 / 26.4.1 / 26.2 运行时，无 iOS 16.x（`ios16Status=runtime-unavailable-on-runner`）；未执行、未声称通过；部署目标保持 `16.0` 未提高 |
| iOS 最新版本（iOS 26.5 模拟器） | **通过（37/37）** | Run #185 job `161610063804`，Artifact `18036291247` |
| 来源形态 A：远程 HTTPS `server.url`（当前发布形态） | **模拟器隔离等价来源实测通过 + 服务端合同通过** | iOS 模拟器 HTTPS 源 37/37；服务端生产等价环境合同测试 4 项全过 |
| 来源形态 B：本地打包资源（`capacitor://localhost`） | **仅服务端合同测试通过；WKWebView 实测未执行** | 证据 `bundledLocalMode.tested=false, verified=false`；不声称可用 |
| 客户端认证异常恢复（任务五） | **新增 8 项测试全部通过**（客户端单测 4 + Playwright E2E 4） | 本机与 CI `cookie-e2e-and-migration` 均通过 |
| Android API 26 / 34 / 36 | Cookie WebView 三项均通过；Bearer 功能验收 API 34/36 通过，API 26 前三次尝试环境时序失败、第 4 次尝试 22/22 通过（见 §7） | Run #185 各 job 与日志 |
| 最新 HEAD 完整 CI 状态 | **success**（Run #185 最终 attempt 4：19 个 job = 18 success + 1 门控 skipped） | 见 §8 |
| Release 验收桥隔离（iOS + Android） | **满足** | iOS：验收 101 文件 6 命中 / Debug 101 文件 0 命中 / Release 99 文件 0 命中；Android：Debug/Release APK/AAB 零命中 |
| 进入生产灰度条件（任务七 §10） | **不具备** | 真机、iOS 16、本地打包源、原生 Safari、长期持久化、客户端版本渗透率、预发灰度演练缺口未闭合；生产保持 `bearer` |

---

## 1. 最新 HEAD SHA

| 项 | 值 |
|---|---|
| 分支 | `fix/family-switch-data-leak`（PR #2，未合并；`main` 未改动） |
| 基线 HEAD（R42 报告提交） | `89958e7d6a2172bcc3b42027ba8baf516dcf8763` |
| 本阶段代码与测试提交（最新代码 HEAD） | `292c0cce8f7931bdf99fcd83baa4463062dc4bad` |
| 提交说明 | `test(auth): 第四十三阶段 Cookie 异常恢复回归、来源形态合同测试与 iOS 最低版本运行时探测` |
| 变更规模 | 7 个文件，+897 / −7 行 |
| 代码验收 CI | Run #185（`52259641546`），trigger `292c0cc`，详情见 §8 |
| 本报告文档提交 | 在本报告提交后新增一个仅含文档的提交（不改变代码验收对象；其 SHA 以分支最新提交为准） |

---

## 2. 修改文件清单

### 2.1 代码与测试（提交 `292c0cc`）

| 文件 | 变更 | 说明 |
|---|---|---|
| `client/src/utils/api.js` | +12 | 新增 `clearTransportMetadataIfFullyCleared(cleared)`：Cookie 模式 401 / 认证检查失败且本地会话**完整清理**（`cleared.ok === true`）时，同步清理非凭据传输元数据（传输标记、CSRF 令牌、CSRF Cookie 名称），避免 Cookie 被系统清理后残留旧 CSRF/传输元数据；若清理不完整（隔离阻断 `ok !== true`）则保留元数据，供阻断恢复路径撤销旧会话。调用点：响应拦截器 401 分支 `clearSession('unauthorized')` 之后；`checkAuth` 401 分支 `error.__sessionCleared \|\| clearSession('unauthorized')` 之后；`checkAuth` `auth-check-failed` 分支 `clearSession('auth-check-failed')` 之后。不改变任何认证协议、不改变 Bearer 路径、不改变 token 存储。 |
| `client/tests/auth-transport-r40.test.mjs` | +207 | 测试服务新增 `state.offline`（请求即销毁 socket 模拟离线）与 `state.meGate`（可挂起 `/api/auth/me` 响应）；新增测试 8–11（共 11 项）：Cookie 被系统清理、多标签页/多 WebView 迟到 401 不误清、账号切换数据隔离、网络中断/恢复/后台唤醒。 |
| `e2e/auth-recovery-cookie-r43.test.mjs` | 新建 245 | Playwright Chromium 真实浏览器 E2E 4 项：系统清理 Cookie 后回登录页且无 401 循环（含 `visibilitychange` 唤醒路径）、账号切换数据隔离、离线不误清与恢复、后台会话撤销后唤醒回登录页且无循环。 |
| `e2e/auth-recovery-cookie-r43` 的 CI 接入 | （见下） | `.github/workflows/ci.yml` 的 `cookie-e2e-and-migration` job 在 CSRF 轮换与迁移回滚演练之间新增步骤运行该 E2E。 |
| `server/tests/auth-source-modes-r43.test.mjs` | 新建 288 | 来源形态合同测试 4 项：静态边界（生产 `server.url`、白名单常量、默认 `bearer`、部署目标 `16.0`）、形态 A 远程 HTTPS 生产等价环境、形态 B 本地打包源与非法来源拒绝、两种形态共用同一 `resolveTrustedOrigins` 事实源且无通配。 |
| `scripts/ios-cookie-acceptance.mjs` | +94 | 新增纯函数 `parseDeploymentTarget`、`evaluateRuntimeCompatibility`；验收运行时探测 `xcrun simctl list runtimes -j` / `xcrun simctl list devices available -j`，证据写入 `runtimeCompatibility`、`sourceModes`（含 `bundledLocalMode.tested=false, verified=false`）与 `ios-runtime-compatibility.json`；控制台摘要同步输出。 |
| `server/tests/ios-cookie-acceptance.test.mjs` | +55 | 新增最低 iOS 版本探测单测（仅有 iOS 18.5/26.5 时判定无 iOS 16 且 `ios16Status='runtime-unavailable-on-runner'`；注入 iOS 16.4 + iPhone 时 `ios16RuntimeAvailable=true` 但 `ios16Verified=false`）；静态断言脚本含 `xcrun simctl list runtimes -j` 探测与 `bundledLocalMode` 未实测标记、`pageOrigin: 'capacitor://localhost'`、`tested: false`；pbxproj 部署目标 `16.0`。 |
| `.github/workflows/ci.yml` | +3 | `cookie-e2e-and-migration` 新增步骤「Cookie 模式认证异常恢复（系统清理 Cookie/后台唤醒/账号切换数据隔离/离线恢复/无 401 循环）」：`node --test e2e/auth-recovery-cookie-r43.test.mjs`。 |

### 2.2 本阶段新增文档（单独提交）

| 文件 | 说明 |
|---|---|
| `docs/security/AUTH_TRANSPORT_REAL_DEVICE_ACCEPTANCE_R43.md` | 本报告（任务七） |

### 2.3 明确未修改的关键项

- `server/` 认证核心（`authTransport.js`、`httpPolicy.js`、`middleware/auth.js` 等）**零修改**；生产默认 `AUTH_TRANSPORT=bearer`、`AUTH_COOKIE_ROLLOUT_ACCEPTED` 门禁不变。
- `client/capacitor.config.ts` **未修改**：生产默认 `server.url = 'https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY'`、`cleartext: false`；`CAPACITOR_SERVER_URL` 仅用于验收覆盖。
- `client/ios/`（`project.pbxproj` 的 `IPHONEOS_DEPLOYMENT_TARGET = 16.0`、`Info.plist`、`Package.swift`、验收桥源码与条件）**未修改**；最低 iOS 版本未提高。
- 未新增/放宽任何 Origin 白名单：`DEFAULT_MOBILE_ORIGINS = ['https://localhost', 'capacitor://localhost']`、`TRUSTED_CUSTOM_SCHEME_ORIGINS = ['capacitor://localhost']` 保持原值（由静态测试断言）。
- 未删除任何既有测试，未降低任何断言、超时阈值的安全相关要求或成功条件。

---

## 3. iOS 真机验收证据（任务二）：未验证

**结论：iOS 真机验收未执行，状态为「未验证」。** 本阶段无实体 iOS 设备接入（CI 仅提供 GitHub Hosted `macos-latest` runner 与 Xcode iOS Simulator；执行环境 Windows 本机无 Xcode/xcrun 与实体设备）。按任务书要求，**未以模拟器结果冒充或替代真机结果**。

### 3.1 真机不可用的客观证据

| 证据 | 内容 |
|---|---|
| CI 证据字段 | Run #185 iOS 验收证据 `ios-acceptance-result.json`：`physicalDevice = { verified: false, reason: "CI 仅提供 macOS runner + Xcode iOS Simulator，没有可用 iOS 真机设备；未在真机上执行，不以模拟器结果冒充真机结果" }`（`ios-webview-evidence.json` 同字段）。 |
| Windows 本机尝试 | `node scripts/ios-cookie-acceptance.mjs --run` 在 Windows 主机执行直接拒绝：`iOS 模拟器验收仅支持 macOS + Xcode + iOS Simulator（当前平台 win32）`；`xcrun` 在 Windows 不可用（日志留存：`r43-evidence/windows-ios-run-attempt.log`）。 |
| 设备清单 | 无 `xcrun xctrace list devices` 级别真机连接能力；CI 运行日志与 `physicalDevice` 字段一致，未发现任何真机 UDID/设备型号记录。 |

### 3.2 任务二逐项真机要求与状态

| 真机验收项 | 真机状态 | 模拟器对应覆盖（仅供参考，不替代真机） |
|---|---|---|
| 首次启动真实 UI 登录 | **未验证** | 通过：首次启动 `app-launch` 快照无 Cookie → 欢迎页/登录页真实填表提交 → 首页显示 `当前用户：IosUser`（iOS 26.5 模拟器） |
| `HttpOnly / Secure / SameSite=Lax` Cookie | **未验证** | 通过：服务端 Set-Cookie 与 `WKHTTPCookieStore` 快照双向断言（会话 `HttpOnly=true, Secure=true, SameSite=Lax, Path=/, Domain 缺省, Max-Age=604800`；CSRF `HttpOnly=false`；`document.cookie` 仅见 CSRF） |
| 退出 App（切后台）后恢复 | **未验证** | 部分覆盖：以 `simctl terminate` 强杀 + 重启恢复替代（非真机后台挂起/恢复） |
| 强杀后恢复 | **未验证** | 通过：连续两次强杀重启自动恢复、`/api/auth/me` 200、无 `/api/auth/login` |
| 主动退出清除 | **未验证** | 通过：真实点击退出 → `POST /api/auth/logout` 200 → `getAllCookies` 完成回调确认两 Cookie `present=false` |
| 退出后强杀重启不恢复 | **未验证** | 通过：第四次启动停留 `/login`，`app-launch` 与重启后快照均无 Cookie，无 `/api/auth/me` 200 |
| 旧 Cookie 重放 401 | **未验证** | 通过：退出后原生 `URLSession(ephemeral)` 仅携带旧 `__Host-fv_session` 重放 `/api/auth/me` → 401（服务端日志确认收到该 Cookie、无 CSRF/Bearer） |
| CSRF / Origin / Session Tag / 多账号切换 | **未验证** | 服务端安全边界复核通过（CSRF 缺/错 403、跨 Origin 403、旧 Session-Tag 退出不撤销新会话、跨账号互不影响）；多标签页/多账号切换由跨平台 Playwright E2E（Chromium）覆盖，非 iOS 真机 |

### 3.3 真机验收补做所需条件（未完成，不得视为已验收）

需实体 iPhone/iPad（至少覆盖当前主力 iOS 版本，建议同时覆盖最低支持版本设备）连接 macOS 主机或自托管真机 runner，执行同一生命周期断言并补齐：设备型号、iOS 版本、实际操作步骤、服务端请求日志与 `auth_sessions` 证据。在该证据产生前，本报告及后续任何发布决策中对 iOS 的结论**限定为模拟器范围**。

---

## 4. iOS 16 与最新版本兼容结果（任务四）

### 4.1 最低部署版本

| 项 | 值 | 证据 |
|---|---|---|
| 最低 iOS 版本 | **16.0**（本阶段未提高） | `client/ios/App/App.xcodeproj/project.pbxproj`：`IPHONEOS_DEPLOYMENT_TARGET = 16.0;`（静态单测断言）；`evaluateRuntimeCompatibility` 输出 `deploymentTarget="16.0", deploymentTargetRaised=false` |
| SDK 约束 | `@capacitor/ios@9.2.0` 声明 `platforms: [.iOS(.v16)]` | `client/ios/App/CapApp-SPM/Package.swift`（R42 已核） |

### 4.2 最新 iOS 版本实测（iOS 26.5 模拟器）

| 项 | 结果 |
|---|---|
| 运行时 | `com.apple.CoreSimulator.SimRuntime.iOS-26-5`（iOS 26.5），iPhone 17，UDID `2842ADE0-EA39-4B18-B79F-3874B9EB5ECE` |
| 工具链 | Xcode 26.6（Build 17F113），Node v24.24.0，GitHub Actions `macos-latest` |
| 结果 | `ok=true`，**37/37 检查 pass**（0 fail），`artifactScan={ok:true, filesScanned:19, hits:[]}` |
| 阶段进程 | `login` pid 7207（launchCounter 1）→ `restore-1` pid 10820（2）→ `restore-2-logout` pid 11646（3）→ `post-logout` pid 13076（4），四个独立进程 |
| 重放与撤销 | 旧 Cookie 原生重放 401（SHA-256 与登录快照一致）；`iosuser` 2/2 会话 revoked（active 0，`revoke_reason='logout'` 2 条，last_revoked_at 2026-12-28T09:01:33.152Z）；`iosguard` 2/2 revoked |
| 来源 | 远程 HTTPS 隔离等价来源 `https://localhost:3101`（与生产 `server.url` 同属 HTTPS 源形态，见 §5） |

### 4.3 iOS 16 兼容性探测结果：未验证

验收脚本在发出证据前执行真实探测（Run #185 的 `ios-runtime-compatibility.json`）：

| 字段 | 实测值 |
|---|---|
| `probeCommand` / `probeExitStatus` | `xcrun simctl list runtimes -j` / `0` |
| `installedIosRuntimeCount` | 3 |
| `installedRuntimes` | `iOS 26.5`、`iOS 26.4`（26.4.1）、`iOS 26.2` |
| `latestRuntime` | `com.apple.CoreSimulator.SimRuntime.iOS-26-5`（iOS 26.5） |
| `ios16RuntimeAvailable` | **false** |
| `ios16Runtime` / `ios16DeviceCount` | `null` / `0` |
| `ios16Attempted` / `ios16Verified` | `false` / **false** |
| `ios16Status` | **`runtime-unavailable-on-runner`** |
| `reason` | runner 未安装 iOS 16.x 模拟器运行时；无法在 iOS 16 模拟器上执行，最低版本兼容性保持未验证（不提高最低部署版本） |

补充说明：
1. **iOS 16 模拟器构建运行、Cookie 持久化与认证流程在本阶段均未执行**，因此不声称 iOS 16 兼容通过；亦未尝试通过非正规方式（如降级 Xcode/私有运行时）绕过 runner 条件。
2. 本机（Windows）无 Xcode，无法本地构建/运行 iOS 模拟器；探测逻辑与判定由单测（`server/tests/ios-cookie-acceptance.test.mjs` 的最低版本探测用例）在本地与 CI 验证：仅安装 iOS 18.5/26.5 时判定 `ios16RuntimeAvailable=false, ios16Verified=false, ios16Status='runtime-unavailable-on-runner', latestRuntime=iOS 26.5`；注入 iOS 16.4 运行时且仅有 iPhone 设备时判定 `ios16RuntimeAvailable=true, ios16DeviceCount=1`，但 `ios16Verified` 仍为 `false`（探测可用不等于已验证）。
3. 后续若 runner 提供 iOS 16.x 运行时，脚本将出现 `ios16RuntimeAvailable=true` 与 `ios16Status='available-not-executed-in-r43'`，仍需真正在 iOS 16 模拟器上运行验收并通过后才可改写为已验证。

---

## 5. 两种来源形态的实际测试结果（任务三）

### 5.1 形态定义与当前发布形态

| 形态 | 定义 | iOS 页面来源 | 是否当前发布形态 |
|---|---|---|---|
| A：远程 HTTPS 页面加载模式 | `capacitor.config.ts` 配置 `server.url` 为远程 HTTPS 地址 | `https://<server.url 主机>`（验收隔离为 `https://localhost:3101`） | **是**：生产默认 `server.url = 'https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY'`，`cleartext: false` |
| B：本地打包资源加载模式 | 不配置 `server.url`，由 Capacitor 本地加载打包资源 | `capacitor://localhost`（iOS）；Android `androidScheme: 'https'` → `https://localhost` | **否**：仅当 `CAPACITOR_SERVER_URL` 显式覆盖或配置被改为无 `server.url` 时才出现；当前发布配置不走该形态 |

`capacitor.config.ts` 中 `CAPACITOR_SERVER_URL` 环境变量仅用于自动化验收覆盖 `server.url`（验收构建后由不带环境变量的 `cap sync ios` 还原生产配置，证据 `productionCapConfigRestored=true`）。

### 5.2 形态 A（远程 HTTPS）实测结果

| 测试层 | 结果 | 关键断言 |
|---|---|---|
| iOS WKWebView（模拟器，隔离等价 HTTPS 来源 `https://localhost:3101`） | **通过（37/37）** | 真实 UI 登录、Cookie 属性、持久化恢复、退出清除、强杀不恢复、旧 Cookie 401、`auth_sessions` 撤销；证据 `sourceModes.testedSource={mode:'remote-https-server-url（隔离等价来源）', pageOrigin:'https://localhost:3101', verified:true}`；`sourceModes.currentReleaseMode='remote-https-server-url'`、`productionServerUrl` 与 `capacitor.config.ts` 一致 |
| 服务端合同（`server/tests/auth-source-modes-r43.test.mjs` 第 2 项；`NODE_ENV=production, AUTH_TRANSPORT=cookie, AUTH_COOKIE_ROLLOUT_ACCEPTED=true, PUBLIC_BASE_URL=https://familyvault.app.workbuddy.host`） | **通过** | 注册/Cookie 下发；`/api/auth/me` 200；CSRF 缺失 403 `csrf-token-missing`、CSRF 错误 403 `csrf-token-invalid`、合法写 200；跨 Origin 403 `origin-not-allowed`；预检 204 且精确回显 Origin 与 `Access-Control-Allow-Credentials: true`；退出 200 且 `revoked`；旧 Cookie 重放 401；缺 Origin 注册 403 `origin-required` |
| 静态边界（同文件第 1 项） | **通过** | 生产默认允许来源仅 `['capacitor://localhost', 'https://localhost']`（再加生产配置的 `PUBLIC_BASE_URL`/`CORS_ALLOWED_ORIGINS`）；生产默认 `bearer`；未设 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true` 时启用 `cookie`/`both` 抛错（fail-closed）；`DEFAULT_MOBILE_ORIGINS`/`TRUSTED_CUSTOM_SCHEME_ORIGINS` 未变 |

### 5.3 形态 B（本地打包资源，`capacitor://localhost`）实测结果

| 测试层 | 结果 | 说明 |
|---|---|---|
| iOS WKWebView / Android WebView 实际运行该形态 | **未执行（未验证）** | 证据明确：`sourceModes.bundledLocalMode = { mode:'bundled-local-capacitor-scheme', pageOrigin:'capacitor://localhost', tested:false, verified:false, note:'本阶段未在 iOS 模拟器/真机上运行无 server.url 的本地打包模式；仅服务端 Origin/CSRF 合同由 server 测试覆盖，不能据此声称 WKWebView 下 Secure/__Host- Cookie 可用' }`。不声称该形态可用；`capacitor://` 为非 HTTPS 自定义 scheme，`Secure`/`__Host-` Cookie 行为不可由 HTTPS 源推断。 |
| 服务端 Origin/CSRF 合同（`auth-source-modes-r43.test.mjs` 第 3 项；生产模式未设 `PUBLIC_BASE_URL`） | **通过** | `capacitor://localhost` 与 `https://localhost` 两个来源的注册/登录/CSRF 写/退出/重放全流程成立；非法来源全部 403 且无 `Set-Cookie`、无 CORS 回显：`capacitor://evil`、`capacitor://localhost.evil`、`capacitor://localhost:1337`、`http://localhost`、`null`、`https://localhost.evil.example` |
| 共用事实源（同文件第 4 项） | **通过** | 两种形态共用同一 `resolveTrustedOrigins` 事实源，无通配符、无额外来源；客户端配置不包含 `capacitor://` 页面来源（生产走远程 HTTPS） |

**结论**：当前发布形态 A 已在 iOS 模拟器（隔离等价 HTTPS 来源）与服务端合同两层通过；形态 B 仅完成服务端合同与静态边界验证，**未在 WKWebView 实测，明确列为未验证/非当前发布目标**；本阶段未扩大生产 Origin 白名单，也未将 `capacitor://localhost` 以外的任何自定义来源加入白名单。

---

## 6. 新增客户端认证异常恢复测试（任务五）

| 类型 | 用例 | 结果 |
|---|---|---|
| 客户端单测（`client/tests/auth-transport-r40.test.mjs`，第 8–11 项，共 11 项） | 8. Cookie 被系统清理：`evaluateRouteAccess` 重定向 `/login`；TOKEN/USER/ACTIVE_FAMILY/传输标记/CSRF 令牌/CSRF Cookie 名全部清理；归档 1 次；无隔离阻断；登录页与再次访问不再触发 `/auth/me`；无会话时 `dataAPI.getAll()` 返回 `{success:false, reason:'session-invalidated'}` 且仅 1 次请求（无 401 循环） | **通过** |
| 同上 | 9. 多标签页/多 WebView：A 的 `/auth/me` 挂起期间 B 完成登录，A 迟到 401 → `checkAuth` 返回 `{loggedIn:true, user:bob, sessionChanged:true}`，B 的标记/CSRF/用户保留，不误清新会话，无阻断 | **通过** |
| 同上 | 10. 账号切换：A 登录 hydrate 后不退出直接登录 B → A 作用域归档、B 新 CSRF、hydrate 后 `ACTIVE_FAMILY=22`、B 数据与 A 隔离、无 JWT | **通过** |
| 同上 | 11. 网络中断/恢复/后台唤醒：离线 `checkAuth` 返回 `{loggedIn:true, networkError:true}` 不清会话；`visibility` 唤醒钩子离线不跳转；恢复在线 `checkAuth` 成功；服务端撤销会话后唤醒复核 401 → 跳 `/login` 恰好一次、元数据清空、归档 1 次、新增请求 ≤1（无循环） | **通过** |
| Playwright E2E（`e2e/auth-recovery-cookie-r43.test.mjs`，真实 Chromium） | 1. `clearCookies()` 后刷新 → `/login`，localStorage 会话/CSRF/传输元数据/活动家庭清空、归档含旧传家宝、无 JWT；登录页稳定后 1.5s 内无新增 API 请求 | **通过** |
| 同上 | 2. 不刷新，仅 `visibilitychange` 唤醒复核（Cookie 已清）→ `/login`、清理、归档、无循环 | **通过** |
| 同上 | 3. 账号切换数据隔离：A 写传家宝后 UI 退出再 B 注册 → B 页面不含 A 标题、活动家庭切换、非归档键不含 A 数据、归档含 A 数据、本地 CSRF 与 B 的 `__Host-fv_csrf` 一致 | **通过** |
| 同上 | 4. 离线（`setOffline(true)`）+ 唤醒不误清；恢复在线保持登录；数据库撤销该用户活动会话后唤醒 → `/login`、元数据清空、归档、新增请求 ≤2、之后无循环 | **通过** |

**实现修复**：`client/src/utils/api.js` 新增 `clearTransportMetadataIfFullyCleared(cleared)`（详见 §2.1），仅在本地会话完整清理时清除传输元数据，隔离阻断（未完整清理）时保留以支持阻断恢复撤销旧会话；未改变认证协议或任何安全断言。

**CI 接入**：`.github/workflows/ci.yml` 的 `cookie-e2e-and-migration` 新增该 E2E 步骤；Run #185 中该 job（`161610063528`）**success**，新增步骤随 job 通过。

---

## 7. Android API 26 / 34 / 36 结果

### 7.1 汇总

| 验收项（CI job） | API 26 | API 34 | API 36 |
|---|---|---|---|
| `android-cookie-webview-acceptance`（Cookie 原生生命周期：`CookieManager.flush()`、强杀重启恢复、退出清除不复活、旧 Cookie 401、`auth_sessions` 撤销） | **通过**（`161610063890`） | **通过**（`161610064102`） | **通过**（`161610064170`） |
| `android-emulator-acceptance`（Bearer 主流程 22 项） | **通过（attempt 4，原样重跑 22/22）**；前 3 次尝试因模拟器环境时序失败，见 §7.2 | **通过**（`161610064048`） | **通过**（`161610063750`） |
| `android-build-acceptance`（Debug/Release APK/AAB + 测试桥扫描） | **通过**（`161610063952`） | — | — |
| `android-api24-feasibility`（独立工作树真实构建） | **通过**（`161610063762`）；`android-api24-emulator` 按门控**正常跳过** | — | — |

### 7.2 API 26 `android-emulator-acceptance` 失败与重跑诊断（如实披露，不降低断言）

在最新 HEAD `292c0cc` 的 Run #185 中，`android-emulator-acceptance (API 26)` 的 attempt 1（job `161610064035`）、attempt 2（job `161618375424`）、attempt 3（job `161624664315`）均在 **`record-upload` 前置「把应用稳定带到可交互前台」**处失败（`total=22 pass=18 fail=4`，后续 `webview-offline-recovery`、`pwa-offline-cache`、`no-app-crash` 因前置中断未执行）；**attempt 4（job `161631135327`，09:27:08–09:33:27）22/22 全部通过**（`ACCEPTANCE_GATE_RESULT={"ok":true,"requiredCount":22,"failedRequired":[],"restoreOk":true}`；`record-upload` bytes=9367、`audio/webm`、integrity 全部 ok；`webview-offline-recovery`、`pwa-offline-cache`、`no-app-crash` 均 PASS）。失败与通过日志均已留存：`r43-evidence/run185/api26-emulator-FAIL-attempt1.log`、`api26-emulator-FAIL-attempt2-a2.log`、`api26-emulator-FAIL-attempt3-a3.log`、`api26-emulator-PASS-attempt4-a4.log`。

**按任务一要求检查的四项运行状态（三次失败一致）**：

| 检查对象 | attempt 1 实测 | attempt 2 实测 | attempt 3 实测 |
|---|---|---|---|
| 模拟器窗口焦点 | `mCurrentFocus=null`；`mFocusedApp=AppWindowToken{… com.familyvault.app/.MainActivity}` | `mCurrentFocus=null`；`mFocusedApp=AppWindowToken{… MainActivity}` | `mCurrentFocus=null`；`mFocusedApp=AppWindowToken{… MainActivity}` |
| SystemUI | 权限弹窗前 API 26 临时停用 SystemUI（`pm disable`），权限弹窗验证后重新启用；失败时 `SystemUI pid=7419`（重启后的新进程） | 同流程；失败时 `SystemUI pid=7236`（重启后的新进程） | 同流程；失败时 `SystemUI pid=6923`（重启后的新进程） |
| Activity 状态 | `ResumedActivity: com.familyvault.app/.MainActivity t9`；`mLastPausedActivity` 为 MainActivity 与 NexusLauncher；`mFocusedStack` 为应用栈 | 同：`ResumedActivity: …/.MainActivity t9`；`mLastPausedActivity` 为 MainActivity 与 NexusLauncher | 同：`ResumedActivity: …/.MainActivity t9`；`mLastPausedActivity` 为 MainActivity 与 NexusLauncher |
| 权限弹窗状态 | 重启后立即执行 `record-permission-request`：**PASS**（系统弹窗文本 `["Allow 家史馆 to record audio?","DENY","ALLOW"]` 出现 → 拒绝点击 1 次/1 轮 → 提示「麦克风权限被拒绝…」；SystemUI 已重新启用）；随后进入 `record-upload` 前置前台检查失败 | 同：权限弹窗出现并拒绝 1 次/1 轮，`record-permission-request` **PASS**；随后 `record-upload` 前置前台检查失败 | 同：权限弹窗出现并拒绝 1 次/1 轮，`record-permission-request` **PASS**；随后 `record-upload` 前置前台检查失败 |
| 其他状态 | 电源 `mWakefulness=Awake`、显示 `state=ON`、`mAwake=true`、`mScreenOnEarly/Fully=true`、`mKeyguardDrawComplete=true`、`mWindowManagerDrawComplete=true`；**`mKeyguardShowing=true`、`mKeyguardGoingAway=false`**；崩溃弹窗关闭 0 次；唤醒/Home 重置尝试 5 次；无 FATAL EXCEPTION | 同 | 同 |

**与通过运行的对比**：
- 同一 HEAD 的 attempt 4（job `161631135327`）：`record-permission-request` 同样为拒绝点击 **1 次/1 轮** PASS，随后 `record-upload` 在 8 秒内通过并完成录音上传（09:33:04 → 09:33:12），最终 22/22。可见失败与否并不取决于拒绝轮次，而取决于 SystemUI 重新启用后系统窗口焦点/锁屏是否恢复。
- 基线 `89958e7` 的 Run #184：attempt 1（job `161582672779`）同一位置同一诊断失败；原样重跑（job `161601003399`，无代码改动、未降低断言）22/22 通过（`record-permission-request` 为拒绝点击 2 次/2 轮；`汇总：total=22 pass=22 fail=0 notCovered=0`）。日志：`r43-evidence/logs/run184-attempt2-api26-emulator-PASS.log`。
- 失败现场共同特征：SystemUI 重新启用后新进程已拉起（`pidof com.android.systemui` 非空），但 `mKeyguardShowing=true`、`mKeyguardGoingAway=false`、`mCurrentFocus=null`；应用虽 `ResumedActivity` 但窗口无输入焦点，`prepareAppInteraction` 的唤醒/`wm dismiss-keyguard`/Home 重置 + `am start` 5 轮尝试均未能恢复焦点。

**归因判定：环境/时序故障，非真实代码故障**。依据：
1. 失败点固定在系统权限弹窗后的窗口焦点恢复（`mKeyguardShowing=true`、`mCurrentFocus=null`），位于录音、上传、网络请求之前，不涉及认证/Cookie/JS 逻辑；本阶段客户端改动仅 `client/src/utils/api.js` 在 401/认证失败后的元数据清理，不参与前台窗口调度。
2. 同一测试脚本、同一 APK 构建流程（未改动 Android 工程）在相同代码上第 4 次原样重跑即 22/22 通过（`ACCEPTANCE_GATE_RESULT.ok=true`）；基线 `89958e7` 的 Run #184 也经历同类失败后原样重跑通过。该失败为 Android 8.1（API 26）模拟器在临时停用/重启 SystemUI 与权限弹窗后的已知不稳定（R42 报告 §5.3 已记录同类 SystemUI/前台偶发）。
3. 每次失败后 `device-settings-restored` 均 PASS，设备设置（`systemui`、`hide_error_dialogs`）在 `finally` 完整恢复，未遗留环境污染。
4. 未降低断言、未跳过测试、未修改成功条件（`ACCEPTANCE_GATE_RESULT` 始终 `requiredCount=22`，失败时 `failedRequired` 如实列出 4 项关联失败；通过时 22/22 全覆盖）。

**最新 HEAD 最终结果**：Run #185 attempt 4 仅重跑失败 job（job `161631135327`）通过，整个运行最终 `success`（见 §8）。

---

## 8. 最新 HEAD 的完整 CI 状态

### 8.1 Run 概览

| 项 | 值 |
|---|---|
| CI 运行 | [Run #185 / 52259641546](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52259641546)（head SHA `292c0cce8f7931bdf99fcd83baa4463062dc4bad`） |
| 触发时间 | 2026-12-28T08:46:40Z |
| 尝试次数 | attempt 1（2 失败：macOS WebKit 被取消 0 步 + API 26 功能验收失败）→ attempt 2（重跑失败 job：macOS WebKit 通过，API 26 再次失败）→ attempt 3（仅重跑 API 26，仍失败）→ **attempt 4（仅重跑 API 26，通过）** |
| 最终结论 | **success**（attempt 4，`2026-12-28T09:33:28Z` 完成；19 个 job = 18 success + 1 skipped，0 failure） |
| 失败 job 处理方式 | 全部通过 `POST /actions/runs/{id}/rerun-failed-jobs` 原样重跑；**无任何代码提交、无断言/成功条件改动** |
| 基线 Run（对照） | Run #184 / 52251208898（`89958e7`）：经 attempt 3 与单 job 重跑后 18 success + 1 门控 skipped（`android-api24-emulator`），无 failure |

### 8.2 19 个 Job 最终状态（Run #185）

| Job | Job ID（最终尝试） | 结论 | 说明 |
|---|---|---|---|
| `build-and-smoke` | 161610063951 | success | 根目录/服务端/客户端测试、依赖安全门禁 |
| `cookie-e2e-and-migration`（both/cookie E2E + multipart + SW + CSRF + 迁移回滚演练） | 161610063528 | success | 含本阶段新增 R43 异常恢复 E2E 步骤 |
| `windows-ntfs-recovery (Windows NTFS)` | 161610063935 | success | — |
| `node-runtime-compat (Node 24)` | 161610064223 | success | — |
| `node-runtime-compat (Node 26)` | 161610064379 | success | — |
| `docker-deploy-acceptance` | 161610063926 | success | — |
| `android-build-acceptance` | 161610063952 | success | 桥隔离证据见 §9 |
| `android-api24-feasibility（独立工作树真实构建）` | 161610063762 | success | — |
| `android-api24-emulator（仅可行性验证通过时执行）` | 161610549275 | skipped | 门控正常跳过，非失败 |
| `android-cookie-webview-acceptance (API 26)` | 161610063890 | success | — |
| `android-cookie-webview-acceptance (API 34)` | 161610064102 | success | — |
| `android-cookie-webview-acceptance (API 36)` | 161610064170 | success | — |
| `android-emulator-acceptance (API 34)` | 161610064048 | success | — |
| `android-emulator-acceptance (API 36)` | 161610063750 | success | — |
| `android-emulator-acceptance (API 26)` | attempt1 161610064035 / attempt2 161618375424 / attempt3 161624664315 / **attempt4 161631135327** | attempt1–3 **failure**；**attempt4 success**（22/22，09:27:08–09:33:27） | 环境时序故障诊断见 §7.2；原样重跑通过，未改断言 |
| `browser-cookie-cross-platform (windows-latest / chromium)` | 161610064103 | success | — |
| `browser-cookie-cross-platform (macos-latest / chromium)` | 161610064112 | success | — |
| `browser-cookie-cross-platform (macos-latest / webkit)` | attempt1 161610063844 cancelled（0 步，未获得 runner）；attempt2 161618375930 | **success**（attempt 2，09:03:07–09:04:13） | attempt 1 取消为 GitHub Hosted runner 容量获取失败（步骤数为 0、从未执行测试代码），重跑后通过 |
| `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)` | 161610063804 | **success** | 37/37，Artifact `18036291247`，见 §4.2、§9 |

### 8.3 本机提交前回归（辅助证据）

| 项目 | 结果 |
|---|---|
| 根目录 `npm test` | **22/22 通过** |
| `node --test client/tests/*.test.mjs` | **104/104 通过**（含新增 4 项） |
| `node --test server/tests/*.test.mjs` | **381 项：379 pass / 0 fail / 2 skipped**（2 项为既有平台条件跳过；含新增 `auth-source-modes-r43` 4 项、iOS 单测 11 项） |
| `node --test e2e/auth-recovery-cookie-r43.test.mjs` | **4/4 通过** |
| `node --test e2e/cookie-transport-r41.test.mjs` | **16/16 通过** |
| `node scripts/dependency-security-gate.mjs` | `GATE_RESULT={"ok":true,"errors":0,"warnings":0}` |
| `npm run build` | 成功 |
| 本机环境 | Node v22.23.4 / npm 10.9.9；本地 Playwright Chromium（headless shell） |

### 8.4 稳定性披露

- Run #185 attempt 1 的 `browser-cookie-cross-platform (macos-latest / webkit)` 以 `cancelled`、**步骤数 0** 结束（GitHub Hosted macOS runner 未在时限内分配，未执行任何测试）；attempt 2 通过。与该 job 关联的 attempt 1 日志已留存（`r43-evidence/run185/`）。
- API 26 功能验收 attempt 1–3 连续三次失败（均 §7.2 所述模拟器 SystemUI/Keyguard/焦点恢复环境时序问题），attempt 4 原样重跑 22/22 通过；四次尝试之间代码、测试脚本、APK 与断言完全一致。该 job 在 Run #184（基线 `89958e7`）亦为「首跑失败 → 原样重跑通过」。属于 Android 8.1 模拟器环境不稳定，而非认证/Cookie 代码回归；按任务书要求未通过放宽断言、跳过测试或修改成功条件使其变绿，失败日志全部保留。

---

## 9. Release 验收桥隔离结果

### 9.1 iOS（Run #185 Artifact `18036291247`，`ios-bridge-build-evidence.json`）

三份产物均由同一 Xcode 工程（`IPHONEOS_DEPLOYMENT_TARGET=16.0`、`PRODUCT_BUNDLE_IDENTIFIER=com.familyvault.app`）构建，仅通过 `xcodebuild` 命令行是否传 `SWIFT_ACTIVE_COMPILATION_CONDITIONS` 中的 `FV_ACCEPTANCE_COOKIE_BRIDGE` 区分；`project.pbxproj` 不含条件（`projectCondition=false`）。

| 构建变体 | Configuration | 编译条件 | 扫描文件数 | 桥标记命中 | 判定 |
|---|---|---|---|---|---|
| `acceptance` | Debug | `DEBUG SWIFT_PACKAGE FV_ACCEPTANCE_COOKIE_BRIDGE` | 101 | **6**（全部要求标记命中） | 必须命中：**满足** |
| `controlDebug` | Debug | 默认（未注入） | 101 | **0** | 必须零命中：**满足** |
| `controlRelease` | Release | 默认（未注入） | 99 | **0** | 必须零命中：**满足** |

- 综合边界：`boundary.ok=true`、`errors=[]`；要求标记 `["__fvNativeCookieBridge","FV_ACCEPTANCE_IOS_COOKIE_BRIDGE","fvInspectCookies"]`；检查标记 `FV_ACCEPTANCE_IOS_COOKIE_BRIDGE`、`__fvNativeCookieBridge`、`FvAcceptanceCookieBridge`、`FvAcceptanceBridgeViewController`、`fvInspectCookies`、`__fvNativeBridgeResolve`。
- 桥能力：JS 接口 `__fvNativeCookieBridge`，方法仅 `fvInspectCookies`、`fvStoreState`、`fvReplayOldSession`、`fvLog`、`fvFinish`；`acceptanceBuildOnly=true`、`rawValuesReturned=false`、`writeMethodsExposed=false`（无 Cookie 写入/删除/注入方法）。
- 验收构建临时 `server.url=https://localhost:3101`（`acceptanceConfigServerUrl`）；构建后已执行默认 `cap sync ios` 还原，`productionCapConfigRestored=true`，还原后 `server.url` 等于生产默认 `https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY`。
- 脱敏扫描：验收输出目录 19 个文件（含二进制）0 命中（`artifactScan={ok:true, filesScanned:19, hits:[]}`）；证据中 Cookie 值仅以 SHA-256 摘要与长度表示。

### 9.2 Android（Run #185 Artifact `18034538393`，`bridge-boundary-evidence.json`）

| 项 | 结果 |
|---|---|
| 边界标记 | `guardMarker = FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED`；校验文件 `client/android/app/build.gradle` |
| Debug 标准包 | `ok=true`，`bridgeScan.clean=true`，`found=[]` |
| Release APK | `ok=true`，`bridgeScan.clean=true`，`found=[]` |
| Release AAB | `ok=true`（clean 零命中） |
| 验收 Debug（阳性对照） | `ok=true`，命中 `["__fvNativeCookieBridge","fvInspectCookies","fvFlushCookies"]` |
| 验收后标准 Debug | `ok=true`，`found=[]` |
| 结论 | `ok=true`、`failures` 为空；验收桥未进入任何正式 Debug/Release 产物 |

---

## 10. 剩余风险

| 编号 | 剩余风险 | 影响 | 当前缓解 / 状态 | 后续处理 |
|---|---|---|---|---|
| R43-1 | **iOS 真机认证验收未验证** | 真机 WebKit 网络进程、Cookie 持久化时机、后台回收行为可能与模拟器不同 | 证据显式 `physicalDevice.verified=false`；结论限定模拟器；生产不启用 Cookie | 实体设备人工验收并记录型号/iOS 版本/操作/服务端证据（补齐任务二全部项） |
| R43-2 | **iOS 16 兼容性未验证** | 最低部署目标 16.0 下的 Cookie 持久化与认证流程无运行证据，若存在 16.x 差异将影响老设备 | 部署目标保持 16.0 未提高；脚本已能自动探测并显式标记 `ios16Status='runtime-unavailable-on-runner'`、`ios16Verified=false` | 在提供 iOS 16.x 运行时/真机的环境实际运行验收（非仅探测） |
| R43-3 | **本地打包资源形态（`capacitor://localhost`）未在 WKWebView 实测** | 若未来改为无 `server.url` 的本地打包发布，`Secure`/`__Host-` Cookie 可能不可用 | 当前发布形态固定为远程 HTTPS `server.url`；证据 `bundledLocalMode.tested=false`；服务端 Origin 合同已验证且白名单未扩大 | 如方案变更，须先单独完成该形态真机/模拟器验收，否则维持 HTTPS `server.url` 架构 |
| R43-4 | **原生 Safari 未验证** | macOS WebKit（Playwright）不等同 Safari 引擎外策略（ITP/存储隔离） | 跨平台 E2E 在 Playwright WebKit 通过；移动端为 WKWebView | 原生 Safari 实测 E2E |
| R43-5 | **Android 实体真机未验证** | 厂商 ROM 的 WebView/CookieManager 行为差异 | API 26/34/36 模拟器 Cookie 原生验收均通过 | 补实体机验收 |
| R43-6 | **Android API 26 模拟器环境时序不稳定** | 权限弹窗后 `mKeyguardShowing=true`、`mCurrentFocus=null` 导致前台恢复失败，Bearer 功能验收偶发红 | 同一代码在基线上重跑 22/22 通过；失败日志完整留存；未放宽断言 | 独立提案治理（模拟器镜像/内存/SystemUI 策略），不混入认证安全边界 |
| R43-7 | **GitHub Hosted runner 偶发不可用**（macOS runner 未分配导致 0 步取消） | 全量 CI 偶发非代码原因红 | 每次失败查日志定位到具体步骤数/注解，再用单 job 或失败 job 重跑验证 | CI 稳定性治理单独立项 |
| R43-8 | **系统清理 Cookie 后的降级体验**（可用性，非安全性） | Cookie 被系统回收后需重新登录 | 本阶段新增 8 项测试覆盖：干净回登录页、清元数据、无 401 循环、不误清新会话 | 运营文档公告；持续保留 E2E 门禁 |
| R43-9 | **旧客户端只支持 Bearer / 版本渗透率未知** | 直接切 cookie 会导致旧客户端不可用 | 生产默认 `bearer`，`both` 作为过渡 | 版本渗透率审计与强制升级门槛（R42 E5） |
| R43-10 | **非 HttpOnly CSRF Cookie 在 XSS 下的固有暴露** | 双提交 CSRF 不防 XSS 本身 | 会话 Cookie HttpOnly；CSP 测试随 CI 通过 | 持续维护 CSP 与前端 XSS 审计 |
| R43-11 | **长期持久化/系统存储回收未验证**（跨天、关机重启） | 长期可用性不确定 | 连续强杀重启恢复 + 退出清除不复活已验证 | 真机长周期观察（R42 E4） |

---

## 11. 是否具备进入生产灰度条件

**结论：不具备进入生产灰度的条件。** 生产认证默认配置本阶段保持原样：`AUTH_TRANSPORT` 默认 `bearer`，未设置 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`，未部署、未切换 Cookie/both 模式。

未闭合的前置条件：

| 编号 | 缺口 | 本阶段状态 |
|---|---|---|
| G1 | iOS 真机认证验收（任务二全部项） | **未验证**（无设备，仅模拟器） |
| G2 | iOS 16（最低支持版本）实际运行兼容验证 | **未验证**（runner 无 iOS 16.x 运行时） |
| G3 | 本地打包资源形态（`capacitor://localhost`）在 WKWebView 的实际 Cookie 行为 | **未验证**（仅服务端合同；非当前发布形态） |
| G4 | 原生 Safari 验收 | 未验证 |
| G5 | 客户端版本渗透率与强制升级门槛（R42 E5） | 未完成 |
| G6 | 预发 `bearer → both → cookie` 灰度指标、告警与回滚演练（R42 E6） | 未完成 |
| G7 | 真机长周期持久化/系统存储回收观察（R42 E4） | 未完成 |
| G8 | Android 实体真机验收；API 26 模拟器环境时序稳定性 | 模拟器 Cookie 验收与功能验收（attempt 4）通过，但实体真机未验证；API 26 模拟器前台恢复对 SystemUI/Keyguard 状态敏感（三次失败后原样重跑通过，§7.2） |

已具备的正面条件（不足以单独触发灰度）：iOS 最新版本（iOS 26.5）模拟器 37/37、Android API 26/34/36 Cookie WebView 原生验收通过、跨平台浏览器 E2E 通过、客户端异常恢复 8 项新增测试通过、服务端来源形态合同 4 项通过、Release 验收桥隔离双平台满足、依赖安全门禁通过。

---

## 12. 合规声明

本阶段完成后即停止，未进行以下任何操作：未修改 `main`、未合并 PR #2、未部署生产、未启用生产 Cookie-only（`AUTH_TRANSPORT` 仍默认 `bearer`）、未操作真实用户数据和真实备份、未更换 SQLite、未引入 Redis、未降低任何现有安全门禁、未删除既有测试、未将模拟器结果冒充真机结果。等待 ChatGPT 独立复核。

### 附：证据文件索引（工作区 `r43-evidence/`，未提交到仓库）

| 路径 | 内容 |
|---|---|
| `r43-evidence/logs/run184-attempt1-api26-emulator-FAIL.log` | Run #184（`89958e7`）API 26 失败日志（环境时序） |
| `r43-evidence/logs/run184-attempt2-api26-emulator-PASS.log` | Run #184 API 26 重跑通过日志（22/22） |
| `r43-evidence/logs/run184-attempt3-ios-simulator-PASS.log` | Run #184 iOS 模拟器验收通过日志 |
| `r43-evidence/logs/run184-attempt3-macos-webkit-PASS.log` | Run #184 macOS WebKit 通过日志 |
| `r43-evidence/run184-ios-artifact/` | Run #184 iOS Artifact `18035970426` 解压（R42 脚本产物，基线） |
| `r43-evidence/windows-ios-run-attempt.log` | Windows 本机尝试运行 iOS 验收被拒绝记录 |
| `r43-evidence/run185-ios.zip`、`run185-ios-artifact/` | Run #185 iOS Artifact `18036291247` 及解压：`ios-acceptance-result.json`、`ios-runtime-compatibility.json`、`ios-webview-evidence.json`、`ios-webview-events.json`、`ios-bridge-build-evidence.json`、`phases/*.json`、`logs/*.log` |
| `r43-evidence/run185/api26-emulator-FAIL-attempt1.log` | Run #185 attempt 1 API 26 失败日志 |
| `r43-evidence/run185/api26-emulator-FAIL-attempt2-a2.log` | Run #185 attempt 2 API 26 失败日志 |
| `r43-evidence/run185/api26-emulator-FAIL-attempt3-a3.log` | Run #185 attempt 3 API 26 失败日志 |
| `r43-evidence/run185/api26-emulator-PASS-attempt4-a4.log` | Run #185 attempt 4 API 26 通过日志（22/22） |
| `r43-evidence/run185-ios-artifact/ios-runtime-compatibility.json` | iOS 16 运行时探测与 `ios16Verified=false` 结论原始 JSON |
| `r43-evidence/run185-android-bridge/` | Run #185 Android 桥边界证据 Artifact `18034538393` |
