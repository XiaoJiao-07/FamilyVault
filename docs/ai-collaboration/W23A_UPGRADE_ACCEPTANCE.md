# W23A 发布升级验收修复

- W22A CI 53082816211 build-and-smoke 已越过旧品牌浏览器断言；下一失败为旧升级脚本硬编码 Schema v4，实际仓库已升级到 v5。
- W22B Yingqin built-app 53083146579 成功，明确通过 W20 草稿/断网恢复与 W22B 真实媒体备份浏览器验收。
- 修正升级验收的旧版版本、迁移次数与日志文案，新增 v5 persons/person_account_links/person_relationships/personal_aliases/kinship_migration_audit 与身份/私人称呼字段检查；原有旧数据、媒体哈希、幂等性及不兼容版本 99 原库字节不变检查保留。
- 临时真实服务进程与 v1 SQLite fixture 本地 node scripts/upgrade-acceptance.mjs 6/6 通过（新 CI 待验）。未改 Schema、业务代码、main 或生产数据。
