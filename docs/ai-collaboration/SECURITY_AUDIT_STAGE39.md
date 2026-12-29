# FamilyVault 第三十九阶段安全审计报告：401 认证竞态修复与全仓库安全审计

执行分支：`fix/family-switch-data-leak`；基线 HEAD：`a80b68c6d1b8102d6b753b94b36b03b4bc7dfc64`。  
本阶段未修改 `main`、未合并 PR #2、未部署生产、未操作真实用户数据/备份/数据卷、未删除历史归档、未更换 SQLite/sql.js、未引入 Redis、未迁移 Cookie、未删除或跳过既有测试、未降低安全标准。

## 1. P1 级 401 认证竞态修复

### 1.1 问题与复现

- 修复前 `client/src/utils/api.js` 响应拦截器对所有 401 无条件清理会话，未记录请求的 Token/会话代数。通过真实 Axios + 可控 HTTP 测试服务复现 9 项失败：A 旧请求 401 清除 B 会话、显式旧 Token 撤销 401 清除 B、登录失败 401 清除已有会话、旧 `checkAuth` 200 覆盖 B、旧 `logout` 清除 B、`downloadData` 元数据写入失败仍返回成功等。
- 同步修复页面直接 `fetch('/api/data')` 与独立 axios 实例绕过统一会话保护的问题。

### 1.2 修复内容

- `client/src/utils/api.js`：
  - 请求拦截器分类 `credentials`/`logout`/`explicit-token`/`auth-check`/`business`，记录 `__authToken`、`__authEpoch`、`__authKind`、`__authBound`；登录/注册不携带当前 Token。
  - 响应成功拦截器：`business`/`auth-check` 响应若 Token 或 `sessionEpoch` 已变化，拒绝为 `session-invalidated`，防止旧账号身份/数据污染新账号状态。
  - 401 拦截器：仅当请求的 Token 与 `sessionEpoch` 同时仍属于当前活动会话时执行原 `clearSessionWithGuard`（含归档失败保护、阻断标记与隔离页重定向）；旧账号 401 仅标记 `__sessionStale`；登录/注册/退出/显式旧 Token 撤销的 401 不清理当前会话。
  - `checkAuth()`：当前会话 401 仍清理/归档/fail-closed；旧响应或 `session-invalidated` 返回共享存储中的当前会话状态，不把新账号判为未登录。
  - `logout()`：捕获 `priorToken`，请求返回后若当前 Token 已变为新账号 Token，则返回 `sessionChanged: true` 且不清理 B；旧 Token 清理失败时保留原有显式撤销重试逻辑。
  - 新增 `dataAPI.getAll()` 并替换 `AboutPage.vue` 直接 `fetch('/api/data')`；会话变化/未授权/阻断时中止导出以防数据混合。
  - `syncAPI` 捕获 `session-invalidated` 统一返回结构化原因；`downloadData()` 元数据写入失败返回 `meta-write-failed`。
  - 导出 `apiRequest` 供 `client/src/services/api.js` 复用，历史独立 axios 实例移除，所有 API 统一经过 Token 绑定与 401 归属校验。
- `client/src/utils/storage.js`：新增 `onlineHooks`（`onOnline`/`runOnlineHooks`），复用既有单例 `online` 监听，不新增 window 监听器。
- `client/src/utils/sessionSync.js` + `client/src/router/index.js`：恢复联网时若处于阻断态仍残留旧 Token，调用注入的 `recoverBlockedSession: () => authAPI.logout()` 撤销旧会话；失败/离线保持阻断可重试，不把网络异常当成功。
- `client/src/services/api.js`：改用 `utils/api.js` 的 `apiRequest`（`geoApi` 为公开接口，历史 `interviewApi`/`uploadApi` 无业务调用方但保留并纳入保护）。
- `client/src/pages/AboutPage.vue`：备份导出改走 `dataAPI`。

## 2. 测试与验证

- 新增 `client/tests/auth-401-session-race-r39.test.mjs`（16 项，全部通过）：覆盖任务书 10 类场景 + 6 项审计回归（旧 checkAuth 200 覆盖、旧 logout 竞态、downloadData 元数据失败、网络异常撤销重试、dataAPI 旧响应丢弃、恢复联网自动撤销）。测试使用真实 Axios 拦截器/HTTP 适配器与可控 Node HTTP 服务（真实会话表与撤销状态），非源码字符串断言。
- 本地全量：根目录 22/22；服务端 344（342 通过、2 Linux 专属跳过、0 失败）；客户端 93/93；release-browser 6/6、pwa-offline 1/1、media-cache 6/6；session-csp-r36 11/11、session-isolation-r37 1/1、session-isolation-r38 5/5；构建 precache 78 且 `verify-client-build ok=true`；Staging 11/11；依赖门禁 `ok=true`。
- 依赖与 CSP 持续复核：7 项 `plist` High 维持 accepted（实际 `plist@3.1.1`，上游仍声明 `^3.x`，`6.0.2` 为 ESM 无兼容修复）；`dependency-dispositions.json` 追加第三十九阶段 `reviewLog`；CSP 策略测试 5/5、严格样式 E2E 11/11；Vue 页面仅 9 处合法 CSS 变量 `:style`（`--fv-avatar-bg` 8 + `--fv-sheet-height` 1），无静态内联 style。
- CI 最终结果以提交后对应 Run 与 PR #2 交付评论为准，不在提交前预写。

## 3. 修改文件清单

- `client/src/utils/api.js`
- `client/src/utils/storage.js`
- `client/src/utils/sessionSync.js`
- `client/src/router/index.js`
- `client/src/services/api.js`
- `client/src/pages/AboutPage.vue`
- `client/tests/auth-401-session-race-r39.test.mjs`（新增）
- `docs/security/SESSION_AUTH_RACE_STAGE39.md`（新增）
- `docs/ai-collaboration/SECURITY_AUDIT_STAGE39.md`（新增）
- `docs/security/DEPENDENCY_SECURITY.md`
- `docs/security/dependency-dispositions.json`
- `docs/RELEASE_OPERATIONS_RUNBOOK.md`
- `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md`

## 4. 未解决风险与第四十阶段建议

- localStorage Token 同源 XSS 可读（中，接受）：按 `TOKEN_STORAGE_THREAT_MODEL.md` 第 10 节实施 `AUTH_TRANSPORT=both` 与 CSRF/Origin 测试。
- 离线窗口残留旧 Token 撤销延迟（低）：已有恢复联网自动撤销与手动重试，后续评估 `sendBeacon`/重试队列。
- Android 验收未覆盖 401 竞态/休眠恢复场景（低）：建议在 Android 验收脚本补充。
- `plist` 7 项 High（低，非运行面）：维持 accepted 并跟踪上游适配，不强制 override。
- iOS 无独立工程（中，范围外）：新增前按威胁模型 10.7 验证。
- 历史 `services/api.js` 中 `interviewApi`/`uploadApi` 无业务调用方（低）：已统一保护并保留，启用前补充业务与权限测试。
