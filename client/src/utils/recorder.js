/**
 * 录音工具类
 * 使用浏览器 MediaRecorder API 实现录音功能
 */

class AudioRecorder {
  constructor() {
    this.mediaRecorder = null
    this.audioChunks = []
    this.stream = null
    this.startTime = null
    this.duration = 0
    this.timer = null
    this.onDurationUpdate = null
  }

  /**
   * 检查浏览器是否支持录音
   */
  isSupported() {
    return navigator.mediaDevices && navigator.mediaDevices.getUserMedia
  }

  /**
   * 请求麦克风权限并开始录音
   */
  async start() {
    if (!this.isSupported()) {
      throw new Error('您的浏览器不支持录音功能')
    }

    try {
      // R51.2：上一次停止后可能遗留计时器/音频流，开始新录音前先清理，避免时长叠加
      this.stopTimer()
      if (this.stream) this.stopStream()

      // 请求麦克风权限
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          sampleRate: 44100
        }
      })

      // 创建 MediaRecorder（部分手机浏览器不支持指定 mimeType，需降级）
      try {
        this.mediaRecorder = new MediaRecorder(this.stream, {
          mimeType: this.getSupportedMimeType()
        })
      } catch (err) {
        console.warn('指定 mimeType 创建录音失败，使用浏览器默认格式', err)
        this.mediaRecorder = new MediaRecorder(this.stream)
      }

      this.audioChunks = []
      this.startTime = Date.now()
      this.duration = 0

      // 监听数据可用事件
      this.mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          this.audioChunks.push(event.data)
        }
      }

      // 监听录音停止事件
      this.mediaRecorder.onstop = () => {
        this.stopStream()
        this.stopTimer()
      }

      // 开始录音
      this.mediaRecorder.start(1000) // 每秒收集一次数据

      // 启动计时器
      this.startTimer()

      return true
    } catch (error) {
      console.error('录音启动失败:', error)
      if (error.name === 'NotAllowedError') {
        throw new Error('麦克风权限被拒绝，请在浏览器设置中允许访问麦克风')
      }
      throw error
    }
  }

  /**
   * 停止录音
   * @returns {Blob} 录音文件
   */
  stop() {
    return new Promise((resolve, reject) => {
      if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
        reject(new Error('录音未开始'))
        return
      }

      this.mediaRecorder.onstop = () => {
        const mime = (this.mediaRecorder && this.mediaRecorder.mimeType) || 'audio/webm'
        const audioBlob = new Blob(this.audioChunks, { type: mime })

        // R51.2（P2-01）：停止瞬间按真实经过时间收敛时长（计时器每秒才刷新一次，末秒不丢），
        // 并在这里停掉计时器与音频流——原先该处理器覆盖了 start() 里的 onstop，
        // 计时器/音频流不会释放，下一段 start() 会叠加第二个计时器。
        const elapsed = this.startTime ? Math.floor((Date.now() - this.startTime) / 1000) : 0
        const duration = Math.max(this.duration, elapsed)
        this.duration = duration
        this.audioChunks = []
        this.stopTimer()
        this.stopStream()

        resolve({
          blob: audioBlob,
          duration: duration,
          type: mime
        })
      }

      this.mediaRecorder.stop()
    })
  }

  /**
   * 暂停录音
   */
  pause() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.pause()
      this.stopTimer()
    }
  }

  /**
   * 恢复录音
   */
  resume() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'paused') {
      this.mediaRecorder.resume()
      this.startTimer()
    }
  }

  /**
   * 获取录音状态
   */
  getState() {
    if (!this.mediaRecorder) return 'inactive'
    return this.mediaRecorder.state
  }

  /**
   * 获取当前录音时长（秒）
   */
  getDuration() {
    return this.duration
  }

  /**
   * 将 Blob 转换为 File
   */
  blobToFile(blob, filename) {
    return new File([blob], filename, {
      type: blob.type,
      lastModified: Date.now()
    })
  }

  /**
   * 获取支持的 MIME 类型
   */
  getSupportedMimeType() {
    const types = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus',
      'audio/ogg',
      'audio/aac',
      'audio/3gpp'
    ]

    for (const type of types) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
        return type
      }
    }

    // 都识别不了就交给浏览器默认
    return ''
  }

  /** 录音文件扩展名：服务端按扩展名 + MIME 判定类型 */
  getFileExtension() {
    const type = (this.mediaRecorder && this.mediaRecorder.mimeType) || this.getSupportedMimeType()
    if (!type) return 'webm'
    if (type.includes('mp4') || type.includes('aac') || type.includes('3gpp')) return 'm4a'
    if (type.includes('ogg')) return 'ogg'
    if (type.includes('wav')) return 'wav'
    return 'webm'
  }

  /**
   * 启动计时器
   */
  startTimer() {
    this.timer = setInterval(() => {
      this.duration = Math.floor((Date.now() - this.startTime) / 1000)
      if (this.onDurationUpdate) {
        this.onDurationUpdate(this.duration)
      }
    }, 1000)
  }

  /**
   * 停止计时器
   */
  stopTimer() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * 停止并释放音频流
   */
  stopStream() {
    if (this.stream) {
      this.stream.getTracks().forEach(track => track.stop())
      this.stream = null
    }
  }

  /**
   * 销毁录音器
   */
  destroy() {
    this.stopStream()
    this.stopTimer()
    this.mediaRecorder = null
    this.audioChunks = []
  }
}

// 导出单例
export const audioRecorder = new AudioRecorder()
export default audioRecorder