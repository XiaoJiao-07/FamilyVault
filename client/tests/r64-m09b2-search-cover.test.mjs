import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const shell = fs.readFileSync(new URL('../src/yingqin/shell/AppShell.vue', import.meta.url), 'utf8')
const home = fs.readFileSync(new URL('../src/yingqin/pages/HomePage.vue', import.meta.url), 'utf8')
const m07 = fs.readFileSync(new URL('../../scripts/m07-browser-acceptance.mjs', import.meta.url), 'utf8')

test('双端搜索可达：手机图标入口与电脑胶囊并存', () => {
  assert.match(shell, /class="yq-icon-btn yq-search-icon"/)
  assert.match(shell, /class="yq-search"/)
  assert.equal((shell.match(/to="\/search"/g) || []).length, 2)
  assert.match(shell, /\.yq-search-icon\{display:none\}/) // 桌面隐藏图标、保留胶囊
  assert.match(shell, /\.yq-search\{display:none\}/) // 手机隐藏胶囊、保留图标
})
test('m07 验收脚本首页定位兼容新旧类名', () => {
  assert.match(m07, /\.muse-home, \.yq-home/)
  assert.match(home, /class="yq-scope muse-home"/)
  assert.match(home, /home-greet__title/)
})
test('封面未取得时实际分页加载，加载完明确不可用不永久 pending', () => {
  assert.match(home, /async function ensureAlbumCovers\(\)/)
  assert.match(home, /loadAllPhotos\(next\)/)
  assert.match(home, /coverSearchDone\.value = true/)
  assert.match(home, /'unavailable'/)
  assert.match(home, /home\.coverUnavailable/)
})
