import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8')

test('W11 采访新页内标题栏提供 interview-back 与 interview-history 稳定定位且不回归 van-nav-bar', () => {
  const iv = read('../src/pages/InterviewPage.vue')
  assert.ok(!iv.includes('<van-nav-bar'), 'M11.2 采访页不得回退 van-nav-bar')
  assert.match(iv, /data-testid="interview-back"/)
  assert.match(iv, /data-testid="interview-history"/)
  assert.match(iv, /@click="goHome"/)
  assert.match(iv, /showHistory = true/)
  assert.match(iv, /const goHome = \(\) => router\.replace\('\/'\)/)
  assert.match(iv, /onBeforeRouteLeave\(async \(\) => \{/)
})

test('W11 既有 E2E 打开采访历史定位器同步为 data-testid 而非已移除的 van-nav-bar__right', () => {
  for (const rel of ['../../scripts/w10-1-acceptance.mjs', '../../scripts/w10-chain-verify.mjs']) {
    const s = read(rel)
    assert.match(s, /locator\('\[data-testid="interview-history"\]'\)\.click\(\)/, rel)
    assert.ok(!s.includes("locator('.van-nav-bar__right').click()"), `${rel} 不得再点击已隐藏/移除的 van-nav-bar__right`)
  }
})
