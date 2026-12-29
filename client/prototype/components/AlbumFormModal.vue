<template>
  <Teleport to="body">
    <div v-if="open" class="modal-backdrop" @click.self="close">
      <div class="modal" role="dialog" aria-modal="true" :aria-label="title">
        <div class="modal__head">
          <div>
            <h2 class="modal__title">{{ title }}</h2>
            <p v-if="!album" class="modal__desc">{{ $t('albums.newModalDesc') }}</p>
          </div>
          <button type="button" class="icon-btn" :aria-label="$t('common.close')" :disabled="busy" @click="close">
            <Icon name="close" :size="20" />
          </button>
        </div>
        <form class="modal__body" novalidate @submit.prevent="submit">
          <label class="field">
            <span class="field__label">{{ $t('albums.nameLabel') }}</span>
            <input
              ref="nameRef"
              v-model="name"
              class="input"
              type="text"
              maxlength="60"
              :placeholder="$t('albums.namePlaceholder')"
              :aria-invalid="Boolean(error)"
              @input="error = ''"
            />
          </label>
          <label class="field">
            <span class="field__label">{{ $t('albums.descLabel') }} <span class="field__optional">· {{ $t('common.optional') }}</span></span>
            <textarea
              v-model="description"
              class="textarea"
              rows="3"
              maxlength="500"
              :placeholder="$t('albums.descPlaceholder')"
            ></textarea>
            <span class="field__hint counter">{{ description.length }} / 500</span>
          </label>
          <p v-if="error" class="field__error" role="alert">
            <Icon name="alert" :size="15" />
            <span>{{ error }}</span>
          </p>
          <div class="modal__foot form-foot">
            <button type="button" class="btn btn--secondary" :disabled="busy" @click="close">
              {{ $t('common.cancel') }}
            </button>
            <button type="submit" class="btn btn--primary" :disabled="busy">
              <span v-if="busy" class="spinner spinner--on-dark"></span>
              <span>{{ busy ? (album ? $t('common.saving') : $t('albums.creating')) : (album ? $t('common.save') : $t('albums.createSubmit')) }}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { createAlbum, updateAlbum } from '../lib/store.js'
import { errorText, t } from '../i18n/index.js'
import { toast } from '../lib/toast.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  album: { type: Object, default: null }
})

const emit = defineEmits(['close', 'saved'])

const nameRef = ref(null)
const name = ref('')
const description = ref('')
const error = ref('')
const busy = ref(false)

const title = computed(() => (props.album ? t('album.editModalTitle') : t('albums.newModalTitle')))

watch(() => props.open, async (open) => {
  if (!open) return
  name.value = props.album?.name || ''
  description.value = props.album?.description || ''
  error.value = ''
  busy.value = false
  await nextTick()
  nameRef.value?.focus()
})

function close() {
  if (busy.value) return
  emit('close')
}

async function submit() {
  if (busy.value) return
  const trimmedName = name.value.trim()
  if (!trimmedName) {
    error.value = t('albums.nameRequired')
    return
  }
  if (trimmedName.length > 60) {
    error.value = t('albums.nameTooLong')
    return
  }
  if (description.value.length > 500) {
    error.value = t('albums.descTooLong')
    return
  }
  busy.value = true
  error.value = ''
  const payload = { name: trimmedName, description: description.value.trim() }
  const result = props.album
    ? await updateAlbum(props.album.id, { ...payload, baseVersion: props.album.version })
    : await createAlbum(payload)
  busy.value = false
  if (!result.ok) {
    if (result.error?.reason === 'version-conflict' || result.error?.reason === 'missing-base-version') {
      error.value = t('album.versionConflict')
    } else {
      error.value = errorText(result.error?.reason, result.error?.message)
    }
    return
  }
  toast.success(props.album ? t('album.editedToast') : t('albums.createdToast'))
  emit('saved', result.album)
  emit('close')
}
</script>

<style scoped>
.form-foot {
  margin: 4px -24px -20px;
}

.field__optional {
  font-weight: var(--fw-regular);
  color: var(--c-ink-3);
}

.counter {
  align-self: flex-end;
}

@media (max-width: 767px) {
  .form-foot {
    margin: 4px -20px -20px;
  }
}
</style>
