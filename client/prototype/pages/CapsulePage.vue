<template>
  <div class="page capsule-page">
    <div class="page-head">
      <div>
        <h1 class="page-head__title">{{ $t('capsule.title') }}</h1>
        <p class="page-head__sub">{{ $t('capsule.subtitle') }}</p>
      </div>
      <p v-if="capsules.length" class="capsule-summary">
        <span>{{ capsules.length }}</span>
        <span class="dot" aria-hidden="true">·</span>
        <span>{{ $t('capsule.unlocked') }} {{ unlockedCount }}</span>
        <span class="dot" aria-hidden="true">·</span>
        <span>{{ $t('capsule.locked') }} {{ capsules.length - unlockedCount }}</span>
      </p>
    </div>

    <div v-if="!capsules.length" class="empty capsule-empty">
      <span class="empty__icon"><Icon name="hourglass" :size="24" /></span>
      <h2 class="empty__title">{{ $t('capsule.emptyTitle') }}</h2>
      <p class="empty__desc">{{ $t('capsule.emptyDesc') }}</p>
    </div>

    <div v-else class="capsule-grid">
      <article
        v-for="capsule in capsules"
        :key="capsule.id"
        class="capsule-card"
        :class="{ 'is-open': capsule.is_unlocked, 'is-due': capsule.isDue && !capsule.is_unlocked }"
      >
        <header class="capsule-card__head">
          <div class="capsule-card__title-wrap">
            <h2 class="capsule-card__title">{{ capsule.title || $t('capsule.letterTitle') }}</h2>
            <p class="capsule-card__people">
              <span v-if="capsule.to_person">{{ $t('capsule.to', { name: capsule.to_person }) }}</span>
              <template v-if="capsule.to_person && capsule.from_person">
                <span class="dot" aria-hidden="true">·</span>
              </template>
              <span v-if="capsule.from_person">{{ $t('capsule.from', { name: capsule.from_person }) }}</span>
            </p>
          </div>
          <span class="badge" :class="badgeClass(capsule)">
            <Icon :name="capsule.is_unlocked ? 'unlock' : 'lock'" :size="12" />
            <span>{{ badgeText(capsule) }}</span>
          </span>
        </header>

        <!-- 已开启：显示正文 -->
        <div v-if="capsule.is_unlocked" class="capsule-card__letter">
          <p>{{ capsule.content || '—' }}</p>
        </div>

        <!-- 未开启：显示倒计时与到达日期 -->
        <div v-else class="capsule-card__veil">
          <span class="capsule-card__veil-icon"><Icon name="lock" :size="20" /></span>
          <p class="capsule-card__veil-title">
            {{ capsule.unlockDate ? $t('capsule.unlockAt', { date: formatDate(capsule.unlockDate) }) : $t('capsule.unscheduled') }}
          </p>
          <p v-if="capsule.daysLeft !== null" class="capsule-card__countdown">
            <template v-if="capsule.daysLeft > 0">
              {{ $t('capsule.daysLeft', { days: capsule.daysLeft }) }}
            </template>
            <template v-else>{{ $t('capsule.due') }}</template>
          </p>
          <button
            v-if="capsule.isDue"
            type="button"
            class="btn btn--primary btn--sm capsule-card__action"
            @click="askUnlock(capsule)"
          >
            <Icon name="unlock" :size="15" />
            <span>{{ $t('capsule.unlockAction') }}</span>
          </button>
        </div>

        <footer class="capsule-card__foot">
          <span class="capsule-card__date">
            <Icon name="hourglass" :size="13" />
            <span>{{ capsule.unlockDate ? $t('capsule.unlockAt', { date: formatDate(capsule.unlockDate) }) : $t('capsule.unscheduled') }}</span>
          </span>
        </footer>
      </article>
    </div>

    <ConfirmDialog
      :open="Boolean(pending)"
      :title="pending ? $t('capsule.unlockConfirmTitle', { title: pending.title || $t('capsule.letterTitle') }) : ''"
      :desc="$t('capsule.unlockConfirmDesc')"
      :confirm-text="$t('capsule.unlockAction')"
      :busy="unlocking"
      @cancel="pending = null"
      @confirm="doUnlock"
    />
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import Icon from '../components/Icon.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { state, unlockCapsule } from '../lib/store.js'
import { daysUntil, formatDate } from '../lib/format.js'
import { errorText, t } from '../i18n/index.js'
import { toast } from '../lib/toast.js'

const pending = ref(null)
const unlocking = ref(false)

const capsules = computed(() => {
  const raw = Array.isArray(state.familyData.time_capsules) ? state.familyData.time_capsules : []
  return raw
    .filter((item) => item && (item.title || item.content))
    .map((item, index) => {
      const unlockDate = item.unlock_date || ''
      const daysLeft = unlockDate ? daysUntil(unlockDate) : null
      return {
        id: item.id ?? `capsule-${index}`,
        title: item.title || '',
        content: item.content || '',
        from_person: item.from_person || '',
        to_person: item.to_person || '',
        unlockDate,
        is_unlocked: Boolean(item.is_unlocked),
        daysLeft,
        isDue: daysLeft !== null && daysLeft <= 0
      }
    })
    .sort((a, b) => {
      // 可开启的排最前，其次未开启按日期由近到远，已开启的按日期由新到旧
      const rank = (x) => (x.is_unlocked ? 2 : x.isDue ? 0 : 1)
      const ra = rank(a)
      const rb = rank(b)
      if (ra !== rb) return ra - rb
      const ta = a.unlockDate ? new Date(a.unlockDate).getTime() : Number.MAX_SAFE_INTEGER
      const tb = b.unlockDate ? new Date(b.unlockDate).getTime() : Number.MAX_SAFE_INTEGER
      return ra === 2 ? tb - ta : ta - tb
    })
})

const unlockedCount = computed(() => capsules.value.filter((item) => item.is_unlocked).length)

function badgeText(capsule) {
  if (capsule.is_unlocked) return t('capsule.unlocked')
  if (capsule.isDue) return t('capsule.due')
  return t('capsule.locked')
}

function badgeClass(capsule) {
  if (capsule.is_unlocked) return 'badge--success'
  if (capsule.isDue) return 'badge--warning'
  return ''
}

function askUnlock(capsule) {
  pending.value = capsule
}

async function doUnlock() {
  if (!pending.value || unlocking.value) return
  unlocking.value = true
  const target = pending.value
  const res = await unlockCapsule(target.id)
  unlocking.value = false
  pending.value = null
  if (!res.ok) {
    const reason = res.error?.reason
    if (reason === 'version-conflict') toast.error(t('album.versionConflict'))
    else toast.error(errorText(reason, res.error?.message))
    return
  }
  toast.success(t('capsule.unlockedToast'))
}
</script>

<style scoped>
.capsule-summary {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
  font-variant-numeric: tabular-nums;
}

.capsule-summary .dot {
  color: var(--c-line-strong);
}

.capsule-empty {
  padding: 72px 24px;
}

.capsule-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 16px;
  align-items: start;
}

.capsule-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 22px;
  border-radius: var(--r-lg);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
  min-width: 0;
}

.capsule-card.is-due {
  border-color: var(--c-burgundy-100);
  box-shadow: 0 0 0 3px var(--c-burgundy-50);
}

.capsule-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.capsule-card__title-wrap {
  min-width: 0;
}

.capsule-card__title {
  font-size: 18px;
  font-weight: var(--fw-semibold);
  letter-spacing: -0.01em;
  line-height: 1.4;
  color: var(--c-ink);
  overflow-wrap: anywhere;
}

.capsule-card__people {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 3px;
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
}

.capsule-card__people .dot {
  color: var(--c-line-strong);
}

.capsule-card .badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.capsule-card__letter {
  padding: 16px;
  border-radius: var(--r-card);
  background: var(--c-burgundy-50);
  border: 1px solid var(--c-burgundy-100);
}

.capsule-card__letter p {
  font-size: 15px;
  line-height: 1.75;
  color: var(--c-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.capsule-card__veil {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 4px;
  padding: 22px 16px;
  border-radius: var(--r-card);
  background: var(--c-bg);
  border: 1px dashed var(--c-line-strong);
}

.capsule-card__veil-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  margin-bottom: 4px;
  border-radius: 50%;
  background: var(--c-burgundy-50);
  color: var(--c-burgundy-700);
}

.capsule-card__veil-title {
  font-size: 14px;
  font-weight: var(--fw-medium);
  color: var(--c-ink);
  line-height: 1.5;
}

.capsule-card__countdown {
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
  font-variant-numeric: tabular-nums;
}

.capsule-card__action {
  margin-top: 10px;
}

.capsule-card__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--c-line);
}

.capsule-card__date {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--c-ink-3);
}

/* ------------------------------ Mobile ------------------------------ */

@media (max-width: 1023px) {
  .capsule-summary {
    font-size: 12px;
  }

  .capsule-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }

  .capsule-card {
    padding: 16px;
    border-radius: var(--r-card);
    gap: 12px;
  }

  .capsule-card__title {
    font-size: 17px;
  }

  .capsule-card__letter p {
    font-size: 15px;
  }

  .capsule-card__action {
    min-height: 42px;
  }

  .capsule-empty {
    padding: 56px 18px;
  }
}
</style>
