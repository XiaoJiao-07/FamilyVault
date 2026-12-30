# Yingqin · 电脑端首页 Muse 源码级移植（R51.1）

> 日期：2026-12-30
> 分支：`feat/yingqin-ui-integration`（PR #7）
> 范围：**仅电脑端首页**（≥1024px 视口）。其余页面（电脑端共享相册/照片详情/照片预览/批量上传、手机端 5 页）未做视觉改造，等待产品负责人确认首页后再逐页推进。
> 视觉基准：`ying-qin-kinvelin-uishe-ji.html`（Muse 原稿，21,709,320 字节 / 21,677,367 字符 / 3220 行，仓库外交付物）
> 设计源读取方式：脚本逐字读取，未凭记忆或文字描述重建

## 1. 开发方式（A 方案）

采用 **A 方案：直接提取 Muse 原始 HTML、CSS、SVG 及页面结构，转换为 Vue 组件**。

路径：Muse 原始 HTML 结构 → 提取页面 DOM → 保留原始 CSS 及类名 → 转 Vue 模板 → 固定数据换真实数据绑定 → 模拟交互换真实业务逻辑 → 接入现有 API → 真实功能测试。

- 未重新设计任何界面；未改写 Muse 的配色、字体、间距、圆角、信息层级。
- 仅做必要工程调整（见第 4 节），每项均可追溯到具体文件。
- 原稿中首页视图 `#view-dhome` 位于第 995 行；外壳 `sideHTML()` 位于第 2671 行、`renderChrome()` 位于第 2689 行；内联 `<style>` 位于第 12 行；Logo symbol `#logo-ying` 位于第 881 行；`<script>` 位于第 2648 行。

## 2. 预览入口（两个独立服务，保持运行）

| 入口 | 内容 | 地址 | 端口 |
|---|---|---|---|
| A | Muse 原始 HTML（未经视觉修改） | `http://localhost:5280/ying-qin-kinvelin-uishe-ji.html` | 5280（静态服务） |
| B | Vue 应用（真实后端 + 真实登录） | `http://localhost:5273` | 5273（Vite）/ 3100（API） |

演示账号：`chenxiaojue / Kinvelin2026`（陈小觉 · 陈家，6 位成员）。数据由 `scripts/r51-muse-seed.mjs` 经真实 HTTP API 写入本地演示后端，非前端 mock。

- 电脑端访问：本机浏览器打开上表地址（推荐 Chrome/Edge，视口 1440×1024 与验收一致）。
- 手机端访问：同一局域网设备打开 `http://<本机局域网IP>:5273`（本机当前 IP：`172.30.63.68`）；A 入口为 `http://172.30.63.68:5280/ying-qin-kinvelin-uishe-ji.html`。手机端布局本轮未移植，仅用于查看登录与现有移动端页面。

## 3. 直接复用的 Muse 源码

### 3.1 CSS（逐字复用）

- 生成物：`client/prototype/muse/muse-home.css`（131 条原稿规则 + 文件末尾「工程适配」块，14.6 KB）
- 生成器：`r51-evidence/extract-muse-home-css.mjs`（可重放、可审计）
- 来源：Muse 内联 `<style>`（61,860 字符 / 821 行）的以下行区间，**属性声明逐字保留**：
  - 2–8 行：`:root` 设计变量（`--burgundy-900/--burgundy/--burgundy-600/--blush/--bg/--warm/--white/--ink/--grey/--gold/--line/--line2/--sans/--serif` 等）
  - 9–16 行：基础重置（`*`、`body`、`button`、`img`、`:focus-visible`、`svg.ic`）
  - 66–190 行：`.app` 产品令牌（`--side/--bg/--surface/--ink/--sub/--hair/--primary/--deep/--tint/--gold/--r/--field`）与桌面框架、页头、首页全部组件
- 唯一变换：为每个选择器加 `.muse-app` 作用域前缀（`:root`/`.app`/`body` → `.muse-app`，`*` → `.muse-app, .muse-app *`，`html` 丢弃，`body` 的 `padding-bottom` 删除）。
- 直接复用的选择器（示例，全部见生成文件）：
  - 基础/通用：`.av(.s/.m/.l/.xl)`、`.av-stack`、`.btn(.primary/.ghost/.soft/.dark/.block)`、`.soon`、`.chiprow/.chip(.on)`、`.ph`（`img/.cap/.badge/.tick/.sel`）、`.field`、`.switch`、`.bar`
  - 桌面框架：`.desk`、`.side`、`.side-logo(.mk/b/span)`、`.nav`、`.nav a`（`:hover`/`.on`/`svg.ic`/`.soon`）、`.side-foot`、`.account`、`.main`、`.topbar`、`.search`、`.fam-switch`、`.icon-btn`、`.icon-btn .dot`、`.content`、`.page-head`、`.tabs`
  - 首页：`.greet`、`.greet h1`、`.greet p`、`.greet .slogan-en`、`.greet .slogan-en b`、`.home-grid`、`.cover`、`.cover img`、`.cover figcaption`、`.cover figcaption b`、`.cover figcaption span`、`.cover .edit`、`.sec-head`（`h2`/`span`/`a`/`a svg`）、`.photo-row`、`.photo-row .ph`、`.album-row`、`.album`、`.album .ph`、`.album b`、`.album span`、`.rail .block`、`.rail h3`、`.rail h3 svg`、`.today`（`img`/`b`/`span`）、`.anni`（`.date`/`b`/`span`）、`.ai-card`（`.ai-head`/`p`/`button`/`.soon`）
- 原稿交互态（`:hover` 图片缩放 1.04、`.cap` 渐显、导航 hover/on、按钮 hover）一并保留。

### 3.2 SVG 图标与 Logo（逐字复用）

- 原稿 sprite 含 **44 个 `<symbol>`**（`logo-ying`、`logo-c1/c2/c3` 及 `i-home/i-image/i-users/i-graph/i-capsule/i-archive/i-book/i-spark/i-map/i-search/i-bell/i-chev/i-chevd/i-trash/i-gear/i-heart/i-memory/i-check` 等）。
- 提取为 `client/prototype/muse/sprite.js`（8,505 字节），经 `MuseSprite.vue` 以原始 `<svg><defs><symbol>` 注入页面；模板使用 `<use href="#logo-ying" />` 等原引用方式。
- 侧栏 Logo：`#logo-ying` 置于 `.side-logo .mk`（46×46 圆角 13px、深酒红底、30×30 图形），右侧 `Yingqin`（22px）与 `映亲`（11.5px / letter-spacing .3em）——全部来自原稿结构。

### 3.3 HTML 结构（DOM 层级与类名一致）

外壳 `MuseDesktopShell.vue`（对应 `sideHTML()` / `renderChrome()`）：

```
.muse-app
├─ aside.side
│  ├─ .side-logo > .mk > svg > use#logo-ying ; div > b(Yingqin) + span(映亲)
│  ├─ nav.nav > a × 9（首页/家庭相册/家庭成员/家庭图谱/记忆地图·规划/时光胶囊/家庭档案/家庭故事/Yingqin AI·后续）
│  └─ .side-foot > nav.nav × 2（回收站/设置）+ .account > span.av.m + div > b + span
└─ .main
   ├─ .topbar > button.search(svg#i-search + 文案) + button.fam-switch(家庭名 + #i-chevd) + button.icon-btn(#i-bell + i.dot) + span.av.m
   └─ .content > <router-view />
```

首页 `MuseDesktopHome.vue`（对应 `#view-dhome`）：

```
.greet
├─ div > h1（问候）+ p（日期 · 家庭动态）
└─ .slogan-en > b（英文标语）+ br + 中文标语
.home-grid
├─ div
│  ├─ figure.cover > img + figcaption > div > b + span ; a.edit
│  ├─ .sec（最近上传）> .sec-head（h2 + span + a 查看全部）> .photo-row > .ph × 4（img + .cap）
│  └─ .sec（共享相册）> .sec-head（h2 + span + a 进入相册）> .album-row > .album × 4（.ph > img + b + span）
└─ aside.rail
   ├─ .block（往年今日）> h3(#i-memory) + .today（img + div > b + span）
   ├─ .block（即将到来的纪念日）> h3(#i-heart) + .anni × n（.date > b + span ; div > b + span）
   └─ .block > .ai-card（.ai-head(#i-spark + soon) + p + button）
```

### 3.4 字体

`client/prototype/index.html` 引入与 Muse 相同的 Google Fonts：`Manrope`（400/500/600/700/800）、`Noto Sans SC`（400/500/700/900）、`Noto Serif SC`（600/700）。实测 Manrope 已加载，计算字体族与 Muse 一致。

## 4. 必要工程改造（非视觉设计改动）

| # | 改造 | 原因 | 位置 |
|---|---|---|---|
| 1 | 作用域前缀 `.muse-app` | 原稿样式面向独立展示页；项目存在全局 `base.css` 与旧页面样式，需隔离互不污染 | `muse-home.css` / `extract-muse-home-css.mjs` |
| 2 | 画布流体化：`.muse-app{display:flex;width:100%;min-height:100vh}`；`.content{overflow:visible;min-width:0}` | 原稿 `.desk` 为固定 1440×1024 展示画布；实时应用需占满视口并允许纵向滚动 | 工程适配块 |
| 3 | 恢复继承基线：`.muse-app{font-size:16px;line-height:normal}`；`button{font-size:13.3333px}`；`.search/.fam-switch/.icon-btn/a.edit{min-height:0}` | 项目全局 `body` 为 15px/24px；原稿 `button{min-height:36px}` 会撑高圆形/整行按钮 | 工程适配块 |
| 4 | `img.media-img{background:transparent}` | 项目照片组件 `MediaImage` 自带底色，原稿 `img` 无背景，底交由 `.ph`/`.cover` 提供 | 工程适配块 |
| 5 | 静态数据 → 真实数据绑定 | 问候/日期/家庭动态、封面（封面相册及其封面图）、最近上传（`GET /api/albums/photos` 前 4）、共享相册（封面相册之外前 4）、往年今日（真实 `capturedAt`）、纪念日（真实 `time_capsules`） | `MuseDesktopHome.vue` + `lib/store.js` |
| 6 | 链接与事件 | `router-link` 替代 `href="#"`；搜索按钮 → 既有搜索浮层（`state.searchOpen`）；家庭切换 → 既有浮层；铃铛 → toast；账户/头像 → `/settings#account`；照片点击 → `PhotoViewer`；封面「更换封面」→ `/albums/:id` | `MuseDesktopShell.vue` / `MuseDesktopHome.vue` |
| 7 | 空态组件样式 | 真实数据为空时不伪造照片、标题或纪念日：`.cover--empty`、`.rail-empty` | 工程适配块 + 模板 `v-else` |
| 8 | AI 卡文案如实化 | Muse 的「爷爷奶奶的五十年 · 42 张照片 3 段录音 / 查看这段回忆」为虚构示例；按既定约束不得展示虚假生成内容，改为「规划中」说明与「了解规划」按钮 | `i18n` 的 `muse.ai*` 键 |
| 9 | i18n | 新增 27 个 `muse.*` 键（中英各 510 键，一一对应） | `client/prototype/i18n/{zh-CN,en-US}.js` |
| 10 | 视口切换 | `≥1024px` 渲染 `MuseDesktopShell` + `MuseDesktopHome`；`<1024px` 保留既有移动端页面（本轮未移植，未改动其视觉） | `AppShell.vue` / `HomePage.vue` |
| 11 | 隔离演示数据 | `scripts/r51-muse-seed.mjs` 经真实 API 写入：陈家 6 账号、5 个相册（相册顺序与封面按 Muse 首页对齐）、12 张 Muse 原稿素材（`scripts/fixtures/muse-home/p01..p12.jpg`，从原稿内嵌照片提取）、2 条时光胶囊 | `scripts/r51-muse-seed.mjs` |
| 12 | 照片加载 | 以既有 `MediaImage`（签名 URL、失败占位）替代原稿静态 `src`；图片 `object-fit/object-position` 由原稿 `.cover img`、`.ph img` 规则控制 | `MuseDesktopHome.vue` |

说明：原稿 CSS 中 `.desk {width:1440px;height:1024px}` 规则在生成文件中保留为 `.muse-app .desk`（当前 DOM 未使用 `.desk` 类），未修改其声明。

## 5. 视觉验收（1440×1024）

截图（`docs/design/screenshots/r51_1/`，与 `r51-evidence/visual/` 同内容）：

- `r51-muse-home-1440x1024.png` —— Muse 原稿桌面首页
- `r51-vue-home-1440x1024.png` —— Vue 移植后首页（真实登录、真实 API）
- `r51-home-compare-side-by-side.png` —— A/B 并排对比

截图条件：Muse `.canvas` 盒 `1440×1024 @ (0,0)`；Vue 页面 `scrollWidth=clientWidth=1440`、`scrollHeight=clientHeight=1024`，无滚动条；两侧控制台错误 0；Manrope 已加载。

### 5.1 逐元素实测一致项

`.side 266×1024`、`.side-logo 229×72.2 @(18,30)`、`.nav a 229×52`、`.topbar 1174×74 @x=266`、`.search 520×45 @(310,14)`、`.greet h1 34px/800/line-height 40.8px @(314,100)`、`.cover 706×304 @(314,194)`、`.photo-row .ph 165×136`、`.album .ph 165×112`、`.rail 336 @x=1056`；字体族/字号/字重/行高/字距、颜色、圆角、内边距、外边距、间距、网格列（`1fr 336px`、`repeat(4,1fr)`）均与 Muse 一致。

测量方式：`r51-evidence/measure-compare-home.mjs` 对两侧同一选择器采集 `getBoundingClientRect` 与 13 项 computed style，阈值 1px，结果写入 `r51-evidence/muse-vue-home-measure.json`。

### 5.2 实测差异（当前 5 项，均为文案/真实数据差异，无布局或令牌差异）

| 选择器 | 实测差值 | 原因 |
|---|---|---|
| `.slogan-en` | x −1.3px（宽 +1.3px） | 品牌既有中文标语 `brandTaglineZh` 末尾带「。」，Muse 无（`brand.js` 既有口径，未改动） |
| `.cover figcaption b` | 宽 −11.9px | 标题文本/字体完全相同（`陈家 · 三代同堂`，Manrope 20px/700）；宽度由同容器副标题撑开，副标题为真实「更新于 2026年12月30日」而非 Muse 的「2026 年中秋摄于老家客厅」 |
| `.cover .edit` | margin-left 差 11.8px | 同上，`.edit` 为 `margin-left:auto` |
| `.today b` | 宽 −29.2px / 高 −22.4px | 真实数据仅能得出「3 年前的今天」，Muse 为两行虚构标题「三年前的今天，奶奶第一次讲起老宅的故事」 |
| `.ai-card button` | 宽 −28px | 如实文案「了解规划」（4 字）vs Muse 虚构功能「查看这段回忆」（6 字）；`.ai-card p` 亦为如实说明 |

其余真实数据性文案差异（不影响几何）：问候语「下午好，陈小觉」vs Muse 静态「晚上好，小觉」；副标题日期/新照片数/上传人；相册计数「3 张 · 6 位成员」vs Muse 128/86/214/342 张；纪念日来自真实 `time_capsules` 两条。

## 6. 验证记录

- 根测试（`npm test` 5 个文件）：37 pass / 0 fail
- 客户端测试（`node --test client/tests/*.test.mjs`）：104 pass / 0 fail
- 服务端测试（`node --test server/tests/*.test.mjs`）：476 pass / 2 skipped / 0 fail（共 478）
- 客户端生产构建（`npm run build`）：成功
- 浏览器实测：Vue 首页登录后渲染正常，无控制台错误，无横向滚动

## 7. 范围边界与后续

- 本轮只交付电脑端首页；未改其他 9 个页面的视觉；未设计新 UI；未修改 main；未合并 PR；未部署。
- 待产品负责人确认首页后，再按同一方法（A 方案）逐页移植：电脑端共享相册 → 电脑端照片详情 → 电脑端照片预览 → 电脑端批量上传 → 手机端 5 页。
- R51.1 数据层改造（`/api/albums/photos` 家庭级照片流、相册/照片分页、请求队列与并发控制、加载更多与失败重试）与本移植同批提交，见 `server/src/services/albums.js`、`server/src/routes/albums.js`、`client/prototype/lib/{store,pagination,requestQueue}.js`、`client/prototype/pages/AlbumsPage.vue`。
