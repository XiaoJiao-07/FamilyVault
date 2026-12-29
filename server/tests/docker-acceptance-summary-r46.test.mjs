// 第四十六阶段（P3-1 / P3-2）：docker-acceptance 动态汇总与兜底清理降级回归
//
// 运行：node --test server/tests/docker-acceptance-summary-r46.test.mjs
//
// P3-1：DOCKER_ACCEPTANCE_RESULT 必须由步骤实测事实（facts）动态生成，不得保留声明式静态 true 模板；
// P3-2：--cleanup-state 在 Docker 不可用时不得伪报 PASS / 删除状态文件，必须保留状态文件并标记
//      cleanup-skipped-docker-unavailable，并以非零退出码结束。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')
const SCRIPT = path.join(ROOT, 'scripts', 'docker-acceptance.mjs')

test('P3-1：docker-acceptance 汇总由 facts 动态生成，不再使用静态声明模板', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8')
  assert.match(src, /const facts = \{/, '必须存在由各步骤写入的 facts 收集器')
  // 各关键分组必须由步骤断言后的真实观测值写入
  for (const needle of [
    'facts.missingSecretChecks.jwt =',
    'facts.missingSecretChecks.media =',
    'facts.nonRoot = { uidGid',
    'facts.identityGate = {',
    'facts.runtimeHardening = {',
    'facts.familySwitch = {',
    'facts.legacyVolumeMigration = {',
    'facts.faultInjection = {',
    'facts.strictPersistence = {',
    'facts.backupRealPathSafety = {',
    'facts.persistence = {',
    'facts.secretLeakCheck = {',
    'const faultResults = {}',
    'const unsafeObserved = {}'
  ]) {
    assert.ok(src.includes(needle), `缺少动态事实写入：${needle}`)
  }
  // 旧声明式模板特征必须消失
  assert.doesNotMatch(src, /faultInjection:\s*\{\s*\n\s*total:\s*35,/, '不得保留静态 faultInjection.total=35 模板')
  assert.doesNotMatch(src, /steps:\s*results\.map\(r => r\.name\),\s*persistence:\s*\{\s*database:\s*true,\s*uploads:\s*true,\s*mediaArchive:\s*true\s*\}/, '不得保留静态 persistence 模板')
  assert.doesNotMatch(src, /backupFsyncAndCloseChecked:\s*true,/, '不得保留静态 strictPersistence 布尔模板')
  assert.doesNotMatch(src, /familySwitch:\s*\{\s*archiveAndIsolationVerified:\s*true\s*\}/, '不得保留静态 familySwitch 模板')
  // 汇总 ok 必须由步骤/事实计算，并在不为 true 时拒绝输出结果
  assert.match(src, /const allFactsRecorded = Boolean\(/, '必须有事实完整性判定')
  assert.match(src, /const stepsAllOk = results\.length > 0 && results\.every\(r => r\.ok === true && r\.name\)/, 'ok 必须由步骤结果计算')
  assert.match(src, /assert\.equal\(summary\.ok, true,/, '汇总不为 true 时必须断言失败，不得输出 ok=true 的声明式结果')
  assert.match(src, /facts\.faultInjection\.total\s*=\s*faultCount|total:\s*faultCount/, '故障注入总数必须由实际故障清单长度计算')
  assert.match(src, /const faultCount = faults\.length \+ 1/, '故障总数 = 故障清单长度 + 锁删除失败项')
})

test('P3-2：--cleanup-state 在 Docker 不可用时保留状态文件并标记 cleanup-skipped-docker-unavailable，退出码非零', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r46-cleanup-test-'))
  const statePath = path.join(tmpRoot, 'state.json')
  const emptyBin = path.join(tmpRoot, 'empty-bin')
  fs.mkdirSync(emptyBin, { recursive: true })
  try {
    const state = { project: 'fvci-r46test-abc123', container: 'fvci-r46test-abc123-app', port: 34567, startedAt: new Date().toISOString() }
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
    const env = { ...process.env, PATH: emptyBin, Path: emptyBin, DOCKER_ACCEPTANCE_STATE_FILE: statePath }
    const res = spawnSync(process.execPath, [SCRIPT, '--cleanup-state', statePath], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true
    })
    assert.equal(res.error, undefined, `清理模式进程启动失败：${res.error && res.error.message}`)
    assert.equal(res.status, 2, `Docker 不可用时兜底清理必须以退出码 2 结束（实际 ${res.status}）\nstdout=${res.stdout}\nstderr=${res.stderr}`)
    assert.match(`${res.stdout}\n${res.stderr}`, /NOT-CLEANED|cleanup-skipped-docker-unavailable/, '必须明确输出未清理/跳过标记，不得输出 PASS')
    assert.doesNotMatch(res.stdout, /\[PASS\] Docker 不可用/, '不得再以 PASS 伪报跳过兜底清理')
    assert.equal(fs.existsSync(statePath), true, '状态文件必须保留作为残留审计线索')
    const updated = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    assert.equal(updated.project, state.project, '原状态字段必须保留')
    assert.equal(updated.container, state.container)
    assert.equal(updated.cleanup?.status, 'cleanup-skipped-docker-unavailable')
    assert.equal(updated.cleanup?.residueUnverified, true, '必须标记残留未验证')
    assert.equal(typeof updated.lastCleanupAttemptAt, 'string')
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('P3-2：--cleanup-state 在无状态文件时仍然 PASS（主流程已自行清理）', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r46-cleanup-none-'))
  try {
    const missingState = path.join(tmpRoot, 'absent.json')
    const env = { ...process.env, DOCKER_ACCEPTANCE_STATE_FILE: missingState }
    const res = spawnSync(process.execPath, [SCRIPT, '--cleanup-state', missingState], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true
    })
    assert.equal(res.status, 0, `无状态文件时应正常退出：${res.stderr}`)
    assert.match(res.stdout, /无需兜底清理/)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
