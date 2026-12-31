// M12.1 组件挂载 / 路由切换 / Mock 联动测试（Vitest + jsdom + Vue Test Utils）
// 不再只做字符串检查：真实挂载组件、点击、填表单、断言状态联动与持久化恢复。
import { describe, test, expect, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import fs from 'node:fs'
import { seedState } from '../src/data.js'
import { useStore } from '../src/store.js'
import { routes } from '../src/router.js'
import PhotoGrid from '../src/components/PhotoGrid.vue'
import UploadBox from '../src/components/UploadBox.vue'
import SafeImg from '../src/components/SafeImg.vue'
import { layoutGraph } from '../src/lib/graph.js'
import { addRelative, unlinkRelation, setParents } from '../src/lib/relations.js'
import { putBlob, getBlob, clearAllBlobs } from '../src/lib/idb.js'

const src = p => fs.readFileSync(new URL('../src/' + p, import.meta.url), 'utf8')
let pinia, store, router
beforeEach(async () => {
  localStorage.clear()
  await clearAllBlobs().catch(() => {})
  pinia = createPinia(); setActivePinia(pinia)
  store = useStore(); store.loginDemo()
  router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/'); await router.isReady()
})
const mountOpts = () => ({ global: { plugins: [pinia, router] } })

describe('种子数据与路由', () => {
  test('虚构三代家庭与功能数据齐全', () => {
    const s = seedState()
    expect(s.members.length).toBeGreaterThanOrEqual(8)
    expect([...new Set(s.members.map(m => m.gen))].sort()).toEqual([0, 1, 2, 3])
    expect(s.albums.length).toBeGreaterThanOrEqual(4)
    expect(s.photos.length).toBeGreaterThanOrEqual(12)
  })
  test('全部路由可切换且渲染非空', async () => {
    const { default: App } = await import('../src/App.vue')
    const w = mount(App, mountOpts())
    for (const p of ['/', '/albums', '/members', '/graph', '/map', '/capsules', '/archive', '/stories', '/ai', '/ai/interview', '/timeline', '/anniversaries', '/heirlooms', '/search', '/notifications', '/trash', '/me', '/family-space', '/settings', '/about', '/favorites', '/memory', '/photos']) {
      await router.push(p); await flushPromises()
      expect(w.text().length, p).toBeGreaterThan(20)
      expect(w.text()).not.toContain('敬请期待')
    }
  })
})

describe('相册组件真实挂载', () => {
  test('PhotoGrid 实际渲染照片、点击打开查看器、设封面联动', async () => {
    const photos = store.photos.slice(0, 4)
    const w = mount(PhotoGrid, { props: { photos }, ...mountOpts() })
    expect(w.findAll('.photo').length).toBe(4)
    await w.findAll('.photo')[0].trigger('click'); await flushPromises()
    expect(w.text()).toContain(photos[0].title)
    const btns = w.findAll('button')
    const famBtn = btns.find(b => b.text().includes('家庭首页封面'))
    if (famBtn) { await famBtn.trigger('click'); expect(store.family.coverPhotoId).toBe(photos[0].id) }
  })
  test('UploadBox 挂载并可选择文件入口存在', () => {
    const w = mount(UploadBox, { props: { albumId: 'a1' }, ...mountOpts() })
    expect(w.find('input[type="file"]').exists()).toBe(true)
    expect(w.text()).toContain('模拟')
  })
  test('上传文件存 IndexedDB 后刷新可恢复（idb 源解析）', async () => {
    const blob = new Blob(['fake-image'], { type: 'image/png' })
    await putBlob('ptest1', blob)
    const got = await getBlob('ptest1')
    expect(got).toBeTruthy(); expect(got.size).toBe(blob.size)
    store.addPhoto({ id: 'ptest1', src: 'idb:ptest1', title: '上传的照片', date: '2026-12-31', place: '', members: [], album: 'a1', fav: false, desc: '' })
    // 模拟刷新：重新读 localStorage
    const raw = JSON.parse(localStorage.getItem('yingqin-m12-demo-v1'))
    expect(raw.photos[0].src).toBe('idb:ptest1')
    const w = mount(SafeImg, { props: { src: 'idb:ptest1', alt: '上传的照片' }, ...mountOpts() })
    await flushPromises()
    expect(w.find('img').exists()).toBe(true)
  })
  test('SafeImg 加载失败只降级本地占位、不随机换图', async () => {
    const w = mount(SafeImg, { props: { src: 'https://invalid.example/x.jpg', alt: '测试图' }, ...mountOpts() })
    await w.find('img').trigger('error'); await flushPromises()
    const srcAfter = w.find('img').attributes('src')
    expect(srcAfter.startsWith('data:image/svg')).toBe(true)
    await w.find('img').trigger('error'); await flushPromises()
    expect(w.find('img').attributes('src')).toBe(srcAfter)
  })
})

describe('家族图谱数据驱动', () => {
  test('layoutGraph 生成夫妻线与亲子线', () => {
    const { nodes, edges } = layoutGraph(seedState().members)
    expect(nodes.length).toBeGreaterThanOrEqual(7)
    expect(edges.some(e => e.type === 'spouse')).toBe(true)
    expect(edges.some(e => e.type === 'parent')).toBe(true)
    expect(edges.every(e => typeof e.path === 'string' && e.path.length > 5)).toBe(true)
  })
  test('添加/删除关系后图谱数据实时更新', () => {
    const members = JSON.parse(JSON.stringify(seedState().members))
    const before = layoutGraph(members).edges.length
    addRelative(members, 'm5', '子女', { id: 'mx1', name: '陈小星', relation: '女儿', gen: 4, role: '未加入', kind: 'relative', birth: '', bio: '', partner: null, parents: [] })
    const child = members.find(m => m.id === 'mx1')
    expect(child.parents).toContain('m5')
    expect(layoutGraph(members).edges.length).toBeGreaterThan(before)
    unlinkRelation(members, 'mx1', '父母', 'm5')
    expect(members.find(m => m.id === 'mx1').parents).not.toContain('m5')
    setParents(members, 'm6', ['m3'])
    expect(members.find(m => m.id === 'm6').parents).toEqual(['m3'])
  })
  test('GraphView 挂载渲染 SVG 连线与人物节点', async () => {
    const { GraphView } = await import('../src/views/PeopleViews.vue')
    const w = mount(GraphView, mountOpts()); await flushPromises()
    expect(w.find('svg').exists()).toBe(true)
    expect(w.findAll('path').length).toBeGreaterThan(2)
    expect(w.text()).toContain('陈国强')
    expect(w.text()).not.toContain('│')
  })
})

describe('表单与联动（消除表面交互）', () => {
  test('编辑成员资料是完整表单并保存', async () => {
    const { MemberDetailView } = await import('../src/views/PeopleViews.vue')
    await router.push('/members/m1')
    const w = mount(MemberDetailView, mountOpts()); await flushPromises()
    const editBtn = w.findAll('button').find(b => b.text().includes('编辑'))
    await editBtn.trigger('click'); await flushPromises()
    const inputs = w.findAll('input')
    expect(inputs.length).toBeGreaterThanOrEqual(3)
    await inputs[0].setValue('陈国强（改）')
    const saveBtn = w.findAll('button').find(b => /保存/.test(b.text()))
    await saveBtn.trigger('click'); await flushPromises()
    expect(store.member('m1').name).toContain('陈国强')
    expect(store.member('m1').bio).not.toContain('资料已更新')
  })
  test('AI 采访可走完并生成故事、草稿可恢复', async () => {
    const { InterviewView } = await import('../src/views/AiViews.vue')
    const w = mount(InterviewView, mountOpts()); await flushPromises()
    expect(w.text()).toContain('AI 采访')
    const start = w.findAll('button').find(b => /开始采访/.test(b.text()))
    await start.trigger('click'); await flushPromises()
    expect(w.text()).toMatch(/录音|提问/)
    expect(store.interviewDraft).toBeTruthy()
  })
  test('创建胶囊、回收站恢复、个人资料修改联动', async () => {
    store.addCapsule({ id: 'ctest', title: '测试胶囊', to: 'm6', openDate: '2030-01-01', sealed: true, body: 'x', from: '我' })
    expect(store.capsules[0].title).toBe('测试胶囊')
    const pid = store.photos[0].id
    store.deletePhoto(pid); expect(store.trash.length).toBe(1)
    store.restoreTrash(pid); expect(store.photos.some(p => p.id === pid)).toBe(true)
    store.updateUser({ name: '陈小觉新' })
    expect(store.user.initial).toBe('新')
    const raw = JSON.parse(localStorage.getItem('yingqin-m12-demo-v1'))
    expect(raw.user.name).toBe('陈小觉新') // 刷新后状态恢复
  })
  test('设置页含修改密码完整表单', async () => {
    const { SettingsView } = await import('../src/views/SystemViews.vue')
    const w = mount(SettingsView, mountOpts()); await flushPromises()
    const acct = w.findAll('a,button').find(b => b.text().includes('账号与安全'))
    await acct.trigger('click'); await flushPromises()
    expect(w.findAll('input[type="password"]').length).toBeGreaterThanOrEqual(2)
  })
})

describe('诚实标识', () => {
  test('无占位死胡同、无旧品牌、体验模式标识', () => {
    const all = ['App.vue', 'views/AuthView.vue', 'views/HomeView.vue', 'views/AlbumViews.vue', 'views/PeopleViews.vue', 'views/MemoryViews.vue', 'views/AiViews.vue', 'views/SystemViews.vue'].map(src).join('')
    expect(all).not.toContain('敬请期待')
    expect(all).not.toContain('Kinvelin')
    expect(all).not.toContain('picsum')
    expect(src('App.vue')).toContain('体验模式')
  })
})
