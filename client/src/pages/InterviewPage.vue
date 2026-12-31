<template>
  <div class="interview-page">
    <!-- M11.2 页内标题栏：替代旧 van-nav-bar，避免与 AppShell 顶栏双重标题；
         返回与采访历史入口完整保留，不隐藏有业务功能的导航。 -->
    <header class="interview-head">
      <button type="button" class="interview-back" data-testid="interview-back" aria-label="返回" @click="goHome"><van-icon name="arrow-left" size="20" /></button>
      <div class="interview-head-text"><h1>AI 采访</h1><p>把家人的原话，一段段收好</p></div>
      <button type="button" class="yq-nav-action" data-testid="interview-history" aria-label="采访历史" @click="showHistory = true"><van-icon name="clock-o" size="20" /><span>历史</span></button>
    </header>

    <!-- AI 能力状态 -->
    <div class="ai-banner" :class="aiMode">
      <span class="ai-dot" />
      <span class="ai-text">
        {{ aiMode === 'live'
          ? `AI 采访助手已连接${aiLabel ? '（' + aiLabel + '）' : ''}`
          : '提纲模式：没连接 AI，按问题一问一答记录就好' }}
      </span>
      <span v-if="aiThinking" class="ai-thinking">正在思考…</span>
    </div>

    <!-- 采访完成页：先让人看到「已经收好了」，再问年份 -->
    <div v-if="finishedInfo" class="finish-section">
      <div class="finish-seal">收</div>
      <h2 class="finish-title">这段，收进映亲了</h2>
      <p class="finish-sub">已经存进「故事记录」，家人打开就能读到原话。</p>
      <p class="finish-save" :class="{ 'is-warn': syncFailed }">
        <van-icon name="passed" />
        <span>已保存到本机{{ localSavedText ? '（' + localSavedText + '）' : '' }}</span>
        <span class="finish-save-sep">·</span>
        <span v-if="syncStatus === 'syncing'">正在同步到家庭…</span>
        <span v-else-if="syncFailed">同步到家庭失败，仅保存在本机</span>
        <span v-else-if="lastSyncedAt">已同步到家庭</span>
        <span v-else>等待同步到家庭</span>
        <button v-if="syncFailed" type="button" class="finish-sync-retry" @click="retrySync">重试同步</button>
      </p>
      <p v-if="finishedInfo.hasPendingAudio" class="finish-pending">
        有原声未上传成功，已保留在本机；打开「采访记录」详情可重试上传。
      </p>

      <div class="finish-card">
        <div class="finish-who">
          <div class="finish-avatar" :style="{ '--fv-avatar-bg': finishedInfo.color }">
            {{ finishedInfo.initial }}
          </div>
          <div class="finish-who-text">
            <div class="finish-name">{{ finishedInfo.name }}</div>
            <div class="finish-meta">
              {{ finishedInfo.duration ? '聊了 ' + formatDuration(finishedInfo.duration) + ' · ' : '' }}{{ finishedInfo.turns }} 条对话
            </div>
          </div>
        </div>
        <blockquote class="finish-quote">「{{ finishedInfo.quote }}」</blockquote>
        <button
          type="button"
          class="finish-year"
          :class="{ empty: !finishedInfo.storyYear }"
          @click="reopenYearAsk"
        >
          <van-icon name="calendar-o" size="14" />
          <span>{{ finishedInfo.storyYear ? `讲的是 ${finishedInfo.storyYear} 年` : '还没标年份 · 点这里标' }}</span>
        </button>
      </div>

      <div class="finish-actions">
        <van-button round block type="primary" @click="goTimeline">去家族年轮看看</van-button>
        <van-button round block plain @click="goStories">打开故事记录</van-button>
        <button type="button" class="finish-again" @click="keepRecording">再录一段</button>
      </div>
    </div>

    <!-- 采访对象选择 -->
    <div v-else-if="!sessionId" class="setup-section">
      <!-- R51.2：上次意外退出/刷新时保留的未完成采访草稿（仅当前用户 + 家庭） -->
      <div v-if="draftNotice" class="draft-banner" role="status">
        <div class="draft-banner-main">
          <b>发现一段未完成的采访</b>
          <span>
            {{ draftNotice.interviewee?.name || '家人' }} · {{ draftNotice.messages?.length || 0 }} 条记录<template v-if="draftNotice.pendingCount"> · {{ draftNotice.pendingCount }} 段原声待上传</template>
          </span>
        </div>
        <div class="draft-banner-actions">
          <van-button size="small" type="primary" round @click="resumeDraft">继续这段采访</van-button>
          <van-button size="small" plain round @click="discardDraft">丢弃</van-button>
        </div>
      </div>

      <div class="section-header">
        <div class="section-title">选择采访对象</div>
      </div>

      <!-- 已有采访对象列表 -->
      <div v-if="interviewees.length > 0" class="interviewee-list">
        <div
          v-for="person in interviewees"
          :key="person.id"
          class="interviewee-card"
          :class="{ active: selectedInterviewee?.id === person.id }"
          @click="selectInterviewee(person)"
        >
          <div class="avatar" :style="{ '--fv-avatar-bg': person.color }">
            <span class="avatar-text">{{ person.name.charAt(0) }}</span>
          </div>
          <div class="info">
            <div class="name">{{ person.name }}</div>
            <div class="meta">
              <span v-if="person.age">{{ person.age }}岁</span>
              <span v-if="person.hometown"> · {{ person.hometown }}</span>
              <span v-if="person.sessions_count"> · {{ person.sessions_count }}次</span>
            </div>
          </div>
          <van-icon v-if="selectedInterviewee?.id === person.id" name="success" color="#10b981" size="20" />
          <van-icon
            class="interviewee-delete"
            name="delete-o"
            color="var(--fv-ink-4)"
            size="18"
            @click.stop="removeInterviewee(person)"
          />
        </div>
      </div>

      <!-- 还没有采访对象 -->
      <EmptyState
        v-else
        compact
        icon="friends-o"
        title="还没有采访对象"
        desc="在下面填一位家人的称呼就能开始；录下的对话会按人物存好，随时翻回来听。"
      />

      <!-- 添加新采访对象 -->
      <div class="add-section">
        <div class="section-subtitle">或添加新采访对象</div>
        <van-form @submit="addInterviewee">
          <van-cell-group inset>
            <van-field
              v-model="newInterviewee.name"
              name="name"
              label="称呼"
              placeholder="例如：爸爸、妈妈、爷爷"
              required
            />
            <van-field
              v-model="newInterviewee.age"
              name="age"
              label="年龄"
              type="number"
              placeholder="例如：55"
            />
            <van-field
              v-model="newInterviewee.hometown"
              name="hometown"
              label="籍贯"
              placeholder="例如：湖北武汉"
            />
            <van-field
              v-model="newInterviewee.relationship"
              name="relationship"
              label="关系"
              placeholder="例如：父亲、母亲"
            />
          </van-cell-group>
          <div class="fv-form-actions">
            <van-button round block type="primary" native-type="submit">
              添加
            </van-button>
          </div>
        </van-form>
      </div>

      <!-- 开始采访按钮 -->
      <div v-if="selectedInterviewee" class="start-section">
        <van-button
          type="primary"
          block
          round
          size="large"
          class="start-btn"
          @click="startInterview"
        >
          开始采访 {{ selectedInterviewee.name }}
        </van-button>
      </div>
    </div>

    <!-- 采访对话界面 -->
    <template v-else>
      <!-- 采访对象信息 -->
      <div class="interviewee-info">
        <div class="avatar" :style="{ '--fv-avatar-bg': selectedInterviewee.color }">
          <span class="avatar-text">{{ selectedInterviewee.name.charAt(0) }}</span>
        </div>
        <div class="info-content">
          <div class="name">{{ selectedInterviewee.name }}</div>
          <div class="meta">
            {{ intervieweeMeta }}
            <span v-if="recordingDuration" class="duration">
              {{ formatDuration(recordingDuration) }}
            </span>
          </div>
        </div>
        <van-button size="small" round :loading="ending" :disabled="ending" @click="endInterview">
          {{ ending ? '保存中…' : '结束' }}
        </van-button>
      </div>

      <!-- R51.2：保存失败提示（内容仍留在页面，不清空、不显示成功页） -->
      <div v-if="savingError" class="save-error-bar" role="alert">
        <span class="save-error-text">{{ savingError }}</span>
        <van-button size="small" type="danger" round :loading="ending" @click="endInterview">重试保存</van-button>
      </div>

      <!-- 对话区域 -->
      <div class="chat-area" ref="chatArea">
        <div
          v-for="(message, index) in messages"
          :key="index"
          :class="['message-item', message.role, { 'is-question': message.kind === 'question' }]"
        >
          <div v-if="message.role === 'ai' && message.kind !== 'question'" class="message-avatar ai-avatar">采</div>
          <div class="message-content">
            <div v-if="message.kind === 'question'" class="question-card">
              <div class="question-label">
                <van-icon name="question-o" size="13" /> 采访提纲
              </div>
              <div class="question-text">{{ message.text }}</div>
              <div class="question-skip" @click="skipQuestion">跳过这题，换下一个</div>
            </div>
            <div v-else-if="message.role === 'user'" class="quote-wrap">
              <div class="said-by">{{ (selectedInterviewee && selectedInterviewee.name) || '家人的话' }}</div>
              <div class="message-bubble user">{{ message.text }}</div>
            </div>
            <div v-else class="message-bubble" :class="message.role">{{ message.text }}</div>
            <audio
              v-if="message.audioUrl"
              :src="message.audioUrl"
              controls
              preload="none"
              class="voice-audio"
            />
            <div v-if="message.audioStatus === 'text_only'" class="audio-dropped-note">原声未保留，仅保留文字</div>
            <!-- R51.2 / R51.3：原声未完成时保留恢复入口；仅内存/本地失败时不得声称已可靠保存 -->
            <div
              v-else-if="message.audioStatus === 'failed'"
              class="audio-retry-row"
              :class="{ 'is-unsafe': !isAudioDurable(message) }"
            >
              <span v-if="!isAudioDurable(message)" class="audio-unsafe-text">
                原声尚未可靠保存：{{ message.audioPersist === 'none' ? '本机持久化失败' : '浏览器无法写入本机存储' }}，当前仅暂存在本页内存；关闭或刷新页面可能丢失。
              </span>
              <span v-else-if="message.audioUploaded" class="audio-retry-text">原声已上传，记录待保存</span>
              <span v-else class="audio-retry-text">原声未上传，已保留在本机</span>
              <div class="audio-retry-actions">
                <button
                  type="button"
                  class="audio-retry-btn"
                  :disabled="retryingId === message.audioJobId"
                  @click="retryAudio(message)"
                >{{ retryingId === message.audioJobId ? '正在重试…' : (message.audioUploaded ? '重试保存记录' : '重试上传原声') }}</button>
                <template v-if="!isAudioDurable(message)">
                  <button type="button" class="audio-local-btn" @click="retryLocalSave(message)">重试保存到本机</button>
                  <button type="button" class="audio-text-only-btn" @click="keepTextOnly(message)">仅保留文字</button>
                </template>
              </div>
            </div>
            <div v-else-if="message.audioStatus === 'done' && message.audioRecordSaved === false" class="audio-save-row">
              <span class="audio-save-text">原声已上传，但记录尚未保存到本机</span>
              <button
                type="button"
                class="audio-retry-btn"
                :disabled="retryingId === message.audioJobId"
                @click="retryAudio(message)"
              >{{ retryingId === message.audioJobId ? '正在重试…' : '重试保存记录' }}</button>
            </div>
            <div class="message-time">{{ message.time }}</div>
          </div>
        </div>

        <!-- AI 思考中 -->
        <div v-if="aiThinking" class="message-item ai">
          <div class="message-avatar ai-avatar">AI</div>
          <div class="message-content">
            <div class="message-bubble ai typing">
              <span></span><span></span><span></span>
            </div>
          </div>
        </div>

        <!-- 录音中提示 -->
        <div v-if="isRecording" class="recording-indicator" @click="stopRecording">
          <div class="recording-wave">
            <span></span>
            <span></span>
            <span></span>
            <span></span>
            <span></span>
          </div>
          <span>正在录音... 点击停止</span>
          <div v-if="transcribedText" class="transcription-preview">
            {{ transcribedText }}
          </div>
        </div>

        <!-- 转文字中提示 -->
        <div v-if="isTranscribing" class="transcribing-indicator">
          <van-loading type="spinner" size="20" color="var(--fv-primary)" />
          <span>正在把录音转成文字…</span>
        </div>
      </div>

      <!-- 底部操作区 -->
      <div class="action-bar">
        <!-- 手动输入框 -->
        <div v-if="!isRecording && !isTranscribing" class="manual-input">
          <van-field
            v-model="manualInputText"
            type="textarea"
            rows="2"
            placeholder="或手动输入文字..."
            autosize
          />
          <van-button
            type="primary"
            size="small"
            :disabled="!manualInputText.trim()"
            @click="sendManualInput"
            class="fv-btn-gap-top"
          >
            发送
          </van-button>
        </div>

        <van-button
          v-if="!isRecording && !isTranscribing"
          type="primary"
          block
          round
          size="large"
          class="record-btn"
          @click="startRecording"
        >
          <van-icon name="audio" size="18" class="fv-icon-gap" />
          点击录音
        </van-button>

        <van-button
          v-else-if="isRecording"
          type="danger"
          block
          round
          size="large"
          @click="stopRecording"
        >
          <van-icon name="stop-circle-o" size="18" class="fv-icon-gap" /> 停止录音
        </van-button>

        <van-button
          v-else
          type="default"
          block
          round
          size="large"
          loading
          loading-text="处理中..."
        />
      </div>
    </template>

    <!-- 采访历史弹窗 -->
    <van-popup v-model:show="showHistory" position="bottom" round class="fv-popup-h75">
      <div class="history-panel">
        <div class="history-header">
          <h3>采访记录</h3>
          <van-icon name="cross" size="20" @click="showHistory = false" />
        </div>
        <div class="history-list">
          <div v-if="interviewSessions.length === 0" class="empty-history">
            <van-icon name="chat-o" size="48" color="#ddd" />
            <p>暂无采访记录</p>
          </div>
          <div
            v-for="session in interviewSessions"
            :key="session.id"
            class="history-card"
            @click="viewSession(session)"
          >
            <div class="history-avatar" :style="{ '--fv-avatar-bg': session.interviewee.color }">
              <span class="avatar-text">{{ session.interviewee.name.charAt(0) }}</span>
            </div>
            <div class="history-info">
              <div class="history-name">{{ session.interviewee.name }}</div>
              <div class="history-date">{{ cnDate(session.date) }}</div>
              <div class="history-stats">
                {{ session.messages.length }}条对话 · {{ formatDuration(session.duration) }}
                <span v-if="session.hasPendingAudio" class="history-pending"> · 有原声待上传</span>
              </div>
            </div>
            <van-icon name="arrow" color="var(--fv-ink-3)" />
          </div>
        </div>
      </div>
    </van-popup>

    <!-- 查看历史详情弹窗 -->
    <van-popup v-model:show="showSessionDetail" position="bottom" round class="fv-popup-h85">
      <div class="session-detail" v-if="currentSession">
        <div class="detail-header">
          <van-icon name="arrow-left" size="20" @click="showSessionDetail = false" />
          <span>与{{ currentSession.interviewee.name }}的采访</span>
          <van-icon name="share-o" size="20" @click="shareSession" />
        </div>
        <div class="detail-meta">
          <span>{{ cnDateTime(currentSession.date) }}</span>
          <span>聊了 {{ formatDuration(currentSession.duration) }}</span>
          <span>{{ currentSession.messages.length }}条对话</span>
        </div>
        <div class="detail-messages">
          <div
            v-for="(msg, idx) in currentSession.messages"
            :key="idx"
            :class="['message-item', msg.role]"
          >
            <div class="message-avatar" :class="{ 'ai-avatar': msg.role === 'ai' }">
              <span class="avatar-text-small">{{ msg.role === 'ai' ? 'AI' : currentSession.interviewee.name.charAt(0) }}</span>
            </div>
            <div class="message-content">
              <div class="message-bubble" :class="msg.role">{{ msg.text }}</div>
              <!-- R51.2 / R51.3：历史记录里的原声可重新播放；未上传成功或未写回的可重试 -->
              <audio
                v-if="detailAudioSrc(idx, msg)"
                :src="detailAudioSrc(idx, msg)"
                controls
                preload="none"
                class="voice-audio"
              />
              <div v-if="msg.audioStatus === 'text_only'" class="audio-dropped-note">原声未保留，仅保留文字</div>
              <div
                v-else-if="msg.audioStatus === 'failed' || (msg.audioStatus === 'done' && msg.audioRecordSaved === false)"
                class="audio-retry-row"
                :class="{ 'is-unsafe': msg.audioStatus === 'failed' && msg.audioPersist && msg.audioPersist !== 'indexeddb' }"
              >
                <span v-if="msg.audioStatus === 'failed' && msg.audioPersist && msg.audioPersist !== 'indexeddb'" class="audio-unsafe-text">
                  原声尚未可靠保存：之前仅暂存在页面内存，可能已丢失。
                </span>
                <span v-else-if="msg.audioStatus === 'done'" class="audio-save-text">原声已上传，但记录尚未写回</span>
                <span v-else-if="msg.audioUploaded" class="audio-retry-text">原声已上传，记录待保存</span>
                <span v-else class="audio-retry-text">原声未上传，已保留在本机</span>
                <div class="audio-retry-actions">
                  <button
                    type="button"
                    class="audio-retry-btn"
                    :disabled="retryingId === msg.audioJobId"
                    @click="retryAudio(msg, currentSession)"
                  >{{ retryingId === msg.audioJobId ? '正在重试…' : ((msg.audioUploaded || msg.audioStatus === 'done') ? '重试保存记录' : '重试上传原声') }}</button>
                </div>
              </div>
              <div class="message-time">{{ msg.time }}</div>
            </div>
          </div>
        </div>
        <div class="detail-actions">
          <van-button type="primary" round block @click="exportSession">
            <van-icon name="down" class="fv-icon-gap" /> 导出采访记录
          </van-button>
        </div>
      </div>
    </van-popup>

    <!-- 采访结束后：给这段故事标一个年份 -->
    <van-popup v-model:show="showYearAsk" position="bottom" round @closed="onYearAskClosed">
      <div class="year-ask">
        <div class="ya-head">
          <h3>这段故事，是哪一年的事？</h3>
          <p v-if="finishedInfo" class="ya-context">
            {{ finishedInfo.name }} · 「{{ finishedInfo.quote }}」
          </p>
          <p class="ya-hint">标上年份，它才能进「家族年轮」，和家人的出生、搬迁排在同一条线上。</p>
        </div>
        <div v-if="yearSuggestions.length" class="ya-chips">
          <span class="ya-chip-label">原话里提到过</span>
          <button
            v-for="y in yearSuggestions"
            :key="y"
            type="button"
            class="ya-chip"
            :class="{ active: String(yearDraft) === String(y) }"
            @click="pickYear(y)"
          >{{ y }}</button>
        </div>
        <div class="ya-input">
          <input
            v-model="yearDraft"
            type="tel"
            inputmode="numeric"
            maxlength="4"
            placeholder="或自己填，比如 1980"
          />
          <span>年</span>
        </div>
        <div class="ya-foot">
          <van-button round block type="primary" :disabled="!canSaveYear" @click="saveYear">
            记下这一年
          </van-button>
          <van-button round block plain @click="skipYear">这段说不清，先跳过</van-button>
        </div>
      </div>
    </van-popup>
  </div>
</template>

<script setup>
import { useRouter, onBeforeRouteLeave } from 'vue-router'
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from 'vue'
import { showToast, showConfirmDialog } from 'vant'
import speechRecognizer from '@/utils/speech'
import audioRecorder from '@/utils/recorder'
import { mediaAPI } from '@/utils/api'
import { resolveMediaUrl } from '@/utils/media'
import storage, { STORAGE_KEYS } from '@/utils/storage'
import { registerSessionExitGuard } from '@/utils/sessionExitGuard.js'
import {
  saveDraft,
  readDraft,
  clearDraft,
  savePendingAudio,
  loadPendingAudio,
  removePendingAudio,
  clearPendingAudioForScope,
  currentScope,
  scopeMatches,
  buildTextOnlyCandidate,
  runTextOnlyTransaction,
  collectAudioRisks,
  resolveAudioExit,
  PERSISTENCE
} from '@/utils/interviewDraft'
import { interviewAPI } from '@/utils/api'
import { cloudChat, getCloudSession } from '@/services/cloud'
import EmptyState from '@/components/EmptyState.vue'
import { suggestStoryYears, normalizeStoryYear } from '@/utils/storyYear'
import { cnDate, cnDateTime } from '@/utils/timeText'

const router = useRouter()
// 统一回首页：不逐页后退，回到首页后安卓返回键可直接退出
const goHome = () => router.replace('/')

// 从 localStorage 加载采访对象
const interviewees = ref(storage.get(STORAGE_KEYS.INTERVIEWEES, []))
const aiMode = ref('demo')
const aiLabel = ref('')
const aiThinking = ref(false)

const applyAiMode = (demo) => {
  aiMode.value = demo ? 'demo' : 'live'
}
const selectedInterviewee = ref(null)

// 顶部信息行：空字段不留下多余的“·”
const intervieweeMeta = computed(() => {
  const p = selectedInterviewee.value || {}
  return [p.age ? `${p.age}岁` : '', p.hometown || '', p.relationship || '']
    .filter(Boolean)
    .join(' · ')
})
const sessionId = ref(null)
const messages = ref([])
const isRecording = ref(false)
// R51.2：停止录音 → 原声上传 → 转写 的进行态（原 isTranscribing 只覆盖了其中一部分）
const stopping = ref(false)
const isTranscribing = computed(() => stopping.value)
const recordingDuration = ref(0)
const chatArea = ref(null)
const transcribedText = ref('')
const manualInputText = ref('')
const showHistory = ref(false)
const showSessionDetail = ref(false)
const currentSession = ref(null)
const showYearAsk = ref(false)
const yearDraft = ref('')
const yearSuggestions = ref([])
// 结束采访后的完成页（有它就不再退回设置表单）
const finishedInfo = ref(null)
let pendingYearSessionId = null
let durationTimer = null
let currentSessionId = null

// ---------- R51.2 采访数据可靠性状态 ----------
const ending = ref(false) // 结束保存进行中：同时作为防重复提交锁
const savingError = ref('') // 保存失败原因（失败时页面内容保留，可重试）
const totalDuration = ref(0) // 本次采访累计录音时长（秒）；不再使用会被清零的 recordingDuration
const pendingJobs = ref([]) // 原声上传失败、仍在本机保留、等待重试的录音任务（不含 Blob，可写草稿）
const retryingId = ref('') // 正在重试原声的消息对应 jobId
const draftNotice = ref(null) // 可恢复的未完成采访草稿提示
const localSavedAt = ref(null) // 最近一次成功保存到本机的时间
const syncStatus = ref('idle') // 本地存储的同步状态：idle | syncing | error | offline
const lastSyncedAt = ref(null)
const detailAudioUrls = ref({}) // 历史详情弹窗中按消息索引换取的可用音频地址
const jobRecords = new Map() // jobId -> { blob, file, filename, duration, liveText, persistence, uploaded }（原始录音只放内存 + IndexedDB）
let activeTask = null // 正在进行的「停止录音 → 上传 → 转写」任务；结束采访前必须等它完成
let draftStartedAt = null
let unsubscribeSync = null
let pageAlive = true // R51.3：组件卸载（切换账号/家庭会重新挂载页面）后，旧异步任务不得再写任何本地数据
const END_WAIT_TIMEOUT_MS = 10000 // 结束采访等待上传任务的上限；超时保留现场供用户重试，不销毁录音

// M01 补修：退出风险识别与实际处理目标共用同一数据源 collectAudioRisks
// （消息 + pendingJobs + 内存记录合并去重，覆盖 failed/uploading/
// uploaded_pending_save/memory-only/未关联 pendingJob）；计数即处理目标数。
const unsafeAudioRisks = computed(() =>
  collectAudioRisks(messages.value, pendingJobs.value, jobRecords)
)
const unsafeAudioCount = computed(() => unsafeAudioRisks.value.length)

// 原声是否已可靠保存到本机
const isAudioDurable = (msg) => Boolean(msg) && msg.audioPersist === PERSISTENCE.INDEXEDDB
const audioNeedsSave = (msg) => Boolean(msg) && (
  msg.audioStatus === 'failed' ||
  (msg.audioStatus === 'done' && msg.audioRecordSaved === false)
)

// 从 localStorage 加载采访历史
const interviewSessions = ref(storage.get(STORAGE_KEYS.INTERVIEW_SESSIONS, []))

// 新采访对象表单
const newInterviewee = ref({
  name: '',
  age: '',
  hometown: '',
  relationship: ''
})

// AI 话题库 - 通用 + 按关系分类
const topicPool = {
  general: [
    '您小时候最开心的事情是什么？',
    '您还记得小时候住在哪里吗？那个地方现在变成什么样了？',
    '您年轻时候有什么梦想？后来实现了吗？',
    '您这辈子最骄傲的事情是什么？',
    '您经历过最艰难的时期是什么时候？怎么熬过来的？',
    '您有什么人生格言或者教训想留给后辈的？',
    '您小时候过年都有什么习俗？',
    '您觉得这些年变化最大的是什么？',
    '您最珍惜的一段回忆是什么？',
    '如果能回到过去，您最想回到哪个时刻？'
  ],
  '爷爷': [
    '爷爷，您小时候过年都吃什么？有没有什么特别的年菜？',
    '您还记得太爷爷年轻时候是做什么的吗？',
    '您小时候上学吗？那时候的学校是什么样的？',
    '您和奶奶是怎么认识的？当时是什么情况？',
    '您年轻时最拿手的本事是什么？',
    '您经历过的最难忘的一件事是什么？'
  ],
  '奶奶': [
    '奶奶，您年轻时候最喜欢做什么？',
    '您有什么拿手菜可以教教我吗？具体怎么做的？',
    '您小时候家里是什么样的条件？',
    '您和爷爷是怎么走到一起的？',
    '您带大几个孩子？那时候养孩子有什么难处？',
    '您对我们这些晚辈有什么想说的吗？'
  ],
  '爸爸': [
    '爸，您小时候最调皮的事是什么？',
    '您年轻时候有什么梦想？实现了吗？',
    '您和妈妈是怎么认识的？',
    '您工作中最难忘的经历是什么？',
    '您对我有什么期望吗？',
    '您觉得咱们家最大的变化是什么？'
  ],
  '妈妈': [
    '妈，您小时候最喜欢做什么？',
    '您和爸爸是怎么认识的？',
    '您觉得养我最大的挑战是什么？',
    '您有什么特别的家传菜吗？',
    '您年轻时候有什么遗憾的事吗？',
    '您最希望我成为什么样的人？'
  ]
}

// 格式化时长
const formatDuration = (seconds) => {
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

// 保存采访对象列表（返回是否真的写入成功，供调用方判断，避免“写失败还提示成功”）
const saveInterviewees = () => storage.set(STORAGE_KEYS.INTERVIEWEES, interviewees.value)

// ---------- R51.2 草稿 / 存储辅助 ----------
const isSameActiveScope = (scopeAtStart) => {
  if (!pageAlive) return false
  if (!scopeAtStart) return true
  return scopeMatches(currentScope(), scopeAtStart)
}

// 写入或更新一条待处理录音任务（元数据可写草稿；不含 Blob）
const upsertPendingJob = (job, status, persistence) => {
  if (!job || !job.id) return
  const meta = {
    id: job.id,
    filename: job.filename || '',
    duration: Number(job.duration) || 0,
    liveText: job.liveText || '',
    status: status || job.status || 'failed',
    persistence: persistence || job.persistence || PERSISTENCE.NONE,
    error: job.error || ''
  }
  const rest = pendingJobs.value.filter((j) => j && j.id !== job.id)
  pendingJobs.value = [...rest, meta]
}

const removePendingJob = (jobId) => {
  pendingJobs.value = pendingJobs.value.filter((j) => j && j.id !== jobId)
}

// 把当前未完成的采访写入本机草稿（仅本机、按家庭 + 用户隔离；不参与云端同步）
// 返回是否真的写入成功；scopeAtStart 用于阻止切换账号/家庭后的旧异步任务写错作用域
const persistDraft = (scopeAtStart, snapshot = null) => {
  if (scopeAtStart && !isSameActiveScope(scopeAtStart)) return false
  if (finishedInfo.value) return false
  if (!currentSessionId || !selectedInterviewee.value) return false
  const snapshotMessages = snapshot ? snapshot.messages : messages.value
  const snapshotPending = snapshot ? snapshot.pendingJobs : pendingJobs.value
  if (!Array.isArray(snapshotMessages) || snapshotMessages.length === 0) return false
  const pending = snapshotPending.map((j) => ({
    id: j.id,
    filename: j.filename || '',
    duration: j.duration || 0,
    liveText: j.liveText || '',
    error: j.error || '',
    status: j.status || 'failed',
    persistence: j.persistence || PERSISTENCE.NONE
  }))
  return saveDraft({
    sessionId: currentSessionId,
    startedAt: draftStartedAt || Date.now(),
    interviewee: { ...selectedInterviewee.value },
    messages: snapshotMessages.map((m) => ({ ...m })),
    totalDuration: totalDuration.value,
    pendingJobs: pending
  })
}

let unsubscribeLogoutGuard = null

// 启动时尝试读取可恢复草稿（身份不匹配时 readDraft 已返回 null，不会串家庭/串用户）
const loadDraftCandidate = () => {
  if (currentSessionId) return
  const draft = readDraft()
  if (!draft) {
    draftNotice.value = null
    return
  }
  draftNotice.value = {
    ...draft,
    pendingCount: Array.isArray(draft.pendingJobs) ? draft.pendingJobs.length : 0
  }
}

const pushUserMessage = (payload) => {
  messages.value.push({ role: 'user', time: getCurrentTime(), ...payload })
  scrollToBottom()
  // 返回响应式数组里的那条消息（后续重试/补原声需要修改它）
  return messages.value[messages.value.length - 1]
}

// 新建待处理录音任务对象（元数据可写草稿；Blob 另存内存 + IndexedDB）
const createJob = (record, liveText) => {
  const ext = audioRecorder.getFileExtension()
  const ts = Date.now()
  const job = {
    id: `job-${ts}-${Math.random().toString(36).slice(2, 8)}`,
    filename: `interview-${ts}.${ext}`,
    duration: Number(record.duration) || 0,
    liveText: String(liveText || '').trim(),
    status: 'uploading',
    error: ''
  }
  return job
}

// 选择采访对象
const selectInterviewee = (person) => {
  selectedInterviewee.value = person
}

// 删除采访对象（TA 的采访记录一并删除）
const removeInterviewee = (person) => {
  const related = interviewSessions.value.filter(
    s => s.interviewee && s.interviewee.id === person.id
  )
  showConfirmDialog({
    title: '删除采访对象',
    message: related.length
      ? `确定删除「${person.name}」吗？\nTA 的 ${related.length} 条采访记录也会一并删除。`
      : `确定删除「${person.name}」吗？`,
    confirmButtonText: '删除',
    confirmButtonColor: 'var(--fv-primary)'
  })
    .then(() => {
      interviewees.value = interviewees.value.filter(p => p.id !== person.id)
      saveInterviewees()
      if (related.length) {
        interviewSessions.value = interviewSessions.value.filter(
          s => !(s.interviewee && s.interviewee.id === person.id)
        )
        storage.set(STORAGE_KEYS.INTERVIEW_SESSIONS, interviewSessions.value)
      }
      if (selectedInterviewee.value?.id === person.id) {
        selectedInterviewee.value = null
      }
      showToast('已删除')
    })
    .catch(() => {})
}

// 添加采访对象
const addInterviewee = () => {
  if (!newInterviewee.value.name) {
    showToast('请输入称呼')
    return
  }

  const colors = [
    'var(--fv-primary)', 'var(--fv-primary-deep)', '#ff9500', 'var(--fv-primary)',
    '#34c759', '#af52de', '#ff2d55', '#00c7be'
  ]

  const name = newInterviewee.value.name

  const newPerson = {
    id: Date.now(),
    name: name,
    age: parseInt(newInterviewee.value.age) || null,
    hometown: newInterviewee.value.hometown,
    relationship: newInterviewee.value.relationship,
    color: colors[Math.floor(Math.random() * colors.length)],
    sessions_count: 0,
    created_at: new Date().toISOString()
  }

  interviewees.value.push(newPerson)
  saveInterviewees()
  selectedInterviewee.value = newPerson
  showToast('添加成功')

  newInterviewee.value = { name: '', age: '', hometown: '', relationship: '' }
}

// 获取下一个话题
const getNextTopic = () => {
  const name = selectedInterviewee.value?.name || ''
  const topics = topicPool[name] || topicPool.general

  const askedTopics = messages.value
    .filter(m => m.role === 'ai')
    .map(m => m.text)

  const unasked = topics.filter(t => !askedTopics.some(a => a.includes(t) || t.includes(a)))

  if (unasked.length > 0) {
    return unasked[Math.floor(Math.random() * unasked.length)]
  }
  const generalUnasked = topicPool.general.filter(t => !askedTopics.some(a => a.includes(t)))
  return generalUnasked.length > 0
    ? generalUnasked[Math.floor(Math.random() * generalUnasked.length)]
    : '您还有什么想分享的故事吗？'
}

// 云大模型提示词（与服务端保持一致的行为约束；system 必须是 messages[0]）
const buildCloudSystem = (interviewee = {}) => {
  const facts = []
  if (interviewee.name) facts.push(`称呼：${interviewee.name}`)
  if (interviewee.age) facts.push(`年龄：${interviewee.age} 岁`)
  if (interviewee.hometown) facts.push(`籍贯：${interviewee.hometown}`)
  if (interviewee.relationship) facts.push(`与记录者的关系：${interviewee.relationship}`)

  return [
    '你是家里晚辈请来的“采访助手”，正在帮一个家庭把长辈讲的事原样留下来。',
    `采访对象：${facts.length ? facts.join('；') : '一位家中长辈'}`,
    '要求：',
    '1. 开头先轻轻接一句对方刚说的具体内容（不超过 15 字），不要夸奖、不要感叹，不要重复对方原话',
    '2. 然后只问一个问题，问得具体、有画面感（哪一年、哪道菜、谁在场、什么声音），不要问笼统的大问题',
    '3. 语气像晚辈陪长辈唠家常，用“您”，不用书面语，不说“您能详细说说吗”“这真是一段宝贵的回忆”这类套话',
    '4. 简体中文，总共不超过 60 字，只用一个问号，不要分段编号，不要加“AI：”之类前缀',
    '5. 不要编造对方的经历，不要替对方回答，不要总结人生道理',
    '6. 不要再问之前已经聊过的话题（下面历史里出现过的内容就跳过）'
  ].join('\n')
}

const toCloudMessages = (history = []) =>
  history
    .slice(-20)
    .filter(m => m && m.text)
    .map(m => ({
      role: m.role === 'ai' ? 'assistant' : 'user',
      content: String(m.text).slice(0, 1000)
    }))

/** 云大模型优先；未登录云账号或调用失败时返回 null，由调用方降级 */
const requestCloudTurn = async (messagesPayload) => {
  try {
    const session = await getCloudSession()
    if (!session) return null
    const text = await cloudChat(messagesPayload, { temperature: 0.85 })
    return text?.trim() || null
  } catch (err) {
    console.warn('[cloud] 大模型调用失败，尝试其它通道', err)
    return null
  }
}

// 请求一轮 AI 回应（云大模型 → 服务端 → 本地话题库）
const requestAiTurn = async (userText) => {
  // R51.2：绑定发起时的会话，结束/切换后迟到的 AI 回复不得再写进下一条会话
  const turnSessionId = currentSessionId
  aiThinking.value = true
  scrollToBottom()
  let text = ''

  const baseMessages = toCloudMessages(messages.value.slice(0, -1))
  const cloudMessages = [
    { role: 'system', content: buildCloudSystem(selectedInterviewee.value) },
    ...baseMessages,
    { role: 'user', content: String(userText || '').slice(0, 2000) }
  ]
  const cloudText = await requestCloudTurn(cloudMessages)
  if (cloudText) {
    text = cloudText
    applyAiMode(false)
    aiLabel.value = '云端大模型'
  } else {
    try {
      const result = await interviewAPI.turn({
        interviewee: selectedInterviewee.value,
        history: messages.value.slice(0, -1),
        userText
      })
      // demo 文本是内置话术，会显得很假，直接忽略，走提纲模式
      if (result.success && result.data?.text && !result.data.demo) {
        text = result.data.text
        applyAiMode(false)
      }
    } catch (err) {
      console.warn('AI 接口不可用，使用采访提纲', err)
    }
  }

  aiThinking.value = false
  if (currentSessionId !== turnSessionId) return

  if (!text) {
    applyAiMode(true)
    pushNextQuestion()
    return
  }

  messages.value.push({ role: 'ai', text, time: getCurrentTime() })
  scrollToBottom()
}

// 没有 AI 时：只把下一个问题摆出来，不假装对话
const pushNextQuestion = () => {
  messages.value.push({
    role: 'ai',
    kind: 'question',
    text: getNextTopic(),
    time: getCurrentTime()
  })
  scrollToBottom()
}

// 跳过这一题
const skipQuestion = () => {
  pushNextQuestion()
}

// 开始采访
const startInterview = async () => {
  if (!selectedInterviewee.value) {
    showToast('请先选择采访对象')
    return
  }

  currentSessionId = Date.now()
  sessionId.value = currentSessionId
  // R51.2：新采访从零累计；之前遗留的待重试任务不跨会话混用
  draftStartedAt = Date.now()
  totalDuration.value = 0
  pendingJobs.value = []
  jobRecords.clear()
  savingError.value = ''
  draftNotice.value = null
  messages.value = []
  aiThinking.value = true

  let text = ''

  const cloudText = await requestCloudTurn([
    { role: 'system', content: buildCloudSystem(selectedInterviewee.value) },
    {
      role: 'user',
      content:
        '采访刚开始。请用一句符合我们关系的招呼开场，然后问出第一个问题（例如童年、家乡、家常菜这类容易开口的话题）。'
    }
  ])
  if (cloudText) {
    text = cloudText
    applyAiMode(false)
    aiLabel.value = '云端大模型'
  } else {
    try {
      const result = await interviewAPI.opening(selectedInterviewee.value)
      if (result.success && result.data?.text && !result.data.demo) {
        text = result.data.text
        applyAiMode(false)
      }
    } catch (err) {
      console.warn('AI 接口不可用，使用采访提纲', err)
    }
  }

  aiThinking.value = false

  if (!text) {
    applyAiMode(true)
    messages.value = [
      {
        role: 'ai',
        kind: 'question',
        text: `我们照采访提纲慢慢聊，一次一个问题。回答不上来就说「跳过」。\n\n${getNextTopic()}`,
        time: getCurrentTime()
      }
    ]
    showToast('采访已开始')
    scrollToBottom()
    return
  }

  messages.value = [{ role: 'ai', text, time: getCurrentTime() }]

  showToast('采访已开始')
  scrollToBottom()
}

// 开始录音
// 统一路径：**先确保真的在录音**（MediaRecorder，任何浏览器都有），
// 浏览器原生语音识别只作为「边说边出字」的实时预览——安卓国内大多调不通，
// 不通也不影响结果，停止后交给服务端识别。
const startRecording = async () => {
  if (isRecording.value) return

  transcribedText.value = ''
  isRecording.value = true
  recordingDuration.value = 0

  durationTimer = setInterval(() => {
    recordingDuration.value++
    // 单次识别上限 5 分钟，提前提醒分段
    if (recordingDuration.value === 240) {
      showToast('已录 4 分钟，建议先停下，分几段讲更好整理')
    }
  }, 1000)

  try {
    await audioRecorder.start()
  } catch (err) {
    stopDurationTimer()
    isRecording.value = false
    const msg = err?.name === 'NotAllowedError'
      ? '麦克风权限被拒绝，请在浏览器设置里允许后再试'
      : (err?.message || '录音启动失败')
    showToast(msg)
    return
  }

  // 实时预览（可选能力，失败静默）
  if (speechRecognizer.recognition) {
    speechRecognizer.onResult = (result) => {
      transcribedText.value = result.full || result.final || result.interim || ''
    }
    speechRecognizer.onError = (error) => {
      console.warn('[speech] 原生识别不可用，改用服务端识别:', error)
    }
    speechRecognizer.onStart = () => {}
    speechRecognizer.onEnd = () => {}
    try {
      speechRecognizer.start()
    } catch {
      /* 实时预览失败不影响录音 */
    }
  }
}

const stopDurationTimer = () => {
  if (durationTimer) {
    clearInterval(durationTimer)
    durationTimer = null
  }
}

// 记录是否还需要补原声/补保存（用于会话的「有原声待上传」标记）
const messageNeedsAudioSave = (m) => Boolean(m) && (
  m.audioStatus === 'failed' ||
  (m.audioStatus === 'done' && m.audioRecordSaved === false)
)

// 确认服务器媒体引用可恢复：按 filename 换取可用签名地址；取不到视为尚未确认
const verifyServerAudioRef = async (filename, fallbackUrl = '') => {
  if (!filename) return Boolean(fallbackUrl)
  try {
    const url = await resolveMediaUrl(filename)
    return Boolean(url)
  } catch {
    return false
  }
}

// 当前采访内：上传成功后的统一收尾（按 R51.3 顺序：关联信息 → 持久化草稿并检查 → 验证引用 → 清理缓存）
const finalizeCurrentUpload = async (job, rec, uploaded, existingMsg) => {
  const scopeStart = rec && rec.scopeAtStart ? rec.scopeAtStart : null
  if (scopeStart && !isSameActiveScope(scopeStart)) return
  const { filename, url, transcription, skipped } = uploaded || {}
  const text = String(transcription || '').trim() || job.liveText || ''
  let msg = existingMsg || messages.value.find((m) => m.role === 'user' && m.audioJobId === job.id)
  if (msg) {
    msg.audio = filename || ''
    msg.audioUrl = url || ''
    msg.audioStatus = 'done'
    msg.audioPersist = (rec && rec.persistence) || msg.audioPersist || PERSISTENCE.NONE
    msg.audioRecordSaved = true
    delete msg.audioUploaded
    if (text) msg.text = text
    else if (String(msg.text || '').includes('（原声待上传）')) {
      msg.text = `语音留言 ${formatDuration(Number(job.duration) || 0)}`
    }
  } else {
    msg = pushUserMessage({
      text: text || `语音留言 ${formatDuration(Number(job.duration) || 0)}`,
      audio: filename || '',
      audioUrl: url || '',
      audioStatus: 'done',
      audioPersist: (rec && rec.persistence) || PERSISTENCE.NONE,
      audioRecordSaved: true,
      audioDuration: Number(job.duration) || 0,
      audioJobId: job.id
    })
  }
  scrollToBottom()

  // 3) 持久化草稿并检查结果：写失败不能清理原声缓存，也不能显示处理完成
  const saved = persistDraft(scopeStart)
  if (!saved) {
    msg.audioRecordSaved = false
    job.status = 'uploaded_pending_save'
    job.error = '原声已上传，但记录尚未保存到本机'
    upsertPendingJob(job, 'uploaded_pending_save', rec && rec.persistence)
    showToast('原声已上传，但记录尚未保存到本机，请重试保存')
    return
  }

  // 5) 确认服务器媒体引用可恢复；失败同样保留本机副本与待保存标记
  const refOk = await verifyServerAudioRef(filename, url)
  if (scopeStart && !isSameActiveScope(scopeStart)) return
  if (!refOk) {
    msg.audioRecordSaved = false
    job.status = 'uploaded_pending_save'
    job.error = '原声已上传，但暂时无法确认云端可播放'
    upsertPendingJob(job, 'uploaded_pending_save', rec && rec.persistence)
    persistDraft(scopeStart)
    showToast('原声已上传，但暂时无法确认云端可播放，已保留本机副本，请稍后重试保存')
    return
  }

  msg.audioRecordSaved = true
  // 6) 只有在记录保存成功且媒体引用可恢复后，才清除待上传缓存
  removePendingJob(job.id)
  jobRecords.delete(job.id)
  await removePendingAudio(job.id)
  persistDraft(scopeStart)

  // 对话推进：只在这里（全部处理完成后）才继续 AI 追问
  if (!msg.aiRequested) {
    msg.aiRequested = true
    if (text) {
      await requestAiTurn(text)
    } else {
      if (skipped === 'too_long') {
        showToast('这段较长，原声已保存；建议每段控制在 5 分钟内')
      }
      pushNextQuestion()
    }
  }
}

// 上传并转写一段录音。R51.3：失败时区分「已保留在本机」与「仅内存暂存/本地保存失败」，
// 后者必须明确提示尚未可靠保存、关闭或刷新可能丢失，且不得静默丢弃唯一原声副本。
const processAudioJob = async (job) => {
  const rec = jobRecords.get(job.id)
  const scopeStart = rec && rec.scopeAtStart ? rec.scopeAtStart : null
  let msg = messages.value.find((m) => m.role === 'user' && m.audioJobId === job.id)
  if (!rec || !rec.blob) {
    job.status = 'failed'
    job.error = '原始录音已丢失，无法重试'
    if (!msg) {
      msg = pushUserMessage({
        text: job.liveText || `语音留言 ${formatDuration(job.duration)}（原声未保留）`,
        audioJobId: job.id,
        audioStatus: 'text_only',
        audioPersist: PERSISTENCE.NONE,
        audioDropped: true,
        audioDuration: job.duration
      })
    }
    upsertPendingJob(job, 'failed', PERSISTENCE.NONE)
    persistDraft(scopeStart)
    showToast('原始录音已不在内存中，无法重试上传')
    return
  }
  if (scopeStart && !isSameActiveScope(scopeStart)) return

  // 之前已经上传成功（例如记录保存失败后重试）：绝不重复上传
  if (rec.uploaded && rec.uploaded.filename) {
    return finalizeCurrentUpload(job, rec, rec.uploaded, msg)
  }

  const ext = audioRecorder.getFileExtension()
  const file = rec.file || audioRecorder.blobToFile(rec.blob, job.filename || `interview-${Date.now()}.${ext}`)
  rec.file = file

  let res = null
  try {
    res = await mediaAPI.uploadAudio(file, job.duration)
  } catch (err) {
    res = { success: false, message: err?.message || '原声上传失败' }
  }
  if (scopeStart && !isSameActiveScope(scopeStart)) return

  if (!res || !res.success) {
    const persist = rec.persistence || PERSISTENCE.NONE
    job.status = 'failed'
    job.error = (res && res.message) || '原声上传失败'
    if (!msg) {
      msg = pushUserMessage({
        text: job.liveText
          ? job.liveText
          : `语音留言 ${formatDuration(job.duration)}（原声待上传）`,
        audioJobId: job.id,
        audioStatus: 'failed',
        audioPersist: persist,
        audioDuration: job.duration
      })
    } else {
      msg.audioStatus = 'failed'
      msg.audioPersist = persist
    }
    upsertPendingJob(job, 'failed', persist)
    persistDraft(scopeStart)
    if (persist === PERSISTENCE.INDEXEDDB) {
      showToast('原声上传失败，已保留在本机，可点击重试')
    } else if (persist === PERSISTENCE.MEMORY) {
      showToast('原声尚未可靠保存：仅暂存在本页内存，关闭或刷新可能丢失，请重试保存到本机或重新上传')
    } else {
      showToast('原声尚未可靠保存：本机持久化失败，仅本页内存保留，关闭或刷新可能丢失，请重试保存到本机或重新上传')
    }

    if (!msg.aiRequested) {
      msg.aiRequested = true
      if (job.liveText) {
        await requestAiTurn(msg.text)
      } else {
        pushNextQuestion()
      }
    }
    return
  }

  const { filename, url, transcription, skipped } = res.data || {}
  const uploaded = {
    filename: filename || '',
    url: url || '',
    transcription: String(transcription || ''),
    skipped: skipped || ''
  }
  // 上传成功：先把上传结果写进本机暂存（保留 Blob），再按顺序收尾
  rec.uploaded = uploaded
  const saveRes = await savePendingAudio(job.id, { ...rec, uploaded })
  if (saveRes && saveRes.persistence) rec.persistence = saveRes.persistence
  job.persistence = rec.persistence
  if (scopeStart && !isSameActiveScope(scopeStart)) return
  await finalizeCurrentUpload(job, rec, uploaded, msg)
}

// 历史会话：上传成功后的统一收尾（不改内存对象冒充成功；写回失败则保留原声缓存并可重试保存）
const finalizeSessionUpload = async (message, rec, uploaded, session) => {
  const scopeStart = currentScope()
  if (!isSameActiveScope(scopeStart)) return
  const jobId = message.audioJobId
  const { filename, url, transcription } = uploaded || {}
  const newText = String(transcription || '').trim()
  const dur = Number(message.audioDuration) || Number(rec.duration) || 0
  const nextText = newText || (String(message.text || '').includes('（原声待上传）')
    ? `语音留言 ${formatDuration(dur)}`
    : message.text)
  const baseUpdated = {
    ...message,
    audio: filename || '',
    audioUrl: url || '',
    audioStatus: 'done',
    audioPersist: rec.persistence || PERSISTENCE.INDEXEDDB,
    audioRecordSaved: true,
    text: nextText
  }
  delete baseUpdated.audioUploaded

  const writeSession = (msgObj) => {
    const list = storage.get(STORAGE_KEYS.INTERVIEW_SESSIONS, [])
    if (!Array.isArray(list)) return null
    const sIdx = list.findIndex((s) => s && String(s.id) === String(session.id))
    if (sIdx < 0) return null
    const msgs = Array.isArray(list[sIdx].messages) ? list[sIdx].messages.map((m) => ({ ...m })) : []
    const mIdx = msgs.findIndex((m) => m && m.audioJobId === jobId)
    if (mIdx < 0) return null
    msgs[mIdx] = msgObj
    const next = list.slice()
    next[sIdx] = {
      ...list[sIdx],
      messages: msgs,
      hasPendingAudio: msgs.some((m) => messageNeedsAudioSave(m))
    }
    if (!storage.set(STORAGE_KEYS.INTERVIEW_SESSIONS, next)) return null
    interviewSessions.value = next
    currentSession.value = next[sIdx]
    return next[sIdx]
  }

  // 3) 持久化正式记录并检查结果
  const written = writeSession(baseUpdated)
  if (!written) {
    // 关联记录写入失败：保留本机原声与已上传信息，不清理缓存；不假装全部完成
    message.audioUploaded = true
    message.audioRecordSaved = false
    showToast('原声已上传，但记录写回失败，已保留本机副本，请重试保存')
    return
  }
  Object.assign(message, baseUpdated)

  // 5) 确认服务器媒体引用可恢复
  const refOk = await verifyServerAudioRef(filename, url)
  if (!isSameActiveScope(scopeStart)) return
  if (!refOk) {
    writeSession({ ...baseUpdated, audioRecordSaved: false })
    message.audioRecordSaved = false
    showToast('原声已上传，但暂时无法确认云端可播放，已保留本机副本，请稍后重试保存')
    return
  }

  // 6) 清除待上传缓存
  jobRecords.delete(jobId)
  removePendingJob(jobId)
  await removePendingAudio(jobId)
  if (finishedInfo.value && String(finishedInfo.value.id) === String(session.id)) {
    finishedInfo.value.hasPendingAudio = nextHasPendingAudio(session.id)
  }
  showToast('原声已保存')
}

// 原声重试：当前采访中的消息（session 为空）或已保存的历史会话消息（session 非空）
// R51.3：若原声已经上传成功（例如仅记录写回/草稿保存失败），重试只补保存，不重复上传。
const retryAudio = async (message, session = null) => {
  const jobId = message && message.audioJobId
  if (!jobId || retryingId.value) return
  retryingId.value = jobId
  const scopeStart = currentScope()
  try {
    if (!isSameActiveScope(scopeStart)) return
    let rec = jobRecords.get(jobId)
    if (!rec || !rec.blob) {
      const stored = await loadPendingAudio(jobId)
      if (stored && stored.blob) {
        rec = {
          blob: stored.blob,
          filename: stored.filename || message.audio || '',
          duration: Number(stored.duration) || Number(message.audioDuration) || 0,
          liveText: stored.liveText || '',
          uploaded: stored.uploaded || null,
          persistence: stored.persistence || PERSISTENCE.INDEXEDDB,
          scopeAtStart: scopeStart
        }
        jobRecords.set(jobId, rec)
      }
    }
    if (!isSameActiveScope(scopeStart)) return

    let uploaded = rec && rec.uploaded && rec.uploaded.filename ? rec.uploaded : null
    if (!uploaded && message.audio && (message.audioStatus === 'done' || message.audioUploaded)) {
      // 记录里已有服务器媒体名：说明此前已上传成功，直接进入补保存
      uploaded = { filename: message.audio, url: message.audioUrl || '', transcription: '', skipped: '' }
      if (rec) rec.uploaded = uploaded
    }

    if (!uploaded) {
      if (!rec || !rec.blob) {
        showToast('本机找不到这段原声，无法重试')
        return
      }
      const ext = audioRecorder.getFileExtension()
      const file = rec.file || audioRecorder.blobToFile(rec.blob, rec.filename || `interview-${Date.now()}.${ext}`)
      rec.file = file
      let res = null
      try {
        res = await mediaAPI.uploadAudio(file, Number(rec.duration || message.audioDuration) || 0)
      } catch (err) {
        res = { success: false, message: err?.message || '原声上传失败' }
      }
      if (!isSameActiveScope(scopeStart)) return
      if (!res || !res.success) {
        message.audioPersist = rec.persistence || message.audioPersist || PERSISTENCE.NONE
        showToast((res && res.message) || '原声上传失败，请稍后再试')
        return
      }
      const { filename, url, transcription, skipped } = res.data || {}
      uploaded = {
        filename: filename || '',
        url: url || '',
        transcription: String(transcription || ''),
        skipped: skipped || ''
      }
      rec.uploaded = uploaded
      const saveRes = await savePendingAudio(jobId, { ...rec, uploaded })
      if (saveRes && saveRes.persistence) rec.persistence = saveRes.persistence
      if (!isSameActiveScope(scopeStart)) return
    }

    if (session) {
      await finalizeSessionUpload(message, rec, uploaded, session)
    } else {
      const job = {
        id: jobId,
        filename: (rec && rec.filename) || message.audio || '',
        duration: Number((rec && rec.duration) || message.audioDuration) || 0,
        liveText: (rec && rec.liveText) || '',
        persistence: rec && rec.persistence,
        status: 'uploaded_pending_save',
        error: ''
      }
      if (rec && !rec.scopeAtStart) rec.scopeAtStart = scopeStart
      await finalizeCurrentUpload(job, rec, uploaded, message)
    }
  } finally {
    retryingId.value = ''
  }
}

// 仅重试把内存中的原声写入本机（不重新上传）
const retryLocalSave = async (message) => {
  const jobId = message && message.audioJobId
  if (!jobId) return
  const scopeStart = currentScope()
  let rec = jobRecords.get(jobId)
  if (!rec || !rec.blob) {
    const stored = await loadPendingAudio(jobId)
    if (stored && stored.blob) {
      rec = {
        blob: stored.blob,
        filename: stored.filename || '',
        duration: Number(stored.duration) || Number(message.audioDuration) || 0,
        liveText: stored.liveText || '',
        uploaded: stored.uploaded || null,
        persistence: stored.persistence || PERSISTENCE.INDEXEDDB
      }
      jobRecords.set(jobId, rec)
    }
  }
  if (!rec || !rec.blob) {
    showToast('本机内存中已找不到这段原声，无法重新保存')
    return
  }
  const saveRes = await savePendingAudio(jobId, { ...rec })
  if (saveRes && saveRes.persistence) {
    rec.persistence = saveRes.persistence
    message.audioPersist = saveRes.persistence
    const pending = pendingJobs.value.find((j) => j.id === jobId)
    if (pending) upsertPendingJob(pending, pending.status, saveRes.persistence)
  }
  persistDraft(scopeStart)
  if (saveRes && saveRes.durable) {
    showToast('原声已保存到本机')
  } else if (saveRes && saveRes.persistence === PERSISTENCE.MEMORY) {
    showToast('仍无法写入本机存储：原声仅暂存在本页内存，关闭或刷新可能丢失')
  } else {
    showToast('本地保存失败：原声仅在本页内存，请勿关闭或刷新页面')
  }
}

// 用户明确选择「仅保留文字」后才允许丢弃唯一原声副本。
// M01 事务顺序：构建待保存记录 → 先持久化并检查结果 → 成功后才提交状态并清理原声缓存；
// 失败时保留原声与原始状态、明确提示，返回 false，调用方不得继续退出/结束或显示完成。
const textOnlyInFlight = new Map() // 防重复操作：同一段原声同时只允许一个事务
const applyTextOnly = (message, { silent = false } = {}) => {
  if (!message) return Promise.resolve(false)
  const lockKey = message.audioJobId || message
  if (textOnlyInFlight.has(lockKey)) return textOnlyInFlight.get(lockKey)
  const run = (async () => {
    const jobId = message.audioJobId
    const dur = Number(message.audioDuration) || 0
    const scopeStart = currentScope()
    const candidate = buildTextOnlyCandidate(
      messages.value,
      pendingJobs.value,
      message,
      `语音留言 ${formatDuration(dur)}（原声未保留）`
    )
    const result = await runTextOnlyTransaction({
      target: message,
      candidate,
      persist: (cand) => persistDraft(scopeStart, cand),
      commit: () => {
        const copy = candidate.messages[messages.value.indexOf(message)]
        if (copy) Object.assign(message, copy)
        delete message.audioRecordSaved
        delete message.audioUploaded
        if (jobId) {
          jobRecords.delete(jobId)
          removePendingJob(jobId)
        }
      },
      cleanup: async () => {
        if (jobId) await removePendingAudio(jobId)
      }
    })
    if (!result.ok) {
      if (!silent) showToast('保存失败：原声仍保留，请检查存储空间后重试')
      return false
    }
    if (!silent && !result.alreadyApplied) showToast('已仅保留文字，原声已丢弃')
    return true
  })()
  textOnlyInFlight.set(lockKey, run)
  run.finally(() => textOnlyInFlight.delete(lockKey))
  return run
}

const keepTextOnly = async (message) => {
  // 已上传但关联记录未保存：优先重试保存媒体引用，不得当普通文字丢弃原声
  const risk = collectAudioRisks(messages.value, pendingJobs.value, jobRecords)
    .find((r) => message && r.id === String(message.audioJobId))
  if (risk && risk.uploaded) {
    showToast('原声已上传，正在重试保存记录，不会丢弃原声')
    await retryAudio(message)
    return
  }
  try {
    await showConfirmDialog({
      title: '仅保留文字？',
      message: '这段原声还没有可靠保存到本机。选择「仅保留文字」后，原始录音会被丢弃且无法恢复。',
      confirmButtonText: '仅保留文字',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  await applyTextOnly(message)
}

const nextHasPendingAudio = (sessionId) => {
  const found = interviewSessions.value.find((s) => s && String(s.id) === String(sessionId))
  if (!found || !Array.isArray(found.messages)) return false
  return found.messages.some((m) => messageNeedsAudioSave(m))
}

// 停止录音：先停原生识别（拿实时文本作参考），原声先落本机（IndexedDB 暂存）再上传由服务端转写。
// 整个“停止 → 上传 → 转写”作为 activeTask 保留，结束采访前会等待它跑完（P0-01）。
const stopRecording = async () => {
  if (stopping.value) return activeTask
  if (!isRecording.value) return

  const run = async () => {
    isRecording.value = false
    stopping.value = true
    stopDurationTimer()

    let liveText = ''
    try {
      const finalText = speechRecognizer.stop()
      liveText = String(finalText || transcribedText.value || '').trim()
    } catch {
      liveText = String(transcribedText.value || '').trim()
    }

    let record = null
    try {
      record = await audioRecorder.stop()
    } catch (err) {
      console.warn('[record] 停止录音失败:', err)
    }

    const fallbackDuration = recordingDuration.value
    // 显示用的当前段读数归零；累计时长由 totalDuration 单独维护（P2-01）
    recordingDuration.value = 0
    transcribedText.value = ''

    try {
      // 录得太短 / 没录到：有实时文本就先用上
      if (!record || !record.blob || record.blob.size < 200) {
        if (liveText) {
          pushUserMessage({ text: liveText })
          await requestAiTurn(liveText)
        } else {
          showToast('没录到声音，请再试一次')
        }
        return
      }

      const scopeStart = currentScope()
      const duration = Number(record.duration) || fallbackDuration
      const job = createJob({ ...record, duration }, liveText)
      const rec = {
        blob: record.blob,
        filename: job.filename,
        duration: job.duration,
        liveText: job.liveText,
        uploaded: null,
        persistence: PERSISTENCE.NONE,
        scopeAtStart: scopeStart
      }
      jobRecords.set(job.id, rec)
      // R51.3：原声先落本机，并读取结构化持久化结果（indexeddb / memory / none）
      const persistRes = await savePendingAudio(job.id, rec)
      rec.persistence = (persistRes && persistRes.persistence) || PERSISTENCE.NONE
      job.persistence = rec.persistence
      if (!isSameActiveScope(scopeStart)) return
      // 登记一条待上传任务（元数据写草稿；只有在记录保存成功且引用可恢复后才移除）
      upsertPendingJob({ ...job, status: 'uploading' }, 'uploading', rec.persistence)
      // 累计时长：每段只累加一次（P2-01）
      totalDuration.value += Math.round(duration)
      persistDraft(scopeStart)
      if (!persistRes || !persistRes.durable) {
        showToast(rec.persistence === PERSISTENCE.MEMORY
          ? '本机存储不可用，原声仅暂存在本页内存，正在上传…'
          : '本机保存失败，原声仅暂存在本页内存，正在上传…')
      }

      await processAudioJob(job)
    } finally {
      stopping.value = false
      if (activeTask === task) activeTask = null
    }
  }

  const task = run()
  activeTask = task
  return task
}

// 发送手动输入的文字
const sendManualInput = async () => {
  if (!manualInputText.value.trim()) return

  const userInput = manualInputText.value
  messages.value.push({
    role: 'user',
    text: userInput,
    time: getCurrentTime()
  })

  manualInputText.value = ''
  scrollToBottom()

  await requestAiTurn(userInput)
}

// R51.3：给等待任务设置上限；超时只返回 false，不取消、不销毁正在进行的任务或录音
const waitTaskWithTimeout = (task, ms) => new Promise((resolve) => {
  let settled = false
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true
      resolve(false)
    }
  }, Math.max(0, ms))
  Promise.resolve(task).then(
    () => { if (!settled) { settled = true; clearTimeout(timer); resolve(true) } },
    () => { if (!settled) { settled = true; clearTimeout(timer); resolve(true) } }
  )
})

// M01 补修：结束采访与路由离开共用同一退出决策（同一风险数据源、同一处理顺序）。
// 已上传的先重试保存媒体引用（不重复上传）；未上传的须用户明确确认才仅保留文字；
// 无消息关联/上传进行中/任一步失败都阻止退出；处理后复检仍有风险不得退出。
const resolveExitRisks = async (context) => {
  const isEnd = context === 'end'
  return resolveAudioExit({
    getState: () => ({
      messages: messages.value,
      pendingJobs: pendingJobs.value,
      records: jobRecords
    }),
    retrySaveReference: async (risk) => {
      if (!risk.message) return false
      await retryAudio(risk.message)
      return !collectAudioRisks(messages.value, pendingJobs.value, jobRecords)
        .some((r) => r.id === risk.id)
    },
    applyTextOnly: (message) => applyTextOnly(message, { silent: true }),
    isUploadActive: () => Boolean(activeTask || stopping.value || isRecording.value),
    confirmTextOnly: async (risks) => {
      try {
        await showConfirmDialog({
          title: '有原声尚未可靠保存',
          message: `有 ${risks.length} 段原声只暂存在本页内存，${isEnd ? '关闭或刷新页面' : '离开页面'}可能丢失。可先点「先去处理」，重试保存到本机或重新上传；若仍要${isEnd ? '结束' : '离开'}，将只保留文字并丢弃这些原声。`,
          confirmButtonText: isEnd ? '仅保留文字并结束' : '仅保留文字并离开',
          cancelButtonText: isEnd ? '先去处理' : '留在本页'
        })
        return true
      } catch {
        return false
      }
    }
  })
}

const exitBlockedMessage = (result) => {
  const reasons = new Set((result.blocked || []).map((r) => r.blockReason))
  if (reasons.has('unlinked-pending-job') || reasons.has('uploaded-without-message')) {
    return '有原声任务未关联到消息，无法可靠保存，已留在本页。请先重试保存到本机或重新上传，仍无法恢复时不要关闭页面。'
  }
  if (reasons.has('retry-save-reference-failed')) {
    return '原声已上传，但记录保存仍失败，已留在本页。请检查存储空间后重试保存记录。'
  }
  if (reasons.has('upload-in-progress')) {
    return '录音正在上传处理中，请等它完成后再离开'
  }
  return '保存失败，原声仍保留，已留在本页，请重试'
}

// W10：AppShell/旧首页主动退出按钮会先走 authAPI.logout（吊销 Token + 清理会话 + sessionEpoch 重挂载），
// 该过程不经过 onBeforeRouteLeave。这里在退出吊销前复用完全相同的原声退出决策：
// - 上传/录音中或用户点「留在本页」/保存失败：返回 ok:false，authAPI.logout 直接取消且原地停留；
// - 无风险或用户明确「仅保留文字并离开」且落盘成功：返回 ok:true，继续原有安全退出流程。
const guardLogoutExit = async () => {
  if (activeTask || stopping.value || isRecording.value) {
    showToast('录音正在上传处理中，请等它完成后再退出')
    return { ok: false, reason: 'upload-in-progress' }
  }
  if (unsafeAudioCount.value <= 0) return { ok: true }
  const exitResult = await resolveExitRisks('leave')
  if (!exitResult.ok) {
    showToast(exitBlockedMessage(exitResult))
    return { ok: false, reason: 'audio-exit-unresolved' }
  }
  return { ok: true }
}

// 结束采访 - 先收尾所有未完成的录音任务，再保存；保存失败绝不显示成功、不计数、不清空内容（P0-01/P0-02）
// R51.3：等待上传有上限；超时保留现场与录音恢复能力，不销毁录音；仅内存暂存的原声退出前必须用户明确确认
const endInterview = async () => {
  if (ending.value || finishedInfo.value) return
  ending.value = true
  savingError.value = ''
  const scopeStart = currentScope()
  const waitTimeoutError = () => {
    savingError.value = `保存未完成：最后一段录音仍在上传，已等待超过 ${Math.round(END_WAIT_TIMEOUT_MS / 1000)} 秒。当前采访内容与录音均已保留，请稍后点「重试保存」。`
    showToast('等待上传超时，内容与录音已保留，请重试')
  }
  try {
    const deadline = Date.now() + END_WAIT_TIMEOUT_MS
    // 1) 处理最后一段：正在录音则先停止（内部会等上传/转写完成）；正在转写则等任务结束（P0-01）
    if (isRecording.value) {
      const stopTask = stopRecording()
      if (stopTask) {
        const done = await waitTaskWithTimeout(stopTask, deadline - Date.now())
        if (!done) {
          waitTimeoutError()
          return
        }
      }
    } else if (activeTask) {
      const done = await waitTaskWithTimeout(activeTask, deadline - Date.now())
      if (!done) {
        waitTimeoutError()
        return
      }
    }
    let guard = 0
    while (activeTask && guard < 20) {
      const done = await waitTaskWithTimeout(activeTask, deadline - Date.now())
      if (!done) {
        waitTimeoutError()
        return
      }
      guard += 1
    }
    if (!isSameActiveScope(scopeStart)) return

    // 等 AI 思考结束，避免迟到的回复改变待保存内容（最多 3 秒且不超过总等待上限）
    const aiDeadline = Math.min(Date.now() + 3000, Math.max(Date.now(), deadline))
    while (aiThinking.value && Date.now() < aiDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    if (!isSameActiveScope(scopeStart)) return

    // 1.5) 退出风险统一处理：已上传先重试保存引用，未上传须明确确认才仅保留文字，
    // 无关联/任一步失败/复检仍有风险都不得继续结束流程、不得显示完成
    if (unsafeAudioCount.value > 0) {
      const exitResult = await resolveExitRisks('end')
      if (!isSameActiveScope(scopeStart)) return
      if (!exitResult.ok) {
        savingError.value = exitBlockedMessage(exitResult)
        showToast('仍有原声未可靠保存，已留在本页')
        return
      }
      savingError.value = ''
    }

    // 2) 只要长辈真正说过一句话就保存（一问一答是 2 条消息，不能用 <=2 当作取消）
    const said = messages.value.filter(m => m.role !== 'ai' && String(m.text || '').trim())
    if (!said.length) {
      sessionId.value = null
      messages.value = []
      totalDuration.value = 0
      recordingDuration.value = 0
      currentSessionId = null
      savingError.value = ''
      clearDraft()
      showToast('这次没记下话，已退出')
      return
    }

    // 3) 同一会话 id 幂等保存：已经存过就不再插入、不再加次数（防重复提交）
    const id = currentSessionId || (currentSessionId = Date.now())
    const existingIndex = interviewSessions.value.findIndex(s => s && String(s.id) === String(id))
    const session = {
      id,
      interviewee: { ...selectedInterviewee.value },
      date: new Date().toLocaleString('zh-CN'),
      timestamp: Date.now(),
      duration: totalDuration.value,
      messages: messages.value.map(m => ({ ...m })),
      hasPendingAudio: messages.value.some(m => messageNeedsAudioSave(m))
    }

    if (existingIndex < 0) {
      const next = [session, ...interviewSessions.value]
      const saved = storage.set(STORAGE_KEYS.INTERVIEW_SESSIONS, next)
      if (!saved) {
        // 保存失败：内容留在页面、不显示成功页、不增加次数、不清空、不删草稿
        savingError.value = '保存失败：内容仍保留在本页，请检查存储空间后点「重试保存」'
        showToast('保存失败，内容还在，请重试')
        return
      }
      interviewSessions.value = next

      // 只有会话真的保存成功后才更新采访次数；次数写入失败则回滚内存值
      const person = interviewees.value.find(p => p.id === selectedInterviewee.value.id)
      if (person) {
        const previousCount = person.sessions_count || 0
        person.sessions_count = previousCount + 1
        if (!saveInterviewees()) {
          person.sessions_count = previousCount
          showToast('采访已保存；采访次数更新失败，可稍后重新保存')
        }
      }
    }

    const stored = existingIndex >= 0 ? interviewSessions.value[existingIndex] : session
    const turns = session.messages.filter(m => m && String(m.text || '').trim()).length
    const quote = String(said[0].text || '').replace(/\s+/g, ' ').trim()

    // 结束落在一个「已经收好」的完成页上，而不是退回选择采访对象的表单
    finishedInfo.value = {
      id: session.id,
      name: session.interviewee?.name || '这位家人',
      color: session.interviewee?.color || 'var(--fv-primary)',
      initial: (session.interviewee?.name || '家').charAt(0),
      quote: quote.length > 26 ? `${quote.slice(0, 26)}…` : quote,
      duration: session.duration,
      turns,
      storyYear: (stored && stored.storyYear) || null,
      hasPendingAudio: Boolean(session.hasPendingAudio)
    }

    // 年份：给建议、不预填、不替人决定
    yearSuggestions.value = suggestStoryYears(session)
    yearDraft.value = ''
    pendingYearSessionId = session.id
    showYearAsk.value = true

    // 成功后重置状态并清除草稿
    sessionId.value = null
    messages.value = []
    totalDuration.value = 0
    recordingDuration.value = 0
    currentSessionId = null
    transcribedText.value = ''
    localSavedAt.value = new Date()
    clearDraft()
    showToast(session.hasPendingAudio ? '已保存；仍有原声待上传，可在记录里重试' : '已收进故事记录')
  } finally {
    ending.value = false
  }
}

// 完成页上的「标年份」重新打开弹层
const reopenYearAsk = () => {
  if (!finishedInfo.value) return
  pendingYearSessionId = finishedInfo.value.id
  yearDraft.value = finishedInfo.value.storyYear ? String(finishedInfo.value.storyYear) : ''
  showYearAsk.value = true
}

const keepRecording = () => {
  finishedInfo.value = null
}

const goStories = () => {
  // 离开完成页就收起它，下次从底部标签回来看到的是正常入口
  finishedInfo.value = null
  router.push('/stories')
}

const goTimeline = () => {
  finishedInfo.value = null
  router.push('/timeline')
}

// 把年份写回刚存下的那段记录（走 storage，云端会跟着同步）
const writeStoryYear = (year) => {
  const list = storage.get(STORAGE_KEYS.INTERVIEW_SESSIONS, [])
  if (!Array.isArray(list)) return false
  const idx = list.findIndex(s => s && String(s.id) === String(pendingYearSessionId))
  if (idx < 0) return false
  list[idx] = { ...list[idx], storyYear: year }
  if (!storage.set(STORAGE_KEYS.INTERVIEW_SESSIONS, list)) return false
  interviewSessions.value = list
  return true
}

const skipYear = () => {
  pendingYearSessionId = null
  showYearAsk.value = false
}

// 点遮罩/侧滑关掉时，别把上一个 sessionId 留在手上
const onYearAskClosed = () => {
  pendingYearSessionId = null
}

// 必须真的选了/填了年份才让写库——机器猜的年份不能一键落库
const canSaveYear = computed(() => !!normalizeStoryYear(yearDraft.value))

const saveYear = () => {
  const y = normalizeStoryYear(yearDraft.value)
  if (!y) return
  if (!writeStoryYear(y)) {
    showToast('没找到那段记录，请到故事记录里补')
  } else {
    showToast(`已记为 ${y} 年的事`)
    if (finishedInfo.value && String(finishedInfo.value.id) === String(pendingYearSessionId)) {
      finishedInfo.value.storyYear = y
    }
  }
  pendingYearSessionId = null
  showYearAsk.value = false
}

const pickYear = (y) => {
  yearDraft.value = String(y)
}

// 查看历史会话
const viewSession = async (session) => {
  currentSession.value = session
  showHistory.value = false
  showSessionDetail.value = true
  detailAudioUrls.value = {}
  // 签名地址可能已过期：按 filename 重新换取可播放地址；换不到则退回消息里保存的地址
  const list = Array.isArray(session?.messages) ? session.messages : []
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i]
    if (!m) continue
    if (m.audio) {
      let fresh = null
      try { fresh = await resolveMediaUrl(m.audio) } catch { fresh = null }
      const url = fresh || m.audioUrl || ''
      if (url) detailAudioUrls.value = { ...detailAudioUrls.value, [i]: url }
    } else if (m.audioUrl) {
      detailAudioUrls.value = { ...detailAudioUrls.value, [i]: m.audioUrl }
    }
  }
}

const detailAudioSrc = (idx, msg) => {
  if (!msg) return ''
  return detailAudioUrls.value[idx] || msg.audioUrl || ''
}

// 完成页：本地保存与服务器同步状态分开显示（P0-02 / 要求 8）
const syncFailed = computed(() => syncStatus.value === 'error' || syncStatus.value === 'offline')
const localSavedText = computed(() => {
  const t = localSavedAt.value
  if (!t) return ''
  const d = t instanceof Date ? t : new Date(t)
  if (Number.isNaN(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
})
const retrySync = async () => {
  try {
    if (typeof storage.flushPending === 'function') {
      const result = await storage.flushPending()
      if (result && result.ok) {
        showToast('已同步到家庭')
        return
      }
    }
    showToast('同步暂时不可用，记录已保存在本机')
  } catch {
    showToast('同步暂时不可用，记录已保存在本机')
  }
}

// 恢复未完成的采访草稿（按当前用户 + 家庭 + 会话，恢复后原声仍可从本机 IndexedDB 找回）
const resumeDraft = async () => {
  const draft = draftNotice.value
  if (!draft || !draft.interviewee) {
    showToast('草稿不完整，无法恢复')
    return
  }
  selectedInterviewee.value = { ...draft.interviewee }
  currentSessionId = draft.sessionId || Date.now()
  sessionId.value = currentSessionId
  draftStartedAt = draft.startedAt || Date.now()
  messages.value = Array.isArray(draft.messages) ? draft.messages.map(m => ({ ...m })) : []
  totalDuration.value = Number(draft.totalDuration) || 0
  jobRecords.clear()
  const restoredJobs = []
  const scopeStart = currentScope()
  for (const meta of Array.isArray(draft.pendingJobs) ? draft.pendingJobs : []) {
    if (!meta || !meta.id) continue
    const stored = await loadPendingAudio(meta.id)
    let persistence = meta.persistence || PERSISTENCE.NONE
    if (stored && stored.blob) {
      persistence = stored.persistence || PERSISTENCE.INDEXEDDB
      jobRecords.set(meta.id, {
        blob: stored.blob,
        filename: stored.filename || meta.filename || '',
        duration: Number(stored.duration) || Number(meta.duration) || 0,
        liveText: stored.liveText || meta.liveText || '',
        uploaded: stored.uploaded || null,
        persistence,
        scopeAtStart: scopeStart
      })
    }
    restoredJobs.push({
      ...meta,
      status: meta.status || 'failed',
      persistence,
      error: meta.error || '上次未上传成功，请重试'
    })
  }
  pendingJobs.value = restoredJobs
  draftNotice.value = null
  savingError.value = ''
  scrollToBottom()
  showToast('已恢复未完成的采访')
}

const discardDraft = async () => {
  draftNotice.value = null
  clearDraft()
  await clearPendingAudioForScope()
  showToast('草稿已丢弃')
}

// 导出采访记录
const exportSession = () => {
  if (!currentSession.value) return

  const session = currentSession.value
  let text = `采访记录：${session.interviewee.name}\n`
  text += `时间：${session.date}\n`
  text += `时长：${formatDuration(session.duration)}\n`
  text += `${'='.repeat(40)}\n\n`

  session.messages.forEach(msg => {
    const role = msg.role === 'ai' ? 'AI助手' : session.interviewee.name
    text += `[${msg.time}] ${role}：${msg.text}\n\n`
  })

  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `采访记录_${session.interviewee.name}_${session.date.replace(/[/: ]/g, '-')}.txt`
  a.click()
  URL.revokeObjectURL(url)

  showToast('导出成功')
}

// 分享采访记录
const shareSession = () => {
  if (!currentSession.value) return
  const session = currentSession.value

  const text = `我刚完成了对${session.interviewee.name}的采访，记录了${session.messages.length}条对话，快来映亲看看！`

  if (navigator.share) {
    navigator.share({ title: '映亲采访记录', text })
  } else {
    navigator.clipboard.writeText(text)
    showToast('已复制到剪贴板')
  }
}

// 获取当前时间
const getCurrentTime = () => {
  const now = new Date()
  return `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`
}

// 滚动到底部
const scrollToBottom = () => {
  nextTick(() => {
    if (chatArea.value) {
      chatArea.value.scrollTop = chatArea.value.scrollHeight
    }
  })
}

onMounted(async () => {
  // 拉取 AI 能力状态，决定是否显示演示模式提示
  try {
    const status = await interviewAPI.status()
    if (status.success) {
      aiMode.value = status.data.mode
      aiLabel.value = status.data.providerLabel || ''
    }
  } catch {
    aiMode.value = 'demo'
  }

  // 云账号可用时优先走云端大模型
  try {
    if (await getCloudSession()) {
      aiMode.value = 'live'
      aiLabel.value = '云端大模型'
    }
  } catch { /* 未连接云账号 */ }

  // R51.2：订阅本地存储的同步状态（完成页区分「本机已保存」与「已同步到家庭」）
  syncStatus.value = storage.status || 'idle'
  lastSyncedAt.value = storage.lastSyncedAt || null
  try {
    unsubscribeSync = storage.subscribe((snapshot) => {
      if (!snapshot) return
      syncStatus.value = snapshot.status
      lastSyncedAt.value = snapshot.lastSyncedAt || null
    })
  } catch { /* 订阅失败不影响本地保存 */ }

  // R51.2：检查本机是否有当前用户 + 家庭下可恢复的未完成采访草稿
  loadDraftCandidate()

  // R51.3：存在仅内存暂存/本地持久化失败的原声时，关闭或刷新页面前由浏览器弹出确认
  pageAlive = true
  window.addEventListener('beforeunload', onBeforeUnload)

  // 不预置任何示例采访对象：用户没加过就是空的，先让自己的家人出现在这里
  unsubscribeLogoutGuard = registerSessionExitGuard(guardLogoutExit)
})

// R51.3：原声仅处于内存时，刷新/关闭页面前的浏览器级提醒
const onBeforeUnload = (event) => {
  if (unsafeAudioCount.value > 0) {
    event.preventDefault()
    event.returnValue = '原声尚未可靠保存到本机，刷新或关闭页面可能丢失录音。'
    return event.returnValue
  }
  return undefined
}

// R51.3：站内路由离开（如左上角返回首页）同样不得静默丢弃仅内存的原声
onBeforeRouteLeave(async () => {
  // 上传/转写进行中离开会中断任务且可能丢弃仅内存原声：先留在本页等它完成
  if (activeTask || stopping.value || isRecording.value) {
    showToast('录音正在上传处理中，请等它完成后再离开')
    return false
  }
  if (unsafeAudioCount.value <= 0) return true
  const exitResult = await resolveExitRisks('leave')
  if (!exitResult.ok) {
    // 任一风险未解决：留在本页，原声保留，不得继续离开
    showToast(exitBlockedMessage(exitResult))
    return false
  }
  return true
})

// R51.2：消息/累计时长/待上传任务变化时实时写草稿（只写本机，按家庭 + 用户隔离）
watch([messages, totalDuration, pendingJobs], () => { persistDraft() }, { deep: true })

onUnmounted(() => {
  pageAlive = false
  if (unsubscribeLogoutGuard) {
    unsubscribeLogoutGuard()
    unsubscribeLogoutGuard = null
  }
  window.removeEventListener('beforeunload', onBeforeUnload)
  if (durationTimer) {
    clearInterval(durationTimer)
  }
  if (unsubscribeSync) {
    try { unsubscribeSync() } catch { /* ignore */ }
    unsubscribeSync = null
  }
})
</script>

<style scoped>
.interview-page {
  display: flex;
  flex-direction: column;
  /* 减去底部标签栏的 50px，否则录音按钮会被标签栏压住 */
  height: calc(100vh - 54px);
  height: calc(100dvh - 54px);
  background: var(--fv-paper);
}

/* 设置区域 */
.setup-section {
  flex: 1;
  overflow-y: auto;
  padding: 20px 16px;
}

.section-header {
  margin-bottom: 16px;
}

.section-title {
  font-size: 18px;
  font-weight: 600;
  color: var(--fv-ink);
  letter-spacing: -0.3px;
}

.section-subtitle {
  font-size: 13px;
  color: var(--fv-ink-3);
  margin: 24px 0 12px 0;
}

.interviewee-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 16px;
}

.interviewee-card {
  display: flex;
  align-items: center;
  padding: 14px 16px;
  background: var(--fv-surface);
  border-radius: 16px;
  cursor: pointer;
  transition: all 0.2s ease;
  border: 1.5px solid transparent;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.interviewee-delete {
  margin-left: 12px;
  padding: 6px;
  flex-shrink: 0;
}

.interviewee-card.active {
  border-color: var(--fv-primary);
  background: var(--fv-primary-soft);
  box-shadow: 0 2px 8px rgba(0, 122, 255, 0.1);
}

.interviewee-card:active {
  transform: scale(0.98);
  background: var(--fv-surface-soft);
}

.avatar {
  width: 44px;
  height: 44px;
  background: var(--fv-avatar-bg, var(--fv-primary));
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  overflow: hidden;
}

.avatar-text {
  color: white;
  font-size: 18px;
  font-weight: 600;
}

.interviewee-card .info {
  margin-left: 14px;
  flex: 1;
  min-width: 0;
}

.interviewee-card .name {
  font-size: 15px;
  font-weight: 600;
  color: var(--fv-ink);
  margin-bottom: 3px;
}

.interviewee-card .meta {
  font-size: 12px;
  color: var(--fv-ink-3);
}

.add-section {
  margin-bottom: 16px;
}

.start-section {
  margin-top: 20px;
  padding-bottom: 20px;
}

.start-btn {
  height: 50px;
  font-size: 16px;
  font-weight: 600;
  background: var(--fv-primary);
  border: none;
  border-radius: 14px;
  letter-spacing: 0.3px;
}

/* 采访界面 */
.interviewee-info {
  display: flex;
  align-items: center;
  padding: 14px 16px;
  background: var(--fv-surface);
  border-bottom: 1px solid var(--fv-border-soft);
}

.info-content {
  margin-left: 14px;
  flex: 1;
}

.info-content .name {
  font-size: 16px;
  font-weight: 600;
  color: var(--fv-ink);
  margin-bottom: 3px;
}

.info-content .meta {
  font-size: 12px;
  color: var(--fv-ink-3);
  display: flex;
  align-items: center;
  gap: 6px;
}

.info-content .duration {
  color: var(--fv-primary);
  font-weight: 600;
  font-size: 12px;
}

.chat-area {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
  background: var(--fv-paper);
}

.message-item {
  display: flex;
  margin-bottom: 14px;
  animation: fadeIn 0.25s ease;
}

@keyframes fadeIn {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

.message-item.ai {
  flex-direction: row;
}

.message-item.user {
  flex-direction: row;
}

.message-avatar {
  width: 32px;
  height: 32px;
  background: #5f7a52;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.ai-avatar {
  background: var(--fv-primary);
}

.avatar-text-small {
  color: white;
  font-size: 11px;
  font-weight: 600;
}

.message-content {
  max-width: 75%;
  margin: 0 10px;
}

.message-item.user .message-content {
  text-align: left;
  max-width: 100%;
}

.message-bubble {
  display: inline-block;
  padding: 12px 16px;
  border-radius: 18px;
  font-size: 15px;
  line-height: 1.5;
  word-break: break-word;
  text-align: left;
  letter-spacing: 0.2px;
}

.message-bubble.ai {
  background: var(--fv-surface);
  color: var(--fv-ink);
  border-bottom-left-radius: 6px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}

/* 长辈说的话不是「我发出去的消息」，是一段要被存几十年的原话：
   左对齐、米色纸底、左边一道朱线，读起来像引文而不是聊天 */
.message-bubble.user {
  display: block;
  background: var(--fv-surface-cream, var(--fv-surface-soft));
  color: var(--fv-ink);
  border-left: 3px solid var(--fv-primary);
  border-radius: 4px 12px 12px 4px;
  padding: 12px 16px 13px 15px;
  font-family: var(--fv-font-serif);
  font-size: 15.5px;
  line-height: 1.85;
  text-align: left;
  box-shadow: none;
}

.quote-wrap {
  width: 100%;
}

.said-by {
  margin-bottom: 4px;
  font-size: 11px;
  letter-spacing: 0.4px;
  color: var(--fv-ink-3);
  text-align: left;
}

.message-time {
  font-size: 11px;
  color: var(--fv-ink-4);
  margin-top: 5px;
  padding: 0 4px;
}

/* 提纲卡片：没有 AI 时只给问题，不假装对话 */
.message-item.is-question .message-content {
  max-width: 88%;
}

.question-card {
  background: var(--fv-surface-cream, var(--fv-surface-soft));
  border: 1px solid var(--fv-border-cream);
  border-radius: 14px;
  padding: 12px 14px;
  text-align: left;
}

.question-label {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  letter-spacing: 0.5px;
  color: var(--fv-brass);
  margin-bottom: 6px;
}

.question-text {
  font-family: var(--fv-font-serif);
  font-size: 15px;
  line-height: 1.7;
  color: var(--fv-ink-2);
  white-space: pre-wrap;
}

.question-skip {
  margin-top: 8px;
  font-size: 12px;
  color: var(--fv-ink-4);
  text-decoration: underline;
  text-underline-offset: 3px;
  display: inline-block;
}

/* 语音留言播放器 */
.voice-audio {
  display: block;
  width: 100%;
  max-width: 240px;
  height: 36px;
  margin-top: 6px;
}

/* 录音指示器 */
.recording-indicator {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 14px 24px;
  background: var(--fv-surface);
  border-radius: 24px;
  margin: 16px auto;
  width: fit-content;
  cursor: pointer;
  box-shadow: 0 2px 12px rgba(238, 10, 36, 0.15);
  border: 1px solid rgba(238, 10, 36, 0.2);
}

.recording-indicator span {
  font-size: 13px;
  color: var(--fv-primary);
  font-weight: 500;
}

.recording-wave {
  display: flex;
  align-items: center;
  gap: 3px;
  height: 20px;
}

.recording-wave span {
  display: block;
  width: 3px;
  background: var(--fv-primary);
  border-radius: 2px;
  animation: wave 1s ease-in-out infinite;
}

.recording-wave span:nth-child(1) { height: 8px; animation-delay: 0s; }
.recording-wave span:nth-child(2) { height: 14px; animation-delay: 0.1s; }
.recording-wave span:nth-child(3) { height: 20px; animation-delay: 0.2s; }
.recording-wave span:nth-child(4) { height: 14px; animation-delay: 0.3s; }
.recording-wave span:nth-child(5) { height: 8px; animation-delay: 0.4s; }

@keyframes wave {
  0%, 100% { transform: scaleY(0.5); }
  50% { transform: scaleY(1); }
}

.transcription-preview {
  margin-top: 10px;
  padding: 8px 12px;
  background: rgba(255, 255, 255, 0.9);
  border-radius: 8px;
  font-size: 13px;
  color: var(--fv-ink);
  max-width: 280px;
  text-align: left;
  line-height: 1.5;
  word-break: break-all;
}

.transcribing-indicator {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 12px 20px;
  background: var(--fv-surface);
  border-radius: 20px;
  margin: 16px auto;
  width: fit-content;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
}

.transcribing-indicator span {
  font-size: 13px;
  color: var(--fv-ink-2);
}

.action-bar {
  padding: 12px 16px 16px;
  background: var(--fv-surface);
  border-top: 1px solid var(--fv-border-soft);
}

.record-btn {
  background: var(--fv-primary);
  border: none;
  height: 48px;
  font-size: 15px;
  font-weight: 500;
  margin-top: 10px;
}

.manual-input {
  margin-bottom: 10px;
}

/* 发送按钮右对齐，避免和整条录音按钮挤在一起显得乱 */
.manual-input .van-button {
  display: block;
  margin-left: auto !important;
  margin-top: 8px !important;
  padding: 0 20px;
}

.manual-input :deep(.van-field) {
  background: var(--fv-surface-soft);
  border-radius: 8px;
  padding: 10px 12px;
}

.manual-input :deep(.van-field__control) {
  font-size: 14px;
}

/* 采访历史 */
.history-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.history-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 20px;
  border-bottom: 1px solid var(--fv-border-soft);
}

.history-header h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.history-list {
  flex: 1;
  overflow-y: auto;
  padding: 12px 16px;
}

.empty-history {
  text-align: center;
  padding: 60px 20px;
  color: var(--fv-ink-3);
}

.empty-history p {
  margin-top: 12px;
  font-size: 14px;
}

.history-card {
  display: flex;
  align-items: center;
  padding: 14px;
  background: var(--fv-surface);
  border-radius: 14px;
  margin-bottom: 10px;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
  transition: all 0.2s;
}

.history-card:active {
  transform: scale(0.98);
  background: var(--fv-primary-soft);
}

.history-avatar {
  width: 44px;
  height: 44px;
  background: var(--fv-avatar-bg, var(--fv-primary));
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  overflow: hidden;
}

.history-avatar .avatar-text {
  color: white;
  font-size: 18px;
  font-weight: 600;
}

.history-info {
  margin-left: 12px;
  flex: 1;
}

.history-name {
  font-size: 15px;
  font-weight: 600;
  color: var(--fv-ink);
}

.history-date {
  font-size: 12px;
  color: var(--fv-ink-3);
  margin-top: 2px;
}

.history-stats {
  font-size: 11px;
  color: var(--fv-ink-4);
  margin-top: 3px;
}

/* 历史详情 */
.session-detail {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.detail-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 20px;
  border-bottom: 1px solid var(--fv-border-soft);
  font-size: 15px;
  font-weight: 600;
}

.detail-meta {
  display: flex;
  gap: 16px;
  padding: 12px 20px;
  font-size: 12px;
  color: var(--fv-ink-3);
  background: var(--fv-surface-soft);
}

.detail-messages {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
}

.detail-actions {
  padding: 12px 16px 24px;
  border-top: 1px solid var(--fv-border-soft);
}

/* ---------- AI 状态横幅 ---------- */
.ai-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  font-size: 12px;
  background: var(--fv-surface-soft);
  border-bottom: 1px solid var(--fv-border-soft);
  color: var(--fv-ink-3);
}

.ai-banner.demo {
  background: var(--fv-surface-soft);
  color: #8a5a2b;
}

.ai-banner.live {
  background: #eef4ea;
  color: #46603c;
}

.ai-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fv-brass);
  flex: none;
}

.ai-banner.live .ai-dot {
  background: #5f7a52;
}

.ai-text {
  flex: 1;
  line-height: 1.4;
}

.ai-thinking {
  color: var(--fv-primary);
  flex: none;
}

/* ---------- 打字中气泡 ---------- */
.message-bubble.typing {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 12px 14px;
  background: var(--fv-surface-cream, var(--fv-surface-soft));
  border: 1px solid var(--fv-border-cream);
}

.message-bubble.typing span {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fv-ink-3);
  animation: typing-breathe 1.1s ease-in-out infinite;
}

.message-bubble.typing span:nth-child(2) {
  animation-delay: 0.15s;
}

.message-bubble.typing span:nth-child(3) {
  animation-delay: 0.3s;
}

@keyframes typing-breathe {
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
}

/* ---------- 故事年份 ---------- */
.year-ask {
  padding: 22px 20px 24px;
}

.ya-head h3 {
  margin: 0 0 8px;
  font-family: var(--fv-font-serif);
  font-size: 18px;
  color: var(--fv-ink);
}

.ya-context {
  margin: 0 0 8px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--fv-surface-cream);
  border: 1px solid var(--fv-border-cream);
  font-size: 12px;
  line-height: 1.6;
  color: var(--fv-ink-2);
}

.ya-hint {
  margin: 0 0 16px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--fv-ink-3);
}

.ya-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}

.ya-chip-label {
  font-size: 11px;
  color: var(--fv-ink-4);
}

.ya-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  min-width: 64px;
  padding: 0 14px;
  border-radius: 12px;
  font-size: 15px;
  color: var(--fv-ink-2);
  background: var(--fv-surface-cream);
  border: 1px solid var(--fv-border-cream);
  font-family: var(--fv-font-serif);
  cursor: pointer;
}

.ya-chip.active {
  color: #fff;
  background: var(--fv-primary);
  border-color: var(--fv-primary);
}

.ya-input {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
  padding: 0 14px;
  height: 52px;
  border-radius: 14px;
  background: var(--fv-paper);
  border: 1px solid var(--fv-border);
}

.ya-input input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: 20px;
  letter-spacing: 0.08em;
  color: var(--fv-ink);
  font-family: var(--fv-font-serif);
}

.ya-input input::placeholder {
  font-size: 15px;
  letter-spacing: 0;
  color: var(--fv-ink-4);
}

.ya-input span {
  font-size: 14px;
  color: var(--fv-ink-3);
}

.ya-foot {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* ---------- 采访完成页 ---------- */
.finish-section {
  padding: 32px 20px 40px;
  text-align: center;
}

.finish-seal {
  width: 54px;
  height: 54px;
  margin: 0 auto 16px;
  border: 2px solid var(--fv-primary);
  border-radius: 10px;
  transform: rotate(-4deg);
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--fv-font-serif);
  font-size: 24px;
  color: var(--fv-primary);
  background: var(--fv-primary-soft);
}

.finish-title {
  margin: 0 0 8px;
  font-family: var(--fv-font-serif);
  font-size: 20px;
  font-weight: 600;
  color: var(--fv-ink);
}

.finish-sub {
  margin: 0 auto 22px;
  max-width: 280px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--fv-ink-2);
}

.finish-card {
  text-align: left;
  padding: 16px;
  background: var(--fv-surface);
  border: 1px solid var(--fv-border);
  border-radius: var(--fv-radius);
  box-shadow: var(--fv-shadow-sm);
}

.finish-who {
  display: flex;
  align-items: center;
  gap: 10px;
}

.finish-avatar {
  width: 38px;
  height: 38px;
  background: var(--fv-avatar-bg, var(--fv-primary));
  border-radius: 11px;
  color: #fff;
  font-size: 16px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.finish-name {
  font-size: 15px;
  font-weight: 600;
  color: var(--fv-ink);
}

.finish-meta {
  margin-top: 2px;
  font-size: 12px;
  color: var(--fv-ink-3);
}

.finish-quote {
  margin: 14px 0 0;
  padding-left: 12px;
  border-left: 2px solid var(--fv-border-warm);
  font-size: 14px;
  line-height: 1.75;
  color: var(--fv-ink-2);
}

.finish-year {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 46px;
  margin-top: 14px;
  padding: 0 12px;
  border-radius: 12px;
  border: 1px solid var(--fv-border-warm);
  background: var(--fv-primary-soft);
  color: var(--fv-primary);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}

.finish-year.empty {
  border-style: dashed;
  border-color: var(--fv-border);
  background: transparent;
  color: var(--fv-ink-2);
}

.finish-actions {
  margin-top: 22px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.finish-again {
  min-height: 44px;
  border: none;
  background: transparent;
  font-size: 13px;
  color: var(--fv-ink-3);
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}

/* ---------- R51.2 采访数据可靠性：保存/同步状态、草稿提示、原声重试 ---------- */
.finish-save {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 6px;
  margin: 10px 0 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--fv-ink-2);
}

.finish-save .van-icon {
  color: #10b981;
  font-size: 15px;
}

.finish-save-sep {
  color: var(--fv-ink-4);
}

.finish-save.is-warn {
  color: var(--fv-primary);
}

.finish-save.is-warn .van-icon {
  color: var(--fv-primary);
}

.finish-sync-retry {
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  border-radius: 999px;
  font-size: 12px;
  padding: 2px 10px;
  min-height: 24px;
  cursor: pointer;
}

.finish-pending {
  margin: 8px 0 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--fv-primary);
  text-align: center;
}

.draft-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  margin-bottom: 14px;
  border-radius: 14px;
  background: var(--fv-surface-soft);
  border: 1px solid #F0DDB6;
}

.draft-banner-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.draft-banner-main b {
  font-size: 14px;
  color: var(--fv-ink);
}

.draft-banner-main span {
  font-size: 12.5px;
  color: var(--fv-ink-2);
}

.draft-banner-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: none;
}

.save-error-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 0 12px 8px;
  padding: 9px 12px;
  border-radius: 12px;
  background: var(--fv-primary-soft);
  border: 1px solid #F3C9C0;
}

.save-error-text {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--fv-primary);
}

.audio-retry-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}

.audio-retry-text {
  font-size: 12px;
  color: var(--fv-primary);
}

.audio-retry-btn {
  border: 1px solid var(--fv-primary);
  background: transparent;
  color: var(--fv-primary);
  border-radius: 999px;
  font-size: 12px;
  padding: 3px 12px;
  min-height: 26px;
  cursor: pointer;
}

.audio-retry-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.history-pending {
  color: var(--fv-primary);
}

/* ---------- R51.3 原声持久化状态：内存暂存警示、重试保存、仅保留文字 ---------- */
.audio-retry-row.is-unsafe {
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
  padding: 8px 10px;
  border: 1px dashed var(--fv-primary);
  border-radius: 10px;
  background: var(--fv-primary-soft);
  box-sizing: border-box;
}

.audio-unsafe-text {
  font-size: 12px;
  line-height: 1.55;
  color: #9f3520;
  font-weight: 600;
}

.audio-retry-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.audio-local-btn,
.audio-text-only-btn {
  border: 1px solid #c9bfae;
  background: transparent;
  color: var(--fv-ink-2);
  border-radius: 999px;
  font-size: 12px;
  padding: 3px 12px;
  min-height: 26px;
  cursor: pointer;
}

.audio-text-only-btn {
  border-color: var(--fv-primary);
  color: var(--fv-primary);
}

.audio-save-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
  padding: 7px 10px;
  border: 1px dashed var(--fv-primary);
  border-radius: 10px;
  background: var(--fv-surface-soft);
}

.audio-save-text {
  font-size: 12px;
  color: #9f3520;
}

.audio-dropped-note {
  margin-top: 6px;
  font-size: 12px;
  color: var(--fv-ink-3);
}
</style>
