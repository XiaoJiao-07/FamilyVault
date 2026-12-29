// 第十一阶段 P0：Staging 进程身份安全测试
//
// 运行：node --test server/tests/staging-process-safety.test.mjs
//
// 验证：
// 1. 正常 Staging 进程能够通过身份核验后停止；
// 2. Staging 进程异常退出后可以安全清理过期 PID 状态并删除本次临时目录；
// 3. PID 对应其他 Node.js 进程时拒绝发送信号且不影响该进程；
// 4. PID 被复用（身份/启动时间/令牌不匹配）时拒绝停止；
// 5. staging 实例 token 不匹配时拒绝停止；
// 6. 进程身份信息缺失或状态文件损坏时 fail-closed；
// 7. clean 不会删除或影响无关进程，身份无法验证时拒绝清理。
//
// 所有测试仅使用系统临时目录与本测试自行启动的隔离 Node 子进程，
// 不操作任何真实用户进程、生产数据库或生产媒体文件。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

import {
  MARKER_NAME,
  STATE_NAME,
  initStaging,
  startStaging,
  healthStaging,
  stopStaging,
  cleanStaging,
  loadStagingState,
  prepareRelease,
  isPidAlive,
  verifyStagingProcess
} from '../../scripts/staging.mjs'

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 5000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(intervalMs)
  }
  return Boolean(predicate())
}

function stateFile(root) {
  return path.join(root, STATE_NAME)
}

function readState(root) {
  return JSON.parse(fs.readFileSync(stateFile(root), 'utf8'))
}

function writeState(root, state) {
  fs.writeFileSync(stateFile(root), JSON.stringify(state, null, 2), { encoding: 'utf8' })
}

/** 启动一个与 staging 无关的模拟 Node.js 进程（仅用于验证不会被误杀） */
async function spawnDecoyNode() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true
  })
  assert.ok(child.pid, '模拟进程应获得 PID')
  const alive = await waitFor(() => isPidAlive(child.pid), 3000)
  assert.equal(alive, true, '模拟 Node 进程应已存活')
  return {
    child,
    pid: child.pid,
    alive: () => isPidAlive(child.pid),
    async kill() {
      if (!child.exitCode && isPidAlive(child.pid)) {
        try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      }
      await Promise.race([
        new Promise(resolve => child.once('exit', resolve)),
        delay(1500)
      ])
    }
  }
}

/** 清理测试 root：先确保不会遗留本测试启动的 staging 服务进程 */
async function cleanupRoot(root, decoy = null) {
  try {
    if (decoy && decoy.alive()) await decoy.kill()
    if (!root || !fs.existsSync(root)) return
    let state = null
    try { state = readState(root) } catch { state = null }
    if (state?.pid && isPidAlive(state.pid)) {
      try {
        await stopStaging(root)
      } catch {
        // 仅当该 PID 的进程身份可确认属于本测试的 staging 时才清理；否则不杀任何进程
        const loaded = loadStagingState(root)
        if (loaded.state.processIdentity?.pid === state.pid) {
          try { process.kill(state.pid, 'SIGTERM') } catch { /* ignore */ }
          await waitFor(() => !isPidAlive(state.pid), 2000)
          if (isPidAlive(state.pid)) {
            try { process.kill(state.pid, 'SIGKILL') } catch { /* ignore */ }
          }
        }
      }
    }
    if (state) {
      state.pid = null
      state.processIdentity = null
      try { writeState(root, state) } catch { /* ignore */ }
    }
    try { await cleanStaging(root) } catch {
      // 最后兜底仅删除已确认位于系统临时目录且带创建标记的本次 root
      try {
        const loaded = loadStagingState(root)
        if (loaded.root === fs.realpathSync(root)) {
          fs.rmSync(root, { recursive: true, force: true })
        }
      } catch { /* ignore */ }
    }
  } catch { /* cleanup best-effort */ }
}

function assertAlive(pid, message) {
  assert.equal(isPidAlive(pid), true, message || `PID ${pid} 必须仍然存活`)
}

test('正常 Staging 进程：记录可验证身份，能通过身份核验并正常停止', async () => {
  const { root } = initStaging()
  try {
    const info = await startStaging(root)
    assert.equal(info.alreadyRunning, false)
    const loaded = loadStagingState(root)
    const { state } = loaded
    assert.equal(state.pid, info.pid)
    assert.equal(state.processIdentity?.pid, info.pid)
    assert.ok(state.processIdentity.token.length >= 32, '应记录唯一实例 token')
    assert.equal(state.processIdentity.releaseId, info.releaseId)
    assert.ok(state.processIdentity.entry && path.isAbsolute(state.processIdentity.entry))
    assert.ok(state.processIdentity.nodeExecutable && path.isAbsolute(state.processIdentity.nodeExecutable))
    assert.ok(state.processIdentity.startedAt)

    const health = await healthStaging(root)
    assert.equal(health.health.status, 'ok')

    const stopped = await stopStaging(root)
    assert.equal(stopped.stopped, true)
    assert.equal(stopped.alreadyStopped, false)
    assert.equal(stopped.forced, false, '正常进程应响应 SIGTERM，不应升级为 SIGKILL')
    assert.equal(isPidAlive(info.pid), false, '停止后 staging 进程应不存在')
    const after = loadStagingState(root).state
    assert.equal(after.pid, null)
    assert.equal(after.processIdentity, null)

    const again = await stopStaging(root)
    assert.equal(again.alreadyStopped, true)
    assert.equal(again.stopped, false)
    assert.ok(fs.existsSync(path.join(root, MARKER_NAME)))
  } finally {
    await cleanupRoot(root)
  }
})

test('Staging 进程异常退出：安全清理过期 PID 状态并移除临时目录，不误发信号', async () => {
  const { root } = initStaging()
  let pid = null
  try {
    const info = await startStaging(root)
    pid = info.pid
    // 模拟进程异常退出（本测试自行启动的 staging 子进程）
    process.kill(pid, 'SIGKILL')
    const dead = await waitFor(() => !isPidAlive(pid), 5000)
    assert.equal(dead, true, '模拟异常退出后 PID 应不存在')

    const stopped = await stopStaging(root)
    assert.equal(stopped.alreadyStopped, true)
    assert.equal(stopped.stopped, false)
    assert.equal(stopped.clearedStalePid, true)
    const after = loadStagingState(root).state
    assert.equal(after.pid, null)
    assert.equal(after.processIdentity, null)

    const cleaned = await cleanStaging(root)
    assert.equal(cleaned.cleaned, true)
    assert.equal(fs.existsSync(root), false)
  } finally {
    await cleanupRoot(root)
  }
})

test('PID 对应其他 Node.js 进程：拒绝停止且不向该进程发送信号', async () => {
  const { root, state } = initStaging()
  const decoy = await spawnDecoyNode()
  try {
    const release = prepareRelease(root, { label: 'forged-release' })
    const current = readState(root)
    current.activeRelease = release.id
    current.port = 1 // 无 staging 身份端点
    current.pid = decoy.pid
    current.processIdentity = {
      pid: decoy.pid,
      token: crypto.randomBytes(24).toString('hex'),
      releaseId: release.id,
      entry: release.entry,
      nodeExecutable: process.execPath,
      startedAt: new Date().toISOString(),
      osStartMarker: null
    }
    writeState(root, current)

    await assert.rejects(
      () => stopStaging(root),
      /拒绝向 PID|无法验证|身份/,
      'PID 对应其他 Node.js 进程时必须拒绝停止'
    )
    assertAlive(decoy.pid, '拒绝停止后无关 Node.js 进程必须保持存活')

    // clean 同样不能删除该无关进程或临时目录以外的内容
    await assert.rejects(() => cleanStaging(root), /拒绝|身份/)
    assertAlive(decoy.pid, 'clean 被拒绝后无关 Node.js 进程必须保持存活')
    assert.equal(fs.existsSync(root), true, 'clean 被拒绝时不得删除 staging root')

    // 确认该状态本身与原 staging 实例不匹配
    assert.equal(state.root, fs.realpathSync(root))
  } finally {
    await cleanupRoot(root, decoy)
  }
})

test('PID 被复用（启动时间/身份与旧实例不匹配）：拒绝停止并保留当前无关进程', async () => {
  const { root } = initStaging()
  let decoy = null
  try {
    // 先真实启动一次 staging 获得合法的实例 token / 入口 / 启动时间标记
    const info = await startStaging(root)
    const oldState = readState(root)
    const oldIdentity = oldState.processIdentity
    assert.ok(oldIdentity?.token)
    await stopStaging(root)

    decoy = await spawnDecoyNode()
    // 模拟：旧 PID 被操作系统复用给新的进程（保留旧实例 token/入口/启动时间标记）
    const forged = readState(root)
    forged.pid = decoy.pid
    forged.port = info.port
    forged.processIdentity = { ...oldIdentity, pid: decoy.pid, osStartMarker: oldIdentity.osStartMarker }
    writeState(root, forged)

    if (process.platform === 'linux') {
      // 新进程启动时间必然与旧实例不同，应明确识别为 PID 复用
      await assert.rejects(() => stopStaging(root), /pid-reused|PID.*复用|身份/)
    } else {
      await assert.rejects(() => stopStaging(root), /拒绝向 PID|无法验证|身份/)
    }
    assertAlive(decoy.pid, 'PID 被复用时不得向复用该 PID 的新进程发送信号')
  } finally {
    await cleanupRoot(root, decoy)
  }
})

test('实例 token 不匹配：拒绝停止；恢复正确身份后可正常停止', async () => {
  const { root } = initStaging()
  let info = null
  try {
    info = await startStaging(root)
    const original = readState(root)
    const tampered = readState(root)
    tampered.processIdentity.token = crypto.randomBytes(24).toString('hex')
    writeState(root, tampered)

    await assert.rejects(
      () => stopStaging(root),
      /token|令牌|HMAC|拒绝向 PID|身份/,
      'token 不匹配时必须 fail-closed 拒绝停止'
    )
    assertAlive(info.pid, 'token 不匹配被拒绝后 staging 进程应仍然存活')

    // 恢复原始身份记录（同一运行中的 staging 进程）后可正常停止
    writeState(root, original)
    const stopped = await stopStaging(root)
    assert.equal(stopped.stopped, true)
    assert.equal(isPidAlive(info.pid), false)
  } finally {
    await cleanupRoot(root)
  }
})

test('进程身份信息缺失或状态文件损坏：fail-closed 拒绝停止且不误杀无关进程', async () => {
  const { root } = initStaging()
  const decoy = await spawnDecoyNode()
  try {
    const release = prepareRelease(root, { label: 'missing-id-release' })
    const base = readState(root)
    base.activeRelease = release.id
    base.port = 1
    base.pid = decoy.pid
    base.processIdentity = null
    writeState(root, base)

    await assert.rejects(
      () => stopStaging(root),
      /identity-missing|身份记录缺失|拒绝向 PID/,
      '身份信息缺失时必须拒绝停止'
    )
    assertAlive(decoy.pid, '身份缺失被拒绝后无关进程必须保持存活')

    // 状态文件损坏（JSON 无效）：加载阶段即拒绝，不发送任何信号
    fs.writeFileSync(stateFile(root), '{not-valid-json', { encoding: 'utf8' })
    await assert.rejects(() => stopStaging(root), /状态文件损坏|身份/)
    assertAlive(decoy.pid, '状态文件损坏时无关进程必须保持存活')
  } finally {
    // 状态文件损坏时 cleanupRoot 无法读 state，仅可确认 decoy 先结束再安全删本次 root
    if (decoy.alive()) await decoy.kill()
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('clean：不删除或影响无关进程；仅清理带标记的本次 staging root', async () => {
  // 场景 A：无记录进程时 clean 正常删除本次 root，不影响无关 Node 进程
  const a = initStaging()
  const decoyA = await spawnDecoyNode()
  try {
    assert.equal(decoyA.alive(), true)
    const cleaned = await cleanStaging(a.root)
    assert.equal(cleaned.cleaned, true)
    assert.equal(fs.existsSync(a.root), false)
    assertAlive(decoyA.pid, 'clean 不得影响无关进程')
  } finally {
    await decoyA.kill().catch(() => {})
    try { fs.rmSync(a.root, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  // 场景 B：状态指向无法验证的存活 PID 时，clean 必须拒绝且不删除目录/不影响该进程
  const b = initStaging()
  const decoyB = await spawnDecoyNode()
  try {
    const forged = readState(b.root)
    forged.pid = decoyB.pid
    forged.processIdentity = {
      pid: decoyB.pid,
      token: crypto.randomBytes(24).toString('hex'),
      releaseId: 'non-existent-release',
      entry: path.join(b.root, 'releases', 'none', 'server', 'src', 'app.js'),
      nodeExecutable: process.execPath,
      startedAt: new Date().toISOString(),
      osStartMarker: null
    }
    writeState(b.root, forged)

    await assert.rejects(() => cleanStaging(b.root), /拒绝|身份/)
    assertAlive(decoyB.pid, 'clean 被拒绝后无关进程必须保持存活')
    assert.equal(fs.existsSync(b.root), true, 'clean 被拒绝后不得删除本次 root')
  } finally {
    await cleanupRoot(b.root, decoyB)
  }
})

test('第四十六阶段：身份端点纯传输不可达有界重试后仍 fail-closed；token 不匹配立即拒绝零重试', async () => {
  const { root } = initStaging()
  try {
    const info = await startStaging(root)
    assert.equal(info.alreadyRunning, false)
    // 健康身份端点：默认重试窗口下快速核验通过
    const tOk = Date.now()
    const ok = await verifyStagingProcess(root)
    assert.equal(ok.verified, true, `真实 staging 进程身份应核验通过：${JSON.stringify(ok)}`)
    assert.ok(Date.now() - tOk < 3000, '健康身份端点核验不应进入重试等待')

    // 纯传输不可达：把端口指向一个无监听端口，验证有界重试窗口耗尽后仍 verified:false
    const net = await import('node:net')
    const closedPort = await new Promise((resolve, reject) => {
      const srv = net.createServer()
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
    })
    const orig = readState(root)
    const modified = { ...orig, port: closedPort }
    writeState(root, modified)
    const tStart = Date.now()
    const unreachable = await verifyStagingProcess(root, { identityRetryWindowMs: 900 })
    const elapsedUnreachable = Date.now() - tStart
    assert.equal(unreachable.verified, false)
    assert.equal(unreachable.status, 'identity-unreachable')
    assert.ok(elapsedUnreachable >= 850 && elapsedUnreachable < 4000, `不可达应在有界窗口内重试后失败（实际 ${elapsedUnreachable}ms）`)
    assert.match(unreachable.reason, /身份端点不可用/)
    writeState(root, orig)

    // token 不匹配：即使给 5s 窗口也必须立即拒绝，不得重试等待
    const badToken = JSON.parse(JSON.stringify(orig))
    badToken.processIdentity.token = crypto.randomBytes(24).toString('hex')
    writeState(root, badToken)
    const tBad = Date.now()
    const bad = await verifyStagingProcess(root, { identityRetryWindowMs: 5000 })
    const elapsedBad = Date.now() - tBad
    assert.equal(bad.verified, false)
    assert.notEqual(bad.status, 'identity-unreachable')
    assert.ok(elapsedBad < 2000, `身份不匹配不得重试拖延（实际 ${elapsedBad}ms，status=${bad.status}）`)
    assertAlive(info.pid, '身份不匹配重试验证过程中进程不得被终止')
    writeState(root, orig)

    // 恢复正确状态后正常停止
    const health = await healthStaging(root)
    assert.equal(health.health.status, 'ok')
    const stopped = await stopStaging(root)
    assert.equal(stopped.stopped, true)
  } finally {
    await cleanupRoot(root)
  }
})
