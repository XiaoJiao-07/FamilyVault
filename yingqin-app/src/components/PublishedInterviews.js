import { ref, h, watch, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useStore } from '../store.js'
import { getRealClient } from '../services/realClient.js'

function usePublishedScope(){
  const store=useStore(),scope=store.draftScope
  const familyId=store.realIdentity?.family?.id,expectedAccountId=store.realIdentity?.account?.id
  let alive=true
  onUnmounted(()=>alive=false)
  return {valid:()=>alive&&!!scope&&scope===store.draftScope, familyId,expectedAccountId}
}
const btn=(label,onClick,disabled=false)=>h('button',{class:'btn ghost',onClick,disabled},label)
export const PublishedInterviewList={props:{history:Boolean},setup(props){
  const router=useRouter(),ctx=usePublishedScope()
  const items=ref([]),pagination=ref(null),loading=ref(false),error=ref('')
  let seq=0
  async function load(page=1){
    const n=++seq;loading.value=true;error.value='';items.value=[];pagination.value=null
    try{
      const result=await getRealClient().listPublishedInterviews(ctx.familyId,{page,expectedAccountId:ctx.expectedAccountId})
      if(ctx.valid()&&n===seq){items.value=result.items;pagination.value=result.pagination}
    }catch(e){if(ctx.valid()&&n===seq)error.value=e.message||'采访记录读取失败'}
    finally{if(ctx.valid()&&n===seq)loading.value=false}
  }
  void load()
  return ()=>h('section',null,[
    props.history?h('h3','已发布的家庭采访'):null,
    loading.value?h('p',{class:'sub'},'正在读取家庭采访…'):null,
    error.value?h('div',{class:'card',role:'alert'},[h('p',error.value),btn('重新加载',()=>load())]):null,
    !loading.value&&!error.value&&!items.value.length?h('div',{class:'empty'},'还没有已发布的采访故事。'):null,
    items.value.length?h('div',{class:props.history?'':'grid g3'},items.value.map(item=>h('button',{
      key:item.recordId,class:'card',style:'text-align:left;width:100%;margin-bottom:12px',onClick:()=>router.push('/stories/'+item.recordId+(props.history?'?from=interview':''))
    },[h('h3',item.title),h('p',{class:'sub'},item.personName+' · '+item.topic),h('p',{class:'muted'},String(item.createdAt).slice(0,10)+' · '+item.originalCount+' 段原声 · 家庭共享')]))):null,
    pagination.value?h('div',{class:'row',style:'flex-wrap:wrap'},[
      btn('上一页',()=>load(pagination.value.page-1),pagination.value.page<=1),
      h('span',{class:'sub'},'第 '+pagination.value.page+' 页 · '+pagination.value.total+' 条'),
      btn('下一页',()=>load(pagination.value.page+1),pagination.value.page*pagination.value.pageSize>=pagination.value.total)]):null
  ])
}}
const MediaReference={props:{filename:String,kind:String},setup(props){
  const ctx=usePublishedScope(),url=ref(''),error=ref(''),loading=ref(false)
  async function load(){
    loading.value=true;url.value='';error.value=''
    try{const result=await getRealClient().signInterviewMedia(ctx.familyId,props.filename,{expectedAccountId:ctx.expectedAccountId})
      if(ctx.valid())url.value=result
    }catch(e){if(ctx.valid())error.value=e.message||'文件读取失败'}
    finally{if(ctx.valid())loading.value=false}
  }
  function failed(){url.value='';error.value='文件不可播放或链接已过期，可尝试重新获取。'}
  return ()=>h('div',null,[
    url.value?props.kind==='audio'?h('audio',{controls:true,preload:'metadata',src:url.value,onError:failed,style:'width:100%;max-width:100%'})
      :h('img',{src:url.value,alt:'采访关联照片',onError:failed,style:'width:100%;border-radius:12px;object-fit:contain;max-height:320px'})
      :null,
    error.value?h('p',{role:'alert',class:'sub'},error.value):null,
    btn(loading.value?'正在获取…':url.value?'重新获取':props.kind==='audio'?'获取原声':'查看照片',load,loading.value)
  ])
}}
export const PublishedInterviewDetail={setup(){
  const route=useRoute(),router=useRouter(),ctx=usePublishedScope()
  const record=ref(null),loading=ref(false),error=ref('')
  let seq=0
  async function load(){
    const n=++seq,id=String(route.params.id);record.value=null;loading.value=true;error.value=''
    try{
      const r=await getRealClient().getPublishedInterview(ctx.familyId,id,{expectedAccountId:ctx.expectedAccountId})
      if(ctx.valid()&&n===seq)record.value=r
    }catch(e){if(ctx.valid()&&n===seq)error.value=e.message||'采访详情读取失败'}
    finally{if(ctx.valid()&&n===seq)loading.value=false}
  }
  watch(()=>route.params.id,load,{immediate:true})
  return ()=>h('article',{style:'max-width:820px;margin:0 auto'},[
    btn(route.query.from==='interview'?'← 采访历史':'← 家庭故事',()=>router.push(route.query.from==='interview'?'/ai/interview?history=1':'/stories')),
    loading.value?h('p',{class:'sub'},'正在读取家庭故事…'):null,
    error.value?h('div',{class:'card',role:'alert'},[h('p',error.value),btn('重新加载',load)]):null,
    record.value?h('div',[
      h('h1',{style:'margin-top:16px'},record.value.title),
      h('p',{class:'sub'},record.value.personName+' · '+record.value.topic+' · '+String(record.value.createdAt).slice(0,10)+' · 家庭共享'),
      h('p',{class:'sub'},'正文手动整理'),
      h('p',{style:'font-size:17px;line-height:1.9;white-space:pre-wrap;overflow-wrap:anywhere'},record.value.storyText||'本次未填写整理正文，可在下方查看问答与原声。'),
      record.value.photos.length?h('section',[
        h('h2','关联照片'),h('div',{class:'grid g2'},record.value.photos.map(p=>h(MediaReference,{key:p.mediaId,filename:p.filename,kind:'photo'})))]):null,
      h('h2','采访原始记录'),
      ...record.value.turns.map((t,i)=>h('div',{class:'card',key:i,style:'margin:12px 0;overflow-wrap:anywhere'},[
        h('b',t.role==='prompt'?(t.questionSource==='ai-suggested'?'AI 生成提问（记录标记）':'预设提问'):record.value.personName),
        t.text?h('p',{style:'white-space:pre-wrap'},t.text):null,
        t.mediaId?h(MediaReference,{key:t.mediaId,filename:t.filename,kind:'audio'}):null
      ]))
    ]):null
  ])
}}
