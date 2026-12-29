<template>
  <div class="page memory-page">
    <div class="memory-head">
      <h1 class="memory-head__title">{{ $t('memory.title') }}</h1>
      <p class="memory-head__sub">{{ $t('memory.subtitle', { family: familyName }) }}</p>
    </div>

    <div class="memory-grid">
      <router-link v-for="entry in entries" :key="entry.to" :to="entry.to" class="memory-tile">
        <span class="memory-tile__icon"><Icon :name="entry.icon" :size="22" /></span>
        <span class="memory-tile__text">
          <strong>{{ $t(entry.title) }}</strong>
          <span>{{ $t(entry.desc) }}</span>
        </span>
        <span v-if="entry.meta" class="memory-tile__meta">{{ entry.meta }}</span>
        <Icon name="chevronRight" :size="16" class="memory-tile__arrow" />
      </router-link>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted } from 'vue'
import Icon from '../components/Icon.vue'
import { state, loadTrash } from '../lib/store.js'
import { t } from '../i18n/index.js'

const familyName = computed(() => state.family?.name || t('settings.family'))

const graphCounts = computed(() => {
  const members = Array.isArray(state.familyData.family_members) ? state.familyData.family_members.length : 0
  const relations = Array.isArray(state.familyData.family_relationships) ? state.familyData.family_relationships.length : 0
  return { members, relations }
})

const capsuleCount = computed(() => (
  Array.isArray(state.familyData.time_capsules) ? state.familyData.time_capsules.length : 0
))

const photoCount = computed(() => {
  const seen = new Set(state.allPhotos.map((item) => item.mediaId))
  return seen.size
})

const trashCount = computed(() => {
  if (!state.trash.loaded) return ''
  return t('memory.countTrash', { albums: state.trash.albums.length, items: state.trash.items.length })
})

const entries = computed(() => [
  {
    to: '/members',
    icon: 'users',
    title: 'nav.members',
    desc: 'memory.membersDesc',
    meta: t('memory.countMembers', { count: (state.family?.members || []).length })
  },
  {
    to: '/graph',
    icon: 'tree',
    title: 'nav.graph',
    desc: 'memory.graphDesc',
    meta: graphCounts.value.members
      ? t('memory.countGraph', { members: graphCounts.value.members, relations: graphCounts.value.relations })
      : ''
  },
  {
    to: '/capsule',
    icon: 'hourglass',
    title: 'nav.capsule',
    desc: 'memory.capsuleDesc',
    meta: capsuleCount.value ? t('memory.countCapsules', { count: capsuleCount.value }) : ''
  },
  {
    to: '/archive',
    icon: 'archive',
    title: 'nav.archive',
    desc: 'memory.archiveDesc',
    meta: photoCount.value ? t('memory.countPhotos', { count: photoCount.value }) : ''
  },
  {
    to: '/trash',
    icon: 'trash',
    title: 'nav.trash',
    desc: 'memory.trashDesc',
    meta: trashCount.value
  },
  {
    to: '/settings',
    icon: 'settings',
    title: 'nav.settings',
    desc: 'memory.settingsDesc',
    meta: ''
  }
])

onMounted(() => {
  if (!state.trash.loaded && !state.trash.loading) loadTrash()
})
</script>

<style scoped>
.memory-head {
  margin-bottom: 24px;
}

.memory-head__title {
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
}

.memory-head__sub {
  margin-top: 6px;
  font-size: var(--fs-aux);
  color: var(--c-ink-2);
}

.memory-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 12px;
}

.memory-tile {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 18px;
  border-radius: var(--r-card);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
  min-width: 0;
  transition: border-color var(--dur-1) var(--ease), box-shadow var(--dur-1) var(--ease);
}

.memory-tile:hover {
  border-color: var(--c-line-strong);
  box-shadow: var(--shadow-1);
}

.memory-tile__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: var(--r-btn);
  background: var(--c-burgundy-50);
  color: var(--c-burgundy-800);
  flex: none;
}

.memory-tile__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.memory-tile__text strong {
  font-size: 16px;
  font-weight: var(--fw-medium);
  color: var(--c-ink);
  line-height: 1.4;
}

.memory-tile__text span {
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
  line-height: 1.45;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.memory-tile__meta {
  flex: none;
  align-self: flex-start;
  max-width: 16ch;
  font-size: 12px;
  line-height: 1.4;
  color: var(--c-ink-3);
  text-align: right;
}

.memory-tile__arrow {
  flex: none;
  color: var(--c-ink-3);
}

@media (max-width: 1023px) {
  .memory-head {
    margin-bottom: 18px;
  }

  .memory-head__title {
    font-size: var(--fs-h2);
  }

  .memory-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }

  .memory-tile {
    padding: 14px;
    gap: 12px;
    min-height: 68px;
  }

  .memory-tile__icon {
    width: 40px;
    height: 40px;
  }

  .memory-tile__meta {
    display: none;
  }
}
</style>
