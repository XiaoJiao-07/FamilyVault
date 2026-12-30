import test from 'node:test'; import assert from 'node:assert/strict'
import { createShellIdentity } from '../src/yingqin/shell/shellIdentity.js'
const tick=()=>new Promise(r=>setTimeout(r,0))
test('M08 切家庭后旧家庭名角色头像立即清空并重载新家庭',async()=>{
  let user={displayName:'甲'}; let resolveOld
  const id=createShellIdentity({currentUser:()=>user,loadFamily:()=>new Promise(r=>{resolveOld=r})})
  const p=id.refresh(); resolveOld({success:true,family:{name:'旧家'},role:'owner'}); await p
  assert.equal(id.state.familyName,'旧家'); assert.equal(id.state.userName,'甲')
  user={displayName:'乙'}
  const p2=id.invalidate()
  assert.equal(id.state.familyName,''); assert.equal(id.state.role,''); assert.equal(id.state.userName,'乙')
  resolveOld({success:true,family:{name:'新家'},role:'member'}); await p2
  assert.equal(id.state.familyName,'新家'); assert.equal(id.state.role,'member')})
test('M08 迟到旧请求不覆盖新家庭',async()=>{
  const resolvers=[]
  const id=createShellIdentity({currentUser:()=>({}),loadFamily:()=>new Promise(r=>resolvers.push(r))})
  const p1=id.refresh(); const p2=id.invalidate()
  resolvers[1]({success:true,family:{name:'新家'},role:'member'}); await p2
  resolvers[0]({success:true,family:{name:'旧家'},role:'owner'}); await p1; await tick()
  assert.equal(id.state.familyName,'新家')})
test('M08 退出后加载失败不残留',async()=>{
  let fail=false
  const id=createShellIdentity({currentUser:()=>fail?null:{displayName:'甲'},loadFamily:async()=>{if(fail)throw new Error('401');return{success:true,family:{name:'家'},role:'owner'}}})
  await id.refresh(); fail=true; await id.invalidate()
  assert.deepEqual({...id.state},{familyName:'',role:'',userName:''})})
