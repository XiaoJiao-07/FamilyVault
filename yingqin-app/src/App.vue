<template>
<router-view v-if="route.name==='login'"/>
<div v-else class="shell">
 <aside class="side">
  <router-link to="/" class="brand"><BrandMark :size="42"/><span><b>映亲 Yingqin</b><small>Every generation. One story.</small></span></router-link>
  <nav class="nav">
   <router-link v-for="n in nav" :key="n.to" :to="n.to" :class="{on:active(n.to)}"><Icon :name="n.icon"/>{{n.label}}</router-link>
  </nav><div class="sp"></div>
  <nav class="nav">
   <router-link to="/trash" :class="{on:active('/trash')}"><Icon name="trash"/>回收站</router-link>
   <router-link to="/settings" :class="{on:active('/settings')}"><Icon name="settings"/>设置</router-link>
  </nav>
  <button class="account" @click="acct=!acct"><span class="avatar"><img v-if="avatarUrl" :src="avatarUrl" alt="头像"/><template v-else>{{store.user.initial}}</template></span><span><b>{{store.user.name}}</b><br><small class="muted">{{store.user.role}} · {{store.family.name}}</small></span></button>
  <div v-if="acct" class="card" style="padding:10px">
   <button class="listitem" @click="go('/me')">个人中心</button>
   <button class="listitem" @click="go('/family-space')">家庭空间管理</button>
   <button class="listitem" @click="logout">退出登录</button>
  </div>
 </aside>
 <main class="main">
  <div class="topbar">
   <router-link to="/search" class="searchpill"><Icon name="search" :size="19"/>搜索照片、家人、故事…</router-link>
   <div style="flex:1"></div>
   <button class="famswitch" @click="fam=!fam">{{store.family.name}} <Icon name="chev" :size="16"/></button>
   <router-link to="/notifications" class="iconbtn" aria-label="消息通知"><Icon name="bell"/><span v-if="store.unread" class="badge">{{store.unread}}</span></router-link>
   <router-link to="/me" class="avatar" aria-label="个人中心"><img v-if="avatarUrl" :src="avatarUrl" alt="头像"/><template v-else>{{store.user.initial}}</template></router-link>
  </div>
  <div v-if="fam" class="card" style="margin-bottom:18px">
   <h3>切换家庭</h3><p class="sub">当前家庭：{{store.family.name}}（{{store.mode==='real'?'真实家庭，切换会归档当前家庭身份，旧数据完整保留':'体验模式仅一个虚构家庭'}}）</p>
   <div class="row" style="flex-wrap:wrap"><button class="btn soft" @click="go('/family-space')">家庭空间管理</button><button class="btn ghost" @click="invite">邀请家人</button><button class="btn ghost" @click="fam=false">关闭</button></div>
   <div class="form-grid" style="margin-top:14px">
    <div><label class="f"><span>{{store.mode==='real'?'创建新家庭':'创建新家庭（模拟）'}}</span><input class="input" v-model="newFamily" placeholder="家庭名称"/></label>
    <button class="btn" :disabled="busy" @click="createFamily">创建并切换</button></div>
    <div><label class="f"><span>{{store.mode==='real'?'邀请码加入家庭':'邀请码加入（模拟）'}}</span><input class="input" v-model="joinCode" placeholder="例如 YQ-2026-CHEN"/></label>
    <button class="btn ghost" :disabled="busy" @click="joinFamily">加入家庭</button></div>
   </div>
  </div>
  <div v-if="store.mode==='real'" class="demo-banner"><span>真实模式 · 账户、家庭、人物、共享相册及已发布采访故事来自服务端；胶囊、AI 等仍在开发中</span><button @click="go('/members')">确认我的身份</button></div>
  <div v-else class="demo-banner"><span>体验模式 · 虚构家庭数据，与真实账户隔离，所有保存均为本地模拟</span><button @click="store.resetDemo()">重置体验数据</button></div>
  <router-view :key="(store.mode==='real' ? (store.draftScope || 'real-unbound') : 'demo') + (route.name==='album' ? ':album:'+String(route.params.id) : '')"/>
 </main>
 <nav class="bottomnav">
  <router-link to="/" :class="{on:active('/')}"><Icon name="home"/>首页</router-link>
  <router-link to="/albums" :class="{on:active('/albums')}"><Icon name="image"/>相册</router-link>
  <router-link to="/ai" class="ai" aria-label="Yingqin AI"><Icon name="spark" :size="26"/></router-link>
  <router-link to="/memory" :class="{on:active('/memory')}"><Icon name="book"/>记忆</router-link>
  <router-link to="/me" :class="{on:active('/me')}"><Icon name="users"/>我的</router-link>
 </nav>
</div>
<div v-if="store.toast" class="toast">{{store.toast}}</div>
<div v-if="store.modal" class="modal-wrap" @click.self="store.modal=null"><div class="modal">
 <h3>{{store.modal.title}}</h3><p class="sub" style="white-space:pre-line">{{store.modal.body}}</p>
 <div class="row" style="justify-content:flex-end;margin-top:18px"><button class="btn ghost" @click="store.modal=null">取消</button>
 <button class="btn" @click="confirm">{{store.modal.ok||'确定'}}</button></div>
</div></div>
</template>
<script setup>
import { ref, watchEffect, onMounted } from 'vue'; import { useRoute, useRouter } from 'vue-router'
import BrandMark from './components/BrandMark.vue'; import Icon from './components/Icon.vue'; import { useStore, useDemoStore } from './store.js'
import { getActiveMode, hasRealSessionToken, setActiveMode } from './services/realMode.js'
import { mayChangeInterviewContext } from './lib/interviewDeviceDraft.js'
import { isStaleScopeError } from './services/realClient.js'
const store=useStore(), route=useRoute(), router=useRouter(), acct=ref(false), fam=ref(false), newFamily=ref(''), joinCode=ref(''), avatarUrl=ref(''), busy=ref(false)
const nav=[['/','home','首页'],['/albums','image','家庭相册'],['/members','users','家庭成员'],['/graph','graph','家族图谱'],['/map','map','记忆地图'],['/capsules','capsule','时光胶囊'],['/archive','archive','家庭档案'],['/stories','book','家庭故事'],['/ai','spark','Yingqin AI']]
 .map(([to,icon,label])=>({to,icon,label}))
const active=p=>p==='/'?route.path==='/':route.path.startsWith(p)
function go(p){acct.value=false;fam.value=false;router.push(p)}
function allowContextChange(){
 if(!mayChangeInterviewContext())return false
 // A session-only interview may still exist after leaving the interview route.
 if(store.interviewDraft){
  store.say('当前会话仍有采访草稿，请返回采访保留或明确丢弃后再退出或切换家庭')
  return false
 }
 return true
}
async function logout(){
 if(store.mode==='real'){
  if(!allowContextChange())return
  try{await store.logout()}finally{setActiveMode('demo')}
  window.location.href = '/?w14=demo#/login'
  return
 }
 store.logout()
 router.push('/login')
}
function invite(){fam.value=false;store.ask({title:'邀请家人',body:`把邀请码发给家人：${store.family.inviteCode}\n（${store.mode==='real'?'真实家庭邀请码':'体验模式'}）`,ok:'复制邀请码',onOk:()=>{navigator.clipboard?.writeText(store.family.inviteCode);store.say('邀请码已复制')}})}
function confirm(){const m=store.modal;store.modal=null;m.onOk&&m.onOk()}
watchEffect(()=>{document.documentElement.dataset.theme=store.settings.theme;document.documentElement.dataset.font=store.settings.fontSize;document.documentElement.dataset.elder=store.settings.elder?'1':'0'})
watchEffect(async()=>{const a=store.user.avatar; if(!a){avatarUrl.value='';return}
 if(a.startsWith('idb:')){try{const {getObjectURL}=await import('./lib/idb.js');avatarUrl.value=await getObjectURL(a.slice(4))||''}catch(e){avatarUrl.value=''}} else { const {resolveAsset}=await import('./assets/photos.js'); avatarUrl.value=resolveAsset(a) }})
async function createFamily(){
 if(!newFamily.value.trim())return store.say('请填写家庭名称')
 if(store.mode==='real'){
  if(!allowContextChange())return
  busy.value=true
  try{
   await store.createFamily(newFamily.value.trim(),true)
   fam.value=false;store.say('已创建并切换到「'+store.family.name+'」')
  }catch(e){store.say(isStaleScopeError(e)?'请求已过期，请重试':(e?.message||'创建家庭失败'))}
  finally{busy.value=false}
  return
 }
 store.family.name=newFamily.value.trim();store.family.inviteCode='YQ-'+Math.random().toString(36).slice(2,6).toUpperCase();store.save();fam.value=false;store.say('已创建并切换到「'+store.family.name+'」（模拟）')
}
async function joinFamily(){
 const code=joinCode.value.trim()
 if(!/^[A-Za-z0-9_-]{4,40}$/.test(code))return store.say('请填写有效的家庭邀请码')
 if(store.mode==='real'){
  if(!allowContextChange())return
  busy.value=true
  try{
   await store.switchFamily(code,true)
   fam.value=false;store.say('已加入「'+store.family.name+'」，人物与称谓已刷新')
  }catch(e){
   if(e?.status===409&&e?.reason==='confirmation-required'){
    store.ask({title:'确认加入新家庭？',body:e.message||'当前家庭身份将归档，旧家庭数据会完整保留。',ok:'确认加入',onOk:async()=>{
     if(!allowContextChange())return
     try{await store.switchFamily(code,true);fam.value=false;store.say('已加入「'+store.family.name+'」')}catch(err2){store.say(err2?.message||'加入家庭失败')}
    }})
   } else store.say(isStaleScopeError(e)?'请求已过期，请重试':(e?.message||'加入家庭失败'))
  }
  finally{busy.value=false}
  return
 }
 fam.value=false;store.say('已通过邀请码加入家庭（体验模式）')
}
onMounted(async()=>{
 if(getActiveMode()==='real'||hasRealSessionToken()){
  setActiveMode('real');useDemoStore().loggedIn=false
  try{await store.restoreSession()}catch(e){store.clearSession()}
  if(!store.loggedIn&&route.name!=='login')router.replace('/login')
  return
 }
 if(!store.loggedIn&&route.name!=='login')router.replace('/login')
})
</script>

