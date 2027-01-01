// W20: opt-in, same-browser text draft. It is NOT encryption or cloud backup.
// The authenticated view owns an exclusive Web Lock; no unlocked durable writes.
const PREFIX='yingqin-real-device-interview-v1:'
const MAX_CHARS=1_000_000
export function deviceDraftKey(scope,username){
  if(typeof scope!=='string'||!/^([1-9]\d*):([1-9]\d*)$/.test(scope)||
    scope.split(':').some(id=>!Number.isSafeInteger(Number(id)))||
    typeof username!=='string'||!username.trim())return null
  return PREFIX+JSON.stringify([scope,username])
}
function validDraft(d){
  return d&&typeof d==='object'&&!Array.isArray(d)&&
    typeof d.memberId==='string'&&typeof d.topic==='string'&&
    Array.isArray(d.turns)&&Array.isArray(d.outline)&&Array.isArray(d.photoIds)&&
    ['choose','talk','organize'].includes(d.step)&&
    ['orgTitle','orgBody','draftText'].every(k=>typeof d[k]==='string')&&
    d.turns.every(t=>t&&typeof t==='object'&&['ai','family'].includes(t.who)&&typeof t.text==='string')&&
    (d.publication==null||(typeof d.publication==='object'&&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(d.publication.recordId)))
}
function parse(raw,key){
  if(raw===null)return null
  if(typeof raw!=='string'||raw.length>MAX_CHARS)throw Error('本机采访草稿过大或损坏，未自动删除')
  const record=JSON.parse(raw)
  if(record?.version!==1||record.key!==key||!validDraft(record.draft))throw Error('本机采访草稿格式或归属无效，未自动删除')
  return record.draft
}
export function sameDeviceDraft(a,b){
  if(!a||!b)return a===b
  // Only exact equivalent content may be cleared automatically.
  try{return JSON.stringify(a)===JSON.stringify(b)}catch{return false}
}
export async function acquireDeviceDraft({scope,username,storage,locks}){
  const key=deviceDraftKey(scope,username)
  if(!key)throw Error('尚未确认采访账号和家庭')
  if(!storage)throw Error('本机存储不可用')
  if(!locks?.request){
    // Older browser: never touch an existing durable draft without exclusivity.
    if(storage.getItem(key)!==null)throw Error('此浏览器不支持安全编辑本机草稿，请使用支持 Web Locks 的浏览器')
    return {sessionOnly:true,release(){}}
  }
  let releaseHold,live=false
  const hold=new Promise(r=>{releaseHold=r})
  return new Promise((resolve,reject)=>{
    let request
    try{
      request=locks.request(key,{mode:'exclusive',ifAvailable:true},async lock=>{
        if(!lock){resolve(null);return}
        try{
          let expected=storage.getItem(key)
          const initial=parse(expected,key)
          live=true
          function assertLive(){
            if(!live)throw Error('本机草稿编辑权已释放')
            if(storage.getItem(key)!==expected)throw Error('本机草稿已被其他程序修改，请勿覆盖')
          }
          const lease={
            initial,
            write(draft){
              assertLive()
              if(!validDraft(draft))throw Error('采访草稿内容无效')
              const raw=JSON.stringify({version:1,key,draft})
              if(raw.length>MAX_CHARS)throw Error('本机草稿超过容量限制')
              storage.setItem(key,raw)
              expected=raw
              if(storage.getItem(key)!==raw)throw Error('本机保存结果无法确认')
              return true
            },
            clear(){
              assertLive()
              storage.removeItem(key)
              expected=null
              if(storage.getItem(key)!==null)throw Error('本机草稿清除结果无法确认')
              return true
            },
            release(){live=false;releaseHold();return Promise.resolve(request)}
          }
          resolve(lease)
          await hold
        }catch(e){reject(e)}
        finally{live=false}
      })
    }catch(e){reject(e);return}
    Promise.resolve(request).catch(reject)
  })
}

// Only the mounted interview can ask the shell to protect a context change.
let activeGuard=null
export function registerInterviewExitGuard(fn){
  activeGuard=fn
  return ()=>{if(activeGuard===fn)activeGuard=null}
}
export function mayChangeInterviewContext(){
  return !activeGuard||activeGuard()!==false
}
