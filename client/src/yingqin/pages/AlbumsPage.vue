<template>
  <main class="yq-scope yq-page" :data-theme="theme">
    <header class="yq-page__head">
      <div>
        <h1>{{ t('albums.title') }}</h1>
        <p>{{ t('albums.subtitle', { albums: albumState.albumsTotal, photos: albumState.allPhotosTotal }) }}</p>
      </div>
      <div class="yq-page__actions">
        <button type="button" class="yq-btn yq-btn--ghost" @click="toggleTheme">{{ theme === 'dark' ? '☀' : '☾' }}</button>
        <RouterLink class="yq-btn yq-btn--ghost" to="/yingqin/albums/trash">{{ t('albums.tabTrash') }}</RouterLink>
        <button type="button" class="yq-btn yq-btn--primary" @click="creating = !creating">{{ t('albums.newAlbum') }}</button>
      </div>
    </header>

    <form v-if="creating" class="yq-create" @submit.prevent="submitCreate">
      <input v-model.trim="newName" required maxlength="60" :placeholder="t('albums.newModalTitle')" />
      <input v-model.trim="newDesc" maxlength="200" :placeholder="t('common.optional')" />
      <button type="submit" class="yq-btn yq-btn--primary" :disabled="busy">{{ t('common.confirm') }}</button>
    </form>

    <div class="yq-tabs" role="tablist">
      <button type="button" :class="{ active: tab === 'albums' }" @click="tab = 'albums'">{{ t('albums.tabAlbums') }}</button>
      <button type="button" :class="{ active: tab === 'all' }" @click="tab = 'all'">{{ t('albums.tabAll') }}</button>
      <span class="yq-planned">{{ t('albums.aiClassify') }} · {{ t('nav.comingSoon') }}</span>
    </div>
    <input v-model.trim="query" class="yq-search" type="search" :placeholder="t('albums.searchPlaceholder')" />
    <p v-if="notice" class="yq-notice" role="status">{{ notice }}</p>

    <LoadingState v-if="loading" />
    <ErrorState v-else-if="error" :title="t('albums.loadFailed')" :desc="error" :retry-text="t('common.retry')" @retry="reload" />
    <template v-else-if="tab === 'albums'">
      <EmptyState v-if="!visibleAlbums.length" :title="t('albums.emptyTitle')" :desc="t('albums.emptyDesc')" />
      <div class="yq-grid yq-grid--albums">
        <RouterLink v-for="a in visibleAlbums" :key="a.id" class="yq-card" :to="`/yingqin/albums/${a.id}`">
          <MediaImage class="yq-card__cover" :src="a.cover?.url || ''" :filename="a.cover?.filename || ''" :alt="a.name" />
          <strong>{{ a.name }}</strong>
          <small>{{ t('albums.cardPhotoCount', { count: a.itemCount || 0 }) }}</small>
        </RouterLink>
      </div>
      <p v-if="albumState.pageErrors.albums" class="yq-notice" role="alert">
        {{ t('albums.loadMoreFailed') }}
        <button type="button" class="yq-btn" @click="moreAlbums">{{ t('common.retry') }}</button>
      </p>
      <button v-else-if="albumState.albums.length < albumState.albumsTotal" type="button" class="yq-btn" @click="moreAlbums">
        {{ t('albums.loadMore') }}
      </button>
    </template>
    <template v-else>
      <EmptyState v-if="!visiblePhotos.length" :title="t('albums.allEmptyTitle')" :desc="t('albums.allEmptyDesc')" />
      <section v-for="g in groups" :key="g.key">
        <h2 class="yq-group">{{ g.key === 'unknown' ? t('album.groupUnknown') : g.key }}</h2>
        <div class="yq-grid yq-grid--photos">
          <button v-for="p in g.items" :key="photoIdentity(p)" type="button" class="yq-photo" @click="openViewer(p)">
            <MediaImage :src="p.media?.url || ''" :filename="p.media?.filename || ''" :alt="p.media?.originalName || ''" />
          </button>
        </div>
      </section>
      <p v-if="albumState.pageErrors.allPhotos" class="yq-notice" role="alert">
        {{ t('albums.photosLoadMoreFailed') }}
        <button type="button" class="yq-btn" @click="morePhotos">{{ t('common.retry') }}</button>
      </p>
      <button v-else-if="albumState.allPhotos.length < albumState.allPhotosTotal" type="button" class="yq-btn" @click="morePhotos">
        {{ t('albums.loadMore') }}
      </button>
    </template>

    <UploadPanel :album-id="albumState.albums[0]?.id || 0" @settled="reload" />
    <PhotoViewer :open="viewer.open" :items="viewer.items" :start-index="viewer.index" @close="viewer.open = false" />
  </main>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import MediaImage from '../components/MediaImage.vue'
import LoadingState from '../components/LoadingState.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorState from '../components/ErrorState.vue'
import PhotoViewer from '../album/PhotoViewer.vue'
import UploadPanel from '../album/UploadPanel.vue'
import { albumState, loadAlbums, loadAllPhotos, loadRole, createAlbum } from '../album/albumStore.js'
import { filterAlbums, filterPhotos, groupPhotosByMonth, flattenPhotoGroups, openViewerSnapshot, photoIdentity } from '../album/albumView.js'
import { theme, toggleTheme } from '../theme.js'
import { t } from '../i18n/index.js'

const tab = ref('albums'); const query = ref(''); const loading = ref(true)
const error = ref(''); const notice = ref(''); const busy = ref(false); const creating = ref(false)
const newName = ref(''); const newDesc = ref('')
const viewer = reactive({ open: false, items: [], index: 0 })
const visibleAlbums = computed(() => filterAlbums(albumState.albums, query.value))
const visiblePhotos = computed(() => filterPhotos(albumState.allPhotos, query.value))
const groups = computed(() => groupPhotosByMonth(visiblePhotos.value, { stampField: 'added' }))

async function reload() {
  loading.value = true; error.value = ''
  try { await loadRole(); await Promise.all([loadAlbums(1), loadAllPhotos(1)]) }
  catch (e) { error.value = e?.message || 'load-failed' }
  finally { loading.value = false }
}
async function moreAlbums() { try { await loadAlbums(albumState.albumsPage + 1) } catch { /* pageErrors 已记录 */ } }
async function morePhotos() { try { await loadAllPhotos(albumState.allPhotosPage + 1) } catch { /* pageErrors 已记录 */ } }
async function submitCreate() {
  busy.value = true
  try { await createAlbum(newName.value, newDesc.value); creating.value = false; newName.value = ''; newDesc.value = '' }
  catch (e) { notice.value = e?.message || t('album.saveFailed') }
  finally { busy.value = false }
}
function openViewer(photo) {
  const snap = openViewerSnapshot(flattenPhotoGroups(groups.value), photo)
  if (snap) Object.assign(viewer, { open: true, items: snap.items, index: snap.index })
}
onMounted(reload)
</script>

<style scoped>
.yq-page{max-width:var(--content-max);margin:0 auto;padding:32px;min-height:100vh}
.yq-page__head{display:flex;justify-content:space-between;gap:20px;align-items:flex-start;flex-wrap:wrap}
.yq-page__head h1{font-size:var(--fs-h1);margin:0 0 6px}
.yq-page__head p{margin:0;color:var(--c-ink-2)}
.yq-page__actions{display:flex;gap:10px;flex-wrap:wrap}
.yq-btn{min-height:44px;border:1px solid var(--c-line-strong);border-radius:var(--r-btn);background:var(--c-surface);color:var(--c-ink);padding:8px 18px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center}
.yq-btn--primary{background:var(--c-burgundy-800);border-color:var(--c-burgundy-800);color:#FAF7F3}
.yq-create{display:flex;gap:10px;flex-wrap:wrap;margin:20px 0}
.yq-create input,.yq-search{min-height:44px;border:1px solid var(--c-line-strong);border-radius:var(--r-input);background:var(--c-surface);color:var(--c-ink);padding:0 14px;font-size:16px}
.yq-search{width:100%;margin:16px 0 24px}
.yq-tabs{display:flex;gap:8px;align-items:center;margin-top:24px;flex-wrap:wrap}
.yq-tabs button{min-height:44px;border:0;border-radius:999px;background:transparent;color:var(--c-ink-2);padding:8px 18px;cursor:pointer}
.yq-tabs button.active{background:var(--c-burgundy-100);color:var(--c-burgundy-800);font-weight:600}
.yq-planned{color:var(--c-ink-3);font-size:var(--fs-aux)}
.yq-grid{display:grid;gap:18px}
.yq-grid--albums{grid-template-columns:repeat(auto-fill,minmax(240px,1fr))}
.yq-grid--photos{grid-template-columns:repeat(auto-fill,minmax(160px,1fr))}
.yq-card{display:flex;flex-direction:column;gap:6px;text-decoration:none;color:var(--c-ink);background:var(--c-surface);border:1px solid var(--c-line);border-radius:var(--r-card);padding:12px}
.yq-card small{color:var(--c-ink-3)}
.yq-card__cover{aspect-ratio:4/3;border-radius:var(--r-photo);overflow:hidden}
.yq-photo{border:0;padding:0;background:none;cursor:pointer;aspect-ratio:1;border-radius:var(--r-photo);overflow:hidden}
.yq-group{font-size:var(--fs-h3);margin:28px 0 14px}
.yq-notice{color:var(--c-warning);display:flex;gap:12px;align-items:center;flex-wrap:wrap}
@media (max-width:767px){.yq-page{padding:20px 16px}.yq-grid--albums{grid-template-columns:repeat(2,1fr);gap:12px}.yq-grid--photos{grid-template-columns:repeat(3,1fr);gap:6px}}
</style>
