import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { createSnapshot, verifySnapshot } from './w23-offline-backup.mjs'
const DB='database.sqlite', MANIFEST='snapshot-manifest.json'
function requireOK(ok,reason){if(!ok)throw new Error(reason)}
function rootOf(p){requireOK(fs.lstatSync(path.resolve(p)).isDirectory(),'non-regular-directory');return fs.realpathSync(p)}
function outside(base,child){const r=path.relative(base,child);return r!==''&&(r==='..'||r.startsWith('..'+path.sep)||path.isAbsolute(r))}
const manifestBytes=root=>fs.readFileSync(path.join(root,MANIFEST))
const activeCount=db=>Number(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL').get().n)
function verifyRevoked(root){
 const db=new DatabaseSync(path.join(root,DB),{readOnly:true})
 try{requireOK(activeCount(db)===0,'restored-active-sessions')}finally{db.close()}
}
function revoke(root){
 const db=new DatabaseSync(path.join(root,DB))
 try{
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
  try{
   const count=activeCount(db)
   const changed=db.prepare('UPDATE auth_sessions SET revoked_at=?, revoke_reason=? WHERE revoked_at IS NULL').run(new Date().toISOString(),'offline-instance-restore')
   requireOK(Number(changed.changes)===count&&activeCount(db)===0,'session-revocation-incomplete')
   db.exec('COMMIT');return count
  }catch(e){try{db.exec('ROLLBACK')}catch{}throw e}
 }finally{db.close()}
}
/** Trusted offline operator only. No live restore, no source modifications. */
export function restoreSnapshot(input,output,{offlineConfirmed=false}={}){
 requireOK(offlineConfirmed===true,'offline-confirmation-required')
 const source=rootOf(input),parent=rootOf(path.dirname(path.resolve(output))),target=path.join(parent,path.basename(path.resolve(output)))
 requireOK(outside(source,target)&&outside(source,parent),'destination-inside-source')
 try{fs.lstatSync(target);throw new Error('destination-exists')}catch(e){if(e.code!=='ENOENT')throw e}
 verifySnapshot(source)
 const originalManifest=manifestBytes(source)
 const scratch=fs.mkdtempSync(path.join(parent,'.yingqin-restore-'))
 try{
  if(process.platform!=='win32')fs.chmodSync(scratch,0o700)
  const stage=path.join(scratch,'stage')
  createSnapshot(source,stage,{offlineConfirmed:true})
  const expected=JSON.parse(originalManifest.toString('utf8')),copied=JSON.parse(manifestBytes(stage).toString('utf8'))
  requireOK(JSON.stringify(expected.files)===JSON.stringify(copied.files),'snapshot-changed-during-restore')
  const revokedSessions=revoke(stage)
  verifyRevoked(stage)
  fs.unlinkSync(path.join(stage,MANIFEST))
  verifySnapshot(source)
  requireOK(originalManifest.equals(manifestBytes(source)),'source-manifest-changed')
  const result=createSnapshot(stage,target,{offlineConfirmed:true})
  verifyRevoked(target)
  return {...result,revokedSessions}
 }finally{fs.rmSync(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 try{
  const [source,dest,flag,...extra]=process.argv.slice(2)
  requireOK(source&&dest&&flag==='--offline-confirmed'&&!extra.length,'usage: SNAPSHOT NEW_RESTORE --offline-confirmed')
  console.log(JSON.stringify(restoreSnapshot(source,dest,{offlineConfirmed:true})))
 }catch(e){console.error('Offline restore failed; do not launch incomplete output. '+(e.code||'validation-failed'));process.exitCode=1}
}
