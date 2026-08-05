// 行级 unified diff 生成（write_file/edit_file 输出侧共用）
// 简化 LCS 实现：上限 600×600 单元格，超出退化摘要
import path from 'path'

const MAX_LCS = 600 * 600

export interface DiffResult {
  ok: string
  diff: string
}

/** 旧内容不存在时返回创建摘要 */
export function createdSummary(relPath: string): DiffResult {
  return { ok: 'created', diff: `[created] ${relPath}` }
}

/** 内容未变化 */
export function unchangedSummary(): DiffResult {
  return { ok: 'unchanged', diff: '[unchanged]' }
}

/**
 * 行级 LCS diff，输出 unified 格式片段（无 header，供工具拼接）。
 */
export function lineDiff(oldText: string, newText: string): string {
  const oldLines = oldText.split(/\r?\n/)
  const newLines = newText.split(/\r?\n/)

  if (oldLines.length * newLines.length > MAX_LCS) {
    return `[diff skipped: ${oldLines.length} -> ${newLines.length} lines]`
  }

  // 前缀/后缀收缩（同段文件几乎不触发 LCS 全表）
  let pre = 0
  while (pre < oldLines.length && pre < newLines.length && oldLines[pre] === newLines[pre]) pre++
  let suf = 0
  while (
    suf < oldLines.length - pre &&
    suf < newLines.length - pre &&
    oldLines[oldLines.length - 1 - suf] === newLines[newLines.length - 1 - suf]
  ) {
    suf++
  }
  if (pre === oldLines.length && pre === newLines.length) return '[no change]'
  const midOld = oldLines.slice(pre, oldLines.length - suf)
  const midNew = newLines.slice(pre, newLines.length - suf)

  // LCS 回溯
  const n = midOld.length
  const m = midNew.length
  const dp: Uint32Array[] = [new Uint32Array(m + 1)]
  for (let i = 1; i <= n; i++) {
    dp[i] = new Uint32Array(m + 1)
    for (let j = 1; j <= m; j++) {
      dp[i][j] =
        midOld[i - 1] === midNew[j - 1]
          ? dp[i - 1][j - 1] + 1
          : Math.max(dp[i - 1][j], dp[i][j - 1])
    }
  }

  const hunks: string[] = []
  const context = 3
  let i = n
  let j = m
  const changes: Array<{ kind: '-' | '+' | ' '; line: string; oldNo: number; newNo: number }> = []
  while (i > 0 && j > 0) {
    if (midOld[i - 1] === midNew[j - 1]) {
      changes.push({ kind: ' ', line: midOld[i - 1], oldNo: pre + i, newNo: pre + j })
      i--
      j--
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      changes.push({ kind: '-', line: midOld[i - 1], oldNo: pre + i, newNo: pre + j })
      i--
    } else {
      changes.push({ kind: '+', line: midNew[j - 1], oldNo: pre + i, newNo: pre + j })
      j--
    }
  }
  while (i > 0) {
    changes.push({ kind: '-', line: midOld[i - 1], oldNo: pre + i, newNo: pre + j })
    i--
  }
  while (j > 0) {
    changes.push({ kind: '+', line: midNew[j - 1], oldNo: pre + i, newNo: pre + j })
    j--
  }
  changes.reverse()

  // 按 hunk 分组（上下文 ±3，hunk 内变化至少 1 行）
  const segments: Array<Array<typeof changes[number]>> = []
  let cur: Array<typeof changes[number]> | null = null
  for (const c of changes) {
    const isChange = c.kind !== ' '
    if (!cur) {
      cur = []
    } else {
      const last = cur[cur.length - 1]
      const gap = c.oldNo - last.oldNo
      const separated = gap > context * 2 + 1
      if (separated && cur.some((x) => x.kind !== ' ')) {
        segments.push(cur)
        cur = []
      } else if (cur.every((x) => x.kind === ' ') && !isChange && c.oldNo - last.oldNo > context) {
        cur = []
      }
    }
    cur.push(c)
    if (!isChange && cur.length > context * 2 + 1) cur.shift()
  }
  if (cur && (cur.some((x) => x.kind !== ' ') || cur.length > 0)) segments.push(cur)

  for (const seg of segments) {
    if (!seg.some((x) => x.kind !== ' ')) continue
    const first = seg[0]
    const last = seg[seg.length - 1]
    const oldStart = first.oldNo - Math.min(context, first.oldNo)
    const newStart = first.newNo - Math.min(context, first.newNo)
    hunks.push(
      `@@ -${oldStart},${last.oldNo - oldStart} +${newStart},${last.newNo - newStart} @@\n` +
        seg.map((c) => `${c.kind}${c.line}`).join('\n')
    )
  }

  return hunks.join('\n')
}
