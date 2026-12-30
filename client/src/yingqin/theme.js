// Yingqin 主题（M05）：浅色/深色，偏好存 yingqin_theme（与原型同一键）。
// 只作用于 .yq-scope 根节点（data-theme 属性），不改 documentElement，
// 避免开关关闭或旧页面在场时被新主题污染。
import { ref } from 'vue'

export const THEME_STORAGE_KEY = 'yingqin_theme'
export const theme = ref('light')

export function initTheme() {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY)
    if (v === 'dark' || v === 'light') theme.value = v
  } catch { /* 存储不可读时用浅色 */ }
  try { document.documentElement.dataset.theme = theme.value } catch { /* ignore */ }
  return theme.value
}

export function applyThemeTo(el) {
  if (el) el.dataset.theme = theme.value
}

export function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  try { localStorage.setItem(THEME_STORAGE_KEY, theme.value); document.documentElement.dataset.theme = theme.value } catch { /* ignore */ }
  return theme.value
}
