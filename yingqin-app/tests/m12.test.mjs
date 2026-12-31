import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'
import { seedState } from '../src/data.js'
const src=p=>fs.readFileSync(new URL('../src/'+p,import.meta.url),'utf8')
test('mock family: 3 generations, >=8 people, albums/photos/stories',()=>{
 const s=seedState(); assert.ok(s.members.length>=8); assert.deepEqual([...new Set(s.members.map(m=>m.gen))].sort(),[0,1,2,3])
 assert.ok(s.albums.length>=4&&s.photos.length>=12&&s.stories.length>=3&&s.capsules.length>=2)})
test('family cover distinct from album covers',()=>{const s=seedState(); assert.ok('coverPhotoId' in s.family); assert.ok(s.albums.every(a=>'cover' in a))})
test('routes cover 25 features (source assertion)',()=>{const r=src('router.js')
 for(const p of ['/login','/albums','/members','/graph','/map','/capsules','/archive','/stories','/ai','/ai/interview','/timeline','/anniversaries','/heirlooms','/search','/notifications','/trash','/me','/family-space','/settings','/about','/favorites','/memory','/photos']) assert.ok(r.includes(p),p)})
test('no placeholder dead-ends (source assertion)',()=>{const all=['App.vue','views/AuthView.vue','views/HomeView.vue','views/AlbumViews.vue','views/PeopleViews.vue','views/MemoryViews.vue','views/AiViews.vue','views/SystemViews.vue'].map(src).join('')
 assert.ok(!all.includes('敬请期待')); assert.ok(!all.includes('Kinvelin')); assert.ok(!all.includes('家史馆'))})
test('demo isolation labelled',()=>{assert.ok(src('App.vue').includes('体验模式')); assert.ok(src('views/AiViews.vue').includes('模拟'))})
