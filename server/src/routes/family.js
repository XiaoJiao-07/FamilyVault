import express from 'express'
import { getDatabase, generateFamilyCode, runPersistedMutation } from '../models/database.js'
import { authRequired } from './auth.js'
import {
  joinFamilyPersisted,
  listMembershipArchives,
  restoreMembershipArchivePersisted
} from '../services/familyJoin.js'

const router = express.Router()

router.use(authRequired)

function queryOne(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    stmt.bind(params)
    if (stmt.step()) return stmt.getAsObject()
    return null
  } finally {
    stmt.free()
  }
}

function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql)
  const rows = []
  try {
    stmt.bind(params)
    while (stmt.step()) rows.push(stmt.getAsObject())
    return rows
  } finally {
    stmt.free()
  }
}

function currentUserId(req) {
  return Number(req.user.sub)
}

function getMembership(db, userId) {
  return queryOne(db, 'SELECT * FROM family_memberships WHERE user_id = ?', [userId])
}

function familyPayload(db, familyId) {
  const family = queryOne(db, 'SELECT * FROM families WHERE id = ?', [familyId])
  if (!family) return null

  const members = queryAll(
    db,
    `SELECT m.user_id, m.role, m.joined_at, u.username, u.display_name, u.last_login_at
     FROM family_memberships m
     JOIN users u ON u.id = m.user_id
     WHERE m.family_id = ?
     ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, m.joined_at ASC`,
    [familyId]
  ).map(m => ({
    userId: m.user_id,
    username: m.username,
    displayName: m.display_name || m.username,
    role: m.role,
    joinedAt: m.joined_at,
    lastLoginAt: m.last_login_at
  }))

  return {
    id: family.id,
    name: family.name,
    inviteCode: family.invite_code,
    createdAt: family.created_at,
    members
  }
}

/** 当前用户的家庭信息（含成员与邀请码） */
router.get('/', async (req, res) => {
  try {
    const db = await getDatabase()
    const membership = getMembership(db, currentUserId(req))
    if (!membership) {
      return res.json({ success: true, data: null })
    }
    return res.json({
      success: true,
      data: familyPayload(db, membership.family_id),
      role: membership.role
    })
  } catch (error) {
    console.error('get family failed:', error)
    return res.status(500).json({ success: false, message: '获取家庭信息失败' })
  }
})

/** 重命名家庭（owner） */
router.put('/', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim()
    if (!name || name.length > 30) {
      return res.status(400).json({ success: false, message: '家庭名不能为空且不超过 30 个字' })
    }

    const db = await getDatabase()
    const membership = getMembership(db, currentUserId(req))
    if (!membership) {
      return res.status(404).json({ success: false, message: '你还没有家庭' })
    }
    if (membership.role !== 'owner') {
      return res.status(403).json({ success: false, message: '只有家庭创建者可以改名' })
    }

    const saved = runPersistedMutation(db, () => {
      db.run('UPDATE families SET name = ? WHERE id = ?', [name, membership.family_id])
      return { ok: true }
    })
    if (!saved.ok) {
      return res.status(503).json({ success: false, message: saved.message, reason: saved.reason, retryable: saved.retryable })
    }

    return res.json({ success: true, data: familyPayload(db, membership.family_id) })
  } catch (error) {
    console.error('rename family failed:', error)
    return res.status(500).json({ success: false, message: '改名失败' })
  }
})

/**
 * 用家庭邀请码加入另一个家庭。
 *
 * 【P0-1 整改】旧实现会在旧家庭只有自己一人时删除 family_data / membership / families。
 * 现在由 familyJoin.joinFamily() 在单个事务内：
 *   1. 服务端完整归档旧 membership 与 family_data / media_files 快照；
 *   2. 仅移除旧 membership 关联；
 *   3. 写入新 membership。
 * 旧家庭数据（含 media_files 外键引用）始终保留在数据库中，可通过归档恢复。
 */
router.post('/join', async (req, res) => {
  try {
    const code = String(req.body.code || '').trim().toUpperCase()
    if (!code) {
      return res.status(400).json({ success: false, message: '请输入家庭邀请码' })
    }

    const db = await getDatabase()
    const result = joinFamilyPersisted(db, {
      userId: currentUserId(req),
      code,
      confirmArchive: req.body.confirmArchive === true
    })

    if (!result.ok) {
      if (result.confirmationRequired) {
        return res.status(409).json({
          success: false,
          confirmationRequired: true,
          archivedFrom: result.archivedFrom ?? null,
          message: result.message
        })
      }
      return res.status(result.status || 500).json({
        success: false,
        message: result.message,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.retryable != null ? { retryable: result.retryable } : {}),
        ...(result.restored != null ? { restored: result.restored } : {})
      })
    }

    return res.json({
      success: true,
      data: familyPayload(db, result.familyId),
      role: result.role,
      archivedFrom: result.archivedFrom,
      ownerSuccessorId: result.ownerSuccessorId ?? null
    })
  } catch (error) {
    console.error('join family failed:', error)
    return res.status(500).json({ success: false, message: '加入失败，请稍后重试' })
  }
})

/** 列出服务端归档（用于恢复入口，不泄露完整快照） */
router.get('/archives', async (req, res) => {
  try {
    const db = await getDatabase()
    return res.json({ success: true, archives: listMembershipArchives(db, currentUserId(req)) })
  } catch (error) {
    console.error('list archives failed:', error)
    return res.status(500).json({ success: false, message: '读取归档失败' })
  }
})

/** 恢复某条归档的家庭成员身份（数据本身从未删除） */
router.post('/archives/:id/restore', async (req, res) => {
  try {
    const db = await getDatabase()
    const result = restoreMembershipArchivePersisted(db, {
      userId: currentUserId(req),
      archiveId: Number(req.params.id),
      confirmArchive: req.body.confirmArchive === true
    })

    if (!result.ok) {
      if (result.confirmationRequired) {
        return res.status(409).json({ success: false, confirmationRequired: true, message: result.message })
      }
      return res.status(result.status || 500).json({
        success: false,
        message: result.message,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.retryable != null ? { retryable: result.retryable } : {}),
        ...(result.restored != null ? { restored: result.restored } : {})
      })
    }

    return res.json({
      success: true,
      data: familyPayload(db, result.familyId),
      role: result.role,
      ownerSuccessorId: result.ownerSuccessorId ?? null,
      alreadyRestored: result.alreadyRestored
    })
  } catch (error) {
    console.error('restore archive failed:', error)
    return res.status(500).json({ success: false, message: '恢复失败' })
  }
})

/** 重置家庭邀请码（owner），用于旧码外泄后作废 */
router.post('/invite/rotate', async (req, res) => {
  try {
    const db = await getDatabase()
    const membership = getMembership(db, currentUserId(req))
    if (!membership) {
      return res.status(404).json({ success: false, message: '你还没有家庭' })
    }
    if (membership.role !== 'owner') {
      return res.status(403).json({ success: false, message: '只有家庭创建者可以重置邀请码' })
    }

    let code = ''
    for (let i = 0; i < 10; i += 1) {
      const candidate = generateFamilyCode()
      if (!queryOne(db, 'SELECT id FROM families WHERE invite_code = ?', [candidate])) {
        code = candidate
        break
      }
    }
    if (!code) {
      return res.status(500).json({ success: false, message: '生成失败，请重试' })
    }

    const saved = runPersistedMutation(db, () => {
      db.run('UPDATE families SET invite_code = ? WHERE id = ?', [code, membership.family_id])
      return { ok: true }
    })
    if (!saved.ok) {
      return res.status(503).json({ success: false, message: saved.message, reason: saved.reason, retryable: saved.retryable })
    }

    return res.json({ success: true, data: familyPayload(db, membership.family_id) })
  } catch (error) {
    console.error('rotate invite failed:', error)
    return res.status(500).json({ success: false, message: '重置失败' })
  }
})

export default router
