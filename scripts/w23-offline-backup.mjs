import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const DB = 'database.sqlite', MANIFEST = 'snapshot-manifest.json'
const hex = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const nameOK = s => typeof s === 'string' && /^[A-Za-z0-9._-]{1,255}$/.test(s) && s !== '.' && !s.includes('..') && !/[. ]$/.test(s) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)
function requireOK(ok, reason) { if (!ok) throw new Error(reason) }
function regular(p, directory = false) {
  const s = fs.lstatSync(p)
  requireOK(directory ? s.isDirectory() : s.isFile(), 'non-regular-entry')
  return s
}
function rootOf(p) { regular(path.resolve(p), true); return fs.realpathSync(p) }
function quiet(root) {
  for (const n of fs.readdirSync(root)) requireOK(!/^\.familyvault-instance\.lock(?:$|[.-])/.test(n) && !/^database\.sqlite(?:-wal|-shm|-journal|\.recovery-pending|\.tmp-|\.recover\.tmp-|\.bak\.tmp-)/.test(n), 'active-or-incomplete-database')
}
function digest(file) {
  const size = regular(file).size, h = createHash('sha256'), fd = fs.openSync(file, 'r'), buf = Buffer.alloc(1024 * 1024)
  let total = 0
  try { for (;;) { const n = fs.readSync(fd, buf, 0, buf.length, null); if (!n) break; total += n; h.update(buf.subarray(0, n)) } } finally { fs.closeSync(fd) }
  requireOK(size === total, 'file-size-changed')
  return { size, sha256: h.digest('hex') }
}
function inspect(root) {
  quiet(root)
  regular(path.join(root, DB))
  const db = new DatabaseSync(path.join(root, DB), { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
    requireOK(db.prepare('PRAGMA user_version').get().user_version === 5, 'unsupported-schema')
    const checks = db.prepare('PRAGMA integrity_check').all()
    requireOK(checks.length === 1 && Object.values(checks[0])[0] === 'ok', 'database-integrity')
    requireOK(db.prepare('PRAGMA foreign_key_check').all().length === 0, 'foreign-key-integrity')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
    for (const t of ['users','families','family_memberships','family_data','user_data','auth_sessions','family_join_archives','media_files','family_albums','family_album_items','persons','person_account_links','person_relationships','personal_aliases','kinship_migration_audit','schema_migrations']) requireOK(tables.has(t), 'missing-required-table')
    return db.prepare('SELECT filename, size, sha256 FROM media_files ORDER BY filename').all()
  } finally { db.close() }
}
function inventory(root) {
  const rows = inspect(root), entries = [{ path: DB, ...digest(path.join(root, DB)) }]
  const uploads = path.join(root, 'uploads'), archive = path.join(root, 'media-archive')
  regular(uploads, true); regular(archive, true)
  const seen = new Set()
  for (const r of rows) {
    requireOK(nameOK(r.filename) && hex(r.sha256) && Number.isSafeInteger(r.size) && r.size >= 0 && !seen.has(r.filename.toLowerCase()), 'invalid-media-index')
    seen.add(r.filename.toLowerCase())
    const rel = 'uploads/' + r.filename, actual = digest(path.join(root, rel))
    requireOK(actual.size === r.size && actual.sha256 === r.sha256, 'original-media-mismatch')
    entries.push({ path: rel, ...actual })
  }
  for (const family of fs.readdirSync(archive)) {
    requireOK(/^[1-9][0-9]*$/.test(family), 'invalid-archive-family'); const folder = path.join(archive, family); regular(folder, true)
    for (const hash of fs.readdirSync(folder)) {
      requireOK(hex(hash), 'invalid-archive-hash'); const hashDir = path.join(folder, hash); regular(hashDir, true)
      for (const filename of fs.readdirSync(hashDir)) {
        requireOK(nameOK(filename), 'invalid-archive-filename'); const rel = 'media-archive/' + family + '/' + hash + '/' + filename, actual = digest(path.join(root, rel))
        requireOK(actual.sha256 === hash, 'archive-media-mismatch'); entries.push({ path: rel, ...actual })
      }
    }
  }
  entries.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  quiet(root)
  return entries
}
function same(a,b) { return JSON.stringify(a) === JSON.stringify(b) }
export function verifySnapshot(input) {
  const root = rootOf(input), manifestPath = path.join(root, MANIFEST)
  regular(manifestPath)
  const manifest = JSON.parse(fs.readFileSync(manifestPath,'utf8'))
  requireOK(manifest.format === 'yingqin-offline-instance-v1' && manifest.schemaVersion === 5 && Array.isArray(manifest.files), 'invalid-manifest')
  const files = inventory(root)
  requireOK(same(files, manifest.files), 'snapshot-manifest-mismatch')
  // The manifest is an inventory, not an authorization or authenticity proof.
  requireOK(same(fs.readdirSync(root).sort(), [DB,MANIFEST,'media-archive','uploads'].sort()), 'unexpected-snapshot-entry')
  requireOK(same(fs.readdirSync(path.join(root,'uploads')).sort(), files.filter(f=>f.path.startsWith('uploads/')).map(f=>f.path.slice(8)).sort()), 'unexpected-upload-entry')
  return { ok:true, schemaVersion:5, files:files.length, bytes:files.reduce((n,f)=>n+f.size,0) }
}
export function createSnapshot(input, output, { offlineConfirmed = false } = {}) {
  requireOK(offlineConfirmed === true, 'offline-confirmation-required')
  const source = rootOf(input), parent = rootOf(path.dirname(path.resolve(output))), target = path.join(parent,path.basename(path.resolve(output)))
  const relative = path.relative(source,target)
  requireOK(relative !== '' && (relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)), 'destination-inside-source')
  const files = inventory(source)
  fs.mkdirSync(target,{mode:0o700}) // exclusive; never overwrite an earlier snapshot
  for (const dir of ['uploads','media-archive']) fs.mkdirSync(path.join(target,dir),{mode:0o700})
  for (const entry of files) {
    const dest = path.join(target,entry.path)
    fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700})
    fs.copyFileSync(path.join(source,entry.path),dest,fs.constants.COPYFILE_EXCL)
    if (process.platform !== 'win32') fs.chmodSync(dest,0o600)
    requireOK(same(digest(dest),{size:entry.size,sha256:entry.sha256}), 'copy-mismatch')
  }
  requireOK(same(files,inventory(source)) && same(files,inventory(target)), 'snapshot-changed-during-copy')
  // Written last: an interrupted copy without a valid manifest is not a snapshot.
  fs.writeFileSync(path.join(target,MANIFEST),JSON.stringify({format:'yingqin-offline-instance-v1',schemaVersion:5,createdAt:new Date().toISOString(),files})+'\n',{flag:'wx',mode:0o600})
  return verifySnapshot(target)
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [cmd,src,dest,flag,...extra] = process.argv.slice(2)
    if (cmd === 'create' && src && dest && flag === '--offline-confirmed' && !extra.length) console.log(JSON.stringify(createSnapshot(src,dest,{offlineConfirmed:true})))
    else if (cmd === 'verify' && src && !dest) console.log(JSON.stringify(verifySnapshot(src)))
    else throw new Error('usage: create SOURCE NEW_DEST --offline-confirmed | verify SNAPSHOT')
  } catch (e) { console.error('Offline snapshot failed; do not use incomplete output. '+(e.code || 'validation-failed')); process.exitCode=1 }
}
