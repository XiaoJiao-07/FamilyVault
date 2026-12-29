# FamilyVault 第三十六阶段：前端会话隔离、CSP 与多标签页安全加固

范围：不更换认证体系、不迁移 HttpOnly Cookie、不改动 SQLite/sql.js 架构；聚焦退出异常分支、多标签页主动同步、已渲染旧家庭页面失效、服务端 CSP 与未来 Cookie 迁移兼容性。

## 1. 退出登录异常分支修复

涉及文件：`client/src/utils/sessionGuard.js`、`client/src/utils/storage.js`、`client/src/utils/api.js`。

### 1.1 原问题与修复

| 分支 | 原行为 | 修复后 |
|---|---|---|
| `storage.onSessionCleared()` 抛异常 | 仅标记隔离阻断，未清除 `TOKEN_KEY` | 无论异常来源，尽最大努力移除 Token，保留旧家庭数据与活动指针，标记阻断并返回结构化 `archive-failed`（含 `tokenCleared`、`blockPersisted`、`detail`） |
| 归档失败（`!cleared.ok`） | 尝试移除 Token 但忽略移除失败 | 移除 Token 后若失败，改报 `session-clear-failed`；`USER_KEY`、活动指针与旧作用域数据全部保留用于恢复；绝不清除隔离阻断标记 |
| 成功分支移除 Token/用户失败 | 标记阻断但错误信息不完整 | 分别记录 `tokenCleared`/`userCleared`，返回结构化 `session-clear-failed`；仅在两项均成功且归档成功后才清除隔离阻断标记 |
| 后台任务复用旧 Token | 仅取消定时器与 deferredWrites，已发出的请求仍携带旧 Token | 引入 `sessionEpoch` 与 `AbortController` 集合；`onSessionCleared` 第一步即调用 `emitSessionInvalidation()` 递增代数、取消所有定时器/待推送/在途请求；`push`/`performPush`/`hydrate` 在排队前后与响应到达后校验代数与 Token；`syncAPI.uploadData`/`syncAllData` 校验 Token 未变更 |
| 隔离阻断页可达性 | 已由路由 meta 放行 | 保持 `allowWhenIsolationBlocked: true` 与 `ALLOWED_WHILE_BLOCKED`，新增异常分支仍不得清除阻断标记 |

所有退出失败均返回结构化错误：`{ ok:false, isolationBlocked:true, reason, message, tokenCleared, userCleared?, blockPersisted, detail }`；`authAPI.logout()` 向 UI 透传 `reason`、`tokenCleared`、`blockPersisted`。

### 1.2 真实回归测试

`client/tests/logout-failure-r36.test.mjs`（7 项）：正常退出；`onSessionCleared` 抛异常；localStorage 配额耗尽；Token 清理失败；用户信息清理失败；退出期间未完成上传中止；退出后后台任务尝试继续上传。

## 2. 多标签页主动会话同步

涉及文件：`client/src/utils/storage.js`、`client/src/utils/sessionGuard.js`、`client/src/utils/sessionSync.js`、`client/src/router/index.js`、`client/src/App.vue`。

- 浏览器 `storage` 事件在 `StorageManager.bindLifecycle()` 中**只注册一次**（`lifecycleBound` 幂等），页面真正卸载（`pagehide` 且 `!persisted`）时通过 `unbindLifecycle()` 完整移除监听，bfcache 恢复（`pageshow.persisted`）时重新绑定。
- 仅会话/作用域类键触发失效：`familyvault_auth_token`、`familyvault_current_user`、`familyvault__active_family`、`familyvault__isolation_block` 以及 `localStorage.clear()`；普通家庭数据键（`familyvault_s_*`/`familyvault_sm_*`）变化不触发会话失效，避免打断正常编辑。
- `handleExternalStorageChange()` 调用 `emitSessionInvalidation()`：递增 `sessionEpoch`、取消定时器/待推送/在途上传、清空 `hydrated`/`lastSyncedAt`、广播失效事件。
- `installSessionSync()` 订阅失效广播并协调路由：Token 删除/替换或用户变更 → `router.replace('/login')`；活动家庭指针变化 → 重跑当前路由守卫；隔离阻断键写入 → `/isolation-failure`。跳转使用 `replace` 并有 800ms 同目标去重，避免循环跳转；已在目标路径时不重复跳转。
- 当前标签页自身 Token/用户变更不触发 `storage` 事件，由 `clearSessionWithGuard` 与 `persistSessionUserSafely` 主动广播；账号切换成功（新 Token 已写入）不踢出用户，仅使旧会话上传与旧页面失效。
- `App.vue` 订阅失效事件，递增 `sessionEpoch` 并作为 `<component :key>` 的一部分，强制重挂载当前页面以清除已渲染的旧家庭 DOM/组件内存态；同时调用 `clearMediaCache()` 清理旧签名媒体链接并移除 `sessionStorage` 中的 `fv_cloud_connected`。
- 真实浏览器双页面 E2E（`e2e/session-csp-r36.test.mjs`）验证两个独立 Page 之间的实际 `storage` 事件同步，而非仅共享 `MemoryStorage`。

## 3. CSP 完整策略与配置位置

- **配置位置**：`server/src/config/csp.js`（`buildContentSecurityPolicy`、`inlineScriptHashes`、`CSP_HEADER`）；在 `server/src/app.js` 的 `createApp()` 中通过统一中间件对所有响应下发 `Content-Security-Policy` HTTP 响应头。优先使用 HTTP 响应头，不使用 `<meta http-equiv="Content-Security-Policy">`，避免 HTML 缓存导致策略漂移。
- **最终策略**（SHA-256 hash 由构建产物 `client/dist/index.html` 与源码 `client/index.html` 的内联 `<script>` 正文计算，当前为 `'sha256-fOSuFLb68a6HK5yIWMxlGRIQr9XS1YTHWSvN0/uKk2M='`）：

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

- **约束说明**：
  - `script-src` **不含 `unsafe-eval`，不含 `unsafe-inline`**；仅精确 hash 放行 Android 8 WebView（Chromium 69）的 `globalThis`/`Object.fromEntries` 内联 polyfill；授权 hash 由 `KNOWN_INLINE_SCRIPT_HASHES` 白名单固定，磁盘上存在 `client/index.html` 或 `client/dist/index.html` 时必须与白名单完全一致，独立 Staging release 目录（无 client HTML）按白名单放行，出现未授权内联脚本或空 hash 时 fail-closed 抛错，不回退宽松策略。
  - `style-src` 保留 `'unsafe-inline'`：Vue `:style` 与 Vant Toast/Popup 内联样式属性无法用 hash 放行；脚本侧保持严格，这是有意且最小化的放宽，未放宽任何脚本规则。
  - 图片来源覆盖同源、`data:` 缩略图、`blob:` 预览、高德地图瓦片（`webrd1..4.is.autonavi.com`）与云存储签名链接；`connect-src` 覆盖同源 API 与 WorkBuddy 云服务（第三十七阶段已核实 OAuth 中继为整页 `location` 导航，不需要 `connect-src` 授权并已移除）；`font-src` 覆盖 Vant 图标字体（第三十七阶段通过 `client/vite.config.js` 的构建插件将协议相对 URL 改写为显式 `https://at.alicdn.com`，已移除 `http://` 与未使用的 `fonts.gstatic.com`）。
  - 未添加 `upgrade-insecure-requests`，以免破坏 Android 模拟器 `http://localhost:3100` 验收源；生产通过 HTTPS 托管与 `cleartext:false` 保证传输安全。
- **Staging 先行验证**：`scripts/staging-acceptance.mjs` 第 2 步验证首页 CSP 头、指令、hash 与构建产物内联脚本精确匹配；本地 Staging 验收 `ok=true` 后才纳入正式策略与 CI。

## 4. Cookie 迁移兼容性保留

- 当前请求拦截器仍从 `localStorage` 读取 Token 并设置 `X-Auth-Token` + `Authorization: Bearer`；本阶段未改动认证架构，未引入 Cookie 或 `credentials`。
- CSP `form-action 'self'`、`frame-ancestors 'none'`、`connect-src` 显式来源与 `default-src 'self'` 与将来 `HttpOnly; Secure; SameSite=Lax` Cookie + CSRF 双重防护方案兼容；双模 `AUTH_TRANSPORT` 切换不需要放宽 CSP。
- 若未来 OAuth 回调改为跨站表单 POST，需单独评估 `form-action` 白名单；当前 OAuth 为整页导航（`window.location`），不受 `form-action` 限制。

## 5. 兼容性验证结果（本地预检，最终以 CI 为准）

| 项目 | 结果 |
|---|---|
| Vue / Vite 构建 | `npm run build` 成功，Vite 8 + PWA 78 条 precache；真实浏览器 E2E 6/6、PWA 1/1、媒体缓存 6/6 通过 |
| Chromium / 桌面浏览器 | `e2e/session-csp-r36.test.mjs` 第三十六阶段 9/9 通过（双标签页退出/账号切换/待上传取消/DOM 失效/CSP 拦截与放行/图片与签名媒体/PWA 离线恢复/首屏性能）；第三十七阶段追加第 10 项来源最小化回归（现 10/10） |
| PWA Service Worker | `sw.js` 与 `registerSW.js` 同源加载，CSP 无 `worker-src`/`script-src` 违规，离线重载与联网恢复通过 |
| Android API 26/34/36 | `scripts/android-emulator-acceptance.mjs` 新增 `csp-webview` 必需验收项，验证 WebView CSP 头、首屏挂载、登录页与 `/api/health`（以 CI 模拟结果为准） |
| Docker Staging | `npm run staging:acceptance` 11/11 通过，第 2 步验证 CSP hash；Docker 部署验收以 CI 结果为准 |
| iOS | 仓库尚无 `client/ios` 工程，**不声称通过 iOS 验收** |

## 6. 监听器与性能检查

- `storage` 监听单实例注册一次；`unbindLifecycle()` 在页面卸载时移除 `pagehide`/`pageshow`/`online`/`storage`/`visibilitychange`；`sessionSync` 的失效订阅由 `installSessionSync()` 返回 disposer，无重复注册。
- 跳转去重、`router.replace` 与「当前标签页账号切换成功不跳登录」设计避免循环跳转与无限刷新。
- 首屏加载 E2E 记录 CSP 下导航与应用挂载耗时（阈值 10s），实际远低于阈值；正常页面零 CSP 违规、零 pageerror。
- 旧版本客户端不受影响：CSP 为服务端响应头，旧客户端静态资源与同源 API 请求均满足策略；未修改服务端 API 契约或认证协议。

## 7. 残余风险

| 项 | 等级 | 说明 |
|---|---|---|
| `style-src 'unsafe-inline'` | P4 | Vue/Vant 内联样式属性所需；脚本侧严格，需后续重构内联样式才能移除 |
| Android 8 WebView 旧内核 CSP 兼容性 | P3 | 依赖精确 hash 与 `worker-src 'self'`；CI API 26/34/36 真实验证后确认 |
| 第三方云存储签名 URL 域名变化 | P3 | 当前白名单为 `familyvault.app.workbuddy.host`；若云存储改用其他域名需同步更新 CSP `img-src`/`media-src` |
| CSP 外部字体来源 | P4 | 第三十七阶段已将 `font-src` 收紧为仅 `https://at.alicdn.com`；若 Vant 更换字体 CDN 需同步更新 `client/vite.config.js` 改写规则与 `font-src` |
| 多标签页已渲染页面在极端弱网下的重挂载时序 | P3 | 主动失效与 epoch 校验已覆盖；复杂页面仍有渲染瞬态，需要持续 E2E 观测 |
| Windows 既有 staging 清理时序 EPERM 抖动 | P3 | 第三十五阶段已记录，本阶段未改动既有测试/脚本 |

## 8. 后续状态（第三十八阶段，2026-12-26）

本文档记录第三十六阶段当时的策略与结论，其中已被后续阶段更新的部分如下（以 `docs/security/SESSION_ISOLATION_CSP_STAGE38.md` 为准）：

- 第 3 节与第 7 节中的 `style-src 'self' 'unsafe-inline'` 已于第三十八阶段移除：模板内联样式迁移为全局 class/CSS 变量，`style-src` 改为 `'self'` + `client/src/utils/archive.js` 家族档案 iframe 静态 `<style>` 精确 SHA-256 hash；
- `img-src` 地图瓦片域名由 `webrd1..4.is.autonavi.com` 修正为实际使用的 `webrd01..04.is.autonavi.com`；
- 第三十七阶段已将 `font-src` 收紧为 `'self' data: https://at.alicdn.com`、`connect-src` 移除 `https://www.workbuddy.cn`。

