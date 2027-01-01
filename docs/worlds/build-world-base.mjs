// 构建「世界模型 · 底座」单文件世界：把 three.js r149 UMD、Rapier3d-compat(WASM base64 内嵌)
// 与 runtime（物理 / 时间轴 / 小镇）内嵌进模板，产出可离线打开的单文件 HTML。
// 用法：node docs/worlds/build-world-base.mjs
// three.min.js 放在 desktop/.tmp-run/three149/package/build/three.min.js（npm pack three@0.149.0 解出），
// rapier.cjs 放在 desktop/.tmp-run/rapier/package/dist/rapier.cjs（npm pack @dimforge/rapier3d-compat@0.21.0 解出），
// 也可用 MOE_THREE_MIN / MOE_RAPIER_CJS 环境变量指定路径。
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const threePath =
  process.env.MOE_THREE_MIN ||
  path.resolve(here, '../../desktop/.tmp-run/three149/package/build/three.min.js')
const rapierPath =
  process.env.MOE_RAPIER_CJS ||
  path.resolve(here, '../../desktop/.tmp-run/rapier/package/dist/rapier.cjs')
const tplPath = path.join(here, 'world-base.template.html')
const runtimePath = path.join(here, 'runtime/world-runtime.js')
const outPath = path.join(here, 'world-base.html')
const MARKS = {
  three: '/*__THREE_JS__*/',
  rapier: '/*__RAPIER_CJS__*/',
  runtime: '/*__WORLD_RUNTIME__*/',
}

function readInline(filePath, mark) {
  if (!fs.existsSync(filePath)) {
    console.error(`找不到 ${mark} 依赖：${filePath}`)
    process.exit(1)
  }
  // 内嵌脚本里不能出现 </script 字面量，否则会提前闭合标签
  return fs.readFileSync(filePath, 'utf-8').replace(/<\/script/gi, '<\\/script')
}

let html = fs.readFileSync(tplPath, 'utf-8')
for (const [key, mark] of Object.entries(MARKS)) {
  if (!html.includes(mark)) {
    console.error(`模板缺少占位符 ${mark}`)
    process.exit(1)
  }
}
const three = readInline(threePath, MARKS.three)
const rapier = readInline(rapierPath, MARKS.rapier)
const runtime = readInline(runtimePath, MARKS.runtime)
html = html
  .replace(MARKS.three, () => three)
  .replace(MARKS.rapier, () => rapier)
  .replace(MARKS.runtime, () => runtime)
fs.writeFileSync(outPath, html, 'utf-8')
console.log(
  `built ${outPath} (${Buffer.byteLength(html, 'utf-8')} bytes; three ${three.length}, rapier ${rapier.length}, runtime ${runtime.length} chars)`
)
