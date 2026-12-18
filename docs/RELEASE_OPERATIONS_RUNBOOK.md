# FamilyVault 发布运行手册（Release Operations Runbook）

本手册覆盖正式发布前验收要求的运维流程：环境变量清单、首次部署、数据库迁移、媒体备份与恢复、密钥轮换、版本回滚、灾难恢复演练。所有示例命令只用于受控环境；涉及真实数据时必须先备份并在隔离副本上演练。

> 安全底线：不把 `JWT_SECRET`、`MEDIA_SECRET`、管理员密码、邀请码、API Key、PAT 写入仓库、工单或聊天记录；不在生产环境直接执行会覆盖数据或媒体文件的命令。

## 1. 环境变量清单

所有变量均可通过进程环境或 `server/.env` 提供（`server/.env.example` 为模板）。相对路径按 `server/` 目录解析，例如 `../data/database.sqlite` → `<仓库>/data/database.sqlite`；在 Docker 镜像内仓库根为 `/app`。

| 变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `PORT` | 否 | `3000` | HTTP 监听端口（`startServer()` 参数可覆盖） |
| `NODE_ENV` | 生产必填 | `development` | 生产必须为 `production`：启用强密钥门禁并托管 `client/dist` |
| `DATABASE_PATH` | 否 | `<repo>/data/database.sqlite` | SQLite 数据库路径；写入采用临时文件 + fsync + `.bak` 轮换 + 原子 rename |
| `UPLOAD_DIR` | 否 | `<repo>/data/uploads` | 媒体源文件目录（只存媒体二进制，不再公开静态访问） |
| `MEDIA_BACKUP_DIR` | 否 | `<repo>/data/media-archive` | 媒体不可变备份目录，布局 `<familyId>/<sha256>/<filename>` |
| `MAX_FILE_SIZE` | 否 | `104857600`（100MB） | 上传单文件最大字节数；超出返回 413 `file-too-large` |
| `PUBLIC_BASE_URL` | 否 | 从请求推导 | 拼接外部可访问媒体绝对 URL（供第三方 ASR 拉取）时使用，如 `https://vault.example.com` |
| `SHARE_CODE` | 否 | 空 | 仅当托管网关要求 `sharecode` 时配置，不提交真实值 |
| `JWT_SECRET` | 生产必填 | 开发模式进程内随机 | 至少 16 位强随机，缺失/弱值/占位值拒绝启动；生成 `openssl rand -hex 32` |
| `MEDIA_SECRET` | 生产必填 | 开发模式由 JWT 域分离派生 | 媒体签名独立密钥，不得与 `JWT_SECRET` 相同；生成 `openssl rand -hex 32` |
| `ADMIN_USERNAME` | 否 | `admin` | 首次启动创建的管理员用户名 |
| `ADMIN_PASSWORD` | 建议必填 | 随机生成并打印日志 | 首次启动管理员密码；未配置时随机生成，仅首次日志可见 |
| `INITIAL_INVITATION_CODE` | 否 | 随机生成并打印日志 | 首次启动的初始邀请码（不再使用公开固定值）；仅首次/无可用邀请码时生效 |
| `DOUBAO_API_KEY` / `DOUBAO_MODEL` | 否 | 空 / `doubao-pro-32k` | 豆包 AI 采访（可选） |
| `QWEN_API_KEY` / `QWEN_MODEL` | 否 | 空 / `qwen-turbo` | 通义千问 AI 采访/ASR 复用（可选） |
| `DASHSCOPE_API_KEY` | 否 | 空 | 通义 ASR 独立 Key（未填时可复用 `QWEN_API_KEY`） |
| `WHISPER_API_URL` / `WHISPER_API_KEY` | 否 | 空 | OpenAI 兼容 Whisper 转写服务（可选） |
| `ASR_MODEL` | 否 | `qwen3-asr-flash` | 通义 ASR 模型名 |
| `ASR_TIMEOUT` | 否 | `45000` | ASR 请求超时（毫秒） |
| `AMAP_KEY` | 否 | 空 | 高德 Web 服务 Key，用于提升中文地名检索准确度（可选） |
| `GEOCODE_API_URL` | 否 | `https://photon.komoot.io` | 地名检索服务地址（可指向自建兼容服务） |
| `GEOCODE_TIMEOUT` | 否 | `7000` | 地名检索超时（毫秒） |

说明：旧版示例中的 `CAPSULE_CHECK_INTERVAL` 已无代码引用（时光胶囊改由前端/接口驱动），不再需要配置。

## 2. 首次部署步骤

### 2.1 推荐：Docker Compose

1. 准备主机：安装 Docker / Docker Compose，建议由反向代理（Nginx/Caddy）提供 HTTPS 并仅暴露 443。
2. 拉取代码并固定发布提交：`git fetch origin && git checkout <release-sha>`。
3. 生成并妥善保存两个独立强密钥（不要相同，不要写入 shell 历史/仓库）：
   ```bash
   export JWT_SECRET=$(openssl rand -hex 32)
   export MEDIA_SECRET=$(openssl rand -hex 32)
   # 可选但推荐：显式设置管理员密码；不设置则首次启动随机生成并打印一次
   export ADMIN_PASSWORD='<强密码>'
   # 可选：指定初始邀请码；留空则随机生成并打印一次
   # export INITIAL_INVITATION_CODE='<邀请码>'
   ```
4. 启动：
   ```bash
   docker compose up -d --build
   docker compose ps
   docker compose logs --tail=200 familyvault
   ```
5. 记录首次日志中的管理员账号/密码/邀请码（仅首次启动打印；若漏记，删除数据卷会丢失数据，不可取，应改用已有管理员重置流程或离线检查数据库）。
6. 验证：
   ```bash
   curl -sf http://127.0.0.1:3000/api/health
   curl -sf -X POST http://127.0.0.1:3000/api/auth/login \
     -H 'Content-Type: application/json' \
     -d '{"username":"admin","password":"<管理员密码>"}'
   ```
   登录返回 `token` 后请求 `GET /api/family` 确认已有家庭与邀请码。
7. 数据持久化：Compose 使用命名卷 `familyvault-data` 挂载 `/app/data`（含 `database.sqlite`、`.bak`、`uploads/`、`media-archive/`）。必须为该卷建立宿主机/异地只读备份；不要只备份源代码。
8. 首次部署后立即做一次媒体备份基线（若已有媒体）：对每个家庭登录后调用 `POST /api/upload/backup` 并检查返回 `ok:true`；后续按第 4 节周期执行。

### 2.2 非 Docker（Node 20 推荐）

```bash
npm ci --no-audit --no-fund
npm run build
export NODE_ENV=production
export JWT_SECRET=$(openssl rand -hex 32)
export MEDIA_SECRET=$(openssl rand -hex 32)
export ADMIN_PASSWORD='<强密码>'
node server/src/app.js
```

说明：应用会先执行启动门禁 `assertSecurityConfig()`（生产缺密钥/弱密钥直接拒绝启动），再加载数据库、执行幂等建表/迁移、种子管理员与邀请码、启动时回填历史媒体 SHA-256，最后落盘启动；任一启动落盘失败会直接抛错退出，不带未持久化状态假装成功。

## 3. 数据库迁移步骤

数据库为单文件 SQLite（sql.js 载入内存后原子落盘），迁移只做幂等建表/加列，不删除、不改写既有业务数据：

1. **自动迁移**（随启动执行）：
   - `applySchema()` 执行 `CREATE TABLE IF NOT EXISTS` 与索引创建；
   - `applySchemaMigrations()` 检测 `media_files.sha256`，缺失时执行 `ALTER TABLE media_files ADD COLUMN sha256 TEXT`（仅加列，幂等）；
   - `seedInitialData()` 仅在无用户时创建管理员/邀请码；已有用户但无可用邀请码时补一个有效邀请码；
   - `ensureFamilies()` 为早期无家庭账号补建家庭；
   - 启动时调用 `backfillHistoricalMediaHashes()` 为 `sha256 IS NULL/空` 的历史媒体记录回填真实内容哈希（失败不阻断启动、不伪造哈希）。
2. **发布前预检（推荐在隔离副本执行）**：
   ```bash
   # 停止写入或直接对副本操作；绝不修改生产原文件
   cp data/database.sqlite /tmp/fv-migration-check.sqlite
   DATABASE_PATH=/tmp/fv-migration-check.sqlite \
   UPLOAD_DIR=/tmp/fv-uploads-copy \
   node server/src/scripts/backfill-media-hashes.js; echo "exit=$?"
   ```
   退出码：`0` 全部成功或无需回填；`2` 存在无法回填的记录（如源文件缺失、大小不一致、路径不安全/非普通文件）；`3` 持久化或 IO 失败；`1` 脚本异常。
3. **正式迁移步骤**：
   - 先对 `data/` 做完整只读快照（数据库 + `uploads/` + `media-archive/`）；
   - 按第 2 节步骤发布新版本并观察启动日志：历史媒体回填成功/失败数量、管理员/邀请码仅首次打印；
   - 若日志提示回填未全部完成，记录失败文件名与原因（多为源文件缺失/大小不一致），修复源文件后重跑显式维护任务：
     ```bash
     set -a; . server/.env; set +a
     NODE_ENV=production node server/src/scripts/backfill-media-hashes.js
     ```
     该任务只读源文件，成功项在单事务内经持久化边界落盘；写盘失败返回非 0 且内存回滚，可安全重试；重复执行幂等，已有非空 SHA-256 绝不覆盖。
4. **迁移验证**：启动后 `GET /api/health`、管理员登录、`GET /api/family`、`GET /api/upload/integrity` 检查 `summary.integrityFailed`；如存在 `missing/hash-mismatch` 记录，家庭切换时会被有意阻断，需按第 4 节修复或从离线副本补齐后再切换。

## 4. 媒体备份与恢复步骤

媒体接口均要求登录 token，且只作用于 token 对应用户当前所属家庭（`withFamily`）；签名下载链接绑定 `filename/familyId/userId/expires`，TTL 为 1 小时，用户切换家庭后旧链接立即失效（403 `media-family-membership-required`）。

### 4.1 备份（只读源文件、不可变副本）

1. 检查完整性（只读，不修改文件）：
   ```bash
   TOKEN='<登录token>'
   curl -sf http://127.0.0.1:3000/api/upload/integrity \
     -H "Authorization: Bearer $TOKEN"
   ```
   状态值：`ok`（存在且 SHA-256/大小一致）、`unverified`（历史记录无 SHA-256，仅校验存在/大小）、`missing`、`size-mismatch`、`hash-mismatch`、`unreadable`。
2. 生成只读清单（可选，用于对账/离线归档）：
   ```bash
   curl -sf http://127.0.0.1:3000/api/upload/manifest \
     -H "Authorization: Bearer $TOKEN"
   ```
3. 执行真实二进制备份：
   ```bash
   curl -sf -X POST http://127.0.0.1:3000/api/upload/backup \
     -H "Authorization: Bearer $TOKEN"
   ```
   - 备份落位 `MEDIA_BACKUP_DIR/<familyId>/<sha256>/<filename>`；写临时文件 + fsync + 不覆盖原子落位；
   - 成功返回 `ok:true` 与 `summary {total, backedUp, alreadyPresent, verified, failed}`；
   - 失败返回 409 或 503，`reason: media-backup-failed` 且逐项给出失败原因：`missing-recorded-sha256`（历史记录未回填 SHA-256，先执行第 3 节维护任务）、`source-missing`/`source-size-mismatch`/`source-hash-mismatch`/`source-unreadable`（源文件异常，先修复/取证）、`backup-conflict`（目标已有不同内容备份，绝不覆盖）、`backup-io-error`/`backup-verification-failed`（磁盘/权限/校验异常，先排查存储）；
   - 任一记录失败整体 `ok:false`，已成功备份的不可变副本保留，修复后可重试且幂等。

### 4.2 恢复（仅当前家庭；不覆盖已有不同内容文件）

```bash
curl -sf -X POST http://127.0.0.1:3000/api/upload/restore \
  -H "Authorization: Bearer $TOKEN"
```

- 恢复前逐项校验备份真实 SHA-256，再经临时文件校验后不覆盖落位；
- 已有且哈希一致的文件视为幂等成功（`already-present`）；目标位置存在不同内容时返回 409 `restore-target-conflict`，绝不覆盖；
- 备份缺失返回 404 `backup-missing`；备份内容不一致返回 409 `backup-hash-mismatch`（拒绝恢复且不写目标）；无已记录 SHA-256 返回 409 `missing-recorded-sha256`；IO/校验异常返回 503。
- **损坏文件处置**：先保留证据，不直接删除/覆盖。将损坏文件重命名隔离（如 `mv <uploadDir>/<file> <uploadDir>/<file>.corrupt-evidence`），确认 `integrity` 报告 `missing` 后调用 `/restore`；恢复完成再核对 `GET /api/upload/integrity` 全部 `ok`。若需人工从离线副本补齐，必须校验 SHA-256 后再放入 `uploadDir` 并确认所有记录一致。
- **与数据库一致性**：媒体文件与 `media_files` 记录、`family_data` 必须成对备份。建议周期 = 数据库快照（含 `.bak`）+ `uploads/` 只读副本 + `media-archive/` 只读副本，并按 `GET /api/upload/manifest` 对账；媒体备份接口不替代数据库备份。注意 `database.sqlite.bak` 仅是上一次成功保存的上一代版本，不是长期多代备份。

### 4.3 建议运维节奏

- 每日：数据库文件与 `.bak` 离线/异地复制；对活跃家庭调用 `/integrity` 抽查；
- 每周或上传高峰后：对每个家庭调用 `/backup`，检查全部 `verified`；
- 发布/切换家庭前：确认 `integrity` 无 `integrityFailed`，避免切换被有意阻断；
- 备份目录只增不减时，清理必须按保留策略离线审批，禁止用脚本直接覆盖/删除生产媒体源文件。

## 5. 密钥轮换流程

适用密钥：`JWT_SECRET`、`MEDIA_SECRET`（生产必填且必须不同）、管理员密码、初始/家庭邀请码、第三方 AI/ASR Key。

### 5.1 `JWT_SECRET` / `MEDIA_SECRET`

1. 生成新密钥：`openssl rand -hex 32`（分别生成；不得复用旧值或彼此相同）。
2. 更新部署密钥存储（Compose 环境、系统密钥管理或受控 `.env`，权限最小化，不写入仓库/日志）。
3. 滚动重启服务：
   ```bash
   docker compose up -d --force-recreate familyvault
   docker compose logs --tail=100 familyvault
   ```
4. 影响：所有旧登录 token 立即失效（用户需重新登录）；所有旧媒体签名 URL 立即失效（前端会重新换取签名）。请选择低峰窗口并提前通知成员。
5. 验证：`/api/health` 正常；新登录成功；旧 token 访问返回 401；新上传/下载签名正常；确认新密钥未出现在日志/仓库。
6. 若仅怀疑 `MEDIA_SECRET` 泄漏，可只轮换 `MEDIA_SECRET`，不强制所有用户重新登录；若 `JWT_SECRET` 泄漏则两者都应轮换。

### 5.2 管理员密码与邀请码

- 管理员密码：当前版本未提供在线改密接口时，在隔离环境生成新 bcrypt 哈希并谨慎更新数据库（先备份，停止写入），或按发布流程重新初始化管理员；不要明文写入仓库。
- 初始邀请码：仅首个部署使用；上线后由管理员在应用内使用家庭邀请码，必要时调用 `POST /api/family/invite/rotate`（仅 owner）作废旧家庭邀请码并生成新码。
- 第三方 API Key：在对应云控制台轮换后更新环境变量并重启；先确认旧 Key 已禁用。

## 6. 版本回滚流程

1. **准备**：回滚前先快照当前 `data/`（数据库、`uploads/`、`media-archive/`），记录当前提交 SHA 与镜像标签。
2. **应用回滚**：
   - 二进制/镜像部署：切回上一个已验证镜像标签并 `docker compose up -d`；或 `git checkout <上一验证提交>` 后重新构建；
   - 禁止强推 `main` 或跳过验证；回滚提交记录与原因。
3. **数据库兼容**：新版本迁移只做幂等建表/加 `media_files.sha256` 列；旧版本代码可读取含该列的库（忽略该列），但回滚前必须确认旧版不会因新增表/列失败，并避免在回滚窗口继续写入。若确需恢复旧库快照，必须停服后从已验证的离线备份恢复，并保持 `uploads/`/`media-archive/` 同时间点一致。
4. **回滚后验证**：`/api/health`、登录、`/api/family`、读写 `/api/data`、`/api/upload/integrity`；核对没有 `persistence-failed` 或 503 日志。
5. **禁止**：不要在服务运行中直接覆盖 `database.sqlite`（会被内存状态覆盖）；不要删除 `uploads/` 或 `media-archive/` 作为回滚手段。

## 7. 灾难恢复演练流程（隔离环境）

目标：验证数据库损坏/丢失、媒体丢失/损坏、密钥丢失场景下的恢复能力，不触碰生产。

1. **环境隔离**：在独立临时目录或独立主机/容器网络中进行；使用 `DATABASE_PATH`、`UPLOAD_DIR`、`MEDIA_BACKUP_DIR` 指向演练副本；严禁指向生产目录；演练用密钥单独生成。
2. **搭建演练副本**：从生产只读复制 `database.sqlite`（及 `.bak`）、`uploads/`、`media-archive/`；记录复制时间与 SHA-256 校验值。
3. **场景 A：数据库损坏/丢失**：
   - 停止演练服务，保存损坏副本作为证据；
   - 用 `database.sqlite.bak` 或离线数据库快照替换演练库；
   - 启动演练服务，验证登录、`/api/family`、`/api/data`、家庭归档与 `/api/upload/integrity`；
   - 若启动回填提示历史媒体失败，按第 3 节修复/补齐后重跑，确认 `/integrity` 无 `integrityFailed`。
4. **场景 B：媒体缺失/损坏**：
   - 删除或篡改演练 `uploads/` 中某文件，确认 `/integrity` 报告 `missing`/`hash-mismatch`、下载返回 404/409；
   - 调用 `POST /api/upload/restore` 从 `media-archive/` 恢复；若目标存在损坏冲突，按 4.2 节重命名证据后重试；
   - 再次检查 `/integrity` 全部 `ok`，篡改备份文件应得到 `backup-hash-mismatch` 且不写入目标。
5. **场景 C：密钥轮换/丢失**：在演练环境轮换 `JWT_SECRET`/`MEDIA_SECRET`，确认旧 token/旧媒体链接失效、重新登录/重新签名可用；确认错误或弱密钥启动被拒（非零退出且无服务监听）。
6. **场景 D：持久化故障**：在临时目录模拟磁盘写满/权限失败（只对演练目录），确认写接口返回 503 `persistence-failed`、内存回滚、失败后重启从磁盘读到上一个一致版本；不得在生产验证故障注入。
7. **收尾**：记录演练时间、恢复点（RPO）、恢复耗时（RTO）、失败项与整改项；销毁演练副本（仅限临时目录，确认路径后执行）；核对生产未受影响。

## 8. 发布前检查清单

- [ ] `main` 未被修改；发布变更在发布分支并通过审查；
- [ ] `NODE_ENV=production`，`JWT_SECRET`/`MEDIA_SECRET` 为独立强随机值，管理员密码已设置或已记录随机值；
- [ ] `npm ci && npm run build` 成功；服务端测试、客户端测试、浏览器 E2E 全部通过；
- [ ] 已建立数据库 + `uploads/` + `media-archive/` 的离线备份并验证可读；
- [ ] `GET /api/upload/integrity` 无未解决失败项；`POST /api/upload/backup` 对活跃家庭返回 `ok:true`；
- [ ] 回滚镜像/提交与恢复步骤已确认，演练记录归档；
- [ ] 日志与工单中无密钥、token、密码明文。
