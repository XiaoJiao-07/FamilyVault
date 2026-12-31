# W13.1 真实业务接入前可靠性补强报告（简明）

## 0. 阶段与交付标识

| 项 | 值 |
| --- | --- |
| 阶段 | W13.1 真实业务接入前可靠性补强 |
| PR | #28（Draft，继续沿用） |
| 分支 | `feat/w13-real-business-foundation` |
| 设计基线 | `3ca686258cbea4647f883fe8e9b936399166e085`（PR #27 head） |
| 上一 HEAD | `3c4b8358eba83c0aac190522edc4f96d950ee9c6` |
| 代码/测试提交 | `ef5424cf4b2eb539b375af33276a0da7215f13fd` |
| 报告/说明提交 | 见 PR #28 最新 head 与评论 |
| 纪律 | 未修改 Muse 页面/组件/样式/`store.js`/`data.js`/`client/`；未改 `main`；未合并/部署；未触碰真实家庭数据（全部临时/内存测试库） |

---

## 1. 实际整改项

### 1.1 异步家庭数据隔离（`yingqin-app/src/services/realApi.js`）

**问题**：W13 仅有 `familyEpoch` 清缓存，旧家庭在途请求若在切换后返回，仍可能把旧数据写回新状态。

**整改**：请求在发起时记录作用域快照，响应到达后先核对再写缓存，不再仅依赖清空缓存。

| 机制 | 说明 |
| --- | --- |
| 作用域快照 | 会话级 `{token, sessionEpoch}`；上下文级 `{token, sessionEpoch, scopeEpoch, familyEpoch, aliasEpoch}` |
| 失效触发 | 登录/注册/退出/401/`clearSession`：递增 `sessionEpoch` 并清空；家庭切换/归档恢复/确认或解除关联：递增 `scopeEpoch`（切换/恢复同时 `familyEpoch++`）；个人称呼变更：递增 `aliasEpoch` 并使称谓/称呼在途请求失效 |
| 过期处理 | 响应解析前、解析后各核对一次；过期响应抛出 `RealApiError(code='stale-scope', status=0, retryable=true)`（`isStaleScopeError()` 可判定），不写缓存、不触发 401 清理、不回调 `onUnauthorized` |
| 主动取消 | 支持 `AbortController` 时对作用域内旧请求调用 `abort()`；环境不支持时由过期校验兜底拒绝 |
| 快速切换 | `switchFamily/restoreFamilyArchive` 仅绑定会话作用域（不被旧上下文重置误取消），用 `switchSeq` 保证交错返回时只有最后一次切换生效 |
| 登录竞态 | `authAttempt` 保证并发登录/退出期间旧登录响应不覆盖新会话 |
| bootstrap | 任一子请求在途中失效即整体失败；已返回的旧子结果在切换时被清除，不残留半套数据 |
| 覆盖资源 | 当前用户（`/auth/me`、`restoreSession`）、身份、当前家庭、家庭成员、家庭人物（列表/详情）、亲属关系、动态称谓（单/批量）、个人称呼（列表/增改删）、确认/解除关联、家庭切换/归档恢复 |

说明：`getCurrentUser`、`getFamilyPerson`、`getKinshipTerm` 原无缓存，也纳入作用域校验；个人称呼变更只失效称谓/称呼相关在途请求，不清空身份/人物/关系缓存。

### 1.2 账户与人物绑定可靠性（`repository.js` / `migration.js` / `service.js` / `schema.js`）

| 场景 | 行为 |
| --- | --- |
| 本人确认关联 | 新建 `confirmed`（`created:true`）；不存在代他人确认入口 |
| 同账号重复绑定同人物 | 幂等返回 `alreadyConfirmed:true`，不产生重复行 |
| 同账号已关联其他人物 | `409 link-conflict` + `existingPersonId`，不静默换绑 |
| 已被其他账号 `confirmed` 的人物 | `409 person-already-linked`（不返回对方账号信息） |
| 存在其他账号 `unconfirmed` 旧数据关联 | `409 person-claim-pending`，不允许抢占；本人可确认升级 |
| 数据库兜底 | 新增部分唯一索引 `idx_person_links_one_confirmed ON person_account_links(family_id, person_id) WHERE link_status='confirmed'`；并发确认时输家返回 `409 person-already-linked` |
| 解除关联 | 仅删除当前账号在当前家庭的关联；人物与其他家庭不受影响；解除后该人物可被重新认领 |
| 跨家庭 | 人物查询/确认按 `family_id` 隔离，跨家庭返回 `404 person-not-found`；同一账号在不同家庭关联表级独立（多家庭兼容基础已测） |
| 未确认旧数据 | `identity.pendingLink` 含 `requiresConfirmation:true`、`claimable`；不作为观察者（`viewer_unlinked`） |
| 已故人物 | `is_deceased=1` 不可认领：`409 person-not-claimable`；旧迁移不为已故人物创建账号关联并写审计 `legacy_link_skipped / person_deceased` |
| 关联 ≠ 家庭权限 | 确认关联只写 `person_account_links`：不改变 `family_memberships.role` / `users.role`；owner 专属接口（改名、重置邀请码）仍 403；他人个人称呼不可见、不影响本人称谓 |
| 旧测试调整 | W13 家庭切换用例原「切换后重新确认妹妹」因妹妹已被其他账号确认，按新规则改为确认叔叔并验证其称谓（`侄子`/`哥哥`） |

**设计建议（记录，不擅自实施）**：家庭管理员审批代绑/代领与申诉流程；管理员释放他人 `unconfirmed` 旧关联的受审计接口；人物 `claim_policy`（可认领/需审批/禁止认领）字段与操作审计；管理员查看/纠错权限需独立授权模型，不与人物关联混用。

### 1.3 多家庭技术准备（仅方案，**未改变现有数据库约束**）

现状：`family_memberships.user_id UNIQUE` 限制同一账号同时只有一个活跃家庭；W13.1 保持不动。

**兼容方案（建议后续 Schema v6，小步实施）**：
1. 重建 `family_memberships`：新表去掉 `UNIQUE(user_id)`，改为 `UNIQUE(family_id, user_id)`，保留 `role/joined_at` 等列；复制旧数据。
2. 新增 `user_active_family(user_id PK, family_id, updated_at)`，复合外键指向 `family_memberships(family_id, user_id)`；旧数据每个账号写入其原家庭为活跃家庭。
3. 服务端解析：`family.js` / `yingqin.js` / `data.js` 等把「按 user_id 取唯一 membership」改为「按 user_id 取 active family + 对应 membership」；JWT 不携带 familyId，无需换令牌。
4. 关联/称呼/关系已带 `family_id`：`person_account_links` 的 `UNIQUE(family_id,user_id)`、`UNIQUE(family_id,person_id,user_id)` 已支持各家庭独立人物关联；`personal_aliases`、`person_relationships` 同样按家庭隔离。
5. 家庭切换：加入/切换仅更新 `user_active_family`，不再归档旧 membership；保留旧归档逻辑用于单家庭回退场景。
6. 缓存隔离：沿用 W13.1 的 `sessionEpoch/scopeEpoch/familyEpoch` 机制，切换活跃家庭后清空并拒绝过期响应。
7. 迁移与回滚：迁移前备份数据库；先迁移数据再切换读路径；回滚可保留旧结构备份表按账号仅恢复其活跃家庭（或回退 resolver 特性开关）；`family_memberships` 重建需在事务内完成并校验行数一致。

### 1.4 真实业务可调用接口清单与示例

**接口与错误状态**

| 能力 | 接口 | 成功 | 主要错误 |
| --- | --- | --- | --- |
| 登录 | `POST /api/auth/login` | `{success,token,user}` | 400 参数、401 凭证、429 限制 |
| 注册 | `POST /api/auth/register` | `{success,token,user,family}` | 400/409 重名、403 邀请码 |
| 退出登录 | `POST /api/auth/logout` | `{success,revoked}` | 401 已失效 |
| 会话恢复/当前用户 | `GET /api/auth/me` | `{success,user}` | 401 `session-revoked`/`unauthorized` |
| 当前身份摘要 | `GET /api/yingqin/identity` | `{success,data:{account,family,viewerPersonId,link,pendingLink}}` | 401、409 `family-required` |
| 当前家庭/成员列表 | `GET /api/family` | `{success,data:{id,name,role,members:[...]}}` | 401、404 无家庭 |
| 家庭人物资料 | `GET /api/yingqin/persons`、`GET /api/yingqin/persons/:id` | `{success,data}` | 401、400、404 `person-not-found` |
| 人物身份关联 | `POST /api/yingqin/person-links/confirm`、`DELETE /api/yingqin/person-links` | 200 | 400；404 `person-not-found`；409 `link-conflict` / `person-already-linked` / `person-claim-pending` / `person-not-claimable`；503 `persistence-failed` |
| 亲属关系 | `GET /api/yingqin/relationships` | `{success,data:[...]}` | 401、409 |
| 动态称谓 | `GET /api/yingqin/kinship/term?targetPersonId&locale`、`GET /api/yingqin/kinship/terms?locale` | `{success,data}` | 400；404 `person-not-found`；403 `viewer-identity-unverified` / `viewer-identity-mismatch` |
| 个人称呼 | `GET/PUT/DELETE /api/yingqin/aliases[/:personId]` | `{success,data}` | 400 `empty-alias`/`alias-too-long`/`invalid-alias`；404；409；503 |

**前端直接调用示例（`yingqin-app/src/services/realApi.js`）**

```js
import { createRealApiAdapter, RealApiError, isStaleScopeError } from '@/services/realApi.js'
const api = createRealApiAdapter({ baseUrl: '' }) // 令牌独立存 sessionStorage，不触碰体验模式数据

// 会话恢复（页面刷新后）
const { authenticated } = await api.restoreSession()
if (!authenticated) await api.login({ username, password })
// 登录后/切换家庭后统一刷新
const ctx = await api.bootstrap({ locale: 'zh-CN' }) // identity/family/members/persons/relationships/terms/aliases
// 确认「我是哪位家人」→ 称谓立即按新观察者计算
await api.confirmPersonLink(personId)
const term = await api.getKinshipTerm(targetPersonId, { locale: 'zh-CN' }) // displayName 可直接展示
// 个人称呼
await api.setPersonalAlias(targetPersonId, '老爸')
// 家庭切换
await api.switchFamily({ code, confirmArchive: true })
await api.bootstrap()

try {
  await api.listFamilyPersons()
} catch (e) {
  if (isStaleScopeError(e)) return // 旧请求已过期，忽略并重新 bootstrap
  if (e instanceof RealApiError) {
    if (e.status === 401) { /* 已清理令牌，引导重新登录 */ }
    else if (e.code === 'person-already-linked' || e.code === 'person-claim-pending') { /* 提示不可认领 */ }
    else if (e.code === 'persistence-failed' && e.retryable) { /* 提示重试 */ }
  }
}
```

**与 M12 Mock 接口兼容映射（不修改现有 UI/`store.js`/`data.js`）**：`loginDemo()` → `login/register/restoreSession`；`store.members` → `getCurrentFamily().members` + `listFamilyPersons()`；人物 `relation` 展示字段 → `getKinshipTerms().terms[].displayName`（保留 `relationCode` 为稳定编码）；`setAlias` 类操作 → `setPersonalAlias/removePersonalAlias` 后重新读取称谓；家庭切换 → `switchFamily/restoreFamilyArchive` 后必须 `bootstrap()`；时光胶囊/故事等仍为 Mock 的模块不在本阶段接入，体验模式继续走 `createYingqinGateway({source:'mock', mockAdapter})`。

---

## 2. 测试及构建结果

| 验证 | 命令 | 结果 |
| --- | --- | --- |
| 根目录全量测试 | `npm test` | **77/77 通过**（原 70 项无回归 + W13.1 新增 7 项 `tests/w13-1-person-links.test.mjs`） |
| 前端单测 | `cd yingqin-app && npx vitest run` | **65/65 通过**（原 55 项无回归 + 新增 10 项：`w13-real-api-scope.test.mjs` 9 项 + `w13-real-api.test.mjs` 会话恢复 1 项） |
| 前端构建 | `cd yingqin-app && npm run build` | **成功**（仅既有 chunk/动态导入提示） |
| 证据 | `w13-evidence/w131-npm-test.log`、`w131-yingqin-vitest.log`、`w131-yingqin-build.log` | 已归档 |

**新增覆盖**：家庭切换后身份/家庭/成员/人物/关系/称谓/称呼/单人物/单称谓/当前用户旧响应全部过期且不写缓存；bootstrap 中途失效；旧家庭与中间家庭交错返回；快速连续切换与切换请求交错返回；退出登录/重新登录/旧 401 不清新会话；`clearSession`；解除/确认关联；个人称呼修改细粒度失效；并发登录与退出竞态；本人确认、被他人认领、重复绑定、解除释放、并发确认（含数据库唯一索引兜底）、跨家庭隔离、未确认旧数据、已故人物、迁移跳过已故旧关联、多家庭表级独立、人物关联与家庭权限分离。

---

## 3. 未解决问题与接入建议

**未解决/后续**
1. 多家庭（1.3）仅为方案，尚未建 Schema v6 与 resolver 改造；当前仍受 `family_memberships.user_id UNIQUE` 限制（切换通过归档恢复）。
2. 已部署过的 W13 早期 v5 测试库不会自动补建 `idx_person_links_one_confirmed`（新建/重新迁移的库包含；应用层查询已兜底），上线前需在迁移流程补建或重建。
3. 家庭切换请求并发时服务端仍按到达顺序执行，「最后一次切换生效」为客户端状态一致性保证；M13 界面应在切换期间禁用重复提交。
4. 管理员审批/代领、管理员释放他人待确认旧关联、`claim_policy` 等重大业务规则未实施（已记录设计建议）。
5. 时光胶囊服务端能力、M12 AI 采访真实化（可靠性机制迁移）仍沿用 W13 报告第 6/7 节结论，本阶段未改动。
6. 并发确认依赖单进程同步执行 + 唯一索引；若未来多进程/多实例部署，需依赖数据库唯一约束并将冲突重试映射为 409（当前已具备索引兜底）。

**M13 接入建议**
- 页面只调用 `realApi.js`；所有 `switchFamily/restoreFamilyArchive/confirmPersonLink/unlinkPerson` 成功后必须重新 `bootstrap()`，不要沿用旧 `store` 数据。
- 捕获 `isStaleScopeError` 时静默丢弃并重新 `bootstrap()`；401 统一引导重新登录；409 按 `reason` 展示明确提示（`person-already-linked`/`person-claim-pending`/`person-not-claimable`/`link-conflict`）。
- 切换家庭/确认关联/保存称呼期间禁用对应按钮以避免重复提交；确认关联入口需区分 `pendingLink.claimable === false` 的不可认领提示。
- 体验模式继续使用现有 Mock store，经 `createYingqinGateway({source:'mock', mockAdapter})` 包装，不混用数据源。

---

## 4. 变更文件清单（相对 W13 提交 `3c4b835`）

**修改**：`yingqin-app/src/services/realApi.js`、`server/src/services/kinship/repository.js`、`server/src/services/kinship/service.js`、`server/src/services/kinship/migration.js`、`server/src/models/schema.js`、`tests/w13-yingqin-api.test.mjs`、`yingqin-app/tests/w13-real-api.test.mjs`、`docs/SCHEMA.md`、`package.json`

**新增**：`tests/w13-1-person-links.test.mjs`、`yingqin-app/tests/w13-real-api-scope.test.mjs`、`w13-evidence/w131-*.log`、本报告

**未修改**：Muse 页面/组件/样式/路由/`store.js`/`data.js`、`client/`、`main`、真实家庭数据。
