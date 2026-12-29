# Kinvelin 品牌规范（R50 暂定品牌）

> 状态：**暂定品牌**。本文件与 `client/prototype/brand.js` 同步维护，最终品牌名称、字标与视觉资产以产品负责人评审结论为准。
> 适用范围：R50 原型入口（`client/prototype/`）与后续设计交付物。**不修改**仓库名、包名、数据库名、API 路径、Cookie 名等 FamilyVault 工程标识（见第 8 节）。

---

## 1. 品牌定位

| 项目 | 内容 |
| --- | --- |
| 英文品牌名 | **Kinvelin** |
| 中文暂定名 | 映亲（辅助信息，不单独作为主标识出现） |
| 英文宣传语 | **Every generation. One story.** |
| 中文宣传语 | 每一代人，共同书写一个故事。 |
| 产品定位 | AI 家庭记忆与传承平台（`AI Family Memory Platform`） |
| 产品阶段 | `R50 Prototype · 暂定品牌` |

**品牌含义（内部共识，用于文案语气判断）**：Kin（亲近、亲属）+ velin（轻、温润的编织）——把一家人的照片、人物关系、口述与时间胶囊，编进同一条连续的时间线里。

### 1.1 品牌个性

| 关键词 | 落地到界面与文案的具体做法 |
| --- | --- |
| International | 中英双语文案同权；英文界面不做「中文排版硬翻」；数字、日期、文件大小本地化 |
| Minimal | 一屏只保留一个主任务；装饰元素为零；分隔用 1px 细线而非色块 |
| Premium | 酒红与香槟金、克制的中性底色；大图优先；不使用高饱和色块堆叠 |
| Warm | 问候语、口述、时光胶囊等文案允许有人称与温度；不用营销腔 |
| Timeless | 不使用流行渐变、玻璃拟态、霓虹光效；排版与留白优先 |
| Intelligent | AI 能力以「Kinvelin AI」统一命名并明确标注「规划中」；不做虚假 AI 演示 |
| Private | 隐私是可见承诺：仅家庭成员可见、图片短时签名、退出即清缓存 |

---

## 2. 名称与字标规则

- 正确写法：**Kinvelin**（首字母 `K` 大写，其余字母小写，中间不加空格、不加连字符）。
- **禁止**：`KinVelin`、`KINVELIN`（全大写仅可用于全大写的极小号标签场景，本阶段一律不使用）、`kinvelin`（句首/标题外）、`Kinvelin AI` 写作 `KinVelin AI` 或 `KV AI`。
- 中文名「映亲」仅在品牌说明与登录页辅助位置出现，不与英文并列作为第二品牌。
- 宣传语整句使用，不截断成半句；英文句末带英文句号，中文句末带中文句号。
- AI 相关能力统一命名为 **Kinvelin AI**，与主品牌共用同一字标规则。

---

## 3. Logo（图标 + 字标）

### 3.1 构成

- **图标（app icon）**：酒红圆角方形底 + 奶油色「房屋轮廓 − 抽象 K」镂空图形。房屋轮廓代表「家」，中间的 K 由两段笔画构成（竖画 + 折画），既是品牌首字母，也像一条折叠的时间线。
- **字标（wordmark）**：`Kinvelin`，与图标水平排列，间距为图标宽度的 0.4 倍。
- 组合方式：`icon + wordmark`（对应 `brand.js` 的 `brandLogo: 'icon+wordmark'`）。

### 3.2 构造参数（与实现同源）

- 画布：`64 × 64`，图形安全边距 ≥ 6。
- 房屋轮廓路径：`M32 10.5 54.5 28.5V53a4.5 4.5 0 0 1-4.5 4.5H14A4.5 4.5 0 0 1 9.5 53V28.5Z`
- K 字形路径：`M26.8 23.5v18M38.6 23.5 28.8 32.5l9.8 9`
- 实现方式：`<mask>` 蒙版镂空（房屋白色可见、K 黑色挖空），线性描边 `stroke-width: 3.4`，圆角端点与圆角连接。
- 静态文件：`client/prototype/assets/kinvelin-icon.svg`；组件：`client/prototype/components/BrandMark.vue`。

### 3.3 变体

| 变体 | 用法 | 底色 | 图形色 |
| --- | --- | --- | --- |
| `app` | 应用图标、登录页、移动端顶部栏、侧边栏折叠态 | `#501A28`（Burgundy 900） | `#FAF7F3` |
| `on-dark` | 酒红侧边栏、深色封面、照片浮层 | 透明 | `#FAF7F3` |
| `light` | 浅色底上的单色实心 | 透明 | `currentColor` |
| `mono` | 极小尺寸、单色印刷、水印 | 透明 | `currentColor`（线稿） |

`mono` 为纯线稿形式，其余变体使用蒙版镂空。**同一个页面中多个实例必须使用唯一蒙版 id**（实现采用 Vue `useId()`，避免重复 id 导致蒙版串用）。

### 3.4 最小尺寸与安全区

- 图标最小使用尺寸：**24px**（桌面侧边栏 30px、移动端顶部栏 26px、登录页 34px+）。
- 安全区：图标四周留白 ≥ 图标宽度的 25%。
- 图标下方允许配字标；不允许在图标内部叠加文字、数字或徽标。

### 3.5 禁用方式

| 禁止 | 说明 |
| --- | --- |
| 改色 | 不得使用品牌色以外的填充色；不得使用渐变、描边 + 渐变混搭 |
| 变形 | 不得非等比拉伸、旋转、倾斜 |
| 加特效 | 不得添加投影、外发光、玻璃模糊、霓虹描边 |
| 复杂底图 | 不得直接压在照片或花纹上（需要时使用纯色/半透明遮罩底） |
| 拆分 | 不得只使用 K 字形或只使用房屋轮廓作为品牌标识 |
| 重新绘制 | 不得用 Emoji、字体字符（如 🏠 / K）代替图标 |

---

## 4. 色彩

### 4.1 品牌色（酒红）

| 名称 | 色值 | Token | 主要用途 |
| --- | --- | --- | --- |
| Burgundy 950 | `#351119` | `--c-burgundy-950` | 深色压暗层、Toast 底色、照片浮层文字底 |
| Burgundy 900 | `#501A28` | `--c-burgundy-900` | 侧边栏、品牌面、应用图标底 |
| Burgundy 800 | `#682337` | `--c-burgundy-800` | 主要操作按钮、聚焦态 |
| Burgundy 700 | `#823249` | `--c-burgundy-700` | 悬停/强调、插画亮部 |
| Burgundy 100 | `#F3E8EC` | `--c-burgundy-100` | 浅色标签底、进度条底 |
| Burgundy 50 | `#FAF4F6` | `--c-burgundy-50` | 选中行底色、浅提示底 |

### 4.2 中性色

| 名称 | 色值 | Token | 用途 |
| --- | --- | --- | --- |
| 页面底色 | `#F8F8F7` | `--c-bg` | 内容区暖白底 |
| 下沉底 | `#F2F2F0` | `--c-bg-sunken` | 图片占位、骨架 |
| 卡片面 | `#FFFFFF` | `--c-surface` | 卡片、弹层、输入框 |
| 主文字 | `#1D1D1F` | `--c-ink` | 标题、正文 |
| 次文字 | `#656567` | `--c-ink-2` | 说明、元信息 |
| 弱文字 | `#737377` | `--c-ink-3` | 占位、禁用说明 |
| 分隔线 | `#E8E8E6` | `--c-line` | 1px 分隔 |
| 强分隔 | `#D8D8D5` | `--c-line-strong` | 拖拽区虚线、输入框边界 |

### 4.3 强调与语义色

| 名称 | 色值 | Token | 用途 |
| --- | --- | --- | --- |
| 香槟金 | `#C5A675` | `--c-gold` | 极少量点缀（登录页小标题、时间胶囊到期标记） |
| 成功 | `#287A55` | `--c-success` | 上传完成、已开启状态 |
| 警告 | `#996115` | `--c-warning` | 即将到期、部分失败 |
| 错误 | `#B93838` | `--c-danger` | 失败提示、危险操作 |

语义色必须**同时配备文案或图标**，不得仅用颜色表达状态（禁用「只有红点」这类设计）。

### 4.4 配色比例建议

暖白（`#F8F8F7`/`#FFFFFF`）**约 75%**、酒红（`#501A28`/`#682337`）**约 20%**、其他（金/语义色/深色浮层）**约 5%**。

---

## 5. 排版

- 字体栈（`--font-sans`）：`Inter → -apple-system → SF Pro Text → Segoe UI → PingFang SC → Hiragino Sans GB → Microsoft YaHei → Noto Sans SC → Helvetica Neue → Arial`。原型阶段**不引入 Web 字体文件**，避免离线与首屏阻塞。
- 层级：`--fs-brand 24` / `--fs-h1 32` / `--fs-h2 24` / `--fs-h3 18` / `--fs-body 15` / `--fs-aux 13`；移动端（<768px）覆盖为 `26 / 20 / 17 / 16 / 13`。
- 行高：标题 `1.25–1.4`，正文 `1.6`；英文长句使用同一行高，不单独压缩。
- 字重：仅使用 400 / 500 / 600 三档；不使用 700 以上，避免中文粗体糊边。
- 字距：仅大字号标题使用 `-0.015em`（`--tracking-tight`）。

### 5.1 文案语气

- 中文文案：短句、有人称、不堆形容词。示例：`晚上好，林嘉宁` / `把家人的照片，放进同一个故事里。` / `封存给未来的话，到期才能开启。`
- 英文文案：同义、同长度量级，避免直译腔。示例：`Welcome back` / `A private space for your family's photos, relationships, oral history and letters to the future.`
- 操作动词统一：创建/新建 → Create；上传 → Upload；移出相册 → Remove from album；恢复 → Restore；退出登录 → Sign out。
- 不使用感叹号堆叠；不使用「立即」「速来」类营销词。

---

## 6. 图标

- 全部为**自绘线性 SVG**（`client/prototype/components/icons.js`，35 个图标），统一 `viewBox 0 0 24 24`、`stroke-width 1.6`、圆角端点、`stroke: currentColor`。
- 图标通过 `<Icon name="..." :size="16" />` 使用，颜色继承文字色；**禁止使用 Emoji 代替图标**（静态测试 `tests/r50-prototype-static.test.mjs` 会拦截 `\p{Extended_Pictographic}`）。
- 同一行图标尺寸一致；图标 + 文本间距 6–8px。
- 需要状态强调时，用「图标 + 文案 +（可选）底色」组合，而不是换图标颜色了事。

---

## 7. 品牌可替换配置

品牌信息集中在两个位置，替换品牌时**只改这两处 + 令牌色值**：

1. `client/prototype/brand.js`

| 字段 | 当前值 | 说明 |
| --- | --- | --- |
| `brandName` | `Kinvelin` | 英文主字标 |
| `brandChineseName` | `映亲` | 中文暂定名 |
| `brandTagline` | `Every generation. One story.` | 英文宣传语 |
| `brandTaglineZh` | `每一代人，共同书写一个故事。` | 中文宣传语 |
| `brandIcon` | `./assets/kinvelin-icon.svg` | 图标资源 |
| `brandLogo` | `icon+wordmark` | Logo 组合方式 |
| `brandPrimaryColor` | `#351119` | 品牌主色 |
| `brandSecondaryColor` | `#501A28` | 界面主色（侧栏/图标底） |
| `brandActionColor` | `#682337` | 主要操作色 |
| `brandAccentColor` | `#C5A675` | 点缀色 |
| `productName` / `productNameZh` | `AI Family Memory Platform` / `AI 家庭记忆与传承平台` | 产品定位 |
| `productStage` | `R50 Prototype · 暂定品牌` | 阶段标识 |

2. `client/prototype/styles/tokens.css`（品牌色令牌）与 `client/prototype/assets/kinvelin-icon.svg`（图标静态资源）。

**约束**：组件模板中不得硬编码品牌字面量（必须走 `BRAND.*` 或 `t()`）；中文/英文案里的品牌名走 i18n 资源。该约束由静态测试强制执行。

---

## 8. 品牌与工程标识的边界（重要）

品牌暂定为 **Kinvelin**，但以下工程标识**必须保持原样**，不得全局搜索替换 `FamilyVault`：

- 仓库名 `FamilyVault`、根包名 `familyvault`、服务端包名 `familyvault-server`
- 数据库名与表名（`users` / `family_memberships` / `media_files` / `albums` / `album_items` 等）
- API 路径（`/api/albums`、`/api/upload/image`、`/api/data` 等）
- Docker 服务名与镜像名、环境变量名
- Cookie 名与本地存储键（`familyvault_auth_token` 等）
- 数据库迁移记录、Android/iOS 签名配置与 Bundle ID

上述边界由静态测试「工程隔离：FamilyVault 既有工程标识未被全局改名」把守。

---

## 9. 待产品负责人确认的品牌事项

1. 正式英文名是否确定为 **Kinvelin**（首字母大写的单一单词形式）。
2. 中文正式名是否使用「映亲」，以及是否需要独立中文 Logo 字标。
3. 宣传语是否保留双语句式（英文短句 + 中文长句）。
4. 图标是否需要提供 1024px 应用图标、启动图与商店截图资产（当前仅有矢量图标与 favicon）。
5. 是否需要在下阶段引入品牌专用 Web 字体（当前使用系统字体栈）。
