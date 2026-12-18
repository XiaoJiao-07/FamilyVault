# FamilyVault 持久化可靠性评估与整改方案（第四轮 P1-2）

> 范围：`server/src/models/database.js` 的 `saveDatabase()` / `autoSave()` 及其调用方行为评估。
> 本轮只做评估、方案与特征化测试，**不重构持久化层实现**。
> 第五轮已落地的原子落盘、失败回滚/降级与路由接入见 §7；§1~§6 为第四轮评估原文。

## 1. 当前实现链路

```
业务路由修改内存 sql.js 数据库 (db.run INSERT/UPDATE/DELETE)
        ↓
autoSave()  →  saveDatabase()
        ↓
const data = db.export()          // 整库导出为 Uint8Array
const buffer = Buffer.from(data)
fs.writeFileSync(dbPath, buffer)  // 直接覆盖写 database.sqlite
```

特征：
- 数据库本体常驻进程内存（sql.js / WebAssembly），磁盘文件只是整库快照；
- `autoSave()` 同步执行，无队列/互斥、无临时文件、无 `fsync`、无备份轮换、无失败状态记录；
- 启动时 `getDatabase()` 直接 `fs.readFileSync(dbPath)` 并 `new SQL.Database(fileBuffer)`，无完整性校验与降级恢复；
- 每个进程持有独立的整库快照，多进程/多实例部署下是「最后写入者覆盖」，无跨进程一致性。

## 2. 关键问题结论

### 2.1 写盘失败时能否向 API 返回失败？

**现状：不能一致地返回失败，且失败语义与内存状态矛盾。**

| 调用点 | 现状行为 | 问题 |
| --- | --- | --- |
| `PUT /api/data/:key`（`server/src/routes/data.js`） | 先 `writeFamilyData()` 修改内存，再 `autoSave()`；异常被外层 `catch` 捕获并返回 `500 保存失败` | 响应是失败，但**内存数据库已经写入成功**：后续 `GET` 能读到新值，重启后丢失，且客户端重试会携带旧 `baseVersion` 收到 `409`，造成认知混乱 |
| `POST /family/join`、`POST /family/archives/:id/restore`（`server/src/routes/family.js`） | `try { autoSave() } catch (e) { console.error(...) }` 后仍返回 `200 success` | **写盘失败却返回成功**；服务重启后 membership 切换/归档回滚丢失，用户以为已加入新家庭 |
| 其他写接口（重命名家庭、重置邀请码、认证注册等） | 多数未可靠处理 `autoSave()` 异常或同样仅记录日志 | 同上，存在「返回成功但未落盘」风险 |

另外，`database.js` 的 `initDatabase()` 与部分初始化路径在 `saveDatabase()` 失败时也可能让进程以未落盘状态继续服务。

### 2.2 内存数据库与磁盘文件是否会不一致？

**会，且有两类不一致：**

1. **写入失败后**：内存已变更、磁盘仍是上一份快照 → 运行期与重启后数据不同；
2. **覆盖写中途崩溃/断电/磁盘满**：`fs.writeFileSync` 直接覆盖目标文件，可能留下截断/半写文件。实测 sql.js 重载截断文件会抛出
   `database disk image is malformed`，即**整库不可打开**，且当前无 `.bak` 可回退；
3. **多进程/多实例**：两个进程各自导出整库覆盖同一文件，后写者覆盖先写者，造成静默丢写。

### 2.3 是否需要临时文件 + 原子替换？

**需要。** 推荐落盘协议（下一轮实施）：

1. 同一目录写入临时文件 `<dbPath>.tmp-<pid>-<counter>`（同分区保证 rename 原子性）；
2. 写完执行 `fs.fsyncSync(fd)` 确保数据落盘，再关闭；
3. 保留上一份可用快照为 `<dbPath>.bak`（先复制当前有效文件或使用双文件轮换）；
4. `fs.renameSync(tmp, dbPath)` 原子替换（Windows 下需处理覆盖已存在文件/句柄占用，可采用 `fs.renameSync` 失败时带重试的替换，或保留轮换文件方案）；
5. 对目录执行 fsync（POSIX）以提高崩溃一致性；
6. 所有保存通过进程内串行队列执行，`db.export()` 与写文件在同一临界区，避免并发导出交错。

### 2.4 是否需要持久化失败告警与恢复机制？

**需要。** 建议包含：

- **失败传播**：`autoSave()` 失败必须抛出明确错误；路由层不得吞掉；返回 `503`（服务暂时不可用/持久化失败）而非 `200`；`PUT /api/data` 需要定义「内存回滚」或「降级只读」策略（见 §3）。
- **告警**：结构化错误日志（含原因码、路径、数据库大小、可用空间）+ 进程级 `lastPersistError` 状态与健康检查端点；连续失败计数与管理员告警。
- **恢复**：
  - 启动时校验数据库可打开、`PRAGMA integrity_check` 通过；失败则尝试从 `.bak` 恢复并告警；
  - 写盘失败时保留内存变更的可重试队列（有界退避），重试成功前不向客户端确认成功；
  - 磁盘空间不足/只读挂载等持久失败进入降级模式，明确拒绝写请求而不是假装成功。
- **长期**：迁移到原生 SQLite（`better-sqlite3` / `node:sqlite`）并使用 WAL、单写者事务与文件锁，彻底解决整库覆盖写与多实例一致性问题。

## 3. 建议的 API 语义契约（下一轮实施）

原则：**只有确认已持久化的写操作才能返回成功**。

| 场景 | 期望行为 |
| --- | --- |
| 写盘成功 | 正常返回 2xx |
| 写盘失败（可重试） | 不返回成功；返回 503 + 明确原因；保留可重试状态并告警 |
| 写盘失败（不可重试/空间不足） | 进入降级只读，拒绝后续写请求，避免内存与磁盘持续背离 |
| 内存已变更但写盘失败 | 要么回滚到最近持久化快照（需保留上次有效 buffer/重新加载），要么统一按「未确认」处理并在恢复后重试同一事务；不能出现「响应失败但内存生效」与「响应成功但磁盘没有」两种情况 |

实施难度提示：sql.js 内存库无「未提交事务跨 `autoSave`」机制，若在提交后写盘失败，最一致的恢复方式是保存写入前的整库快照（或从磁盘重新加载）并恢复内存，再返回 503。该策略需要权衡性能（每次写前额外 export/buffer）与一致性；也可只对关键事务接口启用。

## 4. 分阶段整改计划

- **Phase 0（本轮，已完成）**：评估结论 + 特征化测试（锁定当前行为与风险，不修改持久化实现）。
- **Phase 1（下一轮建议）**：
  - `saveDatabase` 改为临时文件 + fsync + 原子替换 + `.bak` 轮换 + 串行保存队列；
  - 启动完整性检查与 `.bak` 自动回退；
  - `autoSave()` 保留抛出语义，并新增持久化失败状态与告警日志。
- **Phase 2**：
  - 统一路由写路径错误处理：不再吞掉 `autoSave` 异常；`data.js`/`family.js` 引入持久化失败回滚或降级模式；
  - 补充健康检查端点暴露 `lastPersistError` / `lastPersistedAt`。
- **Phase 3（架构级）**：
  - 评估迁移原生 SQLite + WAL / 单写者服务；解决多实例并发与整库导出内存峰值问题。

## 5. 验收测试计划（Phase 1/2 实施时落地）

1. 模拟临时文件写入失败 / rename 失败：目标 `database.sqlite` 保持原内容可打开，不产生半写文件；
2. 模拟写到一半崩溃：`.bak` 可恢复，启动校验自动回退并告警；
3. 保存并发：多个写请求串行落盘，最终文件包含全部已确认写入；
4. `autoSave()` 抛错时接口返回 503/500 且**内存状态与响应一致**（不出现响应失败但内存生效，或响应成功但磁盘未更新）；
5. `family.js` join/restore 在持久化失败时不得返回 `200 success`；
6. 重启后数据与最后一次成功响应一致；`PRAGMA integrity_check` 通过；
7. 磁盘满/只读挂载：进入明确失败/降级状态并告警，不静默丢写。

本轮已落地的特征化测试见 `server/tests/persistence-assessment.test.mjs`，覆盖：
- 当前 `saveDatabase()` 直接覆盖写、无临时文件/rename/fsync；
- `family.js` 中 join/restore 对 `autoSave()` 异常仅记录日志并继续成功响应；
- `data.js` 先写内存后 `autoSave()`，异常返回 500 但内存已变更；
- 整库导出/重载往返数据一致；截断文件重载会抛 `database disk image is malformed`；重载后 `foreign_keys` 恢复默认 `OFF`（必须每次打开显式启用，现有 `getDatabase()` 已做）。

## 6. 仍需决策 / 未解决风险

- 持久化失败时选择「内存回滚」还是「内存保留 + 重试/降级只读」需要产品与技术负责人确认；
- `.bak` 保留份数、备份目录与磁盘配额策略；
- Windows 下原子替换与文件句柄占用的兼容处理；
- 多实例部署是采用共享单写者进程、文件锁还是数据库服务，需要架构决策；
- 第四轮**未修改** `database.js` 的保存实现，以上风险在 Phase 1/2 前仍然存在。

## 7. 第五轮实施进展（P1-1 持久化失败闭锁）

> 本节记录第五轮整改已落地的部分；第 2~6 节保留第四轮评估时的原始现状描述，作为问题来源与设计依据。

### 7.1 已实施

- **原子落盘**（`server/src/models/database.js` `saveSnapshotToFile`）：写入同目录临时文件 → `fsyncSync` 刷盘 → 轮换 `.bak`（旧有效文件为 `.bak.tmp-*` 后 rename）→ `renameSync` 原子替换正式文件 → 目录 fsync（best-effort）；任一步失败清理临时文件并抛出，原正式文件保持可打开。
- **持久化失败边界**（`DatabaseHandle` + `runPersistedMutation`）：写前用 `db.export()` 捕获整库内存快照；事务/写操作完成后落盘；落盘失败用 `restoreSnapshot()` 回滚内存并返回 503 `persistence-failed`；回滚本身失败则进入 `degraded` 只读降级，后续写请求在修改前直接 503。`getPersistenceState()` 暴露 `degraded / lastError / lastFailureAt / failureCount`。
- **路由接入**：
  - `PUT /api/data/:key`：走 `writeFamilyDataPersisted()`，409/400/413 不触发写盘且原样返回；仅落盘成功返回 200，写盘失败 503 且内存值/版本回滚。
  - `POST /family/join`、`POST /family/archives/:id/restore`：走 `joinFamilyPersisted()` / `restoreMembershipArchivePersisted()`，写盘失败 503 且内存回滚，不再返回虚假成功。
  - `PUT /family`（重命名）、重置邀请码：改用 `runPersistedMutation`，失败 503。
- **测试**：`server/tests/persistence-failure.test.mjs` 覆盖原子落盘、rename 失败保留旧文件、join/restore/data PUT 写盘失败回滚与重试、409 不写盘、真实文件场景、回滚失败 degraded 降级及路由源码核查；`server/tests/persistence-assessment.test.mjs` 中三条现状记录已更新为实施校验。

### 7.2 仍未解决（需后续轮次）

- 启动时完整性校验与 `.bak` 自动回退尚未实现；`degraded` 状态仅进程内存在，需重启恢复，且无健康检查端点暴露；
- 其他写接口（注册/登录档案、上传、地图、图谱、胶囊、采访等）仍可能直接调用 `autoSave()` 或在路由内吞掉异常，未全部迁移到 `runPersistedMutation`；
- 无显式跨请求保存队列/互斥（Node 单线程同步写盘天然串行，但 `export()` 与写文件之间若引入异步操作将失去该性质）；多实例/多进程「最后写入者覆盖」问题依旧，需要 Phase 3 的原生 SQLite/WAL 或单写者架构；
- `.bak` 数量、保留周期与磁盘配额告警策略未定；Windows 文件句柄占用下的 rename 重试策略未实现（当前失败即回滚并 503）。


---

## 8. 第七轮实施进展（认证路由持久化事务）

第七轮补齐认证路由（`server/src/routes/auth.js`）的持久化边界，并将全部写路径统一到 `runPersistedMutation`（不再调用 `autoSave`）：

- **注册**：查询用户名/邀请码、`INSERT users`、更新 `invitation_codes.current_uses/is_active`、`createFamilyForUser` 在同一 SQLite 事务内执行，整体仅一次落盘；写盘失败返回 503 `persistence-failed` 并恢复写前整库快照，不出现“邀请码已消耗但用户/家庭未创建”；事务内主动抛错时先 `ROLLBACK`，`runPersistedMutation` 再以写前快照兜底。
- **登录**：`UPDATE users SET last_login_at` 经 `runPersistedMutation` 落盘；写盘失败返回 503 且回滚内存时间戳，不在内存/磁盘之间留下不一致；仅在写盘成功后才清除失败计数并签发 token。
- **生成邀请码**：生成与写入同样走持久化边界，失败回滚，不留未落盘邀请码。
- **可测试性**：`auth.js` 重构为 `createAuthRouter({ getDatabase, persistenceOptions })` 工厂并保留默认导出，路由测试可注入内存数据库与故障 `save` 驱动。
- **验收测试**：`server/tests/auth-persistence.test.mjs`（6 项）覆盖注册成功单次落盘、注册写盘失败回滚与重试、注册事务中途 SQL 失败回滚、登录时间戳写盘失败回滚、邀请码生成写盘失败回滚；全部使用内存 SQLite，不触碰生产数据。

**仍未解决/后续**：启动时 `.bak` 完整性校验/自动回退、健康检查端点暴露持久化状态、多实例并发写盘与显式保存队列，以及其余历史写接口的审计仍需后续任务处理。
