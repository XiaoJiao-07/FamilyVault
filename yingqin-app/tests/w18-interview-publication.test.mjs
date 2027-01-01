import { describe, test, expect } from 'vitest'
import { makePublication } from '../src/services/interviewPublication.js'
const recordId='e25e2e77-a8cc-41f7-b808-d9aaa086f4a1'
const fields=()=>({memberId:'p123',topic:'主题',title:'标题',storyText:'',outline:['问题'],turns:[
  {who:'ai',text:'提问'},{who:'family',text:'',audio:true,mediaId:5,recordingId:recordId,duration:2,filename:'ignored',url:'not persisted'}
],photoIds:['media-6']})
describe('W18 publish payload',()=>{
  test('audio-only; no signed URL, local filename or simulated fields',()=>{
    const data=makePublication(fields(),()=>recordId)
    expect(data).toEqual({personId:123,recordId,topic:'主题',title:'标题',storyText:'',outline:['问题'],turns:[{role:'prompt',text:'提问'},{role:'response',text:'',mediaId:5,recordingId:recordId,durationSeconds:2}],photoMediaIds:[6],shareConsent:'family-share-v1'})
  })
  test('reject missing response, simulated audio, invalid family person or media key',()=>{
    const f=fields()
    expect(()=>makePublication({...f,turns:[f.turns[0]]})).toThrow('至少')
    expect(()=>makePublication({...f,turns:[{who:'family',text:'',audio:true}]})).toThrow('原声')
    expect(()=>makePublication({...f,memberId:'m1'})).toThrow('引用')
    expect(()=>makePublication({...f,photoIds:['photo-1']})).toThrow('引用')
  })
  test('W19 candidate remains local unless explicitly adopted into response',()=>{
    const f=fields()
    f.turns[1].asrCandidate='未核对的候选'
    f.turns[1].asrProvider='whisper'
    f.turns[1].asrStatus='candidate'
    expect(makePublication(f,()=>recordId).turns[1]).toEqual({role:'response',text:'',mediaId:5,recordingId:recordId,durationSeconds:2})
    f.turns[1].text='人工确认的回答'
    expect(makePublication(f,()=>recordId).turns[1].text).toBe('人工确认的回答')
  })
  test('payload is copied, not mutated by later draft edits',()=>{
    const f=fields(),data=makePublication(f,()=>recordId)
    f.turns[1].text='changed';f.photoIds.push('media-8');f.outline[0]='changed'
    expect(data.turns[1].text).toBe('');expect(data.photoMediaIds).toEqual([6]);expect(data.outline).toEqual(['问题'])
  })
})

