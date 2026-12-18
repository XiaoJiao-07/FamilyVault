import type { CapacitorConfig } from '@capacitor/cli'

// 仅自动化验收（Android 模拟器）通过 CAPACITOR_SERVER_URL 指向隔离测试服务器：
// 只影响 cap sync 生成物，不改变默认生产配置；正式构建不得设置该环境变量。
const testServerUrl = (process.env.CAPACITOR_SERVER_URL || '').trim()
const server = testServerUrl
  ? {
      url: testServerUrl,
      cleartext: testServerUrl.startsWith('http://'),
      androidScheme: 'https'
    }
  : {
      // 生产：直接加载线上站点（托管网关要求 sharecode 参数）
      url: 'https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY',
      cleartext: false,
      androidScheme: 'https'
    }

const config: CapacitorConfig = {
  appId: 'com.familyvault.app',
  appName: '家史馆',
  webDir: 'dist',
  server,
  android: {
    allowMixedContent: false
  }
}

export default config
