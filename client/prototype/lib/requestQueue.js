/**
 * R51.1 · 受控并发请求队列
 * ---------------------------------------------------------------------------
 * 目的：替代无上限的批量请求（例如按相册逐个拉取时 Promise.all(albums.map(...))），
 * 把同一时刻进行中的请求数限制在可控范围（初始建议 3–5，当前默认 4）。
 *
 * 能力：
 * - concurrency：最大并发数；
 * - signal：任务在排队期间被取消时立即结束（不占用并发名额）；执行中取消由任务自身透传 signal；
 * - clear()：清空尚未开始的任务（用于切换家庭 / 退出登录时丢弃过期工作）；
 * - stats()：可观测指标（active / pending / maxActive / completed / aborted），供测试与诊断。
 */

export function createAbortError() {
  const error = new Error('请求已取消')
  error.code = 'ERR_CANCELED'
  error.name = 'CanceledError'
  return error
}

export function createRequestQueue({ concurrency = 4 } = {}) {
  const limit = Math.max(1, Number(concurrency) || 1)
  const pending = []
  let active = 0
  let completed = 0
  let aborted = 0
  let maxActive = 0
  let cleared = 0

  function drain() {
    while (active < limit && pending.length) {
      const job = pending.shift()
      if (job.cancelled) continue
      job.cancelled = true // 已出队，防止 abort 监听器再次处理
      job.detach()
      active += 1
      if (active > maxActive) maxActive = active
      Promise.resolve()
        .then(() => job.task(job.signal))
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1
          completed += 1
          drain()
        })
    }
  }

  function run(task, { signal } = {}) {
    if (signal?.aborted) {
      aborted += 1
      return Promise.reject(createAbortError())
    }
    return new Promise((resolve, reject) => {
      const job = { task, resolve, reject, signal, cancelled: false, detach() {} }
      const onAbort = () => {
        if (job.cancelled) return
        job.cancelled = true
        job.detach()
        const index = pending.indexOf(job)
        if (index >= 0) pending.splice(index, 1)
        aborted += 1
        reject(createAbortError())
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      job.detach = () => { if (signal) signal.removeEventListener('abort', onAbort) }
      pending.push(job)
      drain()
    })
  }

  /** 丢弃所有未开始的任务（那些 Promise 以取消错误结束），不影响已开始的请求 */
  function clear() {
    while (pending.length) {
      const job = pending.shift()
      if (job.cancelled) continue
      job.cancelled = true
      job.detach()
      aborted += 1
      job.reject(createAbortError())
      cleared += 1
    }
  }

  function stats() {
    return { limit, active, pending: pending.length, maxActive, completed, aborted, cleared }
  }

  return { run, clear, stats }
}

export default createRequestQueue
