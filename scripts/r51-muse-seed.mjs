#!/usr/bin/env node
/**
 * R51.1 · Muse 桌面首页视觉对比用隔离演示数据（陈家）
 * ---------------------------------------------------------------------------
 * 目的：让「Muse 原稿」与「真实运行的 Vue 应用」使用同一套演示素材（Muse 设计稿内嵌的 12 张照片）
 *      与一致的演示内容（陈家、陈小觉、团圆饭 / 老照片修复 / 爷爷奶奶 / 日常大笑、纪念日、往年今日），
 *      完成 1440×1024 视觉对比；随后再切回真实业务数据路径。
 *
 * 边界：
 * 1. 只写入 r50-demo 隔离演示后端（http://127.0.0.1:3100），不触碰正式 data/、不接入生产；
 * 2. 全部数据通过真实 HTTP 接口创建（注册、加入家庭、上传图片、相册、家庭数据）；
 * 3. 照片素材来自产品负责人提供的 Muse 设计稿（scripts/fixtures/muse-home/p01..p12.jpg）；
 * 4. 幂等：已存在 chenxiaojue 账号且家族相册已建好时直接输出登录方式。
 *
 * 用法：node scripts/r51-muse-seed.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApi, DEMO_API_BASE } from './r50-demo-seed.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const FIXTURE_DIR = path.join(ROOT, 'scripts', 'fixtures', 'muse-home')
const STATE_FILE = path.join(ROOT, 'r51-evidence', 'muse-demo-state.json')

const PASSWORD = 'Kinvelin2026'
const FAMILY_NAME = '陈家'
const ACCOUNTS = {
  owner: { username: 'chenxiaojue', displayName: '陈小觉', password: PASSWORD },
  grandma: { username: 'chenxiulan', displayName: '陈秀兰', password: PASSWORD },
  grandpa: { username: 'chenguoan', displayName: '陈国安', password: PASSWORD },
  dad: { username: 'chenjianguo', displayName: '陈建国', password: PASSWORD },
  mom: { username: 'liumei', displayName: '刘梅', password: PASSWORD },
  sister: { username: 'chenxiaoyu', displayName: '陈小雨', password: PASSWORD }
}

const PHOTO_PLAN = {
  p01: { uploader: 'mom', label: '沙发上的大笑', daysAgo: 10 },
  p02: { uploader: 'owner', label: '陈家三代同堂', daysAgo: 30 },
  p03: { uploader: 'grandma', label: '奶奶的厨房', hoursAgo: 2 },
  p04: { uploader: 'grandma', label: '冬至团圆饭', daysAgo: 9 },
  p05: { uploader: 'grandpa', label: '后院的傍晚', daysAgo: 1 },
  p06: { uploader: 'mom', label: '冬日野餐', daysAgo: 6 },
  p07: { uploader: 'grandpa', label: '爷爷奶奶', daysAgo: 36 },
  p08: { uploader: 'grandma', label: '翻老相册', yearsAgo: 3 },
  p09: { uploader: 'mom', label: '小雨七岁生日', daysAgo: 3 },
  p10: { uploader: 'dad', label: '日常大笑', daysAgo: 39 },
  p11: { uploader: 'grandpa', label: '老家厨房的笑声', daysAgo: 20 },
  p12: { uploader: 'owner', label: '周末茶话会', daysAgo: 12 }
}

// 相册定义：创建顺序刻意按「日常大笑 → 爷爷奶奶 → 老照片修复 → 团圆饭 → 陈家 · 三代同堂」
const ALBUM_PLAN = [
  { key: 'laugh', name: '日常大笑', description: '没有什么特别的日子，只是全家都在。', cover: 'p10', photos: ['p10', 'p11', 'p06', 'p09', 'p03'], rounds: 1 },
  { key: 'grand', name: '爷爷奶奶', description: '相伴五十年，笑起来还是少年模样。', cover: 'p07', photos: ['p07', 'p05'], rounds: 2 },
  { key: 'restore', name: '老照片修复', description: '把老相册里的时光一张张修回来。', cover: 'p08', photos: ['p08', 'p02'], rounds: 3 },
  { key: 'dinner', name: '团圆饭', description: '围坐在一起的一桌菜，就是团圆。', cover: 'p04', photos: ['p04', 'p01', 'p12'], rounds: 4 },
  { key: 'featured', name: '陈家 · 三代同堂', description: '家庭封面：三代人难得聚齐的合影。', cover: 'p02', photos: ['p02', 'p08', 'p07', 'p04', 'p01'], rounds: 5 }
]

// 控制 added_at 的先后：第一轮先加「非最近」照片，第二轮按 p06 → p09 → p05 → p03 顺序追加，
// 使全部照片按 added_at DESC 排序时前 4 张恰好为 p03 / p05 / p09 / p06（与 Muse 首页一致）。
const ROUND_FIRST = {
  laugh: ['p10', 'p11'],
  grand: ['p07'],
  restore: ['p08', 'p02'],
  dinner: ['p04', 'p01', 'p12'],
  featured: ['p02', 'p08', 'p07', 'p04', 'p01']
}
const ROUND_RECENT = [
  { album: 'laugh', photo: 'p06' },
  { album: 'laugh', photo: 'p09' },
  { album: 'grand', photo: 'p05' },
  { album: 'laugh', photo: 'p03' }
]

function log(msg) {
  console.log(`[r51-muse-seed] ${msg}`)
}

function isoAt(plan) {
  const now = new Date()
  if (plan.yearsAgo) {
    const d = new Date(now.getFullYear() - plan.yearsAgo, now.getMonth(), now.getDate(), 20, 15, 0)
    return d.toISOString()
  }
  const offsetMs = plan.hoursAgo ? plan.hoursAgo * 3600 * 1000 : (plan.daysAgo || 0) * 86400000
  return new Date(now.getTime() - offsetMs).toISOString()
}

function datePlusDays(days) {
  const d = new Date()
  d.setDate(d.getDate() + days)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}T12:00:00+08:00`
}

async function loginOrRegister(api, account) {
  try {
    return await api.login(account)
  } catch {
    try {
      return await api.register(account)
    } catch {
      return api.login(account)
    }
  }
}

async function main() {
  if (!fs.existsSync(FIXTURE_DIR)) {
    throw new Error(`缺少演示素材目录：${FIXTURE_DIR}（先从 Muse 设计稿提取 p01..p12.jpg）`)
  }
  const api = createApi(DEMO_API_BASE)

  log(`隔离演示后端：${DEMO_API_BASE}`)
  const ownerAuth = await api.register(ACCOUNTS.owner).catch(() => api.login(ACCOUNTS.owner))
  await api.renameFamily(ownerAuth.token, FAMILY_NAME)
  const ownerFamily = (await api.family(ownerAuth.token)).family
  const familyId = ownerFamily.id
  log(`家庭「${ownerFamily.name}」id=${familyId}，owner=${ACCOUNTS.owner.displayName}`)

  // 已有数据则直接复用（幂等）
  const existingAlbums = (await api.request(`/api/albums?page=1&pageSize=100`, { token: ownerAuth.token }))
  const existing = api.assertOk(existingAlbums, '读取相册').data || []
  const alreadySeeded = ALBUM_PLAN.every((p) => existing.some((a) => a.name === p.name))

  const tokens = {}
  const users = {}
  tokens.owner = ownerAuth.token
  users.owner = ownerAuth.user
  for (const key of ['grandma', 'grandpa', 'dad', 'mom', 'sister']) {
    const account = ACCOUNTS[key]
    let auth = await loginOrRegister(api, account)
    let fam = await api.family(auth.token)
    if (!fam.family || Number(fam.family.id) !== Number(familyId)) {
      await api.joinFamily(auth.token, ownerFamily.inviteCode)
      auth = await api.login(account)
    }
    tokens[key] = auth.token
    users[key] = auth.user
  }
  log(`家庭成员：${6} 位（owner + 5 位成员）`)

  if (alreadySeeded) {
    log('相册已存在，跳过照片上传（幂等复用）')
  } else {
    log('上传 Muse 演示素材 p01..p12（真实 /api/upload/image）…')
    const media = {}
    for (const id of Object.keys(PHOTO_PLAN).sort()) {
      const plan = PHOTO_PLAN[id]
      const file = path.join(FIXTURE_DIR, `${id}.jpg`)
      const buffer = fs.readFileSync(file)
      const uploaded = await api.uploadImage(tokens[plan.uploader], buffer, `${id}.jpg`)
      media[id] = uploaded.id
    }
    log(`上传完成：${Object.keys(media).length} 张`)

    const albums = {}
    for (const plan of ALBUM_PLAN) {
      const album = await api.createAlbum(tokens.owner, familyId, plan.name, plan.description)
      albums[plan.key] = album
    }
    log('相册已创建：' + ALBUM_PLAN.map((p) => p.name).join(' / '))

    for (const plan of ALBUM_PLAN) {
      const album = albums[plan.key]
      for (const pid of ROUND_FIRST[plan.key]) {
        const uploaderKey = PHOTO_PLAN[pid].uploader
        await api.addPhoto(tokens[uploaderKey], familyId, album.id, media[pid], isoAt(PHOTO_PLAN[pid]))
      }
    }
    for (const step of ROUND_RECENT) {
      const album = albums[step.album]
      const uploaderKey = PHOTO_PLAN[step.photo].uploader
      await api.addPhoto(tokens[uploaderKey], familyId, album.id, media[step.photo], isoAt(PHOTO_PLAN[step.photo]))
    }
    log('照片已按 Muse 顺序加入相册（含同一照片关联多个相册）')

    // 设置封面：顺序即 updated_at 顺序 → 封面相册 > 团圆饭 > 老照片修复 > 爷爷奶奶 > 日常大笑
    for (const plan of ALBUM_PLAN) {
      const album = albums[plan.key]
      const detailRes = await api.request(`/api/albums/${album.id}`, { token: tokens.owner })
      const detail = api.assertOk(detailRes, '读取相册详情').data
      await api.setCover(tokens.owner, familyId, album.id, media[plan.cover], detail.version)
    }
    log('相册封面已设置')
  }

  // 家庭数据：纪念日（时光胶囊）
  const capsules = [
    {
      id: 1,
      title: '奶奶八十岁生日',
      content: '给奶奶的一封信：八十大寿快乐。',
      from_person: '小觉',
      to_person: '奶奶',
      unlock_date: datePlusDays(20),
      is_unlocked: false
    },
    {
      id: 2,
      title: '除夕 · 陈家团圆',
      content: '记得拍全家福。',
      from_person: '小觉',
      to_person: '全家',
      unlock_date: datePlusDays(38),
      is_unlocked: false
    }
  ]
  await api.putFamilyData(tokens.owner, familyId, 'time_capsules', capsules)
  log('纪念日（time_capsules）已写入')

  const state = {
    apiBase: DEMO_API_BASE,
    family: FAMILY_NAME,
    familyId,
    login: { username: ACCOUNTS.owner.username, password: PASSWORD, displayName: ACCOUNTS.owner.displayName },
    accounts: ACCOUNTS,
    generatedAt: new Date().toISOString()
  }
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
  log(`登录方式：${ACCOUNTS.owner.username} / ${PASSWORD}（${ACCOUNTS.owner.displayName} · ${FAMILY_NAME}）`)
  log('完成')
}

main().catch((error) => {
  console.error('[r51-muse-seed] 失败：', error?.message || error)
  process.exit(1)
})
