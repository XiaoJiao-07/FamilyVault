# FamilyVault 前端 Token 存储安全评估、威胁模型与 Cookie 迁移设计（第三十五阶段）

评估日期：2026-12-25
评估范围：`client/src/utils/api.js`、`client/src/utils/sessionGuard.js`、`client/src/utils/storage.js`、`client/src/router/index.js`、登录/退出/自动登录/会话恢复流程、`client/capacitor.config.ts`、服务端 `server/src/routes/auth.js` 与 `server/src/services/mediaAccess.js` 的令牌使用方式。
评估性质：**设计阶段威胁建模**。以下风险为基于当前实现的理论威胁与残余风险，**不是已证实的可利用漏洞**；本阶段未发现客户端源码中的 `v-html` / `innerHTML` 注入点，也未有证据表明存在实际 XSS 或令牌泄露事件。本阶段**不替换认证架构**，仅形成评估与迁移设计。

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
| 移动壳 | Capacitor Android 工程存在（`client/android`）；`capacitor.config.ts` 生产加载远程 `https://familyvault.app.workbuddy.host/?sharecode=...`，`androidScheme: 'https'`、`cleartext: false`；仓库当前无 `client/ios` 工程，也未配置 iOS 构建任务 |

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
| Capacitor iOS | 仓库当前无 `ios/` 工程、无 iOS 构建；`capacitor.config.ts` 若添加 iOS 同样加载远程 HTTPS | WKWebView Cookie 与 ITP 对第三方/自定义 scheme 有差异；远程 HTTPS 同源预期可用但未验证；`capacitor://localhost` 场景可能需要 `server.url`/Cookie 转发调整 | 低（未构建，需立项验证） |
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
- **Cookie 迁移兼容性保留**：CSP 来源白名单与双模 `AUTH_TRANSPORT` 设计兼容；Android WebView/iOS 真机验证仍是方案 B 的迁移前置条件，仓库暂无 `client/ios`。

## 9. 第三十七阶段状态更新（2026-12-26）

本阶段针对第三十六阶段独立复核发现的 P1 缺口完成闭环，仍未迁移 Cookie、未更换认证架构，详见 `docs/security/SESSION_ISOLATION_CSP_STAGE37.md`：

- **账号切换归档失败旧 Token 残留已修复**：`persistSessionUserSafely()` 在 `onSessionCleared()` 抛异常、归档失败、旧凭证移除失败与新会话写入失败分支均尽力移除旧 Token，返回结构化错误，保留旧家庭数据与活动指针，绝不写入新账号 Token；隔离恢复页可达。
- **数据层上传硬门禁**：隔离阻断或 `sessionEpoch`/Token/家庭 ID 变化时，`storage.js` 与 `api.js` 所有上传、下载、hydrate、flush 入口 fail-closed，在途请求经 `AbortController` 尽力中止，不依赖页面跳转。
- **CSP 最小权限**：`font-src` 移除明文 `http://at.alicdn.com` 与未使用的 `fonts.gstatic.com`（Vite 构建期改写为 HTTPS），`connect-src` 移除无需授权的 `https://www.workbuddy.cn`；`script-src` 保持无 `unsafe-eval`/脚本 `unsafe-inline` 与精确内联 hash。
- **残余**：`style-src 'unsafe-inline'`（P4）待重构内联样式后移除；Cookie 迁移（方案 B）仍以 Android/iOS 真机验证为前置条件。
