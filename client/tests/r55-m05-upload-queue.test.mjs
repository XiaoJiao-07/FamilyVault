import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createUploadBinding, isBindingCurrent, nextQueuedUpload,
  prepareUploadCandidate, terminateUploadEntry, validateUploadFile
} from '../prototype/lib/uploadQueue.js'
import { albumItemIdentity, classifyUploadCandidate, mediaIdentity } from '../prototype/lib/albumView.js'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

test('M05-1 校验前置：空/非图片/超限文件不读取内容计算哈希（实际异步）', async () => {
  let hashCalls = 0
  const hashFile = async (f) => { hashCalls += 1; await delay(1); return `h:${f.name}` }
  for (const file of [
    { name: 'a.jpg', size: 0, type: 'image/jpeg' },
    { name: 'b.txt', size: 10, type: 'text/plain' },
    { name: 'c.jpg', size: 101 * 1024 * 1024, type: 'image/jpeg' }
  ]) {
    const prepared = await prepareUploadCandidate(file, { hashFile })
    assert.equal(prepared.validation.ok, false)
    assert.equal(prepared.hashed, false)
    assert.equal(prepared.contentHash, null)
  }
  assert.equal(hashCalls, 0)
  const ok = await prepareUploadCandidate({ name: 'd.jpg', size: 10, type: 'image/jpeg' }, { hashFile })
  assert.equal(ok.validation.ok, true)
  assert.equal(ok.contentHash, 'h:d.jpg')
  assert.equal(hashCalls, 1)
  assert.equal(validateUploadFile({ size: 5, type: 'image/png' }).ok, true)
})

test('M05-1/3 哈希期间切家庭：迟到结果绑定失效可判定丢弃（实际异步）', async () => {
  const binding = createUploadBinding({ userId: 1, familyId: 10, workspaceGeneration: 3, uploadGeneration: 2 })
  let current = { ...binding }
  const pending = prepareUploadCandidate(
    { name: 'a.jpg', size: 10, type: 'image/jpeg' },
    { hashFile: async () => { await delay(10); return 'hash-a' } }
  )
  await delay(2)
  current = createUploadBinding({ userId: 1, familyId: 20, workspaceGeneration: 4, uploadGeneration: 3 })
  const prepared = await pending
  assert.equal(prepared.contentHash, 'hash-a')
  assert.equal(isBindingCurrent(binding, current), false)
})

test('M05-2 家庭不匹配排队条目被终止且不再被 pump 重复调度（实际行为）', () => {
  const current = createUploadBinding({ userId: 1, familyId: 20, workspaceGeneration: 4, uploadGeneration: 3 })
  const stale = {
    id: 1, status: 'queued', retryable: true,
    binding: createUploadBinding({ userId: 1, familyId: 10, workspaceGeneration: 3, uploadGeneration: 2 })
  }
  const fresh = { id: 2, status: 'queued', retryable: true, binding: { ...current } }
  const queue = [stale, fresh]
  assert.equal(nextQueuedUpload(queue, current), fresh)
  assert.equal(stale.status, 'terminated')
  assert.equal(stale.errorStage, 'family-mismatch')
  assert.equal(stale.retryable, false)
  fresh.status = 'done'
  assert.equal(nextQueuedUpload(queue, current), null)
  assert.equal(nextQueuedUpload(queue, current), null)
})

test('M05-3 绑定四要素任一变化即失效', () => {
  const base = createUploadBinding({ userId: 1, familyId: 10, workspaceGeneration: 1, uploadGeneration: 1 })
  assert.equal(isBindingCurrent(base, { ...base }), true)
  for (const patch of [{ userId: 2 }, { familyId: 11 }, { workspaceGeneration: 2 }, { uploadGeneration: 2 }]) {
    assert.equal(isBindingCurrent(base, { ...base, ...patch }), false)
  }
  const entry = { status: 'linkFailed', retryable: true }
  terminateUploadEntry(entry)
  assert.equal(entry.status, 'terminated')
  assert.equal(entry.retryable, false)
})

test('M05-4 媒体身份与相册条目身份区分：同媒体两相册条目互不影响', () => {
  const inA = { id: 101, itemId: 101, albumId: 1, mediaId: 55 }
  const inB = { id: 202, itemId: 202, albumId: 2, mediaId: '55' }
  assert.equal(mediaIdentity(inA), mediaIdentity(inB))
  assert.notEqual(albumItemIdentity(inA), albumItemIdentity(inB))
  assert.equal(albumItemIdentity(inA), 'item:1:101')
})

test('M05-2 已终止条目不参与判重，同文件可在新家庭正常入队', () => {
  const file = { name: 'a.jpg', size: 10, lastModified: 1 }
  const queue = [{ albumId: 3, name: 'a.jpg', size: 10, file, status: 'terminated', mediaId: 42, contentHash: 'x' }]
  assert.equal(classifyUploadCandidate(queue, { file, contentHash: 'x' }, 3).action, 'enqueue')
})
