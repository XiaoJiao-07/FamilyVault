# FamilyVault R48 平台兼容性说明

> 严格区分「构建通过」「模拟器运行通过」「真实浏览器通过」「真实设备通过」。模拟器与 Playwright 结果不得冒充真实设备验收；API24 构建通过不得冒充运行时通过。

## 1. 服务端运行时

| 平台/运行时 | 状态 | 证据 |
|---|---|---|
| Node.js 24（生产 Docker / `.nvmrc`） | **已验证** | CI Run 207 `node-runtime-compat (Node 24)`、`build-and-smoke`、`docker-deploy-acceptance`（容器内 v24.24.0）；本机 v24.20.0 全量 433/431 pass/2 skipped |
| Node.js 26 | **已验证兼容（不切换生产镜像）** | CI Run 207 `node-runtime-compat (Node 26)` success |
| Windows NTFS | **已验证** | CI Run 207 `windows-ntfs-recovery` + 本机全量；`lstat().ino` 精度舍入问题已在 R47 修复 |
| Linux / Docker（非 root 10001:10001） | **已验证** | CI Run 207 `docker-deploy-acceptance` 19 步 PASS（镜像 92MB，35 类故障注入） |
| macOS（服务端） | **未验证服务端运行** | CI 仅 macOS 浏览器/iOS 作业；生产推荐 Linux 容器 |

## 2. Android

| 版本/形态 | 构建 | 模拟器运行 | 实体真机 | 备注 |
|---|---|---|---|---|
| API 26（Android 8.0，WebView 69） | 通过 | **通过（22/22 + Cookie 4/4）** | 未验证 | `vite build.target=['chrome69']` + polyfill；镜像自身 SystemUI 崩溃弹窗由服务绑定状态机处理，脚本不禁用/不强停 SystemUI；WebView 69 `getCookie` 排除 SameSite Cookie（平台限制，已有组合证据链） |
| API 34（Android 14） | 通过 | **通过（22/22 + Cookie 4/4）** | 未验证 | 原生测试桥在首个 WebView 文档前注册，首屏 `hasBridge=true` |
| API 36（Android 16） | 通过 | **通过（22/22 + Cookie 4/4）** | 未验证 | 同上 |
| **API 24（Android 7.0）** | **构建可行性通过（独立工作树 `assembleDebug` exit=0，APK minSdk=24）** | **未执行**（`runtimeVerification.status=not-run`、`passed=false`） | 未验证 | Capacitor 9 官方下限 API 26；`android-api24-emulator` 按设计 skipped |

工具链：`@capacitor/android 9.2.0`、`AGP 9.4.1`、`Gradle Wrapper 9.8.2`（含官方 `distributionSha256Sum`）、JDK 21、SDK Platform 37.x / Build-Tools 37.0.0；`minSdk=26`、`compileSdk/targetSdk=37`；权限仅 `INTERNET`、`MODIFY_AUDIO_SETTINGS`、`RECORD_AUDIO`、`DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`。

## 3. iOS

| 形态 | 状态 | 证据 |
|---|---|---|
| iOS 26.5 模拟器（iPhone 17，WKWebView） | **通过**（37 项检查；远程 HTTPS `server.url` 隔离等价来源；`requestLifecycle` 29/29） | Run 207 `ios-cookie-webview-acceptance`、`art-18128822396/ios-acceptance-result.json` |
| iOS 16 运行时 | **未验证**（`runtime-unavailable-on-runner`；仅 `deploymentTarget=16.0` 声明） | `ios-runtime-compatibility.json` |
| 真实 iPhone | **未验证**（`physicalDevice.verified=false`） | `ios-webview-evidence.json` |
| `capacitor://localhost`（`bundledLocalMode`） | **未验证**（`tested=false, verified=false`） | `ios-webview-evidence.json` |
| App Store Archive / 分发签名 / Provisioning Profile | **未执行/未配置** | `xcodebuild-controlRelease.log` 仅模拟器 "Sign to Run Locally" |

Bundle ID `com.familyvault.app`；`MARKETING_VERSION=1.0`、`CURRENT_PROJECT_VERSION=1`；`Info.plist` 缺少 `NSMicrophoneUsageDescription`（上架阻断，见 `KNOWN_ISSUES_R48.md` KI-48-1）。

## 4. Web / 桌面浏览器

| 浏览器/引擎 | 状态 | 证据 |
|---|---|---|
| Chromium（Windows / macOS） | **通过**（跨平台 Cookie/多标签/CSRF 各 5/5；本机 Edge Chromium 27/27 + 桌面 1440×900 5/5） | Run 207 两个 Chromium Job、`local-e2e-*.log`、`local-desktop-check.log` |
| Playwright WebKit（macOS） | **通过 5/5**（≠ 原生 Safari 真机验收） | Run 207 `browser-cookie-cross-platform (macos-latest / webkit)` |
| Android WebView 69（API 26） | **通过**（见上） | Run 207 `android-cookie-webview-acceptance (API 26)` |
| iOS WKWebView（iOS 26.5 模拟器） | **通过**（见上） | Run 207 `ios-cookie-webview-acceptance` |
| 原生 Safari 真机 / Firefox / 旧版 Edge | **未验证** | 无对应真机或引擎执行 |

静态资源与缓存策略：`index.html` `no-cache, no-store, must-revalidate`；带 hash 资源 `public, max-age=31536000, immutable`；`/api/health` 与媒体响应 `no-store`；PWA precache 78 条目、`sw-polyfill.js` 补齐 `Promise.allSettled`。

## 5. 认证模式与数据兼容

- 生产默认 `AUTH_TRANSPORT=bearer`；`cookie`/`both` 仅在隔离验收与 CI 验证，生产未启用（compose 未透传该变量，且需 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true` 门禁）。
- Schema v3 支持 v1/v2 增量自动升级与重复启动幂等；拒绝降级；不支持直接 Schema 降级回滚，按同时间点快照恢复（见 `BACKUP_RECOVERY_AND_ROLLBACK_R48.md`）。
