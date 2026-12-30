// R51：Muse 设计移植静态约束
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'; import path from 'node:path'
const R=process.cwd(); const read=p=>fs.readFileSync(path.join(R,p),'utf8')
test('品牌 Yingqin 且历史名清理',()=>{const b=read('client/prototype/brand.js');assert.match(b,/brandName: 'Yingqin'/);assert.match(b,/logoVariant: 'B'/);
 for(const d of ['client/prototype/pages','client/prototype/components']){for(const f of fs.readdirSync(path.join(R,d))){const s=read(path.join(d,f));assert.ok(!/Kinvelin|Kinora/.test(s),f)}}})
test('白侧边栏+酒红选中+深色主题令牌',()=>{const t=read('client/prototype/styles/tokens.css');assert.match(t,/--c-sidebar: #FFFFFF/);assert.match(t,/data-theme="dark"/);assert.match(t,/#682337/);
 const shell=read('client/prototype/components/AppShell.vue');assert.match(shell,/background: var\(--c-sidebar\)/);assert.match(shell,/toggleTheme/)})
test('Logo B并肩三方向可替换',()=>{const m=read('client/prototype/components/BrandMark.vue');assert.match(m,/并肩/);assert.match(m,/汇流/);assert.match(m,/家书/);assert.ok(fs.existsSync(path.join(R,'client/prototype/assets/yingqin-icon.svg')))})
test('第一批页面与真实数据入口存在',()=>{for(const p of ['HomePage','AlbumsPage','AlbumDetailPage'])assert.ok(fs.existsSync(path.join(R,`client/prototype/pages/${p}.vue`)),p);
 for(const c of ['PhotoViewer','UploadPanel','AppShell'])assert.ok(fs.existsSync(path.join(R,`client/prototype/components/${c}.vue`)),c);
 const store=read('client/prototype/lib/store.js');assert.ok(!/mock|模拟登录/.test(store))})
test('禁止 iframe/整页缩放移植',()=>{const shell=read('client/prototype/components/AppShell.vue');assert.ok(!/<iframe|transform:\s*scale/.test(shell))})
