#!/usr/bin/env node
/**
 * 依赖安全门禁（第十六阶段）
 *
 * 检查项：
 * 1. 锁文件与 package.json 一致（root / server / client 三个 workspace，npm workspaces v3）。
 * 2. server 生产依赖闭包：禁止 Critical / High 漏洞进入运行镜像，禁止客户端/移动端工具链，
 *    且闭包内不得出现安装脚本（保证 Docker --ignore-scripts 安全）。
 * 3. 全量依赖审计：所有 Critical / High 必须在 docs/security/dependency-dispositions.json
 *    中有明确处置记录（依赖路径、影响范围、修复版本、处置方案、剩余风险）；
 *    标记为 fixed 的记录不得与当前审计结果矛盾。
 * 4. package.json overrides 必须落在锁文件中的实际解析结果上（避免只写 override 未生效）。
 * 5. Dockerfile 运行阶段必须保持 server-only 生产依赖隔离。
 *
 * 用法：
 *   node scripts/dependency-security-gate.mjs
 *   node scripts/dependency-security-gate.mjs --audit-file <npm-audit.json> --root <repo>
 *   node scripts/dependency-security-gate.mjs --json
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT = path.resolve(__dirname, '..')
const DISPOSITIONS_REL = 'docs/security/dependency-dispositions.json'
const SEVERITIES = new Set(['critical', 'high', 'moderate', 'low', 'info'])
const BLOCKING_SEVERITIES = new Set(['critical', 'high'])
const SCOPES = new Set(['server-runtime', 'client-runtime', 'client-build', 'dev-tool'])
const STATUSES = new Set(['fixed', 'mitigated', 'accepted'])
const REQUIRED_SERVER_DEPS = [
  'express', 'sql.js', 'bcryptjs', 'jsonwebtoken', 'axios', 'cors', 'dotenv', 'multer', 'node-cron'
]
const FORBIDDEN_RUNTIME_DEP = /^(vue|vant|@capacitor|@ionic|vite|vite-plugin-pwa|workbox|d3|leaflet|pinia|vue-router|@tencent-ai|typescript|playwright|unplugin|rolldown|lightningcss|@vitejs)/

export function packageNameFromKey(key) {
  const idx = key.lastIndexOf('node_modules/')
  return idx >= 0 ? key.slice(idx + 'node_modules/'.length) : key
}

export function resolveFrom(pkgs, fromKey, name) {
  if (!fromKey) {
    if (pkgs[`node_modules/${name}`]) return `node_modules/${name}`
    if (pkgs[`server/node_modules/${name}`]) return `server/node_modules/${name}`
    if (pkgs[`client/node_modules/${name}`]) return `client/node_modules/${name}`
    return null
  }
  let cur = fromKey
  while (true) {
    const candidate = cur ? `${cur}/node_modules/${name}` : `node_modules/${name}`
    if (pkgs[candidate]) return candidate
    const idx = cur.lastIndexOf('/node_modules/')
    if (idx > 0) {
      cur = cur.slice(0, idx)
    } else if (cur.startsWith('node_modules/')) {
      cur = ''
    } else if (cur === 'server' || cur === 'client') {
      return pkgs[`node_modules/${name}`] ? `node_modules/${name}` : null
    } else {
      return null
    }
  }
}

export function computeProdClosure(lock, workspaceName) {
  const pkgs = lock.packages || {}
  const workspaceEntry = pkgs[workspaceName]
  if (!workspaceEntry || !workspaceEntry.dependencies) {
    throw new Error(`锁文件缺少 workspace ${workspaceName} 的生产依赖`)
  }
  const keys = new Set()
  const queue = Object.keys(workspaceEntry.dependencies).map(name => ({ from: workspaceName, name }))
  while (queue.length) {
    const { from, name } = queue.shift()
    const key = resolveFrom(pkgs, from, name)
    if (!key || keys.has(key)) continue
    keys.add(key)
    const entry = pkgs[key]
    for (const dep of Object.keys(entry.dependencies || {})) queue.push({ from: key, name: dep })
    for (const dep of Object.keys(entry.optionalDependencies || {})) queue.push({ from: key, name: dep })
  }
  const names = new Set([...keys].map(packageNameFromKey))
  const installScriptKeys = [...keys].filter(key => pkgs[key]?.hasInstallScript)
  return { keys, names, installScriptKeys }
}

function diffSpecifiers(manifestSection, lockSection) {
  const a = manifestSection || {}
  const b = lockSection || {}
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  const diffs = []
  for (const key of [...keys].sort()) {
    if (a[key] !== b[key]) diffs.push({ name: key, manifest: a[key] ?? null, lock: b[key] ?? null })
  }
  return diffs
}

export function checkLockfileConsistency(root, lock) {
  const errors = []
  if (lock.lockfileVersion !== 3) errors.push(`lockfileVersion 必须为 3，实际 ${lock.lockfileVersion}`)
  const pkgs = lock.packages || {}
  const workspaces = [
    { name: 'root', key: '', manifestRel: 'package.json' },
    { name: 'server', key: 'server', manifestRel: 'server/package.json' },
    { name: 'client', key: 'client', manifestRel: 'client/package.json' }
  ]
  const manifests = {}
  for (const ws of workspaces) {
    const manifestPath = path.join(root, ws.manifestRel)
    if (!fs.existsSync(manifestPath)) {
      errors.push(`缺少 ${ws.manifestRel}`)
      continue
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifests[ws.name] = manifest
    const lockEntry = pkgs[ws.key]
    if (!lockEntry) {
      errors.push(`package-lock.json 缺少 workspace 条目 ${JSON.stringify(ws.key)}`)
      continue
    }
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const diffs = diffSpecifiers(manifest[section], lockEntry[section])
      for (const d of diffs) {
        errors.push(`锁文件与 ${ws.manifestRel} 不一致（${section}.${d.name}）：manifest=${d.manifest} lock=${d.lock}`)
      }
    }
    if (ws.name === 'root' && JSON.stringify(manifest.workspaces || []) !== JSON.stringify(lockEntry.workspaces || [])) {
      errors.push(`锁文件 workspaces 与 package.json 不一致：manifest=${JSON.stringify(manifest.workspaces || [])} lock=${JSON.stringify(lockEntry.workspaces || [])}`)
    }
    // 每个直接依赖都必须能在锁文件中解析到实际包
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(manifest[section] || {})) {
        const targetKey = resolveFrom(pkgs, ws.key, name)
        if (!targetKey) {
          errors.push(`${ws.manifestRel} 的直接依赖 ${name} 未在锁文件中解析`)
        } else if (!pkgs[targetKey].version) {
          errors.push(`${ws.manifestRel} 的直接依赖 ${name} 在锁文件中缺少 version`)
        }
      }
    }
  }
  // 已安装版本与锁文件一致（仅在 node_modules 存在时校验）
  const nm = path.join(root, 'node_modules')
  if (fs.existsSync(nm) && manifests.root) {
    const directNames = new Set()
    for (const ws of workspaces) {
      const m = manifests[ws.name]
      if (!m) continue
      for (const section of ['dependencies', 'devDependencies']) {
        for (const name of Object.keys(m[section] || {})) directNames.add(name)
      }
    }
    for (const name of directNames) {
      const lockKey = resolveFrom(pkgs, 'client', name) || resolveFrom(pkgs, 'server', name) || resolveFrom(pkgs, '', name)
      if (!lockKey) continue
      const installedPkg = path.join(root, lockKey, 'package.json')
      if (!fs.existsSync(installedPkg)) continue
      const installed = JSON.parse(fs.readFileSync(installedPkg, 'utf8'))
      if (installed.version !== pkgs[lockKey].version) {
        errors.push(`node_modules 实际安装版本与锁文件不一致：${name} installed=${installed.version} lock=${pkgs[lockKey].version}`)
      }
    }
  }
  return errors
}

export function collectOverrides(rootPkg) {
  const list = []
  const overrides = rootPkg.overrides || {}
  const walk = (node, parent) => {
    for (const [name, value] of Object.entries(node)) {
      if (typeof value === 'string') {
        list.push({ parent, package: name, spec: value })
      } else if (value && typeof value === 'object') {
        walk(value, parent ? `${parent}>${name}` : name)
      }
    }
  }
  walk(overrides, null)
  return list
}

export function checkOverrides(rootPkg, lock) {
  const errors = []
  const pkgs = lock.packages || {}
  for (const ov of collectOverrides(rootPkg)) {
    if (ov.parent) {
      const parents = ov.parent.split('>')
      const immediateParent = parents[parents.length - 1]
      const parentKeys = Object.keys(pkgs).filter(k => k && packageNameFromKey(k) === immediateParent)
      if (parentKeys.length === 0) {
        errors.push(`override ${ov.parent}>${ov.package}=${ov.spec} 找不到父包 ${immediateParent}`)
        continue
      }
      let satisfied = false
      for (const parentKey of parentKeys) {
        const targetKey = resolveFrom(pkgs, parentKey, ov.package)
        if (targetKey && semver.satisfies(pkgs[targetKey].version, ov.spec, { includePrerelease: true })) {
          satisfied = true
        }
      }
      if (!satisfied) {
        errors.push(`override ${ov.parent}>${ov.package}=${ov.spec} 未在锁文件解析结果中生效`)
      }
    } else {
      const targetKey = resolveFrom(pkgs, '', ov.package) || resolveFrom(pkgs, 'client', ov.package) || resolveFrom(pkgs, 'server', ov.package)
      if (!targetKey || !semver.satisfies(pkgs[targetKey].version, ov.spec, { includePrerelease: true })) {
        errors.push(`override ${ov.package}=${ov.spec} 未在锁文件解析结果中生效`)
      }
    }
  }
  return errors
}

export function checkDockerIsolation(root, lock, serverManifest) {
  const errors = []
  const dockerfilePath = path.join(root, 'Dockerfile')
  if (!fs.existsSync(dockerfilePath)) return ['缺少 Dockerfile']
  const dockerfile = fs.readFileSync(dockerfilePath, 'utf8')
  const stages = []
  let current = null
  for (const line of dockerfile.split(/\r?\n/)) {
    const m = line.match(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i)
    if (m) {
      current = { image: m[1], name: m[2] || '', lines: [] }
      stages.push(current)
    } else if (current) {
      current.lines.push(line)
    }
  }
  if (stages.length < 2) errors.push('Dockerfile 应为多阶段构建（构建阶段 + 运行阶段）')
  const runtime = stages[stages.length - 1]
  if (!runtime) return [...errors, 'Dockerfile 缺少运行阶段']
  const runs = runtime.lines.filter(l => /^RUN\s+npm ci\b/.test(l.trim()))
  if (runs.length !== 1) {
    errors.push('Dockerfile 运行阶段必须且只能有一条 npm ci 命令')
  } else {
    const cmd = runs[0].trim()
    for (const flag of ['--omit=dev', '--workspace=server', '--include-workspace-root=false', '--ignore-scripts']) {
      if (!cmd.includes(flag)) errors.push(`Dockerfile 运行阶段 npm ci 缺少 ${flag}`)
    }
    if (cmd.includes('--workspace=client')) errors.push('Dockerfile 运行阶段不得安装 client workspace')
  }
  const copies = runtime.lines.filter(l => /^COPY\s+/.test(l.trim())).map(l => l.trim())
  for (const line of copies) {
    if (/^COPY\s+client\/\s+client\/?(\s|$)/.test(line) && !line.includes('--from=')) {
      errors.push(`Dockerfile 运行阶段不得复制 client 源码：${line}`)
    }
  }
  if (!copies.some(l => /^COPY --from=\S+ \/app\/client\/dist client\/dist/.test(l))) {
    errors.push('Dockerfile 运行阶段必须仅从构建阶段复制 /app/client/dist')
  }
  if (!copies.some(l => /^COPY server\/ server\//.test(l))) errors.push('Dockerfile 运行阶段必须复制 server/')
  if (!runtime.lines.some(l => /^CMD \["node", "server\/src\/app\.js"\]/.test(l.trim()))) {
    errors.push('Dockerfile 运行阶段启动命令必须为 node server/src/app.js')
  }

  const serverDeps = Object.keys(serverManifest.dependencies || {})
  for (const name of REQUIRED_SERVER_DEPS) {
    if (!serverDeps.includes(name)) errors.push(`server/package.json 缺少运行依赖 ${name}`)
  }
  for (const name of serverDeps) {
    if (FORBIDDEN_RUNTIME_DEP.test(name)) errors.push(`server/package.json 不得声明客户端/构建工具链依赖 ${name}`)
  }
  const closure = computeProdClosure(lock, 'server')
  if (closure.keys.size < 50) errors.push(`server 生产依赖闭包解析异常（仅 ${closure.keys.size} 个包）`)
  for (const key of closure.keys) {
    const name = packageNameFromKey(key)
    if (FORBIDDEN_RUNTIME_DEP.test(name)) errors.push(`server 生产依赖闭包含客户端/构建依赖 ${key}`)
  }
  if (closure.installScriptKeys.length) {
    errors.push(`server 生产依赖闭包含安装脚本，--ignore-scripts 不安全：${closure.installScriptKeys.join(', ')}`)
  }
  if (closure.names.has('uuid')) errors.push('server 生产依赖闭包不应再包含 uuid（node-cron 4.x 已零依赖）')
  return errors
}

export function validateDispositions(dispositions) {
  const errors = []
  if (!dispositions || dispositions.schemaVersion !== 1 || !Array.isArray(dispositions.records)) {
    return ['dependency-dispositions.json 结构无效（需要 schemaVersion=1 与 records 数组）']
  }
  const seen = new Set()
  for (const [index, r] of dispositions.records.entries()) {
    const tag = `records[${index}] ${r?.package || '?'}@${r?.range || '?'}`
    if (!r || typeof r !== 'object') {
      errors.push(`${tag} 不是对象`)
      continue
    }
    for (const field of ['package', 'range', 'severity', 'scope', 'fixVersion', 'resolution', 'status', 'remainingRisk']) {
      if (typeof r[field] !== 'string' || !r[field].trim()) errors.push(`${tag} 缺少字段 ${field}`)
    }
    if (!SEVERITIES.has(r.severity)) errors.push(`${tag} severity 无效：${r.severity}`)
    if (!SCOPES.has(r.scope)) errors.push(`${tag} scope 无效：${r.scope}`)
    if (!STATUSES.has(r.status)) errors.push(`${tag} status 无效：${r.status}`)
    if (!Array.isArray(r.dependencyPath) || r.dependencyPath.length === 0) {
      errors.push(`${tag} 缺少 dependencyPath（依赖路径数组）`)
    }
    if (!Array.isArray(r.advisoryIds)) errors.push(`${tag} 缺少 advisoryIds 数组（无公告可为空数组）`)
    if (r.status === 'accepted' && BLOCKING_SEVERITIES.has(r.severity) && r.scope === 'server-runtime') {
      errors.push(`${tag} 服务端生产依赖的 Critical/High 不得标记 accepted`)
    }
    if (r.status === 'accepted' && (!r.remainingRisk || r.remainingRisk.trim().length < 4)) {
      errors.push(`${tag} accepted 记录必须写明 remainingRisk`)
    }
    const key = `${r.package}@${r.range}`
    if (seen.has(key)) errors.push(`${tag} 处置记录重复`)
    seen.add(key)
  }
  return errors
}

export function evaluateAudit({ audit, lock, dispositions, rootPkg }) {
  const errors = []
  const warnings = []
  if (!audit || typeof audit !== 'object' || !audit.vulnerabilities) {
    return { errors: ['审计结果格式无效'], warnings, summary: null }
  }
  errors.push(...validateDispositions(dispositions))
  const records = dispositions?.records || []
  const closure = computeProdClosure(lock, 'server')
  const blockingFindings = []
  const auditFindings = []
  const matchedRecords = new Set()

  for (const [name, v] of Object.entries(audit.vulnerabilities)) {
    const isBlocking = BLOCKING_SEVERITIES.has(v.severity)
    const matches = records.filter(r => r.package === name && r.range === v.range)
    for (const m of matches) matchedRecords.add(`${m.package}@${m.range}`)
    const nodes = Array.isArray(v.nodes) ? v.nodes : []
    const inServerClosure = nodes.some(n => closure.keys.has(n)) || closure.names.has(name)

    // Keep current audit evidence separate from disposition decisions. Include transitive
    // package names and advisory identifiers (not registry URLs/config or raw audit payload).
    const via = Array.isArray(v.via) ? v.via.map(item => {
      if (typeof item === 'string') return { dependency: item }
      if (!item || typeof item !== 'object') return { advisory: 'unknown' }
      const advisory = typeof item.url === 'string'
        ? item.url.match(/(?:GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CVE-\d{4}-\d+)/i)?.[0]
        : undefined
      return {
        advisory: advisory || (Number.isSafeInteger(item.source) ? String(item.source) : 'unknown'),
        dependency: typeof item.name === 'string' ? item.name : undefined,
        severity: typeof item.severity === 'string' ? item.severity : undefined,
        range: typeof item.range === 'string' ? item.range : undefined
      }
    }) : []
    const fixAvailable = typeof v.fixAvailable === 'boolean' ? v.fixAvailable :
      v.fixAvailable && typeof v.fixAvailable === 'object' ? {
        name: typeof v.fixAvailable.name === 'string' ? v.fixAvailable.name : undefined,
        version: typeof v.fixAvailable.version === 'string' ? v.fixAvailable.version : undefined,
        isSemVerMajor: v.fixAvailable.isSemVerMajor === true
      } : null
    auditFindings.push({ name, severity: v.severity, range: v.range, inServerClosure, via, fixAvailable })

    if (isBlocking) {
      blockingFindings.push({ name, severity: v.severity, range: v.range, inServerClosure })
      if (matches.length === 0) {
        errors.push(`未登记的 ${v.severity.toUpperCase()} 漏洞：${name}（range=${v.range}）缺少处置记录`)
      } else if (!matches.some(m => m.status === 'accepted')) {
        errors.push(`${v.severity.toUpperCase()} 漏洞仍存在于当前依赖树且处置记录非 accepted：${name}（range=${v.range}，status=${matches.map(m => m.status).join('/')}）`)
      } else if (inServerClosure) {
        errors.push(`禁止在服务端生产依赖中接受 ${v.severity.toUpperCase()} 漏洞：${name}（range=${v.range}）`)
      }
    }
    if (inServerClosure && isBlocking) {
      errors.push(`服务端生产依赖存在 ${v.severity.toUpperCase()} 漏洞：${name}（range=${v.range}）`)
    } else if (inServerClosure && v.severity === 'moderate') {
      warnings.push(`服务端生产依赖存在 Moderate 漏洞：${name}（range=${v.range}），需在处置记录中跟踪`)
    }
    for (const m of matches) {
      if (m.status === 'fixed') {
        errors.push(`处置记录标记 fixed 但当前审计仍报告：${name}（range=${v.range}）`)
      }
    }
  }

  // overrides / lock 一致性 / Docker 隔离
  if (rootPkg) errors.push(...checkOverrides(rootPkg, lock))

  const counts = audit.metadata?.vulnerabilities || { critical: 0, high: 0, moderate: 0, low: 0, info: 0, total: 0 }
  const summary = {
    auditCounts: counts,
    serverProdClosure: {
      packages: closure.keys.size,
      installScripts: closure.installScriptKeys.length,
      criticalInClosure: blockingFindings.filter(f => f.inServerClosure && f.severity === 'critical').length,
      highInClosure: blockingFindings.filter(f => f.inServerClosure && f.severity === 'high').length
    },
    blockingFindings,
    auditFindings,
    dispositionRecords: records.length,
    dispositionStatus: {
      fixed: records.filter(r => r.status === 'fixed').length,
      mitigated: records.filter(r => r.status === 'mitigated').length,
      accepted: records.filter(r => r.status === 'accepted').length
    },
    matchedCurrentRecords: [...matchedRecords].sort()
  }
  return { errors, warnings, summary }
}

export function runNpmAudit(root) {
  // 以整条命令字符串交给 shell，避免 args + shell 组合的 Node DEP0190 警告
  const res = spawnSync('npm audit --json --no-fund', {
    cwd: root,
    encoding: 'utf8',
    shell: true,
    maxBuffer: 64 * 1024 * 1024
  })
  const text = (res.stdout || '').trim()
  if (!text) {
    throw new Error(`npm audit 无输出（exit=${res.status}）：${(res.stderr || '').slice(0, 300)}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`npm audit 输出不是有效 JSON（exit=${res.status}）：${text.slice(0, 300)}`)
  }
}

export function runGate({ root = DEFAULT_ROOT, audit = null } = {}) {
  const auditData = audit || runNpmAudit(root)
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const serverPkg = JSON.parse(fs.readFileSync(path.join(root, 'server/package.json'), 'utf8'))
  const dispositionsPath = path.join(root, DISPOSITIONS_REL)
  let dispositions = null
  const errors = []
  if (!fs.existsSync(dispositionsPath)) {
    errors.push(`缺少处置记录文件 ${DISPOSITIONS_REL}`)
  } else {
    try {
      dispositions = JSON.parse(fs.readFileSync(dispositionsPath, 'utf8'))
    } catch (e) {
      errors.push(`处置记录文件不是有效 JSON：${e.message}`)
    }
  }
  errors.push(...checkLockfileConsistency(root, lock))
  errors.push(...checkDockerIsolation(root, lock, serverPkg))
  const evalResult = evaluateAudit({ audit: auditData, lock, dispositions: dispositions || { schemaVersion: 1, records: [] }, rootPkg })
  errors.push(...evalResult.errors)
  const warnings = [...evalResult.warnings]
  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    warnings: [...new Set(warnings)],
    summary: evalResult.summary
  }
}

function main() {
  const args = process.argv.slice(2)
  let root = DEFAULT_ROOT
  let auditFile = null
  let jsonOnly = false
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--root') root = path.resolve(args[++i])
    else if (args[i] === '--audit-file') auditFile = path.resolve(args[++i])
    else if (args[i] === '--json') jsonOnly = true
  }
  let audit = null
  if (auditFile) {
    audit = JSON.parse(fs.readFileSync(auditFile, 'utf8'))
  }
  const result = runGate({ root, audit })
  if (jsonOnly) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log('[dependency-security-gate] 依赖安全门禁检查')
    if (result.summary) {
      const c = result.summary.auditCounts
      console.log(`  npm audit（全部依赖）：critical=${c.critical ?? 0} high=${c.high ?? 0} moderate=${c.moderate ?? 0} low=${c.low ?? 0} total=${c.total ?? 0}`)
      console.log(`  server 生产依赖闭包：packages=${result.summary.serverProdClosure.packages} installScripts=${result.summary.serverProdClosure.installScripts} critical=${result.summary.serverProdClosure.criticalInClosure} high=${result.summary.serverProdClosure.highInClosure}`)
      console.log(`  处置记录：total=${result.summary.dispositionRecords} fixed=${result.summary.dispositionStatus.fixed} mitigated=${result.summary.dispositionStatus.mitigated} accepted=${result.summary.dispositionStatus.accepted}`)
    }
    for (const finding of result.summary?.auditFindings || []) console.log(`  AUDIT_FINDING=${JSON.stringify(finding)}`)
    for (const w of result.warnings) console.log(`  [WARN] ${w}`)
    for (const e of result.errors) console.log(`  [FAIL] ${e}`)
    console.log(`GATE_RESULT=${JSON.stringify({ ok: result.ok, errors: result.errors.length, warnings: result.warnings.length })}`)
  }
  if (!result.ok) process.exit(1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main()
  } catch (err) {
    console.error(`[dependency-security-gate] 执行失败：${err.message}`)
    process.exit(1)
  }
}
