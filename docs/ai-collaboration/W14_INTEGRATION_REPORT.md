# W14 前后端统一整合与第一批真实业务接入报告（简明）

## 0. 阶段与交付标识

| 项 | 值 |
| --- | --- |
| 阶段 | W14 前后端统一整合与第一批真实业务接入 |
| 分支 | `integration/w14-real-app`（独立整合分支，未改 `main`、未覆盖原开发分支） |
| PR | #29（Draft，`https://github.com/XiaoJiao-07/FamilyVault/pull/29`） |
| 来源基线 | Muse M13：PR #27 `094febbd418db9bb0dc37c510eb9b0af8d42a31e`；WorkBuddy W13.1：PR #28 `0463bc3b5457681111c489c80d1f3c73909158b4`；共同基础 `3ca686258cbea4647f883fe8e9b936399166e085` |
| 整合点 | `8eb911dbe21b12a1785e687764f23136f95bf700`（无冲突合并 M13 + W13.1） |
| 代码/测试/证据提交 | `8317f6e8f684f83ed03417488dcac893e86b7fcc` |
| 最新 head | 本报告提交（详见 PR 页面 head SHA） |
| 纪律 | 未修改 `main`；未合并/部署；未操作真实家庭数据；未重新设计 UI、未搬旧页面、未改配色/布局/导航/摄影素材；全部验收使用虚构家庭与账号 |

---

## 1. 两个来源版本整合说明

- **视觉与交互基线（Muse M13）**：完整采用 `yingqin-app` 的首页布局、登录注册界面、Logo、颜色体系、桌面侧边栏、移动端底部导航、家庭成员页、家族图谱、AI 采访界面、时光胶囊界面、全部公共组件、完整 16 张摄影素材与交互设计。`src/assets/photos.js` 与 M13 完全一致，未改动。
- **后端与数据隔离基线（W13.1）**：完整保留 Schema v5 五表、动态亲属称谓服务、`/api/yingqin` 认证与家庭隔离、`realApi.js` 请求作用域快照（`sessionEpoch`/`scopeEpoch`/`familyEpoch`、`stale-scope` 拒绝、`AbortController`、`switchSeq`/`authAttempt`）、部分唯一索引、绑定可靠性 409 错误码与多家庭兼容方案。
- **W14 新增整合层**：独立 `realMode.js`（模式与独立存储键）、`realClient.js`（真实 HTTP 客户端与 401 回调）、`realStore.js`（真实模式 Pinia store，数据映射对齐 Muse 页面结构）；`useStore()` 按模式分发，体验模式保留 Muse 原 store。模式切换强制整页重载，保证 `App.vue` 与全部页面重新绑定对应 store。

### 1.1 仅修正的事件处理问题（不改变 Muse 交互设计）

- **采访保存可靠性**：`store.save()` 返回布尔值；`setInterviewDraft()` 失败回滚内存草稿；`addStory()`/`addInterview()` 失败回滚；`persistDraft()` 返回真实结果；保存失败不提示成功、不退出、不清空内容、可重试；录音中退出改为暂停并保存 `recording` 进度，不调用 `cancelRec()` 丢弃录音；修复 `stopRec()` 重录索引丢失；保留 Muse M13 退出 UI 与按钮文案。
- **图谱节点点选事件**：M13 在 `<svg>` 的 `pointerdown` 即调用 `setPointerCapture`，导致 Chromium/Edge 将 `click` 重定向到 `<svg>`，节点 `@click="selectNode"` 无法触发（体验/真实模式均受影响）。改为仅在 `pointermove` 超过 6px 真正拖动时捕获指针，保留 M13 拖动防误选与 `suppressClickUntil` 抑制逻辑；真实模式异步载入成员后默认选中首个节点，与体验模式默认选中行为对齐。

---

## 2. 第一批实际接入的真实功能

| 能力 | 实现 | 关键约束 |
| --- | --- | --- |
| 真实注册 | `POST /api/yingqin/onboarding/register` | 显式 `YINGQIN_SELF_REGISTRATION_ENABLED=1` 才开放，默认 403；不降低既有 `/api/auth/register` 邀请码守卫；仅创建账户/家庭/owner 与会话，不自动创建虚构人物 |
| 真实登录 / 会话恢复 / 退出登录 | `POST /api/auth/login`、`GET /api/auth/me`、`POST /api/auth/logout` | 令牌独立存 `sessionStorage['yingqin-real-auth-v1']`；退出清理令牌、草稿与缓存 |
| 当前用户资料 | `GET /api/auth/me`、`PUT /api/yingqin/profile` | 更新显示名称 |
| 创建家庭 / 加入家庭 | `POST /api/yingqin/families`、`POST /api/family/join` | 既有活跃家庭需显式确认归档；旧家庭数据与媒体完整保留；邀请码与权限校验 |
| 家庭成员列表 & 角色权限显示 | `GET /api/family`、`GET /api/yingqin/identity` | 真实模式展示服务端确认身份与角色 badge，不提供本地角色伪造 |
| 家庭人物资料 | `GET/POST/PUT /api/yingqin/persons[/:id]` | 新增/编辑只写显式字段，不推断性别/年龄/关系 |
| 人物身份关联 | `POST /api/yingqin/person-links/confirm`、`DELETE /api/yingqin/person-links` | 仅本人确认；已认领/冲突/已故人物按 409 拒绝；关联不赋予管理员权限 |
| 亲属关系 | `GET/POST /api/yingqin/relationships`、`DELETE /api/yingqin/relationships` | 禁止自关联、跨家庭关联；仅解除关系边不删除人物 |
| 动态亲属称谓 | `GET /api/yingqin/kinship/term(s)` | 真实模式以当前认证账户和服务端确认人物身份为准，禁止模拟视角切换 |
| 个人自定义称呼 | `GET/PUT/DELETE /api/yingqin/aliases[/:personId]` | 仅当前用户可见/可改，账号间独立 |
| 家族图谱真实数据 | `GraphView` + `realStore.mapRealSnapshot()` | 由真实人物与关系渲染；辈分刻度与 Muse 对齐 |
| 家庭切换后状态清理 | `realApi.js` 作用域代次 + `realStore.clearSession()` | 旧异步请求不得污染新会话；体验缓存互不写入 |

**隔离校验**：真实账号登录后不加载陈家模拟数据；真实数据不写入体验模式 localStorage；正式登录失败不自动进入模拟模式；虚构人物不填充真实家庭；后端错误不伪装模拟成功；`onBeforeRouteLeave` 与保存失败路径均保留用户内容。

---

## 3. 仍使用模拟数据 / 尚未全面真实接入的功能

- 照片上传、相册与照片云存储、封面裁剪、回忆地图与地图服务；
- 家庭故事与家庭档案（分类/上传/检索）；
- 时光胶囊完整服务端能力（真实模式显示空状态，体验模式保留 M13 信件示例）；
- AI 采访的付费模型调用与真实语音转写（草稿保存可靠性已按真实存储语义整改，内容仍为本地模拟）；
- 手机验证码、商业支付、权限修改与邀请码轮换的独立管理界面、正式生产部署；
- 多家庭同时活跃（仍受 `family_memberships.user_id UNIQUE` 约束，沿用 W13.1 兼容方案，切换通过归档恢复）。

以上功能在真实模式中保留原有 Muse UI 并明确能力状态提示（如“尚未接入真实服务”），不伪装成真实写入；体验模式继续完整可用。

---

## 4. 测试、构建与真实多账号称谓验证

| 验证 | 命令 | 结果 |
| --- | --- | --- |
| 根项目全量测试 | `npm test` | **80/80 通过**（含 W14 新增 `tests/w14-real-integration.test.mjs` 多账号真实 HTTP 整合测试） |
| 前端全量单测 | `cd yingqin-app && npx vitest run` | **89/89 通过**（9 文件；含 M13 `tests/m13.test.mjs`、W13.1 `w13-real-api-scope.test.mjs`、W14 `w14-interview-reliability.test.mjs` 6 项、`w14-real-mode.test.mjs` 5 项） |
| 正式前端构建 | `cd yingqin-app && npm run build` | **成功**；16 张完整摄影素材与 M13 一致，未删减 |
| 日志归档 | `w14-evidence/w14-npm-test.log`、`w14-yingqin-vitest.log`、`w14-yingqin-build.log` | 已入库 |

**真实多账号称谓验证**（`tests/w14-real-integration.test.mjs` + `w14-evidence/visual-acceptance.json` + 多视口截图）：
- 独立测试家庭 + A（父亲）/ B（儿子）/ C（女儿）三账号，真实注册、加入、创建人物与关系、本人确认关联；
- A 看到「儿子」「女儿」；B 看到「爸爸」（设置私人称呼后为「老爸」）与「妹妹」；C 看到「爸爸」与「哥哥」，且 C 不显示 B 的「老爸」；
- 验证会话恢复、退出后重新登录、跨家庭人物/称谓/称呼 404 隔离、权限修改 403、人物认领与家庭权限分离；
- 视觉验收采集覆盖 5 个视口（1440×1024、1920×1080、360×800、390×844、430×932）、70 张 JPEG q85 截图、0 控制台错误、0 横向溢出、0 图片加载失败；专项 `graphDragNoMisclick=true`、`capsuleBodyNotDuplicated=true`；采访保存草稿并退出路径全视口通过。

---

## 5. 本地运行与一键启停

- 访问地址：`http://127.0.0.1:5280/`（Web 5280，API 5281，`/api` 代理；当前保持运行）。
- Windows 一键启动：`scripts/w14-start.bat`；一键停止：`scripts/w14-stop.bat`（仅关闭 5280/5281，不干扰 3290 旧版与 5275 Muse 体验版）。
- 隔离数据目录：`w14-runtime/`（已加入 `.gitignore`）；启动脚本自动生成随机 `JWT_SECRET`、`ADMIN_PASSWORD`、`INITIAL_INVITATION_CODE` 并开启 `YINGQIN_SELF_REGISTRATION_ENABLED=1`；所有验收账号与家庭均为虚构数据，不入库密码/邀请码/令牌/密钥。

---

## 6. 遗留、未解决问题与风险

1. 多家庭同时活跃未实施（沿用 W13.1 Schema v6 兼容方案）；当前切换家庭采用归档恢复，旧数据与媒体完整保留。
2. 管理员审批代绑/代领、释放他人待确认旧关联、`claim_policy` 等重大业务规则未实施（W13.1 已记录设计建议）。
3. 家庭切换并发请求服务端按到达顺序执行，客户端通过 `switchSeq` 保证最终状态一致；M13 切换期间仍可重复点击，建议后续补充禁用态。
4. 第 3 节列出的模拟功能尚未接入真实服务；真实模式下相关操作为明确提示，不写真实数据。
5. 真实照片/语音/AI 模型接入前，需完成肖像授权、存储配额与付费模型密钥管理评估；本阶段不接入真实付费 AI。
6. 本地服务为开发验证实例，未做生产部署与容量/安全加固；请勿在其中录入真实家庭隐私数据。
