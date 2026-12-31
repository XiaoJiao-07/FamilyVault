// 映亲 M12.1 家族图谱布局纯函数：只根据 members 的 partner / parents（及可选 siblings）
// 数据排版，不虚构关系。kind='unlinked' 且与任何人都没有已记录关系的人不进画布节点
// （调用方把他们单独列在「待关联人物」区）；其余人即使暂时没有连线也如实出现在所属辈分行。
//
// 返回 { nodes, edges, width, height }
//   nodes: [{ id, x, y, gen, member }]，x/y 为节点中心坐标
//   edges: [{ type: 'spouse'|'parent', from, to, path }]，path 为 SVG path 字符串；
//          双亲为配偶时一条 parent 边从夫妻中点出发，from 为其中一位父母，另带 parents:[两位父母 id]
//   width/height: 画布内容尺寸（含节点半宽/半高留白）

export const NODE_W = 124
export const NODE_H = 108
const COL_GAP = 158 // 同行相邻节点中心距（配偶相邻也用此距，卡片间留 34px 给夫妻横线）
const ROW_GAP = 192
const MARGIN_X = 92
const MARGIN_Y = 82

const parentsOf = m => (Array.isArray(m.parents) ? m.parents : [])
const siblingsOf = m => (Array.isArray(m.siblings) ? m.siblings : [])
const genOf = m => (Number.isFinite(+m.gen) ? +m.gen : 0)
const r1 = n => Math.round(n * 10) / 10

function hasRelation(members, byId, m) {
  if (m.partner && byId.has(m.partner)) return true
  if (parentsOf(m).some(id => byId.has(id))) return true
  if (siblingsOf(m).some(id => byId.has(id))) return true
  return members.some(o => o && o.id !== m.id &&
    (o.partner === m.id || parentsOf(o).includes(m.id) || siblingsOf(o).includes(m.id)))
}

const byBirthThenName = (a, b) =>
  String(a.birth || '9999').localeCompare(String(b.birth || '9999')) ||
  String(a.name || '').localeCompare(String(b.name || ''), 'zh')

export function layoutGraph(members) {
  const list = Array.isArray(members) ? members.filter(m => m && m.id) : []
  const byIdAll = new Map()
  for (const m of list) if (!byIdAll.has(m.id)) byIdAll.set(m.id, m) // 重复 id 只取第一个

  const included = [...byIdAll.values()].filter(m => !(m.kind === 'unlinked' && !hasRelation(list, byIdAll, m)))
  if (!included.length) return { nodes: [], edges: [], width: 360, height: 260 }
  const byId = new Map(included.map(m => [m.id, m]))
  const validParents = m => parentsOf(m).filter(id => byId.has(id) && id !== m.id)

  // ---- 分代：按 gen 分行（只出现有人的辈分，不留空行） ----
  const gens = [...new Set(included.map(genOf))].sort((a, b) => a - b)
  const rows = new Map(gens.map(g => [g, included.filter(m => genOf(m) === g)]))
  const maxRow = Math.max(...[...rows.values()].map(r => r.length))

  // ---- 每行组「单元」：配偶（同辈）合成一个单元保证相邻，其余单人单元 ----
  // 单元排序键：子女跟随父母在上一代的次序（同父母的兄弟姐妹自然相邻），无父母者靠后按出生/姓名。
  const orderOf = new Map() // id -> 在所属行的序号（逐代填充，供下一代排序）
  const xOf = new Map() // id -> 中心 x（逐代填充，供下一代对齐父母）
  const pos = new Map() // id -> {x,y,gen,member}

  gens.forEach((gen, rowIdx) => {
    const rowMembers = rows.get(gen)
    const inRow = new Set(rowMembers.map(m => m.id))
    const units = []
    const used = new Set()
    for (const m of rowMembers) {
      if (used.has(m.id)) continue
      const spouse = m.partner && inRow.has(m.partner) && m.partner !== m.id ? byId.get(m.partner) : null
      if (spouse && !used.has(spouse.id)) {
        // 血亲（有父母在图上）排左，配偶排右；都无父母时年长者在左
        const pair = [m, spouse].sort((a, b) =>
          (validParents(b).length > 0) - (validParents(a).length > 0) || byBirthThenName(a, b))
        units.push(pair)
        used.add(m.id); used.add(spouse.id)
      } else {
        units.push([m])
        used.add(m.id)
      }
    }

    const parentRank = m => {
      const ps = validParents(m).filter(id => orderOf.has(id))
      return ps.length ? ps.reduce((s, id) => s + orderOf.get(id), 0) / ps.length : null
    }
    const unitKey = unit => {
      const ranks = unit.map(parentRank).filter(v => v != null)
      return ranks.length ? Math.min(...ranks) : Number.POSITIVE_INFINITY
    }
    units.sort((a, b) =>
      (unitKey(a) - unitKey(b)) ||
      byBirthThenName([...a].sort(byBirthThenName)[0], [...b].sort(byBirthThenName)[0]))

    // ---- x 坐标：先按居中槽位，再向父母中点靠拢（重心），最后消解重叠 ----
    const count = units.reduce((s, u) => s + u.length, 0)
    const slotX = i => MARGIN_X + ((maxRow - count) / 2 + i) * COL_GAP
    let slot = 0
    const unitX = units.map(unit => { // 单元中心
      const cx = slotX(slot + (unit.length - 1) / 2)
      slot += unit.length
      return cx
    })
    const anchorKey = units.map(unit => {
      const ps = [...new Set(unit.flatMap(m => validParents(m).filter(id => xOf.has(id))))].sort()
      return ps.length ? ps.join(',') : null
    })
    units.forEach((unit, i) => {
      if (!anchorKey[i]) return
      const ps = anchorKey[i].split(',')
      unitX[i] = ps.reduce((s, id) => s + xOf.get(id), 0) / ps.length
    })
    // 同一对父母的多个子女单元围绕父母中点对称展开，而不是都挤在中点再被推向一侧
    const groups = new Map()
    anchorKey.forEach((key, i) => { if (key) groups.set(key, [...(groups.get(key) || []), i]) })
    for (const idxs of groups.values()) {
      if (idxs.length < 2) continue
      const anchor = unitX[idxs[0]]
      const offsets = [0]
      for (let j = 1; j < idxs.length; j++) {
        offsets.push(offsets[j - 1] + ((units[idxs[j - 1]].length + units[idxs[j]].length) / 2) * COL_GAP)
      }
      const totalLen = idxs.reduce((s, i) => s + units[i].length, 0)
      const weighted = idxs.reduce((s, i, j) => s + offsets[j] * units[i].length, 0) / totalLen
      idxs.forEach((i, j) => { unitX[i] = anchor + offsets[j] - weighted })
    }
    // 前向消解：相邻单元中心距至少 (两单元半宽之和)
    for (let i = 1; i < units.length; i++) {
      const minGap = ((units[i - 1].length + units[i].length) / 2) * COL_GAP
      if (unitX[i] < unitX[i - 1] + minGap) unitX[i] = unitX[i - 1] + minGap
    }

    const y = MARGIN_Y + rowIdx * ROW_GAP
    let order = 0
    units.forEach((unit, i) => {
      unit.forEach((m, j) => {
        const x = unitX[i] + (j - (unit.length - 1) / 2) * COL_GAP
        xOf.set(m.id, x)
        orderOf.set(m.id, order++)
        pos.set(m.id, { id: m.id, x, y, gen, member: m })
      })
    })
  })

  // 整体平移使最左节点落在 MARGIN_X，宽度按最右节点定
  const xs = [...pos.values()].map(n => n.x)
  const shift = MARGIN_X - Math.min(...xs)
  const nodes = [...pos.values()]
    .map(n => ({ ...n, x: r1(n.x + shift), y: r1(n.y) }))
    .sort((a, b) => a.gen - b.gen || a.x - b.x)
  const nodeById = new Map(nodes.map(n => [n.id, n]))
  const width = Math.round(Math.max(...nodes.map(n => n.x)) + MARGIN_X)
  const height = Math.round(MARGIN_Y * 2 + (gens.length - 1) * ROW_GAP)

  // ---- 边：夫妻横线 + 父母到子女肘形线，全部来自真实数据 ----
  const edges = []
  const seenSpouse = new Set()
  for (const m of included) {
    if (!m.partner || m.partner === m.id || !nodeById.has(m.partner)) continue
    const key = [m.id, m.partner].sort().join('|')
    if (seenSpouse.has(key)) continue
    seenSpouse.add(key)
    const a = nodeById.get(m.id)
    const b = nodeById.get(m.partner)
    edges.push({ type: 'spouse', from: m.id, to: m.partner, path: `M ${r1(a.x)} ${r1(a.y)} L ${r1(b.x)} ${r1(b.y)}` })
  }

  for (const child of included) {
    const ps = [...new Set(validParents(child))]
    if (!ps.length) continue
    const c = nodeById.get(child.id)
    const topY = c.y - NODE_H / 2
    const elbow = (sx, sy) => {
      if (Math.abs(sx - c.x) < 0.5) return `M ${r1(sx)} ${r1(sy)} L ${r1(c.x)} ${r1(topY)}`
      const midY = r1(sy + (topY - sy) / 2)
      return `M ${r1(sx)} ${r1(sy)} L ${r1(sx)} ${midY} L ${r1(c.x)} ${midY} L ${r1(c.x)} ${r1(topY)}`
    }
    const [p1, p2] = ps.map(id => byId.get(id))
    if (ps.length === 2 && p1.partner === p2.id && p2.partner === p1.id) {
      // 双亲是配偶：从夫妻中点垂下再分到子女
      const a = nodeById.get(p1.id)
      const b = nodeById.get(p2.id)
      edges.push({
        type: 'parent', from: p1.id, to: child.id, parents: [p1.id, p2.id],
        path: elbow((a.x + b.x) / 2, (a.y + b.y) / 2),
      })
    } else {
      // 单亲，或双亲并非配偶：各自一条线，不假装他们是夫妻
      for (const pid of ps) {
        const p = nodeById.get(pid)
        edges.push({ type: 'parent', from: pid, to: child.id, path: elbow(p.x, p.y + NODE_H / 2) })
      }
    }
  }

  return { nodes, edges, width, height }
}
