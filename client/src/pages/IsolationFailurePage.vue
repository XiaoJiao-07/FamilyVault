<template>
  <div class="isolation-page">
    <main class="isolation-card">
      <div class="shield" aria-hidden="true">
        <van-icon name="shield-o" size="44" />
      </div>
      <h1 class="title">家庭数据隔离未完成</h1>
      <p class="lead">
        为避免把上一个账号或旧家庭的本地缓存带入当前页面，系统已暂停进入家史内容。
        你的云端数据和本机旧缓存都仍然保留，没有被删除。
      </p>

      <p v-if="reasonText" class="reason">{{ reasonText }}</p>
      <p v-if="activeFamilyId" class="meta">待处理旧作用域：家庭 ID {{ activeFamilyId }}</p>

      <div class="actions">
        <van-button
          type="primary"
          round
          block
          :loading="busy"
          loading-text="正在处理…"
          @click="retryRecovery"
        >
          重试归档并继续
        </van-button>

        <van-button
          v-if="hasActiveScope"
          plain
          round
          block
          :disabled="busy"
          @click="exportBackup"
        >
          导出待归档数据副本（只读，不改动原数据）
        </van-button>

        <van-button
          v-if="hasToken"
          plain
          round
          block
          :disabled="busy"
          @click="logout"
        >
          退出当前账号
        </van-button>

        <van-button plain round block :disabled="busy" @click="goLogin">
          前往登录页
        </van-button>
      </div>

      <p class="hint">
        如果反复失败，通常是浏览器本地存储空间已满或处于无痕/受限模式。
        可先导出副本，释放浏览器存储空间后再回到本页重试；不要手动清除站点数据，
        以免丢失尚未归档的本地唯一副本。
      </p>
    </main>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { showToast } from 'vant'
import storage from '@/utils/storage'
import { authAPI } from '@/utils/api'

const route = useRoute()
const router = useRouter()

const busy = ref(false)
const block = ref(storage.getIsolationBlock())
const activeFamilyId = ref(storage.getActiveFamilyId())
const hasToken = ref(authAPI.isLoggedIn())
const hasActiveScope = computed(() => activeFamilyId.value != null)
const reason = computed(() => String(route.query.reason || block.value?.reason || ''))

const reasonText = computed(() => {
  const key = reason.value
  if (key === 'hydrate-failed' || key === 'network-error' || key === 'missing-server-family-id') {
    return '当前账号的数据同步未成功，暂不能进入业务页面，以免读取到不完整的旧缓存。请检查网络后重试。'
  }
  if (key === 'archive-failed' || key === 'archive-write-failed' || key === 'session-clear-failed') {
    return '旧家庭本地缓存归档失败，系统保留了旧数据与身份线索，等待归档成功后才会放行。'
  }
  if (key === 'login-isolation-failed' || key === 'archive-before-login' || key === 'isolation-pending') {
    return '上一个账号的本地缓存还没有安全归档，已暂停进入页面。请先完成归档，再重新登录要使用的账号。'
  }
  return '旧账号缓存尚未确认完成隔离，请重试归档或退出当前账号。'
})

const refreshState = () => {
  block.value = storage.getIsolationBlock()
  activeFamilyId.value = storage.getActiveFamilyId()
  hasToken.value = authAPI.isLoggedIn()
}

const retryRecovery = async () => {
  if (busy.value) return
  busy.value = true
  try {
    const result = await storage.retryIsolationRecovery()
    refreshState()
    if (!result.ok) {
      if (result.stage === 'hydrate') {
        showToast('旧数据已归档，但同步当前账号数据失败，请检查网络后重试')
      } else {
        showToast('旧家庭缓存仍未归档成功，请释放浏览器存储空间后重试')
      }
      return
    }
    showToast('旧数据已安全归档，正在继续')
    if (result.requiresLogin) {
      await router.replace('/login')
    } else {
      await router.replace('/')
    }
  } catch (error) {
    showToast(error?.message || '恢复失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

const exportBackup = () => {
  const snapshot = storage.exportPendingScope()
  if (!snapshot) {
    showToast('当前没有待导出的活动数据')
    return
  }
  try {
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `familyvault-pending-${snapshot.familyId}-${Date.now()}.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    showToast('已导出待归档数据副本')
  } catch (error) {
    showToast(error?.message || '导出失败，请检查浏览器存储空间')
  }
}

const logout = async () => {
  if (busy.value) return
  busy.value = true
  try {
    const result = await authAPI.logout()
    refreshState()
    if (!result.success) {
      showToast(result.message || '旧数据归档失败，暂时无法完成退出')
      return
    }
    showToast('已退出登录')
    await router.replace('/login')
  } catch (error) {
    showToast(error?.message || '退出失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

const goLogin = () => {
  if (busy.value) return
  router.replace('/login')
}
</script>

<style scoped>
.isolation-page {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 18px;
  background: linear-gradient(180deg, var(--fv-surface) 0%, #f6efe4 100%);
  color: #3e3024;
}

.isolation-card {
  width: 100%;
  max-width: 440px;
  background: var(--fv-surface);
  border: 1px solid #eadfce;
  border-radius: 18px;
  padding: 28px 22px 22px;
  box-shadow: 0 14px 36px rgba(94, 68, 44, 0.08);
}

.shield {
  width: 72px;
  height: 72px;
  margin: 0 auto 14px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fv-primary);
  background: #fbeee8;
}

.title {
  margin: 0 0 10px;
  font-size: 21px;
  line-height: 1.35;
  text-align: center;
  color: #3a2a1e;
}

.lead {
  margin: 0 0 14px;
  font-size: 14px;
  line-height: 1.7;
  color: #6f5d4c;
}

.reason {
  margin: 0 0 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--fv-surface-soft);
  color: #8a4a32;
  font-size: 13px;
  line-height: 1.6;
}

.meta {
  margin: 0 0 14px;
  font-size: 12px;
  color: var(--fv-ink-3);
}

.actions {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 8px;
}

.hint {
  margin: 16px 0 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--fv-ink-3);
}
</style>
