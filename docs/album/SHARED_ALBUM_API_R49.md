# 家庭共享相册后端接口说明（R49）

> 基础路径：`/api/albums`
> 实现：`server/src/routes/albums.js`（路由） + `server/src/services/albums.js`（服务）
> 客户端封装：`client/src/services/albums.js`（`albumsApi`） · 类型：`client/src/types/album.d.ts`
> 相关文档：[架构设计](./SHARED_ALBUM_ARCHITECTURE_R49.md) · [数据库设计](./SHARED_ALBUM_DATABASE_R49.md) · [权限模型](./SHARED_ALBUM_PERMISSION_R49.md)

---

## 1. 通用约定

### 1.1 鉴权与传输

- 全部 12 个接口都经 `createAuthGuard(resolveDb, { transport })` 登录鉴权，复用现有 Bearer / Cookie（`both`）模式。
- Cookie 认证下的 `POST` / `PATCH` / `DELETE` 仍强制 Origin 白名单 + `X-CSRF-Token` 双提交校验（既有机制，相册层未放宽）。
- 未登录、Token 失效、会话被撤销、缺少 CSRF：一律 401（由鉴权中间件返回，不进入业务服务）。
- 客户端封装 `albumsApi` 复用 `client/src/utils/api.js` 的 `apiRequest` 实例，自动携带凭据与 CSRF，并受隔离阻断门禁约束（隔离阻断期间 `/albums` 同样被阻断）。

### 1.2 请求与响应格式

- 请求体：`Content-Type: application/json`；路由层将非对象请求体归一为 `{}`，不因 `null`/数组导致 500。
- 成功响应统一：`{ success: true, data: ..., ...附加字段 }`，HTTP 200（本阶段不使用 201）。
- 失败响应统一：`{ success: false, reason: '<错误码>', message: '<中文说明>', ...上下文 }`。
- 所有错误均**不区分**「资源不存在」与「资源属于其他家庭」：统一返回相同的 404 响应体，防止存在性探测。
- 响应中的媒体一律给出短时签名 URL（`/api/upload/<filename>?f=&u=&sid=&e=&s=`，默认 TTL 1 小时，绑定家庭/用户/会话），**绝不返回服务器物理路径**；未签名访问媒体仍被 403 拒绝。
- 未捕获异常：记录 `album route error:` 日志并返回 500 `{ success:false, reason:'internal-error', message:'操作失败，请稍后重试' }`，不泄露堆栈与内部细节。

### 1.3 参数约定

| 参数 | 位置 | 规则 |
| --- | --- | --- |
| `albumId` / `itemId` | 路径 | 严格正整数（不接受 `0`、负值、小数、`01`、非数字），非法 400 |
| `page` | query/body | 默认 1；仅正整数且 ≤ 100000 |
| `pageSize` | query/body | 默认 20；仅正整数且 ≤ 100；超上限 400（不静默截断） |
| `sort` | query | 白名单：`captured_desc`（默认）/`captured_asc`/`added_desc`/`added_asc`；其他值 400 |
| `name` | body | 字符串，`trim` 后 1–60 字符，禁止控制字符（`\u0000-\u001f\u007f`）；空/超长/非字符串 400 |
| `description` | body | 字符串或 `null`，`trim` 后 ≤ 500 字符；空串归一为 `null`；非字符串或含 `\0` 400 |
| `mediaId` | body | 正整数；封面接口额外允许 `null` 表示清空 |
| `capturedAt` | body | ISO 时间字符串，合法范围 1900-01-01T00:00:00Z ～ 当前时间 + 24h，归一化为 ISO UTC；非法 400 |
| `baseVersion` | body | 正整数；`PATCH /:albumId` 与 `PATCH /:albumId/cover` 必填 |
| `expectedFamilyId` | body/query（可选） | 可选一致性校验：若提供且与当前登录用户所属家庭不一致 → 409 `family-scope-mismatch` |

> 客户端提交的 `familyId`、`createdBy`、`uploadedBy`、`role` 等字段**一律被忽略**，服务端从当前会话用户与 `family_memberships` 实时确定（见 A1b 测试）。

### 1.4 错误码总表

| HTTP | reason | 场景 |
| --- | --- | --- |
| 400 | `invalid-album-id` | `albumId` 非严格正整数 |
| 400 | `invalid-item-id` | `itemId` 非严格正整数 |
| 400 | `invalid-media-id` | `mediaId` 非法 / 封面接口缺少 `mediaId` |
| 400 | `invalid-album-name` | 名称空、超 60 字符、含控制字符、非字符串 |
| 400 | `invalid-album-description` | 描述非字符串/含 `\0`/超 500 字符 |
| 400 | `invalid-captured-at` | 拍摄时间无法解析或超出允许范围 |
| 400 | `invalid-pagination` | `page`/`pageSize` 非法或超上限 |
| 400 | `invalid-sort` | 排序不在白名单 |
| 400 | `invalid-base-version` | `baseVersion` 非正整数字面值 |
| 400 | `empty-update` | PATCH 未提供 `name` 与 `description` |
| 400 | `media-not-image` | 目标媒体 `kind` 不是 `image` |
| 403 | `family-membership-required` | 登录账号当前无家庭归属 |
| 403 | `album-manage-forbidden` | 普通成员修改他人创建的相册 |
| 403 | `album-delete-forbidden` | 普通成员删除相册 |
| 403 | `album-restore-forbidden` | 普通成员恢复相册 |
| 403 | `album-item-forbidden` | 普通成员移除/恢复他人贡献的照片 |
| 404 | `album-not-found` | 相册不存在或属于其他家庭（响应一致） |
| 404 | `album-deleted` | 相册已软删除（详情/照片列表等） |
| 404 | `album-item-not-found` | 相册项不存在/不属于该相册/已被移除或删除 |
| 404 | `media-not-found` | 媒体不存在或属于其他家庭 |
| 409 | `family-scope-mismatch` | `expectedFamilyId` 与当前家庭不一致 |
| 409 | `version-conflict` | `baseVersion` 落后，附带 `conflict:true`、`currentVersion`、`updatedAt` |
| 409 | `missing-base-version` | 必填 `baseVersion` 缺失，附带 `conflict:true`、`currentVersion` |
| 409 | `album-item-duplicate` | 照片已在本相册中（未移除），附带 `itemId`、`albumId`、`mediaId` |
| 409 | `album-not-deleted` | 恢复一个未删除的相册 |
| 409 | `album-item-not-deleted` | 恢复一个未移除的照片 |
| 503 | `persistence-failed` | 落盘失败，附带 `retryable`、`restored`、`degraded`；内存状态已回滚 |
| 500 | `internal-error` | 未预期异常（日志记录，响应脱敏） |
| 401 | （鉴权中间件既有错误体） | 未登录/会话失效/CSRF 失败 |

---

## 2. 接口清单（12 个）

| # | 方法与路径 | 说明 | 权限 |
| --- | --- | --- | --- |
| 1 | `GET /api/albums` | 当前家庭相册列表（分页） | 任意家庭成员 |
| 2 | `POST /api/albums` | 创建相册 | 任意家庭成员 |
| 3 | `GET /api/albums/:albumId` | 相册详情 | 任意家庭成员 |
| 4 | `PATCH /api/albums/:albumId` | 修改名称/描述 | 相册创建者或 owner |
| 5 | `DELETE /api/albums/:albumId` | 软删除相册 | 仅 owner |
| 6 | `POST /api/albums/:albumId/restore` | 恢复已删除相册 | 仅 owner（且仍属该家庭） |
| 7 | `GET /api/albums/:albumId/photos` | 相册照片列表（分页+排序） | 任意家庭成员 |
| 8 | `POST /api/albums/:albumId/photos` | 添加同家庭图片到相册 | 任意家庭成员 |
| 9 | `DELETE /api/albums/:albumId/photos/:itemId` | 移除相册照片（软删除） | owner 或该照片贡献者 |
| 10 | `POST /api/albums/:albumId/photos/:itemId/restore` | 恢复相册照片 | owner 或该照片贡献者 |
| 11 | `PATCH /api/albums/:albumId/cover` | 设置/清空封面 | 相册创建者或 owner |
| 12 | `GET /api/albums/trash` | 回收站（已删除相册 + 已移除照片） | 任意家庭成员（范围受限） |

> 路由注册顺序中 `/trash` 位于 `/:albumId` 之前，避免被参数路由吞掉。

---

## 3. 接口明细

### 3.1 `GET /api/albums`

请求：`GET /api/albums?page=1&pageSize=20[&expectedFamilyId=1]`

```json
{
  "success": true,
  "data": [
    {
      "id": 1,
      "familyId": 1,
      "name": "2026 春节",
      "description": "全家团圆",
      "cover": {
        "mediaId": 10,
        "filename": "a1b2.png",
        "mimeType": "image/png",
        "size": 70,
        "sha256": "431ced69…",
        "url": "/api/upload/a1b2.png?f=1&u=1&sid=…&e=…&s=…"
      },
      "createdBy": { "id": 1, "username": "ownerA", "displayName": "ownerA" },
      "createdAt": "2026-12-29T10:00:00.000Z",
      "updatedAt": "2026-12-29T10:00:00.000Z",
      "deletedAt": null,
      "version": 1,
      "itemCount": 1
    }
  ],
  "familyId": 1,
  "pagination": { "page": 1, "pageSize": 20, "total": 1 }
}
```

- 只返回当前家庭且 `deleted_at IS NULL` 的相册；按 `updated_at DESC, id DESC` 排序。
- `cover` 为 `null` 表示未设置封面；`itemCount` 只统计未移除项。

### 3.2 `POST /api/albums`

请求：`{ "name": "2026 春节", "description": "全家团圆", "expectedFamilyId": 1 }`（后两项可选）

响应：`{ "success": true, "data": <Album> }`，新相册 `version = 1`、`cover = null`、`itemCount = 0`。
`createdBy.id` 恒为当前登录用户；客户端伪造的 `createdBy`/`familyId`/`role`/`uploadedBy` 被忽略。

### 3.3 `GET /api/albums/:albumId`

响应：`{ "success": true, "data": <Album>, "familyId": 1 }`。
- 不存在或跨家庭：404 `album-not-found`（两者响应体一致）。
- 已软删除：404 `album-deleted`。

### 3.4 `PATCH /api/albums/:albumId`

请求：`{ "name": "新名称", "description": "新描述", "baseVersion": 2 }`
- `name` / `description` 至少提供一个，否则 400 `empty-update`。
- `baseVersion` 必填且必须等于当前 `version`；缺失 409 `missing-base-version`，落后 409 `version-conflict`（带 `conflict:true`、`currentVersion`、`updatedAt`）。
- 权限：owner 或相册创建者；其他成员 403 `album-manage-forbidden`。
- 成功：`{ success:true, data:<Album> }`，`version` 递增 1。

### 3.5 `DELETE /api/albums/:albumId`

请求体可选：`{ "baseVersion": 3 }`（提供则校验）。
- 权限：仅 owner；普通成员 403 `album-delete-forbidden`（防止通过删除相册绕过照片管理权限）。
- 软删除相册：写入 `deleted_at/deleted_by`、`version+1`；**不删除相册项，不删除 `media_files` 记录与物理文件**。
- 成功：`{ success:true, data:<Album> }`（`deletedAt` 非空）。

### 3.6 `POST /api/albums/:albumId/restore`

- 仅 owner；且必须仍是该相册所属家庭的 owner（用户切换家庭或成员退出后立即失效）。
- 处理顺序：在当前家庭作用域内定位相册（不存在/跨家庭 → 404 `album-not-found`）→ 角色校验（403 `album-restore-forbidden`）→ 状态校验（未删除 → 409 `album-not-deleted`）。
- 成功：清除 `deleted_at/deleted_by`、`version+1`；相册项与封面关联保持删除前状态。

### 3.7 `GET /api/albums/:albumId/photos`

请求：`GET /api/albums/:albumId/photos?page=1&pageSize=20&sort=captured_desc`

```json
{
  "success": true,
  "data": [
    {
      "id": 5,
      "familyId": 1,
      "albumId": 1,
      "mediaId": 10,
      "capturedAt": "2025-10-01T08:30:00.000Z",
      "addedAt": "2026-12-29T10:05:00.000Z",
      "sortOrder": 0,
      "deletedAt": null,
      "version": 1,
      "uploadedBy": { "id": 2, "username": "memberA1", "displayName": "memberA1" },
      "media": {
        "id": 10,
        "filename": "a1b2.png",
        "originalName": "photo.png",
        "mimeType": "image/png",
        "size": 68,
        "sha256": "431ced69…",
        "kind": "image",
        "createdAt": "2026-12-29T10:05:00.000Z",
        "url": "/api/upload/a1b2.png?f=1&u=1&sid=…&e=…&s=…"
      }
    }
  ],
  "familyId": 1,
  "albumId": 1,
  "sort": "captured_desc",
  "pagination": { "page": 1, "pageSize": 20, "total": 1 }
}
```

- 仅返回未移除项；默认 `captured_desc`（`captured_at DESC, id DESC`，`captured_at` 为空的项排序稳定仍由 `id` 决定）。
- 跨家庭/不存在相册：404 `album-not-found`；已删除相册：404 `album-deleted`。

### 3.8 `POST /api/albums/:albumId/photos`

请求：`{ "mediaId": 10, "capturedAt": "2025-10-01T08:30:00Z" }`（`capturedAt` 可选）

处理规则：
1. 相册必须属于当前家庭且未删除；跨家庭/不存在 404。
2. `mediaId` 必须指向同家庭、`kind='image'` 的 `media_files` 记录；跨家庭/不存在 404 `media-not-found`，非图片 400 `media-not-image`。
3. 若 `(album_id, media_id)` 已有未移除记录 → 409 `album-item-duplicate`（附带 `itemId`、`albumId`、`mediaId`）。
4. 若该组合仅有已移除记录 → **复用原记录恢复**：清空 `deleted_at/deleted_by`、`uploaded_by` 更新为当前用户、`version+1`，响应附 `restored: true`。
5. 否则插入新记录（`version=1`），响应 `restored: false`；同时相册 `version+1`、`updated_at` 更新。
6. 仅建关联，不复制或移动物理文件；上传失败/未上传的图片无法关联。

成功响应：`{ success:true, data:<AlbumItem>, restored:false }`。

### 3.9 `DELETE /api/albums/:albumId/photos/:itemId`

请求体可选：`{ "baseVersion": 2 }`。
- 权限：owner 可移除任何人的贡献；普通成员只能移除自己贡献的照片（`uploaded_by = 当前用户`），否则 403 `album-item-forbidden`。
- 软删除相册项；若该照片正是当前封面，**同一次写入内清空 `family_albums.cover_media_id` 并递增相册 `version`**。
- 不删除 `media_files` 记录与物理文件；同一媒体在其他相册中的关联不受影响。
- 成功：`{ success:true, data:<AlbumItem> }`（`deletedAt` 非空）。

### 3.10 `POST /api/albums/:albumId/photos/:itemId/restore`

- 权限：owner 或该照片贡献者；其他成员 403 `album-item-forbidden`。
- 照片未移除：409 `album-item-not-deleted`；不存在/跨家庭/相册不匹配：404 `album-item-not-found`。
- 成功：清除 `deleted_at/deleted_by`、`version+1`，相册 `version+1`。
- 被恢复的照片不会自动重新成为封面（保持封面为空），需显式调用封面接口。

### 3.11 `PATCH /api/albums/:albumId/cover`

请求：`{ "mediaId": 10, "baseVersion": 3 }`（清空封面：`{ "mediaId": null, "baseVersion": 3 }`）
- 权限：owner 或相册创建者。
- `baseVersion` 必填；冲突/缺失规则同 3.4。
- `mediaId` 必须引用**本相册中未被移除**的照片（`family_album_items` 存在且 `deleted_at IS NULL`），否则 404 `album-item-not-found`；跨家庭媒体同样 404。
- 成功：`{ success:true, data:<Album> }`，`cover` 为对应媒体信息或 `null`。

### 3.12 `GET /api/albums/trash`

请求：`GET /api/albums/trash?page=1&pageSize=20`

```json
{
  "success": true,
  "data": { "albums": [ /* Album，deletedAt 非空 */ ], "items": [ /* AlbumItem，deletedAt 非空 */ ] },
  "familyId": 1,
  "pagination": { "page": 1, "pageSize": 20, "albumTotal": 1, "itemTotal": 2 }
}
```

- 范围：owner 可见当前家庭全部已删除相册与已移除照片；普通成员仅可见「自己创建的已删除相册」与「自己贡献的被移除照片」。
- 已删除相册内部的照片不会自动出现在 `items` 中（避免与相册级回收站重复）；它们随相册恢复一并还原。
- 跨家庭不可见：仅查询当前家庭 `family_id`。

---

## 4. 权限与隔离要点（摘要）

- 家庭归属与角色在**每次请求**从 `family_memberships` 实时解析；JWT 只用于身份（`sub`、`sid`），不携带家庭角色。
- 跨家庭访问统一 404，响应体与不存在资源逐字段一致（测试 B12 断言）。
- 普通成员可创建相册；可修改/管理**自己创建**的相册；可上传并移除**自己贡献**的照片；不可删除/恢复相册；不可移除他人照片；不可把他人照片设为封面（因封面仅限本相册未移除照片，且设置封面要求相册管理者）。
- 成员退出/切换家庭后，旧家庭的相册访问在下一次请求即 404（依赖实时 membership 解析，无缓存）。
- 详细矩阵与规则推导见 [权限模型](./SHARED_ALBUM_PERMISSION_R49.md)。

---

## 5. 客户端封装对照

`client/src/services/albums.js` 导出 `albumsApi`（默认导出同名对象），与接口一一对应：

| 方法 | 接口 |
| --- | --- |
| `listAlbums({page,pageSize})` | `GET /albums` |
| `createAlbum({name,description,expectedFamilyId})` | `POST /albums` |
| `getAlbum(albumId)` | `GET /albums/:albumId` |
| `updateAlbum(albumId,{name,description,baseVersion})` | `PATCH /albums/:albumId` |
| `deleteAlbum(albumId,{baseVersion})` | `DELETE /albums/:albumId` |
| `restoreAlbum(albumId)` | `POST /albums/:albumId/restore` |
| `listAlbumPhotos(albumId,{page,pageSize,sort})` | `GET /albums/:albumId/photos` |
| `addAlbumPhoto(albumId,{mediaId,capturedAt})` | `POST /albums/:albumId/photos` |
| `removeAlbumPhoto(albumId,itemId,{baseVersion})` | `DELETE /albums/:albumId/photos/:itemId` |
| `restoreAlbumPhoto(albumId,itemId)` | `POST /albums/:albumId/photos/:itemId/restore` |
| `setAlbumCover(albumId,{mediaId,baseVersion})` | `PATCH /albums/:albumId/cover` |
| `getAlbumTrash({page,pageSize})` | `GET /albums/trash` |

所有方法返回 Axios Promise（`response.data` 为上述响应体）；错误由 axios `error.response.data` 携带统一错误体，建议按 `reason` 分支处理 `version-conflict`（刷新后重试）与 `persistence-failed`（提示稍后重试）。

---

## 6. 兼容性与后续演进

- 本阶段接口均为新增，不修改任何既有接口的请求/响应结构；`/api/albums` 独立挂载。
- 后续若新增「永久删除 / 批量导入 / 分享链接」等能力，必须另行评审并保持本阶段错误体、分页与权限语义兼容。
- 客户端 `services/albums.js` 与 `types/album.d.ts` 为后续正式 UI 的唯一数据入口，正式页面不得绕过该封装直接拼接 `/api/albums` 请求。
