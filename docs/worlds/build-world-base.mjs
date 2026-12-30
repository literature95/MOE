// 构建「世界模型 · 底座」单文件世界：把 three.js r149 UMD 构建内嵌进模板，产出可离线打开的单文件 HTML。
// 用法：node docs/worlds/build-world-base.mjs
// three.min.js 放在 desktop/.tmp-run/three149/package/build/three.min.js（npm pack three@0.149.0 解出），
// 也可用 MOE_THREE_MIN 环境变量指定路径。
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const threePath =
  process.env.MOE_THREE_MIN ||
  path.resolve(here, '../../desktop/.tmp-run/three149/package/build/three.min.js')
const tplPath = path.join(here, 'world-base.template.html')
const outPath = path.join(here, 'world-base.html')
const MARK = '/*__THREE_JS__*/'

if (!fs.existsSync(threePath)) {
  console.error(`找不到 three.min.js：${threePath}`)
  process.exit(1)
}
const tpl = fs.readFileSync(tplPath, 'utf-8')
if (!tpl.includes(MARK)) {
  console.error(`模板缺少占位符 ${MARK}`)
  process.exit(1)
}
// 内嵌脚本里不能出现 </script 字面量，否则会提前闭合标签
const lib = fs.readFileSync(threePath, 'utf-8').replace(/<\/script/gi, '<\\/script')
const html = tpl.replace(MARK, () => lib)
fs.writeFileSync(outPath, html, 'utf-8')
console.log(`built ${outPath} (${Buffer.byteLength(html, 'utf-8')} bytes, three.min.js ${lib.length} chars)`)
