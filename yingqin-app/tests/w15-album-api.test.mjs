import { describe, expect, it } from 'vitest'
import { createRealApiAdapter, createMemoryTokenStore } from '../src/services/realApi.js'

const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
async function setup(handler) {
  const calls = []
  const tokenStore = createMemoryTokenStore()
  tokenStore.set('test-token')
  const api = createRealApiAdapter({ tokenStore, fetchImpl: async (url, options) => {
    calls.push({ url, options })
    if (url === '/api/yingqin/identity') return response({ data: { account: { id: 1 }, family: { id: 9 } } })
    return handler(url, options)
  } })
  await api.getIdentity()
  return { api, calls }
}
describe('W15 shared album API scope', () => {
  it('requires authenticated family identity and verifies response family', async () => {
    const { api, calls } = await setup(() => response({ familyId: 9, data: [{ id: 2, familyId: 9 }], pagination: { total: 1 } }))
    await expect(api.listSharedAlbums(8)).rejects.toMatchObject({ code: 'stale-scope' })
    expect(calls).toHaveLength(1)
    expect(await api.listSharedAlbums(9)).toMatchObject({ items: [{ id: 2, familyId: 9 }] })
    expect(calls[1].url).toContain('expectedFamilyId=9')
    expect(calls[1].options.headers.Authorization).toBe('Bearer test-token')
  })
  it('rejects foreign-family response data', async () => {
    const { api } = await setup(() => response({ familyId: 9, data: [{ id: 2, familyId: 8 }] }))
    await expect(api.listSharedAlbums(9)).rejects.toMatchObject({ code: 'stale-scope' })
  })
  it('uses the expected scope on create and version on edit', async () => {
    const { api, calls } = await setup(() => response({ data: { id: 2, familyId: 9 } }))
    await api.createSharedAlbum(9, { name: '旧照片' })
    expect(JSON.parse(calls[1].options.body)).toMatchObject({ name: '旧照片', expectedFamilyId: 9 })
    await api.updateSharedAlbum(9, 2, { name: '回忆', baseVersion: 3 })
    expect(JSON.parse(calls[2].options.body)).toMatchObject({ baseVersion: 3, expectedFamilyId: 9 })
  })
  it('sends actual multipart without manually setting its boundary', async () => {
    const { api, calls } = await setup(() => response({ data: { id: 11, familyId: 9 } }))
    const file = new File(['sample'], 'photo.png', { type: 'image/png' })
    await api.uploadSharedImage(9, file)
    expect(calls[1].url).toBe('/api/upload/image?expectedFamilyId=9')
    expect(calls[1].options.headers['Content-Type']).toBeUndefined()
    expect(calls[1].options.body.get('image').name).toBe('photo.png')
    await expect(api.uploadSharedImage(9, new File(['sample'], 'v.mp4', { type: 'video/mp4' }))).rejects.toMatchObject({ status: 400 })
  })
  it('accepts only the exact duplicate attachment as an idempotent retry', async () => {
    const { api } = await setup(() => response({ success: false, reason: 'album-item-duplicate', albumId: 2, mediaId: 11 }, 409))
    expect(await api.attachSharedImage(9, 2, 11)).toMatchObject({ duplicate: true, mediaId: 11 })
    await expect(api.attachSharedImage(9, 2, 12)).rejects.toMatchObject({ status: 409 })
  })
  it('rejects a delayed album response after logout', async () => {
    let release
    const { api } = await setup(() => new Promise(resolve => { release = resolve }))
    const pending = api.listSharedAlbums(9)
    api.clearSession()
    release(response({ familyId: 9, data: [] }))
    await expect(pending).rejects.toMatchObject({ code: 'stale-scope' })
  })
})
