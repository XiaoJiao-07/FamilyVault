// 第五十阶段（R50）：Kinvelin 原型静态约束回归
// 运行：node --test tests/r50-prototype-static.test.mjs
//
// 目的：把 R50 任务书里「不能靠人工盯」的约束钉住，避免后续修改悄悄破坏：
// 1. 中英文案键完全一致，且页面用到的键都在两套语言里存在；
// 2. 品牌可替换：品牌字面量只允许出现在 brand.js / i18n 资源 / 注释里，组件模板必须走配置与 t()；
// 3. 图标体系：不使用 Emoji 代替图标，不引入第三方图标库；
// 4. 原型数据边界：家庭数据只存内存，本地存储只允许语言/主题偏好键；
// 5. 工程隔离：原型不进入正式客户端入口与生产构建；FamilyVault 既有工程标识未被全局改名。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PROTO_DIR = path.join(ROOT, 'client', 'prototype')
const CLIENT_DIR = path.join(ROOT, 'client')

const importFile = (file) => import(pathToFileURL(file).href)

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function walk(dir, predicate, skipDirs = []) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (skipDirs.includes(entry.name)) continue
      out.push(...walk(full, predicate, skipDirs))
    } else if (!predicate || predicate(full)) {
      out.push(full)
    }
  }
  return out
}

const protoFiles = walk(PROTO_DIR, (file) => /\.(vue|js|css|html)$/.test(file))
const protoSourceFiles = walk(PROTO_DIR, (file) => /\.(vue|js)$/.test(file), ['i18n'])

test('R50 原型源码可被定位（防止目录被误移后校验静默跳过）', () => {
  assert.ok(protoFiles.length >= 30, `原型源文件数量异常：${protoFiles.length}`)
  assert.ok(fs.existsSync(path.join(PROTO_DIR, 'vite.config.js')))
  assert.ok(fs.existsSync(path.join(PROTO_DIR, 'index.html')))
})

test('i18n：zh-CN 与 en-US 键集合完全一致', async () => {
  const zh = (await importFile(path.join(PROTO_DIR, 'i18n', 'zh-CN.js'))).default
  const en = (await importFile(path.join(PROTO_DIR, 'i18n', 'en-US.js'))).default
  const zhKeys = Object.keys(zh)
  const enKeys = Object.keys(en)
  assert.ok(zhKeys.length >= 400, `中文文案键数量异常：${zhKeys.length}`)
  assert.deepEqual(
    zhKeys.filter((key) => !(key in en)),
    [],
    '存在只有中文、缺少英文的文案键'
  )
  assert.deepEqual(
    enKeys.filter((key) => !(key in zh)),
    [],
    '存在只有英文、缺少中文的文案键'
  )
  for (const key of zhKeys) {
    assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, `zh-CN 文案为空：${key}`)
    assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en-US 文案为空：${key}`)
  }
})

test('i18n：页面代码里用到的文案键在中英文里都能找到', async () => {
  const zh = (await importFile(path.join(PROTO_DIR, 'i18n', 'zh-CN.js'))).default
  const en = (await importFile(path.join(PROTO_DIR, 'i18n', 'en-US.js'))).default
  const used = new Set()
  const callRe = /(?:\$?\bt)\(\s*'([A-Za-z0-9_.]+)'/g
  const titleKeyRe = /titleKey:\s*'([A-Za-z0-9_.]+)'/g
  for (const file of protoSourceFiles) {
    const src = read(file)
    for (const match of src.matchAll(callRe)) used.add(match[1])
    for (const match of src.matchAll(titleKeyRe)) used.add(match[1])
  }
  assert.ok(used.size >= 200, `提取到的文案键数量异常：${used.size}`)
  const missing = [...used].filter((key) => !(key in zh) || !(key in en))
  assert.deepEqual(missing, [], `以下文案键缺少对应语言资源：${missing.join(', ')}`)
})

test('品牌可替换：配置字段齐全且字标写法正确', async () => {
  const { BRAND } = await importFile(path.join(PROTO_DIR, 'brand.js'))
  const required = [
    'brandName',
    'brandChineseName',
    'brandTagline',
    'brandTaglineZh',
    'brandIcon',
    'brandLogo',
    'brandPrimaryColor',
    'brandSecondaryColor',
    'brandActionColor',
    'brandAccentColor',
    'productName',
    'productStage'
  ]
  for (const field of required) {
    assert.ok(typeof BRAND[field] === 'string' && BRAND[field].length > 0, `品牌配置缺少字段：${field}`)
  }
  assert.match(BRAND.brandName, /^[A-Z][a-z]+$/, '品牌字标应为首字母大写、其余小写')
  assert.match(BRAND.brandPrimaryColor, /^#[0-9A-Fa-f]{6}$/, '品牌主色应为 6 位十六进制色值')
  assert.match(BRAND.brandSecondaryColor, /^#[0-9A-Fa-f]{6}$/, '品牌辅助色应为 6 位十六进制色值')
})

test('品牌可替换：组件模板不硬编码品牌字面量（必须走 BRAND / t()）', async () => {
  const allowed = new Set([path.join(PROTO_DIR, 'brand.js'), path.join(PROTO_DIR, 'index.html')])
  const offenders = []
  for (const file of protoFiles) {
    if (allowed.has(file)) continue
    if (file.includes(`${path.sep}i18n${path.sep}`)) continue // 文案资源允许出现品牌名
    let src = read(file)
    if (file.endsWith('.vue')) {
      const cut = src.indexOf('<script')
      src = (cut >= 0 ? src.slice(0, cut) : src).replace(/<!--[\s\S]*?-->/g, '') // 只看模板，忽略注释
    } else if (file.endsWith('.css')) {
      src = src.replace(/\/\*[\s\S]*?\*\//g, '')
    } else if (file.endsWith('.js')) {
      src = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    }
    if (/\b(Yingqin|Kinvelin|Kinora)\b/.test(src)) offenders.push(path.relative(ROOT, file))
  }
  assert.deepEqual(offenders, [], `以下文件在模板/代码中硬编码了品牌字面量：${offenders.join(', ')}`)
})

test('图标体系：不使用 Emoji 代替图标，且不引入第三方图标库', () => {
  const emoji = /\p{Extended_Pictographic}/u
  const hits = []
  for (const file of protoFiles) {
    const lines = read(file).split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (emoji.test(lines[i])) hits.push(`${path.relative(ROOT, file)}:${i + 1}`)
    }
  }
  assert.deepEqual(hits, [], `发现 Emoji 字符（应使用自绘线性 SVG 图标）：${hits.slice(0, 5).join(', ')}`)

  const iconImports = []
  for (const file of protoSourceFiles) {
    const src = read(file)
    for (const match of src.matchAll(/from\s+'([^']+)'/g)) {
      const spec = match[1]
      if (/icon|heroicons|fontawesome|lucide|feather|ionicons|material/i.test(spec) && !spec.startsWith('.')) {
        iconImports.push(`${path.relative(ROOT, file)} → ${spec}`)
      }
    }
  }
  assert.deepEqual(iconImports, [], `不应引入第三方图标库：${iconImports.join(', ')}`)
  assert.ok(fs.existsSync(path.join(PROTO_DIR, 'components', 'Icon.vue')))
  const icons = read(path.join(PROTO_DIR, 'components', 'icons.js'))
  assert.ok((icons.match(/^\s*'?[a-zA-Z]+'?\s*:/gm) || []).length >= 20, '自绘图标数量不足')
})

test('数据边界：本地存储只允许语言/主题偏好键', () => {
  const offenders = []
  for (const file of protoSourceFiles) {
    const src = read(file)
    if (/sessionStorage\s*\./.test(src)) offenders.push(`${path.relative(ROOT, file)} 使用了 sessionStorage`)
    if (/document\.cookie/.test(src)) offenders.push(`${path.relative(ROOT, file)} 直接读写 cookie`)
    for (const match of src.matchAll(/localStorage\.(getItem|setItem|removeItem)\(\s*([^)]*)\)/g)) {
      const arg = match[2]
      if (!/LANG_STORAGE_KEY|kinvelin_lang|THEME_STORAGE_KEY|yingqin_theme/.test(arg)) {
        offenders.push(`${path.relative(ROOT, file)} → localStorage.${match[1]}(${arg.slice(0, 40)})`)
      }
    }
  }
  assert.deepEqual(offenders, [], `原型不应把家庭数据写入本地存储：${offenders.join(' | ')}`)
  const i18n = read(path.join(PROTO_DIR, 'i18n', 'index.js'))
  assert.ok(i18n.includes("kinvelin_lang"), '语言偏好键应为 kinvelin_lang')
  assert.ok(!/familyvault_/i.test(i18n), '不应复用 FamilyVault 既有本地存储键')
})

test('工程隔离：原型不进入正式客户端入口与生产构建', () => {
  const prodHtml = read(path.join(CLIENT_DIR, 'index.html'))
  assert.ok(!/prototype/i.test(prodHtml), 'client/index.html 不应引用原型入口')

  const router = read(path.join(CLIENT_DIR, 'src', 'router', 'index.js'))
  assert.ok(!/prototype/i.test(router), '正式路由不应包含原型页面')

  const viteConfig = read(path.join(CLIENT_DIR, 'vite.config.js'))
  assert.ok(!/prototype/i.test(viteConfig), '正式 Vite 配置不应引用原型目录')

  const pkg = JSON.parse(read(path.join(ROOT, 'package.json')))
  const protoPkg = JSON.parse(read(path.join(CLIENT_DIR, 'package.json')))
  for (const scripts of [pkg.scripts || {}, protoPkg.scripts || {}]) {
    for (const [name, cmd] of Object.entries(scripts)) {
      // 允许测试脚本引用原型静态约束；禁止正式脚本构建/启动原型（独立入口只能通过 scripts/r50-prototype.mjs 手动启动）
      const buildsOrServesPrototype = /(r50-prototype\.mjs|r50-demo-seed\.mjs|client[\\/]prototype[\\/]vite\.config\.js)/.test(cmd)
      assert.ok(!buildsOrServesPrototype, `正式脚本 ${name} 不应构建/启动原型：${cmd}`)
    }
  }

  // 生产构建产物（若本地已构建）不得包含原型文件
  const distDir = path.join(CLIENT_DIR, 'dist')
  if (fs.existsSync(distDir)) {
    const distFiles = walk(distDir)
    const leaked = distFiles.filter((file) => /prototype/i.test(path.relative(distDir, file)))
    assert.deepEqual(leaked, [], `生产构建产物混入原型文件：${leaked.slice(0, 3).join(', ')}`)
  }
  // 原型产物输出目录与生产目录分离
  const protoVite = read(path.join(PROTO_DIR, 'vite.config.js'))
  assert.ok(/dist-prototype/.test(protoVite), '原型构建应输出到独立的 dist-prototype 目录')
})

test('工程隔离：FamilyVault 既有工程标识未被全局改名', () => {
  const sessionGuard = read(path.join(CLIENT_DIR, 'src', 'utils', 'sessionGuard.js'))
  assert.ok(sessionGuard.includes('familyvault_auth_token'), '会话本地存储键应保持 familyvault_auth_token')

  const rootPkg = JSON.parse(read(path.join(ROOT, 'package.json')))
  assert.equal(rootPkg.name, 'familyvault', '根包名应保持 familyvault')

  const appJs = read(path.join(ROOT, 'server', 'src', 'app.js'))
  assert.ok(appJs.includes("'/api/albums'"), '服务端相册 API 挂载路径应保持 /api/albums')
  assert.ok(fs.existsSync(path.join(ROOT, 'server', 'src', 'routes', 'albums.js')))

  const serverPkg = JSON.parse(read(path.join(ROOT, 'server', 'package.json')))
  assert.equal(serverPkg.name, 'familyvault-server', '服务端包名应保持 familyvault-server')

  const dockerCompose = read(path.join(ROOT, 'docker-compose.yml'))
  assert.ok(/familyvault/i.test(dockerCompose), 'Docker 服务名应保持 FamilyVault 工程标识')
})

test('设计令牌：R50 品牌色与中性色已按任务书定义', () => {
  const tokens = read(path.join(PROTO_DIR, 'styles', 'tokens.css'))
  const required = [
    '#351119',
    '#501A28',
    '#682337',
    '#823249',
    '#F3E8EC',
    '#FAF4F6',
    '#F8F8F7',
    '#1D1D1F',
    '#4E4E52',
    '#ECECEF',
    '#C5A675',
    '#287A55',
    '#996115',
    '#B93838'
  ]
  for (const color of required) {
    assert.ok(tokens.toLowerCase().includes(color.toLowerCase()), `设计令牌缺少品牌色 ${color}`)
  }
  for (const group of ['--font-', '--fs-', '--s-', '--r-', '--shadow-', '--ease', '--dur-', '--z-']) {
    assert.ok(tokens.includes(group), `设计令牌缺少分组 ${group}`)
  }
})
