# FamilyVault 第三十六阶段审计与整改报告（前端会话隔离、CSP 与多标签页安全加固）

基线：`c016fc9390450ee00520acf48077fc4995d3199e`（第三十五阶段通过 HEAD，PR #2 分支 `fix/family-switch-data-leak`）。
执行日期：2026-12-26。
约束遵守：仅修改 PR #2 分支，未修改 `main`，未合并 PR，未部署生产，未操作真实家庭数据/归档，未更换 SQLite/sql.js，未引入 Redis，未迁移 HttpOnly Cookie，未删除既有测试，未放宽脚本 CSP 规则。

## 一、退出异常分支与旧 Token 清理

- `client/src/utils/sessionGuard.js`：重写 `clearSessionWithGuard()` 全部成功/失败分支，修复 `onSessionCleared()` 抛异常时 Token 未清理的问题；归档失败时保留旧家庭数据、活动指针与阻断标记，仅移除 Token；Token/用户清理失败返回结构化 `session-clear-failed`（含 `tokenCleared`/`userCleared`/`blockPersisted`/`detail`），绝不清除阻断标记伪装成功；隔离阻断页始终可进入。
- `client/src/utils/storage.js`：新增 `sessionEpoch`、`activeControllers`、`emitSessionInvalidation()`；`onSessionCleared()` 第一步即取消定时器/待推送/在途请求并递增代数，`push`/`performPush`/`hydrate` 在排队前后与响应到达后核对代数与 Token。
- `client/src/utils/api.js`：`logout()` 透传结构化错误；`syncAPI.uploadData`/`syncAllData` 在开始前与循环中校验 Token 未变更，退出后不再复用旧 Token。
- 真实回归：`client/tests/logout-failure-r36.test.mjs` 7 项（正常退出、归档异常、配额耗尽、Token 清理失败、用户信息清理失败、未完成上传中止、退出后后台上传尝试），7/7 通过。

## 二、多标签页会话同步与旧页面失效

- `storage.js` 单例幂等注册 `window.storage` 监听，页面卸载时 `unbindLifecycle()` 完整移除，bfcache 恢复时重新绑定；仅会话/作用域类键触发失效，普通家庭数据键不打断正常编辑。
- `sessionSync.js` + `router/index.js`：Token 删除/替换或用户变更跳登录，活动家庭指针变化重跑当前路由守卫，隔离阻断键写入跳阻断页；`replace` + 800ms 同目标去重防止循环跳转；当前标签页自身变更由 `sessionGuard` 主动广播，账号切换成功不踢出用户。
- `App.vue`：订阅失效事件，以 `sessionEpoch` 作为 `<component :key>` 强制重挂载旧家庭页面，调用 `clearMediaCache()` 并清理 `sessionStorage` 敏感键。
- 单元测试：`client/tests/session-sync-r36.test.mjs` 5 项（监听去重/卸载清理/普通数据键不打断、Token 删除、Token 替换、活动家庭指针变化、当前标签页会话变化与阻断页），5/5 通过。

## 三、CSP 策略与兼容性

- 配置：`server/src/config/csp.js`；`server/src/app.js` 统一响应头下发。`script-src` 仅 `'self'` + 内联 polyfill SHA-256 hash，无 `unsafe-eval`/脚本 `unsafe-inline`；`style-src 'self' 'unsafe-inline'`（Vue/Vant 内联样式属性最小放宽）；`img-src`/`media-src`/`connect-src`/`font-src` 显式列出同源与业务所需域名；`object-src 'none'`、`base-uri 'self'`、`frame-ancestors 'none'`、`form-action 'self'`。
- 缺失 hash 时 fail-closed；Staging 第 2 步先行验证 CSP 头与内联脚本 hash 精确匹配（`npm run staging:acceptance` 11/11 通过）。
- 完整策略、兼容性与运维维护要求见 `docs/security/FRONTEND_SESSION_CSP_STAGE36.md` 与 `docs/RELEASE_OPERATIONS_RUNBOOK.md` 第 28 节。

## 四、新增测试与本地验证

| 测试文件 | 项数 | 本地结果 |
|---|---|---|
| `client/tests/logout-failure-r36.test.mjs` | 7 | 7/7 |
| `client/tests/session-sync-r36.test.mjs` | 5 | 5/5 |
| `server/tests/csp-policy-r36.test.mjs` | 3 | 3/3 |
| `e2e/session-csp-r36.test.mjs` | 9 | 9/9（真实 Chromium/Edge 双页面、CSP 拦截/放行、签名媒体、PWA 离线恢复、首屏性能） |

- 本地全量：根目录 `npm test`、服务端全量、客户端 52/52、既有 E2E（release-browser 6/6、pwa-offline 1/1、media-cache 6/6）、`npm run build`、`npm run staging:acceptance` 11/11 均通过。
- CI 新增步骤：`.github/workflows/ci.yml` 的 `build-and-smoke` 增加 `e2e/session-csp-r36.test.mjs`；Android 模拟器验收新增必需项 `csp-webview`（API 26/34/36 验证 WebView CSP 头、首屏挂载与 API）；Windows/Node24/26 继续运行服务端与客户端全量。

## 五、剩余风险与阶段建议

- 残余：`style-src 'unsafe-inline'`（P4）；Android 8 旧 WebView CSP 兼容性以 CI API 26/34/36 结果为准（P3）；第三方云存储签名域名变更需同步更新 CSP（P3）；多标签页极端弱网重挂载时序（P3）；Windows 既有 staging 清理 EPERM 抖动（P3，未改动）；iOS 无独立工程，不声称通过 iOS 验收。
- 下一阶段建议：结合 CSP 违规上报与自动化监控评估移除 `style-src 'unsafe-inline'`；完成 Android/iOS 真机 Cookie 兼容性验证后按 `TOKEN_STORAGE_THREAT_MODEL.md` 推进双模 `AUTH_TRANSPORT` 灰度；加固 Windows 清理重试；追踪上游 `plist` 适配。

## 六、CI 首轮失败与整改（真实运行记录）

首轮 CI（run `51880766152`，HEAD `6a1cd4ed3fc79b8c2053e815c6eedc5c9e9d5e05`）暴露两处本阶段代码缺陷：

1. **CSP 哈希解析依赖构建产物与完整仓库**：Staging 独立 release 目录与服务端测试阶段（前端构建之前）均不含 `client/dist/index.html`，导致 `buildContentSecurityPolicy()` 启动抛错，Linux / Windows / Node 24 / Node 26 服务端测试与 Staging 进程安全测试失败。整改：`server/src/config/csp.js` 引入精确授权哈希白名单 `KNOWN_INLINE_SCRIPT_HASHES`；磁盘上存在 client HTML 时必须与白名单完全一致，否则 fail-closed 抛错；独立 release 目录按白名单精确放行；`scripts/staging.mjs` release 同步拷贝 `client/index.html`；`server/tests/csp-policy-r36.test.mjs` 补充无构建产物场景与未授权脚本 fail-closed 回归。全程未放宽 `unsafe-eval` 或脚本 `unsafe-inline`，未跳过测试。
2. **Android 验收脚本缺少 `assert` 导入**：新增 `csp-webview` 检查使用 `assert` 但未导入 `node:assert/strict`，导致 API 26/34/36 首项即报 `assert is not defined`。整改：补充 `import assert from 'node:assert/strict'`。

整改后本地复验：根目录 22/22、服务端 337（335 pass / 2 Linux 专属 skipped / 0 fail）、客户端 52/52、双标签页与 CSP E2E 9/9、Staging 11/11（CSP hash 匹配），并模拟无 `client/dist` 场景验证服务端 CSP 与 Staging 进程安全测试 7/7 通过。
