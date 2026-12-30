<template>
  <div class="muse-home">
    <!-- 欢迎区域：Muse 原始结构（greet > div(h1+p) + .slogan-en） -->
    <div class="greet">
      <div>
        <h1>{{ greetingLine }}</h1>
        <p>{{ subtitleLine }}</p>
      </div>
      <div class="slogan-en">
        <b>{{ BRAND.brandTagline }}</b><br>{{ BRAND.brandTaglineZh }}
      </div>
    </div>

    <div class="home-grid">
      <div>
        <!-- 家庭封面：Muse 原始 figure.cover 结构；数据取自最近更新且设置封面的相册 -->
        <figure v-if="cover" class="cover">
          <MediaImage :src="cover.src" :filename="cover.filename" :alt="cover.alt" loading="eager" />
          <figcaption>
            <div>
              <b>{{ cover.title }}</b>
              <span>{{ cover.subtitle }}</span>
            </div>
            <router-link class="edit" :to="`/albums/${cover.albumId}`">{{ $t('muse.coverChange') }}</router-link>
          </figcaption>
        </figure>
        <figure v-else class="cover cover--empty">
          <figcaption>
            <div>
              <b>{{ $t('home.heroEmptyTitle') }}</b>
              <span>{{ $t('home.heroEmptyDesc') }}</span>
            </div>
            <button class="edit" type="button" @click="openUploadPanel()">{{ $t('home.heroEmptyCta') }}</button>
          </figcaption>
        </figure>

        <!-- 最近上传 -->
        <div class="sec">
          <div class="sec-head">
            <h2>{{ $t('home.recentTitle') }}</h2>
            <span>{{ $t('muse.recentSub') }}</span>
            <router-link to="/albums?tab=all">
              {{ $t('common.viewAll') }}<svg class="ic"><use href="#i-chev" /></svg>
            </router-link>
          </div>
          <div v-if="recent.length" class="photo-row">
            <div
              v-for="(photo, index) in recent"
              :key="photoKey(photo)"
              class="ph"
              role="button"
              tabindex="0"
              @click="openRecent(index)"
              @keydown.enter.prevent="openRecent(index)"
            >
              <MediaImage
                :src="photo.media?.url"
                :filename="photo.media?.filename"
                :alt="photoAlt(photo)"
                loading="lazy"
              />
              <div class="cap">{{ photo.albumName }} · {{ formatRelative(photo.addedAt) }}</div>
            </div>
          </div>
          <p v-else class="rail-empty">{{ $t('home.recentEmpty') }}</p>
        </div>

        <!-- 共享相册 -->
        <div class="sec">
          <div class="sec-head">
            <h2>{{ $t('home.albumsTitle') }}</h2>
            <span>{{ $t('muse.albumsSub') }}</span>
            <router-link to="/albums">
              {{ $t('muse.enterAlbums') }}<svg class="ic"><use href="#i-chev" /></svg>
            </router-link>
          </div>
          <div v-if="albumsPreview.length" class="album-row">
            <div
              v-for="album in albumsPreview"
              :key="album.id"
              class="album"
              role="link"
              tabindex="0"
              @click="goAlbum(album)"
              @keydown.enter.prevent="goAlbum(album)"
            >
              <div class="ph">
                <MediaImage
                  v-if="albumCover(album)"
                  :src="albumCover(album).src"
                  :filename="albumCover(album).filename"
                  :alt="album.name"
                  loading="lazy"
                />
              </div>
              <b>{{ album.name }}</b>
              <span>{{ $t('muse.albumMeta', { photos: album.itemCount ?? 0, members: memberCount }) }}</span>
            </div>
          </div>
          <p v-else class="rail-empty">{{ $t('home.albumsEmpty') }}</p>
        </div>
      </div>

      <!-- 右侧独立信息区域：Muse 原始 aside.rail 结构 -->
      <aside class="rail">
        <div class="block">
          <h3>
            <svg class="ic"><use href="#i-memory" /></svg>{{ $t('muse.onThisDayTitle') }}
          </h3>
          <div
            v-if="onThisDay"
            class="today"
            role="button"
            tabindex="0"
            @click="openOnThisDay"
            @keydown.enter.prevent="openOnThisDay"
          >
            <MediaImage
              :src="onThisDay.photo.media?.url"
              :filename="onThisDay.photo.media?.filename"
              :alt="photoAlt(onThisDay.photo)"
              loading="lazy"
            />
            <div>
              <b>{{ $t('muse.onThisDayYearsAgo', { years: onThisDay.years }) }}</b>
              <span>{{ formatDate(onThisDay.photo.capturedAt) }} · {{ onThisDay.photo.albumName }}</span>
            </div>
          </div>
          <p v-else class="rail-empty">{{ $t('muse.onThisDayEmpty') }}</p>
        </div>

        <div class="block">
          <h3>
            <svg class="ic"><use href="#i-heart" /></svg>{{ $t('muse.anniTitle') }}
          </h3>
          <template v-if="anniversaries.length">
            <div v-for="item in anniversaries" :key="item.id" class="anni">
              <div class="date">
                <div>
                  <b>{{ item.day }}</b>
                  <span>{{ item.month }}</span>
                </div>
              </div>
              <div>
                <b>{{ item.title }}</b>
                <span>{{ $t('muse.anniDays', { days: item.days }) }} · {{ $t('muse.anniKind') }}</span>
              </div>
            </div>
          </template>
          <p v-else class="rail-empty">{{ $t('muse.anniEmpty') }}</p>
        </div>

        <div class="block">
          <!-- 保留 Muse ai-card 结构与样式：AI 能力未实现，文案如实说明“后续规划”，不展示虚构生成内容 -->
          <div class="ai-card">
            <div class="ai-head">
              <svg class="ic"><use href="#i-spark" /></svg>{{ $t('muse.aiTitle') }}
              <span class="soon">{{ $t('muse.aiSoon') }}</span>
            </div>
            <p>{{ $t('muse.aiDesc') }}</p>
            <button type="button" @click="onAiPlanned">{{ $t('muse.aiButton') }}</button>
          </div>
        </div>
      </aside>
    </div>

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
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import MediaImage from '../components/MediaImage.vue'
import PhotoViewer from '../components/PhotoViewer.vue'
import BRAND from '../brand.js'
import { state, memberCount, openUploadPanel } from '../lib/store.js'
import { toast } from '../lib/toast.js'
import { daysUntil, formatDate, formatRelative } from '../lib/format.js'
import { intlLocale, t } from '../i18n/index.js'

const router = useRouter()

const viewerOpen = ref(false)
const viewerIndex = ref(0)
const viewerItems = ref([])

function localDayKey(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const greetingLine = computed(() => {
  const hour = new Date().getHours()
  const greeting = hour < 12 ? t('home.greetingMorning') : hour < 18 ? t('home.greetingAfternoon') : t('home.greetingEvening')
  const name = state.user?.displayName || state.user?.username || ''
  return name ? t('home.greetingWithName', { greeting, name }) : greeting
})

const subtitleLine = computed(() => {
  const date = formatDate(new Date(), { month: 'long', day: 'numeric', weekday: 'long' })
  const family = state.family?.name || ''
  const todayKey = localDayKey(new Date())
  const todayPhotos = state.allPhotos.filter((photo) => photo.addedAt && localDayKey(photo.addedAt) === todayKey)
  const latest = state.allPhotos[0]
  const uploader = latest?.uploadedBy?.displayName || latest?.uploadedBy?.username || ''
  if (todayPhotos.length && uploader) {
    return t('muse.subtitleNewPhotos', { date, family, count: todayPhotos.length, name: uploader })
  }
  return t('muse.subtitlePlain', { date, family, count: memberCount.value })
})

function photoInAlbum(album) {
  return state.allPhotos.find((photo) => {
    if (Number(photo.albumId) === Number(album.id)) return true
    return Array.isArray(photo.albums) && photo.albums.some((link) => Number(link.albumId) === Number(album.id))
  }) || null
}

function albumCover(album) {
  if (album?.cover?.url) return { src: album.cover.url, filename: album.cover.filename || '' }
  const fallback = photoInAlbum(album)
  if (fallback?.media?.url) return { src: fallback.media.url, filename: fallback.media.filename || '' }
  return null
}

/**
 * 家庭封面：现有数据模型没有独立的“家庭封面”实体，以最近更新且已设置封面的相册封面承载
 * （listAlbums 已按 updated_at DESC 排序，取首个有封面的相册）。
 */
const cover = computed(() => {
  const album = state.albums.find((item) => item.cover?.url)
  if (!album) return null
  return {
    albumId: album.id,
    src: album.cover.url,
    filename: album.cover.filename || '',
    alt: album.name,
    title: album.name,
    subtitle: `${t('muse.coverPrefix')} · ${t('albums.cardUpdated', { date: formatDate(album.updatedAt) })}`
  }
})

const coverAlbumId = computed(() => cover.value?.albumId ?? null)

const recent = computed(() => state.allPhotos.slice(0, 4))

const albumsPreview = computed(() =>
  state.albums.filter((album) => Number(album.id) !== Number(coverAlbumId.value)).slice(0, 4)
)

const onThisDay = computed(() => {
  const now = new Date()
  const md = `${now.getMonth() + 1}-${now.getDate()}`
  const matched = state.allPhotos
    .filter((photo) => {
      const date = photo.capturedAt ? new Date(photo.capturedAt) : null
      if (!date || Number.isNaN(date.getTime())) return false
      return date.getFullYear() < now.getFullYear() && `${date.getMonth() + 1}-${date.getDate()}` === md
    })
    .sort((a, b) => new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime())
  const photo = matched[0]
  if (!photo) return null
  return { photo, years: now.getFullYear() - new Date(photo.capturedAt).getFullYear() }
})

function monthShort(date) {
  try {
    return new Intl.DateTimeFormat(intlLocale(), { month: 'short' }).format(date)
  } catch {
    return `${date.getMonth() + 1}月`
  }
}

const anniversaries = computed(() => {
  const raw = Array.isArray(state.familyData.time_capsules) ? state.familyData.time_capsules : []
  return raw
    .filter((item) => item && !item.is_unlocked && item.unlock_date && (item.title || item.content))
    .map((item) => {
      const date = new Date(item.unlock_date)
      return {
        id: item.id ?? `${item.title || ''}-${item.unlock_date}`,
        title: item.title || item.content || '',
        date,
        days: daysUntil(item.unlock_date)
      }
    })
    .filter((item) => !Number.isNaN(item.date.getTime()) && item.days !== null && item.days >= 0)
    .sort((a, b) => a.date.getTime() - b.date.getTime())
    .slice(0, 2)
    .map((item) => ({
      ...item,
      day: String(item.date.getDate()),
      month: monthShort(item.date)
    }))
})

const viewerTitle = computed(() => {
  const photo = viewerItems.value[viewerIndex.value]
  return photo?.albumName || state.family?.name || ''
})

function photoKey(photo) {
  return `${photo.mediaId ?? photo.id}`
}

function photoAlt(photo) {
  return photo.media?.originalName || photo.albumName || photo.caption || ''
}

function openViewer(items, index) {
  viewerItems.value = items
  viewerIndex.value = index
  viewerOpen.value = true
}

function openRecent(index) {
  openViewer(recent.value, index)
}

function openOnThisDay() {
  const photo = onThisDay.value?.photo
  if (!photo) return
  const index = state.allPhotos.findIndex((item) => item === photo || Number(item.id) === Number(photo.id))
  openViewer(state.allPhotos, Math.max(0, index))
}

function goAlbum(album) {
  if (album?.id) router.push(`/albums/${album.id}`)
}

function onViewerOpenAlbum(photo) {
  viewerOpen.value = false
  if (photo?.albumId) router.push(`/albums/${photo.albumId}`)
}

function onAiPlanned() {
  toast(t('muse.aiToast'))
}
</script>
