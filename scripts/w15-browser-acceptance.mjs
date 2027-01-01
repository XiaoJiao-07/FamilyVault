/**
 * W15 built-app acceptance, using real Express + SQLite and three isolated Chromium contexts.
 * Run from checkout root after npm ci and npm ci --prefix yingqin-app:
 *   npx playwright install chromium
 *   node scripts/w15-browser-acceptance.mjs
 * Only temporary fake-family storage; no live server, production data, or external AI.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { chromium } from 'playwright'
import { startRealServer, PNG } from '../tests/helpers/real-server.mjs'

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
const appRoot=path.join(root,'yingqin-app')
const requireApp=createRequire(path.join(appRoot,'package.json'))
const {build,preview}=await import(pathToFileURL(requireApp.resolve('vite')).href)
let api,web,browser
const contexts=[],errors=[],steps=[]
let stage='initialize'
const evidence=process.env.W15_EVIDENCE_DIR?path.resolve(process.env.W15_EVIDENCE_DIR):null
const albumName='W15 浏览器验收相册'
const photoName='w15-browser-original'
const timeout=30000
const record=label=>{steps.push(label);console.log('PASS '+label)}
async function expectVisible(locator){await locator.waitFor({state:'visible',timeout})}
async function expectImage(page,locator){
  await expectVisible(locator)
  await locator.evaluate(img=>img.scrollIntoView())
  await page.waitForFunction(img=>img.complete&&img.naturalWidth>0&&img.currentSrc.includes('/api/upload/'),await locator.elementHandle(),{timeout})
}
async function capture(page,name){
  if(evidence)await page.screenshot({path:path.join(evidence,name+'.png'),fullPage:true})
}
async function checkLayout(page,name){
  const layout=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}))
  assert.ok(layout.scroll<=layout.width+2,name+' horizontal overflow: '+JSON.stringify(layout))
}
async function newPage(name,options){
  const context=await browser.newContext(options)
  contexts.push(context)
  const page=await context.newPage()
  page.setDefaultTimeout(timeout)
  page.on('pageerror',error=>errors.push({context:name,message:error.message}))
  return page
}
let navigationId=0
async function open(page,route='/'){
  // A new query forces a single document load, without aborting an in-flight hash navigation.
  await page.goto(web.base+'/?visit='+(++navigationId)+'&w14=real#'+route,{waitUntil:'domcontentloaded'})
  await expectVisible(page.locator('.demo-banner').filter({hasText:'真实模式'}))
}
// Wait for the SPA and its asynchronous draft lease before exercising a cold reload.
async function checkInterviewReload(page,label,ready){
  const banner=page.locator('.demo-banner').filter({hasText:'真实模式'})
  stage='W20 '+label+' initial navigation'
  await page.goto(web.base+'/?w14=real#/ai/interview')
  await expectVisible(banner)
  await expectVisible(ready)
  stage='W20 '+label+' reload'
  await page.reload({waitUntil:'domcontentloaded'})
  await expectVisible(banner)
  await expectVisible(ready)
}
async function login(page,account){
  await page.goto(web.base+'/#/login')
  await page.getByPlaceholder('请输入用户名').fill(account.username)
  await page.getByPlaceholder('请输入密码').fill(account.password)
  await page.locator('.auth-card button.btn').filter({hasText:/^登录$/}).click()
  await page.waitForURL(/w14=real#\//,{timeout})
  await expectVisible(page.locator('.demo-banner').filter({hasText:'真实模式'}))
}
async function join(account,owner){
  const res=await fetch(api.base+'/api/family/join',{method:'POST',headers:api.jsonHeaders(account.token),body:JSON.stringify({code:owner.family.inviteCode,confirmArchive:true})})
  assert.equal(res.status,200,'test family join')
  const result=await res.json()
  assert.equal(Number(result.data.id),Number(owner.family.id))
}
try{
  if(evidence)fs.mkdirSync(evidence,{recursive:true})
  // Test must never inherit an enabled external model configuration.
  process.env.YINGQIN_INTERVIEW_ASR_ENABLED='0'
  process.env.YINGQIN_INTERVIEW_FOLLOWUP_ENABLED='0'
  api=await startRealServer()
  stage='build'
  const outDir=path.join(api.root,'w15-built-app')
  const previous=process.env.NODE_ENV
  try{
    process.env.NODE_ENV='production'
    await build({root:appRoot,configFile:path.join(appRoot,'vite.config.js'),mode:'production',build:{outDir,emptyOutDir:true}})
  }finally{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous}
  record('production Vue build')
  stage='preview'
  const previewServer=await preview({root:appRoot,configFile:path.join(appRoot,'vite.config.js'),mode:'production',build:{outDir},preview:{host:'127.0.0.1',port:0,strictPort:true,proxy:{'/api':{target:api.base,changeOrigin:true}}}})
  web={server:previewServer.httpServer,base:'http://127.0.0.1:'+previewServer.httpServer.address().port}
  browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']})
  stage='isolated fixtures'
  const owner=await api.register('w15owner'),member=await api.register('w15member'),foreign=await api.register('w15foreign')
  await join(member,owner)
  let desktop=await newPage('owner-desktop',{viewport:{width:1440,height:900}})
  const mobile=await newPage('member-mobile',{viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:1})
  const outside=await newPage('foreign',{viewport:{width:1280,height:800}})
  stage='desktop login and album creation'
  await login(desktop,owner)
  await open(desktop,'/albums')
  await desktop.getByRole('button',{name:'新建相册',exact:true}).click()
  await desktop.getByPlaceholder('例如：小满的成长').fill(albumName)
  await desktop.getByRole('button',{name:'创建相册',exact:true}).click()
  await desktop.waitForURL(/#\/albums\/\d+$/,{timeout})
  const albumRoute=new URL(desktop.url()).hash.slice(1)
  await expectVisible(desktop.getByRole('heading',{name:albumName,exact:true}))
  record('real UI login and album creation')
  stage='desktop upload'
  await desktop.locator('.upload-box input[type=file]').setInputFiles({name:photoName+'.png',mimeType:'image/png',buffer:PNG})
  await expectVisible(desktop.locator('.queue-item').filter({hasText:'已加入共享相册'}))
  const ownerCell=desktop.locator('.photo.cell').filter({hasText:photoName})
  await expectImage(desktop,ownerCell.locator('img'))
  await checkLayout(desktop,'owner album')
  await capture(desktop,'desktop-upload')
  record('real multipart upload and signed image rendering')
  stage='desktop favorite and cover'
  await ownerCell.getByRole('button',{name:'收藏',exact:true}).click()
  await expectVisible(ownerCell.getByRole('button',{name:'取消收藏',exact:true}))
  await ownerCell.click({position:{x:12,y:12}})
  await expectVisible(desktop.locator('.viewer'))
  await desktop.getByRole('button',{name:'更多 ⋯',exact:true}).click()
  await desktop.getByRole('button',{name:'设为家庭封面',exact:true}).click()
  await expectVisible(desktop.getByText('已设为家庭封面（相册封面保持不变）',{exact:true}))
  await desktop.getByRole('button',{name:'← 返回',exact:true}).click()
  await open(desktop,'/')
  await expectImage(desktop,desktop.locator('figure.cover > img'))
  await desktop.getByRole('button',{name:'调整裁剪',exact:true}).click()
  const range=desktop.locator('.modal input[type=range]')
  await range.fill('75')
  await desktop.getByRole('button',{name:'保存裁剪',exact:true}).click()
  await desktop.waitForFunction(()=>document.querySelector('figure.cover > img')?.style.objectPosition==='50% 75%')
  await desktop.reload({waitUntil:'domcontentloaded'})
  await desktop.waitForFunction(()=>document.querySelector('figure.cover > img')?.style.objectPosition==='50% 75%')
  await expectImage(desktop,desktop.locator('figure.cover > img'))
  await capture(desktop,'desktop-home-cover')
  record('favorite and independent home cover persist after reload')
  stage='mobile family member'
  await login(mobile,member)
  await open(mobile,'/')
  await expectImage(mobile,mobile.locator('figure.cover > img'))
  await mobile.waitForFunction(()=>document.querySelector('figure.cover > img')?.style.objectPosition==='50% 75%')
  assert.equal(await mobile.getByRole('button',{name:'调整裁剪',exact:true}).count(),0)
  await checkLayout(mobile,'member home')
  await capture(mobile,'mobile-shared-cover')
  await open(mobile,albumRoute)
  const memberCell=mobile.locator('.photo.cell').filter({hasText:photoName})
  await expectImage(mobile,memberCell.locator('img'))
  await expectVisible(memberCell.getByRole('button',{name:'收藏',exact:true}))
  await checkLayout(mobile,'member album')
  await capture(mobile,'mobile-shared-album')
  record('mobile sees same original and cover but not private favorite')
  stage='foreign family isolation'
  await login(outside,foreign)
  await open(outside,'/albums')
  await expectVisible(outside.getByText(/真实共享相册 · 已读取 0\/0 个相册，0\/0 张照片/))
  assert.equal(await outside.getByText(albumName,{exact:true}).count(),0)
  await open(outside,'/')
  await expectVisible(outside.getByText('还没有家庭封面',{exact:true}))
  assert.equal(await outside.locator('figure.cover').count(),0)
  record('foreign family sees neither album nor cover')
  stage='delete and restore'
  await open(desktop,albumRoute)
  await desktop.getByRole('button',{name:'删除相册',exact:true}).click()
  await desktop.getByRole('button',{name:'移入回收站',exact:true}).click()
  await desktop.waitForURL(/#\/albums$/,{timeout})
  await open(desktop,'/trash')
  const row=desktop.locator('.listitem').filter({hasText:albumName})
  await expectVisible(row)
  await row.getByRole('button',{name:'恢复',exact:true}).click()
  await row.waitFor({state:'detached',timeout})
  await open(desktop,albumRoute)
  await expectImage(desktop,desktop.locator('.photo.cell').filter({hasText:photoName}).locator('img'))
  stage='W31 upload a distinct temporary interview cover'
  const temporaryName='w31-temporary-cover'
  const temporaryPNG=await desktop.evaluate(()=>{
    const canvas=document.createElement('canvas')
    canvas.width=17;canvas.height=19
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='#7a2547';ctx.fillRect(0,0,17,19)
    return canvas.toDataURL().split(',')[1]
  })
  await desktop.locator('.upload-box input[type=file]').setInputFiles({name:temporaryName+'.png',mimeType:'image/png',buffer:Buffer.from(temporaryPNG,'base64')})
  await expectImage(desktop,desktop.locator('.photo.cell').filter({hasText:temporaryName}).locator('img'))
  await open(desktop,'/favorites')
  await expectVisible(desktop.getByText(photoName,{exact:true}))
  record('UI soft delete and restore retains original and favorite')
  stage='W17 same-profile local original isolation'
  const moduleUrl=source=>'data:text/javascript;base64,'+Buffer.from(source).toString('base64')
  const recorderModule=moduleUrl(fs.readFileSync(path.join(appRoot,'src/lib/interviewRecorder.js'),'utf8'))
  const draftModule=moduleUrl(fs.readFileSync(path.join(appRoot,'src/lib/interviewAudioDraft.js'),'utf8').replace("'./interviewRecorder.js'",JSON.stringify(recorderModule)))
  const isolation=await desktop.evaluate(async url=>{
    const {createOriginalDraftStore,originalDraftKey}=await import(url)
    const d=createOriginalDraftStore(),key=originalDraftKey('99999:99999','synthetic-owner')
    const id='a25e2e77-a8cc-41f7-b808-d9aaa086f4a1',otherId='125e2e77-a8cc-41f7-b808-d9aaa086f4a1'
    const draft={id,file:new File([new Uint8Array([1,2,3])],'yingqin-interview-'+id+'.webm',{type:'audio/webm'}),createdAt:Date.now(),duration:1}
    await d.save(key,draft)
    const otherAccount=await d.read(originalDraftKey('99998:99999','synthetic-other'))
    const otherFamily=await d.read(originalDraftKey('99999:99998','synthetic-owner'))
    const otherUsername=await d.read(originalDraftKey('99999:99999','synthetic-other'))
    let overwriteRejected=false,storageRejected=false
    try{await d.save(key,{...draft,id:otherId,file:new File(['other'],'yingqin-interview-'+otherId+'.webm',{type:'audio/webm'})})}catch{overwriteRejected=true}
    try{await createOriginalDraftStore({indexedDB:null}).save(key,draft)}catch{storageRejected=true}
    const wrongDelete=await d.remove(key,otherId),kept=(await d.read(key)).id===id
    const bytes=Array.from(new Uint8Array(await (await d.read(key)).file.arrayBuffer()))
    await d.remove(key,id)
    return {otherAccount,otherFamily,otherUsername,overwriteRejected,storageRejected,wrongDelete,kept,bytes,deleted:await d.read(key)===null}
  },draftModule)
  assert.deepEqual(isolation,{otherAccount:null,otherFamily:null,otherUsername:null,overwriteRejected:true,storageRejected:true,wrongDelete:false,kept:true,bytes:[1,2,3],deleted:true})
  record('real IndexedDB scoped read, no overwrite, conditional cleanup and failure rejection')
  stage='W17 stopped interview audio recovery'
  // Real account registration creates a household, not necessarily a person profile.
  // Explicitly create a synthetic interviewee in the owner family and select that profile.
  const intervieweeName='W17 合成测试受访者'
  const personResponse=await fetch(api.base+'/api/yingqin/persons',{
    method:'POST',headers:api.jsonHeaders(owner.token),
    body:JSON.stringify({displayName:intervieweeName,gender:'male',birthDate:'1972-04-10'})
  })
  assert.equal(personResponse.status,201,'synthetic interviewee creation')
  const person=(await personResponse.json()).data
  assert.ok(person?.id,'real person identity required')
  // Chromium supplies synthetic audio, never a person's microphone.
  await desktop.context().grantPermissions(['microphone'],{origin:web.base})
  await open(desktop,'/ai/interview')
  await desktop.getByRole('heading',{name:intervieweeName,exact:true}).click()
  await desktop.locator('button.photo').filter({hasText:temporaryName}).click()
  await desktop.locator('button.photo').filter({hasText:photoName}).click()
  await desktop.getByRole('button',{name:'开始采访',exact:true}).click()
  await expectVisible(desktop.getByRole('heading',{name:new RegExp('正在采访 '+intervieweeName)}))
  const consent=desktop.getByRole('checkbox',{name:/受访者同意录音/})
  await consent.check()
  await desktop.getByRole('button',{name:'开始真实录音'}).click()
  await expectVisible(desktop.getByRole('button',{name:'停止录音',exact:true}))
  await desktop.waitForTimeout(1300)
  await desktop.getByRole('button',{name:'停止录音',exact:true}).click()
  await expectVisible(desktop.getByText(/本机原声草稿已保存/))
  const firstName=await desktop.getByRole('link',{name:'下载原声'}).getAttribute('download')
  assert.match(firstName,/^yingqin-interview-.*\.(webm|mp4|ogg)$/)
  const firstBytes=await desktop.locator('audio').first().evaluate(async el=>Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer())))
  assert.ok(firstBytes.length>0)
  desktop.once('dialog',dialog=>dialog.accept())
  await desktop.reload({waitUntil:'domcontentloaded'})
  await desktop.getByRole('button',{name:'恢复草稿',exact:true}).click()
  await expectVisible(desktop.getByText(/已找回之前的原声/))
  assert.equal(await desktop.getByRole('link',{name:'下载原声'}).getAttribute('download'),firstName)
  const recoveredBytes=await desktop.locator('audio').first().evaluate(async el=>Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer())))
  assert.deepEqual(recoveredBytes,firstBytes)
  assert.equal(await consent.isChecked(),false)
  assert.ok(await desktop.getByRole('button',{name:'保存原声到家庭'}).isDisabled())
  await consent.check()
  // Simulate a failed request without altering any real backend files.
  const rejectOnce=route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({success:false,message:'合成测试：暂时不可用'})})
  await desktop.route('**/api/upload/interview-audio?*',rejectOnce,{times:1})
  await desktop.getByRole('button',{name:'保存原声到家庭'}).click()
  await expectVisible(desktop.getByText(/原声仍保留，可重试同一录音或下载/))
  assert.equal(await desktop.getByRole('link',{name:'下载原声'}).getAttribute('download'),firstName)
  await desktop.getByRole('button',{name:'保存原声到家庭'}).click()
  await expectVisible(desktop.getByText('已找回并保存原声，可在原声列表查看',{exact:true}))
  await desktop.getByRole('link',{name:'下载原声'}).waitFor({state:'detached'})
  await desktop.getByRole('button',{name:'开始真实录音'}).waitFor({state:'visible'})
  await desktop.waitForFunction(()=>Array.from(document.querySelectorAll('audio')).some(a=>a.src.includes('/api/upload/')))
  const uri=await desktop.locator('audio').first().getAttribute('src')
  const uploadBytes=await desktop.evaluate(async url=>Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer())),uri)
  assert.deepEqual(uploadBytes,firstBytes)
  await desktop.getByRole('button',{name:'保存草稿并退出',exact:true}).click()
  await desktop.waitForURL(/#\/ai$/,{timeout})
  await open(desktop,'/ai/interview')
  await desktop.getByRole('button',{name:'恢复草稿',exact:true}).click()
  await expectVisible(desktop.getByRole('button',{name:'开始真实录音'}))
  assert.equal(await desktop.getByText(/已找回之前的原声/).count(),0)
  await capture(desktop,'w17-original-recovery-completed')
  record('synthetic microphone, stopped draft reload, explicit consent, failed upload retry, original bytes and exit')
  stage='W18 publish and read'
  // New recording is attached to this interview; recovered earlier audio remains in the library.
  await consent.check()
  await desktop.getByRole('button',{name:'开始真实录音'}).click()
  await expectVisible(desktop.getByRole('button',{name:'停止录音',exact:true}))
  await desktop.waitForTimeout(1300)
  await desktop.getByRole('button',{name:'停止录音',exact:true}).click()
  await expectVisible(desktop.getByText(/本机原声草稿已保存/))
  const storyBytes=await desktop.locator('audio[src^="blob:"]').first().evaluate(async el=>Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer())))
  await desktop.getByRole('button',{name:'保存原声到家庭'}).click()
  await expectVisible(desktop.getByText('原声已保存到家庭服务器；尚未转写',{exact:true}))
  await desktop.getByRole('button',{name:'开始真实录音'}).waitFor({state:'visible'})
  stage='W19 explicit transcription with default-off service and synthetic candidate'
  const asrButton=desktop.getByRole('button',{name:'语音转写',exact:true})
  const queryAsr='**/api/upload/interview-audio/*/transcribe'
  // First request is sent to the actual default-off server, with no provider.
  await asrButton.click()
  await expectVisible(desktop.getByText('授权本段原声语音识别？',{exact:true}))
  const disabledAsr=desktop.waitForResponse(r=>r.url().endsWith('/transcribe')&&r.request().method()==='POST')
  await desktop.getByRole('button',{name:'同意并转写',exact:true}).click()
  assert.equal((await disabledAsr).status(),503)
  await expectVisible(desktop.getByText(/语音识别服务尚未启用/))
  // Only the UI response is synthetic in this browser step. The real route and
  // file bytes are tested separately in the root HTTP integration suite.
  let releaseAsr,seenAsr
  const gate=new Promise(resolve=>{releaseAsr=resolve})
  const arrived=new Promise(resolve=>{seenAsr=resolve})
  const rawAnswer=desktop.getByPlaceholder('尚未转写，可手动填写原话')
  await rawAnswer.fill('手工原话（不可覆盖）')
  await desktop.route(queryAsr,async route=>{
    const body=route.request().postDataJSON()
    assert.equal(body.consent,'interview-asr-v1')
    assert.ok(Number.isSafeInteger(body.expectedAccountId)&&body.expectedAccountId>0)
    assert.ok(Number.isSafeInteger(body.expectedFamilyId)&&body.expectedFamilyId>0)
    const recordingId=new URL(route.request().url()).pathname.split('/').at(-2)
    seenAsr()
    await gate
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,data:{familyId:body.expectedFamilyId,accountId:body.expectedAccountId,mediaId:body.mediaId,recordingId,provider:'whisper',text:'合成转写候选',status:'candidate'}})})
  },{times:1})
  await asrButton.click()
  await desktop.getByRole('button',{name:'同意并转写',exact:true}).click()
  await Promise.race([arrived,new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('ASR request did not arrive')),timeout);t.unref()})])
  try{
    await expectVisible(desktop.getByRole('button',{name:'识别中…',exact:true}))
    assert.equal(await desktop.getByRole('button',{name:'结束采访，整理故事'}).isDisabled(),true)
    assert.equal(await desktop.getByRole('button',{name:'采访历史',exact:true}).isDisabled(),true)
    assert.equal(await desktop.getByRole('button',{name:'保存草稿并退出',exact:true}).isDisabled(),true)
    assert.equal(await desktop.getByRole('button',{name:'移除草稿引用（原声保留）'}).isDisabled(),true)
  }finally{releaseAsr()}
  const candidate=desktop.getByLabel('机器转写候选')
  await expectVisible(candidate)
  assert.equal(await candidate.inputValue(),'合成转写候选')
  assert.equal(await rawAnswer.inputValue(),'手工原话（不可覆盖）')
  assert.equal(await desktop.getByRole('button',{name:'采用到空白回答'}).isDisabled(),true)
  await desktop.reload({waitUntil:'domcontentloaded'})
  await desktop.getByRole('button',{name:'恢复草稿',exact:true}).click()
  await expectVisible(candidate)
  assert.equal(await candidate.inputValue(),'合成转写候选')
  assert.equal(await rawAnswer.inputValue(),'手工原话（不可覆盖）')
  await rawAnswer.fill('')
  await desktop.getByRole('button',{name:'采用到空白回答'}).click()
  assert.equal(await rawAnswer.inputValue(),'合成转写候选')
  await capture(desktop,'w19-transcription-candidate')
  record('W19 default-off real endpoint, synthetic candidate, pending guards, no overwrite, reload and explicit adoption')
  stage='W24 explicit real followup'
  const follow=desktop.getByRole('button',{name:'AI 智能追问',exact:true})
  await follow.click()
  await expectVisible(desktop.getByText('授权 AI 生成下一道问题？',{exact:true}))
  const disabledFollow=desktop.waitForResponse(r=>r.url().endsWith('/interviews/followup')&&r.request().method()==='POST')
  await desktop.getByRole('button',{name:'同意并生成追问',exact:true}).click()
  assert.equal((await disabledFollow).status(),503)
  await expectVisible(desktop.getByText(/真实 AI 追问尚未启用/))
  await desktop.route('**/api/yingqin/interviews/followup',async route=>{
    const b=route.request().postDataJSON()
    assert.equal(b.consent,'interview-followup-v1')
    assert.ok(!b.turns.some(t=>t.text.includes('我们聊聊「')),'automatic member greeting excluded')
    assert.equal(b.turns.at(-1).text,'合成转写候选')
    assert.ok(b.turns.every(t=>Object.keys(t).sort().join(',')==='role,text'))
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,data:{familyId:b.expectedFamilyId,accountId:b.expectedAccountId,text:'您还记得那天的天气吗？',provider:'doubao',status:'generated'}})})
  },{times:1})
  await follow.click()
  await desktop.getByRole('button',{name:'同意并生成追问',exact:true}).click()
  await expectVisible(desktop.getByText('您还记得那天的天气吗？',{exact:true}))
  await expectVisible(desktop.getByText('AI 生成提问',{exact:true}))
  record('W24 real default-off route and synthetic question shown with provenance')
  stage='W20 device draft opt-in and cross-tab/relogin'
  assert.equal(await desktop.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('yingqin-real-device-interview-v1:')).length),0)
  await desktop.getByRole('button',{name:'在此设备保留草稿',exact:true}).click()
  await desktop.getByRole('button',{name:'同意在此设备保留',exact:true}).click()
  await expectVisible(desktop.getByText('此设备保留采访草稿 · 未加密、未上传云端',{exact:true}))
  const draftKey=await desktop.evaluate(()=>Object.keys(localStorage).find(k=>k.startsWith('yingqin-real-device-interview-v1:')))
  assert.ok(draftKey)
  const beforeFailure=await desktop.evaluate(k=>localStorage.getItem(k),draftKey)
  // Inject quota failure only into the durable key; the older persisted content must remain.
  await desktop.evaluate(()=>{
    const original=Storage.prototype.setItem
    window.w20RestoreWrite=()=>{Storage.prototype.setItem=original}
    Storage.prototype.setItem=function(key,value){if(String(key).startsWith('yingqin-real-device-interview-v1:'))throw new DOMException('合成容量失败','QuotaExceededError');return original.call(this,key,value)}
  })
  await desktop.getByPlaceholder('也可以打字回答').fill('容量失败时仍保留的编辑')
  await expectVisible(desktop.getByRole('button',{name:'重试保存草稿'}))
  await desktop.getByRole('button',{name:'保存草稿并退出',exact:true}).click()
  assert.match(desktop.url(),/#\/ai\/interview/)
  assert.equal(await desktop.evaluate(k=>localStorage.getItem(k),draftKey),beforeFailure)
  await desktop.evaluate(()=>window.w20RestoreWrite())
  await desktop.getByRole('button',{name:'重试保存草稿'}).click()
  assert.ok((await desktop.evaluate(k=>localStorage.getItem(k),draftKey)).includes('容量失败时仍保留的编辑'))
  const ownerContext=desktop.context()
  // Same browser profile, distinct tab authenticated as the same account.
  const duplicate=await ownerContext.newPage()
  duplicate.setDefaultTimeout(timeout);duplicate.on('pageerror',e=>errors.push({context:'duplicate',message:e.message}))
  stage='W20 duplicate login'
  await login(duplicate,owner);stage='W20 duplicate open';await checkInterviewReload(duplicate,'duplicate',duplicate.getByText(/正在其他标签页采访/))
  await expectVisible(duplicate.getByText(/正在其他标签页采访/))
  assert.equal(await duplicate.getByRole('button',{name:'开始采访',exact:true}).count(),0)
  await duplicate.close()
  // Distinct authenticated account in the same storage profile must not restore owner content.
  const sharedDevice=await ownerContext.newPage()
  sharedDevice.setDefaultTimeout(timeout);sharedDevice.on('pageerror',e=>errors.push({context:'shared-device',message:e.message}))
  stage='W20 shared device login'
  await login(sharedDevice,member);stage='W20 shared device open';await checkInterviewReload(sharedDevice,'shared device',sharedDevice.getByRole('button',{name:'开始采访',exact:true}))
  await expectVisible(sharedDevice.getByRole('button',{name:'开始采访',exact:true}))
  assert.equal(await sharedDevice.getByRole('button',{name:'恢复草稿',exact:true}).count(),0)
  await sharedDevice.close()
  async function reopenOwnerTab(){
    await desktop.close() // actual tab closed; sessionStorage is not shared with the next tab
    desktop=await ownerContext.newPage()
    desktop.setDefaultTimeout(timeout);desktop.on('pageerror',e=>errors.push({context:'owner-reopened',message:e.message}))
    stage='W20 owner relogin'
    await login(desktop,owner);await checkInterviewReload(desktop,'owner',desktop.getByRole('button',{name:'恢复草稿',exact:true}))
  }
  await reopenOwnerTab()
  await desktop.getByRole('button',{name:'恢复草稿',exact:true}).click()
  assert.equal(await desktop.getByPlaceholder('也可以打字回答').inputValue(),'容量失败时仍保留的编辑')
  assert.equal(await desktop.getByPlaceholder('尚未转写，可手动填写原话').inputValue(),'合成转写候选')
  assert.equal(await desktop.getByLabel('机器转写候选').inputValue(),'合成转写候选')
  await expectVisible(desktop.getByText('AI 生成提问',{exact:true}))
  await capture(desktop,'w20-device-draft-recovered')
  record('W20 opt-in, quota failure blocks exit, retry, cross-tab exclusion, same-profile account isolation, close/relogin text recovery')
  await desktop.getByPlaceholder('也可以打字回答').fill('合成采访：家庭故事验收')
  await desktop.getByRole('button',{name:'发送',exact:true}).click()
  stage='W24 late followup during finish'
  let releaseLate,signalLate
  const lateGate=new Promise(resolve=>{releaseLate=resolve})
  const lateSeen=new Promise(resolve=>{signalLate=resolve})
  await desktop.route('**/api/yingqin/interviews/followup',async route=>{
    const b=route.request().postDataJSON()
    signalLate()
    await lateGate
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,data:{familyId:b.expectedFamilyId,accountId:b.expectedAccountId,text:'迟到的追问？',provider:'doubao',status:'generated'}})})
  },{times:1})
  await desktop.getByRole('button',{name:'AI 智能追问',exact:true}).click()
  await desktop.getByRole('button',{name:'同意并生成追问',exact:true}).click()
  await Promise.race([lateSeen,desktop.waitForTimeout(5000).then(()=>{throw Error('followup request missing')})])
  const lateResponse=desktop.waitForResponse(r=>r.url().endsWith('/interviews/followup')&&r.request().method()==='POST')
  await desktop.getByRole('button',{name:'结束采访，整理故事'}).click()
  releaseLate()
  assert.equal((await lateResponse).status(),200)
  await expectVisible(desktop.getByRole('heading',{name:'整理故事草稿'}))
  const title='W18 合成采访家庭故事'
  await desktop.getByLabel('故事标题').fill(title)
  assert.ok((await desktop.locator('textarea').last().inputValue()).includes('合成转写候选'))
  stage='W25 preserve manual story after continuing interview'
  const bodyEditor=desktop.getByLabel('故事正文',{exact:true})
  const editedStory='合成转写候选，手动核对后的故事。'
  await bodyEditor.fill(editedStory)
  const permission=desktop.getByRole('checkbox',{name:'受访者已同意将本次完整采访分享给家庭成员'})
  await permission.check()
  await desktop.getByRole('button',{name:'继续采访',exact:true}).click()
  await desktop.getByPlaceholder('也可以打字回答').fill('补充回答仅在问答中')
  await desktop.getByRole('button',{name:'发送',exact:true}).click()
  await desktop.getByRole('button',{name:'结束采访，整理故事'}).click()
  await expectVisible(bodyEditor)
  assert.equal(await bodyEditor.inputValue(),editedStory)
  assert.equal(await desktop.getByLabel('故事标题').inputValue(),title)
  assert.equal(await permission.isChecked(),false)
  stage='W26 story preview and undo'
  const organize=desktop.getByRole('button',{name:'AI 整理正文',exact:true})
  await organize.click()
  const disabledStory=desktop.waitForResponse(r=>r.url().endsWith('/interviews/story-draft')&&r.request().method()==='POST')
  await desktop.getByRole('button',{name:'同意并预览',exact:true}).click()
  assert.equal((await disabledStory).status(),503)
  await expectVisible(desktop.getByText(/真实 AI 整理尚未启用/))
  async function previewStory(expectedText){
    await desktop.route('**/api/yingqin/interviews/story-draft',async route=>{
      const data=route.request().postDataJSON()
      assert.deepEqual(Object.keys(data).sort(),['consent','expectedAccountId','expectedFamilyId','text'])
      assert.equal(data.text,expectedText)
      assert.equal(data.consent,'interview-story-v1')
      await route.fulfill({json:{success:true,data:{familyId:data.expectedFamilyId,accountId:data.expectedAccountId,status:'generated',provider:'doubao',text:'合成故事预览。'}}})
    },{times:1})
    await permission.check()
    await organize.click()
    await desktop.getByRole('button',{name:'同意并预览',exact:true}).click()
    await expectVisible(desktop.getByText('合成故事预览。',{exact:true}))
    assert.equal(await bodyEditor.inputValue(),expectedText)
  }
  await previewStory(editedStory)
  stage='W26 append selected answer to edited story'
  await permission.check()
  await desktop.getByText('从原始问答选取回答',{exact:true}).click()
  const appendButton=desktop.getByRole('button',{name:'追加到正文',exact:true}).last()
  await appendButton.click()
  const appendedStory=editedStory+'\n补充回答仅在问答中'
  assert.equal(await bodyEditor.inputValue(),appendedStory)
  assert.equal(await permission.isChecked(),false)
  assert.ok(await desktop.getByRole('button',{name:'正文已包含',exact:true}).last().isDisabled())
  assert.equal(await desktop.getByRole('button',{name:'采用整理稿',exact:true}).count(),0)
  stage='W26B fresh preview after append'
  await previewStory(appendedStory)
  await desktop.getByRole('button',{name:'采用整理稿',exact:true}).click()
  assert.equal(await bodyEditor.inputValue(),'合成故事预览。')
  assert.equal(await permission.isChecked(),false)
  await desktop.getByRole('button',{name:'撤销采用',exact:true}).click()
  assert.equal(await bodyEditor.inputValue(),appendedStory)
  record('W26 explicit story preview, adoption, permission reset and undo')
  stage='W31 remove first of two photos before closing tab'
  const beforeClose=desktop.locator('details').filter({has:desktop.locator('summary',{hasText:'核对将分享的原始问答'})})
  await beforeClose.locator('summary').click()
  await expectVisible(beforeClose.getByRole('button',{name:'封面 · '+temporaryName,exact:true}))
  await expectVisible(beforeClose.getByRole('button',{name:'照片 2 · '+photoName,exact:true}))
  await beforeClose.getByRole('button',{name:'从本次采访移除封面',exact:true}).click()
  await expectVisible(beforeClose.getByRole('button',{name:'封面 · '+photoName,exact:true}))
  stage='W26C preview before closing owner tab'
  await previewStory(appendedStory)
  assert.equal(await permission.isChecked(),true)
  await reopenOwnerTab()
  stage='W26C restore edited story without preview or permission'
  await desktop.getByRole('button',{name:'恢复草稿',exact:true}).click()
  const restoredBody=desktop.getByLabel('故事正文',{exact:true})
  await expectVisible(restoredBody)
  assert.equal(await restoredBody.inputValue(),appendedStory)
  assert.equal(await desktop.getByLabel('故事标题').inputValue(),title)
  assert.equal(await desktop.getByRole('checkbox',{name:'受访者已同意将本次完整采访分享给家庭成员'}).isChecked(),false)
  assert.equal(await desktop.getByRole('button',{name:'采用整理稿',exact:true}).count(),0)
  assert.equal(await desktop.getByText('合成故事预览。',{exact:true}).count(),0)
  await desktop.getByRole('button',{name:'继续采访',exact:true}).click()
  await desktop.getByRole('button',{name:'结束采访，整理故事'}).click()
  await expectVisible(restoredBody)
  assert.equal(await restoredBody.inputValue(),appendedStory)
  record('W26C edited story survived tab closure and continued interview without restoring AI preview or consent')
  stage='W27 intentionally empty story after continuing interview'
  const renewedConsent=desktop.getByRole('checkbox',{name:'受访者已同意将本次完整采访分享给家庭成员'})
  await renewedConsent.check()
  await restoredBody.fill('')
  const emptyNotice=desktop.getByText(/正文已清空。发布后，家人仍可查看原始问答/)
  await expectVisible(emptyNotice)
  assert.equal(await renewedConsent.isChecked(),false)
  assert.equal(await desktop.getByRole('button',{name:'AI 整理正文',exact:true}).isDisabled(),true)
  await desktop.getByRole('button',{name:'继续采访',exact:true}).click()
  await desktop.getByRole('button',{name:'结束采访，整理故事'}).click()
  await expectVisible(emptyNotice)
  assert.equal(await restoredBody.inputValue(),'')
  stage='W28 review original interview before sharing empty story'
  const review=desktop.locator('details').filter({has:desktop.locator('summary',{hasText:'核对将分享的原始问答'})})
  await review.locator('summary').click()
  await expectVisible(review.getByText('合成转写候选',{exact:true}))
  await expectVisible(review.getByText('补充回答仅在问答中',{exact:true}))
  await expectVisible(review.getByText('回答（含原声）',{exact:true}).first())
  stage='W29 review cover before publishing'
  const coverPreview=review.getByRole('button',{name:'封面 · '+photoName,exact:true})
  assert.equal(await review.getByText(temporaryName,{exact:false}).count(),0)
  assert.equal(await review.getByRole('button',{name:'撤销移除'}).count(),0)
  await coverPreview.click()
  const coverViewer=desktop.locator('.viewer')
  await expectVisible(coverViewer.getByText(photoName,{exact:true}))
  await coverViewer.getByRole('button',{name:'← 返回',exact:true}).click()
  await expectVisible(coverPreview)
  assert.equal(await renewedConsent.isChecked(),false)
  record('W29 cover preview opens the selected photo without granting consent')
  stage='W30 remove and restore cover before publication'
  await renewedConsent.check()
  await review.getByRole('button',{name:'从本次采访移除封面',exact:true}).click()
  assert.equal(await renewedConsent.isChecked(),false)
  assert.equal(await coverPreview.count(),0)
  assert.match(await review.locator('summary').innerText(),/0 张照片/)
  await renewedConsent.check()
  await review.getByRole('button',{name:'撤销移除',exact:true}).click()
  await expectVisible(coverPreview)
  assert.equal(await renewedConsent.isChecked(),false)
  assert.match(await review.locator('summary').innerText(),/1 张照片/)
  record('W30 removing and restoring the cover resets consent and restores the photo')
  const reviewedTurns=await review.locator('li').evaluateAll(rows=>rows.map(row=>{
    const label=row.querySelector('strong').textContent
    return {role:label==='提问'?'prompt':'response',audio:label.includes('含原声'),text:row.querySelector('div').textContent}
  }))
  assert.equal(await renewedConsent.isChecked(),false)
  assert.equal(await restoredBody.inputValue(),'')
  await restoredBody.fill(appendedStory)
  assert.equal(await emptyNotice.count(),0)
  record('W27 clearing text resets consent and preserves the empty body with a sharing notice')
  const publish=desktop.getByRole('button',{name:'保存到家庭故事',exact:true})
  assert.equal(await publish.isDisabled(),true)
  await desktop.getByRole('checkbox',{name:'受访者已同意将本次完整采访分享给家庭成员'}).check()
  let originalPayload,recordId
  // Commit on the server, then discard the response to simulate an uncertain save.
  await desktop.route('**/api/yingqin/interviews',async route=>{
    originalPayload=route.request().postDataJSON()
    const response=await route.fetch()
    assert.equal(response.status(),201)
    recordId=(await response.json()).data.recordId
    await route.abort()
  },{times:1})
  await publish.click()
  await expectVisible(desktop.getByText(/上次提交结果尚待确认/))
  assert.ok(recordId)
  assert.equal(await desktop.getByLabel('故事标题').isDisabled(),true)
  await reopenOwnerTab()
  await desktop.getByRole('button',{name:'恢复草稿',exact:true}).click()
  const retry=desktop.getByRole('button',{name:'重试保存到家庭故事',exact:true})
  await expectVisible(retry)
  const repeated=desktop.waitForResponse(r=>r.url().endsWith('/api/yingqin/interviews')&&r.request().method()==='POST')
  await retry.click()
  const replayResponse=await repeated
  assert.equal(replayResponse.status(),200)
  assert.deepEqual(replayResponse.request().postDataJSON(),originalPayload)
  assert.equal((await replayResponse.json()).replayed,true)
  assert.deepEqual(originalPayload.turns.map(t=>({role:t.role,audio:!!t.mediaId,text:t.text||'仅原声，无文字'})),reviewedTurns)
  record('W28 reviewed original interview matches published roles, text and audio')
  assert.equal(originalPayload.photoMediaIds.length,1)
  assert.equal(originalPayload.storyText,appendedStory)
  assert.ok(originalPayload.turns.some(t=>t.text==='补充回答仅在问答中'))
  record('W25 manual story preserved and fresh sharing consent required')
  assert.ok(originalPayload.turns.some(t=>t.text==='合成转写候选'&&t.mediaId))
  assert.ok(!originalPayload.turns.some(t=>t.text==='迟到的追问？'))
  assert.ok(originalPayload.turns.some(t=>t.text==='您还记得那天的天气吗？'))
  record('W24 restored AI question retained, late reply excluded after finish')
  assert.ok(originalPayload.turns.every(t=>!Object.hasOwn(t,'asrCandidate')))
  await expectVisible(desktop.getByRole('heading',{name:'采访完成',exact:true}))
  assert.equal(await desktop.evaluate(k=>localStorage.getItem(k),draftKey),null)
  record('W20 uncertain publish survives tab close, exact idempotent replay, durable draft removed only after confirmation')
  await capture(desktop,'w18-interview-complete')
  await desktop.getByRole('button',{name:'完成并返回',exact:true}).click()
  await desktop.waitForURL(/#\/ai$/,{timeout})
  await open(desktop,'/stories')
  await expectVisible(desktop.getByRole('heading',{name:title,exact:true}))
  assert.equal(await desktop.getByRole('heading',{name:title,exact:true}).count(),1)
  await desktop.getByRole('heading',{name:title,exact:true}).click()
  await expectVisible(desktop.getByRole('heading',{name:'采访原始记录'}))
  await expectVisible(desktop.getByText('合成采访：家庭故事验收',{exact:true}).first())
  await desktop.getByRole('button',{name:'查看照片',exact:true}).click()
  await expectImage(desktop,desktop.getByAltText('采访关联照片'))
  const publishedPhoto=await desktop.getByAltText('采访关联照片').evaluate(img=>[img.naturalWidth,img.naturalHeight])
  assert.notDeepEqual(publishedPhoto,[17,19])
  record('W31 removed cover stays excluded after tab closure, draft recovery, publish and replay')
  await desktop.getByRole('button',{name:'获取原声',exact:true}).click()
  await desktop.locator('audio').waitFor({state:'visible'})
  const actual=await desktop.locator('audio').evaluate(async el=>Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer())))
  assert.deepEqual(actual,storyBytes)
  await capture(desktop,'w18-published-story')
  await open(mobile,'/stories')
  await mobile.getByRole('heading',{name:title,exact:true}).click()
  await expectVisible(mobile.getByRole('heading',{name:title,exact:true}))
  await mobile.getByRole('button',{name:'获取原声',exact:true}).click()
  await mobile.locator('audio').waitFor({state:'visible'})
  assert.deepEqual(await mobile.locator('audio').evaluate(async el=>Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer()))),storyBytes)
  await checkLayout(mobile,'member published interview')
  await capture(mobile,'w18-mobile-family-story')
  await open(outside,'/stories')
  await expectVisible(outside.getByText('还没有已发布的采访故事。',{exact:true}))
  await open(outside,'/stories/'+recordId)
  await expectVisible(outside.getByRole('alert'))
  assert.equal(await outside.getByRole('heading',{name:title,exact:true}).count(),0)
  record('W18 publish after response loss, exact replay, one story, original byte equality, mobile family read and foreign rejection')
  stage='W22B real storage settings and server-local backup'
  await open(desktop,'/settings?tab=data')
  await expectVisible(desktop.getByText(/真实家庭数据不能使用体验模式 JSON/))
  assert.equal(await desktop.locator('input[type=file]').count(),0)
  assert.equal(await desktop.getByRole('button',{name:'导出我的数据',exact:true}).count(),0)
  await desktop.getByRole('button',{name:'前往原始媒体备份',exact:true}).click()
  await desktop.getByRole('button',{name:'备份原始媒体',exact:true}).click()
  await expectVisible(desktop.getByText('备份家庭原始媒体？',{exact:true}))
  const backupResponse=desktop.waitForResponse(r=>r.url().endsWith('/api/upload/family-media-backup')&&r.request().method()==='POST')
  await desktop.getByRole('button',{name:'开始备份',exact:true}).click()
  const backupResult=await backupResponse
  assert.equal(backupResult.status(),200)
  const backupSummary=(await backupResult.json()).data.summary
  assert.ok(backupSummary.total>0)
  assert.equal(backupSummary.verified,backupSummary.total)
  await expectVisible(desktop.getByText('本次已校验 '+backupSummary.total+' 个媒体文件',{exact:true}))
  await capture(desktop,'w22b-storage-owner')
  await open(mobile,'/settings?tab=storage')
  await expectVisible(mobile.getByText('仅家庭创建者可以发起此备份。',{exact:true}))
  assert.equal(await mobile.getByRole('button',{name:'备份原始媒体',exact:true}).count(),0)
  await checkLayout(mobile,'member storage settings')
  record('W22B actual server-local media backup, real-mode import/export isolation, owner-only UI')
  assert.deepEqual(errors,[],'browser page errors')
  record('no uncaught browser page errors')
  console.log(JSON.stringify({status:'PASS',steps,errors},null,2))
}catch(error){
  // Preserve only synthetic interview test UI for diagnosis; never capture real data.
  if((stage.startsWith('W17')||stage.startsWith('W18'))&&contexts[0]?.pages()[0]){
    await capture(contexts[0].pages()[0],'w17-failed-stage').catch(()=>{})
  }
  console.error(JSON.stringify({status:'FAIL',stage,steps,errors,message:error.message},null,2))
  process.exitCode=1
}finally{
  for(const context of contexts)await context.close().catch(()=>{})
  if(browser)await browser.close().catch(()=>{})
  if(web?.server)await new Promise(resolve=>{web.server.closeAllConnections?.();web.server.close(resolve)})
  if(api)await api.close()
}


