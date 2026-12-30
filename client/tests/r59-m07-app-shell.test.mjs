import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PRIMARY_NAV, SECONDARY_NAV, PLANNED_NAV, MOBILE_TABS,
  shouldUseShell, isNavActive, greetingKey, pickHero,
  contextualShortcuts, upcomingCapsules
} from '../src/yingqin/shell/nav.js'
import { parseArgs, assertIsolatedDataDir, buildEnv } from '../../scripts/v01-experience.mjs'

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(CLIENT, rel), 'utf8')

test('M07 桌面导航覆盖全部既有功能且复用既有路由', () => {
  // M11：桌面一级导航收敛为原稿九项，年轮/传家宝/地点收纳记忆中心，搜索在顶栏，均真实可达
  const memory = read('src/yingqin/pages/MemoryPage.vue')
  const shell = read('src/yingqin/shell/AppShell.vue')
  const tos = [...PRIMARY_NAV, ...SECONDARY_NAV].map((i) => i.to)
    .concat(['/timeline', '/heirloom', '/places'].filter((p) => memory.includes(`to: '${p}'`)))
    .concat(shell.includes('to="/search"') ? ['/search'] : [])
  for (const p of ['/', '/yingqin/albums', '/interview', '/stories', '/graph', '/map',
    '/capsule', '/timeline', '/heirloom', '/archive', '/places', '/about',
    '/yingqin/albums/trash', '/search']) assert.ok(tos.includes(p), p)
  const router = read('src/router/index.js')
  for (const p of ['/interview', '/graph', '/map', '/capsule', '/heirloom',
    '/timeline', '/stories', '/places', '/archive', '/search', '/about']) {
    assert.match(router, new RegExp(`path: '${p.replace('/', '\\/')}'`))
  }
})

test('M10 手机底栏沿用原稿五项、中央悬浮 AI 采访', () => {
  assert.deepEqual(MOBILE_TABS.map((t) => t.to), ['/', '/yingqin/albums', '/interview', '/yingqin/memory', '/yingqin/me'])
  assert.equal(MOBILE_TABS[2].center, true)
})

test('M07 开关关=旧版不变：旧首页/旧 tabbar、无 shell；开=新首页+shell', () => {
  assert.equal(shouldUseShell(false, '/'), false)
  assert.equal(shouldUseShell(true, '/'), true)
  assert.equal(shouldUseShell(true, '/login'), false)
  assert.equal(shouldUseShell(true, '/welcome'), false)
  assert.equal(shouldUseShell(true, '/isolation-failure'), false)
  const router = read('src/router/index.js')
  assert.match(router, /isYingqinUiEnabled\(\)\s*\n?\s*\? \(\) => import\('@\/yingqin\/pages\/HomePage\.vue'\)\s*\n?\s*: \(\) => import\('@\/pages\/HomePage\.vue'\)/)
  const app = read('src/App.vue')
  assert.match(app, /v-if="!hideTabbar && !useShell"/)
  assert.match(app, /defineAsyncComponent\(\(\) => import\('@\/yingqin\/shell\/AppShell\.vue'\)\)/)
})

test('M07 导航高亮：相册子路由/回收站/首页精确匹配', () => {
  const albums = PRIMARY_NAV.find((i) => i.to === '/yingqin/albums')
  const trash = SECONDARY_NAV.find((i) => i.to === '/yingqin/albums/trash')
  assert.equal(isNavActive(albums, '/yingqin/albums/3'), true)
  assert.equal(isNavActive(albums, '/yingqin/albums/trash'), false)
  assert.equal(isNavActive(trash, '/yingqin/albums/trash'), true)
  assert.equal(isNavActive(PRIMARY_NAV[0], '/interview'), false)
  assert.equal(isNavActive(PRIMARY_NAV[0], '/'), true)
})

test('M07 首页真实数据派生：封面/情境快捷/胶囊无假数据', () => {
  assert.equal(pickHero([], []), null)
  assert.equal(pickHero([{ id: 1, cover: null }], []), null)
  assert.equal(pickHero([{ id: 1, cover: { url: 'u', filename: 'f' } }], []).src, 'u')
  assert.equal(pickHero([{ id: 2, cover: null }],
    [{ albumId: 2, media: { url: 'p', filename: 'x' } }]).src, 'p')
  assert.equal(contextualShortcuts({})[0].key, 'home.shortcutCreateAlbum')
  assert.equal(contextualShortcuts({ albumsTotal: 1 })[0].key, 'home.shortcutUploadFirst')
  assert.equal(contextualShortcuts({ albumsTotal: 1, photosTotal: 5, membersCount: 3 })[0].key, 'home.quickUpload')
  const now = Date.parse('2026-12-30T00:00:00Z')
  assert.deepEqual(upcomingCapsules([], now), [])
  assert.deepEqual(upcomingCapsules([{ id: 1, is_unlocked: 1, unlock_date: '2027-01-01' }], now), [])
  assert.equal(upcomingCapsules([{ id: 2, unlock_date: '2027-01-02' }, { id: 3, unlock_date: '2027-01-01' }], now)[0].id, 3)
  assert.equal(greetingKey(9), 'home.greetingMorning')
  assert.equal(greetingKey(14), 'home.greetingAfternoon')
  assert.equal(greetingKey(20), 'home.greetingEvening')
})

test('M07 首页/AppShell 结构：真实接口、规划标记、触控与安全区', () => {
  const home = read('src/yingqin/pages/HomePage.vue')
  for (const s of ['familyAPI.get()', 'loadAlbums(1)', 'loadAllPhotos(1)', 'dataAPI.getAll()',
    'onThisDayPhotos', 'muse.aiSoon', 'safe-area-inset-bottom', 'min-height:44px',
    'overflow-wrap:anywhere', '/yingqin/albums', "to=\"/about\"", "to=\"/capsule\""]) {
    assert.ok(home.includes(s), s)
  }
  assert.doesNotMatch(home, /picsum|placeholder\.|demo|mock/i)
  const shell = read('src/yingqin/shell/AppShell.vue')
  for (const s of ['BrandMark', 'var(--c-sidebar)', 'var(--c-burgundy-100)', 'toggleTheme',
    'safe-area-inset-bottom', 'safe-area-inset-top', 'MOBILE_TABS', 'PLANNED_NAV',
    '@media (min-width:1024px)']) assert.ok(shell.includes(s), s)
  assert.ok(PLANNED_NAV.every((i) => !i.to), '规划项不得有假入口')
})

test('M07 i18n 新增键中英一致', async () => {
  const zh = (await import('../src/yingqin/i18n/zh-CN.js')).default
  const en = (await import('../src/yingqin/i18n/en-US.js')).default
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const k of ['nav.interview', 'nav.map', 'home.shortcutCreateAlbum']) {
    assert.ok(zh[k] && en[k], k)
  }
})

test('M07 V0.1 隔离启动脚本：参数/生产目录拒绝/隔离 env', () => {
  const opts = parseArgs(['--api-port', '3101', '--web-port', '5275'])
  assert.equal(opts.apiPort, 3101)
  assert.throws(() => parseArgs(['--api-port', '80']))
  assert.throws(() => parseArgs(['--nope']))
  const root = path.resolve(CLIENT, '..')
  assert.throws(() => assertIsolatedDataDir(path.join(root, 'data'), root))
  assert.throws(() => assertIsolatedDataDir(path.join(root, 'data', 'uploads'), root))
  const dir = assertIsolatedDataDir(path.join(root, '.v01-experience'), root)
  const env = buildEnv({ apiPort: 3100, dataDir: dir }, {})
  assert.equal(env.client.VITE_YINGQIN_UI, '1')
  assert.ok(env.server.DATABASE_PATH.startsWith(dir))
  assert.ok(env.server.JWT_SECRET.length >= 32 && env.server.MEDIA_SECRET.length >= 32)
  assert.notEqual(env.server.JWT_SECRET, env.server.MEDIA_SECRET)
})
