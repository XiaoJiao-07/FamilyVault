<template>
  <!-- M10 登录/注册（方案 B 原稿）：仅集成开关开启时替代旧登录页；
       业务逻辑复用正式 authAPI，隔离阻断处理与旧页一致，不引入第二套认证。 -->
  <div class="yq-scope yq-auth" :data-theme="theme">
    <section class="yq-auth__intro">
      <div class="yq-auth__brand"><BrandMark variant="light" :size="40" /><span>{{ BRAND.brandName }}<small>{{ BRAND.brandChineseName }}</small></span></div>
      <p class="yq-auth__kicker">{{ t('auth.leftKicker') }}</p>
      <h1>{{ t('auth.leftTitle') }}</h1>
      <p class="yq-auth__desc">{{ t('auth.leftDesc') }}</p>
      <ul>
        <li>{{ t('auth.leftPoint1') }}</li>
        <li>{{ t('auth.leftPoint2') }}</li>
        <li>{{ t('auth.leftPoint3') }}</li>
      </ul>
      <p class="yq-auth__slogan">{{ BRAND.brandTaglineZh }}</p>
    </section>

    <main class="yq-auth__card">
      <h2>{{ t('auth.welcomeBack') }}</h2>
      <p class="yq-auth__sub">{{ t('auth.loginSubtitle') }}</p>
      <div class="yq-auth__seg" role="tablist">
        <button type="button" role="tab" :aria-selected="tab === 0" :class="{ 'is-active': tab === 0 }" @click="switchTab(0)">{{ t('auth.loginTab') }}</button>
        <button type="button" role="tab" :aria-selected="tab === 1" :class="{ 'is-active': tab === 1 }" @click="switchTab(1)">{{ t('auth.registerTab') }}</button>
      </div>
      <p v-if="errorMsg" class="yq-auth__error" role="alert">{{ errorMsg }}</p>

      <form v-if="tab === 0" @submit.prevent="onLogin">
        <label>{{ t('auth.username') }}<input v-model.trim="login.username" autocomplete="username" :placeholder="t('auth.usernamePlaceholder')" required /></label>
        <label>{{ t('auth.password') }}<input v-model="login.password" type="password" autocomplete="current-password" :placeholder="t('auth.passwordPlaceholder')" required /></label>
        <button class="yq-auth__submit" type="submit" :disabled="submitting">{{ submitting ? t('auth.loggingIn') : t('auth.login') }}</button>
      </form>
      <form v-else @submit.prevent="onRegister">
        <label>{{ t('auth.username') }}<input v-model.trim="reg.username" autocomplete="username" :placeholder="t('auth.usernamePlaceholder')" required /></label>
        <label>{{ t('auth.displayName') }}<input v-model.trim="reg.displayName" autocomplete="nickname" :placeholder="t('auth.displayNamePlaceholder')" required /></label>
        <label>{{ t('auth.password') }}<input v-model="reg.password" type="password" autocomplete="new-password" :placeholder="t('auth.passwordPlaceholder')" required /></label>
        <label>{{ t('auth.inviteCode') }}<input v-model.trim="reg.invitationCode" :placeholder="t('auth.inviteCodePlaceholder')" required /></label>
        <p class="yq-auth__hint">{{ t('auth.inviteCodeHint') }}</p>
        <button class="yq-auth__submit" type="submit" :disabled="submitting">{{ submitting ? t('auth.registering') : t('auth.register') }}</button>
        <p class="yq-auth__hint">{{ t('auth.registerHint') }}</p>
      </form>
    </main>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import BrandMark from '../components/BrandMark.vue'
import BRAND from '../brand.js'
import { theme } from '../theme.js'
import { t } from '../i18n/index.js'
import { authAPI } from '@/utils/api'

const router = useRouter()
const tab = ref(0)
const errorMsg = ref('')
const submitting = ref(false)
const login = ref({ username: '', password: '' })
const reg = ref({ username: '', displayName: '', password: '', invitationCode: '' })

function switchTab(i) { if (!submitting.value) { tab.value = i; errorMsg.value = '' } }
async function finish(result, failKey) {
  if (result?.success) { await router.replace('/'); return }
  if (result?.isolationBlocked) {
    await router.replace({ path: '/isolation-failure', query: { reason: result.reason || 'login-isolation-failed' } })
    return
  }
  errorMsg.value = result?.message || t(failKey)
}
async function onLogin() {
  if (submitting.value) return
  submitting.value = true; errorMsg.value = ''
  try { await finish(await authAPI.login(login.value.username, login.value.password), 'auth.errLogin') }
  catch (e) { errorMsg.value = e?.message || t('auth.errLogin') }
  finally { submitting.value = false }
}
async function onRegister() {
  if (submitting.value) return
  submitting.value = true; errorMsg.value = ''
  try {
    await finish(await authAPI.register({
      username: reg.value.username,
      displayName: reg.value.displayName,
      password: reg.value.password,
      invitationCode: reg.value.invitationCode.toUpperCase().replace(/[^A-Z0-9]/g, '')
    }), 'auth.errRegister')
  } catch (e) { errorMsg.value = e?.message || t('auth.errRegister') }
  finally { submitting.value = false }
}
</script>

<style scoped>
.yq-auth{min-height:100vh;display:grid;grid-template-columns:1fr;background:var(--c-warm);color:var(--c-ink)}
.yq-auth__intro{padding:28px 22px 8px}
.yq-auth__brand{display:flex;align-items:center;gap:12px;font-weight:var(--fw-semibold);font-size:20px}
.yq-auth__brand small{margin-left:8px;color:var(--c-burgundy-700);font-size:14px}
.yq-auth__kicker{margin:28px 0 8px;color:var(--c-burgundy-700);letter-spacing:.12em;font-size:12.5px}
.yq-auth__intro h1{margin:0;font-size:30px;line-height:1.3;white-space:pre-line;letter-spacing:var(--tracking-tight)}
.yq-auth__desc{color:var(--c-ink-2);line-height:1.7}
.yq-auth__intro ul{padding-left:18px;color:var(--c-ink-2);line-height:1.9}
.yq-auth__slogan{color:var(--c-gold);font-weight:var(--fw-medium)}
.yq-auth__card{margin:16px;padding:24px;background:var(--c-surface);border:1px solid var(--c-line);border-radius:var(--r-card);align-self:start}
.yq-auth__card h2{margin:0 0 6px;font-size:22px}
.yq-auth__sub{margin:0 0 18px;color:var(--c-ink-3)}
.yq-auth__seg{display:flex;background:var(--c-field);border-radius:999px;padding:4px;margin-bottom:16px}
.yq-auth__seg button{flex:1;min-height:44px;border:0;border-radius:999px;background:transparent;color:var(--c-ink-2);font-size:15px;cursor:pointer}
.yq-auth__seg button.is-active{background:var(--c-surface);color:var(--c-burgundy-800);font-weight:var(--fw-semibold)}
.yq-auth__error{background:var(--c-burgundy-50);color:var(--c-burgundy-800);border-radius:12px;padding:10px 14px}
.yq-auth label{display:block;margin-bottom:14px;font-size:14px;color:var(--c-ink-2)}
.yq-auth input{display:block;width:100%;box-sizing:border-box;margin-top:6px;min-height:48px;padding:0 14px;
  border:1px solid var(--c-line);border-radius:14px;background:var(--c-field);color:var(--c-ink);font-size:16px}
.yq-auth__submit{width:100%;min-height:50px;border:0;border-radius:999px;background:var(--c-burgundy-800);
  color:#FAF7F3;font-size:16px;font-weight:var(--fw-semibold);cursor:pointer}
.yq-auth__submit:disabled{opacity:.55}
.yq-auth__hint{color:var(--c-ink-3);font-size:13px;line-height:1.6}
@media (min-width:1024px){
  .yq-auth{grid-template-columns:1.1fr .9fr;align-items:center;padding:48px 6vw;gap:48px}
  .yq-auth__intro h1{font-size:42px}
  .yq-auth__card{margin:0;padding:36px}
}
</style>
