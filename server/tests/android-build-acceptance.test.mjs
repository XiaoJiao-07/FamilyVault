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
import { listZipEntries, verifyApk, verifyAndroidLayout } from '../../scripts/android-build-acceptance.mjs'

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
  write('app/build.gradle', "apply plugin: 'com.android.application'\napply from: 'capacitor.build.gradle'\n")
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
