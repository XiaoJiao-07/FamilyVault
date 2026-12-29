<template>
  <div class="page archive-page">
    <div class="page-head">
      <div class="archive-head">
        <span class="eyebrow">{{ $t('archive.kicker') }}</span>
        <h1 class="page-head__title">{{ $t('archive.title', { family: familyName }) }}</h1>
        <p class="page-head__sub">{{ $t('archive.subtitle') }}</p>
      </div>
      <div class="page-head__actions">
        <button type="button" class="btn btn--primary" :disabled="downloading" @click="download">
          <span v-if="downloading" class="spinner spinner--on-dark"></span>
          <Icon v-else name="download" :size="17" />
          <span>{{ downloading ? $t('archive.downloading') : $t('archive.download') }}</span>
        </button>
      </div>
    </div>

    <!-- 档案概览 -->
    <section class="archive-overview" :aria-label="$t('archive.sectionOverview')">
      <p class="archive-desc">{{ $t('archive.desc') }}</p>

      <dl class="archive-stats">
        <div class="archive-stat">
          <dt>{{ $t('archive.statMembers') }}</dt>
          <dd>{{ stats.members }}</dd>
        </div>
        <div class="archive-stat">
          <dt>{{ $t('archive.statStories') }}</dt>
          <dd>{{ stats.stories }}</dd>
        </div>
        <div class="archive-stat">
          <dt>{{ $t('archive.statLocations') }}</dt>
          <dd>{{ stats.locations }}</dd>
        </div>
        <div class="archive-stat">
          <dt>{{ $t('archive.statHeirlooms') }}</dt>
          <dd>{{ stats.heirlooms }}</dd>
        </div>
        <div class="archive-stat">
          <dt>{{ $t('archive.statCapsules') }}</dt>
          <dd>{{ stats.capsules }}</dd>
        </div>
        <div class="archive-stat">
          <dt>{{ $t('archive.statPhotos') }}</dt>
          <dd>{{ photoCount }}</dd>
        </div>
      </dl>

      <p class="archive-span">
        <Icon name="hourglass" :size="14" />
        <span v-if="spanText">{{ $t('archive.span', { from: spanText.from, to: spanText.to }) }}</span>
        <span v-else>{{ $t('archive.noSpan') }}</span>
      </p>
    </section>

    <!-- 档案内容说明 -->
    <section class="archive-card">
      <div class="archive-card__text">
        <h2>{{ $t('archive.sectionOverview') }}</h2>
        <p>{{ $t('archive.downloadHint') }}</p>
        <p class="archive-card__note">
          <Icon name="info" :size="14" />
          <span>{{ $t('archive.emptyNote') }}</span>
        </p>
      </div>
      <div class="archive-card__actions">
        <button type="button" class="btn btn--secondary" :disabled="downloading" @click="download">
          <Icon name="download" :size="16" />
          <span>{{ $t('archive.download') }}</span>
        </button>
      </div>
    </section>

    <!-- 照片记录 -->
    <section class="archive-photos">
      <div class="archive-photos__text">
        <h2>{{ $t('archive.sectionPhotos') }}</h2>
        <p>{{ $t('archive.photosNote', { count: photoCount, albums: activeAlbumCount }) }}</p>
      </div>
      <router-link to="/albums" class="link-btn">
        <span>{{ $t('archive.openAlbums') }}</span>
        <Icon name="chevronRight" :size="14" />
      </router-link>
    </section>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import Icon from '../components/Icon.vue'
import { state, activeAlbumCount, uniquePhotoCount } from '../lib/store.js'
import { archiveStats, buildArchiveHtml, familySurname } from '@/utils/archive.js'
import { t } from '../i18n/index.js'
import { toast } from '../lib/toast.js'

const downloading = ref(false)

const familyName = computed(() => state.family?.name || t('settings.family'))

const archiveData = computed(() => ({
  members: Array.isArray(state.familyData.family_members) ? state.familyData.family_members : [],
  relationships: Array.isArray(state.familyData.family_relationships) ? state.familyData.family_relationships : [],
  sessions: Array.isArray(state.familyData.interview_sessions) ? state.familyData.interview_sessions : [],
  locations: Array.isArray(state.familyData.memory_locations) ? state.familyData.memory_locations : [],
  heirlooms: Array.isArray(state.familyData.heirlooms) ? state.familyData.heirlooms : [],
  capsules: Array.isArray(state.familyData.time_capsules) ? state.familyData.time_capsules : []
}))

const stats = computed(() => archiveStats(archiveData.value))

const spanText = computed(() => {
  const { from, to } = stats.value
  if (!from || !to) return null
  return { from, to }
})

const photoCount = computed(() => uniquePhotoCount.value)

const surname = computed(() => familySurname(archiveData.value.members))

function fileStamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}

async function download() {
  if (downloading.value) return
  downloading.value = true
  try {
    const html = buildArchiveHtml(archiveData.value)
    const namePrefix = surname.value ? `${surname.value}氏家族` : familyName.value
    const blob = new Blob(['\ufeff', html], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${namePrefix}${t('nav.archive')}-${fileStamp()}.html`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    setTimeout(() => URL.revokeObjectURL(url), 4000)
    toast.success(t('archive.downloadedToast'))
  } catch (error) {
    console.error(error)
    toast.error(t('errors.unknown'))
  } finally {
    downloading.value = false
  }
}
</script>

<style scoped>
.archive-head .eyebrow {
  display: block;
  margin-bottom: 8px;
  color: var(--c-burgundy-700);
}

.archive-overview {
  padding: 28px;
  border-radius: var(--r-lg);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
}

.archive-desc {
  max-width: 68ch;
  font-size: 14px;
  line-height: var(--lh-base);
  color: var(--c-ink-2);
}

.archive-stats {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 8px;
  margin-top: 26px;
  padding-top: 22px;
  border-top: 1px solid var(--c-line);
}

.archive-stat {
  display: flex;
  flex-direction: column-reverse;
  gap: 4px;
  min-width: 0;
}

.archive-stat dd {
  font-size: 30px;
  font-weight: var(--fw-semibold);
  letter-spacing: -0.02em;
  line-height: 1.1;
  color: var(--c-burgundy-900);
  font-variant-numeric: tabular-nums;
}

.archive-stat dt {
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
  white-space: nowrap;
}

.archive-span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 22px;
  padding: 6px 12px;
  border-radius: 8px;
  background: var(--c-bg);
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
  font-variant-numeric: tabular-nums;
}

/* ------------------------------ Card ------------------------------ */

.archive-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  flex-wrap: wrap;
  margin-top: 16px;
  padding: 24px 28px;
  border-radius: var(--r-lg);
  background: var(--c-burgundy-50);
  border: 1px solid var(--c-burgundy-100);
}

.archive-card__text {
  min-width: 0;
  flex: 1 1 420px;
}

.archive-card__text h2,
.archive-photos h2 {
  font-size: var(--fs-h3);
  font-weight: var(--fw-semibold);
  letter-spacing: -0.01em;
  color: var(--c-ink);
  margin-bottom: 6px;
}

.archive-card__text p {
  max-width: 64ch;
  font-size: 14px;
  line-height: var(--lh-base);
  color: var(--c-ink-2);
}

.archive-card__note {
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 10px;
  font-size: var(--fs-aux);
  color: var(--c-burgundy-800);
}

.archive-card__actions {
  flex: none;
}

/* ------------------------------ Photos ------------------------------ */

.archive-photos {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-top: 16px;
  padding: 22px 28px;
  border-radius: var(--r-lg);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
}

.archive-photos__text p {
  font-size: 14px;
  line-height: var(--lh-base);
  color: var(--c-ink-2);
}

/* ------------------------------ Mobile ------------------------------ */

@media (max-width: 1023px) {
  .archive-overview {
    padding: 18px;
    border-radius: var(--r-card);
  }

  .archive-stats {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 18px 12px;
    margin-top: 18px;
    padding-top: 18px;
  }

  .archive-stat dd {
    font-size: 26px;
  }

  .archive-stat dt {
    font-size: 12px;
    white-space: normal;
  }

  .archive-card {
    padding: 18px;
    border-radius: var(--r-card);
    gap: 16px;
  }

  .archive-card__actions {
    width: 100%;
  }

  .archive-card__actions .btn {
    width: 100%;
    min-height: 44px;
  }

  .archive-photos {
    padding: 18px;
    border-radius: var(--r-card);
    align-items: flex-start;
    flex-direction: column;
    gap: 10px;
  }
}
</style>
