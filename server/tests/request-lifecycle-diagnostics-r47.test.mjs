// 第四十七阶段（OBS-46-5）：请求生命周期诊断单测（真实本地 HTTP socket，覆盖完整请求与“请求头到、body 停滞后断连”场景）
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { trackRequestLifecycle, summarizeRequestLifecycle } from '../../scripts/request-lifecycle-diagnostics.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))

test('请求生命周期诊断：完整 POST 正常结束且绝不记录密码/Cookie/body 内容', async () => {
  const entries = []
  const logs = []
  const logger = { warn: line => logs.push(String(line)) }
  const server = http.createServer((req, res) => {
    const entry = { at: Date.now(), path: String(req.url).split('?')[0], method: req.method, origin: 'https://localhost:3101' }
    entries.push(entry)
    trackRequestLifecycle(req, res, entry, { logger, stallMs: 500 })
    res.on('finish', () => { entry.status = res.statusCode })
    let size = 0
    req.on('data', c => { size += c.length }) // 仅计数，不存内容
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, bytes: size }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  try {
    const status = await new Promise((resolve, reject) => {
      const bodyBuf = Buffer.from(JSON.stringify({ username: 'u', password: 'superpassword12345' }))
      const req = http.request({
        host: '127.0.0.1', port, path: '/api/auth/login?token=querysecret123', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': bodyBuf.byteLength, Cookie: '__Host-fv_session=supersecretcookievalue123456' }
      }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
      req.on('error', reject)
      req.end(bodyBuf)
    })
    assert.equal(status, 200)
    await sleep(50)
    assert.equal(entries[0].status, 200)
    assert.equal(entries[0].lifecycle.bodyEnded, true)
    assert.equal(entries[0].contentLength, Buffer.byteLength(JSON.stringify({ username: 'u', password: 'superpassword12345' })))
    assert.equal(entries[0].contentType, 'application/json')
    const summary = summarizeRequestLifecycle(entries)
    assert.equal(summary.unfinishedCount, 0)
    assert.equal(summary.finished, 1)
    const serialized = JSON.stringify(entries) + JSON.stringify(logs)
    for (const secret of ['superpassword12345', 'supersecretcookievalue123456', 'querysecret123']) {
      assert.equal(serialized.includes(secret), false, `诊断输出不得包含敏感值 ${secret}`)
    }
  } finally {
    server.closeAllConnections?.()
    await new Promise(r => server.close(r))
  }
})

test('OBS-46-5 签名复现：请求头到达但 body 不完整停滞时不触发 finish，socket 断开后记录 aborted/close 而非 finish', async () => {
  const entries = []
  const logs = []
  const logger = { warn: line => logs.push(String(line)) }
  let routeBodyDone = false
  const server = http.createServer((req, res) => {
    const entry = { at: Date.now(), path: String(req.url).split('?')[0], method: req.method }
    entries.push(entry)
    trackRequestLifecycle(req, res, entry, { logger, stallMs: 250 })
    res.on('finish', () => { entry.status = res.statusCode })
    // 模拟 express.json：只有收到完整 body 的 end 才进入路由并回包
    req.on('data', () => {})
    req.on('end', () => {
      routeBodyDone = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const client = net.createConnection({ host: '127.0.0.1', port })
  try {
    await once(client, 'connect')
    // 声明 Content-Length=120 但只发送 18 字节前缀，保持连接不发完
    client.write('POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nCookie: __Host-fv_session=partialbodysecretvalue\r\nContent-Length: 120\r\n\r\n{"username":"a"')
    await sleep(750)
    assert.equal(entries.length, 1, 'Node 在收齐请求头后即触发 request 事件')
    assert.equal(routeBodyDone, false, 'body 未收齐时不得进入路由处理完成阶段')
    assert.equal(entries[0].status, undefined, '未写出响应时 status 必须保持 undefined（与 OBS-46-5 现象一致）')
    assert.equal(entries[0].lifecycle.bodyEnded, false)
    assert.equal(entries[0].lifecycle.reqAborted, false)
    assert.ok(entries[0].lifecycle.unfinishedSamples.length >= 1, '停滞期间必须产生非侵入采样')
    assert.equal(entries[0].lifecycle.unfinishedSamples[0].reqComplete, false)

    // 客户端直接断开 socket（无正常请求完成）：服务端应观测到 req aborted/close 与 res close 且无 finish
    client.destroy()
    await sleep(150)
    const summary = summarizeRequestLifecycle(entries)
    assert.equal(summary.unfinishedCount, 1)
    assert.equal(summary.unfinished[0].lifecycle.bodyEnded, false)
    assert.ok(summary.unfinished[0].lifecycle.reqAborted || summary.unfinished[0].lifecycle.reqClose)
    assert.equal(summary.unfinished[0].lifecycle.resClose, true)
    assert.ok(logs.some(l => l.includes('unfinished-request')))
    assert.ok(logs.some(l => l.includes('response-closed-without-finish') || l.includes('request-aborted')))
    assert.equal((JSON.stringify(entries) + logs.join('\n')).includes('partialbodysecretvalue'), false)
  } finally {
    client.destroy()
    server.closeAllConnections?.()
    await new Promise(r => server.close(r))
  }
})
