/**
 * Yingqin 品牌配置（M05 正式客户端迁移，来源 client/prototype/brand.js）
 * 品牌可替换：界面文案与 Logo 从此处读取。工程代号 FamilyVault 不变，
 * 不修改仓库名、包名、数据库名、API 路径、Cookie 名与既有本地存储键。
 */
export const BRAND = Object.freeze({
  brandName: 'Yingqin',
  brandChineseName: '映亲',
  brandTagline: 'Every generation. One story.',
  brandTaglineZh: '每一代人，共同书写一个故事。',
  brandIcon: new URL('./yingqin-icon.svg', import.meta.url).href,
  brandLogo: 'icon+wordmark',
  brandPrimaryColor: '#501A28',
  brandSecondaryColor: '#682337',
  brandActionColor: '#682337',
  brandAccentColor: '#C5A675',
  productName: 'AI Family Memory Platform',
  productNameZh: 'AI 家庭记忆与传承平台',
  /** Logo B「并肩」为已确认默认，A/C 保留可替换 */
  logoVariant: 'B',
  logoVariants: ['A', 'B', 'C'],
  aiName: 'Yingqin AI'
})

export default BRAND
