/**
 * R51.1 · 从 Muse 原始 HTML 的内联 <style> 中提取桌面首页所需规则，生成
 * client/prototype/muse/muse-home.css。
 * 规则：属性声明逐字保留；仅在每个选择器前加 `.muse-app` 作用域前缀（解决样式冲突），
 * 并追加文件末尾“工程适配”区块（见输出文件注释）。
 */
import fs from 'node:fs'

const SRC = process.argv[2] || 'C:/Users/16560/Desktop/muse/ying-qin-kinvelin-uishe-ji.html'
const OUT = process.argv[3] || 'client/prototype/muse/muse-home.css'
const html = fs.readFileSync(SRC, 'utf8')
const css = html.match(/<style[^>]*>([\s\S]*?)<\/style>/)[1]
const lines = css.split('\n')

// 行号来自提取出的 muse-style.css：2-8 设计变量；9-16 基础重置；66-190 产品令牌与桌面首页组件
const ranges = [[2, 8], [9, 16], [66, 190]]
const raw = ranges.map(([a, b]) => lines.slice(a - 1, b).join('\n')).join('\n')

const chunks = []
let depth = 0
let buf = ''
for (const ch of raw) {
  buf += ch
  if (ch === '{') depth += 1
  else if (ch === '}') {
    depth -= 1
    if (depth === 0) { chunks.push(buf); buf = '' }
  }
}
if (buf.trim()) chunks.push(buf)

function prefixSelector(sel) {
  const s = sel.trim()
  if (!s) return ''
  if (s === ':root' || s === '.app') return '.muse-app'
  if (s === 'html') return ''
  if (s === '*') return '.muse-app, .muse-app *'
  if (s === 'body') return '.muse-app'
  return `.muse-app ${s}`
}

const out = []
for (const chunk of chunks) {
  const brace = chunk.indexOf('{')
  if (brace < 0) continue
  // 原稿在部分规则前有行内注释（如 /* desktop frame */），需剥离后再加前缀，
  // 否则注释会混入选择器文本（如 `.muse-app /* desktop frame */ .desk`，语义等价但不可审计）
  const head = chunk
    .slice(0, brace)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .trim()
  const body = chunk.slice(brace + 1, chunk.lastIndexOf('}'))
  if (head.startsWith('@')) {
    // 本段不含 @ 规则；若出现则原样保留并提示
    out.push(chunk.trim())
    continue
  }
  const selectors = head.split(',').map((s) => prefixSelector(s)).filter(Boolean)
  if (!selectors.length) continue
  let decls = body
  if (head === 'body') {
    decls = decls.replace(/padding-bottom:[^;]+;?/g, '').trim()
  }
  out.push(`${selectors.join(', ')} {${decls}}`)
}

const adaptations = `
/* ==========================================================================
   R51.1 工程适配（非视觉设计改动，仅解决实时应用运行所需）
   1. .desk 原稿为固定 1440×1024 画布；实时应用中改为流体宽度、最小高度 100vh；
   2. .content 原稿 overflow:hidden（画布裁切）；实时页面允许纵向滚动；
   3. 原稿 button 默认 min-height:36px 作用于所有按钮；.search / .fam-switch / .icon-btn / .edit
      为整行/圆形点击区域，按原稿实际渲染盒模型还原（padding 已决定高度），避免撑高布局。
   ========================================================================== */
.muse-app {
  display: flex;
  width: 100%;
  min-height: 100vh;
  overflow-x: hidden;
  /* 原稿 body 未声明 line-height / font-size，浏览器默认 16px + normal；
     本项目全局 base.css 设为 15px / 24px，这里恢复为原稿的继承值 */
  font-size: 16px;
  line-height: normal;
}
/* MediaImage 组件自带占位底色；原稿 img 无背景色，首页统一交由 .ph / .cover 提供底色 */
.muse-app img.media-img {
  background: transparent;
}
.muse-app .content {
  overflow: visible;
  min-width: 0;
}
.muse-app button {
  font-size: 13.3333px;
}
.muse-app button.search,
.muse-app button.fam-switch,
.muse-app button.icon-btn,
.muse-app a.edit {
  min-height: 0;
}
.muse-app button.search {
  border: 0;
  text-align: left;
  cursor: pointer;
}
.muse-app .nav a.off {
  cursor: default;
}
.muse-app .rail-empty {
  color: var(--sub);
  font-size: 13px;
  line-height: 1.6;
  padding: 2px 0;
}
/* 4. 真实数据为空时的占位封面：沿用 .cover 尺寸/圆角，改为浅色底避免伪造照片 */
.muse-app .cover--empty {
  background: var(--tint);
}
.muse-app .cover--empty figcaption {
  position: static;
  height: 100%;
  box-sizing: border-box;
  padding: 28px;
  color: var(--ink);
  background: none;
  align-items: center;
  justify-content: space-between;
}
.muse-app .cover--empty figcaption b {
  font-size: 20px;
}
.muse-app .cover--empty figcaption span {
  color: var(--sub);
  opacity: 1;
  display: block;
  margin-top: 6px;
}
.muse-app .cover--empty .edit {
  background: var(--primary);
  color: #fff;
  margin-left: 0;
}
`

fs.mkdirSync('client/prototype/muse', { recursive: true })
fs.writeFileSync(
  OUT,
  `/* 由 r51-evidence/extract-muse-home-css.mjs 从 Muse 原始 HTML 内联样式自动提取生成。\n   来源：ying-qin-kinvelin-uishe-ji.html（桌面首页）\n   规则声明逐字保留；选择器统一加 .muse-app 作用域前缀。 */\n` +
  out.join('\n') + '\n' + adaptations
)
console.log('rules:', out.length, 'bytes:', fs.statSync(OUT).size)
