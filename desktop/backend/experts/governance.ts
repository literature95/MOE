// 专家治理层：人工编辑权的最终保障
// 写时门控（内容校验/剥离技能路由/长度上限）· 审核锁（拦截自动改写，只能提修订提案）·
// 版本校验（prompt_hash + 版本号/历史一致性）· 修订提案（pending/accepted/rejected）· 审计日志。
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { readJson, writeJson } from '../store/io'
import {
  commitPromptChange,
  getExpertDir,
  hashText,
  readExpertProfile,
  writeExpertProfile,
} from './wiki'
import type { ExpertProfile } from './manager'

export type ExpertWriteKind = 'prompt' | 'wiki' | 'note' | 'source' | 'name'

export interface ExpertWriteGateResult {
  ok: boolean
  reason?: string
  text: string
}

export type ExpertAuditActor = 'human' | 'auto' | 'system'

export interface ExpertAuditEntry {
  id: string
  at: string
  actor: ExpertAuditActor
  action: string
  detail: string
  version?: number
}

export type ExpertProposalStatus = 'pending' | 'accepted' | 'rejected'
export type ExpertProposalSource = 'train' | 'evolve' | 'refine' | 'rollback' | 'manual'

export interface ExpertProposal {
  id: string
  at: string
  kind: 'prompt'
  title: string
  source: ExpertProposalSource
  baseVersion: number
  candidate: string
  reason: string
  status: ExpertProposalStatus
  decidedAt?: string
  decisionNote?: string
}

export interface ExpertIntegrity {
  ok: boolean
  issues: string[]
  version: number
  promptHash: string
  schemaHash: string
}

const WRITE_LIMITS: Record<ExpertWriteKind, number> = {
  prompt: 20000,
  wiki: 20000,
  note: 40000,
  source: 80000,
  name: 120,
}

const MAX_AUDIT_ENTRIES = 200
const MAX_PROPOSALS = 50

/**
 * 内化纪律：去掉"先加载/调用某个 skill"之类的路由指令。
 * 技能手册里的这类条目在内化后没有意义（专家没有"技能清单"可查），留着只会诱导模型去调用
 * skill_* 工具、重新依赖外部技能。
 */
export function stripSkillRouting(text: string): string {
  const kept = String(text)
    .split('\n')
    .filter(
      (line) =>
        !/(加载|调用|激活|启用|查阅|查看|阅读|读取|执行|遵循|使用).{0,24}(skill|技能)/i.test(line) &&
        !/skill_[a-z0-9_-]+/i.test(line) &&
        !/skills\//i.test(line) &&
        !/<skill>/i.test(line)
    )
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** 写时门控：所有写入（人工/自动）都要经过这里；空内容拒绝，手册/知识页剥离技能路由，超长截断 */
export function gateExpertWrite(kind: ExpertWriteKind, raw: string): ExpertWriteGateResult {
  let text = String(raw ?? '')
  if (!text.trim()) return { ok: false, reason: '内容不能为空', text: '' }
  if (kind === 'name' && text.trim().length > WRITE_LIMITS.name) {
    return { ok: false, reason: `名称超过 ${WRITE_LIMITS.name} 字`, text: '' }
  }
  if (kind === 'prompt' || kind === 'wiki') {
    text = stripSkillRouting(text)
    if (!text.trim()) return { ok: false, reason: '去除技能路由指令后内容为空', text: '' }
  }
  const max = WRITE_LIMITS[kind]
  if (text.length > max) text = text.slice(0, max)
  return { ok: true, text }
}

function auditFile(id: string): string {
  return path.join(getExpertDir(id), 'governance', 'audit.json')
}

function proposalsFile(id: string): string {
  return path.join(getExpertDir(id), 'governance', 'proposals.json')
}

export function appendExpertAudit(
  expertId: string,
  entry: Omit<ExpertAuditEntry, 'id' | 'at'> & { at?: string }
): ExpertAuditEntry | null {
  if (!readExpertProfile(expertId)) return null
  const full: ExpertAuditEntry = {
    id: `a-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`,
    at: entry.at || new Date().toISOString(),
    actor: entry.actor,
    action: entry.action,
    detail: String(entry.detail || '').slice(0, 500),
    version: entry.version,
  }
  const all = readJson<ExpertAuditEntry[]>(auditFile(expertId), [])
  const list = Array.isArray(all) ? all : []
  writeJson(auditFile(expertId), [...list, full].slice(-MAX_AUDIT_ENTRIES))
  return full
}

export function listExpertAudit(expertId: string, limit = 50): ExpertAuditEntry[] {
  const all = readJson<ExpertAuditEntry[]>(auditFile(expertId), [])
  const list = Array.isArray(all) ? all : []
  const n = Math.max(1, Math.min(MAX_AUDIT_ENTRIES, Math.floor(limit)))
  return list.slice(-n)
}

export function isExpertLocked(expertId: string): boolean {
  const p = readExpertProfile(expertId)
  return !!p && !!(p as ExpertProfile & { reviewLock?: boolean }).reviewLock
}

/** 审核锁：开启后拦截一切 AI 自动写入（复盘笔记、知识页、手册候选直改），仅人工可写或提提案 */
export function setExpertReviewLock(expertId: string, locked: boolean, actor: ExpertAuditActor = 'human'): boolean {
  const p = readExpertProfile(expertId)
  if (!p) throw new Error(`未找到专家：${expertId}`)
  const next: ExpertProfile = { ...p, reviewLock: !!locked }
  writeExpertProfile(next)
  appendExpertAudit(expertId, {
    actor,
    action: locked ? 'lock' : 'unlock',
    detail: locked ? '开启审核锁：拦截 AI 自动写入知识库' : '关闭审核锁：允许带证据的 AI 笔记写入',
    version: p.version,
  })
  return !!locked
}

/** 版本校验：schema 的 prompt_hash / 版本号 / 历史版本与当前档案一致 */
export function verifyExpertIntegrity(expertId: string): ExpertIntegrity {
  const profile = readExpertProfile(expertId)
  if (!profile) {
    return { ok: false, issues: ['专家不存在'], version: 0, promptHash: '', schemaHash: '' }
  }
  const sf = path.join(getExpertDir(expertId), 'schema', 'expert.json')
  const schema = readJson<{ prompt_hash?: string; version?: number }>(sf, {})
  const actual = hashText(profile.prompt || '')
  const issues: string[] = []
  if (!schema.prompt_hash) issues.push('schema 缺少 prompt_hash')
  else if (schema.prompt_hash !== actual) issues.push('CLAUDE.md 与 schema 记录的 prompt_hash 不一致')
  if (typeof schema.version !== 'number' || schema.version < 1) issues.push('schema 缺少合法版本号')
  else if (schema.version !== profile.version) issues.push('schema 版本与档案版本不一致')
  for (const h of profile.history || []) {
    if (h.version >= profile.version) issues.push(`历史版本 v${h.version} 不应不小于当前 v${profile.version}`)
  }
  return {
    ok: issues.length === 0,
    issues,
    version: profile.version,
    promptHash: actual,
    schemaHash: String(schema.prompt_hash || ''),
  }
}

/** 同步校验：人工直改 CLAUDE.md 后把 schema 的 hash 重新对齐（不改内容/版本） */
export function repairExpertIntegrity(expertId: string): ExpertIntegrity {
  const profile = readExpertProfile(expertId)
  if (!profile) return verifyExpertIntegrity(expertId)
  writeExpertProfile(profile)
  appendExpertAudit(expertId, {
    actor: 'human',
    action: 'repair',
    detail: '重新同步 schema 与 CLAUDE.md 的 prompt_hash',
    version: profile.version,
  })
  return verifyExpertIntegrity(expertId)
}

export function listExpertProposals(expertId: string): ExpertProposal[] {
  const all = readJson<ExpertProposal[]>(proposalsFile(expertId), [])
  return Array.isArray(all) ? all : []
}

/** 修订提案：自动改写被审核锁拦截、或人工提交候选手册时进入待审队列 */
export function createExpertProposal(
  expertId: string,
  input: {
    title?: string
    source: ExpertProposalSource
    candidate: string
    reason?: string
    baseVersion?: number
  }
): ExpertProposal {
  const expert = readExpertProfile(expertId)
  if (!expert) throw new Error(`未找到专家：${expertId}`)
  const gate = gateExpertWrite('prompt', input.candidate)
  if (!gate.ok) throw new Error(`写时门控拒绝：${gate.reason}`)
  const proposal: ExpertProposal = {
    id: `p-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`,
    at: new Date().toISOString(),
    kind: 'prompt',
    title: String(input.title || '').trim() || `${input.source} 候选手册`,
    source: input.source,
    baseVersion: typeof input.baseVersion === 'number' ? input.baseVersion : expert.version,
    candidate: gate.text,
    reason: String(input.reason || '').slice(0, 300),
    status: 'pending',
  }
  const all = listExpertProposals(expertId)
  writeJson(proposalsFile(expertId), [...all, proposal].slice(-MAX_PROPOSALS))
  appendExpertAudit(expertId, {
    actor: input.source === 'manual' ? 'human' : 'auto',
    action: 'proposal:create',
    detail: `${proposal.title}（${proposal.source}，基于 v${proposal.baseVersion}）`,
    version: expert.version,
  })
  return proposal
}

export function decideExpertProposal(
  expertId: string,
  proposalId: string,
  accept: boolean,
  note?: string
): { ok: boolean; error?: string; proposal?: ExpertProposal; expert?: ExpertProfile } {
  const all = listExpertProposals(expertId)
  const idx = all.findIndex((p) => p.id === proposalId)
  if (idx < 0) return { ok: false, error: `未找到修订提案：${proposalId}` }
  const p = all[idx]
  if (p.status !== 'pending') return { ok: false, error: `提案已处理：${p.status}` }
  const now = new Date().toISOString()
  let expert: ExpertProfile | undefined
  if (accept) {
    const cur = readExpertProfile(expertId)
    if (!cur) return { ok: false, error: '专家不存在' }
    if (p.baseVersion !== cur.version) {
      return {
        ok: false,
        error: `版本冲突：提案基于 v${p.baseVersion}，当前 CLAUDE.md 已是 v${cur.version}，请基于最新手册重新提交提案`,
      }
    }
    const next = commitPromptChange(expertId, p.candidate, `proposal: ${p.title}`)
    if (!next) return { ok: false, error: '专家不存在' }
    expert = next
  }
  const decided: ExpertProposal = {
    ...p,
    status: accept ? 'accepted' : 'rejected',
    decidedAt: now,
    decisionNote: note ? String(note).slice(0, 300) : undefined,
  }
  all[idx] = decided
  writeJson(proposalsFile(expertId), all)
  appendExpertAudit(expertId, {
    actor: 'human',
    action: accept ? 'proposal:accept' : 'proposal:reject',
    detail: `${p.title}${note ? `（${String(note).slice(0, 100)}）` : ''}`,
    version: expert?.version,
  })
  return { ok: true, proposal: decided, expert }
}
