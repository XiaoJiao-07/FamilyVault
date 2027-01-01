/**
 * W18-A: explicit, immutable family interview publication (not AI generation).
 * One reserved family_data key per UUID; no schema bump or legacy data rewrite.
 * Store validated references, never client-supplied media paths or signed URLs.
 */
import { createHash, randomUUID } from 'node:crypto'
import { runPersistedMutation } from '../models/database.js'
import { getAuthSession } from './authSessions.js'
import { INTERVIEW_RECORD_PREFIX } from './familyData.js'
import { MAX_FAMILY_VALUE_BYTES } from '../config/limits.js'

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const validId=value=>Number.isSafeInteger(value)&&value>0
const result=(status,reason,message)=>({status,body:{success:false,reason,message}})
const invalid=message=>result(400,'invalid-interview-record',message)
const keyOf=id=>INTERVIEW_RECORD_PREFIX+id
function query(db,sql,params=[],all=false){
  const stmt=db.prepare(sql)
  try{
    stmt.bind(params)
    if(!all)return stmt.step()?stmt.getAsObject():null
    const rows=[]
    while(stmt.step())rows.push(stmt.getAsObject())
    return rows
  }finally{stmt.free()}
}
function text(value,max,required=false){
  if(typeof value!=='string'||value.length>max||(required&&!value.trim()))throw Error('采访文字字段无效或超出长度')
  return value.trim()
}
function normalize(body){
  if(!body||typeof body!=='object'||Array.isArray(body)||!UUID.test(body.recordId||'')||
     !validId(body.personId)||body.shareConsent!=='family-share-v1')throw Error('需要有效记录编号、受访人物及家庭共享确认')
  if(!Array.isArray(body.outline)||body.outline.length>40||!Array.isArray(body.turns)||body.turns.length<1||body.turns.length>200||
     !Array.isArray(body.photoMediaIds)||body.photoMediaIds.length>30)throw Error('提纲、对话或照片数量无效')
  const outline=body.outline.map(q=>text(q,1000,true))
  const photoMediaIds=body.photoMediaIds.map(id=>{if(!validId(id))throw Error('照片编号无效');return id})
  if(new Set(photoMediaIds).size!==photoMediaIds.length)throw Error('照片编号重复')
  const used=new Set()
  const turns=body.turns.map(t=>{
    if(!t||typeof t!=='object'||!['prompt','response'].includes(t.role))throw Error('采访对话角色无效')
    const entry={role:t.role,text:text(t.text,10000)}
    if(t.role==='prompt'&&t.questionSource==='ai-suggested')entry.questionSource='ai-suggested'
    if(t.mediaId!==undefined&&t.mediaId!==null){
      if(t.role!=='response'||!validId(t.mediaId)||!UUID.test(t.recordingId||'')||used.has(t.mediaId))throw Error('原声引用无效或重复')
      used.add(t.mediaId)
      entry.mediaId=t.mediaId;entry.recordingId=t.recordingId
      if(t.durationSeconds!==undefined){
        if(!Number.isSafeInteger(t.durationSeconds)||t.durationSeconds<1||t.durationSeconds>3600)throw Error('原声时长格式无效')
        entry.reportedDurationSeconds=t.durationSeconds
      }
    }else if(t.recordingId!==undefined||t.durationSeconds!==undefined)throw Error('原声引用不完整')
    if(!entry.text&&!entry.mediaId)throw Error('不可保存空对话')
    return entry
  })
  if(!turns.some(t=>t.role==='response'&&(t.text||t.mediaId)))throw Error('至少需要一条家人回答或原声')
  return {recordId:body.recordId,personId:body.personId,topic:text(body.topic,200,true),title:text(body.title,200,true),
    storyText:text(body.storyText,100000),outline,turns,photoMediaIds}
}
function decode(row,familyId){
  if(!row)return null
  const record=JSON.parse(row.value)
  if(!record||record.familyId!==familyId||record.recordId!==String(row.data_key).slice(INTERVIEW_RECORD_PREFIX.length)||
     !UUID.test(record.recordId)||record.schema!==1||!validId(record.authorId)||!Array.isArray(record.turns))throw Error('采访记录完整性异常')
  return record
}
function publicRecord(record){
  const {requestHash,...visible}=record
  return visible
}
function scopedRecord(db,{familyId,recordId}){
  return decode(query(db,'SELECT data_key,value FROM family_data WHERE family_id=? AND data_key=?',[familyId,keyOf(recordId)]),familyId)
}

export function publishInterviewRecord(db,{familyId,userId,sessionId,body},options={}){
  if(!validId(familyId)||!validId(userId)||body?.expectedFamilyId!==familyId||body?.expectedAccountId!==userId){
    return result(409,'interview-scope-changed','录音账号或家庭已切换，请重新打开采访')
  }
  let normalized
  try{normalized=normalize(body)}catch(error){return invalid(error.message)}
  const requestHash=createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
  return runPersistedMutation(db,()=>{
    const membership=query(db,'SELECT family_id FROM family_memberships WHERE user_id=?',[userId])
    if(Number(membership?.family_id)!==familyId||!getAuthSession(db,sessionId,{userId}).ok){
      return result(409,'interview-scope-changed','当前账号或家庭已失效')
    }
    const existing=scopedRecord(db,{familyId,recordId:normalized.recordId})
    if(existing){
      if(existing.authorId!==userId||existing.requestHash!==requestHash)return result(409,'interview-record-conflict','该记录编号已使用，请保留本地内容并确认历史记录')
      return {status:200,body:{success:true,data:publicRecord(existing),replayed:true}}
    }
    const person=query(db,'SELECT id,display_name FROM persons WHERE id=? AND family_id=?',[normalized.personId,familyId])
    if(!person)return result(404,'interview-person-not-found','受访人物不属于当前家庭或不存在')
    const turns=[]
    for(const turn of normalized.turns){
      if(!turn.mediaId){turns.push(turn);continue}
      const row=query(db,'SELECT id,filename,original_name,kind,uploaded_by,sha256 FROM media_files WHERE id=? AND family_id=?',[turn.mediaId,familyId])
      if(!row||row.kind!=='audio'||Number(row.uploaded_by)!==userId||
        !String(row.original_name||'').startsWith('yingqin-interview-'+turn.recordingId+'.')||
        !/^[a-f0-9]{64}$/.test(row.sha256||''))return result(404,'interview-original-not-found','原声不属于当前采访账号或家庭，请先保存本人的原声')
      turns.push({...turn,filename:row.filename,sha256:row.sha256})
    }
    const photos=[]
    for(const mediaId of normalized.photoMediaIds){
      const row=query(db,`SELECT m.id,m.filename,m.sha256 FROM media_files m
        JOIN family_album_items i ON i.media_id=m.id AND i.family_id=m.family_id AND i.deleted_at IS NULL
        JOIN family_albums a ON a.id=i.album_id AND a.family_id=i.family_id AND a.deleted_at IS NULL
        WHERE m.id=? AND m.family_id=? AND m.kind='image' LIMIT 1`,[mediaId,familyId])
      if(!row)return result(404,'interview-photo-not-found','照片不属于当前家庭的有效相册')
      photos.push({mediaId,filename:row.filename,sha256:row.sha256})
    }
    const {photoMediaIds,...fields}=normalized
    const record={...fields,turns,photos,schema:1,familyId,authorId:userId,personName:person.display_name,
      createdAt:new Date().toISOString(),source:'manual-outline',sharing:'family',requestHash}
    const value=JSON.stringify(record)
    if(Buffer.byteLength(value,'utf8')>MAX_FAMILY_VALUE_BYTES)return result(413,'interview-record-too-large','采访记录超出单条数据大小限制')
    db.run('INSERT INTO family_data (family_id,data_key,value,version,updated_by) VALUES (?,?,?,?,?)',
      [familyId,keyOf(record.recordId),value,randomUUID(),userId])
    return {status:201,body:{success:true,data:publicRecord(record),replayed:false}}
  },{
    ...options,shouldPersist:r=>r?.status===201,
    failureResult:(error,info)=>({status:503,body:{success:false,reason:'persistence-failed',message:'采访未能安全落盘，请保留草稿并重试',retryable:info.restored===true&&!info.degraded}})
  })
}
export function readInterviewRecord(db,{familyId,recordId}){
  if(!UUID.test(recordId||''))return invalid('采访记录编号无效')
  const existing=scopedRecord(db,{familyId,recordId})
  return existing?{status:200,body:{success:true,data:publicRecord(existing)}}:result(404,'interview-record-not-found','采访记录不存在')
}
export function listInterviewRecords(db,{familyId,page=1,pageSize=20}){
  if(!validId(page)||page>10000||!validId(pageSize)||pageSize>20)return invalid('分页参数无效')
  const prefix=[familyId,INTERVIEW_RECORD_PREFIX.length,INTERVIEW_RECORD_PREFIX]
  const where='family_id=? AND substr(data_key,1,?)=?'
  const total=Number(query(db,'SELECT COUNT(*) AS n FROM family_data WHERE '+where,prefix)?.n||0)
  const rows=query(db,'SELECT data_key,value FROM family_data WHERE '+where+' ORDER BY id DESC LIMIT ? OFFSET ?',[...prefix,pageSize,(page-1)*pageSize],true)
  const data=rows.map(row=>{
    const r=decode(row,familyId)
    return {recordId:r.recordId,familyId:r.familyId,authorId:r.authorId,personId:r.personId,personName:r.personName,
      title:r.title,topic:r.topic,createdAt:r.createdAt,originalCount:r.turns.filter(t=>t.mediaId).length,source:r.source}
  })
  return {status:200,body:{success:true,data,familyId,pagination:{page,pageSize,total}}}
}
