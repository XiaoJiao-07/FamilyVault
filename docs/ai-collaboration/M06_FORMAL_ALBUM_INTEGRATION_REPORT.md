# M06 正式共享相册业务接入报告

基线：PR #12 `muse/m05-formal-client-foundation` HEAD `0fb0d23`。
分支：`muse/m06-formal-album-integration`，Draft PR 目标 `muse/m05-formal-client-foundation`。
未改 main/Workflow/PR #9，未合并，未部署，prototype 保留，M01 冻结未触碰。

## 业务闭环完成情况
- 01 家庭共享相册 `yingqin/pages/AlbumsPage.vue`：真实列表、全部照片、时间分组、
  已加载搜索筛选、分页、新建相册、加载/空/错误状态、回收站入口、AI 分类标注规划中。
- 02 相册详情 `AlbumDetailPage.vue`：封面/介绍、贡献成员、真实数量、网格、多选管理、
  编辑（baseVersion 乐观锁）、封面设置、照片移除；角色权限（owner/相册创建者可管理，
  成员仅移除自己贡献）与服务端规则一致。
- 03 照片预览 `album/PhotoViewer.vue`：沉浸大图、左右切换、键盘方向键/ESC、手机滑动、
  信息面板、搜索结果快照顺序一致、签名过期经 MediaImage 刷新恢复、关闭回原列表状态；
  AI 描述标注规划中。
- 04 批量上传 `album/UploadPanel.vue` + 状态层队列：拖拽/选择、目标相册、逐项进度、
  内容哈希判重、失败重试、已上传关联重试（不重复上传）、取消/终止状态、
  用户/家庭/工作区/任务代际绑定；校验前置于哈希（M05 补修保留）。
- 05 回收站 `pages/TrashPage.vue` + `album/TrashPanel.vue`：真实 API，owner 恢复相册、
  成员边界保留，不新增后端不支持操作。

## 正式业务层统一
- 状态层 `yingqin/album/albumStore.js`：身份唯一来源为正式 `storage`
  （currentUser/getActiveFamilyId/sessionEpoch）+ `familyAPI.get()` role；
  复用正式认证（Cookie+Bearer、CSRF、401 校验、隔离 fail-closed）、`albumsApi`、
  `apiRequest` 上传；不复制 prototype 认证/工作区状态。
- 切家庭/退出/会话失效：`storage.onSessionInvalidated` 订阅 + 每次操作前 `syncIdentity`
  双保险清空相册/预览/上传队列；旧异步以 generation 判定，迟到不写新工作区。
- `albumsApi.addAlbumPhoto` 补传 `expectedFamilyId`（此前被封装丢弃）。

## M05 遗留修复
- 初始化时序：`main.js` 在 bootstrap 内 `await installYingqinUi(app)` 后才 mount；
  失败明确报错页（可重新加载），不静默进入不完整界面；开关关闭保持原启动行为。
- MediaImage 签名异步隔离：代际守卫 `album/signedImage.js`，切换照片/家庭/账号或
  组件销毁后旧签名返回丢弃；实际异步行为测试覆盖。
- Teleport 深色：ConfirmDialog、PhotoViewer 根节点绑定 `:data-theme="theme"`。
- Chrome69：新代码无 `:has`/structuredClone/Array.at/replaceAll，测试守卫。

## 集成开关与体验入口
默认关闭；关闭时路由表不注册新路由、旧页面导航不变。开启（仅隔离开发/验收构建）
提供 `/yingqin/albums`、`/yingqin/albums/:albumId`、`/yingqin/albums/trash`，
不替换全站导航与首页。V0.1 体验环境方案见 `V01_INTERNAL_EXPERIENCE_ENV.md`（只准备不部署）。

## 测试原始输出（本机实跑）
- client 全量：tests 140 / pass 140 / fail 0（新增 r57 共 7 项）。
- 根目录：tests 37 / pass 37 / fail 0。
- 相册真实 API 套件 `server/tests/album-api-r49.test.mjs`：37/37
  （建相册/上传关联/隔离/回收站/排序分页等真实 HTTP 闭环）。
- 正式构建（开关关）：成功，verify:build ok，PWA precache 93。
- 验收构建（开关开）：成功，相册三页 chunk 产出。
- prototype 构建：成功。
- CI：以 Draft PR 实际运行为准，未预先宣称通过。

## 遗留与未验证
- 浏览器截图、五视口像素级、浅深逐页目视未验证（本机无 Playwright Chromium，未伪造；
  验收脚本 `scripts/r52-browser-acceptance.mjs` 保留待 WorkBuddy 补验）。
- 页面级完整流程（浏览器内登录→上传→预览→回收站）未在真实浏览器跑通；
  闭环证据为真实 API 套件 + 组件/状态层测试。
- Android/iOS 真机未验；产品基线两文件仍待用户上传。
