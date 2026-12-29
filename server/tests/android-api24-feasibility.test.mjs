// 第十八阶段：Android 7.0（API 24）独立可行性验证脚本单测（不依赖 Android SDK/模拟器）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collectEvidence,
  evaluateFeasibility,
  firstHardError,
  main,
  buildSummaryMarkdown,
  writeApi24OverlayJournal,
  readApi24OverlayJournal,
  recoverApi24OverlayJournal,
  clearApi24OverlayJournal,
  api24OverlayJournalPath
} from '../../scripts/android-api24-feasibility.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')

test('API 24 可行性证据采集：Capacitor 9.2.0 / minSdk 26 / AGP 9.4.1 / Gradle 9.8.2 / Java 21', () => {
  const e = collectEvidence(ROOT)
  assert.equal(e.versions.capacitorCore, '^9.2.0')
  assert.equal(e.versions.capacitorAndroid, '^9.2.0')
  assert.deepEqual([e.sdk.configuredMinSdk, e.sdk.compileSdk, e.sdk.targetSdk], [26, 37, 37])
  assert.equal(e.sdk.agp, '9.4.1')
  assert.equal(e.sdk.gradle, '9.8.2')
  assert.equal(e.sdk.javaSourceCompatibility, '21')
  assert.equal(e.sdk.androidX.androidxCoreVersion, '1.19.1')
  assert.ok(e.plugins.some(p => p.project === 'capacitor-android' && p.minSdk.some(s => s.includes('26'))), 'Capacitor Android 插件必须记录 minSdk 26')
  assert.match(e.officialSupport.statement, /API 26\+/)
  assert.match(e.webView.requirement, /Chrome 60/)
})

test('API 24 构建错误提取：保留第一条硬性依赖线索，不伪造通过', () => {
  const out = '显然无关的行\nuses-sdk:minSdkVersion 24 cannot be smaller than version 26 declared in library\nother line\n'
  assert.match(firstHardError(out), /minSdkVersion 24 cannot be smaller/)
  assert.match(firstHardError('',), /^$/)
})

test('API 24 判定：强制编译通过也不能推翻 Capacitor 9 官方 API 26+ 下限', () => {
  const e = collectEvidence(ROOT)
  const verdict = evaluateFeasibility(e, { status: 0, stdout: 'BUILD SUCCESSFUL', stderr: '', hardError: null })
  assert.equal(verdict.feasible, false)
  assert.equal(verdict.verdict, 'not-feasible')
  assert.equal(verdict.minSupportedApi, 26)
  assert.equal(verdict.buildExitCode, 0)
  assert.match(verdict.firstHardBlocker.dependency, /Capacitor Android 9\.2\.0/)
  assert.match(verdict.firstHardBlocker.config, /API 26\+/)
  assert.ok(verdict.firstHardBlocker.evidence.some(x => /exitCode=0/.test(x)))
})

test('R47 API 24 证据分层：明确区分构建通过与运行时通过，任何情况下本脚本都不报告运行时通过', () => {
  const e = collectEvidence(ROOT)
  const buildOk = { status: 0, stdout: 'BUILD SUCCESSFUL', stderr: '', hardError: null, command: './gradlew assembleDebug --no-daemon' }
  const v1 = evaluateFeasibility(e, buildOk, { restoreOk: true, apkInspection: { attempted: true, verified: true, apkMinSdk: 24 } })
  assert.equal(v1.buildPassed, true)
  assert.equal(v1.buildVerification.passed, true)
  assert.equal(v1.summaryCode, 'build-passed-unsupported-runtime-not-run')
  assert.equal(v1.runtimeVerification.attempted, false)
  assert.equal(v1.runtimeVerification.passed, false)
  assert.equal(v1.runtimeVerification.verified, false)
  assert.equal(v1.runtimeVerification.status, 'not-run')
  assert.ok(v1.compatibilityChecks.some(c => c.id === 'official-capacitor-android-min-api' && c.status === 'fail'))
  assert.ok(v1.compatibilityChecks.some(c => c.id === 'gradle-assemble-debug-build' && c.status === 'pass'))

  // 即使假设官方下限放开至 24 使 feasible=true（触发 CI 独立模拟器 Job 的门槛），本构建脚本 runtimePassed 仍必须为 false
  const e2 = { ...e, officialSupport: { ...e.officialSupport, statement: 'API 24+ supported' } }
  const v2 = evaluateFeasibility(e2, buildOk)
  assert.equal(v2.feasible, true)
  assert.equal(v2.buildVerification.passed, true)
  assert.equal(v2.runtimeVerification.passed, false)
  assert.equal(v2.runtimeVerification.attempted, false)
  assert.match(buildSummaryMarkdown(v2), /是否通过：\*\*false\*\*/)

  const vFail = evaluateFeasibility(e, { status: 1, stdout: '', stderr: 'uses-sdk:minSdkVersion 24 cannot be smaller than version 26', hardError: 'uses-sdk error' })
  assert.equal(vFail.buildPassed, false)
  assert.equal(vFail.buildVerification.passed, false)
  assert.equal(vFail.summaryCode, 'build-failed-and-unsupported')
  assert.equal(vFail.runtimeVerification.passed, false)
})

test('R47 OBS-46-1：API 24 覆盖日志可恢复强杀遗留的 variables.gradle 改动，路径不符拒绝自动恢复', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-api24-journal-test-'))
  const probeRoot = path.join(tmpBase, 'api24-probe')
  const varsDir = path.join(probeRoot, 'client', 'android')
  fs.mkdirSync(varsDir, { recursive: true })
  const varsPath = path.join(varsDir, 'variables.gradle')
  const original = 'ext {\n    minSdkVersion = 26\n    compileSdkVersion = 37\n}\n'
  try {
    fs.writeFileSync(varsPath, original)
    assert.equal(recoverApi24OverlayJournal(probeRoot).recovered, false)

    writeApi24OverlayJournal(probeRoot, {
      root: path.resolve(probeRoot),
      varsPath: path.resolve(varsPath),
      originalBase64: Buffer.from(original, 'utf8').toString('base64'),
      createdAt: new Date().toISOString(),
      pid: 999999
    })
    assert.ok(fs.existsSync(api24OverlayJournalPath(probeRoot)))
    fs.writeFileSync(varsPath, original.replace('26', '24'))
    assert.match(fs.readFileSync(varsPath, 'utf8'), /minSdkVersion = 24/)

    const rec = recoverApi24OverlayJournal(probeRoot)
    assert.equal(rec.recovered, true)
    assert.equal(fs.readFileSync(varsPath, 'utf8'), original)
    assert.equal(fs.existsSync(api24OverlayJournalPath(probeRoot)), false)

    writeApi24OverlayJournal(probeRoot, {
      root: path.resolve(probeRoot),
      varsPath: path.resolve(probeRoot, 'client', 'other.gradle'),
      originalBase64: Buffer.from(original).toString('base64')
    })
    assert.throws(() => readApi24OverlayJournal(probeRoot), /拒绝自动恢复/)
    clearApi24OverlayJournal(probeRoot)
    assert.equal(fs.existsSync(api24OverlayJournalPath(probeRoot)), false)
  } finally {
    clearApi24OverlayJournal(probeRoot)
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }
})

test('API 24 验证必须在独立工作树执行，拒绝直接修改 PR 工作树', async () => {
  const prev = process.env.FV_API24_PROBE
  try {
    delete process.env.FV_API24_PROBE
    await assert.rejects(main(['--root', ROOT]), /独立工作树/)
  } finally {
    if (prev === undefined) delete process.env.FV_API24_PROBE
    else process.env.FV_API24_PROBE = prev
  }
})
