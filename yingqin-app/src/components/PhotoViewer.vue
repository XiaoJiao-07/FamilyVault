<template>
<div class="viewer" @keydown.esc="$emit('close')" tabindex="0">
 <div class="bar"><button @click="$emit('close')">← 返回</button><b>{{photo.title}}</b><span style="opacity:.75">{{photo.date}} · {{photo.place}}</span><span style="flex:1"></span>
 <button @click="prev">上一张</button><button @click="next">下一张</button></div>
 <img class="main" :src="photo.src" :alt="photo.title" @error="fb" @touchstart="ts=$event.touches[0].clientX" @touchend="swipe"/>
 <div class="bar">
  <button @click="store.toggleFav(photo.id)">{{photo.fav?'已收藏':'收藏'}}</button>
  <button @click="setAlbumCover">设为相册封面</button>
  <button @click="setFamilyCover">设为家庭首页封面</button>
  <button @click="editInfo">编辑信息</button>
  <button @click="router.push('/ai/interview?photo='+photo.id)">发起 AI 采访</button>
  <a :href="photo.src" target="_blank" rel="noreferrer"><button>下载原图</button></a>
  <button @click="del">删除</button>
 </div>
 <p style="padding:0 20px 16px;opacity:.85">{{photo.desc}} 关联家人：{{photo.members.map(id=>store.member(id)?.name).filter(Boolean).join('、')||'未关联'}}</p>
</div></template>
<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'; import { useRouter } from 'vue-router'; import { useStore } from '../store.js'
const props=defineProps({photos:{type:Array,required:true},index:{type:Number,default:0}})
const emit=defineEmits(['close']); const store=useStore(), router=useRouter(), i=ref(props.index), ts=ref(0)
const photo=computed(()=>props.photos[i.value]||props.photos[0])
const fb=e=>{e.target.src='https://picsum.photos/seed/'+photo.value.id+'/1200/900'}
function prev(){i.value=(i.value-1+props.photos.length)%props.photos.length}
function next(){i.value=(i.value+1)%props.photos.length}
function swipe(e){const dx=e.changedTouches[0].clientX-ts.value; if(dx>40)prev(); if(dx<-40)next()}
function key(e){if(e.key==='ArrowLeft')prev(); if(e.key==='ArrowRight')next(); if(e.key==='Escape')emit('close')}
onMounted(()=>addEventListener('keydown',key)); onUnmounted(()=>removeEventListener('keydown',key))
function setAlbumCover(){const a=store.album(photo.value.album); if(a){a.cover=photo.value.id;store.save();store.say('已设为相册封面（模拟保存）')}}
function setFamilyCover(){store.family.coverPhotoId=photo.value.id;store.save();store.say('已设为家庭首页封面（与相册封面分开保存）')}
function editInfo(){store.ask({title:'编辑照片信息',body:`标题：${photo.value.title}\n地点：${photo.value.place}\n（体验模式：点确定将标题加上「· 已整理」演示编辑联动）`,ok:'保存',onOk:()=>{photo.value.title=photo.value.title.replace(/ · 已整理$/,'')+' · 已整理';store.save();store.say('照片信息已更新')}})}
function del(){store.ask({title:'删除这张照片？',body:'删除后会进入回收站，可以恢复。',ok:'删除',onOk:()=>{store.deletePhoto(photo.value.id);emit('close');store.say('已移入回收站')}})}
</script>
