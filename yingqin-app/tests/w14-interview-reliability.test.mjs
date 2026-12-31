// W14 采访保存可靠性：存储失败必须显式反馈、保留编辑、允许重试，不误报成功或自动退出
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import { useStore } from '../src/store.js'
import { routes } from '../src/router.js'

let pinia, store, router
const btn = (w, text) => w.findAll('button').find(b => b.text().includes(text))

beforeEach(async () => {
  localStorage.clear()
  pinia = createPinia(); setActivePinia(pinia)
  store = useStore(); store.loginDemo()
  router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/'); await router.isReady()
})
afterEach(() => { vi.restoreAllMocks() })

async function openInterviewWithTurn() {
  const { InterviewView } = await import('../src/views/AiViews.vue')
  await router.push('/ai/interview'); await flushPromises()
  const w = mount(InterviewView, { global: { plugins: [pinia, router] } })
  await flushPromises()
  await btn(w, '开始采访').trigger('click'); await flushPromises()
  await w.find('input[placeholder="也可以打字回答"]').setValue('那年我骑自行车去供销社')
  await btn(w, '发送').trigger('click'); await flushPromises()
  return w
}

function failStorage(error = Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' })) {
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key) => {
    if (key === 'yingqin-m12-demo-v1') throw error
  })
}

describe('W14 采访草稿保存可靠性', () => {
  test('存储空间不足：保存失败不得提示成功或退出，必须保留编辑内容', async () => {
    const w = await openInterviewWithTurn()
    failStorage()
    store.interviewDraft = null
    await btn(w, '保存草稿并退出').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/ai/interview')
    expect(store.toast).toContain('保存失败')
    expect(w.find('textarea').element.value).toContain('那年我骑自行车去供销社')
    expect(store.interviewDraft).toBeNull()
    w.unmount()
  })

  test('存储不可用：写入异常同样阻断退出且不丢失内容', async () => {
    const w = await openInterviewWithTurn()
    failStorage(new Error('Storage unavailable'))
    await btn(w, '保存草稿并退出').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/ai/interview')
    expect(store.toast).toContain('保存失败')
    expect(w.find('textarea').element.value).toContain('那年我骑自行车去供销社')
    w.unmount()
  })

  test('保存失败后重试：恢复存储后再次保存成功并退出', async () => {
    const w = await openInterviewWithTurn()
    const spy = failStorage()
    await btn(w, '保存草稿并退出').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/ai/interview')
    expect(w.find('textarea').element.value).toContain('那年我骑自行车去供销社')
    spy.mockRestore()
    await btn(w, '保存草稿并退出').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/ai')
    expect(store.toast).toContain('草稿已保存')
    expect(store.interviewDraft?.turns?.some(t => t.text.includes('自行车'))).toBe(true)
    w.unmount()
  })

  test('保存成功后退出：草稿落盘且可恢复', async () => {
    const w = await openInterviewWithTurn()
    await btn(w, '保存草稿并退出').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/ai')
    expect(store.interviewDraft?.turns?.length).toBeGreaterThan(0)
    w.unmount()
    const { InterviewView } = await import('../src/views/AiViews.vue')
    const w2 = mount(InterviewView, { global: { plugins: [pinia, router] } })
    await flushPromises()
    expect(w2.text()).toContain('发现未完成的采访草稿')
    await btn(w2, '恢复草稿').trigger('click'); await flushPromises()
    expect(w2.find('textarea').element.value).toContain('那年我骑自行车去供销社')
    w2.unmount()
  })

  test('录音过程中请求退出：暂停并保存录音进度，不调用 cancelRec 丢弃当前录音', async () => {
    const w = await openInterviewWithTurn()
    await w.find('button.rec').trigger('click'); await flushPromises()
    expect(w.text()).toContain('录音中')
    await btn(w, '保存草稿并退出').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/ai')
    expect(store.interviewDraft?.recording?.state).toBe('paused')
    w.unmount()
    const { InterviewView } = await import('../src/views/AiViews.vue')
    const w2 = mount(InterviewView, { global: { plugins: [pinia, router] } })
    await flushPromises()
    await btn(w2, '恢复草稿').trigger('click'); await flushPromises()
    expect(w2.text()).toContain('已暂停')
    expect(btn(w2, '继续')).toBeTruthy()
    w2.unmount()
  })

  test('生成故事失败后恢复：整理失败与保存失败均保留内容且可重试', async () => {
    vi.useFakeTimers()
    try {
      const { InterviewView } = await import('../src/views/AiViews.vue')
      await router.push('/ai/interview'); await flushPromises()
      const w = mount(InterviewView, { global: { plugins: [pinia, router] } }); await flushPromises()
      await w.find('input[type="checkbox"]').setValue(true)
      await btn(w, '开始采访').trigger('click'); await flushPromises()
      await w.find('input[placeholder="也可以打字回答"]').setValue('那年我骑自行车去供销社')
      await btn(w, '发送').trigger('click'); await flushPromises()
      await btn(w, '结束采访').trigger('click')
      vi.advanceTimersByTime(700); await flushPromises()
      expect(w.text()).toContain('整理失败')
      expect(store.interviewDraft?.turns?.some(t => t.text.includes('自行车'))).toBe(true)
      await btn(w, '重试整理').trigger('click')
      vi.advanceTimersByTime(700); await flushPromises()
      expect(w.text()).toContain('AI 整理结果')
      // 存储失败时保存到故事不得标记完成或清除草稿
      failStorage()
      await btn(w, '保存到家庭故事').trigger('click'); await flushPromises()
      expect(store.stories.some(s => s.title.includes('讲年轻时的工作'))).toBe(false)
      expect(w.text()).toContain('保存失败')
      expect(w.text()).toContain('保存到家庭故事')
      expect(store.interviewDraft).not.toBeNull()
      w.unmount()
    } finally { vi.useRealTimers() }
  })
})
