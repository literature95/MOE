// train-novel（canisminor1990/train-novel）清洗与整章切窗的 TypeScript 移植，规则与 novel_train/textutil.py 一一对应：
// 去网址/站点广告/求月票/本章完/作者的话/页码/分隔线，接回硬换行，合并重复行与重复章节，
// 统一中文标点（……、——、夹在中文里的半角标点），去掉中文字之间多余空格与零宽字符；
// 分隔线不留在正文里，但记下位置当场景切换；按 4000–6500 字整章切窗，切点优先落在分隔线 → 时间跳转 → 句末。

import crypto from 'crypto'

const SENT_END = new Set('。！？…!?~～”’」』）)》】—"\'')
const MID_SENTENCE = new Set('，、；：“‘《（(')
const DIALOGUE_OPEN = ['“', '「', '『', '"']
const CJK = '\\u4e00-\\u9fff'

export const TOKEN_CEILING = 6400
export const SCENE = '\x1e'

const AD_RE = new RegExp(
  [
    'https?://\\S+',
    'www\\.\\S+',
    '[A-Za-z0-9]+\\.(?:com|net|org|cc|la|info|me)\\b',
    '^\\s*(?:PS|Ps|ps|P\\.S\\.)\\s*[:：.,，]',
    '^\\s*作者有话[说要]',
    '^\\s*作者的话',
    '手机用户请',
    'txt\\s*下载',
    '请收藏本站',
    '请记住本站',
    '一秒记住',
    '天才一秒记住',
    '本书来自',
    '最新网址',
    '笔趣阁',
    '顶点小说',
    '无弹窗',
    '本章未完',
    '更新最快',
    '纯文字在线阅读',
    'QQ群[:： ]?\\d*',
    '加群[:： ]?\\d*',
  ].join('|')
)
const AD_SHORT_RE =
  /手机阅读|免费阅读|最新章节|章节报错|本章完|未完待续|求(?:月票|推荐票|订阅|收藏|打赏)|感谢.{0,24}(?:打赏|月票|推荐票|盟主)/
const AD_SHORT_MAX = 50
const CHAPTER_RE =
  /^(?:正文\s*)?(第[0-9零〇一二三四五六七八九十百千两]+[章节回部卷集])(?:[\s：:.\-—]*(\S.{0,30}?))?\s*$|^(?:chapter|Chapter|CHAPTER)\s*\d+(?:[\s：:.\-—]+\S.{0,30})?\s*$/
const SPECIAL_CHAPTER_RE = /^(序章|楔子|尾声|终章|番外|后记|前言|引子)(?:\s+\S.{0,20})?$/
const ZERO_WIDTH_RE = /[\u200b-\u200f\u2028\u2029\u2060\ufeff\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const CJK_SPACE_RE = new RegExp(`(?<=[${CJK}，。！？、：；“”‘’]) +(?=[${CJK}，。！？、：；“”‘’])`, 'g')
const ASCII_PUNCT: Record<string, string> = { ',': '，', '!': '！', '?': '？', ';': '；', ':': '：' }
const ASCII_PUNCT_RE = new RegExp(`(?<=[${CJK}])([,!?;:])`, 'g')
const ELLIPSIS_RE = /(?:\.{3,}|。{3,}|…+|·{3,})/g
const DASH_RE = /(?:—|－|-){2,}/g
const PAGE_RE = /^(?:第?\s*)?[0-9０-９]{1,4}\s*页?$/
const RULE_RE = /^[-—_=*·.。]{3,}$/
const SCENE_RE = /^[\s*＊※◇◆○●□■☆★✧·•~～#＃=—\-_]{1,24}$/
const TRANSITION_RE =
  /^(?:第二天|第二日|次日|翌日|隔天|当晚|当夜|那晚|那夜|夜里|深夜|半夜|入夜|清晨|一早|早上|中午|傍晚|黄昏|[一二两三四五六七八九十几数半]+(?:个)?(?:天|日|夜|月|年|周|星期)(?:之?后|以后|过去)|多年(?:之?后|以后)|后来|与此同时|另一边|另一头|此时此刻|再说)/
const LONG_PARAGRAPH = 600

export interface CleanChapter {
  title: string
  paragraphs: string[]
}

export interface CleanReport {
  junkLines: number
  duplicateLines: number
  mergedLines: number
  duplicateChapters: number
  sceneBreaks: number[]
}

export interface Passage {
  title: string
  start: number
  end: number
  chars: number
  part: number
  parts: number
}

export function countChars(text: string): number {
  let n = 0
  for (const ch of String(text || '')) if (!/\s/.test(ch)) n++
  return n
}

export function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(String(text || ''))
}

function fullwidthAlnum(text: string): string {
  let out = ''
  for (const ch of text) {
    const c = ch.charCodeAt(0)
    if ((c >= 0xff10 && c <= 0xff19) || (c >= 0xff21 && c <= 0xff3a) || (c >= 0xff41 && c <= 0xff5a)) {
      out += String.fromCharCode(c - 0xfee0)
    } else out += ch
  }
  return out
}

function normalize(text: string): string {
  let s = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  s = s.replace(ZERO_WIDTH_RE, '')
  s = s.replace(/\u00a0/g, ' ').replace(/\u3000/g, ' ').replace(/\t/g, ' ')
  return fullwidthAlnum(s)
}

function tidyLine(line: string): string {
  let s = line.replace(/ {2,}/g, ' ').trim()
  s = s.replace(CJK_SPACE_RE, '')
  s = s.replace(ASCII_PUNCT_RE, (m) => ASCII_PUNCT[m] || m)
  s = s.replace(ELLIPSIS_RE, '……')
  s = s.replace(DASH_RE, '——')
  return s
}

function isChapterTitle(line: string): boolean {
  if (line.length > 40) return false
  return CHAPTER_RE.test(line) || SPECIAL_CHAPTER_RE.test(line)
}

function isSceneBreak(line: string): boolean {
  return !hasCjk(line) && (RULE_RE.test(line) || SCENE_RE.test(line))
}

function isJunk(line: string): boolean {
  if (AD_RE.test(line)) return true
  if (line.length <= AD_SHORT_MAX && AD_SHORT_RE.test(line)) return true
  if (PAGE_RE.test(line) || RULE_RE.test(line)) return true
  if (!hasCjk(line) && line.length < 12) return true
  return false
}

/** 按句末标点（可跟一个收尾引号）拆句，替代 Python 的变长后行断言 */
function splitSentences(line: string): string[] {
  const enders = new Set('。！？…')
  const closers = new Set('”’」』')
  const out: string[] = []
  let buf = ''
  for (let i = 0; i < line.length; i++) {
    buf += line[i]
    if (enders.has(line[i])) {
      if (i + 1 < line.length && closers.has(line[i + 1])) {
        i++
        buf += line[i]
      }
      out.push(buf)
      buf = ''
    }
  }
  if (buf) out.push(buf)
  return out.filter((s) => s.trim())
}

/** 把整章挤在一行里的超长段落按句末拆开 */
function splitLongLine(line: string): string[] {
  if (countChars(line) <= LONG_PARAGRAPH) return [line]
  const sentences = splitSentences(line)
  const parts: string[] = []
  let buf = ''
  for (const sentence of sentences) {
    buf += sentence
    if (countChars(buf) >= LONG_PARAGRAPH / 2) {
      parts.push(buf.trim())
      buf = ''
    }
  }
  if (buf.trim()) parts.push(buf.trim())
  return parts
}

/** 固定宽度硬换行的块：多数行停在句子中间 */
function isHardWrapped(lines: string[]): boolean {
  if (lines.length < 3) return false
  let openEnds = 0
  for (let i = 0; i < lines.length - 1; i++) {
    const last = lines[i][lines[i].length - 1]
    if (!SENT_END.has(last)) openEnds++
  }
  return openEnds / (lines.length - 1) >= 0.5
}

function joinLines(lines: string[], hardWrapped: boolean): { paragraphs: string[]; merged: number } {
  const paragraphs: string[] = []
  let merged = 0
  let buf = ''
  for (const line of lines) {
    const last = buf ? buf[buf.length - 1] : ''
    if (buf && countChars(buf) < LONG_PARAGRAPH * 2 && (MID_SENTENCE.has(last) || (hardWrapped && !SENT_END.has(last)))) {
      buf += line
      merged++
      continue
    }
    if (buf) paragraphs.push(buf)
    buf = line
  }
  if (buf) paragraphs.push(buf)
  return { paragraphs, merged }
}

function buildParagraphs(lines: string[]): { paragraphs: string[]; merged: number } {
  const blocks: string[][] = []
  let current: string[] = []
  for (const line of lines) {
    if (!line || line === SCENE) {
      if (current.length) {
        blocks.push(current)
        current = []
      }
      if (line === SCENE) blocks.push([SCENE])
      continue
    }
    current.push(line)
  }
  if (current.length) blocks.push(current)

  const paragraphs: string[] = []
  let merged = 0
  for (const block of blocks) {
    if (block.length === 1 && block[0] === SCENE) {
      paragraphs.push(SCENE)
      continue
    }
    const joined = joinLines(block, isHardWrapped(block))
    merged += joined.merged
    for (const p of joined.paragraphs) paragraphs.push(...splitLongLine(p))
  }
  return { paragraphs: paragraphs.filter((p) => p === SCENE || hasCjk(p)), merged }
}

function stripScenes(paragraphs: string[]): { kept: string[]; breaks: number[] } {
  const kept: string[] = []
  const breaks: number[] = []
  for (const p of paragraphs) {
    if (p === SCENE) {
      if (kept.length && (breaks.length === 0 || breaks[breaks.length - 1] !== kept.length)) breaks.push(kept.length)
      continue
    }
    kept.push(p)
  }
  return { kept, breaks: breaks.filter((i) => i < kept.length) }
}

export function cleanDocument(text: string): { chapters: CleanChapter[]; report: CleanReport } {
  const report: CleanReport = { junkLines: 0, duplicateLines: 0, mergedLines: 0, duplicateChapters: 0, sceneBreaks: [] }
  const lines: string[] = []
  for (const raw of normalize(text).split('\n')) {
    let line = raw.trim()
    if (!line) {
      if (lines.length && lines[lines.length - 1]) lines.push('')
      continue
    }
    if (isSceneBreak(line)) {
      if (lines.length && lines[lines.length - 1] !== SCENE) lines.push(SCENE)
      continue
    }
    if (isJunk(line)) {
      report.junkLines++
      continue
    }
    line = line.replace(/ {2,}/g, ' ')
    if (!isChapterTitle(line)) line = tidyLine(line)
    let previous = ''
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]) {
        previous = lines[i]
        break
      }
    }
    if (line === previous && countChars(line) >= 10) {
      report.duplicateLines++
      continue
    }
    lines.push(line)
  }

  const rawChapters: Array<{ title: string; body: string[] }> = []
  let title = '正文'
  let body: string[] = []
  for (const line of lines) {
    if (line && isChapterTitle(line)) {
      if (body.some((x) => x)) rawChapters.push({ title, body })
      title = line
      body = []
      continue
    }
    if (line && line === title && !body.some((x) => x)) {
      report.duplicateLines++
      continue
    }
    body.push(line)
  }
  if (body.some((x) => x)) rawChapters.push({ title, body })

  const chapters: CleanChapter[] = []
  const seen = new Set<string>()
  const breaks: number[] = []
  let offset = 0
  for (const rawChapter of rawChapters) {
    const built = buildParagraphs(rawChapter.body)
    const stripped = stripScenes(built.paragraphs)
    if (!stripped.kept.length) continue
    const digest = sha1(stripped.kept.join('\n'))
    if (seen.has(digest)) {
      report.duplicateChapters++
      continue
    }
    seen.add(digest)
    report.mergedLines += built.merged
    chapters.push({ title: rawChapter.title, paragraphs: stripped.kept })
    for (const index of stripped.breaks) breaks.push(offset + index)
    offset += stripped.kept.length
  }
  report.sceneBreaks = breaks
  return { chapters, report }
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex')
}

export function cutAtSentence(text: string, maxChars: number): string {
  if (countChars(text) <= maxChars) return text.trim()
  let kept = 0
  let lastEnd = -1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (!/\s/.test(ch)) kept++
    if (SENT_END.has(ch) && kept <= maxChars) lastEnd = i
    if (kept >= maxChars) {
      if (lastEnd >= 0) return text.slice(0, lastEnd + 1).trim()
      return text.slice(0, i + 1).trim()
    }
  }
  if (lastEnd >= 0) return text.slice(0, lastEnd + 1).trim()
  return text.trim()
}

export function tailText(text: string, maxChars: number): string {
  const s = String(text || '').trim()
  if (countChars(s) <= maxChars) return s
  let kept = 0
  let start = 0
  for (let i = s.length - 1; i >= 0; i--) {
    if (!/\s/.test(s[i])) kept++
    if (kept >= maxChars) {
      start = i
      break
    }
  }
  let snippet = s.slice(start).trim()
  const newline = snippet.indexOf('\n')
  if (newline !== -1 && countChars(snippet.slice(newline + 1)) >= Math.max(80, Math.floor(maxChars / 2))) {
    snippet = snippet.slice(newline + 1).trim()
  }
  return snippet
}

function pieceCount(rest: number, target: number, floor: number, ceiling: number): number {
  if (rest <= ceiling && rest <= Math.floor(target * 1.15)) return 1
  let count = target ? Math.max(1, Math.round(rest / target)) : 1
  if (ceiling) count = Math.max(count, Math.ceil(rest / ceiling))
  while (count > 1 && rest / count < floor && rest / (count - 1) <= ceiling) count--
  return Math.max(1, count)
}

function cutScore(before: string, after: string, isBreak: boolean): number {
  let score = 0
  if (isBreak) score += 6
  if (TRANSITION_RE.test(after)) score += 3
  if (before && SENT_END.has(before[before.length - 1])) score += 1
  else score -= 3
  if (DIALOGUE_OPEN.some((d) => before.startsWith(d)) && DIALOGUE_OPEN.some((d) => after.startsWith(d))) score -= 2
  else if (DIALOGUE_OPEN.some((d) => after.startsWith(d))) score -= 1
  return score
}

function splitLong(
  paragraphs: string[],
  lengths: number[],
  base: number,
  maxChars: number,
  breaks: Set<number>,
  minChars = 0,
  ceiling = TOKEN_CEILING
): Array<[number, number, number]> {
  const pieces: Array<[number, number, number]> = []
  let start = 0
  for (;;) {
    let rest = 0
    for (let i = start; i < lengths.length; i++) rest += lengths[i]
    const left = pieceCount(rest, maxChars, minChars, ceiling)
    if (left <= 1) break
    const target = rest / left
    let low = Math.max(Math.floor(target * 0.75), minChars)
    const high = Math.min(target * 1.12, ceiling)
    if (low > high) low = Math.floor(target * 0.7)
    let best: [number, number, number] | null = null
    let fallback: [number, number, number] | null = null
    let acc = 0
    for (let index = start; index < paragraphs.length - 1; index++) {
      acc += lengths[index]
      if (!fallback && acc >= target) fallback = [0, index + 1, acc]
      if (acc < low) continue
      if (acc > high) break
      let score = cutScore(paragraphs[index], paragraphs[index + 1], breaks.has(base + index + 1))
      score -= (2 * Math.abs(acc - target)) / target
      if (!best || score > best[0]) best = [score, index + 1, acc]
    }
    const chosen = best || fallback
    if (!chosen) break
    pieces.push([base + start, base + chosen[1], chosen[2]])
    start = chosen[1]
  }
  let tail = 0
  for (let i = start; i < lengths.length; i++) tail += lengths[i]
  pieces.push([base + start, base + lengths.length, tail])
  return pieces
}

/**
 * 把章节切成整章段落：每个自然段恰好落在一段里。
 * 超过 maxChars 的章（或根本不分章的书）拆成接近等长的若干段，且不超过 token 上限；
 * 切点优先分隔线 → 时间跳转 → 句末，避免切在对话中间；短章合并到 minChars。
 */
export function iterPassages(
  chapters: CleanChapter[],
  maxChars: number,
  minChars: number,
  breaks: Set<number> | readonly number[] = new Set<number>(),
  offset = 0
): Passage[] {
  const breakSet = breaks instanceof Set ? breaks : new Set<number>(breaks)
  const out: Passage[] = []
  let pending: Passage | null = null
  let cursor = offset
  for (const chapter of chapters) {
    const lengths = chapter.paragraphs.map(countChars)
    let total = 0
    for (const n of lengths) total += n
    const first = cursor
    cursor += chapter.paragraphs.length
    if (!chapter.paragraphs.length) continue
    if (total < minChars) {
      if (!pending) pending = { title: chapter.title, start: first, end: cursor, chars: 0, part: 1, parts: 1 }
      pending.end = cursor
      pending.chars += total
      if (pending.chars >= minChars) {
        out.push(pending)
        pending = null
      }
      continue
    }
    if (pending) {
      out.push(pending)
      pending = null
    }
    const pieces = splitLong(chapter.paragraphs, lengths, first, maxChars, breakSet, minChars)
    pieces.forEach(([begin, end, chars], i) => {
      out.push({ title: chapter.title, start: begin, end, chars, part: i + 1, parts: pieces.length })
    })
  }
  if (pending) out.push(pending)
  return out
}
