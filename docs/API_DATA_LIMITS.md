# FamilyVault API 数据边界与请求体大小契约（第三十五阶段）

适用范围：`/api/*` JSON 请求体、家庭数据写入（`PUT /api/data/:key`）、压缩请求与表单请求。
实现常量：`server/src/config/limits.js`（客户端对应 `client/src/utils/storage.js` 的 `MAX_FAMILY_VALUE_BYTES`）。

## 1. 问题与目标

- 第三十四阶段发现：`server/src/app.js` 使用 `express.json()` 默认 `100kb` 限制，而业务层 `server/src/services/familyData.js` 另设 2MB 校验（且按 `String.length` 即 UTF-16 字符数判断）。两者不一致导致合法请求在到达业务层前即被解析器以 413 拒绝，且非 ASCII 数据的「2MB」实际远大于 2 MiB 字节数。
- 目标：单一、明确、逐层一致的契约；超限必须在写库前拒绝；压缩请求不能通过解压膨胀绕过；不放大为无限请求体。

## 2. 客户端真实数据结构与体积分析

客户端持久化与云端同步单位是「家庭 + 数据键」（`client/src/utils/storage.js`、`client/src/utils/api.js`；`PUT /api/data/:key` 载荷为 `{ value, baseVersion, expectedFamilyId }`）：

| 数据键 | 内容形态 | 典型体积 | 接近上限的场景 |
|---|---|---|---|
| `family_members` | 成员数组（姓名、生卒、简介等） | 数十人约 5–30 KB | 数百人带长简介约数百 KB |
| `family_relationships` | 亲属关系边数组 | 数十–数百条约 2–20 KB | 上千条关系约百 KB 级 |
| `interviewees` | 受访者列表 | < 10 KB | 数百受访者约数十 KB |
| `interview_sessions` | 采访会话及消息（服务端单条 `userText` 上限 2000 字，单会话历史 40 条） | 单会话约 10–80 KB；数个会话约 100–500 KB | 约 10 个会话或含长文本/多字节中文时可接近 2 MiB |
| `interview_messages` | 消息数组（旧键兼容） | < 100 KB | 数百条长消息约数百 KB |
| `memory_locations` | 记忆地点（坐标、描述） | < 20 KB | 数百地点约百 KB |
| `time_capsules` | 时光胶囊（标题、正文、附件引用） | < 50 KB | 数十封长信约百 KB–数百 KB |
| `heirlooms` | 传家宝记录 | < 20 KB | 数百件约百 KB |
| `user_settings`（本地偏好，不上传） | 设置对象 | < 2 KB | — |

结论：

- 正常与较重使用下单键值均在数十 KB–数百 KB；**单值上限 2 MiB（2,097,152 字节，UTF-8）**足以容纳大数组与长文本，且与客户端 `localStorage` 的 5–10 MB 总配额相容。
- 外层 JSON 请求体为 `{"value": ...}` 信封；值序列化后若包含大量引号/反斜杠，外层字符串最坏可膨胀约 2 倍。因此 JSON 请求体硬上限设为 **4 MiB（4,194,304 字节）**，正好覆盖 2 MiB 值的转义最坏情况加少量信封字段；不采用无限放大。
- 示例估算：一条 2000 个中文字符的采访消息 UTF-8 约 6 KB，2 MiB 单值约可容纳 300 余条此类消息或数十个会话摘要。

## 3. 统一上限表

| 边界 | 上限 | 说明 |
|---|---|---|
| 单个家庭数据值（`value` 的 `JSON.stringify` 结果） | **2 MiB**（2,097,152 字节，UTF-8） | 业务层校验，按字节而非字符；超限 413 `value-too-large` |
| JSON 请求体（解压后） | **4 MiB**（4,194,304 字节） | `express.json({ limit: 4194304, strict: true, inflate: true })`；超限 413 `payload-too-large` |
| 表单 `application/x-www-form-urlencoded` 请求体 | **64 KiB**（65,536 字节） | `express.urlencoded({ extended: true, limit: 65536 })` |
| 家庭数据键 `key` | **64 字符** | 超限 400 `数据键无效` |
| 媒体上传（multipart） | 不受 JSON 上限影响 | 沿用 `MAX_FILE_SIZE`（默认 100 MB）与既有上传链限制，不属于本契约 |
| 请求频率限制 | 不变 | 登录失败限流、AI 采访每用户每分钟 30 次等保持原样 |

## 4. 强制层次

1. **解析层（`server/src/app.js`）**：`express.json` 按解压后字节数限制 4 MiB；`express.urlencoded` 限制 64 KiB。错误分类：
   - 超限：`413 { success:false, reason:'payload-too-large', message:'请求体过大：JSON 请求体不能超过 4MB' }`（同时保留 `error` 字段兼容旧调用方）。
   - 畸形 JSON：`400 { success:false, reason:'invalid-json' }`。
   - 不支持的字符集：`415 { success:false, reason:'unsupported-charset' }`。
   - 不支持的压缩编码：`415 { success:false, reason:'unsupported-content-encoding' }`。
2. **Content-Type 边界（`server/src/routes/data.js`）**：`PUT /api/data/:key` 必须为 `application/json`（可带 `; charset=utf-8`），否则 `415 { success:false, reason:'unsupported-media-type' }`，在进入业务逻辑之前返回，不会把错误 Content-Type 当作空对象或解析结果写入。
3. **业务层（`server/src/services/familyData.js`）**：`Buffer.byteLength(JSON.stringify(value)) > 2 MiB` 时返回 `413 { success:false, reason:'value-too-large', limitBytes:2097152, actualBytes }`；校验在家庭归属（409）之后、版本检查与任何 SQL 写入之前执行，冲突/超限均不落库、不触发写盘。
4. **客户端预检（`client/src/utils/storage.js`、`client/src/utils/api.js`）**：上传前用 `familyValueByteLength`（`TextEncoder` UTF-8）预检，超过 2 MiB 直接返回失败 `payload-too-large`，不发起网络请求；本地缓存仍保留用户数据，由界面提示处理。客户端常量与服务端保持一致（有测试守护）。

## 5. 压缩请求

- 允许 `Content-Encoding: gzip`、`deflate`（以及无编码 `identity`），由 Express/body-parser 流式解压，`limit` 作用于**解压后的字节流**；raw-body 在累计达到上限时立即中止并 413，不会先把整包解压到内存再判断，因此高压缩比「炸弹」不能绕过上限。
- 解压后超过 4 MiB：413 `payload-too-large`；解压后少于 4 MiB 但值超过 2 MiB：进入业务层后 413 `value-too-large`；两种都不得修改数据库。
- 其他编码（如 `br`、自定义压缩）：当前 body-parser 1.20 不接受，统一 415 `unsupported-content-encoding`，不写入；声明 gzip/deflate 但数据损坏：400/415 解析失败，不写入。

## 6. 与旧行为差异

- 过去：100 KB 以上合法请求在解析层即被拒绝（永远到不了 2 MB 业务上限）；同时 2 MB 校验对中文等多字节字符按字符数放行，实际可写入接近 6 MB 的 UTF-8 数据。
- 现在：JSON 请求体 4 MiB 以内容器的 2 MiB UTF-8 值；100 KB–2 MiB 的合法数据可正常写入；非 ASCII 值按真实字节受 2 MiB 限制；表单请求体明确限制为 64 KiB。
- 未改变：认证/会话/家庭隔离/媒体权限/频率限制；所有写入仍需 `Authorization`/`X-Auth-Token` 与 `expectedFamilyId`、`baseVersion` 一致性校验；媒体上传上限独立。

## 7. 验证

- `server/tests/api-body-limits-r35.test.mjs`（真实 HTTP + 真实 sql.js）：正常大小、接近 2 MiB 恰好通过、超 1 字节 413 且版本/值不变、多字节超限 413、超过 4 MiB 解析层 413、错误 Content-Type 415、畸形 JSON 400、gzip/deflate/br 解压后超限 413、压缩炸弹不落库、未知编码 415、客户端/服务端/文档常量一致。
- 既有回归：`tests/boundary.test.mjs`、`server/tests/family-data.test.mjs`、`server/tests/auth-security-regression-r34.test.mjs` 等保持通过。
