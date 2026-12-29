// 第四十七阶段：Gradle Wrapper 发行包完整性（P3-9）与仓库优先级（P3-10）单测
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(__filename), '../..')
const ANDROID_DIR = path.join(ROOT, 'client', 'android')

// 官方来源（2026-12-29 实时核对）：
// 1) https://services.gradle.org/distributions/gradle-9.8.2-all.zip.sha256 → a1bb7e9651ef09e4cd9a62d471564e0ee23b5757e5f21fd7358d7cfc21018fdf
// 2) https://gradle.org/release-checksums/ 9.8.2 Complete (-all) ZIP → 同一值；Wrapper JAR → 3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98
const OFFICIAL_GRADLE_982_ALL_SHA256 = 'a1bb7e9651ef09e4cd9a62d471564e0ee23b5757e5f21fd7358d7cfc21018fdf'
const OFFICIAL_GRADLE_982_WRAPPER_JAR_SHA256 = '3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98'

function parseProperties(text) {
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx < 0) continue
    out[line.slice(0, idx)] = line.slice(idx + 1).replace(/\\:/g, ':')
  }
  return out
}

function extractBlock(text, name) {
  const start = text.indexOf(`${name} {`)
  assert.ok(start >= 0, `settings.gradle 缺少 ${name} 块`)
  let depth = 0
  for (let i = text.indexOf('{', start); i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  throw new Error(`${name} 块未闭合`)
}

test('P3-9 Gradle Wrapper：distributionSha256Sum 与官方 gradle-9.8.2-all.zip 哈希完全一致，Wrapper JAR 与官方一致', () => {
  const propsPath = path.join(ANDROID_DIR, 'gradle/wrapper/gradle-wrapper.properties')
  const props = parseProperties(fs.readFileSync(propsPath, 'utf8'))
  assert.equal(props.distributionUrl, 'https://services.gradle.org/distributions/gradle-9.8.2-all.zip')
  assert.match(props.distributionSha256Sum || '', /^[0-9a-f]{64}$/)
  assert.equal(props.distributionSha256Sum, OFFICIAL_GRADLE_982_ALL_SHA256)
  assert.equal(props.validateDistributionUrl, 'true')

  const wrapperJar = path.join(ANDROID_DIR, 'gradle/wrapper/gradle-wrapper.jar')
  const jarHash = createHash('sha256').update(fs.readFileSync(wrapperJar)).digest('hex')
  assert.equal(jarHash, OFFICIAL_GRADLE_982_WRAPPER_JAR_SHA256, 'gradle-wrapper.jar 必须为官方未篡改版本')
})

test('P3-10 settings.gradle：官方仓库优先于阿里云兜底镜像，镜像不覆盖官方依赖且构建接线保留', () => {
  const text = fs.readFileSync(path.join(ANDROID_DIR, 'settings.gradle'), 'utf8')
  for (const blockName of ['pluginManagement', 'dependencyResolutionManagement']) {
    const block = extractBlock(text, blockName)
    const repoLines = block.split(/\r?\n/).map(l => l.trim()).filter(l =>
      l.startsWith('google()') || l.startsWith('mavenCentral()') || l.startsWith('gradlePluginPortal()') || /^maven\s*\{/.test(l)
    )
    const firstMirrorIdx = repoLines.findIndex(l => l.includes('maven.aliyun.com'))
    assert.ok(firstMirrorIdx > 0, `${blockName} 应保留兜底镜像但在官方源之后`)
    const officialLines = repoLines.slice(0, firstMirrorIdx)
    assert.ok(officialLines.includes('google()'), `${blockName} 镜像前必须有 google()`)
    assert.ok(officialLines.includes('mavenCentral()'), `${blockName} 镜像前必须有 mavenCentral()`)
    assert.equal(repoLines.slice(firstMirrorIdx).every(l => l.includes('maven.aliyun.com')), true, `${blockName} 官方源必须全部位于镜像之前`)
    if (blockName === 'pluginManagement') {
      assert.ok(officialLines.includes('gradlePluginPortal()'), 'pluginManagement 官方源须包含 gradlePluginPortal()')
    }
  }
  // 镜像 trust boundary 说明必须写明
  assert.match(text, /信任边界|兜底/)
  assert.match(text, /include ':app'/)
  assert.match(text, /apply from: 'capacitor\.settings\.gradle'/)

  const rootGradle = fs.readFileSync(path.join(ANDROID_DIR, 'build.gradle'), 'utf8')
  const buildscript = extractBlock(rootGradle, 'buildscript')
  assert.ok(buildscript.indexOf('google()') >= 0 && buildscript.indexOf('google()') < buildscript.indexOf('mavenCentral()'))
  assert.doesNotMatch(buildscript, /aliyun/)
})
