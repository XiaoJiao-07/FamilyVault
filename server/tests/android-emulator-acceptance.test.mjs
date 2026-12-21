// 第十七阶段：Android 模拟器验收脚本纯函数与覆盖矩阵单测（不依赖 Android 设备/SDK）
//
// 真实安装、启动与设备功能验收在 CI 的 android-emulator-acceptance Job（API 26/34/36 模拟器）执行。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CHECKS,
  TEST_SERVER_URL,
  TEST_SERVER_PORT,
  PNG_BYTES,
  parseUiNodes,
  findDialogAction,
  summarizeChecks,
  isAppProcessDeathMessage,
  resolveAdbSerial
} from '../../scripts/android-emulator-acceptance.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')

test('模拟器验收脚本配置：仅通过 adb reverse 映射 localhost 安全上下文隔离测试源，不触碰生产地址/真实数据', () => {
  assert.equal(TEST_SERVER_PORT, 3100)
  assert.equal(TEST_SERVER_URL, 'http://localhost:3100')
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  assert.doesNotMatch(src, /10\.0\.2\.2/, '设备侧必须经 adb reverse 使用 localhost 安全上下文（getUserMedia/Service Worker 需要），不得回退为非安全 http 源')
  assert.match(src, /\.adb\(\['reverse',\s*`tcp:\$\{TEST_SERVER_PORT\}`/, '必须在运行验收前建立 adb reverse 端口映射')
  assert.match(src, /reverse', '--remove'/, '验收结束必须清理 adb reverse 映射')
  assert.match(src, /CAPACITOR_SERVER_URL: TEST_SERVER_URL/, '构建验收 APK 必须通过 CAPACITOR_SERVER_URL 覆盖测试服务地址')
  assert.doesNotMatch(src, /familyvault\.app\.workbuddy\.host/, '模拟器验收脚本不得指向生产域名')
  assert.match(src, /mkdtempSync\(path\.join\(os\.tmpdir\(\), 'fv-emu-server-'\)\)/, '验收服务端必须使用临时目录（临时数据库/上传目录）')
  assert.match(src, /restore|恢复 AndroidManifest/, '构建后必须恢复被测试覆盖修改的 AndroidManifest.xml')
  assert.equal(fs.readFileSync(path.join(ROOT, 'client/android/app/src/main/AndroidManifest.xml'), 'utf8').includes('networkSecurityConfig'), false, '仓库内 AndroidManifest.xml 不得残留测试用 networkSecurityConfig')
  assert.equal(fs.existsSync(path.join(ROOT, 'client/android/app/src/main/res/xml/network_security_config.xml')), false, '仓库内不得存在测试生成的 network_security_config.xml')
  // API 26 旧模拟器 SystemUI 崩溃弹窗会长期遮挡权限弹窗，验收前需隐藏系统错误弹窗
  assert.match(src, /settings put global hide_error_dialogs 1/, '模拟器验收需隐藏系统崩溃/ANR 错误弹窗，避免遮挡权限弹窗')
  // WebView 调试连接中断（渲染进程重建等）时需重建独立 CDP 连接并重试一次
  assert.match(src, /async reconnect\(/, 'WebView 调试连接中断后必须支持重连')
  assert.match(src, /async function cdpSend\(/, '页面求值与导航必须经统一的 CDP 重连重试封装')
  // 真实 PNG 测试夹具必须是合法 PNG 魔数
  assert.equal(PNG_BYTES.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
})

test('覆盖矩阵声明包含第十七阶段要求的全部验收项，且区分 pass/fail/not-covered', () => {
  const ids = CHECKS.map(c => c[0])
  for (const required of [
    'install', 'launch', 'register', 'login',
    'family-switch', 'data-write', 'data-read',
    'media-upload-image', 'media-download-image', 'media-upload-invalid',
    'record-permission-request', 'record-upload',
    'back-navigation', 'back-exit', 'state-restore',
    'webview-offline-recovery', 'pwa-offline-cache', 'no-app-crash'
  ]) {
    assert.ok(ids.includes(required), `覆盖矩阵缺少验收项 ${required}`)
  }
  assert.equal(new Set(ids).size, ids.length, '验收项 id 不得重复')
  const names = Object.fromEntries(CHECKS)
  for (const [id, name] of Object.entries(names)) {
    assert.ok(name && name.length >= 4, `验收项 ${id} 缺少中文名称`)
  }

  const summary = summarizeChecks([
    { id: 'a', status: 'pass' },
    { id: 'b', status: 'fail' },
    { id: 'c', status: 'not-covered' },
    { id: 'd', status: 'pass' }
  ])
  assert.deepEqual(summary, { total: 4, pass: 2, fail: 1, notCovered: 1 })
})

test('uiautomator XML 解析：提取 text/content-desc/bounds 中心点并解码 XML 实体', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
    <node index="0" text="Allow FamilyVault to record audio?" resource-id="com.android.permissioncontroller:id/permission_message" class="android.widget.TextView" content-desc="" bounds="[48,620][1032,720]" />
    <node index="1" text="While using the app" resource-id="com.android.permissioncontroller:id/permission_allow_foreground_only_button" class="android.widget.Button" content-desc="" bounds="[48,900][1032,1000]" />
    <node index="2" text="Don&#39;t allow" resource-id="com.android.permissioncontroller:id/permission_deny_button" class="android.widget.Button" content-desc="deny &amp; close" bounds="[48,1020][1032,1120]" />
  </hierarchy>`
  const nodes = parseUiNodes(xml)
  assert.equal(nodes.length, 3)
  assert.equal(nodes[0].text, 'Allow FamilyVault to record audio?')
  assert.deepEqual(nodes[0].bounds, [48, 620, 1032, 720])
  assert.deepEqual(nodes[0].center, [540, 670])
  assert.equal(nodes[2].text, "Don't allow")
  assert.equal(nodes[2].desc, 'deny & close')
  assert.deepEqual(parseUiNodes(''), [])
  assert.deepEqual(parseUiNodes(null), [])
})

test('系统权限弹窗按钮识别：兼容 Android 8（ALLOW/DENY）、Android 11+（While using the app / Don\'t allow）与中文', () => {
  const mk = text => [{ text, desc: '', bounds: [0, 0, 10, 10], center: [5, 5] }]

  // Android 8.0 (API 26) 英文
  const api26 = [...mk('ALLOW'), ...mk('DENY')]
  assert.equal(findDialogAction(api26, 'allow').text, 'ALLOW')
  assert.equal(findDialogAction(api26, 'deny').text, 'DENY')

  // Android 11+ 英文（含弯引号变体）
  for (const denyText of ["Don't allow", 'Don\u2019t allow']) {
    const api34 = [...mk('While using the app'), ...mk('Only this time'), ...mk(denyText)]
    assert.equal(findDialogAction(api34, 'allow').text, 'While using the app')
    assert.equal(findDialogAction(api34, 'deny').text, denyText)
  }

  // 中文系统
  const zh = [...mk('仅在使用该应用时允许'), ...mk('不允许')]
  assert.equal(findDialogAction(zh, 'allow').text, '仅在使用该应用时允许')
  assert.equal(findDialogAction(zh, 'deny').text, '不允许')

  // 普通页面文本不得被误判为权限按钮
  const normal = [...mk('点击录音'), ...mk('停止录音'), ...mk('开始采访 Grandpa')]
  assert.equal(findDialogAction(normal, 'allow'), null)
  assert.equal(findDialogAction(normal, 'deny'), null)
  // 可选属性 content-desc 同样可匹配
  assert.equal(findDialogAction([{ text: '', desc: 'Deny', center: [1, 1] }], 'deny').desc, 'Deny')
})

test('WebView 语法兼容：Vite 构建目标显式降级到 chrome69（Android 8.0 模拟器 WebView 为 Chromium 69）', () => {
  const cfg = fs.readFileSync(path.join(ROOT, 'client/vite.config.js'), 'utf8')
  const buildBlock = cfg.match(/build:\s*\{[\s\S]*?\}/)
  assert.ok(buildBlock, 'client/vite.config.js 必须显式声明 build 配置')
  assert.match(buildBlock[0], /target:\s*(\[[^\]]*\]|['"][^'"]+['"])/, '必须显式声明 build.target，避免 Vite 8 默认 baseline（Chrome 107+）产出类字段/可选链导致 Chrome 69 WebView SyntaxError 白屏')
  assert.match(buildBlock[0], /chrome69/, 'build.target 必须兼容 Chrome 69（API 26 模拟器实测 WebView 69.0.3497.100）')
  const html = fs.readFileSync(path.join(ROOT, 'client/index.html'), 'utf8')
  const head = html.slice(0, html.indexOf('</head>'))
  assert.match(head, /typeof globalThis === 'undefined'[\s\S]*window\.globalThis = window/, 'Chromium 69 无 globalThis（Chrome 71+），必须在模块脚本前补齐')
  assert.match(head, /typeof Object\.fromEntries !== 'function'/, 'Chromium 69 无 Object.fromEntries（Chrome 73+），必须在模块脚本前补齐')
  assert.ok(head.indexOf('globalThis') >= 0 && html.indexOf('globalThis') < html.indexOf('<script type="module"'), 'polyfill 位于 head 且必须先于入口模块执行')
  // Service Worker 也运行在 Chromium 69：Workbox 使用 Promise.allSettled（Chrome 76+），必须在 SW 顶层补齐
  assert.match(cfg, /importScripts:\s*\[\s*['"]sw-polyfill\.js['"]\s*\]/, 'Workbox 必须在 SW 顶层 importScripts 补齐 polyfill')
  const swPoly = fs.readFileSync(path.join(ROOT, 'client/public/sw-polyfill.js'), 'utf8')
  assert.match(swPoly, /typeof Promise\.allSettled !== 'function'/, 'sw-polyfill.js 必须在缺失时补齐 Promise.allSettled')
})

test('应用进程消失/CDP 断连错误识别：仅系统回收场景允许重试，业务断言失败不重试', () => {
  assert.equal(isAppProcessDeathMessage('等待录音按钮超时（20000ms）：连接 WebView DevTools 失败：应用进程尚未启动 snapshot='), true)
  assert.equal(isAppProcessDeathMessage('CDP 连接已关闭'), true)
  assert.equal(isAppProcessDeathMessage('CDP 未连接'), true)
  assert.equal(isAppProcessDeathMessage('CDP WebSocket 连接失败'), true)
  assert.equal(isAppProcessDeathMessage('点击拒绝后未收到权限拒绝提示'), false)
  assert.equal(isAppProcessDeathMessage('等待重新进入后 B 家庭数据超时 snapshot={}'), false)
  const src = fs.readFileSync(path.join(ROOT, 'scripts/android-emulator-acceptance.mjs'), 'utf8')
  assert.match(src, /depends on provider/, '仅当 logcat 显示应用因 provider 所属系统进程死亡被回收时才允许重试')
  assert.match(src, /FATAL EXCEPTION\[\\s\\S\]\{0,800\}Process: com\\\.familyvault\\\.app/, '应用自身 FATAL 崩溃绝不允许重试掩盖')
  assert.match(src, /retryOnSystemKill: true, device/, 'state-restore/back-navigation/record-permission-request 需启用系统回收重试')
})

test('adb 设备序列号解析：优先使用 ANDROID_SERIAL 环境变量', () => {
  const prev = process.env.ANDROID_SERIAL
  try {
    process.env.ANDROID_SERIAL = 'emulator-5560'
    assert.equal(resolveAdbSerial(), 'emulator-5560')
  } finally {
    if (prev === undefined) delete process.env.ANDROID_SERIAL
    else process.env.ANDROID_SERIAL = prev
  }
})
