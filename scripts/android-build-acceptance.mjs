#!/usr/bin/env node
/**
 * Android 构建链路验收（第十六阶段：Capacitor 8.6.0 -> 9.2.0；第十七阶段：Release APK/AAB 与产物元数据/签名验收）
 *
 * 默认流程（CI 使用）：
 *   1. npx --no-install cap sync android（同步 Web 产物、生成 capacitor.config.json、更新 Gradle 工程）
 *   2. ./gradlew assembleDebug --no-daemon（需要 JDK 21 + Android SDK，CI setup-java@v6 + ubuntu-latest Android SDK）
 *   3. 解析 app-debug.apk 的 ZIP 中央目录并校验 aapt2 / apksigner / manifest 策略：
 *      - AndroidManifest.xml / classes.dex / resources.arsc
 *      - assets/public/index.html、assets/public/assets/*.js、assets/public/manifest.webmanifest、
 *        assets/public/sw.js、assets/public/icons/*.png
 *      - assets/capacitor.config.json（appId=com.familyvault.app，生产服务器地址，cleartext=false）
 *      - APK 体积与条目数量合理
 *      - 包名/versionCode/versionName/minSdk/targetSdk、权限白名单、无明文流量配置、allowBackup=false
 *      - Debug 签名证书为 Android Debug 证书
 *
 * `--release` 额外执行（第十七阶段）：
 *   4. 在系统临时目录生成仅供本次 CI 使用的临时测试签名（keytool 生成，结束即删除，绝不提交），
 *      临时写入 client/android/keystore.properties，执行 ./gradlew assembleRelease bundleRelease
 *   5. 校验 Release APK 与 AAB：
 *      - ZIP 条目与 Web 产物、生产版 capacitor.config.json
 *      - aapt2 badging / xmltree 校验包名、版本号、SDK 范围、权限白名单、allowBackup=false、无明文流量配置
 *      - apksigner 校验 Release APK 签名证书为 CI 临时证书（非 Android Debug 证书）
 *      - jarsigner + keytool 校验 AAB 签名证书
 *      - bundletool（固定版本 1.18.3 + SHA-256 校验）解析 AAB manifest 并校验同样的包名/版本/权限策略
 *   6. finally 中删除临时 keystore.properties 与临时签名文件（不残留任何签名材料）
 *
 * 本地无 Android SDK 时可执行 `node scripts/android-build-acceptance.mjs --sync-only`：
 * 仅验证 Capacitor 9 配置生成、Gradle 工程接线（Java 21 / @capacitor/android 路径）与 Web 产物拷贝。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import https from 'node:https'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT = path.resolve(__dirname, '..')
const APK_REL = 'client/android/app/build/outputs/apk/debug/app-debug.apk'
const RELEASE_APK_REL = 'client/android/app/build/outputs/apk/release/app-release.apk'
const RELEASE_AAB_REL = 'client/android/app/build/outputs/bundle/release/app-release.aab'

export const PRODUCTION_CAP_CONFIG = {
  appId: 'com.familyvault.app',
  serverUrl: 'https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY',
  androidScheme: 'https'
}

export const EXPECTED_MANIFEST = {
  packageName: 'com.familyvault.app',
  versionCode: 1,
  versionName: '1.0',
  minSdk: 26,
  targetSdk: 37,
  requiredPermissions: [
    'android.permission.INTERNET',
    'android.permission.RECORD_AUDIO',
    'android.permission.MODIFY_AUDIO_SETTINGS'
  ],
  // 危险/不必要权限：出现任何一项即判定失败（录音仅允许 RECORD_AUDIO，不申请 CAMERA/存储/位置等）
  forbiddenPermissionPattern: /(\.CAMERA$|ACCESS_(?:FINE|COARSE|BACKGROUND)_LOCATION$|READ_EXTERNAL_STORAGE$|WRITE_EXTERNAL_STORAGE$|READ_MEDIA_[A-Z_]+$|POST_NOTIFICATIONS$|READ_CONTACTS$|WRITE_CONTACTS$|READ_PHONE_STATE$|READ_CALL_LOG$|SEND_SMS$|SYSTEM_ALERT_WINDOW$|REQUEST_INSTALL_PACKAGES$|QUERY_ALL_PACKAGES$|BODY_SENSORS$|BLUETOOTH(?:_[A-Z_]+)?$|RECORD_AUDIO_BACKGROUND$)/,
  // AndroidX Core 在 targetSdk >= 33 时会合并该签名级自定义权限（仅限本包内部动态接收器，不涉及用户隐私）
  dynamicPermissionSuffix: '.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION'
}

export const BUNDLETOOL = {
  version: '1.18.3',
  url: 'https://github.com/google/bundletool/releases/download/1.18.3/bundletool-all-1.18.3.jar',
  sha256: 'a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29'
}

export function listZipEntries(zipPath) {
  const buf = fs.readFileSync(zipPath)
  if (buf.length < 22) throw new Error('ZIP 文件过小')
  let eocd = -1
  const minPos = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('未找到 ZIP EOCD 目录结束记录')
  const totalEntries = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 APK')
  }
  const entries = []
  let p = cdOffset
  for (let i = 0; i < totalEntries; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`中央目录损坏：entry ${i}`)
    const method = buf.readUInt16LE(p + 10)
    const compressedSize = buf.readUInt32LE(p + 20)
    const uncompressedSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

// 第四十一阶段补修：验收专用 Cookie 测试桥接标记。仅 -PfvAcceptanceCookieBridge=true 的验收 APK 可包含；
// 正式 Debug / Release APK 与 AAB 的 dex 中必须完全不出现（android.webkit.CookieManager.flush 等原生能力
// 只存在于验收构建的 AcceptanceCookieBridge 类，标准源集只有不含任何接口的 MainActivity）。
export const ACCEPTANCE_BRIDGE_MARKERS = Object.freeze([
  '__fvNativeCookieBridge',
  'fvInspectCookies',
  'fvFlushCookies'
])

export function scanDexForBridgeMarkers(dexBuffers, markers = ACCEPTANCE_BRIDGE_MARKERS) {
  const haystacks = (dexBuffers || []).map(b => (Buffer.isBuffer(b) ? b.toString('latin1') : String(b || '')))
  const found = []
  for (const marker of markers) {
    if (haystacks.some(h => h.includes(marker))) found.push(marker)
  }
  return { markers: [...markers], found, clean: found.length === 0 }
}

export function scanApkForBridgeMarkers(apkPath, markers = ACCEPTANCE_BRIDGE_MARKERS) {
  const entries = listZipEntries(apkPath).filter(e => /^classes\d*\.dex$/.test(e.name))
  if (!entries.length) return { markers: [...markers], found: [], clean: false, error: 'APK 内未找到 classes*.dex', dexEntries: [] }
  const buffers = entries.map(e => readZipEntry(apkPath, e.name))
  const scan = scanDexForBridgeMarkers(buffers, markers)
  return { ...scan, dexEntries: entries.map(e => e.name) }
}

export function scanAabForBridgeMarkers(aabPath, markers = ACCEPTANCE_BRIDGE_MARKERS) {
  const entries = listZipEntries(aabPath).filter(e => /^base\/dex\/classes\d*\.dex$/.test(e.name))
  if (!entries.length) return { markers: [...markers], found: [], clean: false, error: 'AAB 内未找到 base/dex/classes*.dex', dexEntries: [] }
  const buffers = entries.map(e => readZipEntry(aabPath, e.name))
  const scan = scanDexForBridgeMarkers(buffers, markers)
  return { ...scan, dexEntries: entries.map(e => e.name) }
}

// 从 ZIP/APK/AAB 中读取指定条目（支持 stored 与 deflate，忽略 ZIP64 与大文件边界）
export function readZipEntry(zipPath, entryName) {
  const buf = fs.readFileSync(zipPath)
  const entry = listZipEntries(zipPath).find(e => e.name === entryName)
  if (!entry) throw new Error(`ZIP 中缺少条目 ${entryName}`)
  const p = entry.localOffset
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) throw new Error(`本地文件头损坏：${entryName}`)
  const nameLen = buf.readUInt16LE(p + 26)
  const extraLen = buf.readUInt16LE(p + 28)
  const dataStart = p + 30 + nameLen + extraLen
  const data = buf.subarray(dataStart, dataStart + entry.compressedSize)
  if (entry.method === 0) return data
  if (entry.method === 8) return zlib.inflateRawSync(data)
  throw new Error(`不支持的 ZIP 压缩方法 ${entry.method}：${entryName}`)
}

function stripGradleComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
}

// 第四十一阶段收尾：验收 Cookie 桥与 Release 构建的不可绕过隔离。
// app/build.gradle 必须同时满足：
// - 仅显式 Gradle 属性 -PfvAcceptanceCookieBridge=true 启用（不再以 FV_ACCEPTANCE_COOKIE_BRIDGE 环境变量启用）；
// - 显式拒绝 FV_ACCEPTANCE_COOKIE_BRIDGE / ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge / -D 系统属性；
// - 在配置期（startParameter.taskNames）与任务图期（gradle.taskGraph.whenReady）双重阻断 Release 构建；
// - 保留 src/acceptanceBridge 与 src/standardBridge 源集切换。
export const BRIDGE_GUARD_MARKER = 'FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED'

export function evaluateBridgeIsolation(gradleText) {
  const errors = []
  const text = stripGradleComments(String(gradleText || ''))
  if (/findProperty\([^)]*fvAcceptanceCookieBridge[^)]*\)\s*\?:\s*System\.getenv\(\s*['"]FV_ACCEPTANCE_COOKIE_BRIDGE['"]/.test(text) ||
      /System\.getenv\(\s*['"]FV_ACCEPTANCE_COOKIE_BRIDGE['"]\s*\)\s*\?:\s*findProperty/.test(text)) {
    errors.push('app/build.gradle 不得通过 FV_ACCEPTANCE_COOKIE_BRIDGE 环境变量作为验收桥启用通道')
  }
  if (!/findProperty\(\s*['"]fvAcceptanceCookieBridge['"]\s*\)/.test(text)) {
    errors.push('app/build.gradle 缺少显式项目属性 fvAcceptanceCookieBridge')
  }
  if (!text.includes('FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED')) {
    errors.push('app/build.gradle 缺少 Release 构建禁止验收桥的守卫标记 FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED')
  }
  if (!/gradle\.startParameter\.taskNames\b/.test(text)) {
    errors.push('app/build.gradle 必须在配置期检查 startParameter.taskNames，遇到 Release/聚合任务立即失败')
  }
  if (!/gradle\.taskGraph\.whenReady\b/.test(text)) {
    errors.push('app/build.gradle 必须在任务图期进行第二次 Release 阻断（gradle.taskGraph.whenReady）')
  }
  if (!/System\.getenv\(\s*['"]FV_ACCEPTANCE_COOKIE_BRIDGE['"]\s*\)/.test(text)) {
    errors.push('app/build.gradle 必须显式拒绝 FV_ACCEPTANCE_COOKIE_BRIDGE 环境变量（仅识别显式 -P 属性）')
  }
  if (!/ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge/.test(text)) {
    errors.push('app/build.gradle 必须显式拒绝 Gradle 环境变量投影 ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge')
  }
  if (!/System\.getProperty\(\s*['"]fvAcceptanceCookieBridge['"]\s*\)/.test(text)) {
    errors.push('app/build.gradle 必须显式拒绝 -DfvAcceptanceCookieBridge 系统属性')
  }
  if (!/'src\/acceptanceBridge\/java'/.test(text) || !/'src\/standardBridge\/java'/.test(text)) {
    errors.push('app/build.gradle 必须保留 src/acceptanceBridge 与 src/standardBridge 源集切换')
  }
  return { ok: errors.length === 0, errors }
}

// 收集 Release 输出目录下可能被误认为本次构建产物的 APK/AAB（用于反向验证“失败不残留产物”）
export function collectReleaseArtifacts(root = DEFAULT_ROOT) {
  const relDirs = ['client/android/app/build/outputs/apk/release', 'client/android/app/build/outputs/bundle/release']
  const found = []
  const walk = dir => {
    if (!fs.existsSync(dir)) return
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (/\.(apk|aab)$/i.test(ent.name)) found.push(path.relative(root, full).replace(/\\/g, '/'))
    }
  }
  for (const rel of relDirs) walk(path.join(root, rel))
  return found.sort()
}

function purgeReleaseOutputs(root) {
  for (const rel of ['client/android/app/build/outputs/apk/release', 'client/android/app/build/outputs/bundle/release']) {
    fs.rmSync(path.join(root, rel), { recursive: true, force: true })
  }
}

export function verifyAndroidLayout(root = DEFAULT_ROOT) {
  const errors = []
  const info = {}
  const androidDir = path.join(root, 'client/android')
  const configPath = path.join(androidDir, 'app/src/main/assets/capacitor.config.json')
  if (!fs.existsSync(configPath)) {
    errors.push('缺少 cap sync 生成的 assets/capacitor.config.json')
  } else {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      info.appId = cfg.appId
      if (cfg.appId !== 'com.familyvault.app') errors.push(`capacitor.config.json appId 不符：${cfg.appId}`)
      if (cfg.webDir !== 'dist') errors.push(`capacitor.config.json webDir 不符：${cfg.webDir}`)
    } catch (e) {
      errors.push(`capacitor.config.json 无效：${e.message}`)
    }
  }
  const publicIndex = path.join(androidDir, 'app/src/main/assets/public/index.html')
  if (!fs.existsSync(publicIndex)) {
    errors.push('cap sync 未拷贝 Web 产物到 android/app/src/main/assets/public/index.html')
  } else {
    const html = fs.readFileSync(publicIndex, 'utf8')
    if (!html.includes('<div id="app">')) errors.push('Android assets/public/index.html 缺少 #app')
    for (const match of html.matchAll(/\/assets\/(index-[A-Za-z0-9_-]+\.(?:js|css))/g)) {
      if (!fs.existsSync(path.join(androidDir, 'app/src/main/assets/public/assets', match[1]))) {
        errors.push(`Android Web 产物缺少 assets/${match[1]}`)
      }
    }
  }
  if (!fs.existsSync(path.join(androidDir, 'app/src/main/assets/public/sw.js'))) errors.push('Android Web 产物缺少 sw.js')
  if (!fs.existsSync(path.join(androidDir, 'app/src/main/assets/public/manifest.webmanifest'))) errors.push('Android Web 产物缺少 manifest.webmanifest')

  const rootSettingsGradle = path.join(androidDir, 'settings.gradle')
  if (!fs.existsSync(rootSettingsGradle)) {
    errors.push('缺少 settings.gradle')
  } else {
    const text = stripGradleComments(fs.readFileSync(rootSettingsGradle, 'utf8'))
    if (!/apply from:\s*['"]capacitor\.settings\.gradle['"]/.test(text)) {
      errors.push("settings.gradle 缺少 apply from: 'capacitor.settings.gradle'")
    }
    if (/include\s+['"]:capacitor-cordova-android-plugins['"]/.test(text) || /project\(\s*['"]:capacitor-cordova-android-plugins['"]\s*\)/.test(text)) {
      errors.push('settings.gradle 不得静态引入 :capacitor-cordova-android-plugins（Capacitor 9 仅在启用 Cordova 时由 capacitor.settings.gradle 注入）')
    }
  }

  const appBuildGradle = path.join(androidDir, 'app/build.gradle')
  if (!fs.existsSync(appBuildGradle)) {
    errors.push('缺少 app/build.gradle')
  } else {
    const text = stripGradleComments(fs.readFileSync(appBuildGradle, 'utf8'))
    if (!/apply from:\s*['"]capacitor\.build\.gradle['"]/.test(text)) {
      errors.push("app/build.gradle 缺少 apply from: 'capacitor.build.gradle'")
    }
    if (/project\(\s*['"]:capacitor-cordova-android-plugins['"]\s*\)/.test(text)) {
      errors.push('app/build.gradle 不得静态依赖 :capacitor-cordova-android-plugins（Capacitor 9 由 capacitor.build.gradle 按 Cordova 插件开关注入）')
    }
    if (/getDefaultProguardFile\(\s*['"]proguard-android\.txt['"]\s*\)/.test(text)) {
      errors.push("app/build.gradle 不得使用 getDefaultProguardFile('proguard-android.txt')（AGP 9 已移除，改用 proguard-android-optimize.txt）")
    }
    const isolation = evaluateBridgeIsolation(text)
    for (const e of isolation.errors) errors.push(e)
    info.bridgeIsolation = isolation.ok
  }

  const variablesGradle = path.join(androidDir, 'variables.gradle')
  if (!fs.existsSync(variablesGradle)) {
    errors.push('缺少 variables.gradle')
  } else {
    const text = fs.readFileSync(variablesGradle, 'utf8')
    const minSdkRaw = (text.match(/minSdkVersion\s*=\s*(\d+)/) || [])[1]
    const compileSdkRaw = (text.match(/compileSdkVersion\s*=\s*(\d+)/) || [])[1]
    info.minSdk = minSdkRaw ? Number(minSdkRaw) : null
    info.compileSdk = compileSdkRaw ? Number(compileSdkRaw) : null
    if (!(info.minSdk >= 26)) errors.push(`Capacitor 9 要求 minSdkVersion >= 26，实际 ${info.minSdk ?? '缺失'}`)
    if (!(info.compileSdk >= 37)) errors.push(`Capacitor 9 要求 compileSdkVersion >= 37，实际 ${info.compileSdk ?? '缺失'}`)
  }

  const rootBuildGradle = path.join(androidDir, 'build.gradle')
  if (!fs.existsSync(rootBuildGradle)) {
    errors.push('缺少 android/build.gradle')
  } else {
    const text = fs.readFileSync(rootBuildGradle, 'utf8')
    const agp = (text.match(/com\.android\.tools\.build:gradle:([0-9]+(?:\.[0-9]+)*)/) || [])[1]
    info.agp = agp || null
    if (!agp || Number(agp.split('.')[0]) < 9) errors.push(`Capacitor 9 Android 模块要求 AGP 9.x，实际 ${agp || '缺失'}`)
  }

  const wrapperProps = path.join(androidDir, 'gradle/wrapper/gradle-wrapper.properties')
  if (!fs.existsSync(wrapperProps)) {
    errors.push('缺少 gradle-wrapper.properties')
  } else {
    const text = fs.readFileSync(wrapperProps, 'utf8')
    const gradle = (text.match(/gradle-([0-9]+(?:\.[0-9]+)*)-all\.zip/) || [])[1]
    info.gradle = gradle || null
    if (!gradle || Number(gradle.split('.')[0]) < 9) errors.push(`Capacitor 9 要求 Gradle Wrapper 9.x，实际 ${gradle || '缺失'}`)
  }

  const settingsGradle = path.join(androidDir, 'capacitor.settings.gradle')
  if (!fs.existsSync(settingsGradle)) {
    errors.push('缺少 capacitor.settings.gradle')
  } else {
    const text = fs.readFileSync(settingsGradle, 'utf8')
    const m = text.match(/project\(':capacitor-android'\)\.projectDir\s*=\s*new File\('([^']+)'\)/)
    if (!m) {
      errors.push('capacitor.settings.gradle 缺少 capacitor-android 模块声明')
    } else {
      const resolved = path.resolve(androidDir, m[1])
      // projectDir 指向 npm 包内的 capacitor/ Gradle 模块目录，版本取上级 npm 包 package.json
      const gradleBuild = path.join(resolved, 'build.gradle')
      const pkgPath = path.join(path.dirname(resolved), 'package.json')
      if (!fs.existsSync(gradleBuild)) {
        errors.push(`capacitor.settings.gradle 指向的 @capacitor/android 模块不存在：${m[1]}`)
      } else if (!fs.existsSync(pkgPath)) {
        errors.push(`找不到 @capacitor/android package.json：${path.relative(root, pkgPath)}`)
      } else {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        info.capacitorAndroidVersion = pkg.version
        if (!/^9\./.test(pkg.version)) errors.push(`Android 工程应使用 @capacitor/android 9.x，实际 ${pkg.version}`)
      }
    }
  }
  const capBuildGradle = path.join(androidDir, 'app/capacitor.build.gradle')
  if (!fs.existsSync(capBuildGradle)) {
    errors.push('缺少 app/capacitor.build.gradle')
  } else {
    const text = fs.readFileSync(capBuildGradle, 'utf8')
    if (!/JavaVersion\.VERSION_21/.test(text)) errors.push('Capacitor 9 需要 JavaVersion.VERSION_21 编译配置，cap sync 结果未体现')
    info.javaVersion = '21'
  }
  return { ok: errors.length === 0, errors, info }
}

export function verifyApk(apkPath) {
  const errors = []
  if (!fs.existsSync(apkPath)) return { ok: false, errors: [`APK 不存在：${apkPath}`], info: {} }
  const stat = fs.statSync(apkPath)
  let entries = []
  try {
    entries = listZipEntries(apkPath)
  } catch (e) {
    return { ok: false, errors: [`APK ZIP 解析失败：${e.message}`], info: {} }
  }
  const names = entries.map(e => e.name)
  const has = re => names.some(n => re.test(n))
  const required = [
    [/^AndroidManifest\.xml$/, 'AndroidManifest.xml'],
    [/^classes\d*\.dex$/, 'classes.dex'],
    [/^resources\.arsc$/, 'resources.arsc'],
    [/^assets\/public\/index\.html$/, 'assets/public/index.html'],
    [/^assets\/public\/assets\/index-[A-Za-z0-9_-]+\.js$/, 'assets/public/assets/index-*.js'],
    [/^assets\/public\/assets\/.+\.css$/, 'assets/public/assets/*.css'],
    [/^assets\/public\/manifest\.webmanifest$/, 'assets/public/manifest.webmanifest'],
    [/^assets\/public\/sw\.js$/, 'assets/public/sw.js'],
    [/^assets\/public\/icons\/.+\.png$/, 'assets/public/icons/*.png'],
    [/^assets\/capacitor\.config\.json$/, 'assets/capacitor.config.json']
  ]
  for (const [re, label] of required) {
    if (!has(re)) errors.push(`APK 缺少 ${label}`)
  }
  if (stat.size < 1024 * 1024) errors.push(`APK 体积异常（${stat.size} bytes < 1MB）`)
  if (entries.length < 100) errors.push(`APK 条目数量异常（${entries.length}）`)
  const publicFiles = names.filter(n => n.startsWith('assets/public/'))
  if (!publicFiles.some(n => /^assets\/public\/assets\/.+\.js$/.test(n) && !/index-/.test(n))) {
    errors.push('APK 缺少按页面拆分的 JS chunk（assets/public/assets/*.js）')
  }
  return {
    ok: errors.length === 0,
    errors,
    info: {
      apkBytes: stat.size,
      entryCount: entries.length,
      publicFileCount: publicFiles.length,
      hasDex: has(/^classes\d*\.dex$/),
      hasCapacitorConfig: has(/^assets\/capacitor\.config\.json$/)
    }
  }
}

// ---------- 第十七阶段：APK / AAB 元数据与签名校验（纯函数，便于单测） ----------

export function parseAaptBadging(text) {
  const out = { packageName: null, versionCode: null, versionName: null, minSdk: null, targetSdk: null, permissions: [] }
  const pkg = String(text).match(/^package:\s+name='([^']+)'\s+versionCode='(\d+)'\s+versionName='([^']*)'/m)
  if (pkg) {
    out.packageName = pkg[1]
    out.versionCode = Number(pkg[2])
    out.versionName = pkg[3]
  }
  const min = String(text).match(/^(?:minSdkVersion|sdkVersion):'(\d+)'/m)
  if (min) out.minSdk = Number(min[1])
  const target = String(text).match(/^targetSdkVersion:'(\d+)'/m)
  if (target) out.targetSdk = Number(target[1])
  for (const m of String(text).matchAll(/^uses-permission(?:-sdk-\d+)?:\s+name='([^']+)'/gm)) {
    if (!out.permissions.includes(m[1])) out.permissions.push(m[1])
  }
  return out
}

// 解析 bundletool dump manifest 的 textproto / XML 输出（兼容 snake_case 与 camelCase 字段名）
export function parseBundletoolManifest(text) {
  const raw = String(text)
  const out = { packageName: null, versionCode: null, versionName: null, minSdk: null, targetSdk: null, permissions: [] }
  const pkg = raw.match(/package\s*[:=]\s*"([^"]+)"/) || raw.match(/package="([^"]+)"/)
  if (pkg) out.packageName = pkg[1]
  const vc = raw.match(/version_?[Cc]ode\s*[:=]\s*"?(\d+)"?/)
  if (vc) out.versionCode = Number(vc[1])
  const vn = raw.match(/version_?[Nn]ame\s*[:=]\s*"([^"]*)"/)
  if (vn) out.versionName = vn[1]
  const min = raw.match(/min_?[Ss]dk_?[Vv]ersion\s*[:=]\s*"?(\d+)"?/)
  if (min) out.minSdk = Number(min[1])
  const target = raw.match(/target_?[Ss]dk_?[Vv]ersion\s*[:=]\s*"?(\d+)"?/)
  if (target) out.targetSdk = Number(target[1])
  for (const m of raw.matchAll(/uses[-_]?[Pp]ermission\s*(?:\{|\n?[^}]*?name\s*[:=]\s*)"([^"]+)"/g)) {
    if (!out.permissions.includes(m[1])) out.permissions.push(m[1])
  }
  return out
}

export function evaluateManifestPolicy(parsed) {
  const errors = []
  const exp = EXPECTED_MANIFEST
  if (parsed.packageName !== exp.packageName) errors.push(`包名不符：期望 ${exp.packageName}，实际 ${parsed.packageName ?? '缺失'}`)
  if (parsed.versionCode !== exp.versionCode) errors.push(`versionCode 不符：期望 ${exp.versionCode}，实际 ${parsed.versionCode ?? '缺失'}`)
  if (parsed.versionName !== exp.versionName) errors.push(`versionName 不符：期望 ${exp.versionName}，实际 ${parsed.versionName ?? '缺失'}`)
  if (parsed.minSdk !== exp.minSdk) errors.push(`minSdk 不符：期望 ${exp.minSdk}，实际 ${parsed.minSdk ?? '缺失'}`)
  if (parsed.targetSdk !== exp.targetSdk) errors.push(`targetSdk 不符：期望 ${exp.targetSdk}，实际 ${parsed.targetSdk ?? '缺失'}`)
  const permissions = parsed.permissions || []
  for (const req of exp.requiredPermissions) {
    if (!permissions.includes(req)) errors.push(`缺少必需权限：${req}`)
  }
  const allowedExtra = `${exp.packageName}${exp.dynamicPermissionSuffix}`
  for (const perm of permissions) {
    if (exp.requiredPermissions.includes(perm)) continue
    if (perm === allowedExtra) continue
    if (exp.forbiddenPermissionPattern.test(perm)) {
      errors.push(`出现不必要/危险权限：${perm}`)
    } else {
      errors.push(`出现未在权限白名单内的权限：${perm}`)
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    info: { packageName: parsed.packageName, versionCode: parsed.versionCode, versionName: parsed.versionName, minSdk: parsed.minSdk, targetSdk: parsed.targetSdk, permissions: [...permissions].sort() }
  }
}

// aapt2 dump xmltree AndroidManifest.xml 输出校验：生产构建不得开启明文流量，且关闭 allowBackup
export function evaluateManifestHardening(xmlTreeText) {
  const errors = []
  const raw = String(xmlTreeText)
  if (/networkSecurityConfig/.test(raw)) errors.push('生产 manifest 不得包含 networkSecurityConfig（仅验收测试源覆盖时临时生成）')
  if (/usesCleartextTraffic[\s\S]{0,120}0xffffffff/.test(raw) || /usesCleartextTraffic[\s\S]{0,60}=true/i.test(raw)) {
    errors.push('生产 manifest 不得开启 usesCleartextTraffic=true')
  }
  const allowBackupTrue = /allowBackup[\s\S]{0,80}0xffffffff/.test(raw) || /allowBackup[\s\S]{0,60}=true/i.test(raw)
  const allowBackupFalse = /allowBackup[\s\S]{0,80}0x0\b/.test(raw) || /allowBackup[\s\S]{0,60}=false/i.test(raw)
  if (allowBackupTrue) errors.push('manifest 必须关闭 allowBackup（避免 WebView 会话与缓存被系统备份导出）')
  else if (!allowBackupFalse) errors.push('未能从 manifest 确认 allowBackup=false')
  return { ok: errors.length === 0, errors }
}

export function parseApksignerOutput(text) {
  const raw = String(text)
  const verified = /^Verifies$/m.test(raw)
  const signers = []
  const byKey = new Map()
  const addSigner = (key, dn) => {
    const s = { index: signers.length + 1, dn: dn.trim(), sha256: null }
    signers.push(s)
    byKey.set(key, s)
  }
  // apksigner 输出两种签名者格式：
  //   v1(JAR) 存在时：Signer #1 certificate DN / Signer #1 certificate SHA-256 digest
  //   仅 v2/v3 时：V2 Signer: certificate DN / V2 Signer: certificate SHA-256 digest
  for (const line of raw.split(/\r?\n/)) {
    let m = line.match(/^\s*Signer #(\d+) certificate DN:\s*(.+)$/)
    if (m) {
      addSigner(`#${m[1]}`, m[2])
      continue
    }
    m = line.match(/^\s*V(\d+(?:\.\d+)?) Signer: certificate DN:\s*(.+)$/)
    if (m) {
      addSigner(`V${m[1]}`, m[2])
      continue
    }
    m = line.match(/^\s*(?:Signer #(\d+) certificate|V(\d+(?:\.\d+)?) Signer: certificate)\s+SHA-256 digest:\s*([0-9a-fA-F:]+)/)
    if (m) {
      const key = m[1] ? `#${m[1]}` : `V${m[2]}`
      const s = byKey.get(key) || signers[signers.length - 1]
      if (s) s.sha256 = m[3].toLowerCase()
    }
  }
  return { verified, signers }
}

export function evaluateSignerPolicy(parsed, kind) {
  const errors = []
  if (!parsed.verified) errors.push('签名校验未通过（apksigner/jarsigner 未返回 Verifies）')
  if (!parsed.signers || parsed.signers.length === 0) errors.push('未解析到签名证书')
  for (const signer of parsed.signers || []) {
    const dn = String(signer.dn || '')
    if (kind === 'ci') {
      if (!/CN=FamilyVault CI Temporary Test/.test(dn)) errors.push(`Release 产物必须由 CI 临时测试证书签名，实际证书：${dn}`)
      if (/CN=Android Debug/.test(dn)) errors.push('Release 产物不得使用 Android Debug 证书签名')
    } else if (kind === 'debug') {
      if (!/CN=Android Debug/.test(dn)) errors.push(`Debug 产物应使用 Android Debug 证书，实际证书：${dn}`)
    } else {
      errors.push(`未知签名校验类型：${kind}`)
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    info: { signerCount: (parsed.signers || []).length, signers: (parsed.signers || []).map(s => ({ dn: s.dn, sha256: s.sha256 })) }
  }
}

export function verifyProductionCapConfig(text) {
  const errors = []
  let cfg = null
  try {
    cfg = JSON.parse(text)
  } catch (e) {
    return { ok: false, errors: [`capacitor.config.json 无效：${e.message}`], info: {} }
  }
  if (cfg.appId !== PRODUCTION_CAP_CONFIG.appId) errors.push(`capacitor.config.json appId 不符：${cfg.appId}`)
  const server = cfg.server || {}
  if (server.url !== PRODUCTION_CAP_CONFIG.serverUrl) errors.push(`产物加载的服务器地址不是生产地址：${server.url}`)
  if (server.cleartext === true) errors.push('产物开启 cleartext=true，生产构建不得允许明文流量')
  if (server.androidScheme !== PRODUCTION_CAP_CONFIG.androidScheme) errors.push(`androidScheme 应为 https，实际 ${server.androidScheme}`)
  if (cfg.android && cfg.android.allowMixedContent === true) errors.push('生产构建不得开启 allowMixedContent')
  return { ok: errors.length === 0, errors, info: { serverUrl: server.url || null, cleartext: server.cleartext === true, androidScheme: server.androidScheme || null } }
}

// ---------- 第十七阶段：Release APK / AAB 验收（需要 Android SDK build-tools 与 JDK 21） ----------

function runCapture(cmd, args, cwd, extraEnv = {}) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...extraEnv }, maxBuffer: 64 * 1024 * 1024 })
  if (res.error) throw res.error
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' }
}

export function findBuildToolsDir() {
  const candidates = []
  const sdkRoots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, '/usr/local/lib/android/sdk', '/opt/android-sdk'].filter(Boolean)
  for (const sdk of sdkRoots) {
    const dir = path.join(sdk, 'build-tools')
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir)) {
      if (!/^37\./.test(name)) continue
      const full = path.join(dir, name)
      if (fs.existsSync(full)) candidates.push(full)
    }
  }
  if (!candidates.length) return null
  const versionOf = p => path.basename(p).split('.').map(n => Number(n) || 0)
  candidates.sort((a, b) => {
    const va = versionOf(a)
    const vb = versionOf(b)
    for (let i = 0; i < Math.max(va.length, vb.length); i += 1) {
      if ((va[i] || 0) !== (vb[i] || 0)) return (vb[i] || 0) - (va[i] || 0)
    }
    return 0
  })
  return candidates[0]
}

function toolIn(dir, name) {
  for (const candidate of [name, `${name}.exe`, `${name}.bat`]) {
    const full = path.join(dir, candidate)
    if (fs.existsSync(full)) return full
  }
  return null
}

function javaTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name
  if (process.env.JAVA_HOME) {
    const candidate = path.join(process.env.JAVA_HOME, 'bin', exe)
    if (fs.existsSync(candidate)) return candidate
  }
  return exe
}

function downloadToFile(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    if (redirects < 0) return reject(new Error('下载重定向次数过多'))
    https.get(url, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        const next = new URL(res.headers.location, url).toString()
        return downloadToFile(next, dest, redirects - 1).then(resolve, reject)
      }
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`下载失败 HTTP ${res.statusCode}：${url}`))
      }
      const out = fs.createWriteStream(dest)
      res.pipe(out)
      out.on('finish', () => out.close(() => resolve(dest)))
      out.on('error', reject)
    }).on('error', reject)
  })
}

export async function ensureBundletool(tmpDir) {
  const dest = process.env.BUNDLETOOL_JAR || path.join(tmpDir, `bundletool-all-${BUNDLETOOL.version}.jar`)
  const verify = p => {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    if (hash !== BUNDLETOOL.sha256) throw new Error(`bundletool SHA-256 校验失败：${hash}`)
  }
  if (fs.existsSync(dest)) {
    verify(dest)
    return dest
  }
  console.log(`  [release] 下载 bundletool ${BUNDLETOOL.version}（校验 SHA-256）...`)
  await downloadToFile(BUNDLETOOL.url, dest)
  verify(dest)
  return dest
}

export function parseKeytoolOwner(text) {
  const owners = [...String(text).matchAll(/Owner:\s*(.+)/g)].map(m => m[1].trim())
  return owners
}

// 解析 keytool -printcert 输出中的证书主题与 SHA-256 指纹（用于 AAB 签名证据）
export function parseKeytoolCertificates(text) {
  const certs = []
  let current = null
  for (const line of String(text).split(/\r?\n/)) {
    const owner = line.match(/^Owner:\s*(.+)/)
    if (owner) {
      current = { dn: owner[1].trim(), sha256: null }
      certs.push(current)
      continue
    }
    const digest = line.match(/^\s*SHA256:\s*([0-9a-fA-F:]+)/)
    if (digest && current && !current.sha256) current.sha256 = digest[1].replace(/:/g, '').toLowerCase()
  }
  return certs
}

export function prepareCiSigning(root) {
  const androidDir = path.join(root, 'client/android')
  const propsPath = path.join(androidDir, 'keystore.properties')
  if (fs.existsSync(propsPath)) throw new Error('已存在 client/android/keystore.properties（可能是生产签名配置），验收脚本拒绝覆盖')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-ci-signing-'))
  const keystorePath = path.join(tmpDir, 'ci-release.keystore')
  const password = crypto.randomBytes(18).toString('base64url')
  const alias = 'fv-ci-release'
  const res = runCapture(javaTool('keytool'), [
    '-genkeypair', '-v',
    '-keystore', keystorePath,
    '-storetype', 'PKCS12',
    '-alias', alias,
    '-keyalg', 'RSA',
    '-keysize', '2048',
    '-validity', '2',
    '-storepass', password,
    '-keypass', password,
    '-dname', 'CN=FamilyVault CI Temporary Test, OU=CI Only, O=FamilyVault CI, L=CI, ST=CI, C=CN'
  ], tmpDir)
  if (res.status !== 0 || !fs.existsSync(keystorePath)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    throw new Error(`生成 CI 临时测试签名失败：${(res.stderr || res.stdout || '').slice(-500)}`)
  }
  const storeFile = keystorePath.replace(/\\/g, '/')
  const props = `storeFile=${storeFile}\nstorePassword=${password}\nkeyAlias=${alias}\nkeyPassword=${password}\n`
  fs.writeFileSync(propsPath, props, 'utf8')
  return {
    tmpDir,
    keystorePath,
    propsPath,
    cleanup() {
      try { fs.rmSync(propsPath, { force: true }) } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

// 校验单个 APK 的元数据 / 权限 / 签名 / 生产配置
export function verifyInstalledApk({ apkPath, buildToolsDir, kind }) {
  const errors = []
  const info = {}
  const apk = verifyApk(apkPath)
  errors.push(...apk.errors)
  Object.assign(info, apk.info)
  if (!fs.existsSync(apkPath)) return { ok: false, errors, info }

  // 生产版 capacitor.config.json 必须加载生产地址且 cleartext=false
  try {
    const cfgText = readZipEntry(apkPath, 'assets/capacitor.config.json').toString('utf8')
    const cfg = verifyProductionCapConfig(cfgText)
    errors.push(...cfg.errors.map(e => `APK ${e}`))
    info.capConfig = cfg.info
  } catch (e) {
    errors.push(`读取 APK 内 capacitor.config.json 失败：${e.message}`)
  }

  const aapt2 = toolIn(buildToolsDir, 'aapt2')
  const apksigner = toolIn(buildToolsDir, 'apksigner')
  if (!aapt2) errors.push('找不到 aapt2（Android build-tools 37.x）')
  if (!apksigner) errors.push('找不到 apksigner（Android build-tools 37.x）')
  if (aapt2) {
    const badging = runCapture(aapt2, ['dump', 'badging', apkPath], path.dirname(apkPath))
    const parsed = parseAaptBadging(`${badging.stdout}\n${badging.stderr}`)
    const policy = evaluateManifestPolicy(parsed)
    errors.push(...policy.errors.map(e => `APK ${e}`))
    if (parsed.minSdk === null) {
      errors.push(`APK aapt2 badging 诊断：exit=${badging.status} output=${`${badging.stdout}\n${badging.stderr}`.replace(/\s+/g, ' ').slice(0, 500)}`)
    }
    info.manifest = policy.info

    const tree = runCapture(aapt2, ['dump', 'xmltree', apkPath, '--file', 'AndroidManifest.xml'], path.dirname(apkPath))
    if (tree.status !== 0) {
      errors.push(`aapt2 dump xmltree 失败：${(tree.stderr || '').slice(0, 300)}`)
    } else {
      const hardening = evaluateManifestHardening(`${tree.stdout}\n${tree.stderr}`)
      errors.push(...hardening.errors.map(e => `APK ${e}`))
    }
  }
  if (apksigner) {
    const sign = runCapture(apksigner, ['verify', '--verbose', '--print-certs', apkPath], path.dirname(apkPath))
    const text = `${sign.stdout}\n${sign.stderr}`
    const parsed = parseApksignerOutput(text)
    // apksigner 退出码非 0 同样视为签名校验失败
    if (sign.status !== 0) parsed.verified = false
    const policy = evaluateSignerPolicy(parsed, kind)
    errors.push(...policy.errors.map(e => `APK ${e}`))
    if (!policy.ok) {
      // 输出原始诊断片段（截断），便于定位 apksigner 工具/输出格式问题
      errors.push(`APK apksigner 诊断：exit=${sign.status} output=${text.replace(/\s+/g, ' ').slice(0, 600)}`)
    }
    info.signature = policy.info
  }
  // 第四十一阶段补修：正式构建（Debug 验收 / Release CI 签名）不得包含验收专用 Cookie 测试桥接接口
  try {
    const bridgeScan = scanApkForBridgeMarkers(apkPath)
    info.bridgeScan = bridgeScan
    if (!bridgeScan.clean) {
      errors.push(`APK 不得包含验收专用 Cookie 桥接接口（kind=${kind}）：${bridgeScan.error || `dex 出现标记 ${bridgeScan.found.join(', ')}`}`)
    }
  } catch (e) {
    errors.push(`APK dex 桥接标记扫描失败：${e.message}`)
  }
  return { ok: errors.length === 0, errors, info }
}

// 校验 AAB 的条目 / 生产配置 / 签名 / bundletool manifest
export async function verifyBundleArtifact({ aabPath, buildToolsDir, tmpDir }) {
  const errors = []
  const info = {}
  if (!fs.existsSync(aabPath)) return { ok: false, errors: [`AAB 不存在：${aabPath}`], info }
  const stat = fs.statSync(aabPath)
  let entries = []
  try {
    entries = listZipEntries(aabPath)
  } catch (e) {
    return { ok: false, errors: [`AAB ZIP 解析失败：${e.message}`], info }
  }
  const names = entries.map(e => e.name)
  const has = re => names.some(n => re.test(n))
  const required = [
    [/^base\/manifest\/AndroidManifest\.xml$/, 'base/manifest/AndroidManifest.xml'],
    [/^base\/dex\/classes\d*\.dex$/, 'base/dex/classes.dex'],
    [/^base\/resources\.pb$/, 'base/resources.pb'],
    [/^base\/assets\/public\/index\.html$/, 'base/assets/public/index.html'],
    [/^base\/assets\/public\/assets\/index-[A-Za-z0-9_-]+\.js$/, 'base/assets/public/assets/index-*.js'],
    [/^base\/assets\/public\/sw\.js$/, 'base/assets/public/sw.js'],
    [/^base\/assets\/public\/manifest\.webmanifest$/, 'base/assets/public/manifest.webmanifest'],
    [/^base\/assets\/capacitor\.config\.json$/, 'base/assets/capacitor.config.json']
  ]
  for (const [re, label] of required) {
    if (!has(re)) errors.push(`AAB 缺少 ${label}`)
  }
  if (stat.size < 1024 * 1024) errors.push(`AAB 体积异常（${stat.size} bytes < 1MB）`)
  if (entries.length < 100) errors.push(`AAB 条目数量异常（${entries.length}）`)
  info.aabBytes = stat.size
  info.entryCount = entries.length

  try {
    const cfgText = readZipEntry(aabPath, 'base/assets/capacitor.config.json').toString('utf8')
    const cfg = verifyProductionCapConfig(cfgText)
    errors.push(...cfg.errors.map(e => `AAB ${e}`))
    info.capConfig = cfg.info
  } catch (e) {
    errors.push(`读取 AAB 内 capacitor.config.json 失败：${e.message}`)
  }

  // AAB 使用 JAR 签名（v1）：jarsigner 校验完整性 + keytool 读取证书主题
  if (!has(/^META-INF\/.+\.(RSA|EC|DSA)$/)) errors.push('AAB 缺少 META-INF 签名块')
  // 注意：CI 临时签名有效期仅 2 天，jarsigner 会输出“证书即将过期”警告；
  // -strict 会把警告当失败，因此这里校验完整性（exit=0 且输出包含 jar verified），
  // 证书本身的有效性与主题由下方 keytool 证书校验负责。
  const jarsigner = runCapture(javaTool('jarsigner'), ['-verify', aabPath], tmpDir)
  const jsText = `${jarsigner.stdout}\n${jarsigner.stderr}`
  const jarVerified = jarsigner.status === 0 && /jar verified/i.test(jsText)
  const keytool = runCapture(javaTool('keytool'), ['-printcert', '-jarfile', aabPath], tmpDir)
  const keytoolText = `${keytool.stdout}\n${keytool.stderr}`
  let certs = parseKeytoolCertificates(keytoolText)
  if (!certs.length) certs = parseKeytoolOwner(keytoolText).map(dn => ({ dn, sha256: null }))
  const signerPolicy = evaluateSignerPolicy({ verified: jarVerified, signers: certs.map((c, i) => ({ index: i + 1, dn: c.dn, sha256: c.sha256 })) }, 'ci')
  errors.push(...signerPolicy.errors.map(e => `AAB ${e}`))
  if (!jarVerified) {
    errors.push(`AAB jarsigner 诊断：exit=${jarsigner.status} output=${jsText.replace(/\s+/g, ' ').slice(0, 600)}`)
  }
  info.signature = signerPolicy.info

  // bundletool 解析 AAB manifest（下载固定版本并校验 SHA-256）
  try {
    const jar = await ensureBundletool(tmpDir)
    const dump = runCapture(javaTool('java'), ['-jar', jar, 'dump', 'manifest', `--bundle=${aabPath}`], tmpDir)
    if (dump.status !== 0) {
      errors.push(`bundletool dump manifest 失败：${(dump.stderr || dump.stdout || '').slice(0, 400)}`)
    } else {
      const parsed = parseBundletoolManifest(dump.stdout)
      const policy = evaluateManifestPolicy(parsed)
      errors.push(...policy.errors.map(e => `AAB ${e}`))
      info.manifest = policy.info
    }
  } catch (e) {
    errors.push(`AAB manifest 校验失败：${e.message}`)
  }
  // 第四十一阶段补修：Release AAB 的 base/dex/*.dex 不得包含验收专用 Cookie 测试桥接接口
  try {
    const bridgeScan = scanAabForBridgeMarkers(aabPath)
    info.bridgeScan = bridgeScan
    if (!bridgeScan.clean) {
      errors.push(`AAB 不得包含验收专用 Cookie 桥接接口：${bridgeScan.error || `dex 出现标记 ${bridgeScan.found.join(', ')}`}`)
    }
  } catch (e) {
    errors.push(`AAB dex 桥接标记扫描失败：${e.message}`)
  }
  return { ok: errors.length === 0, errors, info }
}

function run(cmd, args, cwd, extraEnv = {}) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...extraEnv } })
  if (res.error) throw res.error
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失败（exit=${res.status}）`)
}

function resolveCapacitorBin(root) {
  for (const rel of ['node_modules/@capacitor/cli/bin/capacitor', 'client/node_modules/@capacitor/cli/bin/capacitor']) {
    const p = path.join(root, rel)
    if (fs.existsSync(p)) return p
  }
  throw new Error('未找到 @capacitor/cli/bin/capacitor')
}

// 并发 CI Job 冷启动 Gradle 时可能被 Maven/Google 仓库 429 限流：对依赖下载瞬态错误进行进程级重试
export const GRADLE_TRANSIENT_RE = /429|Too Many Requests|Could not (?:resolve|GET|HEAD|download)|Connection (?:reset|refused)|Read timed out|Remote host terminated|Temporary failure in name resolution|Connection timed out/i

function syncSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function bridgeSafeEnv(extraEnv = {}) {
  const env = { ...process.env }
  // 验收桥环境变量一律不继承到 Gradle 子进程；显式 -P 属性由 extraArgs 传入，环境变量反向用例由 extraEnv 显式注入
  delete env.FV_ACCEPTANCE_COOKIE_BRIDGE
  delete env.ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge
  return { ...env, ...extraEnv }
}

function gradleRunCapture(androidDir, tasks, { extraArgs = [], extraEnv = {}, stacktrace = false } = {}) {
  const args = [
    ...tasks,
    ...extraArgs,
    '--no-daemon',
    ...(stacktrace ? ['--stacktrace'] : ['--console=plain']),
    '-Dorg.gradle.internal.repository.max.retries=5',
    '-Dorg.gradle.internal.repository.initial.backoff=3000'
  ]
  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'bash'
  const cmdArgs = process.platform === 'win32' ? ['/c', 'gradlew.bat', ...args] : ['gradlew', ...args]
  const res = spawnSync(cmd, cmdArgs, { cwd: androidDir, encoding: 'utf8', env: bridgeSafeEnv(extraEnv), maxBuffer: 64 * 1024 * 1024 })
  if (res.error) throw res.error
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', args }
}

function gradleRun(androidDir, tasks, options = {}) {
  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = gradleRunCapture(androidDir, tasks, { ...options, stacktrace: true })
    if (res.stdout) process.stdout.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
    if (res.status === 0) return
    const out = `${res.stdout}\n${res.stderr}`
    const transient = GRADLE_TRANSIENT_RE.test(out)
    if (!transient || attempt === maxAttempts) {
      const shownArgs = [...(options.extraArgs || [])].join(' ')
      throw new Error(`Gradle ${tasks.join(' ')}${shownArgs ? ` ${shownArgs}` : ''} 失败（exit=${res.status}${transient ? '，依赖下载瞬态错误重试 3 次仍失败' : ''}）`)
    }
    const hit = (out.match(GRADLE_TRANSIENT_RE) || [''])[0]
    console.log(`[android-build-acceptance] Gradle 依赖下载瞬态错误（第 ${attempt}/${maxAttempts} 次：${hit}），${20 * attempt}s 后重试`)
    syncSleep(20000 * attempt)
  }
}

function limitText(text, max = 2000) {
  const s = String(text || '')
  return s.length > max ? `${s.slice(0, max)}\n...[truncated ${s.length - max} chars]` : s
}

function extractGuardLines(text) {
  return String(text || '').split(/\r?\n/)
    .filter(line => line.includes(BRIDGE_GUARD_MARKER))
    .slice(0, 6)
    .map(line => line.trim().slice(0, 500))
}

function summarizeBridgeScan(scan) {
  if (!scan) return null
  return {
    clean: scan.clean,
    found: scan.found,
    markers: scan.markers,
    dexEntries: scan.dexEntries,
    error: scan.error || null
  }
}

// 第四十一阶段收尾：真实反向验证 —— Release 构建边界不可绕过、失败不残留 Release APK/AAB，且验收桥仅存在于
// 显式 -PfvAcceptanceCookieBridge=true 的 Debug 验收构建。dex 扫描仍作为构建后第二道防线保留。
async function runBridgeBoundaryVerification({ root, androidDir, apk, releaseApk, releaseAab }) {
  const evidenceRel = 'client/android/app/build/bridge-boundary-evidence.json'
  const evidencePath = path.join(root, evidenceRel)
  const evidence = {
    generatedAt: new Date().toISOString(),
    ok: false,
    guardMarker: BRIDGE_GUARD_MARKER,
    gradleGuardFile: 'client/android/app/build.gradle',
    normalBuilds: {
      debugStandard: { ok: apk.ok, apkPath: APK_REL, bridgeScan: summarizeBridgeScan(apk.info.bridgeScan) },
      releaseApk: { ok: releaseApk.ok, path: RELEASE_APK_REL, bridgeScan: summarizeBridgeScan(releaseApk.info.bridgeScan) },
      releaseAab: { ok: releaseAab.ok, path: RELEASE_AAB_REL, bridgeScan: summarizeBridgeScan(releaseAab.info.bridgeScan) }
    },
    postAcceptanceStandardDebug: null,
    positiveAcceptanceDebug: null,
    negativeBuilds: [],
    failures: []
  }
  const fail = message => {
    evidence.failures.push(message)
    console.log(`  [FAIL] ${message}`)
  }
  const writeEvidence = () => {
    evidence.ok = evidence.failures.length === 0
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
    fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2))
    return evidence
  }

  // 1) Cookie 验收 Debug 构建必须可正常启用测试桥，且 APK dex 出现全部桥接标记（clean 后从零构建，避免增量缓存）
  console.log('  [bridge-boundary] 正向：clean assembleDebug -PfvAcceptanceCookieBridge=true（验收 Debug 构建必须成功并包含桥接标记）')
  try {
    gradleRun(androidDir, ['clean', 'assembleDebug'], { extraArgs: ['-PfvAcceptanceCookieBridge=true'] })
    const apkFilePath = path.join(root, APK_REL)
    const bridgeScan = scanApkForBridgeMarkers(apkFilePath)
    const missing = ACCEPTANCE_BRIDGE_MARKERS.filter(m => !bridgeScan.found.includes(m))
    const positiveOk = fs.existsSync(apkFilePath) && bridgeScan.clean === false && missing.length === 0
    evidence.positiveAcceptanceDebug = {
      task: 'clean assembleDebug',
      gradleArgs: ['-PfvAcceptanceCookieBridge=true'],
      exitCode: 0,
      ok: positiveOk,
      apkPath: APK_REL,
      apkBytes: fs.existsSync(apkFilePath) ? fs.statSync(apkFilePath).size : 0,
      apkSha256: fs.existsSync(apkFilePath) ? crypto.createHash('sha256').update(fs.readFileSync(apkFilePath)).digest('hex') : null,
      missingMarkers: missing,
      bridgeScan: summarizeBridgeScan(bridgeScan)
    }
    if (!positiveOk) fail(`验收 Debug 构建未包含全部桥接标记（missing=${missing.join(', ')}，dex=${JSON.stringify(bridgeScan.dexEntries || [])}）`)
  } catch (e) {
    evidence.positiveAcceptanceDebug = { task: 'clean assembleDebug', gradleArgs: ['-PfvAcceptanceCookieBridge=true'], ok: false, error: e.message }
    fail(`验收 Debug 构建（-PfvAcceptanceCookieBridge=true）失败：${e.message}`)
  }

  // 2) clean 后重建普通 Debug：不得残留验收桥（证明源集切换与干净构建均不泄漏桥）
  console.log('  [bridge-boundary] 反向：clean assembleDebug（无参数，普通 Debug 从零重建后必须不含桥接标记）')
  try {
    gradleRun(androidDir, ['clean', 'assembleDebug'])
    const apkFilePath = path.join(root, APK_REL)
    const scan = scanApkForBridgeMarkers(apkFilePath)
    const ok = scan.clean === true
    evidence.postAcceptanceStandardDebug = {
      task: 'clean assembleDebug',
      gradleArgs: [],
      exitCode: 0,
      ok,
      apkPath: APK_REL,
      apkSha256: fs.existsSync(apkFilePath) ? crypto.createHash('sha256').update(fs.readFileSync(apkFilePath)).digest('hex') : null,
      bridgeScan: summarizeBridgeScan(scan)
    }
    if (!ok) fail(`普通 Debug 重建后仍残留桥接标记（found=${scan.found.join(', ')}）`)
  } catch (e) {
    evidence.postAcceptanceStandardDebug = { task: 'clean assembleDebug', gradleArgs: [], ok: false, error: e.message }
    fail(`普通 Debug 重建失败：${e.message}`)
  }

  // 3) 任何携带验收桥启用意图的 Release 构建必须在任务执行前失败，且不留下 Release APK/AAB
  const negativeCases = [
    { id: 'assembleRelease-with-flag', tasks: ['assembleRelease'], extraArgs: ['-PfvAcceptanceCookieBridge=true'] },
    { id: 'bundleRelease-with-flag', tasks: ['bundleRelease'], extraArgs: ['-PfvAcceptanceCookieBridge=true'] },
    { id: 'assembleRelease-with-flag-uppercase', tasks: ['assembleRelease'], extraArgs: ['-PfvAcceptanceCookieBridge=TRUE'] },
    { id: 'assembleRelease-with-env', tasks: ['assembleRelease'], extraEnv: { FV_ACCEPTANCE_COOKIE_BRIDGE: 'true' } },
    { id: 'bundleRelease-with-env', tasks: ['bundleRelease'], extraEnv: { FV_ACCEPTANCE_COOKIE_BRIDGE: 'true' } },
    { id: 'assembleRelease-with-gradle-env-projection', tasks: ['assembleRelease'], extraEnv: { ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge: 'true' } },
    { id: 'assembleRelease-with-system-property', tasks: ['assembleRelease'], extraArgs: ['-DfvAcceptanceCookieBridge=true'] },
    { id: 'assemble-aggregate-with-flag', tasks: ['assemble'], extraArgs: ['-PfvAcceptanceCookieBridge=true'] },
    { id: 'assembleDebug-with-env-rejected', tasks: ['assembleDebug'], extraEnv: { FV_ACCEPTANCE_COOKIE_BRIDGE: 'true' } }
  ]
  for (const c of negativeCases) {
    purgeReleaseOutputs(root)
    const before = collectReleaseArtifacts(root)
    console.log(`  [bridge-boundary] 反向阻断：${c.id}（tasks=${c.tasks.join(' ')} args=${(c.extraArgs || []).join(' ') || '-'} env=${Object.keys(c.extraEnv || {}).join(',') || '-'}）`)
    let res
    try {
      res = gradleRunCapture(androidDir, c.tasks, { extraArgs: c.extraArgs || [], extraEnv: c.extraEnv || {} })
    } catch (e) {
      evidence.negativeBuilds.push({
        id: c.id, tasks: c.tasks, extraArgs: c.extraArgs || [], extraEnv: c.extraEnv || {},
        exitCode: null, error: e.message, artifactsBefore: before, artifactsAfter: collectReleaseArtifacts(root), ok: false
      })
      fail(`${c.id}：无法执行 Gradle（${e.message}）`)
      continue
    }
    const output = `${res.stdout}\n${res.stderr}`
    if (res.stdout) process.stdout.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
    const after = collectReleaseArtifacts(root)
    const guardMarkerFound = output.includes(BRIDGE_GUARD_MARKER)
    const noArtifactsLeft = after.length === 0
    const ok = res.status !== 0 && guardMarkerFound && noArtifactsLeft
    evidence.negativeBuilds.push({
      id: c.id,
      tasks: c.tasks,
      extraArgs: c.extraArgs || [],
      extraEnv: c.extraEnv || {},
      exitCode: res.status,
      guardMarkerFound,
      guardLines: extractGuardLines(output),
      noArtifactsLeft,
      artifactsBefore: before,
      artifactsAfter: after,
      failureExcerpt: limitText(output, 1800),
      ok
    })
    if (!ok) {
      fail(`${c.id}：必须被守卫阻断且不残留 Release APK/AAB（exit=${res.status} guardMarker=${guardMarkerFound} artifactsAfter=${JSON.stringify(after)}）`)
    }
  }

  writeEvidence()
  return { evidence, evidenceRel, evidencePath }
}

async function main() {
  const args = process.argv.slice(2)
  let root = DEFAULT_ROOT
  let syncOnly = false
  let release = false
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--root') root = path.resolve(args[++i])
    else if (args[i] === '--sync-only') syncOnly = true
    else if (args[i] === '--release') release = true
  }
  const clientDir = path.join(root, 'client')
  const androidDir = path.join(clientDir, 'android')
  const distIndex = path.join(clientDir, 'dist/index.html')
  if (!fs.existsSync(distIndex)) {
    console.error('[android-build-acceptance] 需要先执行 npm run build 生成 client/dist')
    process.exit(1)
  }
  if (process.env.CAPACITOR_SERVER_URL) {
    console.error('[android-build-acceptance] 检测到 CAPACITOR_SERVER_URL：该变量仅用于 Android 模拟器验收构建，正式构建验收不得设置')
    process.exit(1)
  }
  if (/^(1|true|yes|on)$/i.test(String(process.env.FV_ACCEPTANCE_COOKIE_BRIDGE || '').trim())) {
    console.error('[android-build-acceptance] 检测到 FV_ACCEPTANCE_COOKIE_BRIDGE：验收专用 Cookie 测试桥仅允许 --cookie-acceptance 的 Debug 构建通过显式 -PfvAcceptanceCookieBridge=true 使用，正式构建验收不得通过环境变量设置')
    process.exit(1)
  }
  if (/^(1|true|yes|on)$/i.test(String(process.env.ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge || '').trim())) {
    console.error('[android-build-acceptance] 检测到 ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge：正式构建验收不得通过 Gradle 环境变量投影启用验收 Cookie 测试桥')
    process.exit(1)
  }

  console.log('[android-build-acceptance] Capacitor 9 Android 构建链路验收')
  console.log(`  node=${process.version} java=${process.env.JAVA_HOME || '(PATH)'}`)
  const capBin = resolveCapacitorBin(root)
  run(process.execPath, [capBin, 'sync', 'android'], clientDir)
  const layout = verifyAndroidLayout(root)
  for (const e of layout.errors) console.log(`  [FAIL] ${e}`)
  console.log(`  cap sync 布局校验：${layout.ok ? 'PASS' : 'FAIL'} appId=${layout.info.appId} @capacitor/android=${layout.info.capacitorAndroidVersion} java=${layout.info.javaVersion} minSdk=${layout.info.minSdk} compileSdk=${layout.info.compileSdk} agp=${layout.info.agp} gradle=${layout.info.gradle}`)
  if (!layout.ok) process.exit(1)

  if (syncOnly) {
    console.log(`ANDROID_ACCEPTANCE_RESULT=${JSON.stringify({ ok: true, mode: 'sync-only', ...layout.info })}`)
    return
  }

  const buildToolsDir = findBuildToolsDir()
  if (!buildToolsDir) throw new Error('找不到 Android build-tools 37.x（请设置 ANDROID_HOME 或确保 CI SDK 就绪）')
  console.log(`  build-tools=${buildToolsDir}`)

  // ---------- Debug APK ----------
  gradleRun(androidDir, ['assembleDebug'])
  const apkPath = path.join(root, APK_REL)
  const apk = verifyInstalledApk({ apkPath, buildToolsDir, kind: 'debug' })
  for (const e of apk.errors) console.log(`  [FAIL] ${e}`)
  console.log(`  Debug APK 校验：${apk.ok ? 'PASS' : 'FAIL'} bytes=${apk.info.apkBytes} entries=${apk.info.entryCount} publicFiles=${apk.info.publicFileCount}`)
  console.log(`  Debug APK manifest：${JSON.stringify(apk.info.manifest)} signer=${JSON.stringify(apk.info.signature)}`)
  const debugResult = { ok: apk.ok, mode: 'full', apkPath: APK_REL, ...layout.info, ...apk.info }
  if (!apk.ok) {
    console.log(`ANDROID_ACCEPTANCE_RESULT=${JSON.stringify(debugResult)}`)
    process.exit(1)
  }

  if (!release) {
    console.log(`ANDROID_ACCEPTANCE_RESULT=${JSON.stringify(debugResult)}`)
    return
  }

  // ---------- Release APK / AAB（仅 CI 临时测试签名） ----------
  console.log('  [release] 生成仅本次 CI 使用的临时测试签名并构建 Release APK/AAB ...')
  const signing = prepareCiSigning(root)
  let releaseApk = { ok: false, errors: [], info: {} }
  let releaseAab = { ok: false, errors: [], info: {} }
  // 构建前清理旧 Release 产物，避免历史 APK/AAB 被误认为本次构建结果
  purgeReleaseOutputs(root)
  try {
    gradleRun(androidDir, ['assembleRelease', 'bundleRelease'])
  } finally {
    signing.cleanup()
    if (fs.existsSync(path.join(androidDir, 'keystore.properties'))) {
      console.log('  [FAIL] 临时 keystore.properties 清理失败')
    } else {
      console.log('  [release] 临时测试签名与 keystore.properties 已清理（未保留任何签名材料）')
    }
  }
  if (fs.existsSync(path.join(androidDir, 'keystore.properties'))) {
    throw new Error('临时 keystore.properties 未清理')
  }

  const releaseApkPath = path.join(root, RELEASE_APK_REL)
  releaseApk = verifyInstalledApk({ apkPath: releaseApkPath, buildToolsDir, kind: 'ci' })
  for (const e of releaseApk.errors) console.log(`  [FAIL] ${e}`)
  console.log(`  Release APK 校验：${releaseApk.ok ? 'PASS' : 'FAIL'} bytes=${releaseApk.info.apkBytes} entries=${releaseApk.info.entryCount}`)
  console.log(`  Release APK manifest：${JSON.stringify(releaseApk.info.manifest)} signer=${JSON.stringify(releaseApk.info.signature)}`)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-aab-verify-'))
  try {
    releaseAab = await verifyBundleArtifact({ aabPath: path.join(root, RELEASE_AAB_REL), buildToolsDir, tmpDir })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  for (const e of releaseAab.errors) console.log(`  [FAIL] ${e}`)
  console.log(`  Release AAB 校验：${releaseAab.ok ? 'PASS' : 'FAIL'} bytes=${releaseAab.info.aabBytes} entries=${releaseAab.info.entryCount}`)
  console.log(`  Release AAB manifest：${JSON.stringify(releaseAab.info.manifest)} signer=${JSON.stringify(releaseAab.info.signature)}`)

  const releaseApkOut = { ok: releaseApk.ok, path: RELEASE_APK_REL, bytes: releaseApk.info.apkBytes, manifest: releaseApk.info.manifest, signature: releaseApk.info.signature, capConfig: releaseApk.info.capConfig, bridgeScan: releaseApk.info.bridgeScan }
  const releaseAabOut = { ok: releaseAab.ok, path: RELEASE_AAB_REL, bytes: releaseAab.info.aabBytes, manifest: releaseAab.info.manifest, signature: releaseAab.info.signature, capConfig: releaseAab.info.capConfig, bridgeScan: releaseAab.info.bridgeScan }

  // ---------- 验收桥构建边界反向验证（真实 Gradle 构建） ----------
  console.log('  [bridge-boundary] 开始验收 Cookie 桥构建边界反向验证（验收 Debug 可用 / Release 不可启用 / 失败不残留产物）')
  const boundary = await runBridgeBoundaryVerification({ root, androidDir, apk, releaseApk, releaseAab })
  const boundarySummary = {
    ok: boundary.evidence.ok,
    evidencePath: boundary.evidenceRel,
    positiveAcceptanceDebugOk: Boolean(boundary.evidence.positiveAcceptanceDebug && boundary.evidence.positiveAcceptanceDebug.ok),
    postAcceptanceStandardDebugOk: Boolean(boundary.evidence.postAcceptanceStandardDebug && boundary.evidence.postAcceptanceStandardDebug.ok),
    positiveMarkersFound: boundary.evidence.positiveAcceptanceDebug?.bridgeScan?.found || [],
    negativeCount: boundary.evidence.negativeBuilds.length,
    negativeBlocked: boundary.evidence.negativeBuilds.filter(c => c.ok).length,
    failures: boundary.evidence.failures
  }
  console.log(`  bridge-boundary 校验：${boundary.evidence.ok ? 'PASS' : 'FAIL'} positive=${boundarySummary.positiveAcceptanceDebugOk} postStandardDebug=${boundarySummary.postAcceptanceStandardDebugOk} negativeBlocked=${boundarySummary.negativeBlocked}/${boundarySummary.negativeCount} evidence=${boundary.evidenceRel}`)
  const boundaryResult = {
    ok: boundary.evidence.ok,
    evidencePath: boundary.evidenceRel,
    guardMarker: BRIDGE_GUARD_MARKER,
    normalBuilds: {
      debugStandard: boundary.evidence.normalBuilds.debugStandard.bridgeScan,
      releaseApk: boundary.evidence.normalBuilds.releaseApk.bridgeScan,
      releaseAab: boundary.evidence.normalBuilds.releaseAab.bridgeScan
    },
    positiveAcceptanceDebug: boundary.evidence.positiveAcceptanceDebug
      ? { ok: boundary.evidence.positiveAcceptanceDebug.ok, apkSha256: boundary.evidence.positiveAcceptanceDebug.apkSha256, bridgeScan: boundary.evidence.positiveAcceptanceDebug.bridgeScan }
      : null,
    postAcceptanceStandardDebug: boundary.evidence.postAcceptanceStandardDebug
      ? { ok: boundary.evidence.postAcceptanceStandardDebug.ok, bridgeScan: boundary.evidence.postAcceptanceStandardDebug.bridgeScan }
      : null,
    negativeBuilds: boundary.evidence.negativeBuilds.map(c => ({
      id: c.id, exitCode: c.exitCode, guardMarkerFound: c.guardMarkerFound, noArtifactsLeft: c.noArtifactsLeft, artifactsAfter: c.artifactsAfter, ok: c.ok
    }))
  }
  console.log(`ANDROID_BRIDGE_BOUNDARY_RESULT=${JSON.stringify(boundaryResult)}`)

  const allOk = apk.ok && releaseApk.ok && releaseAab.ok && boundary.evidence.ok
  const result = {
    ok: allOk,
    mode: 'full+release',
    debug: debugResult,
    releaseApk: releaseApkOut,
    releaseAab: releaseAabOut,
    bridgeBoundary: boundarySummary
  }
  console.log(`ANDROID_RELEASE_RESULT=${JSON.stringify(result)}`)
  console.log(`ANDROID_ACCEPTANCE_RESULT=${JSON.stringify({ ok: allOk, mode: 'full+release', apkPath: APK_REL, releaseApkPath: RELEASE_APK_REL, releaseAabPath: RELEASE_AAB_REL, bridgeBoundaryOk: boundary.evidence.ok, bridgeBoundaryEvidence: boundary.evidenceRel, ...layout.info, ...apk.info })}`)
  if (!allOk) process.exit(1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch(err => {
    console.error(`[android-build-acceptance] 执行失败：${err.message}`)
    process.exit(1)
  })
}
