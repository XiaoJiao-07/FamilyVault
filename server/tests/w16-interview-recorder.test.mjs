import test from 'node:test'
import assert from 'node:assert/strict'
import { createInterviewRecorder, recordingExtension } from '../../yingqin-app/src/lib/interviewRecorder.js'
class FakeRecorder{
  static isTypeSupported(type){return type==='audio/webm;codecs=opus'}
  constructor(stream,options){this.mimeType=options.mimeType;this.state='inactive'}
  start(){this.state='recording'}
  pause(){this.state='paused'}
  resume(){this.state='recording'}
  stop(){this.state='inactive';this.ondataavailable?.({data:new Blob(['test audio'],{type:'audio/webm'})});this.onstop?.()}
}
test('W16 recorder captures bytes, excludes pause time, stops track and is repeat-safe',async()=>{
  let t=1000,stops=0
  const recorder=createInterviewRecorder({Recorder:FakeRecorder,mediaDevices:{getUserMedia:async opts=>{
    assert.deepEqual(opts,{audio:true,video:false})
    return {getTracks:()=>[{stop(){stops++}}]}
  }},now:()=>t})
  await recorder.start()
  t=2500;recorder.pause()
  t=4500;recorder.resume()
  t=5500
  const a=recorder.stop(),b=recorder.stop()
  assert.equal(a,b)
  const result=await a
  assert.equal(await result.blob.text(),'test audio')
  assert.equal(result.durationMs,2500)
  assert.equal(result.extension,'webm')
  assert.equal(stops,1)
  recorder.dispose()
  assert.equal(stops,1)
})
test('W16 recorder closes a late-granted microphone after disposal',async()=>{
  let grant,stops=0
  const recorder=createInterviewRecorder({Recorder:FakeRecorder,mediaDevices:{getUserMedia:()=>new Promise(r=>grant=r)}})
  const pending=recorder.start()
  recorder.dispose()
  grant({getTracks:()=>[{stop(){stops++}}]})
  await assert.rejects(pending,/取消/)
  assert.equal(stops,1)
})
test('W16 unsupported microphone/permission denial do not generate audio',async()=>{
  const a=createInterviewRecorder({Recorder:FakeRecorder,mediaDevices:null})
  await assert.rejects(a.start(),/不支持/)
  const b=createInterviewRecorder({Recorder:FakeRecorder,mediaDevices:{getUserMedia:async()=>{throw Error('denied')}}})
  await assert.rejects(b.start(),/denied/)
  await assert.rejects(b.stop(),/没有/)
  assert.equal(recordingExtension('audio/mp4; codecs=mp4a.40.2'),'mp4')
  assert.equal(recordingExtension('video/webm'),null)
})
