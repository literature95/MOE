// HTML 世界：一个单文件 HTML 就是一个自成一体的世界（画面、声音、规则都在一个文件里）。
// 顶部用浏览器式标签页切换世界（+ 导入 / 双击改名 / × 删除），中间 iframe 直接打开，
// 右侧是对话窗（WorldDialog）：可在浮动小窗 / 停靠右侧两种形态间切换，按世界分开保存，可引用结构档案问 AI。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import SiriOrbCanvas from '../components/SiriOrbCanvas'
import type { AppConfig } from '../store'
import {
  deleteWorldApi,
  fetchWorldHtml,
  fetchWorldStructure,
  fetchWorlds,
  importWorldHtml,
  importWorldPath,
  learnWorldApi,
  renameWorldApi,
  type HtmlWorld,
  type WorldStructure,
} from '../api-worlds'
import WorldDialog from '../components/WorldDialog'
import WorldStructurePanel from '../components/WorldStructurePanel'

const SELECTED_KEY = 'moe_world_selected'
const DIALOG_KEY = 'moe_world_dialog_open'
const DOCK_KEY = 'moe_world_dialog_docked'

function readSavedId(): string {
  try {
    return localStorage.getItem(SELECTED_KEY) || ''
  } catch (_e) {
    return ''
  }
}
function saveSelectedId(id: string): void {
  try {
    if (id) localStorage.setItem(SELECTED_KEY, id)
    else localStorage.removeItem(SELECTED_KEY)
  } catch (_e) {
    /* localStorage 不可用时忽略 */
  }
}
function readDialogOpen(): boolean {
  try {
    return localStorage.getItem(DIALOG_KEY) !== '0'
  } catch (_e) {
    return true
  }
}
function saveDialogOpen(open: boolean): void {
  try {
    localStorage.setItem(DIALOG_KEY, open ? '1' : '0')
  } catch (_e) {
    /* 忽略 */
  }
}
function readDocked(): boolean {
  try {
    return localStorage.getItem(DOCK_KEY) === '1'
  } catch (_e) {
    return false
  }
}
function saveDocked(docked: boolean): void {
  try {
    localStorage.setItem(DOCK_KEY, docked ? '1' : '0')
  } catch (_e) {
    /* 忽略 */
  }
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

function fmtTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function HtmlWorldPage({ visible, config }: { visible: boolean; config: AppConfig }) {
  const [worlds, setWorlds] = useState<HtmlWorld[]>([])
  const [dir, setDir] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [stageUrl, setStageUrl] = useState('')
  const [stageTitle, setStageTitle] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [immersive, setImmersive] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)
  const [structure, setStructure] = useState<WorldStructure | null>(null)
  const [structureOpen, setStructureOpen] = useState(false)
  const [learning, setLearning] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(readDialogOpen)
  const [docked, setDocked] = useState(readDocked)
  const fileRef = useRef<HTMLInputElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const blobUrlRef = useRef('')

  const refresh = useCallback(async (preferId?: string) => {
    try {
      const r = await fetchWorlds()
      setWorlds(r.worlds)
      setDir(r.dir)
      if (!r.ok) setError('读取世界列表失败')
      setSelectedId((prev) => {
        const want = preferId || prev || readSavedId()
        if (want && r.worlds.some((w) => w.id === want)) return want
        return r.worlds[0]?.id || ''
      })
    } catch (e) {
      setError(String((e as Error).message || e))
    }
  }, [])

  // 切到本 tab 时刷新列表（其它页面可能往目录里写了新世界）
  useEffect(() => {
    if (visible) void refresh()
  }, [visible, refresh])

  // 窗口重新聚焦 / 页面重新可见时也刷新一次，避免列表停在旧快照（别处刚导入的新世界要能立刻看到）
  useEffect(() => {
    if (!visible) return
    const onFocus = () => void refresh()
    const onVis = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [visible, refresh])

  // 选中的世界 → 取 HTML → blob URL（自包含单文件，不依赖后端静态路由，Electron/浏览器都可用）
  useEffect(() => {
    if (!selectedId) {
      setStageUrl('')
      setStageTitle('')
      return
    }
    let alive = true
    setLoading(true)
    fetchWorldHtml(selectedId)
      .then((r) => {
        if (!alive) return
        if (!r.ok || typeof r.html !== 'string') {
          setError(r.error || '读取世界失败')
          return
        }
        const url = URL.createObjectURL(new Blob([r.html], { type: 'text/html' }))
        if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current)
        blobUrlRef.current = url
        setStageUrl(url)
        setStageTitle(r.world?.title || '')
        setError('')
      })
      .catch((e) => {
        if (alive) setError(String((e as Error).message || e))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [selectedId, reloadTick])

  // 卸载时释放 blob URL
  useEffect(() => {
    return () => {
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current)
      blobUrlRef.current = ''
    }
  }, [])

  const selectWorld = useCallback((id: string) => {
    setSelectedId(id)
    saveSelectedId(id)
  }, [])

  // 选中世界时取它已学的结构档案（没学过就是 null）
  useEffect(() => {
    setStructure(null)
    if (!selectedId) return
    let alive = true
    fetchWorldStructure(selectedId)
      .then((r) => {
        if (alive && r.ok) setStructure(r.structure || null)
      })
      .catch(() => {
        /* 结构档案读失败不打扰打开世界 */
      })
    return () => {
      alive = false
    }
  }, [selectedId])

  const toggleDialog = useCallback((open: boolean) => {
    setDialogOpen(open)
    saveDialogOpen(open)
  }, [])

  const toggleDock = useCallback(() => {
    setDocked((prev) => {
      const next = !prev
      saveDocked(next)
      return next
    })
  }, [])

  const learnStructure = useCallback(async () => {
    if (!selectedId) return
    setLearning(true)
    try {
      const r = await learnWorldApi(selectedId)
      if (!r.ok || !r.structure) {
        setError(r.error || '学习结构失败')
        return
      }
      setStructure(r.structure)
      setStructureOpen(true)
      setError('')
      await refresh()
    } catch (e) {
      setError(String((e as Error).message || e))
    } finally {
      setLearning(false)
    }
  }, [selectedId, refresh])

  const importFile = useCallback(
    async (file: File) => {
      setBusy(true)
      try {
        const text = await file.text()
        const r = await importWorldHtml(text, { source: file.name })
        if (!r.ok || !r.world) {
          setError(r.error || '导入失败')
          return
        }
        setError('')
        saveSelectedId(r.world.id)
        await refresh(r.world.id)
      } catch (e) {
        setError(String((e as Error).message || e))
      } finally {
        setBusy(false)
      }
    },
    [refresh]
  )

  const importFromPath = useCallback(async () => {
    const p = window.prompt('输入本机 HTML 文件的完整路径')
    if (!p || !p.trim()) return
    setBusy(true)
    try {
      const r = await importWorldPath(p.trim())
      if (!r.ok || !r.world) {
        setError(r.error || '导入失败')
        return
      }
      setError('')
      saveSelectedId(r.world.id)
      await refresh(r.world.id)
    } catch (e) {
      setError(String((e as Error).message || e))
    } finally {
      setBusy(false)
    }
  }, [refresh])

  const onRename = useCallback(
    async (w: HtmlWorld) => {
      const next = window.prompt('世界名称', w.title)
      if (next === null) return
      const r = await renameWorldApi(w.id, next)
      if (!r.ok) {
        setError(r.error || '重命名失败')
        return
      }
      if (w.id === selectedId) setStageTitle(r.world?.title || w.title)
      await refresh()
    },
    [refresh, selectedId]
  )

  const onDelete = useCallback(
    async (w: HtmlWorld) => {
      if (!window.confirm(`删除世界「${w.title}」？文件会一起删掉，不可恢复。`)) return
      const r = await deleteWorldApi(w.id)
      if (!r.ok) {
        setError(r.error || '删除失败')
        return
      }
      if (w.id === selectedId) {
        setSelectedId('')
        saveSelectedId('')
      }
      await refresh()
    },
    [refresh, selectedId]
  )

  const onDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault()
      setDragOver(false)
      const files = Array.from(e.dataTransfer.files || [])
      const html = files.find((f) => /\.html?$/i.test(f.name))
      if (html) void importFile(html)
      else if (files.length) setError('只支持单文件 .html / .htm')
    },
    [importFile]
  )

  const toggleFullscreen = useCallback(() => {
    const el = stageRef.current
    if (!el) return
    if (document.fullscreenElement) void document.exitFullscreen()
    else void el.requestFullscreen?.().catch(() => {})
  }, [])

  const selected = worlds.find((w) => w.id === selectedId) || null
  const dialogOffset = structureOpen ? 324 : 24

  return (
    <div
      className="flex-1 flex flex-col overflow-hidden min-h-0 relative"
      style={{ display: visible ? 'flex' : 'none' }}
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={onDrop}
    >
      {!immersive && (
        <>
          {/* 浏览器式标签栏：每个世界一个标签，+ 导入，双击改名，× 删除 */}
          <div
            className="shrink-0 flex items-end gap-0.5 px-2 pt-1.5 border-b overflow-x-auto"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)', minHeight: 36 }}
          >
            {worlds.map((w) => {
              const on = w.id === selectedId
              return (
                <div
                  key={w.id}
                  onClick={() => selectWorld(w.id)}
                  onDoubleClick={() => void onRename(w)}
                  title={`${w.title} · ${fmtBytes(w.bytes)} · 双击改名，× 删除`}
                  className="group flex items-center gap-1.5 pl-3 pr-1.5 h-8 rounded-t-lg text-xs cursor-pointer shrink-0 max-w-[220px] border border-b-0 select-none transition-colors"
                  style={{
                    background: on ? 'var(--bg)' : 'transparent',
                    borderColor: on ? 'var(--border)' : 'transparent',
                    color: on ? 'var(--text)' : 'var(--text-tertiary)',
                    marginBottom: -1,
                  }}
                >
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{
                      background: w.learned ? 'var(--accent)' : 'var(--text-tertiary)',
                      opacity: w.learned ? 1 : 0.45,
                    }}
                    title={w.learned ? '已学结构' : '未学结构'}
                  />
                  <span className="truncate flex-1">{w.title}</span>
                  <button
                    title="删除世界"
                    onClick={(e) => {
                      e.stopPropagation()
                      void onDelete(w)
                    }}
                    className={`shrink-0 w-4 h-4 rounded flex items-center justify-center text-[10px] hover:opacity-100 ${
                      on ? 'opacity-50' : 'opacity-0 group-hover:opacity-70'
                    }`}
                    style={{ color: on ? 'var(--text)' : 'var(--text-tertiary)' }}
                  >
                    ✕
                  </button>
                </div>
              )
            })}
            <button
              title="导入 HTML 文件（也可以直接把 .html 拖进来）"
              onClick={() => fileRef.current?.click()}
              disabled={busy}
              className="shrink-0 w-7 h-7 mb-0.5 ml-1 rounded-md text-sm flex items-center justify-center hover:bg-[var(--bg)] transition-colors"
              style={{ color: 'var(--text-secondary)', opacity: busy ? 0.5 : 1 }}
            >
              +
            </button>
            {worlds.length === 0 && (
              <span className="text-[11px] pb-1.5 pl-1" style={{ color: 'var(--text-tertiary)' }}>
                还没有世界，点 + 导入一个单文件 HTML
              </span>
            )}
          </div>

          {/* 工具栏 */}
          <div
            className="flex items-center gap-1.5 px-3 py-1 border-b shrink-0"
            style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
          >
            <div className="text-[11px] font-medium truncate flex-1" style={{ color: 'var(--text)' }}>
              {stageTitle || '未选择世界'}
              {selected && (
                <span className="ml-2 font-normal" style={{ color: 'var(--text-tertiary)' }}>
                  {fmtBytes(selected.bytes)} · {fmtTime(selected.updatedAt)}
                </span>
              )}
            </div>
            <button
              onClick={() => void importFromPath()}
              disabled={busy}
              className="px-2 py-0.5 rounded text-[11px]"
              style={{ color: 'var(--text-secondary)', opacity: busy ? 0.5 : 1 }}
            >
              从路径导入
            </button>
            <button
              onClick={() => void refresh()}
              title="重新读取世界列表"
              className="px-2 py-0.5 rounded text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              刷新
            </button>
            <button
              onClick={() => setReloadTick((t) => t + 1)}
              disabled={!selectedId}
              className="px-2 py-0.5 rounded text-[11px]"
              style={{ color: 'var(--text-secondary)', opacity: selectedId ? 1 : 0.4 }}
            >
              重新载入
            </button>
            <button
              onClick={() => {
                if (stageUrl) window.open(stageUrl, '_blank')
              }}
              disabled={!stageUrl}
              className="px-2 py-0.5 rounded text-[11px]"
              style={{ color: 'var(--text-secondary)', opacity: stageUrl ? 1 : 0.4 }}
            >
              新窗口
            </button>
            <button
              onClick={toggleFullscreen}
              disabled={!stageUrl}
              className="px-2 py-0.5 rounded text-[11px]"
              style={{ color: 'var(--text-secondary)', opacity: stageUrl ? 1 : 0.4 }}
            >
              全屏
            </button>
            <button
              onClick={() => setStructureOpen((v) => !v)}
              disabled={!selectedId}
              className="px-2 py-0.5 rounded text-[11px]"
              style={{
                color: structureOpen ? 'var(--accent)' : 'var(--text-secondary)',
                opacity: selectedId ? 1 : 0.4,
              }}
            >
              结构{selected?.learned ? ' ✓' : ''}
            </button>
            <button
              onClick={() => setImmersive(true)}
              title="隐藏标签栏与工具栏，只留世界"
              className="px-2 py-0.5 rounded text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              沉浸
            </button>
          </div>
        </>
      )}

      <div className={docked ? 'flex-1 flex min-h-0 relative' : 'flex-1 min-h-0 relative'}>
      <div ref={stageRef} className="flex-1 min-h-0 relative" style={{ background: '#0b0d0f' }}>
        {stageUrl ? (
          <iframe
            key={stageUrl}
            src={stageUrl}
            title={stageTitle || 'html 世界'}
            className="absolute inset-0 w-full h-full border-0"
            allow="fullscreen; pointer-lock; autoplay; gamepad; accelerometer; gyroscope"
            allowFullScreen
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="text-center space-y-3 px-6">
              <div className="text-sm" style={{ color: '#e8e4da' }}>
                {worlds.length ? '从顶部标签选一个世界打开' : '把一个单文件 HTML 变成你的一个世界'}
              </div>
              <div className="text-xs leading-relaxed" style={{ color: 'rgba(232,228,218,.55)' }}>
                点标签栏的「+」或把 .html 文件拖进来；它会被收进本机的世界目录，离线也能打开。
              </div>
              {worlds.length === 0 && (
                <div className="flex items-center justify-center gap-2 pt-1">
                  <button
                    onClick={() => fileRef.current?.click()}
                    disabled={busy}
                    className="px-3 py-1.5 rounded-md text-xs"
                    style={{ background: 'var(--accent)', color: '#fff', opacity: busy ? 0.6 : 1 }}
                  >
                    {busy ? '导入中…' : '导入 HTML'}
                  </button>
                  <button
                    onClick={() => void importFromPath()}
                    disabled={busy}
                    className="px-3 py-1.5 rounded-md text-xs border"
                    style={{ borderColor: 'rgba(232,228,218,.28)', color: '#e8e4da' }}
                  >
                    从路径导入
                  </button>
                </div>
              )}
              {dir && (
                <div
                  className="text-[10px] font-mono truncate max-w-[520px] mx-auto"
                  style={{ color: 'rgba(232,228,218,.38)' }}
                  title={dir}
                >
                  {dir}
                </div>
              )}
            </div>
          </div>
        )}
        {loading && (
          <div
            className="absolute inset-0 flex items-center justify-center text-xs"
            style={{ background: 'rgba(11,13,15,.6)', color: '#e8e4da' }}
          >
            世界加载中…
          </div>
        )}
        {immersive && (
          <button
            onClick={() => setImmersive(false)}
            className="absolute top-3 right-3 z-20 px-2.5 py-1 rounded-md text-[11px]"
            style={{ background: 'rgba(11,13,15,.72)', color: '#e8e4da', border: '1px solid rgba(232,228,218,.22)' }}
          >
            退出沉浸
          </button>
        )}
        {structureOpen && selectedId && (
          <WorldStructurePanel
            structure={structure}
            learning={learning}
            error={error}
            onLearn={() => void learnStructure()}
            onClose={() => setStructureOpen(false)}
          />
        )}
      </div>

      {/* 停靠态占列全高，浮窗态 absolute 悬浮；形态持久化 */}
      {dialogOpen && selectedId && (
        <WorldDialog
          key={selectedId}
          worldId={selectedId}
          world={selected}
          structure={structure}
          config={config}
          docked={docked}
          onToggleDock={toggleDock}
          offsetRight={dialogOffset}
          structureOpen={structureOpen}
          onToggleStructure={() => setStructureOpen((v) => !v)}
          onClose={() => toggleDialog(false)}
        />
      )}
      {!dialogOpen && selectedId && (
        <button
          onClick={() => toggleDialog(true)}
          title="展开对话窗口"
          aria-label="展开对话窗口"
          className="absolute z-30 w-[60px] h-[60px] rounded-full flex items-center justify-center transition-transform hover:scale-105 active:scale-95"
          style={{
            right: docked ? 0 : dialogOffset,
            bottom: 24,
            filter: 'drop-shadow(0 10px 22px rgba(0,0,0,.55)) drop-shadow(0 0 14px rgba(70,210,255,.28))',
          }}
        >
          <SiriOrbCanvas size={60} />
        </button>
      )}
      </div>

      {error && !structureOpen && (
        <div
          className="absolute left-1/2 -translate-x-1/2 bottom-3 z-30 px-3 py-1.5 rounded-lg text-[11px] max-w-[70%] truncate"
          style={{ background: 'rgba(11,13,15,.86)', color: '#ff8a8a', border: '1px solid rgba(255,138,138,.3)' }}
          title={error}
        >
          {error}
        </div>
      )}

      {dragOver && (
        <div
          className="absolute inset-0 z-40 flex items-center justify-center pointer-events-none"
          style={{ background: 'rgba(11,13,15,.72)', color: '#e8e4da' }}
        >
          <div className="text-sm">松手就把这个 HTML 加为一个世界标签</div>
        </div>
      )}

      <input
        ref={fileRef}
        type="file"
        accept=".html,.htm,text/html"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) void importFile(f)
          e.target.value = ''
        }}
      />
    </div>
  )
}
