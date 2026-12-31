// 本机文件存储：上传的照片/视频 Blob 存入 IndexedDB，photo.src 记为 'idb:<photoId>'。
// 刷新页面后仍可通过 resolveSrc 还原 objectURL；不发送到任何服务器。
// 无 IndexedDB（旧浏览器/隐私模式/非浏览器环境）时降级为内存 Map，刷新后丢失。
const DB_NAME = 'yingqin-blobs'
const STORE = 'blobs'
const memory = new Map()
let dbPromise = null
let idbBroken = false

function hasIdb() {
  return !idbBroken && typeof indexedDB !== 'undefined' && indexedDB !== null
}

function openDb() {
  if (!hasIdb()) return Promise.resolve(null)
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      let req
      try {
        req = indexedDB.open(DB_NAME, 1)
      } catch (e) {
        idbBroken = true
        resolve(null)
        return
      }
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => { idbBroken = true; resolve(null) }
      req.onblocked = () => { idbBroken = true; resolve(null) }
    })
  }
  return dbPromise
}

function tx(mode, run) {
  return openDb().then((db) => {
    if (!db) return null
    return new Promise((resolve, reject) => {
      let result
      const t = db.transaction(STORE, mode)
      const req = run(t.objectStore(STORE))
      if (req) {
        req.onsuccess = () => { result = req.result }
        req.onerror = () => reject(req.error)
      }
      t.oncomplete = () => resolve(result === undefined ? null : result)
      t.onerror = () => reject(t.error)
      t.onabort = () => reject(t.error || new Error('IndexedDB 事务已中止'))
    })
  })
}

export async function putBlob(id, blob) {
  if (!id || !blob) throw new Error('putBlob 需要 id 与 Blob')
  const db = await openDb()
  if (!db) { memory.set(id, blob); return }
  await tx('readwrite', (s) => s.put(blob, id))
}

export async function getBlob(id) {
  if (!id) return null
  if (memory.has(id)) return memory.get(id)
  const db = await openDb()
  if (!db) return null
  try {
    const blob = await tx('readonly', (s) => s.get(id))
    return blob || null
  } catch (e) {
    return null
  }
}

export async function getObjectURL(id) {
  const blob = await getBlob(id)
  if (!blob) return null
  return URL.createObjectURL(blob)
}

export async function deleteBlob(id) {
  if (!id) return
  memory.delete(id)
  const db = await openDb()
  if (!db) return
  await tx('readwrite', (s) => s.delete(id))
}

export async function clearAllBlobs() {
  memory.clear()
  const db = await openDb()
  if (!db) return
  await tx('readwrite', (s) => s.clear())
}

export function isIdbSrc(src) {
  return typeof src === 'string' && src.startsWith('idb:')
}

// 'idb:<id>' -> objectURL（找不到 Blob 时返回 null）；其余原样返回。
// 调用方负责在不再使用时 URL.revokeObjectURL 还原出的地址。
export async function resolveSrc(src) {
  if (!src) return src || ''
  if (!isIdbSrc(src)) return src
  return getObjectURL(src.slice(4))
}
