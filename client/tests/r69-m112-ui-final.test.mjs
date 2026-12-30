import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8')

test('M11.2 电脑 Logo 为酒红方形 BrandMark app 变体', () => {
  const sh = read('../src/yingqin/shell/AppShell.vue')
  assert.match(sh, /<BrandMark variant="app" :size="38" \/>/)
  assert.ok(!sh.includes('variant="light"'))
})

test('M11.2 家庭切换下拉真实入口且不伪造多家庭列表', () => {
  const sh = read('../src/yingqin/shell/AppShell.vue')
  assert.match(sh, /data-testid="yq-family-switch"/)
  assert.match(sh, /familyMenuOpen/)
  assert.match(sh, /settings\.switchFamily/)
  assert.match(sh, /settings\.familyInvite/)
})

test('M11.2 家庭封面与相册封面区分', () => {
  const home = read('../src/yingqin/pages/HomePage.vue')
  assert.match(home, /home\.coverSource/)
  assert.match(home, /home\.coverSetAlbum/)
  assert.match(home, /home\.heroOpenAlbum/)
})

test('M11.2 采访消除双标题栏且历史/返回入口保留', () => {
  const iv = read('../src/pages/InterviewPage.vue')
  assert.ok(!iv.includes('<van-nav-bar'))
  assert.match(iv, /class="interview-head"/)
  assert.match(iv, /data-testid="interview-history"/)
  assert.match(iv, /showHistory = true/)
  assert.match(iv, /@click="goHome"/)
  const css = read('../src/yingqin/unify.css')
  assert.match(css, /\.interview-page \.record-btn/)
  assert.match(css, /\.interview-page \.message-bubble\.user/)
})

test('M11.2 设置 key 唯一且隐私文案如实说明本地暂存', () => {
  const st = read('../src/yingqin/pages/SettingsPage.vue')
  assert.match(st, /:key="item\.key"/)
  const keys = [...st.matchAll(/key: '(\w+)'/g)].map((m) => m[1])
  assert.equal(new Set(keys).size, keys.length)
  for (const lang of ['zh-CN', 'en-US']) {
    const s = read(`../src/yingqin/i18n/${lang}.js`)
    assert.match(s, /IndexedDB/)
    assert.ok(!/does not write photos|不把照片与家庭数据写入浏览器/.test(s), lang)
    assert.match(s, /'home\.coverSource'/)
    assert.match(s, /'home\.coverSetAlbum'/)
  }
})
