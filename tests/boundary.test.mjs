// 零依赖边界/异常守卫：node --test tests/boundary.test.mjs
// 说明：与 smoke.test.mjs 同风格，做静态契约守卫，不启动服务、不连真实数据。
// 目的：把已实现的安全边界钉住，AI 改代码时若悄悄删掉鉴权/校验/限流，测试先红。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(path.join(root, p), 'utf8')

test('未登录访问受保护接口应被 401 拦截（鉴权中间件）', () => {
  const auth = read('server/src/routes/auth.js')
  assert.match(auth, /export function authRequired/)
  assert.match(auth, /res\.status\(401\)\.json\(\{ success: false, message: '请先登录' \}\)/)
  assert.match(auth, /登录已过期，请重新登录/)
})

test('家庭数据/家庭/AI采访路由整组挂鉴权', () => {
  for (const f of ['data', 'family', 'interview']) {
    const src = read(`server/src/routes/${f}.js`)
    assert.match(src, /router\.use\(authRequired\)/, `${f}.js 未整组挂 authRequired`)
  }
})

test('上传/签名/删除媒体必须登录且校验家庭归属', () => {
  const upload = read('server/src/routes/upload.js')
  for (const route of ["router.post('/image', authRequired, withFamily",
    "router.post('/audio', authRequired, withFamily",
    "router.get('/sign', authRequired, withFamily",
    "router.delete('/:filename', authRequired, withFamily"]) {
    assert.ok(upload.includes(route), `upload.js 缺少受保护路由 ${route}`)
  }
  assert.match(upload, /链接无效或已过期/)
})

test('注册参数校验：用户名/昵称/密码/邀请码边界', () => {
  const auth = read('server/src/routes/auth.js')
  assert.match(auth, /USERNAME_RE = \/\^\[a-zA-Z0-9_\]\{4,20\}\$\//)
  assert.match(auth, /displayName\.length > 20/)
  assert.match(auth, /MIN_PASSWORD_LENGTH = 6/)
  assert.match(auth, /MAX_PASSWORD_LENGTH = 72/)
  assert.match(auth, /请填写邀请码/)
  assert.match(auth, /res\.status\(409\)\.json\(\{ success: false, message: '该用户名已被使用' \}\)/)
})

test('登录失败限流与统一失败文案（防账号枚举）', () => {
  const auth = read('server/src/routes/auth.js')
  assert.match(auth, /MAX_FAILS = 5/)
  assert.match(auth, /res\.status\(429\)/)
  assert.match(auth, /用户名或密码错误/)
  assert.match(auth, /请填写用户名和密码/)
})

test('家庭数据写入边界：键长/体积/版本冲突 409', () => {
  const data = read('server/src/routes/data.js')
  assert.match(data, /key\.length > 64/)
  assert.match(data, /value\.length > 2 \* 1024 \* 1024/)
  assert.match(data, /res\.status\(413\)/)
  assert.match(data, /baseVersion !== current\.version/)
  assert.match(data, /res\.status\(409\)\.json\(\{\s+success: false,\s+conflict: true/)
  // 家庭隔离：读写都带 family_id 条件
  assert.match(data, /WHERE family_id = \? AND data_key = \?/)
})

test('家庭改名/重置邀请码仅创建者，家庭名长度校验', () => {
  const family = read('server/src/routes/family.js')
  assert.match(family, /name\.length > 30/)
  assert.equal((family.match(/只有家庭创建者/g) || []).length, 2)
  assert.match(family, /res\.status\(403\)/)
})

test('AI采访输入清洗与限流（截断/空内容/429）', () => {
  const interview = read('server/src/routes/interview.js')
  assert.match(interview, /String\(input\.name \|\| ''\)\.slice\(0, 20\)/)
  assert.match(interview, /\.slice\(-40\)/)
  assert.match(interview, /text\.slice\(0, 2000\)|m\.text\.slice\(0, 2000\)/)
  assert.match(interview, /res\.status\(400\)\.json\(\{ success: false, message: '内容为空' \}\)/)
  assert.match(interview, /res\.status\(429\)/)
})

test('数据契约关键字段完整（家庭隔离与冲突检测字段）', () => {
  const schema = read('docs/SCHEMA.md')
  const db = read('server/src/models/database.js')
  for (const field of ['family_id', 'data_key', 'version', 'updated_by',
    'invite_code', 'unlock_date', 'is_unlocked', 'password_hash']) {
    assert.ok(db.includes(field), `建表缺少字段 ${field}`)
    assert.ok(schema.includes(field), `docs/SCHEMA.md 未记录关键字段 ${field}`)
  }
  assert.match(schema, /family_data\.version.*冲突检测/)
})

test('时光胶囊未到解锁时间应拒绝解锁', () => {
  const capsule = read('server/src/routes/capsule.js')
  assert.match(capsule, /new Date\(capsule\.unlock_date\) > new Date\(\)/)
  assert.match(capsule, /胶囊尚未到解锁时间/)
  assert.match(capsule, /res\.status\(404\)\.json\(\{ success: false, error: '胶囊不存在' \}\)/)
})
