# FamilyVault 第三十九阶段：401 认证竞态修复与全仓库安全审计

执行分支：`fix/family-switch-data-leak`；基线 HEAD：`a80b68c6d1b8102d6b753b94b36b03b4bc7dfc64`（提交后新 HEAD 以 PR #2 最新提交与交付评论为准）。  
范围：修复 P1 级 401 认证竞态、真实请求竞态测试、全量 API 会话身份绑定审计、跨标签页恢复与旧 Token 撤销复核、依赖与 CSP 持续复核、全量回归。  
限制遵守：未修改 `main`、未合并 PR #2、未部署生产、未操作真实用户数据、未删除历史归档、未更换 SQLite/sql.js、未引入 Redis、未迁移 Cookie、未删除或跳过既有测试、未降低安全标准。

## 1. P1 级 401 认证竞态根因与修复（任务一）

### 1.1 根因

修复前 `client/src/utils/api.js` 的响应拦截器对所有 401 无条件执行 `clearSession('unauthorized')`，没有记录请求发起时的 Token 与会话代数：
- A 账号发出的业务请求在账号切换为 B 后才返回 401，会清除 B 的 `TOKEN_KEY`、`USER_KEY`、活动家庭指针并触发归档/阻断；
- 显式旧 Token 撤销请求（`__explicitToken`，如退出 `/auth/logout`）返回 401 时同样清空当前新账号会话；
- 登录/注册失败 401 会清除已有有效会话；
- `logout()` 在 `await /auth/logout` 之后未校验当前 Token 是否仍为发起时 Token，期间另一标签页登录 B 会被清除；
- 成功响应没有会话身份校验：旧账号的 `/auth/me` 200 迟到可经路由守卫 `checkAuth → persistSessionUserSafely` 用旧身份覆盖新账号（Token 与用户错配、归档新账号作用域）；
- `AboutPage.vue` 直接 `fetch('/api/data')` 绕过统一会话保护，旧账号响应可能混入新账号备份导出；
- `client/src/services/api.js` 单独创建 axios 实例，没有 Token 绑定与 401 处理；
- `syncAPI.downloadData()` 忽略 `storage.writeMeta()` 返回值，元数据写入失败仍报告成功。

### 1.2 修复规则（按请求类型）

请求拦截器为每个请求记录 `__authKind`、`__authToken`（发起时 Token）、`__authEpoch`（发起时 `storage.sessionEpoch`）；仅 `business` 与 `auth-check` 且带 Token 的请求标记 `__authBound`。

| 请求类型 | 401 处理规则 | 迟到成功响应 |
|---|---|---|
| 登录/注册（`credentials`） | 不携带当前 Token；401 为凭证错误，绝不影响已有会话 | 由 `saveSession` 按账号切换归档规则处理 |
| 退出（`logout`） | 拦截器不清理；`logout()` 先记录 `priorToken`，请求结束后仅当当前 Token 仍等于 `priorToken` 才执行 `clearSession` 并保留原有归档/fail-closed 逻辑；否则返回 `sessionChanged: true` 跳过清理，避免误删 B | 同左 |
| 显式旧 Token 撤销（`explicit-token`/退出端点） | 永不清除当前会话；`revokeTokenBestEffort` 仅 HTTP 成功返回 true，401/网络异常返回 false，不冒充撤销成功 | 不适用 |
| 认证检查（`auth-check`） | 仅当请求 Token 与 `sessionEpoch` 仍等于当前值才清理（经 `clearSessionWithGuard` 归档，失败则阻断并重定向隔离页）；旧账号迟到 401 返回当前真实会话状态（`currentSessionResult()`），不得把已登录的 B 判为未登录 | 旧响应被拒绝为 `session-invalidated`，`checkAuth` 返回共享存储中的当前身份 |
| 普通业务（`business`） | 仅当请求 Token 与 `sessionEpoch` 同时匹配当前活动会话才清理，保留原有安全归档与 fail-closed；旧账号/旧代数的 401 仅标记 `__sessionStale` 并忽略 | 旧响应被拒绝为 `session-invalidated`，调用方返回结构化失败，不更新新账号状态或同步元数据 |

其他配套修复：
- `checkAuth()` 遇到 `session-invalidated` / `__sessionStale` 时返回当前共享存储中的 Token 对应用户，不清理新会话；当前会话自身 401 仍走原清理/归档/阻断逻辑。
- `syncAPI` 的 `uploadData`/`downloadData`/`syncAllData` 捕获 `session-invalidated` 统一返回 `{ success:false, reason:'session-invalidated' }`。
- `syncAPI.downloadData()` 元数据写入失败返回 `{ success:false, reason:'meta-write-failed' }`。
- 新增 `dataAPI.getAll()`（经统一 `request` 的 Token/epoch 绑定与 401 保护）；`AboutPage.vue` 备份导出改为调用它，遇到 `session-invalidated`/`unauthorized`/`isolation-blocked` 直接中止导出，不混合本地数据。
- `client/src/services/api.js` 改为复用 `utils/api.js` 导出的统一受保护实例 `apiRequest`，不再单独创建绕过会话保护的 axios 实例；`geoApi` 为公开接口（服务端 `/api/geo` 无需登录），历史 `interviewApi`/`uploadApi` 当前无业务调用方但保留并纳入统一保护。
- 跨标签页恢复联网：`StorageManager` 新增 `onlineHooks`（`onOnline`/`runOnlineHooks`），由既有单例 `online` 监听触发，避免新增 window 监听器；`sessionSync.js` 在阻断态且本地仍有残留 Token 时调用路由注入的 `recoverBlockedSession: () => authAPI.logout()` 自动撤销旧会话，撤销失败/清理失败时继续保留清晰可恢复的阻断态。

## 2. 真实请求竞态测试（任务二）

新增 `client/tests/auth-401-session-race-r39.test.mjs`：**16/16 通过**。测试使用真实 Axios 实例（真实请求/响应拦截器与真实 HTTP 适配器）与可控 Node HTTP 测试服务（真实会话表、撤销状态、登录/注册/退出/`/auth/me`/家庭数据端点、可挂起请求、可控返回 401、可控网络断连）。修复前首轮运行 14 项中 9 项失败（复现了旧会话 401 清除 B、登录失败清除已有会话、旧 checkAuth 200 覆盖 B、旧 logout 清除 B、downloadData 元数据失败仍成功等）；修复后 16/16 通过。

必需 10 项覆盖：
1. A 请求发出后切换到 B，A 返回 401：B Token/用户/活动家庭/归档/元数据不变，服务端 A 会话已撤销、B 会话仍有效。
2. A 显式 Token 撤销请求返回 401 且 B 已登录：B 会话不变，退出返回 `sessionChanged: true`。
3. 两个标签页并发登录不同账号（两种响应先后顺序）：最终 Token 与 `USER_KEY`/活动家庭一致，旧账号作用域归档一次，服务端对应会话状态一致。
4. 旧账号请求晚于 B 登录加载家庭完成后返回 401：B 的 Token/USER/活动家庭/同步元数据/数据不变，服务端会话状态正确。
5. 当前有效账号请求返回 401：清空 Token/USER/活动家庭、归档旧家庭，无阻断、无重定向。
6. 当前 Token 被服务端撤销：`checkAuth()` 返回未登录并完成清理与归档。
7. 账号切换时多个旧请求（`familyAPI.get`、`checkAuth`、`syncAPI.downloadData`）同时返回 401：B 会话与同步元数据不变、仅归档一次、`checkAuth` 不被旧 401 判为未登录。
8. 401 到达时 `localStorage.removeItem(TOKEN_KEY)` 失败：旧家庭已归档、写入阻断标记、内存阻断生效、重定向 `/isolation-failure?reason=session-clear-failed`。
9. 请求取消与 401 同时发生：在途同步请求返回 `session-invalidated`，不误清当前 B 会话。
10. 登录失败 401 不能清除已有有效会话：原 Token/USER/活动家庭/数据/归档保持不变。

附加 6 项审计回归：
- `checkAuth` 旧响应（200 旧账号用户）晚于 B 登录经路由守卫 `evaluateRouteAccess`：不得用旧账号覆盖 B 身份/归档/数据。
- `logout` 请求期间另一标签页登录 B：旧 logout 完成后不得清除 B。
- `syncAPI.downloadData` 元数据写入失败返回 `meta-write-failed` 且不伪造元数据更新。
- 旧 Token 撤销遇网络异常：返回失败+阻断态、服务端会话仍有效；恢复联网并解除存储故障后重试可撤销服务端会话且保留归档。
- 备份导出统一走 `dataAPI.getAll()`：旧账号迟到 200 响应被丢弃为 `session-invalidated`，不污染 B 数据。
- 恢复联网钩子：网络仍断开时自动撤销不冒充成功并保留阻断；恢复联网且故障解除后自动撤销旧会话、清理本地并保留归档，卸载后无残留 hook。

## 3. 全部 API 会话身份绑定审计（任务三）

- `client/src/utils/api.js`：`authAPI`、`familyAPI`、`syncAPI`、`mediaAPI`、`interviewAPI`、`dataAPI` 全部经统一 `request`；请求发起时绑定 Token+`sessionEpoch`，业务/认证检查响应成功与 401 均做身份归属判断。
- `client/src/services/api.js`：已复用统一受保护 `apiRequest`；仅 `geoApi` 被 `MapPage.vue` 使用且服务端 `/api/geo` 为公开接口；`interviewApi`/`uploadApi` 无业务调用方、保留并纳入统一保护。
- `client/src/pages/AboutPage.vue`：移除直接 `fetch('/api/data')`，改走 `dataAPI.getAll()`；会话变化时中止导出，避免旧账号数据混入新账号导出。
- `client/src/utils/storage.js`：`hydrate()` 已具备阻断态、Token、`sessionEpoch` 校验；本轮仅新增联网恢复钩子。
- `client/src/utils/familySwitch.js`、`client/src/utils/media.js` 等调用方均经统一 API 包装；未发现其他直接 `axios` 调用或绕过统一保护的 `fetch`（`storage.fetchImpl` 仅用于受保护的 `hydrate`）。
- `syncAPI.downloadData()` 元数据写入失败已修复为 `meta-write-failed`；`uploadData`/`syncAllData` 原有校验保持；`syncAPI` 仍无业务调用方，接口保留且有扫描测试。

## 4. 跨标签页恢复与旧 Token 撤销复核（任务四）

- 广播失败/伪造阻断消息：由第三十八阶段 `session-isolation-failclosed-r38` 测试 2/5 与真实双页面 `e2e/session-isolation-r38` 覆盖，接收方以共享存储与内存阻断为准，不把单次广播当唯一安全保障。
- 网络断开时旧 Token 撤销失败：不将网络异常视为成功撤销（`revokeTokenBestEffort` 返回 false；logout 返回 `tokenCleared: false` + 阻断态）；阻断标记、归档与残留 Token 形成清晰可恢复状态。
- 恢复联网旧会话失效：新增 `onlineHooks` + `recoverBlockedSession`，恢复联网时自动以显式旧 Token 撤销；网络仍断开时保持阻断；成功撤销后清理本地并保留归档，失败继续保留阻断可重试（r39 附加 4/6）。
- 页面休眠期间 Token 被替换/旧 Token 已撤销：`revalidateSessionState()` 比对共享存储 + 恢复可见 `verifySession` 服务端复核（r38 单元场景 3/4、r38 E2E 场景 2）；浏览器刷新后阻断状态恢复（r38 E2E 场景 3）。
- 旧 logout 请求期间 B 登录：`logout()` 校验当前 Token 是否仍为发起时 Token，避免误清 B（r39 附加 2）。

## 5. 依赖与 CSP 持续复核（任务五）

- `plist` 7 项 High（`GHSA-rwwr-mcmf-whxp`）：实际依赖树仍为 `plist@3.1.1`（`@capacitor/cli@9.2.0`、`native-run@2.1.0`、`xcode@4.0.0 -> simple-plist@1.3.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13`）；2026-12-26 复核 registry 最新 `@capacitor/cli@9.2.1` 仍声明 `plist ^3.1.0`，`native-run@2.1.0` 声明 `^3.1.0`，`simple-plist@1.3.1` 声明 `^3.0.5`，`@trapezedev/project@7.1.13` 声明 `^3.0.4`，`xcode@4.0.0` 声明 `simple-plist ^1.3.1`，`plist` 最新 `6.0.2` 为 ESM 主版本无兼容修复。维持 7 项 accepted（未改 fixed、未删除记录、未强制 override）；`docs/security/DEPENDENCY_SECURITY.md` 第 11 节与 `dependency-dispositions.json` `reviewLog` 追加本阶段复核。
- 依赖门禁：`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；`npm audit` 全范围 total=0（不解读为已修复）；记录 26 = 19 fixed + 7 accepted；服务端生产闭包 107 包、0 安装脚本、无 `plist`。
- CSP 样式 hash fail-closed：`server/tests/csp-policy-r36.test.mjs` 5/5 通过（无 hash/源码不一致抛错）；`e2e/session-csp-r36.test.mjs` 11/11 通过（严格样式 CSP、档案 iframe、地图瓦片、弹窗/Picker/Toast 零违规、未授权内联样式被拦截）。
- Vue 页面内联样式复查：`client/src` 中仅剩 9 处合法 `:style` CSS 变量绑定（`--fv-avatar-bg` 8 处、`--fv-sheet-height` 1 处，均由 CSSOM 设置且严格 CSP 验证通过），无静态 `style=""` 属性或新增 `<style>` 标签；`MapPage.vue` 中的 `style=8` 为高德瓦片 URL 参数，非内联样式。

## 6. 本地回归结果

| 项目 | 结果 |
|---|---|
| 根目录 `npm test` | 22/22 通过 |
| 服务端全量 | 344 项：342 通过、2 项 Linux 专属跳过、0 失败 |
| 客户端全量 | 93/93 通过（含新增 `auth-401-session-race-r39` 16 项） |
| 浏览器 E2E | release-browser 6/6、pwa-offline 1/1、media-cache 6/6 |
| 会话/CSP E2E | session-csp-r36 11/11、session-isolation-r37 1/1、session-isolation-r38 5/5 |
| 构建与 PWA | `npm run build` 成功（precache 78）；`verify-client-build` `ok=true, errors=0` |
| Staging 验收 | 11/11 通过（`CSP=ok(hash匹配)`） |
| 依赖门禁 | `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；26=19 fixed+7 accepted |
| Android API 26/34/36、Docker、Windows NTFS、Node 24/26 | 本地无模拟器/Docker/多运行时环境，最终以提交后 CI 运行与 PR #2 交付评论为准 |

## 7. 残余风险与第四十阶段建议

| 风险 | 等级 | 说明/建议 |
|---|---|---|
| localStorage Token 同源 XSS 可读 | 中（接受） | 401 竞态修复不改变存储载体；建议第四十阶段按威胁模型第 10 节实施 `AUTH_TRANSPORT=both` 与 CSRF/Origin 专项测试及回滚演练 |
| 极端断网期间残留旧 Token 撤销延迟 | 低 | 已新增恢复联网自动撤销与手动重试；若长时间离线，服务端会话仍可能在离线窗口有效，后续评估 `sendBeacon`/重试队列 |
| Android 模拟器验收未覆盖 401 竞态/休眠恢复场景 | 低 | 建议第四十阶段在 Android 验收补充双标签页 401 竞态与休眠恢复回归 |
| 构建工具链 `plist` 7 项 High | 低（非运行面） | 维持 accepted 并跟踪上游 `plist 5.x` 适配；不强制 override |
| 历史 `services/api.js` 中 `interviewApi`/`uploadApi` 无业务调用方 | 低 | 已纳入统一受保护实例并保留；后续如启用需补充业务测试与权限校验 |
| iOS 工程缺失 | 中（范围外） | 无 `client/ios`，不声称 iOS 验收；新增前按威胁模型 10.7 验证 Cookie/持久化/清除 |
| 极端故障 E2E 的故障注入边界 | 低 | r38 故障注入仍为单页替换 `Storage.prototype` 模拟配额/清理失败，共享存储、双页面、广播与服务端撤销为真实行为 |
