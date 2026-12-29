<template>
  <div class="login">
    <!-- 桌面端品牌视觉面板 -->
    <section class="login-visual" aria-hidden="true">
      <svg class="login-visual__lines" viewBox="0 0 560 360" fill="none" preserveAspectRatio="xMidYMax slice">
        <path d="M-20 330C120 250 250 300 400 210c90-54 160-96 220-150" stroke="rgba(250,247,244,0.10)" stroke-width="1" />
        <path d="M-20 350C130 280 270 320 430 232c90-52 150-98 200-150" stroke="rgba(250,247,244,0.07)" stroke-width="1" />
        <path d="M-20 372C140 310 290 342 460 256c80-40 140-84 180-130" stroke="rgba(250,247,244,0.05)" stroke-width="1" />
      </svg>

      <div class="login-visual__top">
        <BrandMark variant="on-dark" :size="34" :aria-label="BRAND.brandName" />
        <span class="login-visual__word">{{ BRAND.brandName }}</span>
      </div>

      <div class="login-visual__copy">
        <p class="login-visual__kicker">{{ $t('auth.leftKicker') }}</p>
        <h1 class="login-visual__title">{{ $t('auth.leftTitle') }}</h1>
        <span class="login-visual__rule" aria-hidden="true"></span>
        <p class="login-visual__desc">{{ $t('auth.leftDesc') }}</p>
      </div>

      <ul class="login-visual__points">
        <li>
          <span class="point-icon"><Icon name="lock" :size="17" /></span>
          <span>{{ $t('auth.leftPoint1') }}</span>
        </li>
        <li>
          <span class="point-icon"><Icon name="photos" :size="17" /></span>
          <span>{{ $t('auth.leftPoint2') }}</span>
        </li>
        <li>
          <span class="point-icon"><Icon name="globe" :size="17" /></span>
          <span>{{ $t('auth.leftPoint3') }}</span>
        </li>
      </ul>

      <p class="login-visual__note">{{ $t('auth.previewNote') }}</p>
    </section>

    <!-- 登录 / 注册表单 -->
    <main class="login-panel">
      <div class="login-lang" role="group" :aria-label="$t('auth.selectLanguage')">
        <button
          v-for="loc in LOCALES"
          :key="loc.code"
          type="button"
          class="login-lang__btn"
          :class="{ 'is-active': locale === loc.code }"
          :aria-pressed="locale === loc.code"
          @click="changeLocale(loc.code)"
        >
          {{ loc.label }}
        </button>
      </div>

      <div class="login-card">
        <div class="login-mobile-brand">
          <BrandMark variant="app" :size="52" :aria-label="BRAND.brandName" />
          <span>{{ BRAND.brandName }}</span>
        </div>

        <header class="login-head">
          <h2 class="login-title">
            {{ activeTab === 'login' ? $t('auth.welcomeBack') : $t('auth.registerTab') }}
          </h2>
          <p class="login-sub">
            {{ activeTab === 'login' ? $t('auth.loginSubtitle') : $t('auth.registerHint') }}
          </p>
        </header>

        <div class="seg login-tabs" role="tablist" :aria-label="$t('auth.loginTab')">
          <button
            type="button"
            class="seg__btn"
            role="tab"
            :class="{ 'is-active': activeTab === 'login' }"
            :aria-selected="activeTab === 'login'"
            @click="switchTab('login')"
          >
            {{ $t('auth.loginTab') }}
          </button>
          <button
            type="button"
            class="seg__btn"
            role="tab"
            :class="{ 'is-active': activeTab === 'register' }"
            :aria-selected="activeTab === 'register'"
            @click="switchTab('register')"
          >
            {{ $t('auth.registerTab') }}
          </button>
        </div>

        <form class="login-form" novalidate @submit.prevent="submit">
          <label class="field">
            <span class="field__label">{{ $t('auth.username') }}</span>
            <input
              ref="usernameRef"
              v-model.trim="form.username"
              class="input"
              type="text"
              name="username"
              autocomplete="username"
              autocapitalize="none"
              spellcheck="false"
              maxlength="20"
              :placeholder="$t('auth.usernamePlaceholder')"
              :aria-invalid="Boolean(fieldErrors.username)"
              @input="fieldErrors.username = ''"
            />
            <span v-if="fieldErrors.username" class="field__error">{{ fieldErrors.username }}</span>
          </label>

          <label v-if="activeTab === 'register'" class="field">
            <span class="field__label">{{ $t('auth.displayName') }}</span>
            <input
              v-model.trim="form.displayName"
              class="input"
              type="text"
              name="displayName"
              autocomplete="nickname"
              maxlength="20"
              :placeholder="$t('auth.displayNamePlaceholder')"
              :aria-invalid="Boolean(fieldErrors.displayName)"
              @input="fieldErrors.displayName = ''"
            />
            <span v-if="fieldErrors.displayName" class="field__error">{{ fieldErrors.displayName }}</span>
          </label>

          <label v-if="activeTab === 'register'" class="field">
            <span class="field__label">{{ $t('auth.inviteCode') }}</span>
            <input
              v-model.trim="form.invitationCode"
              class="input invite-input"
              type="text"
              name="invitationCode"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              maxlength="64"
              :placeholder="$t('auth.inviteCodePlaceholder')"
              :aria-invalid="Boolean(fieldErrors.invitationCode)"
              @input="onInviteInput"
            />
            <span class="field__hint">{{ $t('auth.inviteCodeHint') }}</span>
            <span v-if="fieldErrors.invitationCode" class="field__error">{{ fieldErrors.invitationCode }}</span>
          </label>

          <label class="field">
            <span class="field__label">{{ $t('auth.password') }}</span>
            <span class="password-wrap">
              <input
                v-model="form.password"
                class="input password-input"
                :type="showPassword ? 'text' : 'password'"
                name="password"
                :autocomplete="activeTab === 'login' ? 'current-password' : 'new-password'"
                maxlength="72"
                :placeholder="$t('auth.passwordPlaceholder')"
                :aria-invalid="Boolean(fieldErrors.password)"
                @input="fieldErrors.password = ''"
              />
              <button
                type="button"
                class="password-toggle"
                :aria-label="showPassword ? $t('auth.hidePassword') : $t('auth.showPassword')"
                :aria-pressed="showPassword"
                @click="showPassword = !showPassword"
              >
                {{ showPassword ? $t('auth.hidePassword') : $t('auth.showPassword') }}
              </button>
            </span>
            <span v-if="fieldErrors.password" class="field__error">{{ fieldErrors.password }}</span>
          </label>

          <p v-if="formError" class="login-alert" role="alert">
            <Icon name="alert" :size="16" />
            <span>{{ formError }}</span>
          </p>

          <button type="submit" class="btn btn--primary btn--lg btn--block login-submit" :disabled="busy">
            <span v-if="busy" class="spinner spinner--on-dark"></span>
            <span>{{ submitLabel }}</span>
          </button>
        </form>

        <p class="login-switch">
          <button type="button" class="link-btn" @click="switchTab(activeTab === 'login' ? 'register' : 'login')">
            {{ activeTab === 'login' ? $t('auth.toRegister') : $t('auth.toLogin') }}
          </button>
        </p>
      </div>

      <p class="login-foot">
        <span>{{ BRAND.brandName }} · {{ BRAND.brandTagline }}</span>
      </p>
    </main>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BrandMark from '../components/BrandMark.vue'
import Icon from '../components/Icon.vue'
import BRAND from '../brand.js'
import { login, register, state } from '../lib/store.js'
import { LOCALES, setLocale, i18nState, t, applyDocumentTitle } from '../i18n/index.js'

const route = useRoute()
const router = useRouter()

const activeTab = ref('login')
const busy = ref(false)
const showPassword = ref(false)
const formError = ref('')
const usernameRef = ref(null)

const form = reactive({ username: '', displayName: '', invitationCode: '', password: '' })
const fieldErrors = reactive({ username: '', displayName: '', invitationCode: '', password: '' })

const locale = computed(() => i18nState.locale)
const submitLabel = computed(() => {
  if (busy.value) return activeTab.value === 'login' ? t('auth.loggingIn') : t('auth.registering')
  return activeTab.value === 'login' ? t('auth.login') : t('auth.register')
})

function changeLocale(code) {
  setLocale(code)
  applyDocumentTitle(route.meta?.titleKey)
}

function switchTab(tab) {
  if (busy.value) return
  activeTab.value = tab
  formError.value = ''
  fieldErrors.username = ''
  fieldErrors.displayName = ''
  fieldErrors.invitationCode = ''
  fieldErrors.password = ''
  showPassword.value = false
}

function onInviteInput() {
  form.invitationCode = form.invitationCode.toUpperCase()
  fieldErrors.invitationCode = ''
}

function validate() {
  let ok = true
  const username = form.username
  if (activeTab.value === 'register') {
    if (!/^[a-zA-Z0-9_]{4,20}$/.test(username)) {
      fieldErrors.username = t('auth.errUsername')
      ok = false
    }
    if (!form.displayName) {
      fieldErrors.displayName = t('auth.errDisplayName')
      ok = false
    }
    if (!/^[A-Z0-9_-]{6,64}$/.test(form.invitationCode)) {
      fieldErrors.invitationCode = t('auth.errInviteCode')
      ok = false
    }
  } else if (!username) {
    fieldErrors.username = t('auth.errUsername')
    ok = false
  }
  if (activeTab.value === 'register') {
    if (form.password.length < 6) {
      fieldErrors.password = t('auth.errPassword')
      ok = false
    }
  } else if (!form.password) {
    fieldErrors.password = t('auth.errPassword')
    ok = false
  }
  return ok
}

async function submit() {
  if (busy.value) return
  formError.value = ''
  if (!validate()) return
  busy.value = true
  try {
    const result = activeTab.value === 'login'
      ? await login(form.username, form.password)
      : await register({ username: form.username, displayName: form.displayName, password: form.password, invitationCode: form.invitationCode })
    if (!result.ok) {
      formError.value = result.message || t('errors.generic')
      return
    }
    const redirect = typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/') ? route.query.redirect : '/'
    await router.replace(redirect)
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  if (state.user) {
    router.replace('/')
    return
  }
  await nextTick()
  if (window.matchMedia('(min-width: 1024px)').matches) {
    usernameRef.value?.focus()
  }
})
</script>

<style scoped>
.login {
  min-height: 100vh;
  display: grid;
  grid-template-columns: minmax(420px, 46%) 1fr;
  background: var(--c-bg);
}

/* ---------------------------- 左侧品牌面板 ---------------------------- */

.login-visual {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 44px 56px 40px;
  background: var(--c-burgundy-950);
  color: #FAF7F3;
  overflow: hidden;
  min-height: 100vh;
}

.login-visual__lines {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 100%;
  height: 56%;
  pointer-events: none;
}

.login-visual__top {
  display: flex;
  align-items: center;
  gap: 10px;
  position: relative;
}

.login-visual__word {
  font-size: var(--fs-brand);
  font-weight: var(--fw-semibold);
  letter-spacing: -0.02em;
  line-height: 1;
}

.login-visual__copy {
  position: relative;
  margin: auto 0;
  padding: 40px 0;
  max-width: 480px;
}

.login-visual__kicker {
  font-size: 12px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.18em;
  text-transform: uppercase;
  color: var(--c-gold);
  margin-bottom: 22px;
}

.login-visual__title {
  font-size: clamp(32px, 2.9vw, 42px);
  line-height: 1.28;
  font-weight: var(--fw-semibold);
  letter-spacing: -0.02em;
  white-space: pre-line;
  color: #FAF7F3;
}

.login-visual__rule {
  display: block;
  width: 36px;
  height: 1px;
  margin: 26px 0 22px;
  background: var(--c-gold);
  opacity: 0.85;
}

.login-visual__desc {
  font-size: 15px;
  line-height: 1.75;
  color: rgba(250, 247, 243, 0.72);
  max-width: 38ch;
}

.login-visual__points {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 36px;
}

.login-visual__points li {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 14px;
  color: rgba(250, 247, 243, 0.78);
  line-height: 1.5;
}

.point-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: rgba(250, 247, 243, 0.08);
  border: 1px solid rgba(250, 247, 243, 0.1);
  color: rgba(250, 247, 243, 0.85);
  flex: none;
}

.login-visual__note {
  position: relative;
  font-size: 12px;
  color: rgba(250, 247, 243, 0.42);
  line-height: 1.5;
}

/* ---------------------------- 右侧表单面板 ---------------------------- */

.login-panel {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 32px 32px;
  min-height: 100vh;
}

.login-lang {
  position: absolute;
  top: 28px;
  right: 32px;
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border-radius: 9px;
  background: var(--c-bg-sunken);
}

.login-lang__btn {
  height: 30px;
  padding: 0 10px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: var(--fw-medium);
  color: var(--c-ink-2);
  transition: background-color var(--dur-1) var(--ease), color var(--dur-1) var(--ease);
}

.login-lang__btn.is-active {
  background: var(--c-surface);
  color: var(--c-ink);
  box-shadow: var(--shadow-1);
}

.login-card {
  width: min(400px, 100%);
}

.login-mobile-brand {
  display: none;
}

.login-title {
  font-size: var(--fs-h1);
  line-height: 1.25;
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
}

.login-sub {
  margin-top: 8px;
  font-size: 14px;
  line-height: 1.6;
  color: var(--c-ink-2);
}

.login-tabs {
  margin-top: 26px;
  display: flex;
}

.login-tabs .seg__btn {
  flex: 1;
  height: 36px;
}

.login-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin-top: 22px;
}

.login-form .input {
  height: 46px;
}

.password-wrap {
  position: relative;
  display: block;
}

.password-input {
  padding-right: 76px;
}

.password-toggle {
  position: absolute;
  top: 50%;
  right: 6px;
  transform: translateY(-50%);
  height: 34px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 12px;
  color: var(--c-ink-2);
  transition: background-color var(--dur-1) var(--ease), color var(--dur-1) var(--ease);
}

.password-toggle:hover {
  background: var(--c-bg);
  color: var(--c-ink);
}

.login-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--r-btn);
  background: var(--c-danger-bg);
  color: var(--c-danger);
  font-size: 13px;
  line-height: 1.5;
}

.login-alert :deep(.icon) {
  margin-top: 2px;
  flex: none;
}

.login-submit {
  margin-top: 6px;
  min-height: 48px;
}

.login-switch {
  margin-top: 18px;
  text-align: center;
}

.login-switch .link-btn {
  font-size: 13px;
}

.login-foot {
  position: absolute;
  bottom: 24px;
  left: 0;
  right: 0;
  padding: 0 24px;
  text-align: center;
  font-size: 12px;
  color: var(--c-ink-3);
}

/* ---------------------------- 移动端 ---------------------------- */

@media (max-width: 1023px) {
  .login {
    grid-template-columns: 1fr;
  }

  .login-visual {
    display: none;
  }

  .login-panel {
    justify-content: flex-start;
    padding: calc(64px + env(safe-area-inset-top)) 24px 40px;
    min-height: 100vh;
  }

  .login-lang {
    top: calc(16px + env(safe-area-inset-top));
    right: 16px;
  }

  .login-mobile-brand {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    margin-bottom: 34px;
  }

  .login-mobile-brand span {
    font-size: 24px;
    font-weight: var(--fw-semibold);
    letter-spacing: -0.02em;
    line-height: 1;
  }

  .login-head {
    text-align: center;
  }

  .login-title {
    font-size: var(--fs-h1);
  }

  .login-sub {
    font-size: 14px;
  }

  .login-tabs {
    margin-top: 24px;
  }

  .login-form {
    margin-top: 20px;
    gap: 16px;
  }

  .login-form .input {
    height: 48px;
    font-size: 16px;
  }

  .login-submit {
    min-height: 50px;
    font-size: 16px;
  }

  .login-foot {
    position: static;
    margin-top: 36px;
    padding: 0;
  }
}
</style>
