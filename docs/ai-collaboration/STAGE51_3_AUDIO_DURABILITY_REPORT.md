# R51.3 原声持久化与真实回放验收报告

- 分支：`fix/interview-data-reliability`（worktree：`FamilyVault-fix-interview`）
- 复核基线：`08e28dbfc40e6a8a8e4bf99a9c8ac701ba2be2fa`
- 范围：仅处理 R51.3 任务书列出的遗留问题（P0 原声持久化状态、P1 暂存清理顺序、P1 结束采访等待保护、真实回放测试、异常场景测试、CI 补验）；不调整 UI 布局、不重构无关业务、不改主页/相册/认证、不新增依赖、不进入 R52。

---

## 1. 产品基线与完整计划书入库状态

任务提到的两个源文件 **`Yingqin-Product-Baseline-v1.0.md`、`Yingqin-Project-Plan-v1.0.md` 未随任务送达**：

- 已在工作区、仓库、桌面、下载、文档、OneDrive、`.workbuddy` 附件暂存目录搜索，均未找到；
- Agent Mail 返回 `not_bound`（邮箱未开通），无法取附件；
- 为避免编造产品负责人内容，`docs/product/PRODUCT_BASELINE_V1.0.md` 与 `docs/product/PROJECT_PLAN_V1.0.md` **尚未创建**，待文件重新提供后逐字落盘，不改动原文与既定产品定位/视觉体系。

---

## 2. P0 原声持久化状态修复

### 2.1 结构化返回（`client/src/utils/interviewDraft.js`）

`savePendingAudio(jobId, record)` 不再返回单一 boolean，统一返回：

```js
{ ok, persistence: 'indexeddb' | 'memory' | 'none', durable, memoryOnly?, key?, reason? }
```

| persistence | 含义 | durable |
| --- | --- | --- |
| `indexeddb` | 已可靠写入本机 IndexedDB（事务 `oncomplete` 后返回） | `true` |
| `memory` | IndexedDB 不存在/打开失败/写入失败（含配额、事务中止），仅退回到当前页面内存 `Map` | `false` |
| `none` | 本地持久化完全失败（连内存暂存也未成功，如无家庭作用域/内存写入异常） | `false` |

补充：
- `openDb()` 失败不再缓存被拒绝的 Promise，后续「重试保存到本机」可重新连接 IndexedDB；
- `loadPendingAudio()` 返回来源标记（`persistence` / `durable`）；
- 上传成功后的结果（`filename/url/transcription/skipped`）会随 Blob 一起写回待上传缓存（`record.uploaded`），用于记录保存失败后不重复上传。

### 2.2 调用方处理（`client/src/pages/InterviewPage.vue`）

- 停止录音后读取结构化结果，保存到内存记录 `rec.persistence`、任务元数据 `pendingJobs[].persistence` 与消息字段 `message.audioPersist`。
- 消息区分两组独立状态：
  - 服务器侧：`audioStatus = 'failed' | 'done' | 'text_only'`；
  - 本地侧：`audioPersist = 'indexeddb' | 'memory' | 'none'`，以及 `audioRecordSaved`（记录是否已保存/确认）。
- **仅内存 + 上传失败** 时 UI 显示虚线警示块（`.audio-retry-row.is-unsafe`）：
  - 文案明确写「原声尚未可靠保存：浏览器无法写入本机存储 / 本机持久化失败，当前仅暂存在本页内存；关闭或刷新页面可能丢失。」，不会出现「已保留在本机」；
  - 保留原声 Blob 于内存，提供三个动作：**重试上传原声**、**重试保存到本机**（恢复 IndexedDB 后可直接升级为 `indexeddb`）、**仅保留文字**（需二次确认）。
- 退出保护：
  - `beforeunload`：存在仅内存/本地失败的原声时调用 `preventDefault` + `returnValue`，刷新/关闭页面前由浏览器确认；
  - `onBeforeRouteLeave`：站内路由离开（如左上角返回首页）弹确认，可「留在本页」；确认离开则按用户选择标记为仅保留文字后丢弃原声；
  - 点击「结束」：有待处理仅内存原声时必须确认，取消则留在采访页并保留全部内容；确认「仅保留文字并结束」后才丢弃原声并保存会话。
- `仅保留文字`（`applyTextOnly`）只会在用户明确确认（`keepTextOnly` 确认弹窗 / 结束确认 / 离开确认）后执行，执行后消息 `audioStatus = 'text_only'`、`audioDropped = true`，并清理对应内存与 IndexedDB 缓存；未经确认不会丢弃唯一原声副本。

---

## 3. P1 原声暂存清理顺序修复

上传成功后的统一收尾（`finalizeCurrentUpload` / `finalizeSessionUpload`）严格按以下顺序执行：

1. 获取服务器上传成功结果（`filename/url/transcription/skipped`）；
2. 更新消息上的录音关联信息（`audio/audioUrl/audioStatus/audioPersist`）；
3. 持久化草稿（当前采访）或正式采访记录（历史会话写回 `interview_sessions`），并检查 `storage.set` / `persistDraft` 的返回结果；
4. 检查 `resolveMediaUrl(filename)` 能重新换取可用播放地址（确认服务器媒体引用可恢复）；
5. 只有在 3、4 均成功后才清除：`pendingJobs`、`jobRecords`、IndexedDB/内存待上传缓存；
6. 最后才推进 AI 追问/下一题，并给出「原声已保存」提示。

失败分支行为：
- **草稿写入失败**：消息置 `audioRecordSaved=false`，界面显示「原声已上传，但记录尚未保存到本机」+「重试保存记录」；`pendingJobs` 标记 `uploaded_pending_save`，IndexedDB 缓存（含 `uploaded` 元数据）保留；不推进 AI、不显示完成。
- **历史记录写回失败**：不修改已存记录冒充成功，原会话仍为待处理；消息标记 `audioUploaded=true / audioRecordSaved=false`，按钮变为「重试保存记录」；缓存保留且带 `uploaded` 元数据；不清理唯一有效引用。
- **媒体引用暂无法确认**：同样保留缓存与待保存标记并提示重试，不清理缓存。
- **重试保存不重复上传**：`retryAudio` / `processAudioJob` 先检查 `rec.uploaded`、缓存中的 `uploaded` 或消息已有的服务器 `audio` 引用，命中则跳过 `mediaAPI.uploadAudio`，只补写记录/验证/清理；双击由 `retryingId` 同步锁拦住。

---

## 4. P1 结束采访等待保护

- `endInterview` 新增总等待上限 `END_WAIT_TIMEOUT_MS = 10000`：
  - 停止录音、等待 `activeTask`、循环排空任务均通过 `waitTaskWithTimeout` 受同一 deadline 约束；
  - 超时后不取消/不清空任务、不销毁录音，仅设置 `savingError` 并在页面显示错误条：「保存未完成：最后一段录音仍在上传，已等待超过 10 秒。当前采访内容与录音均已保留，请稍后点「重试保存」。」，`ending` 复位，按钮可重试；
  - 待任务自行返回后，原声按正常失败/成功路径落入待重试或已保存状态；用户可继续重试上传并再次结束；
  - 等待 AI 追问仍限制在最多 3 秒且不超过总 deadline。

---

## 5. 真实音频回放测试

实现于 `e2e/interview-audio-durability-r513.test.mjs`，通过真实服务端 + 真实 Chromium + 真实 `MediaRecorder` + 真实 `<audio>` 解码播放验证：

- 三段可区分录音：用 WebAudio 振荡器分别生成 440Hz / 660Hz / 880Hz 纯音作为麦克风输入（经真实 `MediaRecorder` 编码为 webm 上传），并采用不同录音时长（约 1.5s / 2.7s / 4.2s）。
- 浏览器端逐段断言（`inspectAndPlayAudios`）：
  1. 三段分别成功加载（`readyState >= 1`、`loadedmetadata` 事件）；
  2. 元数据可读取（`duration` 有限且可读）；
  3. `duration > 0`；
  4. 实际调用 `audio.play()`；
  5. 播放期间 `currentTime` 推进（`timeupdate` + 50ms 轮询采样 > 0.05s）；
  6. 播放期间无解码/播放错误（`error` 事件与 `el.error` 前后均为 0）；
  7. 三段都触发 `ended` 播放完成；
  8. 刷新页面后重新打开历史详情仍可完整播放三段；
  9. 上传失败后重试恢复的原声可真实播放，刷新后仍可播放；
  10. 三段 `<audio>` 地址互不相同，且从服务器下载的字节 SHA-256 摘要互不相同（未错误引用同一音频）。
- **设备区分**：以上均为 **浏览器模拟音频输入（WebAudio / fake media device）测试**；无实体设备，**实体麦克风与实体手机上的真机录音/回放未验证**，已在交付中明确标记。

---

## 6. 异常场景测试矩阵（11 项新增端到端测试）

| # | 任务书要求场景 | 对应测试用例（均已通过） |
| --- | --- | --- |
| 1 | IndexedDB 不可用 | 「IndexedDB 不可用：原声仅内存 + 上传失败 → 明确警示、可重试保存到本机/重新上传，禁止误报已保存」 |
| 2 | IndexedDB 写入配额不足 | 「IndexedDB 写入配额不足：原声仅内存暂存并明确警示，不误报已保存；原声可重新上传」 |
| 3 | IndexedDB 事务失败 | 「IndexedDB 事务失败：原声仅内存暂存并明确警示，不误报已保存；原声可重新上传」 |
| 4 | 本地持久化失败同时服务器上传失败 | 用例 3/4/5（上述三种本地失败均叠加 `/api/upload/audio` 返回 500）；验证警示、保留内存原声、可重试保存/重传 |
| 5 | 原声仅处于内存时尝试退出采访 | 「原声仅处于内存时尝试退出：beforeunload 拦截、结束采访需确认；可取消；明确确认后仅保留文字」+ 站内路由离开确认 |
| 6 | 原声上传成功但草稿写入失败 | 「原声上传成功但草稿写入失败：保留原声与已上传结果，提供重试保存且不重复上传」 |
| 7 | 原声上传成功但历史记录更新失败 | 「原声上传成功但历史记录更新失败：保留原声与已上传结果，重试保存不重复上传（双击也仅一次）」 |
| 8 | 重试过程中不重复上传 | 用例 6/7 断言上传请求计数恒为 1；用例 7 双击重试按钮同样只上传 1 次 |
| 9 | 上传任务超时 | 「上传任务超时：结束采访有上限并反馈，保留现场与原声恢复能力，可稍后重试结束」 |
| 10 | 上传中切换家庭 | 「上传中切换家庭：旧任务返回后不写入新家庭，B 家庭无草稿/记录残留」 |
| 11 | 切换账号后旧异步任务返回 | 「切换账号后旧异步任务返回（失败分支）：不得污染新账号/新家庭数据」 |
| 12 | 三段原声实际播放测试 | 「真实回放：三段可区分的音频在浏览器中真实播放…」+「原声上传失败后重试恢复，恢复后的音频仍可真实播放（含刷新后）」 |

隔离实现补充：每条录音任务在创建时捕获 `currentScope()` 与组件存活标记 `pageAlive`；异步上传/保存/清理前后均校验 `scopeMatches(currentScope(), scopeAtStart)` 与 `pageAlive`，切换账号/家庭或组件卸载后旧异步任务直接放弃后续本地写入与清理，不污染新作用域。

---

## 7. 回归与测试结果

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| R51.3 新增端到端 | `node --test e2e/interview-audio-durability-r513.test.mjs` | 11 pass / 0 fail（约 94s） |
| R51.2 端到端回归 | `node --test e2e/interview-reliability-r51.test.mjs` | 4 pass / 0 fail |
| 根目录测试 | `npm test` | 37 pass / 0 fail |
| 客户端测试 | `node --test client/tests/*.test.mjs` | 104 pass / 0 fail |
| 服务端测试 | `node --test server/tests/*.test.mjs` | 478 项：476 pass / 2 skipped / 0 fail |
| 构建 | `npm run build` | 成功 |
| 构建校验 | `node scripts/verify-client-build.mjs` | `ok: true, errors: 0`（precacheCount 78） |

证据日志：
- `docs/ai-collaboration/evidence/R51_3_audio_durability_e2e.log`
- `docs/ai-collaboration/evidence/R51_3_r512_regression_e2e.log`

### CI Run 221 补验结论

Run 221（id `52685567723`，head `08e28db`，pull_request）整体为 Failure，但失败原因属于 GitHub 托管基础设施与运行器资源问题，不是代码或断言失败：

- 运行页注记：`CI — Internal server error. Correlation ID: b50f52e1-fe81-4f0d-93e3-bdcf7bbd7ecd`；
- `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)` 注记：`The job was not acquired by Runner of type hosted even after multiple attempts`；
- `cookie-e2e-and-migration (both/cookie E2E + multipart + SW + CSRF + 迁移回滚演练)` 被取消（cancelled）；
- 运行页同时提示 `browser-cookie-cross-platform (macos-latest / webkit)` 与 iOS 作业受 macOS arm64 运行器容量限制。
- 同代码修复提交 `a7d3a52` 的 Run `52684298202` 为 success（18 success、1 skipped、0 failure）。

### CI Run 222 结论（R51.3 代码 HEAD `53a938f`）

Run 222（id `52690730236`，head `53a938fe1bd0beb7e3da5e51b56c098c99b76451`，pull_request / synchronize）整体结论为 `failure`，但 19 个作业中无任何作业因代码或断言失败：

| 结论 | 数量 | 作业 |
| --- | --- | --- |
| success | 16 | `build-and-smoke`、`cookie-e2e-and-migration`、`docker-deploy-acceptance`、`windows-ntfs-recovery`、`android-api24-feasibility`、`android-build-acceptance`、`android-emulator-acceptance (API 26/34/36)`、`android-cookie-webview-acceptance (API 26/34/36)`、`browser-cookie-cross-platform (windows-latest / chromium)`、`browser-cookie-cross-platform (macos-15-intel / chromium)`、`node-runtime-compat (Node 24/26)` |
| cancelled | 2 | `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)`、`browser-cookie-cross-platform (macos-latest / webkit)` |
| skipped | 1 | `android-api24-emulator`（当前官方下限 API 26，按设计跳过） |

运行页注记（Annotations：3 errors、2 notices）：

- `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)`：`The job was not acquired by Runner of type hosted even after multiple attempts`；
- `browser-cookie-cross-platform (macos-latest / webkit)`：`The job was not acquired by Runner of type hosted even after multiple attempts`；
- 运行级：`CI — Internal server error. Correlation ID: 0d972f1f-9865-4f48-83d5-50c13fa21108`；
- notice：`Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.`（上述两个 cancelled 作业均为 macOS arm64 运行器目标）。

结论：Run 222 的 `failure` 同样来自 GitHub 托管运行器资源/基础设施（macOS arm64 运行器未能分配、运行级 Internal server error），与代码、断言、测试门槛无关；属于代码验证范围的 16 个作业全部 success。本轮未修改 CI 配置、未删除作业、未弱化断言、未调整跳过条件。已尝试通过仓库凭据触发「重跑失败作业」，但当前 token 无 Actions 写权限（HTTP 403 `Resource not accessible by personal access token`），故通过后续文档提交触发新一轮完整 CI 进行补验，结论见交付消息。

本轮未修改 CI 阈值、未删除或跳过任何作业、未弱化断言；修复推送后的完整 CI 结果在交付消息中给出（按最新 HEAD 的实际运行结论如实记录）。

---

## 8. 文件清单

- `client/src/utils/interviewDraft.js`：结构化持久化返回、IndexedDB 失败恢复、来源标记、`uploaded` 元数据随缓存保存。
- `client/src/pages/InterviewPage.vue`：持久化状态字段与 UI、仅内存警示与三重操作、退出/路由/结束确认、清理顺序、超时等待、作用域守卫、历史回写重试。
- `e2e/interview-audio-durability-r513.test.mjs`（新增）：11 项真实浏览器端到端测试（含真实播放）。
- `docs/ai-collaboration/evidence/R51_3_audio_durability_e2e.log`、`R51_3_r512_regression_e2e.log`：测试日志。
- `docs/ai-collaboration/STAGE51_3_AUDIO_DURABILITY_REPORT.md`：本报告。

---

## 9. 未验证事项与仍存在的问题

1. **产品基线/计划书未入库**：两个源文件仍未送达，`docs/product/PRODUCT_BASELINE_V1.0.md` 与 `docs/product/PROJECT_PLAN_V1.0.md` 未创建；待重新提供后逐字入库。
2. **实体设备未验证**：本轮回放为浏览器模拟音频设备（WebAudio/fake device）测试；实体麦克风、实体 Android/iOS 设备上的录音与播放未验证。
3. **真实语音转写未验证**：测试环境未配置 `WHISPER_API_URL`，转写为跳过/演示模式；转写文本质量不在本次验证范围。
4. **媒体引用校验范围**：`verifyServerAudioRef` 以 `resolveMediaUrl(filename)` 成功换取签名地址作为引用可恢复的判定；未额外做字节级播放校验。
5. **多标签页并发**：草稿与待上传缓存仍按最后写入覆盖处理，未实现多标签页冲突合并。
6. **历史详情中仅内存原声**：正常流程下内存原声在结束前必须确认转为仅保留文字才能进入历史；若异常导致历史中出现曾为 memory-only 的消息，刷新后会提示「可能已丢失」，只能重试上传（若原声已丢会提示找不到）或重新开始采访。
7. **CI 基础设施**：GitHub 托管运行器（尤其 macOS arm64）容量与偶发 Internal server error 可能导致 CI 作业失败/取消；本轮未更改 CI 门槛。
