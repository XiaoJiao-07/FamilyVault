// M12.3 素材与溢出整改测试：摄影素材解析、旧缓存迁移、成员头像、网格防溢出样式、登录 favicon
import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { PHOTO_ASSETS, AVATAR_ASSETS, resolveAsset } from '../src/assets/photos.js'
import { seedState } from '../src/data.js'
import { useStore } from '../src/store.js'
import { readFileSync } from 'node:fs'
const css = readFileSync(process.cwd() + '/src/styles/app.css', 'utf8')
const indexHtml = readFileSync(process.cwd() + '/index.html', 'utf8')

describe('M12.3 摄影素材', () => {
  it('16 张照片与 7 个头像均为本地 JPEG data URI，无几何 SVG 占位', () => {
    expect(Object.keys(PHOTO_ASSETS)).toHaveLength(16)
    expect(Object.keys(AVATAR_ASSETS)).toHaveLength(7)
    for (const v of [...Object.values(PHOTO_ASSETS), ...Object.values(AVATAR_ASSETS)]) {
      expect(v.startsWith('data:image/jpeg;base64,')).toBe(true)
      expect(v.length).toBeGreaterThan(8000)
    }
    const uniq = new Set(Object.values(PHOTO_ASSETS))
    expect(uniq.size).toBe(16) // 不重复使用同一张
  })
  it('种子照片与成员头像引用 asset:/avatar: 并可解析', () => {
    const s = seedState()
    for (const p of s.photos) expect(resolveAsset(p.src).startsWith('data:image/jpeg')).toBe(true)
    for (const m of s.members.filter(m => m.avatar)) expect(resolveAsset(m.avatar).startsWith('data:image/jpeg')).toBe(true)
    expect(s.user.avatar).toBe('avatar:m5')
  })
  it('旧缓存的 photos/*.svg 与远程图迁移到本地摄影素材，成员补头像', () => {
    const seed = seedState()
    const old = { ...seed, photos: seed.photos.map(p => ({ ...p, src: 'photos/' + p.id + '.svg' })),
      members: seed.members.map(m => ({ ...m, avatar: undefined })) }
    localStorage.setItem('yingqin-m12-demo-v1', JSON.stringify(old))
    setActivePinia(createPinia())
    const store = useStore()
    expect(store.photos.every(p => p.src.startsWith('asset:'))).toBe(true)
    expect(store.members.find(m => m.id === 'm1').avatar).toBe('avatar:m1')
    localStorage.removeItem('yingqin-m12-demo-v1')
  })
})
describe('M12.3 溢出与 404 根因', () => {
  it('网格列使用 minmax(0,1fr)，无全局 overflow:hidden 掩盖', () => {
    expect(css).toContain('repeat(3,minmax(0,1fr))')
    expect(css).toContain('grid-template-columns:minmax(0,1fr) 336px')
    expect(css).not.toMatch(/html,body\{[^}]*overflow:hidden/)
    expect(css).not.toMatch(/body\{[^}]*overflow-x:hidden/)
  })
  it('登录页有内嵌 favicon，不再请求 /favicon.ico 产生 404', () => {
    expect(indexHtml).toContain('rel="icon"')
    expect(indexHtml).toContain('data:image/svg+xml')
  })
})
