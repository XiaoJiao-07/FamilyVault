# M01 研发接管、采访可靠性收尾及 R52 准备报告

执行方：Muse。基线：PR #8 head `dec8585`（base PR #7 `0617796`）。分支 `muse/interview-reliability-final`，Draft PR 待建，不合并、不部署、不改 main。

## 1. 独立复核结论（R51.3）

原声持久化、IndexedDB 失败处理、上传重试、采访保存、关闭页面保护、真实回放、账号/家庭隔离均已有实现与 e2e 证据（R51.2 4 项、R51.3 11 项保留未删）。遗留问题确认存在：`applyTextOnly()` 先改状态、删内存记录并 `await removePendingAudio()` 清理原声缓存，最后才 `persistDraft()` 且不检查返回值，失败仍提示「已仅保留文字，原声已丢弃」；结束采访与路由离开路径循环调用后不检查失败、继续退出/完成。

## 2. 修复

- `client/src/utils/interviewDraft.js` 新增「仅保留文字」事务：构建待保存候选（目标消息转 text_only、移除对应待处理任务）→ 先持久化并检查结果 → 成功后才提交内存状态并清理原声缓存；失败保留原声与原始状态；已应用时幂等，不重复持久化/清理。
- 批量事务逐段执行、首失败即停：已成功段保持仅文字，失败段与后续段原声保留。
- `client/src/pages/InterviewPage.vue` 三条路径共用同一事务：单独某段仅保留文字、结束采访仅保留文字并结束、离开页面仅保留文字并离开；任一失败明确提示、留在本页、不显示完成。同一段原声加防重复锁。上传/转写/录音进行中离开页面先拦截等待，避免中断任务丢弃仅内存原声。
- `persistDraft` 支持传入候选快照持久化，不再必须先改内存状态。

## 3. 新增测试

`client/tests/interview-text-only-m01.test.mjs` 6 项：写入失败不提交不清理、失败后原声可恢复、成功顺序与缓存清理、多段部分失败、退出路径失败返回、重试幂等不重复。本地结果 6/6 pass；client 全量 110/110（原 104 + 6）；根 `npm test` 37/37；`npm run build` 成功，`verify-client-build` ok。
本地 Playwright Chromium 下载失败，R51.2/R51.3 e2e 本地未验证，靠本 PR 的 GitHub Actions 补验（CI 含 client 全量测试与构建；采访 e2e 未纳入 CI 工作流，仍为未验证项，不得标为通过）。

## 4. CI Run 223 / iOS 取消

仓库报告已记录 Run 221/222 同类取消原因为 GitHub 托管 macOS arm64 运行器未分配（`The job was not acquired by Runner of type hosted`）与运行级 Internal server error，非代码/断言失败。本执行环境无 Actions 读取工具，Run 223 本身未独立核实，标未验证；补验方式为本 Draft PR 触发的完整 CI，不降低门槛、不改跳过条件。

## 5. 产品基线文档

`Yingqin-Product-Baseline-v1.0.md`、`Yingqin-Project-Plan-v1.0.md` 原文仍未送达（ChatGPT library 链接无法提取），未编造入库，`muse/product-governance-v1` 未建。待产品负责人直接上传两文件后逐字入库。

## 6. R52 前期调研（只调研，未开发）

页面映射以 `docs/design/YINGQIN_COMPONENT_MAPPING.md` 为基线：桌面共享相册/相册详情/照片预览/批量上传与手机首页/相册/详情/上传均已有真实 API 实现（`client/prototype/` 11 页 16 组件），R52 以视觉对齐 Muse 稿为主。工作量评估（人日，含自测不含验收返工）：桌面相册 1、详情 1、预览 1、批量上传 1；手机首页 1、相册 0.5、详情 0.5、预览/上传 1；AI 采访入口与现有采访页对齐（不改导航、不重设计已确认首页）1.5；视觉对比截图补拍与偏差修复 1。合计约 9.5 人日。AI 采访独立设计原型：现有采访页为真实业务页，独立 HTML 原型未单独产出，待产品负责人确认是否需要后再做，不擅自改导航布局。

## 7. M01 补修：P1 退出保护遗漏（ChatGPT 独立复核）

根因：旧 `unsafeAudioCount` 同时统计未可靠保存消息与额外 `pendingJobs`，但退出处理仅用 `unsafeAudioMessages`（`audioStatus==='failed'` 且非 IndexedDB）执行 `runTextOnlyBatch`。复现场景 message `done/memory/audioRecordSaved=false` + pendingJob `uploaded_pending_save/memory` 时 count=1、处理目标=0、路由允许离开，已上传原声的关联记录未保存却被放行。

修复：`interviewDraft.js` 新增 `collectAudioRisks`（消息 + pendingJobs + 内存记录合并去重，覆盖 failed/uploading/uploaded_pending_save/memory-only/未关联 pendingJob）与 `resolveAudioExit`（统一退出决策）。计数、结束采访、路由离开、单段仅保留文字共用同一数据源。已上传的先重试保存媒体引用（不重复上传、不当文字丢弃），失败阻止退出；未上传的须用户明确确认才仅保留文字（先持久化再删原声）；无消息关联/上传进行中阻止退出并给恢复提示；处理后用同一函数复检，仍有风险不得退出。单段「仅保留文字」遇到已上传原声改为重试保存记录。`retryAudio/finalizeCurrentUpload` 补齐无内存记录时仅凭消息媒体引用补保存的空值保护。

测试：`interview-text-only-m01.test.mjs` 在原 6 项基础上新增 10 项（复现场景、消息集合为空、上传成功草稿写失败、未关联 job、多状态并存、保存引用成功放行、持久化失败阻止、不重复上传、数量一致性、结束/离开一致），覆盖实际风险识别与退出决策。本地 16/16、client 全量 120/120、根 `npm test` 37/37、构建与 `verify-client-build` 通过。本地 Playwright Chromium 下载失败，浏览器 e2e 本地未验证；已把 `e2e/interview-reliability-r51.test.mjs` 与 `e2e/interview-audio-durability-r513.test.mjs` 纳入 CI `build-and-smoke` job（复用已安装 Playwright Chromium 与已构建 dist），由本 PR 的 GitHub Actions 补验，不降低门槛。

CI 接入阻塞：本地已准备 `.github/workflows/ci.yml` 补丁（在 `build-and-smoke` 的 Playwright Chromium 安装与前端构建之后新增两步：`node --test e2e/interview-reliability-r51.test.mjs`、`node --test e2e/interview-audio-durability-r513.test.mjs`），但 GitHub App 集成对 workflow 文件无写权限，`push_files` 与 contents API 均返回 403 `Resource not accessible by integration`，补丁未能推送。需仓库所有者给 Muse GitHub App 开通 Workflows 写权限，或由有权限的执行方把上述两步合入 ci.yml；在此之前两套采访 e2e 仍未纳入 CI、不得标为通过。业务代码补修已推送至 PR #9。
