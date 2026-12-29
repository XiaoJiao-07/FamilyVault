// 第四十六阶段：SQLite/sql.js 单实例进程级互斥锁测试
//
// 覆盖两类：
// 1. 单元级（当前进程 + 注入 fs/probe/时间）：锁记录校验、属主存活判定（/proc starttime、boot_id、僵尸态、
//    PID 复用、非 Linux fail-closed）、共享文件系统拒绝（NFS/SMB/CIFS/FUSE 等）、锁路径被篡改/损坏/权限异常
//    拒绝启动、外来复制锁清理、陈旧锁安全接管与宽限期、心跳刷新、写前复核/释放失败不伪报成功、
//    preflight 预检与 FAMILYVAULT_DISABLE_INSTANCE_LOCK 开关不存在；
// 2. 真实多进程（spawn 子进程 + 真实临时数据目录 + 真实数据库初始化/落盘）：
//    T1 两进程同时启动仅一个成功；T2 持锁时第二个启动失败；T3 正常退出后第二个可启动；
//    T4 SIGKILL 强制终止后陈旧锁安全恢复；T5 跨主机陈旧锁不被错误进程接管；
//    T6 篡改/替换锁路径拒绝启动；T7 锁释放失败不伪报成功且主进程优雅关闭以非零码退出；
//    T8 并发写入不丢数据；T9 真实主进程优雅关闭（SIGTERM 处理器）释放锁；
//    T10 锁宽限期内不抢先接管、过期后接管；T11 live 持锁进程不被第二个进程夺锁；
//    T12 心跳持续刷新（子进程存活期间 owner.json 心跳递增）。
//
// 所有读写仅在系统临时目录，不触碰生产数据。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  INSTANCE_LOCK_DIR_NAME,
  INSTANCE_LOCK_OWNER_FILE,
  INSTANCE_LOCK_KIND,
  INSTANCE_LOCK_SCHEMA,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_STALE_GRACE_MS,
  LOCK_ERROR_CODES,
  InstanceLockError,
  isUnsupportedSharedFilesystemType,
  parseProcMounts,
  findMountForPath,
  probeDataDirFilesystem,
  parseProcStat,
  defaultProbeProcessIdentity,
  evaluateOwnerLiveness,
  validateOwnerRecord,
  lockPermissionProblem,
  inspectExistingLock,
  acquireInstanceLock,
  verifyInstanceLockHeld,
  releaseInstanceLock,
  resetInstanceLockRegistryForTests,
  preflightInstanceLockEnvironment
} from '../src/utils/singleInstanceLock.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DB_MODULE_URL = pathToFileURL(path.join(__dirname, '../src/models/database.js')).href
const APP_MODULE_URL = pathToFileURL(path.join(__dirname, '../src/app.js')).href
const IS_WINDOWS = process.platform === 'win32'

function makeTempDir(prefix = 'fv-lock-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function safeRm(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }) } catch { /* ignore */ }
}

function lockPaths(dataDir) {
  const lockDir = path.join(dataDir, INSTANCE_LOCK_DIR_NAME)
  return { lockDir, ownerPath: path.join(lockDir, INSTANCE_LOCK_OWNER_FILE) }
}

function makeOwnerRecord(dataDir, overrides = {}) {
  const now = Date.now()
  const databasePath = path.join(dataDir, 'database.sqlite')
  return {
    kind: INSTANCE_LOCK_KIND,
    schema: INSTANCE_LOCK_SCHEMA,
    pid: 2147483646,
    hostname: os.hostname(),
    platform: process.platform,
    dataDir: path.resolve(dataDir),
    databasePath,
    nonce: crypto.randomBytes(16).toString('hex'),
    acquiredAt: new Date(now - 60000).toISOString(),
    acquiredAtMs: now - 60000,
    heartbeatAtMs: now - 60000,
    heartbeatSeq: 1,
    processStartTicks: null,
    bootId: null,
    processStartMs: now - 60000,
    identityMethod: 'test',
    appVersion: '1.0.0',
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    filesystem: { type: 'local-test', mountPoint: null, supported: true, verified: true, reason: null },
    ...overrides
  }
}

function writeRawLock(dataDir, record, { mode = 0o600 } = {}) {
  const { lockDir, ownerPath } = lockPaths(dataDir)
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(lockDir, 0o700) } catch { /* Windows 上 chmod 语义有限 */ }
  if (typeof record === 'string' || Buffer.isBuffer(record)) {
    fs.writeFileSync(ownerPath, record, { mode })
  } else {
    fs.writeFileSync(ownerPath, JSON.stringify(record), { mode })
  }
  try { fs.chmodSync(ownerPath, mode) } catch { /* ignore */ }
  return { lockDir, ownerPath }
}

function readOwner(dataDir) {
  return JSON.parse(fs.readFileSync(lockPaths(dataDir).ownerPath, 'utf8'))
}

test.afterEach(() => {
  resetInstanceLockRegistryForTests()
})

// ============================================================================
// 一、单元测试：解析 / 存活判定 / 文件系统探测 / 锁记录校验
// ============================================================================

test('parseProcStat：正确解析含空格/括号 comm 的 /proc/<pid>/stat，取 state 与第 22 字段 starttime', () => {
  const fields = ['S', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '18', '987654']
  const line = `4321 (node (worker)) ${fields.join(' ')}`
  const parsed = parseProcStat(line)
  assert.deepEqual(parsed, { state: 'S', startTicks: '987654' })
  assert.equal(parseProcStat('not a stat line'), null)
  assert.equal(parseProcStat('1 (x) S 1 2 3'), null, '字段不足必须返回 null（fail-closed）')
})

test('evaluateOwnerLiveness：/proc 身份一致→存活；启动时刻不同→PID 复用；僵尸态/boot 变化/进程不存在→死亡；无法核实→fail-closed', () => {
  const base = {
    pid: 4242,
    hostname: 'host-a',
    platform: 'linux',
    bootId: 'boot-1',
    processStartTicks: '111'
  }
  const opts = (probe, boot = 'boot-1') => ({
    platform: 'linux',
    hostname: 'host-a',
    probeProcessIdentity: () => probe,
    readFileSync: (p) => (String(p).includes('boot_id') ? boot : '')
  })
  assert.equal(evaluateOwnerLiveness(base, opts({ method: 'procfs', exists: true, state: 'S', startTicks: '111' })).reason, 'identity-match')
  assert.equal(evaluateOwnerLiveness(base, opts({ method: 'procfs', exists: true, state: 'S', startTicks: '111' })).alive, true)

  const reused = evaluateOwnerLiveness(base, opts({ method: 'procfs', exists: true, state: 'S', startTicks: '222' }))
  assert.equal(reused.alive, false)
  assert.equal(reused.reason, 'pid-reused')

  const zombie = evaluateOwnerLiveness(base, opts({ method: 'procfs', exists: true, state: 'Z', startTicks: '111' }))
  assert.equal(zombie.alive, false)
  assert.equal(zombie.reason, 'zombie-or-dead')

  const bootChanged = evaluateOwnerLiveness(base, opts({ method: 'procfs', exists: true, state: 'S', startTicks: '111' }, 'boot-2'))
  assert.equal(bootChanged.alive, false)
  assert.equal(bootChanged.reason, 'boot-changed')

  const gone = evaluateOwnerLiveness(base, opts({ method: 'procfs', exists: false }))
  assert.equal(gone.alive, false)
  assert.equal(gone.reason, 'process-not-found')

  const noTicks = evaluateOwnerLiveness({ ...base, processStartTicks: null }, opts({ method: 'procfs', exists: true, state: 'S', startTicks: '111' }))
  assert.equal(noTicks.alive, true, '缺少启动时刻无法证明死亡，必须按仍占用处理')
  assert.equal(noTicks.reason, 'identity-unverified')

  const otherHost = evaluateOwnerLiveness(base, {
    platform: 'linux',
    hostname: 'host-b',
    probeProcessIdentity: () => ({ method: 'procfs', exists: false })
  })
  assert.equal(otherHost.alive, true)
  assert.equal(otherHost.reason, 'other-host')
})

test('evaluateOwnerLiveness：非 Linux 平台按 fail-closed 处理；kill(0) 探测仅在明确 ESRCH 时判定死亡；显式 sameProcess=false 识别 PID 复用', () => {
  const rec = { pid: 5555, hostname: 'win-a', platform: 'win32' }
  const winAlive = evaluateOwnerLiveness(rec, {
    platform: 'win32',
    hostname: 'win-a',
    probeProcessIdentity: () => ({ method: 'unsupported', exists: null }),
    pidProbe: () => ({ exists: true })
  })
  assert.equal(winAlive.alive, true)
  assert.equal(winAlive.reason, 'identity-unverified')

  const winUnknown = evaluateOwnerLiveness(rec, {
    platform: 'win32',
    hostname: 'win-a',
    probeProcessIdentity: () => ({ method: 'unsupported', exists: null }),
    pidProbe: () => ({ exists: null, error: 'EACCES' })
  })
  assert.equal(winUnknown.alive, true)
  assert.equal(winUnknown.reason, 'liveness-unknown')

  const winGone = evaluateOwnerLiveness(rec, {
    platform: 'win32',
    hostname: 'win-a',
    probeProcessIdentity: () => ({ method: 'unsupported', exists: null }),
    pidProbe: () => ({ exists: false })
  })
  assert.equal(winGone.alive, false)
  assert.equal(winGone.reason, 'process-not-found')

  const reused = evaluateOwnerLiveness(rec, {
    platform: 'win32',
    hostname: 'win-a',
    probeProcessIdentity: () => ({ method: 'probe', exists: true, sameProcess: false })
  })
  assert.equal(reused.alive, false)
  assert.equal(reused.reason, 'pid-reused')
})

test('defaultProbeProcessIdentity：当前进程在 Linux 可读 /proc/self/stat，非 Linux 返回 unsupported；非法 pid 返回 invalid-pid', () => {
  if (process.platform === 'linux') {
    const self = defaultProbeProcessIdentity(process.pid, { platform: 'linux' })
    assert.equal(self.method, 'procfs')
    assert.equal(self.exists, true)
    assert.match(String(self.startTicks), /^\d+$/)
  } else {
    const self = defaultProbeProcessIdentity(process.pid)
    assert.equal(self.method, 'unsupported')
    assert.equal(self.exists, null)
  }
  assert.equal(defaultProbeProcessIdentity(0).method, 'invalid-pid')
})

test('共享文件系统探测：parseProcMounts/findMountForPath 最长挂载匹配；NFS/SMB/CIFS/FUSE 明确拒绝；ext4 已验证；挂载表不可读/非 Linux 标记 unverified', () => {
  assert.equal(isUnsupportedSharedFilesystemType('nfs'), true)
  assert.equal(isUnsupportedSharedFilesystemType('NFS4'), true)
  assert.equal(isUnsupportedSharedFilesystemType('cifs'), true)
  assert.equal(isUnsupportedSharedFilesystemType('fuse.sshfs'), true)
  assert.equal(isUnsupportedSharedFilesystemType('fuse.custom'), true)
  assert.equal(isUnsupportedSharedFilesystemType('ext4'), false)
  assert.equal(isUnsupportedSharedFilesystemType('overlay'), false)

  const mountsText = [
    '/dev/sda1 / ext4 rw,relatime 0 0',
    '/dev/sdb1 /mnt/data ext4 rw 0 0',
    'server:/export /mnt/data/share nfs4 rw 0 0',
    '//server/share /mnt/smb cifs rw 0 0',
    'sshfs#u@h:/ /mnt/my\\040fuse fuse.sshfs rw 0 0'
  ].join('\n')
  const mounts = parseProcMounts(mountsText)
  assert.equal(mounts.length, 5)
  assert.equal(findMountForPath(mounts, '/mnt/data/share/x').mountPoint, '/mnt/data/share')
  assert.equal(findMountForPath(mounts, '/mnt/data/other').mountPoint, '/mnt/data')
  assert.equal(findMountForPath(mounts, '/mnt/my fuse/a').mountPoint, '/mnt/my fuse')

  const readFileSync = () => mountsText
  const nfs = probeDataDirFilesystem('/mnt/data/share', { platform: 'linux', readFileSync })
  assert.equal(nfs.supported, false)
  assert.equal(nfs.type, 'nfs4')
  assert.equal(nfs.verified, true)
  const smb = probeDataDirFilesystem('/mnt/smb', { platform: 'linux', readFileSync })
  assert.equal(smb.supported, false)
  const ext4 = probeDataDirFilesystem('/mnt/data/uploads', { platform: 'linux', readFileSync })
  assert.equal(ext4.supported, true)
  assert.equal(ext4.verified, true)
  assert.equal(ext4.type, 'ext4')

  const unreadable = probeDataDirFilesystem('/mnt/data', { platform: 'linux', readFileSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) } })
  assert.equal(unreadable.supported, true)
  assert.equal(unreadable.verified, false)
  assert.equal(unreadable.reason, 'mount-table-unreadable')

  const win = probeDataDirFilesystem('C:\\data', { platform: 'win32', readFileSync })
  assert.equal(win.supported, true)
  assert.equal(win.verified, false)
  assert.equal(win.type, 'unverified')
})

test('validateOwnerRecord：完整记录通过；缺字段/类型错误/心跳早于获取时间均拒绝', () => {
  const dir = makeTempDir()
  try {
    const rec = makeOwnerRecord(dir)
    assert.deepEqual(validateOwnerRecord(rec), { ok: true, errors: [] })
    assert.equal(validateOwnerRecord(null).ok, false)
    assert.equal(validateOwnerRecord({ ...rec, nonce: 'xyz' }).ok, false)
    assert.equal(validateOwnerRecord({ ...rec, pid: 0 }).ok, false)
    assert.equal(validateOwnerRecord({ ...rec, heartbeatAtMs: rec.acquiredAtMs - 1 }).ok, false)
    assert.equal(validateOwnerRecord({ ...rec, kind: 'other' }).ok, false)
    const missing = { ...rec }
    delete missing.dataDir
    assert.equal(validateOwnerRecord(missing).ok, false)
  } finally {
    safeRm(dir)
  }
})

// ============================================================================
// 二、单元测试：获取 / 校验 / 释放 / 篡改拒绝 / 陈旧接管
// ============================================================================

test('锁获取与正常释放：owner.json 字段完整、心跳递增、释放后目录移除且重复释放不伪报新释放', async () => {
  const dir = makeTempDir()
  try {
    const dbPath = path.join(dir, 'database.sqlite')
    const handle = await acquireInstanceLock({ databasePath: dbPath, env: {}, appVersion: 'test-1', heartbeatIntervalMs: 20, staleGraceMs: 100 })
    try {
      const { lockDir, ownerPath } = lockPaths(dir)
      assert.equal(handle.lockDir, lockDir)
      assert.equal(fs.statSync(lockDir).isDirectory(), true)
      const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'))
      assert.equal(owner.pid, process.pid)
      assert.equal(owner.hostname, os.hostname())
      assert.equal(owner.kind, INSTANCE_LOCK_KIND)
      assert.equal(owner.schema, INSTANCE_LOCK_SCHEMA)
      assert.match(owner.nonce, /^[a-f0-9]{32}$/)
      assert.equal(owner.appVersion, 'test-1')
      assert.equal(owner.databasePath, path.resolve(dbPath))
      assert.equal(owner.dataDir, path.resolve(dir))
      assert.equal(owner.filesystem.supported, true)
      const v1 = verifyInstanceLockHeld(handle)
      assert.equal(v1.ok, true)
      await new Promise(r => setTimeout(r, 90))
      const owner2 = JSON.parse(fs.readFileSync(ownerPath, 'utf8'))
      assert.ok(owner2.heartbeatSeq >= 1, '心跳必须更新 owner.json')
      assert.ok(owner2.heartbeatAtMs >= owner.heartbeatAtMs)
      assert.equal(handle.managedByDatabase, false)
    } finally {
      const rel = releaseInstanceLock(handle, { silent: true })
      assert.equal(rel.ok, true)
      assert.equal(handle.released, true)
      assert.equal(fs.existsSync(handle.lockDir), false, '释放后锁目录必须已移除')
    }
    const again = releaseInstanceLock(handle, { silent: true })
    assert.equal(again.ok, true)
    assert.equal(again.alreadyReleased, true)
  } finally {
    safeRm(dir)
  }
})

test('同一进程重复获取同一锁路径：第二次被拒绝（不覆盖现有 owner.json）', async () => {
  const dir = makeTempDir()
  let handle = null
  try {
    const dbPath = path.join(dir, 'database.sqlite')
    handle = await acquireInstanceLock({ databasePath: dbPath, env: {}, heartbeatIntervalMs: 30, staleGraceMs: 100 })
    const before = fs.readFileSync(lockPaths(dir).ownerPath, 'utf8')
    await assert.rejects(
      acquireInstanceLock({ databasePath: dbPath, env: {}, heartbeatIntervalMs: 30, staleGraceMs: 100 }),
      (err) => err instanceof InstanceLockError && [LOCK_ERROR_CODES.LOCK_HELD, LOCK_ERROR_CODES.LOCK_HELD_UNVERIFIED].includes(err.code)
    )
    assert.equal(readOwner(dir).nonce, JSON.parse(before).nonce)
  } finally {
    if (handle) releaseInstanceLock(handle, { silent: true })
    safeRm(dir)
  }
})

test('verifyInstanceLockHeld：锁目录被删除→LOCK_MISSING；owner.json 被替换/篡改→LOCK_NOT_OWNED；路径被替换为文件→LOCK_NOT_OWNED', async () => {
  const dir = makeTempDir()
  let handle = null
  try {
    handle = await acquireInstanceLock({ databasePath: path.join(dir, 'database.sqlite'), env: {}, heartbeatIntervalMs: 20, staleGraceMs: 100 })
    const { lockDir, ownerPath } = lockPaths(dir)
    const saved = fs.readFileSync(ownerPath, 'utf8')
    const owner = JSON.parse(saved)
    fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, nonce: '0'.repeat(32) }))
    const replaced = verifyInstanceLockHeld(handle)
    assert.equal(replaced.ok, false)
    assert.equal(replaced.code, LOCK_ERROR_CODES.LOCK_NOT_OWNED)
    fs.writeFileSync(ownerPath, saved)
    assert.equal(verifyInstanceLockHeld(handle).ok, true)

    // 路径被替换为非目录
    const backup = `${dir}/lock-backup`
    fs.renameSync(lockDir, backup)
    fs.writeFileSync(lockDir, 'not a directory')
    const replacedDir = verifyInstanceLockHeld(handle)
    assert.equal(replacedDir.ok, false)
    assert.equal(replacedDir.code, LOCK_ERROR_CODES.LOCK_NOT_OWNED)
    fs.unlinkSync(lockDir)
    fs.renameSync(backup, lockDir)

    fs.rmSync(lockDir, { recursive: true, force: true })
    const missing = verifyInstanceLockHeld(handle)
    assert.equal(missing.ok, false)
    assert.equal(missing.code, LOCK_ERROR_CODES.LOCK_MISSING)
  } finally {
    if (handle) releaseInstanceLock(handle, { silent: true })
    safeRm(dir)
  }
})

test('释放失败不伪报成功：rmSync 抛错→返回 LOCK_RELEASE_FAILED 并记录 lock_release_failed，句柄保持未释放；锁被替换时拒绝删除他人锁', async () => {
  const dir = makeTempDir()
  let handle = null
  try {
    handle = await acquireInstanceLock({ databasePath: path.join(dir, 'database.sqlite'), env: {}, heartbeatIntervalMs: 1000, staleGraceMs: 100 })
    const { lockDir } = lockPaths(dir)
    const errors = []
    const logger = { log() {}, warn() {}, error: (line) => errors.push(String(line)) }
    const realFs = handle.fsImpl
    const failingFs = {
      ...realFs,
      rmSync(target, ...rest) {
        if (String(target).includes(INSTANCE_LOCK_DIR_NAME)) {
          throw Object.assign(new Error('simulated EPERM removing instance lock'), { code: 'EPERM' })
        }
        return realFs.rmSync(target, ...rest)
      }
    }
    handle.fsImpl = failingFs
    const failed = releaseInstanceLock(handle, { logger })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, LOCK_ERROR_CODES.LOCK_RELEASE_FAILED)
    assert.equal(handle.released, false)
    assert.equal(fs.existsSync(lockDir), true, '删除失败时锁目录必须保留（不伪报成功）')
    assert.ok(errors.some(e => e.includes('"event":"lock_release_failed"')), '必须记录 lock_release_failed 错误日志')
    assert.ok(handle.releaseFailure && handle.releaseFailure.ok === false)

    // 恢复真实 fs 后释放成功
    handle.fsImpl = realFs
    const ok = releaseInstanceLock(handle, { logger })
    assert.equal(ok.ok, true)
    assert.equal(fs.existsSync(lockDir), false)

    // 锁被其他属主替换：必须拒绝删除（不删除他人锁目录）
    handle = await acquireInstanceLock({ databasePath: path.join(dir, 'database.sqlite'), env: {}, heartbeatIntervalMs: 1000, staleGraceMs: 100 })
    const cur = readOwner(dir)
    fs.writeFileSync(lockPaths(dir).ownerPath, JSON.stringify({ ...cur, nonce: 'f'.repeat(32), pid: cur.pid + 1 }))
    const foreign = releaseInstanceLock(handle, { logger: { log() {}, warn() {}, error() {} } })
    assert.equal(foreign.ok, false)
    assert.equal(foreign.code, LOCK_ERROR_CODES.LOCK_NOT_OWNED)
    assert.equal(fs.existsSync(lockDir), true, '不得删除已被替换的锁目录')
  } finally {
    if (handle) { handle.fsImpl = fs; releaseInstanceLock(handle, { silent: true }) }
    safeRm(dir)
  }
})

test('篡改/损坏锁路径拒绝启动：普通文件/符号链接/owner.json 缺失/JSON 损坏/字段不全/非普通文件/POSIX 权限异常', async (t) => {
  const expectCode = async (dir, code) => {
    await assert.rejects(
      acquireInstanceLock({ databasePath: path.join(dir, 'database.sqlite'), env: {}, heartbeatIntervalMs: 50, staleGraceMs: 100 }),
      (err) => {
        assert.ok(err instanceof InstanceLockError, `expect InstanceLockError got ${err}`)
        assert.equal(err.code, code)
        return true
      }
    )
  }
  const cases = []

  // 1. 锁路径为普通文件
  {
    const dir = makeTempDir()
    cases.push(dir)
    fs.writeFileSync(path.join(dir, INSTANCE_LOCK_DIR_NAME), 'tampered')
    await expectCode(dir, LOCK_ERROR_CODES.LOCK_PATH_INVALID)
  }
  // 2. 锁目录缺 owner.json
  {
    const dir = makeTempDir()
    cases.push(dir)
    fs.mkdirSync(path.join(dir, INSTANCE_LOCK_DIR_NAME), { mode: 0o700 })
    try { fs.chmodSync(path.join(dir, INSTANCE_LOCK_DIR_NAME), 0o700) } catch { /* ignore */ }
    await expectCode(dir, LOCK_ERROR_CODES.LOCK_OWNER_MISSING)
  }
  // 3. owner.json JSON 损坏
  {
    const dir = makeTempDir()
    cases.push(dir)
    writeRawLock(dir, '{not valid json')
    await expectCode(dir, LOCK_ERROR_CODES.LOCK_OWNER_CORRUPT)
  }
  // 4. owner.json 字段不全
  {
    const dir = makeTempDir()
    cases.push(dir)
    const rec = makeOwnerRecord(dir)
    delete rec.nonce
    writeRawLock(dir, rec)
    await expectCode(dir, LOCK_ERROR_CODES.LOCK_OWNER_CORRUPT)
  }
  // 5. owner.json 为符号链接（仅支持创建符号链接的平台）
  {
    const dir = makeTempDir()
    cases.push(dir)
    const { lockDir, ownerPath } = lockPaths(dir)
    fs.mkdirSync(lockDir, { mode: 0o700 })
    try { fs.chmodSync(lockDir, 0o700) } catch { /* ignore */ }
    const target = path.join(dir, 'outside.json')
    fs.writeFileSync(target, JSON.stringify(makeOwnerRecord(dir)))
    try {
      fs.symlinkSync(target, ownerPath)
      await expectCode(dir, LOCK_ERROR_CODES.LOCK_OWNER_CORRUPT)
    } catch (error) {
      if (!IS_WINDOWS) throw error
      t.diagnostic(`Windows 无权限创建符号链接，跳过 owner.json 符号链接用例：${error.code}`)
    }
  }
  // 6. POSIX 权限位过宽（0644）
  if (!IS_WINDOWS) {
    const dir = makeTempDir()
    cases.push(dir)
    writeRawLock(dir, makeOwnerRecord(dir), { mode: 0o644 })
    await expectCode(dir, LOCK_ERROR_CODES.LOCK_INSECURE_PERMISSIONS)
  }
  // 7. 锁目录权限过宽（0755）
  if (!IS_WINDOWS) {
    const dir = makeTempDir()
    cases.push(dir)
    const { lockDir, ownerPath } = lockPaths(dir)
    fs.mkdirSync(lockDir, { mode: 0o755 })
    fs.chmodSync(lockDir, 0o755)
    fs.writeFileSync(ownerPath, JSON.stringify(makeOwnerRecord(dir)), { mode: 0o600 })
    fs.chmodSync(ownerPath, 0o600)
    await expectCode(dir, LOCK_ERROR_CODES.LOCK_INSECURE_PERMISSIONS)
  }

  for (const dir of cases) safeRm(dir)
})

test('lockPermissionProblem：POSIX 锁权限必须恰好为 0600/0700，不得缺少属主权限或向组/其他用户开放（Linux CI 回归）', () => {
  // 正常值
  assert.equal(lockPermissionProblem(0o100600, false), null, 'owner.json 0600（含 S_IFREG）必须通过')
  assert.equal(lockPermissionProblem(0o040700, true), null, '锁目录 0700（含 S_IFDIR）必须通过')
  // 开放组/其他用户位：Linux 上曾因只检查 required 位被置位而漏判 0644/0755，导致拒绝启动测试失败
  for (const [mode, isDir] of [[0o100644, false], [0o100666, false], [0o100604, false], [0o040755, true], [0o040777, true], [0o040701, true]]) {
    const problem = lockPermissionProblem(mode, isDir)
    assert.ok(problem, `mode 0${(mode & 0o777).toString(8)} isDir=${isDir} 必须被判为不安全`)
    assert.equal(problem.actual, mode & 0o777)
    assert.equal(problem.required, isDir ? 0o700 : 0o600)
  }
  // 缺少属主权限位
  assert.ok(lockPermissionProblem(0o100400, false), '0400 owner.json 缺少写位必须拒绝')
  assert.ok(lockPermissionProblem(0o040500, true), '0500 锁目录缺少写位必须拒绝')
  // 非数值 mode（Windows 语义）不误报
  assert.equal(lockPermissionProblem(undefined, false), null)
})

test('锁记录 dataDir 指向不同物理目录（复制/恢复残留）：隔离清理外来锁后重新获取，原目录锁不受影响', async () => {
  const dirA = makeTempDir('fv-lock-a-')
  const dirB = makeTempDir('fv-lock-b-')
  let handleA = null
  let handleB = null
  try {
    handleA = await acquireInstanceLock({ databasePath: path.join(dirA, 'database.sqlite'), env: {}, heartbeatIntervalMs: 500, staleGraceMs: 100 })
    // 模拟把 dirA（含锁目录）复制到 dirB
    fs.cpSync(lockPaths(dirA).lockDir, lockPaths(dirB).lockDir, { recursive: true })
    assert.equal(readOwner(dirB).dataDir, path.resolve(dirA))
    handleB = await acquireInstanceLock({ databasePath: path.join(dirB, 'database.sqlite'), env: {}, heartbeatIntervalMs: 500, staleGraceMs: 100 })
    assert.equal(readOwner(dirB).pid, process.pid)
    assert.notEqual(readOwner(dirB).nonce, handleA.record.nonce, '新锁必须是新的 nonce')
    assert.equal(readOwner(dirB).dataDir, path.resolve(dirB))
    assert.equal(handleB.foreignLockCleanups.length, 1)
    assert.equal(handleB.foreignLockCleanups[0].previousDataDir, path.resolve(dirA))
    assert.equal(handleB.foreignLockCleanups[0].cleanup, 'removed')
    // 原目录 A 的锁必须仍然有效
    assert.equal(verifyInstanceLockHeld(handleA).ok, true)
    assert.equal(readOwner(dirA).nonce, handleA.record.nonce)
  } finally {
    if (handleB) releaseInstanceLock(handleB, { silent: true })
    if (handleA) releaseInstanceLock(handleA, { silent: true })
    safeRm(dirA)
    safeRm(dirB)
  }
})

test('锁记录 dataDir 指向同一物理目录但路径别名不同：拒绝启动（INSTANCE_LOCK_FOREIGN_DATA_DIR）', async (t) => {
  const dir = makeTempDir('fv-lock-real-')
  const aliasParent = makeTempDir('fv-lock-alias-')
  let handle = null
  try {
    handle = await acquireInstanceLock({ databasePath: path.join(dir, 'database.sqlite'), env: {}, heartbeatIntervalMs: 500, staleGraceMs: 100 })
    await releaseInstanceLock(handle, { silent: true }) // 释放但保留目录，手工写入一份指向真实路径的锁
    handle = null
    const rec = makeOwnerRecord(dir, { pid: 2147483646 })
    writeRawLock(dir, rec)
    const alias = path.join(aliasParent, 'alias')
    try {
      fs.symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      t.skip(`当前环境无法创建目录链接（${error.code}），跳过同一物理目录别名用例`)
      return
    }
    await assert.rejects(
      acquireInstanceLock({ databasePath: path.join(alias, 'database.sqlite'), env: {}, heartbeatIntervalMs: 50, staleGraceMs: 100 }),
      (err) => err instanceof InstanceLockError && err.code === LOCK_ERROR_CODES.LOCK_FOREIGN_DATA_DIR
    )
    assert.equal(readOwner(dir).nonce, rec.nonce, '拒绝时不得改动原锁')
  } finally {
    if (handle) releaseInstanceLock(handle, { silent: true })
    safeRm(aliasParent)
    safeRm(dir)
  }
})

test('共享文件系统明确拒绝启动（LOCK_UNSUPPORTED_FILESYSTEM）；真实本地临时目录预检通过且预检不创建锁', async () => {
  const dir = makeTempDir()
  try {
    const probe = () => ({ supported: false, verified: true, type: 'nfs4', mountPoint: '/data', reason: 'unsupported-shared-filesystem' })
    await assert.rejects(
      acquireInstanceLock({ databasePath: path.join(dir, 'database.sqlite'), env: {}, filesystemProbe: probe, heartbeatIntervalMs: 50, staleGraceMs: 100 }),
      (err) => err instanceof InstanceLockError && err.code === LOCK_ERROR_CODES.LOCK_UNSUPPORTED_FILESYSTEM
    )
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), false, '拒绝时不得创建锁目录')

    await assert.rejects(
      acquireInstanceLock({ databasePath: path.join(dir, 'database.sqlite'), env: {}, platform: 'linux', filesystemProbe: (dataDir, opts) => {
        const text = 'server:/export ' + dataDir + ' nfs4 rw 0 0\n'
        return probeDataDirFilesystem(dataDir, { ...opts, platform: 'linux', readFileSync: () => text })
      } }),
      (err) => err instanceof InstanceLockError && err.code === LOCK_ERROR_CODES.LOCK_UNSUPPORTED_FILESYSTEM
    )

    const pre = preflightInstanceLockEnvironment({ databasePath: path.join(dir, 'database.sqlite'), env: {} })
    assert.equal(pre.ok, true)
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), false, '预检不得创建锁')

    assert.throws(
      () => preflightInstanceLockEnvironment({ databasePath: path.join(dir, 'database.sqlite'), env: { FAMILYVAULT_DISABLE_INSTANCE_LOCK: '1' } }),
      (err) => err instanceof InstanceLockError && /不允许通过 FAMILYVAULT_DISABLE_INSTANCE_LOCK/.test(err.message)
    )

    // 预检发现损坏锁路径时拒绝
    const bad = makeTempDir()
    try {
      fs.writeFileSync(lockPaths(bad).lockDir, 'tampered')
      assert.throws(
        () => preflightInstanceLockEnvironment({ databasePath: path.join(bad, 'database.sqlite'), env: {} }),
        (err) => err instanceof InstanceLockError && err.code === LOCK_ERROR_CODES.LOCK_PATH_INVALID
      )
    } finally {
      safeRm(bad)
    }

    // 预检发现共享文件系统时拒绝
    assert.throws(
      () => preflightInstanceLockEnvironment({ databasePath: path.join(dir, 'database.sqlite'), env: {}, filesystemProbe: probe }),
      (err) => err instanceof InstanceLockError && err.code === LOCK_ERROR_CODES.LOCK_UNSUPPORTED_FILESYSTEM
    )
  } finally {
    safeRm(dir)
  }
})

test('陈旧锁安全接管：旧属主死亡且心跳超过宽限期→隔离接管并记录 previousOwner；心跳仍新鲜→宽限期内不会立即接管', async () => {
  const dir = makeTempDir()
  const staleDir = makeTempDir()
  let handle = null
  try {
    const now = Date.now()
    const dead = makeOwnerRecord(dir, {
      pid: 2147483646,
      acquiredAtMs: now - 120000,
      acquiredAt: new Date(now - 120000).toISOString(),
      heartbeatAtMs: now - 60000
    })
    const { lockDir, ownerPath } = writeRawLock(dir, dead)
    handle = await acquireInstanceLock({ databasePath: path.join(dir, 'database.sqlite'), env: {}, heartbeatIntervalMs: 200, staleGraceMs: 50, maxStaleWaitMs: 2000 })
    assert.equal(handle.recoveredStale, true)
    assert.equal(readOwner(dir).pid, process.pid)
    assert.notEqual(readOwner(dir).nonce, dead.nonce)
    assert.equal(handle.previousOwner.pid, dead.pid)
    assert.equal(handle.previousOwner.nonce, dead.nonce)
    releaseInstanceLock(handle, { silent: true })
    handle = null

    // 心跳新鲜 + 已证明死亡：必须等待剩余宽限时间，不能立即接管
    const freshDead = makeOwnerRecord(staleDir, {
      pid: 2147483646,
      acquiredAtMs: Date.now() - 100,
      acquiredAt: new Date(Date.now() - 100).toISOString(),
      heartbeatAtMs: Date.now()
    })
    writeRawLock(staleDir, freshDead)
    const t0 = Date.now()
    handle = await acquireInstanceLock({ databasePath: path.join(staleDir, 'database.sqlite'), env: {}, heartbeatIntervalMs: 100, staleGraceMs: 700, maxStaleWaitMs: 3000 })
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 400, `必须等待心跳宽限期后才接管，实际 ${elapsed}ms`)
    assert.equal(handle.recoveredStale, true)
    assert.equal(readOwner(staleDir).pid, process.pid)
    // 隔离目录已清理
    const leftovers = fs.readdirSync(staleDir).filter(n => n.includes('.stale-'))
    assert.deepEqual(leftovers, [])
  } finally {
    if (handle) releaseInstanceLock(handle, { silent: true })
    safeRm(dir)
    safeRm(staleDir)
  }
})

test('跨主机锁与未知/无法核实属主：拒绝接管（LOCK_HELD_OTHER_HOST / LOCK_HELD_UNVERIFIED），原锁不动', async () => {
  const dir1 = makeTempDir()
  const dir2 = makeTempDir()
  const dir3 = makeTempDir()
  try {
    const otherHost = makeOwnerRecord(dir1, { hostname: 'other-host-r46', bootId: 'other-boot' })
    writeRawLock(dir1, otherHost)
    await assert.rejects(
      acquireInstanceLock({ databasePath: path.join(dir1, 'database.sqlite'), env: {}, heartbeatIntervalMs: 50, staleGraceMs: 50 }),
      (err) => err instanceof InstanceLockError && err.code === LOCK_ERROR_CODES.LOCK_HELD_OTHER_HOST
    )
    assert.equal(readOwner(dir1).nonce, otherHost.nonce)

    // 同主机同平台但 PID 存活且无法核实启动身份（Windows/Linux 通用：伪造 pid=当前进程、清空 processStartTicks）
    const fakeAlive = makeOwnerRecord(dir2, {
      pid: process.pid,
      processStartTicks: null,
      bootId: null,
      heartbeatAtMs: Date.now() - 60000,
      acquiredAtMs: Date.now() - 120000,
      acquiredAt: new Date(Date.now() - 120000).toISOString()
    })
    writeRawLock(dir2, fakeAlive)
    await assert.rejects(
      acquireInstanceLock({
        databasePath: path.join(dir2, 'database.sqlite'),
        env: {},
        heartbeatIntervalMs: 50,
        staleGraceMs: 50,
        probeProcessIdentity: () => ({ method: 'procfs', exists: true, state: 'S', startTicks: '999' })
      }),
      (err) => err instanceof InstanceLockError && [LOCK_ERROR_CODES.LOCK_HELD, LOCK_ERROR_CODES.LOCK_HELD_UNVERIFIED].includes(err.code)
    )
    assert.equal(readOwner(dir2).nonce, fakeAlive.nonce)

    // PID 复用（同一 PID 但启动时刻不同）：认定为陈旧并安全接管
    const reused = makeOwnerRecord(dir3, {
      pid: process.pid,
      processStartTicks: '111',
      bootId: null,
      acquiredAtMs: Date.now() - 120000,
      acquiredAt: new Date(Date.now() - 120000).toISOString(),
      heartbeatAtMs: Date.now() - 60000
    })
    writeRawLock(dir3, reused)
    const handle = await acquireInstanceLock({
      databasePath: path.join(dir3, 'database.sqlite'),
      env: {},
      heartbeatIntervalMs: 500,
      staleGraceMs: 30,
      probeProcessIdentity: () => ({ method: 'procfs', exists: true, state: 'S', startTicks: '222' })
    })
    try {
      assert.equal(handle.recoveredStale, true)
      assert.equal(handle.staleReason, 'pid-reused')
      assert.equal(readOwner(dir3).pid, process.pid)
    } finally {
      releaseInstanceLock(handle, { silent: true })
    }
  } finally {
    safeRm(dir1)
    safeRm(dir2)
    safeRm(dir3)
  }
})

test('inspectExistingLock：不存在的锁路径返回 missing；合法锁返回 valid', async () => {
  const dir = makeTempDir()
  try {
    const { lockDir } = lockPaths(dir)
    assert.equal(inspectExistingLock(lockDir, { fsImpl: fs }).kind, 'missing')
    writeRawLock(dir, makeOwnerRecord(dir))
    const inspected = inspectExistingLock(lockDir, { fsImpl: fs })
    assert.equal(inspected.kind, 'valid')
    assert.equal(inspected.record.dataDir, path.resolve(dir))
  } finally {
    safeRm(dir)
  }
})

test('默认参数常量：心跳 1000ms、陈旧宽限 3000ms；环境变量可覆盖宽限与心跳（仅用于受控测试/排障）', async () => {
  assert.equal(DEFAULT_HEARTBEAT_INTERVAL_MS, 1000)
  assert.equal(DEFAULT_STALE_GRACE_MS, 3000)
  const dir = makeTempDir()
  let handle = null
  try {
    handle = await acquireInstanceLock({
      databasePath: path.join(dir, 'database.sqlite'),
      env: { FAMILYVAULT_LOCK_HEARTBEAT_MS: '120', FAMILYVAULT_LOCK_STALE_MS: '450' }
    })
    assert.equal(handle.heartbeatIntervalMs, 120)
    assert.equal(handle.staleGraceMs, 450)
  } finally {
    if (handle) releaseInstanceLock(handle, { silent: true })
    safeRm(dir)
  }
})

// ============================================================================
// 三、真实多进程集成测试
// ============================================================================

function childEnv(dataDir, extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'test',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'lock-test-password-123',
    INITIAL_INVITATION_CODE: 'LOCKTEST',
    JWT_SECRET: 'lock-test-jwt-secret-0123456789abcdef',
    MEDIA_SECRET: 'lock-test-media-secret-0123456789abcdef',
    DATABASE_PATH: path.join(dataDir, 'database.sqlite'),
    UPLOAD_DIR: path.join(dataDir, 'uploads'),
    MEDIA_BACKUP_DIR: path.join(dataDir, 'media-archive'),
    FAMILYVAULT_LOCK_HEARTBEAT_MS: '100',
    FAMILYVAULT_LOCK_STALE_MS: '200',
    ...extra
  }
}

function spawnNode(script, env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => { out += chunk.toString('utf8') })
  child.stderr.on('data', (chunk) => { err += chunk.toString('utf8') })
  const exit = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  let cursor = 0
  const waitFor = (marker, timeoutMs = 25000) => new Promise((resolve, reject) => {
    let done = false
    const check = () => {
      if (done) return
      const idx = out.indexOf(marker, cursor)
      if (idx < 0) return
      const nl = out.indexOf('\n', idx)
      if (nl < 0) return
      done = true
      cursor = nl + 1
      cleanup()
      resolve(out.slice(idx + marker.length, nl))
    }
    const onData = () => check()
    const onExit = (code, signal) => {
      if (done) return
      done = true
      cleanup()
      reject(new Error(`子进程在输出 ${marker} 前退出 code=${code} signal=${signal}\nstdout:\n${out}\nstderr:\n${err}`))
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      cleanup()
      reject(new Error(`等待子进程输出 ${marker} 超时（${timeoutMs}ms）\nstdout:\n${out}\nstderr:\n${err}`))
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
    }
    child.stdout.on('data', onData)
    child.once('exit', onExit)
    check()
  })
  const send = (line) => { try { child.stdin.write(line + '\n') } catch { /* ignore */ } }
  const kill = () => { try { child.kill('SIGKILL') } catch { /* ignore */ } }
  return { child, exit, waitFor, send, kill, logs: () => ({ out, err }) }
}

// 子进程：初始化数据库并持有锁；stdin 接收 close（正常关闭）/ crash（未关闭直接退出）/ write:<key>（持久化写入）
function holderScript() {
  return `
import fs from 'node:fs'
import { createRequire } from 'node:module'
const db = await import(${JSON.stringify(DB_MODULE_URL)})
const failRelease = process.env.FAIL_LOCK_RELEASE === '1'
if (failRelease) {
  const origRm = fs.rmSync
  fs.rmSync = function (target, ...rest) {
    if (String(target).includes('.familyvault-instance.lock')) {
      throw Object.assign(new Error('simulated EPERM removing instance lock'), { code: 'EPERM' })
    }
    return origRm.call(fs, target, ...rest)
  }
}
try {
  await db.initDatabase()
  process.stdout.write('__READY__' + JSON.stringify({ pid: process.pid }) + '\\n')
} catch (error) {
  process.stdout.write('__INIT_FAIL__' + JSON.stringify({ code: error?.code || null, name: error?.name || null, message: String(error?.message || error) }) + '\\n', () => process.exit(3))
  await new Promise(() => {})
}
process.stdin.setEncoding('utf8')
let buffer = ''
process.stdin.on('data', async (chunk) => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    if (line === 'close') {
      let result
      try { result = db.closeDatabase() } catch (error) { result = { ok: false, threw: true, code: error?.code || null, message: String(error?.message || error) } }
      process.stdout.write('__CLOSED__' + JSON.stringify(result) + '\\n', () => process.exit(0))
    } else if (line === 'crash') {
      process.exit(0)
    } else if (line.startsWith('write:')) {
      const key = line.slice('write:'.length)
      const handle = await db.getDatabase()
      const famRow = handle.exec('SELECT id FROM families ORDER BY id LIMIT 1')[0]?.values?.[0]
      const userRow = handle.exec('SELECT id FROM users ORDER BY id LIMIT 1')[0]?.values?.[0]
      if (!famRow || !userRow) throw new Error('seed missing family/user')
      const result = db.runPersistedMutation(handle, () => {
        handle.run('INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (?, ?, ?, ?, ?)', [Number(famRow[0]), key, JSON.stringify({ key }), 'v1', Number(userRow[0])])
        return { ok: true }
      })
      process.stdout.write('__WROTE__' + JSON.stringify({ key, ok: result.ok === true, status: result.status || 200 }) + '\\n')
    } else if (line === 'read') {
      const handle = await db.getDatabase()
      const rows = handle.exec("SELECT data_key FROM family_data WHERE data_key LIKE 'lock_test_%' ORDER BY data_key")[0]?.values || []
      process.stdout.write('__READ__' + JSON.stringify({ keys: rows.map(r => r[0]) }) + '\\n')
    }
  }
})
process.stdin.resume()
`
}

// 子进程：通过真实 startServer + installGracefulShutdownHandlers 验证 SIGTERM 处理逻辑与退出码
function shutdownScript() {
  return `
import fs from 'node:fs'
const failRelease = process.env.FAIL_LOCK_RELEASE === '1'
if (failRelease) {
  const origRm = fs.rmSync
  fs.rmSync = function (target, ...rest) {
    if (String(target).includes('.familyvault-instance.lock')) {
      throw Object.assign(new Error('simulated EPERM removing instance lock'), { code: 'EPERM' })
    }
    return origRm.call(fs, target, ...rest)
  }
}
const app = await import(${JSON.stringify(APP_MODULE_URL)})
const server = await app.startServer(0)
app.installGracefulShutdownHandlers(() => server)
process.stdout.write('__READY__' + JSON.stringify({ pid: process.pid, port: server.address().port }) + '\\n')
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (String(chunk).includes('stop')) process.emit('SIGTERM')
})
process.stdin.resume()
`
}

async function startHolder(dataDir, extraEnv = {}) {
  const p = spawnNode(holderScript(), childEnv(dataDir, extraEnv))
  const initResult = await Promise.race([
    p.waitFor('__READY__', 25000).then((payload) => ({ ok: true, payload })),
    p.waitFor('__INIT_FAIL__', 25000).then((payload) => ({ ok: false, payload }))
  ])
  return { ...p, init: initResult }
}

async function closeHolder(p) {
  p.send('close')
  const closedRaw = await p.waitFor('__CLOSED__', 10000)
  const closed = JSON.parse(closedRaw || '{}')
  const exit = await p.exit
  return { closed, exit }
}

test('T1/T2/T3 真实多进程：两进程同时启动仅一个成功；持锁时第二个失败；正常关闭释放锁后第二个可启动', async () => {
  const dir = makeTempDir('fv-lock-proc-')
  let p1 = null
  let p2 = null
  let third = null
  let next = null
  try {
    // T1：两个进程同时启动竞争同一数据目录
    const script = holderScript()
    p1 = spawnNode(script, childEnv(dir))
    p2 = spawnNode(script, childEnv(dir))
    const settle = (p) => Promise.race([
      p.waitFor('__READY__', 30000).then(v => ({ ok: true, v })),
      p.waitFor('__INIT_FAIL__', 30000).then(v => ({ ok: false, v }))
    ])
    const [r1, r2] = await Promise.all([settle(p1), settle(p2)])
    const winners = [r1, r2].filter(r => r && r.ok)
    const losers = [r1, r2].filter(r => r && !r.ok)
    assert.equal(winners.length, 1, `必须恰好一个进程成功，实际 r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`)
    assert.equal(losers.length, 1)
    const loserInfo = JSON.parse(losers[0].v)
    assert.ok(
      ['INSTANCE_LOCK_HELD', 'INSTANCE_LOCK_HELD_UNVERIFIED', 'INSTANCE_LOCK_CONTENDED'].includes(loserInfo.code),
      `失败方错误码应为锁占用/竞争，实际 ${JSON.stringify(loserInfo)}`
    )
    const winnerProc = r1.ok ? p1 : p2
    const loserProc = r1.ok ? p2 : p1
    const winnerPid = JSON.parse(winners[0].v).pid
    const lockOwner = readOwner(dir)
    assert.equal(lockOwner.pid, winnerPid, 'owner.json 必须记录获胜进程 PID')
    const loserExit = await loserProc.exit
    assert.notEqual(loserExit.code, 0, '失败进程必须以非零码退出')

    // T2：持锁期间第三个进程启动必须失败
    third = await startHolder(dir)
    assert.equal(third.init.ok, false, '持锁期间第二个实例必须启动失败')
    const thirdInfo = JSON.parse(third.init.payload)
    assert.ok(['INSTANCE_LOCK_HELD', 'INSTANCE_LOCK_HELD_UNVERIFIED'].includes(thirdInfo.code), JSON.stringify(thirdInfo))
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), true)
    assert.equal(readOwner(dir).pid, winnerPid, '失败尝试不得覆盖现有锁记录')

    // T12：持锁期间心跳持续刷新
    const seqBefore = readOwner(dir).heartbeatSeq
    await new Promise(r => setTimeout(r, 350))
    const seqAfter = readOwner(dir).heartbeatSeq
    assert.ok(seqAfter > seqBefore, `心跳应持续递增：before=${seqBefore} after=${seqAfter}`)

    // T3：获胜进程正常关闭（落盘→db.close→释放锁），释放后第二个实例可启动
    const closed = await closeHolder(winnerProc)
    assert.equal(closed.closed.ok, true, JSON.stringify(closed.closed))
    assert.equal(closed.exit.code, 0)
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), false, '正常关闭必须释放锁目录')

    const next = await startHolder(dir)
    assert.equal(next.init.ok, true, `释放锁后新实例应可启动：${JSON.stringify(next.init)} stderr=${next.logs().err}`)
    assert.equal(readOwner(dir).pid, JSON.parse(next.init.payload).pid)
    const closedNext = await closeHolder(next)
    assert.equal(closedNext.closed.ok, true)
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), false)
  } finally {
    for (const p of [p1, p2, third, next]) { if (p) p.kill() }
    safeRm(dir)
  }
})

test('T4 强制终止（SIGKILL）：锁保留不自动释放；下一次启动经安全接管恢复并记录 previousOwner', async () => {
  const dir = makeTempDir('fv-lock-kill-')
  let holder = null
  try {
    holder = await startHolder(dir, { FAMILYVAULT_LOCK_STALE_MS: '300', FAMILYVAULT_LOCK_HEARTBEAT_MS: '80' })
    assert.equal(holder.init.ok, true, holder.logs().err)
    const oldPid = JSON.parse(holder.init.payload).pid
    const oldOwner = readOwner(dir)
    assert.equal(oldOwner.pid, oldPid)

    holder.child.kill('SIGKILL')
    const killed = await holder.exit
    assert.ok(killed.code !== 0 || killed.signal, JSON.stringify(killed))
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), true, 'SIGKILL 后锁目录应保留（不会自动释放）')
    assert.equal(readOwner(dir).pid, oldPid)

    const recoveryStart = Date.now()
    const next = await startHolder(dir, { FAMILYVAULT_LOCK_STALE_MS: '250', FAMILYVAULT_LOCK_HEARTBEAT_MS: '80' })
    const elapsed = Date.now() - recoveryStart
    assert.equal(next.init.ok, true, `SIGKILL 后重启应通过安全接管恢复：${JSON.stringify(next.init)} stderr=${next.logs().err}`)
    const newPid = JSON.parse(next.init.payload).pid
    assert.notEqual(newPid, oldPid)
    assert.equal(readOwner(dir).pid, newPid)
    const allLogs = `${next.logs().out}\n${next.logs().err}`
    assert.match(allLogs, /已安全接管陈旧实例锁/, '日志必须记录陈旧锁安全接管')
    assert.ok(elapsed >= 0 && elapsed < 20000)
    const closed = await closeHolder(next)
    assert.equal(closed.closed.ok, true)
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), false)
  } finally {
    if (holder) { try { holder.child.kill('SIGKILL') } catch { /* ignore */ } }
    safeRm(dir)
  }
})

test('T5/T10 陈旧锁不被错误进程直接接管：跨主机锁/未过期心跳锁均拒绝；宽限期过后才允许接管', async () => {
  const dirOtherHost = makeTempDir('fv-lock-otherhost-')
  const dirFresh = makeTempDir('fv-lock-freshhb-')
  let holder = null
  try {
    // 跨主机（共享卷/其他容器）：即使心跳早已过期也拒绝
    const rec1 = makeOwnerRecord(dirOtherHost, {
      hostname: 'other-host-r46',
      bootId: 'boot-other',
      heartbeatAtMs: Date.now() - 600000,
      acquiredAtMs: Date.now() - 700000,
      acquiredAt: new Date(Date.now() - 700000).toISOString()
    })
    writeRawLock(dirOtherHost, rec1)
    const denied = await startHolder(dirOtherHost, { FAMILYVAULT_LOCK_STALE_MS: '100' })
    assert.equal(denied.init.ok, false)
    const deniedInfo = JSON.parse(denied.init.payload)
    assert.equal(deniedInfo.code, 'INSTANCE_LOCK_HELD_OTHER_HOST', JSON.stringify(deniedInfo))
    assert.equal(readOwner(dirOtherHost).nonce, rec1.nonce, '拒绝时不得改动原锁')
    assert.equal(fs.existsSync(lockPaths(dirOtherHost).lockDir), true)

    // 同主机、旧属主已死亡但心跳仍在宽限期内：不会在宽限期内提前接管；宽限过后接管
    const now = Date.now()
    const rec2 = makeOwnerRecord(dirFresh, {
      pid: 2147483646,
      heartbeatAtMs: now,
      acquiredAtMs: now - 100,
      acquiredAt: new Date(now - 100).toISOString()
    })
    writeRawLock(dirFresh, rec2)
    const p = spawnNode(holderScript(), childEnv(dirFresh, { FAMILYVAULT_LOCK_STALE_MS: '1500', FAMILYVAULT_LOCK_HEARTBEAT_MS: '200' }))
    await new Promise(r => setTimeout(r, 600))
    assert.equal(p.logs().out.includes('__READY__'), false, '心跳宽限期内不得抢先接管陈旧锁')
    const readyRaw = await p.waitFor('__READY__', 15000)
    assert.ok(JSON.parse(readyRaw).pid > 0)
    const elapsedTotal = Date.now() - now
    assert.ok(elapsedTotal >= 1200, `必须在心跳超过宽限后才接管，实际约 ${elapsedTotal}ms`)
    assert.match(p.logs().err + p.logs().out, /已安全接管陈旧实例锁/)
    const closed = await closeHolder(p)
    assert.equal(closed.closed.ok, true)
  } finally {
    if (holder) { try { holder.child.kill('SIGKILL') } catch { /* ignore */ } }
    safeRm(dirOtherHost)
    safeRm(dirFresh)
  }
})

test('T6 锁被篡改/替换时拒绝启动：owner.json 损坏、锁路径被替换为文件、owner.json 缺失', async () => {
  const dirCorrupt = makeTempDir('fv-lock-corrupt-')
  const dirFile = makeTempDir('fv-lock-file-')
  const dirMissing = makeTempDir('fv-lock-missing-')
  try {
    const corrupt = makeOwnerRecord(dirCorrupt)
    writeRawLock(dirCorrupt, '{"kind":"familyvault-instance-lock", broken')
    let res = await startHolder(dirCorrupt)
    assert.equal(res.init.ok, false)
    assert.equal(JSON.parse(res.init.payload).code, 'INSTANCE_LOCK_OWNER_CORRUPT')
    assert.equal(fs.existsSync(lockPaths(dirCorrupt).ownerPath), true)

    fs.writeFileSync(lockPaths(dirFile).lockDir, 'not a directory')
    res = await startHolder(dirFile)
    assert.equal(res.init.ok, false)
    assert.equal(JSON.parse(res.init.payload).code, 'INSTANCE_LOCK_PATH_INVALID')
    assert.equal(fs.readFileSync(lockPaths(dirFile).lockDir, 'utf8'), 'not a directory', '不得删除被替换的锁路径')

    fs.mkdirSync(lockPaths(dirMissing).lockDir, { mode: 0o700 })
    try { fs.chmodSync(lockPaths(dirMissing).lockDir, 0o700) } catch { /* ignore */ }
    res = await startHolder(dirMissing)
    assert.equal(res.init.ok, false)
    assert.equal(JSON.parse(res.init.payload).code, 'INSTANCE_LOCK_OWNER_MISSING')

    // 伪造的合法记录 dataDir 不是当前目录 → 虽然允许隔离清理，但必须确实为新锁（不能复用伪造记录）
    void corrupt
  } finally {
    safeRm(dirCorrupt)
    safeRm(dirFile)
    safeRm(dirMissing)
  }
})

test('T7 锁释放失败不伪报成功：真实进程关闭时 rmSync 失败→结构化为 false，主进程优雅关闭处理器以退出码 1 退出', async () => {
  const dir = makeTempDir('fv-lock-relfail-')
  const dir2 = makeTempDir('fv-lock-relfail-app-')
  let mainProc = null
  let appProc = null
  try {
    mainProc = spawnNode(holderScript(), childEnv(dir, { FAIL_LOCK_RELEASE: '1' }))
    await mainProc.waitFor('__READY__', 25000)
    const pid = readOwner(dir).pid
    mainProc.send('close')
    const closedRaw = await mainProc.waitFor('__CLOSED__', 10000)
    const closed = JSON.parse(closedRaw)
    assert.equal(closed.ok, false, '释放失败必须返回 ok:false，绝不伪报成功')
    assert.equal(closed.code, 'INSTANCE_LOCK_RELEASE_FAILED')
    assert.match(String(closed.message), /失败|EPERM/)
    const exit = await mainProc.exit
    assert.equal(exit.code, 0)
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), true, '释放失败的锁目录必须保留')
    assert.equal(readOwner(dir).pid, pid)
    assert.match(mainProc.logs().err, /lock_release_failed/)

    // 主进程优雅关闭处理器 + 锁释放失败 → 退出码必须为 1 且记录 lock_release_failed_on_shutdown
    appProc = spawnNode(shutdownScript(), childEnv(dir2, { FAIL_LOCK_RELEASE: '1', FAMILYVAULT_LOCK_STALE_MS: '150' }))
    const readyRaw = await appProc.waitFor('__READY__', 25000)
    assert.ok(JSON.parse(readyRaw).port > 0)
    appProc.send('stop')
    const appExit = await appProc.exit
    assert.equal(appExit.code, 1, `锁释放失败时优雅关闭必须非零退出，实际 ${JSON.stringify(appExit)}\n${appProc.logs().err}`)
    assert.match(appProc.logs().err, /lock_release_failed_on_shutdown/)
    assert.equal(fs.existsSync(lockPaths(dir2).lockDir), true, '退出码 1 时锁目录仍保留供排查/接管')
  } finally {
    if (mainProc) mainProc.kill()
    if (appProc) appProc.kill()
    safeRm(dir)
    safeRm(dir2)
  }
})

test('T8 并发写入不丢数据：被拒绝的第二进程无法写入；持锁进程多次持久化全部落盘且重启后可读回', async () => {
  const dir = makeTempDir('fv-lock-write-')
  let holder = null
  let verify = null
  try {
    holder = await startHolder(dir)
    assert.equal(holder.init.ok, true, holder.logs().err)
    const winnerPid = JSON.parse(holder.init.payload).pid

    // 竞争进程尝试初始化并写入：必须失败退出，不产生任何写入
    const contender = await startHolder(dir)
    assert.equal(contender.init.ok, false)
    const contenderInfo = JSON.parse(contender.init.payload)
    assert.ok(['INSTANCE_LOCK_HELD', 'INSTANCE_LOCK_HELD_UNVERIFIED'].includes(contenderInfo.code))
    await contender.exit

    const keys = ['lock_test_1', 'lock_test_2', 'lock_test_3', 'lock_test_4', 'lock_test_5']
    for (const key of keys) {
      holder.send(`write:${key}`)
      const wrote = JSON.parse(await holder.waitFor('__WROTE__', 10000))
      assert.equal(wrote.ok, true, JSON.stringify(wrote))
      assert.equal(wrote.key, key)
    }
    holder.send('read')
    const readInProcess = JSON.parse(await holder.waitFor('__READ__', 10000))
    assert.deepEqual(readInProcess.keys, keys)

    const closed = await closeHolder(holder)
    holder = null
    assert.equal(closed.closed.ok, true)
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), false, '正常关闭后锁目录必须移除')

    // 重启后从磁盘读回全部写入（无丢失）
    verify = await startHolder(dir)
    assert.equal(verify.init.ok, true, verify.logs().err)
    verify.send('read')
    const readAfterRestart = JSON.parse(await verify.waitFor('__READ__', 10000))
    assert.deepEqual(readAfterRestart.keys, keys, '重启后必须能读回此前全部写入，不得丢数据')
    const closed2 = await closeHolder(verify)
    verify = null
    assert.equal(closed2.closed.ok, true)
  } finally {
    if (holder) holder.kill()
    if (verify) verify.kill()
    safeRm(dir)
  }
})

test('T9/T11 真实主进程：SIGTERM 处理器→优雅关闭释放锁并退出码 0；持锁存活进程不会被第二个实例夺锁', async () => {
  const dir = makeTempDir('fv-lock-shutdown-')
  let appProc = null
  let contender = null
  try {
    appProc = spawnNode(shutdownScript(), childEnv(dir, { FAMILYVAULT_LOCK_STALE_MS: '150', FAMILYVAULT_LOCK_HEARTBEAT_MS: '80' }))
    const readyRaw = await appProc.waitFor('__READY__', 25000)
    const pid = JSON.parse(readyRaw).pid
    assert.equal(readOwner(dir).pid, pid)
    const nonceBefore = readOwner(dir).nonce

    // T11：持锁存活进程存在时第二个进程必须失败且不改动 owner.json
    contender = await startHolder(dir, { FAMILYVAULT_LOCK_STALE_MS: '100' })
    assert.equal(contender.init.ok, false)
    assert.ok(['INSTANCE_LOCK_HELD', 'INSTANCE_LOCK_HELD_UNVERIFIED'].includes(JSON.parse(contender.init.payload).code))
    await contender.exit
    assert.equal(readOwner(dir).nonce, nonceBefore, '被拒绝的实例不得覆盖存活实例的锁')
    assert.equal(readOwner(dir).pid, pid)

    // T9：触发 SIGTERM 处理器（跨平台使用 process.emit('SIGTERM')，与真实信号进入同一处理器）
    appProc.send('stop')
    const exit = await appProc.exit
    const logs = appProc.logs()
    assert.equal(exit.code, 0, `优雅关闭应退出码 0，实际 ${JSON.stringify(exit)}\nstderr:\n${logs.err}\nstdout:\n${logs.out}`)
    assert.match(logs.out, /shutdown_begin/)
    assert.match(logs.out, /shutdown_complete/)
    assert.match(logs.out, /"lockReleased":true/)
    assert.equal(fs.existsSync(lockPaths(dir).lockDir), false, '优雅关闭必须释放实例锁目录')
    assert.equal(fs.existsSync(path.join(dir, 'database.sqlite')), true)
  } finally {
    if (contender) contender.kill()
    if (appProc) appProc.kill()
    safeRm(dir)
  }
})
