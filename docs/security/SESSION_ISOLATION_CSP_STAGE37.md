# FamilyVault 第三十七阶段：会话阻断彻底闭环与 CSP 最小权限整改

范围：不更换认证体系、不迁移 HttpOnly Cookie、不改动 SQLite/sql.js 架构；针对第三十六阶段独立复核发现的 P1 问题做闭环整改，并进一步收紧 CSP 外部来源。

## 1. 账号切换归档失败后的旧 Token 残留修复

涉及文件：`client/src/utils/sessionGuard.js`、`client/src/utils/storage.js`、`client/src/utils/api.js`。

### 1.1 根因

第三十六阶段已修复退出登录（`clearSessionWithGuard()`）的异常分支，但账号切换路径 `persistSessionUserSafely()` 在 `needsIsolation` 分支存在同构缺口：

- `storage.onSessionCleared()` 抛异常时只标记隔离阻断，未移除旧 `TOKEN_KEY`；
- `onSessionCleared()` 返回 `{ ok: false }`（归档失败）时直接返回，旧账号 Token 仍留在 `localStorage`；
- 归档成功但移除旧 Token / USER_KEY 失败时，错误未区分且仍可能继续写入新 Token。

### 1.2 修复后的统一语义

新增 `blockedSwitchResult()` 统一构造结构化失败结果：`{ ok:false, isolationBlocked:true, reason, familyId, tokenCleared, userCleared:false, blockPersisted, message, detail }`，并确保隔离阻断标记尽力落盘（落盘失败仍有内存阻断兜底）。

| 分支 | 修复后行为 |
|---|---|
| `onSessionCleared()` 抛异常 | 尽力移除旧 `TOKEN_KEY`；移除成功时主动广播会话失效（`emitSessionInvalidation`）；保留 `USER_KEY`、活动家庭指针与旧作用域数据；标记 `archive-failed`（Token 移除失败则为 `session-clear-failed`）；返回 `ok:false`，**不写入新 Token** |
| `onSessionCleared()` 返回 `ok:false`（归档失败） | 同样移除旧 `TOKEN_KEY`；绝不删除旧家庭数据副本与活动指针；`tokenCleared` 如实反映结果；不写入新 Token |
| 归档成功但 Token/用户移除失败 | 清除成功的项按实际记录；至少移除旧 Token；标记 `session-clear-failed`；不写入新 Token |
| 归档后仍存在阻断态 | 返回 `ok:false`，保留阻断标记，不写入新 Token |
| 写入新 Token/用户时 `setItem` 抛异常 | 回滚移除新 Token（以及可能的半写入状态），标记 `session-write-failed`，返回结构化错误；旧 `USER_KEY` 尽力回滚保留 |
| 全部成功 | 写入新 Token/用户，主动广播 `identity-changed` 使旧页面上传与旧 DOM 失效，返回 `{ ok:true }` |

约束核对：

- **不得为清 Token 删除唯一旧数据副本**：所有失败分支只移除 `TOKEN_KEY`（认证凭证），`USER_KEY`、`familyvault__active_family`、`familyvault_s_<fid>_*` 与未成功归档的数据全部保留。
- **不得把归档失败伪装成登录成功**：`authAPI.login()` / `register()` 捕获 `isolation-blocked` 错误并返回 `{ success:false, isolationBlocked:true, reason, message }`；`PersistSessionUserSafely().ok` 始终为 `false`。
- **隔离恢复页可达**：阻断态下 `evaluateRouteAccess()` 仅放行 `/login`、`/welcome`、`/isolation-failure`；其余路由重定向到隔离恢复页并在阻断解除前拒绝进入业务页面。
- **401 / 退出 / 注册 / 登录 / 路由守卫一致性**：401 与退出走 `clearSessionWithGuard()`（第三十六阶段已修复）；登录/注册与路由守卫走 `persistSessionUserSafely()`；二者均采用「先归档 → 再清旧凭证 → 失败阻断」同一顺序，失败结果均带 `isolationBlocked`/`reason`。

## 2. 上传系统隔离阻断硬门禁

涉及文件：`client/src/utils/storage.js`、`client/src/utils/api.js`。数据层自身 fail-closed，不依赖页面跳转或路由守卫。

### 2.1 storage.js

| 入口 | 阻断/失效后的行为 |
|---|---|
| `set()` / `remove()` / `clear()` | 阻断态返回 `false`（不写本地数据、不调度上传）；`clear()` 不清旧数据（保留恢复副本） |
| `schedule()` | 阻断态或切换屏障期间直接返回，不创建定时器、不写入 `deferredWrites` |
| `push()` | 入口 `uploadGuard()` 先查阻断态 → 阻断态直接返回 `{ ok:false, reason:'isolation-blocked' }`，不入队；排队后再次校验 `sessionEpoch`/Token/家庭 ID |
| `performPush()` | 请求发出前、响应到达后、409 冲突合并前与最终确认前均调用 `uploadGuard()`；阻断/失效时通过 `activeControllers` 中的 `AbortController` 尽力中止在途请求，丢弃响应，不写元数据、不更新 UI |
| `flushPending()` | 先查阻断态；阻断时取消所有既有定时器、清空 `deferredWrites`，不补发任何旧上传；冲刷循环每一轮再次校验 epoch/Token |
| `hydrate()` | 入口与响应解析后均校验阻断态、`sessionEpoch`、Token 与家庭 ID；阻断时不发起 `GET /api/data` |
| `releaseDeferredWrites()` | 阻断态不释放任何待同步写入 |
| `retryIsolationRecovery()` | 恢复完成后清除阻断，但不会自动重启旧上传；需重新登录走正常 `hydrate` 流程 |
| `onOnline` / `visibilitychange` | 阻断态或 Token 已清时不再触发 `hydrate()` / flush |

### 2.2 api.js

| 入口 | 阻断/失效后的行为 |
|---|---|
| axios 请求拦截器 | 阻断态下任何 `/data*`、`/upload*` 请求直接以 `isolation-blocked` 拒绝；认证与隔离恢复端点（`/auth/*`、`/family/archives` 等）不受影响 |
| `syncAPI.uploadData()` | 请求前后调用 `syncGuard()`（阻断态、`sessionEpoch`、Token、活动家庭 ID），任一不一致返回结构化失败且不发请求 |
| `syncAPI.syncAllData()` | 开始前、循环内每个键之前及每次请求后校验 `syncGuard()`；变化立即停止后续上传 |
| `syncAPI.downloadData()` | 同样在请求前后校验 `syncGuard()`，阻断期间不读取家庭数据 |

## 3. 新增回归测试

### 3.1 复合场景单元测试（`client/tests/session-isolation-failclosed-r37.test.mjs`，14 项）

覆盖任务书 14 类场景：

1. A 登录态尝试切换 B + A 本地归档写入失败 + A 的 Token 清理成功 + B 的 Token 不得写入 + A 旧家庭数据保留 + 阻断页可达（复合用例 1-5）；
2. 账号切换时 `onSessionCleared()` 抛异常 → 清理旧 Token、保留 A 数据与阻断态、拒绝 B Token；
3. 阻断态调用 `storage.set()` 拒绝写入且不创建上传任务；
4. 阻断态调用 `schedule()` 不创建定时器、不进入 `deferredWrites`；
5. 阻断态调用 `push()` 不发起网络请求；
6. 阻断态调用 `hydrate()` 不发起 `GET /api/data`；
7. 阻断态调用 `flushPending()` 取消既有定时任务且不补发旧上传；
8. 旧页面异步回调在阻断后尝试上传：在途请求被中止、后续 `set`/`push`/`syncAPI` 均被阻止；
9. Token 清理失败仍返回结构化错误，且后台任何上传路径均被阻止；
10. localStorage 配额耗尽：阻断标记无法落盘时仍保持内存阻断，禁止一切上传；
11. `syncAPI` 硬门禁：阻断后 `uploadData`/`syncAllData`/`downloadData` 全部拒绝且不发请求；
12. 隔离恢复成功后重新登录，B 会话 `hydrate` 与正常上传恢复；
13. 401 / 退出 / 注册登录 / 路由守卫在阻断态下行为一致；
14. 切换屏障期间既有在途旧上传允许完成并被 `flushPending` 等待，新上传入口仍被拒绝。

### 3.2 真实浏览器双标签页测试（`e2e/session-isolation-r37.test.mjs`，1 项复合场景）

两个独立 `Page` 共享同一 `BrowserContext`（真实 `localStorage` 与真实 `storage` 事件，非 `MemoryStorage` 模拟）：

- 标签页 A 登录并打开 `/heirloom` 渲染旧家庭数据，通过 Playwright `route` 挂起 A 的 `PUT /api/data/heirlooms` 模拟待上传；
- 标签页 B 注入 `Storage.prototype.setItem` 故障使 `familyvault__archive_*` 写入抛 `QuotaExceededError`，随后在登录页尝试切换到账号 B；
- 断言：A 通过真实 `storage` 事件跳转 `/isolation-failure`；A 的旧 Token 已清除且 B 未写入；活动家庭指针与 `familyvault_s_<fid>_heirlooms` 旧数据保留；无残缺归档；隔离页不渲染旧家庭数据；阻断期间直接访问 `/heirloom` 被重定向回隔离页；
- 释放挂起请求并触发 `online` / `visibilitychange`：不产生新的旧家庭上传；数据库中未出现未完成的待上传记录；
- B 清除存储故障并点击「重试归档并继续」→ 旧数据成功归档、阻断解除并回到登录页；重新登录 A 后旧数据可读，新建记录成功上传落库。

### 3.3 CSP 策略与 E2E 增量

- `server/tests/csp-policy-r36.test.mjs` 新增第 3 项：构建产物不含协议相对/明文 HTTP 字体 URL、脚本规则不放宽（现 5 项）。
- `e2e/session-csp-r36.test.mjs` 新增第 10 项：登录并访问 `/heirloom` 时不得出现 `http://at.alicdn.com` / `www.workbuddy.cn` 网络请求，CSP 不含这些来源且正常业务页零违规（现 10 项）。

## 4. CSP 来源最小化

配置位置：`server/src/config/csp.js`（策略与授权内联 hash 白名单）、`client/vite.config.js`（字体 URL 构建改写插件）。

| 来源 | 第三十六阶段 | 第三十七阶段 | 依据 |
|---|---|---|---|
| `font-src http://at.alicdn.com` | 放行（Vant CSS 协议相对 `url(//at.alicdn.com/...)`，本地 HTTP 源解析为明文） | **移除**；`client/vite.config.js` 新增 `enforceHttpsFontUrls()` 构建插件将 CSS 中的 `url(//at.alicdn.com/...)` 统一改写为 `url(https://at.alicdn.com/...)`，`font-src` 仅保留 `https://at.alicdn.com` | 构建产物核实无 `url(//at.alicdn.com` 与 `http://at.alicdn.com`；真实浏览器登录访问业务页无明文 HTTP 字体请求、零 CSP 违规 |
| `font-src https://fonts.gstatic.com` | 放行（防御性） | **移除** | 源码与构建产物均未引用 Google Fonts；PWA 运行时缓存规则仅针对 `fonts.googleapis.com` 且无实际请求，不影响首屏 |
| `connect-src https://www.workbuddy.cn` | 放行（OAuth 中继） | **移除** | 云 SDK 的 OAuth 流程为 `location.assign` 整页导航，不属于 `fetch`/XHR，不受 `connect-src` 约束；登录页与业务页真实浏览器探测无对该域名的网络请求 |
| `connect-src https://familyvault.app.workbuddy.host` | 保留 | 保留 | 云服务 SDK 实际 API/XHR 调用依赖 |
| `img-src` 地图瓦片与云存储 | 保留 | 保留 | 高德地图瓦片与签名媒体 URL 实际需要 |
| `script-src` | `'self'` + 精确 SHA-256 hash，无 `unsafe-eval`/`unsafe-inline` | 不变 | 保留内联脚本精确 hash 授权机制；继续 fail-closed（磁盘 HTML 出现未授权内联脚本抛错） |
| `style-src` | `'self' 'unsafe-inline'` | 保留 | Vue `:style` 与 Vant Toast/Popup 内联样式属性无法用 hash 放行；仅样式侧最小放宽，零脚本放宽。后续整改：逐步替换运行时内联 style 为 CSS class / CSS 变量后移除 |

完整最终策略：

```
default-src 'self';
script-src 'self' 'sha256-fOSuFLb68a6HK5yIWMxlGRIQr9XS1YTHWSvN0/uKk2M=';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob: https://webrd1.is.autonavi.com https://webrd2.is.autonavi.com https://webrd3.is.autonavi.com https://webrd4.is.autonavi.com https://familyvault.app.workbuddy.host;
connect-src 'self' https://familyvault.app.workbuddy.host;
font-src 'self' data: https://at.alicdn.com;
media-src 'self' blob: data: https://familyvault.app.workbuddy.host;
worker-src 'self';
child-src 'self';
manifest-src 'self';
frame-src 'none';
object-src 'none';
base-uri 'self';
frame-ancestors 'none';
form-action 'self'
```

## 5. 本地验证结果（最终以 CI 为准）

| 项目 | 结果 |
|---|---|
| 根目录 `npm test` | 22/22 通过 |
| 服务端 `node --test server/tests/*.test.mjs` | 338 项：336 通过、2 项 Linux 专属跳过、0 失败（其中 `csp-policy-r36` 5/5） |
| 客户端 `node --test client/tests/*.test.mjs` | 66/66 通过（新增 `session-isolation-failclosed-r37` 14/14） |
| 真实浏览器 E2E | `session-isolation-r37` 1/1、`session-csp-r36` 10/10 |
| 构建与 PWA | `npm run build` 成功，precache 78 条；`verify-client-build` `ok=true, errors=0`；构建产物 CSS 字体 URL 已为 HTTPS |
| Docker Staging | `npm run staging:acceptance` 11/11 通过（第 2 步 CSP=ok(hash匹配)） |
| Android API 26/34/36 | 以 CI `android-emulator-acceptance` 的 `csp-webview` 必需项结果为准 |
| iOS | 仓库尚无 `client/ios` 工程，**不声称通过 iOS 验收** |

## 6. 残余风险

| 项 | 等级 | 说明 |
|---|---|---|
| `style-src 'unsafe-inline'` | P4 | 仅样式侧最小放宽；需后续重构 Vue/Vant 内联 style 后移除 |
| Vant 图标字体 CDN 依赖 | P4 | 已固定 HTTPS `at.alicdn.com`；若 Vant 升级更换域名需同步更新 Vite 改写插件与 `font-src` |
| 云存储签名域名变化 | P3 | 当前仅放行 `familyvault.app.workbuddy.host`；域名变更需同步更新 `img-src`/`media-src` |
| Android 8 WebView 旧内核兼容 | P3 | 依赖精确 hash、`worker-src 'self'` 与 HTTPS 字体；CI API 26/34/36 真实验证 |
| 弱网下旧页面重挂载瞬态 | P3 | 数据层硬门禁已保证不会上传旧数据；页面渲染瞬态持续由 E2E 观测 |
| Windows 清理时序 EPERM 抖动 | P3 | 既有 staging 测试清理时序，本阶段未改动 |
| Cookie 迁移 | P3 | 未迁移；Android/iOS 真机验证仍为前置条件 |

## 7. 后续状态（第三十八阶段，2026-12-26）

本文档记录第三十七阶段当时的结论，其中 CSP 部分已进一步收紧，详见 `docs/security/SESSION_ISOLATION_CSP_STAGE38.md`：

- `style-src` 已移除 `'unsafe-inline'`，改为 `'self'` + 家族档案 iframe 静态 `<style>` 精确 SHA-256 hash；Vue/Vant 动态样式改经 CSSOM/CSS 变量实现；
- `img-src` 地图瓦片域名修正为 `webrd01..04.is.autonavi.com`；
- 跨标签页会话失效新增 BroadcastChannel 即时通知、恢复可见/bfcache 共享存储比对与服务端复核、旧 Token 服务端撤销兜底，覆盖第三十七阶段未闭环的「阻断标记不可持久化 + Token 清理失败」极端场景。

