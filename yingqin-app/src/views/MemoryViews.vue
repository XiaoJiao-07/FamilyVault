<script>
import { ref, computed, h } from 'vue'; import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'; import { useStore, nid } from '../store.js'
const fb=e=>{e.target.src='https://picsum.photos/seed/'+Math.random()+'/900/675'}
const head=(t,s)=>h('div',null,[h('h1',t),h('p',{class:'sub'},s)])
export const MemoryHubView={setup(){const router=useRouter()
 const items=[['/stories','book','家庭故事','照片、声音与文字一起读'],['/graph','graph','家族图谱','三代人的关系'],['/map','map','记忆地图','家人的足迹'],['/capsules','capsule','时光胶囊','写给未来的信'],['/archive','archive','家庭档案','家书、老照片与证书'],['/timeline','timeline','家庭时间轴','从曾祖辈到今天'],['/anniversaries','calendar','纪念日','生日与重要日子'],['/heirlooms','gift','传家宝','有故事的物件']]
 return ()=>h('div',null,[head('记忆','把一家人的一生，慢慢收好。'),
  h('div',{class:'grid g3',style:'margin-top:20px'},items.map(([to,icon,t,d])=>h('button',{key:to,class:'card',style:'text-align:left',onClick:()=>router.push(to)},
   [h(Icon,{name:icon,size:27}),h('h3',{style:'margin-top:9px'},t),h('p',{class:'sub'},d)])))])}}
export const MapView={setup(){const store=useStore(),sel=ref(store.places[0]),name=ref(''),q=ref('')
 const list=computed(()=>store.places.filter(p=>!q.value||p.name.includes(q.value)))
 function add(){if(!name.value.trim())return store.say('请填写地点名称')
  const p={id:nid('pl'),name:name.value,x:20+Math.random()*60,y:25+Math.random()*50,desc:'新添加的家庭地点',photos:[]};store.addPlace(p);sel.value=p;name.value='';store.say('地点已添加（模拟地图，真实地图服务待接入）')}
 return ()=>h('div',null,[head('记忆地图','故乡、老宅与走过的路。当前为模拟地图体验，预留地图服务接入接口。'),
  h('div',{class:'row',style:'margin:14px 0'},[h('input',{class:'input',placeholder:'搜索地点',value:q.value,onInput:e=>q.value=e.target.value,style:'max-width:240px'}),
   h('input',{class:'input',placeholder:'新地点名称',value:name.value,onInput:e=>name.value=e.target.value,style:'max-width:240px'}),
   h('button',{class:'btn',onClick:add},'添加地点')]),
  h('div',{class:'mapbox'},list.value.map(p=>h('button',{key:p.id,class:'pin',style:{left:p.x+'%',top:p.y+'%'},onClick:()=>sel.value=p},'📍 '+p.name))),
  sel.value?h('div',{class:'card',style:'margin-top:18px'},[h('h3',sel.value.name),h('p',{class:'sub'},sel.value.desc),
   h('div',{class:'grid g4'},(sel.value.photos||[]).map(id=>{const p=store.photo(id);return p?h('div',{key:id,class:'photo'},[h('img',{src:p.src,alt:p.title,loading:'lazy',onError:fb}),h('div',{class:'cap'},p.title)]):null}))]):null])}}
export const CapsulesView={setup(){const store=useStore(),show=ref(false),form=ref({title:'',to:'m6',openDate:'2030-01-01',body:''})
 function create(){if(!form.value.title.trim())return store.say('请填写胶囊标题')
  store.addCapsule({id:nid('c'),...form.value,sealed:true,from:store.user.name});show.value=false;store.say('胶囊已封存（模拟），到期前不可打开')}
 function open(c){ if(c.sealed&&new Date(c.openDate)>new Date())return store.say(`还没到开启时间：${c.openDate}（模拟也不绕过时间限制）`)
  c.sealed=false;store.save();store.ask({title:c.title,body:c.body,ok:'收好'}) }
 return ()=>h('div',null,[h('div',{class:'between'},[head('时光胶囊','把今天的话，留给未来的家人。'),
   h('button',{class:'btn',onClick:()=>show.value=!show.value},'创建胶囊')]),
  show.value?h('div',{class:'card',style:'margin:16px 0'},[h('h3','创建时光胶囊'),
   h('label',{class:'f'},[h('span','标题'),h('input',{class:'input',value:form.value.title,onInput:e=>form.value.title=e.target.value})]),
   h('label',{class:'f'},[h('span','接收成员'),h('select',{class:'input',value:form.value.to,onChange:e=>form.value.to=e.target.value},
    store.members.map(m=>h('option',{key:m.id,value:m.id},m.name+'（'+m.relation+'）')))]),
   h('label',{class:'f'},[h('span','开启日期'),h('input',{class:'input',type:'date',value:form.value.openDate,onInput:e=>form.value.openDate=e.target.value})]),
   h('label',{class:'f'},[h('span','想说的话（可附照片/视频/录音，真实媒体由 WorkBuddy 接入）'),
    h('textarea',{class:'input',rows:4,value:form.value.body,onInput:e=>form.value.body=e.target.value})]),
   h('button',{class:'btn',onClick:create},'封存胶囊')]):null,
  h('div',{class:'grid g2',style:'margin-top:18px'},store.capsules.map(c=>h('div',{key:c.id,class:'card'},
   [h(Icon,{name:'capsule',size:30}),h('h3',{style:'margin-top:8px'},c.title),
    h('p',{class:'sub'},`来自 ${c.from} · 写给 ${store.member(c.to)?.name||''} · ${c.openDate} 开启`),
    h('p',c.sealed?'尚未开启，倒计时进行中。':c.body),
    h('button',{class:'btn soft',onClick:()=>open(c)},c.sealed?'尝试开启':'查看内容')])))])}}
export const ArchiveView={setup(){const store=useStore(),cat=ref('全部'),title=ref(''),q=ref('')
 const cats=['全部','人物档案','家庭文档','老照片','家书','家庭证书','录音档案','视频档案','传家宝','家庭大事记']
 const list=computed(()=>store.archives.filter(a=>(cat.value==='全部'||a.type===cat.value||(cat.value==='家庭证书'&&a.type==='证书'))&&(!q.value||a.title.includes(q.value))))
 function add(){if(!title.value.trim())return store.say('请填写档案标题')
  store.addArchive({id:nid('ar'),type:cat.value==='全部'?'家庭文档':cat.value,title:title.value,date:new Date().toISOString().slice(0,10),cover:'p14'});title.value='';store.say('档案已新建（模拟保存）')}
 return ()=>h('div',null,[head('家庭档案','长期保存、整理与传承。'),
  h('div',{style:'margin:14px 0'},cats.map(c=>h('button',{key:c,class:'chip'+(cat.value===c?' on':''),onClick:()=>cat.value=c},c))),
  h('div',{class:'row'},[h('input',{class:'input',placeholder:'搜索档案',value:q.value,onInput:e=>q.value=e.target.value,style:'max-width:260px'}),
   h('input',{class:'input',placeholder:'新档案标题',value:title.value,onInput:e=>title.value=e.target.value,style:'max-width:260px'}),
   h('button',{class:'btn',onClick:add},'新建档案')]),
  list.value.length?h('div',{class:'grid g3',style:'margin-top:18px'},list.value.map(a=>h('button',{key:a.id,class:'card',style:'text-align:left',
   onClick:()=>store.ask({title:a.title,body:`类型：${a.type}\n日期：${a.date}\n权限：全家可见（模拟）\n真实文件存储与权限由 WorkBuddy 接入。`,ok:'知道了'})},
   [h('img',{src:store.photo(a.cover)?.src,alt:a.title,loading:'lazy',onError:fb,style:'border-radius:12px;aspect-ratio:16/9;object-fit:cover;width:100%'}),
    h('h3',{style:'margin-top:10px'},a.title),h('p',{class:'sub'},a.type+' · '+a.date)])))
  :h('div',{class:'empty'},'这个分类下还没有档案。')])}}
export const StoriesView={setup(){const store=useStore(),router=useRouter(),show=ref(false),form=ref({title:'',body:''}),tab=ref('最新故事')
 const list=computed(()=>tab.value==='收藏故事'?store.stories.filter(s=>s.fav):tab.value==='我的故事'?store.stories.filter(s=>s.author===store.user.name):store.stories)
 function create(){if(!form.value.title.trim()||!form.value.body.trim())return store.say('请填写标题和正文')
  const s=store.addStory({id:nid('s'),...form.value,author:store.user.name,date:new Date().toISOString().slice(0,10),cover:'p2',members:['m5'],fav:false,comments:[]})
  show.value=false;router.push('/stories/'+s.id)}
 return ()=>h('div',null,[h('div',{class:'between'},[head('家庭故事','照片、声音与文字，一起读。'),
   h('div',{class:'row'},[h('button',{class:'btn ghost',onClick:()=>router.push('/ai/organize')},'AI 整理故事'),
    h('button',{class:'btn',onClick:()=>show.value=!show.value},'写新故事')])]),
  h('div',{style:'margin:12px 0'},['最新故事','家人故事','我的故事','收藏故事'].map(t=>h('button',{key:t,class:'chip'+(tab.value===t?' on':''),onClick:()=>tab.value=t},t))),
  show.value?h('div',{class:'card',style:'margin-bottom:18px'},[h('h3','新建故事（草稿自动保留在表单中）'),
   h('label',{class:'f'},[h('span','标题'),h('input',{class:'input',value:form.value.title,onInput:e=>form.value.title=e.target.value})]),
   h('label',{class:'f'},[h('span','正文（可关联人物/时间/地点，真实媒体由 WorkBuddy 接入）'),
    h('textarea',{class:'input',rows:5,value:form.value.body,onInput:e=>form.value.body=e.target.value})]),
   h('button',{class:'btn',onClick:create},'发布故事（模拟）')]):null,
  list.value.length?h('div',{class:'grid g3'},list.value.map(s=>h('button',{key:s.id,class:'card',style:'text-align:left;padding:0;overflow:hidden',onClick:()=>router.push('/stories/'+s.id)},
   [h('img',{src:store.photo(s.cover)?.src,alt:s.title,loading:'lazy',onError:fb,style:'aspect-ratio:16/9;object-fit:cover;width:100%'}),
    h('div',{style:'padding:18px'},[h('h3',s.title),h('p',{class:'sub'},s.author+' · '+s.date),h('p',s.body.slice(0,60)+'…')])])))
  :h('div',{class:'empty'},'还没有故事，写下第一个吧。')])}}
export const StoryDetailView={setup(){const store=useStore(),route=useRoute(),router=useRouter(),comment=ref('')
 const s=computed(()=>store.stories.find(x=>x.id===route.params.id))
 function addComment(){if(!comment.value.trim())return;s.value.comments.push({by:store.user.name,text:comment.value});comment.value='';store.save()}
 return ()=>s.value?h('article',{style:'max-width:820px;margin:0 auto'},[h('button',{class:'btn ghost',onClick:()=>router.push('/stories')},'← 家庭故事'),
  h('h1',{style:'margin-top:16px'},s.value.title),h('p',{class:'sub'},`${s.value.author} · ${s.value.date} · 关联：${s.value.members.map(id=>store.member(id)?.name).join('、')}`),
  h('img',{src:store.photo(s.value.cover)?.src,alt:s.value.title,onError:fb,style:'border-radius:20px;width:100%;aspect-ratio:16/9;object-fit:cover;margin:16px 0'}),
  h('p',{style:'font-size:17px;line-height:1.9;white-space:pre-line'},s.value.body),
  h('div',{class:'row',style:'margin:18px 0'},[h('button',{class:'btn soft',onClick:()=>{s.value.fav=!s.value.fav;store.save()}},s.value.fav?'已收藏':'收藏故事'),
   h('button',{class:'btn ghost',onClick:()=>store.say('分享链接已生成（模拟），真实分享权限由 WorkBuddy 接入')},'分享'),
   h('button',{class:'btn ghost',onClick:()=>store.say('模拟播放原声（真实录音由 WorkBuddy 接入）')},'▶ 听原声（模拟）')]),
  h('h2','家人留言'),...s.value.comments.map((c,i)=>h('div',{key:i,class:'listitem'},[h('b',c.by),h('span',c.text)])),
  h('div',{class:'row'},[h('input',{class:'input',value:comment.value,onInput:e=>comment.value=e.target.value,placeholder:'写一句留言',onKeydown:e=>e.key==='Enter'&&addComment()}),
   h('button',{class:'btn',onClick:addComment},'留言')])])
  :h('div',{class:'empty'},'故事不存在')}}
export const TimelineView={setup(){const store=useStore()
 const events=computed(()=>[...store.members.filter(m=>m.birth).map(m=>({date:m.birth,text:m.name+' 出生'})),
  ...store.photos.map(p=>({date:p.date,text:p.title+' · '+p.place})),
  ...store.stories.map(s=>({date:s.date,text:'故事《'+s.title+'》'}))].sort((a,b)=>a.date.localeCompare(b.date)))
 return ()=>h('div',null,[head('家庭时间轴','从曾祖辈到今天，一条线看完。'),h('h2','家族年轮'),
  h('div',{class:'card'},events.value.map((e,i)=>h('div',{key:i,class:'listitem'},[h(Icon,{name:'clock'}),h('b',e.date),h('span',e.text)])))])}}
export const AnniversariesView={setup(){const store=useStore(),title=ref(''),date=ref('')
 function add(){if(!title.value||!date.value)return store.say('请填写名称和日期')
  store.anniversaries.push({id:nid('an'),title:title.value,date:date.value,kind:'纪念日'});store.save();title.value='';store.say('纪念日已添加，提醒为模拟')}
 return ()=>h('div',null,[head('纪念日与生日','重要的日子，提前想起来。'),
  h('div',{class:'card',style:'margin:16px 0'},store.anniversaries.map(a=>h('div',{key:a.id,class:'listitem'},
   [h(Icon,{name:'calendar'}),h('span',{style:'flex:1'},a.title),h('span',{class:'muted'},a.kind+' · '+a.date),
    h('button',{class:'btn soft',onClick:()=>store.say('已设置提前提醒（模拟）')},'提醒我')]))),
  h('div',{class:'row'},[h('input',{class:'input',placeholder:'名称',value:title.value,onInput:e=>title.value=e.target.value,style:'max-width:260px'}),
   h('input',{class:'input',type:'date',value:date.value,onInput:e=>date.value=e.target.value,style:'max-width:200px'}),
   h('button',{class:'btn',onClick:add},'添加')])])}}
export const HeirloomsView={setup(){const store=useStore(),title=ref('')
 function add(){if(!title.value.trim())return store.say('请填写传家宝名称')
  store.heirlooms.unshift({id:nid('h'),title:title.value,from:store.user.name,desc:'新登记的传家宝，故事待补充。',cover:'p11'});store.save();title.value=''}
 return ()=>h('div',null,[head('传家宝','物件会旧，故事不会。'),
  h('div',{class:'row',style:'margin:14px 0'},[h('input',{class:'input',placeholder:'传家宝名称',value:title.value,onInput:e=>title.value=e.target.value,style:'max-width:280px'}),
   h('button',{class:'btn',onClick:add},'登记传家宝')]),
  h('div',{class:'grid g2'},store.heirlooms.map(x=>h('div',{key:x.id,class:'card'},
   [h('img',{src:store.photo(x.cover)?.src,alt:x.title,loading:'lazy',onError:fb,style:'border-radius:12px;aspect-ratio:16/9;object-fit:cover;width:100%'}),
    h('h3',{style:'margin-top:12px'},x.title),h('p',{class:'sub'},'来自 '+x.from),h('p',x.desc)])))])}}
</script>
