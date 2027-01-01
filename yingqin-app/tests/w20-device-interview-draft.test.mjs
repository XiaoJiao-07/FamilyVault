import { test, expect } from 'vitest'
import { acquireDeviceDraft, deviceDraftKey, sameDeviceDraft, registerInterviewExitGuard, mayChangeInterviewContext } from '../src/lib/interviewDeviceDraft.js'
function storage(){
  const data=new Map()
  return {getItem:key=>data.get(key)??null,setItem:(key,v)=>data.set(key,v),removeItem:key=>data.delete(key)}
}
function locks(){
  const held=new Set()
  return {async request(k,_options,fn){
    if(held.has(k))return fn(null)
    held.add(k)
    try{return await fn({name:k})}finally{held.delete(k)}
  }}
}
const draft=(text='测试候选')=>({memberId:'p1',topic:'主题',outline:['问题'],photoIds:[],turns:[{who:'family',text}],step:'talk',orgTitle:'',orgBody:'',draftText:''})
const options=(s,l,scope='1:2',username='a')=>({scope,username,storage:s,locks:l})
test('W20 scope requires verified numeric account/family and username',()=>{
  expect(deviceDraftKey('1:2','a')).not.toBe(deviceDraftKey('1:2','b'))
  expect(deviceDraftKey('1:2','a')).not.toBe(deviceDraftKey('1:3','a'))
  expect(deviceDraftKey('0:2','a')).toBeNull()
  expect(deviceDraftKey('1:2','')).toBeNull()
})
test('W20 one active editor; release and reopen without session storage',async()=>{
  const s=storage(),l=locks(),a=await acquireDeviceDraft(options(s,l))
  expect(a.initial).toBeNull();expect(a.write(draft())).toBe(true)
  expect(await acquireDeviceDraft(options(s,l))).toBeNull()
  const other=await acquireDeviceDraft(options(s,l,'1:3'))
  expect(other.initial).toBeNull();await other.release()
  const otherAccount=await acquireDeviceDraft(options(s,l,'3:2','b'))
  expect(otherAccount.initial).toBeNull();await otherAccount.release()
  await a.release()
  expect(()=>a.clear()).toThrow()
  const next=await acquireDeviceDraft(options(s,l))
  expect(next.initial).toEqual(draft())
  expect(next.clear()).toBe(true);await next.release()
  const empty=await acquireDeviceDraft(options(s,l));expect(empty.initial).toBeNull();await empty.release()
})
test('W20 failed/quota writes, changed backing and malformed data are not overwritten',async()=>{
  const s=storage(),l=locks(),o=options(s,l),a=await acquireDeviceDraft(o)
  a.write(draft());const key=deviceDraftKey('1:2','a'),before=s.getItem(key)
  const realSet=s.setItem;s.setItem=()=>{throw Error('quota failure')}
  expect(()=>a.write(draft('新答案'))).toThrow('quota failure')
  expect(s.getItem(key)).toBe(before);s.setItem=realSet
  expect(()=>a.write(draft('x'.repeat(1_000_001)))).toThrow('容量')
  s.setItem(key,'malformed')
  expect(()=>a.clear()).toThrow('其他程序修改')
  expect(s.getItem(key)).toBe('malformed')
  await a.release()
  await expect(acquireDeviceDraft(o)).rejects.toThrow()
  expect(s.getItem(key)).toBe('malformed')
})
test('W20 unsupported browser never reads or modifies an existing persistent draft',async()=>{
  const s=storage(),l=locks(),o=options(s,l)
  expect((await acquireDeviceDraft({...o,locks:undefined})).sessionOnly).toBe(true)
  const a=await acquireDeviceDraft(o);a.write(draft());await a.release()
  await expect(acquireDeviceDraft({...o,locks:undefined})).rejects.toThrow('Web Locks')
})
test('W20 exact publication payload retained, distinct copies not equated',async()=>{
  const s=storage(),l=locks(),a=await acquireDeviceDraft(options(s,l))
  const d={...draft(),publication:{recordId:'e25e2e77-a8cc-41f7-b808-d9aaa086f4a1',title:'初始',turns:[{role:'response',text:'人工'}]}}
  a.write(d);await a.release()
  const next=await acquireDeviceDraft(options(s,l))
  expect(sameDeviceDraft(next.initial,d)).toBe(true)
  expect(sameDeviceDraft(next.initial,{...d,publication:{...d.publication,title:'changed'}})).toBe(false)
  await next.release()
})
test('W20 shell guard cannot be accidentally removed by an older editor',()=>{
  const old=registerInterviewExitGuard(()=>true)
  const current=registerInterviewExitGuard(()=>false)
  old();expect(mayChangeInterviewContext()).toBe(false)
  current();expect(mayChangeInterviewContext()).toBe(true)
})
