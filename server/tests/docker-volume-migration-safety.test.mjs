import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  MIGRATION_MARKER,
  LOCK_FILE,
  MIGRATION_STATUS,
  FAULT_NAMES,
  assertBackupRealPaths,
  inspectPathChain,
  parseMountInfo,
  parseArgs,
  runMigration,
  createFaultHooks,
  copyFileDurable,
  durableWriteFile,
  fsyncDirStrict,
  mkdirDurable
} from '../../scripts/docker-volume-migrate.mjs'
import {
  validateDataPermissions,
  IDENTITY_ERROR_CODE,
  ROOT_ERROR_CODE,
  PERMISSION_ERROR_CODE
} from '../../scripts/docker-permission-check.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1')
const IS_LINUX = process.platform === 'linux'

function makeVirtualFs(virtualUid = 0) {
  const owners = new Map()
  const io = {
    ...fs,
    openSync(target, flags, ...rest) {
      const fd = fs.openSync(target, flags, ...rest)
      // 真实 Docker 迁移以 root 执行，独占创建（wx）的锁文件与临时标记属主为 root；
      // CI runner 的 OS UID 可能是 1001，因此在虚拟文件系统中显式记录虚拟属主。
      if (typeof flags === 'string' && flags.includes('x')) {
        owners.set(path.resolve(target), { uid: virtualUid, gid: virtualUid })
      }
      return fd
    },
    lstatSync(target) {
      const stat = fs.lstatSync(target)
      const owner = owners.get(path.resolve(target))
      return owner ? Object.assign(Object.create(stat), owner) : stat
    },
    chownSync(target, uid, gid) {
      owners.set(path.resolve(target), { uid, gid })
    },
    chmodSync(target, mode) {
      fs.chmodSync(target, mode)
    },
    renameSync(oldPath, newPath) {
      const owner = owners.get(path.resolve(oldPath))
      const result = fs.renameSync(oldPath, newPath)
      if (owner) {
        owners.delete(path.resolve(oldPath))
        owners.set(path.resolve(newPath), owner)
      }
      return result
    }
  }
  return { io, owners }
}

function seedFixture(root, { dataDir, backupDir, io }) {
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'media-archive'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'database.sqlite'), Buffer.concat([SQLITE_HEADER, Buffer.from('familyvault-test-db')]))
  fs.writeFileSync(path.join(dataDir, 'uploads', 'a.bin'), Buffer.from('upload-content'))
  fs.writeFileSync(path.join(dataDir, 'media-archive', 'a.bin'), Buffer.from('archive-content'))
  fs.mkdirSync(backupDir, { recursive: true })
  fs.chmodSync(backupDir, 0o755)
  fs.chmodSync(dataDir, 0o755)
  for (const name of ['uploads', 'media-archive']) fs.chmodSync(path.join(dataDir, name), 0o755)
  for (const rel of ['database.sqlite', 'uploads/a.bin', 'media-archive/a.bin']) {
    fs.chmodSync(path.join(dataDir, rel), 0o644)
  }
  const stack = [dataDir]
  while (stack.length) {
    const current = stack.pop()
    io.chownSync(current, 0, 0)
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name)
      if (fs.lstatSync(full).isDirectory()) stack.push(full)
      else io.chownSync(full, 0, 0)
    }
  }
  return root
}

function snapshotVolume(dataDir, backupDir, io, expectedUid = 0) {
  // Windows NTFS 不映射 POSIX mode 位（stat.mode 恒为 0o666），仅校验虚拟属主与内容哈希
  const posixModes = process.platform !== 'win32'
  const dirMode = expectedUid === 0 ? 0o755 : 0o750
  const fileMode = expectedUid === 0 ? 0o644 : 0o640
  const marker = path.join(dataDir, MIGRATION_MARKER)
  const lock = path.join(dataDir, LOCK_FILE)
  const tempMarkers = fs.readdirSync(dataDir).filter(n => n.startsWith(`${MIGRATION_MARKER}.tmp-`))
  let badOwners = 0
  let badModes = 0
  let total = 0
  const stack = [dataDir]
  while (stack.length) {
    const current = stack.pop()
    const stat = io.lstatSync(current)
    total += 1
    if (stat.uid !== expectedUid || stat.gid !== expectedUid || !stat.isDirectory()) badOwners += 1
    if (posixModes && (stat.mode & 0o7777) !== dirMode) badModes += 1
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name)
      const child = io.lstatSync(full)
      if (child.isDirectory()) stack.push(full)
      else {
        total += 1
        if (child.uid !== expectedUid || child.gid !== expectedUid || !child.isFile()) badOwners += 1
        if (posixModes && (child.mode & 0o7777) !== fileMode) badModes += 1
      }
    }
  }
  const dbHash = crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(dataDir, 'database.sqlite')))
    .digest('hex')
  const backupCount = fs.readdirSync(backupDir).filter(n => n.startsWith('familyvault-volume-backup-')).length
  return {
    markerExists: fs.existsSync(marker),
    lockExists: fs.existsSync(lock),
    tempMarkers,
    badOwners,
    badModes,
    total,
    dbHash,
    backupCount
  }
}

function baseOptions(dataDir, backupDir, extra = {}) {
  return {
    dataDir,
    backupDir,
    expectedUid: 10001,
    expectedGid: 10001,
    fault: null,
    ...extra
  }
}

test('故障注入点清单与参数门禁', () => {
  assert.deepEqual([...FAULT_NAMES].sort(), [
    'backup-dir-fsync', 'backup-file-close', 'backup-file-fsync',
    'backup-verified-close', 'backup-verified-fsync', 'backup-verified-write',
    'interrupt-after-backup', 'interrupt-after-ownership', 'interrupt-before-marker-commit',
    'lock-unlink', 'manifest-close', 'manifest-fsync', 'manifest-write',
    'marker-chmod', 'marker-chown', 'marker-close', 'marker-create',
    'marker-fsync', 'marker-parent-fsync', 'marker-write',
    'ownership-midway', 'rollback-failure'
  ])
  assert.throws(() => parseArgs(['--data-dir', '/app/data', '--backup-dir', '/backup']), /--yes/)
  assert.throws(() => parseArgs(['--data-dir', '/app/data', '--backup-dir', '/backup', '--yes', '--fault', 'marker-create']), /受控故障注入验收环境/)
  const prev = process.env.FAMILYVAULT_MIGRATION_FAULT_INJECTION
  process.env.FAMILYVAULT_MIGRATION_FAULT_INJECTION = '1'
  try {
    const parsed = parseArgs(['--data-dir', '/app/data', '--backup-dir', '/backup', '--yes', '--fault', 'marker-create'])
    assert.equal(parsed.fault, 'marker-create')
    assert.throws(() => parseArgs(['--data-dir', '/app/data', '--backup-dir', '/backup', '--yes', '--fault', 'unknown']), /未知的故障注入点/)
  } finally {
    if (prev === undefined) delete process.env.FAMILYVAULT_MIGRATION_FAULT_INJECTION
    else process.env.FAMILYVAULT_MIGRATION_FAULT_INJECTION = prev
  }
})

test('服务身份门禁纯函数：root、错误 UID/GID 与正常身份', () => {
  const params = {
    databasePath: '/app/data/database.sqlite',
    uploadDir: '/app/data/uploads',
    mediaBackupDir: '/app/data/media-archive',
    expectedUid: 10001,
    expectedGid: 10001,
    fsImpl: {
      constants: fs.constants,
      lstatSync: target => target === '/app/data/database.sqlite'
        ? { uid: 10001, gid: 10001, mode: 0o600, isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }
        : { uid: 10001, gid: 10001, mode: 0o750, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false },
      readdirSync: () => [],
      accessSync: () => {}
    }
  }
  const root = validateDataPermissions({ ...params, processUid: 0, processGid: 0 })
  assert.equal(root.code, ROOT_ERROR_CODE)
  assert.equal(root.ok, false)

  const wrongUid = validateDataPermissions({ ...params, processUid: 10002, processGid: 10001 })
  assert.equal(wrongUid.ok, false)
  assert.equal(wrongUid.code, IDENTITY_ERROR_CODE)
  assert.equal(wrongUid.failures[0].actual, '10002:10001')

  const wrongGid = validateDataPermissions({ ...params, processUid: 10001, processGid: 10002 })
  assert.equal(wrongGid.ok, false)
  assert.equal(wrongGid.code, IDENTITY_ERROR_CODE)

  const ok = validateDataPermissions({ ...params, processUid: 10001, processGid: 10001 })
  assert.equal(ok.ok, true)
  assert.equal(ok.code, null)

  const badOwnership = validateDataPermissions({
    ...params,
    processUid: 10001,
    processGid: 10001,
    fsImpl: {
      ...params.fsImpl,
      lstatSync: target => target === '/app/data/uploads'
        ? { uid: 0, gid: 0, mode: 0o755, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false }
        : params.fsImpl.lstatSync(target)
    }
  })
  assert.equal(badOwnership.ok, false)
  assert.equal(badOwnership.code, PERMISSION_ERROR_CODE)
})

test('entrypoint 绕过开关受限（受控助手 / 服务命令 / 无双标记）', { skip: !IS_LINUX }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-entrypoint-test-'))
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(tmp, 'server', 'src'), { recursive: true })
    fs.copyFileSync(path.join(ROOT, 'scripts/docker-entrypoint.sh'), path.join(tmp, 'scripts/docker-entrypoint.sh'))
    fs.copyFileSync(path.join(ROOT, 'scripts/docker-permission-check.mjs'), path.join(tmp, 'scripts/docker-permission-check.mjs'))
    fs.writeFileSync(path.join(tmp, 'server/src/app.js'), 'console.log("SERVICE_STARTED")\n')
    const entrypoint = path.join(tmp, 'scripts/docker-entrypoint.sh')
    const baseEnv = { ...process.env, DATABASE_PATH: path.join(tmp, 'data/database.sqlite'), UPLOAD_DIR: path.join(tmp, 'data/uploads'), MEDIA_BACKUP_DIR: path.join(tmp, 'data/media-archive') }
    const exec = (args, extraEnv = {}) => spawnSync('sh', [entrypoint, ...args], { cwd: tmp, env: { ...baseEnv, ...extraEnv }, encoding: 'utf8', timeout: 15000 })

    const skipOnly = exec(['node', '-e', 'console.log("HELPER_EXECUTED")'], { FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK: '1' })
    assert.notEqual(skipOnly.status, 0)
    assert.match(skipOnly.stdout + skipOnly.stderr, /FAMILYVAULT_DATA_PERMISSION|FAMILYVAULT_IDENTITY_MISMATCH/)
    assert.doesNotMatch(skipOnly.stdout, /HELPER_EXECUTED/)

    const helperBypass = exec(['node', '-e', 'console.log("HELPER_EXECUTED")'], {
      FAMILYVAULT_MIGRATION_HELPER: '1', FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK: '1'
    })
    assert.equal(helperBypass.status, 0)
    assert.match(helperBypass.stdout, /HELPER_EXECUTED/)

    const serviceBypass = exec(['node', 'server/src/app.js'], {
      FAMILYVAULT_MIGRATION_HELPER: '1', FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK: '1'
    })
    assert.notEqual(serviceBypass.status, 0)
    assert.match(serviceBypass.stdout + serviceBypass.stderr, /FAMILYVAULT_DATA_PERMISSION|FAMILYVAULT_IDENTITY_MISMATCH/)
    assert.doesNotMatch(serviceBypass.stdout, /SERVICE_STARTED/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('真实路径链与挂载表解析（纯函数）', () => {
  const mounts = parseMountInfo([
    '25 1 0:24 / / rw,relatime overlay',
    '91 25 0:60 /volumes/data/_data /app/data rw,relatime overlay',
    '92 25 0:61 /volumes/backup/_data /backup rw,relatime overlay'
  ].join('\n'))
  assert.equal(mounts.length, 3)
  assert.equal(mounts[1].id, 91)
  assert.throws(() => assertBackupRealPaths('/app/data', '/app/data/uploads', {
    ...fs,
    lstatSync: fs.lstatSync,
    realpathSync: Object.assign(p => p, { native: p => p }),
    existsSync: () => true
  }), /内部/)
})

test('真实文件系统：严格目录 fsync、文件 fsync 与严格 close 失败判定', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-durable-primitives-'))
  try {
    const nested = path.join(root, 'a', 'b', 'c')
    assert.equal(fsyncDirStrict(root).ok, true, '真实目录 fsync 必须成功（含 Windows NTFS O_RDWR）')
    mkdirDurable(nested)
    assert.equal(fs.lstatSync(nested).isDirectory(), true)
    assert.equal(fsyncDirStrict(nested).ok, true)

    const src = path.join(root, 'src.bin')
    const dest = path.join(nested, 'dest.bin')
    const payload = Buffer.concat([Buffer.from('familyvault-durable-'), Buffer.alloc(70 * 1024, 0x41)])
    fs.writeFileSync(src, payload)
    const fsyncCalls = []
    const closeCalls = []
    let fsyncFail = false
    let closeFail = false
    const trackingIo = {
      ...fs,
      fsyncSync(fd) {
        fsyncCalls.push(fd)
        if (fsyncFail) { const e = new Error('EIO'); e.code = 'EIO'; throw e }
        return fs.fsyncSync(fd)
      },
      closeSync(fd) {
        closeCalls.push(fd)
        if (closeFail) { const e = new Error('EBADF'); e.code = 'EBADF'; throw e }
        return fs.closeSync(fd)
      }
    }
    copyFileDurable(src, dest, trackingIo)
    assert.deepEqual(fs.readFileSync(dest), payload, '严格复制内容必须一致')
    assert.equal(closeCalls.length, 2, '复制必须严格检查源与目标 fd 的 close 结果')

    const target = path.join(nested, 'strict.json')
    durableWriteFile(target, '{"ok":true}', trackingIo)
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true })
    assert.equal(fsyncCalls.length, 2, '复制与写入各触发一次文件 fsync')

    fsyncFail = true
    const fsyncFailFile = path.join(nested, 'fsync-fail.json')
    assert.throws(() => durableWriteFile(fsyncFailFile, 'x', trackingIo), /EIO/)
    fs.rmSync(fsyncFailFile, { force: true })
    fsyncFail = false
    closeFail = true
    const closeFailFile = path.join(nested, 'close-fail.json')
    assert.throws(() => durableWriteFile(closeFailFile, 'x', trackingIo), /EBADF/, 'close 失败必须判定为写入失败')
    fs.rmSync(closeFailFile, { force: true })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

if (IS_LINUX) {
  test('Linux 真实文件系统：备份目录符号链接、祖先符号链接、真实路径嵌套、不安全权限与正常独立目录', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-realpath-test-'))
    try {
      const dataDir = path.join(root, 'data')
      const backupDir = path.join(root, 'backup')
      const { io } = makeVirtualFs()
      seedFixture(root, { dataDir, backupDir, io })
      fs.mkdirSync(path.join(backupDir, 'real', 'nested'), { recursive: true })
      fs.symlinkSync(dataDir, path.join(backupDir, 'escape-link'))
      fs.symlinkSync(path.join(backupDir, 'real'), path.join(backupDir, 'ancestor-link'))
      fs.mkdirSync(path.join(backupDir, 'unsafe'), { recursive: true })
      fs.chmodSync(path.join(backupDir, 'unsafe'), 0o777)

      const cases = [
        [path.join(backupDir, 'escape-link'), /符号链接/],
        [path.join(backupDir, 'ancestor-link', 'nested'), /符号链接/],
        [path.join(dataDir, 'uploads'), /内部/],
        [path.join(backupDir, 'unsafe'), /权限不安全/],
        [dataDir, /不得相同|内部/]
      ]
      for (const [candidate, reason] of cases) {
        assert.throws(() => assertBackupRealPaths(dataDir, candidate, io, { requireIndependentMounts: false }), reason)
        assert.equal(inspectPathChain(candidate, io).symlinks.length > 0, candidate.includes('link'))
      }
      const good = assertBackupRealPaths(dataDir, backupDir, io, { requireIndependentMounts: false })
      assert.equal(good.realData, fs.realpathSync.native(dataDir))
      assert.equal(good.realBackup, fs.realpathSync.native(backupDir))
      assert.equal(good.mountCheck, 'unavailable')

      // 模拟 realpath 指向数据目录内部（无符号链接的字符串路径）也必须被拒绝
      const aliasPath = path.join(backupDir, 'alias')
      fs.mkdirSync(aliasPath, { recursive: true })
      assert.throws(() => assertBackupRealPaths(
        dataDir,
        aliasPath,
        {
          ...io,
          realpathSync: Object.assign(
            target => target === aliasPath ? path.join(dataDir, 'uploads') : fs.realpathSync.native(target),
            { native: target => target === aliasPath ? path.join(dataDir, 'uploads') : fs.realpathSync.native(target) }
          )
        },
        { requireIndependentMounts: false }
      ), /真实路径位于数据目录内部/)
    } finally {
      fs.chmodSync(path.join(root, 'backup', 'unsafe'), 0o755)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

test('真实文件系统（Linux / Windows NTFS）：严格持久化迁移、22 类故障注入、回滚与陈旧锁恢复', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-migration-fault-test-'))
  const dataDir = path.join(root, 'data')
  const backupDir = path.join(root, 'backup')
  const reset = () => {
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(backupDir, { recursive: true, force: true })
    const { io, owners } = makeVirtualFs()
    seedFixture(root, { dataDir, backupDir, io })
    return { io, owners, options: baseOptions(dataDir, backupDir), snapshot: (uid = 0) => snapshotVolume(dataDir, backupDir, io, uid) }
  }

  const backupPersistenceFaults = [
    'backup-file-fsync', 'backup-file-close', 'backup-dir-fsync',
    'manifest-write', 'manifest-fsync', 'manifest-close',
    'backup-verified-write', 'backup-verified-fsync', 'backup-verified-close'
  ]
  const markerPersistenceFaults = [
    'marker-create', 'marker-write', 'marker-fsync', 'marker-close',
    'marker-chown', 'marker-chmod', 'marker-parent-fsync'
  ]

  try {
    // 正常迁移：备份与标记均严格持久化，重复迁移不得误删既有成功标记
    {
      const { io, options, snapshot } = reset()
      const before = snapshot()
      const result = await runMigration(options, { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
      assert.equal(result.ok, true)
      assert.equal(result.status, MIGRATION_STATUS.SUCCESS)
      assert.equal(result.verified.durableBackup, true)
      assert.equal(result.verified.durableMarker, true)
      assert.equal(result.marker.committed, true)
      assert.equal(result.lock.status, 'removed')
      const after = snapshot(10001)
      assert.equal(after.markerExists, true)
      assert.equal(after.lockExists, false)
      assert.deepEqual(after.tempMarkers, [])
      assert.equal(after.badOwners, 0)
      assert.equal(after.badModes, 0)
      assert.equal(after.dbHash, before.dbHash)
      assert.ok(after.backupCount >= 1)
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, MIGRATION_MARKER), 'utf8')).ok, true)
      const repeat = await runMigration(options, { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
      assert.equal(repeat.ok, false)
      assert.equal(repeat.status, MIGRATION_STATUS.PREFLIGHT_REJECTED)
      assert.match(repeat.message, /已存在迁移标记/)
      assert.equal(repeat.marker.status, 'present')
      assert.equal(snapshot(10001).markerExists, true, '重复迁移拒绝后既有成功标记必须保持')
    }

    // 备份持久化失败：绝不修改原始数据卷属主/权限，明确报告失败阶段，不提交标记
    for (const fault of backupPersistenceFaults) {
      const { io, options, snapshot } = reset()
      const before = snapshot()
      const result = await runMigration(options, {
        fsImpl: io,
        processUid: 0,
        faults: { ...createFaultHooks(fault), handleSignals: false }
      })
      const after = snapshot()
      assert.equal(result.ok, false, `${fault} 必须失败`)
      assert.equal(result.status, MIGRATION_STATUS.FAILED_ROLLBACK_NOT_NEEDED, `${fault} 状态不符`)
      assert.equal(result.verified.durableBackup, false, `${fault} 不得声明备份已持久化`)
      assert.equal(result.verified.durableMarker, false, `${fault} 不得声明标记已持久化`)
      assert.match(result.stage, /^(backup-|manifest:|backup-verified:)/, `${fault} 必须明确报告失败阶段：${result.stage}`)
      assert.equal(result.marker.committed, false, `${fault} 不得提交成功标记`)
      assert.equal(after.markerExists, false, `${fault} 不得留下成功标记文件`)
      assert.deepEqual(after.tempMarkers, [], `${fault} 临时标记必须被清理`)
      assert.equal(result.lock.status, 'removed')
      assert.equal(after.lockExists, false)
      assert.equal(after.dbHash, before.dbHash)
      assert.equal(after.badOwners, 0, `${fault} 备份未持久化时严禁修改原始数据属主`)
      assert.equal(after.badModes, 0, `${fault} 备份未持久化时严禁修改原始数据权限`)
      assert.ok(result.manualRecovery.some(s => s.includes('未严格持久化')), `${fault} 必须提示未完成备份不可用于恢复`)
    }

    // 成功标记持久化失败及 rename 后父目录 fsync 失败：清理本次标记并回滚属主
    for (const fault of markerPersistenceFaults) {
      const { io, options, snapshot } = reset()
      const before = snapshot()
      const result = await runMigration(options, {
        fsImpl: io,
        processUid: 0,
        faults: { ...createFaultHooks(fault), handleSignals: false }
      })
      const after = snapshot()
      assert.equal(result.ok, false, `${fault} 必须失败`)
      assert.equal(result.status, MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS, `${fault} 状态不符`)
      assert.equal(result.verified.durableBackup, true, `${fault} 备份应已持久化`)
      assert.equal(result.verified.durableMarker, false, `${fault} 不得伪报成功标记持久化`)
      assert.equal(result.marker.committed, false)
      assert.equal(after.markerExists, false, `${fault} 不得留下未严格持久化的成功标记`)
      assert.deepEqual(after.tempMarkers, [])
      assert.equal(after.lockExists, false)
      assert.equal(after.dbHash, before.dbHash)
      assert.equal(after.badOwners, 0, `${fault} 回滚后属主必须全部恢复`)
      assert.equal(after.badModes, 0, `${fault} 回滚后权限必须全部恢复`)
    }

    // 权限迁移/回滚/中断类故障
    const otherFaults = {
      'ownership-midway': MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS,
      'rollback-failure': MIGRATION_STATUS.FAILED_ROLLBACK_INCOMPLETE,
      'interrupt-after-backup': MIGRATION_STATUS.FAILED_ROLLBACK_NOT_NEEDED,
      'interrupt-before-marker-commit': MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS,
      'interrupt-after-ownership': MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS
    }
    for (const fault of Object.keys(otherFaults)) {
      const { io, options, snapshot } = reset()
      const before = snapshot()
      const result = await runMigration(options, {
        fsImpl: io,
        processUid: 0,
        faults: { ...createFaultHooks(fault), handleSignals: false }
      })
      const after = snapshot()
      assert.equal(result.ok, false, `${fault} 必须失败`)
      assert.equal(result.status, otherFaults[fault], `${fault} 状态不符`)
      assert.equal(result.verified.durableBackup, true, `${fault} 备份应已严格持久化`)
      assert.equal(result.verified.durableMarker, false, `${fault} 不得提交成功标记`)
      assert.equal(after.markerExists, false)
      assert.deepEqual(after.tempMarkers, [])
      assert.equal(after.lockExists, false)
      assert.equal(after.dbHash, before.dbHash)
      assert.ok(after.backupCount >= 1)
      if (fault === 'rollback-failure') {
        assert.equal(result.rollback.status, 'incomplete')
        assert.ok(result.rollback.errors.length >= 1)
        assert.ok(result.manualRecovery.some(s => s.includes('MANIFEST.json')))
        assert.ok(result.manualRecovery.some(s => s.includes('docker run')))
        assert.ok(after.badOwners > 0 || after.badModes > 0, '回滚不完整应保留未恢复项')
      } else if (fault === 'interrupt-after-backup') {
        assert.equal(result.rollback.status, 'not-needed', '备份持久化后中断无需回滚')
        assert.equal(after.badOwners, 0)
        assert.equal(after.badModes, 0)
      } else {
        assert.equal(result.rollback.status, 'success', `${fault} 应回滚成功`)
        assert.equal(after.badOwners, 0)
        assert.equal(after.badModes, 0)
      }
    }

    // 锁删除失败：如实报告、保留成功标记但声明清理失败，并输出人工恢复步骤
    {
      const { io, options, snapshot } = reset()
      const result = await runMigration(options, {
        fsImpl: io,
        processUid: 0,
        faults: { ...createFaultHooks('lock-unlink'), handleSignals: false }
      })
      assert.equal(result.ok, false)
      assert.equal(result.status, MIGRATION_STATUS.SUCCESS_CLEANUP_FAILED)
      assert.equal(result.verified.durableBackup, true)
      assert.equal(result.verified.durableMarker, true)
      assert.equal(result.marker.committed, true)
      assert.equal(result.lock.status, 'cleanup-failed')
      assert.ok(result.cleanupErrors.some(e => e.includes('lock-unlink')))
      assert.ok(result.manualRecovery.some(s => s.includes('.familyvault-migration.lock')))
      const after = snapshot(10001)
      assert.equal(after.markerExists, true)
      assert.equal(after.lockExists, true)
      assert.equal(io.lstatSync(path.join(dataDir, 'database.sqlite')).uid, 10001, '数据库属主已迁移')
      assert.equal(io.lstatSync(path.join(dataDir, MIGRATION_MARKER)).uid, 10001, '迁移标记属主已迁移')
      assert.equal(io.lstatSync(path.join(dataDir, LOCK_FILE)).uid, 0, '残留锁仍为 root:root 并已如实报告')
      assert.equal(after.dbHash, snapshot(10001).dbHash)
    }

    // 陈旧锁（死 PID）允许安全重试
    {
      const { io, options, snapshot } = reset()
      fs.writeFileSync(path.join(dataDir, LOCK_FILE), JSON.stringify({ pid: 999999, createdAt: '2020-01-01T00:00:00.000Z' }), { mode: 0o600 })
      const result = await runMigration(options, { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
      assert.equal(result.ok, true)
      assert.equal(result.lock.staleLockRecovered, true)
      assert.equal(result.lock.status, 'removed')
      const after = snapshot(10001)
      assert.equal(after.markerExists, true)
      assert.equal(after.lockExists, false)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
