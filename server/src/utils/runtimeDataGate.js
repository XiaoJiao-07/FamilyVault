/**
 * 服务进程启动期数据权限门禁（第三十二阶段纵深防御）。
 *
 * 背景：数据目录权限只读检查原本仅在 docker-entrypoint.sh 中调用。
 * 若攻击者/误操作通过 `docker run --entrypoint node --user 0:0 <image> server/src/app.js`
 * 覆盖入口脚本，服务会跳过 UID/GID 与数据目录权限检查直接启动。
 * Dockerfile 在运行镜像中设置 FAMILYVAULT_ENFORCE_DATA_GATE=1 后，startServer() 会在
 * 监听端口前再次执行与入口脚本相同的校验；以 root、错误 UID/GID 或数据目录权限不满足时拒绝启动。
 * 非镜像部署（开发/测试/Staging）未设置该变量时保持跳过，不影响既有行为；
 * 仅在门禁启用时才动态加载 scripts/docker-permission-check.mjs（Staging 独立发布目录不含 scripts/）。
 */

export const RUNTIME_DATA_GATE_ENV = 'FAMILYVAULT_ENFORCE_DATA_GATE'
const PERMISSION_MODULE = '../../../scripts/docker-permission-check.mjs'

import { getDatabasePath } from '../config/paths.js'
import { preflightInstanceLockEnvironment } from './singleInstanceLock.js'

function envInt(env, name, fallback) {
  const raw = String(env[name] || '').trim()
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

export function isRuntimeDataGateEnabled(env = process.env) {
  return String(env[RUNTIME_DATA_GATE_ENV] || '').trim() === '1'
}

/**
 * 执行启动期数据权限门禁。未启用时返回 { ok:true, skipped:true }（不加载校验模块）。
 * 可注入 env / fsImpl / processUid / processGid 以便单元测试覆盖 root、错误身份与错误权限。
 */
export async function enforceRuntimeDataGate({
  env = process.env,
  fsImpl,
  processUid = typeof process.getuid === 'function' ? process.getuid() : null,
  processGid = typeof process.getgid === 'function' ? process.getgid() : null
} = {}) {
  if (!isRuntimeDataGateEnabled(env)) {
    return { ok: true, skipped: true, code: null, failures: [], checked: 0 }
  }
  const mod = await import(PERMISSION_MODULE)
  const expectedUid = envInt(env, 'FAMILYVAULT_UID', mod.DEFAULT_UID)
  const expectedGid = envInt(env, 'FAMILYVAULT_GID', mod.DEFAULT_GID)
  const result = mod.validateDataPermissions({
    databasePath: env.DATABASE_PATH || '/app/data/database.sqlite',
    uploadDir: env.UPLOAD_DIR || '/app/data/uploads',
    mediaBackupDir: env.MEDIA_BACKUP_DIR || '/app/data/media-archive',
    expectedUid,
    expectedGid,
    processUid,
    processGid,
    ...(fsImpl ? { fsImpl } : {})
  })
  return { ...result, skipped: false }
}

/**
 * 第四十六阶段：数据库初始化前的单实例互斥预检（不创建锁）。
 * - 校验数据目录文件系统：Linux 上 /proc/mounts 显示 NFS/SMB/CIFS/Ceph/FUSE 等共享/网络文件系统时明确拒绝启动；
 * - 校验现有锁路径安全性：锁路径被替换为文件/符号链接、owner.json 缺失/损坏/权限异常时拒绝启动；
 * - 拒绝不存在的关闭开关 FAMILYVAULT_DISABLE_INSTANCE_LOCK=1。
 * 真正的原子加锁在 models/database.js → acquireInstanceLock() 中完成（初始化前）。
 */
export function preflightSingleInstanceEnvironment({
  env = process.env,
  fsImpl,
  platform,
  filesystemProbe,
  databasePath
} = {}) {
  const dbPath = databasePath || getDatabasePath()
  return preflightInstanceLockEnvironment({
    databasePath: dbPath,
    env,
    ...(fsImpl ? { fsImpl } : {}),
    ...(platform ? { platform } : {}),
    ...(filesystemProbe ? { filesystemProbe } : {})
  })
}
