import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {createSnapshot,verifySnapshot} from '../scripts/w23-offline-backup.mjs'
import {restoreSnapshot} from '../scripts/w23-offline-restore.mjs'
import {generateBackupKey,sealSnapshot,restoreSealedSnapshot} from '../scripts/w23-encrypted-backup.mjs'
const hash = b=>createHash('sha256').update(b).digest('hex')
function fixture(t) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yingqin-w23-')); t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const source=path.join(tmp,'source'), dest=path.join(tmp,'snapshot'); fs.mkdirSync(source);fs.mkdirSync(path.join(source,'uploads'));fs.mkdirSync(path.join(source,'media-archive'))
  const db=new DatabaseSync(path.join(source,'database.sqlite'))
  db.exec('PRAGMA user_version=5; CREATE TABLE media_files(filename TEXT,size INTEGER,sha256 TEXT);')
  for(const name of ['users','families','family_memberships','family_data','user_data','family_join_archives','family_albums','family_album_items','persons','person_account_links','person_relationships','personal_aliases','kinship_migration_audit','schema_migrations']) db.exec('CREATE TABLE '+name+'(value TEXT); INSERT INTO '+name+" VALUES ('synthetic');")
  for(const [name,bytes] of [['photo.png',Buffer.from('synthetic photo')],['original.webm',Buffer.from('synthetic audio')]]) {
    db.prepare('INSERT INTO media_files VALUES(?,?,?)').run(name,bytes.length,hash(bytes));fs.writeFileSync(path.join(source,'uploads',name),bytes)
  }
  db.exec("CREATE TABLE auth_sessions(id TEXT PRIMARY KEY, revoked_at TEXT, revoke_reason TEXT); INSERT INTO auth_sessions VALUES ('active',NULL,NULL),('previous','2026-01-01','logout');")
  db.close();const old=Buffer.from('historical archive'), folder=path.join(source,'media-archive','1',hash(old));fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,'old.png'),old)
  return {source,dest,tmp,archive:path.join(folder,'old.png')}
}
test('whole instance copy, source bytes preserved, archive verified, no overwrite',t=>{const {source,dest}=fixture(t);const before=hash(fs.readFileSync(path.join(source,'database.sqlite')));const result=createSnapshot(source,dest,{offlineConfirmed:true});assert.equal(result.files,4);assert.deepEqual(verifySnapshot(dest),result);assert.equal(hash(fs.readFileSync(path.join(dest,'database.sqlite'))),before);assert.equal(hash(fs.readFileSync(path.join(source,'database.sqlite'))),before);assert.throws(()=>createSnapshot(source,dest,{offlineConfirmed:true}));assert.deepEqual(verifySnapshot(dest),result)})
test('explicit confirmation and active marker block before creation',t=>{const {source,dest}=fixture(t);assert.throws(()=>createSnapshot(source,dest),/offline-confirmation/);fs.mkdirSync(path.join(source,'.familyvault-instance.lock'));assert.throws(()=>createSnapshot(source,dest,{offlineConfirmed:true}),/active-or-incomplete/);assert.equal(fs.existsSync(dest),false)})
test('missing or corrupted originals fail closed',t=>{const {source,dest}=fixture(t);fs.writeFileSync(path.join(source,'uploads','photo.png'),'wrong');assert.throws(()=>createSnapshot(source,dest,{offlineConfirmed:true}),/original-media-mismatch/);assert.equal(fs.existsSync(dest),false);fs.unlinkSync(path.join(source,'uploads','photo.png'));assert.throws(()=>createSnapshot(source,dest,{offlineConfirmed:true}));assert.equal(fs.existsSync(dest),false)})
test('corrupt historical archive fails closed',t=>{const {source,dest,archive}=fixture(t);fs.writeFileSync(archive,'bad');assert.throws(()=>createSnapshot(source,dest,{offlineConfirmed:true}),/archive-media-mismatch/);assert.equal(fs.existsSync(dest),false)})
test('verification catches modified database, manifest and unknown uploads',t=>{const {source,dest}=fixture(t);createSnapshot(source,dest,{offlineConfirmed:true});const db=new DatabaseSync(path.join(dest,'database.sqlite'));db.exec("UPDATE personal_aliases SET value='changed'");db.close();assert.throws(()=>verifySnapshot(dest),/snapshot-manifest-mismatch/);fs.copyFileSync(path.join(source,'database.sqlite'),path.join(dest,'database.sqlite'));fs.writeFileSync(path.join(dest,'uploads','extra.png'),'extra');assert.throws(()=>verifySnapshot(dest),/unexpected-upload-entry/)})
test('path escape and symlinks rejected',t=>{const {source,dest,tmp}=fixture(t);assert.throws(()=>createSnapshot(source,path.join(source,'snapshot'),{offlineConfirmed:true}),/destination-inside-source/);if(process.platform!=='win32'){const file=path.join(source,'uploads','photo.png');fs.renameSync(file,path.join(tmp,'outside.png'));fs.symlinkSync(path.join(tmp,'outside.png'),file);assert.throws(()=>createSnapshot(source,dest,{offlineConfirmed:true}),/non-regular-entry/)}})
test('unsupported schema fails closed',t=>{const {source,dest}=fixture(t);const db=new DatabaseSync(path.join(source,'database.sqlite'));db.exec('PRAGMA user_version=99');db.close();assert.throws(()=>createSnapshot(source,dest,{offlineConfirmed:true}),/unsupported-schema/);assert.equal(fs.existsSync(dest),false)})

test('restore new directory, revoke sessions, preserve snapshot and media',t=>{
 const {source,dest,tmp}=fixture(t),restored=path.join(tmp,'restored')
 createSnapshot(source,dest,{offlineConfirmed:true})
 const before=fs.readFileSync(path.join(dest,'database.sqlite')),manifest=fs.readFileSync(path.join(dest,'snapshot-manifest.json'))
 const result=restoreSnapshot(dest,restored,{offlineConfirmed:true})
 assert.equal(result.revokedSessions,1);assert.equal(result.files,4)
 assert.deepEqual(fs.readFileSync(path.join(dest,'database.sqlite')),before)
 assert.deepEqual(fs.readFileSync(path.join(dest,'snapshot-manifest.json')),manifest)
 assert.equal(verifySnapshot(restored).files,4)
 const db=new DatabaseSync(path.join(restored,'database.sqlite'),{readOnly:true})
 try{
  const rows=db.prepare('SELECT * FROM auth_sessions ORDER BY id').all()
  assert.ok(rows[0].revoked_at);assert.equal(rows[0].revoke_reason,'offline-instance-restore')
  assert.equal(rows[1].revoke_reason,'logout')
  for(const table of ['family_data','user_data','personal_aliases','family_join_archives','persons'])assert.equal(db.prepare('SELECT value FROM '+table).get().value,'synthetic')
 }finally{db.close()}
 assert.deepEqual(fs.readFileSync(path.join(restored,'uploads','original.webm')),fs.readFileSync(path.join(source,'uploads','original.webm')))
 assert.throws(()=>restoreSnapshot(dest,restored,{offlineConfirmed:true}),/destination-exists/)
 assert.equal(fs.readdirSync(tmp).some(n=>n.startsWith('.yingqin-restore-')),false)
})
test('restore rejects tampering, nested target and absent confirmation',t=>{
 const {source,dest,tmp}=fixture(t),restored=path.join(tmp,'restored')
 createSnapshot(source,dest,{offlineConfirmed:true})
 assert.throws(()=>restoreSnapshot(dest,restored),/offline-confirmation/)
 assert.throws(()=>restoreSnapshot(dest,path.join(dest,'nested'),{offlineConfirmed:true}),/destination-inside-source/)
 fs.writeFileSync(path.join(dest,'uploads','original.webm'),'tampered')
 assert.throws(()=>restoreSnapshot(dest,restored,{offlineConfirmed:true}),/original-media-mismatch/)
 assert.equal(fs.existsSync(restored),false)
})

test('encrypted snapshot round trip, hidden filenames, original bytes, old sessions revoked',t=>{
 const {source,dest,tmp}=fixture(t),key=path.join(tmp,'key'),sealed=path.join(tmp,'sealed'),restored=path.join(tmp,'restored')
 createSnapshot(source,dest,{offlineConfirmed:true})
 generateBackupKey(key)
 assert.equal(fs.statSync(key).size,32)
 assert.throws(()=>generateBackupKey(key))
 const before=fs.readFileSync(path.join(dest,'database.sqlite'))
 assert.equal(sealSnapshot(dest,sealed,key,{offlineConfirmed:true}).files,4)
 assert.deepEqual(fs.readdirSync(sealed).sort(),['00000000.enc','00000001.enc','00000002.enc','00000003.enc','manifest.enc'])
 for(const n of fs.readdirSync(sealed)){
  const bytes=fs.readFileSync(path.join(sealed,n))
  assert.equal(bytes.includes(Buffer.from('synthetic audio')),false)
  assert.equal(bytes.includes(Buffer.from('original.webm')),false)
  assert.equal(bytes.includes(Buffer.from('SQLite format 3')),false)
 }
 const result=restoreSealedSnapshot(sealed,restored,key,{offlineConfirmed:true})
 assert.equal(result.revokedSessions,1);assert.equal(verifySnapshot(restored).files,4)
 assert.deepEqual(fs.readFileSync(path.join(restored,'uploads','original.webm')),fs.readFileSync(path.join(source,'uploads','original.webm')))
 assert.deepEqual(fs.readFileSync(path.join(dest,'database.sqlite')),before)
 assert.throws(()=>restoreSealedSnapshot(sealed,restored,key,{offlineConfirmed:true}),/destination-exists/)
 assert.equal(fs.readdirSync(tmp).some(n=>n.startsWith('.yingqin-unseal-')),false)
})
test('wrong key, swapped or tampered ciphertext, extra file, absent confirmation fail before restore output',t=>{
 const {source,dest,tmp}=fixture(t),key=path.join(tmp,'key'),wrong=path.join(tmp,'wrong'),sealed=path.join(tmp,'sealed'),restored=path.join(tmp,'restored')
 createSnapshot(source,dest,{offlineConfirmed:true});generateBackupKey(key);generateBackupKey(wrong)
 assert.throws(()=>sealSnapshot(dest,sealed,key),/offline-confirmation/)
 sealSnapshot(dest,sealed,key,{offlineConfirmed:true})
 const run=k=>restoreSealedSnapshot(sealed,restored,k,{offlineConfirmed:true})
 assert.throws(()=>run(wrong));assert.equal(fs.existsSync(restored),false)
 const a=path.join(sealed,'00000000.enc'),b=path.join(sealed,'00000001.enc'),original=fs.readFileSync(a),other=fs.readFileSync(b)
 fs.writeFileSync(a,other);fs.writeFileSync(b,original)
 assert.throws(()=>run(key));assert.equal(fs.existsSync(restored),false)
 fs.writeFileSync(a,original);fs.writeFileSync(b,other)
 const bad=Buffer.from(original);bad[bad.length-1]^=1;fs.writeFileSync(a,bad)
 assert.throws(()=>run(key));assert.equal(fs.existsSync(restored),false)
 fs.writeFileSync(a,original);fs.writeFileSync(path.join(sealed,'extra'),'bad')
 assert.throws(()=>run(key),/encrypted-inventory-mismatch/);assert.equal(fs.existsSync(restored),false)
 assert.equal(fs.readdirSync(tmp).some(n=>n.startsWith('.yingqin-unseal-')),false)
})
test('encrypted backup key cannot be kept inside plaintext snapshot; nested target and overwrite rejected',t=>{
 const {source,dest,tmp}=fixture(t),key=path.join(tmp,'key'),sealed=path.join(tmp,'sealed')
 createSnapshot(source,dest,{offlineConfirmed:true});generateBackupKey(key)
 assert.throws(()=>sealSnapshot(dest,path.join(dest,'nested'),key,{offlineConfirmed:true}),/destination-inside-source/)
 const inside=path.join(dest,'key');generateBackupKey(inside)
 assert.throws(()=>sealSnapshot(dest,sealed,inside,{offlineConfirmed:true}),/key-must-be-separate/)
 fs.unlinkSync(inside);sealSnapshot(dest,sealed,key,{offlineConfirmed:true})
 assert.throws(()=>sealSnapshot(dest,sealed,key,{offlineConfirmed:true}),/destination-exists/)
})
