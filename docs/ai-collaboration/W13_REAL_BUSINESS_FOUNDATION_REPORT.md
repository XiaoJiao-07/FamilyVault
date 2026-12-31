# W13｜映亲 Yingqin 真实业务接入基础建设报告

## 0. 阶段与交付标识（报告必备字段）

| 字段 | 值 |
| --- | --- |
| 阶段编号 | **W13**（真实业务接入基础建设） |
| 仓库 | `XiaoJiao-07/FamilyVault` |
| 当前分支 | `feat/w13-real-business-foundation` |
| 设计基线 | `3ca686258cbea4647f883fe8e9b936399166e085`（`muse/m12-complete-app`，PR #27 当前 head） |
| 代码提交 SHA | `b835579f77c9cebd89702bd6a2be7b31a0088fe4`（`feat(w13): real business foundation - kinship model, dynamic relation service, migration v5 and real data adapter`） |
| 最新 head 说明 | 本报告、测试日志证据（`docs/ai-collaboration/W13_REAL_BUSINESS_FOUNDATION_REPORT.md`、`w13-evidence/`）作为代码提交之后的独立提交归档；最新 head 以 PR #28 页面当前 head 为准 |
| PR 编号 | **#28**（Draft，base `muse/m12-complete-app`，未合并 main、未部署） |
| 遗留/未解决 | 见第 9 节「剩余技术问题」；其中 M12 页面尚未接入真实业务适配（待 Muse M13）、时光胶囊真实服务接口缺失、AI 采访新版页面仍为本地模拟为三项主要遗留 |

> 纪律核对：未修改 `main`、未合并、未正式部署；未修改真实家庭数据库（全部验证使用独立临时目录 + 内存/临时 SQLite）；未重新设计 UI、未修改 Muse 的 `yingqin-app` 页面/CSS/组件/布局/`store.js`/`data.js`；仅新增独立服务模块、测试文件与独立适配模块 `yingqin-app/src/services/realApi.js`。

---

## 1. 交付摘要

1. **身份与亲属关系模型（Schema v5）**：新增 `persons`、`person_account_links`、`person_relationships`、`personal_aliases`、`kinship_migration_audit` 五张表；Account（`users`）、Family（`families`）、FamilyMembership（`family_memberships`）、Person、PersonAccountLink、Relationship、PersonalAlias 职责分离；支持无账号人物、已故人物、同一账号在不同家庭各自独立身份；**未经本人确认绝不自动绑定账号与人物**。
2. **动态亲属称谓独立服务**：`server/src/services/kinship/`（字典 / 推理引擎 / 仓储 / 业务服务 / 迁移）与 `/api/yingqin` 接口；输出稳定 `relationCode`、`displayName`、`relationshipPath`、`customAlias`、`resolutionStatus`，支持 zh/en 独立字典与 locale 回退，覆盖核心与扩展亲属、堂表、姻亲；信息不足返回中性称谓/人物姓名；多最短路径冲突返回 `ambiguous`；环路/脏边不崩溃。
3. **个人称呼**：不同账号对同一人物设置私人称呼，互不影响；优先级 **个人称呼 → 系统计算称谓 → 人物姓名**；只影响当前用户；底层 `relationCode` / `computedDisplayName` / 关系路径不被篡改。
4. **数据迁移与兼容**：Schema v5 迁移只读扫描旧 `family_data` 的 `family_members` / `family_relationships` 派生新表；旧表与旧 `family_data` 行原样保留；旧账号仅生成 `unconfirmed` 关联；幂等；未知关系/缺失端点/非法 JSON 写审计；迁移失败整体 `ROLLBACK`；`rollbackKinshipMigration()` 可回滚到 v4。
5. **前端独立适配接口**：`yingqin-app/src/services/realApi.js`，覆盖登录认证、注册、当前用户、当前家庭、家庭成员、人物资料、亲属关系、动态称谓、个人称呼、人物关联确认、家庭切换/归档恢复后清缓存与刷新；真实/体验数据源显式隔离。
6. **时光胶囊 / AI 采访技术评估**：输出接口缺口与整改方案、现有服务与新版页面的映射及可靠性机制清单（本轮不改写胶囊模块、不改采访 UI）。
7. **测试与构建**：根 `npm test` **70/70 通过**（原有 37 项无回归 + 新增 W13 33 项）；`yingqin-app` vitest **55/55 通过**（原有 44 项无回归 + 新增 11 项）；`yingqin-app` 生产构建成功。

---

## 2. 真实业务接入清单（现状映射）

状态说明：**已有真实**＝服务端已有稳定真实实现可直接复用；**可复用逻辑**＝旧 `client` 已有但需迁移；**需新增适配**＝本轮新增服务/接口或适配模块；**仅 Mock**＝仅前端体验数据；**缺口**＝尚无真实实现。

| 业务域 | 旧 client / 服务端现状 | W13 结论与落点 | 状态 |
| --- | --- | --- | --- |
| 登录认证 | `/api/auth/login`（bcrypt、JWT HS256 + `auth_sessions` 实时撤销、bearer/cookie/both）；旧 `client` 登录页与 token 管理 | 直接复用；适配接口 `realApi.login()`、`logout()`、`getCurrentUser()`（`/api/auth/me`） | 已有真实 |
| 注册 | `/api/auth/register`（邀请码校验、用户名/昵称/密码边界、建家庭）；旧 `client` 注册页 | 直接复用；`realApi.register()` | 已有真实 |
| 当前用户信息 | `/api/auth/me`（`user + familyId + familyRole`）；W13 `/api/yingqin/identity`（账号 + 家庭 + 人物关联状态） | `realApi.getCurrentUser()` / `getIdentity()`；观察者人物只来自服务端已确认关联 | 已有真实 + 需新增适配 |
| 当前家庭空间 | `/api/family` GET（家庭名、邀请码、成员与角色）；`family_memberships` 单活跃 membership | `realApi.getCurrentFamily()`；家庭归属仅从服务端会话解析 | 已有真实 |
| 家庭成员列表 | `/api/family` → `data.members`（账号成员）；`/api/yingqin/persons`（家庭人物档案） | 账号成员与人物档案分离；`realApi.listFamilyMembers()` / `listFamilyPersons()` | 已有真实 + 需新增适配 |
| 家庭人物资料 | 旧 `client` 图谱数据存 `family_data`（`family_members` 节点 JSON），旧 `/api/graph` 已 410；M12 `people` 页面为 Mock `members m1..m9` | W13 新增 `persons` 表 + 迁移派生 + `GET /api/yingqin/persons`、`/persons/:id`；`realApi.getFamilyPerson()`；**人物新增/编辑写接口尚未开放路由**（服务层 `createPerson` 已有，供迁移与测试） | 需新增适配（读）/ 缺口（写） |
| 亲属关系读取 | 旧 `client` 图谱边 `family_data.family_relationships`（`source/target/label`），旧 `/api/graph` 410；M12 `lib/relations.js` 仅 `父母/配偶/子女/兄弟姐妹` 4 类本地关系 | W13 `person_relationships`（`parent/adoptive_parent/step_parent/spouse/sibling`）+ 只读迁移 + `GET /api/yingqin/relationships`；`realApi.listRelationships()`；**关系写接口待后续开放**（服务层 `addRelationship` 已有） | 需新增适配（读）/ 缺口（写） |
| 动态称谓获取 | 旧 `client` 仅存 `relation` 文本；M12 `members` 为静态 `relation/gen`，无动态计算 | W13 核心：`GET /api/yingqin/kinship/term`、`/kinship/terms`；`realApi.getKinshipTerm()` / `getKinshipTerms()`；M12 页面尚未接入（待 Muse M13） | 需新增适配（已完成服务端与适配模块） |
| 个人称呼修改 | 旧数据无个人称呼字段；M12 无 | W13 `personal_aliases` + `GET/PUT/DELETE /api/yingqin/aliases`；`realApi.listPersonalAliases()` / `setPersonalAlias()` / `removePersonalAlias()` | 需新增适配（已完成） |
| 账号-人物确认关联 | 旧数据仅可能显式带 `userId`；M12 无关联模型 | W13 `person_account_links` + `POST /person-links/confirm`、`DELETE /person-links`；旧数据仅 `unconfirmed`；`realApi.confirmPersonLink()` / `unlinkPerson()` | 需新增适配（已完成） |
| 家庭切换与数据清理 | `/api/family/join`（归档旧 membership、单事务、可恢复）、`/api/family/archives`、`POST /archives/:id/restore`；旧 `client/storage.js` 有 `switchFamily` 上传屏障/归档隔离 | 直接复用服务端；`realApi.switchFamily()` / `restoreFamilyArchive()` / `listFamilyArchives()` 成功后清空全部家庭作用域缓存并递增 `familyEpoch`，配套 `bootstrap()` 重新拉取 | 已有真实 + 需新增适配（已完成） |
| 家庭相册 / 媒体上传 | `/api/albums`、`/api/upload/*`（家庭隔离、签名 URL 访问、媒体完整性 sha256）；旧 `client` 已有真实调用 | 可复用，不在 W13 改动范围；M12 `photos/albums` 仍为 Mock 素材，后续 M13 映射 | 已有真实（待接入）/ 仅 Mock 展示 |
| 家庭故事 / 家庭档案 / 传家宝 / 记忆地图 / 纪念日 / 时间轴 | 服务端仅提供通用 `family_data` 键值与 `/api/data` 版本冲突保护；旧 `client` 以 `family_data` 键保存；M12 全为 Mock 种子 | 现有真实能力=通用家庭键值存储（含版本冲突 409、家庭作用域）；**缺少独立领域表与细粒度权限**；本轮不新增领域模型，避免越界重写 | 已有通用真实 / 仅 Mock 页面 / 缺口（领域化） |
| 时光胶囊 | 旧表 `time_capsules` 仍在 Schema；旧 `/api/capsule` 全路径 410；M12 `capsules` 为 Mock `{sealed,openDate,body}`，仅前端隐藏正文 | 无新真实接口；见第 6 节缺口与整改方案（本轮不大规模重写） | 缺口 / 仅 Mock |
| AI 采访 | 服务端 `/api/interview/ai-status`、`/opening`、`/turn`（真实/演示回退、输入清洗、30 次/分钟限流）；`/api/upload/audio`（真实转写）；旧 `client/src/pages/InterviewPage.vue` 完整可靠性机制；M12 `InterviewView` 全部本地模拟 | 服务端能力可复用；旧 `client` 可靠性机制需完整保留并迁移；M12 页面接口映射与保护方案见第 7 节；本轮不改采访 UI 与旧机制 | 已有真实（服务端/旧版）/ 仅 Mock（M12 页面） |
| 家庭隔离与安全 | 全部现有路由 `authRequired` + `withFamily`/membership；W13 `/api/yingqin` 同策略 | 跨家庭人物一律 404；`viewerPersonId` 不一致/未确认 403；`link-conflict` 409；持久化失败 503 `persistence-failed` 并回滚；`familyId` 不采信请求参数 | 已有真实 + 需新增适配（已完成） |

---

## 3. 动态亲属称谓实现

### 3.1 模块结构

| 文件 | 职责 |
| --- | --- |
| `server/src/services/kinship/dictionary.js` | 稳定 `relationCode` 与 zh/en 两套独立显示字典（`DICTIONARY_VERSION = 'w13-kinship-v1'`）；`normalizeLocale()`（`zh*`/空→`zh-CN`，`en*`→`en`，其它回退 `zh-CN` 且 `fallback:true`）；`NEUTRAL_RELATION_CODES`；`RESOLUTION_STATUS`；`DISPLAY_SOURCE` |
| `server/src/services/kinship/graph.js` | 纯函数推理：`buildKinshipGraph`、`findShortestPaths`（BFS 分层枚举最短简单路径，`MAX_PATH_DEPTH=5`、`maxPaths=24`、`frontier≤400`）、`classifyTokens`、`computeRelation`、`parseBirthDate`、`compareBirthOrder` |
| `server/src/services/kinship/repository.js` | 参数化 SQL 数据访问：人物/关系/关联/私人称呼/审计；`confirmPersonLink`（一人一人物、冲突 409、unconfirmed 升级）；`createPerson`/`addRelationship`（供迁移/测试/后续路由复用） |
| `server/src/services/kinship/service.js` | 业务边界：`resolveKinshipTerm`、`resolveKinshipTerms`、`setPersonalAlias`、`removePersonalAlias`、`listPersonalAliases`、`confirmSelfPersonLink`、`unlinkSelfPerson`、`getIdentityState`、`validateAlias`（trim/禁控制字符/≤24 码点） |
| `server/src/services/kinship/migration.js` | v5 旧图谱只读迁移、标签映射、审计、`rollbackKinshipMigration` |
| `server/src/routes/yingqin.js` | `/api/yingqin` 接口层：鉴权、membership 解析、family 作用域、持久化边界封装、错误语义 |
| `server/src/models/schema.js` / `database.js` | `KINSHIP_SCHEMA_SQL`、`CURRENT_SCHEMA_VERSION=5`、v5 迁移、v5 必需列完整性校验 |
| `server/src/app.js` | 挂载 `/api/yingqin` |

### 3.2 接口与安全边界

- 全部接口要求登录（`createAuthGuard`，bearer 通过 `Authorization: Bearer` 或 `X-Auth-Token`）+ 当前有效家庭 membership（无家庭 409 `family-required`）。
- `familyId` 只取 `family_memberships WHERE user_id = ?`，**不信任请求体/查询参数中的 familyId**。
- `GET /api/yingqin/kinship/term?targetPersonId=&locale=&viewerPersonId=`
  - 观察者人物 = 当前账号在当前家庭 `person_account_links.link_status='confirmed'` 的人物；无确认关联时 `resolutionStatus: 'viewer_unlinked'`、`viewerPersonId: null`、`relationCode: null`。
  - 客户端可显式传 `viewerPersonId`，但仅做一致性核对：未确认 → 403 `viewer-identity-unverified`；不一致 → 403 `viewer-identity-mismatch`；非法 → 400 `invalid-viewer-person`。
  - 目标不属于当前家庭 → 404 `person-not-found`（不泄露跨家庭存在性）。
- 响应字段（`data`）：`familyId, viewerPersonId, targetPersonId, targetName, locale, lang, localeFallback, dictionaryVersion, relationCode, displayName, computedDisplayName, customAlias, relationshipPath, resolutionStatus, displaySource, candidates`（`ambiguous` 时附 `candidatePaths`）。
- 写操作（`PUT/DELETE /aliases`、`POST /person-links/confirm`、`DELETE /person-links`）全部经 `runPersistedMutation`：校验失败不落盘；落盘失败回滚内存并返回 503 `persistence-failed` + `retryable: restored && !degraded`。
- 其他接口：`GET /identity`、`GET /persons`、`GET /persons/:id`、`GET /relationships`、`GET /kinship/terms?locale=`（批量）、`GET /aliases`（仅本人）。

### 3.3 稳定 `relationCode` 覆盖范围

- **直系**：`self`、`father`、`mother`、`parent_neutral`、`son`、`daughter`、`child_neutral`、`husband`、`wife`、`spouse_neutral`。
- **兄弟姐妹（按出生日期比较）**：`older_brother`、`older_sister`、`younger_brother`、`younger_sister`、`sibling_neutral`；同父/同母派生 sibling 边，不区分全/半同胞。
- **祖辈 / 孙辈**：`paternal_grandfather/grandmother`（爷爷/奶奶）、`maternal_grandfather/grandmother`（外公/外婆）；`paternal_grandson/granddaughter`（孙/孙女）、`maternal_grandson/granddaughter`（外孙/外孙女）；`grandparent_neutral`、`grandchild_neutral`。
- **父系/母系旁系**：`uncle_paternal_elder`（伯伯）、`uncle_paternal_younger`（叔叔）、`aunt_paternal`（姑姑）、`uncle_maternal`（舅舅）、`aunt_maternal`（姨妈）；`brother_son/daughter`（侄/侄女）、`sister_son/daughter`（外甥/外甥女）；中性 `father_sibling_neutral`、`mother_sibling_neutral`、`nephew_neutral`。
- **堂表（3 步路径）**：`cousin_paternal_{older|younger}_{male|female}`（堂哥/堂弟/堂姐/堂妹）、`cousin_maternal_{older|younger}_{male|female}`（表哥/表弟/表姐/表妹）；年龄未知/性别未知 → `cousin_paternal_neutral` / `cousin_maternal_neutral`。
- **姻亲**：`father_in_law`/`mother_in_law`（岳父/岳母）、`husband_father`/`husband_mother`（公公/婆婆）；`son_wife`（儿媳）、`daughter_husband`（女婿）；`older_brother_wife`（嫂子）、`younger_brother_wife`（弟媳）、`older_sister_husband`（姐夫）、`younger_sister_husband`（妹夫）；`husband_{older|younger}_{brother|sister}`（大伯子/小叔子/大姑子/小姑子）、`wife_{older|younger}_{brother|sister}`（大舅子/小舅子/大姨子/小姨子）；中性 `spouse_father_neutral`、`spouse_mother_neutral`、`child_spouse_neutral`、`sibling_spouse_neutral`、`spouse_sibling_neutral`。
- **继亲 / 收养**：一步精确 `stepfather/stepmother`、`adoptive_father/adoptive_mother`；性别未知降级 `step_parent_neutral`/`adoptive_parent_neutral`；子女方向 `stepchild_neutral`/`adoptive_child_neutral`；**多步含继亲/收养边 → 中性 `relative_neutral`（亲属）**，不编造延伸称谓。
- 超出范围（≥4 步、曾祖辈、无法归类）→ `relative_neutral`；无路径 → `unresolved`。

### 3.4 推理与降级规则

1. **绝不推断**：性别仅接受显式 `male/female`（旧值 `男/女/m/f` 归一化），否则 `null`；出生日期仅接受 `YYYY/YYYY-MM/YYYY-MM-DD`，无法解析视为未知；年龄比较同年同月精度不足返回 `unknown`、完整相同日期返回 `same`（均按未知处理）。
2. **最短路径**：仅取最短简单路径（路径内 `visited` 防环，最大深度 5）；多条最短路径给出不同明确称谓 → `resolutionStatus='ambiguous'`、`relationCode=null`、`candidates` + `candidatePaths`，不强行挑选。
3. **状态语义**：`resolved`（明确）/`neutral`（中性降级）/`ambiguous`（冲突）/`unresolved`（无路径）/`viewer_unlinked`（当前账号未确认关联人物）。
4. **展示优先级**：`displayName = customAlias || computedDisplayName || targetName`；`displaySource = custom_alias | computed | person_name`；`computedAlias` 为空字符串（未设置）。
5. **不篡改历史内容**：个人称呼仅存 `personal_aliases`，不修改故事正文/原声/历史记录；`relationCode` 与 `relationshipPath` 始终按关系图计算，不随称呼变化。

### 3.5 示例响应（真实 HTTP 测试实测）

本人视角查看父亲：

```json
{
  "success": true,
  "data": {
    "familyId": 1,
    "viewerPersonId": 1,
    "targetPersonId": 2,
    "targetName": "陈建国",
    "locale": "zh-CN",
    "lang": "zh",
    "localeFallback": false,
    "dictionaryVersion": "w13-kinship-v1",
    "relationCode": "father",
    "displayName": "父亲",
    "computedDisplayName": "父亲",
    "customAlias": null,
    "resolutionStatus": "resolved",
    "displaySource": "computed",
    "candidates": [],
    "relationshipPath": [
      { "fromPersonId": 1, "toPersonId": 2, "fromName": "陈小军", "toName": "陈建国", "relation": "parent", "kind": "biological" }
    ]
  }
}
```

设置个人称呼 `老爸` 后：`displayName: "老爸"`、`customAlias: "老爸"`、`displaySource: "custom_alias"`、`computedDisplayName` 仍为 `"父亲"`、`relationCode` 仍为 `"father"`；其他账号同一目标仍为 `"父亲"`。

---

## 4. 数据结构与迁移方案

### 4.1 新增表（Schema v5，`docs/SCHEMA.md` 已同步）

| 表 | 关键字段与约束 |
| --- | --- |
| `persons` | `id, family_id, display_name NOT NULL, gender CHECK(NULL\|'male'\|'female'), birth_date, death_date, is_deceased DEFAULT 0, hometown, occupation, bio, avatar, legacy_member_id, created_at, updated_at`；`UNIQUE(family_id, legacy_member_id)`、`UNIQUE(id, family_id)`；FK `family_id → families` |
| `person_account_links` | `family_id, person_id, user_id, link_status DEFAULT 'unconfirmed' CHECK(unconfirmed\|confirmed), source DEFAULT 'manual', linked_by, created_at, linked_at, updated_at`；`UNIQUE(family_id, person_id, user_id)`、`UNIQUE(family_id, user_id)`；复合 FK `(person_id, family_id) → persons(id, family_id) ON DELETE CASCADE`；FK `user_id/linked_by → users` |
| `person_relationships` | `family_id, from_person_id, to_person_id, relation_type CHECK(parent\|adoptive_parent\|step_parent\|spouse\|sibling), status DEFAULT 'confirmed' CHECK(confirmed\|pending), source, created_at, updated_at`；`UNIQUE(family_id, from_person_id, to_person_id, relation_type)`；`CHECK(from <> to)`；复合 FK→persons |
| `personal_aliases` | `family_id, owner_user_id, target_person_id, alias NOT NULL, locale, created_at, updated_at`；`UNIQUE(family_id, owner_user_id, target_person_id)`；复合 FK target→persons |
| `kinship_migration_audit` | `id, family_id, action, detail, created_at` |

索引：`idx_persons_family`、`idx_person_links_person`、`idx_person_links_user`、`idx_person_rels_family`、`idx_personal_aliases_owner`、`idx_kinship_migration_audit_family`。

模型边界：
- **Account（`users`）**：登录凭据与 `display_name` 账号昵称；不存亲属称谓。
- **Family（`families`）** 与 **FamilyMembership（`family_memberships`）**：既有权限/成员资格模型不变。
- **Person**：家庭人物档案（姓名、性别、出生/去世日期、是否已故），允许无账号、已故；同一账号在不同家庭可分别关联不同人物且互不影响。
- **PersonAccountLink**：`unconfirmed`（迁移遗留/待本人确认）与 `confirmed`（本人确认后生效）；同一家庭一个账号最多关联一个人物；换绑需先解除，冲突返回 409 `link-conflict`。
- **Relationship**：`parent/adoptive_parent/step_parent` 的 `from` 是父母、`to` 是子女（与旧 `GraphPage.vue` 家谱树 `父子/父女/母子/母女` 方向一致）；`spouse`/`sibling` 对称但仍存一行；共享父母的子女自动派生 sibling 边。
- **PersonalAlias**：按 `(family_id, owner_user_id, target_person_id)` 唯一，仅 owner 可见。

### 4.2 旧库字段检查与映射

| 旧数据 | 新模型 | 规则 |
| --- | --- | --- |
| `family_data` 键 `family_members`（JSON 数组节点 `{id,name,gender,birthYear,deathYear,hometown,occupation,bio,avatar,...}`） | `persons` | `legacy_member_id = String(node.id)`（缺失则生成确定性 `legacy-*`）；`gender` 只按显式 `男/女/male/female/m/f` 归一化，空/`未知` → NULL；`birthYear`/`birthDate`/`birth` 规范为 `YYYY`/`YYYY-MM`/`YYYY-MM-DD`；`deathYear`/`isDeceased`/`deceased`/`kind='deceased'`/`role='已故'` → `is_deceased=1`；姓名缺失节点跳过并审计 `invalid_member_skipped` |
| 旧节点显式 `userId`/`user_id`/`accountId`/`account_id` | `person_account_links` | 仅当用户存在且该家庭该账号尚无关联时创建 `link_status='unconfirmed', source='legacy_migration'`，`linked_at=NULL`；**不自动 confirmed**；不存在账号/已有冲突写 `legacy_link_skipped` 审计 |
| `family_data` 键 `family_relationships`（边 `{source,target,label}`，label 含 `父子/父女/母子/母女/夫妻/丈夫/妻子/兄弟/姐妹/养父/养母/收养/继父/继母/...`） | `person_relationships` | 通过 `legacy_member_id` 映射到 person id；标签映射：`父子/父女/母子/母女/父母/亲子/parent → parent`；`夫妻/配偶/spouse/husband/wife → spouse`；`兄弟/姐妹/sibling/brother/sister → sibling`；`养父/养母/收养/adoptive_parent/adopted_child/adoptive_child → adoptive_parent`；`继父/继母/继亲/step_parent/stepfather/stepmother → step_parent`；未知标签跳过并审计 `legacy_relationship_unknown_type`；缺失端点/自环跳过并审计 `legacy_relationship_missing_endpoint`；`source='legacy_migration'` |
| 旧 `family_data` 其它键（`stories`、`time_capsules`、`heirlooms` 等） | 不动 | 保持原样；本迁移不读写 |
| 旧独立表 `family_members` / `family_relationships` / `time_capsules` 等 | 不动 | 不 UPDATE / DELETE / ALTER |

### 4.3 迁移流程、幂等、失败回滚与可回滚

- **版本机制**：`CURRENT_SCHEMA_VERSION = 5`；`PRAGMA user_version` 记录版本；`applySchema()` 在单一 `BEGIN IMMEDIATE … COMMIT` 事务内执行建表 + 迁移（version > fromVersion 才执行）+ 记录 `schema_migrations` + 更新版本号；数据库版本高于代码支持版本时拒绝降级启动。
- **幂等**：`persons(family_id, legacy_member_id)` 与 `person_relationships(...)` 唯一键 + 关联存在性检查保证重复迁移不产生重复数据；`migrateLegacyKinshipData()` 返回统计 `{familiesScanned, personsCreated, personsSkippedExisting, invalidMembers, unconfirmedLinksCreated, linksSkipped, relationshipsCreated, relationshipsSkipped, unknownRelationTypes, invalidJsonKeys}`。
- **审计**：每家庭写 `family_migrated` 统计；跳过/异常写 `invalid_member_skipped`、`invalid_json_family_members`、`invalid_json_family_relationships`、`legacy_link_skipped`、`legacy_link_unconfirmed`、`legacy_relationship_unknown_type`、`legacy_relationship_missing_endpoint`，供人工确认。
- **失败回滚（已测试）**：注入迁移中途抛错 → `applySchema()` 捕获并 `ROLLBACK`，`user_version` 保持 4、无 v5 表/数据残留、旧 `family_data` 不变；故障解除后可重新升级成功。
- **可回滚（已测试）**：`rollbackKinshipMigration(database)` 仅 `DROP` 五张 v5 表、删除 `schema_migrations` v5 记录、`PRAGMA user_version = 4`，返回 `{ok, fromVersion:5, toVersion:4, legacyTablesTouched:false}`；旧表/旧 `family_data` 原样保留；回滚后可重新迁移。注意：回滚会丢弃 v5 新表内的个人称呼/已确认关联/审计，生产操作前必须先备份数据库文件，仅允许在停写窗口执行。
- **兼容边界**：旧 `client` 不读取新表，旧页面与 `/api/data` 不受影响；新接口只读新表与当前 family 作用域；`family_data` 中旧图谱键继续可读，新页面可并行运行。

---

## 5. 前端适配接口（独立模块）

文件：`yingqin-app/src/services/realApi.js`（新增，**未修改任何现有页面、组件、样式、`store.js`、`data.js`**）。测试：`yingqin-app/tests/w13-real-api.test.mjs`（11 项通过）。

### 5.1 方法与接口映射

| 方法 | 对应服务端 | 说明 |
| --- | --- | --- |
| `login({username,password})` | `POST /api/auth/login` | 成功保存令牌并重置家庭缓存，返回 `{token,user,family,familyId,familyRole}` |
| `register({username,displayName,password,invitationCode})` | `POST /api/auth/register` | 成功保存令牌并缓存新建家庭 |
| `logout()` | `POST /api/auth/logout` | 无论服务端成功与否均清理令牌与缓存 |
| `getCurrentUser()` | `GET /api/auth/me` | 当前账号信息 |
| `getIdentity()` | `GET /api/yingqin/identity` | 账号 + 家庭 + 已确认/待确认人物关联（带缓存） |
| `getCurrentFamily()` / `listFamilyMembers()` | `GET /api/family` | 当前家庭空间与账号成员列表（带缓存） |
| `listFamilyPersons()` / `getFamilyPerson(id)` | `GET /api/yingqin/persons`、`/persons/:id` | 人物档案（含 `linkedAccounts`、直接关系边） |
| `listRelationships()` | `GET /api/yingqin/relationships` | 当前家庭全部关系边 |
| `getKinshipTerm(targetPersonId,{locale})` | `GET /api/yingqin/kinship/term` | **不传 `viewerPersonId`**，观察者由服务端会话解析 |
| `getKinshipTerms({locale,force})` | `GET /api/yingqin/kinship/terms` | 批量称谓；缓存键 `${familyEpoch}:${locale}` |
| `listPersonalAliases()` / `setPersonalAlias(id,alias,{locale})` / `removePersonalAlias(id)` | `GET/PUT/DELETE /api/yingqin/aliases` | 变更后自动失效称谓与称呼列表缓存 |
| `confirmPersonLink(id)` / `unlinkPerson()` | `POST /api/yingqin/person-links/confirm`、`DELETE /api/yingqin/person-links` | 变更后清空身份/人物/关系/称谓/称呼缓存 |
| `switchFamily({code,confirmArchive=true})` | `POST /api/family/join` | 成功后清空全部家庭作用域缓存并 `familyEpoch++`；409 `confirmation-required` 时不清缓存 |
| `restoreFamilyArchive(id,{confirmArchive})` / `listFamilyArchives()` | `POST /api/family/archives/:id/restore`、`GET /api/family/archives` | 恢复后同样清理缓存并递增 `familyEpoch` |
| `bootstrap({locale})` | 并行调用 identity/family/persons/relationships/terms/aliases | 登录后 / 家庭切换后 / 回到真实模式时全量刷新 |
| `getCacheSnapshot()` / `clearSession()` | — | 只读调试快照（不含令牌明文）/ 清会话 |

### 5.2 数据源隔离与错误处理

- **真实模式**（`source='real'`）：只通过 `fetchImpl` 访问同源或 `baseUrl` 指定后端；令牌只写入注入的 `tokenStore`（默认 `createWebTokenStore()` → `sessionStorage` 键 `yingqin-real-auth-v1`；Node/无存储环境回退内存），**绝不读写体验模式 localStorage 键 `yingqin-m12-demo-v1`**；`createWebTokenStore` 显式拒绝使用体验键。
- **体验模式**（`source='mock'`）：`createYingqinGateway({source:'mock', mockAdapter})` 只返回调用方注入的 Mock 适配器（后续由 Muse 用现有 Pinia store 方法封装）；模块不为其创建网络客户端，也不暴露真实适配方法；缺失 `mockAdapter` 或未知 `source` 直接抛错，避免静默混用。
- **错误归一化**：非 2xx 或 `success:false` 统一抛出 `RealApiError { status, reason, code, retryable, body, message }`；网络异常 `code='network-error', retryable=true`；503 `persistence-failed` 保留 `retryable`；已登录请求返回 401 时自动清空令牌与家庭缓存并可触发 `onUnauthorized(payload)` 回调。
- **家庭切换刷新约定**：`switchFamily` / `restoreFamilyArchive` 只负责服务端切换 + 本地缓存清理；调用方随后必须 `await bootstrap()` 获取新家庭数据；`bootstrap()` 返回 `{familyEpoch, identity, family, members, persons, relationships, terms, aliases}`。
- **M13 接入建议**：Muse 在真实模式入口创建单例 `createYingqinGateway({source:'real', realOptions:{baseUrl, onUnauthorized}})`；体验模式保留现有 store 并封装 `mockAdapter`；两者按模式切换，不在同一会话混写；页面只消费 `bootstrap()` 与上述方法，不直接读取 `localStorage` Key。

---

## 6. 时光胶囊技术准备（评估与整改方案，本轮不改写模块）

### 6.1 现状

- 旧表 `time_capsules` 仍存在于 Schema（`from_person,to_person,message_type,content,media_url,unlock_date,is_unlocked`），但旧 `/api/capsule/*` 全部返回 410 `legacy-endpoint-disabled`，不读写数据库；无新真实胶囊接口；无服务端定时解锁/提醒任务。
- 旧 `client/src/pages/CapsulePage.vue` 依赖 `family_data` 中 `time_capsules` 数据，`is_unlocked` 仅由前端根据 `unlock_date` 计算/写入。
- M12 `yingqin-app` 的 `capsules` 为纯前端 Mock（`{id,title,to,openDate,sealed,body,from}`），封存仅靠界面 `sealed` 条件渲染隐藏正文；`/api/data` 为通用家庭键值，若直接存胶囊数据则同家庭成员均可读取完整正文。

### 6.2 缺口清单与整改方案

| 能力 | 现状缺口 | 整改方案（建议 P0 优先） |
| --- | --- | --- |
| 服务端开启时间判断 | 无服务端接口；到期判断仅前端 | 新增认证接口 `GET /api/capsules`、`GET /api/capsules/:id`；服务端使用统一 UTC 时间判断 `unlock_at <= now()`，返回 `status: sealed\|opened` 与 `daysRemaining`；禁止客户端传 `is_unlocked`/时间戳 |
| 创建者权限 | 无写入接口与 owner 校验 | `POST/PATCH/DELETE /api/capsules` 需 `capsule.owner_user_id === 当前用户` 且 membership 属于胶囊 `family_id`；`created_by` 服务端写入 |
| 接收人权限 | Mock 仅 `to` 人物 id；无接收人模型 | 支持 `recipient_person_ids` 与/或 `recipient_user_ids`；接收人账号需经 `person_account_links confirmed` 关联到对应人物才可查看；非家庭成员一律 404 |
| 未到期正文隔离 | 前端隐藏不足以保护；`family_data` 通用读取会泄露 | 列表接口对未到期胶囊只返回元数据 `{id,title,to,unlock_at,status,sealed}`，**不返回正文、附件、媒体 URL、封面内容**；详情接口在服务端判定未到期时返回 403/423 `capsule-not-due` 且不查询/不序列化正文；数据独立存表（不复用通用 `family_data` 键），从数据源层隔离 |
| 附件访问限制 | 现有 `/api/upload` 媒体签名 URL 只校验家庭归属，不校验胶囊解锁状态 | 胶囊附件登记 `capsule_id` 并在发签名 URL 前校验：未到期/无权用户拒绝；签名链接绑定会话/短有效期；媒体列表接口不暴露未到期胶囊附件 |
| 封存后内容保护 | 无不可变/访问审计 | 封存后正文与附件写入后禁止普通编辑（除创建者在撤回窗口内）；记录 `capsule_audit_log`（创建/封存/尝试打开/到期打开/撤回/删除）；可选应用层加密（服务端密钥 KMS/环境变量，不进仓库）与只读存储 |
| 删除与撤回权限 | 无 | 仅创建者可删除/撤回；设 `revoke_deadline`（如封存后 24h 或固定时长）内可撤回并软删除；到期已打开后仅创建者可申请删除；接收人不可删除；管理员仅在明确授权策略下可删除 |
| 到期提醒扩展 | 无通知/定时任务 | 新增 `capsule_reminders` 或复用通知表；后台任务扫描 `unlock_at`（按家庭时区/UTC）发送站内通知/邮件队列；接口幂等，失败重试；不在请求线程内做批量扫描 |
| 家庭管理员默认读取 | 家庭管理员可读通用 `family_data`，私人胶囊需默认隔离 | 新胶囊表按 `owner_user_id` + 接收人授权控制读取，**管理员无默认读取正文权限**（除非创建者显式授权或经合法合规流程）；权限判断集中在服务层单测覆盖 |
| 迁移与旧数据 | 旧 `family_data.time_capsules` 与旧表无新接口 | 提供只读评估脚本统计旧胶囊数量/到期分布；旧数据保留不删；迁移到新表需人工确认且默认全部为 `sealed`（未到期）；旧接口维持 410 |

> 结论：胶囊数据 **不能** 仅靠前端隐藏或直接放入通用 `family_data`；必须新增服务端 `capsules` 领域表与鉴权接口后再接入 M13 页面。本轮仅输出缺口与方案，未重写胶囊模块；建议作为 W14/M13 后续独立任务实施并配套单测（未到期访问被拒、跨家庭、接收人校验、附件链接、管理员无默认读取等）。

---

## 7. AI 采访技术保护（评估与接口映射，本轮不改采访 UI）

### 7.1 现有真实服务（可复用，不得删除/弱化）

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| AI 状态/开场/追问 | `server/src/routes/interview.js` → `POST /api/interview/ai-status`、`/opening`、`/turn` | 需登录；输入清洗（采访对象 4 字段、history 最近 40 条每条 ≤2000 字、`userText ≤2000`）；每用户 30 次/分钟限流（429）；`aiService` 无外部 Key 时返回 `demo:true` 演示文案，不报错 |
| 音频上传与转写 | `POST /api/upload/audio`（`server/src/routes/upload.js` + `mediaIntegrity`/`transcribe`） | 需登录 + 家庭作用域；音频格式签名校验（mp3/wav/m4a/aac/amr/ogg/webm 等）；转写可跳过/降级，不阻断上传 |
| 会话/消息/草稿的旧版持久化 | 旧 `client/src/pages/InterviewPage.vue` + `utils/storage.js` + `utils/interviewDraft.js` + `utils/sessionExitGuard.js` | `interview_draft` 仅本机保存（`LOCAL_ONLY`），不上传云端；按家庭作用域隔离；旧 `interviews/interview_sessions/messages` 等表与 `family_data` 键可继续沿用 |
| M12 新版采访页面 | `yingqin-app/src/views/AiViews.vue` → `InterviewView` | 全本地模拟：步骤 choose/talk/organize/done/history；录音计时为 `setInterval` 模拟、转写为固定示例文本（`（模拟录音转写 · N 秒）`）、保存写入 Mock `store.interviews/store.stories`；`interviewDraft` 存 Pinia（localStorage `yingqin-m12-demo-v1`）支持刷新恢复；页面文案已明确「模拟采访与真实采访隔离」 |

### 7.2 旧版可靠性机制清单（必须完整保留）

1. **真实录音**：`MediaRecorder` 采集（`pendingJobs`、`jobRecords` 仅在内存 + IndexedDB 保存原始 Blob，不入草稿明文）。
2. **原声先落本机再上传**：停止录音后原声先写 IndexedDB 暂存（`jobRecords`/`persistence`），再调用 `/api/upload/audio`；上传成功后才写 `audio/audioUrl/transcription/audioUploaded`；转写文本仅作参考，失败保留实时识别文本 `liveText`。
3. **失败重试**：`pendingJobs` 保存失败任务元数据（不含 Blob），`retryAudio(message, session)` 支持「重试上传原声」与「原声已上传，重试保存记录」两种分支；`retryLocalSave` 重试本机保存；`collectAudioRisks` 聚合未完成风险，保存前强制检查。
4. **本地草稿与恢复**：`localStorage` 仅本机 `interview_draft`（按用户+家庭+会话隔离），刷新/重进恢复草稿、待处理任务与编辑中的标题正文；恢复后原声仍可从 IndexedDB 找回。
5. **保存成功确认**：`save`/退出必须等待消息、草稿、原声上传全部确认；`save` 失败明确报错并保留草稿，不静默丢数据；保存成功生成故事后才清理草稿。
6. **结束采访/离页保护**：`onBeforeRouteLeave` + `sessionExitGuard` + `beforeunload` + `visibilitychange/pagehide` 统一决策：存在未上传原声/未保存内容时阻止或弹窗确认；退出吊销前复用相同的原声退出决策，避免刷新/关页导致录音丢失。
7. **重新录制与逐条编辑/删除**：`rerecIdx` 支持重录指定回答并保留原声；对话可编辑文本；转写文本可预览。
8. **无密钥降级**：AI 真实/演示状态通过 `/api/interview/ai-status` 告知前端，演示回退不伪装为真实模型输出。

### 7.3 新版页面与服务端接口映射（供 M13 接入，不改现有采访 UI）

| M12 `InterviewView` 行为 | 目标真实接口/能力 | 接入要求 / 缺口 |
| --- | --- | --- |
| 选择采访对象（`store.members`） | `GET /api/yingqin/persons`（真实人物）+ 兼容无账号人物 | 真实模式下拉改读人物列表；保留自定义对象映射为无账号 `Person`（待写接口） |
| 开场与追问文案（本地 `nextQuestion()`） | `POST /api/interview/opening`、`POST /api/interview/turn` | 先用 `/ai-status` 决定真实/演示；输入仍传清洗后的 `{interviewee:{name,age,hometown,relationship}, history, userText}`；429/失败保留本地继续输入 |
| 录音/暂停/停止/转写（当前模拟） | `MediaRecorder` + IndexedDB 暂存 + `POST /api/upload/audio` | **必须移植旧 `InterviewPage` 的 `pendingJobs/jobRecords/retryAudio/collectAudioRisks` 机制**；M12 页面目前无真实录音与原声保护，直接接真实保存会丢录音，必须先补齐 |
| 草稿自动保存（Pinia `interviewDraft`） | 本机草稿（按家庭作用域隔离，不上传云端） | 真实模式建议改存独立 localStorage/IndexedDB 键（与 Mock 键分离）并沿用 `interview_draft` 本地语义；保存成功/丢失对象/照片后清理或迁移 |
| 结束采访整理（当前本地拼接） | 真实模式可选用 AI 整理服务（尚未存在，缺口）或先保留「本地整理+手动编辑」；`POST /api/interview/turn` 不承担整理 | 需新增整理接口或沿用前端可编辑整理；不得删除手动编辑能力 |
| 保存到家庭故事（当前 Mock `store.addStory`） | 真实故事/采访记录持久化接口（当前仅有 `/api/data` 通用键值，无独立故事/采访表接口） | **缺口**：需领域化接口（故事、采访记录、原声关联）并支持保存成功确认、失败重试、幂等去重 |
| 退出/刷新恢复 | `onBeforeRouteLeave` + `beforeunload` + `sessionExitGuard` + `visibilitychange/pagehide` | 新版页面当前只有草稿恢复，无离页保护/原声未上传拦截；迁移前如需真实模式应补齐退出保护（不改 UI 仅加逻辑，由 Muse/后续阶段落实） |
| 采访历史删除（当前 Mock） | 真实删除权限/软删除接口（缺口） | 仅本人/家庭 owner 策略待定义，删除不连带删除已保存故事 |

> 保护结论：现有服务端 `/api/interview/*` 与 `/api/upload/audio` 可复用且不得删减清洗/限流/降级；旧 `InterviewPage.vue` 的录音、IndexedDB 暂存、失败重试、草稿、保存确认、退出保护等机制 **全部保留在旧 `client` 中未被改动**；M12 新版采访页仍为模拟隔离，接入真实服务前必须先补齐可靠性机制，禁止用新版简化逻辑替换旧机制。

---

## 8. 测试及构建结果

### 8.1 命令与结果

| 命令 | 结果 | 证据文件 |
| --- | --- | --- |
| 根目录 `npm test`（`node --test` 全部 8 个文件） | **70 / 70 通过，0 失败**（原有 37 项 + W13 新增 33 项：`w13-kinship.test.mjs` 13 项、`w13-migration.test.mjs` 7 项、`w13-yingqin-api.test.mjs` 13 项） | `w13-evidence/npm-test.log` |
| `yingqin-app` `npx vitest run` | **5 个测试文件、55 / 55 通过**（原有 M12 系列 44 项无回归 + 新增 `w13-real-api.test.mjs` 11 项） | `w13-evidence/yingqin-vitest.log` |
| `yingqin-app` `npm run build` | **构建成功**（仅既有 chunk >500kB 提示与既有动态导入提示，无新增错误） | `w13-evidence/yingqin-build.log` |

说明：W13 新增测试已纳入根 `package.json` 的 `test` 脚本；测试全部使用临时目录（`startRealServer` 的 mkdtemp 临时 SQLite/上传目录）与内存 SQLite（`createMemoryDatabase`），不触碰任何真实家庭数据库或生产数据；测试日志不含密码/真实令牌明文（仅测试临时生成的假账号）。

### 8.2 验收项对应覆盖

| 任务书验收要求 | 覆盖测试 |
| --- | --- |
| 同一人物由本人/父亲/母亲/哥哥/妹妹/爷爷/外婆/配偶等账号查看称谓正确 | `w13-yingqin-api.test.mjs`「动态称谓矩阵」（8 个真实注册账号各自确认关联，逐一验证 30+ 称谓）；`w13-kinship.test.mjs` 多视角互查（含爷爷/外婆/妻子/儿子） |
| 自定义称呼独立性 | API「个人称呼：优先级…且只影响当前用户」（A 设置 `老爸`，B/C 查看同一人物仍为系统称谓；批量/单查一致；中英切换称呼优先） |
| 关系缺失降级 | `w13-kinship.test.mjs`「性别未知→中性」「年龄未知/相同→中性」「关系缺失→unresolved」；API「未绑定人物账户…」「待确认人物无关系→unresolved」 |
| 跨家庭隔离 | API「跨家庭隔离」（跨家庭人物/关系/称谓/称呼/确认 404、显式 viewer 403、称呼列表隔离）；迁移测试多家庭扫描 |
| 未绑定人物账户 | API「未绑定人物账户与未确认迁移关联」；`w13-kinship` 纯函数降级 |
| 切换家庭后称谓刷新 | API「家庭切换：切换后人物关联/称谓/称呼按新家庭重新解析，旧家庭数据完整保留」（真实 `/api/family/join` + 归档恢复 + 新家庭确认关联） |
| 旧数据兼容 | `w13-migration.test.mjs`「只读派生旧人物/关系，旧 family_data 与旧表原样保留」「重复执行幂等」「非法 JSON…不阻断」 |
| 迁移失败回滚 | `w13-migration.test.mjs`「迁移失败回滚：注入迁移异常 → 整体 ROLLBACK…」「可回滚：rollbackKinshipMigration…」 |
| 原测试无回归 | 根 `npm test` 70/70、`yingqin-app` vitest 55/55、构建成功 |
| 写盘失败保护 | API「写盘失败：…回滚并返回 503 persistence-failed」（独立内存库 + 可注入 save 失败 Router，覆盖新增/删除/解除关联失败回滚与重试成功） |
| 前端适配 10 项 | `yingqin-app/tests/w13-real-api.test.mjs`：登录/注册/当前用户/家庭/成员/人物/关系/称谓/称呼/家庭切换清缓存刷新；真实/体验数据源隔离与令牌存储隔离 |

---

## 9. 剩余技术问题（遗留）

1. **M12 页面尚未接入真实适配**：本轮按要求仅提供独立服务与适配模块，`yingqin-app/src/services/realApi.js` 未接入任何页面（待 Muse M13 完成页面接入）；真实模式与体验模式切换入口、Token 过期/重新登录引导 UI 由 M13 设计。
2. **人物与关系写接口未开放路由**：`persons`/`person_relationships` 目前仅有迁移派生、测试与 `confirmPersonLink` 关联确认；新增/编辑/删除人物、添加/修正关系、人物合并等管理接口需后续阶段提供（服务层 `createPerson`/`addRelationship` 已具备，可直接封装受权限保护的路由）。
3. **账号-人物关联确认流程仅本人自助**：目前只能本人 `POST /person-links/confirm`；家庭管理员代绑、他人纠错、申请-审批流程、取消未确认迁移关联的界面/接口尚未实现（需人工确认旧数据时目前通过本人登录确认，未确认项有审计记录可导出）。
4. **个人称呼限制**：长度上限 24 码点、禁控制字符、每用户每人物 1 条；不支持多称呼/备注/关系称谓覆盖系统规则的复杂优先级；未提供称呼历史。
5. **称谓字典与规则边界**：仅中/英两套字典（新增语言需扩 `KINSHIP_DICTIONARIES` 同步测试键集合）；继亲/收养多步统一降级 `relative_neutral`；不区分同父异母/同母异父/双胞胎长幼（同出生日期视为未知）；曾祖辈及以上/复杂姻亲降级中性；`ambiguous` 仅返回候选，未提供人工消歧接口；性别仅 `male/female/NULL`，不支持其他/不透露枚举；出生日期仅字符串格式，未做时区/农历处理。
6. **家庭/账号模型固有约束**：既有 `family_memberships.user_id UNIQUE` 决定同一账号同一时间只有一个活跃家庭（家庭切换通过归档恢复实现）；`person_account_links` 同一家庭一个账号最多关联一个人物（一人多角色/多个家庭身份需在不同家庭分别确认，符合当前模型）；同一账号在不同家庭独立已测通。
7. **时光胶囊真实能力缺失**：见第 6 节，需新增服务端胶囊领域表/接口/附件访问控制/审计/提醒与权限模型，未在本轮实施。
8. **AI 采访真实化路径**：M12 `InterviewView` 为本地模拟，尚无真实录音/IndexedDB 暂存/上传重试/退出保护；旧 `client` 机制完整保留但尚未迁移；真实故事/采访记录持久化仍依赖通用 `family_data` 或尚无独立领域接口；AI 整理（story organization）真实接口不存在，当前由 `/ai/organizing` 或本地拼接模拟。
9. **故事/档案/传家宝/记忆地图/纪念日等领域**：仅通用 `family_data` 键值 + 前端 Mock，缺少独立表/接口/细粒度可见性与权限，建议后续独立阶段领域化（不在 W13 范围）。
10. **运维与构建提示**：根 `npm ci` 与 `yingqin-app` 在 Node v22 下安装有 `engines >=24` 警告但运行/构建正常；`yingqin-app` 构建存在既有 chunk >500kB 与动态导入静态化提示（非本轮引入）；无新增依赖包（未改 lockfile 之外内容）。
11. **性能边界**：称谓推理按请求构建当前家庭全量人物/关系图（BFS 最大深度 5、最多 24 条最短路径、frontier ≤400）；本轮测试规模小，超大住谱（数万人/复杂多路径）需后续加缓存或物化路径索引。

---

## 10. 下一阶段接入建议（M13 及后续）

1. **M13 页面接入顺序（前端只消费适配模块，不改后端接口）**：
   - 登录/注册页 → `realApi.login/register`；引导确认「我在这位家人中是哪一位」→ `confirmPersonLink`；未确认时称谓区显示 `viewer_unlinked` 提示而非系统称谓。
   - 家人列表 / 家人详情 / 家庭图谱 → `bootstrap()` 提供 `persons/relationships/terms`；用 `terms` 的 `displayName` 替换 Mock `relation`；保留 `relationshipPath` 用于图谱/详情解释；个人称呼编辑调用 `setPersonalAlias/removePersonalAlias` 后刷新 terms。
   - 家庭切换/归档恢复 → 使用 `realApi.switchFamily/restoreFamilyArchive`，随后 `bootstrap()`；严禁沿用旧 `store` 中的旧家庭成员/称谓（适配层已清空并 `familyEpoch++`）。
   - 体验模式保持现有 Mock store 不变，通过 `createYingqinGateway({source:'mock', mockAdapter})` 封装，确保两种模式绝不混用数据源。
2. **M13 同时建议补的前端可靠性**：AI 采访页面接入真实录音前先移植旧 `InterviewPage` 可靠性机制（录音/IndexedDB/失败重试/保存确认/退出保护）；时光胶囊页面在服务端胶囊接口完成前保留 `sealed` 仅演示并明确标注「体验数据」，不得把未到期内容写入真实 `family_data`。
3. **后续后端阶段（建议 W14/独立任务）**：
   - 人物/关系管理接口（新增/编辑/合并/删除人物、关系增删改、批量导入），全部鉴权 + family 作用域 + 审计 + 冲突检测。
   - 时光胶囊服务端领域化（按第 6.2 节 P0 项优先：未到期正文隔离、接收人权限、附件访问控制、审计；再做到期提醒）。
   - 真实故事/采访记录持久化与音频关联（保存成功确认、幂等、失败重试、软删除）。
   - 称谓扩展：更多语言字典、半同胞区分、ambiguous 人工确认、缓存优化。
4. **上线前检查**：生产迁移前备份数据库并先在生产副本演练 `applySchema` v4→v5 与 `rollbackKinshipMigration` 回滚；监控 `/api/yingqin` 403/404/409/503 比例；日志不记录令牌/正文敏感内容。

---

## 11. 变更文件清单

**新增**
- `server/src/services/kinship/dictionary.js`
- `server/src/services/kinship/graph.js`
- `server/src/services/kinship/repository.js`
- `server/src/services/kinship/service.js`
- `server/src/services/kinship/migration.js`
- `server/src/routes/yingqin.js`
- `tests/w13-kinship.test.mjs`
- `tests/w13-migration.test.mjs`
- `tests/w13-yingqin-api.test.mjs`
- `yingqin-app/src/services/realApi.js`
- `yingqin-app/tests/w13-real-api.test.mjs`
- `docs/ai-collaboration/W13_REAL_BUSINESS_FOUNDATION_REPORT.md`（本报告）
- `w13-evidence/*`（测试日志与说明）

**修改**
- `server/src/models/schema.js`（`KINSHIP_SCHEMA_SQL`、`CURRENT_SCHEMA_VERSION=5`、v5 迁移定义）
- `server/src/models/database.js`（v5 必需表列完整性校验）
- `server/src/app.js`（挂载 `/api/yingqin`）
- `docs/SCHEMA.md`（新增五张表说明、API 约定、版本 5）
- `package.json`（`test` 脚本纳入 W13 测试文件）

**未修改**：`yingqin-app` 现有页面/组件/样式/路由/`store.js`/`data.js`；`client/`；`main` 分支；真实数据文件。
