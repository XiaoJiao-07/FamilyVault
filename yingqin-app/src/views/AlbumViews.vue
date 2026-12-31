<script>
import { ref, computed, h } from 'vue'; import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'; import PhotoViewer from '../components/PhotoViewer.vue'; import { useStore, nid } from '../store.js'
const fb=e=>{e.target.src='https://picsum.photos/seed/'+Math.random()+'/900/675'}
function UploadBox(props,{emit}){ const store=useStore(),prog=ref(0),busy=ref(false)
 function files(ev){ const list=[...ev.target.files]; if(!list.length)return; busy.value=true; prog.value=10
  const t=setInterval(()=>{prog.value+=30; if(prog.value>=100){clearInterval(t);busy.value=false
   list.forEach((f,i)=>store.addPhoto({id:nid('p'),src:URL.createObjectURL(f),title:f.name.replace(/\.[^.]+$/,''),date:new Date().toISOString().slice(0,10),place:'未标注地点',members:[],album:props.albumId||store.albums[0].id,fav:false,desc:'体验模式上传，仅保存在本机浏览器会话。'}))
   store.say(`已上传 ${list.length} 张（模拟上传，未发送到服务器）`); emit('done')}},260) }
 return ()=>h('div',{class:'card'},[h('h3','上传照片'),h('p',{class:'sub'},'体验模式模拟上传：文件只在本机预览，不发送到服务器。'),
  busy.value?h('div',null,[h('div',{class:'progress'},[h('i',{style:{width:prog.value+'%'}})]),h('p',{class:'muted'},'上传中 '+prog.value+'%')])
  :h('label',{class:'btn'},['选择照片上传',h('input',{type:'file',accept:'image/*,video/*',multiple:true,style:'display:none',onChange:files})])]) }
function PhotoGrid(props){ const view=ref(null),sel=ref(false),picked=ref(new Set()),store=useStore()
 function toggle(id){picked.value.has(id)?picked.value.delete(id):picked.value.add(id);picked.value=new Set(picked.value)}
 function batchDel(){store.ask({title:`删除选中的 ${picked.value.size} 张？`,body:'删除后进入回收站，可恢复。',ok:'删除',onOk:()=>{[...picked.value].forEach(id=>store.deletePhoto(id));picked.value.clear();sel.value=false;store.say('已移入回收站')}})}
 return ()=>h('div',null,[
  h('div',{class:'row',style:'margin:10px 0'},[h('button',{class:'btn ghost',onClick:()=>{sel.value=!sel.value;picked.value.clear()}},sel.value?'退出选择':'选择（批量管理）'),
   sel.value&&picked.value.size?h('button',{class:'btn danger',onClick:batchDel},`删除选中 ${picked.value.size} 张`):null]),
  props.photos.length?h('div',{class:'grid g4'},props.photos.map((p,i)=>h('div',{key:p.id,class:'photo',onClick:()=>sel.value?toggle(p.id):view.value=i,
    onContextmenu:e=>{e.preventDefault();sel.value=true;toggle(p.id)}},
   [h('img',{src:p.src,alt:p.title,loading:'lazy',onError:fb}),h('div',{class:'cap'},p.title),
    sel.value?h('span',{style:'position:absolute;top:10px;left:10px;background:#682337;color:#fff;border-radius:50%;width:28px;height:28px;display:grid;place-items:center'},picked.value.has(p.id)?'✓':''):null])))
  :h('div',{class:'empty'},'这里还没有照片，上传第一张吧。'),
  view.value!==null?h(PhotoViewer,{photos:props.photos,index:view.value,onClose:()=>view.value=null}):null]) }
export const AlbumsView={setup(){const store=useStore(),router=useRouter(),name=ref(''),desc=ref(''),show=ref(false),cat=ref('全部')
 const cats=['全部','共享相册','个人收藏','最近上传','人物','时间','地点','AI 智能分类']
 function create(){if(!name.value.trim())return store.say('请填写相册名称');const a=store.addAlbum(name.value,desc.value);show.value=false;name.value='';router.push('/albums/'+a.id)}
 return ()=>h('div',null,[h('div',{class:'between'},[h('div',null,[h('h1','家庭相册'),h('p',{class:'sub'},'全家人的照片，都在这里。')]),
   h('button',{class:'btn',onClick:()=>show.value=!show.value},'新建相册')]),
  h('div',null,cats.map(c=>h('button',{key:c,class:'chip'+(cat.value===c?' on':''),onClick:()=>{cat.value=c;if(c==='个人收藏')router.push('/favorites');if(c==='最近上传'||c==='人物'||c==='时间'||c==='地点'||c==='AI 智能分类')router.push('/photos?cat='+encodeURIComponent(c))}},c))),
  show.value?h('div',{class:'card',style:'margin-bottom:18px'},[h('h3','新建相册'),
   h('label',{class:'f'},[h('span','相册名称'),h('input',{class:'input',value:name.value,onInput:e=>name.value=e.target.value,placeholder:'例如：小满的成长'})]),
   h('label',{class:'f'},[h('span','简介'),h('input',{class:'input',value:desc.value,onInput:e=>desc.value=e.target.value})]),
   h('button',{class:'btn',onClick:create},'创建相册')]):null,
  h('div',{class:'grid g3'},store.albums.map(a=>h('div',{key:a.id},[
   h('div',{class:'photo albumcard',onClick:()=>router.push('/albums/'+a.id)},[h('img',{src:store.photo(a.cover)?.src,alt:a.name,loading:'lazy',onError:fb}),
    h('div',{class:'cap'},[a.name,h('br'),h('small',store.photos.filter(p=>p.album===a.id).length+' 张 · '+a.visibility)])]),
   h('p',{class:'sub'},a.desc)])))])}}
export const AlbumDetailView={setup(){const store=useStore(),route=useRoute(),router=useRouter()
 const album=computed(()=>store.album(route.params.id)),photos=computed(()=>store.photos.filter(p=>p.album===route.params.id))
 function edit(){store.ask({title:'相册权限',body:`当前：${album.value.visibility}\n点确定切换为「${album.value.visibility==='全家可见'?'仅管理员':'全家可见'}」（模拟保存，真实权限由 WorkBuddy 接入）`,ok:'切换',onOk:()=>{album.value.visibility=album.value.visibility==='全家可见'?'仅管理员':'全家可见';store.save()}})}
 return ()=>album.value?h('div',null,[h('button',{class:'btn ghost',onClick:()=>router.push('/albums')},'← 全部相册'),
  h('div',{class:'between',style:'margin-top:14px'},[h('div',null,[h('h1',album.value.name),h('p',{class:'sub'},album.value.desc+' · '+album.value.visibility)]),
   h('button',{class:'btn ghost',onClick:edit},'编辑与权限')]),
  h(UploadBox,{albumId:album.value.id}),h('h2','照片'),h(PhotoGrid,{photos:photos.value})])
  :h('div',{class:'empty'},'相册不存在')}}
export const PhotosView={setup(){const store=useStore(),route=useRoute(),q=ref('')
 const photos=computed(()=>store.photos.filter(p=>!q.value||(p.title+p.place+p.date).includes(q.value)))
 return ()=>h('div',null,[h('h1',route.query.cat?String(route.query.cat):'全部照片'),
  h('p',{class:'sub'},route.query.cat==='AI 智能分类'?'AI 按人物、地点与时间整理的示例分类（模拟结果）。':'单击查看大图，左右键或滑动切换，ESC 退出。'),
  h('input',{class:'input',placeholder:'按标题 / 地点 / 日期筛选',value:q.value,onInput:e=>q.value=e.target.value,style:'max-width:420px;margin:12px 0'}),
  h(UploadBox,{}),h('h2','照片'),h(PhotoGrid,{photos:photos.value})])}}
</script>
