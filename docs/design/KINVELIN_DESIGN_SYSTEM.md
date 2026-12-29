# Kinvelin 设计系统（R50 原型）

> 代码来源：`client/prototype/styles/tokens.css`（令牌）、`client/prototype/styles/base.css`（基础组件样式）、`client/prototype/components/`（组件）。
> 本文件只描述**已实现**的内容；尚未实现的统一标注「规划中」，不写入可用能力清单。

---

## 1. 设计原则（对应任务书七项调性）

| 原则 | 界面规则 | 反例（禁止） |
| --- | --- | --- |
| International | 中英双语同权；文案不写死在中文字符串里；日期/数字/文件大小走 `Intl`；英文区允许更长标题不换行溢出 | 中文硬编码进模板、英文直译导致断词 |
| Minimal | 一屏一个主任务；分隔用 1px 线；图标只做功能提示 | 多层卡片嵌套、装饰性插画 |
| Premium | 大图优先、大量留白、酒红与暖白为主、香槟金只做点缀 | 大面积渐变、玻璃拟态、霓虹描边 |
| Warm | 问候语、空状态、时间胶囊用第一人称；空状态给下一步动作 | 「暂无数据」式冷文案（本原型空状态均带说明与 CTA） |
| Timeless | 直角圆润但克制（6–16px）；不使用流行视觉特效 | 渐变按钮、发光阴影、3D 卡片翻转 |
| Intelligent | AI 只以「Kinvelin AI」占位并标注「规划中」 | 伪造 AI 结果、假数据图表 |
| Private | 图片永远短时签名；退出/切换家庭即清空内存数据；不显示物理路径 | 展示服务器路径、把家庭数据写进 localStorage |

---

## 2. 设计令牌（Design Tokens）

`client/prototype/styles/tokens.css` 定义 `:root` 变量，组件**全部引用变量**，不写死色值与尺寸。

### 2.1 颜色

| 分组 | 令牌 | 值 |
| --- | --- | --- |
| 品牌·酒红 | `--c-burgundy-950 / 900 / 800 / 700 / 100 / 50` | `#351119` / `#501A28` / `#682337` / `#823249` / `#F3E8EC` / `#FAF4F6` |
| 中性 | `--c-bg` / `--c-bg-sunken` / `--c-surface` | `#F8F8F7` / `#F2F2F0` / `#FFFFFF` |
| 文字 | `--c-ink` / `--c-ink-2` / `--c-ink-3` | `#1D1D1F` / `#656567` / `#737377` |
| 线 | `--c-line` / `--c-line-strong` | `#E8E8E6` / `#D8D8D5` |
| 强调/语义 | `--c-gold` / `--c-success` / `--c-warning` / `--c-danger` | `#C5A675` / `#287A55` / `#996115` / `#B93838` |
| 语义底 | `--c-success-bg` / `--c-warning-bg` / `--c-danger-bg` | `#EDF5F1` / `#F9F1E7` / `#F9EDED` |
| 照片浮层 | `--c-overlay-strong` / `--c-overlay-soft` | `rgba(20,12,14,.94)` / `rgba(20,12,14,.55)` |
| 深底文字 | `--c-on-dark` / `--c-on-dark-2` / `--c-on-dark-line` | `#FAF7F4` / `rgba(250,247,244,.72)` / `rgba(250,247,244,.16)` |

### 2.2 字体与字号

- `--font-sans`：系统字体栈（Inter → 系统西文 → PingFang SC / Microsoft YaHei / Noto Sans SC → Arial）。
- 字号：`--fs-brand 24` / `--fs-h1 32` / `--fs-h2 24` / `--fs-h3 18` / `--fs-body 15` / `--fs-aux 13` / `--fs-nav 15`；移动端（<768px）`26 / 20 / 17 / 16 / 13`。
- 行高：`--lh-tight 1.25`、`--lh-snug 1.4`、`--lh-base 1.6`。
- 字重：`--fw-regular 400`、`--fw-medium 500`、`--fw-semibold 600`。
- 字距：`--tracking-tight -0.015em`。

### 2.3 间距 / 圆角 / 阴影 / 动效 / 层级 / 布局

| 分组 | 令牌 | 值 |
| --- | --- | --- |
| 间距 | `--s-1 … --s-10` | `4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 / 48 / 64` |
| 圆角 | `--r-xs` `--r-btn` `--r-input` `--r-card` `--r-photo` `--r-lg` `--r-full` | `6 / 10 / 10 / 12 / 14 / 16 / 999` |
| 阴影 | `--shadow-1/2/3` `--shadow-burgundy` | 1px 微投影 / 弹层 / 全屏面板；酒红按钮投影 `0 8px 20px rgba(80,26,40,.18)` |
| 动效 | `--ease` `--dur-1/2/3` | `cubic-bezier(.2,.7,.2,1)`；`120 / 200 / 320ms`；`prefers-reduced-motion` 下全部置 0 |
| 层级 | `--z-sidebar 30` `--z-topbar 20` `--z-dock 40` `--z-modal 60` `--z-viewer 70` `--z-toast 90` | 上传悬浮条在弹层之下、Toast 在最上 |
| 布局 | `--sidebar-w 252px` `--topbar-h 64px` `--tabbar-h 58px` `--content-max 1520px` | 桌面左栏 252px（任务书 240–260） |

### 2.4 断点

| 名称 | 值 | 用途 |
| --- | --- | --- |
| `sm` | 640px | 移动端细节（标签换行） |
| `md` | 768px | 移动端字号覆盖（`< 768px`）、弹层改底部抽屉 |
| `lg` | **1024px** | **桌面 / 移动主断点**：≥1024 显示侧边栏 + 顶部栏；<1024 显示移动顶部栏 + 底部导航 |
| `xl` | 1280px | 相册栅格 4 列 |
| `2xl` | 1440px | 常用桌面验收宽度（截图基准） |
| `3xl` | 1920px | 相册栅格 6 列、内容区上限 1520px 居中 |

---

## 3. 基础组件

| 组件 | 类名 / 文件 | 变体与状态 |
| --- | --- | --- |
| 按钮 | `.btn` + `--primary` / `--secondary` / `--ghost` / `--danger` / `--danger-solid` / `--sm` / `--lg` / `--block` / `--pill` | 主按钮（酒红填充）、次按钮（白底描边）、幽灵按钮（纯文字）、危险（描边/实心）；`:disabled` 降低对比且 `cursor: not-allowed`；`svg.btn--pill` 仅用于胶囊型场景，主要按钮**不使用**全胶囊圆角 |
| 图标按钮 | `.icon-btn` | 36px 方形，hover 淡酒红底；触屏下最小 40px |
| 链接按钮 | `.link-btn` | 酒红文字 + 图标，用于「查看全部」「新建相册」等轻量动作 |
| 输入框 | `.field` / `.input` / `.select` / `.textarea` | 标签在上、错误文案在下（`role="alert"`）；聚焦态酒红描边 + 2px 外圈；错误态红色描边 |
| 分段切换 | `.seg` + `.seg__btn` | 用于「共享相册 / 全部照片 / 回收站」「登录 / 注册」「中文 / English」 |
| 徽标 | `.badge` + `--owner` / `--success` / `--warning` / `--danger` | 角色（家庭创建者）、状态（已开启/到期）；**必须带文字**，不单用颜色 |
| 头像 | `.avatar` + `--sm/md/lg/xl/on-dark` | 以姓名首字（中文取首字、英文取两词首字母）生成，不生成随机图片 |
| 空状态 | `.empty` + `.empty__icon/__title/__desc/__action` | 图标 + 标题 + 说明 + 下一步按钮 |
| 骨架屏 | `.skeleton` | 列表/网格首次加载占位；1.4s 低对比高光扫过 |
| 加载指示 | `.spinner` / `.spinner--on-dark` | 仅用于按钮内与局部加载 |
| 弹层 | `.modal-backdrop` / `.modal` / `.modal--wide` / `.modal.confirm` | 桌面居中弹窗；<768px 自动改为底部抽屉 |
| 轻提示 | `.toast-host` / `.toast` + `--success` / `--error` | 底部居中，最多同时 4 条，3.4s（错误 4.2s）自动消失，`role="status"` + `aria-live="polite"` |

---

## 4. 业务组件

| 组件 | 说明 | 关键约束 |
| --- | --- | --- |
| `BrandMark.vue` | 图标（房屋 + K 镂空），4 个变体 | 使用 `useId()` 生成唯一蒙版 id |
| `Icon.vue` + `icons.js` | 35 个自绘线性图标 | 24 viewBox、1.6 描边、`currentColor`；无 Emoji |
| `MediaImage.vue` | 短时签名图片 + 过期重取签名 | 403 时调用 `/api/upload/sign` 仅重取一次；失败显示占位，**不暴露路径** |
| `AlbumCard.vue` | 相册卡片（封面、名称、照片数、更新时间） | 无封面时用首张照片兜底，仍无则显示占位图标 |
| `PhotoViewer.vue` | 全屏预览：深色半透明底、返回/标题/序号/更多、左右切换、滚轮缩放、拖动、方向键、ESC、右侧详情（按需展开） | 详情只展示上传成员、上传时间、拍摄时间、文件大小、图片尺寸、所属相册、原始文件名；不展示物理路径 |
| `UploadPanel.vue` | 右侧上传面板（桌面）/ 全屏面板（移动）：目标相册、内联新建相册、拖拽或选择、队列状态、失败重试、完成 | 队列状态机 `queued → uploading → linking → done`，失败区分 `failed` 与 `linkFailed` |
| `UploadDock.vue` | 上传进行中且面板已关闭时的悬浮进度条 | 显示 `done/total`，点击回到面板 |
| `TrashPanel.vue` | 回收站：已删除相册 / 被移出照片两个分区 + 刷新 + 恢复 | 相册被删除时其下照片禁止单独恢复并给出说明 |
| `AlbumFormModal.vue` | 新建 / 编辑相册 | 名称 ≤ 60 字、描述 ≤ 300 字；提交中禁用按钮 |
| `ConfirmDialog.vue` | 危险操作二次确认 | 主按钮 `--danger-solid`，文案说明后果 |
| `FamilySwitchModal.vue` | 加入/切换家庭（输入家庭邀请码） | 需要二次确认（owner 离职需指定继任者时由服务端返回 `confirmationRequired`） |
| `InviteModal.vue` | 邀请家人：展示邀请码 + 复制邀请说明 | 只展示邀请码，不生成假链接 |
| `SearchOverlay.vue` | 顶部搜索：相册 / 照片 / 成员快速定位 | 只在已加载数据内检索，不发未授权请求 |

---

## 5. 交互规范

- **焦点可见**：所有可交互元素有 `:focus-visible` 酒红 2px 外圈，键盘可完成登录、导航、查看、上传与恢复。
- **触达尺寸**：`@media (hover: none)` 下按钮/勾选/关闭按钮最小 44px。
- **hover 仅指针设备**：悬停才出现的批量勾选与「设为封面」按钮在触屏下通过长按多选与批量栏提供同等能力。
- **长按多选**：图片网格长按 480ms 进入多选，长按后抑制一次点击，避免误开预览。
- **方向键与滚动**：照片预览支持 ←/→ 切换、ESC 关闭；网格列表滚动懒加载（`IntersectionObserver`，`rootMargin` 320–360px）。
- **无不可用按钮**：不满足权限的动作直接不渲染（例如普通成员不显示「编辑相册」「删除相册」），而不是显示后置灰。
- **不虚假可用**：未实现的 AI 能力只以「规划中」标签呈现，不可点击进入。

---

## 6. 动效

- 只使用位移 + 透明度，时长 120–320ms，缓动 `--ease`。
- 弹层进入：背景淡入 + 面板右滑（抽屉）或底部上滑（移动）；不缩放弹跳。
- 骨架屏使用低对比单次高光扫过（`skeleton-shimmer` 1.4s，`::after` 渐变高光），不使用高亮闪烁。
- `prefers-reduced-motion: reduce` 时所有时长令牌（`--dur-*`）置 0，过渡立即完成（骨架屏与加载指示属于进度反馈，按浏览器默认继续运行）。

---

## 7. 无障碍

- 语义化标签：`header` / `nav` / `main` / `section` / `footer`；侧边栏导航使用 `<nav aria-label>`。
- 弹层 `role="dialog" aria-modal="true"`，标题用 `aria-label` 或可见标题关联。
- 图标按钮必须有 `aria-label`；装饰性图标 `aria-hidden="true"`。
- 图片 `alt` 使用原始文件名或相册名，不做装饰性描述；占位图 `role="img" aria-label`。
- 状态提示通过 `role="status"`（Toast）、`role="alert"`（表单错误）播报。
- 进度条 `role="progressbar"` + `aria-valuenow`。

---

## 8. 设计系统反模式清单（评审时逐条对照）

1. 传统后台观感（灰底表格、左侧树、右上角一堆统计卡片）——不采用。
2. 卡片堆叠与无意义描边——一屏最多一层卡片。
3. 大面积渐变、玻璃拟态、霓虹炫光、彩色投影——禁止。
4. 全胶囊按钮——仅标签类允许 `--r-full`，按钮统一 10px 圆角。
5. Emoji 代替图标——禁止（静态测试拦截）。
6. 仅用颜色表达状态——禁止。
7. 不可用按钮留在界面上——不渲染。
8. 未实现功能（AI / 家庭故事 / 智能回忆）显示为可用——禁止，统一「规划中」。
9. 加载中直接显示空状态——必须骨架屏或占位。
10. 把服务器路径、内部 id 直接展示给用户——禁止。

---

## 9. 规划中（本阶段不实现）

- Kinvelin AI / 家庭故事 / 智能回忆：仅侧边栏占位与文档描述，界面标注「规划中」，无路由、无请求。
- 品牌 Web 字体、深色主题、应用图标全套资产（1024px / 启动图 / 商店截图）。
- 设计令牌的构建期导出（当前为纯 CSS 变量，未生成 JSON/Mobile 主题包）。
