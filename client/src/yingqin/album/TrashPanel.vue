<template>
  <section class="yq-trash">
    <p class="yq-trash__hint">{{ owner ? t('trash.ownerHint') : t('trash.memberHint') }}</p>
    <p v-if="notice" class="yq-trash__notice" role="status">{{ notice }}</p>
    <LoadingState v-if="loading" />
    <ErrorState v-else-if="error" :title="t('albums.loadFailed')" :desc="error" :retry-text="t('common.retry')" @retry="reload" />
    <EmptyState v-else-if="!albumState.trash.albums.length && !albumState.trash.items.length"
      :title="t('trash.emptyTitle')" :desc="t('trash.emptyDesc')" />
    <template v-else>
      <h3>{{ t('trash.albumsSection') }} · {{ albumState.trash.albums.length }}</h3>
      <ul class="yq-trash__list">
        <li v-for="a in albumState.trash.albums" :key="`a-${a.id}`">
          <MediaImage class="yq-trash__thumb" :src="a.cover?.url || ''" :filename="a.cover?.filename || ''" :alt="a.name" />
          <span class="yq-trash__main"><strong>{{ a.name }}</strong>
            <small>{{ t('trash.photoCount', { count: a.itemCount || 0 }) }} · {{ a.deletedAt || '' }}</small></span>
          <button v-if="owner" type="button" :disabled="busy === `a-${a.id}`" @click="restoreAlbum(a)">
            {{ t('trash.restoreAlbum') }}
          </button>
          <small v-else>{{ t('trash.memberCannotRestoreAlbum') }}</small>
        </li>
      </ul>
      <h3>{{ t('trash.itemsSection') }} · {{ albumState.trash.items.length }}</h3>
      <ul class="yq-trash__list">
        <li v-for="item in albumState.trash.items" :key="`i-${item.id}`">
          <MediaImage class="yq-trash__thumb" :src="item.media?.url || ''" :filename="item.media?.filename || ''"
            :alt="item.media?.originalName || ''" />
          <span class="yq-trash__main"><strong>{{ item.media?.originalName || item.media?.filename }}</strong>
            <small>{{ item.deletedAt || '' }}</small></span>
          <button type="button" :disabled="busy === `i-${item.id}`" @click="restoreItem(item)">
            {{ t('trash.restorePhoto') }}
          </button>
        </li>
      </ul>
    </template>
  </section>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import MediaImage from '../components/MediaImage.vue'
import LoadingState from '../components/LoadingState.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorState from '../components/ErrorState.vue'
import { albumState, loadTrash, loadRole, isOwner, restoreTrashAlbum, restoreTrashItem } from './albumStore.js'
import { t } from '../i18n/index.js'

const loading = ref(true); const error = ref(''); const notice = ref(''); const busy = ref('')
const owner = computed(() => isOwner())
async function reload() {
  loading.value = true; error.value = ''
  try { await loadRole(); await loadTrash() }
  catch (e) { error.value = e?.message || 'load-failed' }
  finally { loading.value = false }
}
async function restoreAlbum(a) {
  busy.value = `a-${a.id}`; notice.value = ''
  try { await restoreTrashAlbum(a.id); notice.value = t('trash.restoredAlbumToast', { name: a.name }) }
  catch (e) { notice.value = e?.message || t('trash.restoreFailed') }
  finally { busy.value = '' }
}
async function restoreItem(item) {
  busy.value = `i-${item.id}`; notice.value = ''
  try { await restoreTrashItem(item.albumId, item.id); notice.value = t('trash.restoredPhotoToast') }
  catch (e) { notice.value = e?.message || t('trash.restoreFailed') }
  finally { busy.value = '' }
}
onMounted(reload)
</script>

<style scoped>
.yq-trash__hint{color:var(--c-ink-2)}
.yq-trash__notice{color:var(--c-warning)}
.yq-trash__list{list-style:none;padding:0}
.yq-trash__list li{display:flex;align-items:center;gap:14px;padding:12px 0;border-top:1px solid var(--c-line)}
.yq-trash__thumb{width:64px;height:64px;border-radius:var(--r-photo);overflow:hidden;flex:none}
.yq-trash__main{flex:1;display:flex;flex-direction:column;min-width:0}
.yq-trash__main small{color:var(--c-ink-3)}
.yq-trash button{min-height:44px;border:0;border-radius:var(--r-btn);background:var(--c-burgundy-800);color:#FAF7F3;padding:8px 16px;cursor:pointer}
.yq-trash button:disabled{opacity:.55}
</style>
