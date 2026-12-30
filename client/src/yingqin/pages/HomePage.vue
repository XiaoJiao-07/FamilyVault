<template>
  <!-- M09-B 首页视觉移植：DOM/CSS 参数直接来自已确认原始 HTML（view-dhome / view-mhome，
       方案 B 基准画板），数据全部真实（familyAPI / albumStore / dataAPI 胶囊）；
       无数据显空态不造假，AI 回忆只标后续规划。仅集成开关开启时作为 '/' 挂载。
       电脑：greet + home-grid(1fr 336px) 左封面/最近/相册、右 rail 记忆栏；
       手机：m-greet + m-cover(238px) + m-func 三快捷 + 往年今日/最近/纪念日，
       同一 DOM 以 CSS 重排，不改既有导航架构。 -->
  <div class="yq-scope muse-home" :data-theme="theme">
    <div class="greet">
      <div>
        <h1 class="home-greet__title">{{ greetingLine }}</h1>
        <p v-if="family">{{ subtitleLine }}</p>
      </div>
      <div class="slogan-en">
        <b>{{ BRAND.brandTagline }}</b><br>{{ BRAND.brandTaglineZh }}
      </div>
    </div>

    <LoadingState v-if="loading" />
    <ErrorState v-else-if="error" :title="t('albums.loadFailed')" :desc="error"
      :retry-text="t('common.retry')" @retry="reload" />
    <div v-else class="home-grid">
      <div class="home-main">
        <!-- 家庭封面：原稿 figure.cover，电脑 304px / 手机 238px，object-position center 8% -->
        <figure v-if="hero" class="cover">
          <MediaImage :src="hero.src" :filename="hero.filename" :alt="hero.album.name" />
          <figcaption>
            <div>
              <b>{{ hero.album.name }}</b>
              <span>{{ t('muse.coverPrefix') }} · {{ t('home.heroPhotoCount', { count: hero.album.itemCount || 0 }) }}</span>
            </div>
            <RouterLink class="edit" :to="`/yingqin/albums/${hero.album.id}`">{{ t('home.heroOpenAlbum') }}</RouterLink>
          </figcaption>
        </figure>
        <figure v-else class="cover cover--empty">
          <figcaption>
            <div>
              <b>{{ t('home.heroEmptyTitle') }}</b>
              <span>{{ t('home.heroEmptyDesc') }}</span>
            </div>
            <RouterLink class="edit" to="/yingqin/albums">{{ t('home.heroEmptyCta') }}</RouterLink>
          </figcaption>
        </figure>

        <!-- 手机三快捷（原稿 m-func）：上传/成员/故事，情境快捷不重复一级导航 -->
        <div class="m-func">
          <RouterLink to="/yingqin/albums">
            <Icon name="upload" :size="23" /><b>{{ t('home.quickUpload') }}</b><span>{{ t('home.funcUploadSub') }}</span>
          </RouterLink>
          <RouterLink to="/about">
            <Icon name="users" :size="23" /><b>{{ t('home.membersTitle') }}</b><span>{{ t('home.subtitle', { family: '', count: members.length }).replace(/^ · /, '') }}</span>
          </RouterLink>
          <RouterLink to="/stories">
            <Icon name="edit" :size="23" /><b>{{ t('nav.stories') }}</b><span>{{ t('home.funcStorySub') }}</span>
          </RouterLink>
        </div>

        <!-- 最近上传：原稿 photo-row 4 列 / ph 136px；手机 3 列 90px -->
        <div class="sec sec-recent">
          <div class="sec-head">
            <h2>{{ t('home.recentTitle') }}</h2>
            <span>{{ t('muse.recentSub') }}</span>
            <RouterLink to="/yingqin/albums">{{ t('common.viewAll') }}<Icon name="chevronRight" :size="15" /></RouterLink>
          </div>
          <div v-if="recent.length" class="photo-row">
            <button v-for="photo in recent" :key="`${photo.albumId}-${photo.id}`" type="button"
              class="ph" @click="openViewer(recent, photo)">
              <MediaImage :src="photo.media?.url || ''" :filename="photo.media?.filename || ''"
                :alt="photo.media?.originalName || photo.albumName || ''" />
              <span class="cap">{{ photo.albumName || '' }}<template v-if="photo.uploadedBy?.displayName"> · {{ photo.uploadedBy.displayName }}</template></span>
            </button>
          </div>
          <p v-else class="rail-empty">{{ t('home.recentEmpty') }}</p>
        </div>

        <!-- 共享相册：原稿 album-row 4 列 / ph 112px，无封面用真实照片回退 -->
        <div class="sec sec-albums">
          <div class="sec-head">
            <h2>{{ t('home.albumsTitle') }}</h2>
            <span>{{ t('muse.albumsSub') }}</span>
            <RouterLink to="/yingqin/albums">{{ t('muse.enterAlbums') }}<Icon name="chevronRight" :size="15" /></RouterLink>
          </div>
          <div v-if="albumsPreview.length" class="album-row">
            <RouterLink v-for="a in albumsPreview" :key="a.id" class="album" :to="`/yingqin/albums/${a.id}`">
              <span class="ph">
                <MediaImage v-if="albumCover(a)" :src="albumCover(a).src" :filename="albumCover(a).filename" :alt="a.name" />
                <span v-else class="ph-empty">{{ coverState(a) === 'pending' ? t('home.coverPending') : coverState(a) === 'unavailable' ? t('home.coverUnavailable') : t('home.coverEmpty') }}</span>
              </span>
              <b>{{ a.name }}</b>
              <span>{{ t('muse.albumMeta', { photos: a.itemCount || 0, members: members.length }) }}</span>
            </RouterLink>
          </div>
          <p v-else class="rail-empty">{{ t('home.albumsEmpty') }}</p>
        </div>
      </div>

      <!-- 右侧独立记忆栏：原稿 aside.rail -->
      <aside class="rail">
        <div class="block block-today">
          <h3><Icon name="hourglass" :size="17" />{{ t('muse.onThisDayTitle') }}</h3>
          <button v-if="today" type="button" class="today" @click="openViewer(onThisDay.map((e) => e.photo), today.photo)">
            <MediaImage :src="today.photo.media?.url || ''" :filename="today.photo.media?.filename || ''"
              :alt="today.photo.media?.originalName || today.photo.albumName || ''" />
            <span>
              <b>{{ t('muse.onThisDayYearsAgo', { years: today.yearsAgo }) }}</b>
              <span>{{ formatDate(today.time) }}<template v-if="today.photo.albumName"> · {{ today.photo.albumName }}</template></span>
            </span>
          </button>
          <p v-else class="rail-empty">{{ t('muse.onThisDayEmpty') }}</p>
        </div>

        <div class="block block-anni">
          <h3><Icon name="sparkle" :size="17" />{{ t('muse.anniTitle') }}
            <RouterLink class="rail-more" to="/capsule">{{ t('common.viewAll') }}</RouterLink>
          </h3>
          <template v-if="anniversaries.length">
            <div v-for="item in anniversaries" :key="item.id" class="anni">
              <span class="date"><span><b>{{ item.day }}</b><span>{{ item.month }}</span></span></span>
              <span>
                <b>{{ item.title }}</b>
                <span>{{ t('muse.anniDays', { days: item.days }) }} · {{ t('muse.anniKind') }}</span>
              </span>
            </div>
          </template>
          <p v-else class="rail-empty">{{ t('muse.anniEmpty') }}</p>
        </div>

        <div class="block block-members">
          <h3><Icon name="users" :size="17" />{{ t('home.membersTitle') }}
            <RouterLink class="rail-more" to="/about">{{ t('home.membersManage') }}</RouterLink>
          </h3>
          <ul v-if="membersPreview.length" class="members">
            <li v-for="m in membersPreview" :key="m.userId">
              <span class="member-avatar">{{ initials(m.displayName || m.username) }}</span>
              <span class="member-text">
                <b>{{ m.displayName || m.username }}<em v-if="Number(m.userId) === Number(currentUserId)">{{ t('members.you') }}</em></b>
                <span>{{ m.role === 'owner' ? t('role.owner') : t('role.member') }}</span>
              </span>
            </li>
          </ul>
          <p v-else class="rail-empty">{{ t('home.membersEmpty') }}</p>
        </div>

        <div class="block block-ai">
          <div class="ai-card" aria-disabled="true">
            <div class="ai-head">
              <Icon name="sparkle" :size="17" />{{ t('muse.aiTitle') }}
              <span class="soon">{{ t('muse.aiSoon') }}</span>
            </div>
            <p>{{ t('muse.aiDesc') }}</p>
          </div>
        </div>
      </aside>
    </div>

    <PhotoViewer :open="viewer.open" :items="viewer.items" :start-index="viewer.index"
      @close="viewer.open = false" />
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import Icon from '../components/Icon.vue'
import MediaImage from '../components/MediaImage.vue'
import LoadingState from '../components/LoadingState.vue'
import ErrorState from '../components/ErrorState.vue'
import PhotoViewer from '../album/PhotoViewer.vue'
import BRAND from '../brand.js'
import { albumState, loadAlbums, loadAllPhotos } from '../album/albumStore.js'
import { onThisDayPhotos, openViewerSnapshot } from '../album/albumView.js'
import { greetingKey, initials, pickHero, upcomingCapsules } from '../shell/nav.js'
import { theme } from '../theme.js'
import { t, intlLocale } from '../i18n/index.js'
import storage from '@/utils/storage'
import { familyAPI, dataAPI } from '@/utils/api'
import { albumsApi } from '@/services/albums.js'

const loading = ref(true)
const error = ref('')
const family = ref(null)
const capsules = ref([])
const viewer = reactive({ open: false, items: [], index: 0 })
const fallbackCovers = reactive({})
const coverSettled = reactive({})
let coverGen = 0

const currentUserId = computed(() => storage.currentUser()?.id ?? null)
const userName = computed(() => {
  const u = storage.currentUser() || {}
  return u.displayName || u.username || ''
})
const greetingLine = computed(() => {
  const g = t(greetingKey(new Date().getHours()))
  return userName.value ? t('home.greetingWithName', { greeting: g, name: userName.value }) : g
})
const members = computed(() => family.value?.members || [])
const membersPreview = computed(() => members.value.slice(0, 5))
const hero = computed(() => pickHero(albumState.albums, albumState.allPhotos))
const recent = computed(() => albumState.allPhotos.slice(0, 4))
const onThisDay = computed(() => onThisDayPhotos(albumState.allPhotos).slice(0, 8))
const today = computed(() => onThisDay.value[0] || null)
const albumsPreview = computed(() => albumState.albums.slice(0, 4))

/** 原稿副标题：日期 · 家庭动态（真实数据推导，无新照片不编造） */
const subtitleLine = computed(() => {
  const now = new Date()
  let date = ''
  try {
    date = new Intl.DateTimeFormat(intlLocale(), { month: 'long', day: 'numeric', weekday: 'long' }).format(now)
  } catch { date = now.toLocaleDateString() }
  const dayKey = (v) => {
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  }
  const todayPhotos = albumState.allPhotos.filter((p) => p.addedAt && dayKey(p.addedAt) === dayKey(now))
  const uploader = albumState.allPhotos[0]?.uploadedBy?.displayName || ''
  if (todayPhotos.length && uploader && family.value?.name) {
    return t('muse.subtitleNewPhotos', { date, family: family.value.name, count: todayPhotos.length, name: uploader })
  }
  return t('muse.subtitlePlain', { date, family: family.value?.name || '', count: members.value.length })
})

/** 纪念日：真实时光胶囊解锁日，日期盒与倒计时均由真实日期计算 */
const anniversaries = computed(() => upcomingCapsules(capsules.value, Date.now(), 2).map((c) => {
  const d = new Date(c.unlock_date)
  let month = ''
  try { month = new Intl.DateTimeFormat(intlLocale(), { month: 'short' }).format(d) } catch { month = `${d.getMonth() + 1}` }
  return {
    id: c.id, title: c.title || '', day: String(d.getDate()), month,
    days: Math.max(0, Math.ceil((d.getTime() - Date.now()) / 86400000))
  }
}))

/** 相册封面：手动封面优先，无封面用该相册真实照片回退（不造假图） */
/** 照片是否关联该相册：全部照片按媒体去重，多相册关联在 albums[]，主关联在 albumId */
function photoInAlbum(photo, albumId) {
  if (Number(photo?.albumId) === Number(albumId)) return true
  return Array.isArray(photo?.albums) &&
    photo.albums.some((link) => Number(link?.albumId) === Number(albumId))
}
function albumCover(album) {
  if (album?.cover?.url) return { src: album.cover.url, filename: album.cover.filename || '' }
  const photo = albumState.allPhotos.find((p) => photoInAlbum(p, album.id) && p.media?.url)
  if (photo) return { src: photo.media.url, filename: photo.media.filename || '' }
  return fallbackCovers[album.id] || null
}
/** 无封面占位区分：相册有照片但已加载页未含其照片=尚未加载；itemCount=0 才是真空相册 */
function coverState(album) {
  if (Number(album?.itemCount || 0) <= 0) return 'empty'
  // 已实际加载完全部照片仍无可用封面：明确不可用，不永久显示加载中
  return coverSettled[album.id] ? 'unavailable' : 'pending'
}
/** 封面回退有上限按需查询：仅预览区相册、每册只取第 1 张（pageSize=1），
 * 非阻塞并行，不遍历全部照片分页、不阻塞首页渲染；迟到结果按代际丢弃。 */
const COVER_FALLBACK_LIMIT = 4
async function ensureAlbumCovers() {
  const gen = ++coverGen
  const missing = albumsPreview.value
    .filter((a) => Number(a?.itemCount || 0) > 0 && !albumCover(a))
    .slice(0, COVER_FALLBACK_LIMIT)
  await Promise.allSettled(missing.map(async (album) => {
    try {
      const body = await albumsApi.listAlbumPhotos(album.id, { page: 1, pageSize: 1, sort: 'captured_desc' })
      if (gen !== coverGen) return
      const items = body?.data?.items || body?.data || []
      const photo = Array.isArray(items) ? items.find((p) => p?.media?.url) : null
      if (photo) fallbackCovers[album.id] = { src: photo.media.url, filename: photo.media.filename || '' }
    } catch { /* 查询失败落 unavailable 明确状态 */ }
    if (gen === coverGen) coverSettled[album.id] = true
  }))
}
function formatDate(value) {
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(intlLocale())
}
function openViewer(list, photo) {
  const snap = openViewerSnapshot(list, photo)
  if (snap) Object.assign(viewer, { open: true, items: snap.items, index: snap.index })
}

async function reload() {
  loading.value = true; error.value = ''
  try {
    const [fam] = await Promise.all([
      familyAPI.get(),
      loadAlbums(1),
      loadAllPhotos(1)
    ])
    if (fam?.success) family.value = fam.family || null
    ensureAlbumCovers() // 非阻塞：封面回退不拖慢首页
    // 胶囊为次要信息：失败只隐藏纪念日，不阻断首页
    try {
      const res = await dataAPI.getAll()
      // W10 前后端衔接最小修复：/api/data 返回版本信封 { time_capsules: { value, version } }，兼容裸数组
      const rawCapsules = res?.data?.time_capsules
      capsules.value = res?.success && Array.isArray(rawCapsules?.value ?? rawCapsules) ? (rawCapsules.value ?? rawCapsules) : []
    } catch { capsules.value = [] }
  } catch (e) {
    error.value = e?.message || 'load-failed'
  } finally { loading.value = false }
}
onMounted(reload)
</script>

<style scoped>
/* 参数逐项来自原始 HTML（.app 令牌 + desktop home + mobile home），作用域隔离在 .muse-home；
   深色沿用既有 [data-theme=dark] 令牌映射，不另造配色。 */
.muse-home{--primary:#682337;--deep:#501A28;--tint:#F3E8EC;--hair:#ECECEF;--sub:#4E4E52;
  --gold:#C5A675;--r:20px;max-width:var(--content-max);margin:0 auto;
  padding:26px 48px 34px;min-height:100%;color:var(--c-ink)}
.muse-home[data-theme="dark"]{--primary:#D98AA0;--deep:#F0B9C8;--tint:#33222A;--hair:#332C31;--sub:#CFC4CA}
.muse-home *{box-sizing:border-box}
.greet{display:flex;align-items:flex-end;gap:24px;margin-bottom:22px}
.greet h1{font-size:34px;font-weight:800;letter-spacing:-.02em;line-height:1.2;margin:0;overflow-wrap:anywhere}
.greet p{color:var(--sub);font-size:15px;margin:7px 0 0}
.greet .slogan-en{margin-left:auto;text-align:right;color:var(--sub);font-size:13px;letter-spacing:.14em;line-height:1.9;flex:none}
.greet .slogan-en b{color:var(--primary);letter-spacing:.04em;font-size:14px}
.home-grid{display:grid;grid-template-columns:1fr 336px;gap:36px;align-items:start}
.home-main{min-width:0}
.cover{position:relative;border-radius:26px;overflow:hidden;height:304px;margin:0;background:#EFE9EB}
.cover :deep(.media-img){width:100%;height:100%;object-fit:cover;object-position:center 8%}
.cover figcaption{position:absolute;left:0;right:0;bottom:0;padding:56px 28px 22px;color:#fff;
  background:linear-gradient(transparent,rgba(30,8,16,.72));display:flex;align-items:flex-end;gap:16px}
.cover figcaption b{font-size:20px;display:block;overflow-wrap:anywhere}
.cover figcaption span{font-size:13.5px;opacity:.88}
.cover .edit{margin-left:auto;flex:none;background:rgba(255,255,255,.18);color:#fff;padding:8px 16px;
  border-radius:999px;font-size:13px;font-weight:600;text-decoration:none;min-height:36px;
  display:inline-flex;align-items:center}
.cover--empty{background:var(--tint)}
.cover--empty figcaption{position:static;height:100%;padding:28px;color:var(--c-ink);
  background:none;align-items:center;justify-content:space-between}
.cover--empty figcaption span{color:var(--sub);opacity:1;display:block;margin-top:6px}
.cover--empty .edit{background:var(--primary);color:#fff;margin-left:0}
.m-func{display:none}
.sec{margin-top:22px}
.sec-head{display:flex;align-items:baseline;gap:14px;margin-bottom:15px}
.sec-head h2{font-size:19px;font-weight:800;margin:0}
.sec-head span{color:var(--sub);font-size:13.5px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sec-head a{margin-left:auto;color:var(--primary);font-size:14px;font-weight:700;text-decoration:none;
  display:flex;align-items:center;gap:2px;min-height:44px}
.photo-row{display:grid;grid-template-columns:repeat(4,1fr);gap:16px}
.album-row{display:grid;grid-template-columns:repeat(4,1fr);gap:16px}
.ph{border-radius:var(--r);overflow:hidden;position:relative;cursor:pointer;background:#EFE9EB;
  border:0;padding:0;display:block;width:100%}
.photo-row .ph{height:136px}
.album .ph{height:112px}
.ph :deep(.media-img){width:100%;height:100%;object-fit:cover;object-position:center 30%;transition:transform .5s ease}
.ph:hover :deep(.media-img){transform:scale(1.04)}
.ph .cap{position:absolute;left:0;right:0;bottom:0;padding:26px 14px 11px;color:#fff;font-size:13px;
  font-weight:600;background:linear-gradient(transparent,rgba(30,8,16,.66));opacity:0;transition:.25s;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left}
.ph:hover .cap,.ph:focus-visible .cap{opacity:1}
.album{cursor:pointer;text-decoration:none;color:var(--c-ink);min-width:0}
.album b{display:block;font-size:15.5px;margin:11px 2px 3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.album>span:last-child{color:var(--sub);font-size:13px;margin:0 2px}
.ph-empty{display:grid;place-items:center;height:100%;color:var(--sub);font-size:12.5px;padding:8px;text-align:center;overflow-wrap:anywhere}
.rail .block{padding:15px 0;border-top:1px solid var(--hair)}
.rail .block:first-child{padding-top:2px;border-top:0}
.rail h3{font-size:15px;font-weight:800;display:flex;align-items:center;gap:8px;margin:0 0 12px;color:var(--c-ink)}
.rail h3 :deep(svg){color:var(--primary)}
.rail-more{margin-left:auto;color:var(--primary);font-size:13px;font-weight:700;text-decoration:none;
  min-height:44px;display:inline-flex;align-items:center}
.today{display:flex;gap:14px;cursor:pointer;border:0;background:none;padding:0;text-align:left;width:100%;color:var(--c-ink)}
.today :deep(.media-img){width:102px;height:102px;flex:none;object-fit:cover;border-radius:18px}
.today b{font-size:15.5px;line-height:1.45;display:block}
.today span span{color:var(--sub);font-size:13px;line-height:1.6;display:block;margin-top:4px}
.anni{display:flex;align-items:center;gap:14px;padding:8px 0}
.anni .date{width:52px;height:52px;flex:none;border-radius:15px;background:var(--tint);color:var(--primary);
  display:grid;place-items:center;text-align:center}
.anni .date b{font-size:18px;line-height:1;display:block}
.anni .date span span{font-size:10.5px;letter-spacing:.1em}
.anni>span:last-child b{font-size:15px;display:block;overflow-wrap:anywhere}
.anni>span:last-child span{color:var(--sub);font-size:13px}
.members{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:12px}
.members li{display:flex;align-items:center;gap:12px;min-height:44px}
.member-avatar{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;flex:none;
  border-radius:50%;background:var(--tint);color:var(--primary);font-weight:700}
.member-text{display:flex;flex-direction:column;min-width:0}
.member-text b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.member-text em{font-style:normal;margin-left:6px;color:var(--gold);font-size:12px}
.member-text span{color:var(--sub);font-size:13px}
.ai-card{background:#1D1D1F;color:#F6E9ED;border-radius:24px;padding:19px 22px}
.ai-card .ai-head{display:flex;align-items:center;gap:9px;font-weight:800;font-size:15px}
.ai-card .ai-head :deep(svg){color:var(--gold)}
.ai-card .soon{margin-left:auto;background:rgba(255,255,255,.14);color:#fff;font-size:10.5px;
  letter-spacing:.06em;padding:2.5px 9px;border-radius:999px;font-weight:700;white-space:nowrap}
.ai-card p{font-size:14px;line-height:1.75;opacity:.88;margin:11px 0 0}
.rail-empty{color:var(--sub);font-size:13px;line-height:1.6;padding:2px 0;margin:0}
@media (prefers-reduced-motion:reduce){.ph :deep(.media-img){transition:none}}
/* 平板过渡：右栏下移为双列，不挤压封面比例 */
@media (max-width:1279px) and (min-width:1024px){
  .home-grid{grid-template-columns:1fr 300px;gap:28px}
  .muse-home{padding:26px 32px 34px}
}
/* 手机首页（原稿 view-mhome 390×844）：同一 DOM 重排 */
@media (max-width:1023px){
  .muse-home{padding:12px 24px calc(22px + env(safe-area-inset-bottom))}
  .greet{display:block;margin-bottom:0}
  .greet h1{font-size:27px;line-height:1.3}
  .greet p{font-size:14px;margin-top:6px;line-height:1.65}
  .greet .slogan-en{display:none}
  .home-grid{display:flex;flex-direction:column;gap:0}
  .home-main,.rail{display:contents}
  .cover{order:1;height:238px;margin-top:18px;width:100%}
  .cover figcaption{padding:52px 20px 18px}
  .m-func{order:2;display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:16px;width:100%}
  .m-func a{border:1px solid var(--hair);background:var(--c-surface);border-radius:18px;
    padding:15px 6px 13px;display:flex;flex-direction:column;align-items:center;gap:5px;
    text-decoration:none;color:var(--c-ink);min-height:44px}
  .m-func :deep(svg){color:var(--primary)}
  .m-func b{font-size:14.5px}
  .m-func span{font-size:11.5px;color:var(--sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
  .block-today{order:3;width:100%}
  .sec-recent{order:4;width:100%}
  .sec-albums{order:5;width:100%}
  .block-anni{order:6;width:100%}
  .block-members{order:7;width:100%}
  .block-ai{order:8;width:100%}
  .rail .block{padding:0;border-top:0;margin-top:26px}
  .rail h3{font-size:17.5px}
  .today{align-items:center;gap:13px}
  .today :deep(.media-img){width:82px;height:82px}
  .sec{margin-top:26px}
  .sec-head{margin-bottom:13px}
  .sec-head h2{font-size:17.5px}
  .sec-head span{display:none}
  .photo-row{grid-template-columns:repeat(3,1fr);gap:9px}
  .photo-row .ph{height:90px;border-radius:16px}
  .photo-row .ph:nth-child(4){display:none}
  .ph .cap{display:none}
  .album-row{grid-template-columns:repeat(2,1fr);gap:12px}
  .album .ph{height:104px;border-radius:16px}
  .block-anni{border-top:1px solid var(--hair);padding-top:4px}
}
</style>
