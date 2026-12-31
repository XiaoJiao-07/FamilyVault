<template>
  <section class="card" style="margin:16px 0">
    <h3 v-if="!readOnly">真实原声录制</h3>
    <template v-if="!readOnly">
    <p class="sub">请先取得受访者同意。原声保存后属于当前家庭，家庭成员可访问媒体。保存原声时不会自动调用语音识别；如需机器转写，可保存后单独授权，也可手动填写受访者原话。</p>
    <label class="row"><input v-model="consent" type="checkbox" :disabled="state!=='idle'"/> 受访者同意录音并在本家庭共享</label>
    <div class="row" style="flex-wrap:wrap;justify-content:center;margin:12px 0">
      <button v-if="state==='idle'" class="rec" :disabled="!consent || !scope" aria-label="开始真实录音" @click="start"><Icon name="mic" :size="36"/></button>
      <button v-if="state==='recording'" class="rec on" aria-label="暂停录音" @click="pause"><Icon name="pause" :size="36"/></button>
      <button v-if="state==='paused'" class="rec" aria-label="继续录音" @click="resume"><Icon name="mic" :size="36"/></button>
      <button v-if="state==='recording'||state==='paused'" class="btn" @click="stop">停止录音</button>
      <span v-if="state==='requesting'">等待麦克风授权…</span>
      <span v-if="state==='recording'||state==='paused'">{{seconds}} 秒 · 每段最多 2 分钟</span>
    </div>
    <p v-if="error" class="sub" role="alert">{{error}}</p>
    <div v-if="pending">
      <p class="sub">录音暂在本页内存，尚未保存到服务器。请先保存或下载原声，避免关闭页面后丢失。</p>
      <audio :src="previewUrl" controls preload="metadata" style="width:100%"/>
      <div class="row" style="flex-wrap:wrap">
        <button class="btn" :disabled="state==='saving'" @click="save">{{state==='saving'?'保存中…':'保存原声到家庭'}}</button>
        <a class="btn ghost" :href="previewUrl" :download="pending.file.name">下载原声</a>
        <button class="btn ghost" :disabled="state==='saving'" @click="discard">放弃本段</button>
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
const props=defineProps({library:{type:Boolean,default:false},readOnly:{type:Boolean,default:false}})
const emit=defineEmits(['active','saved'])
const store=useStore(),scope=store.draftScope,familyId=store.realIdentity?.family?.id
const state=ref('idle'),consent=ref(false),seconds=ref(0),error=ref('')
const pending=shallowRef(null),previewUrl=ref('')
const items=ref([]),page=ref(0),total=ref(0),loading=ref(false),listError=ref('')
let recorder=null,ticker=null,disposed=false,seq=0
const valid=()=>!disposed&&scope&&scope===store.draftScope
function change(s){state.value=s;emit('active',s!=='idle')}
function clearPending(){if(previewUrl.value)URL.revokeObjectURL(previewUrl.value);previewUrl.value='';pending.value=null}
function release(){clearInterval(ticker);ticker=null;recorder?.dispose();recorder=null}
async function start(){
  if(!valid()||!consent.value||state.value!=='idle')return
  if(!globalThis.crypto?.randomUUID){error.value='录音需要安全环境 HTTPS 或 localhost';return}
  error.value='';seconds.value=0;change('requesting')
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
    pending.value={id,file,duration:Math.max(1,Math.round(result.durationMs/1000))}
    previewUrl.value=URL.createObjectURL(file)
    release();change('pending')
  }catch(e){if(valid()){release();change('idle');error.value=e.message||'未取得可保存的录音'}}
}
async function save(){
  if(!valid()||state.value!=='pending'||!pending.value||!consent.value)return
  const p=pending.value
  change('saving');error.value=''
  try{
    const data=await getRealClient().saveInterviewAudio(familyId,p.file,p.id,{consent:true})
    if(!valid()||pending.value!==p)return
    emit('saved',{mediaId:data.id,recordingId:p.id,filename:data.filename,duration:p.duration})
    clearPending();consent.value=false;change('idle')
    store.say('原声已保存到家庭服务器；尚未转写')
    if(props.library)await load(false)
  }catch(e){if(valid()){error.value=(e.message||'原声保存失败')+'。原声仍保留，可重试同一录音或下载。';change('pending')}}
}
function discard(){if(state.value!=='pending')return;store.ask({title:'放弃未保存的原声？',body:'这段本地录音将被清除。若之前上传结果未知，服务器可能已有副本，请在已保存原声中刷新确认。',ok:'放弃本段',onOk:()=>{if(valid()&&state.value==='pending'){clearPending();change('idle');consent.value=false}}})}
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
watch(()=>store.draftScope,()=>{if(!valid()){release();clearPending();items.value=[];change('idle')}})
onMounted(()=>{if(props.library)load(false)})
onUnmounted(()=>{disposed=true;release();clearPending();emit('active',false)})
</script>
