<template>
  <div class="page album-detail">
    <router-link to="/albums" class="back-link">
      <Icon name="arrowLeft" :size="16" />
      <span>{{ $t('album.backToAlbums') }}</span>
    </router-link>

    <!-- 首次加载骨架 -->
    <template v-if="!album && loading">
      <div class="detail-skeleton">
        <div class="skeleton detail-skeleton__title"></div>
        <div class="skeleton detail-skeleton__line"></div>
        <div class="detail-skeleton__grid">
          <div v-for="n in 12" :key="n" class="skeleton detail-skeleton__tile"></div>
        </div>
      </div>
    </template>

    <!-- 相册不存在 / 已删除 / 不属于当前家庭 -->
    <div v-else-if="!album" class="empty detail-missing">
      <span class="empty__icon"><Icon name="alert" :size="24" /></span>
      <h1 class="empty__title">{{ $t('album.notFoundTitle') }}</h1>
      <p class="empty__desc">{{ $t('album.notFoundDesc') }}</p>
      <router-link to="/albums" class="btn btn--secondary empty__action">
        <Icon name="arrowLeft" :size="16" />
        <span>{{ $t('album.backToAlbums') }}</span>
      </router-link>
    </div>

    <!-- 相册主体 -->
    <template v-else>
      <div v-if="coverSrc" class="album-hero">
        <MediaImage :src="coverSrc" :filename="coverFilename" :alt="album.name" />
      </div>
      <header class="album-head">
        <div class="album-head__main">
          <h1 class="album-head__title">{{ album.name }}</h1>
          <p v-if="album.description" class="album-head__desc">{{ album.description }}</p>
          <div class="album-head__meta">
            <span>{{ $t('album.metaPhotos', { count: album.itemCount }) }}</span>
            <span class="dot" aria-hidden="true">·</span>
            <span>{{ $t('album.metaCreatedBy', { name: album.createdBy?.displayName || $t('common.unknown') }) }}</span>
            <span class="dot" aria-hidden="true">·</span>
            <span>{{ $t('album.metaCreatedAt', { date: formatDate(album.createdAt) }) }}</span>
          </div>

          <div class="album-cover-row">
            <span class="album-cover-row__label">{{ $t('album.coverBadge') }}</span>
            <span v-if="album.cover" class="album-cover-row__state">
              {{ $t('album.coverSetState') }}
            </span>
            <span v-else class="album-cover-row__state album-cover-row__state--none">{{ $t('albums.cardNoCover') }}</span>
            <button
              v-if="album.cover && canManage"
              type="button"
              class="link-btn"
              :disabled="busyAction === 'clear-cover'"
              @click="clearCover"
            >
              <span v-if="busyAction === 'clear-cover'" class="spinner"></span>
              <Icon v-else name="close" :size="13" />
              <span>{{ $t('album.coverClearLabel') }}</span>
            </button>
          </div>
        </div>

        <div class="album-head__actions">
          <button v-if="canManage" type="button" class="btn btn--secondary" @click="openEdit">
            <Icon name="edit" :size="16" />
            <span>{{ $t('album.edit') }}</span>
          </button>
          <button
            v-if="isOwner"
            type="button"
            class="btn btn--ghost album-delete-btn"
            @click="deleteOpen = true"
          >
            <Icon name="trash" :size="16" />
            <span>{{ $t('album.delete') }}</span>
          </button>
          <button type="button" class="btn btn--primary" @click="openUploadPanel(albumId)">
            <Icon name="upload" :size="16" />
            <span>{{ $t('album.upload') }}</span>
          </button>
        </div>
      </header>

      <p v-if="!canManage" class="detail-note">
        <Icon name="lock" :size="13" />
        <span>{{ $t('album.editForbidden') }}<template v-if="!isOwner"> · {{ $t('album.membersOnlyHint') }}</template></span>
      </p>

      <!-- 贡献成员 -->
      <section class="contrib" :aria-label="$t('album.contributors')">
        <span class="contrib__label">{{ $t('album.contributors') }}</span>
        <div v-if="contributors.length" class="contrib__list">
          <span v-for="person in contributors" :key="person.id" class="contrib__item">
            <span class="avatar avatar--sm">{{ initials(person.name) }}</span>
            <span class="contrib__name">{{ person.name }}</span>
            <small class="contrib__count">{{ person.count }}</small>
          </span>
        </div>
        <span v-else class="contrib__empty">{{ $t('album.contributorsEmpty') }}</span>
      </section>

      <!-- 排序与操作提示 -->
      <div class="album-toolbar">
        <label class="album-sort">
          <span class="album-sort__label">{{ $t('album.sortLabel') }}</span>
          <select v-model="sort" class="select album-sort__select">
            <option value="captured_desc">{{ $t('album.sortCapturedDesc') }}</option>
            <option value="captured_asc">{{ $t('album.sortCapturedAsc') }}</option>
            <option value="added_desc">{{ $t('album.sortAddedDesc') }}</option>
            <option value="added_asc">{{ $t('album.sortAddedAsc') }}</option>
          </select>
        </label>
        <p class="album-hint">
          <span class="album-hint__desktop">{{ $t('album.selectHint') }}</span>
          <span class="album-hint__mobile">{{ $t('album.selectHintMobile') }}</span>
        </p>
      </div>

      <!-- 照片加载骨架 -->
      <div v-if="photosLoading && !photos.length" class="photo-grid">
        <div v-for="n in 18" :key="n" class="skeleton photo-tile-skeleton"></div>
      </div>

      <!-- 空相册 -->
      <div v-else-if="photosError && !photos.length" class="empty detail-empty">
        <span class="empty__icon"><Icon name="alert" :size="22" /></span>
        <h2 class="empty__title">{{ $t('errors.album-not-found') }}</h2>
        <button type="button" class="btn btn--secondary empty__action" @click="reloadAll">
          <Icon name="refresh" :size="15" />
          <span>{{ $t('common.retry') }}</span>
        </button>
      </div>

      <div v-else-if="!photos.length" class="empty detail-empty">
        <span class="empty__icon"><Icon name="photos" :size="24" /></span>
        <h2 class="empty__title">{{ $t('album.photosEmptyTitle') }}</h2>
        <p class="empty__desc">{{ $t('album.photosEmptyDesc') }}</p>
        <button type="button" class="btn btn--primary empty__action" @click="openUploadPanel(albumId)">
          <Icon name="upload" :size="16" />
          <span>{{ $t('album.photosEmptyCta') }}</span>
        </button>
      </div>

      <!-- 按时间分组照片网格 -->
      <template v-else>
        <section v-for="group in groups" :key="group.key" class="photo-group">
          <div class="photo-group__head">
            <h2 class="photo-group__title">{{ group.label }}</h2>
            <span class="photo-group__count">{{ $t('album.metaPhotos', { count: group.items.length }) }}</span>
          </div>

          <div class="photo-grid">
            <div
              v-for="item in group.items"
              :key="item.id"
              class="photo-cell"
              :class="{
                'is-selected': selectedIds.includes(item.id),
                'is-selecting': selectionMode,
                'is-cover': album.cover && Number(album.cover.mediaId) === Number(item.mediaId)
              }"
            >
              <button
                type="button"
                class="photo-cell__main"
                :aria-label="item.media?.originalName || album.name"
                :aria-pressed="selectedIds.includes(item.id)"
                @click="onTileClick(item)"
                @pointerdown="onTilePointerDown($event, item)"
                @pointerup="cancelLongPress"
                @pointerleave="cancelLongPress"
                @pointercancel="cancelLongPress"
                @contextmenu.prevent
              >
                <MediaImage
                  :src="item.media?.url"
                  :filename="item.media?.filename"
                  :alt="item.media?.originalName || ''"
                  loading="lazy"
                />
                <span v-if="album.cover && Number(album.cover.mediaId) === Number(item.mediaId)" class="photo-cell__cover">
                  <Icon name="image" :size="12" />
                  <span>{{ $t('album.coverBadge') }}</span>
                </span>
              </button>

              <!-- 多选勾选（桌面悬停显示 / 选择模式常驻） -->
              <button
                type="button"
                class="photo-cell__check"
                :class="{ 'is-on': selectedIds.includes(item.id) }"
                :aria-label="$t('album.selectedCount', { count: selectedIds.length })"
                :aria-pressed="selectedIds.includes(item.id)"
                @click.stop="toggleSelect(item)"
              >
                <Icon v-if="selectedIds.includes(item.id)" name="check" :size="14" :stroke-width="2.2" />
              </button>

              <!-- 设为封面（仅可管理成员） -->
              <button
                v-if="canManage && !selectionMode"
                type="button"
                class="photo-cell__cover-btn"
                :disabled="busyAction === `cover-${item.id}`"
                :aria-label="$t('album.setCover')"
                :title="$t('album.setCover')"
                @click.stop="applyCover(item)"
              >
                <span v-if="busyAction === `cover-${item.id}`" class="spinner"></span>
                <Icon v-else name="image" :size="15" />
              </button>
            </div>
          </div>
        </section>

        <!-- 分页 -->
        <footer class="album-foot">
          <p class="album-foot__count">
            {{ $t('album.footerCount', { count: album.itemCount, shown: photos.length }) }}
          </p>
          <button
            v-if="hasMore"
            type="button"
            class="btn btn--secondary"
            :disabled="photosLoadingMore"
            @click="loadMore"
          >
            <span v-if="photosLoadingMore" class="spinner"></span>
            <Icon v-else name="refresh" :size="15" />
            <span>{{ photosLoadingMore ? $t('album.loadingMore') : $t('album.loadMore') }}</span>
          </button>
        </footer>

        <!-- 加载更多时的底部哨兵（滚动到末尾自动加载） -->
        <div ref="sentinelRef" class="album-sentinel" aria-hidden="true"></div>
      </template>
    </template>

    <!-- 批量操作栏 -->
    <Teleport to="body">
      <div v-if="album && selectedIds.length" class="batch-bar" role="toolbar" :aria-label="$t('album.selectedCount', { count: selectedIds.length })">
        <span class="batch-bar__count">{{ $t('album.selectedCount', { count: selectedIds.length }) }}</span>
        <div class="batch-bar__actions">
          <button
            type="button"
            class="btn btn--secondary btn--sm"
            :disabled="!canManage || selectedIds.length !== 1 || busyAction === 'batch-cover'"
            :title="!canManage ? $t('album.editForbidden') : ''"
            @click="coverSelected"
          >
            <span v-if="busyAction === 'batch-cover'" class="spinner"></span>
            <Icon v-else name="image" :size="15" />
            <span>{{ $t('album.selectSetCover') }}</span>
          </button>
          <button
            type="button"
            class="btn btn--secondary btn--sm"
            :disabled="busyAction === 'batch-remove'"
            @click="askRemoveSelected"
          >
            <span v-if="busyAction === 'batch-remove'" class="spinner"></span>
            <Icon v-else name="trash" :size="15" />
            <span>{{ $t('album.selectRemove') }}</span>
          </button>
          <button type="button" class="btn btn--ghost btn--sm" @click="clearSelection">
            <Icon name="close" :size="15" />
            <span>{{ $t('album.selectClear') }}</span>
          </button>
        </div>
      </div>
    </Teleport>

    <AlbumFormModal :open="editOpen" :album="album" @close="editOpen = false" />

    <ConfirmDialog
      :open="removeConfirmOpen"
      :title="removeConfirmTitle"
      :desc="removeConfirmDesc"
      :confirm-text="$t('album.removeConfirm')"
      tone="danger"
      :busy="busyAction === 'batch-remove'"
      @cancel="removeConfirmOpen = false"
      @confirm="removeSelected"
    />

    <ConfirmDialog
      :open="deleteOpen"
      :title="$t('album.deleteConfirmTitle')"
      :desc="$t('album.deleteConfirmDesc')"
      :confirm-text="$t('common.confirmDelete')"
      tone="danger"
      :busy="busyAction === 'delete-album'"
      @cancel="deleteOpen = false"
      @confirm="confirmDeleteAlbum"
    />

    <PhotoViewer
      :open="viewerOpen"
      :items="viewerItems"
      :index="viewerIndex"
      :album-title="album?.name || ''"
      :can-set-cover="canManage"
      @update:index="viewerIndex = $event"
      @close="closeViewer"
      @set-cover="applyCover"
      @open-album="closeViewer"
    />
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'
import MediaImage from '../components/MediaImage.vue'
import AlbumFormModal from '../components/AlbumFormModal.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import PhotoViewer from '../components/PhotoViewer.vue'
import {
  state,
  isOwner,
  loadAlbum,
  loadAlbumPhotos,
  albumPhotoKey,
  openUploadPanel,
  setAlbumCover,
  removeAlbumPhoto,
  deleteAlbum,
  loadTrash
} from '../lib/store.js'
import { formatDate, formatMonth, initials, monthKey } from '../lib/format.js'
import { errorText, t } from '../i18n/index.js'
import { toast } from '../lib/toast.js'
import { flattenPhotoGroups, groupPhotosByMonth, openViewerSnapshot } from '../lib/albumView.js'

const PAGE_SIZE = 48

const route = useRoute()
const router = useRouter()

const albumId = computed(() => Number(route.params.albumId))
const album = computed(() => state.albumDetails[String(albumId.value)] || null)

const loading = ref(false)
const photosError = ref('')
const sort = ref('captured_desc')
const selectedIds = ref([])
const editOpen = ref(false)
const deleteOpen = ref(false)
const removeConfirmOpen = ref(false)
const viewerOpen = ref(false)
const viewerIndex = ref(0)
const viewerItems = ref([]) // 打开时冻结的当前排序结果集快照
const busyAction = ref('')
const sentinelRef = ref(null)

let longPressTimer = null
let suppressClick = false
let observer = null
let autoOpenedPhotoQuery = false

/* ------------------------------ 派生状态 ------------------------------ */

const photoEntry = computed(() => state.albumPhotos[albumPhotoKey(albumId.value, sort.value)] || null)
const photos = computed(() => photoEntry.value?.items || [])
const photosLoading = computed(() => Boolean(photoEntry.value?.loading))
const photosLoadingMore = computed(() => Boolean(photoEntry.value?.loadingMore))

const pagination = computed(() => photoEntry.value?.pagination || null)
const hasMore = computed(() => {
  const p = pagination.value
  if (!p) return false
  return photos.value.length < Number(p.total || 0)
})

const selectionMode = computed(() => selectedIds.value.length > 0)

const userName = computed(() => state.user?.displayName || state.user?.username || '')

const canManage = computed(() => {
  if (!album.value || !state.user) return false
  if (isOwner.value) return true
  return Number(album.value.createdBy?.id) === Number(state.user.id)
})
const coverSrc = computed(() => album.value?.cover?.url || photos.value[0]?.media?.url || '')
const coverFilename = computed(() => album.value?.cover?.filename || photos.value[0]?.media?.filename || '')

const removableIds = computed(() => {
  const set = new Set()
  for (const item of photos.value) {
    if (isOwner.value || Number(item.uploadedBy?.id) === Number(state.user?.id)) set.add(item.id)
  }
  return set
})

const canRemoveSelected = computed(() => selectedIds.value.every((id) => removableIds.value.has(id)))

const groups = computed(() => {
  // 与全部照片共用同一分组规则：月份同向排序、组内同向、未知时间永远最后、去重
  const stampField = sort.value.startsWith('added') ? 'added' : 'captured'
  const order = sort.value.endsWith('_asc') ? 'asc' : 'desc'
  return groupPhotosByMonth(photos.value, { stampField, order }).map((group) => ({
    ...group,
    label: group.key === 'unknown' ? t('album.groupUnknown') : formatMonthLabel(group.stamp)
  }))
})

function formatMonthLabel(value) {
  return formatMonth(value) || t('album.groupUnknown')
}

const contributors = computed(() => {
  const map = new Map()
  for (const item of photos.value) {
    const id = item.uploadedBy?.id ?? 'unknown'
    const name = item.uploadedBy?.displayName || item.uploadedBy?.username || t('common.unknown')
    if (!map.has(id)) map.set(id, { id, name, count: 0 })
    map.get(id).count += 1
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count)
})

const removeConfirmTitle = computed(() => (
  selectedIds.value.length === 1
    ? t('album.removeOneTitle')
    : t('album.removeBatchTitle', { count: selectedIds.value.length })
))
const removeConfirmDesc = computed(() => (
  selectedIds.value.length === 1 ? t('album.removeOneDesc') : t('album.removeBatchDesc')
))

/* ------------------------------ 数据加载 ------------------------------ */

function resetLocalState() {
  selectedIds.value = []
  viewerOpen.value = false
  viewerIndex.value = 0
  viewerItems.value = []
  editOpen.value = false
  deleteOpen.value = false
  removeConfirmOpen.value = false
  photosError.value = ''
  autoOpenedPhotoQuery = false
}

async function reloadAll() {
  loading.value = true
  const res = await loadAlbum(albumId.value)
  loading.value = false
  if (!res.ok) {
    photosError.value = res.error?.reason || 'album-not-found'
    return
  }
  await loadPhotos({ append: false })
}

async function loadPhotos({ append }) {
  const entry = photoEntry.value
  const page = append ? (entry?.pagination?.page || 1) + 1 : 1
  const res = await loadAlbumPhotos(albumId.value, {
    sort: sort.value,
    page,
    pageSize: PAGE_SIZE,
    append
  })
  if (!res.ok) {
    if (!append) photosError.value = res.error?.reason || 'unknown'
    if (res.error?.reason !== 'album-not-found' && res.error?.reason !== 'album-deleted') {
      if (append) toast.error(errorText(res.error?.reason, res.error?.message))
    }
    return
  }
  photosError.value = ''
  await tryOpenFromQuery()
}

async function loadMore() {
  if (photosLoadingMore.value || !hasMore.value) return
  await loadPhotos({ append: true })
}

async function tryOpenFromQuery() {
  if (autoOpenedPhotoQuery) return
  const targetId = Number(route.query.photo)
  if (!targetId || !photos.value.length) return
  const target = photos.value.find((item) => Number(item.id) === targetId)
  const snapshot = target ? openViewerSnapshot(flattenPhotoGroups(groups.value), target) : null
  if (!snapshot) return
  autoOpenedPhotoQuery = true
  viewerItems.value = snapshot.items
  viewerIndex.value = snapshot.index
  viewerOpen.value = true
}

/* ------------------------------ 选择与长按 ------------------------------ */

function toggleSelect(item) {
  const index = selectedIds.value.indexOf(item.id)
  if (index >= 0) selectedIds.value.splice(index, 1)
  else selectedIds.value.push(item.id)
}

function clearSelection() {
  selectedIds.value = []
}

function onTileClick(item) {
  if (suppressClick) {
    suppressClick = false
    return
  }
  if (selectionMode.value) {
    toggleSelect(item)
    return
  }
  const snapshot = openViewerSnapshot(flattenPhotoGroups(groups.value), item) // 与分组展示同序
  if (!snapshot) return
  viewerItems.value = snapshot.items
  viewerIndex.value = snapshot.index
  viewerOpen.value = true
}

function onTilePointerDown(event, item) {
  if (event.pointerType !== 'touch') return
  suppressClick = false
  cancelLongPress()
  longPressTimer = setTimeout(() => {
    longPressTimer = null
    suppressClick = true
    if (!selectedIds.value.includes(item.id)) toggleSelect(item)
  }, 480)
}

function cancelLongPress() {
  if (longPressTimer) {
    clearTimeout(longPressTimer)
    longPressTimer = null
  }
}

/* ------------------------------ 封面 ------------------------------ */

async function applyCover(item) {
  if (!album.value || !item || !canManage.value) return
  const key = busyAction.value
  if (key) return
  const targetId = item.id
  busyAction.value = `cover-${targetId}`
  const res = await setAlbumCover(albumId.value, item.mediaId, album.value.version)
  busyAction.value = ''
  if (!res.ok) {
    handleActionError(res)
    return
  }
  toast.success(t('album.coverSetToast'))
  selectedIds.value = []
}

async function coverSelected() {
  if (!canManage.value || selectedIds.value.length !== 1) return
  const item = photos.value.find((p) => p.id === selectedIds.value[0])
  if (!item) return
  busyAction.value = 'batch-cover'
  const res = await setAlbumCover(albumId.value, item.mediaId, album.value.version)
  busyAction.value = ''
  if (!res.ok) {
    handleActionError(res)
    return
  }
  toast.success(t('album.coverSetToast'))
  selectedIds.value = []
}

async function clearCover() {
  if (!album.value || !canManage.value || busyAction.value) return
  busyAction.value = 'clear-cover'
  const res = await setAlbumCover(albumId.value, null, album.value.version)
  busyAction.value = ''
  if (!res.ok) {
    handleActionError(res)
    return
  }
  toast.success(t('album.coverClearedToast'))
}

/* ------------------------------ 移出照片 ------------------------------ */

function askRemoveSelected() {
  if (!selectedIds.value.length) return
  if (!canRemoveSelected.value) {
    toast.error(t('album.selectRemoveBlocked'))
    return
  }
  removeConfirmOpen.value = true
}

async function removeSelected() {
  if (busyAction.value === 'batch-remove') return
  const ids = selectedIds.value.slice()
  if (!ids.length) {
    removeConfirmOpen.value = false
    return
  }
  busyAction.value = 'batch-remove'
  let removed = 0
  let coverCleared = false
  let failure = null
  for (const itemId of ids) {
    const current = album.value
    if (!current) break
    const res = await removeAlbumPhoto(albumId.value, itemId, current.version)
    if (!res.ok) {
      failure = res
      break
    }
    removed += 1
    if (res.coverCleared) coverCleared = true
  }
  busyAction.value = 'batch-remove'
  removeConfirmOpen.value = false
  busyAction.value = ''
  selectedIds.value = selectedIds.value.filter((id) => !ids.slice(0, removed).includes(id))

  if (failure) {
    handleActionError(failure)
    await loadAlbum(albumId.value)
    photosError.value = ''
    return
  }

  // 移出后重新拉取分页数据，保持列表与服务端一致
  await loadAlbum(albumId.value)
  await loadPhotos({ append: false })
  if (coverCleared) toast.success(t('album.removedCoverToast'))
  else toast.success(t('album.removedToast', { count: removed }))
}

/* ------------------------------ 编辑 / 删除 ------------------------------ */

function openEdit() {
  if (!canManage.value) {
    toast.error(t('album.editForbidden'))
    return
  }
  editOpen.value = true
}

async function confirmDeleteAlbum() {
  if (!album.value || busyAction.value) return
  busyAction.value = 'delete-album'
  const res = await deleteAlbum(albumId.value, album.value.version)
  busyAction.value = ''
  if (!res.ok) {
    deleteOpen.value = false
    handleActionError(res)
    return
  }
  deleteOpen.value = false
  toast.success(t('album.deletedToast'))
  await loadTrash()
  router.replace('/albums')
}

/* ------------------------------ 冲突与错误处理 ------------------------------ */

async function handleActionError(res) {
  const reason = res?.error?.reason
  if (reason === 'version-conflict' || reason === 'missing-base-version') {
    await loadAlbum(albumId.value)
    await loadPhotos({ append: false })
    toast.error(t('album.versionConflict'))
    return
  }
  if (reason === 'album-deleted' || reason === 'album-not-found') {
    delete state.albumDetails[String(albumId.value)]
    return
  }
  toast.error(errorText(reason, res?.error?.message))
}

/* ------------------------------ 查看器 ------------------------------ */

function closeViewer() {
  viewerOpen.value = false
  if (route.query.photo) {
    const query = { ...route.query }
    delete query.photo
    router.replace({ path: route.path, query })
  }
}

/* ------------------------------ 懒加载观察器 ------------------------------ */

function setupObserver() {
  if (typeof IntersectionObserver === 'undefined') return
  if (observer) observer.disconnect()
  if (!sentinelRef.value) return
  observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) loadMore()
  }, { rootMargin: '360px 0px' })
  observer.observe(sentinelRef.value)
}

/* ------------------------------ 生命周期与监听 ------------------------------ */

watch(albumId, async () => {
  resetLocalState()
  sort.value = 'captured_desc'
  await reloadAll()
  await nextTick()
  setupObserver()
})

watch(sort, async () => {
  clearSelection()
  photosError.value = ''
  await loadPhotos({ append: false })
})

watch([() => photos.value.length, sentinelRef], async () => {
  await nextTick()
  setupObserver()
})

onMounted(async () => {
  await reloadAll()
  await nextTick()
  setupObserver()
})

onBeforeUnmount(() => {
  cancelLongPress()
  if (observer) observer.disconnect()
  observer = null
})
</script>

<style scoped>
.back-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 18px;
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
  transition: color var(--dur-1) var(--ease);
}

.back-link:hover {
  color: var(--c-burgundy-800);
}

/* ------------------------------ Head ------------------------------ */

.album-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  flex-wrap: wrap;
}

.album-head__main {
  min-width: 0;
  flex: 1 1 420px;
}

.album-head__title {
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
  overflow-wrap: anywhere;
}

.album-head__desc {
  margin-top: 8px;
  max-width: 62ch;
  font-size: 14px;
  line-height: var(--lh-base);
  color: var(--c-ink-2);
  overflow-wrap: anywhere;
}

.album-head__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
}

.album-head__meta .dot {
  color: var(--c-line-strong);
}

.album-head__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.album-delete-btn {
  color: var(--c-danger);
}

.album-delete-btn:hover {
  background: var(--c-danger-bg);
}

.album-cover-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--c-ink-3);
}

.album-cover-row__label {
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--c-burgundy-50);
  border: 1px solid var(--c-burgundy-100);
  color: var(--c-burgundy-700);
  font-weight: var(--fw-medium);
}

.album-cover-row__state {
  max-width: 34ch;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.album-cover-row__state--none {
  color: var(--c-ink-3);
}

.detail-note {
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 14px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--c-bg-sunken);
  font-size: 12px;
  line-height: 1.5;
  color: var(--c-ink-2);
}

/* ------------------------------ Contributors ------------------------------ */

.contrib {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 22px;
  padding: 14px 0;
  border-top: 1px solid var(--c-line);
  border-bottom: 1px solid var(--c-line);
}

.contrib__label {
  font-size: 12px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--c-ink-3);
}

.contrib__list {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
}

.contrib__item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--c-ink);
}

.contrib__name {
  max-width: 16ch;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.contrib__count {
  font-size: 11px;
  color: var(--c-ink-3);
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: var(--r-full);
  background: var(--c-bg-sunken);
}

.contrib__empty {
  font-size: 13px;
  color: var(--c-ink-3);
}

/* ------------------------------ Toolbar ------------------------------ */

.album-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin: 20px 0 8px;
}

.album-sort {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.album-sort__label {
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
}

.album-sort__select {
  height: 36px;
  padding: 0 30px 0 10px;
  font-size: 13px;
  border-radius: 8px;
  width: auto;
  min-width: 172px;
}

.album-hint {
  font-size: 12px;
  color: var(--c-ink-3);
}

.album-hint__mobile {
  display: none;
}

/* ------------------------------ Photo grid ------------------------------ */

.photo-group {
  margin-top: 26px;
}

.photo-group__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.photo-group__title {
  font-size: var(--fs-h3);
  font-weight: var(--fw-semibold);
  letter-spacing: -0.01em;
  color: var(--c-ink);
}

.photo-group__count {
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
}

.photo-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  gap: 10px;
}

.photo-cell {
  position: relative;
  aspect-ratio: 1 / 1;
  border-radius: var(--r-card);
  overflow: hidden;
  background: var(--c-bg-sunken);
  isolation: isolate;
}

.photo-cell__main {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

.photo-cell__main :deep(.media-img) {
  transition: transform 420ms var(--ease);
}

.photo-cell:hover .photo-cell__main :deep(.media-img) {
  transform: scale(1.035);
}

.photo-cell.is-selected {
  outline: 2px solid var(--c-burgundy-800);
  outline-offset: -2px;
}

.photo-cell.is-selected :deep(.media-img) {
  transform: scale(0.94);
  border-radius: 8px;
}

.photo-cell.is-selecting .photo-cell__main {
  cursor: pointer;
}

.photo-cell__cover {
  position: absolute;
  left: 8px;
  bottom: 8px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(24, 14, 16, 0.62);
  color: #FAF7F3;
  font-size: 11px;
  line-height: 1.4;
  pointer-events: none;
}

.photo-cell__check {
  position: absolute;
  top: 8px;
  left: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  border: 1.5px solid rgba(250, 247, 243, 0.92);
  background: rgba(24, 14, 16, 0.28);
  color: #fff;
  opacity: 0;
  transition: opacity var(--dur-1) var(--ease), background-color var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease);
  z-index: 2;
}

.photo-cell:hover .photo-cell__check,
.photo-cell:focus-within .photo-cell__check,
.photo-cell__check:focus-visible,
.photo-cell.is-selecting .photo-cell__check {
  opacity: 1;
}

.photo-cell__check.is-on {
  opacity: 1;
  background: var(--c-burgundy-800);
  border-color: var(--c-burgundy-800);
}

.photo-cell__cover-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: rgba(24, 14, 16, 0.42);
  color: #FAF7F3;
  opacity: 0;
  transition: opacity var(--dur-1) var(--ease), background-color var(--dur-1) var(--ease);
  z-index: 2;
}

.photo-cell:hover .photo-cell__cover-btn,
.photo-cell__cover-btn:focus-visible {
  opacity: 1;
}

.photo-cell__cover-btn:hover {
  background: rgba(24, 14, 16, 0.72);
}

.photo-cell__cover-btn .spinner {
  width: 14px;
  height: 14px;
  border-width: 2px;
}

.photo-tile-skeleton {
  aspect-ratio: 1 / 1;
  border-radius: var(--r-card);
}

/* ------------------------------ Footer ------------------------------ */

.album-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-top: 32px;
  padding-top: 20px;
  border-top: 1px solid var(--c-line);
}

.album-foot__count {
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
}

.album-sentinel {
  height: 1px;
}

/* ------------------------------ Empty / Missing ------------------------------ */

.detail-empty,
.detail-missing {
  margin-top: 12px;
  padding: 64px 24px;
}

.detail-skeleton {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.detail-skeleton__title {
  width: 38%;
  height: 34px;
  border-radius: 8px;
}

.detail-skeleton__line {
  width: 52%;
  height: 16px;
  border-radius: 6px;
}

.detail-skeleton__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  gap: 10px;
  margin-top: 20px;
}

.detail-skeleton__tile {
  aspect-ratio: 1 / 1;
  border-radius: var(--r-card);
}

/* ------------------------------ Batch bar ------------------------------ */

.batch-bar {
  position: fixed;
  bottom: 26px;
  left: calc(50% + var(--sidebar-w) / 2);
  transform: translateX(-50%);
  z-index: var(--z-dock);
  display: flex;
  align-items: center;
  gap: 16px;
  max-width: calc(100vw - var(--sidebar-w) - 48px);
  padding: 10px 12px 10px 18px;
  border-radius: var(--r-lg);
  background: rgba(255, 255, 255, 0.97);
  border: 1px solid var(--c-line);
  box-shadow: var(--shadow-2);
  animation: batch-in var(--dur-2) var(--ease);
}

@keyframes batch-in {
  from { opacity: 0; transform: translate(-50%, 10px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}

.batch-bar__count {
  font-size: 13px;
  font-weight: var(--fw-medium);
  color: var(--c-ink);
  white-space: nowrap;
}

.batch-bar__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* ------------------------------ Mobile ------------------------------ */

@media (max-width: 1023px) {
  .back-link {
    display: none;
  }

  .album-head {
    flex-direction: column;
    gap: 14px;
  }

  .album-head__main {
    flex: none;
    width: 100%;
  }

  .album-head__title {
    font-size: var(--fs-h2);
  }

  .album-head__actions {
    width: 100%;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }

  .album-head__actions .btn {
    min-height: 42px;
  }

  .album-head__actions .btn--primary {
    grid-column: 1 / -1;
    order: -1;
  }

  .album-delete-btn {
    grid-column: 1 / -1;
  }

  .contrib {
    margin-top: 16px;
    padding: 12px 0;
    gap: 8px;
  }

  .contrib__list {
    gap: 6px 12px;
  }

  .album-toolbar {
    margin: 14px 0 4px;
  }

  .album-hint__desktop {
    display: none;
  }

  .album-hint__mobile {
    display: inline;
  }

  .photo-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 3px;
  }

  .photo-cell {
    border-radius: 4px;
  }

  .photo-cell__check {
    opacity: 1;
    width: 20px;
    height: 20px;
    top: 5px;
    left: 5px;
    background: rgba(24, 14, 16, 0.2);
  }

  .photo-cell__cover-btn {
    display: none;
  }

  .photo-cell__cover {
    display: none;
  }

  .photo-group {
    margin-top: 20px;
  }

  .photo-group__title {
    font-size: 16px;
  }

  .batch-bar {
    left: 10px;
    right: 10px;
    bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom) + 10px);
    transform: none;
    max-width: none;
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    padding: 10px 12px;
    animation: batch-in-mobile var(--dur-2) var(--ease);
  }

  @keyframes batch-in-mobile {
    from { opacity: 0; transform: translateY(12px); }
    to { opacity: 1; transform: none; }
  }

  .batch-bar__actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }

  .batch-bar__actions .btn {
    width: 100%;
  }

  .batch-bar__actions .btn--ghost {
    grid-column: 1 / -1;
  }

  .album-foot {
    flex-direction: column;
    align-items: stretch;
    gap: 12px;
  }

  .album-foot .btn {
    width: 100%;
  }
}
.album-hero { border-radius: var(--r-card); overflow: hidden; aspect-ratio: 21 / 8; margin-bottom: 26px; background: var(--c-bg-sunken); }
.album-hero :deep(.media-img) { width: 100%; height: 100%; object-fit: cover; object-position: center 30%; }
@media (max-width: 1023px) { .album-hero { aspect-ratio: 16 / 9; } }

/* M03 手机详情：贡献成员横滑、工具栏换行、标题长文本不断版 */
@media (max-width: 767px) {
  .album-hero { border-radius: var(--r-photo); margin-bottom: 18px; }
  .album-head__title, .album-head__desc { overflow-wrap: anywhere; }
  .contrib__list { flex-wrap: nowrap; overflow-x: auto; padding-bottom: 4px; -webkit-overflow-scrolling: touch; }
  .contrib__item { flex: none; }
  .album-toolbar { flex-wrap: wrap; gap: 8px; }
  .album-sort__select { min-height: 40px; max-width: 100%; }
  .back-link { min-height: 40px; }
}
@media (min-width: 768px) and (max-width: 1023px) {
  .photo-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
}
</style>
