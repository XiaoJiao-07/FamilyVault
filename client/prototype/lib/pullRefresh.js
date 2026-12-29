// 移动端下拉刷新：只在触屏、位于页面顶部且没有弹层/预览时生效。
// 触发阈值 64px，松手后执行 onRefresh，期间保持 48px 指示器高度。
import { onMounted, onUnmounted, ref } from 'vue'

const THRESHOLD = 64
const MAX_DISTANCE = 96

export function usePullToRefresh(onRefresh, { enabled = () => true } = {}) {
  const distance = ref(0)
  const refreshing = ref(false)

  let startY = null
  let tracking = false

  function blocked() {
    if (!enabled()) return true
    if (refreshing.value) return true
    if (window.scrollY > 0) return true
    // 有弹层、全屏预览或输入弹窗时不做下拉刷新
    return Boolean(document.querySelector('.modal-backdrop, .viewer, .upload-backdrop, .search-backdrop'))
  }

  function onTouchStart(event) {
    if (event.touches.length !== 1) {
      startY = null
      tracking = false
      return
    }
    if (blocked()) {
      startY = null
      tracking = false
      return
    }
    startY = event.touches[0].clientY
    tracking = true
  }

  function onTouchMove(event) {
    if (!tracking || startY === null || event.touches.length !== 1) return
    const delta = event.touches[0].clientY - startY
    if (delta <= 0) {
      distance.value = 0
      return
    }
    if (window.scrollY > 0) {
      tracking = false
      distance.value = 0
      return
    }
    // 阻尼：手指位移的一半，上限 96px
    distance.value = Math.min(MAX_DISTANCE, delta * 0.5)
  }

  async function onTouchEnd() {
    if (!tracking) return
    tracking = false
    startY = null
    if (distance.value < THRESHOLD) {
      distance.value = 0
      return
    }
    refreshing.value = true
    distance.value = THRESHOLD
    try {
      await onRefresh()
    } catch {
      /* 刷新失败时保持页面现状，由各页面的错误提示负责 */
    } finally {
      refreshing.value = false
      distance.value = 0
    }
  }

  onMounted(() => {
    window.addEventListener('touchstart', onTouchStart, { passive: true })
    window.addEventListener('touchmove', onTouchMove, { passive: true })
    window.addEventListener('touchend', onTouchEnd)
    window.addEventListener('touchcancel', onTouchEnd)
  })

  onUnmounted(() => {
    window.removeEventListener('touchstart', onTouchStart)
    window.removeEventListener('touchmove', onTouchMove)
    window.removeEventListener('touchend', onTouchEnd)
    window.removeEventListener('touchcancel', onTouchEnd)
  })

  return { distance, refreshing, threshold: THRESHOLD }
}

export default usePullToRefresh
