// M13 动态亲属称谓 · 前端展示适配层
// 称谓不是人物固定属性：同一人物在不同视角下称谓不同（爸爸 / 我 / 儿子）。
// 本模块只负责展示层模拟计算，接口形态供后续真实称谓服务替换：
//   resolveKinship(members, viewerId, targetId) -> 系统称谓字符串
//   kinshipLabel({members, viewerId, targetId, mode, customNames}) -> 最终展示称谓
// 自定义称呼按「视角人:目标人」存储，仅影响当前视角用户。
const byId = (members, id) => (members || []).find(m => m.id === id) || null
const parentsOf = (members, m) => (Array.isArray(m?.parents) ? m.parents : []).map(id => byId(members, id)).filter(Boolean)
const childrenOf = (members, m) => (members || []).filter(o => Array.isArray(o.parents) && o.parents.includes(m.id))
const spouseOf = (members, m) => (m?.partner ? byId(members, m.partner) : null)
function siblingsOf(members, m) {
  const pids = new Set(parentsOf(members, m).map(p => p.id))
  const explicit = new Set(Array.isArray(m?.siblings) ? m.siblings : [])
  return (members || []).filter(o => o.id !== m.id &&
    (explicit.has(o.id) || (Array.isArray(o.parents) && o.parents.some(pid => pids.has(pid)))))
}
const older = (a, b) => String(a?.birth || '9999') < String(b?.birth || '9999')
const sexWord = (m, male, female, neutral) => m?.sex === 'M' ? male : m?.sex === 'F' ? female : (neutral || male)

export function ageOf(birth, now = new Date()) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birth || ''))
  if (!match) return null
  let age = now.getFullYear() - (+match[1])
  const md = (now.getMonth() + 1) * 100 + now.getDate()
  if (md < (+match[2]) * 100 + (+match[3])) age--
  return age >= 0 && age <= 130 ? age : null
}

// 系统称谓：以 viewer 为中心，根据父母/配偶/子女关系图推导，不读取写死的 relation。
export function resolveKinship(members, viewerId, targetId) {
  const viewer = byId(members, viewerId)
  const target = byId(members, targetId)
  if (!target) return '家人'
  if (!viewer) return target.relation || '家人'
  if (viewer.id === target.id) return '我'
  if (target.kind === 'unlinked') return '关系待确认'

  const vParents = parentsOf(members, viewer)
  const vSpouse = spouseOf(members, viewer)
  const vChildren = childrenOf(members, viewer)
  const vSiblings = siblingsOf(members, viewer)

  // 配偶
  if (vSpouse?.id === target.id) return sexWord(target, '丈夫', '妻子', '配偶')
  // 父母
  if (vParents.some(p => p.id === target.id)) return sexWord(target, '爸爸', '妈妈', '父母')
  // 祖辈（父母的父母）：父系爷爷奶奶，母系外公外婆
  for (const parent of vParents) {
    if (parentsOf(members, parent).some(p => p.id === target.id)) {
      const paternal = parent.sex !== 'F'
      return paternal ? sexWord(target, '爷爷', '奶奶', '祖辈') : sexWord(target, '外公', '外婆', '祖辈')
    }
  }
  // 曾祖辈
  for (const parent of vParents) for (const gp of parentsOf(members, parent)) {
    if (parentsOf(members, gp).some(p => p.id === target.id)) {
      return sexWord(target, '曾祖父', '曾祖母', '曾祖辈')
    }
  }
  // 子女 / 孙辈
  if (vChildren.some(c => c.id === target.id)) return sexWord(target, '儿子', '女儿', '孩子')
  for (const child of vChildren) {
    if (childrenOf(members, child).some(c => c.id === target.id)) {
      return child.sex === 'F' ? sexWord(target, '外孙', '外孙女', '孙辈') : sexWord(target, '孙子', '孙女', '孙辈')
    }
  }
  // 兄弟姐妹
  if (vSiblings.some(s => s.id === target.id)) {
    return older(target, viewer) ? sexWord(target, '哥哥', '姐姐', '兄姐') : sexWord(target, '弟弟', '妹妹', '弟妹')
  }
  // 配偶的父母
  if (vSpouse && parentsOf(members, vSpouse).some(p => p.id === target.id)) {
    return viewer.sex === 'F' ? sexWord(target, '公公', '婆婆', '长辈') : sexWord(target, '岳父', '岳母', '长辈')
  }
  // 子女的配偶
  for (const child of vChildren) {
    if (spouseOf(members, child)?.id === target.id) return sexWord(target, '女婿', '儿媳', '子女配偶')
  }
  // 父母的兄弟姐妹（伯叔姑 / 舅姨）及其配偶
  for (const parent of vParents) {
    for (const sib of siblingsOf(members, parent)) {
      if (sib.id === target.id) {
        if (parent.sex === 'F') return sexWord(target, '舅舅', '姨妈', '长辈')
        if (target.sex === 'F') return '姑姑'
        return older(target, parent) ? '伯伯' : '叔叔'
      }
      if (spouseOf(members, sib)?.id === target.id) {
        return sexWord(target, '姑父', '婶婶', '长辈')
      }
    }
  }
  // 兄弟姐妹的子女
  for (const sib of vSiblings) {
    if (childrenOf(members, sib).some(c => c.id === target.id)) {
      return sib.sex === 'F' ? sexWord(target, '外甥', '外甥女', '晚辈') : sexWord(target, '侄子', '侄女', '晚辈')
    }
  }
  // 堂/表亲：父母的兄弟姐妹的子女
  for (const parent of vParents) {
    for (const sib of siblingsOf(members, parent)) {
      if (childrenOf(members, sib).some(c => c.id === target.id)) {
        const tang = parent.sex !== 'F' && sib.sex === 'M'
        const prefix = tang ? '堂' : '表'
        return prefix + (older(target, viewer) ? sexWord(target, '哥', '姐', '亲') : sexWord(target, '弟', '妹', '亲'))
      }
    }
  }
  // 兜底：按辈分差给出克制称谓，不虚构具体关系
  const diff = (Number(viewer.gen) || 0) - (Number(target.gen) || 0)
  if (diff >= 2) return '长辈'
  if (diff === 1) return '长辈'
  if (diff <= -1) return '晚辈'
  return '家人'
}

export const customKey = (viewerId, targetId) => `${viewerId}:${targetId}`

// 最终展示：mode='custom' 且当前视角设置了自定义称呼时优先，否则系统称谓。
export function kinshipLabel({ members, viewerId, targetId, mode = 'system', customNames = {} } = {}) {
  if (mode === 'custom' && viewerId !== targetId) {
    const custom = customNames[customKey(viewerId, targetId)]
    if (custom && String(custom).trim()) return String(custom).trim()
  }
  return resolveKinship(members, viewerId, targetId)
}

// 「称谓 · 年龄」副标题，如「爸爸 · 51岁」；已故不显示年龄。
export function kinshipSub({ members, viewerId, target, mode, customNames } = {}) {
  if (!target) return ''
  const label = kinshipLabel({ members, viewerId, targetId: target.id, mode, customNames })
  const age = target.kind === 'deceased' ? null : ageOf(target.birth)
  return age == null ? label : `${label} · ${age}岁`
}
