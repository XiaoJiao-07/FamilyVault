# M12.3 体验素材来源与授权记录

体验模式专用（虚构家庭「陈家」），与真实账户/数据库隔离，不含真实用户私人资料。

| 素材 | 来源 | 授权/说明 |
|---|---|---|
| p1–p4、p6–p8、p10–p13、p15（12 张） | 最初 Muse HTML 设计原稿 `ying-qin-kinvelin-uishe-ji.html` 内嵌的家庭摄影图 | 原稿素材，项目内有权复用；正式发布前须复核原始出处与肖像授权，必要时替换为已授权素材 |
| p5 湖边野餐、p9 划船去对岸、p14 老房子的窗、p16 春天的田野 | M12.3 阶段 AI 生成原创写实家庭摄影图 | 非真实人物、无第三方版权；生成图仅作演示，发布前建议换真实授权摄影 |
| avatar m1–m7 | 由原稿照片裁切（爷爷/奶奶/爸爸/妈妈取自 p1 全家福，我/堂姐取自 p12，妹妹取自 p11） | 与照片人物保持一致；同上，发布前复核授权 |

存放方式：GitHub 连接器快照推送仅支持 UTF-8 文本，二进制 JPEG 无法直接推送，
故素材以 data URI 保存在 `yingqin-app/src/assets/photos.js`（本地、离线可用、不依赖远程图床）。
WorkBuddy 接入时运行 `node yingqin-app/scripts/extract-photos.mjs` 可还原为
`public/photos/*.jpg`、`public/avatars/*.jpg` 文件，再把 `data.js` 的 `asset:`/`avatar:` 引用改回文件路径。

已删除几何图形占位图 `public/photos/p1.svg`–`p16.svg`（应用不再引用）。
