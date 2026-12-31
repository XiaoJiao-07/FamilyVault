// M12.4 首页动态数据：往年今日按日期匹配、纪念日按下一个发生日排序。
// 纯函数，不依赖固定下标；照片不足/为空/日期无效时返回空结果，由界面显示空状态。

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})/
export function parseDateParts(value) {
  const m = DATE_RE.exec(String(value || ''))
  if (!m) return null
  const year = +m[1], month = +m[2], day = +m[3]
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return { year, month, day }
}

// 往年今日：往年同月同日的照片，最近年份在前；今年的照片不算“往年”。
export function onThisDay(photos, today = new Date()) {
  if (!Array.isArray(photos)) return []
  return photos
    .map(p => ({ p, d: parseDateParts(p?.date) }))
    .filter(({ d }) => d && d.year < today.getFullYear()
      && d.month === today.getMonth() + 1 && d.day === today.getDate())
    .sort((a, b) => b.d.year - a.d.year)
    .map(({ p }) => p)
}

function occurrenceInYear(month, day, year) {
  // 2 月 29 日在非闰年落到 2 月 28 日，避免滚到 3 月 1 日。
  const lastDay = new Date(year, month, 0).getDate()
  return new Date(year, month - 1, Math.min(day, lastDay))
}
const pad = n => String(n).padStart(2, '0')
export const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

// 即将到来的纪念日：以下一个发生日（今年已过则明年）计算剩余天数后排序。
export function upcomingAnniversaries(list, today = new Date(), limit = 2) {
  if (!Array.isArray(list)) return []
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  return list
    .map(a => {
      const d = parseDateParts(a?.date)
      if (!d) return null
      let next = occurrenceInYear(d.month, d.day, start.getFullYear())
      if (next < start) next = occurrenceInYear(d.month, d.day, start.getFullYear() + 1)
      return { ...a, nextDate: isoDate(next), days: Math.round((next - start) / 86400000) }
    })
    .filter(Boolean)
    .sort((a, b) => a.days - b.days)
    .slice(0, limit)
}
