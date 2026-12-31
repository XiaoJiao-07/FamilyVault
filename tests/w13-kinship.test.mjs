// W13 动态亲属称谓：字典 + 推理引擎纯函数单测（不依赖数据库/HTTP）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_LOCALE,
  DICTIONARY_VERSION,
  KINSHIP_DICTIONARIES,
  NEUTRAL_RELATION_CODES,
  RESOLUTION_STATUS,
  getKinshipLabel,
  isKnownRelationCode,
  normalizeLocale,
  supportedLocales
} from '../server/src/services/kinship/dictionary.js'
import {
  buildKinshipGraph,
  classifyTokens,
  compareBirthOrder,
  computeRelation,
  findShortestPaths,
  parseBirthDate
} from '../server/src/services/kinship/graph.js'

function makeGraph(persons, rels) {
  return buildKinshipGraph({ persons, relationships: rels })
}

function P(id, displayName, gender, birthDate) {
  return { id, displayName, gender, birthDate: birthDate ?? null }
}

function R(fromPersonId, toPersonId, relationType) {
  return { fromPersonId, toPersonId, relationType }
}

function relationOf(graph, from, to) {
  return computeRelation(graph, from, to)
}

// ---------------------------------------------------------------------------
// 字典与 locale
// ---------------------------------------------------------------------------
test('W13 字典：稳定编码在 zh/en 两套字典中键集合完全一致且无空文案', () => {
  assert.equal(DICTIONARY_VERSION, 'w13-kinship-v1')
  const zhCodes = Object.keys(KINSHIP_DICTIONARIES.zh).sort()
  const enCodes = Object.keys(KINSHIP_DICTIONARIES.en).sort()
  assert.deepEqual(enCodes, zhCodes, 'en 字典必须与 zh 字典编码一一对应')
  for (const code of zhCodes) {
    assert.ok(String(KINSHIP_DICTIONARIES.zh[code]).trim(), `zh 缺少 ${code} 文案`)
    assert.ok(String(KINSHIP_DICTIONARIES.en[code]).trim(), `en 缺少 ${code} 文案`)
  }
  for (const code of NEUTRAL_RELATION_CODES) {
    assert.ok(isKnownRelationCode(code), `中性编码 ${code} 必须在字典中登记`)
  }
  assert.deepEqual(supportedLocales(), ['zh-CN', 'en'])
})

test('W13 字典：locale 归一化（中英独立、未知语言回退中文且标记 fallback）', () => {
  assert.deepEqual(normalizeLocale(DEFAULT_LOCALE), { lang: 'zh', locale: 'zh-CN', fallback: false })
  assert.deepEqual(normalizeLocale(''), { lang: 'zh', locale: 'zh-CN', fallback: false })
  assert.deepEqual(normalizeLocale('zh'), { lang: 'zh', locale: 'zh-CN', fallback: false })
  assert.deepEqual(normalizeLocale('zh-CN'), { lang: 'zh', locale: 'zh-CN', fallback: false })
  assert.deepEqual(normalizeLocale('zh-TW'), { lang: 'zh', locale: 'zh-CN', fallback: false })
  assert.deepEqual(normalizeLocale('en'), { lang: 'en', locale: 'en', fallback: false })
  assert.deepEqual(normalizeLocale('en-US'), { lang: 'en', locale: 'en', fallback: false })
  assert.deepEqual(normalizeLocale('fr-FR'), { lang: 'zh', locale: 'zh-CN', fallback: true })
  assert.deepEqual(normalizeLocale('ja'), { lang: 'zh', locale: 'zh-CN', fallback: true })

  assert.equal(getKinshipLabel('father', 'zh-CN'), '父亲')
  assert.equal(getKinshipLabel('father', 'en-US'), 'Father')
  assert.equal(getKinshipLabel('paternal_grandfather', 'zh-CN'), '爷爷')
  assert.equal(getKinshipLabel('paternal_grandfather', 'en'), 'Paternal grandfather')
  assert.equal(getKinshipLabel('father', 'fr-FR'), '父亲', '未支持语言回退中文')
  assert.equal(getKinshipLabel('not_a_relation_code', 'zh-CN'), null, '未登记编码返回 null，不编造称谓')
  assert.equal(isKnownRelationCode('relative_neutral'), true)
  assert.equal(isKnownRelationCode('__proto__'), false)
})

// ---------------------------------------------------------------------------
// 出生日期与年龄比较
// ---------------------------------------------------------------------------
test('W13 年龄比较：只按显式日期比较，不猜测未知日期', () => {
  assert.deepEqual(parseBirthDate('1990'), { y: 1990, m: null, d: null })
  assert.deepEqual(parseBirthDate('1990-05'), { y: 1990, m: 5, d: null })
  assert.deepEqual(parseBirthDate('1990-05-01'), { y: 1990, m: 5, d: 1 })
  assert.equal(parseBirthDate('1990/05/01'), null)
  assert.equal(parseBirthDate(''), null)
  assert.equal(parseBirthDate(null), null)

  assert.equal(compareBirthOrder('1986-01-10', '1990-05-01'), 'older')
  assert.equal(compareBirthOrder('1995-09-20', '1990-05-01'), 'younger')
  assert.equal(compareBirthOrder('1990-05', '1990-05-01'), 'unknown', '同年同月精度不足，无法比较')
  assert.equal(compareBirthOrder('1990', '1990'), 'unknown')
  assert.equal(compareBirthOrder('1990-05-01', '1990-05-01'), 'same')
  assert.equal(compareBirthOrder(null, '1990-05-01'), 'unknown')
  assert.equal(compareBirthOrder('1990-05-01', 'not-a-date'), 'unknown')
})

// ---------------------------------------------------------------------------
// 主家族图：核心与扩展亲属称谓矩阵
// ---------------------------------------------------------------------------
function buildMainFamily() {
  const persons = [
    P(1, '我本人', 'male', '1990-05-01'),
    P(2, '父亲', 'male', '1960-03-02'),
    P(3, '母亲', 'female', '1962-07-08'),
    P(4, '哥哥', 'male', '1986-01-10'),
    P(5, '妹妹', 'female', '1995-09-20'),
    P(6, '爷爷', 'male', '1935-01-01'),
    P(7, '奶奶', 'female', '1937-04-04'),
    P(8, '外公', 'male', '1933-02-02'),
    P(9, '外婆', 'female', '1938-06-15'),
    P(10, '妻子', 'female', '1991-02-14'),
    P(11, '儿子', 'male', '2015-03-03'),
    P(12, '女儿', 'female', '2017-08-08'),
    P(13, '伯伯', 'male', '1955-01-01'),
    P(14, '叔叔', 'male', '1965-05-05'),
    P(15, '姑姑', 'female', '1968-08-08'),
    P(16, '舅舅', 'male', '1961-01-01'),
    P(17, '姨妈', 'female', '1965-02-02'),
    P(18, '堂哥', 'male', '1988-06-06'),
    P(19, '表妹', 'female', '1992-03-03'),
    P(20, '嫂子', 'female', '1987-07-07'),
    P(21, '妹夫', 'male', '1993-01-01'),
    P(22, '岳父', 'male', '1963-03-03'),
    P(23, '岳母', 'female', '1965-04-04'),
    P(24, '侄子', 'male', '2010-10-10'),
    P(25, '外甥女', 'female', '2018-01-01')
  ]
  const rels = [
    { fromPersonId: 6, toPersonId: 2, relationType: 'parent' },
    { fromPersonId: 7, toPersonId: 2, relationType: 'parent' },
    { fromPersonId: 6, toPersonId: 13, relationType: 'parent' },
    { fromPersonId: 7, toPersonId: 13, relationType: 'parent' },
    { fromPersonId: 6, toPersonId: 14, relationType: 'parent' },
    { fromPersonId: 7, toPersonId: 14, relationType: 'parent' },
    { fromPersonId: 6, toPersonId: 15, relationType: 'parent' },
    { fromPersonId: 7, toPersonId: 15, relationType: 'parent' },
    { fromPersonId: 8, toPersonId: 3, relationType: 'parent' },
    { fromPersonId: 9, toPersonId: 3, relationType: 'parent' },
    { fromPersonId: 8, toPersonId: 16, relationType: 'parent' },
    { fromPersonId: 9, toPersonId: 16, relationType: 'parent' },
    { fromPersonId: 8, toPersonId: 17, relationType: 'parent' },
    { fromPersonId: 9, toPersonId: 17, relationType: 'parent' },
    { fromPersonId: 2, toPersonId: 1, relationType: 'parent' },
    { fromPersonId: 3, toPersonId: 1, relationType: 'parent' },
    { fromPersonId: 2, toPersonId: 4, relationType: 'parent' },
    { fromPersonId: 3, toPersonId: 4, relationType: 'parent' },
    { fromPersonId: 2, toPersonId: 5, relationType: 'parent' },
    { fromPersonId: 3, toPersonId: 5, relationType: 'parent' },
    { fromPersonId: 2, toPersonId: 3, relationType: 'spouse' },
    { fromPersonId: 1, toPersonId: 10, relationType: 'spouse' },
    { fromPersonId: 1, toPersonId: 11, relationType: 'parent' },
    { fromPersonId: 10, toPersonId: 11, relationType: 'parent' },
    { fromPersonId: 1, toPersonId: 12, relationType: 'parent' },
    { fromPersonId: 10, toPersonId: 12, relationType: 'parent' },
    { fromPersonId: 14, toPersonId: 18, relationType: 'parent' },
    { fromPersonId: 17, toPersonId: 19, relationType: 'parent' },
    { fromPersonId: 4, toPersonId: 20, relationType: 'spouse' },
    { fromPersonId: 5, toPersonId: 21, relationType: 'spouse' },
    { fromPersonId: 22, toPersonId: 10, relationType: 'parent' },
    { fromPersonId: 23, toPersonId: 10, relationType: 'parent' },
    { fromPersonId: 4, toPersonId: 24, relationType: 'parent' },
    { fromPersonId: 5, toPersonId: 25, relationType: 'parent' }
  ]
  return { persons, rels }
}

test('W13 称谓推理：本人视角（核心 + 扩展亲属 + 堂表 + 姻亲）', () => {
  const { persons, rels } = buildMainFamily()
  const g = makeGraph(persons, rels)
  const expected = [
    [1, 'self', '我'],
    [2, 'father', '父亲'],
    [3, 'mother', '母亲'],
    [4, 'older_brother', '哥哥'],
    [5, 'younger_sister', '妹妹'],
    [6, 'paternal_grandfather', '爷爷'],
    [7, 'paternal_grandmother', '奶奶'],
    [8, 'maternal_grandfather', '外公'],
    [9, 'maternal_grandmother', '外婆'],
    [10, 'wife', '妻子'],
    [11, 'son', '儿子'],
    [12, 'daughter', '女儿'],
    [13, 'uncle_paternal_elder', '伯伯'],
    [14, 'uncle_paternal_younger', '叔叔'],
    [15, 'aunt_paternal', '姑姑'],
    [16, 'uncle_maternal', '舅舅'],
    [17, 'aunt_maternal', '姨妈'],
    [18, 'cousin_paternal_older_male', '堂哥'],
    [19, 'cousin_maternal_younger_female', '表妹'],
    [20, 'older_brother_wife', '嫂子'],
    [21, 'younger_sister_husband', '妹夫'],
    [22, 'father_in_law', '岳父'],
    [23, 'mother_in_law', '岳母'],
    [24, 'brother_son', '侄子'],
    [25, 'sister_daughter', '外甥女']
  ]
  for (const [targetId, code, label] of expected) {
    const r = relationOf(g, 1, targetId)
    assert.equal(r.relationCode, code, `目标 ${targetId} 应得 ${code}，实际 ${r.relationCode}（${JSON.stringify(r.candidates)}）`)
    assert.equal(r.resolutionStatus, 'resolved', `目标 ${targetId} 状态应为 resolved`)
    assert.equal(getKinshipLabel(r.relationCode, 'zh-CN'), label)
    if (targetId !== 1) {
      assert.ok(r.relationshipPath.length >= 1, `目标 ${targetId} 应返回关系路径`)
      assert.ok(r.relationshipPath.every(step => step.fromPersonId && step.toPersonId && step.fromName && step.toName))
    }
  }
  // 关系路径首步必须从观察者出发、末步到达目标（方向回归保护）
  const toDad = relationOf(g, 1, 2)
  assert.deepEqual(toDad.relationshipPath.map(s => [s.fromPersonId, s.toPersonId, s.relation]), [[1, 2, 'parent']])
  const toGrandpa = relationOf(g, 1, 6)
  assert.deepEqual(toGrandpa.relationshipPath.map(s => [s.fromPersonId, s.toPersonId, s.relation]), [[1, 2, 'parent'], [2, 6, 'parent']])
})

test('W13 称谓推理：父亲/母亲/哥哥/妹妹/爷爷/外婆/妻子/儿子 多视角互查', () => {
  const { persons, rels } = buildMainFamily()
  const g = makeGraph(persons, rels)
  const check = (viewer, target, code) => {
    const r = relationOf(g, viewer, target)
    assert.equal(r.relationCode, code, `视角 ${viewer} → 目标 ${target} 应为 ${code}，实际 ${r.relationCode}`)
  }

  // 父亲视角
  check(2, 1, 'son')
  check(2, 4, 'son')
  check(2, 5, 'daughter')
  check(2, 10, 'son_wife')
  check(2, 11, 'paternal_grandson')
  check(2, 12, 'paternal_granddaughter')
  check(2, 13, 'older_brother')
  check(2, 14, 'younger_brother')
  check(2, 15, 'younger_sister')
  check(2, 9, 'mother_in_law')

  // 母亲视角
  check(3, 1, 'son')
  check(3, 2, 'husband')
  check(3, 4, 'son')
  check(3, 5, 'daughter')
  check(3, 9, 'mother')
  check(3, 6, 'husband_father')
  check(3, 7, 'husband_mother')

  // 哥哥视角
  check(4, 1, 'younger_brother')
  check(4, 5, 'younger_sister')
  check(4, 2, 'father')
  check(4, 3, 'mother')
  check(4, 24, 'son')

  // 妹妹视角
  check(5, 1, 'older_brother')
  check(5, 4, 'older_brother')
  check(5, 2, 'father')
  check(5, 3, 'mother')
  check(5, 25, 'daughter')

  // 爷爷视角（孙辈 = 自己子女的子女；曾孙辈超范围降级中性，不编造）
  check(6, 2, 'son')
  check(6, 1, 'paternal_grandson')
  check(6, 4, 'paternal_grandson')
  check(6, 5, 'paternal_granddaughter')
  check(6, 14, 'son')
  check(6, 12, 'relative_neutral')

  // 外婆视角（母系：外孙/外孙女）
  check(9, 3, 'daughter')
  check(9, 1, 'maternal_grandson')
  check(9, 5, 'maternal_granddaughter')

  // 妻子视角（丈夫、公婆、夫之兄弟姐妹）
  check(10, 1, 'husband')
  check(10, 2, 'husband_father')
  check(10, 3, 'husband_mother')
  check(10, 4, 'husband_older_brother')
  check(10, 5, 'husband_younger_sister')
  check(10, 11, 'son')
  check(10, 12, 'daughter')

  // 儿子视角（父系/母系祖辈、伯叔姑；曾祖辈超范围降级中性）
  check(11, 1, 'father')
  check(11, 10, 'mother')
  check(11, 2, 'paternal_grandfather')
  check(11, 3, 'paternal_grandmother')
  check(11, 23, 'maternal_grandmother')
  check(11, 22, 'maternal_grandfather')
  check(11, 6, 'relative_neutral')
  check(11, 4, 'uncle_paternal_elder')
  check(11, 5, 'aunt_paternal')
})

test('W13 称谓推理：孙辈内外区分（儿子之子女 vs 女儿之子女）', () => {
  const persons = [
    P(1, '祖辈', 'female', '1940'),
    P(2, '儿子', 'male', '1970'),
    P(3, '女儿', 'female', '1972'),
    P(4, '孙子', 'male', '2000'),
    P(5, '孙女', 'female', '2002'),
    P(6, '外孙', 'male', '2005'),
    P(7, '外孙女', 'female', '2007')
  ]
  const rels = [
    R(1, 2, 'parent'), R(1, 3, 'parent'),
    R(2, 4, 'parent'), R(2, 5, 'parent'),
    R(3, 6, 'parent'), R(3, 7, 'parent')
  ]
  const g = makeGraph(persons, rels)
  const cases = [
    [4, 'paternal_grandson', '孙子'],
    [5, 'paternal_granddaughter', '孙女'],
    [6, 'maternal_grandson', '外孙'],
    [7, 'maternal_granddaughter', '外孙女']
  ]
  for (const [target, code, label] of cases) {
    const r = relationOf(g, 1, target)
    assert.equal(r.relationCode, code)
    assert.equal(getKinshipLabel(r.relationCode, 'zh-CN'), label)
  }
  // 对称互查：孙子看祖母
  assert.equal(relationOf(g, 4, 1).relationCode, 'paternal_grandmother')
  // 外孙看外祖母
  assert.equal(relationOf(g, 6, 1).relationCode, 'maternal_grandmother')
})

// ---------------------------------------------------------------------------
// 信息不足降级：不推断性别/年龄
// ---------------------------------------------------------------------------
test('W13 降级：性别未知 → 中性称谓，绝不猜测父母/子女性别', () => {
  const persons = [
    P(1, '本人', 'male', '1990'),
    P(2, '未知性别的父母', null, '1960'),
    P(3, '未知性别的子女', null, '2015'),
    P(4, '未知性别的配偶', null, '1991'),
    P(5, '未知性别的兄弟姐妹', null, '1988')
  ]
  const rels = [
    R(2, 1, 'parent'),
    R(1, 3, 'parent'),
    R(1, 4, 'spouse'),
    R(2, 5, 'parent')
  ]
  const g = makeGraph(persons, rels)
  const parent = relationOf(g, 1, 2)
  assert.equal(parent.relationCode, 'parent_neutral')
  assert.equal(parent.resolutionStatus, 'neutral')
  assert.equal(getKinshipLabel(parent.relationCode, 'zh-CN'), '长辈')

  const child = relationOf(g, 1, 3)
  assert.equal(child.relationCode, 'child_neutral')
  assert.equal(child.resolutionStatus, 'neutral')

  const spouse = relationOf(g, 1, 4)
  assert.equal(spouse.relationCode, 'spouse_neutral')
  assert.equal(spouse.resolutionStatus, 'neutral')

  const sibling = relationOf(g, 1, 5)
  assert.equal(sibling.relationCode, 'sibling_neutral')
  assert.equal(sibling.resolutionStatus, 'neutral')

  // 配偶性别未知时，配偶父母只能为中性「配偶的父亲/母亲」
  const g2 = makeGraph([
    P(1, '本人', 'male'),
    P(2, '配偶', null),
    P(3, '配偶之父', 'male')
  ], [R(1, 2, 'spouse'), R(3, 2, 'parent')])
  const sp = relationOf(g2, 1, 3)
  assert.equal(sp.relationCode, 'spouse_father_neutral')
  assert.equal(sp.resolutionStatus, 'neutral')
})

test('W13 降级：年龄未知/相同 → 兄弟姐妹与堂表使用中性称谓', () => {
  const persons = [
    P(1, '本人', 'male', '1990-05-01'),
    P(2, '无出生日期的哥哥', 'male', null),
    P(3, '同年同日出生的兄弟', 'male', '1990-05-01'),
    P(4, '父亲', 'male', '1960-01-01'),
    P(5, '叔叔', 'male', '1965-01-01'),
    P(6, '堂弟（无出生日期）', 'male', null),
    P(7, '未知性别父母', null, '1930')
  ]
  const rels = [
    R(4, 1, 'parent'), R(4, 2, 'parent'), R(4, 3, 'parent'),
    R(7, 4, 'parent'), R(7, 5, 'parent'),
    R(5, 6, 'parent')
  ]
  const g = makeGraph(persons, rels)
  const noBirth = relationOf(g, 1, 2)
  assert.equal(noBirth.relationCode, 'sibling_neutral')
  assert.equal(noBirth.resolutionStatus, 'neutral')

  const sameDay = relationOf(g, 1, 3)
  assert.equal(sameDay.relationCode, 'sibling_neutral')
  assert.equal(sameDay.resolutionStatus, 'neutral')

  const cousinUnknownAge = relationOf(g, 1, 6)
  assert.equal(cousinUnknownAge.relationCode, 'cousin_paternal_neutral')
  assert.equal(cousinUnknownAge.resolutionStatus, 'neutral')
  assert.equal(getKinshipLabel(cousinUnknownAge.relationCode, 'zh-CN'), '堂亲')

  // 祖辈性别未知 → grandparent_neutral
  const gp = relationOf(g, 1, 7)
  assert.equal(gp.relationCode, 'grandparent_neutral')
  assert.equal(gp.resolutionStatus, 'neutral')
})

test('W13 降级：关系缺失/不可达 → unresolved，不编造称谓', () => {
  const g = makeGraph([
    P(1, '本人', 'male', '1990'),
    P(2, '陌生人', 'female', '1985'),
    P(3, '无关系边的远亲', null, null)
  ], [])
  const r = relationOf(g, 1, 2)
  assert.equal(r.relationCode, null)
  assert.equal(r.resolutionStatus, 'unresolved')
  assert.deepEqual(r.relationshipPath, [])
  assert.deepEqual(r.candidates, [])
  const r2 = relationOf(g, 1, 3)
  assert.equal(r2.resolutionStatus, 'unresolved')

  // 目标/观察者不在图中：不崩溃，返回 unresolved
  const missing = relationOf(g, 1, 999)
  assert.equal(missing.resolutionStatus, 'unresolved')
  assert.equal(missing.relationCode, null)
})

test('W13 冲突与环路：多最短路径不同明确称谓 → ambiguous；环路/脏边不崩溃', () => {
  // 同一个目标既是父系爷爷又是母系外公（父亲与母亲共享同一父亲）
  const ambiguousGraph = makeGraph([
    P(1, '本人', 'male', '1990'),
    P(2, '父亲', 'male', '1960'),
    P(3, '母亲', 'female', '1962'),
    P(4, '共同长辈', 'male', '1935')
  ], [
    R(2, 1, 'parent'),
    R(3, 1, 'parent'),
    R(4, 2, 'parent'),
    R(4, 3, 'parent')
  ])
  const amb = relationOf(ambiguousGraph, 1, 4)
  assert.equal(amb.resolutionStatus, 'ambiguous')
  assert.equal(amb.relationCode, null)
  assert.deepEqual([...amb.candidates].sort(), ['maternal_grandfather', 'paternal_grandfather'])
  assert.ok(Array.isArray(amb.candidatePaths) && amb.candidatePaths.length === 2)
  for (const cp of amb.candidatePaths) {
    assert.ok(['maternal_grandfather', 'paternal_grandfather'].includes(cp.relationCode))
    assert.equal(cp.path.length, 2)
  }

  // 循环关系（互相为父母）+ 未知端点/自环脏边：不死循环、不崩溃
  const cyclic = makeGraph([
    P(1, '甲', 'male', '1980'),
    P(2, '乙', 'female', '1982'),
    P(3, '丙', null, null)
  ], [
    R(1, 2, 'parent'),
    R(2, 1, 'parent'),
    R(2, 3, 'spouse'),
    R(1, 1, 'parent'),
    R(1, 999, 'parent'),
    R(1, 2, 'not_a_real_type')
  ])
  const c = relationOf(cyclic, 1, 3)
  assert.ok([RESOLUTION_STATUS.RESOLVED, RESOLUTION_STATUS.NEUTRAL, RESOLUTION_STATUS.UNRESOLVED].includes(c.resolutionStatus))
  assert.equal(relationOf(cyclic, 1, 1).relationCode, 'self')
  // 环路下查找有限路径仍能结束
  const paths = findShortestPaths(cyclic, 1, 3)
  assert.ok(Array.isArray(paths))
})

test('W13 路径上限：超出最大深度不继续无限搜索，返回 unresolved', () => {
  const persons = []
  const rels = []
  for (let i = 1; i <= 8; i += 1) persons.push(P(i, `人物${i}`, i % 2 ? 'male' : 'female', String(1940 + i * 5)))
  for (let i = 1; i < 8; i += 1) rels.push(R(i, i + 1, 'parent'))
  const g = makeGraph(persons, rels)
  // 1 → 8 需要 7 步 > MAX_PATH_DEPTH(5)：不返回路径，按 unresolved 降级
  assert.deepEqual(findShortestPaths(g, 1, 8), [])
  const r = relationOf(g, 1, 8)
  assert.equal(r.resolutionStatus, 'unresolved')
  assert.equal(r.relationCode, null)
  // 5 步以内仍可计算（1 → 6 共 5 步，含非血缘多步降级为中性）
  const five = relationOf(g, 1, 6)
  assert.ok(five.resolutionStatus === 'neutral' || five.resolutionStatus === 'resolved')
})

// ---------------------------------------------------------------------------
// 收养/继亲扩展
// ---------------------------------------------------------------------------
test('W13 继亲与收养：一步给精确称谓，多步非血缘降级为中性「亲属」', () => {
  const g = makeGraph([
    P(1, '孩子', 'male', '2010'),
    P(2, '养父', 'male', '1980'),
    P(3, '继母', 'female', '1985'),
    P(4, '养父之父', 'male', '1955'),
    P(5, '养父之母', 'female', '1957')
  ], [
    R(2, 1, 'adoptive_parent'),
    R(3, 1, 'step_parent'),
    R(4, 2, 'parent'),
    R(5, 2, 'parent')
  ])
  const adoptiveFather = relationOf(g, 1, 2)
  assert.equal(adoptiveFather.relationCode, 'adoptive_father')
  assert.equal(adoptiveFather.resolutionStatus, 'resolved')

  const stepMother = relationOf(g, 1, 3)
  assert.equal(stepMother.relationCode, 'stepmother')
  assert.equal(stepMother.resolutionStatus, 'resolved')

  // 收养关系延伸（养父之父）不编造「养祖父」，降级为中性
  const ext = relationOf(g, 1, 4)
  assert.equal(ext.relationCode, 'relative_neutral')
  assert.equal(ext.resolutionStatus, 'neutral')
  assert.equal(getKinshipLabel(ext.relationCode, 'zh-CN'), '亲属')

  // 养父视角看孩子：D 中性编码 adoptive_child_neutral
  const fromAdoptive = relationOf(g, 2, 1)
  assert.equal(fromAdoptive.relationCode, 'adoptive_child_neutral')
  assert.equal(fromAdoptive.resolutionStatus, 'neutral')

  // 未知性别的养父/继母
  const gUnknown = makeGraph([
    P(1, '孩子', 'male', '2010'),
    P(2, '养父（未知性别）', null, '1980'),
    P(3, '继母（未知性别）', null, '1985')
  ], [R(2, 1, 'adoptive_parent'), R(3, 1, 'step_parent')])
  assert.equal(relationOf(gUnknown, 1, 2).relationCode, 'adoptive_parent_neutral')
  assert.equal(relationOf(gUnknown, 1, 2).resolutionStatus, 'neutral')
  assert.equal(relationOf(gUnknown, 1, 3).relationCode, 'step_parent_neutral')
  assert.equal(relationOf(gUnknown, 1, 3).resolutionStatus, 'neutral')
})

test('W13 classifyTokens：空/未知序列不编造', () => {
  assert.equal(classifyTokens([]), null)
  assert.equal(classifyTokens(null), null)
  // 无法归类的 4 步血缘链路 → relative_neutral
  const r = classifyTokens(['FATHER', 'FATHER', 'FATHER', 'FATHER'])
  assert.equal(r.relationCode, 'relative_neutral')
  assert.equal(r.status, 'neutral')
  // 单步未知 token → null
  assert.equal(classifyTokens(['SOMETHING_UNKNOWN']), null)
})
