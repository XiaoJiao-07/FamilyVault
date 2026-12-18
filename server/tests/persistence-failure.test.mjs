// 持久化失败闭锁与原子落盘 —— 第五轮 P1-1 验收测试
//
// 运行：cd server && node --test tests/persistence-failure.test.mjs
//
// 覆盖：
// - 临时文件 + fsync + 备份轮换 + 原子 rename；
// - rename 失败时旧正式文件不变、临时文件清理；
// - join / restore / data PUT 写盘失败：返回 503、内存回滚、磁盘不变；
// - 回滚本身失败：进入 degraded 只读降级，后续写操作在修改前被拒绝；
// - 路由源码确实调用带持久化边界的服务，不再吞掉 autoSave 异常。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  createMemoryDatabase,
  saveSnapshotToFile,
  getPersistenceState,
  resetPersistenceStateForTests
} from '../src/models/database.js'
import { joinFamilyPersisted, restoreMembershipArchivePersisted, listMembershipArchives } from '../src/services/familyJoin.js'
import { writeFamilyDataPersisted } from '../src/services/familyData.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 第七轮：join/restore 归档前会真实备份媒体二进制；测试仅使用系统临时目录。
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-persist-media-'))
const envBackup = {
  UPLOAD_DIR: process.env.UPLOAD_DIR,
  MEDIA_BACKUP_DIR: process.env.MEDIA_BACKUP_DIR
}
process.env.UPLOAD_DIR = path.join(mediaRoot, 'uploads')
process.env.MEDIA_BACKUP_DIR = path.join(mediaRoot, 'media-archive')
test.after(() => {
  for (const key of ['UPLOAD_DIR', 'MEDIA_BACKUP_DIR']) {
    if (envBackup[key] === undefined) delete process.env[key]
    else process.env[key] = envBackup[key]
  }
  fs.rmSync(mediaRoot, { recursive: true, force: true })
})

test.beforeEach(() => resetPersistenceStateForTests())
test.afterEach(() => resetPersistenceStateForTests())

function all(db, sql) {
  const result = db.exec(sql)
  if (!result.length) return []
  const [first] = result
  return first.values.map(row => {
    const obj = {}
    first.columns.forEach((col, i) => { obj[col] = row[i] })
    return obj
  })
}

async function seed() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 2)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 2, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-A-1', 1)")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (2, 'family_members', '[{\"id\":2,\"name\":\"B家成员\"}]', 'v-B-1', 2)")
  const mediaContent = Buffer.from('persistence-failure-media-fixture')
  fs.mkdirSync(process.env.UPLOAD_DIR, { recursive: true })
  fs.writeFileSync(path.join(process.env.UPLOAD_DIR, 'a-photo.jpg'), mediaContent)
  const sha256 = crypto.createHash('sha256').update(mediaContent).digest('hex')
  db.run(
    "INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256) VALUES ('a-photo.jpg', '老照片.jpg', 'image/jpeg', ?, 'image', 1, 1, ?)",
    [mediaContent.length, sha256]
  )
  return db
}

function tempTarget() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-persist-'))
  return { dir, target: path.join(dir, 'database.sqlite') }
}

test('原子落盘：临时文件写入 + fsync + 正式文件原子替换，旧版本进入 .bak', () => {
  const { dir, target } = tempTarget()
  try {
    const v1 = Buffer.from('snapshot-version-1')
    const v2 = Buffer.from('snapshot-version-2-longer')
    saveSnapshotToFile(v1, target)
    assert.deepEqual(fs.readFileSync(target), v1)
    assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false, '成功后不得残留临时文件')

    saveSnapshotToFile(v2, target)
    assert.deepEqual(fs.readFileSync(target), v2)
    assert.deepEqual(fs.readFileSync(`${target}.bak`), v1, '.bak 必须保留上一个有效版本')
    assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('原子落盘：主文件 rename 失败时旧正式文件不变且清理临时文件', () => {
  const { dir, target } = tempTarget()
  try {
    const old = Buffer.from('old-valid-snapshot')
    const next = Buffer.from('new-snapshot-that-must-not-land')
    saveSnapshotToFile(old, target)

    const failingFs = {
      ...fs,
      renameSync(src, dest) {
        // 只让「新临时快照 -> 正式数据库」的 rename 失败；备份轮换可正常完成
        if (String(dest) === target && String(src).includes('.tmp-') && !String(src).includes('.bak.tmp-')) {
          throw new Error('simulated rename failure')
        }
        return fs.renameSync(src, dest)
      }
    }

    assert.throws(() => saveSnapshotToFile(next, target, { fsImpl: failingFs }), /simulated rename failure/)
    assert.deepEqual(fs.readFileSync(target), old, 'rename 失败后正式文件必须保持旧版本')
    assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false, '失败后不得残留临时文件')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('join 写盘失败：返回 503 persistence-failed，内存回滚，A 的 membership/数据/媒体/归档完全不变', async () => {
  const db = await seed()
  let saveCalls = 0
  const result = joinFamilyPersisted(db, { userId: 1, code: 'BBBB2222', confirmArchive: true }, {
    save() {
      saveCalls += 1
      throw new Error('ENOSPC: simulated disk full')
    }
  })

  assert.equal(saveCalls, 1)
  assert.equal(result.ok, false)
  assert.equal(result.status, 503)
  assert.equal(result.reason, 'persistence-failed')
  assert.equal(result.restored, true)
  assert.equal(result.degraded, false)

  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)

  const state = getPersistenceState()
  assert.equal(state.healthy, false)
  assert.equal(state.degraded, false)
  assert.match(state.lastError, /ENOSPC/)

  // 回滚后内存与写前一致，下一次写盘恢复正常时可以成功加入
  const retry = joinFamilyPersisted(db, { userId: 1, code: 'BBBB2222', confirmArchive: true }, {
    save() { /* 模拟写盘成功 */ }
  })
  assert.equal(retry.ok, true)
  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
  assert.equal(getPersistenceState().healthy, true)
})

test('restore 写盘失败：返回 503，membership 留在 B，不产生半恢复归档；重试成功后正确回到 A', async () => {
  const db = await seed()
  const joined = joinFamilyPersisted(db, { userId: 1, code: 'BBBB2222', confirmArchive: true }, { save() {} })
  assert.equal(joined.ok, true)
  const archiveId = listMembershipArchives(db, 1)[0].id
  resetPersistenceStateForTests()

  const failed = restoreMembershipArchivePersisted(db, {
    userId: 1,
    archiveId,
    confirmArchive: true
  }, {
    save() { throw new Error('EIO: simulated write failure') }
  })

  assert.equal(failed.ok, false)
  assert.equal(failed.status, 503)
  assert.equal(failed.reason, 'persistence-failed')
  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2, '失败后不得半恢复')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 1, '失败恢复自身不应留下新归档')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)

  const retry = restoreMembershipArchivePersisted(db, {
    userId: 1,
    archiveId,
    confirmArchive: true
  }, { save() {} })
  assert.equal(retry.ok, true)
  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 2)
})

test('data PUT 写盘失败：返回 503，内存值/版本回滚；成功重试后才对外确认 200', async () => {
  const db = await seed()
  const params = {
    familyId: 1,
    userId: 1,
    key: 'family_members',
    body: { value: [{ id: 1, name: '写盘失败的修改' }], baseVersion: 'v-A-1', expectedFamilyId: '1' }
  }

  const failed = writeFamilyDataPersisted(db, params, {
    save() { throw new Error('ENOSPC: simulated write failure') }
  })
  assert.equal(failed.status, 503)
  assert.equal(failed.body.success, false)
  assert.equal(failed.body.reason, 'persistence-failed')
  assert.equal(failed.body.restored, true)

  const row = all(db, "SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")[0]
  assert.equal(row.version, 'v-A-1', '内存版本必须回滚，否则客户端后续携带版本会错位')
  assert.deepEqual(JSON.parse(row.value), [{ id: 1, name: 'A家祖父' }])

  const retry = writeFamilyDataPersisted(db, params, { save() {} })
  assert.equal(retry.status, 200)
  assert.equal(retry.body.success, true)
  const updated = all(db, "SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")[0]
  assert.deepEqual(JSON.parse(updated.value), [{ id: 1, name: '写盘失败的修改' }])
  assert.notEqual(updated.version, 'v-A-1')
})

test('data PUT 冲突（409）不触发写盘，即使写盘驱动故障也不会误报 persistence-failed', async () => {
  const db = await seed()
  let saveCalls = 0
  const result = writeFamilyDataPersisted(db, {
    familyId: 1,
    userId: 1,
    key: 'family_members',
    body: { value: [{ id: 1, name: '过期写入' }], baseVersion: 'stale-version', expectedFamilyId: '1' }
  }, {
    save() {
      saveCalls += 1
      throw new Error('should not be called')
    }
  })
  assert.equal(saveCalls, 0)
  assert.equal(result.status, 409)
  assert.equal(result.body.reason, 'version-mismatch')
  assert.equal(getPersistenceState().failureCount, 0)
})

test('真实文件 + 数据 PUT：rename 失败时磁盘保持旧快照，内存回滚到旧值', async () => {
  const { dir, target } = tempTarget()
  try {
    const db = await seed()
    const initial = db.captureSnapshot()
    saveSnapshotToFile(initial, target)

    const failingFs = {
      ...fs,
      renameSync(src, dest) {
        if (String(dest) === target && String(src).includes('.tmp-') && !String(src).includes('.bak.tmp-')) {
          throw new Error('simulated disk rename failure')
        }
        return fs.renameSync(src, dest)
      }
    }

    const result = writeFamilyDataPersisted(db, {
      familyId: 1,
      userId: 1,
      key: 'family_members',
      body: { value: [{ id: 1, name: '不应落盘的值' }], baseVersion: 'v-A-1', expectedFamilyId: '1' }
    }, {
      save(handle) {
        saveSnapshotToFile(handle.captureSnapshot(), target, { fsImpl: failingFs })
      }
    })

    assert.equal(result.status, 503)
    assert.equal(result.body.reason, 'persistence-failed')
    assert.deepEqual(fs.readFileSync(target), initial, '磁盘正式文件必须仍是旧快照')
    const row = all(db, "SELECT value, version FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")[0]
    assert.equal(row.version, 'v-A-1')
    assert.deepEqual(JSON.parse(row.value), [{ id: 1, name: 'A家祖父' }])
    assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('回滚本身失败：进入 degraded 只读降级，后续写请求在修改前直接返回 503', async () => {
  const db = await seed()
  let saveCalls = 0
  const unstable = {
    run: (...args) => db.run(...args),
    exec: (...args) => db.exec(...args),
    prepare: (...args) => db.prepare(...args),
    captureSnapshot: () => db.captureSnapshot(),
    restoreSnapshot: () => { throw new Error('restore snapshot failed') }
  }

  const failed = writeFamilyDataPersisted(unstable, {
    familyId: 1,
    userId: 1,
    key: 'family_members',
    body: { value: [{ id: 1, name: '回滚失败测试' }], baseVersion: 'v-A-1', expectedFamilyId: '1' }
  }, {
    save() {
      saveCalls += 1
      throw new Error('ENOSPC')
    }
  })

  assert.equal(failed.status, 503)
  assert.equal(failed.body.success, false)
  assert.equal(failed.body.restored, false)
  assert.equal(failed.body.degraded, true)
  assert.equal(getPersistenceState().degraded, true)

  const rejected = writeFamilyDataPersisted(db, {
    familyId: 1,
    userId: 1,
    key: 'time_capsules',
    body: { value: [{ id: 9 }], baseVersion: null, expectedFamilyId: '1' }
  }, {
    save() { saveCalls += 1 }
  })
  assert.equal(rejected.status, 503)
  assert.equal(rejected.body.reason, 'persistence-failed')
  assert.equal(rejected.body.degraded, true)
  assert.equal(saveCalls, 1, '降级后不得再尝试写入或修改')
  assert.equal(all(db, "SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1 AND data_key = 'time_capsules'")[0].c, 0)
})

test('路由核查：data PUT 与 family join/restore 均走持久化边界，不再调用或吞掉 autoSave', () => {
  const dataRoute = readFileSync(path.join(__dirname, '../src/routes/data.js'), 'utf8')
  const familyRoute = readFileSync(path.join(__dirname, '../src/routes/family.js'), 'utf8')

  assert.ok(dataRoute.includes('writeFamilyDataPersisted'), 'data PUT 必须使用带持久化边界的写入服务')
  assert.equal(/\bautoSave\s*\(/.test(dataRoute), false, 'data 路由不得在内存修改后自行 autoSave')
  assert.ok(dataRoute.includes('res.status(result.status).json(result.body)'))

  assert.ok(familyRoute.includes('joinFamilyPersisted'))
  assert.ok(familyRoute.includes('restoreMembershipArchivePersisted'))
  assert.equal(/\bautoSave\s*\(/.test(familyRoute), false, 'family 路由不得吞掉 autoSave 异常后继续返回成功')
  assert.equal(/autoSave after (join|restore) failed/.test(familyRoute), false)
})
