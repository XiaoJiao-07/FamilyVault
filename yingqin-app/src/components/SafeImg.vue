<template>
  <img :src="displaySrc" :alt="alt" loading="lazy" @error="onError" @load="onLoad" />
</template>

<script setup>
import { ref, watch, onUnmounted } from 'vue'
import { resolveSrc, isIdbSrc } from '../lib/idb.js'
import { resolveAsset } from '../assets/photos.js'

const props = defineProps({
  src: { type: String, default: '' },
  alt: { type: String, default: '' },
})
const emit = defineEmits(['load', 'error'])

// 加载失败降级占位（仅失败时出现，不作正式素材）：禁止随机图床兜底，失败只降级一次。
function placeholder(title) {
  const text = String(title || '映亲照片').slice(0, 18)
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="675" viewBox="0 0 900 675">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
    + `<stop offset="0" stop-color="#682337"/><stop offset="0.55" stop-color="#8A5A63"/><stop offset="1" stop-color="#B8AFA9"/>`
    + `</linearGradient></defs>`
    + `<rect width="900" height="675" fill="url(#g)"/>`
    + `<circle cx="450" cy="285" r="52" fill="none" stroke="rgba(255,255,255,.75)" stroke-width="6"/>`
    + `<path d="M330 470 L425 370 L505 445 L560 395 L640 470 Z" fill="rgba(255,255,255,.55)"/>`
    + `<text x="450" y="560" text-anchor="middle" font-family="'Noto Sans SC','PingFang SC',sans-serif" font-size="34" fill="rgba(255,255,255,.92)">${esc}</text>`
    + `</svg>`
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
}

const TRANSPARENT = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
const displaySrc = ref(TRANSPARENT)
let objectUrl = '' // 本组件由 idb: 还原出的地址，负责回收
let degraded = false // 当前 src 是否已降级过一次
let token = 0 // 防异步解析竞态

function revoke() {
  if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = '' }
}

async function apply(src) {
  const my = ++token
  degraded = false
  revoke()
  if (!src) { displaySrc.value = placeholder(props.alt); degraded = true; return }
  if (isIdbSrc(src)) {
    displaySrc.value = TRANSPARENT
    let url = null
    try { url = await resolveSrc(src) } catch (e) { url = null }
    if (my !== token) { if (url) URL.revokeObjectURL(url); return }
    if (url) { objectUrl = url; displaySrc.value = url }
    else { displaySrc.value = placeholder(props.alt); degraded = true; emit('error') }
    return
  }
  displaySrc.value = resolveAsset(src)
}

function onError() {
  if (degraded) return // 只降级一次，绝不无限重试
  degraded = true
  revoke()
  displaySrc.value = placeholder(props.alt)
  emit('error')
}
function onLoad(e) { emit('load', e) }

watch(() => props.src, (src) => apply(src), { immediate: true })
onUnmounted(() => { token++; revoke() })
</script>
