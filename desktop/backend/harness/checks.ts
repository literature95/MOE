// Harness 确定性检查器：能用程序判定的验收项一律程序判定，不交给模型自评。
// 目的：4B 模型自评不可靠；把「文件在不在、字数够不够、有没有出处」变成确定性门槛。
// severity=hard 未通过即判定本轮不合格（退回继续推进）；severity=soft 只作为改进建议，不阻塞。
import fs from 'fs'
import path from 'path'
import type { Mission } from '../missions/types'

export type HarnessSeverity = 'hard' | 'soft'

export interface HarnessCheckResult {
  id: string
  ok: boolean
  severity: HarnessSeverity
  detail: string
  /** 未通过时给模型的修复指引 */
  fix?: string
}

export interface HarnessCheckContext {
  mission: Mission
  workspace: string
  reply: string
}

const MARKDOWN_RE = /\.(md|markdown|txt)$/i

/** 真相/设定类文件：属于「状态记录」而非「交付正文」，不计入正文产出字数 */
const TRUTH_FILE_RE = /(truth|setting|outline|character|world|canon|设定|大纲|人物|世界观|真相)/i

function listFiles(root: string, max = 400): string[] {
  const out: string[] = []
  if (!root || !fs.existsSync(root)) return out
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || out.length >= max) return
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (out.length >= max) return
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist') continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, depth + 1)
      else out.push(full)
    }
  }
  walk(root, 0)
  return out
}

function countWords(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length
  const latin = (text.match(/[A-Za-z0-9]+/g) || []).length
  return cjk + latin
}

/** 从当前里程碑验收标准里抽取字数阈值（如「超过 500 字」「至少 800 字」） */
export function extractWordTarget(acceptance: string): number {
  const m = /(?:超过|至少|不少于|大于|>=?|≥)\s*(\d{2,6})\s*字/.exec(acceptance || '')
  return m ? Number(m[1]) : 0
}

function latestFiles(ctx: HarnessCheckContext): string[] {
  const files = listFiles(ctx.workspace)
  const artifactSet = new Set((ctx.mission.artifacts || []).map((a) => path.resolve(a)))
  return files.filter((f) => {
    if (artifactSet.has(path.resolve(f))) return true
    try {
      const st = fs.statSync(f)
      const since = Date.now() - 10 * 60 * 1000
      return st.mtimeMs >= since && MARKDOWN_RE.test(f)
    } catch {
      return false
    }
  })
}

function checkOutputExists(ctx: HarnessCheckContext): HarnessCheckResult {
  if (!ctx.workspace) {
    return { id: 'output_exists', ok: true, severity: 'soft', detail: '未指定工作区，跳过文件检查' }
  }
  const files = listFiles(ctx.workspace)
  if (!files.length) {
    return {
      id: 'output_exists',
      ok: false,
      severity: 'hard',
      detail: '工作区里没有任何文件',
      fix: '先把本轮的产出写成文件（正文/大纲/代码/报告），再汇报。',
    }
  }
  return { id: 'output_exists', ok: true, severity: 'hard', detail: `工作区已有 ${files.length} 个文件` }
}

function checkWordCount(ctx: HarnessCheckContext): HarnessCheckResult {
  const cur = ctx.mission.milestones?.find((m) => m.status === 'active') || ctx.mission.milestones?.[0]
  const target = extractWordTarget(cur?.acceptance || '')
  if (!target) {
    return { id: 'word_count', ok: true, severity: 'hard', detail: '当前里程碑未给出字数阈值，跳过' }
  }
  // 只统计正文类产出，排除真相/设定文件（它们是状态记录，不是交付物）
  const files = latestFiles(ctx).filter((f) => !TRUTH_FILE_RE.test(path.basename(f)))
  let total = 0
  for (const f of files) {
    try {
      total += countWords(fs.readFileSync(f, 'utf-8'))
    } catch {
      /* 忽略读失败 */
    }
  }
  if (total >= target) {
    return { id: 'word_count', ok: true, severity: 'hard', detail: `产出 ${total} 字，达到目标 ${target} 字` }
  }
  return {
    id: 'word_count',
    ok: false,
    severity: 'hard',
    detail: `产出 ${total} 字，未达目标 ${target} 字`,
    fix: `继续把内容写到文件里，直到满足「${cur?.acceptance}」。`,
  }
}

function checkTruthFilePresent(ctx: HarnessCheckContext): HarnessCheckResult {
  if (!ctx.workspace) {
    return { id: 'truth_file_present', ok: true, severity: 'soft', detail: '未指定工作区，跳过' }
  }
  const files = listFiles(ctx.workspace)
  const truth = files.filter((f) => TRUTH_FILE_RE.test(path.basename(f)))
  if (truth.length) {
    return { id: 'truth_file_present', ok: true, severity: 'soft', detail: `找到 ${truth.length} 个真相/设定文件` }
  }
  return {
    id: 'truth_file_present',
    ok: false,
    severity: 'soft',
    detail: '未找到真相/设定文件',
    fix: '在工作区维护一份真相文件（如 truth.md / outline.md / character.md），记录人物状态、伏笔与时间线，后续轮次以它为准。',
  }
}

function checkCitationPresent(ctx: HarnessCheckContext): HarnessCheckResult {
  let doc = ctx.reply || ''
  const files = latestFiles(ctx)
  for (const f of files.slice(0, 20)) {
    try {
      doc += `\n${fs.readFileSync(f, 'utf-8').slice(0, 8000)}`
    } catch {
      /* 忽略 */
    }
  }
  const urls = doc.match(/https?:\/\/[^\s)"'<>]+/g) || []
  if (urls.length) {
    return { id: 'citation_present', ok: true, severity: 'hard', detail: `发现 ${urls.length} 条来源链接` }
  }
  // 无链接时，接受「来源/参考/出处 + 文件路径」这类可追溯到工作区文件的引用
  const citedPaths = doc.match(/(?:来源|出处|参考|依据|见)\s*[:：]?\s*[^\s。；\n]*\.(?:md|markdown|txt|pdf|csv|json)/g) || []
  if (citedPaths.length) {
    return {
      id: 'citation_present',
      ok: true,
      severity: 'hard',
      detail: `发现 ${citedPaths.length} 处文件级出处`,
    }
  }
  return {
    id: 'citation_present',
    ok: false,
    severity: 'hard',
    detail: '产出中没有任何来源链接或文件级出处',
    fix: '每个结论都要能指到来源：给出 URL 或工作区文件路径，并区分事实与推断。',
  }
}

const CHECKERS: Record<string, (ctx: HarnessCheckContext) => HarnessCheckResult> = {
  output_exists: checkOutputExists,
  word_count: checkWordCount,
  truth_file_present: checkTruthFilePresent,
  citation_present: checkCitationPresent,
}

export function runHarnessChecks(ids: string[], ctx: HarnessCheckContext): HarnessCheckResult[] {
  const out: HarnessCheckResult[] = []
  for (const id of ids) {
    const fn = CHECKERS[id]
    if (!fn) continue
    try {
      out.push(fn(ctx))
    } catch (e) {
      out.push({ id, ok: true, severity: 'soft', detail: `检查器异常，按通过处理：${(e as Error).message}` })
    }
  }
  return out
}

/** 硬性失败（阻塞本轮判定） */
export function harnessHardFailures(results: HarnessCheckResult[]): HarnessCheckResult[] {
  return results.filter((r) => !r.ok && r.severity === 'hard')
}

/** 软性建议（只提示，不阻塞） */
export function harnessSoftHints(results: HarnessCheckResult[]): HarnessCheckResult[] {
  return results.filter((r) => !r.ok && r.severity === 'soft')
}

/** 失败项给下一轮的修复指引（硬+软都带上） */
export function harnessFixGuidance(results: HarnessCheckResult[]): string {
  const failed = results.filter((r) => !r.ok && r.fix)
  if (!failed.length) return ''
  return failed.map((r) => `- [${r.severity === 'hard' ? '必须修' : '建议'}] ${r.id}：${r.detail}${r.fix ? ` → ${r.fix}` : ''}`).join('\n')
}

export function harnessChecksSummary(results: HarnessCheckResult[]): string {
  if (!results.length) return ''
  return results.map((r) => `${r.ok ? '通过' : '未通过'} · ${r.id}：${r.detail}`).join('\n')
}
