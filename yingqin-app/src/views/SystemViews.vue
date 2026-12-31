<script>
import { ref, computed, h } from 'vue'; import { useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'; import BrandMark from '../components/BrandMark.vue'; import { useStore } from '../store.js'
const fb=e=>{e.target.src='https://picsum.photos/seed/'+Math.random()+'/900/675'}
const head=(t,s)=>h('div',null,[h('h1',t),h('p',{class:'sub'},s)])
export const SearchView={setup(){const store=useStore(),router=useRouter(),q=ref('')
 const res=computed(()=>{if(!q.value)return{photos:[],members:[],stories:[]}
  return{photos:store.photos.filter(p=>(p.title+p.place).includes(q.value)),
   members:store.members.filter(m=>(m.name+m.relation).includes(q.value)),
   stories:store.stories.filter(s=>(s.title+s.body).includes(q.value))}})
 return ()=>h('div',null,[head('全局搜索','照片、家人、故事，一搜就到。'),
  h('input',{class:'input',placeholder:'试试搜：爷爷 / 春节 / 自行车',value:q.value,onInput:e=>q.value=e.target.value,style:'margin:16px 0;font-size:17px;padding:15px 18px'}),
  !q.value?h('div',null,['爷爷','春节','自行车','老宅'].map(k=>h('button',{key:k,class:'chip',onClick:()=>q.value=k},k))):null,
  res.value.members.length?h('div',null,[h('h2','家人'),...res.value.members.map(m=>h('button',{key:m.id,class:'listitem',onClick:()=>router.push('/members/'+m.id)},
   [h('span',{class:'avatar'},m.name.slice(-1)),h('span',{style:'flex:1'},m.name+' · '+m.relation)]))]):null,
  res.value.stories.length?h('div',null,[h('h2','故事'),...res.value.stories.map(s=>h('button',{key:s.id,class:'listitem',onClick:()=>router.push('/stories/'+s.id)},
   [h(Icon,{name:'book'}),h('span',{style:'flex:1'},s.title)]))]):null,
  res.value.photos.length?h('div',null,[h('h2','照片'),h('div',{class:'grid g4'},res.value.photos.map(p=>h('div',{key:p.id,class:'photo',onClick:()=>router.push('/photos')},
   [h('img',{src:p.src,alt:p.title,loading:'lazy',onError:fb}),h('div',{class:'cap'},p.title)])))]):null,
  q.value&&!res.value.members.length&&!res.value.stories.length&&!res.value.photos.length?h('div',{class:'empty'},'没有找到，换个词试试。'):null])}}
export const NotificationsView={setup(){const store=useStore()
 return ()=>h('div',null,[h('div',{class:'between'},[head('消息通知','家人的新动态。'),
   h('button',{class:'btn ghost',onClick:()=>{store.notifications.forEach(n=>n.read=true);store.save()}},'全部标为已读')]),
  h('div',{class:'card',style:'margin-top:16px'},store.notifications.map(n=>h('button',{key:n.id,class:'listitem',
   onClick:()=>{n.read=true;store.save();store.say(n.title)}},
   [h(Icon,{name:'bell'}),h('span',{style:'flex:1;font-weight:'+(n.read?'400':'700')},n.title),h('span',{class:'muted'},n.time)])))])}}
export const TrashView={setup(){const store=useStore()
 return ()=>h('div',null,[head('回收站','删除的内容先放这里，可以恢复。'),
  store.trash.length?h('div',{class:'card',style:'margin-top:16px'},store.trash.map(t=>h('div',{key:t.id,class:'listitem'},
   [h(Icon,{name:'trash'}),h('span',{style:'flex:1'},`${t.kind} · ${t.title}`),h('span',{class:'muted'},t.deletedAt),
    h('button',{class:'btn soft',onClick:()=>{store.restoreTrash(t.id);store.say('已恢复')}} ,'恢复'),
    h('button',{class:'btn ghost',onClick:()=>store.ask({title:'彻底删除？',body:'彻底删除后无法恢复（体验模式模拟）。',ok:'彻底删除',onOk:()=>store.purgeTrash(t.id)})},'彻底删除')])))
  :h('div',{class:'empty'},'回收站是空的。')])}}
export const FavoritesView={setup(){const store=useStore(),router=useRouter()
 const list=computed(()=>store.photos.filter(p=>p.fav))
 return ()=>h('div',null,[head('个人收藏','你珍藏的照片。'),
  list.value.length?h('div',{class:'grid g4',style:'margin-top:16px'},list.value.map(p=>h('div',{key:p.id,class:'photo',onClick:()=>router.push('/photos')},
   [h('img',{src:p.src,alt:p.title,loading:'lazy',onError:fb}),h('div',{class:'cap'},p.title)])))
  :h('div',{class:'empty'},'还没有收藏，去相册里收藏一张吧。')])}}
export const ProfileView={setup(){const store=useStore(),router=useRouter()
 const items=[['/members','users','家庭成员'],['/family-space','home','家庭空间管理'],['/favorites','heart','个人收藏'],['/settings','settings','设置'],['/trash','trash','回收站'],['/about','book','帮助与关于映亲']]
 return ()=>h('div',null,[h('div',{class:'card'},[h('div',{class:'row'},[h('span',{class:'avatar',style:'width:72px;height:72px;font-size:30px'},store.user.initial),
   h('div',null,[h('h1',store.user.name),h('p',{class:'sub'},store.user.role+' · '+store.family.name+' · 体验模式')])])]),
  h('div',{class:'card',style:'margin-top:18px'},items.map(([to,icon,t])=>h('button',{key:to,class:'listitem',onClick:()=>router.push(to)},
   [h(Icon,{name:icon}),h('span',{style:'flex:1'},t),h(Icon,{name:'chev'})]))),
  h('button',{class:'btn ghost',style:'margin-top:18px',onClick:()=>{store.logout();router.push('/login')}},'退出登录')])}}
export const FamilySpaceView={setup(){const store=useStore(),router=useRouter()
 return ()=>h('div',null,[head('家庭空间管理',store.family.name+' · '+store.members.length+' 位家人'),
  h('div',{class:'grid g2',style:'margin-top:18px'},[
   h('div',{class:'card'},[h('h3','邀请家人'),h('p',{class:'sub'},'邀请码：'+store.family.inviteCode),
    h('button',{class:'btn soft',onClick:()=>{navigator.clipboard?.writeText(store.family.inviteCode);store.say('邀请码已复制')}},'复制邀请码')]),
   h('div',{class:'card'},[h('h3','存储空间'),h('p',{class:'sub'},'体验模式不占用真实存储。正式版容量与订阅由 WorkBuddy 接入。'),
    h('div',{class:'progress'},[h('i',{style:'width:32%'})]),h('p',{class:'muted'},'示例用量 32%')]),
   h('div',{class:'card'},[h('h3','成员与权限'),h('p',{class:'sub'},'管理员可以管理相册、成员与权限。'),
    h('button',{class:'btn soft',onClick:()=>router.push('/members')},'管理成员')]),
   h('div',{class:'card'},[h('h3','创建 / 加入其他家庭'),h('p',{class:'sub'},'多家庭切换的真实接口由 WorkBuddy 补充，体验模式仅一个虚构家庭。'),
    h('button',{class:'btn ghost',onClick:()=>store.say('体验模式仅一个家庭，真实多家庭待接入')},'了解')])])])}}
const SETTINGS=[['profile','个人资料'],['account','账号与安全'],['family','家庭空间与成员权限'],['privacy','隐私设置'],['media','照片与视频'],['ai','AI 功能'],['notify','消息通知'],['appearance','外观与主题'],['language','语言'],['storage','存储与同步'],['data','数据管理'],['help','帮助与反馈'],['about','关于映亲']]
export const SettingsView={setup(){const store=useStore(),router=useRouter(),tab=ref('profile'),name=ref(store.user.name)
 const sw=(key,label,desc)=>h('div',{class:'listitem'},[h('span',{style:'flex:1'},[h('b',label),h('div',{class:'muted'},desc)]),
  h('button',{class:'switch'+(store.settings[key]?' on':''),'aria-label':label,onClick:()=>{store.settings[key]=!store.settings[key];store.save()}} ,h('i'))])
 const note=t=>h('p',{class:'sub'},t)
 const panel=()=>{switch(tab.value){
  case 'profile':return[h('h3','个人资料'),h('label',{class:'f'},[h('span','显示名称'),h('input',{class:'input',value:name.value,onInput:e=>name.value=e.target.value})]),
   h('button',{class:'btn',onClick:()=>{store.user.name=name.value;store.user.initial=name.value.slice(-1);store.save();store.say('资料已更新（模拟）')}},'保存资料'),
   h('button',{class:'btn ghost',style:'margin-left:10px',onClick:()=>store.say('头像修改为模拟入口，真实上传由 WorkBuddy 接入')},'修改头像')]
  case 'account':return[h('h3','账号与安全'),note('修改密码、登录设备等真实能力由 WorkBuddy 接入现有认证系统，体验模式只做模拟确认。'),
   h('button',{class:'btn ghost',onClick:()=>store.ask({title:'修改密码',body:'体验模式模拟确认，不修改真实密码。',ok:'知道了'})},'修改密码'),
   h('button',{class:'btn ghost',style:'margin-left:10px',onClick:()=>store.say('当前设备：本机浏览器（模拟）')},'登录设备')]
  case 'family':return[h('h3','家庭空间与成员权限'),note('成员权限矩阵、退出与数据归属规则待 WorkBuddy 按产品基线接入。'),
   h('button',{class:'btn soft',onClick:()=>router.push('/family-space')},'打开家庭空间管理')]
  case 'privacy':return[h('h3','隐私设置'),note('应用存在必要的本地草稿、数据缓存与录音暂存机制（正式版按账号与家庭隔离）。体验模式数据只保存在本机浏览器。端到端加密尚未实现，不作承诺。我们不出售家庭数据。'),
   h('button',{class:'btn ghost',onClick:()=>router.push('/about')},'查看隐私说明')]
  case 'media':return[h('h3','照片与视频'),note('上传质量、原图保存等设置待真实媒体服务接入。'),
   h('button',{class:'btn ghost',onClick:()=>store.say('已选择原图优先（模拟设置）')},'原图优先')]
  case 'ai':return[sw('aiAssist','AI 功能','AI 采访、整理与回忆的开关；关闭后不处理家庭数据'),note('AI 数据处理需家人授权，真实模型由 WorkBuddy 接入。')]
  case 'notify':return[sw('notify','消息通知','家人上传、纪念日提醒')]
  case 'appearance':return[h('h3','外观与主题'),
   h('div',{class:'row'},[h('button',{class:'chip'+(store.settings.theme==='light'?' on':''),onClick:()=>{store.settings.theme='light';store.save()}},'浅色'),
    h('button',{class:'chip'+(store.settings.theme==='dark'?' on':''),onClick:()=>{store.settings.theme='dark';store.save()}},'深色模式')]),
   h('h3',{style:'margin-top:16px'},'字体大小'),
   h('div',{class:'row'},[h('button',{class:'chip'+(store.settings.fontSize==='standard'?' on':''),onClick:()=>{store.settings.fontSize='standard';store.save()}},'标准'),
    h('button',{class:'chip'+(store.settings.fontSize==='large'?' on':''),onClick:()=>{store.settings.fontSize='large';store.save()}},'大字模式')]),
   sw('elder','长辈模式','更大点击区域与简化操作（设计预留）')]
  case 'language':return[h('h3','语言 Language'),
   h('div',{class:'row'},[h('button',{class:'chip'+(store.settings.lang==='zh'?' on':''),onClick:()=>{store.settings.lang='zh';store.save()}},'简体中文'),
    h('button',{class:'chip'+(store.settings.lang==='en'?' on':''),onClick:()=>{store.settings.lang='en';store.save();store.say('English UI is planned; demo stays in Chinese for now')}},'English')]),
   note('英文长文本与多语言扩展已在设计中预留，完整双语由后续阶段接入。')]
  case 'storage':return[h('h3','存储与同步'),note('体验模式本地模拟存储；真实同步、备份与恢复由 WorkBuddy 接入。'),
   h('div',{class:'progress'},[h('i',{style:'width:32%'})]),h('p',{class:'muted'},'示例用量 32%')]
  case 'data':return[h('h3','数据管理'),note('数据导出、备份、恢复与注销的真实流程由 WorkBuddy 接入；体验模式只做模拟确认，不操作真实数据。'),
   h('div',{class:'row',style:'flex-wrap:wrap'},['导出我的数据','备份','恢复','注销账户'].map(t=>h('button',{key:t,class:'btn ghost',
    onClick:()=>store.ask({title:t,body:'体验模式模拟确认，不操作任何真实数据。',ok:'知道了'})},t))),
   h('button',{class:'btn soft',style:'margin-top:12px',onClick:()=>store.resetDemo()},'重置体验数据')]
  case 'help':return[h('h3','帮助与反馈'),note('遇到问题可以先看关于映亲，或把反馈发给产品负责人。'),
   h('button',{class:'btn soft',onClick:()=>store.say('反馈已记录（模拟）')},'提交反馈')]
  default:return[h('h3','关于映亲'),note('映亲 Yingqin · 每一代人，共同书写一个故事。'),
   h('button',{class:'btn soft',onClick:()=>router.push('/about')},'打开关于页')]}}
 return ()=>h('div',null,[head('设置','个人、家庭、隐私与外观。'),
  h('div',{class:'settings-grid',style:'margin-top:18px'},[
   h('nav',{class:'card settings-nav'},[...SETTINGS.map(([k,t])=>h('a',{key:k,href:'#',class:tab.value===k?'on':'',
     onClick:e=>{e.preventDefault();tab.value=k}},t)),
    h('a',{href:'#',onClick:e=>{e.preventDefault();store.logout();router.push('/login')}},'退出登录')]),
   h('section',{class:'card'},panel())])])}}
export const AboutView={setup(){const store=useStore()
 return ()=>h('div',{style:'max-width:760px;margin:0 auto;text-align:center'},[h(BrandMark,{size:72,style:'margin:24px auto'}),
  h('h1','映亲 Yingqin'),h('p',{class:'sub'},'每一代人，共同书写一个故事。<br>Every generation. One story.'),
  h('div',{class:'card',style:'text-align:left;margin-top:22px'},[
   h('h3','关于映亲'),h('p','映亲是面向全球家庭的 AI 家庭记忆记录、整理与传承平台：保存照片与视频，记录长辈的声音与人生经历，用 AI 采访整理家庭故事，把照片、声音、故事、人物和地点关联起来。'),
   h('h3','隐私说明'),h('p','家庭数据归家庭所有，我们不出售家庭数据、不以私人照片做广告。应用存在必要的本地草稿、缓存与录音暂存；端到端加密尚未实现，我们不作未实现承诺。体验模式使用虚构数据，只保存在本机。'),
   h('h3','用户协议要点'),h('p','请只上传你有权分享的内容；涉及儿童与长辈的内容请取得家人同意。正式版协议与隐私政策待定稿发布。'),
   h('button',{class:'btn soft',onClick:()=>store.say('感谢反馈（模拟）')},'帮助与反馈')])])}}
</script>
