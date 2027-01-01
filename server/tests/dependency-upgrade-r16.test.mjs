// 第十六阶段：依赖安全债务治理与 node-cron 4.x 调度语义验证
//
// 运行：node --test server/tests/dependency-upgrade-r16.test.mjs
//
// 覆盖：
// - 服务端 node-cron 3.0.3 -> 4.6.0（零依赖，移除 uuid 8.3.2）；4.x 触发、取消、时区、防重入、异常隔离
// - 客户端/构建工具链：vite 8.4.4、@vitejs/plugin-vue 6.1.2、unplugin-vue-components 32.1.0、
//   Capacitor 8.6.0 -> 9.2.0、cross-spawn 7.1.2、tar 8.1.9、glob 15.0.8、minimatch 11.0.18、
//   node-html-parser 9.0.22、css-what 8.1.0、terser 5.51.4、@trapezedev/project 7.1.13、xcode 4.0.0
// - overrides 精确项存在且锁文件实际解析生效；无旧 vite 5 / esbuild 0.21 / uuid 残留

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import cron, { schedule, createTask, validate, validateDetailed, getTasks } from 'node-cron'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '../..')

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 25) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(intervalMs)
  }
  return predicate()
}

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }

function lockedVersion(pkgs, name, parentPath = '') {
  const direct = parentPath ? `${parentPath}/node_modules/${name}` : `node_modules/${name}`
  if (pkgs[direct]?.version) return pkgs[direct].version
  if (!parentPath && pkgs[`client/node_modules/${name}`]?.version) return pkgs[`client/node_modules/${name}`].version
  const suffix = `/node_modules/${name}`
  const matches = Object.entries(pkgs).filter(([k]) => k.endsWith(suffix) && pkgs[k]?.version)
  return matches.length ? matches[0][1].version : null
}

test('服务端 node-cron 升级至 4.6.0：声明/锁定/安装一致、零依赖且生产闭包不再含 uuid', () => {
  const serverPkg = readJson('server/package.json')
  assert.equal(serverPkg.dependencies['node-cron'], '^4.6.0')
  assert.equal(serverPkg.dependencies.multer, '^2.5.0', 'Multer 2.5.0 修复需保持')
  const lock = readJson('package-lock.json')
  const pkgs = lock.packages
  assert.equal(pkgs['node_modules/node-cron']?.version, '4.6.0')
  assert.equal(pkgs['server']?.dependencies?.['node-cron'], '^4.6.0')
  const installed = readJson('node_modules/node-cron/package.json')
  assert.equal(installed.version, '4.6.0')
  assert.deepEqual(installed.dependencies || {}, {}, 'node-cron 4.6.0 必须为零依赖（不再拉入 uuid）')
  assert.match(installed.engines?.node || '', />=\s*20/, 'node-cron 4.x 要求 Node >= 20，项目 Node 24 满足')

  const uuidKeys = Object.keys(pkgs).filter(k => k === 'node_modules/uuid' || k.endsWith('/node_modules/uuid'))
  assert.deepEqual(uuidKeys, [], `锁文件不应再安装 uuid：${uuidKeys.join(', ')}`)
  const traceUuid = path.join(ROOT, 'node_modules/uuid/package.json')
  assert.equal(fs.existsSync(traceUuid), false, 'node_modules 不应残留 uuid')

  // 生产代码当前未注册任何定时任务：升级不会改变现有运行时行为
  const srcFiles = []
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.js')) srcFiles.push(full)
    }
  }
  walk(path.join(ROOT, 'server/src'))
  for (const file of srcFiles) {
    const src = fs.readFileSync(file, 'utf8')
    assert.equal(/from\s+['"]node-cron['"]|require\(\s*['"]node-cron['"]\s*\)|cron\.schedule\(/.test(src), false, `${path.relative(ROOT, file)} 不得注册定时任务`)
  }
})

test('node-cron 4.x API：validate/validateDetailed/parse 语义与 v3 兼容', () => {
  assert.equal(typeof cron.schedule, 'function')
  assert.equal(typeof cron.createTask, 'function')
  assert.equal(typeof cron.validate, 'function')
  assert.equal(typeof cron.getTasks, 'function')
  for (const pattern of ['* * * * * *', '*/5 * * * *', '0 0 1 1 *', '0 3 * * 1-5', '0 0 * * 0']) {
    assert.equal(validate(pattern), true, `合法表达式应通过：${pattern}`)
  }
  for (const pattern of ['', 'not-a-cron', '99 * * * * *', '* * *', '61 * * * * *']) {
    assert.equal(validate(pattern), false, `非法表达式应拒绝：${pattern}`)
  }
  const detailed = validateDetailed('99 * * * * *')
  assert.equal(detailed.valid, false)
  assert.ok(detailed.errors.some(e => e.field === 'second' && /99/.test(e.message)))
})

test('node-cron 4.x 时区：getNextRun 按 IANA 时区计算并拒绝非法时区', t => {
  // 固定时钟而非固定“明年”：必须在任何真实年份、包括两时区跨年窗口内通过。
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-01T12:00:00Z') })
  try {
    for (const [now, expectedShanghai, expectedUtc] of [
      ['2026-06-01T12:00:00Z', '2026-12-31T16:00:00Z', '2027-01-01T00:00:00Z'],
      ['2026-12-31T15:59:00Z', '2026-12-31T16:00:00Z', '2027-01-01T00:00:00Z'],
      ['2026-12-31T20:00:00Z', '2027-12-31T16:00:00Z', '2027-01-01T00:00:00Z'],
      ['2027-01-01T02:00:00Z', '2027-12-31T16:00:00Z', '2028-01-01T00:00:00Z']
    ]) {
      t.mock.timers.setTime(Date.parse(now))
      const shanghai = schedule('0 0 1 1 *', () => {}, { timezone: 'Asia/Shanghai', logger: quietLogger })
      const utc = schedule('0 0 1 1 *', () => {}, { timezone: 'UTC', logger: quietLogger })
      try {
        const sh = shanghai.getNextRun()
        const u = utc.getNextRun()
        assert.ok(sh instanceof Date && u instanceof Date)
        assert.equal(sh.toISOString(), new Date(expectedShanghai).toISOString(), `上海下次调度计算错误：${now}`)
        assert.equal(u.toISOString(), new Date(expectedUtc).toISOString(), `UTC 下次调度计算错误：${now}`)
        assert.ok(sh.getTime() > Date.now() && u.getTime() > Date.now(), '下次调度必须在当前时刻之后')
        const shLocal = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(sh)
        assert.match(shLocal, /^01-01, 00:00$/)
      } finally {
        shanghai.destroy()
        utc.destroy()
      }
    }
    assert.throws(() => schedule('0 0 1 1 *', () => {}, { timezone: 'Invalid/Zone', logger: quietLogger }), /Invalid time zone|time zone/i)
  } finally {
    t.mock.timers.reset()
  }
})

test('node-cron 4.x 触发、stop/start 与 destroy 取消：停止后不再执行，销毁后从任务表移除', async () => {
  let count = 0
  const task = schedule('* * * * * *', () => { count += 1 }, { timezone: 'UTC', logger: quietLogger })
  try {
    assert.ok(getTasks().has(task.id), 'schedule 应立即注册任务')
    assert.ok(['idle', 'running'].includes(task.getStatus()), `schedule 后应处于活动状态：${task.getStatus()}`)
    assert.equal(await waitFor(() => count >= 2, 3500), true, '每秒任务应在 3.5s 内至少触发 2 次')
    task.stop()
    const atStop = count
    await sleep(1300)
    assert.equal(count, atStop, 'stop 后不得继续触发')
    assert.equal(task.getStatus(), 'stopped')
    task.start()
    assert.equal(await waitFor(() => count > atStop, 2500), true, 'start 后应恢复触发')
    task.destroy()
    assert.equal(task.getStatus(), 'destroyed')
    assert.equal(getTasks().has(task.id), false, 'destroy 后应从任务表移除')
    const atDestroy = count
    await sleep(1200)
    assert.equal(count, atDestroy, 'destroy 后不得再触发')
  } finally {
    task.destroy()
  }
})

test('node-cron 4.x createTask 起始为 stopped，显式 start 后才触发（替代 v3 scheduled:false）', async () => {
  let runs = 0
  const task = createTask('* * * * * *', () => { runs += 1 }, { timezone: 'UTC', logger: quietLogger })
  try {
    assert.equal(task.getStatus(), 'stopped')
    assert.ok(getTasks().has(task.id))
    await sleep(1200)
    assert.equal(runs, 0, 'createTask 未 start 前不得触发')
    task.start()
    assert.equal(await waitFor(() => runs >= 1, 2500), true, 'start 后应触发')
    task.stop()
    const afterStop = runs
    await sleep(1200)
    assert.equal(runs, afterStop, 'stop 后不得继续触发')
  } finally {
    task.destroy()
  }
})

test('node-cron 4.x noOverlap 防重入：上一轮未结束时跳过重叠触发并发出 execution:overlap', async () => {
  let starts = 0
  let overlaps = 0
  const task = schedule('* * * * * *', async () => {
    starts += 1
    await sleep(1500)
  }, { noOverlap: true, timezone: 'UTC', logger: quietLogger })
  try {
    task.on('execution:overlap', () => { overlaps += 1 })
    assert.equal(await waitFor(() => overlaps >= 1, 3500), true, '应观测到重叠触发被跳过')
    assert.equal(starts, 1, 'overlap 期间不得启动第二个执行')
    assert.equal(await waitFor(() => starts >= 2, 3500), true, '上一轮结束后应恢复调度')
  } finally {
    task.destroy()
  }
})

test('node-cron 4.x 任务异常隔离：回调抛错仅触发 execution:failed，不使进程崩溃，且可继续后续调度', async () => {
  let failures = 0
  let afterError = 0
  let calls = 0
  const task = schedule('* * * * * *', async () => {
    calls += 1
    if (calls === 1) throw new Error('simulated task failure')
    afterError += 1
  }, { timezone: 'UTC', logger: quietLogger })
  try {
    task.on('execution:failed', () => { failures += 1 })
    assert.equal(await waitFor(() => failures >= 1, 3000), true, '首次失败应发出 execution:failed')
    assert.equal(await waitFor(() => afterError >= 1, 3500), true, '失败后调度器应继续执行后续任务')
    assert.equal(task.getStatus() !== 'destroyed', true)
  } finally {
    task.destroy()
  }
  assert.equal(getTasks().has(task.id), false)
})

test('客户端与构建工具链依赖升级：版本声明/锁文件/实际安装一致，旧高危链路已移除', () => {
  const clientPkg = readJson('client/package.json')
  const lock = readJson('package-lock.json')
  const pkgs = lock.packages
  const rootPkg = readJson('package.json')

  // 声明
  assert.equal(clientPkg.devDependencies.vite, '^8.4.4')
  assert.equal(clientPkg.devDependencies['@vitejs/plugin-vue'], '^6.1.2')
  assert.equal(clientPkg.devDependencies['unplugin-vue-components'], '^32.1.0')
  assert.equal(clientPkg.devDependencies['vite-plugin-pwa'], '^2.0.0')
  assert.equal(clientPkg.dependencies['@capacitor/cli'], '^9.2.0')
  assert.equal(clientPkg.dependencies['@capacitor/core'], '^9.2.0')
  assert.equal(clientPkg.dependencies['@capacitor/android'], '^9.2.0')
  assert.equal(clientPkg.devDependencies['@capacitor/assets'], '^4.0.0')

  // 锁定安装
  const expected = {
    vite: '8.4.4',
    '@vitejs/plugin-vue': '6.1.2',
    'unplugin-vue-components': '32.1.0',
    'vite-plugin-pwa': '2.0.0',
    'workbox-build': '7.4.1',
    nodemon: '3.1.14',
    '@capacitor/cli': '9.2.0',
    '@capacitor/core': '9.2.0',
    '@capacitor/android': '9.2.0',
    '@capacitor/assets': '4.0.0',
    'cross-spawn': '7.1.2',
    tar: '8.2.4',
    glob: '15.0.14',
    minimatch: '11.0.26',
    '@isaacs/nonrecursive-glob-match': '1.1.15',
    'path-scurry': '4.1.8',
    'node-html-parser': '9.0.22',
    'css-select': '7.0.0',
    'css-what': '8.1.0',
    terser: '5.51.4',
    '@trapezedev/project': '7.1.13',
    xcode: '4.0.0',
    'node-cron': '4.6.0',
    rimraf: '6.1.5'
  }
  for (const [name, version] of Object.entries(expected)) {
    assert.equal(lockedVersion(pkgs, name), version, `锁文件版本不符：${name}`)
  }
  // vite 8 使用 rolldown，不再需要 esbuild；旧 vite 5 / esbuild 0.21 / uuid 不得残留
  assert.equal(Object.keys(pkgs).some(k => k === 'node_modules/esbuild' || k.endsWith('/node_modules/esbuild')), false, '不应残留 esbuild')
  const viteKeys = Object.entries(pkgs).filter(([k, v]) => v?.version && (k === 'node_modules/vite' || k.endsWith('/node_modules/vite')))
  assert.equal(viteKeys.length, 1, '依赖树只应存在一个 vite 实例')
  assert.equal(viteKeys[0][1].version, '8.4.4')
  assert.equal(Object.keys(pkgs).some(k => k === 'node_modules/uuid' || k.endsWith('/node_modules/uuid')), false, '不应残留 uuid')

  // overrides 精确项（四处：前三处针对已核实兼容性的构建/开发工具传递依赖；
  // 第四处为第四十二阶段新增——引入 @capacitor/ios@9.2.0 后 npm 将 @capacitor/core 提升到根 node_modules，
  // 固定 9.2.0 与 @capacitor/{android,cli,ios} 9.2.0 完全对齐，避免 9.2.0/9.2.1 混装）
  assert.deepEqual(rootPkg.overrides, {
    'workbox-build': { glob: '15.0.14' },
    nodemon: { minimatch: '11.0.26' },
    '@capacitor/assets': { 'node-html-parser': '9.0.22' },
    '@capacitor/core': '9.2.0'
  })

  // 实际安装与锁文件版本一致（Capacitor 包可能被 hoist 到根 node_modules 或保留在 client/node_modules）
  const readInstalled = (name) => {
    for (const rel of [`node_modules/${name}/package.json`, `client/node_modules/${name}/package.json`, `server/node_modules/${name}/package.json`]) {
      const p = path.join(ROOT, rel)
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'))
    }
    return null
  }
  const checkInstalled = (name, expectedVersion) => {
    const pkg = readInstalled(name)
    assert.ok(pkg, `node_modules 缺少 ${name}`)
    assert.equal(pkg.version, expectedVersion, `实际安装版本不符：${name}`)
  }
  for (const name of ['vite', '@vitejs/plugin-vue', 'unplugin-vue-components', 'workbox-build', 'cross-spawn', 'tar', 'glob', 'minimatch', '@isaacs/nonrecursive-glob-match', 'path-scurry', 'node-html-parser', 'css-what', 'terser', 'node-cron', 'xcode', '@trapezedev/project', '@capacitor/assets', '@capacitor/cli', '@capacitor/core', '@capacitor/android', 'nodemon', 'rimraf']) {
    checkInstalled(name, expected[name])
  }

  // CAPACITOR 9 关键升级点：tar ^8.0.2、不再直接依赖旧 @ionic/utils-subprocess 的 cross-spawn 7.0.x
  const capCli = readInstalled('@capacitor/cli')
  assert.match(capCli.dependencies.tar, /\^8\.0\.2/)
  assert.equal(capCli.engines?.node, '>=24.0.0')
})

test('override 兼容性冒烟：最小化验证 workbox-build/globSync、nodemon/minimatch、assets/node-html-parser 实际调用方式', async () => {
  const { createRequire } = await import('node:module')
  const requireFromRepo = createRequire(path.join(ROOT, 'package.json'))

  // workbox-build 仅通过 globSync(pattern, {cwd, follow, ignore}) 取构建产物
  const { globSync } = requireFromRepo('glob')
  const workboxDir = path.join(ROOT, 'node_modules/workbox-build/build')
  const jsFiles = globSync('**/*.js', { cwd: workboxDir, ignore: ['**/*.map'] })
  assert.ok(Array.isArray(jsFiles) && jsFiles.length > 10, 'globSync 在 workbox-build 调用方式下应返回文件列表')
  const { getFileDetails } = requireFromRepo(path.join(ROOT, 'node_modules/workbox-build/build/lib/get-file-details.js'))
  const details = getFileDetails({ globDirectory: workboxDir, globFollow: true, globIgnores: ['**/*.map'], globPattern: 'lib/*.js' })
  assert.ok(details.globbedFileDetails.length > 5, 'workbox-build getFileDetails 应使用 glob 15 正常枚举文件')
  assert.ok(details.globbedFileDetails.every(f => /^[0-9a-f]{32}$/.test(f.hash)), 'workbox-build getFileDetails 应返回内容哈希（md5）')

  // nodemon 使用 { minimatch } = require('minimatch') 并以 minimatch(path, rule, opts) 匹配，
  // 同时验证 nodemon 实际 match() 的 watch/ignore 规则解析（含 !ignore 前缀）
  const requireFromNodemon = createRequire(path.join(ROOT, 'node_modules/nodemon/package.json'))
  const { minimatch } = requireFromNodemon('minimatch')
  const match = requireFromNodemon(path.join(ROOT, 'node_modules/nodemon/lib/monitor/match.js'))
  assert.equal(minimatch('src/app.js', '**/*.js', { windowsPathsNoEscape: true }), true)
  assert.equal(minimatch('src/app.css', '**/*.js'), false)
  const matched = match(['src/a.js', 'README.md', 'node_modules/x/index.js'], ['**/*.js', '!node_modules/**'])
  assert.equal(typeof matched, 'object')
  const norm = f => String(f).replace(/\\/g, '/')
  assert.ok(matched.result.some(f => norm(f).endsWith('src/a.js')), 'nodemon 应匹配 js 文件')
  assert.equal(matched.result.some(f => norm(f).includes('node_modules')), false, 'nodemon ignore 规则应生效')

  // @capacitor/assets 仅用 node-html-parser 的 default(html) + querySelector/querySelectorAll/innerText
  const parserMod = requireFromRepo('node-html-parser')
  const parseHtml = parserMod.default || parserMod.parse
  const doc = parseHtml('<main><section><div class="row"><div class="column"><table><tr><td>x</td><td>1024x768 pt (132 px )</td></tr></table></div></div></section></main>')
  const target = doc.querySelector('main > section .row > .column table')
  assert.ok(target, 'node-html-parser 9 应支持 @capacitor/assets 使用的 CSS 选择器')
  const tds = target.querySelectorAll('tr > td:nth-child(2)')
  assert.equal(tds.length, 1)
  assert.equal(tds[0].innerText, '1024x768 pt (132 px )')
  const pwaAssets = requireFromRepo(path.join(ROOT, 'node_modules/@capacitor/assets/dist/platforms/pwa/index.js'))
  assert.equal(typeof pwaAssets.PwaAssetGenerator, 'function')
})
