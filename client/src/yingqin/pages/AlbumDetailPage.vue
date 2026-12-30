<template>
  <main class="yq-scope yq-page" :data-theme="theme">
    <RouterLink class="yq-back" to="/yingqin/albums">‹ {{ t('album.backToAlbums') }}</RouterLink>
    <p v-if="notice" class="yq-notice" role="status">{{ notice }}</p>
    <LoadingState v-if="loading" />
    <ErrorState v-else-if="error" :title="t('album.notFoundTitle')" :desc="error" :retry-text="t('common.retry')" @retry="reload" />
    <template v-else-if="album">
      <header class="yq-detail__head">
        <MediaImage v-if="album.cover" class="yq-detail__cover" :src="album.cover.url || ''"
          :filename="album.cover.filename || ''" :alt="album.name" />
        <div>
          <h1>{{ album.name }}</h1>
          <p v-if="album.description">{{ album.description }}</p>
          <p class="yq-detail__meta">
            {{ t('album.metaPhotos', { count: albumState.detailTotal }) }} ·
            {{ t('album.metaCreatedBy', { name: album.createdBy?.displayName || album.createdBy?.username || '—' }) }}
          </p>
          <p v-if="contributors.length" class="yq-detail__meta">
            {{ t('album.contributors') }}：{{ contributors.join('、') }}
          </p>
          <div v-if="canManage" class="yq-detail__actions">
            <button type="button" class="yq-btn" @click="editing = !editing">{{ t('album.edit') }}</button>
          </div>
        </div>
      </header>

      <form v-if="editing && canManage" class="yq-edit" @submit.prevent="submitEdit">
        <input v-model.trim="editName" required maxlength="60" />
        <input v-model.trim="editDesc" maxlength="200" />
        <button type="submit" class="yq-btn yq-btn--primary" :disabled="busy">{{ t('common.save') }}</button>
      </form>

      <div v-if="selected.length" class="yq-batch" role="toolbar">
        <span>{{ selected.length }}</span>
        <button v-if="canManage && selected.length === 1" type="button" class="yq-btn" @click="coverSelected">
          {{ t('album.setCover') }}
        </button>
        <button v-if="canRemoveSelected" type="button" class="yq-btn yq-btn--danger" @click="confirmRemove = true">
          {{ t('common.delete') }}
        </button>
        <button type="button" class="yq-btn" @click="selected = []">{{ t('common.cancel') }}</button>
      </div>

      <EmptyState v-if="!albumState.detailPhotos.length" :title="t('albums.allEmptyTitle')" :desc="t('albums.allEmptyDesc')" />
      <section v-for="g in groups" :key="g.key">
        <h2 class="yq-group">{{ g.key === 'unknown' ? t('album.groupUnknown') : g.key }}</h2>
        <div class="yq-grid">
          <div v-for="p in g.items" :key="albumItemIdentity(p)" class="yq-photo-wrap">
            <button type="button" class="yq-photo" @click="openViewer(p)">
              <MediaImage :src="p.media?.url || ''" :filename="p.media?.filename || ''" :alt="p.media?.originalName || ''" />
            </button>
            <label class="yq-check">
              <input type="checkbox" :checked="selectedIds.has(p.id)" @change="toggleSelect(p)" />
            </label>
          </div>
        </div>
      </section>
      <p v-if="albumState.pageErrors.detail" class="yq-notice" role="alert">
        {{ t('albums.photosLoadMoreFailed') }}
        <button type="button" class="yq-btn" @click="more">{{ t('common.retry') }}</button>
      </p>
      <button v-else-if="albumState.detailPhotos.length < albumState.detailTotal" type="button" class="yq-btn" @click="more">
        {{ t('albums.loadMore') }}
      </button>
      <UploadPanel :album-id="albumId" @settled="reload" />
    </template>

    <ConfirmDialog :open="confirmRemove" :title="t('common.confirmDelete')" tone="danger"
      @cancel="confirmRemove = false" @confirm="doRemove" />
    <PhotoViewer :open="viewer.open" :items="viewer.items" :start-index="viewer.index" @close="viewer.open = false" />
  </main>
</template>

<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import MediaImage from '../components/MediaImage.vue'
import LoadingState from '../components/LoadingState.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorState from '../components/ErrorState.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import PhotoViewer from '../album/PhotoViewer.vue'
import UploadPanel from '../album/UploadPanel.vue'
import { albumState, loadDetail, loadAlbums, loadRole, updateAlbum, setCover, removePhotos, isOwner } from '../album/albumStore.js'
import { groupPhotosByMonth, flattenPhotoGroups, openViewerSnapshot, albumItemIdentity } from '../album/albumView.js'
import { theme } from '../theme.js'
import { t } from '../i18n/index.js'

const route = useRoute()
const albumId = computed(() => Number(route.params.albumId))
const album = computed(() => (Number(albumState.detail?.id) === albumId.value ? albumState.detail : null))
const loading = ref(true); const error = ref(''); const notice = ref(''); const busy = ref(false)
let reloadSeq = 0
const editing = ref(false); const editName = ref(''); const editDesc = ref('')
const selected = ref([]); const confirmRemove = ref(false)
const viewer = reactive({ open: false, items: [], index: 0 })
const selectedIds = computed(() => new Set(selected.value.map((p) => p.id)))
const groups = computed(() => groupPhotosByMonth(albumState.detailPhotos))
const contributors = computed(() => [...new Set(albumState.detailPhotos
  .map((p) => p.uploadedBy?.displayName || p.uploadedBy?.username).filter(Boolean))])
const canManage = computed(() => isOwner()
  || Number(album.value?.createdBy?.id) === Number(albumState.identity?.userId))
const canRemoveSelected = computed(() => selected.value.every((p) => isOwner()
  || Number(p.uploadedBy?.id) === Number(albumState.identity?.userId)))

async function reload() {
  const seq = ++reloadSeq
  const targetId = albumId.value
  loading.value = true; error.value = ''; selected.value = []
  try {
    await loadRole(); await loadAlbums(1); await loadDetail(targetId, 1)
    if (seq !== reloadSeq) return // 已快速切到别的相册，旧结果不回写本页状态
    editName.value = album.value?.name || ''; editDesc.value = album.value?.description || ''
  } catch (e) { if (seq === reloadSeq) error.value = e?.message || 'load-failed' }
  finally { if (seq === reloadSeq) loading.value = false }
}
async function more() {
  try { await loadDetail(albumId.value, albumState.detailPage + 1) }
  catch { /* pageErrors.detail 已记录，列表保留可重试同页 */ }
}
async function submitEdit() {
  busy.value = true
  try { await updateAlbum(albumId.value, { name: editName.value, description: editDesc.value }); editing.value = false }
  catch (e) { notice.value = e?.message || t('album.saveFailed') }
  finally { busy.value = false }
}
function toggleSelect(p) {
  selected.value = selectedIds.value.has(p.id)
    ? selected.value.filter((x) => x.id !== p.id) : [...selected.value, p]
}
async function coverSelected() {
  const p = selected.value[0]
  if (!p) return
  try {
    await setCover(albumId.value, p.mediaId ?? p.media?.id)
    selected.value = []; notice.value = t('album.coverSetToast')
  } catch (e) { notice.value = e?.message || t('album.coverFailed') }
}
async function doRemove() {
  confirmRemove.value = false
  const items = [...selected.value]
  try {
    const r = await removePhotos(albumId.value, items)
    // 批量结果反馈：成功计数 + 失败保留选中可重试（P2-02）
    const failedIds = new Set((r.failed || []).map((f) => f.id))
    selected.value = items.filter((x) => failedIds.has(x.id))
    notice.value = r.failed?.length
      ? `${t('album.removedToast', { count: r.removed })}；${t('album.batchRemoveFailed', { failed: r.failed.length })}`
      : t('album.removedToast', { count: r.removed })
  } catch (e) { notice.value = e?.message || t('album.batchRemoveFailed', { failed: items.length }) }
}
function openViewer(photo) {
  const snap = openViewerSnapshot(flattenPhotoGroups(groups.value), photo)
  if (snap) Object.assign(viewer, { open: true, items: snap.items, index: snap.index })
}
watch(albumId, reload)
onMounted(reload)
</script>

<style scoped>
.yq-page{max-width:var(--content-max);margin:0 auto;padding:32px;min-height:100vh}
.yq-back{color:var(--c-burgundy-800);text-decoration:none}
.yq-detail__head{display:flex;gap:28px;margin:20px 0;flex-wrap:wrap}
.yq-detail__cover{width:min(480px,100%);aspect-ratio:16/10;border-radius:var(--r-card);overflow:hidden}
.yq-detail__head h1{font-size:var(--fs-h1);margin:0 0 8px}
.yq-detail__meta{color:var(--c-ink-2)}
.yq-btn{min-height:44px;border:1px solid var(--c-line-strong);border-radius:var(--r-btn);background:var(--c-surface);color:var(--c-ink);padding:8px 18px;cursor:pointer}
.yq-btn--primary{background:var(--c-burgundy-800);color:#FAF7F3;border-color:var(--c-burgundy-800)}
.yq-btn--danger{background:var(--c-danger);color:#fff;border-color:var(--c-danger)}
.yq-edit{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}
.yq-edit input{min-height:44px;border:1px solid var(--c-line-strong);border-radius:var(--r-input);background:var(--c-surface);color:var(--c-ink);padding:0 14px;font-size:16px}
.yq-batch{position:sticky;bottom:16px;z-index:5;display:flex;gap:10px;align-items:center;background:var(--c-surface);border:1px solid var(--c-line);border-radius:var(--r-lg);padding:12px 16px;box-shadow:var(--shadow-2)}
.yq-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px}
.yq-photo-wrap{position:relative}
.yq-photo{border:0;padding:0;background:none;cursor:pointer;width:100%;aspect-ratio:1;border-radius:var(--r-photo);overflow:hidden;display:block}
.yq-check{position:absolute;top:8px;left:8px;background:rgba(255,255,255,.9);border-radius:8px;padding:6px;line-height:0}
.yq-check input{width:20px;height:20px}
.yq-group{font-size:var(--fs-h3);margin:28px 0 14px}
.yq-notice{color:var(--c-warning);display:flex;gap:12px;align-items:center;flex-wrap:wrap}
@media (max-width:767px){.yq-page{padding:20px 16px}.yq-grid{grid-template-columns:repeat(3,1fr);gap:6px}}
</style>
