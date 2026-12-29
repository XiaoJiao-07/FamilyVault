#!/usr/bin/env node
/**
 * 第十八阶段：Android 7.0（API 24）独立可行性验证（第四十七阶段完善证据分层）。
 *
 * 只能在独立工作树（目录名 api24-probe 且 FV_API24_PROBE=1）中运行；
 * 它在独立工作树内临时把 minSdkVersion 改为 24 做真实 Gradle 构建，并在 finally 恢复，
 * 绝不修改 PR 分支的 API 26 配置。
 *
 * 输出 api24-feasibility.json / api24-feasibility-summary.md：官方支持策略、Capacitor 插件/依赖最低 SDK、
 * 工具链要求、真实构建错误（若不可行）、关键兼容性检查项，以及严格分离的两层结论：
 * - buildVerification（构建是否通过）：仅证明临时 minSdk=24 时能否编译打包；
 * - runtimeVerification（运行时是否通过）：本脚本从不启动模拟器/真机，恒为 attempted=false / passed=false / verified=false。
 *   即使未来官方支持下限放开、feasible=true 触发 CI 的 android-api24-emulator Job，也必须以该独立 Job 的
 *   真实模拟器验收产物为运行时证据，不得引用本构建脚本输出冒充运行时通过。
 * 不可行时以退出码 0 报告结论（这是有效验证结果），不把未执行的模拟器验收记作通过。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const out = { root: REPO_ROOT, outDir: '' }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') out.root = path.resolve(argv[++i])
    else if (argv[i] === '--out-dir') out.outDir = path.resolve(argv[++i])
  }
  return out
}

function run(cmd, args, cwd, env = {}) {
  const res = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error ? res.error.message : '' }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// ---------------------------- OBS-46-1：variables.gradle 临时覆盖外部日志 ----------------------------
// 与 R46 P3-7 同思路：修改前先原子落盘到 os.tmpdir()（按 root 哈希区分工作树），正常/异常退出由 finally
// 恢复并删除日志；若进程被 SIGKILL 强杀，下一次探针开始时可按日志自动恢复 minSdkVersion 原值。
export function api24OverlayJournalPath(root) {
  const key = createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 16)
  return path.join(os.tmpdir(), `fv-api24-variables-overlay-${key}.json`)
}

export function writeApi24OverlayJournal(root, journal) {
  const journalPath = api24OverlayJournalPath(root)
  const tmpPath = `${journalPath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmpPath, JSON.stringify(journal, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, journalPath)
  return journalPath
}

export function clearApi24OverlayJournal(root) {
  try { fs.rmSync(api24OverlayJournalPath(root), { force: true }) } catch { /* ignore */ }
}

export function readApi24OverlayJournal(root) {
  const journalPath = api24OverlayJournalPath(root)
  if (!fs.existsSync(journalPath)) return null
  const parsed = JSON.parse(fs.readFileSync(journalPath, 'utf8'))
  const expectedVars = path.join(path.resolve(root), 'client', 'android', 'variables.gradle')
  if (!parsed || typeof parsed !== 'object' || parsed.root !== path.resolve(root) || parsed.varsPath !== expectedVars || typeof parsed.originalBase64 !== 'string') {
    throw new Error(`API 24 覆盖日志字段不完整或与当前工作树不匹配（${journalPath}），拒绝自动恢复`)
  }
  return parsed
}

export function recoverApi24OverlayJournal(root) {
  const journal = readApi24OverlayJournal(root)
  if (!journal) return { recovered: false }
  const varsPath = journal.varsPath
  const original = Buffer.from(journal.originalBase64, 'base64')
  const current = fs.existsSync(varsPath) ? fs.readFileSync(varsPath) : null
  if (!current || !current.equals(original)) {
    if (!fs.existsSync(path.dirname(varsPath))) throw new Error('API 24 覆盖日志目标目录不存在，拒绝自动恢复')
    fs.writeFileSync(varsPath, original)
  }
  clearApi24OverlayJournal(root)
  return { recovered: true, restored: true }
}

/** 可选读取构建产物 APK 内合并后的 minSdk（需要本机 build-tools aapt；找不到则如实记 attempted=false，不影响构建判定） */
export function inspectBuiltApkMinSdk(root) {
  const apkPath = path.join(root, 'client/android/app/build/outputs/apk/debug/app-debug.apk')
  if (!fs.existsSync(apkPath)) return { attempted: false, verified: false, apkExists: false, reason: 'debug APK 不存在' }
  const sdkDir = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || ''
  const btDir = sdkDir && path.join(sdkDir, 'build-tools')
  let candidates = []
  if (btDir && fs.existsSync(btDir)) {
    candidates = fs.readdirSync(btDir).sort().reverse().map(v => path.join(btDir, v, 'aapt')).filter(p => fs.existsSync(p))
  }
  const aapt = candidates[0]
  if (!aapt) return { attempted: false, verified: false, apkExists: true, reason: '未找到 aapt（未解析 APK Manifest minSdk，不猜测）' }
  const res = run(aapt, ['dump', 'badging', apkPath], path.dirname(apkPath))
  const out = `${res.stdout}\n${res.stderr}`
  const minSdk = Number(out.match(/sdkVersion:'(\d+)'/)?.[1] || 0)
  const targetSdk = Number(out.match(/targetSdkVersion:'(\d+)'/)?.[1] || 0)
  return { attempted: true, verified: res.status === 0 && minSdk > 0, aapt, exitCode: res.status, apkMinSdk: minSdk || null, apkTargetSdk: targetSdk || null }
}

export function collectEvidence(root) {
  const clientDir = path.join(root, 'client')
  const androidDir = path.join(clientDir, 'android')
  const pkg = readJson(path.join(clientDir, 'package.json'))
  const vars = fs.readFileSync(path.join(androidDir, 'variables.gradle'), 'utf8')
  const rootGradle = fs.readFileSync(path.join(androidDir, 'build.gradle'), 'utf8')
  const appGradle = fs.readFileSync(path.join(androidDir, 'app/build.gradle'), 'utf8')
  const wrapper = fs.readFileSync(path.join(androidDir, 'gradle/wrapper/gradle-wrapper.properties'), 'utf8')
  const settings = fs.readFileSync(path.join(androidDir, 'capacitor.settings.gradle'), 'utf8')

  const version = (name) => (pkg.dependencies && pkg.dependencies[name]) || (pkg.devDependencies && pkg.devDependencies[name]) || null
  const projectDirs = [...settings.matchAll(/project\(':([^']+)'\)\.projectDir\s*=\s*new File\('([^']+)'\)/g)]
  const plugins = projectDirs.map(m => {
    const gradlePath = path.resolve(androidDir, m[2], 'build.gradle')
    const text = fs.existsSync(gradlePath) ? fs.readFileSync(gradlePath, 'utf8') : ''
    const minSdk = [...text.matchAll(/minSdk(?:Version)?\s*=?\s*([^\n]+)/g)].map(x => x[1].trim())
    return {
      project: m[1],
      gradlePath: path.relative(root, gradlePath),
      minSdk,
      declared: minSdk.length ? minSdk : [],
      java: text.match(/JavaVersion\.VERSION_(\d+)/)?.[1] || null
    }
  })

  return {
    officialSupport: {
      source: 'https://next.capacitorjs.com/docs/next/android',
      statement: 'Capacitor 9 Android Support: API 26+ (Android 8 or later) is supported; requires an Android WebView with Chrome version 60 or later; use an API 26+ emulator system image.',
      supportUrl: 'https://next.capacitorjs.com/docs/next/android'
    },
    versions: {
      capacitorCore: version('@capacitor/core'),
      capacitorAndroid: version('@capacitor/android'),
      capacitorCli: version('@capacitor/cli'),
      capacitorAssets: version('@capacitor/assets'),
      cordovaAndroid: vars.match(/cordovaAndroidVersion\s*=\s*'([^']+)'/)?.[1] || null
    },
    sdk: {
      configuredMinSdk: Number(vars.match(/minSdkVersion\s*=\s*(\d+)/)?.[1] || 0),
      compileSdk: Number(vars.match(/compileSdkVersion\s*=\s*(\d+)/)?.[1] || 0),
      targetSdk: Number(vars.match(/targetSdkVersion\s*=\s*(\d+)/)?.[1] || 0),
      agp: rootGradle.match(/com\.android\.tools\.build:gradle:([^']+)/)?.[1] || null,
      gradle: wrapper.match(/gradle-([\d.]+)-/)?.[1] || null,
      androidX: Object.fromEntries([...vars.matchAll(/(androidx\w+Version)\s*=\s*'([^']+)'/g)].map(m => [m[1], m[2]])),
      javaSourceCompatibility: appGradle.match(/sourceCompatibility\s+JavaVersion\.VERSION_([\d]+)/)?.[1] || plugins.find(p => p.java)?.java || null
    },
    plugins,
    webView: {
      requirement: 'Chrome 60+（Capacitor 9 官方要求）',
      note: 'API 24 系统镜像自带 WebView 版本低于 Capacitor 9 官方要求；即使强行构建成功，也不能据此宣称官方支持的运行时兼容。'
    }
  }
}

// 构建成功不等于官方支持，更不等于运行时通过：Capacitor 9 官方声明 API 26+ / WebView Chrome 60+。
export function evaluateFeasibility(evidence, build, options = {}) {
  const minSupportedApi = Number(evidence.officialSupport.statement.match(/API\s*(\d+)\+/)?.[1] || 26)
  const officialSupported = 24 >= minSupportedApi
  const buildPassed = build.status === 0
  const feasible = buildPassed && officialSupported
  const restoreOk = options.restoreOk !== undefined ? Boolean(options.restoreOk) : true
  const apkInspection = options.apkInspection || null
  const capAndroidPlugin = (evidence.plugins || []).find(p => /capacitor-android/.test(p.project)) || null

  const compatibilityChecks = [
    {
      id: 'official-capacitor-android-min-api',
      item: 'Capacitor 9 官方最低 Android API 支持',
      required: `API >= ${minSupportedApi}`,
      observed: 'API 24',
      status: officialSupported ? 'pass' : 'fail',
      passed: officialSupported
    },
    {
      id: 'project-configured-min-sdk',
      item: 'PR 工程正式配置 minSdkVersion（探针结束后必须保持不变）',
      required: '26（不被探针永久改写）',
      observed: `configuredMinSdk=${evidence.sdk.configuredMinSdk}，探针恢复校验=${restoreOk ? 'ok' : 'failed'}`,
      status: evidence.sdk.configuredMinSdk === 26 && restoreOk ? 'pass' : 'fail',
      passed: evidence.sdk.configuredMinSdk === 26 && restoreOk
    },
    {
      id: 'capacitor-android-plugin-min-sdk',
      item: '@capacitor/android 库声明 minSdk',
      required: `minSdk <= 24 才能声称库级声明兼容 API 24`,
      observed: capAndroidPlugin ? (capAndroidPlugin.minSdk.join(', ') || '未显式声明') : '未找到 capacitor-android 插件工程',
      status: 'unverified-runtime',
      passed: null,
      detail: '构建未报 Manifest merger 冲突仅代表编译期合并通过；官方支持策略（API 26+）与运行时兼容性不以声明值替代'
    },
    {
      id: 'webview-chrome-min-version',
      item: 'WebView 内核版本（Capacitor 9 要求 Chrome 60+）',
      required: 'Chrome >= 60（官方要求）',
      observed: 'API 24 出厂镜像自带 WebView 低于官方要求；本次未启动 API 24 模拟器，未实测运行时 WebView 版本',
      status: 'unverified-runtime',
      passed: null
    },
    {
      id: 'gradle-assemble-debug-build',
      item: '独立工作树临时 minSdk=24 Gradle assembleDebug 编译打包',
      required: 'exitCode = 0',
      observed: `exitCode = ${build.status}${apkInspection && apkInspection.verified ? `；APK manifest minSdk=${apkInspection.apkMinSdk}` : ''}`,
      status: buildPassed ? 'pass' : 'fail',
      passed: buildPassed
    }
  ]

  let summaryCode
  let verdictLabel
  if (!buildPassed) {
    summaryCode = 'build-failed-and-unsupported'
    verdictLabel = `API 24 构建失败（exitCode=${build.status}），且低于 Capacitor 9 官方 API ${minSupportedApi}+ 支持下限；运行时未执行，绝不记为运行时通过`
  } else if (!officialSupported) {
    summaryCode = 'build-passed-unsupported-runtime-not-run'
    verdictLabel = `API 24 构建通过，但低于 Capacitor 9 官方 API ${minSupportedApi}+ 支持下限；API 24 运行时验证未执行，构建通过不代表运行时通过`
  } else {
    summaryCode = 'build-passed-runtime-pending-separate-job'
    verdictLabel = 'API 24 构建通过且处于官方支持下限内；本脚本未执行模拟器运行，运行时是否通过须由独立 android-api24-emulator Job 真实运行结果判定'
  }

  return {
    verdict: feasible ? 'feasible' : 'not-feasible',
    summaryCode,
    verdictLabel,
    feasible,
    buildExitCode: build.status,
    buildPassed,
    buildVerification: {
      attempted: true,
      passed: buildPassed,
      exitCode: build.status,
      command: build.command || 'gradlew assembleDebug --no-daemon',
      scope: '仅编译与打包（build-time），不证明安装、启动、WebView、数据库或任何业务 API 在 API 24 可运行'
    },
    runtimeVerification: {
      attempted: false,
      passed: false,
      verified: false,
      status: 'not-run',
      reason: '本可行性脚本只执行 Gradle 构建，不启动模拟器或连接真机；未执行运行时验收前 runtimeVerification.passed 永远为 false',
      runtimeEvidenceSource: '仅独立 CI Job android-api24-emulator（仅 feasible=true 时调度）的真实运行产物可作为 API 24 运行时证据；当前按设计未调度/跳过'
    },
    compatibilityChecks,
    apkInspection,
    officialSupported,
    minSupportedApi,
    firstHardBlocker: feasible ? null : {
      dependency: 'Capacitor Android 9.2.0（@capacitor/android）',
      version: evidence.versions.capacitorAndroid,
      config: `client/android/variables.gradle minSdkVersion=${evidence.sdk.configuredMinSdk}；Capacitor 9 官方 Android 支持 API ${minSupportedApi}+ / WebView Chrome 60+`,
      evidence: [
        evidence.officialSupport.statement,
        `独立工作树强制 minSdkVersion=24 的 Gradle 构建 exitCode=${build.status}`,
        build.hardError
      ].filter(Boolean)
    }
  }
}

export function firstHardError(output) {
  const lines = String(output || '').split(/\r?\n/)
  const idx = lines.findIndex(l => /minSdk|uses-sdk|API 24|Android 7|Unsupported|Manifest merger failed|requires.*(SDK|API)|resource .* not found/i.test(l))
  if (idx < 0) return lines.slice(-30).join('\n')
  return lines.slice(Math.max(0, idx - 4), idx + 12).join('\n')
}

export function buildSummaryMarkdown(result) {
  const lines = [
    '# Android API 24 可行性验证摘要',
    '',
    `- 结论代码：\`${result.summaryCode}\`（verdict=${result.verdict}）`,
    `- 说明：${result.verdictLabel}`,
    '',
    '## 构建验证（Build-time）',
    `- 是否执行：${result.buildVerification.attempted}`,
    `- 是否通过：**${result.buildVerification.passed}**（exitCode=${result.buildVerification.exitCode}）`,
    `- 命令：\`${result.buildVerification.command}\``,
    `- APK Manifest minSdk 复核：${result.apkInspection && result.apkInspection.verified ? result.apkInspection.apkMinSdk : `未核实（${result.apkInspection ? result.apkInspection.reason : '未执行'}）`}`,
    '',
    '## 运行时验证（Runtime）',
    `- 是否执行：**${result.runtimeVerification.attempted}**`,
    `- 是否通过：**${result.runtimeVerification.passed}**`,
    `- 是否已验证：**${result.runtimeVerification.verified}**（status=${result.runtimeVerification.status}）`,
    `- 原因：${result.runtimeVerification.reason}`,
    '',
    '## 关键兼容性检查',
    '| 检查项 | 要求 | 观测 | 状态 |',
    '|---|---|---|---|',
    ...result.compatibilityChecks.map(c => `| ${c.item} | ${c.required} | ${c.observed} | ${c.status} |`),
    ''
  ]
  return lines.join('\n')
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  const root = args.root
  if (process.env.FV_API24_PROBE !== '1' || path.basename(root) !== 'api24-probe') {
    throw new Error('API 24 可行性验证必须在独立工作树 api24-probe 中运行（FV_API24_PROBE=1），不得直接修改当前 PR 的 Android 配置')
  }
  if (!fs.existsSync(path.join(root, 'client/dist/index.html'))) throw new Error('独立工作树缺少 client/dist 产物，请先执行 npm run build 与 cap sync')
  // OBS-46-1：先恢复上次可能被 SIGKILL 中断遗留的 variables.gradle 临时修改
  const priorRecovery = recoverApi24OverlayJournal(root)
  const evidence = collectEvidence(root)
  const varsPath = path.resolve(path.join(root, 'client/android/variables.gradle'))
  const original = fs.readFileSync(varsPath, 'utf8')
  let build = null
  let restore = { ok: false }
  try {
    const patched = original.replace(/minSdkVersion\s*=\s*\d+/, 'minSdkVersion = 24')
    if (patched === original) throw new Error('未能定位 client/android/variables.gradle 的 minSdkVersion')
    writeApi24OverlayJournal(root, {
      root: path.resolve(root),
      varsPath,
      originalBase64: Buffer.from(original, 'utf8').toString('base64'),
      createdAt: new Date().toISOString(),
      pid: process.pid
    })
    fs.writeFileSync(varsPath, patched)
    const androidDir = path.join(root, 'client/android')
    const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew'
    const command = process.platform === 'win32' ? 'cmd.exe' : 'bash'
    const commandArgs = process.platform === 'win32' ? ['/c', 'gradlew.bat', 'assembleDebug', '--no-daemon'] : ['gradlew', 'assembleDebug', '--no-daemon']
    build = run(command, commandArgs, androidDir)
    build.command = `${gradlew} assembleDebug --no-daemon`
    build.hardError = build.status === 0 ? null : firstHardError(`${build.stdout}\n${build.stderr}`)
  } finally {
    fs.writeFileSync(varsPath, original)
    const restoredOk = fs.readFileSync(varsPath, 'utf8') === original
    if (restoredOk) clearApi24OverlayJournal(root)
    restore = { ok: restoredOk, minSdkRestored: evidence.sdk.configuredMinSdk }
    if (!restore.ok) throw new Error('独立工作树 minSdkVersion 未能恢复（保留覆盖日志供下次启动自动恢复）')
  }

  const apkInspection = build && build.status === 0 ? inspectBuiltApkMinSdk(root) : null
  const feasibility = evaluateFeasibility(evidence, build, { restoreOk: restore.ok, apkInspection })
  const feasible = feasibility.feasible
  const result = {
    verdict: feasibility.verdict,
    summaryCode: feasibility.summaryCode,
    verdictLabel: feasibility.verdictLabel,
    feasible,
    buildPassed: feasibility.buildPassed,
    buildVerification: feasibility.buildVerification,
    runtimeVerification: feasibility.runtimeVerification,
    compatibilityChecks: feasibility.compatibilityChecks,
    apkInspection: feasibility.apkInspection,
    officialSupported: feasibility.officialSupported,
    minSupportedApi: feasibility.minSupportedApi,
    officialSupport: evidence.officialSupport,
    versions: evidence.versions,
    sdk: evidence.sdk,
    plugins: evidence.plugins,
    webView: evidence.webView,
    probe: {
      worktree: path.basename(root),
      changedConfig: 'client/android/variables.gradle minSdkVersion 24（仅独立工作树，finally 已恢复）',
      priorOverlayRecovered: priorRecovery.recovered,
      overlayJournalPath: api24OverlayJournalPath(root),
      overlayJournalCleared: !fs.existsSync(api24OverlayJournalPath(root)),
      restore
    },
    build: {
      command: build.command,
      exitCode: build.status,
      hardError: build.hardError,
      tail: `${build.stdout}\n${build.stderr}`.split(/\r?\n/).slice(-60).join('\n')
    },
    firstHardBlocker: feasibility.firstHardBlocker
  }
  const outDir = args.outDir || path.join(root, 'api24-evidence')
  fs.mkdirSync(outDir, { recursive: true })
  const outFile = path.join(outDir, 'api24-feasibility.json')
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2))
  const summaryMd = buildSummaryMarkdown(result)
  const summaryMdFile = path.join(outDir, 'api24-feasibility-summary.md')
  fs.writeFileSync(summaryMdFile, summaryMd, 'utf8')

  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMd + '\n') } catch { /* 摘要写入失败不改变构建结论 */ }
  }

  console.log('API24_FEASIBILITY_RESULT=' + JSON.stringify({
    buildPassed: result.buildPassed,
    buildExitCode: result.build.exitCode,
    runtimeAttempted: result.runtimeVerification.attempted,
    runtimePassed: result.runtimeVerification.passed,
    runtimeVerified: result.runtimeVerification.verified,
    runtimeStatus: result.runtimeVerification.status,
    feasible: result.feasible,
    verdict: result.verdict,
    summaryCode: result.summaryCode,
    officialSupported: result.officialSupported,
    evidenceFile: outFile
  }))
  console.log(`[api24-feasibility] ${result.verdictLabel}`)
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `feasible=${feasible ? 'true' : 'false'}\n`)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `evidence=${outFile}\n`)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `build-passed=${result.buildPassed ? 'true' : 'false'}\n`)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `runtime-verified=false\n`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch(err => {
    console.error(`[api24-feasibility] ${err && err.stack ? err.stack : err}`)
    process.exit(1)
  })
}
