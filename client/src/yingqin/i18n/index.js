// Yingqin 正式客户端 · 轻量国际化（M05 迁移）（零依赖）
// - 文案与业务代码分离：组件只通过 t(key) 读取；
// - 支持中英文切换、浏览器语言识别、记忆用户偏好；
// - 不修改既有 FamilyVault 本地存储键，语言偏好使用独立键 yingqin_lang（兼容读取旧 kinvelin_lang）。

import { reactive } from 'vue'
import BRAND from '../brand.js'
import zhCN from './zh-CN.js'
import enUS from './en-US.js'

export const MESSAGES = Object.freeze({ 'zh-CN': zhCN, 'en-US': enUS })

export const LOCALES = Object.freeze([
  { code: 'zh-CN', label: '简体中文', short: '中文', intl: 'zh-CN' },
  { code: 'en-US', label: 'English', short: 'EN', intl: 'en-US' }
])

export const LANG_STORAGE_KEY = 'yingqin_lang'
const LEGACY_LANG_STORAGE_KEY = 'kinvelin_lang'

export const i18nState = reactive({ locale: 'zh-CN' })

function readSavedLocale() {
  try {
    return localStorage.getItem(LANG_STORAGE_KEY) || localStorage.getItem(LEGACY_LANG_STORAGE_KEY)
  } catch {
    return null
  }
}

/** 浏览器语言识别：zh* → zh-CN；其他 → en-US；已保存的合法偏好优先 */
export function detectLocale() {
  const saved = readSavedLocale()
  if (saved && MESSAGES[saved]) return saved
  const candidates = []
  try {
    if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages)
    if (navigator.language) candidates.push(navigator.language)
  } catch {
    /* 非浏览器环境 */
  }
  for (const raw of candidates) {
    const lang = String(raw || '').toLowerCase()
    if (lang.startsWith('zh')) return 'zh-CN'
    if (lang.startsWith('en')) return 'en-US'
  }
  return 'en-US'
}

export function setLocale(code, { persist = true } = {}) {
  if (!MESSAGES[code]) return
  i18nState.locale = code
  if (persist) {
    try {
      localStorage.setItem(LANG_STORAGE_KEY, code)
    } catch {
      /* 存储不可写时仅本次会话生效 */
    }
  }
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('lang', code)
  }
}

export function getLocale() {
  return i18nState.locale
}

/** 当前语言的 Intl 区域标识 */
export function intlLocale() {
  return i18nState.locale === 'en-US' ? 'en-US' : 'zh-CN'
}

function interpolate(text, params) {
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (match, name) => {
    const value = params[name]
    return value === undefined || value === null ? match : String(value)
  })
}

/** 翻译函数：读取响应式 i18nState.locale，模板渲染会自动随语言切换更新 */
export function t(key, params) {
  const table = MESSAGES[i18nState.locale] || zhCN
  let text = table[key]
  if (text === undefined) text = zhCN[key]
  if (text === undefined) return key
  return interpolate(text, params)
}

/** 是否有对应文案键（用于错误码映射） */
export function hasMessage(key, locale = i18nState.locale) {
  const table = MESSAGES[locale] || zhCN
  return Object.prototype.hasOwnProperty.call(table, key)
}

/** 业务错误码 → 本地化文案 */
export function errorText(reason, fallback) {
  const key = `errors.${reason}`
  if (hasMessage(key)) return t(key)
  return fallback || t('errors.unknown')
}

/** 文档标题 */
export function applyDocumentTitle(titleKey) {
  if (typeof document === 'undefined') return
  document.title = titleKey ? `${t(titleKey)} · ${BRAND.brandName}` : BRAND.brandName
}

export default { t, setLocale, detectLocale, getLocale, intlLocale, applyDocumentTitle, MESSAGES, LOCALES }
