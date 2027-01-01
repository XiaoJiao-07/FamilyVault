<div align="center">

# 🏛️ FamilyVault · 家史馆

### 开源家庭记忆操作系统

**用 AI 帮你留住家族故事、方言、菜谱和人生经验**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](https://opensource.org/licenses/MIT)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](http://makeapullrequest.com)
[![GitHub stars](https://img.shields.io/github/stars/XiaoJiao-07/FamilyVault.svg?style=social&label=Star)](https://github.com/XiaoJiao-07/FamilyVault)
[![GitHub forks](https://img.shields.io/github/forks/XiaoJiao-07/FamilyVault.svg?style=social&label=Fork)](https://github.com/XiaoJiao-07/FamilyVault)

[🚀 快速开始](#-快速开始) · [📖 功能介绍](#-核心功能) · [🛠️ 技术栈](#️-技术栈) · [🤝 贡献指南](#-贡献指南)

**趁老人还能说，把家族故事永久保存下来。**

</div>

---

## 📌 为什么做这个项目？

> 中国每年消失约 **10 万种**地方口述传统。老人去世后，家族故事、方言、习俗永远消失。

现有家谱软件只记名字和关系，不记"人"本身。**FamilyVault** 要把家族故事变成一个**可查询、可交互的知识图谱**，让记忆不再只是躺在相册里的老照片。

### 💡 核心洞察

- **情感刚需**：每个人都想留住家人的故事，但不知道从何问起
- **技术可行**：AI 语音识别 + 知识图谱 + 大语言模型已经成熟
- **市场空白**：GitHub 上没有开源的家族记忆知识图谱项目
- **传播潜力**：春节/重阳节回家给爸妈装上，天然裂变

---

## ✨ 核心功能

### 1. 🎙️ AI 采访员

**智能引导，让记录变得简单**

- 根据老人年龄、籍贯、经历，**自动生成采访话题**
- 支持语音录音 + 实时转文字
- 方言识别（粤语、闽南语、四川话等）
- 像聊天一样自然，不像采访那样生硬

**示例对话：**
```
AI: 爸，您小时候过年都吃什么？有没有什么特别的年菜？
老人: 那时候穷，能吃到肉就不错了。你奶奶做的红烧肉...
AI: 奶奶的红烧肉有什么秘诀吗？您还记得她怎么做的吗？
```

### 2. 🌳 家族知识图谱

**可查询的家族记忆网络**

- 从对话中自动提取人物、地点、时间、事件
- 构建可视化的家族关系网络
- 支持自然语言查询

**你可以问：**
- "大舅当年在哪里当兵？"
- "爷爷奶奶是怎么认识的？"
- "家里谁去过北京？"

### 3. 🗺️ 记忆地图

**家族迁徙轨迹可视化**

- 在地图上标注每个故事的发生地
- 可视化家族迁徙路线
- 按时间轴筛选不同年代的记忆

### 4. 💊 时光胶囊

**给未来的人录一段话**

- 录制语音/视频/文字消息
- 设定未来日期解锁（如 2050 年）
- 端到端加密，到时间自动推送

**使用场景：**
- 给未来的孙子录一段话
- 给结婚周年的伴侣留个惊喜
- 给 10 年后的自己写封信

### 5. 📜 传家宝模块

**保存家族的智慧和精神**

- 家传菜谱（奶奶的红烧肉做法）
- 祖传手艺（木工、编织、书法）
- 家训格言（家族精神传承）
- 支持图文 + 音频 + 视频多媒体

---

---

## 📊 当前状态（诚实版）

> 上面的「核心功能」是产品愿景。下表描述旧版 client 的能力，不代表新版 yingqin-app 已完成正式发布验收。
> 新版映亲 W19：真实录音、提纲采访、家庭发布和独立授权的原声转写整合中。ASR 默认关闭（需配置 YINGQIN_INTERVIEW_ASR_ENABLED=1 与 WHISPER_API_URL），候选文字需人工核对；尚未验证实际模型、方言、真机录音或全量发布门禁。未启用时保留原声及人工整理路径。详见 docs/ai-collaboration/W19_INTERVIEW_ASR_INTEGRATION.md。

| 能力 | 状态 | 说明 |
|------|------|------|
| 账号注册/登录 | ✅ 可用 | JWT + bcrypt，登录失败限流，防账号枚举 |
| 多家庭隔离 | ✅ 可用 | 注册自动创建独立家庭，数据按 family_id 隔离，互不可见 |
| 家庭协作 | ✅ 可用 | 邀请码拉家人进同一个家，数据按家庭共享 |
| 云端同步/备份 | ✅ 可用 | 一键云备份/恢复，换设备不丢，断网可离线 |
| 冲突保护 | ✅ 可用 | 家人同时编辑时按 id 合并，不互相覆盖 |
| AI 采访 | ✅ 可用 | 接入云端大模型（流式），像记者一样追问并记录口述史 |
| 语音转文字 | ⚠️ 依赖环境 | 需配置 Whisper API，浏览器内识别视设备而定 |
| 家族图谱 | ✅ 可用 | 成员与关系管理，夫妻并排卡片 + 波浪线家族树 |
| 家族年轮 | ✅ 可用 | 人生大事/记忆地点/传家宝/时光胶囊按年份汇总成时间轴 |
| 记忆地图 | ✅ 可用 | Leaflet 标点 + AI 一句话解析地点/年份/坐标 |
| 时光胶囊 | ✅ 可用 | 日历选解锁日期 + 首页到期提醒 |
| 传家宝 | ✅ 可用 | 记录老物件、菜谱、手艺的照片与故事 |
| 多端使用 | ✅ 可用 | PWA 可装桌面 + Android APK（Capacitor 套壳线上站点） |
| 端到端加密 | ❌ 未实现 | 见 ROADMAP |
| 方言识别 | ❌ 未实现 | 见 ROADMAP |

---

## 🛠️ 技术栈

| 模块 | 技术 | 说明 |
|------|------|------|
| **前端** | Vue 3 + Vant UI | 移动端组件库，触摸友好 |
| **后端** | Node.js + Express | 轻量 RESTful API |
| **数据库** | SQLite (sql.js) | 单文件本地库，无需配置 |
| **语音转文字** | Whisper (本地/API) | 开源模型，数据不出设备 |
| **AI 采访引导** | 豆包/通义千问 API | 根据背景生成话题 |
| **知识图谱** | D3.js / vis.js | 交互式家族关系网 |
| **记忆地图** | Leaflet.js + 高德地图 | 免费开源地图引擎 |
| **时光胶囊** | Node.js 定时任务 + 加密 | 到时间自动通知 |

### 架构特点

- ✅ **家庭共享**：数据按家庭存储，家人共同书写同一份家史（本地缓存 + 云端同步）
- ✅ **离线可用**：核心功能不依赖网络
- ✅ **模块化设计**：前后端分离，易于扩展
- ✅ **开源免费**：MIT 许可证，可商用

---

## 📱 在线体验 & 多端使用

**无需部署，扫码即可体验**（扫码后手机浏览器打开，点「添加到主屏幕」即可像 App 一样安装）：

> 访问链接（需携带分享码）：
> `https://familyvault.app.workbuddy.host/?sharecode=E62LSHXLJY`

三种使用方式：

| 方式 | 说明 | 适合 |
|------|------|------|
| **PWA（推荐）** | 手机浏览器打开上方链接 → 「添加到主屏幕」，全屏启动、有图标、离线可用 | 家人快速上手 |
| **Android APK** | 用 Capacitor 打包（`com.familyvault.app`），编译方法见 `docs/app-store/编译环境配置.md` | 上架应用市场 |
| **本地部署** | 见下方「快速开始」，Docker 一键部署 | 自建服务器 |

> **让家人/同学也一起用**：他们只需打开链接 → 点「注册」→ 填账号 + 邀请码，系统会自动为他们创建**独立的家庭空间**，数据与你完全隔离。

---

## 🚀 快速开始

### 环境要求

- Node.js >= 24.x（Node.js 24 为 Maintenance LTS，Node.js 26 为当前 Active LTS；Docker 镜像与 CI 主构建仍使用 Node.js 24，CI 运行时兼容矩阵同时验证 Node.js 24/26；Node.js 20 已停止支持）
- npm >= 10.x
- Git

### Docker 一键部署（推荐）

```bash
git clone https://github.com/XiaoJiao-07/FamilyVault.git
cd FamilyVault
export JWT_SECRET=$(openssl rand -hex 32)
export MEDIA_SECRET=$(openssl rand -hex 32)
# 首次部署（数据库还没有任何用户）必须显式提供以下两项凭证，缺失/过弱将拒绝启动：
export ADMIN_PASSWORD='<至少 16 位强密码，建议 openssl rand -base64 24 生成>'
export INITIAL_INVITATION_CODE='<6-64 位大写字母/数字/下划线/连字符，用于首个注册邀请码>'
docker compose up -d

# 首次启动只提示初始化完成，不会把管理员密码或初始邀请码写入日志；
# 请从密钥管理/受控环境变量中妥善保存上述凭证。
docker compose logs familyvault
```

访问 `http://localhost:3000`（生产模式，单端口同时提供前端与 API）。

> 首次初始化安全说明：数据库为空时必须配置 `ADMIN_PASSWORD`（生产至少 16 位且不得为弱/占位口令）与 `INITIAL_INVITATION_CODE`（6-64 位 `A-Z0-9_-`），服务端拒绝在缺少或弱凭证时启动，也不会把密码/邀请码输出到标准日志或错误日志。已有用户的数据库升级/重启不需要这两个变量。环境变量与首次部署流程见 [docs/RELEASE_OPERATIONS_RUNBOOK.md](docs/RELEASE_OPERATIONS_RUNBOOK.md) 第 1、2 节。

> **单实例部署限制（重要）**：当前数据库采用 `sql.js`（SQLite 整库载入内存 + 单写者原子落盘），**仅支持单实例/单容器运行**，禁止水平扩展：不要使用 `docker compose up --scale familyvault=N`（N>1）、Kubernetes `replicas > 1`、多主机共享数据卷或滚动更新期间新旧进程并发写同一数据目录。服务端不提供可靠的重复写入进程自动检测（启动仅输出单实例提示日志，不宣称检测能力），必须由部署编排保证同一 `database.sqlite` 只有一个写进程。数据库从 `.bak` 自动恢复后，服务端会在监听端口前强制撤销全部历史会话并要求重新登录（撤销落盘失败则拒绝启动）；恢复待撤销标记写入、恢复后撤销落盘及**标记清理（unlink + 父目录 fsync）**都要求**目录 fsync 成功**（POSIX 对目录 `fsync`；Windows 使用可写目录句柄 `fsync`/`FlushFileBuffers`），平台或文件系统不支持/失败时自动恢复 fail-closed 中止或撤销/标记清理失败拒绝启动（未监听端口），不降级为 best-effort；标记清理失败不回滚已落盘撤销，下次启动重新检查并处理残留标记。详见运行手册第 14、15、16 节。

> 正式发布前请按 [docs/RELEASE_OPERATIONS_RUNBOOK.md](docs/RELEASE_OPERATIONS_RUNBOOK.md) 执行环境变量配置、数据库迁移、媒体备份/恢复、密钥轮换、回滚与灾难恢复演练。
> 可重复的隔离 Staging 部署与验收：`node scripts/staging-acceptance.mjs`（生命周期：`node scripts/staging.mjs init|start|health|stop|status|clean`）。
> 跨版本 Schema 升级验收（旧版本数据库 fixture → 当前 Schema v3）：`node scripts/upgrade-acceptance.mjs`（或 `npm run upgrade:acceptance`）；Schema 版本与兼容/回滚边界见运行手册第 3 节。
> Docker 真实部署验收（镜像构建、Compose 配置、缺密钥失败、注册/登录/家庭数据、媒体上传与备份、容器重建后数据/媒体持久化、唯一 project 清理）：`npm run docker:acceptance`（需要 Docker 与 Docker Compose v2，CI 的 `docker-deploy-acceptance` Job 会实际执行）；容器内 `database.sqlite`、`uploads/`、`media-archive/` 统一由命名卷 `familyvault-data` 挂载到 `/app/data`，缺少 `JWT_SECRET`/`MEDIA_SECRET` 时 `docker compose up` 直接失败。

### 本地开发

### 安装步骤

```bash
# 1. 克隆项目
git clone https://github.com/XiaoJiao-07/FamilyVault.git
cd FamilyVault

# 2. 安装依赖
npm install

# 3. 配置环境变量
cd server
cp .env.example .env
# 编辑 .env：填入 ADMIN_PASSWORD 与 INITIAL_INVITATION_CODE（首次初始化必填），
# API Key 可选；详见 docs/QUICKSTART.md 与 docs/RELEASE_OPERATIONS_RUNBOOK.md

# 4. 启动开发环境（前后端同时启动）
cd ..
npm run dev
```

访问 `http://localhost:5173` 查看前端页面。

### 单独启动

```bash
# 只启动后端
npm run dev:server

# 只启动前端
npm run dev:client
```

### 手机访问

**方式一：同一局域网**
1. 确保手机和电脑在同一 WiFi 下
2. 查看电脑的局域网 IP（如 192.168.1.100）
3. 手机浏览器访问：`http://192.168.1.100:5173`

**方式二：内网穿透（推荐开发时使用）**
```bash
# 使用 ngrok
ngrok http 5173
# 用生成的公网链接在手机上访问
```

---

## 📁 项目结构

```
FamilyVault/
├── client/                    # 前端 Vue 3 应用（Vite 8 / PWA / Capacitor 9）
│   ├── src/
│   │   ├── components/        # 可复用组件
│   │   ├── pages/             # 15 个页面（HomePage / InterviewPage / GraphPage / MapPage / CapsulePage / HeirloomPage 等）
│   │   ├── services/          # API 调用封装
│   │   ├── utils/             # 工具函数（认证传输、会话同步、家庭切换、媒体、录制等）
│   │   ├── router/            # 路由配置
│   │   ├── App.vue            # 主组件
│   │   └── main.js            # 入口文件
│   ├── android/               # Capacitor 9 Android 工程（minSdk 26 / compileSdk 37 / JDK 21 / Gradle 9.8.2）
│   ├── ios/                   # Capacitor 9 iOS 工程（deploymentTarget 16.0；iOS 16 与真机未验证）
│   ├── public/                # 静态资源与 manifest / sw-polyfill
│   ├── capacitor.config.ts    # Capacitor 生产加载远程 HTTPS server.url
│   ├── index.html
│   ├── package.json
│   └── vite.config.js
│
├── server/                    # 后端 Node.js 应用（Express / sql.js 单实例）
│   ├── src/
│   │   ├── routes/            # API 路由（auth / family / data / upload / interview / graph / capsule / geo）
│   │   ├── config/            # 配置与门禁（env / authTransport / httpPolicy）
│   │   ├── services/          # 业务逻辑
│   │   ├── models/            # 数据模型（database.js / schema.js）
│   │   ├── middleware/        # 中间件
│   │   ├── utils/             # 工具函数（单实例锁、持久化、路径安全）
│   │   ├── scripts/           # 维护脚本（如历史媒体哈希回填）
│   │   └── app.js             # Express 入口
│   ├── tests/                 # 服务端自动化测试
│   ├── package.json
│   └── .env.example
│
├── e2e/                       # 真实浏览器 / 跨平台 E2E 与 TLS 测试夹具
├── scripts/                   # 发布、验收、Staging、迁移回滚、依赖门禁脚本
├── tests/                     # 根目录契约与安全边界测试
├── docs/                      # 项目文档
│   ├── QUICKSTART.md          # 快速开始指南
│   ├── RELEASE_OPERATIONS_RUNBOOK.md  # 发布运行手册
│   ├── release/               # R48 发布准备、RC 说明与兼容性/已知问题清单
│   ├── app-store/             # 上架材料、编译环境配置、隐私政策
│   ├── security/              # 历史与最终安全审计报告
│   └── ai-collaboration/      # 阶段验收记录
│
├── data/                      # 本地数据存储（gitignore）
│   ├── database.sqlite
│   ├── uploads/               # 媒体源文件（上传目录）
│   └── media-archive/         # 媒体不可变备份（<familyId>/<sha256>/<filename>）
│
├── Dockerfile / docker-compose.yml  # 非 root 单实例生产容器
├── package.json               # 根配置（workspaces）
├── .gitignore
├── LICENSE
└── README.md
```

---

## 📊 数据库设计

### 核心表结构

| 表名 | 说明 | 关键字段 |
|------|------|----------|
| `interviewees` | 采访对象 | name, age, hometown, relationship |
| `interview_sessions` | 采访会话 | interviewee_id, status, started_at |
| `messages` | 对话消息 | session_id, role, text, audio_url |
| `family_members` | 家族成员 | name, gender, birth_year, bio |
| `family_relationships` | 家族关系 | from_member_id, to_member_id, relationship_type |
| `memory_locations` | 记忆地点 | name, latitude, longitude, year |
| `time_capsules` | 时光胶囊 | from_person, to_person, unlock_date |
| `heirlooms` | 传家宝 | title, category, content, author_id |

详细 ER 图见 [docs/DATABASE.md](docs/DATABASE.md)

---

## 🔧 配置说明

### 环境变量

复制 `server/.env.example` 为 `server/.env`，配置以下参数：

```env
# AI 服务（二选一或都配）
DOUBAO_API_KEY=你的豆包API密钥
DOUBAO_MODEL=你的模型名称

QWEN_API_KEY=你的通义千问API密钥
QWEN_MODEL=qwen-turbo

# Whisper 语音转文字（可选）
WHISPER_API_URL=http://localhost:8080/inference

# 数据库
DATABASE_PATH=../data/database.sqlite

# JWT 与媒体签名密钥（生产必填强随机值，例如 openssl rand -hex 32；两者不得相同）
JWT_SECRET=replace_with_openssl_rand_hex_32
MEDIA_SECRET=replace_with_openssl_rand_hex_32

# 媒体上传与二进制备份目录（可选，默认 data/uploads 与 data/media-archive）
UPLOAD_DIR=../data/uploads
MEDIA_BACKUP_DIR=../data/media-archive

# 媒体链接公网基地址与代理 Host 白名单（可选；生产使用外部 ASR 转写时推荐显式配置 PUBLIC_BASE_URL）
# PUBLIC_BASE_URL=https://vault.example.com
# ALLOWED_HOSTS=vault.example.com
```

> 说明：媒体访问链接与会话绑定（不含 JWT），退出登录、会话过期/撤销或成员被移除后旧链接立即失效；反向代理部署请按 `docs/RELEASE_OPERATIONS_RUNBOOK.md` 第 13 节配置 `PUBLIC_BASE_URL` / `ALLOWED_HOSTS` 与 `TRUST_PROXY`。

### 如何获取 API Key

- **豆包 API**：https://console.volcengine.com/ark/
- **通义千问 API**：https://dashscope.console.aliyun.com/
- **Whisper**：可本地部署或使用 OpenAI API

未配置 API 时，系统会使用模拟数据，功能可正常体验。

---

## 📖 API 文档

### 采访模块

```bash
# 获取所有采访对象
GET /api/interview/interviewees

# 创建采访对象
POST /api/interview/interviewees
{
  "name": "爸爸",
  "age": 55,
  "hometown": "湖北武汉",
  "relationship": "父亲"
}

# 开始采访会话
POST /api/interview/sessions/start
{
  "intervieweeId": 1
}

# 发送消息
POST /api/interview/sessions/:sessionId/messages
{
  "text": "用户说的话",
  "audioUrl": "/uploads/xxx.mp3"
}
```

完整 API 文档见 [docs/API.md](docs/API.md)

---

## 🗺️ 开发路线图

### Phase 1: 最小闭环 ✅（第 1 周）
- [x] 基础页面框架（Vue 3 + Vant UI）
- [x] 采访对话界面
- [x] 后端 API 基础架构
- [x] SQLite 数据库设计
- [ ] 录音功能（调用设备麦克风）
- [ ] Whisper 语音转文字集成

### Phase 2: AI 采访员（第 2-3 周）
- [ ] 话题引导生成（根据老人背景）
- [ ] 实体提取（人物/地点/事件/时间）
- [ ] 豆包/通义千问 API 集成
- [ ] 对话历史管理

### Phase 3: 知识图谱（第 4 周）
- [ ] 家族关系建模
- [ ] D3.js 可视化
- [ ] 自然语言查询

### Phase 4: 记忆地图 + 时光胶囊（第 5 周）
- [ ] Leaflet.js 地图集成
- [ ] 记忆地点标注
- [ ] 迁徙路线可视化
- [ ] 时光胶囊定时任务

### Phase 5: 打磨发布（第 6 周）
- [ ] UI 优化
- [ ] 性能优化
- [ ] 文档完善
- [ ] Demo 视频
- [ ] GitHub 正式发布

---

## 🤝 贡献指南

欢迎提交 Issue 和 Pull Request！

### 如何贡献

1. Fork 本仓库
2. 创建特性分支 (`git checkout -b feature/AmazingFeature`)
3. 提交更改 (`git commit -m 'Add some AmazingFeature'`)
4. 推送到分支 (`git push origin feature/AmazingFeature`)
5. 开启 Pull Request

### 贡献方向

- 💻 **代码开发**：前端页面、后端 API、数据库优化
- 🎨 **UI/UX 设计**：界面美化、交互优化
- 📝 **文档完善**：README、API 文档、教程
- 🧪 **测试反馈**：功能测试、Bug 报告
- 🌍 **国际化**：多语言支持
- 🗣️ **方言支持**：方言语音识别模型训练

### 行为准则

- 尊重每一位贡献者
- 接受建设性批评
- 关注社区最佳实践
- 保持包容和友好的氛围

---

## ❓ 常见问题

### Q: 前端页面打不开？
A: 检查后端是否启动成功，终端应显示 `🚀 FamilyVault Server running on http://localhost:3000`

### Q: AI 采访没有回复？
A: 检查 `.env` 文件中是否正确配置了 API Key。未配置时会使用模拟数据。

### Q: 手机无法访问？
A: 确保手机和电脑在同一网络，或者使用内网穿透工具（如 ngrok）。

### Q: 数据库文件在哪里？
A: 本地数据库存储在 `data/database.sqlite`，已被 `.gitignore` 忽略。

### Q: 如何备份数据？
A: 定期复制 `data/` 目录即可。未来版本会支持导出功能。

### Q: 支持哪些方言？
A: 目前普通话识别最准确。方言支持需要额外训练模型，正在开发中。

---

## 📄 许可证

本项目采用 [MIT 许可证](LICENSE) 开源。

---

## 🙏 致谢

- [Vue.js](https://vuejs.org/) - 渐进式 JavaScript 框架
- [Vant](https://vant-ui.github.io/vant/) - 轻量、可靠的移动端组件库
- [Whisper](https://github.com/openai/whisper) - OpenAI 开源语音识别模型
- [D3.js](https://d3js.org/) - 数据可视化库
- [Leaflet](https://leafletjs.com/) - 开源地图库

---

## 📮 联系方式

- 项目作者：[XiaoJiao-07](https://github.com/XiaoJiao-07)
- 问题反馈：[GitHub Issues](https://github.com/XiaoJiao-07/FamilyVault/issues)

---

<div align="center">

**如果这个项目对你有帮助，请给一个 ⭐️ Star 支持！**

**趁老人还能说，把家族故事永久保存下来。**

</div>

