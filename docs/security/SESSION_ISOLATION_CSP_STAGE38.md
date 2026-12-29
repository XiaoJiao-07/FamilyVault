# FamilyVault 第三十八阶段：前端安全收尾与发布风险审计

执行分支：`fix/family-switch-data-leak`；基线 HEAD：`8fc4afb351168038fe661fc0b5286dc0dfbe5794`（提交后新 HEAD 以 PR #2 最新提交与交付评论为准）。  
范围：CSP 样式安全收尾、跨标签页极端故障闭环、Token 存储/认证传输威胁模型更新、同步 API 完整性审计与修复、依赖发布风险复核、全量回归。  
限制遵守：未修改 `main`、未合并 PR #2、未部署生产、未操作真实用户数据/备份/数据卷、未删除历史归档、未更换 SQLite/sql.js、未引入 Redis、未擅自迁移 Cookie、未删除或跳过既有测试、未降低安全标准。

## 1. CSP 样式安全收尾（任务一）

### 1.1 现状与整改

- 统计并整改 11 个 Vue 页面中的内联 `style`（静态间距、隐藏文件输入、弹窗高度、动态头像颜色、地图抽屉高度、Leaflet 动态 HTML、消息头像角色色等），统一改为全局工具类、语义类或 CSS 变量：
  - 全局类写于 `client/src/App.vue` 非 scoped 样式：`.fv-icon-gap`、`.fv-icon-gap-sm`、`.fv-btn-gap-left`、`.fv-btn-gap-top`、`.fv-form-actions`、`.fv-file-input-hidden`、`.fv-popup-h40/h48/h62/h65/h72/h75/h76/h85/h88`、`.fv-popup-maxh82`。
  - 动态头像颜色改为 `--fv-avatar-bg` CSS 变量（模板 `:style="{ '--fv-avatar-bg': color }"`，样式 `background: var(--fv-avatar-bg, var(--fv-primary))`）；`InterviewPage.vue` 消息头像改为条件类 `.ai-avatar`。
  - `MapPage.vue` 抽屉高度改 `--fv-sheet-height`；Leaflet `divIcon`/弹窗/选点 HTML 改全局 `.fv-map-*` 类；修复重构中一处重复 `class` 属性导致 Vue 编译失败。
- `server/src/config/csp.js`：
  - 新增 `KNOWN_INLINE_STYLE_HASHES = ["'sha256-SMAbMnxR5/K4yJ11p0eElUjmdzQf3kWmjUpknGweE10='"]`、`archiveStyleHashes()`、`resolveInlineStyleHashes()`；
  - `style-src` 由 `'self' 'unsafe-inline'` 改为 `'self' <档案样式精确 hash>`；`client/src/utils/archive.js` 中家族档案预览 iframe 的静态 `<style>` 是唯一需 hash 放行的内联样式；
  - 缺少样式 hash 或磁盘档案样式与白名单不一致时 fail-closed 抛错，不回退 `unsafe-inline`；
  - 修正真实浏览器探测发现的 `img-src` 地图域名错误：高德瓦片实际为 `webrd01..04.is.autonavi.com`（旧策略只列 `webrd1..4`，导致地图页 36 条 img-src 拦截）；现逐个精确放行 `webrd01/02/03/04`。
- 验证：严格策略下真实浏览器探测（登录、首页、传家宝、采访、图谱、地图、时光胶囊、年轮、故事、地点、搜索、档案、关于、弹窗、Picker、Toast、确认框）CSP 违规 0、页面错误 0。

### 1.2 测试更新

- `server/tests/csp-policy-r36.test.mjs`：断言 `img-src` 含 `webrd01..04` 且不含旧 `webrd1`；断言 `style-src` 无 `unsafe-inline` 且精确等于 `'self'` + 档案 hash；新增无样式 hash fail-closed、档案源码出现未授权 `<style>` 抛错测试（共 5 项）。
- `e2e/session-csp-r36.test.mjs`：第 10 项增加 `style-src` 严格断言；新增第 11 项（共 11 项）验证档案 iframe 零 style-src 违规、CSSOM/CSS 变量动态样式生效、未授权 `<style>` 与 `style` 属性被拦截、弹窗/Picker/Toast 零新增违规、地图瓦片零 img-src 违规。
- `scripts/staging-acceptance.mjs`、`scripts/android-emulator-acceptance.mjs`：CSP 断言补充 `style-src` 不含 `unsafe-inline` 且包含档案样式 hash。

## 2. 跨标签页极端故障闭环（任务二）

### 2.1 发现的风险

当某标签页同时出现「旧作用域归档写入失败 + Token 清理失败 + 隔离阻断标记无法写入 localStorage」时：
- 该标签页仅保留内存阻断（本标签页 fail-closed）；
- 共享存储无阻断标记、Token 仍残留，`storage` 事件不会传播任何变化；
- 其他已打开旧业务页面的标签页（尤其休眠/漏收事件）可能继续使用旧会话或显示旧数据。

### 2.2 修复内容

- `client/src/utils/storage.js`：
  - `markIsolationBlock()` 首次进入阻断态即广播失效事件（`source: 'isolation-block'`），本标签页立刻跳阻断页；
  - 新增 `adoptRemoteIsolationBlock()`：采纳其他标签页广播的阻断态内存副本，使未持久化标记时本标签页同样拒绝写入与上传；
  - 新增 `captureSessionState()`、`revalidateSessionState()`、`onResume()`、`runResumeHooks()`：标签页恢复可见（`visibilitychange`）与 bfcache 恢复（`pageshow.persisted`）时比对待共享存储的 Token/阻断标记，漏收 `storage` 事件也能失效旧页面；状态未变化不重复触发；
  - 在阻断状态变更与失效事件后更新已确认会话快照，避免重复跳转/循环。
- `client/src/utils/sessionSync.js`：
  - 新增同源 `BroadcastChannel`（`familyvault-session-sync-v1`）即时通知；本地清理/阻断/恢复事件在当前同步栈结束后广播最终阻断状态；
  - 接收方不盲信单次广播：`blocked=true` 时采纳内存阻断并 fail-closed；否则仍以本地持久化阻断状态与共享存储为准；无 `BroadcastChannel` 或消息丢失时由恢复复核兜底；
  - 惰性重定向去重（同路径同查询不重复 `replace`），避免恢复可见时循环；
  - 恢复可见时调用路由层注入的 `verifySession`（`authAPI.checkAuth()`）向服务端复核当前 Token 是否仍有效；旧 Token 已被撤销时立即清理并离开旧页面。
- `client/src/utils/api.js`：
  - 请求拦截器支持 `__explicitToken`，允许用明确旧 Token 调用 `/api/auth/logout`；
  - 新增 `revokeTokenBestEffort()` 与 `containResidualToken()`：登录/注册/退出/认证检查失败且旧 Token 残留时，显式调用服务端退出接口撤销旧会话（不依赖浏览器广播或存储事件），并重试清理残留 Token。
- `client/src/router/index.js`：`installSessionSync` 注入 `verifySession: () => authAPI.checkAuth()`。
- 兼容性说明：BroadcastChannel 仅作为即时通知补充；即使 Android WebView 不支持或消息丢失，仍有共享存储比对 + 恢复服务端复核 + 服务端 Token 撤销三层兜底。

### 2.3 新增测试

- `client/tests/session-isolation-failclosed-r38.test.mjs`（5 项）：三重失败内存阻断；BroadcastChannel 跨标签页阻断；休眠漏收事件恢复比对；恢复时服务端复核；广播不盲信。
- `e2e/session-isolation-r38.test.mjs`（5 项，真实双页面）：三重失败下另一标签页即时阻断且旧 Token 服务端已撤销；休眠漏收广播/事件后恢复复核离开旧页面；刷新后阻断状态恢复且新标签页被阻断、重试归档恢复；隔离恢复期间另一标签页修改旧数据被拒绝且归档内容不被污染；多标签页并发重新登录最终状态一致、无阻断、归档不丢失。

## 3. Token 存储与认证传输威胁模型（任务三）

更新 `docs/security/TOKEN_STORAGE_THREAT_MODEL.md` 第 10 节：localStorage Token 的 XSS 风险现状与缓解、HttpOnly/Secure/SameSite Cookie 属性与作用域条件、CSRF 多重防护、跨域/CORS 约束、登录/退出/会话撤销与跨标签页一致性、Android WebView Cookie 持久化验证清单、iOS 未来工程要求、双模 `AUTH_TRANSPORT=header|cookie|both` 分阶段迁移方案与回滚方案。**本阶段未迁移 Cookie、未改动认证架构**；残余风险与阶段 3 WebView/真机前置条件已记录。

## 4. 同步 API 完整性审计（任务四）

- **审计发现（修复前）**：`syncAPI.uploadData()`/`syncAllData()` 发送 `{ value }`，缺少服务端契约要求的 `expectedFamilyId`（服务端 409 `family-scope-mismatch`）与 `baseVersion`（已有记录 409 `missing-base-version`）；请求未纳入会话失效取消机制；且 `client/src` 无任何业务调用方（仅测试引用）。
- **修复**：
  - 写入请求改为 `{ value, baseVersion: meta[key] || null, expectedFamilyId: fid }`，响应后按服务端 `version` 更新作用域元数据并检查写入结果；
  - `downloadData()` 同步服务端返回的 `version` 元数据；
  - 所有 `syncAPI` 在途请求通过 `AbortController` 登记到 `StorageManager.activeControllers`，会话失效/退出/阻断时与数据层上传一并中止，返回 `session-invalidated`；请求前后保留 `syncGuard` 门禁；
  - 保留接口不删除；新增测试锁定「当前无业务调用方」状态，防止未来静默绕过 `StorageManager` 受控同步。
- **测试**：`client/tests/sync-api-integrity-r38.test.mjs`（6 项：契约载荷、逐键版本、下载元数据、在途取消、409 不污染元数据、阻断零请求）；`server/tests/sync-api-contract-r38.test.mjs`（6 项真实 HTTP：裸旧载荷 409 且不落库、缺 baseVersion 409、过期版本 409、修复载荷正常递增、GET 响应形态、跨家庭拒绝、无调用方扫描）。

## 5. 依赖与发布风险复核（任务五）

- 复核 7 项 `plist` 工具链 High（`GHSA-rwwr-mcmf-whxp`）：实际安装仍 `plist@3.1.1`（`@capacitor/cli@9.2.0 -> plist@3.1.1 / native-run@2.1.0 -> plist@3.1.1 / xcode@4.0.0 -> simple-plist@1.3.1 -> plist@3.1.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13 -> plist@3.1.1 / xcode@4.0.0`）；2026-12-26 registry 核对最新 `@capacitor/cli@9.2.1`（`plist ^3.1.0`）、`native-run@2.1.0`（`^3.1.0`）、`simple-plist@1.3.1`（`^3.0.5`）、`@trapezedev/project@7.1.13`（`^3.0.4`）、`@capacitor/assets@4.0.0`；`plist` 最新 `6.0.2`（5.0.1+ 为 ESM 主版本），无兼容安全修复版本。
- 分层确认：服务端生产依赖闭包 107 包、0 安装脚本、无 `plist`/`capacitor`（gate 显示 critical=0/high=0）；客户端运行时与 Android 静态产物不含 `plist`；仅客户端构建工具链（client dependencies 中的构建 CLI 与 devDependencies 资源生成）包含。维持 7 项 `accepted`（不改 fixed、不删记录、不强制 override），`npm audit` 全范围 total=0 不解读为已修复。更新 `docs/security/DEPENDENCY_SECURITY.md` 第 10 节与 `dependency-dispositions.json` `reviewLog`。

## 6. 本地回归结果（最终以 CI 与 PR #2 交付评论为准）

| 项目 | 结果 |
|---|---|
| 根目录 `npm test` | 22/22 通过 |
| 服务端全量（Windows 本地） | 344 项：342 通过、2 项 Linux 专属跳过、0 失败（新增 `sync-api-contract-r38` 6 项） |
| 客户端全量 | 77/77 通过（新增 `session-isolation-failclosed-r38` 5 项 + `sync-api-integrity-r38` 6 项） |
| 既有浏览器 E2E | `release-browser`、`pwa-offline`、`media-cache-revocation` 合计 13/13 通过 |
| 会话/CSP E2E | `session-csp-r36` 11/11、`session-isolation-r37` 1/1、`session-isolation-r38` 5/5，合计 17/17 |
| 构建与 PWA | `npm run build` 成功（precache 78）；`verify-client-build` `ok=true, errors=0` |
| Staging 验收 | `npm run staging:acceptance` 11/11 通过（CSP=ok(hash匹配)） |
| 依赖门禁 | `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；记录 26=19 fixed+7 accepted |
| 严格样式探测 | 真实浏览器全路由/交互 CSP 违规 0、页面错误 0 |
| Android API 26/34/36 / Docker | 本地无模拟器/Docker，最终结果以 CI 对应 Job 与交付评论为准 |

## 7. 残余风险与第三十九阶段建议

| 风险 | 等级 | 说明/建议 |
|---|---|---|
| localStorage Token 同源 XSS 可读 | 中（接受） | CSP 严格化降低执行面但不消除；建议第三十九阶段启动 `AUTH_TRANSPORT=both` 服务端/客户端实现与 CSRF 专项测试，按威胁模型第 10 节分阶段推进（Android/iOS 验证为切 `cookie` 前置） |
| 极端故障下无持久化阻断标记 | 低 | 已有内存阻断 + 广播 + 恢复复核 + 服务端撤销四层；若网络同时中断且浏览器全量丢消息，服务端撤销可能延迟，建议后续评估离站前 `navigator.sendBeacon`/重试队列（需评估隐私与可靠性） |
| 构建工具链 `plist` High | 低（非运行面） | 维持 accepted 并跟踪上游 `plist 5.x` 适配；不强制 override |
| Android WebView 兼容 | 低/待 CI | BroadcastChannel/CSSOM/严格样式在 API 26/34/36 的回归以 CI `android-emulator-acceptance` 为准；建议第三十九阶段在 Android 验收脚本中补充恢复复核场景 |
| `syncAPI` 无调用方但保留 | 低 | 已修复契约并加调用方扫描测试；后续若需使用应统一走 `StorageManager` 或补充并发/合并策略评估 |
| iOS 工程缺失 | 中（范围外） | 无 `client/ios`，不声称验收；新增前按威胁模型 10.7 验证 Cookie/持久化/清除 |
| 极端故障 E2E 依赖单页注入 `Storage.prototype` 模拟配额/清理失败 | 低 | 真实浏览器共享存储与双页面为真，故障注入仅限单页原型方法；已在文档说明并保留服务端真实撤销/真实数据库断言 |
