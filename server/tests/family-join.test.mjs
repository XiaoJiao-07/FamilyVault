// 服务端加入家庭：事务 / 外键 / 归档恢复回归测试
//
// 运行：cd server && node --test tests/*.test.mjs
// 使用项目已有依赖 sql.js 的内存数据库，表结构与生产共用 src/models/schema.js，
// 不使用简化 schema，避免测试掩盖真实外键问题。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

import { createMemoryDatabase } from '../src/models/database.js'
import {
  joinFamily,
  listMembershipArchives,
  restoreMembershipArchive
} from '../src/services/familyJoin.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 第七轮：归档前会真实备份媒体二进制。所有测试只使用系统临时目录，绝不触碰生产 uploads。
const mediaRoot = mkdtempSync(path.join(os.tmpdir(), 'fv-family-join-'))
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
  rmSync(mediaRoot, { recursive: true, force: true })
})

function seedMediaFile(db, filename = 'a-photo.jpg') {
  const content = Buffer.from(`family-join-media-fixture:${filename}`)
  mkdirSync(process.env.UPLOAD_DIR, { recursive: true })
  writeFileSync(path.join(process.env.UPLOAD_DIR, filename), content)
  const sha256 = crypto.createHash('sha256').update(content).digest('hex')
  db.run(
    'INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [filename, '老照片.jpg', 'image/jpeg', content.length, 'image', 1, 1, sha256]
  )
  return { filename, sha256, size: content.length }
}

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
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 1)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-1', 1)")
  seedMediaFile(db)
  return db
}

test('未显式确认时拒绝加入，旧 membership 与数据完全不变', async () => {
  const db = await seed()
  const result = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: false })

  assert.equal(result.ok, false)
  assert.equal(result.confirmationRequired, true)
  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
})

test('加入 B 不删除旧家庭数据：family_data / family / media_files 全部保留，并生成服务端归档', async () => {
  const db = await seed()
  const result = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.archivedFrom, 1)
  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM families WHERE id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)

  const archives = all(db, 'SELECT * FROM family_join_archives WHERE user_id = 1')
  assert.equal(archives.length, 1)
  const snapshot = JSON.parse(archives[0].snapshot)
  assert.equal(snapshot.family.name, 'A 家')
  assert.equal(snapshot.membership.role, 'owner')
  assert.equal(snapshot.familyData.length, 1)
  assert.equal(snapshot.mediaFiles.length, 1)
  assert.deepEqual(snapshot.familyData[0].value, '[{"id":1,"name":"A家祖父"}]')

  const summary = listMembershipArchives(db, 1)
  assert.equal(summary.length, 1)
  assert.equal(summary[0].fromFamilyId, 1)
  assert.equal(summary[0].dataCount, 1)
  assert.equal(summary[0].mediaCount, 1)
})

test('源码核查：加入流程不再删除 family_data / families / media_files', () => {
  const service = readFileSync(path.join(__dirname, '../src/services/familyJoin.js'), 'utf8')
  const route = readFileSync(path.join(__dirname, '../src/routes/family.js'), 'utf8')
  for (const sql of ['DELETE FROM family_data', 'DELETE FROM families', 'DELETE FROM media_files']) {
    assert.equal(service.includes(sql), false, `服务层不得执行 ${sql}`)
    assert.equal(route.includes(sql), false, `路由层不得执行 ${sql}`)
  }
  assert.equal(/BEGIN TRANSACTION/.test(service), true, '多步修改必须使用事务')
  assert.equal(/ROLLBACK/.test(service), true, '失败时必须回滚')
})

test('数据库操作中途失败必须完整回滚，不丢 A 的 membership / 数据 / 媒体', async () => {
  const db = await seed()
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'run') {
        return (sql, params) => {
          if (String(sql).startsWith('INSERT INTO family_memberships')) {
            throw new Error('forced failure at membership insert')
          }
          return target.run(sql, params)
        }
      }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    }
  })

  const result = joinFamily(proxy, { userId: 1, code: 'BBBB2222', confirmArchive: true })

  assert.equal(result.ok, false)
  assert.equal(result.status, 500)
  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 0, '归档写入也必须随事务回滚')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
})

test('media_files 外键约束启用：旧家庭仍有媒体时不能删除 family', async () => {
  const db = await seed()
  joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })

  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), [])
  let blocked = false
  try {
    db.run('DELETE FROM families WHERE id = 1')
  } catch {
    blocked = true
  }
  assert.equal(blocked, true, 'media_files 通过 family_id 引用 families，删除 family 应被外键阻断')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM families WHERE id = 1')[0].c, 1)
})

test('归档可恢复：恢复后 membership 回到 A，数据未被改写，旧家庭仍可再次归档', async () => {
  const db = await seed()
  const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
  assert.equal(joined.ok, true)

  const archives = listMembershipArchives(db, 1)
  assert.equal(archives.length, 1)
  assert.equal(archives[0].fromFamilyId, 1)
  assert.equal(archives[0].familyName, 'A 家')
  assert.equal(archives[0].dataCount, 1)
  assert.equal(archives[0].mediaCount, 1)

  const snapshot = JSON.parse(all(db, 'SELECT snapshot FROM family_join_archives')[0].snapshot)
  assert.equal(snapshot.familyData.length, 1)
  assert.equal(snapshot.mediaFiles[0].filename, 'a-photo.jpg')
  assert.equal(snapshot.membership.role, 'owner')

  const restored = restoreMembershipArchive(db, {
    userId: 1,
    archiveId: archives[0].id,
    confirmArchive: true
  })
  assert.equal(restored.ok, true)
  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
  assert.equal(listMembershipArchives(db, 1).length, 2, '切回时原家庭身份也应归档，不丢失线索')
})

/* ------------------------- 第四轮 P1-1：恢复业务完整性 ------------------------- */

async function seedWithMembers() {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (2, 'u2', '用户二', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (3, 'u3', '用户三', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (4, 'u4', '用户四', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 4)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role, joined_at) VALUES (1, 1, 'owner', '2024-01-01 00:00:00')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role, joined_at) VALUES (1, 2, 'member', '2024-01-02 00:00:00')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role, joined_at) VALUES (1, 3, 'member', '2024-01-03 00:00:00')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role, joined_at) VALUES (2, 4, 'owner', '2024-01-04 00:00:00')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1,\"name\":\"A家祖父\"}]', 'v-1', 1)")
  seedMediaFile(db)
  return db
}

function membershipRows(db, familyId) {
  return all(
    db,
    `SELECT user_id, role FROM family_memberships WHERE family_id = ${Number(familyId)} ORDER BY user_id`
  )
}

test('P1-1：owner 离开原家庭时其他成员仍可用，最早加入的成员继任 owner', async () => {
  const db = await seedWithMembers()
  const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })

  assert.equal(joined.ok, true, JSON.stringify(joined))
  assert.equal(joined.archivedFrom, 1)
  assert.equal(joined.ownerSuccessorId, 2, '最早加入的剩余成员 user2 应继任 owner')
  assert.equal(joined.role, 'member', '加入 B 后应为普通成员（B 原有 owner user4）')

  const membersA = membershipRows(db, 1)
  assert.deepEqual(membersA, [
    { user_id: 2, role: 'owner' },
    { user_id: 3, role: 'member' }
  ])
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE family_id = 1')[0].c, 2)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM families WHERE id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE user_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT family_id FROM family_memberships WHERE user_id = 1')[0].family_id, 2)
})

test('P1-1：原 owner 恢复归档后角色为 owner，且不覆盖或删除当前家庭其他成员', async () => {
  const db = await seedWithMembers()
  const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
  assert.equal(joined.ok, true)

  const archives = listMembershipArchives(db, 1)
  assert.equal(archives.length, 1)
  const restored = restoreMembershipArchive(db, {
    userId: 1,
    archiveId: archives[0].id,
    confirmArchive: true
  })

  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(restored.familyId, 1)
  assert.equal(restored.role, 'owner', '原 owner 恢复后应恢复 owner 角色')
  assert.deepEqual(membershipRows(db, 1), [
    { user_id: 1, role: 'owner' },
    { user_id: 2, role: 'owner' },
    { user_id: 3, role: 'member' }
  ], '继任 owner 与其他成员不得被删除或降级')
  assert.deepEqual(membershipRows(db, 2), [{ user_id: 4, role: 'owner' }],
    '当前家庭其他成员保持完好')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE user_id = 1')[0].c, 1,
    '恢复后用户只能有一条 membership')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)
})

test('P1-1：普通成员离开并恢复不会影响原家庭 owner 与其他成员', async () => {
  const db = await seedWithMembers()
  const joined = joinFamily(db, { userId: 2, code: 'BBBB2222', confirmArchive: true })
  assert.equal(joined.ok, true)
  assert.equal(joined.ownerSuccessorId, null, '普通成员离开不触发 owner 继任')

  assert.deepEqual(membershipRows(db, 1), [
    { user_id: 1, role: 'owner' },
    { user_id: 3, role: 'member' }
  ])

  const archive = listMembershipArchives(db, 2)[0]
  assert.equal(archive.role, 'member')
  const restored = restoreMembershipArchive(db, {
    userId: 2,
    archiveId: archive.id,
    confirmArchive: true
  })
  assert.equal(restored.ok, true)
  assert.equal(restored.role, 'member', '普通成员恢复后仍为 member')
  assert.deepEqual(membershipRows(db, 1), [
    { user_id: 1, role: 'owner' },
    { user_id: 2, role: 'member' },
    { user_id: 3, role: 'member' }
  ], '原 owner 与其他成员不得被覆盖或删除')
  assert.deepEqual(membershipRows(db, 2), [{ user_id: 4, role: 'owner' }])
})

test('P1-1：owner 独自离开时家庭数据保留，恢复后重新获得 owner 角色', async () => {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'u1', '用户一', 'x', 'member')")
  db.run("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (4, 'u4', '用户四', 'x', 'member')")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (2, 'B 家', 'BBBB2222', 4)")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'owner')")
  db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (2, 4, 'owner')")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[]', 'v-1', 1)")
  seedMediaFile(db)

  const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
  assert.equal(joined.ok, true)
  assert.equal(joined.ownerSuccessorId, null, '无其他成员时无继任者')
  assert.equal(membershipRows(db, 1).length, 0)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM families WHERE id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_data WHERE family_id = 1')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM media_files WHERE family_id = 1')[0].c, 1)

  const archive = listMembershipArchives(db, 1)[0]
  assert.equal(archive.role, 'owner')
  const restored = restoreMembershipArchive(db, { userId: 1, archiveId: archive.id, confirmArchive: true })
  assert.equal(restored.ok, true)
  assert.equal(restored.role, 'owner')
  assert.deepEqual(membershipRows(db, 1), [{ user_id: 1, role: 'owner' }])
})

test('P1-1：归档仅对应 userId 可读取和恢复，其他用户无法越权', async () => {
  const db = await seedWithMembers()
  const joined = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
  assert.equal(joined.ok, true)
  const archive = listMembershipArchives(db, 1)[0]
  assert.ok(archive)

  assert.equal(listMembershipArchives(db, 2).length, 0, '其他用户列表看不到该归档')
  assert.equal(listMembershipArchives(db, 3).length, 0)

  const forbidden = restoreMembershipArchive(db, {
    userId: 2,
    archiveId: archive.id,
    confirmArchive: true
  })
  assert.equal(forbidden.ok, false)
  assert.equal(forbidden.status, 404)
  assert.equal(lookupMembership(db, 1), 2, '归档所属用户未被切换')
  assert.equal(lookupMembership(db, 2), 1, '越权发起者未被切换')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE user_id = 2')[0].c, 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 1)
})

test('P1-1：恢复中途失败必须完整回滚，不破坏当前 membership 与原家庭其他成员', async () => {
  const db = await seedWithMembers()
  joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
  const archive = listMembershipArchives(db, 1)[0]

  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'run') {
        return (sql, params) => {
          if (String(sql).startsWith('INSERT INTO family_memberships')) {
            throw new Error('forced failure at restore membership insert')
          }
          return target.run(sql, params)
        }
      }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    }
  })

  const result = restoreMembershipArchive(proxy, {
    userId: 1,
    archiveId: archive.id,
    confirmArchive: true
  })
  assert.equal(result.ok, false)
  assert.equal(result.status, 500)
  assert.equal(lookupMembership(db, 1), 2, '当前 membership 必须保持原状')
  assert.deepEqual(membershipRows(db, 1), [
    { user_id: 2, role: 'owner' },
    { user_id: 3, role: 'member' }
  ], '原家庭其他成员不得被破坏')
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_join_archives')[0].c, 1,
    '恢复过程中生成的离开归档也必须随事务回滚')
})

test('P1-1：唯一 membership 约束保持有效，重复加入/恢复不产生多行', async () => {
  const db = await seedWithMembers()
  const first = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
  assert.equal(first.ok, true)

  const again = joinFamily(db, { userId: 1, code: 'BBBB2222', confirmArchive: true })
  assert.equal(again.ok, false)
  assert.equal(again.status, 400)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE user_id = 1')[0].c, 1)

  // 数据库层唯一约束（user_id UNIQUE）确实有效
  let blocked = false
  try {
    db.run("INSERT INTO family_memberships (family_id, user_id, role) VALUES (1, 1, 'member')")
  } catch {
    blocked = true
  }
  assert.equal(blocked, true, 'family_memberships.user_id 的唯一约束必须阻止重复 membership')

  const archive = listMembershipArchives(db, 1)[0]
  const noConfirm = restoreMembershipArchive(db, {
    userId: 1,
    archiveId: archive.id,
    confirmArchive: false
  })
  assert.equal(noConfirm.ok, false)
  assert.equal(noConfirm.confirmationRequired, true)
  assert.equal(lookupMembership(db, 1), 2)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE user_id = 1')[0].c, 1)

  const restored = restoreMembershipArchive(db, {
    userId: 1,
    archiveId: archive.id,
    confirmArchive: true
  })
  assert.equal(restored.ok, true)
  assert.equal(lookupMembership(db, 1), 1)
  assert.equal(all(db, 'SELECT COUNT(*) AS c FROM family_memberships WHERE user_id = 1')[0].c, 1)
})

test('P1-1：恢复到无 owner 的原家庭时自动承担 owner，避免家庭永久失去管理能力', async () => {
  const db = await seedWithMembers()
  // 构造原家庭仅剩普通成员 user2（owner 已不在）
  db.run('DELETE FROM family_memberships WHERE family_id = 1 AND user_id IN (1, 3)')

  const joined = joinFamily(db, { userId: 2, code: 'BBBB2222', confirmArchive: true })
  assert.equal(joined.ok, true)
  assert.equal(joined.role, 'member')
  assert.equal(membershipRows(db, 1).length, 0)

  const archive = listMembershipArchives(db, 2)[0]
  assert.equal(archive.role, 'member')
  const restored = restoreMembershipArchive(db, {
    userId: 2,
    archiveId: archive.id,
    confirmArchive: true
  })
  assert.equal(restored.ok, true)
  assert.equal(restored.role, 'owner', '原家庭无 owner 时必须由恢复者承担 owner')
  assert.deepEqual(membershipRows(db, 1), [{ user_id: 2, role: 'owner' }])
})

function lookupMembership(db, userId) {
  const rows = all(db, `SELECT family_id FROM family_memberships WHERE user_id = ${Number(userId)}`)
  return rows.length ? rows[0].family_id : null
}
