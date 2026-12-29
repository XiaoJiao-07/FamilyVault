// 第4周双分支方案对比（A3证据）：家庭数据并发写入冲突处理
// 第三十四阶段：方案A不再用与生产脱节的模拟实现，而是直接调用真实生产写入服务
// `writeFamilyData` + 真实 sql.js 内存 SQLite（含外键约束）；方案B仍为备选的
// 最后写入胜出（Last-Write-Wins）对照模型，仅用于说明冲突可感知性差异。
// 重点修复：旧测试把「缺少 baseVersion 时放行覆盖」记为已知弱点并断言成功；
// 现行生产实现已拒绝覆盖（409 missing-base-version），测试必须对应当前真实行为。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryDatabase } from '../server/src/models/database.js'
import { writeFamilyData } from '../server/src/services/familyData.js'

const KEY = 'plan_note'

// 方案A：现行生产实现（真实 SQLite + 真实校验/冲突语义）
async function makePlanA() {
  const db = await createMemoryDatabase()
  db.run(
    'INSERT INTO families (id, name, invite_code, created_by) VALUES (1, ?, ?, 1)',
    ['测试家庭A', 'R34PLAN1']
  )
  db.run(
    'INSERT INTO families (id, name, invite_code, created_by) VALUES (2, ?, ?, 1)',
    ['测试家庭B', 'R34PLAN2']
  )
  function readRow() {
    const stmt = db.prepare('SELECT value, version FROM family_data WHERE family_id = ? AND data_key = ?')
    try {
      stmt.bind([1, KEY])
      if (!stmt.step()) return null
      const row = stmt.getAsObject()
      return { value: row.value === null ? null : JSON.parse(row.value), version: row.version }
    } finally {
      stmt.free()
    }
  }
  return {
    read: () => readRow() || { value: null, version: null },
    write(value, baseVersion, expectedFamilyId) {
      const result = writeFamilyData(db, {
        familyId: 1,
        userId: 1,
        key: KEY,
        body: { value, baseVersion, expectedFamilyId }
      })
      return { ...result.body, ok: result.status === 200, status: result.status }
    },
    close: () => db.close()
  }
}

// 方案B：最后写入胜出（按客户端时间戳）——仅作对照模型，不是生产实现
function makePlanB() {
  let row = { value: '初始', ts: 100 }
  return {
    read: () => ({ ...row }),
    write(value, clientTs) {
      if (clientTs < row.ts) return { ok: false, status: 409, serverValue: row.value }
      row = { value, ts: clientTs }
      return { ok: true }
    }
  }
}

test('共同基线：顺序编辑两方案都成功', async () => {
  const a = await makePlanA()
  try {
    const first = a.write('妈妈改的', null, 1)
    assert.equal(first.status, 200, JSON.stringify(first))
    const second = a.write('爸爸接着改', first.version, 1)
    assert.equal(second.status, 200, JSON.stringify(second))
    assert.equal(a.read().value, '爸爸接着改')
  } finally {
    a.close()
  }

  const b = makePlanB()
  assert.equal(b.write('妈妈改的', 200).ok, true)
  assert.equal(b.write('爸爸接着改', 300).ok, true)
  assert.equal(b.read().value, '爸爸接着改')
})

test('并发编辑：A检出冲突返回 409 且不丢数据，B静默覆盖丢一份', async () => {
  const a = await makePlanA()
  try {
    const initial = a.write('初始', null, 1)
    assert.equal(initial.status, 200)
    const baseVersion = initial.version
    const base = a.write('妈妈的版本', baseVersion, 1)
    assert.equal(base.status, 200)

    const conflict = a.write('爸爸的版本', baseVersion, 1)
    assert.equal(conflict.ok, false)
    assert.equal(conflict.status, 409)
    assert.equal(conflict.conflict, true)
    assert.equal(conflict.reason, 'version-mismatch')
    assert.equal(conflict.data, '妈妈的版本') // 客户端拿到服务端值可合并重试
    assert.equal(a.read().value, '妈妈的版本') // 未被静默覆盖
  } finally {
    a.close()
  }

  const b = makePlanB()
  assert.equal(b.write('妈妈的版本', 200).ok, true)
  assert.equal(b.write('爸爸的版本', 201).ok, true) // 无冲突信号
  assert.equal(b.read().value, '爸爸的版本') // 妈妈的修改被静默丢弃
})

test('时钟偏差：B会误拒或误收，A按服务端版本判定不受时钟影响', async () => {
  const b = makePlanB()
  b.write('正常写入', 500)
  // 手机时钟慢的家人后写却被拒
  assert.equal(b.write('时钟慢的后写', 400).ok, false)
  // 手机时钟快的家人先写，后来者的正常写入被挡
  const b2 = makePlanB()
  b2.write('时钟快的先写', 999999)
  assert.equal(b2.write('正常后写', 600).ok, false)

  const a = await makePlanA()
  try {
    const first = a.write('与时钟无关', null, 1)
    assert.equal(first.status, 200)
    const second = a.write('时钟慢的家人后写', first.version, 1)
    assert.equal(second.status, 200)
    assert.equal(a.read().value, '时钟慢的家人后写')
  } finally {
    a.close()
  }
})

test('缺失 baseVersion 时必须拒绝覆盖已有记录（409 missing-base-version），旧“放行覆盖”断言已修正', async () => {
  const a = await makePlanA()
  try {
    const created = a.write('妈妈的版本', null, 1)
    assert.equal(created.status, 200)

    for (const missing of [null, undefined, '']) {
      const r = a.write('没带版本的覆盖', missing, 1)
      assert.equal(r.ok, false, `baseVersion=${String(missing)} 不应放行覆盖`)
      assert.equal(r.status, 409)
      assert.equal(r.conflict, true)
      assert.equal(r.reason, 'missing-base-version')
      assert.equal(r.data, '妈妈的版本')
      assert.equal(r.version, created.version)
    }
    // 多次拒绝后服务端数据与版本均未被修改
    assert.deepEqual(a.read(), { value: '妈妈的版本', version: created.version })

    // 首次写入（记录不存在）不要求 baseVersion；已存在记录必须携带正确版本
    const next = a.write('携带正确版本', created.version, 1)
    assert.equal(next.status, 200, JSON.stringify(next))
    assert.equal(a.read().value, '携带正确版本')
  } finally {
    a.close()
  }
})

test('缺少或错误的 expectedFamilyId 一律 409 拒绝，不作为授权依据', async () => {
  const a = await makePlanA()
  try {
    for (const bad of [null, undefined, 2]) {
      const r = a.write('跨家庭写入', null, bad)
      assert.equal(r.status, 409)
      assert.equal(r.conflict, true)
      assert.equal(r.reason, 'family-scope-mismatch')
    }
    assert.equal(a.read().value, null, '被拒绝的写入不得落库')

    const ok = a.write('正确家庭声明', null, 1)
    assert.equal(ok.status, 200)
    assert.equal(a.read().value, '正确家庭声明')
  } finally {
    a.close()
  }
})
