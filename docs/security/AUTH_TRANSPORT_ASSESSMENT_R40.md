# FamilyVault 第四十阶段：认证传输方式安全评估、Cookie 双轨方案与跨平台兼容性报告

执行分支：`fix/family-switch-data-leak`；基线 HEAD：`22b19c0567cfcc2c71c67b9adf1ad076c73d457b`；提交后新 HEAD 以 PR #2 最新提交与交付评论为准。  
范围：认证架构三方案对比、Cookie 安全机制设计、`bearer`/`cookie`/`both` 双轨原型、真实 HTTP 安全测试、跨平台兼容性评估、安全回滚方案。  
限制遵守：未修改 `main`、未合并 PR #2、未部署生产、未操作真实用户数据/备份/数据卷、未删除历史归档、未更换 SQLite/sql.js、未引入 Redis、未降低安全标准、未强制覆盖 plist 依赖、未擅自启用未经验证的生产认证模式；未验证项均明确标记。

---

## 1. 认证架构现状审查（任务一）

| 审查对象 | 现状与结论 |
|---|---|
| `server/src/routes/auth.js` | 认证守卫 `createAuthGuard`、登录/注册/退出、JWT 签发与校验（HS256、`iss=familyvault`、`aud=familyvault-api`、7d、`sid`）都在此；`authSessions` 持久化会话与撤销。本阶段保留全部校验并扩展为按传输模式解析凭证。 |
| `server/src/middleware/auth.js` | 原仓库不存在该文件；本阶段新建，承载 Cookie/Bearer 凭证提取、同名 Cookie 歧义检测、Origin 白名单校验、CSRF 双提交校验与模式解析。 |
| `server/src/config/security.js` | 原仓库不存在该文件；认证相关配置分布在 `server/src/config/env.js`（环境加载与 `assertSecurityConfig`）、`server/src/config/httpPolicy.js`（CORS、允许头、来源解析）与新增 `server/src/config/authTransport.js`（传输模式、生产门禁、Cookie 属性构造）。 |
| `client/src/utils/api.js` | Axios 实例与统一拦截器：第三十九阶段的 Token/`sessionEpoch` 绑定与 401 归属规则保留；本阶段增加传输模式识别、Cookie 模式不发送 Bearer 头、`withCredentials`、CSRF 头注入、会话标记与 `X-Session-Tag`。 |
| `client/src/utils/sessionGuard.js` | 会话归档、阻断与 `sessionEpoch` 逻辑不变；Cookie 模式通过非凭据标记 `cookie-session:<sessionTag>` 复用既有守卫，无需在 `localStorage` 写入 JWT。 |
| `client/src/utils/sessionSync.js` | 跨标签页广播与服务端复核逻辑不变；Cookie 模式仍由 `storage` 事件 + `BroadcastChannel` 同步非凭据会话标记，并以 `/auth/me` 复核 Cookie 会话有效性。 |
| `docs/security/TOKEN_STORAGE_THREAT_MODEL.md` | 第 10 节已给出 HttpOnly/Secure/SameSite、CSRF/Origin、CORS、WebView、iOS、双模迁移与回滚的设计基线；本阶段按该基线落地原型并补充第 11 节实施状态。 |

---

## 2. 三种方案对比（任务一）

| 维度 | 方案 A：继续使用 Bearer（现状） | 方案 B：仅 HttpOnly Cookie | 方案 C：Bearer + Cookie 双轨过渡 |
|---|---|---|---|
| XSS 风险 | 高：JWT 存于 `localStorage`，同源 XSS 一次 `localStorage.getItem` 即可窃取长期会话（当前 CSP 严格但不消除） | 低：会话 Cookie `HttpOnly`，JS 不可读；XSS 只能“以受害者身份发请求”，无法导出可离线复用凭据 | 过渡期取决于客户端：`both` 仍返回 token（客户端保存 Bearer 时风险同 A）；客户端切到 Cookie 读取模式后风险同 B |
| CSRF 风险 | 无 Cookie 认证，天然不受 CSRF 影响（但需防 XSS 窃取） | 有：必须 Origin 白名单 + CSRF 双提交 + SameSite=Lax 多层防护，不能只依赖 SameSite | 按认证来源区分：仅 Bearer 的旧客户端无需 CSRF（无 Cookie 自动携带）；实际由 Cookie 认证的状态变更强制 Origin+CSRF |
| Token 撤销能力 | 有：`auth_sessions` 持久化、`sid` 校验、退出撤销；媒体签名绑定 `sid` | 有且一致：Cookie 值仍为 HS256 JWT，撤销链路复用；另增 `X-Session-Tag` 防旧标签页误撤销新会话 | 有：两种凭据共用同一 `auth_sessions` 记录；`both` 下同时出现必须同用户同 `sid`，否则拒绝 |
| 多标签页同步 | `storage` 事件 + `BroadcastChannel` + `sessionEpoch`；Token 变化可被其他标签页观测 | `localStorage` 不再存凭据，无法靠 Token 变化间接判断；需保留非凭据会话标记 `cookie-session:<tag>` + 服务端 `/auth/me` 复核（已实现） | 同 B（`both` 下客户端仍保留 Token，兼容旧同步路径） |
| 桌面浏览器兼容性 | 已长期验证 | 同源 HTTPS 下标准能力（Chrome/Edge/Firefox/Safari），需注意 `__Host-` 要求 Secure+Path=/+无 Domain 且需 HTTPS/localhost | 兼容：浏览器忽略 Bearer 头或带 Cookie 均可工作 |
| Android WebView 兼容性 | 已由现有 Android 验收覆盖 | WebView 系统 `CookieManager` 支持 HttpOnly/Secure 同源 Cookie，但需设备级验证持久化/重启/清理（本阶段仅协议层与 UA 模拟，见第 7 节） | 兼容，且可在客户端切 Cookie 后保留服务端 `both` 回滚窗口 |
| iOS 未来兼容性 | WKWebView 下 Bearer 方案可用 | 需 `WKWebsiteDataStore` 持久化验证；`Secure`/`__Host-`/`SameSite` 与自定义 scheme 需单独验收；当前仓库无 `client/ios`，未验证 | 双轨可先以 Bearer 接入 iOS，再单独验证 Cookie 后切换 |
| 实施成本 | 0（现状） | 高：服务端 Cookie 生命周期、CSRF/Origin、CORS 凭证、客户端存储改造、跨标签页/归档回归、全部平台验收 | 中高：需同时维护两种模式与冲突拒绝、客户端双模、回滚演练；但可分阶段发布与一键回退 |
| 回滚成本 | 不适用 | 中：需同时回滚服务端与客户端；若旧客户端不支持 Cookie 则无法回滚到 Bearer | 低：服务端环境变量切回 `bearer`，旧客户端继续使用 Bearer；已签发 Cookie 通过过期响应头或会话撤销失效 |

**结论**：继续以 Bearer 为默认（方案 A 的现状保持），把方案 C（双轨）作为唯一可落地的迁移路径，方案 B 作为双轨稳定后的最终态。本阶段只交付“隔离测试环境可切换的双轨原型 + 安全门禁”，**生产默认仍为 `bearer`**；生产启用 `cookie`/`both` 必须显式设置 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`，否则启动/请求 fail-closed。

---

## 3. Cookie 安全机制设计（任务二）

### 3.1 Cookie 属性（`server/src/config/authTransport.js`）

| 项 | 会话 Cookie | CSRF Cookie |
|---|---|---|
| 名称（Secure） | `__Host-fv_session` | `__Host-fv_csrf` |
| 名称（仅非生产 `AUTH_COOKIE_SECURE=false`） | `fv_session` | `fv_csrf` |
| HttpOnly | 是 | 否（双提交令牌需由 JS 读取并写入 `X-CSRF-Token`；非会话凭据） |
| Secure | 是（生产禁止关闭；`AUTH_COOKIE_SECURE` 非 true/false 抛错） | 同左 |
| SameSite | `Lax` | `Lax` |
| Path | `/` | `/` |
| Domain | 不设置（仅当前主机；配合 `__Host-` 防子域覆盖/注入） | 同左 |
| Max-Age / Expires | 604800 秒 / 对应 UTC 时间（与 JWT 7d 一致） | 同左 |
| 值 | HS256 JWT（`iss`/`aud`/`sid` 校验不变；`encodeURIComponent`） | 32 字节随机 hex（`crypto.randomBytes(32)`） |
| 清除 | `Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT` + 原属性 | 同左 |

### 3.2 服务端生命周期

- **登录/注册**（`POST /api/auth/login`、`POST /api/auth/register`）：
  - `bearer`：保持原响应 `{ success, token, user, ... }`，不签发 Cookie（若请求残留旧 Cookie 则顺手下发过期头清除）。
  - `cookie`：不返回 JWT，设置会话 Cookie + CSRF Cookie，`Cache-Control: no-store`，响应 `{ success, transport:'cookie', csrfToken, csrfCookieName, sessionTag, user, ... }`。
  - `both`：同时设置 Cookie 并返回 `token`，响应标记 `transport:'both'`。
  - `sessionTag = deriveSessionTag(sid)`：域分离 SHA-256 前 32 hex，用于退出时标识“发起时的会话”，不可反推 `sid`，非凭据。
- **认证解析（`createAuthGuard`）**：
  - `bearer`：仅读请求头（`X-Auth-Token` 优先，其次 `Authorization: Bearer`），忽略 Cookie；
  - `cookie`：出现 Bearer 头直接 401 `auth-transport-mismatch`（不静默回退），必须有 Cookie；会话 Cookie 缺失/无效/过期/已撤销/歧义均 401，**不降级为匿名访问**；
  - `both`：仅一种凭据时按该凭据认证；两者同时出现时必须都有效且 `sub`（用户）与 `sid`（会话）完全一致，否则 401 `auth-credential-conflict` 或 `auth-credential-invalid`；**绝不静默挑选其中一个身份**；
  - 成功设置 `req.user`、`req.authSessionId`、`req.authVia`、`req.authTransportMode`。
- **退出**（`POST /api/auth/logout`）：
  - 按模式选择凭证；`both` 同时出现冲突凭据返回 401；
  - Cookie 认证时强制 Origin + CSRF（无法解析当前会话时仍校验 Origin）；
  - 请求携带 `X-Session-Tag` 且与当前 Cookie 会话不一致：返回 `{ success:true, revoked:false, sessionChanged:true }`，**不撤销新会话、不清除新 Cookie**，避免旧标签页退出误伤新登录；
  - 否则持久化撤销 `sid`（`revokeAuthSession`），并在 Cookie 模式下下发会话/CSRF 过期头；`Cache-Control: no-store`。
- **过期/撤销**：JWT 过期、服务端 `auth_sessions.expires_at` 到期或已撤销、Cookie 被篡改，均 401；退出后重放旧 Cookie 401。

### 3.3 Origin 白名单与 CSRF（不依赖 SameSite）

- **Origin 来源（第四十阶段第三轮补修：生产最小信任边界）**：CORS 与 Cookie Origin 校验共用 `httpPolicy.resolveTrustedOrigins` 唯一事实源与 `parseTrustedOrigin` 严格解析器：生产默认仅含最小移动端可信来源（`https://localhost`、`capacitor://localhost` 精确匹配），**不信任明文 `http://localhost`**；仅非生产环境显式包含 `DEV_ORIGINS`（含 `http://localhost` 与本地 Vite 端口），生产绝不依赖开发环境白名单。另加显式 `CORS_ALLOWED_ORIGINS`、经 `parsePublicBaseUrl` 严格校验的 `PUBLIC_BASE_URL` origin（生产要求 https）与请求同源（`protocol://Host`，使用 `normalizeHostHeader`）；`PUBLIC_BASE_URL` 非法配置直接抛错拒绝启动/请求，不再静默忽略。拒绝 `null`、含逗号、非规范 origin、通配符 `*`、非法域名/凭据/路径/查询/片段与任意自定义 scheme；`capacitor://localhost` 通过精确匹配而非 `URL.origin`（对自定义 scheme 返回 `null`）放行。
- **Origin 规则**：`cookie` 模式的登录/注册与 Cookie 认证的状态变更 `required=true`（缺失 → 403 `origin-required`）；`both` 模式登录/注册可选但出现非法即拒绝；安全方法携带 Origin 时同样校验合法性。非法 → 403 `origin-not-allowed`。
- **CSRF 规则**：`verifyCsrfToken` 要求 `X-CSRF-Token` 头存在、与 `__Host-fv_csrf` Cookie 常量时间相等（`crypto.timingSafeEqual`，长度一致且 ≥32）；缺失 → 403 `csrf-token-missing`，不匹配 → 403 `csrf-token-invalid`。
- **触发范围（`enforceCookieCsrf`）**：仅当请求**实际由 Cookie 认证**（`via === 'cookie'`）时，对 `POST/PUT/PATCH/DELETE` 强制 Origin + CSRF；仅 Bearer 认证的旧客户端在 `both` 模式下无需 CSRF，保持兼容；被拒请求不落库。
- **CORS 凭证（`httpPolicy.js`）**：`AUTH_TRANSPORT` 为 `cookie`/`both` 时 `credentials: true` 且允许头增加 `X-CSRF-Token`、`X-Session-Tag`；默认 `bearer` 完全不变（既有 `cors-policy.test.mjs` 的 `access-control-allow-credentials === null` 断言保持通过）。

---

## 4. 双轨认证原型实现（任务三）

| 文件 | 变更 |
|---|---|
| `server/src/config/authTransport.js`（新增） | `resolveAuthTransportConfig`：模式解析（`bearer`/`cookie`/`both`，空串与 `header` 归一为 `bearer`，非法抛错）；生产门禁（非 `bearer` 需 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`）；`AUTH_COOKIE_SECURE` 校验；Cookie 构造/清除辅助；`generateCsrfToken`。 |
| `server/src/middleware/auth.js`（新增） | `extractBearerToken`、`getCookieValue`（同名不同值 → 歧义）、`readPresentedCredentials`、`isOriginAllowed`/`validateOrigin`、`verifyCsrfToken`、`enforceCookieCsrf`、`resolveRequestTransportConfig`。 |
| `server/src/routes/auth.js` | `createAuthGuard(resolveDb, guardOptions)` 支持模式解析与冲突拒绝，兼容原导出；登录/注册统一走 `sendAuthSuccess`；退出按模式撤销并清 Cookie；`/me`、登录/注册、退出均 `Cache-Control: no-store`。 |
| `server/src/routes/data.js`、`server/src/routes/upload.js` | 守卫调用传入 `{ transport: deps.authTransport }`，测试可注入配置；生产走 `app.locals` / `process.env`。 |
| `server/src/services/authSessions.js` | 新增 `deriveSessionTag(sid)`。 |
| `server/src/config/env.js` | `assertSecurityConfig()` 解析传输配置并返回 `authTransport: { mode, cookieEnabled, secure }`，配置非法启动失败。 |
| `server/src/config/httpPolicy.js` | 按模式开启 CORS `credentials` 与新增允许头。 |
| `server/src/app.js` | 启动即解析传输配置（fail-fast），挂载 `app.locals.familyvaultAuthEnv`、`app.locals.authTransportConfig`。 |
| `client/src/utils/authTransport.js`（新增） | 传输模式存储键 `familyvault_auth_transport`、CSRF 令牌/ Cookie 名键、`cookie-session:<tag>` 标记；`getCsrfToken` 优先读 `document.cookie`；`getCsrfHeaders` 仅对 unsafe 方法在非 bearer 模式返回头；`buildFetchAuthHeaders` 供 `storage.js` 的 fetch 使用。 |
| `client/src/utils/api.js` | 请求拦截器按模式处理：`cookie` 不发送任何 Bearer 头、`both` 带 CSRF、`withCredentials=true`；登录/注册按 `data.transport` 生成会话标记或 JWT 并保存传输元数据；退出携带 `X-Session-Tag`、`sessionChanged:true` 时不清理新会话；`revokeTokenBestEffort` 在 Cookie 模式携带会话标签。 |
| `client/src/utils/storage.js` | `performPush` 与 `hydrate` 的 fetch 头改为 `buildFetchAuthHeaders`（bearer 行为不变；cookie 模式不携带 Bearer、带 CSRF）。 |

**约束核对**：默认生产配置保持 `bearer`；生产 `cookie`/`both` 无显式验收开关会被拒绝；`both` 不允许两种凭证对应不同用户/会话；Cookie 认证失败一律 401（不降级匿名）；登出同时撤销服务端会话与清除 Cookie；原有 `auth_sessions` 撤销与 HS256/issuer/audience/sid 校验未改动。

---

## 5. 真实安全测试证据（任务四）

测试均使用真实 HTTP 请求（服务端：真实 Express + 真实 sql.js 内存库 + `fetch` + 自建 Cookie Jar；客户端：真实 Node HTTP 服务 + 真实 Axios 拦截器 + `fetch`），不做源码字符串断言。

- `server/tests/auth-cookie-security-r40.test.mjs`：**9/9 通过**
  1. 配置：默认 bearer；生产 `cookie`/`both` 未设验收开关抛错；生产 `AUTH_COOKIE_SECURE=false` 抛错；非法模式抛错；`__Host-` 前缀。
  2. Cookie 签发与属性：`HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/`、无 `Domain`、`Max-Age=604800` 与 `Expires`；CSRF Cookie 非 HttpOnly 且等于响应 `csrfToken`；会话 Cookie 为合法 HS256 JWT（`iss`/`aud`/`sid`）；`sessionTag === deriveSessionTag(sid)`；`/auth/me` 200、匿名 401；cookie 模式带 Bearer 401 `auth-transport-mismatch`；响应体无 `token`。
  3. 过期与篡改：过期 JWT Cookie、服务端会话过期、篡改 Cookie 均 401。
  4. CSRF 与 Origin：缺 CSRF 403 `csrf-token-missing`、错 CSRF 403 `csrf-token-invalid`、非法 Origin 403 `origin-not-allowed`、缺 Origin 403 `origin-required`；被拒写入不落库；合法 PUT 200 并读回；登录缺 Origin/非法 Origin 均 403；退出缺 CSRF 403 且会话仍有效。
  5. 白名单与 CORS：`CORS_ALLOWED_ORIGINS` 配置来源可注册/访问；预检 204 带 `access-control-allow-credentials: true` 与 `X-CSRF-Token`；非法来源无 CORS；bearer 默认 `credentials` 未启用且无 `X-CSRF-Token`。
  6. 主动清除与退出：错误 `X-Session-Tag` 返回 `sessionChanged:true, revoked:false` 且不清 Cookie、不撤销新会话；正常退出发送过期 Cookie（`Max-Age=0`、`Expires` 1970、HttpOnly 区分、无 Domain）；重放旧 Cookie 401。
  7. 双轨冲突：Cookie A + Bearer B 401 `auth-credential-conflict`（写入同样拒绝）；同用户不同 `sid` 401；篡改任一凭据 401 `auth-credential-invalid`；同 `sid` Bearer+Cookie 无 CSRF 的 PUT 200；`both` 下仅 Cookie 且无 CSRF 的 PUT 403。
  8. 双轨登录/退出：登录返回 `transport:'both'` + token + Cookie；仅 Bearer 可访问；仅 Cookie 可 PUT；仅 Cookie 缺 CSRF 退出 403；Bearer 退出撤销同 `sid`、清除 Cookie、旧 Cookie/旧 Bearer 均 401；`bearer` 模式保持旧响应无 Cookie、PUT 无 Origin/CSRF 200、退出 200 后旧 Token 401。
  9. Android WebView 协议层模拟：Android 14 `wv` User-Agent 下 Cookie 持久化到新会话对象后 `/auth/me` 200、PUT 200、带 `X-Session-Tag` 退出 200、旧 Cookie 401。
- `client/tests/auth-transport-r40.test.mjs`：**7/7 通过**
  1. 默认 Bearer 兼容：localStorage JWT、请求头携带、无 Cookie/CSRF、`storage.hydrate(true)`、`syncAPI.uploadData` 成功、退出清理。
  2. Cookie 登录：localStorage 仅 `cookie-session:<32hex>` 标记（非 JWT，无 `.` 分段）、传输模式 `cookie`、CSRF 令牌 64 hex、Cookie 名 `__Host-fv_csrf`；`dataAPI.getAll`/`storage.hydrate` 仅 Cookie；`syncAPI.uploadData` 带 `X-CSRF-Token`+Origin 成功并落库。
  3. Cookie 退出：请求带 Cookie + `X-CSRF-Token` + `X-Session-Tag`、无 Authorization；服务端会话失效、Cookie Jar 清空、localStorage 键清空、归档 1 份、未阻断；旧 Cookie 重放 401。
  4. Cookie 401 清理与归档：服务端会话失效后 `checkAuth` 返回 `loggedIn:false`，存储清空、归档 1 份、不阻断。
  5. Cookie 注册与已有会话保护：登录失败不清已有标记/用户/Cookie，`checkAuth` 仍登录。
  6. `both` 模式：localStorage 保留 JWT、传输标记 `both`、Cookie 存在、GET 同时携带两者、退出同时清理、旧 Cookie 重放 401。
  7. Android WebView UA 协议层：`wv` UA 下仅 Cookie 读取、hydrate、带 CSRF 写入、退出清空。
- 定向回归：`server/tests/auth-jwt-hardening-r33.test.mjs`、`auth-security-regression-r34.test.mjs`、`security-config.test.mjs`、`cors-policy.test.mjs` 共 28/28 通过；`client/tests/auth-401-session-race-r39.test.mjs` 16/16 通过。全量本地回归结果见第 8 节。

---

## 6. 安全回滚方案（任务六）

| 场景 | 操作 | 效果与保证 |
|---|---|---|
| 恢复 Bearer 模式 | 将服务端 `AUTH_TRANSPORT` 设为 `bearer`（或留空）并重启（先停旧、再启新单实例） | 服务立即只认请求头；不签发 Cookie；登录响应恢复 `{ success, token }`；旧客户端零改动继续可用；`both` 期间客户端保留的 Bearer token 可直接继续使用 |
| 关闭 Cookie 模式 | `AUTH_TRANSPORT=bearer`；如需强制失效全部已签发 Cookie，额外执行服务端会话撤销（`auth_sessions` 持久化撤销 / 数据库 `recovery-pending` 流程），或等待已签发 Cookie 7 天自然过期 | 回滚后 `bearer` 模式忽略 Cookie 请求头，残留 Cookie 不会被当作认证凭据；已签发 Cookie 在回滚前若被窃取仍可能有效，直至会话撤销或过期，故敏感事件后必须撤销会话 |
| 双轨切换 | `bearer → both → cookie` 逐级切换；`both` 期间新旧客户端并存；客户端按登录响应 `transport` 自动适配 | 双轨下两种凭据同用户同 `sid` 才通过，冲突拒绝；旧客户端仅 Bearer 路径不受 CSRF 影响；新客户端可用 Cookie 并回退到 Bearer |
| 已签发 Cookie 的撤销策略 | 单个会话：退出 `/api/auth/logout` 撤销 `sid` 并清除 Cookie；全部会话：执行既有会话全量撤销流程（保留 SQLite/sql.js 与持久化）；或回滚后忽略并等待过期 | 撤销持久化到 `auth_sessions`，重放旧 Cookie 401；媒体签名 URL 因 `sid` 撤销同时失效 |
| 服务端会话兼容 | 三种模式共用同一 `auth_sessions` 表与 JWT 校验（HS256/`iss`/`aud`/`sid`），不迁移/不改库结构 | 模式切换不导致已有用户被登出（Bearer token 仍有效）；Cookie 模式下客户端本地仅有非凭据标记，切换后重新登录即可恢复 |
| 配置错误 fail-closed | `AUTH_TRANSPORT` 非法值、生产未设 `AUTH_COOKIE_ROLLOUT_ACCEPTED` 启用 `cookie`/`both`、生产 `AUTH_COOKIE_SECURE=false` 或非法值：启动（`assertSecurityConfig`/`createApp`）直接抛错拒绝启动；运行期配置非法请求返回 503 `auth-config-invalid` | 不会静默回退到弱配置或匿名访问；修复配置后重启恢复 |
| 旧客户端兼容验证 | 由 r40 服务端测试 8、客户端测试 1、既有 `auth-jwt-hardening-r33`/`auth-security-regression-r34`/`cors-policy` 与 `auth-401-session-race-r39` 验证：`bearer` 模式下旧响应结构、请求头、无 CSRF/Origin 要求、退出与撤销均保持 | 回滚不需要同步发布客户端；旧版客户端无需迁移数据；本地家庭数据/归档保留 |

**回滚不导致数据不可访问**：模式切换只影响认证传输，不改变家庭数据表、同步协议、归档结构或本地存储键（Cookie 模式新增的传输元数据键在回滚后由客户端清理或忽略）；不删除任何历史归档。

---

## 7. 跨平台兼容性评估（任务五）

| 平台 | 状态 | 证据与说明 |
|---|---|---|
| Windows 桌面浏览器 | 部分验证 | 本机（Windows）通过全部既有 Playwright 浏览器 E2E（release-browser 6/6、pwa-offline 1/1、media-cache 6/6、session-csp 11/11、session-isolation 1/1+5/5）与真实 HTTP/Axios Cookie Jar 回归（r40 服务端 9 项 + 客户端 7 项）；`__Host-` 在 `https`/`localhost` 安全上下文下由浏览器强制 Secure+Path=/+无 Domain。**未在真实桌面浏览器窗口内执行 Cookie 模式端到端登录/退出 E2E**（既有浏览器 E2E 均为默认 bearer 模式），标记该部分未验证，列入第四十一阶段 |
| macOS 桌面浏览器 | 未验证 | 本地与 CI Linux/Windows 环境均未运行 macOS 实机浏览器；与 Windows 使用同一标准 Cookie 语义（HTTP/Axios Cookie Jar 已覆盖属性与生命周期）。**macOS 实机 Safari/Chrome 验收未执行**，发布前补验 |
| Android WebView（协议层 + 设备级） | 已通过设备级验收（第四十一阶段，含补修） | r40 协议层模拟见上文；第四十一阶段已在 API 26/34/36 模拟器完成真实 WebView Cookie 生命周期验收（`--cookie-acceptance` 入口，`cookie-session-webview` 必需项）。第四十一阶段补修新增仅验收构建包含的原生桥 `__fvNativeCookieBridge`，在真实登录/退出后调用 Android 原生 `CookieManager.getCookie(url)` 与后台线程 `CookieManager.flush()` 同步落盘（不以固定等待为判据），并复核 flush 前后 Cookie 摘要；证据全部脱敏为 SHA-256 摘要。API 26 镜像自带 WebView 69 的 `getCookie` 存在 Chromium M74 之前的 SameSite 过滤缺陷，该 API 以 `document.cookie` + CDP 原生存储 + `flush` 后 SQLite 落盘扫描 + 重启功能恢复验证（见 12.1.1），API 34/36 严格使用 `getCookie` 链路。**未在实体 Android 真机执行**（仅 CI 模拟器） |
| Android Chrome | 未验证 | 与桌面 Chromium 同源 Cookie 语义；由标准 HTTP/Cookie Jar 测试与既有 Linux 浏览器 E2E 覆盖基础行为。**设备级 Android Chrome 未执行**，标记未验证 |
| iOS | 未验证（无 `client/ios` 工程与测试环境） | 仓库无 iOS 工程，本阶段不声称 iOS 验收。兼容设计：WKWebView 使用 `WKWebsiteDataStore` 持久化 Cookie；远程 HTTPS 同源下 `HttpOnly`/`Secure`/`SameSite=Lax` 为标准行为；若未来采用 `capacitor://localhost` 自定义 scheme，需评估代理/域名映射以避免 `Secure`/`__Host-` 失效，并在服务端 Origin 白名单显式配置；后续验收计划：新增 iOS 工程后按 `TOKEN_STORAGE_THREAT_MODEL.md` 10.7 验证登录态重启保持、退出清除、ITP 限制、媒体签名 URL 与深链回调，全部通过前 iOS 保持 Bearer |

**Android Cookie 设备级验收计划（第四十一阶段已落地，补修见第 12 节）**：`android-emulator-acceptance.mjs` 已增加受控 Cookie 模式分支（`--cookie-acceptance`；测试服务端注入 `AUTH_TRANSPORT=cookie`、`AUTH_COOKIE_ROLLOUT_ACCEPTED=true`），新增 `cookie-session-webview` 必需项：真实 UI 注册/登录 → 原生 Cookie 存储与安全属性校验 → 强杀重启仍登录（两轮）→ 数据读写 → UI 退出清除且重启不复活 → 旧 Cookie 重放 401 → logcat 无崩溃。第四十一阶段补修把持久化判据从固定等待替换为原生 `CookieManager.flush()`；API 26/34/36 全部通过前，生产仍保持默认 `bearer` 与 `AUTH_COOKIE_ROLLOUT_ACCEPTED` 门禁。

---

## 8. 本地回归与验收结果

| 项目 | 实际结果 |
|---|---|
| 根目录 `npm test` | 22/22 通过 |
| 服务端全量 `node --test server/tests/*.test.mjs` | 353 项：351 通过、2 项 Linux 专属跳过、0 失败（含新增 r40 9 项） |
| 客户端全量 `node --test client/tests/*.test.mjs` | 100/100 通过（含 r40 7 项、r39 16 项） |
| 浏览器 E2E | release-browser 6/6、pwa-offline 1/1、media-cache 6/6、session-csp-r36 11/11、session-isolation-r37 1/1、session-isolation-r38 5/5 |
| 构建与 PWA | `npm run build` 成功（precache 78）；`verify-client-build` `CLIENT_BUILD_RESULT ok=true, errors=0` |
| Staging 验收 | 11/11 通过（`CSP=ok(hash匹配)`） |
| 升级验收 | 6/6 通过（Schema v3 升级、幂等、失败拒绝） |
| 依赖门禁 | `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；`npm audit` total=0；处置 26=19 fixed+7 accepted（plist 维持 accepted） |
| Windows NTFS / Node 24/26 / Docker / Android API 26/34/36 | 本地无对应运行时/模拟器/Docker 环境，以提交后 GitHub Actions Run 与 PR #2 交付评论为准，不在提交前预写 |

关键约束：未删除、未跳过、未放宽任何既有测试；新增 r40 测试均为真实 HTTP 请求（服务端真实 Express + sql.js 内存库 + Cookie Jar；客户端真实 Node HTTP 服务 + 真实 Axios 拦截器）。

---

## 9. 残余风险

| 风险 | 等级 | 说明 |
|---|---|---|
| Cookie 模式设备级未验收（Android/iOS/Android Chrome） | 中（门禁保护） | 生产默认仍 Bearer 且需显式开关；未完成设备级验收前不得启用 `cookie`/`both` |
| Cookie 模式多标签页同步依赖非凭据标记 + `/auth/me` 复核 | 低 | 标记不含凭据；跨标签页退出/切换由服务端撤销兜底；极端离线下的同步延迟与既有 Bearer 一致 |
| `both` 模式客户端仍保存 Bearer token（过渡期） | 中（过渡） | 双轨仅作为迁移窗口；客户端切到 Cookie 读取模式后不再保存 JWT；`both` 不应用于长期生产态 |
| 同名 Cookie 歧义/子域注入 | 低 | `__Host-` 无 Domain 限制主机；同名不同值 401 `auth-cookie-invalid`；CSRF 与会话 Cookie 分离 |
| CSRF 令牌存于 localStorage 回退 | 低 | 优先从 `document.cookie` 读取；XSS 本身已可发起同源请求，CSRF 令牌非会话凭据；会话 Cookie 仍 HttpOnly |
| macOS / iOS 真机未验证 | 中 | 如实标记未验证；发布前补验 |

---

## 10. 第四十一阶段建议

1. 在 Android 模拟器验收中落地 `cookie-session-webview` 必需项（API 26/34/36），覆盖 Cookie 持久化、重启恢复、退出清除与旧 Cookie 401，并以 `AUTH_TRANSPORT=cookie` 跑通完整 UI 流程后再评估 Staging 切换 `both`。
2. 在 Linux/Windows CI 增加浏览器 E2E：`both`/`cookie` 模式下登录、退出、401 清理与多标签页同步，并验证 `__Host-` 与 `SameSite=Lax` 实际携带行为；在 macOS 实机补验 Safari/Chrome。
3. 为 `both` → `cookie` 生产迁移制定发布窗口与回滚演练脚本（含会话全量撤销、旧 Cookie 重放 401、旧客户端 Bearer 兼容），并评审是否把 `AUTH_COOKIE_ROLLOUT_ACCEPTED` 升级为更细粒度的发布清单门禁。
4. 评估 Cookie 模式下 `mediaAPI` multipart 上传、Service Worker 离线恢复与媒体签名 URL 的专项回归；补充客户端 CSRF 令牌轮换与多标签页并发写入测试。
5. 若引入 `client/ios`，按 10.7 清单完成 WKWebView Cookie 持久化/清除与自定义 scheme 兼容验收后再在 iOS 启用 Cookie 模式。

---

## 11. 第四十一阶段：`bearer → both → cookie` 迁移窗口与回滚演练（隔离环境）

本节为**技术方案与隔离环境演练记录**，不构成生产灰度授权。生产默认仍为 `bearer`；`AUTH_COOKIE_ROLLOUT_ACCEPTED` 门禁、HTTPS/Secure/`__Host-`/SameSite/Origin 白名单/CSRF 双提交要求均不降低。演练脚本：`scripts/migration-rollback-drill-r41.mjs`（仅在临时目录内启动隔离服务端与内存/临时数据库，不接触真实用户数据、真实备份或生产配置）。

### 11.1 三阶段迁移计划与进入/退出条件

| 阶段 | 灰度范围 | 进入条件 | 退出条件（进入下一阶段） | 中止/回退触发 |
|---|---|---|---|---|
| P0 `bearer`（当前生产默认） | 全量 | 现状 | 完成第四十一阶段全部设备级/浏览器级验收并经独立复核 | — |
| P1 `both` | 先内部账号/隔离 Staging，再按 1% → 10% → 50% 客户端分批；Android/桌面新客户端优先 | ① Cookie 模式设备级（API 26/34/36 WebView）与 Windows/macOS 浏览器 E2E 全通过；② multipart、SW 离线恢复、CSRF 轮换、多标签页并发验收通过；③ 监控看板与回滚脚本就绪；④ 显式 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true` 且 HTTPS 部署 | 连续观察窗口内登录失败率、Cookie 缺失率、CSRF 拒绝率、401 比例均在阈值内（见 11.2），且无跨账号/跨家庭数据串传事件；旧客户端 Bearer 路径零回归 | 任一指标超阈值、出现凭据冲突导致的合法用户被登出、Origin/CSRF 误拒绝、或会话撤销异常 → 立即回 P0 |
| P2 `cookie` | 同上分批，保留 `both` 回滚窗口至少一个完整观察周期 | ① P1 全量灰度稳定；② 客户端不再保存 JWT 的比例达到发布目标且旧客户端已升级完成；③ 回滚演练（11.3）通过 | 稳定观察期结束后关闭 `both` 兼容分支前，须再次复核媒体签名 URL、SW 离线恢复与多标签页行为 | 出现旧客户端无法登录（无 Bearer 回退）、CSRF 轮换误清会话或 Cookie 持久化设备级缺陷 → 回 P1，必要时回 P0 |

`both` 仅作为**迁移窗口**，不作为长期生产态：该模式客户端仍保存 Bearer JWT，长期保留会抵消 HttpOnly Cookie 的 XSS 收益。

### 11.2 监控指标与阈值建议

| 指标 | 定义/采集点 | 建议阈值（观察窗口内） |
|---|---|---|
| 登录失败率 | `/api/auth/login` 非 2xx / 总尝试，按 transport 与客户端版本分组 | 相对 `bearer` 基线增幅 < 0.5pp，且无集中设备/版本聚集 |
| Cookie 缺失率 | Cookie 模式下 `/api/auth/me` 与状态变更请求中 `401 auth-cookie-*` / 无 `__Host-fv_session` 比例 | < 0.2%；Android WebView 重启场景单独统计，> 0 即视为设备级缺陷 |
| CSRF 拒绝率 | `403 csrf-*` / 状态变更请求总数 | < 0.1%；出现同源正常流程被拒立即中止 |
| 401 异常比例 | 全部 401 按 `reason` 分组（`auth-credential-conflict`、`auth-credential-invalid`、`auth-cookie-invalid`、`auth-transport-mismatch`） | 冲突类 401 仅在真实双凭据异常时允许；正常用户路径出现即中止 |
| Origin 拒绝率 | `403 origin-*` 按 Origin 分组 | 已知白名单来源被拒 = 0；未知来源拒绝属预期，需单独看趋势 |
| 会话撤销状态 | `auth_sessions` 中 `revoked_at` 写入速率、撤销原因分布 | 无非预期批量撤销；撤销失败率 0（持久化门禁） |
| 旧客户端兼容性 | 按客户端版本统计的登录/写入成功率与响应结构 | 旧版本 Bearer 路径成功率不低于基线 |
| 数据隔离 | 跨家庭/跨账号 403/409 与业务数据校验 | 串传事件 = 0（硬性中止条件） |

### 11.3 回滚操作步骤（先停旧、再启新单实例）

1. **判定与冻结**：确认触发条件，冻结灰度开关，记录当前 `AUTH_TRANSPORT`、门禁开关与灰度批次；停止向新批次放量。
2. **P2 → P1**：将服务端 `AUTH_TRANSPORT` 由 `cookie` 改为 `both` 并重启（保留 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`），客户端按登录响应 `transport` 自动适配；已签发 Cookie 会话在 `both` 下仍可用（演练证据 `rollback.toBoth.existingCookieStatus=200`），Bearer 凭据恢复（`bearerRestoredStatus=200`）。
3. **P1 → P0**：将 `AUTH_TRANSPORT` 改为 `bearer`（或删除变量）并重启。此时服务端忽略 Cookie 请求头，旧 Cookie 直接 401（演练证据 `rollback.toBearer.oldCookieStatus=401`），Bearer 登录恢复（`bearerLoginRestored=true`），家庭数据仍可读（`dataStillReadable=200`），且**模式切换本身不撤销任何已有会话**（`sessionNotRevokedByModeSwitch=true`）。
4. **旧 Cookie 失效验证**：用回滚前保存的 `__Host-fv_session` 重放 `/api/auth/me` 必须为 401；同时验证媒体签名 URL 因 `sid` 语义与会话状态一致而失效。
5. **Bearer 恢复验证**：旧客户端（仅 Authorization 头）登录、读取、写入、退出全链路通过；`/api/auth/login` 响应结构回到 `{ success, token, user, ... }`，不签发 Cookie。
6. **数据与归档检查**：确认家庭数据表、本地归档、SQLite/sql.js 文件未被修改或删除；检查无残留隔离阻断态需要人工按恢复页流程处理。
7. **记录与复盘**：归档监控快照、回滚时间线与触发原因，更新本评估与运行手册后再评估重新放量。

**会话全量撤销的风险与适用条件**：仅当疑似服务端会话凭据大规模泄露、需立即强制全端重登时执行；会导致所有设备立即退出并产生集中登录峰值，且撤销需持久化到 `auth_sessions`。演练证据 `fullRevocationRiskDrill`（隔离环境撤销 5 个会话，旧 Cookie 重放 401）验证了机制可用，但**禁止在生产常规回滚中作为默认步骤**；常规回滚依靠 `bearer` 模式忽略 Cookie 与 7 天自然过期即可。

### 11.4 隔离环境演练结果（`MIGRATION_ROLLBACK_DRILL_RESULT`）

`ok=true`，`isolated=true`，`productionModified=false`，`realUserSessionsRevoked=false`；阶段 `bearer`/`both`/`cookie` 全通过（含 `both` 的 Bearer-only/Cookie-only/同用户同 sid 双凭据与跨会话冲突 401、`cookie` 的响应体无 JWT 与 Bearer 被拒 401），回滚 `toBoth`/`toBearer` 全通过，全量撤销风险演练通过。证据文件由脚本写入临时目录 `migration-rollback-drill.json`，不包含任何真实用户数据或凭据。

**结论**：迁移与回滚方案在隔离环境具备可执行性；是否进入 Cookie 灰度验收阶段，仍取决于第四十一阶段设备级（Android API 26/34/36 WebView）与跨平台浏览器验收的独立复核结论，本演练不替代该结论。

---

## 12. 第四十一阶段补修：Android WebView Cookie 原生持久化同步与验收证据脱敏

第四十一阶段主体验收以固定 38000ms 等待 WebView 批量提交落盘，独立复核认为不能作为持久化唯一判据；本补修改为调用 Android 原生 `CookieManager.flush()` 同步落盘并对全部验收证据脱敏。

### 12.1 原生持久化同步（仅验收构建）

| 组件 | 说明 |
|---|---|
| `client/android/app/src/acceptanceBridge/java/com/familyvault/app/AcceptanceCookieBridge.java` | 仅 `-PfvAcceptanceCookieBridge=true` 编译。暴露 `__fvNativeCookieBridge.fvInspectCookies(url)` 与 `.fvFlushCookies()` 两个 `@JavascriptInterface` 方法；内部通过单线程执行器 `fv-cookie-io` 在后台线程调用 `CookieManager.getInstance().flush()`（阻塞至落盘完成）并等待结果返回；`fvInspectCookies` 仅解析 `CookieManager.getCookie(url)` 的 Cookie 名称、存在状态、长度与 SHA-256 摘要，不返回原始值；**不提供任何 Cookie 写入/删除方法**。 |
| `client/android/app/src/acceptanceBridge/java/com/familyvault/app/MainActivity.java` | 验收构建版 MainActivity，在 WebView 初始化后立即 `AcceptanceCookieBridge.install(webView)`。 |
| `client/android/app/src/standardBridge/java/com/familyvault/app/MainActivity.java` | 正式 Debug/Release 构建版 MainActivity（原逻辑），不含任何测试桥接引用。 |
| `client/android/app/build.gradle` | `fvAcceptanceCookieBridge` 属性默认 false（仅接受显式 `-PfvAcceptanceCookieBridge=true`；不再通过 `FV_ACCEPTANCE_COOKIE_BRIDGE` 环境变量启用，并显式拒绝 `FV_ACCEPTANCE_COOKIE_BRIDGE`、`ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge` 与 `-DfvAcceptanceCookieBridge`）。启用时仅允许 Debug 任务；任何 Release 构建（`assembleRelease`、`bundleRelease` 及 `assemble`/`build` 等聚合任务带出的 Release 变体）在配置期（`gradle.startParameter.taskNames`）与任务图期（`gradle.taskGraph.whenReady`）双重失败（标记 `FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED`），失败发生在任何任务执行之前、不产出 Release APK/AAB。默认只编译 `src/standardBridge`，源码中不存在验收桥类与 JS 接口。 |
| `scripts/android-emulator-acceptance.mjs` | Cookie 验收构建传入 `-PfvAcceptanceCookieBridge=true`，构建后扫描验收 APK dex 确认桥接标记存在并写出 `cookie-bridge-build-evidence.json`；运行阶段在注册/登录成功后执行 `getCookie` 确认 → `flush()` → 再次 `getCookie` 确认摘要不变，退出登录后 `getCookie` 确认清除 → `flush()` → 再次确认清除，随后立即 force-stop（已移除 38000ms 固定等待）。WebView < 74 的 `getCookie` 平台缺陷（见 12.1.1）下仍调用并记录 `getCookie`，存在性改用 `document.cookie`（非 HttpOnly CSRF）+ CDP 原生存储 + `flush` 后 SQLite 落盘扫描验证，并在证据中写入 `platformLimitation`。 |
| `scripts/android-build-acceptance.mjs` | 对正式 Debug/Release APK 与 AAB 的 dex 扫描 `__fvNativeCookieBridge`/`fvInspectCookies`/`fvFlushCookies` 标记，任一命中即失败（构建后第二道防线，不放宽）；拒绝 `FV_ACCEPTANCE_COOKIE_BRIDGE` / `ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge` 环境变量；`--release` 额外执行真实反向验证：验收 Debug 构建（`-PfvAcceptanceCookieBridge=true`）必须成功且三标记齐全、随后无参数重建普通 Debug 必须不含桥、清理旧产物后以 `assembleRelease`/`bundleRelease` + 属性/大小写变体/环境变量/Gradle 环境投影/`-D` 系统属性/聚合任务请求 Release 构建必须失败且不残留任何 Release APK/AAB，证据写入 `client/android/app/build/bridge-boundary-evidence.json` 并作为 CI artifact 上传。 |

**验收顺序（API 26/34/36 分别执行）**：清理应用数据并安装验收 APK → UI 注册/登录 → 校验 `Secure`/`HttpOnly`/`SameSite=Lax`/`Path=/`/无 `Domain` → 原生 `getCookie` 确认会话与 CSRF 存在且摘要与 WebView 存储一致 → 后台线程 `flush()` → 复核摘要不变 → 强杀重启（两轮，不复制 Cookie、不重新登录）→ 原生 Cookie 存储自动恢复并访问 `/api/auth/me` → UI 退出（服务端 `Max-Age=0` 删除 Cookie）→ 原生 `getCookie` 确认清除 → `flush()` → 复核清除 → 强杀重启确认不复活 → 旧 Cookie 重放 401 且 `auth_sessions` 已撤销 → logcat 无应用崩溃。

#### 12.1.1 WebView < 74 的 `getCookie()` 平台缺陷与 API 26 降级验证

- **事实**：Android WebView 69（API 26 `google_apis` 模拟器镜像自带，`69.0.3497.100`）的 `CookieManager.getCookie(url)` 在 Chromium 侧调用 `GetCookieListWithOptionsAsync(host, options, ...)`，其中 `options` 仅执行 `set_include_httponly()`；`net::CookieOptions` 默认 `SameSiteCookieMode` 为排除 SameSite Cookie，因此对带 `SameSite=Lax` 的 `__Host-fv_session` / `__Host-fv_csrf` 恒返回空串（实测：CDP `Network.getAllCookies` 与真实 HTTP 请求均确认 Cookie 已写入并随请求发送，`getCookie` 仍为空）。Chromium M74 起 `android_webview/browser/cookie_manager.cc` 显式 `options.set_same_site_cookie_context(SAME_SITE_STRICT)` 后才返回 SameSite Cookie；M69 为早于修复的版本，应用侧无任何可配置开关可绕过。
- **处理**：验收脚本先经 `dumpsys webviewupdate` / `navigator.userAgent` 探测 WebView 版本（探测失败按严格模式处理，不降级）。WebView ≥ 74（API 34/36）严格保持 `getCookie` 前后校验链路；WebView < 74（API 26）**仍调用并记录 `getCookie` 返回**，但在证据中写入 `platformLimitation: { code: 'webview-getcookie-excludes-samesite', webViewVersion, fixedInWebViewMajor: 74, getCookieStillInvokedAndRecorded: true }`，存在性改由以下证据链确认：
  1. `document.cookie`：非 HttpOnly 的 `__Host-fv_csrf` 存在性与 SHA-256 摘要（只保存摘要，不保存原始值），并断言 HttpOnly 会话 Cookie 不出现在 `document.cookie`；
  2. CDP `Network.getAllCookies`：WebView 原生 Cookie 存储全量视图（含 HttpOnly 会话 Cookie），摘要与 Set-Cookie 下发值一致；
  3. `flush()` 成功后以 `run-as` 只读扫描 `app_webview` 下 WebView 原生 Cookie SQLite 存储（`Cookies`/`Cookies-wal`）中的 Cookie 名称标记，证明 Cookie 已落盘（数据库字节仅在内存中扫描，不写入任何证据文件）；
  4. 强杀重启后由原生 Cookie 存储自动恢复会话，直接访问 `/api/auth/me` 返回 200；
  5. 退出登录后 `document.cookie` 与 CDP 存储均确认清除，重启不复活，旧 Cookie 重放 401，`auth_sessions` 已撤销。
- **未放宽任何安全属性**：不修改 `SameSite=Lax`/`Secure`/`HttpOnly`/`__Host-` 前缀，不提供 Cookie 写入接口，不引入固定等待。

### 12.2 证据脱敏

- `cookie-webview-evidence.json` 与 `result.json` 中所有 Set-Cookie（服务端观测与 CDP 观测）、CDP `Network.getAllCookies` 结果不再保存原始值，仅保存 Cookie 名称、值长度、SHA-256 摘要与属性（`Path`/`Domain`/`Max-Age`/`Expires`/`SameSite`/`Secure`/`HttpOnly`）。
- 重启前后一致性比较改为比较 SHA-256 摘要；旧 Cookie 重放仅在内存中使用原始值发起请求，不落盘、不打印。
- `cookie-webview-logcat.txt` 与失败现场 `failure-logcat.txt` 在写入前将 JWT 形态、`__Host-fv_session=`/`__Host-fv_csrf=` 赋值及已知运行期敏感值替换为 `[REDACTED:sha256:…]` 占位。
- 写入证据与日志后，对输出目录（含 JSON、logcat、`failure-*` 与 PNG 截图的原始字节）执行敏感信息扫描并在 evidence 中记录 `artifactScan`（文件清单、命中类型计数）；`result.json` 序列化后再次扫描，命中即判验收失败。
- **限制**：PNG 截图为压缩像素数据，字节扫描不能证明截图像素中绝无敏感信息；本流程截图仅取应用 UI 页面（不打开 Cookie/DevTools 面板），页面不渲染 Cookie 值。

### 12.3 未验证项

- 实体 Android 真机（仅 CI 模拟器 API 26/34/36）；Android Chrome 设备级；原生 Safari 真机；iOS（无工程）仍为未验证。Playwright WebKit 不等同原生 Safari。生产默认保持 `bearer`，`AUTH_COOKIE_ROLLOUT_ACCEPTED` 门禁不关闭。
- API 26 的 CI 模拟器镜像自带 WebView 69，`CookieManager.getCookie()` 受 Chromium M74 之前的 SameSite 过滤缺陷影响（12.1.1），该 API 的 `getCookie` 存在性确认由 `document.cookie` + CDP 原生存储 + `flush` 后 SQLite 落盘扫描 + 重启功能恢复替代；**在 WebView ≥ 74 的设备上 `getCookie` 链路已由 API 34/36 严格验证**。若需在 API 26 上直接获得 `getCookie` 阳性结果，需将模拟器 WebView 升级至 ≥ 74（当前镜像无 Play 商店且无官方离线 WebView APK 渠道，未采用非官方来源）。

### 12.4 收尾补强：Release 构建对验收 Cookie 桥的不可绕过隔离

- **Gradle 启用通道收敛**：`client/android/app/build.gradle` 不再读取 `FV_ACCEPTANCE_COOKIE_BRIDGE` 环境变量启用验收桥；仅接受显式 `-PfvAcceptanceCookieBridge=true`（非法值直接失败），并显式拒绝 `FV_ACCEPTANCE_COOKIE_BRIDGE`、`ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge`、`-DfvAcceptanceCookieBridge` 等隐式通道，避免 CI/本地环境无意继承。
- **配置期 + 任务图期双重阻断**：启用验收桥时，配置期检查 `gradle.startParameter.taskNames`（仅允许含 `debug` 的任务及 `clean`/`help` 等辅助任务；任何含 `Release` 或 `assemble`/`build` 等聚合任务立即抛 `GradleException`，消息带固定标记 `FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED`）；任务图期 `gradle.taskGraph.whenReady` 再次检查任务图，发现任何名称含 `release` 的任务即失败。失败发生在任务执行前，不产出 Release APK/AAB，不依赖构建后的 dex 扫描作为唯一防线。
- **真实反向验证**：`scripts/android-build-acceptance.mjs --release` 在正常 Debug/Release 验收后执行：
  1. 正向：`assembleDebug -PfvAcceptanceCookieBridge=true` 必须成功，验收 APK dex 三标记（`__fvNativeCookieBridge`/`fvInspectCookies`/`fvFlushCookies`）齐全；
  2. 普通 Debug 恢复：无参数 `assembleDebug` 重建后 APK 必须完全不含桥标记；
  3. 反向阻断：清理旧 Release 输出后，分别以 `assembleRelease`/`bundleRelease` 搭配 `-PfvAcceptanceCookieBridge=true`、大写变体、`FV_ACCEPTANCE_COOKIE_BRIDGE` 环境变量、`ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge`、`-DfvAcceptanceCookieBridge`、`assemble` 聚合任务、`assembleDebug` + 环境变量等请求构建，必须非零退出、命中守卫标记，且 `outputs/apk/release`、`outputs/bundle/release` 下不残留任何 APK/AAB；
  4. 正向/反向全部结果、失败输出摘录、产物清理前后列表写入 `client/android/app/build/bridge-boundary-evidence.json`，随 `android-build-acceptance` Job 作为 `android-bridge-boundary-evidence` artifact 上传（保留 14 天）。
- **第二道防线保留**：正式 Debug/Release APK 与 AAB 的 dex 桥接标记扫描保持原样，不因反向验证或任何原因放宽；CI `android-build-acceptance` 同时验证 Release APK/AAB 的 `bridgeScan.clean=true`。
