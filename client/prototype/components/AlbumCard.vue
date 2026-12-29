<template>
  <router-link :to="`/albums/${album.id}`" class="album-card">
    <div class="album-card__cover">
      <MediaImage
        v-if="coverSrc"
        :src="coverSrc"
        :filename="coverFilename"
        :alt="album.name"
        loading="lazy"
      />
      <span v-else class="album-card__placeholder">
        <Icon name="photos" :size="26" />
        <em>{{ $t('albums.cardNoCover') }}</em>
      </span>
      <span class="album-card__veil" aria-hidden="true"></span>
    </div>
    <div class="album-card__body">
      <h3 class="album-card__name">{{ album.name }}</h3>
      <p class="album-card__meta">
        <span>{{ $t('albums.cardPhotoCount', { count: album.itemCount }) }}</span>
        <span class="album-card__dot" aria-hidden="true">·</span>
        <span>{{ $t('albums.cardUpdated', { date: formatRelative(album.updatedAt) }) }}</span>
      </p>
    </div>
  </router-link>
</template>

<script setup>
import { computed } from 'vue'
import Icon from './Icon.vue'
import MediaImage from './MediaImage.vue'
import { state } from '../lib/store.js'
import { formatRelative } from '../lib/format.js'

const props = defineProps({
  album: { type: Object, required: true }
})

// 封面优先使用相册设置的封面；未设置时以相册内最近的照片作为展示图（真实数据）
const fallbackPhoto = computed(() =>
  state.allPhotos.find((photo) => Number(photo.albumId) === Number(props.album.id)) || null
)
const coverSrc = computed(() => props.album.cover?.url || fallbackPhoto.value?.media?.url || '')
const coverFilename = computed(() => props.album.cover?.filename || fallbackPhoto.value?.media?.filename || '')
</script>

<style scoped>
.album-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.album-card__cover {
  position: relative;
  aspect-ratio: 4 / 3;
  border-radius: var(--r-photo);
  overflow: hidden;
  background: var(--c-bg-sunken);
  border: 1px solid rgba(29, 29, 31, 0.05);
}

.album-card__cover :deep(.media-img) {
  transition: transform 420ms var(--ease);
}

.album-card:hover .album-card__cover :deep(.media-img) {
  transform: scale(1.035);
}

.album-card__veil {
  position: absolute;
  inset: 0;
  background: rgba(24, 14, 16, 0);
  transition: background-color var(--dur-2) var(--ease);
  pointer-events: none;
}

.album-card:hover .album-card__veil {
  background: rgba(24, 14, 16, 0.14);
}

.album-card__placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 100%;
  background: var(--c-burgundy-50);
  color: var(--c-burgundy-700);
}

.album-card__placeholder em {
  font-style: normal;
  font-size: 12px;
  color: var(--c-ink-3);
}

.album-card__body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 2px;
}

.album-card__name {
  font-size: 16px;
  font-weight: var(--fw-medium);
  line-height: 1.4;
  letter-spacing: -0.01em;
  color: var(--c-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.album-card__meta {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
  line-height: 1.5;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.album-card__meta span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.album-card__dot {
  flex: none;
}
</style>
