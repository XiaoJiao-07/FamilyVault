/**
 * Yingqin 暂定品牌配置（R50 原型）
 * ---------------------------------------------------------------------------
 * 品牌可替换：所有界面文案、Logo 组件与文档标题都从此处读取，不在组件内硬编码
 * 品牌名称。替换品牌时只需修改本文件 + client/prototype/assets/yingqin-icon.svg
 * 以及设计令牌中的品牌色（styles/tokens.css）。
 *
 * 工程隔离：本配置只作用于原型入口（client/prototype），不修改仓库名、包名、
 * 数据库名、API 路径、Cookie 名、本地存储键与 FamilyVault 工程代号。
 */

export const BRAND = Object.freeze({
  /** 正式英文品牌字标：首字母 K 大写，其余小写，禁止随意更改拼写 */
  brandName: 'Yingqin',
  /** 暂定中文名称（辅助品牌信息，不强制与英文同时出现） */
  brandChineseName: '映亲',
  /** 英文宣传语 */
  brandTagline: 'Every generation. One story.',
  /** 中文宣传语 */
  brandTaglineZh: '每一代人，共同书写一个故事。',
  /** 品牌图标（可替换为正式 Logo 评审后的资源） */
  brandIcon: new URL('./assets/yingqin-icon.svg', import.meta.url).href,
  /** Logo 组合方式：icon + 文字字标 */
  brandLogo: 'icon+wordmark',
  /** 主品牌色：Burgundy 950（深底、压暗层） */
  brandPrimaryColor: '#501A28',
  /** 界面主色：Burgundy 900（侧边栏、主要品牌面） */
  brandSecondaryColor: '#682337',
  /** 辅助品牌色：Burgundy 800（主要操作按钮） */
  brandActionColor: '#682337',
  /** 极少量使用的香槟金装饰色 */
  brandAccentColor: '#C5A675',
  /** 产品定位 */
  productName: 'AI Family Memory Platform',
  productNameZh: 'AI 家庭记忆与传承平台',
  productStage: 'R51 UI Integration · 暂定品牌',
  /** Logo 方向：A 汇流 / B 并肩（默认）/ C 家书，可替换 */
  logoVariant: 'B',
  logoVariants: ['A','B','C'],
  aiName: 'Yingqin AI'
})

export default BRAND
