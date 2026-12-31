# M13 用户体验优化与前端收尾报告

基线：PR #27 `muse/m12-complete-app` HEAD `3ca686258cbea4647f883fe8e9b936399166e085`（推送前已核对远程一致）。
范围：仅 `yingqin-app/` 前端与模拟数据适配；不改真实后端/数据库/认证/安全机制；不合并、不部署。

## 实际修改清单

1. **AI 采访退出机制**（`AiViews.vue`）
   - 入口常驻「← 返回 Yingqin AI」；准备阶段「返回上一层」。
   - 进行阶段：继续采访 / 暂停采访 / 保存草稿并退出 / 放弃采访并退出（二次确认，清除草稿）。
   - 整理阶段：保留已编辑标题正文，可保存草稿退出；保存失败不清除内容（原有容错保留）。
   - 完成阶段：查看家庭故事 / 完成并返回 / 查看采访历史 / 再采访一位家人。
   - 历史页：返回采访 + 返回 Yingqin AI 双入口。
   - 路由守卫 `onBeforeRouteLeave`：录音中/整理中离开先确认保存草稿；有未保存内容自动落草稿；`beforeunload` 兜底。空草稿不落盘，放弃后不复活。
2. **家族图谱交互**（`PeopleViews.vue`）
   - 仅画布内 `user-select:none`（含 SVG text），头像 `draggable=false` + `pointer-events:none`，详情面板文字仍可复制。
   - 单击 vs 拖动以 6px 阈值区分；拖动中 `preventDefault` 并清除选区；`pointerup/pointercancel/lostpointercapture` 统一收尾；拖动结束 250ms 内抑制误触选人。
   - 双指捏合缩放（pinch），手机滑动平移保留。
   - 放大/缩小/百分比/恢复视图/自动居中/适应屏幕集中到画布右下角悬浮工具栏；搜索定位与适应屏幕入口保留。
3. **动态亲属称谓展示层**（新增 `src/lib/kinship.js`，`store.js`/`data.js` 适配）
   - 区分登录账号、昵称、人物姓名、动态称谓、管理权限；称谓不再写死为人物属性，由关系图（父母/配偶/子女/兄弟姐妹 + 性别 + 年龄）按当前视角推导。
   - 示例：陈建军在小觉视角「爸爸 · 51岁」、本人视角「我」、爷爷视角「儿子」。
   - 体验模式可切换视角（成员页），成员/图谱/采访选人/搜索/胶囊寄收件人统一展示动态称谓。
   - 系统称谓与自定义称呼可切换；自定义称呼按「视角:目标」存储，仅影响当前视角，成员详情可编辑/恢复。
4. **时光胶囊深化**（`MemoryViews.vue` + `app.css`）
   - 桌面二级侧边栏：全部/我收到的/我创建的/等待开启/已开启/草稿（带计数）；手机横向分类条。
   - 信件式卡片：标题、寄件人/收件人头像与动态称谓、创建/开启日期、剩余天数、封存状态、照片/录音/视频数量、克制时间进度。
   - 清理「尝试开启（会被拦截）」「模拟也不绕过」；未到期显示「将在2030年9月9日开启 / 距离开启还有 N 天」，无无效按钮，正文不进列表与搜索。
   - 修复已开启正文重复展示（只展示一次）。
   - 创建命名「写给未来」：收件人（未来的自己/指定家人/全家）→ 开启时机（生日/成年/结婚纪念日/自定义，自动算日期）→ 内容 → 照片/录音/视频 → 封面 → 确认封存；草稿保存/恢复/继续写。
   - 开启信封动效、阅读、原声播放、照片查看、视频入口、回信、保存到家庭故事。
   - 家庭共同胶囊：多位家人加入祝福，未开启只显示人数不露内容，开启后一起读。
   - 编辑/撤回/删除进「···」更多菜单；封存后不可直接改正文，撤回回草稿箱。
5. **移动端溢出根因修复**（对照 WorkBuddy 验收分支 `test/m12-3-visual-evidence-b79d339`）
   - 家庭档案 390px→519px：`.file-right` 固定内容宽 + `margin-left:63px` 撑破。改为整行换行（`margin-left:0;width:100%`），标题/描述长词换行，权限徽标可换行。
   - 家族图谱 390px→392px：布局列与子项 `minmax(0,1fr)/min-width:0`，搜索框可收缩、搜索结果宽 `min(320px, calc(100vw - 36px))`。
   - 未使用全局 `overflow:hidden` 掩盖；360/390/430 需 WorkBuddy 真机/浏览器复跑确认（本机无浏览器布局环境，未伪造实测）。
6. **产品文案清理**：移除面向开发者的「由 WorkBuddy 接入 / 不破坏真实机制 / 测试拦截 / 预留接口 / 后续阶段接入」等表述；体验模式统一由全局横幅标识；隐私/权限/保存状态提示保留。

## 测试与构建

- `npm test`：57/57（原 44 + 新增 `tests/m13.test.mjs` 13 项：称谓视角/自定义隔离、采访退出全流程、图谱拖动不误触、胶囊分类/不露正文/开启一次/草稿封存撤回、移动端 CSS 根因、文案清理）。
- `npm run build`：成功。本地预览 HTTP 200。
- 未验证：真实浏览器截图、360/390/430 真机宽度、双指捏合真机手感——交 WorkBuddy 复跑。

## 动态称谓前端接口需求（交 WorkBuddy）

前端已按以下形态适配，真实服务替换 `resolveKinship` 即可，页面不改：

```
GET /api/families/:familyId/kinship?viewerId=<memberId>
→ { viewerId, labels: { [targetMemberId]: { system: "爸爸", custom: "老爸" | null } } }
PUT /api/families/:familyId/kinship/custom   { viewerId, targetId, name }  // 仅当前用户
DELETE /api/families/:familyId/kinship/custom?viewerId=&targetId=
```

- 称谓计算以真实关系图为准（父母/配偶/子女/收养/再婚等规则由后端定义），前端不写死。
- 人物需提供 `sex`（或等价字段）与出生日期以区分爸爸/妈妈、哥哥/弟弟；无数据时前端降级为中性称谓。
- 自定义称呼按登录账号隔离，切换视角/账号互不影响；权限（管理员等）与称谓独立返回。

## 时光胶囊业务接口需求（交 WorkBuddy）

```
GET    /api/families/:familyId/capsules?box=all|received|mine|waiting|opened
POST   /api/families/:familyId/capsules            // 创建并封存
GET    /api/capsules/:id                            // 未到期只返回元数据，不返回 body/contributions
POST   /api/capsules/:id/open                       // 服务端校验开启时间与收件权限
POST   /api/capsules/:id/withdraw                   // 封存者撤回为草稿
DELETE /api/capsules/:id
GET/POST/PUT/DELETE /api/capsules/drafts[/:id]      // 草稿
POST   /api/capsules/:id/contributions              // 共同胶囊加入祝福（未开启不可读）
POST   /api/capsules/:id/replies                    // 开启后回信
POST   /api/capsules/:id/save-to-story
```

- 字段：`title, fromId, toType(self|member|family), toId, occasion, openDate, coverPhotoId, photoIds, audioIds, videoIds, body, common, createdAt, openedAt, sealed`。
- 服务端必须保证：未到期正文与共同祝福内容不出现在列表/详情/搜索响应中；封存后正文不可改；开启时间以服务端时钟为准；媒体走既有上传与权限体系。

## 尚未接入真实功能清单

- 真实登录认证、家庭数据隔离、真实相册/采访录音转写、AI 模型、称谓计算服务、胶囊服务端封存与定时开启、通知推送——均为体验模式模拟，已明确标识。
- 演示照片正式发布前须复核授权（见 M12_ASSETS.md）。
