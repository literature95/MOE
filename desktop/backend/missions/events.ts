// 事件触发自动化（P2-9）：任务可声明触发规则（triggers: [{ event, source? }]），
// 外部事件（通用 webhook / GitHub webhook 归一化后）按规则匹配并唤醒对应任务。
// 规则支持精确匹配、`github.*` 前缀通配、`*` 全匹配；source 可选限定来源。
import { appendEvent, listMissions } from './store'
import { triggerMission } from './runner'
import type { MissionTriggerRule } from './types'

/** 单条规则是否匹配事件名与来源 */
export function matchEventRule(rule: MissionTriggerRule, event: string, source?: string): boolean {
  const pattern = String(rule.event || '').trim().toLowerCase()
  const ev = String(event || '').trim().toLowerCase()
  if (!pattern || !ev) return false
  if (rule.source) {
    const rs = rule.source.trim().toLowerCase()
    const src = String(source || '').trim().toLowerCase()
    if (rs !== src) return false
  }
  if (pattern === '*') return true
  if (pattern.endsWith('.*')) return ev.startsWith(pattern.slice(0, -1))
  return pattern === ev
}

export interface EventInput {
  event: string
  payload?: unknown
  source?: string
}

export interface IngestResult {
  ok: boolean
  error?: string
  triggered: string[]
  matched: number
}

/** 把外部事件投递给所有匹配规则且可唤醒的任务（active/running） */
export function ingestEvent(input: EventInput): IngestResult {
  const event = String(input.event || '').trim()
  if (!event) return { ok: false, error: 'event is required', triggered: [], matched: 0 }
  const source = input.source ? String(input.source).trim() : undefined
  const matched = listMissions().filter((m) => {
    if (m.status !== 'active' && m.status !== 'running') return false
    const rules = m.triggers || []
    return rules.some((r) => matchEventRule(r, event, source))
  })
  const triggered: string[] = []
  for (const m of matched) {
    const r = triggerMission(m.id, { event, payload: input.payload, source: source || 'event' })
    if (r.ok) {
      triggered.push(m.id)
      appendEvent(m.id, { type: 'trigger', action: 'matched', rule_event: event, source: source || '' })
    }
  }
  return { ok: true, triggered, matched: matched.length }
}

function headerValue(headers: Record<string, unknown> | undefined, name: string): string {
  if (!headers) return ''
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return String(v[0] ?? '')
      return String(v ?? '')
    }
  }
  return ''
}

export interface GithubWebhookResult {
  event: string
  payload: unknown
  source: 'github'
  action: string
}

/**
 * 归一化 GitHub webhook：X-GitHub-Event + payload.action/conclusion → 统一事件名
 * 例：pull_request(opened) → github.pull_request.opened；check_run(completed/failure) → github.check_run.failed
 */
export function normalizeGithubWebhook(
  headers: Record<string, unknown> | undefined,
  payload: unknown
): GithubWebhookResult | null {
  const ghEvent = headerValue(headers, 'x-github-event').trim().toLowerCase()
  if (!ghEvent) return null
  const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const action = String(body.action || '').trim().toLowerCase()
  let event = `github.${ghEvent}`
  if (ghEvent === 'pull_request' || ghEvent === 'pull_request_review' || ghEvent === 'issues' || ghEvent === 'issue_comment') {
    event = `github.${ghEvent}.${action || 'unknown'}`
  } else if (ghEvent === 'check_run' || ghEvent === 'workflow_run') {
    const inner = (body[ghEvent] && typeof body[ghEvent] === 'object'
      ? (body[ghEvent] as Record<string, unknown>)
      : {}) as Record<string, unknown>
    const conclusion = String(inner.conclusion || body.conclusion || '').trim().toLowerCase()
    if (action === 'completed' || conclusion) {
      if (['failure', 'timed_out', 'cancelled', 'startup_failure'].includes(conclusion)) {
        event = `github.${ghEvent}.failed`
      } else if (conclusion === 'success') {
        event = `github.${ghEvent}.passed`
      } else {
        event = `github.${ghEvent}.completed`
      }
    } else if (action) {
      event = `github.${ghEvent}.${action}`
    }
  } else if (ghEvent === 'push') {
    event = 'github.push'
  }
  return { event, payload, source: 'github', action }
}
