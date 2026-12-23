// 专家 · 索引演化（ERM）：KeyStore + 正确性门控 + 选择性归因 + 渐进演化
// 只动 index.json 检索入口（权重/命中/对错），绝不修改 notes/wiki 正文。
import { useCallback, useEffect, useState } from 'react'
import {
  evolveExpertIndexApi,
  fetchExpertIndex,
  fetchExpertUsage,
  recordExpertUsageApi,
  searchExpertIndexApi,
  type ExpertIndexSnapshot,
  type ExpertUsageEntry,
  type ExpertWikiHit,
} from '../api-experts'

interface Props {
  expertId: string
  updatedAt: string
  setMessage: (s: string) => void
}

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer'

export default function ExpertIndexTab({ expertId, updatedAt, setMessage }: Props) {
  const [snap, setSnap] = useState<ExpertIndexSnapshot | null>(null)
  const [usage, setUsage] = useState<ExpertUsageEntry[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<ExpertWikiHit[]>([])
  const [hitChars, setHitChars] = useState(0)
  const [searched, setSearched] = useState(false)
  const [outcome, setOutcome] = useState<'success' | 'fail' | 'corrected'>('success')
  const [feedback, setFeedback] = useState('')

  const load = useCallback(async () => {
    const [s, u] = await Promise.all([
      fetchExpertIndex(expertId).catch(() => null),
      fetchExpertUsage(expertId, 10).catch(() => [] as ExpertUsageEntry[]),
    ])
    setSnap(s)
    setUsage(u)
  }, [expertId])

  useEffect(() => {
    void load()
  }, [load, updatedAt])

  const evolve = async () => {
    setBusy('evolve')
    setMessage('')
    try {
      const r = await evolveExpertIndexApi(expertId)
      setSnap(r.snapshot)
      const x = r.result
      setMessage(
        `KeyStore 已同步到 v${r.snapshot.version}：${x.entries} 个检索入口（新增 ${x.added} / 移除 ${x.removed} / 衰减 ${x.decayed} / 新键 ${x.keysAdded}）。正文未改动。`
      )
    } catch (e) {
      setMessage('演化索引失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const search = async () => {
    if (!query.trim()) {
      setMessage('请输入检索词')
      return
    }
    setBusy('search')
    setMessage('')
    try {
      const r = await searchExpertIndexApi(expertId, query.trim())
      setHits(r.hits)
      setHitChars(r.chars)
      setSearched(true)
      setMessage(`检索命中 ${r.hits.length} 篇（运行时预算内注入 ${r.chars} 字）。`)
    } catch (e) {
      setMessage('检索失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const submitFeedback = async () => {
    if (!searched) {
      setMessage('请先在上方做一次「检索预演」，反馈只会归因到本次检索实际命中的条目。')
      return
    }
    setBusy('feedback')
    setMessage('')
    try {
      await recordExpertUsageApi(expertId, {
        source: 'manual',
        outcome,
        input: query.trim(),
        output: `检索注入 ${hits.length} 篇文档`,
        feedback: feedback.trim() || undefined,
        retrieved: hits.map((h) => h.path),
      })
      setFeedback('')
      await load()
      setMessage(
        `已把结果「${outcome}」选择性归因到本次命中的 ${hits.length} 个检索条目，其它未命中条目权重不变。`
      )
    } catch (e) {
      setMessage('记录反馈失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const entries = snap?.entries || []

  return (
    <div className="space-y-4">
      <div
        className="rounded-xl border p-3 flex items-center justify-between gap-3"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div className="min-w-0">
          <div className="text-xs font-medium">KeyStore · index.json（v{snap?.version ?? 0}）</div>
          <div className="text-[11px] mt-1 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            ERM 只维护检索入口：notes/ 与 wiki/ 文档 → 检索键 + 权重。新键须出现在标题或至少 2 篇文档中（正确性门控）；
            使用后只按实际注入的条目调权（选择性归因）；同步索引时不衰减权重，手动演化时才渐进衰减。
          </div>
        </div>
        <button
          className={BTN + ' shrink-0'}
          style={{ background: 'var(--accent)', color: '#fff' }}
          onClick={() => void evolve()}
          disabled={busy !== null}
        >
          {busy === 'evolve' ? '同步中…' : '演化索引'}
        </button>
      </div>

      <div
        className="rounded-xl border p-3 space-y-2.5"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div className="text-xs font-medium">检索预演（模拟运行时按索引取知识，预算 2500 字）</div>
        <div className="flex gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void search()
            }}
            placeholder="输入一个问题或关键词，如：视角限制"
            className="flex-1 px-2.5 py-2 rounded-lg text-xs border outline-none"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <button
            className={BTN}
            style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
            onClick={() => void search()}
            disabled={busy !== null}
          >
            {busy === 'search' ? '检索中…' : '检索'}
          </button>
        </div>
        {hits.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
              本次检索注入 retrieved：{hits.map((h) => h.path).join('、')}（共 {hitChars} 字）
            </div>
            {hits.map((h) => (
              <div
                key={h.path}
                className="px-3 py-2 rounded-lg border text-xs space-y-1"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium truncate">
                    {h.title}
                    {h.reviewRequired && (
                      <span className="ml-1.5 text-[10px] font-normal" style={{ color: 'var(--accent)' }}>
                        （AI 草稿，未经人工确认）
                      </span>
                    )}
                  </span>
                  <span className="text-[10px] font-mono shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                    {h.layer}/ · score {h.score}
                  </span>
                </div>
                <div className="text-[10px]" style={{ color: 'var(--accent)' }}>
                  命中键：{h.matchedKeys.join(' / ') || '标题匹配'}
                </div>
                <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {h.body.slice(0, 120)}
                  {h.body.length > 120 ? '…' : ''}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div
        className="rounded-xl border p-3 space-y-2"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div className="text-xs font-medium">使用后反馈（选择性归因）</div>
        <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
          {searched
            ? `只调当前检索命中的 ${hits.length} 个条目：成功 +0.1，失败/纠正 ×0.8。日常对话结束也会按真实注入的 retrieved 自动归因。`
            : '先做上方「检索预演」，即可在这里测试「只给本次实际用到的条目调权」。'}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={outcome}
            onChange={(e) => setOutcome(e.target.value as typeof outcome)}
            className="px-2 py-1.5 rounded-lg text-xs border outline-none"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            <option value="success">结果有效（success）</option>
            <option value="fail">未达成目标（fail）</option>
            <option value="corrected">被人工纠正（corrected）</option>
          </select>
          <input
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder="反馈说明（可选，如：这点写得准 / 下次别这么写）"
            className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg text-xs border outline-none"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <button
            className={BTN}
            style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
            onClick={() => void submitFeedback()}
            disabled={busy !== null || !searched}
          >
            {busy === 'feedback' ? '归因中…' : '记录并归因'}
          </button>
        </div>
        {usage.length > 0 && (
          <div className="pt-1 space-y-1 max-h-32 overflow-y-auto">
            {[...usage].reverse().slice(0, 4).map((u) => (
              <div key={u.id} className="text-[10px] truncate" style={{ color: 'var(--text-tertiary)' }}>
                {u.at.slice(0, 16).replace('T', ' ')} · {u.outcome} · {u.feedback || u.input.slice(0, 40)}
                {u.retrieved?.length ? ` · 归因 ${u.retrieved.length} 篇` : ''}
              </div>
            ))}
          </div>
        )}
      </div>

      <div>
        <div className="text-xs font-medium mb-2">索引条目（{entries.length}）</div>
        {entries.length === 0 ? (
          <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            暂无条目。在「知识底座」添加笔记或知识页后点「演化索引」即可建立检索入口。
          </div>
        ) : (
          <div className="space-y-1.5">
            {entries.map((e) => (
              <div
                key={e.slug}
                className="px-3 py-2 rounded-lg border text-xs space-y-1.5"
                style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium">
                    {e.title}
                    <span className="ml-1.5 font-mono text-[10px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                      {e.slug}
                    </span>
                  </span>
                  <span className="shrink-0 text-[10px] font-mono" style={{ color: 'var(--text-secondary)' }}>
                    权重 {e.weight.toFixed(2)} · 命中 {e.hits} · 对 {e.correct} · 错 {e.wrong}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {e.keys.map((k) => (
                    <span
                      key={k}
                      className="px-1.5 py-0.5 rounded-full text-[10px]"
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                    >
                      {k}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
