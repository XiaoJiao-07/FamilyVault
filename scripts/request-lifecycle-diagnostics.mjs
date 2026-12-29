// 第四十七阶段（OBS-46-5）：服务端请求生命周期诊断（仅测试验收夹具使用，不进入生产 server 闭包）
//
// 目的：区分「请求头到达后 body 未收完整（express.json 未回调路由）」「客户端中止/断连」「路由处理中无响应」
//       与「响应已结束但客户端未收到」。
// 隐私约束：绝不读取、拼接或记录请求体、Authorization、Cookie、Set-Cookie 原值或 query 字符串；
//           只记录 Content-Length 数值、MIME 主类型、req.complete / readableLength 等状态布尔/计数与事件相对时间。
// 资源约束：不新增 'data' 监听器（不改变流模式、不与 body-parser 争流）；采样定时器 unref() 且在全部请求结束后停止。

const tracked = new WeakMap()
const activeItems = new Set()
let sharedTimer = null

function mimeEssence(value) {
  const raw = String(value || '').split(';')[0].trim().toLowerCase()
  return raw || null
}

function contentLengthOf(headers) {
  const raw = headers['content-length']
  if (raw === undefined) return null
  const n = Number(String(raw).trim())
  return Number.isInteger(n) && n >= 0 ? n : null
}

function snapshotOf(item, req, res, entry) {
  const st = entry.lifecycle
  return {
    path: String(entry.path || '').split('?')[0].slice(0, 120),
    method: String(entry.method || ''),
    elapsedMs: Date.now() - Number(entry.at || Date.now()),
    status: entry.status === undefined ? null : entry.status,
    contentLength: entry.contentLength,
    contentType: entry.contentType,
    httpVersion: entry.httpVersion || null,
    bodyEnded: st.bodyEnded,
    reqComplete: Boolean(req.complete),
    reqAborted: st.reqAborted,
    reqClose: st.reqClose,
    reqCloseComplete: st.reqCloseComplete,
    resClose: st.resClose,
    resWritableFinished: Boolean(res.writableFinished)
  }
}

function emitDiag(logger, kind, item, req, res, entry) {
  try {
    logger.warn(`[req-diag] ${kind} ` + JSON.stringify(snapshotOf(item, req, res, entry)))
  } catch { /* ignore */ }
}

function ensureTimer(stallMs, logger) {
  if (sharedTimer) return
  const intervalMs = Math.max(100, Math.min(1000, Math.floor(stallMs / 2)))
  sharedTimer = setInterval(() => {
    const now = Date.now()
    for (const item of [...activeItems]) {
      const { req, res, entry, stallMs: stall, logger: logFn } = item
      if (res.writableFinished || entry.status !== undefined) {
        activeItems.delete(item)
        continue
      }
      const elapsed = now - Number(entry.at || now)
      const st = entry.lifecycle
      if (elapsed >= st.nextSampleAtMs) {
        st.nextSampleAtMs = elapsed + stall
        st.unfinishedSamples.push({
          elapsedMs: elapsed,
          reqComplete: Boolean(req.complete),
          bodyEnded: st.bodyEnded,
          reqAborted: st.reqAborted,
          reqClose: st.reqClose,
          resClose: st.resClose,
          reqReadableLength: Number(req.readableLength || 0),
          reqReadableEnded: Boolean(req.readableEnded),
          resWritableFinished: Boolean(res.writableFinished)
        })
        emitDiag(logFn, 'unfinished-request', item, req, res, entry)
      }
    }
    if (activeItems.size === 0 && sharedTimer) {
      clearInterval(sharedTimer)
      sharedTimer = null
    }
  }, intervalMs)
  if (typeof sharedTimer.unref === 'function') sharedTimer.unref()
}

/**
 * 为单个服务端 IncomingMessage / ServerResponse 挂上非侵入生命周期观测。
 * 可重复调用（同一 entry 幂等）。
 */
export function trackRequestLifecycle(req, res, entry, { logger = console, stallMs = 5000 } = {}) {
  if (tracked.has(entry)) return tracked.get(entry)
  const stall = Number.isFinite(stallMs) && stallMs >= 200 ? stallMs : 5000
  if (entry.contentLength === undefined) entry.contentLength = contentLengthOf(req.headers || {})
  if (entry.contentType === undefined) entry.contentType = mimeEssence((req.headers || {})['content-type'])
  if (entry.httpVersion === undefined) entry.httpVersion = String(req.httpVersion || '') || null
  if (entry.transferEncodingPresent === undefined) entry.transferEncodingPresent = Boolean((req.headers || {})['transfer-encoding'])
  if (entry.alpnProtocol === undefined) entry.alpnProtocol = (req.socket && req.socket.alpnProtocol) ? String(req.socket.alpnProtocol) : null

  entry.lifecycle = {
    bodyEnded: false,
    bodyEndedAtMs: null,
    reqCompleteAtEntry: Boolean(req.complete),
    reqAborted: false,
    reqAbortedAtMs: null,
    reqClose: false,
    reqCloseAtMs: null,
    reqCloseComplete: null,
    resClose: false,
    resCloseAtMs: null,
    resCloseWritableFinished: null,
    nextSampleAtMs: stall,
    unfinishedSamples: []
  }
  const st = entry.lifecycle
  const item = { req, res, entry, stallMs: stall, logger }
  let cleaned = false

  const onEnd = () => {
    st.bodyEnded = true
    st.bodyEndedAtMs = Date.now() - Number(entry.at || Date.now())
  }
  const onAborted = () => {
    st.reqAborted = true
    st.reqAbortedAtMs = Date.now() - Number(entry.at || Date.now())
    if (entry.status === undefined) emitDiag(logger, 'request-aborted-before-response', item, req, res, entry)
  }
  const onReqClose = () => {
    st.reqClose = true
    st.reqCloseAtMs = Date.now() - Number(entry.at || Date.now())
    st.reqCloseComplete = Boolean(req.complete)
  }
  const onResClose = () => {
    st.resClose = true
    st.resCloseAtMs = Date.now() - Number(entry.at || Date.now())
    st.resCloseWritableFinished = Boolean(res.writableFinished)
    activeItems.delete(item)
    if (!res.writableFinished && entry.status === undefined) {
      emitDiag(logger, 'response-closed-without-finish', item, req, res, entry)
    }
  }
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    activeItems.delete(item)
    req.off('end', onEnd)
    req.off('aborted', onAborted)
    req.off('close', onReqClose)
    res.off('close', onResClose)
    res.off('finish', onFinish)
  }
  const onFinish = () => {
    st.resFinished = true
    st.resFinishedAtMs = Date.now() - Number(entry.at || Date.now())
    cleanup()
  }

  req.on('end', onEnd)
  req.on('aborted', onAborted)
  req.on('close', onReqClose)
  res.on('close', onResClose)
  res.on('finish', onFinish)
  activeItems.add(item)
  ensureTimer(stall, logger)

  const handle = { entry, detach: cleanup }
  tracked.set(entry, handle)
  return handle
}

/** 汇总未完成请求（供证据 JSON 与失败日志输出；全部字段非敏感） */
export function summarizeRequestLifecycle(serverRequests = []) {
  const list = Array.isArray(serverRequests) ? serverRequests : []
  const unfinished = list.filter(r => r && r.status === undefined)
  return {
    total: list.length,
    finished: list.length - unfinished.length,
    unfinishedCount: unfinished.length,
    unfinished: unfinished.map(r => ({
      path: r.path,
      method: r.method,
      at: r.at,
      contentLength: r.contentLength ?? null,
      contentType: r.contentType ?? null,
      httpVersion: r.httpVersion ?? null,
      hasOrigin: Boolean(r.origin),
      lifecycle: r.lifecycle || null
    }))
  }
}
