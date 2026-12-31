/**
 * W13 动态亲属称谓：稳定关系编码与多语言显示字典。
 *
 * 约定：
 * - relationCode 是写入接口/持久化的稳定编码，不随语言变化；
 * - 中文（zh）与英文（en）使用独立显示字典；新增语言只需在 KINSHIP_DICTIONARIES 增加一套同编码字典；
 * - 「中性称谓」用于信息不足（性别未知、年龄未知、多条路径冲突等）时的降级显示，
 *   绝不在信息不足时凭空推断性别/年龄/称谓。
 */

export const DICTIONARY_VERSION = 'w13-kinship-v1'
export const DEFAULT_LOCALE = 'zh-CN'

export const RESOLUTION_STATUS = Object.freeze({
  RESOLVED: 'resolved', // 明确称谓
  NEUTRAL: 'neutral', // 中性降级称谓（信息不足）
  AMBIGUOUS: 'ambiguous', // 多条最短路径给出互相冲突的称谓
  UNRESOLVED: 'unresolved', // 关系图中没有可达路径
  VIEWER_UNLINKED: 'viewer_unlinked' // 当前账号尚未确认关联到家庭人物，无法计算称谓
})

export const DISPLAY_SOURCE = Object.freeze({
  CUSTOM_ALIAS: 'custom_alias',
  COMPUTED: 'computed',
  PERSON_NAME: 'person_name'
})

export const KINSHIP_DICTIONARIES = {
  zh: {
    self: '我',
    father: '父亲',
    mother: '母亲',
    parent_neutral: '长辈',
    stepfather: '继父',
    stepmother: '继母',
    step_parent_neutral: '继亲',
    adoptive_father: '养父',
    adoptive_mother: '养母',
    adoptive_parent_neutral: '养亲',
    son: '儿子',
    daughter: '女儿',
    child_neutral: '子女',
    stepchild_neutral: '继子女',
    adoptive_child_neutral: '养子女',
    husband: '丈夫',
    wife: '妻子',
    spouse_neutral: '配偶',
    older_brother: '哥哥',
    older_sister: '姐姐',
    younger_brother: '弟弟',
    younger_sister: '妹妹',
    sibling_neutral: '兄弟姐妹',
    paternal_grandfather: '爷爷',
    paternal_grandmother: '奶奶',
    maternal_grandfather: '外公',
    maternal_grandmother: '外婆',
    grandparent_neutral: '祖辈',
    paternal_grandson: '孙子',
    paternal_granddaughter: '孙女',
    maternal_grandson: '外孙',
    maternal_granddaughter: '外孙女',
    grandchild_neutral: '孙辈',
    uncle_paternal_elder: '伯伯',
    uncle_paternal_younger: '叔叔',
    aunt_paternal: '姑姑',
    uncle_maternal: '舅舅',
    aunt_maternal: '姨妈',
    father_sibling_neutral: '父辈亲属',
    mother_sibling_neutral: '母辈亲属',
    brother_son: '侄子',
    brother_daughter: '侄女',
    sister_son: '外甥',
    sister_daughter: '外甥女',
    nephew_neutral: '侄辈',
    cousin_paternal_older_male: '堂哥',
    cousin_paternal_younger_male: '堂弟',
    cousin_paternal_older_female: '堂姐',
    cousin_paternal_younger_female: '堂妹',
    cousin_paternal_neutral: '堂亲',
    cousin_maternal_older_male: '表哥',
    cousin_maternal_younger_male: '表弟',
    cousin_maternal_older_female: '表姐',
    cousin_maternal_younger_female: '表妹',
    cousin_maternal_neutral: '表亲',
    father_in_law: '岳父',
    mother_in_law: '岳母',
    husband_father: '公公',
    husband_mother: '婆婆',
    spouse_father_neutral: '配偶的父亲',
    spouse_mother_neutral: '配偶的母亲',
    son_wife: '儿媳',
    daughter_husband: '女婿',
    child_spouse_neutral: '子女的配偶',
    older_brother_wife: '嫂子',
    younger_brother_wife: '弟媳',
    older_sister_husband: '姐夫',
    younger_sister_husband: '妹夫',
    sibling_spouse_neutral: '兄弟姐妹的配偶',
    husband_older_brother: '大伯子',
    husband_younger_brother: '小叔子',
    husband_older_sister: '大姑子',
    husband_younger_sister: '小姑子',
    wife_older_brother: '大舅子',
    wife_younger_brother: '小舅子',
    wife_older_sister: '大姨子',
    wife_younger_sister: '小姨子',
    spouse_sibling_neutral: '配偶的兄弟姐妹',
    relative_neutral: '亲属'
  },
  en: {
    self: 'Me',
    father: 'Father',
    mother: 'Mother',
    parent_neutral: 'Parent (gender unconfirmed)',
    stepfather: 'Stepfather',
    stepmother: 'Stepmother',
    step_parent_neutral: 'Step-parent (gender unconfirmed)',
    adoptive_father: 'Adoptive father',
    adoptive_mother: 'Adoptive mother',
    adoptive_parent_neutral: 'Adoptive parent (gender unconfirmed)',
    son: 'Son',
    daughter: 'Daughter',
    child_neutral: 'Child (gender unconfirmed)',
    stepchild_neutral: 'Stepchild',
    adoptive_child_neutral: 'Adopted child',
    husband: 'Husband',
    wife: 'Wife',
    spouse_neutral: 'Spouse (gender unconfirmed)',
    older_brother: 'Older brother',
    older_sister: 'Older sister',
    younger_brother: 'Younger brother',
    younger_sister: 'Younger sister',
    sibling_neutral: 'Sibling (age/gender unconfirmed)',
    paternal_grandfather: 'Paternal grandfather',
    paternal_grandmother: 'Paternal grandmother',
    maternal_grandfather: 'Maternal grandfather',
    maternal_grandmother: 'Maternal grandmother',
    grandparent_neutral: 'Grandparent (unconfirmed)',
    paternal_grandson: 'Son’s son (grandson)',
    paternal_granddaughter: 'Son’s daughter (granddaughter)',
    maternal_grandson: 'Daughter’s son (maternal grandson)',
    maternal_granddaughter: 'Daughter’s daughter (maternal granddaughter)',
    grandchild_neutral: 'Grandchild (unconfirmed)',
    uncle_paternal_elder: "Father's older brother",
    uncle_paternal_younger: "Father's younger brother",
    aunt_paternal: "Father's sister",
    uncle_maternal: "Mother's brother",
    aunt_maternal: "Mother's sister",
    father_sibling_neutral: "Father's sibling (unconfirmed)",
    mother_sibling_neutral: "Mother's sibling (unconfirmed)",
    brother_son: "Brother's son (nephew)",
    brother_daughter: "Brother's daughter (niece)",
    sister_son: "Sister's son (nephew)",
    sister_daughter: "Sister's daughter (niece)",
    nephew_neutral: 'Nephew/Niece (unconfirmed)',
    cousin_paternal_older_male: 'Older paternal male cousin',
    cousin_paternal_younger_male: 'Younger paternal male cousin',
    cousin_paternal_older_female: 'Older paternal female cousin',
    cousin_paternal_younger_female: 'Younger paternal female cousin',
    cousin_paternal_neutral: 'Paternal cousin (age unconfirmed)',
    cousin_maternal_older_male: 'Older cousin (biao)',
    cousin_maternal_younger_male: 'Younger cousin (biao)',
    cousin_maternal_older_female: 'Older female cousin (biao)',
    cousin_maternal_younger_female: 'Younger female cousin (biao)',
    cousin_maternal_neutral: 'Cousin (biao, age unconfirmed)',
    father_in_law: 'Father-in-law (wife’s father)',
    mother_in_law: 'Mother-in-law (wife’s mother)',
    husband_father: "Husband's father",
    husband_mother: "Husband's mother",
    spouse_father_neutral: "Spouse's father (unconfirmed)",
    spouse_mother_neutral: "Spouse's mother (unconfirmed)",
    son_wife: "Son's wife (daughter-in-law)",
    daughter_husband: "Daughter's husband (son-in-law)",
    child_spouse_neutral: "Child's spouse (unconfirmed)",
    older_brother_wife: "Older brother's wife (sister-in-law)",
    younger_brother_wife: "Younger brother's wife (sister-in-law)",
    older_sister_husband: "Older sister's husband (brother-in-law)",
    younger_sister_husband: "Younger sister's husband (brother-in-law)",
    sibling_spouse_neutral: "Sibling's spouse (unconfirmed)",
    husband_older_brother: "Husband's older brother",
    husband_younger_brother: "Husband's younger brother",
    husband_older_sister: "Husband's older sister",
    husband_younger_sister: "Husband's younger sister",
    wife_older_brother: "Wife's older brother",
    wife_younger_brother: "Wife's younger brother",
    wife_older_sister: "Wife's older sister",
    wife_younger_sister: "Wife's younger sister",
    spouse_sibling_neutral: "Spouse's sibling (unconfirmed)",
    relative_neutral: 'Relative'
  }
}

/** 中性降级编码集合：命中这些编码时 resolutionStatus 必须为 neutral */
export const NEUTRAL_RELATION_CODES = new Set([
  'parent_neutral',
  'step_parent_neutral',
  'adoptive_parent_neutral',
  'child_neutral',
  'stepchild_neutral',
  'adoptive_child_neutral',
  'spouse_neutral',
  'sibling_neutral',
  'grandparent_neutral',
  'grandchild_neutral',
  'father_sibling_neutral',
  'mother_sibling_neutral',
  'nephew_neutral',
  'cousin_paternal_neutral',
  'cousin_maternal_neutral',
  'spouse_father_neutral',
  'spouse_mother_neutral',
  'child_spouse_neutral',
  'sibling_spouse_neutral',
  'spouse_sibling_neutral',
  'relative_neutral'
])

/**
 * 归一化 locale：
 * - zh* / 空 → zh-CN
 * - en* → en
 * - 未支持语言回退到 zh-CN，并返回 fallback:true（保留扩展位，不伪造该语言文案）
 */
export function normalizeLocale(locale) {
  const raw = String(locale == null ? '' : locale).trim().toLowerCase()
  if (!raw) return { lang: 'zh', locale: 'zh-CN', fallback: false }
  if (raw === 'zh' || raw.startsWith('zh-') || raw.startsWith('zh_')) {
    return { lang: 'zh', locale: raw.startsWith('zh-tw') || raw.startsWith('zh-hk') ? 'zh-CN' : 'zh-CN', fallback: false }
  }
  if (raw === 'en' || raw.startsWith('en-') || raw.startsWith('en_')) {
    return { lang: 'en', locale: 'en', fallback: false }
  }
  return { lang: 'zh', locale: 'zh-CN', fallback: true }
}

export function isKnownRelationCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(KINSHIP_DICTIONARIES.zh, code)
}

/** 返回稳定编码对应的显示文案；未登记语言回退中文，编码不存在返回 null（绝不编造称谓） */
export function getKinshipLabel(code, locale = DEFAULT_LOCALE) {
  if (!isKnownRelationCode(code)) return null
  const { lang } = normalizeLocale(locale)
  const dict = KINSHIP_DICTIONARIES[lang] || KINSHIP_DICTIONARIES.zh
  return dict[code] ?? KINSHIP_DICTIONARIES.zh[code] ?? null
}

export function supportedLocales() {
  return Object.keys(KINSHIP_DICTIONARIES).map(lang => (lang === 'zh' ? 'zh-CN' : lang))
}
