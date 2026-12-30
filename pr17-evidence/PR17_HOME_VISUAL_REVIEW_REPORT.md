# M09-A.2 第二部分：PR #17 新版首页视觉对照与功能验收报告（WorkBuddy 独立只读验收）

验收人：WorkBuddy（按 V2.0 协议仅做本地运行测试与取证，**不做 UI 设计、不修改 Muse 任何视觉代码、不裁定最终视觉取舍**）
被测对象：PR #17（`feat(ui): M09-B 电脑/手机首页视觉移植（第一步）`，分支 `muse/m09b-visual-integration`）
被测提交 SHA：`f88d830300ec2192bceaac5a172246fc536214ab`（`fix(m09b.2): 手机搜索入口/验收定位兼容/封面实际加载`）
PR #17 远端分支最新复核：`git ls-remote origin refs/pull/17/head` 实测等于 `f88d830300ec2192bceaac5a172246fc536214ab`
独立工作区：`C:\Users\16560\WorkBuddy\2026-12-26-16-02-12\FamilyVault-pr17-visual`（detached HEAD `f88d830...`，`git diff` 为空，零源码改动）
隔离运行实例：独立临时数据库与媒体目录（工作区外 `pr17-data/`）、独立端口 `http://127.0.0.1:3197`（单端口生产模式托管 `VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1` 构建产物）；测试完成后已关闭，原 V0.1 预览 `5274`/`3101` 与 Muse 原稿 `5280` 全程未受影响。
证据归档分支（当前分支）：`test/m09b-home-visual-review-f88d830`（基于 `f88d830` 建立，独立 Draft PR 目标分支为 `muse/m09b-visual-integration`，仅新增 `pr17-evidence/` 证据文件，0 产品代码改动）。
**PR 编号**：**Draft PR #20**（验收证据 PR：https://github.com/XiaoJiao-07/FamilyVault/pull/20 ；被测 PR 为 **PR #17**）
**完整 Commit SHA**：
- 被测提交 SHA（PR #17 HEAD）：`f88d830300ec2192bceaac5a172246fc536214ab`
- 首轮证据提交完整 SHA：`d192563fc50377a5cec1f6427fee992c0f821544`
- 最新 PR head 完整 SHA：以 PR #20 页面 `head` 字段 / `git rev-parse origin/test/m09b-home-visual-review-f88d830` 实时值为准（追加报告更新会产生新提交，不硬编码自引用哈希）
**隐私与凭证合规声明**：全部截图仅使用 Muse 官方虚构演示种子（陈家、示例成员昵称与 `scripts/fixtures/muse-home/p01..p12.jpg`）与测试专用密码，不含真实家庭隐私、密钥或登录凭证；登录输入密码截图均遮蔽显示。

> **两轮复验与体积压缩说明**：本报告第 1～6 节记录 PR #17 首轮交付 `f88d830` 的实测结果；Muse 随后推送 `dc4fa3f`（补齐真实退出入口与 `data-testid` 定位、封面非阻塞有上限回退），第 **7** 节为针对该最新提交的完整复验。按统一交付规范二.3，本目录 `screens/` 与 `compare/` 截图已统一压缩为 JPEG（quality=85），`muse/` 原稿基准保留无损 PNG；首轮原始 PNG 仍完整保留在 Git 历史中，符合按阶段保留历史要求。

### 未解决的问题（首轮 `f88d830` 清单；最新 `dc4fa3f` 遗留问题见第 7.4 节）
1. **UI 安全退出入口缺失（`f88d830` 唯一 FAIL：`UI-LOGOUT-ENTRY`；在 `dc4fa3f` 已由 Muse 交付并实测通过）**：`f88d830` 外壳与 `/about` 可见退出按钮均为 0；`dc4fa3f` 已补齐并双端点击实测通过（见第 7 节）。
2. **D-01 首页纪念日区块恒为空（真实数据解析缺陷）**：`HomePage.vue:284` 未解包 `/api/data` 的 `{ value: [...], version }` 信封，需 Muse 修复。
3. **D-02 ~ D-07 视觉/信息取舍差异待负责人裁定**：相册前 4 去重与封面重复、问候全名与副标题空格、74px 通栏顶栏搜索胶囊位置与长度、最近上传静态 caption、封面帧选取、往年今日文案与成员预览 5/6；英文手机底栏 `Time Capsule` 75.7px/78px 较拥挤。WorkBuddy 未代改任何视觉代码。
4. **跨平台 CI 与整合回归待完成**：PR #20 证据分支触发的 CI 需在 GitHub 可用环境跑完；与 PR #16 / PR #19 的整合顺序及联合回归由 ChatGPT 决定。

---

## 1. 素材、数据量、语言与视口对齐说明
- **原稿基准**：直接从在线 Muse 原始 HTML `http://localhost:5280/ying-qin-kinvelin-uishe-ji.html` 重新导出 `view-dhome`（标注「基准 · 已通过」，宣传语默认「有宣传语」态，实测 `sloganVisible=true`）与 `view-mhome`。用整数 `clip` 裁剪，经 PNG 头核验精确为 **1440×1024** 与 **390×844**（`muse/` 目录）。
- **实际运行素材与数据**：使用 **Muse 官方自带演示种子脚本** `scripts/r51-muse-seed.mjs` 灌入真实接口：
  - 素材：Muse 设计稿内嵌的 12 张照片 `scripts/fixtures/muse-home/p01..p12.jpg`（真实 `/api/upload/image` 上传）。
  - 家庭与成员：「陈家」，6 位成员（owner 陈小觉 `chenxiaojue` + 陈秀兰、陈国安、陈建国、刘梅、陈小雨）。
  - 相册：按 Muse 顺序创建 5 个（日常大笑 / 爷爷奶奶 / 老照片修复 / 团圆饭 / 陈家 · 三代同堂），封面分别设为 p10/p07/p08/p04/p02，最近添加顺序经 `ROUND_RECENT` 控制。
  - 胶囊：写入 2 条未来胶囊（`奶奶八十岁生日` 20 天后、`除夕 · 陈家团圆` 38 天后，均 `is_unlocked:false`）。
  - 登录：`chenxiaojue` / `Kinvelin2026`（真实 `/login` 表单 UI 登录，首次访问 `/login` 被产品守卫导向 `/welcome` 后点「开始使用 FamilyVault」走真实流程）。
- **语言与视口**：中文模式显式设 `localStorage.yingqin_lang='zh-CN'`，浏览器 `locale='zh-CN'`；浅色 `yingqin_theme='light'`。桌面 `1440×1024`、手机 `390×844`（`isMobile:true, hasTouch:true`），两者均 `deviceScaleFactor:1`，因此运行截图文件像素严格为 **1440×1024** 与 **390×844**（已核验 PNG 头）。
- **并排对照图**（左原稿、右实际运行，1:1 无缩放并排，`compare/` 目录）：
  1. `compare/compare-desktop-home-muse-vs-runtime.jpg`（电脑端首页对照）
  2. `compare/compare-mobile-home-muse-vs-runtime.jpg`（手机端首页对照）
  3. `compare/compare-desktop-home-light-vs-dark.jpg`（电脑端浅色 vs 深色实测对照）

---

## 2. 测试结论汇总
- Muse 自带客户端单测（含 r62/r63/r64）在本工作区实测：**209 / 209 通过**（`client-unit-all.log`，`PR17_CLIENT_EXIT=0`）。
- 浏览器视觉与交互验收共 **15 项检查：14 PASS / 1 FAIL**（`run.log`，`PR17_REVIEW_EXIT=1` 如实返回非零）：
  - 唯一 FAIL：`UI-LOGOUT-ENTRY`——**Muse 新版界面仍未提供退出登录按钮**（任务要求第 5 项 R51 适配的前置依赖同样因此未满足）。
  - 在通过的功能测试中另发现 **1 个 PR #17 首页真实数据解析缺陷（D-01：纪念日区块恒为空）**——由于我们的脚本对纪念日只记录文本而原稿对照项在视觉上显示为空，未把该项判为浏览器脚本崩溃，但经单独接口与源码追踪已确认根因（见第 4 节），建议负责人/Muse 修复。
  - 视觉还原的最终「保留 / 整改 / 重做」裁定权属于负责人；本报告仅列出客观几何数据、并排目视差异与数据差异。

---

## 3. 六项补充功能验证逐项结果

| 项目 | 电脑端 1440×1024 结果 | 手机端 390×844 结果 | 证据截图（`screens/`） |
|---|---|---|---|
| **搜索** | **PASS**：真实点击顶栏 `.yq-search` 搜索胶囊进入 `/search`，输入「团圆」后页面展示**真实匹配结果「除夕 · 陈家团圆」**（给 全家 · 2027-02-06 解锁，标签「胶囊」），无页面错误。未发 `/api/*search*` 请求（走本地已同步数据检索过滤）。 | **PASS**：桌面搜索胶囊 `.yq-search` 正确隐藏，手机搜索图标 `.yq-search-icon` 可见并真实 `tap` 进入 `/search`，输入「团圆」正常。 | `desktop-search-results.jpg`、`mobile-search-results.jpg` |
| **相册入口** | **PASS**：① 侧栏「家庭相册」点击进 `/yingqin/albums`；② 封面「打开相册」按钮点击进 `/yingqin/albums/5`；③ 共享相册首卡点击进 `/yingqin/albums/5`，相册详情正常加载。 | **PASS**：① 共享相册卡真实 `tap` 进 `/yingqin/albums/5`；② 手机三快捷首卡点击进 `/yingqin/albums`。**注意 UX 语义**：三快捷首格文案与图标是「上传照片 / 分享给家人」（upload 图标），但 `to="/yingqin/albums"` 跳的是相册列表页而非上传界面——已如实记录交 Muse/负责人确认是否预期（非脚本误判）。 | `desktop-albums-list.jpg`、`desktop-cover-open-album.jpg`、`desktop-album-card-open.jpg`、`mobile-album-card-open.jpg`、`mobile-quick-albums.jpg` |
| **AI 采访入口** | **PASS**：侧栏「AI 采访」（`a[href="/interview"]`）点击进 `/interview` 并正常渲染采访界面、未跳回登录。首页右下 `.ai-card` 为 Muse 设计的「后续规划」卡（`aria-disabled="true"`、带「后续规划」标签，文字说明 AI 回忆整理仍在规划中），与正式 AI 采访导航入口是两回事，不做假按钮点击误判。 | **PASS**：底部 tab「AI 采访」（`.yq-tab[href="/interview"]`）真实 `tap` 进 `/interview`。 | `desktop-interview-entry.jpg`、`mobile-interview-entry.jpg` |
| **深色模式** | **PASS**：点击顶栏月亮按钮 → `.yq-shell` 与 `.muse-home` 的 `data-theme` 均变为 `dark`、`localStorage.yingqin_theme='dark'`，**刷新后仍保持 dark**，再点切回 `light`；深色下无横向溢出。目视并排图：背景、卡片、文字对比清晰可读，照片保持原色。 | **PASS**：顶栏主题按钮真实 `tap` 切换 dark、切回 light 正常，深色下 `scrollWidth` 无溢出。 | `desktop-home-dark-1440x1024.jpg`、`mobile-home-dark-390x844.jpg`、`compare-desktop-home-light-vs-dark.jpg` |
| **英文长文本** | **PASS（有拥挤观察项）**：切换 `en-US` 后导航显示英文（Home / Photos / AI Interview / Family Stories…），`Good evening, 陈小觉`（displayName 为中文真实姓名正常保留），页面级 `horizontalOverflow=false`，全部 10 张可见图片正常加载。额外做**临时 DOM 超长英文压力测试**（向相册名注入 110+ 字符英文标题、问候语注入长英文，不写入任何数据）页面仍无横向溢出（省略/截断生效）。 | **PASS（底栏标签拥挤）**：`en-US` 下页面无横向溢出，三快捷英文正常。**底栏几何实测**：5 个 tab 各宽 `78px`，英文 `Time Capsule` 标签宽 **75.69px**（左右各仅 1.16px 余量），与相邻 `Memory Map`（宽 72.63px）的标签净间隙仅 **3.8px**（相邻无重叠但非常拥挤）；`AI Interview` 宽 66.13px、`Family Tree` 宽 63.98px。建议 Muse 评估手机英文底栏短标签或字号策略（WorkBuddy 不改 CSS）。 | `desktop-home-en-1440x1024.jpg`、`desktop-home-en-longstress-1440x1024.jpg`、`mobile-home-en-390x844.jpg`、`mobile-home-en-fullpage.jpg` |
| **退出登录** | **底层链路 PASS / UI 入口 FAIL（未交付）**：AppShell 外壳内可见退出控件 **0 个**，`/about`（我的/账户页）可见退出按钮也 **0 个**（`/about` 截图为证，i18n 仅有 `settings.logout` 文案未被组件引用）。底层真实会话测试全部通过：用当前浏览器 token 调 `POST /api/auth/logout` 返回 **200**；同一旧 token 再请求 `/api/auth/me` 返回 **401**（服务端已吊销）；随后访问 `/` 被守卫送至 `/login`；再用 UI 表单重新登录成功回到 `/`。 | 同上（手机端外壳同样无退出按钮）。 | `desktop-about-page.jpg`、`desktop-after-logout-redirect.jpg` |

---

## 4. 与原稿并排对照的主要一致点与差异清单（供负责人裁定）

### 4.1 经实测与原稿参数一致的部分
- **桌面**：问候区排版与右上角英文/中文宣传语位置一致；`home-grid` 左主栏 + 右 `336px` 记忆栏布局；家庭封面高实测 **304px**（原稿 304px），标题「陈家 · 三代同堂」一致；最近上传桌面 4 张可见；共享相册 4 列卡片样式；往年今日缩略图卡样式；酒红品牌色与圆角风格一致。
- **手机**：封面高实测 **238px**（原稿 238px）、圆角字幕一致；三快捷 3 列（上传照片 / 家庭成员 / 家庭故事）与原稿顺序一致；往年今日卡（缩略图 + 标题 + 日期）位置在首屏上半部与原稿一致；最近上传 4 项 DOM 中手机 3 张可见（第 4 张隐藏，符合 Muse 报告设计）；页面 390px 宽度无横向溢出。
- **Muse 已在报告中主动申报的已知偏差**（本次复核属实，非新发现）：手机端保留了共享相册区（原稿手机首屏未画共享相册段）；右栏新增「家庭成员」块保留真实入口；封面按钮是真实「打开相册」而非原稿演示的「更换封面」；顶栏/底栏沿用已定 AppShell 与五项导航未按原稿画板重做（因此手机底栏为 `首页 / AI 采访 / 家族图谱 / 记忆地图 / 时光胶囊`，与原稿 `首页 / 相册 / AI / 记忆 / 我的` 及原稿手机状态栏 `20:52`、圆角手机外框不同）。

### 4.2 本次额外发现的问题与未申报视觉/数据差异（建议负责人/Muse 关注）
1. **D-01【真实功能/数据解析缺陷】纪念日区块恒为空（原稿显示 2 个纪念日）**
   - 现象：右栏「即将到来的纪念日」在桌面与手机（中英文）均显示空态「还没有即将到来的纪念日」。
   - 根因（已用接口响应实锤）：种子脚本已通过真实 `PUT /api/data/time_capsules` 写入 2 条有效未来胶囊；服务端 `GET /api/data` 返回的 `res.data.time_capsules` 是**带版本信封的对象** `{ value: [ 2 条胶囊数组 ], version: '...', updatedAt: '...' }`，而 PR #17 `client/src/yingqin/pages/HomePage.vue:284` 写的是：
     `capsules.value = res?.success && Array.isArray(res.data?.time_capsules) ? res.data.time_capsules : []`
     `Array.isArray(信封对象)` 恒为 `false`，导致数据被丢弃。
   - 最小修复建议（因位于 Muse 的 `HomePage.vue`，WorkBuddy 未修改，交 Muse 或经授权后处理）：兼容解包信封 `{ value }` 与裸数组 `const raw = res?.data?.time_capsules; capsules.value = Array.isArray(raw) ? raw : (Array.isArray(raw?.value) ? raw.value : [])`。
2. **D-02【共享相册排序/筛选】前 4 卡片与封面重复，挤掉了原稿的「日常大笑」**
   - `albumsPreview = albumState.albums.slice(0, 4)` 直接按服务端返回顺序取前 4：运行版显示 `陈家 · 三代同堂(5张) / 团圆饭(3张) / 老照片修复(2张) / 爷爷奶奶(2张)`。
   - 原稿 4 张为 `团圆饭 / 老照片修复 / 爷爷奶奶 / 日常大笑`（不含作为封面的「陈家 · 三代同堂」；128/86/214/342 张是原稿静态假数据，运行用真实张数是正确的）。
   - 差异点：封面图与下方第 1 张相册卡同图重复。是否排除封面相册后再取 4 张由负责人/Muse 决定。
3. **D-03【文案细节】问候昵称与副标题空格/计数**
   - 问候：原稿「晚上好，小觉」，运行「晚上好，陈小觉」（直接取完整 `displayName`）。
   - 副标题：原稿「12 月 29 日，星期二 · 陈家有 3 张新照片，奶奶刚刚来过。」；运行「12月30日星期三 · 陈家有 12 张新照片，陈秀兰 刚刚上传。」（日期数字间无空格符合紧凑格式，但把全部 12 张照片计作「新照片」，且人名后「陈秀兰 刚刚上传」多一个空格）。
4. **D-04【桌面搜索框位置】74px 通栏顶栏 vs 原稿右上内容区搜索胶囊**
   - 原稿 `view-dhome` 没有通栏 74px 顶栏，搜索胶囊位于右侧内容区顶部 slogan 上方；PR #17（M09-B.1）为框架还原在 AppShell 加了 74px 通栏顶栏并把搜索胶囊放在其左侧（宽 max 520px，实测渲染宽度因 flex:1 拉满中间区域，实测顶栏搜索胶囊明显比原稿长）。目视见 `compare-desktop-home-muse-vs-runtime.jpg` 顶部。Muse 报告将此项描述为「框架视觉按原稿还原」，与画板实际位置有出入，请负责人确认采用哪种。
5. **D-05【最近上传说明文字】静态 caption 与原稿差异**
   - 原稿静态态照片下方即显示说明（如「奶奶的厨房 · 2 小时前」），运行版 `.cap` 静态隐藏（Muse 报告注明为 hover 说明，但当前数据只有相册名·上传人而非照片标签+相对时间，因种子未写 label 字段走 `originalName`）。属于信息呈现取舍，供负责人确认。
6. **D-06【封面照片帧】**
   - 封面标题一致为「陈家 · 三代同堂」，运行版封面取种子设置的相册封面 `p02`，与原稿 HTML 内嵌的那帧沙发合影在人物取景上不同（同属家庭合影素材集，构图氛围接近）。
7. **D-07【往年今日文案与成员预览数】**
   - 原稿往年今日标题为故事文案「三年前的今天，奶奶第一次讲起老宅的故事」+「已整理为家庭故事」；运行版显示「3 年前的今天」+「2023/12/30 · 陈家 · 三代同堂」（取真实照片年份差与日期）。成员块 `memberItems=5`（种子 6 位成员，预览截断前 5 人）。

---

## 5. 跨平台 CI 与分支独立性声明
- PR #16 的 CI 红叉已确认仅由 2 个 macOS runner 未分配取消造成；本次不以该取消豁免或关闭任何跨平台必测项。本报告全部浏览器测试在 Windows Edge（Chromium）本地隔离环境完成，未在 macOS / WebKit 实机运行；已触发 PR #16 被取消 macOS 任务的 GitHub 补跑（attempt 2）：截至最新核查，`macos-15-intel/chromium`（job `163295436500`）与 `macos-latest/webkit`（job `163295515688`）均已分配 runner 并通过（success），`ios-cookie-webview-acceptance`（job `163295436046`）仍在排队；本证据 PR #20 与 PR #19 的 CI 也应在可用环境独立跑完供 ChatGPT 核查。
- 技术修复分支 `fix/m09a-album-version-scope`（Draft PR #19）与 Muse UI 分支 `muse/m09b-visual-integration`（PR #17）完全独立；本证据分支 `test/m09b-home-visual-review-f88d830` 只新增 `pr17-evidence/` 文件。未合并任何分支、未部署、未修改任何 Muse 视觉设计文件。整合顺序与联合回归由 ChatGPT 决定。

## 6. 证据文件索引（`pr17-evidence/`）
- `PR17_HOME_VISUAL_REVIEW_REPORT.md`：本报告
- `run-review.mjs`：可复跑验收脚本（支持 `PR17_BASE` / `MUSE_ORIG_URL` / `PR17_OUT` 环境变量）
- `pr17-visual-results.json`：15 项结构化结果与全部几何/文本指标
- `run.log`、`client-unit-all.log`：浏览器运行日志与 Muse 单测日志
- `muse/`：原稿 1:1 导出 2 张（严格 1440×1024、390×844）
- `compare/`：3 张并排对照合成图
- `screens/`：运行实拍与交互截图（首页中/英/深/浅、搜索、相册、AI 采访、`/about` 等）

---

## 7. 第二轮复验：PR #17 最新交付提交 `dc4fa3f`（含 Muse 交付的真实退出入口）

### 7.1 交付元数据
- **阶段编号**：M09-A.2 第二部分（新版首页视觉与交互验收·第二轮最新提交复验）
- **被测 PR 编号**：PR #17（分支 `muse/m09b-visual-integration`）
- **本证据 PR 编号**：**Draft PR #20**（分支 `test/m09b-home-visual-review-f88d830`，base `muse/m09b-visual-integration`）
- **被测完整 Commit SHA**：`dc4fa3f2fd168ae700067b752647146b890a30d6`（提交标题：`fix(m09b): AppShell真实退出入口/稳定测试定位/封面有上限非阻塞回退`）
- **本证据首轮归档完整 SHA**：`d192563fc50377a5cec1f6427fee992c0f821544`；首轮元数据补充提交 `c4dc912973d1d9c3989a67d5f0fa58457909e36c`；本轮最新 head 以 PR #20 页面 `head` / `git rev-parse origin/test/m09b-home-visual-review-f88d830` 为准。
- **独立测试工作区**：`FamilyVault-pr17-visual`（detached HEAD 切至 `dc4fa3f...`，`git diff` 为 0 行，**未修改 Muse 任何源码**），重新构建 `VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1` 产物。
- **隔离环境**：全新临时数据库与媒体目录（`pr17-data-dc4/`）、端口 `3197`、Muse 官方种子 `scripts/r51-muse-seed.mjs`（`SEED_EXIT=0`，素材 p01..p12、5 相册、2 条未来胶囊、演示账号 `chenxiaojue`）。测试结束已停止 `3197` 服务（原预览 `5274`/`3101` 与 Muse 原稿 `5280` 未受影响）。
- **证据位置**：`pr17-evidence/dc4fa3f/`（原稿 `muse/` 2 张无损 PNG；并排对照 `compare/` 3 张 JPG；运行与退出实测截图 `screens/` 25 张 JPG；结构化结果 `pr17-visual-results.json`；`run.log`、`client-unit-all.log`、`seed.log`、`run-review.mjs`）。所有截图均为虚构种子数据，不含真实家庭隐私、真实密码或 Token。

### 7.2 总体结果
- 客户端全量单测：**213 / 213 通过**（`PR17_DC4_CLIENT_EXIT=0`，含 Muse 新增 `r65-m09b-home-final.test.mjs` 4 项退出/定位/封面测试）。
- 浏览器视觉与交互验收：**15 项全部 PASS（15 PASS / 0 FAIL，`PR17_DC4_REVIEW_EXIT=0`）**：
  - `MUSE-BOARDS`、`VIS-D-MAIN`、`VIS-M-MAIN`、搜索/相册/AI 采访/深色/英文六项补充功能全部通过。
  - **`UI-LOGOUT-ENTRY` 由 FAIL 转为 PASS**：实测 `[data-testid="yq-logout"]:visible` 桌面侧边栏 = 1、手机顶栏 = 1、`/about` 页可见 = 1；`data-testid="yq-current-user"` 桌面文本「当前用户：陈小觉」、手机头像 `aria-label="当前用户：陈小觉"` 均正确。
  - **`FN-LOGOUT` 用真实 UI 按钮点击实测双端通过**（不再是仅接口模拟）：电脑端点击 `[data-testid="yq-logout"]:visible` → 跳转 `/login` → 退出前旧 token 请求 `/api/auth/me` 返回 **401** → `localStorage` token 已清空 → UI 重新登录回到 `/`；手机端同样点击可见顶栏退出按钮完整走通 `/login` + 旧 token **401** + 本地清理 + 重登录成功。证据截图：`screens/desktop-ui-after-logout.jpg`、`screens/mobile-ui-after-logout.jpg`、`screens/mobile-home-with-logout.jpg`。

### 7.3 首页几何与素材复核（`dc4fa3f`）
- 桌面 `1440×1024`（截图 PNG 原始像素核验 `[1440,1024]`）：封面 `w=706, h=304`、标题「陈家 · 三代同堂」、CTA `/yingqin/albums/5`；最近上传 DOM 4 / 可见 4；相册预览卡 4 张；图片 `imgsLoaded=10 / imgsTotal=10`；`sloganVisible=true`；无横向溢出（`horizontalOverflow=false`）。
- 手机 `390×844`：封面 `w=342, h=238`；最近上传可见 3；相册卡 4 张；图片 `9 / 9` 加载；手机三快捷入口文本正常；无横向溢出。Muse 新改的有上限非阻塞封面回退（`COVER_FALLBACK_LIMIT=4`）在真实构建下未造成封面卡「加载中」或图片加载失败。

### 7.4 `dc4fa3f` 遗留 / 未解决的问题（交 Muse 与负责人裁定）
1. **D-01 纪念日区块仍为空（代码缺陷，建议 Muse 修复）**：`dc4fa3f` 中 `client/src/yingqin/pages/HomePage.vue:294` 仍为 `Array.isArray(res.data?.time_capsules)`，未解包 `/api/data` 版本信封 `time_capsules: { value: [...], version, updatedAt }`；本轮实测 `anniTexts: []`（种子已确认写入 2 条未解锁未来胶囊）。建议改为 `const raw = res?.data?.time_capsules; capsules.value = res?.success && Array.isArray(raw?.value ?? raw) ? (raw?.value ?? raw) : []`。
2. **D-02 相册预览取舍**：预览相册名仍为 `['陈家 · 三代同堂', '团圆饭', '老照片修复', '爷爷奶奶']`（4 张），「日常大笑」仍未进入前 4（与封面 `陈家 · 三代同堂` 占位及排序策略相关），属负责人/Muse 取舍范围。
3. **D-03 ~ D-07 文案与视觉差异保持原状**：问候全名「晚上好，陈小觉」（原稿「小觉」）、副标题「12月30日星期三 · 陈家有 12 张新照片，陈秀兰 刚刚上传。」（人名后空格与「12 张新照片」统计口径）、74px 通栏顶栏搜索位置与原稿右上搜索胶囊差异、静态 caption、往年今日文案、成员预览 5/6。均记录未代改，最终裁定权属负责人。
4. **跨平台与整合**：本 PR #20 触发的 GitHub CI 需在可用环境跑完供 ChatGPT 核查；R51.2/R51.3 适配 AppShell 已在 PR #19 侧完成（与本提交 `dc4fa3f` 在本地一次性合并环境实测 R51.2 4/4、R51.3 11/11 通过，详见 Draft PR #19 报告与证据）。未合并 main、未部署。
