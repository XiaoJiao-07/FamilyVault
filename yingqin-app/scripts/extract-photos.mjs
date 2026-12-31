// 将 src/assets/photos.js 中的 data URI 还原为 public/photos/*.jpg 与 public/avatars/*.jpg
// 用法：node scripts/extract-photos.mjs（WorkBuddy 接入真实文件素材时运行，随后把 data.js 引用改回文件路径）
import { mkdirSync, writeFileSync } from 'node:fs'
import { PHOTO_ASSETS, AVATAR_ASSETS } from '../src/assets/photos.js'
mkdirSync(new URL('../public/photos', import.meta.url), { recursive: true })
mkdirSync(new URL('../public/avatars', import.meta.url), { recursive: true })
for (const [k, v] of Object.entries(PHOTO_ASSETS))
  writeFileSync(new URL(`../public/photos/${k}.jpg`, import.meta.url), Buffer.from(v.split(',')[1], 'base64'))
for (const [k, v] of Object.entries(AVATAR_ASSETS))
  writeFileSync(new URL(`../public/avatars/${k}.jpg`, import.meta.url), Buffer.from(v.split(',')[1], 'base64'))
console.log('done', Object.keys(PHOTO_ASSETS).length, 'photos,', Object.keys(AVATAR_ASSETS).length, 'avatars')
