# 映亲 Yingqin · M12 完整应用（前端）

每一代人，共同书写一个故事。Every generation. One story.

以原始设计稿 `ying-qin-kinvelin-uishe-ji.html`（方案 B 轻量科技、Logo B「并肩」酒红方形、白侧边栏、手机五栏底栏）为唯一视觉基准的完整可交互 Vue 前端。桌面与手机独立布局，25 项功能均有入口、页面与详情；无后端功能以明确标识的体验模式（Mock）实现完整交互，与真实账户/数据库隔离。

## 本地启动（Windows / macOS / Linux）

需要 Node 20+（推荐 24）。

```bash
cd yingqin-app
npm install
npm run dev
```

打开 http://127.0.0.1:5275/ ，点「进入体验模式（虚构家庭）」即可完整体验。手机同局域网打开启动日志里的 Network 地址。`Ctrl+C` 停止。

Windows 一键：双击 `start-yingqin-m12.cmd`。

构建与测试：`npm run build`、`npm test`（Vitest 组件挂载/路由/联动测试 14 项）。

## 结构

- `src/data.js` Mock 数据层（虚构三代家庭，演示照片为 Unsplash 素材，正式发布前替换为已授权素材）
- `src/store.js` Pinia 状态层，体验数据本地持久化（localStorage），可一键重置/清除
- `src/lib/` IndexedDB 上传存储、家族图谱布局与关系管理纯函数
- 上传照片/视频存本机 IndexedDB，刷新后仍可查看；设置中可清除体验数据
- `src/router.js` 全部路由（Hash 路由，静态托管可直接打开）
- `src/components/` BrandMark（原稿 Logo B）、Icon（统一线性图标）、PhotoViewer
- `src/views/` Auth / Home / Album / People / Memory / Ai / System
- `src/styles/app.css` 设计令牌与组件样式（原稿色值：酒红 #682337、背景 #FBFBFD、次级文字 #4E4E52 等），含深色模式与大字模式

## 真实 / 模拟边界

本阶段不接真实后端：登录、上传、录音、AI、保存均为本地模拟并在界面标识；不上传家庭数据、不调用付费 AI。WorkBuddy 后续按 `docs/ai-collaboration/M12_API_REQUIREMENTS.md` 替换数据服务层，不重新设计页面。
