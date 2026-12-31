/**
 * W13 亲属称谓推理引擎（纯函数，无数据库/HTTP 依赖，便于独立单测）。
 *
 * 输入：人物（id/姓名/性别/出生日期）与人物关系边（parent/adoptive_parent/step_parent/spouse/sibling，父→子方向）。
 * 输出：稳定 relationCode + resolutionStatus。
 *
 * 关键约束：
 * 1. 绝不推断性别/年龄：gender 未知 → 中性/降级；sibling 年龄无法比较（含只有年份且相同或任一缺失）→ 中性；
 * 2. 只找最短关系路径；若多条最短路径给出不同明确称谓 → ambiguous（不强行挑一个）；
 * 3. 环路/自环/脏边不会导致死循环或崩溃（BFS 基于简单路径 visited 集合，构建图时忽略自环与未知端点）；
 * 4. 继亲、收养关系：直接一步给出精确称谓；多步非血缘路径降级为中性「亲属」，不编造延伸称谓。
 */
import { NEUTRAL_RELATION_CODES } from './dictionary.js'

const PARENT_TYPES = new Set(['parent', 'adoptive_parent', 'step_parent'])
const SIBLING_TOKENS = new Set(['OLDER_BROTHER', 'OLDER_SISTER', 'YOUNGER_BROTHER', 'YOUNGER_SISTER', 'SIBLING'])
const SPOUSE_TOKENS = new Set(['HUSBAND', 'WIFE', 'SPOUSE'])
const PARENT_TOKENS = new Set(['FATHER', 'MOTHER', 'PARENT'])
const CHILD_TOKENS = new Set(['SON', 'DAUGHTER', 'CHILD'])
const NON_BIOLOGICAL_TOKENS = new Set([
  'STEPFATHER', 'STEPMOTHER', 'STEPPARENT',
  'ADOPTIVE_FATHER', 'ADOPTIVE_MOTHER', 'ADOPTIVE_PARENT',
  'STEP_SON', 'STEP_DAUGHTER', 'STEP_CHILD',
  'ADOPTIVE_SON', 'ADOPTIVE_DAUGHTER', 'ADOPTIVE_CHILD'
])

export const MAX_PATH_DEPTH = 5
const MAX_PATHS = 24
const MAX_FRONTIER = 400

function normalizeGender(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (raw === 'male' || raw === 'm' || raw === '男' || raw === '男性') return 'male'
  if (raw === 'female' || raw === 'f' || raw === '女' || raw === '女性') return 'female'
  return null
}

/** 解析出生日期：接受 YYYY / YYYY-MM / YYYY-MM-DD；无法解析返回 null（不猜测） */
export function parseBirthDate(value) {
  if (value == null) return null
  const raw = String(value).trim()
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(raw)
  if (!m) return null
  const y = Number(m[1])
  const mo = m[2] ? Number(m[2]) : null
  const d = m[3] ? Number(m[3]) : null
  if (y < 1 || (mo != null && (mo < 1 || mo > 12)) || (d != null && (d < 1 || d > 31))) return null
  return { y, m: mo, d }
}

/**
 * 比较 target 相对 reference 的出生先后：
 * - 'older'：target 比 reference 年长
 * - 'younger'：target 比 reference 年幼
 * - 'same'：两边都是完整日期且完全相同（无法判断谁是兄姐弟妹，按未知处理）
 * - 'unknown'：任一日期缺失/不可解析/同年但精度不足以比较
 */
export function compareBirthOrder(targetBirth, referenceBirth) {
  const a = parseBirthDate(targetBirth)
  const b = parseBirthDate(referenceBirth)
  if (!a || !b) return 'unknown'
  if (a.y !== b.y) return a.y < b.y ? 'older' : 'younger'
  if (a.m != null && b.m != null && a.m !== b.m) return a.m < b.m ? 'older' : 'younger'
  if (a.y === b.y && a.m != null && b.m != null && a.m === b.m && a.d != null && b.d != null && a.d !== b.d) {
    return a.d < b.d ? 'older' : 'younger'
  }
  if (a.y === b.y && a.m === b.m && a.d === b.d && a.m != null && a.d != null) return 'same'
  return 'unknown'
}

function relTypeOf(row) {
  return String(row.relationType ?? row.relation_type ?? '').trim()
}
function fromIdOf(row) {
  return Number(row.fromPersonId ?? row.from_person_id)
}
function toIdOf(row) {
  return Number(row.toPersonId ?? row.to_person_id)
}

/**
 * 由人物与关系边构建无向/有向混合邻接图：
 * - parent 类边（parent/adoptive_parent/step_parent）存 父→子，同时反向派生 child 边；
 * - spouse / sibling 对称（两个方向都加边）；
 * - 同一父母的所有子女自动派生 sibling 边（与显式 sibling 边去重）。
 */
export function buildKinshipGraph({ persons = [], relationships = [] } = {}) {
  const personMap = new Map()
  for (const p of persons) {
    const id = Number(p.id)
    if (!Number.isSafeInteger(id) || id <= 0) continue
    personMap.set(id, {
      id,
      name: String(p.displayName ?? p.display_name ?? p.name ?? ''),
      gender: normalizeGender(p.gender),
      birthDate: p.birthDate ?? p.birth_date ?? null,
      deathDate: p.deathDate ?? p.death_date ?? null,
      isDeceased: Boolean(p.isDeceased ?? p.is_deceased ?? false)
    })
  }

  const edgeMap = new Map()
  const addEdge = (from, to, rel, kind = 'biological') => {
    if (!personMap.has(from) || !personMap.has(to) || from === to) return
    const key = `${from}|${to}|${rel}|${kind}`
    if (!edgeMap.has(key)) edgeMap.set(key, { from, to, rel, kind })
  }

  const parentsByChild = new Map()
  for (const row of relationships) {
    const from = fromIdOf(row)
    const to = toIdOf(row)
    const type = relTypeOf(row)
    if (!personMap.has(from) || !personMap.has(to) || from === to) continue
    if (PARENT_TYPES.has(type)) {
      const kind = type === 'parent' ? 'biological' : (type === 'adoptive_parent' ? 'adoptive' : 'step')
      // 存储方向：from 是 to 的父母。沿边移动时：父→子 为 child（目标是子女），子→父 为 parent（目标是父母）
      addEdge(from, to, 'child', kind)
      addEdge(to, from, 'parent', kind)
      if (!parentsByChild.has(to)) parentsByChild.set(to, new Set())
      parentsByChild.get(to).add(from)
    } else if (type === 'spouse') {
      addEdge(from, to, 'spouse')
      addEdge(to, from, 'spouse')
    } else if (type === 'sibling') {
      addEdge(from, to, 'sibling')
      addEdge(to, from, 'sibling')
    }
  }

  // 由共享父母派生兄弟姐妹边（同父/同母；不区分全/半同胞）
  const childrenByParent = new Map()
  for (const [child, parents] of parentsByChild.entries()) {
    for (const parent of parents) {
      if (!childrenByParent.has(parent)) childrenByParent.set(parent, new Set())
      childrenByParent.get(parent).add(child)
    }
  }
  for (const children of childrenByParent.values()) {
    const list = [...children]
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        addEdge(list[i], list[j], 'sibling')
        addEdge(list[j], list[i], 'sibling')
      }
    }
  }

  const order = { parent: 0, child: 1, spouse: 2, sibling: 3 }
  const neighbors = new Map()
  for (const e of edgeMap.values()) {
    if (!neighbors.has(e.from)) neighbors.set(e.from, [])
    neighbors.get(e.from).push({ to: e.to, rel: e.rel, kind: e.kind })
  }
  for (const list of neighbors.values()) {
    list.sort((a, b) => (order[a.rel] - order[b.rel]) || (a.to - b.to))
  }
  return { persons: personMap, neighbors }
}

/**
 * 最短简单路径枚举（BFS 分层）：
 * - 只返回最短深度的全部路径（最多 maxPaths 条）；
 * - 路径内 visited 集合防环；超过 maxDepth 不探索。
 */
export function findShortestPaths(graph, fromId, toId, { maxDepth = MAX_PATH_DEPTH, maxPaths = MAX_PATHS } = {}) {
  const from = Number(fromId)
  const to = Number(toId)
  if (!graph || !graph.persons.has(from) || !graph.persons.has(to)) return []
  if (from === to) return [[]]

  let frontier = [{ id: from, path: [], visited: new Set([from]) }]
  const found = []
  for (let depth = 1; depth <= maxDepth && frontier.length; depth += 1) {
    const next = []
    for (const state of frontier) {
      const edges = graph.neighbors.get(state.id) || []
      for (const edge of edges) {
        if (state.visited.has(edge.to)) continue
        if (!graph.persons.has(edge.to)) continue
        const step = { from: state.id, to: edge.to, rel: edge.rel, kind: edge.kind }
        const newPath = [...state.path, step]
        if (edge.to === to) {
          if (found.length < maxPaths) found.push(newPath)
          continue
        }
        if (depth < maxDepth && next.length < MAX_FRONTIER) {
          const visited = new Set(state.visited)
          visited.add(edge.to)
          next.push({ id: edge.to, path: newPath, visited })
        }
      }
    }
    if (found.length) break
    frontier = next
  }
  return found
}

function parentToken(kind, person) {
  const g = person.gender
  if (kind === 'adoptive') return g === 'male' ? 'ADOPTIVE_FATHER' : g === 'female' ? 'ADOPTIVE_MOTHER' : 'ADOPTIVE_PARENT'
  if (kind === 'step') return g === 'male' ? 'STEPFATHER' : g === 'female' ? 'STEPMOTHER' : 'STEPPARENT'
  return g === 'male' ? 'FATHER' : g === 'female' ? 'MOTHER' : 'PARENT'
}

function childToken(kind, person) {
  const g = person.gender
  if (kind === 'adoptive') return g === 'male' ? 'ADOPTIVE_SON' : g === 'female' ? 'ADOPTIVE_DAUGHTER' : 'ADOPTIVE_CHILD'
  if (kind === 'step') return g === 'male' ? 'STEP_SON' : g === 'female' ? 'STEP_DAUGHTER' : 'STEP_CHILD'
  return g === 'male' ? 'SON' : g === 'female' ? 'DAUGHTER' : 'CHILD'
}

export function tokenForStep(graph, step) {
  const source = graph.persons.get(Number(step.from))
  const target = graph.persons.get(Number(step.to))
  if (!source || !target) return null
  if (step.rel === 'parent') return parentToken(step.kind || 'biological', target)
  if (step.rel === 'child') return childToken(step.kind || 'biological', target)
  if (step.rel === 'spouse') {
    return target.gender === 'male' ? 'HUSBAND' : target.gender === 'female' ? 'WIFE' : 'SPOUSE'
  }
  if (step.rel === 'sibling') {
    const order = compareBirthOrder(target.birthDate, source.birthDate)
    if (order === 'older') {
      return target.gender === 'male' ? 'OLDER_BROTHER' : target.gender === 'female' ? 'OLDER_SISTER' : 'SIBLING'
    }
    if (order === 'younger') {
      return target.gender === 'male' ? 'YOUNGER_BROTHER' : target.gender === 'female' ? 'YOUNGER_SISTER' : 'SIBLING'
    }
    return 'SIBLING'
  }
  return null
}

export function buildPathTokens(graph, path) {
  const tokens = []
  for (const step of path) {
    const token = tokenForStep(graph, step)
    if (!token) return null
    tokens.push(token)
  }
  return tokens
}

const SINGLE_MAP = {
  FATHER: 'father',
  MOTHER: 'mother',
  PARENT: 'parent_neutral',
  STEPFATHER: 'stepfather',
  STEPMOTHER: 'stepmother',
  STEPPARENT: 'step_parent_neutral',
  ADOPTIVE_FATHER: 'adoptive_father',
  ADOPTIVE_MOTHER: 'adoptive_mother',
  ADOPTIVE_PARENT: 'adoptive_parent_neutral',
  SON: 'son',
  DAUGHTER: 'daughter',
  CHILD: 'child_neutral',
  STEP_SON: 'stepchild_neutral',
  STEP_DAUGHTER: 'stepchild_neutral',
  STEP_CHILD: 'stepchild_neutral',
  ADOPTIVE_SON: 'adoptive_child_neutral',
  ADOPTIVE_DAUGHTER: 'adoptive_child_neutral',
  ADOPTIVE_CHILD: 'adoptive_child_neutral',
  HUSBAND: 'husband',
  WIFE: 'wife',
  SPOUSE: 'spouse_neutral',
  OLDER_BROTHER: 'older_brother',
  OLDER_SISTER: 'older_sister',
  YOUNGER_BROTHER: 'younger_brother',
  YOUNGER_SISTER: 'younger_sister',
  SIBLING: 'sibling_neutral'
}

const EXACT_PAIR_MAP = {
  'FATHER|FATHER': 'paternal_grandfather',
  'FATHER|MOTHER': 'paternal_grandmother',
  'MOTHER|FATHER': 'maternal_grandfather',
  'MOTHER|MOTHER': 'maternal_grandmother',
  'SON|SON': 'paternal_grandson',
  'SON|DAUGHTER': 'paternal_granddaughter',
  'DAUGHTER|SON': 'maternal_grandson',
  'DAUGHTER|DAUGHTER': 'maternal_granddaughter',
  'HUSBAND|FATHER': 'husband_father',
  'HUSBAND|MOTHER': 'husband_mother',
  'WIFE|FATHER': 'father_in_law',
  'WIFE|MOTHER': 'mother_in_law',
  'SON|WIFE': 'son_wife',
  'DAUGHTER|HUSBAND': 'daughter_husband',
  'OLDER_BROTHER|WIFE': 'older_brother_wife',
  'YOUNGER_BROTHER|WIFE': 'younger_brother_wife',
  'OLDER_SISTER|HUSBAND': 'older_sister_husband',
  'YOUNGER_SISTER|HUSBAND': 'younger_sister_husband',
  'HUSBAND|OLDER_BROTHER': 'husband_older_brother',
  'HUSBAND|YOUNGER_BROTHER': 'husband_younger_brother',
  'HUSBAND|OLDER_SISTER': 'husband_older_sister',
  'HUSBAND|YOUNGER_SISTER': 'husband_younger_sister',
  'WIFE|OLDER_BROTHER': 'wife_older_brother',
  'WIFE|YOUNGER_BROTHER': 'wife_younger_brother',
  'WIFE|OLDER_SISTER': 'wife_older_sister',
  'WIFE|YOUNGER_SISTER': 'wife_younger_sister',
  'FATHER|OLDER_BROTHER': 'uncle_paternal_elder',
  'FATHER|YOUNGER_BROTHER': 'uncle_paternal_younger',
  'FATHER|OLDER_SISTER': 'aunt_paternal',
  'FATHER|YOUNGER_SISTER': 'aunt_paternal',
  'MOTHER|OLDER_BROTHER': 'uncle_maternal',
  'MOTHER|YOUNGER_BROTHER': 'uncle_maternal',
  'MOTHER|OLDER_SISTER': 'aunt_maternal',
  'MOTHER|YOUNGER_SISTER': 'aunt_maternal',
  'OLDER_BROTHER|SON': 'brother_son',
  'OLDER_BROTHER|DAUGHTER': 'brother_daughter',
  'YOUNGER_BROTHER|SON': 'brother_son',
  'YOUNGER_BROTHER|DAUGHTER': 'brother_daughter',
  'OLDER_SISTER|SON': 'sister_son',
  'OLDER_SISTER|DAUGHTER': 'sister_daughter',
  'YOUNGER_SISTER|SON': 'sister_son',
  'YOUNGER_SISTER|DAUGHTER': 'sister_daughter'
}

function resultOf(code) {
  if (!code) return null
  return { relationCode: code, status: NEUTRAL_RELATION_CODES.has(code) ? 'neutral' : 'resolved' }
}

function cousinResult(prefix, childTokenValue, ctx) {
  const neutralCode = prefix === 'tang' ? 'cousin_paternal_neutral' : 'cousin_maternal_neutral'
  if (childTokenValue === 'CHILD') return { relationCode: neutralCode, status: 'neutral' }
  const order = compareBirthOrder(ctx.target?.birthDate, ctx.viewer?.birthDate)
  if (order !== 'older' && order !== 'younger') return { relationCode: neutralCode, status: 'neutral' }
  const genderPart = childTokenValue === 'SON' ? 'male' : 'female'
  const orderPart = order === 'older' ? 'older' : 'younger'
  const code = prefix === 'tang'
    ? `cousin_paternal_${orderPart}_${genderPart}`
    : `cousin_maternal_${orderPart}_${genderPart}`
  return resultOf(code)
}

/**
 * 把 token 序列分类为稳定 relationCode；ctx = { viewer, target }（人物对象，含 birthDate）。
 * 未知/过远关系返回 relative_neutral（中性），不编造称谓。
 */
export function classifyTokens(tokens, ctx = {}) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null
  if (tokens.length === 1) return resultOf(SINGLE_MAP[tokens[0]] || null)

  // 多步路径含继亲/收养边：仅做中性降级，不编造延伸称谓
  if (tokens.some(t => NON_BIOLOGICAL_TOKENS.has(t))) return resultOf('relative_neutral')

  if (tokens.length === 2) {
    const key = `${tokens[0]}|${tokens[1]}`
    if (EXACT_PAIR_MAP[key]) return resultOf(EXACT_PAIR_MAP[key])

    const [a, b] = tokens
    if (PARENT_TOKENS.has(a) && PARENT_TOKENS.has(b)) return resultOf('grandparent_neutral')
    if (CHILD_TOKENS.has(a) && CHILD_TOKENS.has(b)) return resultOf('grandchild_neutral')
    if (SPOUSE_TOKENS.has(a) && (b === 'FATHER')) {
      return resultOf(a === 'SPOUSE' ? 'spouse_father_neutral' : 'relative_neutral')
    }
    if (SPOUSE_TOKENS.has(a) && (b === 'MOTHER')) {
      return resultOf(a === 'SPOUSE' ? 'spouse_mother_neutral' : 'relative_neutral')
    }
    if ((a === 'SPOUSE') && b === 'PARENT') return resultOf('relative_neutral')
    if (CHILD_TOKENS.has(a) && SPOUSE_TOKENS.has(b)) return resultOf('child_spouse_neutral')
    if (SIBLING_TOKENS.has(a) && SPOUSE_TOKENS.has(b)) return resultOf('sibling_spouse_neutral')
    if (SPOUSE_TOKENS.has(a) && SIBLING_TOKENS.has(b)) return resultOf('spouse_sibling_neutral')
    if ((a === 'FATHER') && SIBLING_TOKENS.has(b)) return resultOf('father_sibling_neutral')
    if ((a === 'MOTHER') && SIBLING_TOKENS.has(b)) return resultOf('mother_sibling_neutral')
    if (SIBLING_TOKENS.has(a) && CHILD_TOKENS.has(b)) return resultOf('nephew_neutral')
    return resultOf('relative_neutral')
  }

  if (tokens.length === 3) {
    const [a, b, c] = tokens
    if (CHILD_TOKENS.has(c)) {
      if (a === 'FATHER' && (b === 'OLDER_BROTHER' || b === 'YOUNGER_BROTHER')) {
        return cousinResult('tang', c, ctx)
      }
      if (
        (a === 'FATHER' && (b === 'OLDER_SISTER' || b === 'YOUNGER_SISTER')) ||
        (a === 'MOTHER' && SIBLING_TOKENS.has(b))
      ) {
        return cousinResult('biao', c, ctx)
      }
    }
    return resultOf('relative_neutral')
  }

  return resultOf('relative_neutral')
}

/** 把内部路径转成对外可读结构（含人物姓名与关系类型） */
export function pathToPublicSteps(graph, path) {
  if (!Array.isArray(path)) return []
  return path.map(step => {
    const from = graph.persons.get(Number(step.from))
    const to = graph.persons.get(Number(step.to))
    return {
      fromPersonId: Number(step.from),
      toPersonId: Number(step.to),
      fromName: from?.name || '',
      toName: to?.name || '',
      relation: step.rel,
      kind: step.kind || 'biological'
    }
  })
}

/**
 * 对单个目标计算关系（不含个人称呼/姓名降级），返回候选与选择结果：
 * - 多条最短路径得到多个不同明确称谓 → ambiguous（附 candidates）；
 * - 有明确称谓 → 优先明确；否则中性；否则 unresolved。
 */
export function computeRelation(graph, viewerId, targetId) {
  const viewer = graph.persons.get(Number(viewerId))
  const target = graph.persons.get(Number(targetId))
  if (!viewer || !target) {
    return { relationCode: null, resolutionStatus: 'unresolved', relationshipPath: [], computedDisplayNameCode: null, candidates: [] }
  }
  if (viewer.id === target.id) {
    return { relationCode: 'self', resolutionStatus: 'resolved', relationshipPath: [], candidates: [] }
  }
  const paths = findShortestPaths(graph, viewer.id, target.id)
  if (!paths.length) {
    return { relationCode: null, resolutionStatus: 'unresolved', relationshipPath: [], candidates: [] }
  }
  const ctx = { viewer, target }
  const classifications = []
  for (const path of paths) {
    const tokens = buildPathTokens(graph, path)
    if (!tokens) continue
    const cls = classifyTokens(tokens, ctx) || { relationCode: 'relative_neutral', status: 'neutral' }
    classifications.push({ ...cls, tokens, path })
  }
  if (!classifications.length) {
    return { relationCode: null, resolutionStatus: 'unresolved', relationshipPath: [], candidates: [] }
  }
  const exact = classifications.filter(c => c.status === 'resolved')
  if (exact.length) {
    const distinct = [...new Set(exact.map(c => c.relationCode))]
    const chosen = exact[0]
    if (distinct.length > 1) {
      return {
        relationCode: null,
        resolutionStatus: 'ambiguous',
        relationshipPath: pathToPublicSteps(graph, chosen.path),
        candidates: distinct,
        candidatePaths: exact.map(c => ({ relationCode: c.relationCode, path: pathToPublicSteps(graph, c.path) }))
      }
    }
    return {
      relationCode: chosen.relationCode,
      resolutionStatus: 'resolved',
      relationshipPath: pathToPublicSteps(graph, chosen.path),
      candidates: []
    }
  }
  const neutral = classifications[0]
  return {
    relationCode: neutral.relationCode,
    resolutionStatus: neutral.status === 'neutral' ? 'neutral' : 'neutral',
    relationshipPath: pathToPublicSteps(graph, neutral.path),
    candidates: []
  }
}
