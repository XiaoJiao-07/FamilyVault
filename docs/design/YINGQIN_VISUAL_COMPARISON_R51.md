# Yingqin 视觉对比 R51

> **方向变更（R51.1，2026-12-30）**：产品负责人已明确采用**源码级移植（A 方案）**，直接提取 Muse 原稿的 HTML/CSS/SVG 转为 Vue 组件。本文档记录的“以令牌/布局口径改造现有组件”对照方式及当时未产出截图的说明**已不再代表当前实现**；电脑端首页的源码移植、实测截图与差异见 `docs/design/YINGQIN_MUSE_HOME_PORT_R51_1.md`。本文档保留为历史记录。

## 方法
- 原稿：Muse HTML（B方案电脑首页已通过为基准：白轻侧边栏、酒红Logo/选中、暖白内容、大留白、照片第一视觉）。
- 移植：client/prototype（Vue3，真实API），令牌见 YINGQIN_DESIGN_TOKENS.md。
- 构建验证：vite build 成功；隔离预览 node scripts/r50-prototype.mjs 可启动（前端5273/后端3100，演示账号登录页可达）。

## 截图状态（如实）
本机 Playwright Chromium 未安装成功（下载失败），系统 Chromium 启动被策略拒绝，
因此本阶段未能产出移植后10张对比截图，未宣称100%还原。待有浏览器环境时按
desktop 1440x1024 / mobile 390x844 登录演示账号补拍：首页、相册、详情、预览、上传。

## 已核对偏差（代码级）
| 项 | 原稿 | 移植 | 状态 |
|---|---|---|---|
| 侧边栏 | 白色266px | --c-sidebar #fff / 266px | 一致 |
| 选中态 | 酒红字+浅酒红底 | burgundy-100底+burgundy-800字 | 一致 |
| 导航字/图标 | 16.5px/23px | --fs-nav 16.5 / Icon 23 | 一致 |
| 次要文字 | #4E4E52 | --c-ink-2 #4E4E52 | 一致 |
| 封面裁剪 | 人物不切头 | object-position center 18% | 已改 |
| Logo | B并肩 | BrandMark默认B，A/C可替换 | 一致 |
| 深色主题 | 真实切换 | data-theme=dark令牌+顶栏开关 | 已做 |
| 手机底栏 | 首页/相册/AI/记忆/我的 | 五项，AI为规划位 | 已改 |
| 演示照片 | 中国家庭演示图 | 真实家庭授权媒体，空状态 | 不复制演示图 |
