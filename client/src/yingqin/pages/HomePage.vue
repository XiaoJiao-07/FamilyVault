<template>
  <!-- M07 正式首页（方案 B）：全部真实数据——家庭/成员（familyAPI）、
       相册/照片（M06 albumStore）、胶囊（dataAPI）；无数据显空态，不造假；
       未实现能力（AI 回忆）只标规划中。仅集成开关开启时作为 '/' 挂载。 -->
  <div class="yq-scope yq-home" :data-theme="theme">
    <section class="yq-greet">
      <div>
        <h1>{{ greetingLine }}</h1>
        <p v-if="family">{{ t('home.subtitle', { family: family.name || '', count: members.length }) }}</p>
      </div>
      <div class="yq-quick">
        <RouterLink v-for="s in shortcuts" :key="s.key + s.to" :to="s.to" class="yq-btn">
          <Icon :name="s.icon" :size="17" /><span>{{ t(s.key) }}</span>
        </RouterLink>
      </div>
    </section>

    <LoadingState v-if="loading" />
    <ErrorState v-else-if="error" :title="t('albums.loadFailed')" :desc="error"
      :retry-text="t('common.retry')" @retry="reload" />
    <template v-else>
      <!-- 家庭封面 -->
      <section class="yq-hero">
        <RouterLink v-if="hero" :to="`/yingqin/albums/${hero.album.id}`" class="yq-hero__media">
          <MediaImage :src="hero.src" :filename="hero.filename" :alt="hero.album.name" />
          <span class="yq-hero__scrim" aria-hidden="true" />
          <span class="yq-hero__overlay">
            <small>{{ t('home.heroKicker') }}</small>
            <strong>{{ hero.album.name }}</strong>
            <span>{{ t('home.heroPhotoCount', { count: hero.album.itemCount || 0 }) }} · {{ t('home.heroOpenAlbum') }}</span>
          </span>
        </RouterLink>
        <div v-else class="yq-hero__empty">
          <h2>{{ t('home.heroEmptyTitle') }}</h2>
          <p>{{ t('home.heroEmptyDesc') }}</p>
          <RouterLink to="/yingqin/albums" class="yq-btn yq-btn--primary">{{ t('home.heroEmptyCta') }}</RouterLink>
        </div>
      </section>

      <!-- 往年今日：真实照片，无匹配整段不显示 -->
      <section v-if="onThisDay.length" id="on-this-day" class="yq-section">
        <div class="yq-section__head"><h2>{{ t('muse.onThisDayTitle') }}</h2></div>
        <div class="yq-row-scroll">
          <button v-for="entry in onThisDay" :key="`${entry.photo.albumId}-${entry.photo.id}`"
            type="button" class="yq-tile" @click="openViewer(onThisDay.map((e) => e.photo), entry.photo)">
            <MediaImage :src="entry.photo.media?.url || ''" :filename="entry.photo.media?.filename || ''"
              :alt="entry.photo.media?.originalName || entry.photo.albumName || ''" />
            <span class="yq-tile__label">{{ t('muse.onThisDayYearsAgo', { years: entry.yearsAgo }) }}</span>
          </button>
        </div>
      </section>

      <!-- 最近上传 -->
      <section class="yq-section">
        <div class="yq-section__head">
          <h2>{{ t('home.recentTitle') }}</h2>
          <RouterLink v-if="recent.length" to="/yingqin/albums" class="yq-link">{{ t('common.viewAll') }}</RouterLink>
        </div>
        <div v-if="recent.length" class="yq-grid yq-grid--photos">
          <button v-for="photo in recent" :key="`${photo.albumId}-${photo.id}`" type="button"
            class="yq-photo" @click="openViewer(recent, photo)">
            <MediaImage :src="photo.media?.url || ''" :filename="photo.media?.filename || ''"
              :alt="photo.media?.originalName || photo.albumName || ''" />
            <span class="yq-photo__caption">
              <strong>{{ photo.uploadedBy?.displayName || t('common.unknown') }}</strong>
              <small>{{ photo.albumName || '' }}</small>
            </span>
          </button>
        </div>
        <EmptyState v-else :title="t('home.recentEmpty')" :desc="t('home.recentEmptyDesc')" />
      </section>

      <!-- 共享相册 -->
      <section class="yq-section">
        <div class="yq-section__head">
          <h2>{{ t('home.albumsTitle') }}</h2>
          <RouterLink v-if="albumsPreview.length" to="/yingqin/albums" class="yq-link">{{ t('home.albumsManage') }}</RouterLink>
        </div>
        <div v-if="albumsPreview.length" class="yq-grid yq-grid--albums">
          <RouterLink v-for="a in albumsPreview" :key="a.id" class="yq-card" :to="`/yingqin/albums/${a.id}`">
            <MediaImage class="yq-card__cover" :src="a.cover?.url || ''" :filename="a.cover?.filename || ''" :alt="a.name" />
            <strong>{{ a.name }}</strong>
            <small>{{ t('albums.cardPhotoCount', { count: a.itemCount || 0 }) }}</small>
          </RouterLink>
        </div>
        <EmptyState v-else :title="t('home.albumsEmpty')" :desc="t('home.albumsEmptyDesc')" />
      </section>

      <!-- 成员 / 重要日子 / AI 规划 -->
      <section class="yq-bottom">
        <div class="yq-col">
          <div class="yq-section__head">
            <h2>{{ t('home.membersTitle') }}</h2>
            <RouterLink to="/about" class="yq-link">{{ t('home.membersManage') }}</RouterLink>
          </div>
          <ul v-if="membersPreview.length" class="yq-members">
            <li v-for="m in membersPreview" :key="m.userId">
              <span class="yq-member-avatar">{{ initials(m.displayName || m.username) }}</span>
              <span class="yq-member-text">
                <strong>{{ m.displayName || m.username }}<em v-if="Number(m.userId) === Number(currentUserId)">{{ t('members.you') }}</em></strong>
                <small>{{ m.role === 'owner' ? t('role.owner') : t('role.member') }}</small>
              </span>
            </li>
          </ul>
          <p v-else class="yq-muted">{{ t('home.membersEmpty') }}</p>
        </div>
        <div class="yq-col">
          <div class="yq-section__head">
            <h2>{{ t('home.datesTitle') }}</h2>
            <RouterLink to="/capsule" class="yq-link">{{ t('common.viewAll') }}</RouterLink>
          </div>
          <ul v-if="dates.length" class="yq-dates">
            <li v-for="c in dates" :key="c.id">
              <strong>{{ c.title }}</strong>
              <small>{{ formatDate(c.unlock_date) }}</small>
            </li>
          </ul>
          <p v-else class="yq-muted">{{ t('home.datesEmpty') }}</p>
        </div>
        <div class="yq-col yq-ai-planned" aria-disabled="true">
          <div class="yq-section__head"><h2>{{ t('muse.aiTitle') }}</h2><em>{{ t('muse.aiSoon') }}</em></div>
          <p class="yq-muted">{{ t('muse.aiDesc') }}</p>
        </div>
      </section>
    </template>

    <PhotoViewer :open="viewer.open" :items="viewer.items" :start-index="viewer.index"
      @close="viewer.open = false" />
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import Icon from '../components/Icon.vue'
import MediaImage from '../components/MediaImage.vue'
import EmptyState from '../components/EmptyState.vue'
import LoadingState from '../components/LoadingState.vue'
import ErrorState from '../components/ErrorState.vue'
import PhotoViewer from '../album/PhotoViewer.vue'
import { albumState, loadAlbums, loadAllPhotos } from '../album/albumStore.js'
import { onThisDayPhotos, openViewerSnapshot } from '../album/albumView.js'
import { greetingKey, initials, pickHero, contextualShortcuts, upcomingCapsules } from '../shell/nav.js'
import { theme } from '../theme.js'
import { t } from '../i18n/index.js'
import storage from '@/utils/storage'
import { familyAPI, dataAPI } from '@/utils/api'

const loading = ref(true)
const error = ref('')
const family = ref(null)
const capsules = ref([])
const viewer = reactive({ open: false, items: [], index: 0 })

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
const recent = computed(() => albumState.allPhotos.slice(0, 12))
const onThisDay = computed(() => onThisDayPhotos(albumState.allPhotos).slice(0, 8))
const albumsPreview = computed(() => albumState.albums.slice(0, 4))
const dates = computed(() => upcomingCapsules(capsules.value))
const shortcuts = computed(() => contextualShortcuts({
  albumsTotal: albumState.albumsTotal,
  photosTotal: albumState.allPhotosTotal,
  onThisDayCount: onThisDay.value.length,
  membersCount: members.value.length
}))

function formatDate(value) {
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString()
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
    // 胶囊为次要信息：失败只隐藏重要日子，不阻断首页
    try {
      const res = await dataAPI.getAll()
      capsules.value = res?.success && Array.isArray(res.data?.time_capsules) ? res.data.time_capsules : []
    } catch { capsules.value = [] }
  } catch (e) {
    error.value = e?.message || 'load-failed'
  } finally { loading.value = false }
}
onMounted(reload)
</script>

<style scoped>
.yq-home{max-width:var(--content-max);margin:0 auto;padding:28px 32px 48px;min-height:100%}
.yq-greet{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;flex-wrap:wrap;margin-bottom:24px}
.yq-greet h1{font-size:var(--fs-h1);line-height:1.25;margin:0;overflow-wrap:anywhere}
.yq-greet p{margin:6px 0 0;color:var(--c-ink-2)}
.yq-quick{display:flex;gap:8px;flex-wrap:wrap}
.yq-btn{min-height:44px;border:1px solid var(--c-line-strong);border-radius:var(--r-btn);
  background:var(--c-surface);color:var(--c-ink);padding:8px 16px;cursor:pointer;text-decoration:none;
  display:inline-flex;align-items:center;gap:7px}
.yq-btn--primary{background:var(--c-burgundy-800);border-color:var(--c-burgundy-800);color:#FAF7F3}
.yq-hero{border-radius:var(--r-lg);overflow:hidden;margin-bottom:8px}
.yq-hero__media{position:relative;display:block;aspect-ratio:16/6.6;max-height:460px;background:var(--c-burgundy-950)}
.yq-hero__media :deep(.media-img){position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.yq-hero__scrim{position:absolute;inset:0;background:linear-gradient(to top,rgba(18,10,12,.78),rgba(18,10,12,0) 70%)}
.yq-hero__overlay{position:absolute;inset:auto 0 0 0;display:flex;flex-direction:column;gap:6px;
  padding:28px 34px;color:#FAF7F3}
.yq-hero__overlay small{letter-spacing:.16em;text-transform:uppercase;color:rgba(250,247,243,.78)}
.yq-hero__overlay strong{font-size:clamp(24px,2.4vw,34px);overflow-wrap:anywhere}
.yq-hero__empty{display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center;
  padding:64px 24px;background:var(--c-burgundy-50);border:1px dashed var(--c-burgundy-100);border-radius:var(--r-lg)}
.yq-hero__empty h2{margin:0;font-size:var(--fs-h2)}
.yq-hero__empty p{margin:0;color:var(--c-ink-2)}
.yq-section{margin-top:36px}
.yq-section__head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}
.yq-section__head h2{margin:0;font-size:var(--fs-h2)}
.yq-section__head em{font-style:normal;color:var(--c-gold);font-size:var(--fs-aux)}
.yq-link{color:var(--c-burgundy-700);text-decoration:none;min-height:44px;display:inline-flex;align-items:center}
.yq-row-scroll{display:flex;gap:12px;overflow-x:auto;padding-bottom:6px;-webkit-overflow-scrolling:touch}
.yq-tile{position:relative;flex:none;width:180px;aspect-ratio:4/3;border:0;padding:0;cursor:pointer;
  border-radius:var(--r-photo);overflow:hidden;background:var(--c-field)}
.yq-tile :deep(.media-img){width:100%;height:100%;object-fit:cover}
.yq-tile__label{position:absolute;left:10px;bottom:10px;padding:3px 9px;border-radius:999px;
  background:rgba(18,10,12,.62);color:#FAF7F3;font-size:12px}
.yq-grid{display:grid;gap:18px}
.yq-grid--photos{grid-template-columns:repeat(auto-fill,minmax(170px,1fr))}
.yq-grid--albums{grid-template-columns:repeat(auto-fill,minmax(240px,1fr))}
.yq-photo{position:relative;border:0;padding:0;background:var(--c-field);cursor:pointer;aspect-ratio:1;
  border-radius:var(--r-photo);overflow:hidden;text-align:left}
.yq-photo :deep(.media-img){width:100%;height:100%;object-fit:cover}
.yq-photo__caption{position:absolute;inset:auto 0 0 0;display:flex;flex-direction:column;padding:22px 12px 10px;
  background:linear-gradient(to top,rgba(18,10,12,.66),transparent);color:#FAF7F3;font-size:13px}
.yq-photo__caption strong,.yq-photo__caption small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.yq-card{display:flex;flex-direction:column;gap:6px;text-decoration:none;color:var(--c-ink);
  background:var(--c-surface);border:1px solid var(--c-line);border-radius:var(--r-card);padding:12px}
.yq-card strong{overflow-wrap:anywhere}
.yq-card small{color:var(--c-ink-3)}
.yq-card__cover{aspect-ratio:4/3;border-radius:var(--r-photo);overflow:hidden}
.yq-bottom{display:grid;grid-template-columns:repeat(3,1fr);gap:28px;margin-top:40px}
.yq-members,.yq-dates{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:12px}
.yq-members li{display:flex;align-items:center;gap:12px;min-height:44px}
.yq-member-avatar{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;flex:none;
  border-radius:50%;background:var(--c-burgundy-100);color:var(--c-burgundy-800);font-weight:var(--fw-semibold)}
.yq-member-text{display:flex;flex-direction:column;min-width:0}
.yq-member-text strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.yq-member-text em{font-style:normal;margin-left:6px;color:var(--c-gold);font-size:12px}
.yq-member-text small,.yq-dates small{color:var(--c-ink-3)}
.yq-dates li{display:flex;flex-direction:column;gap:2px}
.yq-dates strong{overflow-wrap:anywhere}
.yq-muted{color:var(--c-ink-3);margin:0}
@media (max-width:1023px){
  .yq-home{padding:20px 16px calc(32px + env(safe-area-inset-bottom))}
  .yq-hero__media{aspect-ratio:4/3}
  .yq-hero__overlay{padding:20px}
  .yq-grid--albums{grid-template-columns:repeat(2,1fr);gap:12px}
  .yq-grid--photos{grid-template-columns:repeat(3,1fr);gap:6px}
  .yq-photo__caption{display:none}
  .yq-bottom{grid-template-columns:1fr;gap:32px}
  .yq-quick{width:100%}
  .yq-quick .yq-btn{flex:1;justify-content:center}
}
</style>
