import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** 服务端根目录（仓库内 server/） */
export const SERVER_ROOT = path.resolve(__dirname, '../..')
/** 仓库根目录 */
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..')

/**
 * `.env.example` / 部署环境变量中的相对路径按 server/ 目录解析：
 * 例如 DATABASE_PATH=../data/database.sqlite → <repo>/data/database.sqlite
 */
export function resolveServerPath(configuredPath) {
  return path.isAbsolute(configuredPath)
    ? configuredPath
    : path.resolve(SERVER_ROOT, configuredPath)
}

export function getDatabasePath() {
  const raw = String(process.env.DATABASE_PATH || '').trim()
  return raw ? resolveServerPath(raw) : path.join(REPO_ROOT, 'data', 'database.sqlite')
}

export function getUploadDir() {
  const raw = String(process.env.UPLOAD_DIR || '').trim()
  return raw ? resolveServerPath(raw) : path.join(REPO_ROOT, 'data', 'uploads')
}
