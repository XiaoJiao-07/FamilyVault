# 依赖安全与供应链门禁（第十六阶段）

## 1. 策略

1. **服务端生产依赖零容忍**：`server` workspace 生产依赖闭包（按 `package-lock.json` 解析）中出现任何 `critical` / `high` 漏洞时，CI 在测试前直接阻断；不接受、不延期。
2. **全量 Critical / High 必须有处置记录**：`npm audit` 对全部依赖（含 client / devDependencies / 构建工具链）报告的每项 `critical` / `high` 必须在 `docs/security/dependency-dispositions.json` 登记依赖路径、影响范围、修复版本、处置方案、验证方式与剩余风险；未登记即失败。标记为 `fixed` 的记录若仍出现在当前审计结果中，视为记录与事实矛盾并失败。
3. **精准修复优先**：优先使用兼容范围内的定向 `npm update` 与主版本升级；`overrides` 仅用于上游暂无修复版本的传递依赖，且必须逐项通过实际调用方式/构建产物验证，禁止仅写 override 不做验证（禁止 `npm audit fix --force`）。
4. **锁文件一致性**：root / server / client 三个 `package.json` 的依赖声明必须与 `package-lock.json` 完全一致（lockfileVersion 3），实际安装版本与锁文件一致，`overrides` 必须在锁文件解析结果中生效。
5. **运行镜像依赖隔离**：`Dockerfile` 运行阶段只能 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts`，只从构建阶段复制 `client/dist`，不得复制 `client/` 源码；server 生产闭包不得含客户端/移动端/构建工具链依赖，不得含安装脚本（`hasInstallScript`），不得含 `uuid`。

## 2. 门禁执行

```bash
# 依赖安全门禁（内部执行 npm audit --json 并校验锁文件、处置记录、overrides、Dockerfile 隔离）
node scripts/dependency-security-gate.mjs
npm run security:gate

# 客户端构建产物（Vite 8 + vite-plugin-pwa）
npm run build
node scripts/verify-client-build.mjs

# Android 构建链路（Capacitor 9；CI 使用真实 Gradle+Android SDK）
node scripts/android-build-acceptance.mjs            # CI Job：cap sync + ./gradlew assembleDebug + APK 校验
node scripts/android-build-acceptance.mjs --sync-only # 本地无 Android SDK 时仅校验同步布局与 Java 21 配置
```

CI（`.github/workflows/ci.yml`）：

| Job | 依赖安全/构建验收步骤 |
|---|---|
| `build-and-smoke` | `npm ci` 后、测试前执行 `node scripts/dependency-security-gate.mjs`；`npm run build` 后执行 `node scripts/verify-client-build.mjs` |
| `android-build-acceptance` | `actions/setup-java@v6`（Temurin 21）+ 校验预装 Android SDK（Platform 37.x / Build-Tools 37.x）+ `npm run build` + `verify-client-build` + `node scripts/android-build-acceptance.mjs`（`cap sync android`、Gradle 9.8.2 模板 wrapper + AGP 9.4.1、`gradlew assembleDebug`、APK ZIP 内容校验） |
| `docker-deploy-acceptance` | 真实镜像构建与启动；校验运行镜像仅含 server 生产依赖、`multer>=2.5.0`、`node-cron>=4.6.0` 且无 `uuid`、无客户端工具链、无安装脚本依赖、WASM/bcryptjs/jsonwebtoken 可运行 |

门禁实现位于 `scripts/dependency-security-gate.mjs`，单测位于 `server/tests/dependency-security-gate.test.mjs`（覆盖：服务端生产闭包 Critical/High 阻断、未登记 Critical/High 阻断、`accepted` 记录限制与剩余风险必填、`fixed` 记录矛盾、锁文件不一致、override 未生效、Dockerfile 退回客户端依赖/缺失 server-only 参数）。

## 3. 当前审计结果（2026-12-22）

| 范围 | 结果 |
|---|---|
| `npm audit`（全部依赖） | **7 high**（critical 0 / high 7 / moderate 0 / low 0），全部来自 2026-12-22 新发布的 `GHSA-rwwr-mcmf-whxp`（`plist <5.0.1`）及其在 Capacitor 同步/资源生成工具链中的传播 |
| `npm audit --omit=dev` | **5 high**（client 的 `@capacitor/cli` 工具链传递：`plist/native-run/simple-plist/xcode/@capacitor/cli`） |
| `npm audit --omit=dev --workspace=server` | **0** |
| server 生产依赖闭包 | **108 包、0 个安装脚本、0 critical / 0 high**，无 `uuid`，仅含 server 运行依赖 |
| 处置记录 | 26 条 = 第十六阶段基线 19 项全部 `fixed` + 2026-12-22 plist 供应链 7 项 `accepted`（仅 client-build / dev-tool） |

> 历史基线（2026-12-18）：`npm audit` 19 项（critical 2 / high 1 / moderate 16），其中服务端生产闭包实际仅 2 项 moderate（`node-cron@3.0.3 -> uuid@8.3.2`），其余为 client / dev / 构建工具链传递依赖；已全部修复并保持 `fixed`。
>
> 2026-12-22 新 advisory 说明与 accepted 处置见 4.1；服务端生产镜像与 server 生产依赖闭包仍保持 0 critical / 0 high。

## 4. 第十六阶段处置清单（基线 19 项）

完整结构化记录（含每条依赖路径、`advisoryIds`、修复版本、验证方式、剩余风险）见 `docs/security/dependency-dispositions.json`。摘要：

| 漏洞包 | 基线严重级别 | 影响范围 | 依赖归属 | 修复版本 | 处置 |
|---|---|---|---|---|---|
| `cross-spawn` | critical | `7.0.0 - 7.1.0` | client 构建/CLI + dev（`@capacitor/cli`、`@capacitor/assets`） | `>=7.1.1` | 锁定 `7.1.2`；Capacitor 9.2.0 + 定向 update |
| `tar` | high | `<=8.0.1` | client 构建（`@capacitor/cli -> tar`） | `>=8.0.2` | `@capacitor/cli` 9.2.0 → 锁定 `8.1.9` |
| `vite` | critical | `<=6.4.5` | client 构建（devDependency） | `8.4.4` | 升级 `vite@8.4.4` + `@vitejs/plugin-vue@6.1.2` |
| `uuid` | moderate | `<11.1.1` | server 运行（`node-cron -> uuid`）+ dev（`xcode -> uuid`） | `>=11.1.1` | `node-cron@4.6.0` 零依赖；`@trapezedev/project@7.1.13 -> xcode@4.0.0`，两条链路均移除 |
| `node-cron` | moderate | `3.0.2 - 3.0.3` | server 运行 | `4.6.0` | 升级 `4.6.0`，专项验证 4.x 触发/取消/时区/防重入 |
| `@capacitor/assets` / `node-html-parser` / `css-select` / `css-what` | moderate | 见记录 | dev 工具（本地资源生成 CLI） | `node-html-parser >=9.0.20` | 精确 override `@capacitor/assets > node-html-parser=9.0.22`，验证解析 API 与模块加载 |
| `@trapezedev/project` / `xcode` | moderate | 见记录 | dev 工具 | `7.1.13` / `4.0.0` | 定向 `npm update` |
| `glob` | moderate | `<=14.0.5` | client 构建（`workbox-build`、`rimraf`） | `>=14.0.6` | override `workbox-build > glob=15.0.8`；`rimraf@6.1.5` 自然解析 `glob@15.0.8`；验证 PWA 构建 |
| `minimatch` | moderate | `7.0.0 - 11.0.7` | client 构建 + dev（devDependency） | `>=11.0.8` | `unplugin-vue-components@32.1.0` 去除链路；override `nodemon > minimatch=11.0.18`；验证匹配行为 |
| `esbuild` | moderate | `<=0.24.2` | client 构建（`vite@5`） | 随 Vite 8 移除 | Vite 8 使用 rolldown，`esbuild@0.21.5` 已移除 |
| `terser` | moderate | `5.0.0 - 5.51.2` | client 构建 | `>=5.51.3` | 定向 update 至 `5.51.4` |
| `unplugin-vue-components` | moderate | `0.24.1 - 28.0.0` | client 构建（devDependency） | `32.1.0` | 升级 `32.1.0` |
| `vite-plugin-pwa` / `workbox-build` | moderate | 见记录 | client 构建 | 传递依赖修复 | 保留 `vite-plugin-pwa@2.0.0`，通过 `glob` override 清除传递告警 |
| `nodemon` | moderate | `>=3.1.12` | dev（devDependency） | 传递依赖修复 | `nodemon@3.1.14` + `minimatch` override |

### overrides 清单与验证（根 `package.json`）

| override | 目标版本 | 原因 | 验证 |
|---|---|---|---|
| `workbox-build > glob` | `15.0.8` | `workbox-build@7.4.1`（最新）声明 `glob ^11.0.1`，上游无修复版 | 实际 `npm run build` 生成 `sw.js`（78 条 precache）与 `workbox-*.js`；`getFileDetails`/`globSync` 调用方式单测通过 |
| `nodemon > minimatch` | `11.0.18` | `nodemon@3.1.14`（最新）声明 `minimatch ^10.2.1`，上游无修复版 | `minimatch(path, rule, opts)` 与 nodemon `match()` watch/ignore 规则单测通过；仅开发热重载使用 |
| `@capacitor/assets > node-html-parser` | `9.0.22` | `@capacitor/assets@4.0.0`（最新）精确锁定 `5.4.2`，上游无修复版 | `@capacitor/assets` 模块加载、`PwaAssetGenerator` 导出、`default(html)/querySelector/querySelectorAll/innerText` 单测通过；仅本地图标生成 CLI 使用 |

### 4.1 2026-12-22 新增 plist 供应链告警（7 项 accepted）

新 advisory `GHSA-rwwr-mcmf-whxp`（`plist` < 5.0.1：二进制属性列表解析器不受控递归，High，CVSS 7.5）使全量审计新增 7 项 high：`plist` 及其传播到的 `@capacitor/cli`、`@capacitor/assets`、`@trapezedev/project`、`native-run`、`simple-plist`、`xcode`（`@capacitor/cli@9.2.0 -> plist@3.1.1`、`native-run@2.1.0 -> plist@3.1.1`、`xcode@4.0.0 -> simple-plist@1.3.1 -> plist@3.1.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13 -> plist@3.1.1 / xcode@4.0.0`）。

- **影响范围**：仅本地/CI 的 Capacitor 同步（`cap sync`）与图标/资源生成工具链；`plist` 不进入 server 生产依赖闭包（`npm audit --omit=dev --workspace=server` 为 0），不被 Vite 打包进客户端静态运行时产物（`plist` 是 Node CLI 工具依赖）。
- **不升级原因**：修复版 `plist >= 5.0.1` 为 ESM 主版本变更；上游最新 `@capacitor/cli@9.2.0`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13`、`native-run@2.1.0`、`simple-plist@1.3.1`、`xcode@4.0.0` 均仍声明 `plist ^3.x`，强行 override 会破坏 CommonJS 工具链。按门禁策略不引入不兼容 override，在 `docs/security/dependency-dispositions.json` 登记 7 项 `accepted`（scope 为 `client-build` / `dev-tool`，逐项记录依赖路径、advisory、剩余风险）。
- **剩余风险**：仅当开发/构建机解析不受信二进制 `.plist` 输入时可能触发递归耗尽/DoS；CI 与本地构建只处理仓库内受信输入，服务端运行镜像与客户端运行时不受影响。后续上游升级 `plist` 5.x 后应升级相关包并移除这 7 项 accepted 记录（审计门禁会持续报告直至清除）。
- **上游跟踪复核（2026-12-22，第二十四阶段）**：npm registry 查询确认 `plist` 最新版本为 `6.0.1`，但整条 Capacitor 工具链仍未迁移：`@capacitor/cli@9.2.0` 声明 `plist ^3.1.0`、`@capacitor/assets@4.0.0` 声明 `@trapezedev/project ^7.0.10`、`@trapezedev/project@7.1.13` 声明 `plist ^3.0.4` 与 `xcode ^4.0.0`、`native-run@2.1.0` 声明 `plist ^3.1.0`、`xcode@4.0.0` 声明 `simple-plist ^1.3.1`、`simple-plist@1.3.1` 声明 `plist ^3.0.5`。因此 7 项 `accepted` 风险记录保持原状（不伪造 fixed、不删除记录、不强制 override 不兼容的 `plist` 版本），继续跟随上游发布复核；上游任一环节升级到 `plist` 5.x 后重新安装、复跑依赖门禁并移除对应记录。

## 5. node-cron 4.x 迁移要点

- 零依赖：4.6.0 不再依赖 `uuid`（原 `uuid@8.3.2` 从 server 生产闭包移除）。
- API：保留 `schedule`/`validate`/`validateDetailed`/`parse`；新增 `createTask`（初始 `stopped`，`start()` 后才触发）、`destroy()`（永久移除）、`getTasks()`/`getTask()`、事件机制。
- 控制语义：`stop()` 可 `start()` 恢复；`destroy()` 不可恢复并从任务表移除；`getStatus()` 为 `stopped/idle/running/destroyed`。
- 时区：`timezone` 使用 IANA 时区并按墙钟计算，非法时区抛错；`getNextRun()` 返回对应 UTC 时刻。
- 防重入：`noOverlap: true` 时重叠触发被跳过并发出 `execution:overlap`；回调异常触发 `execution:failed`，不导致进程崩溃且后续调度继续。
- 现状：`server/src` 未导入 `node-cron`、未注册定时任务；升级不影响现有运行时行为。专项验证见 `server/tests/dependency-upgrade-r16.test.mjs`。

## 6. 残余风险与后续

- 当前 `npm audit` 全部范围报告 7 项 high（2026-12-22 `GHSA-rwwr-mcmf-whxp`，仅 Capacitor 构建/CLI 工具链），已登记 7 项 `accepted` 并跟踪上游 `plist` 5.x 适配；server 生产依赖闭包与客户端运行时产物不受影响。3 处 overrides 为上游暂无修复版本时的精确锁定，均已做兼容性验证，后续上游发布修复版本后应移除 override 并恢复原生版本范围。
- 运行时兼容：CI `node-runtime-compat` 矩阵同时验证 Node 24（Maintenance LTS，生产 Docker 与主构建固定）与 Node 26（当前 Active LTS）；未将生产 Docker 升级到 Node 26，亦未对 Node 26 做生产部署验证。
- Android 真机人工验收与 iOS 构建、多架构镜像不在本阶段范围；Android 模拟器 API 26/34/36 真实安装与功能验收、Release APK/AAB（仅 CI 临时签名）校验见第十七阶段验收报告。
- 依赖安全门禁依赖 `npm audit` 的在线 advisories 数据（CI 网络可用）；若 registry 不可达，门禁按失败处理（fail-closed），不跳过检查。

## 7. 第三十三阶段复核与更新（2026-12-24）

| 范围 | 复核结果 |
|---|---|
| `npm audit`（全部依赖） | **0 项**（critical 0 / high 0 / moderate 0 / low 0）；对应依赖门禁 `GATE_RESULT ok=true, errors=0, warnings=0` |
| `npm audit --omit=dev` / `--omit=dev --workspace=server` | **0 项** |
| server 生产依赖闭包 | **107 包、0 个安装脚本、0 critical / 0 high**（`axios` 由 `1.21.0` 升级至 `1.23.0`；`node_modules/axios` 为 workspace 共用提升副本，`proxy-from-env` 随 1.23.0 移除） |
| 处置记录 | 仍为 26 条 = 基线 19 项 `fixed` + 7 项 `plist` 工具链 `accepted`（本阶段未将任何 `accepted` 改为 `fixed`） |

### 7.1 axios（Moderate → 已修复）

- 公告 `GHSA-26pv-57r2-4g6r`，影响 `axios 1.0.0 - 1.21.1`；基线锁文件为 `axios@1.21.0`，`server/package.json` 与 `client/package.json` 原声明 `^1.6.7`。
- 处置：声明升级为 `^1.23.0`，`package-lock.json` 解析唯一 `axios@1.23.0`（`npm ls axios` 显示 client/server 均 dedupe 到 1.23.0）；`server/src/services/aiService.js` 与客户端调用方式不变，无需 override。
- 验证：`npm audit --json` 全部范围 `total=0`；`node scripts/dependency-security-gate.mjs` `ok=true, errors=0, warnings=0`；`dependency-security-gate`/`dependency-upgrade-r16`/`ci-actions-docker-deps` 共 24 项测试通过；本地 `npm ci` 安装成功。

### 7.2 7 项 plist High 复核（维持 accepted）

- 2026-12-24 复核时 `npm audit` 未再报告 `GHSA-rwwr-mcmf-whxp`（审计输出 total=0），但实际依赖树仍为 `plist@3.1.1`（`@capacitor/cli@9.2.0 -> plist@3.1.1 / native-run@2.1.0 -> plist@3.1.1 / xcode@4.0.0 -> simple-plist@1.3.1 -> plist@3.1.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13 -> plist@3.1.1 / xcode@4.0.0`），且公告影响范围仍覆盖该版本。
- 上游最新版本复核：`plist@6.0.2`（`5.0.1` 与 `6.0.2` 均为 `"type":"module"` ESM）；`@capacitor/cli@9.2.1` 声明 `plist ^3.1.0`、`@capacitor/assets@4.0.0` 声明 `@trapezedev/project ^7.0.10`、`@trapezedev/project@7.1.13` 声明 `plist ^3.0.4` 与 `xcode ^4.0.0`、`native-run@2.1.0` 声明 `plist ^3.1.0`、`xcode@4.0.0` 声明 `simple-plist ^1.3.1`、`simple-plist@1.3.1` 声明 `plist ^3.0.5`。整条链路仍无可用的兼容升级版本。
- 结论：维持 `docs/security/dependency-dispositions.json` 中 7 条 `accepted`（scope 为 `client-build` / `dev-tool`，不进入 server 生产闭包与客户端运行时产物）；**不将审计输出为空解读为已修复**，不强制 override 不兼容的 ESM `plist`；若审计数据重新报告，门禁按既有规则要求这 7 条 accepted 记录。待上游任一环节迁移到 `plist` 5.x 后实际升级相关包、验证 `cap sync`/资源生成并移除对应记录。
- 2026-12-22 第 3 节与 4.1 的审计结果与复核记录为当时状态，保留作历史证据。

## 8. 第三十四阶段复核与更新（2026-12-25）

| 范围 | 复核结果 |
|---|---|
| `npm audit`（全部依赖） | **0 项**（critical 0 / high 0 / moderate 0 / low 0）；门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}` |
| server 生产依赖闭包 | **107 包、0 个安装脚本、0 critical / 0 high**（`axios@1.23.0` 保持 `fixed`；无新增运行依赖） |
| 处置记录 | `docs/security/dependency-dispositions.json` 仍为 26 条 = 19 项 `fixed` + 7 项 `plist` 工具链 `accepted`；新增 `reviewLog` 记录 2026-12-24/25 两次复核，**未将任何 accepted 改为 fixed，未删除记录** |

### 8.1 `axios`（维持已修复）

- 实际安装与锁文件解析唯一 `axios@1.23.0`（`server` 与 `client` 声明 `^1.23.0`），`npm audit` 不再报告 `GHSA-26pv-57r2-4g6r`；`server` 生产闭包包含 `axios@1.23.0`。
- 本阶段未修改任何依赖版本、锁文件或 overrides；仅复核并记录。

### 8.2 7 项 `plist` 工具链 High（维持 accepted，不冒充已修复）

- 实际依赖树未变：`@capacitor/cli@9.2.0 -> plist@3.1.1 / native-run@2.1.0 -> plist@3.1.1 / xcode@4.0.0 -> simple-plist@1.3.1 -> plist@3.1.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13 -> plist@3.1.1 / xcode@4.0.0`、`@capacitor/cli@9.2.0 -> xcode@4.0.0 -> simple-plist@1.3.1 -> plist@3.1.1`；`npm ls plist simple-plist xcode native-run @capacitor/cli` 复核一致。
- 2026-12-25 `npm audit --json` 全部范围与 `--omit=dev` 均返回 `total=0`，但**不将审计输出为空解读为已修复**：公告影响范围仍覆盖实际安装的 `plist@3.1.1`，上游最新声明仍锁定 `plist ^3.x`，修复版 `plist 5.0.1+/6.0.x` 为 ESM 主版本，不兼容现有 CommonJS 工具链（`cap sync` / 资源生成）。
- 7 条 `accepted` 记录（`plist`、`simple-plist`、`xcode`、`native-run`、`@capacitor/cli`、`@capacitor/assets`、`@trapezedev/project`）保留在 `docs/security/dependency-dispositions.json`，scope 为 `dev-tool`/`client-build`，不进入 server 生产闭包与客户端运行时产物；剩余风险仍为「仅构建/开发机解析不受信二进制 `.plist` 时可能递归耗尽/DoS」。若未来审计再次报告该 7 项，门禁按既有规则要求这些 accepted 记录存在；待上游适配 `plist` 5.x 后实际升级、验证并移除。
- 第 7 节与 2026-12-22/24 的审计数据为当时状态，保留作历史证据。

## 9. 第三十五阶段复核与更新（2026-12-25）

| 范围 | 复核结果 |
|---|---|
| `npm audit`（全部依赖）与 `--omit=dev` | **0 项**（critical 0 / high 0 / moderate 0 / low 0）；门禁 `GATE_RESULT ok=true, errors=0, warnings=0` |
| server 生产依赖闭包 | **107 包、0 个安装脚本、0 critical / 0 high**（`axios@1.23.0` 保持 `fixed`；无 `plist`/`capacitor`） |
| 处置记录 | 26 条 = 19 项 `fixed` + 7 项 `plist` 工具链 `accepted`；未将 accepted 改为 fixed、未删除记录、未强制 override；更新 `@capacitor/cli` 分类说明（client `dependencies` 中的构建 CLI 工具，非 Web 运行代码）与 `reviewLog` |

### 9.1 7 项 `plist` 工具链 High 逐项复核（维持 accepted）

逐项评估见 `docs/security/PLIST_DEPENDENCY_ASSESSMENT_STAGE35.md`：实际安装仍为 `plist@3.1.1`（`@capacitor/cli@9.2.0`、`native-run@2.1.0`、`xcode@4.0.0 -> simple-plist@1.3.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13`），公告 `GHSA-rwwr-mcmf-whxp` 仍覆盖；2026-12-25 registry 上 `@capacitor/cli@9.2.1`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13`、`native-run@2.1.0`、`simple-plist@1.3.1`、`xcode@4.0.0` 声明范围仍为 `plist ^3.x`，`plist@5.0.1/6.0.2` 为 ESM，无兼容升级；不进入生产运行环境与客户端运行时产物。维持 7 项 accepted 并保留风险记录。

### 9.2 与任务书路径差异

任务书提及 `docs/RUNBOOK.md`，仓库实际运行手册为 `docs/RELEASE_OPERATIONS_RUNBOOK.md`（已在其中追加第 27 节复核 API 数据边界、健康语义与单实例部署边界），未新建重复手册。

## 10. 第三十八阶段复核与更新（2026-12-26）

| 范围 | 复核结果 |
|---|---|
| `npm audit`（全部依赖）与 `--omit=dev` | **0 项**（critical 0 / high 0 / moderate 0 / low 0）；门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}` |
| server 生产依赖闭包 | **107 包、0 个安装脚本、0 critical / 0 high**（`axios@1.23.0` 保持 `fixed`；无 `plist`/`capacitor`） |
| 处置记录 | `docs/security/dependency-dispositions.json` 仍为 26 条 = 19 项 `fixed` + 7 项 `plist` 工具链 `accepted`；`updatedAt=2026-12-26`，追加第三十八阶段 `reviewLog`；未将 accepted 改为 fixed、未删除记录、未强制 override |
| 依赖分类 | 服务端生产依赖：无 `plist` 链路；客户端运行时/Android 静态产物：无 `plist` 链路；构建工具链：`@capacitor/cli`（client `dependencies` 中的构建 CLI）与 `@capacitor/assets`（devDependencies 资源生成）经 `native-run`/`xcode -> simple-plist`/`@trapezedev/project` 实际使用 `plist@3.1.1` |

### 10.1 7 项 `plist` High 复核（维持 accepted）

- 实际安装树（`npm ls plist simple-plist xcode native-run @capacitor/cli @capacitor/assets @trapezedev/project`）：`plist@3.1.1`（`@capacitor/cli@9.2.0 -> plist@3.1.1 / native-run@2.1.0 -> plist@3.1.1 / xcode@4.0.0 -> simple-plist@1.3.1 -> plist@3.1.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13 -> plist@3.1.1 / xcode@4.0.0`）。
- 2026-12-26 registry 最新声明：`@capacitor/cli@9.2.1` 声明 `plist ^3.1.0`；`native-run@2.1.0` 声明 `plist ^3.1.0`；`simple-plist@1.3.1` 声明 `plist ^3.0.5`；`@trapezedev/project@7.1.13` 声明 `plist ^3.0.4`；`xcode@4.0.0` 声明 `simple-plist ^1.3.1`；`@capacitor/assets@4.0.0`；`plist` 最新 `6.0.2`（`5.0.1`/`6.0.2` 均为 ESM 主版本），与现有 CommonJS 工具链不兼容，无上游兼容安全修复版本。
- 结论：维持 `plist`、`simple-plist`、`xcode`、`native-run`、`@capacitor/cli`、`@capacitor/assets`、`@trapezedev/project` 7 项 `accepted`；`npm audit` 全范围 total=0 **不解读为已修复**；不强制 override。待上游任一环节迁移到 `plist 5.x` 后实际升级、验证 `cap sync`/资源生成并移除对应记录。
- 第 7–9 节及更早的审计数据为当时状态，保留作历史证据。

## 11. 第三十九阶段复核与更新（2026-12-26）

| 范围 | 复核结果 |
|---|---|
| `npm audit`（全部依赖）与 `--omit=dev` | **0 项**（critical 0 / high 0 / moderate 0 / low 0）；门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}` |
| server 生产依赖闭包 | **107 包、0 个安装脚本、0 critical / 0 high**（`axios@1.23.0` 保持 `fixed`；无 `plist`/`capacitor`） |
| 处置记录 | `docs/security/dependency-dispositions.json` 仍为 26 条 = 19 项 `fixed` + 7 项 `plist` 工具链 `accepted`；追加第三十九阶段 `reviewLog`；未将 accepted 改为 fixed、未删除记录、未强制 override |
| 7 项 `plist` High（`GHSA-rwwr-mcmf-whxp`） | 实际树仍为 `plist@3.1.1`（`@capacitor/cli@9.2.0`、`native-run@2.1.0`、`xcode@4.0.0 -> simple-plist@1.3.1`、`@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13`）；2026-12-26 registry 核对 `@capacitor/cli@9.2.1` 仍声明 `plist ^3.1.0`、`native-run@2.1.0` 声明 `^3.1.0`、`simple-plist@1.3.1` 声明 `^3.0.5`、`@trapezedev/project@7.1.13` 声明 `^3.0.4`、`xcode@4.0.0` 声明 `simple-plist ^1.3.1`、`@capacitor/assets@4.0.0`；`plist` 最新 `6.0.2` 为 ESM 主版本，无上游兼容安全修复版本；维持 7 项 accepted，不强制 override |

- 本节复核为第三十九阶段任务五（依赖与发布风险持续复核），无新增依赖、无锁文件变更；`npm audit` total=0 与门禁 ok 仍**不解读为已修复**。
- 第 7–10 节及更早的审计数据为当时状态，保留作历史证据。

## 12. 第四十六阶段复核与更新（2026-12-29）

| 范围 | 复核结果 |
|---|---|
| `npm audit`（全部依赖）与 `--omit=dev` | **0 项**（critical 0 / high 0 / moderate 0 / low 0）；门禁 `GATE_RESULT={"ok":true,"errors":0,"warnings":0}`（本机 2026-12-29 实跑） |
| server 生产依赖闭包 | **107 包、0 个安装脚本、0 critical / 0 high**（无 `plist`/`capacitor`） |
| 处置记录 | `docs/security/dependency-dispositions.json` 仍为 26 条 = 19 项 `fixed` + 7 项 `plist` 工具链 `accepted`；本阶段未修改依赖版本、锁文件或 overrides，未将 accepted 改为 fixed、未删除记录 |
| 锁文件复核 | `package-lock.json` `lockfileVersion=3`、795 个包；除 2 个 workspace 本地链接（`familyvault-client`→`client`、`familyvault-server`→`server`，`link:true` 无 integrity 属正常）外全部含 integrity 且 `resolved` 仅指向 `registry.npmjs.org` |

### 12.1 7 项 `plist` High 复核（维持 accepted）

- 锁文件实际版本：`plist@3.1.1`、`simple-plist@1.3.1`、`xcode@4.0.0`、`native-run@2.1.0`、`@capacitor/cli@9.2.0`、`@capacitor/assets@4.0.0`、`@trapezedev/project@7.1.13`；依赖链与第 10、11 节一致，无变化。
- 结论：维持 7 项 `accepted`；`npm audit` total=0 **不解读为已修复**；不强制 override 不兼容的 ESM 主版本；仅构建/开发机工具链，不进入 server 生产闭包与 APK/iOS 运行时产物。详见 `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R46.md` 第 5.2 节。
- 第 7–11 节及更早的审计数据为当时状态，保留作历史证据。

## 2027-01-01 · W21B 定向修复（更新结论）
W21A 的 CI（53078733578 / job 164363154630）真实审计新报 6 项：glob、minimatch、tar、@isaacs/nonrecursive-glob-match 及 workbox-build、vite-plugin-pwa 两项传递告警（0 critical / 0 high / 2 moderate / 4 low）。以公告范围为准，未对低危/中危直接“接受”或降低门禁。
 
| 包 | 旧锁定 | 新锁定 |
|---|---:|---:|
| glob | 15.0.8 | 15.0.14 |
| minimatch | 11.0.18 | 11.0.26 |
| @isaacs/nonrecursive-glob-match | 1.1.9 | 1.1.15 |
| tar | 8.1.9 | 8.2.4 |
| path-scurry（glob 新依赖范围） | 4.1.4 | 4.1.8 |
 
仅更新既有的 workbox-build > glob、nodemon > minimatch 两项 override，其余用 npm 定向更新；真实 registry 生成 lock（只变上述 5 项，未改 server 生产依赖与 Vite/Capacitor 主版本）。新记录 4 条 fixed、历史记录 26 条不改；历史 plist 7 项 accepted 仍保留，审计未报告不等于历史风险完全消失。新的处置记录总计 30（23 fixed / 7 accepted）。
 
验证：Node 24 的 npm ci --ignore-scripts 成功安装 700 包；直接 npm audit 与真实门禁均 0（GATE_RESULT ok=true/errors=0/warnings=0，server 生产闭包 107、0 安装脚本）；门禁 9/9、真实 Cron 6/6、锁定/实际依赖一致与现有调用兼容验证 2/2。完整仓库构建与平台验收由 CI 复跑，未据此声明可发布。W21A 的 Docker/Windows NTFS 验收已成功，W20 built-app 在 W21A 复跑有一次登录真实模式等待超时（115 项单测仍全绿），须独立排查并验证，不视为安全依赖升级造成。
