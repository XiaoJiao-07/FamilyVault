/**
 * 媒体文件魔数（文件签名）检测（第七轮 P1-2）。
 *
 * 扩展名与 MIME 均可被客户端伪造；上传落盘后必须再按实际字节判断容器/编码类型，
 * 仅当「扩展名 + MIME + 文件魔数」三者一致时才允许登记媒体记录。
 */

import fs from 'fs'

const HEADER_BYTES = 64

function startsWithBytes(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[offset + i] !== bytes[i]) return false
  }
  return true
}

function asciiAt(buffer, offset, length) {
  if (buffer.length < offset + length) return ''
  return buffer.subarray(offset, offset + length).toString('latin1')
}

function isJpeg(buf) {
  return startsWithBytes(buf, [0xff, 0xd8, 0xff])
}

function isPng(buf) {
  return startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
}

function isGif(buf) {
  const head = asciiAt(buf, 0, 6)
  return head === 'GIF87a' || head === 'GIF89a'
}

function isWebp(buf) {
  return buf.length >= 12 && asciiAt(buf, 0, 4) === 'RIFF' && asciiAt(buf, 8, 4) === 'WEBP'
}

function isWav(buf) {
  return buf.length >= 12 && asciiAt(buf, 0, 4) === 'RIFF' && asciiAt(buf, 8, 4) === 'WAVE'
}

function isWebm(buf) {
  return startsWithBytes(buf, [0x1a, 0x45, 0xdf, 0xa3])
}

function isOgg(buf) {
  return asciiAt(buf, 0, 4) === 'OggS'
}

function isAmr(buf) {
  return asciiAt(buf, 0, 5) === '#!AMR'
}

function isIsoBmff(buf) {
  // 4 字节 box size + 'ftyp' + 至少 4 字节 major brand
  return buf.length >= 12 && asciiAt(buf, 4, 4) === 'ftyp'
}

function isAac(buf) {
  if (asciiAt(buf, 0, 4) === 'ADIF') return true
  // ADTS：12 位同步字 0xFFF + layer 恒为 00
  return buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0
}

function isMp3(buf) {
  if (asciiAt(buf, 0, 3) === 'ID3') return true
  if (buf.length < 2 || buf[0] !== 0xff) return false
  // MPEG audio frame sync：11 位 1；version 不可为保留值 01；layer 不可为 00
  const versionBits = (buf[1] >> 3) & 0x03
  const layerBits = (buf[1] >> 1) & 0x03
  return (buf[1] & 0xe0) === 0xe0 && versionBits !== 0x01 && layerBits !== 0x00
}

/**
 * 根据文件头字节识别媒体类型。无法识别返回 null。
 * 返回值为与扩展名/类型映射表一致的签名标识。
 */
export function detectMediaSignature(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || [])
  if (!buf.length) return null
  if (isJpeg(buf)) return 'jpeg'
  if (isPng(buf)) return 'png'
  if (isGif(buf)) return 'gif'
  if (isWebp(buf)) return 'webp'
  if (isWav(buf)) return 'wav'
  if (isWebm(buf)) return 'webm'
  if (isOgg(buf)) return 'ogg'
  if (isIsoBmff(buf)) return 'isobmff'
  if (isAmr(buf)) return 'amr'
  if (isAac(buf)) return 'aac'
  if (isMp3(buf)) return 'mp3'
  return null
}

/** 读取文件头部并识别类型；读取失败/文件为空返回 null */
export function detectMediaSignatureFromFile(filePath) {
  let fd = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(HEADER_BYTES)
    const bytesRead = fs.readSync(fd, buf, 0, HEADER_BYTES, 0)
    return detectMediaSignature(buf.subarray(0, bytesRead))
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch { /* ignore close error */ }
    }
  }
}
