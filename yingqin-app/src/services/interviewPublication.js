// Build the exact payload before the first network request; keep it in the scoped draft for replay.
export function makePublication({memberId,topic,title,storyText,outline,turns,photoIds},uuid=()=>globalThis.crypto.randomUUID()){
  const id=(value,prefix)=>{
    const m=new RegExp('^'+prefix+'([1-9]\\d*)$').exec(String(value))
    const n=m?Number(m[1]):0
    if(!Number.isSafeInteger(n)||!n)throw Error('人物或照片引用无效，请重新选择')
    return n
  }
  const clean=(v,max,required=false)=>{
    if(typeof v!=='string'||v.length>max||(required&&!v.trim()))throw Error('请检查必填文字及长度限制')
    return v.trim()
  }
  const qs=outline.map(q=>clean(q,1000,true))
  const photos=photoIds.map(p=>id(p,'media-'))
  const entries=turns.map(t=>{
    const role=t.who==='ai'?'prompt':t.who==='family'?'response':null
    if(!role)throw Error('采访对话无效')
    const entry={role,text:clean(t.text,10000)}
    if(role==='prompt'&&t.questionSource==='ai-suggested')entry.questionSource='ai-suggested'
    if(t.audio){
      if(role!=='response'||!Number.isSafeInteger(t.mediaId)||t.mediaId<=0||typeof t.recordingId!=='string')throw Error('原声尚未确认保存，请检查原声')
      entry.mediaId=t.mediaId;entry.recordingId=t.recordingId
      if(Number.isSafeInteger(t.duration)&&t.duration>=1&&t.duration<=3600)entry.durationSeconds=t.duration
    }
    return entry
  }).filter(t=>t.text||t.mediaId)
  if(qs.length>40||photos.length>30||entries.length>200)throw Error('最多 40 个提纲、30 张照片及 200 条对话')
  if(!entries.some(t=>t.role==='response'))throw Error('至少记录一条家人回答或原声')
  return {recordId:uuid(),personId:id(memberId,'p'),topic:clean(topic,200,true),title:clean(title,200,true),
    storyText:clean(storyText,60000),outline:qs,turns:entries,photoMediaIds:photos,shareConsent:'family-share-v1'}
}
