<template>
  <main class="yq-scope yq-page" :data-theme="theme">
    <RouterLink class="yq-back" to="/yingqin/albums">‹ {{ t('album.backToAlbums') }}</RouterLink>
    <h1>{{ t('albums.tabTrash') }}</h1>
    <TrashPanel />
  </main>
</template>
<script setup>
import TrashPanel from '../album/TrashPanel.vue'
import { theme } from '../theme.js'
import { t } from '../i18n/index.js'
</script>
<style scoped>
.yq-page{max-width:var(--content-max);margin:0 auto;padding:32px;min-height:100vh}
.yq-back{color:var(--c-burgundy-800);text-decoration:none}
h1{font-size:var(--fs-h1)}
@media (max-width:767px){.yq-page{padding:20px 16px}}
</style>
