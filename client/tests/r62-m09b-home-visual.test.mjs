import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.readFileSync(path.join(CLIENT, 'src/yingqin/pages/HomePage.vue'), 'utf8')

test('M09-B 电脑首页：原稿 DOM 结构与参数（右栏/封面/行高）', () => {
  for (const s of ['class="greet"', 'class="slogan-en"', 'class="home-grid"', 'class="cover"',
    'class="photo-row"', 'class="album-row"', 'class="rail"', 'class="today"',
    'class="anni"', 'class="ai-card"',
    'grid-template-columns:1fr 336px;gap:36px', 'height:304px', 'border-radius:26px',
    'object-position:center 8%', '.photo-row .ph{height:136px}', '.album .ph{height:112px}',
    'width:102px;height:102px', 'font-size:34px;font-weight:800',
    'padding:26px 48px 34px']) assert.ok(home.includes(s), s)
})

test('M09-B 手机首页：原稿 m-cover/m-func 与重排顺序', () => {
  for (const s of ['class="m-func"', 'height:238px', 'font-size:27px',
    'grid-template-columns:repeat(3,1fr);gap:10px', '.photo-row .ph{height:90px',
    'width:82px;height:82px', 'env(safe-area-inset-bottom)',
    '.cover{order:1', '.m-func{order:2', '.block-today{order:3', '.sec-recent{order:4']) {
    assert.ok(home.includes(s), s)
  }
})

test('M09-B 首页真实数据与规划标注：无假数据/假入口', () => {
  for (const s of ['familyAPI.get()', 'loadAlbums(1)', 'loadAllPhotos(1)', 'dataAPI.getAll()',
    'onThisDayPhotos', 'muse.aiSoon', 'albumCover', '/yingqin/albums', 'to="/about"',
    'to="/stories"', 'BRAND.brandTagline']) assert.ok(home.includes(s), s)
  assert.doesNotMatch(home, /picsum|placeholder\.|demo|mock|Kinvelin/i)
  // AI 卡只标规划，不提供可点击的假功能按钮
  assert.doesNotMatch(home, /ai-card[\s\S]{0,400}<button/)
})

test('M09-B i18n 新增键中英一致', async () => {
  const zh = (await import('../src/yingqin/i18n/zh-CN.js')).default
  const en = (await import('../src/yingqin/i18n/en-US.js')).default
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  assert.ok(zh['home.funcUploadSub'] && en['home.funcUploadSub'])
})
