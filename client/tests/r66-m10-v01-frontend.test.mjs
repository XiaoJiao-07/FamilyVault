import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MOBILE_TABS, isNavActive } from '../src/yingqin/shell/nav.js'
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

test('M10 手机底栏原稿顺序与中央悬浮 AI', () => {
  assert.deepEqual(MOBILE_TABS.map((t) => t.label),
    ['nav.home', 'nav.albums', 'nav.interview', 'nav.mobileMemory', 'nav.mobileMe'])
  assert.equal(MOBILE_TABS.filter((t) => t.center).length, 1)
  assert.match(read('src/yingqin/shell/AppShell.vue'), /yq-tab__fab/)
})

test('M10 记忆/我的高亮覆盖既有功能路由', () => {
  const memory = MOBILE_TABS[3]; const me = MOBILE_TABS[4]
  for (const p of ['/capsule', '/graph', '/map', '/stories']) assert.equal(isNavActive(memory, p), true, p)
  assert.equal(isNavActive(me, '/about'), true)
  assert.equal(isNavActive(MOBILE_TABS[1], '/yingqin/albums/trash'), false)
})

test('M10 登录注册新版仅开关开启时启用、复用正式 authAPI 与隔离阻断', () => {
  const router = read('src/router/index.js')
  assert.match(router, /yingqin\/pages\/LoginPage\.vue/)
  assert.match(router, /pages\/LoginPage\.vue/)
  const login = read('src/yingqin/pages/LoginPage.vue')
  for (const s of ['authAPI.login', 'authAPI.register', 'isolationBlocked', '/isolation-failure']) assert.ok(login.includes(s), s)
  assert.ok(!/Apple|Google/.test(login), '未实现第三方登录不得展示')
})

test('M10 记忆中心与个人中心真实入口、AI 规划标注、退出复用', () => {
  const memory = read('src/yingqin/pages/MemoryPage.vue')
  for (const p of ['/capsule', '/graph', '/map', '/stories', '/archive']) assert.ok(memory.includes(p), p)
  assert.match(memory, /comingSoon/)
  const me = read('src/yingqin/pages/MePage.vue')
  for (const s of ['createLogoutHandler', 'yq-logout', 'yq-current-user', 'familyAPI.get']) assert.ok(me.includes(s), s)
  const router = read('src/router/index.js')
  assert.match(router, /\/yingqin\/memory/)
  assert.match(router, /\/yingqin\/me/)
})
