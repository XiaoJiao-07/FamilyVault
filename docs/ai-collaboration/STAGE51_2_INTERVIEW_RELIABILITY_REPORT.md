# R51.2 采访记录与家庭记忆数据可靠性整改报告

- 分支：`fix/interview-data-reliability`（独立 `git worktree`：`FamilyVault-fix-interview`）
- 基线提交：`0617796adecfbddb56871785839a9c1b24246f3c`（`feat/yingqin-ui-integration`）
- 范围：仅处理 P0-01、P0-02、P1-01、P1-02、P2-01 及配套的 11 条修复要求；不改动首页与 Muse 设计、不改手机底部导航、不改 `main`、不合并 PR、不部署生产。

---

## 1. 问题、根因与修复对照

| 编号 | 问题 | 修复前根因（`InterviewPage.vue`） | 修复方案 | 代码位置 |
| --- | --- | --- | --- | --- |
| P0-01 | 录音停止/上传/转写未完成时结束采访，最后一段可能丢失 | `endInterview` 为同步函数，不等待 `stopRecording()` 与正在进行的上传/转写；结束时最后一段尚未进入 `messages`，空文本时甚至直接退出 | `stopRecording()` 改为返回可追踪的 Promise 并复用同一任务（`activeTask`）；`endInterview()` 改为 async：先停止在录录音并等待当前任务，再循环排空剩余任务，最后等待 AI 追问结束（有上限），再收集消息、保存 | `client/src/pages/InterviewPage.vue` `stopRecording`（约 L1216）、`endInterview`（约 L1302） |
| P0-02 | `storage.set` 返回 `false` 仍进入完成页 | 保存会话与更新 `sessions_count` 均未检查返回值，直接写入 `finishedInfo` 并提示「已收进故事记录」 | `storage.set(INTERVIEW_SESSIONS, next)` 返回 `false` 时不更新内存、不进入完成页、不增加次数，保留 `messages` 与 `savingError`，显示「保存失败：内容仍保留在本页…」及「重试保存」按钮；`saveInterviewees()` 返回布尔值，次数更新失败回滚并单独提示 | `endInterview`（L1302）、`saveInterviewees`（L626） |
| P1-01 | 原声上传失败只保留文字且用户不知情，无重试 | `uploadAudio` 失败分支仅在有 `liveText` 时 push 文本，`Blob` 未持久化；无 liveText 只弹一次 toast | 新增 `processAudioJob`：失败时保留 `Blob` 于 IndexedDB（`familyvault_interview_audio/pending_audio`），消息标记 `audioStatus: 'failed'` 并显示「原声未上传，已保留在本机」+「重试上传原声」；新增 `retryAudio` 支持当前采访与历史会话重试，成功后更新消息、清理暂存、写回历史并同步完成页状态 | `processAudioJob`（L1010）、`retryAudio`（L1112）、`client/src/utils/interviewDraft.js` |
| P1-02 | 采访中途退出无草稿保护 | 中间状态不落盘；`onUnmounted` 仅清理计时器 | 新增 `interviewDraft.js`：草稿写入 `localStorage`（`LOCAL_ONLY` 中的 `interview_draft`，不参与云端同步），含 `familyId/ownerUserId/updatedAt`；通过 `watch([messages,totalDuration,pendingJobs])` 自动保存；重进页面时 `loadDraftCandidate()` 展示「发现一段未完成的采访」banner，可继续或丢弃；丢弃时同时清理该作用域 IndexedDB 原声 | `persistDraft`（L630）、`loadDraftCandidate`（L653）、`resumeDraft`（L1532）、`discardDraft`（L1566）、`client/src/utils/interviewDraft.js` |
| P2-01 | 录音时长重置导致累计时长不准 | `recordingDuration` 为当前段倒计时，结束即归零；保存会话使用该值；`audioRecorder.stop()` 覆盖 `onstop` 导致计时器/音频流不释放，`start()` 也未清旧计时器 | `totalDuration` 独立累计每段 `record.duration`（`Math.max(elapsed, recorder.duration)`）；`recorder.start()` 先清理旧计时器/旧流，`stop()` 在 `onstop` 内计算时长并 `stopTimer()/stopStream()`；保存会话使用 `totalDuration` | `stopRecording`（L1216）、`client/src/utils/recorder.js` |

### 修复要求逐条对应

1. 结束采访前处理未完成任务：`endInterview` 停止录音 → 等待 `activeTask` → 循环排空 → 等待 `aiThinking`。
2. 保存失败保留数据：失败时不重置 `messages`、`selectedInterviewee`、`totalDuration`、`currentSessionId`。
3. 保存失败不显示成功：不设置 `finishedInfo`，不显示完成页，提示改为失败文案。
4. 保存失败不增加次数：`sessions_count` 仅在会话写入成功后递增；`saveInterviewees()` 失败时回滚。
5. 防止重复提交：`ending` 守卫阻止重入；`endInterview` 按 `currentSessionId` 查找已存在会话，重试/双击只更新同一记录。
6. 原声上传失败支持重试：消息内按钮 + 历史详情内按钮 + 完成页待上传提示。
7. 不静默丢弃原始录音：停止录音后先把原声写入 IndexedDB，再发起上传；失败时消息标记 `audioStatus: 'failed'` 并提示。内存 `jobRecords` 仅作加速，刷新后按 `jobId` 从 IndexedDB 恢复。
8. 区分本地保存与服务器同步：完成页区分「已保存到本机（HH:MM）」与「正在同步 / 已同步到家庭 / 同步失败，仅保存在本机」；`storage.subscribe` 驱动状态，「重试同步」调用 `storage.flushPending()`。
9. 草稿保护：`interview_draft` + IndexedDB 待上传原声，跨刷新、跨页面卸载保留。
10. 累计时长：`totalDuration` 累加每段时长；`recorder.stop()` 修复计时器叠加与流未释放。
11. 用户/家庭/会话隔离：草稿记录 `familyId`、`ownerUserId`，`draftMatchesScope` 严格校验；原声 IndexedDB key 为 `${familyId}:${userId||'anon'}:${jobId}`；`persistDraft`/`retryAudio` 仅在当前作用域内读写；`e2e` 测试 4 验证切号/切家庭后无残留。

---

## 2. 修复文件清单

- `client/src/pages/InterviewPage.vue`：结束/录音/上传/转写链路、草稿提示、完成页保存状态、历史详情回放与重试、样式。
- `client/src/utils/interviewDraft.js`（新增）：草稿读写与作用域校验、IndexedDB 待上传原声暂存。
- `client/src/utils/recorder.js`：录音计时器与音频流释放、分段时长计算。
- `client/src/utils/storage.js`：`LOCAL_ONLY` 增加 `interview_draft`；`STORAGE_KEYS` 增加 `INTERVIEW_DRAFT`。
- `e2e/interview-reliability-r51.test.mjs`（新增）：真实服务端 + 真实浏览器的端到端业务测试（4 项）。
- `docs/ai-collaboration/evidence/R51_2_interview_e2e.log`：本次端到端测试日志。
- `docs/ai-collaboration/STAGE51_2_INTERVIEW_RELIABILITY_REPORT.md`：本报告。

---

## 3. 验收证据（真实业务测试）

运行方式（修复工作区）：

```bash
E2E_BROWSER_PATH="<chrome-headless-shell 路径>" node --test e2e/interview-reliability-r51.test.mjs
```

测试环境：`startServer(0)` 真实服务端（`NODE_ENV=production`、独立临时 `DATABASE_PATH`/`UPLOAD_DIR`/`MEDIA_BACKUP_DIR`）、真实 Chromium headless（`--use-fake-device-for-media-stream --use-fake-ui-for-media-stream` 生成真实 MediaRecorder 录音流）、隔离注册的新账号（邀请码 `INTERVIEW51`）。未配置 `WHISPER_API_URL` 与 AI Key，转写与 AI 走向与生产 demo 模式一致。

最近一次运行结果（日志见 `docs/ai-collaboration/evidence/R51_2_interview_e2e.log`）：

```
ok 1 - P0-01 + P2-01：三段录音采访，最后一段上传/转写中点击结束 → 最后一段保留、时长累计正确、刷新后三段原声可回放
ok 2 - P0-02：本地保存失败不显示成功、不清空、不增加次数；重试/双击不重复创建记录
ok 3 - P1-01 + P1-02：原声上传失败保留本机并可重试；刷新后草稿与待上传原声可恢复
ok 4 - 隔离：切换账号/家庭后，采访记录与草稿不串家庭
# tests 4
# pass 4
# fail 0
```

各测试的关键断言：

1. **P0-01 + P2-01（三段采访）**：录前两段后，用 `page.route` 将 `/api/upload/audio` 延迟 1800ms；第三段点击停止后、转写指示可见时点击「结束」。断言：本地 `interview_sessions` 仅 1 条；`audioMsgs.length === 3`；第 3 段 `audioUrl` 非空且 `audioStatus === 'done'`；`sumDur >= 6` 且 `session.duration === sumDur`；`interviewees[0].sessions_count === 1`；完成页 `.finish-meta` 显示 `聊了 mm:ss`；`.finish-save` 含「已保存到本机」。刷新后进入「采访记录」详情，`.session-detail audio` ≥ 3，逐个 `fetch` 三个原声地址均返回 200（回放验证）。
2. **P0-02（存储失败）**：页面内替换 `Storage.prototype.setItem`，对含 `interview_sessions` 的键抛 `QuotaExceededError`。点击结束：`.save-error-bar` 出现；`.finish-section` 数为 0；用户消息仍保留；`sessions.length === 0`；`sessions_count === 0`。连续点击结束按钮两次仍无完成页、无记录、无计数。恢复 `setItem` 后连续点击「重试保存」两次：仅 1 条会话、次数为 1。
3. **P1-01 + P1-02（原声失败恢复与草稿）**：拦截 `/api/upload/audio` 返回 500。断言：用户消息保留且文本含「原声待上传」；`.audio-retry-btn` 出现；IndexedDB `pending_audio` 至少 1 个键；本地存在 `interview_draft`。刷新页面：`.draft-banner` 出现且含被访者姓名；点击「继续这段采访」后 `.audio-retry-btn` 仍在、消息数仍为 1。放开上传并点击重试：`.voice-audio` 出现、`.audio-retry-btn` 消失、IndexedDB 待上传键清空。结束采访后无 `.finish-pending`，会话中无 `audioStatus === 'failed'` 的消息，首条用户消息不再含「原声待上传」。
4. **隔离**：注册 A、B 两个不同家庭账号。A 完成一次采访并再开一段未完成草稿；退出登录切换 B 后，采访页无 `.draft-banner`，历史记录为空；B 的本地存储（`familyvault_s_<B familyId>_*` 与 `familyvault_u_*`）不含 A 的会话 id、无 `_interview_draft` 键、无 `"interview_draft"` 内容。

---

## 4. 自动化测试与构建结果（修复工作区）

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 根目录测试 | `npm test` | 37 pass / 0 fail |
| 客户端测试 | `node --test client/tests/*.test.mjs` | 104 pass / 0 fail |
| 服务端测试 | `node --test server/tests/*.test.mjs` | 478 项：476 pass / 2 skipped / 0 fail |
| 构建 | `npm run build` | 成功 |
| 构建校验 | `node scripts/verify-client-build.mjs` | `ok: true, errors: 0`（precacheCount 78） |
| R51.2 端到端 | `node --test e2e/interview-reliability-r51.test.mjs` | 4 pass / 0 fail |

主工作区 `feat/yingqin-ui-integration` 的 CI Run 219（id `52681565019`，head `0617796`）：`completed / success`，20 个 job 中 19 success、1 skipped（`android-api24-emulator` 按设计跳过），无真实失败需修复。

修复分支已推送并新建 **PR #8**（`fix/interview-data-reliability` → `feat/yingqin-ui-integration`，状态 open，**未合并**）用于复核与触发 CI。修复提交 `a7d3a52` 的 CI Run **52684298202**：`completed / success`，19 个 job 中 18 success、1 skipped（`android-api24-emulator` 按设计跳过）、0 failure。

---

## 5. 边界与未决事项

1. **产品基线文件未收到**：任务提到的 `Yingqin-Product-Baseline-v1.0.md` 未出现在工作区、仓库、桌面、下载、文档目录；Agent Mail 返回 `not_bound`（邮箱未开通），无法获取附件。`docs/product/PRODUCT_BASELINE_V1.0.md` 尚未建立——为避免编造产品负责人内容，未使用任何替代文本。请重新提供该文件，收到后逐字落盘，不改变定位、功能与布局决策。
2. **首页最终视觉效果**：Muse 首页源码级移植方向已获技术负责人认可，最终视觉仍等待产品负责人确认；本轮未改动首页与 Muse 设计。
3. **AI 转写为 demo 模式**：测试环境未配置 `WHISPER_API_URL`，真实转写质量未在本次验证范围内；上传失败、慢上传、延迟转写的路径已用拦截与延迟模拟覆盖。
4. **跨标签页并发编辑**：草稿以「最后写入覆盖」方式保存，未实现多标签页冲突合并（当前单页采访场景不受影响）。
5. **R51.1 相册数据层**：属于上一轮已合并至 `feat/yingqin-ui-integration` 的范围，本轮未改动、未补充专项业务测试。
6. **PR 与 CI**：`ci.yml` 仅在 `push main` 与 `pull_request` 触发，因此通过新建 PR #8（base `feat/yingqin-ui-integration`）触发 CI；PR 未合并、不改 `main`，是否合并由技术负责人决定。
