#!/usr/bin/env node
/**
 * FamilyVault Staging 真实部署验收脚本
 *
 * 在一套全新的隔离 Staging 环境（临时目录 + 独立数据库/uploads/media-archive/密钥）中实际执行：
 * 1. 首次初始化（建库、种子管理员、初始邀请码）与健康检查；
 * 2. 注册与登录；
 * 3. 家庭成员切换（A 加入 B，旧家庭归档、不串数据）；
 * 4. 媒体上传、签名下载、备份、源文件丢失、恢复；
 * 5. 停止/重启后的数据库与媒体恢复；
 * 6. 发布版本升级与回滚演练（release 目录切换 + 升级后写入 + 应用回滚 + 快照回滚）；
 * 7. 灾备恢复（第二十一阶段）：主库损坏后从“退出登录之前”的备份恢复，真实进程强制撤销历史会话，
 *    旧 JWT 与旧媒体链接 401、数据/媒体完整、审计日志不含敏感值；
 * 8. 清理仅删除本次创建的临时目录，并验证非 Staging 目录/生产数据目录被拒绝。
 *
 * 运行：node scripts/staging-acceptance.mjs
 * 所有数据均在系统临时目录内，不访问、不修改任何生产数据库或生产媒体目录。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'

import {
  REPO_ROOT,
  initStaging,
  startStaging,
  healthStaging,
  stopStaging,
  cleanStaging,
  prepareRelease,
  activateRelease,
  loadStagingState,
  assertNotProductionPath
} from './staging.mjs'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
assert.equal(PNG.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
const USER_PASSWORD = 'staging-pass-123'

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function assertInside(root, target, label) {
  const canonRoot = fs.realpathSync(root)
  const targetAbs = path.resolve(target)
  const rel = path.relative(canonRoot, targetAbs)
  assert.ok(rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel), `${label} 必须位于 staging root 内: ${targetAbs}`)
  return targetAbs
}

async function request(base, method, pathname, options = {}) {
  const headers = {}
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`
    headers['X-Auth-Token'] = options.token
  }
  let body
  if (options.form) {
    body = options.form
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  const res = await fetch(`${base}${pathname}`, { method, headers, body })
  if (options.raw) {
    return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) }
  }
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, headers: res.headers, body: json, text }
}

async function registerUser(base, inviteCode, username, displayName) {
  const res = await request(base, 'POST', '/api/auth/register', {
    body: { username, displayName, password: USER_PASSWORD, invitationCode: inviteCode }
  })
  assert.equal(res.status, 200, `register ${username} -> ${res.status} ${res.text}`)
  assert.equal(res.body.success, true)
  return {
    username,
    password: USER_PASSWORD,
    token: res.body.token,
    userId: res.body.user.id,
    familyId: res.body.user.familyId,
    family: res.body.family
  }
}

async function loginUser(base, username, password = USER_PASSWORD) {
  const res = await request(base, 'POST', '/api/auth/login', { body: { username, password } })
  assert.equal(res.status, 200, `login ${username} -> ${res.status} ${res.text}`)
  return res.body
}

async function putFamilyData(base, token, key, value, expectedFamilyId) {
  const res = await request(base, 'PUT', `/api/data/${encodeURIComponent(key)}`, {
    token,
    body: { value, baseVersion: null, expectedFamilyId }
  })
  assert.equal(res.status, 200, `PUT /api/data/${key} -> ${res.status} ${res.text}`)
  return res.body
}

async function getFamilyData(base, token, key) {
  const res = await request(base, 'GET', `/api/data/${encodeURIComponent(key)}`, { token })
  assert.equal(res.status, 200, `GET /api/data/${key} -> ${res.status} ${res.text}`)
  return res.body
}

function copySnapshot(root, state, label) {
  const snapDir = path.join(root, 'snapshots', `${label}-${Date.now()}`)
  assertInside(root, snapDir, 'snapshot dir')
  fs.mkdirSync(path.join(snapDir, 'data'), { recursive: true })
  fs.copyFileSync(state.paths.database, path.join(snapDir, 'data', 'database.sqlite'))
  const bak = `${state.paths.database}.bak`
  if (fs.existsSync(bak)) fs.copyFileSync(bak, path.join(snapDir, 'data', 'database.sqlite.bak'))
  fs.cpSync(state.paths.uploads, path.join(snapDir, 'uploads'), { recursive: true })
  fs.cpSync(state.paths.mediaArchive, path.join(snapDir, 'media-archive'), { recursive: true })
  return snapDir
}

function restoreSnapshot(root, state, snapDir) {
  assertInside(root, snapDir, 'snapshot dir')
  const dataRoot = path.join(root, 'data')
  assertInside(root, state.paths.database, 'database')
  assertInside(root, state.paths.uploads, 'uploads')
  assertInside(root, state.paths.mediaArchive, 'media-archive')
  assert.equal(path.dirname(path.resolve(state.paths.database)), path.resolve(dataRoot))
  fs.rmSync(state.paths.database, { force: true })
  fs.rmSync(`${state.paths.database}.bak`, { force: true })
  fs.copyFileSync(path.join(snapDir, 'data', 'database.sqlite'), state.paths.database)
  const snapBak = path.join(snapDir, 'data', 'database.sqlite.bak')
  if (fs.existsSync(snapBak)) fs.copyFileSync(snapBak, `${state.paths.database}.bak`)
  fs.rmSync(state.paths.uploads, { recursive: true, force: true })
  fs.rmSync(state.paths.mediaArchive, { recursive: true, force: true })
  fs.cpSync(path.join(snapDir, 'uploads'), state.paths.uploads, { recursive: true })
  fs.cpSync(path.join(snapDir, 'media-archive'), state.paths.mediaArchive, { recursive: true })
}

async function main() {
  const results = []
  const startedAt = Date.now()
  let root = null
  let state = null
  let running = false
  let cleaned = false
  let base = null
  let userA = null
  let userB = null
  let media = null
  let snapshotDir = null
  let v1Id = null
  let v2Id = null
  let currentFamilyId = null

  async function step(name, fn) {
    const t0 = Date.now()
    try {
      const detail = await fn()
      results.push({ name, status: 'pass', detail: detail || null, ms: Date.now() - t0 })
      console.log(`[PASS] ${name}${detail ? `: ${detail}` : ''}`)
      return detail
    } catch (error) {
      results.push({ name, status: 'fail', detail: error?.message || String(error), ms: Date.now() - t0 })
      console.log(`[FAIL] ${name}: ${error?.message || error}`)
      throw error
    }
  }

  try {
    await step('1. 创建隔离 Staging 环境与路径防护', async () => {
      const created = initStaging()
      root = created.root
      state = created.state
      assert.ok(root && fs.existsSync(path.join(root, '.familyvault-staging-root.json')))
      assertInside(root, state.paths.database, 'database')
      assertInside(root, state.paths.uploads, 'uploads')
      assertInside(root, state.paths.mediaArchive, 'media-archive')
      assert.notEqual(state.paths.database, state.paths.uploads)
      assert.notEqual(state.paths.database, state.paths.mediaArchive)
      assert.notEqual(state.paths.uploads, state.paths.mediaArchive)
      assert.ok(state.secrets.jwt.length >= 64 && state.secrets.media.length >= 64)
      assert.notEqual(state.secrets.jwt, state.secrets.media)
      // 生产/仓库数据路径必须被拒绝
      const productionTargets = [
        path.join(REPO_ROOT, 'data'),
        path.join(REPO_ROOT, 'data', 'database.sqlite'),
        path.join(REPO_ROOT, 'data', 'uploads'),
        path.join(REPO_ROOT, 'data', 'media-archive')
      ]
      let rejected = 0
      for (const target of productionTargets) {
        let threw = false
        try { assertNotProductionPath(target, 'acceptance-test') } catch { threw = true }
        if (threw) rejected += 1
      }
      assert.equal(rejected, productionTargets.length, '生产/仓库数据路径必须全部被拒绝')
      // cleanStaging 对非 staging 目录（无标记）必须拒绝且不删除
      let guardThrew = false
      try { await cleanStaging(path.join(REPO_ROOT, 'data')) } catch { guardThrew = true }
      assert.equal(guardThrew, true, 'clean 必须拒绝非 staging 路径')
      return `root=${path.basename(root)}，db/uploads/media/secrets 独立，生产路径拒绝 ${rejected}/${productionTargets.length}`
    })

    await step('2. 首次初始化、启动与健康检查', async () => {
      const info = await startStaging(root)
      running = true
      base = info.url
      assert.equal(info.alreadyRunning, false)
      const health = await healthStaging(root)
      assert.equal(health.health.status, 'ok')
      assert.ok(fs.existsSync(state.paths.database))
      assert.ok(fs.statSync(state.paths.database).size > 0)
      const log = fs.readFileSync(state.logFile, 'utf8')
      assert.ok(log.includes('首次部署已完成'), '首次启动日志应包含初始化完成标记')
      // 第三十六阶段：Staging 先行验证 CSP 响应头与内联脚本 hash 契约
      const indexRes = await fetch(`${base}/`)
      const csp = indexRes.headers.get('content-security-policy') || ''
      assert.equal(indexRes.status, 200)
      assert.ok(csp.includes("default-src 'self'"), 'CSP 必须包含 default-src self')
      assert.ok(!csp.includes('unsafe-eval'), 'CSP 不得包含 unsafe-eval')
      assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), 'CSP script-src 不得包含 unsafe-inline')
      assert.ok(!/style-src[^;]*unsafe-inline/.test(csp), 'CSP style-src 不得包含 unsafe-inline')
      assert.ok(/style-src[^;]*sha256-/.test(csp), 'CSP style-src 必须精确放行档案样式 SHA-256 hash')
      assert.ok(csp.includes("object-src 'none'") && csp.includes("frame-ancestors 'none'"))
      const html = await indexRes.text()
      const inlineMatch = html.match(/<script>([\s\S]*?)<\/script>/)
      assert.ok(inlineMatch, '构建产物应包含 Android 8 polyfill 内联脚本')
      const expectedHash = `'sha256-${crypto.createHash('sha256').update(inlineMatch[1], 'utf8').digest('base64')}'`
      assert.ok(csp.includes(expectedHash), 'CSP script-src 必须精确包含内联 polyfill 的 SHA-256 hash')
      const login = await loginUser(base, state.admin.username, state.admin.password)
      assert.ok(login.token)
      const family = await request(base, 'GET', '/api/family', { token: login.token })
      assert.equal(family.status, 200)
      assert.ok(family.body?.data?.inviteCode)
      return `url=${base} pid=${info.pid} dbSize=${fs.statSync(state.paths.database).size} CSP=ok(hash匹配) 管理员/邀请码初始化完成`
    })

    await step('3. 注册与登录', async () => {
      const suffix = crypto.randomBytes(3).toString('hex')
      userA = await registerUser(base, state.inviteCode, `stg_a_${suffix}`, 'Staging用户A')
      userB = await registerUser(base, state.inviteCode, `stg_b_${suffix}`, 'Staging用户B')
      assert.ok(userA.familyId && userB.familyId)
      assert.notEqual(userA.familyId, userB.familyId)
      const loginAgain = await loginUser(base, userA.username, userA.password)
      assert.ok(loginAgain.token)
      userA.token = loginAgain.token
      const me = await request(base, 'GET', '/api/auth/me', { token: userA.token })
      assert.equal(me.status, 200)
      assert.equal(me.body.user.id, userA.userId)
      return `users=${userA.username},${userB.username} families=${userA.familyId}/${userB.familyId}`
    })

    await step('4. 家庭切换（A 加入 B：旧数据归档、新家庭只读 B 数据）', async () => {
      const heirloomA = [{ id: 1, title: 'A家旧物', category: 'story', content: 'A 的归档数据', author_name: 'A', created_at: '2026-12-18' }]
      const heirloomB = [{ id: 2, title: 'B家传家宝', category: 'story', content: 'B 的家庭数据', author_name: 'B', created_at: '2026-12-18' }]
      await putFamilyData(base, userA.token, 'heirlooms', heirloomA, userA.familyId)
      await putFamilyData(base, userB.token, 'heirlooms', heirloomB, userB.familyId)
      const join = await request(base, 'POST', '/api/family/join', {
        token: userA.token,
        body: { code: userB.family.inviteCode, confirmArchive: true }
      })
      assert.equal(join.status, 200, `join -> ${join.status} ${join.text}`)
      assert.equal(join.body.data.id, userB.familyId)
      const familyAfter = await request(base, 'GET', '/api/family', { token: userA.token })
      assert.equal(familyAfter.status, 200)
      assert.equal(familyAfter.body.data.id, userB.familyId)
      const dataAfter = await getFamilyData(base, userA.token, 'heirlooms')
      assert.equal(JSON.stringify(dataAfter.data).includes('B 的家庭数据'), true)
      assert.equal(JSON.stringify(dataAfter.data).includes('A 的归档数据'), false, '切换后不得读到旧家庭数据')
      const archives = await request(base, 'GET', '/api/family/archives', { token: userA.token })
      assert.equal(archives.status, 200)
      const list = archives.body?.archives || []
      assert.ok(list.some(a => a.fromFamilyId === userA.familyId && a.toFamilyId === userB.familyId && a.dataCount >= 1))
      currentFamilyId = userB.familyId
      return `A(${userA.familyId})→B(${userB.familyId}) 成功，归档记录 ${list.length} 条，数据隔离通过`
    })

    await step('5. 媒体上传、签名下载、备份与恢复', async () => {
      const form = new FormData()
      form.append('image', new Blob([PNG], { type: 'image/png' }), 'staging-photo.png')
      const uploaded = await request(base, 'POST', '/api/upload/image', { token: userA.token, form })
      assert.equal(uploaded.status, 200, `upload -> ${uploaded.status} ${uploaded.text}`)
      const data = uploaded.body.data
      const digest = sha256(PNG)
      assert.equal(data.sha256, digest)
      assert.equal(data.size, PNG.length)
      assert.equal(data.familyId, userB.familyId)
      const uploadPath = assertInside(root, path.join(state.paths.uploads, data.filename), 'uploaded file')
      assert.deepEqual(fs.readFileSync(uploadPath), PNG)

      const download = await request(base, 'GET', data.url, { raw: true })
      assert.equal(download.status, 200)
      assert.equal(download.headers.get('x-media-sha256'), digest)
      assert.deepEqual(download.buffer, PNG)

      const backup = await request(base, 'POST', '/api/upload/backup', { token: userA.token })
      assert.equal(backup.status, 200, `backup -> ${backup.status} ${backup.text}`)
      assert.equal(backup.body.data.ok, true)
      assert.equal(backup.body.data.summary.backedUp, 1)
      const backupPath = assertInside(root, path.join(state.paths.mediaArchive, String(userB.familyId), digest, data.filename), 'media backup')
      assert.deepEqual(fs.readFileSync(backupPath), PNG)

      // 仅删除 staging uploads 内被本次测试上传的源文件，验证缺失与恢复
      fs.unlinkSync(uploadPath)
      const missing = await request(base, 'GET', '/api/upload/integrity', { token: userA.token })
      assert.equal(missing.status, 200)
      assert.equal(missing.body.data.summary.missing, 1)
      const missingDownload = await request(base, 'GET', data.url, { raw: true })
      assert.equal(missingDownload.status, 404)

      const restore = await request(base, 'POST', '/api/upload/restore', { token: userA.token })
      assert.equal(restore.status, 200, `restore -> ${restore.status} ${restore.text}`)
      assert.equal(restore.body.data.ok, true)
      assert.equal(restore.body.data.summary.restored, 1)
      assert.deepEqual(fs.readFileSync(uploadPath), PNG)
      assert.deepEqual(fs.readFileSync(backupPath), PNG)
      const redownload = await request(base, 'GET', data.url, { raw: true })
      assert.equal(redownload.status, 200)
      assert.deepEqual(redownload.buffer, PNG)
      media = { filename: data.filename, sha256: digest, url: data.url }
      return `filename=${data.filename} sha256=${digest.slice(0, 12)}… backup+missing+restore 通过`
    })

    await step('6. 数据库重启恢复（停止→确认下线→重启→数据与媒体仍可用）', async () => {
      const before = await healthStaging(root)
      const oldPid = before.pid
      await stopStaging(root)
      running = false
      let down = false
      try { await healthStaging(root) } catch { down = true }
      assert.equal(down, true, '停止后健康检查必须失败')
      const restarted = await startStaging(root)
      running = true
      base = restarted.url
      assert.notEqual(restarted.pid, oldPid)
      const login = await loginUser(base, userA.username, userA.password)
      userA.token = login.token
      const data = await getFamilyData(base, userA.token, 'heirlooms')
      assert.equal(JSON.stringify(data.data).includes('B 的家庭数据'), true)
      const integrity = await request(base, 'GET', '/api/upload/integrity', { token: userA.token })
      assert.equal(integrity.status, 200)
      assert.equal(integrity.body.data.summary.integrityFailed, 0)
      assert.ok(integrity.body.data.summary.ok >= 1)
      const signed = await request(base, 'GET', `/api/upload/sign?names=${encodeURIComponent(media.filename)}`, { token: userA.token })
      assert.equal(signed.status, 200)
      const freshUrl = signed.body?.urls?.[media.filename]
      assert.ok(freshUrl, '重启后应能重新签发媒体 URL')
      const download = await request(base, 'GET', freshUrl, { raw: true })
      assert.equal(download.status, 200)
      assert.equal(sha256(download.buffer), media.sha256)
      return `pid ${oldPid}→${restarted.pid}，数据/媒体完整性通过，重新签发下载 SHA-256 一致`
    })

    await step('7. 发布版本升级演练（release v2 + 数据/媒体保留 + 新写入）', async () => {
      state = loadStagingState(root).state
      v1Id = state.activeRelease
      snapshotDir = copySnapshot(root, state, 'pre-upgrade')
      await stopStaging(root)
      running = false
      const v2 = prepareRelease(root, { label: 'upgrade-v2' })
      v2Id = v2.id
      assert.notEqual(v2Id, v1Id)
      const upgraded = await startStaging(root)
      running = true
      base = upgraded.url
      assert.equal(upgraded.releaseId, v2Id)
      const health = await healthStaging(root)
      assert.equal(health.health.status, 'ok')
      const login = await loginUser(base, userA.username, userA.password)
      userA.token = login.token
      const data = await getFamilyData(base, userA.token, 'heirlooms')
      assert.equal(JSON.stringify(data.data).includes('B 的家庭数据'), true)
      const integrity = await request(base, 'GET', '/api/upload/integrity', { token: userA.token })
      assert.equal(integrity.body.data.summary.integrityFailed, 0)
      await putFamilyData(base, userA.token, 'post_upgrade_marker', { marker: 'written-on-v2' }, currentFamilyId)
      const marker = await getFamilyData(base, userA.token, 'post_upgrade_marker')
      assert.equal(marker.data?.marker, 'written-on-v2')
      return `release ${v1Id} → ${v2Id}，既有数据/媒体保留，升级后写入成功，快照=${path.basename(snapshotDir)}`
    })

    await step('8. 应用回滚演练（切回 release v1，保留升级后数据仍可读取）', async () => {
      await stopStaging(root)
      running = false
      activateRelease(root, v1Id)
      const rolledBack = await startStaging(root)
      running = true
      base = rolledBack.url
      assert.equal(rolledBack.releaseId, v1Id)
      const login = await loginUser(base, userA.username, userA.password)
      userA.token = login.token
      const data = await getFamilyData(base, userA.token, 'heirlooms')
      assert.equal(JSON.stringify(data.data).includes('B 的家庭数据'), true)
      const marker = await getFamilyData(base, userA.token, 'post_upgrade_marker')
      assert.equal(marker.data?.marker, 'written-on-v2', '应用回滚后数据兼容仍可读取')
      const integrity = await request(base, 'GET', '/api/upload/integrity', { token: userA.token })
      assert.equal(integrity.body.data.summary.integrityFailed, 0)
      return `切回 release ${v1Id}，升级后数据与媒体仍可读取，健康检查通过`
    })

    await step('9. 快照回滚演练（恢复升级前数据库/uploads/media-archive 快照）', async () => {
      await stopStaging(root)
      running = false
      assertInside(root, snapshotDir, 'snapshot dir')
      restoreSnapshot(root, state, snapshotDir)
      activateRelease(root, v1Id)
      const restored = await startStaging(root)
      running = true
      base = restored.url
      assert.equal(restored.releaseId, v1Id)
      const login = await loginUser(base, userA.username, userA.password)
      userA.token = login.token
      const data = await getFamilyData(base, userA.token, 'heirlooms')
      assert.equal(JSON.stringify(data.data).includes('B 的家庭数据'), true)
      const marker = await getFamilyData(base, userA.token, 'post_upgrade_marker')
      assert.equal(marker.data, null, '快照回滚后升级后写入应回退')
      const integrity = await request(base, 'GET', '/api/upload/integrity', { token: userA.token })
      assert.equal(integrity.body.data.summary.integrityFailed, 0)
      const signed = await request(base, 'GET', `/api/upload/sign?names=${encodeURIComponent(media.filename)}`, { token: userA.token })
      const url = signed.body?.urls?.[media.filename]
      assert.ok(url)
      const download = await request(base, 'GET', url, { raw: true })
      assert.equal(download.status, 200)
      assert.equal(sha256(download.buffer), media.sha256)
      return `数据库/uploads/media-archive 快照恢复成功，回滚后数据与媒体一致，健康检查通过`
    })

    await step('10. 灾备恢复：主库损坏后从退出前备份恢复 → 强制撤销历史会话（真实进程）', async () => {
      const signedOld = await request(base, 'GET', `/api/upload/sign?names=${encodeURIComponent(media.filename)}`, { token: userA.token })
      assert.equal(signedOld.status, 200)
      const oldMediaUrl = signedOld.body?.urls?.[media.filename]
      assert.ok(oldMediaUrl, '恢复演练前应能签发媒体链接')
      const oldToken = userA.token
      const oldSid = JSON.parse(Buffer.from(oldToken.split('.')[1], 'base64url').toString('utf8')).sid
      const dbPath = assertInside(root, state.paths.database, 'database')
      const preLogoutBackup = assertInside(root, path.join(root, 'backup-pre-logout.sqlite'), 'pre-logout backup')
      fs.copyFileSync(dbPath, preLogoutBackup)

      const logout = await request(base, 'POST', '/api/auth/logout', { token: oldToken })
      assert.equal(logout.status, 200, `logout -> ${logout.status} ${logout.text}`)
      assert.equal(logout.body?.revoked, true)
      const oldMeBefore = await request(base, 'GET', '/api/auth/me', { token: oldToken })
      assert.equal(oldMeBefore.status, 401)
      const oldMediaBefore = await request(base, 'GET', oldMediaUrl, { raw: true })
      assert.equal(oldMediaBefore.status, 401)
      const oldMediaBeforeBody = JSON.parse(oldMediaBefore.buffer.toString('utf8'))
      assert.equal(oldMediaBeforeBody.reason, 'media-session-revoked')

      await stopStaging(root)
      running = false
      // 模拟灾备：主库损坏；.bak 设为“退出登录之前”的备份（其中旧会话仍有效）
      const backupBytes = fs.readFileSync(preLogoutBackup)
      const corrupt = Buffer.from(backupBytes)
      for (let i = 0; i < Math.min(128, corrupt.length); i += 1) corrupt[i] = 0xff
      fs.writeFileSync(dbPath, corrupt)
      fs.writeFileSync(`${dbPath}.bak`, backupBytes)

      const recovered = await startStaging(root)
      running = true
      base = recovered.url
      assert.equal(recovered.releaseId, v1Id)
      const oldMeAfter = await request(base, 'GET', '/api/auth/me', { token: oldToken })
      assert.equal(oldMeAfter.status, 401, '恢复后旧 JWT 必须 401')
      const oldMediaAfter = await request(base, 'GET', oldMediaUrl, { raw: true })
      assert.equal(oldMediaAfter.status, 401, '恢复后旧媒体 URL 必须 401')
      const oldMediaAfterBody = JSON.parse(oldMediaAfter.buffer.toString('utf8'))
      assert.equal(oldMediaAfterBody.reason, 'media-session-revoked')

      const login = await loginUser(base, userA.username, userA.password)
      userA.token = login.token
      const data = await getFamilyData(base, userA.token, 'heirlooms')
      assert.equal(JSON.stringify(data.data).includes('B 的家庭数据'), true, '恢复后家庭数据应完整')
      const integrity = await request(base, 'GET', '/api/upload/integrity', { token: userA.token })
      assert.equal(integrity.status, 200)
      assert.equal(integrity.body.data.summary.integrityFailed, 0)
      assert.ok(integrity.body.data.summary.ok >= 1, '恢复后媒体记录应完整')
      const signedNew = await request(base, 'GET', `/api/upload/sign?names=${encodeURIComponent(media.filename)}`, { token: userA.token })
      assert.equal(signedNew.status, 200)
      const newUrl = signedNew.body?.urls?.[media.filename]
      assert.ok(newUrl, '恢复后重新登录应能重新签发媒体链接')
      const download = await request(base, 'GET', newUrl, { raw: true })
      assert.equal(download.status, 200)
      assert.equal(sha256(download.buffer), media.sha256)

      const log = fs.readFileSync(state.logFile, 'utf8')
      assert.ok(log.includes('"event":"database_recovered"'), '应记录数据库恢复审计事件')
      assert.ok(log.includes('"event":"recovery_sessions_revoked"'), '应记录恢复后会话撤销审计事件')
      assert.ok(log.includes('"reason":"database-backup-recovery"'))
      assert.ok(log.includes('"revokedSessions":'))
      assert.ok(log.includes('"markerCleared":true'), '标记清理（unlink + 父目录 fsync）成功后应记录 markerCleared:true')
      for (const [label, secret] of [['旧 JWT', oldToken], ['旧 sid', oldSid], ['用户密码', USER_PASSWORD], ['旧媒体 URL', oldMediaUrl]]) {
        assert.equal(log.includes(secret), false, `审计日志不得包含${label}`)
      }
      assert.equal(log.includes('s='), false, '审计日志不得包含媒体签名参数')
      assert.equal(fs.existsSync(`${dbPath}.recovery-pending`), false, '撤销成功落盘后应清理恢复待处理标记')
      assert.ok(fs.readdirSync(path.dirname(dbPath)).some(name => name.includes('.corrupt-')), '应保留损坏主库证据')
      assert.equal(fs.existsSync(`${dbPath}.bak`), true, '已有备份不得被删除')
      return `主库损坏 → 从退出前备份恢复：旧 JWT/旧媒体链接 401，强制撤销日志已记录，数据/媒体完整，重新登录与媒体下载可用`
    })

    await step('11. 停止与精确清理（仅本次创建的临时目录）', async () => {
      await stopStaging(root)
      running = false
      const decoy = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-staging-dir-'))
      let decoyRejected = false
      try { await cleanStaging(decoy) } catch { decoyRejected = true }
      assert.equal(decoyRejected, true, '无 staging 标记的临时目录必须被拒绝清理')
      assert.equal(fs.existsSync(decoy), true, '被拒绝的目录不得被删除')
      fs.rmSync(decoy, { recursive: true, force: true })
      const cleanedInfo = await cleanStaging(root)
      assert.equal(cleanedInfo.cleaned, true)
      assert.equal(fs.existsSync(root), false)
      cleaned = true
      return '非 staging 临时目录拒绝且未删除；本次 staging root 已停止并清理（目录已不存在）'
    })

    console.log(`STAGING_ACCEPTANCE_RESULT=${JSON.stringify({ ok: true, steps: results, durationMs: Date.now() - startedAt })}`)
  } catch (error) {
    console.log(`STAGING_ACCEPTANCE_RESULT=${JSON.stringify({ ok: false, error: error?.message || String(error), root, steps: results, durationMs: Date.now() - startedAt })}`)
    process.exitCode = 1
  } finally {
    if (running && root) {
      try { await stopStaging(root) } catch { /* ignore cleanup error */ }
    }
    if (root && !cleaned && fs.existsSync(root)) {
      try { await cleanStaging(root) } catch (error) { console.error(`cleanup warning: ${error?.message || error}`) }
    }
  }
}

main().catch(error => {
  console.error(`STAGING_ACCEPTANCE_FATAL: ${error?.message || error}`)
  process.exit(1)
})
