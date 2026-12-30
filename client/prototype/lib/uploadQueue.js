// 上传队列纯逻辑（M05 遗留补修）：校验前置于内容哈希、条目绑定与终止状态。
// store.js 负责真实 API 与 UI；本模块只做可独立异步测试的决策，不造数据。

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

/**
 * 文件校验必须在读取完整文件计算 SHA-256 之前完成（M05-1）：
 * 空文件 / 非图片 / 超限直接判失败，绝不先 arrayBuffer 读入内存。
 */
export function validateUploadFile(file, { maxBytes = MAX_UPLOAD_BYTES } = {}) {
  const size = Number(file?.size || 0)
  const type = String(file?.type || '')
  if (!size) return { ok: false, reason: 'empty' }
  if (!/^image\//.test(type)) return { ok: false, reason: 'not-image' }
  if (size > maxBytes) return { ok: false, reason: 'too-large' }
  return { ok: true, reason: null }
}

/**
 * 准备单个上传候选：先校验，校验通过才计算内容哈希。
 * hashFile 由调用方注入（浏览器 crypto.subtle / 测试替身），便于真实异步行为测试。
 */
export async function prepareUploadCandidate(file, { hashFile, maxBytes } = {}) {
  const validation = validateUploadFile(file, { maxBytes })
  if (!validation.ok) return { file, validation, contentHash: null, hashed: false }
  const contentHash = hashFile ? await hashFile(file) : null
  return { file, validation, contentHash, hashed: true }
}

/**
 * 上传条目绑定（M05-3）：入队与重试都绑定用户、家庭、工作区代际与上传任务代际。
 * 任一不一致即视为旧工作区残留，不得继续上传/关联。
 */
export function createUploadBinding({ userId, familyId, workspaceGeneration, uploadGeneration }) {
  return {
    userId: userId ?? null,
    familyId: familyId ?? null,
    workspaceGeneration: Number(workspaceGeneration || 0),
    uploadGeneration: Number(uploadGeneration || 0)
  }
}

function sameId(a, b) {
  if (a == null || b == null) return a == null && b == null
  return Number(a) === Number(b)
}

export function isBindingCurrent(binding, current) {
  if (!binding || !current) return false
  return sameId(binding.userId, current.userId)
    && sameId(binding.familyId, current.familyId)
    && Number(binding.workspaceGeneration) === Number(current.workspaceGeneration)
    && Number(binding.uploadGeneration) === Number(current.uploadGeneration)
}

/**
 * 家庭/绑定不匹配的条目进入明确终止状态（M05-2）：
 * status='terminated'、不可重试，pump 不再调度，避免 queued 条目被反复拾取空转。
 */
export function terminateUploadEntry(entry, reason = 'family-mismatch') {
  if (!entry) return entry
  entry.status = 'terminated'
  entry.errorStage = reason
  entry.retryable = false
  entry.progress = 0
  return entry
}

/**
 * 取下一个可调度条目：排队中但绑定已失效的条目先逐个终止，再返回第一个有效条目。
 * 保证 pumpUploads 不会重复调度家庭不匹配条目。
 */
export function nextQueuedUpload(queue, currentBinding) {
  for (const entry of queue || []) {
    if (entry.status !== 'queued') continue
    if (entry.binding && !isBindingCurrent(entry.binding, currentBinding)) {
      terminateUploadEntry(entry, sameId(entry.binding.familyId, currentBinding?.familyId) ? 'workspace-changed' : 'family-mismatch')
      continue
    }
    return entry
  }
  return null
}
