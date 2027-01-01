// W14 真实多账号整合验证：真实注册/加入家庭/人物关系/动态称谓/私人称呼/会话与隔离
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from 'node:http'
import { startRealServer, makeUsername, PNG } from './helpers/real-server.mjs'
import { createRealApiAdapter } from '../yingqin-app/src/services/realApi.js'

let ctx, base, prevFlag, demoKeyBefore

before(async () => {
  prevFlag = process.env.YINGQIN_SELF_REGISTRATION_ENABLED
  process.env.YINGQIN_SELF_REGISTRATION_ENABLED = '1'
  demoKeyBefore = typeof localStorage !== 'undefined' ? localStorage.getItem('yingqin-m12-demo-v1') : null
  ctx = await startRealServer()
  base = ctx.base
})
after(async () => {
  if (ctx) await ctx.close()
  if (prevFlag === undefined) delete process.env.YINGQIN_SELF_REGISTRATION_ENABLED
  else process.env.YINGQIN_SELF_REGISTRATION_ENABLED = prevFlag
  if (typeof localStorage !== 'undefined' && demoKeyBefore === null) localStorage.removeItem('yingqin-m12-demo-v1')
})

async function req(path, { method = 'GET', token, body } = {}) {
  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) { headers.Authorization = `Bearer ${token}`; headers['X-Auth-Token'] = token }
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

async function selfRegister(prefix, familyName) {
  const r = await req('/api/yingqin/onboarding/register', {
    method: 'POST',
    body: { username: makeUsername(prefix), displayName: prefix, password: 'W14-Passw0rd-2026', familyName }
  })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.ok(r.body.token)
  return r.body
}

test('W14 自助注册默认关闭，显式开启后可注册并创建真实家庭', async () => {
  const saved = process.env.YINGQIN_SELF_REGISTRATION_ENABLED
  delete process.env.YINGQIN_SELF_REGISTRATION_ENABLED
  const denied = await req('/api/yingqin/onboarding/register', {
    method: 'POST',
    body: { username: makeUsername('blocked'), displayName: '阻止', password: 'W14-Passw0rd-2026', familyName: '测试' }
  })
  assert.equal(denied.status, 403)
  assert.equal(denied.body.reason, 'self-registration-disabled')
  process.env.YINGQIN_SELF_REGISTRATION_ENABLED = saved
})

test('W14 三账号真实家庭：父亲/儿子/女儿动态称谓、出生顺序与私人称呼独立性', async () => {
  // 账号 A 先注册并创建家庭（虚构测试数据，不接触真实家庭库）
  const A = await selfRegister('A_father', 'W14测试家庭')
  const B = await selfRegister('B_son', 'B临时家庭')
  const C = await selfRegister('C_daughter', 'C临时家庭')
  assert.equal(A.family.name, 'W14测试家庭')
  assert.ok(A.family.inviteCode)

  // B、C 用真实邀请码加入 A 的家庭（显式确认归档旧临时家庭）
  const jB = await req('/api/family/join', { method: 'POST', token: B.token, body: { code: A.family.inviteCode, confirmArchive: true } })
  const jC = await req('/api/family/join', { method: 'POST', token: C.token, body: { code: A.family.inviteCode, confirmArchive: true } })
  assert.equal(jB.status, 200)
  assert.equal(jC.status, 200)
  assert.equal(jB.body.data.id, A.family.id)
  assert.equal(jC.body.data.id, A.family.id)

  // 创建真实人物（父亲、儿子、女儿、母亲）与关系，不自动绑定任何账户
  const mkPerson = async (displayName, gender, birthDate) => {
    const r = await req('/api/yingqin/persons', {
      method: 'POST', token: A.token, body: { displayName, gender, birthDate }
    })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    return r.body.data
  }
  const father = await mkPerson('测试父亲', 'male', '1972-04-10')
  const mother = await mkPerson('测试母亲', 'female', '1974-08-20')
  const son = await mkPerson('测试儿子', 'male', '2000-01-15')
  const daughter = await mkPerson('测试女儿', 'female', '2003-06-08')

  const mkRel = async (fromPersonId, toPersonId, relationType) => {
    const r = await req('/api/yingqin/relationships', {
      method: 'POST', token: A.token, body: { fromPersonId, toPersonId, relationType }
    })
    assert.equal(r.status, 201, JSON.stringify(r.body))
  }
  await mkRel(father.id, mother.id, 'spouse')
  await mkRel(father.id, son.id, 'parent')
  await mkRel(mother.id, son.id, 'parent')
  await mkRel(father.id, daughter.id, 'parent')
  await mkRel(mother.id, daughter.id, 'parent')

  // 各账号本人确认关联（不代他人确认）
  for (const [who, person] of [[A, father], [B, son], [C, daughter]]) {
    const id = await req('/api/yingqin/identity', { token: who.token })
    assert.equal(id.body.data.viewerPersonId, null, '确认前不得自动绑定')
    const link = await req('/api/yingqin/person-links/confirm', {
      method: 'POST', token: who.token, body: { personId: person.id }
    })
    assert.equal(link.status, 200, JSON.stringify(link.body))
    assert.equal(link.body.data.created, true)
  }

  const term = async (who, target) => {
    const r = await req(`/api/yingqin/kinship/term?targetPersonId=${target.id}`, { token: who.token })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body.data
  }
  // A=父亲
  assert.equal((await term(A, son)).relationCode, 'son')
  assert.equal((await term(A, daughter)).relationCode, 'daughter')
  assert.equal((await term(A, father)).relationCode, 'self')
  // B=儿子（姐姐/妹妹按出生顺序：女儿 2003 晚于儿子 2000 → 妹妹）
  assert.equal((await term(B, father)).relationCode, 'father')
  assert.equal((await term(B, daughter)).relationCode, 'younger_sister')
  assert.equal((await term(B, son)).relationCode, 'self')
  // C=女儿（儿子 2000 早于女儿 2003 → 哥哥）
  assert.equal((await term(C, father)).relationCode, 'father')
  assert.equal((await term(C, son)).relationCode, 'older_brother')

  // 私人称呼：账号 B 将父亲设为「老爸」，账号 C 与账号 A 不受影响
  const alias = await req(`/api/yingqin/aliases/${father.id}`, {
    method: 'PUT', token: B.token, body: { alias: '老爸' }
  })
  assert.equal(alias.status, 200)
  assert.equal((await term(B, father)).displayName, '老爸')
  assert.equal((await term(B, father)).customAlias, '老爸')
  assert.equal((await term(B, father)).relationCode, 'father')
  assert.equal((await term(C, father)).customAlias, null)
  assert.equal((await term(C, father)).displayName, '父亲')
  assert.equal((await term(A, father)).displayName, '我')
  const aliasesB = await req('/api/yingqin/aliases', { token: B.token })
  const aliasesC = await req('/api/yingqin/aliases', { token: C.token })
  assert.equal(aliasesB.body.data.length, 1)
  assert.equal(aliasesC.body.data.length, 0)

  // 会话恢复、退出登录与重新登录
  const me = await req('/api/auth/me', { token: B.token })
  assert.equal(me.status, 200)
  assert.equal(me.body.user.familyId, A.family.id)
  const out = await req('/api/auth/logout', { method: 'POST', token: B.token })
  assert.equal(out.status, 200)
  assert.equal((await req('/api/auth/me', { token: B.token })).status, 401)
  const relogin = await req('/api/auth/login', {
    method: 'POST', body: { username: B.user.username, password: 'W14-Passw0rd-2026' }
  })
  assert.equal(relogin.status, 200)
  assert.equal((await term(relogin.body, father)).customAlias, '老爸')

  // 跨家庭隔离：D 在独立家庭无法读取 A 家庭的人物/称谓/称呼
  const D = await selfRegister('D_other', 'D独立家庭')
  assert.equal((await req(`/api/yingqin/persons/${father.id}`, { token: D.token })).status, 404)
  assert.equal((await req(`/api/yingqin/kinship/term?targetPersonId=${father.id}`, { token: D.token })).status, 404)
  assert.equal((await req(`/api/yingqin/aliases/${father.id}`, { method: 'PUT', token: D.token, body: { alias: '篡改' } })).status, 404)
  const dTerms = await req('/api/yingqin/kinship/terms', { token: D.token })
  assert.equal(dTerms.body.data.terms.length, 0)

  // 家庭权限与人物认领分离：A 是 owner，B/C 为 member；C 不能调用 owner 专用改名接口
  const fam = await req('/api/family', { token: C.token })
  assert.equal(fam.body.role, 'member')
  const rename = await req('/api/family', { method: 'PUT', token: C.token, body: { name: '篡改家庭名' } })
  assert.equal(rename.status, 403)
  const linkAgain = await req('/api/yingqin/person-links/confirm', {
    method: 'POST', token: C.token, body: { personId: son.id }
  })
  assert.equal(linkAgain.status, 409)
  assert.equal(linkAgain.body.reason, 'link-conflict')
  // 无关联的新账号认领已被确认的人物 → person-already-linked
  const E = await selfRegister('E_newcomer', 'E临时家庭')
  await req('/api/family/join', { method: 'POST', token: E.token, body: { code: A.family.inviteCode, confirmArchive: true } })
  const claimTaken = await req('/api/yingqin/person-links/confirm', {
    method: 'POST', token: E.token, body: { personId: son.id }
  })
  assert.equal(claimTaken.status, 409)
  assert.equal(claimTaken.body.reason, 'person-already-linked')
})

test('W14 前端真实状态映射：M13 展示文案、空状态与体验模式缓存隔离', async () => {
  const { mapRealSnapshot } = await import('../yingqin-app/src/services/realStore.js')
  const mapped = mapRealSnapshot({
    identity: {
      account: { id: 7, username: 'son_01', displayName: '儿子' },
      family: { id: 11, name: 'W14测试家庭', role: 'member', memberCount: 3 },
      viewerPersonId: 2
    },
    family: { id: 11, name: 'W14测试家庭', inviteCode: 'W14FAKE', members: [] },
    persons: [
      { id: 1, displayName: '父亲', gender: 'male', birthDate: '1972-04-10', linkedAccounts: [] },
      { id: 2, displayName: '儿子', gender: 'male', birthDate: '2000-01-15', linkedAccounts: [{ userId: 7, linkStatus: 'confirmed' }] },
      { id: 3, displayName: '女儿', gender: 'female', birthDate: '2003-06-08', linkedAccounts: [] }
    ],
    relationships: [
      { fromPersonId: 1, toPersonId: 2, relationType: 'parent' },
      { fromPersonId: 1, toPersonId: 3, relationType: 'parent' }
    ],
    terms: {
      terms: [
        { targetPersonId: 1, relationCode: 'father', displayName: '父亲', computedDisplayName: '父亲', customAlias: null, resolutionStatus: 'resolved' },
        { targetPersonId: 2, relationCode: 'self', displayName: '我', computedDisplayName: '我', customAlias: null, resolutionStatus: 'resolved' },
        { targetPersonId: 3, relationCode: 'younger_sister', displayName: '妹妹', computedDisplayName: '妹妹', customAlias: null, resolutionStatus: 'resolved' }
      ]
    },
    aliases: []
  })
  assert.equal(mapped.viewerId, 'p2')
  assert.equal(mapped.terms.p1.displayName, '爸爸')
  assert.equal(mapped.terms.p3.displayName, '妹妹')
  assert.equal(mapped.members.find(m => m.id === 'p1').parents.length, 0)
  assert.equal(mapped.members.find(m => m.id === 'p2').parents[0], 'p1')
  assert.equal(mapped.members.find(m => m.id === 'p2').kind, 'account')
  assert.equal(mapped.members.find(m => m.id === 'p3').kind, 'relative')
  assert.equal(mapped.user.role, '家人')
  assert.ok(typeof localStorage === 'undefined' || localStorage.getItem('yingqin-m12-demo-v1') === null)
})

test('W15 actual frontend adapter against isolated production HTTP routes: album, original, private favorite, independent home cover, recovery', async () => {
  const password='W15-Adapter-Pass123!'
  const newClient=async prefix=>{
    const api=createRealApiAdapter({baseUrl:base})
    const username=makeUsername(prefix)
    await api.selfRegister({username,displayName:prefix,password,familyName:prefix+'测试家庭'})
    const snapshot=await api.bootstrap()
    return {api,username,snapshot,fid:Number(snapshot.identity.family.id)}
  }
  const owner=await newClient('w15owner')
  const member=await newClient('w15member')
  const foreign=await newClient('w15foreign')
  await member.api.switchFamily({code:owner.snapshot.family.inviteCode,confirmArchive:true})
  const memberSnapshot=await member.api.bootstrap()
  assert.equal(Number(memberSnapshot.identity.family.id),owner.fid)
  const fid=owner.fid
  const album=await owner.api.createSharedAlbum(fid,{name:'适配器联调相册'})
  const original=new File([PNG],'w15-adapter.png',{type:'image/png'})
  const media=await owner.api.uploadSharedImage(fid,original)
  const recovered=await owner.api.recoverSharedImage(fid,original)
  assert.equal(recovered.id,media.id)
  const item=await owner.api.attachSharedImage(fid,album.id,media.id)
  assert.equal(item.mediaId,media.id)
  const shared=(await member.api.listSharedPhotos(fid)).items
  assert.equal(shared.length,1)
  assert.equal(shared[0].mediaId,media.id)
  assert.equal(shared[0].favorite,false)
  const bytes=await fetch(new URL(shared[0].media.url,base))
  assert.equal(bytes.status,200)
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()),PNG)
  await owner.api.setSharedPhotoFavorite(fid,media.id,true)
  assert.equal((await owner.api.listSharedPhotos(fid,{favoriteOnly:true})).pagination.total,1)
  assert.equal((await member.api.listSharedPhotos(fid,{favoriteOnly:true})).pagination.total,0)
  const initial=await owner.api.getFamilyHomeCover(fid)
  assert.equal(initial.cover,null)
  const cover=await owner.api.setFamilyHomeCover(fid,{mediaId:media.id,position:70,baseVersion:initial.version})
  const memberCover=await member.api.getFamilyHomeCover(fid)
  assert.equal(memberCover.cover.mediaId,media.id)
  assert.equal(memberCover.position,70)
  await assert.rejects(member.api.setFamilyHomeCover(fid,{mediaId:media.id,position:20,baseVersion:cover.version}),{status:403})
  await assert.rejects(owner.api.setFamilyHomeCover(fid,{mediaId:media.id,position:20,baseVersion:initial.version}),{status:409})
  assert.equal((await foreign.api.listSharedPhotos(foreign.fid)).items.length,0)
  await assert.rejects(foreign.api.listSharedPhotos(fid),{code:'stale-scope'})
  assert.equal((await foreign.api.getFamilyHomeCover(foreign.fid)).cover,null)
  const current=(await owner.api.listSharedAlbums(fid)).items.find(x=>x.id===album.id)
  await owner.api.deleteSharedAlbum(fid,album.id,current.version)
  assert.equal((await member.api.getFamilyHomeCover(fid)).cover,null)
  assert.equal((await owner.api.listSharedPhotos(fid,{favoriteOnly:true})).pagination.total,0)
  const trash=await owner.api.listSharedTrash(fid)
  assert.ok(trash.albums.some(x=>x.id===album.id))
  await owner.api.restoreSharedTrash(fid,album.id)
  assert.equal((await member.api.getFamilyHomeCover(fid)).cover.mediaId,media.id)
  assert.equal((await owner.api.listSharedPhotos(fid,{favoriteOnly:true})).pagination.total,1)
  const signed=memberCover.cover.url
  await member.api.logout()
  assert.equal((await fetch(new URL(signed,base))).status,401)
  await member.api.login({username:member.username,password})
  await member.api.bootstrap()
  assert.equal((await member.api.listSharedPhotos(fid)).items[0].mediaId,media.id)
  await member.api.logout()
  await owner.api.logout()
  await foreign.api.logout()
})

test('W16/W18 real interview original and family publication',async t=>{
  const password='W16-Audio-Pass123!'
  const newClient=async prefix=>{
    const api=createRealApiAdapter({baseUrl:base})
    const username=makeUsername(prefix)
    await api.selfRegister({username,displayName:prefix,password,familyName:prefix+'录音测试'})
    const snapshot=await api.bootstrap()
    return {api,username,snapshot,fid:Number(snapshot.identity.family.id)}
  }
  const owner=await newClient('w16owner'),member=await newClient('w16member'),outside=await newClient('w16other')
  await member.api.switchFamily({code:owner.snapshot.family.inviteCode,confirmArchive:true})
  await member.api.bootstrap()
  const fid=owner.fid
  // One second of synthetic silence: valid PCM WAV, no real voice.
  const pcm=Buffer.alloc(16000),header=Buffer.alloc(44)
  header.write('RIFF',0);header.writeUInt32LE(36+pcm.length,4);header.write('WAVEfmt ',8)
  header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22)
  header.writeUInt32LE(8000,24);header.writeUInt32LE(16000,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34)
  header.write('data',36);header.writeUInt32LE(pcm.length,40)
  const wav=Buffer.concat([header,pcm])
  const id='a25e2e77-a8cc-41f7-b808-d9aaa086f4a1'
  const file=new File([wav],'yingqin-interview-'+id+'.wav',{type:'audio/wav'})
  await assert.rejects(owner.api.saveInterviewAudio(fid,file,id),{status:400})
  const post=async(query,token=owner.api.getToken(),blob=file)=>{
    const form=new FormData();form.append('audio',blob,blob.name)
    return fetch(base+'/api/upload/interview-audio?'+query,{method:'POST',headers:token?{Authorization:'Bearer '+token}:{},body:form})
  }
  const accountId=Number(owner.snapshot.identity.account.id)
  const q='expectedFamilyId='+fid+'&expectedAccountId='+accountId+'&recordingId='+id+'&consent=family-share-v1'
  assert.equal((await post(q,null)).status,401)
  assert.equal((await post(q.replace('&expectedAccountId='+accountId,''))).status,400)
  assert.equal((await post(q.replace('expectedAccountId='+accountId,'expectedAccountId='+member.snapshot.identity.account.id))).status,409)
  await assert.rejects(owner.api.saveInterviewAudio(fid,file,id,{consent:true,expectedAccountId:member.snapshot.identity.account.id}),{code:'stale-scope'})
  assert.equal((await post('expectedFamilyId='+fid+'&recordingId='+id)).status,400)
  assert.equal((await post(q.replace('expectedFamilyId='+fid,'expectedFamilyId='+outside.fid))).status,409)
  const slashForm=new FormData();slashForm.append('audio',file,file.name)
  const slash=await fetch(base+'/api/upload/interview-audio/?recordingId='+id+'&consent=family-share-v1',{
    method:'POST',headers:{Authorization:'Bearer '+owner.api.getToken()},body:slashForm})
  assert.ok([400,404].includes(slash.status),'alternate route spelling must not bypass expected family')
  const legacyForm=new FormData();legacyForm.append('audio',file,file.name)
  const legacy=await fetch(base+'/api/upload/audio',{method:'POST',headers:{Authorization:'Bearer '+owner.api.getToken()},body:legacyForm})
  assert.equal(legacy.status,400)
  const saved=await owner.api.saveInterviewAudio(fid,file,id,{consent:true})
  assert.equal(saved.transcriptionStatus,'not-requested')
  assert.equal(Object.hasOwn(saved,'transcription'),false)
  assert.equal(saved.kind,'audio')
  const repeat=await owner.api.saveInterviewAudio(fid,file,id,{consent:true})
  assert.equal(repeat.id,saved.id)
  const altered=Buffer.from(wav);altered[44]=1
  await assert.rejects(owner.api.saveInterviewAudio(fid,new File([altered],file.name,{type:'audio/wav'}),id,{consent:true}),{status:409})
  const list=await owner.api.listInterviewAudio(fid,{recordingId:id})
  assert.equal(list.items.length,1)
  assert.equal(list.items[0].recordingId,id)
  assert.equal(list.items[0].id,saved.id)
  const read=await fetch(new URL(list.items[0].url,base))
  assert.equal(read.status,200)
  assert.deepEqual(Buffer.from(await read.arrayBuffer()),wav)
  assert.equal((await member.api.listInterviewAudio(fid,{recordingId:id})).items.length,0)
  assert.equal((await outside.api.listInterviewAudio(outside.fid)).items.length,0)
  await assert.rejects(outside.api.listInterviewAudio(fid),{code:'stale-scope'})
  for(const client of [owner,member]){
    const deleted=await fetch(base+'/api/upload/'+encodeURIComponent(saved.filename),{method:'DELETE',headers:{Authorization:'Bearer '+client.api.getToken()}})
    assert.equal(deleted.status,409)
    assert.equal((await deleted.json()).reason,'interview-original-protected')
  }
  const protectedBytes=await fetch(new URL(list.items[0].url,base))
  assert.deepEqual(Buffer.from(await protectedBytes.arrayBuffer()),wav)
  await t.test('W18 explicit publication: exact original references, consent, account/family isolation, repeat-safe history',async()=>{
    const ownerToken=owner.api.getToken(),memberToken=member.api.getToken(),outsideToken=outside.api.getToken()
    const memberId=Number(member.snapshot.identity.account.id),outsideId=Number(outside.snapshot.identity.account.id)
    const personResponse=await req('/api/yingqin/persons',{method:'POST',token:ownerToken,body:{displayName:'合成采访人物',gender:'male',birthDate:'1972-04-10'}})
    assert.equal(personResponse.status,201)
    const foreignPerson=await req('/api/yingqin/persons',{method:'POST',token:outsideToken,body:{displayName:'另一家庭人物'}})
    assert.equal(foreignPerson.status,201)
    const album=await owner.api.createSharedAlbum(fid,{name:'采访线索'})
    const photo=await owner.api.uploadSharedImage(fid,new File([PNG],'w18-fixture.png',{type:'image/png'}))
    await owner.api.attachSharedImage(fid,album.id,photo.id)
    const recordId='e25e2e77-a8cc-41f7-b808-d9aaa086f4a1'
    const record={recordId,personId:personResponse.body.data.id,topic:'合成主题',title:'合成故事',storyText:'仅用于自动化测试的文字。',
      outline:['测试问题'],turns:[{role:'prompt',text:'测试问题'},{role:'response',text:'合成回答',mediaId:saved.id,recordingId:id,durationSeconds:1}],
      photoMediaIds:[photo.id],shareConsent:'family-share-v1'}
    const endpoint='/api/yingqin/interviews',raw={...record,expectedFamilyId:fid,expectedAccountId:accountId}
    assert.equal((await req(endpoint,{method:'POST',body:raw})).status,401)
    assert.equal((await req(endpoint,{method:'POST',token:ownerToken,body:{...raw,shareConsent:false}})).status,400)
    assert.equal((await req(endpoint,{method:'POST',token:ownerToken,body:{...raw,expectedAccountId:memberId}})).status,409)
    assert.equal((await req(endpoint,{method:'POST',token:ownerToken,body:{...raw,expectedFamilyId:outside.fid}})).status,409)
    assert.equal((await req(endpoint,{method:'POST',token:ownerToken,body:{...raw,personId:foreignPerson.body.data.id}})).status,404)
    assert.equal((await req(endpoint,{method:'POST',token:ownerToken,body:{...raw,turns:[{role:'response',text:'',mediaId:photo.id,recordingId:id}]}})).status,404)
    assert.equal((await req(endpoint,{method:'POST',token:memberToken,body:{...raw,expectedAccountId:memberId}})).status,404)
    assert.equal((await req(endpoint,{method:'POST',token:ownerToken,body:{...raw,photoMediaIds:[saved.id]}})).status,404)
    assert.equal((await owner.api.listPublishedInterviews(fid)).pagination.total,0)
    // Inject a write failure into the production persisted mutation, with only this isolated synthetic DB.
    const {getDatabase}=await import('../server/src/models/database.js')
    const {publishInterviewRecord}=await import('../server/src/services/yingqinInterviewRecords.js')
    const sid=JSON.parse(Buffer.from(ownerToken.split('.')[1],'base64url').toString('utf8')).sid
    const failed=publishInterviewRecord(await getDatabase(),{familyId:fid,userId:accountId,sessionId:sid,body:raw},{save:()=>{throw Error('simulated W18 write failure')}})
    assert.equal(failed.status,503)
    assert.equal((await owner.api.listPublishedInterviews(fid)).pagination.total,0)
    const published=await owner.api.publishInterview(fid,record)
    assert.equal(published.replayed,false)
    assert.equal(published.record.personName,'合成采访人物')
    assert.equal(published.record.turns[1].mediaId,saved.id)
    assert.equal(published.record.turns[1].filename,saved.filename)
    assert.equal(published.record.photos[0].mediaId,photo.id)
    assert.equal(published.record.source,'manual-outline')
    assert.equal(Object.hasOwn(published.record,'requestHash'),false)
    const replay=await owner.api.publishInterview(fid,record)
    assert.equal(replay.replayed,true)
    assert.deepEqual(replay.record,published.record)
    await assert.rejects(owner.api.publishInterview(fid,{...record,title:'不同内容'}),{status:409})
    const memberRead=await member.api.getPublishedInterview(fid,recordId)
    assert.deepEqual(memberRead,published.record)
    assert.equal((await member.api.listPublishedInterviews(fid)).pagination.total,1)
    assert.equal((await outside.api.listPublishedInterviews(outside.fid)).pagination.total,0)
    await assert.rejects(outside.api.getPublishedInterview(outside.fid,recordId),{status:404})
    await assert.rejects(outside.api.getPublishedInterview(fid,recordId),{code:'stale-scope'})
    await assert.rejects(member.api.publishInterview(fid,record),{status:409})
    const legacyKey='yingqin.interview.v1.'+recordId
    assert.equal((await req('/api/data/'+legacyKey,{token:ownerToken})).status,404)
    assert.equal((await req('/api/data/'+legacyKey,{method:'PUT',token:memberToken,body:{expectedFamilyId:fid,value:null}})).status,403)
    const all=await req('/api/data',{token:ownerToken})
    assert.equal(Object.hasOwn(all.body.data,legacyKey),false)
    assert.equal((await req(endpoint,{token:ownerToken})).status,409)
    assert.equal((await req(endpoint+'?expectedFamilyId='+outside.fid+'&expectedAccountId='+outsideId,{token:ownerToken})).status,409)
    const sign=await req('/api/upload/sign?names='+encodeURIComponent(saved.filename),{token:memberToken})
    const bytes=await fetch(new URL(sign.body.urls[saved.filename],base))
    assert.equal(bytes.status,200)
    assert.deepEqual(Buffer.from(await bytes.arrayBuffer()),wav)
    const foreignSign=await req('/api/upload/sign?names='+encodeURIComponent(saved.filename),{token:outsideToken})
    assert.equal(Object.hasOwn(foreignSign.body.urls,saved.filename),false)
  })
  // ASR is explicitly disabled by default. Use a loopback provider stub
  // with synthetic WAV only, never call a production model.
  const prevEnabled=process.env.YINGQIN_INTERVIEW_ASR_ENABLED
  const prevUrl=process.env.WHISPER_API_URL
  let providerCalls=0,receivedOriginal=false,providerMode='candidate'
  const provider=createServer(async(req,res)=>{
    providerCalls++
    const chunks=[]
    for await(const chunk of req)chunks.push(chunk)
    receivedOriginal=Buffer.concat(chunks).includes(wav)
    res.writeHead(providerMode==='failure'?503:200,{'Content-Type':'application/json'})
    res.end(JSON.stringify({text:providerMode==='empty'?'':providerMode==='oversize'?'x'.repeat(10001):'合成测试候选文字'}))
  })
  await new Promise((resolve,reject)=>{provider.once('error',reject);provider.listen(0,'127.0.0.1',resolve)})
  try{
    delete process.env.YINGQIN_INTERVIEW_ASR_ENABLED
    process.env.WHISPER_API_URL='http://127.0.0.1:'+provider.address().port+'/transcribe'
    const endpoint='/api/upload/interview-audio/'+id+'/transcribe'
    await assert.rejects(owner.api.transcribeInterviewAudio(fid,saved.id,id),{status:400})
    await assert.rejects(owner.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true}),{status:503})
    assert.equal(providerCalls,0)
    process.env.YINGQIN_INTERVIEW_ASR_ENABLED='1'
    assert.equal((await req(endpoint,{method:'POST',body:{expectedFamilyId:fid,expectedAccountId:accountId,mediaId:saved.id,consent:'interview-asr-v1'}})).status,401)
    assert.equal((await req(endpoint,{method:'POST',token:owner.api.getToken(),body:{expectedFamilyId:fid,expectedAccountId:accountId,mediaId:saved.id}})).status,400)
    const asrPayload={expectedFamilyId:fid,expectedAccountId:accountId,mediaId:saved.id,consent:'interview-asr-v1'}
    assert.equal((await req(endpoint,{method:'POST',token:owner.api.getToken(),body:{...asrPayload,expectedAccountId:undefined}})).status,400)
    assert.equal((await req(endpoint,{method:'POST',token:owner.api.getToken(),body:{...asrPayload,expectedAccountId:member.snapshot.identity.account.id}})).status,409)
    await assert.rejects(owner.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true,expectedAccountId:member.snapshot.identity.account.id}),{code:'stale-scope'})
    await assert.rejects(member.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true}),{status:404})
    await assert.rejects(outside.api.transcribeInterviewAudio(outside.fid,saved.id,id,{consent:true}),{status:404})
    assert.equal(providerCalls,0)
    const result=await owner.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true})
    assert.deepEqual(result,{familyId:fid,accountId,mediaId:saved.id,recordingId:id,provider:'whisper',text:'合成测试候选文字',status:'candidate'})
    assert.equal(providerCalls,1);assert.equal(receivedOriginal,true)
    providerMode='empty'
    assert.equal((await owner.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true})).status,'empty')
    providerMode='failure'
    await assert.rejects(owner.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true}),{status:503})
    providerMode='oversize'
    await assert.rejects(owner.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true}),{status:502})
    providerMode='candidate'
    for(let i=0;i<2;i++)assert.equal((await owner.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true})).status,'candidate')
    assert.equal(providerCalls,6)
    await assert.rejects(owner.api.transcribeInterviewAudio(fid,saved.id,id,{consent:true}),{status:429})
    assert.equal(providerCalls,6)
    const after=await fetch(new URL(list.items[0].url,base))
    assert.deepEqual(Buffer.from(await after.arrayBuffer()),wav)
  }finally{
    provider.closeAllConnections?.()
    await new Promise(resolve=>provider.close(resolve))
    if(prevEnabled===undefined)delete process.env.YINGQIN_INTERVIEW_ASR_ENABLED;else process.env.YINGQIN_INTERVIEW_ASR_ENABLED=prevEnabled
    if(prevUrl===undefined)delete process.env.WHISPER_API_URL;else process.env.WHISPER_API_URL=prevUrl
  }
  const signed=list.items[0].url
  await owner.api.logout()
  assert.equal((await fetch(new URL(signed,base))).status,401)
  await owner.api.login({username:owner.username,password})
  await owner.api.bootstrap()
  assert.equal((await owner.api.listInterviewAudio(fid,{recordingId:id})).items[0].id,saved.id)
  assert.equal((await owner.api.getPublishedInterview(fid,'e25e2e77-a8cc-41f7-b808-d9aaa086f4a1')).turns[1].mediaId,saved.id)
  await owner.api.logout();await member.api.logout();await outside.api.logout()
})



test('W22B real family media backup: verified bytes, owner and scope checks, no cross-family or simulated success', async () => {
  const newClient=async prefix=>{
    const api=createRealApiAdapter({baseUrl:base})
    await api.selfRegister({username:makeUsername(prefix),displayName:prefix,password:'W22-Backup-Pass123!',familyName:prefix+'测试家庭'})
    const snapshot=await api.bootstrap()
    return {api,snapshot,fid:Number(snapshot.identity.family.id),uid:Number(snapshot.identity.account.id)}
  }
  const owner=await newClient('w22owner')
  const member=await newClient('w22member')
  const outsider=await newClient('w22other')
  await member.api.switchFamily({code:owner.snapshot.family.inviteCode,confirmArchive:true})
  const joined=await member.api.bootstrap()
  assert.equal(Number(joined.identity.family.id),owner.fid)
  const body={expectedFamilyId:owner.fid,expectedAccountId:owner.uid,confirmation:'server-media-backup-v1'}
  const post=(token,b)=>req('/api/upload/family-media-backup',{method:'POST',token,body:b})
  assert.equal((await post(null,body)).status,401)
  assert.equal((await post(owner.api.getToken(),{})).status,400)
  assert.equal((await post(owner.api.getToken(),{...body,confirmation:'no'})).status,400)
  assert.equal((await post(owner.api.getToken(),{...body,expectedAccountId:member.uid})).status,409)
  assert.equal((await post(owner.api.getToken(),{...body,expectedFamilyId:outsider.fid})).status,409)
  assert.equal((await post(member.api.getToken(),{...body,expectedAccountId:member.uid})).status,403)
  assert.equal((await post(outsider.api.getToken(),{...body,expectedAccountId:outsider.uid})).status,409)
  await assert.rejects(outsider.api.backupFamilyMedia(owner.fid),{code:'stale-scope'})
  assert.equal((await owner.api.backupFamilyMedia(owner.fid)).total,0)
  const a=await owner.api.uploadSharedImage(owner.fid,new File([PNG],'w22-owner.png',{type:'image/png'}))
  const b=await outsider.api.uploadSharedImage(outsider.fid,new File([PNG],'w22-other.png',{type:'image/png'}))
  const pcm=Buffer.alloc(1600),header=Buffer.alloc(44)
  header.write('RIFF',0);header.writeUInt32LE(36+pcm.length,4);header.write('WAVEfmt ',8)
  header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22)
  header.writeUInt32LE(8000,24);header.writeUInt32LE(16000,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34)
  header.write('data',36);header.writeUInt32LE(pcm.length,40)
  const wav=Buffer.concat([header,pcm]),recordingId=crypto.randomUUID()
  const recorded=await owner.api.saveInterviewAudio(owner.fid,new File([wav],'yingqin-interview-'+recordingId+'.wav',{type:'audio/wav'}),recordingId,{consent:true})
  const audioArchive=path.join(ctx.backupDir,String(owner.fid),crypto.createHash('sha256').update(wav).digest('hex'),recorded.filename)
  const sha=crypto.createHash('sha256').update(PNG).digest('hex')
  const archive=path.join(ctx.backupDir,String(owner.fid),sha,a.filename)
  const otherArchive=path.join(ctx.backupDir,String(outsider.fid),sha,b.filename)
  const source=path.join(ctx.uploadDir,a.filename)
  assert.equal(fs.existsSync(archive),false)
  const first=await owner.api.backupFamilyMedia(owner.fid)
  assert.equal(first.total,2);assert.equal(first.backedUp,2);assert.equal(first.verified,2);assert.equal(first.failed,0)
  assert.deepEqual(fs.readFileSync(audioArchive),wav)
  assert.deepEqual(fs.readFileSync(archive),PNG)
  assert.deepEqual(fs.readFileSync(source),PNG)
  assert.equal(fs.existsSync(otherArchive),false)
  const response=await post(owner.api.getToken(),body)
  assert.equal(response.status,200)
  assert.deepEqual(Object.keys(response.body.data).sort(),['accountId','checkedAt','familyId','summary'])
  assert.equal(response.body.data.summary.alreadyPresent,2)
  fs.writeFileSync(source,Buffer.from('synthetic corrupted source'))
  try {
    await assert.rejects(owner.api.backupFamilyMedia(owner.fid),{reason:'media-backup-failed'})
    assert.deepEqual(fs.readFileSync(archive),PNG)
    assert.deepEqual(fs.readFileSync(source),Buffer.from('synthetic corrupted source'))
  } finally { fs.writeFileSync(source,PNG) }
})


test('W24 consented real followup HTTP route, bounded model payload and no demo fallback',async()=>{
 const api=createRealApiAdapter({baseUrl:base})
 await api.selfRegister({username:makeUsername('w24owner'),displayName:'合成测试',password:'W24-test-pass-123!',familyName:'合成家庭'})
 const snap=await api.bootstrap(),fid=Number(snap.identity.family.id),uid=Number(snap.identity.account.id)
 const turns=[{role:'prompt',text:'小时候住在哪里？'},{role:'response',text:'我小时候住在河边。',secret:'must-not-send'}]
 const body={expectedFamilyId:fid,expectedAccountId:uid,topic:'童年的家',turns,consent:'interview-followup-v1'}
 const endpoint='/api/yingqin/interviews/followup',post=b=>req(endpoint,{method:'POST',token:api.getToken(),body:b})
 const axios=(await import('axios')).default,oldAdapter=axios.defaults.adapter
 const keys=['YINGQIN_INTERVIEW_FOLLOWUP_ENABLED','DOUBAO_API_KEY','QWEN_API_KEY'],previous=Object.fromEntries(keys.map(k=>[k,process.env[k]]))
 let calls=0,mode='valid',sent
 axios.defaults.adapter=async config=>{
  calls++;sent=JSON.parse(config.data)
  if(mode==='error')throw Error('synthetic failure')
  return {status:200,statusText:'OK',headers:{},config,data:{choices:[{message:{content:mode==='invalid'?'这是一个虚构故事。':'河边小时候最喜欢做什么？'}}]}}
 }
 try{
  delete process.env.YINGQIN_INTERVIEW_FOLLOWUP_ENABLED;process.env.DOUBAO_API_KEY='synthetic-not-a-real-key';delete process.env.QWEN_API_KEY
  assert.equal((await req(endpoint,{method:'POST',body})).status,401)
  assert.equal((await post({...body,consent:false})).status,400)
  assert.equal((await post({...body,expectedFamilyId:fid+10000})).status,409)
  assert.equal((await post({...body,expectedAccountId:uid+10000})).status,409)
  await assert.rejects(api.generateInterviewFollowup(fid,{topic:body.topic,turns}),{status:400})
  await assert.rejects(api.generateInterviewFollowup(fid,{topic:body.topic,turns,consent:true}),{status:503})
  assert.equal(calls,0)
  process.env.YINGQIN_INTERVIEW_FOLLOWUP_ENABLED='1'
  assert.equal((await post({...body,turns:[{role:'prompt',text:'问题？'}]})).status,400)
  assert.equal((await post({...body,turns:[{role:'response',text:'x'.repeat(1001)}]})).status,400)
  const result=await api.generateInterviewFollowup(fid,{topic:body.topic,turns,consent:true})
  assert.deepEqual(result,{familyId:fid,accountId:uid,text:'河边小时候最喜欢做什么？',provider:'doubao',status:'generated'})
  assert.equal(calls,1);assert.deepEqual(JSON.parse(sent.messages[1].content),{topic:body.topic,turns:turns.map(({role,text})=>({role,text}))})
  mode='error';await assert.rejects(api.generateInterviewFollowup(fid,{topic:body.topic,turns,consent:true}),{status:502})
  mode='invalid';await assert.rejects(api.generateInterviewFollowup(fid,{topic:body.topic,turns,consent:true}),{status:502})
  mode='valid';for(let i=0;i<3;i++)await api.generateInterviewFollowup(fid,{topic:body.topic,turns,consent:true})
  assert.equal(calls,6)
  await assert.rejects(api.generateInterviewFollowup(fid,{topic:body.topic,turns,consent:true}),{status:429})
  assert.equal(calls,6)
 }finally{axios.defaults.adapter=oldAdapter;for(const k of keys){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k]}await api.logout()}
})

test('W26 story draft: consent, scope, text only, reject truncation',async()=>{
 const api=createRealApiAdapter({baseUrl:base})
 await api.selfRegister({username:makeUsername('w26owner'),displayName:'合成测试',password:'W26-test-pass-123!',familyName:'合成家庭'})
 const {identity}=await api.bootstrap(),fid=Number(identity.family.id),uid=Number(identity.account.id)
 const text='那天，我们在河边。',body={expectedAccountId:uid,expectedFamilyId:fid,text,consent:'interview-story-v1'}
 const endpoint='/api/yingqin/interviews/story-draft',post=b=>req(endpoint,{method:'POST',token:api.getToken(),body:b})
 const axios=(await import('axios')).default,old=axios.defaults.adapter
 const env=['YINGQIN_INTERVIEW_STORY_ENABLED','DOUBAO_API_KEY','QWEN_API_KEY'].map(k=>[k,process.env[k]])
 let calls=0,finish='stop',sent
 axios.defaults.adapter=async config=>{
  calls++;sent=JSON.parse(config.data)
  return {status:200,headers:{},config,data:{choices:[{finish_reason:finish,message:{content:'那天我们在河边。'}}]}}
 }
 try{
  delete process.env.YINGQIN_INTERVIEW_STORY_ENABLED;process.env.DOUBAO_API_KEY='synthetic';delete process.env.QWEN_API_KEY
  assert.equal((await req(endpoint,{method:'POST',body})).status,401)
  await assert.rejects(api.generateStoryDraft(fid,{text}),{status:400})
  assert.equal((await post(body)).status,503)
  process.env.YINGQIN_INTERVIEW_STORY_ENABLED='1'
  for(const patch of [{consent:'interview-followup-v1'},{text:' '},{text:'a'.repeat(8001)}])assert.equal((await post({...body,...patch})).status,400)
  assert.equal((await post({...body,expectedFamilyId:fid+1})).status,409)
  assert.equal(calls,0)
  assert.equal((await post({...body,member:'excluded-secret'})).status,200)
  assert.equal(sent.messages[1].content,text);assert.ok(!JSON.stringify(sent).includes('excluded-secret'))
  assert.equal((await api.generateStoryDraft(fid,{text,consent:true})).text,'那天我们在河边。')
  finish='length';await assert.rejects(api.generateStoryDraft(fid,{text,consent:true}),{status:502})
 }finally{
  axios.defaults.adapter=old
  for(const [k,x] of env)if(x===undefined)delete process.env[k];else process.env[k]=x
 }
})
