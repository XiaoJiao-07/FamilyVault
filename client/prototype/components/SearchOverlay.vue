<template>
  <Teleport to="body">
    <div v-if="state.searchOpen" class="search-layer" @click.self="close">
      <div class="search-panel" role="dialog" aria-modal="true" :aria-label="$t('search.title')">
        <div class="search-bar">
          <Icon name="search" :size="19" />
          <input
            ref="inputRef"
            v-model="query"
            class="search-input"
            type="search"
            enterkeyhint="search"
            :placeholder="$t('search.placeholder')"
            :aria-label="$t('search.placeholder')"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
          />
          <button type="button" class="icon-btn search-close" :aria-label="$t('search.close')" @click="close">
            <Icon name="close" :size="18" />
          </button>
        </div>

        <div class="search-body">
          <p v-if="!keyword" class="search-hint">
            <Icon name="search" :size="18" />
            <span>{{ $t('search.hint') }}</span>
          </p>

          <template v-else>
            <p v-if="!hasResults" class="search-empty">{{ $t('search.noResults', { query: keyword }) }}</p>

            <section v-if="albums.length" class="search-section">
              <h3 class="search-section__title">{{ $t('search.albums') }}</h3>
              <button
                v-for="album in albums"
                :key="`album-${album.id}`"
                type="button"
                class="search-row"
                @click="go(`/albums/${album.id}`)"
              >
                <span class="search-row__thumb">
                  <MediaImage
                    :src="albumCoverSrc(album)"
                    :filename="album.cover?.filename || ''"
                    alt=""
                  />
                </span>
                <span class="search-row__text">
                  <strong>{{ album.name }}</strong>
                  <small>{{ $t('search.albumMeta', { count: album.itemCount }) }}</small>
                </span>
              </button>
            </section>

            <section v-if="photos.length" class="search-section">
              <h3 class="search-section__title">{{ $t('search.photos') }}</h3>
              <button
                v-for="photo in photos"
                :key="`photo-${photo.albumId}-${photo.id}`"
                type="button"
                class="search-row"
                @click="go(`/albums/${photo.albumId}?photo=${photo.id}`)"
              >
                <span class="search-row__thumb">
                  <MediaImage :src="photo.media?.url" :filename="photo.media?.filename" alt="" />
                </span>
                <span class="search-row__text">
                  <strong>{{ photo.media?.originalName || photo.media?.filename || $t('nav.albums') }}</strong>
                  <small>{{ $t('search.photoMeta', { album: photo.albumName, date: formatDate(photo.capturedAt || photo.addedAt) }) }}</small>
                </span>
              </button>
            </section>

            <section v-if="members.length" class="search-section">
              <h3 class="search-section__title">{{ $t('search.members') }}</h3>
              <button
                v-for="member in members"
                :key="`member-${member.userId}`"
                type="button"
                class="search-row"
                @click="go('/members')"
              >
                <span class="avatar avatar--md search-row__avatar">{{ initials(member.displayName || member.username) }}</span>
                <span class="search-row__text">
                  <strong>{{ member.displayName || member.username }}</strong>
                  <small>{{ $t('search.memberMeta', { role: member.role === 'owner' ? $t('role.owner') : $t('role.member'), username: member.username }) }}</small>
                </span>
              </button>
            </section>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import Icon from './Icon.vue'
import MediaImage from './MediaImage.vue'
import { state } from '../lib/store.js'
import { formatDate, initials } from '../lib/format.js'

const router = useRouter()
const query = ref('')
const inputRef = ref(null)

const keyword = computed(() => query.value.trim().toLowerCase())

const albums = computed(() => {
  if (!keyword.value) return []
  return state.albums
    .filter((album) => {
      const haystack = `${album.name || ''} ${album.description || ''}`.toLowerCase()
      return haystack.includes(keyword.value)
    })
    .slice(0, 5)
})

const photos = computed(() => {
  if (!keyword.value) return []
  return state.allPhotos
    .filter((photo) => {
      const haystack = `${photo.albumName || ''} ${photo.media?.originalName || ''} ${photo.uploadedBy?.displayName || ''}`.toLowerCase()
      return haystack.includes(keyword.value)
    })
    .slice(0, 8)
})

const members = computed(() => {
  if (!keyword.value) return []
  return (state.family?.members || [])
    .filter((member) => `${member.displayName || ''} ${member.username || ''}`.toLowerCase().includes(keyword.value))
    .slice(0, 6)
})

const hasResults = computed(() => albums.value.length + photos.value.length + members.value.length > 0)

function albumCoverSrc(album) {
  if (album.cover?.url) return album.cover.url
  const first = state.allPhotos.find((photo) => Number(photo.albumId) === Number(album.id))
  return first?.media?.url || ''
}

function close() {
  state.searchOpen = false
}

function go(path) {
  close()
  router.push(path)
}

function onKeydown(event) {
  if (event.key === 'Escape' && state.searchOpen) {
    event.stopPropagation()
    close()
  }
}

watch(() => state.searchOpen, async (open) => {
  if (open) {
    query.value = ''
    await nextTick()
    inputRef.value?.focus()
  }
})

onMounted(() => window.addEventListener('keydown', onKeydown))
onUnmounted(() => window.removeEventListener('keydown', onKeydown))
</script>

<style scoped>
.search-layer {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  background: rgba(24, 16, 18, 0.4);
  backdrop-filter: blur(2px);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 96px 16px 24px;
}

.search-panel {
  width: min(640px, 100%);
  max-height: min(72vh, 640px);
  display: flex;
  flex-direction: column;
  background: var(--c-surface);
  border-radius: var(--r-lg);
  box-shadow: var(--shadow-3);
  overflow: hidden;
}

.search-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 12px 12px 18px;
  border-bottom: 1px solid var(--c-line);
  color: var(--c-ink-3);
}

.search-input {
  flex: 1;
  min-width: 0;
  height: 40px;
  border: none;
  outline: none;
  background: transparent;
  font-size: 16px;
  color: var(--c-ink);
}

.search-input::placeholder {
  color: var(--c-ink-3);
}

.search-input::-webkit-search-cancel-button {
  display: none;
}

.search-body {
  overflow-y: auto;
  padding: 8px 8px 16px;
}

.search-hint,
.search-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 40px 16px;
  color: var(--c-ink-2);
  font-size: var(--fs-aux);
  text-align: center;
}

.search-section {
  padding: 8px 0 4px;
}

.search-section__title {
  padding: 4px 12px 6px;
  font-size: 12px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--c-ink-3);
}

.search-row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 8px 12px;
  border-radius: var(--r-btn);
  text-align: left;
  transition: background-color var(--dur-1) var(--ease);
}

.search-row:hover {
  background: var(--c-bg);
}

.search-row__thumb {
  width: 44px;
  height: 44px;
  border-radius: 10px;
  overflow: hidden;
  flex: none;
  background: var(--c-bg-sunken);
}

.search-row__avatar {
  flex: none;
  margin: 0 4px;
}

.search-row__text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.4;
}

.search-row__text strong {
  font-size: 14px;
  font-weight: var(--fw-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.search-row__text small {
  font-size: 12px;
  color: var(--c-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 767px) {
  .search-layer {
    padding: 0;
    background: var(--c-bg);
    align-items: stretch;
  }

  .search-panel {
    width: 100%;
    max-height: none;
    height: 100%;
    border-radius: 0;
    box-shadow: none;
    padding-top: env(safe-area-inset-top);
  }

  .search-row {
    padding: 10px 12px;
  }
}
</style>
