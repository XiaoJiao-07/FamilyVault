#!/usr/bin/env node
/**
 * 第十八阶段：Android 7.0（API 24）独立可行性验证。
 *
 * 只能在独立工作树（目录名 api24-probe 且 FV_API24_PROBE=1）中运行；
 * 它在独立工作树内临时把 minSdkVersion 改为 24 做真实 Gradle 构建，并在 finally 恢复，
 * 绝不修改 PR 分支的 API 26 配置。
 *
 * 输出 api24-feasibility.json：官方支持策略、Capacitor 插件/依赖最低 SDK、工具链要求、
 * 真实构建错误（若不可行）与明确结论。不可行时以退出码 0 报告结论（这是有效验证结果），
 * 不把未执行的模拟器验收记作通过。
 */
import fs from 'node:fs'
import path from 'node:path'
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

// 构建成功不等于官方支持：Capacitor 9 官方声明 API 26+ / WebView Chrome 60+。
// 目标 API 24 低于该下限时，即使强制 minSdk 24 编译通过，也必须判定为不可行。
export function evaluateFeasibility(evidence, build) {
  const minSupportedApi = Number(evidence.officialSupport.statement.match(/API\s*(\d+)\+/)?.[1] || 26)
  const officialSupported = 24 >= minSupportedApi
  const feasible = build.status === 0 && officialSupported
  return {
    verdict: feasible ? 'feasible' : 'not-feasible',
    feasible,
    buildExitCode: build.status,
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

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  const root = args.root
  if (process.env.FV_API24_PROBE !== '1' || path.basename(root) !== 'api24-probe') {
    throw new Error('API 24 可行性验证必须在独立工作树 api24-probe 中运行（FV_API24_PROBE=1），不得直接修改当前 PR 的 Android 配置')
  }
  if (!fs.existsSync(path.join(root, 'client/dist/index.html'))) throw new Error('独立工作树缺少 client/dist 产物，请先执行 npm run build 与 cap sync')
  const evidence = collectEvidence(root)
  const varsPath = path.join(root, 'client/android/variables.gradle')
  const original = fs.readFileSync(varsPath, 'utf8')
  let build = null
  let restore = { ok: false }
  try {
    const patched = original.replace(/minSdkVersion\s*=\s*\d+/, 'minSdkVersion = 24')
    if (patched === original) throw new Error('未能定位 client/android/variables.gradle 的 minSdkVersion')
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
    restore = { ok: fs.readFileSync(varsPath, 'utf8') === original, minSdkRestored: evidence.sdk.configuredMinSdk }
    if (!restore.ok) throw new Error('独立工作树 minSdkVersion 未能恢复')
  }

  const feasibility = evaluateFeasibility(evidence, build)
  const feasible = feasibility.feasible
  const result = {
    verdict: feasibility.verdict,
    feasible,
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
  console.log('API24_FEASIBILITY_RESULT=' + JSON.stringify({ feasible: result.feasible, verdict: result.verdict, firstHardBlocker: result.firstHardBlocker, evidenceFile: outFile }))
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `feasible=${feasible ? 'true' : 'false'}\n`)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `evidence=${outFile}\n`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch(err => {
    console.error(`[api24-feasibility] ${err && err.stack ? err.stack : err}`)
    process.exit(1)
  })
}
