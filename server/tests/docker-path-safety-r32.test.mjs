import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  MIGRATION_MARKER,
  LOCK_FILE,
  MIGRATION_STATUS,
  ROLLBACK_STATUS,
  assertBackupRealPaths,
  parseMountInfo,
  runMigration
} from '../../scripts/docker-volume-migrate.mjs'
import {
  ROOT_ERROR_CODE,
  IDENTITY_ERROR_CODE,
  PERMISSION_ERROR_CODE
} from '../../scripts/docker-permission-check.mjs'
import { enforceRuntimeDataGate, RUNTIME_DATA_GATE_ENV } from '../src/utils/runtimeDataGate.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const SCRIPT_PATH = path.join(ROOT, 'scripts/docker-volume-migrate.mjs')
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
      if (!target) throw new Error(`virtual fs unknown fd=${fd}`)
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

function seedFixture({ dataDir, backupDir, io }) {
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'media-archive'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'database.sqlite'), Buffer.concat([SQLITE_HEADER, Buffer.from('familyvault-r32-db')]))
  fs.writeFileSync(path.join(dataDir, 'uploads', 'a.bin'), Buffer.from('upload-content'))
  fs.writeFileSync(path.join(dataDir, 'media-archive', 'a.bin'), Buffer.from('archive-content'))
  fs.mkdirSync(backupDir, { recursive: true })
  fs.chmodSync(backupDir, 0o755)
  fs.chmodSync(dataDir, 0o755)
  for (const name of ['uploads', 'media-archive']) fs.chmodSync(path.join(dataDir, name), 0o755)
  for (const rel of ['database.sqlite', 'uploads/a.bin', 'media-archive/a.bin']) fs.chmodSync(path.join(dataDir, rel), 0o644)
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
}

function baseOptions(dataDir, backupDir) {
  return { dataDir, backupDir, expectedUid: 10001, expectedGid: 10001, fault: null }
}

function dbHash(dataDir) {
  return fs.readFileSync(path.join(dataDir, 'database.sqlite'))
}

test('第三十二阶段：Linux 挂载表同设备嵌套/相同挂载根拒绝，独立或兄弟挂载允许', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r32-mount-'))
  try {
    const dataDir = path.join(root, 'data')
    const backupDir = path.join(root, 'backup')
    fs.mkdirSync(dataDir)
    fs.mkdirSync(backupDir)
    if (process.platform !== 'win32') {
      fs.chmodSync(backupDir, 0o755)
      fs.chmodSync(dataDir, 0o755)
    }
    const makeIo = mountinfo => {
      const resolveReal = target => {
        const norm = path.resolve(target)
        if (norm === path.resolve(dataDir)) return '/app/data'
        if (norm === path.resolve(backupDir)) return '/backup'
        return norm
      }
      return {
        ...fs,
        realpathSync: Object.assign(resolveReal, { native: resolveReal }),
        existsSync(target) {
          if (target === '/proc/self/mountinfo') return true
          return fs.existsSync(target)
        },
        readFileSync(target, ...rest) {
          if (target === '/proc/self/mountinfo') return mountinfo
          return fs.readFileSync(target, ...rest)
        }
      }
    }
    const base = '25 1 0:24 / / rw,relatime overlay\n'

    const approved = [
      // 独立设备
      `${base}91 25 0:60 /volumes/data /app/data rw,relatime\n92 25 0:61 /volumes/backup /backup rw,relatime\n`,
      // 同设备但挂载根为兄弟目录（非嵌套）
      `${base}91 25 0:60 /volumes/data /app/data rw,relatime\n92 25 0:60 /volumes/backup /backup rw,relatime\n`
    ]
    for (const info of approved) {
      const result = assertBackupRealPaths(dataDir, backupDir, makeIo(info), { requireIndependentMounts: true })
      assert.match(result.mountCheck, /^independent:/)
    }
    assert.throws(() => assertBackupRealPaths(dataDir, backupDir,
      makeIo(`${base}91 25 0:60 /volumes/data /app/data rw,relatime\n92 25 0:60 /volumes/data/backups /backup rw,relatime\n`),
      { requireIndependentMounts: true }), /挂载根重叠/, '数据卷内子目录 bind mount 且同设备必须拒绝')
    assert.throws(() => assertBackupRealPaths(dataDir, backupDir,
      makeIo(`${base}91 25 0:60 /volumes/data /app/data rw,relatime\n92 25 0:60 /volumes/data /backup rw,relatime\n`),
      { requireIndependentMounts: true }), /挂载根相同/, '同设备相同非根挂载根必须拒绝')
    assert.throws(() => assertBackupRealPaths(dataDir, backupDir,
      makeIo('25 1 0:24 / / rw,relatime overlay\n91 25 0:24 / /app/data rw,relatime\n92 25 0:24 /sub /backup rw,relatime\n'),
      { requireIndependentMounts: true }), /挂载根重叠/)
    const parsed = parseMountInfo(`${base}91 25 0:60 /volumes/data/_data /app/data rw,relatime\n`)
    assert.equal(parsed[1].dev, '0:60')
    assert.equal(parsed[1].root, '/volumes/data/_data')

    // 第四十七阶段回归：64 位文件索引转 Number 精度舍入碰撞不得误拒独立目录，真实同 bigint inode 仍必须拒绝
    for (const [exactA, exactB, shouldReject] of [
      [9007199254740992001n, 9007199254740992003n, false], // 不同 64 位 inode 舍入成同一 Number → 不得误拒
      [9007199254740992001n, 9007199254740992001n, true]  // 精确 bigint 相同 → 必须拒绝
    ]) {
      const io = makeIo(`${base}91 25 0:60 /volumes/data /app/data rw,relatime\n92 25 0:61 /volumes/backup /backup rw,relatime\n`)
      const baseLstat = fs.lstatSync
      io.lstatSync = (p, opts) => {
        const st = baseLstat(p)
        st.ino = (opts && opts.bigint)
          ? (path.resolve(String(p)) === path.resolve(dataDir) ? exactA : exactB)
          : Number(exactA) // 模拟 Number 精度损失：两个不同 bigint 的 ino 在 Number 下相等且为非安全整数
        return st
      }
      const run = () => assertBackupRealPaths(dataDir, backupDir, io, { requireIndependentMounts: true })
      if (shouldReject) assert.throws(run, /指向同一文件系统对象/)
      else assert.doesNotThrow(run)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('第三十二阶段：锁异常保护（活动进程拒绝、损坏锁接管、归还被并发替换的新锁、属主不符拒绝）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r32-lock-'))
  try {
    const dataDir = path.join(root, 'data')
    const backupDir = path.join(root, 'backup')
    const lockPath = path.join(dataDir, LOCK_FILE)
    const reset = () => {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(backupDir, { recursive: true, force: true })
      const { io, owners } = makeVirtualFs()
      seedFixture({ dataDir, backupDir, io })
      return { io, owners }
    }

    // 活动 PID 锁：拒绝并发迁移，不修改锁文件与原数据
    {
      const { io } = reset()
      const active = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), nonce: 'active' })
      fs.writeFileSync(lockPath, active, { mode: 0o600 })
      const before = dbHash(dataDir)
      const result = await runMigration(baseOptions(dataDir, backupDir), { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
      assert.equal(result.ok, false)
      assert.equal(result.status, MIGRATION_STATUS.PREFLIGHT_REJECTED)
      assert.match(result.message, /已有活动迁移进程持有锁/)
      assert.equal(fs.readFileSync(lockPath, 'utf8'), active, '活动锁不得被删除或覆盖')
      assert.deepEqual(dbHash(dataDir), before)
      assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false)
    }

    // 损坏内容 + 死 PID 陈旧锁：可安全接管并最终迁移成功
    {
      const { io } = reset()
      fs.writeFileSync(lockPath, '{not-json', { mode: 0o600 })
      const result = await runMigration(baseOptions(dataDir, backupDir), { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
      assert.equal(result.ok, true)
      assert.equal(result.status, MIGRATION_STATUS.SUCCESS)
      assert.equal(result.lock.staleLockRecovered, true)
      assert.equal(fs.existsSync(lockPath), false)
      assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), true)
    }

    // 陈旧锁接管窗口：rename 取出的内容已被另一进程替换（与观察到的陈旧内容不同）→ 归还原锁并拒绝
    {
      const { io } = reset()
      const stale = JSON.stringify({ pid: 999999, createdAt: '2020-01-01T00:00:00.000Z', nonce: 'old' })
      fs.writeFileSync(lockPath, stale, { mode: 0o600 })
      let replaced = false
      const racingIo = {
        ...io,
        renameSync(oldPath, newPath) {
          if (!replaced && path.resolve(oldPath) === path.resolve(lockPath)) {
            replaced = true
            fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), nonce: 'concurrent' }), { mode: 0o600 })
          }
          return io.renameSync(oldPath, newPath)
        }
      }
      const result = await runMigration(baseOptions(dataDir, backupDir), { fsImpl: racingIo, processUid: 0, faults: { handleSignals: false } })
      assert.equal(result.ok, false)
      assert.equal(result.status, MIGRATION_STATUS.PREFLIGHT_REJECTED)
      assert.match(result.message, /并发迁移进程已创建新锁/)
      assert.equal(fs.existsSync(lockPath), true, '必须把误移的并发新锁归还原位')
      assert.match(fs.readFileSync(lockPath, 'utf8'), /concurrent/)
      assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false)
    }

    // 锁属主非当前用户：拒绝接管（Linux 具备 getuid 才可判定）
    if (IS_LINUX) {
      const { io } = reset()
      const stale = JSON.stringify({ pid: 999999, createdAt: '2020-01-01T00:00:00.000Z', nonce: 'old' })
      fs.writeFileSync(lockPath, stale, { mode: 0o600 })
      const foreignIo = {
        ...io,
        lstatSync(target) {
          if (path.resolve(target) === path.resolve(lockPath)) {
            const real = io.lstatSync(target)
            return Object.assign(Object.create(real), { uid: (process.getuid() || 0) + 4242 })
          }
          return io.lstatSync(target)
        }
      }
      const result = await runMigration(baseOptions(dataDir, backupDir), { fsImpl: foreignIo, processUid: 0, faults: { handleSignals: false } })
      assert.equal(result.ok, false)
      assert.match(result.message, /迁移锁属主不是当前用户/)
      assert.equal(fs.existsSync(lockPath), true)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('第三十二阶段：磁盘写入失败（ENOSPC）与权限不足（EPERM）清晰失败且不改/不误报', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r32-io-'))
  try {
    const dataDir = path.join(root, 'data')
    const backupDir = path.join(root, 'backup')
    const reset = () => {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(backupDir, { recursive: true, force: true })
      const { io, owners } = makeVirtualFs()
      seedFixture({ dataDir, backupDir, io })
      return { io, owners }
    }
    const snapshotBadOwners = io => {
      let bad = 0
      const stack = [dataDir]
      while (stack.length) {
        const current = stack.pop()
        const stat = io.lstatSync(current)
        if (stat.uid !== 0 || stat.gid !== 0) bad += 1
        for (const name of fs.readdirSync(current)) {
          const full = path.join(current, name)
          const child = io.lstatSync(full)
          if (child.isDirectory()) stack.push(full)
          else if (child.uid !== 0 || child.gid !== 0) bad += 1
        }
      }
      return bad
    }

    // 备份文件写入 ENOSPC：不得修改原数据、不得留下成功标记
    {
      const { io } = reset()
      const before = Buffer.from(dbHash(dataDir))
      const fdTargets = new Map()
      const enospcIo = {
        ...io,
        openSync(target, flags, ...rest) {
          const fd = io.openSync(target, flags, ...rest)
          fdTargets.set(fd, path.resolve(target))
          return fd
        },
        closeSync(fd) {
          fdTargets.delete(fd)
          return io.closeSync(fd)
        },
        writeSync(fd, buffer, offset, length, position) {
          const target = fdTargets.get(fd) || ''
          if (target.startsWith(path.resolve(backupDir))) {
            const err = new Error('ENOSPC: no space left on device')
            err.code = 'ENOSPC'
            throw err
          }
          return io.writeSync(fd, buffer, offset, length, position)
        }
      }
      const result = await runMigration(baseOptions(dataDir, backupDir), {
        fsImpl: enospcIo,
        processUid: 0,
        faults: { handleSignals: false }
      })
      assert.equal(result.ok, false)
      assert.equal(result.status, MIGRATION_STATUS.FAILED_ROLLBACK_NOT_NEEDED)
      assert.equal(result.verified.durableBackup, false)
      assert.equal(snapshotBadOwners(io), 0, '备份未持久化前不得修改原数据属主')
      assert.deepEqual(dbHash(dataDir), before)
      assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false)
      assert.ok(result.manualRecovery.some(s => s.includes('未严格持久化')))
    }

    // 权限不足（chmod 期间 EPERM）：已修改项必须回滚，标记不得提交
    {
      const { io } = reset()
      const before = Buffer.from(dbHash(dataDir))
      const fdTargets = new Map()
      let thrown = false
      const epermIo = {
        ...io,
        openSync(target, flags, ...rest) {
          const fd = io.openSync(target, flags, ...rest)
          fdTargets.set(fd, path.resolve(target))
          return fd
        },
        closeSync(fd) {
          fdTargets.delete(fd)
          return io.closeSync(fd)
        },
        fchmodSync(fd, mode) {
          const target = fdTargets.get(fd) || ''
          if (!thrown && target === path.resolve(dataDir, 'database.sqlite')) {
            thrown = true
            const err = new Error('EPERM: operation not permitted')
            err.code = 'EPERM'
            throw err
          }
          return io.fchmodSync(fd, mode)
        },
        chmodSync(target, mode) {
          if (!thrown && path.resolve(target) === path.resolve(dataDir, 'database.sqlite')) {
            thrown = true
            const err = new Error('EPERM: operation not permitted')
            err.code = 'EPERM'
            throw err
          }
          return io.chmodSync(target, mode)
        }
      }
      const result = await runMigration(baseOptions(dataDir, backupDir), {
        fsImpl: epermIo,
        processUid: 0,
        faults: { handleSignals: false }
      })
      assert.equal(thrown, true)
      assert.equal(result.ok, false)
      assert.equal(result.status, MIGRATION_STATUS.FAILED_ROLLBACK_SUCCESS)
      assert.equal(result.rollback.status, ROLLBACK_STATUS.COMPLETE)
      assert.equal(result.rollback.errors.length, 0)
      assert.equal(result.verified.durableMarker, false)
      assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false)
      assert.deepEqual(dbHash(dataDir), before)
      assert.equal(snapshotBadOwners(io), 0, '权限不足失败后属主必须完整回滚')
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('第三十二阶段：迁移中途进程异常退出（真实子进程 exit 9）后重启可接管陈旧锁并完成迁移', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r32-crash-'))
  try {
    const dataDir = path.join(root, 'data')
    const backupDir = path.join(root, 'backup')
    const { io } = makeVirtualFs()
    seedFixture({ dataDir, backupDir, io })
    const before = Buffer.from(dbHash(dataDir))
    const childCode = `
import { runMigration } from ${JSON.stringify(pathToFileURL(SCRIPT_PATH).href)}
const result = await runMigration({
  dataDir: process.env.FV_R32_DATA,
  backupDir: process.env.FV_R32_BACKUP,
  expectedUid: 10001,
  expectedGid: 10001,
  fault: null
}, {
  processUid: 0,
  faults: {
    handleSignals: false,
    beforeStep: async name => { if (name === 'after-backup-verified') process.exit(9) }
  }
})
process.exit(result.ok ? 0 : 2)
`
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      env: { ...process.env, FV_R32_DATA: dataDir, FV_R32_BACKUP: backupDir },
      encoding: 'utf8',
      timeout: 60000
    })
    assert.equal(child.status, 9, `子进程应在备份持久化后异常退出：status=${child.status} stderr=${child.stderr}`)
    const lockPath = path.join(dataDir, LOCK_FILE)
    assert.equal(fs.existsSync(lockPath), true, '异常退出后应残留迁移锁证据')
    assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false, '异常退出后不得存在成功标记')
    const backupsAfterCrash = fs.readdirSync(backupDir).filter(n => n.startsWith('familyvault-volume-backup-'))
    assert.equal(backupsAfterCrash.length, 1, '异常退出前已完成备份')
    assert.equal(fs.existsSync(path.join(backupDir, backupsAfterCrash[0], 'BACKUP_VERIFIED.json')), true)
    assert.deepEqual(dbHash(dataDir), before)

    // 重启后再次显式迁移：应接管陈旧锁并成功，既有备份保留不删除
    const result = await runMigration(baseOptions(dataDir, backupDir), { fsImpl: io, processUid: 0, faults: { handleSignals: false } })
    assert.equal(result.status, MIGRATION_STATUS.SUCCESS, `重启迁移应成功：${result.message || ''}`)
    assert.equal(result.lock.staleLockRecovered, true)
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), true)
    assert.deepEqual(dbHash(dataDir), before)
    const backupsAfter = fs.readdirSync(backupDir).filter(n => n.startsWith('familyvault-volume-backup-'))
    assert.ok(backupsAfter.length >= 2, '异常退出时保留的旧备份不得被删除')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('第三十二阶段：POSIX fd/O_NOFOLLOW 迁移阻断符号链接替换与目录替换（Linux 真实文件系统）', { skip: !IS_LINUX }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r32-toctou-'))
  try {
    const dataDir = path.join(root, 'data')
    const backupDir = path.join(root, 'backup')
    const outside = path.join(root, 'outside-file.txt')
    fs.writeFileSync(outside, 'victim', { mode: 0o644 })

    // 1) 在 applyEntryOwnership 取完 lstat 后把目标文件替换成指向目录外文件的符号链接
    {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(backupDir, { recursive: true, force: true })
      const { io, owners } = makeVirtualFs()
      seedFixture({ dataDir, backupDir, io })
      let swapped = false
      let stateRef = null
      const swapIo = {
        ...io,
        lstatSync(target) {
          const norm = path.resolve(target)
          if (!swapped && stateRef && stateRef.stage === 'ownership-entry:uploads/a.bin' &&
              norm === path.resolve(dataDir, 'uploads', 'a.bin')) {
            swapped = true
            const stat = io.lstatSync(target)
            fs.unlinkSync(target)
            fs.symlinkSync(outside, target)
            return stat
          }
          return io.lstatSync(target)
        }
      }
      const result = await runMigration(baseOptions(dataDir, backupDir), {
        fsImpl: swapIo,
        processUid: 0,
        faults: {
          handleSignals: false,
          wrapFs: (base, state) => { stateRef = state; return base }
        }
      })
      assert.equal(swapped, true)
      assert.equal(result.ok, false, '符号链接替换必须中止迁移')
      assert.notEqual(result.status, MIGRATION_STATUS.SUCCESS)
      assert.match(result.stage, /^ownership-file-chown:uploads\/a\.bin/, `失败阶段必须指向被替换条目：${result.stage}`)
      assert.equal(owners.get(path.resolve(outside)), undefined, '目录外目标文件绝不能被 chown')
      assert.equal(fs.lstatSync(outside).isFile(), true)
      assert.equal(fs.lstatSync(path.join(dataDir, 'uploads', 'a.bin')).isSymbolicLink(), true, '符号链接替换证据保留')
      assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false)
    }

    // 2) 在 applyEntryOwnership 取完 lstat 后把目录替换为新的同路径目录
    {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(backupDir, { recursive: true, force: true })
      const { io, owners } = makeVirtualFs()
      seedFixture({ dataDir, backupDir, io })
      const uploadsPath = path.join(dataDir, 'uploads')
      const movedPath = path.join(root, 'uploads-original')
      let swapped = false
      let stateRef = null
      const swapIo = {
        ...io,
        lstatSync(target) {
          if (!swapped && stateRef && stateRef.stage === 'ownership-entry:uploads' &&
              path.resolve(target) === path.resolve(uploadsPath)) {
            swapped = true
            const stat = io.lstatSync(target)
            fs.renameSync(uploadsPath, movedPath)
            fs.mkdirSync(uploadsPath)
            fs.writeFileSync(path.join(uploadsPath, 'a.bin'), Buffer.from('upload-content'))
            return stat
          }
          return io.lstatSync(target)
        }
      }
      const result = await runMigration(baseOptions(dataDir, backupDir), {
        fsImpl: swapIo,
        processUid: 0,
        faults: {
          handleSignals: false,
          wrapFs: (base, state) => { stateRef = state; return base }
        }
      })
      assert.equal(swapped, true)
      assert.equal(result.ok, false, '目录替换必须被发现并中止')
      assert.notEqual(result.status, MIGRATION_STATUS.SUCCESS)
      assert.match(result.message + result.stage, /被替换|类型改变/)
      const newOwner = owners.get(path.resolve(uploadsPath))
      assert.ok(!newOwner || newOwner.uid === 0, '替换目录不得被 chown 为 10001')
      assert.equal(fs.existsSync(path.join(movedPath, 'a.bin')), true, '原目录内容保留在旁路位置')
      assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(path.join(root, 'uploads-original'), { recursive: true, force: true })
  }
})

test('第三十二阶段：启动期应用层数据门禁与 Docker 运行时硬化配置', async () => {
  const env = { [RUNTIME_DATA_GATE_ENV]: '1' }
  const goodStatDir = { uid: 10001, gid: 10001, mode: 0o750, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false }
  const goodStatFile = { uid: 10001, gid: 10001, mode: 0o640, isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }
  const fakeFs = {
    constants: fs.constants,
    lstatSync: target => target.endsWith('database.sqlite') ? goodStatFile : goodStatDir,
    readdirSync: () => [],
    accessSync: () => {}
  }

  const disabled = await enforceRuntimeDataGate({ env: {}, fsImpl: fakeFs, processUid: 0, processGid: 0 })
  assert.equal(disabled.ok, true)
  assert.equal(disabled.skipped, true)

  const root = await enforceRuntimeDataGate({ env, fsImpl: fakeFs, processUid: 0, processGid: 0 })
  assert.equal(root.ok, false)
  assert.equal(root.code, ROOT_ERROR_CODE)

  const wrongUid = await enforceRuntimeDataGate({ env, fsImpl: fakeFs, processUid: 10002, processGid: 10001 })
  assert.equal(wrongUid.ok, false)
  assert.equal(wrongUid.code, IDENTITY_ERROR_CODE)

  const ok = await enforceRuntimeDataGate({
    env: { ...env, DATABASE_PATH: '/app/data/database.sqlite', UPLOAD_DIR: '/app/data/uploads', MEDIA_BACKUP_DIR: '/app/data/media-archive' },
    fsImpl: fakeFs, processUid: 10001, processGid: 10001
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.code, null)

  const badPerm = await enforceRuntimeDataGate({
    env: { ...env, DATABASE_PATH: '/app/data/database.sqlite', UPLOAD_DIR: '/app/data/uploads', MEDIA_BACKUP_DIR: '/app/data/media-archive' },
    fsImpl: {
      ...fakeFs,
      lstatSync: target => target.includes('/uploads') ? { ...goodStatDir, uid: 0, gid: 0 } : fakeFs.lstatSync(target)
    },
    processUid: 10001, processGid: 10001
  })
  assert.equal(badPerm.ok, false)
  assert.equal(badPerm.code, PERMISSION_ERROR_CODE)

  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8')
  assert.match(compose, /no-new-privileges:true/, 'compose 必须启用 no-new-privileges')
  assert.match(compose, /cap_drop:\s*\n\s*-\s*ALL/, 'compose 必须丢弃全部 Linux capabilities')
  assert.match(compose, /user:\s*"10001:10001"/, 'compose 必须固定非 root 用户')
  assert.doesNotMatch(compose, /privileged:\s*true/)
  assert.doesNotMatch(compose, /docker\.sock/, '禁止挂载宿主机 docker.sock')

  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /FAMILYVAULT_ENFORCE_DATA_GATE=1/, '镜像必须启用应用层启动门禁')
  assert.match(dockerfile, /USER familyvault/, '镜像必须切换到非 root 用户')
  assert.match(dockerfile, /HEALTHCHECK/)
  assert.doesNotMatch(dockerfile, /USER root|USER 0/)

  const entrypoint = fs.readFileSync(path.join(ROOT, 'scripts/docker-entrypoint.sh'), 'utf8')
  assert.match(entrypoint, /server\/src\/app/, '入口脚本必须拦截 app.js 变体包装绕过')
  assert.match(entrypoint, /\[ "\$1" = "node" \]/, '跳过开关仅允许 node 命令')
})

if (IS_LINUX) {
  test('第三十二阶段：入口脚本拒绝 sh 包装与 import app.js 的跳过开关绕过（Linux）', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r32-entry-'))
    try {
      fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true })
      fs.mkdirSync(path.join(tmp, 'server', 'src'), { recursive: true })
      fs.copyFileSync(path.join(ROOT, 'scripts/docker-entrypoint.sh'), path.join(tmp, 'scripts/docker-entrypoint.sh'))
      fs.copyFileSync(path.join(ROOT, 'scripts/docker-permission-check.mjs'), path.join(tmp, 'scripts/docker-permission-check.mjs'))
      fs.writeFileSync(path.join(tmp, 'server/src/app.js'), 'console.log("SERVICE_STARTED")\n')
      const entrypoint = path.join(tmp, 'scripts/docker-entrypoint.sh')
      const env = {
        ...process.env,
        DATABASE_PATH: path.join(tmp, 'missing/database.sqlite'),
        UPLOAD_DIR: path.join(tmp, 'missing/uploads'),
        MEDIA_BACKUP_DIR: path.join(tmp, 'missing/media-archive'),
        FAMILYVAULT_MIGRATION_HELPER: '1',
        FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK: '1'
      }
      const exec = args => spawnSync('sh', [entrypoint, ...args], { cwd: tmp, env, encoding: 'utf8', timeout: 15000 })
      const direct = exec(['node', 'server/src/app.js'])
      assert.notEqual(direct.status, 0)
      assert.match(direct.stdout + direct.stderr, /FAMILYVAULT_DATA_PERMISSION|FAMILYVAULT_IDENTITY_MISMATCH/)
      assert.doesNotMatch(direct.stdout, /SERVICE_STARTED/)

      const shellWrap = exec(['sh', '-c', 'node server/src/app.js'])
      assert.notEqual(shellWrap.status, 0, 'sh 包装不得跳过权限检查')
      assert.match(shellWrap.stdout + shellWrap.stderr, /FAMILYVAULT_DATA_PERMISSION|FAMILYVAULT_IDENTITY_MISMATCH/)
      assert.doesNotMatch(shellWrap.stdout, /SERVICE_STARTED/)

      const importWrap = exec(['node', '-e', "import('./server/src/app.js').then(()=>console.log('SERVICE_STARTED'))"])
      assert.notEqual(importWrap.status, 0, 'node -e 动态 import app.js 不得跳过权限检查')
      assert.match(importWrap.stdout + importWrap.stderr, /FAMILYVAULT_DATA_PERMISSION|FAMILYVAULT_IDENTITY_MISMATCH/)
      assert.doesNotMatch(importWrap.stdout, /SERVICE_STARTED/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
}
