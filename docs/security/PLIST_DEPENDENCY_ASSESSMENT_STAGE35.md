# plist 工具链 7 项 High 告警逐项评估（第三十五阶段）

评估日期：2026-12-25
告警：`GHSA-rwwr-mcmf-whxp`（High）——`plist` 二进制 property-list 解析器无界递归（受影响范围 `<5.0.1`，实际树为 `plist@3.1.1`）。
当前处置：`docs/security/dependency-dispositions.json` 中 7 条 `accepted` 记录维持，**不改为 fixed、不删除记录、不强制 override**。

## 1. 真实依赖来源（2026-12-25 本地依赖树与 npm registry 核对）

实际依赖树（`npm ls plist --all`）：

```
familyvault@1.0.0
└─┬ familyvault-client@1.0.0 -> ./client
  ├─┬ @capacitor/assets@4.0.0 overridden        （client devDependencies: ^4.0.0）
  │ └─┬ @trapezedev/project@7.1.13
  │   └── plist@3.1.1 deduped
  └─┬ @capacitor/cli@9.2.0                      （client dependencies: ^9.2.0）
    ├─┬ native-run@2.1.0
    │ └── plist@3.1.1 deduped
    ├── plist@3.1.1
    └─┬ xcode@4.0.0
      └─┬ simple-plist@1.3.1
        └── plist@3.1.1 deduped
```

声明范围（各直接依赖包自身 `package.json`，均为 CJS 包）：

| 上游包 | 实际版本 | 声明的 plist 范围 | 来源 |
|---|---|---|---|
| `@capacitor/cli` | 9.2.0 | `^3.1.0` | `client/package.json` dependencies（`^9.2.0`） |
| `@capacitor/assets` | 4.0.0 | 经 `@trapezedev/project` | `client/package.json` devDependencies（`^4.0.0`） |
| `@trapezedev/project` | 7.1.13 | `^3.0.4` | `@capacitor/assets@4.0.0` 传递依赖 |
| `native-run` | 2.1.0 | `^3.1.0` | `@capacitor/cli@9.2.0` 传递依赖 |
| `simple-plist` | 1.3.1 | `^3.0.5` | `xcode@4.0.0` 传递依赖 |
| `xcode` | 4.0.0 | 经 `simple-plist` | `@capacitor/cli@9.2.0`、`@trapezedev/project@7.1.13` 传递依赖 |
| `plist` | 3.1.1 | — | 上述 4 条路径汇聚 |

## 2. 生产运行环境与依赖分类

| 分类 | 结论 | 证据 |
|---|---|---|
| 服务端生产运行时 | **不包含** | Dockerfile 运行阶段仅 `npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts`；`server/package.json` 依赖仅 axios/bcryptjs/cors/dotenv/express/jsonwebtoken/multer/node-cron/sql.js，不含 plist/capacitor/xcode/native-run；第三十三/三十四阶段验证 server 生产闭包 107 包、0 安装脚本、审计 0 项；Docker 生产镜像依赖隔离校验通过 |
| 客户端 Web 运行时（浏览器/PWA） | **不包含** | `plist` 仅被 Capacitor CLI/资源生成等 Node 工具引用，不被 `client/src` 应用代码 import；Vite 构建产物 `client/dist` 为静态资源，不含 Node 依赖与 plist |
| Capacitor Android 应用运行时 | **不包含** | Android 应用为 WebView 壳加载远端 HTTPS 站点；`cap sync`/`cap assets` 仅在开发机/CI 执行，Node 工具与 plist 不打包进 APK/AAB；CI `android-build-acceptance` 与模拟器验收使用同一工具链 |
| 客户端构建/开发工具链 | **包含（唯一暴露面）** | `@capacitor/cli`（client dependencies，CLI 构建工具，非 Web 运行代码）、`@capacitor/assets`（client devDependencies，图标/启动图资源生成）；仅在开发者机器与 CI 构建机运行，输入为仓库内受信配置文件/资源 |
| iOS 构建 | 当前无 `client/ios` 工程与 iOS CI；若未来新增，同样仅构建机使用 Capacitor CLI 工具链 | `capacitor.config.ts`、CI 工作流 |

分类修正说明：此前记录将 `@capacitor/cli` 标注为 `devDependency` 不准确——它在 `client/package.json` 的 `dependencies` 中声明（但实际用途仍是构建 CLI 工具，不进入运行产物）；`@capacitor/assets` 为 `devDependencies`。本阶段在 disposition `dependencyPath` 与评估文档中如实更正（`scope: client-build`/`dev-tool` 与 `accepted` 状态不变）。

## 3. 逐项评估（7 项）

| # | 告警项 | 真实来源/路径 | 是否进入生产运行环境 | 上游修复版本（2026-12-25 核对） | 兼容性判断 | 处置 |
|---|---|---|---|---|---|---|
| 1 | `plist`（3.1.1，High） | `@capacitor/cli@9.2.0 -> plist@3.1.1`；`@capacitor/cli -> native-run@2.1.0 -> plist`；`@capacitor/cli -> xcode@4.0.0 -> simple-plist@1.3.1 -> plist`；`@capacitor/assets -> @trapezedev/project@7.1.13 -> plist` | 否（仅构建/开发机工具） | 修复版 `plist >=5.0.1`：最新 `6.0.2`（`type: module`，ESM，Node >=18），`5.0.1` 同样 ESM；当前所有声明方仍要求 `^3.x`（CJS） | 直接覆盖到 `plist@6.0.2` 与声明方 `^3.x` 不兼容（ESM 主版本 + 潜在 API 变化），未获上游支持；Node 24 的 `require(esm)` 不能保证工具链行为不变，需完整构建验证 | **维持 `accepted`**；不覆盖 |
| 2 | `simple-plist`（1.3.1，High） | `xcode@4.0.0 -> simple-plist@1.3.1 -> plist ^3.0.5`（来自 `@capacitor/cli@9.2.0` 与 `@trapezedev/project@7.1.13`） | 否 | 最新 `simple-plist@1.3.1` 仍声明 `plist ^3.0.5`；无兼容升级版本 | 升级 simple-plist 不可行（已是最新）；其漏洞来自 plist | **维持 `accepted`** |
| 3 | `xcode`（4.0.0，High） | `@capacitor/cli@9.2.0 -> xcode@4.0.0 -> simple-plist@1.3.1 -> plist`；`@capacitor/assets -> @trapezedev/project -> xcode@4.0.0` | 否 | 最新 `xcode@4.0.0` 仍依赖 `simple-plist ^1.3.1`；无兼容升级版本 | 无更新版本可消除；仅可通过 plist 主版本覆盖（不安全） | **维持 `accepted`** |
| 4 | `native-run`（2.1.0，High） | `@capacitor/cli@9.2.0 -> native-run@2.1.0 -> plist ^3.1.0` | 否 | 最新 `native-run@2.1.0` 仍声明 `plist ^3.1.0` | 无兼容升级版本 | **维持 `accepted`** |
| 5 | `@capacitor/cli`（9.2.0，High） | 直接依赖（client dependencies `^9.2.0`，CI/开发机构建 CLI）；自身依赖 `plist ^3.1.0`、`native-run ^2.0.3`、`xcode ^4.0.0` | 否（构建 CLI，不随产物发布） | 最新 `@capacitor/cli@9.2.1` 仍声明 `plist ^3.1.0`（2026-12-25 核对）；无兼容修复版本 | 可升到 9.2.1（同 semver、仍为 plist 3），但不能消除告警；升级需复跑 Android 构建/同步验收 | **维持 `accepted`**；如常规依赖更新可升 9.2.1，但需另行验证，本阶段不强制变更锁文件 |
| 6 | `@capacitor/assets`（4.0.0，High） | 直接依赖（client devDependencies `^4.0.0`）；经 `@trapezedev/project@7.1.13 -> plist / xcode` | 否 | 最新 `@capacitor/assets@4.0.0` 仍依赖 `@trapezedev/project ^7.0.10`；无兼容升级版本 | 无更新版本可消除 | **维持 `accepted`** |
| 7 | `@trapezedev/project`（7.1.13，High） | `@capacitor/assets@4.0.0 -> @trapezedev/project@7.1.13 -> plist ^3.0.4`、`xcode ^4.0.0` | 否 | 最新 `@trapezedev/project@7.1.13` 仍声明 `plist ^3.0.4` | 无兼容升级版本 | **维持 `accepted`** |

## 4. 剩余风险与影响范围

- 仅当构建/开发机上的 Capacitor CLI 或资源生成工具解析**不受信**的二进制 plist 输入时，才可能触发无界递归导致进程栈溢出/拒绝服务；不涉及服务端生产运行时、不涉及最终用户 Web/Android 应用运行。
- 仓库内 plist 输入为受版本控制的项目配置与依赖包自带资源，CI 使用锁文件安装（`npm ci` 校验 integrity）；正常构建不引入外部不可信 plist。
- 理论风险等级：构建机 DoS（High 告警基于 CVSS 评分；在 FamilyVault 部署形态下影响面限于构建/开发环境）。**不将理论风险描述为已发生事件或已证实被利用。**

## 5. 安全升级方案、验证与回滚

### 5.1 首选（等待上游兼容版本，非侵入）
1. 跟踪 `@capacitor/cli`、`@capacitor/assets`、`native-run`、`simple-plist`、`xcode`、`@trapezedev/project` 新版本是否将 `plist` 声明升级到 `>=5.0.1`（优先 CJS 兼容或提供 CJS 构建的版本）。
2. 升级步骤：修改 `client/package.json` 对应版本 → `npm install` 更新 `package-lock.json` → 本地/CI 执行 `npm ci`、根目录 `npm test`、服务端/客户端测试、`npm run build`、`scripts/android-build-acceptance.mjs`（含 `cap sync` 与 APK/AAB 校验）与 Android 模拟器验收。
3. 验证通过且 `npm audit` 不再报告该链路后，将对应 disposition 记录改为 `fixed`（或按门禁要求移除），并更新 `DEPENDENCY_SECURITY.md`。
4. 若需要临时获得较新 CLI 补丁，可将 `@capacitor/cli` 升至 9.2.1（仍为 plist ^3.1.0，告警不消失），仅作为常规维护，不作为安全修复。

### 5.2 备选（不推荐）：强制 override `plist` 到 6.0.2
- 需验证所有 CJS 调用方在 Node 24 下能否加载 ESM `plist`（`require(esm)` 行为）以及 `plist` 5→6 API 变化是否影响 `parse/build`；任一失败都会破坏 `cap sync`/资源生成/Android 构建。
- 若在独立分支试验，必须携带完整 Android 构建与模拟器验收结果；当前**禁止**直接合入或写入主分支。
- 本阶段不执行该方案。

### 5.3 回滚方案
- 任何依赖升级均以单次提交 + 锁文件变更提交，并与评估记录同发；回滚即 `git revert` 该提交后执行 `npm ci`（恢复原 `plist@3.1.1` 与全部工具链版本）。
- 无数据库/数据格式/服务端运行时变更，无需数据迁移回滚；若升级后 Android 构建失败，按上述回滚即可恢复已知可用构建。
- 本阶段仅文档与 disposition 元数据更新，不改变依赖与锁文件，回滚成本为零。

## 6. 本阶段结论与验证记录

- 7 项告警仍全部为 `accepted`（`dependency-dispositions.json` 共 26 条 = 19 fixed + 7 accepted）；新增 reviewLog 记录本次逐项复核；更正 `@capacitor/cli`/`@capacitor/assets` 的依赖路径分类标注（未改变状态、未删除记录、未将 accepted 写成 fixed）。
- 2026-12-25 本地复核：`npm audit --json` 全部范围 0 项（audit 当前不报告该链路，但依赖树与声明范围未变，故不据此改为 fixed）；`npm ls plist --all` 仍解析 `plist@3.1.1`；`server` 生产依赖清单与 Docker 镜像不包含 plist。
