# FamilyVault 快速开始指南

## 环境准备

### 1. 安装 Node.js
确保你的电脑已安装 Node.js 24.x（Maintenance LTS）或 26.x（当前 Active LTS），最低要求 24.x。

检查版本：
```bash
node -v
npm -v
```

### 2. 克隆项目
```bash
cd Desktop/My.Git.Repo
git clone https://github.com/XiaoJiao-07/FamilyVault.git
cd FamilyVault
```

## 安装依赖

```bash
# 在项目根目录执行
npm install
```

这会自动安装前端和后端的所有依赖。

## 配置环境变量

### 后端配置

```bash
cd server
cp .env.example .env
```

编辑 `.env` 文件。除了可选的 AI Key，**首次初始化（数据库还没有任何用户）必须显式配置管理员密码与初始邀请码**：

```env
# 首次初始化必填（已有用户的数据库重启/升级不需要这两个变量）
ADMIN_USERNAME=admin
# 强密码：生产环境至少 16 位且不得为弱/占位口令，缺失或过弱时服务拒绝启动
# 可用 openssl rand -base64 24 生成
ADMIN_PASSWORD=你的强密码
# 6-64 位大写字母、数字、下划线或连字符，用于第一个注册邀请码
INITIAL_INVITATION_CODE=YOURCODE2026

# 可选：反向代理跳数/IP（默认不信任 X-Forwarded-For，不要设为 true）
# TRUST_PROXY=1
# 可选：额外允许跨域访问的前端来源（逗号分隔完整 origin，不支持 *）
# CORS_ALLOWED_ORIGINS=https://vault.example.com
# 可选：媒体链接对外基地址（仅 http/https，不接受路径/查询/通配；生产环境优先且严格校验）
# PUBLIC_BASE_URL=https://vault.example.com
# 可选：动态解析媒体来源时允许的 Host 白名单（逗号分隔 host[:port]；生产环境不配置白名单将拒绝动态来源）
# ALLOWED_HOSTS=vault.example.com

# AI 服务（二选一或都配，可选）
DOUBAO_API_KEY=你的豆包API密钥
DOUBAO_MODEL=你的模型名称

QWEN_API_KEY=你的通义千问API密钥
QWEN_MODEL=qwen-turbo

# Whisper 语音转文字（可选）
WHISPER_API_URL=http://localhost:8080/inference
```

> 安全说明：首次启动日志只提示初始化完成，**不会打印管理员密码或初始邀请码**；请从 `.env`/密钥管理妥善保存。数据库已有用户时，缺少这两个变量也可正常启动与升级（不会创建新管理员，也不会生成匿名邀请码；无可用邀请码时会提示管理员登录后生成）。

> 部署模式说明：当前 SQLite/sql.js 数据库**仅支持单实例运行**，不要水平扩展多个副本/多进程共享同一数据库目录（Docker 单容器即可；不要 `--scale` 或 Kubernetes `replicas>1`）。服务端不提供可靠的重复写入自动检测，需由编排保证单写者。数据库从 `.bak` 自动恢复后会在监听端口前强制撤销全部历史会话（失败则拒绝启动），用户需重新登录；恢复流程要求标记文件写入、**标记清理（unlink + 父目录 fsync）** 与数据库替换后的**父目录 fsync** 成功，在不支持目录 fsync 的平台/网络文件系统上会自动中止恢复/拒绝启动（需使用支持目录 fsync 的本地卷）；标记清理失败时已落盘的撤销不回滚，但服务拒绝启动等待下次启动重新检查，详见运行手册第 14、15、16 节。

**如何获取 API Key：**
- 豆包：https://console.volcengine.com/ark/
- 通义千问：https://dashscope.console.aliyun.com/

## 启动项目

### 方式一：同时启动前后端（推荐）

```bash
# 在项目根目录
npm run dev
```

这会同时启动：
- 前端：http://localhost:5173
- 后端：http://localhost:3000

### 方式二：分别启动

**终端 1 - 启动后端：**
```bash
cd server
npm run dev
```

**终端 2 - 启动前端：**
```bash
cd client
npm run dev
```

## 访问应用

打开浏览器（推荐 Edge 或 Chrome），访问：

```
http://localhost:5173
```

你应该能看到 FamilyVault 的首页。

## 手机访问

### 方式一：同一局域网

1. 确保手机和电脑在同一 WiFi 下
2. 查看电脑的局域网 IP（如 192.168.1.100）
3. 手机浏览器访问：`http://192.168.1.100:5173`

### 方式二：内网穿透（推荐开发时使用）

使用 ngrok 或其他内网穿透工具：

```bash
# 安装 ngrok 后
ngrok http 5173
```

然后用生成的公网链接在手机上访问。

## 功能测试

### 1. 创建采访对象
- 点击"开始第一次采访"
- 输入采访对象信息（如"爸爸"、55岁、"湖北武汉"）

### 2. 开始采访
- 点击"开始录音"按钮
- AI 会自动生成第一个话题
- 模拟录音完成后，AI 会继续追问

### 3. 查看家族图谱
- 底部导航切换到"图谱"
- 目前显示空状态，需要采访后才会生成数据

## Docker 部署（非 root 运行）

镜像运行阶段已固定使用专用非 root 账户 `familyvault`（UID/GID `10001`）。`/app/data`、`/app/data/uploads`、`/app/data/media-archive` 必须属于该账户；容器启动时只做只读权限检查，进程 UID/GID 与预期不符返回 `FAMILYVAULT_IDENTITY_MISMATCH`，root 返回 `FAMILYVAULT_RUN_AS_ROOT`，目录权限不满足返回 `FAMILYVAULT_DATA_PERMISSION`，均明确失败、不会降级为 root，也不会自动递归 `chown`。控制跳过检查的 `FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1` 仅在同时设置 `FAMILYVAULT_MIGRATION_HELPER=1`、启动命令为 `node` 且参数不包含服务入口 `server/src/app` 时生效（`sh -c`、`node -e` 等包装同样被拒绝），不能用于绕过服务身份门禁。

镜像默认开启应用层数据门禁（`ENV FAMILYVAULT_ENFORCE_DATA_GATE=1`）：服务进程在监听端口前会再次执行同一套数据目录权限与进程身份校验，因此即使通过 `--entrypoint node --user 0:0` 绕过入口脚本直接启动服务，也会以 `FAMILYVAULT_RUN_AS_ROOT` / `FAMILYVAULT_IDENTITY_MISMATCH` / `FAMILYVAULT_DATA_PERMISSION` 拒绝启动。compose 同时启用 `no-new-privileges:true` 与 `cap_drop: ALL`，容器进程无法获取额外 capability 或通过 setuid 提权；不要在生产 compose 中覆盖这两项或开启 `privileged`、挂载 `docker.sock` 与宿主目录。

### 首次部署（新卷）

```bash
export JWT_SECRET=$(openssl rand -hex 32)
export MEDIA_SECRET=$(openssl rand -hex 32)
docker compose up -d --build
docker compose exec familyvault node -p "process.getuid()+':'+process.getgid()"   # 10001:10001
```

首次创建命名卷时，镜像内已把空数据目录属主设为 `10001:10001`（`0750`），因此无需手工授权。

### 已有 root-owned 数据卷迁移

旧卷必须先停止服务，再显式执行迁移；不要删除卷，也不要把 compose 的 `user` 改回 root。

```bash
docker compose down                    # 停止并保留卷，不使用 -v
docker volume create familyvault-backup
docker run --rm --user root \
  -e FAMILYVAULT_MIGRATION_HELPER=1 -e FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1 \
  -v familyvault-data:/app/data -v familyvault-backup:/backup \
  <image> node scripts/docker-volume-migrate.mjs \
  --data-dir /app/data --backup-dir /backup \
  --expected-uid 10001 --expected-gid 10001 --yes
docker compose up -d                    # 迁移成功后以非 root 重新启动
```

迁移脚本逐级以 `lstat`/`realpath` 校验数据与备份目录，拒绝符号链接、祖先符号链接、真实路径嵌套、不安全备份权限及与数据卷共享挂载点；随后复制全部文件到 `/backup/familyvault-volume-backup-*`，每个文件严格 fsync 并检查 close 结果、备份目录及新建子目录严格 fsync、`MANIFEST.json` 与 `BACKUP_VERIFIED.json` 以「临时文件写入 → fsync → 严格 close → 原子 rename → 父目录 fsync」提交，全部持久化完成后才逐项记录原 UID/GID/mode 并改权限。权限修改对每个普通文件 chown/chmod 后分别严格 fsync 并检查 close，对所有目录（含根目录）严格 fsync；全部元数据同步完成后才提交标记。迁移标记同样以完整写入 → fsync → 严格 close → 属主/权限 → 原子 rename → 父目录 fsync 提交；失败清理删除本次新建标记时 unlink 后严格 fsync 父目录，unlink 成功但父目录 fsync 失败按清理失败报告，绝不报告成功。任一步失败按清单逐项恢复并严格 fsync（含根目录），回滚同步/中断失败报告 `rollback-incomplete` 并保留独立备份与恢复步骤，不会删除原始数据。输出明确区分 `migration-success`、`migration-success-cleanup-failed`（如锁清理失败）、`migration-failed-rollback-success`、`migration-failed-cleanup-failed`、`migration-failed-rollback-incomplete`（附可执行人工恢复步骤）与 `migration-preflight-rejected`；`rollback.status` 明确区分 `rollback-complete`、`cleanup-failed`、`rollback-incomplete` 与 `not-needed`；残留不一致标记在下次运行会被识别为 `inconsistent` 并拒绝误判为已完成迁移，异常中断残留的陈旧锁（死 PID）允许安全重试。迁移完成后容器内应出现 `familyvault-volume-migrated.json` 标记；仅当输出 `verified.durableBackup=true` 与 `verified.durableMarker=true` 且备份含 `BACKUP_VERIFIED.json` 时，才视为可靠备份与成功迁移。

### 权限检查与失败回滚

```bash
# 只读检查（非 root 容器内执行）
docker compose exec familyvault node /app/scripts/docker-permission-check.mjs

# 权限不满足时启动会报 FAMILYVAULT_DATA_PERMISSION / FAMILYVAULT_IDENTITY_MISMATCH 并退出；此时按上面步骤显式迁移。
# 若迁移后异常，使用备份目录离线恢复（示例，需同时核对 MANIFEST.json 属主/权限与 SHA-256）：
docker run --rm --user root \
  -e FAMILYVAULT_MIGRATION_HELPER=1 -e FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK=1 \
  -v familyvault-data:/app/data -v familyvault-backup:/backup \
  <image> node -e "const fs=require('fs'),p=require('path');const b='/backup/familyvault-volume-backup-<时间戳>';for(const n of fs.readdirSync(b))if(!['MANIFEST.json','BACKUP_VERIFIED.json'].includes(n))fs.cpSync(p.join(b,n),p.join('/app/data',n),{recursive:true,force:true})"
```

不要使用 `docker compose down -v` 清理旧卷；迁移相关的备份卷也必须单独保留，直到确认数据库与媒体完整性通过。

### 迁移路径安全、备份隔离与竞争窗口（第三十二阶段）

- **备份卷隔离**：备份卷必须是与数据卷独立的挂载源（`docker volume create familyvault-backup`），不要使用同一卷内子目录或同一设备的嵌套 bind mount。迁移脚本在 Linux 容器内除校验 `realpath` 嵌套与 `dev/ino` 外，还解析 `/proc/self/mountinfo` 拒绝「同设备且挂载根嵌套/相同」的挂载；若两个挂载点来自同一设备且挂载根均显示为 `/`（取决于存储驱动），容器内无法区分，需在宿主机用 `findmnt`/`stat` 确认两卷独立，否则不要执行迁移。
- **原子所有权修改（POSIX）**：权限与回滚修改改为 `open(O_RDONLY|O_NOFOLLOW|O_DIRECTORY)` 获取 fd，`fstat` 校验 `dev/ino/类型` 与打开前 `lstat` 一致后再执行 `fchown`/`fchmod`/`fsync`/严格 `close`；符号链接、条目被替换或类型改变立即失败并按阶段回滚，不再「先 `lstat` 再按路径改权限」。迁移标记临时文件的属主/权限同样在已打开 fd 上完成。Windows NTFS 无 POSIX uid/mode 语义，回退为 `lstat` + 路径实现（仅用于测试与本地开发）。
- **迁移锁**：锁文件写入 PID、时间与随机 nonce，写入后 `fsync`、严格 `close` 并读回校验；接管陈旧锁时先将旧锁 `rename` 到唯一隔离名并比对内容，若期间已有其他进程创建新锁则归还原锁并拒绝执行，避免并发迁移双写。
- **仍无法消除的窗口**：① 同 UID 或共享同一卷写者仍可在迁移期间改写文件内容——迁移在所有权修改后会重新校验清单哈希，变化即中止提交成功标记并保留备份，但被改写内容不会自动还原，须从备份恢复；因此迁移前必须停止服务并确认无其他容器挂载该数据卷；② 迁移期间数据目录的祖先路径被替换仅能由部署权限边界与最小挂载范围缓解；③ 详见 RUNBOOK 第 25 节。

## 认证令牌、媒体链接与共享卷（第三十三阶段）

- **JWT**：登录签发令牌显式固定 `HS256`、7 天过期、`issuer=familyvault`、`audience=familyvault-api` 并携带会话 ID `sid`；服务端验签拒绝 HS384/HS512、`alg:none`、错误签名、过期、错误签发者/受众与缺失/非法 `sid`（均 401），验签通过后还会校验服务端会话未撤销、未过期且属于同一用户。客户端仍按 `Authorization: Bearer <token>` 或 `X-Auth-Token` 携带，响应结构不变。生产 `JWT_SECRET` 缺失或过弱拒绝启动；轮换后旧令牌立即失效。
- **会话撤销**：每次登录创建独立会话；退出登录撤销当前会话并持久化，旧令牌与旧媒体链接立即失效；会话与撤销记录随数据库快照持久化，服务重启后保持（写盘失败返回 503，不报告成功）。
- **媒体链接**：`/api/upload/:filename` 的签名 URL 绑定文件名、家庭、用户、会话与过期时间（默认 1 小时）；实际下载时仍依次校验签名、服务端会话、文件归属与当前家庭成员关系。未登录、篡改任一参数、跨家庭、退出登录/会话撤销后、切换家庭后旧链接均被拒绝（403/401/404），不是只在前端隐藏。媒体响应带 `Cache-Control: private, no-store`；备份/恢复接口需登录且属于当前家庭，备份目录异常返回 503。
- **单实例与共享卷**：应用使用单进程 `sql.js` 内存数据库，**仅支持单实例单写者**，不提供多副本写协调或重复写者自动检测。迁移必须在停止服务后执行，数据卷与备份卷必须为独立挂载源，不要把同一数据卷挂载到多个容器、其他调试容器或宿主机目录；迁移后哈希复核发现内容被并发修改时会中止提交成功标记、回滚属主并保留备份（被改内容需从备份恢复，若回滚后仍不一致会报告 `rollback-incomplete`）。并发启动的第二个迁移会被活动锁拒绝。详见 RUNBOOK 第 26 节。
- **依赖安全**：`axios` 已升级至 `1.23.0`（修复 `GHSA-26pv-57r2-4g6r`，当前 `npm audit` 全部范围 0 项）；7 项 `plist` High 仅存在于 Capacitor 构建/开发工具链，上游仍锁定 `plist ^3.x` 且修复版为 ESM 主版本，维持 `accepted` 记录，不进入服务端生产闭包与客户端运行时。可执行 `node scripts/dependency-security-gate.mjs` 复核（期望 `ok:true, errors:0, warnings:0`）。

## 常见问题

### Q: 前端页面打不开？
A: 检查后端是否启动成功，终端应显示 `🚀 FamilyVault Server running on http://localhost:3000`

### Q: AI 采访没有回复？
A: 检查 `.env` 文件中是否正确配置了 API Key。未配置时会使用模拟数据。

### Q: 启动时报错提示缺少 ADMIN_PASSWORD 或 INITIAL_INVITATION_CODE？
A: 说明数据库里还没有任何用户（首次部署）。请在 `server/.env` 或进程环境中显式设置强 `ADMIN_PASSWORD`（生产至少 16 位）与 6-64 位 `INITIAL_INVITATION_CODE` 后重启。服务端不会把密码/邀请码打印到日志，也不会随机生成默认凭证。若数据库已有用户，删掉这两个变量也能正常启动。

### Q: 手机无法访问？
A: 确保手机和电脑在同一网络，或者使用内网穿透工具。

### Q: 数据库文件在哪里？
A: 本地数据库存储在 `data/database.sqlite`，已被 `.gitignore` 忽略。

## 下一步

- 阅读 `README.md` 了解完整功能
- 查看 `docs/API.md` 了解后端接口
- 开始你的第一次家族采访！

---

**趁老人还能说，把家族故事永久保存下来。**
