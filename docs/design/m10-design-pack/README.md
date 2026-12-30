# M10 设计资产包（供 WorkBuddy 直接使用）

分工：Muse 全权 UI/UX 设计与视觉规范；WorkBuddy 负责工程落地、后端与本地测试。
本包沿用已确认方案 B 与原始 HTML 设计稿，不重新设计。已完成 Vue 页面保留，不重复开发。

## 资产清单

| 资产 | 位置 | 说明 |
| --- | --- | --- |
| 设计令牌 | `design-tokens.css`（本目录副本）/ 源码 `client/src/yingqin/tokens.css` | 酒红 #501A28/#682337/#823249、暖白 #F8F8F7、香槟金 #C5A675、浅/深主题、字号间距圆角；隔离在 `.yq-scope` |
| 图标 | `icons.json`（37 个）/ 源码 `client/src/yingqin/components/icons.js` + `Icon.vue` | 线性图标，24 画布；禁止 Emoji 作功能图标 |
| Logo | `yingqin-icon.svg` / `client/src/yingqin/components/BrandMark.vue` | Logo B「并肩」三代人剪影，酒红；A/C 备选可替换 |
| 品牌配置 | `client/src/yingqin/brand.js` | Yingqin 映亲、宣传语、品牌色、AI 名称 |
| 基础样式 | `client/src/yingqin/base.css` | 与令牌配套 |
| 双语文案 | `client/src/yingqin/i18n/zh-CN.js` / `en-US.js` | 键一致性由测试校验 |
| 组件 | `client/src/yingqin/components/` | BrandMark/Icon/MediaImage/LoadingState/EmptyState/ErrorState/ConfirmDialog |
| 原始 HTML | 负责人持有 `ying-qin-kinvelin-uishe-ji.html`（约 21MB，不入仓库） | 唯一视觉基准；画板参数已沉淀至令牌与各页报告 |
| 既有设计文档 | `docs/design/YINGQIN_DESIGN_TOKENS.md`、`YINGQIN_COMPONENT_MAPPING.md`、`MUSE_UI_SOURCE_AUDIT_R51.md` | 令牌表、页面组件映射、原稿审计 |

## 页面状态（原稿 → Vue）

已移植（真实数据）：电脑/手机首页、家庭相册、相册详情、批量上传、照片预览、回收站、登录注册（M10）、记忆中心（M10）、个人中心（M10）、公共导航（桌面侧边栏 + 手机底栏原稿五项，中央悬浮 AI）。
既有正式页经新框架可达、待视觉移植：AI 采访、家庭故事、家庭成员、家族图谱、记忆地图、时光胶囊、家庭档案、家族年轮、传家宝、设置。
缺失页面设计见 `MISSING_PAGES_DESIGN.md`；视觉还原检查见 `VISUAL_CHECKLIST.md`。

## 禁区（原稿规格）

后台感、廉价 AI 感、堆卡片、满屏统计数字、五颜六色按钮、过度渐变/玻璃拟态、Emoji 图标、老旧族谱风、演示照片冒充真实素材、未实现 AI 功能冒充已上线（AI 分类/智能回忆/第三方登录只标规划中）。

## 交接

WorkBuddy 按本包与缺失页设计做工程接入；视觉问题回 Muse 调整，不自行改设计。截图仅用虚构测试数据，压缩后按阶段归档。
