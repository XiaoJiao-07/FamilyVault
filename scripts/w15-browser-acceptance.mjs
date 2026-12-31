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
async function open(page,route='/'){
  await page.goto(web.base+'/?w14=real#'+route)
  await page.reload({waitUntil:'domcontentloaded'})
  await expectVisible(page.locator('.demo-banner').filter({hasText:'真实模式'}))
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
  browser=await chromium.launch({headless:true})
  stage='isolated fixtures'
  const owner=await api.register('w15owner'),member=await api.register('w15member'),foreign=await api.register('w15foreign')
  await join(member,owner)
  const desktop=await newPage('owner-desktop',{viewport:{width:1440,height:900}})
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
  await open(desktop,'/favorites')
  await expectVisible(desktop.getByText(photoName,{exact:true}))
  record('UI soft delete and restore retains original and favorite')
  assert.deepEqual(errors,[],'browser page errors')
  record('no uncaught browser page errors')
  console.log(JSON.stringify({status:'PASS',steps,errors},null,2))
}catch(error){
  console.error(JSON.stringify({status:'FAIL',stage,steps,errors,message:error.message},null,2))
  process.exitCode=1
}finally{
  for(const context of contexts)await context.close().catch(()=>{})
  if(browser)await browser.close().catch(()=>{})
  if(web?.server)await new Promise(resolve=>{web.server.closeAllConnections?.();web.server.close(resolve)})
  if(api)await api.close()
}
