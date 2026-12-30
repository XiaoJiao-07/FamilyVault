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

/* ---------- M01 补修：退出风险识别与处理目标统一（ChatGPT 复核 P1） ---------- */
import { collectAudioRisks, resolveAudioExit } from '../src/utils/interviewDraft.js'

// 复现场景（修复前）：message done/memory/recordSaved=false + job uploaded_pending_save/memory
// 旧逻辑 unsafeAudioCount=1、runTextOnlyBatch 处理目标=0、路由允许离开=true。
const reproState = () => ({
  messages: [{
    role: 'user', text: '语音留言', audioJobId: 'a',
    audioStatus: 'done', audioPersist: 'memory', audioRecordSaved: false,
    audio: 'a.webm', audioUrl: 'https://example.invalid/a.webm'
  }],
  pendingJobs: [{ id: 'a', status: 'uploaded_pending_save', persistence: 'memory', filename: 'a.webm' }],
  records: new Map([['a', { blob: 'blob-a', persistence: 'memory', uploaded: { filename: 'a.webm' } }]])
})

function exitHarness(state, overrides = {}) {
  const calls = { retrySave: [], textOnly: [], confirm: 0, uploads: 0 }
  const options = {
    getState: () => state,
    retrySaveReference: async (risk) => {
      calls.retrySave.push(risk.id)
      // 只补保存关联引用：不重新上传（uploads 恒为 0），成功后风险消失
      if (risk.message) risk.message.audioRecordSaved = true
      state.pendingJobs = state.pendingJobs.filter((j) => j.id !== risk.id)
      state.records.delete(risk.id)
      return true
    },
    applyTextOnly: async (message) => {
      calls.textOnly.push(message.audioJobId)
      message.audioStatus = 'text_only'
      message.audioDropped = true
      state.pendingJobs = state.pendingJobs.filter((j) => j.id !== message.audioJobId)
      state.records.delete(message.audioJobId)
      return true
    },
    confirmTextOnly: async () => { calls.confirm += 1; return true },
    isUploadActive: () => false,
    ...overrides
  }
  return { calls, run: () => resolveAudioExit(options) }
}

test('M01补修-1 uploaded_pending_save 且仅内存暂存时退出：识别为风险并先重试保存引用', async () => {
  const state = reproState()
  const risks = collectAudioRisks(state.messages, state.pendingJobs, state.records)
  assert.equal(risks.length, 1)
  assert.equal(risks[0].action, 'retry-save-reference')
  const h = exitHarness(state)
  const r = await h.run()
  assert.equal(r.ok, true)
  assert.deepEqual(h.calls.retrySave, ['a'])
  assert.deepEqual(h.calls.textOnly, [])
  assert.equal(state.messages[0].audioRecordSaved, true)
})

test('M01补修-2 风险任务有1条但消息集合为空：计数与处理目标一致且阻止退出', async () => {
  const state = {
    messages: [],
    pendingJobs: [{ id: 'orphan', status: 'failed', persistence: 'memory' }],
    records: new Map([['orphan', { blob: 'b', persistence: 'memory' }]])
  }
  assert.equal(collectAudioRisks(state.messages, state.pendingJobs, state.records).length, 1)
  const h = exitHarness(state)
  const r = await h.run()
  assert.equal(r.ok, false)
  assert.equal(r.initialCount, 1)
  assert.equal(r.remaining.length, 1)
  assert.deepEqual(h.calls.textOnly, [])
})

test('M01补修-3 服务器上传成功但草稿写入失败：不丢弃、不退出', async () => {
  const state = reproState()
  const h = exitHarness(state, { retrySaveReference: async () => false })
  const r = await h.run()
  assert.equal(r.ok, false)
  assert.equal(r.remaining.length, 1)
  assert.deepEqual(h.calls.textOnly, [])
  assert.equal(state.records.has('a'), true)
  assert.equal(state.messages[0].audioStatus, 'done')
})

test('M01补修-4 未关联消息的 pendingJob（即使已落本机）阻止退出', async () => {
  const state = {
    messages: [{ role: 'user', text: '普通文字' }],
    pendingJobs: [{ id: 'orphan2', status: 'failed', persistence: 'indexeddb' }],
    records: new Map()
  }
  const risks = collectAudioRisks(state.messages, state.pendingJobs, state.records)
  assert.equal(risks.length, 1)
  assert.equal(risks[0].action, 'blocked')
  const r = await exitHarness(state).run()
  assert.equal(r.ok, false)
})

test('M01补修-5 多种风险状态同时存在：逐类处理，未解决的阻止退出', async () => {
  const state = {
    messages: [
      { role: 'user', audioJobId: 'f1', audioStatus: 'failed', audioPersist: 'memory', text: 'x' },
      { role: 'user', audioJobId: 'u1', audioStatus: 'done', audioPersist: 'memory', audioRecordSaved: false, audio: 'u1.webm', text: 'y' },
      { role: 'user', audioJobId: 'up1', audioStatus: 'failed', audioPersist: 'none', text: 'z' }
    ],
    pendingJobs: [
      { id: 'f1', status: 'failed', persistence: 'memory' },
      { id: 'u1', status: 'uploaded_pending_save', persistence: 'memory' },
      { id: 'up1', status: 'uploading', persistence: 'none' },
      { id: 'orphan', status: 'failed', persistence: 'memory' }
    ],
    records: new Map()
  }
  assert.equal(collectAudioRisks(state.messages, state.pendingJobs, state.records).length, 4)
  const h = exitHarness(state, { isUploadActive: (risk) => risk.id === 'up1' })
  const r = await h.run()
  assert.equal(r.ok, false)
  assert.deepEqual(h.calls.retrySave, ['u1'])
  assert.deepEqual(h.calls.textOnly, ['f1'])
  assert.deepEqual(r.remaining.map((x) => x.id).sort(), ['orphan', 'up1'])
})

test('M01补修-6 保存关联引用成功后允许退出（已落本机介质同样覆盖）', async () => {
  const state = reproState()
  state.messages[0].audioPersist = 'indexeddb'
  state.pendingJobs[0].persistence = 'indexeddb'
  state.records.get('a').persistence = 'indexeddb'
  assert.equal(collectAudioRisks(state.messages, state.pendingJobs, state.records).length, 1)
  const r = await exitHarness(state).run()
  assert.equal(r.ok, true)
  assert.equal(r.remaining.length, 0)
})

test('M01补修-7 持久化失败时不允许退出（仅保留文字写入失败）', async () => {
  const state = {
    messages: [{ role: 'user', audioJobId: 't1', audioStatus: 'failed', audioPersist: 'memory', text: 'x' }],
    pendingJobs: [{ id: 't1', status: 'failed', persistence: 'memory' }],
    records: new Map([['t1', { blob: 'b', persistence: 'memory' }]])
  }
  const h = exitHarness(state, { applyTextOnly: async () => false })
  const r = await h.run()
  assert.equal(r.ok, false)
  assert.equal(r.remaining.length, 1)
  assert.equal(state.records.has('t1'), true)
  assert.equal(state.messages[0].audioStatus, 'failed')
})

test('M01补修-8 重试时不重复上传服务器已有音频', async () => {
  const state = reproState()
  let uploadCalls = 0
  const h = exitHarness(state, {
    retrySaveReference: async (risk) => {
      // 与页面 retryAudio 一致：已有 uploaded.filename 时只补保存引用
      if (!risk.uploadedFilename) uploadCalls += 1
      risk.message.audioRecordSaved = true
      state.pendingJobs = []
      state.records.delete(risk.id)
      return true
    }
  })
  const r = await h.run()
  assert.equal(r.ok, true)
  assert.equal(uploadCalls, 0)
})

test('M01补修-9 处理前后风险任务数量一致性：initial = handled + remaining', async () => {
  const state = reproState()
  state.messages.push({ role: 'user', audioJobId: 'f9', audioStatus: 'failed', audioPersist: 'memory', text: 'x' })
  state.pendingJobs.push({ id: 'f9', status: 'failed', persistence: 'memory' })
  state.pendingJobs.push({ id: 'orphan9', status: 'failed', persistence: 'memory' })
  const before = collectAudioRisks(state.messages, state.pendingJobs, state.records).length
  const r = await exitHarness(state).run()
  assert.equal(before, 3)
  assert.equal(r.initialCount, before)
  assert.equal(r.handled.length + r.remaining.length, before)
})

test('M01补修-10 结束采访与路由退出行为一致（同一决策函数、同一结果）', async () => {
  const endState = reproState()
  const leaveState = reproState()
  const endResult = await exitHarness(endState).run()
  const leaveResult = await exitHarness(leaveState).run()
  assert.equal(endResult.ok, leaveResult.ok)
  assert.equal(endResult.initialCount, leaveResult.initialCount)
  assert.deepEqual(endResult.handled, leaveResult.handled)
  // 失败场景同样一致：都不允许继续
  const endFail = await exitHarness(reproState(), { retrySaveReference: async () => false }).run()
  const leaveFail = await exitHarness(reproState(), { retrySaveReference: async () => false }).run()
  assert.equal(endFail.ok, false)
  assert.equal(leaveFail.ok, false)
})
