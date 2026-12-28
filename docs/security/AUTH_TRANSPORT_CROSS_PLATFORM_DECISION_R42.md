# FamilyVault 第四十二阶段：iOS 认证兼容性验收与跨平台认证模式决策报告

执行分支：`fix/family-switch-data-leak`；基线 HEAD：`a693a7f92560a2b1ff2fd1801a6aadef1e3bf134`（第四十一阶段最终提交）；代码最终提交：`c9bc22e4fa2011f1e1623263ae1bde42be57f9cd`（本报告文档随后单独提交，不改变代码与 CI 验收结果；全量 CI 对应代码提交 `c9bc22e`，PR #2 最新提交与交付评论为准）。  
iOS 模拟器验收实测结论：**通过（37/37 断言）**（详见 §4）。
范围：iOS 工程与技术现状审查、最小 iOS 工程接入、iOS WKWebView Cookie 生命周期真实验收（模拟器）、iOS 安全边界、跨平台回归、认证模式决策。  
严格限制遵守：未修改 `main`、未合并 PR #2、未部署生产、未启用生产 Cookie 模式（`AUTH_TRANSPORT` 仍默认 `bearer`，`AUTH_COOKIE_ROLLOUT_ACCEPTED` 未开启）、未操作真实家庭数据/备份/数据卷、未更换 SQLite/sql.js、未引入 Redis、未删除或放宽原有测试与安全要求、未把任何验收桥接接口带入正式构建或 Release。  
真实结果边界：iOS 验收在 GitHub Actions `macos-latest` + Xcode + iOS Simulator 上真实执行；**iOS 真机未验证**（CI 无可用真机设备，未以模拟器结果冒充真机结果）。Playwright WebKit 不等同原生 Safari。

---

## 1. 结论摘要（决策）

| 平台 | 技术证据 | 是否满足「安全使用 HttpOnly Cookie」 |
|---|---|---|
| Android WebView（API 26/34/36） | 第四十一阶段原生 `CookieManager.flush()` + 强杀重启 + 退出清除 + 旧 Cookie 401 + `auth_sessions` 撤销；本阶段随 CI 全量回归 | **满足**（模拟器；真机未验证；API 26 WebView 69 的 `getCookie` SameSite 过滤缺陷由等价证据链覆盖，见 R40 报告 §12.1.1） |
| iOS WKWebView（iOS Simulator） | 新增 `client/ios` + `scripts/ios-cookie-acceptance.mjs` + CI `ios-cookie-webview-acceptance`：iPhone 17 / iOS 26.5 模拟器、Xcode 26.6 实测，37/37 断言通过（见 §4） | **满足（模拟器、HTTPS `server.url` 源）**；真机与 `capacitor://localhost` 源未验证 |
| iOS 真机 | 无可用设备/CI 条件 | **未验证**（明确标记，不以模拟器结果替代） |
| Windows / macOS 桌面浏览器（Chromium） | 第四十一阶段真实浏览器 Cookie 生命周期/多标签页/CSRF E2E + 本阶段回归；`both`/`cookie` 独立流程、multipart、SW 离线、CSRF 轮换 | **满足** |
| macOS WebKit（Playwright WebKit） | 同一跨平台 E2E 在 macOS WebKit 引擎通过 | **满足（引擎级）**；原生 Safari 未验证，WebKit 引擎不等同原生 Safari |
| 生产模式 | 本阶段只形成决策，**不切换**：生产默认保持 `bearer` | 不具备 `both → cookie-only` 迁移条件（见 §6 第 5 问、§7） |

**核心决策**：

1. 本阶段**不启用生产 Cookie**，不修改任何生产认证默认值；`AUTH_TRANSPORT` 默认仍为 `bearer`，`AUTH_COOKIE_ROLLOUT_ACCEPTED` 门禁保持关闭。
2. Android（模拟器）与桌面 Chromium 的 Cookie 生命周期证据已闭环；**iOS WKWebView 模拟器（iOS 26.5、HTTPS 源）本次实测通过**（登录、两次强杀恢复、退出清除、退出后强杀不恢复、旧 Cookie 原生重放 401、`auth_sessions` 撤销全部闭环，见 §4）；但 **iOS 真机与 `capacitor://localhost` 源未验证**，不能据模拟器结论直接宣布 iOS 生产可用。
3. **尚不具备 `both → cookie-only` 迁移条件**：缺少 iOS 真机验收、`capacitor://localhost` 源验收、原生 Safari 验收、Android/iOS 真机长期持久化证据、旧版本客户端兼容性确认，以及生产灰度/监控/预发回滚演练证据（§6 第 5/7 问、§7 清单）。
4. 回滚路径安全（`cookie → both → bearer`）：切回 `bearer` 后旧 Cookie 立即不被接受（401），客户端重新登录获取 Bearer 后业务数据正常读写，服务端不因此撤销 `auth_sessions` 有效会话记录；隔离演练 `scripts/migration-rollback-drill-r41.mjs` 在本阶段 CI 再次通过（详见 §6 第 6 问对用户重新登录体感与平滑回滚顺序的说明）。

---

## 2. 任务一：iOS 工程与技术现状审查

### 2.1 审查时（接入前）的事实

| 审查对象 | 结论 |
|---|---|
| `client/package.json` | 仅有 `@capacitor/android`、`@capacitor/cli`、`@capacitor/core`（均 `^9.2.0`）；**未依赖 `@capacitor/ios`**。 |
| `client/capacitor.config.ts` | 仅配置 `androidScheme: 'https'`；未配置 `ios`/`iosScheme`/`server.hostname`。默认 `server.url` 为远程 `https://familyvault.app.workbuddy.host/?sharecode=…`（仅 `CAPACITOR_SERVER_URL` 在自动化验收时覆盖为隔离测试服务器）。默认 iOS scheme 为 `capacitor://localhost`；验收经 `CAPACITOR_SERVER_URL=https://localhost:3101` 时页面来源为 `https://localhost:3101`。 |
| `client/ios` | **工程不存在**；无 Xcode 工程、无 SPM 包、无 scheme、无 Info.plist。 |
| `server/src/config/authTransport.js` | 与平台无关：`__Host-fv_session`（HttpOnly）/`__Host-fv_csrf`（非 HttpOnly），`Secure`（生产不可关）、`SameSite=Lax`、`Path=/`、无 `Domain`、`Max-Age=604800`；退出下发 `Max-Age=0` 清除；`cookie` 模式拒绝 Bearer。 |
| `server/src/config/httpPolicy.js` | `DEFAULT_MOBILE_ORIGINS = ['https://localhost', 'capacitor://localhost']`；`TRUSTED_CUSTOM_SCHEME_ORIGINS = ['capacitor://localhost']`（精确匹配自定义 scheme，防止 `URL.origin === 'null'` 绕过）；生产只追加 `CORS_ALLOWED_ORIGINS` 与 `PUBLIC_BASE_URL`；`both/cookie` 下 CORS `credentials: true` 且允许 `X-CSRF-Token`/`X-Session-Tag`。 |
| `server/src/middleware/auth.js` | Cookie 模式：状态变更必须同时通过 Origin 白名单 + CSRF 双提交（常量时间比较，缺失/错误统一 403）；非安全方法携带 Origin 也必须合法；`/logout` 支持 `X-Session-Tag`，不匹配时返回 `revoked:false, sessionChanged:true` 且不清除 Cookie、不撤销新会话。 |
| `client/src/utils/authTransport.js` | 纯标准 Web API（`localStorage` + `document.cookie` 读非 HttpOnly CSRF）+ 同源 `fetch credentials`；无 Android 专有 API 依赖。`cookie` 模式 `localStorage` 仅存非凭据标记 `cookie-session:<sessionTag>` 与 CSRF 令牌（不是会话凭据）。 |

**接入前结论**：仓库不具备任何 iOS 工程与依赖，**无法运行、也无法从 Android 结果推断 iOS**；`capacitor://localhost` 与 `https://` 两种来源在白名单/同源/Cookie 行为上不同；iOS 必须从零接入并用真实 WKWebView 验收。

### 2.2 接入后的最小 iOS 工程（不改变认证架构）

| 组件 | 说明 |
|---|---|
| `client/package.json` / `package-lock.json` / 根 `package.json` | 新增 `@capacitor/ios@9.2.0`；根 `overrides` 新增 `@capacitor/core: 9.2.0`（npm 将 `@capacitor/core` 提升到根 `node_modules` 时与 `@capacitor/android|cli|ios@9.2.0` 完全对齐，避免 9.2.0/9.2.1 混装）；依赖安全门禁通过。 |
| `client/ios/`（Capacitor 9.2.0 官方 SPM 模板生成） | `App/App.xcodeproj`（`objectVersion = 60`、`IPHONEOS_DEPLOYMENT_TARGET = 16.0`、`PRODUCT_BUNDLE_IDENTIFIER = com.familyvault.app`）、`App/App/*.swift`、`Info.plist`（`CFBundleDisplayName = 家史馆`、SwiftUI scene manifest、无 ATS 例外）、`Assets.xcassets`、`CapApp-SPM/Package.swift`（`platforms: [.iOS(.v16)]`，`path: "symlinks/capacitor-ios"`）、共享 scheme `xcshareddata/xcschemes/App.xcscheme`。 |
| `@capacitor/ios@9.2.0` 平台要求 | 包内 `Package.swift` 声明 `platforms: [.iOS(.v16)]`；模板 `IPHONEOS_DEPLOYMENT_TARGET = 16.0`。**最低 iOS 版本 16.0**。 |
| WKWebView Cookie 存储模式 | `CAPBridgeViewController.webViewConfiguration(for:)` 创建 `WKWebViewConfiguration()`，未设置 `websiteDataStore` → 使用 `WKWebsiteDataStore.default()`（**持久化**默认存储，非 `nonPersistent()`）。验收桥在运行时通过 `webView.configuration.websiteDataStore.isPersistent / isDefaultStore && === WKWebsiteDataStore.default()` 验证并落证据（不是仅凭源码推断）。 |
| `client/ios/App/App/CapacitorView.swift` | 仅在 `#if FV_ACCEPTANCE_COOKIE_BRIDGE` 下返回验收桥视图控制器；正式构建走 `CAPBridgeViewController()`，源码路径中不包含桥符号。 |
| `client/ios/App/App/FvAcceptanceCookieBridge.swift` | 整个文件被 `#if FV_ACCEPTANCE_COOKIE_BRIDGE` 包裹；`project.pbxproj` 不写入该条件；只有验收构建由 `xcodebuild` 命令行 `SWIFT_ACTIVE_COMPILATION_CONDITIONS="DEBUG SWIFT_PACKAGE FV_ACCEPTANCE_COOKIE_BRIDGE"` 注入（必须保留 `SWIFT_PACKAGE`，否则覆盖默认条件会导致 Capacitor SPM 内部 `SWIFT_PACKAGE` 分支失效）。 |
| `project.pbxproj` 兼容性修正 | `Debug`/`Release` 均设置 `ASSETCATALOG_COMPILER_GENERATE_ASSET_SYMBOLS = NO`（App 代码不使用生成的资源符号；避免 Xcode 26 生成的 `GeneratedAssetSymbols.swift` 中 `Foundation.Bundle.module` 解析到 Capacitor SPM 内部同名 `Bundle.module` 而编译失败）；验收脚本仅编译 runner 本机架构（Apple Silicon `arm64`），规避 Xcode 26.6 模拟器 SDK 无 `x86_64` 切片时的目标编译失败。 |
| `.github/workflows/ci.yml` 新增 `ios-cookie-webview-acceptance`（`macos-latest`，Node 24） | 真实构建验收 App / 普通 Debug / Release 三份产物并做桥标记扫描，随后在 iOS Simulator 执行完整生命周期验收并上传 `ios-cookie-webview-evidence`。 |

**Origin 兼容性结论**：

- 默认 iOS（无 `server.url`、`capacitor://localhost`）：服务端白名单已精确包含 `capacitor://localhost`；但 `capacitor://` 非安全上下文/非 HTTPS，生产 `Secure` + `__Host-` Cookie 在该来源下的行为不能假设等价于 HTTPS，需真机单独验证。
- 本阶段生产配置与 Android 一致采用远程 HTTPS `server.url`（`https://familyvault.app.workbuddy.host/…`）：WKWebView 页面 Origin 为 HTTPS 源，API 同源，`Secure`/`__Host-`/`SameSite=Lax` 语义与标准 HTTPS 一致。
- 隔离验收使用 `CAPACITOR_SERVER_URL=https://localhost:3101`（仅构建生成物），页面 Origin 为 `https://localhost:3101`，服务端仅在隔离测试环境通过 `PUBLIC_BASE_URL=https://localhost:3101` 把它加入可信来源；生产白名单与 `DEFAULT_MOBILE_ORIGINS` 未改动。

**现有 Cookie/CSRF 实现与 iOS 适配结论**：服务端实现与平台无关，无需为 iOS 修改认证协议；客户端只依赖标准 `document.cookie`/`localStorage`/`fetch`；iOS 需要验证的是 WKWebView 的 Cookie 持久化、属性、退出清除与旧 Cookie 撤销，这正是本阶段验收内容。

---

## 3. 任务二：iOS Cookie 生命周期真实验收设计

### 3.1 验收环境与隔离

| 项 | 实现 |
|---|---|
| 运行环境 | GitHub Actions `macos-latest`（Xcode 预装）+ `xcrun simctl` 可用 iPhone 模拟器（按可用 iOS 运行时降序选择）+ Node 24。 |
| 隔离服务端 | `e2e/tls-test-server.mjs` 的 `startHttpsTestServer`：`https://localhost:3101`，`NODE_ENV=production`、`AUTH_TRANSPORT=cookie`、`AUTH_COOKIE_ROLLOUT_ACCEPTED=true`、`PUBLIC_BASE_URL=https://localhost:3101`、`INITIAL_INVITATION_CODE=IOSINV01`，临时数据库/上传目录。 |
| TLS 信任 | 自签 localhost 测试 CA（`CN=localhost`，SAN `DNS:localhost,IP:127.0.0.1`，`CA:TRUE`、`extendedKeyUsage=serverAuth`）。**只在模拟器信任库安装**：`xcrun simctl keychain <udid> add-root-cert <cert>`；不关闭 ATS、不添加 `NSAllowsArbitraryLoads`/ATS 例外、不修改生产 TLS 配置、不修改服务端证书校验。 |
| 验收 App 构建 | `npm run build` → `CAPACITOR_SERVER_URL=https://localhost:3101 cap sync ios` → `xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug -sdk iphonesimulator -destination generic/platform=iOS Simulator -arch arm64 SWIFT_ACTIVE_COMPILATION_CONDITIONS="DEBUG SWIFT_PACKAGE FV_ACCEPTANCE_COOKIE_BRIDGE"`；随后以相同架构但不注入桥条件构建普通 Debug 与 Release 供标记扫描；最后执行不带环境变量的 `cap sync ios` 还原默认生产配置并校验 `server.url` 回到生产地址。 |
| 验收桥边界 | 验收构建 `.app` 必须命中标记（`__fvNativeCookieBridge`、`FV_ACCEPTANCE_IOS_COOKIE_BRIDGE`、`fvInspectCookies` 等）；普通 Debug 与 Release `.app`（含 Mach-O 二进制与全部资源）必须零命中；工程文件不得含条件。 |
| 桥接能力（只读） | 允许方法仅 `fvInspectCookies` / `fvStoreState` / `fvReplayOldSession` / `fvLog` / `fvFinish`；Cookie 读取仅 `WKHTTPCookieStore.getAllCookies(completionHandler:)` 异步完成回调（`WKHTTPCookieStoreObserver.cookiesDidChange` 仅作诊断记录，见 §4.5）；只返回 Cookie 名称、存在性、值长度、SHA-256 摘要与属性，不返回原始值；**无任何 Cookie 写入/删除/注入接口**。 |
| 不照搬 Android | iOS 没有 `CookieManager.flush()`；本验收以 `getAllCookies` 完成回调（+ 退出清除状态达成确认）作为清除判据、以 `simctl terminate` 杀进程 + 重启后原生存储自动恢复作为持久化判据，不使用固定等待时间。 |

### 3.2 阶段与断言（脚本 `scripts/ios-cookie-acceptance.mjs --run`）

| 阶段 | 真实操作 | 关键断言（原生 + 服务端 + 数据库交叉） |
|---|---|---|
| 准备 | Node 侧 HTTPS 在隔离服务端注册测试账号 `iosuser` 并立即撤销该准备会话 | 仅用于创建账号；真实登录必须由 App UI 完成 |
| `login` | 模拟器安装验收 App → 首次启动（欢迎页 → 跳过/开始 → 登录页）→ 原生 value setter + input/change 事件填表 → 真实点击提交按钮 → 进入首页 | 首页显示 `当前用户：IosUser`；`/api/auth/me` 200；服务端收到 `Set-Cookie`：会话 `HttpOnly`、CSRF 非 `HttpOnly`、两者 `Secure`/`SameSite=Lax`/`Path=/`/无 `Domain`/`Max-Age>0`；`WKHTTPCookieStore` 快照属性一致（会话 `isHTTPOnly`、两者 `isSecure`、`path=/`、`domain=localhost`、未过期、摘要有效；`sameSite` 暴露时须为 `Lax`）；`document.cookie` **不含**会话 Cookie（仅可见 CSRF）；`localStorage` 无 JWT（仅 `cookie-session:` 前缀标记 + CSRF 令牌）；`isPersistent=true` 且 `isDefaultStore=true`；首次启动 `app-launch` 快照无 Cookie（证明不是预注入） |
| 强杀 → `restore-1` | `xcrun simctl terminate` 强制结束 App 进程 → 重新 `launch`（新 pid） | 首页自动恢复（无需重新登录/无 `/api/auth/login` 请求）；`/api/auth/me` 200 且携带会话+CSRF Cookie、无 `Authorization`；**进程启动时（页面脚本执行前）原生 `app-launch` 快照已含完整 Cookie**（由持久化存储恢复）；Cookie 属性/摘要保持一致 |
| 强杀 → `restore-2-logout` | 再次强制结束 → 重启（第二次稳定恢复）→ 首页点击真实「退出」按钮 → 返回登录页 → 轮询 `getAllCookies` 完成回调直到两个 Cookie 均不存在（20s 上限）→ 原生 `URLSession(ephemeral)` 仅携带旧会话 Cookie 重放 `GET /api/auth/me` | 第二次重启仍自动恢复且 `/api/auth/me` 200（持久化稳定）；退出响应 `Set-Cookie` 清除（空值 + `Max-Age=0`，保留 `Secure`/`Path=/`/`SameSite=Lax`，会话 `HttpOnly`、CSRF 非 `HttpOnly`）；`getAllCookies` 完成回调确认两个 Cookie `present=false`（`cookiesDidChange` observer 仅作诊断指标记录，见 §4.5 实测说明，不作硬判据）；服务端记录退出后重放请求（仅 1 个 Cookie `__Host-fv_session`、无 CSRF、无 Bearer）返回 **401** |
| 强杀 → `post-logout` | 再次终止并重启 | 不恢复登录（停留在登录/欢迎页，不进入首页）；`document.cookie` 中无任何认证 Cookie；`app-launch` 与重启后原生快照两 Cookie 均 `present=false`（旧 Cookie 不复活）；该窗口内无任何 `/api/auth/me` 200 与重新登录请求 |
| 数据库 | `auth_sessions` 聚合查询 | `iosuser` 全部会话（准备注册会话 + UI 登录会话）`revoked_at` 非空、`active=0`、至少 1 条 `revoke_reason='logout'`；安全边界账号 `iosguard` 全部会话撤销 |
| 安全边界（Node HTTPS，独立账号 `iosguard`） | CSRF 缺失/错误退出；跨 Origin 退出；旧 `X-Session-Tag` 退出（模拟另一标签页已切换会话）；正确退出 A/B；缺失/跨 Origin 登录 | CSRF 缺失 → 403 `csrf-token-missing`；CSRF 错误 → 403 `csrf-token-invalid`；跨 Origin → 403 `origin-not-allowed` 且不下发清除 Cookie；旧标签退出 → 200 `{revoked:false, sessionChanged:true}`、不清 Cookie、会话 A/B 均仍有效；正确退出 → `revoked:true` + 清除 Cookie + 旧 Cookie 401 + 另一会话 200 不受影响；缺失/跨 Origin 登录 → 403 |
| 脱敏与扫描 | 所有日志、阶段结果、事件、证据写入后 | 递归扫描输出目录全部文件（含二进制）：不得出现 JWT 形态、`__Host-fv_session=`/`__Host-fv_csrf=` 赋值或运行期已知凭据（密码、CSRF 令牌、Cookie 值仅内存持有，SHA-256 摘要/长度除外）；命中即判失败 |

### 3.3 安全边界核对（任务三）

| 要求 | 实现与证据 |
|---|---|
| Cookie 不得使用非持久化临时存储 | 不创建 `nonPersistent()`；运行时校验 `store.isPersistent === true`、`store === WKWebsiteDataStore.default()`；阶段间强杀重启恢复为功能性证明 |
| 不得关闭 SameSite/Secure/HttpOnly | 服务端生产配置不可关闭 Secure；验收不修改 `authTransport.js`；Set-Cookie 与 WKHTTPCookieStore 双向断言属性 |
| 不得扩大生产 Origin 白名单 | `DEFAULT_MOBILE_ORIGINS`/`TRUSTED_CUSTOM_SCHEME_ORIGINS` 未改动；验收来源 `https://localhost:3101` 仅通过隔离测试进程 `PUBLIC_BASE_URL` 生效；单测断言常量不变；跨 Origin 403 |
| CSRF 双提交不能绕过 | 缺失/错误 CSRF 403；Origin 必须合法；验收未添加任何绕过开关 |
| 退出登录不能误撤销其他账号/新会话 | 服务端既有 `X-Session-Tag` + 会话级撤销；验收以真实 HTTP 复核（旧标签退出不撤销新会话；退出 A 不影响 B） |
| 多标签页/多 WebView 不互相污染 | 由第四十一阶段 `e2e/cookie-transport-r41.test.mjs`、`e2e/csrf-rotation-multitab-r41.test.mjs`、`e2e/session-isolation-r3x` 等真实浏览器 E2E 覆盖并随 CI 回归；iOS 侧由清除后重启不复活、重放 401 与服务端会话断言交叉覆盖 |
| 验收桥不得进入 Release | 整文件 `#if FV_ACCEPTANCE_COOKIE_BRIDGE` + 命令行条件注入 + 三份构建产物全量标记扫描（验收必须有、普通 Debug/Release 必须无）+ `project.pbxproj` 不含条件 |
| 日志/Artifact 不保存原始 JWT/CSRF/Cookie | 原生桥只返回长度/SHA-256/属性；服务端 Set-Cookie 全部经 `redactSetCookieLine`；输出目录递归扫描并断言零命中；重放原始值只存在模拟器进程内存中 |

---

## 4. iOS 验收执行结果（任务二/任务三）

### 4.1 执行环境与 CI 运行

- **代码 HEAD（iOS 验收通过时）**：`c9bc22e4fa2011f1e1623263ae1bde42be57f9cd`；CI Run：[Run #183 / 52120482229](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52120482229)；iOS 验收 Job：[ios-cookie-webview-acceptance（job 161178181814，success）](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52120482229/job/161178181814)。
- **证据 Artifact**：`ios-cookie-webview-evidence`（artifact ID `17982321921`，含 `ios-acceptance-result.json`、`ios-webview-evidence.json`、`ios-webview-events.json`、`ios-bridge-build-evidence.json`、四个阶段 `phases/*.json` 与原生/构建日志；完成写入时间 2026-12-27T14:50:19Z）。
- **运行环境**：GitHub Actions `macos-latest`（Apple Silicon arm64），Xcode **26.6（Build 17F113）**，Node **v24.24.0**；模拟器 **iPhone 17**，iOS 运行时 **iOS 26.5**（`com.apple.CoreSimulator.SimRuntime.iOS-26-5`），UDID `2842ADE0-EA39-4B18-B79F-3874B9EB5ECE`。
- **结果**：`ios-acceptance-result.json` 的 `ok=true`，**37/37 项检查全部 pass（0 fail）**；输出目录递归敏感信息扫描 `ok=true`（扫描 18 个文件，`hits=[]`）。

### 4.2 iOS 验收桥与 Release 隔离证据（真实编译产物全量扫描）

三份产物均使用同一 Xcode 工程（`IPHONEOS_DEPLOYMENT_TARGET=16.0`、`PRODUCT_BUNDLE_IDENTIFIER=com.familyvault.app`），仅通过 `xcodebuild` 命令行是否传 `FV_ACCEPTANCE_COOKIE_BRIDGE` 区分；`project.pbxproj` 中不含桥条件（`projectCondition=false`）。

| 构建变体 | Configuration | `SWIFT_ACTIVE_COMPILATION_CONDITIONS` | 扫描文件数 | 桥标记命中 | 判定 |
|---|---|---|---|---|---|
| `acceptance` | Debug | `DEBUG SWIFT_PACKAGE FV_ACCEPTANCE_COOKIE_BRIDGE` | 101 | 6 个桥标记全部命中（Mach-O `App.debug.dylib`） | 必须命中：**满足** |
| `controlDebug` | Debug | 默认（不传桥条件） | 101 | **0** | 必须零命中：**满足** |
| `controlRelease` | Release | 默认（不传桥条件） | 99 | **0** | 必须零命中：**满足** |

- 综合边界结论：`ios-bridge-build-evidence.json` 中 `boundary.ok=true`、`errors=[]`（脚本内部 `scan.ok=false` 对 `acceptance` 项表示「该扫描未满足零命中」，这是验收构建的预期结果，由 `boundary` 汇总判定为 true）。
- 桥能力清单实测落盘：JS 接口名 `__fvNativeCookieBridge`，允许方法仅 `fvInspectCookies`、`fvStoreState`、`fvReplayOldSession`、`fvLog`、`fvFinish`；`acceptanceBuildOnly=true`、`rawValuesReturned=false`、`writeMethodsExposed=false`（无任何 Cookie 写入/删除/注入方法）。
- 验收构建临时 `server.url` 为 `https://localhost:3101`；构建后已执行默认配置 `cap sync ios` 还原，`productionCapConfigRestored=true`，还原后 `server.url` 精确等于生产默认 `https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY`。

### 4.3 四阶段 Cookie 生命周期真实证据（原生 WKHTTPCookieStore + 服务端 + UI 交叉）

**存储与 TLS 前提**：运行时原生确认 `WKWebsiteDataStore.default().httpCookieStore`，`isPersistent=true`、`isDefaultStore=true`、`defaultStoreIsPersistent=true`（非临时存储）。自签测试 CA 仅经 `xcrun simctl keychain <udid> add-root-cert` 安装到模拟器信任库（证书 SHA-256 `fc303c59e10e2c4bff5dfc56aa7ca9b32f95ecbf05d80de74a3a6ea6c06df137`），未改 ATS/Info.plist、未关闭 Secure。

| 阶段 | 进程 pid / launchCounter | UI 与网络断言结果 | 原生 `WKHTTPCookieStore.getAllCookies` 快照关键值 |
|---|---|---|---|
| `login`（首次启动→欢迎页→登录页→真实填表提交） | pid `6761` / `1`（登录前 `app-launch` 快照两 Cookie 均 `present=false`，证明非预注入） | 首页显示「当前用户：IosUser」；`/api/auth/me` = **200**；`document.cookie`：`sessionReadableByJs=false`、`csrfReadableByJs=true`（JS 只见 `__Host-fv_csrf`）；`localStorage` 的 token 为 `cookie-session:<tag>` 前缀标记、非 JWT，CSRF 令牌长度 64；服务端 API 请求均无 `Authorization` | `after-login`：`__Host-fv_session` 为 `present=true, isHTTPOnly=true, isSecure=true, sameSite=lax, path=/, domain=localhost, valueLength=347`，SHA-256 前缀 `9d18727606fd`；`__Host-fv_csrf` 为 `present=true, isHTTPOnly=false, isSecure=true, sameSite=lax, path=/, domain=localhost, valueLength=64`；两者 `expiresAt=1798987788`（2027-01-03T14:49:48Z，Max-Age 7 天） |
| 强杀 → `restore-1` | pid `7390` / `2`（新进程，pid 不同） | `xcrun simctl terminate` 后重启自动进入首页（`restored-home-visible`）；`/api/auth/me` = **200** 且由 Cookie 认证、无 `Authorization`；窗口内**无** `/api/auth/login` 请求 | **页面脚本执行前的 `app-launch` 快照**即已包含两 Cookie，SHA-256（`9d18727606fd…` / `4221c3161414…`）与属性同登录后完全一致——持久化恢复的原始证据 |
| 再次强杀 → `restore-2-logout`（第二次恢复后真实 UI 点击「退出」） | pid `7771` / `3`（第三次独立进程） | 第二次强杀后仍自动恢复且 `/api/auth/me` = **200**；真实点击「退出」后 `POST /api/auth/logout` = **200**（携带两个 Cookie、`X-CSRF-Token`、`X-Session-Tag`，无 Bearer），回到 `/login` 且 `document.cookie` 为空（`jsCookieNamesAfterLogout=[]`）；`wait-cleared` 完成回调快照两 Cookie 均 `present=false`；原生重放 `status=401`、`sha256Matched=true` | 重启恢复时快照两 Cookie `present=true` 且摘要与登录时一致；退出后 `getAllCookies` 确认两者均 `present=false`；旧会话重放 Cookie 的 SHA-256 与登录时原生快照摘要**完全一致**（`9d18727606fda4301becbb92188c7815cf4fbcd483e30168e4c0ddc5a092aa09`） |
| 再次强杀 → `post-logout` | pid `8086` / `4`（第四次独立进程） | 停留在 `/login`（`not-restored-after-logout`），不进入首页；`document.cookie` 两个认证 Cookie 均不可见（`csrfReadableByJs=false`、`sessionReadableByJs=false`）；窗口内**无** `/api/auth/me` 200、**无**重新登录请求 | `app-launch`（启动脚本执行前）与 `after-post-logout-restart` 两份快照中两个 Cookie 均 `present=false`——退出清除同样持久化，旧 Cookie 不复活 |

**原生重放方式说明**：退出后由 Swift 原生 `URLSession`（`URLSessionConfiguration.ephemeral`、`httpCookieStorage=nil`、`httpShouldSetCookies=false`、`urlCache=nil`）发起 `GET /api/auth/me`，手工只附加从本进程此前快照内存保留的旧 `__Host-fv_session` 值，不经 WKWebView 存储、不经 JS 读取会话 Cookie；桥仅返回 `status` 与值 SHA-256。

### 4.4 服务端 Set-Cookie 合同与重放/撤销证据

- **登录响应 Set-Cookie**（`POST /api/auth/login` 状态 200，隔离 HTTPS 服务端 `res.getHeader('set-cookie')` 原始头脱敏解析）：
  - `__Host-fv_session`：HttpOnly=true、Secure=true、SameSite=Lax、Path=/、Domain 缺省（符合 `__Host-` 规则）、Max-Age=604800。
  - `__Host-fv_csrf`：HttpOnly=false、Secure=true、SameSite=Lax、Path=/、Domain 缺省、Max-Age=604800。
- **退出响应 Set-Cookie**：两者均为空值（长度 0）、Max-Age=0、Expires 1970，其余属性保持 Secure=true / SameSite=Lax / Path=/（会话仍 HttpOnly=true、CSRF 仍 HttpOnly=false）。
- **退出请求合同**：`POST /api/auth/logout` → 200，`cookieNames=["__Host-fv_csrf","__Host-fv_session"]`、`csrfHeader=true`、`sessionTagHeader=true`、`authorization=false`。
- **旧 Cookie 重放服务端日志**：原生重放在服务端被真实记录为 `GET /api/auth/me`、**status 401**、`cookieNames=["__Host-fv_session"]`（仅此一个 Cookie）、`csrfHeader=false`、`authorization=false`。说明 401 来自服务端会话撤销而非浏览器未带 Cookie。
- **数据库 `auth_sessions` 聚合**：
  - `iosuser`：total=2（账号准备会话 + 真实 UI 登录会话），revoked=2，**active=0**，`revoke_reason='logout'` 记录 **2** 条，last_revoked_at=2026-12-27T14:50:05.505Z。
  - `iosguard`：total=2，revoked=2，active=0，`revoke_reason='logout'` 2 条，last_revoked_at=2026-12-27T14:49:32.653Z。

### 4.5 iOS 安全边界复核与原生 Observer 实测发现（任务三）

服务端安全边界复核（独立账号 `iosguard`，真实 HTTPS 请求）全部通过（检查项 `security-boundary` pass）：

| 复核项 | 实测结果 |
|---|---|
| CSRF 缺失退出 | 403，reason=`csrf-token-missing` |
| CSRF 值错误退出 | 403，reason=`csrf-token-invalid` |
| 跨 Origin（`https://evil.example`）退出 | 403，reason=`origin-not-allowed`，响应**无**清除 Cookie |
| 旧标签页会话标签不匹配退出（Cookie 属 A、`X-Session-Tag` 为 B） | 200，`revoked=false`、`sessionChanged=true`、**不清 Cookie**；会话 A `/me`=200、会话 B `/me`=200（**不误撤销另一会话**） |
| 正确退出 A（CSRF + tagA + Origin 合法） | 200，`revoked=true`，下发合法清除 Cookie；A 旧 Cookie `/me`=**401**，另一会话 B `/me`=**200**（互不影响） |
| 正确退出 B | 200，`revoked=true`，B 旧 Cookie `/me`=**401** |
| 登录缺失 Origin / 跨 Origin | 分别 403 `origin-required` / 403 `origin-not-allowed` |

**关于 `WKHTTPCookieStoreObserver` 的真实记录（不隐瞒、不改判据）**：桥通过 `WKHTTPCookieStore.add(self)` 注册了 `cookiesDidChange(in:)`，但在本次完整验收全程（含登录服务端 Set-Cookie 与退出 Max-Age=0 清除）实测回调次数为 **0**（`evidence.cookieObserver.eventsObserved=0`）。WebKit 对网络栈 Cookie 变更的 observer 通知不作可靠保证。因此：
1. **不把 `cookiesDidChange` 作为通过判据**（证据中明确 `usedAsPassCriterion=false`）。
2. 退出清除确认严格依靠任务要求的 `WKHTTPCookieStore.getAllCookies(completionHandler:)` **异步完成回调**按真实状态达成确认（确认到两 Cookie `present=false` 才继续，非固定时长盲等），再用 **强杀进程 + 冷启动原生存储快照（`post-logout` 的 `app-launch`）仍无 Cookie + 旧 Cookie 服务端 401 + `auth_sessions` 撤销** 做最终持久化闭环——正面证明 iOS 无需照搬 Android 的 `CookieManager.flush()`。
3. 多标签页/多会话不互相污染由跨平台多标签页 E2E（§5）与 `X-Session-Tag` 边界复核共同覆盖。

### 4.6 iOS 模拟器与真机覆盖边界（任务书第 5 项）

| 覆盖范围 | 状态 |
|---|---|
| iOS Simulator：iPhone 17 / iOS 26.5（Xcode 26.6），HTTPS `server.url`（`https://localhost:3101`）源 + 同源 API | **已真实验证通过（37/37）** |
| iOS 真机（实体 iPhone / iPad） | **未验证**（CI 无可用真机设备；`physicalDevice.verified=false` 已写入证据 JSON，绝不以模拟器结果冒充） |
| iOS 默认自定义 scheme `capacitor://localhost`（无 `server.url` 时的本地包页面源）下的 `Secure`/`__Host-` Cookie | **未验证**（本次验收与生产默认 `server.url` 一致走 HTTPS 源；`capacitor://` 非 HTTPS，不能推断其 Cookie 行为） |
| 原生 Safari 浏览器（非 WKWebView 宿主） | **未验证**（CI 的 WebKit 项为 Playwright WebKit 引擎） |

---

## 5. 任务四：跨平台回归结果

### 5.1 本机实测（提交前本地执行）

| 项目 | 结果 |
|---|---|
| 根目录契约/安全测试 `npm test` | **22/22 通过**（0 fail, 0 skipped） |
| 客户端完整测试 `node --test client/tests/*.test.mjs` | **100/100 通过**（0 fail） |
| 服务端完整测试 `node --test server/tests/*.test.mjs` | **376 项：374 pass / 0 fail / 2 skipped**（2 项 skipped 为仓库既有平台条件跳过项，非本阶段新增跳过） |
| iOS 验收纯函数与静态约束单测 `server/tests/ios-cookie-acceptance.test.mjs` | **10/10 通过**（含 Cookie/Set-Cookie 合同正反例、持久化存储判定、构建桥边界正反例、二进制标记扫描、脱敏扫描、模拟器选择、工程/桥/脚本/CI 静态约束） |
| CI Action/Job 契约测试 `ci-actions-docker-deps.test.mjs`、依赖 overrides 测试 `dependency-upgrade-r16.test.mjs` | 全部通过（随服务端全量与 CI `build-and-smoke` 通过） |
| 依赖安全门禁 `node scripts/dependency-security-gate.mjs` | `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`；npm audit 全部依赖 critical/high/moderate/low **全 0**；server 生产闭包 107 包、installScripts=0、0 高危 |
| 锁文件一致性（npm 11） | `npx --yes npm@11 ci --dry-run` 通过（lockfile 同步，无解析冲突） |

### 5.2 CI 跨平台回归矩阵

**全量 CI 运行**：[Run #183 / 52120482229](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52120482229)，代码提交 `c9bc22e4fa2011f1e1623263ae1bde42be57f9cd`，最终结论 **success**（19 个 job：18 success + 1 正常 skipped，0 failure；各 job 经 `/actions/jobs/{id}/rerun` 重跑后最终均通过）。

| 回归项 | CI Job | 最终结果 | 说明 |
|---|---|---|---|
| 根目录 / 服务端 / 客户端测试与依赖门禁 | `build-and-smoke` | 通过 | 包含 `npm test`、服务端全量（376 项，374 pass/2 skipped 既有平台条件跳过）、客户端 100 项、依赖安全门禁 |
| Windows NTFS 恢复 | `windows-ntfs-recovery (Windows NTFS)` | 通过 | 既有竞争场景测试首次运行偶发失败、原样重跑通过（§5.3） |
| Node 24 / Node 26 兼容 | `node-runtime-compat (Node 24)`、`(Node 26)` | 通过 | 两个运行时均通过 |
| Android 构建与 Release 桥隔离 | `android-build-acceptance` | 通过 | Debug/Release APK/AAB 构建 + 测试桥扫描 |
| Android API 24 可行性 | `android-api24-feasibility（独立工作树真实构建）` | 通过 | 仅可行性构建通过 |
| Android API 24 模拟器 | `android-api24-emulator（仅可行性验证通过时执行）` | 正常跳过 | 门控条件为可行性验证通过时执行，本次为 skipped，非失败 |
| Android Bearer 功能验收 | `android-emulator-acceptance (API 26 / 34 / 36)` | 通过 | API 34/36 首轮通过；API 26 因 SystemUI 前台调度偶发（`record-upload` 无法回到交互前台）多次失败后，同一代码在单 job 重跑（attempt 7）通过；该测试在 run #178/#182 同代码下亦通过（§5.3） |
| Docker 部署验收 | `docker-deploy-acceptance` | 通过 | 容器化启动、健康检查、持久化等 |
| both/cookie 浏览器 E2E + 迁移回滚 | `cookie-e2e-and-migration (both/cookie E2E + multipart + SW + CSRF + 迁移回滚演练)` | 通过 | 覆盖 both/cookie 独立流程、multipart 上传、Service Worker 离线恢复、CSRF 轮换、多标签页并发、`migration-rollback-drill-r41.mjs`（`bearer`/`both`/`cookie` 与回滚到 `both`/`bearer`） |
| 桌面浏览器跨平台 Cookie E2E | `browser-cookie-cross-platform (windows-latest / chromium)`、`(macos-latest / chromium)`、`(macos-latest / webkit)` | 通过 | Windows Chromium、macOS Chromium、macOS WebKit（Playwright WebKit 引擎）均通过；原生 Safari 未验证 |
| Android WebView Cookie 原生验收 | `android-cookie-webview-acceptance (API 26 / 34 / 36)` | 通过 | 原生 `CookieManager.flush()` 持久化、强杀重启恢复、退出清除不复活、旧 Cookie 401、`auth_sessions` 撤销 |
| iOS WKWebView Cookie 原生验收 | `ios-cookie-webview-acceptance (iOS Simulator / WKWebView)` | 通过 | iPhone 17 / iOS 26.5 / Xcode 26.6，37/37 断言通过（§4）；真机未验证 |

**结论**：任务四要求的跨平台回归项全部在 CI 中有对应且通过的 job（`android-api24-emulator` 为门控跳过；iOS 真机无设备条件已明确标记未验证）。另有本机复跑记录见 §5.1。

### 5.3 CI 运行稳定性说明（如实披露）

本次迭代期间 GitHub Hosted runner 出现了多次与代码无关的基础设施异常，均经独立日志核实并通过重跑验证：
1. **macOS runner 容量获取失败**：多次出现注解 `The job was not acquired by Runner of type hosted even after multiple attempts`（排队 15 分钟未分配到机器后被系统自动取消，步骤列表为空、从未执行测试代码）。通过单 Job 重跑（`POST /actions/jobs/{id}/rerun`）分配到真实 runner 后通过。
2. **Android 模拟器资源/时序偶发失败**：出现过 `fork failed: Out of memory` 与 `record-upload` 阶段 `无法把应用稳定带到可交互前台`（SystemUI 响应异常）。在 Run #183 中 API 26 功能验收因此连续多次失败（日志对比显示通过次与失败次的 SystemUI 停用等待时长与权限弹窗拒绝轮次不同，同一 runner 镜像与系统镜像），但同一未改动的 Android 代码与同一测试脚本在 Run #178（`52111293344`）、Run #182（`52115536783`）通过，最终在 Run #183 第 7 次尝试（job `161579847097`）通过；失败点固定在调用 `record-upload` 前的前台状态校验，不涉及 Auth/Cookie 逻辑，也不是本阶段代码改动引起（本阶段未改任何 Android/服务端业务代码）。
3. **Windows 既有竞态测试偶发失败**：`文件在 lstat 后、打开前被替换：识别身份变化并拒绝回填 source-changed` 在首次运行失败、原样重跑（未改测试代码）后通过。
4. 本阶段为打通 iOS 构建/验收做的修正均发生在 iOS 专属文件与验收脚本内（Swift 编译条件保留 `SWIFT_PACKAGE`、仅编译本机 `arm64`、关闭 App 自动资源符号生成、脚本中 Express `req.url` 路径在进入时固化、`launchSeq` 拼写、observer 降为诊断指标）；**未修改任何业务认证代码、未删除或放宽任何原有测试断言**。仅有的两处既有测试同步为：CI 契约测试新增 `ios-cookie-webview-acceptance` Job 计数（11→12 等），以及依赖 `overrides` 测试同步新增的 `@capacitor/core: 9.2.0` 固定项（对齐 R42 新增 iOS 包所需版本，未放松安全约束）。

---

## 6. 任务五：认证模式决策（七问七答）

**问 1：Android Cookie 是否满足验收？**
- **满足（模拟器范围）**。API 26/34/36 的 `android-cookie-webview-acceptance`（原生 `CookieManager.getCookie` + `CookieManager.flush()` 持久化同步、HTTPS Secure、强杀重启恢复、退出清除不复活、旧 Cookie 401）在本阶段 CI 全部通过；`android-emulator-acceptance` Bearer 主流程回归通过（API 26 在 CI 出现模拟器内存/前台调度偶发，原代码重跑/同代码其它运行通过，见 §5）。API 26 WebView 69 对 SameSite 属性读取暴露的限制按第四十一阶段既定等价证据链判定（R40 §12.1.1），未降低 Secure/HttpOnly 要求。
- 边界：Android 真机未在本阶段做物理设备实测，结论为「Android 模拟器满足」。

**问 2：iOS WKWebView 是否满足验收？**
- **在已实测条件下满足：iOS Simulator（iPhone 17 / iOS 26.5）+ HTTPS 源（与生产默认 `server.url` 同类的 `https://…`）+ 同源 API + `WKWebsiteDataStore.default()`**。登录真实 UI、HttpOnly 会话 Cookie JS 不可读、两次强杀进程自动恢复且 `/api/auth/me` 200、退出后原生完成回调确认清除、再次强杀不恢复、旧 Cookie 原生重放服务端 401、`auth_sessions` 全部撤销、安全边界七项全部通过（37/37，见 §4）。
- **不能直接外推为满足生产 Cookie 全场景**：① **iOS 真机未验证**；② **`capacitor://localhost` 自定义 scheme 源未验证**（非 HTTPS 源下 `Secure` + `__Host-` Cookie 不能由 HTTPS 源推断）；③ 未做跨天/长时间后台存活与系统存储清理后的持久化测试；④ 原生 Safari 未验证。因此结论是「iOS WKWebView 在 HTTPS 源模拟器条件下具备安全使用 HttpOnly Cookie 的技术能力，但上线前仍需真机证据」。

**问 3：Windows / macOS 浏览器是否满足？**
- **Windows Chromium、macOS Chromium：满足**（`browser-cookie-cross-platform` 以及 `cookie-e2e-and-migration` 全通过：Cookie-only 独立登录/CSRF/退出/重启持久化、多标签页并发、CSRF 轮换、multipart、Service Worker 离线不伪造登录、迟到 401 不覆盖新会话）。
- **macOS WebKit：满足（Playwright WebKit 引擎级）**。但 Playwright WebKit 不等同 macOS 原生 Safari（Safari 的 ITP 策略、Cookie 存储与用户配置在引擎外还有差异），**原生 Safari 未验证**，不能等同宣称。

**问 4：是否存在某些平台只能使用 Bearer？**
- **在已实测的平台/引擎中，没有「技术上只能使用 Bearer」的平台**：Android WebView、iOS WKWebView（HTTPS 源模拟器）、Windows/macOS Chromium 均已实证可安全使用 HttpOnly Cookie。
- **但在生产策略上，当前只敢给部分场景承诺 Cookie，其余场景现阶段必须继续保留 Bearer 能力**：iOS 真机（未测）、iOS `capacitor://localhost` 默认本地源（未测）、原生 Safari 或未验证浏览器、以及所有未通过 Cookie 生命周期验收的环境。换言之，「只能使用 Bearer」不是某平台永远的技术宿命，而是**当前证据缺口下的保守运行选择**——这也是生产默认保持 `bearer`、不立即全局切换的最重要原因。

**问 5：是否具备 both → cookie-only 迁移条件？**
- **不具备。** 除上述 iOS 真机 / `capacitor://localhost` 源 / 原生 Safari 证据缺口外，还存在以下硬性前置条件未完成：
  1. **客户端版本碎片化风险**：`cookie` 模式服务端拒绝 Bearer（401 `auth-transport-mismatch`），且强制要求 CSRF/Origin。若已安装的旧版本移动端 App 或旧前端缓存只带 Bearer 或尚未正确携带 CSRF/sessionTag，直接切 `cookie-only` 会立即导致无法登录或全部写操作失败。必须先确认客户端最低版本渗透率，或强制升级到位。
  2. **`both` 双凭据语义边界已验证但未做真实流量灰度**：`both` 模式下携带两种凭据要求同一用户同一 sid（否则 401 `auth-credential-conflict`），迁移期客户端缓存与新 Cookie 不同步时的行为需要在预发真实流量中验证。
  3. **生产监控与告警未针对 Cookie 模式建立**：需要可观测的 `auth-transport-mismatch`、`auth-credential-conflict`、`csrf-token-missing`、`csrf-token-invalid`、`origin-required`、`origin-not-allowed` 以及 401/403 比例指标与自动回滚阈值。
  4. **WebKit 存储被系统回收的运营预案未演练**：Cookie 消失但服务端会话仍有效（未到期/未撤销）时，客户端应干净降级回登录页、清理本地 `cookie-session:` 标记与旧 CSRF，不陷入 401 死循环。
  5. 本阶段严格遵守任务书边界，只形成技术决策，**未做任何生产模式切换**。

**问 6：迁移失败能否安全回滚？**
- **能安全回滚（服务端会话与数据安全有隔离演练保证），但客户端体验分「平滑回 `both`」与「直接回 `bearer`」两档**：
  - 依据 `scripts/migration-rollback-drill-r41.mjs`（隔离临时目录 SQLite + HTTPS，本阶段 CI `cookie-e2e-and-migration` 步骤 11 再次通过）：
    - `bearer` 阶段不发 Cookie；`both` 阶段同时下发 Bearer 与 Cookie，两种凭据各自请求均 200，双凭据不一致返回 401 `auth-credential-conflict`。
    - `cookie` 阶段响应体不含 JWT，Cookie+CSRF 写操作 200，纯 Bearer 请求返回 401 `auth-transport-mismatch`。
    - **回滚到 `both`**：现有 Cookie 会话继续 200 有效，同时 Bearer 恢复可用——**最平滑的回滚路径，不踢用户下线**。
    - **直接回滚到 `bearer`**：旧 Cookie 请求立即返回 401（不再被接受），用户需重新登录获取新 Bearer（返回新 token，数据仍可读）；服务端 `auth_sessions` 表中该有效会话的 `revoked_at` **保持 NULL**（仅回滚传输模式不会批量撤销会话记录；但旧 Cookie 因模式禁用而不再被认证中间件接受，等于失效）。
  - 应急兜底：只有怀疑凭据泄露时才调用 `revokeAllActiveAuthSessions` 做全量会话撤销（演练中验证全量撤销后旧请求 401），常规模式回滚**不应**使用全量撤销。
  - 推荐回滚顺序：**`cookie → both`（立即止血且不让用户重新登录）→ 确认稳定 → 视需要 `both → bearer`**。任何回滚只改服务端环境变量并重启，数据库/备份/真实家庭数据不动。

**问 7：生产启用 Cookie 还缺哪些证据？**

| 编号 | 缺口证据 | 验收标准建议 |
|---|---|---|
| E1 | iOS 真机 Cookie 全生命周期 | 实体 iPhone/iPad（至少覆盖当前主力 iOS 版本）完成 UI 登录、强杀/后台回收重启恢复、退出清除、重启不复活、旧 Cookie 401、服务端撤销；TLS 与源形态同生产设计 |
| E2 | iOS 真实部署形态（源）证据 | 若生产 `server.url` 为远程 HTTPS 则补真机 HTTPS 源；若考虑 `capacitor://localhost` 本地源，必须单独证明 `Secure`/`__Host-` Cookie 在该源可写、可读、持久化或明确禁用该方案 |
| E3 | 原生 Safari 证据 | macOS Safari（以及任何支持从 Safari 直接访问 Web 版的场景）通过浏览器 Cookie E2E；明确移动端 WebView 内嵌与 Safari 浏览器的 Cookie 策略差异 |
| E4 | 长期/异常持久化与存储回收 | 跨多次强杀、真机关机重启、跨数日、以及模拟 Cookie 被清理后客户端干净回登录页且不残留旧 CSRF/sessionTag 的证据 |
| E5 | 客户端兼容与版本门槛 | 全部在用客户端版本（含已安装 APK/iOS 包）具备完整 Cookie+CSRF+SessionTag 能力的审计数据；明确最低支持版本与强制升级方案 |
| E6 | 预发灰度与可观测回滚 | 预发环境 `bearer → both` 小流量灰度指标看板（401/403、`auth-credential-conflict`、CSRF/Origin 拒绝率）、告警规则、以及真做一次的 `cookie → both → bearer` 预发回滚演练记录 |
| E7 | 安全回归持续门禁 | Release 产物测试桥扫描、Origin/CSRF/SameSite/Secure/HttpOnly 合同测试、依赖安全门禁、日志脱敏扫描在每次发版 CI 持续全绿 |

---

## 7. 剩余风险清单

| 编号 | 剩余风险 | 影响 | 当前缓解 | 后续处理 |
|---|---|---|---|---|
| R-1 | **iOS 真机未验证** | 真机 WebKit 网络进程、Cookie 持久化时机、后台回收与模拟器可能存在差异 | 证据显式标记 `physicalDevice.verified=false`，决策结论限定在模拟器；生产不切 Cookie | 获取实体设备或 macOS 自托管真机 runner 后跑真机版验收（E1） |
| R-2 | **`capacitor://localhost` 自定义 scheme 下 Cookie 未验证** | 若未来移动端改回本地打包资源默认源，`Secure`/`__Host-` Cookie 在非 HTTPS scheme 下可能不可用或行为不同 | 当前生产默认使用 HTTPS `server.url`，本次验收与默认一致；报告明确不外推 | 真机上单独测 `capacitor://localhost`（含 Origin 精确匹配校验）；若不支持则固定 HTTPS `server.url` 架构（E2） |
| R-3 | **原生 Safari / ITP 与跨站上下文差异** | Safari ITP 策略差异；若页面源与 API 源跨站，`SameSite=Lax` 下跨站 POST 不携带 Cookie | 当前移动端 WebView 为同源 HTTPS `server.url`；服务端 Origin 白名单 + CSRF 双提交 | 原生 Safari 跑 E2E（E3）；确保生产 API 与页面同源并实测 |
| R-4 | **WebKit 持久化存储被系统清理/空间压力驱逐** | Cookie 提前消失导致用户被动退出登录（可用性影响，非安全性——服务端会话仍在但未认证即拒绝） | 已验证 HttpOnly/Secure 与退出清除可靠性；服务端会话 7 天过期与撤销正常 | 补「Cookie 被外部清除时客户端优雅回登录页、不循环 401」E2E（E4） |
| R-5 | **`WKHTTPCookieStoreObserver.cookiesDidChange` 对网络 Set-Cookie 实测零回调** | 若未来业务或调试工具依赖该 observer 同步 Cookie 状态会漏更新 | 验收不依赖它（`usedAsPassCriterion=false`），仅用 `getAllCookies` 完成回调与冷启动快照 | 在代码注释与运维文档中固化此结论；不把 observer 作为唯一状态源 |
| R-6 | **客户端旧版本只支持 Bearer** | 直接切 `cookie` 导致旧客户端 401/403 大面积不可用 | 生产保持默认 `bearer`；`both` 模式支持双凭据过渡 | 版本渗透率审计与强制升级门槛（E5）；迁移必须经 `both` 缓冲 |
| R-7 | **非 HttpOnly CSRF Cookie 在 XSS 下可被读取** | 双提交 CSRF 的固有特征：XSS 场景下攻击者可在同源内携带 CSRF 头；CSRF 机制防跨站伪造，不防 XSS 本身 | 会话 Cookie HttpOnly（JS 读不到会话凭据）；CSP 测试 `session-csp-r36` 等随 CI 通过 | 持续维护严格 CSP 与前端 XSS 审计，不放松 CSRF 要求 |
| R-8 | **GitHub Hosted CI 基础设施偶发**（macOS arm64 获取超时、Android 模拟器 OOM/SystemUI 慢、Windows TOCTOU 时序测试偶发） | 全量 CI 偶发非代码原因红，拉长验收周期 | 每次失败均查日志定位到具体行，区分真实代码失败与基础设施 flake，重跑原样代码验证 | 后续可将 CI 稳定性治理单独立项（不在本阶段改测试断言或阈值） |

---

## 8. 下一阶段建议

1. **先补真机与源形态证据，再讨论任何 Cookie 灰度**：在实体 iOS 设备（及 Android 实体机）上执行同一生命周期断言（可复用本阶段原生桥与阶段驱动设计，但桥仍只编进专用验收包）；同时明确移动端是否永久采用 HTTPS `server.url`，若采用 `capacitor://localhost` 必须单独做 Cookie 可用性验收。同步补原生 Safari 浏览器验收（对应 §6 E1–E3）。
2. **建立客户端兼容基线与强制升级门槛**：梳理当前线上已安装客户端版本对 Cookie/CSRF/`X-Session-Tag` 的支持矩阵；在未达到门槛前，生产 `AUTH_TRANSPORT` 继续保持默认 `bearer`，不开启 `AUTH_COOKIE_ROLLOUT_ACCEPTED`（对应 E5）。
3. **在预发以 `both` 作为唯一中间缓冲层做受控演练**：预发环境从 `bearer → both` 小范围灰度（仅测试账号/内部家庭），打通指标看板（401/403 分布、`auth-credential-conflict`、CSRF/Origin 拒绝码）与回滚告警；实际演练 `cookie → both`（无损保活）与 `cookie → both → bearer`（重新登录但数据/会话记录完整）后再评估是否具备 `both → cookie-only` 条件（对应 E6）。
4. **补两项客户端健壮性 E2E**：① WebKit 外部清理 Cookie 后客户端不陷入 401 循环、干净清除本地 `cookie-session:` 与 CSRF 并回到登录页；② 原生 Safari/多 WebView 场景下会话切换与退出不误伤其它会话（可复用现有 `X-Session-Tag` 测试骨架）。
5. **CI 基础设施稳定性治理（独立变更提案，不混入认证安全边界）**：针对 macOS runner 容量获取超时与 Android 模拟器 OOM/SystemUI 偶发，由团队评审是否调整模拟器内存/超时或失败隔离重跑策略；在治理前，评审者应结合每次失败的具体日志行与重跑结果判定，不把 runner 容量取消误判为产品失败。
6. **复核前冻结状态**：本次交付完成后立即停止——不合并 PR #2、不改 `main`、不部署生产、不修改生产认证默认值，等待 ChatGPT 独立复核（对应任务书第八节）。
