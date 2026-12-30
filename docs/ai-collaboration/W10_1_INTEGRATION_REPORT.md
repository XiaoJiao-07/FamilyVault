# W10.1 —— 映亲 V0.1 最终体验版本整合简明报告

- **阶段编号**：W10.1（Muse PR #23 + WorkBuddy PR #22 最终体验整合）
- **PR 编号**：**Draft PR #24**（https://github.com/XiaoJiao-07/FamilyVault/pull/24 ）
- **当前分支**：`integration/w10-1-v01-final`（独立体验分支，**未合并 main、未正式部署**）
- **base 分支**：`muse/m10-v01-frontend`（Muse PR #23，整合前已核对远端 HEAD 与任务书一致，无新增变化）
- **整合基线完整 Commit SHA**：
  - WorkBuddy PR #22：`87a44bf50a6256d7561b85bbe402fe8210a127a8`
  - Muse PR #23：`c573b16987e7efb3b0c1e759ed3e75f906100936`
- **本分支提交链完整 SHA**：
  - 零冲突合并提交：`6230ea0c73ac09b5d85f56d27819e73e9a0c486f`
  - 工程适配与首轮证据提交：`656e43d99e1e00b55e7b7c66d4936e1c8d66b59b`
  - 本报告归档提交：为分支最新顶端（完整 SHA 已在 Draft PR #24 评论中注明，远端 `refs/pull/24/head` 实时一致）
- **本地体验地址**：http://127.0.0.1:3290/ （沿用端口 `3290` 与既有 `.w10-experience/data` 数据库/媒体目录，**未重置任何已有体验数据**，验收后服务保持运行）

---

## 1. 整合执行与既有技术成果保留

在 `FamilyVault-w10-integration` 独立工作树从 `87a44bf` 建立 `integration/w10-1-v01-final`，`git merge --no-ff c573b169...` **零文件冲突**。构建显式使用 `VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1 npm run build` 生成 AppShell 生产包，`featureFlag.js` 在 `production` 下正常启用新版外壳。

PR #22 技术成果核查（合并后逐项代码确认 + 定向实测）：
- **AI 采访主动退出保护 / `sessionExitGuard`**：`client/src/utils/sessionExitGuard.js`、`api.js` 的 `runSessionExitGuards('logout')` 前置钩子、`InterviewPage.vue` 的 `registerSessionExitGuard` 注册、`logout.js` 的 `result.cancelled` 原地停留分支全部保留。
- **录音持久化与历史回放**：真实录制 2 段原声上传保存，历史面板音频 `fetchStatus=200`、`readyState=4`、`currentTime>0`；停止重启后全新浏览器上下文仍可回放。
- **纪念日数据解包修复**：`HomePage.vue` 的 `rawCapsules.value ?? rawCapsules` 解包保留，首页正常显示胶囊纪念日。
- **相册版本冲突修复（F-01/F-02）与家庭作用域隔离**：`client/src/yingqin/album/albumStore.js` 的冲突重取 `expectedFamilyId`、详情/DELETE 核对目标相册 id 逻辑原样保留；`r65-m09a2-album-version-scope` 单测通过。
- **一键启动/停止脚本**：`start-yingqin-v01.cmd` / `stop-yingqin-v01.cmd`（底层 `scripts/w10-experience.mjs`）未改动，本次实测真实停止（端口关闭）与重启（`--no-open` 快速复用构建产物、不触发种子重灌）均退出码 0。

---

## 2. 组件来源证明（任务书第七节）

### 2.1 直接复用的 Muse 组件（PR #23 `c573b169`）
| 类别 | 文件 | 与 PR #23 差异 |
| --- | --- | --- |
| 登录/注册页 | `client/src/yingqin/pages/LoginPage.vue` | `<template>` / `<style>` **0 差异**；仅 `<script>` 第 85 行邀请码规范化 1 行适配（见 2.2） |
| 个人中心 | `client/src/yingqin/pages/MePage.vue` | **整个文件与 PR #23 完全一致（0 diff）** |
| 记忆中心 | `client/src/yingqin/pages/MemoryPage.vue` | **整个文件与 PR #23 完全一致（0 diff）** |
| 统一外壳 | `client/src/yingqin/shell/AppShell.vue` | **整个文件与 PR #23 完全一致（0 diff）**，含原稿底栏中央悬浮按钮与 `data-testid="yq-logout"` |
| 导航模型 | `client/src/yingqin/shell/nav.js` | **整个文件与 PR #23 完全一致（0 diff）**，`MOBILE_TABS` 为首页/家庭相册/AI 采访(center)/记忆/我的 |
| 路由配置 | `client/src/router/index.js` | **整个文件与 PR #23 完全一致（0 diff）**，`/login` 在开关下加载 Muse `LoginPage`，新增 `/yingqin/memory`、`/yingqin/me` |
| 中英文语言文件 | `client/src/yingqin/i18n/zh-CN.js`、`en-US.js` | **0 修改**，原样使用 PR #23 |
| 既有 Muse 设计组件/页面 | `HomePage.vue`、`AlbumsPage.vue`、`AlbumDetailPage.vue`、`components/`、`theme.js`、`brand.js`、`i18n/index.js` 等 | 模板与样式全部原样复用（`HomePage.vue` 仅 `<script>` 保留 PR #22 的胶囊信封解包） |
| Muse 设计资产包 | `docs/design/m10-design-pack/`（设计令牌、图标、Logo、缺失页设计说明、视觉还原清单） | 随 PR #23 原样并入 |

**模板与样式 SHA-256 前 16 位一致性校验（PR #23 vs 整合分支 HEAD）**：
| 组件 | `<template>` 哈希（两侧相同） | `<style>` 哈希（两侧相同） |
| --- | --- | --- |
| `LoginPage.vue` | `bd752befa535afee` | `28d4d6f31e667a1f` |
| `MePage.vue` | `bca7435cf16bdc60` | `72bb2c6c3641c8be` |
| `MemoryPage.vue` | `9ca6f3e50633ccdc` | `b5b7b89ac2cff19a` |
| `AppShell.vue` | `f9d5c3e7c809e6fb` | `61acbccbb5823e28` |
| `HomePage.vue` | `4ea42b6ce35189a4` | `47502104b2b9c315` |

### 2.2 必要的工程适配文件（全部为非视觉脚本/核心逻辑，无重新设计）
| 文件 | 来源/改动 | 性质 |
| --- | --- | --- |
| `client/src/yingqin/pages/LoginPage.vue` | 仅 `onRegister` 中 `invitationCode` 参数由 `.toUpperCase().replace(/[^A-Z0-9]/g, '')` 改为 `.trim().toUpperCase()`（1 行） | 非视觉工程适配：原写法把 `KINVELIN-R50-DEMO` 连字符剔除成 `KINVELINR50DEMO`，而服务端按 `trim().toUpperCase()` 精确匹配数据库带连字符邀请码导致注册必败；改后与旧版调用契约及服务端规范化完全一致，实测注册成功 |
| `client/src/utils/sessionExitGuard.js`（新增，来自 PR #22） | 会话退出可插拔守卫注册表（纯逻辑，37 行） | 核心安全逻辑 |
| `client/src/utils/api.js` | `authAPI.logout` 在撤销 Token/清理会话前执行 `runSessionExitGuards('logout')`（来自 PR #22） | 核心安全逻辑 |
| `client/src/yingqin/shell/logout.js` | `result?.cancelled === true` 原地返回（1 行，来自 PR #22），MePage 与 AppShell 退出均复用该 handler | 核心安全衔接 |
| `client/src/pages/InterviewPage.vue` | 仅 `<script>` 注册/注销退出守卫，复用既有 `resolveExitRisks('leave')`（来自 PR #22）；模板/CSS 0 改动 | 核心安全逻辑 |
| `client/src/yingqin/pages/HomePage.vue` | 仅 `<script>` 胶囊版本信封解包（来自 PR #22）；模板/CSS 0 改动 | 前后端数据衔接 |
| `client/src/yingqin/album/albumStore.js` | F-01 `expectedFamilyId` 与 F-02 目标相册 id 核对（来自 PR #19/PR #22） | 相册安全业务逻辑 |
| `scripts/w10-experience.mjs`、`start-yingqin-v01.cmd`、`stop-yingqin-v01.cmd` | 一键启动/停止/持久化本地环境脚本（来自 PR #22） | 本地运行基础设施 |
| `scripts/w10-exit-guard-check.mjs` | 测试登录选择器兼容 Muse 新登录框（`input[autocomplete="username"], input[name="username"]` 回退，3 行） | 测试脚本非视觉适配 |
| `scripts/w10-1-acceptance.mjs`（新增） | 本阶段定向验收与截图脚本 | 验收工具 |

### 2.3 是否修改任何 Muse 模板及 CSS
**否，0 行修改。** 如 2.1 哈希表与全文件 diff 所示，`LoginPage.vue`、`MePage.vue`、`MemoryPage.vue`、`AppShell.vue`、`HomePage.vue` 的 `<template>` 与 `<style>` 块与 Muse PR #23 逐字节一致；`nav.js`、`router/index.js`、`zh-CN.js`、`en-US.js` 与 Muse 原文件 0 diff。未重新编写任何 Muse 视觉组件，未回退至旧版底部导航（实测首页、相册、采访、记忆、我的页面 `.van-tabbar` 数量均为 **0**，`App.vue` 中 `v-if="!hideTabbar && !useShell"` 保证开关开启时不挂载 Vant 底栏）。

### 2.4 尚未完成视觉统一的页面（如实记录，供 Muse 后续设计排期）
当前以下业务页面仍在 Muse `AppShell` 框架内嵌使用既有正式页面（Vant 组件风格，非 Muse M10 新视觉），本阶段按规范**仅记录、不代改**：
1. **AI 采访页 `/interview`**：内部仍为旧版正式采访页（顶部 Vant `van-nav-bar`「采访」标题与返回箭头、绿色方块成员头像、暖黄聊天气泡底色、底部橙色录音长条，见截图 `09-ai-interview.jpg` 与 `10b-mobile-interview-shell.jpg`），与 Muse 外壳的米白/酒红视觉语言存在差异。
2. **家庭故事 `/stories`、成员页 `/about`、搜索 `/search`、时光胶囊 `/capsule`、家族图谱 `/graph`、记忆地图 `/map`、家庭档案 `/archive`、家族年轮 `/timeline`、传家宝 `/heirloom`**：均从 Muse 记忆中心或个人中心点击可达、功能真实，但页面主体沿用旧版 Vant 界面，尚未有 Muse 新版 Vue 视觉实现。
3. **欢迎页 `/welcome`**：路由仍指向旧 `@/pages/WelcomePage.vue`；首次访问未设 `welcomeShown` 的浏览器打开 `/login` 会先被路由守卫重定向至该旧欢迎页，点击「开始使用」后进入 Muse 新登录页。

---

## 3. 本次验收范围与实测结果（任务书第五节 7 项，不跑无关大规模整改）

测试方式：Muse 相关单测 + 在真实运行中的 `http://127.0.0.1:3290`（真实体验数据库，不重置）执行 `scripts/w10-1-acceptance.mjs`（**8 项用例 8 PASS / 0 FAIL**，`w10-evidence/w10-1/w10-1-results.json`），并在合并构建上运行主动退出原声保护专项（**3 PASS / 0 FAIL**）。

| 任务书验收项 | 用例结果 | 关键实测数据 |
| --- | --- | --- |
| 1. 新版登录及注册 | **PASS**（`W101-01`、`W101-01B`） | 桌面/手机均渲染 `.yq-auth`，页面标题 `登录 · Yingqin 映亲`，手机无横向溢出；`chenxiaojue` 登录成功进入 `/`；切换到「注册」标签，用虚构新账号 + 含连字符邀请码 `KINVELIN-R50-DEMO` 真实注册成功并进入 `/`（0 报错提示） |
| 2. 首页及家庭相册 | **PASS**（`W101-02`） | 首页 10/10 图片真实加载，纪念日正常显示；从侧边栏点击进 `/yingqin/albums` 显示 5 个相册卡（封面 5/5 加载），进入相册详情有 6 张照片且点击可打开查看器 |
| 3. 手机底栏中央悬浮 AI 按钮 | **PASS**（`W101-03`） | `.yq-tabbar` 共 5 项（首页/家庭相册/AI 采访/记忆/我的），中央 `.yq-tab__fab` 实测 **52×52 px** 酒红圆形悬浮按钮，`.van-tabbar=0`；点击后跳转 `/interview` 且仍保持在 `.yq-shell` 内 |
| 4. 记忆中心及个人中心 | **PASS**（`W101-04`） | 底栏点击直达 `/yingqin/memory`（8 个真实入口卡 + 1 个明确标「规划中」的智能回忆卡 = 9 卡，底栏「记忆」高亮）与 `/yingqin/me`（显示「当前用户：陈小觉」「陈家 · 家庭创建者」，退出按钮可见） |
| 5. AI 采访进入、录音、保存与退出保护 | **PASS**（`W101-05` + 专项 `3/3`） | 顶部如实显示「提纲模式：没连接 AI，按问题一问一答记录就好」；录制 2 段语音原声上传完成 + 1 条手动文字回答后保存，历史卡片达 3 条且音频可解码播放；退出保护专项确认：内存态原声点退出先弹风险确认（Token 仍 200），「留在本页」留在 `/interview`，确认「仅保留文字并离开」后才到 `/login` 且旧 Token 401；上传中原声点退出被拦截；侧边栏离开同样触发保护 |
| 6. 退出登录及重新登录 | **PASS**（`W101-06`） | 手机 MePage 内 `yq-logout` 与桌面侧边栏 `yq-logout` 均真实点击验证：跳回 Muse `/login`（`.yq-auth`），本地 token 清空，退出前旧 token 请求 `/api/auth/me` 返回 **401**；重新在 Muse 登录页登录后双端均回到 `/` |
| 7. 停止重启后数据保留 | **PASS**（`W101-07`） | 调用真实 `stop-yingqin-v01.cmd`（退出码 0，端口健康检查确认已停止）再执行 `start-yingqin-v01.cmd --no-open`（退出码 0，未重灌种子）：全新浏览器上下文重登后，纪念日仍在、相册数 **5 → 5**、相册照片数 **6 → 6**、采访历史卡片 **3 → 3**、原声播放 `readyState=4` 正常，页面 0 未捕获异常 |

**单元测试（仅跑相关文件，31/31 通过，退出码 0）**：Muse `r59-m07-app-shell`、`r66-m10-v01-frontend`，W10 `w10-session-exit-guard`、`r65-m09b-home-final`、`r65-m09a2-album-version-scope`。

---

## 4. 指定截图交付清单（第六节）

截图目录：`w10-evidence/w10-1/screens/`（Playwright 原生 `JPEG quality=85`，无二次放大，严格 1440×1024 或 390×844，全部虚构种子演示数据，无真实家庭隐私、密码或 Token）：

| 要求项 | 文件名 |
| --- | --- |
| 电脑端登录页（1440×1024） | `01-desktop-login.jpg` |
| 电脑端首页（1440×1024） | `02-desktop-home.jpg` |
| 电脑端家庭相册（1440×1024） | `03-desktop-albums.jpg` |
| 手机端登录页（390×844） | `04-mobile-login.jpg` |
| 手机端首页（390×844） | `05-mobile-home.jpg` |
| 手机端中央悬浮 AI 入口（390×844） | `06-mobile-center-ai-entry.jpg`（另附底栏特写 `06b-mobile-fab-closeup.jpg`） |
| 手机端记忆中心（390×844） | `07-mobile-memory.jpg` |
| 手机端个人中心（390×844） | `08-mobile-me.jpg` |
| AI 采访页面（1440×1024） | `09-ai-interview.jpg` |
| 附加参考 | `10-desktop-album-detail.jpg`（桌面相册详情）、`10b-mobile-interview-shell.jpg`（手机采访页内嵌外壳）、`11-after-restart-history-play.jpg`（重启后历史与原声保留） |

---

## 5. 本地体验使用说明（供创始人直接访问）

- **当前服务已启动**：直接浏览器打开 http://127.0.0.1:3290/ 即可体验，无需重新配置开发环境。
- **体验账号**：主账号 `chenxiaojue`（陈小觉，家庭创建者）；密码沿用现有体验环境原密码（未改动、未重置，保存在本机 gitignored 的 `.w10-experience/START-INFO.txt`，不在报告与仓库中出现）。若负责人已在浏览器登录过，刷新页面即为新版界面。
- **首次浏览器访问若进入欢迎页**：点击「开始使用 FamilyVault」进入 Muse 新版登录页。登录/注册页输入框为 Muse 新版双标签表单（登录 / 注册）。
- **一键停止 / 一键启动**：在 `C:\Users\16560\WorkBuddy\2026-12-26-16-02-12\FamilyVault-w10-integration` 下双击 `stop-yingqin-v01.cmd` 或 `start-yingqin-v01.cmd`。数据与媒体保存在该目录 `.w10-experience/data\`（gitignored），重启保留。

---

## 6. 尚未解决 / 需 Muse 或负责人处理的问题

1. **记忆中心副标题显示字面量 `{family}`（i18n 键重名覆盖，Muse 侧）**：`client/src/yingqin/i18n/zh-CN.js` 与 `en-US.js` 中，PR #23 在第 103 行新增 `'memory.subtitle': '胶囊、图谱、地图与家庭故事，都在这里'`，但第 459 行既有同名键 `'memory.subtitle': '{family} · 共同书写的家庭记忆'` 在 JS 对象字面量中覆盖前者（见截图 `07-mobile-memory.jpg` 副标题）。按「不修改 Muse 视觉/语言文件」纪律保持与 PR #23 **0 diff** 未代改，建议 Muse 将 `MemoryPage.vue` 改用不冲突的键（如 `memory.hubSubtitle`）或合并文案。
2. **AI 未配置时的能力边界**：采访如实标注「提纲模式」，可录音、保存原声、手动输入文字与回放，但不提供自动语音转文字与智能追问（不伪造 AI 输出）；如需开启需在本地环境配置 `DOUBAO_API_KEY` 或 `QWEN_API_KEY`。
3. **旧版视觉残留页面与 `/welcome` 守卫跳转**：见第 2.4 节，归 Muse 后续视觉统一规划。
4. **跨平台 CI 与合并审批**：本 PR #24 为 Draft，跨平台 GitHub Checks 结果以 PR 页面为准；本阶段未合并 main、未正式部署。后续整合顺序与复核由 ChatGPT 安排。

未合并 main、未部署正式环境，不自行进入下一阶段。
