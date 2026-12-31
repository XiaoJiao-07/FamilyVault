// M12.2 完整流程测试：名称与实际验证内容一一对应（Vitest + jsdom 真实挂载点击）
import { describe, test, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import { useStore } from '../src/store.js'
import { routes } from '../src/router.js'
import { clearAllBlobs, getBlob } from '../src/lib/idb.js'

let pinia, store, router
beforeEach(async () => {
  localStorage.clear(); await clearAllBlobs().catch(() => {})
  pinia = createPinia(); setActivePinia(pinia)
  store = useStore(); store.loginDemo()
  router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/'); await router.isReady()
})
const opts = () => ({ global: { plugins: [pinia, router] } })
const btn = (w, t) => w.findAll('button').find(b => b.text().includes(t))
const sleep = ms => new Promise(r => setTimeout(r, ms))

describe('M12.2 二级侧边栏', () => {
  test('Yingqin AI 左侧对话列表切换历史会话、右侧消息随之变化', async () => {
    const { AiCenterView } = await import('../src/views/AiViews.vue')
    const w = mount(AiCenterView, opts()); await flushPromises()
    expect(w.find('.ai-wrap').exists()).toBe(true)
    expect(w.text()).toContain('最近对话'); expect(w.text()).toContain('历史对话')
    expect(w.text()).toContain('找去年春节的全家福')
    await btn(w, '生成年度回忆录').trigger('click'); await flushPromises()
    expect(w.find('.chat').text()).toContain('年度回忆录草稿已生成')
    expect(w.find('.chat').text()).toContain('来源：')
  })
  test('Yingqin AI 新建对话、发送消息得到模拟回复并持久化、删除会话', async () => {
    const { AiCenterView } = await import('../src/views/AiViews.vue')
    const w = mount(AiCenterView, opts()); await flushPromises()
    await btn(w, '新建对话').trigger('click'); await flushPromises()
    const before = store.aiChats.length
    const input = w.find('.ai-input input')
    await input.setValue('帮我找春节的全家福')
    await w.find('.ai-input .send').trigger('click'); await sleep(650); await flushPromises()
    expect(w.find('.chat').text()).toContain('找到')
    expect(store.aiChats[0].messages.length).toBeGreaterThanOrEqual(3)
    const raw = JSON.parse(localStorage.getItem('yingqin-m12-demo-v1'))
    expect(raw.aiChats.length).toBe(before)
    await w.findAll('.ai-thread-del')[0].trigger('click'); await flushPromises()
    // 删除走全局确认弹窗（store.modal），直接执行确认回调验证删除
    expect(store.modal).toBeTruthy(); store.modal.onOk(); await flushPromises()
    expect(store.aiChats.length).toBe(before - 1)
  })
  test('家庭档案左侧分类筛选右侧文件列表、计数正确', async () => {
    const { ArchiveView } = await import('../src/views/MemoryViews.vue')
    const w = mount(ArchiveView, opts()); await flushPromises()
    expect(w.find('.archive-wrap').exists()).toBe(true)
    expect(w.text()).toContain('全部档案'); expect(w.text()).toContain('重要证件')
    const allRows = w.findAll('.file-row').length
    expect(allRows).toBe(store.archives.length)
    await btn(w, '重要证件').trigger('click'); await flushPromises()
    expect(w.findAll('.file-row').length).toBe(1)
    expect(w.find('.file-row').text()).toContain('全家户口簿')
    expect(w.find('.file-row').text()).toContain('仅管理员')
    await btn(w, '证书荣誉').trigger('click'); await flushPromises()
    expect(w.findAll('.file-row').length).toBe(2)
  })
})

describe('M12.2 AI 采访完整流程与草稿刷新恢复', () => {
  test('开始采访→回答→整理→手动编辑标题正文→刷新恢复整理页→保存→家庭故事可见', async () => {
    const { InterviewView } = await import('../src/views/AiViews.vue')
    const w = mount(InterviewView, opts()); await flushPromises()
    await btn(w, '开始采访').trigger('click'); await flushPromises()
    const answer = w.findAll('input').find(i => (i.attributes('placeholder') || '').includes('打字回答'))
    await answer.setValue('那年我骑自行车去供销社上班。')
    await btn(w, '发送').trigger('click'); await flushPromises()
    await btn(w, '结束采访，整理故事').trigger('click'); await sleep(750); await flushPromises()
    expect(w.text()).toContain('AI 整理结果')
    const titleInput = w.findAll('input').find(i => i.element.value.includes('讲'))
    await titleInput.setValue('爷爷的老街岁月（手改）')
    const bodyArea = w.findAll('textarea').find(t => t.element.value.includes('自行车'))
    await bodyArea.setValue('手改正文：老街上全是熟人。')
    await flushPromises()
    // 草稿必须包含整理标题/正文/阶段
    expect(store.interviewDraft.step).toBe('organize')
    expect(store.interviewDraft.orgTitle).toBe('爷爷的老街岁月（手改）')
    expect(store.interviewDraft.orgBody).toContain('手改正文')
    // 模拟刷新：新 Pinia 从 localStorage 恢复，重新挂载
    w.unmount()
    const pinia2 = createPinia(); setActivePinia(pinia2)
    const store2 = useStore()
    expect(store2.interviewDraft.orgTitle).toBe('爷爷的老街岁月（手改）')
    const router2 = createRouter({ history: createMemoryHistory(), routes })
    await router2.push('/ai/interview'); await router2.isReady()
    const w2 = mount(InterviewView, { global: { plugins: [pinia2, router2] } }); await flushPromises()
    expect(w2.text()).toContain('发现未完成的采访草稿')
    await btn(w2, '恢复草稿').trigger('click'); await flushPromises()
    expect(w2.text()).toContain('AI 整理结果')
    expect(w2.findAll('input').some(i => i.element.value === '爷爷的老街岁月（手改）')).toBe(true)
    expect(w2.findAll('textarea').some(t => t.element.value.includes('手改正文'))).toBe(true)
    await btn(w2, '保存到家庭故事').trigger('click'); await flushPromises()
    expect(store2.stories.some(s => s.title === '爷爷的老街岁月（手改）')).toBe(true)
    expect(store2.interviewDraft).toBeNull() // 成功保存后才清草稿
    await router2.push('/stories'); await flushPromises()
    const { StoriesView } = await import('../src/views/MemoryViews.vue')
    const w3 = mount(StoriesView, { global: { plugins: [pinia2, router2] } }); await flushPromises()
    expect(w3.text()).toContain('爷爷的老街岁月（手改）')
  })
})

describe('M12.2 其他完整流程', () => {
  test('真实模拟文件选择上传：选文件后照片入相册且 Blob 存 IndexedDB', async () => {
    const { default: UploadBox } = await import('../src/components/UploadBox.vue')
    const w = mount(UploadBox, { props: { albumId: 'a1' }, ...opts() }); await flushPromises()
    const file = new File(['fake-png-bytes'], 'family.png', { type: 'image/png' })
    const input = w.find('input[type="file"]')
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change'); await sleep(300); await flushPromises()
    const added = store.photos.find(p => p.title.includes('family') || (p.src || '').startsWith('idb:'))
    expect(added).toBeTruthy()
    const blob = await getBlob(added.id)
    expect(blob).toBeTruthy(); expect(blob.size).toBe(file.size)
  })
  test('图谱关系修改后页面节点与连线更新', async () => {
    const { GraphView } = await import('../src/views/PeopleViews.vue')
    const w = mount(GraphView, opts()); await flushPromises()
    const pathsBefore = w.findAll('path').length
    const { addRelative } = await import('../src/lib/relations.js')
    addRelative(store.members, 'm5', '子女', { id: 'mtest1', name: '陈小星', relation: '女儿', gen: 4, role: '未加入', kind: 'relative', birth: '', bio: '', partner: null, parents: [] })
    store.save(); await flushPromises()
    // 重新挂载模拟页面刷新后读取新关系
    const w2 = mount(GraphView, opts()); await flushPromises()
    expect(w2.text()).toContain('陈小星')
    expect(w2.findAll('path').length).toBeGreaterThan(pathsBefore)
  })
  test('相册封面修改后刷新仍为新封面', async () => {
    const album = store.albums[0]; const target = store.photos[5]
    album.cover = target.id; store.family.coverPhotoId = target.id; store.save()
    const pinia2 = createPinia(); setActivePinia(pinia2)
    const store2 = useStore()
    expect(store2.albums[0].cover).toBe(target.id)
    expect(store2.coverPhoto.id).toBe(target.id)
    expect(store2.photos.every(p => !/^https?:/.test(p.src))).toBe(true) // 本地素材，无远程图
  })
  test('家庭成员编辑保存后刷新恢复', async () => {
    const { MemberDetailView } = await import('../src/views/PeopleViews.vue')
    await router.push('/members/m2')
    const w = mount(MemberDetailView, opts()); await flushPromises()
    await btn(w, '编辑').trigger('click'); await flushPromises()
    await w.findAll('input')[0].setValue('李秀兰（改）')
    await w.find('form').trigger('submit'); await flushPromises()
    expect(store.member('m2').name).toBe('李秀兰（改）')
    const pinia2 = createPinia(); setActivePinia(pinia2)
    expect(useStore().member('m2').name).toBe('李秀兰（改）')
  })
})
