# W23B · 停机整库与原始媒体快照（实验性运维工具）
 
基线：W23A #41，CI 53083576471 success（18 成功，API24 模拟器按设计跳过）。#40 Yingqin 浏览器验收 15/15、前端 115/115。
 
## 范围和安全边界
 
仅用于拥有服务器文件系统权限的可信运维人员；不是家庭用户导出，不新增 HTTP 接口，不将跨家庭数据、私有称呼、账号密码摘要、会话或未公开内容交给家庭管理员。使用 Node 24/26 内置 node:sqlite，只读检查 SQLite v5，不改变应用 Schema 和正常启动流程。快照保存原数据库文件的完整字节、media_files 登记的原始文件、media-archive 中的历史内容校验副本。未登记的孤立 uploads 文件、.bak、外部配置、密钥、浏览器本地草稿不在范围内；非标准数据路径尚不支持。现阶段未加密，不能上传公开仓库或 CI artifact；必须在受信任、访问受限的加密存储卷中操作。Windows 目录 ACL 由运维预先配置；POSIX 新目录 0700、文件 0600。普通 SHA-256 清单只检出不一致，不防同时修改清单和数据。
 
## 用法（仅合成测试数据或获授权的停机维护）
 
必须手工停止服务、暂停所有写入和自动重启，确认没有其他进程使用数据目录。锁文件、恢复标记、SQLite journal/WAL/SHM 等检查只是额外防误用，不替代停机，也不对抗并发恶意修改。使用已存在的私有目标父目录，目标目录必须不存在；原目录为 database.sqlite、uploads、media-archive 的标准布局。
 
    node scripts/w23-offline-backup.mjs create /path/to/offline-data /private/new-snapshot --offline-confirmed
    node scripts/w23-offline-backup.mjs verify /private/new-snapshot
 
先检查数据库版本、必要表、SQLite integrity_check / foreign_key_check，再逐个读取原始媒体 SHA-256 与长度、历史归档路径哈希；复制时逐项校验，复制完成后重新检查源和目标，最后独占创建清单。目标不可覆盖；失败保留未确认输出，必须丢弃或隔离后使用全新目录重试，不能当有效快照。当前不是断电持久性或异地容灾保证。校验返回文件计数和大小，不打印私人数据。
 
## 验证与下一步
 
本地 Node 22.16.0（实验性 node:sqlite）临时合成 SQLite v5 结构 fixture 专项 7/7 通过：原库字节不变、原始媒体及历史归档、拒绝覆盖、缺失文件、错误哈希、锁、篡改、路径逃逸、符号链接、错误版本。fixture 不等于完整生产 Schema 或真实服务恢复。本提交将专项纳入 root npm test，Node 24/26 与 Windows CI 待验证。
 
严禁把快照直接作为在线生产数据库启动：其中包含历史认证会话，必须先实现新目录隔离恢复、强制撤销旧会话、重新配置密钥、真实应用登录及照片录音/人物/故事复核。加密副本、异地存放与恢复演练未完成。本轮不运行真实用户数据，不合并 main，不部署。
