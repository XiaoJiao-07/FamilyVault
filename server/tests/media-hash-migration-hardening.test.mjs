// 第十阶段：历史媒体 SHA-256 迁移句柄/元数据加固测试
//
// 运行：node --test server/tests/media-hash-migration-hardening.test.mjs
//
// 覆盖：
// - 正常迁移：同一打开句柄完成 fstat 身份/元数据核对与 SHA-256 计算，只打开一次并正确关闭；
// - 文件在 lstat 后、打开前被替换：dev/ino/元数据不一致，拒绝回填 source-changed，不改数据库；
// - 读取期间文件变长：拒绝回填 source-changed，不改数据库；
// - 读取期间同长度改写：读取后 fstat 元数据变化，拒绝回填 source-changed，不改数据库；
// - 读取失败（readSync 注入 EIO）：明确失败 source-unreadable，关闭句柄、不改数据库；
// - 符号链接：拒绝跟随读取（symlink-rejected），不写数据库、不修改链接/目标文件。
//
// 仅在系统临时目录创建测试文件与内存 SQLite，不触碰生产 uploads/数据库/备份。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import { backfillHistoricalMediaHashes } from '../src/services/mediaHashMigration.js'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function tempRoot(prefix = 'fv-hash-hardening-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function seedDb() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  return db
}

function insertLegacyMedia(db, filename, size, shaValue = null) {
  db.run(
    `INSERT INTO media_files
       (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256)
     VALUES (?, ?, 'image/jpeg', ?, 'image', 1, 1, ?)`,
    [filename, filename, size, shaValue]
  )
}

function selectSha(db, filename) {
  const stmt = db.prepare('SELECT sha256 FROM media_files WHERE filename = ?')
  try {
    stmt.bind([filename])
    assert.equal(stmt.step(), true)
    return stmt.getAsObject().sha256
  } finally {
    stmt.free()
  }
}

test('正常迁移：同一打开句柄完成 fstat 身份/大小/元数据核对与 SHA-256 计算，只打开一次并关闭', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('hardened-normal-legacy-content')
    const filePath = path.join(uploadDir, 'normal.jpg')
    fs.writeFileSync(filePath, content)
    const oldTime = new Date('2021-02-03T04:05:06Z')
    fs.utimesSync(filePath, oldTime, oldTime)
    const db = await seedDb()
    insertLegacyMedia(db, 'normal.jpg', content.length)

    let openCount = 0
    let fstatCount = 0
    let readCount = 0
    let closeCount = 0
    const trackedFds = new Set()
    const wrappedFs = {
      ...fs,
      openSync(target, ...args) {
        if (path.resolve(String(target)) === filePath) {
          openCount += 1
          const fd = fs.openSync(target, ...args)
          trackedFds.add(fd)
          return fd
        }
        return fs.openSync(target, ...args)
      },
      fstatSync(fd, ...args) {
        if (trackedFds.has(fd)) fstatCount += 1
        return fs.fstatSync(fd, ...args)
      },
      readSync(fd, ...args) {
        if (trackedFds.has(fd)) readCount += 1
        return fs.readSync(fd, ...args)
      },
      closeSync(fd) {
        if (trackedFds.has(fd)) {
          closeCount += 1
          trackedFds.delete(fd)
        }
        return fs.closeSync(fd)
      }
    }

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      fsImpl: wrappedFs,
      save() { saveCalls += 1 }
    })

    assert.equal(report.ok, true, JSON.stringify(report))
    assert.equal(report.summary.updated, 1)
    assert.equal(saveCalls, 1)
    assert.equal(report.items[0].status, 'updated')
    assert.equal(report.items[0].sha256, sha256(content))
    assert.equal(selectSha(db, 'normal.jpg'), sha256(content))

    assert.equal(openCount, 1, '每个文件只能打开一个只读句柄，不得按路径二次打开计算哈希')
    assert.equal(fstatCount >= 2, true, '打开后与读取后都必须对同一句柄执行 fstat 核对')
    assert.equal(readCount >= 1, true, '必须从同一句柄读取内容计算哈希')
    assert.equal(closeCount, 1, '句柄必须且只能关闭一次')
    assert.equal(trackedFds.size, 0)
    assert.deepEqual(fs.readFileSync(filePath), content, '迁移只读源文件，不得修改内容')
    assert.equal(fs.statSync(filePath).mtimeMs, oldTime.getTime(), '迁移不得重写源文件元数据')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('文件在 lstat 后、打开前被替换：识别身份变化并拒绝回填 source-changed，不改数据库', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const originalContent = Buffer.from('ORIG')
    const replacementContent = Buffer.from('SWAP')
    assert.equal(originalContent.length, replacementContent.length)
    const filePath = path.join(uploadDir, 'swap.jpg')
    fs.writeFileSync(filePath, originalContent)
    const replacementPath = path.join(root, 'replacement.jpg')
    fs.writeFileSync(replacementPath, replacementContent)
    const newer = new Date(Date.now() + 60_000)
    fs.utimesSync(replacementPath, newer, newer)

    let swapped = false
    const wrappedFs = {
      ...fs,
      openSync(target, ...args) {
        if (!swapped && path.resolve(String(target)) === filePath) {
          swapped = true
          // 模拟并发替换：lstat 之后、open 之前原路径内容被换成一个不同 inode 的文件
          fs.rmSync(filePath, { force: true })
          fs.renameSync(replacementPath, filePath)
        }
        return fs.openSync(target, ...args)
      }
    }

    const db = await seedDb()
    insertLegacyMedia(db, 'swap.jpg', originalContent.length)
    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      fsImpl: wrappedFs,
      save() { saveCalls += 1 }
    })

    assert.equal(swapped, true)
    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(saveCalls, 0)
    const item = report.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.reason, 'source-changed')
    assert.equal(item.verified, false)
    assert.equal(item.sha256, null)
    assert.equal(selectSha(db, 'swap.jpg'), null, '替换文件绝不能被当作原历史媒体回填哈希')
    assert.deepEqual(fs.readFileSync(filePath), replacementContent, '迁移不得修改被替换后的文件内容')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('读取期间文件变长：拒绝回填 source-changed，不改数据库', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('SIZE-CHANGE-DURING-READ')
    const filePath = path.join(uploadDir, 'grow.jpg')
    fs.writeFileSync(filePath, content)
    const db = await seedDb()
    insertLegacyMedia(db, 'grow.jpg', content.length)

    let injected = false
    const wrappedFs = {
      ...fs,
      readSync(fd, buffer, offset, length, position) {
        const bytesRead = fs.readSync(fd, buffer, offset, length, position)
        if (!injected) {
          injected = true
          fs.appendFileSync(filePath, '-appended-concurrently')
        }
        return bytesRead
      }
    }

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      fsImpl: wrappedFs,
      save() { saveCalls += 1 }
    })

    assert.equal(injected, true)
    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(saveCalls, 0)
    const item = report.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.reason, 'source-changed')
    assert.equal(item.verified, false)
    assert.equal(item.sha256, null)
    assert.equal(selectSha(db, 'grow.jpg'), null)
    assert.equal(fs.readFileSync(filePath).length > content.length, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('读取期间同长度改写：读取后 fstat 元数据变化，拒绝回填 source-changed', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('ORIGINAL-CONTENT')
    const replaced = Buffer.from('MODIFIED-CONTENT')
    assert.equal(content.length, replaced.length)
    const filePath = path.join(uploadDir, 'rewrite.jpg')
    fs.writeFileSync(filePath, content)
    const db = await seedDb()
    insertLegacyMedia(db, 'rewrite.jpg', content.length)

    let injected = false
    const wrappedFs = {
      ...fs,
      readSync(fd, buffer, offset, length, position) {
        const bytesRead = fs.readSync(fd, buffer, offset, length, position)
        if (!injected) {
          injected = true
          // 读取后原地写入同长度不同内容，mtime/ctime 必变化；最终 fstat 必须发现并拒绝
          const now = new Date(Date.now() + 120_000)
          fs.writeFileSync(filePath, replaced)
          fs.utimesSync(filePath, now, now)
        }
        return bytesRead
      }
    }

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      fsImpl: wrappedFs,
      save() { saveCalls += 1 }
    })

    assert.equal(injected, true)
    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(saveCalls, 0)
    const item = report.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.reason, 'source-changed')
    assert.equal(item.verified, false)
    assert.equal(item.sha256, null)
    assert.equal(selectSha(db, 'rewrite.jpg'), null)
    assert.deepEqual(fs.readFileSync(filePath), replaced)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('读取失败（readSync 注入 EIO）：明确失败 source-unreadable，关闭句柄且数据库不修改', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('READ-FAILURE-CONTENT')
    const filePath = path.join(uploadDir, 'read-fail.jpg')
    fs.writeFileSync(filePath, content)
    const db = await seedDb()
    insertLegacyMedia(db, 'read-fail.jpg', content.length)

    let openedFd = null
    let closedFd = null
    const wrappedFs = {
      ...fs,
      openSync(target, ...args) {
        const fd = fs.openSync(target, ...args)
        if (path.resolve(String(target)) === filePath) openedFd = fd
        return fd
      },
      readSync(fd, ...args) {
        if (fd === openedFd) {
          const error = new Error('EIO: simulated read failure on legacy media')
          error.code = 'EIO'
          throw error
        }
        return fs.readSync(fd, ...args)
      },
      closeSync(fd) {
        if (fd === openedFd) closedFd = fd
        return fs.closeSync(fd)
      }
    }

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      fsImpl: wrappedFs,
      save() { saveCalls += 1 }
    })

    assert.equal(report.ok, false)
    assert.equal(report.status, 503)
    assert.equal(saveCalls, 0)
    const item = report.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.reason, 'source-unreadable')
    assert.equal(item.verified, false)
    assert.equal(item.sha256, null)
    assert.match(item.error, /simulated read failure/)
    assert.equal(closedFd, openedFd, '读取失败后必须关闭只读句柄')
    assert.equal(selectSha(db, 'read-fail.jpg'), null)
    assert.deepEqual(fs.readFileSync(filePath), content)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('符号链接被拒绝：不跟随链接读取、不回填哈希、不删除链接或目标文件', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('SYMLINK-TARGET-CONTENT')
    const targetPath = path.join(uploadDir, 'real-target.jpg')
    fs.writeFileSync(targetPath, content)
    const linkPath = path.join(uploadDir, 'link.jpg')
    let linkKind = 'file'
    try {
      fs.symlinkSync(targetPath, linkPath, 'file')
    } catch (error) {
      if (process.platform !== 'win32') throw error
      // Windows 无符号链接权限时改用目录 junction（lstat 同样识别为符号链接），仍验证拒绝跟随
      const dirTarget = path.join(root, 'junction-target')
      fs.mkdirSync(dirTarget, { recursive: true })
      fs.symlinkSync(dirTarget, linkPath, 'junction')
      linkKind = 'junction'
    }
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true)

    const db = await seedDb()
    insertLegacyMedia(db, 'link.jpg', content.length)
    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      save() { saveCalls += 1 }
    })

    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(saveCalls, 0)
    const item = report.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.reason, 'symlink-rejected')
    assert.equal(item.verified, false)
    assert.equal(item.sha256, null)
    assert.equal(selectSha(db, 'link.jpg'), null)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, `符号链接（${linkKind}）不得被删除或替换`)
    assert.deepEqual(fs.readFileSync(targetPath), content, '链接目标文件不得被修改')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
