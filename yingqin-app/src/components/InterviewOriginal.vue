<template>
  <section class="card" style="margin:16px 0">
    <h3 v-if="!readOnly">真实原声录制</h3>
    <template v-if="!readOnly">
    <p class="sub">请先取得受访者同意。原声保存后属于当前家庭，家庭成员可访问媒体。停止录音后尝试在此浏览器保留原声，刷新可找回；本机未加密，仅在可信设备使用。退出账号不会自动删除本机原声。保存原声时不会自动语音识别；可在采访中单独授权转写，或手动填写。</p>
    <label class="row"><input v-model="consent" type="checkbox" :disabled="!['idle','pending'].includes(state)"/> 受访者同意录音、本机暂存及保存后在本家庭共享</label>
    <div class="row" style="flex-wrap:wrap;justify-content:center;margin:12px 0">
      <button v-if="state==='idle'" class="rec" :disabled="!consent || !key" aria-label="开始真实录音" @click="start"><Icon name="mic" :size="36"/></button>
      <button v-if="state==='recording'" class="rec on" aria-label="暂停录音" @click="pause"><Icon name="pause" :size="36"/></button>
      <button v-if="state==='paused'" class="rec" aria-label="继续录音" @click="resume"><Icon name="mic" :size="36"/></button>
      <button v-if="state==='recording'||state==='paused'" class="btn" @click="stop">停止录音</button>
      <span v-if="state==='requesting'">等待麦克风授权…</span>
      <span v-if="state==='checking'">检查本机原声…</span>
      <span v-if="state==='stopping'">正在结束与暂存录音…</span>
      <span v-if="state==='recording'||state==='paused'">{{seconds}} 秒 · 每段最多 2 分钟</span>
    </div>
    <p v-if="error" class="sub" role="alert">{{error}}</p>
    <div v-if="pending">
      <p class="sub" role="status">{{uploaded?'服务器已确认保存，本机副本尚未清理。':localSaved?'本机原声草稿已保存，尚未确认上传。刷新可找回；浏览器清理或设备损坏仍会丢失。':'原声仅在本页内存，尚未确认本机暂存。请保存到家庭或下载，避免关闭页面后丢失。'}}</p>
      <p v-if="recovered" class="sub">已找回之前的原声（{{new Date(pending.createdAt).toLocaleString()}}）。为避免关联到错误采访，保存后仅进入原声列表。</p>
      <audio :src="previewUrl" controls preload="metadata" style="width:100%"/>
      <div class="row" style="flex-wrap:wrap">
        <button class="btn" :disabled="state!=='pending'||!consent" @click="save">{{state==='saving'?'保存中…':'保存原声到家庭'}}</button>
        <a class="btn ghost" :href="previewUrl" :download="pending.file.name">下载原声</a>
        <button v-if="!localSaved" class="btn ghost" :disabled="state!=='pending'" @click="retryLocal">重试本机暂存</button>
        <button class="btn ghost" :disabled="state!=='pending'" @click="discard">放弃本段</button>
      </div>
    </div>
    </template>
    <div v-if="library" style="margin-top:16px">
      <div class="between"><h3>我已保存的原声</h3><button class="btn ghost" :disabled="loading" @click="load(false)">刷新</button></div>
      <p class="sub">这里是当前账号上传的原声文件，不是完整采访历史。保存的文件不会因退出采访而删除。</p>
      <p v-if="listError" class="sub" role="alert">{{listError}}</p>
      <div v-for="item in items" :key="item.id" class="listitem" style="display:block">
        <p>{{item.createdAt}} · {{Math.ceil(item.size/1024)}} KB</p>
        <audio controls preload="none" :src="item.url" style="width:100%"/>
      </div>
      <p v-if="!items.length&&!loading&&!listError" class="muted">尚无已保存原声</p>
      <button v-if="items.length<total" class="btn ghost" :disabled="loading" @click="load(true)">加载更多</button>
    </div>
  </section>
</template>
<script setup>
import { ref, shallowRef, onMounted, onUnmounted, watch } from 'vue'
import Icon from './Icon.vue'
import { useStore } from '../store.js'
import { getRealClient } from '../services/realClient.js'
import { createInterviewRecorder } from '../lib/interviewRecorder.js'
import { createOriginalDraftStore, originalDraftKey } from '../lib/interviewAudioDraft.js'
const props=defineProps({library:{type:Boolean,default:false},readOnly:{type:Boolean,default:false}})
const emit=defineEmits(['active','saved'])
const store=useStore(),scope=store.draftScope,familyId=store.realIdentity?.family?.id,accountId=store.realIdentity?.account?.id
const key=originalDraftKey(scope,store.realIdentity?.account?.username),drafts=createOriginalDraftStore()
const localSaved=ref(false),recovered=ref(false),uploaded=ref(false)
const state=ref('idle'),consent=ref(false),seconds=ref(0),error=ref('')
const pending=shallowRef(null),previewUrl=ref('')
const items=ref([]),page=ref(0),total=ref(0),loading=ref(false),listError=ref('')
let recorder=null,ticker=null,disposed=false,seq=0
const valid=()=>!disposed&&scope&&scope===store.draftScope&&key&&key===originalDraftKey(store.draftScope,store.realIdentity?.account?.username)
function change(s){state.value=s;emit('active',s!=='idle')}
function clearPending(){if(previewUrl.value)URL.revokeObjectURL(previewUrl.value);previewUrl.value='';pending.value=null;localSaved.value=false;recovered.value=false;uploaded.value=false}
function release(){clearInterval(ticker);ticker=null;recorder?.dispose();recorder=null}
function setPending(p,isRecovered=false){
  clearPending()
  pending.value=p;previewUrl.value=URL.createObjectURL(p.file)
  recovered.value=isRecovered;localSaved.value=isRecovered
  if(isRecovered)consent.value=false
}
async function recover(){
  if(!valid()||props.readOnly||state.value!=='idle')return
  change('checking');error.value=''
  try{
    const p=await drafts.read(key)
    if(!valid())return
    if(p){setPending(p,true);change('pending');return}
  }catch(e){if(valid())error.value='本机原声读取失败：'+(e.message||'存储不可用')+'。新录音可能仅能保留在页面内存。'}
  if(valid())change('idle')
}
async function persistPending(p){
  try{
    await drafts.save(key,p)
    if(valid()&&pending.value===p)localSaved.value=true
  }catch(e){if(valid()&&pending.value===p)error.value='本机暂存失败：'+(e.message||'存储不可用')+'。原声仍在本页，请上传或下载。'}
}
async function retryLocal(){
  if(!valid()||state.value!=='pending'||localSaved.value||!pending.value)return
  const p=pending.value
  error.value='';change('stopping')
  await persistPending(p)
  if(valid()&&pending.value===p)change('pending')
}
async function start(){
  if(!valid()||!consent.value||state.value!=='idle')return
  if(!globalThis.crypto?.randomUUID){error.value='录音需要安全环境 HTTPS 或 localhost';return}
  await recover()
  if(!valid()||state.value!=='idle'||!consent.value)return
  seconds.value=0;change('requesting')
  const r=createInterviewRecorder({onLimit:()=>{if(valid())void stop()},onError:e=>{if(valid()){release();change('idle');error.value=e.message||'录音异常'}}})
  recorder=r
  try{
    await r.start()
    if(!valid()||recorder!==r){r.dispose();return}
    change('recording')
    ticker=setInterval(()=>{seconds.value=Math.floor(r.duration()/1000)},250)
  }catch(e){if(valid()&&recorder===r){release();change('idle');error.value=e.message||'麦克风授权失败'}}
}
function pause(){if(state.value==='recording'){recorder?.pause();change('paused')}}
function resume(){if(state.value==='paused'){recorder?.resume();change('recording')}}
async function stop(){
  if(!valid()||!['recording','paused'].includes(state.value))return
  const r=recorder
  change('stopping');clearInterval(ticker)
  try{
    const result=await r.stop()
    if(!valid()||recorder!==r)return
    if(!result.extension)throw Error('音频格式不受支持')
    const id=crypto.randomUUID()
    const file=new File([result.blob],'yingqin-interview-'+id+'.'+result.extension,{type:result.blob.type})
    const p={id,file,duration:Math.max(1,Math.round(result.durationMs/1000)),createdAt:Date.now()}
    setPending(p)
    release()
    await persistPending(p)
    if(valid()&&pending.value===p)change('pending')
  }catch(e){if(valid()){release();change('idle');error.value=e.message||'未取得可保存的录音'}}
}
async function save(){
  if(!valid()||state.value!=='pending'||!pending.value||!consent.value)return
  const p=pending.value
  change('saving');error.value=''
  try{
    const data=await getRealClient().saveInterviewAudio(familyId,p.file,p.id,{consent:true,expectedAccountId:accountId})
    if(!valid()||pending.value!==p)return
    if(!uploaded.value&&!recovered.value)emit('saved',{mediaId:data.id,recordingId:p.id,filename:data.filename,duration:p.duration})
    uploaded.value=true
    // Only delete this recording after the server attests successful persistence.
    // On cleanup failure, retain the pending record; repeat upload uses the same ID.
    try{if(localSaved.value)await drafts.remove(key,p.id)}
    catch(e){
      if(valid()){error.value='原声已保存到服务器，但本机草稿清理失败。可重试同一录音或手动放弃本机副本。';change('pending');if(props.library)void load(false)}
      return
    }
    if(!valid()||pending.value!==p)return
    const wasRecovered=recovered.value
    clearPending();consent.value=false;change('idle')
    store.say(wasRecovered?'已找回并保存原声，可在原声列表查看':'原声已保存到家庭服务器；尚未转写')
    if(props.library)await load(false)
  }catch(e){if(valid()){error.value=(e.message||'原声保存失败')+'。原声仍保留，可重试同一录音或下载。';change('pending')}}
}
function discard(){
  if(state.value!=='pending')return
  const p=pending.value
  store.ask({title:'放弃本机原声？',body:'这段本机录音将被清除。若曾上传，服务器可能已有副本，请在已保存原声中刷新确认。',ok:'放弃本段',onOk:async()=>{
    if(!valid()||state.value!=='pending'||pending.value!==p)return
    change('stopping')
    try{
      if(localSaved.value)await drafts.remove(key,p.id)
      if(valid()&&pending.value===p){clearPending();change('idle');consent.value=false;error.value=''}
    }catch(e){if(valid()){error.value='本机原声清理失败，已保留原声，请重试。';change('pending')}}
  }})
}
async function load(more){
  if(!valid()||loading.value)return
  const n=more?page.value+1:1,s=++seq
  loading.value=true;listError.value=''
  try{const data=await getRealClient().listInterviewAudio(familyId,{page:n});if(!valid()||seq!==s)return
    items.value=more?[...new Map([...items.value,...data.items].map(i=>[i.id,i])).values()]:data.items
    total.value=data.pagination?.total??items.value.length;page.value=n
  }catch(e){if(valid()&&seq===s)listError.value=e.message||'原声列表读取失败'}
  finally{if(valid()&&seq===s)loading.value=false}
}
watch(()=>[store.draftScope,store.realIdentity?.account?.username],()=>{if(!valid()){release();clearPending();items.value=[];change('idle')}})
onMounted(()=>{if(!props.readOnly)void recover();if(props.library)load(false)})
onUnmounted(()=>{disposed=true;release();clearPending();emit('active',false)})
</script>

