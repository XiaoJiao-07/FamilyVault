import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('第四十六阶段：验收/演练测试服务拆除必须先关闭数据库释放实例锁再删除临时目录', async () => {
  const gateModule = await import(pathToFileURL(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs')).href)
  assert.equal(gateModule.evaluateAcceptanceGate([], { requiredIds: [] }).ok, true, '默认拆除成功参数不影响既有门禁行为')
  assert.equal(gateModule.evaluateAcceptanceGate([], { requiredIds: [], teardownOk: false }).ok, false, '实例锁释放失败必须使门禁失败（teardownOk=false）')

  const { startHttpsTestServer, closeDatabaseAndReleaseLock } = await import(pathToFileURL(path.join(ROOT, 'e2e/tls-test-server.mjs')).href)
  const { closeDatabase } = await import(pathToFileURL(path.join(ROOT, 'server/src/models/database.js')).href)

  const lockDirOf = (tmp) => path.join(tmp, '.familyvault-instance.lock')
  let s1 = null
  let s2 = null
  const errs = []
  const origError = console.error
  console.error = (...args) => { errs.push(args.map(String).join(' ')); origError(...args) }
  try {
    s1 = await startHttpsTestServer({ root: ROOT, mode: 'cookie', port: 0 })
    s2 = await startHttpsTestServer({ root: ROOT, mode: 'both', port: 0 })
    assert.equal(fs.existsSync(lockDirOf(s1.tmp)), true, '数据库初始化后数据目录必须存在实例锁目录')
    const s1Tmp = s1.tmp
    const s2Tmp = s2.tmp
    await s1.close()
    await s1.close() // 幂等
    assert.equal(s1.server.listening, false, '第一个 HTTP 服务已关闭')
    assert.equal(fs.existsSync(lockDirOf(s1Tmp)), true, '同进程仍有第二个测试服务运行时，禁止释放或删除其共享实例锁目录')
    assert.equal(fs.existsSync(s1Tmp), true, '延后清理：首个服务临时目录不得在共享服务存活时被删除')

    await s2.close()
    assert.equal(s2.server.listening, false)
    assert.equal(fs.existsSync(lockDirOf(s1Tmp)), false, '最后一个服务关闭后实例锁必须释放（锁目录已删除）')
    assert.equal(fs.existsSync(s1Tmp), false, '最后一个服务关闭后延后的临时目录必须清理')
    assert.equal(fs.existsSync(s2Tmp), false, '最后一个服务临时目录必须清理')
    const rel = closeDatabase()
    assert.equal(rel.ok, true)
    assert.equal(rel.alreadyReleased, true, 'close() 已完成锁释放，重复 closeDatabase 应为幂等 alreadyReleased')

    // 等待超过一个默认心跳周期（1000ms），确认不存在残留心跳定时器对已删除目录报 heartbeat_failed
    errs.length = 0
    await new Promise(r => setTimeout(r, 1200))
    assert.equal(errs.some(line => line.includes('heartbeat_failed') || line.includes('lock_release_failed')), false, `拆除后不得再出现锁心跳/释放错误日志：${errs.join(' | ')}`)
  } finally {
    console.error = origError
    try { if (s1) await s1.close() } catch { /* ignore */ }
    try { if (s2) await s2.close() } catch { /* ignore */ }
    try { closeDatabase() } catch { /* ignore */ }
  }

  // 静态契约：四处拆除路径必须先 closeDatabaseAndReleaseLock 再 rmSync
  const androidSrc = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  const cookieFinally = androidSrc.slice(androidSrc.indexOf('// 先正常关闭数据库并释放实例锁再删除数据目录'))
  assert.ok(cookieFinally.indexOf('await closeDatabaseAndReleaseLock(DEFAULT_ROOT)') < cookieFinally.indexOf('fs.rmSync(started.tmp'), 'Cookie 验收须先释放锁再删 started.tmp')
  const mainFinally = androidSrc.slice(androidSrc.indexOf('// 先正常关闭数据库并释放实例锁再删除临时目录'))
  assert.ok(mainFinally.indexOf('await closeDatabaseAndReleaseLock(DEFAULT_ROOT)') < mainFinally.indexOf('fs.rmSync(serverTmp'), '主验收须先释放锁再删 serverTmp')

  const drillSrc = fs.readFileSync(path.join(ROOT, 'scripts/migration-rollback-drill-r41.mjs'), 'utf8')
  const drillFinally = drillSrc.slice(drillSrc.lastIndexOf('  } finally {'))
  assert.ok(drillFinally.indexOf('await closeDatabaseAndReleaseLock(ROOT)') > 0 && drillFinally.indexOf('await closeDatabaseAndReleaseLock(ROOT)') < drillFinally.indexOf('fs.rmSync(tmp'), '迁移演练须先释放锁再删临时目录')

  // 单独验证 closeDatabaseAndReleaseLock 幂等性
  const again = await closeDatabaseAndReleaseLock(ROOT)
  assert.equal(again.ok, true)
})
