# M09-A.2 技术整改报告（F-01 / F-02 修复、回归测试与服务端兼容方案）

作者：WorkBuddy
授权来源：负责人《M09-A.2 技术缺陷收尾及新版首页验收》
基线：PR #16 HEAD `04ff69680bf2c7f4399711d5dbf95dec04ae3cab`
技术分支：`fix/m09a-album-version-scope`（独立 Draft PR，base 为 `muse/m09a-blocker-fixes`，与 Muse UI 分支完全分离）
代码修复提交 SHA：`f7ebfb3f8ffe83d0ffb2d4645b9324d02f1fa736`（已在该 SHA 的 AppShell 构建产物上提交后重跑 `albums` 套件 8/8 通过；本报告与证据归档于分支顶端证据提交，Draft PR head SHA 为分支最新提交）

---

## 1. 边界遵守说明
- 未修改任何 UI 设计、样式或布局文件（`PhotoViewer.vue`、`HomePage.vue`、`AppShell.vue`、样式表零改动）。
- 未触碰 Muse 正在维护的首页与外壳文件，未改动 Muse 的 `r61-m09a-blockers.test.mjs` 测试文件。
- 未合并 main、未部署；PR #16 分支、PR #17 Muse 分支、PR #18 证据分支保持独立。
- 服务端与接口封装零改动：`server/` 与 `client/src/services/albums.js` 均未修改（第 4 项只交兼容方案）。
- `e2e/interview-reliability-r51.test.mjs` 与 `e2e/interview-audio-durability-r513.test.mjs` 本轮保持原样未改（原因见第 4 节第 5 项）。

## 2. F-01 / F-02 代码修改（唯一改动产品文件：`client/src/yingqin/album/albumStore.js`）
1. **F-01（冲突重取补 `expectedFamilyId`）**：`removePhotos` 内部 `photoStillInAlbum` 的 `listAlbumPhotos` 请求参数补 `expectedFamilyId: expectedFamily(id)`，并在发起分页请求前先检查 `fresh(gen)`（家庭切换后立即停止重取）。
2. **F-02（相册 ID 核对后才使用版本）**：
   - `fetchVersion`：`detail` 为空或 `Number(detail.id) !== Number(albumId)` 时返回 `null`，且不写入 `albumState.detail`。
   - DELETE 200 响应：仅当 `body.album` 存在且 `Number(body.album.id) === Number(albumId)` 时才采用 `body.album.version`；否则调用 `fetchVersion()` 重取目标相册版本，重取仍失败则剩余项以 `album-version-unavailable` fail-closed 停止，绝不发外部版本的 DELETE。
   - `loadDetail`：对 `getAlbum` 返回值同样核对 `detail.id === albumId`，不符时设置 `albumState.error = 'album-identity-mismatch'` 并返回 `null`，不污染详情状态（这是 `removePhotos` 结尾刷新详情的同一 `getAlbum` 入口，避免错误相册详情回填）。

## 3. 第 3 项：新增回归测试（独立文件 `client/tests/r65-m09a2-album-version-scope.test.mjs`）
共新增 **10 个测试用例**，覆盖任务要求的全部四类场景：
- **错误相册 ID**（4 个）：`loadDetail`/`fetchVersion` 返回 `id=999999` 错误详情不写入不采用（0 个 DELETE 发出）；DELETE 200 返回 `album.id=888888, version=555555` 时下一项改用重取的目标版本 42 而非 555555；DELETE 与重取均为外部 id 时首项成功后续项 fail-closed；409 后重取返回外部 id 不重试；另含 `getAlbum` 网络异常 0 请求保护。
- **无效版本**（2 个）：匹配 id 下 `0 / -3 / 2.5 / 'abc' / '' / null / undefined` 全部判无效不发删除；DELETE 返回 `version:0` 即使 id 匹配也重取有效版本后再删下一项。
- **切换家庭**（2 个）：`photoStillInAlbum` 重取请求携带原家庭 `expectedFamilyId=10`（跨页第 1、2 页均带）；重取途中切到新家庭 `20` 时请求只带原家庭 `10`，响应到达后因代际失效立即停手，`stale=true`，后续 DELETE 为 0。
- **连续冲突**（2 个场景组合）：3 项连续 409 版本冲突共发出 `3 × (1+1) = 6` 次 DELETE 后停止不循环，每轮重取均带 `expectedFamilyId=10`；409 重取外部 id 时该项仅 1 次 DELETE 不重试。

## 4. 任务书第一部分各项执行结果与日志索引

### 单测与构建（本分支实测）
| 项目 | 结果 | 日志（`m09a2-evidence/logs/`） |
|---|---|---|
| 客户端全量单测（含 r61 15 项 + 新增 r65 10 项） | **209 / 209 通过**（`CLIENT_ALL_EXIT=0`） | `client-unit-all.log` |
| 根 `npm test` | **37 / 37 通过**（`ROOT_TEST_EXIT=0`） | `root-npm-test.log` |
| 默认构建 `npm run build` | 成功（`BUILD_DEFAULT_EXIT=0`） | `build-default.log` |
| `npm run verify:build` | 通过（`CLIENT_BUILD_RESULT={"ok":true,"errors":0,...}`，`VERIFY_BUILD_EXIT=0`） | `verify-build.log` |
| AppShell 验收构建（`VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1 npm run build`） | 成功（`BUILD_APPSHELL_EXIT=0`） | `build-acceptance.log` |

### 官方 R51.2 / R51.3（默认非外壳构建，本修复分支实测）
- R51.2 **4/4 通过**（`R51_EXIT=0`），日志 `logs/e2e-r51.log`。
- R51.3 **11/11 通过**（`R513_EXIT=0`），日志 `logs/e2e-r513.log`（含三段音频真实回放、失败重试恢复后播放、IndexedDB 异常保护、超时与隔离用例）。
- **第 5 项「适配至新版 AppShell」未执行，原因是前置条件尚未达成**：任务书要求「等待 Muse 完成安全退出入口及测试定位后」再适配。经核查 PR #16 `04ff696` 及 Muse 最新 PR #17 `f88d830` 的 `AppShell.vue` 与全部 `yingqin` 页面，均无调用 `authAPI.logout()` 的退出按钮（`settings.logout` 仅有 i18n 文案），Muse 在 PR #17 也只改了 `m07` 脚本的 `.muse-home` 定位，未交付 R51.2/R51.3 所需的退出定位器。故本轮**未擅改 R51.2/R51.3 测试脚本、未改 Muse 外壳**，保留核心断言原样，待 Muse 交付退出入口与定位规范后再行适配。此项作为明确的**未闭环依赖项**交给 ChatGPT 排期。

### 第 6 项：已验证成功的真实迟到响应与同账号跨家庭隔离用例保留
- 原已验证脚本完整保留入库为 `scripts/m09a2-album-and-isolation-acceptance.mjs`（仅将输出目录参数化到 `M09A2_OUT_DIR`，其余测试逻辑与断言原样保留），不会被 `npm test` 或 CI 自动执行，可随时用 `node scripts/m09a2-album-and-isolation-acceptance.mjs all` 复跑。
- 在 AppShell 验收构建下全量实跑 **15 / 15 通过**（`BROWSER_ALL_EXIT=0`，日志 `logs/browser-all.log`，完整 JSON `m09a2-evidence/browser-all/m09a-custom-results.json`）：
  - **修复验证**：`ALB-03` 由 FAIL 转 PASS（真实 409→重试 200 恢复成功，**冲突重取列表带 `expectedFamilyId=true`**）；`ALB-06` 由 FAIL 转 PASS（**错误 id 详情响应版本用于 DELETE=false、错误 id 删除响应版本用于下一项=false**）。
  - **保留通过的隔离用例**：`GUARD-01`（上传守卫）与 `ISO-01`（真实迟到 200）、`ISO-02`（服务端撤销后真实 401 迟到不伤 B 会话）、`ISO-03`（迟到 500 真实投递无污染）、`ISO-04`（同账号 About 真实切家庭 F1→F2 后 200 迟到隔离）全部通过，均以网络 `requestfinished`/`response`/`fulfillDone` 事件确认真实返回，无固定 sleep 判定。
  - **说明**：全量 15 项脚本运行于代码提交前同一修复源码树的构建产物（脚本 `testedSha` 字段因 git HEAD 尚未提交而记为基线 `04ff696`）；代码提交 `f7ebfb3f8ffe83d0ffb2d4645b9324d02f1fa736` 后已重跑 AppShell 下 `albums` 套件复核提交源码，**8/8 全部通过（退出码 0），JSON 内 `testedSha` 精确等于 `f7ebfb3f8ffe83d0ffb2d4645b9324d02f1fa736`**（见 `post-commit-albums/`）。

## 5. 第 4 项：服务端纵深防御兼容性方案（不改接口契约）
完整方案见同目录 `M09A2_SERVER_COMPATIBILITY_PLAN.md`，要点：
1. **`baseVersion` 可省略**：建议「观测日志 → 非破坏响应头预告 → 环境开关 `ALBUM_REMOVE_REQUIRE_BASE_VERSION` 灰度（返回既有 `409 missing-base-version` 结构）→ 全量默认开启」四阶段；若开启开关，前端需把 `missing-base-version` 纳入与 `version-conflict` 相同的一次重取重试白名单，并同步更新服务端省略版本返回 200 的既有测试。回滚仅需关闭开关。
2. **`getAlbum` 家庭作用域校验**：服务端 `getAlbum` 增加**可选** `expectedFamilyId`（不传时行为 100% 不变，传错返回既有 409 `family-scope-mismatch`）；客户端 `getAlbum(albumId, params = {})` 仅在显式传参时带 query。前端本次 F-02 已用「核对返回 `detail.id === albumId`」在前端闭环兜住版本误用，服务端可选项可独立排期解耦上线。
- **本次未改任何服务端代码、路由或 API 封装，未改变任何接口契约。**

## 6. CI 跨平台说明与交付证据清单
- PR #16 CI 失败系 2 个 macOS runner 排队 15 分钟未获分配被取消（非测试失败），本次不以此豁免或关闭任何跨平台必测项；本分支已在本机 Windows 环境补齐全部客户端/根单测、默认与 AppShell 构建、R51.2/R51.3 及 15 项浏览器实证。Linux 与 macOS 跨平台项仍需在 GitHub CI 可用环境中通过，本 Draft PR 将触发独立 CI 供核查。
- 证据目录 `m09a2-evidence/`：
  - `logs/`：客户端全量单测、根测试、默认与验收构建、`verify-build`、R51.2/R51.3、浏览器 15 项全量日志。
  - `browser-all/`：提交前同源码树 15 项完整 JSON 与运行截图（含 `ALB-03` 重取成功、`ALB-06` 错误 id 保护等）。
  - `post-commit-albums/`：代码提交后（`testedSha` 等于代码提交 SHA）在 AppShell 构建下重跑相册套件的 JSON 与日志，用于闭环确认提交产物身份。
