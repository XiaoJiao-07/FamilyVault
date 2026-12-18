# 媒体归档完整性评估（第五轮 P1-2）

> 范围：`server/src/models/schema.js` 的 `media_files`、`server/src/routes/upload.js` 的上传/读取/删除路径、`server/src/services/familyJoin.js` 的家庭归档与恢复。
> **本轮只做评估、设计与特征化测试，不复制、不移动、不删除任何生产媒体文件，也不改动上传/删除行为。**

## 1. 当前实现事实

### 1.1 逻辑归属与物理存储

| 项目 | 现状 |
| --- | --- |
| 逻辑归属 | `media_files.family_id` 外键引用 `families(id)`；一行代表一个家庭媒体文件 |
| 物理位置 | 单一全局目录 `server/data/uploads/`（`upload.js` 的 `UPLOAD_DIR`），文件名由服务端随机生成 `<timestamp>-<uuid><ext>`，不按家庭分目录 |
| 登记内容 | `filename / original_name / mime_type / size / kind / family_id / uploaded_by / created_at`；**无 sha256、无存储版本、无归档副本位置** |
| 上传路径 | 文件先由 multer 写盘，再 `INSERT INTO media_files`，随后 `autoSave()`；写盘或 DB 落盘失败可能留下孤儿文件或记录 |
| 访问路径 | `GET /api/upload/:filename?e=&s=` 校验 HMAC 签名（默认 1 小时）并确认 `media_files` 行存在后返回文件；**不再次校验当前登录用户家庭归属**（签名链接是 bearer 凭证）。`/sign` 则按当前 membership 的 `family_id` 过滤 |
| 删除路径 | `DELETE /api/upload/:filename` 要求当前 membership 的 `family_id` 匹配；先 `fs.unlinkSync(filePath)` 再 `DELETE FROM media_files` 再 `autoSave()` |

### 1.2 家庭加入/恢复归档包含什么

`familyJoin.js::buildSnapshot()` 会把旧家庭以下内容写入 `family_join_archives.snapshot`：

- `families` 行、`family_memberships` 行、成员列表；
- `family_data` 全部行；
- `media_files` 全部行（仅数据库元数据）。

**不包含**：`uploads/` 下的媒体二进制文件副本、文件 sha256、文件存在性检查结果。

### 1.3 加入/恢复是否会导致文件丢失

当前 `joinFamily()` / `restoreMembershipArchive()`：

- 不再删除旧家庭 `families`、`family_data`、`media_files` 行，也不调用任何文件系统删除/移动/复制操作；
- 旧家庭 `family_id` 与 `media_files` 记录、物理文件都保持原位；原成员离开后，其 membership 指向新家庭，因此再调用 `/api/upload/sign` 无法为旧家庭文件换取新链接（已签发的未过期链接在 TTL 内仍可访问）。恢复旧家庭归档后，membership 回到旧家庭，可重新签名访问；
- 归档快照与物理文件的一致性依赖「没有任何流程删除/清理 `uploads/` 文件」。当前直接删除接口、磁盘故障、手工清理或未来保留策略都可能让「归档里有记录、磁盘上文件已缺失」。

## 2. 已确认风险

1. **归档快照不能证明二进制完整**：快照只有 `filename/size` 等登记信息，没有哈希、文件存在状态或副本；若文件丢失/损坏，恢复成员身份后仍无法读取，且无法从归档本身发现。
2. **删除顺序与持久化不一致**：`upload.js` 删除接口先删物理文件，再删 DB 行并 `autoSave()`；若 DB 持久化失败，文件已不可恢复但记录仍在（或内存回滚后记录仍在、文件丢失），形成「记录存在但文件丢失」。
3. **签名链接属于 bearer**：有效期内不校验当前家庭 membership；跨账号切换后旧链接在 TTL 内仍可能被持有者访问。不是归档逻辑新增问题，但与「账号隔离」边界相关。
4. **全局 uploads 目录与整库快照缺少一致备份**：数据库 `.bak`/原子替换只保护 SQLite，不保护媒体文件；备份数据库不自动备份媒体目录，恢复数据库旧快照可能指向已变化的文件集合。
5. **无垃圾回收/引用计数**：没有基于 `family_join_archives` 的保留检查；若未来实现自动清理，可能误删归档仍引用的文件。

## 3. 归属、共享访问与删除规则（建议明确）

- **归属**：媒体文件的逻辑所有者始终是 `media_files.family_id` 对应的家庭；成员身份变化不改变媒体归属。归档快照只引用、不复制属主关系。
- **共享访问**：同家庭成员经 `/sign` 获取短时签名链接；跨家庭成员不能通过 `/sign` 枚举/获取链接。若产品需要更严格隔离，应缩短 TTL 或在下载路由可选校验登录家庭。
- **删除规则**：
  - 成员离开家庭、加入、恢复归档**一律不得删除**媒体行或物理文件；
  - 删除必须由当前家庭有权限成员显式发起，先写「待删除/隔离」状态并持久化成功，再移动/延迟清理物理文件，最后删除或标记 DB 记录（两阶段删除，失败可恢复）；
  - 若文件被任何 `family_join_archives.snapshot.mediaFiles` 引用，删除应被阻断或要求管理员确认保留期；
  - 任何自动清理任务不得在未校验归档引用与备份副本前删除文件。

## 4. 建议的媒体归档方案（后续任务，不在本轮实施）

### 4.1 完整性清单

在归档/备份时对每个 `media_files` 行生成清单：

```
{ filename, familyId, size, mimeType, kind, sha256, storageKey, existsAtArchiveTime, archivedAt }
```

- 计算 `sha256` 需要只读访问文件；对缺失/不可读文件记录 `existsAtArchiveTime: false` 并告警，**不阻断**成员身份归档，但必须让用户/运维可发现；
- 归档响应/列表返回 `mediaMissingCount`、`mediaUnverifiedCount`。

### 4.2 物理副本与保留

- 在删除/清理任何媒体前，先将二进制复制到不可变归档位置（例如 `data/media-archives/<familyId>/<sha256>/<filename>` 或对象存储），写入清单并校验哈希；
- 复制采用「临时文件 + fsync + 原子 rename」，与数据库 `runPersistedMutation` 的提交顺序配合：先保证副本，再提交引用；失败则回滚/告警；
- 现阶段不做复制、移动或删除生产文件；未来需要一个独立的带备份/保留期策略的运维任务来初始化历史文件副本。

### 4.3 删除与清理

- 两阶段：逻辑删除（DB 标记 `deleted_at`/`pending_delete`，提交并持久化）→ 异步清理物理文件；
- 清理前检查 `family_join_archives`（以及业务需要的其他快照）是否引用，保留引用计数或保留期；
- 数据库 `.bak` 与媒体归档清单应配套备份，恢复时校验哈希并报告缺失文件，不静默丢记录。

### 4.4 上传/签名路径改进（后续）

- 上传：先写临时文件并计算哈希，DB 行与落盘都成功后才对外返回链接；失败清理临时文件并回滚；
- 读取：签名可携带 `familyId` 并在下载时校验签名与记录一致；缩短 TTL 或支持撤销；
- 删除：迁移到持久化边界 `runPersistedMutation`，避免 `unlink` 先于持久化成功。

## 5. 本轮已验证内容

见 `server/tests/media-archive.test.mjs`（真实 SQLite 内存库 + 临时目录文件，不触碰生产目录）：

- 归档快照包含 `mediaFiles` 元数据行，但不包含 sha256/二进制副本字段（特征化当前缺口）；
- 加入新家庭并恢复归档后，旧家庭 `media_files` 行、旧物理文件内容保持不变，验证加入/恢复流程不复制、不移动、不删除媒体二进制；
- 上传/删除路径仍存在「先 unlink 文件再更新 DB / 归档无哈希」的已知风险，待后续任务按上述方案修复。

---

## 6. 第六轮整改实施状态（已落地代码与测试）

第六轮按上述方案完成第一阶段的代码与测试落地，**仍不复制、不移动、不删除任何生产媒体文件**，不自动执行历史文件备份：

1. **SHA-256 与存在性检查**：`media_files` 新增 `sha256 TEXT` 列（`schema.js` 启动时幂等 `ALTER TABLE` 迁移旧库，只加列不改数据）；上传完成即计算文件 SHA-256 并随记录持久化；`services/mediaIntegrity.js` 提供 `sha256File`、`inspectMediaFile`（`ok/unverified/size-mismatch/hash-mismatch/missing/unreadable`）、只读 `verifyFamilyMedia` 与 `buildFamilyMediaManifest`。
2. **备份/归档清单**：`buildFamilyMediaManifest` 输出 `storageKey: uploads/<filename>` 与 `backupRelativePath: media-archive/<familyId>/<sha256>/<filename>`、`backupRequired`；`familyJoin` 归档快照新增 `mediaManifest`（记录哈希、归档时存在性与大小，缺失文件明确标记但不阻断归档），归档列表返回 `mediaMissingCount`；归档流程仍不执行任何文件删除/移动/复制。
3. **上传持久化边界**：`services/mediaFiles.js::registerMediaFilePersisted` 通过 `runPersistedMutation` 写盘成功才返回成功；失败回滚记录并返回 503 `persistence-failed`，路由仅清理本次新上传文件（校验位于上传目录内且为本请求随机文件名），绝不触碰既有媒体。
4. **删除顺序修正**：`deleteMediaFilePersisted` 先持久化删除记录，成功返回后路由才执行物理清理；写盘失败返回 503 且记录与文件均保留；物理清理失败返回 `cleanupPending: true`，不丢数据。删除路由不再调用 `autoSave()`。
5. **签名与家庭归属**：`services/mediaAccess.js` 将签名绑定 `filename + familyId + userId + expires`；下载时除验签外，还校验 `media_files` 记录属于该家庭且该用户当前 membership 仍属于该家庭（切换家庭后旧链接立即 403）；文件内容校验失败返回 409 且不删除文件。链接仍是 URL 能力凭证，保留 1 小时短 TTL，不放入登录 token。
6. **只读接口**：新增 `GET /api/upload/integrity`（完整性报告）与 `GET /api/upload/manifest`（备份清单），均要求登录。`GET /api/upload/:filename` 返回 `X-Media-SHA256`、`X-Media-Integrity` 响应头。
7. **验收测试**：`server/tests/media-archive.test.mjs`（5 项）与 `server/tests/media-integrity.test.mjs`（10 项），全部使用内存 SQLite 与系统临时目录夹具，未触碰生产 `data/uploads`。

**仍未解决/后续**：实际二进制副本的离线备份任务、删除两阶段中的延迟清理/引用计数与保留期策略、历史未哈希文件的回溯哈希任务，以及多实例共享上传目录的一致性问题，仍需后续运维/架构任务处理。


---

## 7. 第七轮整改实施（真实媒体备份、魔数校验与恢复校验）

第七轮将第 6 节的“仅清单”推进为可执行的二进制备份/恢复服务，仍**不移动、不删除任何生产媒体文件**；备份只读取 `uploads/`，恢复只在目标缺失时写入，已有文件绝不覆盖：

1. **真实备份服务**（`server/src/services/mediaIntegrity.js`）：
   - `backupMediaFileSync`：校验源文件存在、记录大小与记录 SHA-256；在目标同目录写临时文件（`wx` + 完整写入循环 + `fsyncSync`），再次计算临时文件 SHA-256/大小与源文件及记录一致后，使用同目录 `linkSync` 原子落位（目标存在即 `EEXIST`，不覆盖；不支持硬链接的文件系统直接明确失败，不退化为非原子复制）。任一步失败清理本次临时文件，不产生/覆盖目标文件。
   - 已有备份一致时幂等返回 `already-present` 且不重写；内容不一致返回 409 `backup-conflict`，保留已有文件。
   - `backupFamilyMediaSync`：遍历 `media_files`，历史记录无 SHA-256 时明确失败 `missing-recorded-sha256`，整体返回逐项结果与失败汇总；`upload.js` 新增 `POST /api/upload/backup`（需登录、仅当前家庭）。
2. **归档接入与失败闭锁**（`server/src/services/familyJoin.js`）：
   - `joinFamily` / `restoreMembershipArchive` 在离开旧家庭前先执行真实备份；备份失败返回 `media-backup-failed`（409/503），不写归档、不切换 membership，不会宣称归档成功。
   - 归档快照新增 `mediaBackup`（逐项相对路径、哈希、`backed-up/already-present`、校验状态），不写绝对路径；`listMembershipArchives` 增加 `mediaBackupOk`。
3. **恢复校验 SHA-256**：
   - `restoreMediaFileSync` 先校验已有目标哈希（一致幂等、不同则 `restore-target-conflict` 不覆盖）；目标缺失时先校验备份 SHA-256，再以同样的临时文件+校验+不覆盖流程写回；备份损坏返回 `backup-hash-mismatch`。
   - `restoreMembershipArchive` 恢复前对目标归档家庭执行 `restoreFamilyMediaSync`：已有且哈希一致不改写，缺失则从已校验备份恢复，冲突/无记录哈希/备份损坏明确失败并取消成员身份恢复；`upload.js` 新增 `POST /api/upload/restore`。
4. **上传魔数校验**（`server/src/services/mediaSignature.js`、`server/src/routes/upload.js`）：
   - 扩展名、MIME、实际文件头魔数三者必须一致；支持 JPEG、PNG、GIF、WebP、MP3、WAV、WebM、MP4/M4A 及 AAC、AMR、Ogg/Opus 等已知格式；文件落盘后校验失败返回 415 `media-type-mismatch`，仅清理本次新上传文件（限定上传目录 + 服务端随机文件名），绝不影响既有媒体。
   - 伪造 MIME/扩展名在 multer `fileFilter` 阶段返回 415 `unsupported-media-type`，不会写盘。
5. **测试**：`server/tests/media-backup.test.mjs`（7 项）、`server/tests/media-signature.test.mjs`（3 项）、`server/tests/media-integrity.test.mjs` 新增魔数/伪造测试、`server/tests/media-archive.test.mjs` 与 `family-join`/`persistence-failure` 夹具更新；全部仅用系统临时目录与内存 SQLite。

**仍未解决/后续**：备份/恢复仍为同步阻塞 I/O（在大媒体上会占用事件循环，后续可拆分为后台任务/队列）；备份保留期、离线副本/异地备份、历史未哈希媒体的回溯哈希与补备份、孤儿文件对账与两阶段延迟清理、以及多实例共享上传/备份目录的一致性仍需后续运维/架构任务处理。


---

## 8. 第八轮整改实施（历史媒体 SHA-256 兼容迁移）

第七轮备份要求记录已有 SHA-256，导致升级前的旧媒体记录（`sha256 IS NULL`）在加入其他家庭时被 `missing-recorded-sha256` 阻断。第八轮补齐安全回填迁移：

1. **回填服务**（`server/src/services/mediaHashMigration.js`）：
   - 只筛选 `sha256 IS NULL OR TRIM(sha256) = ''` 的历史记录；已有非空 SHA-256 不进入候选，且 `UPDATE ... WHERE id = ? AND (sha256 IS NULL OR TRIM(sha256) = '')` 双重保护绝不覆盖已有值。
   - 通过数据库记录的 `filename` 在上传目录内解析（拒绝路径穿越/非法文件名，`lstat` 不跟随符号链接，只接受普通文件）。
   - 先校验文件存在与磁盘大小等于数据库记录 `size`，再对真实文件内容流式计算 SHA-256；绝不按扩展名或 MIME 推断哈希。
   - 文件缺失（`source-missing`）、大小不一致（`size-mismatch`）、路径不安全（`unsafe-filename`）、非普通文件（`not-regular-file`）、读取失败（`source-unreadable`）等均明确返回失败且不修改数据库；多条记录部分失败时成功项正常回填，失败项保持 `sha256 = NULL` 并标记未验证。
   - 成功项在单个 SQLite 事务中更新，并通过 `runPersistedMutation` 一次落盘；写盘失败返回 503 `persistence-failed`、`restored/degraded/retryable` 状态并回滚数据库内存；可中断后重跑，重复执行幂等不再次写盘。
   - 迁移只读源文件，不删除、不移动、不覆盖任何媒体文件。
2. **启动迁移与显式维护任务**：
   - `initDatabase()` 启动时自动执行回填（失败项仅记录日志、不阻断启动，不伪造哈希）；此时缺失文件在后续家庭切换时仍会被备份校验阻断。
   - 新增 `server/src/scripts/backfill-media-hashes.js` 维护任务，可独立重复执行并输出 JSON 报告（退出码 0 全部成功 / 2 存在无法回填 / 3 持久化或 IO 失败）。
3. **CI 与测试**：
   - 新增 `server/tests/media-hash-migration.test.mjs`（8 项）覆盖正常回填、缺失、大小不匹配、读取失败、已有哈希不覆盖、幂等、写盘失败内存回滚与重试、部分失败不伪造验证。
   - 新增 `server/tests/media-switch-compat.test.mjs`（3 项）模拟旧库：迁移后执行真实备份并成功加入新家庭（原文件原位不变、备份内容一致）；缺失历史文件仍明确阻断切换；部分缺失时同样阻断。
   - CI 增加“历史媒体哈希回填专项测试与维护脚本冒烟”步骤，并使用临时目录与内存数据库，不触碰生产媒体。

**仍未解决/后续**：回填为同步文件读取（启动时在超大媒体目录可能延长启动时间，后续可改为后台分批任务）；历史缺失文件需人工修复源文件或从离线副本补齐后重跑；已有非空但可能错误的旧 SHA-256 不会被自动复核覆盖，需单独只读审计；对象存储/多实例共享目录与新格式魔数扩展仍待后续任务。
