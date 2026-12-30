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
    <!-- P2-01 刷新失败占位：明确反馈 + 可重试；span 避免在照片按钮内嵌套 button -->
    <template v-if="status === 'failed' && filename">
      <small class="media-fallback__text">{{ t('viewer.loadFailed') }}</small>
      <span
        class="media-fallback__retry"
        role="button"
        tabindex="0"
        @click.stop.prevent="retryRefresh"
        @keydown.enter.stop.prevent="retryRefresh"
        @keydown.space.stop.prevent="retryRefresh"
      >{{ refreshing ? t('album.loadingMore') : t('viewer.retryLoad') }}</span>
    </template>
  </span>
</template>

<script setup>
import { onBeforeUnmount, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { refreshMediaUrl } from '../business.js'
import { createSignedImageGuard } from '../album/signedImage.js'
import { t } from '../i18n/index.js'

// 签名图片三态（M06 补修 P2-01）：
// - 成功：换新签名链接继续加载；
// - 失效（切换照片/家庭/账号/销毁后旧请求迟到）：静默丢弃，不动当前图；
// - 失败：占位 + 失败文案 + 手动重试入口，不暴露物理路径。
const props = defineProps({
  src: { type: String, default: '' },
  filename: { type: String, default: '' },
  alt: { type: String, default: '' },
  loading: { type: String, default: 'lazy' }
})

const emit = defineEmits(['loaded', 'failed'])

const current = ref(props.src || '')
const status = ref(props.src ? 'loading' : 'empty')
const refreshing = ref(false)
let autoRetried = false
// 每次 src/filename 变化或组件销毁都递增代际，旧签名请求迟到不得覆盖当前图片
const guard = createSignedImageGuard()
onBeforeUnmount(() => guard.invalidate())

watch(() => [props.src, props.filename], ([value]) => {
  guard.next()
  current.value = value || ''
  status.value = value ? 'loading' : 'empty'
  autoRetried = false
  refreshing.value = false
})

async function attemptRefresh() {
  const filename = props.filename
  refreshing.value = true
  const result = await guard.refresh(filename, refreshMediaUrl)
  if (result.status === 'stale' || filename !== props.filename) return 'stale'
  refreshing.value = false
  if (result.status === 'ok' && result.url !== current.value) {
    current.value = result.url
    status.value = 'loading'
    return 'ok'
  }
  // 失败或换回同一链接：占位反馈，保留手动重试
  status.value = 'failed'
  emit('failed')
  return 'failed'
}

async function onError() {
  if (status.value === 'failed' || refreshing.value) return
  if (!autoRetried && props.filename) {
    autoRetried = true
    await attemptRefresh()
    return
  }
  status.value = 'failed'
  emit('failed')
}

async function retryRefresh() {
  if (refreshing.value || !props.filename) return
  autoRetried = true
  await attemptRefresh()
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
  flex-direction: column;
  gap: 6px;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 8px;
  box-sizing: border-box;
  text-align: center;
  color: var(--c-ink-3, #737377);
  background: var(--c-bg-sunken, #F2F2F0);
}

.media-fallback__text {
  font-size: 12px;
  line-height: 1.4;
}

.media-fallback__retry {
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  padding: 4px 14px;
  border: 1px solid var(--c-line-strong, #C9C9C4);
  border-radius: 999px;
  background: var(--c-surface, #FFFFFF);
  color: var(--c-ink, #1D1D1F);
  font-size: 13px;
  cursor: pointer;
}
</style>
