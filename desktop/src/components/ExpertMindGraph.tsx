// 专家思维关系图谱 · 教材(绿) / 记忆(黄) / 经历(红)，每个快照即一张完整图谱
import { useCallback, useEffect, useState } from 'react'
import { fetchExpertMindGraph, type MindGraphSnapshot, type MindSnapshotSummary } from '../api-mind-graph'
import type { SelfImprovingErmSnapshot } from '../api-self-improving'
import SelfImprovingErmGraph from './SelfImprovingErmGraph'
import { MIND_ENTITY_ORDER, MIND_GROUP_ORDER } from './erm-graph-model'

interface Props {
  expertId: string
  onMessage?: (msg: string) => void
}

export default function ExpertMindGraph({ expertId, onMessage }: Props) {
  const [graph, setGraph] = useState<MindGraphSnapshot | null>(null)
  const [snapshots, setSnapshots] = useState<MindSnapshotSummary[]>([])
  const [version, setVersion] = useState<number | null>(null)
  const [toast, setToast] = useState('')

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast(''), 2600)
  }, [])

  useEffect(() => {
    setVersion(null)
    setGraph(null)
  }, [expertId])

  useEffect(() => {
    let alive = true
    fetchExpertMindGraph(expertId, version ?? undefined)
      .then(({ graph: next, snapshots: list }) => {
        if (!alive) return
        setGraph(next)
        setSnapshots(list)
        if (version == null) setVersion(next.version)
      })
      .catch((e) => {
        if (alive) showToast(e instanceof Error ? e.message : String(e))
      })
    return () => { alive = false }
  }, [expertId, version, showToast])

  const onExport = useCallback(() => {
    if (!graph) return
    const blob = new Blob([JSON.stringify(graph, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${graph.expertId}-mind-v${graph.version}.json`
    a.click()
    URL.revokeObjectURL(url)
    showToast(`v${graph.version} 已导出`)
  }, [graph, showToast])

  if (!graph) {
    return (
      <div className="w-full h-full grid place-items-center text-xs" style={{ color: 'var(--text-tertiary)' }}>
        …
      </div>
    )
  }

  const snap: SelfImprovingErmSnapshot = {
    source: 'live',
    rootDir: '',
    skillDir: null,
    skillInstalled: false,
    generatedAt: graph.generatedAt,
    heartbeat: null,
    stats: {
      hot: graph.stats.memory,
      warm: graph.stats.material,
      cold: graph.stats.experience,
      pending: 0,
      namespaces: 0,
      events: 0,
      nodes: graph.stats.nodes,
      edges: graph.stats.edges,
    },
    nodes: graph.nodes,
    edges: graph.edges,
  }

  const toolbar = (
    <div
      className="h-8 px-2 flex items-center gap-1.5 rounded-md border shadow-lg text-[12px]"
      style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
    >
      <select
        value={graph.version}
        onChange={(e) => {
          const v = Number(e.target.value)
          setVersion(v)
          onMessage?.(`v${v}`)
        }}
        className="bg-transparent border-none outline-none text-[11.5px] cursor-pointer"
        style={{ color: 'var(--text)' }}
        title="图谱快照"
      >
        {snapshots.map((s) => (
          <option key={s.version} value={s.version} style={{ background: 'var(--card-bg)', color: 'var(--text)' }}>
            v{s.version} · {s.nodes} 节点 · {s.edges} 连接
          </option>
        ))}
      </select>
    </div>
  )

  return (
    <div className="relative w-full h-full">
      <SelfImprovingErmGraph
        snap={snap}
        showToast={showToast}
        onExport={onExport}
        groupOrder={MIND_GROUP_ORDER}
        entityOrder={MIND_ENTITY_ORDER}
        groupsLabel="分组 · 层级 / 状态"
        toolbar={toolbar}
        minimal
        forceDefaults={{ centerForce: 0.018, repelForce: 520, linkForce: 1, linkDistance: 150 }}
      />
      {toast && (
        <div
          className="absolute bottom-12 left-1/2 -translate-x-1/2 z-50 px-3 py-1.5 rounded-md border shadow-lg text-xs"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
        >
          {toast}
        </div>
      )}
    </div>
  )
}
