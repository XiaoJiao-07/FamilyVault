# FamilyVault 发布版本变更记录（R48）

## v1.0.0-rc.1（2026-12-29，发布准备基线）

**代码基线**：`ef409ef`（最后一次完整通过 CI 的代码 HEAD，[Run 207](https://github.com/XiaoJiao-07/FamilyVault/actions/runs/52483290111) `completed/success`）；R47 报告提交 `b3d6733` 与 `ef409ef` 之间仅文档变化；PR #2 未合并，`main` 未修改，未部署生产。

### 本 RC 包含的主要变更（相对 `main` `bee2855…`，累计 PR #2 241 文件）

- **安全基线（R40–R47 累计）**：家庭切换数据泄漏整改与归档、认证/会话加固（HS256 + `iss/aud/exp/iat/sid`、登录失败限流、跨标签页会话同步、CSP 最小化）、双轨认证传输（默认 bearer；隔离验收 cookie/both）、媒体访问与不可变备份/恢复、SQLite/sql.js 单实例进程级互斥锁、Docker 非 root（10001:10001）与卷迁移严格持久化、Android API 26 SystemUI 状态机、Gradle Wrapper 官方 SHA-256 与官方仓库优先、API24 可行性证据分离、OBS-46-5 脱敏诊断。详见 `docs/security/FINAL_RELEASE_SECURITY_AUDIT_R44.md` 至 `R47.md`。
- **R48 发布准备（仅文档与验收证据）**：
  - 新增 `docs/release/` 8 份发布准备文档（本报告、RC 说明、环境部署、备份恢复与回滚、用户说明、已知问题、变更记录、平台兼容性）。
  - 修正 `docs/RELEASE_OPERATIONS_RUNBOOK.md` §1/§9/§32（认证传输变量、Schema v3、iOS 工程现状）。
  - 修正 `server/.env.example` 单实例锁注释。
  - 修正 `README.md` 项目结构（删除不存在的目录/文件，补齐 Android/iOS/e2e/scripts/docs 目录）。
  - 修正 `docs/app-store/上架材料包.md` 与 `编译环境配置.md`（API 26、Capacitor 9 / JDK 21 / SDK 37.x、实际包体、CI 临时签名不可上架、删除端到端加密误导）。
  - 本机 Node 24 全量测试、Staging/Upgrade/迁移回滚演练、桌面 1440×900 补充核验与 CI Run 207 产物核对；证据归档于 `r48-evidence/`。

### 已知阻断与未验证项

见 [`KNOWN_ISSUES_R48.md`](KNOWN_ISSUES_R48.md)：iOS 隐私声明/分发签名/Archive、Android 生产签名、iOS 16/真实 iPhone/实体真机/API24 运行时、OBS-46-5 观察项、7 项 accepted 依赖风险。

### 版本元数据

| 字段 | 值 |
|---|---|
| `versionName` / `MARKETING_VERSION` | `1.0`（`client/android/app/build.gradle`、`client/ios/App/App.xcodeproj/project.pbxproj`） |
| `versionCode` / `CURRENT_PROJECT_VERSION` | `1` |
| Android `applicationId` / iOS `PRODUCT_BUNDLE_IDENTIFIER` | `com.familyvault.app` |
| Android `minSdk` / `targetSdk` | `26` / `37` |
| iOS `IPHONEOS_DEPLOYMENT_TARGET` | `16.0`（声明；运行时未验证） |
| 服务端 `/api/health` `version` | `1.0.0` |
| Schema `CURRENT_SCHEMA_VERSION` | `3` |
| Node.js | `>=24.0.0`（`.nvmrc` = 24；CI 兼容 24/26） |

> 正式上架前须统一提升 versionName/versionCode 并配置生产签名；本 RC 未打 git tag。
