// html世界右侧的「世界结构档案」面板：展示 structure.json 的摘要 / 能力 / 场景对象 / 着色器 / 地面平面 / 文案。
import type { ReactNode } from 'react'
import type { WorldStructure } from '../api-worlds'

function fmtTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function Chips({ items, mono }: { items: string[]; mono?: boolean }) {
  if (!items.length) {
    return (
      <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
        —
      </div>
    )
  }
  return (
    <div className="flex flex-wrap gap-1">
      {items.map((t) => (
        <span
          key={t}
          className={`px-1.5 py-0.5 rounded text-[10px] break-all${mono ? ' font-mono' : ''}`}
          style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}
        >
          {t}
        </span>
      ))}
    </div>
  )
}

function StructSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-[10px] mb-1" style={{ color: 'var(--text-tertiary)' }}>
        {title}
      </div>
      {children}
    </div>
  )
}

export default function WorldStructurePanel({
  structure,
  learning,
  error,
  onLearn,
  onClose,
}: {
  structure: WorldStructure | null
  learning: boolean
  error: string
  onLearn: () => void
  onClose: () => void
}) {
  return (
    <aside
      className="flex flex-col overflow-hidden absolute top-0 right-0 bottom-0 z-20 border-l"
      style={{ width: 300, borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
    >
      <div className="flex items-center gap-2 px-3 py-2 border-b shrink-0" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium flex-1">世界结构档案</div>
        <button onClick={onClose} className="text-[11px] px-1 rounded" style={{ color: 'var(--text-tertiary)' }}>
          关闭
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3">
        {!structure && (
          <>
            <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
              还没有学过这个世界的结构。学习会静态读它的 HTML，抽出引擎、场景对象、着色器、地面尺寸与能力清单，存到世界目录的
              structure.json。
            </div>
            <button
              onClick={onLearn}
              disabled={learning}
              className="px-2.5 py-1 rounded-md text-xs"
              style={{ background: 'var(--accent)', color: '#fff', opacity: learning ? 0.6 : 1 }}
            >
              {learning ? '正在学习…' : '学习结构'}
            </button>
            {error && (
              <div className="text-[11px] break-words" style={{ color: 'var(--danger)' }}>
                {error}
              </div>
            )}
          </>
        )}
        {structure && (
          <>
            <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text)' }}>
              {structure.summary}
            </div>
            <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
              学于 {fmtTime(structure.learnedAt)} · {structure.engine} · {structure.kind}
            </div>
            <StructSection title="能力">
              <Chips items={structure.features} />
            </StructSection>
            <StructSection title={`场景对象（${structure.sceneObjects.length}）`}>
              <Chips items={structure.sceneObjects} mono />
            </StructSection>
            <StructSection title={`着色器线索（${structure.shaders.length}）`}>
              <Chips items={structure.shaders} mono />
            </StructSection>
            <StructSection title="地面平面">
              {structure.groundPlanes.length === 0 ? (
                <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                  —
                </div>
              ) : (
                <div className="space-y-0.5">
                  {structure.groundPlanes.map((g, i) => (
                    <div key={i} className="text-[10px] font-mono" style={{ color: 'var(--text-secondary)' }}>
                      {g.width}×{g.height} @ ({g.x}, {g.y}, {g.z})
                    </div>
                  ))}
                </div>
              )}
            </StructSection>
            <StructSection title="页面文案">
              <Chips items={structure.uiText} />
            </StructSection>
            <button
              onClick={onLearn}
              disabled={learning}
              className="px-2.5 py-1 rounded-md text-xs border"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)', opacity: learning ? 0.6 : 1 }}
            >
              {learning ? '正在重新学习…' : '重新学习'}
            </button>
          </>
        )}
      </div>
    </aside>
  )
}
