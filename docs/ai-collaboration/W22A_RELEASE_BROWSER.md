# W22A 发布浏览器验收修复

基线：ecd7f8986a3f01921c93b1a06663f36af457f0b5（W21B）。

- PR #38 built-app CI 53079198093 成功（115/115，W19/W20 浏览器验收通过）。此前 W20 重跑登录超时未复现，不据此宣布偶发问题已根治。
- CI 53079198036 的 build-and-smoke 失败点是 release-browser-e2e.test.mjs 的 spaNavigateToAbout：旧品牌精确定位「关于 FamilyVault」与实际首页「关于映亲」不符。其余断言（SPA 导航、URL、家庭名称、待同步任务、家庭隔离）保留原样。
- 仅修正旧文案，不改前端组件，不削弱测试；等待新提交 CI 复验。
- 不合并 main、不部署、不接触真实家庭数据。
