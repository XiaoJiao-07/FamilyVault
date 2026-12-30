<template>
  <img
    v-if="current && status !== 'failed'"
    class="media-img"
    :src="current"
    :alt="alt"
    :loading="loading"
    decoding="async"
    @load="onLoad"
    @error="onError"
  />
  <span v-else class="media-fallback" role="img" :aria-label="alt || 'photo'">
    <Icon name="image" :size="22" />
  </span>
</template>

<script setup>
import { onBeforeUnmount, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { refreshMediaUrl } from '../business.js'
import { createSignedImageGuard } from '../album/signedImage.js'

// 签名图片：正常情况下直接使用服务端返回的短时签名 URL；
// 签名过期（403）时仅重新换取一次签名链接后重试，失败则显示占位，不暴露物理路径。
const props = defineProps({
  src: { type: String, default: '' },
  filename: { type: String, default: '' },
  alt: { type: String, default: '' },
  loading: { type: String, default: 'lazy' }
})

const emit = defineEmits(['loaded', 'failed'])

const current = ref(props.src || '')
const status = ref(props.src ? 'loading' : 'empty')
let retried = false
// M06 签名异步隔离：每次 src/filename 变化或组件销毁都递增代际，
// 旧签名请求迟到返回不得覆盖当前照片/家庭/账号的图片。
const guard = createSignedImageGuard()
onBeforeUnmount(() => guard.invalidate())

watch(() => [props.src, props.filename], ([value]) => {
  guard.next()
  current.value = value || ''
  status.value = value ? 'loading' : 'empty'
  retried = false
})

async function onError() {
  if (status.value === 'failed') return
  if (!retried && props.filename) {
    retried = true
    const filename = props.filename
    const next = await guard.refresh(filename, refreshMediaUrl)
    if (next == null || filename !== props.filename) return
    if (next && next !== current.value) {
      current.value = next
      status.value = 'loading'
      return
    }
  }
  status.value = 'failed'
  emit('failed')
}

function onLoad(event) {
  status.value = 'loaded'
  emit('loaded', event)
}
</script>

<style scoped>
.media-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 18%;
  background: var(--c-bg-sunken, #F2F2F0);
}

.media-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  color: var(--c-ink-3, #737377);
  background: var(--c-bg-sunken, #F2F2F0);
}
</style>
