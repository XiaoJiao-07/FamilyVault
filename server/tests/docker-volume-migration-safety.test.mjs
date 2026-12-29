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
  ROLLBACK_STATUS,
  FAULT_NAMES,
  assertBackupRealPaths,
  assertBackupLocation,
  inspectPathChain,
  isInside,
  parseMountInfo,
  parseArgs,
  runMigration,
  createFaultHooks,
  copyFileDurable,
  durableWriteFile,
  fsyncDirStrict,
  fsyncFileStrict,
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
  const fdPaths = new Map()
  const io = {
    ...fs,
    openSync(target, flags, ...rest) {
      const fd = fs.openSync(target, flags, ...rest)
      fdPaths.set(fd, path.resolve(target))
      // 真实 Docker 迁移以 root 执行，独占创建（wx）的锁文件与临时标记属主为 root；
      // CI runner 的 OS UID 可能是 1001，因此在虚拟文件系统中显式记录虚拟属主。
      if (typeof flags === 'string' && flags.includes('x')) {
        owners.set(path.resolve(target), { uid: virtualUid, gid: virtualUid })
      }
      return fd
    },
    closeSync(fd) {
      fdPaths.delete(fd)
      return fs.closeSync(fd)
    },
    lstatSync(target) {
      const stat = fs.lstatSync(target)
      const owner = owners.get(path.resolve(target))
      return owner ? Object.assign(Object.create(stat), owner) : stat
    },
    chownSync(target, uid, gid) {
      owners.set(path.resolve(target), { uid, gid })
    },
    fchownSync(fd, uid, gid) {
      const target = fdPaths.get(fd)
      if (!target) throw new Error(`虚拟文件系统未跟踪 fd=${fd}`)
      owners.set(target, { uid, gid })
    },
    chmodSync(target, mode) {
      fs.chmodSync(target, mode)
    },
    fchmodSync(fd, mode) {
      fs.fchmodSync(fd, mode)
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

test('第三十四/四十六阶段（P3-3）：isInside 不误伤以 ".." 开头的合法子项，且正确识别父级/越界/绝对路径', () => {
  const parent = path.resolve('/srv/data')
  assert.equal(isInside(path.join(parent, '..foo'), parent), true, '以 .. 开头的合法子目录必须视为内部')
  assert.equal(isInside(path.join(parent, '..foo', 'bar'), parent), true)
  assert.equal(isInside(parent, parent), true, '路径与父级相同视为内部')
  assert.equal(isInside(path.dirname(parent), parent), false, '父级本身不得视为内部')
  assert.equal(isInside(path.join(path.dirname(parent), 'other'), parent), false, '兄弟目录不得视为内部')
  assert.equal(isInside(path.resolve('/etc/passwd'), parent), false, '任意外部路径不得视为内部')
  assert.throws(() => assertBackupLocation(parent, path.join(parent, '..foo')), /备份目录不得位于数据目录内部/, '..foo 真正位于数据目录内时必须拒绝')
})

test('第四十六阶段（P0 回归）：数据卷存在 .familyvault-instance.lock 时迁移必须前置拒绝，不创建锁/标记/备份且不修改数据', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-migration-instance-lock-'))
  try {
    const dataDir = path.join(root, 'data')
    const backupDir = path.join(root, 'backup')
    const { io } = makeVirtualFs()
    seedFixture(root, { dataDir, backupDir, io })
    const lockDir = path.join(dataDir, '.familyvault-instance.lock')
    fs.mkdirSync(lockDir, { mode: 0o700 })
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 4321, hostname: 'other-container' }), { mode: 0o600 })
    const dbBefore = crypto.createHash('sha256').update(fs.readFileSync(path.join(dataDir, 'database.sqlite'))).digest('hex')
    const result = await runMigration(baseOptions(dataDir, backupDir), { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
    assert.equal(result.ok, false)
    assert.equal(result.status, MIGRATION_STATUS.PREFLIGHT_REJECTED, '必须在前置阶段拒绝')
    assert.match(String(result.message), /familyvault-instance\.lock/, '错误信息必须明确指出实例锁目录')
    assert.equal(result.lock.status, 'not-created', '拒绝前不得创建迁移锁')
    assert.equal(result.marker.status, 'absent', '拒绝前不得创建迁移标记')
    assert.equal(fs.existsSync(lockDir), true, '拒绝迁移不得删除或改动实例锁目录')
    assert.equal(fs.existsSync(path.join(lockDir, 'owner.json')), true)
    assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false)
    assert.equal(fs.existsSync(path.join(dataDir, LOCK_FILE)), false)
    assert.equal(fs.readdirSync(backupDir).filter(n => n.startsWith('familyvault-volume-backup-')).length, 0, '拒绝前不得创建备份目录')
    const dbAfter = crypto.createHash('sha256').update(fs.readFileSync(path.join(dataDir, 'database.sqlite'))).digest('hex')
    assert.equal(dbAfter, dbBefore, '拒绝迁移不得修改数据库')
    assert.equal(fs.readFileSync(path.join(dataDir, 'uploads', 'a.bin'), 'utf8'), 'upload-content')
    assert.equal(io.lstatSync(dataDir).uid, 0, '拒绝迁移不得改动数据属主')
    assert.equal(fs.existsSync(path.join(dataDir, 'familyvault-volume-migrated.json')), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('故障注入点清单与参数门禁', () => {
  assert.deepEqual([...FAULT_NAMES].sort(), [
    'backup-dir-fsync', 'backup-file-close', 'backup-file-fsync',
    'backup-verified-close', 'backup-verified-fsync', 'backup-verified-write',
    'interrupt-after-backup', 'interrupt-after-ownership', 'interrupt-before-marker-commit',
    'interrupt-during-marker-unlink', 'interrupt-during-rollback',
    'lock-unlink', 'manifest-close', 'manifest-fsync', 'manifest-write',
    'marker-chmod', 'marker-chown', 'marker-close', 'marker-create',
    'marker-fsync', 'marker-parent-fsync', 'marker-unlink', 'marker-unlink-parent-fsync',
    'marker-write',
    'ownership-dir-close', 'ownership-dir-fsync',
    'ownership-file-chmod-fsync', 'ownership-file-chown-fsync', 'ownership-file-close',
    'ownership-midway',
    'rollback-dir-close', 'rollback-dir-fsync', 'rollback-failure',
    'rollback-file-close', 'rollback-file-fsync'
  ])
  assert.equal(FAULT_NAMES.size, 35, '第三十一阶段后故障注入点应为 35 项')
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

    // 普通文件严格 fsync：真实文件 fsync 成功；fsync/close 失败均必须抛出
    fsyncFileStrict(target, trackingIo, null, 'test-file')
    assert.equal(fsyncCalls.length, 3, 'fsyncFileStrict 必须对文件执行真实 fsync')
    fsyncFail = true
    assert.throws(() => fsyncFileStrict(target, trackingIo, null, 'test-file-fsync'), /EIO/, '文件 fsync 失败必须抛出')
    fsyncFail = false
    closeFail = true
    assert.throws(() => fsyncFileStrict(target, trackingIo, null, 'test-file-close'), /EBADF/, '文件 close 失败必须抛出')
    closeFail = false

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

test('真实文件系统（Linux / Windows NTFS）：35 类故障注入、权限元数据与回滚严格持久化、标记清理与陈旧锁恢复', async () => {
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
      assert.equal(result.rollback.status, ROLLBACK_STATUS.NOT_NEEDED)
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
      assert.equal(result.rollback.status, ROLLBACK_STATUS.COMPLETE, `${fault} 回滚必须持久化完成`)
      assert.equal(result.rollback.errors.length, 0)
      if (fault === 'marker-parent-fsync') {
        // marker rename 后失败 → 清理删除标记并严格 fsync 父目录成功，才可报告 removed
        assert.equal(result.marker.status, 'removed', '标记删除及父目录 fsync 成功必须报告 removed')
        assert.equal(result.marker.filePresent, false)
        assert.equal(result.cleanupErrors.length, 0)
      }
    }

    // 权限迁移中途失败与既有中断类故障
    const otherFaults = {
      'ownership-midway': MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS,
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
      if (fault === 'interrupt-after-backup') {
        assert.equal(result.rollback.status, ROLLBACK_STATUS.NOT_NEEDED, '备份持久化后中断无需回滚')
        assert.equal(after.badOwners, 0)
        assert.equal(after.badModes, 0)
      } else {
        assert.equal(result.rollback.status, ROLLBACK_STATUS.COMPLETE, `${fault} 应回滚完成并持久化`)
        assert.equal(result.rollback.errors.length, 0)
        assert.equal(after.badOwners, 0)
        assert.equal(after.badModes, 0)
      }
    }

    // 权限元数据严格持久化失败：普通文件 chown/chmod 后 fsync、文件 close、目录 fsync/close
    // 失败均必须回滚且回滚本身严格持久化；不得提交成功标记。
    const ownershipDurabilityFaults = [
      'ownership-file-chown-fsync', 'ownership-file-chmod-fsync', 'ownership-file-close',
      'ownership-dir-fsync', 'ownership-dir-close'
    ]
    for (const fault of ownershipDurabilityFaults) {
      const { io, options, snapshot } = reset()
      const before = snapshot()
      const result = await runMigration(options, {
        fsImpl: io,
        processUid: 0,
        faults: { ...createFaultHooks(fault), handleSignals: false }
      })
      const after = snapshot()
      assert.equal(result.ok, false, `${fault} 必须失败`)
      assert.equal(result.status, MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS, `${fault} 应回滚成功`)
      assert.match(result.stage, /^ownership-/, `${fault} 必须明确报告权限持久化失败阶段：${result.stage}`)
      assert.equal(result.verified.durableBackup, true)
      assert.equal(result.verified.durableMarker, false, `${fault} 不得提交成功标记`)
      assert.equal(result.marker.committed, false)
      assert.equal(result.rollback.status, ROLLBACK_STATUS.COMPLETE, `${fault} 回滚必须持久化完成`)
      assert.equal(result.rollback.errors.length, 0)
      assert.equal(result.cleanupErrors.length, 0)
      assert.equal(after.markerExists, false)
      assert.deepEqual(after.tempMarkers, [])
      assert.equal(after.lockExists, false)
      assert.equal(after.dbHash, before.dbHash)
      assert.equal(after.badOwners, 0, `${fault} 回滚后属主必须全部恢复`)
      assert.equal(after.badModes, 0, `${fault} 回滚后权限必须全部恢复`)
      assert.ok(after.backupCount >= 1)
    }

    // 根目录必须纳入权限元数据同步范围：仅在 fsync('ownership-dir:.') 注入失败，
    // 若根目录未同步则故障不会触发，迁移将错误成功。
    {
      const { io, options, snapshot } = reset()
      const result = await runMigration(options, {
        fsImpl: io,
        processUid: 0,
        faults: {
          handleSignals: false,
          beforeFsync: ctx => {
            if (ctx.stage !== 'ownership-dir:.') return
            const err = new Error('FAULT:root-dir-fsync 模拟根目录 fsync 失败')
            err.code = 'EIO'
            throw err
          }
        }
      })
      assert.equal(result.ok, false, '根目录 fsync 失败必须中止迁移')
      assert.equal(result.stage, 'ownership-dir:.', '必须明确报告根目录同步失败阶段')
      assert.equal(result.status, MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS)
      assert.equal(result.rollback.status, ROLLBACK_STATUS.COMPLETE)
      assert.equal(result.verified.durableMarker, false)
      const after = snapshot(0)
      assert.equal(after.markerExists, false)
      assert.equal(after.badOwners, 0)
      assert.equal(after.badModes, 0)
    }

    // 迁移标记删除与父目录 fsync：unlink 成功但父目录 fsync 失败/中断必须报告清理失败；
    // 标记 unlink 本身失败时标记残留为证据，下次运行不得误判迁移已完成。
    const markerCleanupFaults = {
      'marker-unlink': { markerPresent: true, label: 'marker-unlink:', interrupted: false },
      'marker-unlink-parent-fsync': { markerPresent: false, label: 'marker-unlink-parent-fsync:', interrupted: false },
      'interrupt-during-marker-unlink': { markerPresent: false, label: 'marker-unlink-parent-fsync:', interrupted: true }
    }
    for (const fault of Object.keys(markerCleanupFaults)) {
      const spec = markerCleanupFaults[fault]
      const { io, options, snapshot } = reset()
      const before = snapshot()
      const result = await runMigration(options, {
        fsImpl: io,
        processUid: 0,
        faults: { ...createFaultHooks(fault), handleSignals: false }
      })
      const after = snapshot()
      assert.equal(result.ok, false, `${fault} 必须失败`)
      assert.equal(result.status, MIGRATION_STATUS.FAILED_CLEANUP_FAILED, `${fault} 状态应为失败且清理失败`)
      assert.notEqual(result.status, MIGRATION_STATUS.SUCCESS)
      assert.equal(result.verified.durableBackup, true)
      assert.equal(result.verified.durableMarker, false)
      assert.equal(result.marker.committed, false)
      assert.equal(result.marker.status, 'cleanup-failed', `${fault} 标记清理失败必须如实报告`)
      assert.equal(result.marker.filePresent, spec.markerPresent, `${fault} 标记文件实际存在状态必须如实报告`)
      assert.equal(result.rollback.status, ROLLBACK_STATUS.CLEANUP_FAILED, `${fault} 回滚状态应为 cleanup-failed`)
      assert.equal(result.rollback.errors.length, 0, `${fault} 数据属主/权限回滚本身应完整`)
      assert.ok(result.cleanupErrors.some(e => e.includes(spec.label)), `${fault} 必须报告清理失败阶段：${result.cleanupErrors}`)
      assert.equal(result.cleanup.interrupted, spec.interrupted, `${fault} 清理中断标记不符`)
      assert.ok(result.manualRecovery.some(s => s.includes('MANIFEST.json')), `${fault} 必须保留备份与恢复说明`)
      assert.ok(result.manualRecovery.some(s => s.includes('迁移标记清理失败')), `${fault} 必须给出标记清理恢复步骤`)
      assert.equal(after.markerExists, spec.markerPresent, `${fault} 标记最终文件状态不符`)
      assert.deepEqual(after.tempMarkers, [])
      assert.equal(after.lockExists, false)
      assert.equal(after.dbHash, before.dbHash)
      assert.equal(io.lstatSync(path.join(dataDir, 'database.sqlite')).uid, 0, `${fault} 数据属主必须回滚为原属主`)
      assert.ok(after.backupCount >= 1, `${fault} 独立备份必须保留`)
      const latestBackup = fs.readdirSync(backupDir).filter(n => n.startsWith('familyvault-volume-backup-')).sort().pop()
      assert.equal(fs.existsSync(path.join(backupDir, latestBackup, 'BACKUP_VERIFIED.json')), true, `${fault} 备份证据必须保留`)

      if (fault === 'marker-unlink') {
        // 残留成功标记但数据未迁移完成：下次运行不得误判为已完成
        const next = await runMigration(options, { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
        assert.equal(next.ok, false, '残留不一致标记时下次运行不得报告成功')
        assert.equal(next.status, MIGRATION_STATUS.PREFLIGHT_REJECTED)
        assert.equal(next.marker.status, 'inconsistent', '残留标记与数据状态不一致必须标记为 inconsistent')
        assert.match(next.message, /未处于迁移完成状态/, '必须明确提示不得误判为已完成迁移')
        assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), true, '不得自动删除残留标记证据')
        assert.equal(next.backupDir, null, '不一致标记拒绝时不得创建新备份或修改数据')
        // 按人工恢复步骤清理残留标记后允许安全重试
        fs.unlinkSync(path.join(dataDir, MIGRATION_MARKER))
        const retry = await runMigration(options, { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
        assert.equal(retry.ok, true, '人工清理残留标记后应可安全重试成功')
        assert.equal(retry.status, MIGRATION_STATUS.SUCCESS)
      } else if (fault === 'interrupt-during-marker-unlink') {
        // 标记已删除但父目录 fsync 未确认；数据已完整回滚，重试应从零重新迁移并成功
        const retry = await runMigration(options, { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
        assert.equal(retry.ok, true, '清理失败且数据已回滚后必须允许安全重试')
        assert.equal(retry.status, MIGRATION_STATUS.SUCCESS)
      }
    }

    // 回滚严格持久化失败：文件/目录 fsync、close 失败及回滚中断均必须报告 rollback-incomplete，
    // 不得错误报告回滚成功；保留独立备份与恢复步骤。
    const rollbackDurabilityFaults = [
      'rollback-failure', 'rollback-file-fsync', 'rollback-file-close',
      'rollback-dir-fsync', 'rollback-dir-close', 'interrupt-during-rollback'
    ]
    for (const fault of rollbackDurabilityFaults) {
      const { io, options, snapshot } = reset()
      const before = snapshot()
      const result = await runMigration(options, {
        fsImpl: io,
        processUid: 0,
        faults: { ...createFaultHooks(fault), handleSignals: false }
      })
      const after = snapshot()
      assert.equal(result.ok, false, `${fault} 必须失败`)
      assert.equal(result.status, MIGRATION_STATUS.FAILED_ROLLBACK_INCOMPLETE, `${fault} 状态应为回滚不完整`)
      assert.equal(result.verified.durableBackup, true, `${fault} 备份必须已严格持久化并保留`)
      assert.equal(result.verified.durableMarker, false, `${fault} 不得提交成功标记`)
      assert.equal(result.rollback.status, ROLLBACK_STATUS.INCOMPLETE, `${fault} 回滚不得报告完整`)
      assert.ok(result.rollback.errors.length >= 1, `${fault} 必须逐项记录回滚失败`)
      assert.ok(result.manualRecovery.some(s => s.includes('MANIFEST.json')), `${fault} 必须保留备份恢复说明`)
      assert.ok(result.manualRecovery.some(s => s.includes('docker run')), `${fault} 必须输出可执行恢复命令`)
      assert.equal(after.markerExists, false)
      assert.deepEqual(after.tempMarkers, [])
      assert.equal(after.lockExists, false)
      assert.equal(after.dbHash, before.dbHash)
      assert.ok(after.backupCount >= 1)
      const latestBackup = fs.readdirSync(backupDir).filter(n => n.startsWith('familyvault-volume-backup-')).sort().pop()
      assert.equal(fs.existsSync(path.join(backupDir, latestBackup, 'BACKUP_VERIFIED.json')), true, `${fault} 备份证据必须保留`)
      if (fault === 'interrupt-during-rollback') {
        assert.equal(result.rollback.interrupted, true, '回滚中断必须如实标记')
        assert.equal(result.cleanup.interrupted, true)
        assert.ok(result.rollback.errors.some(e => e.phase === 'interrupted'), '必须记录回滚中断项')
        assert.ok(after.badOwners > 0, '回滚中断应保留未恢复条目')
        // 下次启动：数据卷未恢复完成且无成功标记，非 root 服务权限门禁必须拒绝启动
        const gate = validateDataPermissions({
          databasePath: path.join(dataDir, 'database.sqlite'),
          uploadDir: path.join(dataDir, 'uploads'),
          mediaBackupDir: path.join(dataDir, 'media-archive'),
          expectedUid: 10001,
          expectedGid: 10001,
          processUid: 10001,
          processGid: 10001,
          fsImpl: io
        })
        assert.equal(gate.ok, false, '回滚中断后的数据卷不得满足非 root 服务启动权限要求')
        assert.equal(gate.code, PERMISSION_ERROR_CODE)
      } else if (fault === 'rollback-failure') {
        assert.ok(after.badOwners > 0 || after.badModes > 0, '回滚不完整应保留未恢复项')
      } else {
        // fsync/close 失败：磁盘属主可能已写回，但持久化未确认，必须报告 rollback-incomplete
        const phases = result.rollback.errors.map(e => e.phase)
        assert.ok(phases.some(p => p === 'fsync' || p === 'fsync-close'), `${fault} 必须记录 fsync/close 失败阶段：${phases}`)
        if (fault === 'rollback-dir-fsync' || fault === 'rollback-dir-close') {
          assert.ok(result.rollback.errors.some(e => e.rel === '.'), `${fault} 必须覆盖根目录回滚同步失败`)
        }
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

      // 残留 root 属主锁属清理失败证据，不得使已完整迁移的合法标记被误判为 inconsistent；
      // 重复迁移必须先被标记前置检查拒绝，且不删除既有成功标记、不新建备份。
      const backupCountBefore = snapshot(10001).backupCount
      const repeat = await runMigration(options, { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
      assert.equal(repeat.ok, false, '存在成功标记时重复迁移必须被拒绝')
      assert.equal(repeat.status, MIGRATION_STATUS.PREFLIGHT_REJECTED)
      assert.equal(repeat.code, 'VOLUME_MIGRATION_PREFLIGHT_REJECTED')
      assert.equal(repeat.marker.status, 'present', '仅残留 root 锁时既有标记必须判定为 present 而非 inconsistent')
      assert.match(repeat.message, /已存在迁移标记/)
      assert.equal(repeat.backupDir, null, '重复迁移拒绝不得创建新备份')
      const afterRepeat = snapshot(10001)
      assert.equal(afterRepeat.markerExists, true, '重复迁移拒绝不得误删既有成功标记')
      assert.equal(afterRepeat.lockExists, true, '残留锁须保留为证据交由人工清理')
      assert.equal(afterRepeat.backupCount, backupCountBefore, '重复迁移拒绝不得新增备份目录')
      assert.equal(afterRepeat.dbHash, after.dbHash, '重复迁移拒绝不得修改数据')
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
