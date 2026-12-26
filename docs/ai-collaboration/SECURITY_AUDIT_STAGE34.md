# FamilyVault 第三十四阶段审计与整改报告（测试体系修复、CI 完善与认证安全回归）

审计基线：`fc54ac37e2a2ec207a50aa0edb21118ee22ae80f`（第三十三阶段通过 HEAD，PR #2 分支 `fix/family-switch-data-leak`；对应 CI Run `51780839668` success）。
执行日期：2026-12-25。
范围：修复根目录测试（`package.json`、`tests/smoke.test.mjs`、`tests/boundary.test.mjs`、`tests/plan-comparison.test.mjs`）、将根目录测试接入 GitHub CI（Node 24/26 与 Windows）、认证/会话/家庭隔离/媒体授权回归、测试可信度审计、发布与依赖文档更新。

约束遵守：仅修改 PR #2 分支，未修改 `main`，未合并 PR，未部署生产，未操作真实用户数据/备份/卷，未删除既有测试，未降低安全标准，未更换 sql.js/SQLite 架构。全部测试使用临时目录与假数据。

## 一、执行前状态与基线问题

- PR #2：open、`merged=false`、mergeable clean；分支 HEAD `fc54ac37e2a2ec207a50aa0edb21118ee22ae80f`，`main` 为 `bee2855532c630ecfc8e071cfac48dffe76e1e4c`，均未在本阶段改动。
- 第三十三阶段交付时披露根目录测试失败；本次重新核对发现：
  1. 本地工作区缺少 `main` 已合入但未同步到本地的 4 个文件（`tests/smoke.test.mjs`、`tests/REGRESSION.md`、`docs/SCHEMA.md`、`AGENTS.md`），且 `tests/boundary.test.mjs` 测试标题含 1 个乱码替换字符；同步远端 HEAD 后基线为 **19 项测试：12 通过 / 7 失败**（此前记录的 6 项失败为缺少 `smoke.test.mjs` 时的局部结果）。
  2. 根目录测试从未在 CI 中执行（`ci.yml` 只运行 `server/tests/*.test.mjs`、`client/tests/*.test.mjs`、E2E 与各验收脚本），因此历史失败未被 CI 捕获。
  3. 根目录测试多为对旧实现的源码字符串断言或自写模拟实现，与重构后的真实代码脱节（详见第四节）。

## 二、6（+1）项根目录测试失败原因与修复

| # | 原测试 | 根因（对应当前真实代码） | 修复方式 |
|---|---|---|---|
| 1 | `boundary` 未登录 401（鉴权中间件） | 断言 `export function authRequired`；实际已重构为 `createAuthGuard(resolveDb)` 工厂 + `export const authRequired = createAuthGuard()`，且错误文案按过期/失效区分多行返回 | 改为对真实 Express 应用发起未登录/畸形令牌 HTTP 请求，断言 401、`success:false` 与真实文案 |
| 2 | `boundary` 家庭数据/家庭/AI采访路由整组挂鉴权 | 只匹配 `router.use(authRequired)` 字面量；`data.js` 现在使用工厂创建的 `requireAuth`（`createAuthGuard(resolveDb)`），源码静态匹配过时 | 改为逐端点（data/family/interview 全部方法）真实 HTTP 请求断言未登录 401 |
| 3 | `boundary` 上传/签名/删除媒体必须登录且校验家庭归属 | 断言旧路由签名 `authRequired, withFamily` 与 `upload.js` 内文案；实际使用 `requireAuth`/`withFamily`，文案在 `mediaAccess.js` 的 `authorizeMediaAccess` 返回 | 改为真实 HTTP：未登录 401；alice 上传→签名下载 200；bob 不可换取签名/不可删除（404）；篡改 `s/f/u/sid/e` 或路径、缺参数一律 403 `media-link-invalid` |
| 4 | `boundary` 家庭数据写入边界：键长/体积/版本冲突 409 | 断言 `key.length > 64`、`baseVersion !== current.version`、SQL 条件位于 `routes/data.js`；实际写入校验/版本冲突已迁移到 `services/familyData.js` 与 `utils/dataGuard.js`（`isStaleWrite`/`isFamilyScopeMismatch`） | 改为真实 HTTP：首写 200；缺失 baseVersion→409 `missing-base-version`；过期 baseVersion→409 `version-mismatch` 返回服务端值；正确版本→200；缺失/错误 expectedFamilyId→409 `family-scope-mismatch`；键长 400、超大 body 413、不落库；跨家庭读取为空 |
| 5 | `boundary` 数据契约关键字段完整 | 读取 `server/src/models/database.js` 找建表字段；实际建表定义已迁移至 `server/src/models/schema.js`；`docs/SCHEMA.md` 未记录 `auth_sessions` 等新表/字段（文档漂移） | 改为用真实 `createMemoryDatabase()` + `PRAGMA table_info` 验证实际列，并与 `docs/SCHEMA.md` 双向核对；补齐文档 |
| 6 | `boundary` 时光胶囊未到解锁时间应拒绝解锁 | 断言旧 `routes/capsule.js` 的解锁逻辑；该旧接口因第一阶段审计 P0-2/P0-3（无认证/无家庭隔离/SQL 注入）已**有意下线**并统一返回 410 `legacy-endpoint-disabled` | 改为真实 HTTP 断言各方法/有无令牌均 410、`reason=legacy-endpoint-disabled`、不返回 `data`；同时验证 `/api/data/time_capsules` 未登录仍 401（数据统一经鉴权 `/api/data`） |
| 7 | `smoke` 数据契约与实际建表一致（同步缺失文件后新增暴露） | 同样读取 `database.js` 的 `CREATE TABLE`（已迁至 `schema.js`）；且 `docs/SCHEMA.md` 缺 `auth_sessions`、`family_join_archives`、`schema_migrations` 三表 | 改为读 `schema.js` 建表清单，与 `docs/SCHEMA.md` **双向相等**校验；更新 `docs/SCHEMA.md` 补充三表与 `media_files` 字段、更正 schema 位置与 API 说明 |
| 8 | `plan-comparison` 已知弱点：缺失 baseVersion 放行覆盖 | 测试内自写 `makePlanA()` 模拟旧逻辑（`baseVersion` 为空放行）并断言 `.ok===true`；该判断与生产代码相反——生产 `isStaleWrite` 已拒绝缺失 baseVersion（409 `missing-base-version`），违反「缺失 baseVersion 必须拒绝覆盖已有数据」 | 删除自写模拟，方案 A 改为调用真实 `writeFamilyData` + 真实 `createMemoryDatabase()` SQLite；旧「放行覆盖」用例改为断言 409 `missing-base-version` 且数据/版本未变；补充缺失/错误 `expectedFamilyId` 409 `family-scope-mismatch` 用例 |

其他根目录测试同步改造（未减少断言/未降低标准）：
- `smoke`：健康检查改为真实 HTTP 200/`status=ok`/version/timestamp；核心路由改为真实 HTTP 探测（auth/data/family/interview/upload 401、geo 400、已下线 graph/capsule 410）；媒体不公开暴露改为真实上传后验证 `/uploads/*` 404、无签名 403、签名 URL 200 且字节一致、`Cache-Control: private, no-store`。
- `boundary`：注册参数校验、登录失败 5 次限流 429/统一文案、家庭改名与邀请码重置仅 owner（membership 真实通过 `/api/family/join` 确认后加入）、AI 采访空内容 400/姓名 20 字截断/userText 2000 字截断/history 40 条截断/30 次限流 429 全部改为真实 HTTP 行为验证；新增 JWT 伪造/错误签名/过期/HS384/HS512/alg:none/缺 sid 真实 HTTP 401 回归；新增退出登录后旧 Token 与旧媒体链接 401 `media-session-revoked`、重新登录新链接可用回归。

结果：根目录 `npm test` 由基线 12/19 通过、7 失败 → **22/22 全部通过**（新增真实 HTTP 用例，未删除原有用例意图）。

## 三、CI 接入（Node 24 / Node 26 / Windows）

`/.github/workflows/ci.yml` 新增（未删除任何既有步骤）：
1. `build-and-smoke`（Node 24）：依赖安全门禁之后、既有服务端/客户端测试之后新增 `npm test`，真实执行根目录 `tests/smoke.test.mjs`、`tests/boundary.test.mjs`、`tests/plan-comparison.test.mjs`。
2. `windows-ntfs-recovery`：安装依赖后新增 `npm test`（pwsh，检查 `$LASTEXITCODE`），在真实 NTFS 与 Windows 路径下执行根目录测试。
3. `node-runtime-compat`（矩阵 `[24, 26]`）：客户端测试后新增 `npm test`，Node 24 与 Node 26 均执行根目录测试；原有服务端、客户端、构建、PWA、Capacitor 同步校验步骤保留。
4. 工作流保持 `pull_request` 无 paths/branches 过滤，PR 每次同步更新触发完整门禁；E2E（浏览器/PWA/媒体缓存撤销）、Staging、升级、Docker、Android 验收 Job 全部保留。
5. 新增 `server/tests/ci-root-test-gate-r34.test.mjs`（3 项）：静态守护 `npm test` 文件存在且无 skip、CI 各 Job 执行根目录测试且依赖门禁在前/既有步骤未删、根目录测试必须保持真实 HTTP/真实服务实现（防止退回纯源码字符串断言）。

## 四、测试可信度审计

| 审计项 | 发现 | 处置 |
|---|---|---|
| 是否只检查源码字符串、未验证真实行为 | 根目录 `smoke`/`boundary` 原几乎全部为源码正则断言，且断言已过时；`plan-comparison` 方案 A 为自写模拟逻辑，与生产 `isStaleWrite` 行为相反 | 已重写为真实 HTTP（生产 `createApp()` + `initDatabase()` + 真实 sql.js + 临时目录）与真实生产服务/数据库；新增 CI 守护防止退回 |
| Mock 是否与生产实现一致 | 上述 `makePlanA()` 模拟实现与生产不一致（缺失 baseVersion 放行 vs 生产拒绝），属于真实误导性测试；其余服务端故障注入测试（`fsImpl` 虚拟文件系统、持久化 save 注入失败）仅注入 I/O 失败并执行真实业务/迁移函数，未 mock 认证/数据库语义 | 根目录模拟已移除；故障注入类保留并明确其为 I/O 故障注入，不替代真实路径主测试 |
| 测试是否真正执行 | 根目录测试此前不在 CI；服务端/客户端/E2E/验收步骤均在 CI 中以真实命令执行（无 `|| true`、无跳过标志） | 根目录测试已接入 3 个 CI Job；新增静态门禁核实 CI 命令与无 skip；`npm test` 实际执行 22 项 |
| CI 是否遗漏重要测试 | 遗漏根目录 `tests/*.test.mjs`（19 项历史测试）；其余 `server/tests/*.test.mjs`、`client/tests/*.test.mjs`、3 个 E2E、Staging/升级/Docker/Android 均有对应 Job | 补齐根目录测试；CI 保持 `node --test server/tests/*.test.mjs`、`client/tests/*.test.mjs` 全量运行 |
| 被跳过的测试是否被错误描述为通过 | 全仓库仅有 2 个显式 `{ skip: !IS_LINUX }` 用例：`docker-path-safety-r32.test.mjs` 的 POSIX fd/O_NOFOLLOW 用例与 `docker-volume-migration-safety.test.mjs` 的 entrypoint 绕过用例；Linux CI 会真实执行 | 本地 Windows 结果如实记录为 318 pass / 2 skipped / 0 fail；Linux CI 结果应显示全部执行；未将 skip 计为 pass |
| 其他静态契约测试 | `ci-actions-docker-deps`、`node-runtime-version`、Android 验收脚本静态断言、`persistence-assessment` 部分源码断言等仍属配置/历史契约型静态守卫；其保护的安全行为另有真实 DB/HTTP 测试覆盖（如 `family-data`、`auth-session-media-access`、`media-*`、`auth-jwt-hardening-r33`、`auth-security-regression-r34`） | 本阶段不删除、不放宽；记录为后续改进项（逐步将历史静态断言迁移为行为测试） |

## 五、认证与家庭数据安全回归结果

新增 `server/tests/auth-security-regression-r34.test.mjs`（6 个用例，全部真实 HTTP + 真实内存 SQLite），与既有 `auth-jwt-hardening-r33.test.mjs` 等共同覆盖任务 3 十项：

| 任务 3 要求 | 验证方式与结果 |
|---|---|
| 1 未登录 401 | root `boundary` 与 r34 用例真实请求 `/api/auth/me`、`/api/data`、`/api/upload/sign` 等均 401 |
| 2 伪造/错误签名/过期 Token 拒绝 | r34 用例 + root `boundary`：错误密钥签名、篡改签名、过期（`登录已过期，请重新登录`）均 401 |
| 3 HS384/HS512/alg:none 拒绝 | r34 用例 + root `boundary` + r33：真实 HTTP 全部 401；`verifyAuthToken` 返回 false |
| 4 已撤销 sid 无法访问 | 退出登录后旧 JWT 访问 `/me`、`/api/data` 401；旧媒体链接 401 `media-session-revoked`；新旧会话 sid 不同 |
| 5 退出登录后旧 Token 失效 | 同上，`POST /api/auth/logout` 返回 `revoked:true`，旧 Token 持续 401 |
| 6 退出登录后旧媒体链接失效 | 旧链接 401 `media-session-revoked` + `Cache-Control: private, no-store`；重新登录签发新链接 200，旧链接仍 401 |
| 7 跨家庭数据访问被拒绝 | bob 读取 alice key 为 null、全量数据不含 alice key；bob 备份/签名不含 alice 媒体；家庭切换后旧媒体 403 `media-family-membership-required`、旧数据不可读、旧家庭写入 409 |
| 8 缺失 expectedFamilyId 被拒绝 | r34 + root `boundary`：缺失/错误 expectedFamilyId 均 409 `family-scope-mismatch`，即使首次写入也不落库 |
| 9 媒体签名篡改后无法下载 | 篡改 `s/f/u/sid/e` 或路径、缺任一参数、过期 TTL 均 403 `media-link-invalid` |
| 10 备份恢复失败不能返回虚假成功 | r34 用例：备份根目录被普通文件占用时 backup 503 `media-backup-failed`、restore 503 `media-restore-failed`，原媒体记录与文件保持可用 |

## 六、依赖安全与文档更新

- `npm audit`（全部依赖）与 `npm audit --omit=dev`：**0 项**；`node scripts/dependency-security-gate.mjs`：`GATE_RESULT={"ok":true,"errors":0,"warnings":0}`，server 生产闭包 107 包、0 安装脚本、0 critical/high。
- `axios@1.23.0` 保持已修复（`fixed`）；本阶段未改依赖/锁文件/overrides。
- 7 项 `plist` 工具链 High（`GHSA-rwwr-mcmf-whxp`）：实际依赖树仍为 `plist@3.1.1`，上游最新声明仍 `plist ^3.x`、修复版为 ESM 主版本；维持 `docs/security/dependency-dispositions.json` 中 7 条 `accepted`（总计 26 = 19 fixed + 7 accepted），新增 `reviewLog` 记录 2026-12-24/25 复核；**未将 accepted 改为 fixed、未删除记录、未伪造修复、未强制 override**。
- 更新文档：`docs/SCHEMA.md`（补齐 `auth_sessions`、`family_join_archives`、`schema_migrations` 与 `media_files` 字段，更正 schema 文件位置与 API 约束）、`docs/security/DEPENDENCY_SECURITY.md`（第 8 节）、`docs/security/dependency-dispositions.json`（`updatedAt` + `reviewLog`）、`docs/ai-collaboration/SECURITY_AUDIT_STAGE33.md`（补充更正）、`docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md`（第三十四阶段章节）。

## 七、本地验证结果

环境：Windows 11，Node v22.23.4（本地非 CI 环境；CI 为 Node 24/26 与 Linux）。
- 根目录 `npm test`：**22/22 通过**（0 失败、0 跳过）。
- 服务端 `node --test server/tests/*.test.mjs`：**320 项，318 通过、2 项 Linux 专属跳过、0 失败**。
- 客户端 `node --test client/tests/*.test.mjs`：**37/37 通过**。
- 依赖安全门禁：`ok=true, errors=0, warnings=0`。
- `node --check` 通过（根目录测试、helper、新增服务端测试与既有 CI 相关脚本）。

Linux、Windows NTFS、Docker、Node 24、Node 26、Android 与客户端 CI 的最终结果以本阶段提交对应的 GitHub Actions Run 与 PR #2 完成评论为准，本文件不预写尚未运行的 CI 结论。

## 八、剩余风险与下一阶段建议

| 项 | 风险 | 等级 | 说明 |
|---|---|---|---|
| R34-1 | 根目录集成测试使用测试环境变量与临时目录启动真实应用，未验证生产部署/宿主配置 | P3 | 测试覆盖真实路由/数据库/文件系统行为；生产宿主/卷/代理仍需部署方按 RUNBOOK 确认 |
| R34-2 | Windows 下 2 项 POSIX 专属测试跳过 | P3 | 仅在非 Linux 跳过，Linux CI 运行；结果如实区分 skip 与 pass |
| R34-3 | `express.json()` 默认 100KB 体积限制早于路由 2MB 守卫触发 413 | P4（信息） | 实际 HTTP 行为为 fail-closed（413 且不落库）；路由 2MB 守卫作为纵深防御保留；若产品需要 >100KB 单条家庭数据应单独立项显式配置 body 上限并回归 |
| R34-4 | 部分历史测试仍为源码/配置静态断言（`persistence-assessment` 等） | P4 | 关键安全行为已有真实 DB/HTTP 测试；建议后续逐步迁移 |
| R33 残余 | 前端 token `localStorage`（P3 已接受）、单实例单写者（P2 架构约束）、`plist` 7 项工具链 accepted（P2）、共享卷迁移窗口（P3）、生产宿主配置不可验证 | 维持原等级 | 见 `SECURITY_AUDIT_STAGE33.md`，本阶段未改变 |

建议（第三十五阶段候选）：
1. 逐步将剩余源码字符串型历史测试迁移为真实行为测试，并保持 CI 全量运行（含新增根目录门禁）。
2. 评估 `express.json()` 体积限制与合法家庭数据体积需求，如需调整应先补充 413/大体积回归与内存/写盘边界评估。
3. 继续按既有计划处理 R33 残余风险（token 存储、`plist` 上游适配、单实例部署约束与共享卷运维要求）。
4. 将根目录 `npm test` 与 CI 结果纳入发布验收清单（当前已接入 CI，但手工发布记录应引用）。
