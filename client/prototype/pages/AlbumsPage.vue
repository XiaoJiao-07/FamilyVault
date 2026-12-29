<template>
  <div class="page albums-page">
    <div class="page-head">
      <div>
        <h1 class="page-head__title">{{ $t('albums.title') }}</h1>
        <p class="page-head__sub">
          {{ $t('albums.subtitle', { albums: activeAlbumCount, photos: uniquePhotoCount }) }}
        </p>
      </div>
      <div class="page-head__actions">
        <button type="button" class="btn btn--secondary" @click="newAlbumOpen = true">
          <Icon name="plus" :size="17" />
          <span>{{ $t('albums.newAlbum') }}</span>
        </button>
        <button type="button" class="btn btn--primary" @click="startUpload">
          <Icon name="upload" :size="17" />
          <span>{{ $t('albums.uploadPhotos') }}</span>
        </button>
      </div>
    </div>

    <!-- 视图切换：共享相册 / 全部照片 / 回收站 -->
    <div class="albums-tabs">
      <div class="seg" role="tablist" :aria-label="$t('albums.title')">
        <button
          v-for="tab in tabs"
          :key="tab.key"
          type="button"
          role="tab"
          class="seg__btn"
          :class="{ 'is-active': activeTab === tab.key }"
          :aria-selected="activeTab === tab.key"
          @click="setTab(tab.key)"
        >
          {{ $t(tab.label) }}
          <span v-if="tab.count !== null" class="seg__count">{{ tab.count }}</span>
        </button>
      </div>
    </div>

    <!-- ============================ 共享相册 ============================ -->
    <section v-if="activeTab === 'albums'" class="albums-pane" role="tabpanel">
      <div v-if="state.albumsLoading && !state.albumsLoaded" class="album-grid">
        <div v-for="n in 6" :key="n" class="album-skeleton">
          <div class="skeleton album-skeleton__cover"></div>
          <div class="skeleton album-skeleton__line"></div>
          <div class="skeleton album-skeleton__line album-skeleton__line--short"></div>
        </div>
      </div>

      <div v-else-if="state.albums.length" class="album-grid">
        <AlbumCard v-for="album in state.albums" :key="album.id" :album="album" />
      </div>

      <div v-else class="empty albums-empty">
        <span class="empty__icon"><Icon name="photos" :size="24" /></span>
        <h2 class="empty__title">{{ $t('albums.emptyTitle') }}</h2>
        <p class="empty__desc">{{ $t('albums.emptyDesc') }}</p>
        <button type="button" class="btn btn--primary empty__action" @click="newAlbumOpen = true">
          <Icon name="plus" :size="16" />
          <span>{{ $t('albums.emptyCta') }}</span>
        </button>
      </div>
    </section>

    <!-- ============================ 全部照片 ============================ -->
    <section v-else-if="activeTab === 'all'" class="albums-pane" role="tabpanel">
      <p class="pane-note">
        {{ $t('albums.allSubtitle', { count: state.allPhotos.length }) }}
      </p>

      <div v-if="state.allPhotosLoading && !state.allPhotosLoaded" class="photo-grid">
        <div v-for="n in 12" :key="n" class="skeleton photo-skeleton"></div>
      </div>

      <template v-else-if="state.allPhotos.length">
        <div class="photo-grid">
          <button
            v-for="(photo, i) in visiblePhotos"
            :key="`${photo.albumId}-${photo.id}`"
            type="button"
            class="photo-tile"
            :aria-label="photo.media?.originalName || photo.albumName"
            @click="openViewer(i)"
          >
            <MediaImage
              :src="photo.media?.url"
              :filename="photo.media?.filename"
              :alt="photo.media?.originalName || ''"
              loading="lazy"
            />
            <span class="photo-tile__meta">
              <strong>{{ photo.albumName }}</strong>
              <small>{{ formatRelative(photo.addedAt) }}</small>
            </span>
          </button>
        </div>

        <div ref="sentinelRef" class="pane-more">
          <button
            v-if="visibleCount < state.allPhotos.length"
            type="button"
            class="btn btn--secondary"
            @click="showMore"
          >
            {{ $t('albums.loadMore') }}
            <span class="pane-more__count">{{ visibleCount }} / {{ state.allPhotos.length }}</span>
          </button>
        </div>
      </template>

      <div v-else class="empty albums-empty">
        <span class="empty__icon"><Icon name="upload" :size="24" /></span>
        <h2 class="empty__title">{{ $t('albums.allEmptyTitle') }}</h2>
        <p class="empty__desc">{{ $t('albums.allEmptyDesc') }}</p>
        <button type="button" class="btn btn--primary empty__action" @click="startUpload">
          <Icon name="upload" :size="16" />
          <span>{{ $t('albums.allEmptyCta') }}</span>
        </button>
      </div>
    </section>

    <!-- ============================ 回收站 ============================ -->
    <section v-else class="albums-pane" role="tabpanel">
      <TrashPanel />
    </section>

    <AlbumFormModal :open="newAlbumOpen" @close="newAlbumOpen = false" @saved="onAlbumCreated" />

    <PhotoViewer
      :open="viewerOpen"
      :items="visiblePhotos"
      :index="viewerIndex"
      :album-title="viewerAlbumTitle"
      @update:index="viewerIndex = $event"
      @close="viewerOpen = false"
      @open-album="onViewerOpenAlbum"
    />
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'
import MediaImage from '../components/MediaImage.vue'
import AlbumCard from '../components/AlbumCard.vue'
import AlbumFormModal from '../components/AlbumFormModal.vue'
import TrashPanel from '../components/TrashPanel.vue'
import PhotoViewer from '../components/PhotoViewer.vue'
import {
  state,
  activeAlbumCount,
  uniquePhotoCount,
  openUploadPanel,
  refreshAllPhotos,
  loadTrash
} from '../lib/store.js'
import { formatRelative } from '../lib/format.js'

const PAGE_SIZE = 48

const route = useRoute()
const router = useRouter()

const newAlbumOpen = ref(false)
const viewerOpen = ref(false)
const viewerIndex = ref(0)
const visibleCount = ref(PAGE_SIZE)
const sentinelRef = ref(null)

const TABS = ['albums', 'all', 'trash']

const activeTab = computed(() => {
  const raw = String(route.query.tab || 'albums')
  return TABS.includes(raw) ? raw : 'albums'
})

const tabs = computed(() => [
  { key: 'albums', label: 'albums.tabAlbums', count: state.albums.length },
  { key: 'all', label: 'albums.tabAll', count: state.allPhotos.length },
  { key: 'trash', label: 'albums.tabTrash', count: null }
])

const visiblePhotos = computed(() => state.allPhotos.slice(0, visibleCount.value))

const viewerAlbumTitle = computed(() => {
  const photo = visiblePhotos.value[viewerIndex.value]
  return photo?.albumName || ''
})

function setTab(key) {
  const next = key === 'albums' ? {} : { tab: key }
  router.replace({ path: '/albums', query: next })
}

function startUpload() {
  openUploadPanel()
}

function showMore() {
  visibleCount.value = Math.min(state.allPhotos.length, visibleCount.value + PAGE_SIZE)
}

function openViewer(index) {
  viewerIndex.value = index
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

/* 全部照片：进入时按需补拉一次，保证汇总数据是最新的 */
watch(activeTab, async (tab) => {
  if (tab === 'all' && !state.allPhotosLoading) {
    await refreshAllPhotos()
  }
  if (tab === 'trash' && !state.trash.loading) {
    await loadTrash()
  }
})

/* 懒加载：底部哨兵进入视口时自动追加下一批 */
let observer = null

function setupObserver() {
  if (typeof IntersectionObserver === 'undefined') return
  if (observer) observer.disconnect()
  if (!sentinelRef.value) return
  observer = new IntersectionObserver((entries) => {
    const hit = entries.some((entry) => entry.isIntersecting)
    if (hit && activeTab.value === 'all' && visibleCount.value < state.allPhotos.length) {
      showMore()
    }
  }, { rootMargin: '320px 0px' })
  observer.observe(sentinelRef.value)
}

watch([activeTab, sentinelRef], async () => {
  await nextTick()
  setupObserver()
})

watch(() => state.allPhotos.length, () => {
  if (visibleCount.value > state.allPhotos.length) visibleCount.value = Math.max(PAGE_SIZE, state.allPhotos.length)
})

onMounted(() => {
  if (activeTab.value === 'all') refreshAllPhotos()
  if (activeTab.value === 'trash') loadTrash()
  setupObserver()
})

onBeforeUnmount(() => {
  if (observer) observer.disconnect()
  observer = null
})
</script>

<style scoped>
.albums-tabs {
  margin-bottom: 24px;
}

.seg__count {
  margin-left: 6px;
  font-size: 12px;
  color: var(--c-ink-3);
  font-variant-numeric: tabular-nums;
}

.seg__btn.is-active .seg__count {
  color: var(--c-burgundy-700);
}

.albums-pane {
  min-height: 240px;
}

.pane-note {
  margin-bottom: 16px;
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
}

.album-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(216px, 1fr));
  gap: 26px 16px;
}

.album-skeleton {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.album-skeleton__cover {
  aspect-ratio: 4 / 3;
  border-radius: var(--r-photo);
}

.album-skeleton__line {
  height: 14px;
  border-radius: 6px;
}

.album-skeleton__line--short {
  width: 52%;
  height: 12px;
}

.albums-empty {
  padding: 64px 24px;
}

/* ------------------------------ 全部照片网格 ------------------------------ */

.photo-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 10px;
}

.photo-tile {
  position: relative;
  aspect-ratio: 1 / 1;
  border-radius: var(--r-card);
  overflow: hidden;
  background: var(--c-bg-sunken);
  isolation: isolate;
}

.photo-tile :deep(.media-img) {
  transition: transform 420ms var(--ease);
}

.photo-tile:hover :deep(.media-img),
.photo-tile:focus-visible :deep(.media-img) {
  transform: scale(1.04);
}

.photo-tile__meta {
  position: absolute;
  inset: auto 0 0 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 24px 10px 9px;
  text-align: left;
  color: #FAF7F3;
  line-height: 1.35;
  background: linear-gradient(to top, rgba(18, 10, 12, 0.72), rgba(18, 10, 12, 0));
  opacity: 0;
  transition: opacity var(--dur-2) var(--ease);
}

.photo-tile:hover .photo-tile__meta,
.photo-tile:focus-visible .photo-tile__meta {
  opacity: 1;
}

.photo-tile__meta strong {
  font-size: 12px;
  font-weight: var(--fw-medium);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.photo-tile__meta small {
  font-size: 11px;
  color: rgba(250, 247, 243, 0.72);
}

.photo-skeleton {
  aspect-ratio: 1 / 1;
  border-radius: var(--r-card);
}

.pane-more {
  display: flex;
  justify-content: center;
  padding: 28px 0 4px;
  min-height: 44px;
}

.pane-more__count {
  margin-left: 8px;
  font-size: 12px;
  color: var(--c-ink-3);
  font-variant-numeric: tabular-nums;
}

/* ------------------------------ Mobile ------------------------------ */

@media (max-width: 1023px) {
  .albums-tabs {
    margin-bottom: 18px;
  }

  .albums-tabs .seg {
    display: flex;
    width: 100%;
  }

  .albums-tabs .seg__btn {
    flex: 1;
    justify-content: center;
  }

  .seg__count {
    display: none;
  }

  .album-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 18px 12px;
  }

  .photo-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 4px;
  }

  .photo-tile {
    border-radius: 6px;
    aspect-ratio: 1 / 1;
  }

  .photo-tile__meta {
    display: none;
  }
}

@media (max-width: 767px) {
  .albums-empty {
    padding: 48px 18px;
  }
}
</style>
