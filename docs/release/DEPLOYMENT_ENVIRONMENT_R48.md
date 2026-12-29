# FamilyVault R48 环境部署说明

> 与当前真实代码一致（代码 HEAD `ef409ef`，Schema v3，默认 `AUTH_TRANSPORT=bearer`）。完整操作步骤见 [`docs/RELEASE_OPERATIONS_RUNBOOK.md`](../RELEASE_OPERATIONS_RUNBOOK.md)；本文件给出 R48 发布准备阶段的可执行部署清单与边界。

## 1. 运行要求与拓扑

- **单实例单写者**：SQLite/sql.js 在内存中载入整库并原子落盘，仅支持**单进程/单容器**写同一 `DATABASE_PATH`。禁止 `docker compose up --scale familyvault=N`、K8s replicas>1、多容器共享 `familyvault-data` 卷。
- **进程级互斥锁**：数据库初始化前获取 `<数据目录>/.familyvault-instance.lock`，第二个并发实例拒绝启动；写盘前复核锁归属，锁丢失进入只读降级；数据库关闭后才释放锁，SIGKILL 残留锁由下次启动安全接管。
- **Node.js**：>= 24.0.0（`.nvmrc` = 24）；生产 Docker 固定 Node 24，CI 兼容矩阵同时验证 Node 24/26。
- **反向代理**：仅暴露 443 HTTPS，建议 Nginx/Caddy；如需 `X-Forwarded-For` 限流，显式配置 `TRUST_PROXY=1` 或代理 IP/CIDR（禁止 `true`/`*`）。

## 2. 必填与可选环境变量

| 变量 | 生产要求 | 生成/来源 |
|---|---|---|
| `NODE_ENV` | `production`（compose 已固定） | 部署清单 |
| `JWT_SECRET` | **必填**，≥16 位强随机、非占位、与 `MEDIA_SECRET` 不同 | `openssl rand -hex 32` |
| `MEDIA_SECRET` | **必填**，同上 | `openssl rand -hex 32` |
| `ADMIN_PASSWORD` | 首次部署（数据库无用户）**必填**，≥16 位强口令；已有用户重启可省略 | 密钥管理 / 受控 `.env`（`chmod 600`），**不写入日志** |
| `INITIAL_INVITATION_CODE` | 首次部署**必填**，6–64 位 `[A-Z0-9_-]`；已有用户可省略 | 同上，**不写入日志** |
| `DATABASE_PATH` / `UPLOAD_DIR` / `MEDIA_BACKUP_DIR` | 本地 Node 部署可配；Docker 容器内固定 `/app/data/database.sqlite`、`/app/data/uploads`、`/app/data/media-archive`（命名卷 `familyvault-data`） | 见 `server/.env.example` |
| `PUBLIC_BASE_URL` / `ALLOWED_HOSTS` | 使用外部 ASR 时推荐 `PUBLIC_BASE_URL`（严格 https）；二者皆无时跳过外部 ASR，上传/播放/备份不受影响 | 部署配置 |
| `TRUST_PROXY` / `CORS_ALLOWED_ORIGINS` | 反向代理与跨域来源明确配置；通配 `*` 一律拒绝 | 部署配置 |
| `AUTH_TRANSPORT` | **默认 `bearer`**，R48 生产保持不变；compose 未透传该变量。未来启用 `cookie`/`both` 需同步修改 compose、完成跨平台验收并显式设置 `AUTH_COOKIE_ROLLOUT_ACCEPTED=true` | 默认不配置 |
| `AUTH_COOKIE_SECURE` | 生产禁止 `false` | 默认 `true` |
| AI/ASR/地图 Key | 可选（`DOUBAO_*`、`QWEN_*`、`DASHSCOPE_API_KEY`、`WHISPER_*`、`AMAP_KEY` 等） | 对应云控制台 |

> 禁止把开发/示例密钥（`replace_with_*`、`dev-*`、占位值）带入生产；启动门禁 `assertSecurityConfig()` 对缺失/弱密钥 fail-closed 拒绝启动。

## 3. Docker Compose 部署步骤（推荐，未在生产执行）

```bash
# 在仓库根目录，固定到已复核提交
git fetch origin && git checkout <reviewed-sha>

cp server/.env.example .env
# 编辑 .env：填入独立强随机 JWT_SECRET、MEDIA_SECRET；首次部署填 ADMIN_PASSWORD、INITIAL_INVITATION_CODE
chmod 600 .env

docker compose up -d --build
docker compose ps
docker compose logs --tail=200 familyvault
curl -sf http://127.0.0.1:3000/api/health
```

容器运行约束（真实 CI 验证）：`user: "10001:10001"`、`cap_drop: ALL`、`no-new-privileges:true`、无 `docker.sock`、`HEALTHCHECK` 5s 探测 `/api/health`、`stop_grace_period: 10s`、`restart: unless-stopped`；缺 `JWT_SECRET`/`MEDIA_SECRET` 时 `${VAR:?...}` 直接失败且不创建容器。

## 4. 非 Docker 部署（Node 24）

```bash
npm ci --no-audit --no-fund
npm run build && npm run verify:build
export NODE_ENV=production
export JWT_SECRET="$(openssl rand -hex 32)"
export MEDIA_SECRET="$(openssl rand -hex 32)"
export ADMIN_PASSWORD='<强密码：>=16位>'
export INITIAL_INVITATION_CODE='<6-64位 A-Z0-9_->'
node server/src/app.js
```

注意 `.env` 读取顺序：进程环境变量优先；`cwd/.env` 再 `server/.env`（`override:false`）；若 `cd server` 启动则只读取 `server/.env` 与进程变量。

## 5. 数据库与媒体目录权限

- 数据目录需位于**支持目录 fsync 与硬链接**的本地文件系统（POSIX 目录 fsync；Windows NTFS 目录句柄 fsync）；不支持时备份/恢复/迁移严格 fail-closed，不得放在不保证目录 fsync 语义的网络共享卷上。
- 容器 UID/GID `10001:10001` 必须对 `/app/data`、`uploads/`、`media-archive/` 具备属主写权限；旧 root-owned 卷迁移按 RUNBOOK §21–§25 的显式受控助手执行（先备份、可回滚），不得改回 root 或滥用跳过开关。
- 数据库文件同目录生成 `database.sqlite.bak`（上一代快照）与恢复标记 `database.sqlite.recovery-pending`。

## 6. 发布前检查清单（R48 核对）

- [x] `main` 未修改，PR #2 未合并，未部署生产
- [x] 代码 HEAD `ef409ef` 完整 CI [Run 207](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52483290111) 全绿
- [x] `docker compose` 密钥必填、非 root、健康检查与单实例锁在 CI 实测通过
- [x] 环境变量清单与 `server/.env.example`、RUNBOOK §1 一致（R48 补齐认证传输变量）
- [ ] **生产待办**：生成并安全注入生产 `JWT_SECRET`/`MEDIA_SECRET`/首次凭证
- [ ] **生产待办**：建立数据库 + 上传 + 媒体归档的同时间点离线/异地备份并验证可读
- [ ] **生产待办**：部署反向代理 HTTPS、定时备份与 §5.2 监控告警
- [ ] **生产待办**：确认生产 `server.url` 与托管网关策略、自有 Android/iOS 签名
