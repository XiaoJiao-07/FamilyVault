// 第八轮任务 2：历史媒体 SHA-256 安全回填迁移验收测试
//
// 运行：cd server && node --test tests/media-hash-migration.test.mjs
//
// 覆盖：
// - 正常旧媒体记录（sha256 为 NULL）回填真实内容 SHA-256，源文件只读不变；
// - 源文件缺失、大小不一致、路径不安全、非普通文件、读取失败时明确失败且不改数据库；
// - 已有非空 SHA-256 不被覆盖；
// - 重复执行幂等，不会重复写盘/重复修改；
// - 写盘失败时数据库内存回滚、磁盘未变，修复后可重试成功；
// - 多条记录部分失败时，失败项不会被错误标记为已验证。
//
// 所有文件读写仅在系统临时目录进行，数据库使用内存 SQLite，绝不触碰生产 uploads。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import {
  createMemoryDatabase,
  resetPersistenceStateForTests,
  getPersistenceState
} from '../src/models/database.js'
import { backfillHistoricalMediaHashes } from '../src/services/mediaHashMigration.js'

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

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

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function tempRoot(prefix = 'fv-hash-backfill-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function seedFamilyDb() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-1', 1)")
  return db
}

function insertLegacyMedia(db, {
  filename,
  size,
  familyId = 1,
  uploadedBy = 1,
  mimeType = 'image/jpeg',
  kind = 'image',
  originalName = '旧照片.jpg',
  sha256Value = null
}) {
  db.run(
    `INSERT INTO media_files
       (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [filename, originalName, mimeType, size, kind, familyId, uploadedBy, sha256Value]
  )
  return all(db, 'SELECT * FROM media_files WHERE filename = ?', [filename])[0]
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

test('正常旧媒体记录成功回填真实 SHA-256：只读源文件、一次落盘，哈希来自文件内容而非扩展名/MIME', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('legacy-media-binary-not-derived-from-name')
    const filePath = path.join(uploadDir, 'legacy-photo.jpg')
    fs.writeFileSync(filePath, content)
    const oldTime = new Date('2020-01-02T03:04:05Z')
    fs.utimesSync(filePath, oldTime, oldTime)
    const expected = sha256(content)

    const db = await seedFamilyDb()
    insertLegacyMedia(db, { filename: 'legacy-photo.jpg', size: content.length })

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      now: '2026-12-18T00:00:00.000Z',
      save() { saveCalls += 1 }
    })

    assert.equal(report.ok, true, JSON.stringify(report))
    assert.equal(report.status, 200)
    assert.equal(report.persisted, true)
    assert.equal(saveCalls, 1)
    assert.equal(report.summary.total, 1)
    assert.equal(report.summary.updated, 1)
    assert.equal(report.summary.failed, 0)
    assert.equal(report.summary.existingSha256, 0)
    const item = report.items[0]
    assert.equal(item.status, 'updated')
    assert.equal(item.verified, true)
    assert.equal(item.persisted, true)
    assert.equal(item.sha256, expected)
    assert.equal(item.size, content.length)

    const row = all(db, 'SELECT * FROM media_files WHERE filename = ?', ['legacy-photo.jpg'])[0]
    assert.equal(row.sha256, expected)
    assert.equal(row.size, content.length)
    assert.deepEqual(fs.readFileSync(filePath), content, '迁移只能读取，不得修改/移动/删除源文件')
    assert.equal(fs.statSync(filePath).mtimeMs, oldTime.getTime(), '迁移不得重写源媒体文件')
    assert.deepEqual(fs.readdirSync(uploadDir), ['legacy-photo.jpg'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('历史媒体源文件缺失：明确失败 source-missing，不写盘、不伪造哈希', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const db = await seedFamilyDb()
    insertLegacyMedia(db, { filename: 'gone.jpg', size: 123 })

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      save() { saveCalls += 1 }
    })

    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(report.reason, 'media-hash-backfill-incomplete')
    assert.equal(report.persisted, false)
    assert.equal(saveCalls, 0, '全部失败时不应触发落盘')
    assert.equal(report.summary.updated, 0)
    assert.equal(report.summary.failed, 1)
    const item = report.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.reason, 'source-missing')
    assert.equal(item.verified, false)
    assert.equal(item.persisted, false)
    assert.equal(item.sha256, null)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['gone.jpg'])[0].sha256, null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('磁盘文件大小与数据库记录不一致：拒绝回填 size-mismatch，不写盘、不修改文件', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('size-mismatch-content')
    const filePath = path.join(uploadDir, 'wrong-size.jpg')
    fs.writeFileSync(filePath, content)
    const db = await seedFamilyDb()
    insertLegacyMedia(db, { filename: 'wrong-size.jpg', size: content.length + 7 })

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
    assert.equal(item.reason, 'size-mismatch')
    assert.equal(item.verified, false)
    assert.equal(item.sha256, null)
    assert.equal(item.expectedSize, content.length + 7)
    assert.equal(item.actualSize, content.length)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['wrong-size.jpg'])[0].sha256, null)
    assert.deepEqual(fs.readFileSync(filePath), content)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('文件读取失败（注入 openSync 故障）：明确失败 source-unreadable，数据库不修改', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('unreadable-content')
    fs.writeFileSync(path.join(uploadDir, 'unreadable.jpg'), content)
    const db = await seedFamilyDb()
    insertLegacyMedia(db, { filename: 'unreadable.jpg', size: content.length })

    const failingFs = {
      ...fs,
      openSync(filePath, ...args) {
        if (String(filePath).endsWith('unreadable.jpg')) {
          const error = new Error('EACCES: simulated read failure')
          error.code = 'EACCES'
          throw error
        }
        return fs.openSync(filePath, ...args)
      }
    }

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      fsImpl: failingFs,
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
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['unreadable.jpg'])[0].sha256, null)
    assert.deepEqual(fs.readFileSync(path.join(uploadDir, 'unreadable.jpg')), content)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('已有非空 SHA-256 绝不被覆盖：不进入候选、不写盘、原值保持不变', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('existing-hash-must-stay')
    fs.writeFileSync(path.join(uploadDir, 'hashed.jpg'), content)
    const db = await seedFamilyDb()
    const existing = 'b'.repeat(64)
    insertLegacyMedia(db, { filename: 'hashed.jpg', size: content.length, sha256Value: existing })

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      save() { saveCalls += 1 }
    })

    assert.equal(report.ok, true)
    assert.equal(report.status, 200)
    assert.equal(report.persisted, false)
    assert.equal(saveCalls, 0)
    assert.equal(report.summary.total, 0)
    assert.equal(report.summary.updated, 0)
    assert.equal(report.summary.existingSha256, 1)
    assert.equal(report.items.length, 0)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['hashed.jpg'])[0].sha256, existing)
    assert.deepEqual(fs.readFileSync(path.join(uploadDir, 'hashed.jpg')), content)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('迁移幂等：重复执行不重复修改、不重复落盘', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const content = Buffer.from('idempotent-legacy-content')
    const filePath = path.join(uploadDir, 'idem.jpg')
    fs.writeFileSync(filePath, content)
    const expected = sha256(content)
    const db = await seedFamilyDb()
    insertLegacyMedia(db, { filename: 'idem.jpg', size: content.length })

    let saveCalls = 0
    const save = () => { saveCalls += 1 }
    const first = backfillHistoricalMediaHashes(db, { uploadDir, save })
    assert.equal(first.ok, true)
    assert.equal(first.summary.updated, 1)
    assert.equal(saveCalls, 1)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['idem.jpg'])[0].sha256, expected)

    const mtimeBefore = fs.statSync(filePath).mtimeMs
    const second = backfillHistoricalMediaHashes(db, { uploadDir, save })
    assert.equal(second.ok, true)
    assert.equal(second.status, 200)
    assert.equal(second.persisted, false)
    assert.equal(second.summary.total, 0)
    assert.equal(second.summary.updated, 0)
    assert.equal(second.summary.existingSha256, 1)
    assert.equal(saveCalls, 1, '重复执行不得再次写盘')
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['idem.jpg'])[0].sha256, expected)
    assert.equal(fs.statSync(filePath).mtimeMs, mtimeBefore)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('写盘失败：返回 503 persistence-failed 并回滚数据库内存，文件不变；修复后可重试成功', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const contentA = Buffer.from('rollback-content-a')
    const contentB = Buffer.from('rollback-content-b')
    fs.writeFileSync(path.join(uploadDir, 'rollback-a.jpg'), contentA)
    fs.writeFileSync(path.join(uploadDir, 'rollback-b.jpg'), contentB)
    const db = await seedFamilyDb()
    insertLegacyMedia(db, { filename: 'rollback-a.jpg', size: contentA.length })
    insertLegacyMedia(db, { filename: 'rollback-b.jpg', size: contentB.length })

    let failSave = true
    let saveCalls = 0
    const flakySave = () => {
      saveCalls += 1
      if (failSave) throw new Error('ENOSPC: simulated backfill persist failure')
    }

    const failed = backfillHistoricalMediaHashes(db, { uploadDir, save: flakySave })
    assert.equal(failed.ok, false)
    assert.equal(failed.status, 503)
    assert.equal(failed.reason, 'persistence-failed')
    assert.equal(failed.persisted, false)
    assert.equal(failed.restored, true)
    assert.equal(failed.degraded, false)
    assert.equal(failed.retryable, true)
    assert.equal(failed.summary.updated, 0)
    assert.equal(failed.summary.failed, 2)
    assert.equal(saveCalls, 1)
    assert.equal(failed.items.every(item => item.status === 'failed' && item.reason === 'persistence-failed' && item.verified === false), true)
    assert.match(failed.error, /simulated backfill persist failure/)
    assert.equal(getPersistenceState().healthy, false)
    assert.equal(getPersistenceState().degraded, false)

    // 内存必须回滚：两条记录的 sha256 仍为 NULL
    for (const filename of ['rollback-a.jpg', 'rollback-b.jpg']) {
      assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', [filename])[0].sha256, null)
    }
    assert.deepEqual(fs.readFileSync(path.join(uploadDir, 'rollback-a.jpg')), contentA)
    assert.deepEqual(fs.readFileSync(path.join(uploadDir, 'rollback-b.jpg')), contentB)

    // 修复写盘后重试成功
    failSave = false
    const retried = backfillHistoricalMediaHashes(db, { uploadDir, save: flakySave })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(retried.status, 200)
    assert.equal(retried.persisted, true)
    assert.equal(retried.summary.updated, 2)
    assert.equal(saveCalls, 2)
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['rollback-a.jpg'])[0].sha256, sha256(contentA))
    assert.equal(all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['rollback-b.jpg'])[0].sha256, sha256(contentB))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('多条记录部分失败：成功项回填，失败项保持未验证且不写入任何伪造哈希', async () => {
  const root = tempRoot()
  const uploadDir = path.join(root, 'uploads')
  try {
    fs.mkdirSync(uploadDir, { recursive: true })
    const goodContent = Buffer.from('partial-good-content')
    const wrongSizeContent = Buffer.from('partial-wrong-size-content')
    fs.writeFileSync(path.join(uploadDir, 'good.jpg'), goodContent)
    fs.writeFileSync(path.join(uploadDir, 'wrong-size.jpg'), wrongSizeContent)
    fs.mkdirSync(path.join(uploadDir, 'directory.jpg'))

    const db = await seedFamilyDb()
    insertLegacyMedia(db, { filename: 'good.jpg', size: goodContent.length })
    insertLegacyMedia(db, { filename: 'missing.jpg', size: 20 })
    insertLegacyMedia(db, { filename: 'wrong-size.jpg', size: wrongSizeContent.length + 3 })
    insertLegacyMedia(db, { filename: 'directory.jpg', size: 5 })
    insertLegacyMedia(db, { filename: '../escape.jpg', size: 5 })

    let saveCalls = 0
    const report = backfillHistoricalMediaHashes(db, {
      uploadDir,
      save() { saveCalls += 1 }
    })

    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(saveCalls, 1, '仅对成功计算出的记录执行一次持久化')
    assert.equal(report.summary.total, 5)
    assert.equal(report.summary.updated, 1)
    assert.equal(report.summary.failed, 4)

    const byName = Object.fromEntries(report.items.map(item => [item.filename, item]))
    assert.equal(byName['good.jpg'].status, 'updated')
    assert.equal(byName['good.jpg'].verified, true)
    assert.equal(byName['good.jpg'].persisted, true)
    assert.equal(byName['good.jpg'].sha256, sha256(goodContent))
    assert.equal(byName['missing.jpg'].status, 'failed')
    assert.equal(byName['missing.jpg'].reason, 'source-missing')
    assert.equal(byName['wrong-size.jpg'].reason, 'size-mismatch')
    assert.equal(byName['directory.jpg'].reason, 'not-regular-file')
    assert.equal(byName['../escape.jpg'].reason, 'unsafe-filename')
    for (const name of ['missing.jpg', 'wrong-size.jpg', 'directory.jpg', '../escape.jpg']) {
      assert.equal(byName[name].status, 'failed')
      assert.equal(byName[name].verified, false)
      assert.equal(byName[name].persisted, false)
      assert.equal(byName[name].sha256, null)
      assert.equal(
        all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', [name])[0].sha256,
        null,
        `失败项 ${name} 不得被写入哈希`
      )
    }

    const goodRow = all(db, 'SELECT sha256 FROM media_files WHERE filename = ?', ['good.jpg'])[0]
    assert.equal(goodRow.sha256, sha256(goodContent))
    assert.deepEqual(fs.readFileSync(path.join(uploadDir, 'good.jpg')), goodContent)
    assert.deepEqual(fs.readFileSync(path.join(uploadDir, 'wrong-size.jpg')), wrongSizeContent)
    assert.equal(fs.statSync(path.join(uploadDir, 'directory.jpg')).isDirectory(), true)
    assert.deepEqual(fs.readdirSync(uploadDir).sort(), ['directory.jpg', 'good.jpg', 'wrong-size.jpg'])
    assert.equal(tempArtifactsIn(root).length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
