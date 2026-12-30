# W10 映亲 V0.1 技术整合与本地体验交付 —— 简明技术验收报告

- **阶段编号**：W10（并遵循同日生效的《M10 / W10 分工补充说明》：Muse 全权负责 UI/UX，WorkBuddy 负责工程落地、前后端衔接、真实业务与本地运行测试）
- **独立体验分支**：`integration/w10-v01-experience`
- **本独立 Draft PR**：**PR #22** — https://github.com/XiaoJiao-07/FamilyVault/pull/22 （base `muse/m09b-visual-integration`，Draft，**未合并 main、未正式部署**）
- **被整合的上游提交（均已核对远端实时 head）**：
  - PR #17（`muse/m09b-visual-integration`）：`dc4fa3f2fd168ae700067b752647146b890a30d6`
  - PR #19（`fix/m09a-album-version-scope`）：`1421c2e86a641df7229092cfda79b51e0dde56fa`
  - 两者共同基线 PR #16 `04ff69680bf2c7f4399711d5dbf95dec04ae3cab`，本地零冲突合并提交：`b4f8a751d8e61cee0ad30a484567b2a11c9a4007`
- **W10 代码、一键脚本与证据提交完整 SHA**：`002d3b77af8c92b2b27bfaa538068a148dc76d8b`
- **报告归档提交**：紧随上述代码提交的文档提交；分支最新完整 head SHA 见 PR #22 交接评论（避免报告内自引用哈希矛盾）。

---

## 1. 本地体验环境（可直接开始体验）

| 项目 | 内容 |
| --- | --- |
| 本机访问地址 | **http://127.0.0.1:3290/** （或 http://localhost:3290/） |
| 当前状态 | 已在后台运行（交付前实测 `GET /api/health` 200） |
| 一键启动（Windows） | 双击工作区 `FamilyVault-w10-integration/start-yingqin-v01.cmd`（自动打开浏览器，可选 `--no-open` 不弹浏览器） |
| 一键停止（Windows） | 双击 `FamilyVault-w10-integration/stop-yingqin-v01.cmd`（只终止 PID 文件中记录的本环境进程） |
| 状态查询 / 手动命令 | `node scripts/w10-experience.mjs start\|stop\|status`（可加 `--build` 强制重新构建、`--port` 换端口） |
| 独立数据与媒体目录 | `FamilyVault-w10-integration/.w10-experience/data/`（`database.sqlite`、`uploads/`、`media-archive/`），**与任何现有真实家庭数据完全隔离** |
| 本地密钥与凭证文件 | `.w10-experience/config.json`（持久 JWT/MEDIA 密钥，重启不变）与 `.w10-experience/START-INFO.txt`（体验账号密码清单）——**均已 gitignore 验证，绝不提交仓库** |
| 演示素材来源 | Muse 官方种子 `scripts/r51-muse-seed.mjs` + `scripts/fixtures/muse-home/p01..p12.jpg` **原稿真实家庭照片**（非几何占位图），虚构家庭「陈家」6 名虚构成员、5 个相册、2 条未来胶囊；另保留一条实测保存的「外婆」采访（含 2 段测试原声 + 1 条虚构文字回答） |

### 体验账号与登录方式（密码不写入仓库报告）
1. 打开 http://127.0.0.1:3290/ → 若首次无欢迎标记会先到 `/welcome`，点击「开始使用 FamilyVault」进入登录页。
2. 主体验账号：`chenxiaojue`（陈小觉，家庭创建者，家庭「陈家」）。密码见本机 `.w10-experience/START-INFO.txt`，或负责人会话中直接给出的密码（由 Muse 种子脚本 `r51-muse-seed.mjs` 生成于本地 `r51-evidence/muse-demo-state.json`）。
3. 其余虚构成员（陈秀兰 `chenxiulan`、陈国安 `chenguoan`、陈建国 `chenjianguo`、刘梅 `liumei`、陈小雨 `chenxiaoyu`）共用同一演示密码，便于测试多成员/家庭视角。
4. 登录方式支持 Bearer Token（本机存储于 `localStorage['familyvault_auth_token']`），退出登录会调用 `/api/auth/logout` 吊销服务端会话并归档本地家庭作用域。

### 不影响现有环境
本环境固定使用独立端口 **3290** 与独立 `.w10-experience/` 数据目录；现有旧 V0.1 预览（`5274`/`3100`）、演示服务 `3101`、Muse 原稿服务 `5280` 全程未停止、未改动（重启实测后再次确认 `5274`、`3101` 返回 HTTP 200）。

---

## 2. 前端开关与整合内容核对

- 本整合分支包含：PR #16 安全与相册基线 + PR #19 相册缺陷修复（F-01 409 重取补 `expectedFamilyId`、F-02 相册 ID 核对后才采用版本）+ PR #17 Muse AppShell、新首页与真实退出按钮 + R51.2/R51.3 AppShell 定位器适配 + W10 修补。
- 新版前端开关（`client/src/yingqin/featureFlag.js`）：要求构建时显式 `VITE_YINGQIN_UI=1`，且在非 DEV 的生产构建下还必须显式 `VITE_YINGQIN_UI_ACCEPTANCE=1`（该开关是项目既有的「隔离验收/体验构建」授权标志，URL 参数与 localStorage 均无法开启，符合防误开设计）。
- 启动器 `scripts/w10-experience.mjs` 在产物缺失或构建标记不符时，自动以 `VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1 npm run build` 构建并写入标记。
- 实测运行态 `http://127.0.0.1:3290/`：登录后挂载 `.yq-shell`（AppShell）与 `.muse-home`（Muse 首页），`/yingqin/albums` 为新版相册页，确认新版开关正确启用。

---

## 3. AI 采访「主动退出不绕过未保存原声保护」补缺（任务二.5）

### 3.1 既有覆盖与本次缺失覆盖边界
- 既有 R51.2/R51.3 已覆盖：`beforeunload`、结束采访确认、左上角返回（`.van-nav-bar__left`）触发 `onBeforeRouteLeave`、跨标签页切换账号隔离等，本次不重复重写。
- 经代码追踪发现 `AppShell` 真实退出按钮走 `createLogoutHandler` → `authAPI.logout()`：它**先**请求服务端吊销 Token、随后 `clearSession` 递增 `sessionEpoch`，触发 `App.vue` 的 `:key="route.fullPath + sessionEpoch"` **直接卸载采访页组件**，发生在路由守卫 `onBeforeRouteLeave` 放行决策之前。
- 而 `interview_draft` 仅持久化任务元数据（不含仅内存原声的 Blob），一旦组件被卸载，内存原声即不可恢复。

### 3.2 修复前实证（合并提交 `b4f8a75` 未修补代码，AppShell 生产构建）
见 `w10-evidence/exit-guard-BEFORE.json`（共 3 项，1 PASS / 2 FAIL）：
- `W10-LOGOUT-MEMORY-UNSAFE` **FAIL**：仅内存未保存原声存在时点击 AppShell 退出，2 秒内 URL 已到 `/login`、当前 Token `/api/auth/me` 状态为 `0`（已吊销/清除），之后才出现悬浮的确认对话框（用户点「留在本页」也已失去有效登录会话与原作用域指针）。
- `W10-LOGOUT-UPLOAD-INFLIGHT` **FAIL**：录音停止后音频仍在上传中（挂起上传响应）点击退出，无任何提示直达 `/login`、`meStatus=0`、上传被中止。
- `W10-SIDEBAR-NAV-UNSAFE` **PASS**：点击侧边栏普通路由链接离开，正常弹出风险确认，点「留在本页」保留在采访页且 Token 仍为 200。

### 3.3 最小修复（纯核心逻辑，0 模板 / 0 CSS / 0 布局配色导航改动）
- 新增 `client/src/utils/sessionExitGuard.js`：纯 JS 守卫注册表（`registerSessionExitGuard` / `runSessionExitGuards`），守卫抛异常时 fail-closed 拦截。
- `client/src/utils/api.js`：在 `authAPI.logout()` 发起服务端吊销请求**之前**执行 `runSessionExitGuards('logout')`；被拦截时直接返回 `{ success:false, cancelled:true, tokenCleared:false }`，**零吊销请求、零本地清理**。同时覆盖 AppShell 按钮与旧版首页退出入口。
- `client/src/pages/InterviewPage.vue`（**仅 `<script>` 逻辑**）：挂载时注册、卸载时注销守卫 `guardLogoutExit`，原样复用既有 `resolveExitRisks('leave')` 决策（上传/录音中阻止并提示；仅内存原声弹原对话框，用户确认「仅保留文字并离开」后落盘成功才放行）。
- `client/src/yingqin/shell/logout.js`（纯退出控制器，非视觉文件）：仅增加 1 行 `if (result?.cancelled === true) return result`，使用户取消退出时原地停留，不跳 `/isolation-failure` 也不跳 `/login`。原有「归档失败进隔离失败页、成功回登录页、防重复点击」契约单测保持不变。

### 3.4 修复后验证结果
- `w10-exit-guard-check.mjs`：**3/3 PASS**（`exit-guard-AFTER.json`）：内存原声点击退出先弹确认且 `me` 仍为 200 → 点「留在本页」留在 `/interview` 且 Token 仍 200 → 再点退出明确选「仅保留文字并离开」后才到达 `/login`、本地 Token 清空、旧 Token 请求 `/api/auth/me` 返回 **401**；上传中退出被拦截留在 `/interview` 且 Token 200；侧边栏导航仍 PASS。
- 新增单测 `client/tests/w10-session-exit-guard.test.mjs` 5 项全过；连同原有退出/认证守卫相关定向单测共 **25/25 PASS**。
- 受影响回归：AppShell 构建下官方 R51.2 **4/4**、R51.3 **11/11** 通过（含跨标签页账号切换与迟到上传隔离原断言）；认证/会话/相册作用域/文字退出相关单测 **69/69** 通过。

---

## 4. 首页纪念日信封衔接修复（前后端衔接职责）

`client/src/yingqin/pages/HomePage.vue` 第 294 行原为 `Array.isArray(res.data?.time_capsules)`，而 `/api/data` 实际返回版本信封 `time_capsules: { value: [...], version, updatedAt }`，导致首页「即将到来的纪念日」恒为空。
- 仅改 `<script>` 数据解包为 `rawCapsules?.value ?? rawCapsules`（向后兼容裸数组），**模板与 CSS 未动**，并已留言供 Muse 上游同步参考。
- 修复后首页实测显示「奶奶八十岁生日（还有 20 天）」「除夕 · 陈家团圆（还有 38 天）」，截图见 `w10-evidence/screens/01-desktop-home.jpg`；首页单测 r62/r63/r64/r65 共 **14/14 通过**。

---

## 5. 产品体验全链路实测与停止重启持久化（任务四、三）

测试脚本：`scripts/w10-chain-verify.mjs`（针对真实运行的 `3290` 环境；录音经 Chromium 模拟音频设备 + WebAudio 音源由真实 `MediaRecorder` 编码并走真实服务端上传接口；播放用真实 `<audio>` 解码与进度事件）。结果文件 `w10-evidence/chain-results.json`：**10/10 PASS，0 未捕获页面异常**。

| 环节 | 实测结果 | 对应截图（`w10-evidence/screens/`，JPEG q85 压缩） |
| --- | --- | --- |
| 登录 → 首页 | 登录后进入新首页 AppShell + Muse 首页，右上角纪念日 2 项正常显示；顶栏当前用户「当前用户：陈小觉」 | `01-desktop-home.jpg`、`05-mobile-home.jpg` |
| 家庭相册 | 侧边栏点击进入 `/yingqin/albums`，5 个共享相册封面全部为真实 Muse 照片且 `naturalWidth>200` | `02-desktop-albums.jpg`、`06-mobile-albums.jpg` |
| 上传照片 | 在「日常大笑」相册用真实照片 `p02.jpg` 上传，照片数由 5 → 6 | `03-desktop-album-uploaded.jpg` |
| 查看照片 | 点击照片打开 `PhotoViewer` 大图查看器，图片完整加载，可正常关闭 | `04-desktop-photo-viewer.jpg` |
| AI 采访 | 顶部横幅如实显示「提纲模式：没连接 AI，按问题一问一答记录就好」 | `07-desktop-interview-ai-banner.jpg` |
| 录音保存 | 录制 2 段真实原声成功上传保存（无 ASR 时如实标「语音留言 0:01」，不伪造文字转写）+ 1 条手动文字回答；结束保存成功 | `08-desktop-interview-recorded.jpg`、`09-desktop-interview-finished.jpg` |
| 家庭故事 | `/stories` 显示 1 段记录 · 7 条对话，点开详情展示完整对话气泡 | `11-desktop-stories.jpg`、`12-desktop-story-detail.jpg` |
| 查看历史记录 | 采访页历史弹窗打开会话详情，`<audio>` 拉取签名媒体 URL 返回 200，`readyState=4` 且播放进度推进（`currentTime≈0.66s`） | `10-desktop-history-audio.jpg` |
| 停止重启数据保留 | 真实调用 `stop-yingqin-v01.cmd`（端口 3290 关闭）→ `start-yingqin-v01.cmd --no-open` 启动成功；在**全新无缓存浏览器上下文**重新登录，上传后的照片数、采访历史与故事卡均在，历史原声再次请求 200 并正常播放 | `13-after-restart-album.jpg`、`14-after-restart-history-audio.jpg` |

---

## 6. AI 服务未配置时的实际可用能力（如实声明，不伪造）

当前体验环境未配置 `DOUBAO_API_KEY` / `QWEN_API_KEY` / `WHISPER_API_URL`：
- **AI 对话**：服务端 `aiService` 返回带 `demo: true` 的演示文本，前端明确忽略这类假对话文本并落入**提纲模式**（顶部横幅明确提示「没连接 AI」，问题卡片标注「采访提纲」并提供「跳过这题，换下一个」），**不会把内置话术冒充 AI 实时回答**。
- **语音转写**：`whisperService` 无可用 ASR 时返回 `{ text: '', unavailable: true }`（`upload.js` 标 `skipped='unavailable'`），消息展示为「语音留言 mm:ss」，**绝不编造转写句子**。
- **当前真实可用能力**：账号/家庭邀请隔离、相册浏览/新建/上传/查看大图/删除与回收站、采访对象管理、按提纲一问一答录音、手动文字输入、原声本机与服务端保存、历史原声回放、故事记录汇总与详情、时光胶囊、深色模式、中英文界面切换。
- **配置真实 AI 的方法**：如需启用实时大模型追问或通义语音识别，在本机 `.w10-experience/` 环境启动前设置 `QWEN_API_KEY`（同时支持 qwen3-asr-flash 与对话模型）或 `DOUBAO_API_KEY` 后重启服务即可，无需改代码；切勿将真实 API Key 写入仓库。

---

## 7. 当前已实现与未实现功能清单

### 已实现（本体验版可用）
1. 登录/退出（含双端真实 UI 按钮、服务端会话吊销、跨家庭/跨账号作用域归档隔离）、欢迎引导与路由守卫。
2. 新版统一外壳 AppShell（桌面侧边栏 + 手机顶栏/底栏）、Muse 首页（封面、最近上传、相册入口、往年今日、成员、深色模式、中英文）。
3. 家庭相册全业务：列表、新建、相册详情、上传队列、大图查看、编辑/删除 409 版本保护（含 F-01/F-02 修复）、回收站与恢复。
4. 采访全流程可用链：选择/新增采访对象 → 提纲模式问答 → 录音 → 原声上传与本机持久保护（含 W10 主动退出守卫） → 结束保存 → 历史查看与回放 → 故事记录详情 → 家庭数据同步（重启后服务端可恢复）。
5. 时光胶囊数据写入与服务端信封（首页纪念日已正常展示）；时光胶囊页、家族图谱、记忆地图、家族年轮、传家宝、家族档案、搜索、成员/关于页均为既有真实页面并在 AppShell 内可达。

### 未实现 / 受限（非本次隐瞒或造假项）
1. **实时 AI 智能追问与自动语音转文字**：未配置外部 AI/ASR 密钥时不可用（当前以明确标注的提纲模式与语音留言替代）。
2. **规划中入口**：AppShell 侧边栏「智能回忆（AI 回忆整理）」与相册页「AI 智能分类」由 Muse 明确标为「规划中 / coming soon」，点击不伪造功能（查看器内也已注明 AI 整理规划中）。
3. 真机麦克风/实体 iOS/Android 设备测试未在本轮重复执行（本轮为 Chromium 模拟音频设备 + 真实 `MediaRecorder` 编码与服务端链路，跨平台 CI 按 M09-A.2 既定流程继续跟进）。

---

## 8. 遗留问题与交 Muse / 负责人裁定事项

1. **视觉与文案观察项（未代改，交 Muse/负责人）**：
   - 故事记录卡预览取第一条非 AI 消息，若首条是语音留言则预览显示「语音留言 0:01」而非后面的文字回答（`StoriesPage.vue` 逻辑，记录供产品取舍）。
   - 相册预览卡片排序导致「日常大笑」未进首页前 4 张（上传测试照片后 `日常大笑` 因最新动态变化进入前列，属正常动态排序表现）；顶栏通栏搜索胶囊位置与原稿右上内容区位置的差异等此前 M09-B 报告 D-03～D-07 观察项仍保持原状。
2. **跨分支同步**：W10 对本分支的 `HomePage.vue` 信封解包与 `logout.js`/`InterviewPage.vue` 守卫小修均非视觉改动；若 Muse 后续在 PR #17 推送这些文件的新版本，整合时以最小逻辑合并保留两处保护即可。
3. **GitHub CI**：本 Draft PR #22 推送后已自动触发仓库 CI（GitHub Checks 页面可查）；跨平台项须在可用 runner 上完成，不以此豁免必测项。
4. **安全与凭证纪律**：本报告、脚本、JSON 与截图均未包含任何密码、JWT Secret、API Key 或真实家庭隐私；所有人物均为虚构种子数据。截图统一压缩为 JPEG q85，原始测试录音/大型运行日志未提交源码仓库。

---

## 9. Muse 后续提交新版后的更新流程（按需执行，不持续轮询）

Muse 每次提交新 PR #17 版本并通知后，执行以下步骤即可更新本独立体验环境（保留已有体验数据）：
1. `git fetch origin` 并核对 PR #17 最新完整 SHA。
2. 在 `FamilyVault-w10-integration` 分支 `integration/w10-v01-experience` 上执行 `git merge origin/muse/m09b-visual-integration`（若遇视觉文件冲突，一律保留 Muse 上游版本）。
3. 执行 `node scripts/w10-experience.mjs stop`，然后 `node scripts/w10-experience.mjs start --build`（`--build` 重新构建带新版开关的前端；`seeded.json` 已存在故不会重复灌种子或覆盖用户数据）。
4. 若 Muse 上游已合入 D-01 解包或退出守卫上游实现，合并时确认对应保护仍生效（可单独复跑 `scripts/w10-exit-guard-check.mjs`）。

---

## 10. 证据文件索引（均在 `w10-evidence/`）

- `summary.json`：构建开关、测试计数与整合基线汇总。
- `exit-guard-BEFORE.json` / `exit-guard-AFTER.json`：主动退出未保存原声保护修复前后浏览器实测 JSON。
- `chain-results.json`：全链路 10 项 + `.cmd` 停止重启持久化实测结构化结果。
- `anniversary-check.json`：首页纪念日信封修复后可见性断言。
- `unit-exit-guard-summary.log` / `unit-affected-summary.log` / `r51_2-appshell-summary.log` / `r51_3-appshell-summary.log`：精简 TAP 结果摘要（遵循统一规范不提交大型完整原始日志）。
- `screens/`：14 张真实运行截图（电脑 1440×1024、手机 390×844，JPEG q85 压缩，全部为虚构数据与 Muse 真实演示照片）。
