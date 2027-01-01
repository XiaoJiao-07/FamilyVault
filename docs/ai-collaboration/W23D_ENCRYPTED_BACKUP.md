# W23D · 加密离线快照（实验性运维工具）

W23C #43 CI 53112609197 成功（18 成功、1 按设计跳过），实际 build-and-smoke 日志含隔离恢复与旧令牌 401、重新登录、旧/新数据及原始 PNG 校验通过，升级验收 7/7。

新增 Node 内置 crypto 的 AES-256-GCM 分文件认证加密；随机 96 位 nonce、128 位认证标签、独立随机 32 字节原始密钥，清单加密、文件编号与快照随机 ID 绑定到 AAD；媒体流式处理，不将整库加载进加密缓冲区。每文件上限 32 GiB、清单上限 16 MiB、最多 100000 项，超限明确拒绝。源快照先后校验，密文独占创建，清单最后写。错密钥、篡改、交换、缺失、额外文件、非法路径均拒绝。解密仅到受限临时目录，完整验证后调用 W23C 撤销历史会话的恢复流程；不会覆盖已有目录。

    node scripts/w23-encrypted-backup.mjs keygen /private/keys/backup.key
    node scripts/w23-encrypted-backup.mjs seal /private/snapshot /private/sealed /private/keys/backup.key --offline-confirmed
    node scripts/w23-encrypted-backup.mjs restore /private/sealed /private/restored /private/keys/backup.key --offline-confirmed

密钥必须单独备份、严格限制访问，不进 Git、不与密文同一存储账户，不打印或传参密钥内容；丢失密钥无法解密。Windows ACL 需运维预设；原快照、恢复目录和解密临时文件仍是明文，必须位于访问受限的加密卷，删除临时文件不等于安全擦除；中断可能残留，需隔离清理。加密不隐藏文件数量、大小和时间，不防整份旧快照回滚，不提供端到端加密或密钥托管、自动轮换、异地传输、完整断电持久性保证。仅可信运维停机操作，不新增用户下载整库权限；失败的输出不得用于恢复。密文目录是未来独立存储副本的输入，不自动购买、配置或上传云端服务。

新增 3 个合成 fixture 专项（加密恢复、旧会话撤销、源不变、错密钥/篡改/交换/额外文件拒绝、路径与密钥隔离）；当前提交前语法检查，实际新测试等待 CI。不声称本轮加密已通过生产环境验收。无 UI、main、真实数据变更。
