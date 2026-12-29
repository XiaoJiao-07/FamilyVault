<template>
  <Teleport to="body">
    <div v-if="state.inviteOpen" class="modal-backdrop" @click.self="close">
      <div class="modal" role="dialog" aria-modal="true" :aria-label="$t('members.inviteModalTitle')">
        <div class="modal__head">
          <div>
            <h2 class="modal__title">{{ $t('members.inviteModalTitle') }}</h2>
            <p class="modal__desc">{{ $t('members.inviteModalDesc') }}</p>
          </div>
          <button type="button" class="icon-btn" :aria-label="$t('common.close')" @click="close">
            <Icon name="close" :size="20" />
          </button>
        </div>
        <div class="modal__body">
          <div class="invite-code-box">
            <span class="eyebrow">{{ $t('members.inviteCodeLabel') }}</span>
            <code class="invite-code">{{ state.family?.inviteCode || '—' }}</code>
            <p class="aux muted">{{ $t('members.inviteDesc', { family: familyName }) }}</p>
          </div>
          <button type="button" class="btn btn--primary btn--block" @click="copyCode">
            <Icon name="copy" :size="17" />
            <span>{{ $t('members.copyInvite') }}</span>
          </button>
          <button type="button" class="btn btn--secondary btn--block" @click="copyInvite">
            <Icon name="copy" :size="17" />
            <span>{{ $t('members.copyInviteLink') }}</span>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { computed } from 'vue'
import Icon from './Icon.vue'
import { state } from '../lib/store.js'
import { copyText } from '../lib/clipboard.js'
import { toast } from '../lib/toast.js'
import { t } from '../i18n/index.js'

const familyName = computed(() => state.family?.name || t('settings.family'))

function close() {
  state.inviteOpen = false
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
</script>

<style scoped>
.invite-code-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 20px 16px;
  border-radius: var(--r-card);
  background: var(--c-burgundy-50);
  border: 1px solid var(--c-burgundy-100);
  text-align: center;
}

.invite-code-box .eyebrow {
  color: var(--c-burgundy-700);
}

.invite-code {
  font-family: 'SFMono-Regular', ui-monospace, Menlo, Consolas, monospace;
  font-size: 28px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.16em;
  color: var(--c-burgundy-900);
  line-height: 1.3;
  word-break: break-all;
}

.invite-code-box .aux {
  max-width: 34ch;
}
</style>
