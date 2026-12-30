# V0.1 内部体验环境（M07 更新：统一框架 + 隔离启动脚本，只准备不部署）

## 目标
隔离环境体验正式客户端新界面完整闭环：登录 → 新首页（真实家庭封面/成员/
最近上传/共享相册/往年今日/情境快捷）→ 统一导航进入相册与全部既有功能
（AI 采访/故事/图谱/记忆地图/胶囊/年轮/传家宝/档案/成员管理）→ 回收站。
不接触生产数据，不对外发布，不部署。

## 一键隔离启动（跨平台，推荐）
仓库根执行（Windows/macOS/Linux 一致，需 Node ≥24 且已 `npm ci`）：

```bash
node scripts/v01-experience.mjs                 # 默认后端 3100 / 前端 5274
node scripts/v01-experience.mjs --api-port 3101 --web-port 5275 --data-dir <隔离目录>
```

- 数据/媒体/备份全部落在 `<data-dir>`（默认仓库根 `.v01-experience/`，已 gitignore）；
  脚本拒绝指向生产默认 `data/` 目录，防误碰生产数据。
- `JWT_SECRET`/`MEDIA_SECRET` 未提供时生成进程内随机强密钥（不落盘、不打印、
  不复用生产密钥）；重启后旧 token 失效属预期。
- 前端以 `VITE_YINGQIN_UI=1`（DEV）启动并代理 `/api` 到隔离后端
  （`VITE_API_TARGET`）；打开 `http://127.0.0.1:5274/` 登录后即新首页+统一框架，
  无需手动输入相册路由。Ctrl+C 同时停止前后端。

## 手动启动（等价）
- 后端：独立 `PORT`（如 3100）+ 隔离 `DATABASE_PATH`/`UPLOAD_DIR`/
  `MEDIA_BACKUP_DIR` + 随机强 `JWT_SECRET`/`MEDIA_SECRET` 启动 `server/src/app.js`。
- 前端开发：`VITE_YINGQIN_UI=1 VITE_API_TARGET=http://127.0.0.1:3100 npm run dev --workspace=client`。
- 前端验收构建：`VITE_YINGQIN_UI=1 VITE_YINGQIN_UI_ACCEPTANCE=1 npm run build --workspace=client`，
  产物由隔离后端或独立静态服务托管；开关关闭的默认构建即旧版，行为不变。

## 数据与媒体隔离
- 数据库、媒体、备份使用体验专属目录，与生产物理分离；启动前确认脚本打印的隔离路径。
- 不导入生产备份、不复制生产媒体；测试照片只用自有/授权素材。

## 测试账号
- 新建体验专用账号与家庭（owner）+ 一个普通成员账号，验证角色权限差异
  （成员不可恢复他人相册、仅可移除自己贡献照片）与成员管理入口（`/about`）。
- 账号密码只存体验环境密钥管理，不写入仓库/文档。

## 环境变量清单
| 变量 | 说明 |
|---|---|
| `PORT` | 后端隔离端口（脚本默认 3100） |
| `DATABASE_PATH` / `UPLOAD_DIR` / `MEDIA_BACKUP_DIR` | 隔离目录内路径（脚本自动设置） |
| `JWT_SECRET` / `MEDIA_SECRET` | 随机强密钥，体验专用（脚本可自动生成） |
| `VITE_YINGQIN_UI=1` | 构建/dev 时开启新界面（仅隔离/验收） |
| `VITE_YINGQIN_UI_ACCEPTANCE=1` | 非 DEV 验收构建显式标记 |
| `VITE_API_TARGET` | dev/preview 的 `/api` 代理目标（默认 `http://localhost:3000`） |

## 验收
- 自动化：`node --test client/tests/*.test.mjs`、根 `npm test`、默认构建、
  开关开启验收构建、prototype 构建与产物验证（见 M07 报告）。
- 浏览器：隔离环境登录后运行 `node scripts/m07-browser-acceptance.mjs`
  （桌面侧边栏/顶栏/新首页 + 手机底栏/新首页冒烟；需已登录 storageState）。
  浏览器不可用时脚本明确报错退出，不假装通过，待 WorkBuddy/真机补验。

## 回滚方式
- 前端：重新部署开关关闭构建（默认），新首页/AppShell/新路由消失，旧客户端行为不变；
  无需数据回滚（新界面不新增家庭数据持久化）。
- 后端/数据：停止体验进程，删除隔离目录即完成清理；不影响生产。
- 代码：Draft PR 不合并即无生产影响；已合并时按 PR revert。

## 未验证
本方案未实际部署、未接触生产；浏览器多视口截图、真机（iOS/Android）体验、
实体设备录音播放待 WorkBuddy 环境补验。

## Windows 本地体验（WorkBuddy）
前置：安装 Node 24 LTS（nodejs.org），重开 PowerShell 后确认 `node -v` ≥ v24、`npm -v` 正常。
在仓库根目录依次执行（端口默认后端 3100 / 前端 5274，被占用时加参数换端口）：

```powershell
npm ci
node scripts/v01-experience.mjs
# 浏览器打开 http://127.0.0.1:5274/ ，注册体验账号并创建家庭
# 停止：在该终端按 Ctrl+C
```

- 依赖只装在仓库 `node_modules`，数据在 `.v01-experience/`，均不提交 Git。
- 不要设置生产 `JWT_SECRET`/`MEDIA_SECRET`，脚本自动生成随机密钥。
- 采访可靠性已整合进本分支：录音持久化、草稿恢复、原声重试、保存失败保护、
  退出保护与新首页/相册在同一体验环境验证。

## WorkBuddy 真实浏览器验收清单
1. `node scripts/m07-browser-acceptance.mjs` 与 `node scripts/r52-browser-acceptance.mjs`
   （五视口截图：1440/1920/834/390/430，浅色+深色）。
2. 登录→新首页→共享相册→建相册→批量上传→预览→回收站→返回首页。
3. AI 采访：录一段→刷新页面草稿/原声可恢复→仅保留文字→结束采访；
   上传中/未保存时离开页面应被退出保护拦截。
4. 切家庭、退出登录、换账号：侧边栏家庭名/角色/头像与页面内容不残留上一家庭。
5. 采访 e2e：`npx playwright test e2e/interview-reliability-r51.test.mjs e2e/interview-audio-durability-r513.test.mjs`
   （按仓库既有 Playwright 配置执行，未跑通如实记录）。
