<template>
<div class="home-page">
 <div class="greet">
  <div><h1>{{greeting}}，{{store.user.name}}</h1><p>{{todayLabel}} · {{subtitle}}</p></div>
  <div class="slogan-en"><b>Every generation. One story.</b><br>每一代人，共同书写一个故事</div>
 </div>
 <div class="home-grid"><div class="home-main">
  <figure v-if="store.coverPhoto" class="cover">
   <SafeImg :src="store.coverPhoto.src" :alt="store.coverPhoto.title" :style="{objectPosition:`50% ${currentCoverPos}%`}"/>
   <figcaption>
    <div><b>{{store.family.name}} · {{store.coverPhoto.title}}</b>
    <span>家庭封面 · {{coverMeta}}</span></div>
    <div v-if="canManageCover" class="cover-actions">
     <button v-if="real && store.homeCoverError" class="edit" :disabled="coverBusy" @click="store.refreshHomeCover()">刷新封面</button>
     <button class="edit" :disabled="coverBusy || (real && !store.homeCoverReady)" @click="pickCover">更换封面</button>
     <button class="edit" :disabled="coverBusy || (real && !store.homeCoverReady)" @click="crop">调整裁剪</button>
    </div>
   </figcaption>
  </figure>
  <section v-else class="cover cover-empty">
   <div><b>还没有家庭封面</b><span>{{real?(store.homeCoverLoading?'正在读取家庭封面…':store.homeCoverError||'选择共享照片作为家庭封面，与相册封面独立。'):'上传第一张照片后，就能把它设为'+store.family.name+'的封面。'}}</span>
   <button v-if="real && store.homeCoverError" class="edit" :disabled="coverBusy" @click="store.refreshHomeCover()">刷新封面</button>
   <button v-if="canManageCover && store.photos.length && (!real || store.homeCoverReady)" class="edit" :disabled="coverBusy" @click="pickCover">选择封面</button>
   <router-link v-if="!store.photos.length" to="/photos" class="edit">上传照片</router-link></div>
  </section>

  <section class="sec">
   <div class="sec-head"><h2>最近上传</h2><span>家人刚刚分享的瞬间</span>
    <router-link to="/photos">查看全部<Icon name="chev" :size="15"/></router-link></div>
   <div v-if="recent.length" class="photo-row">
    <div v-for="(p,i) in recent" :key="p.id" class="ph" @click="openRecent(i)">
     <SafeImg :src="p.src" :alt="p.title"/><div class="cap">{{p.title}} · {{p.date}}</div>
    </div>
   </div>
   <div v-else-if="store.mode==='real' && (store.mediaLoading || store.mediaError)" class="home-empty">{{store.mediaError || '正在读取家庭照片…'}}</div>
   <div v-else class="home-empty">还没有照片，<router-link to="/photos">上传第一张</router-link>，让家人的瞬间留在这里。</div>
  </section>

  <section class="sec">
   <div class="sec-head"><h2>共享相册</h2><span>全家人共同维护</span>
    <router-link to="/albums">进入相册<Icon name="chev" :size="15"/></router-link></div>
   <div v-if="homeAlbums.length" class="album-row">
    <router-link v-for="a in homeAlbums" :key="a.id" :to="'/albums/'+a.id" class="album">
     <div class="ph"><SafeImg :src="a.coverSrc || albumCover(a)?.src" :alt="a.name"/></div>
     <b>{{a.name}}</b><span>{{albumMeta(a)}}</span>
    </router-link>
   </div>
   <div v-else-if="store.mode==='real' && (store.mediaLoading || store.mediaError)" class="home-empty">{{store.mediaError || '正在读取共享相册…'}}</div>
   <div v-else class="home-empty">还没有共享相册，<router-link to="/albums">新建一个相册</router-link>，邀请家人一起维护。</div>
  </section>
 </div>

 <aside class="rail">
  <div class="block">
   <h3><Icon name="clock" :size="17"/>往年今日</h3>
   <div v-if="todayPhoto" class="today" @click="viewToday">
    <SafeImg :src="todayPhoto.src" :alt="todayPhoto.title"/>
    <div><b>{{todayYears}} 年前的今天，{{todayPhoto.title}}</b>
    <span>{{formatDate(todayPhoto.date)}}{{todayPhoto.place?' · '+todayPhoto.place:''}}</span></div>
   </div>
   <p v-else class="rail-empty">往年今日还没有照片。这一天还没有往年的记录，上传照片后会在这里重逢。</p>
  </div>
  <div class="block">
   <h3><Icon name="heart" :size="17"/>即将到来的纪念日</h3>
   <template v-if="upcoming.length">
    <div v-for="a in upcoming" :key="a.id" class="anni">
     <div class="date"><div><b>{{dayOf(a.nextDate)}}</b><span>{{monthOf(a.nextDate)}} 月</span></div></div>
     <div><b>{{a.title}}</b><span>{{a.days===0?'就是今天':'还有 '+a.days+' 天'}}</span></div>
    </div>
   </template>
   <p v-else class="rail-empty">还没有纪念日，<router-link to="/anniversaries">添加一个重要日子</router-link>。</p>
  </div>
  <div class="block">
   <div class="ai-card">
    <div class="ai-head"><Icon name="spark" :size="17"/>Yingqin AI 回忆<span class="soon">后续规划</span></div>
    <p>{{aiText}}</p>
    <router-link to="/ai/memories" class="ai-btn">查看这段回忆</router-link>
   </div>
  </div>
 </aside></div>
</div>
<PhotoViewer v-if="view!==null&&viewerPhotos.length" :photos="viewerPhotos" :index="view" @close="view=null"/>
<div v-if="picking" class="modal-wrap" @click.self="!coverBusy && (picking=false)"><div class="modal" style="width:min(760px,100%)"><h3>选择家庭封面照片</h3>
 <p class="sub">家庭首页封面与相册封面分开保存，互不影响。</p>
 <div v-if="store.photos.length" class="grid g3"><div v-for="p in store.photos" :key="p.id" class="photo" role="button" tabindex="0" @keydown.enter.prevent="choose(p)" @click="choose(p)"><SafeImg :src="p.src" :alt="p.title"/><div class="cap">{{p.title}}</div></div></div>
 <div v-else class="empty">还没有照片可选，先去相册上传一张吧。</div>
 <p v-if="real && store.homeCoverError" class="sub" role="alert">{{store.homeCoverError}}</p>
 <button v-if="real && store.mediaHasMore" class="btn ghost" :disabled="store.mediaLoading || coverBusy" @click="store.refreshMedia({more:true})">加载更多照片</button>
 <button v-if="real && store.homeCoverError" class="btn ghost" :disabled="coverBusy" @click="reloadCover">刷新后重新选择</button>
 <button class="btn ghost" style="margin-top:16px" :disabled="coverBusy" @click="picking=false">取消</button></div></div>
<div v-if="cropping&&store.coverPhoto" class="modal-wrap" @click.self="!coverBusy && (cropping=false)"><div class="modal"><h3>调整家庭封面裁剪位置</h3>
 <p class="sub">拖动滑杆调整封面照片的垂直取景位置，实时预览。</p>
 <figure class="cover" style="margin:12px 0"><SafeImg :src="store.coverPhoto.src" :alt="store.coverPhoto.title" :style="{objectPosition:`50% ${cropPos}%`}"/></figure>
 <label class="f"><span>垂直位置 {{cropPos}}%</span><input type="range" min="0" max="100" v-model.number="cropPos" :disabled="coverBusy" style="width:100%"/></label>
 <p v-if="real && store.homeCoverError" class="sub" role="alert">{{store.homeCoverError}}</p>
 <div class="row" style="justify-content:flex-end"><button v-if="real && store.homeCoverError" class="btn ghost" :disabled="coverBusy" @click="reloadCover">刷新封面</button><button class="btn ghost" :disabled="coverBusy" @click="cropping=false">取消</button>
 <button class="btn" :disabled="coverBusy || (real && !store.homeCoverReady)" @click="saveCrop">保存裁剪</button></div></div></div>
</template>
<script setup>
import { ref, computed, onMounted } from 'vue'; import Icon from '../components/Icon.vue'; import PhotoViewer from '../components/PhotoViewer.vue'; import SafeImg from '../components/SafeImg.vue'; import { useStore } from '../store.js'
import { onThisDay, upcomingAnniversaries, parseDateParts } from '../lib/home.js'
const store=useStore(),view=ref(null),viewerPhotos=ref([]),picking=ref(false),cropping=ref(false),cropPos=ref(50)
const real=store.mode==='real'
const canManageCover=computed(()=>!real||store.user.familyRole==='owner')
const coverBusy=computed(()=>real&&(store.homeCoverSaving||store.homeCoverLoading))
const currentCoverPos=computed(()=>real?store.coverPosition:store.family.coverPos)
const openedScope=real?store.draftScope:null
const editVersion=ref(null),cropMedia=ref(null)
onMounted(()=>{if(real && !store.homeCoverReady && !store.homeCoverLoading)store.refreshHomeCover()})
const now=new Date()
const greeting=computed(()=>{const h=now.getHours();return h<6?'夜深了':h<12?'早上好':h<18?'下午好':'晚上好'})
const todayLabel=`${now.getMonth()+1} 月 ${now.getDate()} 日，星期${'日一二三四五六'[now.getDay()]}`
const subtitle=computed(()=>store.photos.length
  ?`${store.family.name}的记忆，今天也好好保存着（共 ${store.photos.length} 张照片）。`
  :`${store.family.name}还没有照片，上传第一张，开始保存家人的故事。`)
const coverMeta=computed(()=>{const p=store.coverPhoto;if(!p)return ''
  return [formatDate(p.date),p.place].filter(Boolean).join(' · ')})
// 最近上传：新照片由 addPhoto 置于队首，取前 4 张一行；不足 4 张按实际数量显示。
const recent=computed(()=>store.photos.slice(0,4))
const homeAlbums=computed(()=>store.albums.slice(0,4))
const albumPhotos=id=>store.photos.filter(p=>p.album===id||p.albumIds?.includes(id))
const albumCover=a=>store.photo(a.cover)||albumPhotos(a.id)[0]||null
function albumMeta(a){
  if(store.mode==='real')return a.itemCount+' 张 · 全家可见'
  const ps=albumPhotos(a.id)
  const members=new Set(ps.flatMap(p=>p.members||[])).size
  return members?`${ps.length} 张 · ${members} 位成员`:`${ps.length} 张 · ${a.visibility||'全家可见'}`
}
// 往年今日：按月日动态匹配往年照片，无匹配显示空状态，不使用固定下标。
const todayPhoto=computed(()=>onThisDay(store.photos,now)[0]||null)
const todayYears=computed(()=>{const d=parseDateParts(todayPhoto.value?.date)
  return d?now.getFullYear()-d.year:0})
const upcoming=computed(()=>upcomingAnniversaries(store.anniversaries,now,2))
const aiText=computed(()=>store.photos.length
  ?`为你整理了家里的 ${store.photos.length} 张照片与 ${store.stories.length} 篇故事（示例体验）。想看看吗？`
  :'上传照片后，Yingqin AI 会帮你把它们整理成一段段回忆（后续规划）。')
function formatDate(v){const d=parseDateParts(v);return d?`${d.year} 年 ${d.month} 月 ${d.day} 日`:''}
const dayOf=v=>parseDateParts(v)?.day??''
const monthOf=v=>parseDateParts(v)?.month??''
function viewToday(){if(!todayPhoto.value)return;viewerPhotos.value=[todayPhoto.value];view.value=0}
function openRecent(i){viewerPhotos.value=recent.value;view.value=i}
function pickCover(){
 if(!canManageCover.value||coverBusy.value)return
 if(real&&!store.homeCoverReady)return store.say('请刷新家庭封面后重试')
 editVersion.value=real?store.homeCoverVersion:null
 picking.value=true
}
async function choose(p){
 if(real){
  if(coverBusy.value||!canManageCover.value||openedScope!==store.draftScope||!store.homeCoverReady)return
  if(await store.saveHomeCover(p.mediaId,50,editVersion.value)&&openedScope===store.draftScope){picking.value=false;store.say('家庭封面已更换')}
  return
 }
 store.family.coverPhotoId=p.id;store.save();picking.value=false;store.say('家庭封面已更换（模拟保存）')
}
function crop(){
 if(!canManageCover.value||coverBusy.value||!store.coverPhoto)return
 if(real&&!store.homeCoverReady)return store.say('请刷新家庭封面后重试')
 cropPos.value=currentCoverPos.value;editVersion.value=real?store.homeCoverVersion:null;cropMedia.value=store.coverPhoto.mediaId
 cropping.value=true
}
async function saveCrop(){
 if(real){
  if(coverBusy.value||openedScope!==store.draftScope||!store.homeCoverReady)return
  if(await store.saveHomeCover(cropMedia.value,cropPos.value,editVersion.value)&&openedScope===store.draftScope){cropping.value=false;store.say('封面裁剪位置已保存')}
  return
 }
 store.family.coverPos=cropPos.value;store.save();cropping.value=false;store.say('封面裁剪位置已保存（模拟）')
}
async function reloadCover(){picking.value=false;cropping.value=false;await store.refreshHomeCover()}
</script>
