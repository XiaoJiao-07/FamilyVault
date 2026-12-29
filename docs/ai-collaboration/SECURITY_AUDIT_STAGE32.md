# FamilyVault 第三十二阶段安全审计（PR #2 / 分支 fix/family-switch-data-leak）

审计基线：`f194e260d2b0909930aaa05708f26bb46001bac6`（第三十一阶段通过 HEAD）。
范围：PR #2 全部 133 个变更文件（分类 A–F）+ Docker 部署链（`Dockerfile`、`docker-compose.yml`、`scripts/docker-entrypoint.sh`、`scripts/docker-permission-check.mjs`、`scripts/docker-volume-migrate.mjs`、`scripts/docker-acceptance.mjs`）。

状态图例：**已修复**（本阶段改动，需 CI 复验）/ **已验证**（代码与既有测试确认无问题）/ **仍然存在**（残余风险，已给出缓解）/ **暂时无法验证**（需生产或外部环境确认）。
所有 P0/P1 发现均已在 PR #2 当前分支修复；未降低任何既有安全断言，未删除测试，未修改依赖版本。

## 一、TOCTOU 与路径安全分析

### 1. 第二十七至三十一阶段已覆盖的措施（已验证）

- `assertBackupRealPaths`：数据/备份路径逐级 `lstat` 拒绝末级与祖先符号链接；`realpath` 真实路径嵌套拒绝；`dev/ino` 同一对象拒绝；POSIX 备份目录禁止组/其他写权限且必须属于当前迁移用户；Linux 容器内通过 `/proc/self/mountinfo` 校验独立挂载点。
- `inventoryTree`：递归拒绝符号链接与特殊文件；文件 SHA-256 纳入清单。
- 备份/标记/权限/回滚所有写入走严格持久化（`durableWriteFile` / `copyFileDurable` / `commitDurableJson` / `fsyncDirStrict` / `fsyncFileStrict`），临时文件 `O_EXCL('wx')` 创建，原子 `rename` 后父目录 fsync。
- 迁移锁记录 PID/时间，死 PID 可恢复；成功标记与数据归属一致性前置校验（`inconsistent` 拒绝误判）。

### 2. 第三十二阶段确认并修复的竞争窗口

| 编号 | 位置 | 竞争窗口与触发条件 | 影响 | 修复 |
|---|---|---|---|---|
| F2（P1，已修复） | `docker-volume-migrate.mjs` `applyEntryOwnership` / `rollbackOwnership` | 先 `lstat` 判定类型/非符号链接，再按路径执行 `chown/chmod/open/fsync`；若迁移以 root 运行且数据目录可被其他进程写入（旧卷世界可写子目录或共享卷的另一容器），可在两步之间将条目替换为指向目录外目标的符号链接或替换文件 | root 级 `chown/chmod` 可作用于目录外文件（权限提升/破坏），fsync/回滚可能写错对象 | POSIX 改为 `open(O_RDONLY|O_NOFOLLOW[|O_DIRECTORY])` 打开 fd，`fstat` 校验 `dev/ino/类型` 与打开前 `lstat` 一致后再 `fchown/fchmod/fsync/close`（`fdOwnershipSupported`）；符号链接触发 `ELOOP`，替换文件触发 inode 不一致直接中止；`fsyncFileStrict` 同步改用 `O_NOFOLLOW`（Windows 保留 `'r+'`） |
| F3（P1，已修复） | `durableWriteFile` / `commitDurableJson`（迁移标记临时文件） | 临时文件写入并 `close` 后，再按路径 `chown/chmod`，随后才 `rename`；同目录写者可在 close 后把临时文件替换为符号链接 | root 级 `chown/chmod`（标记目标 uid/gid + 0640）可被重定向到任意目标文件 | 属主/权限改为在已打开 fd 上 `fchown/fchmod`，随后追加元数据 fsync 再严格 close（`durableWriteFile` 的 `ownership` 选项），路径不再二次解析；`O_EXCL` 保证初始创建不可预置符号链接 |
| F4（P2，已修复） | `assertBackupRealPaths` / `parseMountInfo` | 仅比较挂载点 ID；若备份目录是数据卷内子目录的同设备 bind mount（或同一挂载根），挂载 ID 不同、`realpath` 不同，但备份实际写入数据卷内部 | 备份落入数据卷被一并迁移/覆盖，恢复证据污染，违背备份隔离 | `parseMountInfo` 解析 `major:minor` 设备与挂载根；同设备且挂载根嵌套（含根 `/` 的包含关系）或相同非根挂载根时拒绝迁移 |
| F5（P2，已修复） | `acquireLock` | 旧流程「读陈旧锁 → `unlink` → `open('wx')`」之间，另一进程若已删除旧锁并创建新锁，本进程的 `unlink` 会删除对方的活动锁，导致双进程同时迁移；锁内容写入未 fsync、未校验读回 | 并发迁移导致数据/标记竞争、错误清理 | 锁写入后 `fsync` + 严格 close + 读回校验（pid+随机 nonce）；陈旧锁接管改为「`rename` 到唯一隔离名 → 比对内容是否为观察到的陈旧内容 → 内容不同则归还原锁并拒绝 → 独占创建新锁（`EEXIST` 即拒绝）」 |
| F1/F7（P1，已修复） | `docker-entrypoint.sh`、`server/src/app.js`、`Dockerfile`、`docker-compose.yml` | ① 入口脚本仅按 `$1/$2` 判定服务命令：`sh -c 'node server/src/app.js'`、`node -e "import('./server/src/app.js')"` 属非服务命令，配合 `FAMILYVAULT_MIGRATION_HELPER=1` + `FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1` 可跳过数据权限门禁；② `--entrypoint node --user 0:0 image server/src/app.js` 完全绕过入口脚本，服务以 root 启动且无应用层校验 | 绕过非 root/数据目录权限门禁启动服务 | ① 入口脚本跳过开关仅允许 `$1=node` 且任意参数包含 `server/src/app`（或 `server/src/app.js` 变体）一律不跳过；② 服务端 `startServer()` 新增 `enforceRuntimeDataGate()`（镜像 `ENV FAMILYVAULT_ENFORCE_DATA_GATE=1` 默认启用，非镜像部署不受影响），复用同一 `validateDataPermissions`，root/错误 UID/GID/数据目录权限不满足时拒绝监听并输出 `FAMILYVAULT_RUN_AS_ROOT` / `FAMILYVAULT_IDENTITY_MISMATCH` / `FAMILYVAULT_DATA_PERMISSION` |
| F6（P2，已修复） | `docker-compose.yml` | 服务未启用 `no-new-privileges`、未丢弃 capabilities；容器默认持有少量 capability 且允许 setuid 提权路径 | 容器内进程被利用时可获得额外能力 | compose 增加 `security_opt: no-new-privileges:true` 与 `cap_drop: ALL`（服务仅监听 3000、仅写 `/app/data`，无需 capability）；Docker 验收新增 inspect 断言与绕过入口拒绝实测 |

### 3. 无法完全消除的竞争窗口（仍然存在）

1. **同 UID/共享卷写者**（P2，仍然存在）：fd + `O_NOFOLLOW` + inode 校验消除了「路径劫持到其他对象」，但无法阻止对同一 inode 内容的并发修改（例如同 UID 进程或另一个挂载同一卷的容器直接改写文件内容）。迁移在所有权修改后重新计算清单哈希，内容变化会触发「迁移后文件内容哈希与迁移前不一致」并中止提交标记、保留备份；但已被改写的内容不会自动还原，需从备份恢复。**缓解**：命名卷独占单写者挂载、迁移前停止服务并确认无其他容器挂载该卷（compose 注释与 RUNBOOK 已声明单实例限制）。
2. **挂载根均为 `/` 的同设备卷**（P2，仍然存在）：当两个挂载点来自同一设备且 `mountinfo` 挂载根均报告为 `/` 时（取决于容器存储驱动），无法仅凭挂载表区分是否同一文件系统视图；当前不拒绝以避免误杀合法 Docker 命名卷。**缓解**：使用独立备份卷（compose/CI 均如此），生产迁移前用 `findmnt`/`stat` 核对两卷 `dev` 与挂载源；RUNBOOK 第 25 节记录。
3. **迁移开始后路径链被整体替换**（P3，仍然存在）：`assertBackupRealPaths` 的检查发生在修改前；修改阶段依赖 `dataDir` 路径字符串。若迁移期间数据目录的**父级**被替换为符号链接，POSIX 的 `O_NOFOLLOW` 仅拦截末级组件，不拦截中间祖先（内核会解析祖先符号链接）。攻击前提是能在迁移容器内修改 `/app` 或挂载点父级（生产镜像 `/app` 为 root 所有、非 root 不可写；迁移进程本身为 root 但只读挂载点）；**缓解**：迁移容器不挂载宿主任意目录、`/app/data` 为独立挂载点，迁移前后不改变挂载；后续可考虑对父目录 fd 逐级 `openat` 解析（Node 标准库无 `openat`，需原生扩展，本阶段不引入新依赖）。
4. **Windows NTFS 回退路径**（P3，仍然存在）：Windows 无 POSIX uid/mode 语义，`fchown` 不可用；`fdOwnershipSupported` 在 win32 走原路径实现（`lstat` 非符号链接检查 + 路径 chown/chmod/fsync）。生产部署为 Linux 容器，Windows 仅用于测试与本地开发；此限制在测试中以真实 NTFS 运行回退分支并如实跳过 POSIX 专属用例。

## 二、Docker 运行时安全检查结果

| 检查项 | 结果 | 证据 |
|---|---|---|
| 非 root 运行 | 已验证 | `Dockerfile` `USER familyvault`（UID/GID 10001）；compose `user: "10001:10001"`；Docker 5c/5d/5e 实测 `Config.User=10001:10001` |
| Linux capabilities | 已修复并验证（待 CI） | compose `cap_drop: ALL`；5e inspect `CapDrop` 含 `ALL`、`CapAdd` 为空（原缺省未丢弃，F6） |
| no-new-privileges | 已修复并验证（待 CI） | compose `security_opt: no-new-privileges:true`；5e 断言 `SecurityOpt`（F6） |
| 特权/宿主挂载 | 已验证 | 无 `privileged: true`、无 `docker.sock`/宿主目录挂载；5e inspect `Privileged=false` 且挂载源不含 `docker.sock` |
| 数据目录最小权限 | 已验证 | 镜像 0750 `/app/data` 等，属主 10001；迁移后文件 0640、目录 0750；数据权限门禁只读检查 |
| 环境变量绕过 | 已修复并验证（待 CI） | 跳过开关仅双标记+`node`+非 `server/src/app` 生效；服务端应用层门禁由镜像 `ENV` 开启；5d/5e 与 r32 单测覆盖 root、错误 UID/GID、`sh -c`、`node -e import`、`--entrypoint node` 五种绕过 |
| 危险默认配置 | 已验证 | 生产强制 `JWT_SECRET`/`MEDIA_SECRET`（缺失/弱拒绝启动，compose `:?` 报错）；无默认管理员弱口令；`restart: unless-stopped` 不绕过启动门禁 |
| 退出/重启/迁移失败后状态 | 已验证 + 已修复 | 退出码非 0 拒绝启动；迁移失败区分 cleanup-failed/rollback-incomplete，不提交成功标记，下次启动遇到残留不一致标记拒绝误判；真实子进程 `exit 9` 崩溃测试验证陈旧锁恢复与保留备份 |

## 三、迁移事务与恢复机制审计结论

- **锁**：创建/释放/陈旧恢复路径已按 F5 加固；死锁恢复单测与 Docker `lock-unlink`/陈旧锁用例保持通过。
- **标记一致性**：`markerOwnershipConsistent` 校验数据归属（忽略根目录锁与临时标记这两类清理证据）；`inconsistent` 拒绝误判、人工清理后可重试；未发现会将未完成迁移误报成功的新路径。
- **备份隔离**：真实路径嵌套、`dev/ino` 同一对象、独立挂载点 + 本轮新增同设备挂载根重叠检测；备份从未自动删除，失败/中断后保留可恢复证据（子进程 exit 9 用例验证旧备份仍在）。
- **异常终止恢复**：SIGTERM/SIGINT 中断（`interrupt-*` 故障注入 35 项 + 新增真实子进程 `exit 9`）均在下次运行时恢复：陈旧锁接管、无成功标记残留、属主与备份状态一致。
- **幂等性**：已有成功标记时重复迁移被拒绝且不删既有标记、不新建备份、不改数据（r32 锁/旧测试断言）。
- **磁盘/权限/I/O 错误**：ENOSPC（备份写入失败）、EPERM（所有权修改失败）新增用例均清晰失败、按阶段回滚或不改数据、不误报成功。
- **判定项**：未发现可错误报告迁移成功、错误报告回滚成功、覆盖旧数据（备份只读复制源；修改的是元数据与标记，内容写入仅限备份目录与标记/锁）或提前删除恢复证据的路径。

## 四、PR #2 全量变更文件分类审计（133/133 文件已映射）

说明：对每类文件完成清单映射与重点安全代码逐行审阅；下列「既有测试」为已通过并作为验证证据的专项测试文件。标「暂时无法验证」的仅限需要真实生产宿主/外部环境的行为。

| 类别 | 文件范围（PR #2 变更） | 审阅结论 | 既有/新增测试 |
|---|---|---|---|
| A 身份认证（~1 文件 + 服务） | `server/src/routes/auth.js`、`services/authSessions.js`、`config/env.js` | 已验证：生产缺失/弱密钥拒绝启动；JWT 仅携带 `sid`，服务端会话表校验撤销/过期/归属；登录限流；退出幂等撤销；异常登录不泄露差异。F11（P3 仍然存在）：`jwt.verify` 未显式固定 `algorithms`（jsonwebtoken v9 对字符串密钥仅接受 HMAC，风险低，建议后续显式 `['HS256']`） | `login-rate-limit`、`auth-persistence`、`auth-session-media-access`、`recovery-session-revocation`、`security-config` |
| B 家庭数据隔离（~6 文件） | `routes/data.js`、`routes/family.js`、`services/familyData.js`、`services/familyJoin.js`、`utils/dataGuard.js`、旧 `graph/capsule` 下线 410 | 已验证：所有读写带 `family_id` 校验；加入/切换家庭归档与源数据保留、跨家庭隔离；旧接口只返回 410 不执行 SQL | `family-data`、`family-join`、`data-guard`、`media-switch-compat`、`client/tests/family-scope.test.mjs`、E2E `release-browser-e2e` |
| C 文件与媒体安全（~12 文件） | `routes/upload.js`、`services/media*.js`、`scripts/backfill-media-hashes.js` | 已验证：扩展名+MIME+魔数三重校验；上传/下载/备份/恢复签名与访问授权；媒体读写严格持久化与句柄清理；路径穿越拒绝；备份/恢复 SHA-256 校验。F12（P3 已接受）：前端 auth token 存于 localStorage（无 `v-html`/`innerHTML` 注入点），XSS 成功时可读取 token；缓解为持续依赖输出转义与安全头（见前端 HTTP 策略测试） | `upload-chain-audit`、`media-integrity`、`media-signature`、`media-backup`、`media-archive`、`media-durability`、`media-handle-cleanup-safety`、`media-cache-headers`、`public-media-origin`、`release-media-e2e` |
| D 数据库安全（~8 文件） | `models/database.js`、`models/schema.js`、`config/paths.js`、备份/恢复逻辑 | 已验证：sql.js 内存库事务写回；单写者约束；数据库备份/恢复严格持久化与标记清理；Schema 版本只升不降、旧版 fixture 升级幂等；外键/约束与回填 | `database-backup-recovery`、`schema-migration-compat`、`recovery-marker-*`、`persistence-failure`、`release-persistence-failure`、`upgrade-acceptance` |
| E 前端安全（~18 文件） | `client/src/**`（`utils/storage.js`、`api.js`、`sessionGuard.js`、`familySwitch.js`、路由与页面）、`client/tests/*`、`e2e/*` | 已验证：无 `v-html`/`innerHTML` 注入点；家庭切换时按 scope 清理/水合缓存并校验 token 与会话版本；路由守卫与异常页（`IsolationFailurePage`）拒绝跨家庭旧缓存；退出清理会话。F12 token localStorage 为既有架构取舍（见 C） | `client/tests/session-isolation.test.mjs`、`family-scope.test.mjs`、`e2e/*`、`client/vite.config.js` |
| F 部署与运维安全（~30 文件） | `Dockerfile`、`docker-compose.yml`、`scripts/docker-*.mjs`、`docker-entrypoint.sh`、CI 工作流、`.dockerignore`、`docs/**`、依赖安全门禁 | 已修复 F1–F7（见上表）；已验证：容器非 root、只读权限门禁、生产密钥门禁、日志/状态文件密钥泄漏检查、健康检查、备份与恢复流程、依赖 Critical/High 门禁与处置记录（7 项 `plist` accepted 维持） | `docker-volume-migration-safety`、`docker-path-safety-r32`、`ci-actions-docker-deps`、`dependency-security-gate`、`seed-credential-security`、`security-config`、Docker 5d/5e/8b/8c |
| 测试/工具/文档（其余） | `scripts/android-*.mjs`、`scripts/staging*.mjs`、`server/tests/*`（42 文件）等 | 已验证：测试本身不引入生产攻击面；Staging 隔离与进程身份校验通过；Android 构建/模拟器与 API 24 可行性流程不接触生产数据 | 对应专项测试与 CI 全部 Job |

## 五、需要生产部署方确认的事项（暂时无法验证）

1. 真实宿主 Docker 守护进程配置（是否启用默认 seccomp/AppArmor、是否允许容器特权）与生产 compose 是否存在额外 override（本阶段仅验证 CI 与仓库内 compose）。
2. 生产数据卷与备份卷是否确为独立挂载源（本阶段以 Docker 验收的独立命名卷与 `mountCheck=independent` 验证；挂载根均为 `/` 的同设备场景无法从容器内区分）。
3. 生产备份卷容量、快照/异地备份策略与保留周期（应用不自动删除备份，但宿主/存储侧生命周期由运维管理）。
4. 生产环境反向代理与 TLS 终结配置、`TRUST_PROXY`/`CORS_ALLOWED_ORIGINS` 实际取值（仓库内默认不信任代理与无通配 CORS，已由 `cors-policy`/`security-config` 测试覆盖配置解析）。

## 六、下一阶段建议

1. 为 `jwt.verify`/`jwt.sign` 显式固定 `HS256` 算法，并补充算法混淆/`alg:none` 负向测试（低风险加固）。
2. 评估容器 `read_only: true` + `tmpfs: /tmp` 的生产可行性，并补充 Docker 验收断言（当前未启用，避免影响依赖临时目录的运行时行为）。
3. 评估在 Node 侧引入逐级目录句柄校验（或迁移容器内以最小挂载范围运行）以进一步缩小祖先路径替换窗口；当前已由挂载范围与镜像只读 `/app` 缓解。
4. 若未来支持多写者或共享卷，需要引入显式卷锁/租约与写入协调；当前单实例单写者约束不变。
5. 将本次审计文档与 RUNBOOK 第 25 节纳入发布检查清单，并在生产变更评审中确认第五节 4 项外部事项。
