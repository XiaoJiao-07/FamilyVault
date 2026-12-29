# FamilyVault R48 数据备份、恢复与故障回滚手册

> 本手册汇总当前真实代码支持的备份/恢复/回滚能力与 R48 真实演练证据。完整操作命令见 [`docs/RELEASE_OPERATIONS_RUNBOOK.md`](../RELEASE_OPERATIONS_RUNBOOK.md) §3/§4/§6/§7/§8。**所有演练只在系统临时目录或唯一 Compose project 中执行，不接触真实生产用户数据与生产备份。**

## 1. 备份对象与一致性要求

必须**同时间点、成对**备份三类数据（只备份其中之一会造成数据库与媒体不一致）：

| 对象 | 默认路径 | 说明 |
|---|---|---|
| 数据库主库与上一代快照 | `data/database.sqlite`、`data/database.sqlite.bak` | Schema v3；`.bak` 仅是上一代保存版本，不是多代长期备份 |
| 媒体源文件 | `data/uploads/` | 仅存媒体二进制，不做公开静态访问 |
| 媒体不可变备份 | `data/media-archive/` | 布局 `<familyId>/<sha256>/<filename>`，只读复制、绝不覆盖已有备份 |

数据库迁移前**必须**先完成完整只读快照并验证可读；无备份禁止执行迁移。媒体备份接口 `/api/upload/backup` **不替代**数据库备份。

## 2. 应用内备份与恢复能力（已实现并实测）

- `GET /api/upload/integrity`：只读返回 `ok` / `unverified` / `missing` / `size-mismatch` / `hash-mismatch` / `unreadable`。
- `GET /api/upload/manifest`：只读清单，用于对账与离线归档。
- `POST /api/upload/backup`：仅当前家庭，校验真实 SHA-256 后经临时文件 fsync + 硬链接不覆盖落位 + 严格目录 fsync；任一失败 `ok:false`（`missing-recorded-sha256` / `source-missing` / `backup-conflict` / `backup-io-error` 等），修复后可幂等重试。
- `POST /api/upload/restore`：仅当前家庭，先校验备份 SHA-256 再临时文件校验落位；目标已有不同内容返回 409 `restore-target-conflict`，绝不覆盖；损坏文件先重命名隔离证据再恢复。
- 媒体响应固定 `Cache-Control: private, no-store`，签名 URL 绑定 `filename/familyId/userId/sid/expires`（1h TTL），退出/切换家庭/成员移除立即失效。

## 3. 数据库恢复流程

1. **自动恢复（仅主库损坏且 `.bak` 有效）**：服务启动时把损坏主库重命名为 `database.sqlite.corrupt-<时间戳>-<随机后缀>` 保留证据，用 `.bak` 经临时文件 + fsync + 原子替换恢复主库，输出 `database_recovered` 结构化日志（不含用户数据/密钥），并在监听端口前**强制撤销全部历史会话**并落盘，写盘失败拒绝启动。
2. **人工恢复（主备皆损坏、备份缺失、版本不兼容或需回到更早快照）**：停服 → 完整快照当前 `data/`（含损坏主库、`.bak`、`.corrupt-*` 证据）→ 从已验证离线同时间点快照恢复三类数据 → 创建空的 `<DATABASE_PATH>.recovery-pending` 触发强制会话撤销 → 启动并验证 `/api/health`、登录、`/api/family`、`/api/data`、`/api/upload/integrity`。
3. **禁止**：不得创建空库冒充恢复；不得在运行中直接覆盖 `database.sqlite`；不得手工把 `user_version` 改小回滚 Schema。

## 4. 故障回滚方案

| 场景 | 回滚步骤 | 边界 |
|---|---|---|
| 应用版本异常 | 快照当前 `data/` → 切回上一已验证镜像/提交 → `docker compose up -d --force-recreate` → 验证 `/api/health`、登录、`/api/family`、`/api/data`、`/api/upload/integrity` | v1→v3 为增量迁移，旧代码通常可读取新增表/列，但**不是 Schema 可逆承诺**；回滚窗口避免依赖新列写入 |
| Schema 损坏/破坏性迁移 | 停服 → 从升级前同时间点离线快照**同时恢复** `database.sqlite` + `uploads/` + `media-archive/` → 用匹配版本启动 | 不支持直接 Schema 降级；禁止只回滚代码或只恢复数据库 |
| 介质/权限迁移失败 | 迁移脚本先备份校验再改属主，失败回滚属主并保留备份与恢复步骤；按 RUNBOOK §22–§25 人工恢复 | 不删除备份证据，不用跳过开关绕过权限门禁 |
| 密钥泄漏 | 生成新 `JWT_SECRET`/`MEDIA_SECRET` → 更新密钥存储 → 低峰滚动重启 → 验证旧 token 与旧媒体签名失效 | 仅轮换 `MEDIA_SECRET` 不强制用户重新登录；`JWT_SECRET` 泄漏则两者都轮换 |

## 5. R48 真实演练证据（全部通过）

| 演练 | 命令/来源 | 真实结果 | 日志 |
|---|---|---|---|
| Staging 全流程（11 步） | `node scripts/staging-acceptance.mjs`（本机 Node 24） | **11/11 PASS**：首次启动、注册登录、家庭切换归档、媒体上传/签名下载/备份/缺失/恢复、重启恢复、发布版本升级演练、**应用回滚演练**（切回 v1 读取升级后数据）、**快照回滚演练**（恢复升级前 database+uploads+media-archive）、主库损坏从 `.bak` 恢复并强制撤销历史会话、精确清理 | `r48-evidence/local-staging-acceptance.log`；CI Run 207 `build-and-smoke` 同样 11/11 |
| 跨版本升级验收 | `node scripts/upgrade-acceptance.mjs` | **6/6 PASS**：v1 fixture → Schema v3、旧数据/媒体完整、`.bak` 可打开、重复启动幂等、不兼容版本 99 拒绝启动且磁盘文件字节不变 | `r48-evidence/local-upgrade-acceptance.log` |
| 认证模式迁移回滚演练 | `node scripts/migration-rollback-drill-r41.mjs` | `ok=true`，phases `bearer/both/cookie`，rollback `toBoth/toBearer` | `r48-evidence/local-migration-drill.log`；CI Run 207 `cookie-e2e-and-migration` |
| Docker 真实镜像与卷迁移 | CI Run 207 `docker-deploy-acceptance` | **19 步 PASS**：旧 root-owned 卷显式迁移（数据库哈希不变、媒体哈希一致）、**35 类故障注入**（备份持久化 9、标记持久化 7、权限元数据 5、标记清理 3、回滚持久化 6、其他 4/锁删除 1）、`down`→`up` 重建容器后登录/家庭/数据/媒体/完整性全部保留 | `r48-evidence/run207-docker.log` |
| Windows NTFS 持久化 | CI Run 207 `windows-ntfs-recovery` | 恢复标记、媒体备份/恢复、卷迁移权限元数据与回滚严格持久化全通过 | `r48-evidence/run207-win-ntfs.log` |

## 6. 上线前运维准备（尚未部署）

- 建立每日数据库 + `.bak` + `uploads/` + `media-archive/` 的离线/异地快照任务，并校验 SHA-256 与可读；每周或上传高峰后对活跃家庭调用 `/api/upload/backup`；发布/家庭切换前确认 `/api/upload/integrity` 无 `integrityFailed`。
- 备份失败或完整性未解决时**禁止执行数据库迁移**；保留至少一次完整回滚演练记录（RPO/RTO、失败项与整改项）。
