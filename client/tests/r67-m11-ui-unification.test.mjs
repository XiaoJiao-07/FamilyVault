import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PRIMARY_NAV, SECONDARY_NAV, MOBILE_TABS } from '../src/yingqin/shell/nav.js'
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('M11 桌面一级导航为原稿九项顺序', () => {
  assert.deepEqual(PRIMARY_NAV.map(i => i.to),
    ['/', '/yingqin/albums', '/about', '/graph', '/map', '/capsule', '/archive', '/stories', '/interview'])
  assert.deepEqual(SECONDARY_NAV.map(i => i.to), ['/yingqin/albums/trash', '/yingqin/settings'])
})
test('M11 手机底栏五项中央 AI 采访', () => {
  assert.equal(MOBILE_TABS.length, 5)
  assert.equal(MOBILE_TABS[2].to, '/interview'); assert.equal(MOBILE_TABS[2].center, true)
})
test('M11 unify.css 映射旧令牌到方案B且含深色', () => {
  const css = read('../src/yingqin/unify.css')
  for (const s of ['#682337', '#501A28', '#F3E8EC', '#C5A675', 'data-theme="dark"', '--fv-paper:#F8F8F7']) assert.ok(css.includes(s), s)
  assert.ok(!css.includes('#f5eee3') && !css.includes('#b4442e'))
})
test('M11 memory.subtitle 无重复键', () => {
  for (const f of ['../src/yingqin/i18n/zh-CN.js', '../src/yingqin/i18n/en-US.js']) {
    assert.equal((read(f).match(/'memory\.subtitle'/g) || []).length, 1, f)
  }
})
test('M11 用户可见品牌统一 Yingqin 映亲', () => {
  assert.ok(read('../index.html').includes('<title>Yingqin 映亲</title>'))
  for (const f of ['../src/pages/WelcomePage.vue', '../src/pages/LoginPage.vue']) {
    assert.ok(!read(f).includes('家史馆'), f)
  }
})
test('M11 设置中心真实入口与退出定位', () => {
  const s = read('../src/yingqin/pages/SettingsPage.vue')
  for (const k of ['data-testid="yq-logout"', 'toggleTheme', 'setLocale', '/yingqin/albums/trash']) assert.ok(s.includes(k), k)
})
