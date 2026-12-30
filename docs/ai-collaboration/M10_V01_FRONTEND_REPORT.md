# M10 映亲 V0.1 完整产品前端交付报告

- 阶段：M10（第一优先级页面）
- 基线：PR #17 `dc4fa3f2fd168ae700067b752647146b890a30d6`
- 分支：`muse/m10-v01-frontend`（Draft PR 目标 `muse/m09b-visual-integration`）
- 未合并 main、未部署。

## 页面完成清单（第一优先级）

| 页面 | 状态 | 说明 |
| --- | --- | --- |
| 登录及注册 | 本轮新增新版 | `yingqin/pages/LoginPage.vue`，方案 B 原稿双栏/移动单栏；复用正式 `authAPI.login/register` 与隔离阻断处理；仅集成开关开启时替代旧页，关闭时旧版不变；未展示 Apple/Google 等未实现登录 |
| 首页 | 已有（M09-B） | 电脑右侧记忆栏、手机原稿顺序，真实数据 |
| 公共导航 | 本轮调整手机底栏 | 原稿五项：首页 / 相册 / 中央悬浮 AI（采访）/ 记忆 / 我的；桌面侧边栏不变 |
| 家庭相册 / 相册详情 | 已有（M06/M09） | 真实 API、时间分组、搜索、多选、封面回退 |
| 照片上传与预览 | 已有（M06/M09-A） | 批量上传、哈希判重、沉浸预览、签名刷新 |
| AI 采访 | 既有正式页保留 | 中央悬浮入口直达 `/interview`，核心录音/持久化逻辑未改 |
| 家庭故事 | 既有正式页保留 | 经记忆中心与桌面导航可达，真实数据 |
| 个人中心 | 本轮新增 | `yingqin/pages/MePage.vue`（`/yingqin/me`）：真实账号/家庭/角色、成员/相册/采访/档案/搜索/回收站入口、主题切换、安全退出（复用 logout 逻辑与稳定测试定位） |
| 记忆中心 | 本轮新增（底栏「记忆」） | `yingqin/pages/MemoryPage.vue`（`/yingqin/memory`）：胶囊/图谱/地图/故事/档案/年轮/传家宝/回收站真实入口；智能回忆仅标规划中 |

品牌统一：开关开启时页面标题为 Yingqin 映亲；新页面无旧品牌混用。工程代号与存储键不变。

## 修改文件

- 新增：`client/src/yingqin/pages/LoginPage.vue`、`MemoryPage.vue`、`MePage.vue`、`client/tests/r66-m10-v01-frontend.test.mjs`、本报告
- 修改：`client/src/yingqin/shell/nav.js`（手机底栏原稿）、`AppShell.vue`（中央悬浮按钮）、`client/src/router/index.js`（登录页开关切换、记忆/我的路由、标题品牌）、i18n 中英（auth 错误与 memory 文案）、`client/tests/r59-m07-app-shell.test.mjs`（底栏预期同步负责人确认的新架构）

## 测试与构建（本机实跑）

- client 全量：217/217（新增 r66 4 项）
- 根目录 `npm test`：37/37
- 正式构建：成功（precache 112）
- 开关开启验收构建（`VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1`）：成功

## 未验证 / 遗留

- 真实运行截图：本机无 Playwright Chromium，未伪造；待 WorkBuddy Windows 隔离环境按既有验收脚本补 1440×1024 / 390×844 截图（虚构测试数据）。
- 第二优先级页面（成员/图谱/地图/胶囊/档案/回收站/设置）仍为既有正式页经新框架可达，未逐页视觉移植，不阻塞 V0.1 体验。
- 家庭故事、AI 采访页面本体视觉未按原稿重做（采访核心逻辑按纪律不改），列入后续批次。
- CI 以 Draft PR 实际运行为准，未预先宣称通过。

## 本地体验

Windows：Node 24，仓库根 `npm ci` 后 `node scripts/v01-experience.mjs`，打开 http://127.0.0.1:5274/ ，首次自己注册体验账号并创建家庭（无预置密码）。

## 分工调整（2026-12-30）

Muse 全权 UI/UX，交付重心为设计资产包（`docs/design/m10-design-pack/`：令牌/图标/Logo/缺失页设计/视觉清单）+ 已完成 Vue 页面；工程接入与本地截图验收交 WorkBuddy，不重复开发。
