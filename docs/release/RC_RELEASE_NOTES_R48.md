# FamilyVault · 家史馆 — Release Candidate 版本说明（R48）

> 候选版本口径：**`v1.0.0-rc.1`**（发布准备阶段命名，未在仓库打 git tag、未合并 PR #2、未修改 `main`、未部署生产）。
> 本说明依据 2026-12-29 的真实代码、PR #2 状态与 CI Run 207 产物编写；所有未执行项均明确标注，不以构建通过替代运行通过，不以模拟器结果替代真实设备结果。

## 1. 版本与代码基线核对

| 项目 | 真实值 | 证据 |
|---|---|---|
| 基础分支 `main` | `bee2855532c630ecfc8e071cfac48dffe76e1e4c`（未修改） | GitHub API `GET /repos/XiaoJiao-07/FamilyVault/pulls/2` |
| 目标分支 | `fix/family-switch-data-leak` | 本工作区 `git branch --show-current` |
| PR #2 状态 | `open`、`merged=false`、`mergeable=true`、`mergeable_state=unstable`；241 文件、+78237/−3351、196 commits | `r48-evidence/pr2.json`（`unstable` 源于纯文档提交的 Run 208/209 iOS arm64 runner 容量取消） |
| R47 最终安全审计报告 | `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R47.md`，提交 `23af108` → `b3d6733`（383 行，十项齐全；历史报告全部保留） | `git log`、`git diff --stat ef409ef..b3d6733` |
| **最后一次完整通过 CI 的代码 HEAD** | **`ef409ef`**（`ci(matrix): macOS Chromium 分流至 macos-15-intel`） | [Run 207](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52483290111) `completed/success`：18 success + 1 按设计 skipped（API24 模拟器），08:37:53Z–08:48:13Z |
| R47 结束时 HEAD | `b3d6733` | 与 `ef409ef` 差值：`git diff --name-status ef409ef..b3d6733` = **仅 `A docs/security/FINAL_RELEASE_SECURITY_AUDIT_R47.md`（+383 行）** |
| **结论：两者之间是否只有文档变化** | **是，仅 1 个 Markdown 报告文件变化，零运行时代码/CI/脚本差异** | `git diff --stat ef409ef..b3d6733` |
| 纯文档提交触发的 CI | [Run 208](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52485155752)（`23af108`）、[Run 209](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52487732020)（`b3d6733`）：均 17 success + 1 cancelled（`ios-cookie-webview-acceptance` 托管 arm64 runner 排队 15 分钟未获 runner）+ 1 skipped；无测试失败 | `r47-evidence/run208-jobs-final.json`、`run209-jobs-final.json` |
| R48 阶段变更性质 | **文档与发布验收证据**；未改认证模式、未改 SQLite/sql.js 架构、未引入 Redis、未改 CI 门禁、未删测试 | `docs/release/` 与本次修改清单 |
| **R48 主体 HEAD 完整 CI** | **`8d9e070`** → [Run 210](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52495530797) `completed/success`（18 success + 1 按设计 skipped，09:54:29Z–10:12:24Z）；与 `ef409ef` 之间仅文档变化 | `r48-evidence/run210-jobs-final.json`、`art-ios-210/ios-acceptance-result.json` |
| **R48 最终 HEAD 与 CI** | **`b184d5a`**（仅补记 Run 210 证据的 3 个 Markdown，与 `ef409ef` 之间零运行时代码/CI/脚本差异）；[Run 211](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52498762656) 首次 `completed/failure`（14 success + 2 failure + 2 cancelled + 1 skipped），同 HEAD 原运行重跑 `completed/failure`（17 success + 1 cancelled iOS arm64 容量 + 1 skipped，两项失败未复现）；**不作为全绿基线，权威全绿为 Run 207/Run 210** | `r48-evidence/run211-jobs-final.json`、`run211-win-ntfs.log`、`run211-api34.log`、`run211-rerun-jobs.json`、`run211-rerun-api34.log`；详见 `RELEASE_READINESS_R48.md` §7.4 |

## 2. RC 功能清单（与当前真实代码一致）

### 2.1 已实现并具备实际验证证据

| 模块 | 能力 | 主要入口 | 验证状态 |
|---|---|---|---|
| 用户系统 | 注册（邀请码消耗 + 默认家庭同事务创建）、登录（bcrypt + HS256 JWT，失败限流 5 次/窗口）、退出（会话撤销 + Cookie 清除）、`/api/auth/me` 会话恢复、多标签页会话同步与 CSRF 轮换 | `server/src/routes/auth.js`、`client/src/pages/LoginPage.vue`、`client/src/utils/sessionSync.js` | 真实执行（服务端单测、Staging、Docker、真实浏览器、Android/iOS 模拟器） |
| 认证传输 | 默认 `bearer`；`cookie`/`both` 双轨（生产启用需 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true` + HTTPS）；`__Host-` Secure Cookie + CSRF 双提交 | `server/src/config/authTransport.js`、`docker-compose.yml` 未透传该变量 | 默认 bearer 直接生效；cookie/both 已在隔离验收与 CI 验证，生产保持 bearer |
| 家庭系统 | 注册自动创建独立家庭、邀请码加入（归档旧 membership 与数据，不删除旧家庭数据）、归档恢复、owner 继任、邀请码轮换/生成、家庭改名（owner）、家庭数据强隔离（`expectedFamilyId` + `baseVersion`） | `server/src/routes/family.js`、`client/src/utils/familySwitch.js`、`client/src/pages/HomePage.vue` | 加入/切换/归档/隔离真实执行；`/api/family/invite/rotate` 与 `PUT /api/family` 仅静态审查（见已知问题） |
| 数据系统 | 按 `family_id` 的 KV 数据读写（`PUT /api/data/:key`）、版本冲突保护、客户端离线队列与刷新/断网恢复、数据库持久化故障 fail-closed 与 `.bak` 自动恢复 | `server/src/routes/data.js`、`server/src/models/database.js` | 真实执行（E2E、Staging、升级演练、持久化故障注入） |
| 媒体系统 | 图片/音频上传（扩展名+MIME+魔数三重校验、100MB 上限）、签名下载（绑定会话+家庭+1h TTL）、`/integrity`、`/manifest`、`/backup`、`/restore`、物理删除、缓存 `no-store` | `server/src/routes/upload.js`、`client/src/utils/media.js` | 真实执行（Docker、Staging、Android/iOS 模拟器、浏览器 E2E） |
| 产品页面 | 15 个前端路由：首页、AI 采访、家族图谱、记忆地图、时光胶囊、传家宝、家族年轮、故事记录、地点、搜索、档案、关于、欢迎、登录、隔离阻断 | `client/src/router/index.js`、`client/src/pages/` | 构建与 PWA 校验通过；核心路径真实浏览器执行；部分页面仅构建/静态覆盖 |
| 持久化与部署 | SQLite/sql.js 单实例进程级互斥锁、Schema v3 幂等增量迁移、Docker 非 root（10001:10001）单容器、命名卷、健康检查、`/api/health` 持久化状态 | `server/src/utils/singleInstanceLock.js`、`Dockerfile`、`docker-compose.yml` | 真实执行（CI Docker / Windows NTFS / Staging / 升级演练） |
| 三端壳 | Android（Capacitor 9，minSdk 26 / targetSdk 37）、iOS（Capacitor 9，deploymentTarget 16.0）、PWA（Workbox precache 78 条，Vite 构建 `target: chrome69`） | `client/android/`、`client/ios/`、`client/vite.config.js` | Android 模拟器 API26/34/36 + iOS 26.5 模拟器 + 浏览器 E2E；真机未验证 |

### 2.2 明确未实现 / 产品边界

- **无独立「创建第二个家庭」与「退出家庭」接口**：注册自动建默认家庭；切换归属通过 `/api/family/join` 实现（旧 membership 归档，可 `/api/family/archives/:id/restore` 恢复）。
- **无独立业务数据删除接口**：`PUT /api/data/:key` 覆盖写；媒体文件有 `DELETE /api/upload/:filename`。
- **端到端加密、方言识别**：未实现（`README.md` 诚实版状态表已列 ❌）。
- **生产签名、Apple 分发证书/Provisioning Profile、线上监控告警系统**：尚未配置（见 `KNOWN_ISSUES_R48.md`）。

## 3. RC 已知问题摘要

完整清单见 [`KNOWN_ISSUES_R48.md`](KNOWN_ISSUES_R48.md)，关键项：

1. **发布阻断（高）**：iOS 缺少 `NSMicrophoneUsageDescription` 等隐私权限声明与 App Store 分发签名/Archive/Provisioning Profile；Android 缺少自有生产签名 keystore。
2. **未验证（高）**：iOS 16 运行时、真实 iPhone、`capacitor://localhost` 模式、Android/iOS 实体真机、Android API 24 运行时。
3. **观察项（中）**：OBS-46-5（Run 199 iOS 单次登录 POST 请求未完成，R47 多次复跑未复现，30 秒验收门槛保持不变）。
4. **平台限制（中）**：Android API 26 WebView 69 `getCookie` 排除 SameSite Cookie（已以原生 Cookie 存储+重启恢复+服务端会话证据链确认持久化）；API 26 镜像自身 SystemUI 崩溃弹窗（验收脚本已不禁用/不强停 SystemUI）。
5. **环境波动（低）**：GitHub 托管 macOS arm64 runner 容量排队导致 Run 203–206/208/209、Run 211 首次及重跑与 Run 212 的 iOS（及部分 WebKit）Job 被系统取消；Run 211 首次另有 Windows NTFS CIM `CreationDate` 缺失与 Android API34 PhotoPicker URI 0 字节两项瞬时失败（同 HEAD 重跑均未复现，如实保留且不标记为通过）；macOS Chromium 已分流至 `macos-15-intel`（测试/超时/断言不变）。
6. **文案一致性（低）**：`client/src/pages/LoginPage.vue` 仍显示「初始邀请码会打印在服务端启动日志中」，与当前「不写入日志」实现不符；R48 不扩大代码整改范围，列入下一阶段修复。

## 4. RC 退出条件与禁止事项

- **达标条件**：无未解决 P0/P1 安全问题（R47 已确认）；核心认证/隔离/媒体/单实例锁均经实测；最后代码 HEAD `ef409ef` 的完整 CI Run 207 全项通过；跳过与无法验证项均有明确说明与依据。
- **尚未达到正式上架条件**：生产签名、iOS 权限声明/Archive、真机验证、线上监控与运维值班配置完成前，不得合并 PR #2 至 `main`、不得打生产发布 tag、不得部署生产环境。
- **独立复核要求**：本次 RC 仅供 ChatGPT 独立复核；未经复核不得合并或部署。
