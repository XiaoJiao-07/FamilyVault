// 持久化可靠性评估 —— 第四轮 P1-2 特征化测试
//
// 运行：cd server && node --test tests/persistence-assessment.test.mjs
//
// 说明：本轮按要求只评估、不改动 database.js 持久化实现。
// 以下测试如实记录当前实现的行为与已知风险（特征化测试），
// 当 Phase 1/2 修复落地时应同步更新为验收测试。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import initSqlJs from 'sql.js'

import { createMemoryDatabase } from '../src/models/database.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

test('现状记录：saveDatabase 直接 writeFileSync 覆盖，无临时文件/rename/fsync', () => {
  const src = readFileSync(path.join(__dirname, '../src/models/database.js'), 'utf8')
  assert.equal(/export function autoSave\(\)\s*\{\s*saveDatabase\(\)/.test(src), true)
  assert.equal(src.includes('fs.writeFileSync(dbPath, buffer)'), true, '当前实现为直接覆盖写')
  const saveFn = src.slice(src.indexOf('function saveDatabase()'), src.indexOf('export async function initDatabase'))
  assert.equal(saveFn.includes('renameSync'), false, '当前无原子替换')
  assert.equal(saveFn.includes('mkdtemp') || saveFn.includes('.tmp'), false, '当前无临时文件')
  assert.equal(saveFn.includes('fsync'), false, '当前无 fsync')
})

test('现状记录：join/restore 路由吞掉 autoSave 异常仍返回成功（Phase 2 需修复）', () => {
  const src = readFileSync(path.join(__dirname, '../src/routes/family.js'), 'utf8')
  assert.equal(src.includes("try { autoSave() } catch (error) { console.error('autoSave after join failed:', error) }"), true)
  assert.equal(src.includes("try { autoSave() } catch (error) { console.error('autoSave after restore failed:', error) }"), true)
  assert.equal(src.includes('return res.json({\n      success: true,'), true, '持久化失败后当前仍会返回 success: true')
})

test('现状记录：PUT /api/data 先修改内存再 autoSave，autoSave 抛错时内存已变更', () => {
  const route = readFileSync(path.join(__dirname, '../src/routes/data.js'), 'utf8')
  const service = readFileSync(path.join(__dirname, '../src/services/familyData.js'), 'utf8')
  const idxWrite = route.indexOf('const result = writeFamilyData')
  const idxSave = route.indexOf('autoSave()')
  assert.ok(idxWrite >= 0 && idxSave > idxWrite, '写入服务先修改内存，随后才 autoSave')
  assert.equal(/catch \(error\) \{\s*console\.error\('write data failed:', error\)\s*return res\.status\(500\)/.test(route), true)
  assert.ok(service.includes('db.run('), '服务内直接修改内存数据库')
  // 没有回滚/降级逻辑：catch 中只有日志与 500 响应
  const catchBlock = route.slice(route.indexOf("catch (error) {\n    console.error('write data failed:'"))
  assert.equal(catchBlock.includes('ROLLBACK') || catchBlock.includes('restore'), false)
})

test('整库导出/重载往返数据保持一致', async () => {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  db.run("INSERT INTO family_data (family_id, data_key, value, version, updated_by) VALUES (1, 'family_members', '[{\"id\":1}]', 'v-1', 1)")
  const buffer = Buffer.from(db.export())

  const SQL = await initSqlJs()
  const reloaded = new SQL.Database(buffer)
  const result = reloaded.exec("SELECT value FROM family_data WHERE family_id = 1 AND data_key = 'family_members'")
  assert.equal(result.length, 1)
  assert.deepEqual(JSON.parse(result[0].values[0][0]), [{ id: 1 }])
})

test('整库文件截断损坏后重载失败（说明直接覆盖写需要原子替换与备份）', async () => {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  const buffer = Buffer.from(db.export())
  const truncated = buffer.subarray(0, Math.max(16, Math.floor(buffer.length / 2)))

  const SQL = await initSqlJs()
  // sql.js 构造阶段不报错，首次访问数据库页面时才抛出损坏错误
  assert.throws(() => {
    const reloaded = new SQL.Database(truncated)
    reloaded.exec('SELECT count(*) FROM sqlite_master')
  }, /database disk image is malformed|file is not a database/i)
})

test('重载后 foreign_keys 默认恢复为 OFF，必须每次打开显式启用', async () => {
  const db = await createMemoryDatabase()
  db.run("INSERT INTO families (id, name, invite_code, created_by) VALUES (1, 'A 家', 'AAAA1111', 1)")
  const buffer = Buffer.from(db.export())

  const SQL = await initSqlJs()
  const reloaded = new SQL.Database(buffer)
  const before = reloaded.exec('PRAGMA foreign_keys')
  assert.equal(before[0].values[0][0], 0, 'PRAGMA 不随库文件持久化')
  reloaded.run('PRAGMA foreign_keys = ON')
  const after = reloaded.exec('PRAGMA foreign_keys')
  assert.equal(after[0].values[0][0], 1)
})
