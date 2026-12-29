# 家庭共享相册测试报告（R49）

> 阶段：第四十九阶段 · 后端基础能力验收
> 运行环境：Windows 11，Node.js v24.20.0（项目要求 `node >= 24`），本地临时目录与随机端口，隔离测试数据
> 相关文档：[架构设计](./SHARED_ALBUM_ARCHITECTURE_R49.md) · [接口说明](./SHARED_ALBUM_API_R49.md) · [权限模型](./SHARED_ALBUM_PERMISSION_R49.md) · [阶段报告](../ai-collaboration/STAGE49_REPORT.md)

---

## 1. 执行总览

| 测试集 | 命令 | 结果 |
| --- | --- | --- |
| 相册真实 HTTP 业务验收（新增） | `node --test server/tests/album-api-r49.test.mjs` | **37 / 37 pass**，0 fail，0 skipped |
| 相册服务与数据库约束（新增） | `node --test server/tests/album-service-r49.test.mjs` | **7 / 7 pass** |
| 数据库迁移兼容（适配 v4） | `node --test server/tests/schema-migration-compat.test.mjs` | **7 / 7 pass** |
| 服务端全量回归 | `node --test --test-concurrency=1 server/tests/*.test.mjs` | **478 tests：476 pass，0 fail，2 skipped**（跳过均为 Linux 专属用例，见 §5） |
| 根目录契约与安全边界 | `node --test tests/smoke.test.mjs tests/boundary.test.mjs tests/plan-comparison.test.mjs` | **22 / 22 pass** |
| 客户端测试 | `node --test client/tests/*.test.mjs` | **104 / 104 pass** |
| 升级验收脚本 | `node scripts/upgrade-acceptance.mjs` | **6 / 6 步 PASS**，`UPGRADE_ACCEPTANCE_RESULT.ok = true` |
| 客户端构建与产物校验 | `npm run build --workspace=client && node scripts/verify-client-build.mjs` | 构建成功；`CLIENT_BUILD_RESULT.ok = true`，precache 78 entries，无源码/开发文件残留 |

> 说明：`album-api-r49.test.mjs` 使用 `startServer(0)` 启动真实 HTTP 服务（`NODE_ENV=production`、独立临时 `DATABASE_PATH`/`UPLOAD_DIR`/`MEDIA_BACKUP_DIR`），通过真实注册、登录、家庭创建/加入、真实图片上传、真实签名 URL 下载完成断言；未使用源码字符串匹配代替业务行为验证。
> `album-service-r49.test.mjs` 使用内存数据库 + 真实服务函数 + 注入持久化桩，验证回滚、外键、级联与幂等。

---

## 2. 任务书 35 项自动化测试对照

图例：✅ 已由自动化测试覆盖并通过；「测试位置」中 `API` = `server/tests/album-api-r49.test.mjs`，`SVC` = `server/tests/album-service-r49.test.mjs`。

### A. 基础功能（1–10）

| # | 要求 | 结果 | 测试位置与断言要点 |
| --- | --- | --- | --- |
| 1 | 创建相册成功 | ✅ | `A1`：名称/描述 trim、`familyId` 为当前家庭、`createdBy` 为当前用户、`version=1`、`cover=null`、`itemCount=0`；`A1b`：普通成员可创建，伪造 `createdBy/familyId/uploadedBy/role` 被忽略 |
| 2 | 获取相册列表成功 | ✅ | `A2`：分页结构 `{page,pageSize,total}`、包含新建相册、按 `updated_at` 倒序、`familyId` 正确 |
| 3 | 获取相册详情成功 | ✅ | `A3`：成员可读、字段与版本一致 |
| 4 | 修改相册成功 | ✅ | `A4`：名称/描述更新、`version` 递增 1、详情同步 |
| 5 | 删除相册成功 | ✅ | `A5`：owner 软删除，返回 `deletedAt`，`version+1` |
| 6 | 恢复相册成功 | ✅ | `A6`：owner 恢复后 `deletedAt=null`，重新出现在列表 |
| 7 | 添加照片到相册成功 | ✅ | `A7`：上传→关联→`uploadedBy` 正确、`capturedAt` 归一 ISO、`media.sha256` 与真实图片一致、签名 URL 可下载且字节数/SHA-256 与上传一致、`itemCount=1`、响应不含服务器物理路径 |
| 8 | 从相册移除照片成功 | ✅ | `A8`：软删除返回 `deletedAt`、列表 total=0、**原媒体仍可下载**（不删媒体文件） |
| 9 | 恢复被移除照片成功 | ✅ | `A9`：恢复后重新出现在照片列表、`deletedAt=null` |
| 10 | 设置封面成功 | ✅ | `A10`：封面媒体/签名 URL 正确、详情同步、`version` 递增 |

### B. 权限与家庭隔离（11–20）

| # | 要求 | 结果 | 测试位置与断言要点 |
| --- | --- | --- | --- |
| 11 | 未登录访问被拒绝 | ✅ | `B11`：列表/创建/详情/修改/删除/照片列表/照片添加/照片移除/恢复/封面/回收站全部 401 |
| 12 | 非家庭成员访问被拒绝 | ✅ | `B12`：跨家庭详情/照片列表/封面统一 404，且与「不存在的相册 ID」响应 `deepEqual`，不泄露存在性 |
| 13 | 不同家庭相册列表隔离 | ✅ | `B13`：A/B 家庭各自列表只含本家庭相册 |
| 14 | 不同家庭照片列表隔离 | ✅ | `B14`：B 家庭访问 A 相册照片列表 404，A 家庭照片不泄漏 |
| 15 | 跨家庭修改/删除/恢复被拒绝 | ✅ | `B15`：PATCH / DELETE / restore 均 404 `album-not-found` |
| 16 | 跨家庭媒体关联被拒绝 | ✅ | `B16`：B 相册添加 A 家庭媒体 → 404 `media-not-found`，且 B 相册项数仍为 0（未写入） |
| 17 | 跨家庭封面被拒绝 | ✅ | `B17`：B 相册用 A 媒体设封面 → 404，B 相册封面保持空 |
| 18 | 普通成员不得移除他人照片 | ✅ | `B18`：成员移除 owner 贡献照片 403 `album-item-forbidden`；移除自己贡献照片成功；owner 可移除成员贡献照片 |
| 19 | 成员退出/切换家庭后立即失效 | ✅ | `B19`：成员在 A 家庭创建相册后切换到 C 家庭，对原相册详情/照片列表/添加照片立即 404（无需重新登录） |
| 20 | 家庭切换后列表不返回原家庭数据 | ✅ | `B20`：切换后列表不含旧家庭相册，且返回项 `familyId` 均为新家庭 |
| 补充 | 不得通过删除相册绕过管理权限；不得修改他人相册 | ✅ | `B21`：普通成员删除/恢复相册 403；PATCH 他人相册 403 `album-manage-forbidden`；PATCH 自己创建的相册成功 |

### C. 数据一致性（21–35）

| # | 要求 | 结果 | 测试位置与断言要点 |
| --- | --- | --- | --- |
| 21 | 重复添加同一照片 | ✅ | `C21`：未移除时重复添加 409 `album-item-duplicate`（附 `itemId`）；移除后重新添加复用原记录（`restored=true`、同 itemId、版本递增），不产生重复行 |
| 22 | 并发添加/修改与版本冲突 | ✅ | `C22`：同一 `baseVersion` 两次并发 PATCH，结果 `[200, 409]`，冲突体含 `conflict:true`、`reason:'version-conflict'`、`currentVersion`；缺 `baseVersion` 409 `missing-base-version` |
| 23 | 删除相册后查询 | ✅ | `C23`：列表不含、详情 404 `album-deleted`、照片列表 404、owner 回收站可见、相册内照片不重复出现在照片回收站、原媒体签名 URL 仍可下载 |
| 24 | 恢复相册 | ✅ | `C24`：恢复后 `itemCount=1` 且照片列表完整保留；重复恢复 409 `album-not-deleted` |
| 25 | 封面被移除时清空 | ✅ | `C25`：删除当前封面照片后相册 `cover=null`（无需额外调用），且不误清其他照片 |
| 26 | 同一媒体可加入多个相册 | ✅ | `C26`：同一 `mediaId` 加入两个相册均成功；`UPLOAD_DIR` 文件数不增加（不重复存储原图）；两个相册项 `mediaId` 相同 |
| 27 | 移除一个相册关联不影响其他相册 | ✅ | `C27`：移除相册 1 的关联后，相册 2 仍列出该照片且签名 URL 下载字节/SHA-256 一致 |
| 28 | 上传成功但关联失败 | ✅ | `C28`：真实上传成功，但关联到不存在的相册失败（404 `album-not-found`）；媒体仍可通过上传响应中的签名 URL 下载（记录与文件完整、可管理），随后重新关联到正确相册成功且仅产生 1 条相册项；`SVC R49-S2` 验证服务层「上传登记成功→关联失败→重试关联成功→重复添加 409」 |
| 29 | 空文件/非法上传被拒绝 | ✅ | `C29`：0 字节 PNG 上传返回 415 `detected:null`，`UPLOAD_DIR` 不新增文件；伪造扩展名/MIME 的非图片内容同样 415；随后重试真实 PNG 上传成功且 SHA-256 一致 |
| 30 | 迁移可重复执行 | ✅ | `C30`：重复 `applySchema` 不重复记录迁移、相册表结构不变；`SVC R49-S6` 单独重复执行 v4 迁移函数仍幂等 |
| 31 | 非法分页与排序明确拒绝 | ✅ | `C31`：`page=0/-1/abc/1.5`、`pageSize=101/0/10abc`、重复 `page`、`page=01`、`sort=id DESC/unknown`、`pageSize=1000` 一律 400 `invalid-pagination`/`invalid-sort`，不静默截断 |
| 32 | 相册恢复时重新验证权限与家庭归属 | ✅ | `C32`：普通成员恢复 403 `album-restore-forbidden`；原 owner 切换家庭后恢复旧家庭相册 404 `album-not-found`；旧家庭继任 owner 可成功恢复 |
| 33 | 回收站权限范围 | ✅ | `C33`：owner 可见全部已删除相册与已移除照片；普通成员仅见自己创建/贡献的；不可见他人/其他家庭内容 |
| 34 | 参数校验与隔离补充 | ✅ | `C34`：空名称/超长名称/控制字符、超长描述、`expectedFamilyId` 不匹配（409）、非法 albumId/itemId/mediaId 等均明确拒绝 |
| 35 | 照片排序与分页 | ✅ | `C35`：`captured_desc/asc`、`added_asc` 排序稳定；跨页分页不重不漏；`capturedAt` 为空的项排序稳定 |

**补充：任务书「测试 35 项」之外的真实业务验证**

| 测试 | 内容 |
| --- | --- |
| `SVC R49-S1` | 持久化失败回滚：`save` 抛错 → 503 `persistence-failed`、`restored:true`，相册项计数/相册版本/数据行均回滚，随后重试成功且无重复行 |
| `SVC R49-S3` | 数据库层强制同家庭：直接 SQL 插入跨家庭相册项触发 `FOREIGN KEY constraint failed` |
| `SVC R49-S4` | 引用完整性：删除 `media_files` 记录时相册项级联删除、封面置空（`ON DELETE SET NULL`）、相册保留 |
| `SVC R49-S5` | 软删除不删媒体：删除相册后 `media_files` 与 `family_album_items` 记录均保留，详情返回 404 `album-deleted` |
| `SVC R49-S6` | 迁移幂等：直接重复执行 `applyAlbumSchemaMigration` 与 `applySchema` 均安全 |
| `SVC R49-S7` | 服务层权限：普通成员改他人相册 403、删/恢复 403、跨家庭 404 |

**35 项要求覆盖率：35 / 35（100%），另有 6 项服务/数据库专项与 2 项额外权限用例。**

---

## 3. 测试数据隔离与安全断言

1. **数据隔离**：`album-api-r49.test.mjs` 在 `os.tmpdir()` 下创建独立目录（`fv-album-api-r49-*`），独立 SQLite 文件、上传目录、媒体备份目录，随机端口；`test.after` 关闭服务并仅清理本次创建的精确临时目录。未触碰仓库内任何数据库、生产媒体或真实用户数据。
2. **真实图片**：使用 68 字节最小合法 PNG，`PNG_SHA256 = 431ced69…`，上传/下载双向校验 SHA-256 与字节数。
3. **不泄露物理路径**：断言响应中的 `media.url` 以 `/api/upload/` 开头且不包含临时根目录 `ROOT`。
4. **不泄露存在性**：跨家庭资源与不存在资源响应体 `deepEqual`（B12）。
5. **不信任客户端字段**：A1b 显式提交伪造的 `createdBy/familyId/uploadedBy/role` 并断言被忽略。
6. **越权写入不落库**：B16/B17 在越权请求后再次查询确认相册项数/封面未变化。
7. **无降级通过**：所有断言均为业务结果断言，无跳过、无 `todo`、无源码正则替代行为验证。

---

## 4. 开发期发现并修复的问题（如实记录）

首轮执行 `album-api-r49.test.mjs` 为 28/37 pass、9 fail，均已定位并修复：

| 问题 | 原因 | 处理 |
| --- | --- | --- |
| `A1b` 断言失败（familyId 2 vs 3） | 测试辅助函数 `joinFamily` 未在加入家庭后同步用户家庭快照，仍比较注册时的旧家庭 | 修正测试辅助函数，以 `/api/family/join` 返回的 `data.id` 更新快照 |
| `A7/A8/C26–C29` SHA-256 断言失败 | 测试常量写错（实际 68 字节图片 SHA-256 为 `431ced69…`，误填另一夹具哈希） | 更正常量并补充注释 |
| `C22` 并发结果非 `[200,409]` | 并发请求之一由非相册创建者的普通成员发起，按权限先得 403，测试设计不成立 | 改为同一 owner 两个并发写请求，仍能真实验证乐观锁 409 |
| `C32`（原 C35）恢复权限返回 403 而非 404 | `restoreAlbumPersisted` 先判 owner 再定位相册，与删除接口「先定位后判角色」不一致 | 调整服务顺序：先按当前家庭作用域定位（跨家庭 404），再判 owner（同家庭普通成员 403）；同步修正文档口径 |
| `schema-migration-compat` v3→v4 用例计数断言失败（1 vs 3） | 该用例由 `SCHEMA_SQL` 直接构造旧库，`schema_migrations` 初始为空，仅 v4 迁移留痕 1 条 | 修正断言并注明原因（v2 用例保留 2 条断言不受影响） |
| `tests/smoke.test.mjs` 数据契约失败 | 新增两张表后未同步 `docs/SCHEMA.md` | 在 `docs/SCHEMA.md` 登记 `family_albums`、`family_album_items` 与版本号 4，契约测试恢复通过 |

> 其余 9 个失败中的 `C27`、`C28`、`C29` 与 `A7/A8` 同源（常量错误），修复后一次性通过。

---

## 5. 回归结果明细

### 5.1 服务端全量（62 个测试文件）

```text
node --test --test-concurrency=1 server/tests/*.test.mjs
tests 478 / pass 476 / fail 0 / cancelled 0 / skipped 2
```

- 跳过的 2 项均为**既有设计**的平台条件跳过（非本阶段新增，非失败改跳过）：
  1. `第三十二阶段：POSIX fd/O_NOFOLLOW 迁移阻断符号链接替换与目录替换（Linux 真实文件系统）`（Windows 本地不满足 Linux 真实文件系统条件）；
  2. `entrypoint 绕过开关受限（受控助手 / 服务命令 / 无双标记）`（Linux 容器入口脚本用例）。
- 本阶段未删除、未修改任何既有测试断言以使其通过；`schema-migration-compat.test.mjs` 仅按 Schema v4 事实更新版本断言与新增 v3→v4 用例。

### 5.2 根目录契约测试

```text
tests/smoke.test.mjs + tests/boundary.test.mjs + tests/plan-comparison.test.mjs
tests 22 / pass 22 / fail 0
```

### 5.3 客户端测试

```text
node --test client/tests/*.test.mjs
tests 104 / pass 104 / fail 0
```

### 5.4 升级与构建验收

- `upgrade-acceptance.mjs`：6 步 PASS，详情见 [数据库设计](./SHARED_ALBUM_DATABASE_R49.md) §4.3。
- `npm run build --workspace=client`：构建成功（Vite 8 + PWA Workbox，precache 78 entries）；`client/dist` 中**不包含** `client/dev/` 开发验证页；`verify-client-build.mjs` 返回 `ok:true`。

### 5.5 CI（GitHub Actions）

本阶段分支推送与 Draft PR 后触发的 CI 结果（Run ID、各 Job 状态、失败/取消/跳过说明）记录在 [阶段交付报告](../ai-collaboration/STAGE49_REPORT.md)「CI 结果」一节，以该处为准。

---

## 6. 前端边界与开发验证入口验证

| 项 | 结果 |
| --- | --- |
| `client/src/services/albums.js` 12 个方法与后端接口一一对应 | 通过（见 API 文档 §5 对照表） |
| `client/src/types/album.d.ts` 字段与后端序列化一致 | 通过（静态定义，字段逐一核对） |
| 隔离阻断门禁追加 `/albums` | 通过；`client/src/utils/api.js` 仅在既有条件中追加 `url.startsWith('/albums')`，客户端 104 项测试全通过 |
| `client/dev/albums-dev.html` 不进入生产构建 | 通过：构建产物中无 `dev` 目录；未修改路由/导航/页面/主题/Logo |
| 是否修改首页/导航/主题/Logo | **否**（`git diff --stat` 可核对） |

---

## 7. Android API 34「图片上传回调 0 字节」问题跟踪（R48 Run 211 遗留）

### 7.1 现象与证据

- R48 Run 211 首次执行（HEAD `b184d5a`）`android-api34-emulator` 的 `media-upload-image` 失败：`原生回调文件大小不符：0 vs 70`，位于 `scripts/android-emulator-acceptance.mjs:2731`（断言 `nativeFileEvidence.size !== fixture.bytes`）；该步失败导致后续 14 项前置中断，`ACCEPTANCE_GATE_RESULT.ok=false`。
- 同一 Run 重跑（同 HEAD）API34 为 **22/22 pass**，`ACCEPTANCE_GATE_RESULT.ok=true`；R48 结论：runner/模拟器外部瞬时状态，首次失败完整保留、不标记通过。
- R49 检查：本次 R49 改动未触及 `scripts/android-emulator-acceptance.mjs`、`AndroidManifest`、Capacitor 原生层或媒体上传协议；服务端 `POST /api/upload/image` 与该问题无关联（回调发生在上传请求发出之前）。

### 7.2 成因分析（代码级）

1. `window.__fvNativeFile` 由测试脚本在 `input[type=file]` 的 `change` 事件中读取 `e.target.files[0]` 得到；`size: 0` 说明 WebView 的 `WebChromeClient.onShowFileChooser` 回调返回了一个**大小为 0 的 File 对象**，而非脚本伪造或服务端拒绝。
2. 回调就绪条件为 `Boolean(window.__fvNativeFile && window.__fvNativeFile.sha256)`：0 字节文件的 SHA-256 会正常计算为 `e3b0c442…`（空串哈希），因此「回调已到但内容为空」会通过就绪检查，随后被大小断言拦下——这解释了失败信息是「0 vs 70」而不是「未收到回调」。
3. 该现象与 Android 14（API 34）PhotoPicker/DocumentsUI 在模拟器上的瞬时行为一致：MediaStore 扫描/同步尚未稳定时返回的 `content://` URI 可能暂时无法读取真实字节，WebView 侧 `openInputStream` 得到空流。恢复后同一夹具可 22/22 通过，说明不是夹具或断言错误。
4. 现有脚本对「未收到回调」有 3 次重试与回车/坐标兜底；但对「收到 0 字节回调」直接抛错、不重试，因此一次瞬时抖动会放大为整项失败并阻断后续用例。

### 7.3 本阶段处理与结论

- **未修改** Android 验收脚本的断言与流程（不降低门槛、不绕开真实选择器）；该问题保持为已知环境性风险，不随 R49 改变。
- 服务端侧已补充空文件/异常/重试/关联失败用例（C28、C29、S1、S2）：0 字节与伪造内容上传必被 415 拒绝且不残留文件；上传成功但关联失败不产生不可管理的孤立数据；持久化落盘失败整体回滚并可在重试后成功。
- 建议（下一阶段或专项，不在 R49 实施）：
  1. 将「收到回调但 `size===0`」纳入可重试条件（关闭并重新打开选择器，最多 N 次，断言仍要求最终字节数与 SHA-256 完全一致），并把 `nativeFileEvidence` 写入失败证据与报告；
  2. 在夹具推送后增加 MediaStore 可读性探测（`content query`/`content read` 校验字节数=70）再打开选择器；
  3. 保留首次失败记录，不以后续重跑成功覆盖历史结论。

---

## 8. 未覆盖项与残余风险

- 未在本地执行 Android/iOS 真机或模拟器验收（需本地模拟器环境与 CI 托管 runner）；R49 不涉及原生层改动。
- 未新增针对「Cookie + CSRF」传输模式的相册专项用例：相册路由复用既有 `createAuthGuard`，该组合已由既有 `auth-*` 测试覆盖；如后续需要可在下一阶段补充。
- 未做高并发/大数据量压测；乐观锁与单写者模型在功能测试中已验证。
- 未做浏览器端 E2E 的相册界面验证（本阶段无正式 UI）。
