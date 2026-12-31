// M13 用户体验优化：采访退出、图谱拖动、动态称谓、时光胶囊、移动端溢出、文案清理
import { describe, test, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import fs from 'node:fs'
import { useStore } from '../src/store.js'
import { routes } from '../src/router.js'
import { resolveKinship, kinshipLabel } from '../src/lib/kinship.js'

const css = fs.readFileSync(process.cwd() + '/src/styles/app.css', 'utf8')
const peopleSrc = fs.readFileSync(process.cwd() + '/src/views/PeopleViews.vue', 'utf8')
let pinia, store, router
beforeEach(async () => {
  localStorage.clear()
  pinia = createPinia(); setActivePinia(pinia)
  store = useStore(); store.loginDemo()
  router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/'); await router.isReady()
})
const opts = () => ({ global: { plugins: [pinia, router] } })
const btn = (w, text) => w.findAll('button').find(b => b.text().includes(text))

describe('M13 动态亲属称谓（展示适配层）', () => {
  test('同一人物随视角变化：爸爸 / 我 / 儿子', () => {
    const m = store.members
    expect(resolveKinship(m, 'm5', 'm3')).toBe('爸爸')
    expect(resolveKinship(m, 'm3', 'm3')).toBe('我')
    expect(resolveKinship(m, 'm1', 'm3')).toBe('儿子')
    expect(resolveKinship(m, 'm5', 'm1')).toBe('爷爷')
    expect(resolveKinship(m, 'm5', 'm8')).toBe('曾祖父')
    expect(resolveKinship(m, 'm6', 'm5')).toBe('哥哥')
    expect(resolveKinship(m, 'm3', 'm4')).toBe('妻子')
    expect(resolveKinship(m, 'm5', 'm9')).toBe('关系待确认')
  })
  test('成员页切换视角后称谓更新，副标题为「称谓 · 年龄」', async () => {
    const { MembersView } = await import('../src/views/PeopleViews.vue')
    const w = mount(MembersView, opts()); await flushPromises()
    expect(w.text()).toContain('陈建军')
    expect(w.text()).toMatch(/爸爸 · \d+岁/)
    const sel = w.find('.kinship-bar select')
    await sel.setValue('m1'); await flushPromises()
    expect(store.viewerId).toBe('m1')
    expect(w.text()).toMatch(/儿子 · \d+岁/)
    expect(w.text()).toContain('我 ·')
  })
  test('自定义称呼仅影响当前视角，可恢复系统称谓', async () => {
    store.setKinshipMode('custom')
    store.setCustomName('m3', '老爸')
    expect(store.kinship('m3')).toBe('老爸')
    store.setViewer('m6')
    expect(store.kinship('m3')).toBe('爸爸') // 妹妹视角不受影响
    store.setViewer('m5')
    store.setCustomName('m3', '')
    expect(store.kinship('m3')).toBe('爸爸')
    expect(kinshipLabel({ members: store.members, viewerId: 'm5', targetId: 'm3', mode: 'system', customNames: { 'm5:m3': '老爸' } })).toBe('爸爸')
  })
})

describe('M13 AI 采访退出机制', () => {
  test('准备阶段可返回上一层；进行阶段有继续/暂停/保存退出/放弃退出', async () => {
    const { InterviewView } = await import('../src/views/AiViews.vue')
    await router.push('/ai/interview'); await flushPromises()
    const w = mount(InterviewView, opts()); await flushPromises()
    expect(btn(w, '返回 Yingqin AI')).toBeTruthy()
    expect(btn(w, '返回上一层')).toBeTruthy()
    await btn(w, '开始采访').trigger('click'); await flushPromises()
    for (const t of ['继续采访', '暂停采访', '保存草稿并退出', '放弃采访并退出']) {
      expect(btn(w, t), t).toBeTruthy()
    }
  })
  test('保存草稿并退出回到 AI 页且草稿保留；放弃需二次确认并清除', async () => {
    const { InterviewView } = await import('../src/views/AiViews.vue')
    await router.push('/ai/interview'); await flushPromises()
    let w = mount(InterviewView, opts()); await flushPromises()
    await btn(w, '开始采访').trigger('click'); await flushPromises()
    await btn(w, '保存草稿并退出').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/ai')
    expect(store.interviewDraft?.turns?.length).toBeGreaterThan(0)
    w.unmount()
    // 放弃：二次确认后清除草稿并退出
    store.interviewDraft = null; store.save()
    await router.push('/ai/interview'); await flushPromises()
    w = mount(InterviewView, opts()); await flushPromises()
    await btn(w, '开始采访').trigger('click'); await flushPromises()
    await btn(w, '放弃采访并退出').trigger('click'); await flushPromises()
    expect(store.modal?.title).toContain('放弃')
    store.modal.onOk(); await flushPromises()
    expect(store.interviewDraft).toBeNull()
    expect(router.currentRoute.value.path).toBe('/ai')
  })
  test('完成阶段有查看故事/完成并返回/历史/再采访；历史可返回', async () => {
    vi.useFakeTimers()
    try {
      const { InterviewView } = await import('../src/views/AiViews.vue')
      await router.push('/ai/interview'); await flushPromises()
      const w = mount(InterviewView, opts()); await flushPromises()
      await btn(w, '开始采访').trigger('click'); await flushPromises()
      const input = w.find('input[placeholder="也可以打字回答"]')
      await input.setValue('那年我骑自行车去供销社')
      await btn(w, '发送').trigger('click'); await flushPromises()
      await btn(w, '结束采访').trigger('click')
      vi.advanceTimersByTime(700); await flushPromises()
      expect(btn(w, '保存草稿并退出')).toBeTruthy()
      await btn(w, '保存到家庭故事').trigger('click'); await flushPromises()
      for (const t of ['查看家庭故事', '完成并返回', '查看采访历史', '再采访一位家人']) {
        expect(btn(w, t), t).toBeTruthy()
      }
      await btn(w, '查看采访历史').trigger('click'); await flushPromises()
      expect(btn(w, '返回采访')).toBeTruthy()
      expect(btn(w, '返回 Yingqin AI')).toBeTruthy()
      await btn(w, '返回采访').trigger('click'); await flushPromises()
      expect(w.text()).toContain('选择采访对象')
    } finally { vi.useRealTimers() }
  })
})

describe('M13 家族图谱拖动与工具栏', () => {
  test('画布内禁选文字、头像禁拖拽、悬浮工具栏在右下角', () => {
    expect(peopleSrc).toContain('user-select: none')
    expect(peopleSrc).toContain('draggable="false"')
    expect(peopleSrc).toContain('@lostpointercapture')
    expect(peopleSrc).toContain('graph-float-tools')
    expect(peopleSrc).toContain('bottom: 14px')
    // 详情面板不在画布内，文字仍可复制（未全局禁选）
    expect(css).not.toMatch(/\*\s*\{[^}]*user-select:\s*none/)
  })
  test('拖动画布后不误触人物详情，单击仍可选人', async () => {
    const { GraphView } = await import('../src/views/PeopleViews.vue')
    await router.push('/graph'); await flushPromises()
    const w = mount(GraphView, opts()); await flushPromises()
    const svg = w.find('.graph-svg')
    const before = w.find('.panel h3').text()
    await svg.trigger('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 })
    await svg.trigger('pointermove', { pointerId: 1, clientX: 220, clientY: 180 })
    await svg.trigger('pointerup', { pointerId: 1, clientX: 220, clientY: 180 })
    const node = w.findAll('.node').find(n => !n.text().includes(before))
    await node.trigger('click'); await flushPromises()
    expect(w.find('.panel h3').text()).toBe(before) // 拖动结束的 click 被抑制
    await new Promise(r => setTimeout(r, 300))
    await node.trigger('click'); await flushPromises()
    expect(w.find('.panel h3').text()).not.toBe(before) // 正常单击可选中
    expect(w.find('.graph-float-tools').text()).toContain('恢复视图')
    expect(w.text()).toContain('适应屏幕')
  })
})

describe('M13 时光胶囊信件式体验', () => {
  test('二级分类、信件卡信息、未到期不露正文无无效按钮', async () => {
    const { CapsulesView } = await import('../src/views/MemoryViews.vue')
    await router.push('/capsules'); await flushPromises()
    const w = mount(CapsulesView, opts()); await flushPromises()
    for (const t of ['全部胶囊', '我收到的', '我创建的', '等待开启', '已开启', '草稿', '写给未来']) {
      expect(w.text(), t).toContain(t)
    }
    expect(w.text()).toContain('写给小满的十八岁')
    expect(w.text()).toContain('将在2030年9月9日开启')
    expect(w.text()).toMatch(/距离开启还有 \d+ 天/)
    expect(w.text()).not.toContain('尝试开启')
    expect(w.text()).not.toContain('模拟也不绕过')
    // 未到期正文不出现在列表
    expect(w.text()).not.toContain('还在为数学作业发愁')
    expect(w.text()).not.toContain('奶奶给你留了种子')
    // 寄件/收件与动态称谓、媒体数量
    expect(w.text()).toContain('寄件人')
    expect(w.text()).toContain('收件人')
    expect(w.text()).toContain('录音 1')
  })
  test('已开启胶囊打开信封正文只展示一次，可回信与保存到故事', async () => {
    vi.useFakeTimers()
    try {
      const { CapsulesView } = await import('../src/views/MemoryViews.vue')
      await router.push('/capsules'); await flushPromises()
      const w = mount(CapsulesView, opts()); await flushPromises()
      await btn(w, '已开启').trigger('click'); await flushPromises()
      await btn(w, '打开信封').trigger('click')
      vi.advanceTimersByTime(700); await flushPromises()
      const body = '去年的我们说好，今年要把爷爷的故事录下来。我们做到了。'
      expect(w.text().split(body).length - 1).toBe(1)
      expect(btn(w, '保存到家庭故事')).toBeTruthy()
      const reply = w.find('input[placeholder="写一封回信…"]')
      await reply.setValue('妈妈，我收到了')
      await btn(w, '回信').trigger('click'); await flushPromises()
      expect(w.text()).toContain('妈妈，我收到了')
    } finally { vi.useRealTimers() }
  })
  test('写给未来：草稿保存恢复、确认封存、撤回、共同胶囊祝福', async () => {
    const { CapsulesView } = await import('../src/views/MemoryViews.vue')
    await router.push('/capsules'); await flushPromises()
    const w = mount(CapsulesView, opts()); await flushPromises()
    await btn(w, '写给未来').trigger('click'); await flushPromises()
    const title = w.find('input[placeholder="例如：写给小满的十八岁"]')
    await title.setValue('写给未来的测试信')
    const body = w.find('textarea')
    await body.setValue('这是封存测试正文')
    await btn(w, '保存草稿').trigger('click'); await flushPromises()
    expect(store.capsuleDrafts.some(d => d.title === '写给未来的测试信')).toBe(true)
    expect(w.text()).toContain('写给未来的测试信')
    await btn(w, '继续写').trigger('click'); await flushPromises()
    await btn(w, '封存胶囊').trigger('click'); await flushPromises()
    expect(w.text()).toContain('确认封存')
    const confirms = w.findAll('button').filter(b => b.text() === '确认封存')
    await confirms[confirms.length - 1].trigger('click'); await flushPromises()
    const sealed = store.capsules.find(c => c.title === '写给未来的测试信')
    expect(sealed?.sealed).toBe(true)
    expect(w.text()).not.toContain('这是封存测试正文') // 封存后列表不露正文
    // 共同胶囊可加入祝福且未开启不露祝福内容
    expect(w.text()).toContain('全家写给爷爷奶奶的金婚')
    expect(w.text()).not.toContain('谢谢你们把这个家撑了五十年')
  })
})

describe('M13 移动端溢出与文案清理', () => {
  test('档案 file-right 与图谱布局有根因修复，无全局 overflow 掩盖', () => {
    expect(css).toContain('.file-right{margin-left:0;width:100%')
    expect(css).toContain('.capsule-cats{display:flex;flex-direction:row;overflow-x:auto')
    expect(css).not.toMatch(/html,body\{[^}]*overflow-x:\s*hidden/)
    expect(peopleSrc).toContain('.graph-layout { grid-template-columns: minmax(0, 1fr); }')
    expect(peopleSrc).toContain('width: min(320px, calc(100vw - 36px))')
  })
  test('面向用户的界面无开发测试文案', () => {
    const files = ['AiViews.vue', 'MemoryViews.vue', 'SystemViews.vue', 'AuthView.vue', 'PeopleViews.vue']
    for (const f of files) {
      const src = fs.readFileSync(process.cwd() + '/src/views/' + f, 'utf8')
      expect(src, f).not.toContain('WorkBuddy')
      expect(src, f).not.toContain('尝试开启（会被拦截）')
      expect(src, f).not.toContain('模拟也不绕过')
    }
    const app = fs.readFileSync(process.cwd() + '/src/App.vue', 'utf8')
    expect(app).not.toContain('WorkBuddy')
  })
})
