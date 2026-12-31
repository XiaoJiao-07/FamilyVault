// A single stopped original per authenticated account + family + username, on this origin.
// IndexedDB is NOT encryption. No fallback to memory is reported as durable storage.
// Never overwrite or delete a different recording (including another tab's recording).
import { MAX_RECORDING_BYTES, recordingExtension } from './interviewRecorder.js'
const DB='yingqin-real-original-drafts-v1', STORE='originals'
const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function originalDraftKey(scope,username){
  if(typeof scope!=='string'||!/^\d+:\d+$/.test(scope)||typeof username!=='string'||!username.trim())return null
  return JSON.stringify([scope,username])
}
function validate(key,p){
  const extension=recordingExtension(p?.file?.type)
  return Boolean(key&&p?.key===key&&idPattern.test(p.id)&&extension&&
    p.file instanceof Blob&&p.file.size>0&&p.file.size<=MAX_RECORDING_BYTES&&
    p.file.name==='yingqin-interview-'+p.id+'.'+extension&&
    Number.isFinite(p.duration)&&p.duration>0&&Number.isSafeInteger(p.duration)&&Number.isFinite(p.createdAt))
}
export function createOriginalDraftStore({indexedDB=globalThis.indexedDB}={}){
  async function open(){
    if(!indexedDB)throw Error('本机存储不可用')
    return new Promise((resolve,reject)=>{
      const req=indexedDB.open(DB,1)
      let failed=false
      req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains(STORE))req.result.createObjectStore(STORE)}
      req.onerror=()=>{failed=true;reject(req.error||Error('本机存储打开失败'))}
      req.onblocked=()=>{failed=true;reject(Error('本机存储被其他页面占用'))}
      req.onsuccess=()=>{if(failed)req.result.close();else resolve(req.result)}
    })
  }
  async function transact(key,mode,action){
    if(!key)throw Error('缺少已认证的录音归属')
    const db=await open()
    try{
      return await new Promise((resolve,reject)=>{
        const tx=db.transaction(STORE,mode),s=tx.objectStore(STORE)
        let result
        tx.oncomplete=()=>resolve(result)
        tx.onabort=()=>reject(tx.error||Error('本机存储事务已中止'))
        tx.onerror=()=>reject(tx.error||Error('本机存储写入失败'))
        const req=s.get(key)
        req.onsuccess=()=>{
          try{result=action(s,req.result)}
          catch(error){tx.abort();reject(error)}
        }
      })
    }finally{db.close()}
  }
  return {
    async read(key){
      return transact(key,'readonly',(_s,existing)=>{
        if(existing===undefined)return null
        if(!validate(key,existing))throw Error('本机原声草稿损坏，未自动删除')
        return existing
      })
    },
    async save(key,p){
      const entry={key,id:p.id,file:p.file,duration:p.duration,createdAt:p.createdAt}
      if(!validate(key,entry))throw Error('本机原声草稿无效')
      return transact(key,'readwrite',(s,existing)=>{
        if(existing!==undefined)throw Error('已有本机原声，请先处理；不会覆盖其他录音')
        s.add(entry,key)
        return true
      })
    },
    async remove(key,id){
      if(!idPattern.test(id))throw Error('无效录音编号')
      return transact(key,'readwrite',(s,existing)=>{
        if(existing===undefined)return true
        if(existing.key!==key||existing.id!==id)return false
        s.delete(key)
        return true
      })
    }
  }
}
