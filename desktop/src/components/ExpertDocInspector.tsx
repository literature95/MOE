// 专家知识底座 · 单节点/单文档检查器（右侧详情栏：正文渲染、provenance 溯源、确认评审、人工编辑、删除）
// 所有写操作仍走受门控约束的 API（MoE.md 仅人工 update 升版；notes/wiki 走 saveKnowledgeDocGated）
import { useEffect, useState } from 'react'
import {
  deleteExpertDoc,
  fetchExpertSource,
  reviewExpertDoc,
  saveExpertDoc,
  saveExpertSupplementSkills,
  updateExpertApi,
  type ExpertInfo,
  type ExpertKnowledgeDoc,
  type ExpertKnowledgeSnapshot,
  type ExpertWikiKind,
} from '../api-experts'
import DocMarkdown from './ExpertDocMarkdown'

export type KnowledgeSelection =
  | { type: 'core' }
  | { type: 'skill'; name: string }
  | { type: 'doc'; path: string }
  | { type: 'source'; path: string }
  | { type: 'rawfile'; label: string; text: string }
  | { type: 'new'; layer: 'notes' | 'wiki'; wikiKind: ExpertWikiKind }

type Editing = { target: 'core' | 'doc' | 'new'; path?: string; title: string; body: string } | null

interface Props {
  expert: ExpertInfo
  snap: ExpertKnowledgeSnapshot | null
  sel: KnowledgeSelection
  onSelect: (s: KnowledgeSelection) => void
  onReload: () => Promise<void>
  onSaved: (expert: ExpertInfo, msg: string) => void
  setMessage: (s: string) => void
}

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer border'
const BTN_GHOST =
  'px-2 py-1 rounded-md text-[11px] transition-colors disabled:opacity-50 cursor-pointer'
const INPUT = 'w-full px-2.5 py-1.5 rounded-lg text-xs border outline-none'
const INPUT_STYLE = { background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }

const KIND_LABEL: Record<ExpertWikiKind, string> = {
  concept: '概念 concepts',
  entity: '实体 entities',
  comparison: '对比 comparisons',
}

function Badge({ text, accent = false }: { text: string; accent?: boolean }) {
  return (
    <span
      className="text-[10px] px-1.5 py-0.5 rounded-full border"
      style={{
        background: accent ? 'transparent' : 'var(--bg-secondary)',
        borderColor: accent ? 'var(--accent)' : 'transparent',
        color: accent ? 'var(--accent)' : 'var(--text-secondary)',
      }}
    >
      {text}
    </span>
  )
}

export default function ExpertDocInspector({
  expert,
  snap,
  sel,
  onSelect,
  onReload,
  onSaved,
  setMessage,
}: Props) {
  const [editing, setEditing] = useState<Editing>(null)
  const [sourceText, setSourceText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmDel, setConfirmDel] = useState(false)

  useEffect(() => {
    setConfirmDel(false)
    if (sel.type === 'new') setEditing({ target: 'new', title: '', body: '' })
    else setEditing(null)
    if (sel.type === 'source') {
      setSourceText('加载中…')
      fetchExpertSource(expert.id, sel.path)
        .then(setSourceText)
        .catch((e) => setSourceText('读取失败：' + String(e?.message || e)))
    }
  }, [sel, expert.id])

  const allDocs: ExpertKnowledgeDoc[] = snap ? [...snap.notes, ...snap.pages] : []
  const selectedDoc = sel.type === 'doc' ? allDocs.find((d) => d.path === sel.path) || null : null

  const navigateWikilink = (target: string) => {
    const t = target.trim().toLowerCase()
    const found = allDocs.find(
      (d) => d.path.toLowerCase() === t || d.slug.toLowerCase() === t || d.title.toLowerCase() === t
    )
    if (found) onSelect({ type: 'doc', path: found.path })
    else setMessage(`未找到双链目标：${target}（可在 notes/ 或 wiki/ 新建）`)
  }

  const run = async (key: string, fn: () => Promise<void>) => {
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

  const saveCore = () =>
    run('save-core', async () => {
      if (!editing || editing.target !== 'core') return
      const updated = await updateExpertApi(expert.id, {
        prompt: editing.body,
        baseVersion: expert.version,
      })
      setEditing(null)
      await onReload()
      onSaved(updated, `MoE.md 已人工更新到 v${updated.version}。`)
    })

  const saveDocEdit = () =>
    run('save-doc', async () => {
      if (!editing || editing.target !== 'doc' || !editing.path) return
      const prev = selectedDoc
      const layer = prev?.layer || (editing.path.startsWith('wiki/') ? 'wiki' : 'notes')
      const saved = await saveExpertDoc(expert.id, {
        path: prev?.path,
        layer,
        kind: prev?.kind || 'concept',
        title: editing.title,
        body: editing.body,
      })
      setEditing(null)
      onSelect({ type: 'doc', path: saved.path })
      await onReload()
      setMessage(`已人工保存 ${saved.path}（review_required 已清除）。`)
    })

  const saveNewDoc = () =>
    run('save-new', async () => {
      if (!editing || sel.type !== 'new') return
      if (!editing.title.trim()) throw new Error('请填写标题')
      const saved = await saveExpertDoc(expert.id, {
        layer: sel.layer,
        kind: sel.layer === 'wiki' ? sel.wikiKind : undefined,
        title: editing.title.trim(),
        body: editing.body || '（待补充）',
      })
      setEditing(null)
      onSelect({ type: 'doc', path: saved.path })
      await onReload()
      setMessage(`已写入 ${saved.path}（人工创建，已确认状态）。`)
    })

  const confirmReview = (path: string) =>
    run('review', async () => {
      await reviewExpertDoc(expert.id, path)
      await onReload()
      setMessage(`已确认评审 ${path}（review_required: false），现在可编译进 wiki/。`)
    })

  const unmountSkill = (name: string) =>
    run('unmount-skill', async () => {
      const next = (snap?.supplementSkills || []).filter((s) => s !== name)
      await saveExpertSupplementSkills(expert.id, next, false)
      onSelect({ type: 'core' })
      await onReload()
      setMessage(`已将技能「${name}」移出补充清单（不再注入运行时提示）。`)
    })

  const removeDoc = (path: string) =>
    run('delete', async () => {
      await deleteExpertDoc(expert.id, path)
      setConfirmDel(false)
      onSelect({ type: 'core' })
      await onReload()
      setMessage(`已删除 ${path}，并同步清理检索索引。`)
    })

  return (
    <div className="space-y-3">
      {sel.type === 'core' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold">MoE.md · 核心操作手册</div>
              <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                schema 角色 · v{expert.version} · {snap?.coreChars ?? expert.prompt.length} 字 · 常驻注入
              </div>
            </div>
            <div className="flex gap-2 items-center">
              <Badge text="仅人工可改" accent />
              {!editing && (
                <button
                  className={BTN}
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  onClick={() => setEditing({ target: 'core', title: 'MoE.md', body: snap?.core || expert.prompt })}
                >
                  人工编辑
                </button>
              )}
            </div>
          </div>
          <div className="text-[11px] p-2 rounded-lg space-y-1" style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>
            <div>AI 复盘与训练不会改写本文件：教训只进 notes/ 待确认，LLM 候选手册只进「门控治理」修订提案。</div>
            <div>
              完整专家 = llm-wiki 协作层 + 技能补充：本手册之后拼接技能补充（当前 {snap?.supplementSkills?.length || 0} 个），再拼接 ERM 检索知识；冲突时一律以 MoE.md 为准。
            </div>
          </div>
          {editing?.target === 'core' ? (
            <div className="space-y-2">
              <textarea
                value={editing.body}
                onChange={(e) => setEditing({ ...editing, body: e.target.value })}
                rows={18}
                className={INPUT + ' font-mono leading-relaxed resize-y'}
                style={INPUT_STYLE}
              />
              <div className="flex gap-2">
                <button
                  className={BTN}
                  style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
                  onClick={() => void saveCore()}
                  disabled={busy !== null}
                >
                  {busy === 'save-core' ? '保存中…' : '保存并升版'}
                </button>
                <button
                  className={BTN}
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  onClick={() => setEditing(null)}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <DocMarkdown text={snap?.core || expert.prompt} onNavigate={navigateWikilink} />
          )}
        </>
      )}

      {sel.type === 'skill' && (
        <>
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-semibold break-all">技能补充：{sel.name}</div>
            <Badge text="受控注入" accent />
          </div>
          <div className="text-[11px] leading-relaxed p-2.5 rounded-lg space-y-1.5" style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>
            <div>登记位置：schema/skills.json（schema 配置，仅人工可改）。</div>
            <div>运行时位于 MoE.md 核心手册之后、ERM 检索知识之前；最多注入前 3 个技能、每个 1400 字，自动剥离「加载/调用 skill_*」路由指令，与手册冲突时以 MoE.md 为准。</div>
          </div>
          {snap?.sources.some((s) => s.path.includes(sel.name)) && (
            <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              提示：下方列表或左侧 sources/ 中可查看已导入的技能原文证据。
            </div>
          )}
          <div className="flex items-center gap-2 pt-1">
            <button
              className={BTN}
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
              onClick={() => void unmountSkill(sel.name)}
              disabled={busy !== null}
            >
              {busy === 'unmount-skill' ? '移除中…' : '移出技能补充'}
            </button>
            <button
              className={BTN_GHOST}
              style={{ color: 'var(--text-tertiary)' }}
              onClick={() => onSelect({ type: 'core' })}
            >
              返回 MoE.md
            </button>
          </div>
        </>
      )}

      {sel.type === 'source' && (
        <>
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-semibold font-mono break-all">sources/{sel.path}</div>
            <Badge text="只读 · 不可变" />
          </div>
          <div className="text-[10px] font-mono break-all" style={{ color: 'var(--text-tertiary)' }}>
            SHA-256 {snap?.sources.find((s) => s.path === sel.path)?.sha256 || '—'} ·{' '}
            {snap?.sources.find((s) => s.path === sel.path)?.chars ?? 0} 字
          </div>
          <pre
            className="p-3 rounded-lg text-xs whitespace-pre-wrap break-words font-mono leading-relaxed max-h-[480px] overflow-y-auto"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
          >
            {sourceText}
          </pre>
        </>
      )}

      {sel.type === 'rawfile' && (
        <>
          <div className="text-sm font-semibold font-mono">{sel.label}</div>
          <pre
            className="p-3 rounded-lg text-[11px] whitespace-pre-wrap break-words font-mono leading-relaxed max-h-[520px] overflow-y-auto"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
          >
            {sel.text || '（空）'}
          </pre>
        </>
      )}

      {sel.type === 'new' && (
        <>
          <div className="text-sm font-semibold">
            新建 {sel.layer === 'notes' ? '协作笔记（notes/）' : `wiki 页（${KIND_LABEL[sel.wikiKind]}）`}
          </div>
          <input
            value={editing?.target === 'new' ? editing.title : ''}
            onChange={(e) =>
              setEditing({
                target: 'new',
                title: e.target.value,
                body: editing?.target === 'new' ? editing.body : '',
              })
            }
            placeholder="文档标题"
            className={INPUT}
            style={INPUT_STYLE}
          />
          <textarea
            value={editing?.target === 'new' ? editing.body : ''}
            onChange={(e) =>
              setEditing({
                target: 'new',
                title: editing?.target === 'new' ? editing.title : '',
                body: e.target.value,
              })
            }
            rows={12}
            placeholder="Markdown 正文，可用 [[其它标题]] 建立双链…"
            className={INPUT + ' leading-relaxed resize-y'}
            style={INPUT_STYLE}
          />
          <div className="flex gap-2">
            <button
              className={BTN}
              style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
              onClick={() => void saveNewDoc()}
              disabled={busy !== null}
            >
              {busy === 'save-new' ? '保存中…' : '保存'}
            </button>
            <button
              className={BTN}
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
              onClick={() => {
                setEditing(null)
                onSelect({ type: 'core' })
              }}
            >
              取消
            </button>
          </div>
        </>
      )}

      {sel.type === 'doc' && selectedDoc && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-semibold">{selectedDoc.title}</div>
              <div className="text-[11px] font-mono break-all" style={{ color: 'var(--text-tertiary)' }}>
                {selectedDoc.path} · read_status={selectedDoc.provenance.read_status}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge text={selectedDoc.provenance.authorship} />
              {selectedDoc.provenance.review_required ? (
                <Badge text="待人工确认" accent />
              ) : (
                <Badge text="已确认" />
              )}
            </div>
          </div>

          {selectedDoc.provenance.sources.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
              <span style={{ color: 'var(--text-tertiary)' }}>证据溯源：</span>
              {selectedDoc.provenance.sources.map((ref) =>
                ref.startsWith('sources/') ? (
                  <button
                    key={ref}
                    className="px-1.5 py-0.5 rounded font-mono cursor-pointer hover:underline"
                    style={{ background: 'var(--bg-secondary)', color: 'var(--accent)' }}
                    onClick={() => onSelect({ type: 'source', path: ref.replace(/^sources\//, '') })}
                  >
                    {ref}
                  </button>
                ) : (
                  <button
                    key={ref}
                    className="px-1.5 py-0.5 rounded font-mono cursor-pointer hover:underline"
                    style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                    onClick={() => {
                      const targetDoc = allDocs.find((d) => d.path === ref)
                      if (targetDoc) onSelect({ type: 'doc', path: targetDoc.path })
                      else setMessage(`证据文件：${ref}`)
                    }}
                  >
                    {ref}
                  </button>
                )
              )}
            </div>
          )}

          {editing?.target === 'doc' && editing.path === selectedDoc.path ? (
            <div className="space-y-2">
              <input
                value={editing.title}
                onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                className={INPUT}
                style={INPUT_STYLE}
              />
              <textarea
                value={editing.body}
                onChange={(e) => setEditing({ ...editing, body: e.target.value })}
                rows={14}
                className={INPUT + ' leading-relaxed resize-y'}
                style={INPUT_STYLE}
              />
              <div className="flex items-center gap-2">
                <button
                  className={BTN}
                  style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
                  onClick={() => void saveDocEdit()}
                  disabled={busy !== null}
                >
                  {busy === 'save-doc' ? '保存中…' : '人工保存（视为已确认）'}
                </button>
                <button
                  className={BTN}
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  onClick={() => setEditing(null)}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <div className="pt-1">
              <DocMarkdown text={selectedDoc.body} onNavigate={navigateWikilink} />
            </div>
          )}

          {!editing && (
            <div
              className="sticky bottom-0 pt-2.5 pb-1 border-t flex flex-wrap items-center justify-between gap-2"
              style={{ borderColor: 'var(--border)', background: 'var(--card-bg)' }}
            >
              <div className="flex items-center gap-2">
                {selectedDoc.provenance.review_required && (
                  <button
                    className={BTN}
                    style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
                    onClick={() => void confirmReview(selectedDoc.path)}
                    disabled={busy !== null}
                  >
                    {busy === 'review' ? '确认中…' : '确认评审'}
                  </button>
                )}
                <button
                  className={BTN}
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  onClick={() =>
                    setEditing({ target: 'doc', path: selectedDoc.path, title: selectedDoc.title, body: selectedDoc.body })
                  }
                >
                  编辑
                </button>
              </div>
              {confirmDel ? (
                <div className="flex items-center gap-1.5">
                  <button
                    className={BTN_GHOST}
                    style={{ background: 'var(--accent)', color: '#fff' }}
                    onClick={() => void removeDoc(selectedDoc.path)}
                  >
                    确认删除
                  </button>
                  <button
                    className={BTN_GHOST}
                    style={{ color: 'var(--text-tertiary)' }}
                    onClick={() => setConfirmDel(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  className={BTN_GHOST}
                  style={{ color: 'var(--text-tertiary)' }}
                  onClick={() => setConfirmDel(true)}
                >
                  删除此文档
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
