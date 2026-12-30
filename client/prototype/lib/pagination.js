/**
 * R51.1 · 列表分页状态工具（纯函数，无框架依赖，可被单测直接引用）
 * ---------------------------------------------------------------------------
 * - normalizePagination：把服务端分页元数据规整为稳定结构，并计算 hasMore；
 * - mergeById：按主键去重合并（先出现者保留顺序），用于“刷新替换 / 追加加载”；
 * - nextPageOf：根据当前分页元数据给出下一页页码；
 * - isAbortError：识别 Axios/AbortController 取消错误，取消不应展示为失败提示。
 */

export function normalizePagination(raw, fallback = {}) {
  const page = Number(raw?.page)
  const pageSize = Number(raw?.pageSize)
  const total = Number(raw?.total)
  const safePage = Number.isInteger(page) && page > 0 ? page : (fallback.page || 1)
  const safeSize = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : (fallback.pageSize || 0)
  const safeTotal = Number.isFinite(total) && total >= 0 ? total : null
  const received = Number.isFinite(Number(fallback.received)) ? Number(fallback.received) : null
  let hasMore
  if (safeTotal !== null && safeSize > 0) hasMore = safePage * safeSize < safeTotal
  else if (received !== null && safeSize > 0) hasMore = received >= safeSize
  else hasMore = false
  return { page: safePage, pageSize: safeSize, total: safeTotal, hasMore }
}

export function nextPageOf(pagination) {
  if (!pagination) return 1
  const page = Number(pagination.page) || 0
  return page + 1
}

/** 按 key 去重合并：existing 顺序保留，incoming 中已存在的键忽略，返回新数组 */
export function mergeUniqueByKey(existing, incoming, keyOf = (item) => item?.id) {
  const list = Array.isArray(existing) ? existing.slice() : []
  const seen = new Set(list.map(keyOf))
  for (const item of Array.isArray(incoming) ? incoming : []) {
    const key = keyOf(item)
    if (seen.has(key)) continue
    seen.add(key)
    list.push(item)
  }
  return list
}

export function dedupeByKey(list, keyOf = (item) => item?.id) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    const key = keyOf(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

export function isAbortError(error) {
  if (!error) return false
  const code = String(error.code || '')
  const name = String(error.name || '')
  return code === 'ERR_CANCELED' || code === 'ABORT_ERR' || name === 'CanceledError' || name === 'AbortError'
}
