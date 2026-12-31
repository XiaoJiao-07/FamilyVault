import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRealApiAdapter, createMemoryTokenStore } from '../../yingqin-app/src/services/realApi.js'
const file = new File(['fictional image'], 'photo.png', { type: 'image/png' })
const hash = createHash('sha256').update('fictional image').digest('hex')
const response = (data, status = 200) => ({ok:status<300,status,json:async()=>data})
async function setup(handler) {
  const calls=[], tokenStore=createMemoryTokenStore()
  tokenStore.set('test-only-token')
  const api=createRealApiAdapter({tokenStore,fetchImpl:async(url,options)=>{
    calls.push({url,options})
    return url==='/api/yingqin/identity' ? response({data:{account:{id:1},family:{id:9}}}) : handler(url,options)
  }})
  await api.getIdentity()
  return {api,calls}
}
test('W15 recovery sends SHA-256 fingerprint only, not file bytes', async()=>{
  const {api,calls}=await setup(()=>response({data:{id:11,familyId:9,sha256:hash,size:file.size}}))
  assert.equal((await api.recoverSharedImage(9,file)).id,11)
  assert.equal(calls[1].url,'/api/upload/recover-image')
  assert.deepEqual(JSON.parse(calls[1].options.body),{expectedFamilyId:9,sha256:hash,size:file.size,originalName:file.name})
})
test('W15 recovery rejects foreign family and mismatched fingerprint',async()=>{
  const {api}=await setup(()=>response({data:{id:11,familyId:8,sha256:hash,size:file.size}}))
  await assert.rejects(api.recoverSharedImage(9,file),{code:'stale-scope'})
  const other=await setup(()=>response({data:{id:11,familyId:9,sha256:'0'.repeat(64),size:file.size}}))
  await assert.rejects(other.api.recoverSharedImage(9,file),{status:409})
})
test('W15 recovery does not send a request after session invalidation during hashing',async()=>{
  const {api,calls}=await setup(()=>response({data:{id:11,familyId:9,sha256:hash,size:file.size}}))
  let release
  const pending=api.recoverSharedImage(9,{name:file.name,type:file.type,size:file.size,arrayBuffer:()=>new Promise(r=>release=r)})
  api.clearSession()
  release(await file.arrayBuffer())
  await assert.rejects(pending,{code:'stale-scope'})
  assert.equal(calls.length,1)
})
