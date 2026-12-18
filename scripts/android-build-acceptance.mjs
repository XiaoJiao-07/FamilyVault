#!/usr/bin/env node
/**
 * Android 构建链路验收（第十六阶段：Capacitor 8.6.0 -> 9.2.0）
 *
 * 默认流程（CI 使用）：
 *   1. npx --no-install cap sync android（同步 Web 产物、生成 capacitor.config.json、更新 Gradle 工程）
 *   2. ./gradlew assembleDebug --no-daemon（需要 JDK 21 + Android SDK，CI setup-java@v6 + ubuntu-latest Android SDK）
 *   3. 解析 app-debug.apk 的 ZIP 中央目录，校验：
 *      - AndroidManifest.xml / classes.dex / resources.arsc
 *      - assets/public/index.html、assets/public/assets/*.js、assets/public/manifest.webmanifest、
 *        assets/public/sw.js、assets/public/icons/*.png
 *      - assets/capacitor.config.json（appId=com.familyvault.app）
 *      - APK 体积与条目数量合理
 *
 * 本地无 Android SDK 时可执行 `node scripts/android-build-acceptance.mjs --sync-only`：
 * 仅验证 Capacitor 9 配置生成、Gradle 工程接线（Java 21 / @capacitor/android 路径）与 Web 产物拷贝。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT = path.resolve(__dirname, '..')
const APK_REL = 'client/android/app/build/outputs/apk/debug/app-debug.apk'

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
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    entries.push({ name, method, compressedSize, uncompressedSize })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

function stripGradleComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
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

function main() {
  const args = process.argv.slice(2)
  let root = DEFAULT_ROOT
  let syncOnly = false
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--root') root = path.resolve(args[++i])
    else if (args[i] === '--sync-only') syncOnly = true
  }
  const clientDir = path.join(root, 'client')
  const androidDir = path.join(clientDir, 'android')
  const distIndex = path.join(clientDir, 'dist/index.html')
  if (!fs.existsSync(distIndex)) {
    console.error('[android-build-acceptance] 需要先执行 npm run build 生成 client/dist')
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

  if (process.platform === 'win32') {
    run('cmd.exe', ['/c', 'gradlew.bat', 'assembleDebug', '--no-daemon', '--stacktrace'], androidDir)
  } else {
    // 通过 bash 调用，避免依赖仓库中 gradlew 的可执行位
    run('bash', ['gradlew', 'assembleDebug', '--no-daemon', '--stacktrace'], androidDir)
  }
  const apkPath = path.join(root, APK_REL)
  const apk = verifyApk(apkPath)
  for (const e of apk.errors) console.log(`  [FAIL] ${e}`)
  console.log(`  APK 校验：${apk.ok ? 'PASS' : 'FAIL'} bytes=${apk.info.apkBytes} entries=${apk.info.entryCount} publicFiles=${apk.info.publicFileCount}`)
  console.log(`ANDROID_ACCEPTANCE_RESULT=${JSON.stringify({ ok: apk.ok, mode: 'full', apkPath: APK_REL, ...layout.info, ...apk.info })}`)
  if (!apk.ok) process.exit(1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main()
  } catch (err) {
    console.error(`[android-build-acceptance] 执行失败：${err.message}`)
    process.exit(1)
  }
}
