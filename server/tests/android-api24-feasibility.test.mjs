// 第十八阶段：Android 7.0（API 24）独立可行性验证脚本单测（不依赖 Android SDK/模拟器）
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectEvidence, evaluateFeasibility, firstHardError, main } from '../../scripts/android-api24-feasibility.mjs'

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
