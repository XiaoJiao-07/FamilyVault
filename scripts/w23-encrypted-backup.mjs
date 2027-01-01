import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { verifySnapshot } from './w23-offline-backup.mjs'
import { restoreSnapshot } from './w23-offline-restore.mjs'

const MAGIC=Buffer.from('YQENC001'), HEADER=20, TAG=16, INDEX='manifest.enc'
const MAX_FILE=32*1024**3, MAX_MANIFEST=16*1024**2, MAX_ENTRIES=100000
const ensure=(ok,reason)=>{if(!ok)throw new Error(reason)}
function regular(p,dir=false){const s=fs.lstatSync(p);ensure(dir?s.isDirectory():s.isFile(),'non-regular-entry');return s}
function root(p){regular(path.resolve(p),true);return fs.realpathSync(p)}
function targetPath(p){return path.join(root(path.dirname(path.resolve(p))),path.basename(path.resolve(p)))}
function outside(base,p){const r=path.relative(base,p);return r!==''&&(r==='..'||r.startsWith('..'+path.sep)||path.isAbsolute(r))}
function absent(p){try{fs.lstatSync(p);throw new Error('destination-exists')}catch(e){if(e.code!=='ENOENT')throw e}}
function keyBytes(p,src,dest){
 const s=regular(p),real=fs.realpathSync(p)
 ensure(outside(src,real)&&outside(dest,real),'key-must-be-separate')
 ensure(s.size===32&&(process.platform==='win32'||(s.mode&0o077)===0),'invalid-key-file')
 const key=fs.readFileSync(real);ensure(key.length===32,'invalid-key-file');return key
}
export function generateBackupKey(p){
 const target=targetPath(p);fs.writeFileSync(target,randomBytes(32),{flag:'wx',mode:0o600})
 return {ok:true}
}
const aad=(id,index)=>Buffer.from('yingqin-sealed-v1:'+id+':'+index,'utf8')
const indexAAD=Buffer.from('yingqin-sealed-v1:manifest','utf8')
const slot=i=>String(i).padStart(8,'0')+'.enc'
const hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s)
const nameOK=s=>typeof s==='string'&&/^[A-Za-z0-9._-]{1,255}$/.test(s)&&s!=='.'&&!s.includes('..')&&!/[. ]$/.test(s)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)
function validRel(p){
 if(typeof p!=='string')return false
 const a=p.split('/')
 return p==='database.sqlite'||(a.length===2&&a[0]==='uploads'&&nameOK(a[1]))||(a.length===4&&a[0]==='media-archive'&&/^[1-9][0-9]*$/.test(a[1])&&hex(a[2])&&nameOK(a[3]))
}
function entries(m){
 ensure(m?.format==='yingqin-offline-instance-v1'&&m.schemaVersion===5&&Array.isArray(m.files)&&m.files.length>0&&m.files.length<=MAX_ENTRIES,'invalid-snapshot-manifest')
 const seen=new Set()
 for(const f of m.files){ensure(validRel(f.path)&&Number.isSafeInteger(f.size)&&f.size>=0&&f.size<=MAX_FILE&&hex(f.sha256)&&!seen.has(f.path.toLowerCase()),'invalid-entry');seen.add(f.path.toLowerCase())}
 ensure(seen.has('database.sqlite'),'missing-database')
 return m.files
}
function small(p,max){ensure(regular(p).size<=max,'metadata-too-large');const b=fs.readFileSync(p);ensure(b.length<=max,'metadata-too-large');return b}
function writeAll(fd,b){for(let n=0;n<b.length;){const w=fs.writeSync(fd,b,n,b.length-n);ensure(w>0,'short-write');n+=w}}
function readExact(fd,n,pos){const b=Buffer.alloc(n);for(let off=0;off<n;){const r=fs.readSync(fd,b,off,n-off,pos+off);ensure(r>0,'truncated-file');off+=r}return b}
function header(){return Buffer.concat([MAGIC,randomBytes(12)])}
function cipher(key,h,context){const c=createCipheriv('aes-256-gcm',key,h.subarray(8),{authTagLength:TAG});c.setAAD(context);return c}
function decipher(key,h,tag,context){ensure(h.subarray(0,8).equals(MAGIC),'invalid-envelope');const d=createDecipheriv('aes-256-gcm',key,h.subarray(8),{authTagLength:TAG});d.setAAD(context);d.setAuthTag(tag);return d}
function sealBytes(b,key,context){const h=header(),c=cipher(key,h,context);return Buffer.concat([h,c.update(b),c.final(),c.getAuthTag()])}
function openBytes(b,key,context){ensure(b.length>=HEADER+TAG,'truncated-envelope');const d=decipher(key,b.subarray(0,HEADER),b.subarray(b.length-TAG),context);return Buffer.concat([d.update(b.subarray(HEADER,b.length-TAG)),d.final()])}
function transform(src,dest,key,context,entry,encrypt){
 const expected=entry.size+(encrypt?0:HEADER+TAG)
 ensure(regular(src).size===expected,'file-size-mismatch')
 const input=fs.openSync(src,'r');let output
 try{
  const h=encrypt?header():readExact(input,HEADER,0)
  const c=encrypt?cipher(key,h,context):decipher(key,h,readExact(input,TAG,HEADER+entry.size),context)
  output=fs.openSync(dest,'wx',0o600)
  if(encrypt)writeAll(output,h)
  const hash=createHash('sha256'),buf=Buffer.alloc(1024*1024)
  let done=0
  while(done<entry.size){
   const n=fs.readSync(input,buf,0,Math.min(buf.length,entry.size-done),(encrypt?0:HEADER)+done)
   ensure(n>0,'truncated-file');done+=n
   const chunk=buf.subarray(0,n),next=c.update(chunk)
   hash.update(encrypt?chunk:next);writeAll(output,next)
  }
  const last=c.final();if(!encrypt)hash.update(last);writeAll(output,last)
  ensure(hash.digest('hex')===entry.sha256,'plaintext-hash-mismatch')
  if(encrypt)writeAll(output,c.getAuthTag())
  ensure(fs.fstatSync(input).size===expected,'file-size-changed')
  fs.fsyncSync(output)
 }finally{try{if(output!==undefined)fs.closeSync(output)}finally{fs.closeSync(input)}}
}
export function sealSnapshot(input,output,keyFile,{offlineConfirmed=false}={}){
 ensure(offlineConfirmed===true,'offline-confirmation-required')
 const source=root(input),dest=targetPath(output)
 ensure(outside(source,dest),'destination-inside-source');absent(dest)
 const key=keyBytes(keyFile,source,dest)
 try{
  verifySnapshot(source)
  const original=small(path.join(source,'snapshot-manifest.json'),MAX_MANIFEST)
  const files=entries(JSON.parse(original)),id=randomBytes(32).toString('hex')
  const metadata=Buffer.from(JSON.stringify({format:'yingqin-sealed-v1',id,manifest:original.toString('base64')}))
  ensure(metadata.length<=MAX_MANIFEST,'metadata-too-large')
  fs.mkdirSync(dest,{mode:0o700})
  for(let i=0;i<files.length;i++)transform(path.join(source,files[i].path),path.join(dest,slot(i)),key,aad(id,i),files[i],true)
  verifySnapshot(source)
  ensure(original.equals(small(path.join(source,'snapshot-manifest.json'),MAX_MANIFEST)),'source-changed')
  fs.writeFileSync(path.join(dest,INDEX),sealBytes(metadata,key,indexAAD),{flag:'wx',mode:0o600})
  return {ok:true,files:files.length}
 }finally{key.fill(0)}
}
export function restoreSealedSnapshot(input,output,keyFile,{offlineConfirmed=false}={}){
 ensure(offlineConfirmed===true,'offline-confirmation-required')
 const source=root(input),dest=targetPath(output)
 ensure(outside(source,dest),'destination-inside-source');absent(dest)
 const key=keyBytes(keyFile,source,dest)
 let scratch
 try{
  const envelope=small(path.join(source,INDEX),MAX_MANIFEST+HEADER+TAG)
  const meta=JSON.parse(openBytes(envelope,key,indexAAD).toString('utf8'))
  ensure(meta.format==='yingqin-sealed-v1'&&hex(meta.id)&&typeof meta.manifest==='string','invalid-encrypted-manifest')
  const original=Buffer.from(meta.manifest,'base64'),files=entries(JSON.parse(original))
  const expected=[INDEX,...files.map((_,i)=>slot(i))].sort()
  ensure(JSON.stringify(fs.readdirSync(source).sort())===JSON.stringify(expected),'encrypted-inventory-mismatch')
  // Unauthenticated plaintext may exist ONLY in this private scratch directory.
  scratch=fs.mkdtempSync(path.join(path.dirname(dest),'.yingqin-unseal-'))
  if(process.platform!=='win32')fs.chmodSync(scratch,0o700)
  const stage=path.join(scratch,'snapshot');fs.mkdirSync(stage,{mode:0o700})
  for(const dir of ['uploads','media-archive'])fs.mkdirSync(path.join(stage,dir),{mode:0o700})
  for(let i=0;i<files.length;i++){
   const f=files[i],out=path.join(stage,f.path)
   fs.mkdirSync(path.dirname(out),{recursive:true,mode:0o700})
   transform(path.join(source,slot(i)),out,key,aad(meta.id,i),f,false)
  }
  fs.writeFileSync(path.join(stage,'snapshot-manifest.json'),original,{flag:'wx',mode:0o600})
  verifySnapshot(stage)
  return restoreSnapshot(stage,dest,{offlineConfirmed:true})
 }finally{
  key.fill(0)
  if(scratch)fs.rmSync(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100})
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 try{
  const [cmd,src,dest,key,flag,...extra]=process.argv.slice(2)
  let result
  if(cmd==='keygen'&&src&&!dest)result=generateBackupKey(src)
  else if(['seal','restore'].includes(cmd)&&src&&dest&&key&&flag==='--offline-confirmed'&&!extra.length)result=(cmd==='seal'?sealSnapshot:restoreSealedSnapshot)(src,dest,key,{offlineConfirmed:true})
  else throw new Error('usage')
  console.log(JSON.stringify(result))
 }catch(e){console.error('Encrypted backup operation failed. Do not use incomplete output. Check trusted paths, key, and integrity.');process.exitCode=1}
}
