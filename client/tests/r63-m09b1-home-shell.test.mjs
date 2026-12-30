import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(CLIENT, p), 'utf8')
const home = read('src/yingqin/pages/HomePage.vue')
const shell = read('src/yingqin/shell/AppShell.vue')

test('M09-B.1 框架视觉：原稿顶栏搜索/侧边栏间距/品牌', () => {
  for (const s of ['class="yq-search"', "t('search.placeholder')", 'height:74px',
    'padding:0 44px', 'max-width:520px', 'border-radius:999px', 'padding:11px 18px',
    'padding:30px 18px 20px', 'margin-bottom:38px', 'gap:14px', 'padding:13px 15px',
    'border-radius:14px', 'width:42px;height:42px;border-radius:50%', 'BrandMark']) {
    assert.ok(shell.includes(s), s)
  }
  // 导航结构与业务入口不变，AI 采访入口保留
  for (const s of ['PRIMARY_NAV', 'SECONDARY_NAV', 'MOBILE_TABS']) assert.ok(shell.includes(s), s)
})

test('M09-B.1 封面回退：多相册关联 + 未加载/真空区分', () => {
  for (const s of ['photoInAlbum', 'photo.albums.some', "coverState(a) === 'pending'",
    "t('home.coverPending')", "t('home.coverEmpty')", 'class="ph-empty"']) {
    assert.ok(home.includes(s), s)
  }
})

test('M09-B.1 旧验收定位兼容 + 中英深色长文本', async () => {
  assert.ok(home.includes('class="home-greet__title"'))
  const zh = (await import('../src/yingqin/i18n/zh-CN.js')).default
  const en = (await import('../src/yingqin/i18n/en-US.js')).default
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  assert.ok(zh['home.coverPending'] && en['home.coverPending'])
  assert.ok(home.includes('[data-theme="dark"]'))
  assert.ok(home.includes('text-overflow:ellipsis'))
  assert.ok(shell.includes('text-overflow:ellipsis'))
})
