// Obsidian 原生图谱 · 右侧 Graph settings 设置侧栏 + 节点详情悬浮卡
import { useEffect, useState } from 'react'
import {
  fetchExpertSource,
  reviewExpertDoc,
  type ExpertKnowledgeSnapshot,
} from '../api-experts'
import { GRAPH_GROUPS, GROUP_ORDER, groupColor, type GraphNode, type GraphNodeKind } from './expert-graph-model'
import type { ForceParams } from './obsidian-graph-engine'
import type { KnowledgeSelection } from './ExpertDocInspector'



function Switch({ checked }: { checked: boolean }) {
  return (
    <label className="switch" onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" checked={checked} readOnly />
      <span style={checked ? { background: 'var(--accent)' } : undefined} />
    </label>
  )
}

interface SettingsProps {
  dark: boolean
  nodes: GraphNode[]
  hiddenGroups: Set<GraphNodeKind>
  onToggleGroup: (k: GraphNodeKind) => void
  onlyPending: boolean
  onTogglePending: () => void
  sizeFactor: number
  onSizeFactor: (v: number) => void
  linkWidthFactor: number
  onLinkWidthFactor: (v: number) => void
  textFade: number
  onTextFade: (v: number) => void
  forces: ForceParams
  onForce: (key: keyof ForceParams, val: number) => void
  onCollapse: () => void
}

export function GraphSettingsPanel(props: SettingsProps) {
  const groupCount = (k: GraphNodeKind) => props.nodes.filter((n) => n.kind === k).length

  return (
    <div
      className="moe-graph-settings absolute top-0 right-0 bottom-0 z-20 w-[268px] flex flex-col border-l"
      style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
    >
      <style>{`
        .moe-graph-settings input[type="range"] { -webkit-appearance:none; appearance:none; height:4px; background:var(--border); border-radius:2px; outline:none; cursor:pointer; }
        .moe-graph-settings input[type="range"]::-webkit-slider-thumb { -webkit-appearance:none; width:12px; height:12px; border-radius:50%; background:var(--accent); border:2px solid var(--card-bg); box-shadow:0 0 0 1px var(--accent); cursor:pointer; }
        .moe-graph-settings .switch { position:relative; width:28px; height:16px; flex:none; pointer-events:none; }
        .moe-graph-settings .switch input { opacity:0; width:0; height:0; }
        .moe-graph-settings .switch span { position:absolute; inset:0; background:var(--border); border-radius:8px; transition:background .15s; }
        .moe-graph-settings .switch span::before { content:""; position:absolute; width:12px; height:12px; left:2px; top:2px; background:var(--text-tertiary); border-radius:50%; transition:transform .15s, background .15s; }
        .moe-graph-settings .switch input:checked + span { background:var(--accent); }
        .moe-graph-settings .switch input:checked + span::before { transform:translateX(12px); background:#fff; }
        .moe-graph-settings ::-webkit-scrollbar { width:6px; }
        .moe-graph-settings ::-webkit-scrollbar-thumb { background:var(--border); border-radius:3px; }
      `}</style>

      <div className="flex-none h-10 flex items-center pl-3.5 pr-2.5 border-b" style={{ borderColor: 'var(--border)' }}>
        <span className="flex-1 text-[13px] font-semibold ">Graph settings</span>
        <button
          onClick={props.onCollapse}
          title="收起侧栏"
          className="w-[26px] h-[26px] grid place-items-center rounded bg-transparent border-none cursor-pointer"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <polyline points="9 6 15 12 9 18" />
          </svg>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto pb-5">
        {/* Groups */}
        <div className="px-3.5 py-3 border-b" style={{ borderColor: 'var(--border)' }}>
          <div className="mb-2 text-[11px] font-semibold tracking-[0.06em] uppercase ">Groups</div>
          {GROUP_ORDER.map((k) => {
            const g = GRAPH_GROUPS[k]
            const on = !props.hiddenGroups.has(k)
            return (
              <div
                key={k}
                onClick={() => props.onToggleGroup(k)}
                className="flex items-center gap-2 h-[27px] px-0.5 rounded cursor-pointer mgo-row"
              >
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: groupColor(k, props.dark) }} />
                <span className="flex-1 text-xs  truncate">{g.label}</span>
                <span className="text-[11px] " style={{ color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
                  {groupCount(k)}
                </span>
                <Switch checked={on} />
              </div>
            )
          })}
          <div
            onClick={props.onTogglePending}
            className="flex items-center gap-2 h-[27px] px-0.5 rounded cursor-pointer mgo-row"
            title="隐藏非待审的笔记与知识页（保留 MoE.md）"
          >
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: '#f59e0b' }} />
            <span className="flex-1 text-xs  truncate">仅看待审（琥珀外环）</span>
            <Switch checked={props.onlyPending} />
          </div>
        </div>

        {/* Display */}
        <div className="px-3.5 py-3 border-b" style={{ borderColor: 'var(--border)' }}>
          <div className="mb-2 text-[11px] font-semibold tracking-[0.06em] uppercase ">Display</div>
          {(
            [
              { label: 'Node size', min: 0.5, max: 2, step: 0.05, val: props.sizeFactor, set: props.onSizeFactor },
              { label: 'Link thickness', min: 0.5, max: 2, step: 0.05, val: props.linkWidthFactor, set: props.onLinkWidthFactor },
              { label: 'Text fade threshold', min: 0, max: 1, step: 0.05, val: props.textFade, set: props.onTextFade },
            ] as const
          ).map((row) => (
            <label key={row.label} className="flex items-center gap-2 h-7 text-xs ">
              <span className="w-[104px] shrink-0 truncate">{row.label}</span>
              <input
                type="range"
                min={row.min}
                max={row.max}
                step={row.step}
                value={row.val}
                onChange={(e) => row.set(parseFloat(e.target.value))}
                className="flex-1 min-w-0"
              />
              <span className="w-9 text-right text-[11px] " style={{ color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
                {row.val.toFixed(2)}
              </span>
            </label>
          ))}
        </div>

        {/* Forces */}
        <div className="px-3.5 py-3">
          <div className="mb-2 text-[11px] font-semibold tracking-[0.06em] uppercase ">Forces</div>
          {(
            [
              { label: 'Center force', key: 'centerForce', min: 0, max: 0.3, step: 0.01, fmt: (v: number) => v.toFixed(2) },
              { label: 'Repel force', key: 'repelForce', min: 50, max: 400, step: 5, fmt: (v: number) => String(Math.round(v)) },
              { label: 'Link force', key: 'linkForce', min: 0.2, max: 2, step: 0.05, fmt: (v: number) => v.toFixed(2) },
              { label: 'Link distance', key: 'linkDistance', min: 20, max: 100, step: 5, fmt: (v: number) => String(Math.round(v)) },
            ] as const
          ).map((row) => (
            <label key={row.key} className="flex items-center gap-2 h-7 text-xs ">
              <span className="w-[104px] shrink-0 truncate">{row.label}</span>
              <input
                type="range"
                min={row.min}
                max={row.max}
                step={row.step}
                value={props.forces[row.key]}
                onChange={(e) => props.onForce(row.key, parseFloat(e.target.value))}
                className="flex-1 min-w-0"
              />
              <span className="w-9 text-right text-[11px] " style={{ color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
                {row.fmt(props.forces[row.key])}
              </span>
            </label>
          ))}
        </div>
      </div>
    </div>
  )
}

interface DetailCardProps {
  dark: boolean
  expertId: string
  expertVersion: number
  expertCore: string
  snap: ExpertKnowledgeSnapshot | null
  sel: KnowledgeSelection
  focusKind: GraphNodeKind | null
  height: number
  onClose: () => void
  onFocusNode: (id: string) => void
  onReload: () => Promise<void>
  onRemoveSkill: (name: string) => void
  onOpenInList: (sel: KnowledgeSelection) => void
  setMessage: (s: string) => void
}

export function GraphDetailCard(props: DetailCardProps) {
  const { sel, snap } = props
  const [sourceText, setSourceText] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (sel.type !== 'source') return
    setSourceText('加载中…')
    fetchExpertSource(props.expertId, sel.path)
      .then(setSourceText)
      .catch((e) => setSourceText('读取失败：' + String(e?.message || e)))
  }, [sel, props.expertId])

  let title = ''
  let sub = ''
  let body = ''
  let review = false
  let badge = ''
  let sources: string[] = []
  if (sel.type === 'core') {
    title = 'MoE.md · 核心操作手册'
    sub = `schema 角色 · v${props.expertVersion} · 常驻注入`
    body = props.snap?.core || props.expertCore
    badge = '仅人工可改'
  } else if (sel.type === 'source') {
    title = `sources/${sel.path}`
    sub = '只读不可变证据 · SHA-256 锁定'
    body = sourceText
    badge = '原始证据'
  } else if (sel.type === 'doc') {
    const doc = snap ? [...snap.notes, ...snap.pages].find((d) => d.path === sel.path) : null
    title = doc?.title || sel.path
    sub = sel.path
    body = doc?.body || '（未找到该文档）'
    review = !!doc?.provenance.review_required
    badge = doc?.provenance.authorship || ''
    sources = doc?.provenance.sources || []
  } else if (sel.type === 'skill') {
    title = `技能补充：${sel.name}`
    sub = 'schema/skills.json · 受控注入（MoE.md 之后）'
    body = '运行时最多注入前 3 个技能、每个 1400 字，剥离技能路由指令，与 MoE.md 冲突时以 MoE.md 为准。'
    badge = '技能补充'
  }

  const doConfirmReview = async (path: string) => {
    setBusy(true)
    try {
      await reviewExpertDoc(props.expertId, path)
      await props.onReload()
      props.setMessage(`已确认评审 ${path}（review_required: false）。`)
    } catch (e) {
      props.setMessage('确认失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="absolute left-3 bottom-9 z-20 w-[340px] max-w-[calc(100%-290px)] rounded-lg border shadow-2xl flex flex-col"
      style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', maxHeight: props.height - 90, boxShadow: '0 8px 28px rgba(0,0,0,0.12)' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-start justify-between gap-2 px-3 pt-2.5 pb-2 border-b" style={{ borderColor: 'var(--border)' }}>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            {props.focusKind && (
              <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: groupColor(props.focusKind, props.dark) }} />
            )}
            <span className="text-[13px] font-semibold truncate" style={{ color: 'var(--text)' }} title={title}>
              {title}
            </span>
          </div>
          <div className="text-[10px]  truncate mt-0.5 font-mono">{sub}</div>
        </div>
        <button
          onClick={props.onClose}
          className=" hover:text-white bg-transparent border-none cursor-pointer text-sm leading-none px-1"
          title="关闭详情"
        >
          ×
        </button>
      </div>

      <div className="px-3 py-2 overflow-y-auto space-y-2">
        {badge && (
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] px-1.5 py-0.5 rounded border ">{badge}</span>
            {review && (
              <span className="text-[10px] px-1.5 py-0.5 rounded border border-[#f59e0b]/50 text-[#f59e0b]">待人工确认</span>
            )}
          </div>
        )}
        {sources.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 text-[10px]">
            <span className="">证据：</span>
            {sources.map((ref) => (
              <button
                key={ref}
                onClick={() => props.onFocusNode(ref)}
                className="px-1.5 py-0.5 rounded cursor-pointer border-none font-mono" style={{ background: 'var(--bg-secondary)', color: 'var(--accent)' }}
              >
                {ref}
              </button>
            ))}
          </div>
        )}
        <pre className="text-xs whitespace-pre-wrap break-words font-sans leading-relaxed m-0 max-h-[260px] overflow-y-auto" style={{ color: 'var(--text)' }}>
          {body}
        </pre>
      </div>

      <div className="px-3 py-2 border-t flex flex-wrap items-center gap-1.5" style={{ borderColor: 'var(--border)' }}>
        {sel.type === 'doc' && review && (
          <button
            onClick={() => void doConfirmReview(sel.path)}
            disabled={busy}
            className="px-2.5 py-1 rounded text-[11px] border-none text-white cursor-pointer disabled:opacity-50"
            style={{ background: 'var(--accent)' }}
          >
            {busy ? '确认中…' : '确认评审'}
          </button>
        )}
        {sel.type === 'skill' && (
          <button
            onClick={() => props.onRemoveSkill(sel.name)}
            className="mgo-panel-btn px-2.5 py-1 rounded text-[11px] border"
          >
            移出技能补充
          </button>
        )}
        {sel.type !== 'skill' && (
          <button
            onClick={() => props.onOpenInList(sel)}
            className="mgo-panel-btn px-2.5 py-1 rounded text-[11px] border"
          >
            编辑 / 完整详情 →
          </button>
        )}
      </div>
    </div>
  )
}
