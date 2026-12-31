<script>
import { ref, computed, h } from 'vue'; import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'; import { useStore, nid } from '../store.js'
const fb=e=>{e.target.src='https://picsum.photos/seed/'+Math.random()+'/900/675'}
const avatar=(m,size=52)=>h('span',{class:'avatar',style:{width:size+'px',height:size+'px',fontSize:(size/2.4)+'px'}},m.name.slice(-1))
export const MembersView={setup(){const store=useStore(),router=useRouter(),show=ref(false),form=ref({name:'',relation:'',gen:3})
 function invite(){store.ask({title:'邀请家人',body:`邀请码：${store.family.inviteCode}\n家人注册后输入邀请码即可加入（体验模拟）。`,ok:'复制邀请码',onOk:()=>{navigator.clipboard?.writeText(store.family.inviteCode);store.say('邀请码已复制')}})}
 function add(){if(!form.value.name.trim())return store.say('请填写姓名')
  store.addMember({id:nid('m'),name:form.value.name,relation:form.value.relation||'家人',gen:+form.value.gen,role:'未加入',kind:'relative',birth:'',bio:'',partner:null,parents:[]})
  show.value=false;store.say('成员已添加（模拟保存）')}
 return ()=>h('div',null,[h('div',{class:'between'},[h('div',null,[h('h1','我的家人'),h('p',{class:'sub'},`${store.family.name} · ${store.members.length} 位家人`)]),
   h('div',{class:'row'},[h('button',{class:'btn ghost',onClick:invite},'邀请家人'),h('button',{class:'btn',onClick:()=>show.value=!show.value},'添加成员')])]),
  show.value?h('div',{class:'card',style:'margin-bottom:18px'},[h('h3','添加家庭成员'),
   h('label',{class:'f'},[h('span','姓名'),h('input',{class:'input',value:form.value.name,onInput:e=>form.value.name=e.target.value})]),
   h('label',{class:'f'},[h('span','家庭称谓'),h('input',{class:'input',value:form.value.relation,onInput:e=>form.value.relation=e.target.value,placeholder:'例如：姑姑'})]),
   h('label',{class:'f'},[h('span','辈分（0=曾祖辈，1=祖辈，2=父母辈，3=我们这一代）'),h('input',{class:'input',type:'number',value:form.value.gen,onInput:e=>form.value.gen=e.target.value})]),
   h('button',{class:'btn',onClick:add},'保存成员')]):null,
  h('div',{class:'grid g3'},store.members.map(m=>h('button',{key:m.id,class:'card',style:'text-align:left',onClick:()=>router.push('/members/'+m.id)},
   [h('div',{class:'row'},[avatar(m),h('div',null,[h('h3',m.name),h('p',{class:'sub'},`${m.relation} · ${m.role}${m.role==='管理员'?' · 管理员标识':''}`)])]),
    h('p',{class:'muted'},m.bio||'还没有简介，点进来补充。')])))])}}
export const MemberDetailView={setup(){const store=useStore(),route=useRoute(),router=useRouter()
 const m=computed(()=>store.member(route.params.id))
 const photos=computed(()=>store.photos.filter(p=>p.members.includes(route.params.id)))
 const stories=computed(()=>store.stories.filter(s=>s.members.includes(route.params.id)))
 function edit(){store.ask({title:'编辑成员资料',body:`${m.value.name} · ${m.value.relation}\n点确定为简介补充一句演示编辑联动。`,ok:'保存',onOk:()=>{m.value.bio=(m.value.bio||'')+'（资料已更新）';store.save()}})}
 return ()=>m.value?h('div',null,[h('button',{class:'btn ghost',onClick:()=>router.push('/members')},'← 我的家人'),
  h('div',{class:'card',style:'margin-top:16px'},[h('div',{class:'row'},[avatar(m.value,76),h('div',null,[h('h1',m.value.name),
   h('p',{class:'sub'},`与我的关系：${m.value.relation} · ${m.value.role}${m.value.birth?' · 生于 '+m.value.birth:''}`),h('p',m.value.bio)])]),
   h('div',{class:'row',style:'margin-top:16px'},[h('button',{class:'btn',onClick:()=>router.push('/ai/interview?member='+m.value.id)},'邀请讲述故事（AI 采访）'),
    h('button',{class:'btn ghost',onClick:()=>router.push('/graph')},'查看家族关系'),h('button',{class:'btn ghost',onClick:edit},'编辑资料')])]),
  h('h2','相关照片'),photos.value.length?h('div',{class:'grid g4'},photos.value.map(p=>h('div',{key:p.id,class:'photo',onClick:()=>router.push('/photos')},[h('img',{src:p.src,alt:p.title,loading:'lazy',onError:fb}),h('div',{class:'cap'},p.title)]))):h('p',{class:'sub'},'还没有关联照片。'),
  h('h2','相关故事'),stories.value.length?stories.value.map(s=>h('button',{key:s.id,class:'listitem',onClick:()=>router.push('/stories/'+s.id)},[h(Icon,{name:'book'}),h('span',{style:'flex:1'},s.title),h('span',{class:'muted'},s.date)])):h('p',{class:'sub'},'还没有故事，邀请 TA 讲一个吧。'),
  h('h2','时间轴'),h('div',{class:'card'},[m.value.birth?h('div',{class:'listitem'},[h(Icon,{name:'calendar'}),m.value.birth+' 出生']):null,
   ...photos.value.slice(0,4).map(p=>h('div',{key:p.id,class:'listitem'},[h(Icon,{name:'image'}),p.date+' · '+p.title]))])])
  :h('div',{class:'empty'},'成员不存在')}}
export const GraphView={setup(){const store=useStore(),router=useRouter(),sel=ref('m5'),zoom=ref(1),mode=ref('关系图'),q=ref('')
 const gens=[0,1,2,3],labels={0:'曾祖辈',1:'第一代 · 祖辈',2:'第二代 · 父母辈',3:'第三代 · 我们'}
 const linked=computed(()=>store.members.filter(m=>m.kind!=='unlinked'&&(!q.value||m.name.includes(q.value))))
 const unlinked=computed(()=>store.members.filter(m=>m.kind==='unlinked'))
 const cur=computed(()=>store.member(sel.value))
 function addRel(kind){const name=prompt(`添加${kind}的姓名（体验模式）`);if(!name)return
  const gen=kind==='父母'?Math.max(0,cur.value.gen-1):kind==='子女'?cur.value.gen+1:cur.value.gen
  const m=store.addMember({id:nid('m'),name,relation:kind,gen,role:'未加入',kind:'relative',birth:'',bio:'',partner:kind==='配偶'?cur.value.id:null,parents:kind==='子女'?[cur.value.id]:[]})
  if(kind==='配偶')cur.value.partner=m.id; if(kind==='父母')cur.value.parents=[...new Set([...cur.value.parents,m.id])]; store.save();sel.value=m.id;store.say('亲属已添加并建立关系（模拟）')}
 return ()=>h('div',null,[h('div',{class:'between'},[h('div',null,[h('h1','家族图谱'),h('p',{class:'sub'},'分代排列，夫妻与亲子关系一目了然。')]),
   h('div',{class:'row'},[h('button',{class:'chip'+(mode.value==='关系图'?' on':''),onClick:()=>mode.value='关系图'},'关系图'),
    h('button',{class:'chip'+(mode.value==='家谱树'?' on':''),onClick:()=>mode.value='家谱树'},'家谱树')])]),
  h('div',{class:'row',style:'margin:12px 0'},[h('input',{class:'input',placeholder:'搜索人物',value:q.value,onInput:e=>q.value=e.target.value,style:'max-width:260px'}),
   h('button',{class:'btn ghost',onClick:()=>zoom.value=Math.min(1.4,zoom.value+.1)},'放大'),h('button',{class:'btn ghost',onClick:()=>zoom.value=Math.max(.6,zoom.value-.1)},'缩小'),
   h('button',{class:'btn ghost',onClick:()=>{zoom.value=1;sel.value='m5';store.say('已恢复视图并居中到「我」')}},'恢复视图 / 自动居中')]),
  h('div',{class:'home-grid'},[
   h('div',{class:'graph-wrap',style:'padding:22px'},[h('div',{style:{transform:`scale(${zoom.value})`,transformOrigin:'top center',minWidth:'560px'}},
    gens.map(g=>h('div',{key:g,style:'margin-bottom:8px'},[h('p',{class:'muted',style:'text-align:center'},labels[g]),
     h('div',{style:'display:flex;gap:18px;justify-content:center;flex-wrap:wrap'},
      linked.value.filter(m=>m.gen===g).map(m=>h('button',{key:m.id,class:'person'+(sel.value===m.id?' on':''),onClick:()=>sel.value=m.id},
       [avatar(m,46),h('b',m.name),h('div',{class:'muted'},m.relation+(m.partner?' · 配偶 '+ (store.member(m.partner)?.name||''):'')),
        m.parents.length?h('div',{class:'muted'},'父母：'+m.parents.map(id=>store.member(id)?.name).join('、')):null]))),
     g<3?h('div',{style:'text-align:center;color:var(--gold);font-size:20px'},'│'):null])))]),
   h('aside',{class:'card'},cur.value?[h('div',{class:'row'},[avatar(cur.value,60),h('div',null,[h('h3',cur.value.name),h('p',{class:'sub'},cur.value.relation+' · '+cur.value.role)])]),
    h('p',cur.value.bio||'还没有简介。'),
    h('div',{class:'row',style:'flex-wrap:wrap'},['父母','配偶','子女','兄弟姐妹'].map(k=>h('button',{key:k,class:'btn soft',onClick:()=>addRel(k)},'添加'+k))),
    h('div',{class:'row',style:'margin-top:12px;flex-wrap:wrap'},[h('button',{class:'btn',onClick:()=>router.push('/members/'+cur.value.id)},'查看详细档案'),
     h('button',{class:'btn ghost',onClick:()=>store.say('关系编辑为模拟演示，真实关系管理由 WorkBuddy 接入')},'编辑关系')])]:null)]),
  unlinked.value.length?h('div',null,[h('h2','待关联人物'),h('div',{class:'card'},unlinked.value.map(m=>h('div',{key:m.id,class:'listitem'},
   [avatar(m,40),h('span',{style:'flex:1'},m.name+' · '+m.bio),h('button',{class:'btn soft',onClick:()=>{m.kind='relative';m.relation='亲属';store.save();store.say('已关联到家族图谱（模拟）')}},'建立关系')]))) ]):null])}}
</script>
