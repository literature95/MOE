// 专家写时门控（治理边界）：所有业务写入的唯一入口（底层 wiki.ts 的物理写函数不直接暴露给业务层）。
// 三道防线，全部通过才允许落盘：
//   1) preflight 目录角色保护（weiwenlan/llm-wiki policy.py）：
//      - sources/ 只读不可写；未声明的未分类路径拒绝写入；wiki/index.md、_log.md、_graph.json 仅系统重建
//      - MoE.md / schema/ 仅人工明确指令（actor='human' 且 explicitHuman=true）可写，AI 写 schema 一律拒绝
//   2) Quipu 写时不变量（SPEC.md）：
//      - 派生记忆必须链接证据（EVIDENCED_BY），且证据引用必须在库中真实存在（确定性核验，不信模型自报）
//      - 内容经 schema/长度/技能路由校验（gateExpertWrite）后才执行确定性写入
//      - 冲突与追加不静默覆盖已确认的人工内容（原文保留，AI 补充单独成段）
//      - 遗忘（删除）只由人工显式触发，并同步传播到派生索引 KeyStore
//   3) provenance 单一写门（validateProvenance）：
//      - AI 写必为 review_required: true；HYBRID 永不降级为 AI；AI/HYBRID 必带合法 read_status 与 ai_last_modified
//      - 只有人工编辑或人工 review confirm 才能清除 review_required 并写 human_reviewed_at
import fs from 'fs'
import path from 'path'
import { isExpertLocked, appendExpertAudit, gateExpertWrite } from './governance'
import { evolveExpertIndex } from './index-evolution'
import {
  applyAiEditProvenance,
  applyHumanEditProvenance,
  confirmReviewProvenance,
  provenanceToMeta,
  validateProvenance,
  type Provenance,
  type ReadStatus,
} from './provenance'
import {
  appendWikiLog,
  commitPromptChange,
  deleteDocFromDisk,
  getExpertDir,
  getKnowledgeDoc,
  listKnowledgeDocs,
  noteRelPath,
  readCore,
  readSource,
  rebuildWikiMeta,
  resolveVaultRole,
  slugifyWiki,
  wikiRelPath,
  writeDocToDisk,
  type ExpertKnowledgeDoc,
  type ExpertWikiKind,
  type VaultRole,
} from './wiki'
import { readExpertProfile } from './wiki'

export type GateActor = 'human' | 'auto'
export type PreflightResult =
  | { ok: true; role: VaultRole; relPath: string }
  | { ok: false; reason: string }

export function normalizeVaultRelPath(relPath: string): string | null {
  const raw = String(relPath || '').replace(/\\/g, '/').trim()
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null
  const segs = raw.split('/')
  if (segs.some((s) => !s || s === '.' || s === '..')) return null
  return raw.normalize('NFC')
}

/** preflight 目录角色检查（不触碰磁盘内容，先判断这个路径允不允许这个角色写） */
export function preflightExpertWrite(
  relPath: string,
  opts: { actor: GateActor; explicitHuman?: boolean }
): PreflightResult {
  const rawNorm = normalizeVaultRelPath(relPath)
  if (!rawNorm) return { ok: false, reason: `非法路径（拒绝路径穿越/绝对路径）：${relPath}` }
  const norm = rawNorm === 'CLAUDE.md' ? 'MoE.md' : rawNorm
  const role = resolveVaultRole(norm)
  if (!role) return { ok: false, reason: `未分类路径（需先在 schema/profile.json 扩展角色）：${norm}` }
  if (role === 'sources') return { ok: false, reason: 'sources/ 为只读原始证据层，禁止通过写门修改或删除' }
  if (
    norm === 'wiki/index.md' ||
    norm === 'wiki/_log.md' ||
    norm === 'wiki/_graph.json' ||
    norm === 'index.md' ||
    norm === 'log.md' ||
    norm === 'purpose.md' ||
    /^wiki\/[^/]+\/index\.md$/.test(norm)
  ) {
    return { ok: false, reason: `${norm} 由系统根据知识库自动重建，不接受直接写入` }
  }
  if (role === 'schema') {
    if (norm !== 'MoE.md') {
      return { ok: false, reason: `schema/ 元数据不接受通用文档写门写入：${norm}` }
    }
    if (opts.actor !== 'human' || !opts.explicitHuman) {
      return { ok: false, reason: 'MoE.md 属于 schema 角色：仅允许人工明确指令写入，AI 不得自动改写' }
    }
  }
  return { ok: true, role, relPath: norm }
}

function fileNonEmpty(file: string): boolean {
  try {
    return fs.existsSync(file) && fs.statSync(file).size > 0
  } catch {
    return false
  }
}

/**
 * Quipu 不变量 8 的确定性证据核验：证据列表非空，且每条引用都真实指向库内存在的文件。
 * 支持：sources/<file>、notes/<file>.md、wiki/<dir>/<file>.md、MoE.md、governance/usage.json（可带 #条目id 锚点）
 */
function normalizeEvidenceList(evidence?: string[]): string[] {
  return [...new Set((evidence || []).map((e) => String(e || '').trim()).filter(Boolean))].map((e) =>
    e === 'CLAUDE.md' ? 'MoE.md' : e
  )
}

export function verifyEvidenceRefs(expertId: string, evidence: string[]): string | null {
  const refs = normalizeEvidenceList(evidence)
  if (!refs.length) return 'Quipu 写时门控拒绝：派生知识必须链接至少一条证据（sources/... 或治理记录）'
  const dir = getExpertDir(expertId)
  for (const ref of refs) {
    if (ref.includes('..')) return `证据引用含非法路径：${ref}`
    const base = ref.split('#')[0]
    let ok = false
    if (base === 'MoE.md') ok = !!readCore(expertId).trim()
    else if (base === 'governance/usage.json') ok = fileNonEmpty(path.join(dir, 'governance', 'usage.json'))
    else if (base.startsWith('sources/')) {
      ok = readSource(expertId, base).length > 0 || fileNonEmpty(path.join(dir, base))
    } else if (base.startsWith('notes/') || base.startsWith('wiki/')) {
      ok = !!getKnowledgeDoc(expertId, base)
    }
    if (!ok) return `Quipu 写时门控拒绝：证据不存在或不可核验（${ref}）`
  }
  return null
}

function ensureProvenanceValid(prov: Provenance, prevAuthorship?: Provenance['authorship']): void {
  const err = validateProvenance(provenanceToMeta(prov), prevAuthorship)
  if (err) throw new Error(`provenance 单一写门拒绝：${err}`)
}

function persistGatedDoc(
  id: string,
  relPath: string,
  title: string,
  body: string,
  prov: Provenance,
  kind: ExpertWikiKind | undefined,
  logAction: string
): ExpertKnowledgeDoc {
  const doc = writeDocToDisk(id, relPath, title, body, prov, kind)
  rebuildWikiMeta(id)
  try {
    evolveExpertIndex(id, { audit: false, decay: 0 })
  } catch {
    /* 索引演化失败不回滚已落盘正文 */
  }
  appendWikiLog(id, logAction, `${doc.path}（${doc.provenance.authorship}，review_required=${doc.provenance.review_required}）`, [
    doc.path,
  ])
  appendExpertAudit(id, {
    actor: prov.human_reviewed_at && prov.review_required === false ? 'human' : 'auto',
    action: logAction,
    detail: `${doc.path} · ${doc.title}`,
  })
  return doc
}

export interface KnowledgeWriteInput {
  path?: string
  slug?: string
  layer?: 'notes' | 'wiki'
  kind?: ExpertWikiKind
  title: string
  body: string
  actor: GateActor
  evidence?: string[]
}

/** 写 notes/wiki 文档的唯一业务入口 */
export function saveKnowledgeDocGated(expertId: string, input: KnowledgeWriteInput): ExpertKnowledgeDoc {
  if (!readExpertProfile(expertId)) throw new Error(`未找到专家：${expertId}`)
  const layer = input.layer || (input.path?.startsWith('wiki/') ? 'wiki' : 'notes')
  const kind: ExpertWikiKind = input.kind || 'concept'
  const relPath = input.path
    ? input.path
    : layer === 'wiki'
      ? wikiRelPath(kind, input.slug || slugifyWiki(input.title))
      : noteRelPath(input.slug || slugifyWiki(input.title))

  const pre = preflightExpertWrite(relPath, {
    actor: input.actor,
    explicitHuman: input.actor === 'human',
  })
  if (!pre.ok) throw new Error(`preflight 拒绝：${pre.reason}`)
  if (pre.role !== 'notes' && pre.role !== 'wiki') {
    throw new Error(`写门拒绝：该接口仅写 notes/ 或 wiki/，不能写 ${pre.role}`)
  }
  const title = String(input.title || '').trim().slice(0, 120)
  if (!title) throw new Error('写时门控拒绝：标题不能为空')
  const gate = gateExpertWrite(pre.role === 'wiki' ? 'wiki' : 'note', input.body)
  if (!gate.ok) throw new Error(`写时门控拒绝：${gate.reason}`)

  const now = new Date()
  const prev = getKnowledgeDoc(expertId, pre.relPath)
  const kindToWrite = pre.role === 'wiki' ? input.kind || prev?.kind || 'concept' : undefined

  if (input.actor === 'auto') {
    if (isExpertLocked(expertId)) throw new Error('审核锁已开启：拦截 AI 自动写入笔记与知识页，仅允许人工修改')
    const evErr = verifyEvidenceRefs(expertId, input.evidence || [])
    if (evErr) throw new Error(evErr)
    const prov = applyAiEditProvenance(
      prev?.provenance || null,
      now,
      normalizeEvidenceList(input.evidence),
      prev ? 'EDIT' : pre.role === 'wiki' ? 'FULL' : 'DRAFT'
    )
    ensureProvenanceValid(prov, prev?.provenance.authorship)
    // Quipu 矛盾不覆盖 + llm-wiki Rule 9：已人工确认的文档不被 AI 静默覆盖，原文保留并另起待审补充段
    let nextBody = gate.text
    if (prev && prev.provenance.review_required === false) {
      if (prev.body.includes(gate.text.slice(0, 60))) {
        nextBody = prev.body
      } else {
        const stamp = now.toISOString().slice(0, 16).replace('T', ' ')
        nextBody = `${prev.body}\n\n## AI 补充（待人工确认 · ${stamp}）\n\n${gate.text}`
      }
    }
    return persistGatedDoc(expertId, pre.relPath, prev?.title || title, nextBody, prov, kindToWrite, 'write:ai')
  }

  const prov = applyHumanEditProvenance(prev?.provenance || null, now)
  if (prov.ai_role !== 'NONE' && !prov.ai_last_modified) {
    prov.ai_last_modified = now.toISOString().slice(0, 16) + ':00Z'
  }
  ensureProvenanceValid(prov, prev?.provenance.authorship)
  return persistGatedDoc(expertId, pre.relPath, title, gate.text, prov, kindToWrite, 'write:human')
}

/** 追加经验/复盘行到 notes/<name>.md（默认按 AI 写入处理：必须有证据、必标 review_required，且去重） */
export function appendNoteLines(
  expertId: string,
  name: string,
  lines: string[],
  opts?: { actor?: GateActor; evidence?: string[] }
): number {
  if (!readExpertProfile(expertId)) throw new Error(`未找到专家：${expertId}`)
  const actor: GateActor = opts?.actor || 'auto'
  const relPath = noteRelPath(name)
  const pre = preflightExpertWrite(relPath, { actor, explicitHuman: actor === 'human' })
  if (!pre.ok || pre.role !== 'notes') throw new Error(`preflight 拒绝：${pre.ok ? relPath : pre.reason}`)

  const prev = getKnowledgeDoc(expertId, relPath)
  const cleaned = [
    ...new Set(
      (lines || [])
        .map((l) => String(l || '').trim())
        .filter(Boolean)
        .map((l) => (l.startsWith('- ') ? l : `- ${l}`))
    ),
  ]
  const fresh = cleaned.filter((l) => !(prev?.body || '').includes(l.replace(/^- /, '').trim()))
  if (!fresh.length) return 0

  const now = new Date()
  const title = prev?.title || (name === 'lessons' ? '使用复盘教训' : name)
  if (actor === 'auto') {
    if (isExpertLocked(expertId)) throw new Error('审核锁已开启：拦截 AI 自动写入笔记')
    const evErr = verifyEvidenceRefs(expertId, opts?.evidence || [])
    if (evErr) throw new Error(evErr)
    const prov = applyAiEditProvenance(prev?.provenance || null, now, normalizeEvidenceList(opts?.evidence), 'EDIT')
    ensureProvenanceValid(prov, prev?.provenance.authorship)
    const block = prev
      ? `${prev.body}\n\n### AI 追加（待人工确认 · ${now.toISOString().slice(0, 10)}）\n${fresh.join('\n')}`
      : fresh.join('\n')
    persistGatedDoc(expertId, relPath, title, block, prov, undefined, 'note:append-ai')
    return fresh.length
  }

  const prov = applyHumanEditProvenance(prev?.provenance || null, now)
  if (prov.ai_role !== 'NONE' && !prov.ai_last_modified) {
    prov.ai_last_modified = now.toISOString().slice(0, 16) + ':00Z'
  }
  ensureProvenanceValid(prov, prev?.provenance.authorship)
  const body = prev ? `${prev.body}\n${fresh.join('\n')}` : fresh.join('\n')
  persistGatedDoc(expertId, relPath, title, body, prov, undefined, 'note:append-human')
  return fresh.length
}

/** 人工确认评审（review confirm）：唯一清除 review_required 的评审动作（人工编辑之外） */
export function confirmExpertDocumentReview(
  expertId: string,
  relPath: string,
  readStatus?: ReadStatus
): ExpertKnowledgeDoc {
  const doc = getKnowledgeDoc(expertId, relPath)
  if (!doc) throw new Error(`未找到知识文档：${relPath}`)
  const nextStatus: ReadStatus =
    readStatus || (doc.provenance.read_status === 'UNREAD' ? 'READ' : doc.provenance.read_status)
  const prov = confirmReviewProvenance(doc.provenance, new Date(), nextStatus)
  ensureProvenanceValid(prov, doc.provenance.authorship)
  return persistGatedDoc(
    expertId,
    doc.path,
    doc.title,
    doc.body,
    prov,
    doc.layer === 'wiki' ? doc.kind : undefined,
    'review:confirm'
  )
}

/** 显式遗忘：仅人工可删除知识文档；删除同步重建索引目录并从 KeyStore 移除（遗忘传播） */
export function deleteKnowledgeDocGated(
  expertId: string,
  pathOrSlug: string,
  opts?: { actor?: GateActor }
): boolean {
  const actor: GateActor = opts?.actor || 'auto'
  if (actor !== 'human') throw new Error('Quipu 遗忘保护：删除知识文档只能由人工显式执行')
  const key = String(pathOrSlug || '').trim()
  if (!key) return false
  const doc = key.includes('/')
    ? getKnowledgeDoc(expertId, key)
    : listKnowledgeDocs(expertId).find((d) => d.slug === key || d.title === key) || null
  if (!doc) return false
  const pre = preflightExpertWrite(doc.path, { actor: 'human', explicitHuman: true })
  if (!pre.ok || (pre.role !== 'notes' && pre.role !== 'wiki')) {
    throw new Error(`preflight 拒绝删除：${pre.ok ? doc.path : pre.reason}`)
  }
  const deleted = deleteDocFromDisk(expertId, doc.path)
  if (deleted) {
    rebuildWikiMeta(expertId)
    try {
      evolveExpertIndex(expertId, { audit: false })
    } catch {
      /* 忽略索引同步失败 */
    }
    appendWikiLog(expertId, 'forget', `人工删除 ${doc.path} 并同步移除检索入口`, [doc.path])
    appendExpertAudit(expertId, { actor: 'human', action: 'doc:delete', detail: doc.path })
  }
  return deleted
}

/** schema 核心手册 MoE.md 的人工写入（带 baseVersion 乐观锁校验） */
export function saveCoreManualGated(
  expertId: string,
  prompt: string,
  opts: { actor: GateActor; baseVersion?: number; explicitHuman?: boolean }
): ReturnType<typeof commitPromptChange> {
  const expert = readExpertProfile(expertId)
  if (!expert) throw new Error(`未找到专家：${expertId}`)
  const pre = preflightExpertWrite('MoE.md', {
    actor: opts.actor,
    explicitHuman: opts.explicitHuman,
  })
  if (!pre.ok || pre.role !== 'schema') throw new Error(`preflight 拒绝：${pre.ok ? 'MoE.md' : pre.reason}`)
  if (typeof opts.baseVersion === 'number' && opts.baseVersion !== expert.version) {
    throw new Error(
      `版本冲突：专家手册已更新到 v${expert.version}（提交基于 v${opts.baseVersion}），请刷新后重试`
    )
  }
  const gate = gateExpertWrite('prompt', prompt)
  if (!gate.ok) throw new Error(`写时门控拒绝：${gate.reason}`)
  return commitPromptChange(expertId, gate.text, 'manual-edit')
}
