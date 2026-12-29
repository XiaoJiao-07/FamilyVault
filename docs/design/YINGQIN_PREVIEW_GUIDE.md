# Yingqin 映亲 原型预览指南（R51）

> 适用：本地受控开发环境的产品原型评审（桌面端 + 手机端）
> 原型目录：`client/prototype/`（独立 Vite 入口，不进入正式路由/导航/生产构建）
> 启动脚本：`scripts/r50-prototype.mjs`（R50 沿用，端口与行为以脚本实际实现为准）
> 边界：仅本地与可信局域网预览，**不部署公网、不接生产数据库、不接入任何 AI 服务**。
> 品牌口径：Yingqin 映亲 / Yingqin AI；脚本与演示账号中残留的历史名 Kinvelin 为 R50 遗留，见 §7 说明。

## 1. 隔离方式

| 维度 | 正式客户端 | 原型预览 |
| --- | --- | --- |
| 入口 | `client/index.html` | `client/prototype/index.html` |
| Vite 配置 | `client/vite.config.js` | `client/prototype/vite.config.js` |
| 前端端口 | 正式配置决定 | **5273**（`strictPort`，监听 `0.0.0.0`） |
| 后端 | 正式服务（默认 3000） | 隔离实例 **`127.0.0.1:3100`**（仅本机回环） |
| 数据库 | `data/familyvault.sqlite` | `r50-demo/data/familyvault-r50.sqlite` |
| 演示数据 | — | `r50-demo/`（数据库、上传目录、媒体备份、密钥、种子状态，已 gitignore） |

原型复用正式认证与接口封装，登录、Cookie、CSRF、会话撤销、家庭隔离、相册权限均为真实后端行为，不是静态模拟；但数据全部落在隔离演示环境，不读写生产 `data/`、不修改 `.env`。

## 2. 前置条件

1. Node.js（仓库根 `package.json` 声明 `>=24.0.0`）。
2. 已在仓库根目录执行 `npm install`（需要根依赖 `vite` 等；缺失时脚本会明确报错提示先安装）。
3. 端口 `5273`（前端）与 `3100`（后端）未被占用；占用时改端口见 §6。

## 3. 本地启动（推荐一键）

在仓库根目录执行：

```bash
node scripts/r50-prototype.mjs
```

脚本依次完成：

1. 若演示数据未初始化，调用 `scripts/r50-demo-seed.mjs` 在 `r50-demo/` 生成隔离演示账号与照片（经真实 HTTP 接口创建）；已有数据则复用。
2. 启动隔离后端 `127.0.0.1:3100`。
3. 启动原型 Vite 开发服务器 `0.0.0.0:5273`，`/api` 代理到隔离后端。
4. 等待端口就绪后打印电脑端地址、手机端局域网地址、后端地址与演示账号摘要。

启动成功后：

- 电脑端：打开 `http://localhost:5273`
- 手机端：见 §4
- 后端 API：`http://127.0.0.1:3100`（仅本机，手机不直连后端，统一经前端代理）

重建演示数据（先停止当前预览）：

```bash
node scripts/r50-prototype.mjs --reseed
# 或只重建数据、不启动：
node scripts/r50-demo-seed.mjs --reseed
```

`--reseed` 会先备份旧演示环境再重建；账号不变，但家庭邀请码等种子值会变化，以终端摘要与 `r50-demo/seed-state.json` 为准。

## 4. 局域网手机访问

1. 手机与电脑连接**同一 Wi-Fi**（同一局域网）。
2. 用手机浏览器打开启动终端打印的局域网地址，形如 `http://<电脑局域网IP>:5273`（脚本自动列出本机 IPv4 地址；未检测到时手动查看本机 IP 后拼 `http://<本机IP>:5273`）。
3. 用 §5 的隔离测试账号登录；移动端界面为响应式布局，底部导航为首页/相册/AI/记忆/我的（AI 为规划项）。

打不开时排查：

- 电脑防火墙是否放行 Node 进程的入站连接（5273 端口）；
- 手机是否连了访客网络/隔离网络，或开了 VPN/代理；
- 电脑 IP 是否变化（重启/换网络后以终端重新打印的地址为准）；
- 前端进程是否还在运行（终端未被关闭、未按 Ctrl+C）。

**安全提醒**：前端监听 `0.0.0.0`，同一局域网内任何设备都能打开登录页，且演示账号口令是公开的种子值（见 §5）。因此只在可信局域网（家里/办公室自有网络）预览，**不要**在公共 Wi-Fi 下启动，不要做端口转发或内网穿透暴露到公网；评审结束立即按 §8 停止。

## 5. 隔离测试账号

演示账号由种子脚本经真实注册/登录接口创建，仅存在于 `r50-demo/` 隔离数据库，统一口令为种子脚本内写死的演示值 `Kinvelin2026`（历史名残留，见 §7；**绝不可**用于任何真实环境）：

| 账号 | 显示名 | 角色 | 家庭 | 用途 |
| --- | --- | --- | --- | --- |
| `linjianing` | 林嘉宁 | owner | 林家 | 主演示账号：创建/编辑/删除相册、设封面、查看成员 |
| `linwanqing` | 林晚晴 | member | 林家 | 成员视角 |
| `zhouyuan` | 周予安 | member | 林家 | 成员视角（成员页展示） |
| `chenjing` | 陈静 | owner | 陈家 | 跨家庭隔离验证：看不到林家任何相册 |

- 注册新演示账号时，登录页切到「注册」并填写预约注册邀请码 `KINVELIN-R50-DEMO`（种子脚本常量）。
- 家庭邀请码（切换/加入家庭时用）以终端摘要与 `r50-demo/seed-state.json` 为准，每次 `--reseed` 会变化，不要抄旧文档里的值。
- 登录限流：同一 IP + 用户名连续失败会被临时锁定；演示时用对口令，若被锁定等待窗口结束或 `--reseed` 重建。
- 演示照片为脚本程序化生成的图片经真实上传接口入库，封面、签名 URL、缩略图、回收站恢复均为真实链路；设计稿中的占位照片与示意数据不在此环境内（见 `MUSE_UI_SOURCE_AUDIT_R51.md` §6）。

## 6. 改端口

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `R50_WEB_PORT` | `5273` | 原型前端端口（`scripts/r50-prototype.mjs`） |
| `R50_API_PORT` | `3100` | 隔离后端端口（`scripts/r50-demo-seed.mjs`） |
| `R50_API_TARGET` | `http://127.0.0.1:3100` | Vite `/api` 代理目标（`client/prototype/vite.config.js`）；一键脚本内部会自动对齐 `R50_API_PORT`，手动分步启动时需自行保持一致 |

示例（bash）：

```bash
R50_API_PORT=3110 R50_WEB_PORT=5283 node scripts/r50-prototype.mjs
```

改端口后手机访问地址相应改为 `http://<电脑局域网IP>:5283`。

## 7. 历史名残留说明

启动脚本文件名（`r50-*`）、演示口令与注册邀请码中的 Kinvelin 字样为 R50 阶段遗留，与当前品牌 Yingqin 映亲不一致，但不影响功能。若后续清理改名，必须同步修改种子脚本、本文档与既有演示环境（改口令后旧 `r50-demo/` 数据需 `--reseed` 重建），避免文档与实际口令对不上。界面品牌、Logo 与文案以 Yingqin 映亲为准（见 `YINGQIN_COMPONENT_MAPPING.md` §5）。

## 8. 停止方式

- **推荐**：在运行 `node scripts/r50-prototype.mjs` 的终端按 **Ctrl+C**。脚本捕获 `SIGINT`/`SIGTERM`，同时结束 Vite 前端与隔离后端子进程，并保留 `r50-demo/` 演示数据；再次启动直接复用。
- 若终端被强制关闭导致端口仍被占用，手动结束占端口的进程后重试（先确认进程确实是本预览服务，避免误杀其他服务）：

```bash
# macOS / Linux：查看占用
lsof -i :5273 -i :3100
# 确认后结束对应 PID
kill <PID>
```

```powershell
# Windows PowerShell：查看并结束占用进程
$p = (Get-NetTCPConnection -LocalPort 5273 -State Listen).OwningProcess
Stop-Process -Id $p -Force
$p2 = (Get-NetTCPConnection -LocalPort 3100 -State Listen).OwningProcess
Stop-Process -Id $p2 -Force
```

- 停止即结束局域网暴露；不需要清理 `r50-demo/`，下次启动复用。需要干净初始状态时，停止后执行 `node scripts/r50-demo-seed.mjs --reseed`。

## 9. 评审走查建议（约 10 分钟）

1. 电脑端登录主演示账号，走首页 → 相册 → 相册详情 → 照片预览 → 上传一张照片 → 成员 → 图谱 → 胶囊 → 回收站 → 设置，浅/深主题各切换一次。
2. 手机端同账号登录，核对底部五项与记忆中心五项入口归属（一个功能一个家），AI/记忆地图/家庭档案应可辨识为规划/V1。
3. 切英文再走一遍首页与相册，检查术语与溢出。
4. 用 `chenjing` 登录验证跨家庭隔离（看不到林家相册）。
5. 对照 `YINGQIN_COMPONENT_MAPPING.md` §6 验收口径逐项打勾；规划项无假数据、无假开关。

## 10. 相关文档

- `MUSE_UI_SOURCE_AUDIT_R51.md` —— 设计源解析与素材授权风险。
- `YINGQIN_DESIGN_TOKENS.md` —— 设计令牌。
- `YINGQIN_COMPONENT_MAPPING.md` —— 页面—组件映射与状态标注。
- `PROTOTYPE_PREVIEW_GUIDE.md` —— R50 历史版（品牌名已过时，端口与脚本行为以本文与脚本实际实现为准）。
