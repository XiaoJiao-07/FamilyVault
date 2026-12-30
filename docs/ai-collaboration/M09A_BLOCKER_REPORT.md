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

## M09-A.1 专项复核补修

### 1. 相册版本安全（albumStore.removePhotos）
- 删除前必须持有服务端真实相册版本（正整数校验 `validAlbumVersion`）；详情版本缺失/空值/非法时先 `getAlbum` 重新获取，仍无效则整批记 `album-version-unavailable` 失败、**不发送任何删除请求**。
- 删除成功只用响应 `album.version`（同样过正整数校验）；响应缺版本时重新获取真实版本后才继续下一项，删除旧的 `albumVersion += 1` 自行推算。
- 409 必须确认 `status=409 && reason=version-conflict` 才进入冲突处理：重新获取相册真实状态、分页验证目标照片仍属于当前相册后最多重试一次；照片已不在相册或非版本冲突不重试；连续冲突记失败不循环。
- `expectedFamilyId`、权限校验（服务端）、身份代际（fresh/gen）保护保留；删除中切换家庭立即停手标 stale。
- 新增测试（r61，共 15 项）：版本缺失/非法 7 种取值不发请求、响应缺版本重取、连续 409 只重试一次、照片已不在相册不重试、非版本冲突/异常响应、删除中切家庭。旧并发冲突用例同步为「409 后重取真实状态」口径。

### 2. 采访浏览器级隔离验证（e2e runSwitchDuringUpload）
- 场景一（独立验证守卫）：上传被 gate 挂起时点击返回，断言出现「录音正在上传处理中，请等它完成后再离开」、URL 仍为 `/interview`、A 的待上传任务仍在草稿中。
- 场景二（真实会话失效流程）：第二标签页退出 A、登录 B（共享存储触发 storage-event/sessionSync 跨标签页账号切换），B 进入采访页断言无 A 草稿/消息/采访对象；再放行旧上传，分别覆盖旧任务成功返回与失败返回（两个既有用例），断言 B 页面与 B 本地作用域（草稿/消息/记录/storage）无 A 残留、两页无未捕获错误。
- 未关闭安全守卫、未删除关键断言、未跳过用例；单元测试不替代浏览器测试。
- **未验证**：本机无 Playwright Chromium，`node --test e2e/interview-audio-durability-r513.test.mjs` 11 项均在 browser launch 阶段失败，属环境未验证、未标通过，待 WorkBuddy Windows 环境复跑。

### 3. 预览
- 保留 M09-A 的 PhotoViewer 修复，本轮未扩大修改范围，待 WorkBuddy 实测横/竖/超宽图与触屏。

### 测试结果（本机实跑）
- r61：15/15；client 全量：199/199；根 `npm test`：37/37；正式构建成功。
- 采访 e2e：浏览器环境不可用，未验证（见上）。
