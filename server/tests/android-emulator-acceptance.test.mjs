// 第十七阶段：Android 模拟器验收脚本纯函数与覆盖矩阵单测（不依赖 Android 设备/SDK）
//
// 真实安装、启动与设备功能验收在 CI 的 android-emulator-acceptance Job（API 26/34/36 模拟器）执行。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CHECKS,
  TEST_SERVER_URL,
  TEST_SERVER_PORT,
  COOKIE_TEST_SERVER_URL,
  COOKIE_TEST_SERVER_PORT,
  PNG_BYTES,
  parseUiNodes,
  findDialogAction,
  summarizeChecks,
  isAppProcessDeathMessage,
  resolveAdbSerial,
  REQUIRED_CHECK_IDS,
  OPTIONAL_CHECK_IDS,
  evaluateAcceptanceGate,
  DeviceStateGuard,
  isEmulatorSerial,
  parseLockDisabled,
  findChooserFileNode,
  findChooserNavNode,
  findChooserConfirmNode,
  findChooserImageCandidate,
  chooserTapPoints,
  PNG_SHA256,
  CHOOSER_FIXTURE_NAME,
  parseContentQueryRows,
  evaluateMediaIndexRows,
  isChooserEmptyState,
  mediaQueryProjectionForApi,
  parseCurrentFocus,
  isAppInForeground,
  parseKeyguardShowing,
  isKeyguardShowing,
  wakeDeviceForInteraction,
  restoreSystemUiAfterPermissionStep,
  resolveSystemUiRecovery,
  waitForPermissionDialog,
  SYSTEM_UI_PROBE_CMD,
  parseSystemUiServiceDump,
  classifySystemUiProbe,
  probeSystemUiState,
  detectCrashDialogNodes,
  dismissSystemUiCrashDialogOnce,
  classifySystemUiRecoveryFailure,
  prepareAppInteraction,
  isTransientAdbFailure,
  NATIVE_COOKIE_BRIDGE,
  NATIVE_BRIDGE_MARKERS,
  ALLOWED_NATIVE_BRIDGE_METHODS,
  sha256Hex,
  parseSetCookie,
  redactSetCookieLine,
  redactCookie,
  redactCookies,
  redactLocalStorage,
  summarizeNativeInspect,
  sanitizeSensitiveText,
  scanSensitiveText,
  scanArtifactDirectory,
  androidBuildOverlayJournalPath,
  writeAndroidBuildOverlayJournal,
  readAndroidBuildOverlayJournal,
  clearAndroidBuildOverlayJournal,
  recoverAndroidBuildOverlay
} from '../../scripts/android-emulator-acceptance.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')

test('模拟器验收脚本配置：仅通过 adb reverse 映射 localhost 安全上下文隔离测试源，不触碰生产地址/真实数据', () => {
  assert.equal(TEST_SERVER_PORT, 3100)
  assert.equal(TEST_SERVER_URL, 'http://localhost:3100')
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  assert.doesNotMatch(src, /10\.0\.2\.2/, '设备侧必须经 adb reverse 使用 localhost 安全上下文（getUserMedia/Service Worker 需要），不得回退为非安全 http 源')
  assert.match(src, /\.adb\(\['reverse',\s*`tcp:\$\{TEST_SERVER_PORT\}`/, '必须在运行验收前建立 adb reverse 端口映射')
  assert.match(src, /reverse', '--remove'/, '验收结束必须清理 adb reverse 映射')
  assert.match(src, /CAPACITOR_SERVER_URL: serverUrl/, '构建验收 APK 必须通过 CAPACITOR_SERVER_URL 覆盖测试服务地址')
  assert.match(src, /const serverUrl = cookieMode \? COOKIE_TEST_SERVER_URL : TEST_SERVER_URL/, 'Bearer/Cookie 两种验收构建必须分别使用严格隔离的 localhost 测试源')
  assert.doesNotMatch(src, /familyvault\.app\.workbuddy\.host/, '模拟器验收脚本不得指向生产域名')
  assert.match(src, /mkdtempSync\(path\.join\(os\.tmpdir\(\), 'fv-emu-server-'\)\)/, '验收服务端必须使用临时目录（临时数据库/上传目录）')
  assert.match(src, /restore|恢复 AndroidManifest/, '构建后必须恢复被测试覆盖修改的 AndroidManifest.xml')
  assert.equal(fs.readFileSync(path.join(ROOT, 'client/android/app/src/main/AndroidManifest.xml'), 'utf8').includes('networkSecurityConfig'), false, '仓库内 AndroidManifest.xml 不得残留测试用 networkSecurityConfig')
  assert.equal(fs.existsSync(path.join(ROOT, 'client/android/app/src/main/res/xml/network_security_config.xml')), false, '仓库内不得存在测试生成的 network_security_config.xml')
  // API 26 旧模拟器 SystemUI 崩溃弹窗会长期遮挡权限弹窗，验收前需隐藏系统错误弹窗
  assert.match(src, /settings put global hide_error_dialogs 1/, '模拟器验收需隐藏系统崩溃/ANR 错误弹窗，避免遮挡权限弹窗')
  // WebView 调试连接中断（渲染进程重建等）时需重建独立 CDP 连接并重试一次
  assert.match(src, /async reconnect\(/, 'WebView 调试连接中断后必须支持重连')
  assert.match(src, /async function cdpSend\(/, '页面求值与导航必须经统一的 CDP 重连重试封装')
  // 真实 PNG 测试夹具必须是合法 PNG 魔数
  assert.equal(PNG_BYTES.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
})

test('第四十一阶段 Cookie WebView 验收：HTTPS localhost 隔离源、原生 Cookie 存储证据与必需项', () => {
  assert.equal(COOKIE_TEST_SERVER_PORT, 3101)
  assert.equal(COOKIE_TEST_SERVER_URL, 'https://localhost:3101')
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  assert.match(src, /Network\.getAllCookies/, '必须通过 CDP 读取 Android 原生 WebView Cookie 存储')
  assert.match(src, /res\.getHeader\('set-cookie'\)/, 'CDP responseReceived 不含 Set-Cookie，必须记录真实 HTTPS 响应实际写出的 Set-Cookie 头')
  // 第四十六阶段：彻底移除对 SystemUI 的 force-stop（会命中 AMS 刚 fork 的新进程并留下无服务僵尸）
  assert.doesNotMatch(src, /am force-stop com\.android\.systemui/, '验收脚本不得对 SystemUI 执行任何 force-stop（包括权限弹窗循环与恢复流程）')
  assert.doesNotMatch(src, /device\.shell\(`?['"]am force-stop com\.android\.systemui/, '不得通过 adb shell 强停 SystemUI')
  assert.match(src, /__fvRecProbe/, '录音上传前必须通过测试探针确认 MediaRecorder 已启动并产生首个非空分片，避免未就绪即停止')
  // 第四十一阶段补修：持久化必须由原生 CookieManager.flush() 同步，不得以固定等待作为判据
  assert.doesNotMatch(src, /waitCookieStoreDurable/, '不得保留固定等待批量提交窗口的旧实现')
  assert.doesNotMatch(src, /cookieStoreCommitWaitMs/, '证据不得再记录固定等待时间作为持久化判据')
  assert.doesNotMatch(src, /38000/, '不得以 38000ms 固定等待代替原生 CookieManager.flush()')
  assert.match(src, /fvInspectCookies/, '必须通过原生桥调用 CookieManager.getCookie 校验 Cookie 名称/存在状态/摘要')
  assert.match(src, /fvFlushCookies/, '必须通过原生桥调用 CookieManager.flush() 同步持久化')
  assert.match(src, /assertNativeState\(nativeBeforeFlush, nativeAfterFlush, true/, '注册后 flush 前后必须复核 Cookie 摘要一致')
  assert.match(src, /assertNativeState\(logoutNativeBefore, logoutNativeAfter, false/, '退出后 flush 前后必须复核 Cookie 已清除')
  assert.match(src, /forceStopAfterFlush: true/, 'flush 成功并复核后才允许 force-stop')
  assert.match(src, /scanArtifactDirectory\(outDir/, '证据写入后必须扫描输出目录，确保无 JWT/CSRF/Cookie 原始值')
  for (const marker of NATIVE_BRIDGE_MARKERS) {
    assert.ok(src.includes(marker), `验收脚本必须声明原生桥接标记 ${marker}`)
  }
  // Java 原生桥源集：仅验收构建编译，提供 getCookie/flush，且不提供写入方法、不返回原始值
  const bridgeJava = fs.readFileSync(path.join(ROOT, 'client/android/app/src/acceptanceBridge/java/com/familyvault/app/AcceptanceCookieBridge.java'), 'utf8')
  assert.match(bridgeJava, /CookieManager\.getInstance\(\)/, '原生桥必须获取 Android 原生 CookieManager 单例')
  assert.match(bridgeJava, /manager\.flush\(\)|cookieManager\.flush\(\)/, '原生桥必须调用 CookieManager.flush() 落盘')
  assert.match(bridgeJava, /manager\.getCookie\(url\)/, '原生桥必须调用 CookieManager.getCookie(url) 检查 Cookie 状态')
  assert.match(bridgeJava, /@JavascriptInterface/, '原生桥方法必须带 @JavascriptInterface')
  assert.match(bridgeJava, /fvFlushCookies/, '原生桥必须暴露 flush 方法')
  assert.match(bridgeJava, /fvInspectCookies/, '原生桥必须暴露 inspect 方法')
  assert.match(bridgeJava, /Looper\.getMainLooper\(\)\.getThread\(\)/, '原生桥必须记录并校验 flush 不在主线程执行')
  assert.match(bridgeJava, /"fv-cookie-io"/, '原生桥必须在专用后台线程执行 flush')
  assert.match(bridgeJava, /runOnMain\(\(\) -> inspectJson\(url\)\)/, 'getCookie 读取必须派发到主线程执行（API 26 WebView 69 非主线程调用返回 null），flush 仍在后台线程')
  assert.match(bridgeJava, /Looper\.myLooper\(\) == Looper\.getMainLooper\(\)/, '主线程派发需兼容已在主线程的调用')
  assert.doesNotMatch(bridgeJava, /setCookie\s*\(|removeAllCookies|removeSessionCookies/, '原生桥不得提供任意 Cookie 写入/删除接口')
  assert.doesNotMatch(bridgeJava, /["']value["']\s*,/, '原生桥不得返回 Cookie 原始值字段')
  assert.match(bridgeJava, /sha256Hex/, '原生桥只能返回 Cookie 值的 SHA-256 摘要')
  assert.match(bridgeJava, /rawValueIncluded", false|rawValueIncluded.*false/, '原生桥响应必须声明未包含原始值')
  // 正式构建（standardBridge）MainActivity 不得引用测试桥；验收构建（acceptanceBridge）才注册
  const standardMain = fs.readFileSync(path.join(ROOT, 'client/android/app/src/standardBridge/java/com/familyvault/app/MainActivity.java'), 'utf8')
  const acceptanceMain = fs.readFileSync(path.join(ROOT, 'client/android/app/src/acceptanceBridge/java/com/familyvault/app/MainActivity.java'), 'utf8')
  assert.doesNotMatch(standardMain, /AcceptanceCookieBridge|__fvNativeCookieBridge/, '正式构建 MainActivity 不得包含任何测试桥接引用')
  assert.match(acceptanceMain, /AcceptanceCookieBridge\.install\(webView\)/, '验收构建 MainActivity 必须在 WebView 加载前安装原生测试桥')
  assert.equal(fs.existsSync(path.join(ROOT, 'client/android/app/src/main/java/com/familyvault/app/MainActivity.java')), false, 'MainActivity 不得留在 main 源集，避免正式构建与验收构建同时编译')
  const appGradle = fs.readFileSync(path.join(ROOT, 'client/android/app/build.gradle'), 'utf8')
  assert.match(appGradle, /findProperty\('fvAcceptanceCookieBridge'\)/, 'Gradle 必须按 fvAcceptanceCookieBridge 属性切换源集')
  assert.match(appGradle, /src\/acceptanceBridge\/java/, '验收源集必须在显式属性开启时加入')
  assert.match(appGradle, /src\/standardBridge\/java/, '正式构建默认只使用 standardBridge 源集')
  // 第四十一阶段收尾：验收桥不可通过环境变量启用，且 Release 构建必须提前失败（不依赖构建后 dex 扫描）
  assert.doesNotMatch(appGradle, /findProperty\('fvAcceptanceCookieBridge'\)\s*\?:\s*System\.getenv\('FV_ACCEPTANCE_COOKIE_BRIDGE'\)/, 'Gradle 不得再通过 FV_ACCEPTANCE_COOKIE_BRIDGE 环境变量启用验收桥')
  assert.match(appGradle, /FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED/, 'Gradle 必须在 Release 构建启用验收桥时以固定标记提前失败')
  assert.match(appGradle, /gradle\.startParameter\.taskNames/, 'Gradle 必须在配置期检查请求任务，拒绝 Release/聚合任务启用验收桥')
  assert.match(appGradle, /gradle\.taskGraph\.whenReady/, 'Gradle 必须在任务图期再次阻断 Release 任务启用验收桥')
  assert.match(appGradle, /ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge/, 'Gradle 必须拒绝环境变量投影启用验收桥')
  assert.match(src, /delete gradleEnv\.FV_ACCEPTANCE_COOKIE_BRIDGE/, '验收脚本构建子进程不得继承 FV_ACCEPTANCE_COOKIE_BRIDGE 环境变量')
  assert.match(src, /delete gradleEnv\.ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge/, '验收脚本构建子进程不得继承 Gradle 环境变量投影')
  assert.match(src, /'-PfvAcceptanceCookieBridge=true'/, 'Cookie 验收构建必须显式传入 -PfvAcceptanceCookieBridge=true')
  assert.match(src, /scanApkForBridgeMarkers\(apkPath\)/, '验收构建必须检查 APK dex 是否包含原生桥标记')
  // 文档/CI/脚本验收参数必须一致：实际 CLI 为 --cookie-acceptance，不得残留 --cookie-webview
  for (const rel of ['docs/RELEASE_OPERATIONS_RUNBOOK.md', 'docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md']) {
    const doc = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.doesNotMatch(doc, /--cookie-webview\b/, `${rel} 不得引用不存在的 --cookie-webview 参数`)
    assert.match(doc, /--cookie-acceptance/, `${rel} 必须记录实际 CLI 参数 --cookie-acceptance`)
  }
  const ciYml = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  assert.match(ciYml, /--cookie-acceptance --build-only/, 'CI 构建步骤必须使用 --cookie-acceptance --build-only')
  assert.match(ciYml, /--cookie-acceptance --run --api-level/, 'CI 运行步骤必须使用 --cookie-acceptance --run --api-level')
  assert.doesNotMatch(ciYml, /--cookie-webview\b/, 'CI 不得引用不存在的 --cookie-webview 参数')
  assert.doesNotMatch(src, /AUTH_COOKIE_SECURE.*'false'/, '不得为通过验收关闭 Secure')
  assert.match(src, /await prepareAppInteraction\(device, \{ verifySystemUi: Number\(apiLevel\) === 26, label: '授权后录音前' \}\)/, '录音上传前必须把应用稳定带到可交互前台（API 26 先核实 SystemUI 服务绑定），避免失焦/后台 Activity 下 WebView 权限结果被延迟导致 getUserMedia 挂起')
  assert.match(src, /isAppInForeground/, '前台判定必须基于系统窗口焦点（mCurrentFocus），不得凭应用内状态或仅 ResumedActivity 推断')
  assert.match(src, /dismissSystemCrashDialogs/, '交互前必须关闭可能抢占焦点的系统崩溃弹窗')
  assert.match(src, /wakeDeviceForInteraction\(device\)/, '交互前必须先唤醒可能休眠的设备（KEYCODE_WAKEUP），避免恢复后立即被暂停')
  assert.doesNotMatch(src, /device\.shell\('wm dismiss-keyguard'\)/, 'API 26 shell 无 CONTROL_KEYGUARD 权限，不得再依赖会被拒绝的 wm dismiss-keyguard')
  assert.match(src, /isKeyguardShowing\(device\)/, '解锁前后必须只读探测锁屏状态，不能用未知状态冒充已解锁')
  assert.match(src, /device\.keyevent\(82\)/, '锁屏态必须使用与用户输入等价的 MENU 键解锁（幂等且无需额外权限）')
  assert.match(src, /startApp\(20000\)/, '交互恢复中的 am start 必须设置单轮超时，避免锁屏态每轮挂起 60s 掩盖失败阶段')
  // 第四十六阶段：SystemUI 恢复以服务绑定（SystemUIService + KeyguardService）为唯一判据，状态机覆盖
  // 进程重启 / PID 复用 / 服务未绑定 / 崩溃循环（僵尸态）/ dumpsys 不可读，并且只点击 Close app、零 force-stop。
  assert.match(src, /resolveSystemUiRecovery\(device, \{ maxAttempts: 2, retryGapMs: 1500 \}\)/, 'API 26 权限弹窗验证后必须经有限次服务绑定确认 SystemUI 恢复，并用同一确认作为录音前的前置门禁')
  assert.match(src, /export async function restoreSystemUiAfterPermissionStep\(device, \{/, 'SystemUI 恢复判定必须以服务绑定状态机导出供单测/竞态回归验证')
  assert.match(src, /pidof com\.android\.systemui; echo __FV_SYSTEMUI_SERVICES__; dumpsys activity services com\.android\.systemui/, 'SystemUI 探针必须同时读取 pidof 与 dumpsys activity services（核实服务绑定，不能只看 pid）')
  assert.match(src, /export function parseSystemUiServiceDump\(/, '必须解析 SystemUIService 与 KeyguardService 的 ServiceRecord')
  assert.match(src, /export function classifySystemUiProbe\(/, '必须按服务绑定状态区分 bound/starting/restarting/process-only/unverified/dead')
  assert.match(src, /code === 'bound'|state: 'bound'|state === 'bound'/, '只有服务稳定绑定的状态才可判定恢复成功')
  assert.match(src, /kgConnected = kg \? \(kg\.received === true \|\| kg\.hasBound === true\)/, 'KeyguardService 必须核验 received 或 hasBound 的实际连接状态')
  assert.match(src, /pidReuseDetected/, '必须检测同一 pid 对应不同 SystemUI ProcessRecord 的 PID 复用')
  assert.match(src, /'process-without-services'/, '必须单独识别“进程存在但服务不存在”的僵尸态')
  assert.match(src, /'crash-loop'/, '必须单独识别 SystemUI 崩溃循环')
  assert.match(src, /'service-unbound'/, '必须单独识别服务未绑定')
  assert.match(src, /export async function waitForPermissionDialog\(/, '权限弹窗与 SystemUI 崩溃弹窗必须由独立状态机处理')
  assert.match(src, /dismissSystemUiCrashDialogOnce\(device, dialogNodes\)/, '崩溃弹窗必须由统一函数处理（只点击 Close app，不得含 Wait，不得 force-stop）')
  assert.match(src, /detectCrashDialogNodes/, '崩溃弹窗识别必须集中到统一函数')
  assert.match(src, /SystemUI 恢复失败（\$\{recovered\.reason\}）/, 'SystemUI 恢复失败必须明确失败并携带失败归类，不得伪造成功')
  assert.match(src, /SystemUI state=\$\{sysUiProbe\.state\} pid=\$\{sysUiProbe\.pid \|\| 'none'\}/, '交互准备失败诊断必须输出服务绑定状态（state/pid）而非仅 pidof')
  assert.match(src, /'SystemUI 已确认恢复：'|\`SystemUI 已确认恢复：\$\{recovered\.message\}；\`/, '恢复成功必须记录服务绑定确认信息')
  assert.match(src, /mWakefulness=/, '前台准备失败诊断必须包含电源/唤醒状态，便于区分休眠与窗口失焦')
  assert.match(src, /collectInteractionDiagnostics\(device\)/, '前台准备失败必须采集电源/窗口策略/Activity 栈诊断，区分休眠、锁屏遮挡与栈状态卡死')
  assert.match(src, /failure-system-state\.json/, 'Bearer 验收失败现场必须落盘完整系统状态（电源/窗口策略/Activity 栈）供复核')
  assert.match(src, /device\.keyevent\(3\)/, '前台恢复重试必须包含 Home 再切回的应用栈重置尝试')
  assert.match(src, /AUTH_COOKIE_ROLLOUT_ACCEPTED: 'true'/, 'Cookie 验收服务端必须显式设置隔离验收开关')
  assert.match(src, /cleartextTrafficPermitted="false"/, 'Cookie 验收 APK 不得开启明文流量')
  assert.match(src, /assert\.equal\(env\.secure, true/, 'WebView 必须满足 Secure Cookie 的安全上下文条件')
  assert.match(src, /device\.forceStop\(\)/, '必须通过原生进程强杀重启验证 Cookie 持久化')
  assert.match(src, /oldCookieReplayStatus/, '必须验证退出后旧 Cookie 直接请求服务端返回 401')
  assert.doesNotMatch(src, /AUTH_COOKIE_SECURE.*'false'/, '不得为通过验收关闭 Secure')
  assert.match(src, /@raw\/r41_test_ca/, '隔离验收 APK 必须通过 network_security_config 注入测试 CA 信任锚（仅验收构建）')
  assert.match(src, /replace\(\s*\/<application\\b\//, 'manifest 注入必须用单词边界匹配多行 <application 标签（固定空格会静默注入失败）')
  assert.match(src, /resolveCookieCertDir/, '构建与运行阶段必须共享同一测试证书目录，保证信任锚与服务端证书一致')
  assert.match(src, /r41_test_ca\.pem.*rmSync|rmSync\(cookieCaRawPath/, '构建结束后必须清理测试 CA 原始资源，不得残留仓库')
  assert.equal(fs.existsSync(path.join(ROOT, 'client/android/app/src/main/res/raw/r41_test_ca.pem')), false, '仓库内不得残留测试 CA 资源文件')
  // 验收结果写入后必须保证进程退出：结果/证据已同步落盘，残留句柄（WebView keep-alive TLS、CDP WebSocket 等）
  // 不得让 CI 步骤在验收已通过后继续挂起到超时
  assert.match(src, /getActiveResourcesInfo/, '验收结束后必须处理残留句柄并强制退出，避免验收已通过但进程不退出导致 CI 步骤挂起')
  assert.match(src, /process\.exitCode = exitCode/, '入口必须以退出码反映验收结论，失败时不得误报成功')
  assert.doesNotMatch(src, /if \(!result\.ok\) process\.exit\(1\)/, '结果写入后不得在 main 内部提前 process.exit（交由入口统一处理）')
})

test('第四十一阶段补修：Cookie 证据脱敏（SHA-256 摘要）与敏感信息扫描', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIiwic2lkIjoiYWJjIn0.c2lnbmF0dXJl'
  const csrf = 'a'.repeat(64)
  const cookieHeader = `__Host-fv_session=${jwt}; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax`
  const parsed = parseSetCookie(cookieHeader)
  assert.equal(parsed.name, '__Host-fv_session')
  assert.equal(parsed.attributes.path, '/')
  assert.equal(parsed.attributes.maxAge, 604800)
  assert.equal(parsed.attributes.httpOnly, true)
  assert.equal(parsed.attributes.secure, true)
  assert.equal(parsed.attributes.sameSite, 'Lax')
  assert.equal(parsed.attributes.domain, null)
  assert.equal(parsed.valueSha256, sha256Hex(jwt))
  assert.equal(parsed.valueLength, jwt.length)
  assert.equal(parsed.value, undefined, '脱敏解析结果不得携带原始值')
  assert.equal(JSON.stringify(parsed).includes(jwt), false, '脱敏结果不得包含原始 JWT')
  const redacted = redactSetCookieLine(cookieHeader)
  assert.equal(JSON.stringify(redacted).includes(jwt), false)
  const csrfRedacted = redactSetCookieLine(`__Host-fv_csrf=${csrf}; Path=/; Max-Age=604800; Secure; SameSite=Lax`)
  assert.equal(csrfRedacted.attributes.httpOnly, false)
  assert.equal(JSON.stringify(csrfRedacted).includes(csrf), false, '脱敏结果不得包含原始 CSRF 令牌')
  // 清除 Cookie（退出登录）：属性仍完整保留用于断言
  const cleared = redactSetCookieLine('__Host-fv_session=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax')
  assert.equal(cleared.valueLength, 0)
  assert.equal(cleared.attributes.maxAge, 0)
  assert.equal(cleared.attributes.httpOnly, true)
  // CDP 原生 Cookie 存储脱敏
  const cookie = redactCookie({ name: '__Host-fv_session', value: jwt, domain: 'localhost', path: '/', httpOnly: true, secure: true, sameSite: 'Lax', expires: 999 })
  assert.equal(cookie.valueSha256, sha256Hex(jwt))
  assert.equal(cookie.name, '__Host-fv_session')
  assert.equal(JSON.stringify(cookie).includes(jwt), false, 'CDP Cookie 证据不得包含原始 JWT')
  assert.equal(redactCookies([cookie]).length, 1)
  // 原生桥返回摘要（不信任原始值透传）：只保留名称/存在状态/长度/摘要
  const summary = summarizeNativeInspect({ ok: true, cookies: [{ name: '__Host-fv_session', present: true, valueLength: jwt.length, valueSha256: sha256Hex(jwt), value: jwt }], otherCookies: [] })
  assert.equal(summary.cookies['__Host-fv_session'].valueSha256, sha256Hex(jwt))
  assert.equal(summary.cookies['__Host-fv_session'].value, undefined, '原生桥摘要不得透传原始值')
  assert.equal(JSON.stringify(summary).includes(jwt), false)
  // localStorage 证据：CSRF 双提交令牌 / JWT 形态值只保留摘要；非凭据会话标记保留
  const ls = redactLocalStorage({
    familyvault_auth_token: 'cookie-session:0123456789abcdef0123456789abcdef',
    familyvault_csrf_token: csrf,
    familyvault_auth_transport: 'cookie',
    familyvault_csrf_cookie_name: '__Host-fv_csrf'
  })
  assert.match(ls.familyvault_csrf_token, /^sha256:[0-9a-f]{64}$/)
  assert.equal(JSON.stringify(ls).includes(csrf), false, 'localStorage 证据不得包含原始 CSRF 令牌')
  assert.equal(ls.familyvault_csrf_token__redaction.valueSha256, sha256Hex(csrf))
  assert.equal(ls.familyvault_auth_token, 'cookie-session:0123456789abcdef0123456789abcdef')
  assert.equal(ls.familyvault_auth_transport, 'cookie')
  assert.equal(ls.familyvault_csrf_cookie_name, '__Host-fv_csrf')
  assert.match(redactLocalStorage({ other_token: jwt }).other_token, /^sha256:[0-9a-f]{64}$/)
  // 日志脱敏：JWT、Cookie 赋值、已知敏感值全部替换为摘要标记且不可还原
  const log = `2026-12-27 D/WebView: Set-Cookie __Host-fv_session=${jwt}; Path=/\nCookie: __Host-fv_csrf=${csrf}\ntoken=${jwt}`
  const san = sanitizeSensitiveText(log, [jwt, csrf])
  assert.equal(san.text.includes(jwt), false)
  assert.equal(san.text.includes(csrf), false)
  assert.ok(san.redactions.total >= 2)
  assert.equal(san.redactions.knownSecrets, 2)
  assert.match(san.text, /__Host-fv_session=\[REDACTED:sha256:[0-9a-f]{16}\]/)
  assert.deepEqual(scanSensitiveText(san.text, [jwt, csrf]), [])
  // 扫描命中检测（不返回命中值本身）
  assert.ok(scanSensitiveText(log, [jwt, csrf]).some(h => h.type === 'jwt-pattern'))
  assert.ok(scanSensitiveText(`x __Host-fv_csrf=${csrf}`, [csrf]).some(h => h.type === 'cookie-value-assignment'))
  assert.ok(scanSensitiveText(`prefix ${jwt} suffix`, [jwt]).some(h => h.type === 'known-secret'))
  // 输出目录扫描：脱敏 JSON/日志/截图字节全部通过；原始值残留则失败
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r41-redact-'))
  try {
    fs.writeFileSync(path.join(tmp, 'cookie-webview-evidence.json'), JSON.stringify({ setCookies: [redacted], nativeCookies: [cookie], logSanitization: san.redactions }))
    fs.writeFileSync(path.join(tmp, 'cookie-webview-logcat.txt'), san.text)
    fs.writeFileSync(path.join(tmp, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, ...Buffer.from('ui screenshot')]))
    const clean = scanArtifactDirectory(tmp, { exclude: ['result.json'], secrets: [jwt, csrf] })
    assert.equal(clean.ok, true, JSON.stringify(clean.hits))
    assert.equal(clean.filesScanned.length, 3)
    assert.ok(clean.filesScanned.some(f => f.name === 'shot.png' && f.kind === 'binary'))
    fs.writeFileSync(path.join(tmp, 'leak.txt'), `raw cookie __Host-fv_session=${jwt}`)
    const dirty = scanArtifactDirectory(tmp, { secrets: [jwt, csrf] })
    assert.equal(dirty.ok, false)
    assert.ok(dirty.hits.some(h => h.file === 'leak.txt'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  assert.equal(NATIVE_COOKIE_BRIDGE, '__fvNativeCookieBridge')
  assert.deepEqual([...ALLOWED_NATIVE_BRIDGE_METHODS], ['fvInspectCookies', 'fvFlushCookies'])
})

test('第四十一阶段补修：WebView < 74 getCookie 平台缺陷（SameSite 被默认 CookieOptions 排除）的显式降级验证', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  // 平台缺陷边界：Chromium M74 起 CookieManager.getCookie 才显式设置 SAME_SITE_STRICT 上下文
  assert.match(src, /WEBVIEW_GETCOOKIE_SAMESITE_FIX_MAJOR = 74/, '必须明确 WebView getCookie 返回 SameSite Cookie 的修复版本为 74')
  assert.match(src, /getCookieIncludesSameSiteCookies/, '必须依据 WebView 版本判定 getCookie 是否可用于 SameSite Cookie')
  assert.match(src, /code: 'webview-getcookie-excludes-samesite'/, '必须在证据中显式记录 getCookie 平台缺陷，不得静默跳过')
  assert.match(src, /getCookieStillInvokedAndRecorded: true/, '降级路径仍必须调用并记录 getCookie 结果')
  assert.match(src, /dumpsys webviewupdate/, '必须通过 dumpsys webviewupdate 探测 WebView 提供方版本')
  // 降级验证链：document.cookie（CSRF）+ CDP 原生存储 + flush 后 SQLite 落盘扫描，且不得保存原始值
  assert.match(src, /const assertLegacyCookiePresence = /, '必须提供降级路径的存在性断言（document.cookie 摘要对照 CDP 原生存储）')
  assert.match(src, /document\.cookie/, '降级路径必须读取 document.cookie 验证非 HttpOnly 的 CSRF Cookie')
  assert.match(src, /valueSha256: value \? sha256Hex\(value\) : ''/, 'document.cookie 观测只允许保存 SHA-256 摘要，不得保存原始值')
  assert.match(src, /rawValueStored: false/, 'document.cookie 观测证据必须声明不保存原始值')
  assert.match(src, /const readWebViewCookieStore = /, '必须提供 WebView 原生 Cookie SQLite 存储只读扫描（证明 flush 落盘）')
  assert.match(src, /run-as \$\{PKG\} sh -c 'find app_webview -type f/, '必须以 run-as 只读扫描应用私有目录中的 WebView Cookie 存储文件')
  assert.match(src, /sessionNamePersisted: text\.includes\('__Host-fv_session'\)/, '必须扫描 __Host-fv_session 名称标记')
  assert.match(src, /csrfNamePersisted: text\.includes\('__Host-fv_csrf'\)/, '必须扫描 __Host-fv_csrf 名称标记')
  assert.match(src, /encoding: 'latin1'/, '读取 SQLite 字节必须使用 latin1 保留字节映射，避免 UTF-8 解码破坏二进制')
  assert.match(src, /注册后 flush 后 WebView 原生 Cookie 存储未落盘 __Host-fv_session/, '降级路径必须在 flush 后断言会话 Cookie 已落盘')
  // 降级路径仍需 flush 成功且复核后才能强杀；WebView >= 74 仍使用严格 getCookie 链
  assert.match(src, /if \(!legacyGetCookie\) \{\s*nativeBeforeFlush = await waitNativeCookieState\(\{ present: true, label: '注册后原生 getCookie' \}\)/, 'WebView >= 74 必须保持 getCookie 严格断言')
  assert.match(src, /verificationSource: legacyGetCookie \? 'document\.cookie\+cdp\+webview-cookie-sqlite' : 'CookieManager\.getCookie'/, '证据必须区分严格 getCookie 与平台缺陷降级验证来源')
  assert.match(src, /assert\.equal\(doc\.session\.present, false, `\$\{stage\}：HttpOnly 会话 Cookie 不得出现在 document\.cookie`\)/, '必须断言 HttpOnly 会话 Cookie 不出现在 document.cookie')
  assert.match(src, /退出后 document\.cookie 不得再包含|assertLegacyCookiePresence\(docLogoutBefore, \[\], false, '退出后'\)/, '降级路径退出后必须复核 document.cookie 已清除')
  assert.match(src, /assertLegacyCookiePresence\(docAfterLogoutRestart, \[\], false, '退出重启后'\)/, '降级路径退出重启后必须复核 Cookie 不复活')
  // 不得通过修改 Cookie 属性（去掉 SameSite/Secure/HttpOnly）绕过平台缺陷
  assert.match(src, /assert\.match\(line, \/SameSite=Lax\/\)/, '不得移除 SameSite=Lax 来绕过 getCookie 平台缺陷')
  assert.doesNotMatch(src, /SameSite=None/, '不得把 Cookie 改为 SameSite=None 绕过缺陷')
  assert.doesNotMatch(src, /setCookie\s*\(/, '验收脚本不得直接写入/篡改 Cookie（setCookie 仅存在于原生桥禁止列表）')
  // 原生桥短暂不可见（路由切换瞬间的求值上下文）需在时间窗内重试并输出页面诊断，永久缺失仍失败
  assert.match(src, /const callNativeBridgeWithRetry = async/, '原生桥调用必须对短暂不可见提供时间窗重试')
  assert.match(src, /const BRIDGE_MISSING_RE = \/不存在原生 Cookie 测试桥\//, '仅桥对象不可见允许重试，其余错误立即失败')
  assert.match(src, /bridgeType: typeof bridge/, '桥缺失错误必须附带页面诊断（href/readyState/bridge 类型/方法名）')
  assert.match(src, /bridgeMethods: bridge && \(typeof bridge === 'object' \|\| typeof bridge === 'function'\) \? Object\.keys\(bridge\) : \[\]/, '诊断只能返回方法名，不得返回值')
})

test('第四十六阶段（API 34 Cookie 桥首文档竞态修复）：验收 MainActivity 必须在 Capacitor 首个 loadUrl 之前注册原生测试桥，且安装状态按 WebView 实例幂等', () => {
  const acceptanceMain = fs.readFileSync(path.join(ROOT, 'client/android/app/src/acceptanceBridge/java/com/familyvault/app/MainActivity.java'), 'utf8')
  const bridgeJava = fs.readFileSync(path.join(ROOT, 'client/android/app/src/acceptanceBridge/java/com/familyvault/app/AcceptanceCookieBridge.java'), 'utf8')
  const standardMain = fs.readFileSync(path.join(ROOT, 'client/android/app/src/standardBridge/java/com/familyvault/app/MainActivity.java'), 'utf8')
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')

  // 根因：BridgeActivity.onCreate 先 setContentView（布局含 R.id.webview）再调用 this.load()，
  // 而 load() 内创建 Bridge 会立即 webView.loadUrl(appUrl)。此前在 super.onCreate() 之后才 install，
  // addJavascriptInterface 晚于首个 loadUrl，WebView 113（API 34）偶发首文档丢失 JS 接口且 SPA 不重建文档。
  assert.match(acceptanceMain, /@Override\s+protected void load\(\)\s*\{/, '验收 MainActivity 必须覆写 load() 以在 Bridge 创建/首个 loadUrl 之前注册测试桥')
  const loadBody = acceptanceMain.slice(acceptanceMain.indexOf('protected void load()'))
  const installIdx = loadBody.indexOf('AcceptanceCookieBridge.install(webView)')
  const superLoadIdx = loadBody.indexOf('super.load()')
  assert.ok(installIdx >= 0, 'load() 覆写内必须调用 AcceptanceCookieBridge.install(webView)')
  assert.ok(superLoadIdx > installIdx, '必须先 install 再调用 super.load()（super.load() 会立即 loadUrl 首个文档）')
  assert.match(acceptanceMain, /findViewById\(com\.getcapacitor\.android\.R\.id\.webview\)/, 'load() 覆写必须从已 setContentView 的 Capacitor 布局取 R.id.webview（此时 WebView 已存在且尚未 loadUrl）')
  assert.doesNotMatch(standardMain, /AcceptanceCookieBridge|protected void load\(\)/, '正式构建 MainActivity 不得包含测试桥或其 load() 覆写')

  // 安装状态必须按 WebView 实例幂等：进程级布尔会让 Activity/WebView 重建后的新实例被误判为已安装而永久缺少测试桥
  assert.doesNotMatch(bridgeJava, /AtomicBoolean\s+INSTALLED\b/, '不得使用进程级布尔 INSTALLED 阻止新 WebView 重新注册测试桥')
  assert.match(bridgeJava, /Map<WebView, Boolean>\s+INSTALLED_WEBVIEWS\s*=\s*Collections\.synchronizedMap\(new WeakHashMap<>\(\)\)/, '安装状态必须按 WebView 实例记录（WeakHashMap，键弱引用不阻止回收）')
  assert.match(bridgeJava, /if \(INSTALLED_WEBVIEWS\.containsKey\(webView\)\) return;/, '同一 WebView 重复 install 必须幂等')
  assert.match(bridgeJava, /INSTALLED_WEBVIEWS\.put\(webView, Boolean\.TRUE\)/, '注册成功后记录该 WebView 实例已安装')

  // 脚本：首个文档（注册前）即探测原生桥可见性，证明桥在首文档存在而不是依赖注册后的 8s 重试
  assert.match(src, /nativeInspect\('启动首屏原生桥探活'\)/, 'Cookie 验收必须在注册前探测首屏原生桥可见性')
  assert.match(src, /nativeBridgeStartupProbe\s*=\s*\{[\s\S]*?checkedAt: 'first-route-ready-before-register'/, '证据必须记录首屏桥探测（注册前）')
  const startupIdx = src.indexOf("nativeInspect('启动首屏原生桥探活')")
  const registerIdx = src.indexOf("shot('cookie-01-register')")
  assert.ok(startupIdx > 0 && registerIdx > startupIdx, '首屏桥探测必须发生在提交注册表单（cookie-01-register 截图）之前')
})

test('应用可交互前台判定（第四十一阶段修复）：必须由系统窗口焦点指向本应用证明，ResumedActivity/页面内状态不足以证明', () => {
  const dev = focusInfo => ({ device: 1, focusInfo: () => focusInfo })
  // 可交互前台：mCurrentFocus 窗口即本应用 MainActivity
  assert.equal(isAppInForeground(dev('  mCurrentFocus=Window{1af9f1d u0 com.familyvault.app/com.familyvault.app.MainActivity}\n  mResumedActivity: ActivityRecord{9576db7 u0 com.familyvault.app/.MainActivity t6}')), true)
  // Android 10+ dumpsys 格式（ResumedActivity 字段无 m 前缀）同样成立
  assert.equal(isAppInForeground(dev('mCurrentFocus=Window{cf8eb82 u0 com.familyvault.app/com.familyvault.app.MainActivity}\nResumedActivity: ActivityRecord{abc u0 com.familyvault.app/.MainActivity t6}')), true)
  // 关键失败现场：ResumedActivity 指向本应用但 mCurrentFocus=null（SystemUI 崩溃弹窗/失焦），不可交互
  assert.equal(isAppInForeground(dev('mCurrentFocus=null\n  mFocusedApp=AppWindowToken{b8014db token=Token{f7dc048 ActivityRecord{c9e9aeb u0 com.familyvault.app/.MainActivity t9}}}\n  ResumedActivity: ActivityRecord{c9e9aeb u0 com.familyvault.app/.MainActivity t9}')), false)
  // 系统崩溃弹窗持有焦点：即使 mFocusedApp 仍是本应用，也不可交互
  assert.equal(isAppInForeground(dev('mCurrentFocus=Window{5f7 u0 com.android.systemui/com.android.systemui.SystemUIErrorDialog} mFocusedApp=AppWindowToken{5f113c9 token=Token{4e0ae1e ActivityRecord{9fe259 u0 com.familyvault.app/.MainActivity t6}}}')), false)
  // 桌面持有焦点（API 26 权限拒绝后应用被 onStop 的实际状态）
  assert.equal(isAppInForeground(dev('mCurrentFocus=Window{8fc2f6f u0 com.google.android.apps.nexuslauncher/com.google.android.apps.nexuslauncher.NexusLauncherActivity} mFocusedApp=AppWindowToken{3b2 token=Token{5f1 ActivityRecord{6a1 u0 com.familyvault.app/.MainActivity t6}}}')), false)
  // 仅当系统完全未提供 mCurrentFocus 信息（个别 dumpsys 变体）才退化为 ResumedActivity 判定
  assert.equal(isAppInForeground(dev('topResumedActivity=ActivityRecord{1627b36 u0 com.familyvault.app/.MainActivity t11}\nResumedActivity: ActivityRecord{1627b36 u0 com.familyvault.app/.MainActivity t11}')), true)
  // 无任何信息
  assert.equal(isAppInForeground(dev('')), false)
  // 焦点解析：窗口 / 明确无焦点 / 未提供
  assert.match(parseCurrentFocus('mCurrentFocus=Window{1af9 u0 com.familyvault.app/com.familyvault.app.MainActivity}'), /^Window\{/)
  assert.equal(parseCurrentFocus('mCurrentFocus=null mFocusedApp=AppWindowToken{x}'), 'null')
  assert.equal(parseCurrentFocus('ResumedActivity: ActivityRecord{x u0 com.familyvault.app/.MainActivity t6}'), null)
})

test('交互前唤醒解锁（API 26 修复）：锁屏显示时用幂等用户输入（MENU/上滑）解锁，绝不调用会被 Permission Denial 拒绝的 wm dismiss-keyguard', () => {
  assert.equal(parseKeyguardShowing('mKeyguardShowing=true\nmKeyguardGoingAway=false'), true)
  assert.equal(parseKeyguardShowing('mShowingLockscreen=false'), false)
  assert.equal(parseKeyguardShowing('mAwake=true'), null)
  // 已解锁：仅唤醒后只读探测到 false，不注入 MENU，保持最小操作
  const unlockedCalls = []
  const unlocked = {
    keyevent: code => unlockedCalls.push(['keyevent', code]),
    shell: cmd => { unlockedCalls.push(['shell', cmd]); return { status: 0, stdout: 'mKeyguardShowing=false', stderr: '' } }
  }
  wakeDeviceForInteraction(unlocked)
  assert.deepEqual(unlockedCalls[0], ['keyevent', 224], '必须先发送 KEYCODE_WAKEUP(224)')
  assert.ok(unlockedCalls.every(([kind, value]) => kind !== 'keyevent' || value !== 82), '已解锁时不得注入 MENU 键')
  assert.ok(!unlockedCalls.some(([, value]) => /wm dismiss-keyguard/.test(String(value))), '不得调用无权限的 wm dismiss-keyguard')
  // 锁屏显示：MENU 键注入后只读探测仍为 true，则按 wm size 计算上滑并再次 MENU
  const lockedCalls = []
  let keyguardProbes = 0
  const locked = {
    keyevent: code => lockedCalls.push(['keyevent', code]),
    shell: cmd => {
      lockedCalls.push(['shell', cmd])
      if (/dumpsys/.test(cmd)) {
        keyguardProbes += 1
        return { status: 0, stdout: 'mKeyguardShowing=true', stderr: '' }
      }
      if (cmd === 'wm size') return { status: 0, stdout: 'Physical size: 1080x1920\nOverride size: 720x1280', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  }
  wakeDeviceForInteraction(locked)
  assert.deepEqual(lockedCalls[0], ['keyevent', 224])
  assert.ok(lockedCalls.some(([k, v]) => k === 'keyevent' && v === 82), '锁屏态必须注入 MENU 键')
  assert.ok(lockedCalls.some(([k, v]) => k === 'shell' && v === 'input swipe 360 1050 360 282 200'), '仍锁屏时必须按 Override size 上滑')
  assert.equal(keyguardProbes >= 2, true, 'MENU 后必须再次只读探测锁屏状态')
  assert.ok(!lockedCalls.some(([, value]) => /wm dismiss-keyguard/.test(String(value))), '不得调用无权限的 wm dismiss-keyguard')
  // 命令/探针失败不抛出，交由后续焦点校验判定失败（不静默判成功）
  const failing = { keyevent: () => { throw new Error('boom') }, shell: () => { throw new Error('boom') } }
  assert.doesNotThrow(() => wakeDeviceForInteraction(failing))
  assert.equal(isKeyguardShowing(failing), null, '读取失败必须返回未知，不得猜测为已解锁')
})

// ===== 第四十六阶段：SystemUI 服务绑定状态机 / 竞态回归 / 崩溃弹窗状态机测试 =====
const SYSTEM_UI_MARK = '__FV_SYSTEMUI_SERVICES__'

function svcRecord(component, { hash = 'aaaa111', pid = '', restarting = false, requested = true, received = true, hasBound = false } = {}) {
  const lines = [
    `  * ServiceRecord{${hash} u0 com.android.systemui/${component}}`,
    '    intent={act=android.intent.action.MAIN}',
    '    packageName=com.android.systemui',
    '    processName=com.android.systemui'
  ]
  if (pid) lines.push(`    app=ProcessRecord{${hash} ${pid}:com.android.systemui/u0a28}`)
  lines.push(`    restarting=${restarting} requested=${requested} received=${received} hasBound=${hasBound}`)
  return lines.join('\n')
}

function systemUiProbeOutput(pid, records = []) {
  return {
    status: 0,
    stdout: `${pid ? `${pid}\n` : ''}${SYSTEM_UI_MARK}\nACTIVITY MANAGER SERVICES (dumpsys activity services)\n  User 0 active services:\n${records.join('\n')}\n`,
    stderr: ''
  }
}

const systemUiBoundProbe = (pid, hash = 'a1b2c3', kg = {}) => systemUiProbeOutput(pid, [
  svcRecord('.SystemUIService', { hash, pid }),
  svcRecord('.keyguard.KeyguardService', { hash, pid, ...kg })
])

const systemUiUnboundProbe = (pid, hash = 'a1b2c3') => systemUiProbeOutput(pid, [
  svcRecord('.SystemUIService', { hash, pid }),
  svcRecord('.keyguard.KeyguardService', { hash, pid, requested: true, received: false, hasBound: false })
])

// 可编排的假设备：SYSTEM_UI_PROBE_CMD 返回脚本化探针结果，其余 shell 返回空成功；
// 记录全部 shell 调用 / 点击 / 按键，用于证明流程从未 force-stop 或启停 SystemUI。
function makeSystemUiDevice({ probes, uiDumps = () => [], focus = () => '' } = {}) {
  const calls = []
  const taps = []
  const keys = []
  let probeIndex = 0
  let dumpIndex = 0
  return {
    calls,
    taps,
    keys,
    shell(cmd) {
      calls.push(cmd)
      if (cmd === SYSTEM_UI_PROBE_CMD) {
        const r = typeof probes === 'function' ? probes(probeIndex) : probes[Math.min(probeIndex, probes.length - 1)]
        probeIndex += 1
        return r
      }
      return { status: 0, stdout: '', stderr: '' }
    },
    focusInfo() { return typeof focus === 'function' ? focus() : focus },
    uiDump() {
      const nodes = typeof uiDumps === 'function' ? uiDumps(dumpIndex) : (uiDumps[dumpIndex] || [])
      dumpIndex += 1
      return nodes
    },
    tap(x, y) { taps.push([x, y]) },
    keyevent(k) { keys.push(k) }
  }
}

test('SystemUI 服务探针解析与状态归类（R46）：以 SystemUIService/KeyguardService 实际绑定为准，不把 pidof 当作恢复', () => {
  const dump = [
    'ACTIVITY MANAGER SERVICES (dumpsys activity services)',
    '  User 0 active services:',
    svcRecord('.SystemUIService', { hash: '5f3a2c1', pid: '8041' }),
    svcRecord('.keyguard.KeyguardService', { hash: '5f3a2c1', pid: '8041', requested: true, received: true, hasBound: true })
  ].join('\n')
  const parsed = parseSystemUiServiceDump(dump)
  assert.equal(parsed.systemUi.component, 'com.android.systemui/.SystemUIService')
  assert.equal(parsed.systemUi.appPid, '8041')
  assert.equal(parsed.systemUi.processRecordHash, '5f3a2c1')
  assert.equal(parsed.keyguard.component, 'com.android.systemui/.keyguard.KeyguardService')
  assert.equal(parsed.keyguard.received, true)
  assert.equal(parsed.keyguard.hasBound, true)
  // 已绑定：两个服务挂在当前 pid 且 Keyguard 绑定已建立
  const bound = classifySystemUiProbe({ pids: ['8041'], services: parsed })
  assert.equal(bound.state, 'bound')
  assert.equal(bound.processRecordHash, '5f3a2c1')
  // 兼容 ProcessRecord 的另一种打印格式（包名/uid pid=）
  const alt = parseSystemUiServiceDump('  * ServiceRecord{abc123 u0 com.android.systemui/.keyguard.KeyguardService}\n    app=ProcessRecord{ff00aa com.android.systemui/10028 pid=9001}\n    restarting=false requested=true received=false hasBound=true')
  assert.equal(alt.keyguard.appPid, '9001')
  assert.equal(alt.keyguard.processRecordHash, 'ff00aa')
  // hasBound=true（bind 路径）即视为实际连接
  const bindOnly = classifySystemUiProbe({
    pids: ['9001'],
    services: {
      systemUi: { component: 'com.android.systemui/.SystemUIService', appPid: '9001', processRecordHash: 'ff00aa', restarting: false, requested: false, received: false, hasBound: true },
      keyguard: alt.keyguard
    }
  })
  assert.equal(bindOnly.state, 'bound')
  // Keyguard 未连接（received=false 且 hasBound=false）→ service-unbound
  const unboundServices = parseSystemUiServiceDump([
    svcRecord('.SystemUIService', { hash: '5f3a2c1', pid: '8041' }),
    svcRecord('.keyguard.KeyguardService', { hash: '5f3a2c1', pid: '8041', requested: true, received: false, hasBound: false })
  ].join('\n'))
  assert.equal(classifySystemUiProbe({ pids: ['8041'], services: unboundServices }).state, 'service-unbound')
  // pid 存活但两个服务均无记录 → process-only（R45 僵尸态必须被识别，绝不能算恢复）
  assert.equal(classifySystemUiProbe({ pids: ['6994'], services: { systemUi: null, keyguard: null } }).state, 'process-only')
  // 服务记录存在但未挂到当前 pid → starting；无 pid 但服务记录存在 → restarting
  assert.equal(classifySystemUiProbe({ pids: ['8041'], services: parseSystemUiServiceDump(svcRecord('.SystemUIService', { hash: 'other', pid: '7000' })) }).state, 'starting')
  assert.equal(classifySystemUiProbe({ pids: [], services: parsed }).state, 'restarting')
  assert.equal(classifySystemUiProbe({ pids: [], services: { systemUi: null, keyguard: null } }).state, 'dead')
  // dumpsys 不可读 → unverified（fail-closed，不得猜测已恢复）
  assert.equal(classifySystemUiProbe({ pids: ['8041'], services: {}, dumpReadable: false }).state, 'unverified')
  // probeSystemUiState 完整走一次 shell 探针命令
  const dev = makeSystemUiDevice({ probes: [systemUiBoundProbe('8041', '5f3a2c1')] })
  const probed = probeSystemUiState(dev)
  assert.equal(probed.state, 'bound')
  assert.equal(probed.pid, '8041')
  assert.equal(dev.calls[0], SYSTEM_UI_PROBE_CMD)
  // dumpsys 命令失败（status!=0）时输出即使含 pid 也只能是 unverified
  const badDev = makeSystemUiDevice({ probes: [{ status: 1, stdout: `8041\n${SYSTEM_UI_MARK}\n`, stderr: 'injected' }] })
  assert.equal(probeSystemUiState(badDev).state, 'unverified')
})

test('API 26 崩溃弹窗处理（R46）：只点击 Close app（不含 Wait），绝不 force-stop，关闭后抓住权限弹窗', async () => {
  const waitBtn = { text: 'Wait', desc: '', bounds: [0, 0, 10, 10], center: [1, 1] }
  const closeApp = { text: 'Close app', desc: '', bounds: [100, 880, 500, 940], center: [300, 910] }
  // 同时存在 Wait 与 Close app 时，必须点 Close app（Wait 会保留崩溃进程阻止 AMS 重启）
  const dev = makeSystemUiDevice({ probes: [systemUiProbeOutput('', [])] })
  const res = dismissSystemUiCrashDialogOnce(dev, [{ text: 'System UI has stopped', desc: '', center: [5, 5] }, waitBtn, closeApp])
  assert.equal(res.acted, true)
  assert.deepEqual(dev.taps, [[300, 910]])
  // 仅有 Wait 时绝不点击 Wait，退化为返回键 + CLOSE_SYSTEM_DIALOGS
  const onlyWait = makeSystemUiDevice({ probes: [systemUiProbeOutput('', [])] })
  const res2 = dismissSystemUiCrashDialogOnce(onlyWait, [{ text: 'System UI isn\'t responding', desc: '', center: [5, 5] }, { text: 'Wait', desc: '', center: [2, 2] }])
  assert.equal(res2.acted, true)
  assert.equal(onlyWait.taps.length, 0, '不得点击 Wait 保留崩溃进程')
  assert.ok(onlyWait.keys.includes(4), '无 Close app 时退化为返回键')
  assert.ok(onlyWait.calls.includes('am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS'))
  // 非崩溃弹窗不做任何动作
  assert.equal(dismissSystemUiCrashDialogOnce(onlyWait, [{ text: 'Allow', desc: '', center: [1, 1] }]).acted, false)
  assert.equal(detectCrashDialogNodes([{ text: 'Application Error' }]), true)
  // 权限弹窗等待状态机：崩溃弹窗 → 点击 Close app → 500ms 后权限弹窗可见
  const permissionNodes = [
    { text: 'Allow FamilyVault to record audio?', desc: '', center: [50, 25] },
    { text: 'DENY', desc: '', center: [50, 125] },
    { text: 'ALLOW', desc: '', center: [50, 225] }
  ]
  let dumpIdx = 0
  const waitDev = makeSystemUiDevice({
    probes: [systemUiProbeOutput('', [])],
    uiDumps: () => (dumpIdx++ === 0
      ? [{ text: 'System UI has stopped', desc: '', center: [5, 5] }, waitBtn, closeApp]
      : permissionNodes),
    focus: () => 'mCurrentFocus=Window{5f7 u0 com.android.systemui/SystemUIErrorDialog}'
  })
  const waited = await waitForPermissionDialog(waitDev, { maxRounds: 5, pollMs: 1 })
  assert.equal(waited.dialogDetected, true)
  assert.equal(waited.stats.crashDialogEvents, 1)
  assert.equal(waited.stats.crashDialogsDismissed, 1)
  assert.ok(waited.stats.lastDismiss.startsWith('tap('))
  assert.deepEqual(waitDev.taps, [[300, 910]], '只点击 Close app，不点击 Wait')
  assert.equal(waited.stats.systemUiStates.length, 1)
  assert.equal(waitDev.calls.some(c => /force-stop/.test(c)), false, '权限弹窗循环绝不能 force-stop SystemUI')
  assert.equal(findDialogAction(waited.dialogNodes, 'deny').center[0], 50)
})

test('SystemUI 恢复竞态回归（R46）：旧进程死亡→新 PID 未绑定→进入检查→绑定成功→再次崩溃→最终稳定绑定；全程不杀新进程', async () => {
  const dev = makeSystemUiDevice({
    probes: [
      systemUiProbeOutput('', []),                                  // 1 旧进程已死亡
      systemUiUnboundProbe('8200', 'c1c1c1'),                        // 2 AMS 创建新 PID，服务尚未绑定
      systemUiBoundProbe('8200', 'c1c1c1'),                          // 3 系统服务绑定成功
      systemUiProbeOutput('8300', [                                  // 4 SystemUI 再次崩溃，AMS 创建 8300（Keyguard 尚未绑定）
        svcRecord('.SystemUIService', { hash: 'd2d2d2', pid: '8300' }),
        svcRecord('.keyguard.KeyguardService', { hash: 'c1c1c1', pid: '8200', requested: true, received: false, hasBound: false })
      ]),
      systemUiBoundProbe('8300', 'd2d2d2'),                          // 5 服务绑定到新进程
      systemUiBoundProbe('8300', 'd2d2d2'),                          // 6 settle 稳定复核
      systemUiBoundProbe('8300', 'd2d2d2')                           // 7 确认探针
    ]
  })
  const r = await restoreSystemUiAfterPermissionStep(dev, { maxWaitMs: 2000, intervalMs: 2, settleMs: 1 })
  assert.equal(r.ok, true)
  assert.equal(r.reason, 'bound')
  assert.equal(r.pid, '8300')
  assert.equal(r.pidReuseDetected, false)
  assert.deepEqual(r.observations.map(o => o.state), ['dead', 'service-unbound', 'bound', 'service-unbound', 'bound', 'bound'])
  // 新 PID 尚未完成服务绑定时进入检查：不得判成功，也不得杀掉刚 fork 的新进程
  assert.equal(r.observations[1].state, 'service-unbound')
  assert.equal(r.observations[1].pid, '8200')
  assert.equal(dev.calls.some(c => /force-stop|pm enable|pm disable/.test(c)), false, '恢复流程不得 force-stop/启停 SystemUI')
  assert.equal(dev.taps.length, 0)
  assert.ok(dev.calls.every(c => c === SYSTEM_UI_PROBE_CMD), '恢复判定只做只读服务探针')
})

test('SystemUI 恢复失败归类（R46）：僵尸/PID 复用/崩溃循环/服务未绑定/不可读/无进程均明确失败而非伪造成功', async () => {
  // 进程存活但服务不存在（R45 僵尸态）：绝不 force-stop，也不判成功
  const zombie = makeSystemUiDevice({ probes: () => systemUiProbeOutput('6994', []) })
  const rz = await restoreSystemUiAfterPermissionStep(zombie, { maxWaitMs: 40, intervalMs: 2, settleMs: 1 })
  assert.equal(rz.ok, false)
  assert.equal(rz.reason, 'process-without-services')
  assert.equal(rz.pid, '6994')
  assert.equal(zombie.calls.some(c => /force-stop|pm enable|pm disable/.test(c)), false)
  assert.equal(zombie.taps.length, 0)
  // 同一 pid 对应不同 ProcessRecord（PID 复用）：每次签名都变化，无法稳定 → 明确失败并标记 pid-reuse
  const reused = makeSystemUiDevice({ probes: i => systemUiBoundProbe('8200', (0xabc000 + i).toString(16)) })
  const rr = await restoreSystemUiAfterPermissionStep(reused, { maxWaitMs: 120, intervalMs: 2, settleMs: 40 })
  assert.equal(rr.ok, false)
  assert.equal(rr.reason, 'pid-reuse')
  assert.equal(rr.pidReuseDetected, true)
  // 崩溃循环（多代新进程/服务反复重建）：明确失败为 crash-loop
  const loop = makeSystemUiDevice({
    probes: i => systemUiUnboundProbe(['7201', '7202', '7203'][i % 3], (0xa1000 + (i % 3)).toString(16))
  })
  const rc = await restoreSystemUiAfterPermissionStep(loop, { maxWaitMs: 80, intervalMs: 2, settleMs: 1 })
  assert.equal(rc.ok, false)
  assert.equal(rc.reason, 'crash-loop')
  // 服务未绑定（pid 存在但 Keyguard 一直未连接）
  const unbound = makeSystemUiDevice({ probes: () => systemUiUnboundProbe('8200', 'cafe01') })
  const ru = await restoreSystemUiAfterPermissionStep(unbound, { maxWaitMs: 30, intervalMs: 2, settleMs: 1 })
  assert.equal(ru.ok, false)
  assert.equal(ru.reason, 'service-unbound')
  // 无进程：明确失败为 no-process
  const dead = makeSystemUiDevice({ probes: () => systemUiProbeOutput('', []) })
  const rd = await restoreSystemUiAfterPermissionStep(dead, { maxWaitMs: 20, intervalMs: 2, settleMs: 1 })
  assert.equal(rd.ok, false)
  assert.equal(rd.reason, 'no-process')
  // 无 pid 但服务记录仍存在（AMS 已调度重启）：明确失败为 restarting
  const restarting = makeSystemUiDevice({
    probes: () => systemUiProbeOutput('', [svcRecord('.SystemUIService', { hash: 'x', pid: '7000' }), svcRecord('.keyguard.KeyguardService', { hash: 'x', pid: '7000' })])
  })
  const rst = await restoreSystemUiAfterPermissionStep(restarting, { maxWaitMs: 20, intervalMs: 2, settleMs: 1 })
  assert.equal(rst.ok, false)
  assert.equal(rst.reason, 'restarting')
  // dumpsys 不可读：fail-closed 为 unverified，不得凭 pidof 判恢复
  const unreadable = makeSystemUiDevice({ probes: () => ({ status: 1, stdout: `8200\n${SYSTEM_UI_MARK}\n`, stderr: 'injected' }) })
  const rv = await restoreSystemUiAfterPermissionStep(unreadable, { maxWaitMs: 20, intervalMs: 2, settleMs: 1 })
  assert.equal(rv.ok, false)
  assert.equal(rv.reason, 'unverified')
  // 归类函数单测覆盖全部类别
  const obs = states => states.map((s, i) => ({ state: s, pid: s === 'dead' || s === 'restarting' ? '' : `p${i}`, processRecordHash: `h${i}` }))
  assert.equal(classifySystemUiRecoveryFailure(obs(['bound'])), 'timeout')
  assert.equal(classifySystemUiRecoveryFailure(obs(['bound']), { pidReuseDetected: true }), 'pid-reuse')
  assert.equal(classifySystemUiRecoveryFailure(obs(['bound', 'bound', 'bound'])), 'crash-loop')
  assert.equal(classifySystemUiRecoveryFailure(obs(['process-only'])), 'process-without-services')
  assert.equal(classifySystemUiRecoveryFailure(obs(['service-unbound'])), 'service-unbound')
  assert.equal(classifySystemUiRecoveryFailure(obs(['restarting'])), 'restarting')
  assert.equal(classifySystemUiRecoveryFailure(obs(['dead'])), 'no-process')
  assert.equal(classifySystemUiRecoveryFailure(obs(['unverified'])), 'unverified')
  assert.equal(classifySystemUiRecoveryFailure(obs(['starting'])), 'restarting')
})

test('SystemUI 恢复期间遇到崩溃弹窗（R46）：只点 Close app 并继续等绑定，不 force-stop', async () => {
  const crashNodes = [
    { text: 'System UI has stopped', desc: '', center: [5, 5] },
    { text: 'Wait', desc: '', center: [2, 2] },
    { text: 'Close app', desc: '', center: [301, 901] }
  ]
  let dumpIdx = 0
  const dev = makeSystemUiDevice({
    probes: [
      systemUiUnboundProbe('8200', 'cafe01'),
      systemUiBoundProbe('8200', 'cafe01'),
      systemUiBoundProbe('8200', 'cafe01'),
      systemUiBoundProbe('8200', 'cafe01')
    ],
    uiDumps: () => (dumpIdx++ === 0 ? crashNodes : []),
    focus: () => 'mCurrentFocus=Window{5f7 u0 com.android.systemui/SystemUIErrorDialog}'
  })
  const r = await restoreSystemUiAfterPermissionStep(dev, { maxWaitMs: 2000, intervalMs: 2, settleMs: 1 })
  assert.equal(r.ok, true)
  assert.equal(r.crashDialogsDismissed, 1)
  assert.deepEqual(dev.taps, [[301, 901]], '只点击 Close app，不点击 Wait')
  assert.equal(dev.calls.some(c => /force-stop/.test(c)), false)
})

test('SystemUI 恢复确认 resolveSystemUiRecovery（R46）：有限次独立尝试，失败摘要完整，不做无限重试', async (t) => {
  // 使用虚拟时钟（mock timers）消除真实计时抖动：每次 30ms 等待窗口确定性完成 7 次探测。
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const advance = async (promise, maxVirtualMs) => {
    let settled = false
    promise.then(() => { settled = true }, () => { settled = true })
    for (let elapsed = 0; elapsed < maxVirtualMs && !settled; elapsed += 1) {
      await new Promise(resolve => setImmediate(resolve))
      t.mock.timers.tick(1)
    }
    await new Promise(resolve => setImmediate(resolve))
    return settled
  }
  // 前 9 次探测无进程（第 1 次尝试 7 次探测全部失败），之后出现稳定绑定：第一次尝试失败保留摘要，第 2 次尝试成功
  const flaky = makeSystemUiDevice({
    probes: i => (i < 9 ? systemUiProbeOutput('', []) : systemUiBoundProbe('8400', 'e3e3e3'))
  })
  const okPromise = resolveSystemUiRecovery(flaky, { maxAttempts: 3, retryGapMs: 1, maxWaitMs: 30, intervalMs: 5, settleMs: 1 })
  assert.equal(await advance(okPromise, 300), true, '虚拟时间推进后 resolveSystemUiRecovery 必须结束')
  const ok = await okPromise
  assert.equal(ok.ok, true)
  assert.equal(ok.pid, '8400')
  assert.equal(ok.reason, 'bound')
  assert.equal(ok.attempts.length, 2, '第 1 次尝试（7 次探测均无进程）失败，第 2 次尝试稳定绑定成功')
  assert.equal(ok.attempts[0].ok, false, '首次失败尝试必须保留在摘要中')
  assert.equal(ok.attempts[ok.attempts.length - 1].ok, true)
  assert.ok(ok.attempts.every((a, i) => i === ok.attempts.length - 1 || a.ok === false))
  // 全部失败：明确失败并保留每次尝试摘要
  const dead = makeSystemUiDevice({ probes: () => systemUiProbeOutput('', []) })
  const failPromise = resolveSystemUiRecovery(dead, { maxAttempts: 3, retryGapMs: 1, maxWaitMs: 6, intervalMs: 1, settleMs: 1 })
  assert.equal(await advance(failPromise, 200), true, '虚拟时间推进后 resolveSystemUiRecovery（全部失败）必须结束')
  const fail = await failPromise
  assert.equal(fail.ok, false)
  assert.equal(fail.reason, 'no-process')
  assert.equal(fail.attempts.length, 3)
  assert.ok(fail.attempts.every(a => a.ok === false && a.reason === 'no-process'))
  assert.match(fail.message, /共尝试 3 次/)
  assert.equal(dead.calls.some(c => /force-stop|pm enable|pm disable/.test(c)), false)
})

test('prepareAppInteraction（R46）：SystemUI 服务绑定成功但窗口焦点未恢复必须明确失败；SystemUI 恢复失败直接失败', async () => {
  // 服务已稳定绑定，但焦点始终停留在系统错误弹窗（mCurrentFocus 非本应用 MainActivity）
  const boundDev = makeSystemUiDevice({
    probes: () => systemUiBoundProbe('8041', 'f4f4f4'),
    focus: () => 'mCurrentFocus=Window{5f7 u0 com.android.systemui/com.android.systemui.SystemUIErrorDialog}'
  })
  boundDev.startApp = () => { boundDev.startAppCalls = (boundDev.startAppCalls || 0) + 1; return { status: 0, stdout: '', stderr: '' } }
  await assert.rejects(
    prepareAppInteraction(boundDev, {
      verifySystemUi: true,
      label: '授权后录音前',
      maxRounds: 2,
      settleDelayMs: 1,
      recoveryOptions: { maxAttempts: 1, maxWaitMs: 500, intervalMs: 2, settleMs: 1, retryGapMs: 1 }
    }),
    err => {
      assert.match(err.message, /无法把应用稳定带到可交互前台/)
      assert.match(err.message, /SystemUI 已确认恢复/)
      assert.match(err.message, /SystemUI state=bound pid=8041/)
      assert.match(err.message, /关闭系统崩溃弹窗 0 次/)
      assert.match(err.message, /锁屏显示=/)
      return true
    }
  )
  assert.ok(boundDev.startAppCalls >= 2, '焦点未恢复时必须在有限轮次内尝试重新带回前台后如实失败')
  assert.equal(boundDev.calls.some(c => /force-stop/.test(c)), false, '不得以 force-stop SystemUI 处理焦点未恢复')

  // SystemUI 服务未绑定：在带回前台之前就明确失败，不再继续录音步骤
  const unboundDev = makeSystemUiDevice({ probes: () => systemUiUnboundProbe('8042', 'f5f5f5') })
  unboundDev.startApp = () => { unboundDev.startAppCalls = (unboundDev.startAppCalls || 0) + 1; return { status: 0, stdout: '', stderr: '' } }
  await assert.rejects(
    prepareAppInteraction(unboundDev, {
      verifySystemUi: true,
      label: '授权后录音前',
      maxRounds: 2,
      settleDelayMs: 1,
      recoveryOptions: { maxAttempts: 2, maxWaitMs: 12, intervalMs: 2, settleMs: 1, retryGapMs: 1 }
    }),
    err => {
      assert.match(err.message, /SystemUI 恢复失败（service-unbound）/)
      assert.match(err.message, /尝试=#1:service-unbound/)
      assert.match(err.message, /SystemUI state=service-unbound pid=8042/)
      return true
    }
  )
  assert.equal(unboundDev.startAppCalls || 0, 0, 'SystemUI 未确认恢复时不得继续后续交互')
  assert.equal(unboundDev.calls.some(c => /force-stop|pm enable|pm disable/.test(c)), false)
})

test('adb 瞬时传输错误识别（设备设置恢复重试）：仅对传输层瞬时错误重试，命令失败不重试', () => {
  // 真实失败现场：收尾恢复时 adb: device offline
  assert.equal(isTransientAdbFailure({ status: 1, stdout: '', stderr: 'adb: device offline' }), true)
  assert.equal(isTransientAdbFailure({ status: 1, stdout: '', stderr: "error: device 'emulator-5554' not found" }), true)
  assert.equal(isTransientAdbFailure({ status: 1, stdout: '', stderr: 'error: closed' }), true)
  assert.equal(isTransientAdbFailure({ status: 1, stdout: '', stderr: 'error: no devices/emulators found' }), true)
  // 命令本身失败（设置被拒绝/权限不足）不得重试，必须如实失败
  assert.equal(isTransientAdbFailure({ status: 1, stdout: '', stderr: 'java.lang.SecurityException: Permission denial' }), false)
  assert.equal(isTransientAdbFailure({ status: 1, stdout: '', stderr: 'injected failure' }), false)
  // 成功命令不重试
  assert.equal(isTransientAdbFailure({ status: 0, stdout: 'null', stderr: '' }), false)
})

test('覆盖矩阵声明包含第十七阶段要求的全部验收项，且区分 pass/fail/not-covered', () => {
  const ids = CHECKS.map(c => c[0])
  for (const required of [
    'install', 'launch', 'csp-webview', 'register', 'login',
    'family-switch', 'data-write', 'data-read',
    'media-upload-image', 'media-download-image', 'media-upload-invalid',
    'record-permission-request', 'record-upload',
    'back-navigation', 'back-exit', 'state-restore',
    'webview-offline-recovery', 'pwa-offline-cache', 'no-app-crash'
  ]) {
    assert.ok(ids.includes(required), `覆盖矩阵缺少验收项 ${required}`)
  }
  assert.equal(new Set(ids).size, ids.length, '验收项 id 不得重复')
  const names = Object.fromEntries(CHECKS)
  for (const [id, name] of Object.entries(names)) {
    assert.ok(name && name.length >= 4, `验收项 ${id} 缺少中文名称`)
  }

  const summary = summarizeChecks([
    { id: 'a', status: 'pass' },
    { id: 'b', status: 'fail' },
    { id: 'c', status: 'not-covered' },
    { id: 'd', status: 'pass' }
  ])
  assert.deepEqual(summary, { total: 4, pass: 2, fail: 1, notCovered: 1 })
})

test('uiautomator XML 解析：提取 text/content-desc/bounds 中心点并解码 XML 实体', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
    <node index="0" text="Allow FamilyVault to record audio?" resource-id="com.android.permissioncontroller:id/permission_message" class="android.widget.TextView" content-desc="" bounds="[48,620][1032,720]" />
    <node index="1" text="While using the app" resource-id="com.android.permissioncontroller:id/permission_allow_foreground_only_button" class="android.widget.Button" content-desc="" bounds="[48,900][1032,1000]" />
    <node index="2" text="Don&#39;t allow" resource-id="com.android.permissioncontroller:id/permission_deny_button" class="android.widget.Button" content-desc="deny &amp; close" bounds="[48,1020][1032,1120]" />
  </hierarchy>`
  const nodes = parseUiNodes(xml)
  assert.equal(nodes.length, 3)
  assert.equal(nodes[0].text, 'Allow FamilyVault to record audio?')
  assert.deepEqual(nodes[0].bounds, [48, 620, 1032, 720])
  assert.deepEqual(nodes[0].center, [540, 670])
  assert.equal(nodes[2].text, "Don't allow")
  assert.equal(nodes[2].desc, 'deny & close')
  assert.deepEqual(parseUiNodes(''), [])
  assert.deepEqual(parseUiNodes(null), [])
})

test('系统权限弹窗按钮识别：兼容 Android 8（ALLOW/DENY）、Android 11+（While using the app / Don\'t allow）与中文', () => {
  const mk = text => [{ text, desc: '', bounds: [0, 0, 10, 10], center: [5, 5] }]

  // Android 8.0 (API 26) 英文
  const api26 = [...mk('ALLOW'), ...mk('DENY')]
  assert.equal(findDialogAction(api26, 'allow').text, 'ALLOW')
  assert.equal(findDialogAction(api26, 'deny').text, 'DENY')

  // Android 11+ 英文（含弯引号变体）
  for (const denyText of ["Don't allow", 'Don\u2019t allow']) {
    const api34 = [...mk('While using the app'), ...mk('Only this time'), ...mk(denyText)]
    assert.equal(findDialogAction(api34, 'allow').text, 'While using the app')
    assert.equal(findDialogAction(api34, 'deny').text, denyText)
  }

  // 中文系统
  const zh = [...mk('仅在使用该应用时允许'), ...mk('不允许')]
  assert.equal(findDialogAction(zh, 'allow').text, '仅在使用该应用时允许')
  assert.equal(findDialogAction(zh, 'deny').text, '不允许')

  // 普通页面文本不得被误判为权限按钮
  const normal = [...mk('点击录音'), ...mk('停止录音'), ...mk('开始采访 Grandpa')]
  assert.equal(findDialogAction(normal, 'allow'), null)
  assert.equal(findDialogAction(normal, 'deny'), null)
  // 可选属性 content-desc 同样可匹配
  assert.equal(findDialogAction([{ text: '', desc: 'Deny', center: [1, 1] }], 'deny').desc, 'Deny')
})

test('WebView 语法兼容：Vite 构建目标显式降级到 chrome69（Android 8.0 模拟器 WebView 为 Chromium 69）', () => {
  const cfg = fs.readFileSync(path.join(ROOT, 'client/vite.config.js'), 'utf8')
  const buildBlock = cfg.match(/build:\s*\{[\s\S]*?\}/)
  assert.ok(buildBlock, 'client/vite.config.js 必须显式声明 build 配置')
  assert.match(buildBlock[0], /target:\s*(\[[^\]]*\]|['"][^'"]+['"])/, '必须显式声明 build.target，避免 Vite 8 默认 baseline（Chrome 107+）产出类字段/可选链导致 Chrome 69 WebView SyntaxError 白屏')
  assert.match(buildBlock[0], /chrome69/, 'build.target 必须兼容 Chrome 69（API 26 模拟器实测 WebView 69.0.3497.100）')
  const html = fs.readFileSync(path.join(ROOT, 'client/index.html'), 'utf8')
  const head = html.slice(0, html.indexOf('</head>'))
  assert.match(head, /typeof globalThis === 'undefined'[\s\S]*window\.globalThis = window/, 'Chromium 69 无 globalThis（Chrome 71+），必须在模块脚本前补齐')
  assert.match(head, /typeof Object\.fromEntries !== 'function'/, 'Chromium 69 无 Object.fromEntries（Chrome 73+），必须在模块脚本前补齐')
  assert.ok(head.indexOf('globalThis') >= 0 && html.indexOf('globalThis') < html.indexOf('<script type="module"'), 'polyfill 位于 head 且必须先于入口模块执行')
  // Service Worker 也运行在 Chromium 69：Workbox 使用 Promise.allSettled（Chrome 76+），必须在 SW 顶层补齐
  assert.match(cfg, /importScripts:\s*\[\s*['"]sw-polyfill\.js['"]\s*\]/, 'Workbox 必须在 SW 顶层 importScripts 补齐 polyfill')
  const swPoly = fs.readFileSync(path.join(ROOT, 'client/public/sw-polyfill.js'), 'utf8')
  assert.match(swPoly, /typeof Promise\.allSettled !== 'function'/, 'sw-polyfill.js 必须在缺失时补齐 Promise.allSettled')
})

test('应用进程消失/CDP 断连错误识别：仅系统回收场景允许重试，业务断言失败不重试', () => {
  assert.equal(isAppProcessDeathMessage('等待录音按钮超时（20000ms）：连接 WebView DevTools 失败：应用进程尚未启动 snapshot='), true)
  assert.equal(isAppProcessDeathMessage('CDP 连接已关闭'), true)
  assert.equal(isAppProcessDeathMessage('CDP 未连接'), true)
  assert.equal(isAppProcessDeathMessage('CDP WebSocket 连接失败'), true)
  assert.equal(isAppProcessDeathMessage('点击拒绝后未收到权限拒绝提示'), false)
  assert.equal(isAppProcessDeathMessage('等待重新进入后 B 家庭数据超时 snapshot={}'), false)
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  assert.match(src, /depends on provider/, '仅当 logcat 显示应用因 provider 所属系统进程死亡被回收时才允许重试')
  assert.match(src, /FATAL EXCEPTION\[\\s\\S\]\{0,800\}Process: com\\\.familyvault\\\.app/, '应用自身 FATAL 崩溃绝不允许重试掩盖')
  assert.match(src, /retryOnSystemKill: true, device/, 'state-restore/back-navigation/record-permission-request 需启用系统回收重试')
  assert.match(src, /'media-upload-image',[\s\S]*?\n  \}, \{\n    retryOnSystemKill: true,\n    device,\n    onRetry: async \(\) => \{[\s\S]*?launchFresh\(device, localPort\)/, 'media-upload-image 被系统回收时需重启应用并重新真实走完系统选择器选择/上传，不得绕过选择器或伪造回调')
  assert.match(src, /系统选择器真实选择后 3 次均未收到 WebChromeClient 文件回调/, '系统回收重试耗尽后仍须以真实选择器回调失败报告，不降级为可选')
})

test('adb 设备序列号解析：优先使用 ANDROID_SERIAL 环境变量', () => {
  const prev = process.env.ANDROID_SERIAL
  try {
    process.env.ANDROID_SERIAL = 'emulator-5560'
    assert.equal(resolveAdbSerial(), 'emulator-5560')
  } finally {
    if (prev === undefined) delete process.env.ANDROID_SERIAL
    else process.env.ANDROID_SERIAL = prev
  }
})

test('发布门禁：必需项全部 PASS 才通过，not-covered 必失败，可选项仅白名单豁免', () => {
  assert.equal(REQUIRED_CHECK_IDS.length, CHECKS.length)
  assert.deepEqual([...OPTIONAL_CHECK_IDS], [])
  const allPass = CHECKS.map(c => ({ id: c[0], status: 'pass' }))
  assert.equal(evaluateAcceptanceGate(allPass).ok, true)

  const notCovered = allPass.map(c => c.id === 'login' ? { ...c, status: 'not-covered' } : c)
  const gate1 = evaluateAcceptanceGate(notCovered)
  assert.equal(gate1.ok, false)
  assert.deepEqual(gate1.requiredNotCovered, ['login'])
  assert.deepEqual(gate1.missingRequired, [])

  const missing = allPass.filter(c => c.id !== 'no-app-crash')
  const gate2 = evaluateAcceptanceGate(missing)
  assert.equal(gate2.ok, false)
  assert.deepEqual(gate2.missingRequired, ['no-app-crash'])

  const unknown = [...allPass, { id: 'experimental-check', status: 'pass' }]
  const gate3 = evaluateAcceptanceGate(unknown)
  assert.equal(gate3.ok, false)
  assert.deepEqual(gate3.unknownOptional, ['experimental-check'])

  const whitelisted = [...allPass, { id: 'experimental-check', status: 'not-covered' }]
  const gate4 = evaluateAcceptanceGate(whitelisted, { optionalWhitelist: ['experimental-check'] })
  assert.equal(gate4.ok, true)
  assert.deepEqual(gate4.optionalNotCovered, ['experimental-check'])

  assert.equal(evaluateAcceptanceGate(allPass, { restoreOk: false }).ok, false)
})

function fakeDevice(initial = {}, failOn = () => false) {
  const state = {
    'settings get global hide_error_dialogs': 'null',
    'locksettings get-disabled': 'false',
    'pm list packages -d com.android.systemui': '',
    ...initial
  }
  const calls = []
  return {
    calls,
    state,
    shell(command) {
      calls.push(command)
      if (failOn(command)) return { status: 1, stdout: '', stderr: 'injected failure' }
      if (command in state) return { status: 0, stdout: state[command], stderr: '' }
      if (command.startsWith('settings put global hide_error_dialogs')) {
        state['settings get global hide_error_dialogs'] = command.split(' ').pop()
        return { status: 0, stdout: 'ok', stderr: '' }
      }
      if (command === 'settings delete global hide_error_dialogs') {
        state['settings get global hide_error_dialogs'] = 'null'
        return { status: 0, stdout: 'ok', stderr: '' }
      }
      if (command === 'locksettings set-disabled true' || command === 'locksettings set-disabled false') {
        state['locksettings get-disabled'] = command.endsWith('true') ? 'true' : 'false'
        return { status: 0, stdout: 'ok', stderr: '' }
      }
      // 第四十七阶段：模拟器系统包启停命令已彻底移除；若被意外调用立即失败（fail-closed）
      if (/\bpm\s+(disable|disable-user|enable)\b/.test(command) || /force-stop\s+com\.android\.systemui/.test(command)) {
        return { status: 1, stdout: '', stderr: `forbidden SystemUI toggle/stop command in test: ${command}` }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  }
}

test('设备设置保护：仅模拟器允许修改；原始值解析与真机拒绝', () => {
  assert.equal(isEmulatorSerial('emulator-5554'), true)
  assert.equal(isEmulatorSerial('0123456789ABCDEF'), false)
  assert.equal(parseLockDisabled('true'), true)
  assert.equal(parseLockDisabled('false'), false)
  assert.equal(parseLockDisabled('not supported'), null)

  const device = fakeDevice()
  const guard = new DeviceStateGuard(device, '0123456789ABCDEF')
  assert.throws(() => guard.capture(), /拒绝在非 Android Emulator/)
  assert.equal(device.calls.some(c => c.startsWith('settings put') || c.startsWith('locksettings set-disabled') || c.startsWith('pm disable')), false)
})

test('R47 SystemUI 遗留清理：disableSystemUi 方法、停用/启用恢复与脚本命令全部移除，服务绑定检查保留', () => {
  assert.equal(DeviceStateGuard.prototype.disableSystemUi, undefined, 'DeviceStateGuard 不得再提供 disableSystemUi()')
  const source = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  assert.equal(source.includes('disableSystemUi'), false, '脚本源码不得残留 disableSystemUi')
  assert.equal(/\bpm\s+disable-user\b/.test(source), false, '脚本源码不得残留 pm disable-user 命令')
  assert.equal(/\bpm\s+enable\b/.test(source), false, '脚本源码不得残留 pm enable 恢复命令')
  // SystemUIService / KeyguardService 绑定检查必须完整保留
  assert.equal(typeof probeSystemUiState, 'function')
  assert.equal(typeof parseSystemUiServiceDump, 'function')
  assert.equal(typeof classifySystemUiProbe, 'function')
  assert.equal(typeof restoreSystemUiAfterPermissionStep, 'function')
  assert.equal(typeof resolveSystemUiRecovery, 'function')
  assert.match(source, /SystemUIService/)
  assert.match(source, /KeyguardService/)
  assert.match(source, /dumpsys activity services com\.android\.systemui/)

  // 完整捕获→修改隐藏崩溃弹窗/锁屏→恢复链路绝不触碰 SystemUI 包状态，恢复快照也不含 SystemUI 字段
  const device = fakeDevice({ 'settings get global hide_error_dialogs': 'null', 'locksettings get-disabled': 'false' })
  const guard = new DeviceStateGuard(device, 'emulator-5554')
  const snap = guard.capture()
  assert.deepEqual(Object.keys(snap).sort(), ['captured', 'emulator', 'hideErrorDialogs', 'lockDisabled', 'serial'])
  assert.ok(!('systemUiDisabled' in snap))
  guard.setHideErrorDialogs()
  guard.disableLock()
  const report = guard.restoreAll()
  assert.equal(report.ok, true)
  assert.equal(guard.changes.every(c => c.id !== 'systemui' && !/\bpm\b/.test(c.restore)), true)
  assert.equal(device.calls.some(c => /\bpm\b|force-stop/.test(c)), false, `验收设置修改/恢复不得执行任何 pm 包启停命令，实际：${device.calls.join(' | ')}`)
})

test('设备设置故障注入：成功/断言失败/超时/异常出口都恢复全部原始值，恢复失败使门禁失败', () => {
  const initial = {
    'settings get global hide_error_dialogs': '2',
    'locksettings get-disabled': 'false'
  }
  const restoreCommands = ['settings put global hide_error_dialogs 2', 'locksettings set-disabled false']

  for (const exit of ['success', 'assertion-fail', 'timeout', 'exception']) {
    const device = fakeDevice(initial)
    const guard = new DeviceStateGuard(device, 'emulator-5554')
    guard.capture()
    guard.setHideErrorDialogs()
    guard.disableLock()
    let report
    try {
      if (exit === 'assertion-fail') throw new Error('业务断言失败')
      if (exit === 'timeout') throw new Error('等待录音权限弹窗超时')
      if (exit === 'exception') throw new TypeError('CDP 连接异常')
      if (exit === 'success') { /* 正常结束也走 finally */ }
    } catch { /* 模拟各异常出口，均由 finally 负责恢复 */ } finally {
      report = guard.restoreAll()
    }
    assert.equal(report.ok, true, `${exit}：恢复应成功`)
    for (const cmd of restoreCommands) assert.ok(device.calls.includes(cmd), `${exit}：未执行恢复命令 ${cmd}`)
    assert.equal(device.state['settings get global hide_error_dialogs'], '2')
    assert.equal(device.state['locksettings get-disabled'], 'false')
    assert.equal(device.calls.some(c => /\bpm\b|force-stop/.test(c)), false)
    assert.equal(evaluateAcceptanceGate(CHECKS.map(c => ({ id: c[0], status: 'pass' })), { restoreOk: report.ok }).ok, true)
  }

  // 分别注入每个恢复命令失败：仍尝试其余恢复项，且门禁必须失败
  for (const failing of restoreCommands) {
    const device = fakeDevice(initial, cmd => cmd === failing)
    const guard = new DeviceStateGuard(device, 'emulator-5554')
    guard.capture()
    guard.setHideErrorDialogs()
    guard.disableLock()
    const report = guard.restoreAll()
    assert.equal(report.ok, false, `${failing} 注入失败时恢复结果必须为失败`)
    assert.ok(report.errors.some(e => e.includes(failing)), `恢复错误应明确记录 ${failing}`)
    for (const cmd of restoreCommands) assert.ok(device.calls.includes(cmd), `恢复失败时仍须尝试其他命令 ${cmd}`)
    assert.equal(evaluateAcceptanceGate(CHECKS.map(c => ({ id: c[0], status: 'pass' })), { restoreOk: report.ok }).ok, false)
  }
})

test('系统文件选择器真实选择：解析文件名/导航目录/确认按钮，测试图片 SHA-256 固定', () => {
  const xml = `<hierarchy><node text="Downloads" resource-id="com.android.documentsui:id/drawer" bounds="[0,100][200,160]" />
    <node text="fv-chooser-e2e.png" resource-id="com.android.documentsui:id/file" bounds="[100,200][400,260]" />
    <node text="OPEN" resource-id="com.android.documentsui:id/open" bounds="[800,900][1000,960]" /></hierarchy>`
  const nodes = parseUiNodes(xml)
  assert.equal(findChooserFileNode(nodes, CHOOSER_FIXTURE_NAME).text, CHOOSER_FIXTURE_NAME)
  assert.equal(findChooserFileNode(nodes, CHOOSER_FIXTURE_NAME).center[0], 250)
  assert.equal(findChooserFileNode(nodes, CHOOSER_FIXTURE_NAME.replace('.png', '')).text, CHOOSER_FIXTURE_NAME)
  assert.equal(findChooserNavNode(nodes).text, 'Downloads')
  assert.equal(findChooserConfirmNode(nodes).text, 'OPEN')
  assert.equal(findChooserImageCandidate([{ resourceId: 'com.google.android.providers.media.module:id/thumbnail', center: [10, 10] }]).center[0], 10)
  assert.equal(findChooserImageCandidate([{ text: 'Photo taken on Dec 21, 2026 10:53 AM', center: [20, 20] }]).center[1], 20)
  assert.equal(findChooserImageCandidate([{ text: 'Photos', center: [1, 1] }]), null)
  assert.equal(findChooserFileNode([{ text: 'other.png', center: [1, 1] }], CHOOSER_FIXTURE_NAME), null)
  // 容器节点 resourceId 含 photo_picker 字样但不是缩略图，不得误选；真实缩略图节点（icon_thumbnail / Photo taken on）优先
  assert.equal(findChooserImageCandidate([{ resourceId: 'com.google.android.providers.media.module:id/photo_picker_sheet_container', center: [160, 332], bounds: [0, 24, 320, 640] }, { text: 'Photo taken on Dec 21, 2026, 11:45:15 AM', bounds: [0, 451, 105, 556], center: [53, 504] }]).bounds[1], 451, '不得命中整页容器，必须命中真实缩略图')
  assert.equal(findChooserImageCandidate([{ resourceId: 'com.google.android.providers.media.module:id/photo_picker_sheet_container', center: [160, 332] }]), null)
  assert.equal(findChooserImageCandidate([{ resourceId: 'com.google.android.providers.media.module:id/icon_thumbnail', center: [53, 504] }]).center[0], 53)
  assert.equal(PNG_SHA256, 'c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77')
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  assert.match(src, /adb\(\['push'/, '必须通过 adb push 把真实图片推送到设备供系统选择器选择')
  assert.match(src, /files\[0\]/, '必须校验原生文件回调写入 input.files')
  assert.match(src, /FileReader/, 'Chrome 69 WebView 无 Blob.arrayBuffer()，必须用 FileReader 读取 URI 指向的文件')
  assert.doesNotMatch(src, /nativeFileEvidence\.name !== CHOOSER_FIXTURE_NAME/, 'PhotoPicker 经 MediaStore 返回的文件名可能是媒体 ID，不得用文件名做硬断言；必须用 SHA-256 校验')
  assert.match(src, /nativeFileEvidence\.sha256\.startsWith\('error:'\)/, 'FileReader 读取失败时应回退到上传后下载 SHA-256 校验，而不是伪造通过')
  assert.match(src, /attempt <= 3 && !nativeFileEvidence/, 'PhotoPicker 偶发不回调时最多重试 3 次真实系统选择，断言不放宽')
  assert.match(src, /chooserTapPoints\(cand\)/, '合并无障碍节点中心落空时须使用补充落点（不作弊绕过系统选择器）')
  assert.match(src, /device\.keyevent\(66\)/, 'DocumentsUI 选中后未提交时须用回车确认真实选择')
  assert.match(src, /content call --uri content:\/\/media --method scan_volume/, 'Android 12+ 必须显式触发 MediaStore 索引，否则 PhotoPicker 看不到推送图片')
  assert.doesNotMatch(src, /__injectFile\('input\[type="file"\]\[accept="image\/\*"\]', 'emu-test\.png'/, '真实图片上传不得再使用 JS 注入替代系统选择器')
})

test('系统文件选择器点击候选后必须校验选择器已退出前台，未命中时尝试其它候选而非空等回调', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  assert.match(src, /isPhotoPicker = f => \/PhotoPicker\|photopicker\|providers\\\.media\/i\.test\(f\)/, 'PhotoPicker 需识别 Activity 以决定候选优先级')
  assert.match(src, /const candidates = isPhotoPicker\(focus\) \? \[imgCand, fileCand\] : \[fileCand, imgCand\]/, 'PhotoPicker 上优先点击缩略图节点（文件名节点可能是合并容器）')
  assert.match(src, /!focusRe\.test\(afterFocus\)/, '点击候选后必须校验选择器已退出前台才认为选中成功')
  assert.match(src, /triedTap\.push\(pt\)/, '未命中时须记录已点击坐标并尝试其它候选')
  assert.match(src, /device\.keyevent\(4\)/, '误入查看器等外部界面时须返回选择器继续真实选择')
  assert.match(src, /appRe\.test\(afterFocus\)/, '仅当焦点回到应用时才视为选中成功')
  assert.match(src, /findChooserConfirmNode\(device\.uiDump\(\)\)/, '点击后仍在前台但出现确认按钮时应交由确认流程处理')
})

test('合并缩略图节点的补充点击落点：左端正方形区域中心，且去重', () => {
  // PhotoPicker 将多列缩略图合并为一个无障碍节点时，中心点可能落在空白处
  const merged = { text: 'fv-chooser-e2e.png', center: [218, 372], bounds: [116, 300, 320, 445] }
  const pts = chooserTapPoints(merged)
  assert.deepEqual(pts[0], [218, 372])
  assert.deepEqual(pts[1], [189, 373], '左端正方形中心应落在第二列缩略图内')
  // 普通行节点（高宽接近）只有中心点
  const row = { text: 'fv-chooser-e2e.png', center: [104, 313], bounds: [20, 300, 190, 326] }
  assert.deepEqual(chooserTapPoints(row), [[104, 313]])
  assert.deepEqual(chooserTapPoints(null), [])
})

test('PhotoPicker 索引就绪判定：必须等待 MediaStore 行具备可见元数据、外部主卷与 generation_modified', () => {
  const fullLine = 'Row: 0 _id=101, _display_name=fv-chooser-e2e.png, _data=/storage/emulated/0/Download/fv-chooser-e2e.png, relative_path=Download/, mime_type=image/png, is_pending=0, is_trashed=0, volume_name=external_primary, generation_modified=17, _size=70, width=1, height=1'
  const rows = parseContentQueryRows(`No result found.\n${fullLine}\nRow: 1 _id=102, _display_name=fv-chooser-e2e.png, _data=/storage/emulated/0/DCIM/fv-chooser-e2e.png, relative_path=DCIM/, mime_type=image/png, media_type=1, is_pending=0, is_trashed=0, volume_name=external_primary, generation_modified=17, _size=70, width=1, height=1`)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].generation_modified, '17')
  assert.equal(rows[0]._display_name, CHOOSER_FIXTURE_NAME)
  assert.equal(evaluateMediaIndexRows(rows, { fileName: CHOOSER_FIXTURE_NAME, expectedBytes: 70, apiLevel: 34 }).ready, true)
  assert.equal(evaluateMediaIndexRows([rows[0]], { fileName: CHOOSER_FIXTURE_NAME, expectedBytes: PNG_BYTES.length, apiLevel: 36 }).ready, true)

  const base = { ...rows[0] }
  const opts = { fileName: CHOOSER_FIXTURE_NAME, expectedBytes: 70, apiLevel: 34 }
  assert.equal(evaluateMediaIndexRows([{ ...base, is_pending: '1' }], opts).ready, false, '挂起写入中的媒体不得视为已索引')
  assert.equal(evaluateMediaIndexRows([{ ...base, is_trashed: '1' }], opts).ready, false, '回收站媒体不得视为已索引')
  assert.equal(evaluateMediaIndexRows([{ ...base, media_type: '2' }], opts).ready, false, '音频等非图片类型不得视为图片就绪')
  assert.equal(evaluateMediaIndexRows([{ ...base, volume_name: 'internal' }], opts).ready, false, '非 external_primary 卷不会被 PhotoPicker 同步')
  assert.equal(evaluateMediaIndexRows([{ ...base, generation_modified: '0' }], opts).ready, false, 'generation_modified=0 的行不会被增量同步拾取（API 34 失败根因）')
  assert.equal(evaluateMediaIndexRows([{ ...base, _size: '71' }], opts).ready, false, '大小与夹具不一致必须继续等待扫描完成')
  assert.equal(evaluateMediaIndexRows([{ ...base, _data: '/storage/emulated/0/Android/data/x.png' }], opts).ready, false, '非 Download/DCIM 路径不应作为就绪依据')
  assert.equal(evaluateMediaIndexRows([{ ...base, mime_type: 'image/jpeg' }], opts).ready, false, 'MIME 不符必须失败')
  assert.equal(evaluateMediaIndexRows([], opts).reason, 'no-row')
  // API 26-28：无 volume_name/generation_modified 列，按旧字段校验即可（DocumentsUI 直接浏览文件）
  const legacyRows = parseContentQueryRows('Row: 0 _id=5, _display_name=fv-chooser-e2e.png, _data=/storage/emulated/0/Download/fv-chooser-e2e.png, mime_type=image/png, _size=70')
  assert.equal(evaluateMediaIndexRows(legacyRows, { fileName: CHOOSER_FIXTURE_NAME, expectedBytes: 70, apiLevel: 26 }).ready, true)
  assert.match(mediaQueryProjectionForApi(34), /generation_modified/)
  assert.match(mediaQueryProjectionForApi(34), /volume_name/)
  assert.doesNotMatch(mediaQueryProjectionForApi(34), /media_type/, 'images 集合投影不得包含 Files 才有的 media_type 列（会触发 Invalid column media_type）')
  assert.doesNotMatch(mediaQueryProjectionForApi(29), /is_trashed|media_type/)
  assert.doesNotMatch(mediaQueryProjectionForApi(26), /generation_modified/, 'API 26 无 generation_modified 列，投影不得包含会导致查询失败')
})

test('PhotoPicker 空列表识别与索引等待/重新打开选择器策略：不跳过 API 34、不伪造选择器回调', () => {
  assert.equal(isChooserEmptyState(['This app can only access the photos you select', 'No photos or videos', 'Photos', 'Albums']), true)
  assert.equal(isChooserEmptyState(['没有照片或视频']), true)
  assert.equal(isChooserEmptyState(['Photos', 'Albums', 'Photo taken on Dec 22, 2026, 3:15:24 AM']), false)
  assert.equal(isChooserEmptyState(['Photos', 'Albums']), false)

  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  // 必须使用同步 scan_file（arg 为文件路径）与正确卷名 scan_volume，并在打开选择器前轮询确认索引就绪
  assert.match(src, /--method scan_file --arg/, '必须调用 MediaStore.scan_file 同步扫描测试图片')
  assert.match(src, /--method scan_volume --arg external_primary/, 'scan_volume 的 arg 必须是卷名 external_primary')
  assert.doesNotMatch(src, /scan_volume --arg volume_name=/, '不得再传入无效的 key=value 卷参数')
  assert.match(src, /waitForMediaFixtureIndexed/, '必须在打开 PhotoPicker 前等待 MediaStore 行元数据与 generation 稳定')
  assert.match(src, /stableCount >= 2/, '必须连续两次读到稳定索引签名，避免扫描事务未提交')
  assert.match(src, /err\.chooserEmpty = true/, '空列表必须标记为可识别的选择器空状态错误')
  assert.match(src, /dismissedByFailure/, '空列表后必须关闭并重新打开真实系统选择器（重新同步），而非跳过或伪造回调')
  assert.match(src, /attempt <= 3 && !nativeFileEvidence/, '重试次数固定为 3 次真实选择，不得放宽为跳过')
  assert.match(src, /failure-mediastore/, '失败时必须保存 MediaStore 查询结果证据')
  assert.match(src, /mediaStoreEvidence/, '验收报告 result.json 必须包含 MediaStore 索引证据')
  assert.equal(OPTIONAL_CHECK_IDS.length, 0, '不得把任何失败项（含 API 34）改成 optional')
  assert.ok(REQUIRED_CHECK_IDS.includes('media-upload-image') && REQUIRED_CHECK_IDS.includes('file-chooser'))
})

test('验收构建覆盖日志（R46/P3-7）：强杀遗留的 manifest/临时资源可按日志恢复，损坏或越界日志拒绝自动处理', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-android-overlay-test-'))
  try {
    const androidDir = path.join(root, 'client', 'android')
    const mainDir = path.join(androidDir, 'app', 'src', 'main')
    const resXmlDir = path.join(mainDir, 'res', 'xml')
    const rawDir = path.join(mainDir, 'res', 'raw')
    fs.mkdirSync(resXmlDir, { recursive: true })
    const manifestPath = path.join(mainDir, 'AndroidManifest.xml')
    const original = '<manifest package="com.familyvault.app"><application /></manifest>'
    fs.writeFileSync(manifestPath, original)
    const nscPath = path.join(resXmlDir, 'network_security_config.xml')
    const caPath = path.join(rawDir, 'r41_test_ca.pem')
    // 模拟被 SIGKILL 的验收构建：manifest 已改写、临时文件已生成、finally 未执行，仅覆盖日志留下
    fs.writeFileSync(manifestPath, '<manifest><application android:networkSecurityConfig="@xml/network_security_config" /></manifest>')
    fs.writeFileSync(nscPath, '<network-security-config />')
    fs.mkdirSync(rawDir, { recursive: true })
    fs.writeFileSync(caPath, 'TEST CA')
    writeAndroidBuildOverlayJournal(root, {
      version: 1,
      root: path.resolve(root),
      androidDir,
      manifestPath,
      createdAt: new Date().toISOString(),
      pid: 999999,
      cookieMode: true,
      manifestBase64: Buffer.from(original, 'utf8').toString('base64'),
      createdFiles: [nscPath, caPath],
      createdDirs: [rawDir]
    })
    assert.ok(fs.existsSync(androidBuildOverlayJournalPath(root)), '覆盖日志应位于工作区外的临时目录')

    const recovered = recoverAndroidBuildOverlay(root)
    assert.equal(recovered.recovered, true)
    assert.equal(recovered.restoredManifest, true)
    assert.equal(fs.readFileSync(manifestPath, 'utf8'), original, 'manifest 必须还原为日志中的原始内容')
    assert.equal(fs.existsSync(nscPath), false, '临时 network_security_config.xml 必须删除')
    assert.equal(fs.existsSync(caPath), false, '临时测试 CA 必须删除')
    assert.equal(fs.existsSync(rawDir), false, '仅含临时 CA 且为空的新建目录应一并清理')
    assert.equal(fs.existsSync(androidBuildOverlayJournalPath(root)), false, '恢复后必须清除覆盖日志')
    assert.equal(recoverAndroidBuildOverlay(root).recovered, false, '无日志时不得做任何恢复动作')

    // 日志损坏：fail-closed，保留原文件供人工核对
    fs.writeFileSync(androidBuildOverlayJournalPath(root), '{not-json')
    assert.throws(() => recoverAndroidBuildOverlay(root), /覆盖日志损坏/)
    // 日志含越界路径：拒绝自动删除
    writeAndroidBuildOverlayJournal(root, {
      version: 1,
      root: path.resolve(root),
      androidDir,
      manifestPath,
      manifestBase64: Buffer.from(original, 'utf8').toString('base64'),
      createdFiles: [path.join(os.tmpdir(), 'fv-must-not-delete.txt')],
      createdDirs: []
    })
    assert.throws(() => recoverAndroidBuildOverlay(root), /越界路径/)
    clearAndroidBuildOverlayJournal(root)
    assert.equal(fs.existsSync(androidBuildOverlayJournalPath(root)), false)

    const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
    assert.match(src, /writeAndroidBuildOverlayJournal\(root,/, '修改工作区前必须先写覆盖日志')
    assert.match(src, /recoverAndroidBuildOverlay\(root\)/, '构建开始前必须按日志恢复上次异常中断的残留')
    assert.match(src, /snapshotAndroidOverlayGitStatus/, '构建后必须对比 git 状态确认无覆盖文件残留')
    assert.match(src, /process\.once\('SIGTERM', sigtermHandler\)/, '构建期间必须注册信号处理器以在 SIGTERM 时恢复覆盖文件')
  } finally {
    clearAndroidBuildOverlayJournal(root)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
