#!/usr/bin/env node
/**
 * FamilyVault 容器数据权限门禁（第二十八阶段）
 *
 * 由 docker-entrypoint.sh 在启动服务端前调用。只检查、不修改任何文件；
 * 权限不满足时以明确错误码退出，绝不静默降级为 root 或递归 chown。
 *
 * 可在宿主机直接用 node scripts/docker-permission-check.mjs 运行（用于本地诊断）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_UID = 10001
export const DEFAULT_GID = 10001
export const PERMISSION_ERROR_CODE = 'FAMILYVAULT_DATA_PERMISSION'
export const ROOT_ERROR_CODE = 'FAMILYVAULT_RUN_AS_ROOT'
export const IDENTITY_ERROR_CODE = 'FAMILYVAULT_IDENTITY_MISMATCH'

function envInt(name, fallback) {
  const raw = String(process.env[name] || '').trim()
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

function modeString(mode) {
  return `0o${(mode & 0o7777).toString(8).padStart(4, '0')}`
}

/**
 * 纯函数：根据 lstat 结果与期望 UID/GID 生成权限失败列表。
 * 导出的目的是让单元测试可以注入伪 stat，覆盖 root-owned 卷与只读卷场景。
 */
export function permissionFailuresForStats(entries, expectedUid, expectedGid) {
  const failures = []
  for (const entry of entries) {
    const { path: targetPath, stat, isDir } = entry
    if (!stat) {
      failures.push({ path: targetPath, reason: 'missing' })
      continue
    }
    if (stat.isSymbolicLink()) {
      failures.push({ path: targetPath, reason: 'symlink', expected: 'real-path' })
      continue
    }
    if (isDir && !stat.isDirectory()) {
      failures.push({ path: targetPath, reason: 'not-directory' })
      continue
    }
    if (!isDir && !stat.isFile()) {
      failures.push({ path: targetPath, reason: 'not-regular-file' })
      continue
    }
    if (stat.uid !== expectedUid || stat.gid !== expectedGid) {
      failures.push({
        path: targetPath,
        reason: 'ownership',
        expected: `${expectedUid}:${expectedGid}`,
        actual: `${stat.uid}:${stat.gid}`
      })
    }
    const requiredBits = isDir ? 0o700 : 0o600
    if ((stat.mode & requiredBits) !== requiredBits) {
      failures.push({
        path: targetPath,
        reason: 'mode',
        expected: isDir ? '至少 0o700（属主 rwx）' : '至少 0o600（属主 rw）',
        actual: modeString(stat.mode)
      })
    }
  }
  return failures
}

function walkRegularFiles(root, fsImpl) {
  const entries = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    const children = fsImpl.readdirSync(dir, { withFileTypes: false })
    for (const name of children) {
      const full = path.join(dir, name)
      const stat = fsImpl.lstatSync(full)
      if (stat.isSymbolicLink()) {
        entries.push({ path: full, stat, isDir: false })
      } else if (stat.isDirectory()) {
        entries.push({ path: full, stat, isDir: true })
        stack.push(full)
      } else {
        entries.push({ path: full, stat, isDir: false })
      }
    }
  }
  return entries
}

/**
 * 检查数据路径。返回 { ok, uid, gid, failures, checked }，不抛异常。
 */
export function validateDataPermissions({
  databasePath,
  uploadDir,
  mediaBackupDir,
  expectedUid = DEFAULT_UID,
  expectedGid = DEFAULT_GID,
  processUid = typeof process.getuid === 'function' ? process.getuid() : null,
  processGid = typeof process.getgid === 'function' ? process.getgid() : null,
  fsImpl = fs
} = {}) {
  const dataRoot = path.dirname(databasePath)
  const requiredDirs = [dataRoot, uploadDir, mediaBackupDir]

  if (processUid === 0) {
    return {
      ok: false,
      code: ROOT_ERROR_CODE,
      uid: processUid,
      gid: processGid,
      failures: [{ path: '<process>', reason: 'running-as-root', expected: expectedUid, actual: processUid }],
      checked: 0
    }
  }

  // 第二十九阶段：显式校验服务进程 UID/GID 与预期身份一致，不依赖目录属主间接推断。
  if (processUid !== expectedUid || processGid !== expectedGid) {
    return {
      ok: false,
      code: IDENTITY_ERROR_CODE,
      uid: processUid,
      gid: processGid,
      failures: [{
        path: '<process>',
        reason: 'identity-mismatch',
        expected: `${expectedUid}:${expectedGid}`,
        actual: `${processUid}:${processGid}`
      }],
      checked: 0
    }
  }

  const entries = []
  for (const dir of requiredDirs) {
    let stat = null
    try { stat = fsImpl.lstatSync(dir) } catch { /* missing 由 failures 报告 */ }
    entries.push({ path: dir, stat, isDir: true })
  }
  let dbStat = null
  try { dbStat = fsImpl.lstatSync(databasePath) } catch { /* 首次启动时允许数据库文件不存在 */ }
  if (dbStat) entries.push({ path: databasePath, stat: dbStat, isDir: false })

  // 递归检查整个数据根（含 uploads、media-archive 与迁移标记文件），
  // 确保容器内数据库和媒体文件没有被意外改变所有权。
  try {
    entries.push(...walkRegularFiles(dataRoot, fsImpl))
  } catch (error) {
    return {
      ok: false,
      code: PERMISSION_ERROR_CODE,
      uid: processUid,
      gid: processGid,
      failures: [{ path: dataRoot, reason: 'inspect-failed', error: error.code || error.message }],
      checked: entries.length
    }
  }

  // 同一路径可能被 requiredDirs 与 walk 各记录一次，按 path 去重保留首次。
  const seen = new Set()
  const unique = entries.filter(e => {
    if (seen.has(e.path)) return false
    seen.add(e.path)
    return true
  })

  let accessFailure = null
  for (const dir of requiredDirs) {
    try {
      fsImpl.accessSync(dir, fsImpl.constants.W_OK | fsImpl.constants.R_OK | fsImpl.constants.X_OK)
    } catch (error) {
      accessFailure = { path: dir, reason: 'not-writable', error: error.code || error.message }
      break
    }
  }

  const failures = permissionFailuresForStats(unique, expectedUid, expectedGid)
  if (accessFailure) failures.unshift(accessFailure)
  return {
    ok: failures.length === 0,
    code: failures.length ? PERMISSION_ERROR_CODE : null,
    uid: processUid,
    gid: processGid,
    failures,
    checked: unique.length,
    paths: requiredDirs
  }
}

function main() {
  const expectedUid = envInt('FAMILYVAULT_UID', DEFAULT_UID)
  const expectedGid = envInt('FAMILYVAULT_GID', DEFAULT_GID)
  const result = validateDataPermissions({
    databasePath: process.env.DATABASE_PATH || '/app/data/database.sqlite',
    uploadDir: process.env.UPLOAD_DIR || '/app/data/uploads',
    mediaBackupDir: process.env.MEDIA_BACKUP_DIR || '/app/data/media-archive',
    expectedUid,
    expectedGid
  })
  if (!result.ok) {
    console.error(JSON.stringify({
      code: result.code,
      message: '容器服务身份或数据目录权限不满足非 root 运行要求；服务拒绝启动，不会降级为 root，也不会自动递归 chown。',
      uid: result.uid,
      gid: result.gid,
      expected: `${expectedUid}:${expectedGid}`,
      failures: result.failures,
      migration: '停止容器后在宿主执行显式迁移：docker run --rm --user root -v <volume>:/app/data -v <backup-volume>:/backup <image> node scripts/docker-volume-migrate.mjs --data-dir /app/data --backup-dir /backup --expected-uid 10001 --expected-gid 10001 --yes'
    }))
    process.exit(1)
  }
  console.log(JSON.stringify({
    ok: true,
    code: null,
    uid: result.uid,
    gid: result.gid,
    expected: `${expectedUid}:${expectedGid}`,
    checked: result.checked,
    paths: result.paths
  }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
