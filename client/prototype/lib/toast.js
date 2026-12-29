// 轻量全局提示（无依赖）
import { reactive } from 'vue'

export const toasts = reactive([])
let seq = 0

export function dismissToast(id) {
  const index = toasts.findIndex((item) => item.id === id)
  if (index >= 0) toasts.splice(index, 1)
}

export function toast(message, tone = 'info', timeout = 3400) {
  const id = ++seq
  toasts.push({ id, message, tone })
  if (toasts.length > 4) toasts.shift()
  if (timeout > 0) {
    setTimeout(() => dismissToast(id), timeout)
  }
  return id
}

toast.success = (message) => toast(message, 'success')
toast.error = (message) => toast(message, 'error', 4200)

export default toast
