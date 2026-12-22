#!/usr/bin/env node
// 六时钟延迟 replay：打印 ~/.moe/timing/actions.jsonl 的耗时表与 p50/p95 汇总
// 用法：npm run timing:replay [-- --limit 30 --clear --json <file>]
import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const timing = await import(pathToFileURL(path.join(root, 'dist', 'backend', 'timing.js')).href)

const args = process.argv.slice(2)
const get = (flag, fallback) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const limit = Math.min(2000, Math.max(1, Number(get('--limit', '30')) || 30))
const customPath = get('--file', '')
if (customPath) process.env.MOE_TIMING_PATH = customPath

if (args.includes('--clear')) {
  timing.clearTimings()
  console.log('已清空延迟日志')
  process.exit(0)
}

const records = timing.readTimings(limit)
const table = timing.formatReplay(records, limit)
if (args.includes('--json')) {
  const out = get('--json', '')
  if (out) fs.writeFileSync(out, JSON.stringify({ records, stats: timing.summarizeTimings(records) }, null, 2))
}
console.log(table)
