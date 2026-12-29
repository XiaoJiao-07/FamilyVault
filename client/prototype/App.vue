<template>
  <router-view />
  <ToastHost />
</template>

<script setup>
import { onMounted, onUnmounted } from 'vue'
import ToastHost from './components/ToastHost.vue'

// 语言切换后同步文档标题（标题含页面名 + 品牌名）
function onLocaleChange() {
  // 语言切换由 setLocale 写入 <html lang>；标题在路由 afterEach 与切换处更新
}

onMounted(() => {
  window.addEventListener('kinvelin:locale', onLocaleChange)
})
onUnmounted(() => {
  window.removeEventListener('kinvelin:locale', onLocaleChange)
})
</script>

<style>
#app {
  min-height: 100%;
}
</style>
