// 第三十三阶段：共享数据卷并发修改检测与多迁移进程互斥测试
//
// 运行：node --test server/tests/docker-shared-volume-r33.test.mjs
//
// 覆盖：
// - 迁移期间数据卷文件被同 UID/共享卷写者并发修改 → 迁移后哈希复核检测到不一致，
//   明确失败、回滚属主并保留可恢复备份，绝不提交成功标记；
// - 两个迁移任务并发启动 → 活动锁持有者存在时第二个被拒绝，锁与数据不被破坏，
//   第一个完成后仍可正常提交成功标记；任何时刻只有一个迁移写者。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  MIGRATION_MARKER,
  LOCK_FILE,
  MIGRATION_STATUS,
  ROLLBACK_STATUS,
  runMigration
} from '../../scripts/docker-volume-migrate.mjs'

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1')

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
  fs.writeFileSync(path.join(dataDir, 'database.sqlite'), Buffer.concat([SQLITE_HEADER, Buffer.from('familyvault-r33-db')]))
  fs.writeFileSync(path.join(dataDir, 'uploads', 'a.bin'), Buffer.from('upload-content'))
  fs.writeFileSync(path.join(dataDir, 'media-archive', 'a.bin'), Buffer.from('archive-content'))
  fs.mkdirSync(backupDir, { recursive: true })
  if (process.platform !== 'win32') {
    fs.chmodSync(backupDir, 0o755)
    fs.chmodSync(dataDir, 0o755)
    for (const name of ['uploads', 'media-archive']) fs.chmodSync(path.join(dataDir, name), 0o755)
    for (const rel of ['database.sqlite', 'uploads/a.bin', 'media-archive/a.bin']) fs.chmodSync(path.join(dataDir, rel), 0o644)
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
}

function baseOptions(dataDir, backupDir) {
  return { dataDir, backupDir, expectedUid: 10001, expectedGid: 10001, fault: null }
}

function listBackups(backupDir) {
  return fs.readdirSync(backupDir).filter(n => n.startsWith('familyvault-volume-backup-'))
}

function snapshotBadOwners(io, dataDir, expectedUid, expectedGid) {
  let bad = 0
  const stack = [dataDir]
  while (stack.length) {
    const current = stack.pop()
    const stat = io.lstatSync(current)
    if (stat.uid !== expectedUid || stat.gid !== expectedGid) bad += 1
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name)
      const child = io.lstatSync(full)
      if (child.isDirectory()) stack.push(full)
      else if (child.uid !== expectedUid || child.gid !== expectedGid) bad += 1
    }
  }
  return bad
}

test('第三十三阶段：迁移期间数据卷被共享写者并发修改 → 哈希复核失败、回滚属主、不提交标记并保留备份证据', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r33-tamper-'))
  try {
    const dataDir = path.join(root, 'data')
    const backupDir = path.join(root, 'backup')
    const { io } = makeVirtualFs()
    seedFixture({ dataDir, backupDir, io })
    const dbBefore = fs.readFileSync(path.join(dataDir, 'database.sqlite'))
    const originalUpload = fs.readFileSync(path.join(dataDir, 'uploads', 'a.bin'))
    let tampered = false

    const result = await runMigration(baseOptions(dataDir, backupDir), {
      fsImpl: io,
      processUid: 0,
      faults: {
        handleSignals: false,
        beforeStep: async name => {
          if (name === 'ownership-applied' && !tampered) {
            tampered = true
            // 模拟同 UID/共享卷的另一进程在迁移窗口内改写媒体文件内容
            fs.writeFileSync(path.join(dataDir, 'uploads', 'a.bin'), Buffer.from('tampered-by-shared-writer'))
          }
        }
      }
    })

    assert.equal(tampered, true)
    assert.equal(result.ok, false, '并发修改后不得报告迁移成功')
    assert.equal(result.status, MIGRATION_STATUS.FAILED_ROLLBACK_INCOMPLETE)
    assert.match(result.message, /迁移后文件内容哈希与迁移前不一致/)
    assert.equal(result.verified.durableMarker, false)
    assert.equal(result.verified.hashes, false)
    assert.equal(result.verified.ownership, false)
    assert.equal(result.marker.status !== 'committed', true)
    assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false, '不得提交迁移成功标记')
    assert.equal(fs.existsSync(path.join(dataDir, LOCK_FILE)), false, '失败后应清理本次迁移锁')
    // 所有权已回滚，但回滚后的内容哈希复核发现被外部改写，明确报告 rollback-incomplete 供人工恢复
    assert.equal(result.rollback.status, ROLLBACK_STATUS.INCOMPLETE)
    const hashError = result.rollback.errors.find(e => String(e.rel).replace(/\\/g, '/') === 'uploads/a.bin' && e.phase === 'hash')
    assert.ok(hashError, `应记录内容哈希不一致：${JSON.stringify(result.rollback.errors)}`)
    assert.match(String(hashError.error), /hash-mismatch-after-rollback/)
    assert.equal(snapshotBadOwners(io, dataDir, 0, 0), 0, '失败后属主必须回滚到迁移前状态')
    assert.deepEqual(fs.readFileSync(path.join(dataDir, 'database.sqlite')), dbBefore)

    // 独立备份必须保留原始内容与可恢复证据，供人工恢复被篡改文件
    const backups = listBackups(backupDir)
    assert.equal(backups.length, 1)
    const backupRoot = path.join(backupDir, backups[0])
    assert.equal(fs.existsSync(path.join(backupRoot, 'MANIFEST.json')), true)
    assert.equal(fs.existsSync(path.join(backupRoot, 'BACKUP_VERIFIED.json')), true)
    assert.deepEqual(fs.readFileSync(path.join(backupRoot, 'uploads', 'a.bin')), originalUpload)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('第三十三阶段：多个迁移任务并发启动 → 活动锁互斥，第二个被拒绝且不破坏锁/数据，第一个正常完成', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-r33-race-'))
  try {
    const dataDir = path.join(root, 'data')
    const backupDir = path.join(root, 'backup')
    const { io } = makeVirtualFs()
    seedFixture({ dataDir, backupDir, io })
    const dbBefore = fs.readFileSync(path.join(dataDir, 'database.sqlite'))
    const lockPath = path.join(dataDir, LOCK_FILE)

    let releaseFirst
    const gate = new Promise(resolve => { releaseFirst = resolve })
    let markStarted
    const started = new Promise(resolve => { markStarted = resolve })

    const firstPromise = runMigration(baseOptions(dataDir, backupDir), {
      fsImpl: io,
      processUid: 0,
      faults: {
        handleSignals: false,
        beforeStep: async name => {
          if (name === 'after-backup-verified') {
            markStarted()
            await gate
          }
        }
      }
    })
    await started

    assert.equal(fs.existsSync(lockPath), true, '第一个迁移应持有活动锁')
    const lockBefore = fs.readFileSync(lockPath, 'utf8')

    const second = await runMigration(baseOptions(dataDir, backupDir), {
      fsImpl: io,
      processUid: 0,
      faults: { handleSignals: false }
    })
    assert.equal(second.ok, false, '并发迁移第二个不得成功')
    assert.equal(second.status, MIGRATION_STATUS.PREFLIGHT_REJECTED)
    assert.match(second.message, /已有活动迁移进程持有锁/)
    assert.equal(second.verified.durableMarker, false)
    assert.equal(fs.readFileSync(lockPath, 'utf8'), lockBefore, '第二个迁移不得删除或覆盖活动锁')
    assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), false)
    assert.equal(listBackups(backupDir).length, 1, '第二个迁移不得在第一个备份后写入冲突状态')

    releaseFirst()
    const first = await firstPromise
    assert.equal(first.ok, true, `第一个迁移应成功：${first.message || ''}`)
    assert.equal(first.status, MIGRATION_STATUS.SUCCESS)
    assert.equal(fs.existsSync(path.join(dataDir, MIGRATION_MARKER)), true)
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(listBackups(backupDir).length, 1)
    assert.deepEqual(fs.readFileSync(path.join(dataDir, 'database.sqlite')), dbBefore)
    assert.equal(snapshotBadOwners(io, dataDir, 10001, 10001), 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
