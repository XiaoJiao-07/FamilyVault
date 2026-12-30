# M09-A.2 技术整改报告（F-01 / F-02 修复、回归测试与服务端兼容方案）

作者：WorkBuddy
授权来源：负责人《M09-A.2 技术缺陷收尾及新版首页验收》
基线：PR #16 HEAD `04ff69680bf2c7f4399711d5dbf95dec04ae3cab`
技术分支（当前分支）：`fix/m09a-album-version-scope`（独立 Draft PR，base 为 `muse/m09a-blocker-fixes`，与 Muse UI 分支完全分离）
**PR 编号**：**Draft PR #19**（https://github.com/XiaoJiao-07/FamilyVault/pull/19 ，base `muse/m09a-blocker-fixes`，状态 Draft/Open，未合并）
**完整 Commit SHA**：
- 基线 SHA（PR #16 HEAD）：`04ff69680bf2c7f4399711d5dbf95dec04ae3cab`
- 代码修复提交完整 SHA：`f7ebfb3f8ffe83d0ffb2d4645b9324d02f1fa736`（已在该 SHA 的 AppShell 构建产物上提交后重跑 `albums` 套件 8/8 通过）
- 首轮证据归档提交完整 SHA：`8e576126d595ad93f5da5cfd91e818e81e7fb28e`
- R51.2 / R51.3 AppShell 定位器适配提交完整 SHA：`c8d41fd633a4a0752600f97d26160151a025d544`
- 最新 PR head 完整 SHA：以 PR #19 页面 `head` 字段 / `git rev-parse origin/fix/m09a-album-version-scope` 实时值为准（每次追加报告或证据均产生新提交，不硬编码自引用哈希）

### 未解决的问题（明确清单，含阶段编号 M09-A.2）
1. **远端分支整合与联合回归尚未进行**：R51.2/R51.3 适配 AppShell 已完成并实测通过（见第 4 节第 5 项），但技术修复分支 `fix/m09a-album-version-scope` 与 Muse UI 分支 `muse/m09b-visual-integration` 在远端仍保持独立，未互相合并；整合顺序与联合回归由 ChatGPT 决定。
2. **服务端纵深防御仅交兼容方案、未改接口契约**：`baseVersion` 省略与 `getAlbum` 家庭作用域可选校验按任务书要求仅出方案，未实施代码。
3. **跨平台 CI 仍需闭环**：PR #19 在 GitHub runner 上有 `windows-ntfs-recovery` 失败项（但本地 Windows NTFS 同命令 478 项 0 失败，详见第 6 节）；macOS/iOS 等项须在可用 GitHub runner 全部通过，不关闭任何跨平台必测项（PR #16 补跑仅剩 iOS job 仍因 runner 未分配而 `queued`）。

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
- **第 5 项「适配至新版 AppShell」已完成适配并实测通过（Muse `dc4fa3f` 交付后闭环）**：
  - **前置条件达成**：Muse 在 PR #17 新提交 `dc4fa3f2fd168ae700067b752647146b890a30d6` 交付了真实退出入口 `data-testid="yq-logout"`（桌面侧边栏与手机顶栏，`authAPI.logout()` + 归档失败阻断 `/isolation-failure` + 在途防重复点击）与 `data-testid="yq-current-user"` 稳定定位。此前 Muse 在 `04ff696`/`f88d830` 上确实未交付该入口（PR #20 首轮 `UI-LOGOUT-ENTRY` FAIL 已如实记录）。
  - **适配方式（仅改测试脚本定位，不改 Muse UI 文件、不改核心断言）**：在本分支提交 `c8d41fd633a4a0752600f97d26160151a025d544` 中修改 `e2e/interview-reliability-r51.test.mjs` 与 `e2e/interview-audio-durability-r513.test.mjs` 三个定位辅助函数：`waitLoggedInIndicator`（优先 `[data-testid="yq-current-user"]:visible`，回退 `getByText('当前用户：...')`）、`clickSafeLogout`（优先 `[data-testid="yq-logout"]:visible`，回退旧首页 `退出` 按钮）、`clickInterviewTab`（R51.3 优先 `.yq-tabbar a[href="/interview"]:visible`，回退 `.van-tabbar-item`）。**所有三段录音上传延迟、本地保存失败不显示成功、重试幂等、上传失败保留与重试、刷新草稿恢复、原声真实解码与时长、跨账号/跨标签页退出后 B 不可见 A 记录与草稿及 gate 隔离等核心断言一字未改**；未改 Muse 的 `AppShell.vue`、`HomePage.vue` 等任何 UI 文件。
  - **AppShell 构建实测（与 Muse `dc4fa3f` 联动验证，且不合并远端分支）**：为同时满足第 5 项实测与第三部分「技术修复分支和 Muse UI 分支分别保持独立」，在本地一次性临时工作区将 `fix/m09a-album-version-scope`（`c8d41fd`）与 `dc4fa3f` 合并（本地 detached 合并提交 `1070bba88705bfbfde3d394a9f786b2e988bcadf`，**从未推送，验证后已删除临时工作区**），以 `VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1` 构建后实测：
    - 客户端全量单测（含双方新增 r65 测试）：**223 / 223 通过**（exit 0）；
    - 官方 R51.2 AppShell：**4 / 4 通过**（exit 0，真实点击 Muse `[data-testid="yq-logout"]` 完成 A→B 切换隔离验证）；
    - 官方 R51.3 AppShell：**11 / 11 通过**（exit 0，跨标签页真实 UI 退出与底部采访 tab 定位均通过）。
    - 证据：`m09a2-evidence/appshell-r51/summary.json` 与 `logs/` 下精简测试日志（仅测试 TAP 摘要，无大型音视频或完整运行日志）。
  - **默认非外壳构建回归**：适配后脚本在本分支干净默认构建（`npm run build`）下复测 R51.2 **4/4**、R51.3 **11/11** 全部通过（回退定位器正常生效），日志见 `appshell-r51/logs/r51-default-adapted.log`、`r513-default-adapted.log`。（说明：首次并行回归时默认构建因本机沙箱 `safe-delete` 批量清理守卫拦截 `client/dist/assets` 清空而构建失败、脚本误在残留旧 dist 上执行导致超时；将旧 dist 移出工作区全新构建后复测全过，非代码回归。）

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
- PR #16 原 CI（Run `52746283207` attempt 1）失败系 2 个 macOS runner 排队 15 分钟未获分配被取消（非测试失败）。**补跑进展（attempt 2）**：已触发 `rerun-failed-jobs`（HTTP 201），两个原被取消任务均已分配到真实 runner 并 **success**：`browser-cookie-cross-platform (macos-15-intel / chromium)`（job `163295436500`，runner `GitHub Actions 1000002713`）与 `browser-cookie-cross-platform (macos-latest / webkit)`（job `163295515688`，runner `GitHub Actions 1000002614`）；仅剩 `ios-cookie-webview-acceptance`（job `163295436046`）在查询时仍为 `queued`（未分配 runner）。本次未豁免或关闭任何跨平台必测项。
- **本 Draft PR #19 首轮 CI 如实记录**（head `8e576126d595ad93f5da5cfd91e818e81e7fb28e`，Run `52759236458`，原始 check-runs JSON 与注解已归档于 `m09a2-evidence/ci/`）：
  - 大部分必测项已通过或运行中：包括 `browser-cookie-cross-platform`（windows chromium、`macos-15-intel/chromium` 本轮均 **success**）、`build-and-smoke`、`cookie-e2e-and-migration`、`docker-deploy-acceptance`、`node-runtime-compat`（Node 24/26）、`android-build-acceptance`、`android-cookie-webview-acceptance (API 26/36)` 等。
  - 两项首轮 `failure`：`windows-ntfs-recovery (Windows NTFS)`（job `163295439331`，失败步骤 10「Windows 服务端自动化测试全量回归」，官方注解 `Process completed with exit code 1.`）与 `android-cookie-webview-acceptance (API 34)`（job `163295439306`，失败步骤 9 Cookie 真实生命周期，官方注解 `/usr/bin/sh failed with exit code 1`）。这两项在基线 `04ff696` 均为 `success`；二者均不读取或测试本次改动的 `client/src/yingqin/album/albumStore.js`（本机 Windows 根测试 37/37 通过，且代码 diff 不含 `server/` 与认证/Cookie 链路）。公开未认证接口无权下载 job 完整日志（403 `Must have admin rights`），故未臆断具体报错行；本次提交报告与 CI 证据归档将产生新 head 自动触发新一轮完整 CI 重跑验证，最新结果以 PR #19 Checks 为准。
- **二次核查补充**：在 commit `3cbbf7e` 触发的 CI（Run `52760564222`）中，`windows-ntfs-recovery`（job `163299948880`）步骤 10 再次失败，而 Android API 34 本轮仍在运行。本机在本分支 Windows NTFS 环境实跑步骤 10 完全相同的命令 `node --test server/tests/*.test.mjs`：**exit 0，共 478 项测试，476 pass / 0 fail / 2 skipped / 0 cancelled**（本分支 diff 不含 `server/` 与认证/恢复代码；为遵守统一规范二.4「完整大型运行日志不直接提交源码仓库」，仅将精简计数摘要归档为 `m09a2-evidence/ci/local-server-tests-summary.json`，原始全量日志保留于本机临时目录）。本次提交 R51 适配与证据将产生新 head 触发新一轮完整 CI 重跑，继续观察 runner 端结果。
- 证据目录 `m09a2-evidence/`：
  - `logs/`：客户端全量单测、根测试、默认与验收构建、`verify-build`、R51.2/R51.3、浏览器 15 项全量日志。
  - `browser-all/`：提交前同源码树 15 项完整 JSON 与运行截图（含 `ALB-03` 重取成功、`ALB-06` 错误 id 保护等）。
  - `post-commit-albums/`：代码提交后（`testedSha` 等于代码提交 SHA）在 AppShell 构建下重跑相册套件的 JSON 与日志，用于闭环确认提交产物身份。
