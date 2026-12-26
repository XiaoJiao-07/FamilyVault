// 第二十六阶段：媒体文件句柄关闭异常、临时文件清理真实性与目录符号链接安全
//
// 运行：node --test server/tests/media-handle-cleanup-safety.test.mjs
//
// 覆盖：
// - 临时文件 fsync 成功但 close 失败（备份/恢复）明确失败，不报告成功；
// - 源文件读取 / SHA-256 读取 close 失败，以及原始业务异常不被 close 异常覆盖；
// - 多文件句柄中一个 close 失败时，另一个句柄仍得到关闭尝试与清理；
// - 临时文件 unlink 失败（失败路径清理、落位后清理）真实记录 tempCleaned:false 与错误码；
// - 目标目录 fsync 失败后的回滚 unlink 失败真实记录 destinationRolledBack:false / RollbackFailed；
// - 符号链接目录（备份目录、来源目录、恢复目标、备份来源）拒绝备份/恢复，不写外部目录；
// - 正常目录（Linux 与 Windows NTFS 均适用）备份/恢复仍成功；
// - 家庭切换与归档恢复在符号链接/清理失败时被阻止，membership/归档/数据/原始文件不变。
//
// 所有文件读写仅在系统临时目录进行，绝不触碰生产 uploads / media-archive。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import { createMemoryDatabase } from '../src/models/database.js'
import {
  backupMediaFileSync,
  restoreMediaFileSync,
  sha256FileSync
} from '../src/services/mediaIntegrity.js'
import {
  joinFamily,
  restoreMembershipArchive,
  listMembershipArchives
} from '../src/services/familyJoin.js'

function tempRoot(prefix = 'fv-media-handle-safety-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function ioError(message, code = 'EIO') {
  const error = new Error(message)
  error.code = code
  return error
}

function writeMedia(uploadDir, filename, content) {
  fs.mkdirSync(uploadDir, { recursive: true })
  const filePath = path.join(uploadDir, filename)
  fs.writeFileSync(filePath, content)
  return { filePath, sha256: sha256(content), size: content.length }
}

function backupPathFor(backupDir, familyId, digest, filename) {
  return path.join(backupDir, String(familyId), digest, filename)
}

function tempArtifactsIn(dir) {
  if (!fs.existsSync(dir)) return []
  const found = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.includes('.tmp-')) found.push(full)
    }
  }
  walk(dir)
  return found
}

function createDirectorySymlink(targetDir, linkPath) {
  const absoluteTarget = path.resolve(targetDir)
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  fs.symlinkSync(absoluteTarget, linkPath, type)
}

/**
 * 包装真实 fs 做故障注入并记录事件/句柄。
 * closeSync 先真实关闭底层 fd（避免测试进程泄漏句柄），再依据 onClose 钩子返回值模拟 close 失败，
 * 以便验证实现是否在收到 close 错误后仍尝试关闭其他句柄并正确上报。
 */
function makeFaultFs(handlers = {}) {
  const events = []
  const fds = new Map()
  const fsImpl = {
    ...fs,
    openSync(target, flags, mode) {
      const p = path.resolve(String(target))
      if (handlers.onOpen) {
        const failure = handlers.onOpen({ path: p, flags, mode, events })
        if (failure) throw failure
      }
      const fd = mode === undefined ? fs.openSync(target, flags) : fs.openSync(target, flags, mode)
      let isDir = false
      try { isDir = fs.fstatSync(fd).isDirectory() } catch { isDir = false }
      const isTemp = !isDir && p.includes('.tmp-')
      const meta = {
        path: p,
        isDir,
        isTemp,
        kind: isDir ? 'dir' : (isTemp ? 'temp-file' : 'file')
      }
      fds.set(fd, meta)
      events.push(`open:${meta.kind}:${p}`)
      return fd
    },
    readSync(fd, ...args) {
      const meta = fds.get(fd) || { path: String(fd), kind: 'file', isDir: false, isTemp: false }
      if (handlers.onRead) {
        const failure = handlers.onRead({ fd, ...meta, events })
        if (failure) {
          events.push(`read-failed:${meta.kind}:${meta.path}`)
          throw failure
        }
      }
      return fs.readSync(fd, ...args)
    },
    writeSync(fd, ...args) {
      const meta = fds.get(fd) || { path: String(fd), kind: 'file', isDir: false, isTemp: false }
      if (handlers.onWrite) {
        const failure = handlers.onWrite({ fd, ...meta, events })
        if (failure) {
          events.push(`write-failed:${meta.kind}:${meta.path}`)
          throw failure
        }
      }
      return fs.writeSync(fd, ...args)
    },
    fsyncSync(fd) {
      const meta = fds.get(fd) || { path: String(fd), kind: 'file', isDir: false, isTemp: false }
      events.push(`fsync:${meta.kind}:${meta.path}`)
      if (handlers.onFsync) {
        const failure = handlers.onFsync({ fd, ...meta, events })
        if (failure) {
          events.push(`fsync-failed:${meta.kind}:${meta.path}`)
          throw failure
        }
      }
      return fs.fsyncSync(fd)
    },
    closeSync(fd) {
      const meta = fds.get(fd) || { path: String(fd), kind: 'file', isDir: false, isTemp: false }
      fds.delete(fd)
      events.push(`close-attempt:${meta.kind}:${meta.path}`)
      let realError = null
      try {
        fs.closeSync(fd)
      } catch (error) {
        realError = error
      }
      let injected = null
      if (handlers.onClose) {
        injected = handlers.onClose({ fd, ...meta, events })
      }
      if (injected) {
        events.push(`close-failed:${meta.kind}:${meta.path}`)
        throw injected
      }
      if (realError) throw realError
    },
    linkSync(src, dest) {
      const s = path.resolve(String(src))
      const d = path.resolve(String(dest))
      events.push(`link:${s}->${d}`)
      if (handlers.onLink) {
        const failure = handlers.onLink({ src: s, dest: d, events })
        if (failure) throw failure
      }
      return fs.linkSync(src, dest)
    },
    unlinkSync(target) {
      const p = path.resolve(String(target))
      events.push(`unlink:${p}`)
      if (handlers.onUnlink) {
        const failure = handlers.onUnlink({ path: p, events })
        if (failure) throw failure
      }
      return fs.unlinkSync(target)
    }
  }
  return { fsImpl, events, fds }
}

function setupFixture(prefix) {
  const root = tempRoot(prefix)
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  const content = Buffer.from(`phase26-media-handle-content-${prefix}`)
  const media = writeMedia(uploadDir, 'photo.jpg', content)
  return { root, uploadDir, backupDir, content, ...media }
}

function createBackupAndRestoreFixture(prefix) {
  const fixture = setupFixture(prefix)
  const backup = backupMediaFileSync({
    uploadDir: fixture.uploadDir,
    backupDir: fixture.backupDir,
    filename: 'photo.jpg',
    familyId: 1,
    expectedSha256: fixture.sha256,
    size: fixture.size
  })
  assert.equal(backup.ok, true, JSON.stringify(backup))
  const backupPath = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
  fs.unlinkSync(fixture.filePath)
  return { ...fixture, backupPath }
}

async function createFamilyFixture(content) {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1}]', 'v-A', 1)")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (2, 'family_members', '[{\"id\":2}]', 'v-B', 2)")
  db.run(
    'INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['photo.jpg', 'photo.jpg', 'image/jpeg', content.length, 'image', 1, 1, sha256(content)]
  )
  return db
}

function all(db, sql, params = []) {
  const stmt = db.prepare(sql)
  const rows = []
  try {
    stmt.bind(params)
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

/* ------------------------- P1：文件句柄关闭异常 ------------------------- */

test('P1 临时文件 fsync 成功但 close 失败（备份/恢复）：明确失败、两个句柄都尝试关闭、清理临时文件、无目标、源文件与备份不变', () => {
  // 1) 备份侧：临时文件 close 失败
  {
    const fixture = setupFixture('fv-p26-backup-temp-close-')
    try {
      const dest = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
      const ctx = makeFaultFs({
        onClose({ isTemp }) {
          if (isTemp) return ioError('simulated temp close EIO', 'EIO')
        }
      })
      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.match(result.error, /simulated temp close EIO/)
      assert.equal(result.errorCode, 'EIO')
      assert.equal(result.fileCloseFailed, true)
      assert.equal(result.fileCloseErrorCode, 'EIO')
      assert.equal(result.fileCloseTarget, path.resolve(ctx.events.find(e => e.startsWith('open:temp-file:')) ? ctx.events.find(e => e.startsWith('open:temp-file:')).slice('open:temp-file:'.length) : ''))
      assert.equal(result.tempCleaned, true, '清理成功才报告 tempCleaned:true')
      assert.equal(fs.existsSync(dest), false)
      assert.equal(tempArtifactsIn(fixture.backupDir).length, 0)
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
      const tempCloseIdx = ctx.events.indexOf(`close-attempt:temp-file:${result.fileCloseTarget}`)
      assert.ok(tempCloseIdx >= 0, '必须尝试关闭临时文件句柄')
      const sourceCloseAfter = ctx.events.some((e, idx) => idx > tempCloseIdx && e === `close-attempt:file:${path.resolve(fixture.filePath)}`)
      assert.equal(sourceCloseAfter, true, '临时文件关闭失败后仍必须关闭源文件句柄')
      assert.equal(ctx.fds.size, 0, '全部打开句柄都得到关闭尝试')
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 2) 恢复侧：临时文件 close 失败
  {
    const fixture = createBackupAndRestoreFixture('fv-p26-restore-temp-close-')
    try {
      const restoreDir = path.join(fixture.root, 'restored')
      const target = path.join(restoreDir, 'photo.jpg')
      const backupBefore = fs.readFileSync(fixture.backupPath)
      const ctx = makeFaultFs({
        onClose({ isTemp }) {
          if (isTemp) return ioError('simulated restore temp close EIO', 'EIO')
        }
      })
      const result = restoreMediaFileSync({
        uploadDir: restoreDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.match(result.error, /simulated restore temp close EIO/)
      assert.equal(result.errorCode, 'EIO')
      assert.equal(result.fileCloseFailed, true)
      assert.equal(result.fileCloseErrorCode, 'EIO')
      assert.equal(result.tempCleaned, true)
      assert.equal(result.restored, false)
      assert.equal(fs.existsSync(target), false)
      assert.equal(tempArtifactsIn(restoreDir).length, 0)
      assert.equal(fs.existsSync(fixture.backupPath), true)
      assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
      assert.equal(ctx.fds.size, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P1 源文件读取/SHA-256 读取 close 失败：明确失败且阻止备份/恢复；原始读写异常不被 close 异常覆盖', () => {
  // 1) sha256FileSync 直接调用：close 失败必须抛出而非返回摘要
  {
    const fixture = setupFixture('fv-p26-sha-close-')
    try {
      const ctx = makeFaultFs({
        onClose({ path: p }) {
          if (p === path.resolve(fixture.filePath)) return ioError('simulated sha close EBADF', 'EBADF')
        }
      })
      let thrown = null
      try {
        sha256FileSync(fixture.filePath, ctx.fsImpl)
      } catch (error) {
        thrown = error
      }
      assert.ok(thrown, 'sha256FileSync 在 close 失败时必须抛错')
      assert.match(thrown.message, /simulated sha close EBADF/)
      assert.equal(thrown.fileCloseFailed, true)
      assert.equal(thrown.fileCloseErrorCode, 'EBADF')
      assert.equal(thrown.fileCloseTarget, path.resolve(fixture.filePath))
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 2) 备份源文件 SHA-256 读取 close 失败：source-unreadable、无目标/临时残留、源文件不变
  {
    const fixture = setupFixture('fv-p26-backup-source-close-')
    try {
      const dest = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
      let sourceCloseCount = 0
      const ctx = makeFaultFs({
        onClose({ path: p }) {
          if (p === path.resolve(fixture.filePath)) {
            sourceCloseCount += 1
            if (sourceCloseCount === 1) return ioError('simulated source close EBADF', 'EBADF')
          }
        }
      })
      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'source-unreadable')
      assert.match(result.error, /simulated source close EBADF/)
      assert.equal(result.errorCode, 'EBADF')
      assert.equal(result.fileCloseFailed, true)
      assert.equal(result.fileCloseErrorCode, 'EBADF')
      assert.equal(result.fileCloseTarget, path.resolve(fixture.filePath))
      assert.equal(fs.existsSync(dest), false)
      assert.equal(tempArtifactsIn(fixture.backupDir).length, 0)
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
      assert.equal(ctx.fds.size, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 3) 恢复读取备份 SHA-256 close 失败：backup-unreadable、无目标、原始备份不变
  {
    const fixture = createBackupAndRestoreFixture('fv-p26-restore-backup-close-')
    try {
      const restoreDir = path.join(fixture.root, 'restored')
      const target = path.join(restoreDir, 'photo.jpg')
      const backupBefore = fs.readFileSync(fixture.backupPath)
      let backupCloseCount = 0
      const ctx = makeFaultFs({
        onClose({ path: p }) {
          if (p === path.resolve(fixture.backupPath)) {
            backupCloseCount += 1
            if (backupCloseCount === 1) return ioError('simulated backup read close EBADF', 'EBADF')
          }
        }
      })
      const result = restoreMediaFileSync({
        uploadDir: restoreDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-unreadable')
      assert.match(result.error, /simulated backup read close EBADF/)
      assert.equal(result.errorCode, 'EBADF')
      assert.equal(result.fileCloseFailed, true)
      assert.equal(result.fileCloseErrorCode, 'EBADF')
      assert.equal(result.fileCloseTarget, path.resolve(fixture.backupPath))
      assert.equal(fs.existsSync(target), false)
      assert.equal(fs.existsSync(fixture.backupPath), true)
      assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
      assert.equal(ctx.fds.size, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 4) 原始读取异常 + 关闭异常：读取异常必须保留为主动作错误，close 失败仅附加诊断
  {
    const fixture = setupFixture('fv-p26-original-error-preserved-')
    try {
      const ctx = makeFaultFs({
        onRead({ path: p }) {
          if (p === path.resolve(fixture.filePath)) return ioError('simulated primary read EIO', 'EIO')
        },
        onClose({ path: p }) {
          if (p === path.resolve(fixture.filePath)) return ioError('simulated secondary close EBADF', 'EBADF')
        }
      })
      let thrown = null
      try {
        sha256FileSync(fixture.filePath, ctx.fsImpl)
      } catch (error) {
        thrown = error
      }
      assert.ok(thrown)
      assert.match(thrown.message, /simulated primary read EIO/, '不得被 close 异常覆盖')
      assert.equal(thrown.errorCode, undefined)
      assert.equal(thrown.code, 'EIO')
      assert.equal(thrown.fileCloseFailed, true)
      assert.equal(thrown.fileCloseErrorCode, 'EBADF')
      assert.match(thrown.fileCloseError, /simulated secondary close EBADF/)
      assert.ok(Array.isArray(thrown.secondaryErrors) && thrown.secondaryErrors.length === 1)
      assert.equal(thrown.secondaryErrors[0].code, 'EBADF')
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 5) 备份临时文件 fsync 失败 + close 失败：原始 fsync 失败保留，close 失败附加，临时文件清理
  {
    const fixture = setupFixture('fv-p26-fsync-and-close-')
    try {
      const dest = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
      const ctx = makeFaultFs({
        onFsync({ isTemp }) {
          if (isTemp) return ioError('simulated primary temp fsync EIO', 'EIO')
        },
        onClose({ isTemp }) {
          if (isTemp) return ioError('simulated secondary temp close EBADF', 'EBADF')
        }
      })
      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.match(result.error, /simulated primary temp fsync EIO/, '原始 fsync 失败不得被 close 异常覆盖')
      assert.equal(result.errorCode, 'EIO')
      assert.equal(result.fileCloseFailed, true)
      assert.equal(result.fileCloseErrorCode, 'EBADF')
      assert.equal(result.tempCleaned, true)
      assert.equal(result.tempCreated, true)
      assert.equal(fs.existsSync(dest), false)
      assert.equal(tempArtifactsIn(fixture.backupDir).length, 0)
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
      assert.ok(Array.isArray(result.secondaryErrors) && result.secondaryErrors.some(e => e.code === 'EBADF'))
      assert.equal(ctx.fds.size, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P1 多文件句柄关闭：temp 关闭失败后仍关闭 source；source 关闭失败后仍关闭 temp 并清理临时文件；双 close 失败两个句柄均被尝试', () => {
  // 1) copy 阶段 source close 失败（第二次打开 source 的关闭）→ temp 句柄仍关闭并清理
  {
    const fixture = setupFixture('fv-p26-copy-source-close-')
    try {
      const dest = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
      let sourceCloseCount = 0
      const ctx = makeFaultFs({
        onClose({ path: p }) {
          if (p === path.resolve(fixture.filePath)) {
            sourceCloseCount += 1
            if (sourceCloseCount === 2) return ioError('simulated copy source close EIO', 'EIO')
          }
        }
      })
      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.match(result.error, /simulated copy source close EIO/)
      assert.equal(result.fileCloseFailed, true)
      assert.equal(result.fileCloseErrorCode, 'EIO')
      assert.equal(result.fileCloseTarget, path.resolve(fixture.filePath))
      assert.equal(result.fileCloseContext, 'source-file')
      assert.equal(result.tempCleaned, true)
      assert.equal(result.tempCreated, true)
      assert.equal(fs.existsSync(dest), false)
      assert.equal(tempArtifactsIn(fixture.backupDir).length, 0)
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
      const tempOpen = ctx.events.find(e => e.startsWith('open:temp-file:'))
      assert.ok(tempOpen, '应创建过临时文件')
      const tempPath = tempOpen.slice('open:temp-file:'.length)
      assert.ok(ctx.events.includes(`close-attempt:temp-file:${tempPath}`), 'source 关闭失败时仍必须关闭临时文件句柄')
      assert.equal(ctx.fds.size, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 2) copy 阶段 temp 与 source close 同时失败：两个句柄均被尝试关闭，首个 close 错误附带第二个诊断
  {
    const fixture = setupFixture('fv-p26-copy-both-close-')
    try {
      let sourceCloseCount = 0
      const ctx = makeFaultFs({
        onClose({ path: p, isTemp }) {
          if (isTemp) return ioError('simulated both temp close EIO', 'EIO')
          if (p === path.resolve(fixture.filePath)) {
            sourceCloseCount += 1
            if (sourceCloseCount === 2) return ioError('simulated both source close EBADF', 'EBADF')
          }
        }
      })
      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.fileCloseFailed, true)
      assert.equal(result.fileCloseErrorCode, 'EIO')
      assert.equal(result.fileCloseContext, 'temp-file')
      assert.equal(result.tempCleaned, true)
      assert.ok(Array.isArray(result.secondaryErrors) && result.secondaryErrors.some(e => e.code === 'EBADF'))
      const tempOpen = ctx.events.find(e => e.startsWith('open:temp-file:'))
      assert.ok(tempOpen)
      const tempPath = tempOpen.slice('open:temp-file:'.length)
      assert.ok(ctx.events.includes(`close-attempt:temp-file:${tempPath}`))
      assert.ok(ctx.events.filter(e => e === `close-attempt:file:${path.resolve(fixture.filePath)}`).length >= 2)
      assert.equal(ctx.fds.size, 0)
      assert.equal(tempArtifactsIn(fixture.backupDir).length, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

/* ----------------------- P2：临时文件清理真实性 ----------------------- */

test('P2 临时文件 unlink 失败（失败路径清理）：保留原始失败原因，记录 tempCleaned:false 与错误码，残留临时文件如实存在，不触碰目标/源文件', () => {
  const fixture = setupFixture('fv-p26-temp-unlink-fail-')
  try {
    const dest = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
    const ctx = makeFaultFs({
      onWrite({ isTemp }) {
        if (isTemp) return ioError('simulated primary temp write EIO', 'EIO')
      },
      onUnlink({ path: p }) {
        if (p.includes('.tmp-')) return ioError('simulated temp unlink EACCES', 'EACCES')
      }
    })
    const result = backupMediaFileSync({
      uploadDir: fixture.uploadDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256,
      size: fixture.size,
      fsImpl: ctx.fsImpl
    })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.status, 503)
    assert.equal(result.reason, 'backup-io-error')
    assert.match(result.error, /simulated primary temp write EIO/, '原始失败原因必须保留')
    assert.equal(result.errorCode, 'EIO')
    assert.equal(result.tempCleaned, false, 'unlink 失败不得报告 tempCleaned:true')
    assert.equal(result.tempCleanupFailed, true)
    assert.match(result.tempCleanupError, /simulated temp unlink EACCES/)
    assert.equal(result.tempCleanupErrorCode, 'EACCES')
    assert.equal(result.tempCreated, true)
    assert.equal(fs.existsSync(dest), false, '清理失败不得产生正式目标文件')
    assert.equal(tempArtifactsIn(fixture.backupDir).length, 1, 'unlink 失败时临时文件残留必须如实存在')
    assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P2 落位后临时文件 unlink 失败（备份/恢复）：不得报告成功，真实记录清理失败；不删除已落位的正式目标与原始备份', () => {
  // 1) 备份：link 成功 + 目录 fsync 成功，但临时文件 unlink 失败
  {
    const fixture = setupFixture('fv-p26-backup-postlink-unlink-')
    try {
      const dest = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
      const ctx = makeFaultFs({
        onUnlink({ path: p }) {
          if (p.includes('.tmp-')) return ioError('simulated post-link temp unlink EIO', 'EIO')
        }
      })
      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, '临时文件清理未完成不得报告备份成功')
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.tempCleaned, false)
      assert.equal(result.tempCleanupFailed, true)
      assert.equal(result.tempCleanupErrorCode, 'EIO')
      assert.equal(result.placed, true)
      assert.equal(result.destinationPersisted, true)
      assert.equal(fs.existsSync(dest), true, '不得为了清理临时文件删除刚落位的正式目标')
      assert.equal(sha256FileSync(dest), fixture.sha256)
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
      assert.equal(tempArtifactsIn(fixture.backupDir).length, 1)
      assert.ok(ctx.events.some(e => e.startsWith('fsync:dir:') && e.endsWith(path.dirname(dest))), '落位后仍执行了目标目录 fsync')
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 2) 恢复：link 成功 + 目标目录 fsync 成功，但临时文件 unlink 失败
  {
    const fixture = createBackupAndRestoreFixture('fv-p26-restore-postlink-unlink-')
    try {
      const restoreDir = path.join(fixture.root, 'restored')
      const target = path.join(restoreDir, 'photo.jpg')
      const backupBefore = fs.readFileSync(fixture.backupPath)
      const ctx = makeFaultFs({
        onUnlink({ path: p }) {
          if (p.includes('.tmp-')) return ioError('simulated restore post-link temp unlink EIO', 'EIO')
        }
      })
      const result = restoreMediaFileSync({
        uploadDir: restoreDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, '临时文件清理未完成不得报告恢复成功')
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.restored, false)
      assert.equal(result.tempCleaned, false)
      assert.equal(result.tempCleanupFailed, true)
      assert.equal(result.tempCleanupErrorCode, 'EIO')
      assert.equal(result.placed, true)
      assert.equal(result.destinationPersisted, true)
      assert.equal(fs.existsSync(target), true)
      assert.equal(sha256FileSync(target), fixture.sha256)
      assert.equal(fs.existsSync(fixture.backupPath), true)
      assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
      assert.equal(tempArtifactsIn(restoreDir).length, 1)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P2 目标链接回滚 unlink 失败（备份/恢复）：真实记录 destinationRolledBack:false 与回滚失败错误码，不伪称回滚成功，不破坏原始备份/源文件', () => {
  // 1) 备份：目标目录 fsync 失败 + 回滚目标链接 unlink 失败
  {
    const fixture = setupFixture('fv-p26-backup-rollback-fail-')
    try {
      const dest = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
      const destResolved = path.resolve(dest)
      const dirResolved = path.resolve(path.dirname(dest))
      let linked = false
      const ctx = makeFaultFs({
        onLink({ events }) {
          linked = true
          events.push('marker:linked')
        },
        onFsync({ path: p, isDir }) {
          if (isDir && linked && p === dirResolved) return ioError('simulated target dir fsync EIO', 'EIO')
        },
        onUnlink({ path: p }) {
          if (p === destResolved) return ioError('simulated rollback unlink EACCES', 'EACCES')
        }
      })
      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.directorySyncFailed, true)
      assert.equal(result.destinationRolledBack, false, '回滚 unlink 失败不得报告已回滚')
      assert.equal(result.destinationRollbackFailed, true)
      assert.match(result.destinationRollbackError, /simulated rollback unlink EACCES/)
      assert.equal(result.destinationRollbackErrorCode, 'EACCES')
      assert.equal(result.tempCleaned, true)
      assert.equal(fs.existsSync(dest), true, '回滚失败时目标链接仍存在，结果必须如实报告失败')
      assert.equal(sha256FileSync(dest), fixture.sha256)
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
      assert.equal(tempArtifactsIn(fixture.backupDir).length, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 2) 恢复：目标目录 fsync 失败 + 回滚目标链接 unlink 失败
  {
    const fixture = createBackupAndRestoreFixture('fv-p26-restore-rollback-fail-')
    try {
      const restoreDir = path.join(fixture.root, 'restored')
      fs.mkdirSync(restoreDir, { recursive: true })
      const target = path.join(restoreDir, 'photo.jpg')
      const targetResolved = path.resolve(target)
      const dirResolved = path.resolve(restoreDir)
      const backupBefore = fs.readFileSync(fixture.backupPath)
      let linked = false
      const ctx = makeFaultFs({
        onLink({ events }) {
          linked = true
          events.push('marker:linked')
        },
        onFsync({ path: p, isDir }) {
          if (isDir && linked && p === dirResolved) return ioError('simulated restore dir fsync EIO', 'EIO')
        },
        onUnlink({ path: p }) {
          if (p === targetResolved) return ioError('simulated restore rollback unlink EACCES', 'EACCES')
        }
      })
      const result = restoreMediaFileSync({
        uploadDir: restoreDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        fsImpl: ctx.fsImpl
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.restored, false)
      assert.equal(result.directorySyncFailed, true)
      assert.equal(result.destinationRolledBack, false)
      assert.equal(result.destinationRollbackFailed, true)
      assert.equal(result.destinationRollbackErrorCode, 'EACCES')
      assert.equal(result.tempCleaned, true)
      assert.equal(fs.existsSync(target), true)
      assert.equal(sha256FileSync(target), fixture.sha256)
      assert.equal(fs.existsSync(fixture.backupPath), true)
      assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
      assert.equal(tempArtifactsIn(restoreDir).length, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

/* ------------------------ P2：目录符号链接安全 ------------------------ */

test('P2 符号链接目录拒绝备份：备份目录/家庭子目录/上传来源指向外部目录时均拒绝，外部目录无写入、源文件与既有文件不变', () => {
  // 1) 备份根目录本身是符号链接
  {
    const fixture = setupFixture('fv-p26-backup-dir-symlink-')
    try {
      const external = path.join(fixture.root, 'external-backups')
      fs.mkdirSync(external, { recursive: true })
      const linkedBackupDir = path.join(fixture.root, 'media-archive-link')
      createDirectorySymlink(external, linkedBackupDir)
      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: linkedBackupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.directorySymlinkRejected, true)
      assert.equal(result.directorySymlinkPath, path.resolve(linkedBackupDir))
      assert.equal(fs.readdirSync(external).length, 0, '外部目录不得产生任何备份/临时文件')
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 2) 家庭子目录层级是符号链接，且外部目录已有内容一致的“既有备份”：仍必须拒绝，不得幂等成功
  {
    const fixture = setupFixture('fv-p26-backup-family-symlink-')
    try {
      fs.mkdirSync(fixture.backupDir, { recursive: true })
      const external = path.join(fixture.root, 'external-family')
      const externalLeaf = path.join(external, fixture.sha256)
      fs.mkdirSync(externalLeaf, { recursive: true })
      const externalFile = path.join(externalLeaf, 'photo.jpg')
      fs.writeFileSync(externalFile, fixture.content)
      const oldTime = new Date('2020-01-02T03:04:05Z')
      fs.utimesSync(externalFile, oldTime, oldTime)
      const mtimeBefore = fs.statSync(externalFile).mtimeMs
      const familyLink = path.join(fixture.backupDir, '1')
      createDirectorySymlink(external, familyLink)

      const result = backupMediaFileSync({
        uploadDir: fixture.uploadDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        size: fixture.size
      })
      assert.equal(result.ok, false, '符号链接路径不得报告幂等备份成功')
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.directorySymlinkRejected, true)
      assert.equal(result.directorySymlinkPath, path.resolve(familyLink))
      assert.equal(fs.statSync(externalFile).mtimeMs, mtimeBefore, '外部已有文件不得被修改')
      assert.deepEqual(fs.readFileSync(externalFile), fixture.content)
      assert.equal(tempArtifactsIn(external).length, 0)
      assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 3) 上传来源根目录是符号链接：拒绝从符号链接来源读取并备份
  {
    const root = tempRoot('fv-p26-backup-source-symlink-')
    try {
      const externalUploads = path.join(root, 'external-uploads')
      fs.mkdirSync(externalUploads, { recursive: true })
      const content = Buffer.from('phase26-symlinked-source-content')
      const sourceFile = path.join(externalUploads, 'photo.jpg')
      fs.writeFileSync(sourceFile, content)
      const digest = sha256(content)
      const uploadLink = path.join(root, 'uploads-link')
      createDirectorySymlink(externalUploads, uploadLink)
      const backupDir = path.join(root, 'media-archive')

      const result = backupMediaFileSync({
        uploadDir: uploadLink,
        backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: digest,
        size: content.length
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.directorySymlinkRejected, true)
      assert.equal(result.directorySymlinkPath, path.resolve(uploadLink))
      assert.equal(fs.existsSync(backupPathFor(backupDir, 1, digest, 'photo.jpg')), false)
      assert.equal(tempArtifactsIn(backupDir).length, 0)
      assert.deepEqual(fs.readFileSync(sourceFile), content)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test('P2 符号链接目录拒绝恢复：恢复目标目录/既有目标目录/备份来源目录指向外部目录时均拒绝，外部目录无写入、原始备份不变', () => {
  // 1) 恢复目标根目录是符号链接（目标缺失）
  {
    const fixture = createBackupAndRestoreFixture('fv-p26-restore-target-symlink-')
    try {
      const externalTargets = path.join(fixture.root, 'external-restore')
      fs.mkdirSync(externalTargets, { recursive: true })
      const restoreLink = path.join(fixture.root, 'restore-link')
      createDirectorySymlink(externalTargets, restoreLink)
      const backupBefore = fs.readFileSync(fixture.backupPath)
      const result = restoreMediaFileSync({
        uploadDir: restoreLink,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.restored, false)
      assert.equal(result.directorySymlinkRejected, true)
      assert.equal(result.directorySymlinkPath, path.resolve(restoreLink))
      assert.equal(fs.readdirSync(externalTargets).length, 0, '外部目标目录不得写入任何文件')
      assert.equal(fs.existsSync(fixture.backupPath), true)
      assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 2) 恢复目标根目录是符号链接，且外部已有内容一致的目标：必须拒绝而非幂等成功
  {
    const fixture = createBackupAndRestoreFixture('fv-p26-restore-existing-symlink-')
    try {
      const externalTargets = path.join(fixture.root, 'external-restore-existing')
      fs.mkdirSync(externalTargets, { recursive: true })
      const externalFile = path.join(externalTargets, 'photo.jpg')
      fs.writeFileSync(externalFile, fixture.content)
      const oldTime = new Date('2020-05-06T07:08:09Z')
      fs.utimesSync(externalFile, oldTime, oldTime)
      const mtimeBefore = fs.statSync(externalFile).mtimeMs
      const restoreLink = path.join(fixture.root, 'restore-link-existing')
      createDirectorySymlink(externalTargets, restoreLink)
      const backupBefore = fs.readFileSync(fixture.backupPath)

      const result = restoreMediaFileSync({
        uploadDir: restoreLink,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256
      })
      assert.equal(result.ok, false, '符号链接目标目录不得报告幂等恢复成功')
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.directorySymlinkRejected, true)
      assert.equal(result.directorySymlinkPath, path.resolve(restoreLink))
      assert.equal(fs.statSync(externalFile).mtimeMs, mtimeBefore)
      assert.deepEqual(fs.readFileSync(externalFile), fixture.content)
      assert.equal(tempArtifactsIn(externalTargets).length, 0)
      assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 3) 备份来源目录层级是符号链接（外部有内容一致备份）：拒绝恢复，不写目标、不改外部备份
  {
    const fixture = createBackupAndRestoreFixture('fv-p26-restore-backup-symlink-')
    try {
      // 将真实备份搬入外部目录，并在 backupDir 下用符号链接替代家庭层级
      const externalBackupRoot = path.join(fixture.root, 'external-backup-root')
      fs.mkdirSync(path.join(externalBackupRoot, fixture.sha256), { recursive: true })
      const externalBackupFile = path.join(externalBackupRoot, fixture.sha256, 'photo.jpg')
      fs.writeFileSync(externalBackupFile, fixture.content)
      fs.rmSync(fixture.backupDir, { recursive: true, force: true })
      fs.mkdirSync(fixture.backupDir, { recursive: true })
      const familyLink = path.join(fixture.backupDir, '1')
      createDirectorySymlink(externalBackupRoot, familyLink)
      const restoreDir = path.join(fixture.root, 'restored')
      const target = path.join(restoreDir, 'photo.jpg')

      const result = restoreMediaFileSync({
        uploadDir: restoreDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256
      })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.restored, false)
      assert.equal(result.directorySymlinkRejected, true)
      assert.equal(result.directorySymlinkPath, path.resolve(familyLink))
      assert.equal(fs.existsSync(target), false, '符号链接备份来源不得恢复出目标文件')
      assert.equal(fs.existsSync(restoreDir), false, '校验失败时不应创建恢复目录')
      assert.equal(fs.existsSync(externalBackupFile), true)
      assert.deepEqual(fs.readFileSync(externalBackupFile), fixture.content)
      assert.equal(tempArtifactsIn(restoreDir).length, 0)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P2 正常目录路径备份与恢复仍成功：tempCleaned:true、无临时残留、目录持久化与 SHA-256 校验正常（Linux/Windows NTFS 适用）', () => {
  const fixture = setupFixture('fv-p26-normal-dirs-ok-')
  try {
    const dest = backupPathFor(fixture.backupDir, 1, fixture.sha256, 'photo.jpg')
    const backupCtx = makeFaultFs()
    const backup = backupMediaFileSync({
      uploadDir: fixture.uploadDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256,
      size: fixture.size,
      fsImpl: backupCtx.fsImpl
    })
    assert.equal(backup.ok, true, JSON.stringify(backup))
    assert.equal(backup.status, 200)
    assert.equal(backup.created, true)
    assert.equal(backup.tempCleaned, true)
    assert.equal(fs.existsSync(dest), true)
    assert.equal(sha256FileSync(dest), fixture.sha256)
    assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.content)
    assert.equal(tempArtifactsIn(fixture.backupDir).length, 0)
    assert.equal(backupCtx.fds.size, 0)
    assert.ok(backupCtx.events.some(e => e.startsWith('close-attempt:temp-file:')), '临时文件句柄必须关闭')
    assert.ok(backupCtx.events.some(e => e.startsWith('fsync:dir:') && e.endsWith(path.resolve(path.dirname(dest)))), '落位后必须严格 fsync 目标目录')

    // 恢复：目标缺失时从备份恢复成功
    const restoreDir = path.join(fixture.root, 'restored')
    const target = path.join(restoreDir, 'photo.jpg')
    const restoreCtx = makeFaultFs()
    const backupBefore = fs.readFileSync(dest)
    const restored = restoreMediaFileSync({
      uploadDir: restoreDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256,
      fsImpl: restoreCtx.fsImpl
    })
    assert.equal(restored.ok, true, JSON.stringify(restored))
    assert.equal(restored.status, 200)
    assert.equal(restored.restored, true)
    assert.equal(restored.tempCleaned, true)
    assert.equal(sha256FileSync(target), fixture.sha256)
    assert.equal(fs.existsSync(dest), true)
    assert.deepEqual(fs.readFileSync(dest), backupBefore)
    assert.equal(tempArtifactsIn(restoreDir).length, 0)
    assert.equal(restoreCtx.fds.size, 0)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

/* ---------------------- P1-4：家庭切换与归档联动 ---------------------- */

test('P1-4 家庭切换前备份目录符号链接：阻止加入新家庭，membership/归档/family_data/media_files/源文件不变，外部目录无写入', async () => {
  const fixture = setupFixture('fv-p26-join-symlink-')
  try {
    const { root, uploadDir, backupDir, content, filePath, sha256: digest } = fixture
    const external = path.join(root, 'external-join-backup')
    fs.mkdirSync(external, { recursive: true })
    createDirectorySymlink(external, backupDir)
    const db = await createFamilyFixture(content)
    const familyDataBefore = JSON.stringify(all(db, 'SELECT * FROM family_data ORDER BY id'))
    const mediaBefore = JSON.stringify(all(db, 'SELECT * FROM media_files ORDER BY id'))
    const membershipsBefore = JSON.stringify(all(db, 'SELECT * FROM family_memberships ORDER BY id'))

    const joined = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(joined.ok, false, '符号链接备份目录必须阻止加入新家庭')
    assert.equal(joined.status, 503)
    assert.equal(joined.reason, 'media-backup-failed')
    assert.equal(joined.backup.ok, false)
    assert.equal(joined.backup.summary.failed, 1)
    assert.equal(joined.backup.summary.backedUp, 0)
    assert.equal(joined.backup.items[0].status, 'failed')
    assert.equal(joined.backup.items[0].reason, 'backup-io-error')
    assert.equal(joined.backup.items[0].directorySymlinkRejected, true)

    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
    assert.equal(JSON.stringify(all(db, 'SELECT * FROM family_memberships ORDER BY id')), membershipsBefore)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0, '备份失败不得产生归档记录')
    assert.equal(JSON.stringify(all(db, 'SELECT * FROM family_data ORDER BY id')), familyDataBefore)
    assert.equal(JSON.stringify(all(db, 'SELECT * FROM media_files ORDER BY id')), mediaBefore)
    assert.equal(fs.readdirSync(external).length, 0, '外部目录不得写入备份或临时文件')
    assert.deepEqual(fs.readFileSync(filePath), content)
    assert.equal(fs.existsSync(backupPathFor(backupDir, 1, digest, 'photo.jpg')), false)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-4 归档恢复时目标目录符号链接：媒体恢复失败阻止切换 membership，不新增归档、数据不变、不删除原始备份、外部目录无写入', async () => {
  const fixture = setupFixture('fv-p26-archive-restore-symlink-')
  try {
    const { root, uploadDir, backupDir, content, filePath, sha256: digest } = fixture
    const db = await createFamilyFixture(content)
    const joined = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(joined.ok, true, JSON.stringify(joined))
    const archiveId = listMembershipArchives(db, 1)[0].id
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    const backupBefore = fs.readFileSync(dest)
    const archiveCountBefore = all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c
    const familyDataBefore = JSON.stringify(all(db, 'SELECT * FROM family_data ORDER BY id'))
    const mediaBefore = JSON.stringify(all(db, 'SELECT * FROM media_files ORDER BY id'))

    // 移除原上传目录（含已删除源文件），以符号链接指向外部空目录
    fs.rmSync(uploadDir, { recursive: true, force: true })
    const external = path.join(root, 'external-archive-restore')
    fs.mkdirSync(external, { recursive: true })
    createDirectorySymlink(external, uploadDir)

    const restored = restoreMembershipArchive(db, {
      userId: 1,
      archiveId,
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir
    })
    assert.equal(restored.ok, false, '目标目录符号链接必须阻止归档恢复')
    assert.equal(restored.status, 503)
    assert.equal(restored.reason, 'media-restore-failed')
    assert.equal(restored.mediaRestore.ok, false)
    assert.equal(restored.mediaRestore.items[0].reason, 'backup-io-error')
    assert.equal(restored.mediaRestore.items[0].directorySymlinkRejected, true)

    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2, '媒体恢复失败不得切换 membership')
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, archiveCountBefore, '恢复失败不得新增归档')
    assert.equal(JSON.stringify(all(db, 'SELECT * FROM family_data ORDER BY id')), familyDataBefore)
    assert.equal(JSON.stringify(all(db, 'SELECT * FROM media_files ORDER BY id')), mediaBefore)
    assert.equal(fs.readdirSync(external).length, 0, '外部目录不得写入恢复目标或临时文件')
    assert.equal(fs.existsSync(dest), true, '恢复失败不得删除原始备份')
    assert.deepEqual(fs.readFileSync(dest), backupBefore)
    assert.equal(fs.existsSync(filePath), false)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})
