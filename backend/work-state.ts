// 工作模式运行状态：记录每个输入文档上一次成功运行时的输入、摘要与修改文件，
// 用于自动判断本次是「全量分析」还是「仅分析改动（增量）」。
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'

export type WorkAnalysisMode = 'full' | 'incremental'

export interface WorkRunState {
  input: string
  summary: string
  changed: string[]
  mode: WorkAnalysisMode
  at: string
}

export interface LineDiff {
  identical: boolean
  added: string[]
  removed: string[]
  changedChars: number
  addedChars: number
  removedChars: number
}

export interface AnalysisDecision {
  mode: WorkAnalysisMode
  reason: string
  diff?: LineDiff
}

let _stateDir = path.join(os.homedir(), '.moe-agent', 'work-runs')

/** 测试重定向状态目录（传 null 恢复默认） */
export function setWorkStateDir(dir: string | null): void {
  _stateDir = dir || path.join(os.homedir(), '.moe-agent', 'work-runs')
}

export function getWorkStateDir(): string {
  return _stateDir
}

function normalizePath(absPath: string): string {
  const resolved = path.resolve(absPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function stateFileOf(inputAbs: string): string {
  const hash = crypto.createHash('sha1').update(normalizePath(inputAbs)).digest('hex')
  return path.join(_stateDir, `${hash}.json`)
}

export function loadWorkState(inputAbs: string): WorkRunState | null {
  try {
    const raw = fs.readFileSync(stateFileOf(inputAbs), 'utf-8')
    const parsed = JSON.parse(raw) as Partial<WorkRunState>
    if (parsed && typeof parsed.input === 'string') {
      return {
        input: parsed.input,
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
        changed: Array.isArray(parsed.changed) ? parsed.changed.map(String) : [],
        mode: parsed.mode === 'incremental' ? 'incremental' : 'full',
        at: typeof parsed.at === 'string' ? parsed.at : '',
      }
    }
  } catch (_e) {
    /* 不存在/损坏视为首次运行 */
  }
  return null
}

export function saveWorkState(inputAbs: string, state: WorkRunState): void {
  try {
    fs.mkdirSync(_stateDir, { recursive: true })
    fs.writeFileSync(stateFileOf(inputAbs), JSON.stringify(state), 'utf-8')
  } catch (e) {
    console.warn('[work-state] save failed:', (e as Error).message)
  }
}

/** 基于公共前后缀的行级 diff（足够定位一次编辑的增删行，避免引入依赖） */
export function computeLineDiff(prevText: string, nextText: string): LineDiff {
  if (prevText === nextText) {
    return { identical: true, added: [], removed: [], changedChars: 0, addedChars: 0, removedChars: 0 }
  }
  const prevLines = prevText.split(/\r?\n/)
  const nextLines = nextText.split(/\r?\n/)
  let prefix = 0
  while (prefix < prevLines.length && prefix < nextLines.length && prevLines[prefix] === nextLines[prefix]) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < prevLines.length - prefix &&
    suffix < nextLines.length - prefix &&
    prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix++
  }
  const removed = prevLines.slice(prefix, prevLines.length - suffix)
  const added = nextLines.slice(prefix, nextLines.length - suffix)
  const addedChars = added.reduce((n, l) => n + l.length, 0)
  const removedChars = removed.reduce((n, l) => n + l.length, 0)
  return {
    identical: false,
    added,
    removed,
    changedChars: addedChars + removedChars,
    addedChars,
    removedChars,
  }
}

const FULL_KEYWORDS = /重新分析|全部重写|整体重写|重新生成|重做|从头|全量|重新整理|全部重新|重新全量/

/** 把行级 diff 格式化为可注入模型上下文的文本 */
export function formatLineDiff(diff: LineDiff): string {
  const cap = (arr: string[]) => {
    const lines = arr.slice(0, 120).map((l) => l.trimEnd())
    if (arr.length > 120) lines.push(`...（另有 ${arr.length - 120} 行省略）`)
    return lines
  }
  const added = cap(diff.added)
  const removed = cap(diff.removed)
  return (
    `新增/修改后的行：\n${added.length ? added.map((l) => `+ ${l}`).join('\n') : '(无)'}\n` +
    `删除/修改前的行：\n${removed.length ? removed.map((l) => `- ${l}`).join('\n') : '(无)'}`
  )
}

/**
 * 自动判定分析模式：
 * - 全量：首次运行、输入无变化的手动重跑、改动较大（>30% 且 >60 字符，或新增>500 字符）、
 *   或新增内容包含「重新分析/全部重写/从头/全量」等明确要求。
 * - 增量：同一输入文档的少量修改（改错别字、改一条要求/名称等），只处理 diff。
 */
export function decideAnalysisMode(prev: WorkRunState | null, inputText: string): AnalysisDecision {
  if (!prev || !prev.input) return { mode: 'full', reason: '首次分析该输入文档' }
  const diff = computeLineDiff(prev.input, inputText)
  if (diff.identical) return { mode: 'full', reason: '输入未变化，重新全量分析', diff }
  const maxLen = Math.max(prev.input.length, inputText.length, 1)
  const addedText = diff.added.join('\n')
  if (FULL_KEYWORDS.test(addedText)) {
    return { mode: 'full', reason: '输入包含重新分析/全部重写类指令', diff }
  }
  if (diff.changedChars > 500 || diff.addedChars > 500) {
    return { mode: 'full', reason: `输入改动较大（${diff.changedChars} 字符变化）`, diff }
  }
  if (diff.changedChars > 60 && diff.changedChars / maxLen > 0.3) {
    return { mode: 'full', reason: `输入改动比例较大（${Math.round((diff.changedChars / maxLen) * 100)}%）`, diff }
  }
  return { mode: 'incremental', reason: `仅少量改动（${diff.changedChars} 字符变化）`, diff }
}
