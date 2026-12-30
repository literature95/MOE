// train-novel 的「命题 → 整章」数据工程（prepare.py + prompts.py 的 TypeScript 移植）。
// 一个项目 = 一本目标长篇（或同一作者的几本）：清洗原文 → 整章 4000–6500 字切窗（不足 300 条再按约 4300 字切第二遍）
// → 结尾留约 5% 做验证 → 产出 sft/train.jsonl、sft/eval.jsonl、cpt/books.jsonl、passages.jsonl、stats.json。
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { getNovel, getNovelText, listNovels } from './novel-db'
import { finetuneRoot } from './trainer'
import { cleanDocument, countChars, iterPassages, tailText, type CleanChapter } from './novel-text'

export const MIN_PASSAGE_CHARS = 200
export const SECOND_PASS_BELOW = 300
export const SECOND_PASS_MAX = 4300
export const SECOND_PASS_MIN = 4000

export const INSTRUCTIONS = [
  '你是这部小说的作者。按命题写小说正文，保持原作的叙述视角、句式节奏和用词习惯。写够要求的字数，只写正文。',
  '按下面的命题写一章小说正文。人称、口吻和叙事节奏和原作一致，场景要写足，不要总结，不要点评。',
  '根据命题写小说正文，写到要求的字数为止。有前情时接着前情往下写，不要重复前情。',
]
export const DEFAULT_LENGTH = 5000

export function instructionFor(index: number): string {
  return INSTRUCTIONS[index % INSTRUCTIONS.length]
}

export function roundLength(chars: number): number {
  return Math.max(100, Math.round(chars / 100) * 100)
}

/** 样本的 user 输入：命题 / 章节 / 字数 / 前情 */
export function buildUserInput(premise = '', chapter = '', length = 0, context = ''): string {
  const lines: string[] = []
  if (premise.trim()) lines.push(`命题：${premise.trim()}`)
  if (chapter.trim()) lines.push(`章节：${chapter.trim()}`)
  if (length) lines.push(`字数：约 ${roundLength(length)} 字`)
  if (context.trim()) lines.push(`前情：\n${context.trim()}`)
  if (!premise.trim() && !context.trim()) lines.push('接着写这部小说的下一段。')
  return lines.join('\n')
}

export function toMessages(instruction: string, user: string, output?: string): Array<{ role: string; content: string }> {
  const messages = [
    { role: 'system', content: instruction },
    { role: 'user', content: user },
  ]
  if (output !== undefined) messages.push({ role: 'assistant', content: output })
  return messages
}

export interface NovelProject {
  id: string
  name: string
  novelIds: string[]
  createdAt: string
  updatedAt: string
}

export interface SampleRow {
  instruction: string
  input: string
  output: string
  book: string
  chapter: string
  id: string
}

export interface BookStats {
  book: string
  chars: number
  chapters: number
  sceneBreaks: number
  rawChars: number
  junkLines: number
  duplicateLines: number
  mergedLines: number
  duplicateChapters: number
  train: number
  eval: number
}

export interface PrepareStats {
  books: BookStats[]
  trainSamples: number
  evalSamples: number
  passages: number
  withPremise: number
  passageMax: number
  passageMin: number
  contextChars: number
}

export interface PrepareOptions {
  projectId?: string
  novelIds?: string[]
  passageMax?: number
  passageMin?: number
  contextChars?: number
  evalRatio?: number
  minBookChars?: number
  maxSamplesPerBook?: number
  seed?: number
}

export interface PrepareResult {
  ok: boolean
  projectId?: string
  processedDir?: string
  stats?: PrepareStats
  sample?: SampleRow
  error?: string
}

export function novelProjectsRoot(): string {
  return path.join(finetuneRoot(), 'novel-projects')
}

function projectDir(id: string): string {
  if (!/^proj_[a-f0-9]{8}$/.test(id)) throw new Error('非法项目 id')
  return path.join(novelProjectsRoot(), id)
}

function projectFile(id: string): string {
  return path.join(projectDir(id), 'project.json')
}

export function listNovelProjects(): NovelProject[] {
  const root = novelProjectsRoot()
  if (!fs.existsSync(root)) return []
  const out: NovelProject[] = []
  for (const name of fs.readdirSync(root)) {
    if (!/^proj_[a-f0-9]{8}$/.test(name)) continue
    try {
      const p = JSON.parse(fs.readFileSync(projectFile(name), 'utf-8')) as NovelProject
      if (p && p.id === name) out.push(p)
    } catch (_e) {
      /* 跳过损坏的项目文件 */
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function getNovelProject(id: string): NovelProject | null {
  if (!/^proj_[a-f0-9]{8}$/.test(String(id || ''))) return null
  try {
    return JSON.parse(fs.readFileSync(projectFile(id), 'utf-8')) as NovelProject
  } catch (_e) {
    return null
  }
}

export function createNovelProject(input: { name?: string; novelIds?: string[] }): NovelProject {
  const id = `proj_${crypto.randomBytes(4).toString('hex')}`
  const now = new Date().toISOString()
  const project: NovelProject = {
    id,
    name: String(input.name || '').trim().slice(0, 60) || `小说项目-${now.slice(0, 10)}`,
    novelIds: (input.novelIds || []).map(String).filter(Boolean),
    createdAt: now,
    updatedAt: now,
  }
  fs.mkdirSync(projectDir(id), { recursive: true })
  fs.writeFileSync(projectFile(id), JSON.stringify(project, null, 2), 'utf-8')
  return project
}

export function updateNovelProject(id: string, patch: { name?: string; novelIds?: string[] }): NovelProject | null {
  const p = getNovelProject(id)
  if (!p) return null
  if (patch.name !== undefined) p.name = String(patch.name).trim().slice(0, 60) || p.name
  if (patch.novelIds !== undefined) p.novelIds = patch.novelIds.map(String).filter(Boolean)
  p.updatedAt = new Date().toISOString()
  fs.writeFileSync(projectFile(id), JSON.stringify(p, null, 2), 'utf-8')
  return p
}

export function deleteNovelProject(id: string): boolean {
  const p = getNovelProject(id)
  if (!p) return false
  fs.rmSync(projectDir(id), { recursive: true, force: true })
  return true
}

export function passageId(text: string): string {
  return crypto.createHash('sha1').update(text, 'utf-8').digest('hex').slice(0, 16)
}

/** 命题按正文内容寻址，重新切窗不会丢；与 processed/ 同级放在 premises.jsonl */
export function premisesPath(processedDir: string): string {
  return path.join(path.dirname(processedDir), 'premises.jsonl')
}

export function loadPremises(file: string): Record<string, string> {
  const found: Record<string, string> = {}
  if (!fs.existsSync(file)) return found
  for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as { id?: string; premise?: string }
      if (row && row.id && String(row.premise || '').trim()) found[String(row.id)] = String(row.premise).trim()
    } catch (_e) {
      /* 跳过坏行 */
    }
  }
  return found
}

function isSampleName(name: string): boolean {
  const lower = name.toLowerCase()
  return name.startsWith('示例') || lower.startsWith('example') || name.startsWith('_')
}

export function isSampleBook(name: string): boolean {
  return isSampleName(name)
}

export function sampleOnlyReason(jsonlPath: string): string | null {
  if (!fs.existsSync(jsonlPath)) return null
  const books = new Set<string>()
  for (const line of fs.readFileSync(jsonlPath, 'utf-8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      books.add(String((JSON.parse(line) as { book?: string }).book || ''))
    } catch (_e) {
      /* 忽略坏行 */
    }
  }
  if (books.size === 0) return '训练集是空的。先导入小说并切分。'
  if ([...books].every((b) => isSampleName(b))) {
    return '训练集里只有示例小说。把你自己的 txt 导入项目，然后重新切分。'
  }
  return null
}

export function evalCharsFor(total: number, passageMax: number, evalRatio: number): number {
  if (total >= 20 * passageMax) return Math.max(passageMax, Math.floor(total * evalRatio))
  if (total >= 8 * passageMax) return passageMax
  return 0
}

/** 把结尾 evalChars 字切出来做验证区，训练样本不与它重叠 */
export function splitTail(
  chapters: CleanChapter[],
  evalChars: number
): { train: CleanChapter[]; held: CleanChapter[]; cut: number } {
  const lengths: number[] = []
  for (const ch of chapters) for (const p of ch.paragraphs) lengths.push(countChars(p))
  let cut = lengths.length
  let acc = 0
  while (evalChars > 0 && cut > 1 && acc < evalChars) {
    cut--
    acc += lengths[cut]
  }
  const train: CleanChapter[] = []
  const held: CleanChapter[] = []
  let offset = 0
  for (const ch of chapters) {
    const end = offset + ch.paragraphs.length
    if (end <= cut) train.push(ch)
    else if (offset >= cut) held.push(ch)
    else {
      train.push({ title: ch.title, paragraphs: ch.paragraphs.slice(0, cut - offset) })
      held.push({ title: ch.title, paragraphs: ch.paragraphs.slice(cut - offset) })
    }
    offset = end
  }
  return { train, held, cut }
}

interface SampleContext {
  contextChars: number
}

function makeSample(
  passage: { title: string; start: number; end: number; chars: number; part: number; parts: number },
  flat: string[],
  book: string,
  index: number,
  premises: Record<string, string>,
  ctx: SampleContext
): (SampleRow & { hasPremise: boolean }) | null {
  const output = flat.slice(passage.start, passage.end).join('\n').trim()
  const size = countChars(output)
  if (size < MIN_PASSAGE_CHARS) return null
  const pid = passageId(output)
  const premise = premises[pid] || ''
  const title = passage.title !== '正文' ? passage.title : ''
  let chapter = title
  if (title && passage.parts > 1) chapter = `${title}（第 ${passage.part}/${passage.parts} 部分）`
  // 一半样本带前情，一半只给命题；还没有命题、又不是一章开头的段落必须带前情，否则无从下笔
  const startsChapter = !!title && passage.part === 1
  const wantsContext = index % 2 === 1 || (!premise && !startsChapter)
  let context = ''
  if (passage.start > 0 && wantsContext) {
    context = tailText(flat.slice(Math.max(0, passage.start - 40), passage.start).join('\n'), ctx.contextChars)
  }
  return {
    instruction: instructionFor(index),
    input: buildUserInput(premise, chapter, size, context),
    output,
    book,
    chapter,
    id: pid,
    hasPremise: !!premise,
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffle<T>(rows: T[], seed: number): void {
  const rnd = mulberry32(seed)
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    ;[rows[i], rows[j]] = [rows[j], rows[i]]
  }
}

function writeJsonl(file: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf-8')
}

function resolveBooks(opts: PrepareOptions): { id: string; title: string }[] {
  let ids = opts.novelIds
  if (!ids && opts.projectId) ids = getNovelProject(opts.projectId)?.novelIds || []
  const all = listNovels()
  if (!ids || !ids.length) return all.map((b) => ({ id: b.id, title: b.title }))
  const out: { id: string; title: string }[] = []
  for (const id of ids) {
    const b = getNovel(id)
    if (b) out.push({ id: b.id, title: b.title })
  }
  return out
}

/** 清洗 + 切窗 + 写数据集。有 projectId 时写到项目目录，否则写到 _adhoc。 */
export function prepareNovelDataset(opts: PrepareOptions = {}): PrepareResult {
  const passageMax = Math.min(8000, Math.max(1000, Math.floor(opts.passageMax || 6000)))
  const passageMin = Math.min(passageMax, Math.max(200, Math.floor(opts.passageMin || 4000)))
  const contextChars = Math.min(2000, Math.max(0, Math.floor(opts.contextChars ?? 600)))
  const evalRatio = Math.min(0.5, Math.max(0, opts.evalRatio ?? 0.05))
  const minBookChars = Math.max(100, Math.floor(opts.minBookChars ?? 800))
  const maxSamplesPerBook = Math.max(0, Math.floor(opts.maxSamplesPerBook || 0))
  const seed = Math.floor(opts.seed ?? 3407)

  const project = opts.projectId ? getNovelProject(opts.projectId) : null
  if (opts.projectId && !project) return { ok: false, error: '项目不存在' }
  const processedDir = project
    ? path.join(projectDir(project.id), 'processed')
    : path.join(novelProjectsRoot(), '_adhoc', 'processed')

  const books = resolveBooks(opts)
  if (!books.length) return { ok: false, error: '没有可用的书：请先在「数据库」导入 txt，并在项目里勾选' }
  const real = books.filter((b) => !isSampleBook(b.title))
  const samples = books.filter((b) => isSampleBook(b.title))
  const chosen = real.length ? real : samples

  const premises = loadPremises(premisesPath(processedDir))
  const trainRows: SampleRow[] = []
  const evalRows: SampleRow[] = []
  const booksRows: Array<{ book: string; text: string; chars: number }> = []
  const passageRows: Array<{ id: string; book: string; chapter: string; text: string }> = []
  const seenOutputs = new Set<string>()
  const statsBooks: BookStats[] = []
  let withPremise = 0

  for (const book of chosen) {
    const raw = getNovelText(book.id)
    if (!raw) continue
    const { chapters, report } = cleanDocument(raw)
    const flat = chapters.flatMap((ch) => ch.paragraphs)
    const charCount = flat.reduce((s, p) => s + countChars(p), 0)
    if (charCount < minBookChars) continue
    const bookName = book.title
    const bookText = chapters
      .map((ch) => (ch.title && ch.title !== '正文' ? `${ch.title}\n` : '') + ch.paragraphs.join('\n'))
      .join('\n\n')
    booksRows.push({ book: bookName, text: bookText, chars: charCount })

    const breaks = new Set<number>(report.sceneBreaks)
    const split = splitTail(chapters, evalCharsFor(charCount, passageMax, evalRatio))
    const firstPass = iterPassages(split.train, passageMax, passageMin, breaks)
    const passes: Array<ReturnType<typeof iterPassages>> = [firstPass]
    if (firstPass.length < SECOND_PASS_BELOW) {
      passes.push(iterPassages(split.train, SECOND_PASS_MAX, SECOND_PASS_MIN, breaks))
    }
    const held = iterPassages(split.held, passageMax, passageMin, breaks, split.cut)

    const bookTrain: SampleRow[] = []
    const bookEval: SampleRow[] = []
    const planned: Array<{ target: SampleRow[]; passage: (typeof firstPass)[number] }> = []
    for (const chunk of passes) for (const passage of chunk) planned.push({ target: bookTrain, passage })
    for (const passage of held) planned.push({ target: bookEval, passage })

    for (const { target, passage } of planned) {
      if (target === bookTrain && maxSamplesPerBook && bookTrain.length >= maxSamplesPerBook) continue
      const row = makeSample(passage, flat, bookName, bookTrain.length + bookEval.length, premises, { contextChars })
      if (!row || seenOutputs.has(row.output)) continue
      seenOutputs.add(row.output)
      const { hasPremise, ...clean } = row
      if (hasPremise) withPremise++
      passageRows.push({ id: clean.id, book: bookName, chapter: clean.chapter, text: clean.output })
      target.push(clean)
    }
    trainRows.push(...bookTrain)
    evalRows.push(...bookEval)
    const titled = chapters.filter((ch) => ch.title !== '正文').length
    statsBooks.push({
      book: bookName,
      chars: charCount,
      chapters: titled,
      sceneBreaks: breaks.size,
      rawChars: countChars(raw),
      junkLines: report.junkLines,
      duplicateLines: report.duplicateLines,
      mergedLines: report.mergedLines,
      duplicateChapters: report.duplicateChapters,
      train: bookTrain.length,
      eval: bookEval.length,
    })
  }

  if (!trainRows.length) return { ok: false, error: '没有切出整章样本：文本可能太短，或章节被广告过滤清掉了' }

  shuffle(trainRows, seed)
  writeJsonl(path.join(processedDir, 'sft', 'train.jsonl'), trainRows)
  writeJsonl(path.join(processedDir, 'sft', 'eval.jsonl'), evalRows)
  writeJsonl(path.join(processedDir, 'cpt', 'books.jsonl'), booksRows)
  writeJsonl(path.join(processedDir, 'passages.jsonl'), passageRows)

  const stats: PrepareStats = {
    books: statsBooks,
    trainSamples: trainRows.length,
    evalSamples: evalRows.length,
    passages: passageRows.length,
    withPremise,
    passageMax,
    passageMin,
    contextChars,
  }
  fs.writeFileSync(path.join(processedDir, 'stats.json'), JSON.stringify(stats, null, 2), 'utf-8')
  return { ok: true, projectId: project?.id, processedDir, stats, sample: trainRows[0] }
}

/** 读已准备好的 stats 与首条样本（界面刷新用） */
export function readPreparedSummary(projectId?: string): {
  ok: boolean
  processedDir?: string
  stats?: PrepareStats
  sample?: SampleRow
  error?: string
} {
  const dir = projectId
    ? path.join(projectDir(projectId), 'processed')
    : path.join(novelProjectsRoot(), '_adhoc', 'processed')
  try {
    const stats = JSON.parse(fs.readFileSync(path.join(dir, 'stats.json'), 'utf-8')) as PrepareStats
    let sample: SampleRow | undefined
    const trainPath = path.join(dir, 'sft', 'train.jsonl')
    if (fs.existsSync(trainPath)) {
      const first = fs.readFileSync(trainPath, 'utf-8').split(/\r?\n/).find((l) => l.trim())
      if (first) sample = JSON.parse(first) as SampleRow
    }
    return { ok: true, processedDir: dir, stats, sample }
  } catch (_e) {
    return { ok: false, error: '尚未清洗切窗，请先点「清洗并切样本」' }
  }
}

/** 把项目目录里的 passages 与已有命题数汇总 */
export function premiseProgress(projectId?: string): {
  total: number
  withPremise: number
  premisesFile: string
} {
  const dir = projectId
    ? path.join(projectDir(projectId), 'processed')
    : path.join(novelProjectsRoot(), '_adhoc', 'processed')
  const file = premisesPath(dir)
  let total = 0
  const passagesPath = path.join(dir, 'passages.jsonl')
  if (fs.existsSync(passagesPath)) {
    total = fs.readFileSync(passagesPath, 'utf-8').split(/\r?\n/).filter((l) => l.trim()).length
  }
  const known = loadPremises(file)
  let withPremise = 0
  if (total) {
    for (const line of fs.readFileSync(passagesPath, 'utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line) as { id?: string }
        if (row.id && known[row.id]) withPremise++
      } catch (_e) {
        /* 忽略 */
      }
    }
  }
  return { total, withPremise, premisesFile: file }
}

export function processedDirFor(projectId?: string): string {
  return projectId
    ? path.join(projectDir(projectId), 'processed')
    : path.join(novelProjectsRoot(), '_adhoc', 'processed')
}
