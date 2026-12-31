# W11 —— 映亲统一UI版本接入与完整体验验收 · 验收报告

- **阶段编号**：W11
- **当前分支**：`integration/w11-ui-unification`
- **接入基线**：Muse Draft PR #25（分支 `muse/m11-ui-unification`），指定 HEAD `8344ae19a381b77bfc996cddea69388429c0160f`
  - 接入前已核对本地分支 HEAD、远端 `refs/heads/muse/m11-ui-unification` 与 `refs/pull/25/head` 三者均为 `8344ae19a381b77bfc996cddea69388429c0160f`，并直接基于该提交创建本整合分支。
- **代码与证据提交 SHA（Commit 1）**：`b351c11cc28c3c9304137f4a411493eff96bbaf2`
- **最新 head 说明**：最新 head 为仅追加本报告 `docs/ai-collaboration/W11_UNIFIED_UI_ACCEPTANCE_REPORT.md` 的文档提交（Commit 2，完整 SHA 见 PR #26 顶部 `head.sha` 与分支远端指针；应用代码、测试与截图证据与 Commit 1 完全一致，无任何差异）。
- **PR 编号与链接**：Draft PR #26 —— https://github.com/XiaoJiao-07/FamilyVault/pull/26
  - PR base 选 `muse/m11-ui-unification`，使 PR diff 仅包含 WorkBuddy 本轮的适配、非视觉最小修复、测试脚本与证据报告，不重复夹带 Muse PR #25 自身的提交。
- **纪律确认**：未合并 `main`、未正式部署、未重置体验数据库/体验数据、未修改 Muse 视觉模板/CSS/布局/配色/导航文案。报告与截图统一归档本仓库，未混入 `client/` 或安装包，截图均为虚构测试数据并压缩为 JPEG quality=85，未写入任何真实密码、Token 或 API Key。

---

## 1. 最新体验版运行信息（供负责人实际体验）

- **体验地址**：`http://localhost:3290` 或 `http://127.0.0.1:3290`
- **体验账号**：沿用原体验账号 `chenxiaojue`（密码沿用既有体验密码未改），当前家庭仍为「陈家」。其他体验账号均保留。
- **一键启动脚本**：仓库根目录 `start-yingqin-v01.cmd`（启动）、`stop-yingqin-v01.cmd`（停止），用法未变。
- **运行模式**：Vite 生产构建，`VITE_YINGQIN_UI=1` 且 `VITE_YINGQIN_UI_ACCEPTANCE=1`（PWA precache 115 项）。
- **持久化与未重置核验**：
  - 状态目录仍为 `.w10-experience/`（`seeded.json` 时间戳保持初始种子时间未变，`config.json` 未改，持久 JWT/MEDIA 密钥沿用）。
  - F08 通过真实执行 `stop-yingqin-v01.cmd` 与 `start-yingqin-v01.cmd` 重启验证：旧进程退出、新 node 进程接管 3290，冷浏览器重新登录后此前创建的相册/照片/胶囊/传家宝/地点/故事/采访历史原声全部完整保留。
  - 交付前最终状态：`.w10-experience/server.pid` 与运行中进程 PID 一致（重启后记录为 `13188`，若后续由负责人手动脚本重启则以 `.w10-experience/server.pid` 为准），HTTP 200，`POST /api/auth/login` 用原账号登录成功且 `GET /api/family` 返回「陈家」。
- **关于旧测试数据**：全量验收在 3290 真实库中以 `chenxiaojue` 新增了一批带 `W11` 前缀的虚构测试数据（相册、胶囊、传家宝、采访记录等），同时保留了原有种子相册与照片；隔离覆盖导入恢复测试（F09）在独立临时目录与随机端口执行，未覆盖 3290 库。

---

## 2. 完整功能验收结果（真实页面操作，9/9 通过）

全量脚本：`scripts/w11-full-functional.mjs`；最终结果：`w11-evidence/results/w11-full-functional.json` 与同名 `.log`（**9/9 PASS**）。

| 编号 | 验收项 | 结果 | 关键实测内容与结论 |
|---|---|---|---|
| F01 | 登录、首页与公共框架 | PASS | UI 登录进入 `/`；酒红方 Logo `BrandMark variant="app"`（38×38，SVG `<rect fill="#682337" rx="14">`）；桌面主导航 9 项 + 底部回收站/设置可达；首页封面与最近上传图片加载；家庭下拉 4 个菜单项；通知铃铛禁用态并标注规划中。 |
| F02 | 相册创建、上传、删除与恢复 | PASS | 页面新建相册、真实上传 2 张照片、编辑名称/描述、设封面、照片查看器与信息面板；照片勾选删除并从回收站恢复；相册经服务端软删除接口删除后在回收站 UI 点击「恢复相册」回到列表（`uiDeleteAlbumButtons=0` 记为产品缺口，见 §7）。 |
| F03 | AI 采访、原声录存回放、草稿恢复与退出保护 | PASS | 添加采访对象进入会话，发送文字形成草稿后刷新出现 `.draft-banner`，点击「继续这段采访」恢复；录存 2 段原声（fake media stream），未保存警示为 0；完成采访入历史记录并在历史中真实播放音频（`audio.paused=false`）。 |
| F04 | 家庭故事与年份导出 | PASS | 故事列表读取正常，为对话段标注 `1985` 年份成功，导出 `.txt` 文件内容与故事一致。 |
| F05 | 家庭记忆中心与全部记忆模块 | PASS | 记忆中心收纳卡片与「规划中」标注正常，`{family}` 字面量占位 bug 已修复；时光胶囊创建（日历选择日期）、传家宝创建（Picker 选类型）、家族图谱添加成员与图谱/树视图切换、记忆地点跳转地图选点新增（无云账号时「智能识别」如实提示需连接云账号）、家族年轮、全局搜索均通过真实 UI 验证。 |
| F06 | 数据档案、设置中心与安全退出 | PASS | `/archive` 正常；`/yingqin/settings` 7 个入口均为合法内部路径；中英文切换显示 `Settings`/`设置`；深色主题背景实测 `rgb(23, 20, 22)`（`#171416`）；设置页安全退出后旧 Token 请求返回 401，重新登录成功。设置中心 3 项入口同跳 `/about` 记 UX 缺口（§7）。 |
| F07 | 注册、家庭切换与家庭归档恢复 | PASS | 新用户在 UI 注册（输入带空格小写邀请码规范化后成功建号入家庭）；通过邀请码切换到新家庭后服务端生成 `family_join_archives` 归档；调用既有归档恢复 API（含媒体快照与 SHA-256 校验）成功切回原家庭；主账号 `chenxiaojue` 全程保持「陈家」成员身份。归档恢复无前端 UI 记缺口（§7）。 |
| F08 | 一键脚本重启后数据完整性 | PASS | 真实调用根目录 `.cmd` 停止/启动脚本，进程替换且 3290 恢复 HTTP 200；冷浏览器重新登录后所有验收数据与历史原声完整保留；脚本结束后 3290 持续运行。 |
| F09 | 数据导出/导入覆盖恢复与媒体备份恢复（隔离库） | PASS | 导出完整 JSON（`app=FamilyVault`）→ 新增改动项 → 导入备份覆盖恢复后改动项消失（`importRestored=true`）；媒体备份 `success=true`、模拟源文件丢失后恢复文件重新出现且 SHA-256 前后完全一致（`mediaShaMatch=true`）。 |

> 补充说明：首轮 F09 曾失败（`importRestored=false`），根因定位为 JSON 导入恢复逻辑的真实缺陷。按「实际技术阻断问题允许最小修复」做了纯 script/storage 最小修复（见 §4），重跑后 F09 通过且未放宽断言；503 失败如实提示与快速导入竞态另由 `scripts/w11-import-race-check.mjs` 专项验证 `pass: true`（`w11-evidence/results/w11-import-race-after.json`）。

---

## 3. 专项技术适配结果

### 3.1 采访页 `van-nav-bar` 替换后的 E2E 定位适配
- 改动内容：
  - `client/src/pages/InterviewPage.vue`：仅在 Muse 新标题栏返回按钮上加非视觉属性 `data-testid="interview-back"`（模板其余结构与样式零改动，`interview-history` 沿用 Muse 已有 testid）。`goHome`、`onBeforeRouteLeave`、原声上传中/未保存拦截全部原样保留。
  - `scripts/w10-1-acceptance.mjs` 与 `scripts/w10-chain-verify.mjs`：打开采访历史的定位由已不存在的 `.van-nav-bar__right` 改为 `[data-testid="interview-history"]`，测试步骤与安全断言未做任何删减。
- 新增单测：`client/tests/w11-interview-nav-locators.test.mjs`（校验 testid 存在、无 `<van-nav-bar>` 回归、旧 E2E 脚本已更新）。
- 专项 E2E：`scripts/w11-interview-nav-check.mjs`（隔离临时库+随机端口），结果 `w11-evidence/results/w11-interview-nav-check.json` **3/3 PASS**：
  1. 桌面 1440×1024 与手机 390×844 下 `[data-testid="interview-back"]` 与 `[data-testid="interview-history"]` 均可见、几何中心 `elementFromPoint` 命中自身，页面无可见 `van-nav-bar`，历史面板可打开与关闭。
  2. 历史记录中的原声录音真实播放（`paused === false`）。
  3. 无风险点击 `interview-back` 返回 `/` 且 Token 不失效（`/api/auth/me` 200）；存在仅内存未保存原声时点击 `interview-back` 弹出风险确认，取消后留在采访页、警示仍在且 Token 未吊销 —— 原有安全断言完整保留。

### 3.2 退出保护回归
- 结果文件：`w11-evidence/results/w10-exit-guard-check.json`（**3/3 PASS**）：未保存原声退出「取消」继续留页且数据保留、「确认退出」后会话清理旧 Token 返回 401、上传挂起拦截、侧栏导航拦截均保持原有行为。

### 3.3 全局 `overflow-x: clip` 与手机底栏遮挡检查
- **`overflow-x: clip` 是否隐藏按钮**：
  - 实测所有主页面与二级页面 `document.documentElement.scrollWidth` 均未超出视口宽度（手机均为 390，桌面均为 1440），无页面级横向滚动条。
  - 逐页扫描 `overflow-x: clip/hidden` 容器内的按钮/链接：业务页面按钮均在容器可视范围内，未发现按钮被 `clip` 裁切导致不可点击（欢迎页 `/welcome` 轮播中非当前屏 slide 位于容器外属正常轮播设计）。
  - **例外**：手机家庭相册 `/yingqin/albums` 不是按钮被裁，而是相册卡片网格本身产生超宽轨道被 `clip` 切掉右半列（V-01，交 Muse 视觉修复）。
- **手机底栏是否遮挡录音操作区域**：
  - 手机 `/interview` 默认落在「选择采访对象」页，选中采访对象并点击开始进入会话后实测：
    - 「点击录音」按钮矩形 `[32, 686, 358, 734]`，底栏顶边 `y=785`，净距 **51px**；
    - 录音中「停止录音」按钮矩形 `[32, 684, 358, 734]`，净距 **51px**，中心 `elementFromPoint` 命中按钮自身。
  - 实测截图：`w11-evidence/screenshots/mobile/interview-session-record.jpg`、`interview-recording-stop.jpg`。**结论：手机底栏不遮挡录音操作区域。**
- **其他二级页面悬浮按钮与底栏关系**：
  - 时光胶囊 `/capsule`、传家宝 `/heirloom`、家族图谱 `/graph` 的 `.fab` 底边约 `764`（高于底栏顶 `785`），滚动到底后均无按钮被底栏永久压住（各页底部净距见 `w11-visual-audit.json` 的 `mobileBottomClearance`）。
  - 发现两处底栏相关问题交 Muse：手机地图 `.list-add` 与底栏重叠（V-03）；手机相册滚到底最后一排卡片底边仍伸入底栏 39px（V-01 附带项）。

### 3.4 相关单测汇总
- 运行命令（`client/` 目录下 `node --test ...`）：`w11-import-restore-race.test.mjs`、`w11-interview-nav-locators.test.mjs` 与既有数据安全相关 `family-scope`、`sync-api-integrity-r38`、`session-isolation` 共 **49/49 PASS**。未重跑无关全量测试、未做无关重构。

---

## 4. 最小非视觉技术修复说明（实际技术阻断问题）

全部修复仅限 `<script>` 数据逻辑、存储层参数与 `data-testid` 属性，未改任何模板视觉结构、CSS 或文案样式。

### 4.1 原有问题与复现证据
1. **启动 hydrate 竞态覆盖导入数据**：刚进入 `/about` 立即导入备份时，页面启动尚未结束的 `GET /api/data` 迟到返回后会覆盖本地缓存与版本 meta，把刚恢复的数据冲掉。
2. **备份缺失键不清理 + 409 并集合并回加**：`collectBackupData()` 只导出当时已存在键；若备份导出时某模块为空（键不存在），导出后再往该模块新增记录，导入旧备份时这些键完全不被处理，导致「恢复后备份后新增的传家宝仍存在」。此外常规 `push` 遇 409 会按 id 做并集合并，同样会把备份后新增项合并回来。
3. **误报「数据恢复完成」**：`storage.push()` 按设计永不 reject，失败返回 `{ ok:false }`；原 `AboutPage` 用 `try { await storage.push(...) } catch {}` 忽略结果，在服务端 503 写盘失败时依然弹出「数据恢复完成」。

### 4.2 修复内容（3 个文件）
- `client/src/utils/storage.js`
  - 新增 `hydrateInFlight` 并发去重与 `whenHydrated()`：并发 `hydrate()` 共享同一在途 Promise；若 `force=true` 遇到非强制在途请求，链式等待其完成后补发一次强制 `hydrate(true)`，确保家庭切换场景绝不会复用切换前的 GET 结果。
  - `performPush` 支持 `options.overwrite === true`：仅在显式覆盖恢复时，409 冲突重试直接使用备份快照值而不做 `mergeArrays` 并集；`uploadGuard`、`expectedFamilyId`、隔离阻断检查、2MB 上限与写盘确认全部保留不变。普通同步默认行为完全不变（单测验证普通 push 仍并集保留家人新增项）。
- `client/src/pages/AboutPage.vue`（仅 `<script>`）
  - 新增 `applyBackupRestore(data)` 供「导入数据」和「从云端恢复」共用：先 `await storage.whenHydrated()`，再恢复备份包含的键并 `storage.remove` 本地多余缺失键，对备份缺失键在服务端写入 `null` 清空（读取时 `storage.get` 回落默认值），所有键均以 `{ overwrite: true }` 显式 `push`，逐项检查 `r.ok === true`。
  - 只有 `failedCount === 0` 才提示「数据恢复完成」/「云端恢复完成」，否则如实提示「有 N 项数据尚未恢复完成，请稍后重试」。
- `client/src/pages/InterviewPage.vue`：仅补 `data-testid="interview-back"`。

### 4.3 修复后验证
- 单测：`client/tests/w11-import-restore-race.test.mjs` 覆盖并发 hydrate 共享、force 链式补拉、overwrite 遇 409 以快照为准、普通 push 仍并集、AboutPage 共用流程断言，连同其他相关单测 49/49 通过。
- 真实浏览器 A/B 专项 `scripts/w11-import-race-check.mjs`（`w11-evidence/results/w11-import-race-after.json`）：场景 1 快速打开 `/about` 立即导入 → 云端与刷新后 UI 均恢复为备份快照（`serverTitlesAfterFastImport=['备份原有传家宝A']`，临时项 B 消失），提示「数据恢复完成」；场景 2 拦截 PUT 返回 503 → 如实提示「尚未恢复完成」且未误报成功（`pushFailureHonest=true`），整体 `pass: true`。
- 修复后已用 `VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1` 重新构建 `client/dist` 并在 3290 生效。

---

## 5. 视觉验收：Muse 原稿基准对照与达标项

- **原稿基准文件**：`C:/Users/16560/Desktop/muse/ying-qin-kinvelin-uishe-ji.html`（`ying-qin-kinvelin-uishe-ji.html`）。
  - 原稿脚本在 IIFE 内且部分画板由 JS 将图片路径写为 `assets/pXX.jpg`；本次对照通过点击原稿自身 `[data-group-btn]`、`[data-view-btn]`、`[data-theme-btn]` 切换视图与主题，并将 `assets/pXX.jpg` 映射到与内嵌 base64 完全一致的 fixture 文件，重置 `.canvas` 缩放 transform 后截取 `.canvas` 元素。
  - 所得基准图尺寸精确为电脑 `1440×1024`、手机 `390×844`（已自动核验 `originalSizes = ['1440x1024', '390x844']`），共 41 张存于 `w11-evidence/screenshots/original/`。注：原稿源文件中个别静态文字本身含历史编码乱码（如部分登录页文案），原稿基准截图如实保留。
- **真实运行截图**：电脑 `1440×1024`（`desktop/`，20 张）与手机 `390×844`（`mobile/`，36 张含底部与录音态），弹窗 22 张（`modals/`，双端各 11 组），深色 10 张（`dark/`），英文 18 张（`en/`），全部 JPEG q85 共约 11MB，只含虚构数据。
- 所有页面截图时浏览器语言/主题通过 `/yingqin/settings` 真实按钮切换并在结束后恢复为简体中文 + 浅色（3290 主题/语言存于各自浏览器 localStorage，未改动负责人本机浏览器偏好）。

### 5.1 已达到基准的重点项（量化证据见 `w11-evidence/results/w11-visual-audit.json`）
1. **无大面积黄色旧界面**：除 `/archive` 档案成册预览 `iframe.arch-frame` 内纸面色 `#e8e0d2`（桌面占视口 40%、手机约 36%，属档案册纸面预览本身）外，其余所有主要页面与二级页面 `yellowSurfaces = 0`、暖米黄大色块 `warmBeigeSurfaces = 0`，浅色背景统一为暖白 `#f8f8f7`。（另注：地图页外部瓦片在当前无外网瓦片环境下未加载，地图区呈 Leaflet 默认灰米底，非旧黄色 UI 回归，选点与表单功能正常。）
2. **酒红色方形 Logo**：桌面左侧栏 `BrandMark variant="app"` 38×38、手机顶栏左侧 26×26 均为酒红圆角方底 `#682337`（SVG `<rect>`），配白色 Logo B 剪影与 `Yingqin 映亲` 字标（仅登录页例外，见 V-06）。
3. **首页及公共框架**：桌面白侧栏（266px）+ 顶栏搜索胶囊 + 酒红浅底选中态与原稿 `dhome` 结构一致，桌面主导航收敛为原稿 9 项（无黄色/橘红侧栏，无大面积酒红底）；手机底栏五项与原稿一致。
4. **手机中央悬浮 AI 按钮**：酒红圆钮 `.yq-tab__fab` 尺寸 52×52，位置 `x=169, y=765`，水平中心恰为视口中心（偏差 0px），凸出底栏顶边 **20px**；按钮与命中测试均正常，真实点击中心坐标跳转到 `/interview`。
5. **深色模式**：通过设置中心真实按钮切换后 `html[data-theme="dark"]`，背景 `#171416`，侧栏/卡片/弹层映射到深中性色、品牌色提亮（`dark/` 目录截图，主题持久化 localStorage 实测通过）。
6. **中英文**：设置中心与桌面主导航中英文切换完整（英文显示 `Settings`、`Home`、`Photos`、`Family Tree` 等，截图 `en/d-settings.jpg`；旧业务页内部硬编码中文残留另见 V-07）。

---

## 6. 交 Muse 处理的视觉与 UI/UX 问题清单（WorkBuddy 未改视觉）

> 路径均相对于仓库内 `w11-evidence/screenshots/`，运行图与原稿图并列便于逐项复核。

| 编号 | 级别 | 问题与实测证据 | 运行截图 / 原稿对照 | 给 Muse 的调整建议方向（仅参考，不代改） |
|---|---|---|---|---|
| **V-01** | **P1** | **手机家庭相册双列超宽被 `overflow-x:clip` 裁掉半列**：390px 视口下 `.yq-grid--albums` 容器宽 358px，但计算列轨道为 `285.656px 285.656px`（`minmax`/内容最小固有宽度传导，卡片宽 286px），第 2 列卡片横跨 `x=314–599`，右半部分及文字（如 `W11验收…`）被硬裁断且不可横向滚动。另外滚动到最底时最后一排卡片底边仍低于底栏顶 39px（底部留白略不足）。原稿 `malbum` 为等宽紧凑双列。 | `mobile/albums.jpg` / `original/mob-malbum-light.jpg`；`mobile/yingqin-albums-bottom.jpg` | 移动断点列宽改为 `repeat(2, minmax(0, 1fr))` 并给 `.yq-card`（及内部封面/文字）`min-width: 0`、消除封面最小高度经 `aspect-ratio` 传导的固有最小宽；同时补足相册页底部 padding。 |
| **V-02** | **P1** | **手机顶栏元素过多、标题压成单字、图标点击区缩至 20px**：手机顶栏同时存在 Logo、（部分页）返回箭头、页面标题、家庭下拉（57px）、搜索、通知、主题、`退出登录` 文字药丸（84px）、头像。实测首页标题「首页」只剩「首」、相册页「家庭相册」只剩「家」；搜索/铃铛/主题 3 个图标按钮宽度被 flex 压缩为 **20px**（高 44px），远低于 44×44 触控目标。原稿 `mhome` 顶栏仅 Logo+「Yingqin / 映亲·陈家」+ 通知铃。 | `mobile/home.jpg`、`mobile/albums.jpg` / `original/mob-mhome-light.jpg` | 手机顶栏收纳非核心元素：隐藏 `退出登录` 顶栏药丸（保留「我的/设置」内退出）、合并搜索与通知或按原稿精简右侧图标、保留家庭切换入口；确保图标按钮 `flex-shrink:0` 达 44px 宽。 |
| **V-03** | **P1** | **手机记忆地图「添加」按钮与底栏重叠且浮在底栏之上**：`/map` `.list-add` 实测矩形 `[318, 798, 374, 831]`，与底栏（`y=785–844`）重叠 33px，且重叠区 `elementFromPoint` 命中 `.list-add`（覆盖底栏右侧「我的」区域，既挡底栏点击又自身视觉叠在底栏上）。原稿 `mmap` 为统一地图画板无此叠层冲突。 | `mobile/map.jpg` / `original/mob-mmap-light.jpg` | 调整 `/map` 页底部悬浮工具条/面板高度与 bottom 偏移，使其完全位于 `.yq-tabbar` 上方并留出安全间距（或地图页按原稿隐藏全局底栏由 Muse 统一裁决）。 |
| **V-04** | **P2** | **首页 Hero 封面叠字挡脸、按钮白字低对比，相册封面未回退首张照片且深色占位过亮**：① 手机首页封面叠加「家庭封面来自相册《日常大笑》· 6 张照片」长文案（断成 4 行且截断词组）及「设置相册封面」「打开相册」两枚按钮，直接盖在人脸上；桌面亮窗户背景处按钮白字几乎看不清。原稿封面仅左下 2 行标题+地点时间（桌面仅一枚小「更换封面」）。② 相册页未手动设封面的相册即使有 2 张照片也显示灰色占位（未回退照片），首页共享相册亦出现 `0 张` 灰块。③ 深色模式下相册/首页无封面占位块仍为浅灰底色，在深色页面上呈刺眼亮块（`dark/d-home.jpg`）。 | `mobile/home.jpg`、`desktop/albums.jpg`、`dark/d-home.jpg` / `original/mob-mhome-light.jpg`、`original/desk-dhome-light.jpg` | 收敛封面叠加文案与按钮（移至封面下方或原稿「更换封面」小入口，保证遮罩渐变与对比度）；卡片封面无手动封面时回退该相册最新/首张照片；补齐深色下 `.media-fallback` 的深底令牌。 |
| **V-05** | **P2** | **AI 采访内部布局与细节问题**：① 原稿 `dai` 为对话式「Yingqin AI」（左栏最近对话 + 聊天气泡 + 底部输入框），运行版 `/interview` 仍为旧采访流程（对象卡列表 + 表单，仅做令牌级统一 + 新页内标题栏），结构未对齐原稿（M11.2 报告亦声明未逐页重写 DOM）。② 桌面与手机均存在「AppShell 顶栏返回箭头 + 页内 `.interview-back` 返回箭头」双返回并存（桌面截图顶部两个 `<`）。③ 采访对象头像色块仍用内联青绿/亮绿/橙/粉红等鲜艳色（`dark/d-interview.jpg` 深色下尤其突兀），与酒红品牌体系不协调。④ 英文模式下采访主区域硬编码中文 CJK 占比约 64%–69%（「把家人的原话，一段段收好」「选择采访对象」等未走 i18n）。 | `desktop/interview.jpg`、`dark/d-interview.jpg`、`en/d-interview.jpg` / `original/desk-dai-light.jpg` | 明确采访页是保留独立采访流程还是向原稿对话壳靠拢（产品+设计裁决）；AppShell 在 `/interview` 不再重复渲染返回箭头（页内已有 `interview-back`）；头像色收敛到品牌协调色板；采访标题与提示语接入 i18n。 |
| **V-06** | **P2** | **登录页 Logo 无酒红方底**：`LoginPage.vue` 使用 `BrandMark variant="light"`，实测渲染的 `svg.brand-mark` 中酒红 `<rect>` 数量为 **0**，只剩 3 个细小酒红人形点状剪影（视觉像小圆点+小叉），而原稿 `dlogin`/`mlogin` 均为醒目酒红方底 Logo B。 | `mobile/auth-login.jpg`、`desktop/auth-login.jpg` / `original/mob-mlogin-light.jpg`、`original/desk-dlogin-light.jpg` | 登录/欢迎页品牌标志改用 `variant="app"`（保留原稿登录页整体单/双栏结构），或按原稿登录页比例放大 Logo 与字标。 |
| **V-07** | **P2** | **旧业务页英文模式硬编码中文大面积残留**：英文模式下实测主内容区 CJK 字符占比（已排除侧栏导航与相册名/品牌副标后的样本统计）：家庭故事 **82%**、时光胶囊 **74%–79%**、家庭档案 **70%–74%**、传家宝 **67%–73%**、采访 **64%–69%**、图谱 **57%–64%**；手机相册页顶部标题仍显示中文「家庭相册」。设置中心与首页框架已英文化。原稿英文基准 `enhome` 见 `original/desk-enhome-light.jpg`。 | `en/` 目录（`d-stories.jpg`、`d-capsule.jpg`、`d-archive.jpg`、`d-heirloom.jpg`、`d-graph.jpg` 等）/ `original/desk-enhome-light.jpg` | 逐页将旧业务页硬编码文案抽入 `yingqin/i18n` 词条；英文界面下保留用户真实中文数据内容（如相册名）不属缺陷，但界面标签须英文化。 |
| **V-08** | **P3** | **公共框架与原稿细节出入**：① 桌面侧栏左下角显示「当前用户…」（代码用 `nav.currentUser` =「当前用户：{name}」+ 单行省略，与退出按钮挤一行导致昵称完全被省略；英文显示 `Current u…`），原稿为头像旁「陈小觉 / 家庭管理员」两行。② `SECONDARY_NAV` 中「设置」图标配置为 `icon: 'archive'`，与「家庭档案」盒子图标相同，原稿设置为太阳/齿轮样式；且侧栏多出「即将推出 / 智能回忆」模块与底部信息，与精简原稿略有出入。③ 手机底栏第 2、3 项文字为「家庭相册 / AI 采访」，原稿为「相册 / AI」。④ 相册页顶部主题按钮是裸字符 `☾/☀`（截图形似断开的字母 `C`），且与 AppShell 顶栏主题按钮重复；新建相册为页内内嵌展开表单 `.yq-create` 而非原稿弹窗/独立上传态。 | `desktop/home.jpg`、`desktop/settings.jpg`、`modals/d-album-create.jpg`、`desktop/albums.jpg` / `original/desk-dhome-light.jpg` | 侧栏用户区只显示昵称+角色（原稿样式），退出按钮移至悬停或用户卡片菜单；区分设置与档案图标、统一用 SVG Icon；统一底栏短文案；去掉相册页重复的裸字符主题按钮；新建相册形态由 Muse 定稿。 |
| **V-09** | **P3** | **照片查看器顶栏标题对比度不足**：`PhotoViewer` 深色顶栏左上角 `1/2` 序号旁的相册标题文字呈深灰色压在深黑半透明背景上几乎不可读（信息面板内字段文字正常可读）。 | `modals/d-photo-viewer-info.jpg` | 查看器顶栏文字统一使用浅色前景令牌或增强顶栏遮罩不透明度。 |

---

## 7. 非视觉功能与产品缺口清单（供后续排期，本轮未擅自加 UI）

1. **相册缺少 UI「删除相册」入口**：服务端 `DELETE /api/albums/:id` 与回收站「恢复相册」均正常可用（F02 已验证），但新版 `AlbumsPage.vue` 与 `AlbumDetailPage.vue` 均无删除相册按钮，仅支持勾选照片删除。
2. **家庭归档列表/恢复能力无前端 UI**：服务端与 `familyAPI` 已实现 `GET /api/family/archives` 和 `POST /api/family/archives/:id/restore`（含媒体快照 SHA-256 校验，F07 已验证可切回原家庭），但界面没有任何入口查看或恢复归档家庭。当前家庭下拉「切换或加入其他家庭」与 `/about` 仅支持输入邀请码加入/切换。
3. **记忆地点页「＋ 添加」只跳转不弹表单**：`/places` 的 `[data-testid="places-add"]` 点击后仅 `router.push('/map')`，到达地图页后 `.add-popup` 未自动打开（实测为 0），用户还需再点一次地图页的「添加」。
4. **设置中心 3 个入口落同一页面无定位**：「家庭成员」「家庭邀请码」「切换或加入其他家庭」的 `to` 均为 `/about`（已修 Vue key 重复），点击进入后落在页面顶部同一位置，需用户自行下拉查找对应区块。
5. **云账号相关能力未连接时行为已如实降级（未伪造成功）**：设置/关于页的「云账号、备份到云端、从云端恢复」及地图「智能识别」依赖 WorkBuddy 云账号授权；当前本机环境未连接云账号，页面如实显示「未连接」并弹说明，未验证真实云端上传下载闭环。

---

## 8. 三项后续技术需求评估（仅评估，未开发、未拖延体验交付）

### 8.1 家庭首页独立封面设置及持久化
- **现状**：`families` 表无封面字段；首页 `pickHero()` 按「有封面的相册封面 → 首个有照片相册的照片」选取；M11.2 已在封面上标注「家庭封面来自相册《X》」并把「设置相册封面」导向相册详情，未把相册封面冒充家庭封面。
- **建议方案**：
  - 数据模型：`families` 表 `ALTER TABLE` 新增 `cover_media_id INTEGER NULL`（存 `media_files.id`）+ 可选 `cover_version` 或沿用家庭版本戳；在 `GET /api/family` 响应中附带 `cover: { mediaId, url, filename } | null`（`url` 复用现有签名媒体 URL 生成逻辑，权限随家庭鉴权）。
  - 接口：`PUT /api/family/cover`（body `{ mediaId, expectedFamilyId }`）与 `DELETE /api/family/cover`（清除独立封面，回落相册封面）。校验项：`expectedFamilyId` 与 membership 家庭一致（防跨家庭迟到写入）；角色为家庭管理员/创建者或按产品定成员也可；目标媒体必须属于当前 `family_id`、未软删、MIME 为图片（复用现有媒体归属查询）。
  - 持久化与回退：复用 `runPersistedMutation` 原子落盘（写盘失败回滚返回 503，不返回假成功）；查询封面时 JOIN 检查媒体仍存在且未删除，若封面照片后被删除则自动回退到现有 `pickHero` 逻辑。
  - 前端改动点（后续由 Muse 定 UI）：`pickHero` 优先级改为「家庭独立封面 → 相册封面 → 照片」；首页封面菜单新增「设为家庭封面」（调上述接口）与相册封面解耦。
- **工作量与风险**：后端迁移 + 2 接口 + 越权/跨家庭测试约 **1–1.5 人日**；前端接入与弹窗交互约 **0.5–1 人日**。主要风险是跨家庭引用媒体越权与封面媒体删除后的悬挂引用，均需服务端强校验与自动回退兜底。

### 8.2 多家庭列表及直接切换
- **现状核心约束（数据库级）**：`family_memberships` 表上 `user_id INTEGER NOT NULL UNIQUE`，意味着**一个用户同一时刻只能存在一条活跃家庭 membership**。`POST /api/family/join` 加入新家庭时通过 `joinFamilyPersisted` 把旧 membership 归档进 `family_join_archives` 再插入新行。服务端已有归档列表与恢复接口（F07 已验证），前端尚未接 UI。
- **目标方案（真正多家庭并存 + 直接切换）**：
  - 表结构迁移（SQLite 需建新表迁移数据再重命名）：去掉 `user_id` 单列 UNIQUE，改为 `UNIQUE(user_id, family_id)`，并增加 `status`（或保持活跃行语义）；在用户表（或 JWT 会话表）增加 `active_family_id INTEGER` 作为当前活跃家庭指针。
  - 服务端鉴权与数据作用域改造：`requireFamily` / `withFamily` / `getMembership` 以及所有直接 `SELECT * FROM family_memberships WHERE user_id=?` 的查询点必须改为按 `user_id + active_family_id`（并校验该 `(user_id, family_id)` 行存在）解析家庭。JWT 可在切换后签发携带新 `activeFamilyId` 的新 Token（同时旧 Token 按会话版本失效或重读 active 指针），彻底杜绝串家庭。
  - 新接口：`GET /api/families` 返回当前用户全部活跃家庭列表（id、名称、角色、成员数、封面摘要）；`POST /api/families/:id/switch` 校验成员身份后更新 `active_family_id`、写切换审计并签发新会话；`POST /api/family/join` 改为幂等加入/并存 membership 而非归档旧家庭。
  - 前端配合点：家庭切换下拉渲染真实多家庭列表（当前 Muse `yq-family-menu` 为 4 个静态路由链接），切换动作接入现有 `joinFamilySafely` 同款 `beginSwitch` → `flushPending` 上传冲刷 → 切换本地作用域指针与缓存归档 → `hydrate(true)` 屏障，保证未上传数据不串入新家庭。
- **工作量与风险**：属核心权限与数据隔离改造，后端迁移 + 全 SQL 归属审计 + 跨家庭隔离测试约 **3–4 人日**，前端切换器与端到端回归约 **1.5–2 人日**。最大风险是代码库中散落的按 `user_id` 取唯一 membership 查询未全部改造导致跨家庭数据串读，建议专门做一轮静态 SQL 审计与隔离测试矩阵。
- **低成本过渡方案（若希望先缓解体验）**：先由 Muse 出一个小面板接入**已存在**的 `familyAPI.archives()` 与 `familyAPI.restoreArchive()`，让用户在界面可查看「曾加入后归档的家庭」并一键恢复切回（约 **0.5–1 人日**，无表结构变更，但注意恢复仍走单活跃家庭切换而非多家庭并存列表）。

### 8.3 消息通知中心
- **现状**：数据库无通知表、服务端无通知事件与接口，也无推送基础设施；前端顶栏铃铛已是 `disabled` 禁用态并标注「未启用/规划中」，不存在假入口。
- **建议最小可用架构（贴合单实例 SQLite 单写者部署）**：
  - 数据表：`notifications(id, family_id, recipient_user_id, type, actor_user_id, entity_type, entity_id, title, body, payload_json, read_at, created_at, dedupe_key)`，索引 `(recipient_user_id, read_at, id DESC)`，以 `(recipient_user_id, dedupe_key)` 唯一约束防重复扇出（如胶囊解锁提醒按日幂等）。
  - 事件来源扇出：在既有业务持久化事务/成功路径后发通知（如新成员加入、新照片上传完成、新故事/采访完成、家人邀请码使用、时光胶囊到期——到期类可在读取或定时检查时用 `dedupe_key` 幂等生成）。
  - 接口（全部 JWT 鉴权，强制 `recipient_user_id = req.user.sub` 且校验当前家庭）：
    - `GET /api/notifications?limit=20&cursor=...` → `{ items, unreadCount, nextCursor }`
    - `POST /api/notifications/:id/read`（仅能将本人通知标已读）
    - `POST /api/notifications/read-all`
  - 实时策略：当前单实例部署不建议引入 SSE/WebSocket 长连接增加运维与状态复杂度；采用**页面可见时 30–60 秒轻轮询 `unreadCount`**（`document.visibilityState === 'visible'` 时启用，隐藏/锁屏暂停，操作后主动刷新一次）即可满足家庭低频场景。
  - UI（交 Muse 设计，WorkBuddy 不自行设计）：顶栏铃铛解除禁用并加未读红点，桌面下拉/右侧抽屉、手机列表页展示通知与「全部已读」，点击条目标记已读并跳对应模块（照片、故事、成员、胶囊）。
- **工作量与风险**：后端建表 + 事件扇出 + 3 接口 + 越权测试约 **2 人日**；Muse 视觉/交互设计 + 前端接入约 **1.5–2 人日**。主要风险为通知内容泄露家庭私有信息（列表接口必须校验 `recipient_user_id` 归属且点击目标资源仍需目标接口自身的家庭成员权限校验）与重复通知（用 `dedupe_key` 约束兜底）。

---

## 9. 证据文件索引与复跑方式

### 9.1 入库证据目录（均在 `w11-evidence/` 下）
- `results/w11-full-functional.json` / `.log`：3290 全量功能 9/9 结果。
- `results/w11-interview-nav-check.json` / `.log`：采访新定位与退出安全断言专项 3/3。
- `results/w10-exit-guard-check.json` / `.log`：退出保护回归 3/3。
- `results/w11-import-race-after.json`：导入恢复竞态/503 如实提示专项（`pass: true`）。
- `results/w11-visual-audit.json`：全部页面双视口 DOM 几何/颜色/遮挡/中文字符占比/网格链/Logo/中央 AI 量化数据与截图索引。
- `screenshots/desktop/`（20 张 1440×1024）、`screenshots/mobile/`（36 张 390×844，含底部避让与采访录音会话实测）、`screenshots/modals/`（22 张弹窗与工具条状态，删除确认均已点击取消且验证弹窗关闭 `deleteCancelledDialogGone=true`）、`screenshots/dark/`（10 张）、`screenshots/en/`（18 张）、`screenshots/original/`（41 张 Muse 原稿基准画板，精确 1440×1024 与 390×844）。

### 9.2 复跑脚本（仓库根目录执行）
```bash
# 采访定位与安全断言（隔离临时库）
node scripts/w11-interview-nav-check.mjs
# 导入恢复竞态/覆盖语义/503 如实提示（隔离临时库）
W11_OUT=w11-evidence/results/w11-import-race-after.json node scripts/w11-import-race-check.mjs
# 3290 全量功能 F01–F09（含真实 .cmd 停启与隔离 F09；完成后保持 3290 运行）
node scripts/w11-full-functional.mjs
# 双尺寸视觉与 Muse 原稿基准截图（只读页面截图 + 弹窗打开后取消）
node scripts/w11-visual-audit.mjs
node scripts/w11-visual-audit-supplement.mjs
```
> 注意：若修改过 `client/` 代码，重建必须使用 `VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1 npm run build --workspace=client`，且通过脚本重启时需先 `stop` 再 `start`（`scripts/w10-experience.mjs` 在端口健康且 flag 标记匹配时会跳过重建并复用已有进程）。

---

## 10. 遗留与未解决问题汇总

1. **交 Muse 的视觉问题**：§6 V-01～V-09（含 3 项 P1：手机相册超宽裁切、手机顶栏拥挤与图标触控区压缩、手机地图添加按钮与底栏重叠；6 项 P2/P3 细节与原稿结构/英文 i18n 差异）。
2. **非视觉产品缺口**：§7 相册 UI 删除入口、家庭归档恢复 UI、地点「＋添加」自动弹表单、设置 3 项 `/about` 无定位、云账号云端备份/恢复真实连通未测（环境未连接云账号）。
3. **后续技术需求**：§8 三项仅完成技术评估，本轮未开发，待产品与 ChatGPT 决策排期后另行立项。
4. **运维观察项**：本机 Bash 工具会话托管的子进程历史上偶有在长时间后被宿主作业对象清理的情况；本次最终 3290 由 F08 通过仓库根目录 `start-yingqin-v01.cmd` 启动的独立 node 进程承接，已跨多轮工具调用持续存活且健康。如负责人后续发现 3290 未响应，直接双击 `start-yingqin-v01.cmd` 即可恢复（数据在 `.w10-experience/data` 持久化不会丢失）。
5. 按协作纪律，本阶段交付到此停止，等待 ChatGPT 复核与整合排序；未合并 `main`、未正式部署。
