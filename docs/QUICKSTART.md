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
