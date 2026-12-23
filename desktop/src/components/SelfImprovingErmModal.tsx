// self-improving ERM 只读审计 · 全屏模态入口（Portal 挂载到 body，避免设置弹窗 overflow/transform 限制）
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fetchSelfImprovingErm, type SelfImprovingErmSnapshot } from '../api-self-improving'
import SelfImprovingErmGraph from './SelfImprovingErmGraph'

export interface SelfImprovingErmModalProps {
  onClose: () => void
  initialDir?: string
}

export function SelfImprovingErmModal({ onClose, initialDir = '' }: SelfImprovingErmModalProps) {
  const [snap, setSnap] = useState<SelfImprovingErmSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [dirInput, setDirInput] = useState(initialDir)
  const [toast, setToast] = useState<{ key: number; text: string } | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = useCallback((text: string) => {
    setToast({ key: Date.now(), text })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 6200)
  }, [])

  const load = useCallback(async (dir?: string) => {
    setLoading(true)
    setError('')
    try {
      const data = await fetchSelfImprovingErm(dir)
      setSnap(data)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setToast({ key: Date.now(), text: `加载失败：${e instanceof Error ? e.message : String(e)}` })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(initialDir || undefined)
  }, [initialDir, load])

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const tag = (document.activeElement as HTMLElement | null)?.tagName || ''
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current)
  }, [])

  const exportJson = () => {
    if (!snap) return
    const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `self-improving-erm-${snap.source}-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1500)
    showToast('export memory：已导出当前 ERM 只读投影 JSON（未修改任何记忆文件）')
  }

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex flex-col" style={{ background: 'var(--card-bg)', color: 'var(--text)' }}>
      {/* 顶部标题与来源状态 */}
      <header className="flex items-center gap-3 px-4 h-12 shrink-0 border-b" style={{ borderColor: 'var(--border)', background: 'var(--card-bg)' }}>
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-6 h-6 rounded-md grid place-items-center text-[13px] font-bold" style={{ background: 'var(--accent)', color: '#fff' }}>ERM</span>
          <span className="text-[14px] font-semibold whitespace-nowrap">self-improving · ERM 查询视图</span>
        </div>
        {snap && (
          <span
            className="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0"
            style={
              snap.source === 'live'
                ? { background: 'rgba(68,207,110,0.16)', color: '#22c55e' }
                : { background: 'rgba(233,151,63,0.16)', color: '#d97706' }
            }
            title={snap.source === 'live' ? `实时只读解析自 ${snap.rootDir}` : '默认记忆目录尚未生成数据，展示与 self.html 对齐的内置关系模型示例'}
          >
            {snap.source === 'live' ? '实时解析' : '示例投影'}
          </span>
        )}
        <span className="px-2 py-0.5 rounded-full text-[11px] border shrink-0" style={{ borderColor: 'var(--border)', color: 'var(--text-tertiary)' }}>
          只读 · 不写入文件
        </span>
        {snap && (
          <span className="text-[11px] truncate hidden lg:block" style={{ color: 'var(--text-tertiary)' }} title={snap.skillDir || ''}>
            {snap.skillInstalled ? '技能已安装' : '未定位技能目录'} · 节点按 tier/status 着色 · 边含 scoped_to / derived_from / overrides / inherited
          </span>
        )}
        <div className="flex-1" />
        <button
          onClick={onClose}
          className="px-3 py-1.5 rounded-lg border text-xs font-medium hover:opacity-85"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)', color: 'var(--text)' }}
        >
          ✕ 关闭
        </button>
      </header>

      {/* 审计目录与统计工具栏 */}
      <div className="flex flex-wrap items-center gap-2 px-4 h-11 shrink-0 border-b" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
        <span className="text-[11.5px] shrink-0" style={{ color: 'var(--text-tertiary)' }}>审计目录</span>
        <input
          value={dirInput}
          onChange={(e) => setDirInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void load(dirInput || undefined)
          }}
          placeholder={snap ? snap.rootDir : '~/self-improving（留空用默认目录）'}
          className="w-[300px] max-w-full px-2.5 py-1 rounded-md border text-[11.5px] font-mono outline-none"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
        />
        <button
          onClick={() => void load(dirInput || undefined)}
          disabled={loading}
          className="px-2.5 py-1 rounded-md text-[11.5px] font-medium text-white disabled:opacity-50"
          style={{ background: 'var(--accent)' }}
        >
          {loading ? '解析中…' : '加载'}
        </button>
        {dirInput && (
          <button
            onClick={() => {
              setDirInput('')
              void load(undefined)
            }}
            className="px-2 py-1 rounded-md text-[11.5px] border"
            style={{ borderColor: 'var(--border)', background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
          >
            默认目录
          </button>
        )}
        {snap?.source === 'demo' && (
          <span className="text-[11px] truncate" style={{ color: 'var(--text-tertiary)' }}>
            ~/self-improving/ 暂无数据，当前为示例模型投影；填入真实目录路径可审计实际记忆
          </span>
        )}
        <div className="flex-1" />
        {snap && (
          <span className="text-[11px] tabular-nums hidden md:block" style={{ color: 'var(--text-secondary)' }}>
            HOT {snap.stats.hot} · WARM {snap.stats.warm} · COLD {snap.stats.cold} · Pending {snap.stats.pending} · 命名空间 {snap.stats.namespaces}
          </span>
        )}
        <button
          onClick={() => void load(dirInput || undefined)}
          disabled={loading}
          className="px-2.5 py-1 rounded-md text-[11.5px] border"
          style={{ borderColor: 'var(--border)', background: 'var(--card-bg)', color: 'var(--text)' }}
          title="重新读取磁盘上的记忆文件"
        >
          刷新
        </button>
        <button
          onClick={exportJson}
          disabled={!snap}
          className="px-2.5 py-1 rounded-md text-[11.5px] border disabled:opacity-50"
          style={{ borderColor: 'var(--border)', background: 'var(--card-bg)', color: 'var(--text)' }}
        >
          导出 JSON
        </button>
      </div>

      {/* 图谱主体 */}
      <div className="flex-1 min-h-0 relative">
        {snap && !loading && (
          <SelfImprovingErmGraph snap={snap} showToast={showToast} onExport={exportJson} />
        )}
        {loading && (
          <div className="absolute inset-0 grid place-items-center text-sm" style={{ color: 'var(--text-tertiary)' }}>
            正在只读解析 self-improving ERM 实体与关系…
          </div>
        )}
        {error && !snap && !loading && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <div className="text-sm" style={{ color: 'var(--danger)' }}>{error}</div>
            <button
              onClick={() => {
                setDirInput('')
                void load(undefined)
              }}
              className="px-3 py-1.5 rounded-lg text-xs text-white"
              style={{ background: 'var(--accent)' }}
            >
              查看内置示例投影
            </button>
          </div>
        )}
      </div>

      {toast && (
        <div
          key={toast.key}
          className="absolute left-1/2 bottom-14 -translate-x-1/2 z-[10001] max-w-[560px] px-4 py-3 rounded-xl border shadow-2xl text-[12.5px] leading-relaxed whitespace-pre-line"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
        >
          {toast.text}
        </div>
      )}
    </div>,
    document.body
  )
}

export default SelfImprovingErmModal
