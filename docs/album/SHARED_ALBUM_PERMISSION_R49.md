# 家庭共享相册权限模型（R49）

> 实现位置：`server/src/services/albums.js`（`resolveMembership`、`isOwner`、`assertAlbumManager` 及各服务函数）
> 相关文档：[架构设计](./SHARED_ALBUM_ARCHITECTURE_R49.md) · [后端接口](./SHARED_ALBUM_API_R49.md) · [测试报告](./SHARED_ALBUM_TEST_REPORT_R49.md)

---

## 1. 角色体系：不扩大、不新增

| 来源 | 取值 | R49 处理 |
| --- | --- | --- |
| `family_memberships.role` | `'owner'` | 家庭拥有者（owner） |
| `family_memberships.role` | `'member'` 及任何其他值 | 一律按普通成员处理 |
| `users.role` | `'user'` / `'admin'` 等 | **不参与相册权限判定**；`users.role` 是历史账号标记，不等于家庭角色 |

- R49 **不新增** `admin`、`editor`、`viewer` 等家庭级角色，不修改 `family_memberships` 表结构。
- 判定逻辑只有一句：`role === 'owner'` → owner；否则 → 普通成员（`resolveMembership` 中 `row.role === 'owner' ? 'owner' : 'member'`）。
- owner 的转移由既有 `familyJoin.js` 在成员离开/切换家庭时处理；相册层只读取当前时刻的 membership，不缓存、不推断。

---

## 2. 身份与家庭作用域解析

每次 `/api/albums` 请求：

1. `createAuthGuard` 校验登录态与会话有效性，得到 `req.user.sub`（用户 ID）与 `req.user.sid`（会话 ID）。
2. 服务层 `resolveMembership(db, userId)` 查询 `SELECT user_id, family_id, role FROM family_memberships WHERE user_id = ?`：
   - 查不到或无有效 `family_id` → 403 `family-membership-required`（登录用户但未归属任何家庭）。
   - 得到 `{ userId, familyId, role }`，后续所有查询都以该 `familyId` 为作用域。
3. `expectedFamilyId`（若请求携带）必须与 `membership.familyId` 一致，否则 409 `family-scope-mismatch`；该参数只做一致性校验，**绝不用于选择/覆盖家庭**。
4. 客户端提交的 `familyId`、`createdBy`、`uploadedBy`、`role` 全部忽略，不作为任何写入或查询依据。

**即时失效**：由于每次请求实时查 `family_memberships`，成员被移出家庭、主动退出或切换到新家庭后，旧家庭相册的所有接口在下一次请求即按新家庭作用域查询（旧相册返回 404），无需等待 Token 过期、无缓存窗口。

---

## 3. 权限矩阵

图例：✅ 允许；❌ 拒绝（403）；🔍 仅限自己创建/贡献的资源，否则 403；🚫 404（资源不在当前家庭作用域，响应与不存在一致）。

| 操作 | 接口 | owner | 普通成员（自己的相册/照片） | 普通成员（他人的相册/照片） | 非家庭成员 | 未登录 |
| --- | --- | --- | --- | --- | --- | --- |
| 查看相册列表 | `GET /api/albums` | ✅ | ✅ | ✅ | 🚫（列表只含自己家庭） | 401 |
| 查看相册详情 | `GET /api/albums/:id` | ✅ | ✅ | ✅ | 🚫 404 | 401 |
| 创建相册 | `POST /api/albums` | ✅ | ✅ | — | 🚫 403 无家庭 | 401 |
| 修改相册名称/描述 | `PATCH /api/albums/:id` | ✅ | ✅ | ❌ 403 `album-manage-forbidden` | 🚫 404 | 401 |
| 删除相册（软删除） | `DELETE /api/albums/:id` | ✅ | ❌ 403 `album-delete-forbidden` | ❌ 403 | 🚫 404 | 401 |
| 恢复相册 | `POST /api/albums/:id/restore` | ✅ | ❌ 403 `album-restore-forbidden` | ❌ 403 | 🚫 404 | 401 |
| 查看相册照片 | `GET /api/albums/:id/photos` | ✅ | ✅ | ✅ | 🚫 404 | 401 |
| 添加照片（关联同家庭图片） | `POST /api/albums/:id/photos` | ✅ | ✅ | ✅ | 🚫 404（相册跨家庭）/ 404 媒体 | 401 |
| 从相册移除照片 | `DELETE /api/albums/:id/photos/:itemId` | ✅（任意照片） | ✅（仅自己贡献） | ❌ 403 `album-item-forbidden` | 🚫 404 | 401 |
| 恢复被移除照片 | `POST /api/albums/:id/photos/:itemId/restore` | ✅（任意照片） | ✅（仅自己贡献） | ❌ 403 `album-item-forbidden` | 🚫 404 | 401 |
| 设置/清空封面 | `PATCH /api/albums/:id/cover` | ✅ | ✅ | ❌ 403 `album-manage-forbidden` | 🚫 404 | 401 |
| 查看回收站 | `GET /api/albums/trash` | ✅（全部已删除相册/照片） | 🔍（仅自己创建/贡献） | — | 🚫 仅自己家庭 | 401 |

说明：

- 「自己的相册」指 `family_albums.created_by = 当前用户`；「自己贡献的照片」指 `family_album_items.uploaded_by = 当前用户`。
- 普通成员可在**任何本家庭相册**中添加照片（相册是家庭共享空间，成员可向他人创建的相册贡献照片）；但相册的改名、封面、删除由相册创建者与 owner 管理。
- 普通成员不能删除/恢复整个相册，从制度上避免「先删相册再绕过照片管理权限」。
- owner 可以移除/恢复任何成员贡献的照片、修改任何相册、删除/恢复相册。

---

## 4. 权限判定顺序与不泄露原则

各接口统一遵循「先鉴权 → 再解析家庭 → 再校验参数 → 再定位作用域内资源 → 再判定角色 → 最后执行」：

1. **认证**：`createAuthGuard`（401，由中间件在路由前完成）。
2. **成员身份**：`resolveMembership`（无家庭 → 403 `family-membership-required`）。
3. **作用域声明一致性**：`expectedFamilyId`（409）。
4. **参数格式**：ID / 分页 / 字段（400）。
5. **作用域内定位**：所有查询强制 `WHERE family_id = ?`；不存在与跨家庭一律返回 404，响应体完全一致（`album-not-found` / `album-item-not-found` / `media-not-found`）。
6. **角色判定**：仅在资源已确认属于当前家庭后判定 403（`album-manage-forbidden`、`album-delete-forbidden`、`album-restore-forbidden`、`album-item-forbidden`）。
7. **状态判定**：已删除/未删除冲突（409 `album-deleted` 走 404、`album-not-deleted`、`album-item-not-deleted`）。
8. **乐观锁**：`baseVersion`（409 `version-conflict` / `missing-base-version`，400 `invalid-base-version`）。
9. **持久化**：`runPersistedMutation`（失败 503 并回滚）。

> 顺序细节：`restoreAlbumPersisted` 先按当前家庭定位相册（跨家庭即 404），再判定 owner（同家庭普通成员 403），因此切换家庭后的原 owner 对旧相册得到 404，而非暴露「该相册存在但你不是 owner」。`deleteAlbumPersisted` 同样先定位后判角色。

**不泄露存在性**：

- 跨家庭访问相册详情、照片列表、修改、删除、恢复、封面、回收站结果，全部与本家庭内不存在的 ID 返回相同状态码与相同响应体（B12/B15 对 `deepEqual` 断言）。
- 跨家庭 `mediaId` 添加照片/设封面同样 404 `media-not-found` / `album-item-not-found`，不泄露该媒体是否存在。
- 试图用别的家庭媒体 ID 作为封面，错误信息不区分「媒体不存在」与「媒体属于其他家庭」。

---

## 5. 与既有系统的关系

| 既有机制 | 相册层如何遵守 |
| --- | --- |
| Token / Cookie / CSRF | 全部接口复用 `createAuthGuard`；未改动鉴权逻辑与 CSRF 校验 |
| 会话撤销 | 媒体签名绑定 `sid` 与 `userId`；会话撤销后签名 URL 随 `authorizeMediaAccess` 失效，相册响应中不返回长期有效的媒体链接 |
| 家庭切换归档 | 相册数据不迁移、不复制；切换后旧家庭相册对新家庭不可见，原家庭成员仍可正常使用 |
| 隔离阻断（客户端） | 隔离未完成时 `apiRequest` 阻断 `/data`、`/upload` 与新增的 `/albums`，防止绕过隔离门禁访问相册 |
| users.role = admin | 不参与相册判定；不提供任何「跨家庭管理相册」的旁路 |

---

## 6. 权限相关测试证据

| 测试 | 覆盖点 |
| --- | --- |
| B11 | 未登录访问 12 个接口全部 401 |
| B12 | 非家庭成员跨家庭访问统一 404 且与不存在资源响应一致 |
| B13/B14 | 不同家庭相册列表、照片列表完全隔离 |
| B15 | 跨家庭 PATCH/DELETE/恢复相册均 404 |
| B16/B17 | 跨家庭媒体关联、跨家庭封面均 404 且不写入 |
| B18 | 普通成员不得移除他人贡献照片；owner 可移除 |
| B19/B20 | 成员切换家庭后立即 404；列表不返回旧家庭相册 |
| B21 | 普通成员不得删除/恢复相册；不得修改他人相册；可修改自己创建的相册 |
| C32 | 恢复相册时重新校验 membership 与 owner 角色（切换家庭后 404） |
| C33 | 回收站可见范围：owner 全部 / 普通成员仅自己创建或贡献 |
| R49-S7 | 服务层权限：普通成员改他人相册 403、删除/恢复 403、跨家庭 404 |
