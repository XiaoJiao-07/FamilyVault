// 服务端加入家庭：事务 / 外键 / 归档恢复回归测试
//
// 运行：cd server && node --test tests/*.test.mjs
// 使用项目已有依赖 sql.js 的内存数据库，表结构与生产共用 src/models/schema.js，
// 不使用简化 schema，避免测试掩盖真实外键问题。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { createMemoryDatabase } from '../src/models/database.js'
import {
  joinFamily,
  listMembershipArchives,
  restoreMembershipArchive
} from '../src/services/familyJoin.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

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
  db.run("INSERT INTO media_files (filename, original_name, mime_type, size, kind, family_id, uploaded_by) VALUES ('a-photo.jpg', '老照片.jpg', 'image/jpeg', 1024, 'image', 1, 1)")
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
