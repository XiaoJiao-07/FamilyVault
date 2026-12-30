# 正式客户端集成方案（M03 附带交付，只制定方案不迁移）

## 1. 现有 client/src 与 client/prototype 差异
| 维度 | client/src（正式） | client/prototype（映亲新 UI） |
| --- | --- | --- |
| 入口/构建 | `client/index.html` + 主 Vite 构建，PWA precache、Capacitor | 独立 `vite.config.js`，产物 `dist-prototype`，不进生产构建 |
| 路由 | welcome/login/isolation-failure/home/interview/graph/map/capsule/heirloom/timeline/stories/places/about/search/archive | login + AppShell 子路由 home/albums/album/members/graph/capsule/archive/memory/trash/settings |
| 独有功能 | AI 采访、故事、地图、时间线、传家宝、地点（正式独有） | 共享相册四页+手机五页新视觉、深色主题、方案 B 设计系统 |
| 状态 | Pinia + 各 utils（api/authTransport/sessionGuard/sessionSync/storage） | `lib/store.js` 单文件 reactive，家庭数据只在内存 |
| 共享层 | `utils/api.js`、`services/albums.js` 已被原型经 `@` 别名复用 | 同左，未自建认证/请求层 |

## 2. 路由、认证、会话隔离及存储复用
- 认证/会话：继续以正式 `utils/api.js` + sessionGuard/sessionSync 为唯一实现，原型不带入第二套；
  集成时原型页面改 import 正式层（现状已是如此，迁移成本低）。
- 路由：正式 router 为主干，新页面以子路由挂入 AppShell 等价外壳；保留 isolation-failure 守卫，
  原型 `router.js` 的 restoreSession 守卫逻辑与正式守卫合并时以正式为准，逐条对照测试。
- 存储：token/user 沿用正式 localStorage 键与清理守卫；家庭业务数据保持内存态，
  切换家庭/退出/401 时 resetWorkspace 清空（原型已有，迁移时保留并加回归测试）。
- 媒体：签名 URL、家庭隔离、expectedFamilyId 校验全部沿用后端与 albums service，不放宽。

## 3. 保留采访、故事等已有功能
- InterviewPage/StoriesPage/MapPage/TimelinePage/HeirloomPage/PlacesPage 原样保留在正式路由下，
  仅换外壳导航入口；采访可靠性（M01 冻结专项）代码不触碰，集成 PR 不得混入其修改。
- 导航信息架构需产品负责人确认：桌面侧边栏与手机五栏（首页/相册/AI/记忆/我的）中
  采访与故事的归属（建议记忆中心下二级入口，AI 未上线前不占一级位）。

## 4. 统一桌面与手机构建
- 单一 Vite 构建、单入口，响应式断点 ≥1024 桌面外壳 / <1024 手机外壳（现状原型已如此）。
- 设计令牌 `styles/tokens.css` 与 i18n 迁入正式 `styles/` 与语言包，删除 prototype 独立 config。
- PWA precache 清单需重新核对新页面 chunk；Capacitor 安全区变量在双端共用。

## 5. 集成顺序及回滚
1. 先迁设计令牌/i18n/纯函数 lib（albumView 等）+ 测试，零行为变化。
2. 再迁相册四页+手机五页到正式路由（feature flag 控制入口，默认关）。
3. 外壳切换（AppShell）单独 PR，采访/故事入口回归全量跑通后开 flag。
4. 删除 prototype 目录与独立构建脚本，更新 CI 与预览指南。
- 回滚：每步独立 PR 可 revert；flag 关闭即回旧入口；不涉及数据迁移，无数据库回滚。
- 门禁：client/根测试、构建、verify、浏览器验收脚本五视口截图，缺一不合并。

## 6. M04 补充：隔离与队列不变量（集成时必须保留）
- 入队绑定 workspace 代际+familyId：异步哈希/上传/关联任一步发现家庭已切换即丢弃，
  关联请求 expectedFamilyId 用条目所属家庭而非当前家庭。
- 上传并发计数只由启动/finally 配对维护，取消队列不清零计数（防负数突破并发上限）；
  取消排队项立即补位。
- resetWorkspace 自增 workspaceEpoch，外壳以 epoch+path 为页面 key 重挂载，
  切家庭/退出/会话失效后旧预览、搜索、选择状态彻底清空；集成到正式外壳时保留等价机制。
- 照片媒体身份统一 photoIdentity（mediaId 数值归一→media.id→filename→条目 id），
  分组/往年今日/预览共用；预览集合 = 分组展平顺序，不用服务端原始顺序。
- 集成验收新增：哈希中切家庭、上传中退出、预览打开时切家庭、往年今日同媒体多条目，
  四个场景进浏览器验收脚本与单元测试后再开 flag。
