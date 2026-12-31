# W13 证据目录（真实业务接入基础建设）

- 代码提交：`b835579f77c9cebd89702bd6a2be7b31a0088fe4`
- 分支：`feat/w13-real-business-foundation`｜PR：**#28（Draft）**
- 基线：`3ca686258cbea4647f883fe8e9b936399166e085`（`muse/m12-complete-app`，PR #27 head）

## 日志文件

| 文件 | 命令 | 结果 |
| --- | --- | --- |
| `npm-test.log` | 根目录 `npm test`（`node --test`，共 8 个测试文件） | 70 / 70 通过，0 失败 |
| `yingqin-vitest.log` | `cd yingqin-app && npx vitest run` | 5 个文件、55 / 55 通过 |
| `yingqin-build.log` | `cd yingqin-app && npm run build` | 构建成功 |

## 环境与隔离说明

- 验证环境：Windows（Git Bash）、Node v22.23.4（依赖 `engines >=24` 仅警告）；全部测试使用临时目录 SQLite / 内存 SQLite（`startRealServer` + `createMemoryDatabase`），未触碰任何真实家庭数据库或生产数据。
- 测试仅创建随机临时假账号/假人物，不含真实家庭信息、真实密码、真实 Token 或 API Key 明文（登录令牌为测试进程内临时签发）。
- 未修改 `yingqin-app` 页面/样式/组件/store/data；未合并 main、未部署。

---

## W13.1 补充证据（真实业务接入前可靠性补强）

- 代码/测试提交：`ef5424cf4b2eb539b375af33276a0da7215f13fd`（另见 PR #28 最新 head 的报告提交）
- 报告：`docs/ai-collaboration/W13_1_RELIABILITY_HARDENING_REPORT.md`

| 文件 | 命令 | 结果 |
| --- | --- | --- |
| `w131-npm-test.log` | 根目录 `npm test`（9 个测试文件，新增 `tests/w13-1-person-links.test.mjs`） | 77 / 77 通过，0 失败 |
| `w131-yingqin-vitest.log` | `cd yingqin-app && npx vitest run`（新增 `w13-real-api-scope.test.mjs` 9 项与 `restoreSession` 1 项） | 6 个文件、65 / 65 通过 |
| `w131-yingqin-build.log` | `cd yingqin-app && npm run build` | 构建成功 |

说明：W13.1 全部测试同样仅使用临时/内存 SQLite 与虚构测试账号；未修改 Muse 页面/组件/样式/store/data；未合并、未部署、未触碰真实数据。
