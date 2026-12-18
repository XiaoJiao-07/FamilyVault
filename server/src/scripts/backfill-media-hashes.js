#!/usr/bin/env node
/**
 * 显式维护任务：安全回填历史媒体记录 SHA-256。
 *
 * 用法（仓库根目录或 server 目录均可）：
 *   node server/src/scripts/backfill-media-hashes.js
 *
 * 读取 DATABASE_PATH / UPLOAD_DIR 环境变量（相对路径按 server/ 解析）。
 * 仅只读历史媒体文件并计算哈希；绝不删除、移动或覆盖任何媒体文件。
 * 退出码：0 全部成功（或无需回填）；2 存在无法回填的记录；3 持久化/IO 失败。
 */

import { getDatabase, autoSave } from '../models/database.js'
import { applySchema } from '../models/schema.js'
import { backfillHistoricalMediaHashes } from '../services/mediaHashMigration.js'

try {
  const db = await getDatabase()
  applySchema(db)
  const report = backfillHistoricalMediaHashes(db, {
    save: () => autoSave()
  })
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) {
    process.exitCode = report.status === 503 ? 3 : 2
  }
} catch (error) {
  console.error('历史媒体 SHA-256 回填维护任务失败:', error?.message || error)
  process.exitCode = 1
}
