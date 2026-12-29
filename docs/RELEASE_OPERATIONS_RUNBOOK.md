# FamilyVault 发布运行手册（Release Operations Runbook）

本手册覆盖正式发布前验收要求的运维流程：环境变量清单、首次部署、数据库迁移、媒体备份与恢复、密钥轮换、版本回滚、灾难恢复演练。所有示例命令只用于受控环境；涉及真实数据时必须先备份并在隔离副本上演练。

> 安全底线：不把 `JWT_SECRET`、`MEDIA_SECRET`、管理员密码、邀请码、API Key、PAT 写入仓库、工单或聊天记录；不在生产环境直接执行会覆盖数据或媒体文件的命令。

## 1. 环境变量清单

所有变量均可通过进程环境或 `.env` 文件提供（`server/.env.example` 为模板）。相对路径按 `server/` 目录解析，例如 `../data/database.sqlite` → `<仓库>/data/database.sqlite`；在 Docker 镜像内仓库根为 `/app`。

### 1.1 不同部署模式下 `.env` 的读取位置

`server/src/config/env.js` 启动时按以下顺序调用 `dotenv.config({ override: false })`：

1. 当前工作目录下的 `.env`（`process.cwd()/.env`）；
2. 服务端目录的 `server/.env`（相对 `server/src/config/env.js` 解析）。

`override: false` 且进程已注入同名环境变量时，**进程环境变量始终优先**；后加载的文件不会覆盖已有值。不同部署模式的差异：

| 部署模式 | 启动命令示例 | 读取的 `.env` |
|---|---|---|
| 本地开发（仓库根） | `npm run dev`（`cwd` = 仓库根） | `<仓库>/.env`，随后 `server/.env`（推荐维护 `server/.env`） |
| 本地生产（仓库根） | `NODE_ENV=production node server/src/app.js` | `<仓库>/.env`，随后 `server/.env`；进程环境变量优先 |
| 本地生产（server 目录） | `cd server && NODE_ENV=production node src/app.js` | 仅 `server/.env`（`cwd` 即 `server/`，两次候选均指向它），**不会读取仓库根 `.env`** |
| Docker Compose | `docker compose up -d` 或 `docker compose --env-file server/.env up -d` | Compose 仅用 `.env` / `--env-file` 做 `docker-compose.yml` 中的 `${VAR}` 插值；容器内应用只收到 compose `environment:` 显式列出的变量（当前为 `NODE_ENV`、`JWT_SECRET`、`MEDIA_SECRET`、`ADMIN_*`、`INITIAL_INVITATION_CODE`、AI Key 等），不会自动读取 `server/.env` 中的 `DATABASE_PATH`/`UPLOAD_DIR`/`MEDIA_BACKUP_DIR`（容器固定使用 `/app/data/...` 与命名卷） |
| Staging 脚本 | `node scripts/staging.mjs start --root <dir>` | 不读取仓库 `.env`；由 staging state 显式注入独立路径与密钥，并清除外层同名变量 |

Docker Compose 插值优先级：当前 shell 环境变量 > `--env-file` 指定的文件 > 项目根目录 `.env`；若同时存在多个来源，请确认实际生效值（不要用 `docker compose config` 把密钥打印到共享终端/日志）。

| 变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `PORT` | 否 | `3000` | HTTP 监听端口（`startServer()` 参数可覆盖） |
| `NODE_ENV` | 生产必填 | `development` | 生产必须为 `production`：启用强密钥门禁并托管 `client/dist` |
| `DATABASE_PATH` | 否 | `<repo>/data/database.sqlite` | SQLite 数据库路径；写入采用临时文件 + fsync + `.bak` 轮换 + 原子 rename；当前 Schema v3（含 `auth_sessions` 登录会话表） |
| `UPLOAD_DIR` | 否 | `<repo>/data/uploads` | 媒体源文件目录（只存媒体二进制，不再公开静态访问） |
| `MEDIA_BACKUP_DIR` | 否 | `<repo>/data/media-archive` | 媒体不可变备份目录，布局 `<familyId>/<sha256>/<filename>` |
| `MAX_FILE_SIZE` | 否 | `104857600`（100MB） | 上传单文件最大字节数；超出返回 413 `file-too-large` |
| `PUBLIC_BASE_URL` | 否（生产使用外部 ASR 时推荐） | 空 | 服务端自有公网地址（如 `https://vault.example.com`），用于拼接供第三方 ASR 拉取的媒体绝对 URL。**第二十阶段起严格校验**：仅允许 `http/https`、不得含凭据/路径/查询/片段/通配主机；配置非法时拒绝外部 ASR 转写（fail-closed，不回退请求头）。未配置时的动态来源仅受 trust proxy 控制并受 `ALLOWED_HOSTS` 约束；生产环境未配置 `PUBLIC_BASE_URL` 且未配置 `ALLOWED_HOSTS` 时跳过外部 ASR 转写（上传/播放/备份不受影响） |
| `ALLOWED_HOSTS` | 否 | 空 | 动态解析自有来源时允许的 Host 白名单（逗号分隔 `host[:port]`，如 `vault.example.com,vault.internal:8080`）。不允许通配符、路径、凭据；仅在未配置 `PUBLIC_BASE_URL` 时使用，且 `trust proxy` 为假时忽略 `X-Forwarded-Host`，为真时仅采信首个 `X-Forwarded-Host` 并仍须命中白名单 |
| `SHARE_CODE` | 否 | 空 | 仅当托管网关要求 `sharecode` 时配置，不提交真实值 |
| `JWT_SECRET` | 生产必填 | 开发模式进程内随机 | 至少 16 位强随机，缺失/弱值/占位值拒绝启动；生成 `openssl rand -hex 32` |
| `MEDIA_SECRET` | 生产必填 | 开发模式由 JWT 域分离派生 | 媒体签名独立密钥，不得与 `JWT_SECRET` 相同；生成 `openssl rand -hex 32` |
| `ADMIN_USERNAME` | 否 | `admin` | 首次启动创建的管理员用户名 |
| `ADMIN_PASSWORD` | 首次部署必填 | 无（缺失拒绝启动） | 数据库无用户时必须显式配置；生产至少 16 位且不得为弱/占位口令，缺失/过弱拒绝启动且不创建空库；不写入启动/错误日志，不随机生成打印；已有用户的数据库升级/重启可省略 |
| `INITIAL_INVITATION_CODE` | 首次部署必填 | 无（缺失拒绝启动） | 数据库无用户时必须显式配置 6-64 位 `[A-Z0-9_-]`（自动转大写）；不写入日志，不随机生成打印；已有用户但无可用邀请码且未配置时仅告警并提示管理员登录后生成；已有用户数据库升级/重启可省略 |
| `TRUST_PROXY` | 否 | `false` | Express `trust proxy` 配置。默认不信任 `X-Forwarded-For`（防伪造 IP 绕过登录限流）；仅当部署在明确反向代理后设置代理跳数（1-10）或逗号分隔 IP/CIDR；`true`/`*`/`on` 等全信任值及非法格式会被拒绝并导致启动失败（fail-closed，不会静默降级为全信任） |
| `CORS_ALLOWED_ORIGINS` | 否 | 空 | 额外允许的跨域前端来源，逗号分隔完整 origin（如 `https://vault.example.com`）；不支持 `*`/通配主机/带路径或凭据的 URL；默认允许同源与生产最小移动端来源（`https://localhost`、`capacitor://localhost`），明文 `http://localhost` 与 Vite 本地端口仅非生产环境允许；`PUBLIC_BASE_URL` 必须严格合法（生产要求 https），非法配置直接拒绝启动/请求，其 origin 自动加入白名单 |
| `AUTH_TRANSPORT` | 否 | `bearer` | 认证传输模式：`bearer`（默认，仅 Authorization/X-Auth-Token）、`cookie`（仅 `__Host-` HttpOnly 会话 Cookie + CSRF 双提交）、`both`（双轨过渡，冲突拒绝）。**生产默认保持 `bearer`**；当前 `docker-compose.yml` 未透传该变量，切换模式需同步修改部署清单并完成跨平台验收（见第 32、33 节） |
| `AUTH_COOKIE_ROLLOUT_ACCEPTED` | 否 | `false` | 生产启用 `cookie`/`both` 的强制显式门禁；未设为 `true` 时 `assertSecurityConfig()` 拒绝启动（fail-closed）。R48 发布准备阶段不启用 Cookie 模式 |
| `AUTH_COOKIE_SECURE` | 否 | `true` | Cookie 仅 HTTPS 传输；生产禁止设为 `false` 或非法值，否则拒绝启动；仅非生产隔离验收可关闭（此时 Cookie 名去掉 `__Host-` 前缀） |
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

> 运行时要求：Node.js >= 24.0.0（`engines.node >= 24.0.0`，仓库根 `.nvmrc` 固定为 `24`）。LTS 状态（依据 `nodejs/Release` 官方排期）：Node 24 LTS 处于 Maintenance 阶段（2025-10-28 进入 LTS，2026-10-20 进入维护期，2028-04-30 结束），Node.js 26 为当前 Active LTS（2026-10-28 进入 LTS）。生产 Docker 镜像与 GitHub Actions 主构建仍固定 Node.js 24，CI 运行时兼容矩阵同时验证 Node.js 24 与 Node.js 26；未完成完整发布验收前不得直接把生产 Docker 镜像升级到 Node 26。Node.js 20 已于 2026-04-30 停止维护，不得继续用于正式发布。

### 2.1 推荐：Docker Compose

1. 准备主机：安装 Docker / Docker Compose，建议由反向代理（Nginx/Caddy）提供 HTTPS 并仅暴露 443。
2. 拉取代码并固定发布提交（在仓库根目录执行 compose 命令）：
   ```bash
   git fetch origin
   git checkout <release-sha>
   ```
3. 配置环境变量文件（二选一，勿提交真实值，权限建议 `chmod 600`）：
   - **方式 A（推荐，Compose 默认）**：项目根目录 `.env`
     ```bash
     cp server/.env.example .env
     # 编辑 .env：将 JWT_SECRET、MEDIA_SECRET 改为 openssl rand -hex 32 生成的独立强随机值；
     # 首次部署还必须设置 ADMIN_PASSWORD（>=16 位强密码）与 INITIAL_INVITATION_CODE（6-64 位 A-Z0-9_-）；
     # NODE_ENV 由 compose 固定为 production
     chmod 600 .env
     ```
     注意：`server/.env.example` 中的相对路径（`../data/...`）只对本地 Node 启动有意义；compose 容器内固定使用 `/app/data/...` 与命名卷，除非在 `docker-compose.yml` 中显式增加对应 `environment`/`volumes`。
   - **方式 B**：使用 `server/.env` 并通过 `--env-file` 显式指定：
     ```bash
     cp server/.env.example server/.env
     # 编辑 server/.env：填入独立强随机 JWT_SECRET / MEDIA_SECRET，以及首次部署必需的 ADMIN_PASSWORD / INITIAL_INVITATION_CODE
     chmod 600 server/.env
     ```
     之后所有 compose 命令都带 `--env-file server/.env`：
     ```bash
     docker compose --env-file server/.env up -d --build
     docker compose --env-file server/.env ps
     docker compose --env-file server/.env logs --tail=200 familyvault
     ```
   - 也可以在 shell 中 `export JWT_SECRET=$(openssl rand -hex 32)`、`export MEDIA_SECRET=$(openssl rand -hex 32)`（shell 变量优先于 `.env`/`--env-file`，注意不要留在共享历史中）。
   - Compose 只把 `docker-compose.yml` 的 `environment:` 中列出的变量注入容器；修改 `.env`/`server/.env` 后需 `up -d --force-recreate` 或重建容器才会生效。
4. 启动：
   ```bash
   # 方式 A（根目录 .env）：
   docker compose up -d --build
   docker compose ps
   docker compose logs --tail=200 familyvault

   # 方式 B（server/.env）：
   # docker compose --env-file server/.env up -d --build
   # docker compose --env-file server/.env ps
   # docker compose --env-file server/.env logs --tail=200 familyvault
   ```
5. **安全交付首次凭证**：首次启动（数据库无任何用户）要求显式提供 `ADMIN_PASSWORD` 与 `INITIAL_INVITATION_CODE`；缺失、格式错误或生产弱口令时服务直接拒绝启动且不会创建空数据库。凭证请通过受控 `.env`（`chmod 600`）、Compose 环境或密钥管理注入并妥善保存；**启动日志与错误日志不会打印管理员密码或初始邀请码**（只输出「首次部署已完成：已创建初始管理员账号（凭证来自环境变量，不写入日志）」）。若忘记密码，不要删除数据卷（会丢失全部数据），应停服后按密钥轮换/管理员重置流程处理或离线校验重置。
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
9. 镜像构建与容器运行约束（当前 `Dockerfile`/`docker-compose.yml`）：
   - 多阶段构建：`node:24-alpine` 构建阶段安装全部依赖并执行 `npm run build --workspace=client` 生成前端产物；运行阶段仅执行 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts --no-audit --no-fund` 安装 **server workspace 的生产依赖**，复制 `server/` 与构建出的 `client/dist`，启动命令 `node server/src/app.js`；服务端从 `/app/client/dist` 托管前端静态文件（镜像内不含 `client/src` 源码）。
   - 持久化：`/app/data` 挂载命名卷 `familyvault-data`，同时覆盖 `database.sqlite`（及 `.bak`）、`uploads/`、`media-archive/`；不要只挂载其中某个子目录而漏掉其他数据。
   - 密钥门禁：`docker-compose.yml` 对 `JWT_SECRET`、`MEDIA_SECRET` 使用 `${VAR:?...}` 必填校验；缺少任一密钥时 `docker compose up` 直接失败且不会创建容器；不要把密钥写入镜像、`docker-compose.yml` 或提交到仓库。
   - 健康检查：镜像 `HEALTHCHECK` 与 compose `healthcheck` 均请求 `GET /api/health`；`docker compose ps` 应显示 `healthy`。
   - 运行镜像依赖隔离（第十四阶段优化）：运行阶段只安装 `server` workspace 的生产依赖，不再携带 `client` workspace 的 `vue`/`vant`/`d3`/`leaflet`/`pinia`/`vue-router`、`@capacitor/core`/`@capacitor/android`/`@capacitor/cli` 及其 `@ionic/*`/`native-run`/`tar`/`xml2js` 移动端工具链、`@tencent-ai/workbuddy-cloud-sdk`、`typescript` 等客户端依赖（`vite`/`playwright`/`concurrently` 等 devDependencies 原本也不安装）。`server` 生产依赖闭包在 `package-lock.json` 中均无 `hasInstallScript` 安装脚本，故 `--ignore-scripts` 不会遗漏构建步骤；服务端依赖（`express`/`sql.js`/`bcryptjs`/`jsonwebtoken`/`axios`/`cors`/`dotenv`/`multer`/`node-cron`）仍解析到 `/app/node_modules`，`sql.js` 的 `sql-wasm.wasm` 随包就位。隔离实测：优化前 `npm ci --omit=dev` 安装 307 个包（`node_modules` 约 120.7MB，文件 7856 个）；优化后安装 127 个包（约 36.58MB，文件 1427 个），npm 安装包数减少 180 个，`node_modules` 文件体积减少约 84.12MB（−69.7%）。CI `docker-deploy-acceptance` 会在真实镜像内断言无客户端工具链且 `sql.js` WASM/`bcryptjs`/`jsonwebtoken` 可运行（真实镜像实测通过，镜像体积由 138MB 降至 91MB，见验收报告）。
   - CI Actions 运行时（第十四至十六阶段升级）：`.github/workflows/ci.yml` 三个 Job（`build-and-smoke`、`android-build-acceptance`、`docker-deploy-acceptance`）统一使用 `actions/checkout@v6` 与 `actions/setup-node@v7`（均为 `node24` Action 运行时，消除 Node 20 Action 运行时警告）；Android 构建 Job 另使用 `actions/setup-java@v6`（Temurin JDK 21，Capacitor 9 要求 `JavaVersion.VERSION_21`），`build-and-smoke` 与 `android-build-acceptance` 的 `cache: npm` 配置，Docker Job 保持无缓存；`node-version: 24` 保持不变。Runner 最低要求：`actions/setup-node@v7` 需 Actions Runner >= `v2.327.1`，`actions/checkout@v6` 的 node24 运行时需 >= `v2.327.1`（其容器 Action 凭据特性需 >= `v2.329.0`）；GitHub 托管 `ubuntu-latest` 满足要求（预装 Android SDK Platform 37.x 与 Build-Tools 37.0.0，Android Job 仅校验其存在），自托管 Runner 需先升级并具备 JDK 21 与 Android SDK（Platform 37.x / Build-Tools 37.x）。

#### 2.1.1 Docker 真实部署验收（镜像构建 + 容器重启持久化）

在具备 Docker 与 Docker Compose v2 的主机/CI runner 上执行：

```bash
node scripts/docker-acceptance.mjs
# 或 npm run docker:acceptance
```

该脚本会真实构建镜像并以唯一 Compose project（`fvci-*`）启动容器，所有资源均在唯一 project 名下，使用随机独立 `JWT_SECRET`/`MEDIA_SECRET`/管理员密码/邀请码与独立主机端口，不读取仓库 `.env`、不打印密钥，失败时也会清理；CI 另有 `if: always()` 兜底清理步骤（只按本次状态文件中的唯一 project 清理）。验收项：

1. `docker compose config` 校验（唯一项目名、独立端口、命名卷、健康检查配置）；
2. `docker compose build` 真实多阶段镜像构建（前端产物 + 仅 server workspace 生产依赖）；
2b. 容器内依赖隔离校验：`express`/`sql.js`/`bcryptjs`/`jsonwebtoken`/`axios`/`multer`/`node-cron` 等 9 项服务端依赖齐全且 **Multer 版本 >= 2.5.0、node-cron 版本 >= 4.6.0（且零依赖、容器内无 uuid）**，`vue`/`vant`/`@capacitor`/`vite`/`@ionic` 等客户端工具链不存在，`sql.js` WASM 初始化与查询、`bcryptjs`、`jsonwebtoken` 运行正常，且 `client/dist` 存在、`client/src` 不存在；
3. 缺少 `JWT_SECRET`、缺少 `MEDIA_SECRET` 时 `compose up` 均按预期失败且不创建容器；
4. 启动容器并等待 Docker 健康检查 `healthy`、`/api/health` 返回 `ok`、首页 200 且由服务端托管；
5. 注册、登录、写入并读回家庭数据；
6. 上传真实 PNG、签名 URL 下载校验 SHA-256、`POST /api/upload/backup` 备份、`/api/upload/integrity` 完整性检查、非法类型上传 415 且无残留、删除验收上传文件后 `POST /api/upload/restore` 从备份恢复并校验哈希，并校验容器内 `database.sqlite`、`uploads/`、`media-archive/` 文件哈希；
7. `docker compose down`（保留命名卷）后重新 `up -d`，验证新容器实例仍可登录、读回家庭数据、媒体下载与完整性一致；
8. 检查容器日志与临时状态文件不含密钥；清理本次唯一 project 的容器、网络、命名卷并确认无残留。

CI 工作流中的 `docker-deploy-acceptance` Job 执行 `node scripts/docker-acceptance.mjs`；本地无 Docker 环境时不得用静态配置检查替代，应在具备 Docker 的 CI/主机上实际运行并记录运行链接。

### 2.2 非 Docker（Node 24 LTS 推荐，Node 26 亦在 CI 兼容矩阵内）

```bash
npm ci --no-audit --no-fund
npm run build
# 推荐：在仓库根使用 server/.env（相对路径按 server/ 解析）或 server/.env；
# 也可直接 export；进程环境变量优先于 .env
export NODE_ENV=production
export JWT_SECRET=$(openssl rand -hex 32)
export MEDIA_SECRET=$(openssl rand -hex 32)
export ADMIN_PASSWORD='<强密码：至少16位，非弱口令>'
export INITIAL_INVITATION_CODE='<6-64位 A-Z0-9_->'
node server/src/app.js
```

说明：上述命令在仓库根执行，会读取 `<仓库>/.env` 与 `server/.env`（若存在）；若改为 `cd server && NODE_ENV=production node src/app.js`，则只读取 `server/.env` 与进程环境变量，不读取仓库根 `.env`。应用会先执行启动门禁 `assertSecurityConfig()`（生产缺密钥/弱密钥直接拒绝启动），再加载数据库、执行幂等建表/迁移、种子管理员与邀请码、启动时回填历史媒体 SHA-256，最后落盘启动；任一启动落盘失败会直接抛错退出，不带未持久化状态假装成功。

## 3. 数据库迁移步骤

数据库为单文件 SQLite（sql.js 载入内存后原子落盘），Schema 迁移只做幂等建表/增量加列，不删除、不改写既有业务数据。

### 3.1 Schema 版本与迁移机制

- **当前 Schema 版本：`CURRENT_SCHEMA_VERSION = 3`**（定义于 `server/src/models/schema.js`）。
- **版本记录**：SQLite 文件头 `PRAGMA user_version` 保存当前版本；`schema_migrations(version, description, applied_at)` 审计表记录已应用迁移。
- **版本定义**：
  - 版本 1（基线）：引入版本控制前的旧库（`user_version = 0`）按基线 v1 处理；
  - 版本 2：纯增量迁移——为旧库 `media_files` 增加 nullable 的 `sha256 TEXT` 列、补建 `family_join_archives` 表与索引；缺失的基线表由 `CREATE TABLE IF NOT EXISTS` 补齐；
  - 版本 3：纯增量迁移——新增 `auth_sessions` 表（会话绑定媒体授权的可撤销凭证，仅存 `sha256(sid)`）与索引；v1/v2 旧库启动时自动补齐，不改写既有业务数据。
- **事务与失败语义**：启动时 `applySchema()` 在 `BEGIN IMMEDIATE ... COMMIT` 单个 SQLite 事务内执行建表、按版本顺序执行未应用迁移、写入 `schema_migrations` 并更新 `user_version`。任一步失败立即 `ROLLBACK` 并中止启动；由于启动流程在 `applySchema()` 成功前不会调用数据库保存，磁盘上的原数据库文件保持不变，**不会产生半完成数据库**。失败后修复原因即可重试。
- **幂等**：数据库已处于目标版本时跳过迁移函数（版本 2/3 迁移本身也逐列/逐表检查），重复启动不会重复执行迁移、不会重复写入审计记录，既有数据不变。
- **拒绝降级**：若数据库 `user_version` 高于当前代码支持的 `CURRENT_SCHEMA_VERSION`（例如用旧代码启动新库），`applySchema()` 直接抛错拒绝启动，不修改数据库；需改用匹配版本或按 3.4 节恢复升级前快照。
- **历史媒体 SHA-256 回填**（数据级迁移）：Schema 迁移本身只补列，历史媒体记录的 `sha256` 仍为 NULL；启动时 `backfillHistoricalMediaHashes()` 读取真实文件校验后回填，失败不阻断启动、不伪造哈希、已有非空 SHA-256 绝不覆盖（详见本节下方与第 4 节）。

### 3.2 自动迁移（随启动执行）

1. `applySchema()` 在单事务内完成建表、版本迁移与 `user_version` 更新（见 3.1）；
   - `SCHEMA_SQL` 只执行 `CREATE TABLE IF NOT EXISTS` 与索引创建，不删除/覆盖既有表；
   - `applySchemaMigrations()`（版本 2）检测 `media_files.sha256` 缺失时执行 `ALTER TABLE media_files ADD COLUMN sha256 TEXT`，并 `CREATE TABLE IF NOT EXISTS family_join_archives`（均由事务保护、幂等）；
   - 版本 3 迁移执行 `CREATE TABLE IF NOT EXISTS auth_sessions` 及索引（同样由事务保护、幂等）；数据库校验（`inspectDatabaseBuffer`）对 `user_version>=3` 额外要求 `auth_sessions` 表与关键列存在；旧版登录令牌因缺少会话 `sid` 声明在升级后失效，用户需重新登录一次；
   - `seedInitialData()` 仅在无用户时创建管理员/邀请码；已有用户但无可用邀请码时补一个有效邀请码；
   - `ensureFamilies()` 为早期无家庭账号补建家庭；
   - 启动时调用 `backfillHistoricalMediaHashes()` 为 `sha256 IS NULL/空` 的历史媒体记录回填真实内容哈希（失败不阻断启动、不伪造哈希）；
   - 历史媒体回填使用单个只读文件句柄完成 `lstat` 拒绝符号链接/非普通文件、`fstat` 身份与元数据核对、读取真实内容 SHA-256 以及读取后再次 `fstat` 复核；文件在检查或读取期间被替换/修改（`source-changed`）时拒绝回填，已有非空 SHA-256 绝不覆盖。

### 3.3 发布前预检、正式迁移与验证

2. **发布前预检（必须复制数据库、uploads、media-archive 三份副本，脚本只操作副本）**：
   ```bash
   # 在仓库根目录执行；PREFLIGHT 为系统临时目录中新建的副本目录，不触碰生产原文件
   PREFLIGHT=$(mktemp -d "${TMPDIR:-/tmp}/fv-migration-preflight-XXXXXX")
   cp data/database.sqlite "$PREFLIGHT/database.sqlite"
   cp -R data/uploads "$PREFLIGHT/uploads"
   mkdir -p "$PREFLIGHT/media-archive"
   if [ -d data/media-archive ]; then cp -R data/media-archive/. "$PREFLIGHT/media-archive/"; fi
   # 可选：复制 .bak 作为对照；迁移脚本只读取副本路径
   if [ -f data/database.sqlite.bak ]; then cp data/database.sqlite.bak "$PREFLIGHT/database.sqlite.bak"; fi

   DATABASE_PATH="$PREFLIGHT/database.sqlite" \
   UPLOAD_DIR="$PREFLIGHT/uploads" \
   MEDIA_BACKUP_DIR="$PREFLIGHT/media-archive" \
   NODE_ENV=production \
   node server/src/scripts/backfill-media-hashes.js
   STATUS=$?
   echo "exit=$STATUS"
   # 确认副本目录路径后按精确路径清理：echo "$PREFLIGHT"; rm -rf -- "$PREFLIGHT"
   ```
   预检必须同时复制 `uploads` 与 `media-archive`，并将三个路径都指向副本；不得把 `DATABASE_PATH`/`UPLOAD_DIR`/`MEDIA_BACKUP_DIR` 指向生产目录运行维护脚本。退出码：`0` 全部成功或无需回填；`2` 存在无法回填的记录（如源文件缺失、大小不一致、路径不安全/符号链接/非普通文件、文件在检查或读取期间变化）；`3` 持久化或 IO 失败；`1` 脚本异常。
3. **正式迁移步骤**：
   - 先对 `data/` 做完整只读快照（数据库 + `uploads/` + `media-archive/`）；
   - 按第 2 节步骤发布新版本并观察启动日志：历史媒体回填成功/失败数量、数据库恢复结果（如触发自动恢复会输出 `database_recovered` 结构化日志）；启动日志不打印管理员密码或初始邀请码；
   - 若日志提示回填未全部完成，记录失败文件名与原因（多为源文件缺失/大小不一致/检查期间变化），修复源文件后重跑显式维护任务（在仓库根目录执行，显式使用绝对路径避免相对路径解析歧义）：
     ```bash
     NODE_ENV=production \
     DATABASE_PATH="$PWD/data/database.sqlite" \
     UPLOAD_DIR="$PWD/data/uploads" \
     MEDIA_BACKUP_DIR="$PWD/data/media-archive" \
     node server/src/scripts/backfill-media-hashes.js
     ```
     该任务只读源文件，成功项在单事务内经持久化边界落盘；写盘失败返回非 0 且内存回滚，可安全重试；重复执行幂等，已有非空 SHA-256 绝不覆盖。
4. **迁移验证**：启动后 `GET /api/health`、管理员登录、`GET /api/family`、`GET /api/upload/integrity` 检查 `summary.integrityFailed`；如存在 `missing/hash-mismatch` 记录，家庭切换时会被有意阻断，需按第 4 节修复或从离线副本补齐后再切换。

### 3.4 跨版本兼容性与回滚边界

**支持向前兼容（已由自动化测试与真实进程验收覆盖）**：

- 旧版本数据库 fixture（Schema v1：`user_version=0`、`media_files` 无 `sha256` 列、无 `family_join_archives` 表、无 `auth_sessions` 表、旧用户/家庭/家庭数据/历史媒体记录）→ 新版本代码启动后自动在事务内升级到 v3；旧用户可登录、旧家庭与家庭数据完整、媒体记录保留并由真实文件回填 SHA-256，登录会话写入 `auth_sessions`；
- v2 旧库（`user_version=2`、无 `auth_sessions` 表）→ 自动补齐会话表与索引，旧数据完整保留（`server/tests/schema-migration-compat.test.mjs` 覆盖）；
- 重复启动幂等：不重复执行迁移函数、`schema_migrations` 不增加记录、旧数据与新写入数据保持一致；
- 迁移失败/不兼容版本（`user_version` 高于当前支持版本）拒绝启动且磁盘原文件字节不变，不产生半完成数据库；
- 新代码在 v3 结构上继续读写旧数据与升级后数据。

**不支持直接回滚 / 需要停机快照**：

- **不支持降级 Schema**：不得手工删除列/表或把 `user_version` 改小来“退回”旧结构；新代码遇到 `user_version > CURRENT_SCHEMA_VERSION` 会拒绝启动。
- **应用回滚与 Schema 回滚区分**：当前 v1→v2→v3 均为纯增量（新增 nullable 列与独立表），旧二进制读取 v3 数据库时忽略新增列/表，通常可作为应用回滚的临时措施；但需注意旧代码不识别会话撤销，回滚期间已撤销会话的媒体链接可能重新可用，且这**不是** Schema 可逆承诺，回滚期间应避免依赖新列/新表的写入并尽快验证，下一版迁移不得假定可逆。
- **未来任何破坏性/重写数据的迁移**：必须按以下流程执行，不满足则不得发布——
  1. 停机并完整快照 `database.sqlite`（含 `.bak`）+ `uploads/` + `media-archive/`（同时间点、离线校验可读）；
  2. 仅以新版本前滚执行迁移并验证；
  3. 回滚只能从升级前同时间点快照同时恢复数据库、`uploads/` 与 `media-archive/`（不能只回滚代码或只恢复数据库）；
  4. 在迁移发布说明中明确列出不兼容旧版本的行为与恢复步骤，禁止假设迁移可逆。
- 当前阶段明确：`v1 → v2 → v3` 均为向前兼容的增量迁移，支持自动升级与重复启动幂等；**不支持直接 Schema 降级/手工回退**，跨大版本破坏性迁移（如未来 v4+）尚未覆盖，发布前必须补齐对应快照/回滚演练。

### 3.5 跨版本升级验收命令

```bash
# 单元/集成：Schema 版本控制、旧版本 fixture 升级、重复启动幂等、失败回滚、降级拒绝
node --test server/tests/schema-migration-compat.test.mjs

# 真实服务进程端到端：旧版 fixture 数据库 + 历史媒体 → 新版本代码启动升级 → 读写验证 → 重启幂等 → 失败场景无半完成库
npm run upgrade:acceptance
```

`npm run upgrade:acceptance` 在系统临时目录执行并输出逐项 `[PASS]` 与 `UPGRADE_ACCEPTANCE_RESULT={"ok":true,...}`（失败退出码非 0）；fixture 位于 `server/tests/fixtures/legacy-schema-v1.sql`，只使用测试专用账号与弱口令，不访问生产数据库。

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
   - 失败返回 409 或 503，`reason: media-backup-failed` 且逐项给出失败原因：`missing-recorded-sha256`（历史记录未回填 SHA-256，先执行第 3 节维护任务）、`source-missing`/`source-size-mismatch`/`source-hash-mismatch`/`source-unreadable`（源文件异常，先修复/取证）、`backup-conflict`（目标已有不同内容备份，绝不覆盖）、`backup-io-error`/`backup-verification-failed`（磁盘/权限/校验/目录持久化异常，先排查存储）；
   - 任一记录失败整体 `ok:false`，已成功备份的不可变副本保留，修复后可重试且幂等；
   - **第二十五阶段起目录持久化严格 fail-closed**：临时文件 fsync 后经硬链接不覆盖落位，落位后对目标目录执行严格 `syncDirectoryStrict()`（目录 open/fsync/close 任一步失败即返回失败，`backup-io-error` + `directorySyncFailed:true`、`directorySyncStage`、`errorCode`、`directorySyncUnsupported`；不会再出现 best-effort 吞错后返回 `ok:true`）。支持目录 fsync 与硬链接的文件系统才可完成备份；不支持时明确失败并拒绝宣称成功，目标目录 fsync 失败会回滚本次刚创建的链接。
   - **第二十六阶段起句柄/清理/符号链接严格 fail-closed**：备份源文件或临时文件 `closeSync()` 失败明确失败并带 `fileCloseFailed:true`、`fileCloseErrorCode`、`fileCloseTarget`（原始读写/fsync 异常保留，close 失败仅附加 `secondaryErrors`）；仅临时文件 `unlink` 成功才报告 `tempCleaned:true`，失败记录 `tempCleaned:false`、`tempCleanupFailed:true`、`tempCleanupError`、`tempCleanupErrorCode`（`ENOENT` 另带 `tempAlreadyAbsent:true`）；落位后临时清理失败返回 `ok:false`、`reason:"backup-io-error"` 且保留已验证目标（`placed:true`、`destinationPersisted:true`）；目录 fsync 失败回滚链接时若 unlink 失败记录 `destinationRolledBack:false`、`destinationRollbackFailed:true`、`destinationRollbackError`、`destinationRollbackErrorCode`；源/目标目录链任何一级为符号链接（含 Windows junction）或非真实目录时拒绝备份，返回 503 `backup-io-error`、`directorySymlinkRejected:true`、`directorySymlinkPath`、`errorCode:"ESYMLINK"`。

### 4.2 恢复（仅当前家庭；不覆盖已有不同内容文件）

```bash
curl -sf -X POST http://127.0.0.1:3000/api/upload/restore \
  -H "Authorization: Bearer $TOKEN"
```

- 恢复前逐项校验备份真实 SHA-256，再经临时文件校验后不覆盖落位；
- 已有且哈希一致的文件视为幂等成功（`already-present`）；目标位置存在不同内容时返回 409 `restore-target-conflict`，绝不覆盖；
- 备份缺失返回 404 `backup-missing`；备份内容不一致返回 409 `backup-hash-mismatch`（拒绝恢复且不写目标）；无已记录 SHA-256 返回 409 `missing-recorded-sha256`；IO/校验/目录持久化异常返回 503。
- **严格目录持久化**：恢复同样以临时文件 + fsync + 哈希校验 + 硬链接不覆盖落位，并在新建恢复目录层级后按父目录→各新建目录顺序严格 fsync、落位后严格 fsync 目标目录；任何目录 open/fsync/close 失败都会明确失败并回滚本次新建的目标链接（`destinationRolledBack`），已有目标一致时的幂等成功也需严格 fsync 目标目录。恢复失败不会删除或修改原始备份。
- **第二十六阶段恢复异常路径**：恢复前预先校验备份来源目录链与目标目录链（`allowMissing` 仅允许尾部不存在，已存在层级必须为真实目录），在“已有目标一致”的幂等分支之前拒绝任何符号链接（`directorySymlinkRejected:true`、`directorySymlinkPath`、`errorCode:"ESYMLINK"`），防止通过符号链接目录向外写入或伪报幂等成功；临时文件/备份读取的 `closeSync` 失败、临时文件清理失败、回滚链接失败均按与备份一致的字段明确失败，不覆盖已有目标文件、不删除或改写原始备份。
- **损坏文件处置**：先保留证据，不直接删除/覆盖。将损坏文件重命名隔离（如 `mv <uploadDir>/<file> <uploadDir>/<file>.corrupt-evidence`），确认 `integrity` 报告 `missing` 后调用 `/restore`；恢复完成再核对 `GET /api/upload/integrity` 全部 `ok`。若需人工从离线副本补齐，必须校验 SHA-256 后再放入 `uploadDir` 并确认所有记录一致。
- **与数据库一致性**：媒体文件与 `media_files` 记录、`family_data` 必须成对备份。建议周期 = 数据库快照（含 `.bak`）+ `uploads/` 只读副本 + `media-archive/` 只读副本，并按 `GET /api/upload/manifest` 对账；媒体备份接口不替代数据库备份。注意 `database.sqlite.bak` 仅是上一次成功保存的上一代版本，不是长期多代备份。

### 4.3 建议运维节奏

- 每日：数据库文件与 `.bak` 离线/异地复制；对活跃家庭调用 `/integrity` 抽查；
- 每周或上传高峰后：对每个家庭调用 `/backup`，检查全部 `verified`；
- 发布/切换家庭前：确认 `integrity` 无 `integrityFailed`，避免切换被有意阻断；
- 备份目录只增不减时，清理必须按保留策略离线审批，禁止用脚本直接覆盖/删除生产媒体源文件。

### 4.4 上传链路安全边界（第十五阶段：Multer 2.5.0）

- **依赖版本**：`server/package.json` 声明 `multer: ^2.5.0`，`package-lock.json` 与安装版本均为 `2.5.0`（原 `1.4.5-lts.2` 被 npm 标注为受多个已修补漏洞影响并已弃用）；`1.x` 的 10 个旧传递依赖（`concat-stream`/`mkdirp`/`xtend`/`minimist`/`readable-stream` 等）已随升级从锁文件移除，未改动其他依赖版本。
- **上传限制（`server/src/routes/upload.js`）**：`MAX_FILE_SIZE`（默认 100MB，超限 413 `file-too-large`）；`files: 1`、`fields: 20`、`fieldSize: 64KB`、`parts: 24`、`fieldNameSize: 100`、`fieldNestingDepth: 4`、`fieldArrayIndexLimit: 256`。客户端现有图片上传（`image` 字段）与音频上传（`audio` + `duration` 字段）均在这些边界内。
- **类型三重校验**：扩展名 + MIME（`fileFilter` 阶段，拒绝返回 415 `unsupported-media-type`，不落盘）→ 落盘后真实文件魔数（不匹配返回 415 `media-type-mismatch` 并清理本次新文件）→ 扩展名/MIME/魔数三者一致才计算 SHA-256 并登记 `media_files`。
- **异常请求语义**：其余 Multer 限制/字段错误（错误字段名、重复文件、超量字段/过长字段名/嵌套过深/数组下标过大等）返回 400 `upload-error`；畸形 multipart（缺 boundary、非法 part header、截断表单等 busboy 解析错误）返回 400 `malformed-multipart`；客户端主动断开返回 `upload-aborted`（连接已关闭时不写响应），绝不落入未处理异常导致进程退出。
- **清理与资源释放**：Multer 2.5.0 在文件超限、类型拒绝、重复文件、畸形请求、客户端中断等路径会等待写入流关闭并删除本次已写入/部分写入的文件；路由层 `cleanupFailedUpload` 只删除本次上传且严格位于 `UPLOAD_DIR` 内、文件名匹配的单个文件；持久化落盘失败返回 503 `persistence-failed` 后同样清理本次新文件。异常/中断请求不会在 `UPLOAD_DIR` 留下孤儿文件，也不会修改既有媒体文件。
- **专项验收**：`node --test server/tests/upload-chain-audit.test.mjs` 覆盖版本一致性、合法图片/音频上传与 SHA-256/签名下载/完整性/备份/恢复、非法类型与伪造魔数、超限 413、恶意 multipart/异常字段/原型污染尝试、上传中断清理与持久化失败清理。
- **依赖审计现状（第十五阶段记录）**：`npm audit` 全部依赖 19 项（critical 2 / high 1 / moderate 16）；`npm audit --omit=dev` 6 项（critical 1 / high 1 / moderate 4，均来自 `client` workspace 的 `@capacitor/cli`、`@capacitor/assets`、`vite-plugin-pwa`/`workbox-build` 工具链，不进入运行镜像）；按 `package-lock.json` 解析出的 **server 生产依赖闭包（109 个包）仅剩 2 项 moderate**：`node-cron@3.0.3` 与 `uuid@8.3.2`（`node-cron` 使用 `uuid.v4()` 字符串模式，不经过公告所述 v3/v5/v6 外部 buffer 路径；修复需升级到 `node-cron@4.6.0` 主版本，需单独验证调度 API/行为后再实施）。其余 `uuid@7`/`glob`/`minimatch`/`tar`/`cross-spawn` 均为客户端/构建工具传递依赖；`semver` 已按审计做非破坏性锁文件补丁升级 `7.8.5→7.8.6`（并同步嵌套 `6.3.1→6.3.2`）。详细清单与处置见验收报告。**第十六阶段已对上述剩余 19 项完成定向治理，现状为 0 项，见 4.5。**

### 4.5 依赖安全债务治理与依赖安全门禁（第十六阶段）

**依赖升级清单（仅定向升级，未执行 `npm audit fix --force`）**

| 范围 | 依赖 | 变更前 | 变更后 | 说明 |
|---|---|---|---|---|
| server 运行依赖 | `node-cron` | `3.0.3`（依赖 `uuid@8.3.2`） | `4.6.0`（零依赖） | 移除 `uuid@8.3.2`；生产代码当前未注册任何 cron 任务 |
| client 依赖/构建 | `@capacitor/cli` / `core` / `android` | `8.6.0` | `9.2.0` | 淘汰 `tar@7.5.22`(high) 与旧 `cross-spawn@7.0.6`(critical)；要求 Node >=24，Android 编译 Java 21 |
| client 构建 | `vite` | `5.4.21` | `8.4.4` | 修复 critical RCE 等 9 项；Vite 8 改用 rolldown，不再安装 `esbuild@0.21.5` |
| client 构建 | `@vitejs/plugin-vue` | `5.2.4` | `6.1.2` | 配套 Vite 8 peer 范围 |
| client 构建 | `unplugin-vue-components` | `0.26.0` | `32.1.0` | 消除 `minimatch@9.0.9` 链路，VantResolver 配置不变 |
| 传递（tapezedev 等） | `@trapezedev/project` / `xcode` / `cross-spawn` / `rimraf` / `tar` / `terser` | `7.1.11` / `3.0.1` / `7.0.6` / `6.1.3` / `7.5.22` / `5.51.2` | `7.1.13` / `4.0.0` / `7.1.2` / `6.1.5` / `8.1.9` / `5.51.4` | 定向 `npm update` 锁文件刷新；移除嵌套 `uuid@7.0.3`、`glob@13.0.6` |
| 精确 override（构建/开发工具） | `workbox-build > glob` | `11.1.0` | `15.0.8` | 无上游修复版本；验证 `globSync` API 与真实 PWA 构建（78 条 precache） |
| 精确 override（构建/开发工具） | `nodemon > minimatch` | `10.2.6` | `11.0.18` | 无上游修复版本；验证 nodemon `minimatch`/ignore 匹配行为 |
| 精确 override（开发工具） | `@capacitor/assets > node-html-parser` | `5.4.2`（css-select 4.3.0/css-what 6.2.2） | `9.0.22`（css-select 7.0.0/css-what 8.1.0） | 仅本地图标生成 CLI；验证模块加载与选择器/innerText API |

**node-cron 4.x API 与调度语义变化（已用专项测试验证）**

- 保留默认导出 `schedule(expr, fn, opts)`、`validate`/`validateDetailed`、`parse`；4.x 新增 `createTask`、`getTasks`/`getTask`、`destroy()`、`noOverlap`、命名任务与事件（`execution:started/finished/failed/overlap/skipped` 等）。
- 起始语义：`schedule()` 立即进入调度；v3 的 `scheduled:false` 对应 v4 的 `createTask()`（初始 `stopped`，显式 `start()` 后才触发）。
- 取消语义：`stop()` 暂停且可 `start()` 恢复；`destroy()` 永久销毁并从任务表移除；`getStatus()` 返回 `idle/running/stopped/destroyed`。
- 时区：`options.timezone` 支持 IANA 时区并按 wall-clock 计算（如 `0 0 1 1 *` + `Asia/Shanghai` 的 `getNextRun()` 为 UTC 前一日 16:00）；非法时区抛错。
- 防重入/异常：`noOverlap:true` 时上一轮未结束会跳过重叠触发并发出 `execution:overlap`；回调抛错仅触发 `execution:failed`，不使进程崩溃且后续调度继续。
- 现状核查：`server/src` 当前未导入 `node-cron`、未注册任何定时任务，故本次主版本升级对现有运行时行为无影响；如后续启用，需按上述 v4 语义接入并补充业务级验收。

**依赖安全门禁（CI 阻断）**

- 门禁脚本：`node scripts/dependency-security-gate.mjs`（CI `build-and-smoke` 在 `npm ci` 后、测试前执行；本地 `npm run security:gate`）。
- 阻断规则：
  1. **server 生产依赖闭包出现任何 Critical / High 立即失败**（即使存在 accepted 记录也拒绝）；
  2. 全部依赖中的 Critical / High 必须在 `docs/security/dependency-dispositions.json` 有明确处置记录；未登记则失败；`fixed` 记录若仍出现在当前审计中视为矛盾并失败；
  3. 处置记录必须包含 `package`、`range`、`severity`、`scope`、`dependencyPath`、`advisoryIds`、`fixVersion`、`resolution`、`status`、`remainingRisk`；`accepted` 仅允许非 `server-runtime` 范围并必须写明剩余风险；
  4. `package-lock.json` 与 `package.json`（root/server/client）依赖声明完全一致、锁文件 v3、实际安装版本一致；`overrides` 必须在锁文件解析结果中真实生效；
  5. Dockerfile 运行阶段必须且仅能 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts`，仅从构建阶段复制 `client/dist`，不得复制 `client/` 源码；server 生产闭包不得含客户端/构建依赖或 `hasInstallScript` 安装脚本、不得含 `uuid`。
- 当前审计结果（2026-12-22）：`npm audit` 报告 7 项 high，全部来自当日新发布的 `GHSA-rwwr-mcmf-whxp`（`plist <5.0.1`）及其 Capacitor 同步/资源生成工具链传播（`@capacitor/cli`/`@capacitor/assets`/`@trapezedev/project`/`native-run`/`simple-plist`/`xcode`）；`npm audit --omit=dev` 报告 5 项 high（仅 client 的 `@capacitor/cli` CLI 工具链，不进入客户端运行时产物）；`npm audit --omit=dev --workspace=server` 为 **0**（critical 0 / high 0 / moderate 0）；server 生产依赖闭包 108 包、0 安装脚本、0 critical/0 high、无 `uuid`。
- 处置记录基线：`docs/security/dependency-dispositions.json` 共 26 条 = 第十六阶段基线 19 项（critical 2 / high 1 / moderate 16）全部 `fixed` + 2026-12-22 plist 工具链 7 项 `accepted`（仅 `client-build`/`dev-tool`，写明剩余风险；不引入不兼容 override，待上游适配 plist 5.x 后升级移除）；详细说明见 `docs/security/DEPENDENCY_SECURITY.md`。
- 客户端构建产物校验：`node scripts/verify-client-build.mjs`（`npm run verify:build`；CI 构建后执行）校验带 hash 的 JS/CSS、PWA `sw.js` precache 条目、workbox 运行时、manifest 与 `registerSW.js`。
- Android 构建链路验收：`node scripts/android-build-acceptance.mjs`（CI `android-build-acceptance` Job：`npm run build` → `verify-client-build` → `cap sync android` → `./gradlew assembleDebug` → 解析 APK 校验 manifest/dex/public 资源/capacitor.config.json）；本地无 Android SDK 可执行 `node scripts/android-build-acceptance.mjs --sync-only` 校验 Capacitor 9 布局/工具链/Web 产物同步，不得以 `--sync-only` 替代 CI 真实 Gradle 构建。
- Capacitor 9 Android 工程迁移（第十六阶段，CI 首次真实验收暴露后补齐）：
  - 工具链：Gradle Wrapper `8.14.3 → 9.8.2`（模板 `gradlew`/`gradlew.bat`/`gradle-wrapper.jar` 与 `gradle-wrapper.properties` 同步替换）、AGP `8.13.0 → 9.4.1`、google-services `4.4.4 → 4.5.0`（与 `@capacitor/android@9.2.0` 模块及官方模板一致）。
  - SDK/Java：`variables.gradle` 更新为 Capacitor 9 模板基线 `minSdkVersion 24 → 26`、`compileSdkVersion/targetSdkVersion 36 → 37`、`androidxActivityVersion 1.13.0`/`androidxAppCompatVersion 1.8.0`/`androidxCoreVersion 1.19.1`/`androidxFragmentVersion 1.9.1`/`androidxWebkitVersion 1.17.1`/`androidxWindowVersion 1.5.1`/`cordovaAndroidVersion 15.1.0`；Java 21 编译（CI Temurin 21）。Android Job 在构建前校验 runner 已预装 Android Platform 37.x 与 Build-Tools 37.x（新版 SDK 平台包按次版本命名 `platforms;android-37.0/37.1/37.2`，不存在 `platforms;android-37`，无需在线安装）。
  - Cordova 兼容工程：`settings.gradle` 移除 Cap 8 遗留的静态 `include ':capacitor-cordova-android-plugins'`（Cap 9 仅在存在 Cordova 插件或 `forceCordova` 时由生成的 `capacitor.settings.gradle` 动态引入，否则会评估缺少 `cordova.variables.gradle` 的模板工程并在 `cdvPluginPostBuildExtras` 处失败）；`app/build.gradle` 移除静态 `implementation project(':capacitor-cordova-android-plugins')`（Cap 9 由 `capacitor.build.gradle` 按 Cordova 开关注入），保留 `apply from: 'capacitor.build.gradle'` 与项目签名/aaptOptions 配置；release 的默认 ProGuard 文件由 AGP 8/9 已移除的 `proguard-android.txt` 改为 `proguard-android-optimize.txt`。
  - 布局校验防回退：`--sync-only`/布局校验断言 `settings.gradle` 不得静态引入 Cordova 工程、`app/build.gradle` 不得静态依赖 Cordova 工程、`minSdkVersion >= 26`、`compileSdkVersion >= 37`、AGP 9.x、Gradle Wrapper 9.x、`JavaVersion.VERSION_21`。
- Docker 5b 生产镜像依赖隔离校验：`node-cron@4.6.0` 的 `exports` 不再导出 `./package.json`，校验脚本改为从 `require.resolve('node-cron')` 入口向上定位包目录读取 `package.json`（`multer` 同步使用同一解析逻辑），避免 `ERR_PACKAGE_PATH_NOT_EXPORTED`，并继续断言 `node-cron >= 4.6.0`、零依赖、镜像内无 `uuid`。
- 本地无法执行的 Android Gradle 与 Docker 真实验收由 CI 两个对应 Job 完成，验收证据记录在 `docs/ai-collaboration/RELEASE_READINESS_ACCEPTANCE.md`。

## 5. 密钥轮换流程

适用密钥：`JWT_SECRET`、`MEDIA_SECRET`（生产必填且必须不同）、管理员密码、初始/家庭邀请码、第三方 AI/ASR Key。

### 5.1 `JWT_SECRET` / `MEDIA_SECRET`

1. 生成新密钥：`openssl rand -hex 32`（分别生成；不得复用旧值或彼此相同）。
2. 更新部署密钥存储（Compose 环境、系统密钥管理或受控 `.env`，权限最小化，不写入仓库/日志）。
3. 滚动重启服务（按部署时使用的环境变量来源选择命令；在仓库根目录执行）：
   ```bash
   # 方式 A：根目录 .env（compose 默认读取）
   docker compose up -d --force-recreate familyvault
   docker compose logs --tail=100 familyvault

   # 方式 B：server/.env（显式 --env-file，必须携带该参数）
   # docker compose --env-file server/.env up -d --force-recreate familyvault
   # docker compose --env-file server/.env logs --tail=100 familyvault
   ```
   若通过 shell `export` 注入，需在同一 shell 环境执行；重启后确认 `docker compose ps` 显示新容器已运行。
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
   - 二进制/镜像部署：切回上一个已验证镜像标签并重启（根目录 `.env` 使用 `docker compose up -d --force-recreate`；`server/.env` 使用 `docker compose --env-file server/.env up -d --force-recreate`）；或 `git checkout <上一验证提交>` 后重新构建；
   - 禁止强推 `main` 或跳过验证；回滚提交记录与原因。
3. **数据库兼容**：新版本迁移只做幂等建表/加 `media_files.sha256` 列；旧版本代码可读取含该列的库（忽略该列），但回滚前必须确认旧版不会因新增表/列失败，并避免在回滚窗口继续写入。若确需恢复旧库快照，必须停服后从已验证的离线备份恢复，并保持 `uploads/`/`media-archive/` 同时间点一致。
4. **回滚后验证**：`/api/health`、登录、`/api/family`、读写 `/api/data`、`/api/upload/integrity`；核对没有 `persistence-failed` 或 503 日志。
5. **禁止**：不要在服务运行中直接覆盖 `database.sqlite`（会被内存状态覆盖）；不要删除 `uploads/` 或 `media-archive/` 作为回滚手段。

## 7. 可重复的 Staging 部署与验收（隔离环境）

提供两个可执行脚本：`scripts/staging.mjs`（Staging 生命周期）与 `scripts/staging-acceptance.mjs`（完整验收流程）。Staging 每次在系统临时目录创建唯一目录 `familyvault-staging-*`，包含独立的 `data/database.sqlite`、`data/uploads`、`data/media-archive`、独立 `JWT_SECRET`/`MEDIA_SECRET`/管理员/初始邀请码与随机端口；启动前校验所有路径均位于本次 root 内且未指向仓库/生产数据目录，不读取仓库 `.env`（避免误用生产密钥）。`clean` 只会清理带本次创建标记、位于系统临时目录且目录名前缀匹配的精确 root，不使用通配符删除。

### 7.0 进程身份验证与停止安全

- `start` 为每次运行生成唯一 staging 实例 token，写入权限 0600 的 state 并通过环境变量注入子进程；同时记录 `pid`、`releaseId`、release 入口绝对路径、Node 可执行文件路径、启动时间标记与 `osStartMarker`。
- 服务端仅在注入 staging 实例环境时启用本机回环专用的 `GET /api/staging/identity`：对 `[nonce, pid, entry, execPath, releaseId, root]` 计算 `HMAC-SHA256(token)`，不返回 token 本身。
- `stop` / `clean` 在发送任何信号前执行身份核验：PID 必须存在；OS 级探测确认该 PID 是 Node.js、命令行入口指向当前 staging release、启动时间与记录一致（Linux `/proc/<pid>`、Windows `tasklist` 辅助确认镜像名、macOS `ps`）；身份端点响应必须通过 HMAC 且 `pid/entry/execPath/releaseId/root` 与 state 及当前 root 完全一致；Linux 还校验 `/proc/<pid>/environ` 中的实例 token。
- **fail-closed**：身份缺失/损坏、token 不匹配、PID 被复用、端点不可达或平台无法探测时，一律拒绝发送 `SIGTERM`/`SIGKILL` 并保留目录与状态；若 PID 已不存在，仅安全清理 state 中的过期 PID 记录，不向任何进程发送信号；向 `SIGKILL` 升级前会再次复核身份。
- `clean` 仅在记录进程不存在或通过身份核验并成功停止后才删除本次带标记 root；不会删除或影响无关进程、无关目录。

### 7.1 Staging 生命周期命令

```bash
# 1) 创建隔离环境（输出 STAGING_ROOT 与各目录；不启动服务）
OUT=$(node scripts/staging.mjs init)
echo "$OUT"
ROOT=$(printf '%s\n' "$OUT" | sed -n 's/^STAGING_ROOT=//p')

# 2) 启动、健康检查、查看状态（服务进程使用独立端口与独立密钥）
node scripts/staging.mjs start --root "$ROOT"
node scripts/staging.mjs health --root "$ROOT"
node scripts/staging.mjs status --root "$ROOT"

# 3) 停止（不删除数据，便于重启恢复验证）
node scripts/staging.mjs stop --root "$ROOT"

# 4) 精确清理本次创建的临时目录（先停止该目录记录的进程，再校验标记后删除）
node scripts/staging.mjs clean --root "$ROOT"
```

说明：`init/start/health/stop/clean/status` 均接受 `--root <dir>`（或 `STAGING_ROOT` 环境变量）；`start` 输出 `STAGING_URL`、`STAGING_PID`、`RELEASE_ID`、`LOG_FILE`，不打印密钥。首次初始化日志位于临时 root 的 `logs/server.log`（权限 0600，随 `clean` 删除；staging 脚本通过独立环境变量注入管理员密码与初始邀请码，日志只记录初始化完成，不包含密码/邀请码；不要复制到仓库或聊天）。`clean` 对缺少创建标记、位于系统临时目录之外或目录名前缀不匹配的路径一律拒绝，不会触碰生产目录。

### 7.2 一键全流程验收（实际执行项）

```bash
node scripts/staging-acceptance.mjs
# 或 npm run staging:acceptance
```

该命令在全新的隔离 Staging 根目录中实际执行并逐项输出 `[PASS]`，末尾输出 `STAGING_ACCEPTANCE_RESULT={"ok":true,...}`（失败时退出码非 0 且打印失败步骤）：

1. 创建独立 Staging 环境 + 路径防护（独立 DB/uploads/media-archive/双密钥；生产与仓库数据路径拒绝；非 staging 目录拒绝清理且不删除）；
2. 首次初始化、启动、健康检查与管理员/邀请码种子；
3. 通过初始邀请码注册两个账号并登录/校验 `/api/auth/me`；
4. 家庭切换：A 写入数据后加入 B，验证旧家庭归档、B 数据可见、A 旧数据不可见；
5. 媒体：真实 PNG 上传、签名 URL 下载、`/api/upload/backup`、删除 staging 源文件后 `/integrity` 报缺失、`/api/upload/restore` 恢复并校验字节/SHA-256；
6. 停止并确认健康检查失败 → 重启同一 Staging 数据目录 → 登录、数据、媒体完整性与重新签名下载均通过；
7. 发布版本升级演练：停止、准备独立 release v2 目录、用 v2 启动并验证既有数据/媒体保留、写入升级后标记数据；
8. 应用回滚演练：切回 release v1 启动，验证升级后数据仍兼容可读、媒体完整性通过；
9. 快照回滚演练：恢复升级前的 `database.sqlite` + `uploads` + `media-archive` 快照并启动 v1，验证升级后标记回退、既有数据与媒体一致；
10. 停止并精确清理：验证无标记临时目录被拒绝清理且未被删除，本次 Staging root 被停止并清理（目录不存在）。

CI 的 `Staging 部署验收（隔离环境）` 步骤会执行 `npm run staging:acceptance`；本地执行同样只使用系统临时目录，不访问、不删除、不覆盖任何生产数据库或生产媒体。

## 8. 灾难恢复演练流程（隔离环境）

目标：验证数据库损坏/丢失、媒体丢失/损坏、密钥丢失场景下的恢复能力，不触碰生产。

1. **环境隔离**：在独立临时目录或独立主机/容器网络中进行；使用 `DATABASE_PATH`、`UPLOAD_DIR`、`MEDIA_BACKUP_DIR` 指向演练副本；严禁指向生产目录；演练用密钥单独生成。
2. **搭建演练副本**：从生产只读复制 `database.sqlite`（及 `.bak`）、`uploads/`、`media-archive/`；记录复制时间与 SHA-256 校验值。
3. **场景 A：数据库损坏/丢失**：
   - 停止演练服务，保存损坏副本作为证据（不要删除或覆盖唯一证据）；
   - **自动恢复路径**（仅主库损坏且同目录 `database.sqlite.bak` 通过独立 SQLite 实例完整性与必需 Schema 校验时）：直接启动服务，服务端会把损坏主库重命名为 `database.sqlite.corrupt-<时间戳>-<随机后缀>` 隔离保留，用 `.bak` 经临时文件 + fsync + 原子替换恢复主库，并输出 `database_recovered` 结构化日志（只含时间、来源、结果、备份 Schema 版本、隔离文件名与字节数，不含用户数据/密钥/密码）。启动后验证登录、`/api/family`、`/api/data`、家庭归档与 `/api/upload/integrity`；
   - **人工恢复路径**（自动恢复拒绝启动时：主备都损坏、备份缺失、备份结构不完整、主库 `user_version` 高于当前支持版本，或需要恢复到更早的离线快照）：不要创建空库冒充恢复，也不要用新库覆盖现场。先停服并完整快照当前 `data/`（含损坏主库、`.bak` 与所有 `.corrupt-*` 证据），从已验证的离线同时间点快照（`database.sqlite` + `uploads/` + `media-archive/`）恢复，或在独立 SQLite 实例中校验 `.bak`/离线副本的 `PRAGMA integrity_check` 与必需 Schema 后手工原子替换；重新启动并确认日志不再报 `database_recovery_refused`，再验证登录、`/api/family`、`/api/data`、归档与 `/api/upload/integrity`；
   - 若启动回填提示历史媒体失败，按第 3 节修复/补齐后重跑，确认 `/integrity` 无 `integrityFailed`。
4. **场景 B：媒体缺失/损坏**：
   - 删除或篡改演练 `uploads/` 中某文件，确认 `/integrity` 报告 `missing`/`hash-mismatch`、下载返回 404/409；
   - 调用 `POST /api/upload/restore` 从 `media-archive/` 恢复；若目标存在损坏冲突，按 4.2 节重命名证据后重试；
   - 再次检查 `/integrity` 全部 `ok`，篡改备份文件应得到 `backup-hash-mismatch` 且不写入目标。
5. **场景 C：密钥轮换/丢失**：在演练环境轮换 `JWT_SECRET`/`MEDIA_SECRET`，确认旧 token/旧媒体链接失效、重新登录/重新签名可用；确认错误或弱密钥启动被拒（非零退出且无服务监听）。
6. **场景 D：持久化故障**：在临时目录模拟磁盘写满/权限失败（只对演练目录），确认写接口返回 503 `persistence-failed`、内存回滚、失败后重启从磁盘读到上一个一致版本；不得在生产验证故障注入。
7. **收尾**：记录演练时间、恢复点（RPO）、恢复耗时（RTO）、失败项与整改项；销毁演练副本（仅限临时目录，确认路径后执行）；核对生产未受影响。

## 9. 发布前检查清单

- [ ] `main` 未被修改；发布变更在发布分支并通过审查；
- [ ] `NODE_ENV=production`，`JWT_SECRET`/`MEDIA_SECRET` 为独立强随机值；首次部署已通过受控环境变量/密钥管理显式配置 `ADMIN_PASSWORD`（>=16 位）与 `INITIAL_INVITATION_CODE`，且日志/工单中无密码与邀请码明文；
- [ ] `npm ci && npm run build` 成功；服务端测试（含 Staging 进程身份安全测试）、客户端测试、浏览器 E2E、`npm run staging:acceptance`、`npm run upgrade:acceptance`、`npm run docker:acceptance`（真实镜像构建 + 容器启动/重启持久化/缺密钥失败/唯一 project 清理）全部通过；
- [ ] 跨版本升级验收覆盖旧版本 fixture → 当前 Schema 版本（v3）升级、重复启动幂等与迁移失败无半完成库；已确认数据库 `PRAGMA user_version`、`schema_migrations` 与升级前完整快照（database + uploads + media-archive）；不支持直接 Schema 降级，回滚按 3.4 节快照流程执行；
- [ ] 迁移预检/正式迁移命令只作用于副本或已备份数据；Docker Compose 使用根目录 `.env` 或 `--env-file server/.env` 已确认一致；
- [ ] 已建立数据库 + `uploads/` + `media-archive/` 的离线备份并验证可读；
- [ ] `GET /api/upload/integrity` 无未解决失败项；`POST /api/upload/backup` 对活跃家庭返回 `ok:true`；
- [ ] 回滚镜像/提交与恢复步骤已确认，演练记录归档；
- [ ] 日志与工单中无密钥、token、密码明文。

## 10. 移动端发布验收与运行时兼容性（第十七阶段）

### 10.1 Node.js 24 / 26 运行时兼容矩阵

- 版本要求：`engines.node >= 24.0.0`（`.nvmrc` 固定 `24`）。LTS 状态以 `nodejs/Release` 为准：Node 24 为 Maintenance LTS，Node 26 为当前 Active LTS；Node 20 已停止维护。
- 生产 Docker 镜像与主构建仍固定 **Node 24**；Node 26 仅通过 CI `node-runtime-compat (Node 26)` 矩阵验证兼容性。**未完成独立发布验收前，不得把生产 Docker 升级到 Node 26。**
- 本地兼容性检查（在仓库根执行；切换运行时后需重新 `npm ci` 或 `npx -y node@26`）：

```bash
# Node 24（与 .nvmrc / 生产 Docker 一致）
npm ci
npm run security:gate
node --test server/tests/*.test.mjs
node --test client/tests/*.test.mjs
npm run build && npm run verify:build
node scripts/android-build-acceptance.mjs --sync-only

# Node 26 兼容性（仅验证，不改变生产 Docker；需先完成 npm ci）
npx -y node@26 --version
npx -y node@26 scripts/dependency-security-gate.mjs
npx -y node@26 --test server/tests/*.test.mjs
npx -y node@26 --test client/tests/*.test.mjs
# 前端构建/PWA 产物校验与 Capacitor 布局校验可使用 Node 26 环境（如 nvm use 26）后执行
# npm run build && npm run verify:build && node scripts/android-build-acceptance.mjs --sync-only
```

CI 中两个版本均需通过：依赖门禁、server/client 测试、前端构建与 PWA 产物校验、Capacitor 9 布局校验（minSdk 26 / compileSdk 37 / AGP 9.4.1 / Gradle 9.8.2 / Java 21）。

### 10.2 Android 模拟器真实安装与功能验收（API 26 / 34 / 36）

前置：Android SDK Platform 37.x、Build-Tools 37.0.0、JDK 21、可用 `adb` 设备/模拟器（x86_64，KVM/硬件加速）、宿主机 `3100` 端口空闲。验收只使用临时目录隔离测试服务端与临时数据库，**不访问生产域名、不触碰真实用户数据**。

```bash
# 1) 构建验收用 APK：仅以 CAPACITOR_SERVER_URL=http://localhost:3100 临时覆盖，
#    --build-only 自动生成/恢复 AndroidManifest.xml 与 network_security_config.xml（仓库内保持干净）
node scripts/android-emulator-acceptance.mjs --build-only

# 2) 在已启动的模拟器/设备上执行验收（脚本内部建立 adb reverse tcp:3100 tcp:3100，
#    结束后清理 reverse；输出 result.json、截图，失败时额外保留 failure-logcat.txt/
#    failure-screen.png/failure-focus.txt）
node scripts/android-emulator-acceptance.mjs --run --api-level 36 --out-dir "$PWD/artifacts/android-api36"
```

- 设备侧必须通过 `http://localhost:3100` + `adb reverse` 访问宿主机测试服务：`http://10.0.2.2:3100` 是非安全上下文，WebView 不开放 `getUserMedia`（录音权限/录音）与 Service Worker（PWA 离线缓存）。
- 每项结果在标准输出与 `result.json` 中区分为 `pass` / `fail` / `not-covered`；任何 `fail` 退出码非 0。不得以“构建成功”替代设备验收。
- CI `android-emulator-acceptance` Job 以矩阵执行 API 26/34/36，并上传证据 artifact（保留 14 天）。测试项包括：安装/启动、注册、登录、数据读写、家庭切换隔离、媒体上传/下载/完整性、非法上传、系统文件选择器、录音权限弹窗拒绝与授权录音上传、返回键导航与退出、强停状态恢复、断网隔离恢复、PWA Service Worker 缓存、全程无应用崩溃。
- 已知模拟器环境问题与脚本处理（属于测试环境适配，不改变应用逻辑，不掩盖应用崩溃/业务失败）：
  - **API 26（Android 8.0，WebView 69）**：`GrantPermissionsActivity` 触发 `KeyguardViewMediator.setOccluded` 导致旧 SystemUI 反复 NPE 并弹出 “System UI has stopped” 遮挡权限弹窗；脚本启动时设置 `hide_error_dialogs=1`、关闭锁屏；**第四十六阶段起 API 26 不再停用 SystemUI（不再执行 `pm disable-user`/`pm enable com.android.systemui`），也绝不对 SystemUI 执行 `am force-stop`**：权限验证步骤遇到 “System UI has stopped” 崩溃弹窗只点击 `Close app`（不点 `Wait`、不重启或强停 SystemUI）；SystemUI 恢复不再仅凭 `pidof` 判断，而是通过 `dumpsys activity services com.android.systemui` 解析 `ServiceRecord`（`received/hasBound`、`ProcessRecord` 的 pid 与启动时刻 hash）核实 `SystemUIService`/`KeyguardService` 实际绑定状态并跨 settle 窗口复核 `pid:processRecordHash` 不变。只有 `bound` 才视为恢复成功；`pid` 存在但服务不存在（`process-without-services`）、`service-unbound`、崩溃循环（`crash-loop`）、PID 复用（`pid-reuse`）、`restarting`、`unverified`、`no-process` 均判失败并暴露诊断，由 `resolveSystemUiRecovery` 以最多 2 次有限恢复窗口重试，仍失败则该项直接失败（不再以 `restoreSystemUiAfterPermissionStep` 返回 `false` 继续通过）。需要真实交互前（授权后录音前）先发送 `KEYCODE_WAKEUP`(224)、尝试 `wm dismiss-keyguard`，再 `am start` 把既有任务带回前台，并以系统窗口焦点（`mCurrentFocus`）与 SystemUI `bound` 状态共同确认可交互（`prepareAppInteraction(..., { verifySystemUi: true })`）；权限弹窗验证后同样必须先确认 SystemUI 稳定 `bound` 才允许继续。WebView 69 兼容由 `vite build.target=['chrome69']`、内联 `globalThis`/`Object.fromEntries` polyfill 与 `sw-polyfill.js`（`Promise.allSettled`）保证。
  - **API 34**：GMS 模块配置变更自重启会因 `FontsProvider` provider 进程死亡级联回收应用；仅当错误为进程/CDP 类、`pidof` 为空、logcat 无本应用 `FATAL EXCEPTION` 且存在 `Killing ... depends on provider` 时才重试一次（`state-restore`/`record-permission-request` 重新启动应用后重跑，`back-navigation` 通过 `onRetry` 重新启动应用后重跑）。应用自身崩溃或断言失败不会重试。
  - 模拟器偶发 CDP 调试连接断开由 `CdpConnection` 重建 + `cdpSend` 重连重试处理。
- 真机未在 CI 覆盖：发布前需在实体设备补验麦克风硬件、音频焦点/打断、厂商 ROM 权限弹窗、弱网切换与真实文件选择器（见验收报告第十七阶段未覆盖项）。

### 10.3 Release APK / AAB 评估（仅 CI 临时测试签名）

```bash
# CI android-build-acceptance Job 执行（需要 Android SDK 37.x + JDK 21）：
node scripts/android-build-acceptance.mjs --release
```

- 输出 Debug APK、Release APK、Release AAB，校验包名/版本号、minSdk 26、targetSdk/compileSdk 37、权限清单（`INTERNET`、`MODIFY_AUDIO_SETTINGS`、`RECORD_AUDIO`、应用内部 `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`）、签名证书 DN/SHA-256 与生产 `capConfig`（https，cleartext=false）。
- 签名仅使用构建期临时生成并在构建后清理的 CI 测试证书；**严禁提交 `*.jks`、`*.keystore`、`keystore.properties` 或生产签名密钥**；当前流程**不执行**应用商店上传。正式上架需另行配置生产签名/Play App Signing 并完成商店审核流程。
- AAB 校验使用 `jarsigner -verify`（不加 `-strict`，避免短期临时证书“即将过期”警告误判失败）+ `keytool -printcert -jarfile` 提取指纹 + bundletool 解析 manifest；APK 使用 `apksigner verify --verbose --print-certs`。

### 10.4 `.gitattributes` 与差异审查

```bash
# LF 规则是否真正生效（在全新克隆、core.autocrlf=true 下检查）
git ls-files --eol | awk '{print $1" "$2}' | sort | uniq -c
# 期望：文本文件全部 i/lf w/lf；二进制规则 i/-text w/-text；w/crlf=0

# 区分格式变化与真实逻辑变化
git diff --stat origin/main...HEAD | tail -1
git diff --ignore-space-at-eol --stat origin/main...HEAD | tail -1
git diff --numstat origin/main...HEAD
git diff --ignore-space-at-eol --numstat origin/main...HEAD
```

### 10.5 第十七阶段发布前检查清单

- [ ] CI 8 个 Job 全绿：`build-and-smoke`、`node-runtime-compat`（Node 24/26）、`android-build-acceptance`、`android-emulator-acceptance`（API 26/34/36 均为 20/20）、`docker-deploy-acceptance`；
- [ ] 已核对 Release APK/AAB 包名、versionCode/Name、minSdk 26、targetSdk 37、权限仅必需项、签名证书为 CI 临时证书且仓库无签名密钥残留；
- [ ] 真机人工补验已完成并留档（真实麦克风录音、音频焦点/打断、厂商 ROM 权限弹窗、弱网切换、真实文件选择器）；
- [ ] 生产 Docker 仍固定 Node 24（未因 Node 26 兼容矩阵升级）；如未来要升级 Node 26，须单独完成发布验收；
- [ ] 未将应用商店上架包或 CI 临时签名产物当作正式发布包；未上传应用商店；未部署生产；PR 保持 open 待独立复核。

## 11. 验收工具安全、API 24 可行性与发布门禁（第十八阶段）

### 11.1 验收脚本设备设置保护

验收脚本（`scripts/android-emulator-acceptance.mjs`）在修改任何系统设置前通过 `DeviceStateGuard.capture()` 读取并保存原始状态，并在 `finally` 中调用 `restoreAll()` 恢复：

| 设置 | 原始值读取 | 修改 | 恢复 |
|---|---|---|---|
| `hide_error_dialogs` | `settings get global hide_error_dialogs` | `settings put global hide_error_dialogs 1` | 原始为 `null` 时 `settings delete global hide_error_dialogs`，否则写回原值 |
| 锁屏启用状态 | `locksettings get-disabled` | `locksettings set-disabled true` | 按原始值 `locksettings set-disabled true/false`（原始值不可读时跳过修改） |
| SystemUI 启用状态 | `pm list packages -d com.android.systemui`（回退 `pm dump`） | 第四十六阶段起验收主流程不再停用/启用 SystemUI（不执行 `pm disable-user`，不 `force-stop` SystemUI；崩溃弹窗仅点 `Close app`） | guard 若检测到被旧流程停用则按原始值 `pm enable` / `disable-user` 并回读校验 |

- 仅允许在 Android Emulator 上修改：`assertEmulator()` 校验序列号 `emulator-*`、`ro.kernel.qemu=1`、`ro.boot.qemu=1` 或 `ro.hardware` 匹配 `goldfish|ranchu|emu`，真实设备直接拒绝执行。
- 每条恢复命令都回读校验，任何恢复失败都会记入 `errors` 并使门禁失败（`restoreOk=false` → `ok=false` → 进程退出码 1）；日志输出 `DEVICE_SETTINGS_RESTORE_RESULT`。
- 本地故障注入单测：`node --test server/tests/android-emulator-acceptance.test.mjs`（覆盖正常、断言失败、超时、异常四种出口及各恢复命令单独失败的 5 类注入）。

### 11.2 Android 7.0（API 24）独立可行性验证

```bash
# 必须在独立工作树/独立 checkout 目录执行（脚本会拒绝直接修改 PR 工作树）
node scripts/android-api24-feasibility.mjs --root <独立工作树路径> --out-dir <证据输出目录>
# 输出：api24-feasibility.json（含 verdict/feasible/officialSupport/versions/sdk/plugins/probe/build/firstHardBlocker）
```

- 当前结论：`feasible=false`、`verdict=not-feasible`、`minSupportedApi=26`；第一硬性限制为 `@capacitor/android 9.2.0` 官方支持 API 26+（Android 8.0+）且要求 WebView Chrome 60+。CI 中 `android-api24-feasibility` 在 `api24-probe` 独立 checkout 执行真实构建；`android-api24-emulator` 仅在 `feasible == 'true'` 时运行（当前 skipped）。
- 探针工作树仅在验证期间临时改 `minSdkVersion=24`，`finally` 中恢复为 26；PR 工作树保持 `minSdkVersion 26` 不变。

### 11.3 系统文件选择器真实端到端验收

- 必需项 `file-chooser` 与 `media-upload-image` 合并为同一条真实链路：点击应用「＋ 上传」→ 系统选择器（API 26 DocumentsUI；API 34/36 PhotoPicker）→ 真实点选测试图片 → `WebChromeClient` 回调写入 `input.files[0]` → 大小/MIME/SHA-256 校验 → 上传 → 图片展示 → 签名 URL 下载与完整性校验。禁止用 JS 注入文件替代系统选择器流程。
- 测试图片经 `adb push` 到 `/sdcard/Download/fv-chooser-e2e.png` 并用 `content insert`/`scan_volume` 建立 MediaStore 索引；PhotoPicker 返回媒体 ID 文件名（如 `1000000017.png`）时以字节数 + SHA-256 校验内容一致。
- 选择器交互诊断：日志输出“选择器界面（第 N 轮）”“选择器点击「…」@[x,y] → 焦点：…”；容器节点（如 `photo_picker_sheet_container`）不会被误选为缩略图，点击后以焦点回到 `com.familyvault.app` 判定命中。

### 11.4 发布门禁

- `evaluateAcceptanceGate`：21 项全部为必需项（`OPTIONAL_CHECK_IDS=[]` 显式白名单）；必需项缺失、`fail`、`not-covered`，或出现未列入白名单的未知项，或设备设置恢复失败，均使门禁失败、CI 步骤失败（`ACCEPTANCE_GATE_RESULT` 中 `ok=false`）。
- 本地验证：`node --test server/tests/android-emulator-acceptance.test.mjs` 中的发布门禁用例与故障注入用例。

### 11.5 第十八阶段发布前检查清单

- [ ] CI 9 个 Job 结果符合预期：8 个 success + `android-api24-emulator` skipped（按设计）；三 API 模拟器均为 21/21 且 `ACCEPTANCE_GATE_RESULT.ok=true`、`DEVICE_SETTINGS_RESTORE_RESULT.ok=true`；
- [ ] 真机人工补验已完成并留档（本阶段仍仅模拟器验证）；
- [ ] 如需支持 Android 7.0，另行评估降级 Capacitor 主版本方案并立项，不得以 Manifest 覆盖/删依赖/降关键依赖版本伪造兼容；
- [ ] 未使用生产签名密钥、未上传应用商店、未部署生产、未合并 PR（等待独立复核）。

## 12. 第十九阶段：核心安全边界与灾备可靠性

本阶段收紧五项发布前安全边界：管理员首次初始化凭证、家庭媒体缓存撤销、登录失败限流资源保护与代理信任、数据库 `.bak` 自动恢复边界、CORS 来源白名单。以下为运维必须遵守的配置与边界说明。

### 12.1 首次初始化凭证安全

- **根因**：旧实现在数据库无用户时用 `Math.random` 生成管理员密码/邀请码并通过 `console.log` 输出，凭证长期留在容器/CI/集中日志中。
- **现行策略**：
  - 数据库没有任何用户时，必须显式配置 `ADMIN_PASSWORD` 与 `INITIAL_INVITATION_CODE`；缺失、邀请码格式错误、`ADMIN_PASSWORD` 超过 bcrypt 72 字节上限、生产环境密码不足 16 位或命中已知弱值/占位口令时，启动直接**失败退出（非零）**且不会创建空数据库或半初始化状态。
  - 首次初始化只输出「首次部署已完成：已创建初始管理员账号（凭证来自环境变量，不写入日志）」；错误信息只说明缺失/不合规的变量名与配置指引，不回显密码/邀请码值。
  - 数据库已有用户时，`ADMIN_PASSWORD`/`INITIAL_INVITATION_CODE` 均可省略，升级与正常重启不受影响。若已有用户但没有任何可用邀请码且未配置 `INITIAL_INVITATION_CODE`，仅输出告警并提示管理员登录后通过 `POST /api/auth/invitation-codes` 生成，不生成匿名邀请码。
  - 安全交付流程：通过受控 `.env`（`chmod 600`）、Compose 环境变量或密钥管理注入凭证，由部署者离线保存；不要依赖启动日志抄录，也不要把凭证写入脚本/工单/聊天记录。凭证丢失时应按第 5.2 节重置管理员密码，不得删除数据卷。
- 验收测试：`node --test server/tests/seed-credential-security.test.mjs`（日志/错误输出不含密码与邀请码、首次初始化成功、缺少/弱密码/缺邀请码拒绝且不创建数据库、已有库重启、旧版 fixture 升级启动）。

### 12.2 家庭媒体缓存与撤销机制

- **根因**：媒体响应旧值 `Cache-Control: private, max-age=3600` 会让浏览器在 1 小时内直接用新鲜缓存渲染图片/音频/视频，即使签名过期、退出登录、切换账号或切换家庭，也绕过服务端实时鉴权。
- **现行策略**：所有媒体读取响应（成功与失败）统一返回 `Cache-Control: private, no-store` 与 `Pragma: no-cache`；保留签名绑定 `filename + familyId + userId + expires` 与下载时实时 `media_files` 归属 + `family_memberships` 校验，不延长签名 TTL、不关闭 membership 检查。**第二十阶段进一步改为会话绑定（见第 13.1 节）**：签名额外绑定登录会话 `sid`，退出登录/会话失效后旧链接立即 401，不再只依赖 `no-store`。
- **运维含义**：反向代理/CDN 也不得缓存 `/api/upload/<filename>`；不要为了性能把 `no-store` 改回 `max-age`。前端每次展示/播放/下载都会回源鉴权；如果出现大量媒体请求，应优化签名获取与前端展示，而不是恢复浏览器缓存。
- 验收测试：`node --test server/tests/media-cache-headers.test.mjs`（响应头/字节/签名篡改/跨家庭/过期/membership 切换）、`node --test e2e/media-cache-revocation-e2e.test.mjs`（真实 Chromium：同账号重复加载回源、跨账号、家庭切换 403、退出登录、签名过期；断言不允许浏览器磁盘/内存/Service Worker 缓存直接返回）。

### 12.3 登录失败限流资源保护与代理信任

- **根因**：旧登录失败限流使用无容量上限的 `Map`，攻击者用高基数用户名/IP 可无限占用内存；同时未显式配置 `trust proxy`，默认可能盲信 `X-Forwarded-For` 伪造 IP。
- **现行策略**：
  - `LoginFailureLimiter` 有界存储：最大 `10000` 条账号键记录（`LOGIN_FAILURE_MAX_ENTRIES`，键为 `IP|小写用户名（截断 64 字符）`，窗口 10 分钟、同一键最多 5 次失败），另有独立 IP 级限流（最大 `2000` 条 IP 记录 `LOGIN_IP_MAX_ENTRIES`、同一 IP 10 分钟累计 50 次失败 `LOGIN_IP_MAX_FAILS` 即阻断该 IP）。
  - 访问时清理：每累计 256 次访问触发一次过期记录批量清理；达到容量上限时先清理过期项；**只有未阻断记录（count < maxFails）才参与淘汰**（失败次数最少优先、同次数最久未使用优先），**已达到 maxFails 的阻断记录永不淘汰**；当所有槽位均为阻断记录（完全饱和）时，新失败键不写入并计入 `saturatedDrops`，目标账号的阻断记录保持不变（第二十阶段修正：修复了“全部记录都达到 maxFails 时按最旧淘汰会顶掉目标阻断记录”的饱和缺陷）。成功登录只清除该账号键记录，不清除 IP 级累计失败计数（防止用已知正确账号重置 IP 限流）。
  - 独立 IP 级限流阈值默认 50 次失败/10 分钟/IP（跨用户名累计），用于覆盖账号键存储饱和期间的洪泛；两者均为进程内内存结构。
  - `TRUST_PROXY` 默认为 `false`：不信任 `X-Forwarded-For`，按直连 socket 地址计数，伪造请求头无法绕过限流。只有部署在明确的反向代理之后时，才配置代理跳数（1-10）或逗号分隔的受信代理 IP/CIDR；`true`/`on`/`*` 等全信任值及非法配置会被解析器拒绝并导致启动失败（fail-closed）。
  - **单实例/多实例边界**：登录失败计数保存在当前 Node 进程内存中，仅对单实例部署生效；进程重启计数清零。**多实例、多副本、Serverless 或共享负载均衡部署时，各实例计数不共享**——当前版本未提供共享限流存储，生产环境必须在反向代理/网关层对 `/api/auth/login` 追加独立限流（例如 Nginx `limit_req` 按真实客户端 IP 限制、WAF/云网关频率控制），并确保代理正确设置可信的 `X-Forwarded-For` 且与 `TRUST_PROXY` 配置一致；不得删除或绕过应用层登录限流。
- 验收测试：`node --test server/tests/login-rate-limit.test.mjs`（有界与淘汰、过期清理、阻断与窗口恢复、全阻断饱和测试、高基数用户名洪泛无法解除目标阻断、独立 IP 级限流、并发登录、伪造 `X-Forwarded-For`、`TRUST_PROXY` 跳数解析）。

### 12.4 CORS 来源白名单

- **根因**：旧实现直接 `app.use(cors())`，默认反射任意请求 `Origin`，任意网站可用受害者浏览器读取 API 响应。
- **现行策略**（`server/src/config/httpPolicy.js`）：
  - 默认允许同源（单端口托管前端）与生产最小移动端来源：`https://localhost`、`capacitor://localhost`；生产环境不默认信任明文 `http://localhost`。
  - 非生产环境额外允许明文 `http://localhost` 与 Vite 本地开发端口（`http://localhost:5173`、`http://127.0.0.1:5173`、`http://localhost:4173`、`http://127.0.0.1:4173`）；生产环境不包含这些开发来源。
  - 显式配置 `CORS_ALLOWED_ORIGINS`（逗号分隔完整 origin）可追加部署来源；`PUBLIC_BASE_URL` 必须严格合法（生产要求 https，非法配置直接拒绝启动/请求），其 origin 自动加入。拒绝 `*`、通配主机名、非 `http/https` 协议、带路径/查询/凭据/非法域名的 URL。
  - 只回显命中白名单的精确 `Origin`；预检 `OPTIONS` 返回 204，允许方法 `GET/POST/PUT/DELETE/OPTIONS`，允许请求头 `Content-Type/Authorization/X-Auth-Token`，暴露 `X-Media-SHA256/X-Media-Integrity`；不启用 `credentials`。
- 运维含义：若通过独立前端域名/反向代理域名访问 API，请将该前端 origin 配置到 `CORS_ALLOWED_ORIGINS`（不要配置通配符）；移动 App 无需额外配置，已默认包含 Capacitor 来源。
- 验收测试：`node --test server/tests/cors-policy.test.mjs`（合法/非法来源、预检请求、移动端来源、开发与生产来源差异、配置解析拒绝通配符）。

### 12.5 数据库 `.bak` 自动恢复与人工恢复边界

- **启动校验与自动恢复流程**：
  1. 主库存在时先读字节并在独立 SQLite 实例执行 `PRAGMA integrity_check`（必须为 `ok`）与必需表/列 Schema 检查（users、invitation_codes、families、family_memberships、family_data、media_files 的关键列），并检查 `user_version` 不高于当前支持版本。
  2. 主库有效：直接使用（`result: "not-needed"`），不触碰 `.bak`。
  3. 主库无效或缺失：在独立 SQLite 实例校验同目录 `<DATABASE_PATH>.bak`（完整 `integrity_check` + 必需 Schema）；校验通过才允许恢复。恢复前严格按以下持久化顺序执行：先写 `<DATABASE_PATH>.recovery-pending` 标记（仅含版本/时间/原因，不含任何用户或会话数据）：临时文件 `wx`/`0600` 创建 → 写入 → fsync 文件 → 关闭 → 原子 rename 到标记路径 → **fsync 标记父目录**（目录 fsync 失败或平台/文件系统不支持则中止恢复，绝不继续）；标记获得持久化确认后才把损坏主库 `rename` 为 `<db>.corrupt-<UTC时间戳>-<6位随机hex>` 隔离保留（绝不覆盖或删除证据）并 fsync 父目录；再把 `.bak` 内容写入 `<db>.recover.tmp-<随机后缀>`（权限 `0600`）+ fsync + 原子 rename 到主库路径 + **fsync 父目录**。恢复中断会清理临时文件、尽量归还隔离主库、移除本次标记，并拒绝启动；**正式主库已 rename 但父目录 fsync 失败时不会宣称成功，保留标记/隔离证据/`.bak` 并拒绝启动（`result:"recovery-replace-durability-failed"`），下次启动凭标记继续撤销会话**。成功时记录 `scope: "database-recovery"`、`event: "database_recovered"`，仅包含时间、`source: "backup"`、`result: "recovered"`、主库状态、备份 Schema 版本、隔离文件名、恢复字节数与 `markerDirectorySynced:true`——不记录任何用户数据、密钥或密码。**第二十一阶段起，恢复后必须在监听端口前强制撤销全部历史会话（见 14.1），撤销落盘失败将拒绝启动且保留待撤销标记；第二十二阶段起标记与撤销落盘的目录持久化均为严格 fail-closed（见第 15 节）。**
  4. **Fail-closed**：主库无效且 `.bak` 缺失/损坏/结构不完整，或主库 `user_version` 高于当前支持版本（拒绝降级，且不回退旧备份）时，记录 `database_recovery_refused` 错误日志并**拒绝启动**；不会创建空数据库冒充恢复，也不会自动改写损坏主库或删除 `.bak`。
  5. 自动恢复只在“主库不可用 + `.bak` 完整校验通过”时发生；**不自动删除**旧数据库、旧 `.bak` 或隔离证据文件，也不替代多代离线/异地备份。`.bak` 仅保留上一代成功保存的数据库，不是长期备份。
- **人工恢复边界**（以下情况必须人工介入，禁止依赖自动恢复或直接覆盖现场）：
  - 主库与 `.bak` 都无效/缺失，或启动日志出现 `database_recovery_refused`；
  - 需要恢复到更早时间点或升级前快照（自动恢复只认 `.bak`）；
  - 主库 `user_version` 过高（版本不兼容，应先用匹配版本代码或按 3.4 节快照流程处理）；
  - 人工流程：停服 → 对当前 `data/`（主库、`.bak`、`.corrupt-*` 证据、`uploads/`、`media-archive/`）做只读快照留存 → 选用已验证可读的离线快照或 `.bak`（先独立校验完整性与必需 Schema）→ 保持数据库与 `uploads/`/`media-archive/` 同一时间点一致 → 原子替换 → **人工恢复同样可能回到旧会话状态：启动前创建空标记文件 `<DATABASE_PATH>.recovery-pending`（如 `touch data/database.sqlite.recovery-pending`），使服务端在监听端口前强制撤销全部历史会话并落盘** → 启动，核对日志无 `database_recovery_refused` 且出现 `recovery_sessions_revoked`，再验证登录、`/api/family`、`/api/data`、归档与 `/api/upload/integrity`。不得删除或覆盖损坏证据。
- 验收测试：`node --test server/tests/database-backup-recovery.test.mjs`（主库损坏 + 有效备份恢复并保留证据与 `.bak`、legacy v1 备份恢复、主备都损坏/备份缺失/结构不完整/版本过高 fail-closed、恢复中断回滚并重试成功、真实服务进程恢复后可登录读数据且再次启动为 `not-needed`、日志不含用户数据/密钥/密码）、`node --test server/tests/recovery-marker-durability.test.mjs`（标记写入/文件 fsync/rename/父目录 fsync 失败均不得进入隔离或替换流程、持久化顺序、崩溃恢复与标记清理失败 fail-closed，见第 15、16 节）、`node --test server/tests/recovery-marker-cleanup-durability.test.mjs`（清理成功的 unlink→父目录 fsync 顺序、清理目录 fsync 失败拒绝启动、清理阶段崩溃、标记残留重复撤销、正常启动不撤销、恢复后新会话连续重启有效，见第 16 节）。

### 12.6 第十九阶段验收命令

```bash
node --test server/tests/seed-credential-security.test.mjs
node --test server/tests/media-cache-headers.test.mjs
node --test server/tests/login-rate-limit.test.mjs
node --test server/tests/database-backup-recovery.test.mjs
node --test server/tests/cors-policy.test.mjs
# 需先 npm run build：
node --test e2e/media-cache-revocation-e2e.test.mjs
```

### 12.7 第十九阶段发布前检查清单

- [ ] 首次部署通过受控环境变量/密钥管理配置了 `ADMIN_PASSWORD`（>=16 位强密码）与 `INITIAL_INVITATION_CODE`；启动与错误日志中无密码/邀请码明文；
- [ ] 反向代理/CDN 未缓存 `/api/upload/*`；媒体响应保持 `Cache-Control: private, no-store`；
- [ ] 若处于多实例/负载均衡部署，已在网关层对 `/api/auth/login` 配置额外限流，并正确设置 `TRUST_PROXY`（默认 `false`，禁止 `true`/`*`）；
- [ ] 独立前端域名访问 API 时已配置 `CORS_ALLOWED_ORIGINS`（无通配符）；
- [ ] 已完成数据库 `.bak` 自动恢复演练（主库损坏恢复、主备都损坏 fail-closed）并留存证据与恢复时间/RPO/RTO 记录；恢复后已确认强制撤销历史会话（见 14.1/14.4）；
- [ ] 服务端/客户端全量测试、浏览器 E2E（含媒体缓存撤销）、Staging、升级、Docker、Node 24/26、Android API 26/34/36 回归通过，等待技术负责人独立复核。

## 13. 第二十阶段：媒体授权撤销、自有来源边界与限流饱和保护

本阶段针对复核发现的三个安全缺口整改：媒体签名链接退出登录后仍可用（无状态 JWT 未撤销）、媒体公网来源解析盲信转发头、登录限流在全部记录被阻断饱和时可能淘汰目标阻断记录。

### 13.1 会话绑定媒体凭证与撤销机制

- **根因**：旧媒体签名仅绑定 `filename + familyId + userId + expires`（HMAC）并校验实时 membership；但 JWT 为无状态令牌，`POST /api/auth/logout` 只返回成功、客户端丢弃 token，服务端没有任何会话撤销状态。只要 membership 还在，已泄漏的媒体 URL 在 1 小时 TTL 内仍可直接回源下载；`Cache-Control: no-store` 只能防浏览器缓存复用，无法阻止持有链接的客户端/第三方。
- **现行设计**（`server/src/services/authSessions.js`、`server/src/routes/auth.js`、`server/src/services/mediaAccess.js`、`server/src/routes/upload.js`、`server/src/models/schema.js`）：
  - 数据库 Schema **v3** 新增 `auth_sessions` 表（`id`=sha256(sid) 主键、`user_id`、`created_at`、`expires_at` 毫秒时间戳、`revoked_at`、`revoke_reason` + 索引）；旧 v1/v2 库启动时事务内自动补齐（纯增量迁移），旧数据保留；
  - 注册/登录在原有持久化事务内创建随机会话（`sid` 为 32 字节随机数、64 位小写十六进制），JWT 仅新增 `sid` 声明（有效期仍 7 天）；数据库只保存 `sha256(sid)`，不保存 `sid` 明文；每次登录创建独立会话（多设备互不影响）；登录/注册时顺手清理已过期会话行；
  - 媒体签名改为 HMAC(`filename:familyId:userId:sessionId:expires`)；媒体 URL query 仅包含 `f/u/sid/e/s`，**绝不包含完整 JWT 或其载荷/签名**，缺少 `sessionId` 时 `signMediaPath` 直接抛错（fail-closed）；
  - `authRequired`（`createAuthGuard`）除 JWT 验签外，实时查 `auth_sessions` 校验会话存在、未撤销、未过期、属于同一 `user_id`；退出登录 `POST /api/auth/logout` 将当前 `sid` 的 `revoked_at`/`revoke_reason='logout'` 落入 SQLite（经 `runPersistedMutation`，写盘失败返回 503 并回滚，不假装成功）；
  - 媒体下载 `GET /api/upload/:filename` 在验签后实时校验会话：已撤销 → **401 `media-session-revoked`**；会话不存在/过期/与 URL/user 不匹配 → **401 `media-session-invalid`**；验签失败/篡改 sid 或缺少 sid（含升级前旧式无 sid 链接）→ 403 `media-link-invalid`；之后仍校验 `media_files` 归属与 `family_memberships` 实时成员关系（切换家庭或成员被移除 → 403）。所有成功与失败响应继续返回 `Cache-Control: private, no-store` 与 `Pragma: no-cache`；
  - **撤销时机**：退出登录立即生效（旧令牌任何 API 401、旧媒体链接 401）；账号切换/重新登录不恢复旧链接（旧会话保持撤销）；会话过期/被清理 → 401；成员被移除/加入其他家庭 → 403。多设备中撤销一个会话不影响其他设备会话，需退出所有设备时逐个退出或按后续管理接口 `revokeAllAuthSessions` 撤销（当前未暴露 HTTP 管理端点）。
- **升级与兼容影响**：Schema v3 升级后，升级前签发的无 `sid` JWT 与无 `sid` 媒体链接一律视为无效（重新登录即可，符合 fail-closed）；媒体链接 TTL 仍为 1 小时，不延长；已泄漏且未过期的旧链接在退出登录/会话过期后也不再可用。
- **残余边界**：若退出登录时数据库写盘失败，服务端诚实返回 503 并回滚（会话暂仍有效），客户端仍会清理本地会话；此时应重试退出，或由管理员清理/重启会话。会话表随 SQLite 持久化，`.bak` 恢复会回到备份时刻的会话状态（已撤销会话若备份早于撤销，可能恢复为有效）；**第二十一阶段已自动处理：`.bak` 自动恢复或存在恢复待撤销标记时，服务端在监听端口前强制撤销全部历史会话并可靠落盘，失败则拒绝启动（见 14.1）**；人工恢复数据库文件时须按 12.5 创建 `.recovery-pending` 标记以触发同样的强制撤销。
- **多实例撤销一致性评估**：
  - 撤销状态存储在 SQLite `auth_sessions`，同一进程内的所有请求实时查询同一数据库句柄，撤销立即一致（单实例/Docker 单容器部署成立）。
  - 本应用使用 `sql.js`（WASM SQLite）将整库载入进程内存、写回文件，**不支持多进程/多实例同时写同一 SQLite 文件**（后写覆盖、会话撤销可能丢失）。因此**当前版本不支持多实例水平扩展下的媒体撤销一致性**；即使使用粘性会话（sticky session）也不能修复（旧媒体链接可能被负载均衡到持有旧内存快照的实例）。
  - 若未来必须多实例部署，必须将会话/撤销状态迁移到共享权威存储（如 PostgreSQL/Redis 会话表）或将媒体鉴权收口到单一权威服务，并确保所有实例每次媒体请求都查询共享撤销状态；在此之前生产环境应保持单实例（Docker 单容器/单写者）。
- 验收测试：`node --test server/tests/auth-session-media-access.test.mjs`（注册/登录签发会话、URL 不含 JWT、退出登录 401、多设备独立、会话过期/不存在/用户不匹配 401、成员移除 403、持久化故障回滚）、`node --test server/tests/media-cache-headers.test.mjs`（响应头/签名篡改/跨家庭/撤销后 401）、`node --test e2e/media-cache-revocation-e2e.test.mjs`（真实 Chromium：正常播放、跨账号退出后 401、家庭切换 403、退出登录 401、签名过期 403、成员移除 403，并验证浏览器无缓存命中）、`node --test server/tests/schema-migration-compat.test.mjs`（v1/v2 → v3 迁移）。

### 13.2 媒体公网来源与代理头信任边界

- **根因**：`server/src/routes/upload.js` 的 `origin(req)` 直接读取 `X-Forwarded-Host` 与 `X-Forwarded-Proto`（未受 Express `trust proxy` 约束），并把 `PUBLIC_BASE_URL` 直接字符串拼接（未校验合法性）；客户端伪造这些头可让服务端在调用第三方 ASR 时把媒体下载 URL 指向任意第三方域名（SSRF/数据外泄面），非法 `PUBLIC_BASE_URL` 也会被直接使用。
- **现行设计**（`server/src/config/httpPolicy.js` 的 `parsePublicBaseUrl` / `normalizeHostHeader` / `parseAllowedHosts` / `resolveMediaPublicOrigin`，`server/src/routes/upload.js` 的 `publicMediaUrl`）：
  - 配置了 `PUBLIC_BASE_URL` 时：先严格校验（仅 `http/https`，拒绝凭据、路径、查询、片段、通配主机），通过后作为唯一来源；校验失败直接跳过外部 ASR（**不回退到请求头**）；
  - 未配置 `PUBLIC_BASE_URL` 时动态解析：
    - 协议使用 Express `req.protocol`（仅当 `trust proxy` 为真时才采信 `X-Forwarded-Proto`），且必须是 `http`/`https`；
    - Host 仅在 `trust proxy` 为真时采信 `X-Forwarded-Host` 首个值，否则只读 `Host` 头；并做严格语法校验（主机名/IPv4/IPv6 + 可选端口，拒绝 `@`、`/`、`\`、空白、逗号、通配符、非法端口）；
    - 配置 `ALLOWED_HOSTS` 时 Host 必须精确命中白名单；生产环境未配置 `ALLOWED_HOSTS` 时拒绝动态来源（跳过外部 ASR）；非生产环境仅允许回环地址（`localhost`、`127.0.0.0/8`、`[::1]`）用于本地开发/移动端调试；
  - 外部 ASR 转写只是可选增强：来源解析失败时上传/保存/播放/备份/恢复仍正常，仅跳过第三方转写（不向不可信域名发送媒体 URL）。
- **部署兼容**：Docker/反向代理部署使用外部 ASR 时，推荐显式配置 `PUBLIC_BASE_URL=https://<对外域名>`（最稳妥）；或配置 `ALLOWED_HOSTS` + 正确 `TRUST_PROXY`（仅信任明确代理）。Capacitor 移动端与本地开发无需额外配置（同源/回环）。不会破坏既有 Docker、反向代理或单端口托管。
- 验收测试：`node --test server/tests/public-media-origin.test.mjs`（合法/非法 `PUBLIC_BASE_URL`、伪造 `Host`/`X-Forwarded-Host`/`X-Forwarded-Proto`、trust proxy 关/开、`ALLOWED_HOSTS` 白名单、生产/非生产动态来源限制、非法配置解析）。

### 13.3 登录限流饱和保护与独立 IP 级限流

- **根因**：第十九阶段淘汰策略按“失败次数最少优先、同次数最久未尝试优先”在全部 `entries` 中选淘汰对象。当攻击者用大量用户名把容量填满且**每一条都达到 `maxFails`（全部为阻断记录）**时，目标账号的阻断记录若 `last` 最早会被淘汰，目标账号随即重新获得登录机会；旧注释“已阻断记录保持有效”只在存在未阻断记录时成立，与实际饱和行为不一致。
- **现行设计**（`server/src/routes/auth.js` 的 `LoginFailureLimiter` / `FailureMap`）：
  - 淘汰只遍历 `count < maxFails` 的未阻断记录；已达到 `maxFails` 的阻断记录**永不参与淘汰**；当容量已满且全部为阻断记录时，`evictOne()` 返回 false，新失败键不写入（`stats().saturatedDrops` 计数），现有阻断记录集合保持不变；
  - 新增独立 IP 级限流映射（默认 `LOGIN_IP_MAX_ENTRIES=2000`、`LOGIN_IP_MAX_FAILS=50` 次失败/10 分钟/IP，跨用户名累计），同样有界、同样保护已阻断 IP 记录；同一 IP 累计失败达到阈值后该 IP 的所有登录请求（即使新用户名或密码正确）均返回 429；成功登录只清除 `IP|用户名` 键，**不清除** IP 级累计失败，避免用已知正确账号重置 IP 限流；
  - 单实例/多实例边界不变：均为进程内存计数（见 12.3）；多实例仍必须在网关层追加登录限流。
- **残余边界**：账号键存储完全饱和时新用户名失败不再写入账号键（仍受 IP 级限流约束）；分布式多 IP 机器人仍可能分散攻击，需依赖网关/WAF 与强密码策略。窗口过期后可正常清理恢复。
- 验收测试：`node --test server/tests/login-rate-limit.test.mjs`（新增：全阻断饱和单元测试与 HTTP 饱和攻击测试——洪泛后目标账号仍 429、阻断记录集合不变；独立 IP 级限流阈值与跨 IP 隔离）。

### 13.4 第二十阶段验收命令

```bash
node --test server/tests/*.test.mjs
node --test client/tests/*.test.mjs
node --test server/tests/media-hash-migration.test.mjs
node --test server/tests/media-switch-compat.test.mjs
# 需先 npm run build：
node --test e2e/release-browser-e2e.test.mjs
node --test e2e/pwa-offline-e2e.test.mjs
node --test e2e/media-cache-revocation-e2e.test.mjs
```

### 13.5 第二十阶段发布前检查清单

- [ ] 媒体 URL 仅含随机 `sid`，不含 JWT；退出登录/成员移除/切换家庭/签名过期后旧链接分别 401/403；反向代理/CDN 仍不缓存 `/api/upload/*`；
- [ ] 生产使用外部 ASR 时已配置经校验的 `PUBLIC_BASE_URL`（或 `ALLOWED_HOSTS` + 正确 `TRUST_PROXY`）；未配置时确认仅跳过外部转写、不影响上传/播放；
- [ ] 登录限流饱和保护与 IP 级限流测试通过；多实例部署已在网关追加登录限流，且当前版本不宣称多实例撤销一致性（需单写者或迁移共享会话存储）；
- [ ] 已完成服务端/客户端全量、浏览器 E2E（含媒体撤销）、家庭隔离、Node 24/26、Docker、Android API 26/34/36、数据库备份恢复回归，等待技术负责人独立复核。

## 14. 第二十一阶段：灾备恢复后的会话安全与单实例部署边界

### 14.1 数据库恢复后强制撤销全部历史会话（P1）

- **根因**：第二十阶段引入会话绑定媒体凭证后，媒体链接与 JWT 依赖 `auth_sessions` 表。主库损坏时服务端会从 `.bak` 恢复，而 `.bak` 是上一代保存快照，可能保存着用户退出登录之前、尚未撤销的会话状态；恢复后已撤销的 `sid` 会重新变为有效，旧 JWT 与旧媒体链接在恢复后又能访问媒体，与“退出登录即撤销”的安全承诺冲突。
- **实现**（`server/src/models/database.js` 的 `recoveryPendingMarkerPath` / `writeRecoveryPendingMarker` / `revokeSessionsAfterBackupRecovery`、`server/src/services/authSessions.js` 的 `revokeAllActiveAuthSessions`、`server/src/app.js` 的启动顺序）：
  1. **检测实际恢复**：`openDatabaseForPath` 实际执行 `.bak` 恢复并原子替换主库后，模块记录本次进程打开来源为备份恢复（`openedFromBackupRecovery`）；`getDatabase()` 将其保留给启动流程使用。正常打开有效主库（`not-needed`）或全新库不会触发撤销。
  2. **持久化待撤销标记（跨崩溃窗口）**：在替换主库前，先以临时文件 + fsync + rename + **父目录 fsync** 写入 `<DATABASE_PATH>.recovery-pending`（权限 `0600`，仅含 `version/at/reason`，不含 sid、JWT、密码、媒体 URL 或任何用户数据；第二十二阶段起父目录 fsync 失败即中止恢复，见第 15 节）。若进程在恢复后、撤销落盘前崩溃，或撤销写盘失败被拒绝启动，下次启动即使主库已是“有效数据库”而不再触发 `.bak` 恢复，也会因该标记继续执行强制撤销；只有撤销持久化（含父目录 fsync）成功后才尝试删除标记。
  3. **监听前撤销**：`initDatabase()` 依次执行 `applySchema()`（旧版备份自动补齐 Schema v3 会话表）→ `revokeSessionsAfterBackupRecovery()`，全部完成并成功落盘后 `startServer()` 才调用 `app.listen()`。因此不存在“端口已对外服务但会话尚未撤销”的实例。
  4. **可靠持久化边界**：撤销通过 `runPersistedMutation` 执行，在单次变更中 `UPDATE auth_sessions SET revoked_at=?, revoke_reason='database-backup-recovery' WHERE revoked_at IS NULL`，随后经 `saveDatabase({ requireDirectorySync: true })`（临时文件 + fsync + `.bak` 轮换 + 原子 rename + **父目录 fsync**）落盘。**写盘失败（含父目录 fsync 失败）会回滚内存修改并抛出启动错误，`startServer()` 拒绝启动、进程非零退出，不监听端口**；绝不只修改内存 `revoked_at`。故障解除后重新启动会凭遗留标记重试撤销。
  5. **数据不受影响**：只更新 `auth_sessions` 的撤销列，不删除用户、家庭、家庭数据、媒体记录、上传文件或已有备份；`.bak`、损坏主库 `.corrupt-*` 证据继续保留，不自动删除任何备份/证据；`.recovery-pending` 标记在撤销成功落盘（含目录持久化确认）后清理。**第二十二阶段补充：标记删除失败时保留标记并继续安全运行（`markerCleared:false`），下次启动会再次触发撤销（安全方向：旧会话不会重新激活），期间新登录的会话可能在下次启动时被一并撤销，用户重新登录即可。**
  6. **恢复后必须重新登录**：历史 JWT 因会话 `revoked_at` 非空在 `createAuthGuard` 返回 401；历史媒体链接因会话已撤销返回 401 `media-session-revoked`。用户使用原密码重新登录可创建新会话并正常使用；现有新会话不受影响（仅撤销恢复时已存在的历史会话）。
  7. **安全审计日志**（结构化 JSON，`console.warn`/`console.error`）：
     - 成功：`scope:"database-recovery"`、`event:"recovery_sessions_revoked"`、`at`、`trigger`（`backup-recovery` 或 `recovery-pending-marker`）、`reason:"database-backup-recovery"`、`revokedSessions`（数量）、`persisted:true`、`markerCleared`；
     - 失败：`event:"recovery_session_revocation_failed"`、`at`、`trigger`、`result:"refused-startup"`、`stage`（`persist`/`mutation`）；
     - 日志不包含 sid、会话哈希、JWT、密码、媒体 URL 或任何用户数据。
- **人工恢复补充**：若运维手工用离线快照替换数据库文件（不走 `.bak` 自动恢复），替换后在启动前创建空文件 `<DATABASE_PATH>.recovery-pending`，服务端启动时同样会强制撤销全部历史会话并落盘（随后删除标记）；不创建标记则人工恢复的旧库中历史会话仍保持原状态，这是人工操作必须遵守的步骤。
- **验收测试**：`node --test server/tests/recovery-session-revocation.test.mjs`（真实子进程：场景 A 退出前备份恢复 → 旧 JWT/旧媒体 URL 401、数据/媒体完整、重新登录可用；场景 B 撤销写盘失败 → 拒绝启动且不监听、遗留标记在故障解除后触发撤销；场景 C 重复正常重启不复活已撤销会话、新登录持续可用）、`node --test server/tests/database-backup-recovery.test.mjs`、`node --test server/tests/auth-session-media-access.test.mjs`、`node --test e2e/media-cache-revocation-e2e.test.mjs`。

### 14.2 多实例部署限制与重复写入检测评估（P1）

- **支持范围：仅单实例（单进程 / 单容器）**。每份 `database.sqlite`（及其 `.bak`、`.recovery-pending`、`uploads/`、`media-archive/`）在任意时刻只能由一个应用进程读写。Docker 默认单容器即受支持形态；`restart: unless-stopped`、停机后重启、单容器重建（先停止旧容器再启动新容器）均受支持。
- **明确禁止**：
  - 禁止 `docker compose up --scale familyvault=N`（N>1）、Kubernetes `replicas > 1`、多主机共享同一数据卷（NFS/SMB/云文件共享）运行多个副本；
  - 禁止滚动更新期间新旧进程同时读写同一数据目录（必须保证旧进程完全退出后再启动新进程）；
  - 禁止把同一 SQLite 数据文件挂载给多个实例/工作进程做水平扩展。登录限流也是进程内存计数，多实例不共享且重启清零；媒体撤销状态同样只在单实例内即时一致。
- **原因**：当前数据库层为 `sql.js`（WASM SQLite），启动时把整库载入进程内存，每次写操作导出整库快照写临时文件 + fsync + rename 覆盖主文件并把上一版轮换为 `.bak`。多个进程各自持有独立内存副本并发写会出现后写覆盖（丢失其他实例写入、会话撤销被覆盖、家庭/媒体记录丢失），甚至数据库损坏；文件系统层面没有跨实例的写协调。
- **重复数据库写入进程检测与互斥（第四十六阶段更新）**：**已实现应用层数据目录独占锁**（`server/src/utils/singleInstanceLock.js`，见第 34 节）：数据库初始化前以原子 `mkdir(<dataDir>/.familyvault-instance.lock)`（0700）+ 属主文件 `owner.json`（pid、hostname、platform、boot_id、进程启动时刻 / `/proc/<pid>/stat` starttime、随机 nonce、数据目录、心跳时间、文件系统探测结果）获取独占锁；无法获得锁（其他实例存活/跨主机或共享卷/无法核实身份/共享文件系统/锁路径被篡改或损坏）时**拒绝启动**；写盘前复核锁仍归本进程（丢失/被替换则拒绝写入并进入只读降级，`/api/health` 返回 503）；仅在数据库正常落盘并 `db.close()` 后释放锁，数据库未正常关闭不释放锁，锁释放失败返回结构化失败并记录错误（进程以非零退出码退出），绝不伪报成功；异常退出（SIGKILL/断电）留下的陈旧锁只有同时满足「旧进程已证明死亡（Linux `/proc` starttime/boot_id/僵尸态）且心跳超过宽限期」才允许通过原子隔离接管，PID 仍存活/被复用/跨主机一律拒绝。**仍不支持多写者/多副本**：该锁是单实例启动门禁与写前守卫，不是多实例协调机制，也不改变 `sql.js` 整库内存写回架构；部署层仍必须保证单实例单写者（见 26.3）。人工处理与边界见第 34 节。
- **未来迁移路径（本阶段不仓促实施）**：若需水平扩展，应先将会话/撤销状态与业务数据迁移到共享数据库（如 PostgreSQL/MySQL，`auth_sessions` 表 + 事务/行级撤销），或引入共享会话存储（如 Redis）承载 `sid` 撤销与登录限流计数，同时把媒体文件迁移到共享对象存储并加分布式锁/单写者写入；应用层所有实例每次请求实时查询共享撤销状态，负载均衡无需粘性会话。该迁移涉及数据一致性、故障降级与备份恢复方案重设计，应单独立项，不在本阶段用 Redis 或更换数据库仓促替代。
- **验收方式**：`node --test server/tests/recovery-session-revocation.test.mjs`；`node --test server/tests/single-instance-lock.test.mjs`（单实例互斥/故障注入/真实双进程）；`npm run docker:acceptance` 仍为单容器验证，不覆盖多实例（禁止拓扑）。

### 14.4 第二十一阶段验收命令与发布前检查清单

```bash
node --test server/tests/recovery-session-revocation.test.mjs
node --test server/tests/database-backup-recovery.test.mjs
node --test server/tests/auth-session-media-access.test.mjs
node --test server/tests/*.test.mjs
node --test client/tests/*.test.mjs
npm run staging:acceptance
node scripts/upgrade-acceptance.mjs
# 需先 npm run build：
node --test e2e/media-cache-revocation-e2e.test.mjs
node --test e2e/release-browser-e2e.test.mjs
node --test e2e/pwa-offline-e2e.test.mjs
```

- [ ] 数据库 `.bak` 恢复后（或存在 `.recovery-pending` 标记时）启动日志出现 `database_recovered`（若发生恢复）与 `recovery_sessions_revoked`，`revokedSessions` 数量符合预期；日志不含 sid/JWT/密码/媒体 URL；
- [ ] 恢复后旧 JWT 与旧媒体 URL 均返回 401（`media-session-revoked`），用户重新登录后可正常访问家庭数据与媒体，家庭数据/媒体记录/照片未丢失，`.bak` 与 `.corrupt-*` 证据保留；
- [ ] 撤销会话写盘失败时服务拒绝启动（非零退出、未监听端口），磁盘不出现“撤销仅改内存未落盘却已提供服务”的状态；故障解除后重启可凭 `.recovery-pending` 标记完成撤销；
- [ ] 手工用离线快照替换数据库文件时，已在启动前创建 `<DATABASE_PATH>.recovery-pending` 标记触发强制撤销；
- [ ] 部署保持单实例/单容器（未使用 `--scale`、Kubernetes `replicas>1`、多主机共享卷或重叠滚动更新）；服务端启动时通过数据目录独占锁拒绝并发写者（见第 34 节），部署仍须保证单写者；
- [ ] 已完成服务端/客户端全量、会话撤销、媒体授权、数据库备份恢复、浏览器 E2E、Staging 真实进程恢复、Node 24/26、Docker 部署验收、Android API 26/34/36，等待技术负责人独立复核。

## 15. 第二十二阶段：恢复标记的崩溃持久化加固

### 15.1 实现与崩溃一致性顺序

- **问题根因**：第二十一阶段的 `writeRecoveryPendingMarker()` 只对标记文件本体执行了 fsync 与原子 rename，未对标记父目录执行 fsync。在突然断电或文件系统元数据未持久化时，可能出现“正式数据库替换已落盘，但 `.recovery-pending` 目录项丢失”的窗口：下次启动主库已是恢复出的有效库、不再触发 `.bak` 恢复，也没有标记触发撤销，备份中的旧会话会重新生效。
- **实现位置**（`server/src/models/database.js`）：
  1. `syncDirectoryStrict(fsImpl, dirPath)`：严格目录持久化，返回成功才代表 rename 的目录项获得持久化确认；任何 open/fsync/close 失败（包括平台/文件系统不支持）都抛出带 `directorySyncFailed`、`directorySyncUnsupported` 标记的错误，**不吞错、不退化为 best-effort**。
  2. `writeRecoveryPendingMarker()` 固定顺序：临时文件 `wx`/`0600` 创建 → 写入 → fsync 文件 → 关闭 → 原子 rename 到 `<DATABASE_PATH>.recovery-pending` → **fsync 标记父目录**。任一步失败（阶段记录在 `recoveryMarkerStage`：`create` / `write` / `file-fsync` / `close` / `rename` / `directory-fsync`）都会清理临时文件/标记并抛错，`openDatabaseForPath()` 在**隔离损坏主库和替换正式数据库之前**中止恢复（`result:"recovery-marker-failed"`），损坏主库与 `.bak` 字节保持不变。
  3. 隔离损坏主库：`rename` 为 `<db>.corrupt-<时间戳>-<随机hex>` 后立即 **fsync 父目录**；失败时尝试归还隔离文件并中止恢复（`result:"quarantine-failed"`），不进入替换流程。
  4. 替换正式数据库：写 `<db>.recover.tmp-<token>`（`0600`）→ fsync 文件 → 关闭 → rename 到主库路径 → **fsync 父目录**。rename 前失败按既有 `recovery-interrupted` 回滚；**rename 后父目录 fsync 失败时**恢复结果未获确认，不记录 `database_recovered`，保留恢复待撤销标记、隔离证据与 `.bak`，抛出启动错误拒绝本次启动（`result:"recovery-replace-durability-failed"`）。下次启动若主库已是恢复出的有效库，将凭遗留标记强制撤销历史会话后再提供服务。
  5. 撤销会话落盘：`revokeSessionsAfterBackupRecovery()` 使用 `saveDatabase({ requireDirectorySync: true })`，undo 修改落盘必须在 rename 后成功 fsync 父目录，**确认撤销持久化后**才尝试删除 `.recovery-pending` 标记。**第二十三阶段起标记清理同样严格要求“unlink + 父目录 fsync”双成功：清理失败不回滚已落盘的撤销结果，但不记录 `markerCleared:true` 并 fail-closed 拒绝启动（未监听端口），不再继续运行创建新登录会话；详见第 16 节。**
  6. 普通写盘路径（`saveSnapshotToFile` 默认 `requireDirectorySync` 未开启）保持原有 best-effort 目录 fsync 语义（避免 rename 已完成却因目录 fsync 失败回滚造成内存/磁盘分裂）；**恢复流程的标记写入、隔离/替换顺序确认、恢复后撤销落盘均为严格 fail-closed**，两者边界在代码注释与本手册中明确区分，不把 best-effort 宣称为可靠保证。
- **审计日志字段**（`scope:"database-recovery"`，仍不含任何 sid/JWT/密码/媒体 URL/用户数据）：
  - 成功恢复：`event:"database_recovered"` 增加 `markerDirectorySynced:true`；
  - 标记阶段失败：`event:"database_recovery_failed"`、`result:"recovery-marker-failed"`、`markerStage`、`markerErrorCode`、`directorySyncUnsupported`（仅目录阶段）；
  - 隔离阶段失败：`result:"quarantine-failed"`、`quarantineStage`（`rename`/`directory-fsync`）、`quarantineErrorCode`；
  - 替换后失败：`result:"recovery-replace-durability-failed"`、`directorySyncStage:"after-database-replace"`、`directorySyncErrorCode`、`directorySyncUnsupported`；

### 15.2 不同部署平台与文件系统的目录 fsync 支持边界

- **判定原则**：目录 fsync 必须由运行时真实执行成功才算“已持久化确认”。以下任一错误码都视为目录 fsync 失败或不受支持并触发 fail-closed：`EIO`、`ENOSPC`、`EROFS`、`EINVAL`、`ENOTSUP`、`EOPNOTSUPP`、`ENOSYS`、`EPERM`、`EACCES`、`EBADF`、`EISDIR`。其中 `EINVAL/ENOTSUP/EOPNOTSUPP/ENOSYS/EPERM/EACCES/EBADF/EISDIR/EROFS` 会在日志中标记 `directorySyncUnsupported:true`。
- **Linux（生产 Docker 主要形态）**：本地文件系统（ext4、xfs、btrfs 等）通过 `open(dir, O_RDONLY | O_DIRECTORY)` + `fsync` 执行，通常支持；Docker 命名卷/绑定挂载是否支持取决于宿主机底层文件系统，overlay2 通常可透传到底层文件系统。若底层返回 `EINVAL/ENOTSUP` 等，恢复会在标记阶段/隔离阶段/替换阶段 fail-closed 中止并拒绝启动，不会继续替换数据库。
- **macOS**：APFS/HFS+ 上以 `O_RDONLY`（如支持 `O_DIRECTORY`）打开目录后 `fsync` 执行，本地卷通常支持。
- **Windows**：Node/libuv 对只读目录句柄执行 `fsync` 会返回 `EPERM`（实测 Node 22.23.4）。代码在 `win32` 上改用 `O_RDWR` 目录句柄调用 `fsync`（libuv 映射为 `FlushFileBuffers`），本机 NTFS 卷已由真实文件测试与真实进程测试验证通过。ReFS/exFAT/FAT、网络映射盘（SMB/CIFS）、部分虚拟化/过滤驱动文件系统未逐一验证；若其拒绝 `fsync` 或打开目录，恢复将按上述规则 fail-closed 中止，不会降级为 best-effort。
- **网络/共享/分布式文件系统（NFS、SMB/CIFS、部分 FUSE/对象存储挂载）**：目录 fsync 语义可能缺失、返回 `EINVAL/ENOTSUP`，或不同客户端一致性无法保证。生产数据目录**必须使用支持目录 fsync 的本地块存储卷**；多实例共享同一数据卷本身已被 14.2 禁止。
- **不支持目录 fsync 时的处置**：自动恢复 fail-closed 拒绝启动（不会隔离或替换数据库）；运维应将 `data/` 迁移到支持目录 fsync 的本地文件系统后重试启动，或按 12.5 人工恢复流程处理（人工替换后仍须在启动前创建 `<DATABASE_PATH>.recovery-pending` 标记）。不得为了“让启动通过”而绕过/降级目录 fsync 断言或手工删除 `.recovery-pending` 标记。
- **验证方法**：恢复启动日志应出现 `"event":"database_recovered"` 且 `"markerDirectorySynced":true`，且无 `database_recovery_failed`（`recovery-marker-failed` / `quarantine-failed` / `recovery-replace-durability-failed`）；测试套件中 `recovery-marker-durability.test.mjs` 已用故障注入覆盖标记写入/文件 fsync/rename/父目录 fsync 失败、崩溃恢复与标记清理失败。

### 15.3 第二十二阶段验收命令与检查清单

```bash
node --test server/tests/recovery-marker-durability.test.mjs
node --test server/tests/recovery-session-revocation.test.mjs
node --test server/tests/database-backup-recovery.test.mjs
node --test server/tests/*.test.mjs
node --test client/tests/*.test.mjs
npm run staging:acceptance
node scripts/upgrade-acceptance.mjs
# 需先 npm run build：
node --test e2e/media-cache-revocation-e2e.test.mjs
node --test e2e/release-browser-e2e.test.mjs
node --test e2e/pwa-offline-e2e.test.mjs
```

- [ ] 数据目录位于支持目录 fsync 的本地文件系统/卷；恢复日志出现 `"markerDirectorySynced":true`，无 `recovery-marker-failed`、`quarantine-failed`、`recovery-replace-durability-failed`；
- [ ] 若启动日志出现上述目录持久化失败结果，服务已拒绝启动且未对外监听；未删除 `.corrupt-*` 证据、`.bak` 或 `.recovery-pending` 标记（替换后失败时标记保留）；
- [ ] 异常断电/崩溃后重启：若恢复曾进入任何阶段，旧 JWT 与旧媒体 URL 均 401（`media-session-revoked`），用户重新登录后家庭数据与媒体完整；
- [ ] 目录 `data/` 下无 `.recovery-pending.tmp-*`、`.recover.tmp-*` 残留；恢复成功后 `.recovery-pending` 被清理（第二十三阶段起：unlink 与父目录 fsync 均成功才记录 `markerCleared:true`；清理失败则撤销已落盘不回滚但拒绝启动且不监听端口，故障解除后下次启动重新检查并清理，见第 16 节）；
- [ ] 未在多实例/共享网络卷拓扑上启用自动恢复（单实例要求见 14.2）；
- [ ] 已完成服务端全量、客户端全量、真实进程崩溃/写盘失败/重复重启、Staging 真实进程恢复、Node 24/26、Docker、Android API 26/34/36 验收，等待技术负责人独立复核。

## 16. 第二十三阶段：恢复标记清理的持久化闭环

### 16.1 实现与清理顺序

- **问题根因**：第二十二阶段中 `removeRecoveryPendingMarker()` 只执行 `unlink`，未对标记父目录执行 `fsync`。若恢复成功后标记删除未获持久化确认，突然断电可能导致已删除的 `.recovery-pending` 目录项重新出现，下一次启动将再次撤销全部会话（包括恢复后新登录的会话）。同时第二十二阶段“删除失败时保留标记并继续运行”的策略允许在标记状态不确定时继续创建新登录会话，不满足 fail-closed 要求。
- **实现位置**（`server/src/models/database.js`）：
  1. `removeRecoveryPendingMarker(fsImpl, markerPath, options)` 改为严格的“unlink + 父目录 fsync”协议：检查存在 → `unlink` → `syncDirectoryStrict(父目录)`。返回 `{ existed, cleared, stage, errorCode, directorySyncUnsupported, error }`；**只有实际 unlink 成功且父目录 fsync 成功才返回 `cleared:true`**；unlink 失败、父目录 fsync 失败（含平台/文件系统不支持）或标记不存在（`stage:"missing"`）均返回 `cleared:false` 与失败阶段/错误码，不吞掉错误。不把 best-effort 宣称为已可靠清除。
  2. **所有 `.recovery-pending` 删除路径统一走该严格协议**：① 恢复后撤销会话落盘成功后的标记清理；② `writeRecoveryPendingMarker()` 在标记目录 fsync 失败后的清理；③ 隔离损坏主库阶段失败后的清理；④ 正式数据库替换中断后的清理。失败日志补充 `markerCleanupCleared`/`markerCleanupStage`/`markerCleanupErrorCode`/`markerCleanupDirectorySyncUnsupported` 字段，仍不含 sid、JWT、密码、媒体 URL 或用户数据。
  3. **撤销先可靠落盘、标记后严格清理**：`revokeSessionsAfterBackupRecovery()` 先通过 `saveDatabase({ requireDirectorySync: true })` 确认撤销写入正式库（含 rename 后父目录 fsync），再调用严格协议清理标记。**清理失败绝不回滚已确认的撤销结果**（不调用 `restoreSnapshot`），但不得记录 `markerCleared:true`。
  4. **标记清理失败时的最终启动行为（fail-closed）**：若 unlink 失败、父目录 fsync 失败或应存在的标记缺失，本次进程：
     - 输出 `event:"recovery_sessions_revoked"`（`persisted:true`、`markerCleared:false` 及清理阶段/错误码）与 `event:"recovery_marker_cleanup_failed"`（`result:"refused-startup"`、`revocationPersisted:true`、`markerStage`、`markerErrorCode`、`directorySyncUnsupported`）；
     - `initDatabase()` 抛出错误（消息含“历史会话已可靠撤销并落盘，但恢复待处理标记未能可靠清除…拒绝启动（未开始监听端口）”），`startServer()` 在 `app.listen()` 之前拒绝，进程非零退出、**不监听任何 HTTP 端口**，因而不可能在标记状态不确定期间创建新的登录会话；
     - 下次启动重新检查标记：若标记仍在（unlink 失败/断电后重新出现），再次撤销全部活动会话并重试严格清理；若 unlink 实际已生效且标记不存在（仅删除的持久化未获确认），则按已持久化的撤销结果健康启动（旧 JWT/旧媒体 URL 仍 401），若之后断电使标记重新出现，下次启动仍会再次撤销；若存储持续拒绝 unlink/目录 fsync，服务将持续拒绝启动，需运维修复存储/权限（不得手工删除标记或绕过目录 fsync 断言）。
  5. **重复撤销保护保留**：标记残留触发的第二次/多次撤销仍只执行 `UPDATE auth_sessions SET revoked_at=?, revoke_reason='database-backup-recovery' WHERE revoked_at IS NULL`，不删除用户、家庭、家庭数据、媒体记录、上传文件、`.bak` 或 `.corrupt-*` 证据；已撤销会话不再重复处理，家庭数据与媒体保持完整，重新登录即可。
  6. 测试钩子新增恢复流程阶段 `revocation-persisted`、`marker-unlinked`、`marker-cleared`（生产环境为 `null`），仅用于真实子进程崩溃注入。
- **行为变更（相对第二十二阶段）**：第二十二阶段“标记删除失败保留标记并继续安全运行”的行为已被本阶段取代——标记清理失败现在一律拒绝启动；第二十二阶段的标记写入/隔离/替换目录 fsync 失败测试（`recovery-marker-durability.test.mjs` A–D、隔离/替换后目录 fsync 失败、持久化顺序）保持原要求并继续通过。

### 16.2 第二十三阶段验收命令与检查清单

```bash
node --test server/tests/recovery-marker-cleanup-durability.test.mjs
node --test server/tests/recovery-marker-durability.test.mjs
node --test server/tests/recovery-session-revocation.test.mjs
node --test server/tests/database-backup-recovery.test.mjs
node --test server/tests/*.test.mjs
node --test client/tests/*.test.mjs
npm run staging:acceptance
node scripts/upgrade-acceptance.mjs
# 需先 npm run build：
node --test e2e/media-cache-revocation-e2e.test.mjs
node --test e2e/release-browser-e2e.test.mjs
node --test e2e/pwa-offline-e2e.test.mjs
```

- [ ] 恢复成功后日志同时出现 `recovery_sessions_revoked`（`markerCleared:true`、`persisted:true`）且 `.recovery-pending` 已清理；目录 `data/` 下无 `.recovery-pending.tmp-*`、`.recover.tmp-*` 残留；
- [ ] 若日志出现 `recovery_marker_cleanup_failed`（`result:"refused-startup"`）与 `markerCleared:false`，确认进程非零退出且未监听端口；未手工删除标记、未回滚/清空数据库；按日志 `markerStage`/`markerErrorCode` 修复存储或权限后重启重新检查（标记残留会再次撤销并清理）；
- [ ] 清理阶段任意时刻崩溃/断电后重启：旧 JWT 与旧媒体 URL 始终 401（`media-session-revoked`），重新登录后家庭数据与媒体完整；
- [ ] 标记残留导致重复撤销时：仅活动会话被撤销、家庭数据/媒体记录/照片完整，未删除 `.bak`/`.corrupt-*` 证据或用户数据；
- [ ] 正常数据库启动不产生恢复/撤销/清理失败事件，现有会话保持有效；
- [ ] 恢复后创建的新会话在标记可靠清理后连续重启仍保持有效；
- [ ] 已完成服务端全量（含新增 `recovery-marker-cleanup-durability.test.mjs`）、客户端全量、Staging 真实进程恢复、升级验收、浏览器 E2E、Node 24/26、Docker、Android API 26/34/36 验收，等待技术负责人独立复核。

## 17. 第二十四阶段：Windows 持久化验证与发布前审计准备

### 17.1 Windows 真实 NTFS 持久化验证（CI `windows-ntfs-recovery`）

- **验证环境**：GitHub Actions `windows-latest`（Windows Server 2025，`Microsoft Windows NT 10.0.26100.0`，Node 24.24.0），系统盘 `C:` 与 runner 临时盘 `D:` 均经 `Get-Volume` 确认为 `FileSystemType=NTFS`、`DriveType=Fixed`；测试临时目录来自 `os.tmpdir()`（`C:/Users/RUNNER~1/AppData/Local/Temp`，NTFS）。Job 在安装依赖前显式检查 runner 临时卷、系统临时目录卷与 `os.tmpdir()` 所在卷均为 NTFS，非 NTFS 直接失败。
- **覆盖的 Windows 持久化语义**：
  1. **目录句柄打开方式**：`syncDirectoryStrict()` 在 `win32` 使用 `O_RDWR` 打开父目录句柄（Node/libuv 对只读目录句柄执行 `fsync` 返回 `EPERM`，实测 Node 22.23.4），随后调用 `fsyncSync`（libuv 映射为 `FlushFileBuffers`）。
  2. **标记文件 rename 后目录持久化**：`writeRecoveryPendingMarker()` 顺序为创建临时文件（`wx`/`0600`）→ 写入 → 文件 `fsync` → close → rename 到 `.recovery-pending` → 父目录 `syncDirectoryStrict()`；Windows CI 真实进程测试覆盖写入失败、文件 fsync 失败、rename 失败、父目录 fsync 失败（EIO/ENOTSUP/EINVAL）时中止恢复且不隔离/替换主库。
  3. **标记 unlink 后目录持久化**：`removeRecoveryPendingMarker()` 顺序为存在检查 → `unlink` → 父目录 `syncDirectoryStrict()`；仅两者均成功返回 `cleared:true`。Windows CI 覆盖 unlink 成功 + 父目录 fsync 成功、unlink 失败（EPERM）、unlink 成功 + 父目录 fsync 失败（EIO）与清理阶段崩溃注入。
  4. **持久化失败 fail-closed**：标记创建/清理/撤销落盘/隔离或替换主库的目录 fsync 失败时进程非零退出且未执行 `app.listen()`（不监听端口）；已确认的撤销结果不回滚；`markerCleared:true` 仅在双成功后记录。
  5. **恢复后连续重启新会话有效**：标记可靠清除后恢复流程创建的新会话在连续多次重启中保持 200，旧 JWT 与旧媒体 URL 持续 401（`media-session-revoked`），家庭数据与媒体完整。
- **平台验证结果区分（不得混用）**：
  - **Windows CI 实测**（GitHub Actions `windows-latest`，真实 NTFS）：恢复专项 6 个测试文件 **34/34 通过**；Windows 服务端全量 **257/257 通过**（Job `windows-ntfs-recovery`，Run `50951884151` / Job `157293032061`）。
  - **Linux CI 实测**（GitHub Actions `ubuntu-latest`，ext4/overlayfs）：服务端全量 257/257、客户端单测、构建与校验、浏览器 E2E、Staging/升级验收、Docker、Android 构建/模拟器验收（见 PR #2 与验收报告）。
  - **本地人工测试**（非 CI，Windows 11 本机 C: NTFS，Node 22.23.4）：恢复专项 34/34 通过，仅作为开发期辅助证据，不替代 Windows CI。
- **未在 Windows 验证的边界**：ReFS、exFAT/FAT、SMB/CIFS 网络映射盘、虚拟化过滤驱动文件系统未逐一实测；不支持或拒绝目录 fsync 的文件系统按 fail-closed 拒绝启动，不降级为 best-effort。

### 17.2 恢复标记异常路径补测

新增 `server/tests/recovery-marker-edge-cases.test.mjs`（4/4 通过，Windows/Linux 均执行）：

- **标记文件不存在**：恢复标记持久化后、撤销前标记被移除 → `removeRecoveryPendingMarker()` 返回 `stage:"missing"`、`cleared:false`，日志 `markerCleared:false` + `markerCleanupStage:"missing"` + `recovery_marker_cleanup_failed`（`result:"refused-startup"`），撤销已落盘不回滚，拒绝启动未监听端口；下次健康启动不重复撤销，旧会话仍失效。
- **标记文件 unlink 失败**：注入 `EPERM` → 记录 `markerCleanupStage:"unlink"` / `markerCleanupErrorCode:"EPERM"`，标记保留，拒绝启动；故障解除后重启凭残留标记再次撤销并 `markerCleared:true` 清理。
- **unlink 成功但目录 fsync 失败**：由 `recovery-marker-cleanup-durability.test.mjs` B 覆盖（`markerCleanupStage:"directory-fsync"` / `EIO`，拒绝启动，下次启动重新检查）。
- **标记清理失败后重启**：`recovery-marker-cleanup-durability.test.mjs` B、`recovery-marker-durability.test.mjs` I 与新增 B 均覆盖故障解除后重新撤销/清理与健康启动不重复撤销。
- **标记清理成功后连续重启**：`recovery-marker-cleanup-durability.test.mjs` G、`recovery-marker-durability.test.mjs` F 覆盖连续 3 次重启新会话保持有效。
- **恢复标记创建失败时的清理失败路径**：新增 C（单元级，真实临时目录）覆盖创建阶段父目录 fsync 失败后清理 unlink 失败（`markerCleanupStage:"unlink"`/`EPERM`，标记保留）与清理目录 fsync 失败（`markerCleanupStage:"directory-fsync"`/`EIO`，标记已 unlink 未获确认）两种变体；新增 D（真实进程）覆盖创建目录 fsync 失败 + 清理目录 fsync 失败 → 拒绝启动、主库与 `.bak` 保持原样、无隔离证据/临时残留，故障解除后重启完成恢复并撤销旧会话。
- 所有失败路径均 fail-closed：`initDatabase()` 抛错、`startServer()` 未监听端口、无 `Server running` 日志、无 `markerCleared:true`。

### 17.3 依赖风险跟踪（plist 7 项 High 告警）

- `docs/security/dependency-dispositions.json` 中 7 项 `accepted` 记录（`plist`、`simple-plist`、`xcode`、`native-run`、`@capacitor/cli`、`@capacitor/assets`、`@trapezedev/project`，advisory `GHSA-rwwr-mcmf-whxp`）保持原状：未伪造 `fixed`、未删除记录、未强制 override 不兼容的 `plist` 版本、未降低服务端生产依赖门禁（`npm audit` 全部范围 high=7，server 生产闭包 108 包 critical=0/high=0，门禁要求未放宽）。
- 上游跟踪复核（2026-12-22）：`plist` 最新版本 `6.0.1`，但 `@capacitor/cli@9.2.0`、`native-run@2.1.0` 仍声明 `plist ^3.1.0`；`@capacitor/assets@4.0.0` 仍声明 `@trapezedev/project ^7.0.10`；`@trapezedev/project@7.1.13` 声明 `plist ^3.0.4` 与 `xcode ^4.0.0`；`xcode@4.0.0` 声明 `simple-plist ^1.3.1`；`simple-plist@1.3.1` 声明 `plist ^3.0.5`。继续跟踪上游 `plist` 5.x/6.x 兼容进度，上游迁移后重新安装并复跑门禁再移除对应记录。

### 17.4 第二十四阶段验收命令与检查清单

```bash
# Windows（GitHub Actions windows-latest 或本机 NTFS）
node --test server/tests/recovery-marker-cleanup-durability.test.mjs server/tests/recovery-marker-durability.test.mjs server/tests/recovery-marker-edge-cases.test.mjs server/tests/recovery-session-revocation.test.mjs server/tests/database-backup-recovery.test.mjs server/tests/release-restart-recovery.test.mjs
node --test "server/tests/*.test.mjs"
# Linux（GitHub Actions ubuntu-latest）
node --test server/tests/*.test.mjs
node --test client/tests/*.test.mjs
npm run build && node scripts/verify-client-build.mjs
node scripts/dependency-security-gate.mjs
```

- [ ] Windows Job 显式输出 `FileSystemType=NTFS`（runner 临时盘、系统临时目录与 `os.tmpdir()` 所在卷）且恢复专项 34/34、服务端全量 257/257 通过；
- [ ] 恢复标记不存在/unlink 失败/清理目录 fsync 失败/标记创建失败清理失败路径均 fail-closed：非零退出、未监听端口、无 `markerCleared:true`、撤销已落盘不回滚、日志阶段与错误码准确；
- [ ] Windows 与 Linux 目录 fsync 实际行为均被真实测试覆盖，不把本地人工测试当作 GitHub Actions 实测；
- [ ] 依赖门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`，7 项 accepted 记录保留且未修改为 fixed，`plist` 上游仍为 `^3.x`；
- [ ] 等待技术负责人独立复核，不自行宣布可发布。

## 18. 第二十五阶段：媒体备份与恢复的严格持久化

### 18.1 实现与持久化顺序

- **统一严格目录同步实现**：抽取 `server/src/utils/durableDirectorySync.js`，数据库恢复（`database.js`）与媒体备份/恢复（`mediaIntegrity.js`）共用同一 `syncDirectoryStrict()` 语义，避免两套持久化机制：
  - POSIX：`O_RDONLY | O_DIRECTORY` 打开目录句柄并 `fsync`；
  - Windows：Node/libuv 对只读目录句柄 `fsync` 返回 `EPERM`，使用 `O_RDWR` 打开目录句柄后 `fsync`（libuv 映射为 `FlushFileBuffers`）；
  - open / fsync / close 任一步失败都抛出带 `directorySyncFailed`、`directorySyncUnsupported`、`directorySyncStage`（`open`/`fsync`/`close`）、`directorySyncTarget`、`code` 的错误，不吞错、不退化为 best-effort。
- **移除 `fsyncDirBestEffort()`**：`mediaIntegrity.js` 不再存在“捕获目录 fsync 异常后继续返回 `ok:true`”的路径。
- **新建目录项持久化**：`ensureDirectoryDurableSync()` 在递归 `mkdir` 前自上而下识别本次新增目录链 `[top, ..., destDir]`，创建后依次执行 `fsync(parent(top)) → fsync(top) → ... → fsync(destDir)`，保证每一级新建目录在其父目录中的目录项均获持久化确认。
- **备份顺序（`placeVerifiedCopySync()`，operation=backup）**：
  1. 严格持久化目标目录（含本次新建目录链）；
  2. 复制源文件到同目录临时文件（`wx`/`0600`）→ 文件完整写入 → 文件 `fsync`；
  3. 校验临时文件大小与 SHA-256 等于源文件/记录值；
  4. 同目录 `linkSync(temp, dest)` 原子落位（目标已存在必定 `EEXIST`，绝不覆盖；不支持硬链接直接失败）；
  5. 清理临时路径；
  6. 落位后严格 `syncDirectoryStrict(destDir)`；**失败时回滚本次刚创建的 `dest` 链接（`destinationRolledBack`）**，返回 `ok:false`、`status:503`、`reason:"backup-io-error"`、`directorySyncFailed:true` 等明确字段，绝不报告备份成功；
  7. 目标已存在且内容一致时，幂等成功前同样严格 `syncDirectoryStrict(destDir)`，目录 fsync 失败则返回失败且不修改已有备份；
  8. 目标已存在但内容不一致返回 409 `backup-conflict`，绝不覆盖已有文件。
- **恢复顺序（`placeVerifiedCopySync()`，operation=restore）**：与备份相同步骤，源为已校验 SHA-256 的备份文件、目标为 uploadDir 下目标路径；已有目标一致时幂等成功前严格 fsync 目标目录，不一致返回 409 `restore-target-conflict` 绝不覆盖；任何失败/回滚仅涉及本次新建临时文件或本次新建目标链接，**不删除或修改原始备份与已有媒体文件**。
- **不支持场景处理**：目录 fsync 不被支持（`EINVAL`/`ENOTSUP`/`EOPNOTSUPP`/`ENOSYS`/`EPERM`/`EACCES`/`EBADF`/`EISDIR`/`EROFS`）或文件系统不支持硬链接时，备份/恢复明确失败并 fail-closed（`directorySyncUnsupported:true` 可诊断），不会退化为非原子复制或 best-effort 成功。

### 18.2 家庭切换与归档联动

- `joinFamily()` 在进入归档事务前调用 `backupFamilyMediaSync()`；任一媒体项（含目录 fsync/持久化失败）失败则返回 `ok:false`、`reason:"media-backup-failed"`，不写 `family_join_archives`、不修改 `family_memberships`、不改变 `family_data`/`media_files`、不修改源文件；备份成功后才进入事务写归档并切换 membership。
- `restoreMembershipArchive()` 在切换 membership 前执行当前家庭备份与目标归档家庭媒体恢复；媒体恢复失败（备份缺失/哈希不匹配/目录持久化失败等）返回 `ok:false`、`reason:"media-restore-failed"`，不切换 membership、不追加归档、不删除原始备份。

### 18.3 故障注入测试（`server/tests/media-durability.test.mjs`，19 项）

- **P1-2 备份**：真实复制成功与目录/文件持久化顺序（新建目录父→子严格 fsync、临时文件写入+fsync、硬链接后目标目录严格 fsync）、全新 Node 子进程“重启”后备份存在且 SHA-256 正确；已有正确备份幂等（含目录 fsync 失败拒绝成功）；已有错误备份拒绝覆盖；临时文件写入失败；临时文件 fsync 失败；硬链接失败（EIO/EPERM/ENOTSUP）；目标目录 fsync 失败（EIO/ENOTSUP/EINVAL，`destinationRolledBack:true` 且无目标残留）；新建目录父目录 fsync 失败；目录打开失败（EACCES）与关闭失败（EIO，`directorySyncStage` 准确）；家庭级备份失败摘要无虚假成功项。
- **P1-3 恢复**：备份缺失、备份 SHA-256 不匹配（不写目标、不删除/修改备份）；临时文件 fsync 失败；目标目录 fsync 失败（EIO/ENOTSUP，回滚目标、备份不变）；恢复目录创建父目录 fsync 失败；目录关闭失败；已有目标一致幂等成功并严格 fsync 目标目录（目录 fsync 失败拒绝成功）、内容不一致拒绝覆盖。
- **P1-4 联动**：离开家庭前备份目录 fsync 失败阻止加入且 membership/归档/family_data/media_files/源文件均不变；备份成功后归档 `mediaBackup.ok:true` 且备份真实存在；归档恢复时媒体 SHA 不匹配或目录 fsync 失败均不切换 membership、不新增归档、不删除原始备份。

### 18.4 跨平台验证边界与验收命令

```bash
# Linux CI（ubuntu-latest，ext4/overlayfs）与 Windows CI（windows-latest，真实 NTFS）
node --test server/tests/media-durability.test.mjs server/tests/media-backup.test.mjs server/tests/media-archive.test.mjs server/tests/media-switch-compat.test.mjs
node --test "server/tests/*.test.mjs"
# 本机人工辅助（不作为 CI 实测的替代）
node --test server/tests/media-durability.test.mjs
```

- Linux 与 Windows CI 均显式执行媒体备份/恢复严格持久化专项测试；Windows Job 在真实 NTFS 上运行同一套测试文件（覆盖目录句柄 `O_RDWR` + `FlushFileBuffers`、硬链接、新建目录项与目标目录项持久化）。
- 尚未逐一实测的非本地场景：ReFS、exFAT/FAT、SMB/CIFS 网络盘、虚拟化过滤驱动文件系统；如不支持目录 fsync 或硬链接，按 fail-closed 明确失败（返回结构化错误字段，不报告成功）。
- 依赖安全状态保持第二十四阶段记录：7 项 `plist` 相关 `accepted` 记录不修改、不伪造 fixed、不删除、不降级生产依赖门禁。
- 验收清单：
  - [ ] `media-durability.test.mjs` 19/19 通过（Linux CI 与 Windows NTFS CI 均实测）；
  - [ ] 现有媒体测试（`media-backup`、`media-archive`、`media-switch-compat`、`media-integrity`）及服务端全量回归全部通过；
  - [ ] 任何目录 open/fsync/close 失败、硬链接失败或不支持目录 fsync 的文件系统均 fail-closed，接口/归档流程不报告成功，已有备份/源文件/原始备份不被覆盖或删除；
  - [ ] Windows CI 日志可确认真实 NTFS 与测试结果；本地人工测试单独标注、不冒充 CI；
  - [ ] 等待技术负责人独立复核，不自行宣布可发布。

## 20. 第二十七阶段：Android API 34 索引确认、系统回收与目录竞争窗口

### 20.1 API 34 PhotoPicker “No photos or videos” 的成因

- 在 AOSP 14（API 34）中，PhotoPicker 打开时 `PickerDataLayer.fetchMediaInternal()` 只调用一次 `PickerSyncController.syncAllMedia()`，然后查询 Picker 自身数据库；该文件由 MediaProvider 后台扫描异步推送。若夹具写入后 MediaStore 索引尚未提交，首次同步读到 0 行，后续 `MEDIA_INCREMENTAL` 推送 2 行也不会让已经打开的 UI 自动刷新。API 36 当时通过是因为后台扫描在打开选择器前已完成。
- 可见性条件：`media_type IN (1,3)`、`is_pending=0`、`is_trashed=0`、`volume_name=external_primary`、`generation_modified>0`（API 30+）、`_size` 与 MIME/路径正确。注意 `content://media/external/images/media` 集合没有 `media_type` 列，查询投影不可包含该列（否则 `java.lang.IllegalArgumentException: Invalid column media_type`）。
- 手动触发扫描的正确命令：`content call --uri content://media --method scan_file --arg /sdcard/Download/<file>` 与 `content call --uri content://media --method scan_volume --arg external_primary`；`--arg volume_name=external` 是错误格式，无法定位卷。

### 20.2 验收脚本的索引确认与重试策略（不降低标准）

1. 推送图片到 `/sdcard/Download` 与 `/sdcard/DCIM` 后，逐路径同步 `scan_file` 并执行 `scan_volume --arg external_primary`；
2. 轮询 `content query --uri content://media/external/images/media --projection ...`，按 API 级别校验上述元数据，并要求连续两次行签名一致（`stableCount>=2`）才判定索引就绪；未就绪时回退 `MEDIA_SCANNER_SCAN_FILE` 广播 + `content insert`，仍失败则 fail-closed 并保存查询结果；
3. 若系统选择器仍显示 “No photos or videos”，等待 6500ms 后关闭并重新打开真实选择器（最多 3 次）；每次都必须真实点击图片并确认 WebChromeClient 回调、URI 上传与展示；
4. API 34 `google_apis` 模拟器首次启动后 GMS 模块配置更新会自重启，系统可能连带回收依赖 `FontsProvider` 的应用进程（logcat：`Killing ... depends on provider ... in dying proc com.google.android.gms.persistent`，无应用 FATAL）。仅在该精确场景下，`media-upload-image` 重启应用后完整重跑本项（重新真实选择并上传）；应用自身崩溃或业务断言失败仍直接失败；
5. `REQUIRED_CHECK_IDS` 仍为 21 项，`OPTIONAL_CHECK_IDS.length===0`；不得跳过 API 34、不得将失败项改为 optional、不得伪造选择器回调。失败时保存 `failure-screen.png`、`failure-focus.txt`、`failure-logcat.txt`、`failure-mediastore.json/.txt`。

### 20.3 验收命令与实测记录

```bash
node --test server/tests/android-emulator-acceptance.test.mjs
node --check scripts/android-emulator-acceptance.mjs
# CI 内实际执行（API 26 / 34 / 36 三个必需 Job）
node scripts/android-emulator-acceptance.mjs --api-level 34
```

- 最终代码 HEAD `3a13ea8a906cb92d109bd0fa44ada9a988169b4b`，CI Run [`50966992237`](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/50966992237) 整体 success：API 26/34/36、Linux 全量、Windows NTFS 全量、媒体专项、Docker、Staging、Schema 升级、依赖门禁均通过；`android-api24-emulator` 仍按既有条件 skipped。
- API 34 产物 `r27e-android-emulator-api34.zip`：`result.json` `gate.ok:true`、21/21 pass；`mediaStoreEvidence.mediaStore.ready=true`、连续 2 次稳定；真实选中 DCIM 图片 `1000000017.png`（70 字节、`image/png`），上传后签名下载 SHA-256 `c414cd0e...ce77` 与夹具一致，`integrityFailed=0`；`family-switch` 与后续依赖项全部 pass；`systemKillRetries` 为空（本轮未触发系统回收重试）。

### 20.4 目录路径竞争窗口与部署权限要求

- `assertDirectoryPathRealSync()`/`ensureDirectoryDurableSync()` 逐级 `lstatSync` 拒绝符号链接/junction，`mkdirSync` 前后双重校验；`backupMediaFileSync()`/`restoreMediaFileSync()` 在读取、幂等分支与写入前校验目录链。这些措施可以拒绝“已经是符号链接”的目录，但不能消除“`lstat` 校验完成后、打开/创建/链接前被同一 UID 进程或 root 替换”的 TOCTOU 窗口。
- Node 标准 `fs` 不提供 `openat`/`mkdirat`/`linkat`；`O_NOFOLLOW` 只保护最后一级，Windows 无目录句柄相对路径 API。彻底修复需要原生 addon 或大范围重构，本阶段不做，也不宣称已解决。
- 部署必须满足：`DATABASE_PATH`、`UPLOAD_DIR`、`MEDIA_BACKUP_DIR` 及所有祖先目录由专用非特权账户独占可写；Linux 建议 `0700`/`0750` 专用组、`umask 027/077`、禁止共享 UID 与全局可写目录；Windows NTFS ACL 仅授予服务账户 `Modify`，移除 `Users`/`Authenticated Users` 写权限。当前 `Dockerfile` 运行阶段未声明 `USER`，容器以 root 运行、数据卷 root 所有，部署时必须显式降权并正确设置卷属主。
- 依赖路径的失败仍保持 fail-closed：目录校验失败、写入失败、目录 fsync 失败均返回 503 并保留源文件/原始备份，不把外部目录内容误判为幂等成功。

### 20.5 检查清单

- [ ] API 34 在索引确认后真实打开系统选择器、真实选择并上传图片，签名下载 SHA-256 与夹具一致；
- [ ] `media-download-image`、`family-switch` 等后续依赖项 21/21 pass，无 optional 豁免；
- [ ] Linux 与 Windows NTFS 全量、媒体专项、Docker、Staging、Schema 升级、依赖门禁在最终 Run 中通过；
- [ ] 部署目录权限按 20.4 配置；未配置前不得宣称目录竞争窗口已消除；
- [ ] 等待技术负责人独立复核，不自行合并 PR。

## 19. 第二十六阶段：媒体文件句柄与异常清理完整性

### 19.1 文件句柄关闭异常（`sha256FileSync` / `copyToTempFileSync`）

- **`sha256FileSync()`**：打开、读取、关闭三段式处理。读取/打开失败时仍尝试关闭句柄；若 close 也失败，保留原始读写错误作为主动作异常，并在其上附加 `fileCloseFailed:true`、`fileCloseError`、`fileCloseErrorCode`、`fileCloseTarget`、`fileCloseContext` 及 `secondaryErrors` 列表（不覆盖原始异常）。读取成功但 `closeSync()` 失败时抛出带同样诊断字段的错误，绝不返回摘要冒充读取/校验成功。
- **`copyToTempFileSync()`**：使用 `closeFileHandles()` 逐个尝试关闭临时文件与源文件句柄；任一 close 失败不阻止其余句柄的关闭尝试与随后的临时文件清理。主流程返回 `{ writtenBytes, tempCreated: true }`；失败时抛出错误带 `tempCreated`：
  - 写入/fsync 等主异常存在时保留主异常，close 失败仅附加 `fileCloseFailed` 等字段与 `secondaryErrors`；
  - 主流程成功但任一 close 失败时，以首个 close 错误抛出，其余 close 失败记录在 `secondaryErrors`；
  - 调用方 `placeVerifiedCopySync()` 将 close 错误转换为 `ok:false`、`status:503`、`reason:"backup-io-error"`，并保留 `fileCloseFailed`/`fileCloseErrorCode`/`fileCloseTarget`/`fileCloseContext`。
- **其它读取路径**：`inspectExistingRegularFileSync()` 在 `sha256FileSync()` close 失败时返回 `unreadable:true`（并携带 close 诊断字段），备份/恢复将其作为 `backup-conflict`/`restore-target-conflict` 拒绝，不会误判为一致而幂等成功；备份源文件 close 失败返回 `503 source-unreadable`，恢复读取备份 close 失败返回 `503 backup-unreadable`。

### 19.2 临时文件清理与目标链接回滚结果（移除 `safeUnlinkSync`）

- **`cleanupTempFileSync()`**：仅当 `unlinkSync` 调用成功时返回 `cleaned:true`，调用方才可输出 `tempCleaned:true`。任何 unlink 异常（包括 `ENOENT`、`EIO`、`EACCES`、`EPERM` 等）都返回 `cleaned:false` 并生成 `tempCleaned:false`、`tempCleanupFailed:true`、`tempCleanupError`、`tempCleanupErrorCode`（`ENOENT` 额外记录 `tempAlreadyAbsent:true`）。
- **失败路径**：写入/校验/硬链接失败后的临时文件清理失败时，保留原始失败 `reason`、`error`、`errorCode`（如 `backup-verification-failed` / `backup-io-error`），清理失败字段作为附加诊断；不触碰正式目标、源文件与原始备份。
- **落位后清理失败**：硬链接落位成功、目标目录严格 fsync 成功后，若临时文件清理失败，返回 `ok:false`、`status:503`、`reason:"backup-io-error"`（消息明确“已落位并完成目录持久化，但临时文件清理失败，拒绝报告成功”），字段 `tempCleaned:false`、`tempCleanupFailed:true`、`tempCleanupErrorCode`、`placed:true`、`destinationPersisted:true`；不删除刚生成的正式目标文件，临时文件残留在目标目录中如实存在。恢复路径行为对称（`restored:false`，原始备份保留）。
- **目标链接回滚失败**：目标目录 fsync 失败时只回滚本次刚创建的 `dest` 链接。回滚 unlink 失败记录 `destinationRolledBack:false`、`destinationRollbackFailed:true`、`destinationRollbackError`、`destinationRollbackErrorCode`，同时保留目录 fsync 失败字段（`directorySyncFailed`/`directorySyncStage`/`errorCode`）与 `tempCleaned` 真实结果；结果仍为 `ok:false`，绝不伪称回滚成功，也不删除任何先前已存在的正式目标文件。

### 19.3 目录符号链接拒绝策略

- **逐级真实目录校验**：`utils/durableDirectorySync.js` 新增 `assertDirectoryPathRealSync()` 与内部逐级检查：从文件系统根到目标目录对每一级组件执行 `lstatSync`：
  - 任何组件为符号链接（Linux 符号链接、Windows NTFS junction 均经 `isSymbolicLink()` 识别）→ 抛出 `code:"ESYMLINK"`、`directorySymlinkRejected:true`、`directorySymlinkPath:<组件路径>`、`directoryNotReal:true`；
  - 任何组件存在但不是目录 → 抛出 `code:"ENOTDIR"`、`directoryNotDirectory:true`、`directoryNotReal:true`；
  - 其他 lstat 异常 → `directoryInspectFailed:true`（不吞错）。
- **新建前后双重校验**：`ensureDirectoryDurableSync()` 在 `mkdirSync({recursive:true})` 之前逐级校验并记录缺失链，创建后再次逐级校验确认均为真实目录，然后才按“父目录 → 各新建目录”顺序严格 fsync；拒绝符号链接时不会创建或写入任何文件。
- **备份/恢复路径解析**：`backupMediaFileSync()` 在读取源文件/探测已有备份之前校验源媒体目录链与备份目标目录链；`restoreMediaFileSync()` 在“目标已存在一致则幂等成功”的分支之前校验恢复目标目录链与备份来源目录链。符号链接或非真实目录一律 fail-closed：返回 `ok:false`、`status:503`、`reason:"backup-io-error"`，携带 `directorySymlinkRejected:true`、`directorySymlinkPath`、`errorCode:"ESYMLINK"`（或 `directoryNotDirectory:true`/`ENOTDIR`），不会把外部目录中内容一致的文件误判为 `alreadyPresent` 幂等成功，也不在外部目录写入任何目标/临时文件。
- **有效路径不受影响**：正常 Linux 目录路径与 Windows NTFS 真实目录（无符号链接/junction）继续通过校验并执行备份/恢复；仅明确拒绝符号链接/非目录偏离路径。

### 19.4 新增故障注入测试（`server/tests/media-handle-cleanup-safety.test.mjs`，11 项）

1. **临时文件 fsync 成功但 close 失败（备份/恢复）**：`ok:false/503/backup-io-error`，`fileCloseFailed:true`、`fileCloseErrorCode:"EIO"`、`tempCleaned:true`，无目标/临时残留，源文件与备份不变，临时 close 失败后仍尝试关闭源/备份句柄。
2. **源文件 / SHA-256 读取 close 失败**：直接 `sha256FileSync` 抛错带 close 诊断；备份 `503 source-unreadable`、恢复 `503 backup-unreadable`，无目标残留、源文件/原始备份不变；原始读取错误与 close 错误并存时保留读取错误并附加 `secondaryErrors`；临时文件 fsync 失败与 close 失败并存时保留 fsync 错误为主错误。
3. **多文件句柄清理**：copy 阶段 source close 失败时仍关闭临时文件并清理；temp 与 source 同时 close 失败时两个句柄均被尝试关闭、`secondaryErrors` 记录第二错误、临时文件清理结果真实；`fds.size === 0` 确认全部打开句柄获关闭尝试。
4. **失败路径临时文件 unlink 失败**：保留原始写入失败 `error`/`errorCode:"EIO"`，`tempCleaned:false`、`tempCleanupFailed:true`、`tempCleanupErrorCode:"EACCES"`，无正式目标，残留临时文件 1 个如实存在，源文件不变。
5. **落位后临时文件 unlink 失败（备份/恢复）**：`ok:false/503`、`tempCleaned:false`、`tempCleanupFailed:true`、`placed:true`、`destinationPersisted:true`，不报告成功、不删除已落位正式目标、原始备份与源文件不变，残留临时文件 1 个。
6. **目标链接回滚 unlink 失败（备份/恢复）**：`ok:false/503`、`directorySyncFailed:true`、`destinationRolledBack:false`、`destinationRollbackFailed:true`、`destinationRollbackErrorCode:"EACCES"`，目标链接仍存在且内容正确（如实呈现），源文件/原始备份不变，无临时残留。
7. **符号链接拒绝备份**：备份根目录为符号链接、家庭子目录为符号链接且外部已有内容一致备份、上传来源目录为符号链接三种场景均 503 `backup-io-error` + `directorySymlinkRejected:true` + `directorySymlinkPath` + `ESYMLINK`；外部目录无写入/无临时文件、外部既有文件 mtime 与内容不变、源文件不变，未误报幂等成功。
8. **符号链接拒绝恢复**：恢复目标根目录为符号链接（目标缺失）、恢复目标根目录为符号链接且外部已有内容一致目标（拒绝而非幂等成功）、备份家庭子目录为符号链接（外部有正确备份）均 503 `backup-io-error` + `directorySymlinkRejected:true`；外部目标目录无写入、恢复目录不被创建、外部备份字节不变。
9. **正常目录路径备份与恢复**：无故障注入包装真实 fs 下备份/恢复均成功，`tempCleaned:true`、临时文件句柄被关闭、落位后严格 fsync 目标目录、无临时残留、SHA-256 正确、原始备份与源文件不变。
10. **家庭切换联动**：备份目录为符号链接时 `joinFamily()` 返回 `ok:false/503/media-backup-failed`，失败项 `directorySymlinkRejected:true`，membership、归档数（0）、`family_data`、`media_files`、源文件均不变，外部目录无写入。
11. **归档恢复联动**：恢复目标目录为符号链接时 `restoreMembershipArchive()` 返回 `ok:false/503/media-restore-failed`，`mediaRestore.items[0].directorySymlinkRejected:true`，membership 仍为当前家庭、不新增归档、数据不变、原始备份保留且未被改写、外部目录无写入。

### 19.5 失败清理后可能残留的文件及处理方式

| 场景 | 可能残留 | 结果保证 | 处理方式 |
|---|---|---|---|
| 失败路径临时文件 unlink 失败 | 目标目录下 `.目标名.tmp-<token>` 临时文件（已完整写入或半写入） | 接口 `ok:false`，无正式目标/链接，源文件与原备份不变；`tempCleaned:false` + `tempCleanupErrorCode` 可诊断 | 先排查权限/磁盘/安全软件锁定，再人工删除该 `.tmp-*` 残留；重试使用新随机 token，不覆盖正式文件 |
| 落位后临时文件 unlink 失败 | 正式目标文件（已验证哈希且目录 fsync 成功）+ `.tmp-*` 残留 | 接口 `ok:false/503`，`placed:true`、`destinationPersisted:true`、`tempCleaned:false`，不删除正式目标 | 正式目标内容正确；排查清理失败原因后人工删除 `.tmp-*`；重试会通过已有目标一致性校验并严格 fsync 目标目录后幂等成功 |
| 目标目录 fsync 失败且回滚 unlink 失败 | 未被目录持久化确认的本次目标链接 | 接口 `ok:false/503`，`directorySyncFailed:true`、`destinationRolledBack:false`、`destinationRollbackFailed:true`、`destinationRollbackErrorCode` | 该目标内容来自已校验源/备份但未获持久化确认；重试会检测到一致目标并要求严格 fsync 目标目录后才幂等成功；如需回滚可在确认后人工删除该本次目标链接（不影响已有原始备份） |
| 目录创建/父目录 fsync 失败 | 本次创建的空目录层级 | 接口 `ok:false`，未写文件，不触碰已有文件 | 修复存储/权限后重试；空目录可按运维流程清理 |
| 目录符号链接被拒绝 | 无本次写入残留 | 接口 `ok:false/503`，`directorySymlinkRejected:true`；外部目录与已有文件不变 | 检查 `MEDIA_BACKUP_DIR`/`UPLOAD_DIR` 部署路径，确保为真实本地目录而非符号链接/junction；改为真实目录后重试 |

### 19.6 验收命令与检查清单

```bash
# Linux CI（ubuntu-latest）与 Windows NTFS CI（windows-latest，真实 NTFS）
node --test server/tests/media-handle-cleanup-safety.test.mjs server/tests/media-durability.test.mjs server/tests/media-backup.test.mjs server/tests/media-archive.test.mjs server/tests/media-switch-compat.test.mjs
node --test "server/tests/*.test.mjs"
# 本机人工辅助（不替代 CI）
node --test server/tests/media-handle-cleanup-safety.test.mjs
```

- [ ] `media-handle-cleanup-safety.test.mjs` 11/11 通过（Linux CI 与 Windows NTFS CI 均显式运行）；
- [ ] 既有媒体测试（`media-durability` 19/19、`media-backup`、`media-archive`、`media-switch-compat`、`media-integrity`）与服务端全量回归通过；
- [ ] 文件 close 失败/临时清理失败/回滚失败/目录符号链接均 fail-closed，接口与家庭切换/归档恢复不报告成功，已有备份、源文件、既有目标文件不被覆盖或删除；
  - [ ] 依赖安全门禁保持 7 项 `plist` accepted 状态不变（未伪造 fixed、未删除、未 override、未降低门禁）；
  - [ ] Windows CI 日志确认真实 NTFS 与媒体专项结果；本地人工结果单独标注、不冒充 CI 实测；
  - [ ] 等待技术负责人独立复核，不自行宣布可发布。

## 21. 第二十八阶段：Docker 非 root 运行与数据卷权限迁移

### 21.1 运行身份与启动门禁

- `Dockerfile` 运行阶段建立专用账户 `familyvault`（UID/GID `10001`），显式 `USER familyvault`；`docker-compose.yml` 同时固定 `user: "10001:10001"`。禁止删除该配置或改回 root 以规避权限检查。
- 镜像构建阶段仅对空目录 `/app/data`、`/app/data/uploads`、`/app/data/media-archive` 设置属主 `familyvault:familyvault` 与 `0750`；新建卷会继承该属主。已有卷不会被镜像启动时递归 `chown`。
- `ENTRYPOINT ["./scripts/docker-entrypoint.sh"]` 在启动服务端前调用 `scripts/docker-permission-check.mjs`：只读检查进程 UID/GID、数据目录及递归全部文件的属主与权限位。root 进程返回 `FAMILYVAULT_RUN_AS_ROOT`；权限不满足返回 `FAMILYVAULT_DATA_PERMISSION`，输出期望/实际 UID/GID 与迁移命令后退出，不启动服务。
- 工具化容器必须**同时**设置 `FAMILYVAULT_MIGRATION_HELPER=1` 与 `FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1`，且启动命令不是 `node server/src/app.js` 才允许跳过门禁（第二十九阶段收紧）；服务端容器无法通过跳过开关绕过身份/权限检查。
- 第二十九阶段进一步在服务进程层面显式校验 `processUid === expectedUid && processGid === expectedGid`；错误 UID/GID 无论目录权限如何均返回 `FAMILYVAULT_IDENTITY_MISMATCH` 并拒绝启动 HTTP 服务。

### 21.2 旧 root-owned 卷迁移（显式、先备份、可回滚）

1. **停止服务**：`docker compose down`（保留卷，禁止 `-v`）；确认没有其它容器/进程写同一卷（单实例限制仍适用）。
2. **准备独立备份卷**：`docker volume create familyvault-backup`；备份目录不得位于数据目录内部。
3. **显式迁移**：以 `--user root` 运行 `scripts/docker-volume-migrate.mjs --data-dir /app/data --backup-dir /backup --expected-uid 10001 --expected-gid 10001 --yes`。缺少 `--yes` 直接拒绝。
4. **迁移前校验**：确认 `database.sqlite` 存在且 SQLite 文件头正确，`uploads`、`media-archive` 为真实目录；拒绝符号链接和特殊文件；递归清点路径、大小、SHA-256、原 UID/GID/mode。
5. **备份**：复制全部文件到 `/backup/familyvault-volume-backup-<时间戳>-<随机>`，写入 `MANIFEST.json`（含原始元数据）与 `BACKUP_VERIFIED.json`，逐文件复核 SHA-256 后才允许改权限。
6. **权限切换与复核**：逐项 `chown 10001:10001`，目录 `0750`、文件 `0640`；复核所有文件哈希与归一化清单一致、属主正确、SQLite 头仍有效；写入 `familyvault-volume-migrated.json`（属主同样为 10001）并删除迁移锁。
7. **失败回滚**：任一阶段失败时按 `MANIFEST.json` 恢复原 UID/GID/mode 并复核哈希，输出 `rollback` 结果；保留备份，不删除任何原始数据。回滚结果存在 `errors` 时必须停止并由运维从备份离线恢复。
8. **重新启动**：`docker compose up -d`，执行只读权限检查；验证登录、家庭数据、媒体下载、完整性均为通过。

### 21.3 验收命令与门禁

```bash
node --check scripts/docker-permission-check.mjs
node --check scripts/docker-volume-migrate.mjs
node --check scripts/docker-acceptance.mjs
node --test server/tests/ci-actions-docker-deps.test.mjs
node --test "server/tests/*.test.mjs"
node scripts/docker-acceptance.mjs   # 真实 Docker：新卷/旧卷/权限拒绝/持久化/清理
```

CI `docker-deploy-acceptance` 真实执行：镜像构建、非 root UID/GID、数据目录属主、注册/登录/家庭切换、上传/签名下载/备份/恢复/完整性、旧 root-owned 卷拒绝启动→备份迁移→数据库哈希不变→非 root 启动→媒体哈希一致、错误权限明确失败、容器重建持久化、密钥泄漏检查与唯一 project 清理。

### 21.4 检查清单与边界

- [ ] 容器实际 `process.getuid():process.getgid()` 为 `10001:10001`；数据目录及递归文件属主均为 10001；
- [ ] 新卷首次初始化、数据库写入、注册登录、家庭切换、图片上传下载、备份恢复全部通过；
- [ ] 旧 root-owned 卷在迁移前以 `FAMILYVAULT_DATA_PERMISSION` 明确拒绝启动；
- [ ] 迁移前备份逐文件校验通过，迁移后数据库哈希不变、媒体哈希一致，迁移失败可回滚；
- [ ] 容器重建后数据仍存在；未删除任何旧卷，未使用 root 运行服务；
- [ ] 依赖门禁 7 项 `plist` accepted 状态未调整；等待独立复核，不自行合并。

**边界**：目录 TOCTOU（第二十七阶段）仍依赖部署目录权限边界；本阶段只解决容器运行 UID 与旧卷属主迁移，不等于消除同 UID 本地进程的竞态。备份卷需要独立容量与生命周期管理；迁移期间必须停服，避免并发写入。

## 22. 第二十九阶段：数据卷迁移失败原子性与权限门禁加固

### 22.1 迁移状态与故障语义

`scripts/docker-volume-migrate.mjs` 输出结构化状态，明确区分：

| status | code | 含义 | 标记/锁状态 |
|---|---|---|---|
| `migration-success` | `null` | 备份校验、权限迁移、哈希/属主复核、标记提交与锁清理全部成功 | 标记 `present`；锁 `removed` |
| `migration-success-cleanup-failed` | `VOLUME_MIGRATION_CLEANUP_FAILED` | 数据与标记已持久化，但锁或临时标记清理失败；禁止当作干净成功 | 标记 `present`；锁 `cleanup-failed`（如残留） |
| `migration-failed-rollback-success` | `VOLUME_MIGRATION_FAILED` | 权限迁移已开始但失败，按 `MANIFEST.json` 完整恢复原属主/权限与哈希 | 标记 `absent`；锁 `removed` |
| `migration-failed-rollback-not-needed` | `VOLUME_MIGRATION_FAILED` | 权限迁移尚未开始（如备份持久化后中断），数据未被修改 | 标记 `absent`；锁 `removed` |
| `migration-failed-rollback-incomplete` | `VOLUME_MIGRATION_ROLLBACK_INCOMPLETE` | 回滚过程再次失败/回滚同步失败/回滚中断，输出逐项 `rollback.errors` 与可执行人工恢复步骤 | 标记 `absent`（清理失败时见 `marker.status`）；锁 `removed`（清理失败另报） |
| `migration-failed-cleanup-failed` | `VOLUME_MIGRATION_CLEANUP_FAILED` | 数据属主/权限已回滚，但标记删除或锁清理未获得持久化确认；`rollback.status=cleanup-failed`，不得视为回滚干净成功 | 标记 `cleanup-failed`/`removed`；锁 `removed`（清理失败另报） |
| `migration-preflight-rejected` | `VOLUME_MIGRATION_PREFLIGHT_REJECTED` | 前置身份/真实路径/权限/已有标记检查拒绝，未修改任何数据 | 标记 `absent`（因已有标记拒绝时为 `present` 或 `inconsistent`，且绝不删除既有标记）；锁 `not-created` |

- **回滚状态**：`rollback.status` 明确区分 `rollback-complete`（数据权限已完整恢复并严格同步）、`cleanup-failed`（数据回滚完整但标记/锁清理未持久确认）、`rollback-incomplete`（回滚本身有失败项或中断），以及无需回滚时的 `not-needed`。

- **原子标记**：先写 `<MIGRATION_MARKER>.tmp-<随机>`（`wx` 0o600），再设置目标属主与 `0640`，最后 `renameSync` 为正式标记。创建、写入中途、chown、chmod 任一失败均清理临时标记并回滚属主，不留下会被误认为成功的标记；失败清理只处理本次运行创建的标记，重复迁移被拒绝时绝不删除上一次成功迁移的合法标记。
- **锁与陈旧锁**：锁文件记录 PID 与创建时间；活动进程持锁时拒绝并发迁移，进程已退出的陈旧锁允许安全接管重试；锁删除失败如实报告在 `cleanupErrors` 与 `lock.status`，并输出人工清理命令。残留 root-owned 迁移锁会触发服务身份/权限门禁 `FAMILYVAULT_DATA_PERMISSION` 拒绝启动，须按人工恢复步骤清理锁后再启动服务，不得放宽权限检查。
- **独立备份**：备份目录始终保留，含 `MANIFEST.json`（原始元数据与 SHA-256）与 `BACKUP_VERIFIED.json`；迁移失败不自动删除原始数据或备份。
- **信号中断**：关键持久化步骤间设置检查点；收到 SIGTERM/SIGINT 时触发回滚与锁清理（SIGKILL 无法捕获时由陈旧锁恢复机制处理，不会留下假成功标记）。

### 22.2 备份目录真实路径安全

迁移在任何数据修改前执行 `assertBackupRealPaths()`：

1. 逐级 `lstatSync` 校验数据目录与备份目录的所有路径组件（含祖先），任一级为符号链接即拒绝；
2. 用 `realpathSync.native` 比较真实路径，拒绝相同、相互嵌套或指向同一 inode；
3. 拒绝备份目录存在组/其他写权限（`mode & 0o022`）或属主非当前迁移用户；
4. Linux 容器内解析 `/proc/self/mountinfo`，要求数据目录与备份目录位于不同挂载点（输出 `verified.mountCheck=independent:<id>!==<id>`），保证独立备份卷而非同一卷的子目录。

### 22.3 服务身份门禁与绕过开关边界

- `scripts/docker-permission-check.mjs` 在 root 检查之后显式要求 `processUid === expectedUid && processGid === expectedGid`；错误 UID/GID 返回 `FAMILYVAULT_IDENTITY_MISMATCH`，权限检查失败绝不启动 HTTP 服务。
- `scripts/docker-entrypoint.sh` 中 `FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1` **仅在同时满足** `FAMILYVAULT_MIGRATION_HELPER=1` 且命令不是 `node server/src/app.js` 时生效；`docker compose` 与直接 `docker run` 两种启动路径均适用，不再允许普通服务容器借跳过开关绕过门禁。

### 22.4 验收命令与故障注入

```bash
node --test server/tests/docker-volume-migration-safety.test.mjs
node --test server/tests/ci-actions-docker-deps.test.mjs
node --test "server/tests/*.test.mjs"
node scripts/docker-acceptance.mjs
```

Linux 与 Windows NTFS 真实文件系统测试覆盖：备份目录符号链接、祖先符号链接、真实路径嵌套、不安全权限、正常独立目录；迁移成功、35 类受控故障注入（含备份文件 fsync/close、目录 fsync、MANIFEST/BACKUP_VERIFIED 写入/fsync/close、成功标记 fsync/close、rename 后父目录 fsync、标记删除后父目录 fsync、权限元数据文件/目录 fsync 与 close、回滚文件/目录 fsync 与 close、备份持久化后/标记提交前/标记删除中/回滚中/权限迁移后中断）、回滚不完整、清理失败、锁删除失败、陈旧锁安全重试，逐项核验最终文件、属主、权限与标记/锁状态。

受控故障注入仅在 CI 显式设置 `FAMILYVAULT_MIGRATION_FAULT_INJECTION=1` 与 `--fault <name>` 时启用；禁止在生产环境设置该变量。全部 35 个注入点见 `FAULT_NAMES`（第三十阶段 22 项，第三十一阶段新增 13 项）。

### 22.5 人工恢复步骤（回滚不完整或清理失败时）

1. 保持服务停止，确认 `BACKUP_VERIFIED.json` 与 `MANIFEST.json` 完整，**不要删除备份或数据卷**；
2. 按 `rollback.errors` 定位未恢复项，使用备份目录离线恢复并按 `MANIFEST.json` 核对原 UID/GID/mode 与 SHA-256（迁移输出 `manualRecovery` 字段给出可执行命令）；
3. 若 `lock.status=cleanup-failed`，确认无活动迁移进程后手工删除 `/app/data/.familyvault-migration.lock`；
4. 复核数据库文件头与 `/api/upload/integrity` 后，重新执行显式迁移；
5. 以固定 `10001:10001` 重启服务，确认日志无 `FAMILYVAULT_DATA_PERMISSION` / `FAMILYVAULT_IDENTITY_MISMATCH`。

### 22.6 检查清单与未解决风险

- [ ] 迁移成功、失败回滚成功、回滚不完整、清理失败四类状态均有真实故障注入证据；
- [ ] 所有失败路径均无假成功标记，临时标记与锁清理结果如实报告；
- [ ] 备份目录符号链接/祖先符号链接/路径嵌套/不安全权限/非独立挂载均在数据修改前拒绝；
- [ ] `docker compose` 与直接 `docker run` 两路径的错误 UID/GID、root 与绕过开关均被拒绝；
- [ ] 7 项 `plist` accepted 依赖告警未调整；等待独立技术复核，不自行合并。

**未解决风险**：SIGKILL 或宿主机断电仍会残留迁移锁，需按陈旧锁机制或人工恢复处理；同 UID 进程竞态（第二十七阶段目录 TOCTOU）未改变；备份卷生命周期与容量需运维管理；故障注入开关仅靠环境变量与显式 `--fault` 约束，生产镜像仍需通过编排禁止设置该变量。

## 23. 迁移备份与成功标记严格持久化（第三十阶段）

**验收原则**：备份没有严格持久化，绝不能修改原始数据；成功标记没有严格持久化，绝不能报告迁移成功。

### 23.1 备份持久化顺序

1. 备份根目录及每个新建子目录逐级 `mkdirDurable()`：创建后对新建目录逐一 `syncDirectoryStrict()` 并 fsync 其父目录；
2. 每个备份文件通过 `copyFileDurable()` 分块完整写入 → 文件 `fsyncSync` → 严格检查 `closeSync` 结果（源 fd 与目标 fd 的 close 失败均判定为失败）；每个文件落位后再次 fsync 所在目录，最后 fsync 备份根目录；
3. 逐文件 SHA-256 校验 `verifyBackup()`；
4. `MANIFEST.json` 与 `BACKUP_VERIFIED.json` 分别通过 `commitDurableJson()` 提交：临时文件完整写入 → 文件 fsync → 严格 close → 原子 rename → 父目录 fsync；
5. 仅当以上全部完成并设置 `state.backupPersisted=true` 后，才允许 `applyOwnership()` 修改原始数据卷属主/权限；任一步失败立即中止并报告 `stage`，`verified.durableBackup=false`，`manualRecovery` 明确提示该未完成备份目录不可用于恢复。

### 23.2 成功标记持久化顺序

1. 临时文件完整写入 → 文件 fsync → 严格 close；
2. 设置目标 UID/GID（`10001:10001`）与文件权限（`0640`）；
3. 原子 `renameSync` 为正式标记；rename 发生即记录 `markerRenamedByThisRun=true` 与 `markerStatus=present`；
4. 严格 fsync 父目录（`/app/data`）；全部成功后才设置 `markerCommitted=true`、`verified.durableMarker=true` 并报告 `migration-success`；
5. 若 fsync/close/chown/chmod/父目录 fsync 任一步失败，清理本次新建的临时标记或已 rename 的正式标记并回滚属主；既有成功标记绝不因重复迁移拒绝而被删除。

### 23.3 平台差异与恢复

- POSIX 目录 fsync 使用 `O_RDONLY|O_DIRECTORY`；Windows NTFS 使用 `O_RDWR`（映射 `FlushFileBuffers`），由 `server/src/utils/durableDirectorySync.js` 统一提供，open/fsync/close 任一步失败均 fail-closed。
- Windows 不映射 POSIX 组/其他写位，`assertBackupRealPaths()` 在 Windows 改为非只读/可写属性校验；Linux 仍严格禁止 `0o022` 与符号链接。
- 失败后恢复步骤沿用第 22.5 节；仅当 `BACKUP_VERIFIED.json` 与 `MANIFEST.json` 均存在且 `verified.durableBackup=true` 时，备份才可作为恢复依据。

## 24. 迁移权限元数据、回滚与标记清理严格持久化（第三十一阶段）

**验收原则**：权限元数据没有严格持久化，不得提交成功标记；回滚没有严格持久化，不得报告回滚完成；标记删除没有父目录 fsync，不得报告清理成功。

### 24.1 权限元数据严格持久化（`applyOwnership` / `fsyncFileStrict`）

1. 普通文件：`chown` → `fsyncFileStrict`（`open('r+')` → 文件 `fsync` → 严格检查 `close`）→ `chmod 0640` → 再次 `fsyncFileStrict`；
2. 目录：`chown` → `chmod 0750` → `fsyncDirStrict`（POSIX `O_RDONLY|O_DIRECTORY`，Windows `O_RDWR`→`FlushFileBuffers`）；根目录 `.` 与普通目录同等纳入同步范围；
3. 所有文件与目录均按「文件优先、目录逆序（含根目录最后）」完成权限修改与严格同步后，才允许进入哈希复核与成功标记提交；任一 fsync 或 close 失败立即抛出并报告精确 `stage`，进入回滚且绝不写成功标记。

### 24.2 回滚持久化（`rollbackOwnership`）

1. 恢复每个条目 UID/GID/mode 后，文件调用 `fsyncFileStrict`、目录调用 `fsyncDirStrict`（含根目录）；fsync/close 失败逐项记录到 `rollback.errors`（含 `rel`、`phase`、`stage`、`error`）；
2. 任一项失败或回滚过程被中断，`rollback.status=rollback-incomplete` 且顶层 `status=migration-failed-rollback-incomplete`，绝不报告回滚完成；`rollback.interrupted=true` 如实标记中断；
3. 回滚失败时独立备份（`MANIFEST.json`、`BACKUP_VERIFIED.json` 与全部文件）始终保留，`manualRecovery` 输出逐项失败与离线恢复命令。

### 24.3 迁移标记删除与父目录 fsync

1. 删除临时标记或 rename 后本次新建的正式标记统一通过 `unlinkDurableFile()`：`unlink` → 严格 `fsync` 父目录（`/app/data`）；
2. unlink 成功但父目录 fsync 失败时，`marker.status=cleanup-failed`、`marker.filePresent=false`、`cleanupErrors` 记录 `marker-unlink-parent-fsync:*`，`rollback.status=cleanup-failed`、顶层 `status=migration-failed-cleanup-failed`，绝不报告成功；
3. `marker.status=removed` 仅在 unlink 与父目录 fsync 均成功时设置；既有成功标记（`markerPreexisting`）在失败路径绝不删除；若残留标记与数据卷归属不一致，下次迁移前置检查返回 `marker.status=inconsistent` 与 `migration-preflight-rejected`，明确拒绝误判为已完成迁移，并提示按人工步骤清理后再重试；归属一致性校验忽略根目录下的迁移锁与临时标记（二者属清理失败证据，由 `lock.status` / `cleanupErrors` 单独报告），因此仅 `lock-unlink` 清理失败而数据已完整迁移时，既有标记仍判定为 `present` 并返回「已存在迁移标记，拒绝重复迁移」；
4. 清理阶段收到中断信号时记录 `cleanup.interrupted=true` 与失败项，不吞掉中断仍可能进行的危险步骤；`cleanup.stage`/`cleanup.errors` 如实输出。

### 24.4 第三十一阶段新增故障注入（共 35 项）

- 标记清理：`marker-unlink`、`marker-unlink-parent-fsync`、`interrupt-during-marker-unlink`；
- 权限元数据：`ownership-file-chown-fsync`、`ownership-file-chmod-fsync`、`ownership-file-close`、`ownership-dir-fsync`、`ownership-dir-close`；
- 回滚持久化：`rollback-file-fsync`、`rollback-file-close`、`rollback-dir-fsync`、`rollback-dir-close`、`interrupt-during-rollback`；
- 既有：`marker-parent-fsync` 现同时验证「标记删除成功 + 父目录 fsync 成功」路径（`marker.status=removed`）。

### 24.5 平台差异与未解决风险

- POSIX 普通文件可 `O_RDONLY`/`r+` fsync；Windows 只读句柄 FlushFileBuffers 返回 EPERM，因此 `fsyncFileStrict` 统一使用 `'r+'`（迁移以 root/属主显式执行）；
- `ownership-dir-fsync` 与 `rollback-dir-fsync` 覆盖根目录 `.` 的同步，单元测试另有仅针对 `ownership-dir:.` 的定向断言；
- SIGKILL 或宿主机断电仍无法捕获，可能残留迁移锁或未完成清理；依赖陈旧锁/不一致标记拒绝与 `manualRecovery` 处理；同 UID 目录 TOCTOU 仍依赖部署权限边界；故障注入开关必须在生产编排禁止设置。

## 25. 路径安全、Docker 运行时硬化与竞争窗口（第三十二阶段）

### 25.1 迁移路径与所有权修改（TOCTOU 收敛）

1. **fd 级所有权修改（POSIX）**：`applyEntryOwnership` / `rollbackOwnership` 以 `open(O_RDONLY|O_NOFOLLOW[|O_DIRECTORY])` 获取句柄，`fstat` 校验 `dev/ino/类型` 与打开前 `lstat` 一致后再执行 `fchown`/`fchmod`/`fsync`/严格 `close`；类型/对象变化立即抛出「迁移期间条目被替换或类型改变」，符号链接因 `O_NOFOLLOW` 返回 `ELOOP` 失败；`fsyncFileStrict` 在 POSIX 同样使用 `O_NOFOLLOW`。失败阶段名保持 `ownership-file-chown:<rel>:fsync`、`ownership-file-chmod:<rel>:fsync`、`ownership-file-close:<rel>`、`ownership-dir:<rel>`（fsync）、`ownership-dir:<rel>:close`，回滚保持 `rollback-file:<rel>:fsync|:close`、`rollback-dir:<rel>:fsync|:close`。
2. **标记临时文件权限**：`durableWriteFile` 的 `ownership` 选项在 `O_EXCL` 打开的 fd 上执行 `fchown` → `fchmod` → 追加元数据 `fsync` → 严格 `close`，随后才原子 `rename`；不再在 close 后按路径 chown/chmod。对应故障注入 `marker-chown` / `marker-chmod` 同时覆盖 `fchownSync`/`fchmodSync` 与路径调用。
3. **Windows NTFS 回退**：`fdOwnershipSupported` 在 win32 返回 false，沿用 `lstat` 非符号链接校验 + 路径 `chown`/`chmod`/`fsync`；Windows 仅用于测试与本地开发，生产为 Linux 容器。

### 25.2 备份卷隔离：挂载根重叠检测

1. `parseMountInfo` 解析 `major:minor` 设备号与挂载根（含 `\040` 空格解码）；`assertBackupRealPaths` 在同一设备上拒绝：挂载根相同（非 `/`）或挂载根相互嵌套（父子路径，`/` 视为包含所有路径）。
2. 两个挂载点同设备且挂载根均为 `/` 时不拒绝（无法与合法 Docker 命名卷区分）；生产迁移前应在宿主机用 `findmnt`/`stat` 核对备份卷挂载源独立。`/` 对任意挂载根视为嵌套关系，因此 `/app/data` 与 `/sub` 落在同一挂载根检查范围。

### 25.3 迁移锁原子接管

1. 锁内容为 `{pid, createdAt, nonce}`，写入后 `fsync` → 严格 `close` → 读回校验 PID+nonce，不一致报「迁移锁写入后校验失败」并拒绝继续。
2. 陈旧锁接管：读旧内容 → 死 PID/属主检查 → `rename(lockPath, lockPath.stale-<pid>-<nonce>)` 隔离旧锁 → 读取隔离文件并比对是否为观察到的旧内容；若不同（并发的另一进程已创建新锁）则把隔离文件 `rename` 回原位并报「陈旧锁接管检测到并发迁移进程已创建新锁，拒绝继续」；一致则删除隔离文件、独占创建新锁，`EEXIST` 报「陈旧锁接管竞争失败」。成功接管置 `staleLockRecovered=true`。

### 25.4 运行时硬化与启动门禁

1. `docker-compose.yml`：`security_opt: [no-new-privileges:true]`、`cap_drop: [ALL]`、`user: "10001:10001"`；不得添加 `privileged`、`docker.sock` 或宿主目录挂载。
2. `Dockerfile` 运行阶段 `ENV FAMILYVAULT_ENFORCE_DATA_GATE=1`；`startServer()` 首步 `await enforceRuntimeDataGate()`，未启用时跳过且不加载校验模块（Staging 独立发布目录不含 `scripts/` 因此采用动态 `import`），启用后复用 `scripts/docker-permission-check.mjs` 的 `validateDataPermissions`，失败输出结构化 JSON 并抛出错误码（`FAMILYVAULT_RUN_AS_ROOT` / `FAMILYVAULT_IDENTITY_MISMATCH` / `FAMILYVAULT_DATA_PERMISSION`），不监听端口。
3. `docker-entrypoint.sh`：`HELPER_BYPASS=1` 需同时满足 `FAMILYVAULT_MIGRATION_HELPER=1`、`FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1`、`SERVICE_CMD=0`、`$# >= 2`、`$1 = node`；参数中任意一项包含 `server/src/app` 一律将 `HELPER_BYPASS` 置 0（拦截 `sh -c 'node server/src/app.js'`、`node -e "import('./server/src/app.js')"` 等包装）。
4. Docker 验收步骤 5e：inspect 断言 `Config.User=10001:10001`、`Privileged=false`、`CapDrop` 含 `ALL`、`CapAdd` 为空、`SecurityOpt` 含 `no-new-privileges`、挂载不含 `docker.sock`；并以 `--entrypoint node --user 0:0`、`--user 12345:12345 --entrypoint node`、`sh -c 'node server/src/app.js'` 三种方式尝试绕过，均须非 0 退出、输出对应错误码且不出现 `FamilyVault Server running`。摘要新增 `runtimeHardening` 对象。

### 25.5 残余竞争窗口（无法完全消除，需运维配合）

1. **同 UID/共享卷写者（P2）**：fd+`O_NOFOLLOW`+inode 校验消除了路径劫持到其他对象，但无法阻止同 UID 进程或挂载同一卷的其他容器修改同一 inode 内容。缓解：迁移前停止服务、确认卷未被其他容器挂载；迁移后哈希复核不一致会中止提交成功标记并保留备份，但被改内容不自动还原，需从备份恢复。
2. **同设备挂载根均为 `/` 的双卷（P2）**：容器内无法区分，依赖宿主机 `findmnt`/`stat` 核对与独立备份卷流程。
3. **祖先路径替换（P3）**：POSIX `O_NOFOLLOW` 仅拦截末级组件；攻击前提是能在迁移容器内改写 `/app` 或挂载点父级（生产镜像 `/app` 为 root 所有且迁移容器仅挂载数据/备份卷）。缓解：迁移容器不挂载宿主任意目录、`/app/data` 为独立挂载点。
4. **Windows 回退路径（P3）**：仅测试/本地开发；生产 Linux 容器使用 fd 路径。

### 25.6 第三十二阶段新增测试与故障场景

- `server/tests/docker-path-safety-r32.test.mjs`：挂载表同设备嵌套/相同挂载根拒绝与独立/兄弟挂载允许；锁异常（活动锁、损坏锁接管、接管竞争归还原锁、属主不符）；ENOSPC 备份写入失败与 EPERM 权限修改失败；真实子进程 `process.exit(9)` 中断后陈旧锁接管与重试；POSIX 符号链接/目录替换 TOCTOU 阻断（Linux）；启动期应用层门禁与 compose/Dockerfile/entrypoint 静态断言；入口脚本 `sh -c`/`node -e import` 绕过拦截（Linux）。
- `docker-acceptance.mjs` 5e 运行时硬化与绕过实测；既有 35 项故障注入保持不变。

## 26. 认证安全收尾、媒体访问边界与共享卷并发处置（第三十三阶段）

### 26.1 JWT 算法与声明约束

1. **签发（`signAuthToken`）**：显式 `algorithm:'HS256'`、`expiresIn:'7d'`、`issuer:'familyvault'`、`audience:'familyvault-api'`；载荷 `{ sub, username, role, sid }`，`sid` 必须为 64 位小写十六进制会话 ID。客户端仍以 `Authorization: Bearer <token>` 或 `X-Auth-Token` 传递，响应格式不变。
2. **验证（`verifyAuthToken` + `createAuthGuard`）**：显式 `algorithms:['HS256']`，校验 `issuer`/`audience`/`exp`/`iat`、`sub` 为正整数、`sid` 格式；HS384/HS512、`alg:none`、错误签名、过期、畸形/截断令牌一律 401。验签通过后仍必须通过 `getAuthSession(db, sid, {userId})` 校验服务端会话存在、未撤销、未过期且属于该用户。
3. **会话生命周期**：登录/注册创建会话并随业务事务持久化；退出登录撤销当前会话并持久化（写盘失败 503 `persistence-failed`，不报告成功）；会话与撤销状态保存在数据库快照中，服务重启后保持。撤销会话后旧 JWT 与旧媒体签名链接立即失效。
4. **密钥**：生产 `JWT_SECRET` 缺失/弱密钥拒绝启动；轮换 `JWT_SECRET` 后旧令牌立即失效，用户需重新登录；不要把密钥写入日志或镜像。

### 26.2 媒体签名 URL 的下载时校验链

媒体签名（HMAC-SHA256，绑定 `filename:familyId:userId:sessionId:expires`，默认 1 小时）只在**生成时**绑定上下文，**实际下载时** `GET /api/upload/:filename` 仍通过 `authorizeMediaAccess` 依次校验：签名（403 `media-link-invalid`）→ 服务端会话（401 `media-session-revoked` / `media-session-invalid`）→ `media_files` 家庭/用户归属（404）→ 当前 `family_memberships`（403 `media-family-membership-required`）。媒体响应统一 `Cache-Control: private, no-store`、`Pragma: no-cache`。运维与前端不得把签名 URL 当作长期公开链接缓存或转发；退出登录、撤销会话、切换家庭后旧链接必须失效。备份/恢复接口要求登录且属于当前家庭；备份目录异常返回 503 `media-backup-failed`/`media-restore-failed`，不得静默忽略。

### 26.3 单实例、共享卷与并发写入的部署要求

应用层为单进程 `sql.js` 内存数据库 + 快照写回，**仅支持单实例单写者**。第四十六阶段起应用层已实现进程级数据目录独占锁（初始化前获取、写前复核、正常关闭后释放、异常退出安全接管、共享文件系统拒绝，见第 34 节），但锁只是单实例门禁与误配防护，不能把多副本/共享卷拓扑变为受支持形态；以下为部署方必须保证的宿主级约束（应用锁无法替代）：

1. 每个数据卷只运行一个服务实例；不要使用多副本、多容器或横向扩容共享同一数据卷；若需高可用或多写者，须另行设计协调方案，不得在当前架构上直接叠加副本。
2. 迁移必须在服务停止后执行（`docker compose down`，保留卷），迁移完成并以成功标记确认后再启动服务；禁止服务运行期间执行迁移或手工改动卷内文件。
3. 数据卷与备份卷必须是独立挂载源（独立命名卷/独立设备），仅运行容器与迁移辅助容器挂载数据卷，且二者不同时运行；不要将同一数据卷同时挂载到其他容器、调试容器、备份代理或宿主机目录；不要共享宿主目录挂载。
4. 生产环境不得启用 `privileged`、挂载 `docker.sock`、添加 capability 或覆盖 `cap_drop: ALL` / `no-new-privileges:true` / `user: "10001:10001"`；数据卷权限保持目录 `0750`、文件 `0640`、属主 `10001:10001`。
5. 迁移前由运维确认无其他写者（`docker ps`/宿主 `findmnt`/`stat` 核对挂载源）；迁移后核对备份目录 `MANIFEST.json` 与 `BACKUP_VERIFIED.json`，必要时对业务数据抽检。

### 26.4 并发场景的检测行为与残余窗口

- **并发迁移进程**：活动锁存在时后续迁移在预检阶段拒绝（`已有活动迁移进程持有锁`），不破坏锁、数据与既有备份；锁持有进程成功完成后正常写入标记并删除锁。
- **迁移期间文件被并发修改**：所有权修改后重新计算清单哈希，与迁移前基线不一致即报「迁移后文件内容哈希与迁移前不一致」，回滚属主、不提交成功标记并保留备份；若回滚后发现内容仍与基线不一致，`rollback.status=rollback-incomplete` 并记录 `hash-mismatch-after-rollback`，不会将回滚误报为完整成功；被改写内容需从备份恢复。
- **备份期间源文件被改**：备份复制后逐文件哈希与基线比对，不一致在修改原始数据卷之前即失败退出。
- **应用层单实例锁（第四十六阶段）**：第二个并发启动的实例在 `initDatabase()` 之前被拒绝（`INSTANCE_LOCK_HELD` / `INSTANCE_LOCK_HELD_OTHER_HOST` / `INSTANCE_LOCK_HELD_UNVERIFIED` 等），不会打开数据库文件；锁丢失或被替换后写盘前复核失败，写操作返回 503 且进入只读降级（原因 `instance-lock-lost`）；锁释放失败返回 `{ ok:false, code, message }` 并记录 `lock_release_failed`，进程以非零码退出。应用层锁不替代 26.3 的独占卷与停服迁移要求。
- **残余窗口（P3）**：迁移后哈希复核通过至原子提交成功标记之间的短窗口内，同 UID 写者若再次改写内容不会被迁移感知；应用无法阻止同 UID/共享卷写者直接修改文件。按 26.3 独占卷与停服迁移规避。

### 26.5 依赖告警复核（第三十三阶段）

- `axios`：影响范围 `1.0.0 - 1.21.1`（`GHSA-26pv-57r2-4g6r`，moderate）；`server`/`client` 声明升级到 `^1.23.0`，锁文件解析唯一 `axios@1.23.0`，`proxy-from-env` 随 1.23.0 移除；`npm audit` 与依赖安全门禁（`GATE_RESULT ok=true, errors=0, warnings=0`）通过，不再存在该告警。
- `plist` 工具链 7 项 High（`GHSA-rwwr-mcmf-whxp`，`plist <5.0.1`）：仅存在于 Capacitor 构建/开发工具链；上游最新 `@capacitor/cli@9.2.1`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13`、`native-run@2.1.0`、`simple-plist@1.3.1`、`xcode@4.0.0` 仍声明 `plist ^3.x`，修复版 `plist 5.0.1+/6.0.x` 为 ESM 主版本，不可安全 override。维持 7 条 `accepted` 记录（不改为 fixed）；如审计再次报告由门禁持续跟踪，上游发布兼容版本后再升级并移除记录。

### 26.6 第三十三阶段新增测试与验收

- `server/tests/auth-jwt-hardening-r33.test.mjs`：JWT 固定 HS256 与声明约束、算法混淆/无签名/错误签名/过期/缺声明 401、密钥轮换、未登录/跨家庭/切换家庭与媒体签名篡改拒绝、退出撤销与签名跨会话复用拒绝、备份目录异常明确失败、真实子进程 3 次重启后会话与撤销状态保持。
- `server/tests/docker-shared-volume-r33.test.mjs`：迁移期间共享写者篡改的哈希复核失败与不完整回滚报告（保留备份证据、不提交标记）；多迁移进程并发互斥与锁/数据/备份完整性。
- `scripts/docker-acceptance.mjs` 步骤 6：容器内断言 JWT `alg=HS256`、`iss`/`aud`/`sid`，伪造 HS384 与 `alg:none` 令牌访问 `/api/auth/me` 均 401；摘要新增 `jwtHardening`。

## 27. API 数据边界、健康语义与单实例部署复核（第三十五阶段）

### 27.1 统一请求体与家庭数据大小契约

- 家庭数据单值上限：**2 MiB（2,097,152 字节，JSON 序列化后的 UTF-8 字节数）**；JSON 请求体（解压后）上限 **4 MiB**；表单 urlencoded 请求体上限 **64 KiB**。实现常量见 `server/src/config/limits.js`，完整契约见 `docs/API_DATA_LIMITS.md`。
- 解析层（`express.json`，strict，inflate）→ 路由 Content-Type 边界（`PUT /api/data/:key` 必须 `application/json`，否则 415 `unsupported-media-type`，不写入）→ 业务层（`familyData.js` 按 UTF-8 字节校验 2 MiB，超限 413 `value-too-large`，不触发写盘）→ 客户端预检（`storage.js` 同常量，超限不发请求）。超限、畸形 JSON、错误字符集/编码一律不修改数据库。
- 压缩请求：仅支持 `gzip` / `deflate`（body-parser 1.20 支持范围），限制作用于**解压后的字节流**，压缩炸弹不能绕过；`br` 或其他编码返回 415 `unsupported-content-encoding`。未启用 `br` 解压是明确拒绝而非静默接受。
- 请求频率限制（登录失败限流、AI 采访每分钟 30 次）、认证/会话/家庭隔离/媒体权限校验保持不变。

### 27.2 健康检查与持久化状态

- `/api/health` 始终读取真实持久化状态：正常返回 `200 { status: 'ok', persistence: { healthy: true, degraded: false, failureCount, lastSuccessAt, lastFailureAt } }`；最近一次写盘失败（`healthy=false`）或回滚失败进入只读降级（`degraded=true`）时返回 `503 { status: 'degraded', persistence: {...} }`，响应带 `Cache-Control: no-store` 且不包含内部错误详情/路径。
- Dockerfile 与 docker-compose 的 HEALTHCHECK 均访问 `/api/health`，因此持久化失败/只读降级会让容器被标记为 unhealthy；编排层可据此告警或重启（重启后若磁盘仍不可写，健康检查继续失败，不会伪装健康）。
- 只读降级期间所有经 `runPersistedMutation` 的写操作在修改前直接返回 503 `persistence-failed`（`degraded: true`），数据保持写前状态；恢复需修复磁盘/权限后重启进程（状态在内存中，不宣称自动恢复）。

### 27.3 SQLite/sql.js 单实例部署边界（复核结论）

- 实际部署配置为单服务、单容器、单进程（`docker-compose.yml` 仅 `familyvault` 一个服务、无 `deploy.replicas`/`--scale`、单一命名卷 `familyvault-data:/app/data`、`user 10001:10001`；`Dockerfile` 运行阶段 `USER familyvault`、`VOLUME /app/data`、单一 `CMD node server/src/app.js`、无 pm2/cluster）。本阶段不更换数据库、不引入 Redis、不实现多实例。
- 第四十六阶段已实现应用层数据目录独占锁与写前复核（`server/src/utils/singleInstanceLock.js`，见第 34 节及 `server/tests/single-instance-lock.test.mjs`），对并发启动、陈旧锁恢复、PID 复用、锁被篡改/替换、不支持的共享文件系统均 fail-closed；但该锁仍不是多实例支持：部署方必须保证同一数据卷仅一个写者（禁止副本、禁止多主机共享卷/NFS/SMB、禁止滚动更新期间新旧容器并行写入），发布/回滚继续采用「先停旧、再启新」策略。
- 若同一数据卷被错误地并发写入（例如绕过应用锁的外部脚本/其他程序直接写文件），`sql.js` 整库快照写回仍可能互相覆盖；应用锁只能覆盖遵守同一锁协议的 FamilyVault 进程，无法约束任意外部写者。此类部署不属于受支持形态，只能通过编排约束、26.3 检查清单与本地块存储保证避免。

### 27.4 第三十五阶段新增测试

- `server/tests/api-body-limits-r35.test.mjs`：正常/接近 2 MiB/超限 1 字节/多字节超限、4 MiB 解析上限、错误 Content-Type 415、畸形 JSON 400、gzip/deflate 解压后超限 413 与压缩炸弹不落库、`br`/未知编码 415、客户端与服务端常量和文档一致。
- `server/tests/persistence-health-r35.test.mjs`：健康检查正常 200、写盘失败 503 及成功写后恢复、只读降级 503 与写请求预检拒绝、响应不泄漏错误路径。
- `server/tests/deployment-single-instance-r35.test.mjs`：compose/Dockerfile 单实例与单卷配置、健康检查接线、运行手册约束。
- `client/tests/token-storage-r35.test.mjs`：退出清理、旧标签页失效、超限预检不发起请求（Token 威胁模型与 Cookie 迁移设计见 `docs/security/TOKEN_STORAGE_THREAT_MODEL.md`）。
- `server/tests/persistence-assessment.test.mjs`：由源码字符串断言迁移为真实文件系统/真实 SQLite/真实 HTTP 落盘读回。

## 28. 前端会话同步与 CSP 运维约束（第三十六阶段）

- **CSP 下发位置**：`server/src/config/csp.js` 生成策略，`server/src/app.js` 在所有 HTTP 响应通过 `Content-Security-Policy` 响应头统一下发；不得改回 `<meta>` 标签或添加 `unsafe-eval` / 脚本 `unsafe-inline`。完整策略与来源白名单见 `docs/security/FRONTEND_SESSION_CSP_STAGE36.md`。
- **内联脚本 hash 维护**：`client/index.html` 的 Android 8 polyfill 内联脚本由 SHA-256 hash 精确放行，白名单常量为 `server/src/config/csp.js` 的 `KNOWN_INLINE_SCRIPT_HASHES`。若修改该脚本，必须同步更新此常量并重新执行 `npm run build`，否则服务端在校验到磁盘 HTML 的 hash 与白名单不一致时 fail-closed 拒绝启动。独立 Staging release 目录（尚未构建前端、无 client HTML）按白名单精确放行，不回退宽松策略；磁盘出现未授权内联脚本时同样 fail-closed。
- **新增/变更托管域名时**：若更换云存储签名域名、地图瓦片域名或 OAuth 中继域名，必须同步更新 `server/src/config/csp.js` 中 `img-src`/`media-src`/`connect-src` 白名单，并复跑 `node --test server/tests/csp-policy-r36.test.mjs` 与 `node --test e2e/session-csp-r36.test.mjs`，不得通过放宽 `default-src` 或放行 `unsafe-*` 掩盖。
- **Staging 先行**：`npm run staging:acceptance` 第 2 步已验证 CSP 头与内联脚本 hash 匹配；发布前仍需执行 `npm run build`、`node --test e2e/session-csp-r36.test.mjs`、Android 模拟器 `csp-webview` 项与 Docker 部署验收。
- **多标签页会话同步**：`storage` 事件单实例注册，退出/账号切换/家庭指针变化会使旧会话上传与已渲染页面立即失效；部署方无需额外配置，但不得关闭浏览器同源存储或注入改写 `localStorage` 的网关脚本。

## 29. 会话阻断闭环与 CSP 最小权限运维约束（第三十七阶段）

- **账号切换归档失败**：`persistSessionUserSafely()` 在归档失败或旧 Token 清理失败时必须清除旧 Token（尽力）、保留旧 `USER_KEY`、活动家庭指针与唯一旧家庭数据副本，并保持隔离阻断；不得删除旧作用域数据来掩盖失败，也不得写入新账号 Token。恢复必须先解除存储故障，在隔离恢复页完成归档后再重新登录。
- **上传硬门禁**：`storage.js` 与 `api.js` 的数据层入口（`set`/`remove`/`clear`/`schedule`/`push`/`performPush`/`hydrate`/`flushPending`/`syncAPI.uploadData`/`syncAllData`/`downloadData`）在隔离阻断、`sessionEpoch` 变更、Token 或家庭 ID 不一致时 fail-closed。运维排障不得绕过数据层直接触发同步或注入跳过阻断的脚本；恢复后须经正常登录与 `hydrate()` 流程重新同步。
- **CSP 来源收紧（第三十七阶段）**：`font-src` 仅保留 `'self' data: https://at.alicdn.com`，构建时由 `client/vite.config.js` 的 `enforceHttpsFontUrls()` 将 Vant 协议相对字体 URL 改写为 HTTPS；`connect-src` 仅保留 `'self' https://familyvault.app.workbuddy.host`（OAuth 中继为整页导航，不需 `connect-src`）。新增外部资源前必须核实真实网络请求并补充对应测试，不得放宽 `unsafe-*` 或 `default-src`。
- **发布前回归**：除既有 Staging 与 E2E 外，必须执行 `node --test client/tests/session-isolation-failclosed-r37.test.mjs`、`node --test e2e/session-isolation-r37.test.mjs` 与 `node --test server/tests/csp-policy-r36.test.mjs`；确认构建产物 CSS 不含 `url(//at.alicdn.com` 或 `http://at.alicdn.com`。完整说明见 `docs/security/SESSION_ISOLATION_CSP_STAGE37.md`。

## 30. 严格样式 CSP、跨标签页极端故障与同步契约运维约束（第三十八阶段）

- **严格样式 CSP（`style-src` 无 `unsafe-inline`）**：
  - `server/src/config/csp.js` 的 `style-src` 为 `'self'` + 家族档案 iframe 静态样式精确 SHA-256 hash（`KNOWN_INLINE_STYLE_HASHES`），由 `archiveStyleHashes()` 从 `client/src/utils/archive.js` 的 `<style>` 正文计算并严格比对；修改档案样式必须同步更新该常量，否则服务端 fail-closed 抛错。
  - Vue/Vant 动态样式必须通过 CSSOM（Vue `:style` 绑定对象）或 CSS 变量设置，禁止 `v-html` 注入 `<style>`、`setAttribute('style', ...)` 字符串或新增内联 `<style>` 标签（会被严格 CSP 拦截）。模板静态样式一律使用 `client/src/App.vue` 的全局工具类或页面语义类。
  - `img-src` 高德地图瓦片域名必须为两位零填充 `webrd01..04.is.autonavi.com`；更换瓦片/云存储域名时同步更新策略并复跑 CSP 测试，不得放宽 `default-src` 或恢复 `unsafe-*`。
  - 发布前必须执行 `node --test server/tests/csp-policy-r36.test.mjs` 与 `node --test e2e/session-csp-r36.test.mjs`（11 项，含档案 iframe 零违规、未授权 style 属性/标签被拦截、弹窗/Toast/Picker/地图页零违规）。
- **跨标签页极端故障兜底**：
  - 归档失败 + Token 清理失败 + 隔离阻断标记无法落盘时，`storage.js` 保留内存阻断、`markIsolationBlock()` 广播失效、`sessionSync.js` 通过 BroadcastChannel 即时通知其他标签页采纳内存阻断；接收方不得把单次广播当唯一依据。
  - 标签页恢复可见/bfcache 恢复时，`revalidateSessionState()` 比对共享存储中 Token 与阻断标记，并调用 `authAPI.checkAuth()` 服务端复核；`api.js` 在旧 Token 残留时显式调用 `/api/auth/logout` 由服务端撤销旧会话。运维排障不得禁用这些逻辑或注入绕过脚本；BroadcastChannel 不可用/消息丢失时仍由存储比对、服务端复核与撤销兜底。
  - 发布前执行 `node --test client/tests/session-isolation-failclosed-r38.test.mjs` 与 `node --test e2e/session-isolation-r38.test.mjs`（5 项真实双页面：三失败、休眠恢复、刷新恢复、恢复期间他页改数据被拒、并发重新登录）。
- **同步 API 契约（`syncAPI`）**：
  - `syncAPI.uploadData`/`syncAllData` 必须携带 `expectedFamilyId` 与 `baseVersion`，成功后按响应 `version` 更新作用域元数据；在途请求登记 `StorageManager.activeControllers` 以便会话失效中止；当前 `client/src` 无业务调用方（保留接口，禁止绕过 `StorageManager` 直接调用；测试 `server/tests/sync-api-contract-r38.test.mjs` 会扫描新调用方）。
  - 故障恢复：若上传返回 409 `family-scope-mismatch`/`missing-base-version`/`version-mismatch`，不得强制覆盖；按现有同步流程先拉取最新值/版本再写入，或走隔离恢复。
- **发布前全量回归清单（第三十八阶段起）**：根目录 `npm test`；服务端/客户端全量；`npm run build` + `verify-client-build`；`e2e/release-browser-e2e.test.mjs`、`pwa-offline-e2e.test.mjs`、`media-cache-revocation-e2e.test.mjs`、`session-csp-r36.test.mjs`、`session-isolation-r37.test.mjs`、`session-isolation-r38.test.mjs`；`npm run staging:acceptance`；依赖门禁；Android 模拟器 `csp-webview` 项与 Docker 部署验收以 CI 为准。完整报告见 `docs/security/SESSION_ISOLATION_CSP_STAGE38.md`。

## 31. 401 认证竞态与全仓库会话身份绑定运维约束（第三十九阶段）

- **401 归属判定**：`client/src/utils/api.js` 为每个请求绑定发起时 Token 与 `storage.sessionEpoch`。只有 `business`/`auth-check` 请求且 Token 与 epoch 仍等于当前活动会话时，401 才会触发 `clearSessionWithGuard`（归档失败仍走隔离阻断）；旧账号/旧代数的 401 必须忽略，不得清除当前新账号 Token/USER/活动家庭。登录/注册/退出/显式旧 Token 撤销的 401 永不触发全局清理；`logout()` 仅在当前 Token 仍等于发起时 Token 时清理本地会话。运维排障不得绕过该拦截器或直接调用 `clearSessionWithGuard` 模拟 401。
- **迟到成功响应**：`business`/`auth-check` 的成功响应若 Token 或 epoch 已变化，被拒绝为 `session-invalidated`，调用方不得将其写入本地状态/同步元数据。新增页面数据读取必须使用 `utils/api.js` 封装（如 `dataAPI.getAll()`），禁止页面直接 `fetch('/api/data')` 或自建 axios 实例；`client/src/services/api.js` 已统一复用 `apiRequest`，`/api/geo` 为公开接口。
- **同步 API 元数据失败**：`syncAPI.downloadData()` 与 `uploadData`/`syncAllData` 写入版本元数据失败时必须返回 `meta-write-failed`，不得报告成功；后续上传前需重新拉取版本。
- **恢复联网自动撤销**：阻断态且本地存在残留旧 Token 时，`StorageManager` 的 `online` 生命周期钩子会触发 `sessionSync` 执行 `authAPI.logout()` 以显式旧 Token 撤销服务端会话；网络异常或清理失败时不得冒充成功，阻断标记与残留 Token 保留待下次联网/手动重试；隔离恢复页的「重试归档并继续」仍为人工兜底入口。
- **发布前回归**：必须执行 `node --test client/tests/auth-401-session-race-r39.test.mjs`（16 项），并继续运行第三十八阶段全部回归（服务端/客户端全量、浏览器 E2E、CSP、双标签页隔离、Staging、依赖门禁）；Android API 26/34/36、Docker、Windows NTFS、Node 24/26 以 CI 对应 Job 为准。完整说明见 `docs/security/SESSION_AUTH_RACE_STAGE39.md`。

## 32. 认证传输双轨与 Cookie 模式运维约束（第四十阶段）

- **默认保持 Bearer**：`AUTH_TRANSPORT` 未配置或为 `bearer`（别名 `header`）时行为与既往完全一致：不签发 Cookie、不要求 CSRF/Origin、登录/注册响应仍返回 `{ success, token, user, ... }`、CORS 不启用 `credentials` 与新增允许头。运维不得在未经完整验收时设置 `AUTH_TRANSPORT=cookie` 或 `both`。
- **生产门禁（fail-closed）**：`NODE_ENV=production` 时启用 `cookie`/`both` 必须显式设置 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true`，否则 `assertSecurityConfig()`/`createApp()` 启动抛错拒绝启动；`AUTH_COOKIE_SECURE` 生产禁止设为 `false` 或非法值；`AUTH_TRANSPORT` 非法值同样拒绝启动；运行期配置非法请求返回 503 `auth-config-invalid`。禁止通过跳过校验或降级配置绕过。
- **Cookie 属性**：会话 `__Host-fv_session`（HttpOnly; Secure; SameSite=Lax; Path=/; 无 Domain; Max-Age=604800，值为 HS256 JWT）；CSRF `__Host-fv_csrf`（非 HttpOnly，双提交）。仅非生产测试允许 `AUTH_COOKIE_SECURE=false`（名称退化为 `fv_session`/`fv_csrf`）。服务端清除使用 `Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`。
- **CSRF 与 Origin**：Cookie 认证的状态变更（POST/PUT/PATCH/DELETE）必须同时通过 Origin 白名单与 `X-CSRF-Token` 校验（不得仅依赖 SameSite）；`cookie` 模式登录/注册/状态变更缺 Origin 直接 403 `origin-required`；非法来源 403 `origin-not-allowed`。跨域部署必须把前端 origin 显式加入 `CORS_ALLOWED_ORIGINS`（生产不默认放行移动端本地来源），并确认 `credentials: true` 与允许头 `X-CSRF-Token`/`X-Session-Tag`。
- **凭证冲突规则**：`cookie` 模式出现 `Authorization`/`X-Auth-Token` 直接 401 `auth-transport-mismatch`；`both` 模式同时携带 Bearer 与 Cookie 时必须同一用户同一 `sid`，否则 401 `auth-credential-conflict`；任一凭据无效 401 `auth-credential-invalid`；同名 Cookie 值歧义 401 `auth-cookie-invalid`。禁止修改为静默挑选其中一个凭据；Cookie 认证失败不得降级匿名。
- **退出与会话撤销**：`POST /api/auth/logout` 按模式选择凭据，Cookie 认证强制 Origin+CSRF，撤销 `sid` 持久化并下发过期 Cookie；携带 `X-Session-Tag` 且与当前 Cookie 会话不一致时返回 `{ success:true, revoked:false, sessionChanged:true }`（不撤销新会话、不清新 Cookie）。运维排障不得绕过该分支强制清理。
- **回滚操作（先停旧、再启新单实例）**：
  1. 将 `AUTH_TRANSPORT` 改回 `bearer`（或删除该变量）并重启；登录/响应/旧客户端立即恢复原状，旧 Bearer token 继续有效，不导致已有用户全部登出。
  2. 需要强制失效已签发 Cookie 时，执行既有全量会话撤销流程（`auth_sessions` 持久化撤销）；否则 `bearer` 模式忽略 Cookie 请求头，残留 Cookie 最迟 7 天自然过期。
  3. 回滚不得删除家庭数据、本地归档或更改 SQLite/sql.js；若客户端处于隔离阻断态，按隔离恢复页流程归档后重新登录。
- **跨平台验收状态**：`server/tests/auth-cookie-security-r40.test.mjs`（9 项）与 `client/tests/auth-transport-r40.test.mjs`（7 项）仅覆盖真实 HTTP/Axios 协议层与 Android WebView UA 模拟；**Android 设备级 WebView Cookie 验收已在第四十一阶段补齐（见第 33 节，原生 `CookieManager.flush()` 于第四十一阶段补修加入）**，Android Chrome、macOS 实机原生 Safari 与 iOS 真机仍为未验证（仓库已有 `client/ios` 工程，但仅完成 iOS 26.5 模拟器远程 HTTPS 来源验收，见第 33 节）。在设备级验收全部通过前，生产保持 `bearer`。完整评估见 `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md`。

---

## 33. 第四十一阶段：`both → cookie` 迁移窗口、回滚演练与跨平台验收运维约束

> 本节为隔离环境演练与运维方案，**禁止据此修改生产认证模式、禁止真实生产灰度、禁止撤销真实用户会话**。完整评估见 `docs/security/AUTH_TRANSPORT_ASSESSMENT_R40.md` 第 11 节。

- **当前状态**：生产默认 `bearer`；`AUTH_COOKIE_ROLLOUT_ACCEPTED` 门禁保持开启。第四十一阶段新增的验收脚本与测试仅在隔离环境运行（`NODE_ENV=production`、`AUTH_TRANSPORT=cookie`、`AUTH_COOKIE_ROLLOUT_ACCEPTED=true` 仅用于隔离验收环境）。
- **迁移顺序**：`bearer → both → cookie`，逐级灰度（隔离 Staging → 1% → 10% → 50% → 全量），每级需满足进入/退出条件与监控阈值（登录失败率、Cookie 缺失率、CSRF 拒绝率、401 异常比例、Origin 拒绝率、会话撤销状态、旧客户端兼容性、跨家庭数据隔离）。`both` 仅为迁移窗口，不作长期生产态。
- **监控与中止**：任一指标超阈值、白名单来源被误拒、出现正常路径的凭据冲突 401、或任何跨账号/跨家庭串传事件，立即冻结放量并按回滚流程回退；不得通过关闭 CSRF/Origin 门禁、放宽 Secure/SameSite 或扩大 Origin 白名单来"降噪"。
- **回滚步骤（先停旧、再启新单实例）**：① 冻结灰度并记录配置；② `cookie → both` 重启，验证既有 Cookie 可用与 Bearer 恢复；③ `both → bearer` 重启，验证旧 Cookie 401、Bearer 登录/读/写/退出恢复、家庭数据仍可读、模式切换不撤销已有会话；④ 检查家庭数据/归档/SQLite 未变更；⑤ 归档监控快照与复盘记录。
- **会话全量撤销**：仅在疑似会话凭据大规模泄露、需强制全端重登时使用；会造成全设备登出与登录峰值，禁止作为常规回滚默认步骤。常规回滚依靠 `bearer` 忽略 Cookie 与 7 天自然过期。
- **隔离演练入口**：`node scripts/migration-rollback-drill-r41.mjs`，输出 `MIGRATION_ROLLBACK_DRILL_RESULT` 与临时目录证据 `migration-rollback-drill.json`（`isolated=true`、`productionModified=false`、`realUserSessionsRevoked=false`）。演练覆盖三阶段切换、`toBoth`/`toBearer` 回滚、旧 Cookie 重放 401、Bearer 恢复与全量撤销风险场景；不接触真实用户数据或备份。
- **跨平台验收入口**（真实浏览器，需已构建 `client/dist`）：
  - `node --test e2e/cookie-transport-r41.test.mjs`（both/cookie 16 项，含独立构造的 Cookie-only 流程）；
  - `node --test e2e/media-multipart-cookie-r41.test.mjs`（图片/音频 multipart、CSRF、boundary、401/403、跨家庭、SHA256）；
  - `node --test e2e/pwa-offline-cookie-r41.test.mjs`（SW 离线恢复、不缓存 HttpOnly Cookie/敏感响应、退出后队列不上传、多标签页不串传）；
  - `node --test e2e/csrf-rotation-multitab-r41.test.mjs`（CSRF 轮换契约、多标签页并发、旧响应不覆盖新会话）；
  - `node --test e2e/browser-cross-platform-r41.test.mjs`（Chromium/WebKit 真实浏览器 Cookie 生命周期；`FV_R41_PLATFORM=windows|macos` 标记运行平台，WebKit 不等同原生 Safari）。
  - 辅助基建：`e2e/tls-test-server.mjs`（隔离 HTTPS 服务端与本地 CA/证书，供 Secure Cookie 与 WebView 验收）、`e2e/auth-transport-helper.mjs`（真实浏览器上下文、请求/响应凭据采集、UI 流程）。
- **Android 设备级验收**：`scripts/android-emulator-acceptance.mjs` 的必需项 `cookie-session-webview` 由 `--cookie-acceptance` 入口执行，测试服务端显式注入 `NODE_ENV=production`、`AUTH_TRANSPORT=cookie`、`AUTH_COOKIE_ROLLOUT_ACCEPTED=true`。构建与运行必须共享同一证书目录：
  - 构建：`node scripts/android-emulator-acceptance.mjs --cookie-acceptance --build-only --tls-cert-dir <dir>`（仅验收 APK 注入测试 CA 与 `-PfvAcceptanceCookieBridge=true`，构建后还原 `AndroidManifest.xml` 并删除临时 CA 资源）；
  - 运行：`node scripts/android-emulator-acceptance.mjs --cookie-acceptance --run --api-level <26|34|36> --out-dir <out-dir> --tls-cert-dir <dir>`。
  流程：真实 UI 注册/登录 → 原生 WebView Cookie 存储校验（`Secure`/`HttpOnly`/`SameSite=Lax`/`Path=/`/无 `Domain`）→ 原生 `CookieManager.getCookie(url)` 确认会话与 CSRF Cookie 存在并核对 SHA-256 摘要 → 专用后台线程 `CookieManager.getInstance().flush()` 同步落盘后复核摘要 → 立即 force-stop 并重启两次（不复制/不注入 Cookie、不重新登录）→ `/api/auth/me` 自动恢复 → UI 退出（服务端 `Max-Age=0` 删除 Cookie）→ 原生 `getCookie` 确认清除 → 再次 `flush()` → 重启确认旧 Cookie 不复活 → 旧 Cookie 重放 401 与 `auth_sessions` 撤销 → logcat 无崩溃。**不得以固定等待时间（如 38000ms）代替 `CookieManager.flush()`**。**WebView < 74 平台缺陷**：API 26 镜像自带 WebView 69（`69.0.3497.100`），其 `CookieManager.getCookie()` 使用默认 `net::CookieOptions`（排除 SameSite Cookie），对 `SameSite=Lax` 的 `__Host-fv_session`/`__Host-fv_csrf` 恒返回空（Chromium M74 起才显式设置 `SAME_SITE_STRICT` 上下文）；验收脚本按 `dumpsys webviewupdate` 探测版本，WebView ≥ 74（API 34/36）严格走 `getCookie` 校验，WebView < 74（API 26）仍调用并记录 `getCookie`，并在证据写入 `platformLimitation`（`code: webview-getcookie-excludes-samesite`），存在性由 `document.cookie`（非 HttpOnly CSRF，摘要比对）+ CDP 原生存储（会话+CSRF）+ `flush` 后 `run-as` 只读扫描 WebView Cookie SQLite 名称标记（证明落盘）+ 强杀重启后 `/api/auth/me` 200 共同确认；不得去掉 `SameSite=Lax` 或改用非官方 WebView APK 绕过。验收构建的原生桥 `__fvNativeCookieBridge` 只暴露 `fvInspectCookies`/`fvFlushCookies`（只返回 Cookie 名称、存在状态、长度与 SHA-256 摘要，不返回原始值，无写入接口），其中 `getCookie` 读取派发到主线程、`flush()` 在专用后台线程 `fv-cookie-io` 执行；`scripts/android-build-acceptance.mjs` 扫描 Debug/Release APK 与 AAB 的 dex 标记，确保正式构建不包含该接口。**验收桥构建隔离（收尾补强）**：`client/android/app/build.gradle` 仅接受显式 `-PfvAcceptanceCookieBridge=true` 的 Debug 任务，不再支持 `FV_ACCEPTANCE_COOKIE_BRIDGE` 环境变量，并显式拒绝 `FV_ACCEPTANCE_COOKIE_BRIDGE`、`ORG_GRADLE_PROJECT_fvAcceptanceCookieBridge`、`-DfvAcceptanceCookieBridge` 等隐式通道；任何 Release 构建（`assembleRelease`、`bundleRelease`、`assemble`/`build` 等聚合任务带出的 Release 变体）在配置期与任务图期双重失败（标记 `FV_ACCEPTANCE_COOKIE_BRIDGE_RELEASE_BLOCKED`），失败发生在任务执行前且不产出 Release APK/AAB。`scripts/android-build-acceptance.mjs --release` 执行真实反向验证（验收 Debug 可启用且有桥标记、无参数重建普通 Debug 无桥、上述各类 Release 请求全部失败且无产物残留），结果写入 `client/android/app/build/bridge-boundary-evidence.json` 并作为 `android-bridge-boundary-evidence` artifact 上传；构建后 dex 扫描保留为第二道防线，不得放宽。证据文件 `cookie-webview-evidence.json`、`cookie-webview-logcat.txt`、截图与 `result.json` 全部脱敏（Set-Cookie/CDP Cookie 值仅保留 SHA-256 摘要与安全属性；日志中 JWT/Cookie 赋值替换为摘要占位；写入后对含截图的输出目录执行敏感信息扫描并记录 `artifactScan`）。API 26/34/36 分别执行，任一 API 失败不得宣称通过；**若测试环境无法满足 Secure Cookie 条件，必须报告并修复环境，禁止关闭 Secure 或放宽生产白名单**。
- **CSRF 轮换契约**：`POST /api/auth/csrf/rotate` 在 `cookie`/`both` 且 Cookie 认证下签发新 CSRF 令牌（与会话 Cookie 分离、非 HttpOnly），旧令牌立即失效；轮换失败不得撤销或清除有效会话；客户端通过 `refreshCsrfToken()` 刷新。多标签页以服务端会话状态为唯一事实源，旧响应不得覆盖新会话的 CSRF 状态。
- **未验证项如实标注**：原生 Safari 真机、Android Chrome 设备级、iOS WKWebView 真机仍为未验证；Playwright WebKit 不得标记为 Safari 真机验收。补充当前工程与平台精确状态（R47 修正原“无 `client/ios` 工程”过时描述）：仓库已有 `client/ios` 工程与 `ios-cookie-webview-acceptance` Job；iOS WKWebView **仅**在 iOS 26.5 模拟器（iPhone 17）的远程 HTTPS `server.url` 隔离来源形态验证通过；**iOS 16** 仅 `deploymentTarget=16.0` 声明、runner 无 iOS 16 运行时（`runtime-unavailable-on-runner`），运行时未验证；**真实 iPhone** 未验证（`physicalDevice.verified=false`）；**`capacitor://localhost`（`bundledLocalMode`）** 未在 WKWebView 运行验证（仅服务端 Origin/CSRF 合同测试覆盖）；**Android API 24** 仅完成独立工作树构建可行性验证（Capacitor 9 官方要求 API 26+），`android-api24-emulator` 按设计跳过，不得冒充模拟器运行通过；Android 模拟器运行验收覆盖 API 26/34/36。


---

## 34. 第四十六阶段：SQLite/sql.js 单实例进程级互斥锁与 API 26 SystemUI 状态机运维约束

### 34.1 单实例互斥锁协议（`server/src/utils/singleInstanceLock.js`）

- **锁位置与内容**：数据目录下 `.familyvault-instance.lock/`（目录 0700，POSIX 仅当前 UID 可处理）+ `owner.json`（0600；字段：`kind`、`schema:1`、`pid`、`hostname`、`platform`、`dataDir`、`databasePath`、`nonce`(32 hex)、`acquiredAtMs`、`heartbeatAtMs`、`heartbeatSeq`、`processStartTicks`、`bootId`、`identityMethod`、`appVersion`、`uid`、`filesystem{type,mountPoint,supported,verified,reason}`）。文件内容不含任何密钥、用户数据或业务数据。
- **获取时机**：`getDatabase()`/`initDatabase()` 在打开/创建 `database.sqlite` 之前调用 `acquireInstanceLock()`；`startServer()` 在权限门禁与配置校验后先执行预检（`preflightSingleInstanceEnvironment()`，不创建锁）再初始化数据库。无法获得锁直接抛错拒绝启动，不监听端口。
- **原子获取**：`mkdir(lockDir, 0700)` 原子性由 POSIX/Windows 内核保证（`EEXIST` 即冲突）；随后以 `O_EXCL` 写 `owner.json.tmp-*` → 逐字节写入 → `fsync` → `rename` → 读回复核 `nonce/pid/acquiredAtMs` → 目录 `fsync`（不支持目录 fsync 的平台记录 `directorySync.ok=false` 并在启动日志留痕，不静默宣称持久）。
- **失败拒绝类别（`InstanceLockError.code`）**：`INSTANCE_LOCK_HELD`（同机进程存活或身份无法证明死亡）、`INSTANCE_LOCK_HELD_UNVERIFIED`（非 Linux/无法核实启动身份，fail-closed）、`INSTANCE_LOCK_HELD_OTHER_HOST`（hostname 不同且不能证明同一内核启动，拒绝共享卷/其他容器/其他主机）、`INSTANCE_LOCK_PATH_INVALID`（锁路径为文件/符号链接）、`INSTANCE_LOCK_OWNER_MISSING`/`INSTANCE_LOCK_OWNER_CORRUPT`（`owner.json` 缺失/损坏/字段不全/非普通文件）、`INSTANCE_LOCK_INSECURE_PERMISSIONS`（权限位或属主 UID 异常，POSIX）、`INSTANCE_LOCK_FOREIGN_DATA_DIR`（记录的数据目录与当前路径指向同一物理目录但路径写法/挂载不同，无法排除旧实例仍在写入）、`INSTANCE_LOCK_UNSUPPORTED_FILESYSTEM`、`INSTANCE_LOCK_CREATE_FAILED`、`INSTANCE_LOCK_WRITE_FAILED`、`INSTANCE_LOCK_VERIFY_FAILED`、`INSTANCE_LOCK_STALE_TAKEOVER_FAILED`、`INSTANCE_LOCK_TAKEOVER_CONFLICT`、`INSTANCE_LOCK_CONTENDED`、`INSTANCE_LOCK_MISSING`/`INSTANCE_LOCK_NOT_OWNED`/`INSTANCE_LOCK_RELEASE_FAILED`/`INSTANCE_LOCK_ALREADY_RELEASED`。`FAMILYVAULT_DISABLE_INSTANCE_LOCK` 开关不存在，若设置 `=1` 启动预检直接拒绝。
- **心跳**：持有期间每 `FAMILYVAULT_LOCK_HEARTBEAT_MS`（默认 1000ms，unref 定时器）原子重写 `owner.json` 的 `heartbeatAtMs/heartbeatSeq`；心跳写失败记录 `heartbeat_failed` 错误日志，后续写盘复核/健康检查会暴露锁丢失。
- **既往属主存活判定（不把“PID 不存在”当作唯一依据）**：同 hostname 时 Linux 读取 `/proc/<pid>/stat` 第 22 字段 starttime 与 boot_id，并结合僵尸态 `Z/X`：只有 `process-not-found`、`zombie-or-dead`、`boot-changed`、`pid-reused`（同 PID 启动时刻不同）才判定死亡；`identity-match` 或无法核实（`identity-unverified`/`liveness-unknown`）一律视为仍占用。非 Linux 平台无跨进程启动身份时 fail-closed（`kill(pid,0)` 仅在确认 `ESRCH` 且心跳过期后才判定陈旧）。
- **陈旧锁安全接管**：仅在已证明旧属主死亡且 `now - heartbeatAtMs >= FAMILYVAULT_LOCK_STALE_MS`（默认 3000ms）后，先 `rename(lockDir, lockDir.stale-<pid>-<hex>)` 原子隔离 → 复核隔离目录内 `owner.json` 的 `nonce/pid/acquiredAtMs` 与观察值一致（不一致说明并发新锁已建立：恢复原位并抛 `INSTANCE_LOCK_TAKEOVER_CONFLICT`）→ 重新原子 `mkdir` 获取新锁（并发者仅一个成功）→ 清理隔离目录（清理失败保留证据并告警）。绝不直接删除他人锁路径。
- **容器重建（同机同内核）**：容器 hostname 默认等于容器 ID（重建后变化）；当 hostname 不同但 `boot_id` 相同（同一主机/内核启动，非跨主机共享卷）时，不直接放行，而是按上述存活判定与心跳过期规则处理：存活容器（PID 复用判定 + 心跳持续刷新）会以 `INSTANCE_LOCK_HELD` 拒绝第二个容器，仅当旧容器已死亡且心跳过期才允许安全接管。跨主机（boot_id 不同或无法核实）仍为 `INSTANCE_LOCK_HELD_OTHER_HOST`。
- **复制/恢复目录带来的外来锁**：`owner.json.dataDir` 与当前数据目录不同的合法锁记录，若两目录非同一物理目录（POSIX `dev:ino`；其他平台 `realpath`），说明锁是随目录复制/恢复带入的残留（不保护当前目录）：隔离到 `.foreign-*`、复核记录一致后清理，并记录 `instance-lock` 告警后重新获取；若两路径指向同一物理目录（路径别名/挂载变化），抛 `INSTANCE_LOCK_FOREIGN_DATA_DIR` 拒绝启动，需人工核实。
- **写前复核**：`saveDatabase()` 每次写盘前、`runPersistedMutation()` 修改前都调用 `verifyInstanceLockHeld()` 复核锁目录存在、owner.json 的 `nonce/pid/hostname/acquiredAtMs` 与当前句柄一致；失败则拒绝写盘/修改，进入只读降级（`persistenceState.degraded=true, degradedReason='instance-lock-lost', lockLost=true`），`/api/health` 返回 503，后续写入在预检前被拒绝。
- **正常关闭与释放顺序**：`SIGTERM/SIGINT` → 停止接收新请求 → 等待/收敛连接（最多 1.5s 后关闭空闲与在途连接）→ `closeDatabase()`：先 `saveDatabase()` 落盘 → 再 `db.close()` → 两者都成功后才 `releaseInstanceLock()` 删除锁目录并复核已不存在。落盘或 `db.close()` 失败时**不释放锁**；释放前复核锁仍归本进程（否则拒绝删除他人新锁）；删除失败/复核仍存在时返回 `{ ok:false, code, message }` 并记录 `lock_release_failed`，主进程以退出码 1 退出；标准退出钩子只清理非数据库托管的独立锁，数据库托管锁绝不在 `exit` 时自动释放。
- **异常退出恢复**：`SIGKILL`/断电不会执行释放，锁目录与最后心跳保留；下次启动经「存活判定 + 心跳过期 + 原子隔离接管」自动恢复，或按错误码人工处理。
- **共享文件系统**：Linux 读取 `/proc/mounts` 定位数据目录挂载类型，`nfs/nfs4/cifs/smb3/smbfs/ceph/cephfs/glusterfs/afs/9p/v9fs/vboxsf/davfs/fuse.*` 等一律 `INSTANCE_LOCK_UNSUPPORTED_FILESYSTEM` 拒绝启动；非 Linux 或挂载表不可读时在锁记录与启动日志中标记 `verified:false, type:'unverified'`（由部署保证本地块存储），不静默宣称已验证。
- **可调环境变量**：`FAMILYVAULT_LOCK_HEARTBEAT_MS`（心跳间隔，默认 1000）、`FAMILYVAULT_LOCK_STALE_MS`（陈旧宽限，默认 3000）。不得通过调大宽限或关闭锁来掩盖并发部署问题。

### 34.2 人工处理流程（拒绝启动/锁残留）

1. 先读取错误码与日志 `scope:"single-instance-lock"` 事件（`lock_acquired`、`heartbeat_failed`、`lock_release_failed`、`lock_lost_write_refused`、`instance_lock_held`）与锁目录 `<dataDir>/.familyvault-instance.lock/owner.json`（只读查看 pid/hostname/acquiredAt/heartbeatAtMs/dataDir）。
2. `INSTANCE_LOCK_HELD*`：确认是否存在仍在运行/心跳仍在刷新的实例（同机核对 pid 对应进程命令行与锁记录 hostname）；**不得在旧实例仍存活时删除锁目录**；先正常停止旧实例（`docker compose stop`/SIGTERM），待其完成优雅关闭并释放锁后再启动新实例。
3. `INSTANCE_LOCK_OWNER_MISSING/CORRUPT/PATH_INVALID/INSECURE_PERMISSIONS/FOREIGN_DATA_DIR`：视为需要人工核实的异常（可能被篡改、半写入、属主/权限异常或挂载路径变化）。停止服务、隔离备份整个数据目录后，人工确认无活动写者再删除锁目录并启动；不要保留被篡改的锁目录继续运行。
4. `INSTANCE_LOCK_UNSUPPORTED_FILESYSTEM`：把 SQLite 数据目录迁移到本地块存储/本地命名卷后再启动；不得改用共享卷并绕过锁。
5. 锁释放失败（`lock_release_failed`）：核对锁目录属主/挂载状态/磁盘只读，修复后重新执行一次正常停服，或按第 2 步确认无活动进程后人工清理；锁未释放期间不得以忽略错误的方式重复启动。
6. 容器重建场景：`docker compose down`（发送 SIGTERM，应用完成落库、关闭数据库并释放锁）后 `up -d` 为推荐流程；被 `docker kill`/`SIGKILL` 强停的旧容器留下的锁只会在新容器启动时经安全接管恢复（同机同 `boot_id` 且旧容器已死亡、心跳过期）。

### 34.3 API 26 SystemUI 状态机（验收脚本）

- 验收脚本（`scripts/android-emulator-acceptance.mjs`）**全文件对 SystemUI 不再有 `am force-stop` 调用**，也不再在 API 26 权限步骤 `pm disable-user/pm enable com.android.systemui`；崩溃弹窗处理只点击 `Close app`（不点 `Wait`）。
- 恢复判定以 `dumpsys activity services com.android.systemui` 解析结果为准：`SystemUIService` 必须运行在 `com.android.systemui` 应用进程上且 `KeyguardService` 的 `ServiceRecord` 满足 `received===true || hasBound===true`（且非 `restarting`）；状态分为 `bound`、`service-unbound`、`starting`、`restarting`、`process-only`（仅 pid 存在，视为未恢复）、`unverified`（dumpsys 不可读，fail-closed）、`dead`。
- `restoreSystemUiAfterPermissionStep` / `resolveSystemUiRecovery` 在每次恢复窗口内跨 settle 间隔复核 `pid + ProcessRecord hash` 保持一致，检测 PID 复用与再次崩溃；失败分类包括 `pid-reuse`、`crash-loop`、`process-without-services`、`service-unbound`、`no-process`、`restarting`、`unverified`、`timeout`。权限弹窗拒绝后与授权后录音前（`prepareAppInteraction({ verifySystemUi: true })`）均以恢复成功作为前置门禁，恢复失败该项判失败，不继续执行后续步骤。
- 相关回归测试：`node --test server/tests/android-emulator-acceptance.test.mjs`（含旧进程死亡→新 PID 未绑定→检查→绑定成功→再次崩溃→最终稳定绑定且全程不杀新进程的竞态用例、PID 存在但服务不存在、服务已绑定但焦点未恢复等）。

### 34.4 第四十六阶段验收命令

```bash
node --test server/tests/single-instance-lock.test.mjs
node --test server/tests/deployment-single-instance-r35.test.mjs
node --test server/tests/android-emulator-acceptance.test.mjs
node --test server/tests/recovery-session-revocation.test.mjs
node --test server/tests/persistence-health-r35.test.mjs
# 完整 CI 矩阵见 .github/workflows/ci.yml（含真实双进程锁测试、Android API 26/34/36 与各平台 E2E）
```
