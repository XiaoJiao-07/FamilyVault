# Kinvelin 原型预览指南（R50）

> 适用：本地受控开发环境的产品原型评审（桌面端 + 手机端）
> 原型目录：`client/prototype/`（独立 Vite 入口，不进入正式路由 / 导航 / 生产构建）
> 演示环境：`r50-demo/`（隔离数据库、上传目录、密钥与种子状态，已加入 `.gitignore`）
> 边界：仅本地回环与局域网预览，**不部署公网、不接生产数据库、不接入任何 AI 服务**

---

## 1. 原型是怎么被隔离出来的

| 维度 | 正式客户端 | Kinvelin 原型 |
| --- | --- | --- |
| 入口 | `client/index.html` | `client/prototype/index.html` |
| Vite 配置 | `client/vite.config.js` | `client/prototype/vite.config.js` |
| 输出目录 | `client/dist` | `client/dist-prototype` |
| 开发端口 | 由正式 `client` 配置 | `5273`（`strictPort`） |
| 后端 | `npm run dev:server`（默认 3000） | 隔离实例，`127.0.0.1:3100` |
| 数据库 | `data/familyvault.sqlite` | `r50-demo/data/familyvault-r50.sqlite` |
| 路由 / 导航 | `client/src/router/index.js` | `client/prototype/router.js`（独立） |

- 原型**直接复用**正式认证与接口封装（`client/src/utils/api.js`、`client/src/services/albums.js`），因此登录、Cookie、CSRF、会话撤销、家庭隔离、相册权限等全部是真实后端行为，不是静态模拟。
- `client/src/router/index.js`、`client/vite.config.js` 不含任何 `prototype` 引用；`tests/r50-prototype-static.test.mjs` 会对「原型不进入正式入口与构建」做自动化断言。
- 演示环境在独立目录下运行独立后端子进程，**不读写 `data/`、不修改 `.env`**，也不改动既有数据库表结构。

---

## 2. 前置条件

1. Node.js（仓库根 `package.json` 声明 `>=24.0.0`；本次开发与验证环境为 Node v22.23.4，可正常运行）。
2. 已在仓库根目录执行过 `npm install`（需要根依赖 `vite`、`concurrently`、`playwright` 等）。
3. 后端运行时依赖由 `server/` 工作区提供，无需额外安装数据库。
4. 端口 `3100`（后端）与 `5273`（前端）未被占用。占用时可改端口（见 §6）。

---

## 3. 一键启动（推荐）

在仓库根目录执行：

```bash
node scripts/r50-prototype.mjs
```

脚本会依次完成：

1. 若 `r50-demo/seed-state.json` 与演示数据库不存在，先调用 `scripts/r50-demo-seed.mjs` 初始化演示数据（全部通过真实 HTTP 接口创建账号、家庭、相册与照片）；
2. 启动隔离后端（`127.0.0.1:3100`）；
3. 启动原型 Vite 开发服务器（`0.0.0.0:5273`，`/api` 代理到隔离后端）；
4. 等待端口就绪后打印电脑端地址、手机端局域网地址、后端地址与演示账号摘要。

启动成功后的终端输出大致如下（局域网地址以本机实际网卡为准）：

```text
============================================================
Kinvelin 原型已启动（仅本地受控开发环境）
============================================================
电脑端：      http://localhost:5273
手机端（同一局域网，用手机浏览器打开）：
              http://172.30.12.204:5273
              http://198.18.0.1:5273
后端 API：    http://127.0.0.1:3100（仅本机回环）
演示数据：    r50-demo/
...
停止服务：    在本终端按 Ctrl+C（会同时停止前端与后端）
重建演示数据：node scripts/r50-demo-seed.mjs --reseed（先停止当前预览）
============================================================
```

### 需要重建演示数据时

```bash
node scripts/r50-prototype.mjs --reseed
```

- `--reseed` 会先把旧的 `r50-demo/` 改名为 `r50-demo-backup-<时间戳>` 备份，再重新生成演示数据（**不删除旧数据**）。
- 也可以单独执行 `node scripts/r50-demo-seed.mjs --reseed`（只重建数据、不启动服务），之后再 `node scripts/r50-prototype.mjs`。
- 每次纯 `--reseed` 之后邀请码会重新生成，请以终端输出或 `r50-demo/seed-state.json` 为准。
- 清理历史备份：`r50-demo-backup-*` 已列入 `.gitignore`，可自行删除，不会影响仓库。

---

## 4. 手动分步启动（排查问题用）

若一键脚本的聚合输出不便排查，可拆成两步（两个终端）：

```bash
# 终端 A：准备演示数据（已存在则复用）并启动隔离后端
node scripts/r50-demo-seed.mjs
node scripts/r50-prototype.mjs
```

> 说明：仓库没有单独的“只起后端”脚本；如需拆开，可在终端 A 仅执行 `node scripts/r50-demo-seed.mjs` 生成数据后，再在终端 B 用下面的命令起前端，后端由 `r50-demo-seed.mjs` 的 `startDemoBackend` 导出能力驱动（推荐直接用一键脚本，避免进程过早退出）。

只单独起原型前端（要求隔离后端已在 `3100` 运行）：

```bash
node node_modules/vite/bin/vite.js \
  --config client/prototype/vite.config.js \
  --host 0.0.0.0 --port 5273 --strictPort
```

只构建原型静态产物（不进入正式构建）：

```bash
node node_modules/vite/bin/vite.js build --config client/prototype/vite.config.js
# 产物输出到 client/dist-prototype/（已 .gitignore）
```

---

## 5. 访问地址

| 场景 | 地址 | 说明 |
| --- | --- | --- |
| 电脑端（推荐） | `http://localhost:5273` | Vite 开发服务器，热更新 |
| 电脑端（回环） | `http://127.0.0.1:5273` | E2E 脚本默认使用该地址 |
| 手机端（同一 Wi-Fi） | `http://<本机局域网 IP>:5273` | 本机当前为 `http://172.30.12.204:5273`、`http://198.18.0.1:5273`（以启动输出为准） |
| 隔离后端 API | `http://127.0.0.1:3100` | 仅回环监听，不对外暴露 |

手机端访问要点：

- 手机与电脑必须处于**同一局域网**；部分公司/校园 Wi-Fi 开启了客户端隔离，会导致手机无法访问电脑，建议改用手机热点让电脑连入。
- Windows 防火墙首次弹窗需允许 Node.js 在专用/公用网络通信；未弹窗时可手动放行。
- 手机端界面按 `<= 1023px` 宽度切换为移动形态，直接用手机浏览器打开即可，无需安装 App。
- 横竖屏切换与安全区域适配已实现，可在手机浏览器地址栏收起/展开状态下观察底部导航。

---

## 6. 环境变量

| 变量 | 默认值 | 作用 | 使用位置 |
| --- | --- | --- | --- |
| `R50_API_PORT` | `3100` | 隔离后端监听端口 | `scripts/r50-demo-seed.mjs` |
| `R50_WEB_PORT` | `5273` | 原型前端监听端口 | `scripts/r50-prototype.mjs` |
| `R50_API_TARGET` | `http://127.0.0.1:3100` | Vite `/api` 代理目标 | `client/prototype/vite.config.js` |
| `R50_BASE` | `http://127.0.0.1:5273` | E2E 访问的前端地址 | `scripts/r50-e2e.mjs` |
| `R50_CHROME` | 内置候选路径 | 指定 Playwright 使用的 Chromium 可执行文件 | `scripts/r50-e2e.mjs` |

改端口示例（PowerShell）：

```powershell
$env:R50_API_PORT = "3110"; $env:R50_WEB_PORT = "5283"
node scripts/r50-prototype.mjs
```

改端口时 Vite 代理仍指向默认 `3100`，需同时设置 `R50_API_TARGET=http://127.0.0.1:3110`（一键脚本内部已把 `R50_API_TARGET` 设为 `DEMO_API_BASE`，跟随 `R50_API_PORT` 自动对齐）。

---

## 7. 演示账号与家庭邀请码

演示账号由 `scripts/r50-demo-seed.mjs` 通过真实注册/登录接口创建，密码统一为 `Kinvelin2026`：

| 账号 | 显示名 | 角色 | 家庭 | 用途 |
| --- | --- | --- | --- | --- |
| `linjianing` | 林嘉宁 | owner | 林家 | 主演示账号：创建/编辑/删除相册、设封面、查看成员 |
| `linwanqing` | 林晚晴 | member | 林家 | 成员视角：仅能移除自己上传的照片 |
| `zhouyuan` | 周予安 | member | 林家 | 成员视角（同家庭成员页展示） |
| `chenjing` | 陈静 | owner | 陈家 | 跨家庭隔离验证：看不到林家任何相册 |

- 预约注册用总邀请码：`KINVELIN-R50-DEMO`（在登录页切换到「注册」时填写）。
- 家庭邀请码（切换家庭 / 加入家庭时使用，以 `r50-demo/seed-state.json` 为准确值，每次 `--reseed` 会变化）：
  - 林家：`5P42N7ZQ`
  - 陈家：`DH6KUJDP`
- 演示相册（林家）：`2024 年夏天的海边`（6 张）、`奶奶的厨房`（4 张）、`春节团圆 · 2025`（4 张）、`老屋与新家`（3 张），回收站预置 1 个已删除相册（`2023 秋日登高`，2 张）与 1 张被移出照片。

> 账号、邀请码、相册 ID 等完整信息以终端摘要与 `r50-demo/seed-state.json` 为准；若已执行 `--reseed`，请以新文件内容为准。

---

## 8. 演示数据与重建机制

- 数据位置：`r50-demo/`
  - `data/familyvault-r50.sqlite` 隔离数据库
  - `uploads/` 演示照片本体
  - `media-backup/` 媒体备份
  - `logs/` 后端日志
  - `demo-secrets.json` 演示密钥（JWT/签名等，首次生成后持久化，保证重启后登录态与图片签名一致）
  - `seed-state.json` 种子状态（账号、邀请码、相册 ID 等）
- 照片不是占位图：脚本用 `zlib` 程序化绘制 7 种主题的真实 PNG（带 CRC32 校验），再通过 `/api/upload/image` 真实上传，因此相册封面、签名 URL、缩略图、回收站恢复等链路均为真实行为。
- 已有演示数据时再次启动会**复用**，不会重复创建账号或相册（除非使用了 `--reseed`）。
- 登录限流：同一 IP + 用户名 10 分钟内连续失败 5 次会被临时锁定，演示时请使用正确密码 `Kinvelin2026`；若被锁定，等待窗口结束或 `--reseed` 换新账号。

---

## 9. 停止预览服务

- **推荐**：在运行 `node scripts/r50-prototype.mjs` 的终端按 `Ctrl+C`。脚本会捕获 `SIGINT`/`SIGTERM`，同时结束 Vite 与隔离后端子进程，并保留 `r50-demo/` 数据。
- 若终端被强制关闭导致端口仍被占用，可手动结束占端口的进程（PowerShell）：

```powershell
$p = (Get-NetTCPConnection -LocalPort 5273 -State Listen).OwningProcess
Stop-Process -Id $p -Force
$p2 = (Get-NetTCPConnection -LocalPort 3100 -State Listen).OwningProcess
Stop-Process -Id $p2 -Force
```

- 停止后再启动会直接复用 `r50-demo/` 中的演示数据（账号与登录态仍有效）。

---

## 10. 联调与截图复现

前置：预览服务已启动（§3）。

```bash
node scripts/r50-e2e.mjs
```

- 覆盖：任务书「共享相册业务联调 16 项」+ 安全与家庭隔离回归 + 国际化 + 响应式 + 手机端 8 张截图 + 移动端操作录屏，共 **43 项断言**。
- 产物：
  - `docs/design/screenshots/r50/*.png`：桌面 10 张、手机 8 张、英文与多尺寸适配 11 张，共 29 张
  - `docs/design/screenshots/r50/kinvelin-r50-mobile-flow.webm`：手机端实际操作录屏（30 秒左右，包含登录、浏览相册、预览、上传、切换页面）
  - `r50-evidence/r50-e2e-result.json`：逐项结果（`total / passed / failed` 与每项 `detail`）
  - `r50-evidence/e2e-run.log`：完整运行日志
- 录屏依赖 Playwright 的 ffmpeg：如首次运行录屏缺失，先执行 `npx playwright install ffmpeg`（本机已完成安装）。
- Chromium：默认使用本机 `chromium_headless_shell-1243`，可用 `R50_CHROME` 指定其它可执行文件。
- 说明：联调脚本会在演示环境里真实创建/修改/删除数据（例如新建一个 `2026 冬日散步 <随机数>` 相册）。若想回到干净初始状态，停止服务后执行 `node scripts/r50-demo-seed.mjs --reseed`。

---

## 11. 常见问题排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `前端服务启动超时（端口 5273）` | 5273 已被占用或 Vite 启动失败 | 结束占端口进程，或 `R50_WEB_PORT=5283` 启动 |
| 页面提示网络错误 / 接口 502 | 隔离后端未启动或端口不一致 | 直接使用一键脚本（会同时拉起后端），检查 `R50_API_PORT` 与 `R50_API_TARGET` 是否一致 |
| 手机打不开局域网地址 | 不在同一 Wi-Fi、Wi-Fi 客户端隔离、防火墙拦截 | 换热点、临时关闭客户端隔离、放行 Node 端口 |
| 英文界面里出现中文报错 | 服务端错误消息为中文，原型英文环境下会回退为通用英文提示 | 已知限制，见 `docs/design/INTERNATIONALIZATION_R50.md` |
| 登录提示尝试次数过多 | 触发登录限流 | 等待 10 分钟或 `--reseed` 后用新账号 |
| 中文文件名上传后显示为本地化正常名称 | 已修复 multipart 文件名按 UTF-8 解码（`defParamCharset: 'utf8'`） | 若仍异常，确认重启过后端进程 |
| 图片显示为占位/403 | 签名过期，原型会自动重取一次签名 | 无需处理；若仍失败，右键刷新或重新进入页面 |
| 上传后相册列表没有立刻出现照片 | 上传完成后需等关联完成 | 正常流程会自动回填并刷新；异常可下拉刷新（手机）或重新进入相册 |

---

## 12. 安全与数据边界说明

- 原型**只**在 `r50-demo/` 内写数据；不会读写仓库根 `data/`，不会改动 `.env`，不会触碰正式数据库结构。
- 原型本地存储仅允许 `kinvelin_lang` 一个键；家庭、相册、照片列表等数据只保存在内存中，退出登录 / 切换家庭 / 会话失效时会立即清空（`resetWorkspace()`）。
- 页面与接口均不暴露服务端物理路径、存储文件名或签名密钥；图片统一通过短时效签名 URL 加载。
- 原型不提供任何 AI 功能入口，侧边栏/移动端的 AI 相关位置均为「规划中」标注（`aria-disabled`），不出现可点击的假功能。
- 预览服务不绑定公网域名、不做反向代理、不提供账号导入导出，仅用于本地评审。

---

## 13. 评审走查建议路径（约 10 分钟）

1. 桌面端 `http://localhost:5273` → 登录页（`desktop-01`）→ 用 `linjianing / Kinvelin2026` 登录。
2. 首页（`desktop-02`）：问候语、家庭名、快捷操作、大图、最近上传、近期共享相册、成员与重要日期。
3. 家庭相册（`desktop-03`）→ 进入 `2024 年夏天的海边`（`desktop-04`）→ 点照片看全屏预览（`desktop-05`，方向键切换、滚轮缩放、右侧详情按需展开）。
4. 在相册详情触发批量上传（`desktop-06`），观察进度、单张成功/失败与重试。
5. 侧边栏依次查看家庭成员（`desktop-07`）、家族图谱（`desktop-08`）、时光胶囊（`desktop-09`）、家庭档案、回收站、设置（`desktop-10`）。
6. 用 `linwanqing` 登录，验证成员视角（无管理按钮、只能移除自己贡献的照片）。
7. 手机端用同一局域网地址打开，走四项底部导航（首页 / 相册 / 记忆 / 我的），体验下拉刷新、长按多选、双指缩放、底部操作面板与批量上传。
8. 切换语言到 English，检查导航术语与布局无溢出；再切回简体中文。
