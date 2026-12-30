import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createLogoutHandler } from '../src/yingqin/shell/logout.js'
const shell = fs.readFileSync(new URL('../src/yingqin/shell/AppShell.vue', import.meta.url), 'utf8')
const home = fs.readFileSync(new URL('../src/yingqin/pages/HomePage.vue', import.meta.url), 'utf8')

test('退出成功回登录页，归档失败阻断隔离失败页', async () => {
  const nav = []
  const ok = createLogoutHandler({ logout: async () => ({ success: true }), replace: (t) => nav.push(['replace', t]), push: (t) => nav.push(['push', t]) })
  await ok(); assert.deepEqual(nav, [['push', '/login']])
  nav.length = 0
  const bad = createLogoutHandler({ logout: async () => ({ success: false, reason: 'archive-failed' }), replace: (t) => nav.push(t), push: (t) => nav.push(t) })
  await bad(); assert.equal(nav[0].path, '/isolation-failure'); assert.equal(nav[0].query.reason, 'archive-failed')
})
test('退出在途防重复点击，只调用一次 authAPI.logout 逻辑', async () => {
  let calls = 0; let release
  const h = createLogoutHandler({ logout: () => { calls++; return new Promise((r) => { release = r }) }, replace() {}, push() {} })
  const p1 = h(); const p2 = h(); release({ success: true }); await Promise.all([p1, p2])
  assert.equal(calls, 1)
})
test('AppShell 稳定测试定位：当前用户与双端退出入口', () => {
  assert.ok((shell.match(/data-testid="yq-current-user"/g) || []).length >= 2)
  assert.ok((shell.match(/data-testid="yq-logout"/g) || []).length >= 2)
  assert.match(shell, /authAPI\.logout\(\)/)
  assert.match(shell, /nav\.currentUser/)
})
test('封面回退有上限按需非阻塞，不遍历全部照片分页', () => {
  assert.match(home, /COVER_FALLBACK_LIMIT = 4/)
  assert.match(home, /listAlbumPhotos\(album\.id, \{ page: 1, pageSize: 1/)
  assert.doesNotMatch(home, /loadAllPhotos\(next\)/)
  assert.match(home, /^\s+ensureAlbumCovers\(\) \/\/ 非阻塞/m)
  assert.doesNotMatch(home, /await ensureAlbumCovers\(\)/)
})
