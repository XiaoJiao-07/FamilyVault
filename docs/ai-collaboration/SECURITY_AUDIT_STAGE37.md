# 第三十七阶段安全审计：会话阻断彻底闭环与 CSP 最小权限整改

依据：第三十六阶段独立复核发现的 P1 问题（账号切换归档失败后旧 Token 残留、上传系统在隔离阻断期间缺少数据层硬门禁）及 CSP 来源最小化要求。执行分支：`fix/family-switch-data-leak`；基线 HEAD：`5bc37f623ff8b10bea7578024b39988bbffc2479`。

## 1. 结论

- **账号切换归档失败后的旧 Token 残留（P1）已闭环**：`persistSessionUserSafely()` 的 `onSessionCleared()` 抛异常、归档返回失败、旧凭证移除失败、新会话写入失败等分支均尽力移除旧 Token，并返回结构化错误；保留 `USER_KEY`、活动家庭指针与唯一旧数据副本，绝不写入新 Token，隔离恢复页可达。
- **上传系统数据层硬门禁已落地**：`storage.js` 的 `set`/`remove`/`clear`/`schedule`/`push`/`performPush`/`hydrate`/`flushPending`/`releaseDeferredWrites`/`retryIsolationRecovery` 与 `api.js` 的请求拦截器、`syncAPI.uploadData`/`syncAllData`/`downloadData` 均以 `isolation-blocked`、`sessionEpoch`、Token 与活动家庭 ID 为硬条件 fail-closed；在途请求通过 `AbortController` 中止；响应前后再次校验。
- **CSP 来源已最小化**：移除 `font-src http://at.alicdn.com`（改为构建期 HTTPS 改写）、`font-src https://fonts.gstatic.com`（无实际引用）与 `connect-src https://www.workbuddy.cn`（OAuth 为整页导航）；`script-src` 仍无 `unsafe-eval`/脚本 `unsafe-inline`，保留精确 SHA-256 内联 hash 机制。
- 未更换认证体系、未迁移 Cookie、未修改 `main`/未合并 PR #2/未部署生产/未操作真实家庭数据；未删除或跳过任何测试。

## 2. 关键实现证据

| 领域 | 文件 | 要点 |
|---|---|---|
| 账号切换失败 | `client/src/utils/sessionGuard.js` | 新增 `blockedSwitchResult()`；`persistSessionUserSafely()` 所有失败分支移除旧 `TOKEN_KEY`、广播会话失效、标记阻断、保留旧用户/家庭/数据、返回 `{ ok:false, isolationBlocked:true, tokenCleared, userCleared:false, blockPersisted, reason, detail }`；`setItem` 失败回滚新 Token |
| 上传硬门禁（存储层） | `client/src/utils/storage.js` | `isIsolationBlocked()` 在数据写入、调度、入队、请求前、响应后、冲突合并前、冲刷与 hydrate 全链路校验；`uploadGuard()` 统一阻断/代数/Token/作用域检查；`emitSessionInvalidation()` 中止 `activeControllers` |
| 上传硬门禁（API 层） | `client/src/utils/api.js` | 请求拦截器拒绝阻断态下 `/data*`、`/upload*`；`syncGuard()` 在 `uploadData`/`syncAllData`/`downloadData` 请求前后校验；`/auth/*`、归档恢复接口保持可用 |
| CSP 收紧 | `server/src/config/csp.js` | `connect-src 'self' https://familyvault.app.workbuddy.host`；`font-src 'self' data: https://at.alicdn.com`；其余指令不变 |
| 字体 HTTPS 改写 | `client/vite.config.js` | 新增 `enforceHttpsFontUrls()` 构建插件，CSS 中 `url(//at.alicdn.com/...)` 统一改写为 `url(https://at.alicdn.com/...)`，消除协议相对 HTTP 回退 |
| 测试接入 | `.github/workflows/ci.yml`、`scripts/` | `build-and-smoke` 新增 `e2e/session-isolation-r37.test.mjs`；Android 模拟器验收沿用并运行 `csp-webview` 必需项 |

## 3. 新增与更新测试

| 测试 | 数量 | 覆盖 |
|---|---|---|
| `client/tests/session-isolation-failclosed-r37.test.mjs` | 14 | A→B 切换归档失败、旧 Token 清理、B Token 不写入、旧数据保留、`onSessionCleared` 异常、`set`/`schedule`/`push`/`hydrate`/`flushPending` 阻断、旧页面异步回调、Token 清理失败、配额耗尽内存阻断、`syncAPI` 硬门禁、恢复后重新登录正常上传、401/退出/注册登录/路由守卫一致性 |
| `e2e/session-isolation-r37.test.mjs` | 1（复合双标签页） | 真实浏览器两个独立 Page 共享同源存储：A 编辑/待上传 → B 归档失败切换账号 → A 经真实 `storage` 事件跳转隔离页 → 旧上传被取消且不落库 → 阻断期间业务路由不可进入 → 恢复后重新登录并上传成功 |
| `server/tests/csp-policy-r36.test.mjs` | +1（共 5） | 构建产物无协议相对/明文 HTTP 字体 URL；脚本规则不放宽 |
| `e2e/session-csp-r36.test.mjs` | +1（共 10） | 登录与业务页无 `http://at.alicdn.com`/`www.workbuddy.cn` 请求、无 CSP 违规 |

## 4. 本地验证汇总

- 根目录 `npm test`：22/22。
- 服务端 `node --test server/tests/*.test.mjs`：338 项，336 通过，2 项 Linux 专属跳过，0 失败。
- 客户端 `node --test client/tests/*.test.mjs`：66/66。
- 真实浏览器 E2E：`session-isolation-r37` 1/1、`session-csp-r36` 10/10。
- 构建：`npm run build` 成功，PWA precache 78 条；`node scripts/verify-client-build.mjs` `ok=true, errors=0`；构建产物 CSS 已确认 `url(https://at.alicdn.com/...)`，无 `url(//at.alicdn.com` 与 `http://at.alicdn.com`。
- Staging：`npm run staging:acceptance` 11/11，第 2 步 `CSP=ok(hash匹配)`。
- CI（Linux/Windows NTFS/Node 24/26/Android API 26/34/36/Docker）：以提交后对应 Run 与 PR #2 交付评论为准，本文件不预写结果。

## 5. 残余风险与第三十八阶段建议

| 项 | 等级 | 说明 |
|---|---|---|
| `style-src 'unsafe-inline'` | P4 | Vue/Vant 内联样式属性需要；脚本侧保持严格。建议逐步以 CSS class/变量替换运行时内联 style 后移除 |
| 第三方字体/云存储域名变更 | P3/P4 | 字体固定 `https://at.alicdn.com`（Vite 插件改写）；云存储固定 `familyvault.app.workbuddy.host`；域名变化须同步更新策略与测试 |
| Android 8 WebView 兼容 | P3 | 依赖精确内联 hash、`worker-src 'self'`、HTTPS 字体；由 CI API 26/34/36 验证 |
| Cookie 迁移前置 | P3 | 未迁移；需 Android/iOS 真机验证后按 `TOKEN_STORAGE_THREAT_MODEL.md` 推进双模 `AUTH_TRANSPORT` |
| 既有 Windows 清理时序 EPERM 抖动 | P3 | 非本阶段引入，持续观测 |
| `plist` 工具链依赖 | P2（accepted） | 上游未适配，维持既有处置 |

第三十八阶段建议：

1. 收集 CSP 违规上报（`report-to`/`report-uri` 或采样遥测）并评估将 `style-src` 内联样式替换为 CSS class/变量，目标移除 `style-src 'unsafe-inline'`。
2. 在 Android 模拟器/真机上完成 Cookie 兼容性验证（`SameSite`、WebView 持久化），为 `AUTH_TRANSPORT` 双模灰度提供依据。
3. 继续把历史静态源码断言型测试迁移为真实行为测试，并评估隔离恢复页在弱网/重挂载下的交互体验优化。
4. 跟踪 `plist` 上游修复并定期复核依赖门禁；维持 Windows 清理时序观测。
