// 第十六阶段：依赖安全门禁脚本（scripts/dependency-security-gate.mjs）测试
//
// 运行：node --test server/tests/dependency-security-gate.test.mjs
//
// 覆盖：
// - 当前仓库锁文件与 package.json（root/server/client）一致、overrides 生效、Dockerfile server-only 隔离
// - 当前处置记录覆盖第十六阶段基线 19 项 fixed + 第二十三阶段新增 plist 链路 7 项 accepted（路径、影响范围、修复版本、状态、剩余风险）
// - 合成审计：server 生产闭包出现 Critical/High 必须阻断；未登记 Critical/High 必须阻断；
//   客户端/构建工具链 Critical/High 有 accepted 处置记录且写明剩余风险时可放行；
//   服务端生产依赖不得 accepted；fixed 记录不得与当前审计矛盾；缺少必需字段/重复记录报错
// - 合成锁文件/package.json 不一致、override 未生效、Dockerfile 非法复制客户端源码均被拒绝

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  checkLockfileConsistency,
  checkOverrides,
  checkDockerIsolation,
  computeProdClosure,
  validateDispositions,
  evaluateAudit,
  runGate
} from '../../scripts/dependency-security-gate.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')
const DISPOSITIONS_PATH = path.join(ROOT, 'docs/security/dependency-dispositions.json')

const readJson = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
const clone = obj => JSON.parse(JSON.stringify(obj))

const cleanAudit = {
  vulnerabilities: {},
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } }
}

function auditWith(entriesByName) {
  const entries = Object.values(entriesByName)
  return {
    vulnerabilities: entriesByName,
    metadata: {
      vulnerabilities: entries.reduce((acc, e) => {
        acc[e.severity] = (acc[e.severity] || 0) + 1
        acc.total += 1
        return acc
      }, { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 })
    }
  }
}

function finding(name, severity, range, nodes) {
  return {
    name,
    range,
    nodes: nodes || [`node_modules/${name}`],
    severity,
    via: [{ title: 'synthetic advisory', severity, range, url: 'https://github.com/advisories/GHSA-0000-0000-0000' }],
    effects: [],
    isDirect: false,
    fixAvailable: false
  }
}

test('实际仓库：锁文件一致、overrides 生效、Dockerfile 维持 server-only 隔离、生产闭包无安装脚本', () => {
  const lock = readJson('package-lock.json')
  const rootPkg = readJson('package.json')
  const serverPkg = readJson('server/package.json')
  assert.deepEqual(checkLockfileConsistency(ROOT, lock), [])
  assert.deepEqual(checkOverrides(rootPkg, lock), [])
  assert.deepEqual(checkDockerIsolation(ROOT, lock, serverPkg), [])

  const closure = computeProdClosure(lock, 'server')
  assert.ok(closure.keys.size >= 100, `server 生产闭包应完整（实际 ${closure.keys.size}）`)
  assert.equal(closure.installScriptKeys.length, 0, 'server 生产闭包不得含安装脚本')
  assert.equal(closure.names.has('uuid'), false, 'server 生产闭包不得含 uuid')
  assert.equal(closure.names.has('node-cron'), true)
  assert.equal(closure.names.has('multer'), true)
  for (const name of ['vue', 'vant', '@capacitor/cli', 'vite', '@ionic/utils-subprocess', 'typescript', 'playwright']) {
    assert.equal(closure.names.has(name), false, `server 生产闭包不得含 ${name}`)
  }
})

test('实际处置记录：19 项基线与 W21B 4 项 fixed、plist 工具链 7 项 accepted 均保留，当前 clean 审计通过门禁', () => {
  const dispositions = JSON.parse(fs.readFileSync(DISPOSITIONS_PATH, 'utf8'))
  assert.equal(dispositions.schemaVersion, 1)
  assert.equal(dispositions.records.length, 30)
  assert.equal(dispositions.records.filter(r => r.status === 'fixed').length, 23)
  assert.equal(dispositions.records.filter(r => r.status === 'accepted').length, 7)
  assert.deepEqual(validateDispositions(dispositions), [])
  assert.deepEqual(dispositions.baseline.auditCounts, { info: 0, low: 0, moderate: 16, high: 1, critical: 2, total: 19 })
  for (const record of dispositions.records) {
    assert.ok(record.dependencyPath.length >= 2, `${record.package} 记录依赖路径`)
    assert.ok(record.fixVersion.length > 0)
    assert.ok(record.resolution.length > 0)
    assert.ok(record.remainingRisk.length > 0)
    assert.ok(Array.isArray(record.advisoryIds))
    assert.ok(['fixed', 'accepted'].includes(record.status), '记录状态有效')
    if (record.status === 'accepted') {
      assert.notEqual(record.scope, 'server-runtime', 'accepted 记录不得属于服务端运行依赖')
      assert.ok(record.remainingRisk.length >= 4, 'accepted 记录需写明剩余风险')
    }
  }
  const byPkg = Object.fromEntries(dispositions.records.slice(0, 26).map(r => [r.package, r]))
  for (const name of ['node-cron', 'uuid', 'vite', 'cross-spawn', 'tar', 'glob', 'minimatch', 'esbuild', 'terser', '@capacitor/assets', 'node-html-parser', 'css-select', 'css-what', 'nodemon', 'unplugin-vue-components', 'vite-plugin-pwa', 'workbox-build', 'xcode', '@trapezedev/project']) {
    assert.ok(byPkg[name], `处置记录缺少 ${name}`)
  }
  assert.equal(byPkg['node-cron'].scope, 'server-runtime')
  assert.equal(byPkg['node-cron'].severity, 'moderate')
  assert.equal(byPkg['cross-spawn'].severity, 'critical')
  assert.equal(byPkg['tar'].severity, 'high')
  assert.equal(byPkg['tar'].advisoryIds.length, 23)
  assert.equal(byPkg['vite'].severity, 'critical')
  const acceptedPlist = dispositions.records.find(r => r.package === 'plist' && r.range === '<5.0.1')
  assert.ok(acceptedPlist, '缺少 plist 高危及 accepted 记录')
  assert.equal(acceptedPlist.severity, 'high')
  assert.equal(acceptedPlist.status, 'accepted')
  assert.equal(acceptedPlist.scope, 'dev-tool')
  assert.ok(acceptedPlist.advisoryIds.includes('GHSA-rwwr-mcmf-whxp'))

  const expectedW21B = [
    ['glob', '9.2.0 - 15.0.13', 'GHSA-w4g8-mp59-hhc3'],
    ['minimatch', '11.0.0 - 11.0.24', 'GHSA-p9q2-3w37-w9wr'],
    ['tar', '<=8.2.0', 'GHSA-q375-c72j-q2hj'],
    ['@isaacs/nonrecursive-glob-match', '1.0.1 - 1.1.10', 'GHSA-69rp-mmxg-f33g']
  ]
  for (const [pkg, range, advisory] of expectedW21B) {
    const record = dispositions.records.find(r => r.package === pkg && r.range === range)
    assert.ok(record && record.status === 'fixed' && record.advisoryIds.includes(advisory), pkg + ' 新公告必须保留')
    const current = evaluateAudit({
      audit: auditWith({ [pkg]: finding(pkg, record.severity, range) }),
      lock: readJson('package-lock.json'), dispositions, rootPkg: readJson('package.json')
    })
    assert.ok(current.errors.some(e => e.includes('标记 fixed 但当前审计仍报告')), pkg + ' 新公告若复现应继续阻断')
  }
  const gate = runGate({ root: ROOT, audit: cleanAudit })
  assert.equal(gate.ok, true, gate.errors.join('；'))
  assert.equal(gate.errors.length, 0)
  assert.equal(gate.summary.auditCounts.total, 0)
  assert.equal(gate.summary.serverProdClosure.criticalInClosure, 0)
  assert.equal(gate.summary.serverProdClosure.highInClosure, 0)
})

test('门禁阻断：server 生产依赖闭包出现 Critical/High（即使有记录）必须失败', () => {
  const lock = readJson('package-lock.json')
  const dispositions = JSON.parse(fs.readFileSync(DISPOSITIONS_PATH, 'utf8'))
  const rootPkg = readJson('package.json')
  const audit = auditWith({
    express: finding('express', 'critical', '<=4.18.2'),
    'node-cron': finding('node-cron', 'high', '>=4.0.0 <4.7.0')
  })
  // 供给 accepted 记录也不得放行服务端生产依赖
  const withAccepted = {
    schemaVersion: 1,
    records: [
      ...dispositions.records,
      {
        package: 'express', range: '<=4.18.2', severity: 'critical', scope: 'server-runtime',
        dependencyPath: ['server', 'express'], advisoryIds: [], fixVersion: '>=4.18.3',
        resolution: 'synthetic', status: 'accepted', remainingRisk: 'synthetic accepted risk'
      }
    ]
  }
  const res = evaluateAudit({ audit, lock, dispositions: withAccepted, rootPkg })
  assert.ok(res.errors.some(e => /服务端生产依赖存在 CRITICAL 漏洞/.test(e) && /express/.test(e)), res.errors.join('\n'))
  assert.ok(res.errors.some(e => /未登记的 HIGH 漏洞：node-cron/.test(e)), res.errors.join('\n'))
  assert.ok(res.errors.some(e => /服务端生产依赖的 Critical\/High 不得标记 accepted/.test(e)), res.errors.join('\n'))
  assert.equal(res.summary.serverProdClosure.criticalInClosure, 1)
  assert.equal(res.summary.serverProdClosure.highInClosure, 1)
})

test('门禁阻断：任意依赖出现未登记的 Critical/High，以及 fixed 记录与当前审计矛盾', () => {
  const lock = readJson('package-lock.json')
  const dispositions = JSON.parse(fs.readFileSync(DISPOSITIONS_PATH, 'utf8'))
  const rootPkg = readJson('package.json')

  const unknownDev = auditWith({ 'some-build-tool': finding('some-build-tool', 'high', '<=1.0.0', ['node_modules/some-build-tool']) })
  const resUnknown = evaluateAudit({ audit: unknownDev, lock, dispositions, rootPkg })
  assert.ok(resUnknown.errors.some(e => /未登记的 HIGH 漏洞：some-build-tool/.test(e)), resUnknown.errors.join('\n'))

  // 历史 fixed 记录（tar）仍出现在当前审计 → 矛盾，必须失败
  const reappeared = auditWith({ tar: finding('tar', 'high', '<=8.0.1', ['node_modules/tar']) })
  const resReappeared = evaluateAudit({ audit: reappeared, lock, dispositions, rootPkg })
  assert.ok(resReappeared.errors.some(e => /标记 fixed 但当前审计仍报告：tar/.test(e)), resReappeared.errors.join('\n'))
})

test('W21A 审计输出显示传递链、公告编号和建议修复版本，fixed 矛盾仍阻断', () => {
  const lock = readJson('package-lock.json')
  const dispositions = JSON.parse(fs.readFileSync(DISPOSITIONS_PATH, 'utf8'))
  const rootPkg = readJson('package.json')
  const audit = auditWith({
    'vite-plugin-pwa': {
      ...finding('vite-plugin-pwa', 'moderate', '>=1.2.0'),
      via: ['workbox-build'],
      fixAvailable: { name: 'vite-plugin-pwa', version: '1.1.0', isSemVerMajor: true }
    },
    'workbox-build': {
      ...finding('workbox-build', 'moderate', '>=7.4.0'),
      via: [{ name: 'workbox-build', severity: 'moderate', range: '>=7.4.0',
        url: 'https://github.com/advisories/GHSA-xxxx-yyyy-zzzz?synthetic-secret=omit' }],
      fixAvailable: false
    }
  })
  const res = evaluateAudit({ audit, lock, dispositions, rootPkg })
  assert.equal(res.errors.filter(e => e.includes('标记 fixed 但当前审计仍报告')).length, 2)
  const findings = res.summary.auditFindings
  assert.deepEqual(findings[0].via, [{ dependency: 'workbox-build' }])
  assert.deepEqual(findings[0].fixAvailable, { name: 'vite-plugin-pwa', version: '1.1.0', isSemVerMajor: true })
  assert.equal(findings[1].via[0].advisory, 'GHSA-xxxx-yyyy-zzzz')
  assert.equal(findings[1].fixAvailable, false)
  assert.equal(findings[0].inServerClosure, false)
  assert.ok(!JSON.stringify(findings).includes('synthetic-secret'))
})

test('门禁放行：客户端/构建工具链的 Critical/High 有 accepted 处置记录且写明剩余风险', () => {
  const lock = readJson('package-lock.json')
  const dispositions = JSON.parse(fs.readFileSync(DISPOSITIONS_PATH, 'utf8'))
  const rootPkg = readJson('package.json')
  const audit = auditWith({ 'some-build-tool': finding('some-build-tool', 'high', '<=1.0.0', ['node_modules/some-build-tool']) })
  const accepted = {
    schemaVersion: 1,
    records: [
      ...dispositions.records,
      {
        package: 'some-build-tool', range: '<=1.0.0', severity: 'high', scope: 'client-build',
        dependencyPath: ['client (devDependency)', 'some-build-tool@1.0.0'], advisoryIds: ['GHSA-0000-0000-0000'],
        fixVersion: '>=1.0.1（上游未发布）', resolution: '构建期工具，仅处理受信任源码，网络隔离运行',
        status: 'accepted', remainingRisk: '仅在受信任本地构建环境使用，不处理外部不可信输入'
      }
    ]
  }
  const res = evaluateAudit({ audit, lock, dispositions: accepted, rootPkg })
  assert.deepEqual(res.errors, [])
  assert.equal(res.summary.blockingFindings.length, 1)
  assert.equal(res.summary.blockingFindings[0].inServerClosure, false)

  // 缺少剩余风险 / accepted 但 scope 为 server-runtime → 拒绝
  const bad = clone(accepted)
  bad.records[bad.records.length - 1].remainingRisk = ''
  assert.ok(validateDispositions(bad).some(e => /remainingRisk/.test(e)))
  const badScope = clone(accepted)
  badScope.records[badScope.records.length - 1].scope = 'server-runtime'
  assert.ok(validateDispositions(badScope).some(e => /不得标记 accepted/.test(e)))
})

test('门禁阻断：锁文件与 package.json 不一致、override 未生效', () => {
  const lock = readJson('package-lock.json')
  const rootPkg = readJson('package.json')

  const badLock = clone(lock)
  badLock.packages.server.dependencies.multer = '^1.4.5-lts.1'
  const lockErrors = checkLockfileConsistency(ROOT, badLock)
  assert.ok(lockErrors.some(e => /server\/package\.json 不一致/.test(e) && /multer/.test(e)), lockErrors.join('\n'))

  const badClientLock = clone(lock)
  badClientLock.packages.client.devDependencies.vite = '^5.1.4'
  const clientErrors = checkLockfileConsistency(ROOT, badClientLock)
  assert.ok(clientErrors.some(e => /client\/package\.json 不一致/.test(e) && /vite/.test(e)), clientErrors.join('\n'))

  const badOverrides = clone(rootPkg)
  badOverrides.overrides['workbox-build'].glob = '11.1.0'
  const overrideErrors = checkOverrides(badOverrides, lock)
  assert.ok(overrideErrors.some(e => /workbox-build>glob=11\.1\.0 未在锁文件解析结果中生效/.test(e)), overrideErrors.join('\n'))

  const missingOverride = clone(rootPkg)
  missingOverride.overrides.nodemon.minimatch = '99.0.0'
  assert.ok(checkOverrides(missingOverride, lock).some(e => /nodemon>minimatch=99\.0\.0/.test(e)))

  // 缺失/重复处置记录字段
  const badDispositions = {
    schemaVersion: 1,
    records: [
      { package: 'x', range: '<=1.0.0', severity: 'high', scope: 'server-runtime', dependencyPath: [], advisoryIds: [], fixVersion: '', resolution: '', status: 'weird', remainingRisk: '' },
      { package: 'x', range: '<=1.0.0', severity: 'high', scope: 'dev-tool', dependencyPath: ['a', 'b'], advisoryIds: [], fixVersion: '>=1', resolution: 'r', status: 'fixed', remainingRisk: '无' }
    ]
  }
  const schemaErrors = validateDispositions(badDispositions)
  for (const re of [/缺少字段 fixVersion/, /缺少 dependencyPath/, /severity 无效|status 无效/, /处置记录重复/]) {
    assert.ok(schemaErrors.some(e => re.test(e)), `应包含校验错误 ${re}：${schemaErrors.join('\n')}`)
  }
})

test('门禁阻断：Dockerfile 运行阶段退回安装/复制客户端依赖或缺少 server-only 安装参数', () => {
  const lock = readJson('package-lock.json')
  const serverPkg = readJson('server/package.json')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv16-gate-'))
  try {
    const goodDockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8')
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), goodDockerfile)
    assert.deepEqual(checkDockerIsolation(tmp, lock, serverPkg), [])

    const bad1 = goodDockerfile.replace(
      'RUN npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts --no-audit --no-fund',
      'RUN npm ci --omit=dev --workspace=client --include-workspace-root=false --ignore-scripts --no-audit --no-fund'
    )
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), bad1)
    const errs1 = checkDockerIsolation(tmp, lock, serverPkg)
    assert.ok(errs1.some(e => /缺少 --workspace=server/.test(e)))
    assert.ok(errs1.some(e => /不得安装 client workspace/.test(e)))

    const bad2 = goodDockerfile.replace('COPY server/ server/', 'COPY server/ server/\nCOPY client/ client/')
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), bad2)
    assert.ok(checkDockerIsolation(tmp, lock, serverPkg).some(e => /不得复制 client 源码/.test(e)))

    const badServerPkg = clone(serverPkg)
    badServerPkg.dependencies.vue = '^3.4.0'
    assert.ok(checkDockerIsolation(tmp, lock, badServerPkg).some(e => /不得声明客户端\/构建工具链依赖 vue/.test(e)))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('门禁 CLI：正常审计文件退出码 0，合成 Critical 审计退出码 1', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv16-gate-cli-'))
  try {
    const cleanFile = path.join(tmp, 'clean.json')
    fs.writeFileSync(cleanFile, JSON.stringify(cleanAudit))
    const ok = spawnSync(process.execPath, [path.join(ROOT, 'scripts/dependency-security-gate.mjs'), '--root', ROOT, '--audit-file', cleanFile, '--json'], { encoding: 'utf8' })
    assert.equal(ok.status, 0, ok.stdout + ok.stderr)
    const parsed = JSON.parse(ok.stdout)
    assert.equal(parsed.ok, true)

    const badFile = path.join(tmp, 'bad.json')
    fs.writeFileSync(badFile, JSON.stringify(auditWith({ express: finding('express', 'critical', '<=4.18.2') })))
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'scripts/dependency-security-gate.mjs'), '--root', ROOT, '--audit-file', badFile], { encoding: 'utf8' })
    assert.equal(bad.status, 1)
    assert.match(bad.stdout, /GATE_RESULT=\{"ok":false/)
    assert.match(bad.stdout, /服务端生产依赖存在 CRITICAL 漏洞/)
    const findingLine = bad.stdout.split('\n').find(line => line.includes('AUDIT_FINDING='))
    assert.ok(findingLine, '失败的 CI 必须提供审计定位证据')
    assert.equal(JSON.parse(findingLine.split('AUDIT_FINDING=')[1]).name, 'express')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
