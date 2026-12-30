# M07 正式首页 + 统一框架报告

基线：`muse/m06-formal-album-integration` @ ea476ec；分支 `muse/m07-formal-app-shell`。
开关默认关闭：关=旧首页/旧底部导航/旧路由完全不变；开（隔离 dev/验收构建）=
新正式首页 + 统一 AppShell + 既有功能页，无需手动输入相册路由。
未改 main/workflow，未合并 PR，未部署，未删 prototype，未改 PR#8/#9 业务逻辑。

## 实现
- 正式首页 `client/src/yingqin/pages/HomePage.vue`（方案 B）：问候+情境快捷
  （依真实状态：无相册→建相册、无照片→传首图、往年今日、成员少→邀请）、
  家庭封面（真实相册封面/首图，无照片显空态）、往年今日（无匹配整段不显示）、
  最近上传、共享相册、家庭成员、重要日子（真实胶囊）、AI 回忆仅标规划中。
  数据：familyAPI / M06 albumStore / dataAPI，无假数据。
- 统一框架 `client/src/yingqin/shell/AppShell.vue` + `nav.js`：桌面白侧边栏
  （Logo B「并肩」、酒红点缀、家庭卡、全部既有功能导航、规划区、回收站/搜索）、
  顶栏（标题/搜索/浅深切换/账户）、主内容；手机顶栏+底栏保持已定五项
  （首页/采访/图谱/地图/胶囊，AI 入口保留可达不重组），44px 触控、
  safe-area、长文本换行/省略、横滑往年今日。登录/欢迎/隔离页不套框架。
- 既有功能可达：AI 采访/故事/图谱/记忆地图/胶囊/年轮/传家宝/档案/地点/
  成员管理（/about）/搜索全部复用既有路由与页面。
- V0.1：`scripts/v01-experience.mjs` 跨平台隔离启动（拒绝生产 data/、随机强密钥、
  隔离数据目录、开关开启前端）+ 文档更新 + `scripts/m07-browser-acceptance.mjs` 保留验收。

## 验证（原始结果摘要）
- client 全量：165/165（M06 157 + M07 新增 8，`client/tests/r59-m07-app-shell.test.mjs`）
- 根测试：37/37；正式构建成功 + `verify:build` ok；开关开启验收构建成功；
  prototype 构建成功（未删未改）。
- 浏览器验收：本机 Playwright 浏览器未安装，脚本明确报错 exit 2，未执行、未假装通过。

## 未验证
浏览器多视口截图/真机体验、CI（待 PR 触发后读回）、实体设备录音播放、
隔离环境真实登录全流程（脚本已备，待 WorkBuddy 环境跑）。
