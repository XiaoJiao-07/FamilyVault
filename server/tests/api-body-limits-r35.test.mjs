// 第三十五阶段：API 请求体大小边界与统一数据契约（真实 HTTP 集成测试）
//
// 覆盖：
// 1. 正常大小数据可写入；接近 2MiB 上限的数据可正常处理并读回；
// 2. 超过值上限（2 MiB，按序列化后 UTF-8 字节数）返回 413，且不修改数据库；
// 3. 超过 JSON 请求体上限（4 MiB）在解析阶段返回 413，不进入业务、不落库；
// 4. 错误 Content-Type 不能绕过限制或写入数据（415）；
// 5. 压缩请求（gzip/deflate/br）按解压后字节数受同一上限约束，压缩无法绕过；
// 6. 服务端常量、客户端常量与文档契约一致。
//
// 使用真实 Express 应用、真实 sql.js 数据库与临时目录，不使用 mock。

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

import { startRealServer } from '../../tests/helpers/real-server.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')

const MAX_VALUE = 2 * 1024 * 1024
const MAX_BODY = 4 * 1024 * 1024

let srv = null

before(async () => { srv = await startRealServer() })
after(async () => { if (srv) await srv.close() })

function jsonHeaders(token, extra = {}) {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Auth-Token': token, ...extra }
}

async function putRaw(token, key, body, extraHeaders = {}) {
  const res = await fetch(`${srv.base}/api/data/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: jsonHeaders(token, extraHeaders),
    body
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, body: json }
}

async function getData(token, key) {
  const res = await fetch(`${srv.base}/api/data/${encodeURIComponent(key)}`, {
    headers: jsonHeaders(token)
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

function envelope(value, extra = {}) {
  return { value, baseVersion: null, expectedFamilyId: extra.expectedFamilyId, ...extra }
}

test('正常大小与接近 2MiB 上限的数据可写入并读回；超过值上限返回 413 且不落库', async () => {
  const alice = await srv.register('limit_a')
  const fid = alice.family.id
  const key = 'r35_limit_note'

  // 正常大小
  const small = await putRaw(alice.token, key, JSON.stringify(envelope({ title: '家庭故事', body: '普通大小' }, { expectedFamilyId: fid })))
  assert.equal(small.status, 200, JSON.stringify(small.body))
  assert.equal(small.body.success, true)
  let version = small.body.version
  const gotSmall = await getData(alice.token, key)
  assert.deepEqual(gotSmall.body.data, { title: '家庭故事', body: '普通大小' })

  // 接近上限：值序列化后恰好等于 2 MiB（UTF-8 字节）
  const nearValue = 'a'.repeat(MAX_VALUE - 2) // JSON.stringify -> 引号 2 字节 + 内容 = MAX_VALUE
  assert.equal(Buffer.byteLength(JSON.stringify(nearValue), 'utf8'), MAX_VALUE)
  const near = await putRaw(alice.token, key, JSON.stringify({ value: nearValue, baseVersion: version, expectedFamilyId: fid }))
  assert.equal(near.status, 200, JSON.stringify(near.body).slice(0, 300))
  assert.equal(near.body.success, true)
  version = near.body.version
  const gotNear = await getData(alice.token, key)
  assert.equal(gotNear.body.version, version)
  assert.equal(typeof gotNear.body.data, 'string')
  assert.equal(gotNear.body.data.length, MAX_VALUE - 2)

  // 超过 1 字节：413 value-too-large，数据库保持上一版本
  const overValue = 'b'.repeat(MAX_VALUE - 1) // 序列化后 MAX_VALUE + 1
  const over = await putRaw(alice.token, key, JSON.stringify({ value: overValue, baseVersion: version, expectedFamilyId: fid }))
  assert.equal(over.status, 413)
  assert.equal(over.body.success, false)
  assert.equal(over.body.reason, 'value-too-large')
  assert.equal(over.body.limitBytes, MAX_VALUE)
  const afterOver = await getData(alice.token, key)
  assert.equal(afterOver.body.version, version, '超限请求不得修改版本或数据')
  assert.equal(afterOver.body.data, nearValue, '超限请求不得修改已存值')

  // 多字节字符：字符数小于 2M 但 UTF-8 字节数超限，同样必须 413（按字节而非字符计数）
  const multibyte = '汉'.repeat(Math.floor(MAX_VALUE / 3) + 16)
  assert.ok(multibyte.length < MAX_VALUE && Buffer.byteLength(JSON.stringify(multibyte), 'utf8') > MAX_VALUE)
  const mb = await putRaw(alice.token, key, JSON.stringify({ value: multibyte, baseVersion: version, expectedFamilyId: fid }))
  assert.equal(mb.status, 413)
  assert.equal(mb.body.reason, 'value-too-large')
  const afterMb = await getData(alice.token, key)
  assert.equal(afterMb.body.version, version)
  assert.equal(afterMb.body.data, nearValue)
})

test('超过 JSON 请求体上限（4MiB）在解析阶段返回 413 payload-too-large，不落库', async () => {
  const bob = await srv.register('limit_b')
  const fid = bob.family.id
  const key = 'r35_body_limit'
  const first = await putRaw(bob.token, key, JSON.stringify(envelope({ ok: 1 }, { expectedFamilyId: fid })))
  assert.equal(first.status, 200)
  const version = first.body.version

  const payload = JSON.stringify({
    value: 'x'.repeat(MAX_BODY + 1024),
    baseVersion: version,
    expectedFamilyId: fid
  })
  assert.ok(Buffer.byteLength(payload, 'utf8') > MAX_BODY)
  const res = await putRaw(bob.token, key, payload)
  assert.equal(res.status, 413)
  assert.equal(res.body.success, false)
  assert.equal(res.body.reason, 'payload-too-large')

  const afterOver = await getData(bob.token, key)
  assert.equal(afterOver.body.version, version)
  assert.deepEqual(afterOver.body.data, { ok: 1 })
})

test('错误 Content-Type 不能绕过请求体限制或写入数据（415）', async () => {
  const carol = await srv.register('limit_c')
  const fid = carol.family.id
  const key = 'r35_ct_guard'
  const good = await putRaw(carol.token, key, JSON.stringify(envelope({ stored: true }, { expectedFamilyId: fid })))
  assert.equal(good.status, 200)
  const version = good.body.version

  // 1) 合法 JSON 内容但 Content-Type 为 text/plain：拒绝，不写入
  const textPlain = await fetch(`${srv.base}/api/data/${key}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${carol.token}`, 'X-Auth-Token': carol.token },
    body: JSON.stringify({ value: { hacked: true }, baseVersion: version, expectedFamilyId: fid })
  })
  assert.equal(textPlain.status, 415)
  const tpBody = await textPlain.json()
  assert.equal(tpBody.reason, 'unsupported-media-type')

  // 2) 无 Content-Type：拒绝
  const noType = await fetch(`${srv.base}/api/data/${key}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${carol.token}`, 'X-Auth-Token': carol.token },
    body: Buffer.from(JSON.stringify({ value: { hacked: 2 }, baseVersion: version, expectedFamilyId: fid }))
  })
  assert.equal(noType.status, 415)
  assert.equal((await noType.json()).reason, 'unsupported-media-type')

  // 3) 非 UTF-8 字符集：解析阶段拒绝（415），不写入
  const badCharset = await fetch(`${srv.base}/api/data/${key}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json; charset=iso-8859-1', Authorization: `Bearer ${carol.token}`, 'X-Auth-Token': carol.token },
    body: JSON.stringify({ value: { hacked: 3 }, baseVersion: version, expectedFamilyId: fid })
  })
  assert.equal(badCharset.status, 415)
  assert.equal((await badCharset.json()).reason, 'unsupported-charset')

  // 4) 错误 Content-Type + 超大请求体：不能借未解析绕过 4MiB 上限写入
  const hugeText = await fetch(`${srv.base}/api/data/${key}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${carol.token}`, 'X-Auth-Token': carol.token },
    body: 'y'.repeat(MAX_BODY + 2048)
  })
  assert.equal(hugeText.status, 415)
  assert.equal((await hugeText.json()).reason, 'unsupported-media-type')

  // 5) 畸形 JSON：400 且不写入
  const malformed = await putRaw(carol.token, key, '{"value": {broken')
  assert.equal(malformed.status, 400)
  assert.equal(malformed.body.reason, 'invalid-json')

  const after = await getData(carol.token, key)
  assert.equal(after.body.version, version)
  assert.deepEqual(after.body.data, { stored: true })
})

test('压缩请求按解压后大小受同一上限约束：gzip/deflate 超限 413，合法压缩可写入，未支持编码 415', async () => {
  const dave = await srv.register('limit_d')
  const fid = dave.family.id
  const key = 'r35_compressed'
  const base = await putRaw(dave.token, key, JSON.stringify(envelope({ mode: 'plain' }, { expectedFamilyId: fid })))
  assert.equal(base.status, 200)
  const version = base.body.version

  // 1) 合法 gzip 小请求：可正常写入（解析器支持解压）
  const smallJson = JSON.stringify({ value: { mode: 'gzip', ok: true }, baseVersion: version, expectedFamilyId: fid })
  const gzSmall = await putRaw(dave.token, key, zlib.gzipSync(Buffer.from(smallJson)), { 'Content-Encoding': 'gzip' })
  assert.equal(gzSmall.status, 200, JSON.stringify(gzSmall.body))
  let currentVersion = gzSmall.body.version
  assert.deepEqual((await getData(dave.token, key)).body.data, { mode: 'gzip', ok: true })

  // 2) gzip 炸弹：压缩后仅数 KB，解压后超过 4MiB 请求体上限 -> 413 payload-too-large
  const bombJson = JSON.stringify({ value: 'z'.repeat(MAX_BODY + 64 * 1024), baseVersion: currentVersion, expectedFamilyId: fid })
  const bombGz = zlib.gzipSync(Buffer.from(bombJson))
  assert.ok(bombGz.length < 32 * 1024, '压缩后体积应远小于上限')
  const bomb = await putRaw(dave.token, key, bombGz, { 'Content-Encoding': 'gzip' })
  assert.equal(bomb.status, 413)
  assert.equal(bomb.body.reason, 'payload-too-large')
  let after = await getData(dave.token, key)
  assert.equal(after.body.version, currentVersion)
  assert.deepEqual(after.body.data, { mode: 'gzip', ok: true })

  // 3) 解压后请求体未超 4MiB，但值本身超过 2MiB 业务上限 -> 413 value-too-large（deflate）
  const overValueJson = JSON.stringify({ value: 'q'.repeat(MAX_VALUE), baseVersion: currentVersion, expectedFamilyId: fid })
  const defOver = await putRaw(dave.token, key, zlib.deflateSync(Buffer.from(overValueJson)), { 'Content-Encoding': 'deflate' })
  assert.equal(defOver.status, 413)
  assert.equal(defOver.body.reason, 'value-too-large')
  after = await getData(dave.token, key)
  assert.equal(after.body.version, currentVersion)
  assert.deepEqual(after.body.data, { mode: 'gzip', ok: true })

  // 4) 未受支持的 br 编码：明确 415（不尝试解压、不写入）；即使解压后超限也不能被当作合法请求
  const brBomb = zlib.brotliCompressSync(Buffer.from(bombJson))
  const br = await putRaw(dave.token, key, brBomb, { 'Content-Encoding': 'br' })
  assert.equal(br.status, 415)
  assert.equal(br.body.reason, 'unsupported-content-encoding')
  after = await getData(dave.token, key)
  assert.equal(after.body.version, currentVersion)
  assert.deepEqual(after.body.data, { mode: 'gzip', ok: true })

  // 5) 未知压缩编码：415，不写入
  const unknown = await putRaw(dave.token, key, Buffer.from(smallJson), { 'Content-Encoding': 'x-custom-compress' })
  assert.equal(unknown.status, 415)
  assert.equal(unknown.body.reason, 'unsupported-content-encoding')
  after = await getData(dave.token, key)
  assert.equal(after.body.version, currentVersion)

  // 6) 声明 gzip 但实际不是 gzip：解析失败（400），不写入、不崩溃
  const corrupt = await putRaw(dave.token, key, Buffer.from(smallJson), { 'Content-Encoding': 'gzip' })
  assert.ok(corrupt.status === 400 || corrupt.status === 415, `unexpected ${corrupt.status}`)
  after = await getData(dave.token, key)
  assert.equal(after.body.version, currentVersion)
  assert.deepEqual(after.body.data, { mode: 'gzip', ok: true })
})

test('服务端限制常量、客户端预检常量与接口文档契约一致', async () => {
  const limits = await import('../src/config/limits.js')
  assert.equal(limits.MAX_FAMILY_VALUE_BYTES, MAX_VALUE)
  assert.equal(limits.MAX_JSON_BODY_BYTES, MAX_BODY)
  assert.equal(limits.MAX_URLENCODED_BODY_BYTES, 64 * 1024)

  const clientStorage = await import('../../client/src/utils/storage.js')
  assert.equal(clientStorage.MAX_FAMILY_VALUE_BYTES, limits.MAX_FAMILY_VALUE_BYTES, '客户端与服务端值上限必须一致')
  assert.equal(clientStorage.familyValueByteLength('汉'), Buffer.byteLength(JSON.stringify('汉'), 'utf8'))

  const doc = fs.readFileSync(path.join(ROOT, 'docs/API_DATA_LIMITS.md'), 'utf8')
  assert.match(doc, /2 MiB/, '文档必须写明 2 MiB 单值上限')
  assert.match(doc, /4 MiB/, '文档必须写明 4 MiB JSON 请求体上限')
  assert.match(doc, /64 KiB/, '文档必须写明 64 KiB urlencoded 上限')
  assert.match(doc, /gzip/, '文档必须说明压缩请求限制')
  assert.match(doc, /413/, '文档必须说明超限 413')
  assert.match(doc, /415/, '文档必须说明 Content-Type/编码拒绝 415')
})
