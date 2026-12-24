// self-improving ERM 图谱 · 详情面板与 Graph settings 侧栏（主题跟随、只读展示）
import type { ErmGroup, ErmNode } from '../api-self-improving'
import type { ForceParams } from './obsidian-graph-engine'
import {
  ENTITY_TYPE_ORDER,
  ERM_GROUP_ORDER,
  ERM_GROUP_ZH,
  ERM_GROUPS,
  REL_STYLES,
  entityLabel,
  ermGroupColor,
  relLabel,
  relStyle,
} from './erm-graph-model'

export type ErmLang = 'both' | 'zh' | 'en'

const panelStyle: React.CSSProperties = {
  background: 'var(--card-bg)',
  borderColor: 'var(--border)',
  color: 'var(--text)',
}

const labelColor = { color: 'var(--text-tertiary)' }

function CheckRow({
  label,
  count,
  dot,
  checked,
  onChange,
  mono,
}: {
  label: string
  count?: number
  dot?: string
  checked: boolean
  onChange: () => void
  mono?: boolean
}) {
  return (
    <label
      className={`flex items-center gap-2 px-2 py-1 rounded-md cursor-pointer text-[12px] transition-colors hover:bg-black/5 dark:hover:bg-white/5 ${mono ? 'font-mono text-[11px]' : ''}`}
      style={{ opacity: checked ? 1 : 0.45 }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={onChange}
        className="shrink-0 w-3 h-3 accent-[var(--accent)]"
      />
      {dot && <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: dot }} />}
      <span className="flex-1 min-w-0 truncate" title={label} style={{ color: 'var(--text)' }}>
        {label}
      </span>
      {typeof count === 'number' && (
        <span className="text-[10px] tabular-nums" style={labelColor}>
          {count}
        </span>
      )}
    </label>
  )
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  onChange,
  format,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  onChange: (v: number) => void
  format?: (v: number) => string
}) {
  return (
    <div className="mb-2 last:mb-0">
      <div className="flex items-center justify-between text-[11.5px] mb-0.5">
        <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
        <span className="tabular-nums" style={labelColor}>
          {format ? format(value) : value}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full h-1.5 accent-[var(--accent)] cursor-pointer"
      />
    </div>
  )
}

export function ErmDetailPanel({
  node,
  adj,
  nodeMap,
  panelRight,
  onClose,
  onFocusNode,
}: {
  node: ErmNode
  adj: Array<{ id: string; kind: string; dir: 'out' | 'in' }>
  nodeMap: Map<string, ErmNode>
  panelRight: number
  onClose: () => void
  onFocusNode: (id: string) => void
}) {
  const dark = document.documentElement.classList.contains('dark')
  const g = ERM_GROUPS[node.group] || ERM_GROUPS.event
  const color = ermGroupColor(node.group, dark)
  const bodyText = node.meta.content || node.meta.desc || node.meta.note || ''
  const sortedAdj = adj.slice().sort((a, b) => relStyle(b.kind).priority - relStyle(a.kind).priority)
  const kvs: Array<[string, string]> = []
  if (typeof node.meta.used === 'number') kvs.push(['使用次数', `${node.meta.used}x`])
  if (node.meta.at) kvs.push(['时间', node.meta.at])
  if (node.meta.type) kvs.push(['类型', node.meta.type])
  if (node.meta.kind) kvs.push(['来源类型', node.meta.kind])
  if (node.meta.action) kvs.push(['动作', node.meta.action])
  kvs.push(['关联数', String(adj.length)])

  return (
    <div
      className="absolute top-14 z-20 w-[288px] max-h-[calc(100%-76px)] overflow-y-auto p-3.5 rounded-[10px] border shadow-2xl transition-all duration-200"
      style={{ ...panelStyle, right: panelRight }}
    >
      <div className="flex items-center gap-2 mb-2.5">
        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />
        <span className="flex-1 text-[11px] uppercase tracking-wide font-medium" style={{ color }}>
          {g.label}
        </span>
        <button
          onClick={onClose}
          title="关闭详情"
          className="w-6 h-6 grid place-items-center rounded text-xs hover:bg-black/10 dark:hover:bg-white/10"
          style={{ color: 'var(--text-tertiary)' }}
        >
          ✕
        </button>
      </div>
      <h2 className="text-[15px] font-semibold leading-snug mb-2.5 break-words" style={{ color: 'var(--text)' }}>
        {node.label}
      </h2>
      <div className="flex flex-wrap gap-1.5 mb-3">
        <span className="px-2 py-0.5 rounded-full text-[10.5px] border" style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)', borderColor: 'var(--border)' }}>
          {node.entityType}
        </span>
        {node.tier && (
          <span className="px-2 py-0.5 rounded-full text-[10.5px] text-white font-medium" style={{ background: color }}>
            {node.tier}
          </span>
        )}
        {node.status && (
          <span className="px-2 py-0.5 rounded-full text-[10.5px] border" style={{ background: 'var(--bg-secondary)', color: 'var(--text)', borderColor: 'var(--border)' }}>
            {node.status}
          </span>
        )}
        {node.scope && (
          <span className="px-2 py-0.5 rounded-full text-[10.5px] border font-mono" style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)', borderColor: 'var(--border)' }}>
            scope: {node.scope}
          </span>
        )}
      </div>
      {bodyText && (
        <div className="mb-3 p-2.5 rounded-lg text-[12px] leading-relaxed break-words" style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}>
          {bodyText}
        </div>
      )}
      <div className="mb-3">
        <div className="text-[11px] mb-1.5 font-medium" style={labelColor}>
          属性
        </div>
        <div className="space-y-1">
          {kvs.map(([k, v]) => (
            <div key={k} className="flex items-start justify-between gap-3 text-[11.5px]">
              <span className="shrink-0" style={labelColor}>{k}</span>
              <span className="text-right break-all" style={{ color: 'var(--text)' }}>{v}</span>
            </div>
          ))}
        </div>
      </div>
      {node.sourceFile && (
        <div className="mb-3">
          <div className="text-[11px] mb-1 font-medium" style={labelColor}>
            来源文件
          </div>
          <div className="font-mono text-[11px] break-all" style={{ color: 'var(--accent)' }}>
            {node.sourceFile}{node.line ? `:${node.line}` : ''}
          </div>
        </div>
      )}
      <div>
        <div className="text-[11px] mb-1.5 font-medium" style={labelColor}>
          关联节点（{sortedAdj.length}）
        </div>
        {sortedAdj.length === 0 ? (
          <div className="text-[11px] py-1" style={labelColor}>暂无关联节点</div>
        ) : (
          <ul className="space-y-0.5">
            {sortedAdj.map((a, idx) => {
              const other = nodeMap.get(a.id)
              if (!other) return null
              return (
                <li key={`${a.id}-${a.kind}-${a.dir}-${idx}`}>
                  <button
                    onClick={() => onFocusNode(other.id)}
                    className="w-full flex items-center gap-2 px-1.5 py-1 rounded text-left text-[11.5px] hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
                  >
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ background: ermGroupColor(other.group, dark) }} />
                    <span className="flex-1 min-w-0 truncate" style={{ color: 'var(--text)' }} title={other.label}>
                      {other.label}
                    </span>
                    <span className="shrink-0 text-[10px] font-mono" style={{ color: relStyle(a.kind).color }} title={`${a.dir === 'out' ? '出向' : '入向'} ${a.kind}`}>
                      {a.dir === 'out' ? '→ ' : '← '}
                      {a.kind}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

export function ErmSettingsPanel({
  nodes,
  hiddenGroups,
  onToggleGroup,
  hiddenEntities,
  onToggleEntity,
  hiddenRels,
  onToggleRel,
  relCounts,
  sizeFactor,
  onSizeFactor,
  linkWidthFactor,
  onLinkWidthFactor,
  textFade,
  onTextFade,
  colorLinks,
  onColorLinks,
  showArrows,
  onShowArrows,
  forces,
  onForce,
  onRelayout,
  onFitView,
  onCollapse,
  groupOrder = ERM_GROUP_ORDER,
  entityOrder = ENTITY_TYPE_ORDER,
  groupsLabel = 'Groups · Tier / Status',
  lang = 'both',
  onLang,
}: {
  nodes: ErmNode[]
  hiddenGroups: Set<ErmGroup>
  onToggleGroup: (g: ErmGroup) => void
  hiddenEntities: Set<string>
  onToggleEntity: (t: string) => void
  hiddenRels: Set<string>
  onToggleRel: (k: string) => void
  relCounts: Map<string, number>
  sizeFactor: number
  onSizeFactor: (v: number) => void
  linkWidthFactor: number
  onLinkWidthFactor: (v: number) => void
  textFade: number
  onTextFade: (v: number) => void
  colorLinks: boolean
  onColorLinks: (v: boolean) => void
  showArrows: boolean
  onShowArrows: (v: boolean) => void
  forces: ForceParams
  onForce: (key: keyof ForceParams, val: number) => void
  onRelayout: () => void
  onFitView: () => void
  onCollapse: () => void
  groupOrder?: ErmGroup[]
  entityOrder?: string[]
  groupsLabel?: string
  lang?: ErmLang
  onLang?: (v: ErmLang) => void
}) {
  const bi = (zh: string, en: string) => (lang === 'zh' ? zh : lang === 'en' ? en : `${zh} · ${en}`)
  const dark = document.documentElement.classList.contains('dark')
  const groupCounts = new Map<string, number>()
  const entityCounts = new Map<string, number>()
  for (const n of nodes) {
    groupCounts.set(n.group, (groupCounts.get(n.group) || 0) + 1)
    entityCounts.set(n.entityType, (entityCounts.get(n.entityType) || 0) + 1)
  }
  const relKinds = Object.keys(REL_STYLES).sort(
    (a, b) => (relCounts.get(b) || 0) - (relCounts.get(a) || 0) || REL_STYLES[b].priority - REL_STYLES[a].priority
  )

  return (
    <aside
      className="absolute top-0 right-0 bottom-0 w-[268px] z-10 flex flex-col border-l"
      style={panelStyle}
    >
      <div className="flex items-center justify-between px-3.5 h-11 shrink-0 border-b gap-1" style={{ borderColor: 'var(--border)' }}>
        <span className="text-[13px] font-medium truncate">{bi('图谱设置', 'Graph settings')}</span>
        {onLang && (
          <div className="flex items-center gap-0.5 shrink-0 rounded border p-0.5" style={{ borderColor: 'var(--border)' }}>
            {([['both', '中英'], ['zh', '中'], ['en', 'EN']] as const).map(([id, text]) => (
              <button
                key={id}
                onClick={() => onLang(id)}
                className="px-1 py-0.5 rounded text-[10px] cursor-pointer"
                style={{
                  background: lang === id ? 'var(--accent)' : 'transparent',
                  color: lang === id ? '#fff' : 'var(--text-tertiary)',
                }}
              >
                {text}
              </button>
            ))}
          </div>
        )}
        <button
          onClick={onCollapse}
          title="收起侧栏"
          className="w-7 h-7 grid place-items-center rounded hover:bg-black/5 dark:hover:bg-white/5"
          style={{ color: 'var(--text-secondary)' }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <polyline points="9 6 15 12 9 18" />
          </svg>
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-4">
        <div>
          <div className="text-[10.5px] uppercase tracking-wider mb-1.5 font-medium" style={labelColor}>
            {lang === 'en' ? groupsLabel : bi('分组', 'Groups')}
          </div>
          <div className="space-y-0.5">
            {groupOrder.map((g) => (
              <CheckRow
                key={g}
                label={(() => {
                  const zh = ERM_GROUP_ZH[g]
                  const en = ERM_GROUPS[g].label
                  return zh && zh !== en ? bi(zh, en) : en
                })()}
                dot={ermGroupColor(g, dark)}
                count={groupCounts.get(g) || 0}
                checked={!hiddenGroups.has(g)}
                onChange={() => onToggleGroup(g)}
              />
            ))}
          </div>
        </div>

        <div>
          <div className="text-[10.5px] uppercase tracking-wider mb-1.5 font-medium" style={labelColor}>
            {bi('实体类型', 'Entities · Type')}
          </div>
          <div className="space-y-0.5">
            {entityOrder.filter((t) => (entityCounts.get(t) || 0) > 0).map((t) => (
              <CheckRow
                key={t}
                label={entityLabel(t, lang)}
                count={entityCounts.get(t) || 0}
                checked={!hiddenEntities.has(t)}
                onChange={() => onToggleEntity(t)}
              />
            ))}
          </div>
        </div>

        <div>
          <div className="text-[10.5px] uppercase tracking-wider mb-1.5 font-medium" style={labelColor}>
            {bi('边关系', 'Relations')}（{relCounts.size} {bi('种', 'kinds')}）
          </div>
          <div className="space-y-0.5">
            {relKinds.map((k) => {
              const rs = REL_STYLES[k]
              const checked = !hiddenRels.has(k)
              return (
                <label
                  key={k}
                  className="flex items-center gap-2 px-2 py-1 rounded-md cursor-pointer hover:bg-black/5 dark:hover:bg-white/5"
                  style={{ opacity: checked ? 1 : 0.45 }}
                  title={`${k} · ${rs.label}`}
                >
                  <input type="checkbox" checked={checked} onChange={() => onToggleRel(k)} className="w-3 h-3 accent-[var(--accent)]" />
                  <span className="w-5 h-0 shrink-0 border-t-2" style={{ borderColor: rs.color, borderTopStyle: rs.dash.length ? 'dashed' : 'solid' }} />
                  <span className="flex-1 min-w-0 truncate text-[11px]" style={{ color: 'var(--text)' }}>
                    {relLabel(k, lang)}
                  </span>
                  <span className="text-[10px] tabular-nums" style={labelColor}>{relCounts.get(k) || 0}</span>
                </label>
              )
            })}
          </div>
        </div>

        <div>
          <div className="text-[10.5px] uppercase tracking-wider mb-1.5 font-medium" style={labelColor}>{bi('显示', 'Display')}</div>
          <SliderRow label={bi('节点大小', 'Node size')} value={sizeFactor} min={0.5} max={2} step={0.05} onChange={onSizeFactor} format={(v) => `${Math.round(v * 100)}%`} />
          <SliderRow label={bi('连线宽度', 'Link width')} value={linkWidthFactor} min={0.3} max={2.5} step={0.05} onChange={onLinkWidthFactor} format={(v) => `${Math.round(v * 100)}%`} />
          <SliderRow label={bi('文字淡出阈值', 'Text fade threshold')} value={textFade} min={0} max={1} step={0.05} onChange={onTextFade} format={(v) => v.toFixed(2)} />
          <div className="mt-1 space-y-0.5">
            <CheckRow label={bi('按关系类型着色连线', 'Color links by relation')} checked={colorLinks} onChange={() => onColorLinks(!colorLinks)} />
            <CheckRow label={bi('显示方向箭头', 'Show arrows')} checked={showArrows} onChange={() => onShowArrows(!showArrows)} />
          </div>
        </div>

        <div>
          <div className="text-[10.5px] uppercase tracking-wider mb-1.5 font-medium" style={labelColor}>{bi('力学', 'Forces')}</div>
          <SliderRow label={bi('中心力', 'Center force')} value={forces.centerForce} min={0} max={0.25} step={0.005} onChange={(v) => onForce('centerForce', v)} format={(v) => v.toFixed(3)} />
          <SliderRow label={bi('斥力', 'Repel force')} value={forces.repelForce} min={50} max={600} step={10} onChange={(v) => onForce('repelForce', v)} format={(v) => `-${v}`} />
          <SliderRow label={bi('连线力', 'Link force')} value={forces.linkForce} min={0.2} max={2} step={0.1} onChange={(v) => onForce('linkForce', v)} format={(v) => v.toFixed(1)} />
          <SliderRow label={bi('连线距离', 'Link distance')} value={forces.linkDistance} min={20} max={200} step={2} onChange={(v) => onForce('linkDistance', v)} />
          <div className="flex gap-2 mt-3">
            <button
              onClick={onRelayout}
              className="flex-1 py-1.5 rounded-md text-[11.5px] border transition-colors hover:opacity-85"
              style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              重新布局
            </button>
            <button
              onClick={onFitView}
              className="flex-1 py-1.5 rounded-md text-[11.5px] border transition-colors hover:opacity-85"
              style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              适应视图
            </button>
          </div>
        </div>
      </div>
    </aside>
  )
}
