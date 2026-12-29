// 根目录安全边界回归：node --test tests/boundary.test.mjs
// 第三十四阶段：由「静态字符串断言旧实现」改为「真实 Express 应用 + 真实 sql.js 数据库 + 真实 HTTP」，
// 对应当前真实业务代码（createAuthGuard / writeFamilyData / authorizeMediaAccess / 归档加入 / 已下线旧接口）。
// 目的：把已实现的安全边界钉住，AI 改代码时若悄悄删掉鉴权/校验/限流/冲突检测，测试先红。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRealServer, makeUsername, ROOT_JWT_SECRET, PNG } from './helpers/real-server.mjs'

const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

let srv
before(async () => { srv = await startRealServer() })
after(async () => { if (srv) await srv.close() })

const b64urlJson = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
const decodePayload = (token) => JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))

function signToken(header, payload, secret = ROOT_JWT_SECRET) {
  const alg = header.alg
  const digest = alg === 'HS384' ? 'sha384' : alg === 'HS512' ? 'sha512' : 'sha256'
  const signingInput = `${b64urlJson(header)}.${b64urlJson(payload)}`
  const signature = crypto.createHmac(digest, secret).update(signingInput).digest('base64url')
  return `${signingInput}.${signature}`
}

async function postJson(url, body, token) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}`, 'X-Auth-Token': token } : {})
    },
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

test('未登录访问受保护接口应被 401 拦截（鉴权中间件 fail-closed，真实 HTTP）', async () => {
  const protectedCalls = [
    ['GET', '/api/auth/me'],
    ['GET', '/api/data'],
    ['PUT', '/api/data/anonymous', { value: { x: 1 } }],
    ['GET', '/api/family'],
    ['GET', '/api/interview/ai-status'],
    ['GET', '/api/upload/sign?names=x.png'],
    ['GET', '/api/upload/manifest'],
    ['POST', '/api/upload/backup'],
    ['POST', '/api/upload/restore'],
    ['DELETE', '/api/upload/x.png']
  ]
  for (const [method, url, body] of protectedCalls) {
    const res = await fetch(`${srv.base}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    })
    assert.equal(res.status, 401, `${method} ${url} 未登录必须 401`)
    const parsed = await res.json()
    assert.equal(parsed.success, false)
    assert.equal(parsed.message, '请先登录')
  }

  // 非法格式令牌同样 401 且不泄露内部原因
  const malformed = await fetch(`${srv.base}/api/auth/me`, {
    headers: { Authorization: 'Bearer not-a-jwt', 'X-Auth-Token': 'not-a-jwt' }
  })
  assert.equal(malformed.status, 401)
  const malformedBody = await malformed.json()
  assert.equal(malformedBody.success, false)
  assert.equal(malformedBody.message, '登录已失效，请重新登录')
})

test('家庭数据/家庭/AI采访路由整组挂鉴权（逐端点真实 HTTP）', async () => {
  const routes = [
    ['GET', '/api/data'],
    ['GET', '/api/data/any_key'],
    ['PUT', '/api/data/any_key', { value: { a: 1 }, expectedFamilyId: 1 }],
    ['GET', '/api/family'],
    ['PUT', '/api/family', { name: '越权改名' }],
    ['POST', '/api/family/join', { code: 'ABC123' }],
    ['GET', '/api/family/archives'],
    ['POST', '/api/family/archives/1/restore', {}],
    ['POST', '/api/family/invite/rotate', {}],
    ['GET', '/api/interview/ai-status'],
    ['POST', '/api/interview/opening', { interviewee: {} }],
    ['POST', '/api/interview/turn', { userText: '你好' }]
  ]
  for (const [method, url, body] of routes) {
    const res = await fetch(`${srv.base}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    })
    assert.equal(res.status, 401, `${method} ${url} 必须由整组鉴权拦截为 401`)
    const parsed = await res.json()
    assert.equal(parsed.success, false)
  }
})

test('上传/签名/删除媒体必须登录且校验家庭归属（真实 HTTP + 真实签名）', async () => {
  // 未登录直接访问上传/签名/删除：401
  const anonForm = new FormData()
  anonForm.append('image', new Blob([PNG], { type: 'image/png' }), 'anon.png')
  for (const [label, res] of [
    ['上传图片', await fetch(`${srv.base}/api/upload/image`, { method: 'POST', body: anonForm })],
    ['签名单个', await fetch(`${srv.base}/api/upload/sign?names=x.png`)],
    ['删除', await fetch(`${srv.base}/api/upload/x.png`, { method: 'DELETE' })]
  ]) {
    assert.equal(res.status, 401, `未登录${label}必须 401`)
  }

  const alice = await srv.register('media_a')
  const bob = await srv.register('media_b')
  const photo = await srv.uploadPng(alice.token, 'alice.png')
  const photo2 = await srv.uploadPng(alice.token, 'alice2.png')

  // alice 的签名 URL 可下载且不缓存
  const ok = await fetch(`${srv.base}${photo.url}`)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG)

  // bob 不能为 alice 媒体换取签名链接
  const bobSign = await fetch(`${srv.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
    headers: srv.jsonHeaders(bob.token)
  })
  assert.equal(bobSign.status, 200)
  const bobUrls = await bobSign.json()
  assert.equal(Object.prototype.hasOwnProperty.call(bobUrls.urls || {}, photo.filename), false)

  // bob 不能删除 alice 家庭媒体（按家庭作用域查不到）
  const bobDelete = await fetch(`${srv.base}/api/upload/${encodeURIComponent(photo.filename)}`, {
    method: 'DELETE',
    headers: srv.jsonHeaders(bob.token)
  })
  assert.equal(bobDelete.status, 404)
  assert.equal((await fetch(`${srv.base}${photo.url}`)).status, 200, 'alice 媒体应保持可用')

  // 篡改签名任意绑定字段 / 路径 / 缺参数：403 media-link-invalid
  const tamperCases = [
    ['签名', (u) => u.searchParams.set('s', 'AAAA')],
    ['家庭', (u) => u.searchParams.set('f', String(bob.family.id))],
    ['用户', (u) => u.searchParams.set('u', String(bob.user.id))],
    ['会话', (u) => u.searchParams.set('sid', 'f'.repeat(64))],
    ['过期时间', (u) => u.searchParams.set('e', String(Number(u.searchParams.get('e')) + 3600000))],
    ['文件名路径', (u) => { u.pathname = `/api/upload/${encodeURIComponent(photo2.filename)}` }]
  ]
  for (const [label, mutate] of tamperCases) {
    const url = new URL(`${srv.base}${photo.url}`)
    mutate(url)
    const res = await fetch(url)
    assert.equal(res.status, 403, `篡改${label}必须 403`)
    assert.equal((await res.json()).reason, 'media-link-invalid')
  }
  for (const param of ['f', 'u', 'sid', 'e', 's']) {
    const url = new URL(`${srv.base}${photo.url}`)
    url.searchParams.delete(param)
    const res = await fetch(url)
    assert.equal(res.status, 403, `缺少参数 ${param} 必须 403`)
    assert.equal((await res.json()).reason, 'media-link-invalid')
  }
})

test('注册参数校验：用户名/昵称/密码/邀请码边界（真实 HTTP）', async () => {
  const registerRaw = (patch) => postJson(`${srv.base}/api/auth/register`, {
    username: makeUsername('reg'),
    displayName: '测试用户',
    password: 'R34-root-pass-12345',
    invitationCode: 'R34ROOT',
    ...patch
  })

  const badUsername = await registerRaw({ username: 'ab' })
  assert.equal(badUsername.status, 400)
  assert.match(badUsername.body.message, /用户名需为 4-20 位/)

  const emptyName = await registerRaw({ displayName: '' })
  assert.equal(emptyName.status, 400)
  const longName = await registerRaw({ displayName: '名'.repeat(21) })
  assert.equal(longName.status, 400)
  assert.match(longName.body.message, /昵称不能为空且不超过 20 个字/)

  for (const password of ['12345', 'x'.repeat(73)]) {
    const badPassword = await registerRaw({ password })
    assert.equal(badPassword.status, 400)
    assert.match(badPassword.body.message, /密码长度需为 6-72 位/)
  }

  const noInvite = await registerRaw({ invitationCode: '' })
  assert.equal(noInvite.status, 400)
  assert.equal(noInvite.body.message, '请填写邀请码')

  const wrongInvite = await registerRaw({ invitationCode: 'INVALIDX' })
  assert.equal(wrongInvite.status, 400)
  assert.match(wrongInvite.body.message, /邀请码无效或已失效|邀请码已过期|已用尽/)

  const username = makeUsername('validreg')
  const created = await registerRaw({ username })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.success, true)
  assert.ok(created.body.token)
  assert.equal(created.body.user.username, username)
  assert.ok(created.body.family?.id)

  const duplicate = await registerRaw({ username })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.body.message, '该用户名已被使用')
})

test('登录失败限流与统一失败文案（防账号枚举，真实 HTTP）', async () => {
  const user = await srv.register('limit')
  const unknown = makeUsername('ghost')

  // 不存在的账号与密码错误返回相同文案
  const ghost = await postJson(`${srv.base}/api/auth/login`, { username: unknown, password: 'whatever-12345' })
  assert.equal(ghost.status, 401)
  assert.equal(ghost.body.message, '用户名或密码错误')

  for (let i = 1; i <= 5; i += 1) {
    const failed = await srv.login(user.username, 'wrong-password-123')
    assert.equal(failed.status, 401, `第 ${i} 次错误密码应 401`)
    assert.equal(failed.body.success, false)
    assert.equal(failed.body.message, '用户名或密码错误')
  }
  // 达到阈值后，即使密码正确也必须 429（阻断暴力尝试）
  const blocked = await srv.login(user.username, user.password)
  assert.equal(blocked.status, 429)
  assert.equal(blocked.body.success, false)
  assert.match(blocked.body.message, /尝试次数过多/)

  const empty = await postJson(`${srv.base}/api/auth/login`, { username: '', password: '' })
  assert.equal(empty.status, 400)
  assert.equal(empty.body.message, '请填写用户名和密码')
})

test('家庭数据写入边界：键长/体积/版本冲突 409/家庭作用域（真实 HTTP）', async () => {
  const writer = await srv.register('data_a')
  const other = await srv.register('data_b')
  const familyId = writer.family.id
  const key = 'r34_note'

  const put = async (token, dataKey, body) => {
    const res = await fetch(`${srv.base}/api/data/${encodeURIComponent(dataKey)}`, {
      method: 'PUT',
      headers: srv.jsonHeaders(token),
      body: JSON.stringify(body)
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  const get = async (token, dataKey) => {
    const res = await fetch(`${srv.base}/api/data${dataKey ? `/${encodeURIComponent(dataKey)}` : ''}`, {
      headers: srv.jsonHeaders(token)
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  // 首次写入允许 baseVersion=null，但必须携带正确 expectedFamilyId
  const first = await put(writer.token, key, { value: { n: 1 }, baseVersion: null, expectedFamilyId: familyId })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const v1 = first.body.version
  assert.ok(v1)

  // 已存在记录缺失 baseVersion：409 拒绝覆盖
  const missingVersion = await put(writer.token, key, { value: { n: 2 }, expectedFamilyId: familyId })
  assert.equal(missingVersion.status, 409)
  assert.equal(missingVersion.body.conflict, true)
  assert.equal(missingVersion.body.reason, 'missing-base-version')
  assert.deepEqual(missingVersion.body.data, { n: 1 })
  assert.equal(missingVersion.body.version, v1)

  // 版本过期：409 并返回服务端值/版本供合并重试
  const stale = await put(writer.token, key, { value: { n: 3 }, baseVersion: 'stale-version', expectedFamilyId: familyId })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.conflict, true)
  assert.equal(stale.body.reason, 'version-mismatch')
  assert.deepEqual(stale.body.data, { n: 1 })
  assert.equal(stale.body.version, v1)
  assert.deepEqual((await get(writer.token, key)).body.data, { n: 1 }, '冲突写入不得覆盖数据')

  // 正确 baseVersion 才允许更新
  const updated = await put(writer.token, key, { value: { n: 2 }, baseVersion: v1, expectedFamilyId: familyId })
  assert.equal(updated.status, 200)
  assert.notEqual(updated.body.version, v1)
  assert.deepEqual((await get(writer.token, key)).body.data, { n: 2 })

  // 缺失 / 错误 expectedFamilyId：即使首次写入也 409（fail-closed）
  for (const [label, body] of [
    ['缺失 expectedFamilyId', { value: { x: 1 }, baseVersion: null }],
    ['错误 expectedFamilyId', { value: { x: 1 }, baseVersion: null, expectedFamilyId: other.family.id }]
  ]) {
    const res = await put(writer.token, `scope_${crypto.randomBytes(2).toString('hex')}`, body)
    assert.equal(res.status, 409, `${label} 必须 409`)
    assert.equal(res.body.conflict, true)
    assert.equal(res.body.reason, 'family-scope-mismatch')
  }
  const missingScopeKey = 'scope_missing_check'
  const noScope = await put(writer.token, missingScopeKey, { value: { x: 1 }, baseVersion: null })
  assert.equal(noScope.status, 409)
  assert.equal((await get(writer.token, missingScopeKey)).body.data, null, '被拒绝的写入不得落库')

  // 家庭隔离：other 读取不到 writer 的键，全量数据也不含该键
  const otherGet = await get(other.token, key)
  assert.equal(otherGet.status, 200)
  assert.equal(otherGet.body.data, null)
  const otherAll = await get(other.token)
  assert.equal(otherAll.body.familyId, other.family.id)
  assert.equal(Object.prototype.hasOwnProperty.call(otherAll.body.data || {}, key), false)

  // 键长超过 64 拒绝（400）；值超 2MiB（413 value-too-large）与请求体超 4MiB（413 payload-too-large）均不落库
  const longKey = await put(writer.token, 'k'.repeat(65), { value: 1, baseVersion: null, expectedFamilyId: familyId })
  assert.equal(longKey.status, 400)
  assert.equal(longKey.body.message, '数据键无效')

  const oversized = await put(writer.token, 'r34_oversize', {
    value: 'x'.repeat(2 * 1024 * 1024 + 1),
    baseVersion: null,
    expectedFamilyId: familyId
  })
  assert.equal(oversized.status, 413)
  assert.equal(oversized.body.reason, 'value-too-large')
  assert.equal((await get(writer.token, 'r34_oversize')).body.data, null)

  const hugeBody = await put(writer.token, 'r34_huge_body', {
    value: 'x'.repeat(4 * 1024 * 1024),
    baseVersion: null,
    expectedFamilyId: familyId
  })
  assert.equal(hugeBody.status, 413)
  assert.equal(hugeBody.body.reason, 'payload-too-large')
  assert.equal((await get(writer.token, 'r34_huge_body')).body.data, null)
})

test('家庭改名/重置邀请码仅创建者，家庭名长度校验（真实 HTTP）', async () => {
  const owner = await srv.register('owner')
  const member = await srv.register('member')

  const rename = (token, name) => fetch(`${srv.base}/api/family`, {
    method: 'PUT',
    headers: srv.jsonHeaders(token),
    body: JSON.stringify({ name })
  })

  const emptyName = await rename(owner.token, '   ')
  assert.equal(emptyName.status, 400)
  const longName = await rename(owner.token, '家'.repeat(31))
  assert.equal(longName.status, 400)
  assert.match((await longName.json()).message, /家庭名不能为空且不超过 30 个字/)

  const renamed = await rename(owner.token, '新的家庭名称')
  assert.equal(renamed.status, 200)
  assert.equal((await renamed.json()).data.name, '新的家庭名称')

  // member 用真实邀请码加入 owner 家庭：未确认先 409 confirmationRequired，确认后成为普通成员
  const inviteCode = owner.family.inviteCode
  const joinPrompt = await postJson(`${srv.base}/api/family/join`, { code: inviteCode }, member.token)
  assert.equal(joinPrompt.status, 409)
  assert.equal(joinPrompt.body.confirmationRequired, true)
  const joined = await postJson(`${srv.base}/api/family/join`, { code: inviteCode, confirmArchive: true }, member.token)
  assert.equal(joined.status, 200, JSON.stringify(joined.body))
  assert.equal(joined.body.role, 'member')
  assert.equal(joined.body.data.id, owner.family.id)

  // 普通成员不能改名/重置邀请码（403）
  const memberRename = await rename(member.token, '成员越权改名')
  assert.equal(memberRename.status, 403)
  assert.equal((await memberRename.json()).message, '只有家庭创建者可以改名')

  const memberRotate = await postJson(`${srv.base}/api/family/invite/rotate`, {}, member.token)
  assert.equal(memberRotate.status, 403)
  assert.equal(memberRotate.body.message, '只有家庭创建者可以重置邀请码')

  // 创建者可重置邀请码，返回新码且旧码不再可用
  const rotated = await postJson(`${srv.base}/api/family/invite/rotate`, {}, owner.token)
  assert.equal(rotated.status, 200)
  const newCode = rotated.body.data.inviteCode
  assert.ok(newCode)
  assert.notEqual(newCode, inviteCode)

  const outsider = await srv.register('outsider')
  const staleJoin = await postJson(`${srv.base}/api/family/join`, { code: inviteCode, confirmArchive: true }, outsider.token)
  assert.equal(staleJoin.status, 404, '旧邀请码重置后不得再用于加入家庭')
})

test('AI采访输入清洗与限流（截断/空内容/429，真实 HTTP）', async () => {
  const user = await srv.register('ai')
  const auth = srv.jsonHeaders(user.token)

  const statusRes = await fetch(`${srv.base}/api/interview/ai-status`, { headers: auth })
  assert.equal(statusRes.status, 200)
  const statusBody = await statusRes.json()
  assert.equal(statusBody.success, true)
  assert.equal(statusBody.data.mode, 'demo', '未配置 AI Key 时必须明确为演示模式')

  const emptyTurn = await postJson(`${srv.base}/api/interview/turn`, { userText: '   ' }, user.token)
  assert.equal(emptyTurn.status, 400)
  assert.equal(emptyTurn.body.message, '内容为空')

  // interviewee.name 截断到 20 字（通过演示模式实际输出观察，而非检查源码字符串）
  const opening = await postJson(`${srv.base}/api/interview/opening`, {
    interviewee: { name: '甲'.repeat(200), relationship: '妈妈' }
  }, user.token)
  assert.equal(opening.status, 200)
  assert.equal(opening.body.data.demo, true)
  assert.ok(opening.body.data.text.startsWith(`${'甲'.repeat(20)}，`), `称呼应截断为 20 字：${opening.body.data.text.slice(0, 30)}`)
  assert.equal(opening.body.data.text.includes('甲'.repeat(21)), false)

  // userText 截断到 2000 字：2001 个字符截断后长度 2000（mod 4 = 0 -> 第一句确认语）
  const longTurn = await postJson(`${srv.base}/api/interview/turn`, {
    userText: 'a'.repeat(2001)
  }, user.token)
  assert.equal(longTurn.status, 200)
  assert.ok(longTurn.body.data.text.startsWith('这个细节我记下了。'), 'userText 应先截断到 2000 字')

  // history 仅保留最近 40 条：45 条 ai 历史截断为 40，话题索引 41 % 20 = 1
  const history = Array.from({ length: 45 }, () => ({ role: 'ai', text: '往事' }))
  const historyTurn = await postJson(`${srv.base}/api/interview/turn`, {
    userText: '嗯',
    history
  }, user.token)
  assert.equal(historyTurn.status, 200)
  assert.ok(historyTurn.body.data.text.includes('小时候过年，家里一定会做哪道菜？是谁做的？'), 'history 应只保留最近 40 条')
  assert.equal(historyTurn.body.data.text.includes('您年轻时做什么工作？第一天上班是什么感觉？'), false)

  // 每用户 1 分钟 30 次限流（第 31 次 429）
  const rateUser = await srv.register('airate')
  for (let i = 0; i < 30; i += 1) {
    const res = await postJson(`${srv.base}/api/interview/opening`, { interviewee: {} }, rateUser.token)
    assert.equal(res.status, 200, `第 ${i + 1} 次应在限流阈值内`)
  }
  const limited = await postJson(`${srv.base}/api/interview/opening`, { interviewee: {} }, rateUser.token)
  assert.equal(limited.status, 429)
  assert.match(limited.body.message, /问得太快了/)
})

test('数据契约关键字段完整（实际建表 PRAGMA + docs/SCHEMA.md 双向核对）', async () => {
  const schemaDoc = (await import('node:fs')).readFileSync(path.join(rootDir, 'docs/SCHEMA.md'), 'utf8')
  const { createMemoryDatabase } = await import('../server/src/models/database.js')
  const db = await createMemoryDatabase()
  const columnsOf = (table) => {
    const result = db.exec(`PRAGMA table_info('${table}')`)
    if (!result.length) throw new Error(`表 ${table} 不存在`)
    const nameIndex = result[0].columns.indexOf('name')
    return result[0].values.map((row) => row[nameIndex])
  }
  try {
    for (const [table, required] of [
      ['family_data', ['family_id', 'data_key', 'value', 'version', 'updated_by']],
      ['families', ['name', 'invite_code', 'created_by']],
      ['users', ['username', 'password_hash', 'role']],
      ['time_capsules', ['unlock_date', 'is_unlocked', 'content']],
      ['media_files', ['filename', 'family_id', 'sha256']],
      ['auth_sessions', ['id', 'user_id', 'expires_at', 'revoked_at', 'revoke_reason']],
      ['family_join_archives', ['user_id', 'from_family_id', 'to_family_id', 'snapshot']],
      ['schema_migrations', ['version', 'description', 'applied_at']]
    ]) {
      const columns = columnsOf(table)
      for (const field of required) {
        assert.ok(columns.includes(field), `实际建表 ${table} 缺少字段 ${field}`)
        assert.ok(schemaDoc.includes(field), `docs/SCHEMA.md 未记录关键字段 ${field}`)
      }
    }
  } finally {
    db.close()
  }
  assert.match(schemaDoc, /family_data\.version.*冲突检测/)
})

test('旧 /api/capsule 接口已下线：统一 410 且不暴露未解锁数据（真实 HTTP）', async () => {
  for (const [method, url, token] of [
    ['GET', '/api/capsule/list', null],
    ['GET', '/api/capsule/list', 'invalid-token'],
    ['POST', '/api/capsule/1/unlock', null],
    ['POST', '/api/capsule', null],
    ['GET', '/api/capsule/999', null]
  ]) {
    const res = await fetch(`${srv.base}${url}`, {
      method,
      headers: token
        ? { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
        : { 'Content-Type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined
    })
    assert.equal(res.status, 410, `${method} ${url} 必须 410`)
    const body = await res.json()
    assert.equal(body.success, false)
    assert.equal(body.reason, 'legacy-endpoint-disabled')
    assert.match(body.message, /旧 \/api\/capsule 接口已下线/)
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'data'), false, '不得返回胶囊内容/解锁信息')
  }
  // 旧接口不读写数据库：未登录访问 /api/data/time_capsules 仍为 401
  const dataRes = await fetch(`${srv.base}/api/data/time_capsules`)
  assert.equal(dataRes.status, 401)
})

test('JWT 算法与声明约束：伪造/错误签名/过期/HS384/HS512/alg:none/缺 sid 全部 401（真实 HTTP）', async () => {
  const user = await srv.register('jwtguard')
  const good = user.token
  const payload = decodePayload(good)
  const now = Math.floor(Date.now() / 1000)
  const hs256Header = { alg: 'HS256', typ: 'JWT' }

  const cases = [
    ['错误签名', `${good.split('.')[0]}.${good.split('.')[1]}.${good.split('.')[2].slice(0, -2)}xx`],
    ['错误密钥 HS256', signToken(hs256Header, payload, 'wrong-secret-0123456789abcdef-0123456789abcdef')],
    ['HS384', signToken({ alg: 'HS384', typ: 'JWT' }, payload)],
    ['HS512', signToken({ alg: 'HS512', typ: 'JWT' }, payload)],
    ['alg:none 无签名', `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson(payload)}.`],
    ['alg:none 伪造签名', `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson(payload)}.AAAA`],
    ['已过期', signToken(hs256Header, { ...payload, iat: now - 7200, exp: now - 3600 })],
    ['缺失 sid', signToken(hs256Header, (() => { const p = { ...payload }; delete p.sid; return p })())],
    ['错误 issuer', signToken(hs256Header, { ...payload, iss: 'evil-issuer' })],
    ['错误 audience', signToken(hs256Header, { ...payload, aud: 'other-audience' })]
  ]

  for (const [label, token] of cases) {
    const res = await fetch(`${srv.base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Auth-Token': token }
    })
    assert.equal(res.status, 401, `${label} 必须 401`)
    const body = await res.json()
    assert.equal(body.success, false)
  }
  const expiredRes = await fetch(`${srv.base}/api/auth/me`, {
    headers: { Authorization: `Bearer ${cases[6][1]}` }
  })
  assert.equal((await expiredRes.json()).message, '登录已过期，请重新登录')

  // 有效令牌仍可正常访问（确认不是中间件整体拒绝）
  const ok = await fetch(`${srv.base}/api/auth/me`, { headers: srv.jsonHeaders(good) })
  assert.equal(ok.status, 200)
})

test('退出登录后旧 Token 与旧媒体链接立即失效，新会话可用（真实 HTTP）', async () => {
  const user = await srv.register('logout')
  const photo = await srv.uploadPng(user.token, 'logout.png')
  assert.equal((await fetch(`${srv.base}${photo.url}`)).status, 200)

  const out = await postJson(`${srv.base}/api/auth/logout`, {}, user.token)
  assert.equal(out.status, 200)
  assert.equal(out.body.success, true)
  assert.equal(out.body.revoked, true)

  // 旧 JWT（同一已撤销 sid）不能再访问任何受保护接口
  const oldMe = await fetch(`${srv.base}/api/auth/me`, { headers: srv.jsonHeaders(user.token) })
  assert.equal(oldMe.status, 401)
  const oldData = await fetch(`${srv.base}/api/data`, { headers: srv.jsonHeaders(user.token) })
  assert.equal(oldData.status, 401)

  // 旧媒体签名链接失效（401 media-session-revoked，且不可缓存）
  const oldMedia = await fetch(`${srv.base}${photo.url}`)
  assert.equal(oldMedia.status, 401)
  assert.equal(oldMedia.headers.get('cache-control'), 'private, no-store')
  assert.equal((await oldMedia.json()).reason, 'media-session-revoked')

  // 重新登录创建新会话：旧链接仍失效，新签名链接可用
  const relogin = await srv.login(user.username, user.password)
  assert.equal(relogin.status, 200)
  const newToken = relogin.body.token
  assert.notEqual(decodePayload(newToken).sid, decodePayload(user.token).sid)
  assert.equal((await fetch(`${srv.base}/api/auth/me`, { headers: srv.jsonHeaders(newToken) })).status, 200)
  assert.equal((await fetch(`${srv.base}${photo.url}`)).status, 401)

  const signRes = await fetch(`${srv.base}/api/upload/sign?names=${encodeURIComponent(photo.filename)}`, {
    headers: srv.jsonHeaders(newToken)
  })
  assert.equal(signRes.status, 200)
  const newUrl = (await signRes.json()).urls[photo.filename]
  assert.ok(newUrl)
  assert.equal((await fetch(`${srv.base}${newUrl}`)).status, 200)
})
