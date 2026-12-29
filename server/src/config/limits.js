/**
 * API 请求体与家庭数据大小契约（第三十五阶段统一）
 *
 * 背景：express.json() 默认 100KB 会在业务层 2MB 校验之前拦截合法请求，
 * 导致客户端、服务端与文档的限制不一致（100KB vs 2MB）。
 *
 * 统一契约（同时写入 docs/API_DATA_LIMITS.md，客户端 client/src/utils/storage.js 使用同一数值）：
 * - 单个家庭数据值：JSON 序列化后的 UTF-8 字节数 <= MAX_FAMILY_VALUE_BYTES（2 MiB）；
 * - JSON 请求体（含外层信封、转义开销）：UTF-8 字节数 <= MAX_JSON_BODY_BYTES（4 MiB），
 *   为 2 MiB 值在 JSON 字符串中最坏 2 倍转义膨胀预留上限；
 * - 表单 urlencoded 请求体：<= MAX_URLENCODED_BODY_BYTES（64 KiB），仅用于简单表单参数；
 * - 压缩请求（gzip/deflate，body-parser 1.20 支持范围）由解析器解压后按解压字节数受同一上限约束，解压膨胀不能绕过；
 *   其他压缩编码（含 br）明确 415，不尝试解析；
 * - 超限一律 413，且在写入数据库之前拒绝（不落库）；非 application/json 的写入请求 415。
 */

export const MAX_FAMILY_VALUE_BYTES = 2 * 1024 * 1024
export const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024
export const MAX_URLENCODED_BODY_BYTES = 64 * 1024
export const MAX_FAMILY_KEY_LENGTH = 64

/** 允许的压缩编码（express.json 的 inflate 默认实现）；其他编码返回 415 */
export const ALLOWED_CONTENT_ENCODINGS = ['gzip', 'deflate', 'identity']

/** 用于响应文案与文档的统一说明 */
export const BODY_LIMIT_MESSAGES = {
  valueTooLarge: '数据过大：单个数据值序列化后不能超过 2MB',
  bodyTooLarge: '请求体过大：JSON 请求体不能超过 4MB'
}
