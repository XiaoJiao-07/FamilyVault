<template>
  <Teleport to="body">
    <div v-if="state.familySwitchOpen" class="modal-backdrop" @click.self="close">
      <div class="modal" role="dialog" aria-modal="true" :aria-label="$t('familySwitch.title')">
        <div class="modal__head">
          <div>
            <h2 class="modal__title">{{ $t('familySwitch.title') }}</h2>
          </div>
          <button type="button" class="icon-btn" :aria-label="$t('common.close')" :disabled="busy" @click="close">
            <Icon name="close" :size="20" />
          </button>
        </div>
        <form class="modal__body" @submit.prevent="submit">
          <div class="current-family">
            <span class="avatar avatar--md">{{ initials(familyName) }}</span>
            <div class="current-family__text">
              <span class="aux muted-soft">{{ $t('familySwitch.currentLabel') }}</span>
              <strong>{{ familyName }}</strong>
              <span class="aux muted">{{ roleLabel }} · {{ $t('members.subtitle', { count: memberCount }) }}</span>
            </div>
          </div>

          <p class="aux muted">{{ $t('familySwitch.desc') }}</p>

          <label class="field">
            <span class="field__label">{{ $t('familySwitch.codeLabel') }}</span>
            <input
              v-model="code"
              class="input code-input"
              type="text"
              inputmode="text"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              :placeholder="$t('familySwitch.codePlaceholder')"
              :aria-invalid="Boolean(error)"
              @input="error = ''"
            />
          </label>

          <p v-if="error" class="field__error" role="alert">
            <Icon name="alert" :size="15" />
            <span>{{ error }}</span>
          </p>

          <div class="switch-warning">
            <Icon name="info" :size="16" />
            <span>{{ $t('familySwitch.warning') }}</span>
          </div>

          <div class="switch-actions">
            <button type="button" class="btn btn--secondary" :disabled="busy" @click="close">
              {{ $t('familySwitch.cancel') }}
            </button>
            <button type="submit" class="btn btn--primary" :disabled="busy || !code.trim()">
              <span v-if="busy" class="spinner spinner--on-dark"></span>
              <span>{{ busy ? $t('familySwitch.switching') : $t('familySwitch.submit') }}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import Icon from './Icon.vue'
import { state, switchFamily, memberCount } from '../lib/store.js'
import { initials } from '../lib/format.js'
import { toast } from '../lib/toast.js'
import { t } from '../i18n/index.js'

const router = useRouter()
const code = ref('')
const error = ref('')
const busy = ref(false)

const familyName = computed(() => state.family?.name || t('settings.family'))
const roleLabel = computed(() => (state.role === 'owner' ? t('role.owner') : t('role.member')))

watch(() => state.familySwitchOpen, (open) => {
  if (open) {
    code.value = ''
    error.value = ''
    busy.value = false
  }
})

function close() {
  if (busy.value) return
  state.familySwitchOpen = false
}

async function submit() {
  const value = code.value.trim().toUpperCase()
  if (!value) {
    error.value = t('familySwitch.codeRequired')
    return
  }
  if (state.family?.inviteCode && value === String(state.family.inviteCode).toUpperCase()) {
    error.value = t('familySwitch.sameFamily')
    return
  }
  busy.value = true
  error.value = ''
  const result = await switchFamily(value)
  busy.value = false
  if (!result.ok) {
    error.value = result.message || t('errors.join-rejected')
    return
  }
  state.familySwitchOpen = false
  toast.success(t('familySwitch.switched', { family: result.family?.name || '' }))
  router.push('/')
}
</script>

<style scoped>
.current-family {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--r-card);
  background: var(--c-bg);
  border: 1px solid var(--c-line);
}

.current-family__text {
  display: flex;
  flex-direction: column;
  line-height: 1.45;
  min-width: 0;
}

.current-family__text strong {
  font-size: 15px;
  font-weight: var(--fw-semibold);
}

.code-input {
  text-transform: uppercase;
  letter-spacing: 0.12em;
  font-family: 'SFMono-Regular', ui-monospace, Menlo, Consolas, monospace;
  font-size: 16px;
}

.switch-warning {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--r-btn);
  background: var(--c-warning-bg);
  color: var(--c-warning);
  font-size: var(--fs-aux);
  line-height: 1.55;
}

.switch-warning :deep(.icon) {
  margin-top: 2px;
}

.switch-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--s-2);
}

@media (max-width: 767px) {
  .switch-actions {
    position: sticky;
    bottom: 0;
  }

  .switch-actions .btn {
    flex: 1;
  }
}
</style>
