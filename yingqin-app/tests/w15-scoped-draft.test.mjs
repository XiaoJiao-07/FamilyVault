import { describe, test, expect, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useRealStore } from '../src/services/realStore.js'
import { REAL_DRAFT_STORAGE_KEY, realDraftScope, realDraftKey, readRealDraft, writeRealDraft } from '../src/services/realMode.js'
const snapshot = (account, family) => ({ identity: { account: { id: account }, family: { id: family } }, family: { id: family } })
const draft = { memberId: 'p201', turns: [{ who: 'family', text: 'fictional family story' }] }
beforeEach(() => { sessionStorage.clear(); localStorage.clear(); setActivePinia(createPinia()) })
describe('W15 scoped real interview drafts', () => {
  test('no authenticated scope: fail closed and never write unscoped content', () => {
    const store = useRealStore()
    expect(store.setInterviewDraft(draft)).toBe(false)
    expect(sessionStorage.length).toBe(0)
    expect(realDraftScope({ account: { id: 1 } })).toBeNull()
  })
  test('same scope refresh preserves and restores draft; other family or account cannot read it', async () => {
    const store = useRealStore()
    await store.applySnapshot(snapshot(101, 9))
    expect(store.setInterviewDraft(draft)).toBe(true)
    await store.applySnapshot(snapshot(101, 9))
    expect(store.interviewDraft).toEqual(draft)
    await store.applySnapshot(snapshot(101, 10))
    expect(store.interviewDraft).toBeNull()
    expect(store.setInterviewDraft(draft, '101:9')).toBe(false)
    expect(sessionStorage.getItem(realDraftKey('101:10'))).toBeNull()
    await store.applySnapshot(snapshot(102, 9))
    expect(store.interviewDraft).toBeNull()
    await store.applySnapshot(snapshot(101, 9))
    expect(store.interviewDraft).toEqual(draft)
    setActivePinia(createPinia())
    const refreshed = useRealStore()
    await refreshed.applySnapshot(snapshot(101, 9))
    expect(refreshed.interviewDraft).toEqual(draft)
    refreshed.clearSession()
    expect(sessionStorage.getItem(realDraftKey('101:9'))).toBeNull()
    expect(refreshed.interviewDraft).toBeNull()
  })
  test('unscoped legacy content and mismatched envelope are never attributed to authenticated family', async () => {
    sessionStorage.setItem(REAL_DRAFT_STORAGE_KEY, JSON.stringify(draft))
    sessionStorage.setItem(realDraftKey('101:9'), JSON.stringify({scope:'102:9', draft}))
    const store = useRealStore()
    await store.applySnapshot(snapshot(101, 9))
    expect(store.interviewDraft).toBeNull()
    expect(sessionStorage.getItem(REAL_DRAFT_STORAGE_KEY)).toBeNull()
  })
  test('failed storage operations return false and demo storage remains separate', () => {
    const unavailable = { setItem(){throw Error('quota')}, removeItem(){throw Error('unavailable')}, getItem(){throw Error('unavailable')} }
    expect(writeRealDraft(unavailable, '101:9', draft)).toBe(false)
    expect(writeRealDraft(unavailable, '101:9', null)).toBe(false)
    expect(readRealDraft(unavailable, '101:9')).toBeNull()
    expect(writeRealDraft(sessionStorage, null, draft)).toBe(false)
    expect(writeRealDraft(sessionStorage, '101:9', draft)).toBe(true)
    expect(localStorage.getItem('yingqin-m12-demo-v1')).toBeNull()
  })
})
