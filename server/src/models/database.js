import initSqlJs from 'sql.js'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import bcrypt from 'bcryptjs'
import { applySchema } from './schema.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const dbPath = path.join(__dirname, '../../../data/database.sqlite')

let db = null
let SQL = null

export async function getDatabase() {
  if (!db) {
    if (!SQL) {
      SQL = await initSqlJs()
    }

    // 如果数据库文件存在，加载它
    if (fs.existsSync(dbPath)) {
      const fileBuffer = fs.readFileSync(dbPath)
      db = new SQL.Database(fileBuffer)
    } else {
      db = new SQL.Database()
    }

    // 【第二阶段修复】显式启用外键约束。
    // sql.js 默认 PRAGMA foreign_keys = OFF，导致所有 FOREIGN KEY 声明形同虚设：
    // 删除 family 时不会级联/阻断孤儿数据，引用完整性无法保证。
    // 外键必须在每次打开连接后设置（PRAGMA 不随库文件持久化）。
    db.run('PRAGMA foreign_keys = ON')

    // 确保 data 目录存在
    const dataDir = path.dirname(dbPath)
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true })
    }
  }
  return db
}

/** 内存数据库：供事务/外键回归测试使用，不落盘、不触碰生产数据 */
export async function createMemoryDatabase() {
  if (!SQL) SQL = await initSqlJs()
  const database = new SQL.Database()
  database.run('PRAGMA foreign_keys = ON')
  applySchema(database)
  return database
}

// 保存数据库到文件
function saveDatabase() {
  if (db) {
    const data = db.export()
    const buffer = Buffer.from(data)
    fs.writeFileSync(dbPath, buffer)
  }
}

export async function initDatabase() {
  const database = await getDatabase()

  // 创建表
  applySchema(database)

  // 种子数据：保证全新部署也能立即注册/登录，避免「没有邀请码也没有管理员」的死锁
  await seedInitialData(database)

  // 保证每个用户都有归属家庭（兼容早期只有账号、没有家庭的数据）
  await ensureFamilies(database)

  // 保存数据库
  saveDatabase()

  console.log('✅ Database initialized successfully')
}

function countRows(database, sql) {
  const result = database.exec(sql)
  return result.length ? result[0].values[0][0] : 0
}

function createSeedCode(database, createdBy) {
  const code = (process.env.INITIAL_INVITATION_CODE || 'FAMILY2026').toUpperCase()
  const exists = countRows(
    database,
    `SELECT COUNT(*) FROM invitation_codes WHERE code = '${code.replace(/'/g, "''")}'`
  )
  if (exists) return code

  database.run(
    `INSERT INTO invitation_codes (code, created_by, max_uses, current_uses, expires_at, is_active)
     VALUES (?, ?, ?, 0, NULL, 1)`,
    [code, createdBy, 50]
  )
  return code
}

/**
 * 种子数据：全新部署时创建管理员账号 + 初始邀请码，
 * 避免「没有邀请码 → 无法注册 → 无法登录 → 无法生成邀请码」的死锁。
 */
async function seedInitialData(database) {
  const userCount = countRows(database, 'SELECT COUNT(*) FROM users')
  const adminUsername = process.env.ADMIN_USERNAME || 'admin'
  // 安全：不提供默认密码。未配置时随机生成，避免真实密码泄露在代码里
  const adminPassword = process.env.ADMIN_PASSWORD || `Fv-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`

  if (userCount > 0) {
    // 已有用户但没有可用邀请码时，补一个，否则新成员无法加入
    const activeCodes = countRows(
      database,
      'SELECT COUNT(*) FROM invitation_codes WHERE is_active = 1 AND (expires_at IS NULL OR expires_at > datetime("now"))'
    )
    if (activeCodes === 0) {
      const code = createSeedCode(database, 1)
      saveDatabase()
      console.log(`🎟️  已补充初始邀请码：${code}`)
    }
    return
  }

  const passwordHash = await bcrypt.hash(adminPassword, 10)
  database.run(
    'INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)',
    [adminUsername, '家族管理员', passwordHash, 'admin']
  )
  const code = createSeedCode(database, 1)

  console.log('')
  console.log('┌──────────────────────────────────────────────┐')
  console.log('│  首次部署已完成，已创建初始管理员账号        │')
  console.log('└──────────────────────────────────────────────┘')
  console.log(`   用户名：${adminUsername}`)
  console.log(`   密  码：${adminPassword}`)
  console.log(`   邀请码：${code}（可在注册页直接使用）`)
  console.log('   ⚠️  生产环境请通过 ADMIN_USERNAME / ADMIN_PASSWORD 覆盖默认值')
  console.log('')
}

const FAMILY_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function generateFamilyCode(length = 8) {
  let code = ''
  for (let i = 0; i < length; i += 1) {
    code += FAMILY_CODE_CHARS[Math.floor(Math.random() * FAMILY_CODE_CHARS.length)]
  }
  return code
}

/** 生成一个库内唯一的家庭邀请码 */
function uniqueFamilyCode(database) {
  for (let i = 0; i < 10; i += 1) {
    const code = generateFamilyCode()
    const exists = countRows(
      database,
      `SELECT COUNT(*) FROM families WHERE invite_code = '${code}'`
    )
    if (!exists) return code
  }
  throw new Error('无法生成唯一的家庭邀请码')
}

/**
 * 为用户创建家庭并设为 owner。
 * 已经是成员的用户直接跳过，保证幂等。
 */
export function createFamilyForUser(database, user, familyName) {
  const existing = countRows(
    database,
    `SELECT COUNT(*) FROM family_memberships WHERE user_id = ${Number(user.id)}`
  )
  if (existing) return null

  const name = (familyName || `${user.display_name || user.username}的家`).slice(0, 30)
  const code = uniqueFamilyCode(database)

  database.run(
    'INSERT INTO families (name, invite_code, created_by) VALUES (?, ?, ?)',
    [name, code, user.id]
  )
  const familyId = database.exec('SELECT last_insert_rowid() AS id')[0].values[0][0]

  database.run(
    "INSERT INTO family_memberships (family_id, user_id, role) VALUES (?, ?, 'owner')",
    [familyId, user.id]
  )

  return { id: familyId, name, inviteCode: code }
}

/** 确保所有用户都有家庭（早期账号迁移） */
async function ensureFamilies(database) {
  const result = database.exec(`
    SELECT u.id, u.username, u.display_name
    FROM users u
    LEFT JOIN family_memberships m ON m.user_id = u.id
    WHERE m.id IS NULL
  `)

  if (!result.length || !result[0].values.length) return

  const columns = result[0].columns
  const users = result[0].values.map(row => {
    const obj = {}
    columns.forEach((col, idx) => { obj[col] = row[idx] })
    return obj
  })

  for (const user of users) {
    const family = createFamilyForUser(database, user)
    if (family) {
      console.log(`🏠 已为 ${user.username} 创建家庭「${family.name}」，邀请码 ${family.inviteCode}`)
    }
  }
  saveDatabase()
}

export function closeDatabase() {
  if (db) {
    saveDatabase()
    db.close()
    db = null
  }
}

// 自动保存（每次修改后）
export function autoSave() {
  saveDatabase()
}
