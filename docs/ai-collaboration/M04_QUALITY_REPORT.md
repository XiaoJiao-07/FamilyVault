# M04 核心界面收尾与工程质量整改报告

分支选择：沿用 `muse/r52-mobile-album` 继续（M03 Draft PR 尚未创建，M04 提交随同一 PR 交付，
目标 `muse/r52-desktop-album`），不另开分支避免 PR 堆叠。未改 main / PR #9 / Workflow，
未合并，未部署，M01 冻结未触碰。取消评分，不做能力自评。

## 九项完成情况
1. 异步哈希切家庭隔离：`enqueueUploads` 开始绑定 workspace 代际+familyId，哈希 await 后
   及入队结束复检，迟到文件丢弃返回 `workspace-changed`；条目记录 familyId，
   `runUpload` 家庭不一致直接作废，关联 `expectedFamilyId` 用条目所属家庭。
2. 上传队列取消/并发：`cancelUploads` 不再把 `activeUploads` 清零（在途 finally 还会递减，
   清零变负突破并发上限）；计数下限保护；取消排队项立即 `pumpUploads` 补位。
3. 切家庭/退出清空：`resetWorkspace` 自增 `state.workspaceEpoch`，AppShell 以
   `epoch:route.path` 为页面 key 重挂载，旧预览/搜索/选择本地状态彻底清空；
   上传队列与已加载家庭数据原有清空保留。
4. 往年今日去重：媒体身份统一 `photoIdentity`（mediaId 数值归一 → media.id →
   media.filename → 条目 id），分组/往年今日/预览共用，字符串与数字 id 不再重复。
5. 分组/排序/预览一致：新增 `flattenPhotoGroups`，全部照片页与相册详情页预览集合
   改为分组展平顺序（原为服务端原始顺序，与展示不一致）。
6. 测试报告与源码核实：M03 报告 client 117 与源码 `test(` 声明数 117 一致；
   无依赖环境下 4 个文件因缺 axios 失败（70 pass/4 file fail），装依赖后全量可复现。
   M04 新增 5 项后 client 122/122、根 37/37（本机实跑）。
7. 浏览器验收脚本：新增相册详情进入、上传面板打开、英文（kinvelin_lang=en-US）无溢出
   三类检查，五视口保留；本机无 Chromium 未实跑截图，不伪造。
8. 正式客户端集成方案：补第 6 节隔离与队列不变量及集成验收场景。
9. M03 独立 Draft PR：随本轮创建（目标 muse/r52-desktop-album），链接见交付报告。

## 测试
- 新增 `client/tests/r54-m04-quality.test.mjs` 5 项（往年今日归一去重、分组展平预览序、
  哈希隔离/并发计数/重挂载源码契约）：与 r52+r53 合跑 18/18。
- client 全量 122/122；根 `npm test` 37/37；prototype vite build 通过。

## 未验证 / 遗留
- 浏览器真实截图、390/430/平板像素级、深色逐页目视：未验证（无 Chromium）。
- 哈希中切家庭、预览中切家庭为源码契约测试，非真实浏览器流程；待 WorkBuddy 环境补验。
- CI 以 Draft PR 实际运行为准。
