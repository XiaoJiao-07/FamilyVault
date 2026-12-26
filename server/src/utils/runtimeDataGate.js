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
