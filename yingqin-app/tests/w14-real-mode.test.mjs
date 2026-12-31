// W14 真实模式与体验模式隔离、M13 页面真实数据绑定
import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import { useStore, useDemoStore } from '../src/store.js'
import { useRealStore } from '../src/services/realStore.js'
import { getActiveMode, setActiveMode, clearRealSessionArtifacts } from '../src/services/realMode.js'
import { createRealApiAdapter, createMemoryTokenStore } from '../src/services/realApi.js'
import { routes } from '../src/router.js'

let pinia, router
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  setActiveMode('demo')
  pinia = createPinia(); setActivePinia(pinia)
  router = createRouter({ history: createMemoryHistory(), routes })
})
afterEach(() => { setActiveMode('demo'); clearRealSessionArtifacts() })

const SNAPSHOT = {
  identity: { account: { id: 101, username: 'w14_son', displayName: '测试儿子' }, family: { id: 9, name: 'W14虚构测试家庭', role: 'member', memberCount: 3 }, viewerPersonId: 202, link: { linkStatus: 'confirmed', personId: 202 }, pendingLink: null },
  family: { id: 9, name: 'W14虚构测试家庭', inviteCode: 'W14TEST0', members: [{ userId: 101, username: 'w14_son', displayName: '测试儿子', role: 'member' }] },
  persons: [
    { id: 201, displayName: '测试父亲', gender: 'male', birthDate: '1972-04-10', linkedAccounts: [] },
    { id: 202, displayName: '测试儿子', gender: 'male', birthDate: '2000-01-15', linkedAccounts: [{ userId: 101, linkStatus: 'confirmed' }] },
    { id: 203, displayName: '测试女儿', gender: 'female', birthDate: '2003-06-08', linkedAccounts: [] }
  ],
  relationships: [{ fromPersonId: 201, toPersonId: 202, relationType: 'parent' }, { fromPersonId: 201, toPersonId: 203, relationType: 'parent' }],
  terms: { terms: [
    { targetPersonId: 201, relationCode: 'father', displayName: '父亲', computedDisplayName: '父亲', customAlias: null, resolutionStatus: 'resolved' },
    { targetPersonId: 202, relationCode: 'self', displayName: '我', computedDisplayName: '我', customAlias: null, resolutionStatus: 'resolved' },
    { targetPersonId: 203, relationCode: 'younger_sister', displayName: '妹妹', computedDisplayName: '妹妹', customAlias: null, resolutionStatus: 'resolved' }
  ] },
  aliases: []
}

describe('W14 真实模式数据源隔离与 M13 页面绑定', () => {
  test('useStore 按模式切换真实/体验 store；真实快照不写入体验 localStorage', async () => {
    setActiveMode('real')
    const store = useStore()
    expect(store).toBe(useRealStore())
    expect(store).not.toBe(useDemoStore())
    await store.applySnapshot(SNAPSHOT)
    expect(store.loggedIn).toBe(true)
    expect(store.family.name).toBe('W14虚构测试家庭')
    expect(store.user.role).toBe('家人')
    expect(store.kinship('p201')).toBe('爸爸')
    expect(store.kinship('p203')).toBe('妹妹')
    expect(localStorage.getItem('yingqin-m12-demo-v1')).toBeNull()
    store.clearSession()
    expect(store.loggedIn).toBe(false)
    expect(store.members).toEqual([])
    expect(localStorage.getItem('yingqin-m12-demo-v1')).toBeNull()
  })

  test('M13 成员页展示真实家庭与动态称谓，不出现陈家模拟数据或视角模拟下拉', async () => {
    setActiveMode('real')
    const store = useStore()
    await store.applySnapshot(SNAPSHOT)
    await router.push('/members'); await router.isReady()
    const { MembersView } = await import('../src/views/PeopleViews.vue')
    const w = mount(MembersView, { global: { plugins: [pinia, router] } })
    await flushPromises()
    expect(w.text()).toContain('W14虚构测试家庭')
    expect(w.text()).toContain('测试父亲')
    expect(w.text()).toMatch(/爸爸 · \d+ 岁/)
    expect(w.text()).toMatch(/妹妹 · \d+ 岁/)
    expect(w.text()).not.toContain('陈家')
    expect(w.text()).not.toContain('陈国强')
    expect(w.text()).toContain('当前身份（服务端已确认）')
    expect(w.find('.kinship-bar select').exists()).toBe(false)
    w.unmount()
  })

  test('真实适配器自助注册走独立令牌存储，不触碰体验模式键', async () => {
    const calls = []
    const tokens = createMemoryTokenStore()
    const api = createRealApiAdapter({
      tokenStore: tokens,
      fetchImpl: async (url, options) => {
        calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : null })
        if (url.endsWith('/api/yingqin/onboarding/register')) {
          return { ok: true, status: 200, json: async () => ({ success: true, token: 'W14-FAKE-JWT', user: { id: 101, username: 'w14_son', displayName: '测试儿子' }, family: { id: 9, name: 'W14虚构测试家庭' } }) }
        }
        return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 101 } }) }
      }
    })
    const result = await api.selfRegister({ username: 'w14_son', displayName: '测试儿子', password: 'W14-Passw0rd-2026', familyName: 'W14虚构测试家庭' })
    expect(result.token).toBe('W14-FAKE-JWT')
    expect(tokens.get()).toBe('W14-FAKE-JWT')
    expect(calls[0].url).toContain('/api/yingqin/onboarding/register')
    expect(localStorage.getItem('yingqin-m12-demo-v1')).toBeNull()
  })

  test('真实模式草稿使用 sessionStorage 独立键，退出后清理且不写体验模式', async () => {
    setActiveMode('real')
    const store = useStore()
    expect(getActiveMode()).toBe('real')
    await store.applySnapshot(SNAPSHOT)
    const draft = { memberId: 'p201', turns: [{ who: 'family', text: '真实模式编辑内容' }] }
    expect(store.setInterviewDraft(draft)).toBe(true)
    expect(sessionStorage.getItem('yingqin-real-interview-draft-v1:101:9')).toContain('真实模式编辑内容')
    expect(localStorage.getItem('yingqin-m12-demo-v1')).toBeNull()
    store.clearSession()
    expect(sessionStorage.getItem('yingqin-real-interview-draft-v1:101:9')).toBeNull()
    expect(localStorage.getItem('yingqin-m12-demo-v1')).toBeNull()
  })

  test('图谱仅在真正拖动时捕获指针，保留节点点选与拖动防误选', async () => {
    setActiveMode('real')
    const store = useStore()
    await store.applySnapshot(SNAPSHOT)
    await router.push('/graph'); await router.isReady()
    const { GraphView } = await import('../src/views/PeopleViews.vue')
    const w = mount(GraphView, { global: { plugins: [pinia, router] } })
    await flushPromises()
    const svg = w.find('.graph-svg')
    const captures = []
    svg.element.setPointerCapture = id => captures.push(id)
    // 普通点击：pointerdown 不捕获，click 能命中节点 <g> 并切换选中
    await svg.trigger('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 })
    await svg.trigger('pointerup', { pointerId: 1, clientX: 100, clientY: 100 })
    expect(captures).toEqual([])
    await w.findAll('.graph-svg .node').at(-1).trigger('click')
    await flushPromises()
    const selectedName = w.find('.graph-svg .node.on text.node-name').text()
    expect(selectedName).toBe('测试女儿')
    // 拖动：小幅移动不捕获；超过阈值才捕获并抑制随后误点选
    await svg.trigger('pointerdown', { pointerId: 2, clientX: 100, clientY: 100 })
    await svg.trigger('pointermove', { pointerId: 2, clientX: 102, clientY: 102 })
    expect(captures).toEqual([])
    await svg.trigger('pointermove', { pointerId: 2, clientX: 140, clientY: 160 })
    expect(captures).toEqual([2])
    await svg.trigger('pointerup', { pointerId: 2, clientX: 140, clientY: 160 })
    await w.findAll('.graph-svg .node')[0].trigger('click')
    await flushPromises()
    expect(w.find('.graph-svg .node.on text.node-name').text()).toBe(selectedName)
    w.unmount()
  })
})
