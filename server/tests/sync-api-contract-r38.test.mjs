// 第三十八阶段任务 4：同步 API 完整性真实 HTTP 契约回归
//
// 使用真实 Express + sql.js 数据库，验证：
// 1. 旧版 syncAPI 裸 { value } 请求（缺 expectedFamilyId）被服务端 409 family-scope-mismatch 拒绝且不落库；
// 2. 带 expectedFamilyId 但已有记录缺 baseVersion 被 409 missing-base-version 拒绝；
// 3. 过期 baseVersion 被 409 version-mismatch 拒绝并返回服务端版本；
// 4. 修复后的 syncAPI 契约载荷 { value, baseVersion, expectedFamilyId } 正常写入并返回 version；
// 5. GET 单条/全量响应形态与 syncAPI.downloadData 读取 data.data 一致；
// 6. 当前 client/src 业务代码无 syncAPI 调用方（仅保留接口定义，不擅自删除）。

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRealServer } from '../../tests/helpers/real-server.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_SRC = path.resolve(__dirname, '../../client/src')

let srv = null
before(async () => { srv = await startRealServer() })
after(async () => { if (srv) await srv.close() })

async function putData(user, key, body) {
  const res = await fetch(`${srv.base}/api/data/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: srv.jsonHeaders(user.token),
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.json() }
}

test('syncAPI 原始裸 { value } 请求不符合写入契约：服务端 409 family-scope-mismatch 且不落库', async () => {
  const user = await srv.register('syncr38a')
  const result = await putData(user, 'heirlooms', { value: [{ id: 'x', title: '裸载荷' }] })
  assert.equal(result.status, 409)
  assert.equal(result.body.success, false)
  assert.equal(result.body.reason, 'family-scope-mismatch')
  assert.equal(result.body.expectedFamilyId, null)

  const getRes = await fetch(`${srv.base}/api/data/heirlooms`, { headers: srv.jsonHeaders(user.token) })
  const getBody = await getRes.json()
  assert.equal(getBody.data, null, '被拒绝的写入不得产生任何记录')
})

test('已有记录缺少 baseVersion → 409 missing-base-version；过期 baseVersion → 409 version-mismatch', async () => {
  const user = await srv.register('syncr38b')
  const created = await putData(user, 'heirlooms', {
    value: [{ id: '1', title: '首版' }],
    baseVersion: null,
    expectedFamilyId: user.family.id
  })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.ok(created.body.version)

  const missingBase = await putData(user, 'heirlooms', {
    value: [{ id: '2', title: '未带版本' }],
    expectedFamilyId: user.family.id
  })
  assert.equal(missingBase.status, 409)
  assert.equal(missingBase.body.reason, 'missing-base-version')
  assert.equal(missingBase.body.version, created.body.version)
  assert.deepEqual(missingBase.body.data, [{ id: '1', title: '首版' }], '冲突响应返回服务端当前值')

  const stale = await putData(user, 'heirlooms', {
    value: [{ id: '3', title: '过期版本' }],
    baseVersion: 'stale-version',
    expectedFamilyId: user.family.id
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.reason, 'version-mismatch')
})

test('修复后的 syncAPI 契约载荷（expectedFamilyId + baseVersion）正常写入并按版本递增', async () => {
  const user = await srv.register('syncr38c')
  const first = await putData(user, 'heirlooms', {
    value: [{ id: '1', title: '第一版' }],
    baseVersion: null,
    expectedFamilyId: user.family.id
  })
  assert.equal(first.status, 200)
  const v1 = first.body.version
  assert.ok(v1)

  const second = await putData(user, 'heirlooms', {
    value: [{ id: '1', title: '第二版' }],
    baseVersion: v1,
    expectedFamilyId: user.family.id
  })
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.ok(second.body.version)
  assert.notEqual(second.body.version, v1)
})

test('GET 单条与全量响应形态与 syncAPI.downloadData 读取 data.data 一致', async () => {
  const user = await srv.register('syncr38d')
  const value = [{ id: 'd1', title: '下载形态' }]
  const put = await putData(user, 'heirlooms', { value, baseVersion: null, expectedFamilyId: user.family.id })
  assert.equal(put.status, 200)

  const singleRes = await fetch(`${srv.base}/api/data/heirlooms`, { headers: srv.jsonHeaders(user.token) })
  const single = await singleRes.json()
  assert.equal(single.success, true)
  assert.deepEqual(single.data, value, '单条 GET 的 data 字段直接是数据值，syncAPI 返回 data.data 正确')
  assert.equal(single.version, put.body.version)

  const allRes = await fetch(`${srv.base}/api/data`, { headers: srv.jsonHeaders(user.token) })
  const all = await allRes.json()
  assert.equal(all.success, true)
  assert.equal(all.familyId, user.family.id)
  assert.deepEqual(all.data.heirlooms.value, value)
  assert.equal(all.data.heirlooms.version, put.body.version)
})

test('跨家庭 expectedFamilyId 仍由服务端 membership 拒绝（迟到旧家庭上传无法写入）', async () => {
  const userA = await srv.register('syncr38e')
  const userB = await srv.register('syncr38f')
  const mismatch = await putData(userA, 'heirlooms', {
    value: [{ id: 'x', title: '冒充其他家庭' }],
    baseVersion: null,
    expectedFamilyId: userB.family.id
  })
  assert.equal(mismatch.status, 409)
  assert.equal(mismatch.body.reason, 'family-scope-mismatch')
})

test('client/src 业务代码当前不调用 syncAPI（保留接口，防止静默绕过 StorageManager 上传门禁）', () => {
  const offenders = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!/\.(js|mjs|vue|ts)$/.test(entry.name)) continue
      if (path.resolve(full) === path.resolve(CLIENT_SRC, 'utils/api.js')) continue
      const text = fs.readFileSync(full, 'utf8')
      if (/\bsyncAPI\b/.test(text)) offenders.push(path.relative(CLIENT_SRC, full))
    }
  }
  walk(CLIENT_SRC)
  assert.deepEqual(offenders, [], `发现新的 syncAPI 调用方：${offenders.join(', ')}；应改用 StorageManager 受控同步`)
})
