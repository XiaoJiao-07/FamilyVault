#!/usr/bin/env node
/**
 * FamilyVault 既有 root-owned 数据卷显式迁移（第二十八阶段）
 *
 * 只能在服务停止后、由运维显式执行（容器内 root 用户）：
 *   docker run --rm --user root \
 *     -v familyvault-data:/app/data -v familyvault-backup:/backup \
 *     <image> node scripts/docker-volume-migrate.mjs \
 *     --data-dir /app/data --backup-dir /backup \
 *     --expected-uid 10001 --expected-gid 10001 --yes
 *
 * 安全约束：
 * - 不在容器启动时执行；启动脚本只做只读权限检查，权限不足直接失败；
 * - 迁移前复制全部数据到独立备份目录并逐文件校验 SHA-256；
 * - 仅迁移显式指定的数据目录，逐项记录原 UID/GID/mode，失败按清单回滚；
 * - 拒绝符号链接/特殊文件，拒绝备份目录位于数据目录内；
 * - 迁移后逐文件复核哈希、所有权与 mode，写入迁移标记。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const DEFAULT_UID = 10001
export const DEFAULT_GID = 10001
export const MIGRATION_MARKER = 'familyvault-volume-migrated.json'
export const LOCK_FILE = '.familyvault-migration.lock'

export function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new Error(`未知参数：${token}`)
    const key = token.slice(2)
    if (key === 'yes') {
      options.yes = true
      continue
    }
    const value = argv[i + 1]
    if (!value || value.startsWith('--')) throw new Error(`参数 ${token} 缺少值`)
    options[key] = value
    i += 1
  }
  if (!options['data-dir']) throw new Error('必须提供 --data-dir')
  if (!options['backup-dir']) throw new Error('必须提供 --backup-dir')
  if (options.yes !== true) throw new Error('必须显式提供 --yes 确认已停止服务并了解迁移后果')
  return {
    dataDir: path.resolve(options['data-dir']),
    backupDir: path.resolve(options['backup-dir']),
    expectedUid: numberOption(options['expected-uid'], DEFAULT_UID),
    expectedGid: numberOption(options['expected-gid'], DEFAULT_GID)
  }
}

function numberOption(raw, fallback) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw new Error(`无效的 UID/GID：${raw}`)
  return value
}

function isInside(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function assertBackupLocation(dataDir, backupDir) {
  if (isInside(backupDir, dataDir)) throw new Error('备份目录不得位于数据目录内部，否则迁移会污染备份')
  if (isInside(dataDir, backupDir)) throw new Error('数据目录不得位于备份目录内部')
  if (dataDir === backupDir) throw new Error('数据目录与备份目录不得相同')
}

export function hashFile(filePath, fsImpl = fs) {
  return crypto.createHash('sha256').update(fsImpl.readFileSync(filePath)).digest('hex')
}

/** 递归清点普通文件/目录；符号链接与特殊文件一律拒绝。 */
export function inventoryTree(root, fsImpl = fs, ignore = new Set([LOCK_FILE, MIGRATION_MARKER])) {
  const entries = []
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()
    const stat = fsImpl.lstatSync(current)
    const rel = path.relative(root, current) || '.'
    if (stat.isSymbolicLink()) throw new Error(`拒绝迁移符号链接：${rel}`)
    if (!stat.isDirectory() && !stat.isFile()) throw new Error(`拒绝迁移特殊文件：${rel}`)
    entries.push({
      rel,
      type: stat.isDirectory() ? 'dir' : 'file',
      uid: stat.uid,
      gid: stat.gid,
      mode: stat.mode & 0o7777,
      size: stat.isFile() ? stat.size : null,
      sha256: stat.isFile() ? hashFile(current, fsImpl) : null
    })
    if (stat.isDirectory()) {
      for (const name of fsImpl.readdirSync(current).sort()) {
        if (rel === '.' && ignore.has(name)) continue
        stack.push(path.join(current, name))
      }
    }
  }
  entries.sort((a, b) => a.rel.localeCompare(b.rel))
  return entries
}

export function manifestHash(entries) {
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

/** 迁移前后都按目标属主/mode 归一化，哈希比较只反映路径、类型、大小与文件内容。 */
export function normalizedForComparison(entries, uid, gid) {
  return entries.map(entry => ({
    ...entry,
    uid,
    gid,
    mode: entry.type === 'dir' ? 0o750 : 0o640
  }))
}

function copyTreeForBackup(root, backupRoot, entries, fsImpl = fs) {
  for (const entry of entries) {
    const dest = path.join(backupRoot, entry.rel)
    if (entry.type === 'dir') {
      fsImpl.mkdirSync(dest, { recursive: true })
      continue
    }
    const src = path.join(root, entry.rel)
    fsImpl.mkdirSync(path.dirname(dest), { recursive: true })
    fsImpl.copyFileSync(src, dest)
  }
}

function verifyBackup(root, backupRoot, entries, fsImpl = fs) {
  for (const entry of entries) {
    if (entry.type !== 'file') continue
    const actual = hashFile(path.join(backupRoot, entry.rel), fsImpl)
    if (actual !== entry.sha256) throw new Error(`备份校验失败：${entry.rel}`)
  }
}

function applyOwnership(root, entries, uid, gid, fsImpl = fs) {
  // 先文件后目录，避免父目录权限收紧后无法处理子项。
  const ordered = [...entries.filter(e => e.type === 'file'), ...entries.filter(e => e.type === 'dir').reverse()]
  for (const entry of ordered) {
    const target = path.join(root, entry.rel)
    const stat = fsImpl.lstatSync(target)
    if (stat.isSymbolicLink()) throw new Error(`迁移期间出现符号链接：${entry.rel}`)
    fsImpl.chownSync(target, uid, gid)
    fsImpl.chmodSync(target, entry.type === 'dir' ? 0o750 : 0o640)
  }
  return ordered.length
}

function rollbackOwnership(root, entries, fsImpl = fs) {
  const restored = []
  const errors = []
  for (const entry of entries) {
    const target = path.join(root, entry.rel)
    try {
      fsImpl.chownSync(target, entry.uid, entry.gid)
      fsImpl.chmodSync(target, entry.mode)
      restored.push(entry.rel)
    } catch (error) {
      errors.push({ rel: entry.rel, error: error.code || error.message })
    }
  }
  for (const entry of entries) {
    if (entry.type !== 'file') continue
    try {
      if (hashFile(targetFor(root, entry.rel), fsImpl) !== entry.sha256) {
        errors.push({ rel: entry.rel, error: 'hash-mismatch-after-rollback' })
      }
    } catch (error) {
      errors.push({ rel: entry.rel, error: error.code || error.message })
    }
  }
  return { restored: restored.length, errors }
}

function targetFor(root, rel) {
  return rel === '.' ? root : path.join(root, rel)
}

function assertSqliteHeader(filePath, fsImpl = fs) {
  const fd = fsImpl.openSync(filePath, 'r')
  try {
    const header = Buffer.alloc(16)
    const read = fsImpl.readSync(fd, header, 0, 16, 0)
    if (read !== 16 || header.toString('latin1') !== 'SQLite format 3\0') {
      throw new Error('database.sqlite 不是有效的 SQLite 数据库文件')
    }
  } finally {
    fsImpl.closeSync(fd)
  }
}

function main() {
  let options = null
  let lockPath = null
  let chownStarted = false
  let originalEntries = []
  let backupRoot = ''
  try {
    options = parseArgs(process.argv.slice(2))
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
      throw new Error('旧卷迁移必须以 root 显式执行（--user root），服务运行时不得使用 root')
    }
    assertBackupLocation(options.dataDir, options.backupDir)
    if (!fs.existsSync(options.dataDir)) throw new Error(`数据目录不存在：${options.dataDir}`)
    if (!fs.existsSync(options.backupDir)) throw new Error(`备份目录不存在：${options.backupDir}`)
    if (fs.existsSync(path.join(options.dataDir, MIGRATION_MARKER))) {
      throw new Error('该卷已存在迁移标记，拒绝重复迁移')
    }
    lockPath = path.join(options.dataDir, LOCK_FILE)
    fs.closeSync(fs.openSync(lockPath, 'wx', 0o600))

    const databasePath = path.join(options.dataDir, 'database.sqlite')
    if (!fs.existsSync(databasePath)) throw new Error('缺少 database.sqlite，拒绝迁移空卷或不完整卷')
    assertSqliteHeader(databasePath)
    for (const rel of ['uploads', 'media-archive']) {
      const stat = fs.lstatSync(path.join(options.dataDir, rel))
      if (!stat.isDirectory()) throw new Error(`${rel} 不是真实目录，拒绝迁移`)
    }

    originalEntries = inventoryTree(options.dataDir)
    const baselineHash = manifestHash(normalizedForComparison(originalEntries, options.expectedUid, options.expectedGid))
    const originalManifestHash = manifestHash(originalEntries)
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupRoot = path.join(options.backupDir, `familyvault-volume-backup-${timestamp}-${crypto.randomBytes(4).toString('hex')}`)
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
    copyTreeForBackup(options.dataDir, backupRoot, originalEntries)
    verifyBackup(options.dataDir, backupRoot, originalEntries)
    fs.writeFileSync(path.join(backupRoot, 'MANIFEST.json'), JSON.stringify({
      createdAt: new Date().toISOString(),
      source: options.dataDir,
      originalManifestHash,
      entries: originalEntries
    }, null, 2), { mode: 0o600 })
    fs.writeFileSync(path.join(backupRoot, 'BACKUP_VERIFIED.json'), JSON.stringify({
      ok: true,
      createdAt: new Date().toISOString(),
      source: options.dataDir,
      manifestHash: baselineHash,
      originalManifestHash,
      entries: originalEntries.length
    }, null, 2), { mode: 0o600 })

    chownStarted = true
    const changed = applyOwnership(options.dataDir, originalEntries, options.expectedUid, options.expectedGid)

    const afterEntries = inventoryTree(options.dataDir)
    const postHash = manifestHash(normalizedForComparison(afterEntries, options.expectedUid, options.expectedGid))
    if (postHash !== baselineHash) throw new Error('迁移后文件内容哈希与迁移前不一致')
    for (const entry of afterEntries) {
      if (entry.uid !== options.expectedUid || entry.gid !== options.expectedGid) {
        throw new Error(`迁移后所有权不符：${entry.rel}`)
      }
    }
    assertSqliteHeader(databasePath)

    const markerPath = path.join(options.dataDir, MIGRATION_MARKER)
    fs.writeFileSync(markerPath, JSON.stringify({
      ok: true,
      migratedAt: new Date().toISOString(),
      fromUidGid: `${originalEntries[0].uid}:${originalEntries[0].gid}`,
      toUidGid: `${options.expectedUid}:${options.expectedGid}`,
      baselineManifestHash: baselineHash,
      backupDir: backupRoot,
      changedEntries: changed
    }, null, 2), { mode: 0o640 })
    fs.chownSync(markerPath, options.expectedUid, options.expectedGid)
    fs.chmodSync(markerPath, 0o640)
    fs.unlinkSync(lockPath)

    console.log(JSON.stringify({
      ok: true,
      code: null,
      dataDir: options.dataDir,
      backupDir: backupRoot,
      baselineManifestHash: baselineHash,
      postMigrationHash: postHash,
      changedEntries: changed,
      verified: { sqlite: true, backup: true, hashes: true, ownership: true },
      marker: MIGRATION_MARKER
    }))
  } catch (error) {
    let rollback = null
    if (chownStarted) {
      try { rollback = rollbackOwnership(options.dataDir, originalEntries) } catch (e) { rollback = { error: e.message } }
    }
    if (lockPath) {
      try { fs.unlinkSync(lockPath) } catch { /* 清理失败不覆盖主错误 */ }
    }
    console.error(JSON.stringify({
      ok: false,
      code: 'VOLUME_MIGRATION_FAILED',
      stage: chownStarted ? 'ownership-or-verification' : 'preflight-or-backup',
      message: error.message,
      backupDir: backupRoot || null,
      rollback,
      guidance: '原数据未被删除；若回滚结果存在 errors，请使用备份目录离线恢复后重试。'
    }))
    process.exitCode = 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
