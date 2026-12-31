import { defineStore } from 'pinia'
import { seedState } from './data.js'
const KEY='yingqin-m12-demo-v1'
function load(){ try{ const s=localStorage.getItem(KEY); if(s) return JSON.parse(s) }catch(e){} return seedState() }
let uid=1000; export const nid=p=>p+(++uid)+Date.now().toString(36)
export const useStore=defineStore('yingqin',{state:()=>({...load(),toast:'',modal:null}),
 getters:{
  photo:s=>id=>s.photos.find(p=>p.id===id), member:s=>id=>s.members.find(m=>m.id===id),
  album:s=>id=>s.albums.find(a=>a.id===id), coverPhoto:s=>s.photos.find(p=>p.id===s.family.coverPhotoId)||s.photos[0],
  unread:s=>s.notifications.filter(n=>!n.read).length },
 actions:{
  save(){ try{localStorage.setItem(KEY,JSON.stringify({...this.$state,toast:'',modal:null}))}catch(e){} },
  say(t){ this.toast=t; setTimeout(()=>{if(this.toast===t)this.toast=''},2600) },
  ask(modal){ this.modal=modal },
  resetDemo(){ const s=seedState(); Object.assign(this.$state,s); this.save(); this.say('体验数据已重置') },
  loginDemo(){ this.loggedIn=true; this.mode='demo'; this.save() },
  logout(){ this.loggedIn=false; this.save() },
  addAlbum(name,desc){ const a={id:nid('a'),name,desc:desc||'',cover:this.photos[0]?.id,visibility:'全家可见'}; this.albums.unshift(a); this.save(); return a },
  addPhoto(p){ this.photos.unshift(p); this.activity.unshift({id:nid('ac'),text:`你 上传了「${p.title}」`,time:'刚刚'}); this.save() },
  deletePhoto(id){ const i=this.photos.findIndex(p=>p.id===id); if(i>=0){ this.trash.unshift({...this.photos[i],kind:'照片',deletedAt:'刚刚'}); this.photos.splice(i,1); this.save() } },
  restoreTrash(id){ const i=this.trash.findIndex(t=>t.id===id); if(i>=0){ const t=this.trash.splice(i,1)[0]; if(t.kind==='照片') this.photos.unshift(t); this.save() } },
  purgeTrash(id){ this.trash=this.trash.filter(t=>t.id!==id); this.save() },
  toggleFav(id){ const p=this.photo(id); if(p){p.fav=!p.fav; this.save()} },
  addMember(m){ this.members.push(m); this.save(); return m },
  addStory(s){ this.stories.unshift(s); this.save(); return s },
  addCapsule(c){ this.capsules.unshift(c); this.save() },
  addArchive(a){ this.archives.unshift(a); this.save() },
  addPlace(p){ this.places.push(p); this.save() },
  addInterview(i){ this.interviews.unshift(i); this.save() },
 }})
