<script>
import { ref, computed, h, onUnmounted, watch } from 'vue'; import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'; import SafeImg from '../components/SafeImg.vue'; import PhotoViewer from '../components/PhotoViewer.vue'
import { useStore, nid } from '../store.js'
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
 return ()=>h('div',null,[h('h1','Yingqin AI'),h('p',{class:'sub'},'AI 是映亲的核心：帮家人记录、整理与传承。未接入真实模型的功能均为明确标识的示例体验，结果只基于本机体验数据生成。'),
  store.settings.aiAssist===false?h('div',{class:'card',style:'margin-top:16px'},[h('h3','AI 功能已关闭'),h('p',{class:'sub'},'你已在设置中关闭 AI 功能。开启后才能使用采访与整理。'),
   h('button',{class:'btn',onClick:()=>router.push('/settings?tab=ai')},'去设置开启')]):null,
  h('div',{class:'grid g3',style:'margin-top:20px'},TOOLS.map(([id,t,icon,d])=>h('button',{key:id,class:'card',style:'text-align:left',
   onClick:()=>router.push(id==='interview'?'/ai/interview':'/ai/'+id)},
   [h(Icon,{name:icon,size:28}),h('h3',{style:'margin-top:10px'},t),h('p',{class:'sub'},d),h('span',{class:'chip'},id==='interview'?'核心功能 · 可体验全流程':'示例体验')])) )])}}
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
    result.value=p?`已对《${p.title}》（${p.date}）生成修复示例：下方左侧为原图、右侧为提亮去黄后的预览效果。真实修复需接入模型，当前不上传照片。`:'请先选择一张照片。'}
   else if(id==='people'){const m=store.members.find(x=>q&&x.name.includes(q))||store.members[0]
    hits.value=store.photos.filter(p=>p.members.includes(m.id))
    result.value=`人物整理示例：${m.name}（${m.relation}）出现在 ${hits.value.length} 张照片中：${hits.value.map(p=>p.title).join('、')||'暂无'}。相关故事 ${store.stories.filter(s=>s.members.includes(m.id)).length} 篇。`}
   else result.value=`「${tool.value[1]}」示例结果已按输入「${q||'默认'}」生成。真实能力接入后，这里会显示家人授权范围内的数据处理结果。`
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
 const topics=['年轻时的工作','童年的家','第一次远行','结婚那一年','最难忘的一顿饭','老房子的故事']
 const defaultOutline=['那时候，您每天的生活是什么样的？','有没有一件小事，到现在还记得很清楚？','当时身边最重要的人是谁？','如果能对年轻时的自己说一句话，您会说什么？']
 const step=ref('choose'),memberId=ref(route.query.member||'m1'),topic=ref('年轻时的工作'),customTopic=ref('')
 const showCustomMember=ref(false),cm=ref({name:'',relation:'',bio:''})
 const photoIds=ref(route.query.photo?[route.query.photo]:[]),mode=ref('outline'),outline=ref([...defaultOutline]),newQ=ref('')
 const turns=ref([]),draftText=ref(''),savedStory=ref(null),viewer=ref(-1)
 const recState=ref('idle'),seconds=ref(0),timer=ref(null),rerecIdx=ref(-1),playingIdx=ref(-1)
 const failSim=ref(false),failedOnce=ref(false),organizeError=ref(''),busy=ref(false)
 const orgTitle=ref(''),orgBody=ref(''),expanded=ref('')
 const pendingDraft=ref(store.interviewDraft&&(store.interviewDraft.turns||[]).length?store.interviewDraft:null)
 const member=computed(()=>store.member(memberId.value)||{name:'家人',relation:''})
 const selPhotos=computed(()=>photoIds.value.map(id=>store.photo(id)).filter(Boolean))
 function persistDraft(){if(pendingDraft.value||step.value==='done'||step.value==='history')return
  const d={memberId:memberId.value,topic:topic.value,photoIds:[...photoIds.value],mode:mode.value,outline:[...outline.value],turns:JSON.parse(JSON.stringify(turns.value)),step:step.value,updatedAt:new Date().toISOString()};try{if(store.setInterviewDraft)store.setInterviewDraft(d);else{store.interviewDraft=d;store.save()}}catch(e){}}
 watch([memberId,topic,photoIds,mode,outline,turns,step],persistDraft,{deep:true})
 function restoreDraft(){const d=pendingDraft.value;if(!d)return
  memberId.value=d.memberId||memberId.value;topic.value=d.topic||topic.value;photoIds.value=d.photoIds||[]
  mode.value=d.mode||'outline';outline.value=d.outline?.length?d.outline:[...defaultOutline];turns.value=d.turns||[]
  step.value=turns.value.length?'talk':'choose';pendingDraft.value=null;persistDraft();store.say('草稿已恢复')}
 function discardDraft(){pendingDraft.value=null;try{if(store.setInterviewDraft)store.setInterviewDraft(null);else{store.interviewDraft=null;store.save()}}catch(e){}store.say('草稿已丢弃')}
 function addCustomMember(){if(!cm.value.name.trim())return store.say('请填写采访对象姓名')
  const m={id:nid('m'),name:cm.value.name.trim(),relation:cm.value.relation.trim()||'家人',bio:cm.value.bio.trim(),gen:2,role:'家人',kind:'relative',birth:'',partner:null,parents:[]}
  if(store.addMember)store.addMember(m);else{store.members.push(m);store.save()}
  memberId.value=m.id;showCustomMember.value=false;cm.value={name:'',relation:'',bio:''};store.say('采访对象已添加并选中')}
 function togglePhoto(id){photoIds.value=photoIds.value.includes(id)?photoIds.value.filter(x=>x!==id):[...photoIds.value,id]}
 function nextQuestion(){const asked=turns.value.filter(t=>t.who==='ai').length
  if(mode.value==='outline')return outline.value[Math.min(asked,outline.value.length-1)]||'还有什么想补充的吗？'
  const last=[...turns.value].reverse().find(t=>t.who==='family')
  if(last&&/自行车|骑/.test(last.text))return '那辆自行车后来去了哪里？您还记得它陪您去过最远的地方吗？'
  if(last&&/供销社|工作|上班/.test(last.text))return '在供销社那几年，哪位同事或顾客让您印象最深？'
  if(last&&/吃|饭|饺子/.test(last.text))return '那顿饭是谁做的？现在家里还会做这道菜吗？'
  return ['您刚才提到的这件事，当时家里其他人是什么反应？','这件事对您后来的生活有什么影响？','如果把这段经历讲给小辈听，您最想让他们记住什么？'][asked%3]}
 function start(){if(!memberId.value)return store.say('请先选择采访对象')
  if(customTopic.value.trim())topic.value=customTopic.value.trim()
  step.value='talk'
  if(!turns.value.length)turns.value=[{who:'ai',text:`${member.value.name}，我们聊聊「${topic.value}」吧。${mode.value==='outline'?outline.value[0]:'先从您最想讲的一件小事开始，好吗？'}`}]
  persistDraft()}
 function startTimer(){clearInterval(timer.value);timer.value=setInterval(()=>{if(recState.value==='recording')seconds.value++},1000)}
 function startRec(idx=-1){rerecIdx.value=idx;recState.value='recording';seconds.value=0;startTimer()}
 function pauseRec(){if(recState.value==='recording')recState.value='paused'}
 function resumeRec(){if(recState.value==='paused')recState.value='recording'}
 function cancelRec(){recState.value='idle';seconds.value=0;rerecIdx.value=-1;clearInterval(timer.value)}
 function stopRec(){const dur=Math.max(seconds.value,1);cancelRec()
  const text=`（模拟录音转写 · ${dur} 秒）那时候天不亮就起床，骑着自行车去供销社，老街上全是熟人，见面都要打招呼。关于「${topic.value}」，我印象最深的就是这些。`
  if(rerecIdx.value>=0&&turns.value[rerecIdx.value]){turns.value[rerecIdx.value]={...turns.value[rerecIdx.value],text,audio:true,duration:dur};rerecIdx.value=-1;store.say('已重新录制并转写')}
  else{turns.value.push({who:'family',text,audio:true,duration:dur});turns.value.push({who:'ai',text:'讲得真好。'+nextQuestion()})}
  persistDraft()}
 function sendText(){if(!draftText.value.trim())return
  turns.value.push({who:'family',text:draftText.value.trim()});draftText.value=''
  turns.value.push({who:'ai',text:'记下来了。'+nextQuestion()});persistDraft()}
 function askFollow(){turns.value.push({who:'ai',text:nextQuestion()});persistDraft()}
 function playTurn(i){playingIdx.value=playingIdx.value===i?-1:i
  if(playingIdx.value===i)setTimeout(()=>{if(playingIdx.value===i)playingIdx.value=-1},3000)}
 function finish(){cancelRec();busy.value=true;organizeError.value=''
  setTimeout(()=>{busy.value=false
   if(failSim.value&&!failedOnce.value){failedOnce.value=true;organizeError.value='整理失败（模拟）：网络中断，草稿已保留在本机。可以重试，内容不会丢失。';step.value='organize';return}
   orgTitle.value=`${member.value.name}讲${topic.value}`
   orgBody.value=turns.value.filter(t=>t.who==='family').map(t=>t.text.replace(/^（模拟录音转写[^）]*）/,'')).join('\n')||'这次采访还没有回答内容。'
   step.value='organize'},600)}
 function retryOrganize(){organizeError.value='';finish()}
 function save(){if(!orgTitle.value.trim()||!orgBody.value.trim())return store.say('标题和正文不能为空')
  if(failSim.value&&!failedOnce.value){failedOnce.value=true;organizeError.value='保存失败（模拟）：请重试，草稿已保留。';return}
  const s=store.addStory({id:nid('s'),title:orgTitle.value.trim(),author:member.value.name,date:new Date().toISOString().slice(0,10),
   cover:photoIds.value[0]||store.photos[0]?.id,body:orgBody.value.trim(),members:[memberId.value],photos:[...photoIds.value],fav:false,comments:[]})
  store.addInterview({id:nid('i'),member:memberId.value,topic:topic.value,date:s.date,status:'已整理（模拟）',summary:orgBody.value.slice(0,60)+'…',storyId:s.id,turns:JSON.parse(JSON.stringify(turns.value)),photoIds:[...photoIds.value]})
  savedStory.value=s;step.value='done';turns.value=[]
  try{if(store.setInterviewDraft)store.setInterviewDraft(null);else{store.interviewDraft=null;store.save()}}catch(e){}}
 function delInterview(i){store.ask({title:'删除这条采访记录？',body:`${store.member(i.member)?.name||''} · ${i.topic}，删除后不可恢复（已保存的故事不受影响）。`,ok:'删除',
  onOk:()=>{store.interviews=store.interviews.filter(x=>x.id!==i.id);store.save();store.say('采访记录已删除')}})}
 onUnmounted(()=>clearInterval(timer.value))
 const draftBanner=()=>pendingDraft.value?h('div',{class:'card',style:'margin:16px 0;border:2px solid var(--gold)'},[
  h('h3','发现未完成的采访草稿'),h('p',{class:'sub'},`对象：${store.member(pendingDraft.value.memberId)?.name||'家人'} · 主题：${pendingDraft.value.topic||''} · 已有 ${(pendingDraft.value.turns||[]).length} 条对话${pendingDraft.value.updatedAt?' · 保存于 '+pendingDraft.value.updatedAt.slice(0,16).replace('T',' '):''}`),
  h('div',{class:'row'},[h('button',{class:'btn',onClick:restoreDraft},'恢复草稿'),h('button',{class:'btn ghost',onClick:discardDraft},'丢弃草稿')])]):null
 return ()=>h('div',null,[h('div',{class:'between'},[h('div',null,[h('h1','AI 采访'),h('p',{class:'sub'},'模拟采访与真实采访隔离：此处录音、转写与保存均为本地模拟，不破坏真实采访机制。草稿自动保存在本机。')]),
   h('button',{class:'btn ghost',onClick:()=>step.value='history'},'采访历史')]),
  draftBanner(),
  step.value==='choose'?h('div',null,[h('h2','1. 选择采访对象'),
   h('div',{class:'grid g4'},store.members.filter(m=>m.kind!=='deceased').map(m=>h('button',{key:m.id,class:'card',style:'text-align:left;outline:'+(memberId.value===m.id?'2px solid var(--burgundy)':'none'),onClick:()=>memberId.value=m.id},
    [h('span',{class:'avatar'},m.name.slice(-1)),h('h3',{style:'margin-top:8px'},m.name),h('p',{class:'sub'},m.relation+(m.bio?' · '+m.bio:''))]))),
   h('button',{class:'btn ghost',style:'margin-top:12px',onClick:()=>showCustomMember.value=!showCustomMember.value},showCustomMember.value?'收起自定义对象':'＋ 自定义采访对象'),
   showCustomMember.value?h('div',{class:'card',style:'margin-top:12px;max-width:560px'},[h('h3','添加采访对象'),
    field('姓名 *',inp(cm.value.name,v=>cm.value.name=v,'例如：外婆')),
    field('关系',inp(cm.value.relation,v=>cm.value.relation=v,'例如：外婆 / 邻居阿姨')),
    field('简介（可选）',area(cm.value.bio,v=>cm.value.bio=v,2,'一句话介绍这位家人')),
    h('button',{class:'btn',onClick:addCustomMember},'添加并选中')]):null,
   h('h2','2. 选择采访主题'),chipRow(topics,topic.value,t=>{topic.value=t;customTopic.value=''}),
   field('或自定义主题',inp(customTopic.value,v=>{customTopic.value=v;if(v.trim())topic.value=v.trim()},'例如：老街的供销社')),
   h('h2','3. 选择老照片作为线索（可多选）'),h('p',{class:'sub'},`已选 ${photoIds.value.length} 张，采访时可随时点开看，保存故事时第一张作封面。`),
   photoGrid(store.photos,photoIds.value,togglePhoto),
   h('h2','4. 采访模式'),chipRow(['提纲模式','智能追问模式'],mode.value==='outline'?'提纲模式':'智能追问模式',t=>mode.value=t==='提纲模式'?'outline':'smart'),
   mode.value==='outline'?h('div',{class:'card',style:'max-width:760px'},[h('h3','采访提纲（可编辑）'),
    ...outline.value.map((q,i)=>h('div',{key:i,class:'row',style:'margin-bottom:8px'},[h('span',{class:'muted'},(i+1)+'.'),
     h('input',{class:'input',value:q,onInput:e=>outline.value[i]=e.target.value}),
     h('button',{class:'btn ghost',onClick:()=>outline.value.splice(i,1)},'删除')])),
    h('div',{class:'row'},[h('input',{class:'input',value:newQ.value,placeholder:'添加一个问题',onInput:e=>newQ.value=e.target.value}),
     h('button',{class:'btn soft',onClick:()=>{if(newQ.value.trim()){outline.value.push(newQ.value.trim());newQ.value=''}}},'添加问题')])])
   :h('p',{class:'sub'},'智能模式：AI 会根据回答内容追问细节（模拟生成，不调用真实模型）。'),
   h('label',{class:'row',style:'margin:16px 0'},[h('input',{type:'checkbox',checked:failSim.value,onChange:e=>{failSim.value=e.target.checked;failedOnce.value=false}}),
    h('span','模拟保存/整理失败（首次失败后可重试，用于体验容错）')]),
   h('button',{class:'btn',style:'margin-top:6px',onClick:start},turns.value.length?'继续采访':'开始采访')]):null,
  step.value==='talk'?h('div',{class:'card',style:'max-width:860px;margin:18px auto'},[
   h('div',{class:'between'},[h('h3',`正在采访 ${member.value.name} · ${topic.value}`),h('span',{class:'muted'},'草稿已自动保存到本机')]),
   selPhotos.value.length?h('div',{class:'grid g4',style:'margin:12px 0'},selPhotos.value.map((p,i)=>h('div',{key:p.id,class:'photo',onClick:()=>viewer.value=i},
     [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)]))):null,
   ...turns.value.map((t,i)=>h('div',{key:i,style:'display:flex;justify-content:'+(t.who==='ai'?'flex-start':'flex-end')+';margin:12px 0'},
    [h('div',{style:'max-width:82%;width:'+(t.who==='family'?'82%':'auto')+';padding:13px 16px;border-radius:16px;background:'+(t.who==='ai'?'var(--blush)':'var(--field)')},
     [h('b',t.who==='ai'?'Yingqin AI 提问':member.value.name+(t.audio?' · 原声 '+(t.duration||'')+' 秒':'')),
      t.who==='family'?h('textarea',{class:'input',rows:3,value:t.text,onInput:e=>{t.text=e.target.value;persistDraft()}}):h('p',{style:'margin:4px 0'},t.text),
      t.who==='family'?h('div',{class:'row',style:'margin-top:8px;flex-wrap:wrap'},[
       t.audio?h('button',{class:'btn soft',onClick:()=>playTurn(i)},playingIdx.value===i?'⏸ 播放中…（模拟）':'▶ 播放原声（模拟）'):null,
       t.audio?h('button',{class:'btn ghost',onClick:()=>startRec(i)},'重新录制这一段'):null,
       h('button',{class:'btn ghost',onClick:()=>{turns.value.splice(i,1);persistDraft()}},'删除这条')]):null])])),
   h('button',{class:'rec'+(recState.value==='recording'?' on':''),onClick:()=>recState.value==='idle'?startRec():recState.value==='recording'?pauseRec():resumeRec(),'aria-label':'录音'},
    h(Icon,{name:recState.value==='recording'?'pause':'mic',size:36})),
   h('p',{style:'text-align:center'},recState.value==='recording'?`录音中 ${seconds.value} 秒 · 点大按钮暂停`
     :recState.value==='paused'?`已暂停 ${seconds.value} 秒 · 点大按钮继续，或停止并转写`:'点大按钮开始录音（模拟），长辈也能轻松操作'),
   recState.value!=='idle'?h('div',{class:'row',style:'justify-content:center;flex-wrap:wrap'},[
    recState.value==='recording'?h('button',{class:'btn ghost',onClick:pauseRec},'暂停'):h('button',{class:'btn ghost',onClick:resumeRec},'继续'),
    h('button',{class:'btn',onClick:stopRec},'停止并转写'),h('button',{class:'btn ghost',onClick:cancelRec},'取消录音')]):null,
   h('div',{class:'row',style:'margin-top:14px'},[h('input',{class:'input',value:draftText.value,onInput:e=>draftText.value=e.target.value,placeholder:'也可以打字回答',onKeydown:e=>e.key==='Enter'&&sendText()}),
    h('button',{class:'btn ghost',onClick:sendText},'发送'),h('button',{class:'btn soft',onClick:askFollow},'AI 追问')]),
   h('div',{class:'row',style:'margin-top:16px;justify-content:space-between;flex-wrap:wrap'},[
    h('button',{class:'btn ghost',onClick:()=>{cancelRec();persistDraft();step.value='choose';store.say('草稿已保存，下次进入可恢复')}},'暂停并保存草稿'),
    h('button',{class:'btn',disabled:busy.value,onClick:finish},busy.value?'整理中…':'结束采访，整理故事')])]):null,
  step.value==='organize'?h('div',{class:'card',style:'max-width:860px;margin:18px auto'},[h('h3','AI 整理结果（示例，可编辑）'),
   organizeError.value?h('div',{class:'card',style:'background:var(--blush);margin-bottom:14px'},[h('p',organizeError.value),
    h('button',{class:'btn',onClick:retryOrganize},'重试整理')]):null,
   field('故事标题',inp(orgTitle.value,v=>orgTitle.value=v)),
   field('故事正文',area(orgBody.value,v=>orgBody.value=v,8)),
   selPhotos.value.length?h('div',null,[h('p',{class:'sub'},'封面（点选一张）：'),photoGrid(selPhotos.value,photoIds.value.slice(0,1),id=>{photoIds.value=[id,...photoIds.value.filter(x=>x!==id)]})]):null,
   h('p',{class:'sub'},'保存后可在「家庭故事」查看；原声与文字稿一起记录在采访历史中（模拟）。'),
   h('div',{class:'row',style:'flex-wrap:wrap'},[h('button',{class:'btn ghost',onClick:()=>step.value='talk'},'继续采访'),
    h('button',{class:'btn',onClick:save},'保存到家庭故事')])]):null,
  step.value==='done'?h('div',{class:'card',style:'max-width:640px;margin:30px auto;text-align:center'},[h(Icon,{name:'check',size:44}),
   h('h2','采访完成'),h('p',{class:'sub'},`故事《${savedStory.value?.title}》已保存到家庭故事（模拟保存）。`),
   h('div',{class:'row',style:'justify-content:center;flex-wrap:wrap'},[h('button',{class:'btn',onClick:()=>router.push('/stories/'+savedStory.value.id)},'查看故事'),
    h('button',{class:'btn ghost',onClick:()=>{step.value='history'}},'采访历史'),
    h('button',{class:'btn ghost',onClick:()=>step.value='choose'},'再采访一位家人')])]):null,
  step.value==='history'?h('div',null,[h('h2','采访历史'),
   store.interviews.length?store.interviews.map(i=>h('div',{key:i.id,class:'card',style:'margin-bottom:12px'},[
    h('div',{class:'between'},[h('h3',`${store.member(i.member)?.name||'家人'} · ${i.topic}`),
     h('div',{class:'row'},[h('button',{class:'btn soft',onClick:()=>expanded.value=expanded.value===i.id?'':i.id},expanded.value===i.id?'收起':'详情'),
      h('button',{class:'btn ghost',onClick:()=>delInterview(i)},'删除')])]),
    h('p',{class:'sub'},`${i.date} · ${i.status}`),h('p',i.summary),
    expanded.value===i.id?h('div',null,[
     (i.turns||[]).length?h('div',null,i.turns.map((t,ti)=>h('p',{key:ti},h('b',t.who==='ai'?'AI：':(store.member(i.member)?.name||'家人')+'：'),t.text))):h('p',{class:'sub'},'这条早期记录没有保存逐句对话。'),
     (i.photoIds||[]).length?h('div',{class:'grid g4'},i.photoIds.map(id=>store.photo(id)).filter(Boolean).map(p=>h('div',{key:p.id,class:'photo'},[h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)]))):null,
     i.storyId?h('button',{class:'btn soft',style:'margin-top:10px',onClick:()=>router.push('/stories/'+i.storyId)},'查看整理出的故事'):null]):null]))
   :h('div',{class:'empty'},'还没有采访记录。'),
   h('button',{class:'btn',onClick:()=>step.value='choose'},'开始新采访')]):null,
  viewer.value>=0&&selPhotos.value.length?h(PhotoViewer,{photos:selPhotos.value,index:viewer.value,onClose:()=>viewer.value=-1}):null])}}
</script>
