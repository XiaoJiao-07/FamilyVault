// Browser recording only; no synthetic audio, transcript, AI, or network calls.
export const MAX_RECORDING_BYTES=10*1024*1024
export const MAX_RECORDING_MS=120000
const FORMATS=[['audio/webm;codecs=opus','webm'],['audio/mp4','mp4'],['audio/ogg;codecs=opus','ogg'],['audio/webm','webm'],['audio/ogg','ogg']]
export function recordingExtension(mime){
  return {'audio/webm':'webm','audio/mp4':'mp4','audio/ogg':'ogg'}[String(mime||'').split(';')[0].trim().toLowerCase()]||null
}
export function createInterviewRecorder({mediaDevices=globalThis.navigator?.mediaDevices,Recorder=globalThis.MediaRecorder,now=()=>Date.now(),onLimit=()=>{},onError=()=>{}}={}){
  let stream=null,recorder=null,chunks=[],size=0,started=0,elapsed=0,activeSince=0,closed=false,stopPromise=null,resolveStop=null,rejectStop=null,timeout=null,limited=false
  const release=()=>{clearTimeout(timeout);timeout=null;for(const track of stream?.getTracks?.()||[])track.stop();stream=null}
  const duration=()=>elapsed+(recorder?.state==='recording'?Math.max(0,now()-activeSince):0)
  const limit=()=>{if(limited||closed||!recorder||recorder.state==='inactive')return;limited=true;onLimit();if(!stopPromise)void stop().catch(onError)}
  async function start(){
    if(closed||recorder)throw Error('录音已启动或关闭')
    if(!mediaDevices?.getUserMedia||!Recorder)throw Error('当前设备不支持录音，请使用 HTTPS 或本机浏览器')
    const format=FORMATS.find(([mime])=>typeof Recorder.isTypeSupported!=='function'||Recorder.isTypeSupported(mime))
    if(!format)throw Error('当前浏览器不支持可保存的音频格式')
    try{
      stream=await mediaDevices.getUserMedia({audio:true,video:false})
      if(closed){release();throw Error('录音已取消')}
      recorder=new Recorder(stream,{mimeType:format[0],audioBitsPerSecond:64000})
      recorder.ondataavailable=e=>{
        if(closed||!e.data?.size)return
        chunks.push(e.data);size+=e.data.size
        if(size>=MAX_RECORDING_BYTES*0.9)limit()
      }
      recorder.onerror=e=>{
        const error=e.error||Error('录音设备异常')
        closed=true;release()
        rejectStop?.(error);onError(error)
      }
      recorder.onstop=()=>{
        release()
        if(closed){rejectStop?.(Error('录音已取消'));return}
        const mime=String(recorder.mimeType||format[0]).split(';')[0]
        const blob=new Blob(chunks,{type:mime})
        chunks=[]
        if(!blob.size||blob.size>MAX_RECORDING_BYTES){rejectStop?.(Error('录音为空或超过10MB'));return}
        resolveStop?.({blob,extension:recordingExtension(mime),durationMs:elapsed})
      }
      started=now();activeSince=started
      recorder.start(1000)
      timeout=setTimeout(limit,MAX_RECORDING_MS)
    }catch(error){release();throw error}
  }
  function pause(){
    if(recorder?.state!=='recording')return
    elapsed+=Math.max(0,now()-activeSince);recorder.pause()
  }
  function resume(){
    if(recorder?.state!=='paused')return
    activeSince=now();recorder.resume()
  }
  function stop(){
    if(stopPromise)return stopPromise
    if(closed||!recorder||recorder.state==='inactive')return Promise.reject(Error('没有正在录制的原声'))
    if(recorder.state==='recording')elapsed+=Math.max(0,now()-activeSince)
    stopPromise=new Promise((resolve,reject)=>{resolveStop=resolve;rejectStop=reject})
    try{recorder.stop()}catch(error){release();rejectStop(error)}
    return stopPromise
  }
  function dispose(){
    closed=true;clearTimeout(timeout)
    if(recorder&&recorder.state!=='inactive'){try{recorder.stop()}catch{}}
    release();chunks=[];rejectStop?.(Error('录音已取消'))
  }
  return {start,pause,resume,stop,dispose,duration}
}
