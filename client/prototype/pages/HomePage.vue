<template>
  <!-- R51.1：桌面端（>=1024px）使用从 Muse 原始源码移植的首页；移动端首页在后续页面移植前保持现状 -->
  <MuseDesktopHome v-if="isDesktop" />
  <div v-else class="page home">
    <!-- 第一层：问候语 + 家庭名称 + 快捷操作 -->
    <section class="home-greet">
      <div class="home-greet__text">
        <h1 class="home-greet__title">{{ greetingLine }}</h1>
        <p class="home-greet__sub">{{ $t('home.subtitle', { family: familyName, count: memberCount }) }}</p>
      </div>
      <div class="home-quick">
        <button type="button" class="btn btn--secondary" @click="state.inviteOpen = true">
          <Icon name="users" :size="17" />
          <span>{{ $t('home.quickInvite') }}</span>
        </button>
        <button type="button" class="btn btn--secondary" @click="newAlbumOpen = true">
          <Icon name="plus" :size="17" />
          <span>{{ $t('home.quickNewAlbum') }}</span>
        </button>
        <button type="button" class="btn btn--primary" @click="openUploadPanel()">
          <Icon name="upload" :size="17" />
          <span>{{ $t('home.quickUpload') }}</span>
        </button>
      </div>
    </section>

    <!-- 第二层：大尺寸家庭照片展示 -->
    <section class="home-hero" :aria-label="$t('home.heroKicker')">
      <router-link v-if="hero" :to="`/albums/${hero.album.id}`" class="home-hero__media">
        <MediaImage :src="hero.src" :filename="hero.filename" :alt="hero.album.name" loading="eager" />
        <span class="home-hero__scrim" aria-hidden="true"></span>
        <div class="home-hero__overlay">
          <span class="home-hero__kicker">{{ $t('home.heroKicker') }}</span>
          <h2 class="home-hero__title">{{ hero.album.name }}</h2>
          <p class="home-hero__meta">
            {{ $t('home.heroPhotoCount', { count: hero.album.itemCount }) }}
            <span aria-hidden="true">·</span>
            {{ $t('albums.cardUpdated', { date: formatRelative(hero.album.updatedAt) }) }}
          </p>
          <span class="home-hero__cta">
            {{ $t('home.heroOpenAlbum') }}
            <Icon name="chevronRight" :size="15" />
          </span>
        </div>
      </router-link>

      <div v-else class="home-hero__empty">
        <span class="empty__icon"><Icon name="photos" :size="24" /></span>
        <h2 class="home-hero__empty-title">{{ $t('home.heroEmptyTitle') }}</h2>
        <p class="home-hero__empty-desc">{{ $t('home.heroEmptyDesc') }}</p>
        <button type="button" class="btn btn--primary" @click="openUploadPanel()">
          <Icon name="upload" :size="17" />
          <span>{{ $t('home.heroEmptyCta') }}</span>
        </button>
      </div>
    </section>

    <!-- 往年今日：真实已加载照片，无匹配不展示假数据 -->
    <section v-if="onThisDay.length" class="home-section home-onthisday">
      <div class="section-head">
        <h2 class="section-title">{{ $t('muse.onThisDayTitle') }}</h2>
      </div>
      <div class="onthisday-row">
        <button
          v-for="entry in onThisDay"
          :key="`${entry.photo.albumId}-${entry.photo.id}`"
          type="button"
          class="onthisday-tile"
          @click="openOnThisDay(entry.photo)"
        >
          <MediaImage :src="entry.photo.media?.url" :filename="entry.photo.media?.filename" :alt="entry.photo.media?.originalName || entry.photo.albumName" loading="lazy" />
          <span class="onthisday-tile__label">{{ $t('muse.onThisDayYearsAgo', { years: entry.yearsAgo }) }}</span>
        </button>
      </div>
    </section>

    <!-- 第三层：最近上传的照片 -->
    <section class="home-section">
      <div class="section-head">
        <h2 class="section-title">{{ $t('home.recentTitle') }}</h2>
        <router-link v-if="recent.length" to="/albums?tab=all" class="link-btn">
          <span>{{ $t('common.viewAll') }}</span>
          <Icon name="chevronRight" :size="14" />
        </router-link>
      </div>
      <div v-if="recent.length" class="recent-grid">
        <button
          v-for="(photo, i) in recent"
          :key="`${photo.albumId}-${photo.id}`"
          type="button"
          class="recent-tile"
          @click="openViewer(i)"
        >
          <MediaImage :src="photo.media?.url" :filename="photo.media?.filename" :alt="photo.media?.originalName || photo.albumName" loading="lazy" />
          <span class="recent-tile__caption">
            <strong>{{ photo.uploadedBy?.displayName || $t('common.unknown') }}</strong>
            <small>{{ formatRelative(photo.addedAt) }}</small>
          </span>
        </button>
      </div>
      <div v-else class="empty home-empty">
        <span class="empty__icon"><Icon name="upload" :size="22" /></span>
        <h3 class="empty__title">{{ $t('home.recentEmpty') }}</h3>
        <p class="empty__desc">{{ $t('home.recentEmptyDesc') }}</p>
      </div>
    </section>

    <!-- 第三层（续）：近期共享相册 -->
    <section class="home-section">
      <div class="section-head">
        <h2 class="section-title">{{ $t('home.albumsTitle') }}</h2>
        <router-link v-if="albumsPreview.length" to="/albums" class="link-btn">
          <span>{{ $t('home.albumsManage') }}</span>
          <Icon name="chevronRight" :size="14" />
        </router-link>
      </div>
      <div v-if="albumsPreview.length" class="album-grid">
        <AlbumCard v-for="album in albumsPreview" :key="album.id" :album="album" />
      </div>
      <div v-else class="empty home-empty">
        <span class="empty__icon"><Icon name="photos" :size="22" /></span>
        <h3 class="empty__title">{{ $t('home.albumsEmpty') }}</h3>
        <p class="empty__desc">{{ $t('home.albumsEmptyDesc') }}</p>
        <button type="button" class="btn btn--primary btn--sm empty__action" @click="newAlbumOpen = true">
          <Icon name="plus" :size="15" />
          <span>{{ $t('albums.newAlbum') }}</span>
        </button>
      </div>
    </section>

    <!-- 第四层：家庭成员 / 家庭动态 / 重要日期 -->
    <section class="home-bottom">
      <div class="home-bottom__grid">
        <div class="home-col">
          <div class="section-head">
            <h2 class="section-title">{{ $t('home.membersTitle') }}</h2>
            <router-link to="/members" class="link-btn">
              <span>{{ $t('home.membersManage') }}</span>
              <Icon name="chevronRight" :size="14" />
            </router-link>
          </div>
          <ul v-if="membersPreview.length" class="member-list">
            <li v-for="member in membersPreview" :key="member.userId" class="member-row">
              <span class="avatar avatar--md">{{ initials(member.displayName || member.username) }}</span>
              <span class="member-row__text">
                <strong>
                  {{ member.displayName || member.username }}
                  <em v-if="Number(member.userId) === Number(state.user?.id)">{{ $t('members.you') }}</em>
                </strong>
                <small>{{ member.role === 'owner' ? $t('role.owner') : $t('role.member') }}</small>
              </span>
            </li>
          </ul>
          <p v-else class="aux muted">{{ $t('home.membersEmpty') }}</p>
        </div>

        <div class="home-col">
          <div class="section-head">
            <h2 class="section-title">{{ $t('home.activityTitle') }}</h2>
          </div>
          <ul v-if="activity.length" class="activity-list">
            <li v-for="item in activity" :key="item.key" class="activity-row">
              <span class="activity-dot" aria-hidden="true"></span>
              <div class="activity-row__text">
                <p>{{ item.text }}</p>
                <time>{{ formatRelative(item.at) }}</time>
              </div>
            </li>
          </ul>
          <p v-else class="aux muted">{{ $t('home.activityEmpty') }}</p>
        </div>

        <div class="home-col">
          <div class="section-head">
            <h2 class="section-title">{{ $t('home.datesTitle') }}</h2>
            <router-link to="/capsule" class="link-btn">
              <span>{{ $t('common.viewAll') }}</span>
              <Icon name="chevronRight" :size="14" />
            </router-link>
          </div>
          <ul v-if="dates.length" class="date-list">
            <li v-for="item in dates" :key="item.id" class="date-row">
              <span class="date-badge">
                <b>{{ dayOf(item.unlock_date) }}</b>
                <small>{{ monthOf(item.unlock_date) }}</small>
              </span>
              <span class="date-row__text">
                <strong>{{ item.title }}</strong>
                <small>{{ whenText(item) }}</small>
              </span>
            </li>
          </ul>
          <p v-else class="aux muted">{{ $t('home.datesEmpty') }}</p>
        </div>
      </div>
    </section>

    <AlbumFormModal :open="newAlbumOpen" @close="newAlbumOpen = false" @saved="onAlbumCreated" />

    <PhotoViewer
      :open="viewerOpen"
      :items="viewerItems"
      :index="viewerIndex"
      :album-title="viewerTitle"
      @update:index="viewerIndex = $event"
      @close="viewerOpen = false"
      @open-album="onViewerOpenAlbum"
    />
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import MuseDesktopHome from '../muse/MuseDesktopHome.vue'
import Icon from '../components/Icon.vue'
import MediaImage from '../components/MediaImage.vue'
import AlbumCard from '../components/AlbumCard.vue'
import AlbumFormModal from '../components/AlbumFormModal.vue'
import PhotoViewer from '../components/PhotoViewer.vue'
import { state, memberCount, openUploadPanel } from '../lib/store.js'
import { onThisDayPhotos, openViewerSnapshot } from '../lib/albumView.js'
import { daysUntil, formatDate, formatRelative, initials } from '../lib/format.js'
import { intlLocale, t } from '../i18n/index.js'

const router = useRouter()

/* 桌面视口（>=1024px）渲染 Muse 源码移植首页；移动端保持现有页面 */
const isDesktop = ref(typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches)
let desktopMq = null
function onDesktopChange(event) {
  isDesktop.value = event.matches
}
onMounted(() => {
  if (typeof window === 'undefined' || !window.matchMedia) return
  desktopMq = window.matchMedia('(min-width: 1024px)')
  isDesktop.value = desktopMq.matches
  if (desktopMq.addEventListener) desktopMq.addEventListener('change', onDesktopChange)
  else if (desktopMq.addListener) desktopMq.addListener(onDesktopChange)
})
onUnmounted(() => {
  if (!desktopMq) return
  if (desktopMq.removeEventListener) desktopMq.removeEventListener('change', onDesktopChange)
  else if (desktopMq.removeListener) desktopMq.removeListener(onDesktopChange)
})

const newAlbumOpen = ref(false)
const viewerOpen = ref(false)
const viewerIndex = ref(0)
const viewerItems = ref([])

const userName = computed(() => state.user?.displayName || state.user?.username || '')
const familyName = computed(() => state.family?.name || t('settings.family'))

const greetingLine = computed(() => {
  const hour = new Date().getHours()
  const greeting = hour < 12 ? t('home.greetingMorning') : hour < 18 ? t('home.greetingAfternoon') : t('home.greetingEvening')
  if (!userName.value) return greeting
  return t('home.greetingWithName', { greeting, name: userName.value })
})

const hero = computed(() => {
  const album = state.albums.find((item) => item.cover?.url)
    || state.albums.find((item) => state.allPhotos.some((photo) => Number(photo.albumId) === Number(item.id)))
  if (!album) return null
  if (album.cover?.url) return { album, src: album.cover.url, filename: album.cover.filename }
  const first = state.allPhotos.find((photo) => Number(photo.albumId) === Number(album.id))
  if (!first) return null
  return { album, src: first.media?.url || '', filename: first.media?.filename || '' }
})

const recent = computed(() => state.allPhotos.slice(0, 12))
const onThisDay = computed(() => onThisDayPhotos(state.allPhotos).slice(0, 8))
const albumsPreview = computed(() => state.albums.slice(0, 4))
const membersPreview = computed(() => (state.family?.members || []).slice(0, 5))

const activity = computed(() => {
  const list = []
  for (const album of state.albums) {
    if (!album.createdAt) continue
    list.push({
      key: `created-${album.id}`,
      at: album.createdAt,
      text: t('home.activityAlbumCreated', {
        name: album.createdBy?.displayName || t('common.unknown'),
        album: album.name
      })
    })
  }
  const seenAlbum = new Set()
  for (const photo of state.allPhotos) {
    if (seenAlbum.has(photo.albumId)) continue
    seenAlbum.add(photo.albumId)
    list.push({
      key: `photo-${photo.albumId}`,
      at: photo.addedAt,
      text: t('home.activityPhotoAdded', {
        name: photo.uploadedBy?.displayName || t('common.unknown'),
        album: photo.albumName || ''
      })
    })
  }
  return list
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 5)
})

const dates = computed(() => {
  const list = Array.isArray(state.familyData.time_capsules) ? state.familyData.time_capsules : []
  return list
    .filter((capsule) => !capsule.is_unlocked && capsule.unlock_date)
    .map((capsule) => ({ ...capsule, ts: new Date(capsule.unlock_date).getTime() }))
    .filter((capsule) => Number.isFinite(capsule.ts))
    .sort((a, b) => a.ts - b.ts)
    .slice(0, 3)
})

function dayOf(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : String(date.getDate()).padStart(2, '0')
}

function monthOf(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  try {
    return new Intl.DateTimeFormat(intlLocale(), { month: 'short' }).format(date)
  } catch {
    return ''
  }
}

function whenText(capsule) {
  const days = daysUntil(capsule.unlock_date)
  if (days === null) return formatDate(capsule.unlock_date)
  if (days <= 0) return `${formatDate(capsule.unlock_date)} · ${t('home.datesToday')}`
  return `${formatDate(capsule.unlock_date)} · ${t('home.datesDaysLeft', { days })}`
}

const viewerTitle = computed(() => {
  const photo = viewerItems.value[viewerIndex.value]
  return photo?.albumName || familyName.value
})

function openViewer(index) {
  const snapshot = openViewerSnapshot(recent.value, recent.value[index])
  if (!snapshot) return
  viewerItems.value = snapshot.items
  viewerIndex.value = snapshot.index
  viewerOpen.value = true
}

function openOnThisDay(photo) {
  const snapshot = openViewerSnapshot(onThisDay.value.map((e) => e.photo), photo)
  if (!snapshot) return
  viewerItems.value = snapshot.items
  viewerIndex.value = snapshot.index
  viewerOpen.value = true
}

function onViewerOpenAlbum(photo) {
  viewerOpen.value = false
  if (photo?.albumId) router.push(`/albums/${photo.albumId}`)
}

function onAlbumCreated(album) {
  newAlbumOpen.value = false
  if (album?.id) router.push(`/albums/${album.id}`)
}
</script>

<style scoped>
/* ------------------------------ 问候与快捷操作 ------------------------------ */

.home-greet {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px;
  flex-wrap: wrap;
  margin-bottom: 24px;
}

.home-greet__title {
  font-size: var(--fs-h1);
  line-height: 1.25;
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
}

.home-greet__sub {
  margin-top: 6px;
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
}

.home-quick {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* ------------------------------ Hero ------------------------------ */

.home-hero {
  border-radius: var(--r-lg);
  overflow: hidden;
}

.home-hero__media {
  position: relative;
  display: block;
  aspect-ratio: 16 / 6.6;
  max-height: 460px;
  width: 100%;
  background: var(--c-burgundy-950);
  overflow: hidden;
}

.home-hero__media :deep(.media-img) {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 18%;
  transition: transform 700ms var(--ease);
}

.home-hero__media:hover :deep(.media-img) {
  transform: scale(1.025);
}

.home-hero__scrim {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    to top,
    rgba(18, 10, 12, 0.78) 0%,
    rgba(18, 10, 12, 0.42) 34%,
    rgba(18, 10, 12, 0.08) 62%,
    rgba(18, 10, 12, 0) 82%
  );
}

.home-hero__overlay {
  position: absolute;
  inset: auto 0 0 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: 30px 36px 28px;
  color: #FAF7F3;
}

.home-hero__kicker {
  font-size: 12px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: rgba(250, 247, 243, 0.78);
}

.home-hero__title {
  font-size: clamp(24px, 2.4vw, 34px);
  line-height: 1.2;
  font-weight: var(--fw-semibold);
  letter-spacing: -0.02em;
  max-width: 28ch;
}

.home-hero__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 13px;
  color: rgba(250, 247, 243, 0.82);
}

.home-hero__cta {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 8px;
  padding: 7px 12px 7px 14px;
  border-radius: 9px;
  background: rgba(250, 247, 243, 0.14);
  border: 1px solid rgba(250, 247, 243, 0.22);
  font-size: 13px;
  font-weight: var(--fw-medium);
  color: #fff;
  backdrop-filter: blur(6px);
  transition: background-color var(--dur-1) var(--ease);
}

.home-hero__media:hover .home-hero__cta {
  background: rgba(250, 247, 243, 0.24);
}

.home-hero__empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 8px;
  padding: 72px 24px;
  border-radius: var(--r-lg);
  background: var(--c-burgundy-50);
  border: 1px dashed var(--c-burgundy-100);
}

.home-hero__empty-title {
  font-size: var(--fs-h2);
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
}

.home-hero__empty-desc {
  max-width: 40ch;
  color: var(--c-ink-2);
  font-size: 14px;
  margin-bottom: 8px;
}

/* ------------------------------ Sections ------------------------------ */

.home-section {
  margin-top: 40px;
}

.home-empty {
  padding: 40px 24px;
}

.recent-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 12px;
}

.recent-tile {
  position: relative;
  aspect-ratio: 1 / 1;
  border-radius: var(--r-card);
  overflow: hidden;
  background: var(--c-bg-sunken);
  isolation: isolate;
}

.recent-tile :deep(.media-img) {
  transition: transform 420ms var(--ease);
}

.recent-tile:hover :deep(.media-img) {
  transform: scale(1.04);
}

.recent-tile__caption {
  position: absolute;
  inset: auto 0 0 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 22px 10px 9px;
  text-align: left;
  color: #FAF7F3;
  font-size: 12px;
  line-height: 1.35;
  background: linear-gradient(to top, rgba(18, 10, 12, 0.72), rgba(18, 10, 12, 0));
  opacity: 0;
  transition: opacity var(--dur-2) var(--ease);
}

.recent-tile:hover .recent-tile__caption,
.recent-tile:focus-visible .recent-tile__caption {
  opacity: 1;
}

.recent-tile__caption strong {
  font-weight: var(--fw-medium);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.recent-tile__caption small {
  color: rgba(250, 247, 243, 0.72);
}

.album-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(216px, 1fr));
  gap: 22px 16px;
}

/* ------------------------------ Bottom columns ------------------------------ */

.home-bottom {
  margin-top: 44px;
  padding-top: 32px;
  border-top: 1px solid var(--c-line);
}

.home-bottom__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
  gap: 32px 44px;
}

.home-col {
  min-width: 0;
}

.member-list,
.activity-list,
.date-list {
  display: flex;
  flex-direction: column;
}

.member-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 0;
}

.member-row + .member-row {
  border-top: 1px solid var(--c-line);
}

.member-row__text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.4;
}

.member-row__text strong {
  font-size: 14px;
  font-weight: var(--fw-medium);
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.member-row__text em {
  font-style: normal;
  font-size: 11px;
  font-weight: var(--fw-regular);
  color: var(--c-burgundy-700);
  background: var(--c-burgundy-50);
  border-radius: 4px;
  padding: 1px 5px;
  flex: none;
}

.member-row__text small {
  font-size: 12px;
  color: var(--c-ink-3);
}

.activity-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 10px 0;
}

.activity-row + .activity-row {
  border-top: 1px solid var(--c-line);
}

.activity-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--c-burgundy-700);
  margin-top: 7px;
  flex: none;
}

.activity-row__text p {
  font-size: 14px;
  line-height: 1.55;
  color: var(--c-ink);
}

.activity-row__text time {
  display: block;
  margin-top: 1px;
  font-size: 12px;
  color: var(--c-ink-3);
}

.date-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 0;
}

.date-row + .date-row {
  border-top: 1px solid var(--c-line);
}

.date-badge {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 46px;
  border-radius: 10px;
  background: var(--c-burgundy-50);
  border: 1px solid var(--c-burgundy-100);
  color: var(--c-burgundy-800);
  line-height: 1.1;
  flex: none;
}

.date-badge b {
  font-size: 16px;
  font-weight: var(--fw-semibold);
}

.date-badge small {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--c-burgundy-700);
}

.date-row__text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.45;
}

.date-row__text strong {
  font-size: 14px;
  font-weight: var(--fw-medium);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.date-row__text small {
  font-size: 12px;
  color: var(--c-ink-3);
}

/* ------------------------------ Mobile ------------------------------ */

@media (max-width: 1023px) {
  .home-greet {
    align-items: flex-start;
    flex-direction: column;
    gap: 16px;
    margin-bottom: 18px;
  }

  .home-quick {
    width: 100%;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  .home-quick .btn {
    padding: 0 8px;
    min-height: 44px;
    font-size: 13px;
    gap: 6px;
  }

  .home-hero__media {
    aspect-ratio: 4 / 4.4;
    max-height: 440px;
  }

  .home-hero__overlay {
    padding: 20px 18px 18px;
  }

  .home-hero__title {
    font-size: 24px;
  }

  .home-hero__empty {
    padding: 44px 20px;
  }

  .home-section {
    margin-top: 30px;
  }

  .recent-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }

  .recent-tile {
    border-radius: 10px;
    aspect-ratio: 1 / 1;
  }

  .recent-tile__caption {
    display: none;
  }

  .album-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 18px 12px;
  }

  .home-bottom {
    margin-top: 32px;
    padding-top: 24px;
  }

  .home-bottom__grid {
    gap: 28px;
  }
}

/* M03 手机首页：往年今日横滑 + 长英文快捷按钮不溢出 */
.onthisday-row { display: flex; gap: 10px; overflow-x: auto; padding-bottom: 4px; scroll-snap-type: x mandatory; -webkit-overflow-scrolling: touch; }
.onthisday-tile { position: relative; flex: 0 0 132px; aspect-ratio: 3 / 4; border-radius: var(--r-photo); overflow: hidden; background: var(--c-bg-sunken); scroll-snap-align: start; }
.onthisday-tile__label { position: absolute; left: 8px; bottom: 8px; padding: 3px 9px; border-radius: 999px; background: rgba(20,12,14,.55); color: #FAF7F3; font-size: 11.5px; font-weight: var(--fw-medium); }
@media (max-width: 767px) {
  .home-quick .btn { white-space: normal; line-height: 1.25; text-align: center; }
  .home-greet__title { overflow-wrap: anywhere; }
  .onthisday-tile { flex-basis: 118px; }
}
@media (min-width: 768px) and (max-width: 1023px) {
  .recent-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .album-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
</style>
