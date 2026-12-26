# 第三十八阶段安全审计报告：前端安全收尾与发布风险审计（2026-12-26）

执行分支：`fix/family-switch-data-leak`；基线 HEAD：`8fc4afb351168038fe661fc0b5286dc0dfbe5794`；未修改 `main`、未合并 PR #2、未部署生产、未迁移 Cookie、未删除/跳过既有测试、未降低安全标准。

## 1. CSP 样式安全收尾

- 11 个 Vue 页面的内联样式迁移为全局 class/CSS 变量（`App.vue` 新增工具类、`.fv-popup-*`；动态头像色改 `--fv-avatar-bg`；`InterviewPage.vue` 消息头像改条件类；`MapPage.vue` 抽屉 `--fv-sheet-height`、Leaflet HTML 改 `.fv-map-*` 全局类）。
- `server/src/config/csp.js` 移除 `style-src 'unsafe-inline'`，改为 `'self'` + 档案 iframe 静态 `<style>` 精确 SHA-256 hash；无 hash/源码 hash 不一致 fail-closed。
- 修复 `img-src` 地图瓦片实际域名 `webrd01..04.is.autonavi.com`（原策略错误导致地图页 img-src 拦截）。
- `csp-policy-r36`（5 项）、`session-csp-r36`（11 项，新增严格样式 E2E）、Staging/Android 验收脚本 CSP 断言同步更新；真实浏览器全路由+交互探测 0 CSP 违规。

## 2. 跨标签页极端故障闭环

- 发现并修复：归档失败 + Token 清理失败 + 阻断标记无法写入 localStorage 时，其他标签页（尤其休眠漏收 storage 事件）可能继续使用旧会话。
- 修复：`markIsolationBlock` 首次阻断即广播；`BroadcastChannel` 即时通知 + 接收方内存阻断副本；恢复可见/bfcache 时共享存储比对；`sessionSync` 恢复可见时调用 `authAPI.checkAuth()` 服务端复核；`api.js` 在旧 Token 残留时显式调用 `/auth/logout` 由服务端撤销旧会话（不依赖单次广播/存储事件）。
- 新增单元测试 5 项（`client/tests/session-isolation-failclosed-r38.test.mjs`）与真实双标签页 E2E 5 项（`e2e/session-isolation-r38.test.mjs`），覆盖归档+Token+标记三失败、广播阻断、休眠恢复、刷新恢复、恢复中他页改数据被拒、多标签页并发重新登录。

## 3. Token 存储与认证传输威胁模型

- 更新 `docs/security/TOKEN_STORAGE_THREAT_MODEL.md` 第 10 节：localStorage XSS 风险与缓解、HttpOnly/Secure/SameSite 使用条件、CSRF 防护、跨域约束、登录/退出/会话撤销、Android WebView Cookie 持久化评估、iOS 未来要求、双模 `AUTH_TRANSPORT` 分阶段迁移与回滚方案。**未迁移 Cookie、未修改认证架构**。

## 4. 同步 API 完整性

- 审计发现 `syncAPI.uploadData`/`syncAllData` 旧实现缺少 `expectedFamilyId` 与 `baseVersion`（服务端 409 拒绝），在途请求未纳入会话失效取消，且 `client/src` 无业务调用方。
- 修复：请求携带契约字段并按响应 version 更新作用域元数据；`downloadData` 同步 version；在途请求登记 `StorageManager.activeControllers` 支持会话失效中止；保留接口并新增调用方扫描测试。
- 新增测试：`client/tests/sync-api-integrity-r38.test.mjs` 6 项、`server/tests/sync-api-contract-r38.test.mjs` 6 项真实 HTTP。

## 5. 依赖与发布风险

- 7 项 `plist` High 维持 `accepted`：实际安装 `plist@3.1.1`；2026-12-26 核对上游最新声明仍为 `plist ^3.x`，`plist@6.0.2` 为 ESM 不兼容；服务端生产闭包 107 包/0 安装脚本/无 plist；不进入客户端运行时/Android 产物。未改 accepted 为 fixed、未强制 override。
- 更新 `docs/security/DEPENDENCY_SECURITY.md` 第 10 节与 `dependency-dispositions.json` reviewLog；门禁 `ok=true, errors=0, warnings=0`。

## 6. 本地验证结果（最终以 CI 为准）

| 项目 | 结果 |
|---|---|
| 根目录 `npm test` | 22/22 |
| 服务端全量（Windows） | 344 项：342 通过、2 项 Linux 专属跳过、0 失败 |
| 客户端全量 | 77/77 |
| 浏览器 E2E | 既有 13/13 + `session-csp-r36` 11/11 + `session-isolation-r37` 1/1 + `session-isolation-r38` 5/5 |
| 构建 | `npm run build` 成功（precache 78）、`verify-client-build` `ok=true, errors=0` |
| Staging | `npm run staging:acceptance` 11/11 |
| 依赖门禁 | `ok=true, errors=0, warnings=0` |
| Android API 26/34/36、Docker、Linux/Windows CI、Node 24/26 | 本地无模拟器/Docker；以提交后 CI Run 结果与 PR #2 交付评论为准 |

## 7. 未解决问题与第三十九阶段建议

- Token 仍存 localStorage（XSS 可读，P3 接受）；建议第三十九阶段按威胁模型第 10 节实施 `AUTH_TRANSPORT=both` 与 CSRF/Origin 防护、客户端双模改造，Android/iOS 验证通过后再切 Cookie。
- 极端故障在完全离线且浏览器丢失全部跨标签页消息时服务端撤销可能延迟；建议评估待撤销队列/恢复联网重试与离站 `sendBeacon`（需评估隐私与可靠性）。
- 建议 Android 模拟器验收增加标签页恢复/严格样式回归项；跟踪 `plist` 上游升级，继续维持 accepted。
- 仓库无 `client/ios`，不声称 iOS 验收；新增 iOS 工程前需完成 Cookie/持久化专项验证。

## 8. 修改文件清单

- CSP/页面样式：`client/src/App.vue`、`client/src/pages/{About,Archive,Capsule,Graph,Heirloom,Home,Interview,Map,Places,Search,Stories}Page.vue`、`server/src/config/csp.js`。
- 会话/同步：`client/src/utils/storage.js`、`client/src/utils/sessionSync.js`、`client/src/utils/api.js`、`client/src/router/index.js`。
- 测试：`server/tests/csp-policy-r36.test.mjs`、`server/tests/sync-api-contract-r38.test.mjs`（新）、`client/tests/session-isolation-failclosed-r38.test.mjs`（新）、`client/tests/sync-api-integrity-r38.test.mjs`（新）、`e2e/session-csp-r36.test.mjs`、`e2e/session-isolation-r38.test.mjs`（新）、`scripts/staging-acceptance.mjs`、`scripts/android-emulator-acceptance.mjs`、`.github/workflows/ci.yml`。
- 文档：`docs/security/SESSION_ISOLATION_CSP_STAGE38.md`（新）、`docs/security/TOKEN_STORAGE_THREAT_MODEL.md`、`docs/security/DEPENDENCY_SECURITY.md`、`docs/security/dependency-dispositions.json`、`docs/security/FRONTEND_SESSION_CSP_STAGE36.md`、`docs/security/SESSION_ISOLATION_CSP_STAGE37.md`、`docs/RELEASE_OPERATIONS_RUNBOOK.md`、`docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md`、`docs/ai-collaboration/SECURITY_AUDIT_STAGE38.md`（新）。
