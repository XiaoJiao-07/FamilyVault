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
      <label class="albums-search">
        <Icon name="search" :size="16" />
        <input v-model="query" type="search" :placeholder="$t('albums.searchPlaceholder')" :aria-label="$t('albums.searchPlaceholder')" />
      </label>
      <span class="albums-ai-planned" :title="$t('albums.aiClassifyPlanned')">
        {{ $t('albums.aiClassify') }}<em>{{ $t('nav.comingSoon') }}</em>
      </span>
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

      <template v-else-if="state.albums.length">
        <div class="album-grid">
          <AlbumCard v-for="album in visibleAlbums" :key="album.id" :album="album" />
        </div>

        <p v-if="query && !visibleAlbums.length" class="pane-note" role="status">{{ $t('albums.searchEmpty') }}</p>
        <!-- R51.1：真实分页：继续加载 / 加载更多失败重试 -->
        <div ref="albumsSentinelRef" class="pane-more">
          <div v-if="state.albumsMoreError" class="pane-error" role="alert">
            <span>{{ $t('albums.loadMoreFailed') }}</span>
            <button type="button" class="btn btn--secondary btn--sm" @click="onLoadMoreAlbums">
              {{ $t('common.retry') }}
            </button>
          </div>
          <button
            v-else-if="state.albumsPagination?.hasMore"
            type="button"
            class="btn btn--secondary"
            :disabled="state.albumsLoadingMore"
            @click="onLoadMoreAlbums"
          >
            <template v-if="state.albumsLoadingMore">{{ $t('albums.loadingMore') }}</template>
            <template v-else>
              {{ $t('albums.loadMore') }}
              <span class="pane-more__count">{{ pageCount(state.albums, state.albumsPagination) }}</span>
            </template>
          </button>
        </div>
      </template>

      <!-- 首次加载失败：明确错误提示，可重试 -->
      <div v-else-if="state.albumsError" class="empty albums-empty" role="alert">
        <span class="empty__icon"><Icon name="photos" :size="24" /></span>
        <h2 class="empty__title">{{ $t('albums.loadFailed') }}</h2>
        <p class="empty__desc">{{ $t('errors.network') }}</p>
        <button type="button" class="btn btn--primary empty__action" @click="onRetryAlbums">
          <Icon name="refresh" :size="16" />
          <span>{{ $t('common.retry') }}</span>
        </button>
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
        {{ $t('albums.allSubtitle', { count: photoTotal }) }}
      </p>

      <div v-if="state.allPhotosLoading && !state.allPhotosLoaded" class="photo-grid">
        <div v-for="n in 12" :key="n" class="skeleton photo-skeleton"></div>
      </div>

      <!-- 首次加载失败：明确错误提示与重试 -->
      <div v-else-if="state.allPhotosError && !state.allPhotos.length" class="empty albums-empty" role="alert">
        <span class="empty__icon"><Icon name="photos" :size="24" /></span>
        <h2 class="empty__title">{{ $t('albums.photosLoadFailed') }}</h2>
        <p class="empty__desc">{{ $t('errors.network') }}</p>
        <button type="button" class="btn btn--primary empty__action" @click="onRetryPhotos">
          <Icon name="refresh" :size="16" />
          <span>{{ $t('common.retry') }}</span>
        </button>
      </div>

      <template v-else-if="state.allPhotos.length">
        <p v-if="query && !visiblePhotos.length" class="pane-note" role="status">{{ $t('albums.searchEmpty') }}</p>
        <section v-for="group in photoGroups" :key="group.key" class="photo-group">
          <div class="photo-group__head">
            <h2>{{ group.key === 'unknown' ? $t('album.groupUnknown') : formatMonth(group.stamp) }}</h2>
            <span>{{ $t('album.metaPhotos', { count: group.items.length }) }}</span>
          </div>
        <div class="photo-grid">
          <button
            v-for="photo in group.items"
            :key="photoKey(photo)"
            type="button"
            class="photo-tile"
            :aria-label="photo.media?.originalName || photo.albumName"
            @click="openViewer(photo)"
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
              <small v-if="photo.albumCount > 1" class="photo-tile__albums">
                {{ $t('albums.photoAlbumCount', { count: photo.albumCount }) }}
              </small>
            </span>
          </button>
        </div>
        </section>

        <!-- R51.1：服务端真实分页，继续加载下一页 / 加载失败重试 -->
        <div ref="photosSentinelRef" class="pane-more">
          <div v-if="state.allPhotosMoreError" class="pane-error" role="alert">
            <span>{{ $t('albums.photosLoadMoreFailed') }}</span>
            <button type="button" class="btn btn--secondary btn--sm" @click="onLoadMorePhotos">
              {{ $t('common.retry') }}
            </button>
          </div>
          <button
            v-else-if="state.allPhotosPagination?.hasMore"
            type="button"
            class="btn btn--secondary"
            :disabled="state.allPhotosLoadingMore"
            @click="onLoadMorePhotos"
          >
            <template v-if="state.allPhotosLoadingMore">{{ $t('albums.loadingMore') }}</template>
            <template v-else>
              {{ $t('albums.loadMore') }}
              <span class="pane-more__count">{{ pageCount(state.allPhotos, state.allPhotosPagination) }}</span>
            </template>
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
      :items="viewerItems"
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
  refreshAlbums,
  refreshAllPhotos,
  loadMoreAlbums,
  loadMorePhotos,
  retryAlbums,
  retryPhotos,
  loadTrash
} from '../lib/store.js'
import { formatMonth, formatRelative } from '../lib/format.js'
import { filterAlbums, filterPhotos, flattenPhotoGroups, groupPhotosByMonth, openViewerSnapshot } from '../lib/albumView.js'

const route = useRoute()
const router = useRouter()

const newAlbumOpen = ref(false)
const query = ref('')
const visibleAlbums = computed(() => filterAlbums(state.albums, query.value))
const visiblePhotos = computed(() => filterPhotos(state.allPhotos, query.value))
const photoGroups = computed(() => groupPhotosByMonth(visiblePhotos.value))
const viewerOpen = ref(false)
const viewerIndex = ref(0)
const viewerItems = ref([]) // 打开时冻结的可见结果集快照（P2-01）
const albumsSentinelRef = ref(null)
const photosSentinelRef = ref(null)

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

/** 全部照片总数：优先使用服务端分页元数据（按媒体去重后的总数），否则退回已加载数量 */
const photoTotal = computed(() => {
  const total = state.allPhotosPagination?.total
  return Number.isFinite(Number(total)) ? Number(total) : state.allPhotos.length
})

const viewerAlbumTitle = computed(() => {
  const photo = viewerItems.value[viewerIndex.value]
  return photo?.albumName || ''
})

function setTab(key) {
  const next = key === 'albums' ? {} : { tab: key }
  router.replace({ path: '/albums', query: next })
}

function startUpload() {
  openUploadPanel()
}

function photoKey(photo) {
  return `${photo.mediaId ?? photo.id}`
}

function pageCount(list, pagination) {
  const total = Number(pagination?.total)
  return Number.isFinite(total) ? `${list.length} / ${total}` : `${list.length}`
}

async function onLoadMoreAlbums() {
  await loadMoreAlbums()
}

async function onRetryAlbums() {
  await retryAlbums()
}

async function onLoadMorePhotos() {
  await loadMorePhotos()
}

async function onRetryPhotos() {
  await retryPhotos()
}

function openViewer(photo) {
  // 搜索后预览只在当前可见结果集内切换；查询/分页变化不影响已打开的预览
  const snapshot = openViewerSnapshot(flattenPhotoGroups(photoGroups.value), photo) // 与分组展示同序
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

/* 切换视图时：未加载过的列表按需补拉；回收站同理 */
watch(activeTab, async (tab) => {
  if (tab === 'all' && !state.allPhotosLoaded && !state.allPhotosLoading) {
    await refreshAllPhotos()
  }
  if (tab === 'albums' && !state.albumsLoaded && !state.albumsLoading) {
    await refreshAlbums()
  }
  if (tab === 'trash' && !state.trash.loading) {
    await loadTrash()
  }
})

/* 底部哨兵：进入视口时自动加载下一页（失败或正在加载时不触发，交由按钮重试） */
let observer = null

function setupObserver() {
  if (typeof IntersectionObserver === 'undefined') return
  if (observer) observer.disconnect()
  observer = null
  let target = null
  if (activeTab.value === 'albums') target = albumsSentinelRef.value
  else if (activeTab.value === 'all') target = photosSentinelRef.value
  if (!target) return
  observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return
    if (activeTab.value === 'albums') {
      if (state.albumsPagination?.hasMore && !state.albumsLoadingMore && !state.albumsMoreError) loadMoreAlbums()
    } else if (activeTab.value === 'all') {
      if (state.allPhotosPagination?.hasMore && !state.allPhotosLoadingMore && !state.allPhotosMoreError) loadMorePhotos()
    }
  }, { rootMargin: '320px 0px' })
  observer.observe(target)
}

watch(
  [activeTab, albumsSentinelRef, photosSentinelRef, () => state.albums.length, () => state.allPhotos.length],
  async () => {
    await nextTick()
    setupObserver()
  }
)

onMounted(() => {
  if (activeTab.value === 'all' && !state.allPhotosLoaded && !state.allPhotosLoading) refreshAllPhotos()
  if (activeTab.value === 'albums' && !state.albumsLoaded && !state.albumsLoading) refreshAlbums()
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
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}
.albums-search {
  display: flex; align-items: center; gap: 8px; margin-left: auto;
  background: var(--c-field); border-radius: 999px; padding: 9px 16px; color: var(--c-ink-2);
}
.albums-search input { border: 0; outline: 0; background: none; font-size: 14px; color: var(--c-ink); min-width: 180px; }
.albums-ai-planned {
  display: inline-flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600;
  color: var(--c-ink-3); border: 1px solid var(--c-line); border-radius: 999px; padding: 8px 14px;
}
.albums-ai-planned em {
  font-style: normal; font-size: 10.5px; padding: 2.5px 9px; border-radius: 999px;
  background: var(--c-burgundy-100); color: var(--c-burgundy-800); font-weight: 700;
}
.photo-group { margin-bottom: 34px; }
.photo-group__head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 14px; }
.photo-group__head h2 { font-size: 19px; font-weight: 700; letter-spacing: var(--tracking-tight); }
.photo-group__head span { font-size: 13px; color: var(--c-ink-2); }
@media (max-width: 1023px) { .albums-search { margin-left: 0; } .albums-search input { min-width: 140px; } }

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
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 28px 0 4px;
  min-height: 44px;
}

.pane-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 10px 14px;
  border-radius: var(--r-card);
  background: var(--c-burgundy-50);
  color: var(--c-burgundy-800);
  font-size: 13px;
}

.photo-tile__albums {
  color: rgba(250, 247, 243, 0.9);
  font-weight: var(--fw-medium);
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

/* M03 手机相册：搜索整行、页签可横滑、长英文不溢出（390/430） */
@media (max-width: 767px) {
  .albums-tabs { gap: 10px; }
  .albums-search { order: 3; flex: 1 1 100%; margin-left: 0; padding: 11px 16px; }
  .albums-search input { flex: 1; min-width: 0; font-size: 16px; }
  .albums-ai-planned { order: 4; }
  .page-head__actions .btn { min-height: 44px; white-space: normal; line-height: 1.25; }
  .photo-group__head h2 { font-size: 17px; overflow-wrap: anywhere; }
}
@media (min-width: 768px) and (max-width: 1023px) {
  .album-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .photo-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
}
</style>
