# M09-A Windows 本地技术验收报告（PR #16）

- **验收对象**：PR #16（Draft PR，head 分支 `muse/m09a-blocker-fixes`，base 分支 `muse/v01-integrated-experience` @ `00989ffd60d715a02380f99545702e07425fa5b0`）
- **指定测试 SHA**：`04ff69680bf2c7f4399711d5dbf95dec04ae3cab`
- **复核方式**：交付前 `git ls-remote origin refs/pull/16/head` 实测仍为 `04ff69680bf2c7f4399711d5dbf95dec04ae3cab`；本地独立 worktree `git rev-parse HEAD` 完全一致。
- **测试工作区**：`C:\Users\16560\WorkBuddy\2026-12-26-16-02-12\FamilyVault-m09a-test`（detached HEAD，与 `FamilyVault-v01-experience` 的 V0.1 预览完全隔离）
- **工作区改动状态**：相对 `04ff696` 产品代码 `git diff` 为 **0 个文件**（未修改、未提交任何产品代码、既有测试或配置）。为便于 ChatGPT 在 GitHub 复核，全部测试脚本与证据仅作为新增文件提交到独立证据分支 `test/m09a-acceptance-evidence-04ff696` 并发起目标为 `muse/m09a-blocker-fixes` 的 Draft PR（未合并任何分支、未部署）；本机另保留未入库的 `client/dist-nonshell/`（默认构建产物改名备份）与 `m09a-npm-ci.log`。
- **边界遵守**：未合并 main、未部署、未新建修复分支（按任务权限「提交复现证据与修复方案，经协调后建立独立技术分支实施」执行），未做任何 UI/视觉设计或布局改动；原 V0.1 本地预览（前端 `http://127.0.0.1:5274/`、API `http://127.0.0.1:3101`）交付前复测均返回 HTTP 200。

---

## 1. 验收结论（结论先行）

**结论：核心技术链路整体达标，建议「有条件通过」——采访可靠性、原声持久化、上传离开守卫、跨账号/同账号跨家庭切换后旧异步任务的真实返回隔离、照片移除与回收站恢复、持续 409 限重试、桌面鼠标与手机触屏主路径预览均已实证通过；但任务书补充检查中有 2 项确认未通过（均在 `client/src/yingqin/album/albumStore.js`），需完成最小修复并复验后再关闭对应补充检查项。**

1. **通过的硬指标**
   - 单元与构建：R61 相册版本专项单测 **15/15**，客户端全部单测 **199/199**，根 `npm test` **37/37**；默认构建与 AppShell 验收构建均成功，默认构建 `npm run verify:build` 通过（`CLIENT_BUILD_RESULT={"ok":true,...}`）。
   - 官方采访专项（非外壳默认构建）：R51.2 **4/4 通过**，R51.3 **11/11 通过**（含原 3 项失败用例复验通过）。
   - 自定义真实浏览器实证（**在开启 Muse AppShell 的验收构建下运行**）：共 15 项，**13 项通过、2 项失败**（`SUMMARY {"total":15,"pass":13,"fail":2}`，脚本按失败项如实返回退出码 `CUSTOM_ALL_EXIT=1`）。
   - **旧异步任务真实返回验证（任务书重点）**：旧采访上传的 200 迟到成功、撤销令牌后的服务端真实 401 迟到、投递 500 迟到失败、同账号切家庭后的 200 迟到成功，**全部通过 Playwright 网络事件与响应投递完成状态确认「真实返回了浏览器网络层」**（`requestfinished` + `response` 状态码 + `fulfillDone=true`），**不以固定等待时间作为通过判据**。返回后新账号/新家庭的 token 保持有效（`/api/auth/me`=200）、无旧数据写入新作用域本地/服务端/DOM，页面零未捕获错误。
2. **确认的 2 项未通过（补充检查项）**
   - **F-01（ALB-03，中低风险 P2）**：并发 409 `version-conflict` 自动重取并重试主流程成功，但冲突后重取照片列表请求 `GET /api/albums/:id/photos?page=1&pageSize=100` **漏传 `expectedFamilyId`**（`albumStore.js:292`）。同次正常 `loadDetail` 请求有带 `expectedFamilyId=4`。
   - **F-02（ALB-06，中风险 P2）**：返回相册身份校验缺失——`fetchVersion` 对 `getAlbum` 返回的 `id=999999` 错误相册仍采信其 `version=987654`；DELETE 200 响应中塞入 `album.id=888888` 时也直接采信其 `version=555555`，并真实用于后续发往当前相册的 DELETE 请求体 `baseVersion`，最终导致移除失败（用户界面显示「1 张照片移除失败，已保留选中，请重试」）。**服务端乐观锁仍拦截非法版本，不会因此跨相册误删数据**，属于客户端契约校验/健壮性缺口。
3. **官方 e2e 与 Muse 外壳的选择器耦合（必须区分「产品失败」与「测试脚本未适配新外壳」）**
   - 在 AppShell 验收构建下直接运行官方 R51.2 / R51.3：结果为 0/4、0/11，**但 15 个用例全部在 `loginUI` 辅助函数第 128 / 161 行等待旧首页文案 `当前用户：${displayName}` 超时（15s）失败**，尚未进入任何采访业务断言。日志：`e2e-r51-appshell.log`（`R51_APPSHELL_EXIT=1`）、`e2e-r513-appshell.log`（`R513_APPSHELL_EXIT=1`）。
   - 即使修复登录断言，R51.3 `runSwitchDuringUpload`（第 997 行）仍硬编码点击旧首页 `退出` 按钮；经核实 Muse AppShell 组件树中**没有调用 `authAPI.logout()` 的退出按钮**（仅有 icon 定义与 i18n 文案未被组件引用）。该入口缺口属于 Muse UI/UX 范围，建议 Muse 明确退出入口设计。
   - 官方 R51.3 用例 10/11 本身亦存在任务书指出的方法缺陷：用例 10 名为「上传中切换家庭」，实现（第 993–1000 行）实际也是「标签 2 退出 A、登录 B」换账号（与用例 11 流程重复）；两例均以固定 `page.waitForTimeout(2600)` 收尾判定隔离，未确认旧上传响应是否真实返回。本次已由自定义实证测试用真实网络事件 + 真实同账号 About 加入家庭切换予以补足。

---

## 2. 测试环境、构建开关与复现命令

### 2.1 环境
- OS：Windows（win32，Git Bash）；浏览器：本机 Microsoft Edge（`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`）。
- Node.js：`v24.20.0`，npm `11.19.0`（路径 `C:\Users\16560\AppData\Local\Microsoft\WinGet\Packages\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\node-v24.20.0-win-x64`）。
- 所有浏览器测试均为真实 Edge 进程 + 真实 `server/src/app.js` `startServer(0)` 生产模式服务 + 独立临时 SQLite/上传目录，未连接正式数据库。

### 2.2 两种构建模式的区别（关键背景）
`client/src/yingqin/featureFlag.js` 的 `resolveYingqinUiFlag` 要求 `VITE_YINGQIN_UI === '1'` 且（开发环境或 `VITE_YINGQIN_UI_ACCEPTANCE === '1'`）才启用 Muse AppShell 与 `/yingqin/albums*` 路由。

| 构建模式 | 命令 | 结果 | 产物位置 |
|---|---|---|---|
| 默认非外壳构建 | `npm run build` | 成功（`BUILD_EXIT=0`，precache 101） | 原 `client/dist` 已改名为 `client/dist-nonshell` 备份（`logs/build.log`） |
| Muse AppShell 验收构建 | `VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1 npm run build` | 成功（`BUILD_ACCEPTANCE_EXIT=0`，precache 101） | 当前 `client/dist`（`logs/build-acceptance.log`） |

- 官方 R51.2 / R51.3 的 **4/4、11/11 通过日志产生于默认非外壳构建**。
- 自定义实证脚本全部有效结果均产生于 **AppShell 验收构建**（相册路由 `/yingqin/albums/:id` 存在，直接点击 Muse `.yq-photo`、多选工具栏、回收站 UI；采访在 `/interview` 真实录音按钮与麦克风仿真下完成）。
- 注：构建过程中曾因沙箱批量删除保护拦截 Vite 清空 `dist/assets`（>50 文件），已通过 `mv client/dist client/dist-nonshell` 目录改名方式解决，未删除任何产品源文件。

### 2.3 主要复现命令（在工作区根目录执行）
```bash
# 单元测试与构建校验
node --test client/tests/r61-m09a-blockers.test.mjs
node --test client/tests/*.test.mjs
npm test
npm run verify:build

# 官方采访专项（非外壳构建或适配选择器后的外壳构建）
node --test e2e/interview-reliability-r51.test.mjs
node --test e2e/interview-audio-durability-r513.test.mjs

# 自定义浏览器/接口实证（支持 all / albums / viewer / iso）
node m09a-evidence/m09a-acceptance.mjs all
# 失败数 > 0 时退出码为 1；完整结构化结果写入 m09a-evidence/m09a-custom-results.json
```

---

## 3. 测试结果汇总矩阵

### 3.1 单测、构建与官方 e2e

| 项目 | 构建/范围 | 结果 | 退出码 | 证据日志 |
|---|---|---|---|---|
| R61 M09-A 版本专项单测 | `client/tests/r61-m09a-blockers.test.mjs` | 15/15 通过 | 0 | `logs/r61-unit.log` |
| 客户端全量单测（含 R61） | `node --test client/tests/*.test.mjs` | 199/199 通过 | 0 | `logs/client-unit-all.log` |
| 根目录 `npm test` | 冒烟/边界/计划对比/R50 静态/R51 标志等 | 37/37 通过 | 0 | `logs/root-npm-test.log` |
| 默认构建 `verify:build` | 非外壳 `client/dist` | 通过（precache 101） | 0 | `logs/verify-build.log` |
| R51.2 采访可靠性专项 | 非外壳默认构建 | 4/4 通过 | 0（`R51_EXIT=0`） | `logs/e2e-r51.log` |
| R51.3 原声持久化专项 | 非外壳默认构建 | 11/11 通过 | 0（`R513_EXIT=0`） | `logs/e2e-r513.log` |
| R51.2 采访可靠性专项 | AppShell 验收构建 | 0/4（全部卡在 `loginUI` 旧首页文案选择器超时，未进入业务） | 1（`R51_APPSHELL_EXIT=1`） | `logs/e2e-r51-appshell.log` |
| R51.3 原声持久化专项 | AppShell 验收构建 | 0/11（同上，全部卡在 `loginUI` 第 161 行） | 1（`R513_APPSHELL_EXIT=1`） | `logs/e2e-r513-appshell.log` |

### 3.2 自定义 AppShell 构建实证（15 项：13 PASS / 2 FAIL）

权威结果文件：`m09a-evidence/m09a-custom-results.json`；权威日志：`logs/m09a-custom-acceptance-final.log`（末尾 `CUSTOM_ALL_EXIT=1`）。
> 说明：`logs/m09a-custom-acceptance.log`、`m09a-custom-results-run1.json` 与 `logs/m09a-viewer-probe*.log` 为排查脚本自身参数/断言笔误及触屏手势环境过程中的中间记录，仅作过程留痕，不作为最终结论依据。最终全量运行前已修正脚本的用户名前缀含 `-`（服务端限制 4–20 位字母数字下划线）、`forceStatus` 参数未解构、`overlapPx` 读取层级笔误与退出码恒 0 四处脚本问题，全量重跑无脚本异常、无实例锁心跳报错。

| 编号 | 测试项 | 结果 | 核心实测数据与证据截图（均在 `screens/`） |
|---|---|---|---|
| ALB-01 | 单张 + 批量移除（UI 真实点击）及回收站恢复 | **PASS** | 初始 8 张 → 单张删除后 7 张 → 批量删 3 张后 4 张（请求体 `baseVersion` 严格 10→11→12 递增且均带 `expectedFamilyId=2`，均 200）→ 回收站 4 项恢复后相册回到 8 张。截图：`m09a-alb01-after-single-remove.png`、`m09a-alb01-after-batch-remove.png`、`m09a-alb01-trash-before-restore.png`、`m09a-alb01-trash-after-restore.png` |
| ALB-02 | 补充契约：版本缺失/非法、`expectedFamilyId`（接口实测观察） | **PASS（契约观察项）** | `listAlbumPhotos` 错 `expectedFamilyId` → 409 `family-scope-mismatch`；`getAlbum` 带错 `expectedFamilyId` query → **200**；`baseVersion=0` / `'abc'` → 400 `invalid-base-version`；**省略 `baseVersion` → 200 且照片被真实软删**（服务端 `required:false`，见 O-1） |
| ALB-03 | 真实并发 409 自动重取重试 + 冲突重取列表 `expectedFamilyId` 检查 | **FAIL（F-01）** | 外部 PATCH 将版本 7→8；首笔 DELETE `{baseVersion:7,expectedFamilyId:4}` 获真实 409；自动重取后第二笔 `{baseVersion:8,expectedFamilyId:4}` 返回 200，恢复成功剩 5 张。**但冲突重取列表 URL 为 `/api/albums/3/photos?page=1&pageSize=100`（无 `expectedFamilyId`），正常 `loadDetail` URL 则带 `expectedFamilyId=4`**。截图：`m09a-alb03-after-real-409-retry.png` |
| ALB-04 | 持续并发 409：仅重试一次、不无限循环、保留照片与选中 | **PASS** | 持续 409 下 DELETE 总尝试 **2 次**（首发 1 + 重试 1）即停止，服务端仍 5 张，提示「已移除 0 张照片；1 张照片移除失败，已保留选中，请重试」。截图：`m09a-alb04-persistent-409-kept.png` |
| ALB-05a | 前端版本保护：`version=null` 异常响应 | **PASS** | 发出 **0** 个 DELETE 请求，服务端仍 4 张，保留选中。截图：`m09a-ALB-05a-version-unavailable.png` |
| ALB-05b | 前端版本保护：`version='abc'` 非数字字符串 | **PASS** | 发出 **0** 个 DELETE 请求，服务端仍 4 张，保留选中。截图：`m09a-ALB-05b-version-unavailable.png` |
| ALB-05c | 前端版本保护：`version=0` | **PASS** | 发出 **0** 个 DELETE 请求，服务端仍 4 张，保留选中。截图：`m09a-ALB-05c-version-unavailable.png` |
| ALB-06 | 返回相册身份校验（`getAlbum` / DELETE 响应 `album.id`） | **FAIL（F-02）** | `getAlbum` 返回 `{id:999999, version:987654}` 时客户端把 `987654` 用于发往真实相册的 DELETE（`baseVersion:987654`）；DELETE 200 响应塞入 `{album:{id:888888,version:555555}}` 时下一项 DELETE 实测请求体 `baseVersion` 序列为 `[6, 555555, 7]`。截图：`m09a-alb06-wrong-id-getalbum.png`、`m09a-alb06-wrong-id-del-response.png` |
| VIEW-DESK | 桌面 1440×1024 真实鼠标点击翻页（横/竖/超宽） | **PASS** | 三种比例下 prev/next 按钮均在 1440 视口内，真实 `page.mouse.click` 按钮中心坐标双向翻页计数器变化成功（如 `1/3→2/3→1/3`、`2/3→3/3→2/3`、`3/3→2/3→3/3`），图片元素边界在视口内，Escape 可关闭。截图：`m09a-view-desk-landscape-after-mouse-click.png`、`m09a-view-desk-portrait-after-mouse-click.png`、`m09a-view-desk-ultrawide-after-mouse-click.png` |
| VIEW-TOUCH | 手机 390×844 真实 `touchscreen.tap` 与左右滑动 | **PASS（附边缘手势观察 O-3）** | prev/next 中心点击 `3/3→2/3→3/3`、`1/3→2/3→1/3`、`2/3→3/3→2/3` 全通过；按钮均在 390 屏内且水平重叠像素 ≤0（实测 `overlapPx=-286`）；中央区域（x=120↔270）左右滑手势翻页与返回全部成功。截图：`m09a-view-touch-landscape-after-swipe.png`、`m09a-view-touch-portrait-after-swipe.png`、`m09a-view-touch-ultrawide-after-swipe.png` |
| GUARD-01 | 上传期间站内路由离开安全守卫 | **PASS** | 挂起上传期间点击返回被 `onBeforeRouteLeave` 阻止，停留在 `/interview` 并出现「录音正在上传处理中，请等它完成后再离开」，草稿 `pendingJobs` 保留该任务 ID；放行后响应真实 `requestfinished`（服务端 200），再次返回成功离开至 `/`。截图：`m09a-guard-blocked-upload.png`、`m09a-guard-after-release-back.png` |
| ISO-01 | 跨标签换账号 A→B，旧上传 200 真实迟到返回 | **PASS** | 旧 200 真实投递（`fulfillDone=true`、`response=200`、`requestfinished=true`）；两标签 token 均为 B，A 内容/任务 ID 在 B 的本地/页面/DOM 无残留，无隔离阻断。截图：`m09a-iso01-p1-before-release.png`、`m09a-iso01-p2-before-release.png`、`m09a-iso01-p1-after-release.png`、`m09a-iso01-p2-after-release.png` |
| ISO-02 | 服务端撤销 A 令牌并换 B 后，旧上传真实打服务端返回 401 | **PASS** | `/api/auth/logout` 撤销 A（200）→ 旧请求放行 `route.continue()` 真实送达服务端拿到 **真实 HTTP 401**（`gotResponse=true,status=401`）；B token 未被清除，B `/api/auth/me`=200，`isolationBlock=null`，B DOM/本地无 A 数据。截图：`m09a-iso02-p1-after-real401.png`、`m09a-iso02-p2-after-real401.png` |
| ISO-03 | 跨标签换账号，旧上传迟到 500 失败分支 | **PASS** | 服务端已完成接收（内部 200）后按设定投递 500 失败响应给页面（`responses=[{status:500}]`、`requestfinished` 发生）；B 本地/DOM 无残留，B token 与 A 旧页读取 token 一致。截图：`m09a-iso03-p1-after-500.png`、`m09a-iso03-p2-after-500.png` |
| ISO-04 | 同账号跨标签切家庭 F1→F2（About 页真实加入+确认弹窗）+ 旧 200 迟到 | **PASS（附行为说明，见 §4）** | 第二标签 `/about` 填邀请码、点加入、在「加入新家庭…旧家庭家史数据完整保留…生成可恢复归档」弹窗点「确认加入」：F1=18 → F2=19，localStorage `ACTIVE_FAMILY_KEY` 与服务端 `familyId` 均为 19；旧 200 放行后真实投递返回（`responses=[{status:200}]`、`requestfinished`）；F2 本地无草稿键、服务端无 F1 数据、DOM 干净、无隔离阻断。截图：`m09a-iso04-family-join-confirm.png`、`m09a-iso04-p1-before-release.png`、`m09a-iso04-p1-after-release.png`、`m09a-iso04-p2-f2-interview.png` |

---

## 4. 旧异步任务「真实返回 / 安全取消」验证方法说明（重点核查项）

### 4.1 为什么旧官方测试不满足要求
官方 R51.3 在 `releaseUpload()` 后仅执行 `await page.waitForTimeout(2600)`，未监听 `requestfinished` / `requestfailed` / `response`，也未检查响应是否投递到页面。如果请求在守卫拦截或组件卸载后仍挂起未返回，2600ms 后页面「看起来干净」会形成假阳性。

### 4.2 本次自定义脚本的双模式事件确认机制
脚本 `startHeldInterviewUpload`（`m09a-evidence/m09a-acceptance.mjs`）使用两种真实网络拦截模式：

1. **`fetchFirst` 模式（用于 200 迟到、500 迟到投递分支）**
   - 路由拦截器先执行 `await route.fetch()`，让真实请求**先到达服务端并完成真实处理**（服务端真实落盘原声文件并返回 200 JSON，记录 `serverStatus=200` 与服务端生成的 `.webm` 文件名）。
   - 然后将响应挂在内存 `gate` Promise 上，不投递给页面；此期间执行跨标签换号或切家庭。
   - 放行时执行 `route.fulfill(...)`，并用三重信号确认返回真实发生：`tracker.fulfillDone === true`、`tracker.fulfillError === null`、页面 `response` 事件捕获到预期 HTTP 状态、`page.waitForEvent('requestfinished')` 完成 Promise 为 `true`。上述任一不满足即判失败。
2. **`gateBeforeFetch` 模式（用于服务端真实 401 分支）**
   - 请求进入路由后先挂起（**尚未发往服务端**），然后在服务端调 `/api/auth/logout` 真实撤销 A 当前 token，再完成标签 2 登录 B。
   - 放行后调用 `route.continue()` 让浏览器请求真实发到服务端，服务端因令牌已撤销真实返回 **401**，由页面 `response` 事件确认 `status=401`。

### 4.3 判定依据与页面状态关系
- 通过判据中网络部分 100% 依赖上述网络/投递事件与状态码，不以固定 sleep 推断任务已完成。事件确认后仅执行 3 帧 `requestAnimationFrame` 渲染同步及约 600–800ms 的收尾稳定窗口（让 Vue 处理已到达的 axios promise 与消息持久化），随后读取 localStorage、DOM、页面内 `fetch('/api/auth/me')` 结果做断言。
- 隔离通过的代码级原因（静态核实与实测一致）：
  - `api.js` 响应拦截器对成功响应校验 `__authToken` / `__authEpoch`，旧会话响应被 `staleSessionError` 拒绝；401 响应仅在 `requestSessionMatchesCurrent(config)` 时才执行 `clearSession`，否则仅打 `__sessionStale` 标记——这就是 ISO-02 中旧请求真实返回 401 却不清除 B 的 token 的直接原因。
  - `App.vue` 按 `sessionEpoch` 绑定路由组件 `:key`，会话失效/换号后旧 `InterviewPage` 被卸载（`pageAlive=false`），即使后续有回调也不会写入新页面；`isSameActiveScope(scopeStart)` 进一步拦截过期作用域写入。
  - 附带观察：主 axios `request` 实例的 `uploadAudio` 未挂接 `signal`/`trackInFlightController`，因此会话失效时旧上传请求**并不会被客户端 AbortController 主动取消网络**，而是依赖上述「继续完成网络返回 + 响应层拒绝/作用域校验丢弃结果」机制。实测该机制在 200/401/500 三条真实返回路径上均有效。
- **ISO-04 的如实过程记录**：在第二标签通过 About UI 执行 `joinFamilySafely` 时，`storage.switchFamily` 按既有设计对 F1 本地作用域做预归档（`prepareArchive`/`archiveScope`）并清理旧作用域键（`clearScopeAfterArchive`），同时写入新 `ACTIVE_FAMILY_KEY=19`。跨标签 `storage` 同步后，标签 1 的旧 `InterviewPage` 实例在放行前已经发生重挂载（旧探针 `dataset.m09aInst` 消失变为 `null`，草稿横幅与消息数均为 0，F1 旧音频本体在此前 `route.fetch()` 阶段已由服务端以 F1 家庭身份成功接收落盘）。放行旧 200 后网络确认返回，标签 1 最终 URL 为 `/login`（未出现页面未捕获错误），标签 2 处于 F2 采访页且本地/服务端/DOM 均无 F1 残留，F2 token 正常、`isolationBlock` 为空。结论：**跨家庭隔离目标达成（无串数据），且旧家庭原声在服务端 F1 已保存**；至于归档到本地的 F1 草稿中该条 `pendingJob` 记录切回 F1 后是否可恢复重试，见 §7 未验证事项。

---

## 5. 未通过项根因、证据与最小修复方案（待协调实施）

### 5.1 F-01：冲突重取照片列表漏传 `expectedFamilyId`（ALB-03）
- **代码位置**：`client/src/yingqin/album/albumStore.js` 第 289–300 行（`photoStillInAlbum`）：
  ```js
  const body = assertBody(await deps.albumsApi.listAlbumPhotos(albumId, { page, pageSize: 100 }))
  ```
- **根因**：正常加载详情 `loadDetail` 调用列表接口时传了 `expectedFamilyId: expectedFamily(id)`（`albumStore.js:135` 定义为 `Number(id.familyId)`），`client/src/services/albums.js` 的 `pickPaging` 与服务端 `listAlbumPhotos` 均支持该参数；但 409 冲突分支里的 `photoStillInAlbum` 自行调用 `listAlbumPhotos` 时只传了 `{ page, pageSize: 100 }`。
- **风险说明**：单实例服务端按用户 membership 过滤照片，日常不会返回跨家庭数据；但若用户在其他设备切换了家庭、本标签页尚未来得及收到会话/存储同步的极短窗口内发生 409 冲突，重取请求未声明预期家庭作用域，服务端会直接按当前新 membership 返回照片（不会返回 409 `family-scope-mismatch` 提醒本端家庭已变）。补上参数后即可与服务端已有的家庭作用域守卫对齐。
- **最小修复**：在参数中增加 `expectedFamilyId: expectedFamily(id)`（见下方补丁）。

### 5.2 F-02：异常相册响应的身份（id）未校验即采用其版本（ALB-06）
- **代码位置**：`client/src/yingqin/album/albumStore.js` 两处：
  1. 第 273–278 行 `fetchVersion`：
     ```js
     const fetchVersion = async () => {
       const detail = dataOf(await deps.albumsApi.getAlbum(albumId))
       if (!fresh(gen)) return null
       if (detail && Number(detail.id) === Number(albumId)) albumState.detail = detail
       return validAlbumVersion(detail?.version) // ← 身份不符（detail.id != albumId）时仍返回了它的 version
     }
     ```
  2. 第 315–319 行 DELETE 成功后更新版本：
     ```js
     albumVersion = validAlbumVersion(body.album?.version) // ← 未校验 body.album.id === albumId
     ```
- **真实复现证据**（非纯静态推断，已在真实浏览器抓到网络请求体）：
  - A 组：真实相册 `realDetail.id` 为 8，拦截 `getAlbum` 返回 `id=999999, version=987654`，客户端随后向真实相册 `/api/albums/8/photos/:itemId` 发出含 `"baseVersion":987654` 的 DELETE。
  - B 组：在首项 DELETE 真实 200 响应中把 `album` 改为 `id:888888, version:555555`，客户端下一项 DELETE 请求体 `baseVersion` 实测为 `555555`（`delBodiesB` 序列 `[{baseVersion:6,expectedFamilyId:9}, {baseVersion:555555,expectedFamilyId:9}, {baseVersion:7,expectedFamilyId:9}]`；注：`delBodiesA` 数组因脚本监听器未注销也混录了 B 组两条，但 `987654` 仅出现在 A 阶段，证据唯一）。
  - 后果表现：非法版本被真实服务端乐观锁以 409 拒绝，消耗掉唯一一次重试额度，用户界面显示「已移除 0 张照片；1 张照片移除失败，已保留选中，请重试」（见截图）。即：**不会越权删除其他相册照片，但会造成正常移除操作异常失败**。

### 5.3 建议最小补丁（仅改单文件、不改任何 UI/视觉/布局）

> **修改权限与分工说明（重要）**：以下补丁**尚未实施**。目标文件 `client/src/yingqin/album/albumStore.js` 属于 Muse 相册模块（PR #16 正在修改的文件），对应单测文件 `client/tests/r61-m09a-blockers.test.mjs` 亦为 R61 共用测试文件。根据《多 AI 协作协议 V2.0》「不同时修改相同文件、涉及共同文件先确认修改权归属」及本次任务「提交复现证据及修复方案，经协调后建立独立技术分支实施」的要求，建议先由项目负责人/Muse 确认 `albumStore.js` 在本轮技术修复中的修改权归属；确认后 WorkBuddy 可从 `04ff69680bf2c7f4399711d5dbf95dec04ae3cab` 切出独立技术分支（建议名 `fix/m09a-album-version-scope`）实施并回归。

```diff
--- a/client/src/yingqin/album/albumStore.js
+++ b/client/src/yingqin/album/albumStore.js
@@ -273,8 +273,9 @@ export async function removePhotos(albumId, items) {
   const fetchVersion = async () => {
     const detail = dataOf(await deps.albumsApi.getAlbum(albumId))
     if (!fresh(gen)) return null
-    if (detail && Number(detail.id) === Number(albumId)) albumState.detail = detail
-    return validAlbumVersion(detail?.version)
+    // 身份校验：非本相册详情或空详情一律不采信其版本（fail-closed）
+    if (!detail || Number(detail.id) !== Number(albumId)) return null
+    albumState.detail = detail
+    return validAlbumVersion(detail.version)
   }
@@ -289,7 +290,8 @@ export async function removePhotos(albumId, items) {
   const photoStillInAlbum = async (itemId) => {
     let page = 1
     for (;;) {
-      const body = assertBody(await deps.albumsApi.listAlbumPhotos(albumId, { page, pageSize: 100 }))
+      const body = assertBody(await deps.albumsApi.listAlbumPhotos(albumId, {
+        page, pageSize: 100, expectedFamilyId: expectedFamily(id)
+      }))
       if (!fresh(gen)) return false
@@ -312,7 +314,10 @@ export async function removePhotos(albumId, items) {
         }))
         if (!fresh(gen)) { result.stale = true; return result }
         result.removed += 1
-        albumVersion = validAlbumVersion(body.album?.version)
+        // 身份校验：响应 album 存在但 id 非当前相册时不采信其版本，改走 fetchVersion 重取
+        const retAlbum = body.album
+        const retIdOk = retAlbum == null || Number(retAlbum.id) === Number(albumId)
+        albumVersion = retIdOk ? validAlbumVersion(retAlbum?.version) : null
         if (albumVersion == null) {
           try { albumVersion = await fetchVersion() } catch { albumVersion = null }
```

- **修复后的预期行为（可用现有自定义脚本验证）**：
  - ALB-03：`conflictRefetchUrl` 将变为 `.../api/albums/3/photos?page=1&pageSize=100&expectedFamilyId=4`，`refetchHasExpected=true`。
  - ALB-06：`fetchVersion` 遇到外部 id 返回 `null`，本次冲突重试不再发出携带 `987654` 的 DELETE；DELETE 200 携带外部 `album.id` 时不采用 `555555`，改调 `fetchVersion` 获取本相册真实版本（若仍被注入外部 id 则 fail-closed 停止连打并保留照片）。
- **建议同步补充的单测**（加入 `client/tests/r61-m09a-blockers.test.mjs`，与补丁同分支提交）：
  1. `getAlbum` 返回 `{ id: 999, version: 99999 }`（非本相册）→ 后续 DELETE 请求体绝不出现 `99999`；
  2. DELETE 200 响应 `body.album.id` 非本相册但 `version` 合法 → 下一项 DELETE 的 `baseVersion` 来自重新 `getAlbum` 的本相册真实版本，而非外部版本；
  3. 触发一次 409 后，断言 `listAlbumPhotos` mock 收到的第二参数包含 `expectedFamilyId: <当前家庭id>`。

---

## 6. 其他补充检查与观察项（不阻断 PR #16 主流程，建议记录）

1. **O-1（服务端纵深防御，中低优先级）照片移除 `baseVersion` 服务端非必填**
   - 位置：`server/src/services/albums.js:858` `removeAlbumPhotoPersisted` 调用 `checkBaseVersion(album, params.baseVersion, { required: false })`（相册软删除第 535 行同样为 `required:false`）。
   - 实测：省略 `baseVersion` 返回 200 并真实软删照片（`deletedAt` 已写入）；而 `baseVersion: 0` 或 `'abc'` 均返回 400 `invalid-base-version`；版本不一致返回 409 且 body 带 `reason:'version-conflict'` 与 `currentVersion`。
   - 评价：前端正常移除路径已被 `albumStore` 强制校验正整数版本（ALB-05a/b/c 证明非法版本前端发出 **0** 个请求），因此前端用户正常操作不会触发无版本删除；但服务端少了一层乐观锁强制保护。若改为 `required: true`，服务端会统一返回 409 `missing-base-version`（`checkBaseVersion` 第 352 行已有该分支）。改动服务端契约前需核查是否有旧客户端或既有测试省略 `baseVersion`，建议作为独立技术议题协调，不与本次前端最小补丁捆绑。
2. **O-2 `getAlbum` 接口全链路不支持 `expectedFamilyId`**
   - 位置：客户端 `client/src/services/albums.js:115-117` `getAlbum(albumId)` 不传 query；服务端路由 `server/src/routes/albums.js:102-105` 与服务函数 `server/src/services/albums.js:446-455` `getAlbum` 均未接收/执行 `checkExpectedFamily`（对比 `listAlbumPhotos` 会执行，错家庭返回 409 `family-scope-mismatch`）。
   - 实测：`GET /api/albums/:id?expectedFamilyId=<错误家庭>` 返回 200。
   - 评价：本次前端最小补丁通过 `Number(detail.id) === Number(albumId)` + `fresh(gen)`（校验当前 userId/familyId 未变）已能阻止异常响应版本污染，不必强依赖改 `getAlbum` 契约；如需与 `listAlbumPhotos` 完全对称，可作为后续服务端加固项由协调后另行实施。
3. **O-3 手机预览「边缘起点的右滑」会被浏览器返回手势抢占（观察项，交 Muse 评估）**
   - 在首轮触屏探针中，从屏幕偏左位置 **x=80** 起点向右滑到 x=320（模拟右滑看上一张）时，浏览器（Chromium 移动仿真）触发了历史回退手势，页面从 `/yingqin/albums/:id` 整页退回 `/`（查看器随之消失，`window` 重建，现场截图 `m09a-view-touch-landscape-ERROR.png` 即退回首页的画面；跨文档 `console` 追踪证实发生了完整文档重载，非 Vue 应用内点击关闭）。
   - 改为图片中央区域（x=120↔270）滑动后，**在未修改任何产品代码/样式的条件下**三种比例左滑/右滑全部通过（`touchMoved=true, swipeMoved=true`）；触屏点击左右方向按钮亦全部通过。额外做了一次仅在页面内存注入 `touch-action: pan-y` 的对照实验，滑动正常翻页且查看器保持打开。
   - 分析：`PhotoViewer.vue` 第 10 行 `.yq-viewer__stage` 绑定了 `@touchstart`/`@touchend`，但 CSS 未声明 `touch-action: pan-y`（第 75 行）也未在 touchmove 阻止默认行为。真实手机浏览器上，靠近屏幕左边缘开始的右滑也可能与系统/浏览器「返回上一页」手势竞争。
   - 建议归属：`.yq-viewer__stage` 的 `touch-action` / `overscroll-behavior` 属于交互样式，按分工建议由 **Muse** 在确认不影响纵向滚动与现有视觉的前提下评估是否补充 `touch-action: pan-y`（或 `overscroll-behavior-x: contain`）。WorkBuddy 未做任何改动。
4. **O-4 Muse AppShell 缺少可见的「退出登录」入口，导致官方多标签换号脚本无法直接运行**
   - 实测与静态检索：`authAPI.logout()` 在 `client/src` 中仅被旧 `HomePage.vue` 与 `IsolationFailurePage.vue` 调用；`client/src/yingqin` 下只有 `icons.js` 的 logout 图标和 `i18n` 的 `settings.logout*` 文案，没有任何组件渲染退出登录按钮。新外壳首页也不存在旧首页的 `当前用户：xxx` 文案。
   - 影响：真实用户若要切换账号，在新外壳下没有明确的退出入口（本次自定义跨标签换号测试是通过第二标签直接打开 `/login` 登录页填表登录 B 完成，`authAPI.login` 内部正确归档 A 旧作用域，行为本身验证通过）。
   - 建议归属：UI 入口与设置页结构属于 **Muse** 范围；建议 Muse 明确是否补齐退出入口，同时测试侧后续可将 `e2e/` 公共登录/退出辅助函数适配为兼容新旧两套外壳。

---

## 7. 未验证事项（如实记录）

1. **AppShell 外壳下官方 R51.2/R51.3 全部 15 个细分用例未逐一直接通过**：因脚本硬编码 `当前用户：`（15 例）与旧首页「退出」按钮（R51.2 第 449 行、R51.3 第 997 行）且底部 tab 定位器依赖 `.van-tabbar-item`，在 Muse 外壳下未进入业务断言。非外壳构建 15 个用例全过；AppShell 构建下本次通过自定义脚本覆盖了录音→停止→音频上传→草稿 `pendingJobs`→守卫→隔离的关键链路，但**未在 AppShell 外壳下逐一重跑三段原声回放刷新恢复、超时结束采访等全部官方细分场景**。共享的 `InterviewPage.vue` 业务逻辑本身未因外壳不同而改变。
2. **真机硬件触屏未测**：手机端验证基于桌面 Edge 的移动仿真（`viewport:390x844, hasTouch:true, isMobile:true, deviceScaleFactor:2` + `page.touchscreen.tap` + CDP `Input.dispatchTouchEvent`），未在实体 iOS Safari / Android Chrome 设备上验证真实系统级边缘返回手势优先级与手感。
3. **切家庭后 F1 归档内采访待传草稿的可恢复性未验证**：ISO-04 证实了切家庭时不污染 F2、服务端 F1 已接收旧原声，但 `storage.switchFamily` 已将 F1 本地活动草稿清理并写入归档键；切回 F1 后该归档草稿中的采访音频条目能否完整恢复并重新挂载到采访页，本次未做断言。
4. **服务端 `baseVersion` 改为 `required:true` 的兼容性影响未评估实施**：仅确认存在该开关与既有 409 `missing-base-version` 分支，未改动服务端验证全量服务端测试。
5. **浏览器覆盖面**：仅使用 Windows 本机 Edge（Chromium）；未运行 Firefox / WebKit。
6. **视觉还原度与 UI 设计验收不在本次结论范围**：按 V2.0 协议（视觉验收与功能验收分开）及「不进行任何自主 UI 设计」要求，本报告不对像素/配色/排版做通过性裁定（截图仅供复核参考）。

---

## 8. 证据目录索引

所有证据位于 `FamilyVault-m09a-test/m09a-evidence/`，已原样归档到独立证据分支（本目录之外零新增产品改动；`M09A-Acceptance-Evidence.zip` 为本地便捷下载包，不重复提交进 git）：

- 报告与结构化结果：
  - `M09A_ACCEPTANCE_REPORT.md`（本文件）
  - `m09a-custom-results.json`（最终权威 15 项完整请求/响应/几何/存储证据）
  - `m09a-custom-results-run1.json`（首轮过程留痕备份）
  - `m09a-acceptance.mjs`（可复跑的自定义验收脚本）
- 日志（`logs/`）：
  - `build.log`、`build-acceptance.log`、`verify-build.log`
  - `r61-unit.log`、`client-unit-all.log`、`root-npm-test.log`
  - `e2e-r51.log`、`e2e-r513.log`（非外壳通过日志）
  - `e2e-r51-appshell.log`、`e2e-r513-appshell.log`（AppShell 下卡在旧选择器的真实对照日志）
  - `m09a-custom-acceptance-final.log`（最终权威自定义全量日志，`CUSTOM_ALL_EXIT=1` 对应 2 项真实未通过）
- 运行截图（`screens/`，共 32 张 PNG，含桌面 1440×1024 与手机 390×844 原始 780×1688@2x 图像）：
  - 相册移除/恢复/409/版本异常/错误身份：`m09a-alb01-*`、`m09a-alb03-*`、`m09a-alb04-*`、`m09a-ALB-05*`、`m09a-alb06-*`
  - 预览桌面鼠标与手机触屏：`m09a-view-desk-*`、`m09a-view-touch-*`（`*-ERROR.png` 为边缘右滑触发浏览器回退的现场）
  - 上传守卫与旧任务隔离：`m09a-guard-*`、`m09a-iso01-*`、`m09a-iso02-*`、`m09a-iso03-*`、`m09a-iso04-*`
- GitHub CI 原始取证（`ci/`，7 个 JSON）：
  - `check-runs-04ff696.json`、`check-suites-04ff696.json`、`workflow-run-52746283207.json`
  - `job-163251715396.json`、`job-163251715354.json` 及对应 `annotations-*.json`（含 GitHub 官方 runner 未获取注解）

---

## 9. PR #16 CI 整体失败原因分析（任务书第 6 项，GitHub API 实时取证）

### 9.1 结论（结论先行）
**PR #16 当前 head `04ff69680bf2c7f4399711d5dbf95dec04ae3cab` 的 CI 整体结论为 `failure`，唯一原因是 2 个 macOS 任务因 GitHub 托管 runner 容量不足、排队 15 分钟未分配到 runner 而被平台自动 `cancelled`。不是代码编译失败、不是测试断言失败、不是并发互斥取消、也不是 job 超时。凡是真正跑起来的 16 个任务全部 100% 通过（另 1 个按设计跳过），没有任何一个步骤报红。**

### 9.2 核查入口与原始标识
- GitHub Actions Run：[`52746283207`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52746283207)（`event=pull_request`，`head_sha=04ff6968...`，`run_attempt=1`）
- 时间线：创建于 `2026-12-30T12:05:14Z`（北京时间 20:05:14），结束更新于 `12:20:17Z`（总耗时约 15 分 03 秒）
- Check Suite：`142652188998`，`status=completed`，`conclusion=failure`（GitHub 对含 `cancelled` 任务的 workflow 整体结论会判为 `failure`）
- Commit Status API：`state=pending, total_count=0`（本仓库使用 Checks API，不走旧 Status API）

### 9.3 19 个检查项逐项状态分布
| 状态 | 数量 | 检查项 |
|---|---|---|
| `success` | **16** | `build-and-smoke`、`windows-ntfs-recovery (Windows NTFS)`、`node-runtime-compat (Node 24)`、`node-runtime-compat (Node 26)`、`docker-deploy-acceptance`、`cookie-e2e-and-migration`、`browser-cookie-cross-platform (windows-latest / chromium)`、`browser-cookie-cross-platform (macos-latest / webkit)`、`android-build-acceptance`、`android-emulator-acceptance (API 26/34/36)` 共 3 项、`android-cookie-webview-acceptance (API 26/34/36)` 共 3 项、`android-api24-feasibility` |
| `skipped` | **1** | `android-api24-emulator`（job `163252486046`，名称明确注明「当前官方下限 API 26 故按设计跳过」，属预期行为） |
| `failure` | **0** | **无任何测试或构建任务失败** |
| `cancelled` | **2** | ① `browser-cookie-cross-platform (macos-15-intel / chromium)`（job `163251715396`）<br>② `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)`（job `163251715354`） |

### 9.4 两个 `cancelled` 任务的硬证据
两个任务的时间与执行器状态完全一致：

| 指标 | job `163251715396` | job `163251715354` |
|---|---|---|
| `runs-on` labels | `["macos-15-intel"]` | `["macos-latest"]` |
| `started_at` → `completed_at` | `12:05:15Z` → `12:20:16Z`（整 15 分 01 秒） | `12:05:15Z` → `12:20:16Z`（同一秒被取消） |
| `runner_id` / `runner_name` | **`0` / `""`（从未分配 runner）** | **`0` / `""`（从未分配 runner）** |
| `steps` 数组 | **`[]`（一步都未执行）** | **`[]`（一步都未执行）** |
| 配置超时 `timeout-minutes` | 30 分钟（未触及） | 75 分钟（未触及） |
| GitHub Check Annotation（failure） | `The job was not acquired by Runner of type hosted even after multiple attempts` | `The job was not acquired by Runner of type hosted even after multiple attempts` |
| GitHub Check Annotation（notice） | — | `Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.` |

补充排除项：
- `.github/workflows/ci.yml` 全文**没有 `concurrency` / `cancel-in-progress` 配置**，排除新提交触发旧任务被取消。
- 同时段的 `browser-cookie-cross-platform (macos-latest / webkit)`（job `163251715318`）成功拿到 macOS runner 并 `success`，说明并非所有 macOS 池全部不可用，而是 `macos-15-intel` 与 `macos-latest`（arm64，官方 notice 明确提示 arm64 容量紧张）在 20:05–20:20 时段排队无可用机器。

### 9.5 处理建议（本次未擅自触发重跑）
1. **无需修改 PR #16 代码**。在 GitHub Actions 页面打开 Run `52746283207`，点击 **Re-run failed jobs**（只会重跑 2 个被取消的 job，其余 16 个已通过结果保留）即可恢复 CI 绿勾。
2. 若重跑仍遇 `macos-15-intel` 排队取消，可错峰重跑或核查仓库/组织是否配置可用 larger runner。不建议把这类真实平台验收 job 改成 `continue-on-error: true`（会掩盖真实 macOS 失败）。是否调整 CI 策略由负责人与 ChatGPT 决定。

---

## 10. 已修复问题、未解决问题与修改文件清单（任务书第 7 项）

### 10.1 已修复并经本次验证的问题（PR #16 相对基线 `00989ffd` 的既有修复，WorkBuddy 负责验证）
1. **照片预览显示与翻页按钮交互**：PR #16 在 `PhotoViewer.vue` 将图片设为 `min-width:0; width:auto; max-width:100%; height:100%; object-fit:contain`、舞台 `position:relative; overflow:hidden` 并区分桌面/手机翻页按钮定位。实测桌面三比例鼠标点击（`2/3→3/3→2/3` 等）与手机三比例触屏按钮 tap + 中央滑动翻页均通过，prev/next 按钮均在屏内（`8..52` 与 `338..382`，宽 44px），间距无重叠（`overlapPx=-286`）。
2. **相册 409 乐观锁冲突自动恢复与限重试**：实测首笔 DELETE `{baseVersion:7}` 真实 409 → 自动重取版本 8 → 第二笔 `{baseVersion:8}` 200 恢复成功；持续 409 时严格只尝试 **2 次**（1 次原始 + 1 次重试），并保留选中态提示「N 张照片移除失败，已保留选中」。
3. **上传期间路由离开守卫**：上传挂起期间 SPA 离开被 `onBeforeRouteLeave` 拦截并弹出提示、采访草稿与现场保留；上传放行完成后可正常返回（`GUARD-01` PASS）。
4. **原声持久化与异常保护既有修复（R51.2 / R51.3）**：在默认非外壳构建下 15 个官方用例全部通过（含真实浏览器回放、IndexedDB 三种异常不误报已保存、beforeunload 拦截、写入失败保留原声不重复上传等）。

### 10.2 未解决问题清单（本次均未修改产品代码，待协调后处理）
| 编号 | 级别 | 位置 / 归属 | 问题摘要 | 当前状态与下一步 |
|---|---|---|---|---|
| F-01 | P2 | `client/src/yingqin/album/albumStore.js:292`（Muse 相册模块） | 冲突重取照片列表 `listAlbumPhotos` 漏传 `expectedFamilyId`（ALB-03） | 补丁见 5.3；**待协调修改权**后在独立分支实施 |
| F-02 | P2 | `client/src/yingqin/album/albumStore.js:273-278, 315`（Muse 相册模块） | `fetchVersion` 与 DELETE 200 `body.album.version` 未校验 `id === albumId` 即采信版本（ALB-06），错误版本真实进入 DELETE `baseVersion` | 补丁见 5.3；服务端乐观锁兜底不误删；**待协调修改权** |
| O-01 | 观察 | `server/src/services/albums.js:878`、`server/src/routes/albums.js` | 照片移除 `baseVersion` 服务端 `required:false`（省略返回 200 并软删）；`getAlbum` 链路不支持 `expectedFamilyId`（错家庭仍 200） | 契约纵深防御建议，需与负责人确认是否改 `required:true` 及全量兼容测试，未捆绑前端补丁 |
| O-02 | 观察 | `client/src/yingqin/album/PhotoViewer.vue` `.yq-viewer__stage`（Muse UI/交互） | 手机左边缘（x=80）右滑触发 Chromium 历史回退直接退出预览回首页（有现场截图 `m09a-view-touch-landscape-ERROR.png`）；未改前中央滑动全通过 | 建议 Muse 评估 `touch-action: pan-y` 或手势策略；WorkBuddy 不擅自改 UI |
| O-03 | 观察 | Muse AppShell 组件树 + `e2e/interview-*.mjs` | AppShell 无调用 `authAPI.logout()` 的退出按钮；官方 e2e `loginUI` 断言 `当前用户：`（15 例全卡此）与「退出」按钮导致 AppShell 下 0/4、0/11（未进入业务断言） | 退出入口设计属 Muse；e2e 选择器适配需与 Muse 确认归属后再改测试脚本 |
| O-04 | CI 环境 | GitHub Actions macOS runner 池 | 2 个 macOS job 排队 15 分钟未获 runner 被取消，使 CI 整体判 `failure` | 非代码缺陷；建议在 GitHub 上 Re-run failed jobs（见第 9 节） |

### 10.3 WorkBuddy 本次修改文件清单（产品代码 0 个）
- **修改的既有产品/测试/配置文件：0 个**。`client/`、`server/`、`e2e/`、根配置与 `.github/` 相对 `04ff69680bf2c7f4399711d5dbf95dec04ae3cab` 完全未改动。
- **新增入库文件：共 61 个，全部位于 `m09a-evidence/` 新增目录下**（提交在独立分支 `test/m09a-acceptance-evidence-04ff696`，PR 目标分支 `muse/m09a-blocker-fixes`）：
  1. 报告与脚本/结果（4 个）：`M09A_ACCEPTANCE_REPORT.md`、`m09a-acceptance.mjs`、`m09a-custom-results.json`、`m09a-custom-results-run1.json`
  2. `logs/`（18 个）：`build.log`、`build-acceptance.log`、`verify-build.log`、`r61-unit.log`、`client-unit-all.log`、`root-npm-test.log`、`e2e-r51.log`、`e2e-r513.log`、`e2e-r51-appshell.log`、`e2e-r513-appshell.log`、`m09a-custom-acceptance.log`（首轮）、`m09a-custom-acceptance-final.log`（最终权威）、`m09a-viewer-probe.log` / `probe2` / `probe3`（触屏定位探针）、以及 `logs/nonshell-partial/` 3 个早期非外壳误跑留痕文件
  3. `screens/`（32 张 PNG 运行截图）：完整文件名见 Git 提交树及第 11.3 节核心截图清单
  4. `ci/`（7 个 GitHub CI API 原始 JSON）：见第 8 节末尾清单
- **本机保留但不提交进 git 的文件**：`M09A-Acceptance-Evidence.zip`（便捷下载压缩包）、`m09a-npm-ci.log`（根目录安装日志）、`client/dist`（当前为 AppShell 验收构建产物，`.gitignore` 忽略）与 `client/dist-nonshell/`（早前默认非外壳构建的目录改名备份，避免沙箱批量删除拦截）。

---

## 11. 交付 7 项要求快速对照索引与双端预览截图清单

### 11.1 七项要求定位表
| 用户要求 | 本报告位置 / 直接证据 |
|---|---|
| 1. 实际测试分支与完整 SHA | 报告头部 + 本节 11.2（测试基线 `04ff6968...`；证据分支与提交 SHA 见 PR 说明） |
| 2. R51.2、R51.3 全部测试结果 | 第 3.1 节 + 本节 11.2（非外壳 4/4 与 11/11 逐项名称和耗时；AppShell 对照失败原因与日志路径） |
| 3. 采访原声保存、回放及家庭隔离证据 | R51.2/R51.3 用例 1/2/3/4 等（本节 11.2）+ 第 4 节（ISO-01/02/03/04 网络层真实返回与隔离指标）+ `screens/m09a-iso*` |
| 4. 单张/批量删除、409 冲突、回收站恢复 | 第 3.2 节 `ALB-01`（8→7→4→恢复 8，版本 10→11→12）、`ALB-03`（真实 409→重取→200，附 F-01）、`ALB-04`（持续 409 限 2 次尝试保留选中）、`ALB-05a/b/c`（非法版本 0 请求）、`ALB-06`（F-02） |
| 5. 预览电脑端与手机端实际运行截图 | 本节 11.3 清单及 `screens/m09a-view-desk-*.png`、`screens/m09a-view-touch-*.png` |
| 6. PR #16 CI 整体失败原因分析 | 第 9 节（16 pass / 1 skipped / 0 fail / 2 cancelled，附 GitHub 官方 capacity 注解与链接） |
| 7. 已修复、未解决问题及修改文件清单 | 第 10 节（产品代码 0 修改，仅新增 `m09a-evidence/` 61 个证据文件） |

### 11.2 官方 R51.2 / R51.3 逐项结果（运行于默认非外壳 `npm run build` 产物）
R51.2（`logs/e2e-r51.log`，总耗时 32.95s，`pass 4 / fail 0`，`R51_EXIT=0`）：
1. `✔ P0-01 + P2-01：三段录音采访，最后一段上传/转写中点击结束 → 最后一段保留、时长累计正确、刷新后三段原声可回放`（14.54s）
2. `✔ P0-02：本地保存失败不显示成功、不清空、不增加次数；重试/双击不重复创建记录`（4.37s）
3. `✔ P1-01 + P1-02：原声上传失败保留本机并可重试；刷新后草稿与待上传原声可恢复`（3.67s）
4. `✔ 隔离：切换账号/家庭后，采访记录与草稿不串家庭`（9.22s）

R51.3（`logs/e2e-r513.log`，总耗时 96.29s，`pass 11 / fail 0`，`R513_EXIT=0`）：
1. `✔ 真实回放：三段可区分的音频在浏览器中真实播放（元数据/进度/结束/无解码错误/刷新后仍可播放）`（27.41s）——**原声真实回放直接证据**
2. `✔ 真实回放：原声上传失败后重试恢复，恢复后的音频仍可真实播放（含刷新后）`（10.92s）——**重试恢复后回放证据**
3. `✔ IndexedDB 不可用：原声仅内存 + 上传失败 → 明确警示、可重试保存到本机/重新上传，禁止误报已保存`（4.13s）
4. `✔ IndexedDB 写入配额不足：原声仅内存暂存并明确警示，不误报已保存；原声可重新上传`（4.01s）
5. `✔ IndexedDB 事务失败：原声仅内存暂存并明确警示，不误报已保存；原声可重新上传`（3.96s）
6. `✔ 原声仅处于内存时尝试退出：beforeunload 拦截、结束采访需确认；可取消；明确确认后仅保留文字`（5.01s）
7. `✔ 原声上传成功但草稿写入失败：保留原声与已上传结果，提供重试保存且不重复上传`（3.46s）
8. `✔ 原声上传成功但历史记录更新失败：保留原声与已上传结果，重试保存不重复上传（双击也仅一次）`（6.21s）
9. `✔ 上传任务超时：结束采访有上限并反馈，保留现场与原声恢复能力，可稍后重试结束`（14.63s）
10. `✔ 上传中切换家庭：旧任务返回后不写入新家庭，B 家庭无草稿/记录残留`（7.92s）——*注：实现实为换账号+固定 2600ms 等待，已由 ISO-04 真实同账号切家庭补足*
11. `✔ 切换账号后旧异步任务返回（失败分支）：不得污染新账号/新家庭数据`（7.87s）

AppShell 对照日志：`logs/e2e-r51-appshell.log`（0/4，`R51_APPSHELL_EXIT=1`）、`logs/e2e-r513-appshell.log`（0/11，`R513_APPSHELL_EXIT=1`），15 例均卡在 `loginUI` 等待 `当前用户：` 15s 超时（详见第 1.3 与第 7 节）。

### 11.3 照片预览电脑端与手机端实际运行截图清单
电脑端（1440×1024 视口，真实鼠标 `.click()`；`VIEW-DESK` PASS）：
- 横屏 16:9：`m09a-view-desk-landscape-after-mouse-click.png`（计数 `2/3 → 3/3`）
- 竖屏 3:4：`m09a-view-desk-portrait-after-mouse-click.png`（计数 `3/3 → 2/3`）
- 超宽 21:9：`m09a-view-desk-ultrawide-after-mouse-click.png`（计数 `1/3 → 2/3`）

手机端（390×844 CSS 视口，截图原始像素 780×1688 @2x，`hasTouch:true, isMobile:true`；真实 `touchscreen.tap` + CDP `dispatchTouchEvent` 滑动；`VIEW-TOUCH` 未改产品代码下 PASS）：
- 横屏 16:9：`m09a-view-touch-landscape-after-swipe.png`（tap `2/3→3/3→2/3`，左滑至 `3/3`、右滑回 `2/3`）
- 竖屏 3:4：`m09a-view-touch-portrait-after-swipe.png`（tap `3/3→2/3→3/3`，右滑至 `2/3`、左滑回 `3/3`）
- 超宽 21:9：`m09a-view-touch-ultrawide-after-swipe.png`（tap `1/3→2/3→1/3`，左滑至 `2/3`、右滑回 `1/3`）
- 左边缘右滑触发浏览器返回的现场留痕（非主路径失败，观察项 O-02）：`m09a-view-touch-landscape-ERROR.png`

