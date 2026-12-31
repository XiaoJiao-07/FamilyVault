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

test('W15 favorite request uses explicit desired state and authenticated family',async()=>{
  const {api,calls}=await setup(()=>response({data:{mediaId:11,familyId:9,favorite:true}}))
  assert.equal((await api.setSharedPhotoFavorite(9,11,true)).favorite,true)
  assert.equal(calls[1].url,'/api/albums/photos/11/favorite')
  assert.equal(calls[1].options.method,'PUT')
  assert.deepEqual(JSON.parse(calls[1].options.body),{expectedFamilyId:9,favorite:true})
})
test('W15 favorites pagination is server-side, and stale or mismatched results fail closed',async()=>{
  const {api,calls}=await setup(()=>response({familyId:9,data:[{familyId:9,mediaId:11,favorite:true}],pagination:{total:1}}))
  assert.equal((await api.listSharedPhotos(9,{page:2,favoriteOnly:true})).items[0].favorite,true)
  assert.ok(calls[1].url.includes('favoriteOnly=1'))
  assert.ok(calls[1].url.includes('page=2'))
  const wrong=await setup(()=>response({data:{mediaId:12,familyId:9,favorite:true}}))
  await assert.rejects(wrong.api.setSharedPhotoFavorite(9,11,true),{code:'stale-scope'})
  let release
  const delayed=await setup(()=>new Promise(r=>release=r))
  const pending=delayed.api.setSharedPhotoFavorite(9,11,true)
  delayed.api.clearSession()
  release(response({data:{mediaId:11,familyId:9,favorite:true}}))
  await assert.rejects(pending,{code:'stale-scope'})
})

const homeCoverFixture={familyId:9,version:'v1',position:80,cover:{mediaId:11,url:'/api/upload/test.png',title:'test'}}
test('W15 independent home cover read and versioned crop write',async()=>{
  const {api,calls}=await setup(()=>response({data:homeCoverFixture}))
  assert.equal((await api.getFamilyHomeCover(9)).cover.mediaId,11)
  assert.equal(calls[1].url,'/api/albums/home-cover?expectedFamilyId=9')
  assert.equal((await api.setFamilyHomeCover(9,{mediaId:11,position:80,baseVersion:null})).position,80)
  assert.equal(calls[2].options.method,'PUT')
  assert.deepEqual(JSON.parse(calls[2].options.body),{expectedFamilyId:9,mediaId:11,position:80,baseVersion:null})
})
test('W15 home cover rejects foreign-family, invalid crop and revoked-session response',async()=>{
  const foreign=await setup(()=>response({data:{...homeCoverFixture,familyId:8}}))
  await assert.rejects(foreign.api.getFamilyHomeCover(9),{code:'stale-scope'})
  const malformed=await setup(()=>response({data:{...homeCoverFixture,position:101}}))
  await assert.rejects(malformed.api.getFamilyHomeCover(9),{status:409})
  let release
  const delayed=await setup(()=>new Promise(r=>release=r))
  const pending=delayed.api.getFamilyHomeCover(9)
  delayed.api.clearSession()
  release(response({data:homeCoverFixture}))
  await assert.rejects(pending,{code:'stale-scope'})
})
