// 专家 · 知识底座：weiwenlan/llm-wiki 四层协作模型 sources → notes → wiki → schema（MoE.md）+ skills 技能补充
// 主视图为 Obsidian 原生风格图谱（暗色 Canvas 力导向 + Graph settings），可切回「目录列表」查看原始文件与编辑详情；
// 所有写入仍经 Quipu 写时门控。
import { useCallback, useEffect, useState } from 'react'
import {
  compileExpertNotesApi,
  fetchExpertKnowledge,
  type ExpertInfo,
  type ExpertKnowledgeSnapshot,
  type ExpertLLMRequest,
  type ExpertWikiKind,
} from '../api-experts'
import ExpertKnowledgePanels from './ExpertKnowledgePanels'
import ExpertDocInspector, { type KnowledgeSelection } from './ExpertDocInspector'
import ExpertMindGraph from './ExpertMindGraph'

interface Props {
  expert: ExpertInfo
  llm?: ExpertLLMRequest
  onSaved: (expert: ExpertInfo, msg: string) => void
  setMessage: (s: string) => void
}

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer border'
const KIND_LABEL: Record<ExpertWikiKind, string> = {
  concept: '概念 concepts',
  entity: '实体 entities',
  comparison: '对比 comparisons',
}

export default function ExpertKnowledgeTab({ expert, llm, onSaved, setMessage }: Props) {
  const [snap, setSnap] = useState<ExpertKnowledgeSnapshot | null>(null)
  const [viewMode, setViewMode] = useState<'graph' | 'list'>('graph')
  const [sel, setSel] = useState<KnowledgeSelection>({ type: 'core' })
  const [busy, setBusy] = useState<string | null>(null)
  const [panel, setPanel] = useState<'ingest' | 'health' | null>(null)

  const load = useCallback(async () => {
    const next = await fetchExpertKnowledge(expert.id).catch(() => null)
    setSnap(next)
  }, [expert.id])

  useEffect(() => {
    void load()
  }, [load, expert.updatedAt, expert.version])

  useEffect(() => {
    setSel({ type: 'core' })
    setPanel(null)
  }, [expert.id])

  const handleSelect = (next: KnowledgeSelection) => {
    setSel(next)
  }

  const openInList = (next: KnowledgeSelection) => {
    setSel(next)
    setViewMode('list')
  }

  const doCompile = async () => {
    setBusy('compile')
    setMessage('')
    try {
      const r = await compileExpertNotesApi(expert.id)
      await load()
      setMessage(
        r.compiled.length
          ? `已编译 ${r.compiled.length} 篇已确认笔记到 wiki/（跳过 ${r.skippedUnreviewed.length} 篇未确认笔记）。`
          : `没有可编译的新笔记（跳过 ${r.skippedUnreviewed.length} 篇未确认笔记；请先点「确认评审」）。`
      )
    } catch (e) {
      setMessage('编译失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const attachedSkills = snap?.supplementSkills || []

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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex rounded-lg border p-0.5"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
        >
          {(
            [
              { id: 'graph', label: '关系图谱' },
              { id: 'list', label: '目录列表' },
            ] as const
          ).map((v) => (
            <button
              key={v.id}
              onClick={() => setViewMode(v.id)}
              className="px-2.5 py-1 rounded-md text-xs cursor-pointer transition-colors"
              style={{
                background: viewMode === v.id ? 'var(--card-bg)' : 'transparent',
                color: viewMode === v.id ? 'var(--accent)' : 'var(--text-secondary)',
                fontWeight: viewMode === v.id ? 600 : 400,
              }}
            >
              {v.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            className={BTN}
            style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            onClick={() => {
              handleSelect({ type: 'new', layer: 'notes', wikiKind: 'concept' })
              setViewMode('list')
            }}
          >
            + 新建笔记
          </button>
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
            体检
          </button>
        </div>
      </div>

      <ExpertKnowledgePanels
        expertId={expert.id}
        llm={llm}
        panel={panel}
        onReload={load}
        onOpenDoc={(path) => openInList({ type: 'doc', path })}
        onClose={() => setPanel(null)}
        setMessage={setMessage}
      />

      {viewMode === 'graph' ? (
        <div
          className="rounded-xl border overflow-hidden"
          style={{ height: 'min(72vh, 720px)', background: 'var(--card-bg)', borderColor: 'var(--border)' }}
        >
          <ExpertMindGraph expertId={expert.id} onMessage={setMessage} />
        </div>
      ) : (
        <div
          className="rounded-xl border overflow-hidden flex min-h-[560px]"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
        >
          <aside
            className="w-56 shrink-0 border-r flex flex-col max-h-[680px] overflow-y-auto p-2"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
          >
            {groupTitle('sources/', '只读证据')}
            {!snap?.sources.length && (
              <div className="px-2 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                （暂无证据，可点上方录入材料）
              </div>
            )}
            {snap?.sources.map((s) =>
              treeItem(
                s.path,
                sel.type === 'source' && sel.path === s.path,
                () => handleSelect({ type: 'source', path: s.path }),
                false,
                `SHA-256: ${s.sha256 || ''}`
              )
            )}
            {treeItem('manifest.json', sel.type === 'rawfile' && sel.label.startsWith('sources/manifest'), () => {
              let pretty = snap?.manifest || '{}'
              try {
                pretty = JSON.stringify(JSON.parse(pretty), null, 2)
              } catch {
                /* 原文 */
              }
              handleSelect({ type: 'rawfile', label: 'sources/manifest.json', text: pretty })
            })}

            {groupTitle('notes/', `协作层 · ${snap?.notes.length ?? 0}`)}
            {snap?.notes.map((d) =>
              treeItem(d.title, sel.type === 'doc' && sel.path === d.path, () => handleSelect({ type: 'doc', path: d.path }), d.provenance.review_required, d.path)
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
                      onClick={() => handleSelect({ type: 'new', layer: 'wiki', wikiKind: k })}
                    >
                      + 新建
                    </button>
                  </div>
                  {list.map((d) =>
                    treeItem(d.title, sel.type === 'doc' && sel.path === d.path, () => handleSelect({ type: 'doc', path: d.path }), d.provenance.review_required, d.path)
                  )}
                </div>
              )
            })}

            {groupTitle('schema/', '规则层')}
            {treeItem('MoE.md（核心手册）', sel.type === 'core', () => handleSelect({ type: 'core' }))}
            {attachedSkills.map((name) =>
              treeItem(`技能补充：${name}`, sel.type === 'skill' && sel.name === name, () => handleSelect({ type: 'skill', name }))
            )}
            {treeItem('profile.json', sel.type === 'rawfile' && sel.label.startsWith('schema/profile'), () =>
              handleSelect({
                type: 'rawfile',
                label: 'schema/profile.json（角色与写门规则）',
                text: JSON.stringify(snap?.profileRules || {}, null, 2),
              })
            )}
            <div className="mt-3 pt-2 border-t px-2 flex flex-col gap-1 text-[10px]" style={{ borderColor: 'var(--border)' }}>
              <button
                className="text-left cursor-pointer hover:underline"
                style={{ color: 'var(--text-tertiary)' }}
                onClick={() => handleSelect({ type: 'rawfile', label: 'wiki/index.md（自动目录）', text: snap?.indexMd || '' })}
              >
                wiki/index.md
              </button>
              <button
                className="text-left cursor-pointer hover:underline"
                style={{ color: 'var(--text-tertiary)' }}
                onClick={() => handleSelect({ type: 'rawfile', label: 'wiki/_log.md（操作日志）', text: snap?.logMd || '' })}
              >
                wiki/_log.md
              </button>
            </div>
          </aside>

          <div className="flex-1 min-w-0 p-4 overflow-y-auto max-h-[680px]">
            <ExpertDocInspector
              expert={expert}
              snap={snap}
              sel={sel}
              onSelect={handleSelect}
              onReload={load}
              onSaved={onSaved}
              setMessage={setMessage}
            />
          </div>
        </div>
      )}
    </div>
  )
}
