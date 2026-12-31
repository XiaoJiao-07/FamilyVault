// M12.4 首页桌面原稿还原 + 固定下标/空状态整改测试
// 真实挂载 HomeView/App，覆盖 0/1/13 张、删封面、删全部、无往年今日、新用户无内容。
import { describe, test, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import fs from 'node:fs'
import { useStore } from '../src/store.js'
import { seedState } from '../src/data.js'
import { routes } from '../src/router.js'
import HomeView from '../src/views/HomeView.vue'
import { onThisDay, upcomingAnniversaries } from '../src/lib/home.js'

const css = fs.readFileSync(process.cwd() + '/src/styles/app.css', 'utf8')
let pinia, store, router
beforeEach(async () => {
  localStorage.clear()
  pinia = createPinia(); setActivePinia(pinia)
  store = useStore(); store.loginDemo()
  router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/'); await router.isReady()
})
const opts = () => ({ global: { plugins: [pinia, router] } })
const photo = (id, date = '2024-06-15', extra = {}) => ({
  id, src: 'asset:p1', title: '照片' + id, date, place: '老宅', album: 'a1',
  members: ['m1'], fav: false, desc: '', ...extra,
})
function emptyAll() {
  store.photos = []; store.albums = []; store.members = []; store.stories = []
  store.anniversaries = []; store.activity = []; store.aiChats = []; store.archives = []
  store.capsules = []; store.places = []; store.interviews = []; store.notifications = []
  store.trash = []; store.heirlooms = []; store.interviewDraft = null
  store.family.coverPhotoId = ''
}

describe('M12.4 往年今日按日期动态匹配', () => {
  test('只匹配往年同月同日，按年份倒序，排除今年与无效日期', () => {
    const today = new Date(2026, 11, 31)
    const list = [
      photo('a', '2023-12-31'), photo('b', '2025-12-31'), photo('c', '2026-12-31'),
      photo('d', '2025-12-30'), photo('e', ''), photo('f', '不是日期'),
    ]
    expect(onThisDay(list, today).map(p => p.id)).toEqual(['b', 'a'])
    expect(onThisDay([], today)).toEqual([])
    expect(onThisDay(null, today)).toEqual([])
  })
  test('纪念日按下一个发生日排序，过期日期滚动到下一年', () => {
    const today = new Date(2026, 11, 31)
    const out = upcomingAnniversaries([
      { id: 'x', title: '元旦', date: '2026-01-01' },
      { id: 'y', title: '跨年', date: '2027-01-05' },
      { id: 'z', title: '无效', date: '' },
    ], today, 2)
    expect(out.map(a => a.id)).toEqual(['x', 'y'])
    expect(out[0].days).toBe(1)
    expect(out[0].nextDate).toBe('2027-01-01')
  })
  test('首页显示往年今日匹配照片；无匹配显示空状态且不取固定下标', async () => {
    const now = new Date()
    const md = String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
    store.photos = [photo('old', (now.getFullYear() - 3) + '-' + md, { title: '三年前的老宅' })]
    let w = mount(HomeView, opts()); await flushPromises()
    expect(w.text()).toContain('往年今日')
    expect(w.text()).toContain('3 年前的今天')
    expect(w.text()).toContain('三年前的老宅')
    w.unmount()
    store.photos = [photo('other', '2020-01-02')]
    w = mount(HomeView, opts()); await flushPromises()
    expect(w.text()).toContain('往年今日还没有照片')
    expect(w.find('.today img').exists()).toBe(false)
  })
})

describe('M12.4 首页照片数量与删除不白屏', () => {
  test.each([0, 1, 13])('首页 %i 张照片可渲染', async (n) => {
    store.photos = Array.from({ length: n }, (_, i) => photo('p' + i, '2024-06-15'))
    if (!n) { store.albums = []; store.family.coverPhotoId = '' }
    const w = mount(HomeView, opts()); await flushPromises()
    expect(w.text()).toContain('最近上传')
    expect(w.text()).toContain('共享相册')
    expect(w.text()).toContain('往年今日')
    expect(w.findAll('.photo-row .ph').length).toBe(Math.min(n, 4))
    if (!n) {
      expect(w.text()).toContain('还没有照片')
      expect(w.text()).toContain('还没有家庭封面')
      expect(store.coverPhoto).toBeNull()
    }
  })
  test('最近上传与共享相册桌面各一行 4 张', async () => {
    const w = mount(HomeView, opts()); await flushPromises()
    expect(w.findAll('.photo-row .ph').length).toBe(4)
    expect(w.findAll('.album-row .album').length).toBe(4)
    expect(w.text()).toContain('家人刚刚分享的瞬间')
    expect(w.text()).toContain('全家人共同维护')
  })
  test('删除家庭封面后自动落到下一张，首页不白屏', async () => {
    const coverId = store.family.coverPhotoId
    store.deletePhoto(coverId)
    expect(store.family.coverPhotoId).not.toBe(coverId)
    expect(store.coverPhoto).toBeTruthy()
    const w = mount(HomeView, opts()); await flushPromises()
    expect(w.text()).toContain('最近上传')
  })
  test('删除全部照片后返回首页显示空状态', async () => {
    ;[...store.photos].forEach(p => store.deletePhoto(p.id))
    expect(store.photos.length).toBe(0)
    expect(store.family.coverPhotoId).toBe('')
    expect(store.coverPhoto).toBeNull()
    expect(store.albums.every(a => !a.cover)).toBe(true)
    const w = mount(HomeView, opts()); await flushPromises()
    expect(w.text()).toContain('还没有照片')
    expect(w.text()).toContain('往年今日还没有照片')
  })
  test('相册封面照片被删后相册卡仍可渲染', async () => {
    const album = store.albums[0]
    store.deletePhoto(album.cover)
    const w = mount(HomeView, opts()); await flushPromises()
    expect(w.findAll('.album-row .album').length).toBe(4)
    expect(w.text()).toContain(album.name)
  })
})

describe('M12.4 新用户无内容与其他页面固定下标', () => {
  test('新用户无任何内容时全部路由可渲染非空', async () => {
    emptyAll()
    const { default: App } = await import('../src/App.vue')
    const w = mount(App, opts())
    for (const p of ['/', '/albums', '/photos', '/members', '/graph', '/map', '/capsules', '/archive', '/stories', '/ai', '/ai/interview', '/ai/people', '/ai/restore', '/ai/organize', '/timeline', '/anniversaries', '/heirlooms', '/search', '/notifications', '/trash', '/me', '/family-space', '/settings', '/about', '/favorites', '/memory']) {
      await router.push(p); await flushPromises()
      expect(w.text().length, p).toBeGreaterThan(20)
    }
    await router.push('/'); await flushPromises()
    expect(w.text()).toContain('还没有照片')
    expect(w.text()).toContain('还没有共享相册')
    expect(w.text()).toContain('还没有纪念日')
  })
  test('成员为空时 AI 采访不使用幽灵默认成员，草稿为空可进入', async () => {
    emptyAll()
    const { InterviewView } = await import('../src/views/AiViews.vue')
    const w = mount(InterviewView, opts()); await flushPromises()
    expect(w.text()).toContain('还没有家人')
    const start = w.findAll('button').find(b => b.text().includes('开始采访'))
    await start.trigger('click'); await flushPromises()
    expect(store.toast).toContain('请先选择采访对象')
    expect(w.text()).not.toContain('正在采访 家人')
  })
  test('成员为空时 AI 人物整理不崩溃', async () => {
    emptyAll()
    await router.push('/ai/people'); await flushPromises()
    const { AiToolView } = await import('../src/views/AiViews.vue')
    vi.useFakeTimers()
    try {
      const w = mount(AiToolView, opts())
      const run = w.findAll('button').find(b => b.text().includes('开始'))
      await run.trigger('click')
      vi.advanceTimersByTime(700); await flushPromises()
      expect(w.text()).toContain('还没有家人')
    } finally { vi.useRealTimers() }
  })
  test('AI 对话引用已删除故事时不白屏', async () => {
    store.stories = []
    store.aiChats = [{ id: 'c1', title: '旧对话', time: '昨天', group: 'recent',
      messages: [{ who: 'ai', text: '旧结果', storyId: 'gone', photos: ['gone-photo'] }] }]
    const { AiCenterView } = await import('../src/views/AiViews.vue')
    const w = mount(AiCenterView, opts()); await flushPromises()
    expect(w.text()).toContain('旧结果')
  })
})

describe('M12.4 桌面原稿数值（源码断言，非浏览器覆盖）', () => {
  test('首页桌面网格/比例/右侧区与原稿一致，移动端保留两列', () => {
    expect(css).toContain('grid-template-columns:minmax(0,1fr) 336px')
    expect(css).toContain('.photo-row{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}')
    expect(css).toContain('.photo-row .ph{height:136px}')
    expect(css).toContain('.album-row{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}')
    expect(css).toContain('.album-row .ph{height:112px}')
    expect(css).toContain('.today img{width:102px;height:102px')
    expect(css.slice(css.lastIndexOf('@media(max-width:900px)'))).toContain('.photo-row{grid-template-columns:repeat(2,minmax(0,1fr))}')
  })
  test('源码无 photos 固定下标 13 与写死故事 s1', () => {
    const home = fs.readFileSync(process.cwd() + '/src/views/HomeView.vue', 'utf8')
    expect(home).not.toContain('photos[13]')
    expect(home).not.toContain('/stories/s1')
  })
})

describe('M12.4 空状态持久化', () => {
  test('删空照片/对话后刷新不复活种子数据', () => {
    const seed = seedState()
    localStorage.setItem('yingqin-m12-demo-v1', JSON.stringify(
      { ...seed, photos: [], aiChats: [], albums: [], stories: [], members: [],
        family: { ...seed.family, coverPhotoId: '' } }))
    setActivePinia(createPinia())
    const s2 = useStore()
    expect(s2.photos).toEqual([]); expect(s2.aiChats).toEqual([])
    expect(s2.coverPhoto).toBeNull()
  })
})
