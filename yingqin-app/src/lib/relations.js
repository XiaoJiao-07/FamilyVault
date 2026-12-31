// 映亲 M12.1 关系纯函数：只操作传入的 members 数组（原地修改，便于 Pinia 响应式与 save()），
// 不读 store、不写 localStorage、不虚构数据里没有的关系。
//
// 数据模型：member = { id, name, relation, gen, role, kind, birth, bio, partner, parents[] }
// 兄弟姐妹在原模型里没有字段：主要靠共享 parents 表达；另外维护可选的 siblings[]
// 记录显式建立的兄弟姐妹关系（双方无共同父母时也能留存、可解除），旧数据没有该字段也兼容。
//
// 约定：校验不通过时不做任何修改，addRelative 返回 null，其余返回 false；
// 成功时 addRelative 返回被添加/关联的成员对象，其余返回 true。调用方据此提示用户。

export const RELATION_KINDS = ['父母', '配偶', '子女', '兄弟姐妹']

const ALIASES = { parent: '父母', parents: '父母', spouse: '配偶', partner: '配偶', child: '子女', children: '子女', sibling: '兄弟姐妹', siblings: '兄弟姐妹' }
const normKind = kind => (RELATION_KINDS.includes(kind) ? kind : ALIASES[kind] || null)
const byId = (members, id) => members.find(m => m && m.id === id) || null
const parentsOf = m => (Array.isArray(m.parents) ? m.parents : [])
const siblingsOf = m => (Array.isArray(m.siblings) ? m.siblings : [])
const genOf = m => (Number.isFinite(+m.gen) ? +m.gen : 0)

// id 的全部祖先 id（沿 parents 向上），带环路保护
function ancestorIds(members, id) {
  const seen = new Set()
  const stack = [...parentsOf(byId(members, id) || {})]
  while (stack.length) {
    const cur = stack.pop()
    if (!cur || seen.has(cur)) continue
    seen.add(cur)
    const m = byId(members, cur)
    if (m) stack.push(...parentsOf(m))
  }
  return seen
}
const isAncestor = (members, maybeAncestorId, id) => ancestorIds(members, id).has(maybeAncestorId)

// 某成员是否与任何人有已记录的关系（配偶/父母/子女/兄弟姐妹任一）
export function hasAnyRelation(members, member) {
  if (!member) return false
  if (member.partner && byId(members, member.partner)) return true
  if (parentsOf(member).some(id => byId(members, id))) return true
  if (siblingsOf(member).some(id => byId(members, id))) return true
  return members.some(m => m && m.id !== member.id &&
    (m.partner === member.id || parentsOf(m).includes(member.id) || siblingsOf(m).includes(member.id)))
}

// 建立关系后，未关联人物转为图谱人物（已故/账户等既有类型不动）
function promote(m) {
  if (m.kind === 'unlinked') {
    m.kind = 'relative'
    if (!m.role || m.role === '待关联') m.role = '未加入'
  }
  if (!Array.isArray(m.parents)) m.parents = []
}

// person：已有成员 id（字符串），或新成员对象（id 已存在时按已有成员处理，不覆盖其资料）。
// kind 表示 person 相对 target 的身份：'父母' = person 是 target 的父母，以此类推。
export function addRelative(members, targetId, kind, person) {
  const k = normKind(kind)
  if (!Array.isArray(members) || !k || person == null) return null
  const target = byId(members, targetId)
  if (!target) return null

  const isNew = typeof person === 'object' && !byId(members, person.id)
  const other = typeof person === 'string' ? byId(members, person) : (byId(members, person.id) || person)
  if (!other || !other.id || other.id === target.id) return null // 防自关联 / 找不到人

  // ---- 先完整校验，全部通过后才修改，避免半成品关系 ----
  if (k === '父母') {
    if (parentsOf(target).includes(other.id)) return null // 重复
    if (parentsOf(target).length >= 2) return null // 父母最多 2 位
    if (isAncestor(members, target.id, other.id)) return null // 不能把后代设为父母（成环）
    if (target.partner === other.id) return null // 配偶不能同时是父母
  } else if (k === '配偶') {
    if (target.partner === other.id && other.partner === target.id) return null // 已是配偶，重复
    if ((target.partner && target.partner !== other.id) || (other.partner && other.partner !== target.id)) return null // 任一方已有配偶，先解除
    if (parentsOf(target).includes(other.id) || parentsOf(other).includes(target.id)) return null // 亲子不能成配偶
    if (isAncestor(members, other.id, target.id) || isAncestor(members, target.id, other.id)) return null
  } else if (k === '子女') {
    if (parentsOf(other).includes(target.id)) return null // 重复
    if (parentsOf(other).length >= 2) return null // 对方父母已满 2 位
    if (isAncestor(members, other.id, target.id)) return null // 不能把祖先设为子女（成环）
    if (target.partner === other.id) return null
  } else if (k === '兄弟姐妹') {
    if (siblingsOf(target).includes(other.id) && siblingsOf(other).includes(target.id)) return null // 重复
    if (parentsOf(target).includes(other.id) || parentsOf(other).includes(target.id)) return null // 亲子不是兄弟姐妹
    if (target.partner === other.id) return null
    const union = [...new Set([...parentsOf(target), ...parentsOf(other)])]
    if (union.length > 2) return null // 双方父母合并超过 2 位，关系冲突，不擅自取舍
  }

  // ---- 落地：新成员先入列（字段补齐，辈分按关系推导） ----
  let member = other
  if (isNew) {
    member = {
      id: other.id,
      name: other.name || '未命名',
      relation: other.relation || k,
      gen: genOf(target),
      role: other.role || '未加入',
      kind: other.kind && other.kind !== 'unlinked' ? other.kind : 'relative',
      birth: other.birth || '',
      bio: other.bio || '',
      partner: null,
      parents: Array.isArray(other.parents) ? [...new Set(other.parents)].slice(0, 2) : [],
      siblings: [],
    }
    members.push(member)
  }
  promote(target)
  promote(member)
  if (!member.relation || member.relation === '关系待确认') member.relation = k

  if (k === '父母') {
    member.gen = genOf(target) - 1
    target.parents = [...parentsOf(target), member.id]
    // 不自动把两位父母设为配偶：数据没说他们是夫妻，就不虚构。
  } else if (k === '配偶') {
    member.gen = genOf(target)
    target.partner = member.id
    member.partner = target.id
  } else if (k === '子女') {
    member.gen = genOf(target) + 1
    member.parents = [...parentsOf(member), target.id]
    // 不自动把 target 的配偶也设为父母（可能是继亲）；需要时在编辑关系里勾选。
  } else if (k === '兄弟姐妹') {
    member.gen = genOf(target)
    const union = [...new Set([...parentsOf(target), ...parentsOf(member)])]
    target.parents = [...union]
    member.parents = [...union]
    target.siblings = [...new Set([...siblingsOf(target), member.id])]
    member.siblings = [...new Set([...siblingsOf(member), target.id])]
  }
  return member
}

// 解除关系。kind 表示 other 相对 id 的身份，与 addRelative 一致。
// 解除兄弟姐妹只去掉显式 siblings 记录，不动双方各自的父母关系（那是另一条真实关系）。
export function unlinkRelation(members, id, kind, otherId) {
  const k = normKind(kind)
  if (!Array.isArray(members) || !k || !otherId || id === otherId) return false
  const m = byId(members, id)
  const other = byId(members, otherId)
  if (!m || !other) return false

  if (k === '父母') {
    if (!parentsOf(m).includes(otherId)) return false
    m.parents = parentsOf(m).filter(p => p !== otherId)
    return true
  }
  if (k === '子女') {
    if (!parentsOf(other).includes(id)) return false
    other.parents = parentsOf(other).filter(p => p !== id)
    return true
  }
  if (k === '配偶') {
    if (m.partner !== otherId && other.partner !== id) return false
    if (m.partner === otherId) m.partner = null
    if (other.partner === id) other.partner = null
    return true
  }
  // 兄弟姐妹
  if (!siblingsOf(m).includes(otherId) && !siblingsOf(other).includes(id)) return false
  m.siblings = siblingsOf(m).filter(s => s !== otherId)
  other.siblings = siblingsOf(other).filter(s => s !== id)
  return true
}

// 整体设置父母（最多 2 位，去重）。有父母时辈分随父母校正为 父母辈分+1；
// 调用方若有手工填写的辈分，应在本函数之后再覆盖。
export function setParents(members, id, parentIds) {
  if (!Array.isArray(members) || !Array.isArray(parentIds)) return false
  const m = byId(members, id)
  if (!m) return false
  const ids = [...new Set(parentIds.filter(Boolean))]
  if (ids.length > 2) return false
  if (ids.includes(id)) return false // 防自关联
  const parents = ids.map(pid => byId(members, pid))
  if (parents.some(p => !p)) return false
  if (ids.includes(m.partner)) return false // 配偶不能同时是父母
  if (ids.some(pid => isAncestor(members, id, pid))) return false // 后代不能设为父母（成环）
  promote(m)
  parents.forEach(promote)
  m.parents = ids
  if (parents.length) m.gen = Math.max(...parents.map(genOf)) + 1
  return true
}

// 设置/解除配偶（spouseId 为 null 表示解除）。任一方已有其他配偶时拒绝，不抢人、不留悬空引用。
export function setSpouse(members, id, spouseId) {
  if (!Array.isArray(members)) return false
  const m = byId(members, id)
  if (!m) return false
  if (spouseId == null) {
    if (!m.partner) return false
    const old = byId(members, m.partner)
    if (old && old.partner === id) old.partner = null
    m.partner = null
    return true
  }
  if (spouseId === id) return false // 防自关联
  const spouse = byId(members, spouseId)
  if (!spouse) return false
  if (m.partner === spouseId && spouse.partner === id) return true // 已是配偶，幂等
  if ((m.partner && m.partner !== spouseId) || (spouse.partner && spouse.partner !== id)) return false
  if (parentsOf(m).includes(spouseId) || parentsOf(spouse).includes(id)) return false
  if (isAncestor(members, spouseId, id) || isAncestor(members, id, spouseId)) return false
  promote(m)
  promote(spouse)
  m.partner = spouseId
  spouse.partner = id
  spouse.gen = genOf(m) // 配偶同辈
  return true
}
