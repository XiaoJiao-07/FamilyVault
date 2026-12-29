# FamilyVault R48 已知问题与风险清单

> 口径：**已验证 / 仅静态检查 / 无法验证 / 已接受风险** 四类明确区分。无未解决 P0/P1 安全问题（R47 结论）；以下为发布准备与上架阶段的阻断项、未验证项、观察项与已接受风险。

## 1. 上架阻断项（高，需修复后才能正式发布）

| ID | 问题 | 证据 | 处理建议 |
|---|---|---|---|
| KI-48-1 | **iOS `Info.plist` 缺失隐私权限用途声明**（无 `NSMicrophoneUsageDescription` 等），而产品包含录音功能 | `client/ios/App/App/Info.plist` 静态审查；Android 已有 `RECORD_AUDIO` | 上架前补齐麦克风/相册等使用说明；在真机验证系统权限弹窗 |
| KI-48-2 | **iOS 无分发签名、Provisioning Profile 与 App Store Archive**；CI 仅 Xcode 26.6 模拟器 Debug/Release 构建（"Sign to Run Locally"） | `art-18128822396/logs/xcodebuild-controlRelease.log`、`client/ios/App/App.xcodeproj/project.pbxproj` | 配置 Apple Developer 账号、分发证书与 App Store Profile，执行 `xcodebuild archive` + TestFlight |
| KI-48-3 | **Android 无自有生产签名 keystore**；CI Release APK/AAB 仅使用构建期临时测试证书 | Run 207 `android-build-acceptance`、`docs/app-store/上架材料包.md` | 生成并安全保管生产 keystore（或 Play App Signing），不得以 CI 临时证书上架 |
| KI-48-4 | 线上监控告警与定时备份尚未部署 | 本报告 §5.2、`DEPLOYMENT_ENVIRONMENT_R48.md` §6 | 部署代理 HTTPS、定时离线备份与告警后再正式上线 |

## 2. 未验证项（高，不得冒充通过）

| ID | 事项 | 证据与边界 | 后续处理 |
|---|---|---|---|
| KI-48-5 | **iOS 16 运行时未验证** | `ios-acceptance-result.json`：`deploymentTarget=16.0`，runner 仅装 iOS 26.2/26.4/26.5，`ios16Status=runtime-unavailable-on-runner`、`ios16Verified=false` | 在具备 iOS 16 运行时的 macOS 补验；不提高最低部署版本掩盖 |
| KI-48-6 | **真实 iPhone 未验证** | `physicalDevice.verified=false`；仅 iOS 26.5 iPhone 17 模拟器通过 | 真机补验麦克风、音频焦点、厂商权限弹窗、弱网 |
| KI-48-7 | **`capacitor://localhost`（`bundledLocalMode`）未验证** | `sourceModes.bundledLocalMode.tested=false, verified=false`；仅服务端 Origin/CSRF 合同测试覆盖 | 若未来取消远程 `server.url`，须在 WKWebView 验证 `__Host-` Secure Cookie 可用性 |
| KI-48-8 | **Android/iOS 实体真机未验证** | CI 与本机仅 Android 模拟器 API26/34/36、iOS 26.5 模拟器 | 真机补验硬件麦克风、ROM 权限弹窗、弱网与文件选择器 |
| KI-48-9 | **Android API 24 仅构建可行性验证** | `api24-feasibility.json`：`buildVerification.passed=true`、`runtimeVerification.status=not-run/passed=false`；Capacitor 9 官方下限 API 26 | 不冒充运行时通过；如需 API 24 需另行立项评估降级 Capacitor 主版本 |

## 3. 未执行专项 / 产品边界（中）

| ID | 事项 | 状态 | 建议 |
|---|---|---|---|
| KI-48-10 | `/api/family/invite/rotate`、`PUT /api/family` 非 owner 403 的 HTTP 自动化断言 | **仅静态代码审查，未实际执行** | 补充专项测试用例 |
| KI-48-11 | 前端密码错误提示 UI 断言 | API 层限流与 401 已实测；UI 文案仅静态审查 | 补充 UI 断言 |
| KI-48-12 | 无独立「创建第二个家庭」「退出家庭」接口 | 产品边界；等价能力为注册自动建家庭、`/api/family/join` 归档切换、`/api/family/archives/:id/restore` 恢复 | 由产品决策是否立项 |
| KI-48-13 | 无独立业务数据删除接口 | 产品边界；`PUT /api/data/:key` 覆盖写；媒体有 `DELETE /api/upload/:filename` | 由产品决策是否立项 |
| KI-48-14 | `client/src/pages/LoginPage.vue` 仍显示「初始邀请码会打印在服务端启动日志中」 | 与当前「不写入日志」实现不符（静态审查发现）；R48 不扩大代码整改范围 | 下一阶段修正文案 |

## 4. 观察项与平台限制（中）

| ID | 事项 | 证据 | 建议 |
|---|---|---|---|
| KI-48-15 | **OBS-46-5**：Run 199 曾出现 1 次 iOS 登录 `POST /api/auth/login` 到达请求头阶段但未完成响应 | Run 199 日志 05:52:49.031Z 后 65s+ 无 `status`/`finish`；R47 Run 203/204/205/207（29/29 finished）与本机均未复现 | 保留 30 秒验收门槛，不延长超时；部署 §5.2 代理脱敏 `$request_time` 监控与 `[req-diag]` 定位能力 |
| KI-48-16 | Android API 26 WebView 69 `getCookie` 排除 SameSite Cookie | 已以原生 Cookie 存储证据 + 重启恢复 + 服务端会话校验组合证据链确认持久化；`gate.ok=true` | 持续记录平台限制，不降低验收门槛 |
| KI-48-17 | Android API 26 模拟器镜像自身在权限弹窗期间 `com.android.systemui` 崩溃重启 | R47 起验收脚本已无 `disableSystemUi`/`pm disable-user`/`pm enable`，logcat `Force stopping com.android.systemui` 0 次，由服务绑定状态机确认恢复 | 保持当前状态机，不强停 SystemUI |

## 5. 已正式接受的风险（沿用 R47 依据）

| ID | 风险 | 接受依据 |
|---|---|---|
| KI-48-18 | 7 项 `plist` 工具链 High（`GHSA-rwwr-mcmf-whxp`） | 仅构建/开发机工具链，不进入生产依赖闭包与运行时产物；上游 `^3.x` 约束，5.x 为不兼容 ESM 主版本；`GATE_RESULT ok=true`（server 生产依赖 0 critical/high） |
| KI-48-19 | 测试夹具 localhost `rejectUnauthorized:false` | 仅隔离 HTTPS 测试证书使用，生产要求 HTTPS 与有效证书，不进入生产配置 |
| KI-48-20 | Playwright WebKit ≠ 原生 Safari 真机 | 已如实标注，不作为 Safari 真机验收 |

## 6. 环境波动（低，非代码/测试缺陷）

| ID | 事项 | 证据 |
|---|---|---|
| KI-48-21 | GitHub 托管 macOS arm64 runner 容量排队 15 分钟导致 Run 203–206、Run 208/209、[Run 211](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52498762656) 首次及重跑、[Run 212](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52504826622) 的 iOS（及部分 WebKit）Job 被系统自动取消 | 已将 macOS Chromium 分流至 `macos-15-intel`（测试/超时/断言不变，arm64 形态已在 Run 202 通过）；iOS Job 需保持 Xcode arm64；权威完整代码 CI 证据为 Run 207（`ef409ef`）与 Run 210（R48 主体 HEAD `8d9e070`）均 `completed/success`；Run 211 重跑 17 success + 1 cancelled + 1 skipped，Run 212 16 success + 2 cancelled + 1 skipped（0 failure） |
| KI-48-22 | Run 211 首次出现两项瞬时失败：Windows NTFS `staging-process-safety.test.mjs` 的 `os-probe-unavailable`（CIM `Win32_Process.CreationDate` 缺失，fail-closed 拒绝发信号）；Android API34 `media-upload-image` 原生回调文件大小 `0 vs 70`（PhotoPicker/MediaStore URI 竞态，后续 14 项前置中断） | `r48-evidence/run211-win-ntfs.log`、`run211-api34.log`；同 HEAD `b184d5a` 原运行重跑 17 success + 1 cancelled + 1 skipped，两项均通过（API34 `22/22 pass`，`ACCEPTANCE_GATE_RESULT.ok=true`），本机 Windows Node 24 `staging-process-safety.test.mjs` 8/8 pass（`local-staging-process-safety-r48.log`）；`8d9e070..b184d5a` 仅 3 个 Markdown 差异，未修改测试/超时/门禁；首次失败如实保留，不标记为通过，权威全绿基线仍为 Run 207/Run 210 |
