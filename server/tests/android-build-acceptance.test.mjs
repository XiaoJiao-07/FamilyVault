// 第十六阶段：Android 构建验收脚本的 ZIP/APK 校验逻辑单测（不依赖 Android SDK）
//
// 运行：node --test server/tests/android-build-acceptance.test.mjs
//
// 真实 Gradle 构建在 CI 的 android-build-acceptance Job 中执行
// （cap sync android + ./gradlew assembleDebug + 本脚本校验 APK 内容）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { listZipEntries, verifyApk, verifyAndroidLayout, readZipEntry, parseAaptBadging, parseBundletoolManifest, evaluateManifestPolicy, evaluateManifestHardening, parseApksignerOutput, evaluateSignerPolicy, verifyProductionCapConfig, parseKeytoolOwner, parseKeytoolCertificates, EXPECTED_MANIFEST, PRODUCTION_CAP_CONFIG, ACCEPTANCE_BRIDGE_MARKERS, scanDexForBridgeMarkers, scanApkForBridgeMarkers, scanAabForBridgeMarkers, BRIDGE_GUARD_MARKER, evaluateBridgeIsolation, collectReleaseArtifacts } from '../../scripts/android-build-acceptance.mjs'

function makeStoredZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt32LE(0, 14) // crc (reader does not validate)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    localParts.push(local, data)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralParts.push(central)
    offset += local.length + data.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralBuf, eocd])
}

function realisticApkEntries() {
  const entries = [
    ['AndroidManifest.xml', '<manifest package="com.familyvault.app"/>'],
    ['classes.dex', Buffer.alloc(2048, 1)],
    ['classes2.dex', Buffer.alloc(1024, 2)],
    ['resources.arsc', Buffer.alloc(4096, 3)],
    ['assets/capacitor.config.json', '{"appId":"com.familyvault.app","webDir":"dist"}'],
    ['assets/public/index.html', '<div id="app"></div><script type="module" src="/assets/index-abc123.js"></script>'],
    ['assets/public/assets/index-abc123.js', Buffer.alloc(600 * 1024, 4)],
    ['assets/public/assets/index-def456.css', Buffer.alloc(64 * 1024, 5)],
    ['assets/public/assets/HomePage-xyz789.js', 'console.log(1)'],
    ['assets/public/manifest.webmanifest', '{"name":"FamilyVault"}'],
    ['assets/public/sw.js', 'workbox'],
    ['assets/public/icons/icon-192.png', Buffer.alloc(2048, 6)],
    ['assets/public/icons/icon-512.png', Buffer.alloc(4096, 7)],
    ['res/mipmap-xxxhdpi/ic_launcher.png', Buffer.alloc(1024, 8)],
    ['META-INF/MANIFEST.MF', 'Manifest-Version: 1.0']
  ]
  // 填充到 100+ 条目，模拟真实 APK 体积（>1MB）与条目数
  for (let i = 0; i < 100; i += 1) entries.push([`res/drawable-v24/ic_asset_${i}.xml`, `<shape name="${i}"/>`])
  entries.push(['assets/public/assets/BigPage-chunk1.js', Buffer.alloc(512 * 1024, 9)])
  return entries
}

test('ZIP 解析与 APK 校验：包含 Capacitor 9 Web 产物与全部必需项的 Debug APK 通过', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv16-apk-'))
  try {
    const apk = path.join(tmp, 'app-debug.apk')
    const zip = makeStoredZip(realisticApkEntries())
    fs.writeFileSync(apk, zip)
    const entries = listZipEntries(apk)
    assert.ok(entries.length >= 100)
    assert.ok(entries.some(e => e.name === 'assets/public/index.html'))
    assert.ok(entries.some(e => e.name === 'classes.dex'))
    const res = verifyApk(apk)
    assert.equal(res.ok, true, res.errors.join('；'))
    assert.equal(res.info.hasDex, true)
    assert.equal(res.info.hasCapacitorConfig, true)
    assert.ok(res.info.apkBytes > 1024 * 1024)
    assert.ok(res.info.publicFileCount >= 8)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('APK 校验阻断：缺少 Web 产物 / Capacitor 配置 / dex / 体积不足时明确失败', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv16-apk-bad-'))
  try {
    const entries = realisticApkEntries().filter(([name]) => ![
      'assets/public/index.html',
      'assets/public/assets/index-abc123.js',
      'assets/public/sw.js',
      'assets/capacitor.config.json',
      'classes.dex',
      'classes2.dex'
    ].includes(name))
    const apk = path.join(tmp, 'app-debug.apk')
    fs.writeFileSync(apk, makeStoredZip(entries))
    const res = verifyApk(apk)
    assert.equal(res.ok, false)
    for (const re of [/AndroidManifest|assets\/public\/index\.html/, /index-\*\.js/, /sw\.js/, /capacitor\.config\.json/, /classes\.dex/]) {
      assert.ok(res.errors.some(e => re.test(e)), `应报告缺失 ${re}：${res.errors.join('\n')}`)
    }

    // 体积过小（<1MB）且条目不足
    const tiny = path.join(tmp, 'tiny.apk')
    fs.writeFileSync(tiny, makeStoredZip([['AndroidManifest.xml', 'x'], ['classes.dex', 'y']]))
    const tinyRes = verifyApk(tiny)
    assert.equal(tinyRes.ok, false)
    assert.ok(tinyRes.errors.some(e => /体积异常/.test(e)))
    assert.ok(tinyRes.errors.some(e => /条目数量异常/.test(e)))

    const missing = verifyApk(path.join(tmp, 'not-exist.apk'))
    assert.equal(missing.ok, false)
    assert.ok(missing.errors[0].includes('APK 不存在'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

function makeAndroidLayoutFixture(root) {
  const dir = path.join(root, 'client/android')
  const write = (rel, content) => {
    const p = path.join(dir, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  write('app/src/main/assets/capacitor.config.json', JSON.stringify({ appId: 'com.familyvault.app', webDir: 'dist' }))
  write('app/src/main/assets/public/index.html', '<div id="app"></div><script type="module" src="/assets/index-abc123.js"></script>')
  write('app/src/main/assets/public/assets/index-abc123.js', 'console.log(1)')
  write('app/src/main/assets/public/sw.js', 'workbox')
  write('app/src/main/assets/public/manifest.webmanifest', '{}')
  write('capacitor.settings.gradle', "include ':capacitor-android'\nproject(':capacitor-android').projectDir = new File('../node_modules/@capacitor/android/capacitor')\n")
  write('app/capacitor.build.gradle', 'android {\n  compileOptions {\n    sourceCompatibility JavaVersion.VERSION_21\n    targetCompatibility JavaVersion.VERSION_21\n  }\n}\n')
  write('settings.gradle', "// Capacitor 9 不静态引入 Cordova 工程\ninclude ':app'\napply from: 'capacitor.settings.gradle'\n")
  write('app/build.gradle', [
    "apply plugin: 'com.android.application'",
    "apply from: 'capacitor.build.gradle'",
    "def fvAcceptanceCookieBridge = findProperty('fvAcceptanceCookieBridge')?.toString()?.trim()?.toLowerCase() == 'true'",
    "def fvBridgeEnvRaw = (System.getenv('FV_ACCEPTANCE_COOKIE_BRIDGE') ?: '').trim()",
    "def fvBridgeOrgEnvRaw = (System.getenv('ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge') ?: '').trim()",
    "def fvBridgeSysRaw = (System.getProperty('fvAcceptanceCookieBridge') ?: '').trim()",
    "if (fvBridgeEnvRaw || fvBridgeOrgEnvRaw || fvBridgeSysRaw) throw new GradleException('FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED: env rejected')",
    "if (fvAcceptanceCookieBridge) {",
    "  def fvRequestedTasks = gradle.startParameter.taskNames",
    "  gradle.taskGraph.whenReady { graph -> throw new GradleException('FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED: release blocked') }",
    "}",
    "android { sourceSets { main { java.srcDir(fvAcceptanceCookieBridge ? 'src/acceptanceBridge/java' : 'src/standardBridge/java') } } }"
  ].join('\n'))
  write('variables.gradle', 'ext {\n    minSdkVersion = 26\n    compileSdkVersion = 37\n    targetSdkVersion = 37\n}\n')
  write('build.gradle', "buildscript {\n    dependencies {\n        classpath 'com.android.tools.build:gradle:9.4.1'\n    }\n}\n")
  write('gradle/wrapper/gradle-wrapper.properties', 'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.8.2-all.zip\n')
  write('../node_modules/@capacitor/android/package.json', JSON.stringify({ name: '@capacitor/android', version: '9.2.0' }))
  write('../node_modules/@capacitor/android/capacitor/build.gradle', '// capacitor android gradle module\n')
  return dir
}

test('Capacitor 9 Android 布局校验：拒绝静态 Cordova 工程引入与旧工具链（AGP/Gradle/minSdk/compileSdk）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv16-android-layout-'))
  try {
    const androidDir = makeAndroidLayoutFixture(tmp)
    const ok = verifyAndroidLayout(tmp)
    assert.equal(ok.ok, true, ok.errors.join('；'))
    assert.equal(ok.info.appId, 'com.familyvault.app')
    assert.equal(ok.info.capacitorAndroidVersion, '9.2.0')
    assert.equal(ok.info.minSdk, 26)
    assert.equal(ok.info.compileSdk, 37)
    assert.equal(ok.info.agp, '9.4.1')
    assert.equal(ok.info.gradle, '9.8.2')
    assert.equal(ok.info.javaVersion, '21')

    const restore = (rel, content) => fs.writeFileSync(path.join(androidDir, rel), content)
    const validSettings = fs.readFileSync(path.join(androidDir, 'settings.gradle'), 'utf8')
    restore('settings.gradle', `${validSettings}\ninclude ':capacitor-cordova-android-plugins'\n`)
    const staleCordova = verifyAndroidLayout(tmp)
    assert.equal(staleCordova.ok, false)
    assert.ok(staleCordova.errors.some(e => /settings\.gradle 不得静态引入/.test(e)), staleCordova.errors.join('；'))
    restore('settings.gradle', validSettings)

    const validAppBuild = fs.readFileSync(path.join(androidDir, 'app/build.gradle'), 'utf8')
    restore('app/build.gradle', `${validAppBuild}\ndependencies { implementation project(':capacitor-cordova-android-plugins') }\n`)
    const staleAppDep = verifyAndroidLayout(tmp)
    assert.equal(staleAppDep.ok, false)
    assert.ok(staleAppDep.errors.some(e => /app\/build\.gradle 不得静态依赖/.test(e)), staleAppDep.errors.join('；'))
    restore('app/build.gradle', `${validAppBuild}\nandroid { buildTypes { release { proguardFiles getDefaultProguardFile('proguard-android.txt'), 'proguard-rules.pro' } } }\n`)
    const legacyProguard = verifyAndroidLayout(tmp)
    assert.equal(legacyProguard.ok, false)
    assert.ok(legacyProguard.errors.some(e => /proguard-android\.txt/.test(e)), legacyProguard.errors.join('；'))
    restore('app/build.gradle', validAppBuild)

    restore('variables.gradle', 'ext {\n    minSdkVersion = 24\n    compileSdkVersion = 36\n    targetSdkVersion = 36\n}\n')
    const oldSdk = verifyAndroidLayout(tmp)
    assert.equal(oldSdk.ok, false)
    assert.ok(oldSdk.errors.some(e => /minSdkVersion >= 26/.test(e)), oldSdk.errors.join('；'))
    assert.ok(oldSdk.errors.some(e => /compileSdkVersion >= 37/.test(e)), oldSdk.errors.join('；'))

    restore('build.gradle', "buildscript { dependencies { classpath 'com.android.tools.build:gradle:8.13.0' } }\n")
    restore('gradle/wrapper/gradle-wrapper.properties', 'distributionUrl=https\\://services.gradle.org/distributions/gradle-8.14.3-all.zip\n')
    const oldToolchain = verifyAndroidLayout(tmp)
    assert.equal(oldToolchain.ok, false)
    assert.ok(oldToolchain.errors.some(e => /AGP 9\.x/.test(e)), oldToolchain.errors.join('；'))
    assert.ok(oldToolchain.errors.some(e => /Gradle Wrapper 9\.x/.test(e)), oldToolchain.errors.join('；'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ---------- 第十七阶段：Release APK/AAB 元数据、权限与签名校验 ----------

function realisticBadging(overrides = {}) {
  const p = { packageName: 'com.familyvault.app', versionCode: 1, versionName: '1.0', minSdk: 26, targetSdk: 37, permissions: [...EXPECTED_MANIFEST.requiredPermissions], ...overrides }
  return [
    `package: name='${p.packageName}' versionCode='${p.versionCode}' versionName='${p.versionName}' compileSdkVersion='37' platformBuildVersionName='16'`,
    `sdkVersion:'${p.minSdk}'`,
    `targetSdkVersion:'${p.targetSdk}'`,
    ...p.permissions.map(name => `uses-permission: name='${name}'`),
    'application-label:\'家史馆\'',
    'launchable-activity: name=\'com.familyvault.app.MainActivity\''
  ].join('\n')
}

test('Release APK badging 解析与权限/SDK/版本策略：符合预期通过，出现危险或白名单外权限即失败', () => {
  const parsed = parseAaptBadging(realisticBadging())
  assert.equal(parsed.packageName, 'com.familyvault.app')
  assert.equal(parsed.versionCode, 1)
  assert.equal(parsed.versionName, '1.0')
  assert.equal(parsed.minSdk, 26)
  assert.equal(parsed.targetSdk, 37)
  assert.deepEqual(parsed.permissions.sort(), [...EXPECTED_MANIFEST.requiredPermissions].sort())
  const ok = evaluateManifestPolicy(parsed)
  assert.equal(ok.ok, true, ok.errors.join('；'))
  assert.equal(ok.info.minSdk, 26)

  // Android build-tools 37 的 aapt2 badging 使用 minSdkVersion:'26' 字段名（旧版为 sdkVersion）
  const altParsed = parseAaptBadging(realisticBadging().replace("sdkVersion:'26'", "minSdkVersion:'26'"))
  assert.equal(altParsed.minSdk, 26)
  assert.equal(evaluateManifestPolicy(altParsed).ok, true)

  // AndroidX 合并的包内动态接收器权限允许存在
  const withDynamic = evaluateManifestPolicy(parseAaptBadging(realisticBadging({
    permissions: [...EXPECTED_MANIFEST.requiredPermissions, 'com.familyvault.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION']
  })))
  assert.equal(withDynamic.ok, true, withDynamic.errors.join('；'))

  // 多余危险权限 / 白名单外权限必须被拒绝
  const camera = evaluateManifestPolicy(parseAaptBadging(realisticBadging({
    permissions: [...EXPECTED_MANIFEST.requiredPermissions, 'android.permission.CAMERA']
  })))
  assert.equal(camera.ok, false)
  assert.ok(camera.errors.some(e => /不必要\/危险权限.*CAMERA/.test(e)), camera.errors.join('；'))

  const storage = evaluateManifestPolicy(parseAaptBadging(realisticBadging({
    permissions: [...EXPECTED_MANIFEST.requiredPermissions, 'android.permission.READ_EXTERNAL_STORAGE']
  })))
  assert.equal(storage.ok, false)

  const unknown = evaluateManifestPolicy(parseAaptBadging(realisticBadging({
    permissions: [...EXPECTED_MANIFEST.requiredPermissions, 'com.example.OTHER_PERMISSION']
  })))
  assert.equal(unknown.ok, false)
  assert.ok(unknown.errors.some(e => /未在权限白名单内/.test(e)))

  // 缺少必需权限
  const missing = evaluateManifestPolicy(parseAaptBadging(realisticBadging({ permissions: ['android.permission.INTERNET'] })))
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some(e => /缺少必需权限：android\.permission\.RECORD_AUDIO/.test(e)))

  // 版本/包名/SDK 不符
  const wrong = evaluateManifestPolicy(parseAaptBadging(realisticBadging({ packageName: 'com.other.app', versionCode: 2, versionName: '2.0', minSdk: 24, targetSdk: 36 })))
  assert.equal(wrong.ok, false)
  for (const re of [/包名不符/, /versionCode 不符/, /versionName 不符/, /minSdk 不符/, /targetSdk 不符/]) {
    assert.ok(wrong.errors.some(e => re.test(e)), `应报告 ${re}：${wrong.errors.join('；')}`)
  }
})

test('AAB manifest（bundletool textproto / XML）解析与同样的策略校验', () => {
  const textproto = [
    'package: "com.familyvault.app"',
    'version_code: 1',
    'version_name: "1.0"',
    'uses_sdk {',
    '  min_sdk_version: 26',
    '  target_sdk_version: 37',
    '}',
    'uses_permission {',
    '  name: "android.permission.INTERNET"',
    '}',
    'uses_permission {',
    '  name: "android.permission.RECORD_AUDIO"',
    '}',
    'uses_permission {',
    '  name: "android.permission.MODIFY_AUDIO_SETTINGS"',
    '}'
  ].join('\n')
  const parsed = parseBundletoolManifest(textproto)
  assert.equal(parsed.packageName, 'com.familyvault.app')
  assert.equal(parsed.versionCode, 1)
  assert.equal(parsed.versionName, '1.0')
  assert.equal(parsed.minSdk, 26)
  assert.equal(parsed.targetSdk, 37)
  assert.deepEqual(parsed.permissions.sort(), [...EXPECTED_MANIFEST.requiredPermissions].sort())
  assert.equal(evaluateManifestPolicy(parsed).ok, true)

  const xml = `<manifest package="com.familyvault.app" android:versionCode="1" android:versionName="1.0"><uses-sdk android:minSdkVersion="26" android:targetSdkVersion="37"/><uses-permission android:name="android.permission.INTERNET"/><uses-permission android:name="android.permission.RECORD_AUDIO"/><uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS"/></manifest>`
  const parsedXml = parseBundletoolManifest(xml)
  assert.equal(parsedXml.packageName, 'com.familyvault.app')
  assert.equal(parsedXml.versionCode, 1)
  assert.equal(evaluateManifestPolicy(parsedXml).ok, true)

  const bad = parseBundletoolManifest(textproto.replace('android.permission.MODIFY_AUDIO_SETTINGS', 'android.permission.CAMERA'))
  assert.equal(evaluateManifestPolicy(bad).ok, false)
})

test('manifest 加固检查：禁止 networkSecurityConfig 与明文流量，必须 allowBackup=false', () => {
  const safe = `E: application (line=5)
      A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=(type 0x12)0x0
      A: http://schemas.android.com/apk/res/android:label(0x01010001)="@string/app_name"`
  assert.equal(evaluateManifestHardening(safe).ok, true, evaluateManifestHardening(safe).errors.join('；'))

  const backupTrue = safe.replace('(type 0x12)0x0', '(type 0x12)0xffffffff')
  const r1 = evaluateManifestHardening(backupTrue)
  assert.equal(r1.ok, false)
  assert.ok(r1.errors.some(e => /allowBackup/.test(e)))

  const noBackup = safe.replace(/allowBackup[^\n]*\n/, '')
  const r2 = evaluateManifestHardening(noBackup)
  assert.equal(r2.ok, false)
  assert.ok(r2.errors.some(e => /未能从 manifest 确认 allowBackup=false/.test(e)))

  const cleartext = `${safe}\n      A: http://schemas.android.com/apk/res/android:usesCleartextTraffic(0x010104ec)=(type 0x12)0xffffffff`
  const r3 = evaluateManifestHardening(cleartext)
  assert.equal(r3.ok, false)
  assert.ok(r3.errors.some(e => /usesCleartextTraffic/.test(e)))

  const netSec = `${safe}\n      A: http://schemas.android.com/apk/res/android:networkSecurityConfig(0x01010527)=@0x7f0f0000`
  const r4 = evaluateManifestHardening(netSec)
  assert.equal(r4.ok, false)
  assert.ok(r4.errors.some(e => /networkSecurityConfig/.test(e)))
})

test('APK/AAB 签名策略：Release 必须为 CI 临时证书，Debug 必须为 Android Debug 证书，伪造/未验证签名失败', () => {
  const ciOut = [
    'Verifies',
    'Verified using v2 scheme (APK Signature Scheme v2): true',
    'Number of signers: 1',
    'Signer #1 certificate DN: CN=FamilyVault CI Temporary Test, OU=CI Only, O=FamilyVault CI, L=CI, ST=CI, C=CN',
    'Signer #1 certificate SHA-256 digest: a1b2c3d4'
  ].join('\n')
  const debugOut = [
    'Verifies',
    'Number of signers: 1',
    'Signer #1 certificate DN: C=US, O=Android, CN=Android Debug',
    'Signer #1 certificate SHA-256 digest: deadbeef'
  ].join('\n')

  const ciParsed = parseApksignerOutput(ciOut)
  assert.equal(ciParsed.verified, true)
  assert.equal(ciParsed.signers[0].dn, 'CN=FamilyVault CI Temporary Test, OU=CI Only, O=FamilyVault CI, L=CI, ST=CI, C=CN')
  assert.equal(ciParsed.signers[0].sha256, 'a1b2c3d4')
  assert.equal(evaluateSignerPolicy(ciParsed, 'ci').ok, true)
  assert.equal(evaluateSignerPolicy(ciParsed, 'debug').ok, false, 'CI 临时证书不得当作 Debug 证书')

  const debugParsed = parseApksignerOutput(debugOut)
  assert.equal(evaluateSignerPolicy(debugParsed, 'debug').ok, true)
  const debugAsRelease = evaluateSignerPolicy(debugParsed, 'ci')
  assert.equal(debugAsRelease.ok, false)
  assert.ok(debugAsRelease.errors.some(e => /CI 临时测试证书/.test(e)))
  assert.ok(debugAsRelease.errors.some(e => /不得使用 Android Debug 证书/.test(e)))

  // 仅 v2 签名（minSdk 26 的 AGP 构建默认 v1=false）：apksigner 输出 V2 Signer: 前缀
  const v2Only = parseApksignerOutput([
    'Verifies',
    'Verified using v1 scheme (JAR signing): false',
    'Verified using v2 scheme (APK Signature Scheme v2): true',
    'Number of signers: 1',
    'V2 Signer: certificate DN: C=US, O=Android, CN=Android Debug',
    'V2 Signer: certificate SHA-256 digest: 5dfd739057f8b94488aea9226bc05695c99e81789c204b0d9baacbb58276fec0',
    'V2 Signer: certificate SHA-1 digest: deadbeef'
  ].join('\n'))
  assert.equal(v2Only.verified, true)
  assert.equal(v2Only.signers.length, 1)
  assert.equal(v2Only.signers[0].dn, 'C=US, O=Android, CN=Android Debug')
  assert.equal(v2Only.signers[0].sha256, '5dfd739057f8b94488aea9226bc05695c99e81789c204b0d9baacbb58276fec0')
  assert.equal(evaluateSignerPolicy(v2Only, 'debug').ok, true)

  // 空签名 / 未验证
  const unverified = evaluateSignerPolicy(parseApksignerOutput('DOES NOT VERIFY'), 'ci')
  assert.equal(unverified.ok, false)
  assert.ok(unverified.errors.some(e => /签名校验未通过/.test(e)))
  assert.ok(unverified.errors.some(e => /未解析到签名证书/.test(e)))

  // AAB：keytool 证书主题解析
  const owners = parseKeytoolOwner('Owner: CN=FamilyVault CI Temporary Test, OU=CI Only, O=FamilyVault CI, L=CI, ST=CI, C=CN\nIssuer: CN=FamilyVault CI Temporary Test')
  assert.deepEqual(owners, ['CN=FamilyVault CI Temporary Test, OU=CI Only, O=FamilyVault CI, L=CI, ST=CI, C=CN'])
  assert.equal(evaluateSignerPolicy({ verified: true, signers: owners.map((dn, i) => ({ index: i + 1, dn })) }, 'ci').ok, true)

  // AAB：keytool -printcert 证书主题 + SHA-256 指纹
  const certs = parseKeytoolCertificates('Owner: CN=FamilyVault CI Temporary Test, OU=CI Only\nIssuer: CN=FamilyVault CI Temporary Test\nCertificate fingerprints:\n\t SHA1: 11:22\n\t SHA256: AB:CD:EF:01\nOwner: CN=Second\n\t SHA256: 02:03')
  assert.deepEqual(certs, [
    { dn: 'CN=FamilyVault CI Temporary Test, OU=CI Only', sha256: 'abcdef01' },
    { dn: 'CN=Second', sha256: '0203' }
  ])
})

test('产物内 capacitor.config.json 必须指向生产地址且不得开启 cleartext / 混合内容', () => {
  const prod = JSON.stringify({
    appId: 'com.familyvault.app',
    server: { url: PRODUCTION_CAP_CONFIG.serverUrl, cleartext: false, androidScheme: 'https' },
    android: { allowMixedContent: false }
  })
  assert.equal(verifyProductionCapConfig(prod).ok, true)

  const testUrl = JSON.stringify({
    appId: 'com.familyvault.app',
    server: { url: 'http://10.0.2.2:3100', cleartext: true, androidScheme: 'https' },
    android: { allowMixedContent: true }
  })
  const r = verifyProductionCapConfig(testUrl)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => /不是生产地址/.test(e)))
  assert.ok(r.errors.some(e => /cleartext=true/.test(e)))
  assert.ok(r.errors.some(e => /allowMixedContent/.test(e)))
  assert.equal(verifyProductionCapConfig('not-json').ok, false)
})

test('ZIP 条目读取：可读取 APK/AAB 中 capacitor.config.json 等文本条目', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv17-readzip-'))
  try {
    const zipPath = path.join(tmp, 'artifact.zip')
    fs.writeFileSync(zipPath, makeStoredZip([
      ['base/assets/capacitor.config.json', '{"appId":"com.familyvault.app"}'],
      ['base/manifest/AndroidManifest.xml', '<manifest/>']
    ]))
    assert.equal(readZipEntry(zipPath, 'base/assets/capacitor.config.json').toString('utf8'), '{"appId":"com.familyvault.app"}')
    assert.throws(() => readZipEntry(zipPath, 'base/missing.txt'), /缺少条目/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('第四十一阶段补修：Release APK/AAB 不得包含验收专用 Cookie 测试桥（dex 标记扫描），验收 APK 必须包含', () => {
  const markers = [...ACCEPTANCE_BRIDGE_MARKERS]
  assert.ok(markers.includes('__fvNativeCookieBridge'))
  assert.ok(markers.includes('fvInspectCookies'))
  assert.ok(markers.includes('fvFlushCookies'))
  // 纯 dex 缓冲扫描
  assert.equal(scanDexForBridgeMarkers([Buffer.from('standard app dex')]).clean, true)
  assert.equal(scanDexForBridgeMarkers([]).clean, true)
  const found = scanDexForBridgeMarkers([Buffer.from('...__fvNativeCookieBridge...fvInspectCookies...')])
  assert.equal(found.clean, false)
  assert.deepEqual(found.found, ['__fvNativeCookieBridge', 'fvInspectCookies'])
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r41-bridge-'))
  try {
    const apkClean = path.join(tmp, 'clean.apk')
    fs.writeFileSync(apkClean, makeStoredZip([
      ['classes.dex', Buffer.from('standard dex')],
      ['classes2.dex', Buffer.from('libraries')],
      ['AndroidManifest.xml', '<manifest/>']
    ]))
    assert.equal(scanApkForBridgeMarkers(apkClean).clean, true)
    const apkBridge = path.join(tmp, 'acceptance.apk')
    fs.writeFileSync(apkBridge, makeStoredZip([
      ['classes.dex', Buffer.from('xx__fvNativeCookieBridgexxfvFlushCookiesxx')],
      ['classes2.dex', Buffer.from('aaa')]
    ]))
    const scan = scanApkForBridgeMarkers(apkBridge)
    assert.equal(scan.clean, false)
    assert.deepEqual(scan.found, ['__fvNativeCookieBridge', 'fvFlushCookies'])
    const aabClean = path.join(tmp, 'clean.aab')
    fs.writeFileSync(aabClean, makeStoredZip([
      ['base/dex/classes.dex', Buffer.from('standard dex')],
      ['base/manifest/AndroidManifest.xml', '<manifest/>']
    ]))
    assert.equal(scanAabForBridgeMarkers(aabClean).clean, true)
    const aabBridge = path.join(tmp, 'acceptance.aab')
    fs.writeFileSync(aabBridge, makeStoredZip([['base/dex/classes.dex', Buffer.from('fvInspectCookies')]]))
    const scanAab = scanAabForBridgeMarkers(aabBridge)
    assert.equal(scanAab.clean, false)
    assert.deepEqual(scanAab.found, ['fvInspectCookies'])
    // 无 dex 条目：不能因扫描不到标记而误判干净
    const noDex = path.join(tmp, 'nodex.apk')
    fs.writeFileSync(noDex, makeStoredZip([['AndroidManifest.xml', '<manifest/>']]))
    assert.equal(scanApkForBridgeMarkers(noDex).clean, false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  // 构建验收脚本必须对 Debug/Release APK 与 AAB 执行桥接标记扫描，并拒绝带验收桥环境变量
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../..')
  const src = fs.readFileSync(path.join(root, 'scripts/android-build-acceptance.mjs'), 'utf8')
  assert.match(src, /scanApkForBridgeMarkers\(apkPath\)/, 'verifyInstalledApk 必须扫描 APK dex 桥接标记')
  assert.match(src, /scanAabForBridgeMarkers\(aabPath\)/, 'verifyBundleArtifact 必须扫描 AAB dex 桥接标记')
  assert.match(src, /不得包含验收专用 Cookie 桥接接口/, '发现桥接标记必须使构建验收失败')
  assert.match(src, /releaseApk: releaseApkOut/, 'Release APK 结果必须包含桥接扫描证据')
  assert.match(src, /releaseAab: releaseAabOut/, 'Release AAB 结果必须包含桥接扫描证据')
  assert.match(src, /FV_ACCEPTANCE_COOKIE_BRIDGE/, '正式构建验收必须拒绝开启验收桥环境变量')
  assert.match(src, /ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge/, '正式构建验收必须拒绝 Gradle 环境变量投影启用验收桥')
  assert.match(src, /ANDROID_BRIDGE_BOUNDARY_RESULT/, '构建验收必须输出验收桥边界反向验证结果')
  assert.match(src, /bridge-boundary-evidence\.json/, '反向验证证据必须写入可上传的 JSON 文件')
})

test('第四十一阶段收尾：Gradle 构建边界不可绕过（Release 禁止启用验收 Cookie 桥，环境变量不再作为启用通道）', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../..')
  const gradlePath = path.join(root, 'client/android/app/build.gradle')
  const gradleText = fs.readFileSync(gradlePath, 'utf8')
  // 真实现场 build.gradle 必须通过隔离评估
  const ok = evaluateBridgeIsolation(gradleText)
  assert.equal(ok.ok, true, ok.errors.join('；'))
  // 旧写法（findProperty ?: System.getenv(FV_ACCEPTANCE_COOKIE_BRIDGE)）不得存在
  assert.doesNotMatch(gradleText, /findProperty\('fvAcceptanceCookieBridge'\)\s*\?:\s*System\.getenv\('FV_ACCEPTANCE_COOKIE_BRIDGE'\)/, 'Gradle 不得回退为支持环境变量启用验收桥')
  // 源集必须保留 standardBridge 默认与 acceptanceBridge 显式切换（不破坏标准返回键逻辑）
  assert.match(gradleText, /'src\/standardBridge\/java'/, '必须保留标准构建源集 src/standardBridge')
  assert.match(gradleText, /'src\/acceptanceBridge\/java'/, '必须保留验收构建源集 src/acceptanceBridge')
  const standardMain = fs.readFileSync(path.join(root, 'client/android/app/src/standardBridge/java/com/familyvault/app/MainActivity.java'), 'utf8')
  assert.match(standardMain, /getOnBackPressedDispatcher\(\)\.addCallback/, '正式 MainActivity 必须保留系统返回键回退 WebView 历史逻辑')
  assert.doesNotMatch(standardMain, /AcceptanceCookieBridge|__fvNativeCookieBridge/, '正式 MainActivity 不得包含验收桥')
  // 反向变异：任一防线缺失都必须被识别
  const stripped = gradleText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
  const oldEnable = stripped
    .replace(/def fvBridgeGuardMarker = 'FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED'[\s\S]*?def fvAcceptanceCookieBridge = [^\n]+/, "def fvAcceptanceCookieBridge = (findProperty('fvAcceptanceCookieBridge') ?: System.getenv('FV_ACCEPTANCE_COOKIE_BRIDGE') ?: 'false').toString().toLowerCase() == 'true'")
  const oldEnableEval = evaluateBridgeIsolation(oldEnable)
  assert.equal(oldEnableEval.ok, false)
  assert.ok(oldEnableEval.errors.some(e => /FV_ACCEPTANCE_COOKIE_BRIDGE 环境变量/.test(e)), oldEnableEval.errors.join('；'))
  for (const [label, mutated] of [
    ['缺少配置期 startParameter.taskNames 检查', stripped.replace(/gradle\.startParameter\.taskNames/g, 'gradle.startParameter.taskNamesDisabled')],
    ['缺少任务图期 taskGraph.whenReady 检查', stripped.replace(/gradle\.taskGraph\.whenReady/g, 'gradle.taskGraph.whenReadyDisabled')],
    ['缺少 Release 守卫标记', stripped.replaceAll('FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED', 'NO_MARKER')],
    ['缺少 standardBridge 源集', stripped.replaceAll("'src/standardBridge/java'", "'src/missingBridge/java'")],
    ['缺少环境变量拒绝', stripped.replace(/System\.getenv\('FV_ACCEPTANCE_COOKIE_BRIDGE'\)/g, 'System.getenv("OTHER")')],
    ['缺少 ORG_GRADLE_PROJECT 环境变量拒绝', stripped.replace(/ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge/g, 'ORG_GRADLE_PROJECT_other')],
    ['缺少 -D 系统属性拒绝', stripped.replace(/System\.getProperty\('fvAcceptanceCookieBridge'\)/g, 'System.getProperty("other")')]
  ]) {
    const r = evaluateBridgeIsolation(mutated)
    assert.equal(r.ok, false, `${label} 必须被拒绝`)
  }
  // collectReleaseArtifacts 只收集 Release APK/AAB，供“失败不残留产物”断言使用（临时目录验证）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r41-release-artifacts-'))
  try {
    const apkRel = 'client/android/app/build/outputs/apk/release/app-release.apk'
    const aabRel = 'client/android/app/build/outputs/bundle/release/app-release.aab'
    assert.deepEqual(collectReleaseArtifacts(tmp), [])
    fs.mkdirSync(path.dirname(path.join(tmp, apkRel)), { recursive: true })
    fs.mkdirSync(path.dirname(path.join(tmp, aabRel)), { recursive: true })
    fs.writeFileSync(path.join(tmp, apkRel), 'apk')
    fs.writeFileSync(path.join(tmp, aabRel), 'aab')
    fs.mkdirSync(path.join(tmp, 'client/android/app/build/outputs/apk/debug'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'client/android/app/build/outputs/apk/debug/app-debug.apk'), 'debug')
    assert.deepEqual(collectReleaseArtifacts(tmp), [apkRel, aabRel])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  // 构建验收脚本必须真实执行正向/反向 Gradle 构建并断言失败无残留产物
  const src = fs.readFileSync(path.join(root, 'scripts/android-build-acceptance.mjs'), 'utf8')
  assert.equal(BRIDGE_GUARD_MARKER, 'FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED')
  assert.match(src, /async function runBridgeBoundaryVerification/, '必须存在真实反向构建验证流程')
  assert.match(src, /assembleRelease.*-PfvAcceptanceCookieBridge=true|id: 'assembleRelease-with-flag', tasks: \['assembleRelease'\], extraArgs: \['-PfvAcceptanceCookieBridge=true'\]/, '必须真实验证 assembleRelease -PfvAcceptanceCookieBridge=true 失败')
  assert.match(src, /id: 'bundleRelease-with-flag', tasks: \['bundleRelease'\], extraArgs: \['-PfvAcceptanceCookieBridge=true'\]/, '必须真实验证 bundleRelease -PfvAcceptanceCookieBridge=true 失败')
  assert.match(src, /id: 'assembleRelease-with-env'[\s\S]*?FV_ACCEPTANCE_COOKIE_BRIDGE: 'true'/, '必须验证环境变量不能启用 Release 构建验收桥')
  assert.match(src, /id: 'assembleRelease-with-gradle-env-projection'[\s\S]*?ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge: 'true'/, '必须验证 Gradle 环境变量投影不能启用 Release 构建验收桥')
  assert.match(src, /id: 'assembleRelease-with-system-property'[\s\S]*?-DfvAcceptanceCookieBridge=true/, '必须验证 -D 系统属性不能启用 Release 构建验收桥')
  assert.match(src, /id: 'assemble-aggregate-with-flag', tasks: \['assemble'\]/, '必须验证聚合任务隐含 Release 变体同样被阻断')
  assert.match(src, /const noArtifactsLeft = after\.length === 0/, '反向验证必须断言失败后无 Release APK/AAB 残留')
  assert.match(src, /fail\(`\$\{c\.id\}：必须被守卫阻断且不残留 Release APK\/AAB/, '反向验证失败即判构建验收失败')
  assert.match(src, /purgeReleaseOutputs\(root\)/, '每次 Release 构建（含反向用例）前必须清理旧产物，避免历史 APK/AAB 被误认为成功结果')
  assert.match(src, /postAcceptanceStandardDebug/, '必须验证验收 Debug 构建后重建普通 Debug 不含桥')
  assert.match(src, /gradleRun\(androidDir, \['clean', 'assembleDebug'\]\)/, '普通 Debug 必须在 clean 后从零重建验证不含桥（避免增量缓存残留）')
  // 文档必须同步记录 Release 构建禁止启用验收桥与阻断标记
  for (const rel of ['docs/RELEASE_OPERATIONS_RUNBOOK.md', 'docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md']) {
    const doc = fs.readFileSync(path.join(root, rel), 'utf8')
    assert.match(doc, /FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED/, `${rel} 必须记录 Release 阻断标记`)
    assert.match(doc, /assembleRelease/, `${rel} 必须明确 assembleRelease 被禁止启用验收桥`)
    assert.match(doc, /bundleRelease/, `${rel} 必须明确 bundleRelease 被禁止启用验收桥`)
    assert.match(doc, /bridge-boundary-evidence\.json/, `${rel} 必须记录反向验证证据文件`)
  }
  assert.match(src, /scanApkForBridgeMarkers\(apkFilePath\)/, '正向验收 Debug 构建后必须做 dex 桥标记扫描（保留 dex 扫描第二道防线）')
  // 第四十五阶段：Release 签名门禁，缺少 keystore.properties 时禁止静默回退 debug 签名产出 Release APK/AAB
  const appGradle = fs.readFileSync(path.join(root, 'client/android/app/build.gradle'), 'utf8')
  assert.match(appGradle, /FV_RELEASE_SIGNING_REQUIRED/, '缺少生产/CI 测试签名时，Release 任务必须在任务图阶段失败并给出固定标记')
  assert.match(appGradle, /taskGraph\.whenReady[\s\S]*?keystorePropertiesFile\.exists\(\)[\s\S]*?release[\s\S]*?GradleException/, 'Release 签名门禁必须检查 keystore.properties 并阻断所有 Release 任务')
})
