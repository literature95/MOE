// P2 工程质量：棘轮基线（参考 Orca 的 config/*-baseline.txt）——只允许下降，不允许悄悄上升。
// 用法：node scripts/check-baselines.mjs [--update]
//   - 默认：统计 src/ 与 backend/ 的若干工程指标，超过 baselines.json 记录即 exit 1
//   - --update：把当前值写入 baselines.json（需在评审中说明为何允许上升）
// 指标：最大源文件行数、超过 800 行的文件数、any 类型数、missions 模块里的 process.env 直读次数。
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const baselineFile = path.join(here, 'baselines.json')
const update = process.argv.includes('--update')

function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (['node_modules', 'dist', '.git'].includes(e.name)) continue
      walk(p, exts, out)
    } else if (exts.some((x) => p.endsWith(x))) {
      // 生成器产出的数据文件（如 providers.generated.ts）禁止手改，体积随数据量增长，不计入手写源码棘轮
      if (e.name.endsWith('.generated.ts')) continue
      out.push(p)
    }
  }
  return out
}

const files = [
  ...walk(path.join(root, 'src'), ['.ts', '.tsx']),
  ...walk(path.join(root, 'backend'), ['.ts']),
]

let maxLines = 0
let maxFile = ''
let filesOver800 = 0
let anyTypeCount = 0
let envInMissions = 0
for (const f of files) {
  const text = fs.readFileSync(f, 'utf-8')
  const lines = text.split(/\r?\n/).length
  if (lines > maxLines) {
    maxLines = lines
    maxFile = path.relative(root, f).replace(/\\/g, '/')
  }
  if (lines > 800) filesOver800++
  const anyMatches = text.match(/:\s*any\b|as\s+any\b/g)
  if (anyMatches) anyTypeCount += anyMatches.length
  if (f.startsWith(path.join(root, 'backend', 'missions'))) {
    const envMatches = text.match(/process\.env/g)
    if (envMatches) envInMissions += envMatches.length
  }
}

const current = {
  maxSourceFileLines: maxLines,
  maxSourceFile: maxFile,
  filesOver800Lines: filesOver800,
  anyTypeCount,
  processEnvInMissions: envInMissions,
}

if (update) {
  fs.writeFileSync(baselineFile, JSON.stringify(current, null, 2) + '\n', 'utf-8')
  console.log('[check-baselines] 已更新基线：', current)
  process.exit(0)
}

if (!fs.existsSync(baselineFile)) {
  console.error('[check-baselines] 缺少 baselines.json，请先运行 node scripts/check-baselines.mjs --update')
  process.exit(1)
}
const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf-8'))

// 行数/计数类指标：当前值 > 基线 即失败（棘轮只允许下降）
const ratchet = [
  ['maxSourceFileLines', '最大源文件行数', maxLines, baseline.maxSourceFileLines],
  ['filesOver800Lines', '超过 800 行的源文件数', filesOver800, baseline.filesOver800Lines],
  ['anyTypeCount', 'any 类型出现次数', anyTypeCount, baseline.anyTypeCount],
  ['processEnvInMissions', 'missions 模块 process.env 直读次数', envInMissions, baseline.processEnvInMissions],
]

let failed = false
for (const [key, label, cur, base] of ratchet) {
  const limit = typeof base === 'number' ? base : 0
  if (cur <= limit) {
    console.log(`  ✓ ${label}: ${cur}（基线 ${limit}）`)
  } else {
    console.error(`  ✗ ${label}: ${cur} 超过基线 ${limit}（${key}）`)
    failed = true
  }
}
console.log(`  · 当前最大文件：${maxFile}（${maxLines} 行）`)

if (failed) {
  console.error(
    '\n[check-baselines] 失败：指标较基线上升。请拆分文件 / 收敛写法；确需上升请评审后运行 node scripts/check-baselines.mjs --update 并提交 baselines.json 变更'
  )
  process.exit(1)
}
console.log('\n[check-baselines] 通过')
