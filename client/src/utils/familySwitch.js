/**
 * 加入家庭的编排层（可脱离 Vue 组件单测）
 *
 * 严格顺序：
 *   1. flushPending()：把旧家庭未同步数据上传给【旧家庭】，逐项报告结果；
 *   2. prepareArchive()：在 localStorage 写入旧作用域完整归档，但暂不清空活动数据；
 *   3. familyAPI.join()：服务端在事务内归档旧 membership 并切换；
 *   4. switchFamily()：复用第 2 步归档，清理旧作用域并拉取新家庭数据。
 *
 * 任一步失败都立即中止，不允许「先切换、后补救」。
 */

const FAILURE_MESSAGES = {
  flush: '旧家庭还有未同步的数据，已停止加入。请检查网络/同步冲突后重试。',
  archive: '本地归档旧家庭数据失败，已停止加入。请释放浏览器存储空间后重试。',
  join: '加入家庭失败。',
  switch: '已加入新家庭，但本地作用域切换失败；请刷新页面后检查同步状态。'
}

function fail(stage, detail = {}, override) {
  return {
    ok: false,
    stage,
    reason: detail.reason || stage + '-failed',
    message: override || FAILURE_MESSAGES[stage] || '家庭切换失败',
    detail
  }
}

export async function joinFamilySafely({ code, storage, familyAPI, confirmArchive = false }) {
  if (!code) return fail('join', { reason: 'missing-code' }, '请输入邀请码')

  // 【第四轮修复】在冲刷之前就开启切换屏障：
  // 整个 flush → archive → join → switchFamily 期间禁止旧作用域的新上传进入；
  // 期间新编辑写入 deferredWrites，不会混入旧家庭上传队列。
  const barrier = storage.beginSwitch ? storage.beginSwitch() : { ok: true }
  if (!barrier.ok) {
    return fail('switch', { reason: barrier.reason || 'switch-in-progress' })
  }

  try {
    const flushed = await storage.flushPending({ allowDuringSwitch: true })
    if (!flushed || !flushed.ok) {
      const failures = flushed?.failures || []
      return fail('flush', {
        reason: flushed?.reason || 'pending-sync-failed',
        total: flushed?.total || 0,
        failures,
        ...(flushed?.results ? { results: flushed.results } : {})
      })
    }

    const prepared = await storage.prepareArchive()
    if (!prepared || !prepared.ok) {
      return fail('archive', { reason: prepared?.reason || 'archive-write-failed', error: prepared?.error })
    }

    let joined
    try {
      joined = await familyAPI.join(code, { confirmArchive })
    } catch (error) {
      return fail('join', { reason: 'network-error', error })
    }
    if (!joined || !joined.success) {
      const confirmationRequired = joined?.confirmationRequired === true
      return fail('join', {
        reason: joined?.reason || (confirmationRequired ? 'confirmation-required' : 'join-rejected'),
        confirmationRequired
      }, joined?.message)
    }

    const switched = await storage.switchFamily(joined.family?.id, {
      preparedArchiveKey: prepared.key,
      expectedFamilyId: flushed.activeFamilyId || undefined,
      barrierHeld: true
    })
    if (!switched || !switched.ok) {
      return fail('switch', { reason: switched?.reason || 'switch-failed', detail: switched?.detail })
    }

    return {
      ok: true,
      family: joined.family,
      role: joined.role,
      archivedFrom: joined.archivedFrom ?? null,
      archiveKey: prepared.key
    }
  } finally {
    if (storage.endSwitch) storage.endSwitch()
  }
}

export function joinFailureMessage(result) {
  if (!result || result.ok) return ''
  if (result.stage === 'flush' && result.detail?.failures?.length) {
    return `旧家庭有 ${result.detail.failures.length} 项数据同步失败，已停止加入。请先解决同步问题再重试。`
  }
  return result.message
}
