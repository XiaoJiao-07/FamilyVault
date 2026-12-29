<template>
  <div class="page trash-page">
    <div class="page-head">
      <div>
        <h1 class="page-head__title">{{ $t('trash.title') }}</h1>
        <p class="page-head__sub">{{ $t('trash.subtitle') }}</p>
      </div>
    </div>

    <TrashPanel />
  </div>
</template>

<script setup>
import TrashPanel from '../components/TrashPanel.vue'
</script>
