# M09-A 功能阻断整改报告

基线：PR #15 `muse/v01-integrated-experience` @ 00989ffd60d715a02380f99545702e07425fa5b0
分支：`muse/m09a-blocker-fixes`（目标 `muse/v01-integrated-experience`，Draft PR）
冻结新增功能；未改 main、未合并、未部署；不改导航架构。

## A1 照片移除 409
根因：服务端 `checkBaseVersion` 校验的是相册 `version`，正式状态层
`removePhotos` 误传照片条目 `item.version`，相册版本一变即 409。
修复（`client/src/yingqin/album/albumStore.js`）：
- 起始版本取当前详情相册 version，详情不匹配/缺失时先拉最新相册；
- 每次成功移除后用响应体 `album.version` 更新（服务端每次移除 bump 相册版本），
  批量删除版本递进，不拿过期版本连打；
- 并发冲突 409 带 `currentVersion` 时刷新版本对该项重试一次，仍冲突记失败；
- 乐观锁校验、家庭隔离（expectedFamilyId）、权限校验全部保留，未去掉版本校验。

## A2 照片预览交互（`client/src/yingqin/album/PhotoViewer.vue`）
- 桌面下一张越界：图片 flex 子项缺 `min-width:0`，横图/超宽图按固有宽度撑开舞台
  把下一张按钮挤出视口。已加 `min-width:0;max-width:100%;max-height:100%`，
  舞台 `position:relative;overflow:hidden`，`object-fit:contain` 横/竖/超宽完整显示。
- 手机按钮重叠：绝对定位未锚定左右，两按钮落在同一静态位置。已加
  `--prev{left:8px}` / `--next{right:8px}`，垂直居中，44px 触控保留。

## A3 采访可靠性三项失败
- 文案变更：实现文案为「离开页面可能丢失」，e2e 断言旧文案「离开页面后可能丢失」。
  已同步 e2e 断言到实际文案，行为断言（标题、丢失风险、取消留在采访页、警示保留）不变。
- 上传中路由守卫：`onBeforeRouteLeave` 上传/转写/录音中返回 false 阻止离开，未关闭守卫；
  退出决策 `resolveAudioExit` 行为层新增覆盖：上传中阻止且不弹仅保留文字确认、
  已上传待保存先重试保存引用失败阻止、处理中切家庭/账号状态清空后复检以新作用域为准。
- 未降低断言、未跳过关键用例。

## 测试（本机实跑）
- 新增 `client/tests/r61-m09a-blockers.test.mjs` 9 项全过：
  A1 单张/多张版本递进/并发冲突重试/部分失败/回收站恢复；
  A2 预览源码契约；A3 上传守卫/切换隔离/已上传待保存。
- client 全量 193/193（184+9），根 `npm test` 37/37。
- 正式构建成功，`verify:build` ok（precache 101）。
- 采访 e2e（R51.2/R51.3）：本机无 Playwright Chromium 可执行文件，
  11 项均在 launch 阶段失败，属环境未验证，未标通过；
  待 WorkBuddy Windows 本地按验收清单复跑，重点三项失败用例。

## 未验证 / 失败项
- 浏览器内预览按钮实际点击、横/竖/超宽图目视（无 Chromium，未伪造截图）。
- R51.3 e2e 三项失败的浏览器级复验（同上）。
- CI 以本 PR 实际运行为准。

## 回退方案
本分支独立 Draft PR，目标统一体验分支；回退即关闭 PR / 不合并，
基线 PR #15 不受影响。改动仅 3 个源码/测试文件 + 新增测试 + 本报告，
无数据迁移、无接口变更，服务端零改动。

## M09-B 方案（只准备，不实施）
第一批六页（电脑首页/手机首页/家庭相册/相册详情/照片预览/批量上传）：
1. 以原始 HTML `ying-qin-kinvelin-uishe-ji.html` 为源，逐页抽 DOM 结构/CSS 变量/SVG，
   与运行版同素材、同数据量、同视口（1440×1024、390×844）、同语言对比截图；
2. 电脑首页恢复独立右栏、家庭封面比例、最近上传/共享相册层级；
3. 相册详情恢复封面区/人物信息/操作布局；无手动封面时用真实照片回退；
4. 批量上传改为按需展开，不无条件占相册页大面积；
5. 每页独立提交、逐批验收，第一批通过前不批量改其他页面；
6. AI 采访独立小样（M09-C）与手机底栏建议小样另行提交，等负责人批准，不自行改导航。
