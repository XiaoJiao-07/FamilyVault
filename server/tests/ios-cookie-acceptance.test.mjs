// 第四十二阶段：iOS WKWebView Cookie 验收纯函数与静态安全边界测试
//
// 本文件不依赖 macOS/Xcode：可执行的验证为脚本纯函数与工程/CI 静态断言；
// 真实 iOS 模拟器构建与生命周期验收在 CI 的 ios-cookie-webview-acceptance（macos-latest）Job 中运行，
// 证据为 `ios-cookie-webview-evidence` artifact。iOS 真机未在 CI 中可用，证据中标记未验证。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  IOS_ACCEPTANCE_BASE_URL,
  IOS_ACCEPTANCE_MARKERS,
  IOS_ALLOWED_BRIDGE_METHODS,
  IOS_BRIDGE_CONDITION,
  IOS_BUNDLE_ID,
  IOS_PRODUCTION_SERVER_URL,
  IOS_REQUIRED_ACCEPTANCE_MARKERS,
  evaluateBuildBoundary,
  evaluateCookieSnapshot,
  evaluateRuntimeCompatibility,
  evaluateSetCookieContract,
  evaluateStoreState,
  parseArgs,
  parseDeploymentTarget,
  scanArtifactTree,
  scanBundleForMarkers,
  selectSimulatorFromList
} from '../../scripts/ios-cookie-acceptance.mjs'
import { DEFAULT_MOBILE_ORIGINS, TRUSTED_CUSTOM_SCHEME_ORIGINS } from '../../server/src/config/httpPolicy.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const tmpDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

function validTracked() {
  const expiresAt = Math.floor(Date.now() / 1000) + 7 * 24 * 3600
  return [
    {
      name: '__Host-fv_session', present: true, valueLength: 200, valueSha256: 'a'.repeat(64),
      isHTTPOnly: true, isSecure: true, path: '/', domain: 'localhost', expiresAt,
      sameSite: 'Lax', sameSiteExposed: true
    },
    {
      name: '__Host-fv_csrf', present: true, valueLength: 64, valueSha256: 'b'.repeat(64),
      isHTTPOnly: false, isSecure: true, path: '/', domain: 'localhost', expiresAt,
      sameSite: '', sameSiteExposed: false
    }
  ]
}

function absentTracked() {
  return validTracked().map(c => ({
    ...c, present: false, valueLength: 0, valueSha256: '', isHTTPOnly: false, isSecure: false,
    path: '', domain: '', expiresAt: 0, sameSite: '', sameSiteExposed: false
  }))
}

function validSetCookieEntries() {
  const attrs = (httpOnly) => ({
    path: '/', domain: null, maxAge: 604800, expires: 'Sat, 01 Jan 2030 00:00:00 GMT',
    sameSite: 'Lax', secure: true, httpOnly
  })
  return [
    { name: '__Host-fv_session', valueLength: 200, valueSha256: 'a'.repeat(64), attributes: attrs(true) },
    { name: '__Host-fv_csrf', valueLength: 64, valueSha256: 'b'.repeat(64), attributes: attrs(false) }
  ]
}

test('parseArgs：默认运行/构建模式互斥/路径解析/未知参数拒绝', () => {
  const def = parseArgs([], '/repo')
  assert.equal(def.run, true)
  assert.equal(def.buildOnly, false)
  assert.equal(def.workDir, path.join('/repo', 'client/ios/App/build/fv-acceptance'))
  assert.equal(def.outDir, path.join(def.workDir, 'out'))
  assert.equal(def.tlsCertDir, path.join(def.workDir, 'tls-cert'))

  const build = parseArgs(['--build-only', '--out-dir', '/tmp/out', '--tls-cert-dir', '/tmp/cert'], '/repo')
  assert.equal(build.buildOnly, true)
  assert.equal(build.run, false)
  assert.equal(build.outDir, path.resolve('/tmp/out'))
  assert.equal(build.tlsCertDir, path.resolve('/tmp/cert'))

  const run = parseArgs(['--run', '--device', 'iPhone 16'], '/repo')
  assert.equal(run.run, true)
  assert.equal(run.device, 'iPhone 16')

  assert.throws(() => parseArgs(['--build-only', '--run'], '/repo'), /不能同时使用/)
  assert.throws(() => parseArgs(['--bogus'], '/repo'), /未知参数/)
})

test('evaluateSetCookieContract：HttpOnly/Secure/SameSite=Lax/Path=/无Domain/Max-Age 契约', () => {
  const ok = evaluateSetCookieContract(validSetCookieEntries())
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  assert.equal(ok.session.name, '__Host-fv_session')
  assert.equal(ok.csrf.name, '__Host-fv_csrf')

  const noHttpOnly = validSetCookieEntries()
  noHttpOnly[0].attributes.httpOnly = false
  assert.match(evaluateSetCookieContract(noHttpOnly).errors.join(';'), /会话 Cookie HttpOnly 属性错误/)

  const csrfHttpOnly = validSetCookieEntries()
  csrfHttpOnly[1].attributes.httpOnly = true
  assert.match(evaluateSetCookieContract(csrfHttpOnly).errors.join(';'), /CSRF Cookie HttpOnly 属性错误/)

  const noSecure = validSetCookieEntries()
  noSecure[0].attributes.secure = false
  noSecure[1].attributes.secure = false
  assert.match(evaluateSetCookieContract(noSecure).errors.join(';'), /必须 Secure/)

  const sameSiteNone = validSetCookieEntries()
  sameSiteNone[0].attributes.sameSite = 'None'
  assert.match(evaluateSetCookieContract(sameSiteNone).errors.join(';'), /必须 SameSite=Lax/)

  const withDomain = validSetCookieEntries()
  withDomain[0].attributes.domain = 'example.com'
  assert.match(evaluateSetCookieContract(withDomain).errors.join(';'), /不得设置 Domain/)

  const badPath = validSetCookieEntries()
  badPath[1].attributes.path = '/api'
  assert.match(evaluateSetCookieContract(badPath).errors.join(';'), /必须 Path=\//)

  assert.equal(evaluateSetCookieContract([validSetCookieEntries()[0]]).ok, false, '缺少 CSRF Cookie 必须失败')

  // 退出清除：必须 Max-Age=0（且仍保持 Secure/Path/SameSite）
  const clearedAttrs = (httpOnly) => ({ path: '/', domain: null, maxAge: 0, expires: 'Thu, 01 Jan 1970 00:00:00 GMT', sameSite: 'Lax', secure: true, httpOnly })
  const cleared = [
    { name: '__Host-fv_session', valueLength: 0, valueSha256: '', attributes: clearedAttrs(true) },
    { name: '__Host-fv_csrf', valueLength: 0, valueSha256: '', attributes: clearedAttrs(false) }
  ]
  assert.equal(evaluateSetCookieContract(cleared, { expectCleared: true }).ok, true)
  assert.equal(evaluateSetCookieContract(validSetCookieEntries(), { expectCleared: true }).ok, false, '未 Max-Age=0 不得视为清除')
  assert.equal(evaluateSetCookieContract(cleared).ok, false, '非清除场景要求正数 Max-Age')
})

test('evaluateCookieSnapshot：原生 WKHTTPCookieStore 快照存在/清除契约', () => {
  const snap = { rawValueIncluded: false, tracked: validTracked() }
  const ok = evaluateCookieSnapshot(snap)
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))

  // sameSite 未暴露时由服务端 Set-Cookie 合同兜底；不视为失败，但标记 sameSiteExposed=false
  assert.equal(validTracked()[1].sameSiteExposed, false)
  assert.equal(ok.ok, true)

  const sessionReadable = { rawValueIncluded: false, tracked: validTracked() }
  sessionReadable.tracked[0].isHTTPOnly = false
  assert.match(evaluateCookieSnapshot(sessionReadable).errors.join(';'), /HttpOnly 属性错误/)

  const csrfHttpOnly = { rawValueIncluded: false, tracked: validTracked() }
  csrfHttpOnly.tracked[1].isHTTPOnly = true
  assert.match(evaluateCookieSnapshot(csrfHttpOnly).errors.join(';'), /HttpOnly 属性错误/)

  const insecure = { rawValueIncluded: false, tracked: validTracked() }
  insecure.tracked[0].isSecure = false
  assert.match(evaluateCookieSnapshot(insecure).errors.join(';'), /必须 Secure/)

  const wrongSameSite = { rawValueIncluded: false, tracked: validTracked() }
  wrongSameSite.tracked[0].sameSite = 'None'
  assert.match(evaluateCookieSnapshot(wrongSameSite).errors.join(';'), /SameSite 应为 Lax/)

  const expired = { rawValueIncluded: false, tracked: validTracked() }
  expired.tracked[0].expiresAt = Math.floor(Date.now() / 1000) - 10
  expired.tracked[1].expiresAt = Math.floor(Date.now() / 1000) - 10
  assert.match(evaluateCookieSnapshot(expired).errors.join(';'), /未设置持久过期时间/)

  const wrongDomain = { rawValueIncluded: false, tracked: validTracked() }
  wrongDomain.tracked[0].domain = 'evil.example'
  assert.match(evaluateCookieSnapshot(wrongDomain).errors.join(';'), /Domain 应为 localhost/)

  const missingDigest = { rawValueIncluded: false, tracked: validTracked() }
  missingDigest.tracked[0].valueSha256 = 'not-a-digest'
  assert.match(evaluateCookieSnapshot(missingDigest).errors.join(';'), /有效长度或 SHA-256 摘要/)

  assert.equal(evaluateCookieSnapshot({ rawValueIncluded: true, tracked: validTracked() }).ok, false, '必须声明不返回原始值')

  // 清除后的快照
  const cleared = { rawValueIncluded: false, tracked: absentTracked() }
  assert.equal(evaluateCookieSnapshot(cleared, { expectPresent: false }).ok, true)
  assert.equal(evaluateCookieSnapshot(cleared).ok, false, '要求存在时不得通过')
  assert.equal(evaluateCookieSnapshot(snap, { expectPresent: false }).ok, false, '要求清除时仍存在必须失败')
})

test('evaluateStoreState：必须使用持久化默认存储，拒绝临时存储', () => {
  assert.equal(evaluateStoreState({ available: true, isPersistent: true, isDefaultStore: true, defaultStoreIsPersistent: true }).ok, true)

  const nonPersistent = evaluateStoreState({ available: true, isPersistent: false, isDefaultStore: true, defaultStoreIsPersistent: true })
  assert.equal(nonPersistent.ok, false)
  assert.match(nonPersistent.errors.join(';'), /isPersistent=true/)

  const nonDefault = evaluateStoreState({ available: true, isPersistent: true, isDefaultStore: false, defaultStoreIsPersistent: true })
  assert.equal(nonDefault.ok, false)
  assert.match(nonDefault.errors.join(';'), /WKWebsiteDataStore\.default\(\)/)

  assert.equal(evaluateStoreState(null).ok, false)
})

test('evaluateBuildBoundary：验收构建必须含桥标记，普通 Debug/Release 必须完全不含，工程文件不得写入条件', () => {
  const acceptanceScan = { hits: IOS_REQUIRED_ACCEPTANCE_MARKERS.map(marker => ({ file: 'App', marker, count: 1 })) }
  const clean = { ok: true, hits: [] }
  const boundary = evaluateBuildBoundary({ acceptanceScan, controlDebugScan: clean, controlReleaseScan: clean, projectCondition: false })
  assert.equal(boundary.ok, true, JSON.stringify(boundary.errors))

  const missingMarker = evaluateBuildBoundary({ acceptanceScan: { hits: [{ marker: '__fvNativeCookieBridge' }] }, controlDebugScan: clean, controlReleaseScan: clean })
  assert.equal(missingMarker.ok, false)
  assert.match(missingMarker.errors.join(';'), /验收构建缺少桥标记/)

  const leakDebug = evaluateBuildBoundary({ acceptanceScan, controlDebugScan: { ok: false, hits: [{ file: 'App', marker: 'fvInspectCookies', count: 1 }] }, controlReleaseScan: clean })
  assert.equal(leakDebug.ok, false)
  assert.match(leakDebug.errors.join(';'), /普通 Debug 构建包含验收桥标记/)

  const leakRelease = evaluateBuildBoundary({ acceptanceScan, controlDebugScan: clean, controlReleaseScan: { ok: false, hits: [{ file: 'App', marker: '__fvNativeCookieBridge', count: 1 }] } })
  assert.equal(leakRelease.ok, false)
  assert.match(leakRelease.errors.join(';'), /Release 构建包含验收桥标记/)

  const conditionInProject = evaluateBuildBoundary({ acceptanceScan, controlDebugScan: clean, controlReleaseScan: clean, projectCondition: true })
  assert.equal(conditionInProject.ok, false)
  assert.match(conditionInProject.errors.join(';'), /不得包含验收桥编译条件/)
})

test('scanBundleForMarkers / scanArtifactTree：真实文件扫描（文本+二进制）与敏感信息检测', () => {
  const bundle = tmpDir('fv-ios-bundle-')
  try {
    fs.mkdirSync(path.join(bundle, 'public'), { recursive: true })
    fs.writeFileSync(path.join(bundle, 'App'), Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from('xx__fvNativeCookieBridge__yy', 'utf8')]))
    fs.writeFileSync(path.join(bundle, 'public', 'index.html'), '<html>clean</html>')
    const scan = scanBundleForMarkers(bundle, IOS_ACCEPTANCE_MARKERS)
    assert.equal(scan.ok, false)
    assert.equal(scan.hits.some(h => h.marker === '__fvNativeCookieBridge' && h.file === 'App'), true)
    assert.equal(scan.filesScanned >= 2, true)

    fs.rmSync(path.join(bundle, 'App'))
    const cleanScan = scanBundleForMarkers(bundle, IOS_ACCEPTANCE_MARKERS)
    assert.equal(cleanScan.ok, true, JSON.stringify(cleanScan.hits))
    assert.equal(cleanScan.hits.length, 0)
  } finally {
    fs.rmSync(bundle, { recursive: true, force: true })
  }

  const art = tmpDir('fv-ios-art-')
  try {
    fs.mkdirSync(path.join(art, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(art, 'evidence.json'), JSON.stringify({ ok: true, note: 'clean evidence' }))
    fs.writeFileSync(path.join(art, 'logs', 'app.log'), 'normal line')
    assert.equal(scanArtifactTree(art, []).ok, true)

    fs.writeFileSync(path.join(art, 'logs', 'app.log'), 'leaked __Host-fv_session=abc.def.ghi and eyJa.eyJb.eyJc')
    const dirty = scanArtifactTree(art, [])
    assert.equal(dirty.ok, false)
    assert.ok(dirty.hits.length >= 1)
    assert.ok(dirty.hits.some(h => h.file === 'logs/app.log'))

    fs.writeFileSync(path.join(art, 'logs', 'app.log'), 'normal line')
    const withSecret = scanArtifactTree(art, ['super-secret-runtime-value-123456'])
    assert.equal(withSecret.ok, true)
    fs.writeFileSync(path.join(art, 'evidence.json'), JSON.stringify({ leaked: 'super-secret-runtime-value-123456' }))
    const knownHit = scanArtifactTree(art, ['super-secret-runtime-value-123456'])
    assert.equal(knownHit.ok, false)
    assert.ok(knownHit.hits.some(h => h.type === 'known-secret'))
  } finally {
    fs.rmSync(art, { recursive: true, force: true })
  }
})

test('selectSimulatorFromList：仅选择可用 iPhone 的 iOS 运行时，支持按名称过滤', () => {
  const list = {
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-5': [
        { udid: 'U1', name: 'iPhone 16', isAvailable: true, state: 'Shutdown' },
        { udid: 'U2', name: 'iPhone 16 Pro', isAvailable: false, state: 'Shutdown' },
        { udid: 'U3', name: 'iPad Pro', isAvailable: true, state: 'Shutdown' }
      ],
      'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
        { udid: 'U4', name: 'iPhone 17', isAvailable: true, state: 'Shutdown' }
      ],
      'com.apple.CoreSimulator.SimRuntime.watchOS-12-0': [
        { udid: 'U5', name: 'iPhone Watch', isAvailable: true, state: 'Shutdown' }
      ]
    }
  }
  const chosen = selectSimulatorFromList(list)
  assert.ok(chosen)
  assert.equal(chosen.name, 'iPhone 17')
  assert.equal(/^iOS|\.iOS-/.test(chosen.runtime), true)
  const filtered = selectSimulatorFromList(list, 'iPhone 16 Pro')
  assert.equal(filtered, null, '不可用设备不得被选中')
  const older = selectSimulatorFromList(list, 'iPhone 16')
  assert.equal(older.udid, 'U1')
  const none = selectSimulatorFromList({ devices: {} })
  assert.equal(none, null)
})

test('iOS 工程接入：Capacitor iOS 依赖、iOS 16 部署目标、SPM 包、共享 scheme 与验收桥条件编译隔离', () => {
  const clientPkg = JSON.parse(read('client/package.json'))
  assert.equal(clientPkg.dependencies['@capacitor/ios'], '9.2.0', 'client 依赖必须声明 @capacitor/ios 9.2.0（与 Capacitor 9.2.0 对齐）')
  const rootPkg = JSON.parse(read('package.json'))
  assert.equal(rootPkg.overrides['@capacitor/core'], '9.2.0', '根 overrides 必须将 @capacitor/core 固定到 9.2.0（与 client 声明的 ^9.2.0 提升一致）')

  const capPkg = JSON.parse(read('node_modules/@capacitor/ios/package.json'))
  assert.equal(capPkg.version, '9.2.0')

  const packageSwift = read('client/ios/App/CapApp-SPM/Package.swift')
  assert.match(packageSwift, /platforms:\s*\[\.iOS\(\.v16\)\]/, 'CapApp-SPM 最低 iOS 版本必须为 16.0（@capacitor/ios 9.2.0 要求）')
  assert.match(packageSwift, /name:\s*"capacitor-ios",\s*path:\s*"symlinks\/capacitor-ios"/, 'Package.swift 必须依赖 symlinks/capacitor-ios（与 cap sync ios 生成的规范产物一致）')
  assert.match(read('client/ios/App/CapApp-SPM/.gitignore'), /\/symlinks\//, 'CapApp-SPM/.gitignore 必须忽略 symlinks 目录')

  const pbxproj = read('client/ios/App/App.xcodeproj/project.pbxproj')
  assert.equal(pbxproj.includes(IOS_BRIDGE_CONDITION), false, '工程文件不得写入验收桥编译条件（只能由验收脚本命令行注入）')
  assert.match(pbxproj, /FvAcceptanceCookieBridge\.swift in Sources/, '验收桥 Swift 文件必须加入 App target Sources（在非验收构建中由 #if 整体排除）')
  assert.match(pbxproj, /IPHONEOS_DEPLOYMENT_TARGET = 16\.0;/, 'iOS 部署目标必须为 16.0')
  assert.equal((pbxproj.match(/ASSETCATALOG_COMPILER_GENERATE_ASSET_SYMBOLS = NO;/g) || []).length, 2, '关闭 Xcode 26 自动资源符号生成（避免 GeneratedAssetSymbols 误解析到 Capacitor SPM 内部 Bundle.module）')
  assert.match(pbxproj, /PRODUCT_BUNDLE_IDENTIFIER = com\.familyvault\.app;/)

  const scheme = read('client/ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme')
  assert.match(scheme, /BlueprintIdentifier = "504EC3031FED79650016851F"/, '共享 scheme 必须指向 App target')
  assert.match(scheme, /BuildableName = "App\.app"/)
  assert.match(scheme, /ReferencedContainer = "container:App\.xcodeproj"/)

  const plist = read('client/ios/App/App/Info.plist')
  assert.equal(/NSAllowsArbitraryLoads\s*<\/key>\s*<true\/>/.test(plist), false, 'Info.plist 不得关闭 ATS（NSAllowsArbitraryLoads）')
  assert.equal(plist.includes('NSAppTransportSecurity'), false, '不得通过 ATS 例外放宽验收环境 TLS 信任（使用模拟器模拟器信任库安装测试 CA）')
  assert.match(plist, /CFBundleDisplayName<\/key>\s*<string>家史馆<\/string>/)

  // 验收桥源码：整体条件编译、只读查询、仅异步完成回调、无写入/注入接口、不使用临时存储
  const bridge = read('client/ios/App/App/FvAcceptanceCookieBridge.swift')
  assert.equal(bridge.trimStart().includes('#if FV_ACCEPTANCE_COOKIE_BRIDGE'), true, '验收桥源码必须整体包裹在 #if FV_ACCEPTANCE_COOKIE_BRIDGE 内')
  assert.equal(bridge.includes('#if FV_ACCEPTANCE_COOKIE_BRIDGE'), true)
  assert.match(bridge, /#endif\s*$/, '验收桥源码必须以 #endif 结束（整体条件编译）')
  assert.match(bridge, /import CryptoKit/, '摘要计算使用 CryptoKit SHA256')
  assert.equal(bridge.includes('.setCookie('), false, '验收桥不得提供任何 Cookie 写入接口')
  assert.equal(bridge.includes('deleteCookie'), false)
  assert.equal(bridge.includes('nonPersistent'), false, '验收桥不得创建非持久化临时存储')
  assert.match(bridge, /getAllCookies\s*\{/, '验收桥必须使用 WKHTTPCookieStore.getAllCookies 异步完成回调')
  assert.match(bridge, /WKHTTPCookieStoreObserver/, '验收桥必须通过 WKHTTPCookieStoreObserver.cookiesDidChange 观测变更')
  assert.match(bridge, /func cookiesDidChange\(in cookieStore: WKHTTPCookieStore\)/, '必须实现 cookiesDidChange(in:) 回调')
  assert.match(bridge, /httpCookieStore\.add\(self\)/, '必须注册为 WKHTTPCookieStore 观察者')
  assert.match(bridge, /WKWebsiteDataStore\.default\(\)/, '必须校验/使用默认持久化数据存储')
  assert.match(bridge, /override func capacitorDidLoad\(\)/, '必须在 CAPBridgeViewController.capacitorDidLoad 挂载验收桥')
  assert.match(bridge, /rawValueIncluded/)
  assert.match(bridge, /"rawValuesReturned": false/)
  for (const m of IOS_ALLOWED_BRIDGE_METHODS) {
    assert.ok(bridge.includes(`"${m}"`), `验收桥必须声明允许方法 ${m}`)
    assert.ok(bridge.includes(m), `验收桥 JS 驱动必须暴露允许方法 ${m}`)
  }
  // 不允许通过 JS 读取 HttpOnly 会话 Cookie 原始值或写 document.cookie
  assert.equal(/document\.cookie\s*=/.test(bridge), false, '不得通过 JavaScript 写入 document.cookie')
  assert.match(bridge, /auditDocumentCookie/, '驱动必须审计 document.cookie 仅可见非 HttpOnly CSRF Cookie')
  assert.match(bridge, /sessionReadableByJs:\s*\/\(\?:\^\|;\\s\*\)__Host-fv_session=\//, '必须审计 document.cookie 是否可读会话 Cookie（只记录布尔值，不记录值）')
  // 重放旧 Cookie 只用独立 ephemeral URLSession，并把原始值留在原生内存
  assert.match(bridge, /URLSessionConfiguration\.ephemeral/, '旧 Cookie 重放必须使用独立 ephemeral URLSession')
  assert.match(bridge, /httpShouldSetCookies = false/, '重放会话不得自动携带任何 Cookie')
  assert.match(bridge, /httpCookieStorage = nil/)
  assert.match(bridge, /case "fvReplayOldSession"/)

  // CapacitorView 仅在验收条件分发到桥视图控制器
  const capView = read('client/ios/App/App/CapacitorView.swift')
  assert.match(capView, /#if FV_ACCEPTANCE_COOKIE_BRIDGE[\s\S]*FvAcceptanceBridgeViewController\(\)[\s\S]*#else[\s\S]*CAPBridgeViewController\(\)[\s\S]*#endif/, 'CapacitorView 必须仅在 FV_ACCEPTANCE_COOKIE_BRIDGE 下使用验收桥视图控制器')

  // 服务端信任来源未被放宽
  assert.deepEqual([...DEFAULT_MOBILE_ORIGINS], ['https://localhost', 'capacitor://localhost'], '生产默认移动端来源不得扩大')
  assert.deepEqual([...TRUSTED_CUSTOM_SCHEME_ORIGINS], ['capacitor://localhost'], '受信任自定义 scheme 来源不得扩大')
})

test('验收脚本本身：Cookie 安全约束与验收配置（不关闭 Secure/SameSite/Origin，不保存原始值，不启用生产）', () => {
  const script = read('scripts/ios-cookie-acceptance.mjs')
  assert.equal(script.includes(IOS_BUNDLE_ID), true)
  assert.match(script, /AUTH_TRANSPORT:\s*'cookie'/, '隔离验收服务端必须显式 AUTH_TRANSPORT=cookie')
  assert.match(script, /NODE_ENV:\s*'production'/, '隔离验收服务端必须 NODE_ENV=production（保持生产安全配置：Secure/Origin 强制）')
  assert.match(script, /PUBLIC_BASE_URL:\s*IOS_ACCEPTANCE_BASE_URL/, 'PUBLIC_BASE_URL 仅指向隔离 localhost:3101 测试来源')
  assert.match(script, /simctl.*add-root-cert|'keychain'[\s\S]*'add-root-cert'/, '测试 CA 仅安装进模拟器信任库')
  assert.match(script, /SWIFT_ACTIVE_COMPILATION_CONDITIONS=\$\{conditions\}/, '验收桥条件仅通过 xcodebuild 命令行注入')
  assert.match(script, /`DEBUG SWIFT_PACKAGE \$\{IOS_BRIDGE_CONDITION\}`/, '命令行覆盖编译条件时必须保留 SWIFT_PACKAGE（Capacitor 依赖它导出 CapacitorObjC/UIKit 符号）')
  assert.match(script, /ARCHS=\$\{targetArch\}/, '必须只编译 runner 本机架构（Xcode 26 模拟器 SDK 不再提供 x86_64 切片）')
  assert.match(script, /ONLY_ACTIVE_ARCH=YES/, '仅编译本机架构，避免 generic 目的地同时编译不支持的架构')
  assert.match(script, /scanBundleForMarkers\(builds\.controlRelease\.appPath\)/, '必须扫描 Release 构建不含验收桥标记')
  assert.match(script, /scanArtifactTree\(outDir/, '必须对输出目录做递归敏感信息扫描')
  assert.match(script, /physicalDevice:[\s\S]*verified:\s*false/, '真机未验证必须在证据中明确标记')
  assert.equal(/AUTH_TRANSPORT:\s*'(bearer|both)'/.test(script), false, '验收脚本不得切回 bearer/both 或降低安全配置')
  assert.equal(/rejectUnauthorized:\s*true/.test(script), false)
})

test('CI 工作流：ios-cookie-webview-acceptance（macos-latest / Node 24）执行构建边界+模拟器验收并上传证据', () => {  const ci = read('.github/workflows/ci.yml')
  const jobStart = ci.indexOf('  ios-cookie-webview-acceptance:')
  assert.ok(jobStart > 0, 'CI 必须包含 ios-cookie-webview-acceptance Job')
  const jobText = ci.slice(jobStart)
  assert.match(jobText, /runs-on:\s*macos-latest/, 'iOS 验收必须运行在 macOS runner（Xcode + iOS Simulator）')
  assert.match(jobText, /node-version:\s*24\b/, 'iOS 验收必须固定 Node 24（Capacitor CLI 9 要求 Node >= 24）')
  assert.match(jobText, /xcodebuild -version/, '必须先确认 Xcode 可用')
  assert.match(jobText, /node scripts\/ios-cookie-acceptance\.mjs --run --out-dir/, '必须执行 iOS WKWebView Cookie 验收脚本')
  assert.match(jobText, /--tls-cert-dir/, '构建与运行阶段必须共享同一测试 CA 目录（与模拟器信任库一致）')
  assert.match(jobText, /uses:\s*actions\/upload-artifact@v7/, '必须上传 iOS 验收证据')
  assert.match(jobText, /if:\s*always\(\)/, '证据必须在失败时也上传')
  assert.ok(jobText.includes('ios-cookie-webview-evidence'))
  assert.equal(ISO_PROD_CHECK(), true)
  function ISO_PROD_CHECK() {
    const script = read('scripts/ios-cookie-acceptance.mjs')
    return script.includes(IOS_PRODUCTION_SERVER_URL) && script.includes(IOS_ACCEPTANCE_BASE_URL)
  }
})

test('第四十三阶段：最低 iOS 版本探测（iOS 16 运行时缺失必须标记未验证，不提高部署目标，不把最新版本当 iOS 16）', () => {
  const onlyLatest = {
    runtimes: [
      { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-5', name: 'iOS 18.5', version: '18.5', isAvailable: true },
      { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5', name: 'iOS 26.5', version: '26.5', isAvailable: true },
      { identifier: 'com.apple.CoreSimulator.SimRuntime.watchOS-26-0', name: 'watchOS 26.0', version: '26.0', isAvailable: true }
    ]
  }
  const devices = {
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ name: 'iPhone 17', udid: 'u1', isAvailable: true }]
    }
  }
  const no16 = evaluateRuntimeCompatibility({ runtimesJson: onlyLatest, devicesJson: devices, deploymentTarget: parseDeploymentTarget('IPHONEOS_DEPLOYMENT_TARGET = 16.0;') })
  assert.equal(no16.deploymentTarget, '16.0')
  assert.equal(no16.deploymentTargetRaised, false)
  assert.equal(no16.installedIosRuntimeCount, 2, '只统计 iOS 运行时')
  assert.equal(no16.ios16RuntimeAvailable, false)
  assert.equal(no16.ios16Verified, false, '缺少 iOS 16 运行时不得声称兼容通过')
  assert.equal(no16.ios16Attempted, false)
  assert.equal(no16.ios16Status, 'runtime-unavailable-on-runner')
  assert.equal(no16.latestRuntime.identifier, 'com.apple.CoreSimulator.SimRuntime.iOS-26-5')
  assert.match(no16.reason, /未安装 iOS 16/)

  const with16 = evaluateRuntimeCompatibility({
    runtimesJson: {
      runtimes: [
        { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-16-4', name: 'iOS 16.4', version: '16.4', isAvailable: true },
        { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5', name: 'iOS 26.5', version: '26.5', isAvailable: true }
      ]
    },
    devicesJson: { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-16-4': [{ name: 'iPhone 14', isAvailable: true }] } },
    deploymentTarget: '16.0'
  })
  assert.equal(with16.ios16RuntimeAvailable, true)
  assert.equal(with16.ios16Runtime, 'com.apple.CoreSimulator.SimRuntime.iOS-16-4')
  assert.equal(with16.ios16DeviceCount, 1)
  assert.equal(with16.ios16Verified, false, '即使运行时存在，未实际执行完整生命周期仍不得标记已通过')

  assert.equal(parseDeploymentTarget('IPHONEOS_DEPLOYMENT_TARGET = 16.0;\nIPHONEOS_DEPLOYMENT_TARGET = 15.0;'), '16.0')
  assert.equal(parseDeploymentTarget('no target', '16.0'), '16.0')

  const script = read('scripts/ios-cookie-acceptance.mjs')
  assert.match(script, /xcrun\(\['list', 'runtimes', '-j'\]/, '验收脚本必须探测 runner 已安装的模拟器运行时')
  assert.match(script, /runtimeCompatibility,/, '运行时兼容性结果必须写入证据/汇总')
  assert.ok(script.includes('bundledLocalMode:') && script.includes("pageOrigin: 'capacitor://localhost'") && script.includes('tested: false'), '本地打包来源形态必须明确标记未测试')
  const pbxproj = read('client/ios/App/App.xcodeproj/project.pbxproj')
  assert.equal(parseDeploymentTarget(pbxproj), '16.0', '不得未经评估提高最低 iOS 部署版本')
})
