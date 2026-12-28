# FamilyVault 第四十四阶段：全量代码审计与正式发布阻断项收敛（R44）

- 审计基准：PR #2 `fix/family-switch-data-leak` 代码基线 `ceb61bb089f5c1b6b9d55fc24c7957c1780bd590`；本报告文档提交为 `80a212bea6af550e0409664c3e8e68757641a6b6`（在 `ceb61bb` 之上仅新增本报告，代码/测试/配置/依赖与 `292c0cc`、`ceb61bb` 完全一致，仅 `docs/security/` 下文档差异）
- 对比基线：`main` @ `bee2855532c630ecfc8e071cfac48dffe76e1e4c`（`git diff` 统计：229 个变更文件，modified 55 / added 173 / removed 1，+70411 / -3331）
- PR #2 状态：open，未合并（`merged=false`，`mergeable_state=unstable`）
- 审计执行：WorkBuddy（2026-12-28，第四十四阶段任务书）
- 证据目录：`../r44-evidence/`（PR 文件清单 3 页 + 合并清单、diff 统计、本地测试日志、`npm audit` 原始 JSON、依赖门禁输出、CI Run 日志与 job 清单）
- 严格限制确认：未修改 `main`；未合并 PR #2；未部署生产；未操作真实用户数据与真实备份；未启用 Cookie-only；未更换 SQLite；未引入 Redis；未删除任何既有测试；未降低任何安全门禁；本轮未对仓库代码做行为性修改（仅新增本报告文档）。

---

## 0. 结论摘要

| 维度 | 结论 |
| --- | --- |
| 变更文件审计覆盖 | 229 / 229 个文件逐一登记（10 个分类，见第 1 节）；其中 A 档逐行/核心路径详读 52 个、B 档结构+关键路径/差异抽查 31 个、C 档仅自动化执行或元数据核对（未逐行阅读）146 个、D 档未验证 0 个。**C 档不视为"逐行审计通过"**。 |
| 核心数据安全（任务二） | 未发现未修复的 P0/P1 缺陷。跨家庭读写、切换在途请求、退出/账号切换、归档恢复权限、owner 继任、版本冲突、写盘失败一致性、媒体家庭归属、备份恢复完整性均有服务端强制校验与对应自动化测试证据（第 7 节）。 |
| 依赖安全（任务三） | 根 `npm audit` 0 漏洞；依赖门禁 `ok=true`（errors=0/warnings=0）；处置台账 26 条记录：19 fixed / 7 accepted / 0 mitigated；7 项 `plist` High 告警经上游版本复核**无兼容修复版本，维持 accepted，不改为 fixed**（第 5 节）。 |
| 运行环境（任务四） | Docker 始终非 root；权限门禁 fail-closed；健康检查可反映持久化失败（503）；`.bak` 恢复与恢复标记严格持久化、失败拒绝启动；密钥/凭证无危险默认值。**残余风险：单实例约束无技术层写锁，仅文档+日志+编排约束（P2-1）**（附录 A）。 |
| 跨平台发布门禁（任务五） | 9 项中：0 项具备"真机/实网"完整证据；iOS WKWebView 仅模拟器通过；Android API 26/34/36 仅模拟器通过；macOS 浏览器仅 Playwright WebKit/Chromium（不等同原生 Safari）；本地打包资源模式未实测；Cookie 长期持久化、客户端版本覆盖率、生产灰度监控、Cookie 回滚演练均未验证（第 6 节）。 |
| CI 回归（任务七） | 本地：根 22/22、服务端 379 pass + 2 skipped（Linux 专属条件跳过）、客户端 104/104、依赖门禁通过。CI（同一代码树 `292c0cc`→`ceb61bb`→`80a212b`，仅 `docs/security` 文档差异）：Run `52259641546`（`292c0cc`）attempt 4 success；Run `52267269018`（`ceb61bb`）attempt 1 **failure**（`android-emulator-acceptance (API 26)` `record-upload` 前台失焦 flake）+ 3 个 macOS/iOS job cancelled（0 步）；Run `52271733135`（`80a212b`）attempt 1–3 中 iOS 模拟器 job 连续 3 次因 macOS runner 未分配、排队满 15 分钟被 cancelled（0 步；attempt 1 另有 2 个 macOS 浏览器 job 同因取消），attempt 4 iOS job 获分配并在 11:13:05–11:21:42 37/37 通过，**Run 最终 success（18 success + 1 skipped）**。所有首次失败与取消记录均保留（附录 B），未以重跑掩盖。 |
| 是否具备进入最终验收条件 | **具备进入"最终验收"阶段的条件**：代码与安全维度无未修复 P0/P1，同一代码树 CI Run `52271733135` attempt 4 最终 **success**（18 success + 1 skipped，首次失败/取消记录完整保留）。**不具备直接合并/正式发布/开启生产 Cookie 模式的条件**：跨平台 G1–G9 无真机/生产实证、单实例约束需运维确认、生产灰度与回滚演练未执行（第 8 节）。 |

---

## 1. 229 个文件的审计覆盖率与逐文件清单

### 1.1 检查程度分级（每个文件按此登记，"实际检查结果"列直接标注档位）

| 档位 | 含义 | 能否表述为"通过" |
| --- | --- | --- |
| **A** | 本轮逐行阅读其核心逻辑与关键分支（HTTP 路由/服务/配置/原生入口/编排脚本） | 可表述为"该文件核心逻辑审查通过（A 档）"；仍不等于渗透测试或全路径形式化证明 |
| **B** | 结构审查 + 关键路径/导出/差异抽查（读头部、导出签名、关键函数或 `git diff` 全部改动行） | 仅表述为"抽查通过（B 档），未逐行" |
| **C** | 仅通过自动化执行（测试运行/门禁脚本输出）或元数据/差异规模核对，**未逐行阅读源码或正文** | **不得表述为通过**；只能表述为"由自动化覆盖/仅登记（C 档）" |
| **D** | 未检查（本轮 0 个） | 不得表述为通过 |

> 说明：任务书要求"不能把没有仔细检查的文件标记为通过"。本报告对 C 档文件一律不写"通过"，并在"未验证内容"列写明缺口。

### 1.2 分类统计（合计 229）

| # | 分类 | 文件数 | A | B | C | D |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 服务端认证、JWT、Session、权限 | 10 | 10 | 0 | 0 | 0 |
| 2 | 家庭成员、家庭切换、家庭归档与恢复 | 3 | 3 | 0 | 0 | 0 |
| 3 | 数据同步、版本冲突、并发写入 | 5 | 5 | 0 | 0 | 0 |
| 4 | SQLite 持久化、备份、恢复 | 3 | 3 | 0 | 0 | 0 |
| 5 | 图片上传、媒体存储、签名访问 | 7 | 5 | 2 | 0 | 0 |
| 6 | 客户端 Token、Cookie、CSRF、多标签页 | 6 | 1 | 5 | 0 | 0 |
| 7 | 前端页面与路由权限 | 19 | 4 | 14 | 1 | 0 |
| 8 | Android / iOS 原生工程 | 38 | 11 | 4 | 23 | 0 |
| 9 | Docker、部署脚本、CI 工作流 | 20 | 7 | 3 | 10 | 0 |
| 10 | 测试、文档、依赖配置 | 118 | 3 | 3 | 112 | 0 |
| | **合计** | **229** | **52** | **31** | **146** | **0** |

> 覆盖口径说明：
> - "已登记"= 229/229（路径、修改目的、主要风险、检查结果、对应测试、未验证内容六列齐备）。
> - "逐行/核心逻辑详读"= 52/229（22.7%）。
> - "结构/差异抽查"= 31/229（13.5%）。
> - "仅自动化覆盖或元数据核对、未逐行"= 146/229（63.8%），主要集中在 54 个服务端测试文件、10 个客户端测试、14 个 e2e 文件、4 个根目录测试、28 个文档、7 个依赖/仓库配置文件、23 个原生资源/工程元数据文件、10 个验收/迁移脚本。

### 1.3 分类一：服务端认证、JWT、Session、权限（10 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 143 | `server/src/app.js` | 装配鉴权/CSP/JSON 限额/健康检查/Staging 身份端点/静态与 SPA 回退/错误处理；启动顺序 data gate → assertSecurityConfig → initDatabase → listen | 中间件顺序错误导致认证绕过；健康检查不反映持久化失败；Staging 端点信息泄露 | 详读通过（A）：`/api/health` 仅 `persistence.healthy && !degraded` 返回 200 否则 503 且 `no-store`；`/api/staging/identity` 仅回环 + 三环境变量齐备 + HMAC；SPA 回退排除 `/api`、`/uploads` | `persistence-health-r35`、`staging-process-safety`、`security-config`、`cors-policy`、CI `build-and-smoke` | 未做独立渗透测试与路径模糊测试；静态资源目录穿越仅代码检查 |
| 144 | `server/src/config/authTransport.js` | bearer/cookie/both 三模式解析、生产门禁（非 bearer 需 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`，`AUTH_COOKIE_SECURE=false` 拒绝）、`__Host-` 前缀、HttpOnly/Secure/SameSite=Lax/Max-Age 604800、CSRF 头名与允许来源 | 生产误启 Cookie 或关闭 Secure；Cookie 属性弱化；CSRF 双提交失效 | 详读通过（A）：`__Host-` 仅在 secure 时启用，无 Domain；生产门禁 fail-fast 抛错 | `auth-cookie-security-r40`、`auth-source-modes-r43`、`client/tests/auth-transport-r40`、CI `cookie-e2e-and-migration` | 未在原生浏览器/真机网络层验证 Cookie 持久化（见第 6 节门禁） |
| 145 | `server/src/config/csp.js` | 严格 CSP：无 `unsafe-inline`/`unsafe-eval`，内联脚本与档案样式用精确 SHA-256 白名单，磁盘 hash 与白名单不一致时 fail-closed | 白名单漂移导致 CSP 失效或 XSS 面扩大；新增内联脚本被自动放行 | 详读通过（A）：hash 正则仅匹配无 `src` 的 `<script>`；`resolveInlineScriptHashes`/`resolveInlineStyleHashes` 不匹配即抛错；`object-src 'none'`、`frame-ancestors 'none'`、`base-uri 'self'`、`form-action 'self'` | `csp-policy-r36`、`e2e/session-csp-r36`、CI `cookie-e2e-and-migration` | 未在原生 Safari 实测 CSP 违规上报；CSP 中生产域名 `familyvault.app.workbuddy.host` 为硬编码（见 P3-5） |
| 146 | `server/src/config/env.js` | 生产 JWT/MEDIA 密钥缺失、过短（<16）、弱口令/占位值拒绝；开发环境临时随机值与派生密钥；`assertSecurityConfig` 校验 MEDIA≠JWT 与 authTransport | 弱/占位密钥进入生产；开发默认密钥泄漏 | 详读通过（A）：`KNOWN_WEAK_SECRETS` + 占位正则 + 长度阈值；生产缺失直接 throw | `security-config`、`seed-credential-security`、`auth-jwt-hardening-r33` | 未审计真实部署 `.env` 实际值（属运维侧） |
| 147 | `server/src/config/httpPolicy.js` | 受信来源/CORS/`TRUST_PROXY`/代理 Host/`ALLOWED_HOSTS`/媒体公网基址解析；拒绝 `*`、null、逗号、通配、非法跳数 | Origin 放宽导致跨源读/CSRF；`TRUST_PROXY=true` 使 IP 可伪造绕过限流；Host 头注入媒体链接 | 详读通过（A）：`parseTrustedOrigin` 拒绝通配/路径/凭据；`resolveTrustProxy` 拒 `true`/`*`（1–10 跳或 IP/CIDR/预设）；生产未配 `ALLOWED_HOSTS` 时动态媒体来源拒绝 | `cors-policy`、`public-media-origin`、`auth-cookie-security-r40` | 多跳反代真实拓扑仅单测，未在真实网关注入验证 |
| 148 | `server/src/config/limits.js` | 统一请求体 4 MiB / 家庭值 2 MiB / urlencoded 64 KiB / key 长度 64 / 允许压缩编码 gzip,deflate,identity | 限额不一致导致合法请求被截断或超限绕过 | 详读通过（A） | `api-body-limits-r35`、`family-data`、`tests/boundary` | 无 |
| 149 | `server/src/config/paths.js` | `DATABASE_PATH`/`UPLOAD_DIR`/`MEDIA_BACKUP_DIR` 解析（相对路径按 `server/` 解析，默认 `data/`） | 相对路径漂移写入仓库目录或权限异常目录 | 详读通过（A） | `docker-path-safety-r32`、`persistence-*` | 无 |
| 150 | `server/src/middleware/auth.js` | Bearer/Cookie 提取、多 Cookie 值冲突 fail-closed（`ambiguous-cookie-credential`）、Origin 校验、CSRF 双提交常量时间比较、Cookie 写请求强制 CSRF/Origin | 认证绕过、CSRF 绕过、Cookie 歧义注入 | 详读通过（A）：`verifyCsrfToken` 要求头与 Cookie 常量时间相等且长度≥32；unsafe 方法强制 Origin+CSRF；传输配置依赖注入优先级 `deps > app.locals > process.env` | `auth-cookie-security-r40`、`auth-session-media-access`、`auth-source-modes-r43` | 无（HTTP 集成测试已覆盖） |
| 153 | `server/src/routes/auth.js` | 注册/登录/退出/`/me`/CSRF 轮换/邀请码；三传输模式守卫（cookie 模式拒 Bearer、both 双凭据须同用户同 sid）；登录失败限流（账号 5 次/10 分钟 + IP 50 次，饱和拒收新键）；会话持久化与撤销；Cookie 下发/清除；`Cache-Control: no-store` | 会话固定/双凭据冲突越权；退出未撤销；限流绕过/枚举；CSRF 轮换触碰会话 | 详读通过（A，1105 行）：`verifyAuthToken` 固定 `HS256`、校验 issuer/audience/sub 正则/sid 格式/exp/iat；logout 在 both 双凭据不一致时 401 不撤销；`X-Session-Tag` 不匹配返回 `sessionChanged:true, revoked:false`；CSRF 轮换仅在 `authVia==='cookie'` 时重签 CSRF Cookie | `login-rate-limit`、`auth-persistence`、`auth-security-regression-r34`、`auth-jwt-hardening-r33`、`auth-cookie-security-r40`、`auth-source-modes-r43`、`sync-api-contract-r38` | 未做外部爆破/压力测试；限流为进程内存实现（单实例前提） |
| 160 | `server/src/services/authSessions.js` | sid（64 位小写 hex，库内存 `sha256(sid)`）、`deriveSessionTag` 域分离摘要、创建/查询（invalid/revoked/expired）/撤销/全量撤销/过期清理；TTL 7 天 | sid 可预测或明文落库；会话无法撤销；过期失效 | 详读通过（A） | `auth-session-media-access`、`recovery-session-revocation`、`auth-persistence` | 无 |

### 1.4 分类二：家庭成员、家庭切换、归档与恢复（3 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 67 | `client/src/utils/familySwitch.js` | `joinFamilySafely` 切换编排：`beginSwitch()` 屏障 → `flushPending` → `prepareArchive` → 服务端 join → `switchFamily(expectedFamilyId, barrierHeld)` → finally `endSwitch`；任一步失败即停并返回 `{ok,stage,reason,detail}` | 切换期间在途写请求落入错误家庭/旧家庭数据串写；失败后双重归属或状态撕裂 | 详读通过（A）：屏障贯穿全流程；失败不执行后续阶段；`finally` 必释放屏障 | `client/tests/family-scope`、`session-isolation`、`session-isolation-failclosed-r37/r38`、`sync-api-integrity-r38`；e2e `session-isolation-r37/r38` | 真机弱网长延迟切换未单独实测（由 Playwright 延迟注入覆盖） |
| 156 | `server/src/routes/family.js` | 家庭信息/改名（仅 owner）、加入（`confirmArchive`）、归档列表、归档恢复、邀请码轮换（仅 owner）；全局 `authRequired` | 非 owner 越权改名/轮换邀请码；跨家庭读取归档；未确认即覆盖成员身份 | 详读通过（A）：改名与轮换均校验 `req.membership.role==='owner'`；归档查询带 `user_id`；恢复要求 `confirmArchive` | `family-join`、`family-data`、`upload-chain-audit` | 无 |
| 162 | `server/src/services/familyJoin.js` | 加入/恢复归档事务：离开前媒体备份（失败即取消）→ 快照归档（family/members/familyData/mediaFiles/mediaManifest/mediaBackup）→ 删除本人 membership → owner 继任 → 插入新 membership → `ensureFamilyOwner` 兜底；恢复前校验并恢复目标家庭媒体（SHA-256，不覆盖）；写盘经 `runPersistedMutation` | 归档恢复造成数据丢失或越权；owner 离开后家庭失管；恢复后出现权限提升；写盘失败内存/磁盘不一致 | 详读通过（A，476 行）：`ensureFamilyOwner` 仅在无 owner 时按 `(joined_at,id)` 提升或指定兜底；`alreadyRestored` 不触发写盘；恢复角色固定取归档快照并支持"原 owner 恢复后重新获得 owner"（同家庭多 owner 为既有测试明确断言，见 P3-1） | `family-join`（含 P1-1 owner 继任/恢复/多 owner 断言）、`media-switch-compat`、`media-archive`、`persistence-failure` | 跨进程并发未验证（单实例前提）；媒体恢复在 DB 事务外的幂等语义见 P3-2 |

### 1.5 分类三：数据同步、版本冲突、并发写入（5 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 154 | `server/src/routes/capsule.js` | 旧接口整体下线，统一 `410 Gone`，不触 DB | 残留接口泄露未解锁数据 | 详读通过（A）：路由只返回 410，不导入数据库、不执行 SQL | `security-config`、`tests/boundary`、`tests/smoke` | 无 |
| 155 | `server/src/routes/data.js` | 家庭数据读写：`requireAuth` + `requireFamily`（家庭仅取 membership）、PUT 强制 `application/json`（415）、写走 `writeFamilyDataPersisted` | 采信请求体 familyId 导致跨家庭写；内容类型绕过大小校验；版本冲突被吞 | 详读通过（A）：`req.familyId` 只来自 `family_memberships`；`expectedFamilyId` 仅作一致性校验（不一致 409）；GET 列表 JSON.parse 失败降级 null、单条失败 500 兜底 | `family-data`、`data-guard`、`api-body-limits-r35`、`sync-api-contract-r38`、`tests/boundary` | 单条 GET 在库内值损坏时返回 500（无法预期，因为写入必为合法 JSON），未单独故障注入 |
| 157 | `server/src/routes/graph.js` | 旧接口整体下线，统一 `410 Gone`，不触 DB | 残留接口泄露数据 | 详读通过（A） | `security-config`、`tests/boundary`、`tests/smoke` | 无 |
| 161 | `server/src/services/familyData.js` | `writeFamilyData`：`isFamilyScopeMismatch`→409 `family-scope-mismatch`；`isStaleWrite`→409 `version-mismatch`/`missing-base-version`；值大小按 UTF-8 字节；版本号 `Date.now().toString(36)+random`；`writeFamilyDataPersisted` 经 `runPersistedMutation`（失败 503 并回滚内存） | 丢失更新/旧写覆盖新写；超限写入；写盘失败返回虚假成功 | 详读通过（A）：版本校验基于 `baseVersion===current.version`；大小以 `Buffer.byteLength(JSON.stringify(value))` 计 | `family-data`、`data-guard`、`persistence-failure`、`release-persistence-failure` | 无 |
| 168 | `server/src/utils/dataGuard.js` | `isStaleWrite`、`isFamilyScopeMismatch` 纯函数 | 比较逻辑缺陷导致误放行旧写/跨家庭写 | 详读通过（A） | `data-guard`、`family-data` | 无 |

### 1.6 分类四：SQLite 持久化、备份、恢复（3 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 151 | `server/src/models/database.js` | `openDatabaseForPath`（主库损坏时 `.bak` 校验、恢复标记 `.recovery-pending`、隔离 `.corrupt-*`、恢复后 fail-closed）、`saveSnapshotToFile`（临时写入+fsync、`.bak` 轮换、严格目录 fsync）、`runPersistedMutation`（degraded 拒写、快照/回滚/503）、`revokeSessionsAfterBackupRecovery`（监听前撤销全部会话并落盘）、`initDatabase`（schema→恢复检查→种子→历史媒体哈希回填→保存）、首启凭证解析、`createFamilyForUser`、`autoSave` | 写盘失败后内存与磁盘不一致；损坏库被静默覆盖；恢复后旧会话仍有效；目录项未持久化；首启凭证被写入日志 | 详读通过（A，核心段 389–1264 逐行）：主库 schema 版本过高拒绝启动；`.bak` 无法校验时 fail-closed 拒绝启动；恢复标记写失败中止不替换主库；会话撤销落盘用 `requireDirectorySync=true`，失败拒绝启动；标记清理 `unlink`+父目录 fsync 失败不回滚撤销且下次重试 | `persistence-failure`、`release-persistence-failure`、`persistence-health-r35`、`database-backup-recovery`、`recovery-marker-durability`、`recovery-marker-cleanup-durability`、`recovery-marker-edge-cases`、`recovery-session-revocation`、`release-restart-recovery`、`seed-credential-security`、`schema-migration-compat` | 未在真实断电/内核崩溃下验证（仅故障注入与 Windows NTFS/目录 fsync 测试）；`saveSnapshotToFile` 默认目录 fsync 为 best-effort（已知并文档化，恢复路径强制严格） |
| 152 | `server/src/models/schema.js` | 共享表结构（`auth_sessions`、`family_join_archives`、`media_files` 含 `sha256`/`family_id NOT NULL`、`family_data UNIQUE(family_id,data_key)`+`version`、`family_memberships user_id UNIQUE`、`families invite_code UNIQUE`）；`applySchema` 在 `BEGIN IMMEDIATE` 内建表/迁移/`user_version`，降级拒绝启动，失败 ROLLBACK | 迁移半途导致结构损坏；降级后数据不可读；唯一约束缺失导致跨家庭/重复归属 | 详读通过（A） | `schema-migration-compat`、`family-data`、`family-join`、`upgrade-acceptance` 脚本 | 无 |
| 169 | `server/src/utils/durableDirectorySync.js` | 严格目录 fsync（POSIX `O_RDONLY` 加 `O_DIRECTORY`，Windows `O_RDWR`+`FlushFileBuffers`）、逐级 lstat 拒绝符号链接/junction/非目录、新建目录链逐级 fsync；不支持目录 fsync 时标记并 fail-closed | 目录项未持久化导致崩溃后文件丢失；符号链接将备份/恢复引向外部目录 | 详读通过（A） | `media-durability`、`media-handle-cleanup-safety`、`recovery-marker-*`、Windows NTFS 专项 CI | 部分文件系统（如网络卷）不支持目录 fsync 的行为仅按错误码分类推断，未逐一实测 |

### 1.7 分类五：图片上传、媒体存储、签名访问（7 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 158 | `server/src/routes/upload.js` | 上传/登记/列表清单/备份/恢复/签名/取文件/删除；扩展名+MIME+魔数三者一致；随机文件名；`withFamily`；签名 URL 绑定 `familyId/userId/sessionId`；取文件前 `authorizeMediaAccess`+`inspectMediaFile`（哈希/大小不一致 409）+ `private,no-store`+`nosniff`+`X-Media-SHA256` | 跨家庭媒体读取/删除；伪造 MIME；路径穿越；缓存残留导致撤销后仍可读 | 详读通过（A，684 行）：类型表三者一致校验；`GET /sign` 仅本家庭文件名且 ≤50；`GET /:filename` 先验签→会话有效→媒体行属于该家庭→membership；删除先删行落盘成功再 unlink | `upload-chain-audit`、`media-cache-headers`、`auth-session-media-access`、`media-signature`、`media-integrity`、`media-backup`、`media-archive`、e2e `media-cache-revocation-e2e`、`media-multipart-cookie-r41` | 未做真实大文件/慢速上传压测；ASR 外部服务调用未纳入本轮安全复核 |
| 159 | `server/src/scripts/backfill-media-hashes.js` | 显式维护脚本：打开库→`applySchema`→`backfillHistoricalMediaHashes`，退出码 0/2/3/1 | 误在生产库运行造成意外写入；失败未暴露 | 结构抽查（B）：仅读写哈希字段、不删改媒体文件；退出码区分"无法回填"与"落盘失败" | `media-hash-migration`、CI `build-and-smoke` 冒烟 | 脚本正文之外的 `mediaHashMigration` 细节未逐行（见 #165） |
| 163 | `server/src/services/mediaAccess.js` | `signMediaPath`（HMAC-SHA256 绑定 filename/familyId/userId/sessionId/expires）、`verifyMediaSignature`（timingSafeEqual）、`authorizeMediaAccess`（验签→会话有效→媒体行属于该家庭→membership） | 签名可伪造/重放；撤销会话后旧链接仍有效；跨家庭读取 | 详读通过（A） | `media-signature`、`auth-session-media-access`、`upload-chain-audit`、`media-cache-headers` | 无 |
| 164 | `server/src/services/mediaFiles.js` | 家庭媒体行查询、登记（文件名/sha256/familyId/userId 校验、filename 唯一 409、经 `runPersistedMutation`）、删除（仅本家庭行，落盘成功才返回 ok） | 跨家庭登记/删除；写盘失败仍返回成功 | 详读通过（A） | `media-files` 相关：`upload-chain-audit`、`persistence-failure`、`release-media-e2e` | 无 |
| 165 | `server/src/services/mediaHashMigration.js` | 历史媒体 SHA-256 回填：只读计算、冲突/缺失显式报告、事务与落盘驱动 | 回填过程破坏既有媒体记录；部分失败被吞 | 结构抽查（B）：核对导出与失败码（409/503/backfill-transaction-failed/save-driver-required） | `media-hash-migration`、`media-hash-migration-hardening`、`media-switch-compat` | 565 行内部状态机未逐行阅读（B 档） |
| 166 | `server/src/services/mediaIntegrity.js` | 媒体完整性核心：安全文件名/路径、SHA-256、`inspectMediaFile`、家庭媒体清单/归档清单、`safeBackupPath`、`backupMediaFileSync`（校验源/目标不覆盖/幂等）、`restoreMediaFileSync`（目标已存在不覆盖、备份 SHA-256 校验）、`placeVerifiedCopySync`（临时文件+fsync+校验+原子落位）、`backupFamilyMediaSync`/`restoreFamilyMediaSync`、严格目录链校验 | 备份/恢复覆盖不同内容文件；符号链接目录越界；备份损坏未发现；崩溃后文件未持久化 | 详读通过（A，重点 840–1372 逐行 + 1–840 函数清单与头部）：目标已存在一致则幂等、不一致 409 `restore-target-conflict`/`backup-conflict`；所有路径先 `assertDirectoryPathRealSync`；幂等分支也要求目录 fsync 成功 | `media-integrity`、`media-backup`、`media-archive`、`media-durability`、`media-handle-cleanup-safety`、`media-switch-compat`、Windows NTFS 专项 | 1–840 行辅助函数（如 `placeVerifiedCopySync` 的中段错误清理分支）未逐行，仅函数清单与关键导出核对（A 档为"核心逻辑详读"，非全文件逐行） |
| 167 | `server/src/services/mediaSignature.js` | 魔数识别（JPEG/PNG/GIF/WebP/WAV/WebM/Ogg/AMR/ISO-BMFF/AAC/MP3），与扩展名/MIME 三方一致才可登记 | 伪造扩展名/MIME 上传可执行内容或非预期类型 | 详读通过（A）：按字节头识别，读失败返回 null（fail-closed） | `media-signature`、`upload-chain-audit` | 未做模糊测试（畸形容器边界） |

### 1.8 分类六：客户端 Token、Cookie、CSRF、多标签页（6 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 64 | `client/src/services/api.js` | 改为复用 `utils/api.js` 的 `apiRequest`；`interviewApi`/`uploadApi` 无业务调用；`geoApi` 公开 | 双套请求实现导致凭据处理不一致 | 结构抽查（B）：核对导出与 diff（删除 77 行旧实现） | `sync-api-integrity-r38`、`client/tests/*` | 未逐行阅读全部保留导出 |
| 65 | `client/src/utils/api.js` | 统一请求层：凭据分类（credentials/auth-check/business/explicit-token/logout）、`requestSessionMatchesCurrent`、cookie-only 不发 `Authorization`/`X-Auth-Token` 且 `withCredentials=true`、`getCsrfHeaders`、`syncGuard`、会话清理与撤销、`syncAPI`/`dataAPI`/`familyAPI`/`mediaAPI` | 会话切换后旧 token 请求发出；Cookie 请求缺 CSRF；清理不彻底导致串会话 | 结构抽查（B）：核对导出清单与关键函数（`saveSession`、`clearSessionWithGuard`、`revokeTokenBestEffort`、`requestSessionMatchesCurrent`、`syncGuard`） | `auth-401-session-race-r39`、`auth-transport-r40`、`sync-api-integrity-r38`、`family-scope`、e2e `cookie-transport-r41`、`auth-recovery-cookie-r43` | 820 行中每个 API 封装分支未逐行（B 档） |
| 66 | `client/src/utils/authTransport.js` | 本地键 `familyvault_auth_transport`/`familyvault_csrf_token`/`familyvault_csrf_cookie_name`、`cookie-session:` 标记；默认 bearer；CSRF 头仅非 bearer 且 unsafe 方法；cookie/both 用 `credentials:'include'` | CSRF 未发送或误发导致 403/绕过；模式默认值不安全 | 详读通过（A）：CSRF 优先读 Cookie（多标签页一致），回退 localStorage；bearer 不带 CSRF | `auth-transport-r40`、`cookie-transport-r41`、`csrf-rotation-multitab-r41` | 无 |
| 68 | `client/src/utils/sessionGuard.js` | 会话清理守卫、用户持久化安全、路由访问评估（`evaluateRouteAccess`）、隔离路径常量 | 清理不彻底导致旧用户数据残留；路由守卫误放行 | 结构抽查（B）：核对导出与关键函数签名；与 router/App 集成点核对 | `logout-failure-r36`、`session-isolation-failclosed-r37/r38`、`session-isolation`、e2e `session-isolation-r37/r38`、`session-csp-r36` | 438 行内部边界分支未逐行（B 档） |
| 69 | `client/src/utils/sessionSync.js` | 多标签页/多窗口会话同步：`installSessionSync`（storage 事件、verifySession、recoverBlockedSession） | 另一标签页退出/切换后当前页仍用旧会话；同步风暴或循环 | 结构抽查（B）：核对导出与 router 集成 | `session-sync-r36`、e2e `session-csp-r36`、`session-isolation-r37/r38` | 245 行内部状态机未逐行（B 档） |
| 70 | `client/src/utils/storage.js` | 家庭作用域存储、切换屏障（`beginSwitch`/`endSwitch`/`releaseDeferredWrites`）、归档（`archiveScope`/`prepareArchive`/`clearScopeAfterArchive`）、隔离阻断（`markIsolationBlock`/`clearIsolationBlock`/`exportPendingScope`/`retryIsolationRecovery`）、上传守卫（`uploadGuard` 校验 epoch/token/family）、在途请求取消、sessionEpoch、`onSessionCleared` | 切换/退出期间在途写入落入错误家庭；隔离失败后渲染旧家庭数据；归档丢失待同步数据 | 结构抽查（B，重点核对隔离与屏障/守卫函数，grep 定位 1484 行中 40+ 关键路径）：`uploadGuard` 检查隔离/epoch/token；`push` 前守卫；`isolationBlock` 写入即触发会话失效事件 | `family-scope`、`session-isolation`、`session-isolation-failclosed-r37/r38`、`token-storage-r35`、`auth-401-session-race-r39` | 1484 行中具体队列/定时器/配额异常分支未逐行（B 档）；未做真实浏览器配额故障注入之外的真机验证 |

### 1.9 分类七：前端页面与路由权限（19 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 23 | `client/components.d.ts` | 由 unplugin-vue-components 重新生成（仅头注释变化） | 无运行时影响 | 仅登记（C）：diff 仅 4 行注释 | 无 | 未逐行；生成文件 |
| 24 | `client/index.html` | 增加 Android 8 WebView 内联 polyfill（globalThis/Object.fromEntries，ES5）+ manifest/icon 带 sharecode | 内联脚本改变会使 CSP hash 失配（由服务端 fail-closed 拦截）；polyfill 需与 CSP 白名单同步 | 详读通过（A）：内联脚本块与 `csp.js` 白名单一致（由 `csp-policy-r36` 验证） | `csp-policy-r36`、`client` 构建校验、CI `cookie-e2e-and-migration`（PWA/WebView 用例） | Android 8 真机未实测 |
| 48 | `client/public/sw-polyfill.js` | Service Worker 的 `Promise.allSettled` polyfill（WebView 69/Chrome 69） | 缺失导致旧 WebView 上 SW 注册失败或离线缓存异常 | 详读通过（A，15 行） | `pwa-offline-e2e`、`pwa-offline-cookie-r41`、Android 模拟器验收 | 真机旧 WebView 未实测（模拟器 API 26 WebView 69 已覆盖） |
| 49 | `client/src/App.vue` | 移除 `<keep-alive>`，组件 key 绑定 `${route.fullPath}::${sessionEpoch}`；`storage.onSessionInvalidated` → epoch 更新 + `clearMediaCache()` + 移除 `fv_cloud_connected` | 会话切换后旧组件实例仍渲染旧用户/旧家庭数据 | 差异抽查（B）：核对 diff 全部改动行（63 行） | `session-isolation`、`session-csp-r36`（e2e） | 未逐行阅读其余模板 |
| 50 | `client/src/pages/AboutPage.vue` | 加入家庭改用 `joinFamilySafely`；导出数据改 `dataAPI.getAll()`，遇 session-invalidated/unauthorized/isolation-blocked 抛错停止导出 | 导出时读取错误家庭的缓存数据；加入家庭绕过屏障 | 差异抽查（B）：核对 diff 全部改动行（52 行） | `family-scope`、e2e `session-isolation-r37/r38` | 未逐行阅读整页模板 |
| 51 | `client/src/pages/ArchivePage.vue` | 内联 style → 全局类（CSP 收尾） | 样式改动引入视觉回归或意外内联样式 | 差异抽查（B）：diff 仅 class 替换（+4/-8） | `csp-policy-r36`（构建/策略校验） | 未做逐页视觉回归测试 |
| 52 | `client/src/pages/CapsulePage.vue` | CSP 样式类（仅 2 行） | 同上 | 差异抽查（B） | `csp-policy-r36` | 同上 |
| 53 | `client/src/pages/GraphPage.vue` | 移除页面内联样式与相关逻辑（8 行新增/26 行删除） | 功能残留或渲染异常 | 差异抽查（B）：diff 仅样式/类名 | `csp-policy-r36` | 未在真实浏览器逐页验证 |
| 54 | `client/src/pages/HeirloomPage.vue` | CSP 样式类（3 行） | 视觉回归 | 差异抽查（B） | `csp-policy-r36` | 同上 |
| 55 | `client/src/pages/HomePage.vue` | CSP 样式类 + 页面调整（+15/-6） | 渲染/布局回归 | 差异抽查（B） | 根测试 `smoke`/`boundary` 不覆盖视觉 | 未逐页 UI 回归 |
| 56 | `client/src/pages/InterviewPage.vue` | CSP 样式类 + 逻辑调整（+16/-12） | 录音/采访流程回归 | 差异抽查（B） | `release-browser-e2e`、Android 模拟器 `record-upload` | 未逐行阅读页面其余逻辑 |
| 57 | `client/src/pages/IsolationFailurePage.vue` | 新增隔离恢复页：展示隔离阻断、重试恢复、导出待同步作用域、退出登录 | 恢复页绕过隔离直接渲染旧数据；导出把隔离数据写回错误家庭 | 差异/新建页抽查（B）：核对路由 `requiresAuth:false`、调用 `storage.retryIsolationRecovery/exportPendingScope`、`authAPI.logout` 失败停留 | `session-isolation-failclosed-r37/r38`、e2e `session-isolation-r37/r38`、`pwa-offline-e2e` | 252 行未逐行（B 档） |
| 58 | `client/src/pages/LoginPage.vue` | 退出返回 `success:false` 跳 `/isolation-failure`；登录返回 `isolationBlocked` 跳阻断页 | 退出失败仍被当作已退出；隔离状态被登录页绕过 | 差异抽查（B）：核对 diff 全部 16 行 | `logout-failure-r36`、e2e `session-isolation-r37/r38` | 未逐行阅读整页 |
| 59 | `client/src/pages/MapPage.vue` | 内联 style → 前缀类；移除 keep-alive `onActivated`；Leaflet divIcon/popup 使用 `esc()` 转义 | XSS（地图标注/弹窗 HTML 注入）；CSP 违规 | 差异抽查（B，96 行新增/26 行删除）：核对 `esc()` 转义与无 `v-html`/`innerHTML` | 全仓 grep 无 `v-html`、`innerHTML`、`eval(`、`new Function`、`document.write` 命中；`csp-policy-r36` | 未对 Leaflet 运行时注入做专门 E2E |
| 60 | `client/src/pages/PlacesPage.vue` | CSP 样式类（3 行） | 视觉回归 | 差异抽查（B） | `csp-policy-r36` | 未逐页视觉回归 |
| 61 | `client/src/pages/SearchPage.vue` | CSP 样式类（2 行） | 视觉回归 | 差异抽查（B） | `csp-policy-r36` | 同上 |
| 62 | `client/src/pages/StoriesPage.vue` | CSP 样式类（3 行） | 视觉回归 | 差异抽查（B） | `csp-policy-r36` | 同上 |
| 63 | `client/src/router/index.js` | 所有业务路由 `requiresAuth:true`；`/isolation-failure` 放行；`installSessionSync` 注入 verifySession/recoverBlockedSession；`beforeEach` 经 `evaluateRouteAccess` 判定重定向 | 路由守卫绕过导致未登录/隔离状态访问业务页；同步死循环 | 详读通过（A）：核对全部路由元信息与全局守卫调用链 | `session-isolation`、`session-isolation-failclosed-r37/r38`、`logout-failure-r36`、e2e `session-isolation-r37/r38` | 无（前端隐藏按钮不作为权限依据，服务端强制校验） |
| 81 | `client/vite.config.js` | `build.target:['chrome69']`、HTTPS 字体地址改写、VitePWA（不注册 manifest、`sw-polyfill`、预缓存）、开发代理 `/api`→localhost:3000、preview 仅 127.0.0.1 | 构建目标过低/过高影响旧 WebView；SW 缓存认证响应；开发代理暴露 | 详读通过（A）：PWA 仅预缓存静态构建产物；字体改写为 HTTPS | `verify-client-build`、`pwa-offline-e2e`、`release-browser-e2e` | 未在真实 Chrome 69 WebView 之外的低版本浏览器实测 |

### 1.10 分类八：Android / iOS 原生工程（38 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 7 | `client/android/app/build.gradle` | 验收桥构建隔离：仅 `-PfvAcceptanceCookieBridge=true` 启用；拒绝环境变量/`ORG_GRADLE_PROJECT_`/`-D` 隐式通道；Release 任务配置期+任务图期双重失败（标记 `FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED`）；源集二选一；release proguard 换 optimize 版本 | Release 包被误编译进测试桥 JS 接口；环境变量注入绕过 | 详读通过（A，含完整 diff 与守卫逻辑）：非 true/false 值拒绝；空请求任务拒绝；包含 release 的任务名或任务图含 release 即抛错 | `android-build-acceptance`、CI `android-build-acceptance`（真实反向构建验证） | 未在 Android Studio GUI 构建下验证（Gradle CLI 已由 CI 覆盖） |
| 8 | `client/android/app/capacitor.build.gradle` | 由 `cap sync` 自动生成/更新（删除 1 行） | 生成配置与依赖版本漂移 | 仅登记（C）：生成文件，CI `cap sync` 重新生成并校验 | `android-build-acceptance`（`--sync-only`） | 未逐行 |
| 9 | `client/android/app/src/acceptanceBridge/java/com/familyvault/app/AcceptanceCookieBridge.java` | 验收专用只读 Cookie 桥：仅读 Cookie 名称/存在/长度/SHA-256，不写不删；`CookieManager.flush()` 在独立 IO 线程执行；API 26 `getCookie` 派发主线程 | 桥被正式包包含导致信息泄露/攻击面；原始 Cookie 值被输出；UI 线程阻塞 | 头部与接口抽查（B，249 行）：`install` 单例、仅 `__fvNativeCookieBridge`、`rawValuesReturned=false`、`TRACKED_COOKIES` 白名单、读取派发主线程 | 模拟器 Cookie 验收 `android-cookie-webview-acceptance`（API 26/34/36）、`android-build-acceptance` 扫描 | Java 实现其余 190 行未逐行（B 档） |
| 10 | `client/android/app/src/acceptanceBridge/java/com/familyvault/app/MainActivity.java` | 验收构建入口：安装验收桥 + 返回键行为 | 验收入口逻辑泄漏到正式包（源集已隔离） | 结构抽查（B，37 行）：仅验收源集使用 | 模拟器/Cookie 验收 | 未逐行；与正式 MainActivity 差异未逐行比对 |
| 11 | `client/android/app/src/main/AndroidManifest.xml` | `allowBackup=false`（1 行） | 系统备份泄露数据库/媒体到云 | 详读通过（A）：`allowBackup=false`、`singleTask`、`exported` 仅 LAUNCHER、FileProvider `exported=false` | `android-build-acceptance`（manifest 策略断言） | 未在实体设备验证 Auto Backup 行为 |
| 12 | `client/android/app/src/main/java/com/familyvault/app/MainActivity.java` | 删除（迁移到源集切换） | 路径错误导致找不到入口类 | 详读通过（A，删除确认） | `android-build-acceptance` | 无 |
| 13 | `client/android/app/src/standardBridge/java/com/familyvault/app/MainActivity.java` | 正式构建入口：仅标准 `BridgeActivity` + 返回键优先回退 WebView 历史 | 返回键逻辑导致页面退出行为异常 | 详读通过（A，28 行）：无任何 JS 接口 | `android-build-acceptance`、模拟器 `back-exit` 用例 | 无 |
| 14 | `client/android/build.gradle` | 根构建脚本版本/仓库调整（3 行） | 依赖源/AGP 版本不兼容 | 仅登记（C） | `android-build-acceptance`（真实构建） | 未逐行 |
| 15 | `client/android/capacitor.settings.gradle` | Capacitor 模块注册（2 行） | 缺少模块导致构建失败 | 仅登记（C） | `android-build-acceptance` | 未逐行 |
| 16 | `client/android/gradle/wrapper/gradle-wrapper.jar` | Gradle wrapper 二进制（0 行变更） | 二进制来源不可信 | 仅登记（C）：存在性/差异为 0 行 | `android-build-acceptance`（CI 使用该 wrapper 构建成功） | 未做二进制哈希与上游发布值比对（未验证） |
| 17 | `client/android/gradle/wrapper/gradle-wrapper.properties` | Gradle 版本/分发地址（3 行） | 分发地址被替换或版本降级 | 仅登记（C） | `android-build-acceptance` | 未逐行核对 URL 与校验和 |
| 18 | `client/android/gradlew` | wrapper 启动脚本（4 行） | 脚本被注入 | 仅登记（C） | CI 构建使用 | 未逐行 |
| 19 | `client/android/gradlew.bat` | Windows wrapper 脚本（52 行） | 同上 | 仅登记（C） | CI 构建使用（Linux 用 `gradlew`） | 未逐行；Windows 构建未实测 |
| 20 | `client/android/settings.gradle` | 项目/模块设置（3 行） | 模块注册遗漏 | 仅登记（C） | `android-build-acceptance` | 未逐行 |
| 21 | `client/android/variables.gradle` | `minSdk 26`、compile/target 37、依赖版本 | 最低版本与安全基线漂移 | 详读通过（A）：minSdk 26 | `android-build-acceptance`、`android-api24-feasibility` | API 24 仅可行性验证，不承诺支持 |
| 22 | `client/capacitor.config.ts` | `CAPACITOR_SERVER_URL` 可覆盖；生产默认 `https://familyvault.app.workbuddy.host/?sharecode=...`、`cleartext:false`、`androidScheme:'https'`、`allowMixedContent=false` | 明文 HTTP 加载 WebView；混合内容；验收用远程 URL 泄漏到生产包 | 详读通过（A）：仅当 env 以 `http://` 开头才 `cleartext:true`（验收场景）；生产默认 HTTPS | `android-build-acceptance`（配置断言）、模拟器验收 | 未在实机验证 `server.url` 远程加载在弱网下的降级行为（打包本地资源模式未实测，见第 6 节） |
| 25 | `client/ios/.gitignore` | iOS 目录忽略规则 | 误提交构建产物 | 仅登记（C） | 无 | 未逐行 |
| 26 | `client/ios/App/App.xcodeproj/project.pbxproj` | Xcode 工程：部署目标 16.0、bundle id `com.familyvault.app`、Debug `SWIFT_ACTIVE_COMPILATION_CONDITIONS=DEBUG`，Release 为空（默认不含验收桥） | 部署目标低于 16；Release 误带 `FV_ACCEPTANCE_COOKIE_BRIDGE` | 结构抽查（B）：grep 核对部署目标/条件/签名配置 | `ios-cookie-acceptance`（脚本构建）、CI `ios-cookie-webview-acceptance` | 未逐行 378 行；签名/真机归档配置未验证 |
| 27 | `client/ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/IDEWorkspaceChecks.plist` | Xcode 工作区检查标记 | 无 | 仅登记（C） | 无 | 未逐行 |
| 28 | `client/ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme` | 共享 scheme | scheme 配置异常导致构建/测试不执行 | 仅登记（C） | `ios-cookie-acceptance` | 未逐行 |
| 29 | `client/ios/App/App/App.swift` | SwiftUI 入口，URL/Universal Link 转交 SceneDelegateProxy | URL 打开处理异常 | 详读通过（A，20 行） | `ios-cookie-acceptance`、模拟器验收 | 未在真机验证 Universal Link |
| 30 | `client/ios/App/App/AppDelegate.swift` | AppDelegate：Capacitor 初始化 | 初始化顺序导致插件不可用 | 详读通过（A，25 行） | 同上 | 同上 |
| 31 | `client/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png` | App 图标资源 | 资源损坏/尺寸不符 | 仅登记（C）：二进制资源存在性 | `ios-cookie-acceptance` 构建成功 | 未校验图像内容/尺寸与来源 |
| 32 | `client/ios/App/App/Assets.xcassets/AppIcon.appiconset/Contents.json` | 图标清单 | 清单与文件不匹配 | 仅登记（C） | 同上 | 未逐行 |
| 33 | `client/ios/App/App/Assets.xcassets/Contents.json` | 资源目录清单 | 无 | 仅登记（C） | 同上 | 未逐行 |
| 34 | `client/ios/App/App/Assets.xcassets/Splash.imageset/Contents.json` | 启动图清单 | 清单与文件不匹配 | 仅登记（C） | 同上 | 未逐行 |
| 35 | `client/ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732-1.png` | 启动图资源 | 资源损坏 | 仅登记（C） | 同上 | 未校验内容/尺寸 |
| 36 | `client/ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732-2.png` | 启动图资源 | 同上 | 仅登记（C） | 同上 | 同上 |
| 37 | `client/ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732.png` | 启动图资源 | 同上 | 仅登记（C） | 同上 | 同上 |
| 38 | `client/ios/App/App/Base.lproj/LaunchScreen.storyboard` | 启动屏 storyboard | 启动屏异常 | 仅登记（C） | 同上 | 未逐行 |
| 39 | `client/ios/App/App/CapacitorView.swift` | `#if FV_ACCEPTANCE_COOKIE_BRIDGE` 时返回验收桥控制器，否则标准 `CAPBridgeViewController` | 正式构建误入验收桥 | 详读通过（A，17 行）：正式分支仅标准控制器 | `ios-cookie-acceptance`、CI `ios-cookie-webview-acceptance`（构建参数注入条件编译） | 无 |
| 40 | `client/ios/App/App/FvAcceptanceCookieBridge.swift` | 验收专用只读 Cookie 桥（722 行，整文件 `#if FV_ACCEPTANCE_COOKIE_BRIDGE` 包裹；只读 `getAllCookies`；`rawValuesReturned=false`；供验收脚本检查清理/重放/存储状态） | 正式包包含测试桥导致信息暴露；验收桥写入原始凭据 | 头部+守卫+方法清单抽查（B）：整文件条件编译包裹、只读 Cookie 集合、仅验收构建由脚本显式注入条件编译 | CI `ios-cookie-webview-acceptance`（模拟器）、`ios-cookie-acceptance` 单测 | 722 行未逐行；真机未验证（见第 6 节） |
| 41 | `client/ios/App/App/Info.plist` | 应用配置：无 ATS 例外、Scene manifest 单 scene、`UIRequiredDeviceCapabilities=armv7` | ATS 例外放宽明文；多余 scene 导致 URL 投递异常 | 详读通过（A）：无 `NSAppTransportSecurity` 键（不允许明文）；单 scene | `ios-cookie-acceptance`、`android-build-acceptance` 同类 manifest 校验 | 未在真机验证） |
| 42 | `client/ios/App/App/SceneDelegate.swift` | 空 SceneDelegate（URL 由 SwiftUI `.onOpenURL` 处理），避免抢占 URL 投递 | 实现 `openURLContexts` 导致 URL 处理丢失 | 详读通过（A，6 行） | 同上 | 无 |
| 43 | `client/ios/App/CapApp-SPM/.gitignore` | SPM 目录忽略规则 | 误提交依赖产物 | 仅登记（C） | 无 | 未逐行 |
| 44 | `client/ios/App/CapApp-SPM/Package.swift` | SPM 包声明（Capacitor 依赖） | 依赖版本漂移/来源不可信 | 仅登记（C）：依赖经 `Package.swift` 声明并由 Xcode 解析 | `ios-cookie-acceptance` 构建 | 未逐行核对依赖版本与固定方式 |
| 45 | `client/ios/App/CapApp-SPM/README.md` | SPM 说明文档 | 无 | 仅登记（C） | 无 | 未读 |
| 46 | `client/ios/App/CapApp-SPM/Sources/CapApp-SPM/CapApp-SPM.swift` | 空占位源文件（1 行） | 无 | 仅登记（C） | 同上 | 未逐行 |

### 1.11 分类九：Docker、部署脚本、CI 工作流（20 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `.dockerignore` | 扩大排除：`**/node_modules`、`**/dist`、`**/*.md`、`**/.env*`、e2e、测试、coverage，仅保留 3 个 scripts 文件 | 误打包测试/环境文件/密钥进镜像；或误排除运行所需脚本 | 详读通过（A）：保留 `docker-entrypoint.sh`、`docker-permission-check.mjs`、`docker-volume-migrate.mjs` | CI `docker-deploy-acceptance`（实际构建镜像） | 未逐条验证所有排除模式在 BuildKit 下的行为（由真实构建覆盖） |
| 3 | `.github/workflows/ci.yml` | 新增/扩展 CI：build-and-smoke、windows-ntfs-recovery、node-runtime-compat(24/26)、android-build-acceptance、android-api24-feasibility、android-api24-emulator(门控)、android-emulator-acceptance(26/34/36)、android-cookie-webview-acceptance(26/34/36)、ios-cookie-webview-acceptance、browser-cookie-cross-platform(win chromium / macos chromium / macos webkit)、docker-deploy-acceptance、cookie-e2e-and-migration；`fail-fast: false` | 门禁遗漏导致不安全代码合入；密钥/令牌泄露；超时或 runner 不可用造成门禁不稳定 | 结构抽查（B）：核对全部 job 名、矩阵、`fail-fast:false`、门禁脚本调用；无 `pull_request_target` 等高危触发器 | 本文件即 CI 定义；CI 实际执行结果见附录 B | 工作流全文 683 行未逐行（B 档）；runner 可用性属外部因素 |
| 5 | `Dockerfile` | 构建阶段 node:24-alpine（跳过 Playwright 浏览器下载）；运行阶段仅 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts`；`ENFORCE_DATA_GATE=1`；`adduser 10001`、`/app/data` 属主 10001 权限 0750；`HEALTHCHECK wget /api/health`；`USER familyvault`；ENTRYPOINT + CMD | root 运行；开发依赖/客户端工具链进入运行镜像；安装脚本执行；健康检查不真实 | 详读通过（A）：运行阶段 `USER familyvault`（非 root）；`--ignore-scripts`；仅 server 生产依赖 | 依赖门禁（server 生产闭包 installScripts=0）、CI `docker-deploy-acceptance`、`docker-acceptance` 脚本 | 未做镜像漏洞扫描（仅 npm 依赖审计）；基础镜像 digest 未固定 |
| 82 | `docker-compose.yml` | `user "10001:10001"`、`no-new-privileges`、`cap_drop: ALL`、`JWT_SECRET`/`MEDIA_SECRET` 用 `${VAR:?}` 强制、`ADMIN_PASSWORD`/`INITIAL_INVITATION_CODE` 默认空、命名卷 `familyvault-data:/app/data`、healthcheck、注释声明单实例禁止 scale | 缺密钥仍启动；容器提权；多实例共享卷写坏数据 | 详读通过（A）：密钥强制变量；非 root 与去能力；单实例声明与卷；无默认弱密码 | `docker-deploy-acceptance`、`deployment-single-instance-r35`、`docker-shared-volume-r33` | 多主机编排（K8s）未覆盖 |
| 127 | `scripts/android-api24-feasibility.mjs` | API 24 独立工作树可行性验证（临时改 minSdk 24、finally 恢复） | 误改 PR 分支配置 | 仅登记（C） | CI `android-api24-feasibility` | 未逐行 |
| 128 | `scripts/android-build-acceptance.mjs` | Android 构建/Release 验收 + APK/AAB 验收桥标记扫描（`__fvNativeCookieBridge`/`FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED`） | 验收桥进入 Release 包未被发现 | 结构抽查（B）：核对扫描标记与 `--sync-only`/`--release` 分支（marker 常量与 `evaluateBridgeIsolation`） | CI `android-build-acceptance`（含真实 Release 反证） | 1251 行未逐行（B 档） |
| 129 | `scripts/android-emulator-acceptance.mjs` | 模拟器/真机验收（4081 行）：安装、权限、文件选择器、录音上传、离线、返回键等 | 验收脚本放过缺陷；脚本误触设备数据 | 仅登记（C）：通过 CI 实际运行（API 26/34/36）与失败日志核对 | CI `android-emulator-acceptance` | 未逐行；API 26 前台稳定逻辑反复 flake（P2-2） |
| 130 | `scripts/dependency-security-gate.mjs` | 依赖门禁：锁文件一致、server 生产闭包禁 Critical/High/安装脚本、全量漏洞处置记录、Docker 隔离断言 | 门禁被弱化或绕过 | 详读通过（A，已实际执行）：输出 `GATE_RESULT {"ok":true,"errors":0,"warnings":0}` | 自身 + `dependency-security-gate` 测试；CI 每个 job 调用 | 无 |
| 131 | `scripts/docker-acceptance.mjs` | Docker 真实部署验收（非 root/构建/启动/持久化/旧卷迁移/密钥门禁/清理，1449 行） | 验收脚本清理误删卷或跳过断言 | 仅登记（C） | CI `docker-deploy-acceptance` | 未逐行 |
| 132 | `scripts/docker-entrypoint.sh` | 数据权限门禁入口：仅在 `FAMILYVAULT_MIGRATION_HELPER=1` 且 `SKIP_DATA_PERMISSION_CHECK=1` 且非服务命令且参数不含 `app` 时跳过；否则执行权限检查后 `exec "$@"` | 绕过开关被滥用导致 root 运行 | 详读通过（A，35 行）：多条件同时满足才跳过 | `docker-path-safety-r32`、`docker-deploy-acceptance` | 无 |
| 133 | `scripts/docker-permission-check.mjs` | 容器数据目录权限门禁（234 行）：默认 UID/GID 10001；root 拒绝（除非显式 `FAMILYVAULT_RUN_AS_ROOT`）；UID/GID 不匹配报 `FAMILYVAULT_IDENTITY_MISMATCH`；检查 missing/symlink/非目录/非普通文件/属主/权限（目录 ≥0700、文件 ≥0600 一律拒） | 权限过宽/属主错误数据卷继续运行；符号链接越界 | 主体详读（B+，1–140 行逐行，其余为遍历与汇总）：只检查不修改，不降级 root | `docker-path-safety-r32`、`docker-deploy-acceptance` | 140–234 行遍历实现未逐行 |
| 134 | `scripts/docker-volume-migrate.mjs` | 旧 root 属主卷显式迁移（需停机、容器内 root、显式双标记；1628 行） | 迁移中断造成数据损坏/权限错乱；误在生产直接跑 | 仅登记（C） | `docker-volume-migration-safety`、`docker-shared-volume-r33`、CI `docker-deploy-acceptance` | 未逐行 |
| 135 | `scripts/ios-cookie-acceptance.mjs` | iOS WKWebView Cookie 生命周期真实验收脚本（仅 macOS+Xcode+模拟器；1347 行） | 验收构建误用正式配置或把验收桥带入正式包 | 仅登记（C）：CI iOS job 实际运行（模拟器通过），脚本通过命令行注入 `FV_ACCEPTANCE_COOKIE_BRIDGE` | CI `ios-cookie-webview-acceptance`、`ios-cookie-acceptance` 单测 | 未逐行；真机/真 iOS 16 未执行 |
| 136 | `scripts/migration-rollback-drill-r41.mjs` | bearer→both→cookie 迁移与回滚隔离演练（仅临时目录/HTTPS 测试服务） | 演练误触生产会话/数据 | 仅登记（C）：CI `cookie-e2e-and-migration` 运行 | CI `cookie-e2e-and-migration` | 未逐行；未在生产预发环境演练 |
| 137 | `scripts/staging-acceptance.mjs` | 隔离 Staging 验收（首次初始化/健康/注册登录/家庭切换/媒体） | 验收污染真实数据目录 | 仅登记（C） | `staging-process-safety`、CI `docker-deploy-acceptance`? 实际由 `staging` 脚本相关 job 运行 | 未逐行 |
| 138 | `scripts/staging.mjs` | 隔离 Staging 生命周期（临时 root、强制路径在 root 内、独立密钥/库） | 路径逃逸写到仓库或生产目录 | 仅登记（C） | `staging-process-safety` | 未逐行 |
| 139 | `scripts/upgrade-acceptance.mjs` | 旧 schema fixture 升级验收 | 升级过程数据丢失 | 仅登记（C） | `schema-migration-compat`、`upgrade-acceptance` | 未逐行 |
| 140 | `scripts/verify-client-build.mjs` | 校验 `client/dist`（hash 资源、PWA sw 预缓存条目） | 构建产物缺资源仍通过 | 仅登记（C） | CI `build-and-smoke` 调用、`verify-client-build` | 未逐行 |
| 141 | `server/.env.example` | 占位密钥、`NODE_ENV=development`、`AUTH_TRANSPORT=bearer`、单实例限制、恢复标记、目录 fsync 要求、TRUST_PROXY 说明 | 占位值被直接用于生产；危险默认开启 Cookie | 详读通过（A）：占位密钥会被生产门禁拒绝；`AUTH_TRANSPORT=bearer` 安全默认 | `security-config`、`seed-credential-security` | 无 |
| 170 | `server/src/utils/runtimeDataGate.js` | `FAMILYVAULT_ENFORCE_DATA_GATE=1` 时动态导入 `docker-permission-check.mjs` 校验 UID/GID/路径权限 | 门禁未执行或抛错被吞 | 详读通过（A）：失败即抛，阻止启动 | `docker-path-safety-r32`、`docker-deploy-acceptance` | 无 |

### 1.12 分类十：测试、文档、依赖配置（118 个）

> 本类所有测试文件的实际检查结果均为 **C 档**：已在本地（Node 22.23.4 / Windows）实际执行根目录与 server/client 测试，并经 CI（Linux/Windows/Android/iOS/Docker）执行 e2e 与平台验收；**未逐行阅读测试源码或断言**。C 档不表述为"通过"。

#### 1.12.1 客户端测试（10 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 71 | `client/tests/auth-401-session-race-r39.test.mjs` | 401 会话竞态回归 | 测试断言弱化放过竞态 | 已执行通过（C）：104/104 | 自身 | 未逐行阅读断言 |
| 72 | `client/tests/auth-transport-r40.test.mjs` | Cookie/Bearer 传输头契约 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 73 | `client/tests/family-scope.test.mjs` | 家庭作用域守卫、屏障、并发、延迟 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 74 | `client/tests/logout-failure-r36.test.mjs` | 退出失败隔离阻断 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 75 | `client/tests/session-isolation-failclosed-r37.test.mjs` | 隔离阻断闭环（37 阶段） | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 76 | `client/tests/session-isolation-failclosed-r38.test.mjs` | 跨标签页极端故障（38 阶段） | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 77 | `client/tests/session-isolation.test.mjs` | 会话隔离 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 78 | `client/tests/session-sync-r36.test.mjs` | 多标签页会话同步 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 79 | `client/tests/sync-api-integrity-r38.test.mjs` | sync API 完整性契约 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 80 | `client/tests/token-storage-r35.test.mjs` | token 存储威胁模型 | 同上 | 已执行通过（C） | 自身 | 未逐行 |

#### 1.12.2 服务端测试（54 个测试文件 + 1 个 fixture = 55 个）

本地执行结果：`node --test server/tests/*.test.mjs` → 381 tests / 379 pass / 0 fail / 2 skipped（2 项为 Linux 专属条件跳过：POSIX `O_NOFOLLOW` 符号链接阻断、entrypoint 绕过开关受控用例；已在 Linux CI 执行）。**54 个文件全部 C 档（已执行、未逐行阅读源码）**。

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 171 | `server/tests/android-api24-feasibility.test.mjs` | API24 可行性脚本约束 | 断言弱化 | 已执行通过（C） | 自身 | 未逐行 |
| 172 | `server/tests/android-build-acceptance.test.mjs` | 安卓构建/签名/验收桥扫描 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 173 | `server/tests/android-emulator-acceptance.test.mjs` | 模拟器验收脚本契约 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 174 | `server/tests/api-body-limits-r35.test.mjs` | 请求体限额 2MiB/4MiB/64KiB/415 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 175 | `server/tests/auth-cookie-security-r40.test.mjs` | Cookie 安全属性/Origin/CSRF | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 176 | `server/tests/auth-jwt-hardening-r33.test.mjs` | JWT 算法/iss/aud 加固 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 177 | `server/tests/auth-persistence.test.mjs` | 认证写操作持久化 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 178 | `server/tests/auth-security-regression-r34.test.mjs` | 认证安全回归 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 179 | `server/tests/auth-session-media-access.test.mjs` | 会话绑定媒体访问与撤销 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 180 | `server/tests/auth-source-modes-r43.test.mjs` | 三传输模式合同 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 181 | `server/tests/ci-actions-docker-deps.test.mjs` | CI Actions/镜像依赖约束 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 182 | `server/tests/ci-root-test-gate-r34.test.mjs` | CI 根测试门禁 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 183 | `server/tests/cors-policy.test.mjs` | CORS 白名单/凭据 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 184 | `server/tests/csp-policy-r36.test.mjs` | CSP 与 hash 白名单 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 185 | `server/tests/data-guard.test.mjs` | 版本/作用域守卫纯函数 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 186 | `server/tests/database-backup-recovery.test.mjs` | `.bak` 恢复/标记/会话撤销 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 187 | `server/tests/dependency-security-gate.test.mjs` | 依赖门禁脚本行为 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 188 | `server/tests/dependency-upgrade-r16.test.mjs` | 依赖升级约束/override | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 189 | `server/tests/deployment-single-instance-r35.test.mjs` | 单实例约束声明检查 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 190 | `server/tests/docker-path-safety-r32.test.mjs` | 容器路径/权限门禁 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 191 | `server/tests/docker-shared-volume-r33.test.mjs` | 共享卷并发测试 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 192 | `server/tests/docker-volume-migration-safety.test.mjs` | 卷迁移权限/回滚/标记 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 193 | `server/tests/family-data.test.mjs` | 版本冲突/作用域/大小 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 194 | `server/tests/family-join.test.mjs` | 加入/归档/恢复/owner 继任/多 owner 断言 | 同上 | 已执行通过（C） | 自身 | 未逐行（仅第 242–263 行 owner 多实例断言在审计中定位核对） |
| 195 | `server/tests/fixtures/legacy-schema-v1.sql` | v1 旧库 fixture | fixture 与真实旧库偏差 | 仅登记（C） | `upgrade-acceptance`、`schema-migration-compat` | 未与实际历史生产库样本比对 |
| 196 | `server/tests/ios-cookie-acceptance.test.mjs` | iOS 验收脚本契约 | 断言弱化 | 已执行通过（C） | 自身 | 未逐行 |
| 197 | `server/tests/login-rate-limit.test.mjs` | 登录限流/饱和 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 198 | `server/tests/media-archive.test.mjs` | 媒体归档清单 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 199 | `server/tests/media-backup.test.mjs` | 备份幂等/不覆盖 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 200 | `server/tests/media-cache-headers.test.mjs` | 媒体响应缓存头 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 201 | `server/tests/media-durability.test.mjs` | 严格持久化/故障注入 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 202 | `server/tests/media-handle-cleanup-safety.test.mjs` | 句柄/符号链接清理安全 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 203 | `server/tests/media-hash-migration-hardening.test.mjs` | 哈希回填加固 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 204 | `server/tests/media-hash-migration.test.mjs` | 哈希回填 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 205 | `server/tests/media-integrity.test.mjs` | SHA-256/魔数/完整性 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 206 | `server/tests/media-signature.test.mjs` | 魔数识别 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 207 | `server/tests/media-switch-compat.test.mjs` | 切换媒体兼容 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 208 | `server/tests/node-runtime-version.test.mjs` | Node 版本要求 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 209 | `server/tests/persistence-assessment.test.mjs` | 持久化评估一致性 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 210 | `server/tests/persistence-failure.test.mjs` | 写盘失败回滚 503 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 211 | `server/tests/persistence-health-r35.test.mjs` | 健康检查反映持久化失败 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 212 | `server/tests/public-media-origin.test.mjs` | 媒体公网来源/Host | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 213 | `server/tests/recovery-marker-cleanup-durability.test.mjs` | 恢复标记清理持久化 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 214 | `server/tests/recovery-marker-durability.test.mjs` | 恢复标记持久化 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 215 | `server/tests/recovery-marker-edge-cases.test.mjs` | 恢复标记异常路径 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 216 | `server/tests/recovery-session-revocation.test.mjs` | 恢复后全会话撤销 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 217 | `server/tests/release-media-e2e.test.mjs` | 发布媒体 E2E | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 218 | `server/tests/release-persistence-failure.test.mjs` | 发布持久化失败 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 219 | `server/tests/release-restart-recovery.test.mjs` | 重启恢复 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 220 | `server/tests/schema-migration-compat.test.mjs` | schema 迁移/降级拒绝 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 221 | `server/tests/security-config.test.mjs` | 安全配置/下线路由 410 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 222 | `server/tests/seed-credential-security.test.mjs` | 首启凭证安全 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 223 | `server/tests/staging-process-safety.test.mjs` | staging 进程安全 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 224 | `server/tests/sync-api-contract-r38.test.mjs` | 同步 API 契约 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 225 | `server/tests/upload-chain-audit.test.mjs` | 上传链审计 | 同上 | 已执行通过（C） | 自身 | 未逐行 |

#### 1.12.3 端到端与真实浏览器测试（14 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 111 | `e2e/auth-recovery-cookie-r43.test.mjs` | Cookie 被清理/唤醒后的异常恢复 E2E（无 401 循环） | 断言弱化 | 经 CI `cookie-e2e-and-migration` 执行通过（C） | 自身 | 未逐行 |
| 112 | `e2e/auth-transport-helper.mjs` | 真实浏览器 Cookie/Bearer 验收公共夹具（HTTPS 自签证书） | 夹具放宽生产强度 | 已登记（C）：头部说明确认不放宽 Secure/Origin/CSRF | 被 e2e 共用 | 未逐行 |
| 113 | `e2e/browser-cross-platform-r41.test.mjs` | Windows/macOS Chromium/WebKit Cookie 生命周期 | 同上 | CI Windows chromium 通过；macOS chromium/webkit 在 Run `52267269018` 被取消（0 步），同一代码树 Run `52271733135` attempt 3 通过（10:41:11–10:42:10），此前 Run `52259641546` 通过（C） | 自身 | 未逐行；WebKit 不等同原生 Safari |
| 114 | `e2e/cookie-transport-r41.test.mjs` | both/cookie 模式真实浏览器 16 项 | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 115 | `e2e/csrf-rotation-multitab-r41.test.mjs` | CSRF 轮换与多标签页 10 项 | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 116 | `e2e/media-cache-revocation-e2e.test.mjs` | 媒体缓存与撤销 | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 117 | `e2e/media-multipart-cookie-r41.test.mjs` | Cookie 模式 multipart 上传 12 项 | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 118 | `e2e/pwa-offline-cookie-r41.test.mjs` | Cookie 模式 SW 离线恢复 11 项 | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 119 | `e2e/pwa-offline-e2e.test.mjs` | PWA 离线缓存与网络恢复 | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 120 | `e2e/release-browser-e2e.test.mjs` | 发布前真实浏览器端到端验收 | 同上 | 经 CI `build-and-smoke` 执行通过（C） | 自身 | 未逐行 |
| 121 | `e2e/session-csp-r36.test.mjs` | 多标签页会话同步/CSP | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 122 | `e2e/session-isolation-r37.test.mjs` | 双标签页归档失败/阻断/上传门禁/恢复 | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 123 | `e2e/session-isolation-r38.test.mjs` | 双标签页极端故障注入 | 同上 | 经 CI 执行通过（C） | 自身 | 未逐行 |
| 124 | `e2e/tls-test-server.mjs` | 隔离 HTTPS 测试服务器（自签证书仅测试夹具） | 夹具误用于生产 | 已登记（C）：仅测试目录引用 | 被 e2e 共用 | 未逐行 |

#### 1.12.4 根目录契约/冒烟测试（4 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 226 | `tests/boundary.test.mjs` | 根目录边界测试（真实 HTTP 集成，含 410 下线路由） | 断言弱化 | 已执行通过（C）：根测试 22/22 | 自身 | 未逐行 |
| 227 | `tests/helpers/real-server.mjs` | 真实服务进程辅助 | 辅助逻辑掩盖失败 | 已执行（C） | 被根测试使用 | 未逐行 |
| 228 | `tests/plan-comparison.test.mjs` | 计划对比测试 | 同上 | 已执行通过（C） | 自身 | 未逐行 |
| 229 | `tests/smoke.test.mjs` | 冒烟（含旧接口 410） | 同上 | 已执行通过（C） | 自身 | 未逐行 |

#### 1.12.5 文档（28 个）

> 全部 C 档：仅核对标题/关键结论/与代码一致性抽查（例如 README 的部署步骤、`PLIST_DEPENDENCY_ASSESSMENT_STAGE35.md` 的 7 项记录、`dependency-dispositions.json` 的 26 条记录与 19 fixed/7 accepted 计数、`API_DATA_LIMITS.md` 的限额与 `limits.js` 一致）。**未逐行复核全文**，不表述为"通过"。

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 83 | `docs/API_DATA_LIMITS.md` | 统一请求体/家庭值限额契约文档 | 文档与代码限额不一致误导客户端 | 内容一致性抽查（C）：与 `limits.js` 2MiB/4MiB/64KiB 一致 | `api-body-limits-r35` | 全文未逐行 |
| 84 | `docs/QUICKSTART.md` | 快速开始文档（首启凭证/单实例等） | 文档引导不安全配置 | 抽查（C） | 无 | 全文未逐行 |
| 85 | `docs/RELEASE_OPERATIONS_RUNBOOK.md` | 发布运行手册（1497 行：密钥、迁移、备份恢复、回滚、灾备演练、单实例、反代、恢复标记） | 运维按错误步骤操作造成数据丢失/泄露 | 抽查（C）：关键结论（单实例、恢复标记、目录 fsync、密钥）与代码/README 一致 | 无（文档） | 全文未逐行；未在真实生产演练验证 |
| 86 | `docs/SCHEMA.md` | Schema 文档（v3 表/约束） | 与 `schema.js` 不一致 | 抽查（C） | `schema-migration-compat`、`upgrade-acceptance` | 全文未逐行 |
| 87 | `docs/ai-collaboration/INITIAL_SECURITY_AUDIT.md` | 初期安全审计记录 | 记录不实可能误导数轮结论 | 仅登记（C） | 无 | 未逐行；属历史阶段记录 |
| 88 | `docs/ai-collaboration/MEDIA_ARCHIVE_INTEGRITY_ASSESSMENT.md` | 媒体归档完整性评估 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 89 | `docs/ai-collaboration/PERSISTENCE_RELIABILITY_ASSESSMENT.md` | 持久化可靠性评估 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 90 | `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md` | 发布就绪验收记录（2132 行） | 同上 | 仅登记（C） | 无 | 未逐行 |
| 91 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE32.md` | 阶段 32 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 92 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE33.md` | 阶段 33 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 93 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE34.md` | 阶段 34 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 94 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE35.md` | 阶段 35 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 95 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE36.md` | 阶段 36 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 96 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE37.md` | 阶段 37 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 97 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE38.md` | 阶段 38 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 98 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE39.md` | 阶段 39 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 99 | `docs/ai-collaboration/SECURITY_AUDIT_STAGE40.md` | 阶段 40 审计记录 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 100 | `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md` | R40 认证传输安全评估 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 101 | `docs/security/AUTH_TRANSPORT_CROSS_PLATFORM_DECISION_R42.md` | R42 跨平台认证模式决策 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 102 | `docs/security/AUTH_TRANSPORT_REAL_DEVICE_ACCEPTANCE_R43.md` | R43 真机/模拟器验收报告（含 iOS 16 不可用、真机未验证声明） | 同上 | 抽查（C）：结论（模拟器通过、真机/真 iOS 16 未验证、本地打包模式未测）与第 6 节门禁一致 | 无 | 全文未逐行 |
| 103 | `docs/security/DEPENDENCY_SECURITY.md` | 依赖安全策略与门禁说明 | 与 `scripts/dependency-security-gate.mjs` 不一致 | 抽查（C） | `dependency-security-gate` | 全文未逐行 |
| 104 | `docs/security/FRONTEND_SESSION_CSP_STAGE36.md` | 前端会话与 CSP 阶段文档 | 历史记录不实 | 仅登记（C） | 无 | 未逐行 |
| 105 | `docs/security/PLIST_DEPENDENCY_ASSESSMENT_STAGE35.md` | 7 项 plist High 告警风险评估（accepted 理由：仅 dev/构建工具链、运行镜像不含、无兼容修复版本） | 风险接受理由过时或与上游不符 | 元数据/摘要核对（B）：7 项记录与本轮上游 `npm view` 复核结论一致（第 5 节） | 无 | 全文未逐行 |
| 106 | `docs/security/SESSION_AUTH_RACE_STAGE39.md` | 401 会话竞态阶段文档 | 历史记录不实 | 仅登记（C） | 无 | 未逐行 |
| 107 | `docs/security/SESSION_ISOLATION_CSP_STAGE37.md` | 会话隔离/CSP 阶段文档 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 108 | `docs/security/SESSION_ISOLATION_CSP_STAGE38.md` | 同上（38 阶段） | 同上 | 仅登记（C） | 无 | 未逐行 |
| 109 | `docs/security/TOKEN_STORAGE_THREAT_MODEL.md` | Token 存储威胁模型 | 同上 | 仅登记（C） | 无 | 未逐行 |
| 110 | `docs/security/dependency-dispositions.json` | 依赖漏洞处置台账（26 条记录：19 fixed、7 accepted，含 reviewLog） | 记录与实际不一致；把 accepted 标为 fixed | 元数据核对（B）：26 = 19 fixed + 7 accepted（mitigated 0）；7 项 plist 均 accepted；本轮未改任何处置状态 | `dependency-security-gate`（每次运行校验台账） | 19 条 fixed 的逐条修复证据未逐项复核（依赖 `npm audit` 0 与门禁输出） |

#### 1.12.6 依赖与仓库配置（7 个）

| # | 文件路径 | 修改目的 | 主要风险 | 实际检查结果 | 对应测试 | 未验证内容 |
| --- | --- | --- | --- | --- | --- | --- |
| 2 | `.gitattributes` | 统一 LF；二进制文件标记 | 行尾转换破坏二进制或脚本 | 仅登记（C）：清单含 png/jpg/zip/apk/jar 等 binary | 无 | 未逐行 |
| 4 | `.nvmrc` | Node 版本 24 | 与 CI/engines 不一致 | 仅登记（C）：值 24，与 `engines` ≥24 及 Dockerfile node:24 一致 | `node-runtime-version` | 未逐行 |
| 6 | `README.md` | 环境要求 Node≥24、Docker 部署步骤（强制 ADMIN_PASSWORD/INITIAL_INVITATION_CODE/JWT/MEDIA）、单实例限制、恢复语义说明 | 文档引导弱口令或漏配密钥 | 差异抽查（B）：核对全部 diff 改动行 | 无 | 其余正文未逐行 |
| 47 | `client/package.json` | 客户端依赖/脚本 | 依赖版本不安全或降级 | 详读通过（A）：核对全部依赖与 devDependencies；无 `postinstall` 脚本 | 依赖门禁、`npm audit`、`dependency-upgrade-r16` | 未核对每个包的许可证 |
| 125 | `package-lock.json` | 锁文件更新（+1454/-1433） | 锁文件与 package.json 不一致或引入未知源 | 仅登记（C）：由依赖门禁校验锁文件一致性、`npm ci` 安装成功、`npm audit` 0 漏洞 | `dependency-security-gate`、CI 全部安装步骤 | 未逐行 diff 1454 行 |
| 126 | `package.json` | engines≥24、overrides（workbox-build.glob 15.0.8、nodemon.minimatch 11.0.18、@capacitor/assets.node-html-parser 9.0.22、@capacitor/core 9.2.0）、devDeps | 强制覆盖版本引起兼容问题；降低安全基线 | 详读通过（A）：overrides 均为兼容性/安全收敛且客户端 Capacitor 统一 9.2.0 | `dependency-upgrade-r16`、依赖门禁、`node-runtime-version` | 未验证所有 overrides 在真机构建链上的长期兼容性（Android/iOS CI 构建通过已覆盖主要路径） |
| 142 | `server/package.json` | 服务端运行依赖/脚本 | 引入含安装脚本或漏洞的生产依赖 | 详读通过（A）：核对全部 deps/devDeps；无安装脚本；无新增数据库/Redis 依赖 | 依赖门禁（server 生产闭包 packages=107、installScripts=0、critical=0、high=0） | 未核对每个包许可证 |

---

## 2. P0 / P1 / P2 / P3 问题清单

> 等级定义：P0 可直接导致未授权跨家庭/跨用户数据泄露或破坏、或线上数据不可恢复；P1 重要安全/完整性缺陷，发布前必须修复；P2 发布/运维/稳定性阻断或需要明确接受的风险；P3 设计取舍、纵深防御建议或低风险残余。

| 编号 | 等级 | 问题 | 证据 | 状态 |
| --- | --- | --- | --- | --- |
| P0-1 | P0 | （历史）家庭切换/数据写入跨家庭污染、退出后旧会话/旧家庭数据可见等泄漏链 | 已在本 PR 前 43 个阶段修复（见第 3 节） | **已修复**（证据见第 3 节）；本轮全量复核未发现残留 P0 |
| P1-1 | P1 | （历史）写盘失败仍返回成功导致内存/磁盘不一致；`.bak` 恢复后旧会话仍有效；恢复标记清理非持久；媒体备份/恢复可覆盖不同内容文件 | 已修复（第 3 节） | **已修复** |
| P2-1 | P2 | **单实例约束无技术层强制**：SQLite/sql.js 整库内存 + 单写者，若运维误部署多副本/多进程共享同一数据目录，两个进程各自持有内存快照并互相覆盖主库/`.bak`，可导致已确认写入丢失或数据库损坏。当前仅靠 `docker-compose.yml` `user`/注释、README、运行手册、启动日志提示，无文件锁或互斥检测。 | `server/src/app.js:199` 仅打印单实例提示；`README.md` 单实例声明；`docker-compose.yml` 注释禁止 scale；`deployment-single-instance-r35` 仅文档/配置断言 | **未修复（已声明约束）**；原因：进程级文件锁/单实例强制属架构变更，且单实例限制是产品明确前提，超出本阶段"先证据后针对性修复"的范围；须由发布编排与运维门禁保证（第 8 节） |
| P2-2 | P2 | **Android API 26 模拟器验收在 `record-upload` 反复出现"无法把应用稳定带到可交互前台"（KeyguardShowing=true / mCurrentFocus=null）**，致 CI 失败：Run `52267269018`（HEAD `ceb61bb`）attempt 1 失败；R43 Run `52259641546` attempt 1–3 同样失败、attempt 4 重跑通过。属于 CI 模拟器/SystemUI 稳定性 flake，不是产品逻辑缺陷（同代码树在模拟器稳定后 22/22 通过；Run `52271733135`（`80a212b`）attempt 1 中 API 26 于 10:02:35–10:08:45 一次通过，进一步佐证为 flake）。 | `r44-evidence/run52267269018/api26-fail-attempt1.log`（第 756–783 行）；`r43-evidence/run185/api26-FAIL-attempt*.log` | **未修复**；原因：修复验收脚本的前台稳定逻辑必须在真实 Android 模拟器上验证，本阶段无本地模拟器/Android SDK 运行环境，擅自改动 4081 行验收脚本无法自证不降低验收强度；已保留首次失败记录（附录 B） |
| P2-3 | P2 | **macOS runner 未分配导致 macOS/iOS job 排队约 15 分钟后被取消（0 步）**：Run `52267269018` 中 `browser-cookie-cross-platform (macos-latest / chromium)`、`(macos-latest / webkit)`、`ios-cookie-webview-acceptance` 于 09:34:35 启动、09:49:37 被 cancelled（0 步）；Run `52271733135`（`80a212b`）attempt 1（10:02:28→10:17:29）同样 3 个 job cancelled、attempt 2（10:19:42→10:34:42）同样 3 个 cancelled、attempt 3 中 2 个 macOS 浏览器 job 于 10:41:11 获 runner 并 1 分钟内通过而 iOS job 仍于 10:36:08→10:51:09 被 cancelled、attempt 4 iOS job 11:03:02 入队、11:13:05 获 runner、11:21:42 通过（37/37）。同代码树 Run `52259641546` 与 Run `52271733135` attempt 4 最终均通过。 | `r44-evidence/run52267269018-jobs.json`、`r44-evidence/run52271733135-attempt1-jobs.json`、`run52271733135-attempt2-jobs.json`、`run52271733135-attempt3-jobs.json`、`run52271733135-attempt4-jobs.json`（cancelled job 均 `steps.length===0`、`runner_name` 为空） | **未修复（外部基础设施）**；原因：GitHub 托管 macOS runner 排队/配额波动，仓库侧无法修复；发布流程须确保 macOS/iOS job 在最终运行中实际执行并留存证据 |
| P3-1 | P3 | **归档恢复后同一家庭可能出现多个 owner**：原 owner 离开后成员继任 owner，原 owner 恢复归档时按归档角色恢复为 owner，家庭同时存在两位 owner（`server/tests/family-join.test.mjs:242-263` 明确断言为预期行为）。不构成越权（双方均为原合法 owner，服务端仍按 membership 校验），仅管理语义冗余。 | `familyJoin.js:370`、`:414-420`、`:118`（已有 owner 时 `ensureFamilyOwner` 不降级）；测试第 259–260 行断言两名 owner | **接受（设计取舍）**，未改；如未来需要"单 owner"语义，应在产品层明确规则（如恢复为 member 或仅当无 owner 时恢复 owner） |
| P3-2 | P3 | **归档恢复的媒体校验/恢复在 DB 事务外执行**：`restoreMembershipArchive` 先 `backupBeforeLeaving` 与 `restoreFamilyMediaSync`（同步 fs + SHA-256 校验、不覆盖已有不同内容文件、幂等），之后才进入 DB 事务；若 DB 事务失败或写盘回滚，已恢复/已备份的媒体文件保留。无数据损坏或越权（严格校验、不覆盖、幂等可重入）。 | `familyJoin.js:373-392`、`mediaIntegrity.js:1040-1206` | **接受（幂等设计）**，未改；同进程单线程同步执行无交错，多实例被禁止，故无并发竞争 |
| P3-3 | P3 | **公开地理接口 `GET /api/geo/search` 与 `GET /api/geo/reverse` 无认证**（设计为未登录也可用），仅按 IP 内存限流 40 次/分钟，`hits.size>2000` 时整体清空可被用于重置计数；地图搜索参数经 `geoService` 处理，未发现 SSRF/任意 URL 代理。 | `server/src/routes/geo.js:15-62` | **接受（低风险）**，未改；限流为轻量防滥用，非安全边界；如需更强可在网关层限流 |
| P3-4 | P3 | **CSP 与媒体 URL 硬编码生产域名 `https://familyvault.app.workbuddy.host`**：以独立域名自建部署且媒体使用独立源时，需同步调整 `csp.js` 的 `img-src`/`media-src`/`connect-src`；同源部署（默认）不受影响。属可用性限制而非安全缺陷（fail-closed）。 | `server/src/config/csp.js:126-135` | **接受（已文档化的部署限制）**，未改 |
| P3-5 | P3 | **两层测试跳过项**：本地 Windows 下 2 个服务端测试因平台条件跳过（POSIX `O_NOFOLLOW` 符号链接阻断、entrypoint 绕过开关受控）；已在 Linux CI 执行。属测试条件设计而非缺陷。 | `r44-evidence/local-server-test.log` 第 936、972 行、`# skipped 2` | **接受**，未改 |

> 本轮未发现新的 P0/P1 问题。

---

## 3. 已修复问题及证据（PR #2 前 43 阶段已合入分支的修复，本轮复核其代码与测试均在位）

| # | 问题（历史缺陷） | 修复要点 | 交付提交（分支内） | 本轮复核证据 / 对应测试 |
| --- | --- | --- | --- | --- |
| 1 | 跨家庭数据污染/家庭切换泄漏（切换期间在途写请求、旧家庭数据渲染） | 服务端 `req.familyId` 只来自 membership；`expectedFamilyId` 一致性校验 409；`version` 乐观并发；客户端切换屏障 + 归档 + epoch 守卫 + `clearMediaCache` + 移除 `keep-alive` | `467cc87`、`66f2122`、`e7084f3`、`75516c4`、`a90dfca`、`4f111ce`、`653068d`、`3269e89`、`30d0d95`、`b1aa483` | `server/tests/family-data.test.mjs`、`data-guard.test.mjs`、`client/tests/family-scope.test.mjs`、`session-isolation*.test.mjs`、`sync-api-integrity-r38.test.mjs`、e2e `session-isolation-r37/r38`；本地执行通过；CI 通过 |
| 2 | 归档恢复破坏原家庭成员/owner 失管 | `join`/`restore` 事务化归档，不删除旧数据；`ensureFamilyOwner` 继任；恢复角色按归档并支持"原 owner 恢复重新获得 owner" | `75516c4`、`7d9cb09`、`5b7c140`、`3c95a62`、`9d9e3fd` | `server/tests/family-join.test.mjs`（P1-1 多个用例）、`media-switch-compat`、`media-archive`；本地执行通过 |
| 3 | 写盘失败返回成功导致内存/磁盘不一致 | `runPersistedMutation`：degraded 拒写、写前快照、失败回滚内存并 503 `persistence-failed`、回滚失败进入只读 degraded；健康检查 200 仅当 `healthy && !degraded` | `c422000`、`e8dbc7f`、`29220ff` 及后续阶段 | `persistence-failure`、`release-persistence-failure`、`persistence-health-r35`；`server/src/models/database.js`（A 档详读） |
| 4 | 数据库损坏/`.bak` 恢复后旧会话仍有效、恢复非持久 | fail-closed 恢复流程（`.recovery-pending` 标记→隔离损坏库→`.bak` 校验→原子替换→目录 fsync）；监听前撤销全部会话并严格落盘；标记清理 `unlink`+父目录 fsync 失败拒绝启动且不回滚撤销 | `e8dbc7f`、`29220ff`、`33bf854`、`bd6b0b8`、`8613560` | `database-backup-recovery`、`recovery-marker-durability`、`recovery-marker-cleanup-durability`、`recovery-marker-edge-cases`、`recovery-session-revocation`、`release-restart-recovery`；Windows NTFS CI job |
| 5 | 媒体文件被覆盖/损坏未发现/符号链接越界/句柄泄漏 | 备份/恢复严格 SHA-256 校验、目标已存在不覆盖（冲突 409）、临时文件+fsync+原子落位、目录链逐级 lstat 拒绝符号链接/junction、幂等分支也要求目录 fsync；历史媒体哈希回填脚本 | `620550e`、`67ad4e9` | `media-durability`、`media-backup`、`media-archive`、`media-integrity`、`media-handle-cleanup-safety`、`media-hash-migration*`、`media-switch-compat`；Windows NTFS 媒体专项 |
| 6 | 媒体访问链接在退出/会话撤销后仍有效 | 媒体 URL 绑定 `familyId/userId/sessionId` HMAC 签名 + 会话校验 + membership 校验 + 媒体行归属校验；响应 `private,no-store`+`nosniff`+SHA-256 头 | `e8dbc7f`、`dbeb3b9` | `auth-session-media-access`、`media-cache-headers`、`media-signature`、`upload-chain-audit`、e2e `media-cache-revocation-e2e` |
| 7 | 登录爆破/限流饱和绕过 | 账号维度 5 次/10 分钟 + 独立 IP 维度 50 次；有界失败表、已阻断键不被淘汰、饱和拒收新键；统一失败文案 | `dbeb3b9` | `login-rate-limit.test.mjs`（A 档核对 `routes/auth.js` 实现） |
| 8 | 首启弱凭证/占位密钥/令牌泄露到日志 | 生产 JWT/MEDIA 强随机校验、MEDIA≠JWT、首启必须显式强 `ADMIN_PASSWORD`（生产≥16 非弱口令）与 `INITIAL_INVITATION_CODE`，日志不输出凭证；`.env.example` 占位值会被门禁拒绝 | `e8dbc7f` 及后续 | `security-config`、`seed-credential-security`、`auth-jwt-hardening-r33`、`node-runtime-version` |
| 9 | CSP 放行内联/动态脚本、样式内联 | 无 `unsafe-inline`/`unsafe-eval`；内联脚本/档案样式精确 SHA-256 白名单 fail-closed；页面内联样式迁移为类/CSS 变量 | `6a1cd4e`、`5bc37f6`、`8fc4afb`、`a80b68c` | `csp-policy-r36`、e2e `session-csp-r36`；`server/src/config/csp.js`（A 档） |
| 10 | Cookie 传输模式的 Origin/CSRF/退出竞态/双凭据冲突 | `__Host-`+Secure+HttpOnly+SameSite=Lax；CSRF 双提交常量时间校验；unsafe 方法强制 Origin+CSRF；both 模式双凭据须同用户同 sid；logout 校验会话标记不匹配不撤销；登录限流；生产启用门禁 | `b358a8f`、`2d4a9ab`、`c0d4d82`、`22b19c0` | `auth-cookie-security-r40`、`auth-transport-r40`、`auth-source-modes-r43`、e2e `cookie-transport-r41`、`csrf-rotation-multitab-r41`、`auth-recovery-cookie-r43`；CI `cookie-e2e-and-migration` |
| 11 | 401 会话竞态、多标签页串会话、退出失败被误判为成功、离线渲染旧家庭数据 | 401 统一清理守卫与登录去重；`installSessionSync` 跨标签页验证/阻断；退出失败跳 `/isolation-failure`；隔离阻断页 + 上传守卫 + 待同步作用域导出 | `22b19c0`、`6a1cd4e`、`a80b68c`、`8fc4afb` | `auth-401-session-race-r39`、`session-sync-r36`、`logout-failure-r36`、`session-isolation-failclosed-r37/r38`、`session-isolation`、e2e `session-isolation-r37/r38`、`pwa-offline-e2e` |
| 12 | Docker 以 root 运行/数据目录权限过宽/无权限门禁 | 运行阶段 `USER familyvault(10001)` + 入口权限门禁 + compose `user/no-new-privileges/cap_drop ALL` + 显式可回滚旧卷迁移 + 默认 UID/GID 与权限校验 | `52da262`、`b27edd8`、`28e8919`、`51bef1b`、`31` 阶段提交 | `docker-path-safety-r32`、`docker-volume-migration-safety`、`docker-shared-volume-r33`、`deployment-single-instance-r35`；CI `docker-deploy-acceptance` |
| 13 | Android 验收桥（只读 Cookie 诊断）可能进入 Release 包 | 源集切换（`acceptanceBridge`/`standardBridge`）+ 仅显式 Gradle 属性启用 + 拒绝环境变量/`-D` 通道 + 配置期与任务图期双重 Release 阻断 + APK/AAB DEX 标记扫描 | `6df90d4` 及 R41 补修 | `android-build-acceptance.test.mjs`、CI `android-build-acceptance`（真实 Release 反证）；`client/android/app/build.gradle`（A 档） |
| 14 | iOS 工程未接入 Capacitor / 验收桥无编译隔离 | 新增 iOS 工程；验收桥整文件 `#if FV_ACCEPTANCE_COOKIE_BRIDGE` 包裹，仅验收构建由脚本注入条件编译；Release 条件为空 | `0f659bb`、`e9f979b`、`86a4ef5`、`a0447c9`、`5ec6074`、`0e6ff2f`、`c9bc22e` | `ios-cookie-acceptance.test.mjs`、CI `ios-cookie-webview-acceptance`（模拟器 37/37 通过，见 R43 报告）；`Info.plist`/`CapacitorView.swift`（A 档） |
| 15 | Node 18/20 停服、工具链版本漂移 | Node≥24（`.nvmrc`、engines、Docker 24、CI 24/26 矩阵）；overrides 收敛 workbox/nodemon/@capacitor | `4116195` 及后续 | CI `node-runtime-compat (Node 24/26)` 通过；`node-runtime-version.test.mjs` |
| 16 | 依赖告警未处置 | 依赖门禁 + 处置台账（26 条：19 fixed / 7 accepted）+ 7 项 plist 上游复核并明确接受理由 | `78515ef` 等 | 本轮 `npm audit` 0 漏洞、门禁 `ok=true`、上游 `npm view` 复核（第 5 节） |

---

## 4. 未修复问题及原因

见第 2 节 P2-1、P2-2、P2-3 与 P3-1…P3-5。汇总原因分类：

1. **需要架构/产品决策或超出本阶段授权范围**：P2-1（进程级单实例写锁）；P3-1（多 owner 语义，现有测试明确断言为预期，改动会改变既有产品行为与测试契约）；P3-4（自定义域名 CSP）。
2. **需要真实设备/模拟器或生产类环境验证，本阶段不具备**：P2-2（Android API 26 模拟器前台稳定逻辑）；第 6 节全部未验证门禁项。
3. **外部基础设施**：P2-3（GitHub macOS runner 未分配）。
4. **低风险、已声明接受**：P3-2（媒体恢复幂等设计）、P3-3（公开地理接口限流）、P3-5（平台条件跳过测试）。

> 本轮未对仓库代码做任何行为性修改；未新增测试、未删除测试、未调整门禁、未改动依赖处置台账。按任务书"发现问题先形成证据，再进行针对性修复"：P2-2 相关证据已保留（日志、job 清单），但因无法在本机真实模拟器验证修复效果，选择不修改验收脚本，避免以未经验证的改动削弱验收强度。

---

## 5. 依赖安全风险（任务三：7 项 plist High 告警复核）

### 5.1 告警本体

- 公告：`GHSA-rwwr-mcmf-whxp`（Severity: High）— `plist` 包在解析恶意 plist 时的无界递归（受影响 `< 5.0.1`）。
- 实际依赖来源（`npm ls plist --all`，本轮实测）：

```
@capacitor/assets@4.0.0 (overridden -> 4.0.0)
└─ @trapezedev/project@7.1.13
   └─ plist@3.1.1  (同时依赖 xcode@4.0.0)
@capacitor/cli@9.2.0
├─ native-run@2.1.0
│  └─ plist@3.1.1
├─ plist@3.1.1
└─ xcode@4.0.0
   └─ simple-plist@1.3.1
      └─ plist@3.1.1
```

### 5.2 依赖属性区分

| 记录 | 来源链路 | 依赖类型 | 是否进入运行镜像 | 本轮复核 |
| --- | --- | --- | --- | --- |
| `plist@3.1.1` | 上述三条链最终解析版本 | 开发/构建工具链（devDependencies 的 `@capacitor/cli`、`@capacitor/assets` 间接依赖） | **否**（`Dockerfile` 运行阶段 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts`，服务端生产闭包 packages=107、不含客户端/移动端工具链） | accepted 维持 |
| `simple-plist@1.3.1` | `xcode@4.0.0 → simple-plist@1.3.1` | 同上（构建工具链） | 否 | accepted 维持 |
| `xcode@4.0.0` | `@capacitor/cli@9.2.0`、`@trapezedev/project@7.1.13` | 同上 | 否 | accepted 维持 |
| `native-run@2.1.0` | `@capacitor/cli@9.2.0 → native-run` | 同上（`cap run` 工具） | 否 | accepted 维持 |
| `@capacitor/cli@9.2.0` | `client` devDependencies | 同上 | 否 | accepted 维持 |
| `@capacitor/assets@4.0.0` | `client` devDependencies（图标/启动图生成） | 同上 | 否 | accepted 维持 |
| `@trapezedev/project@7.1.13` | `@capacitor/assets → @trapezedev/project` | 同上 | 否 | accepted 维持 |

### 5.3 上游修复版本核对（本机 `npm view` 实测，2026-12-26/28）

| 包 | 本地已安装 | `npm view` 最新版本 | 上游是否提供兼容修复版本 | 升级兼容性结论 |
| --- | --- | --- | --- | --- |
| `plist` | 3.1.1 | 6.0.2（`"type":"module"`，engines `node>=18`）；5.0.1 亦为 ESM | **否**（3.x 范围内无 ≥5.0.1 的修复版本；5.0.1+ 为 ESM-only 且为破坏性主版本变更） | 不可将 ESM-only 主版本强塞进 CommonJS 调用链（`native-run`/`xcode`/`@trapezedev/project` 均按 `plist` `^3.x` 的 CJS API 使用），强行 override 会破坏 Capacitor CLI/Android 工程生成/iOS 工程依赖安装；项目规则禁止强制覆盖且不得把 accepted 改 fixed，故**维持 accepted** |
| `simple-plist` | 1.3.1 | 1.3.1（未升级） | 否（其声明依赖 `plist ^3.0.5`） | 无兼容修复路径；维持 accepted |
| `xcode` | 4.0.0 | 4.0.0（未升级） | 否（依赖 `simple-plist ^1.3.1`） | 同上 |
| `native-run` | 2.1.0 | 2.1.0（未升级） | 否（依赖 `plist ^3.1.0`） | 同上 |
| `@capacitor/cli` | 9.2.0 | 9.2.1（仍声明 `plist ^3.1.0`、`xcode ^4.0.0`） | 否（补丁版本未切换解析库） | 升级到 9.2.1 不消除告警；维持 9.2.0（项目 overrides 统一 Capacitor 9.2.0） |
| `@capacitor/assets` | 4.0.0 | 4.0.0（未升级） | 否（依赖 `@trapezedev/project ^7.0.10`） | 同上 |
| `@trapezedev/project` | 7.1.13 | 7.1.13（未升级） | 否（依赖 `plist ^3.0.4`、`xcode ^4.0.0`） | 同上 |

### 5.4 风险接受理由（保持 accepted 的结论）

1. **攻击面**：`plist` 仅在开发者本机/CI 执行 Capacitor CLI（`cap sync`/`cap build`/图标生成）解析工程 plist 时使用；输入为项目自身受控的 plist 文件，不解析终端用户或网络输入。
2. **不进入生产**：运行镜像仅安装 server 生产依赖（`--omit=dev`，workspace 限定 server，`--ignore-scripts`），`npm audit` 0 漏洞，服务端闭包 critical=0/high=0/installScripts=0。
3. **无兼容修复**：上游各依赖链仍锁定 `plist ^3.x`（CJS），修复版本 5.0.1+ 为 ESM-only 破坏性升级；强制 override 会破坏 Android/iOS 工程生成与 CI 构建，违反"不能安全升级的不得强制覆盖、不得把 accepted 改为 fixed"的约束。
4. **残余风险与缓解**：仅当 CI 或开发者被诱导解析恶意 plist 时可能触发无界递归（拒绝服务/调用栈溢出）；缓解为仅构建受信任仓库内容、CI 使用只读 token、不解析外部提供的 plist。`docs/security/PLIST_DEPENDENCY_ASSESSMENT_STAGE35.md` 与 `dependency-dispositions.json` 保持 `accepted` 一致，本轮未改动任何状态字段。

### 5.5 本轮依赖门禁输出

- `npm audit --json`：`vulnerabilities.total = 0`（`r44-evidence/npm-audit-root.json`）。
- `node scripts/dependency-security-gate.mjs`：`GATE_RESULT {"ok":true,"errors":0,"warnings":0}`；server 生产闭包 `packages=107 installScripts=0 critical=0 high=0`；处置记录 `total=26 fixed=19 mitigated=0 accepted=7`。

---

## 6. 跨平台发布门禁清单（任务五：没有实际证据的项目一律标记未验证）

| # | 门禁项 | 当前状态 | 已有证据 | 缺失证据 / 门禁要求 |
| --- | --- | --- | --- | --- |
| G1 | **iOS 真机** | **未验证** | 仅 iOS 模拟器（`ios-cookie-webview-acceptance` 37/37、`physicalDevice.verified=false`，见 R43 报告） | 需在真实 iPhone（至少 iOS 16 与当前最新 iOS 各一台）完成安装、登录、Cookie 生命周期、录音/上传、离线恢复证据 |
| G2 | **iOS 16** | **未验证** | CI runner 无 iOS 16 运行时（`ios16RuntimeAvailable=false`、`ios16Verified=false`、`ios16Status=runtime-unavailable-on-runner`） | 需 iOS 16 真机或可用 iOS 16 模拟器 runtime 的完整 Cookie/WKWebView 验收 |
| G3 | **Android 实体设备** | **未验证** | 仅模拟器 API 26/34/36（`physicalDevice.verified=false`）；API 26 `record-upload` 反复出现模拟器前台 flake（P2-2） | 需至少一台实体 Android 设备（建议覆盖 API 26 低端机与 API 34/36 主流机）安装正式包完成登录、Cookie 持久化、权限/录音/文件选择/上传、离线恢复 |
| G4 | **原生 Safari** | **未验证** | 仅 Playwright WebKit（桌面 macOS WebKit）与 Chromium；WebKit 不等同原生 Safari（iOS/macOS Safari 的 ITP、Cookie 分区、`__Host-` 行为与存储清理策略不同） | 需在真实 macOS Safari 与 iOS Safari 上验证登录、Cookie（`__Host-`+Secure+HttpOnly+SameSite=Lax）、CSRF、退出与多标签页 |
| G5 | **本地打包资源模式** | **未验证** | 验收均使用 `CAPACITOR_SERVER_URL` 远程/本地开发服务；R43 报告明确 `sourceModes.bundledLocalMode.tested=false` | 需在无远程 URL 覆盖的正式配置（本地 `dist` 打包进 App）下完成 Android/iOS 真机安装与 Cookie/离线/PWA 验证 |
| G6 | **Cookie 长期持久化** | **未验证** | 仅有短周期模拟器/模拟时钟验收；无 7 天会话期与系统杀进程/重启/低电量清理后的长期保持证据 | 需真机跨天（≥7 天，覆盖 Max-Age 604800 到期与滚动续期预期）观察会话保持与过期后正常回登录页 |
| G7 | **客户端版本覆盖率** | **未完成** | 无灰度发布记录、无客户端版本分布/兼容矩阵统计 | 需发布前确定最低客户端版本（当前 Capacitor 9.2.0 打包版本）与旧版本并存策略，统计覆盖率并确保旧版本在 `bearer`/`both`/`cookie` 过渡期均可正常使用 |
| G8 | **生产灰度监控** | **未完成** | 无生产灰度计划、监控指标/告警阈值/回滚触发条件 | 需预发/灰度环境部署（先 `bearer`，再 `both`，最后 `cookie`），配置 `/api/health`、401/403/409/503 比例、登录失败率、持久化失败、媒体校验失败监控与告警 |
| G9 | **Cookie 回滚演练** | **未完成（仅隔离演练）** | 仅有 `scripts/migration-rollback-drill-r41.mjs` 在临时目录/HTTPS 测试服务的隔离演练（CI `cookie-e2e-and-migration` 通过）；未在生产类环境执行 | 需在预发完成 `cookie → bearer` 回滚演练：确认旧客户端兼容、会话不泄露、撤销/清理正确、回滚窗口与责任人 |

> 发布模式门禁结论：当前生产默认 `AUTH_TRANSPORT=bearer`；`cookie`/`both` 在生产必须显式 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true` 且 `AUTH_COOKIE_SECURE=true` 才能启用。在 G1–G9 全部取得证据前，**不启用生产 Cookie-only / both 模式**。

---

## 7. 数据安全与恢复能力评估（任务二逐项）

| 审计项 | 服务端强制点（不依赖前端隐藏按钮） | 评估结论 | 证据/测试 |
| --- | --- | --- | --- |
| 跨家庭数据读取和写入 | `/api/data` 全部经 `requireAuth`+`requireFamily`，`req.familyId` 只来自 `family_memberships`；请求体 `expectedFamilyId` 仅作一致性校验（不一致 409）；`family_data` 按 `(family_id, data_key)` 唯一 | **通过（A 档代码 + 测试）** | `routes/data.js`、`services/familyData.js`、`dataGuard.js`；`family-data`、`data-guard`、`tests/boundary` |
| 家庭切换过程中的在途请求 | 客户端切换屏障（`beginSwitch`/`endSwitch`）+ `uploadGuard(epoch,token,familyId)` + 归档后清作用域；服务端以 membership 为准，切换后旧 token 的 `expectedFamilyId` 与新 membership 不一致即 409 | **通过（客户端编排 A 档 + 服务端强制 A 档）；真机弱网未单独实测** | `familySwitch.js`、`storage.js`、`routes/data.js`、`familyData.js`；`client/tests/family-scope`、`session-isolation*`、`sync-api-integrity-r38`、e2e `session-isolation-r37/r38` |
| 账号切换和退出登录 | logout：Bearer 撤销当前会话；Cookie 需 CSRF+Origin；both 双凭据须一致否则 401 不撤销；`X-Session-Tag` 不匹配返回 `sessionChanged:true, revoked:false` 且不清 Cookie；撤销经 `runPersistedMutation`；客户端清理会话并跳隔离页（失败时） | **通过（A 档）** | `routes/auth.js`、`services/authSessions.js`、`client/src/utils/api.js`/`sessionGuard.js`；`auth-persistence`、`auth-cookie-security-r40`、`logout-failure-r36`、`auth-recovery-cookie-r43` |
| 归档与恢复权限 | 归档查询按 `id + user_id`；`confirmArchive` 必填；仅本人归档可恢复；恢复后离开当前家庭仅删本人 membership；媒体备份/恢复 SHA-256 校验且不覆盖 | **通过（A 档）** | `routes/family.js`、`services/familyJoin.js`、`mediaIntegrity.js`；`family-join`、`media-switch-compat`、`media-archive` |
| 家庭 owner 继任 | owner 离开时 `ensureFamilyOwner` 按 `(joined_at,id)` 提升最早成员；无成员时保留家庭与数据返回 null；恢复时无 owner 由恢复者兜底；改名/轮换邀请码仅 owner | **通过（A 档）；多 owner 为既有预期设计（P3-1）** | `familyJoin.js:106-124`、`:414-420`；`family-join`（P1-1 用例） |
| 数据版本冲突 | 写入必须带 `baseVersion`；与当前版本不一致或缺失 → 409 `version-mismatch`/`missing-base-version`；无 `baseVersion` 不允许覆盖写；版本号单调生成（时间戳 36 进制 + 随机） | **通过（A 档）** | `familyData.js`、`routes/data.js`、`dataGuard.js`；`family-data`、`data-guard`、`sync-api-contract-r38` |
| 失败写盘后的内存与磁盘一致性 | `runPersistedMutation`：degraded 直接拒绝；写前整库快照；保存失败回滚内存并返回 503 `persistence-failed`（`restored` 标记）；回滚失败进入 degraded 只读；健康检查 503 | **通过（A 档）** | `database.js:970-1130` 等；`persistence-failure`、`release-persistence-failure`、`persistence-health-r35` |
| 图片及媒体文件的家庭归属 | `media_files.family_id NOT NULL`；上传登记绑定 membership 家庭；签名 URL 绑定 filename+familyId+userId+sessionId；取文件/删除/备份/恢复/签名字符串均按家庭与 membership 校验；跨家庭 403/404 | **通过（A 档）** | `routes/upload.js`、`services/mediaAccess.js`、`mediaFiles.js`、`mediaIntegrity.js`；`upload-chain-audit`、`auth-session-media-access`、`media-signature`、`media-backup`、`media-archive` |
| 备份与恢复过程中的数据完整性 | 媒体：临时文件+fsync+哈希校验+原子落位、目标已存在不覆盖（冲突 409）、备份与恢复均校验 SHA-256、目录链拒绝符号链接、幂等分支强制目录 fsync；数据库：`.bak` 轮换 + 恢复标记严格持久化 + 恢复后撤销全部会话 + 标记清理 fail-closed | **通过（A 档）；真实断电未实测** | `mediaIntegrity.js`、`durableDirectorySync.js`、`database.js`；`media-durability`、`media-backup`、`media-archive`、`database-backup-recovery`、`recovery-marker-*`、`recovery-session-revocation`、Windows NTFS CI |

---

## 8. 正式发布前必须完成的工作（发布阻断清单）

1. **最新 HEAD 的完整 CI 全绿**（不可仅靠重跑掩盖首次失败；首次失败记录与原因必须随发布记录保留）：
   - 根目录测试、服务端测试、客户端测试、依赖安全门禁、Release 验收桥扫描（`android-build-acceptance`）；
   - Android API 26/34/36（`android-emulator-acceptance` 与 `android-cookie-webview-acceptance`）；
   - iOS WKWebView（`ios-cookie-webview-acceptance`，模拟器为最低要求）；
   - Windows/macOS 浏览器（chromium + macOS webkit）；
   - Docker（`docker-deploy-acceptance`）；
   - Windows NTFS（`windows-ntfs-recovery`）；
   - Node 24/26（`node-runtime-compat`）。
   - 代码树 `80a212b`（与 `292c0cc`、`ceb61bb` 仅 `docs/security` 文档差异）的 Run `52271733135` 经 attempt 1–4（前 3 次因 macOS runner 未分配导致 iOS 模拟器 job cancelled，见 P2-3）最终 **success**（18 success + 1 skipped；API 26/34/36、Android Cookie WebView 3 档、iOS 模拟器 37/37、Windows/macOS 浏览器、Docker、NTFS、Node 24/26、依赖门禁、Release 验收桥扫描均实际执行并通过）。**本项已达成**（首次失败与取消记录保留于附录 B）；本报告文档提交后的最终 HEAD 运行记录见 PR #2 交付评论。
2. **跨平台发布门禁 G1–G9 取得实际证据**（第 6 节）：iPhone 真机、iOS 16、Android 实体设备、原生 Safari、本地打包资源模式、Cookie 长期持久化（≥7 天）、客户端版本覆盖率、生产灰度监控、Cookie 回滚演练；缺一项不得启用生产 Cookie-only/both。
3. **运维确认单实例部署边界（P2-1）**：生产编排保证同一 `database.sqlite` 只有单一写进程（禁止 `--scale N>1`、K8s `replicas>1`、多主机共享卷、滚动更新期间新旧进程并发写）；恢复流程按运行手册执行（`.bak` 自动恢复会导致全部会话撤销并要求重新登录；目录 fsync 不支持时拒绝启动）。
4. **密钥与首启凭证流程**：生产 `JWT_SECRET` 与 `MEDIA_SECRET` 各自独立强随机（≥32 字节 hex，不同值）；首次初始化由密钥管理注入 `ADMIN_PASSWORD`（≥16 位非弱口令）与 `INITIAL_INVITATION_CODE`；不在日志/工单中留存。
5. **生产配置核对**：`AUTH_TRANSPORT=bearer`（默认）；`AUTH_COOKIE_SECURE=true`（若启用 Cookie）；`TRUST_PROXY` 仅按真实反代跳数/IP 配置（禁止 true/*）；生产未配 `ALLOWED_HOSTS` 时媒体公网来源拒绝；`PUBLIC_BASE_URL` 生产须 https。
6. **依赖告警复核归档**：7 项 `plist` High 维持 `accepted`（不得改 `fixed`），发布记录附上游版本核对（第 5 节）与"仅 dev/构建工具链、不进入运行镜像"证据。
7. **发布与回滚预案**：按运行手册完成备份/恢复演练（含媒体归档与数据库 `.bak` 恢复后全会话撤销）、灰度监控指标与触发阈值（`/api/health`、401/403/409/503 比例、登录失败率、持久化失败、媒体校验失败）、Cookie 模式启用/回滚步骤与责任人。
8. **CI 稳定性改进（P2-2/P2-3）**：在具备 Android 模拟器与 macOS runner 的环境里修复 `android-emulator-acceptance` API 26 前台稳定逻辑并验证不降低断言强度；对 macOS runner 排队问题建立重试与告警。

---

## 9. PR #2 是否具备进入最终验收的条件

**结论：具备进入"最终验收"阶段的条件；不具备直接合并、正式发布或开启生产 Cookie 模式的条件。**

依据：

1. **代码与安全审计维度**：
   - 229/229 个变更文件已逐一登记（第 1 节），其中 52 个核心文件 A 档详读、31 个 B 档抽查、146 个 C 档仅自动化覆盖/登记（明确不标"通过"）。
   - 未发现未修复的 P0/P1；第 7 节 9 项核心数据安全全部有服务端强制校验与自动化测试证据。
   - 依赖门禁通过（`npm audit` 0，门禁 `ok=true`，7 项 plist 维持 accepted 并附上游无兼容修复的证据）。
   - 运行环境审计（附录 A）：非 root、权限门禁、健康检查、恢复 fail-closed、无危险默认值均通过；仅单实例约束无技术强制（P2-1，已声明并由编排/运维保证）。
2. **CI 回归维度**：
   - 同一代码树（`292c0cc`、`ceb61bb`、`80a212b`，仅 `docs/security` 文档差异）的 Run `52271733135`（`80a212b`）attempt 4 最终 **success**（18 success + 1 skipped）：iOS 模拟器 37/37、Android API 26/34/36、Android Cookie WebView API 26/34/36、Windows/macOS Chromium 与 macOS WebKit、Docker、Windows NTFS、Node 24/26、依赖安全门禁、Release 验收桥扫描均实际执行并通过；"最新代码完整 CI 通过"已达成。
   - 首次失败/取消记录未以重跑掩盖：Run `52267269018` attempt 1 的 API 26 flake（P2-2）与 3 个 macOS/iOS job cancelled、Run `52271733135` attempt 1–3 的 macOS runner 排队取消（P2-3）均已登记（附录 B）；CI 稳定性问题需在发布流程中通过重试与人工确认兜底。
3. **仍不满足直接发布/合并条件的阻断项**：
   - 跨平台发布门禁 G1–G9 均无真机/生产类环境实证（第 6 节），其中 G1–G6 为产品在 iOS 真机/原生 Safari/实体 Android/本地打包/Cookie 长期持久化上的核心未知项。
   - 生产灰度、客户端版本覆盖率、Cookie 回滚演练尚未执行。
   - 单实例运维边界（P2-1）尚未形成签署的运维确认单。
4. **进入最终验收的准入条件**：第 8 节第 1 项（最新代码树 CI 全绿，完整保留首次失败记录）已达成；据此可进入最终验收阶段开展 G1–G9 真机/预发验收、灰度与回滚演练，并补齐运维确认单；最终验收通过并签署后，方可将 `AUTH_TRANSPORT` 由 `bearer` 逐步过渡到 `both`/`cookie` 或合并 PR #2。

---

## 附录 A：发布运行环境审计（任务四）

| 审计项 | 实际实现 | 结论 | 残余风险 |
| --- | --- | --- | --- |
| Docker 是否始终非 root 运行 | `Dockerfile` 运行阶段创建 `familyvault`（10001）并 `USER familyvault`；`docker-compose.yml` `user: "10001:10001"`；入口先执行权限门禁；`server/src/utils/runtimeDataGate.js` 在 `FAMILYVAULT_ENFORCE_DATA_GATE=1` 时再次校验 UID/GID（root 默认拒绝，除非显式迁移助手开关 + 非服务命令） | **是（A 档）** | `FAMILYVAULT_RUN_AS_ROOT` 迁移助手通道存在但受控（需 `MIGRATION_HELPER=1`+`SKIP_DATA_PERMISSION_CHECK=1`+非服务命令+参数不含 `app`），运维误用可绕过（P3 级） |
| 数据目录权限门禁是否可靠 | `docker-permission-check.mjs`：missing/symlink/非目录/非普通文件/属主/权限（目录 ≥0700、文件 ≥0600 拒绝）；不修改任何文件、不降级 root；`docker-entrypoint.sh` 默认每次启动执行 | **可靠（B+ 档：1–140 行逐行，遍历段抽查）** | 遍历段实现未逐行；被 `docker-volume-migrate` 的严格双标记跳过，但该入口仅用于迁移助手而非服务启动 |
| 是否存在多实例错误部署风险 | 无技术层写锁/互斥；服务端仅打印单实例提示日志；README/运行手册/compose 明确禁止 scale 与多副本；`deployment-single-instance-r35` 仅断言文档/配置声明 | **存在残余风险（P2-1）** | 多进程并发写同一 `database.sqlite` 可互相覆盖主库/`.bak` → 数据丢失或损坏；须由编排（单副本）与运维流程保证 |
| SQLite/sql.js 单实例、单写者限制是否明确 | README、运行手册第 14 节、`docker-compose.yml` 注释、启动日志、`deployment-single-instance-r35` 测试、`.env.example` 均明确声明；Docker 运行阶段单进程 | **已明确声明** | 声明不等于强制，见 P2-1 |
| 数据库持久化失败是否会被健康检查发现 | `saveSnapshotToFile`/`runPersistedMutation` 失败会 `markPersistFailure` → `getPersistenceState().healthy=false/degraded=true`；`GET /api/health` 仅在 `healthy && !degraded` 返回 200，否则 **503**（`Cache-Control: no-store`）；Docker `HEALTHCHECK` 用 `wget /api/health`，非零退出即 `unhealthy`；写请求失败返回 503 并回滚内存 | **会（A 档 + `persistence-health-r35`）** | 失败后不会自动重试恢复（设计为 degraded 只读，需重启/人工处理），监控需对 503 告警 |
| 备份恢复是否有可靠的故障回滚机制 | 数据库：写前快照 + 失败回滚内存 + 503；主库损坏时 `.bak` 校验 + `.recovery-pending` 标记（写+fsync+rename+目录 fsync）+ 隔离损坏库 + 原子替换 + 目录 fsync，任一步失败拒绝启动；恢复后监听前撤销全部会话并严格落盘；标记清理 `unlink`+父目录 fsync 失败拒绝启动且不回滚已落盘撤销（下次启动重试）。媒体：备份/恢复不覆盖不同内容文件、SHA-256 校验、临时文件+fsync+原子落位、目录链拒绝符号链接 | **可靠（A 档 + 故障注入测试 + Windows NTFS CI）** | 真实断电/内核崩溃未实际演练（仅错误注入与目录 fsync 测试）；`saveSnapshotToFile` 默认目录 fsync 为 best-effort（恢复路径与恢复标记使用严格模式） |
| 环境变量和密钥是否存在危险默认值 | 生产 `JWT_SECRET`/`MEDIA_SECRET` 缺失/短于 16/弱值/占位值拒绝启动且两者不得相同；生产 `AUTH_TRANSPORT` 默认 `bearer`，启用 `cookie`/`both` 需显式 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`，`AUTH_COOKIE_SECURE=false` 生产抛错；首启必须显式强 `ADMIN_PASSWORD` 与 `INITIAL_INVITATION_CODE` 且不写日志；`docker-compose.yml` 对密钥使用 `${VAR:?}` 强制；`.env.example` 为占位值（会被门禁拒绝）且 `NODE_ENV=development` | **无危险默认值（A 档）** | 开发模式自动生成随机临时 JWT 与派生 MEDIA 仅限非生产；运维需确保生产 `NODE_ENV=production`（Dockerfile 已设） |

---

## 附录 B：任务七 CI 回归记录（完整保留首次失败，不掩盖）

### B.1 本地回归（Node v22.23.4 / Windows / 隔离临时目录，2026-12-28）

| 项目 | 命令 | 结果 | 日志 |
| --- | --- | --- | --- |
| 根目录测试 | `npm test` | 22 tests / 22 pass / 0 fail，exit 0 | `r44-evidence/local-root-test.log` |
| 服务端测试 | `node --test server/tests/*.test.mjs` | 381 tests / 379 pass / 0 fail / 2 skipped（Linux 专属条件跳过），exit 0 | `r44-evidence/local-server-test.log` |
| 客户端测试 | `node --test client/tests/*.test.mjs` | 104 tests / 104 pass / 0 fail，exit 0 | `r44-evidence/local-client-test.log` |
| 依赖审计 | `npm audit --json` | vulnerabilities total = 0 | `r44-evidence/npm-audit-root.json` |
| 依赖门禁 | `node scripts/dependency-security-gate.mjs` | `GATE_RESULT {"ok":true,"errors":0,"warnings":0}` | 终端输出已记录于本报告第 5.5 节 |

> 说明：本地为 Windows Node 22（低于项目要求 Node≥24），仅用于快速回归；Node 24/26 与 Linux/macOS/Android/iOS/Docker 以 CI 为准。

### B.2 提交 `ceb61bb`（R43 报告文档提交）→ Run `52267269018`（attempt 1，**failure，首次失败记录保留**）

结论：**failure**。19 个 job：14 success、1 failure、3 cancelled、1 skipped。

| Job | 结果 | 时间（UTC） | 说明 |
| --- | --- | --- | --- |
| `build-and-smoke` | success | 09:34:52–09:38:19 | 依赖门禁、根/服务端/客户端测试、构建、浏览器 E2E |
| `windows-ntfs-recovery (Windows NTFS)` | success | 09:34:37–09:36:01 | 真实 NTFS 目录 fsync/恢复标记 |
| `node-runtime-compat (Node 24)` / `(Node 26)` | success | 09:34:43–09:35:45 | 双运行时 |
| `docker-deploy-acceptance` | success | 09:34:42–09:36:55 | 镜像构建/非 root/持久化/密钥门禁 |
| `cookie-e2e-and-migration` | success | 09:34:41–09:37:15 | both/cookie E2E + multipart + SW + CSRF + 迁移回滚演练 |
| `android-build-acceptance` | success | 09:34:42–09:38:56 | 含 Release 验收桥扫描 |
| `android-api24-feasibility` | success | 09:34:45–09:35:46 | API 24 独立工作树可行性 |
| `android-api24-emulator` | skipped | 09:35:46 | 门控（仅可行性通过时执行） |
| `android-emulator-acceptance (API 26)` | **failure** | 09:34:43–09:44:51 | **首次失败**：`record-upload`「无法把应用稳定带到可交互前台（授权后录音前；关闭系统崩溃弹窗 0 次；唤醒/Home 重置尝试 5 次；SystemUI pid=5931；… KeyguardShowing=true mKeyguardGoingAway=false；mCurrentFocus=null；ResumedActivity=MainActivity）」→ 后续 `webview-offline-recovery`、`pwa-offline-cache`、`no-app-crash` 因前置检查失败未执行；`file-chooser`、`back-exit`、`device-settings-restored` 通过；进程 exit code 1。日志：`r44-evidence/run52267269018/api26-fail-attempt1.log` |
| `android-emulator-acceptance (API 34)` / `(API 36)` | success | 09:34:42–09:40:31 | |
| `android-cookie-webview-acceptance (API 26/34/36)` | success ×3 | 09:34:41–09:38:45 | |
| `browser-cookie-cross-platform (windows-latest / chromium)` | success | 09:34:37–09:35:53 | |
| `browser-cookie-cross-platform (macos-latest / chromium)` | **cancelled** | 09:34:35–09:49:37 | 0 steps（macOS runner 未分配），非代码失败 |
| `browser-cookie-cross-platform (macos-latest / webkit)` | **cancelled** | 09:34:35–09:49:37 | 0 steps（同上） |
| `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)` | **cancelled** | 09:34:35–09:49:37 | 0 steps（同上） |

job 清单证据：`r44-evidence/run52267269018-jobs.json`；PR 状态：`r44-evidence/pr2-state.json`。本 Run 为 `ceb61bb`（R43 报告文档提交，代码树与 `292c0cc` 相同）触发的运行；其 3 个 macOS/iOS job 被取消后未在该 Run 上重跑，同一代码树的完整验证由后续 `80a212b` 的 Run `52271733135` 完成（B.4）。

### B.3 同代码树（仅文档差异）上一提交 `292c0cc` → Run `52259641546`（attempt 4，**success**）

- attempt 1–3 同样在 `android-emulator-acceptance (API 26)` `record-upload` 出现"无法把应用稳定带到可交互前台"失败（日志保存在 `r43-evidence/run185/`：`api26-FAIL-attempt1/2/3.log`）；attempt 4 原样重跑 22/22 通过（bytes=9367、audio/webm、integrity ok，`api26-PASS-attempt4.log`）；该 Run 最终 success（19 job = 18 success + 1 skipped），iOS 模拟器 37/37 通过（`ios-simulator-PASS-attempt1.log`）。
- 这证明 API 26 失败为模拟器/SystemUI 前台状态 flake，而非代码回归；但按任务书要求，**首次失败记录不被重跑通过掩盖**，已在本表与 P2-2 中完整登记。

### B.4 提交 `80a212b`（本报告文档提交）→ Run `52271733135`（attempt 1–4，**最终 success**；首次取消记录全部保留）

同一代码树（`80a212b` 仅新增本报告文档；代码/测试/配置/依赖与 `292c0cc`、`ceb61bb` 完全一致）。19 个 job 的最终结果：18 success + 1 skipped（`android-api24-emulator` 门控跳过）。

| Attempt | 触发方式 | 时间（UTC） | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| 1 | push 自动触发 | 10:02:28–10:17:31 | **failure** | 15 success + 1 skipped + **3 cancelled**：`ios-cookie-webview-acceptance`、`browser-cookie-cross-platform (macos-latest / chromium)`、`(macos-latest / webkit)` 均 `steps.length===0`、`runner_name` 为空，入队约 15 分钟后被取消；`android-emulator-acceptance (API 26)` 于 10:02:35–10:08:45 一次通过 |
| 2 | `rerun-failed-jobs` | 10:19:42–10:34:44 | **failure** | 重跑的 3 个 macOS/iOS job 再次全部 cancelled（0 步，10:19:42→10:34:42，入队约 15 分钟） |
| 3 | `rerun-failed-jobs` | 10:36:08–10:51:10 | **failure** | 2 个 macOS 浏览器 job 于 10:41:11 获 runner 并分别于 10:42:00 / 10:42:10 通过；`ios-cookie-webview-acceptance` 仍 cancelled（0 步，10:36:08→10:51:09） |
| 4 | `rerun-failed-jobs` | 11:03:02–11:21:43 | **success** | iOS job 11:03:02 入队、11:13:05 获 runner（GitHub Actions 1000001524）、11:21:42 通过（10 步）；其余 17 success + 1 skipped 保持 |

- iOS 验收结果（attempt 4，`IOS_ACCEPTANCE_RESULT`）：`ok=true`，模拟器 iPhone 17 / iOS 26.5，37/37 检查 pass，`replayStatus=401`，`artifactScan.ok=true (filesScanned=19, hits=[])`；`physicalDeviceVerified=false`、`ios16RuntimeAvailable=false`、`ios16Verified=false`、`ios16Status=runtime-unavailable-on-runner`、`sourceModes.testedSource=remote-https-server-url（隔离等价来源，pageOrigin https://localhost:3101）`、`bundledLocalMode.tested=false`。
- 失败性质：attempt 1–3 均为 GitHub 托管 macOS runner 未分配（0 步、空 runner 名、固定约 15 分钟被取消），与代码无关；按任务书要求全部保留（P2-3）。
- 证据：`r44-evidence/run52271733135.json`、`run52271733135-jobs.json`（attempt 4 全部 job）、`run52271733135-attempt1-jobs.json` / `-attempt2-jobs.json` / `-attempt3-jobs.json` / `-attempt4-jobs.json`、`run52271733135/ios-success-attempt4.log`、`runs-80a212b.json`。

### B.5 本报告文档提交后的最终 HEAD 运行

本报告为纯文档新增（不改代码/测试/门禁/依赖）。其最终提交推送后触发的新 CI 运行编号、各 attempt 的首次失败（若发生）与最终结论，记录于 PR #2 交付评论（与本附录同口径：保留全部失败记录与原因，不以重跑掩盖）。截至本附录定稿，同一代码树的完整 CI 已由 Run `52271733135` attempt 4 达到全绿（18 success + 1 skipped），第 9 节结论据此给出。

---

## 附录 C：本轮证据文件清单（`../r44-evidence/`）

| 文件 | 内容 |
| --- | --- |
| `pr2-files-1.json` / `pr2-files-2.json` / `pr2-files-3.json` / `pr2-files-all.json` | GitHub API PR #2 文件清单（229 条） |
| `diff-name-status.txt` / `diff-numstat.txt` / `list229.txt` | `git diff FETCH_HEAD HEAD` 名称状态、行数统计、1–229 编号清单 |
| `local-root-test.log` / `local-server-test.log` / `local-client-test.log` | 本地三套测试原始输出 |
| `npm-audit-root.json` / `npm-audit-root.err` | `npm audit --json` 原始输出 |
| `runs-ceb61bb.json` / `runs-recent.json` / `pr2-state.json` | Run 列表与 PR #2 状态 |
| `run52267269018-jobs.json` | Run `52267269018` 全部 19 个 job 结果与步骤 |
| `run52267269018/api26-fail-attempt1.log` | API 26 首次失败完整日志（864 行） |
| `runs-80a212b.json` / `run52271733135.json` | `80a212b` 触发运行列表与 Run `52271733135` 状态（attempt 1–4） |
| `run52271733135-jobs.json` / `run52271733135-attempt1..4-jobs.json` | Run `52271733135` 各 attempt 全部 job 结果（attempt 1–3 的 macOS/iOS cancelled 记录） |
| `run52271733135/ios-success-attempt4.log` | iOS 模拟器验收 attempt 4 通过日志（含 `IOS_ACCEPTANCE_RESULT` 37/37） |
| `r43-evidence/run185/`（上一阶段保留） | Run `52259641546` 各 attempt 日志（API 26 FAIL×3 / PASS、iOS PASS） |
