import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveYingqinUiFlag } from '../src/yingqin/featureFlag.js'
import { installYingqinUi } from '../src/yingqin/install.js'
import { BRAND } from '../src/yingqin/brand.js'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8')

test('M05 开关默认关闭：无显式构建标志一律关，生产不自动开', () => {
  assert.equal(resolveYingqinUiFlag({}), false)
  assert.equal(resolveYingqinUiFlag({ DEV: true }), false)
  assert.equal(resolveYingqinUiFlag({ VITE_YINGQIN_UI: '1', MODE: 'production' }), false)
  assert.equal(resolveYingqinUiFlag({ VITE_YINGQIN_UI: '1', DEV: true }), true)
  assert.equal(resolveYingqinUiFlag({ VITE_YINGQIN_UI: '1', VITE_YINGQIN_UI_ACCEPTANCE: '1', MODE: 'production' }), true)
})

test('M05 开关关闭时 install 严格 no-op（旧行为回归）', async () => {
  const app = { config: { globalProperties: {} } }
  assert.equal(await installYingqinUi(app, { enabled: false }), false)
  assert.deepEqual(app.config.globalProperties, {})
  const main = read('main.js')
  assert.match(main, /installYingqinUi\(app\)/)
  // 路由与挂载顺序未被新 UI 改动
  assert.ok(main.indexOf('app.use(router)') < main.indexOf("app.mount('#app')"))
})

test('M05 样式隔离：令牌与基础样式只在 .yq-scope 下，无全局 :root/元素污染', () => {
  const tokens = read('yingqin/tokens.css')
  const base = read('yingqin/base.css')
  assert.doesNotMatch(tokens, /:root/)
  assert.match(tokens, /\.yq-scope \{/)
  assert.match(tokens, /\.yq-scope\[data-theme="dark"\]/)
  assert.match(tokens, /--c-burgundy-800: #682337/)
  assert.match(tokens, /--c-warm: #F8F8F7/)
  for (const line of base.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.endsWith('{') && !trimmed.startsWith('/*') && !trimmed.startsWith('*')) {
      assert.ok(trimmed.startsWith('.yq-scope'), `未隔离选择器: ${trimmed}`)
    }
  }
})

test('M05 品牌与业务层：Logo B 并肩、复用正式认证不建第二套', () => {
  assert.equal(BRAND.logoVariant, 'B')
  assert.equal(BRAND.brandName, 'Yingqin')
  const business = read('yingqin/business.js')
  assert.match(business, /from '@\/utils\/api\.js'/)
  assert.match(business, /from '@\/services\/albums\.js'/)
  assert.doesNotMatch(business, /localStorage\.setItem\(.*token/i)
  const media = read('yingqin/components/MediaImage.vue')
  assert.match(media, /from '\.\.\/business\.js'/)
  assert.doesNotMatch(media, /prototype/)
})

test('M05 公共组件齐备且中英语言资源键一致', () => {
  for (const name of ['BrandMark', 'Icon', 'MediaImage', 'LoadingState', 'EmptyState', 'ErrorState', 'ConfirmDialog']) {
    assert.ok(fs.existsSync(path.join(SRC, 'yingqin/components', `${name}.vue`)), name)
  }
  const keys = (rel) => [...read(rel).matchAll(/^\s*'([^']+)':/gm)].map((m) => m[1]).sort()
  assert.deepEqual(keys('yingqin/i18n/zh-CN.js'), keys('yingqin/i18n/en-US.js'))
})
