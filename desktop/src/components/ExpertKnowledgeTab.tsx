// 专家 · 知识底座：weiwenlan/llm-wiki 四层协作模型 sources → notes → wiki → schema（CLAUDE.md）
// 左侧目录树 + 右侧单文档视图；展示 provenance 溯源链，AI 写入需人工「确认评审」后才可编译进 wiki。
import { useCallback, useEffect, useState } from 'react'
import {
  compileExpertNotesApi,
  deleteExpertDoc,
  fetchExpertKnowledge,
  fetchExpertSource,
  reviewExpertDoc,
  saveExpertDoc,
  updateExpertApi,
  type ExpertInfo,
  type ExpertKnowledgeDoc,
  type ExpertKnowledgeSnapshot,
  type ExpertLLMRequest,
  type ExpertWikiKind,
} from '../api-experts'
import DocMarkdown from './ExpertDocMarkdown'
import ExpertKnowledgePanels from './ExpertKnowledgePanels'

interface Props {
  expert: ExpertInfo
  llm?: ExpertLLMRequest
  onSaved: (expert: ExpertInfo, msg: string) => void
  setMessage: (s: string) => void
}

type Sel =
  | { type: 'core' }
  | { type: 'doc'; path: string }
  | { type: 'source'; path: string }
  | { type: 'rawfile'; label: string; text: string }
  | { type: 'new'; layer: 'notes' | 'wiki'; wikiKind: ExpertWikiKind }

type Editing = { target: 'core' | 'doc'; path?: string; title: string; body: string } | null

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer border'
const BTN_GHOST =
  'px-2 py-1 rounded-md text-[11px] transition-colors disabled:opacity-50 cursor-pointer'
const INPUT =
  'w-full px-2.5 py-1.5 rounded-lg text-xs border outline-none'

const KIND_LABEL: Record<ExpertWikiKind, string> = {
  concept: '概念 concepts',
  entity: '实体 entities',
  comparison: '对比 comparisons',
}

const INPUT_STYLE = {
  background: 'var(--bg)',
  borderColor: 'var(--border)',
  color: 'var(--text)',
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

export default function ExpertKnowledgeTab({ expert, llm, onSaved, setMessage }: Props) {
  const [snap, setSnap] = useState<ExpertKnowledgeSnapshot | null>(null)
  const [sel, setSel] = useState<Sel>({ type: 'core' })
  const [editing, setEditing] = useState<Editing>(null)
  const [sourceText, setSourceText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [panel, setPanel] = useState<'ingest' | 'health' | null>(null)
  const [confirmDel, setConfirmDel] = useState(false)

  const load = useCallback(async () => {
    const next = await fetchExpertKnowledge(expert.id).catch(() => null)
    setSnap(next)
  }, [expert.id])

  useEffect(() => {
    void load()
  }, [load, expert.updatedAt, expert.version])

  useEffect(() => {
    setSel({ type: 'core' })
    setEditing(null)
    setPanel(null)
    setConfirmDel(false)
  }, [expert.id])

  useEffect(() => {
    setConfirmDel(false)
    if (sel.type === 'source') {
      setSourceText('加载中…')
      fetchExpertSource(expert.id, sel.path)
        .then(setSourceText)
        .catch((e) => setSourceText('读取失败：' + String(e?.message || e)))
    }
  }, [sel, expert.id])

  const allDocs: ExpertKnowledgeDoc[] = snap ? [...snap.notes, ...snap.pages] : []
  const selectedDoc =
    sel.type === 'doc' ? allDocs.find((d) => d.path === sel.path) || null : null

  const findDocByTarget = (target: string): ExpertKnowledgeDoc | undefined => {
    const t = target.trim().toLowerCase()
    return allDocs.find(
      (d) =>
        d.path.toLowerCase() === t ||
        d.slug.toLowerCase() === t ||
        d.title.toLowerCase() === t
    )
  }

  const navigateWikilink = (target: string) => {
    const found = findDocByTarget(target)
    if (found) {
      setEditing(null)
      setSel({ type: 'doc', path: found.path })
    } else {
      setMessage(`未找到双链目标：${target}（可在 notes/ 或 wiki/ 新建）`)
    }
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
      await load()
      onSaved(updated, `CLAUDE.md 已人工更新到 v${updated.version}。`)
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
      setSel({ type: 'doc', path: saved.path })
      await load()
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
      setSel({ type: 'doc', path: saved.path })
      await load()
      setMessage(`已写入 ${saved.path}（人工创建，已确认状态）。`)
    })

  const confirmReview = (path: string) =>
    run('review', async () => {
      await reviewExpertDoc(expert.id, path)
      await load()
      setMessage(`已确认评审 ${path}（review_required: false），现在可编译进 wiki/。`)
    })

  const removeDoc = (path: string) =>
    run('delete', async () => {
      await deleteExpertDoc(expert.id, path)
      setConfirmDel(false)
      setSel({ type: 'core' })
      await load()
      setMessage(`已删除 ${path}，并同步清理检索索引。`)
    })

  const doCompile = () =>
    run('compile', async () => {
      const r = await compileExpertNotesApi(expert.id)
      await load()
      setMessage(
        r.compiled.length
          ? `已编译 ${r.compiled.length} 篇已确认笔记到 wiki/（跳过 ${r.skippedUnreviewed.length} 篇未确认笔记）。`
          : `没有可编译的新笔记（跳过 ${r.skippedUnreviewed.length} 篇未确认笔记；请先在笔记上点「确认评审」）。`
      )
    })

  const treeItem = (label: string, active: boolean, onClick: () => void, pending = false, hint?: string) => (
    <button
      key={label + (hint || '')}
      onClick={onClick}
      className="w-full text-left px-2 py-1.5 rounded-md text-xs flex items-center justify-between gap-1.5"
      style={{
        background: active ? 'var(--bg-secondary)' : 'transparent',
        color: active ? 'var(--accent)' : 'var(--text)',
      }}
      title={hint || label}
    >
      <span className="truncate">{label}</span>
      {pending && (
        <span className="shrink-0 text-[9px] px-1 rounded border" style={{ color: 'var(--accent)', borderColor: 'var(--accent)' }}>
          待审
        </span>
      )}
    </button>
  )

  const groupTitle = (text: string, sub: string) => (
    <div className="px-2 pt-3 pb-1 flex items-baseline justify-between">
      <span className="text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
        {text}
      </span>
      <span className="text-[9px]" style={{ color: 'var(--text-tertiary)' }}>
        {sub}
      </span>
    </div>
  )

  return (
    <div className="space-y-3">
      {/* 流向说明 + 精简操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
          <span className="font-mono">sources → notes → wiki</span> · 核心规则 <span className="font-mono">CLAUDE.md</span> 常驻
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            className={BTN}
            style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            onClick={() => setPanel(panel === 'ingest' ? null : 'ingest')}
          >
            {panel === 'ingest' ? '收起录入' : '录入材料'}
          </button>
          <button
            className={BTN}
            style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            onClick={() => void doCompile()}
            disabled={busy !== null}
          >
            {busy === 'compile' ? '编译中…' : '编译已确认笔记'}
          </button>
          <button
            className={BTN}
            style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            onClick={() => setPanel('health')}
            disabled={busy !== null}
          >
            {busy === 'health' ? '体检中…' : '体检'}
          </button>
        </div>
      </div>

      <ExpertKnowledgePanels
        expertId={expert.id}
        llm={llm}
        panel={panel}
        onReload={load}
        onOpenDoc={(path) => setSel({ type: 'doc', path })}
        onClose={() => setPanel(null)}
        setMessage={setMessage}
      />

      <div
        className="rounded-xl border flex min-h-[460px] overflow-hidden"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        {/* 左：四层目录树 */}
        <aside
          className="w-56 shrink-0 border-r flex flex-col max-h-[640px] overflow-y-auto p-2"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
        >
          {groupTitle('sources/', '只读证据')}
          {!(snap?.sources.length) && (
            <div className="px-2 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
              （暂无证据，可点上方录入材料）
            </div>
          )}
          {snap?.sources.map((s) =>
            treeItem(
              s.path,
              sel.type === 'source' && sel.path === s.path,
              () => {
                setEditing(null)
                setSel({ type: 'source', path: s.path })
              },
              false,
              `SHA-256: ${s.sha256 || ''}`
            )
          )}
          {treeItem(
            'manifest.json',
            sel.type === 'rawfile' && sel.label === 'manifest.json',
            () => {
              const m = snap?.manifest || '{}'
              let pretty = m
              try {
                pretty = JSON.stringify(JSON.parse(m), null, 2)
              } catch {
                /* 原文 */
              }
              setEditing(null)
              setSel({ type: 'rawfile', label: 'sources/manifest.json', text: pretty })
            }
          )}

          {groupTitle('notes/', `协作层 · ${snap?.notes.length ?? 0}`)}
          <div className="px-1 pb-1 flex gap-1">
            <button
              className={BTN_GHOST + ' flex-1 text-left'}
              style={{ color: 'var(--text-tertiary)' }}
              onClick={() => {
                setEditing({ target: 'doc', title: '', body: '' })
                setSel({ type: 'new', layer: 'notes', wikiKind: 'concept' })
              }}
            >
              + 新建笔记
            </button>
          </div>
          {snap?.notes.map((d) =>
            treeItem(
              d.title,
              sel.type === 'doc' && sel.path === d.path,
              () => {
                setEditing(null)
                setSel({ type: 'doc', path: d.path })
              },
              d.provenance.review_required,
              d.path
            )
          )}

          {groupTitle('wiki/', `编译知识 · ${snap?.pages.length ?? 0}`)}
          {(['concept', 'entity', 'comparison'] as ExpertWikiKind[]).map((k) => {
            const list = (snap?.pages || []).filter((p) => p.kind === k)
            return (
              <div key={k}>
                <div className="px-2 pt-1.5 pb-0.5 flex items-center justify-between text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                  <span>{KIND_LABEL[k]}</span>
                  <button
                    className="cursor-pointer hover:underline"
                    style={{ color: 'var(--text-tertiary)' }}
                    onClick={() => {
                      setEditing({ target: 'doc', title: '', body: '' })
                      setSel({ type: 'new', layer: 'wiki', wikiKind: k })
                    }}
                    title={`新建 ${k} 页`}
                  >
                    + 新建
                  </button>
                </div>
                {list.map((d) =>
                  treeItem(
                    d.title,
                    sel.type === 'doc' && sel.path === d.path,
                    () => {
                      setEditing(null)
                      setSel({ type: 'doc', path: d.path })
                    },
                    d.provenance.review_required,
                    d.path
                  )
                )}
              </div>
            )
          })}

          {groupTitle('schema/', '规则层')}
          {treeItem('CLAUDE.md（核心手册）', sel.type === 'core', () => {
            setEditing(null)
            setSel({ type: 'core' })
          })}
          {treeItem('profile.json', sel.type === 'rawfile' && sel.label === 'profile.json', () => {
            setEditing(null)
            setSel({
              type: 'rawfile',
              label: 'schema/profile.json（角色与写门规则）',
              text: JSON.stringify(snap?.profileRules || {}, null, 2),
            })
          })}
          <div className="mt-3 pt-2 border-t px-2 flex flex-col gap-1 text-[10px]" style={{ borderColor: 'var(--border)' }}>
            <button
              className="text-left cursor-pointer hover:underline"
              style={{ color: 'var(--text-tertiary)' }}
              onClick={() =>
                setSel({ type: 'rawfile', label: 'wiki/index.md（自动目录）', text: snap?.indexMd || '' })
              }
            >
              wiki/index.md
            </button>
            <button
              className="text-left cursor-pointer hover:underline"
              style={{ color: 'var(--text-tertiary)' }}
              onClick={() =>
                setSel({ type: 'rawfile', label: 'wiki/_log.md（操作日志）', text: snap?.logMd || '' })
              }
            >
              wiki/_log.md
            </button>
          </div>
        </aside>

        {/* 右：单文档视图 */}
        <div className="flex-1 min-w-0 p-4 space-y-3 overflow-y-auto max-h-[640px]">
          {sel.type === 'core' && (
            <>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold">CLAUDE.md · 核心操作手册</div>
                  <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                    schema 角色 · v{expert.version} · {snap?.coreChars ?? expert.prompt.length} 字 · 常驻注入系统提示
                  </div>
                </div>
                <div className="flex gap-2 items-center">
                  <Badge text="仅人工可改" accent />
                  {!editing && (
                    <button
                      className={BTN}
                      style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                      onClick={() => setEditing({ target: 'core', title: 'CLAUDE.md', body: snap?.core || expert.prompt })}
                    >
                      人工编辑
                    </button>
                  )}
                </div>
              </div>
              <div className="text-[11px] p-2 rounded-lg" style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>
                AI 复盘与训练不会改写本文件：教训只进 notes/ 待确认，LLM 候选手册只进「门控治理」修订提案。
              </div>
              {editing?.target === 'core' ? (
                <div className="space-y-2">
                  <textarea
                    value={editing.body}
                    onChange={(e) => setEditing({ ...editing, body: e.target.value })}
                    rows={20}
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

          {sel.type === 'source' && (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="text-sm font-semibold font-mono">sources/{sel.path}</div>
                <Badge text="只读 · 不可变" />
              </div>
              <div className="text-[10px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
                SHA-256 {snap?.sources.find((s) => s.path === sel.path)?.sha256 || '—'} ·{' '}
                {snap?.sources.find((s) => s.path === sel.path)?.chars ?? 0} 字
              </div>
              <pre
                className="p-3 rounded-lg text-xs whitespace-pre-wrap break-words font-mono leading-relaxed max-h-[520px] overflow-y-auto"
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
                className="p-3 rounded-lg text-[11px] whitespace-pre-wrap break-words font-mono leading-relaxed"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
              >
                {sel.text || '（空）'}
              </pre>
            </>
          )}

          {sel.type === 'new' && editing && (
            <>
              <div className="text-sm font-semibold">
                新建 {sel.layer === 'notes' ? '协作笔记（notes/）' : `wiki 页（${KIND_LABEL[sel.wikiKind]}）`}
              </div>
              <input
                value={editing.title}
                onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                placeholder="文档标题"
                className={INPUT}
                style={INPUT_STYLE}
              />
              <textarea
                value={editing.body}
                onChange={(e) => setEditing({ ...editing, body: e.target.value })}
                rows={14}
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
                    setSel({ type: 'core' })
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
                  <div className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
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
                        onClick={() => {
                          const rel = ref.replace(/^sources\//, '')
                          setEditing(null)
                          setSel({ type: 'source', path: rel })
                        }}
                      >
                        {ref}
                      </button>
                    ) : (
                      <span key={ref} className="px-1.5 py-0.5 rounded font-mono" style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>
                        {ref}
                      </span>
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
                    rows={16}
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
                <div className="pt-3 border-t flex flex-wrap items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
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
                        setEditing({
                          target: 'doc',
                          path: selectedDoc.path,
                          title: selectedDoc.title,
                          body: selectedDoc.body,
                        })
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
      </div>
    </div>
  )
}
