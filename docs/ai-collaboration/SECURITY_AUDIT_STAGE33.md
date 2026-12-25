# FamilyVault 第三十三阶段安全审计（认证安全收尾与残余风险专项整改）

审计基线：`91c306162e9f3d1f3671579386e0efd5806bda79`（第三十二阶段通过 HEAD，PR #2 分支 `fix/family-switch-data-leak`）。
范围：JWT 算法与签名验证加固、认证/会话/媒体访问边界复核、同 UID 共享卷与并发迁移风险、依赖安全告警逐项复核（7 项 `plist` High 与 1 项 `axios` Moderate）。

状态图例：**已修复**（本阶段改动，待 CI 与独立复核）/ **已验证**（代码与测试确认）/ **仍然存在**（残余风险，已给出缓解）/ **暂时无法验证**（需生产或外部环境确认）。
本阶段未更换数据库或认证架构，未引入 Redis 等新服务，未删除既有测试，未改动或放宽任何既有安全断言，未修改 `main`，未合并 PR。

## 一、执行前状态复核

- PR #2 为 open、未合并；分支 HEAD 为 `91c306162e9f3d1f3671579386e0efd5806bda79`，对应 CI Run `51489605211` 结论 success。
- `main` 在本阶段开始前已前进至 `bee2855532c630ecfc8e071cfac48dffe76e1e4c`（合入 PR #3–#5：文档、`tests/` 根级测试、`package.json` 的 `test` 脚本、`docs/EVIDENCE.md` 等 6 个文件，均未涉及认证、媒体访问或迁移代码）。本阶段提交仍只作用于 PR #2 分支，不改动 `main`。
- 基线依赖审计回放：`npm audit` 报告 1 项 moderate `axios`（影响范围 `1.0.0 - 1.21.1`，公告 `GHSA-26pv-57r2-4g6r`），锁文件解析为 `axios@1.21.0`，`server` 与 `client` 均声明 `^1.6.7`；服务端生产依赖闭包受影响（`server/src/services/aiService.js` 在运行期加载 `axios`）。
- 第三十二阶段遗留发现 F11（`jwt.verify` 未显式固定 `algorithms`，P3）在本阶段按任务书升级为认证安全收尾项并修复。

## 二、JWT 算法与签名验证加固（F11，已修复）

### 2.1 原始原因

1. **验证端未固定算法**：`jwt.verify(token, secret)` 未传入 `algorithms`。`jsonwebtoken@9.0.2` 对字符串密钥虽仅接受 HMAC 家族并拒绝 `alg:none`，但仍按令牌头 `alg` 在 HS256/HS384/HS512 之间选择验证算法，缺少显式白名单，属于算法混淆的防御纵深缺口。
2. **签发端未显式声明算法与声明约束**：`jwt.sign(payload, secret, { expiresIn })` 依赖库默认算法；令牌不含 `issuer`/`audience`，验证端也未校验，令牌缺少来源与受众约束。
3. **载荷结构校验不足**：验证后仅按 `Number(payload.sub)` 查找用户，未校验 `sub` 为正整数、`sid` 为服务端会话 ID 格式（64 位小写十六进制）、`exp`/`iat` 为有限数值。

### 2.2 修复方式（`server/src/routes/auth.js`）

| 位置 | 变更 |
|---|---|
| 常量导出 | `TOKEN_ALGORITHM='HS256'`、`TOKEN_TTL='7d'`、`TOKEN_TTL_SECONDS=7*86400`、`TOKEN_ISSUER='familyvault'`、`TOKEN_AUDIENCE='familyvault-api'` |
| `signAuthToken(user, sessionId)`（新增导出，替换原内联签发） | 校验用户 ID 为正整数、`sessionId` 满足会话 ID 格式；`jwt.sign` 显式传入 `algorithm:'HS256'`、`expiresIn:'7d'`、`issuer`、`audience`；载荷保持 `{ sub, username, role, sid }`，不新增前端依赖字段，保持客户端登录兼容 |
| `verifyAuthToken(token)`（新增导出） | 空/非字符串返回 `{ok:false,reason:'missing'}`；`jwt.verify` 显式传入 `algorithms:['HS256']`、`issuer`、`audience`，`TokenExpiredError` 归类 `expired`，其余异常（错误签名、HS384/HS512、`alg:none`、畸形/截断/篡改令牌、错误签发者/受众）归类 `invalid`；验证后校验 `payload` 为普通对象、`sub` 匹配 `/^[1-9]\d{0,15}$/` 且为安全整数、`sid` 匹配会话 ID 格式（否则 `invalid-sid`）、`exp`/`iat` 有限 |
| `createAuthGuard` | 统一走 `verifyAuthToken`，失败返回 401（保留既有「登录已过期，请重新登录」/「登录已失效，请重新登录」消息以兼容既有客户端与测试）；验证通过后必须通过 `getAuthSession(db, sid, {userId})` 校验服务端会话存在、未撤销、未过期且属于该用户，否则 401（401 后不进入业务路由） |
| `POST /api/auth/logout` | 同样经 `verifyAuthToken` 解析 `sid`，无效令牌幂等返回 `{success:true,revoked:false}`；有效令牌撤销当前会话并持久化，写盘失败返回 503 `persistence-failed` |

### 2.3 密钥配置与轮换

- `getJwtSecret()` 逻辑保持不变：生产环境缺失或弱密钥（长度不足/低熵）拒绝启动；开发环境使用进程内临时随机密钥；密钥不写入日志。
- 密钥轮换：进程更换 `JWT_SECRET` 后，旧密钥签发令牌因验签失败返回 401；重新登录签发新令牌可正常访问；旧令牌仍被拒绝（测试覆盖）。

### 2.4 测试证据

新增 `server/tests/auth-jwt-hardening-r33.test.mjs`（6 个用例，全部通过）：

| 用例 | 覆盖断言 |
|---|---|
| JWT 显式使用 HS256 与 iss/aud/exp/iat/sid，正常登录与受保护接口成功 | 解码头部断言 `alg=HS256`；载荷 `iss=familyvault`、`aud=familyvault-api`、`sid` 为 64 位十六进制、`exp-iat=TOKEN_TTL_SECONDS`、`sub` 对应用户；`verifyAuthToken` 返回 ok；Bearer 与 `X-Auth-Token` 访问 `/api/auth/me` 200；`PUT/GET /api/data/*` 200 |
| JWT 算法混淆/无签名/错误签名/过期/缺失声明全部 401 | 错误签名、HS384、HS512、`alg:none`（空签名与伪造签名）、过期令牌、缺失/非法 `sid`（缺失、大写、63 位）、缺失 `exp`、错误 `issuer`、错误 `audience`、非法 `sub`（`0`）逐项断言 `verifyAuthToken` 拒绝原因与 `/api/auth/me` 401；篡改令牌段、无令牌、非 JWT 字符串、截断令牌 401；有效令牌仍 200 |
| JWT 密钥轮换后旧 Token 失效，新密钥签发可正常使用 | 切换 `JWT_SECRET` 后旧令牌 401、重新登录获得新令牌 200、旧令牌仍 401，结束时恢复环境变量 |
| 未登录/跨家庭/家庭切换后数据与媒体访问边界拒绝（fail-closed） | 未登录访问数据 GET/PUT、媒体签名、备份、恢复均 401；另一家庭用户数据视图不含他人数据、跨家庭写入 409 `family-scope-mismatch`；媒体签名 URL 篡改 `f/u/sid/e/s/path` 均 403 `media-link-invalid`；缺参数 403；过期签名 403；另一家庭备份不含他家庭文件；成员关系切换到新家庭后旧媒体链接 403 `media-family-membership-required`、旧数据视图回落为新家庭、旧家庭写入 409 |
| 退出登录撤销会话后旧 Token/旧媒体链接 401，签名不可跨会话复用；备份目录异常明确失败 | 退出后 `revoked=true`；旧令牌访问 `/me` 与 `/api/data` 401；旧媒体链接 401 `media-session-revoked` 且 `Cache-Control: private, no-store`；重新登录后旧链接仍 401、新会话新链接 200；把新链接 `sid` 改为旧会话 ID 后 403；备份目录替换为普通文件时备份/恢复返回 503 `media-backup-failed`/`media-restore-failed` |
| 服务真实重启后会话与撤销状态保持（真实子进程） | 以生产环境变量启动 3 次真实 `startServer(0)` 子进程：第 1 次登录、建家庭、上传媒体；第 2 次重启后旧令牌 `/me` 200、旧媒体 200、退出登录生效；第 3 次重启后旧令牌 401、旧媒体 401 `media-session-revoked`、重新登录后新令牌与新会话新媒体 200 |

同步调整 6 个既有测试（`auth-persistence`、`media-backup`、`media-integrity`、`public-media-origin`、`release-persistence-failure`、`upload-chain-audit`）中手工签发 JWT 的辅助函数，显式补齐 `algorithm:'HS256'`、`issuer`、`audience`，不放宽任何既有断言。

Docker 验收（`scripts/docker-acceptance.mjs` 步骤 6）新增容器内运行时断言：解码登录令牌断言 `alg=HS256`、`iss`/`aud`、`sid` 格式；使用容器同一 `JWT_SECRET` 伪造 HS384 令牌与 `alg:none` 令牌请求 `/api/auth/me`，均断言 401；摘要新增 `jwtHardening` 字段（`algorithmHS256`、`wrongAlgorithmRejected`、`unsignedRejected`）。

## 三、认证、会话与媒体访问边界（已验证）

### 3.1 调用链

| 层 | 位置 | 机制与结论 |
|---|---|---|
| 认证守卫 | `server/src/routes/auth.js` `createAuthGuard` | 无令牌 401；`verifyAuthToken`（固定 HS256 + iss/aud/exp/iat + sid 结构）失败 401；会话表 `getAuthSession` 校验存在/未撤销/未过期/归属用户，失败 401 |
| 数据路由 | `server/src/routes/data.js` | `router.use(requireAuth)`；`requireFamily` 从 `family_memberships` 取当前家庭写入 `req.familyId`；所有 SQL 均带 `family_id` 条件；请求体 `expectedFamilyId` 仅做一致性校验（不一致 409 `family-scope-mismatch`），不授权 |
| 家庭路由 | `server/src/routes/family.js` | `router.use(authRequired)`；加入、归档列表、归档恢复、邀请码轮换均按当前用户与家庭归属校验 |
| 上传与媒体路由 | `server/src/routes/upload.js` | `withFamily` 从成员关系取家庭；`GET /:filename` 不依赖 JWT 头，而由 `authorizeMediaAccess` 校验媒体签名、会话、文件归属与当前家庭成员关系；`GET /sign`、`POST /backup`、`/restore`、`DELETE /:filename` 均要求 `requireAuth + withFamily`；媒体响应统一 `Cache-Control: private, no-store` 与 `Pragma: no-cache`；文件完整性 `inspectMediaFile` 失败返回 409 `media-integrity-failed` |
| 媒体签名 | `server/src/services/mediaAccess.js` | 签名为 HMAC-SHA256（base64url），绑定 `filename:familyId:userId:sessionId:expires`；签名 URL 只含 `sid`，不含完整 JWT；`verifyMediaSignature` 使用 `timingSafeEqual` |
| 媒体访问授权 | `authorizeMediaAccess` | 顺序：签名校验（失败 403 `media-link-invalid`）→ 服务端会话校验（撤销 401 `media-session-revoked`，无效 401 `media-session-invalid`）→ `media_files` 归属校验（家庭与用户，失败 404）→ 当前 `family_memberships` 归属校验（失败 403 `media-family-membership-required`） |

### 3.2 关键判断：媒体 URL 在下载时仍校验权限

结论：**媒体签名 URL 不是「生成时一次性校验」，也不是仅靠前端隐藏**。生成签名时绑定家庭、用户、会话与过期时间；实际 `GET /api/upload/:filename` 下载时重新执行完整校验链（签名、会话有效/未撤销、文件归属、当前家庭成员关系）。因此：

- 未登录（无签名）无法下载；修改任一签名参数 403；跨家庭签名或文件 403/404；退出登录或会话撤销后旧链接 401；家庭切换后旧家庭链接 403。
- 签名 URL 有 1 小时默认 TTL；即便 URL 泄露，也会被会话撤销/过期与成员关系变化阻断。

### 3.3 备份、恢复与失败闭合

- 备份目录异常（如被替换为普通文件）时返回 503 `media-backup-failed`/`media-restore-failed`，不静默成功；备份仅覆盖当前家庭的媒体行并逐一校验大小与 SHA-256，幂等或明确冲突（409），不覆盖不一致备份。
- 恢复按备份 `family_id` 与当前家庭边界处理，不跨越家庭归属；备份中缺失/哈希不符的文件明确失败；备份路径经 `safeBackupPath` 解析后必须位于备份根目录内。
- 媒体上传/媒体写入/恢复经严格持久化与句柄清理路径，既有测试保持通过。

### 3.4 测试证据

除上述 6 个 JWT/边界用例外，既有 `auth-session-media-access`、`security-config`、`recovery-session-revocation` 合并运行通过（合计 64 项通过）；全量本地服务端测试 311 项中 309 通过、2 项 Linux 专属跳过、0 失败。

## 四、同 UID 共享卷与并发写入风险

### 4.1 应用内并发模型（已验证的边界）

- 数据库为 `sql.js` 内存 SQLite，通过 `runPersistedMutation` + `saveSnapshotToFile` 在进程内串行写回；**不支持多进程/多副本同时写入**。本阶段不把单进程 `sql.js` 当作多副本协调方案，未引入 Redis 或更换数据库。
- 服务端未提供跨进程写锁或租约；`docker-compose.yml` 与 RUNBOOK 已声明仅支持单实例单写者，且无重复写者自动检测能力（不宣称具备）。多副本/多写者部署属于不支持的部署方式。
- 同 UID 进程或共享同一卷的其他容器可绕过应用边界修改文件与卷权限；应用无法在内核层阻止这种写入，只能检测部分不一致并明确失败，或通过部署独占卷/最小权限规避。

### 4.2 迁移、备份与并发场景的检测与拒绝（已验证 + 新增测试）

新增 `server/tests/docker-shared-volume-r33.test.mjs`（2 个用例，全部通过）：

| 场景 | 现有实现行为 | 测试断言 |
|---|---|---|
| 迁移期间数据卷文件被共享写者并发修改（在 `ownership-applied` 检查点注入写入） | 所有权修改后重新 `inventoryTree` 并以归一化清单哈希与迁移前基线比对；不一致抛出「迁移后文件内容哈希与迁移前不一致」，进入失败清理：回滚属主，不提交成功标记，保留备份证据；回滚末尾逐文件校验哈希，被外部改写的内容导致 `rollback-incomplete` 并记录 `hash-mismatch-after-rollback` | 结果 `ok=false`、`status=migration-failed-rollback-incomplete`、错误信息匹配；`verified.durableMarker/hashes/ownership` 为 false；无迁移标记与残留锁；`rollback.status=rollback-incomplete` 且存在 `{phase:'hash', error:'hash-mismatch-after-rollback'}`；属主已恢复目标 UID/GID（0 项不符）；数据库文件未变；保留 1 份备份且含 `MANIFEST.json`/`BACKUP_VERIFIED.json`，备份中 `uploads/a.bin` 为原始内容 |
| 多个迁移任务并发启动（第一个暂停在 `after-backup-verified`，第二个立即启动） | 迁移锁以独占 `O_EXCL('wx')` 创建并 fsync 读回校验；活动锁存在时后续迁移在预检阶段拒绝 | 第一个进程持锁期间第二个返回 `ok=false`、`status=migration-preflight-rejected`、错误信息含「已有活动迁移进程持有锁」；`durableMarker=false`；锁文件内容未被破坏；备份仍为 1 份；第一个恢复后成功 `migration-success`、写入迁移标记、删除锁、属主为 `10001:10001`、数据库未变 |

### 4.3 其他并发窗口的审阅结论

- **备份期间源文件被改**：备份复制前先对数据卷建立含 SHA-256 的清单基线；复制完成后逐文件对备份内容重新计算哈希并与基线比对，任何不一致在修改原始数据卷之前即失败退出；若在备份通过后、所有权修改前被修改，则由 4.2 的迁移后哈希复核捕获。不存在「已备份内容与基线不一致仍继续修改原卷」的路径。
- **哈希复核后、标记提交前的短窗口（仍然存在，P3）**：迁移后哈希复核通过到原子提交成功标记之间存在检查点间隔；同 UID 写者若恰在该窗口再次改写文件内容，迁移仍会提交成功标记（写入的是外部写者的新内容，而非迁移写坏原内容）。这是同 UID/共享卷写者权限边界的一部分，无法由应用内轮询消除；缓解为迁移前停止服务、独占数据卷、迁移后核对备份哈希与业务抽检。
- **迁移与服务并行（部署要求）**：服务进程不与迁移锁协调；迁移必须在服务停止后执行（`docker compose down` 后显式迁移再启动），严禁服务运行期间迁移，否则服务内存库写回可能与迁移并发覆盖 `database.sqlite`。
- **数据卷与备份卷权限边界（部署要求，非应用可解决）**：数据卷与备份卷必须为独立挂载源，仅迁移辅助容器与运行容器挂载数据卷且不同时运行；卷目录权限保持 `0750`/文件 `0640`、属主 `10001:10001`；不共享宿主机目录挂载，不将数据卷挂载到无关容器；生产禁止 `privileged`、`docker.sock` 与额外 capability；迁移前后由运维确认无其他容器挂载同一卷（RUNBOOK 第 26 节）。

## 五、依赖安全告警逐项复核

### 5.1 axios（Moderate，已修复）

| 项目 | 内容 |
|---|---|
| 公告 | `GHSA-26pv-57r2-4g6r`，影响 `axios 1.0.0 - 1.21.1`，严重级别 moderate |
| 依赖来源 | `server` 直接依赖（`server/src/services/aiService.js` 运行期加载，进入 server 生产依赖闭包）与 `client` 直接依赖（Vite 打包的前端依赖） |
| 修复前状态 | 声明 `^1.6.7`，锁文件解析 `axios@1.21.0`；依赖门禁输出 1 条 WARN（服务端生产依赖 Moderate 漏洞） |
| 修复方式 | `npm install axios@^1.23.0 --workspace=server --workspace=client`；`server/package.json`、`client/package.json` 声明改为 `^1.23.0`；`package-lock.json` 中 `node_modules/axios` 更新为 `1.23.0`（唯一提升副本，server/client 共用），移除 `1.23.0` 已不再依赖的 `proxy-from-env`；恢复 lock 中被本机 npm 版本剥离的可选平台包 `libc` 字段，未引入其他依赖版本变化 |
| 验证 | `npm ls axios`：client 与 server 均为 `axios@1.23.0`（dedupe）；`npm audit --json` 全部范围 `total=0`；`npm audit --omit=dev` `total=0`；`node scripts/dependency-security-gate.mjs`：`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；依赖门禁与升级回归测试 24/24 通过；本地服务端全量 311 项（309 通过、2 跳过、0 失败）、客户端 37 项全部通过 |
| 处置状态 | 已修复（当前审计不再报告；无 override） |

### 5.2 7 项 `plist` 工具链 High（逐项复核，维持 accepted）

公告 `GHSA-rwwr-mcmf-whxp`（`plist <5.0.1` 二进制属性列表解析器不受控递归，High）。2026-12-24 复核时的实际安装树与上游最新版本声明：

| 告警项（包） | 实际安装版本 | 依赖来源路径 | 范围归属 | 上游最新版本及 `plist` 声明 | 处置 |
|---|---|---|---|---|---|
| `plist` | 3.1.1 | `@capacitor/cli@9.2.0 -> plist@3.1.1`、`@capacitor/cli -> native-run@2.1.0 -> plist@3.1.1`、`@capacitor/cli -> xcode@4.0.0 -> simple-plist@1.3.1 -> plist@3.1.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13 -> plist@3.1.1` | client-build / dev-tool | 最新 `plist@6.0.2`；`5.0.1` 与 `6.0.2` 均为 `"type":"module"`（ESM） | accepted：修复版为不兼容的 ESM 主版本，不强制 override；不进入服务端生产闭包与客户端运行时产物 |
| `@capacitor/cli` | 9.2.0 | `client` devDependency 直接依赖，传递 `plist@3.1.1` | client-build | 最新 `9.2.1` 仍声明 `plist ^3.1.0` | accepted：上游无兼容修复版本，升级到 9.2.1 不能消除告警 |
| `@capacitor/assets` | 4.0.0 | `client` devDependency，传递 `@trapezedev/project -> plist/xcode` | client-build | 最新 `4.0.0`，依赖 `@trapezedev/project ^7.0.10`（解析 `7.1.13`） | accepted：上游无兼容修复版本 |
| `@trapezedev/project` | 7.1.13 | `@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13`，声明 `plist ^3.0.4`、`xcode ^4.0.0` | dev-tool | 最新 `7.1.13`，仍声明 `plist ^3.0.4` | accepted：上游无兼容修复版本 |
| `native-run` | 2.1.0 | `@capacitor/cli@9.2.0 -> native-run@2.1.0`，声明 `plist ^3.1.0` | dev-tool | 最新 `2.1.0`，仍声明 `plist ^3.1.0` | accepted：上游无兼容修复版本 |
| `simple-plist` | 1.3.1 | `xcode@4.0.0 -> simple-plist@1.3.1`，声明 `plist ^3.0.5` | dev-tool | 最新 `1.3.1`，仍声明 `plist ^3.0.5` | accepted：上游无兼容修复版本 |
| `xcode` | 4.0.0 | `@capacitor/cli@9.2.0 -> xcode@4.0.0` 与 `@trapezedev/project@7.1.13 -> xcode@4.0.0`，声明 `simple-plist ^1.3.1` | dev-tool | 最新 `4.0.0`，仍声明 `simple-plist ^1.3.1` | accepted：上游无兼容修复版本 |

复核结论：

1. **范围**：7 项全部仅存在于 Capacitor CLI/资源生成构建与开发工具链；`plist` 等包不在 server 生产依赖闭包（`npm audit --omit=dev --workspace=server` 为 0），不被 Vite 打包进客户端产物。
2. **不可安全升级**：修复版 `plist >=5.0.1` 为 ESM 主版本变更；上游整条链路最新版本仍声明 `plist ^3.x`，而 `xcode@4.0.0`、`native-run`、`@trapezedev/project` 等对 `plist` 为 CommonJS `require` 使用。强制 override 到 `plist@5+/6+` 会破坏 `cap sync`/资源生成工具链，违反「禁止未经验证 overrides/强制覆盖」要求；仅升级 `@capacitor/cli` 到 9.2.1 仍解析 `plist@3.1.1`，不构成修复。
3. **当前审计状态**：2026-12-24 复核时 `npm audit --json`（全部依赖与 `--omit=dev`）返回 0 项，故依赖门禁 WARN 为 0；但依赖树仍为 `plist@3.1.1`，且公告影响范围仍覆盖该版本，因此**不将 7 项记录改为 fixed、不删除 accepted 记录**，维持 `docs/security/dependency-dispositions.json` 中 7 条 `accepted`（共 26 条：19 fixed + 7 accepted）。若审计再次报告，门禁会持续要求该 7 条 accepted 记录存在；待上游任一环节升级到 `plist` 5.x 兼容版本后再实际升级并移除对应记录。
4. **剩余风险**：仅当开发/构建机解析不受信二进制 `.plist` 输入时可能出现递归耗尽/DoS；CI 与本地构建仅处理仓库内受信输入，服务端运行镜像与客户端运行时不受影响。

## 六、测试与 CI 证据

- 新增测试：`server/tests/auth-jwt-hardening-r33.test.mjs` 6/6 通过；`server/tests/docker-shared-volume-r33.test.mjs` 2/2 通过（合计 8/8）。
- 修改的既有测试：6 个手工签发 JWT 的测试文件补齐 `algorithm:'HS256'`/`issuer`/`audience`；`scripts/docker-acceptance.mjs` 增加容器内 JWT 硬化断言（待 Docker CI 验证）。
- 本地（Windows 11，Node v22.23.4，非 CI）：服务端全量 311 项，309 通过、2 项 Linux 专属跳过、0 失败；客户端 37/37 通过；依赖安全门禁 `ok=true, errors=0, warnings=0`；依赖门禁/升级回归测试 24/24 通过；`node --check` 关键文件通过。
- Linux、Windows NTFS、Docker 部署验收、Android 与 Node 24/26 运行时的最终 CI 结果以 PR #2 本轮提交对应 CI Run 与完成评论/交付报告为准，本文件不预写尚未运行的 CI 结论。

## 七、仍存在的问题及风险等级

| 编号 | 问题 | 等级 | 状态与说明 |
|---|---|---|---|
| R33-1 | 前端登录令牌存储于 `localStorage`（第三十二阶段 F12） | P3（已接受） | 仍然存在：现有架构取舍，无 `v-html`/`innerHTML` 注入点，依赖输出转义与安全头；改存储方式涉及客户端兼容性，不在本阶段范围 |
| R33-2 | 同 UID/共享卷写者可在迁移哈希复核后、标记提交前改写内容，或绕过应用直接改文件 | P3 | 仍然存在：应用无法阻止同 UID 写者；需按部署要求独占卷、迁移前停止服务；迁移后哈希复核已覆盖此前窗口 |
| R33-3 | 单实例单写者约束（sql.js 内存库，无跨进程写锁/写者检测） | P2（架构约束） | 仍然存在并已声明：不支持多副本/多写者；部署必须保持单实例；如未来需多写者需另行设计协调机制（不在本阶段引入） |
| R33-4 | `plist` 7 项工具链 High | P2（仅构建/开发工具） | 维持 accepted：上游最新版本仍声明 `plist ^3.x`，修复版为 ESM 主版本；仅构建机解析不受信 plist 时存在 DoS 风险 |
| R33-5 | 服务重启后会话保持依赖数据库持久化落盘成功 | P3 | 已验证：写盘失败返回 503 并回滚内存状态；会话撤销与令牌签发同库持久化 |
| R33-6 | 生产宿主/反向代理/卷挂载实际配置 | 暂时无法验证 | 需部署方确认：独立数据/备份卷、禁用特权与额外挂载、`TRUST_PROXY`/CORS/TLS 配置 |

## 八、第三十四阶段建议

1. 由部署方按 RUNBOOK 第 26 节确认生产环境单实例约束、数据/备份卷独立挂载与无共享写者，并在变更评审中记录。
2. 若产品需要前端令牌抗 XSS 能力，专项评估 HttpOnly Cookie / 内存会话方案及 CSRF 防护，避免影响现有客户端与移动端兼容性。
3. 持续跟随上游 Capacitor 工具链对 `plist` 5.x 的适配，上游发布兼容版本后实际升级并验证 `cap sync`/资源生成，再移除 7 条 accepted 记录。
4. 如需支持多实例或多写者，单独设计数据库写协调与卷锁方案（需架构决策，不在现有 sql.js 单写者模型上叠加临时锁）。
5. 评估迁移后最终哈希复核与标记提交之间窗口的进一步收敛（例如在标记提交前二次校验并在失败时清理标记），权衡 I/O 成本与收益。

## 九、第三十四阶段补充更正与复核（2026-12-25）

1. **根目录测试遗留问题已修复**：第三十三阶段交付时根目录测试因同步 `main` 合入的 `tests/` 与旧断言失败（本地缺 4 个远端文件时为 8/14 通过、6 失败；同步后为 12/19 通过、7 失败），且根目录测试此前未接入 CI。第三十四阶段已按当前真实实现重写为真实 HTTP/真实 SQLite 测试并接入 CI（Node 24/26 与 Windows），`npm test` 22/22 通过；详见 `docs/ai-collaboration/SECURITY_AUDIT_STAGE34.md`。
2. **`docs/SCHEMA.md` 契约漂移已补齐**：新增 `auth_sessions`、`family_join_archives`、`schema_migrations` 三表及 `media_files` 字段说明，并更正建表定义位置为 `server/src/models/schema.js`；根目录冒烟与边界测试现对实际建表与文档做双向核对。
3. **`plan-comparison` 错误预期已修正**：旧测试把「缺少 `baseVersion` 放行覆盖」记为已知弱点并断言成功，与生产 `isStaleWrite` 已拒绝的行为矛盾；第三十四阶段已改为调用真实 `writeFamilyData` + 真实 SQLite，并断言缺失 `baseVersion` 返回 409 `missing-base-version`、版本冲突返回 409 `version-mismatch`。
4. **依赖复核维持原结论**：2026-12-25 复核 `npm audit` 全部范围 `total=0`、依赖门禁 `ok=true/errors=0/warnings=0`、server 生产闭包 107 包 0 安装脚本；实际依赖树仍为 `plist@3.1.1`，7 项 `plist` 工具链记录保持 `accepted`（不冒充 fixed），详见 `docs/security/DEPENDENCY_SECURITY.md` 第 8 节与 `docs/security/dependency-dispositions.json` 的 `reviewLog`。
5. 第三十三阶段 CI Run `51780839668` 的 success 结论与本地 311 项（309 pass / 2 skipped / 0 fail）为该阶段历史记录，保留不变；第三十四阶段服务端测试增至 320 项（318 pass / 2 skipped / 0 fail，Linux CI 预期全部执行）。
