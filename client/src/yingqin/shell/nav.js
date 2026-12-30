/**
 * M07 统一框架导航模型（纯函数，可测）。
 * 原则：既有功能全部可达、复用既有正式路由，不改 PR#8/#9 业务逻辑；
 * 手机底栏沿用原稿：首页/相册/中央悬浮 AI（采访）/记忆/我的（M10 负责人确认）；未实现能力只标「规划中」，不做假入口。
 */

/** 桌面侧边栏主导航：新首页/相册 + 全部既有功能页 */
export const PRIMARY_NAV = Object.freeze([
  { to: '/', icon: 'home', label: 'nav.home' },
  { to: '/yingqin/albums', icon: 'photos', label: 'nav.albums', match: ['/yingqin/albums'] },
  { to: '/interview', icon: 'sparkle', label: 'nav.interview' },
  { to: '/stories', icon: 'edit', label: 'nav.stories' },
  { to: '/graph', icon: 'tree', label: 'nav.graph' },
  { to: '/map', icon: 'image', label: 'nav.map' },
  { to: '/capsule', icon: 'hourglass', label: 'nav.capsule' },
  { to: '/timeline', icon: 'refresh', label: 'nav.timeline' },
  { to: '/heirloom', icon: 'archive', label: 'nav.heirloom' },
  { to: '/archive', icon: 'archive', label: 'nav.archive' },
  { to: '/places', icon: 'info', label: 'nav.places' },
  { to: '/about', icon: 'users', label: 'nav.members' }
])

/** 桌面侧边栏底部：回收站（新界面）+ 搜索/关于（既有页） */
export const SECONDARY_NAV = Object.freeze([
  { to: '/yingqin/albums/trash', icon: 'trash', label: 'nav.trash' },
  { to: '/search', icon: 'search', label: 'nav.search' }
])

/** 未实现能力：仅展示规划标记，不可点击、不冒充已上线 */
export const PLANNED_NAV = Object.freeze([
  { icon: 'sparkle', label: 'nav.futureMemories' }
])

/** 手机底栏（原稿）：首页/相册/中央悬浮 AI 采访/记忆/我的。 */
export const MOBILE_TABS = Object.freeze([
  { to: '/', icon: 'home', label: 'nav.home' },
  { to: '/yingqin/albums', icon: 'photos', label: 'nav.albums', match: ['/yingqin/albums'] },
  { to: '/interview', icon: 'sparkle', label: 'nav.interview', center: true },
  { to: '/yingqin/memory', icon: 'hourglass', label: 'nav.mobileMemory', match: ['/yingqin/memory', '/capsule', '/graph', '/map', '/stories', '/archive', '/timeline', '/heirloom'] },
  { to: '/yingqin/me', icon: 'users', label: 'nav.mobileMe', match: ['/yingqin/me', '/about'] }
])

/** 独立页不套统一框架（登录/欢迎/隔离阻断保持原样） */
export const SHELL_EXCLUDED_PATHS = Object.freeze(['/login', '/welcome', '/isolation-failure'])

export function shouldUseShell(enabled, path) {
  return Boolean(enabled) && !SHELL_EXCLUDED_PATHS.includes(path)
}

export function isNavActive(item, path) {
  if (!item || !path) return false
  if (item.to === '/') return path === '/'
  const prefixes = item.match && item.match.length ? item.match : [item.to]
  return prefixes.some((p) => path === p || path.startsWith(`${p}/`))
    // 回收站是相册子路由：高亮回收站而非相册
    && !(item.to === '/yingqin/albums' && path === '/yingqin/albums/trash')
}

export function greetingKey(hour) {
  if (hour < 12) return 'home.greetingMorning'
  if (hour < 18) return 'home.greetingAfternoon'
  return 'home.greetingEvening'
}

export function initials(name) {
  const s = String(name || '').trim()
  return s ? s.slice(0, 1).toUpperCase() : '?'
}

/** 家庭封面：优先有封面的相册，否则首个有照片的相册；无真实照片返回 null（不造假图） */
export function pickHero(albums = [], allPhotos = []) {
  const withCover = albums.find((a) => a?.cover?.url)
  if (withCover) return { album: withCover, src: withCover.cover.url, filename: withCover.cover.filename || '' }
  for (const album of albums) {
    const photo = allPhotos.find((p) => Number(p.albumId) === Number(album.id) && p.media?.url)
    if (photo) return { album, src: photo.media.url, filename: photo.media.filename || '' }
  }
  return null
}

/**
 * 情境快捷：只依据真实数据状态给出下一步，不编造动态。
 * 返回 i18n key + 目标路由，顺序即展示顺序。
 */
export function contextualShortcuts({ albumsTotal = 0, photosTotal = 0, onThisDayCount = 0, membersCount = 0 } = {}) {
  const out = []
  if (!albumsTotal) out.push({ key: 'home.shortcutCreateAlbum', to: '/yingqin/albums', icon: 'plus' })
  else if (!photosTotal) out.push({ key: 'home.shortcutUploadFirst', to: '/yingqin/albums', icon: 'upload' })
  else out.push({ key: 'home.quickUpload', to: '/yingqin/albums', icon: 'upload' })
  if (onThisDayCount > 0) out.push({ key: 'muse.onThisDayTitle', to: '/#on-this-day', icon: 'hourglass' })
  if (membersCount <= 1) out.push({ key: 'home.quickInvite', to: '/about', icon: 'users' })
  out.push({ key: 'nav.interview', to: '/interview', icon: 'sparkle' })
  out.push({ key: 'nav.stories', to: '/stories', icon: 'edit' })
  return out.slice(0, 4)
}

/** 即将解锁的时光胶囊（真实数据；无数据返回空数组，页面不显示假日期） */
export function upcomingCapsules(capsules = [], now = Date.now(), limit = 3) {
  return (Array.isArray(capsules) ? capsules : [])
    .filter((c) => c && !c.is_unlocked && c.unlock_date)
    .map((c) => ({ ...c, ts: new Date(c.unlock_date).getTime() }))
    .filter((c) => Number.isFinite(c.ts) && c.ts >= now - 86400000)
    .sort((a, b) => a.ts - b.ts)
    .slice(0, limit)
}
