// 第二十五阶段：媒体备份与恢复的严格持久化验收测试
//
// 运行：cd server && node --test tests/media-durability.test.mjs
//
// 覆盖 P1-1 ~ P1-4：
// - 媒体备份/恢复的目录 open/fsync/close 任一步失败均明确失败（不再 best-effort 吞错）；
// - 本次新建目录层级按“父目录 → 各新建目录”顺序严格 fsync，文件落位后再严格 fsync 目标目录；
// - 备份/恢复目标目录 fsync 失败时回滚本次新创建的目标链接，不报告成功；
// - 不覆盖已有文件、不删除/修改源文件与原始备份；
// - 家庭切换前备份失败阻止加入且不产生归档，归档恢复媒体失败不切换 membership。
//
// 所有文件读写仅在系统临时目录进行，绝不触碰生产 uploads / media-archive。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import {
  backupMediaFileSync,
  restoreMediaFileSync,
  backupFamilyMediaSync,
  sha256FileSync
} from '../src/services/mediaIntegrity.js'
import {
  joinFamily,
  restoreMembershipArchive,
  listMembershipArchives
} from '../src/services/familyJoin.js'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function tempRoot(prefix = 'fv-media-durability-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function writeMedia(uploadDir, filename, content) {
  fs.mkdirSync(uploadDir, { recursive: true })
  const filePath = path.join(uploadDir, filename)
  fs.writeFileSync(filePath, content)
  return { filePath, sha256: sha256(content), size: content.length }
}

function backupPathFor(root, familyId, sha, filename) {
  return path.join(root, String(familyId), sha, filename)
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

function ioError(message, code = 'EIO') {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 包装真实 fs 做故障注入并记录持久化事件。
 * 通过 fstat 判定 fd 是否为目录；目录打开/fsync/close 均按真实路径记录。
 */
function makeFaultFs(handlers = {}) {
  const events = []
  const fds = new Map()
  const fsImpl = {
    ...fs,
    openSync(target, flags, mode) {
      const p = path.resolve(String(target))
      if (handlers.onOpen) handlers.onOpen({ path: p, flags, mode, events })
      const fd = mode === undefined ? fs.openSync(target, flags) : fs.openSync(target, flags, mode)
      let isDir = false
      try { isDir = fs.fstatSync(fd).isDirectory() } catch { isDir = false }
      const meta = { path: p, isDir, isTemp: p.includes('.tmp-') }
      fds.set(fd, meta)
      events.push(`${isDir ? 'dir-open' : 'file-open'}:${p}`)
      return fd
    },
    fsyncSync(fd) {
      const meta = fds.get(fd) || { path: String(fd), isDir: false, isTemp: false }
      if (meta.isDir) {
        events.push(`dir-fsync:${meta.path}`)
        if (handlers.onDirFsync) handlers.onDirFsync({ fd, path: meta.path, events })
      } else {
        events.push(`${meta.isTemp ? 'temp-fsync' : 'file-fsync'}:${meta.path}`)
        if (handlers.onFileFsync) handlers.onFileFsync({ fd, path: meta.path, isTemp: meta.isTemp, events })
      }
      return fs.fsyncSync(fd)
    },
    writeSync(fd, ...args) {
      const meta = fds.get(fd)
      if (meta?.isTemp) {
        events.push(`temp-write:${meta.path}`)
        if (handlers.onTempWrite) handlers.onTempWrite({ fd, path: meta.path, events })
      }
      return fs.writeSync(fd, ...args)
    },
    linkSync(src, dest) {
      const s = String(src)
      const d = String(dest)
      events.push(`link:${s}->${d}`)
      if (handlers.onLink) handlers.onLink({ src: s, dest: d, events })
      return fs.linkSync(src, dest)
    },
    unlinkSync(target) {
      const p = String(target)
      events.push(`unlink:${p}`)
      if (handlers.onUnlink) handlers.onUnlink({ path: p, events })
      return fs.unlinkSync(target)
    },
    closeSync(fd) {
      const meta = fds.get(fd)
      fds.delete(fd)
      if (meta) {
        events.push(`${meta.isDir ? 'dir-close' : (meta.isTemp ? 'temp-close' : 'file-close')}:${meta.path}`)
        if (meta.isDir && handlers.onDirClose) handlers.onDirClose({ fd, path: meta.path, events })
      }
      return fs.closeSync(fd)
    }
  }
  return { fsImpl, events }
}

function setupBackupFixture(prefix) {
  const root = tempRoot(prefix)
  const uploadDir = path.join(root, 'uploads')
  const backupDir = path.join(root, 'media-archive')
  const content = Buffer.from('phase25-media-durability-content')
  const media = writeMedia(uploadDir, 'photo.jpg', content)
  return { root, uploadDir, backupDir, content, ...media }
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
  const digest = sha256(content)
  db.run(
    'INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['photo.jpg', 'photo.jpg', 'image/jpeg', content.length, 'image', 1, 1, digest]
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

/* ------------------------------ P1-2 备份流程 ------------------------------ */

test('P1-2 备份成功：新建目录按父→子严格 fsync，临时文件写入+fsync、硬链接落位后目标目录严格 fsync；重启后备份仍存在且 SHA-256 正确', () => {
  const fixture = setupBackupFixture('fv-p25-backup-ok-')
  try {
    const { root, uploadDir, backupDir, content, filePath, sha256: digest, size } = fixture
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    const { fsImpl, events } = makeFaultFs()

    const result = backupMediaFileSync({
      uploadDir,
      backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: digest,
      size,
      fsImpl
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.status, 200)
    assert.equal(result.created, true)
    assert.equal(result.alreadyPresent, false)
    assert.equal(result.verified, true)
    assert.equal(result.noOverwrite, true)
    assert.equal(result.sha256, digest)
    assert.equal(result.backupRelativePath, `media-archive/1/${digest}/photo.jpg`)

    // 目标文件真实存在，内容/SHA 一致，源文件未被修改或删除
    assert.equal(fs.existsSync(dest), true)
    assert.deepEqual(fs.readFileSync(dest), content)
    assert.equal(sha256FileSync(dest), digest)
    assert.deepEqual(fs.readFileSync(filePath), content)
    assert.equal(tempArtifactsIn(backupDir).length, 0, '成功后不得残留临时文件')

    // 新建目录持久化顺序：root → backupDir → 1 → sha，然后临时文件落盘，再 link，最后目标目录再次严格 fsync
    const dirDest = path.dirname(dest)
    const dirFamily = path.join(backupDir, '1')
    const idx = p => events.indexOf(p)
    assert.ok(idx(`dir-fsync:${path.resolve(root)}`) >= 0, '新建顶层备份目录后必须 fsync 其父目录')
    assert.ok(idx(`dir-fsync:${path.resolve(backupDir)}`) > idx(`dir-fsync:${path.resolve(root)}`), '新建目录层级必须按父→子顺序 fsync')
    assert.ok(idx(`dir-fsync:${path.resolve(dirFamily)}`) > idx(`dir-fsync:${path.resolve(backupDir)}`))
    assert.ok(idx(`dir-fsync:${path.resolve(dirDest)}`) > idx(`dir-fsync:${path.resolve(dirFamily)}`), '目标目录需在新目录链上完成 fsync')
    const firstTempOpen = events.findIndex(e => e.startsWith('file-open:') && e.includes('.tmp-'))
    assert.ok(idx(`dir-fsync:${path.resolve(dirDest)}`) < firstTempOpen, '目录层级持久化必须先于临时文件写入')
    const linkIdx = events.findIndex(e => e.startsWith('link:'))
    const tempFsyncIdx = events.findIndex(e => e.startsWith('temp-fsync:'))
    assert.ok(linkIdx > tempFsyncIdx && tempFsyncIdx > firstTempOpen, '临时文件必须先写入并 fsync 后才硬链接落位')
    const lastDirFsyncDest = events.lastIndexOf(`dir-fsync:${path.resolve(dirDest)}`)
    assert.ok(lastDirFsyncDest > linkIdx, '硬链接落位后必须再次严格 fsync 目标目录')

    // 模拟“重启”：全新 Node 子进程重新从磁盘读取备份文件并校验 SHA-256
    const childScript = `
      const fs = require('fs')
      const crypto = require('crypto')
      const [target, expected] = process.argv.slice(1)
      const exists = fs.existsSync(target)
      const actual = exists ? crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') : null
      process.stdout.write(JSON.stringify({ exists, actual, expected, ok: exists && actual === expected }))
    `
    const child = JSON.parse(execFileSync(process.execPath, ['-e', childScript, dest, digest], { encoding: 'utf8' }))
    assert.equal(child.exists, true, '重启后备份文件仍必须存在')
    assert.equal(child.actual, digest)
    assert.equal(child.ok, true)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-2 已有正确备份重复备份：幂等成功并严格 fsync 目标目录；目录 fsync 失败时不得报告成功', () => {
  const fixture = setupBackupFixture('fv-p25-backup-repeat-')
  try {
    const { root, uploadDir, backupDir, content, sha256: digest, size } = fixture
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    const first = backupMediaFileSync({ uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size })
    assert.equal(first.ok, true)
    const oldTime = new Date('2022-03-04T05:06:07Z')
    fs.utimesSync(dest, oldTime, oldTime)
    const mtimeBefore = fs.statSync(dest).mtimeMs

    // 正常重复备份：幂等成功、不重写文件，但必须执行目标目录严格 fsync
    const { fsImpl, events } = makeFaultFs()
    const second = backupMediaFileSync({
      uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl
    })
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(second.created, false)
    assert.equal(second.alreadyPresent, true)
    assert.equal(fs.statSync(dest).mtimeMs, mtimeBefore, '已有备份不得重写')
    assert.ok(events.includes(`dir-fsync:${path.resolve(path.dirname(dest))}`), '幂等成功前必须严格 fsync 目标目录')
    assert.deepEqual(fs.readFileSync(dest), content)

    // 已存在匹配备份但目标目录 fsync 失败：不得报告成功
    const failing = makeFaultFs({
      onDirFsync({ path: p }) {
        if (p === path.resolve(path.dirname(dest))) throw ioError('simulated repeat dir fsync EIO', 'EIO')
      }
    })
    const failed = backupMediaFileSync({
      uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl: failing.fsImpl
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.status, 503)
    assert.equal(failed.reason, 'backup-io-error')
    assert.equal(failed.directorySyncFailed, true)
    assert.equal(failed.directorySyncStage, 'fsync')
    assert.equal(failed.errorCode, 'EIO')
    assert.equal(fs.statSync(dest).mtimeMs, mtimeBefore, '失败时已有备份不得被修改')
    assert.deepEqual(fs.readFileSync(dest), content)
    assert.deepEqual(fs.readFileSync(fixture.filePath), content)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-2 已有错误备份拒绝覆盖：backup-conflict 且已有备份、源文件保持原样', () => {
  const fixture = setupBackupFixture('fv-p25-backup-conflict-')
  try {
    const { root, uploadDir, backupDir, content, filePath, sha256: digest, size } = fixture
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const existing = Buffer.from('existing-wrong-backup-content')
    fs.writeFileSync(dest, existing)
    const result = backupMediaFileSync({
      uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal(result.reason, 'backup-conflict')
    assert.equal(result.noOverwrite, true)
    assert.deepEqual(fs.readFileSync(dest), existing, '已有错误备份不得被覆盖')
    assert.deepEqual(fs.readFileSync(filePath), content, '源文件不得被修改或删除')
    assert.equal(tempArtifactsIn(backupDir).length, 0)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-2 临时文件写入失败：明确失败、无目标文件、清理临时文件、源文件不变', () => {
  const fixture = setupBackupFixture('fv-p25-backup-write-fail-')
  try {
    const { root, uploadDir, backupDir, content, filePath, sha256: digest, size } = fixture
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    const { fsImpl, events } = makeFaultFs({
      onTempWrite() { throw ioError('simulated temp write EIO', 'EIO') }
    })
    const result = backupMediaFileSync({
      uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 503)
    assert.equal(result.reason, 'backup-io-error')
    assert.match(result.error, /simulated temp write EIO/)
    assert.equal(events.some(e => e.startsWith('link:')), false, '写入失败时不得执行硬链接落位')
    assert.equal(fs.existsSync(dest), false)
    assert.equal(tempArtifactsIn(backupDir).length, 0)
    assert.deepEqual(fs.readFileSync(filePath), content)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-2 临时文件 fsync 失败：明确失败、无目标文件、清理临时文件、源文件不变', () => {
  const fixture = setupBackupFixture('fv-p25-backup-fsync-fail-')
  try {
    const { root, uploadDir, backupDir, content, filePath, sha256: digest, size } = fixture
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    const { fsImpl, events } = makeFaultFs({
      onFileFsync({ isTemp }) {
        if (isTemp) throw ioError('simulated temp fsync EIO', 'EIO')
      }
    })
    const result = backupMediaFileSync({
      uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 503)
    assert.equal(result.reason, 'backup-io-error')
    assert.match(result.error, /simulated temp fsync EIO/)
    assert.equal(events.some(e => e.startsWith('link:')), false, 'fsync 失败时不得执行硬链接落位')
    assert.equal(fs.existsSync(dest), false)
    assert.equal(tempArtifactsIn(backupDir).length, 0)
    assert.deepEqual(fs.readFileSync(filePath), content)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-2 硬链接落位失败：EIO/EPERM/ENOTSUP 均明确失败、无目标文件、清理临时文件、源文件不变', () => {
  for (const code of ['EIO', 'EPERM', 'ENOTSUP']) {
    const fixture = setupBackupFixture(`fv-p25-backup-link-${code}-`)
    try {
      const { root, uploadDir, backupDir, content, filePath, sha256: digest, size } = fixture
      const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
      const { fsImpl, events } = makeFaultFs({
        onLink() { throw ioError(`simulated link failure ${code}`, code) }
      })
      const result = backupMediaFileSync({
        uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl
      })
      assert.equal(result.ok, false, `link ${code} 必须明确失败`)
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.errorCode, code)
      assert.match(result.error, new RegExp(`simulated link failure ${code}`))
      assert.equal(events.some(e => e.startsWith('link:')), true)
      assert.equal(fs.existsSync(dest), false)
      assert.equal(tempArtifactsIn(backupDir).length, 0)
      assert.deepEqual(fs.readFileSync(filePath), content)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P1-2 目标目录 fsync 失败：明确失败并回滚本次目标链接，不报告备份成功；不支持目录 fsync 同样 fail-closed', () => {
  for (const scenario of [
    { code: 'EIO', unsupported: false },
    { code: 'ENOTSUP', unsupported: true },
    { code: 'EINVAL', unsupported: true }
  ]) {
    const fixture = setupBackupFixture(`fv-p25-backup-dirsync-${scenario.code}-`)
    try {
      const { root, uploadDir, backupDir, content, filePath, sha256: digest, size } = fixture
      const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
      const destDir = path.resolve(path.dirname(dest))
      let linked = false
      const { fsImpl, events } = makeFaultFs({
        onLink({ events: current }) {
          linked = true
          current.push('marker:linked')
        },
        onDirFsync({ path: p }) {
          if (linked && p === destDir) throw ioError(`simulated target dir fsync ${scenario.code}`, scenario.code)
        }
      })
      const result = backupMediaFileSync({
        uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl
      })
      assert.equal(result.ok, false, `目录 fsync ${scenario.code} 不得报告备份成功`)
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.verified, false)
      assert.equal(result.directorySyncFailed, true)
      assert.equal(result.directorySyncUnsupported, scenario.unsupported)
      assert.equal(result.directorySyncStage, 'fsync')
      assert.equal(result.errorCode, scenario.code)
      assert.equal(result.destinationRolledBack, true, '目标目录 fsync 失败后应回滚本次刚创建的链接')
      assert.ok(events.indexOf('marker:linked') < events.lastIndexOf(`dir-fsync:${destDir}`), '必须在硬链接落位后执行目录 fsync')
      assert.equal(fs.existsSync(dest), false, '未获目录持久化确认的目标文件不得保留')
      assert.equal(tempArtifactsIn(backupDir).length, 0)
      assert.deepEqual(fs.readFileSync(filePath), content, '源文件不得被修改或删除')
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P1-2 新建目录父目录 fsync 失败：立即中止、不创建临时文件、无目标文件、源文件不变', () => {
  const fixture = setupBackupFixture('fv-p25-backup-parent-fail-')
  try {
    const { root, uploadDir, backupDir, content, filePath, sha256: digest, size } = fixture
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    const { fsImpl, events } = makeFaultFs({
      onDirFsync({ path: p }) {
        if (p === path.resolve(root)) throw ioError('simulated parent dir fsync EIO', 'EIO')
      }
    })
    const result = backupMediaFileSync({
      uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 503)
    assert.equal(result.reason, 'backup-io-error')
    assert.equal(result.directorySyncFailed, true)
    assert.equal(result.directorySyncStage, 'fsync')
    assert.equal(result.errorCode, 'EIO')
    assert.ok(events.includes(`dir-fsync:${path.resolve(root)}`), '必须先持久化新建顶层目录的父目录')
    assert.equal(events.some(e => e.startsWith('file-open:') && e.includes('.tmp-')), false, '父目录持久化失败时不得继续创建临时文件')
    assert.equal(fs.existsSync(dest), false)
    assert.equal(tempArtifactsIn(backupDir).length, 0)
    assert.deepEqual(fs.readFileSync(filePath), content)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-2 目录句柄打开失败与关闭失败：均明确失败并记录 directorySyncStage，不报告备份成功', () => {
  // 1) 目录打开失败（EACCES ∈ 不支持目录 fsync 错误码集合）
  {
    const fixture = setupBackupFixture('fv-p25-backup-open-fail-')
    try {
      const { root, uploadDir, backupDir, content, sha256: digest, size } = fixture
      const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
      const { fsImpl } = makeFaultFs({
        onOpen({ path: p }) {
          if (p === path.resolve(root)) throw ioError('simulated dir open EACCES', 'EACCES')
        }
      })
      const result = backupMediaFileSync({
        uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl
      })
      assert.equal(result.ok, false)
      assert.equal(result.directorySyncFailed, true)
      assert.equal(result.directorySyncStage, 'open')
      assert.equal(result.errorCode, 'EACCES')
      assert.equal(result.directorySyncUnsupported, true)
      assert.equal(fs.existsSync(dest), false)
      assert.deepEqual(fs.readFileSync(fixture.filePath), content)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
  // 2) 目录关闭失败（EIO）
  {
    const fixture = setupBackupFixture('fv-p25-backup-close-fail-')
    try {
      const { root, uploadDir, backupDir, content, sha256: digest, size } = fixture
      const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
      let failedOnce = false
      const { fsImpl } = makeFaultFs({
        onDirClose({ path: p }) {
          if (!failedOnce && p === path.resolve(root)) {
            failedOnce = true
            throw ioError('simulated dir close EIO', 'EIO')
          }
        }
      })
      const result = backupMediaFileSync({
        uploadDir, backupDir, filename: 'photo.jpg', familyId: 1, expectedSha256: digest, size, fsImpl
      })
      assert.equal(result.ok, false)
      assert.equal(result.directorySyncFailed, true)
      assert.equal(result.directorySyncStage, 'close')
      assert.equal(result.errorCode, 'EIO')
      assert.equal(fs.existsSync(dest), false)
      assert.deepEqual(fs.readFileSync(fixture.filePath), content)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P1-2 家庭级备份在目录 fsync 失败时返回明确失败摘要，不包含虚假成功项', async () => {
  const fixture = setupBackupFixture('fv-p25-backup-family-fail-')
  try {
    const { root, uploadDir, backupDir, content, sha256: digest } = fixture
    const db = await createFamilyFixture(content)
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    const { fsImpl } = makeFaultFs({
      onDirFsync({ path: p }) {
        if (p === path.resolve(root)) throw ioError('simulated family backup dir fsync EIO', 'EIO')
      }
    })
    const result = backupFamilyMediaSync(db, 1, { uploadDir, backupDir, fsImpl })
    assert.equal(result.ok, false)
    assert.equal(result.status, 503)
    assert.equal(result.reason, 'media-backup-failed')
    assert.equal(result.summary.failed, 1)
    assert.equal(result.summary.backedUp, 0)
    assert.equal(result.items[0].status, 'failed')
    assert.equal(result.items[0].verified, false)
    assert.equal(result.items[0].reason, 'backup-io-error')
    assert.equal(result.items[0].directorySyncFailed, true)
    assert.equal(result.items[0].directorySyncStage, 'fsync')
    assert.equal(fs.existsSync(dest), false)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

/* ------------------------------ P1-3 恢复流程 ------------------------------ */

function createBackupAndRestoreFixture(prefix) {
  const fixture = setupBackupFixture(prefix)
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
  // 模拟上传目录中的源文件丢失，仅剩备份可恢复
  fs.unlinkSync(fixture.filePath)
  return { ...fixture, backupPath }
}

test('P1-3 备份缺失或 SHA-256 不匹配：明确失败、不创建目标文件、不删除或修改备份', () => {
  {
    const fixture = setupBackupFixture('fv-p25-restore-missing-')
    try {
      const restoreDir = path.join(fixture.root, 'restored')
      const result = restoreMediaFileSync({
        uploadDir: restoreDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256
      })
      assert.equal(result.ok, false)
      assert.equal(result.status, 404)
      assert.equal(result.reason, 'backup-missing')
      assert.equal(fs.existsSync(path.join(restoreDir, 'photo.jpg')), false)
      assert.equal(fs.existsSync(restoreDir), false, '备份缺失时不应提前创建恢复目录')
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
  {
    const fixture = createBackupAndRestoreFixture('fv-p25-restore-hash-')
    try {
      const tampered = Buffer.from('tampered-backup-bytes-must-not-restore')
      fs.writeFileSync(fixture.backupPath, tampered)
      const restoreDir = path.join(fixture.root, 'restored')
      const result = restoreMediaFileSync({
        uploadDir: restoreDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256
      })
      assert.equal(result.ok, false)
      assert.equal(result.status, 409)
      assert.equal(result.reason, 'backup-hash-mismatch')
      assert.notEqual(result.verified, true)
      assert.equal(fs.existsSync(path.join(restoreDir, 'photo.jpg')), false)
      assert.equal(fs.existsSync(fixture.backupPath), true, '恢复失败不得删除原始备份')
      assert.deepEqual(fs.readFileSync(fixture.backupPath), tampered, '备份内容保持原样不被改写')
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P1-3 恢复临时文件 fsync 失败：明确失败、无目标文件、清理临时文件、原始备份不变', () => {
  const fixture = createBackupAndRestoreFixture('fv-p25-restore-temp-fsync-')
  try {
    const restoreDir = path.join(fixture.root, 'restored')
    const target = path.join(restoreDir, 'photo.jpg')
    const backupBefore = fs.readFileSync(fixture.backupPath)
    const { fsImpl, events } = makeFaultFs({
      onFileFsync({ isTemp }) {
        if (isTemp) throw ioError('simulated restore temp fsync EIO', 'EIO')
      }
    })
    const result = restoreMediaFileSync({
      uploadDir: restoreDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256,
      fsImpl
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 503)
    assert.equal(result.reason, 'backup-io-error')
    assert.match(result.error, /simulated restore temp fsync EIO/)
    assert.equal(events.some(e => e.startsWith('link:')), false, 'fsync 失败时不得落位目标文件')
    assert.equal(fs.existsSync(target), false)
    assert.equal(tempArtifactsIn(restoreDir).length, 0)
    assert.equal(fs.existsSync(fixture.backupPath), true)
    assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-3 恢复目标目录 fsync 失败：明确失败并回滚目标链接，不报告恢复成功；备份保持原样', () => {
  for (const scenario of [
    { code: 'EIO', unsupported: false },
    { code: 'ENOTSUP', unsupported: true }
  ]) {
    const fixture = createBackupAndRestoreFixture(`fv-p25-restore-dirsync-${scenario.code}-`)
    try {
      const restoreDir = path.join(fixture.root, 'restored')
      fs.mkdirSync(restoreDir, { recursive: true })
      const target = path.join(restoreDir, 'photo.jpg')
      const backupBefore = fs.readFileSync(fixture.backupPath)
      const restoreDirResolved = path.resolve(restoreDir)
      let linked = false
      const { fsImpl } = makeFaultFs({
        onLink({ events }) {
          linked = true
          events.push('marker:linked')
        },
        onDirFsync({ path: p }) {
          if (linked && p === restoreDirResolved) {
            throw ioError(`simulated restore target dir fsync ${scenario.code}`, scenario.code)
          }
        }
      })
      const result = restoreMediaFileSync({
        uploadDir: restoreDir,
        backupDir: fixture.backupDir,
        filename: 'photo.jpg',
        familyId: 1,
        expectedSha256: fixture.sha256,
        fsImpl
      })
      assert.equal(result.ok, false, `恢复目标目录 fsync ${scenario.code} 不得报告成功`)
      assert.equal(result.status, 503)
      assert.equal(result.reason, 'backup-io-error')
      assert.equal(result.restored, false)
      assert.equal(result.verified, false)
      assert.equal(result.directorySyncFailed, true)
      assert.equal(result.directorySyncUnsupported, scenario.unsupported)
      assert.equal(result.directorySyncStage, 'fsync')
      assert.equal(result.errorCode, scenario.code)
      assert.equal(result.destinationRolledBack, true)
      assert.equal(fs.existsSync(target), false, '未获目录持久化确认的恢复目标不得保留')
      assert.equal(tempArtifactsIn(restoreDir).length, 0)
      assert.equal(fs.existsSync(fixture.backupPath), true, '恢复失败不得删除原始备份')
      assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('P1-3 恢复目录创建持久化失败（父目录 fsync 失败）：立即中止、不创建目标文件、备份不变', () => {
  const fixture = createBackupAndRestoreFixture('fv-p25-restore-create-fail-')
  try {
    const restoreRoot = path.join(fixture.root, 'restored')
    const restoreDir = path.join(restoreRoot, 'uploads')
    const target = path.join(restoreDir, 'photo.jpg')
    const backupBefore = fs.readFileSync(fixture.backupPath)
    const { fsImpl, events } = makeFaultFs({
      onDirFsync({ path: p }) {
        if (p === path.resolve(fixture.root)) throw ioError('simulated restore parent dir fsync EIO', 'EIO')
      }
    })
    const result = restoreMediaFileSync({
      uploadDir: restoreDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256,
      fsImpl
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 503)
    assert.equal(result.reason, 'backup-io-error')
    assert.equal(result.directorySyncFailed, true)
    assert.equal(result.directorySyncStage, 'fsync')
    assert.equal(result.errorCode, 'EIO')
    assert.ok(events.includes(`dir-fsync:${path.resolve(fixture.root)}`), '新建恢复目录后必须 fsync 其父目录')
    assert.equal(events.some(e => e.startsWith('file-open:') && e.includes('.tmp-')), false, '目录持久化失败时不得创建临时文件')
    assert.equal(fs.existsSync(target), false)
    assert.equal(tempArtifactsIn(restoreRoot).length, 0)
    assert.equal(fs.existsSync(fixture.backupPath), true)
    assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-3 恢复目录句柄关闭失败：明确失败、不报告恢复成功、不创建目标文件、备份不变', () => {
  const fixture = createBackupAndRestoreFixture('fv-p25-restore-close-fail-')
  try {
    const restoreDir = path.join(fixture.root, 'restored')
    fs.mkdirSync(restoreDir, { recursive: true })
    const target = path.join(restoreDir, 'photo.jpg')
    const backupBefore = fs.readFileSync(fixture.backupPath)
    let failedOnce = false
    const { fsImpl } = makeFaultFs({
      onDirClose({ path: p }) {
        if (!failedOnce && p === path.resolve(restoreDir)) {
          failedOnce = true
          throw ioError('simulated restore dir close EIO', 'EIO')
        }
      }
    })
    const result = restoreMediaFileSync({
      uploadDir: restoreDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256,
      fsImpl
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 503)
    assert.equal(result.directorySyncFailed, true)
    assert.equal(result.directorySyncStage, 'close')
    assert.equal(result.errorCode, 'EIO')
    assert.equal(fs.existsSync(target), false)
    assert.equal(fs.existsSync(fixture.backupPath), true)
    assert.deepEqual(fs.readFileSync(fixture.backupPath), backupBefore)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-3 恢复已有目标内容一致：幂等成功并严格 fsync 目标目录；目录 fsync 失败不得报告成功；内容不一致拒绝覆盖', () => {
  const fixture = createBackupAndRestoreFixture('fv-p25-restore-existing-')
  try {
    const restoreDir = path.join(fixture.root, 'restored')
    fs.mkdirSync(restoreDir, { recursive: true })
    const target = path.join(restoreDir, 'photo.jpg')
    fs.writeFileSync(target, fixture.content)
    const oldTime = new Date('2021-07-08T09:10:11Z')
    fs.utimesSync(target, oldTime, oldTime)
    const mtimeBefore = fs.statSync(target).mtimeMs

    // 1) 一致：幂等成功，不重写文件，且执行目标目录严格 fsync
    const { fsImpl, events } = makeFaultFs()
    const idempotent = restoreMediaFileSync({
      uploadDir: restoreDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256,
      fsImpl
    })
    assert.equal(idempotent.ok, true, JSON.stringify(idempotent))
    assert.equal(idempotent.restored, false)
    assert.equal(idempotent.alreadyPresent, true)
    assert.equal(idempotent.verified, true)
    assert.equal(fs.statSync(target).mtimeMs, mtimeBefore, '一致目标不得被重写')
    assert.ok(events.includes(`dir-fsync:${path.resolve(restoreDir)}`), '幂等恢复成功前必须严格 fsync 目标目录')

    // 2) 一致但目录 fsync 失败：不得报告恢复成功
    const failing = makeFaultFs({
      onDirFsync({ path: p }) {
        if (p === path.resolve(restoreDir)) throw ioError('simulated idempotent restore dir fsync EIO', 'EIO')
      }
    })
    const idempotentFailed = restoreMediaFileSync({
      uploadDir: restoreDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256,
      fsImpl: failing.fsImpl
    })
    assert.equal(idempotentFailed.ok, false)
    assert.equal(idempotentFailed.status, 503)
    assert.equal(idempotentFailed.reason, 'backup-io-error')
    assert.equal(idempotentFailed.directorySyncFailed, true)
    assert.equal(fs.statSync(target).mtimeMs, mtimeBefore)
    assert.deepEqual(fs.readFileSync(target), fixture.content)

    // 3) 目标内容不同：明确拒绝覆盖，目标文件与备份均保持原样
    const different = Buffer.from('different-existing-target-content')
    fs.writeFileSync(target, different)
    const conflict = restoreMediaFileSync({
      uploadDir: restoreDir,
      backupDir: fixture.backupDir,
      filename: 'photo.jpg',
      familyId: 1,
      expectedSha256: fixture.sha256
    })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.status, 409)
    assert.equal(conflict.reason, 'restore-target-conflict')
    assert.equal(conflict.noOverwrite, true)
    assert.deepEqual(fs.readFileSync(target), different)
    assert.deepEqual(fs.readFileSync(fixture.backupPath), fixture.content)
    assert.equal(tempArtifactsIn(restoreDir).length, 0)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

/* --------------------------- P1-4 家庭切换联动 --------------------------- */

test('P1-4 离开家庭前媒体备份目录 fsync 失败：阻止加入新家庭，membership/归档/family_data/media_files/源文件全部不变', async () => {
  const fixture = setupBackupFixture('fv-p25-join-backup-fail-')
  try {
    const { root, uploadDir, backupDir, content, filePath, sha256: digest } = fixture
    const db = await createFamilyFixture(content)
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    const familyDataBefore = JSON.stringify(all(db, 'SELECT * FROM family_data ORDER BY id'))
    const mediaBefore = JSON.stringify(all(db, 'SELECT * FROM media_files ORDER BY id'))
    const membershipsBefore = JSON.stringify(all(db, 'SELECT * FROM family_memberships ORDER BY id'))

    const { fsImpl } = makeFaultFs({
      onDirFsync({ path: p }) {
        if (p === path.resolve(root) || p === path.resolve(backupDir)) {
          throw ioError('simulated pre-leave backup dir fsync EIO', 'EIO')
        }
      }
    })
    const joined = joinFamily(db, {
      userId: 1,
      code: 'BBBB2222',
      confirmArchive: true,
      mediaDir: uploadDir,
      backupDir,
      fsImpl
    })
    assert.equal(joined.ok, false, '媒体备份目录 fsync 失败必须阻止加入新家庭')
    assert.equal(joined.status, 503)
    assert.equal(joined.reason, 'media-backup-failed')
    assert.equal(joined.backup.ok, false)
    assert.equal(joined.backup.summary.failed, 1)
    assert.equal(joined.backup.summary.backedUp, 0)
    assert.equal(joined.backup.items[0].status, 'failed')
    assert.equal(joined.backup.items[0].reason, 'backup-io-error')
    assert.equal(joined.backup.items[0].directorySyncFailed, true)

    // membership 不变、无归档记录、既有数据与源文件全部不变、无目标备份残留
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
    assert.equal(JSON.stringify(all(db, 'SELECT * FROM family_memberships ORDER BY id')), membershipsBefore)
    assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0, '备份失败不得产生归档记录')
    assert.equal(JSON.stringify(all(db, 'SELECT * FROM family_data ORDER BY id')), familyDataBefore)
    assert.equal(JSON.stringify(all(db, 'SELECT * FROM media_files ORDER BY id')), mediaBefore)
    assert.deepEqual(fs.readFileSync(filePath), content)
    assert.equal(fs.existsSync(dest), false)
    assert.equal(fs.existsSync(path.join(backupDir, '1', digest, 'photo.jpg')), false)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-4 媒体备份成功后才进入家庭切换事务：归档记录 mediaBackup.ok=true 且备份文件真实存在', async () => {
  const fixture = setupBackupFixture('fv-p25-join-ok-')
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
    assert.equal(joined.archivedFrom, 1)
    assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2)
    const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
    assert.equal(fs.existsSync(dest), true)
    assert.equal(sha256FileSync(dest), digest)
    const archives = listMembershipArchives(db, 1)
    assert.equal(archives.length, 1)
    assert.equal(archives[0].mediaBackupOk, true)
    const snapshot = JSON.parse(all(db, 'SELECT snapshot FROM family_join_archives WHERE user_id = 1')[0].snapshot)
    assert.equal(snapshot.mediaBackup.ok, true)
    assert.equal(snapshot.mediaBackup.summary.backedUp, 1)
    assert.deepEqual(fs.readFileSync(filePath), content, '源媒体文件仍原位不变')
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('P1-4 归档恢复时媒体恢复失败：不切换 membership、不新增归档、数据不变、不删除原始备份', async () => {
  // 1) 备份 SHA-256 不匹配（目标缺失）→ 媒体恢复失败，阻止恢复
  {
    const fixture = setupBackupFixture('fv-p25-restore-archive-hash-')
    try {
      const { root, uploadDir, backupDir, content, filePath, sha256: digest } = fixture
      const db = await createFamilyFixture(content)
      const joined = joinFamily(db, {
        userId: 1, code: 'BBBB2222', confirmArchive: true, mediaDir: uploadDir, backupDir
      })
      assert.equal(joined.ok, true, JSON.stringify(joined))
      const archiveId = listMembershipArchives(db, 1)[0].id
      const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
      fs.unlinkSync(filePath) // 模拟当前上传目录文件缺失，恢复需要从备份写入
      const tampered = Buffer.from('tampered-archive-backup-content')
      fs.writeFileSync(dest, tampered)
      const archiveCountBefore = all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c
      const familyDataBefore = JSON.stringify(all(db, 'SELECT * FROM family_data ORDER BY id'))
      const mediaBefore = JSON.stringify(all(db, 'SELECT * FROM media_files ORDER BY id'))

      const restored = restoreMembershipArchive(db, {
        userId: 1, archiveId, confirmArchive: true, mediaDir: uploadDir, backupDir
      })
      assert.equal(restored.ok, false)
      assert.equal(restored.reason, 'media-restore-failed')
      assert.equal(restored.status, 409)
      assert.equal(restored.mediaRestore.ok, false)
      assert.equal(restored.mediaRestore.items[0].reason, 'backup-hash-mismatch')
      assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2, '媒体恢复失败不得切换 membership')
      assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, archiveCountBefore, '恢复失败不得新增归档')
      assert.equal(JSON.stringify(all(db, 'SELECT * FROM family_data ORDER BY id')), familyDataBefore)
      assert.equal(JSON.stringify(all(db, 'SELECT * FROM media_files ORDER BY id')), mediaBefore)
      assert.equal(fs.existsSync(filePath), false)
      assert.equal(fs.existsSync(dest), true, '恢复失败不得删除原始备份')
      assert.deepEqual(fs.readFileSync(dest), tampered)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  // 2) 恢复目标目录 fsync 失败 → 媒体恢复失败并回滚目标，阻止恢复
  {
    const fixture = setupBackupFixture('fv-p25-restore-archive-dirsync-')
    try {
      const { root, uploadDir, backupDir, content, filePath, sha256: digest } = fixture
      const db = await createFamilyFixture(content)
      const joined = joinFamily(db, {
        userId: 1, code: 'BBBB2222', confirmArchive: true, mediaDir: uploadDir, backupDir
      })
      assert.equal(joined.ok, true, JSON.stringify(joined))
      const archiveId = listMembershipArchives(db, 1)[0].id
      const dest = backupPathFor(backupDir, 1, digest, 'photo.jpg')
      const backupBefore = fs.readFileSync(dest)
      fs.unlinkSync(filePath)
      const archiveCountBefore = all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c
      const uploadDirResolved = path.resolve(uploadDir)
      let linked = false
      const { fsImpl } = makeFaultFs({
        onLink({ events }) {
          linked = true
          events.push('marker:linked')
        },
        onDirFsync({ path: p }) {
          if (linked && p === uploadDirResolved) throw ioError('simulated archive restore dir fsync EIO', 'EIO')
        }
      })
      const restored = restoreMembershipArchive(db, {
        userId: 1, archiveId, confirmArchive: true, mediaDir: uploadDir, backupDir, fsImpl
      })
      assert.equal(restored.ok, false)
      assert.equal(restored.reason, 'media-restore-failed')
      assert.equal(restored.mediaRestore.items[0].reason, 'backup-io-error')
      assert.equal(restored.mediaRestore.items[0].directorySyncFailed, true)
      assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2)
      assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, archiveCountBefore)
      assert.equal(fs.existsSync(filePath), false, '未获目录持久化确认的恢复目标必须回滚')
      assert.equal(fs.existsSync(dest), true)
      assert.deepEqual(fs.readFileSync(dest), backupBefore)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})
