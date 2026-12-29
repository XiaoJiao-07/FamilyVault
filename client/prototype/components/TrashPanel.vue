<template>
  <div class="trash-panel">
    <div class="trash-top">
      <p class="aux muted">{{ isOwner ? $t('trash.ownerHint') : $t('trash.memberHint') }}</p>
      <button type="button" class="btn btn--ghost btn--sm" :disabled="state.trash.loading" @click="reload">
        <span v-if="state.trash.loading" class="spinner"></span>
        <Icon v-else name="refresh" :size="15" />
        <span>{{ $t('common.refresh') }}</span>
      </button>
    </div>

    <div v-if="state.trash.loading && !state.trash.loaded" class="trash-skeleton">
      <div class="skeleton" style="height: 76px"></div>
      <div class="skeleton" style="height: 76px"></div>
      <div class="skeleton" style="height: 76px"></div>
    </div>

    <div v-else-if="isEmpty" class="empty trash-empty">
      <span class="empty__icon"><Icon name="trash" :size="24" /></span>
      <h3 class="empty__title">{{ $t('trash.emptyTitle') }}</h3>
      <p class="empty__desc">{{ $t('trash.emptyDesc') }}</p>
    </div>

    <template v-else>
      <section class="trash-section">
        <div class="section-head">
          <h3 class="section-title">{{ $t('trash.albumsSection') }}</h3>
          <span class="aux muted">{{ state.trash.albums.length }}</span>
        </div>
        <p v-if="!state.trash.albums.length" class="aux muted-soft trash-none">{{ $t('trash.albumsEmpty') }}</p>
        <ul v-else class="trash-list">
          <li v-for="album in state.trash.albums" :key="`album-${album.id}`" class="trash-row">
            <span class="trash-row__thumb">
              <MediaImage v-if="album.cover?.url" :src="album.cover.url" :filename="album.cover.filename" alt="" />
              <Icon v-else name="photos" :size="22" />
            </span>
            <div class="trash-row__info">
              <strong class="trash-row__name">{{ album.name }}</strong>
              <p class="aux muted">
                {{ $t('trash.photoCount', { count: album.itemCount }) }}
                <span aria-hidden="true">·</span>
                {{ $t('trash.deletedAt', { date: formatRelative(album.deletedAt) }) }}
              </p>
              <p class="aux muted-soft">
                {{ $t('album.metaCreatedBy', { name: album.createdBy?.displayName || $t('common.unknown') }) }}
              </p>
            </div>
            <div class="trash-row__action">
              <button
                v-if="isOwner"
                type="button"
                class="btn btn--secondary btn--sm"
                :disabled="busyKey === `album-${album.id}`"
                @click="restoreAlbumRow(album)"
              >
                <span v-if="busyKey === `album-${album.id}`" class="spinner"></span>
                <Icon v-else name="refresh" :size="15" />
                <span>{{ $t('trash.restoreAlbum') }}</span>
              </button>
              <span v-else class="aux muted-soft trash-hint">{{ $t('trash.memberCannotRestoreAlbum') }}</span>
            </div>
          </li>
        </ul>
      </section>

      <section class="trash-section">
        <div class="section-head">
          <h3 class="section-title">{{ $t('trash.itemsSection') }}</h3>
          <span class="aux muted">{{ state.trash.items.length }}</span>
        </div>
        <p v-if="!state.trash.items.length" class="aux muted-soft trash-none">{{ $t('trash.itemsEmpty') }}</p>
        <ul v-else class="trash-list">
          <li v-for="item in state.trash.items" :key="`item-${item.id}`" class="trash-row">
            <span class="trash-row__thumb trash-row__thumb--photo">
              <MediaImage :src="item.media?.url" :filename="item.media?.filename" alt="" />
            </span>
            <div class="trash-row__info">
              <strong class="trash-row__name">{{ item.media?.originalName || item.media?.filename }}</strong>
              <p class="aux muted">
                {{ $t('trash.fromAlbum', { name: albumNameOf(item.albumId) }) }}
              </p>
              <p class="aux muted-soft">
                {{ item.uploadedBy?.displayName || $t('common.unknown') }}
                <span aria-hidden="true">·</span>
                {{ $t('trash.deletedAt', { date: formatRelative(item.deletedAt) }) }}
              </p>
              <p v-if="isAlbumDeleted(item.albumId)" class="aux trash-blocked">
                <Icon name="info" :size="13" />
                <span>{{ $t('trash.albumBlockedHint') }}</span>
              </p>
            </div>
            <div class="trash-row__action">
              <button
                type="button"
                class="btn btn--secondary btn--sm"
                :disabled="busyKey === `item-${item.id}` || isAlbumDeleted(item.albumId)"
                @click="restoreItemRow(item)"
              >
                <span v-if="busyKey === `item-${item.id}`" class="spinner"></span>
                <Icon v-else name="refresh" :size="15" />
                <span>{{ $t('trash.restorePhoto') }}</span>
              </button>
            </div>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import Icon from './Icon.vue'
import MediaImage from './MediaImage.vue'
import { state, isOwner, loadTrash, restoreAlbum, restoreAlbumPhoto } from '../lib/store.js'
import { formatRelative } from '../lib/format.js'
import { errorText, t } from '../i18n/index.js'
import { toast } from '../lib/toast.js'

const busyKey = ref('')

const isEmpty = computed(() => state.trash.loaded && !state.trash.albums.length && !state.trash.items.length)

const deletedAlbumIds = computed(() => new Set(state.trash.albums.map((album) => Number(album.id))))

function isAlbumDeleted(albumId) {
  return deletedAlbumIds.value.has(Number(albumId))
}

function albumNameOf(albumId) {
  const inActive = state.albums.find((album) => Number(album.id) === Number(albumId))
  if (inActive) return inActive.name
  const inTrash = state.trash.albums.find((album) => Number(album.id) === Number(albumId))
  if (inTrash) return inTrash.name
  return `#${albumId}`
}

async function reload() {
  await loadTrash()
}

async function restoreAlbumRow(album) {
  if (busyKey.value) return
  busyKey.value = `album-${album.id}`
  const result = await restoreAlbum(album.id)
  busyKey.value = ''
  if (!result.ok) {
    toast.error(errorText(result.error?.reason, result.error?.message))
    return
  }
  toast.success(t('trash.restoredAlbumToast', { name: album.name }))
}

async function restoreItemRow(item) {
  if (busyKey.value) return
  busyKey.value = `item-${item.id}`
  const result = await restoreAlbumPhoto(item.albumId, item.id)
  busyKey.value = ''
  if (!result.ok) {
    toast.error(errorText(result.error?.reason, result.error?.message))
    return
  }
  toast.success(t('trash.restoredPhotoToast'))
}

onMounted(() => {
  loadTrash()
})
</script>

<style scoped>
.trash-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 20px;
  flex-wrap: wrap;
}

.trash-skeleton {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.trash-empty {
  padding: 56px 24px;
}

.trash-section + .trash-section {
  margin-top: 34px;
}

.trash-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.trash-row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px;
  border-radius: var(--r-card);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
}

.trash-row__thumb {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 64px;
  height: 64px;
  border-radius: 10px;
  overflow: hidden;
  background: var(--c-bg-sunken);
  color: var(--c-ink-3);
  flex: none;
}

.trash-row__thumb--photo {
  width: 56px;
  height: 56px;
}

.trash-row__info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  line-height: 1.5;
}

.trash-row__name {
  font-size: 15px;
  font-weight: var(--fw-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.trash-row__action {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
}

.trash-hint {
  max-width: 15ch;
  text-align: right;
  font-size: 12px;
  line-height: 1.45;
}

.trash-blocked {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--c-warning);
  font-size: 12px;
  margin-top: 2px;
}

.trash-none {
  padding: 10px 2px;
}

@media (max-width: 767px) {
  .trash-row {
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 10px 12px;
  }

  .trash-row__thumb {
    width: 56px;
    height: 56px;
  }

  .trash-row__info {
    flex: 1 1 calc(100% - 68px);
  }

  .trash-row__action {
    flex: 1 1 100%;
    justify-content: flex-start;
    padding-left: 68px;
  }

  .trash-row__action .btn {
    min-height: 40px;
  }

  .trash-hint {
    max-width: none;
    text-align: left;
  }
}
</style>
