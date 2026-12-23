// 专家 · 门控治理（Quipu 写时门控边界）：
// 写门不变量 · 审核锁 · 版本校验 · 待人工确认笔记队列（review_required） · CLAUDE.md 修订提案 · 审计与删除
import { useCallback, useEffect, useState } from 'react'
import {
  createExpertProposalApi,
  decideExpertProposalApi,
  fetchExpertGovernance,
  fetchExpertKnowledge,
  reviewExpertDoc,
  setExpertLock,
  verifyExpertIntegrityApi,
  type ExpertGovernance,
  type ExpertInfo,
  type ExpertKnowledgeDoc,
} from '../api-experts'

interface Props {
  expert: ExpertInfo
  onSaved: (expert: ExpertInfo, msg: string) => void
  onDeleted: () => Promise<void>
  setMessage: (s: string) => void
}

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer'
const INPUT = 'w-full px-2.5 py-2 rounded-lg text-xs border outline-none'
const INPUT_STYLE = {
  background: 'var(--bg)',
  borderColor: 'var(--border)',
  color: 'var(--text)',
}
const SOURCE_LABEL: Record<string, string> = {
  train: '使用复盘',
  evolve: '评测进化',
  refine: '对话进化',
  rollback: '回滚',
  manual: '人工',
}
const STATUS_LABEL: Record<string, string> = {
  pending: '待审核',
  accepted: '已采纳',
  rejected: '已拒绝',
}

const GATE_RULES = [
  'sources/ 只读：原件不可变，manifest 锁定 SHA-256，篡改只报告不掩盖',
  'CLAUDE.md 仅人工：AI 复盘只写 notes/；候选手册一律进下方修订提案',
  'AI 写必带真实证据：证据须指向库内存在的文件，伪造引用直接拒绝写入',
  'AI 写必标待确认：review_required=true；HYBRID 永不降级为 AI',
  '冲突不覆盖、删除仅人工：AI 不覆盖已确认正文；删除后同步清理检索入口',
]

export default function ExpertGovernanceTab({ expert, onSaved, onDeleted, setMessage }: Props) {
  const [gov, setGov] = useState<ExpertGovernance | null>(null)
  const [pendingDocs, setPendingDocs] = useState<ExpertKnowledgeDoc[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmDel, setConfirmDel] = useState(false)
  const [pTitle, setPTitle] = useState('')
  const [pCandidate, setPCandidate] = useState('')
  const [pReason, setPReason] = useState('')

  const load = useCallback(async () => {
    const [g, snap] = await Promise.all([
      fetchExpertGovernance(expert.id).catch(() => null),
      fetchExpertKnowledge(expert.id).catch(() => null),
    ])
    setGov(g)
    setPendingDocs(snap ? [...snap.notes, ...snap.pages].filter((d) => d.provenance.review_required) : [])
  }, [expert.id])

  useEffect(() => {
    void load()
  }, [load, expert.updatedAt, expert.version])

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    setMessage('')
    try {
      await fn()
    } catch (e) {
      setMessage('操作失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const toggleLock = () =>
    act('lock', async () => {
      const locked = await setExpertLock(expert.id, !gov?.reviewLock)
      await load()
      onSaved({ ...expert, reviewLock: locked }, locked
        ? '已开启审核锁：拦截一切 AI 自动写入（含复盘笔记），仅人工可写。'
        : '已关闭审核锁：允许带真实证据的 AI 写入 notes/（仍会标待确认）。')
    })

  const verify = (repair: boolean) =>
    act(repair ? 'repair' : 'verify', async () => {
      const integrity = await verifyExpertIntegrityApi(expert.id, repair)
      setGov((g) => (g ? { ...g, integrity } : g))
      setMessage(
        integrity.ok
          ? `CLAUDE.md 版本与哈希校验通过：v${integrity.version} · ${integrity.promptHash.slice(0, 12)}`
          : `版本校验异常 ${integrity.issues.length} 项：${integrity.issues.join('；')}`
      )
    })

  const confirmDoc = (path: string) =>
    act(`review:${path}`, async () => {
      await reviewExpertDoc(expert.id, path)
      await load()
      setMessage(`已确认评审 ${path}，剩余待确认 ${Math.max(0, pendingDocs.length - 1)} 篇。`)
    })

  const decide = (proposalId: string, accept: boolean) =>
    act(`decide:${proposalId}`, async () => {
      const r = await decideExpertProposalApi(expert.id, proposalId, accept)
      if (accept && r.expert) {
        onSaved(r.expert, `已采纳修订提案，CLAUDE.md 升版到 v${r.expert.version}。`)
      } else {
        await load()
        setMessage(accept ? '已采纳修订提案。' : '已拒绝修订提案。')
      }
    })

  const submitProposal = () =>
    act('proposal', async () => {
      if (!pCandidate.trim()) throw new Error('请填写候选手册内容')
      await createExpertProposalApi(expert.id, {
        title: pTitle.trim() || undefined,
        candidate: pCandidate,
        reason: pReason.trim() || undefined,
      })
      setPTitle('')
      setPCandidate('')
      setPReason('')
      await load()
      setMessage('已提交修订提案（基于当前手册版本），等待人工采纳。')
    })

  const proposals = [...(gov?.proposals || [])].reverse()
  const audit = [...(gov?.audit || [])].reverse()
  const integrity = gov?.integrity

  return (
    <div className="space-y-5">
      {/* Quipu 写时门控不变量 */}
      <div
        className="rounded-xl border p-3 space-y-2"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div className="text-xs font-medium">写时门控边界（Quipu 不变量 + llm-wiki 角色保护，后端强制执行）</div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          {GATE_RULES.map((r) => (
            <div key={r} className="flex items-start gap-1.5">
              <span style={{ color: 'var(--accent)' }}>•</span>
              <span>{r}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div
          className="rounded-xl border p-3 space-y-2"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between">
            <div className="text-xs font-medium">审核锁（总闸）</div>
            <span className="text-[11px]" style={{ color: gov?.reviewLock ? 'var(--accent)' : 'var(--text-tertiary)' }}>
              {gov?.reviewLock ? '已开启' : '未开启'}
            </span>
          </div>
          <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            开启后连 AI 写 notes/ 复盘笔记也被拦截，只能由你手动改或确认提案；CLAUDE.md 无论如何都只由人工改。
          </div>
          <button
            className={BTN}
            style={{
              background: gov?.reviewLock ? 'var(--bg-secondary)' : 'var(--accent)',
              color: gov?.reviewLock ? 'var(--text)' : '#fff',
            }}
            onClick={() => void toggleLock()}
            disabled={busy !== null}
          >
            {gov?.reviewLock ? '关闭审核锁' : '开启审核锁'}
          </button>
        </div>

        <div
          className="rounded-xl border p-3 space-y-2"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between">
            <div className="text-xs font-medium">CLAUDE.md 版本与哈希校验</div>
            <span className="text-[11px]" style={{ color: integrity?.ok ? 'var(--text-secondary)' : 'var(--accent)' }}>
              {integrity ? (integrity.ok ? '一致' : `异常 ${integrity.issues.length}`) : '—'}
            </span>
          </div>
          <div className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
            v{integrity?.version ?? expert.version} · {(integrity?.promptHash || '').slice(0, 16) || '—'}
          </div>
          {!integrity?.ok && !!integrity?.issues.length && (
            <div className="text-[11px]" style={{ color: 'var(--accent)' }}>
              {integrity.issues.join('；')}
            </div>
          )}
          <div className="flex gap-2">
            <button
              className={BTN}
              style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
              onClick={() => void verify(false)}
              disabled={busy !== null}
            >
              {busy === 'verify' ? '校验中…' : '校验'}
            </button>
            <button
              className={BTN}
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
              onClick={() => void verify(true)}
              disabled={busy !== null}
            >
              {busy === 'repair' ? '同步中…' : '重认当前手册哈希'}
            </button>
          </div>
        </div>
      </div>

      {/* 待人工确认的知识文档队列 */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <div className="text-xs font-medium">待人工确认队列（review_required: true · {pendingDocs.length}）</div>
          <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
            AI 写的笔记、复盘与编译页都会先出现在这里
          </div>
        </div>
        {pendingDocs.length === 0 ? (
          <div className="text-[11px] px-3 py-2.5 rounded-lg" style={{ background: 'var(--card-bg)', color: 'var(--text-tertiary)' }}>
            队列已清空：没有等待你确认的 AI 笔记或知识页。
          </div>
        ) : (
          <div className="space-y-1.5">
            {pendingDocs.map((d) => (
              <div
                key={d.path}
                className="px-3 py-2.5 rounded-lg border text-xs space-y-1.5"
                style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 truncate">
                    <span className="font-medium">{d.title}</span>
                    <span className="ml-2 font-mono text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                      {d.path} · {d.provenance.authorship}
                    </span>
                  </div>
                  <button
                    className="px-2.5 py-1 rounded-lg text-[11px] shrink-0 cursor-pointer"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                    onClick={() => void confirmDoc(d.path)}
                    disabled={busy !== null}
                  >
                    {busy === `review:${d.path}` ? '确认中…' : '确认评审'}
                  </button>
                </div>
                <details className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  <summary className="cursor-pointer" style={{ color: 'var(--text-tertiary)' }}>
                    查看正文摘要与证据（{d.provenance.sources.length} 条证据）
                  </summary>
                  <div className="mt-1 whitespace-pre-wrap leading-relaxed">{d.body.slice(0, 600)}</div>
                  {d.provenance.sources.length > 0 && (
                    <div className="mt-1 font-mono text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                      证据：{d.provenance.sources.join('、')}
                    </div>
                  )}
                </details>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* CLAUDE.md 修订提案 */}
      <div>
        <div className="text-xs font-medium mb-2">
          CLAUDE.md 修订提案（{proposals.filter((p) => p.status === 'pending').length} 待审 / {proposals.length}）
        </div>
        {proposals.length === 0 ? (
          <div className="text-[11px] mb-2" style={{ color: 'var(--text-tertiary)' }}>
            暂无修订提案。LLM 生成的手册候选会进入这里，只有你点「采纳」才会写入 CLAUDE.md。
          </div>
        ) : (
          <div className="space-y-2 mb-3">
            {proposals.map((p) => (
              <div
                key={p.id}
                className="px-3 py-2.5 rounded-lg border text-xs space-y-1.5"
                style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 truncate font-medium">
                    {p.title}
                    <span className="ml-1.5 text-[10px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                      {SOURCE_LABEL[p.source] || p.source} · 基于 v{p.baseVersion} · {p.at.slice(0, 16).replace('T', ' ')}
                    </span>
                  </div>
                  <span className="shrink-0 text-[10px]" style={{ color: p.status === 'pending' ? 'var(--accent)' : 'var(--text-tertiary)' }}>
                    {STATUS_LABEL[p.status] || p.status}
                  </span>
                </div>
                {p.reason && (
                  <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    {p.reason}
                  </div>
                )}
                <details className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  <summary className="cursor-pointer">候选手册全文（{p.candidate.length} 字）</summary>
                  <pre className="mt-1.5 whitespace-pre-wrap font-mono leading-relaxed max-h-40 overflow-y-auto">
                    {p.candidate}
                  </pre>
                </details>
                {p.status === 'pending' && (
                  <div className="flex gap-2">
                    <button
                      className={BTN}
                      style={{ background: 'var(--accent)', color: '#fff' }}
                      onClick={() => void decide(p.id, true)}
                      disabled={busy !== null}
                    >
                      {busy === `decide:${p.id}` ? '处理中…' : '采纳（写入 CLAUDE.md）'}
                    </button>
                    <button
                      className={BTN}
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                      onClick={() => void decide(p.id, false)}
                      disabled={busy !== null}
                    >
                      拒绝
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        <details className="rounded-xl border p-3 text-xs" style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}>
          <summary className="cursor-pointer font-medium">手动提交一份 CLAUDE.md 修订提案</summary>
          <div className="space-y-2 mt-3">
            <div className="grid grid-cols-2 gap-2">
              <input
                value={pTitle}
                onChange={(e) => setPTitle(e.target.value)}
                placeholder="标题（可选）"
                className={INPUT}
                style={INPUT_STYLE}
              />
              <input
                value={pReason}
                onChange={(e) => setPReason(e.target.value)}
                placeholder="修订原因（可选）"
                className={INPUT}
                style={INPUT_STYLE}
              />
            </div>
            <textarea
              value={pCandidate}
              onChange={(e) => setPCandidate(e.target.value)}
              rows={4}
              placeholder="候选手册全文"
              className={INPUT + ' font-mono leading-relaxed'}
              style={INPUT_STYLE}
            />
            <button
              className={BTN}
              style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
              onClick={() => void submitProposal()}
              disabled={busy !== null || !pCandidate.trim()}
            >
              {busy === 'proposal' ? '提交中…' : '提交提案'}
            </button>
          </div>
        </details>
      </div>

      <details className="text-xs">
        <summary className="cursor-pointer font-medium">审计日志（最近 {audit.length} 条）</summary>
        <div className="space-y-1 mt-2 max-h-52 overflow-y-auto pr-1">
          {audit.map((a) => (
            <div
              key={a.id}
              className="px-3 py-1.5 rounded-lg text-[11px] flex items-center justify-between gap-2"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
            >
              <span className="min-w-0 truncate">
                {a.at.slice(0, 16).replace('T', ' ')} · {a.actor} · {a.action} · {a.detail}
              </span>
              {typeof a.version === 'number' && (
                <span className="shrink-0 font-mono" style={{ color: 'var(--text-tertiary)' }}>
                  v{a.version}
                </span>
              )}
            </div>
          ))}
        </div>
      </details>

      <div className="pt-3 border-t flex items-center justify-between text-[11px]" style={{ borderColor: 'var(--border)', color: 'var(--text-tertiary)' }}>
        <span>删除专家会连同其本地知识目录一起移除。</span>
        {confirmDel ? (
          <div className="flex gap-2">
            <button
              className={BTN}
              style={{ background: 'var(--accent)', color: '#fff' }}
              onClick={() => void onDeleted()}
              disabled={busy !== null}
            >
              确认永久删除
            </button>
            <button className={BTN} onClick={() => setConfirmDel(false)} style={{ color: 'var(--text-secondary)' }}>
              取消
            </button>
          </div>
        ) : (
          <button className="px-2 py-1 cursor-pointer hover:underline" onClick={() => setConfirmDel(true)}>
            删除此专家
          </button>
        )}
      </div>
    </div>
  )
}
