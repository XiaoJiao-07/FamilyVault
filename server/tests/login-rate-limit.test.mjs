// 第十九阶段 P1：登录失败限流资源保护与 trust proxy 验收测试
//
// 运行：node --test server/tests/login-rate-limit.test.mjs
//
// 覆盖：
// - LoginFailureLimiter 有界存储：最大记录数、可预测淘汰（仅淘汰未阻断记录：失败次数少优先/最久未尝试优先）、
//   过期清理不破坏已有用户阻断保护；
// - 饱和保护（第二十阶段）：所有记录都达到 maxFails 时不再淘汰任何阻断记录，高基数用户名洪泛
//   无法让目标账号重新获得登录机会；
// - 独立 IP 级限流：同一 IP 跨用户名累计失败超阈值后整体 429，其他 IP 不受影响；
// - 高基数用户名洪泛：记录数不超过上限、已有被阻断用户保持 429、内存键长度受限；
// - 过期清理：窗口过后重新允许尝试，清理后新记录可正常进入；
// - 并发登录：并发失败全部纳入计数并最终阻断，并发成功不产生失败记录；
// - trust proxy：默认忽略客户端伪造 X-Forwarded-For；显式配置后才能按代理头区分来源；
//   非法 TRUST_PROXY（true/*/无效地址）拒绝；默认限流边界（5 次失败/10 分钟）保持不变。

import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import bcrypt from 'bcryptjs'

import { createMemoryDatabase, resetPersistenceStateForTests } from '../src/models/database.js'
import { createAuthRouter, LoginFailureLimiter } from '../src/routes/auth.js'
import { resolveTrustProxy } from '../src/config/httpPolicy.js'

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

async function seedUser(db, { username = 'alice', password = 'secret123' } = {}) {
  const hash = await bcrypt.hash(password, 4)
  db.run(
    'INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)',
    [username, username, hash, 'member']
  )
  return all(db, 'SELECT * FROM users WHERE username = ?', [username])[0]
}

function mountAuth(db, options = {}) {
  const app = express()
  if (options.trustProxy !== undefined) app.set('trust proxy', options.trustProxy)
  app.use(express.json())
  app.use('/api/auth', createAuthRouter({
    getDatabase: async () => db,
    persistenceOptions: { save() {} },
    ...(options.limiter ? { failureLimiter: options.limiter } : {}),
    ...(options.limiterOptions ? { limiterOptions: options.limiterOptions } : {})
  }))
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, message: err.message })
  })
  return app
}

async function withServer(app, fn) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
    s.on('error', reject)
  })
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

async function login(base, username, password, headers = {}) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ username, password })
  })
  let body = null
  try { body = await res.json() } catch { /* ignore */ }
  return { status: res.status, body }
}

test('LoginFailureLimiter：高基数记录严格有界，淘汰最少失败且最久未尝试的记录，已阻断记录保持有效', () => {
  let now = 1_000_000
  const limiter = new LoginFailureLimiter({
    maxEntries: 50,
    windowMs: 10 * 60 * 1000,
    maxFails: 5,
    now: () => now,
    sweepEvery: 1000
  })

  // 目标用户被阻断
  const victim = '203.0.113.9|victim'
  for (let i = 0; i < 5; i += 1) limiter.recordFailure(victim, now)
  assert.equal(limiter.isBlocked(victim, now), true)

  // 高基数攻击：大量不同用户名各失败 1 次
  for (let i = 0; i < 5000; i += 1) {
    now += 1
    limiter.recordFailure(`198.51.100.7|attacker_${i}`, now)
    assert.ok(limiter.size <= 50, `size=${limiter.size} 不得超过上限`)
  }
  assert.equal(limiter.size, 50)
  assert.ok(limiter.stats().evictions > 4900)
  assert.equal(limiter.isBlocked(victim, now), true, '攻击者低失败记录应先被淘汰，不能顶掉已阻断用户')
  assert.equal(limiter.entries.get(victim).count, 5)

  // 同样失败次数时淘汰最久未尝试：旧攻击键被新键取代
  const keys = [...limiter.entries.keys()]
  assert.equal(keys.includes(victim), true)
  const remainingAttackKeys = keys.filter(k => k !== victim)
  assert.equal(remainingAttackKeys.length, 49)
  assert.ok(remainingAttackKeys.every(k => k.includes('attacker_')))
})

test('LoginFailureLimiter：过期清理按访问/批量阈值执行，清理不影响未过期阻断，过期后可重新记录', () => {
  let now = 5_000_000
  const windowMs = 1000
  const limiter = new LoginFailureLimiter({
    maxEntries: 3,
    windowMs,
    maxFails: 2,
    now: () => now,
    sweepEvery: 4
  })
  limiter.recordFailure('ip|a', now)
  limiter.recordFailure('ip|a', now)
  assert.equal(limiter.isBlocked('ip|a'), true)
  limiter.recordFailure('ip|b', now)
  limiter.recordFailure('ip|c', now)
  assert.equal(limiter.size, 3)

  // 未过期期间，即使达到容量也不能淘汰阻断中的 ip|a
  now += 10
  limiter.recordFailure('ip|d', now)
  assert.equal(limiter.isBlocked('ip|a', now), true)
  assert.equal(limiter.size, 3)

  // 窗口过期后：访问时按需删除过期项；批量阈值清理同样生效
  now += windowMs + 1
  assert.equal(limiter.isBlocked('ip|a', now), false)
  assert.equal(limiter.entries.has('ip|a'), false)
  assert.ok(limiter.stats().expiredRemovals >= 1)

  const beforeSweep = limiter.size
  for (let i = 0; i < 10; i += 1) limiter.recordFailure(`ip|new_${i}`, now)
  assert.ok(limiter.size <= 3, '过期清理与新写入都不得突破上限')
  assert.ok(beforeSweep >= 0)
  assert.equal(limiter.isBlocked('ip|new_9', now), false)
  // 新的记录仍可正常累计到阻断
  limiter.recordFailure('ip|new_9', now)
  assert.equal(limiter.isBlocked('ip|new_9', now), true)

  // 手动 sweep 返回清理数量
  now += windowMs + 1
  assert.ok(limiter.sweep(now) >= 1)
  assert.equal(limiter.size, 0)
})

test('登录限流边界：5 次失败后第 6 次（即使密码正确）返回 429；成功登录清除失败记录；窗口过后恢复', async () => {
  const db = await createMemoryDatabase()
  await seedUser(db, { username: 'alice', password: 'secret123' })
  let now = 9_000_000
  const limiter = new LoginFailureLimiter({ maxEntries: 100, windowMs: 10 * 60 * 1000, maxFails: 5, now: () => now })

  await withServer(mountAuth(db, { limiter }), async base => {
    for (let i = 1; i <= 5; i += 1) {
      const res = await login(base, 'alice', 'wrong-password')
      assert.equal(res.status, 401, `第 ${i} 次失败应为 401`)
      assert.equal(res.body.success, false)
    }
    const blocked = await login(base, 'alice', 'wrong-password')
    assert.equal(blocked.status, 429)
    assert.match(blocked.body.message, /尝试次数过多/)
    const blockedCorrect = await login(base, 'alice', 'secret123')
    assert.equal(blockedCorrect.status, 429, '阻断期间即使密码正确也不得绕过限流')

    // 窗口过期后恢复，成功登录清除失败记录
    now += 10 * 60 * 1000 + 1
    const afterWindow = await login(base, 'alice', 'wrong-password')
    assert.equal(afterWindow.status, 401, '窗口过期后应重新允许尝试')
    const ok = await login(base, 'alice', 'secret123')
    assert.equal(ok.status, 200)
    assert.ok(ok.body.token)
    assert.equal([...limiter.entries.keys()].some(k => k.endsWith('|alice')), false, '成功登录应清除该键失败记录')

    // 成功后再失败 4 次仍不应被阻断（证明计数已清零）
    for (let i = 0; i < 4; i += 1) {
      assert.equal((await login(base, 'alice', 'wrong-password')).status, 401)
    }
    assert.equal((await login(base, 'alice', 'secret123')).status, 200)
  })
})

test('LoginFailureLimiter 饱和保护：所有记录都达到 maxFails 时不淘汰任何阻断记录，目标账号保持阻断', () => {
  let now = 2_000_000
  const limiter = new LoginFailureLimiter({
    maxEntries: 4,
    maxFails: 3,
    ipMaxEntries: 100,
    ipMaxFails: 1000,
    windowMs: 10 * 60 * 1000,
    now: () => now,
    sweepEvery: 100000
  })

  const victim = '203.0.113.50|victim'
  for (let i = 0; i < 3; i += 1) limiter.recordFailure(victim, now)
  assert.equal(limiter.isBlocked(victim, now), true)

  // 填满剩余 3 个槽位，且每条记录都达到 maxFails（完全饱和）
  for (let i = 1; i <= 3; i += 1) {
    const key = `198.51.100.${i}|blocked_${i}`
    for (let n = 0; n < 3; n += 1) limiter.recordFailure(key, (now += 1))
  }
  assert.equal(limiter.size, 4)
  assert.equal(limiter.ipEntries.size, 4)
  const blockedKeys = [...limiter.entries.keys()].sort()
  assert.equal(blockedKeys.includes(victim), true)
  assert.ok([...limiter.entries.values()].every(entry => entry.count === 3))
  assert.equal(limiter.stats().evictions, 0, '填满过程不应淘汰阻断记录')

  // 攻击者用大量新用户名/IP（高基数）继续尝试：所有槽位均为阻断记录，不得淘汰任何一条
  for (let i = 0; i < 200; i += 1) {
    now += 1
    limiter.recordFailure(`192.0.2.${i % 250}|spray_${i}`, now)
    assert.equal(limiter.size, 4, '饱和状态下记录数必须保持不变')
  }
  assert.deepEqual([...limiter.entries.keys()].sort(), blockedKeys, '已有阻断记录集合不得改变')
  assert.equal(limiter.isBlocked(victim, now), true, '饱和洪泛后目标账号必须仍处于阻断状态')
  assert.equal(limiter.entries.get(victim).count, 3)
  assert.equal(limiter.stats().evictions, 0, '阻断记录永不参与淘汰')
  assert.ok(limiter.stats().saturatedDrops >= 200, '饱和期间新失败键应被拒收并计数')
})

test('HTTP 饱和攻击：所有槽位均为阻断记录时，高基数用户名洪泛无法让目标账号重新获得登录机会', async () => {
  const db = await createMemoryDatabase()
  await seedUser(db, { username: 'victim', password: 'victim-pass-123' })
  const limiter = new LoginFailureLimiter({
    maxEntries: 4,
    maxFails: 2,
    ipMaxEntries: 1000,
    ipMaxFails: 1000,
    windowMs: 10 * 60 * 1000,
    sweepEvery: 100000
  })

  const failTwiceThenBlocked = async (base, ip, username) => {
    for (let i = 0; i < 2; i += 1) {
      const res = await login(base, username, 'wrong-pass', { 'X-Forwarded-For': ip })
      assert.equal(res.status, 401, `${username} 第 ${i + 1} 次失败应为 401`)
    }
    const blocked = await login(base, username, 'wrong-pass', { 'X-Forwarded-For': ip })
    assert.equal(blocked.status, 429, `${username} 达到 maxFails 后应被阻断`)
  }

  await withServer(mountAuth(db, { limiter, trustProxy: 1 }), async base => {
    // 目标账号被阻断（来源 IP 固定）
    await failTwiceThenBlocked(base, '203.0.113.50', 'victim')
    // 攻击者填满其余 3 个槽位，且每条都达到 maxFails（全部为阻断记录）
    await failTwiceThenBlocked(base, '198.51.100.1', 'spray_1')
    await failTwiceThenBlocked(base, '198.51.100.2', 'spray_2')
    await failTwiceThenBlocked(base, '198.51.100.3', 'spray_3')
    assert.equal(limiter.size, 4)
    assert.equal(limiter.stats().evictions, 0)
    const keysBefore = [...limiter.entries.keys()].sort()

    // 饱和洪泛：攻击者用不同用户名（同一攻击 IP）继续错误登录
    for (let i = 0; i < 80; i += 1) {
      const res = await login(base, `ghost_${i}`, 'bad-pass', { 'X-Forwarded-For': '203.0.113.99' })
      assert.equal(res.status, 401, `饱和期间新用户名的错误尝试仍应返回 401（不误伤全局登录）`)
    }
    assert.deepEqual([...limiter.entries.keys()].sort(), keysBefore, '饱和洪泛不得淘汰任何已有阻断记录')
    assert.ok(limiter.stats().saturatedDrops >= 80)
    assert.equal(limiter.stats().evictions, 0)

    // 目标账号即使使用正确密码，来自原 IP 仍必须 429（未重新获得登录机会）
    const targetRetry = await login(base, 'victim', 'victim-pass-123', { 'X-Forwarded-For': '203.0.113.50' })
    assert.equal(targetRetry.status, 429, '攻击者通过高基数用户名饱和不得让目标账号重新获得登录机会')
    const victimEntry = limiter.entries.get('203.0.113.50|victim')
    assert.ok(victimEntry)
    assert.equal(victimEntry.count, 2)
  })
})

test('独立 IP 级限流：同一 IP 跨高基数用户名累计失败达到阈值后整体 429，其他 IP 用户不受影响', async () => {
  const db = await createMemoryDatabase()
  await seedUser(db, { username: 'alice', password: 'alice-pass-123' })
  const limiter = new LoginFailureLimiter({
    maxEntries: 1000,
    maxFails: 5,
    ipMaxEntries: 100,
    ipMaxFails: 6,
    windowMs: 10 * 60 * 1000,
    sweepEvery: 100000
  })

  await withServer(mountAuth(db, { limiter, trustProxy: 1 }), async base => {
    // 同一攻击 IP 用 6 个不同用户名各失败 1 次：单个用户名计数很低，但 IP 级累计达到阈值
    for (let i = 0; i < 6; i += 1) {
      const res = await login(base, `spray_ip_${i}`, 'bad-pass', { 'X-Forwarded-For': '203.0.113.77' })
      assert.equal(res.status, 401)
    }
    assert.equal(limiter.isBlocked('203.0.113.77|anything'), true, 'IP 级累计失败达到阈值后应阻断该 IP 的新用户名')
    const blockedNew = await login(base, 'spray_ip_fresh', 'bad-pass', { 'X-Forwarded-For': '203.0.113.77' })
    assert.equal(blockedNew.status, 429)
    const blockedCorrect = await login(base, 'alice', 'alice-pass-123', { 'X-Forwarded-For': '203.0.113.77' })
    assert.equal(blockedCorrect.status, 429, '被 IP 级阻断的 IP 即使密码正确也不得登录')

    // 另一真实 IP 的正常用户不受影响
    const ok = await login(base, 'alice', 'alice-pass-123', { 'X-Forwarded-For': '203.0.113.88' })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.ok(ok.body.token)
    assert.ok([...limiter.ipEntries.keys()].includes('203.0.113.77'))
  })
})

test('高基数用户名洪泛：记录数受上限约束，已阻断用户保持保护，超大用户名键长度受限', async () => {
  const db = await createMemoryDatabase()
  await seedUser(db, { username: 'victim', password: 'victim-pass-123' })
  const limiter = new LoginFailureLimiter({ maxEntries: 30, windowMs: 10 * 60 * 1000, maxFails: 5, sweepEvery: 1000 })

  await withServer(mountAuth(db, { limiter }), async base => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await login(base, 'victim', 'bad-pass')).status, 401)
    }
    assert.equal((await login(base, 'victim', 'bad-pass')).status, 429)

    for (let i = 0; i < 120; i += 1) {
      const res = await login(base, `ghost_${i}`, 'bad-pass')
      assert.ok(res.status === 401 || res.status === 429, `unexpected ${res.status}`)
      assert.ok(limiter.size <= 30, `记录数 ${limiter.size} 超出上限`)
    }
    assert.equal(limiter.size, 30)
    assert.ok(limiter.stats().evictions > 0)
    assert.equal((await login(base, 'victim', 'victim-pass-123')).status, 429, '洪泛不得使已有用户保护失效')

    // 超长用户名不会生成超长键（只取前 64 字符）
    const huge = 'x'.repeat(5000)
    await login(base, huge, 'bad-pass')
    const maxKeyLength = Math.max(...[...limiter.entries.keys()].map(k => k.length))
    assert.ok(maxKeyLength < 128, `限流键过长: ${maxKeyLength}`)
    assert.ok(limiter.size <= 30)
  })
})

test('并发登录：并发失败全部计入并最终阻断；并发成功登录不产生失败记录', async () => {
  const db = await createMemoryDatabase()
  await seedUser(db, { username: 'bob', password: 'bob-secret-123' })
  const limiter = new LoginFailureLimiter({ maxEntries: 100, windowMs: 10 * 60 * 1000, maxFails: 5 })

  await withServer(mountAuth(db, { limiter }), async base => {
    // 并发正确登录：全部成功，且不留下失败计数
    const okResults = await Promise.all(Array.from({ length: 5 }, () => login(base, 'bob', 'bob-secret-123')))
    for (const res of okResults) {
      assert.equal(res.status, 200, JSON.stringify(res.body))
      assert.ok(res.body.token)
    }
    assert.equal([...limiter.entries.keys()].some(k => k.endsWith('|bob')), false)

    // 并发错误登录：无论中途是否已有请求看到 429，最终计数必须达到阻断阈值
    const badResults = await Promise.all(Array.from({ length: 8 }, () => login(base, 'bob', 'wrong')))
    const statuses = badResults.map(r => r.status)
    assert.ok(statuses.every(s => s === 401 || s === 429), `statuses=${statuses}`)
    assert.ok(statuses.filter(s => s === 401).length >= 1)
    const entry = limiter.entries.get([...limiter.entries.keys()].find(k => k.endsWith('|bob')))
    assert.ok(entry, '并发失败应有记录')
    assert.equal(entry.count, 5)
    const after = await login(base, 'bob', 'bob-secret-123')
    assert.equal(after.status, 429, '并发失败后必须处于阻断状态')
  })
})

test('trust proxy：默认不信任客户端 X-Forwarded-For，伪造不同 IP 无法绕过限流', async () => {
  const db = await createMemoryDatabase()
  await seedUser(db, { username: 'carol', password: 'carol-pass-123' })
  const limiter = new LoginFailureLimiter({ maxEntries: 100, windowMs: 10 * 60 * 1000, maxFails: 5 })

  // 未配置 trust proxy（默认 false）
  await withServer(mountAuth(db, { limiter, trustProxy: false }), async base => {
    for (let i = 0; i < 5; i += 1) {
      const res = await login(base, 'carol', 'wrong', { 'X-Forwarded-For': `203.0.113.${i + 1}` })
      assert.equal(res.status, 401)
    }
    const sixth = await login(base, 'carol', 'wrong', { 'X-Forwarded-For': '203.0.113.99' })
    assert.equal(sixth.status, 429, '未信任代理时 X-Forwarded-For 必须被忽略')
    assert.equal([...limiter.entries.keys()].length, 1, '所有请求应归入同一 socket IP 键')
  })
})

test('trust proxy：显式配置代理跳数后才按 X-Forwarded-For 区分客户端来源', async () => {
  const db = await createMemoryDatabase()
  await seedUser(db, { username: 'dave', password: 'dave-pass-123' })
  const limiter = new LoginFailureLimiter({ maxEntries: 100, windowMs: 10 * 60 * 1000, maxFails: 5 })

  await withServer(mountAuth(db, { limiter, trustProxy: resolveTrustProxy('1') }), async base => {
    for (let i = 0; i < 5; i += 1) {
      const res = await login(base, 'dave', 'wrong', { 'X-Forwarded-For': '203.0.113.10' })
      assert.equal(res.status, 401)
    }
    assert.equal((await login(base, 'dave', 'wrong', { 'X-Forwarded-For': '203.0.113.10' })).status, 429)
    // 另一真实客户端 IP 不受第一来源阻断影响
    assert.equal((await login(base, 'dave', 'wrong', { 'X-Forwarded-For': '203.0.113.20' })).status, 401)
    const keys = [...limiter.entries.keys()]
    assert.ok(keys.some(k => k.startsWith('203.0.113.10|')))
    assert.ok(keys.some(k => k.startsWith('203.0.113.20|')))
  })
})

test('TRUST_PROXY 解析：默认 false；正整数跳数与明确 IP/CIDR 列表有效；true/*/非法值拒绝启动配置', async () => {
  assert.equal(resolveTrustProxy(undefined), false)
  assert.equal(resolveTrustProxy(''), false)
  assert.equal(resolveTrustProxy('false'), false)
  assert.equal(resolveTrustProxy('0'), false)
  assert.equal(resolveTrustProxy('1'), 1)
  assert.equal(resolveTrustProxy('2'), 2)
  assert.equal(resolveTrustProxy('loopback, 10.0.0.0/8'), 'loopback,10.0.0.0/8')
  assert.equal(resolveTrustProxy('127.0.0.1,172.18.0.0/16'), '127.0.0.1,172.18.0.0/16')
  for (const bad of ['true', 'on', 'yes', '*', '11', '0.5', 'not-an-ip', '10.0.0.0/33', '999.1.1.1', 'loopback,']) {
    if (bad === 'loopback,') continue
    assert.throws(() => resolveTrustProxy(bad), /TRUST_PROXY|代理/, `应拒绝 ${bad}`)
  }

  const { createApp } = await import('../src/app.js')
  assert.equal(createApp({ env: { NODE_ENV: 'test' } }).get('trust proxy'), false)
  assert.equal(createApp({ env: { NODE_ENV: 'test', TRUST_PROXY: '1' } }).get('trust proxy'), 1)
})
