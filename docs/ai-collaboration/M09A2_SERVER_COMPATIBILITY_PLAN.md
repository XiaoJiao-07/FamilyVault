# M09-A.2 服务端版本乐观锁与家庭作用域纵深防御兼容性方案（仅方案，不改接口契约）

作者：WorkBuddy
基线：PR #16 HEAD `04ff69680bf2c7f4399711d5dbf95dec04ae3cab`
边界：按 M09-A.2 任务书第一项第 4 条，本文**仅提供兼容性方案**，本次提交**未修改任何 `server/` 文件与 `client/src/services/albums.js`**。

---

## 1. 现状实测事实（已在真实浏览器 + 真实临时库验证）

| 检查项 | 实测行为 | 代码位置 |
|---|---|---|
| DELETE 照片省略 `baseVersion` | 服务端返回 **200** 并真实软删照片 | `server/src/services/albums.js` `removeAlbumPhotoPersisted` 调用 `checkBaseVersion(..., { required: false })` |
| `baseVersion` 非法（`0` / `'abc'`） | 返回 **400** `invalid-base-version` | 同上 `checkBaseVersion` |
| `baseVersion` 与当前不一致 | 返回 **409**，body 顶层 `reason: 'version-conflict'`、`currentVersion` | 同上 |
| 服务端既有缺省分支 | 服务端 `checkBaseVersion` 已支持 `required: true` 时返回 `409` `missing-base-version`（既有代码分支，本次未开启） | `server/src/services/albums.js` |
| `GET /api/albums/:id`（`getAlbum`）带错家庭 `expectedFamilyId` | 返回 **200**（路由未透传、服务函数未调用 `checkExpectedFamily`）；而 `listAlbumPhotos` 带错家庭返回 **409** `family-scope-mismatch` | `server/src/routes/albums.js`、`client/src/services/albums.js:115` |

补充背景：
- `family_memberships` 按 `user_id` 唯一一行（同一时刻一个用户只隶属一个当前家庭），服务端查询本身按当前 `membership.family_id` 隔离，跨家庭越权读相册仍被 `404` 拦截；`expectedFamilyId` 的主要价值是拦截「切换家庭途中迟到的旧请求」拿旧页面上下文去新家庭空间操作。
- 正式前端 `client/src/yingqin/album/albumStore.js` 的 `removePhotos` 当前始终发送正整数 `baseVersion` 与 `expectedFamilyId`，且经本次 F-02 修复后对错误相册版本 fail-closed。

---

## 2. 方案 A：`baseVersion` 改为必传的分阶段兼容方案

### 原则
不在未通知客户端的情况下直接把 `required` 翻成 `true`（若存在省略 `baseVersion` 的旧脚本/第三方调用方，会直接由 200 变 409）。采用「观测 → 显式开关灰度 → 全量切换 → 清理」四阶段。

### 阶段 0：本次（零服务端改动）
- 仅在前端 `albumStore` 保证永不省略、永不使用未核实的版本；文档声明契约预期。

### 阶段 1：无感观测（非阻断，不改响应状态码）
- 服务端在 `baseVersion === undefined` 且 `required === false` 分支增加一条非阻断结构化日志（如 `scope: 'album-version', event: 'remove_without_base_version'`），记录路由、userId、albumId（不记录任何敏感正文）。
- 观察周期建议 2–4 周，确认生产调用方 100% 携带 `baseVersion`。
- 可选非破坏提示：对省略 `baseVersion` 的成功响应附加自定义响应头 `X-BaseVersion-Required-Future: 1`（纯新增响应头，JSON body 完全不变；实施前确认无客户端对未知 header 做严格拒绝）。

### 阶段 2：环境开关灰度 + 客户端错误语义对齐
- 新增服务端开关 `ALBUM_REMOVE_REQUIRE_BASE_VERSION`（默认 `false` 保持旧契约；灰度环境设 `true`）。开启时，缺省 `baseVersion` 复用服务端**既有** `checkBaseVersion` `required:true` 分支，返回既有统一错误结构：
  - HTTP `409`，`body = { success: false, reason: 'missing-base-version', message: ... }`（具体 message 复用 `fail()` 现有格式）。
- **客户端配套（必须与开关同步上线）**：`albumStore.js` 当前 `isVersionConflict` 只匹配 `reason === 'version-conflict'`，对 `missing-base-version` 会直接记失败不重试。若灰度开启，需让前端对 `reason === 'missing-base-version'` 也执行**一次** `fetchVersion()` + 归属确认后重试（同样受 1 次重试上限约束）。本次前端正常路径不会触发该分支，属防御性对齐。
- 需同步审查并更新服务端测试：现有断言「省略 `baseVersion` 返回 200」的用例改为「开关关闭=200 / 开关开启=409 `missing-base-version`」双模式断言，避免一刀切破坏默认兼容测试。

### 阶段 3：全量切换与回滚
- 灰度期 `missing-base-version` 触发量为 0 且 Web / Android WebView / iOS WKWebView 三端回归通过后，将默认改为 `true`。
- 回滚成本为零：把环境变量调回 `false` 即恢复旧契约，无需回滚代码或数据库迁移。

---

## 3. 方案 B：`getAlbum` 可选 `expectedFamilyId` 向后兼容方案

### 设计原则
**不传参时 100% 保持现状**（HTTP 200 / 404 语义不变），只有显式传参才启用家庭作用域强校验，旧版 Web 与旧版移动端 App 无需同步升级。

### 服务端（后续独立任务实施，本次不改）
1. `server/src/routes/albums.js` 的 `GET /:id` 路由读取 `req.query.expectedFamilyId`，透传给服务函数（与 `listAlbumPhotos` 的 query 读取方式保持一致）。
2. `server/src/services/albums.js` 的 `getAlbum(..., options = {})` 增加可选参数：当 `options.expectedFamilyId !== undefined` 时调用既有 `checkExpectedFamily`；不匹配时返回既有 409 结构 `{ success: false, reason: 'family-scope-mismatch', ... }`；为 `undefined` 时完全跳过新校验。

### 客户端 API 封装（后续独立任务实施，本次不改）
`client/src/services/albums.js` 第 115 行：
- 现状：`getAlbum(albumId)` → `request.get(albumPath(albumId))`
- 兼容改法：`getAlbum(albumId, params = {})` → 仅当 `params.expectedFamilyId !== undefined` 时拼入 query（与 `listAlbumPhotos` 的 `pickPaging` 处理一致）。所有既有单参调用 `getAlbum(id)` 产出的请求 URL 一字不变。

### 前端调用点接入顺序
1. `albumStore.loadDetail` 与 `removePhotos` 的 `fetchVersion` 改传 `{ expectedFamilyId: expectedFamily(id) }`（可在同一个前端小版本完成）。
2. 与本次 F-02 的关系：**F-02 的「核对返回 `detail.id === albumId`」已在纯前端闭环解决外部相册版本误用**，不阻塞、不依赖本方案；`expectedFamilyId` 参数进一步防止切家庭瞬间服务端按新 membership 解析同一请求，属额外纵深防御。

### 验收测试矩阵（供未来实施方直接使用）
| 场景 | 期望 HTTP / reason |
|---|---|
| 不传 `expectedFamilyId`（旧客户端兼容） | 200（本家庭相册）/ 404（非本家庭相册） |
| 传当前家庭 `expectedFamilyId` | 200 |
| 传非当前家庭 `expectedFamilyId` | 409 `family-scope-mismatch` |
| 切家庭途中旧请求迟到返回 | 服务端按请求发起/处理时的家庭参数校验；前端另有 `fresh(gen)` 丢弃迟到写入 |

---

## 4. CI 跨平台要求说明
- PR #16 CI 红叉系 2 个 macOS job 排队未获 runner 被取消（非代码失败）。上述任何未来服务端改动在合并前必须在可用环境补齐 Linux / Windows / macOS CI，不得以本次取消记录豁免跨平台必测项。
