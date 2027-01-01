<script>
import { ref, computed, h, onMounted, onUnmounted, watch } from 'vue'; import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router'
import Icon from '../components/Icon.vue'; import SafeImg from '../components/SafeImg.vue'; import PhotoViewer from '../components/PhotoViewer.vue'
import { useStore, nid } from '../store.js'
import InterviewOriginal from '../components/InterviewOriginal.vue'
import { PublishedInterviewList } from '../components/PublishedInterviews.js'
import { acquireDeviceDraft, sameDeviceDraft, registerInterviewExitGuard } from '../lib/interviewDeviceDraft.js'
import { makePublication } from '../services/interviewPublication.js'
import { getRealClient } from '../services/realClient.js'
const field=(label,node)=>h('label',{class:'f'},[h('span',label),node])
const inp=(v,set,ph='',type='text')=>h('input',{class:'input',type,value:v,placeholder:ph,onInput:e=>set(e.target.value)})
const area=(v,set,rows=4,ph='')=>h('textarea',{class:'input',rows,value:v,placeholder:ph,onInput:e=>set(e.target.value)})
const sel=(v,set,opts)=>h('select',{class:'input',value:v,onChange:e=>set(e.target.value)},opts.map(([val,t])=>h('option',{key:val,value:val},t)))
const chipRow=(items,cur,set)=>h('div',null,items.map(t=>h('button',{key:t,class:'chip'+(cur===t?' on':''),onClick:()=>set(t)},t)))
function photoGrid(photos,selected,toggle){return h('div',{class:'grid g4'},photos.map(p=>h('button',{key:p.id,class:'photo',style:'text-align:left;outline:'+(selected.includes(p.id)?'3px solid var(--burgundy)':'none'),onClick:()=>toggle(p.id)},
 [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},(selected.includes(p.id)?'✓ ':'')+p.title)])))}
export const TOOLS=[
 ['interview','AI 采访','mic','陪长辈慢慢讲，把原声和故事一起留下来'],
 ['organize','AI 整理家庭故事','book','把零散记录整理成可读的故事'],
 ['search','AI 照片搜索','search','用一句话找照片：去年春节的全家福'],
 ['album','AI 智能相册','image','按人物、地点、时间自动归类'],
 ['memories','AI 智能回忆','spark','往年今日与年度回忆，自动生成示例'],
 ['yearbook','AI 年度回忆录','calendar','把一年的家庭记忆编成一册'],
 ['restore','AI 老照片修复','eye','褪色、划痕的老照片修复示例'],
 ['people','AI 人物与事件整理','users','识别照片里的人与重要事件'],
 ['qa','AI 家庭记忆问答','book','问问家里的事：爷爷哪年买的自行车？']]
export const AiCenterView={setup(){const router=useRouter(),store=useStore()
 const q=ref(''),input=ref(''),busy=ref(false),viewer=ref(-1),viewerPhotos=ref([]),sideOpen=ref(false)
 const activeId=ref(store.aiChats[0]?.id||'')
 const active=computed(()=>store.aiChats.find(c=>c.id===activeId.value)||store.aiChats[0])
 const filtered=computed(()=>store.aiChats.filter(c=>!q.value||c.title.includes(q.value)))
 const recent=computed(()=>filtered.value.filter(c=>c.group!=='history'))
 const history=computed(()=>filtered.value.filter(c=>c.group==='history'))
 function newChat(){const c=store.addAiChat({id:nid('chat'),title:'新对话',time:'刚刚',group:'recent',messages:[{who:'ai',text:'你好，我是 Yingqin AI。可以帮你找照片、整理故事、生成回忆（示例体验，只用本机体验数据）。'}]})
  activeId.value=c.id;sideOpen.value=false}
 function pick(c){activeId.value=c.id;sideOpen.value=false}
 function delChat(c){store.ask({title:'删除这段对话？',body:`「${c.title}」删除后不可恢复（体验模式）。`,ok:'删除',onOk:()=>{
  store.deleteAiChat(c.id);if(activeId.value===c.id)activeId.value=store.aiChats[0]?.id||'';store.say('对话已删除')}})}
 function reply(text){
  if(/采访|录音|讲故事/.test(text))return{text:'好，我们开始一次 AI 采访：选一位家人、一个主题，再配上老照片，我陪他慢慢讲。点下方「开始 AI 采访」进入完整流程（模拟）。',sources:['AI 采访 · 核心功能']}
  if(/照片|全家福|找/.test(text)){const words=text.split(/[\s，,、的]/).filter(w=>w.length>1)
   const hits=store.photos.filter(p=>words.some(w=>(p.title+p.place).includes(w))).slice(0,6)
   const list=hits.length?hits:store.photos.slice(0,3)
   return{text:`在本机体验相册里找到 ${list.length} 张相关照片（示例检索，未调用真实模型）。点照片可放大查看。`,photos:list.map(p=>p.id),sources:['共享相册',list.map(p=>p.date).join(' / ')]}}
  if(/回忆录|年度|回忆/.test(text))return{text:'已为你生成回忆示例：这一年的团圆、生日和旅行都在下面，点故事卡可以打开阅读。',photos:store.photos.slice(0,3).map(p=>p.id),storyId:store.stories[0]?.id,sources:['家庭故事','共享相册']}
  if(/整理|故事/.test(text)){const s=store.stories[0];return{text:`我把零散记录整理成了一篇故事草稿示例：《${s?.title||'家庭记忆'}》。点下方故事卡查看，也可以去「AI 整理」粘贴自己的记录。`,storyId:s?.id,sources:['家庭故事']}}
  if(/修复|老照片/.test(text))return{text:'老照片修复是示例体验：选一张老照片，我会给出提亮去黄的预览，修复效果为示例预览，不上传原图。',photos:[store.photos.find(p=>p.id==='p14')?.id].filter(Boolean),sources:['家庭档案 · 珍贵照片']}
  const m=store.members.find(x=>text.includes(x.name))
  if(m)return{text:`${m.name}（${m.relation}）：${m.bio} 相关照片在下面，点开可看。`,photos:store.photos.filter(p=>p.members.includes(m.id)).slice(0,3).map(p=>p.id),sources:['家庭成员','共享相册']}
  return{text:`收到「${text}」。这是示例体验：我只根据本机体验数据回答，不调用真实付费 AI。试试让我找照片、整理故事，或开始一次 AI 采访。`,sources:['体验模式 · 本机数据']}}
 function send(text){const t=(text||input.value).trim();if(!t||busy.value)return
  if(!active.value)newChat()
  const chat=active.value;input.value=''
  chat.messages.push({who:'me',text:t})
  if(chat.title==='新对话')chat.title=t.slice(0,18)
  chat.time='刚刚';chat.group='recent';store.save();busy.value=true
  setTimeout(()=>{busy.value=false;chat.messages.push({who:'ai',...reply(t)});store.save()},500)}
 function voice(){input.value='帮我找春节的全家福';store.say('语音输入为模拟：已填入示例问题，点发送即可')}
 const thread=c=>h('div',{key:c.id,class:'ai-thread-wrap'},[
  h('button',{class:'ai-thread'+(active.value&&c.id===active.value.id?' on':''),onClick:()=>pick(c)},
   [c.title,h('span',c.time+' · '+(c.messages[c.messages.length-1]?.text||'').slice(0,22))]),
  h('button',{class:'ai-thread-del','aria-label':'删除对话',onClick:()=>delChat(c)},h(Icon,{name:'trash',size:16}))])
 const quick=[['开始 AI 采访','/ai/interview'],['AI 整理故事','/ai/organize'],['搜照片','/ai/search'],['智能相册','/ai/album'],['生成回忆录','/ai/yearbook'],['老照片修复','/ai/restore']]
 return ()=>h('div',null,[h('div',{class:'between'},[h('div',null,[h('h1','Yingqin AI'),
   h('p',{class:'sub'},'帮家人记录、整理与传承。')]),
   h('button',{class:'btn ghost ai-side-toggle',onClick:()=>sideOpen.value=!sideOpen.value},'对话列表')]),
  store.settings.aiAssist===false?h('div',{class:'card',style:'margin-top:16px'},[h('h3','AI 功能已关闭'),
   h('p',{class:'sub'},'你已在设置中关闭 AI 功能。开启后才能使用采访与整理。'),
   h('button',{class:'btn',onClick:()=>router.push('/settings?tab=ai')},'去设置开启')])
  :h('div',{class:'ai-wrap'},[
   h('aside',{class:'ai-side'+(sideOpen.value?' open':'')},[
    h('button',{class:'btn',style:'width:100%;justify-content:center',onClick:newChat},[h(Icon,{name:'plus',size:18}),'新建对话']),
    h('div',{class:'ai-search'},[h(Icon,{name:'search',size:17}),
     h('input',{value:q.value,placeholder:'搜索对话',onInput:e=>q.value=e.target.value})]),
    h('h3','最近对话'),recent.value.length?recent.value.map(thread):h('p',{class:'muted'},'没有匹配的对话'),
    h('h3','历史对话'),history.value.length?history.value.map(thread):h('p',{class:'muted'},'暂无历史对话'),
    h('h3','采访'),h('button',{class:'ai-thread',onClick:()=>router.push('/ai/interview')},
     ['AI 采访',h('span','陪长辈慢慢讲 · 查看历史采访')])]),
   h('section',{class:'ai-main'},[
    h('div',{class:'chat'},active.value?active.value.messages.map((m,i)=>h('div',{key:i,class:'msg'+(m.who==='me'?' me':'')},[
     h('span',{class:'avatar'},m.who==='me'?store.user.initial:'AI'),
     h('div',{class:'bubble'},[h('p',{style:'margin:0'},m.text),
      (m.photos||[]).length?h('div',{class:'msg-photos'},m.photos.map(id=>store.photo(id)).filter(Boolean).map(p=>
       h('div',{key:p.id,class:'photo',onClick:()=>{viewerPhotos.value=m.photos.map(x=>store.photo(x)).filter(Boolean);viewer.value=viewerPhotos.value.findIndex(x=>x.id===p.id)}},
        [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)]))):null,
      m.storyId&&store.stories.find(s=>s.id===m.storyId)?h('button',{class:'story-result',onClick:()=>router.push('/stories/'+m.storyId)},
       [h(Icon,{name:'book',size:18}),'《'+store.stories.find(s=>s.id===m.storyId).title+'》查看故事']):null,
      (m.sources||[]).length?h('div',{class:'src'},m.sources.map(s=>h('span',{key:s},'来源：'+s))):null])]))
     :[h('div',{class:'empty'},'还没有对话，点「新建对话」开始。')]),
    busy.value?h('p',{class:'muted'},'Yingqin AI 思考中…（示例）'):null,
    h('div',{class:'ai-suggest'},quick.map(([t,to])=>h('button',{key:to,class:'chip',onClick:()=>router.push(to)},t))),
    h('div',{class:'ai-input'},[
     h('button',{class:'iconbtn','aria-label':'语音输入（模拟）',onClick:voice},h(Icon,{name:'mic',size:20})),
     h('input',{value:input.value,placeholder:'问问家里的事，或让我找一张照片…',onInput:e=>input.value=e.target.value,
      onKeydown:e=>e.key==='Enter'&&send()}),
     h('button',{class:'send','aria-label':'发送',disabled:busy.value,onClick:()=>send()},h(Icon,{name:'send',size:20}))])])]),
  viewer.value>=0&&viewerPhotos.value.length?h(PhotoViewer,{photos:viewerPhotos.value,index:viewer.value,onClose:()=>viewer.value=-1}):null])}}
export const AiToolView={setup(){const store=useStore(),route=useRoute(),router=useRouter()
 const input=ref(''),result=ref(''),busy=ref(false),viewer=ref(-1),hits=ref([]),pickId=ref(store.photos[0]?.id||''),savedId=ref('')
 const tool=computed(()=>TOOLS.find(t=>t[0]===route.params.tool)||TOOLS[1])
 const placeholders={search:'例如：爷爷 / 春节 / 老宅',qa:'例如：爷爷哪年买的自行车？',organize:'粘贴零散记录，AI 会整理成故事草稿',album:'输入人物或地点，例如：奶奶',memories:'输入年份或月份，例如：2025',yearbook:'输入年份，例如：2026',restore:'选择下方一张老照片',people:'输入家人名字，例如：陈国强'}
 function matchPhotos(q){const words=q.split(/[\s，,、]+/).filter(Boolean)
  return store.photos.filter(p=>{const names=p.members.map(id=>store.member(id)?.name||'').join('')
   return words.some(w=>(p.title+p.place+p.date+names).includes(w))})}
 function run(){busy.value=true;result.value='';hits.value=[];savedId.value=''
  setTimeout(()=>{busy.value=false;const q=(input.value||'').trim(),id=tool.value[0]
   if(id==='search'){hits.value=q?matchPhotos(q):store.photos.slice(0,4)
    result.value=hits.value.length?`按「${q||'全部'}」在本机体验相册里找到 ${hits.value.length} 张相关照片（示例检索，未调用真实模型）。点照片可打开查看器。`:`没有找到与「${q}」相关的照片，换个家人名字、地点或年份试试。`}
   else if(id==='qa'){const s=store.stories.find(x=>q&&(x.title+x.body).includes(q.replace(/[？?]/g,'').slice(0,4)))||store.stories.find(x=>/自行车/.test(q)&&/自行车/.test(x.body))||store.stories[0]
    result.value=s?`根据家庭故事《${s.title}》（${s.author}，${s.date}）：${s.body.slice(0,120)}…（示例回答，只引用本机故事，不编造未记录的内容）`:'家庭故事里还没有相关记录，先去采访家人吧。'
    if(s)hits.value=[store.photo(s.cover)].filter(Boolean)}
   else if(id==='organize'){const raw=q||store.stories.map(s=>s.body).join('\n')
    if(!raw.trim()){result.value='还没有可整理的记录：粘贴一段零散记录，或先通过 AI 采访留下故事。';busy.value=false;return}
    const lines=raw.split(/\n|。/).map(x=>x.trim()).filter(Boolean)
    result.value=`整理草稿（示例）：\n标题建议：《${lines[0]?.slice(0,14)||'一段家庭记忆'}》\n正文：${lines.join('。')}。\n共整理 ${lines.length} 句，可保存为家庭故事后继续编辑。`}
   else if(id==='album'){hits.value=q?matchPhotos(q):store.photos.slice(0,6)
    const byPlace={};hits.value.forEach(p=>{(byPlace[p.place]=byPlace[p.place]||[]).push(p.title)})
    result.value=`智能相册示例：按地点归为 ${Object.keys(byPlace).length} 组——`+Object.entries(byPlace).map(([k,v])=>`${k}（${v.length} 张：${v.join('、')}）`).join('；')+'。'}
   else if(id==='memories'){hits.value=store.photos.filter(p=>!q||p.date.startsWith(q)).slice(0,6)
    result.value=hits.value.length?`为你挑出 ${hits.value.length} 张${q?' '+q+' 年的':''}回忆照片：${hits.value.map(p=>p.title+'（'+p.date+'）').join('、')}。（示例生成）`:`${q} 年还没有照片记录。`}
   else if(id==='yearbook'){const y=q||'2026';const ps=store.photos.filter(p=>p.date.startsWith(y)),ss=store.stories.filter(s=>s.date.startsWith(y))
    hits.value=ps.slice(0,6);result.value=`《${store.family.name} ${y} 年度回忆录》示例大纲：这一年留下 ${ps.length} 张照片、${ss.length} 篇故事。章节：${ps.map(p=>p.title).join('、')||'暂无照片'}。`}
   else if(id==='restore'){const p=store.photo(pickId.value);hits.value=p?[p]:[]
    result.value=p?`已对《${p.title}》（${p.date}）生成修复示例：下方左侧为原图、右侧为提亮去黄后的预览效果。当前为示例预览，不上传照片。`:'请先选择一张照片。'}
   else if(id==='people'){const m=store.members.find(x=>q&&x.name.includes(q))||store.members[0]
    if(!m){hits.value=[];result.value='还没有家人，先在「我的家人」添加成员，再来整理人物与事件。'}
    else{hits.value=store.photos.filter(p=>(p.members||[]).includes(m.id))
    result.value=`人物整理示例：${m.name}（${m.relation}）出现在 ${hits.value.length} 张照片中：${hits.value.map(p=>p.title).join('、')||'暂无'}。相关故事 ${store.stories.filter(s=>(s.members||[]).includes(m.id)).length} 篇。`}}
   else result.value=`「${tool.value[1]}」示例结果已按输入「${q||'默认'}」生成。结果只来自你授权的家庭数据。`
  },600)}
 function saveOrganized(){const body=result.value.replace(/^整理草稿（示例）：\n标题建议：《[^》]*》\n正文：/,'').replace(/\n共整理.*$/,'')
  const s=store.addStory({id:nid('s'),title:'AI 整理草稿 · '+new Date().toISOString().slice(0,10),author:store.user.name,date:new Date().toISOString().slice(0,10),cover:hits.value[0]?.id||store.photos[0]?.id,body,members:[],fav:false,comments:[]})
  savedId.value=s.id;store.say('已保存到家庭故事')}
 return ()=>h('div',null,[h('button',{class:'btn ghost',onClick:()=>router.push('/ai')},'← AI 功能中心'),
  h('h1',{style:'margin-top:14px'},tool.value[1]),h('span',{class:'chip on'},'示例体验'),
  h('p',{class:'sub'},tool.value[3]+'。当前为示例体验，不调用真实付费 AI，不上传家庭数据，结果与你的输入和本机体验数据相关。'),
  h('div',{class:'card',style:'margin-top:18px'},[
   tool.value[0]==='restore'?field('选择要修复的老照片',sel(pickId.value,v=>pickId.value=v,store.photos.map(p=>[p.id,p.title+' · '+p.date]))):null,
   field('想让 AI 做什么？',tool.value[0]==='organize'?area(input.value,v=>input.value=v,5,placeholders[tool.value[0]]):inp(input.value,v=>input.value=v,placeholders[tool.value[0]]||'')),
   h('div',{class:'row'},[h('button',{class:'btn',disabled:busy.value,onClick:run},busy.value?'AI 思考中…':'开始（示例）'),
    tool.value[0]==='search'?h('button',{class:'btn ghost',onClick:()=>{input.value='爷爷 春节';run()}},'试试：爷爷 春节'):null]),
   result.value?h('div',null,[h('p',{style:'margin-top:16px;white-space:pre-line'},result.value),
    tool.value[0]==='restore'&&hits.value[0]?h('div',{class:'grid g2'},[
     h('div',{class:'photo',onClick:()=>viewer.value=0},[h(SafeImg,{src:hits.value[0].src,alt:hits.value[0].title}),h('div',{class:'cap'},'原图')]),
     h('div',{class:'photo',onClick:()=>viewer.value=0},[h(SafeImg,{src:hits.value[0].src,alt:hits.value[0].title,style:'filter:brightness(1.18) contrast(1.12) saturate(1.15) sepia(.12)'}),h('div',{class:'cap'},'修复预览（示例滤镜）')])])
    :hits.value.length?h('div',{class:'grid g3'},hits.value.map((p,i)=>h('div',{key:p.id,class:'photo',onClick:()=>viewer.value=i},
      [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title+' · '+p.place)]))):null,
    h('div',{class:'row',style:'margin-top:14px;flex-wrap:wrap'},[
     tool.value[0]==='organize'&&!savedId.value?h('button',{class:'btn soft',onClick:saveOrganized},'保存为家庭故事'):null,
     savedId.value?h('button',{class:'btn soft',onClick:()=>router.push('/stories/'+savedId.value)},'查看已保存的故事'):null,
     h('button',{class:'btn ghost',onClick:()=>router.push('/photos')},'去相册定位查看'),
     h('button',{class:'btn ghost',onClick:()=>router.push('/ai/interview')},'发起 AI 采访')])]):null]),
  viewer.value>=0&&hits.value.length?h(PhotoViewer,{photos:hits.value,index:viewer.value,onClose:()=>viewer.value=-1}):null])}}
export const InterviewView={setup(){const store=useStore(),route=useRoute(),router=useRouter()
 const real=store.mode==='real'
 const recordingActive=ref(false),playingUrl=ref(''),asrBusy=ref(''),followBusy=ref(false),followError=ref('')
 let playbackSeq=0
 const openedScope=real?store.draftScope:null
 const openedUsername=real?store.realIdentity?.account?.username:null
 const staleDraftScope=()=>store.mode==='real'&&(!openedScope||openedScope!==store.draftScope||openedUsername!==store.realIdentity?.account?.username)
 const deviceEnabled=ref(false),deviceState=ref(real?'loading':'ready'),deviceError=ref('')
 let deviceLease=null,unregisterExit=()=>{}
 function writeDraft(d){
  if(!real)return store.setInterviewDraft(d)
  if(staleDraftScope()||deviceState.value!=='ready')return false
  if(!deviceEnabled.value)return store.setInterviewDraft(d,openedScope)
  if(!deviceLease||deviceLease.sessionOnly)return false
  try{
   // When deleting, remove any old session copy first; never resurrect an old submission.
   if(d==null){
    if(!store.setInterviewDraft(null,openedScope))return false
    deviceLease.clear()
   }else{
    deviceLease.write(d)
    // Keep only the durable source of truth, not a divergent session mirror.
    if(!store.setInterviewDraft(null,openedScope))return false
   }
   deviceError.value='';return true
  }catch(e){deviceError.value=e?.message||'本机采访草稿保存失败';return false}
 }
 const topics=['年轻时的工作','童年的家','第一次远行','结婚那一年','最难忘的一顿饭','老房子的故事']
 const defaultOutline=['那时候，您每天的生活是什么样的？','有没有一件小事，到现在还记得很清楚？','当时身边最重要的人是谁？','如果能对年轻时的自己说一句话，您会说什么？']
 const step=ref(route.query.history==='1'?'history':'choose'),memberId=ref(store.member(route.query.member)?route.query.member:(store.members.find(m=>m.kind!=='deceased')?.id||'')),topic=ref('年轻时的工作'),customTopic=ref('')
 const showCustomMember=ref(false),cm=ref({name:'',relation:'',bio:''})
 const photoIds=ref(route.query.photo&&store.photo(route.query.photo)?[route.query.photo]:[]),mode=ref('outline'),outline=ref([...defaultOutline]),newQ=ref('')
 const turns=ref([]),draftText=ref(''),savedStory=ref(null),viewer=ref(-1)
 const recState=ref('idle'),seconds=ref(0),timer=ref(null),rerecIdx=ref(-1),playingIdx=ref(-1)
 const failSim=ref(false),failedOnce=ref(false),organizeError=ref(''),busy=ref(false),draftSaveFailed=ref(false)
 let disposed=false,organizeTimer=null
 const orgTitle=ref(''),orgBody=ref(''),expanded=ref('')
 const publication=ref(null),publishing=ref(false),publishError=ref(''),shareConsent=ref(false)
 const pendingDraft=ref(store.interviewDraft&&((store.interviewDraft.turns||[]).length||store.interviewDraft.orgTitle||store.interviewDraft.orgBody||store.interviewDraft.draftText||store.interviewDraft.publication)?store.interviewDraft:null)
 const member=computed(()=>store.member(memberId.value)||{name:'家人',relation:''})
 const selPhotos=computed(()=>photoIds.value.map(id=>store.photo(id)).filter(Boolean))
 // 返回真实保存结果：存储失败不得对外提示成功，也不得自动退出或清除编辑内容
 const manualBody=ref(false)
 function appendAnswer(text){
  if(!real||publication.value||!manualBody.value||!text||orgBody.value.includes(text))return
  shareConsent.value=false
  orgBody.value+=(orgBody.value&&!orgBody.value.endsWith('\n')?'\n':'')+text
 }
 const photoUndo=ref([])
 watch([step,publication],()=>{photoUndo.value=[]},{flush:'sync'})
 function changeReviewPhotos(index){
  if(!real||publication.value||step.value!=='organize')return
  if(index===-1){
   if(!photoUndo.value.length)return
   photoIds.value=photoUndo.value.pop()
  }else{
   if(index<0||index>=photoIds.value.length)return
   photoUndo.value.push([...photoIds.value])
   photoIds.value=photoIds.value.filter((_,i)=>i!==index)
  }
  shareConsent.value=false
 }
 function reviewSharedTurns(){
  if(!real||publication.value)return null
  const entries=turns.value.filter(t=>(t.text||'').trim()||t.audio)
  const responses=entries.filter(t=>t.who==='family').length
  const audioCount=entries.filter(t=>t.audio).length
  return h('details',{class:'sub',style:'margin:12px 0'},[
   h('summary',{style:'cursor:pointer'},`核对将分享的原始问答（${responses} 条回答、${audioCount} 段原声、${photoIds.value.length} 张照片）`),
   ...photoIds.value.map((id,i)=>{
    const photo=store.photo(id)
    const label=i===0?'封面':`照片 ${i+1}`
    return h('div',{key:id,class:'row',style:'flex-wrap:wrap'},[
     !photo?h('p',{role:'status'},label+'暂未加载，提交时仍会关联这张照片。'):h('button',{type:'button',class:'btn ghost',style:'margin:4px;max-width:100%;white-space:normal;overflow-wrap:anywhere',
     onClick:()=>{viewer.value=selPhotos.value.findIndex(p=>p.id===id)}
    },label+' · '+(photo.title||'未命名照片')),
     h('button',{type:'button',class:'btn ghost','aria-label':'从本次采访移除'+label,onClick:()=>changeReviewPhotos(i)},'移除')
    ])
   }),
   photoUndo.value.length?h('div',{class:'row',style:'flex-wrap:wrap'},[
    h('span',{role:'status'},'已从本次采访移除，相册原图保留。'),
    h('button',{type:'button',class:'btn ghost',onClick:()=>changeReviewPhotos(-1)},'撤销移除')
   ]):null,
   h('p','修改故事正文不会修改原始问答。如需调整回答，请点“继续采访”。'),
   h('ol',{style:'padding-left:1.5em'},entries.map((t,i)=>h('li',{key:i,style:'margin:8px 0'},[
    h('strong',t.who==='ai'?'提问':t.audio?'回答（含原声）':'回答'),
    h('div',{style:'white-space:pre-wrap;overflow-wrap:anywhere'},(t.text||'').trim()||'仅原声，无文字')
   ])))
  ])
 }
 function answerPicker(){
  if(!real||!manualBody.value||publication.value)return null
  const answers=turns.value.filter(t=>t.who==='family').map(t=>(t.text||'').trim()).filter(Boolean)
  if(!answers.length)return null
  return h('details',{class:'sub'},[
   h('summary','从原始问答选取回答'),
   ...answers.map((text,i)=>h('div',{key:i},[
    h('p',{style:'white-space:pre-wrap;overflow-wrap:anywhere'},text),
    h('button',{type:'button',class:'btn ghost',disabled:orgBody.value.includes(text),onClick:()=>appendAnswer(text)},orgBody.value.includes(text)?'正文已包含':'追加到正文')
   ]))
  ])
 }
 function snapshotDraft(){return {memberId:memberId.value,topic:topic.value,customTopic:customTopic.value,photoIds:[...photoIds.value],mode:mode.value,outline:[...outline.value],turns:JSON.parse(JSON.stringify(turns.value)),step:step.value,orgTitle:orgTitle.value,orgBody:orgBody.value,manualBody:manualBody.value,draftText:draftText.value,...(real?{publication:publication.value}:{}),recording:recState.value==='idle'?null:{state:recState.value==='recording'?'paused':recState.value,seconds:seconds.value,rerecIdx:rerecIdx.value},updatedAt:new Date().toISOString()}}
 function persistDraft(){
  if(disposed||staleDraftScope()||(real&&deviceState.value!=='ready'))return false
  if(pendingDraft.value||step.value==='done'||step.value==='history')return true
  if(!turns.value.length&&!orgTitle.value&&!orgBody.value&&!draftText.value.trim()&&!publication.value)return true // 无内容不落草稿（放弃后不复活）
  const d=snapshotDraft()
  try{
   let ok
   if(store.setInterviewDraft)ok=writeDraft(d)!==false
   else{store.interviewDraft=d;ok=store.save()!==false}
   draftSaveFailed.value=!ok;return ok
  }catch(e){draftSaveFailed.value=true;return false}
 }
 watch([memberId,topic,customTopic,photoIds,mode,outline,turns,step,orgTitle,orgBody,draftText],persistDraft,{deep:true})
 function restoreDraft(){const d=pendingDraft.value;if(!d||(real&&deviceState.value!=='ready'))return
  if(real&&!store.member(d.memberId)&&!d.publication)return store.say('原采访对象已不可用，请先恢复该人物资料；未改动草稿')
  memberId.value=real?d.memberId:(store.member(d.memberId)?d.memberId:(store.members.find(m=>m.kind!=='deceased')?.id||''));topic.value=d.topic||topic.value;photoIds.value=real?[...(d.photoIds||[])]:(d.photoIds||[]).filter(id=>store.photo(id))
  mode.value=real?'outline':(d.mode||'outline');outline.value=d.outline?.length?d.outline:[...defaultOutline];turns.value=d.turns||[]
  customTopic.value=d.customTopic||'';orgTitle.value=d.orgTitle||'';orgBody.value=d.orgBody||'';draftText.value=d.draftText||''
  manualBody.value=real&&(d.manualBody===true||(d.manualBody==null&&!!d.orgBody))
  publication.value=real?d.publication||null:null;shareConsent.value=!!publication.value
  step.value=publication.value?'organize':['choose','talk','organize'].includes(d.step)?d.step:(turns.value.length?'talk':'choose')
  if(!real&&d.recording&&d.recording.state!=='idle'){recState.value=d.recording.state==='recording'?'paused':d.recording.state;seconds.value=Number(d.recording.seconds)||0;rerecIdx.value=Number.isInteger(d.recording.rerecIdx)?d.recording.rerecIdx:-1;startTimer()}
  pendingDraft.value=null;const ok=persistDraft();store.say(ok?(step.value==='organize'?'草稿已恢复到整理页面，未保存的编辑都在':'草稿已恢复'):'草稿已恢复到页面，但本次保存失败，请重试')}
 function discardDraft(){
  if(real&&pendingDraft.value?.publication)return store.say('请先恢复并确认已提交采访的保存结果')
  try{
   const ok=store.setInterviewDraft?writeDraft(null)!==false:(store.interviewDraft=null,store.save()!==false)
   if(!ok){store.say('草稿清除失败，已保留当前内容，请重试');return}
   pendingDraft.value=null;store.say('草稿已丢弃')
  }catch(e){store.say('草稿清除失败，已保留当前内容，请重试')}
 }
 function addCustomMember(){if(real)return store.say('请先在我的家人中添加真实采访对象');if(!cm.value.name.trim())return store.say('请填写采访对象姓名')
  const m={id:nid('m'),name:cm.value.name.trim(),relation:cm.value.relation.trim()||'家人',bio:cm.value.bio.trim(),gen:2,role:'家人',kind:'relative',birth:'',partner:null,parents:[]}
  if(store.addMember)store.addMember(m);else{store.members.push(m);store.save()}
  memberId.value=m.id;showCustomMember.value=false;cm.value={name:'',relation:'',bio:''};store.say('采访对象已添加并选中')}
 function togglePhoto(id){photoIds.value=photoIds.value.includes(id)?photoIds.value.filter(x=>x!==id):[...photoIds.value,id]}
 function nextQuestion(){const asked=turns.value.filter(t=>t.who==='ai'&&t.questionSource!=='ai-suggested').length
  if(real||mode.value==='outline')return outline.value[Math.min(asked,outline.value.length-1)]||'还有什么想补充的吗？'
  const last=[...turns.value].reverse().find(t=>t.who==='family')
  if(last&&/自行车|骑/.test(last.text))return '那辆自行车后来去了哪里？您还记得它陪您去过最远的地方吗？'
  if(last&&/供销社|工作|上班/.test(last.text))return '在供销社那几年，哪位同事或顾客让您印象最深？'
  if(last&&/吃|饭|饺子/.test(last.text))return '那顿饭是谁做的？现在家里还会做这道菜吗？'
  return ['您刚才提到的这件事，当时家里其他人是什么反应？','这件事对您后来的生活有什么影响？','如果把这段经历讲给小辈听，您最想让他们记住什么？'][asked%3]}
 function start(){if(real&&deviceState.value!=='ready')return;if(real&&publication.value)return store.say('请先恢复并确认上次提交结果');if(pendingDraft.value)return store.say('请先恢复或丢弃已有草稿');if(!store.member(memberId.value))return store.say('请先选择采访对象')
  if(real)mode.value='outline'
  if(customTopic.value.trim())topic.value=customTopic.value.trim()
  step.value='talk'
  if(!turns.value.length)manualBody.value=false
  if(!turns.value.length)turns.value=[{who:'ai',text:`${member.value.name}，我们聊聊「${topic.value}」吧。${mode.value==='outline'?outline.value[0]:'先从您最想讲的一件小事开始，好吗？'}`}]
  persistDraft()}
 function startTimer(){clearInterval(timer.value);timer.value=setInterval(()=>{if(recState.value==='recording')seconds.value++},1000)}
 function startRec(idx=-1){if(real)return;rerecIdx.value=idx;recState.value='recording';seconds.value=0;startTimer()}
 function pauseRec(){if(recState.value==='recording')recState.value='paused'}
 function resumeRec(){if(recState.value==='paused')recState.value='recording'}
 function cancelRec(){recState.value='idle';seconds.value=0;rerecIdx.value=-1;clearInterval(timer.value)}
 function stopRec(){const dur=Math.max(seconds.value,1);const targetIdx=rerecIdx.value;cancelRec()
  const text=`（模拟录音转写 · ${dur} 秒）那时候天不亮就起床，骑着自行车去供销社，老街上全是熟人，见面都要打招呼。关于「${topic.value}」，我印象最深的就是这些。`
  if(targetIdx>=0&&turns.value[targetIdx]){turns.value[targetIdx]={...turns.value[targetIdx],text,audio:true,duration:dur};store.say('已重新录制并转写')}
  else{turns.value.push({who:'family',text,audio:true,duration:dur});turns.value.push({who:'ai',text:'讲得真好。'+nextQuestion()})}
  persistDraft()}
 function sendText(){if(recordingActive.value)return store.say('请先处理当前原声');if(!draftText.value.trim())return
  turns.value.push({who:'family',text:draftText.value.trim()});draftText.value=''
  if(!real)turns.value.push({who:'ai',text:'记下来了。'+nextQuestion()});persistDraft()}
 function askFollow(){if(followBusy.value||recordingActive.value)return;turns.value.push({who:'ai',text:nextQuestion()});persistDraft()}
 function followContext(){
  const last=turns.value.at(-1)
  if(store.settings.aiAssist===false||last?.who!=='family'||typeof last.text!=='string'||!last.text.trim())return null
  // The opening greeting includes the member name, including in restored drafts.
  const history=turns.value.slice(-12)
  if(turns.value.length<=12&&history[0]?.who==='ai')history[0]={who:'ai',text:outline.value[0]}
  const rows=history.filter(t=>['ai','family'].includes(t.who)&&typeof t.text==='string'&&t.text.trim()).map(t=>({role:t.who==='ai'?'prompt':'response',text:t.text.trim().slice(0,1000)}))
  if(rows.at(-1)?.role!=='response')return null
  return {topic:topic.value.slice(0,200),turns:rows.slice(-12)}
 }
 let followEpoch=0
 function invalidateFollowup(){followEpoch++;followBusy.value=false;followError.value=''}
 function requestFollowup(){
  if(!real||disposed||staleDraftScope()||step.value!=='talk'||recordingActive.value||asrBusy.value||busy.value||followBusy.value||draftText.value.trim())return
  const context=followContext()
  if(!context)return store.say('请先记录并核对一条家人回答，再生成追问')
  const epoch=followEpoch,fingerprint=JSON.stringify(context),draftFingerprint=JSON.stringify(turns.value)
  const current=()=>epoch===followEpoch&&!busy.value&&!disposed&&!staleDraftScope()&&step.value==='talk'&&!recordingActive.value&&!draftText.value.trim()&&JSON.stringify(followContext())===fingerprint&&JSON.stringify(turns.value)===draftFingerprint
  store.ask({title:'授权 AI 生成下一道问题？',body:'确认受访者同意将当前主题和最近最多12条已填写问答（每条前1000字）发给服务器配置的语言模型服务（可能由第三方运营）。不发送原声文件、照片或人物档案。请勿提交不愿对外处理的私人文字。模型可能误解方言，生成问题仅供参考。',ok:'同意并生成追问',onOk:async()=>{
   if(!current()||followBusy.value||asrBusy.value||busy.value)return
   followBusy.value=true;followError.value=''
   try{
    const identity=store.realIdentity
    const result=await getRealClient().generateInterviewFollowup(identity.family.id,{...context,consent:true,expectedAccountId:identity.account.id})
    if(!current())return
    turns.value.push({who:'ai',text:result.text,questionSource:'ai-suggested'})
    if(!persistDraft())store.say('AI 问题已生成，但草稿保存未确认，请重试')
   }catch(e){if(current())followError.value=e?.message||'AI 追问失败，可继续预设问题'}
   finally{if(!disposed&&epoch===followEpoch)followBusy.value=false}
  }})
 }
 async function playTurn(i){
  if(real){
   if(playingIdx.value===i){playbackSeq++;playingIdx.value=-1;playingUrl.value='';return}
   const id=turns.value[i]?.recordingId;if(!id)return store.say('这段旧模拟录音没有真实原声')
   const seq=++playbackSeq;playingUrl.value='';playingIdx.value=i
   try{const result=await getRealClient().listInterviewAudio(store.realIdentity.family.id,{recordingId:id});if(disposed||staleDraftScope()||seq!==playbackSeq)return;const item=result.items.find(x=>x.recordingId===id);if(!item)throw Error('原声不存在或无权访问');playingUrl.value=item.url}
   catch(e){if(!disposed&&!staleDraftScope()&&seq===playbackSeq){playingIdx.value=-1;store.say(e.message||'原声读取失败')}}return
  }
  playingIdx.value=playingIdx.value===i?-1:i
  if(playingIdx.value===i)setTimeout(()=>{if(playingIdx.value===i)playingIdx.value=-1},3000)}
 function requestTranscript(t){
  if(!real||!t.audio||!t.recordingId||!t.mediaId||asrBusy.value||recordingActive.value||busy.value||step.value!=='talk'||staleDraftScope())return
  const id=t.recordingId,mediaId=t.mediaId
  store.ask({title:'授权本段原声语音识别？',body:'确认受访者同意将本段已保存的录音发送给服务器配置的语音识别服务（可能由第三方运营）。识别文字仅供核对，可能存在方言误识别；不会自动覆盖手写内容或修改原声。',ok:'同意并转写',onOk:async()=>{
   if(disposed||staleDraftScope()||asrBusy.value||recordingActive.value||busy.value||step.value!=='talk'||!turns.value.includes(t)||t.recordingId!==id||t.mediaId!==mediaId)return
   asrBusy.value=id
   try{
    const identity=store.realIdentity
    const result=await getRealClient().transcribeInterviewAudio(identity.family.id,mediaId,id,{consent:true,expectedAccountId:identity.account.id})
    if(disposed||staleDraftScope()||!turns.value.includes(t))return
    t.asrCandidate=result.text;t.asrProvider=result.provider;t.asrStatus=result.status
    if(!persistDraft())store.say('识别结果暂存在当前页面，草稿保存失败，请及时复制')
    else store.say(result.status==='empty'?'没有识别到清晰文字，原声已保留':'转写完成，请核对后采用')
   }catch(error){if(!disposed&&!staleDraftScope()&&turns.value.includes(t))store.say(error?.message||'转写失败，原声已保留')}
   finally{if(!disposed)asrBusy.value=''}
  }})
 }
 function applyTranscript(t){
  if(!real||staleDraftScope()||asrBusy.value||busy.value||step.value!=='talk'||!turns.value.includes(t)||!t.asrCandidate||String(t.text||'').trim())return
  t.text=t.asrCandidate
  if(!persistDraft())store.say('文字已填入，草稿保存失败，请重试')
 }
 function finish(){if(asrBusy.value)return store.say('请等待本段语音转写完成');if(real&&draftText.value.trim())return store.say('还有未发送的回答，请先发送后再结束采访');if(recordingActive.value)return store.say('请先保存或放弃当前原声');if(busy.value)return;invalidateFollowup();cancelRec();busy.value=true;organizeError.value=''
  organizeTimer=setTimeout(()=>{if(disposed||staleDraftScope())return;busy.value=false
   if(failSim.value&&!failedOnce.value){failedOnce.value=true;organizeError.value='整理失败（模拟）：网络中断，草稿已保留在本机。可以重试，内容不会丢失。';step.value='organize';if(!persistDraft())store.say('草稿保存失败，已保留当前编辑内容，请重试');return}
   if(!real||!orgTitle.value.trim())orgTitle.value=`${member.value.name}讲${topic.value}`
   if(!real||!manualBody.value)orgBody.value=turns.value.filter(t=>t.who==='family').map(t=>(real?t.text:t.text.replace(/^（模拟录音转写[^）]*）/,''))).filter(t=>t.trim()).join('\n')||(real?'':'这次采访还没有回答内容。')
   step.value='organize';if(!persistDraft())store.say('草稿保存失败，已保留当前编辑内容，请重试')},600)}
 function retryOrganize(){organizeError.value='';finish()}
 const storyCandidate=ref(''),storyBusy=ref(false),storyError=ref(''),storyUndo=ref(null)
 let storyEpoch=0
 function resetStoryPreview(){
  storyEpoch++;storyBusy.value=false;storyCandidate.value='';storyError.value='';storyUndo.value=null
 }
 watch([orgBody,step,publication,()=>store.settings.aiAssist],resetStoryPreview,{flush:'sync'})
 function canDraftStory(){
  return real&&!disposed&&!staleDraftScope()&&step.value==='organize'&&!publication.value&&!publishing.value&&
   store.settings.aiAssist!==false&&!!orgBody.value.trim()&&orgBody.value.length<=8000
 }
 function requestStory(){
  if(!canDraftStory()||storyBusy.value)return
  const text=orgBody.value,epoch=storyEpoch
  const current=()=>epoch===storyEpoch&&canDraftStory()&&orgBody.value===text
  store.ask({title:'授权 AI 整理故事正文？',body:'请确认受访者同意本次将编辑框中的完整正文发送给服务器配置的语言模型服务（可能由第三方运营）。请先删去不愿分享的内容。仅生成预览，不会自动替换或发布。',ok:'同意并预览',onOk:async()=>{
   if(!current()||storyBusy.value)return
   storyBusy.value=true;storyError.value=''
   try{
    const identity=store.realIdentity
    const result=await getRealClient().generateStoryDraft(identity.family.id,{text,consent:true,expectedAccountId:identity.account.id})
    if(current())storyCandidate.value=result.text
   }catch(e){if(current())storyError.value=e?.message||'整理失败，原文已保留'}
   finally{if(epoch===storyEpoch)storyBusy.value=false}
  }})
 }
 function replaceStory(undo=false){
  if(!canDraftStory()&&!undo)return
  if(disposed||staleDraftScope()||publication.value||step.value!=='organize')return
  const next=undo?storyUndo.value?.text:storyCandidate.value
  if(!next)return
  const previous={text:orgBody.value,manual:manualBody.value}
  const manual=undo?storyUndo.value.manual:true
  resetStoryPreview();shareConsent.value=false;manualBody.value=manual;orgBody.value=next
  if(!undo)storyUndo.value=previous
  if(!persistDraft())store.say('本机保存失败，请保留页面并重试')
 }
 async function publishReal(){
  if(publishing.value||staleDraftScope()||recordingActive.value||asrBusy.value)return
  publishError.value=''
  if(!publication.value){
   if(!shareConsent.value)return store.say('请先确认受访者同意将本次采访分享给家庭成员')
   try{publication.value=makePublication({memberId:memberId.value,topic:topic.value,title:orgTitle.value,storyText:orgBody.value,outline:outline.value,turns:turns.value,photoIds:photoIds.value})}
   catch(e){publishError.value=e.message;return}
  }
  if(!persistDraft()){publishError.value='无法确认本机提交凭据，尚未发送，请重试同一提交。';return}
  publishing.value=true
  try{
   const identity=store.realIdentity
   const {record}=await getRealClient().publishInterview(identity.family.id,publication.value,{expectedAccountId:identity.account.id})
   if(disposed||staleDraftScope())return
   savedStory.value={id:record.recordId,title:record.title};step.value='done'
   const cleared=writeDraft(null)!==false
   if(cleared){publication.value=null;turns.value=[];orgTitle.value='';orgBody.value='';draftText.value=''}
   else store.say('采访已保存到服务器，但本机草稿未清除；请到历史确认，重复提交不会新增记录')
  }catch(e){if(!disposed&&!staleDraftScope()){
   publishError.value=(e.message||'服务器保存结果未确认')+'。'
   if([400,404,413].includes(e.status)){publication.value=null;persistDraft();publishError.value+='服务器拒绝本次内容，请修改后再提交。'}
   else publishError.value+='请保留草稿并重试同一提交；不要另建记录。'
  }}finally{publishing.value=false}
 }
 function save(){if(real)return publishReal();if(!orgTitle.value.trim()||!orgBody.value.trim())return store.say('标题和正文不能为空')
  if(failSim.value&&!failedOnce.value){failedOnce.value=true;organizeError.value='保存失败（模拟）：请重试，草稿已保留。';return}
  const s=store.addStory({id:nid('s'),title:orgTitle.value.trim(),author:member.value.name,date:new Date().toISOString().slice(0,10),
   cover:photoIds.value[0]||store.photos[0]?.id,body:orgBody.value.trim(),members:[memberId.value],photos:[...photoIds.value],fav:false,comments:[]})
  if(!s){organizeError.value='保存失败：存储空间不足或不可用，编辑内容与草稿已保留，请重试。';store.say('保存失败，请重试');return}
  const interview=store.addInterview({id:nid('i'),member:memberId.value,topic:topic.value,date:s.date,status:'已整理（模拟）',summary:orgBody.value.slice(0,60)+'…',storyId:s.id,turns:JSON.parse(JSON.stringify(turns.value)),photoIds:[...photoIds.value]})
  if(!interview){store.stories=store.stories.filter(x=>x.id!==s.id);organizeError.value='保存失败：存储空间不足或不可用，编辑内容与草稿已保留，请重试。';store.say('保存失败，请重试');return}
  savedStory.value=s;step.value='done';turns.value=[]
  try{if(store.setInterviewDraft)writeDraft(null);else{store.interviewDraft=null;store.save()}}catch(e){}}
 function delInterview(i){store.ask({title:'删除这条采访记录？',body:`${store.member(i.member)?.name||''} · ${i.topic}，删除后不可恢复（已保存的故事不受影响）。`,ok:'删除',
  onOk:()=>{store.interviews=store.interviews.filter(x=>x.id!==i.id);store.save();store.say('采访记录已删除')}})}
 // ---- 采访生命周期：退出机制 ----
 const hasContent=()=>turns.value.length>0||!!orgTitle.value||!!orgBody.value||!!draftText.value.trim()||!!publication.value
 let leaveBypass=false
 function exitToAi(){invalidateFollowup();leaveBypass=true;router.push('/ai')}
 // 录音中请求退出：只暂停并保存录音进度（不调用 cancelRec 丢弃当前录音），保存失败则留在编辑页
 function saveDraftAndLeave(to){
  if(asrBusy.value)return store.say('请等待本段语音转写完成')
  if(publishing.value)return store.say('正在确认采访保存结果，请稍候')
  if(recordingActive.value){store.say('请先停止录音，并保存、下载或放弃当前原声');return false}
  if(recState.value==='recording')pauseRec()
  if(!(pendingDraft.value?writeDraft(pendingDraft.value):persistDraft())){draftSaveFailed.value=true;store.say('草稿保存失败：存储空间不足或不可用，已保留当前编辑内容，请重试');return false}
  store.say('草稿已保存，下次进入采访可恢复');exitToAi();return true
 }
 function saveDraftExit(){return saveDraftAndLeave('/ai')}
 function abandonExit(){if(asrBusy.value)return store.say('请等待本段语音转写完成');if(real&&publication.value)return store.say('请先确认本次采访的服务器保存结果');if(recordingActive.value)return store.say('请先处理当前未保存原声');store.ask({title:'放弃这次采访？',body:'放弃后，本次采访的对话与整理内容将被清除，无法恢复。已保存到家庭故事的内容不受影响。',ok:'放弃并退出',onOk:()=>{
  if(asrBusy.value||staleDraftScope())return
  cancelRec();const prev={turns:turns.value,orgTitle:orgTitle.value,orgBody:orgBody.value,draftText:draftText.value,pendingDraft:pendingDraft.value}
  turns.value=[];orgTitle.value='';orgBody.value='';draftText.value='';pendingDraft.value=null
  let ok=true
  try{ok=store.setInterviewDraft?writeDraft(null)!==false:(store.interviewDraft=null,store.save()!==false)}catch(e){ok=false}
  if(!ok){turns.value=prev.turns;orgTitle.value=prev.orgTitle;orgBody.value=prev.orgBody;draftText.value=prev.draftText;pendingDraft.value=prev.pendingDraft;store.say('清除草稿失败，已保留当前内容，请重试');return}
  store.say(real?'已放弃文字草稿；已保存的原声仍可查看':'已放弃本次采访');exitToAi()}})}
 function pauseInterview(){if(recordingActive.value)return store.say('请先保存或放弃当前原声');if(recState.value==='recording')pauseRec();if(persistDraft())store.say('采访已暂停，草稿已保存到本机');else store.say('草稿保存失败，已保留当前编辑内容，请重试')}
 function againInterview(){if(real&&publication.value){store.say('请先恢复或清理本机提交记录');return}shareConsent.value=false;publishError.value='';turns.value=[];orgTitle.value='';orgBody.value='';draftText.value='';savedStory.value=null;step.value='choose'}
 // 浏览器返回 / 移动端返回 / 点其他导航：录音、转写整理、保存中先确认，未保存内容先落草稿
 onBeforeRouteLeave(to=>{
  if(staleDraftScope()||(real&&deviceState.value!=='ready'))return true
  if(asrBusy.value){store.say('请等待本段语音转写完成');return false}
  if(publishing.value){store.say('正在确认采访保存结果，请稍候');return false}
  if(recordingActive.value){store.say('请先停止录音并处理未保存原声');return false}
  if(leaveBypass||step.value==='done')return true
  if(pendingDraft.value){if(!writeDraft(pendingDraft.value)){draftSaveFailed.value=true;store.say('草稿保存未确认，请保留此页并重试');return false}return true}
  if(step.value==='history')return true
  if(recState.value!=='idle'||busy.value){
   store.ask({title:'采访还没结束',body:(recState.value!=='idle'?'正在录音中。':'正在整理中。')+'离开前先保存草稿，内容不会丢失；也可以留下来继续采访。',ok:'保存草稿并退出',onOk:()=>{
    if(recState.value==='recording')pauseRec()
    if(!persistDraft()){store.say('草稿保存失败：已保留当前编辑内容，请重试');return}
    invalidateFollowup();leaveBypass=true;router.push(to.fullPath)}})
   return false}
  if(hasContent()&&!persistDraft()){store.say('草稿保存失败：已保留当前编辑内容，请重试');return false}
  return true})
 async function openDeviceEditor(){
  if(!real||disposed||staleDraftScope())return
  deviceState.value='loading';deviceError.value=''
  try{
   const lease=await acquireDeviceDraft({scope:openedScope,username:openedUsername,storage:window.localStorage,locks:navigator.locks})
   if(disposed||staleDraftScope()){lease?.release();return}
   if(!lease){deviceState.value='busy';deviceError.value='同一账号和家庭正在其他标签页采访。请先离开该页，再重试。';return}
   deviceLease=lease
   if(lease.initial){
    // Never replace a distinct old tab draft or an uncertain submission.
    if(pendingDraft.value&&!sameDeviceDraft(lease.initial,pendingDraft.value)){
     deviceState.value='conflict';deviceError.value='本机草稿与本标签页草稿不同，未覆盖任何副本。标签页副本仍在当前会话，关闭标签页可能丢失，请勿重复发布或关闭，先联系维护人员处理。';return
    }
    if(!store.setInterviewDraft(null,openedScope)){
     deviceState.value='conflict';deviceError.value='无法清理旧会话副本；本机草稿未改变。';return
    }
    deviceEnabled.value=true;pendingDraft.value=lease.initial
   }
   deviceState.value='ready'
  }catch(e){deviceState.value='error';deviceError.value=e?.message||'无法检查本机采访草稿'}
 }
 async function retryDeviceEditor(){
  if(deviceState.value==='loading')return
  deviceState.value='loading'
  const old=deviceLease;deviceLease=null
  try{await old?.release()}catch(e){deviceState.value='error';deviceError.value=e?.message||'无法释放旧编辑锁';return}
  openDeviceEditor()
 }
 function enableDeviceDraft(){
  if(!real||deviceEnabled.value||deviceState.value!=='ready'||!deviceLease||deviceLease.sessionOnly||staleDraftScope()||publishing.value||asrBusy.value)return
  store.ask({title:'在此设备保留采访草稿？',body:'仅在自己信任的设备开启。未发布的文字及提交凭据会存入此浏览器，退出登录或关闭页面后仍保留，同一账号与家庭可找回。它未加密，同设备浏览器使用者或同源脚本可能读取，清理网站数据仍会丢失；不会上传草稿到云端。',ok:'同意在此设备保留',onOk:()=>{
   if(disposed||staleDraftScope()||deviceState.value!=='ready'||deviceEnabled.value)return
   deviceEnabled.value=true
   const ok=pendingDraft.value?writeDraft(pendingDraft.value):persistDraft()
   draftSaveFailed.value=!ok
   store.say(ok?'已启用此设备草稿保留':'本机保存未确认，内容仍在当前页面，请重试')
  }})
 }
 function retryDraftSave(){
  const ok=pendingDraft.value?writeDraft(pendingDraft.value):persistDraft()
  draftSaveFailed.value=!ok;store.say(ok?'草稿保存已确认':'草稿保存仍未确认，请保留当前页面')
 }
 function protectContextChange(){
  if(!real||staleDraftScope())return true
  if(recordingActive.value||asrBusy.value||publishing.value||busy.value){store.say('请先完成或处理当前录音、转写或保存');return false}
  if(deviceState.value!=='ready'){
   if(pendingDraft.value){store.say('本标签页仍有会话草稿，请先解决草稿冲突，不要退出账号');return false}
   return true
  }
  if(!hasContent()&&!pendingDraft.value)return true
  if(step.value==='done')return true
  if(!deviceEnabled.value){store.say('退出或切换家庭会清除会话草稿。请先启用可信设备保留，或明确丢弃草稿。');return false}
  if(!(pendingDraft.value?writeDraft(pendingDraft.value):persistDraft())){store.say('草稿保存未确认，暂不切换账号或家庭');return false}
  return true
 }
 const beforeUnload=e=>{if(!staleDraftScope()&&((real&&deviceState.value==='conflict'&&!!pendingDraft.value)||recordingActive.value||recState.value!=='idle'||busy.value||publishing.value||asrBusy.value||(hasContent()&&!persistDraft()))){e.preventDefault();e.returnValue='采访还没结束，确定要离开吗？'}}
 onMounted(()=>{window.addEventListener('beforeunload',beforeUnload);if(real){unregisterExit=registerInterviewExitGuard(protectContextChange);openDeviceEditor()}})
 onUnmounted(()=>{disposed=true;unregisterExit();deviceLease?.release();clearTimeout(organizeTimer);clearInterval(timer.value);window.removeEventListener('beforeunload',beforeUnload)})
 const draftBanner=()=>pendingDraft.value?h('div',{class:'card',style:'margin:16px 0;border:2px solid var(--gold)'},[
  h('h3','发现未完成的采访草稿'),h('p',{class:'sub'},`对象：${store.member(pendingDraft.value.memberId)?.name||'家人'} · 主题：${pendingDraft.value.topic||''} · 已有 ${(pendingDraft.value.turns||[]).length} 条对话 · 阶段：${{choose:'选择对象',talk:'采访中',organize:'整理故事（标题正文已保存）'}[pendingDraft.value.step]||'采访中'}${pendingDraft.value.updatedAt?' · 保存于 '+pendingDraft.value.updatedAt.slice(0,16).replace('T',' '):''}`),
  h('div',{class:'row'},[h('button',{class:'btn',onClick:restoreDraft},'恢复草稿'),h('button',{class:'btn ghost',disabled:!!pendingDraft.value.publication,onClick:discardDraft},'丢弃草稿')])]):null
 return ()=>real&&deviceState.value!=='ready'?h('div',{class:'card',style:'max-width:760px;margin:18px auto'},[
  h('h2','AI 采访'),h('p',{role:'status'},deviceState.value==='loading'?'正在检查当前账号的本机草稿…':deviceError.value),
  deviceState.value==='loading'?null:h('button',{class:'btn soft',onClick:retryDeviceEditor},'重试检查草稿'),
  h('button',{class:'btn ghost',onClick:exitToAi},'返回 Yingqin AI'),
  pendingDraft.value?h('p',{class:'sub'},'当前标签页还有会话草稿，请保持此标签页开启。'):null
 ]):h('div',null,[h('div',{class:'between',style:'flex-wrap:wrap'},[h('div',null,[h('h1','AI 采访'),h('p',{class:'sub'},real?'真实录音与家庭故事发布已接入；语音转写需单独授权并由服务端启用。预设提纲可直接使用；真实 AI 追问需单独授权及服务端启用，暂不保证方言识别准确率。未发布文字默认仅保存在本会话；可选择在可信设备保留。':'陪家人慢慢讲，把原声和故事一起留下来。草稿会自动保存在本机，随时可以退出再回来。')]),
   h('div',{class:'row',style:'flex-wrap:wrap'},[
    h('button',{class:'btn ghost',onClick:()=>step.value==='history'?(step.value='choose'):saveDraftExit()},'← 返回 Yingqin AI'),
    step.value==='history'?h('button',{class:'btn ghost',onClick:()=>step.value='choose'},'返回采访')
     :h('button',{class:'btn ghost',disabled:publishing.value||!!publication.value||!!asrBusy.value,onClick:()=>{if(asrBusy.value)return;if(recordingActive.value)return store.say('请先处理当前原声');if(recState.value==='recording')pauseRec();if(!persistDraft()){store.say('草稿保存失败，已保留当前编辑内容，请重试');return}if(real&&hasContent()){pendingDraft.value=store.interviewDraft||snapshotDraft();turns.value=[];orgTitle.value='';orgBody.value='';draftText.value='';publication.value=null}step.value='history'}},'采访历史')])]),
  real?h('div',{class:'row',style:'margin:8px 0;flex-wrap:wrap'},[
   h('p',{class:'sub',role:'status'},deviceEnabled.value?(draftSaveFailed.value?'此设备草稿保存未确认，请重试':'此设备保留采访草稿 · 未加密、未上传云端'):deviceLease?.sessionOnly?'当前浏览器仅支持会话草稿，退出或关闭会丢失':'会话草稿 · 退出或关闭可能丢失'),
   !deviceEnabled.value&&!deviceLease?.sessionOnly?h('button',{class:'btn soft',disabled:publishing.value||!!asrBusy.value,onClick:enableDeviceDraft},'在此设备保留草稿'):null,
   draftSaveFailed.value?h('button',{class:'btn ghost',onClick:retryDraftSave},'重试保存草稿'):null,
   deviceError.value?h('p',{role:'alert',class:'sub'},deviceError.value):null
  ]):null,
  draftBanner(),
  step.value==='choose'?h('div',null,[h('h2','1. 选择采访对象'),
   store.members.filter(m=>m.kind!=='deceased').length?null:h('p',{class:'sub'},'还没有家人，可以先添加一位自定义采访对象，或去「我的家人」添加成员。'),
   h('div',{class:'grid g4'},store.members.filter(m=>m.kind!=='deceased').map(m=>h('button',{key:m.id,class:'card',style:'text-align:left;outline:'+(memberId.value===m.id?'2px solid var(--burgundy)':'none'),onClick:()=>memberId.value=m.id},
    [m.avatar?h(SafeImg,{src:m.avatar,alt:m.name,style:'width:42px;height:42px;border-radius:50%;object-fit:cover;margin:0 auto'}):h('span',{class:'avatar'},m.name.slice(-1)),h('h3',{style:'margin-top:8px'},m.name),h('p',{class:'sub'},store.kinshipSub(m)+(m.bio?' · '+m.bio:''))]))),
   real?h('button',{class:'btn ghost',style:'margin-top:12px',onClick:()=>router.push('/members')},'管理真实采访对象'):h('button',{class:'btn ghost',style:'margin-top:12px',onClick:()=>showCustomMember.value=!showCustomMember.value},showCustomMember.value?'收起自定义对象':'＋ 自定义采访对象'),
   showCustomMember.value?h('div',{class:'card',style:'margin-top:12px;max-width:560px'},[h('h3','添加采访对象'),
    field('姓名 *',inp(cm.value.name,v=>cm.value.name=v,'例如：外婆')),
    field('关系',inp(cm.value.relation,v=>cm.value.relation=v,'例如：外婆 / 邻居阿姨')),
    field('简介（可选）',area(cm.value.bio,v=>cm.value.bio=v,2,'一句话介绍这位家人')),
    h('button',{class:'btn',onClick:addCustomMember},'添加并选中')]):null,
   h('h2','2. 选择采访主题'),chipRow(topics,topic.value,t=>{topic.value=t;customTopic.value=''}),
   field('或自定义主题',inp(customTopic.value,v=>{customTopic.value=v;if(v.trim())topic.value=v.trim()},'例如：老街的供销社')),
   h('h2','3. 选择老照片作为线索（可多选）'),h('p',{class:'sub'},`已选 ${photoIds.value.length} 张，采访时可随时点开看，保存故事时第一张作封面。`),
   store.photos.length?photoGrid(store.photos,photoIds.value,togglePhoto):h('p',{class:'sub'},'还没有照片，可跳过这一步直接采访。'),
   h('h2','4. 采访模式'),chipRow(real?['提纲模式']:['提纲模式','智能追问模式'],mode.value==='outline'?'提纲模式':'智能追问模式',t=>mode.value=t==='提纲模式'?'outline':'smart'),
   mode.value==='outline'?h('div',{class:'card',style:'max-width:760px'},[h('h3','采访提纲（可编辑）'),
    ...outline.value.map((q,i)=>h('div',{key:i,class:'row',style:'margin-bottom:8px'},[h('span',{class:'muted'},(i+1)+'.'),
     h('input',{class:'input',value:q,onInput:e=>outline.value[i]=e.target.value}),
     h('button',{class:'btn ghost',onClick:()=>outline.value.splice(i,1)},'删除')])),
    h('div',{class:'row'},[h('input',{class:'input',value:newQ.value,placeholder:'添加一个问题',onInput:e=>newQ.value=e.target.value}),
     h('button',{class:'btn soft',onClick:()=>{if(newQ.value.trim()){outline.value.push(newQ.value.trim());newQ.value=''}}},'添加问题')])])
   :h('p',{class:'sub'},'智能模式：AI 会根据回答内容追问细节（模拟生成，不调用真实模型）。'),
   !real?h('label',{class:'row',style:'margin:16px 0'},[h('input',{type:'checkbox',checked:failSim.value,onChange:e=>{failSim.value=e.target.checked;failedOnce.value=false}}),
    h('span','模拟保存/整理失败（首次失败后可重试，用于体验容错）')]):null,
   h('div',{class:'row',style:'margin-top:6px;flex-wrap:wrap'},[
    h('button',{class:'btn ghost',onClick:exitToAi},'← 返回上一层'),
    h('button',{class:'btn',onClick:start},turns.value.length?'继续采访':'开始采访')])]):null,
  step.value==='talk'?h('div',{class:'card',style:'max-width:860px;margin:18px auto'},[
   h('div',{class:'between'},[h('h3',`正在采访 ${member.value.name} · ${topic.value}`),h('span',{class:'muted'},draftSaveFailed.value?'草稿保存失败，请重试':real?(deviceEnabled.value?'文字草稿在此设备保留':'文字草稿保存在当前浏览器会话'):'草稿已自动保存到本机')]),
   real&&photoIds.value.length>selPhotos.value.length?h('p',{class:'sub'},'部分照片线索暂未加载，原引用已保留。'):null,
   selPhotos.value.length?h('div',{class:'grid g4',style:'margin:12px 0'},selPhotos.value.map((p,i)=>h('div',{key:p.id,class:'photo',onClick:()=>viewer.value=i},
     [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)]))):null,
   ...turns.value.map((t,i)=>h('div',{key:i,style:'display:flex;justify-content:'+(t.who==='ai'?'flex-start':'flex-end')+';margin:12px 0'},
    [h('div',{style:'max-width:82%;width:'+(t.who==='family'?'82%':'auto')+';padding:13px 16px;border-radius:16px;background:'+(t.who==='ai'?'var(--blush)':'var(--field)')},
     [h('b',t.who==='ai'?(real?(t.questionSource==='ai-suggested'?'AI 生成提问':'预设提问'):'Yingqin AI 提问'):member.value.name+(t.audio?' · 原声 '+(t.duration||'')+' 秒':'')),
      t.who==='family'?h('textarea',{class:'input',rows:3,value:t.text,placeholder:real&&t.audio?'尚未转写，可手动填写原话':'',onInput:e=>{t.text=e.target.value;persistDraft()}}):h('p',{style:'margin:4px 0'},t.text),
      t.who==='family'?h('div',{class:'row',style:'margin-top:8px;flex-wrap:wrap'},[
       t.audio?h('button',{class:'btn soft',onClick:()=>playTurn(i)},real?(playingIdx.value===i?'收起原声':'▶ 获取原声'):(playingIdx.value===i?'⏸ 播放中…（模拟）':'▶ 播放原声（模拟）')):null,
       real&&t.audio&&playingIdx.value===i&&playingUrl.value?h('audio',{key:playingUrl.value,src:playingUrl.value,controls:true,autoplay:true,style:'width:100%'}):null,
       real&&t.audio&&t.recordingId&&t.mediaId?h('button',{class:'btn ghost',disabled:!!asrBusy.value||recordingActive.value||busy.value,onClick:()=>requestTranscript(t)},asrBusy.value===t.recordingId?'识别中…':t.asrCandidate?'重新转写':'语音转写'):null,
       t.audio&&!real?h('button',{class:'btn ghost',onClick:()=>startRec(i)},'重新录制这一段'):null,
       h('button',{class:'btn ghost',disabled:recordingActive.value||!!asrBusy.value||busy.value,onClick:()=>{if(asrBusy.value||busy.value)return;playbackSeq++;playingIdx.value=-1;playingUrl.value='';turns.value.splice(i,1);persistDraft()}},real&&t.audio?'移除草稿引用（原声保留）':'删除这条')]):null,
      real&&t.audio&&t.asrCandidate?h('div',{class:'card',style:'margin-top:10px'},[
       h('p',{class:'sub'},'机器转写候选（未经人工核对，不代表准确原话）'),
       h('textarea',{class:'input',rows:3,readonly:true,value:t.asrCandidate,'aria-label':'机器转写候选'}),
       h('button',{class:'btn soft',disabled:!!asrBusy.value||busy.value||!!String(t.text||'').trim(),onClick:()=>applyTranscript(t)},'采用到空白回答'),
       String(t.text||'').trim()?h('p',{class:'muted'},'已有回答不会被覆盖；可手动核对和编辑。'):null
      ]):real&&t.asrStatus==='empty'?h('p',{class:'sub'},'未识别到清晰文字，请试听原声或手动填写。'):null])])),
   real?h(InterviewOriginal,{library:true,onActive:v=>recordingActive.value=v,onSaved:record=>{if(staleDraftScope())return;if(!turns.value.some(t=>t.recordingId===record.recordingId))turns.value.push({who:'family',text:'',audio:true,...record});if(!persistDraft())store.say('原声已保存，文字草稿写入失败；可从原声列表找回')}}):h('button',{class:'rec'+(recState.value==='recording'?' on':''),onClick:()=>recState.value==='idle'?startRec():recState.value==='recording'?pauseRec():resumeRec(),'aria-label':'录音'},
    h(Icon,{name:recState.value==='recording'?'pause':'mic',size:36})),
   !real?h('p',{style:'text-align:center'},recState.value==='recording'?`录音中 ${seconds.value} 秒 · 点大按钮暂停`
     :recState.value==='paused'?`已暂停 ${seconds.value} 秒 · 点大按钮继续，或停止并转写`:'点大按钮开始录音（模拟），长辈也能轻松操作'):null,
   !real&&recState.value!=='idle'?h('div',{class:'row',style:'justify-content:center;flex-wrap:wrap'},[
    recState.value==='recording'?h('button',{class:'btn ghost',onClick:pauseRec},'暂停'):h('button',{class:'btn ghost',onClick:resumeRec},'继续'),
    h('button',{class:'btn',onClick:stopRec},'停止并转写'),h('button',{class:'btn ghost',onClick:cancelRec},'取消录音')]):null,
   h('div',{class:'row',style:'margin-top:14px'},[h('input',{class:'input',value:draftText.value,onInput:e=>draftText.value=e.target.value,placeholder:'也可以打字回答',onKeydown:e=>e.key==='Enter'&&sendText()}),
    h('button',{class:'btn ghost',onClick:sendText},'发送'),h('button',{class:'btn soft',disabled:recordingActive.value||followBusy.value,onClick:askFollow},real?'下一道预设问题':'AI 追问')]),
   real?h('div',{class:'row',style:'margin-top:8px;flex-wrap:wrap'},[
    h('button',{class:'btn soft',disabled:followBusy.value||recordingActive.value||!!asrBusy.value||busy.value||!!draftText.value.trim()||!followContext(),onClick:requestFollowup},followBusy.value?'AI 追问生成中…':'AI 智能追问'),
    followError.value?h('p',{role:'alert',class:'sub'},followError.value):null]):null,
   h('div',{class:'row',style:'margin-top:16px;flex-wrap:wrap'},[
    h('button',{class:'btn soft',onClick:()=>store.say('继续采访中，点大按钮录音或打字回答')},'继续采访'),
    h('button',{class:'btn ghost',onClick:pauseInterview},'暂停采访'),
    h('button',{class:'btn ghost',disabled:!!asrBusy.value,onClick:saveDraftExit},'保存草稿并退出'),
    h('button',{class:'btn ghost',style:'color:var(--danger)',disabled:!!asrBusy.value,onClick:abandonExit},'放弃采访并退出'),
    h('button',{class:'btn',style:'margin-left:auto',disabled:busy.value||!!asrBusy.value,onClick:finish},busy.value?'整理中…':'结束采访，整理故事')])]):null,
  step.value==='organize'?h('div',{class:'card',style:'max-width:860px;margin:18px auto'},[h('h3',real?'整理故事草稿':'AI 整理结果（示例，可编辑）'),
   organizeError.value?h('div',{class:'card',style:'background:var(--blush);margin-bottom:14px'},[h('p',organizeError.value),
    h('button',{class:'btn',onClick:retryOrganize},'重试整理')]):null,
   field('故事标题',h('input',{class:'input',value:orgTitle.value,disabled:!!publication.value,onInput:e=>{shareConsent.value=false;orgTitle.value=e.target.value}})),
   field('故事正文',h('textarea',{class:'input',rows:8,value:orgBody.value,disabled:!!publication.value,onInput:e=>{shareConsent.value=false;manualBody.value=real;orgBody.value=e.target.value}})),
   real&&!publication.value&&store.settings.aiAssist!==false?h('div',null,[
    !storyCandidate.value?h('button',{class:'btn soft',disabled:storyBusy.value||!canDraftStory(),onClick:requestStory},storyBusy.value?'正在整理…':'AI 整理正文'):null,
    orgBody.value.length>8000?h('p',{class:'sub'},'正文超过 8000 字，可继续手动整理。'):null,
    storyError.value?h('p',{role:'alert'},storyError.value):null,
    storyCandidate.value?h('div',{class:'card'},[h('b','AI 整理预览 · 请核对人物、时间和细节'),h('p',{style:'white-space:pre-wrap;overflow-wrap:anywhere'},storyCandidate.value),
     h('button',{class:'btn soft',onClick:()=>replaceStory()},'采用整理稿'),h('button',{class:'btn ghost',onClick:()=>storyCandidate.value=''},'保留原文')]):null,
    storyUndo.value?h('button',{class:'btn ghost',onClick:()=>replaceStory(true)},'撤销采用'):null
   ]):null,
   real&&manualBody.value&&!publication.value?h('p',{class:'sub',role:'status'},!orgBody.value.trim()?'正文已清空。发布后，家人仍可查看原始问答、照片和原声。若有不想分享的回答，请返回采访核对。':'已保留手动编辑的正文。后续补充、修改或删除的回答不会自动改写正文，请在分享前核对。'):null,
   answerPicker(),
   selPhotos.value.length&&!publication.value?h('div',null,[h('p',{class:'sub'},'封面（点选一张）：'),photoGrid(selPhotos.value,photoIds.value.slice(0,1),id=>{shareConsent.value=false;photoUndo.value=[];photoIds.value=[id,...photoIds.value.filter(x=>x!==id)]})]):null,
   h('p',{class:'sub'},real?'发布后，当前家庭成员可查看完整问答、照片和原声；暂不支持撤回或编辑已发布记录。没有文字也可保存真实原声。':'保存后可在「家庭故事」查看；原声与文字稿一起记录在采访历史中（模拟）。'),
   reviewSharedTurns(),
   real?h('label',{class:'row',style:'margin:12px 0'},[h('input',{type:'checkbox',checked:shareConsent.value,disabled:!!publication.value,onChange:e=>shareConsent.value=e.target.checked}),h('span','受访者已同意将本次完整采访分享给家庭成员')]):null,
   publishError.value?h('p',{role:'alert',style:'color:var(--danger)'},publishError.value):null,
   publication.value&&!publishing.value?h('p',{class:'sub'},'上次提交结果尚待确认。请重试同一份内容。'):null,
   h('div',{class:'row',style:'flex-wrap:wrap'},[h('button',{class:'btn ghost',disabled:!!publication.value,onClick:()=>{shareConsent.value=false;step.value='talk'}},'继续采访'),
    h('button',{class:'btn ghost',disabled:publishing.value,onClick:saveDraftExit},'保存草稿并退出'),
    h('button',{class:'btn ghost',disabled:!!publication.value,style:'color:var(--danger)',onClick:abandonExit},'放弃并退出'),
    h('button',{class:'btn',disabled:publishing.value||(real&&!shareConsent.value),onClick:save},publishing.value?'正在保存…':publication.value?'重试保存到家庭故事':'保存到家庭故事')])]):null,
  step.value==='done'?h('div',{class:'card',style:'max-width:640px;margin:30px auto;text-align:center'},[h(Icon,{name:'check',size:44}),
   h('h2','采访完成'),h('p',{class:'sub'},`故事《${savedStory.value?.title}》已保存到家庭故事${real?'':'（模拟保存）'}。`),
   h('div',{class:'row',style:'justify-content:center;flex-wrap:wrap'},[h('button',{class:'btn',onClick:()=>router.push('/stories/'+savedStory.value.id)},'查看家庭故事'),
    h('button',{class:'btn soft',onClick:exitToAi},'完成并返回'),
    h('button',{class:'btn ghost',onClick:()=>{step.value='history'}},'查看采访历史'),
    h('button',{class:'btn ghost',onClick:againInterview},'再采访一位家人')])]):null,
  step.value==='history'?h('div',null,[h('div',{class:'row',style:'flex-wrap:wrap;margin-top:14px'},[
    h('button',{class:'btn ghost',onClick:()=>step.value='choose'},'← 返回采访'),
    h('button',{class:'btn ghost',onClick:exitToAi},'返回 Yingqin AI')]),h('h2','采访历史'),
   real?h(InterviewOriginal,{library:true,readOnly:true}):null,
   real?h(PublishedInterviewList,{history:true}):null,
   !real?(store.interviews.length?store.interviews.map(i=>h('div',{key:i.id,class:'card',style:'margin-bottom:12px'},[
    h('div',{class:'between'},[h('h3',`${store.member(i.member)?.name||'家人'} · ${i.topic}`),
     h('div',{class:'row'},[h('button',{class:'btn soft',onClick:()=>expanded.value=expanded.value===i.id?'':i.id},expanded.value===i.id?'收起':'详情'),
      h('button',{class:'btn ghost',onClick:()=>delInterview(i)},'删除')])]),
    h('p',{class:'sub'},`${i.date} · ${i.status}`),h('p',i.summary),
    expanded.value===i.id?h('div',null,[
     (i.turns||[]).length?h('div',null,i.turns.map((t,ti)=>h('p',{key:ti},h('b',t.who==='ai'?'AI：':(store.member(i.member)?.name||'家人')+'：'),t.text))):h('p',{class:'sub'},'这条早期记录没有保存逐句对话。'),
     (i.photoIds||[]).length?h('div',{class:'grid g4'},i.photoIds.map(id=>store.photo(id)).filter(Boolean).map(p=>h('div',{key:p.id,class:'photo'},[h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)]))):null,
     i.storyId?h('button',{class:'btn soft',style:'margin-top:10px',onClick:()=>router.push('/stories/'+i.storyId)},'查看整理出的故事'):null]):null]))
   :h('div',{class:'empty'},'还没有采访记录。')):null,
   h('button',{class:'btn',onClick:()=>step.value='choose'},'开始新采访')]):null,
  viewer.value>=0&&selPhotos.value.length?h(PhotoViewer,{photos:selPhotos.value,index:viewer.value,onClose:()=>viewer.value=-1}):null])}}
</script>


