// Kinvelin 原型 · 本地化格式化工具（日期 / 时间 / 文件大小 / 数字）
import { i18nState, t } from '../i18n/index.js'

function locale() {
  return i18nState.locale === 'en-US' ? 'en-US' : 'zh-CN'
}

export function toDate(value) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function formatDate(value, options) {
  const date = toDate(value)
  if (!date) return '—'
  try {
    return new Intl.DateTimeFormat(locale(), options || { year: 'numeric', month: 'short', day: 'numeric' }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

export function formatDateTime(value) {
  const date = toDate(value)
  if (!date) return '—'
  try {
    return new Intl.DateTimeFormat(locale(), {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    }).format(date)
  } catch {
    return date.toISOString()
  }
}

export function formatMonth(value) {
  const date = toDate(value)
  if (!date) return ''
  try {
    return new Intl.DateTimeFormat(locale(), { year: 'numeric', month: 'long' }).format(date)
  } catch {
    return date.toISOString().slice(0, 7)
  }
}

/** 相对时间：刚刚 / n 分钟前 / n 小时前 / n 天前；超过 30 天回退为具体日期 */
export function formatRelative(value) {
  const date = toDate(value)
  if (!date) return '—'
  const diffMs = date.getTime() - Date.now()
  const abs = Math.abs(diffMs)
  if (abs < 45 * 1000) return t('common.justNow')
  try {
    const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' })
    const minutes = Math.round(diffMs / 60000)
    if (Math.abs(minutes) < 60) return rtf.format(minutes, 'minute')
    const hours = Math.round(diffMs / 3600000)
    if (Math.abs(hours) < 24) return rtf.format(hours, 'hour')
    const days = Math.round(diffMs / 86400000)
    if (Math.abs(days) < 30) return rtf.format(days, 'day')
    const months = Math.round(days / 30)
    if (Math.abs(months) < 12) return rtf.format(months, 'month')
    return rtf.format(Math.round(days / 365), 'year')
  } catch {
    return formatDate(date)
  }
}

export function formatNumber(value) {
  try {
    return new Intl.NumberFormat(locale()).format(Number(value) || 0)
  } catch {
    return String(Number(value) || 0)
  }
}

/** 文件大小本地化：B / KB / MB，保留合适小数位 */
export function formatBytes(bytes) {
  const num = Number(bytes)
  if (!Number.isFinite(num) || num < 0) return '—'
  if (num < 1024) return `${formatNumber(Math.round(num))} B`
  const kb = num / 1024
  if (kb < 1024) return `${formatNumber(Math.round(kb))} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${formatNumber(mb.toFixed(mb >= 10 ? 0 : 1))} MB`
  return `${formatNumber((mb / 1024).toFixed(1))} GB`
}

/** 头像文字：中文取首字，英文取前两个词首字母 */
export function initials(name) {
  const text = String(name || '').trim()
  if (!text) return '?'
  if (/[\u3400-\u9fff]/.test(text)) return text.replace(/\s+/g, '').slice(0, 1)
  const parts = text.split(/\s+/).filter(Boolean)
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
}

/** 分月分组（按本地时区，用于相册详情时间轴） */
export function monthKey(value) {
  const date = toDate(value)
  if (!date) return 'unknown'
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function daysUntil(value) {
  const date = toDate(value)
  if (!date) return null
  return Math.ceil((date.getTime() - Date.now()) / 86400000)
}
