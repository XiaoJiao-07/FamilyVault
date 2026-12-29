<template>
  <div class="page graph-page">
    <div class="page-head">
      <div>
        <h1 class="page-head__title">{{ $t('graph.title') }}</h1>
        <p class="page-head__sub">{{ $t('graph.subtitle') }}</p>
      </div>
      <p v-if="members.length" class="graph-stats">
        {{ $t('graph.stats', { members: members.length, relations: edges.length }) }}
      </p>
    </div>

    <!-- 空态 -->
    <div v-if="!members.length" class="empty graph-empty">
      <span class="empty__icon"><Icon name="tree" :size="24" /></span>
      <h2 class="empty__title">{{ $t('graph.emptyTitle') }}</h2>
      <p class="empty__desc">{{ $t('graph.emptyDesc') }}</p>
      <router-link to="/archive" class="btn btn--secondary empty__action">
        <Icon name="archive" :size="16" />
        <span>{{ $t('nav.archive') }}</span>
      </router-link>
    </div>

    <div v-else class="graph-layout">
      <!-- 关系图 -->
      <section class="graph-canvas" :aria-label="$t('graph.title')">
        <svg
          class="graph-svg"
          :viewBox="`0 0 ${canvas.width} ${canvas.height}`"
          preserveAspectRatio="xMidYMid meet"
          role="img"
          :aria-label="$t('graph.stats', { members: members.length, relations: edges.length })"
        >
          <!-- 关系连线 -->
          <g class="edges">
            <g
              v-for="edge in edges"
              :key="edge.key"
              class="edge"
              :class="{ 'is-related': selectedId && (edge.from === selectedId || edge.to === selectedId) }"
            >
              <line
                :x1="edge.x1"
                :y1="edge.y1"
                :x2="edge.x2"
                :y2="edge.y2"
                :stroke="edge.stroke"
              />
              <text
                v-if="edge.label"
                class="edge__label"
                :x="edge.labelX"
                :y="edge.labelY"
                text-anchor="middle"
                dominant-baseline="middle"
              >{{ edge.label }}</text>
            </g>
          </g>

          <!-- 成员节点 -->
          <g
            v-for="node in nodes"
            :key="node.id"
            class="node"
            :class="{ 'is-selected': selectedId === node.id }"
            tabindex="0"
            role="button"
            :aria-label="node.name"
            :aria-pressed="selectedId === node.id"
            @click="selectedId = node.id"
            @keydown.enter.prevent="selectedId = node.id"
            @keydown.space.prevent="selectedId = node.id"
          >
            <circle class="node__halo" :cx="node.x" :cy="node.y" :r="node.r + 8" />
            <circle class="node__ring" :cx="node.x" :cy="node.y" :r="node.r" />
            <text class="node__initial" :x="node.x" :y="node.y + 1" text-anchor="middle" dominant-baseline="middle">
              {{ node.initial }}
            </text>
            <text class="node__name" :x="node.x" :y="node.y + node.r + 20" text-anchor="middle">
              {{ node.label }}
            </text>
          </g>
        </svg>

        <p v-if="!edges.length && members.length > 1" class="graph-note">
          <Icon name="info" :size="14" />
          <span>{{ $t('graph.noRelations') }}</span>
        </p>
        <p v-else class="graph-note graph-note--soft">
          <Icon name="info" :size="14" />
          <span>{{ $t('graph.selectHint') }}</span>
        </p>
      </section>

      <!-- 成员详情 -->
      <aside class="graph-detail" :aria-label="$t('graph.detailTitle')">
        <template v-if="selected">
          <div class="graph-detail__head">
            <span class="avatar avatar--lg">{{ selected.initial }}</span>
            <div class="graph-detail__title">
              <h2>{{ selected.name }}</h2>
              <p v-if="selected.birthYear">{{ $t('graph.bornYear', { year: selected.birthYear }) }}</p>
            </div>
          </div>

          <dl class="graph-detail__facts">
            <div>
              <dt>{{ $t('graph.gender') }}</dt>
              <dd>{{ genderText(selected.gender) }}</dd>
            </div>
            <div>
              <dt>{{ $t('graph.birthYear') }}</dt>
              <dd>{{ selected.birthYear || '—' }}</dd>
            </div>
            <div>
              <dt>{{ $t('graph.hometown') }}</dt>
              <dd>{{ selected.hometown || '—' }}</dd>
            </div>
          </dl>

          <section class="graph-detail__section">
            <h3>{{ $t('graph.events') }}</h3>
            <ul v-if="selected.events.length" class="event-list">
              <li v-for="(event, i) in selected.events" :key="i" class="event-row">
                <span class="event-row__year">{{ event.year || '—' }}</span>
                <span class="event-row__text">{{ event.text }}</span>
              </li>
            </ul>
            <p v-else class="aux muted-soft">{{ $t('graph.noEvents') }}</p>
          </section>

          <section class="graph-detail__section">
            <h3>{{ $t('graph.relations') }}</h3>
            <ul v-if="selectedRelations.length" class="relation-list">
              <li v-for="rel in selectedRelations" :key="rel.key" class="relation-row">
                <span class="relation-row__type">{{ rel.label }}</span>
                <button type="button" class="relation-row__name" @click="selectedId = rel.otherId">
                  {{ rel.otherName }}
                </button>
              </li>
            </ul>
            <p v-else class="aux muted-soft">{{ $t('graph.noRelations') }}</p>
          </section>
        </template>

        <div v-else class="graph-detail__placeholder">
          <span class="empty__icon"><Icon name="tree" :size="22" /></span>
          <p class="aux muted">{{ members.length ? $t('graph.selectHint') : $t('graph.emptyTitle') }}</p>
        </div>
      </aside>
    </div>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import Icon from '../components/Icon.vue'
import { state } from '../lib/store.js'
import { initials } from '../lib/format.js'
import { t } from '../i18n/index.js'

const selectedId = ref(null)

function idOf(value) {
  if (value && typeof value === 'object') return value.id
  return value
}

function sameId(a, b) {
  return a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b)
}

const members = computed(() => {
  const raw = state.familyData.family_members
  if (!Array.isArray(raw)) return []
  return raw
    .filter((m) => m && String(m.name || '').trim())
    .map((m, index) => ({
      id: m.id ?? `m-${index}`,
      name: String(m.name).trim(),
      gender: m.gender || '',
      birthYear: m.birthYear || '',
      hometown: m.hometown || '',
      events: Array.isArray(m.events) ? m.events.filter((e) => e && (e.year || e.text)) : []
    }))
})

const rawEdges = computed(() => {
  const raw = state.familyData.family_relationships
  if (!Array.isArray(raw)) return []
  const ids = new Set(members.value.map((m) => String(m.id)))
  return raw
    .map((r, index) => ({
      key: `e-${index}`,
      from: idOf(r.source),
      to: idOf(r.target),
      label: String(r.label || r.type || '')
    }))
    .filter((r) => ids.has(String(r.from)) && ids.has(String(r.to)) && !sameId(r.from, r.to))
})

/* 布局：8 人以内环形，超过 8 人按行排布，尽量保持图形稳定 */
const canvas = computed(() => {
  const n = members.value.length
  if (n <= 8) return { width: 820, height: 460, mode: 'ring' }
  const perRow = 8
  const rows = Math.ceil(n / perRow)
  return { width: 820, height: 120 + rows * 170, mode: 'rows' }
})

const nodes = computed(() => {
  const list = members.value
  const n = list.length
  const { mode, width, height } = canvas.value
  return list.map((member, index) => {
    let x
    let y
    if (mode === 'ring') {
      const cx = width / 2
      const cy = height / 2 + 8
      const rx = Math.min(300, 130 + n * 22)
      const ry = Math.min(150, 70 + n * 10)
      const angle = (index / Math.max(n, 1)) * Math.PI * 2 - Math.PI / 2
      x = cx + rx * Math.cos(angle)
      y = cy + ry * Math.sin(angle)
    } else {
      const perRow = 8
      const row = Math.floor(index / perRow)
      const col = index % perRow
      const countInRow = Math.min(perRow, n - row * perRow)
      const gap = width / (countInRow + 1)
      x = gap * (col + 1)
      y = 110 + row * 170 + (col % 2 === 0 ? 0 : 26)
    }
    return {
      id: member.id,
      name: member.name,
      initial: initials(member.name),
      label: member.name.length > 7 ? `${member.name.slice(0, 6)}…` : member.name,
      x: Math.round(x),
      y: Math.round(y),
      r: 30,
      member
    }
  })
})

const nodeMap = computed(() => {
  const map = new Map()
  for (const node of nodes.value) map.set(String(node.id), node)
  return map
})

const edges = computed(() =>
  rawEdges.value
    .map((edge) => {
      const a = nodeMap.value.get(String(edge.from))
      const b = nodeMap.value.get(String(edge.to))
      if (!a || !b) return null
      const dx = b.x - a.x
      const dy = b.y - a.y
      const len = Math.hypot(dx, dy) || 1
      const ux = dx / len
      const uy = dy / len
      // 线两端收在节点圆外侧，避免压住头像
      const x1 = a.x + ux * (a.r + 4)
      const y1 = a.y + uy * (a.r + 4)
      const x2 = b.x - ux * (b.r + 4)
      const y2 = b.y - uy * (b.r + 4)
      return {
        ...edge,
        x1,
        y1,
        x2,
        y2,
        labelX: (a.x + b.x) / 2,
        labelY: (a.y + b.y) / 2 - 6,
        stroke: '#C9C2BE'
      }
    })
    .filter(Boolean)
)

const selected = computed(() => {
  if (!selectedId.value) return null
  return nodeMap.value.get(String(selectedId.value))?.member || null
})

const selectedRelations = computed(() => {
  if (!selected.value) return []
  const me = selected.value
  const list = []
  for (const edge of rawEdges.value) {
    if (!sameId(edge.from, me.id) && !sameId(edge.to, me.id)) continue
    const otherId = sameId(edge.from, me.id) ? edge.to : edge.from
    const other = nodeMap.value.get(String(otherId))
    if (!other) continue
    list.push({
      key: `${edge.key}-${String(otherId)}`,
      label: edge.label || t('graph.relations'),
      otherId,
      otherName: other.name
    })
  }
  return list
})

function genderText(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (!raw) return t('graph.genderOther')
  if (raw === '男' || raw === 'male' || raw === 'm') return t('graph.genderMale')
  if (raw === '女' || raw === 'female' || raw === 'f') return t('graph.genderFemale')
  return value
}

/* 成员列表变化后，保持选中项有效 */
watch(members, (list) => {
  if (!list.length) {
    selectedId.value = null
    return
  }
  if (!selectedId.value) {
    selectedId.value = list[0].id
    return
  }
  if (!list.some((m) => sameId(m.id, selectedId.value))) selectedId.value = list[0].id
}, { immediate: true })
</script>

<style scoped>
.graph-stats {
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
}

.graph-empty {
  padding: 72px 24px;
}

.graph-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 320px;
  gap: 24px;
  align-items: start;
}

/* ------------------------------ Canvas ------------------------------ */

.graph-canvas {
  padding: 8px 8px 16px;
  border-radius: var(--r-lg);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
}

.graph-svg {
  display: block;
  width: 100%;
  height: auto;
  max-height: 620px;
}

.edge line {
  stroke: #D9D4D0;
  stroke-width: 1.4;
  transition: stroke var(--dur-2) var(--ease), stroke-width var(--dur-2) var(--ease);
}

.edge.is-related line {
  stroke: var(--c-burgundy-700);
  stroke-width: 2;
}

.edge__label {
  font-size: 11px;
  fill: var(--c-ink-2);
  paint-order: stroke;
  stroke: #FFFFFF;
  stroke-width: 4px;
  stroke-linejoin: round;
  letter-spacing: 0.02em;
}

.edge.is-related .edge__label {
  fill: var(--c-burgundy-800);
}

.node {
  cursor: pointer;
  outline: none;
}

.node__halo {
  fill: transparent;
  transition: fill var(--dur-2) var(--ease);
}

.node__ring {
  fill: var(--c-burgundy-800);
  stroke: #FFFFFF;
  stroke-width: 2;
  transition: fill var(--dur-2) var(--ease), stroke var(--dur-2) var(--ease);
}

.node:hover .node__ring,
.node:focus-visible .node__ring {
  fill: var(--c-burgundy-700);
}

.node.is-selected .node__halo {
  fill: rgba(130, 50, 73, 0.12);
}

.node.is-selected .node__ring {
  fill: var(--c-burgundy-900);
  stroke: var(--c-gold);
}

.node:focus-visible .node__halo {
  fill: rgba(130, 50, 73, 0.14);
}

.node__initial {
  font-size: 17px;
  font-weight: 600;
  fill: #FAF7F3;
  pointer-events: none;
  user-select: none;
}

.node__name {
  font-size: 13px;
  font-weight: 500;
  fill: var(--c-ink);
  pointer-events: none;
  user-select: none;
}

.graph-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 4px 10px 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--c-warning);
}

.graph-note--soft {
  color: var(--c-ink-3);
}

/* ------------------------------ Detail ------------------------------ */

.graph-detail {
  position: sticky;
  top: calc(var(--topbar-h) + 24px);
  padding: 22px;
  border-radius: var(--r-lg);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
  min-height: 260px;
}

.graph-detail__head {
  display: flex;
  align-items: center;
  gap: 14px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--c-line);
}

.graph-detail__title {
  min-width: 0;
}

.graph-detail__title h2 {
  font-size: 19px;
  font-weight: var(--fw-semibold);
  letter-spacing: -0.01em;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.graph-detail__title p {
  margin-top: 2px;
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
}

.graph-detail__facts {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  padding: 16px 0;
  border-bottom: 1px solid var(--c-line);
}

.graph-detail__facts dt {
  font-size: 12px;
  color: var(--c-ink-3);
  margin-bottom: 2px;
}

.graph-detail__facts dd {
  font-size: 14px;
  color: var(--c-ink);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.graph-detail__section {
  padding-top: 16px;
}

.graph-detail__section + .graph-detail__section {
  margin-top: 4px;
}

.graph-detail__section h3 {
  font-size: 12px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--c-ink-3);
  margin-bottom: 10px;
}

.event-list,
.relation-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.event-row {
  display: flex;
  gap: 10px;
  font-size: 14px;
  line-height: 1.5;
}

.event-row__year {
  flex: none;
  min-width: 40px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--c-burgundy-700);
  padding-top: 2px;
}

.event-row__text {
  color: var(--c-ink);
  overflow-wrap: anywhere;
}

.relation-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}

.relation-row__type {
  flex: none;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--c-burgundy-50);
  border: 1px solid var(--c-burgundy-100);
  color: var(--c-burgundy-700);
  font-size: 12px;
  line-height: 1.5;
}

.relation-row__name {
  font-size: 14px;
  color: var(--c-ink);
  text-align: left;
  text-decoration: underline;
  text-decoration-color: var(--c-line-strong);
  text-underline-offset: 3px;
}

.relation-row__name:hover {
  color: var(--c-burgundy-800);
  text-decoration-color: var(--c-burgundy-700);
}

.graph-detail__placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 216px;
  text-align: center;
}

/* ------------------------------ Mobile ------------------------------ */

@media (max-width: 1023px) {
  .graph-layout {
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
  }

  .graph-canvas {
    padding: 4px 4px 10px;
    border-radius: var(--r-card);
  }

  .graph-detail {
    position: static;
    padding: 16px;
    border-radius: var(--r-card);
    min-height: 0;
  }

  .graph-detail__facts {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .graph-stats {
    font-size: 12px;
  }
}
</style>
