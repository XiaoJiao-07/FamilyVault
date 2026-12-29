# FamilyVault 前端 Token 存储安全评估、威胁模型与 Cookie 迁移设计（第三十五阶段）

评估日期：2026-12-25
评估范围：`client/src/utils/api.js`、`client/src/utils/sessionGuard.js`、`client/src/utils/storage.js`、`client/src/router/index.js`、登录/退出/自动登录/会话恢复流程、`client/capacitor.config.ts`、服务端 `server/src/routes/auth.js` 与 `server/src/services/mediaAccess.js` 的令牌使用方式。
评估性质：**设计阶段威胁建模**。以下风险为基于当前实现的理论威胁与残余风险，**不是已证实的可利用漏洞**；本阶段未发现客户端源码中的 `v-html` / `innerHTML` 注入点，也未有证据表明存在实际 XSS 或令牌泄露事件。本阶段**不替换认证架构**，仅形成评估与迁移设计。

## 0. 当前工程与平台验证现状（R47 更新，2026-12-29；优先于下文各阶段历史快照）

> 下文第 1–11 节为第 35–40 阶段（2026-12-25 至 2026-12-26）逐阶段追加的历史快照，其中“无 `client/ios` 工程 / 未配置 iOS 构建任务 / iOS 工程缺失”等陈述**仅反映当时历史状态**（第 42 阶段 `0f659bb` 起 `client/ios` 工程与 `ios-cookie-webview-acceptance` CI Job 已入库）。为保留历史记录，下文各阶段原文不删除；所有过时目录与能力陈述均以下表为准。最新完整证据与 CI Run 记录见 `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R47.md`（历史 R42–R46 报告完整保留于 `docs/security/`）。

| 项目 | R47 核实的当前状态（严格区分已验证与未验证） |
|---|---|
| 项目目录与移动壳工程 | 仓库同时存在 `client/android`（Capacitor Android）与 **`client/ios`（Capacitor iOS 工程，含 `App.xcodeproj`、`CapApp-SPM`、验收专用 Swift Cookie 桥源码）**。生产 `client/capacitor.config.ts` 加载远程 HTTPS `https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY`（`cleartext: false`、`androidScheme: 'https'`；未设置 `CAPACITOR_SERVER_URL` 时不写 `ios` 自定义 scheme 覆盖） |
| iOS 16 验证状态 | **未做运行时验证**。`client/ios/App/App.xcodeproj/project.pbxproj` 的 `IPHONEOS_DEPLOYMENT_TARGET = 16.0` 保持不变（`deploymentTargetRaised: false`）；GitHub `macos-latest` runner 仅安装 iOS 26.5 模拟器运行时，`xcrun simctl list runtimes` 无 iOS 16 → 证据字段 `ios16RuntimeAvailable: false`、`ios16Attempted: false`、`ios16Verified: false`、`ios16Status: 'runtime-unavailable-on-runner'`。**不得以 deploymentTarget=16.0 或 iOS 26.5 模拟器结果声称 iOS 16 已验证** |
| 真实 iPhone 验证状态 | **未验证**（`physicalDevice.verified: false`）。CI 与开发环境均使用 iOS Simulator（iPhone 17 / iOS 26.5），没有真实 iPhone 设备参与验收；模拟器结果绝不冒充真机结果 |
| WKWebView 验证状态 | **在 iOS 26.5 模拟器（iPhone 17）上已验证“远程 HTTPS `server.url` 来源形态”下的 Cookie 生命周期**：页面 Origin 为隔离 HTTPS 源 `https://localhost:3101`（与生产远程 HTTPS `server.url` 同属 HTTPS 来源形态），`AUTH_TRANSPORT=cookie`、`NODE_ENV=production`、`Secure` 开启。已验证项包括真实 UI 登录进入首页、`/api/auth/me` 200、`WKWebsiteDataStore.default()` 持久化默认存储（非 nonPersistent）、会话 Cookie `__Host-fv_session` 为 HttpOnly/Secure/`SameSite=Lax`/`Path=/`/无 Domain 且 `document.cookie` 不可读、CSRF Cookie 非 HttpOnly 可读、`localStorage` 不存 JWT、无 Bearer 头、强杀进程两次重启自动恢复会话、退出清除 Cookie 且重启不复活、旧 Cookie 重放返回 401 且 `auth_sessions` 撤销、验收桥仅在 `FV_ACCEPTANCE_COOKIE_BRIDGE` 验收构建安装（对照 Debug/Release 产物无桥标记）。真实运行证据：R46 CI Run 196 / 198 / 200 / 201 `ios-cookie-webview-acceptance` 全部通过；R47 运行记录见 R47 报告 |
| `capacitor://localhost`（`bundledLocalMode` 本地打包来源）验证状态 | **未在 WKWebView 模拟器或真机验证**（证据 `sourceModes.bundledLocalMode.tested: false, verified: false`）。目前仅有服务端 Origin/CSRF 合同测试覆盖 `Origin: capacitor://localhost`（`server/tests/auth-cookie-security-r40.test.mjs`、`auth-source-modes-r43.test.mjs`、`cors-policy.test.mjs`）；`__Host-` Secure Cookie 在自定义 scheme Origin 下能否由 `WKHTTPCookieStore` 正常写入与回传**仍未实测**。生产配置当前使用远程 HTTPS `server.url` 而非本地打包模式 |
| 生产认证传输模式 | 服务端默认 `AUTH_TRANSPORT=bearer`（兼容别名 `header`）；生产启用 `cookie`/`both` 必须显式配置 `AUTH_TRANSPORT` 并设置 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`（`assertSecurityConfig()` fail-closed），R47 **未**把生产默认改为 Cookie-only |
| Android API 24 状态 | **仅完成构建可行性验证，未做任何运行时验证**。Capacitor 9 官方支持 API 26+（WebView Chrome 60+），API 24 低于官方下限（`officialSupported: false`）；`scripts/android-api24-feasibility.mjs` 在独立工作树临时改 `minSdkVersion=24` 做 `assembleDebug`，结果显式分离 `buildVerification` 与恒为未通过的 `runtimeVerification`（`attempted:false, passed:false, verified:false, status:'not-run'`）。CI `android-api24-emulator` 因 `feasible=false` **按设计条件跳过（skipped）**，该跳过绝不解释为 API 24 模拟器运行通过；实际模拟器运行验收覆盖 **API 26 / 34 / 36** |
| Android SystemUI 策略 | 验收脚本不启停、不禁用、不 `force-stop` `com.android.systemui`（R47 已删除遗留 `disableSystemUi()` 与包启停恢复代码）；仅保留 `SystemUIService` 与 `KeyguardService` 绑定状态检查（`dumpsys activity services com.android.systemui`） |
| `plist` 工具链 7 项 High | **正式接受风险（accepted）**：`plist@3.1.1`、`simple-plist@1.3.1`、`xcode@4.0.0`、`native-run@2.1.0`、`@capacitor/cli@9.2.0`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13`（`GHSA-rwwr-mcmf-whxp` 递归解析 DoS）。接受依据：全部位于构建/CLI/开发机工具链，**不进入** server 生产依赖闭包与 Android/iOS 运行时产物；上游 `@capacitor/cli`/`xcode`/`native-run`/`@trapezedev/project` 均声明 `plist ^3.x`，修复版 `plist 5.x` 为 ESM 主版本与现有 CommonJS 构建链不兼容，不强行 override；服务端 `npm audit` 全量与生产依赖闭包 `total=0`。后续跟踪上游兼容版本再升级关闭 |

## 1. 当前实现事实（基线）

| 项目 | 当前实现 |
|---|---|
| 令牌类型 | 服务端签发 JWT：`HS256`（显式固定算法）、`iss=familyvault`、`aud=familyvault-api`、`exp=7d`、`sid`（64 位十六进制会话 ID）；每请求校验服务端 `auth_sessions` 存在、未撤销、未过期（第三十三阶段加固） |
| 客户端存储 | `localStorage`：`familyvault_auth_token`（JWT）、`familyvault_current_user`（用户 JSON）、`familyvault__active_family`（活动家庭 ID）；业务数据按 `familyvault_s_<familyId>_<key>` 分家庭命名空间缓存，退出/切换时归档到 `familyvault__archive_<familyId>_<ts>` |
| 传输方式 | 每个 API 请求由 `client/src/utils/api.js` 请求拦截器从 `localStorage` **实时读取**令牌，写入 `X-Auth-Token` 与 `Authorization: Bearer <token>` 两个请求头（后者兼容网关）；`storage.js` 的 `push()` 直接读 `this.token()` 并发送两个头 |
| 媒体访问 | 媒体签名 URL 查询参数仅含 `sid`（会话 ID）与签名等，不含 JWT；实际下载时 `authorizeMediaAccess` 校验签名、服务端会话（撤销即 401 `media-session-revoked`）、媒体归属与当前家庭 membership |
| 退出登录 | 调用 `POST /api/auth/logout`（服务端持久化撤销当前 `sid`，幂等）后 `clearSessionWithGuard`：归档活动家庭作用域 → 清除 token、用户、活动家庭指针（失败则保留唯一副本并写隔离阻断标记，阻断进入业务页）；401 响应同样触发清理 |
| 路由准入 | `router.beforeEach` → `evaluateRouteAccess`：每次进入需认证页面调用 `authAPI.checkAuth()`（`GET /api/auth/me`）→ 安全持久化会话用户（含账号切换归档）→ `storage.hydrate()` 拉取服务端家庭数据；失败/隔离阻断均转 `/isolation-failure` 或登录页 |
| 多标签页 | 未注册 `window.addEventListener('storage', ...)`；但每次请求/路由读取共享 `localStorage` 中的当前令牌 |
| 页面框架 | Vue 3 单页应用 + Vite 构建 + PWA（Workbox）；`client/index.html` 未设置 CSP meta；服务端仅媒体响设置 `X-Content-Type-Options: nosniff`，未统一下发 CSP/HSTS 等响应头 |
| 移动壳 | 【已按 R47 现状修正，历史原句见文首第 0 节说明】仓库现有 Capacitor Android 工程（`client/android`）与 **Capacitor iOS 工程（`client/ios`，第 42 阶段入库，CI 含 `ios-cookie-webview-acceptance` Job）**；`capacitor.config.ts` 生产加载远程 `https://familyvault.app.workbuddy.host/?sharecode=...`，`androidScheme: 'https'`、`cleartext: false` |

## 2. 资产与信任边界

- **资产**：家庭隐私数据（口述史、采访记录、家庭图谱/故事、媒体）、登录凭据与会话令牌、媒体签名链接、本地缓存与归档中的家庭数据。
- **信任边界**：
  1. 浏览器/WebView 同源执行环境（页面脚本、第三方依赖、Service Worker）——可读 `localStorage`，可代表用户发起同源请求；
  2. 浏览器扩展/宿主操作系统/设备物理访问——超出 Web 同源边界；
  3. 网络与反向代理——HTTP 请求头、访问日志、CDN/网关；
  4. 服务端——JWT 验签 + 服务端会话撤销是最终权威；
  5. 本地缓存/归档——退出后仍保留旧家庭数据副本（设计为不丢数据），与令牌清理分离。

## 3. 威胁模型（逐项）

评级说明：可能性/影响各为 低/中/高；综合为理论风险等级，不等同于已证实漏洞。

| 编号 | 威胁场景 | 前提条件 | 当前控制 | 残余风险（理论） | 等级 |
|---|---|---|---|---|---|
| T1 | **存储型/反射型 XSS 窃取 `localStorage` 令牌**：恶意脚本读取 `familyvault_auth_token` 并外传 | 页面存在 XSS 注入点或第三方脚本被污染 | 当前客户端源码检索无 `v-html` / `innerHTML` 使用（Vue 默认转义）；JWT 仅存在 `localStorage`；服务端 7 天过期且可撤销；媒体链接不含 JWT | 一旦出现任何 XSS，脚本可读取令牌并在页面关闭后继续使用（直至过期或用户撤销会话）；无 CSP 降低注入成功率 | 中（条件性；当前无已知注入点） |
| T2 | **供应链/构建产物脚本**（依赖包、构建注入、恶意浏览器扩展注入页面）读取令牌 | 构建链/依赖被攻破或用户浏览器扩展注入脚本 | 依赖锁文件、依赖安全门禁、生产依赖最小化；无远程脚本加载 | 同 T1：任何同源脚本均可读 `localStorage`；供应链风险不由令牌存储位置决定 | 中 |
| T3 | **活跃会话期间的 API 滥用**：XSS 在用户在线时直接调用 `/api/data`、`/api/upload` 等 | 同源脚本执行 | 服务端鉴权、家庭隔离、版本冲突、请求体限制；无法阻止“代表当前用户”的同源合法请求 | `HttpOnly` Cookie 不可被 JS 读取，但**不能阻止同源脚本在会话内发起请求**；真正缓解依赖防 XSS（CSP、输入输出转义、依赖治理） | 中 |
| T4 | **令牌经 URL/Referer/日志泄露** | 令牌出现在 URL 或日志 | JWT 仅通过 `Authorization`/`X-Auth-Token` 头传递（不进 URL）；媒体签名 URL 只含 `sid` 不含 JWT；服务端日志不打印令牌（既有测试覆盖） | 反向代理/网关若记录完整请求头可能保存 `Authorization`；需部署侧日志脱敏 | 低 |
| T5 | **退出登录清理不彻底** | 用户退出或 401 | 服务端撤销会话持久化；客户端清理 token/user/活动家庭指针并归档活动作用域；归档失败时阻断并保留唯一副本；r34/r35 回归测试验证退出后旧令牌/旧媒体链接 401 | 已归档的旧家庭数据仍保留在本地（设计目标：不丢数据），仅清除认证状态；共用设备上若浏览器配置文件可被他人读取，归档数据仍需设备级保护 | 低 |
| T6 | **多标签页状态不一致**：标签 A 退出后，标签 B 仍停留旧页面 | 同一浏览器源打开多个标签页 | 共享 `localStorage`：A 退出即清除共享令牌、用户、活动家庭指针与活动作用域缓存；B 的下一次 API 请求（拦截器实时读令牌，无令牌不带认证 → 401）或路由守卫（`checkAuth` → 未登录 → `/login`）立即失效；`storage.push()` 无令牌拒绝；r35 客户端测试覆盖 | **未监听 `storage` 事件**：B 标签已渲染在 DOM/组件内存中的数据不会在事件发生时瞬时消失，需等到下一次路由/请求/刷新；退出瞬间 B 仍可见原页面内容 | 中低（残余，计划缓解） |
| T7 | **页面刷新后错误恢复旧家庭数据** | 刷新/重新打开，且本地存在旧家庭缓存或归档 | `hydrate()` 以服务端 `familyId` 为准；作用域键按家庭 ID 隔离；家庭变化先归档旧作用域再切换指针，归档失败则阻断；路由守卫在 `hydrate` 成功前不进入业务页；无令牌时 `hydrate` 直接拒绝；r34/35 与 client 测试覆盖 | 归档数据保留在本地属于预期设计；浏览器“后退缓存”（bfcache）或已打开旧标签页属于 T6 的渲染层残余 | 低 |
| T8 | **共用设备/设备备份中的令牌** | 设备被他人物理接触或系统备份被获取 | 退出清除令牌；JWT 7 天过期；服务端会话撤销；Capacitor WebView 存储位于应用沙箱 | 未退出时令牌以明文存于 WebView/浏览器存储，系统级备份、调试桥或已 root/越狱设备可读取；无设备绑定/双因素 | 中（物理/宿主层） |
| T9 | **令牌有效期与重放** | 令牌泄露后 | 7 天固定有效期；退出/服务端撤销立即失效；HS256 显式算法与 iss/aud/sid 校验 | 无刷新令牌轮换、无单次使用/设备指纹；泄露后至过期或撤销前可重放（符合当前会话模型） | 中低 |
| T10 | **CSRF** | 浏览器自动携带凭据的跨站请求 | 当前令牌在请求头由 JS 显式添加，浏览器不会自动附带，天然免疫经典 CSRF；数据写入 `PUT` 还要求 `Content-Type: application/json`（第三十五阶段新增 415 拦截） | 若未来改为 Cookie，将引入 CSRF 面（见第 5 节设计）；当前 `POST /api/auth/logout` 无 CSRF 令牌，但跨站无法携带 Bearer 头，不构成有效状态变更 | 当前低；迁移时需重新评估 |
| T11 | **本地缓存明文隐私** | 共用设备/浏览器配置目录可读 | 数据按家庭命名空间隔离、退出归档；无静态加密（依赖设备/系统账户安全） | 本地缓存与归档为明文 JSON；令牌清理后本地数据仍在归档键下；设备级加密由操作系统/浏览器配置提供 | 中（设备层，既有设计） |
| T12 | **错误 Content-Type/请求体滥用绕过** | 恶意客户端 | 第三十五阶段：`express.json` 显式 4 MiB 解压后上限、数据单值 2 MiB 字节上限、非 JSON 写入 415、压缩炸弹 413 不落库 | 残余为一般 DoS 面（连接层限流、反向代理仍建议配置） | 低 |

### 3.1 关键判断

1. **当前无已证实漏洞**：客户端未发现 `v-html`/`innerHTML` 注入点；未发现令牌进入 URL 或日志的路径；退出与 401 清理链路、服务端会话撤销、跨家庭隔离有真实 HTTP 回归测试（r33/r34/r35）。
2. **`localStorage` 的核心风险是“XSS 时可被读取并持久化外带”**，而不是“XSS 可调用 API”（后者对任何存储方式都成立，Cookie 的 HttpOnly 只降低外带与持久化，不阻止会话内滥用）。
3. **多标签页残余**（T6）是当前实现中最具体的可改进点：认证令牌已在共享存储中立即失效，但其他标签页已渲染数据缺少主动隐藏机制，且没有 `storage` 事件同步。
4. **缺少 CSP** 是降低 T1/T2 影响的重要缺口；可在后续阶段通过服务端响应头或构建配置引入（需要先盘点 Vite 产物与内联脚本 `index.html` 的兼容性）。
5. **Cookie 迁移不是零成本安全升级**：会引入 CSRF、跨域凭据/CORS、Capacitor WebView 兼容与多环境（本地开发/托管/Android/iOS）问题，应分阶段、双模验证、可回滚地实施。

## 4. 退出登录、自动登录与会话恢复流程核查

- **退出**：`authAPI.logout()` → `POST /api/auth/logout`（失败也继续本地清理）→ `clearSessionWithGuard` → 归档 → 清除令牌/用户/活动家庭 → 返回成功；若清理失败返回 `isolationBlocked:true` 并由路由守卫导向阻断页。服务端 `/logout` 持久化撤销，后续旧 JWT 与旧媒体链接 401（r34 测试覆盖）。
- **401**：`api.js` 响应拦截器在 401 时调用 `clearSession('unauthorized')`；清理失败则跳转 `/isolation-failure`；`checkAuth` 遇到 401 再次确保清理并返回 `isolationBlocked`。
- **自动登录/刷新**：无独立“记住我”逻辑；页面加载由路由守卫调用 `checkAuth()`，仅当本地存在令牌时才请求 `/auth/me`，服务端确认会话有效后 `hydrate()`；网络错误不会误清会话，但也不会进入未 hydrate 成功的业务页。
- **旧家庭数据恢复**：刷新时 `hydrate()` 收到服务端 `familyId`，若与本地活动家庭不同则先归档再切换；归档失败进入阻断态。业务组件通过 `storage.get()` 读取时按当前 `activeFamilyId` 拼接键名，旧家庭缓存不会出现在新家庭键空间。
- **多标签页回归测试**（`client/tests/token-storage-r35.test.mjs`）：A 标签退出后，B 标签 `token()` 为空、`get()` 读不到旧数据、`push()` 返回 `no-upload-channel` 且不发请求、`evaluateRouteAccess` 重定向 `/login`。测试同时注释记录了“已渲染 DOM 需等待下次路由/请求/刷新”的残余。

## 5. Cookie 迁移方案设计

### 5.1 方案对比

| 方案 | 描述 | 优点 | 缺点/成本 | 结论 |
|---|---|---|---|---|
| A. 保持现状 + 加固（推荐本阶段维持） | `localStorage` Bearer JWT + 服务端会话撤销；补充 CSP、`storage` 事件跨标签同步、缩短/轮换令牌、审计日志 | 无架构改动，当前测试与 Capacitor 远程 HTTPS 加载已兼容 | XSS 时令牌可读；无 HttpOnly 保护 | 本阶段维持，不替换认证架构 |
| B. 纯 HttpOnly Cookie 会话 | JWT 或会话 ID 仅存 `HttpOnly; Secure; SameSite=Lax` Cookie；服务端中间件从 Cookie 读取；加 CSRF 防护 | JS 不可读，降低 XSS 外带与持久化；多标签页共享清除 | 需 CSRF 令牌/Origin 校验；CORS `credentials` 白名单；Capacitor/WebView 需真机验证；本地 `file://`/自定义 scheme 需调整 | 拟作为下一阶段可回滚的迁移目标 |
| C. 混合：内存访问令牌 + HttpOnly 刷新令牌 | 访问令牌短期保存在内存（不落 `localStorage`），刷新令牌放 `HttpOnly; Secure; SameSite=Lax` Cookie，页面刷新时用刷新接口恢复 | XSS 外带窗口短；刷新令牌不可读 | 新增刷新端点/轮换/重放检测，改动最大；多标签页刷新并发需互斥 | 长期方向，非近期 |

**推荐**：本阶段维持方案 A（不替换认证体系），先完成加固项与验证；在具备 CSP、双模服务端开关和 Capacitor 真机/模拟器验证后，再以方案 B 为目标分阶段迁移；方案 C 作为长期方向记录。

### 5.2 方案 B（Cookie）安全设计要求

1. **Cookie 属性**：`HttpOnly; Secure; SameSite=Lax; Path=/api; Max-Age<=7d`（会话 Cookie 或与 JWT 同期）；`Domain` 不设置（仅当前主机），不使用 `SameSite=None`（除非未来确需跨站且已强制 HTTPS + CSRF 双重防护）。
2. **CSRF 防护**（Cookie 自动携带后必需）：
   - 所有会改变状态的请求（`POST/PUT/PATCH/DELETE`，含 `/api/auth/login`、`/logout`、`/api/data/*`、`/api/family/*`、`/api/interview/*`、`/api/upload/*`）要求：
     - `Origin`/`Referer` 校验（允许的显式来源白名单，复用/扩展现有 `buildCorsOptions`）；
     - 双提交 CSRF 令牌：可读 Cookie `fv_csrf`（非 HttpOnly、随机 256bit）或登录响应返回的 CSRF 令牌，客户端在 `X-CSRF-Token` 头发送；服务端常量时间比较；
     - 保持 JSON 写入的 `Content-Type: application/json` 要求（跨站简单表单无法伪装为 JSON）。
   - `SameSite=Lax` 阻止跨站 POST/PUT，但不阻止顶层 GET 导航；因此**所有状态变更接口必须禁止 GET**。
   - 登录/注册同样防登录 CSRF（攻击者以自己账号登录受害者）；`/api/auth/logout` 需 CSRF 令牌（防被强制登出，低危但应防护）。
3. **CORS 与代理**：若前端与 API 不同源（本地 Vite 代理、托管网关），需 `Access-Control-Allow-Credentials: true` 且 `Access-Control-Allow-Origin` 只能回显白名单具体来源（现有白名单策略兼容）；不能用 `*`；Cookie 的 `SameSite` 在跨站子域场景需重新评估（优先同源部署）。
4. **服务端双模**：新增开关（如 `AUTH_TRANSPORT=header|cookie|both`）：`both` 阶段优先读取 `Authorization`/`X-Auth-Token`，否则读取 Cookie；登录响应在 `both` 下同时返回 `token`（兼容旧客户端）并设置 Cookie；`/api/auth/me` 返回不变；退出同时清除 Cookie 与撤销 `sid`；`secure` 属性在 HTTPS（含反向代理）下启用。
5. **媒体签名 URL 不变**：媒体仍使用签名 URL + `sid` 校验，不使用 Cookie 授权媒体下载，避免 `<img>`/下载场景的 CSRF 与跨站泄露面；签名 URL 的 `sid` 仍需在下载时校验会话有效。
6. **迁移步骤**：
   - 阶段 0（已完成）：威胁模型、测试基线、CSP 需求梳理；
   - 阶段 1：服务端加入密码学强度的 CSRF 令牌签发/校验与双模读认证中间件（默认关闭 Cookie 写入）；补齐 CSRF/双模真实 HTTP 测试；
   - 阶段 2：客户端新增 `withCredentials` 配置（仅同源由浏览器自动处理；跨域需显式开启并验证 CORS），移除请求拦截器对 `localStorage` 令牌的强制依赖；保留一个发版周期的 `both` 回滚开关；
   - 阶段 3：Capacitor Android 模拟器（API 26/34/36）与真机验证 Cookie 持久化/退出清除/WebView 重启；若未来新增 iOS 工程，需单独验证 WKWebView Cookie 行为；
   - 阶段 4：切换为 `cookie` 模式并停止在 `localStorage` 写令牌，移除旧键并执行一次清理迁移；保留回滚到 `header` 模式的运维开关。
7. **回滚**：保留 `header` 模式代码路径与开关，遇兼容问题一键切回；客户端版本按“双模兼容”发布，避免旧客户端无法认证。

### 5.3 Cookie 与 Capacitor Android/iOS 兼容性评估

| 环境 | 当前事实 | Cookie 方案兼容性评估 | 置信度 |
|---|---|---|---|
| Web 浏览器/PWA（同源 HTTPS） | Vite/PWA，同源 `/api` | 标准 Cookie 可用；Service Worker 同源请求自动携带 Cookie；需处理 CSRF 令牌与离线队列重放 | 高（标准行为） |
| Web 本地开发（Vite 代理） | 开发服务器代理 `/api` | `localhost` 下 `Secure` Cookie 需例外或使用 HTTPS 开发；可通过环境开关处理 | 高 |
| Capacitor Android | `capacitor.config.ts` 加载远程 HTTPS 站点，`androidScheme:'https'`；CI 有 API 26/34/36 模拟器验收 | WebView 使用系统 CookieManager，远程 HTTPS 同源 Cookie（含 HttpOnly/Secure）预期可用，但 `SameSite` 行为、WebView 重启持久化、`CookieManager` 配置需在模拟器/真机实测；不配置 `SameSite=None` 风险更低 | 中（需实测） |
| Capacitor iOS | 【历史陈述修正】`client/ios` 工程自第 42 阶段已存在并接入 CI；`capacitor.config.ts` 加载远程 HTTPS（原历史陈述“仓库当前无 `ios/` 工程”作废，详见第 0 节） | WKWebView Cookie 与 ITP 对第三方/自定义 scheme 有差异：远程 HTTPS 同源（`server.url`）形态已在 iOS 26.5 模拟器实测通过；iOS 16、真机、`capacitor://localhost` 仍未验证（见第 0 节） | 中（模拟器远程 HTTPS 已验证；真机/iOS 16/本地打包源未验证） |
| Capacitor 远程加载+离线缓存 | 当前依赖远程站点 | Cookie 与 Service Worker 缓存不冲突；离线时无新请求，恢复联网后按 Cookie 鉴权 | 中 |
| 微信/第三方 WebView | 非当前交付范围 | 需按宿主 Cookie 策略单独评估 | 低 |

**结论**：Cookies 迁移在 Web 同源场景成熟；Android 需模拟器/真机验证后方可声称兼容；iOS 当前未构建，不能声明已验证。**本阶段不切换**，以避免在未验证前破坏现有 Capacitor 构建/验收。

## 6. 第三十五阶段已落地的改动与证据

- 新增 `client/tests/token-storage-r35.test.mjs`（3 项）：退出登录彻底清理与后续请求失效；多标签页（共享存储）令牌/数据失效、路由回登录页、无令牌不发起写入；客户端 2 MiB 预检不发起请求。
- 既有回归保持：`server/tests/auth-security-regression-r34.test.mjs`（退出后旧 Token/旧媒体 401、跨家庭、签名篡改等 6 项）、`tests/boundary.test.mjs`（JWT 攻击/退出/家庭边界 12 项）、`client/tests/session-isolation.test.mjs`（7 项）全部通过。
- 未改动认证架构、令牌格式、请求头或 Cookie 行为；未新增依赖。

## 7. 残余风险与后续建议

1. **R35-T1**：`localStorage` 令牌在 XSS 下可被读取（理论条件风险）；建议下一阶段在服务端响应头/构建层引入 CSP（先处理 `index.html` 内联脚本兼容），并继续依赖依赖门禁与代码审查。等级中。
2. **R35-T2**：多标签页已渲染数据无主动隐藏（T6）。建议短期在 `storage.js` 监听 `window.storage` 事件：令牌被移除/替换时触发页面级登出清理并跳转登录页；需配套浏览器/WebView 测试。等级中低。
3. **R35-T3**：无刷新令牌/短期访问令牌；7 天固定有效期在设备遗失场景风险中低。可作为方案 C 的一部分评估，不在本阶段实施。
4. **R35-T4**：本地归档明文与共用设备风险属既有设计/宿主层；如需设备级加密需单独设计（WebCrypto + 用户口令派生），不属于本阶段。
5. **R35-T5**：Cookie 迁移（方案 B）需按第 5.2 节阶段 0–4 推进；在 CSP、CSRF、Android/iOS 验证完成前不切换。

## 8. 第三十六阶段状态更新（2026-12-26）

本阶段**未替换认证架构**，Token 仍存 `localStorage`；但第三十五阶段的 R35-T1/T2/T4 中部分缓解措施已落地，详见 `docs/security/FRONTEND_SESSION_CSP_STAGE36.md`：

- **R35-T2（多标签页同步）已处理**：`storage` 事件单实例监听 + `sessionEpoch` 上传中止 + `App.vue` 强制重挂载旧页面；真实浏览器双页面 E2E 验证退出与账号切换同步。T6（已渲染 DOM 残余）由强制重挂载与 `clearMediaCache()` 缓解。
- **R35-T1（CSP 缺失缓解）已处理**：服务端 HTTP 响应头下发严格 CSP（`script-src` 无 `unsafe-eval`/`unsafe-inline`，内联 polyfill 用精确 SHA-256 hash；`style-src` 保留最小 `unsafe-inline`）；同源 XSS 仍需依赖代码审计与框架转义，CSP 降低内联脚本执行面但不消除 localStorage 同源读取能力。
- **退出异常分支已加固**：`onSessionCleared` 抛异常、配额耗尽、Token/用户清理失败、未完成上传均返回结构化错误并清除旧 Token、保留旧家庭数据与隔离阻断标记。
- **Cookie 迁移兼容性保留**：CSP 来源白名单与双模 `AUTH_TRANSPORT` 设计兼容；Android WebView/iOS 真机验证仍是方案 B 的迁移前置条件（历史原句“仓库暂无 `client/ios`”已过时：`client/ios` 现已存在，Android API 26/34/36 模拟器与 iOS 26.5 模拟器远程 HTTPS 形态已验证，真机仍未验证，见第 0 节）。

## 9. 第三十七阶段状态更新（2026-12-26）

本阶段针对第三十六阶段独立复核发现的 P1 缺口完成闭环，仍未迁移 Cookie、未更换认证架构，详见 `docs/security/SESSION_ISOLATION_CSP_STAGE37.md`：

- **账号切换归档失败旧 Token 残留已修复**：`persistSessionUserSafely()` 在 `onSessionCleared()` 抛异常、归档失败、旧凭证移除失败与新会话写入失败分支均尽力移除旧 Token，返回结构化错误，保留旧家庭数据与活动指针，绝不写入新账号 Token；隔离恢复页可达。
- **数据层上传硬门禁**：隔离阻断或 `sessionEpoch`/Token/家庭 ID 变化时，`storage.js` 与 `api.js` 所有上传、下载、hydrate、flush 入口 fail-closed，在途请求经 `AbortController` 尽力中止，不依赖页面跳转。
- **CSP 最小权限**：`font-src` 移除明文 `http://at.alicdn.com` 与未使用的 `fonts.gstatic.com`（Vite 构建期改写为 HTTPS），`connect-src` 移除无需授权的 `https://www.workbuddy.cn`；`script-src` 保持无 `unsafe-eval`/脚本 `unsafe-inline` 与精确内联 hash。
- **残余**：`style-src 'unsafe-inline'`（P4）待重构内联样式后移除；Cookie 迁移（方案 B）仍以 Android/iOS 真机验证为前置条件。

## 10. 第三十八阶段威胁模型更新与双模 AUTH_TRANSPORT 方案细化（2026-12-26）

本节只更新威胁模型、兼容性评估与迁移/回滚方案；**本阶段未迁移 Cookie、未修改认证传输架构、未修改 Token 格式/有效期/签名**，客户端 Token 仍存 `localStorage`（`familyvault_auth_token`）。

### 10.1 localStorage Token 的 XSS 风险现状与已落地缓解

| 项 | 现状 | 评估 |
|---|---|---|
| Token 存储位置 | `localStorage` 明文（键 `familyvault_auth_token`），所有同源脚本可读 | 同源 XSS 一旦执行即可窃取 Token，风险等级维持**中（P3 已接受）**；`HttpOnly` Cookie 才能从脚本读取面移除 Token |
| 脚本执行面 | `script-src 'self'` + 精确内联 polyfill SHA-256 hash，无 `unsafe-eval`、无脚本 `unsafe-inline` | 降低内联/外链未授权脚本执行面；不代表消除 XSS（同源打包脚本、第三方依赖、DOM XSS 仍需代码审计、转义与依赖门禁） |
| 样式执行面 | 第三十八阶段移除 `style-src 'unsafe-inline'`，仅精确放行家族档案 iframe `<style>` SHA-256 hash；Vue/Vant 动态样式走 CSSOM/CSS 变量 | 降低通过 CSS 注入/数据外泄（`background:url(...)`）面；新增内联样式必须改为 class/CSS 变量，未授权 `<style>`/style 属性被拦截 |
| 其他存储键 | `familyvault_current_user`、`familyvault__active_family`、家庭数据作用域键与归档键同为同源可读明文 | 与 Token 同级风险；共用设备残留见 R35-T4，退出/切换必须归档并清理活动会话（已在第三十六~三十八阶段加固） |
| 客户端数据层 | 隔离阻断/会话代数/Token/家庭 ID 门禁覆盖 `StorageManager` 与 `syncAPI`；同步请求携带 `expectedFamilyId`/`baseVersion` 并在失效时中止 | 降低 Token 被旧页面/迟到请求复用面；不改变 Token 可被同源脚本读取的事实 |

**结论**：CSP 样式收紧与跨标签页兜底是纵深防御，不替代 Cookie 迁移。要真正从读取面移除 Token，必须完成 10.8 的双模 Cookie 迁移并在 Web/Android/iOS 验证通过后切换。

### 10.2 Cookie 方案使用条件（供后续阶段执行）

若未来切换为 Cookie，必须同时满足下列条件，否则不得上线：

1. **HttpOnly**：会话 Cookie 必须 `HttpOnly`（禁止 JS 读取）；CSRF 令牌可放独立非 HttpOnly Cookie 或登录响应体，两者不得混用同一 Cookie。
2. **Secure**：仅通过 HTTPS 传输；`Secure` 在生产为强制项，本地 HTTP 开发环境须通过显式非生产开关例外处理，不得在生产关闭。
3. **SameSite**：默认 `SameSite=Lax`（或 `Strict`）；状态变更接口不得使用顶层 GET 导航绕过。若需要跨站嵌入/第三方场景才评估 `SameSite=None; Secure`，且须重新评估 CSRF 与隐私影响（当前产品无该需求）。
4. **作用域与命名**：`Path=/`（或 `/api`）、`Domain` 不设置（主机专属）；优先 `__Host-` 前缀（要求 `Secure`、`Path=/`、无 `Domain`）防止子域覆盖。
5. **有效期与刷新**：`Max-Age` 与服务端 `auth_sessions.expires_at` 一致；当前无刷新令牌，会话过期/撤销后服务端必须立即 401（与现有 `revokeAuthSession` 语义一致）。
6. **清除**：退出、会话撤销、归档失败阻断等路径必须同时 `Set-Cookie` 过期清除并撤销服务端 `sid`；不得只清客户端。
7. **媒体下载**：继续使用签名 URL + `sid` 服务端校验，不依赖 Cookie 授权媒体访问，避免 `<img>`/下载场景扩大 Cookie 暴露面。

### 10.3 CSRF 防护要求

Cookie 会随同源及部分跨站请求自动携带，必须引入完整 CSRF 防护（当前 Header 模式天然免疫，但迁移后必须补齐）：

- **不依赖单一手段**：`SameSite` 为第一层；叠加 `Origin`/`Referer` 白名单校验（仅允许显式配置的来源，缺失时按策略拒绝状态变更）；再叠加双提交 CSRF 令牌（随机 256bit，`X-CSRF-Token` 请求头，服务端常量时间比较）或同步器令牌。
- **接口方法约束**：所有状态变更必须为 `POST/PUT/PATCH/DELETE`，禁止用 GET 变更状态；写接口继续要求 `Content-Type: application/json`（multipart 上传单独校验 Origin + CSRF 头）。
- **登录/注册/退出 CSRF**：登录与注册需防「登录 CSRF」（攻击者让受害者登录攻击者账号），退出需 CSRF 令牌（低危但应防护）；`/api/auth/logout`、`/api/auth/login`、`/api/auth/register` 全部纳入。
- **文件上传/下载**：`/api/upload/*` 校验 Origin + CSRF 头；下载签名 URL 不依赖 Cookie，无需 CSRF 豁免。
- **失败语义**：CSRF 校验失败返回 403 明确原因，不执行任何状态变更；测试需覆盖缺头、错头、跨源 Origin、多标签页并发刷新令牌。

### 10.4 跨域请求与 CORS 约束

- 默认**同源部署**（Vite/PWA 与 API 同源，Staging/Docker 同源），Cookie 不跨域；`fetch`/axios 使用默认同源凭证即可。
- 若未来前后端不同源：服务端 CORS 必须显式白名单来源、`Access-Control-Allow-Credentials: true`，禁止 `Access-Control-Allow-Origin: *` 与反射任意 Origin；预检需允许 `X-CSRF-Token`/`X-Auth-Token`；客户端 `withCredentials` 仅在核实 CORS 后开启。
- 第三方云服务（WorkBuddy/高德/字体）不共享认证 Cookie；CSP `connect-src`/`img-src`/`font-src` 白名单保持最小化（第三十七/三十八阶段已收紧并核实真实请求）。
- 登录 OAuth 中继为整页导航，不携带应用会话 Cookie 到第三方；回调后由同源服务端重新签发会话。

### 10.5 登录、退出、会话撤销与跨标签页一致性

- **登录**：服务端创建 `auth_sessions` 记录（`sid` 绑定 JWT）；Header 模式返回 token；Cookie 模式同时 `Set-Cookie` + 返回 CSRF 令牌（不返回可读会话凭据或按双模兼容返回 token）。
- **退出**：`POST /api/auth/logout` 撤销当前 `sid`（幂等：无令牌/无效/已撤销返回成功不泄露信息）；清除 Cookie 与客户端本地会话；媒体签名链接因 `sid` 撤销立即 401。
- **会话撤销**：媒体访问、`/auth/me`、数据接口均实时校验 `auth_sessions`（未撤销、未过期）；第三十八阶段在归档失败+Token 清理失败的极端路径上增加**显式旧 Token 服务端撤销**兜底，确保其他标签页后续请求 401。
- **跨标签页**：`storage` 事件 + `BroadcastChannel` 即时通知（仅通知，不当作唯一事实来源）+ 恢复可见/bfcache 时共享存储比对与服务端 `/auth/me` 复核 + 服务端撤销；即使休眠漏收消息、标记无法落盘，旧会话也无法继续使用。Cookie 迁移后应改为服务端会话复核驱动，不依赖浏览器存储事件传播 Cookie 变化。

### 10.6 Android WebView Cookie 持久化评估

- 当前 Capacitor 配置加载远程 HTTPS 同源站点（`androidScheme: 'https'`），Android WebView 使用系统 `CookieManager`；HttpOnly/Secure 同源 Cookie 预期可持久化，但**必须实测**：
  - API 26/34/36 模拟器安装应用 → 登录 → 杀进程/重启设备 → 重新打开是否仍登录；
  - 退出登录后 Cookie 是否立即清除、WebView 重启后不复活；
  - `SameSite=Lax/Strict` 在 WebView 内 fetch/XHR 的携带行为；
  - 离线 Service Worker 缓存与 Cookie 会话过期后的恢复路径（无网络时不误判已登录）；
  - WebView 数据清理/多进程场景下 Cookie 丢失后的降级为重新登录，不得泄露旧账号数据。
- 在当前 CI 的 `android-emulator-acceptance` 基础上，迁移阶段应新增 `cookie-session-webview` 必需项；未验证前不得声称 Android Cookie 模式可用。

### 10.7 iOS 未来工程要求

- 【历史陈述修正】仓库自第 42 阶段起已有 `client/ios` 工程（本节标题“iOS 未来工程要求”及以下清单为第 35 阶段当时的前瞻要求；当前验证进度见文首第 0 节）。按该清单的核对结果：WKWebView 持久化 Cookie、重启恢复、退出清除已在 iOS 26.5 模拟器远程 HTTPS 形态验证；真机、iOS 16、`capacitor://localhost` 自定义 scheme 仍未验证。原前瞻要求保留如下：
  - WKWebView 使用 `WKWebsiteDataStore` 持久化 Cookie，需验证应用重启/升级后登录态、退出清除与 ITP 对第三方 Cookie 的限制；
  - 远程 HTTPS 同源加载时 Cookie 预期可用，但 `Secure`/`__Host-`/`SameSite` 行为与 `capacitor://localhost` 自定义 scheme 场景必须单独验证；若使用自定义 scheme 需评估代理/域名映射方案；
  - 必须补充真机/模拟器 Cookie 持久化、退出清除、媒体签名 URL 与深链回调测试，并在迁移方案阶段 3 中作为放行门槛。

### 10.8 双模 `AUTH_TRANSPORT` 迁移方案（设计，不在本阶段实施）

- **模式**：环境变量 `AUTH_TRANSPORT=header|cookie|both`（默认 `header` 保持现状；`both` 为迁移过渡与回滚窗口；`cookie` 为最终态）。
- **服务端读取优先级**：`both` 下先校验 `Authorization`/`X-Auth-Token`，否则读取 HttpOnly 会话 Cookie；二者指向同一 `auth_sessions` 校验逻辑；Cookie 模式仅读 Cookie（禁止隐式回退 Header 以防策略漂移，或按发布开关显式允许）。
- **登录/注册响应**：`header` 返回 token 不设 Cookie；`both` 同时返回 token 并 `Set-Cookie`（HttpOnly/Secure/SameSite=Lax）+ 返回 CSRF 令牌；`cookie` 不返回 token，仅 Cookie + CSRF 令牌。
- **退出/撤销**：所有模式均撤销 `sid`，Cookie 模式额外清除 Cookie；`both` 两者皆做。
- **客户端改造**：`api.js` 支持 `withCredentials`（同源默认即可）；Header 模式下保持现有拦截器与跨标签页逻辑；Cookie 模式下移除对 `localStorage` Token 的读取依赖，改为依赖 Cookie + `X-CSRF-Token`；`sessionGuard`/`storage` 的会话标识改为服务端 `/auth/me` 结果与本地隔离阻断状态，不存会话凭据。
- **分阶段落地**：
  - 阶段 0（已完成）：威胁模型、Cookie 属性/CSRF/CORS/WebView 评估基线、CSP 与跨标签页兜底完成；
  - 阶段 1：服务端新增 CSRF 令牌签发/校验、`AUTH_TRANSPORT` 开关与 Cookie 下发读取中间件（默认 `header`，CI 增加 `both`/`cookie` 真实 HTTP 测试）；
  - 阶段 2：客户端支持双模与 `withCredentials`、CSRF 头注入、去掉 Cookie 模式下的本地 Token 依赖；发布支持双模的客户端版本并保留一个发版周期；
  - 阶段 3：Android API 26/34/36 WebView Cookie 持久化/退出清除/重启回归；若新增 iOS 工程完成 10.7 验证；Staging 切 `both`/`cookie` 验收；
  - 阶段 4：生产默认切 `cookie`，停止写 `localStorage` Token 并清理旧键；保留 `header` 回滚路径与开关。
- **验收前置**：阶段 3 的 WebView/真机验证未通过，不得将生产默认切至 `cookie`。

### 10.9 回滚方案

1. **开关回滚**：`AUTH_TRANSPORT` 可随时从 `cookie` 切回 `both` 或 `header`（服务端滚动重启/配置热更新按部署流程）；切换后旧客户端仍可用 Header 模式。
2. **客户端兼容**：迁移阶段发布的客户端同时支持 `both`/`cookie` 读取（优先 Cookie，兼容返回 token），避免服务端回滚后客户端无法认证。
3. **Cookie 清理**：回滚到 `header` 后服务端仍应清除已下发 Cookie（或在 `both` 下忽略 Cookie），防止残留 Cookie 被其他路径误用；服务端继续校验 `auth_sessions` 撤销。
4. **数据与阻断**：回滚不得删除本地家庭数据/归档；若遇阻断态，沿用隔离恢复页归档→重试→重新登录流程。
5. **验证门槛**：回滚演练需纳入 Staging 升级/回滚验收脚本与真实浏览器/Android 回归，证明旧 Token/旧 Cookie 撤销后均 401 且正常登录可用。

### 10.10 第三十八阶段结论与残余风险

| 项 | 等级 | 说明 |
|---|---|---|
| `localStorage` Token 同源 XSS 可读 | 中（接受/待迁移） | 维持 R35-T1；CSP 严格化降低执行面但不消除，需按 10.8 迁移 Cookie |
| 双模迁移与 CSRF/Cookie 实现 | 中（计划） | 本阶段仅威胁模型与方案，未写代码；阶段 1 起需专项测试（CSRF/Origin/回滚/WebView） |
| Android WebView Cookie 持久化 | 中（待实测） | 远程 HTTPS 同源预期可用，但必须 API 26/34/36 实测；当前仍 Header 模式无此依赖 |
| iOS 工程与运行时覆盖（原“iOS 工程缺失”） | 中（部分未验证） | 【已更新】`client/ios` 工程自第 42 阶段存在；iOS 26.5 模拟器远程 HTTPS 形态已验收，但 iOS 16、真机、`capacitor://localhost` 未验证（详见第 0 节） |
| 跨标签页极端故障 | 低（已加固） | 第三十八阶段补齐 BroadcastChannel 通知、恢复复核、服务端撤销兜底与真实浏览器回归 |

## 11. 第四十阶段实施状态：双轨认证原型落地（2026-12-26）

> 本阶段落地第 10.8 节阶段 1 的服务端与阶段 2 的客户端双模原型；**生产默认仍为 `bearer`**，未完成跨平台验收前不得启用 `cookie`/`both`。

- **配置与门禁**：`server/src/config/authTransport.js` 支持 `AUTH_TRANSPORT=bearer|cookie|both`（空串与 `header` 归一为 `bearer`，非法值抛错 fail-closed）；`NODE_ENV=production` 时 `cookie`/`both` 必须显式 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`；`AUTH_COOKIE_SECURE` 生产禁止关闭。`assertSecurityConfig()` 与 `createApp()` 启动即校验。
- **Cookie 与 CSRF**：会话 Cookie `__Host-fv_session`（HttpOnly; Secure; SameSite=Lax; Path=/; 无 Domain; Max-Age=604800），CSRF Cookie `__Host-fv_csrf`（非 HttpOnly，双提交）；Cookie 值仍为 HS256 JWT（`iss=familyvault`、`aud=familyvault-api`、`sid`）。状态变更由 Origin 白名单 + `X-CSRF-Token` 常量时间校验保护，不仅依赖 SameSite。
- **凭证冲突**：`both` 模式同时出现 Bearer 与 Cookie 时必须同一用户同一 `sid`，否则 401 `auth-credential-conflict`/`auth-credential-invalid`；`cookie` 模式出现 Bearer 直接 401 `auth-transport-mismatch`；Cookie 失败不降级匿名；`cookie`/`both` 登录响应 `Cache-Control: no-store`，`cookie` 不返回 JWT。
- **客户端**：`client/src/utils/authTransport.js` + `api.js` + `storage.js`；Cookie 模式 `localStorage` 仅存非凭据标记 `cookie-session:<sessionTag>` 与 CSRF 令牌，不发送 Bearer 头，请求自动带 Cookie；退出带 `X-Session-Tag` 防旧标签页误撤销新会话。
- **验证状态**：真实 HTTP 测试 `server/tests/auth-cookie-security-r40.test.mjs`（9/9）与 `client/tests/auth-transport-r40.test.mjs`（7/7）通过；协议层模拟 Android WebView UA。**设备级 Android/iOS/macOS/Android Chrome 验收未执行**，第 10.6/10.7 节清单与 `scripts/android-emulator-acceptance.mjs` 的 `cookie-session-webview` 项留待第四十一阶段；10.10 节风险等级维持不变，直至设备级验收通过。
- 详细对比、设计与回滚见 `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md`。
