// R51 主题：浅色/深色真实切换，偏好存 yingqin_theme（新增键，已在测试白名单登记）
import { ref } from 'vue'
export const THEME_STORAGE_KEY = 'yingqin_theme'
export const theme = ref('light')
export function initTheme(){ try{ const v=localStorage.getItem(THEME_STORAGE_KEY); if(v==='dark'||v==='light') theme.value=v }catch{} applyTheme() }
export function applyTheme(){ document.documentElement.dataset.theme = theme.value }
export function toggleTheme(){ theme.value = theme.value==='dark' ? 'light' : 'dark'; try{ localStorage.setItem(THEME_STORAGE_KEY, theme.value) }catch{} applyTheme() }
