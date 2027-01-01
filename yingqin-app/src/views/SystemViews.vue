<script>
import { ref, computed, h, onMounted, onUnmounted } from 'vue'; import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'; import BrandMark from '../components/BrandMark.vue'
import SafeImg from '../components/SafeImg.vue'; import PhotoViewer from '../components/PhotoViewer.vue'
import { useStore, nid } from '../store.js'
const head=(t,s)=>h('div',null,[h('h1',t),h('p',{class:'sub'},s)])
const field=(label,node)=>h('label',{class:'f'},[h('span',label),node])
const inp=(v,set,ph='',type='text')=>h('input',{class:'input',type,value:v,placeholder:ph,onInput:e=>set(e.target.value)})
const area=(v,set,rows=4,ph='')=>h('textarea',{class:'input',rows,value:v,placeholder:ph,onInput:e=>set(e.target.value)})
const sel=(v,set,opts)=>h('select',{class:'input',value:v,onChange:e=>set(e.target.value)},opts.map(([val,t])=>h('option',{key:val,value:val},t)))
function ensureSettings(store){const d={quality:'原图优先',privacyShare:false,aiConsent:false,remindDays:3,autoBackup:false,visibility:'family',notifyTypes:{upload:true,anniversary:true,ai:true}}
 for(const k in d)if(store.settings[k]===undefined)store.settings[k]=d[k]}
function avatarNode(store,size=72){return store.user.avatar
 ?h(SafeImg,{src:store.user.avatar,alt:store.user.name,style:`width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;flex:none`})
 :h('span',{class:'avatar',style:`width:${size}px;height:${size}px;font-size:${Math.round(size*0.42)}px`},store.user.initial||store.user.name.slice(-1))}
export const SearchView={setup(){const store=useStore(),router=useRouter(),q=ref(''),viewer=ref(-1)
 const res=computed(()=>{if(!q.value.trim())return{photos:[],members:[],stories:[],places:[],archives:[]}
  const k=q.value.trim()
  return{photos:store.photos.filter(p=>(p.title+p.place+p.date+p.members.map(id=>store.member(id)?.name||'').join('')).includes(k)),
   members:store.members.filter(m=>(m.name+store.kinship(m.id)+(m.bio||'')).includes(k)),
   stories:store.stories.filter(s=>(s.title+s.body+s.author).includes(k)),
   places:store.places.filter(p=>(p.name+(p.desc||'')).includes(k)),
   archives:store.archives.filter(a=>(a.title+a.type).includes(k))}})
 const empty=computed(()=>q.value.trim()&&!res.value.photos.length&&!res.value.members.length&&!res.value.stories.length&&!res.value.places.length&&!res.value.archives.length)
 return ()=>h('div',null,[head('全局搜索','照片、家人、故事、地点与档案，一搜就到。'),
  h('input',{class:'input',placeholder:'试试搜：爷爷 / 春节 / 自行车 / 老宅',value:q.value,onInput:e=>q.value=e.target.value,style:'margin:16px 0;font-size:17px;padding:15px 18px'}),
  !q.value?h('div',null,['爷爷','春节','自行车','老宅','奶奶'].map(k=>h('button',{key:k,class:'chip',onClick:()=>q.value=k},k))):null,
  res.value.members.length?h('div',null,[h('h2','家人'),...res.value.members.map(m=>h('button',{key:m.id,class:'listitem',onClick:()=>router.push('/members/'+m.id)},
   [h('span',{class:'avatar'},m.name.slice(-1)),h('span',{style:'flex:1'},m.name+' · '+store.kinshipSub(m))]))]):null,
  res.value.stories.length?h('div',null,[h('h2','故事'),...res.value.stories.map(s=>h('button',{key:s.id,class:'listitem',onClick:()=>router.push('/stories/'+s.id)},
   [h(Icon,{name:'book'}),h('span',{style:'flex:1'},s.title),h('span',{class:'muted'},s.author+' · '+s.date)]))]):null,
  res.value.places.length?h('div',null,[h('h2','地点'),...res.value.places.map(p=>h('button',{key:p.id,class:'listitem',onClick:()=>router.push('/map')},
   [h(Icon,{name:'map'}),h('span',{style:'flex:1'},p.name),h('span',{class:'muted'},p.desc||'')]))]):null,
  res.value.archives.length?h('div',null,[h('h2','档案'),...res.value.archives.map(a=>h('button',{key:a.id,class:'listitem',onClick:()=>router.push('/archive')},
   [h(Icon,{name:'archive'}),h('span',{style:'flex:1'},a.title),h('span',{class:'muted'},a.type+' · '+a.date)]))]):null,
  res.value.photos.length?h('div',null,[h('h2','照片（点开查看）'),h('div',{class:'grid g4'},res.value.photos.map((p,i)=>h('div',{key:p.id,class:'photo',onClick:()=>viewer.value=i},
   [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title+' · '+p.place)])))]):null,
  empty.value?h('div',{class:'empty'},'没有找到，换个词试试。'):null,
  viewer.value>=0&&res.value.photos.length?h(PhotoViewer,{photos:res.value.photos,index:viewer.value,onClose:()=>viewer.value=-1}):null])}}
function notifRoute(n){if(n.link||n.to)return n.link||n.to
 const t=n.title||''
 if(/照片|相册|上传/.test(t))return '/photos'
 if(/生日|纪念日|提醒/.test(t))return '/anniversaries'
 if(/AI|回忆|采访/.test(t))return '/ai'
 if(/故事/.test(t))return '/stories'
 if(/胶囊/.test(t))return '/capsules'
 if(/成员|家人|加入/.test(t))return '/members'
 return '/notifications'}
export const NotificationsView={setup(){const store=useStore(),router=useRouter(),filter=ref('全部')
 const list=computed(()=>store.notifications.filter(n=>filter.value==='全部'||(filter.value==='未读'?!n.read:n.read)))
 return ()=>h('div',null,[h('div',{class:'between'},[head('消息通知','点一条通知会打开对应页面，并标为已读。'),
   h('div',{class:'row'},[h('button',{class:'btn ghost',onClick:()=>{store.notifications.forEach(n=>n.read=true);store.save();store.say('已全部标为已读')}},'全部标为已读'),
    h('button',{class:'btn ghost',onClick:()=>store.ask({title:'清空已读通知？',body:'只删除已读通知，未读会保留。',ok:'清空',onOk:()=>{store.notifications=store.notifications.filter(n=>!n.read);store.save()}})},'清空已读')])]),
  h('div',{style:'margin-top:14px'},['全部','未读','已读'].map(t=>h('button',{key:t,class:'chip'+(filter.value===t?' on':''),onClick:()=>filter.value=t},t+(t==='未读'&&store.unread?' ('+store.unread+')':'')))),
  list.value.length?h('div',{class:'card',style:'margin-top:8px'},list.value.map(n=>h('div',{key:n.id,class:'listitem'},[
   h(Icon,{name:'bell'}),
   h('button',{style:'flex:1;text-align:left;font-weight:'+(n.read?'400':'700'),onClick:()=>{n.read=true;store.save();router.push(notifRoute(n))}},
    [h('div',n.title),h('div',{class:'muted'},(n.read?'已读':'未读')+' · 点开前往对应页面')]),
   h('span',{class:'muted'},n.time),
   h('button',{class:'btn ghost',onClick:()=>{n.read=!n.read;store.save()}},n.read?'标未读':'标已读'),
   h('button',{class:'btn ghost',onClick:()=>{store.notifications=store.notifications.filter(x=>x.id!==n.id);store.save()}},'删除')])))
  :h('div',{class:'empty'},'这里没有通知。')])}}
export const TrashView={setup(){const store=useStore()
 const restoring=ref('')
 const scope=store.mode==='real'?store.draftScope:null
 onMounted(()=>{if(store.mode==='real')store.refreshTrash()})
 async function restore(t){
  if(restoring.value||scope!==store.draftScope)return
  restoring.value=t.id
  try{if(await store.restoreTrash(t.id)&&scope===store.draftScope)store.say('已恢复')}finally{restoring.value=''}
 }
 if(store.mode==='real')return ()=>h('div',null,[
  head('回收站','恢复已删除的共享相册或照片关联。原图仍保留，暂不提供彻底删除。'),
  h('div',{class:'row',style:'margin:12px 0;flex-wrap:wrap'},[
   h('button',{class:'btn ghost',disabled:store.trashLoading||!!restoring.value,onClick:()=>store.refreshTrash()},'刷新回收站'),
   store.trash.length<store.trashTotal?h('button',{class:'btn ghost',disabled:store.trashLoading||!!restoring.value,onClick:()=>store.refreshTrash({more:true})},'加载更多'):null
  ]),
  store.trashError?h('p',{class:'sub',role:'alert'},store.trashError):null,
  store.trashLoading?h('p',{class:'muted'},'正在读取回收站…'):null,
  store.trash.length?h('div',{class:'card'},store.trash.map(t=>h('div',{key:t.id,class:'listitem',style:'flex-wrap:wrap'},[
   h(Icon,{name:'trash'}),h('span',{style:'flex:1'},t.kind+' · '+t.title),
   h('span',{class:'muted'},t.deletedAt),h('button',{class:'btn soft',disabled:!!restoring.value||store.trashLoading||(t.itemId==null&&store.user.familyRole!=='owner'),onClick:()=>restore(t)},'恢复')
  ]))):!store.trashLoading&&!store.trashError?h('div',{class:'empty'},'回收站是空的。'):null
 ])
 return ()=>h('div',null,[h('div',{class:'between'},[head('回收站','删除的内容先放这里，可以恢复。'),
   store.trash.length?h('button',{class:'btn ghost',onClick:()=>store.ask({title:'清空回收站？',body:'回收站内全部内容将被彻底删除，无法恢复。',ok:'清空',onOk:()=>{store.trash=[];store.save();store.say('回收站已清空')}})},'清空回收站'):null]),
  store.trash.length?h('div',{class:'card',style:'margin-top:16px'},store.trash.map(t=>h('div',{key:t.id,class:'listitem'},
   [h(Icon,{name:'trash'}),h('span',{style:'flex:1'},`${t.kind} · ${t.title}`),h('span',{class:'muted'},t.deletedAt),
    h('button',{class:'btn soft',onClick:()=>{store.restoreTrash(t.id);store.say('已恢复')}} ,'恢复'),
    h('button',{class:'btn ghost',onClick:()=>store.ask({title:'彻底删除？',body:'彻底删除后无法恢复（体验模式模拟）。',ok:'彻底删除',onOk:()=>store.purgeTrash(t.id)})},'彻底删除')])))
  :h('div',{class:'empty'},'回收站是空的。')])}}
export const FavoritesView={setup(){const store=useStore(),router=useRouter(),viewer=ref(-1),tab=ref('照片')
 const real=store.mode==='real'
 onMounted(()=>{if(real)store.refreshFavorites()})
 const photos=computed(()=>real?store.favoritePhotos:store.photos.filter(p=>p.fav)),stories=computed(()=>store.stories.filter(s=>s.fav))
 return ()=>h('div',null,[head('个人收藏','你珍藏的照片与故事。'),
  h('div',{style:'margin:12px 0'},['照片','故事'].map(t=>h('button',{key:t,class:'chip'+(tab.value===t?' on':''),onClick:()=>tab.value=t},t))),
  real&&tab.value==='照片'?h('div',{class:'row',style:'margin:12px 0;flex-wrap:wrap'},[
   h('span',{class:'muted'},'已读取 '+store.favoritePhotos.length+'/'+store.favoriteTotal+' 张'),
   h('button',{class:'btn ghost',disabled:store.favoriteLoading||store.favoriteSaving,onClick:()=>store.refreshFavorites()},'刷新收藏'),
   store.favoritePhotos.length<store.favoriteTotal?h('button',{class:'btn ghost',disabled:store.favoriteLoading||store.favoriteSaving,onClick:()=>store.refreshFavorites({more:true})},'加载更多'):null
  ]):null,
  real&&tab.value==='照片'&&store.favoriteError?h('p',{class:'sub',role:'alert'},store.favoriteError):null,
  tab.value==='照片'?(photos.value.length?h('div',{class:'grid g4'},photos.value.map((p,i)=>h('div',{key:p.id,class:'photo',onClick:()=>viewer.value=i},
   [h(SafeImg,{src:p.src,alt:p.title}),h('div',{class:'cap'},p.title)])))
   :h('div',{class:'empty'},real&&(store.favoriteLoading||store.favoriteError)?(store.favoriteError||'正在读取收藏…'):'还没有收藏照片，去相册里收藏一张吧。'))
  :(stories.value.length?h('div',{class:'grid g3'},stories.value.map(s=>h('button',{key:s.id,class:'card',style:'text-align:left',onClick:()=>router.push('/stories/'+s.id)},
     [h('h3',s.title),h('p',{class:'sub'},s.author+' · '+s.date),h('p',s.body.slice(0,60)+'…')])))
   :h('div',{class:'empty'},real?'故事收藏尚未接入真实服务。':'还没有收藏故事。')),
  viewer.value>=0&&photos.value.length?h(PhotoViewer,{photos:photos.value,index:viewer.value,onClose:()=>viewer.value=-1}):null])}}
export const ProfileView={setup(){const store=useStore(),router=useRouter()
 const items=[['/members','users','家庭成员'],['/family-space','home','家庭空间管理'],['/favorites','heart','个人收藏'],['/notifications','bell','消息通知'],['/settings','settings','设置'],['/trash','trash','回收站'],['/about','book','帮助与关于映亲']]
 return ()=>h('div',null,[h('div',{class:'card'},[h('div',{class:'row'},[avatarNode(store,72),
   h('div',{style:'flex:1'},[h('h1',store.user.name),h('p',{class:'sub'},store.user.role+' · '+store.family.name+' · '+(store.mode==='real'?'真实模式':'体验模式')),
    store.user.bio?h('p',{class:'sub'},store.user.bio):null]),
   h('button',{class:'btn soft',onClick:()=>router.push('/settings?tab=profile')},'编辑资料')]),
  h('div',{class:'grid g4',style:'margin-top:18px'},[[store.photos.length,'照片'],[store.stories.length,'故事'],[store.members.length,'家人'],[store.unread,'未读通知']]
   .map(([n,t])=>h('div',{key:t,class:'card',style:'text-align:center'},[h('h2',{style:'margin:0'},String(n)),h('p',{class:'sub'},t)])))]),
  h('div',{class:'card',style:'margin-top:18px'},items.map(([to,icon,t])=>h('button',{key:to,class:'listitem',onClick:()=>router.push(to)},
   [h(Icon,{name:icon}),h('span',{style:'flex:1'},t),h(Icon,{name:'chev'})]))),
  h('button',{class:'btn ghost',style:'margin-top:18px',onClick:()=>store.ask({title:'退出登录？',body:store.mode==='real'?'将撤销当前真实会话并清理真实模式本地缓存，体验模式数据不受影响。':'体验数据仍保存在本机，重新进入体验模式即可继续。',ok:'退出',onOk:async()=>{await store.logout();router.push('/login')}})},'退出登录')])}}
export const FamilySpaceView={setup(){const store=useStore(),router=useRouter()
 const newName=ref(''),joinCode=ref(''),msg=ref(''),others=ref([])
 const usage=computed(()=>{try{return Math.round(JSON.stringify(store.$state).length/1024)}catch(e){return 0}})
 function regen(){
  if(store.mode==='real')return store.say('真实家庭邀请码轮换尚未接入，请使用顶部「邀请家人」获取当前有效邀请码')
  store.family.inviteCode='YQ-'+new Date().getFullYear()+'-'+Math.random().toString(36).slice(2,6).toUpperCase();store.save();store.say('邀请码已刷新，旧码失效')}
 function createFamily(){if(!newName.value.trim())return store.say('请填写新家庭名称')
  if(store.mode==='real')return store.say('请使用顶部「切换家庭」创建真实家庭（旧家庭身份将归档）')
  others.value.push({id:nid('fam'),name:newName.value.trim(),code:'YQ-'+Math.random().toString(36).slice(2,6).toUpperCase()});msg.value=`已创建模拟家庭「${newName.value.trim()}」，可在下方切换（体验模式仅切换显示名称）。`;newName.value=''}
 function joinFamily(){if(!/^YQ-[A-Z0-9-]{4,}$/i.test(joinCode.value.trim())){msg.value='邀请码格式不对，应形如 YQ-2026-CHEN。';return}
  if(store.mode==='real')return store.say('请使用顶部「切换家庭」或登录页加入真实家庭')
  others.value.push({id:nid('fam'),name:'通过邀请码加入的家庭',code:joinCode.value.trim().toUpperCase()});msg.value='已加入（模拟），可在下方切换。';joinCode.value=''}
 return ()=>h('div',null,[head('家庭空间管理',store.family.name+' · '+store.members.length+' 位家人'),
  store.mode==='real'?h('div',{class:'card',style:'margin-top:16px'},[h('p',{class:'sub'},'真实模式：下方权限修改、邀请码轮换与本地模拟家庭列表尚未接入真实服务；真实家庭创建/加入请使用顶部「切换家庭」。')]):null,
  h('div',{class:'grid g2',style:'margin-top:18px'},[
   h('div',{class:'card'},[h('h3','邀请家人'),h('p',{class:'sub'},'邀请码：'+store.family.inviteCode),
    h('div',{class:'row',style:'flex-wrap:wrap'},[h('button',{class:'btn soft',onClick:()=>{navigator.clipboard?.writeText(store.family.inviteCode);store.say('邀请码已复制')}},'复制邀请码'),
     h('button',{class:'btn ghost',onClick:regen},'刷新邀请码')])]),
   h('div',{class:'card'},[h('h3','存储空间'),h('p',{class:'sub'},store.mode==='real'?'真实家庭和共享照片由服务端管理；故事与档案尚未接入真实服务。存储容量统计尚未接入。':`体验数据约 ${usage.value} KB（本机浏览器）。照片 ${store.photos.length} 张 · 故事 ${store.stories.length} 篇 · 档案 ${store.archives.length} 件。`),
    h('div',{class:'progress'},[h('i',{style:'width:'+Math.min(95,Math.max(4,usage.value/10))+'%'})]),
    h('button',{class:'btn soft',style:'margin-top:12px',onClick:()=>router.push('/settings?tab=storage')},'管理存储')]),
   h('div',{class:'card'},[h('h3','成员与权限'),h('p',{class:'sub'},store.mode==='real'?'真实权限由服务端家庭成员角色决定，人物身份认领不会改变权限。':'管理员可以管理相册、成员与权限；家人可上传与留言；只读成员只能查看。'),
    ...store.members.filter(m=>m.kind==='account').map(m=>h('div',{key:m.id,class:'listitem'},[h('span',{class:'avatar'},m.name.slice(-1)),
     h('span',{style:'flex:1'},m.name+' · '+store.kinshipSub(m)),
     store.mode==='real'?h('span',{class:'badge account'},m.role):h('select',{class:'input',style:'max-width:130px',value:m.role,onChange:e=>{m.role=e.target.value;store.save();store.say(m.name+' 的角色已改为 '+e.target.value)}},
      ['管理员','家人','只读'].map(r=>h('option',{key:r,value:r},r)))])),
    h('button',{class:'btn soft',style:'margin-top:10px',onClick:()=>router.push('/members')},'管理成员')]),
   h('div',{class:'card'},[h('h3','创建 / 加入其他家庭'),
    field('新家庭名称',inp(newName.value,v=>newName.value=v,'例如：外婆家')),
    h('button',{class:'btn soft',onClick:createFamily},'创建家庭（模拟）'),
    field('邀请码加入',inp(joinCode.value,v=>joinCode.value=v,'YQ-2026-CHEN')),
    h('button',{class:'btn ghost',onClick:joinFamily},'加入家庭（模拟）'),
    msg.value?h('p',{class:'sub',style:'margin-top:10px'},msg.value):null,
    ...others.value.map(f=>h('div',{key:f.id,class:'listitem'},[h('span',{style:'flex:1'},f.name),h('span',{class:'muted'},f.code),
     h('button',{class:'btn soft',onClick:()=>{store.family.name=f.name;store.save();store.say('已切换到 '+f.name)}},'切换')]))])])])}}
const SETTINGS=[['profile','个人资料'],['account','账号与安全'],['family','家庭空间与成员权限'],['privacy','隐私设置'],['media','照片与视频'],['ai','AI 功能'],['notify','消息通知'],['appearance','外观与主题'],['language','语言'],['storage','存储与同步'],['data','数据管理'],['help','帮助与反馈'],['about','关于映亲']]
export const SettingsView={setup(){const store=useStore(),router=useRouter(),route=useRoute()
 ensureSettings(store)
 const tab=ref(SETTINGS.some(([k])=>k===route.query.tab)?route.query.tab:'profile')
 const profile=ref({name:store.user.name,role:store.user.role,bio:store.user.bio||'',email:store.user.email||'',phone:store.user.phone||''})
 const avatarPreview=ref(store.user.avatar||''),avatarMsg=ref('')
 const pwd=ref({cur:'',next:'',confirm:''}),pwdMsg=ref('')
 const devices=ref(store.devices&&store.devices.length?store.devices:[{id:'d1',name:'本机浏览器',last:'刚刚',current:true}])
 const fbForm=ref({type:'功能建议',title:'',contact:'',body:''}),fbMsg=ref('')
 const delStep=ref(0),delText=ref(''),delCheck=ref(false),importMsg=ref('')
 const backupBusy=ref(false),backupReport=ref(null),backupError=ref('')
 let settingsActive=true
 onUnmounted(()=>{settingsActive=false})
 function confirmMediaBackup(){
  if(store.mode!=='real'||store.user.familyRole!=='owner'||!store.draftScope||backupBusy.value)return
  const scope=store.draftScope
  store.ask({title:'备份家庭原始媒体？',body:'将在当前服务器生成或校验照片、视频和录音的备份副本，不删除原文件。不包含数据库、未上传草稿或离线副本。',ok:'开始备份',onOk:async()=>{
    if(!settingsActive||store.mode!=='real'||store.draftScope!==scope||store.user.familyRole!=='owner'||backupBusy.value)return
    backupBusy.value=true;backupReport.value=null;backupError.value=''
    try{const result=await store.backupFamilyMedia(scope)
      if(settingsActive&&store.draftScope===scope)backupReport.value=result
    }catch(error){if(settingsActive&&store.draftScope===scope)backupError.value=error?.message||'备份未完成，请重试'}
    finally{if(settingsActive&&store.draftScope===scope)backupBusy.value=false}
  }})
 }
 function realBackupPanel(){const report=backupReport.value
   return [h('h3','原始媒体备份'),note('仅将本家庭已登记的原始媒体复制到当前服务器备份目录，并校验文件内容。并非异地备份，也不是整套家庭数据导出。'),
    store.user.familyRole==='owner'?h('button',{class:'btn',disabled:backupBusy.value,onClick:confirmMediaBackup},backupBusy.value?'正在校验备份…':'备份原始媒体'):note('仅家庭创建者可以发起此备份。'),
    backupError.value?h('p',{class:'sub',role:'alert'},backupError.value):null,
    report&&store.user.familyRole==='owner'?h('div',{class:'card',role:'status',style:'margin-top:14px'},[
      h('b',report.total?'本次已校验 '+report.verified+' 个媒体文件':'本次没有已登记的媒体文件'),
      note('新备份 '+report.backedUp+' 个 · 已有备份 '+report.alreadyPresent+' 个'),
      note('完成时间：'+new Date(report.checkedAt).toLocaleString())]):null,
    note('完整家庭数据导出与恢复还未开放。超过 100 个文件或 128 MB 的家庭，请由服务器管理员执行备份。')]
 }
 const usageKB=computed(()=>{try{return Math.round(JSON.stringify(store.$state).length/1024)}catch(e){return 0}})
 const pwdStrength=computed(()=>{const p=pwd.value.next;let s=0
  if(p.length>=8)s++;if(p.length>=12)s++;if(/[a-z]/.test(p)&&/[A-Z]/.test(p))s++;if(/\d/.test(p))s++;if(/[^A-Za-z0-9]/.test(p))s++;return s})
 function saveSettings(){store.save()}
 function sw(get,set,label,desc){return h('div',{class:'listitem'},[h('span',{style:'flex:1'},[h('b',label),h('div',{class:'muted'},desc)]),
  h('button',{class:'switch'+(get()?' on':''),'aria-label':label,onClick:()=>{set(!get());saveSettings()}} ,h('i'))])}
 const note=t=>h('p',{class:'sub'},t)
 function onAvatarFile(e){const f=e.target.files?.[0];if(!f)return
  if(!f.type.startsWith('image/')){avatarMsg.value='请选择图片文件。';return}
  if(f.size>2*1024*1024){avatarMsg.value='图片超过 2MB，体验模式请换一张小一点的。';return}
  const r=new FileReader();r.onload=()=>{avatarPreview.value=r.result;avatarMsg.value='已预览，点「保存资料」后生效。'};r.readAsDataURL(f)}
 async function saveProfile(){if(!profile.value.name.trim())return store.say('显示名称不能为空')
  let avatar=avatarPreview.value||''
  if(avatar&&avatar.startsWith('data:')){try{const idb=await import('../lib/idb.js')
    if(idb.putBlob){const blob=await(await fetch(avatar)).blob();const key='avatar-'+Date.now()
     let res;try{res=await idb.putBlob(key,blob)}catch(e){res=await idb.putBlob(blob)}
     avatar=typeof res==='string'?(res.startsWith('idb:')?res:'idb:'+res):'idb:'+key}}catch(e){}}
  const patch={name:profile.value.name.trim(),role:profile.value.role,bio:profile.value.bio,email:profile.value.email,phone:profile.value.phone,avatar,initial:profile.value.name.trim().slice(-1)}
  if(store.updateUser)store.updateUser(patch);else{Object.assign(store.user,patch);store.save()}
  avatarPreview.value=avatar;avatarMsg.value='资料已保存。';store.say('资料已更新')}
 function changePwd(){pwdMsg.value=''
  if(!pwd.value.cur){pwdMsg.value='请填写当前密码（体验模式任意填写，不校验真实密码）。';return}
  if(pwd.value.next.length<8){pwdMsg.value='新密码至少 8 位。';return}
  if(pwd.value.next===pwd.value.cur){pwdMsg.value='新密码不能与当前密码相同。';return}
  if(pwd.value.next!==pwd.value.confirm){pwdMsg.value='两次输入的新密码不一致。';return}
  pwd.value={cur:'',next:'',confirm:''};pwdMsg.value='密码修改成功（模拟）：未持久化保存任何密码，正式版走现有认证系统。';store.say('密码已修改（模拟）')}
 function saveDevices(){store.devices=devices.value;store.save()}
 function downloadJSON(name){if(store.mode==='real')return;const data={exportedAt:new Date().toISOString(),app:'Yingqin 映亲体验模式',state:JSON.parse(JSON.stringify(store.$state))}
  delete data.state.toast;delete data.state.modal
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}))
  const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);store.say('已开始下载 '+name)}
 function onImport(e){if(store.mode==='real')return;const f=e.target.files?.[0];if(!f)return
  const r=new FileReader();r.onload=()=>{try{const parsed=JSON.parse(r.result);const s=parsed.state||parsed
    const need=['members','photos','stories','settings','user','family']
    const bad=need.filter(k=>!(k in s)||(['members','photos','stories'].includes(k)&&!Array.isArray(s[k])))
    if(bad.length){importMsg.value='导入失败：文件缺少或格式不对的字段：'+bad.join('、')+'。当前数据未改动。';return}
    store.ask({title:'用导入文件恢复数据？',body:`将覆盖当前体验数据（照片 ${s.photos.length} 张、故事 ${s.stories.length} 篇、家人 ${s.members.length} 位）。建议先导出备份。`,ok:'确认恢复',
     onOk:()=>{Object.assign(store.$state,s,{toast:'',modal:null});ensureSettings(store);store.save();importMsg.value='恢复成功，数据已更新。';store.say('数据恢复成功')}})
   }catch(err){importMsg.value='导入失败：不是有效的 JSON 文件。当前数据未改动。'}}
  r.readAsText(f);e.target.value=''}
 function clearData(){if(store.mode==='real')return;store.ask({title:'清除体验数据？',body:'将清除本机体验数据与本地图片缓存，并恢复为初始虚构家庭。此操作只影响体验模式。',ok:'清除',
  onOk:async()=>{if(store.clearDemoData)await store.clearDemoData();else store.resetDemo();ensureSettings(store);store.say('体验数据已清除')}})}
 function submitFeedback(){if(!fbForm.value.title.trim()||!fbForm.value.body.trim()){fbMsg.value='请填写标题和详细描述。';return}
  store.feedback=[{id:nid('fb'),...fbForm.value,at:new Date().toISOString().slice(0,16).replace('T',' '),status:'已记录（模拟）'},...(store.feedback||[])]
  store.save();fbForm.value={type:'功能建议',title:'',contact:'',body:''};fbMsg.value='反馈已提交并记录在下方（模拟，不发送到服务器）。'}
 const panel=()=>{switch(tab.value){
  case 'profile':return[h('h3','个人资料'),
   h('div',{class:'row'},[avatarPreview.value?h(SafeImg,{src:avatarPreview.value,alt:'头像预览',style:'width:84px;height:84px;border-radius:50%;object-fit:cover'}):avatarNode(store,84),
    h('div',null,[h('label',{class:'btn soft'},['选择头像图片',h('input',{type:'file',accept:'image/*',style:'display:none',onChange:onAvatarFile})]),
     avatarPreview.value?h('button',{class:'btn ghost',style:'margin-left:8px',onClick:()=>{avatarPreview.value='';avatarMsg.value='已移除头像，保存后生效。'}},'移除头像'):null,
     h('p',{class:'muted'},'常见图片、2MB 以内；保存时优先存入本地图片库（idb），不可用时用 dataURL。')])]),
   avatarMsg.value?h('p',{class:'sub'},avatarMsg.value):null,
   field('显示名称 *',inp(profile.value.name,v=>profile.value.name=v)),
   field('家庭角色',sel(profile.value.role,v=>profile.value.role=v,[['家庭管理员','家庭管理员'],['家人','家人'],['只读成员','只读成员']])),
   field('一句话介绍',area(profile.value.bio,v=>profile.value.bio=v,2,'例如：负责整理全家相册的人')),
   field('邮箱（模拟资料）',inp(profile.value.email,v=>profile.value.email=v,'name@example.com','email')),
   field('手机号（模拟资料）',inp(profile.value.phone,v=>profile.value.phone=v,'138****0000','tel')),
   h('button',{class:'btn',onClick:saveProfile},'保存资料')]
  case 'account':return[h('h3','修改密码'),
   field('当前密码',inp(pwd.value.cur,v=>pwd.value.cur=v,'','password')),
   field('新密码（至少 8 位）',inp(pwd.value.next,v=>pwd.value.next=v,'','password')),
   h('div',{class:'progress'},[h('i',{style:{width:(pwdStrength.value*20)+'%',background:pwdStrength.value>=4?'var(--ok)':pwdStrength.value>=2?'var(--gold)':'var(--danger)'}})]),
   h('p',{class:'muted'},'强度：'+['太弱','弱','一般','较强','强','很强'][pwdStrength.value]+'（长度、大小写、数字、符号综合评估）'),
   field('确认新密码',inp(pwd.value.confirm,v=>pwd.value.confirm=v,'','password')),
   pwdMsg.value?h('p',{class:'sub'},pwdMsg.value):null,
   h('button',{class:'btn',onClick:changePwd},'确认修改（模拟，不保存密码）'),
   h('h3',{style:'margin-top:26px'},'登录设备'),
   ...devices.value.map(d=>h('div',{key:d.id,class:'listitem'},[h(Icon,{name:'settings'}),
    h('span',{style:'flex:1'},[h('b',d.name+(d.current?'（当前）':'')),h('div',{class:'muted'},'最近活跃：'+(d.last||d.info||''))]),
    d.current?h('span',{class:'chip on'},'当前设备')
     :h('button',{class:'btn ghost',onClick:()=>store.ask({title:'移除这台设备？',body:d.name+' 将被登出（模拟）。',ok:'移除',onOk:()=>{devices.value=devices.value.filter(x=>x.id!==d.id);saveDevices();store.say('设备已移除')}})},'移除')])),
   note('设备列表保存在本机。')]
  case 'family':return[h('h3','家庭空间与成员权限'),
   h('p',{class:'sub'},store.family.name+' · 邀请码 '+store.family.inviteCode),
   ...store.members.map(m=>h('div',{key:m.id,class:'listitem'},[h('span',{class:'avatar'},m.name.slice(-1)),
    h('span',{style:'flex:1'},[h('b',m.name),h('div',{class:'muted'},store.kinship(m.id)+' · '+({account:'账户成员',relative:'图谱人物',deceased:'已故',unlinked:'待关联'}[m.kind]||m.kind))]),
    h('select',{class:'input',style:'max-width:140px',value:['管理员','家人','只读'].includes(m.role)?m.role:'家人',
     onChange:e=>{m.role=e.target.value;store.save();store.say(m.name+' 角色已改为 '+e.target.value)}},
     ['管理员','家人','只读'].map(r=>h('option',{key:r,value:r},r)))])),
   note('权限说明：管理员可管理成员与相册；家人可上传、留言与采访；只读只能查看。退出家庭前请先导出自己的数据。'),
   h('button',{class:'btn soft',onClick:()=>router.push('/family-space')},'打开家庭空间管理')]
  case 'privacy':return[h('h3','隐私设置'),
   sw(()=>store.settings.privacyShare,v=>store.settings.privacyShare=v,'允许家庭外分享','开启后才能生成家庭外分享链接；关闭时分享仅限家庭成员'),
   field('默认可见范围',sel(store.settings.visibility,v=>{store.settings.visibility=v;saveSettings()},[['family','全家可见'],['admins','仅管理员'],['self','仅自己']])),
   note('应用存在必要的本地草稿、数据缓存与录音暂存机制（正式版按账号与家庭隔离）。体验模式数据只保存在本机浏览器。端到端加密尚未实现，不作承诺。我们不出售家庭数据。'),
   h('button',{class:'btn ghost',onClick:()=>router.push('/about')},'查看隐私说明')]
  case 'media':return store.mode==='real'?[h('h3','照片与视频'),note('已上传的原始媒体由服务器保存。备份请前往存储与同步。'),h('button',{class:'btn soft',onClick:()=>tab.value='storage'},'存储与同步')]:[h('h3','照片与视频'),
   field('上传质量',sel(store.settings.quality,v=>{store.settings.quality=v;saveSettings()},
    [['原图优先','原图优先（占用空间大）'],['高清','高清（推荐）'],['省流量','省流量（压缩上传）']])),
   sw(()=>store.settings.autoBackup,v=>store.settings.autoBackup=v,'自动备份','新照片自动备份到家庭空间（模拟开关）'),
   note('当前选择：'+store.settings.quality+'。上传照片时会按此设置处理。')]
  case 'ai':return[h('h3','AI 功能'),
   sw(()=>store.settings.aiAssist,v=>store.settings.aiAssist=v,'AI 功能总开关','AI 采访、整理与回忆；关闭后不处理家庭数据'),
   sw(()=>store.settings.aiConsent,v=>store.settings.aiConsent=v,'授权 AI 处理家庭数据','同意在家人授权范围内用 AI 整理照片与故事（模拟授权，可随时撤销）'),
   store.settings.aiConsent?h('button',{class:'btn ghost',onClick:()=>{store.settings.aiConsent=false;saveSettings();store.say('AI 授权已撤销')}},'撤销 AI 授权'):null,
   note('AI 结果为示例，不上传家庭数据。')]
  case 'notify':return[h('h3','消息通知'),
   sw(()=>store.settings.notify,v=>store.settings.notify=v,'消息通知总开关','家人上传、纪念日提醒等'),
   sw(()=>store.settings.notifyTypes.upload,v=>store.settings.notifyTypes.upload=v,'家人上传提醒','有人上传照片或故事时通知'),
   sw(()=>store.settings.notifyTypes.anniversary,v=>store.settings.notifyTypes.anniversary=v,'纪念日提醒','生日与纪念日前提醒'),
   sw(()=>store.settings.notifyTypes.ai,v=>store.settings.notifyTypes.ai=v,'AI 回忆提醒','智能回忆生成时通知'),
   field('纪念日提前提醒天数',sel(String(store.settings.remindDays),v=>{store.settings.remindDays=Number(v);saveSettings()},
    [['0','当天'],['1','提前 1 天'],['3','提前 3 天'],['7','提前 7 天'],['30','提前 30 天']]))]
  case 'appearance':return[h('h3','外观与主题'),
   h('div',{class:'row'},[h('button',{class:'chip'+(store.settings.theme==='light'?' on':''),onClick:()=>{store.settings.theme='light';saveSettings()}},'浅色'),
    h('button',{class:'chip'+(store.settings.theme==='dark'?' on':''),onClick:()=>{store.settings.theme='dark';saveSettings()}},'深色模式')]),
   h('h3',{style:'margin-top:16px'},'字体大小'),
   h('div',{class:'row'},[h('button',{class:'chip'+(store.settings.fontSize==='standard'?' on':''),onClick:()=>{store.settings.fontSize='standard';saveSettings()}},'标准'),
    h('button',{class:'chip'+(store.settings.fontSize==='large'?' on':''),onClick:()=>{store.settings.fontSize='large';saveSettings()}},'大字模式')]),
   sw(()=>store.settings.elder,v=>store.settings.elder=v,'长辈模式','更大点击区域与简化操作')]
  case 'language':return[h('h3','语言 Language'),
   field('界面语言',sel(store.settings.lang,v=>{store.settings.lang=v;saveSettings();if(v==='en')store.say('English UI is planned; demo stays in Chinese for now')},
    [['zh','简体中文'],['en','English（规划中）']])),
   note('当前选择会被保存。')]
  case 'storage':return store.mode==='real'?[h('h3','存储与同步'),...realBackupPanel()]:[h('h3','存储与同步'),
   h('p',{class:'sub'},`体验数据约 ${usageKB.value} KB（本机浏览器估算）。照片 ${store.photos.length} 张 · 故事 ${store.stories.length} 篇 · 档案 ${store.archives.length} 件 · 回收站 ${store.trash.length} 项。`),
   h('div',{class:'progress'},[h('i',{style:'width:'+Math.min(95,Math.max(4,usageKB.value/10))+'%'})]),
   sw(()=>store.settings.autoBackup,v=>store.settings.autoBackup=v,'自动同步/备份','体验模式仅保存开关状态'),
   h('div',{class:'row',style:'margin-top:14px;flex-wrap:wrap'},[
    h('button',{class:'btn ghost',onClick:()=>store.ask({title:'重置体验数据？',body:'恢复为初始虚构家庭，当前修改会丢失。',ok:'重置',onOk:()=>{store.resetDemo();ensureSettings(store)}})},'重置体验数据'),
    h('button',{class:'btn danger',onClick:clearData},'清除体验数据')])]
  case 'data':return store.mode==='real'?[h('h3','数据管理'),note('真实家庭数据不能使用体验模式 JSON 导入、导出或注销。完整数据导出、恢复与账户删除将在验证后开放。'),h('button',{class:'btn soft',onClick:()=>tab.value='storage'},'前往原始媒体备份')]:[h('h3','数据管理'),
   note('导出/备份会下载 JSON 文件；恢复时导入该文件并校验字段，确认后才覆盖。注销为模拟流程，不操作真实账户。'),
   h('div',{class:'row',style:'flex-wrap:wrap'},[
    h('button',{class:'btn soft',onClick:()=>downloadJSON('yingqin-export-'+new Date().toISOString().slice(0,10)+'.json')},'导出我的数据'),
    h('button',{class:'btn soft',onClick:()=>downloadJSON('yingqin-backup-'+new Date().toISOString().slice(0,10)+'.json')},'备份')]),
   field('恢复：选择备份 JSON 文件',h('input',{class:'input',type:'file',accept:'.json,application/json',onChange:onImport})),
   importMsg.value?h('p',{class:'sub'},importMsg.value):null,
   h('h3',{style:'margin-top:24px'},'注销账户（模拟）'),
   delStep.value===0?h('button',{class:'btn danger',onClick:()=>delStep.value=1},'开始注销流程'):null,
   delStep.value===1?h('div',{class:'card',style:'background:var(--blush)'},[h('p','注销后家庭数据处理方式需按正式版规则确认。体验模式只模拟流程，不删除真实账户。'),
    h('label',{class:'row'},[h('input',{type:'checkbox',checked:delCheck.value,onChange:e=>delCheck.value=e.target.checked}),h('span','我已了解，并已导出需要保留的数据')]),
    field('输入「注销」确认',inp(delText.value,v=>delText.value=v,'注销')),
    h('div',{class:'row'},[h('button',{class:'btn ghost',onClick:()=>{delStep.value=0;delText.value='';delCheck.value=false}},'取消'),
     h('button',{class:'btn danger',onClick:()=>{if(!delCheck.value||delText.value.trim()!=='注销')return store.say('请勾选确认并输入「注销」')
       delStep.value=2;store.logout()}},'确认注销（模拟）')])]):null,
   delStep.value===2?h('div',null,[h('p','注销模拟完成：已退出登录，体验数据仍在本机（正式版将按规则处理）。'),
    h('button',{class:'btn',onClick:()=>router.push('/login')},'回到登录页')]):null]
  case 'help':return[h('h3','帮助与反馈'),
   field('反馈类型',sel(fbForm.value.type,v=>fbForm.value.type=v,[['功能建议','功能建议'],['问题报告','问题报告'],['使用咨询','使用咨询'],['其他','其他']])),
   field('标题 *',inp(fbForm.value.title,v=>fbForm.value.title=v,'一句话概括')),
   field('联系方式（可选）',inp(fbForm.value.contact,v=>fbForm.value.contact=v,'邮箱或手机号')),
   field('详细描述 *',area(fbForm.value.body,v=>fbForm.value.body=v,5,'发生了什么？你希望怎样？')),
   fbMsg.value?h('p',{class:'sub'},fbMsg.value):null,
   h('button',{class:'btn',onClick:submitFeedback},'提交反馈'),
   (store.feedback||[]).length?h('div',null,[h('h3',{style:'margin-top:22px'},'我的反馈记录'),
    ...(store.feedback||[]).map(f=>h('div',{key:f.id,class:'listitem'},[h('span',{style:'flex:1'},[h('b',f.title),h('div',{class:'muted'},f.type+' · '+f.at+' · '+f.status),h('div',f.body)]),
     h('button',{class:'btn ghost',onClick:()=>{store.feedback=store.feedback.filter(x=>x.id!==f.id);store.save()}},'删除')]))]):null]
  default:return[h('h3','关于映亲'),note('映亲 Yingqin · 每一代人，共同书写一个故事。体验模式使用虚构数据。'),
   h('div',{class:'row'},[h('button',{class:'btn soft',onClick:()=>router.push('/about')},'打开关于页'),
    h('button',{class:'btn ghost',onClick:()=>tab.value='help'},'帮助与反馈')])]}}
 return ()=>h('div',null,[head('设置','个人、家庭、隐私与外观。'),
  h('div',{class:'settings-grid',style:'margin-top:18px'},[
   h('nav',{class:'card settings-nav'},[...SETTINGS.map(([k,t])=>h('a',{key:k,href:'#',class:tab.value===k?'on':'',
     onClick:e=>{e.preventDefault();tab.value=k}},t)),
    h('a',{href:'#',onClick:e=>{e.preventDefault();store.ask({title:'退出登录？',body:'体验数据仍保存在本机。',ok:'退出',onOk:()=>{store.logout();router.push('/login')}})}},'退出登录')]),
   h('section',{class:'card'},panel())])])}}
export const AboutView={setup(){const router=useRouter()
 return ()=>h('div',{style:'max-width:760px;margin:0 auto;text-align:center'},[h(BrandMark,{size:72,style:'margin:24px auto'}),
  h('h1','映亲 Yingqin'),h('p',{class:'sub'},'每一代人，共同书写一个故事。'),h('p',{class:'sub'},'Every generation. One story.'),
  h('div',{class:'card',style:'text-align:left;margin-top:22px'},[
   h('h3','关于映亲'),h('p','映亲是面向全球家庭的 AI 家庭记忆记录、整理与传承平台：保存照片与视频，记录长辈的声音与人生经历，用 AI 采访整理家庭故事，把照片、声音、故事、人物和地点关联起来。'),
   h('h3','隐私说明'),h('p','家庭数据归家庭所有，我们不出售家庭数据、不以私人照片做广告。应用存在必要的本地草稿、缓存与录音暂存；端到端加密尚未实现，我们不作未实现承诺。体验模式使用虚构数据，只保存在本机。'),
   h('h3','用户协议要点'),h('p','请只上传你有权分享的内容；涉及儿童与长辈的内容请取得家人同意。正式版协议与隐私政策待定稿发布。'),
   h('h3','版本'),h('p',{class:'sub'},'体验模式 M12 · 数据为虚构家庭，与真实账户隔离。'),
   h('div',{class:'row'},[h('button',{class:'btn soft',onClick:()=>router.push('/settings?tab=help')},'帮助与反馈'),
    h('button',{class:'btn ghost',onClick:()=>router.push('/settings?tab=privacy')},'隐私设置')])])])}}
</script>
