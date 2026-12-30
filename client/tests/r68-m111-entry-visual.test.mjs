import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const read=(f)=>readFileSync(new URL(f,import.meta.url),'utf8')
test('M11.1 采访历史与地点添加入口在统一框架下保留',()=>{
  const iv=read('../src/pages/InterviewPage.vue'),pl=read('../src/pages/PlacesPage.vue'),css=read('../src/yingqin/unify.css')
  assert.match(iv,/interview-head/);assert.ok(!iv.includes('<van-nav-bar'));assert.match(iv,/data-testid="interview-history"/);assert.match(iv,/showHistory = true/)
  assert.match(pl,/yq-keep-nav/);assert.match(pl,/data-testid="places-add"/)
  assert.match(css,/\.yq-keep-nav \.van-nav-bar\{display:flex/)
})
test('M11.1 记忆中心双端入口齐全',()=>{
  const m=read('../src/yingqin/pages/MemoryPage.vue')
  for(const to of ['/timeline','/heirloom','/places','/capsule','/graph','/map']) assert.ok(m.includes(`to: '${to}'`),to)
})
test('M11.1 旧硬编码主色已令牌化且品牌清理',()=>{
  for(const f of ['InterviewPage','GraphPage','PlacesPage','ArchivePage','AboutPage']){
    const s=read(`../src/pages/${f}.vue`);assert.ok(!s.includes('#B4442E'),f);assert.ok(!s.includes('FAMILY VAULT'),f)
  }
})
test('M11.1 通知未启用明确标注、家庭切换入口真实',()=>{
  const sh=read('../src/yingqin/shell/AppShell.vue')
  assert.match(sh,/notificationsPlanned/);assert.match(sh,/disabled/);assert.match(sh,/data-testid="yq-family-switch"/)
})
