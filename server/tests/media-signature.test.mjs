// P1-2 媒体魔数检测单元测试
//
// 运行：cd server && node --test tests/media-signature.test.mjs
// 覆盖 JPEG、PNG、GIF、WebP、MP3、WAV、WebM、MP4/M4A 及 AAC/AMR/Ogg 等支持格式，
// 并验证文本/空内容/错误魔数不会被误判。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  detectMediaSignature,
  detectMediaSignatureFromFile
} from '../src/services/mediaSignature.js'

const samples = {
  jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  png: Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('0000000d49484452', 'hex')
  ]),
  gif: Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'),
  webp: Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'latin1'),
    Buffer.from('VP8 ', 'latin1')
  ]),
  wav: Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WAVE', 'latin1'),
    Buffer.from('fmt ', 'latin1')
  ]),
  webm: Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.from([0x9f, 0x42, 0x86, 0x81, 0x01])
  ]),
  mp4: Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom', 'latin1'),
    Buffer.from([0x00, 0x00, 0x02, 0x00])
  ]),
  m4a: Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypM4A ', 'latin1'),
    Buffer.from([0x00, 0x00, 0x00, 0x00])
  ]),
  mp3: Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])]),
  mp3Frame: Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]),
  aac: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc]),
  amr: Buffer.from('#!AMR\n\x00\x00', 'latin1'),
  ogg: Buffer.from('OggS\x00\x02\x00\x00', 'latin1')
}

test('detectMediaSignature：识别 JPEG/PNG/GIF/WebP/MP3/WAV/WebM/MP4 等支持格式', () => {
  assert.equal(detectMediaSignature(samples.jpeg), 'jpeg')
  assert.equal(detectMediaSignature(samples.png), 'png')
  assert.equal(detectMediaSignature(samples.gif), 'gif')
  assert.equal(detectMediaSignature(samples.webp), 'webp')
  assert.equal(detectMediaSignature(samples.wav), 'wav')
  assert.equal(detectMediaSignature(samples.webm), 'webm')
  assert.equal(detectMediaSignature(samples.mp4), 'isobmff')
  assert.equal(detectMediaSignature(samples.m4a), 'isobmff')
  assert.equal(detectMediaSignature(samples.mp3), 'mp3')
  assert.equal(detectMediaSignature(samples.mp3Frame), 'mp3')
  assert.equal(detectMediaSignature(samples.aac), 'aac')
  assert.equal(detectMediaSignature(samples.amr), 'amr')
  assert.equal(detectMediaSignature(samples.ogg), 'ogg')
})

test('detectMediaSignature：文本、空文件、截断/错位内容不误判为媒体', () => {
  for (const bad of [
    Buffer.alloc(0),
    Buffer.from('plain text file'),
    Buffer.from([0xff, 0xd8]),
    Buffer.from('GIF00'),
    Buffer.from('RIFF\0\0\0\0AVI '),
    Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
    Buffer.from('<html><body>not media</body></html>')
  ]) {
    assert.equal(detectMediaSignature(bad), null, `不应识别: ${bad.toString('hex').slice(0, 40)}`)
  }
  assert.equal(detectMediaSignature(null), null)
})

test('detectMediaSignatureFromFile：只读取文件头并返回实际签名', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-signature-'))
  try {
    const pngFile = path.join(dir, 'sample.bin')
    fs.writeFileSync(pngFile, samples.png)
    assert.equal(detectMediaSignatureFromFile(pngFile), 'png')

    const textFile = path.join(dir, 'plain.bin')
    fs.writeFileSync(textFile, 'not a supported media container')
    assert.equal(detectMediaSignatureFromFile(textFile), null)

    assert.equal(detectMediaSignatureFromFile(path.join(dir, 'missing.bin')), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
