# 国际化说明（R50 原型）

> 代码位置：`client/prototype/i18n/`（`zh-CN.js` / `en-US.js` / `index.js`）、`client/prototype/lib/format.js`（本地化格式化）、`client/prototype/router.js`（文档标题）。
> 约束校验：`tests/r50-prototype-static.test.mjs`（键一致性、使用键存在性）。

---

## 1. 支持语言与切换

| 语言 | 代码 | 状态 |
| --- | --- | --- |
| 简体中文 | `zh-CN` | 默认语言、完整覆盖 |
| 英语（美国） | `en-US` | 完整覆盖，与中文键 1:1 对齐 |

- 文案资源当前各 **478 个键**，中文与英文键集合完全一致（无缺配）。
- 页面/组件中引用的键共 **386 个**（其余为预留：错误分支、确认弹窗文案等）。
- 切换入口：登录页右上角（`简体中文 / English`）与设置页「语言与地区」。切换后立即生效（无需刷新），并同步更新 `<html lang>` 与 `document.title`。
- 语言偏好写入 `localStorage['kinvelin_lang']`（**唯一**允许写入的本地键）；不触碰 `familyvault_*` 既有键。

---

## 2. 首次访问的语言识别

`client/prototype/i18n/index.js` 的 `detectLocale()` 顺序：

1. `localStorage['kinvelin_lang']`（已保存的偏好，仅接受 `zh-CN` / `en-US`）；
2. `navigator.languages` / `navigator.language`：匹配 `zh*` → `zh-CN`，匹配 `en*` → `en-US`；
3. 其他情况回退 `zh-CN`。

---

## 3. 键命名规范

| 前缀 | 范围 | 示例 |
| --- | --- | --- |
| `common.*` | 通用动作与状态 | `common.cancel`、`common.pullRelease` |
| `nav.*` | 导航与标题 | `nav.albums`、`nav.futureAi` |
| `auth.*` | 登录 / 注册 | `auth.inviteCodeHint`、`auth.errInviteCode` |
| `home.*` | 首页 | `home.greetingWithName`、`home.heroKicker` |
| `albums.*` / `album.*` | 相册列表 / 相册详情 | `albums.createTitle`、`album.sortCapturedDesc` |
| `viewer.*` | 照片预览 | `viewer.uploadedAt`、`viewer.dimensions` |
| `upload.*` | 上传面板与状态 | `upload.statusLinking`、`upload.retryLink` |
| `trash.*` | 回收站 | `trash.restoreAlbum`、`trash.albumBlockedHint` |
| `members.*` / `graph.*` / `capsule.*` / `archive.*` | 家庭成员 / 图谱 / 时光胶囊 / 家庭档案 | — |
| `settings.*` | 设置与退出 | `settings.unchangedNote` |
| `errors.*` / `session.*` | 错误与会话 | `errors.invalid-credentials`、`session.expired` |

规则：
1. 键只描述语义，不描述文案本身（禁止 `common.text1`）。
2. 带变量使用 `{name}` 占位符：`home.greetingWithName: '晚上好，{name}'` → `Good evening, {name}`。
3. 新增文案必须同时补 `zh-CN` 与 `en-US`，否则静态测试失败（`R50 i18n：zh-CN 与 en-US 键集合完全一致`）。
4. 服务端错误文案不直接展示：`errorText(reason, message)` 优先按 `reason` 映射本地化文案；服务端中文消息仅在中文界面透传，英文界面回退到通用英文文案（避免中文混入英文界面）。`localizeServerMessage()` 对已知中文错误（账号密码错误、限流、无家庭、归档/隔离）做键映射。

---

## 4. 英文导航与术语对照

| 中文 | 英文（界面实际使用） |
| --- | --- |
| 首页 | Home |
| 家庭相册 | Photos |
| 家庭成员 | Family |
| 家族图谱 | Family Tree |
| 时光胶囊 | Time Capsule |
| 家庭档案 | Archives |
| 回收站 | Trash |
| 设置 | Settings |
| 个人账户 | Account |
| 记忆（移动端） | Memories |
| 我的（移动端） | Me |
| 家庭成员（角色） | Family owner / Family member |
| 共享相册 | Shared albums |
| 全部照片 | All photos |
| 已删除相册 / 被移出照片 | Deleted albums / Removed photos |

> 英文导航严格使用任务书指定的六个英文标签（Home / Photos / Family / Family Tree / Time Capsule / Archives），不采用直译长名。

---

## 5. 本地化格式化（`lib/format.js`）

全部基于浏览器原生 `Intl`，不引入第三方日期库：

| 函数 | 能力 | 行为 |
| --- | --- | --- |
| `intlLocale()` | 语言标签 | `zh-CN` / `en-US` |
| `formatDate(value)` | 绝对日期 | `2026年12月29日` / `Dec 29, 2026` |
| `formatMonth(value)` | 月份分组标题 | `2026年12月` / `December 2026` |
| `formatDateTime(value)` | 日期时间 | 用于上传/拍摄时间 |
| `formatRelative(value)` | 相对时间 | `3 分钟前` / `3 minutes ago`（`Intl.RelativeTimeFormat`） |
| `formatBytes(bytes)` | 文件大小 | `1.2 MB`（`Intl.NumberFormat`，1 位小数，单位自适应 B/KB/MB/GB） |
| `initials(name)` | 头像首字 | 中文取首字；英文取两个词首字母；**不使用 Emoji 或随机头像** |
| `daysUntil(date)` | 倒计时天数 | 用于时光胶囊「还有 N 天」 |
| `monthKey(value)` | 分组键 | `YYYY-MM` 或 `unknown` |

其他本地化点：
- 图片尺寸展示 `1000 × 750`（乘号固定，数字不经分组）。
- 数字型计数（成员数、照片数）走 `t('...', { count })` 插值，中文「3 张照片」/ 英文「3 photos」（英文单复数由文案模板自然处理，原型阶段对复数不做 ICU 选择）。
- 文件名保持原样（含中文），仅做省略与 `title` 悬浮展示。

---

## 6. 排版与溢出处理

- 导航、标题、按钮：`overflow: hidden; text-overflow: ellipsis; white-space: nowrap`；关键标题允许换行（如首页问候语、相册名）。
- 分段切换（共享相册 / 全部照片 / 回收站）在窄屏可横向滚动，不压缩文字。
- 英文文案整体比中文长 30%–60%：按钮使用 `min-width` 而非固定宽度；卡片标题两行截断；英文首页与英文相册页在 430px 宽度下验证无横向滚动。
- 语法：英文全部使用 Sentence case（`Create album`、`Remove cover`），不使用全大写（除极小的 `eyebrow` 标签）。

---

## 7. 服务端消息与错误映射

- `errors.*` 覆盖：凭证错误、限流（10 分钟 5 次）、无家庭归属、归档/隔离拦截、相册不存在、相册已删除、版本冲突、无权限、网络错误、文件过大、非图片、空文件。
- `session.*`：会话失效、会话恢复中、无法连接服务。
- 联系到业务语义的提示均带「下一步」：例如 `album.versionConflict` 提示后自动重新拉取相册与照片；`album.deletedToast` 后跳转回收站或列表。

---

## 8. 验证方式与结果

| 验证项 | 方法 | 结果 |
| --- | --- | --- |
| 键集合一致 | `node --test tests/r50-prototype-static.test.mjs` | 478 / 478 对齐 |
| 页面引用键均存在 | 同上（扫描 `.vue`/`.js` 中 `t('...')`、`$t('...')`、`titleKey`） | 无缺配 |
| 切换英文：`<html lang>` 变为 `en-US` | `scripts/r50-e2e.mjs` | 通过 |
| 英文导航六项齐全 | 同上，断言侧边栏含 Home / Photos / Family / Family Tree / Time Capsule / Archives | 通过 |
| 英文首页与相册页无横向溢出 | 同上（1440px 桌面、430px 手机） | 通过 |
| 切回中文 | 同上，断言 `lang` 回到 `zh-CN` | 通过 |
| 语言偏好持久化 | 设置页切换后刷新保持（写入 `kinvelin_lang`）；退出登录后仅保留该键 | 通过 |

对应截图：`extra-en-home.png`、`extra-en-albums.png`、`extra-language-switch-settings.png`、`extra-en-mobile-home.png`。

---

## 9. 已知限制

- 未引入 ICU 复数规则：英文「1 photos」这类边界在计数为 1 时仍使用模板文本（当前文案模板已用 `{count}` 形式，视觉上可接受，正式版建议改为 `Intl.PluralRules`）。
- 日期格式使用 `Intl` 默认顺序，未提供用户级格式偏好（如 ISO / 24 小时制）。
- 未支持除中英外的第三语言；新增语言只需追加 `i18n/<locale>.js` 并在 `index.js` 注册，静态测试会要求与中文键一致。
- 服务端返回的中文业务消息在英文界面统一回退为通用英文提示，不逐条翻译服务端消息。
