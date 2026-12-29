<template>
  <div class="page settings-page">
    <div class="page-head">
      <div>
        <h1 class="page-head__title">{{ $t('settings.title') }}</h1>
        <p class="page-head__sub">{{ $t('settings.subtitle') }}</p>
      </div>
    </div>

    <div class="settings-layout">
      <!-- 左侧：账户与语言 -->
      <div class="settings-col">
        <!-- 个人账户 -->
        <section id="account" class="settings-card">
          <div class="settings-card__head">
            <h2>{{ $t('settings.account') }}</h2>
            <p class="aux muted">{{ $t('settings.accountDesc') }}</p>
          </div>

          <div class="account-row">
            <span class="avatar avatar--xl">{{ initials(displayName) }}</span>
            <div class="account-row__text">
              <strong>{{ displayName }}</strong>
              <span>@{{ state.user?.username || '' }}</span>
              <span class="badge" :class="state.role === 'owner' ? 'badge--owner' : ''">
                {{ state.role === 'owner' ? $t('role.owner') : $t('role.member') }}
              </span>
            </div>
          </div>

          <dl class="settings-facts">
            <div>
              <dt>{{ $t('settings.displayName') }}</dt>
              <dd>{{ displayName }}</dd>
            </div>
            <div>
              <dt>{{ $t('settings.username') }}</dt>
              <dd>{{ state.user?.username || '—' }}</dd>
            </div>
            <div>
              <dt>{{ $t('settings.role') }}</dt>
              <dd>{{ state.role === 'owner' ? $t('role.owner') : $t('role.member') }}</dd>
            </div>
            <div>
              <dt>{{ $t('settings.family') }}</dt>
              <dd>{{ familyName }}</dd>
            </div>
          </dl>
        </section>

        <!-- 语言与地区 -->
        <section class="settings-card">
          <div class="settings-card__head">
            <h2>{{ $t('settings.language') }}</h2>
            <p class="aux muted">{{ $t('settings.languageDesc') }}</p>
          </div>

          <div class="lang-options" role="radiogroup" :aria-label="$t('settings.language')">
            <button
              v-for="locale in locales"
              :key="locale.code"
              type="button"
              role="radio"
              class="lang-option"
              :class="{ 'is-active': currentLocale === locale.code }"
              :aria-checked="currentLocale === locale.code"
              @click="changeLocale(locale)"
            >
              <span class="lang-option__code">{{ locale.short }}</span>
              <span class="lang-option__text">
                <strong>{{ locale.label }}</strong>
                <small>{{ locale.code }}</small>
              </span>
              <span class="lang-option__mark" aria-hidden="true">
                <Icon v-if="currentLocale === locale.code" name="check" :size="15" :stroke-width="2.2" />
              </span>
            </button>
          </div>
        </section>

        <!-- 数据与隐私 -->
        <section class="settings-card">
          <div class="settings-card__head">
            <h2>{{ $t('settings.privacy') }}</h2>
            <p class="aux muted">{{ $t('settings.privacyDesc') }}</p>
          </div>
        </section>
      </div>

      <!-- 右侧：家庭与账户操作 -->
      <div class="settings-col">
        <!-- 家庭空间 -->
        <section class="settings-card">
          <div class="settings-card__head">
            <h2>{{ $t('settings.familySection') }}</h2>
          </div>

          <dl class="settings-facts settings-facts--stack">
            <div>
              <dt>{{ $t('settings.familyName') }}</dt>
              <dd>{{ familyName }}</dd>
            </div>
            <div>
              <dt>{{ $t('settings.familyMembers') }}</dt>
              <dd>{{ members.length }}</dd>
            </div>
            <div>
              <dt>{{ $t('settings.familyInvite') }}</dt>
              <dd class="settings-invite">
                <code>{{ state.family?.inviteCode || '—' }}</code>
                <button type="button" class="icon-btn" :aria-label="$t('common.copy')" @click="copyInvite">
                  <Icon name="copy" :size="16" />
                </button>
              </dd>
            </div>
          </dl>

          <div class="settings-actions">
            <button type="button" class="btn btn--secondary" @click="state.inviteOpen = true">
              <Icon name="users" :size="16" />
              <span>{{ $t('members.inviteTitle') }}</span>
            </button>
            <router-link to="/members" class="btn btn--ghost">
              <span>{{ $t('home.membersManage') }}</span>
              <Icon name="chevronRight" :size="15" />
            </router-link>
          </div>
        </section>

        <!-- 切换家庭 -->
        <section class="settings-card">
          <div class="settings-card__head">
            <h2>{{ $t('settings.switchFamily') }}</h2>
            <p class="aux muted">{{ $t('settings.switchFamilyDesc') }}</p>
          </div>
          <div class="settings-actions">
            <button type="button" class="btn btn--secondary" @click="state.familySwitchOpen = true">
              <Icon name="globe" :size="16" />
              <span>{{ $t('settings.switchFamily') }}</span>
            </button>
          </div>
        </section>

        <!-- 退出登录 -->
        <section class="settings-card">
          <div class="settings-card__head">
            <h2>{{ $t('settings.logout') }}</h2>
            <p class="aux muted">{{ $t('settings.logoutDesc') }}</p>
          </div>
          <div class="settings-actions">
            <button type="button" class="btn btn--danger" @click="logoutOpen = true">
              <Icon name="logout" :size="16" />
              <span>{{ $t('settings.logout') }}</span>
            </button>
          </div>
        </section>

        <!-- 关于 -->
        <section class="settings-card">
          <div class="settings-card__head">
            <h2>{{ $t('settings.about') }}</h2>
            <p class="aux muted">
              {{ $t('settings.aboutDesc', { brand: BRAND.brandName, stage: BRAND.productStage }) }}
            </p>
            <p class="aux muted-soft settings-note">{{ $t('settings.unchangedNote') }}</p>
          </div>
        </section>
      </div>
    </div>

    <ConfirmDialog
      :open="logoutOpen"
      :title="$t('settings.logoutConfirmTitle')"
      :desc="$t('settings.logoutConfirmDesc')"
      :confirm-text="$t('settings.logout')"
      tone="danger"
      :busy="loggingOut"
      @cancel="logoutOpen = false"
      @confirm="doLogout"
    />
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BRAND from '../brand.js'
import Icon from '../components/Icon.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { state, logout } from '../lib/store.js'
import { initials } from '../lib/format.js'
import { copyText } from '../lib/clipboard.js'
import { toast } from '../lib/toast.js'
import { applyDocumentTitle, getLocale, setLocale, LOCALES, t } from '../i18n/index.js'

const route = useRoute()
const router = useRouter()

const locales = LOCALES
const logoutOpen = ref(false)
const loggingOut = ref(false)

const currentLocale = computed(() => getLocale())
const displayName = computed(() => state.user?.displayName || state.user?.username || '')
const familyName = computed(() => state.family?.name || t('settings.family'))
const members = computed(() => state.family?.members || [])

function changeLocale(locale) {
  if (locale.code === getLocale()) return
  setLocale(locale.code)
  applyDocumentTitle(route.meta?.titleKey)
  toast.success(t('settings.languageSaved', { language: locale.label }))
}

async function copyInvite() {
  const ok = await copyText(state.family?.inviteCode || '')
  if (ok) toast.success(t('members.copiedToast'))
}

async function doLogout() {
  if (loggingOut.value) return
  loggingOut.value = true
  await logout()
  loggingOut.value = false
  logoutOpen.value = false
  toast(t('settings.logoutDone'), 'success')
  router.replace({ name: 'login' })
}
</script>

<style scoped>
.settings-layout {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  align-items: start;
}

.settings-col {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.settings-card {
  padding: 24px;
  border-radius: var(--r-lg);
  background: var(--c-surface);
  border: 1px solid var(--c-line);
  scroll-margin-top: calc(var(--topbar-h) + 24px);
}

.settings-card__head {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 16px;
}

.settings-card__head h2 {
  font-size: var(--fs-h3);
  font-weight: var(--fw-semibold);
  letter-spacing: -0.01em;
  color: var(--c-ink);
}

.settings-card__head .aux {
  max-width: 60ch;
  line-height: 1.55;
}

.settings-note {
  margin-top: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--c-line);
}

/* ------------------------------ Account ------------------------------ */

.account-row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--c-line);
}

.account-row__text {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}

.account-row__text strong {
  font-size: 18px;
  font-weight: var(--fw-semibold);
  color: var(--c-ink);
  overflow-wrap: anywhere;
}

.account-row__text > span:not(.badge) {
  font-size: var(--fs-aux);
  color: var(--c-ink-3);
  flex-basis: 100%;
  order: 3;
}

.settings-facts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 20px;
  padding-top: 16px;
}

.settings-facts--stack {
  grid-template-columns: minmax(0, 1fr);
  padding-top: 0;
  gap: 12px;
}

.settings-facts dt {
  font-size: 12px;
  color: var(--c-ink-3);
  margin-bottom: 2px;
}

.settings-facts dd {
  font-size: 15px;
  color: var(--c-ink);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.settings-invite {
  display: flex;
  align-items: center;
  gap: 8px;
}

.settings-invite code {
  font-family: 'SFMono-Regular', ui-monospace, Menlo, Consolas, monospace;
  font-size: 17px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.1em;
  color: var(--c-burgundy-900);
  padding: 4px 10px;
  border-radius: 8px;
  background: var(--c-burgundy-50);
  border: 1px solid var(--c-burgundy-100);
  word-break: break-all;
}

/* ------------------------------ Language ------------------------------ */

.lang-options {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.lang-option {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 12px 14px;
  border-radius: var(--r-btn);
  border: 1px solid var(--c-line);
  background: var(--c-surface);
  text-align: left;
  transition: border-color var(--dur-1) var(--ease), background-color var(--dur-1) var(--ease);
}

.lang-option:hover {
  border-color: var(--c-line-strong);
}

.lang-option.is-active {
  border-color: var(--c-burgundy-700);
  background: var(--c-burgundy-50);
}

.lang-option__code {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: 9px;
  background: var(--c-bg);
  color: var(--c-ink-2);
  font-size: 12px;
  font-weight: var(--fw-semibold);
  letter-spacing: 0.04em;
  flex: none;
}

.lang-option.is-active .lang-option__code {
  background: var(--c-burgundy-800);
  color: #FAF7F4;
}

.lang-option__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  line-height: 1.4;
}

.lang-option__text strong {
  font-size: 15px;
  font-weight: var(--fw-medium);
  color: var(--c-ink);
}

.lang-option__text small {
  font-size: 12px;
  color: var(--c-ink-3);
}

.lang-option__mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  flex: none;
  color: var(--c-burgundy-800);
}

.lang-option.is-active .lang-option__mark {
  background: var(--c-burgundy-800);
  color: #FAF7F4;
}

/* ------------------------------ Actions ------------------------------ */

.settings-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 16px;
}

/* ------------------------------ Mobile ------------------------------ */

@media (max-width: 1023px) {
  .settings-layout {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }

  .settings-col {
    gap: 12px;
  }

  .settings-card {
    padding: 16px;
    border-radius: var(--r-card);
    scroll-margin-top: 70px;
  }

  .settings-card__head {
    margin-bottom: 12px;
  }

  .settings-card__head h2 {
    font-size: 17px;
  }

  .settings-facts {
    gap: 12px 16px;
  }

  .settings-facts dd {
    font-size: 15px;
  }

  .settings-actions {
    display: grid;
    grid-template-columns: 1fr;
    gap: 8px;
  }

  .settings-actions .btn {
    width: 100%;
    min-height: 44px;
  }

  .lang-option {
    min-height: 56px;
  }
}
</style>
