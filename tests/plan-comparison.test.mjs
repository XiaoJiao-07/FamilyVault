// 第4周双分支方案对比（A3证据）：家庭数据并发写入冲突处理
// 隔离模拟，不改业务代码。方案A复刻 server/src/routes/data.js 现行逻辑：
//   客户端带 baseVersion，与服务端 version 不一致返回 409 冲突，由客户端合并重试。
// 方案B为备选：最后写入胜出（Last-Write-Wins），按客户端时间戳决定覆盖。
// 对比指标：并发编辑是否丢数据、冲突是否可感知、顺序编辑是否顺畅、时钟偏差影响。
import { test } from 'node:test'
import assert from 'node:assert/strict'

// 方案A：乐观锁（现行实现语义；注意 baseVersion 为空时现行代码放行，见下方用例）
function makePlanA() {
  let row = { value: '初始', version: 'v1' }
  let seq = 1
  return {
    read: () => ({ ...row }),
    write(value, baseVersion) {
      if (row && baseVersion && baseVersion !== row.version) {
        return { ok: false, status: 409, serverValue: row.value, version: row.version }
      }
      seq += 1
      row = { value, version: `v${seq}` }
      return { ok: true, version: row.version }
    }
  }
}

// 方案B：最后写入胜出（按客户端时间戳）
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

test('共同基线：顺序编辑两方案都成功', () => {
  const a = makePlanA()
  assert.equal(a.write('妈妈改的', a.read().version).ok, true)
  assert.equal(a.write('爸爸接着改', a.read().version).ok, true)
  assert.equal(a.read().value, '爸爸接着改')

  const b = makePlanB()
  assert.equal(b.write('妈妈改的', 200).ok, true)
  assert.equal(b.write('爸爸接着改', 300).ok, true)
  assert.equal(b.read().value, '爸爸接着改')
})

test('并发编辑：A检出冲突不丢数据，B静默覆盖丢一份', () => {
  // 两人同时基于同一版本编辑
  const a = makePlanA()
  const baseA = a.read().version
  assert.equal(a.write('妈妈的版本', baseA).ok, true)
  const conflict = a.write('爸爸的版本', baseA)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.serverValue, '妈妈的版本') // 客户端拿到服务端值可合并重试
  assert.equal(a.read().value, '妈妈的版本') // 未被静默覆盖

  const b = makePlanB()
  assert.equal(b.write('妈妈的版本', 200).ok, true)
  assert.equal(b.write('爸爸的版本', 201).ok, true) // 无冲突信号
  assert.equal(b.read().value, '爸爸的版本') // 妈妈的修改被静默丢弃
})

test('时钟偏差：B会误拒或误收，A不受时钟影响', () => {
  const b = makePlanB()
  b.write('正常写入', 500)
  // 手机时钟慢的家人后写却被拒
  assert.equal(b.write('时钟慢的后写', 400).ok, false)
  // 手机时钟快的家人先写，后来者的正常写入被挡
  const b2 = makePlanB()
  b2.write('时钟快的先写', 999999)
  assert.equal(b2.write('正常后写', 600).ok, false)

  const a = makePlanA()
  const v = a.read().version
  assert.equal(a.write('与时钟无关', v).ok, true)
})

test('已知弱点：A在 baseVersion 缺失时放行覆盖（现行代码行为，待改进）', () => {
  const a = makePlanA()
  a.write('妈妈的版本', a.read().version)
  // 旧客户端不带 baseVersion 时，现行 data.js 条件 baseVersion 为空则不判冲突
  const r = a.write('没带版本的覆盖', null)
  assert.equal(r.ok, true)
  assert.equal(a.read().value, '没带版本的覆盖')
})
