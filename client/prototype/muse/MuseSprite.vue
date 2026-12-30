<template>
  <!-- Muse 原始 SVG sprite：图标与 Logo 源码，页面内通过 <use href="#i-xxx"> 引用 -->
  <div class="muse-sprite" aria-hidden="true" v-html="MUSE_SPRITE"></div>
</template>

<script setup>
import { MUSE_SPRITE } from './sprite.js'
</script>

<style scoped>
.muse-sprite {
  position: absolute;
  width: 0;
  height: 0;
  overflow: hidden;
  pointer-events: none;
}
</style>
