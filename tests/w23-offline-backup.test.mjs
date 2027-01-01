import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {createSnapshot,verifySnapshot} from '../scripts/w23-offline-backup.mjs'
const hash = b=>createHash('sha256').update(b).digest('hex')
function fixture(t) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yingqin-w23-')); t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const source=path.join(tmp,'source'), dest=path.join(tmp,'snapshot'); fs.mkdirSync(source);fs.mkdirSync(path.join(source,'uploads'));fs.mkdirSync(path.join(source,'media-archive'))
  const db=new DatabaseSync(path.join(source,'database.sqlite'))
  db.exec('PRAGMA user_version=5; CREATE TABLE media_files(filename TEXT,size INTEGER,sha256 TEXT);')
  for(const name of ['users','families','family_memberships','family_data','user_data','auth_sessions','family_join_archives','family_albums','family_album_items','persons','person_account_links','person_relationships','personal_aliases','kinship_migration_audit','schema_migrations']) db.exec('CREATE TABLE '+name+'(value TEXT); INSERT INTO '+name+" VALUES ('synthetic');")
  for(const [name,bytes] of [['photo.png',Buffer.from('synthetic photo')],['original.webm',Buffer.from('synthetic audio')]]) {
    db.prepare('INSERT INTO media_files VALUES(?,?,?)').run(name,bytes.length,hash(bytes));fs.writeFileSync(path.join(source,'uploads',name),bytes)
  }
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
