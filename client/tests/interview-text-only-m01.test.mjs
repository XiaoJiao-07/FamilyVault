// M01「仅保留文字」事务针对性测试（纯逻辑层，页面三条路径共用同一事务）
// 覆盖：写入失败不删原声、失败后可恢复、成功后清理、多段部分失败、
// 退出路径失败不离开、重试不重复创建记录。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildTextOnlyCandidate,
  runTextOnlyTransaction,
  runTextOnlyBatch
} from '../src/utils/interviewDraft.js'

const msg = (id) => ({
  role: 'user',
  text: '语音留言 0:05（原声待上传）',
  audioJobId: id,
  audioStatus: 'failed',
  audioPersist: 'memory',
  audioDuration: 5
})
const job = (id) => ({ id, filename: `${id}.webm`, duration: 5, status: 'failed', persistence: 'memory' })

function harness(targets, persistImpl) {
  const messages = targets.slice()
  const pendingJobs = targets.map((m) => job(m.audioJobId))
  const audioCache = new Map(targets.map((m) => [m.audioJobId, { blob: `blob-${m.audioJobId}` }]))
  const order = []
  const applyOne = (target) => runTextOnlyTransaction({
    target,
    candidate: buildTextOnlyCandidate(messages, pendingJobs, target, '语音留言 0:05（原声未保留）'),
    persist: async (candidate) => { order.push(`persist:${target.audioJobId}`); return persistImpl(candidate, target) },
    commit: () => {
      order.push(`commit:${target.audioJobId}`)
      const copy = buildTextOnlyCandidate(messages, pendingJobs, target, '语音留言 0:05（原声未保留）')
        .messages[messages.indexOf(target)]
      Object.assign(target, copy)
      const i = pendingJobs.findIndex((j) => j.id === target.audioJobId)
      if (i >= 0) pendingJobs.splice(i, 1)
    },
    cleanup: async () => { order.push(`cleanup:${target.audioJobId}`); audioCache.delete(target.audioJobId) }
  })
  return { messages, pendingJobs, audioCache, order, applyOne }
}

test('M01-1 仅保留文字时草稿写入失败：不提交、不清理、原状态保留', async () => {
  const m = msg('j1')
  const h = harness([m], async () => false)
  const r = await h.applyOne(m)
  assert.equal(r.ok, false)
  assert.equal(m.audioStatus, 'failed')
  assert.equal(m.audioPersist, 'memory')
  assert.equal(h.pendingJobs.length, 1)
  assert.deepEqual(h.order, ['persist:j1'])
})

test('M01-2 写入失败后原声仍然可恢复', async () => {
  const m = msg('j2')
  const h = harness([m], async () => false)
  await h.applyOne(m)
  assert.equal(h.audioCache.get('j2').blob, 'blob-j2')
})

test('M01-3 仅保留文字成功后顺序为持久化→提交→清理，缓存正确清理', async () => {
  const m = msg('j3')
  let savedCandidate = null
  const h = harness([m], async (candidate) => { savedCandidate = candidate; return true })
  const r = await h.applyOne(m)
  assert.equal(r.ok, true)
  assert.deepEqual(h.order, ['persist:j3', 'commit:j3', 'cleanup:j3'])
  assert.equal(savedCandidate.messages[0].audioStatus, 'text_only')
  assert.equal(savedCandidate.pendingJobs.length, 0)
  assert.equal(m.audioStatus, 'text_only')
  assert.equal(h.audioCache.has('j3'), false)
})

test('M01-4 多段原声部分保存失败：首失败即停，失败段与后续段原声保留', async () => {
  const a = msg('ja'); const b = msg('jb'); const c = msg('jc')
  const h = harness([a, b, c], async (_cand, target) => target.audioJobId !== 'jb')
  const r = await runTextOnlyBatch([a, b, c], h.applyOne)
  assert.equal(r.ok, false)
  assert.deepEqual(r.completed, [a])
  assert.equal(r.failedTarget, b)
  assert.equal(a.audioStatus, 'text_only')
  assert.equal(b.audioStatus, 'failed')
  assert.equal(c.audioStatus, 'failed')
  assert.equal(h.audioCache.has('ja'), false)
  assert.equal(h.audioCache.has('jb'), true)
  assert.equal(h.audioCache.has('jc'), true)
})

test('M01-5 退出页面时写入失败：批量返回失败，调用方据此留在本页', async () => {
  const m = msg('j5')
  const h = harness([m], async () => false)
  const r = await runTextOnlyBatch([m], h.applyOne)
  assert.equal(r.ok, false)
  assert.equal(h.audioCache.has('j5'), true)
})

test('M01-6 重试不重复创建记录：成功后再次执行幂等，失败后重试只成功一次', async () => {
  const m = msg('j6')
  let persistCalls = 0
  const h = harness([m], async () => { persistCalls += 1; return persistCalls > 1 })
  const first = await h.applyOne(m)
  assert.equal(first.ok, false)
  assert.equal(h.audioCache.has('j6'), true)
  const second = await h.applyOne(m)
  assert.equal(second.ok, true)
  const third = await h.applyOne(m)
  assert.equal(third.ok, true)
  assert.equal(third.alreadyApplied, true)
  assert.equal(persistCalls, 2)
  assert.equal(h.order.filter((x) => x.startsWith('cleanup')).length, 1)
})
