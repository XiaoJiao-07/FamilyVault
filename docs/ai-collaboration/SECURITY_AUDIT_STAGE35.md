# FamilyVault 第三十五阶段审计与整改报告（API 数据边界统一、静态测试迁移、认证存储与部署约束复核）

审计基线：`c73482e2b98c33c7e3d8354e3f95c555c06e8ed5`（第三十四阶段通过 HEAD，PR #2 分支 `fix/family-switch-data-leak`；对应 CI Run `51785901005` success）。
执行日期：2026-12-25。
范围：统一 API 请求体大小上限与 Content-Type/压缩边界、静态测试可信度迁移、前端 Token 存储威胁模型与 Cookie 迁移设计、7 项 `plist` 工具链 High 逐项复核、SQLite 单实例部署与健康检查语义复核。

约束遵守：仅修改 PR #2 分支，未修改 `main`，未合并 PR，未部署生产，未操作真实用户数据/备份/卷，未删除任何既有测试，未降低安全标准，未更换 SQLite/sql.js 架构，未替换认证体系，未引入新依赖；理论风险均标注为「设计/威胁模型」而非已证实漏洞。全部测试使用临时目录、临时 SQLite 与假数据。

## 一、API 数据边界统一

| 项 | 原状 | 现状 |
|---|---|---|
| 全局 JSON 解析上限 | `express.json()` 默认 100KB，早于业务校验触发且错误语义不统一 | `express.json({ limit: MAX_JSON_BODY_BYTES, strict: true, inflate: true })`，上限收紧为显式 **4 MiB**（`server/src/config/limits.js`） |
| 表单解析上限 | 未显式声明（沿用默认 100KB） | `express.urlencoded({ extended: true, limit: MAX_URLENCODED_BODY_BYTES })`，**64 KiB** |
| 单条家庭数据值 | `familyData.js` 用 `value.length > 2 * 1024 * 1024`（UTF-16 字符数，非字节） | `Buffer.byteLength(value, 'utf8') > MAX_FAMILY_VALUE_BYTES`（**2 MiB UTF-8 字节**），超限 413 `value-too-large` 且不落库 |
| 键长 | 硬编码 64 | `MAX_FAMILY_KEY_LENGTH = 64` |
| Content-Type | `express.json()` 仅解析 `application/json`，`text/plain` 等被当作未解析请求进入路由，错误语义不明确 | `PUT /api/data/:key` 增加 `requireJsonContentType`（在鉴权/家庭成员校验之后、写入之前），非 `application/json` 统一 415 `unsupported-media-type` |
| 压缩请求 | 未显式约束，仅依赖解析库默认行为 | 仅允许 `gzip`/`deflate`/`identity`；解压后按解析上限（4 MiB）拒绝 413 `payload-too-large`，值超 2 MiB 拒绝 413 `value-too-large`；`br` 与其他编码 415 `unsupported-content-encoding`；声明压缩但内容非法 400/415 |
| 客户端预检 | 无体积检查，超大数据发出后才由服务端拒绝 | `client/src/utils/storage.js` 导出 `MAX_FAMILY_VALUE_BYTES` 与 `familyValueByteLength`；`performPush` 与 `api.js` 的 `uploadData`/`syncAllData` 超限时不发请求，返回 `payload-too-large`（413 语义） |
| 频率限制与异常防护 | 既有登录/注册/AI 接口限流 | 全部保留；错误处理按 `entity.too.large`/`encoding.unsupported`/`charset.unsupported`/`entity.parse.failed` 分类输出，不泄漏内部堆栈 |

契约文档：`docs/API_DATA_LIMITS.md`（含客户端真实数据结构与体积分析、统一上限表、强制层次、压缩规则、与旧行为差异与验证方式）；客户端、服务端常量与文档由测试 `api-body-limits-r35.test.mjs` 做一致性核对。

## 二、静态测试迁移（真实行为优先）

| 测试文件 | 迁移前 | 迁移后 |
|---|---|---|
| `server/tests/persistence-assessment.test.mjs` | 前 3 项读源码字符串判断快照/回滚行为 | 改为真实临时目录 `saveSnapshotToFile`（版本升级、`.bak`、`.tmp-` 不残留）、真实内存 SQLite `writeFamilyDataPersisted` 注入 save 失败断言 503 `persistence-failed`/`restored:true`/版本回滚与重试成功、真实 HTTP `PUT /api/data/<key>` 后用独立 SQLite 读取落盘 `database.sqlite` 验证；后 3 项真实整库导出/损坏截断/`foreign_keys` 默认 OFF 保留 |
| `server/tests/data-guard.test.mjs` | 第 7/8 项读源码字符串判断家庭作用域与 `PRAGMA foreign_keys` | 前 6 项纯函数保留；第 7 项改为真实 HTTP（缺失/错误 `expectedFamilyId` 409 `family-scope-mismatch` 且不写入）；第 8 项改为真实 SQLite（`PRAGMA foreign_keys` 默认 0、开启后孤儿 `family_data` 插入被外键拒绝） |
| `server/tests/ci-actions-docker-deps.test.mjs`、`node-runtime-version.test.mjs` | 源码/配置字符串断言 | 属**配置与文档契约静态检查**，按阶段分类要求保留并追加文件头目的说明（不声称验证运行时行为） |
| `client/tests/session-isolation.test.mjs` 等 | 路由/API 接线静态核查 | 属客户端配置/接线检查，保留并记录；关键会话行为已由 `token-storage-r35.test.mjs` 真实状态机与请求层验证 |
| `tests/boundary.test.mjs`（第三十四阶段已改为真实 HTTP） | — | 同步新契约：值超 2 MiB → 413 `value-too-large`；请求体超 4 MiB → 413 `payload-too-large`；均验证不落库 |

未删除任何测试，未减少断言；服务端测试由 320 项增至 **333 项**（新增 5 + 4 + 4），客户端由 37 项增至 **40 项**（新增 3），根目录维持 22 项。

## 三、前端 Token 存储威胁模型与 Cookie 迁移设计（评估完成，本阶段不替换认证）

文档：`docs/security/TOKEN_STORAGE_THREAT_MODEL.md`。

- 当前实现事实：登录令牌存 `localStorage`（`familyvault_auth_token`），请求拦截器实时读取并同时设置 `X-Auth-Token` 与 `Authorization: Bearer`；会话用户/家庭作用域/归档/隔离阻断均按命名空间存于 `localStorage`；退出经 `clearSessionWithGuard` 清理活动键并归档；未监听 `storage` 事件做跨标签页同步；客户端源码未发现 `v-html`/`innerHTML`，`index.html` 存在内联 polyfill 脚本且无 CSP meta，服务端未下发 CSP。
- 威胁表 T1–T12：区分「XSS 后令牌读取」「标签页/共享设备残留」「退出不彻底」「多标签页状态不一致」「刷新错误恢复旧家庭数据」「CSRF」「传输/缓存」「依赖/供应链」等；均为**理论风险等级**（未发现可利用 XSS 或已证实漏洞），不以推测定性为漏洞。
- 方案对比：A 维持 `localStorage` + 加固（本阶段采用）；B 迁移 `HttpOnly; Secure; SameSite=Lax` Cookie + CSRF 双重防护（推荐长期方向）；C 内存访问令牌 + 刷新令牌（改动最大，暂不推荐）。
- 迁移设计：服务端双模开关 `AUTH_TRANSPORT`、CORS `credentials` 与精确 Origin、`/api/auth/*` 下发/清除 Cookie、CSRF 令牌或 `SameSite` + 自定义头双重校验、分 6 步灰度迁移与回滚；覆盖浏览器、本地开发、Capacitor Android（`capacitor.config.ts` 生产 `https`、`cleartext:false`，需确认 WebView 对第三方/主机 Cookie 与 `SameSite` 行为）与 iOS（仓库暂无 `client/ios`）兼容性差异。
- 本阶段已落地：新增 `client/tests/token-storage-r35.test.mjs`（3 项：退出清理与档案保留、多标签页共享存储下退出后 B 标签立即失效且不发出数据请求/路由重定向、超限预检不发请求），并保留既有认证回归测试；未改动认证架构。
- 残余风险 R35-T1..T5：`localStorage` 同源脚本可读（XSS 前提）、无 CSP、多标签页已渲染 DOM 残余、无 `storage` 事件同步、Cookie 迁移尚需真机验证。

## 四、7 项 `plist` 依赖告警逐项复核

文档：`docs/security/PLIST_DEPENDENCY_ASSESSMENT_STAGE35.md`；处置记录 `docs/security/dependency-dispositions.json`（26 条 = 19 `fixed` + 7 `accepted`，本阶段未改为 `fixed`、未删除）。

- 实际依赖树：`@capacitor/cli@9.2.0` → `plist@3.1.1`；`native-run@2.1.0` → `plist@3.1.1`；`xcode@4.0.0` → `simple-plist@1.3.1` → `plist@3.1.1`；`@capacitor/assets@4.0.0` → `@trapezedev/project@7.1.13` → `plist@3.1.1`。
- 来源与影响：7 项均位于 Capacitor 构建/CLI/开发工具链，**不进入服务端生产依赖闭包**（server 生产闭包 107 包，无 `plist`/`capacitor`），不进入 Web 运行时产物；仅当构建机解析不受信 `.plist` 输入时存在递归耗尽/DoS 理论风险。
- 上游状态（2026-12-25 registry）：`@capacitor/cli@9.2.1`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13`、`native-run@2.1.0`、`simple-plist@1.3.1`、`xcode@4.0.0` 声明范围仍为 `plist ^3.x`；`plist@5.0.1/6.0.2` 为 ESM（`"type":"module"`），与当前 CommonJS 工具链不兼容。无兼容修复版本。
- 结论：维持 7 项 `accepted`；不强制 override 不兼容版本，不破坏现有构建；更新 dispositions 中 `@capacitor/cli` 依赖分类文字（dependencies 中的构建 CLI 工具）与 `reviewLog`（2026-12-25 复核）；`npm audit --json` 与 `--omit=dev` 当前 `total=0`，门禁 `ok=true, errors=0, warnings=0`，但不将审计输出为空解读为已修复。

## 五、SQLite 单实例部署边界与健康检查复核

- 部署边界：`docker-compose.yml` 为单服务 `familyvault`（无 `deploy`/`replicas`/扩展配置）、单容器、非 root `10001:10001`、`no-new-privileges`、`cap_drop: ALL`、单数据卷 `familyvault-data:/app/data`；`Dockerfile` 运行阶段 `node:24-alpine`、`USER familyvault`、`VOLUME /app/data`、单一 `CMD node server/src/app.js`（无 pm2/cluster/supervisord）；`docs/RELEASE_OPERATIONS_RUNBOOK.md` 第 14/26.3/27 节明确**仅单实例（单进程/单容器）**、禁止 `--scale`/`replicas > 1`、禁止多主机共享同一数据卷（SQLite 本地文件锁无法跨主机/多写者保证一致性）、未实现可靠的启动时重复写入检测。
- 健康检查语义：`/api/health` 由固定 200 改为读取 `getPersistenceState()`：
  - 正常：200 `{ status: 'ok', timestamp, version, persistence: { healthy: true, degraded: false, failureCount, lastSuccessAt, lastFailureAt } }`；
  - 持久化失败/只读降级：503 `{ status: 'degraded', ..., persistence: { healthy: false, degraded: true, ... } }`；
  - 统一 `Cache-Control: no-store`，不返回错误详情、路径或堆栈；Dockerfile 与 compose 的 healthcheck 均探测 `/api/health`，健康检查现在能够识别持久化失败与降级而非仅进程存活。
- 写入失败行为：`runPersistedMutation` 在降级状态拒绝变更；落盘失败返回 503 `persistence-failed`（`restored` 表示回滚结果），不返回虚假成功；成功写入恢复 `healthy`。
- 只读降级反馈：健康检查 503 + `persistence.degraded`/`healthy` 字段供编排器与运维识别；未引入 Redis、未更换数据库、未实现多实例架构。

## 六、新增与调整测试（本地执行结果）

| 测试 | 项数 | 本地结果 |
|---|---|---|
| `server/tests/api-body-limits-r35.test.mjs` | 5 | 5/5 通过（正常/恰好 2 MiB 成功、超 1 字节与多字节 413 不落库；>4 MiB 413 不落库；错误 Content-Type/charset 415、畸形 JSON 400；gzip 合法 200、gzip 炸弹 413、deflate 值超限 413、`br`/未知编码 415、伪压缩声明 400/415；服务端/客户端/文档契约一致） |
| `server/tests/persistence-health-r35.test.mjs` | 4 | 4/4 通过（健康 200 字段/no-store/不泄漏；注入失败 → 503 degraded → 写入恢复 200 且 failureCount 保留；回滚失败 → degraded 503 与写入 503 不落库；重置后恢复） |
| `server/tests/deployment-single-instance-r35.test.mjs` | 4 | 4/4 通过（compose 单服务/无多副本/非 root/能力丢弃/单卷/健康检查；Dockerfile 单进程与 healthcheck；RUNBOOK 单实例约束；`app.js` 健康状态接线） |
| `server/tests/persistence-assessment.test.mjs` | 6 | 6/6 通过（迁移后） |
| `server/tests/data-guard.test.mjs` | 8 | 8/8 通过（迁移后） |
| `client/tests/token-storage-r35.test.mjs` | 3 | 3/3 通过 |

本地（Windows 11，Node v22.23.4，非 CI）：根目录 `npm test` **22/22**；服务端 `node --test server/tests/*.test.mjs` **333 项，331 通过、2 项 Linux 专属跳过、0 失败**；客户端 **40/40**；依赖门禁 `ok=true, errors=0, warnings=0`。Linux、Node 24/26、Windows、Docker、Android 的最终结果以本轮提交对应 GitHub Actions Run 与 PR #2 交付评论为准，本文件不预写尚未运行的 CI 结论。

## 七、剩余问题与下一阶段建议

| 项 | 等级 | 说明 |
|---|---|---|
| 剩余源码字符串断言（`cors-policy`、`security-config` 等配置/契约类） | P4 | 属配置与文档契约静态检查，保留并已分类；建议后续将其中涉及安全行为的断言迁移为真实 HTTP/DOM 测试 |
| 多标签页已渲染 DOM 残余 | P3（理论） | 共享存储清除后另一标签页数据层立即失效，但已渲染页面需刷新/路由守卫；建议增加 `storage` 事件同步或统一守卫 |
| CSP 缺失 | P3 | 可降低 XSS 后令牌读取影响，建议在下一阶段评估兼容性后下发 |
| Cookie 迁移的真机验证 | P2（设计前置） | Android WebView/iOS 尚无实机结果，仓库无 `client/ios`；迁移前必须完成兼容性验证与双模回滚演练 |
| `plist` 7 项 accepted | P2 | 上游未适配 `plist` 5.x，维持接受并持续跟踪 |
| 单实例/共享卷运维约束 | P2 | 依赖部署方遵守 RUNBOOK，代码未实现跨实例写锁/重复写入检测，不可擅自多实例扩展 |
| 健康检查依赖本地持久化内存态 | P3 | 状态反映进程内最近写入/降级；多实例下各实例状态独立，进一步强化需与单实例约束一并设计 |
