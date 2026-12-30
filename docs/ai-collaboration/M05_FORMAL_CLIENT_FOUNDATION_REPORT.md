# M05 正式客户端集成第一阶段报告

## 1. PR #11 遗留补修（先行完成）

分支 `muse/r52-mobile-album`，补修后 HEAD `ef6189df8c19ae55c4a9bbce3fd29307f91af546`。

1. 校验前置哈希：`prepareUploadCandidate` 先做空文件/格式/大小校验，
   校验失败不读取完整文件、不计算 SHA-256（`client/prototype/lib/uploadQueue.js`）。
2. 家庭不匹配终止状态：绑定失效的排队条目由 `nextQueuedUpload` 逐个置
   `status='terminated'`、`retryable=false`，pump 不再重复调度；面板有双语终止文案。
3. 四要素绑定：入队与重试绑定用户、家庭、工作区代际、上传任务代际
   （`createUploadBinding/isBindingCurrent`），任一变化即终止旧条目。
4. 媒体/条目身份区分：`mediaIdentity`（展示去重）与 `albumItemIdentity`
   （albumId+itemId，相册管理操作）分离，同媒体多相册条目互不影响。
5. 实际异步行为测试：`client/tests/r55-m05-upload-queue.test.mjs` 6 项，
   真实 await 哈希替身与时序切换，不用源码正则代替运行测试。
6. M03 测试核实：在 M03 提交 `95fe5e3` 独立 worktree 实跑原始输出为
   `tests 117 / pass 117 / fail 0`，源码 `test(` 声明数亦为 117，数字一致；
   此前不一致在性质：部分“组件契约”实为源码断言而非浏览器挂载，已在 M03/M04
   报告如实标注，M05 起新增测试以实际行为为主。
7. PR #10/#11 描述已更新，明确 M04/M05 安全补修位于 PR #11，
   合并顺序先 #10 后 #11，不得只合 #10。

## 2. M05 集成基础（本分支）

分支 `muse/m05-formal-client-foundation`，Draft PR 目标 `muse/r52-mobile-album`。

### 设计系统（隔离）
- `client/src/yingqin/brand.js`：品牌配置、Logo B「并肩」、酒红 #682337。
- `client/src/yingqin/tokens.css`：原型令牌迁入，全部隔离在 `.yq-scope` 下，
  深色 `.yq-scope[data-theme="dark"]`，无 `:root` 全局污染。
- `client/src/yingqin/base.css`：仅 `.yq-scope` 内基础样式。
- `client/src/yingqin/theme.js`：主题只作用于 scope 根节点，不改 documentElement。
- `client/src/yingqin/i18n/`：中英语言资源迁入，键一致性有测试；
  语言键 `yingqin_lang` 兼容读取旧 `kinvelin_lang`。

### 公共组件
BrandMark、Icon（+icons）、MediaImage、LoadingState、EmptyState、
ErrorState、ConfirmDialog，均自包含 `.yq-` 前缀样式，不依赖原型全局 CSS。

### 正式业务基础
`client/src/yingqin/business.js` 只复用正式层：`@/utils/api.js`
（Cookie+Bearer、CSRF、401 会话校验、会话同步、隔离 fail-closed）与
`@/services/albums.js`；媒体签名走 `mediaAPI.sign`。无第二套认证，
家庭数据不新增持久化。AI 采访、故事、图谱、胶囊、记忆地图、年轮、
传家宝、档案继续原正式页面；PR #8/#9 采访线保持独立，后续统一集成。

### 集成开关
`featureFlag.js` 默认关闭；仅构建显式 `VITE_YINGQIN_UI=1` 且 DEV 或
`VITE_YINGQIN_UI_ACCEPTANCE=1` 验收构建可开，URL/localStorage/生产自动开无效。
`main.js` 调用 `installYingqinUi(app)`，关闭时严格 no-op（有回归测试），
不替换首页、AppShell、导航，不删 prototype。

## 3. 验证（本机实跑原始结果）

- client 全量：133/133 pass（M05 新增 r55 6 项 + r56 5 项）。
- 根目录 `npm test`：37/37 pass。
- 正式客户端 `vite build`：成功；`verify:build` ok（PWA precache 82）。
- 原型客户端 `vite build`：成功。
- 样式隔离与开关关闭回归：r56 覆盖。
- 兼容下限未提高：Android minSdk 26、iOS deployment target 16.0、
  Vite target chrome69、PWA 配置均未改动。

## 4. 未验证

- 浏览器截图与像素级视觉（本机无 Chromium，未伪造）；
  验收脚本 `scripts/r52-browser-acceptance.mjs` 保留待 WorkBuddy 环境补验。
- Android/iOS 真机与签名打包未验（环境限制）。
- CI 以 PR 实际运行为准，本报告不预先宣称通过。

## 5. 下一阶段建议（正式相册页面接入）

1. 开关内以 `.yq-scope` 根节点接入相册列表页（只读先行），复用 business.js。
2. 相册详情/预览/上传依次接入，上传队列迁入正式层时保留四要素绑定与终止状态。
3. 每页独立 PR、开关可回滚；全部页面稳定后再评估移除 prototype 与默认开启。
