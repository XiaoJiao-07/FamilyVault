# FamilyVault 第四十阶段安全审计报告：认证凭证安全升级、Cookie 双轨方案验证与跨平台安全验收

执行分支：`fix/family-switch-data-leak`；基线 HEAD：`22b19c0567cfcc2c71c67b9adf1ad076c73d457b`；提交后新 HEAD 以 PR #2 最新提交与交付评论为准。  
本阶段未修改 `main`、未合并 PR #2、未部署生产、未操作真实用户数据/备份/数据卷、未删除历史归档、未更换 SQLite/sql.js、未引入 Redis、未降低安全标准、未强制覆盖 plist 依赖、未启用未经验证的生产认证模式；未验证项均明确标记。

## 1. 认证架构三方案评估（任务一）

新增 `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md`，基于对 `server/src/routes/auth.js`、`server/src/services/authSessions.js`、`server/src/config/env.js`、`server/src/config/httpPolicy.js`、`client/src/utils/api.js`、`sessionGuard.js`、`sessionSync.js`、`docs/security/TOKEN_STORAGE_THREAT_MODEL.md` 的审查（任务书所列 `server/src/middleware/auth.js`、`server/src/config/security.js` 原仓库不存在，已分别新建中间件、将传输配置落在 `config/authTransport.js` 并复用 `env.js`/`httpPolicy.js`），形成以下结论：

- **继续 Bearer**：XSS 可读 `localStorage` JWT（中风险）；无 CSRF；撤销/多标签页/跨平台现状成熟；成本与回滚成本为 0。
- **仅 HttpOnly Cookie**：XSS 不可直接读取凭据；需 Origin + CSRF 双提交 + SameSite 多层防护；撤销复用 `auth_sessions`；多标签页需非凭据标记 + `/auth/me` 复核；桌面/Android WebView 需实测；iOS 无工程未验证；实施成本高。
- **Bearer + Cookie 双轨**：唯一可落地迁移路径；过渡期按认证来源区分 CSRF 要求（仅 Bearer 路径保持兼容），冲突必须拒绝；服务端配置可一键回滚到 `bearer`。

**结论**：本阶段交付隔离测试环境可切换的双轨原型，生产默认保持 `bearer`；生产启用 `cookie`/`both` 需显式 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`（fail-closed 门禁）。

## 2. Cookie 安全机制实现（任务二、三）

- **配置门禁**（`server/src/config/authTransport.js`）：`AUTH_TRANSPORT=bearer|cookie|both`（空串/`header` → `bearer`，非法值抛错）；生产 `cookie`/`both` 无显式验收开关抛错；`AUTH_COOKIE_SECURE` 生产禁止 false；非法值抛错。`assertSecurityConfig()` 与 `createApp()` 启动即校验并挂载 `app.locals.familyvaultAuthEnv`。
- **Cookie 属性**：`__Host-fv_session`（`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800; Expires=...`，不设 Domain，值仍为 HS256 JWT）；`__Host-fv_csrf`（非 HttpOnly 双提交令牌）；清除为 `Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`；非生产 `AUTH_COOKIE_SECURE=false` 时名称退化为 `fv_session`/`fv_csrf`。
- **认证守卫与冲突拒绝**（`server/src/middleware/auth.js` + `server/src/routes/auth.js`）：
  - `bearer` 只读请求头并忽略 Cookie；
  - `cookie` 出现 Bearer 头 401 `auth-transport-mismatch`，必须有有效 Cookie；失败一律 401 不降级匿名；同名 Cookie 值不同 401 `auth-cookie-invalid`；
  - `both` 同时出现 Bearer+Cookie 必须同用户同 `sid`，否则 401 `auth-credential-conflict`/`auth-credential-invalid`，绝不静默选择；
  - 保留 HS256、`iss`、`aud`、`sid`、`auth_sessions` 撤销与过期校验。
- **CSRF 与 Origin**：`cookie` 模式登录/注册与 Cookie 认证的状态变更要求 Origin（缺失 403 `origin-required`，非法 403 `origin-not-allowed`）+ `X-CSRF-Token` 与 CSRF Cookie 常量时间一致（缺失/错误分别 403 `csrf-token-missing`/`csrf-token-invalid`）；仅实际 Cookie 认证触发，仅 Bearer 的旧客户端在 `both` 模式无需 CSRF；安全方法携带 Origin 时同样校验。CORS 在 `cookie`/`both` 模式启用 `credentials: true` 与 `X-CSRF-Token`/`X-Session-Tag` 允许头，默认 `bearer` 不变。
- **生命周期**：登录/注册响应带 `Cache-Control: no-store`；`cookie` 不返回 JWT，返回 `transport`/`csrfToken`/`csrfCookieName`/`sessionTag`；`both` 额外返回 token；退出按模式选凭证，Cookie 认证强制 Origin+CSRF，`X-Session-Tag` 不匹配返回 `sessionChanged:true` 且不清新 Cookie/不撤销新会话，否则持久化撤销并下发过期 Cookie；`/auth/me` 带 `no-store`。
- **客户端**（`client/src/utils/authTransport.js`、`api.js`、`storage.js`）：Cookie 模式 `localStorage` 仅存 `cookie-session:<sessionTag>` 标记与 CSRF 令牌（无 JWT），请求不发送 Bearer 头、`withCredentials=true`、unsafe 方法自动加 `X-CSRF-Token`；`storage.js` 的 `hydrate`/`performPush` 通过 `buildFetchAuthHeaders` 适配；退出携带会话标签并清理传输元数据；保留第三十九阶段 401 归属判定与归档/阻断逻辑。

## 3. 测试与本地验证（任务四、七）

- 新增 `server/tests/auth-cookie-security-r40.test.mjs`：**9/9 通过**（真实 Express + sql.js 内存库 + `fetch` + Cookie Jar）：配置与生产门禁；Cookie 签发与全部安全属性；过期/篡改/服务端会话过期 401；CSRF 与 Origin 拒绝且不落库；白名单与 CORS 凭证；主动清除、退出失效与会话标签不一致保护；双轨跨用户/跨会话冲突拒绝；双轨登录/退出与旧凭据重放 401；Bearer 兼容；Android WebView UA 协议层流程。
- 新增 `client/tests/auth-transport-r40.test.mjs`：**7/7 通过**（真实 Node HTTP 服务 + 真实 Axios 拦截器与 `storage.fetchImpl`）：默认 Bearer 兼容；Cookie 登录与存储检查；Cookie 退出与旧 Cookie 重放 401；Cookie 401 清理归档；失败登录保护已有会话；`both` 模式；Android WebView UA 协议层。
- 本地全量：
  - 根目录 `npm test`：22/22 通过；
  - 服务端全量：353 项，351 通过、2 项 Linux 专属跳过、0 失败（含 r40 9 项；定向 r33/r34/security-config/cors 28/28 通过）；
  - 客户端全量：100/100 通过（含 r39 16 项、r40 7 项）；
  - 浏览器 E2E：release-browser 6/6、pwa-offline 1/1、media-cache 6/6、session-csp-r36 11/11、session-isolation-r37 1/1、session-isolation-r38 5/5；
  - 构建：`npm run build` 成功（precache 78），`verify-client-build` `ok=true, errors=0`；
  - Staging 验收 11/11（`CSP=ok(hash匹配)`）；升级验收 6/6；
  - 依赖门禁：`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`，`npm audit` total=0，处置 26=19 fixed+7 accepted（`plist` 维持 accepted，未改 fixed、未强制 override）。
- 未删除、未跳过、未放宽既有测试。Windows NTFS、Node 24/26、Docker、Android API 26/34/36 以提交后 CI Run 为准。

## 4. 跨平台兼容性与未验证项（任务五）

- Windows 桌面环境已运行全部既有浏览器 E2E（默认 Bearer）与真实 HTTP/Axios Cookie Jar 测试；**Cookie 模式的真实桌面浏览器端到端 E2E 未执行**。
- Android WebView：协议层模拟（Android 14 `wv` UA + 真实 Cookie Jar 持久化/携带/清理）通过；**设备级模拟器/真机未验证**，`scripts/android-emulator-acceptance.mjs` 保持默认 Bearer，未新增 `cookie-session-webview` 项（列入第四十一阶段）。
- Android Chrome、macOS 实机：未验证。
- iOS：仓库无 `client/ios` 工程与测试环境，**未验证**；已给出 WKWebView 兼容设计与后续验收计划，不声称通过。

## 5. 回滚方案（任务六）

`docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md` 第 6 节与运行手册第 32 节覆盖：Bearer 恢复（环境变量切回 `bearer` 并重启，旧客户端与旧 token 继续可用）、Cookie 关闭（忽略残留 Cookie + 可选全量会话撤销）、双轨切换（逐级 `bearer → both → cookie`）、已签发 Cookie 撤销（`sid` 持久化撤销/7 天过期）、服务端会话与数据库兼容（不改表结构、不换 sql.js）、配置错误 fail-closed（启动拒绝 / 运行期 503 `auth-config-invalid`）、回滚后旧客户端兼容验证（r40 服务端测试 8、客户端测试 1 与既有 r33/r34/r39 回归）。

## 6. 修改文件清单

- `server/src/config/authTransport.js`（新增）
- `server/src/middleware/auth.js`（新增）
- `server/src/routes/auth.js`
- `server/src/routes/data.js`
- `server/src/routes/upload.js`
- `server/src/services/authSessions.js`
- `server/src/config/env.js`
- `server/src/config/httpPolicy.js`
- `server/src/app.js`
- `server/tests/auth-cookie-security-r40.test.mjs`（新增）
- `client/src/utils/authTransport.js`（新增）
- `client/src/utils/api.js`
- `client/src/utils/storage.js`
- `client/tests/auth-transport-r40.test.mjs`（新增）
- `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md`（新增）
- `docs/ai-collaboration/SECURITY_AUDIT_STAGE40.md`（新增）
- `docs/security/TOKEN_STORAGE_THREAT_MODEL.md`
- `docs/RELEASE_OPERATIONS_RUNBOOK.md`
- `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md`
- `server/.env.example`

## 7. 未解决风险与第四十一阶段建议

- **未解决风险**：Cookie 模式设备级验收缺失（Android WebView 模拟器/真机、Android Chrome、macOS 实机、iOS），由生产默认 `bearer` 与 `AUTH_COOKIE_ROLLOUT_ACCEPTED` 门禁控制；`both` 过渡期客户端仍保存 JWT；Cookie 模式下桌面浏览器 E2E 未执行；`mediaAPI` multipart 与 Service Worker 离线恢复下的 Cookie 行为未专项覆盖。
- **第四十一阶段建议**：在 Android 模拟器验收新增 `cookie-session-webview` 必需项（API 26/34/36，Cookie 持久化/重启/退出清除/旧 Cookie 401）并以 `AUTH_TRANSPORT=cookie` 跑通完整 UI；在 CI 增加 `both`/`cookie` 浏览器 E2E 与 macOS 补验；为 `both → cookie` 生产迁移制定发布窗口与回滚演练；补 `mediaAPI` multipart、Service Worker 离线恢复、CSRF 令牌轮换与多标签页并发测试；若新增 iOS 工程按威胁模型 10.7 验收后再启用 Cookie。

## 8. 第四十阶段补修：双轨退出竞态与 Capacitor Origin 兼容性

基线 `8b1bb04180505a2d456088ed2116c92366dfe743`。

- **P1 双轨退出竞态**（`server/src/routes/auth.js`）：`both` 模式同时出现 Bearer 与 Cookie 时，原先在 Bearer 验签失败后回退使用 Cookie 凭证，导致无效/过期 Bearer 可撤销 Cookie B 的会话。补修后对两者均执行 JWT 验签 + `getAuthSession` 实时数据库校验，要求同一用户、同一 `sid`；任一不满足即 401 `auth-credential-invalid` / `auth-credential-conflict`，不撤销任何会话、不下发清除 Cookie，绝不降级到 Cookie。仅 Cookie 请求仍强制 Origin + CSRF，仅 Bearer 请求保持兼容；`cookie` 模式 `X-Session-Tag` 与第三十九阶段 `sessionEpoch` 保护未改动。
- **P1 Capacitor Origin 白名单不一致**（`server/src/config/httpPolicy.js`、`server/src/config/authTransport.js`、`server/src/middleware/auth.js`）：新增唯一事实源 `resolveTrustedOrigins` 与严格解析器 `parseTrustedOrigin`，CORS 与 Cookie Origin 校验共用同一集合；`capacitor://localhost` 通过精确匹配与严格解析放行（不因 `URL.origin` 返回 `null` 误判），`https://localhost` 覆盖 Android WebView；生产不依赖 `DEV_ORIGINS`；拒绝 `*`、任意自定义 scheme、相似域名、带端口/路径变体与真实 `Origin: null`；保留同源校验与 HTTPS/Secure/`__Host-` 要求。
- **新增真实 HTTP 测试**（`server/tests/auth-cookie-security-r40.test.mjs` 第 10、11 项）：第 10 项覆盖 8 类退出竞态并直接检查 `auth_sessions` 表撤销状态（含拒绝后重放 Cookie B 读写）；第 11 项以生产配置验证 Android `https://localhost` 登录/写入、iOS `capacitor://localhost` 精确匹配与 CORS 预检、未授权/`null`/相似域名/恶意自定义 Scheme/开发来源拒绝、CSRF 错误拒绝与凭证冲突拒绝。HTTP 集成测试仅证明服务端策略，不替代 Android/iOS 真机验收。

## 9. 第四十阶段第三轮补修：生产 Cookie Origin 最小信任边界

基线 `2d4a9abd3f6aac28b43a8ea191d54110e5fbe0c6`。

- **生产明文 localhost 信任收敛**（`server/src/config/httpPolicy.js`、`server/src/middleware/auth.js`、`server/src/config/authTransport.js`）：`DEFAULT_MOBILE_ORIGINS` 收窄为 `https://localhost` 与 `capacitor://localhost`；`http://localhost` 移入仅非生产生效的 `DEV_MOBILE_ORIGINS` / `DEV_ORIGINS`。CORS 与 Cookie Origin 继续共用 `resolveTrustedOrigins` 唯一事实源与 `parseTrustedOrigin` 严格解析器，并保留同源校验、`__Host-` Cookie、Secure 与 CSRF 双提交机制；不使用 `*` 或宽松正则扩大来源。
- **PUBLIC_BASE_URL 严格校验**：`resolveTrustedOrigins` 改为调用 `parsePublicBaseUrl`（严格协议、域名/IPv4/IPv6、禁止凭据/通配符/路径/查询/片段），非法配置明确抛错（拒绝启动/请求），生产额外要求 `https://`，不静默放行或忽略；正常 HTTPS 生产部署不受影响。
- **真实 HTTP 与 P1 回归**（`server/tests/auth-cookie-security-r40.test.mjs` 第 12、13 项，`server/tests/cors-policy.test.mjs` 收紧）：生产配置验证 `https://localhost` 与 `capacitor://localhost` 放行，`http://localhost`、`http://localhost:5173`、`https://localhost.evil.example`、`capacitor://localhost.evil`、`capacitor://localhost:1337`、`Origin: null` 与未授权 HTTPS 域名全部拒绝，且每次拒绝均校验 Cookie 登录拒绝、数据写入拒绝、CORS 不回显、无数据库写入与已有会话不被撤销；并回归第二轮两个 P1 的全部退出竞态场景。
