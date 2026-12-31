<template>
<h1>{{greeting}}，{{store.user.name}}</h1><p class="sub">{{store.family.name}}的记忆，今天也好好保存着。</p>
<div class="home-grid" style="margin-top:22px"><div>
 <section class="hero"><SafeImg :src="store.coverPhoto.src" :alt="store.coverPhoto.title" :style="{objectPosition:`50% ${store.family.coverPos}%`}"/>
  <div class="veil"></div><div class="txt"><p>家庭封面 · {{store.coverPhoto.title}}</p><h2>每一代人，共同书写一个故事</h2>
  <div class="row"><button class="btn" @click="pickCover">更换家庭封面</button><button class="btn ghost" @click="crop">调整裁剪位置</button></div></div></section>
 <div class="between"><h2>最近上传</h2><router-link to="/photos" class="sub">查看全部照片 ›</router-link></div>
 <div class="grid g3"><div v-for="(p,i) in store.photos.slice(0,6)" :key="p.id" class="photo" @click="view=i"><SafeImg :src="p.src" :alt="p.title"/><div class="cap">{{p.title}}</div></div></div>
 <div class="between"><h2>共享相册</h2><router-link to="/albums" class="sub">查看全部相册 ›</router-link></div>
 <div class="grid g2"><router-link v-for="a in store.albums.slice(0,4)" :key="a.id" :to="'/albums/'+a.id" class="photo albumcard">
  <SafeImg :src="store.photo(a.cover)?.src" :alt="a.name"/><div class="cap">{{a.name}}<br><small>{{count(a.id)}} 张 · {{a.visibility}}</small></div></router-link></div>
 <h2>家庭动态</h2><div class="card"><div v-for="a in store.activity" :key="a.id" class="listitem"><Icon name="clock"/><span style="flex:1">{{a.text}}</span><span class="muted">{{a.time}}</span></div></div>
</div>
<aside class="rail">
 <div class="card"><p class="muted">YINGQIN</p><h3 style="font-size:21px">Every generation.<br>One story.</h3><p class="sub">让照片有声音，让家人的故事留下来。</p></div>
 <router-link to="/photos" class="card"><h3>往年今日</h3><SafeImg :src="store.photos[13].src" :alt="store.photos[13].title" style="border-radius:12px;aspect-ratio:16/9;width:100%"/><p class="sub">{{store.photos[13].title}} · {{store.photos[13].date}}</p></router-link>
 <div class="card"><div class="between"><h3>即将到来的纪念日</h3><router-link to="/anniversaries" class="muted">全部 ›</router-link></div>
  <div v-for="a in store.anniversaries" :key="a.id" class="listitem"><Icon name="calendar"/><span style="flex:1">{{a.title}}</span><span class="muted">{{a.date}}</span></div></div>
 <router-link to="/ai/memories" class="card"><h3><Icon name="spark"/> Yingqin AI 回忆</h3><p class="sub">AI 把去年的除夕整理成了一段回忆：团圆饭、全家福，还有爷爷的笑声。（示例体验）</p><span class="btn soft">查看回忆</span></router-link>
 <router-link to="/stories/s1" class="card"><h3>今日故事</h3><p class="sub">《爷爷的第一辆自行车》——听爷爷讲一九七二年的老街。</p></router-link>
</aside></div>
<PhotoViewer v-if="view!==null" :photos="store.photos.slice(0,6)" :index="view" @close="view=null"/>
<div v-if="picking" class="modal-wrap" @click.self="picking=false"><div class="modal" style="width:min(760px,100%)"><h3>选择家庭封面照片</h3>
 <p class="sub">家庭首页封面与相册封面分开保存，互不影响。</p>
 <div class="grid g3"><div v-for="p in store.photos" :key="p.id" class="photo" @click="choose(p)"><SafeImg :src="p.src" :alt="p.title"/><div class="cap">{{p.title}}</div></div></div>
 <button class="btn ghost" style="margin-top:16px" @click="picking=false">取消</button></div></div>
<div v-if="cropping" class="modal-wrap" @click.self="cropping=false"><div class="modal"><h3>调整家庭封面裁剪位置</h3>
 <p class="sub">拖动滑杆调整封面照片的垂直取景位置，实时预览。</p>
 <div class="hero" style="min-height:220px"><SafeImg :src="store.coverPhoto.src" :alt="store.coverPhoto.title" :style="{objectPosition:`50% ${cropPos}%`}"/></div>
 <label class="f"><span>垂直位置 {{cropPos}}%</span><input type="range" min="0" max="100" v-model.number="cropPos" style="width:100%"/></label>
 <div class="row" style="justify-content:flex-end"><button class="btn ghost" @click="cropping=false">取消</button>
 <button class="btn" @click="saveCrop">保存裁剪</button></div></div></div>
</template>
<script setup>
import { ref, computed } from 'vue'; import Icon from '../components/Icon.vue'; import PhotoViewer from '../components/PhotoViewer.vue'; import SafeImg from '../components/SafeImg.vue'; import { useStore } from '../store.js'
const store=useStore(),view=ref(null),picking=ref(false),cropping=ref(false),cropPos=ref(50)
const greeting=computed(()=>{const h=new Date().getHours();return h<6?'夜深了':h<12?'早上好':h<18?'下午好':'晚上好'})
const count=id=>store.photos.filter(p=>p.album===id).length
function pickCover(){picking.value=true}
function choose(p){store.family.coverPhotoId=p.id;store.save();picking.value=false;store.say('家庭封面已更换（模拟保存）')}
function crop(){cropPos.value=store.family.coverPos;cropping.value=true}
function saveCrop(){store.family.coverPos=cropPos.value;store.save();cropping.value=false;store.say('封面裁剪位置已保存（模拟）')}
</script>
