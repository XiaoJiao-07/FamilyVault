<template>
  <div class="page members-page">
    <div class="page-head">
      <div>
        <h1 class="page-head__title">{{ $t('members.title') }}</h1>
        <p class="page-head__sub">{{ $t('members.subtitle', { count: members.length }) }}</p>
      </div>
      <div class="page-head__actions">
        <button type="button" class="btn btn--primary" @click="state.inviteOpen = true">
          <Icon name="users" :size="17" />
          <span>{{ $t('members.inviteModalTitle') }}</span>
        </button>
      </div>
    </div>

    <div class="members-layout">
      <!-- 邀请卡片 -->
      <aside class="invite-card">
        <h2 class="invite-card__title">{{ $t('members.inviteTitle') }}</h2>
        <p class="invite-card__desc">{{ $t('members.inviteDesc', { family: familyName }) }}</p>

        <div class="invite-card__code">
          <span class="eyebrow">{{ $t('members.inviteCodeLabel') }}</span>
          <code>{{ state.family?.inviteCode || '—' }}</code>
        </div>

        <div class="invite-card__actions">
          <button type="button" class="btn btn--secondary btn--block" @click="copyCode">
            <Icon name="copy" :size="16" />
            <span>{{ $t('members.copyInvite') }}</span>
          </button>
          <button type="button" class="btn btn--ghost btn--block" @click="copyInvite">
            <Icon name="copy" :size="16" />
            <span>{{ $t('members.copyInviteLink') }}</span>
          </button>
        </div>

        <hr class="divider" />

        <div class="invite-card__rotate">
          <button
            v-if="isOwner"
            type="button"
            class="link-btn invite-card__rotate-btn"
            @click="rotateOpen = true"
          >
            <Icon name="refresh" :size="14" />
            <span>{{ $t('members.rotateInvite') }}</span>
          </button>
          <p v-else class="aux muted-soft invite-card__hint">
            <Icon name="lock" :size="13" />
            <span>{{ $t('members.ownerOnlyHint') }}</span>
          </p>
        </div>
      </aside>

      <!-- 成员列表 -->
      <section class="members-list" :aria-label="$t('members.title')">
        <p v-if="!members.length" class="aux muted">{{ $t('members.empty') }}</p>

        <article v-for="member in members" :key="member.userId" class="member-card">
          <span class="avatar avatar--lg">{{ initials(memberName(member)) }}</span>

          <div class="member-card__main">
            <div class="member-card__line">
              <h3 class="member-card__name">{{ memberName(member) }}</h3>
              <span v-if="isMe(member)" class="badge member-card__me">{{ $t('members.you') }}</span>
              <span class="badge" :class="member.role === 'owner' ? 'badge--owner' : ''">
                {{ member.role === 'owner' ? $t('role.owner') : $t('role.member') }}
              </span>
            </div>
            <p class="member-card__meta">
              <span>@{{ member.username }}</span>
              <span class="dot" aria-hidden="true">·</span>
              <span>{{ $t('members.joinedAt', { date: formatDate(member.joinedAt) }) }}</span>
            </p>
            <p class="member-card__stats">
              <span>{{ $t('members.statAlbums', { count: albumCount(member) }) }}</span>
              <span class="dot" aria-hidden="true">·</span>
              <span>{{ $t('members.statPhotos', { count: photoCount(member) }) }}</span>
            </p>
          </div>
        </article>
      </section>
    </div>

    <ConfirmDialog
      :open="rotateOpen"
      :title="$t('members.rotateConfirmTitle')"
      :desc="$t('members.rotateConfirmDesc')"
      :confirm-text="$t('members.rotateInvite')"
      tone="danger"
      :busy="rotating"
      @cancel="rotateOpen = false"
      @confirm="doRotate"
    />
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import Icon from '../components/Icon.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { state, isOwner, rotateInvite } from '../lib/store.js'
import { formatDate, initials } from '../lib/format.js'
import { copyText } from '../lib/clipboard.js'
import { toast } from '../lib/toast.js'
import { errorText, t } from '../i18n/index.js'

const rotateOpen = ref(false)
const rotating = ref(false)

const familyName = computed(() => state.family?.name || t('settings.family'))
const members = computed(() => state.family?.members || [])

function memberName(member) {
  return member.displayName || member.username || t('common.unknown')
}

function isMe(member) {
  return Number(member.userId) === Number(state.user?.id)
}

function albumCount(member) {
  return state.albums.filter((album) => Number(album.createdBy?.id) === Number(member.userId)).length
}

function photoCount(member) {
  return state.allPhotos.filter((photo) => Number(photo.uploadedBy?.id) === Number(member.userId)).length
}

async function copyCode() {
  const ok = await copyText(state.family?.inviteCode || '')
  if (ok) toast.success(t('members.copiedToast'))
}

async function copyInvite() {
  const text = t('members.inviteText', { family: familyName.value, code: state.family?.inviteCode || '' })
  const ok = await copyText(text)
  if (ok) toast.success(t('members.copiedToast'))
}

async function doRotate() {
  if (rotating.value) return
  rotating.value = true
  const res = await rotateInvite()
  rotating.value = false
  rotateOpen.value = false
  if (!res.ok) {
    toast.error(errorText(res.error?.reason, res.error?.message))
    return
  }
  toast.success(t('members.rotatedToast'))
}
</script>

<style scoped>
.members-layout {
  display: grid;
  grid-template-columns: minmax(280px, 340px) minmax(0, 1fr);
  gap: 28px;
  align-items: start;
}

/* ------------------------------ Invite card ------------------------------ */

.invite-card {
  position: sticky;
  top: calc(var(--topbar-h) + 24px);
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 24px;
  border-radius: var(--r-lg);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
}

.invite-card__title {
  font-size: var(--fs-h3);
  font-weight: var(--fw-semibold);
  letter-spacing: -0.01em;
}

.invite-card__desc {
  font-size: var(--fs-aux);
  line-height: 1.6;
  color: var(--c-ink-2);
}

.invite-card__code {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 16px 18px;
  border-radius: var(--r-card);
  background: var(--c-burgundy-50);
  border: 1px solid var(--c-burgundy-100);
}

.invite-card__code .eyebrow {
  color: var(--c-burgundy-700);
}

.invite-card__code code {
  font-family: 'SFMono-Regular', ui-monospace, Menlo, Consolas, monospace;
  font-size: 26px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.14em;
  line-height: 1.3;
  color: var(--c-burgundy-900);
  word-break: break-all;
}

.invite-card__actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.invite-card__rotate {
  display: flex;
  justify-content: center;
}

.invite-card__rotate-btn {
  color: var(--c-ink-2);
}

.invite-card__rotate-btn:hover {
  color: var(--c-burgundy-800);
}

.invite-card__hint {
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
  line-height: 1.5;
  text-align: center;
}

/* ------------------------------ Members ------------------------------ */

.members-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: 12px;
}

.member-card {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  padding: 18px;
  border-radius: var(--r-card);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
  min-width: 0;
}

.member-card__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.member-card__line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.member-card__name {
  font-size: 16px;
  font-weight: var(--fw-medium);
  line-height: 1.4;
  color: var(--c-ink);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  max-width: 100%;
}

.member-card__me {
  background: var(--c-burgundy-50);
  color: var(--c-burgundy-700);
}

.member-card__meta,
.member-card__stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
  line-height: 1.5;
}

.member-card__stats {
  color: var(--c-ink-2);
}

.member-card__meta .dot,
.member-card__stats .dot {
  color: var(--c-line-strong);
}

/* ------------------------------ Mobile ------------------------------ */

@media (max-width: 1023px) {
  .members-layout {
    grid-template-columns: minmax(0, 1fr);
    gap: 18px;
  }

  .invite-card {
    position: static;
    padding: 18px;
    gap: 12px;
  }

  .invite-card__code code {
    font-size: 22px;
  }

  .members-list {
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }

  .member-card {
    padding: 14px;
  }

  .member-card__name {
    font-size: 16px;
  }
}
</style>
