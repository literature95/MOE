// P1-5 文档同步门禁：校验 README 中"当前状态"断言数与测试实际运行通过数一致。
// 用法：node scripts/check-readme-numbers.mjs <test-out> <verify-out>
//   （pre-commit 先跑 test.js / verify-tools.js 并把输出落文件再传入；
//   源码统计不可靠——循环体内断言文本 1 处但运行时执行 N 次）
// 只校验文档正文的第一处数字（§6 验证章节 + 文件树注释），
// 历史更新日志里的快照数字（各阶段记录）不校验。任一不一致 → exit 1。
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

// 脚本位于 desktop/scripts/，README 在仓库根目录
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const [testOut, verifyOut] = process.argv.slice(2)

function parsePassCount(file, label) {
  if (!file || !fs.existsSync(file)) {
    console.warn(`  ~ 未提供 ${label} 输出文件，跳过该校验`)
    return null
  }
  const text = fs.readFileSync(file, 'utf-8')
  const m = text.match(/验证结果[：:]\s*(\d+)\s*通过/)
  if (!m) {
    console.warn(`  ~ ${label} 输出中未找到"通过"计数（测试可能失败或格式变化），跳过该校验`)
    return null
  }
  return Number(m[1])
}

const testCount = parsePassCount(testOut, 'test.js')
const verifyCount = parsePassCount(verifyOut, 'verify-tools.js')
const total = (testCount ?? 0) + (verifyCount ?? 0)

const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf-8')
let failed = false

const check = (label, found, expected) => {
  if (expected === null) return
  if (found === expected) {
    console.log(`  ✓ ${label}: ${found}`)
  } else {
    console.error(`  ✗ ${label}: README 写 ${found}，测试实际 ${expected}`)
    failed = true
  }
}

// §6 验证章节的"共 N 断言"句（README 改版删掉此句则跳过，不误伤）
// 反引号包裹的代码格式（`test.js`）与中文右括号（共 461））需在正则中兼容
const totalMatch = readme.match(/共\s*(\d+)\s*[）)]/)
if (totalMatch) check('总断言数（共 N 断言）', Number(totalMatch[1]), total)
else console.warn('  ~ README 未找到"共 N 断言"句，跳过总数校验')

// 第一处 test.js / verify-tools.js 断言数（文件树注释紧随其后，第一处即代表当前状态）
const tMatch = readme.match(/(?:test\.js|test\.ts)[`\s]*(\d+)[`\s]*断言/)
const vMatch = readme.match(/verify-tools\.js[`\s]*(\d+)[`\s]*断言/)
if (tMatch) check('test.js 断言数', Number(tMatch[1]), testCount)
else console.warn('  ~ README 未找到"test.js N 断言"句，跳过校验')
if (vMatch) check('verify-tools.js 断言数', Number(vMatch[1]), verifyCount)
else console.warn('  ~ README 未找到"verify-tools.js N 断言"句，跳过校验')

if (failed) {
  console.error('\n[check-readme-numbers] 失败：README 断言数与测试结果不一致，请同步 README（历史更新日志快照除外）')
  process.exit(1)
}
console.log('\n[check-readme-numbers] 通过')
