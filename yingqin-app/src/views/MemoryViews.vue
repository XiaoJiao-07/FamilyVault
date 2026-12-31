<script>
import { ref, computed, h, onUnmounted } from 'vue'; import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'; import SafeImg from '../components/SafeImg.vue'; import PhotoViewer from '../components/PhotoViewer.vue'
import { useStore, nid } from '../store.js'
const head=(t,s)=>h('div',null,[h('h1',t),h('p',{class:'sub'},s)])
const field=(label,node)=>h('label',{class:'f'},[h('span',label),node])
const inp=(v,set,ph='',type='text')=>h('input',{class:'input',type,value:v,placeholder:ph,onInput:e=>set(e.target.value)})
const area=(v,set,rows=4,ph='')=>h('textarea',{class:'input',rows,value:v,placeholder:ph,onInput:e=>set(e.target.value)})
const sel=(v,set,opts)=>h('select',{class:'input',value:v,onChange:e=>set(e.target.value)},opts.map(([val,t])=>h('option',{key:val,value:val},t)))
function memberChips(store,selected,toggle){return h('div',null,store.members.map(m=>h('button',{key:m.id,class:'chip'+(selected.includes(m.id)?' on':''),onClick:()=>toggle(m.id)},m.name+' · '+m.relation)))}
function photoPicker(store,selected,toggle){return h('div',{class:'grid g4'},store.photos.map(p=>h('button',{key:p.id,class:'photo',style:'text-align:left;outline:'+(selected.includes(p.id)?'3px solid var(--burgundy)':'none'),onClick:()=>toggle(p.id)},
 [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},(selected.includes(p.id)?'✓ ':'')+p.title)])))}
const toggleIn=(arr,id)=>arr.includes(id)?arr.filter(x=>x!==id):[...arr,id]
const daysUntil=d=>Math.ceil((new Date(d+'T00:00:00')-new Date(new Date().toDateString()))/86400000)
export const MemoryHubView={setup(){const store=useStore(),router=useRouter()
 const items=[['/stories','book','家庭故事','照片、声音与文字一起读',store.stories.length+' 篇'],['/graph','graph','家族图谱','三代人的关系',store.members.length+' 位家人'],['/map','map','记忆地图','家人的足迹',store.places.length+' 个地点'],['/capsules','capsule','时光胶囊','写给未来的信',store.capsules.length+' 个'],['/archive','archive','家庭档案','家书、老照片与证书',store.archives.length+' 件'],['/timeline','timeline','家庭时间轴','从曾祖辈到今天',''],['/anniversaries','calendar','纪念日','生日与重要日子',store.anniversaries.length+' 个'],['/heirlooms','gift','传家宝','有故事的物件',store.heirlooms.length+' 件']]
 return ()=>h('div',null,[head('记忆','把一家人的一生，慢慢收好。'),
  h('div',{class:'grid g3',style:'margin-top:20px'},items.map(([to,icon,t,d,n])=>h('button',{key:to,class:'card',style:'text-align:left',onClick:()=>router.push(to)},
   [h(Icon,{name:icon,size:27}),h('h3',{style:'margin-top:9px'},t),h('p',{class:'sub'},d),n?h('span',{class:'chip'},n):null])) )])}}
export const MapView={setup(){const store=useStore(),router=useRouter()
 const selId=ref(store.places[0]?.id),q=ref(''),memberFilter=ref(''),showForm=ref(false),editingId=ref('')
 const form=ref({name:'',desc:'',photos:[],members:[]}),viewer=ref(-1)
 const list=computed(()=>store.places.filter(p=>(!q.value||(p.name+(p.desc||'')).includes(q.value))&&(!memberFilter.value||(p.members||[]).includes(memberFilter.value))))
 const selPlace=computed(()=>store.places.find(p=>p.id===selId.value))
 function openForm(p){editingId.value=p?p.id:'';form.value=p?{name:p.name,desc:p.desc||'',photos:[...(p.photos||[])],members:[...(p.members||[])]}:{name:'',desc:'',photos:[],members:[]};showForm.value=true}
 function save(){if(!form.value.name.trim())return store.say('请填写地点名称')
  if(editingId.value){const p=store.places.find(x=>x.id===editingId.value);Object.assign(p,{name:form.value.name.trim(),desc:form.value.desc,photos:[...form.value.photos],members:[...form.value.members]});store.save();selId.value=p.id;store.say('地点已更新')}
  else{const p={id:nid('pl'),name:form.value.name.trim(),desc:form.value.desc||'新添加的家庭地点',x:15+Math.random()*70,y:20+Math.random()*60,photos:[...form.value.photos],members:[...form.value.members]}
   store.addPlace(p);selId.value=p.id;store.say('地点已添加（模拟地图）')}
  showForm.value=false}
 function del(p){store.ask({title:'删除地点「'+p.name+'」？',body:'只删除地图标记与关联，不删除照片本身。',ok:'删除',
  onOk:()=>{store.places=store.places.filter(x=>x.id!==p.id);store.save();selId.value=store.places[0]?.id;store.say('地点已删除')}})}
 return ()=>h('div',null,[h('div',{class:'between'},[head('记忆地图','故乡、老宅与走过的路。当前为模拟地图体验，预留地图服务接入接口。'),
   h('button',{class:'btn',onClick:()=>openForm(null)},'添加地点')]),
  h('div',{class:'row',style:'margin:14px 0;flex-wrap:wrap'},
   [h('input',{class:'input',placeholder:'搜索地点名称或描述',value:q.value,onInput:e=>q.value=e.target.value,style:'max-width:260px'}),
    h('select',{class:'input',style:'max-width:220px',value:memberFilter.value,onChange:e=>memberFilter.value=e.target.value},
     [h('option',{value:''},'按家人筛选：全部'),...store.members.map(m=>h('option',{key:m.id,value:m.id},m.name))]),
    h('span',{class:'muted'},list.value.length+' 个地点')]),
  showForm.value?h('div',{class:'card',style:'margin-bottom:18px'},[h('h3',editingId.value?'编辑地点':'添加地点'),
   field('地点名称 *',inp(form.value.name,v=>form.value.name=v,'例如：奶奶家院子')),
   field('描述',area(form.value.desc,v=>form.value.desc=v,2,'这个地方对家里有什么意义？')),
   h('p',{style:'font-weight:600'},'关联家人（多选）'),memberChips(store,form.value.members,id=>form.value.members=toggleIn(form.value.members,id)),
   h('p',{style:'font-weight:600;margin-top:12px'},'关联照片（多选，已选 '+form.value.photos.length+' 张）'),
   photoPicker(store,form.value.photos,id=>form.value.photos=toggleIn(form.value.photos,id)),
   h('div',{class:'row',style:'margin-top:14px'},[h('button',{class:'btn',onClick:save},editingId.value?'保存修改':'添加地点'),
    h('button',{class:'btn ghost',onClick:()=>showForm.value=false},'取消')])]):null,
  h('div',{class:'mapbox'},list.value.map(p=>h('button',{key:p.id,class:'pin',style:{left:p.x+'%',top:p.y+'%',opacity:selId.value===p.id?1:.75},onClick:()=>selId.value=p.id},'📍 '+p.name))),
  list.value.length?h('div',{style:'margin-top:14px'},list.value.map(p=>h('button',{key:p.id,class:'chip'+(selId.value===p.id?' on':''),onClick:()=>selId.value=p.id},p.name+'（'+(p.photos||[]).length+' 张照片）'))):h('div',{class:'empty'},'没有符合筛选的地点。'),
  selPlace.value?h('div',{class:'card',style:'margin-top:14px'},[
   h('div',{class:'between'},[h('div',null,[h('h3',selPlace.value.name),h('p',{class:'sub'},selPlace.value.desc||'')]),
    h('div',{class:'row'},[h('button',{class:'btn soft',onClick:()=>openForm(selPlace.value)},'编辑'),
     h('button',{class:'btn ghost',onClick:()=>del(selPlace.value)},'删除')])]),
   (selPlace.value.members||[]).length?h('p',{class:'sub'},'关联家人：'+selPlace.value.members.map(id=>store.member(id)?.name).filter(Boolean).join('、')):null,
   (selPlace.value.photos||[]).length?h('div',{class:'grid g4'},selPlace.value.photos.map(id=>store.photo(id)).filter(Boolean).map((p,i)=>h('div',{key:p.id,class:'photo',onClick:()=>viewer.value=i},
     [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)])))
   :h('p',{class:'sub'},'还没有关联照片，点「编辑」添加。'),
   h('button',{class:'btn ghost',style:'margin-top:12px',onClick:()=>router.push('/ai/interview')},'围绕这个地点发起采访')]):null,
  viewer.value>=0&&selPlace.value?h(PhotoViewer,{photos:(selPlace.value.photos||[]).map(id=>store.photo(id)).filter(Boolean),index:viewer.value,onClose:()=>viewer.value=-1}):null])}}
export const CapsulesView={setup(){const store=useStore()
 const show=ref(false),editingId=ref(''),expanded=ref(''),err=ref('')
 const form=ref({title:'',to:'m6',openDate:'2030-01-01',body:'',photos:[]})
 function openForm(c){editingId.value=c?c.id:'';err.value=''
  form.value=c?{title:c.title,to:c.to,openDate:c.openDate,body:c.body,photos:[...(c.photos||[])]}:{title:'',to:store.members[0]?.id||'',openDate:'2030-01-01',body:'',photos:[]};show.value=true}
 function save(){err.value=''
  if(!form.value.title.trim()){err.value='请填写胶囊标题。';return}
  if(!form.value.body.trim()){err.value='请写下想说的话。';return}
  if(!form.value.openDate){err.value='请选择开启日期。';return}
  if(editingId.value){const c=store.capsules.find(x=>x.id===editingId.value)
   Object.assign(c,{title:form.value.title.trim(),to:form.value.to,openDate:form.value.openDate,body:form.value.body,photos:[...form.value.photos],sealed:daysUntil(form.value.openDate)>0})
   store.save();store.say('胶囊已更新')}
  else{store.addCapsule({id:nid('c'),title:form.value.title.trim(),to:form.value.to,openDate:form.value.openDate,body:form.value.body,photos:[...form.value.photos],sealed:daysUntil(form.value.openDate)>0,from:store.user.name})
   store.say(daysUntil(form.value.openDate)>0?'胶囊已封存，到期前不可打开':'胶囊已创建（开启日期已到，可立即打开）')}
  show.value=false}
 function open(c){const d=daysUntil(c.openDate)
  if(d>0){expanded.value=c.id;store.say(`还没到开启时间：${c.openDate}，还有 ${d} 天（模拟也不绕过时间限制）`);return}
  c.sealed=false;store.save();expanded.value=c.id}
 function del(c){store.ask({title:'删除胶囊「'+c.title+'」？',body:'删除后不可恢复。',ok:'删除',
  onOk:()=>{store.capsules=store.capsules.filter(x=>x.id!==c.id);store.save();store.say('胶囊已删除')}})}
 return ()=>h('div',null,[h('div',{class:'between'},[head('时光胶囊','把今天的话，留给未来的家人。到期前不可打开，模拟也不绕过。'),
   h('button',{class:'btn',onClick:()=>openForm(null)},'创建胶囊')]),
  show.value?h('div',{class:'card',style:'margin:16px 0'},[h('h3',editingId.value?'编辑胶囊':'创建时光胶囊'),
   field('标题 *',inp(form.value.title,v=>form.value.title=v,'例如：写给小满的十八岁')),
   field('接收人',sel(form.value.to,v=>form.value.to=v,store.members.map(m=>[m.id,m.name+'（'+m.relation+'）']))),
   field('开启日期 *',inp(form.value.openDate,v=>form.value.openDate=v,'','date')),
   h('p',{class:'muted'},form.value.openDate?(daysUntil(form.value.openDate)>0?`距离开启还有 ${daysUntil(form.value.openDate)} 天，封存后到期前不可查看正文。`:'开启日期已到或已过，保存后可立即打开。'):''),
   field('想说的话 *',area(form.value.body,v=>form.value.body=v,4,'写给未来家人的话')),
   h('p',{style:'font-weight:600'},'附带照片（多选，已选 '+form.value.photos.length+' 张）'),
   photoPicker(store,form.value.photos,id=>form.value.photos=toggleIn(form.value.photos,id)),
   err.value?h('p',{style:'color:var(--danger)'},err.value):null,
   h('div',{class:'row',style:'margin-top:14px'},[h('button',{class:'btn',onClick:save},editingId.value?'保存修改':'封存胶囊'),
    h('button',{class:'btn ghost',onClick:()=>show.value=false},'取消')])]):null,
  h('div',{class:'grid g2',style:'margin-top:18px'},store.capsules.map(c=>{const d=daysUntil(c.openDate),locked=d>0
   return h('div',{key:c.id,class:'card'},[h(Icon,{name:'capsule',size:30}),h('h3',{style:'margin-top:8px'},c.title),
    h('p',{class:'sub'},`来自 ${c.from} · 写给 ${store.member(c.to)?.name||''} · ${c.openDate} 开启`),
    h('p',locked?`尚未开启，还有 ${d} 天。正文已封存，不可提前查看。`:(c.sealed?'已到开启时间，可以打开了。':c.body)),
    expanded.value===c.id&&!locked?h('div',null,[h('p',{style:'white-space:pre-line'},c.body),
     (c.photos||[]).length?h('div',{class:'grid g4'},c.photos.map(id=>store.photo(id)).filter(Boolean).map(p=>h('div',{key:p.id,class:'photo'},[h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)]))):null]):null,
    h('div',{class:'row',style:'margin-top:10px;flex-wrap:wrap'},[
     h('button',{class:'btn soft',onClick:()=>open(c)},locked?'尝试开启（会被拦截）':(expanded.value===c.id?'收起':'打开查看')),
     h('button',{class:'btn ghost',onClick:()=>openForm(c)},'编辑'),
     h('button',{class:'btn ghost',onClick:()=>del(c)},'删除')])])}))])}}
export const ArchiveView={setup(){const store=useStore(),router=useRouter()
 const cats=[['全部档案','archive'],['重要证件','shield'],['证书荣誉','award'],['历史文件','file'],['珍贵照片','image'],['家庭故事','book'],['人物档案','users'],['录音档案','mic'],['视频档案','play'],['传家宝','gift'],['家庭大事记','timeline']]
 const alias={'证书':'证书荣誉','家书':'历史文件','老照片':'珍贵照片','家庭文档':'历史文件','家庭证书':'证书荣誉'}
 const norm=a=>alias[a.type]||a.type
 const cat=ref('全部档案'),q=ref(''),show=ref(false),editingId=ref(''),detailId=ref(''),sideOpen=ref(false)
 const form=ref({title:'',type:'历史文件',date:new Date().toISOString().slice(0,10),cover:'',permission:'全家可见',desc:'',members:[],uploader:''})
 const count=c=>c==='全部档案'?store.archives.length:store.archives.filter(a=>norm(a)===c).length
 const list=computed(()=>store.archives.filter(a=>(cat.value==='全部档案'||norm(a)===cat.value)&&(!q.value||(a.title+norm(a)+(a.desc||'')+(a.uploader||'')).includes(q.value))))
 const detail=computed(()=>store.archives.find(a=>a.id===detailId.value))
 const catIcon=t=>(cats.find(c=>c[0]===t)||[])[1]||'file'
 function openForm(a){editingId.value=a?a.id:''
  form.value=a?{title:a.title,type:norm(a),date:a.date,cover:a.cover||'',permission:a.permission||'全家可见',desc:a.desc||'',members:[...(a.members||[])],uploader:a.uploader||''}
   :{title:'',type:cat.value==='全部档案'?'历史文件':cat.value,date:new Date().toISOString().slice(0,10),cover:store.photos[0]?.id||'',permission:'全家可见',desc:'',members:[],uploader:store.user.name};show.value=true}
 function save(){if(!form.value.title.trim())return store.say('请填写档案标题')
  if(editingId.value){const a=store.archives.find(x=>x.id===editingId.value);Object.assign(a,{...form.value,title:form.value.title.trim(),members:[...form.value.members]});store.save();store.say('档案已更新')}
  else{store.addArchive({id:nid('ar'),...form.value,title:form.value.title.trim(),members:[...form.value.members]});store.say('档案已新建')}
  show.value=false}
 function del(a){store.ask({title:'删除档案「'+a.title+'」？',body:'删除后不可恢复（体验模式）。',ok:'删除',
  onOk:()=>{store.archives=store.archives.filter(x=>x.id!==a.id);store.save();detailId.value='';store.say('档案已删除')}})}
 const formNode=()=>show.value?h('div',{class:'card',style:'margin:16px 0'},[h('h3',editingId.value?'编辑档案':'添加档案'),
   field('标题 *',inp(form.value.title,v=>form.value.title=v)),
   h('div',{class:'grid g2'},[field('分类',sel(form.value.type,v=>form.value.type=v,cats.slice(1).map(c=>[c[0],c[0]]))),
    field('日期',inp(form.value.date,v=>form.value.date=v,'','date'))]),
   h('div',{class:'grid g2'},[field('封面照片',sel(form.value.cover,v=>form.value.cover=v,store.photos.map(p=>[p.id,p.title]))),
    field('可见权限',sel(form.value.permission,v=>form.value.permission=v,[['全家可见','全家可见'],['仅管理员','仅管理员'],['仅自己','仅自己']]))]),
   field('描述',area(form.value.desc,v=>form.value.desc=v,3,'这件档案的来历')),
   h('p',{style:'font-weight:600'},'关联家人（多选）'),memberChips(store,form.value.members,id=>form.value.members=toggleIn(form.value.members,id)),
   h('div',{class:'row',style:'margin-top:14px'},[h('button',{class:'btn',onClick:save},editingId.value?'保存修改':'添加档案'),
    h('button',{class:'btn ghost',onClick:()=>show.value=false},'取消')])]):null
 const detailNode=()=>detail.value?h('div',{class:'card',style:'margin:16px 0'},[
   h('div',{class:'between'},[h('h3',detail.value.title),
    h('div',{class:'row'},[h('button',{class:'btn soft',onClick:()=>openForm(detail.value)},'编辑'),
     h('button',{class:'btn ghost',onClick:()=>del(detail.value)},'删除'),
     h('button',{class:'btn ghost',onClick:()=>detailId.value=''},'关闭')])]),
   store.photo(detail.value.cover)?h(SafeImg,{src:store.photo(detail.value.cover).src,alt:detail.value.title,style:'border-radius:14px;width:100%;aspect-ratio:16/9;object-fit:cover;margin:10px 0'}):null,
   h('p',{class:'sub'},`${norm(detail.value)} · ${detail.value.uploader||'家人'}上传 · ${detail.value.date}`),
   h('p',detail.value.desc||'暂无描述，点「编辑」补充来历。'),
   (detail.value.members||[]).length?h('p',{class:'sub'},'关联家人：'+detail.value.members.map(id=>store.member(id)?.name).filter(Boolean).join('、')):null,
   field('可见权限',sel(detail.value.permission||'全家可见',v=>{detail.value.permission=v;store.save();store.say('权限已改为 '+v)},
    [['全家可见','全家可见'],['仅管理员','仅管理员'],['仅自己','仅自己']]))]):null
 return ()=>h('div',null,[h('div',{class:'between'},[head('家庭档案','证件、证书、历史文件与故事，分类长期保存。'),
   h('div',{class:'row'},[h('button',{class:'btn ghost ai-side-toggle',onClick:()=>sideOpen.value=!sideOpen.value},'分类'),
    h('button',{class:'btn',onClick:()=>openForm(null)},[h(Icon,{name:'plus',size:17}),'添加档案'])])]),
  h('div',{class:'archive-wrap'},[
   h('nav',{class:'cat-list'+(sideOpen.value?' open':''),'aria-label':'档案分类'},cats.map(([c,icon])=>
    h('button',{key:c,class:cat.value===c?'on':'',onClick:()=>{cat.value=c;sideOpen.value=false}},
     [h(Icon,{name:icon,size:20}),h('span',{style:'flex:1'},c),h('span',{class:'cat-count'},count(c))]))),
   h('section',{class:'archive-main'},[
    h('div',{class:'ai-search',style:'max-width:420px'},[h(Icon,{name:'search',size:17}),
     h('input',{value:q.value,placeholder:'搜索档案标题、分类、上传成员',onInput:e=>q.value=e.target.value})]),
    formNode(),detailNode(),
    list.value.length?h('div',null,list.value.map(a=>h('div',{key:a.id,class:'file-row'},[
     h('div',{class:'file-ic'},h(Icon,{name:catIcon(norm(a)),size:22})),
     h('div',{style:'min-width:0;flex:1'},[h('b',a.title),h('span',{class:'file-desc'},a.desc||norm(a))]),
     h('div',{class:'file-right'},[h('span',{class:'muted'},`${a.uploader||'家人'}上传 · ${a.date}`),
      h('span',{class:'chip',style:'margin:0'},a.permission||'全家可见'),
      h('button',{class:'btn soft',onClick:()=>detailId.value=a.id},a.permission==='仅管理员'?'解锁查看':'预览'),
      h('button',{class:'btn ghost','aria-label':'更多操作',onClick:()=>openForm(a)},'编辑')])])))
    :h('div',{class:'empty'},'这个分类下还没有档案，点「添加档案」收进来。')])])])}}
export const StoriesView={setup(){const store=useStore(),router=useRouter()
 const show=ref(false),tab=ref('最新故事'),q=ref('')
 const form=ref({title:'',body:'',members:[],place:'',cover:''})
 const list=computed(()=>{let l=tab.value==='收藏故事'?store.stories.filter(s=>s.fav)
   :tab.value==='我的故事'?store.stories.filter(s=>s.author===store.user.name)
   :tab.value==='家人故事'?store.stories.filter(s=>s.author!==store.user.name):store.stories
  return q.value?l.filter(s=>(s.title+s.body+s.author).includes(q.value)):l})
 function create(){if(!form.value.title.trim()||!form.value.body.trim())return store.say('请填写标题和正文')
  const s=store.addStory({id:nid('s'),title:form.value.title.trim(),body:form.value.body,author:store.user.name,
   date:new Date().toISOString().slice(0,10),cover:form.value.cover||store.photos[0]?.id,members:[...form.value.members],place:form.value.place,fav:false,comments:[]})
  show.value=false;form.value={title:'',body:'',members:[],place:'',cover:''};router.push('/stories/'+s.id)}
 return ()=>h('div',null,[h('div',{class:'between'},[head('家庭故事','照片、声音与文字，一起读。'),
   h('div',{class:'row'},[h('button',{class:'btn ghost',onClick:()=>router.push('/ai/organize')},'AI 整理故事'),
    h('button',{class:'btn',onClick:()=>{show.value=!show.value;if(!form.value.cover)form.value.cover=store.photos[0]?.id||''}},'写新故事')])]),
  h('div',{class:'row',style:'margin:12px 0;flex-wrap:wrap'},[
   ...['最新故事','家人故事','我的故事','收藏故事'].map(t=>h('button',{key:t,class:'chip'+(tab.value===t?' on':''),onClick:()=>tab.value=t},t)),
   h('input',{class:'input',placeholder:'搜索故事',value:q.value,onInput:e=>q.value=e.target.value,style:'max-width:220px'})]),
  show.value?h('div',{class:'card',style:'margin-bottom:18px'},[h('h3','新建故事'),
   field('标题 *',inp(form.value.title,v=>form.value.title=v)),
   field('正文 *',area(form.value.body,v=>form.value.body=v,5,'把这件事讲给家人听')),
   h('p',{style:'font-weight:600'},'关联人物（多选）'),memberChips(store,form.value.members,id=>form.value.members=toggleIn(form.value.members,id)),
   h('div',{class:'grid g2'},[field('关联地点',sel(form.value.place,v=>form.value.place=v,[['','不关联地点'],...store.places.map(p=>[p.name,p.name])])),
    field('封面照片',sel(form.value.cover,v=>form.value.cover=v,store.photos.map(p=>[p.id,p.title])))]),
   form.value.cover&&store.photo(form.value.cover)?h(SafeImg,{src:store.photo(form.value.cover).src,alt:'封面预览',style:'border-radius:12px;width:100%;max-width:420px;aspect-ratio:16/9;object-fit:cover'}):null,
   h('div',{class:'row',style:'margin-top:14px'},[h('button',{class:'btn',onClick:create},'发布故事'),
    h('button',{class:'btn ghost',onClick:()=>show.value=false},'取消（草稿保留在表单中）')])]):null,
  list.value.length?h('div',{class:'grid g3'},list.value.map(s=>h('button',{key:s.id,class:'card',style:'text-align:left;padding:0;overflow:hidden',onClick:()=>router.push('/stories/'+s.id)},
   [store.photo(s.cover)?h(SafeImg,{src:store.photo(s.cover).src,alt:s.title,style:'aspect-ratio:16/9;object-fit:cover;width:100%'}):null,
    h('div',{style:'padding:18px'},[h('h3',s.title+(s.fav?' ♥':'')),h('p',{class:'sub'},s.author+' · '+s.date+(s.place?' · '+s.place:'')),h('p',s.body.slice(0,60)+'…'),
     h('p',{class:'muted'},(s.comments||[]).length+' 条留言')])])))
  :h('div',{class:'empty'},'这里还没有故事，写下第一个吧。')])}}
export const StoryDetailView={setup(){const store=useStore(),route=useRoute(),router=useRouter()
 const comment=ref(''),editing=ref(false),shareOpen=ref(false),shareScope=ref('family'),copied=ref('')
 const form=ref({title:'',body:'',cover:'',members:[],place:''})
 const playing=ref(false),progress=ref(0),timer=ref(null)
 const s=computed(()=>store.stories.find(x=>x.id===route.params.id))
 function addComment(){if(!comment.value.trim())return
  s.value.comments=s.value.comments||[];s.value.comments.push({by:store.user.name,text:comment.value.trim(),at:new Date().toISOString().slice(0,10)})
  comment.value='';store.save();store.say('留言已发布')}
 function openEdit(){form.value={title:s.value.title,body:s.value.body,cover:s.value.cover,members:[...(s.value.members||[])],place:s.value.place||''};editing.value=true}
 function saveEdit(){if(!form.value.title.trim()||!form.value.body.trim())return store.say('标题和正文不能为空')
  Object.assign(s.value,{title:form.value.title.trim(),body:form.value.body,cover:form.value.cover,members:[...form.value.members],place:form.value.place})
  store.save();editing.value=false;store.say('故事已更新')}
 function delStory(){store.ask({title:'删除这篇故事？',body:'删除后不可恢复（体验模式）。',ok:'删除',
  onOk:()=>{store.stories=store.stories.filter(x=>x.id!==s.value.id);store.save();router.push('/stories');store.say('故事已删除')}})}
 function togglePlay(){playing.value=!playing.value;clearInterval(timer.value)
  if(playing.value)timer.value=setInterval(()=>{progress.value+=4;if(progress.value>=100){progress.value=0;playing.value=false;clearInterval(timer.value)}},300)}
 onUnmounted(()=>clearInterval(timer.value))
 const shareLink=computed(()=>s.value?location.origin+location.pathname+'#/stories/'+s.value.id+'?share='+(shareScope.value==='family'?'family':'link'):'')
 return ()=>s.value?h('article',{style:'max-width:820px;margin:0 auto'},[
  h('div',{class:'between'},[h('button',{class:'btn ghost',onClick:()=>router.push('/stories')},'← 家庭故事'),
   h('div',{class:'row'},[h('button',{class:'btn soft',onClick:openEdit},'编辑故事'),h('button',{class:'btn ghost',onClick:delStory},'删除')])]),
  editing.value?h('div',{class:'card',style:'margin:16px 0'},[h('h3','编辑故事'),
   field('标题 *',inp(form.value.title,v=>form.value.title=v)),
   field('正文 *',area(form.value.body,v=>form.value.body=v,7)),
   h('p',{style:'font-weight:600'},'关联人物（多选）'),memberChips(store,form.value.members,id=>form.value.members=toggleIn(form.value.members,id)),
   h('div',{class:'grid g2'},[field('关联地点',sel(form.value.place,v=>form.value.place=v,[['','不关联地点'],...store.places.map(p=>[p.name,p.name])])),
    field('封面照片',sel(form.value.cover,v=>form.value.cover=v,store.photos.map(p=>[p.id,p.title])))]),
   h('div',{class:'row'},[h('button',{class:'btn',onClick:saveEdit},'保存修改'),h('button',{class:'btn ghost',onClick:()=>editing.value=false},'取消')])]):null,
  h('h1',{style:'margin-top:16px'},s.value.title),
  h('p',{class:'sub'},`${s.value.author} · ${s.value.date}${s.value.place?' · '+s.value.place:''} · 关联：${(s.value.members||[]).map(id=>store.member(id)?.name).filter(Boolean).join('、')||'未关联'}`),
  store.photo(s.value.cover)?h(SafeImg,{src:store.photo(s.value.cover).src,alt:s.value.title,style:'border-radius:20px;width:100%;aspect-ratio:16/9;object-fit:cover;margin:16px 0'}):null,
  (s.value.photos||[]).length>1?h('div',{class:'grid g4'},s.value.photos.map(id=>store.photo(id)).filter(Boolean).map(p=>h('div',{key:p.id,class:'photo'},[h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)]))):null,
  h('p',{style:'font-size:17px;line-height:1.9;white-space:pre-line'},s.value.body),
  h('div',{class:'card',style:'margin:18px 0'},[h('div',{class:'row'},[
    h('button',{class:'btn soft',onClick:togglePlay},playing.value?'⏸ 暂停原声（模拟）':'▶ 听原声（模拟）'),
    h('span',{class:'muted'},playing.value?'播放中 '+progress.value+'%':'原声为模拟播放状态，真实录音待接入')]),
   h('div',{class:'progress',style:'margin-top:10px'},[h('i',{style:'width:'+progress.value+'%'})])]),
  h('div',{class:'row',style:'margin:18px 0;flex-wrap:wrap'},[
   h('button',{class:'btn soft',onClick:()=>{s.value.fav=!s.value.fav;store.save();store.say(s.value.fav?'已收藏':'已取消收藏')}},s.value.fav?'♥ 已收藏':'收藏故事'),
   h('button',{class:'btn ghost',onClick:()=>shareOpen.value=!shareOpen.value},'分享'),
   h('button',{class:'btn ghost',onClick:()=>router.push('/ai/interview')},'围绕这篇故事采访')]),
  shareOpen.value?h('div',{class:'card',style:'margin-bottom:18px'},[h('h3','分享这篇故事（模拟）'),
   field('分享范围',sel(shareScope.value,v=>shareScope.value=v,[['family','仅家庭成员'],['link','持有链接的人（需在隐私设置允许家庭外分享）']])),
   shareScope.value==='link'&&!store.settings.privacyShare?h('p',{style:'color:var(--warn)'},'你尚未在「设置 → 隐私」允许家庭外分享，链接分享当前不可用。'):null,
   field('分享链接',h('input',{class:'input',readonly:true,value:shareLink.value})),
   h('div',{class:'row'},[h('button',{class:'btn soft',disabled:shareScope.value==='link'&&!store.settings.privacyShare,
     onClick:()=>{navigator.clipboard?.writeText(shareLink.value);copied.value='链接已复制（模拟分享，不发送真实数据）。'}},'复制链接'),
    h('button',{class:'btn ghost',onClick:()=>router.push('/settings?tab=privacy')},'隐私设置')]),
   copied.value?h('p',{class:'sub'},copied.value):null]):null,
  h('h2','家人留言'),
  (s.value.comments||[]).length?s.value.comments.map((c,i)=>h('div',{key:i,class:'listitem'},[h('b',c.by),
    h('span',{style:'flex:1'},c.text),c.at?h('span',{class:'muted'},c.at):null,
    c.by===store.user.name?h('button',{class:'btn ghost',onClick:()=>{s.value.comments.splice(i,1);store.save()}},'删除'):null]))
   :h('p',{class:'sub'},'还没有留言，写下第一句吧。'),
  h('div',{class:'row',style:'margin-top:12px'},[h('input',{class:'input',value:comment.value,onInput:e=>comment.value=e.target.value,placeholder:'写一句留言',onKeydown:e=>e.key==='Enter'&&addComment()}),
   h('button',{class:'btn',onClick:addComment},'留言')])])
  :h('div',{class:'empty'},[h('p','故事不存在'),h('button',{class:'btn',onClick:()=>router.push('/stories')},'回到家庭故事')])}}
export const TimelineView={setup(){const store=useStore(),router=useRouter(),type=ref('全部'),q=ref('')
 const events=computed(()=>[...store.members.filter(m=>m.birth).map(m=>({date:m.birth,text:m.name+' 出生',kind:'家人',to:'/members/'+m.id})),
  ...store.photos.map(p=>({date:p.date,text:p.title+' · '+p.place,kind:'照片',to:'/photos'})),
  ...store.stories.map(s=>({date:s.date,text:'故事《'+s.title+'》',kind:'故事',to:'/stories/'+s.id})),
  ...store.anniversaries.map(a=>({date:a.date,text:a.title,kind:'纪念日',to:'/anniversaries'})),
  ...store.archives.map(a=>({date:a.date,text:'档案《'+a.title+'》',kind:'档案',to:'/archive'}))]
  .filter(e=>(type.value==='全部'||e.kind===type.value)&&(!q.value||e.text.includes(q.value)))
  .sort((a,b)=>a.date.localeCompare(b.date)))
 const decades=computed(()=>{const m={};events.value.forEach(e=>{const d=e.date.slice(0,3)+'0年代';m[d]=(m[d]||0)+1});return Object.entries(m).sort()})
 const maxD=computed(()=>Math.max(1,...decades.value.map(([,n])=>n)))
 return ()=>h('div',null,[head('家庭时间轴','从曾祖辈到今天，一条线看完。点任意一条可跳转。'),
  h('div',{class:'row',style:'margin:12px 0;flex-wrap:wrap'},[
   ...['全部','家人','照片','故事','纪念日','档案'].map(t=>h('button',{key:t,class:'chip'+(type.value===t?' on':''),onClick:()=>type.value=t},t)),
   h('input',{class:'input',placeholder:'搜索事件',value:q.value,onInput:e=>q.value=e.target.value,style:'max-width:220px'})]),
  h('h2','家族年轮'),h('div',{class:'card'},decades.value.length?decades.value.map(([d,n])=>h('div',{key:d,class:'listitem'},
    [h('b',{style:'width:90px'},d),h('div',{class:'progress',style:'flex:1'},[h('i',{style:'width:'+Math.round(n/maxD.value*100)+'%'} )]),h('span',{class:'muted'},n+' 条')]))
   :h('p',{class:'sub'},'当前筛选下没有事件。')),
  h('h2','时间轴（'+events.value.length+' 条）'),
  h('div',{class:'card'},events.value.length?events.value.map((e,i)=>h('button',{key:i,class:'listitem',onClick:()=>router.push(e.to)},
    [h(Icon,{name:'clock'}),h('b',e.date),h('span',{class:'chip'},e.kind),h('span',{style:'flex:1;text-align:left'},e.text),h(Icon,{name:'chev'})]))
   :h('p',{class:'sub'},'没有符合筛选的事件。'))])}}
export const AnniversariesView={setup(){const store=useStore()
 const show=ref(false),editingId=ref('')
 const form=ref({title:'',date:'',kind:'纪念日',member:'',remind:true,remindDays:store.settings.remindDays??3})
 const list=computed(()=>[...store.anniversaries].sort((a,b)=>daysUntil(a.date)-daysUntil(b.date)))
 function openForm(a){editingId.value=a?a.id:''
  form.value=a?{title:a.title,date:a.date,kind:a.kind,member:a.member||'',remind:a.remind!==false,remindDays:a.remindDays??3}
   :{title:'',date:'',kind:'纪念日',member:'',remind:true,remindDays:store.settings.remindDays??3};show.value=true}
 function save(){if(!form.value.title.trim()||!form.value.date)return store.say('请填写名称和日期')
  if(editingId.value){Object.assign(store.anniversaries.find(x=>x.id===editingId.value),{...form.value,title:form.value.title.trim()});store.save();store.say('纪念日已更新')}
  else{store.anniversaries.push({id:nid('an'),...form.value,title:form.value.title.trim()});store.save();store.say('纪念日已添加')}
  show.value=false}
 function del(a){store.ask({title:'删除「'+a.title+'」？',body:'删除后不再提醒。',ok:'删除',
  onOk:()=>{store.anniversaries=store.anniversaries.filter(x=>x.id!==a.id);store.save()}})}
 return ()=>h('div',null,[h('div',{class:'between'},[head('纪念日与生日','重要的日子，提前想起来。'),
   h('button',{class:'btn',onClick:()=>openForm(null)},'添加纪念日')]),
  show.value?h('div',{class:'card',style:'margin:16px 0'},[h('h3',editingId.value?'编辑纪念日':'添加纪念日'),
   field('名称 *',inp(form.value.title,v=>form.value.title=v,'例如：奶奶生日')),
   h('div',{class:'grid g2'},[field('日期 *',inp(form.value.date,v=>form.value.date=v,'','date')),
    field('类型',sel(form.value.kind,v=>form.value.kind=v,[['生日','生日'],['纪念日','纪念日'],['家庭聚会','家庭聚会'],['其他','其他']]))]),
   field('关联家人',sel(form.value.member,v=>form.value.member=v,[['','不关联'],...store.members.map(m=>[m.id,m.name+' · '+m.relation])])),
   h('label',{class:'row'},[h('input',{type:'checkbox',checked:form.value.remind,onChange:e=>form.value.remind=e.target.checked}),h('span','提前提醒我')]),
   form.value.remind?field('提前天数',sel(String(form.value.remindDays),v=>form.value.remindDays=Number(v),[['0','当天'],['1','提前 1 天'],['3','提前 3 天'],['7','提前 7 天'],['30','提前 30 天']])):null,
   h('div',{class:'row',style:'margin-top:12px'},[h('button',{class:'btn',onClick:save},editingId.value?'保存修改':'添加'),
    h('button',{class:'btn ghost',onClick:()=>show.value=false},'取消')])]):null,
  h('div',{class:'card',style:'margin-top:16px'},list.value.length?list.value.map(a=>{const d=daysUntil(a.date)
   return h('div',{key:a.id,class:'listitem'},[h(Icon,{name:'calendar'}),
    h('span',{style:'flex:1'},[h('b',a.title),h('div',{class:'muted'},a.kind+' · '+a.date+(a.member&&store.member(a.member)?' · '+store.member(a.member).name:'')+(a.remind===false?' · 不提醒':' · 提前 '+(a.remindDays??3)+' 天提醒'))]),
    h('span',{class:'chip'+(d>=0&&d<=30?' on':'')},d===0?'就是今天':d>0?'还有 '+d+' 天':'已过 '+(-d)+' 天'),
    h('button',{class:'btn soft',onClick:()=>openForm(a)},'编辑'),h('button',{class:'btn ghost',onClick:()=>del(a)},'删除')])})
   :h('p',{class:'sub'},'还没有纪念日。'))])}}
export const HeirloomsView={setup(){const store=useStore(),router=useRouter()
 const show=ref(false),editingId=ref(''),detailId=ref('')
 const form=ref({title:'',from:'',keeper:'',desc:'',cover:''})
 function openForm(x){editingId.value=x?x.id:''
  form.value=x?{title:x.title,from:x.from,keeper:x.keeper||'',desc:x.desc,cover:x.cover}
   :{title:'',from:store.user.name,keeper:store.user.name,desc:'',cover:store.photos[0]?.id||''};show.value=true}
 function save(){if(!form.value.title.trim())return store.say('请填写传家宝名称')
  if(editingId.value){Object.assign(store.heirlooms.find(x=>x.id===editingId.value),{...form.value,title:form.value.title.trim()});store.save();store.say('传家宝已更新')}
  else{store.heirlooms.unshift({id:nid('h'),...form.value,title:form.value.title.trim()});store.save();store.say('传家宝已登记')}
  show.value=false}
 function del(x){store.ask({title:'删除传家宝「'+x.title+'」？',body:'只删除登记记录，不影响实物。',ok:'删除',
  onOk:()=>{store.heirlooms=store.heirlooms.filter(y=>y.id!==x.id);store.save();detailId.value=''}})}
 return ()=>h('div',null,[h('div',{class:'between'},[head('传家宝','物件会旧，故事不会。'),
   h('button',{class:'btn',onClick:()=>openForm(null)},'登记传家宝')]),
  show.value?h('div',{class:'card',style:'margin:16px 0'},[h('h3',editingId.value?'编辑传家宝':'登记传家宝'),
   field('名称 *',inp(form.value.title,v=>form.value.title=v,'例如：奶奶的银手镯')),
   h('div',{class:'grid g2'},[field('来自（上一任保管人）',sel(form.value.from,v=>form.value.from=v,store.members.map(m=>[m.name,m.name+' · '+m.relation]))),
    field('现保管人',sel(form.value.keeper,v=>form.value.keeper=v,store.members.map(m=>[m.name,m.name+' · '+m.relation]))) ]),
   field('背后的故事',area(form.value.desc,v=>form.value.desc=v,4,'它从哪里来，陪家里走过什么？')),
   field('照片',sel(form.value.cover,v=>form.value.cover=v,store.photos.map(p=>[p.id,p.title]))),
   form.value.cover&&store.photo(form.value.cover)?h(SafeImg,{src:store.photo(form.value.cover).src,alt:'预览',style:'border-radius:12px;width:100%;max-width:420px;aspect-ratio:16/9;object-fit:cover'}):null,
   h('div',{class:'row',style:'margin-top:14px'},[h('button',{class:'btn',onClick:save},editingId.value?'保存修改':'登记'),
    h('button',{class:'btn ghost',onClick:()=>show.value=false},'取消')])]):null,
  h('div',{class:'grid g2',style:'margin-top:18px'},store.heirlooms.map(x=>h('div',{key:x.id,class:'card'},
   [store.photo(x.cover)?h(SafeImg,{src:store.photo(x.cover).src,alt:x.title,style:'border-radius:12px;aspect-ratio:16/9;object-fit:cover;width:100%'}):null,
    h('h3',{style:'margin-top:12px'},x.title),
    h('p',{class:'sub'},'来自 '+x.from+(x.keeper?' · 现由 '+x.keeper+' 保管':'')),
    h('p',detailId.value===x.id?x.desc:(x.desc||'').slice(0,60)+((x.desc||'').length>60?'…':'')),
    h('div',{class:'row',style:'flex-wrap:wrap'},[
     h('button',{class:'btn soft',onClick:()=>detailId.value=detailId.value===x.id?'':x.id},detailId.value===x.id?'收起':'查看完整故事'),
     h('button',{class:'btn ghost',onClick:()=>openForm(x)},'编辑'),
     h('button',{class:'btn ghost',onClick:()=>del(x)},'删除'),
     h('button',{class:'btn ghost',onClick:()=>router.push('/ai/interview')},'采访它的故事')])])))])}}
</script>
