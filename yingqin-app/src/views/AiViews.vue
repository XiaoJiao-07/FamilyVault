<script>
import { ref, computed, h, onUnmounted } from 'vue'; import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'; import { useStore, nid } from '../store.js'
const fb=e=>{e.target.src='https://picsum.photos/seed/'+Math.random()+'/900/675'}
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
export const AiCenterView={setup(){const router=useRouter()
 return ()=>h('div',null,[h('h1','Yingqin AI'),h('p',{class:'sub'},'AI 是映亲的核心：帮家人记录、整理与传承。未接入真实模型的功能均为明确标识的示例体验。'),
  h('div',{class:'grid g3',style:'margin-top:20px'},TOOLS.map(([id,t,icon,d])=>h('button',{key:id,class:'card',style:'text-align:left',
   onClick:()=>router.push(id==='interview'?'/ai/interview':'/ai/'+id)},
   [h(Icon,{name:icon,size:28}),h('h3',{style:'margin-top:10px'},t),h('p',{class:'sub'},d),h('span',{class:'chip'},id==='interview'?'核心功能 · 可体验全流程':'示例体验')])) )])}}
export const AiToolView={setup(){const store=useStore(),route=useRoute(),router=useRouter(),input=ref(''),result=ref(''),busy=ref(false)
 const tool=computed(()=>TOOLS.find(t=>t[0]===route.params.tool)||TOOLS[1])
 function run(){busy.value=true;result.value=''
  setTimeout(()=>{busy.value=false;const q=input.value||'去年春节'
   result.value={search:`找到与「${q}」相关的照片（示例）：春节全家福、团圆饭。点下方照片可查看。`,
    qa:'根据家庭故事《爷爷的第一辆自行车》：爷爷在一九七二年买下那辆凤凰牌自行车。（示例回答，真实问答需接入模型并经家人授权）',
    restore:'修复示例已生成：对比原图褪色减轻、划痕修复。真实修复由 WorkBuddy 接入模型后提供。',
    organize:'已把 3 条记录整理成一篇故事草稿，可在家庭故事中继续编辑。（示例整理）'}[tool.value[0]]
    ||`「${tool.value[1]}」示例结果已生成。真实能力接入后，这里会显示家人授权范围内的数据处理结果。`},700)}
 return ()=>h('div',null,[h('button',{class:'btn ghost',onClick:()=>router.push('/ai')},'← AI 功能中心'),
  h('h1',{style:'margin-top:14px'},tool.value[1]),h('p',{class:'sub'},tool.value[3]+'。当前为示例体验，不调用真实付费 AI，不上传家庭数据。'),
  h('div',{class:'card',style:'margin-top:18px'},[h('label',{class:'f'},[h('span','想让 AI 做什么？'),
   h('input',{class:'input',value:input.value,onInput:e=>input.value=e.target.value,placeholder:'例如：找去年春节的全家福'})]),
   h('button',{class:'btn',onClick:run},busy.value?'AI 思考中…':'开始（示例）'),
   result.value?h('div',null,[h('p',{style:'margin-top:16px'},result.value),
    h('div',{class:'grid g3'},store.photos.slice(0,3).map(p=>h('div',{key:p.id,class:'photo',onClick:()=>router.push('/photos')},[h('img',{src:p.src,alt:p.title,loading:'lazy',onError:fb}),h('div',{class:'cap'},p.title)]))),
    h('button',{class:'btn soft',style:'margin-top:14px',onClick:()=>router.push('/stories')},'去家庭故事查看')]):null])])}}
export const InterviewView={setup(){const store=useStore(),route=useRoute(),router=useRouter()
 const step=ref('choose'),memberId=ref(route.query.member||'m1'),topic=ref('年轻时的工作'),custom=ref('')
 const turns=ref([]),recording=ref(false),seconds=ref(0),draft=ref(''),timer=ref(null),savedStory=ref(null)
 const topics=['年轻时的工作','童年的家','第一次远行','结婚那一年','最难忘的一顿饭','老房子的故事']
 const questions=['那时候，您每天的生活是什么样的？','有没有一件小事，到现在还记得很清楚？','如果能对年轻时的自己说一句话，您会说什么？']
 const member=computed(()=>store.member(memberId.value))
 function start(){step.value='talk';turns.value=[{who:'ai',text:`${member.value.name}，我们聊聊「${topic.value}」吧。${questions[0]}`}] }
 function toggleRec(){ if(recording.value){recording.value=false;clearInterval(timer.value)
   turns.value.push({who:'family',text:'（模拟录音转写）那时候天不亮就起床，骑着自行车去供销社，老街上全是熟人，见面都要打招呼。',audio:true})
   const q=questions[Math.min(turns.value.filter(t=>t.who==='ai').length,questions.length-1)]
   turns.value.push({who:'ai',text:'讲得真好。'+q}) }
  else{recording.value=true;seconds.value=0;timer.value=setInterval(()=>seconds.value++,1000)} }
 function sendText(){if(!draft.value.trim())return;turns.value.push({who:'family',text:draft.value});draft.value=''
  turns.value.push({who:'ai',text:'记下来了。'+questions[1]})}
 function finish(){clearInterval(timer.value);recording.value=false;step.value='organize'}
 function save(){const body=turns.value.filter(t=>t.who==='family').map(t=>t.text.replace('（模拟录音转写）','')).join('\n')||'这次采访的文字稿。'
  const s=store.addStory({id:nid('s'),title:`${member.value.name}讲${topic.value}`,author:member.value.name,date:new Date().toISOString().slice(0,10),cover:'p1',body,members:[memberId.value],fav:false,comments:[]})
  store.addInterview({id:nid('i'),member:memberId.value,topic:topic.value,date:s.date,status:'已整理（模拟）',summary:body.slice(0,40)+'…'})
  savedStory.value=s;step.value='done'}
 onUnmounted(()=>clearInterval(timer.value))
 return ()=>h('div',null,[h('div',{class:'between'},[h('div',null,[h('h1','AI 采访'),h('p',{class:'sub'},'模拟采访与真实采访隔离：此处录音、转写与保存均为本地模拟，不破坏真实采访机制。')]),
   h('button',{class:'btn ghost',onClick:()=>step.value='history'},'采访历史')]),
  step.value==='choose'?h('div',null,[h('h2','选择采访对象'),
   h('div',{class:'grid g4'},store.members.filter(m=>m.kind==='account').map(m=>h('button',{key:m.id,class:'card',style:'text-align:left;outline:'+(memberId.value===m.id?'2px solid var(--burgundy)':'none'),onClick:()=>memberId.value=m.id},
    [h('span',{class:'avatar'},m.name.slice(-1)),h('h3',{style:'margin-top:8px'},m.name),h('p',{class:'sub'},m.relation)]))),
   h('h2','选择采访主题'),h('div',null,topics.map(t=>h('button',{key:t,class:'chip'+(topic.value===t?' on':''),onClick:()=>topic.value=t},t))),
   h('label',{class:'f'},[h('span','或自定义主题'),h('input',{class:'input',value:custom.value,onInput:e=>{custom.value=e.target.value;if(e.target.value)topic.value=e.target.value},placeholder:'例如：老街的供销社'})]),
   route.query.photo?h('p',{class:'sub'},'已关联一张照片作为采访线索。'):null,
   h('button',{class:'btn',style:'margin-top:10px',onClick:start},'开始采访')]):null,
  step.value==='talk'?h('div',{class:'card',style:'max-width:860px;margin:18px auto'},[
   h('div',{class:'between'},[h('h3',`正在采访 ${member.value.name} · ${topic.value}`),h('span',{class:'muted'},'草稿自动保存（模拟）')]),
   ...turns.value.map((t,i)=>h('div',{key:i,style:'display:flex;justify-content:'+(t.who==='ai'?'flex-start':'flex-end')+';margin:12px 0'},
    [h('div',{style:'max-width:78%;padding:13px 16px;border-radius:16px;background:'+(t.who==='ai'?'var(--blush)':'var(--field)')},
     [h('b',t.who==='ai'?'Yingqin AI 提问':member.value.name),h('p',{style:'margin:4px 0'},t.text),
      t.audio?h('button',{class:'btn soft',onClick:()=>store.say('模拟播放原声（真实原声播放由 WorkBuddy 接入）')},'▶ 播放原声（模拟）'):null])])),
   h('button',{class:'rec'+(recording.value?' on':''),onClick:toggleRec,'aria-label':'录音'},h(Icon,{name:recording.value?'pause':'mic',size:36})),
   h('p',{style:'text-align:center'},recording.value?`录音中 ${seconds.value} 秒 · 再点一次停止并转写`:'点大按钮开始录音（模拟），长辈也能轻松操作'),
   h('div',{class:'row'},[h('input',{class:'input',value:draft.value,onInput:e=>draft.value=e.target.value,placeholder:'也可以打字回答',onKeydown:e=>e.key==='Enter'&&sendText()}),
    h('button',{class:'btn ghost',onClick:sendText},'发送')]),
   h('div',{class:'row',style:'margin-top:16px;justify-content:space-between'},[h('button',{class:'btn ghost',onClick:()=>{step.value='choose';store.say('草稿已保留（模拟）')}},'暂停并保存草稿'),
    h('button',{class:'btn',onClick:finish},'结束采访，整理故事')])]):null,
  step.value==='organize'?h('div',{class:'card',style:'max-width:860px;margin:18px auto'},[h('h3','AI 整理结果（示例）'),
   h('p',turns.value.filter(t=>t.who==='family').map(t=>t.text).join(' ')||'还没有回答内容，返回继续聊聊吧。'),
   h('p',{class:'sub'},'原声将与文字稿一起保存在家庭记忆档案中（真实保存由 WorkBuddy 接入）。'),
   h('div',{class:'row'},[h('button',{class:'btn ghost',onClick:()=>step.value='talk'},'继续采访'),h('button',{class:'btn',onClick:save},'保存到家庭故事')])]):null,
  step.value==='done'?h('div',{class:'card',style:'max-width:640px;margin:30px auto;text-align:center'},[h(Icon,{name:'check',size:44}),
   h('h2','采访完成'),h('p',{class:'sub'},'故事已保存到家庭故事（模拟保存）。'),
   h('div',{class:'row',style:'justify-content:center'},[h('button',{class:'btn',onClick:()=>router.push('/stories/'+savedStory.value.id)},'查看故事'),
    h('button',{class:'btn ghost',onClick:()=>step.value='choose'},'再采访一位家人')])]):null,
  step.value==='history'?h('div',null,[h('h2','采访历史'),
   ...store.interviews.map(i=>h('div',{key:i.id,class:'card',style:'margin-bottom:12px'},[h('h3',`${store.member(i.member)?.name} · ${i.topic}`),
    h('p',{class:'sub'},`${i.date} · ${i.status}`),h('p',i.summary)])),
   h('button',{class:'btn',onClick:()=>step.value='choose'},'开始新采访')]):null])}}
</script>
